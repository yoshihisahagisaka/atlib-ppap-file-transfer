import { identifier, integer, requireValue, sum, fullMonthCapacity, validateAllowance } from './commercialUsage';
import type { Allowance, UsagePlan } from './commercialUsage';
import { previewCommercialMonthlyPrice } from './commercialPricing';
import type { CommercialPriceVersionId } from './commercialPricing';
import { contractLocalDate, contractPeriod, validateContractPeriod } from './commercialContractPeriod';
import type { ContractPeriod } from './commercialContractPeriod';

/** Internal-only normalized evidence. This is NOT an external response parser or proof of payment.
 * The production adapter must independently verify the provider transaction before calling this module.
 * No runtime adapter or HTTP route is included in Phase 5-B1.
 */
export interface PaymentScope { readonly provider: 'subsc-pay'; readonly environment: 'test' | 'live'; readonly merchantId: string; }
export interface PaymentAmounts { readonly currency: 'JPY'; readonly subtotalYen: number; readonly taxYen: number; readonly totalYen: number; }
interface OrderBase extends PaymentScope, PaymentAmounts {
  readonly orderId: string; readonly organizationId: string; readonly cod: string;
  readonly contractRevision: number;
  readonly createdAt: number; readonly expiresAt: number;
}
type BaseContractTerms = {
  readonly priceVersionId: CommercialPriceVersionId; readonly contractedSenderSeats: number;
  readonly unSpecialEligibilityApproved: boolean; readonly plan: UsagePlan;
  readonly salesChannelId?:string; readonly priceRules?:unknown; readonly eligibilityRequired?:boolean;
};
export type ExpectedPaymentOrder = OrderBase & (
  | (BaseContractTerms & { readonly purpose: 'initial_contract'; readonly recurringId: null; readonly bindingId: string })
  | (BaseContractTerms & { readonly purpose: 'renewal'; readonly recurringId: string; readonly period: ContractPeriod })
  | { readonly purpose: 'additional_capacity'; readonly recurringId: null; readonly period: ContractPeriod; readonly additionalBytes: number }
);
export interface VerifiedCapture extends PaymentScope, PaymentAmounts {
  readonly cod: string; readonly gid: string; readonly recurringId: string | null;
  readonly status: 'captured'; readonly cancelled: false;
  readonly capturedAt: number; readonly verifiedAt: number;
  /** Set only for initial capture by the trusted provider-boundary verification. Not a raw nad field. */
  readonly confirmedInitialEndsAt: number | null;
}
export type PaymentApplication =
  | { readonly kind: 'base'; readonly orderId: string; readonly periodId: string; readonly period: ContractPeriod; readonly recurringId: string; readonly allowance: Allowance }
  | { readonly kind: 'extra'; readonly orderId: string; readonly periodId: string; readonly bytes: number };
function scope(value: PaymentScope): void {
  requireValue(value.provider === 'subsc-pay' && (value.environment === 'test' || value.environment === 'live'), 'INVALID_PAYMENT_SCOPE');
  identifier(value.merchantId);
}
function amounts(value: PaymentAmounts): void {
  requireValue(value.currency === 'JPY', 'PAYMENT_CURRENCY_MISMATCH');
  integer(value.subtotalYen, 'SUBTOTAL_YEN'); integer(value.taxYen, 'TAX_YEN'); integer(value.totalYen, 'TOTAL_YEN', 1);
  requireValue(sum(value.subtotalYen, value.taxYen) === value.totalYen, 'PAYMENT_AMOUNT_INCONSISTENT');
}
function cod(value: string): void {
  requireValue(typeof value === 'string' && /^[A-Za-z0-9]{1,50}$/.test(value), 'INVALID_PAYMENT_COD');
}
/** Use only a server-loaded approved order and verified, normalized capture; never an HTTP body.
 * This is a pure decision; DB uniqueness, locking, authorization, and reconciliation are subsequent gates.
 */
