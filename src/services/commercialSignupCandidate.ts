/** Existing staff/SSO/connector/writer boundaries; default fixture, explicit merchant scope only. */
import { createHash } from 'node:crypto';
import { canonicalSha256 } from './commercialAdministration';
import { assertCustomerAdmin, AuthorizationDenied } from '../domain/tenantAuthorization';
import { previewCommercialMonthlyPrice, type CommercialPriceVersionId } from '../domain/commercialPricing';
import { identifier, requireValue, validatePlan, type UsagePlan } from '../domain/commercialUsage';
import { type ExpectedPaymentOrder } from '../domain/commercialPayment';
import { initialOrder, authParams, validateAmount } from '../lib/subscPayCommercialProtocol';
import type { VerifiedIapGoogleIdentity } from '../lib/iapGoogleIdentity';
import type { SendPrincipal } from './commercialIdentity';
import type { UsageSqlPool } from './pgCommercialUsageStore';
import type { SubscPayInitialCaptureCandidate, SubscPayVerifiedResultCandidate } from './subscPayCommercialAdapter';

type Initial = Extract<ExpectedPaymentOrder,{purpose:'initial_contract'}>;
const hashText=(s:string)=>createHash('sha256').update(s,'utf8').digest('hex');
const uuid=(s:string)=>typeof s==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s);
export interface ApprovedSignupCommand {
  operationId:string; identityApprovalReference:string; paymentApprovalReference:string;
  organizationId:string; companyName:string; userId:string; subject:string; email:string;
  priceVersionId:CommercialPriceVersionId; salesChannelId?:string; seats:number; planId:string; planVersion:string;
  taxYen:number; expiresAt:number; termsVersion:string; termsText:string; termsSha256:string;
}
/** Called only by verified staff, not via customer route. Merchant + terms policy approved
 * out-of-band. Staff approval must match server-derived floor tax for live orders. No JIT by email. */
