import {z} from 'zod';
import type {UsageSqlPool} from './pgCommercialUsageStore';
import type {SendPrincipal} from './commercialIdentity';
import type {VerifiedIapGoogleIdentity} from '../lib/iapGoogleIdentity';
import {assertCustomerAdmin,AuthorizationDenied} from '../domain/tenantAuthorization';
import {receiptApprovalSchema,receiptRecipientAllowed,receiptIdSchema,receiptRenderInputSchema,assertReceiptPdf,receiptPdfSha,type ReceiptApproval,type ReceiptRenderInput} from './commercialReceiptPdf';

export interface ReceiptMailer {sendCommercialReceipt(to:string,receiptId:string,pdf:Buffer,environment?:'test'|'live'):Promise<void>;}
const result=z.enum(['APPROVED','ALREADY_APPROVED','CONFLICT','INVALID_APPROVAL']);
const orderSchema=z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
const reserved=z.union([z.object({status:z.enum(['RESERVED','ALREADY_RESERVED']),receiptId:receiptIdSchema}).strict(),z.object({status:z.enum(['DENIED','PROFILE_REQUIRED','INVALID_CAPTURE','TAX_MISMATCH'])}).strict()]);
const jobIds=z.object({reserve:z.array(orderSchema).max(100),render:z.array(receiptIdSchema).max(100),deliver:z.array(receiptIdSchema).max(100)}).strict();
const delivery=z.object({receipt_id:receiptIdSchema,recipient:z.string().max(254),pdf_bytes:z.instanceof(Buffer),pdf_sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export const receiptPageSchema=z.object({offset:z.coerce.number().int().min(0).max(1000000).default(0),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict();
export const receiptResendSchema=z.object({operationId:receiptIdSchema}).strict();

async function rows(pool:UsageSqlPool,sql:string,args:unknown[]):Promise<Record<string,unknown>[]> {
 const db=await pool.connect();
 try {
  await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  await db.query("SET LOCAL statement_timeout='15s'");
  await db.query("SET LOCAL lock_timeout='5s'");
  const {rows}=await db.query(sql,args);
  await db.query('COMMIT'); // no external side effect before commit acknowledgment
  return rows;
 } catch(e){try{await db.query('ROLLBACK');}catch{}throw e;}finally{db.release();}
}
async function value(pool:UsageSqlPool,sql:string,args:unknown[]):Promise<unknown> {
 const r=await rows(pool,sql,args);if(r.length!==1)throw Error('RECEIPT_RESULT_UNKNOWN');return r[0]?.value;
}
function checkedBytes(pdf:unknown,sha:unknown):Buffer{
 if(!Buffer.isBuffer(pdf))throw Error('RECEIPT_BYTES_UNKNOWN');
 assertReceiptPdf(pdf);if(receiptPdfSha(pdf)!==sha)throw Error('RECEIPT_SHA_MISMATCH');return pdf;
}
/** Explicit trusted staff command; not mounted as a public or staff HTTP route. */
export class StaffReceiptCandidate{
 constructor(private readonly pool:UsageSqlPool){}
 async approve(actor:VerifiedIapGoogleIdentity,org:string,approval:ReceiptApproval){
  if(actor.issuer!=='https://accounts.google.com'||!/^\d{1,255}$/.test(actor.subject))throw new AuthorizationDenied();
  const v=await value(this.pool,'SELECT commercial_receipt_profile_approve($1,$2,$3,$4::jsonb) AS value',
   [actor.issuer,actor.subject,receiptIdSchema.parse(org),receiptApprovalSchema.parse(approval)]);
  if(v==='DENIED')throw new AuthorizationDenied();return result.parse(v);
 }
}
/** Existing explicit-job pattern; no background scheduler or actual SMTP started. */
export class CommercialReceiptWorker{
 constructor(private readonly pool:UsageSqlPool,private readonly render:(v:ReceiptRenderInput)=>Promise<Buffer>,private readonly mailer:ReceiptMailer,private readonly environment:'test'|'live'='test',private readonly organizationId?:string){
  if(organizationId!==undefined){
   if(environment!=='live')throw Error('RECEIPT_SCOPE_MISMATCH');
   receiptIdSchema.parse(organizationId);
  }
 }
 private call(testSql:string,liveSql:string,args:unknown[]){return {sql:this.environment==='test'?testSql:liveSql,args:this.environment==='test'?args:[...args,'live']};}
 private value(testSql:string,liveSql:string,args:unknown[]){const c=this.call(testSql,liveSql,args);return value(this.pool,c.sql,c.args);}
 private rows(testSql:string,liveSql:string,args:unknown[]){const c=this.call(testSql,liveSql,args);return rows(this.pool,c.sql,c.args);}
 async discover(limit:number){
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('INVALID_RECEIPT_BATCH');
  if(this.organizationId!==undefined)
   return jobIds.parse(await value(this.pool,'SELECT public.commercial_receipt_work_scoped($1,$2) AS value',[limit,this.organizationId]));
  return jobIds.parse(await this.value('SELECT commercial_receipt_work($1) AS value','SELECT commercial_receipt_work($1,$2) AS value',[limit]));
 }
 async reserve(orderId:string){
  return reserved.parse(await this.value('SELECT commercial_receipt_reserve($1) AS value','SELECT commercial_receipt_reserve($1,$2) AS value',[orderSchema.parse(orderId)]));
 }
 /** Single explicit authenticated job invocation; no automatic trigger or retry. */
 async runOnce(limit:number){
  if(this.environment==='live'&&this.organizationId===undefined)throw Error('RECEIPT_SCOPE_REQUIRED');
  const reservedResults=[]; const issued=[]; const delivered=[];
  for(const order of (await this.discover(limit)).reserve)reservedResults.push({orderId:order,...await this.reserve(order)});
  for(const id of (await this.discover(limit)).render)issued.push(await this.issue(id));
  for(const id of (await this.discover(limit)).deliver)delivered.push(await this.deliver(id));
  return {reserved:reservedResults,issued,delivered};
 }
 async issue(id:string){
  id=receiptIdSchema.parse(id);
  const raw=await this.value('SELECT commercial_receipt_render_input($1) AS value','SELECT commercial_receipt_render_input($1,$2) AS value',[id]);
  if(raw===null)return 'NO_RENDER_WORK'; // absent/already issued; never disclose raw source
  const input=receiptRenderInputSchema.parse(raw);
  if(input.snapshot.receiptId!==id||input.snapshot.environment!==this.environment)throw Error('RECEIPT_SCOPE_MISMATCH');
  const pdf=await this.render(input);assertReceiptPdf(pdf);
  const v=await this.value('SELECT commercial_receipt_finalize($1,$2::date,$3,$4) AS value','SELECT commercial_receipt_finalize($1,$2::date,$3,$4,$5) AS value',[id,input.issuedDate,pdf,receiptPdfSha(pdf)]);
  return z.enum(['ISSUED','ALREADY_ISSUED','INVALID_PDF','DENIED']).parse(v);
 }
 async deliver(operation:string){
  operation=receiptIdSchema.parse(operation);
  const r=await this.rows('SELECT * FROM commercial_receipt_claim($1)','SELECT * FROM commercial_receipt_claim($1,$2)',[operation]);
  if(!r.length)return 'NO_DELIVERY_WORK';
  if(r.length!==1)throw Error('RECEIPT_DELIVERY_RESULT_UNKNOWN');
  // Claim committed already. No auto-retry even when parsing/SMTP/outcome fails.
  let state:'accepted'|'unconfirmed'='unconfirmed';
  try{
   const d=delivery.parse(r[0]),pdf=checkedBytes(d.pdf_bytes,d.pdf_sha256);
   if(!receiptRecipientAllowed(d.recipient,this.environment))throw Error('INVALID_COMMERCIAL_RECEIPT_RECIPIENT');
   if(this.environment==='live')await this.mailer.sendCommercialReceipt(d.recipient,d.receipt_id,pdf,'live');
   else await this.mailer.sendCommercialReceipt(d.recipient,d.receipt_id,pdf);
   state='accepted';
  }catch{/* No raw SMTP response, addresses, document data or retry. */}
  const finished=await this.value('SELECT commercial_receipt_finish($1,$2) AS value','SELECT commercial_receipt_finish($1,$2,$3) AS value',[operation,state]);
  if(finished!==true)throw Error('RECEIPT_DELIVERY_FINISH_UNKNOWN');
  return state;
 }
}
export class CommercialCustomerReceiptCandidate{
 constructor(private readonly readPool:UsageSqlPool,private readonly writePool:UsageSqlPool){}
 async list(p:SendPrincipal,offset:number,limit:number){
  assertCustomerAdmin(p);const page=receiptPageSchema.parse({offset,limit});
  const v=await value(this.readPool,'SELECT commercial_receipt_list($1,$2,$3,$4) AS value',[p.organization.id,p.user.id,page.offset,page.limit]);
  if(v===null)throw new AuthorizationDenied();return v;
 }
 async read(p:SendPrincipal,id:string):Promise<Buffer>{
  assertCustomerAdmin(p);const r=await rows(this.readPool,'SELECT * FROM commercial_receipt_read($1,$2,$3)',[p.organization.id,p.user.id,receiptIdSchema.parse(id)]);
  if(r.length!==1)throw new AuthorizationDenied();return checkedBytes(r[0]?.pdf_bytes,r[0]?.pdf_sha256);
 }
 async resend(p:SendPrincipal,id:string,operation:string){
  assertCustomerAdmin(p);
  const v=await value(this.writePool,'SELECT commercial_receipt_resend($1,$2,$3,$4) AS value',[p.organization.id,p.user.id,receiptIdSchema.parse(id),receiptIdSchema.parse(operation)]);
  if(v==='DENIED')throw new AuthorizationDenied();return z.enum(['QUEUED','ALREADY_QUEUED','HOLD','CONFLICT','RATE_LIMIT']).parse(v);
 }
}
