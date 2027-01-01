/** HTTP-only merchant contract: authenticated staff checks the merchant management
 * screen independently. This module has no provider transport or lookup fallback. */
import {z} from 'zod';
import type {VerifiedIapGoogleIdentity} from '../lib/iapGoogleIdentity';
import type {UsageSqlPool} from './pgCommercialUsageStore';
import type {CommercialPaymentService} from './commercialPaymentService';
import {contractLocalDate,contractAnniversaryAt} from '../domain/commercialContractPeriod';
import type {VerifiedCapture} from '../domain/commercialPayment';

const id=z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
const providerId=z.string().regex(/^[0-9]{1,160}$/).refine(s=>!/^0+$/.test(s));
const yen=z.number().int().nonnegative().max(9999999);
const ms=z.number().int().min(946684800000).max(253402214399999);
const facts=z.object({
 provider:z.literal('subsc-pay'),environment:z.literal('live'),merchantId:z.string().regex(/^\d{6}$/),
 cod:z.string().regex(/^[A-Za-z0-9]{1,50}$/),gid:providerId,recurringId:providerId,
 status:z.literal('captured'),cancelled:z.literal(false),currency:z.literal('JPY'),
 subtotalYen:yen,taxYen:yen,totalYen:yen.positive(),shippingYen:z.literal(0),
 capturedAt:ms,confirmedInitialEndsAt:ms,
}).strict();
const validAmounts=(p:{subtotalYen:number;taxYen:number;totalYen:number})=>
 p.taxYen===Math.floor(p.subtotalYen/10)&&p.totalYen===p.subtotalYen+p.taxYen;
export const manualPaymentCommandSchema=z.object({
 organizationId:z.string().uuid(),orderId:id,evidenceReference:id,
 facts:facts.refine(p=>{try{return validAmounts(p)&&p.confirmedInitialEndsAt===contractAnniversaryAt(contractLocalDate(p.capturedAt),1);}catch{return false;}}),
 // Staff reads the actual recurring record from the merchant screen, not the
 // expected order or optional CAPTURE response echoes. Evidence reference binds both screens.
 recurring:z.object({initialGid:providerId,acid:providerId,state:z.literal('active'),cycle:z.literal('monthly'),
   subtotalYen:yen,taxYen:yen,totalYen:yen.positive(),shippingYen:z.literal(0),nextChargeAt:ms}).strict(),
}).strict().refine(({facts:f,recurring:r})=>r.initialGid===f.gid&&r.acid===f.recurringId&&
 r.subtotalYen===f.subtotalYen&&r.taxYen===f.taxYen&&r.totalYen===f.totalYen&&
 validAmounts(r)&&r.nextChargeAt===f.confirmedInitialEndsAt);
const confirmed=facts.omit({shippingYen:true}).extend({verifiedAt:ms}).strict();
type Writer=Pick<CommercialPaymentService,'reconcile'|'applyVerifiedCapture'>;
export class CommercialManualPayment {
 constructor(private readonly staff:UsageSqlPool,private readonly writer:Writer,private readonly merchantId:string){
  if(!/^\d{6}$/.test(merchantId))throw Error('APPROVED_MERCHANT_REQUIRED');
 }
 async confirm(actor:VerifiedIapGoogleIdentity,input:unknown):Promise<{status:'COMMITTED'|'ALREADY_COMMITTED'|'RECONCILED_COMMITTED'|'HOLD'}>{
  const c=manualPaymentCommandSchema.parse(input);
  if(actor.issuer!=='https://accounts.google.com'||!/^\d{1,255}$/.test(actor.subject)||c.facts.merchantId!==this.merchantId)
   return {status:'HOLD'};
  let normalized:VerifiedCapture;
  try{
   const db=await this.staff.connect();
   try{
    // Autocommit: the immutable staff confirmation must exist before the
    // separately credentialed payment writer may grant any entitlement.
    const r=await db.query('SELECT public.commercial_staff_confirm_live_capture($1,$2,$3::uuid,$4,$5,$6::jsonb) AS value',
      [actor.issuer,actor.subject,c.organizationId,c.orderId,c.evidenceReference,JSON.stringify(c.facts)]);
    if(r.rows.length!==1||r.rows[0]?.value===null)return {status:'HOLD'};
    const p=confirmed.parse(r.rows[0]?.value);
    const {shippingYen:_,...expected}=c.facts;
    const {verifiedAt,...actual}=p;
    if(Object.entries(expected).some(([k,v])=>actual[k as keyof typeof actual]!==v)||verifiedAt<p.capturedAt)
     return {status:'HOLD'};
    normalized=p;
   }finally{db.release();}
   if(await this.writer.reconcile(c.organizationId,c.orderId,normalized)==='COMMITTED')return {status:'ALREADY_COMMITTED'};
  }catch{return {status:'HOLD'};}
  try{return {status:await this.writer.applyVerifiedCapture(c.organizationId,c.orderId,normalized)};}
  catch{
   try{if(await this.writer.reconcile(c.organizationId,c.orderId,normalized)==='COMMITTED')return {status:'RECONCILED_COMMITTED'};}catch{}
   return {status:'HOLD'};
  }
 }
}