export class StaffSignupCandidate {
  constructor(private readonly pool:UsageSqlPool,private readonly testMerchantId:string,private readonly environment:'test'|'live'='test') {
    requireValue(/^\d{6}$/.test(testMerchantId),'TEST_MERCHANT_REQUIRED');
  }
  async enroll(actor:VerifiedIapGoogleIdentity,c:ApprovedSignupCommand):Promise<{status:'COMMITTED'|'ALREADY_COMMITTED';orderId:string}> {
    requireValue(actor.issuer==='https://accounts.google.com'&&/^\d{1,255}$/.test(actor.subject),'STAFF_IDENTITY_REQUIRED');
    requireValue(uuid(c.organizationId)&&uuid(c.userId)&&/^\d{1,255}$/.test(c.subject),'APPROVED_IDENTITY_REQUIRED');
    for(const x of [c.operationId,c.identityApprovalReference,c.paymentApprovalReference,c.planId,c.planVersion,c.termsVersion])identifier(x);
    requireValue(c.companyName.trim()===c.companyName&&c.companyName.length>0&&c.companyName.length<=200&&
      typeof c.termsText==='string'&&c.termsText.trim().length>0&&c.termsText.length<=12000&&hashText(c.termsText)===c.termsSha256,'APPROVED_TERMS_REQUIRED');
    requireValue(/^[A-Za-z0-9_.:-]{1,160}$/.test(c.priceVersionId)&&Number.isSafeInteger(c.seats)&&c.seats>=1&&c.seats<=50,'QUOTE_OR_PRICE_REQUIRED');
    requireValue(Number.isSafeInteger(c.expiresAt),'ORDER_WINDOW_REQUIRED');
    const commandHash=canonicalSha256({...c,testMerchantId:this.testMerchantId,...(this.environment==='live'?{environment:'live'}:{})});
    const orderId='signup-'+hashText(c.operationId).slice(0,40);
    const bindingId='binding-'+hashText(c.organizationId).slice(0,40),cod='SS'+hashText(c.operationId).slice(0,40);
    const db=await this.pool.connect();
    try{
      await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await db.query("SET LOCAL statement_timeout='15s'");
      await db.query("SET LOCAL lock_timeout='5s'");
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['send-usage:'+c.organizationId]);
      for(const permission of ['organizations:write','contracts:write']){
        const r=await db.query('SELECT commercial_staff_authorized_for_write($1,$2,$3) AS allowed',[actor.issuer,actor.subject,permission]);
        if(r.rows[0]?.allowed!==true)throw new AuthorizationDenied();
      }
      const prior=(await db.query('SELECT a.canonical_sha256,a.organization_id,a.actor_issuer,a.actor_subject,a.kind,s.order_id FROM commercial_admin_operations a LEFT JOIN commercial_signup_approvals s ON s.operation_id=a.operation_id WHERE a.operation_id=$1',[c.operationId])).rows[0];
      if(prior){
        requireValue(prior.canonical_sha256===commandHash&&prior.organization_id===c.organizationId&&prior.actor_issuer===actor.issuer&&prior.actor_subject===actor.subject&&prior.kind==='identity_register'&&prior.order_id===orderId,'IDEMPOTENCY_CONFLICT');
        await db.query('COMMIT');return {status:'ALREADY_COMMITTED',orderId};
      }
      const evidence=await db.query(`SELECT 1 FROM commercial_identity_approval_evidence e
        WHERE approval_reference=$1 AND organization_id=$2 AND operation_id=$3 AND user_id=$4 AND issuer='https://accounts.google.com'
        AND subject=$5 AND email=$6 AND state='approved' AND approved_at<=clock_timestamp()
        AND NOT EXISTS(SELECT 1 FROM commercial_identity_evidence_consumptions x WHERE x.approval_reference=e.approval_reference)`,
        [c.identityApprovalReference,c.organizationId,c.operationId,c.userId,c.subject,c.email]);
      requireValue(evidence.rows.length===1,'IDENTITY_EVIDENCE_REQUIRED');
      const time=(await db.query("SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now_ms")).rows[0];
      const now=Number(time?.now_ms);
      requireValue(Number.isSafeInteger(now)&&now<c.expiresAt,'ORDER_EXPIRED');
      // A previously approved empty company may carry a joint-purchase
      // eligibility event (FK to organizations). No takeover of existing memberships.
      await db.query("INSERT INTO organizations(id,name,status) VALUES($1,$2,'active') ON CONFLICT(id) DO NOTHING",[c.organizationId,c.companyName]);
      const company=(await db.query("SELECT name,status FROM organizations WHERE id=$1 FOR UPDATE",[c.organizationId])).rows[0];
      requireValue(company?.name===c.companyName&&company.status==='active','ORGANIZATION_CONFLICT');
      requireValue((await db.query('SELECT 1 FROM memberships WHERE organization_id=$1 LIMIT 1',[c.organizationId])).rows.length===0,'ORGANIZATION_ALREADY_ENROLLED');
      await db.query("INSERT INTO users(id,status) VALUES($1,'active')",[c.userId]);
      await db.query("INSERT INTO user_identities(issuer,subject,user_id,email) VALUES('https://accounts.google.com',$1,$2,$3)",[c.subject,c.userId,c.email]);
      await db.query("INSERT INTO memberships(organization_id,user_id,role,status,can_send) VALUES($1,$2,'admin','active',false)",[c.organizationId,c.userId]);
      await db.query('INSERT INTO commercial_identity_evidence_consumptions(approval_reference,organization_id,user_id,operation_id) VALUES($1,$2,$3,$4)',[c.identityApprovalReference,c.organizationId,c.userId,c.operationId]);
      // Channel and pricing are distinct master identities. The server selects approved rules.
      if(c.salesChannelId!==undefined)identifier(c.salesChannelId);
      const rules=(await db.query(`SELECT p.rules,p.channel,m.requires_eligibility,s.channel_id FROM commercial_price_versions p
        JOIN commercial_price_plans m ON m.plan_id=p.channel
        JOIN commercial_sales_channels s ON s.plan_id=p.channel AND s.channel_id=COALESCE($2,p.channel)
        WHERE p.price_version_id=$1 AND p.effective_from<=(clock_timestamp() AT TIME ZONE 'Asia/Tokyo')::date
        AND NOT EXISTS(SELECT 1 FROM commercial_price_versions x WHERE x.channel=p.channel AND x.effective_from>p.effective_from AND x.effective_from<=(clock_timestamp() AT TIME ZONE 'Asia/Tokyo')::date)`,[c.priceVersionId,c.salesChannelId??null])).rows[0];
      requireValue(rules&&typeof rules.requires_eligibility==='boolean','PRICE_RULE_MISMATCH');
      const special=rules.requires_eligibility===true;
      const eligibility=special?(await db.query(`SELECT revision,state,approval_reference FROM commercial_price_eligibility_events
        WHERE organization_id=$1 AND channel=$2 AND effective_from<=(clock_timestamp() AT TIME ZONE 'Asia/Tokyo')::date ORDER BY effective_from DESC,revision DESC LIMIT 1`,[c.organizationId,rules.channel])).rows[0]:null;
      requireValue(!special||eligibility?.state==='approved','ELIGIBILITY_NOT_APPROVED');
      const price=previewCommercialMonthlyPrice(c.priceVersionId,c.seats,{rules:rules.rules,eligibilityRequired:special,unSpecialEligibilityApproved:special});
      requireValue(price.status==='CALCULATED','QUOTE_REQUIRED');
      const technical=(await db.query(`SELECT p.sender_limit,t.policy FROM plan_versions p JOIN commercial_technical_policy_versions t USING(plan_id,version)
        WHERE p.plan_id=$1 AND p.version=$2 AND t.effective_from<=(clock_timestamp() AT TIME ZONE 'Asia/Tokyo')::date`,[c.planId,c.planVersion])).rows[0];
      requireValue(technical&&Number(technical.sender_limit)===c.seats,'TECHNICAL_PLAN_MISMATCH');
      const plan=technical.policy as UsagePlan;validatePlan(plan);
      requireValue(plan.id===c.planId&&plan.version===c.planVersion,'TECHNICAL_PLAN_MISMATCH');
      if(this.environment==='live')requireValue(c.taxYen===Math.floor(price.monthlySubtotalYen/10),'LIVE_TAX_MISMATCH');
      const order:Initial={organizationId:c.organizationId,orderId,bindingId,cod,provider:'subsc-pay',environment:this.environment,
        merchantId:this.testMerchantId,currency:'JPY',purpose:'initial_contract',recurringId:null,contractRevision:1,createdAt:now,expiresAt:c.expiresAt,
        subtotalYen:price.monthlySubtotalYen,taxYen:c.taxYen,totalYen:price.monthlySubtotalYen+c.taxYen,
        priceVersionId:c.priceVersionId,contractedSenderSeats:c.seats,unSpecialEligibilityApproved:special,salesChannelId:String(rules.channel_id),priceRules:rules.rules,eligibilityRequired:special,plan};
      validateAmount(order);initialOrder(order,c.email,now); // existing protocol validates price/capacity/email
      await db.query(`INSERT INTO commercial_prepaid_accounts(organization_id,binding_id,provider,environment,merchant_id,identity_approval_reference)
        VALUES($1,$2,'subsc-pay',$5,$3,$4)`,[c.organizationId,bindingId,this.testMerchantId,c.identityApprovalReference,this.environment]);
      await db.query(`INSERT INTO commercial_payment_orders(order_id,organization_id,provider,environment,merchant_id,purpose,cod,expected_order,approval_reference,eligibility_revision,eligibility_approval_reference)
        VALUES($1,$2,'subsc-pay',$9,$3,'initial_contract',$4,$5,$6,$7,$8)`,[orderId,c.organizationId,this.testMerchantId,cod,order,c.paymentApprovalReference,special?eligibility!.revision:null,special?eligibility!.approval_reference:null,this.environment]);
      await db.query(`INSERT INTO commercial_admin_operations(operation_id,organization_id,kind,canonical_sha256,actor_issuer,actor_subject,approval_reference)
        VALUES($1,$2,'identity_register',$3,$4,$5,$6)`,[c.operationId,c.organizationId,commandHash,actor.issuer,actor.subject,c.identityApprovalReference]);
      await db.query('INSERT INTO commercial_signup_approvals(organization_id,order_id,operation_id,terms_version,terms_text,terms_sha256) VALUES($1,$2,$3,$4,$5,$6)',[c.organizationId,orderId,c.operationId,c.termsVersion,c.termsText,c.termsSha256]);
      await db.query("INSERT INTO audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_signup_approved',$1,$2)",[actor.subject,{organizationId:c.organizationId,orderId,operationId:c.operationId}]);
      // No contract revision, allowance, plan assignment, capture or sender activation.
      await db.query('COMMIT');return {status:'COMMITTED',orderId};
    }catch(e){try{await db.query('ROLLBACK');}catch{}throw e;}finally{db.release();}
  }
}

