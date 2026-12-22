/** Existing Phase 5-C connector; no listener, credentials or automatic live runtime composition. */
import { decidePaymentApplication, type ExpectedPaymentOrder, type VerifiedCapture } from '../domain/commercialPayment';
import { identifier, requireValue } from '../domain/commercialUsage';
import type { CommercialPaymentService } from './commercialPaymentService';
import type { UsageSqlPool } from './pgCommercialUsageStore';
import { initialOrder, captureRequest, parseCapture, hold, positiveProviderId, validateAmount,
  type CaptureAck, type Hold, type ProviderTransport } from '../lib/subscPayCommercialProtocol';

type Writer = Pick<CommercialPaymentService,'applyVerifiedCapture'|'reconcile'>;
type Key = Readonly<{organizationId:string;orderId:string}>;
export interface ApprovedOrderReader {
  load(key: Key): Promise<ExpectedPaymentOrder|null>;
}
export type AttemptOutcome = CaptureAck | Hold;
export interface InitialAttemptStore extends ApprovedOrderReader {
  /** Atomically persisted before any external request; false/throw must never send. */
  claim(order: ExpectedPaymentOrder): Promise<boolean>;
  finish(order: ExpectedPaymentOrder,outcome: AttemptOutcome): Promise<boolean>;
  outcome(order: ExpectedPaymentOrder): Promise<AttemptOutcome|null>;
}
/**
 * Separate connector pool; no entitlement/capture write privilege. All statements
 * autocommit; no DB tx across HTTP. A lost claim COMMIT is HOLD, not a retry.
 * SQL candidate in docs/commercial-subscpay-attempt.phase5c.draft.sql.
 */
export class PgSubscPayAttemptStore implements InitialAttemptStore {
  constructor(private readonly pool: UsageSqlPool,private readonly liveMerchantId?:string) {}
  private async rows(sql: string,args: unknown[]) {
    const c=await this.pool.connect();
    try{return (await c.query(sql,args)).rows;}finally{c.release();}
  }
  async load(key: Key): Promise<ExpectedPaymentOrder|null> {
    const r=await this.rows(`SELECT o.expected_order FROM commercial_payment_orders o
      JOIN organizations z ON z.id=o.organization_id AND z.status='active'
      WHERE o.organization_id=$1 AND o.order_id=$2`,[key.organizationId,key.orderId]);
    if(r.length===0)return null;
    requireValue(r.length===1,'APPROVED_ORDER_AMBIGUOUS');
    return scoped(r[0]!.expected_order as ExpectedPaymentOrder,key,this.liveMerchantId);
  }
  async claim(order: ExpectedPaymentOrder): Promise<boolean> {
    scoped(order,order,this.liveMerchantId);
    const r=await this.rows(`INSERT INTO commercial_subscpay_initial_attempts(organization_id,order_id)
      SELECT o.organization_id,o.order_id FROM commercial_payment_orders o
      JOIN organizations z ON z.id=o.organization_id AND z.status='active'
      WHERE o.organization_id=$1 AND o.order_id=$2 AND o.expected_order=$3::jsonb
      AND o.purpose='initial_contract' AND o.environment=$4 AND ($4='test' OR o.merchant_id=$5)
      AND (o.expected_order->>'createdAt')::bigint <= extract(epoch FROM clock_timestamp())*1000
      AND (o.expected_order->>'expiresAt')::bigint > extract(epoch FROM clock_timestamp())*1000
      AND NOT EXISTS(SELECT 1 FROM commercial_payment_captures p WHERE p.organization_id=o.organization_id AND p.purpose='initial_contract')
      ON CONFLICT DO NOTHING RETURNING order_id`,[order.organizationId,order.orderId,JSON.stringify(order),this.liveMerchantId===undefined?'test':'live',this.liveMerchantId??null]);
    return r.length===1;
  }
  async finish(order: ExpectedPaymentOrder,outcome: AttemptOutcome): Promise<boolean> {
    // Persist only fixed ACK fields or fixed reason code, never raw provider data.
    const r=await this.rows(`INSERT INTO commercial_subscpay_initial_outcomes(organization_id,order_id,result)
      VALUES($1,$2,$3::jsonb) ON CONFLICT DO NOTHING RETURNING order_id`,
      [order.organizationId,order.orderId,JSON.stringify(outcome)]);
    return r.length===1;
  }
  async outcome(order: ExpectedPaymentOrder): Promise<AttemptOutcome|null> {
    const r=await this.rows(`SELECT result FROM commercial_subscpay_initial_outcomes WHERE organization_id=$1 AND order_id=$2`,
      [order.organizationId,order.orderId]);
    requireValue(r.length<=1,'ATTEMPT_OUTCOME_AMBIGUOUS');
    return r[0]?.result as AttemptOutcome|undefined ?? null;
  }
}
function scoped(o: ExpectedPaymentOrder|null,k: Key,liveMerchantId?:string): ExpectedPaymentOrder {
  requireValue(o && o.organizationId===k.organizationId && o.orderId===k.orderId &&
    o.provider==='subsc-pay' && (liveMerchantId===undefined?o.environment==='test':/^\d{6}$/.test(liveMerchantId)&&o.environment==='live'&&o.merchantId===liveMerchantId),'ORDER_SCOPE_OR_LIVE_DISABLED');
  return o;
}
/**
 * P4-A CAS-before-network pattern, now using durable single-use approved order
 * claim instead of the private test file journal. Live merchant scope is explicit and still requires a separate independent confirmation.
 * Only call with a server-authenticated/authorized checkout context; no such
 * route is mounted in this candidate. 3DS callback is just request acceptance.
 */
