import { identifier, requireValue } from '../domain/commercialUsage';
import { approvedCommercialRules } from '../domain/commercialPricing';
import { contractLocalDate } from '../domain/commercialContractPeriod';
import { decidePaymentApplication, type ExpectedPaymentOrder, type VerifiedCapture, type PaymentApplication } from '../domain/commercialPayment';
import { PgCommercialUsageStore, type UsageSqlClient, type UsageSqlPool } from './pgCommercialUsageStore';
import { CommercialUsageService } from './commercialUsageService';

type OrderRow = {
  expected_order: ExpectedPaymentOrder; approval_reference: string;
  eligibility_revision: number | null; eligibility_approval_reference: string | null;
  binding_id: string;
};
const orderSql = `SELECT o.expected_order,o.approval_reference,o.eligibility_revision,o.eligibility_approval_reference,a.binding_id
 FROM commercial_payment_orders o JOIN commercial_prepaid_accounts a USING(organization_id)
 WHERE o.organization_id=$1 AND o.order_id=$2`;
const priorSql = `SELECT p.order_id,p.organization_id,p.verified_capture,p.application,
 EXISTS(SELECT 1 FROM send_usage_events e WHERE e.organization_id=p.organization_id AND e.period_id=p.period_id
 AND e.event_id=CASE WHEN p.purpose='additional_capacity' THEN 'grant:'||p.order_id ELSE 'allowance:'||p.order_id||':1' END) AS applied
 FROM commercial_payment_captures p WHERE p.provider=$1 AND p.environment=$2 AND p.merchant_id=$3 AND p.gid=$4`;
function stable(value: unknown): string {
  if (Array.isArray(value)) return '['+value.map(stable).join(',')+']';
  if (value && typeof value==='object') return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stable((value as Record<string,unknown>)[k])).join(',')+'}';
  return JSON.stringify(value);
}
function paymentIdentity(p: VerifiedCapture): string {
  const {verifiedAt: _time,...fact}=p;
  return stable(fact); // verification timestamp may differ when the same capture is rechecked
}

/**
 * Not mounted. Called only by a future trusted provider verification worker.
 * No provider request, callbacks, credentials, new HTTP routes or real payment in 5-B.
 * Uses a dedicated payment-writer pool (not an Upload or staff credential).
 */
