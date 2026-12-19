import { createHash, randomBytes, randomUUID } from 'crypto';
import { z } from 'zod';
import type { UsageSqlPool } from './pgCommercialUsageStore';
import type { SendPrincipal, VerifiedIdentity } from './commercialIdentity';
import { assertCustomerAdmin, AuthorizationDenied } from '../domain/tenantAuthorization';

const uuid=z.string().uuid().regex(/^[0-9a-f-]+$/);
const email=z.string().trim().toLowerCase().email().max(254);
const hash=z.string().regex(/^[0-9a-f]{64}$/);
const created=z.object({status:z.literal('CREATED'),invitationId:uuid,email,expiresAt:z.string().datetime({offset:true})});
const issued=z.discriminatedUnion('status',[created,z.object({status:z.literal('ALREADY_CREATED'),invitationId:uuid}),z.object({status:z.literal('CONFLICT')}),z.object({status:z.literal('RATE_LIMIT')})]);
const accepted=z.object({organizationId:uuid,userId:uuid,senderGranted:z.boolean()});
export const newInvitationSchema=z.object({operationId:uuid,email,role:z.enum(['admin','member']),sender:z.boolean()}).strict();
export const invitationOperationSchema=z.object({operationId:uuid,invitationId:uuid}).strict();
export type NewInvitation=z.infer<typeof newInvitationSchema>;
export type InvitationOperation=z.infer<typeof invitationOperationSchema>;
export function invitationTokenHash(token:string):string {
  if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw new AuthorizationDenied();
  const bytes=Buffer.from(token,'base64url');
  if(bytes.length!==32||bytes.toString('base64url')!==token)throw new AuthorizationDenied();
  return createHash('sha256').update(token,'utf8').digest('hex');
}
export interface InvitationMailer {sendCommercialInvitation(to:string,inviteUrl:string,expiresAt:Date):Promise<void>;}
export class CommercialInvitationCandidate {
  constructor(private readonly readPool:UsageSqlPool,private readonly writePool:UsageSqlPool,
    private readonly mailer:InvitationMailer,private readonly origin:string) {
    const url=new URL(origin);
    if(url.origin!==origin||url.protocol!=='https:')throw Error('INVITATION_ORIGIN_REQUIRED');
  }
  private async read(actor:SendPrincipal,sql:string,tail:unknown[]):Promise<unknown>{
    assertCustomerAdmin(actor);
    const client=await this.readPool.connect();
    try{const {rows}=await client.query(sql,[actor.organization.id,actor.user.id,...tail]);
      if(rows.length!==1||rows[0]?.value==null)throw new AuthorizationDenied();
      return rows[0].value;
    }finally{client.release();}
  }
  /** READ COMMITTED + existing per-organization lock in the definer functions. No retry. */
  private async write(sql:string,args:unknown[]):Promise<unknown>{
    const client=await this.writePool.connect();
    try{await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await client.query("SET LOCAL statement_timeout='15s'");
      await client.query("SET LOCAL lock_timeout='5s'");
      const {rows}=await client.query(sql,args);
      if(rows.length!==1||rows[0]?.value==null)throw new AuthorizationDenied();
      const value=rows[0].value;
      await client.query('COMMIT');
      return value;
    }catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}finally{client.release();}
  }
  async list(actor:SendPrincipal,offset:number,limit:number):Promise<unknown>{
    if(!Number.isSafeInteger(offset)||offset<0||offset>1000000||!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('INVALID_PAGE');
    return this.read(actor,'SELECT commercial_customer_invite_list($1,$2,$3,$4) AS value',[offset,limit]);
  }
  async issue(actor:SendPrincipal,command:NewInvitation){
    assertCustomerAdmin(actor);const c=newInvitationSchema.parse(command);
    return this.send(actor,c.operationId,c.email,c.role,c.sender,null);
  }
  async resend(actor:SendPrincipal,command:InvitationOperation){
    assertCustomerAdmin(actor);const c=invitationOperationSchema.parse(command);
    return this.send(actor,c.operationId,null,null,null,c.invitationId);
  }
  private async send(actor:SendPrincipal,id:string,to:string|null,role:'admin'|'member'|null,sender:boolean|null,previous:string|null){
    const token=randomBytes(32).toString('base64url');
    const r=issued.parse(await this.write('SELECT commercial_customer_invite_issue($1,$2,$3,$4,$5,$6,$7,$8) AS value',
      [actor.organization.id,actor.user.id,id,to,role,sender,invitationTokenHash(token),previous]));
    if(r.status!=='CREATED')return r; // never resend an existing operation or expose its link.
    if(r.invitationId!==id||(to!==null&&r.email!==to))throw Error('INVITATION_RESULT_MISMATCH');
    // Fragment, never URL path/query. Email delivery outside the committed DB transaction.
    const url=new URL('/invite/',this.origin);url.hash='token='+token;
    try{await this.mailer.sendCommercialInvitation(r.email,url.toString(),new Date(r.expiresAt));
      return {status:'SMTP_ACCEPTED' as const,invitationId:id};
    }catch{return {status:'DELIVERY_UNCONFIRMED' as const,invitationId:id};}
  }
  async revoke(actor:SendPrincipal,command:InvitationOperation){
    assertCustomerAdmin(actor);const c=invitationOperationSchema.parse(command);
    const r=await this.write('SELECT commercial_customer_invite_revoke($1,$2,$3,$4) AS value',
      [actor.organization.id,actor.user.id,c.invitationId,c.operationId]);
    if(r==='DENIED')throw new AuthorizationDenied();
    if(r!=='REVOKED'&&r!=='ALREADY_REVOKED'&&r!=='CONFLICT')throw Error('INVITATION_RESULT_UNKNOWN');
    return {status:r};
  }
  /** Only called from freshly signature/issuer/audience/nonce verified OIDC callback.
      No HTTP endpoint accepts identity claims from the browser. */
  async acceptVerifiedOidc(inviteHash:string,identity:VerifiedIdentity){
    const h=hash.parse(inviteHash),to=email.parse(identity.email);
    if(identity.issuer!=='https://accounts.google.com'&&!/^https:\/\/login\.microsoftonline\.com\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/v2\.0$/.test(identity.issuer))throw new AuthorizationDenied();
    if(typeof identity.subject!=='string'||identity.subject.length<1||identity.subject.length>160)throw new AuthorizationDenied();
    const newUser=randomUUID(),r=accepted.parse(await this.write('SELECT commercial_customer_invite_accept($1,$2,$3,$4,$5,$6) AS value',
      [h,identity.issuer,identity.subject,to,newUser,randomUUID()]));
    if(r.userId!==newUser)throw Error('INVITATION_RESULT_MISMATCH');
    return r;
  }
}