function checkoutScope(order:Initial,liveMerchantId?:string):boolean {return liveMerchantId===undefined?order.environment==='test':/^\d{6}$/.test(liveMerchantId)&&order.environment==='live'&&order.merchantId===liveMerchantId;}
type CheckoutRow={order_data:Initial;company_name:string;approved_email:string;terms_version:string;terms_text:string;terms_sha256:string;consented:boolean;attempted:boolean;committed:boolean};
export class PgSignupCheckoutStore {
  constructor(private readonly pool:UsageSqlPool,private readonly liveMerchantId?:string){}
  async load(p:SendPrincipal):Promise<CheckoutRow>{
    assertCustomerAdmin(p);
    const db=await this.pool.connect();
    try{
      const r=await db.query('SELECT * FROM commercial_signup_view($1,$2)',[p.organization.id,p.user.id]);
      if(r.rows.length!==1)throw new AuthorizationDenied();
      const v=r.rows[0] as unknown as CheckoutRow;
      if(v.order_data.organizationId!==p.organization.id||v.approved_email!==p.email||v.order_data.purpose!=='initial_contract'||!checkoutScope(v.order_data,this.liveMerchantId))throw new AuthorizationDenied();
      requireValue(hashText(v.terms_text)===v.terms_sha256,'TERMS_HASH_MISMATCH');
      return v;
    }finally{db.release();}
  }
  async accept(p:SendPrincipal,orderId:string,sha:string):Promise<boolean>{
    await this.load(p); // principal and approved email match
    const db=await this.pool.connect();
    try{return (await db.query('SELECT commercial_signup_accept($1,$2,$3,$4) AS accepted',[p.organization.id,p.user.id,orderId,sha])).rows[0]?.accepted===true;}
    finally{db.release();}
  }
}
type CheckoutStore=Pick<PgSignupCheckoutStore,'load'|'accept'>;
export class SignupCheckoutCandidate {
  constructor(private readonly store:CheckoutStore,
    private readonly capture:Pick<SubscPayInitialCaptureCandidate,'capture'>,
    private readonly verified:Pick<SubscPayVerifiedResultCandidate,'apply'>|null,
    private readonly now:()=>number=Date.now,private readonly liveMerchantId?:string){}
  private async context(p:SendPrincipal){
    assertCustomerAdmin(p);
    const v=await this.store.load(p),o=v.order_data;
    if(o.organizationId!==p.organization.id||v.approved_email!==p.email||!checkoutScope(o,this.liveMerchantId)||o.purpose!=='initial_contract')throw new AuthorizationDenied();
    return v;
  }
  async view(p:SendPrincipal){
    const v=await this.context(p),o=v.order_data;
    const status=v.committed?'COMMITTED':v.attempted?'HOLD':this.now()>=o.expiresAt?'EXPIRED':v.consented?'READY':'CONSENT_REQUIRED';
    const authorization=status==='READY'?authParams(initialOrder(o,v.approved_email,this.now())):null;
    return {companyName:v.company_name,orderId:o.orderId,seats:o.contractedSenderSeats,priceVersionId:o.priceVersionId,
      subtotalYen:o.subtotalYen,taxYen:o.taxYen,totalYen:o.totalYen,capacityGb:o.contractedSenderSeats*5,
      termsVersion:v.terms_version,termsText:v.terms_text,termsSha256:v.terms_sha256,consented:v.consented,status,authorization};
  }
  async consent(p:SendPrincipal,orderId:string,termsSha256:string){
    const v=await this.context(p);
    requireValue(v.order_data.orderId===orderId&&v.terms_sha256===termsSha256&&!v.attempted&&!v.committed&&this.now()<v.order_data.expiresAt,'CONSENT_INVALID');
    requireValue(await this.store.accept(p,orderId,termsSha256),'CONSENT_NOT_ACCEPTED');
    return {status:'CONSENT_RECORDED'};
  }
  async handoff(p:SendPrincipal,orderId:string,token:string,authRequestAccepted:boolean){
    const v=await this.context(p),o=v.order_data;
    requireValue(o.orderId===orderId&&v.consented&&!v.attempted&&!v.committed&&this.now()<o.expiresAt&&authRequestAccepted===true&&typeof token==='string'&&token.length>0&&token.length<=4096&&/^[\x21-\x7e]+$/.test(token),'HANDOFF_DENIED');
    const key={organizationId:p.organization.id,orderId:o.orderId};
    // ACK isn't a successful sale. Only the preexisting independent verification
    // and Phase 5-B transaction may report COMMITTED. Never re-send on HOLD.
    const result=await this.capture.capture(key,v.approved_email,token,true);
    if(result.status!=='CAPTURE_ACK'||o.environment==='live'||!this.verified)return {status:'HOLD'};
    const done=await this.verified.apply(key,result.gid);
    return {status:done.status==='COMMITTED'||done.status==='ALREADY_COMMITTED'||done.status==='RECONCILED_COMMITTED'?'COMMITTED':'HOLD'};
  }
}