export class CommercialPaymentService {
  private readonly store: PgCommercialUsageStore;
  constructor(private readonly pool: UsageSqlPool, private readonly usage: CommercialUsageService,
    private readonly now: ()=>number=Date.now) {
    this.store=new PgCommercialUsageStore(pool,undefined,{lockTimeoutMs:5000,statementTimeoutMs:15000});
  }
  private async readOrder(c: UsageSqlClient, org: string, id: string): Promise<OrderRow> {
    const r=await c.query(orderSql,[org,id]);
    requireValue(r.rows.length===1,'APPROVED_ORDER_NOT_FOUND');
    const row=r.rows[0] as unknown as OrderRow;
    requireValue(row.expected_order.organizationId===org && row.expected_order.orderId===id,'PAYMENT_ORDER_SCOPE_MISMATCH');
    const o=row.expected_order;
    requireValue((o.purpose==='initial_contract'?o.bindingId:o.period.bindingId)===row.binding_id,'PAYMENT_BINDING_MISMATCH');
    return row;
  }
  private async prior(c: UsageSqlClient, org:string, id:string, payment:VerifiedCapture): Promise<boolean> {
    const r=await c.query(priorSql,[payment.provider,payment.environment,payment.merchantId,payment.gid]);
    if(!r.rows.length) return false;
    const p=r.rows[0]!;
    requireValue(r.rows.length===1 && p.organization_id===org && p.order_id===id &&
      paymentIdentity(p.verified_capture as VerifiedCapture)===paymentIdentity(payment),'PAYMENT_IDEMPOTENCY_CONFLICT');
    requireValue(p.applied===true,'PAYMENT_RECONCILIATION_REQUIRED');
    return true;
  }
  /** Read-only after unknown COMMIT; caller must not re-charge or infer failure. */
  async reconcile(org:string,id:string,payment:VerifiedCapture): Promise<'COMMITTED'|'NOT_FOUND'> {
    identifier(org);identifier(id);identifier(payment.gid);
    const c=await this.pool.connect();
    try { return await this.prior(c,org,id,payment)?'COMMITTED':'NOT_FOUND'; } finally { c.release(); }
  }
  async applyVerifiedCapture(org:string,id:string,payment:VerifiedCapture): Promise<'COMMITTED'|'ALREADY_COMMITTED'> {
    identifier(org);identifier(id);identifier(payment.gid);
    const r=await this.pool.connect();let row:OrderRow;
    try {
      if(await this.prior(r,org,id,payment)) return 'ALREADY_COMMITTED';
      row=await this.readOrder(r,org,id);
    } finally { r.release(); }
    const tentative=decidePaymentApplication(row.expected_order,payment,this.now());
    return this.store.transactionWithClient(org,tentative.periodId,async(c,tx)=>{
      // Same usage lock and DB client for capture, contract, snapshot, allowance, audit.
      if(await this.prior(c,org,id,payment)) return 'ALREADY_COMMITTED';
      const confirmed=await this.readOrder(c,org,id);
      requireValue(stable(confirmed)===stable(row),'PAYMENT_ORDER_CHANGED');
      const order=confirmed.expected_order;
      const application=decidePaymentApplication(order,payment,this.now());
      requireValue(stable(application)===stable(tentative),'PAYMENT_APPLICATION_CHANGED');
      const active=await c.query(`SELECT id FROM organizations WHERE id=$1 AND status='active'`,[org]);
      requireValue(active.rows.length===1,'PREPAID_ACCOUNT_INACTIVE');
      // Initial identity/organization approval is prepared by an independent enrollment gate.
      // Never provision a new identity or trust an email in this worker.
      if(order.purpose!=='initial_contract'){
        const initial=await c.query(`SELECT application,verified_capture FROM commercial_payment_captures
          WHERE organization_id=$1 AND purpose='initial_contract'`,[org]);
        requireValue(initial.rows.length===1,'INITIAL_CAPTURE_REQUIRED');
        const first=initial.rows[0]!.application as Extract<PaymentApplication,{kind:'base'}>;
        requireValue(first.kind==='base' && first.period.bindingId===order.period.bindingId &&
          first.period.anchorLocalDate===order.period.anchorLocalDate &&
          first.period.initialCapturedAt===order.period.initialCapturedAt,'PAYMENT_BINDING_MISMATCH');
        if(order.purpose==='renewal'){
          requireValue(first.recurringId===order.recurringId,'PAYMENT_RECURRING_MISMATCH');
          const previous=await c.query(`SELECT application FROM commercial_payment_captures
            WHERE organization_id=$1 AND purpose<>'additional_capacity'
            ORDER BY (application->'period'->>'sequence')::integer DESC LIMIT 1`,[org]);
          const prev=previous.rows[0]?.application as Extract<PaymentApplication,{kind:'base'}>|undefined;
          requireValue(prev?.kind==='base' && prev.period.sequence+1===order.period.sequence &&
            prev.period.endsAt===order.period.startsAt,'PREPAID_RENEWAL_SEQUENCE_MISMATCH');
        } else {
          const p=await tx.period();
          const current=await c.query(`SELECT revision,event_type FROM commercial_contract_revisions
            WHERE organization_id=$1 ORDER BY revision DESC LIMIT 1`,[org]);
          requireValue(current.rows.length===1 && current.rows[0]?.event_type==='activated' &&
            Number(current.rows[0]?.revision)===order.contractRevision,'PAID_CONTRACT_MISMATCH');
          requireValue(p?.sendingEnabled && p.periodId===order.period.periodId &&
            p.startsAt===order.period.startsAt && p.endsAt===order.period.endsAt,'ACTIVE_PAID_PERIOD_REQUIRED');
        }
      } else {
        // Preserve the existing non-retroactive contract trigger. A delayed first capture
        // crossing JST day boundary needs explicit reconciliation, not silent backdating.
        requireValue(contractLocalDate(payment.capturedAt)===contractLocalDate(this.now()),'INITIAL_CAPTURE_DATE_REVIEW_REQUIRED');
      }
      // Provider-scoped gid uniqueness and order uniqueness are enforced by database.
      // Write evidence first so allowance, revision and snapshot guards see it inside this tx.
      await c.query(`INSERT INTO commercial_payment_captures(order_id,organization_id,provider,environment,merchant_id,gid,purpose,period_id,verified_capture,application)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb)`,
      [id,org,payment.provider,payment.environment,payment.merchantId,payment.gid,order.purpose,application.periodId,JSON.stringify(payment),JSON.stringify(application)]);
      if(application.kind==='base'){
        requireValue(order.purpose!=='additional_capacity','PAYMENT_PURPOSE_MISMATCH');
        const a=application.allowance;
        // Same approved policy as existing CommercialAdministrationService. An approved
        // order cannot override the frozen repository price rules or extend revoked eligibility.
        const price=await c.query('SELECT p.rules,p.channel,m.requires_eligibility,s.channel_id FROM commercial_price_versions p JOIN commercial_price_plans m ON m.plan_id=p.channel JOIN commercial_sales_channels s ON s.plan_id=p.channel AND s.channel_id=COALESCE($3,p.channel) WHERE p.price_version_id=$1 AND p.effective_from<=$2',
          [order.priceVersionId,contractLocalDate(payment.capturedAt),order.salesChannelId??null]);
        requireValue(price.rows.length===1,'PRICE_RULE_MISMATCH');
        const catalog=price.rows[0]!;
        const frozen=approvedCommercialRules(order.priceVersionId,{rules:order.priceRules,eligibilityRequired:order.eligibilityRequired});
        requireValue(stable(catalog.rules)===stable(frozen) && (order.eligibilityRequired??(order.priceVersionId==='issue-13-un-special-v1'))===catalog.requires_eligibility,'PRICE_RULE_MISMATCH');
        if(catalog.requires_eligibility===true){
          await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['commercial-eligibility:'+org+':'+String(catalog.channel)]);
          const eligibility=await c.query(`SELECT revision,state,approval_reference FROM commercial_price_eligibility_events
            WHERE organization_id=$1 AND channel=$3 AND effective_from<=$2 ORDER BY revision DESC LIMIT 1`,
            [org,contractLocalDate(payment.capturedAt),catalog.channel]);
          const e=eligibility.rows[0];
          requireValue(e?.state==='approved' && e.revision===confirmed.eligibility_revision &&
            e.approval_reference===confirmed.eligibility_approval_reference,'ELIGIBILITY_NOT_APPROVED');
        }
        if(order.purpose==='initial_contract'){
          await c.query(`INSERT INTO commercial_contract_revisions(organization_id,revision,approval_reference,effective_from,event_type,contracted_sender_seats,price_version_id,eligibility_revision,technical_plan_id,technical_plan_version,monthly_subtotal_yen,sales_channel_id)
            VALUES($1,1,$2,$3,'activated',$4,$5,$6,$7,$8,$9,$10)`,
          [org,confirmed.approval_reference,contractLocalDate(payment.capturedAt),order.contractedSenderSeats,order.priceVersionId,confirmed.eligibility_revision,a.plan.id,a.plan.version,order.subtotalYen,catalog.channel_id]);
          await c.query(`INSERT INTO organization_plan_assignments(organization_id,plan_id,version) VALUES($1,$2,$3)`,[org,a.plan.id,a.plan.version]);
        }
        const current=await c.query(`SELECT c.revision,to_char(c.effective_from,'YYYY-MM-DD') AS effective_from,c.event_type,c.price_version_id,c.monthly_subtotal_yen,c.contracted_sender_seats,c.technical_plan_id,c.technical_plan_version,c.eligibility_revision,c.sales_channel_id FROM commercial_contract_revisions c
          WHERE c.organization_id=$1 ORDER BY c.revision DESC LIMIT 1`,[org]);
        const v=current.rows[0];
        requireValue(v && v.event_type==='activated' && Number(v.revision)===order.contractRevision &&
          (v.sales_channel_id??catalog.channel)===catalog.channel_id && v.price_version_id===order.priceVersionId && Number(v.monthly_subtotal_yen)===order.subtotalYen &&
          Number(v.contracted_sender_seats)===order.contractedSenderSeats && v.technical_plan_id===a.plan.id &&
          v.technical_plan_version===a.plan.version && v.eligibility_revision===confirmed.eligibility_revision,'PAID_CONTRACT_MISMATCH');
        const payload={organizationId:org,contractRevision:order.contractRevision,periodId:a.periodId,sourceOrderId:id,sourceRevision:1,
          priceVersionId:order.priceVersionId,eligibilityApprovalReference:confirmed.eligibility_approval_reference,
          effectiveFrom:String(v.effective_from),technicalPlanId:a.plan.id,technicalPlanVersion:a.plan.version,technicalPolicy:a.plan,
          contractedSenderSeats:order.contractedSenderSeats,monthlySubtotalYen:order.subtotalYen,fullMonthCapacityBytes:a.baseQuotaBytes};
        await c.query(`INSERT INTO commercial_entitlement_snapshots(organization_id,contract_revision,period_id,canonical_payload,canonical_sha256,source_order_id,source_revision,price_version_id,eligibility_approval_reference,effective_from,technical_plan_id,technical_plan_version,technical_policy,contracted_sender_seats,monthly_subtotal_yen,full_month_capacity_bytes)
          SELECT $1,$2,$3,$4::jsonb,encode(sha256(convert_to($4::jsonb::text,'UTF8')),'hex'),$5,1,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14`,
        [org,order.contractRevision,a.periodId,JSON.stringify(payload),id,order.priceVersionId,confirmed.eligibility_approval_reference,payload.effectiveFrom,a.plan.id,a.plan.version,JSON.stringify(a.plan),order.contractedSenderSeats,order.subtotalYen,a.baseQuotaBytes]);
        await this.usage.applyAllowanceInTransaction('payment-worker',a,tx);
      } else {
        await this.usage.grantCapacityInTransaction('payment-worker',{requestId:id,bytes:application.bytes,reason:'verified payment',externalReference:payment.gid},tx);
      }
      await c.query(`INSERT INTO audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_payment_applied','payment-worker',$1)`,[{organizationId:org,orderId:id,periodId:application.periodId,purpose:order.purpose}]);
      return 'COMMITTED';
    });
  }
}