export function decidePaymentApplication(order: ExpectedPaymentOrder, payment: VerifiedCapture, now: number): PaymentApplication {
  scope(order); scope(payment); amounts(order); amounts(payment); cod(order.cod); cod(payment.cod);
  identifier(order.orderId); identifier(order.organizationId); identifier(payment.gid);
  integer(order.contractRevision, 'CONTRACT_REVISION', 1); integer(now, 'PAYMENT_NOW');
  integer(order.createdAt, 'ORDER_CREATED_AT'); integer(order.expiresAt, 'ORDER_EXPIRES_AT');
  integer(payment.capturedAt, 'CAPTURED_AT'); integer(payment.verifiedAt, 'VERIFIED_AT');
  requireValue(order.provider === payment.provider && order.environment === payment.environment && order.merchantId === payment.merchantId, 'PAYMENT_SCOPE_MISMATCH');
  requireValue(order.cod === payment.cod, 'PAYMENT_ORDER_MISMATCH');
  requireValue(payment.status === 'captured' && payment.cancelled === false, 'PAYMENT_NOT_CAPTURED');
  requireValue(order.subtotalYen === payment.subtotalYen && order.taxYen === payment.taxYen && order.totalYen === payment.totalYen, 'PAYMENT_AMOUNT_MISMATCH');
  requireValue(order.createdAt < order.expiresAt && payment.capturedAt >= order.createdAt && payment.capturedAt < order.expiresAt, 'PAYMENT_OUTSIDE_ORDER_WINDOW');
  requireValue(payment.capturedAt <= payment.verifiedAt && payment.verifiedAt <= now, 'PAYMENT_TIME_MISMATCH');
  requireValue(order.purpose === 'initial_contract' || order.purpose === 'renewal' || order.purpose === 'additional_capacity', 'INVALID_PAYMENT_PURPOSE');
  // Initial order exists before payment: derive its period only from the verified first capture.
  let p: ContractPeriod;
  if (order.purpose === 'initial_contract') {
    requireValue(order.recurringId === null && typeof payment.recurringId === 'string' && payment.confirmedInitialEndsAt !== null && order.contractRevision === 1, 'INITIAL_PAYMENT_BINDING_MISMATCH');
    p = contractPeriod({ bindingId: order.bindingId, sequence: 1, anchorLocalDate: contractLocalDate(payment.capturedAt),
      initialCapturedAt: payment.capturedAt, confirmedEndsAt: payment.confirmedInitialEndsAt });
  } else {
    requireValue(payment.confirmedInitialEndsAt === null, 'UNEXPECTED_INITIAL_PERIOD_BOUNDARY');
    p = validateContractPeriod(order.period);
  }
  requireValue(payment.capturedAt >= p.startsAt && payment.capturedAt < p.endsAt && now < p.endsAt, 'PAYMENT_PERIOD_REVIEW_REQUIRED');
  if (order.purpose === 'additional_capacity') {
    requireValue(order.recurringId === null && payment.recurringId === null, 'PAYMENT_RECURRING_MISMATCH');
    return { kind: 'extra', orderId: order.orderId, periodId: p.periodId, bytes: integer(order.additionalBytes, 'EXTRA_BYTES', 1) };
  }
  requireValue(typeof payment.recurringId === 'string', 'PAYMENT_RECURRING_REQUIRED');
  identifier(payment.recurringId);
  if (order.purpose === 'renewal') {
    requireValue(typeof order.recurringId === 'string' && order.recurringId === payment.recurringId && p.sequence > 1, 'PAYMENT_RECURRING_MISMATCH');
  }
  const price = previewCommercialMonthlyPrice(order.priceVersionId, order.contractedSenderSeats, { rules:order.priceRules,eligibilityRequired:order.eligibilityRequired,unSpecialEligibilityApproved: order.unSpecialEligibilityApproved === true });
  requireValue(price.status === 'CALCULATED' && price.monthlySubtotalYen === order.subtotalYen, 'PAYMENT_CONTRACT_PRICE_MISMATCH');
  requireValue(fullMonthCapacity(order.plan, order.contractedSenderSeats) === price.fullMonthCapacityBytes, 'PAYMENT_PLAN_CAPACITY_MISMATCH');
  const allowance: Allowance = {
    organizationId: order.organizationId, periodId: p.periodId, startsAt: p.startsAt, endsAt: p.endsAt,
    contractedSenders: order.contractedSenderSeats, baseQuotaBytes: price.fullMonthCapacityBytes,
    sourceOrderId: order.orderId, sourceRevision: 1, effectiveAt: payment.capturedAt, sendingEnabled: true,
    plan: { ...order.plan },
  };
  validateAllowance(allowance, now);
  return { kind: 'base', orderId: order.orderId, periodId: p.periodId, period: p, recurringId: payment.recurringId, allowance };
}