export class SubscPayInitialCaptureCandidate {
  constructor(private readonly store: InitialAttemptStore,private readonly transport: ProviderTransport,
    private readonly now: ()=>number=Date.now,private readonly liveMerchantId?:string) {}
  async capture(key: Key,approvedEmail: string,token: string,authRequestAccepted: boolean): Promise<AttemptOutcome> {
    if(authRequestAccepted!==true)return hold('3DS_REQUEST_NOT_ACCEPTED');
    let o: ExpectedPaymentOrder, order: ReturnType<typeof initialOrder>, req: ReturnType<typeof captureRequest>;
    try{
      identifier(key.organizationId);identifier(key.orderId);
      o=scoped(await this.store.load(key),key,this.liveMerchantId);
      order=initialOrder(o,approvedEmail,this.now());
      req=captureRequest(order,token);
    }catch{return hold('ORDER_OR_REQUEST_INVALID');}
    try{if(!await this.store.claim(o))return hold('ALREADY_CLAIMED_OR_ORDER_CHANGED');}
    catch{return hold('CLAIM_UNKNOWN');}
    let outcome: AttemptOutcome;
    try{
      if(this.now()>=o.expiresAt)outcome=hold('ORDER_EXPIRED_AFTER_CLAIM');
      else {
        const response=await this.transport(req);
        outcome=parseCapture(response.status,response.body,order);
      }
    }catch{outcome=hold('TRANSPORT_UNKNOWN');}
    try{if(!await this.store.finish(o,outcome))return hold('FINALIZE_UNKNOWN');}
    catch{return hold('FINALIZE_UNKNOWN');}
    return outcome;
  }
}
/**
 * Independently verified provider facts, NOT a callback, raw P4-A ACK, user
 * input, or a synthesized value from the expected order.
 * Fixture-only until merchant-specific authenticated lookup/notification
 * and field mapping are proven. Never implement this port by echoing an order.
 */
export interface IndependentVerifiedCaptureReader {
  lookup(scope: Readonly<{provider:'subsc-pay';environment:'test';merchantId:string;gid:string}>):
    Promise<unknown>;
}
function normalized(raw: unknown,order: ExpectedPaymentOrder,gid: string,now: number): VerifiedCapture {
  requireValue(raw && typeof raw==='object' && !Array.isArray(raw),'VERIFICATION_NOT_AVAILABLE');
  const r=raw as Record<string,unknown>;
  requireValue(r.source==='independent-provider-fixture' && r.provider==='subsc-pay' &&
    r.environment==='test' && r.merchantId===order.merchantId && r.cod===order.cod &&
    r.status==='captured' && r.cancelled===false && r.currency==='JPY' && r.shippingYen===0 &&
    r.gid===gid && positiveProviderId(r.gid) &&
    (r.recurringId===null||positiveProviderId(r.recurringId)) &&
    typeof r.subtotalYen==='number' && typeof r.taxYen==='number' && typeof r.totalYen==='number' &&
    typeof r.capturedAt==='number' && typeof r.verifiedAt==='number' &&
    (r.confirmedInitialEndsAt===null||typeof r.confirmedInitialEndsAt==='number'),'VERIFICATION_MISMATCH');
  // Explicit projection: no approval code, card data, token, email or raw JSON.
  const p: VerifiedCapture={
    provider:r.provider,environment:r.environment,merchantId:r.merchantId as string,cod:r.cod as string,
    gid:r.gid,recurringId:r.recurringId,status:r.status,cancelled:r.cancelled,currency:r.currency,
    subtotalYen:r.subtotalYen,taxYen:r.taxYen,totalYen:r.totalYen,capturedAt:r.capturedAt,
    verifiedAt:r.verifiedAt,confirmedInitialEndsAt:r.confirmedInitialEndsAt
  };
  validateAmount(p);
  requireValue(p.subtotalYen===order.subtotalYen && p.taxYen===order.taxYen && p.totalYen===order.totalYen &&
    [p.capturedAt,p.verifiedAt,now].every(Number.isSafeInteger) &&
    p.capturedAt>=order.createdAt && p.capturedAt<order.expiresAt &&
    p.capturedAt<=p.verifiedAt && p.verifiedAt<=now,'VERIFICATION_MISMATCH');
  return p;
}
export type ApplyResult = Hold | Readonly<{status:'COMMITTED'|'ALREADY_COMMITTED'|'RECONCILED_COMMITTED'}>;
/**
 * Same result path for initial/renewal/additional. Does not make any provider
 * write call. A fresh independent lookup is mandatory even on replay; the
 * Phase 5-B transaction remains the only entitlement writer.
 */
export class SubscPayVerifiedResultCandidate {
  constructor(private readonly store: InitialAttemptStore,private readonly reader: IndependentVerifiedCaptureReader,
    private readonly writer: Writer,private readonly now:()=>number=Date.now) {}
  async apply(key: Key,gid: string): Promise<ApplyResult> {
    let o: ExpectedPaymentOrder,p: VerifiedCapture;
    try{
      identifier(key.organizationId);identifier(key.orderId);
      requireValue(positiveProviderId(gid),'INVALID_GID');
      o=scoped(await this.store.load(key),key);
      p=normalized(await this.reader.lookup({provider:'subsc-pay',environment:'test',merchantId:o.merchantId,gid}),o,gid,this.now());
      if(o.purpose==='initial_contract'){
        const ack=await this.store.outcome(o);
        // Unknown or lost ACK may be reconciled manually later by a separately
        // approved path; this candidate never grants on ambiguous local state.
        requireValue(ack?.status==='CAPTURE_ACK' && ack.gid===p.gid && ack.acid===p.recurringId &&
          ack.cod===p.cod && ack.total===p.totalYen && ack.subtotal===p.subtotalYen &&
          ack.tax===p.taxYen && ack.shipping===0,'INITIAL_ACK_MISMATCH');
      }
      // Existing service detects an exact prior commit even after the period,
      // without attempting a second provider payment.
      if(await this.writer.reconcile(key.organizationId,key.orderId,p)==='COMMITTED')return {status:'ALREADY_COMMITTED'};
      decidePaymentApplication(o,p,this.now());
    }catch{return hold('VERIFICATION_OR_ORDER_HOLD');}
    try{return {status:await this.writer.applyVerifiedCapture(key.organizationId,key.orderId,p)};}
    catch{
      // COMMIT can have succeeded even if the client lost the response. Read
      // only once, never automatically invoke apply or CAPTURE a second time.
      try{
        if(await this.writer.reconcile(key.organizationId,key.orderId,p)==='COMMITTED')return {status:'RECONCILED_COMMITTED'};
      }catch{/* preserve HOLD */}
      return hold('DB_RECONCILIATION_REQUIRED');
    }
  }
}
