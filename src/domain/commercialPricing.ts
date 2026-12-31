import { type ContractPeriod, contractAnniversaryAt, contractLocalDate, validateContractPeriod } from './commercialContractPeriod';

export const COMMERCIAL_PRICE_VERSION_IDS = {
  general: 'issue-13-general-v1',
  unSpecial: 'issue-13-un-special-v1',
} as const;

export type CommercialPriceVersionId = string;
export interface CommercialPriceRules { lowerTierMax:10; lowerBaseYen:number; upperBaseYen:number; perSenderYen:number; quoteFrom:51 }
export interface CommercialPricingOptions { rules?:unknown; eligibilityRequired?:boolean; unSpecialEligibilityApproved?:boolean }
export const COMMERCIAL_PRICE_RULES = {
  [COMMERCIAL_PRICE_VERSION_IDS.general]: { lowerTierMax:10, lowerBaseYen:1500, upperBaseYen:3000, perSenderYen:300, quoteFrom:51 },
  [COMMERCIAL_PRICE_VERSION_IDS.unSpecial]: { lowerTierMax:10, lowerBaseYen:1200, upperBaseYen:2500, perSenderYen:200, quoteFrom:51 },
} as const satisfies Record<string,CommercialPriceRules>;

export function approvedCommercialRules(id:string,options:CommercialPricingOptions):CommercialPriceRules {
  const old=Object.prototype.hasOwnProperty.call(COMMERCIAL_PRICE_RULES,id)?COMMERCIAL_PRICE_RULES[id as keyof typeof COMMERCIAL_PRICE_RULES]:undefined;
  const r=(options.rules??old) as CommercialPriceRules|undefined;
  if(!/^[A-Za-z0-9_.:-]{1,160}$/.test(id)||!r||typeof r!=='object'||Object.keys(r).length!==5||r.lowerTierMax!==10||r.quoteFrom!==51||
    ![r.lowerBaseYen,r.upperBaseYen,r.perSenderYen].every(v=>Number.isSafeInteger(v)&&v>=0)||r.upperBaseYen<r.lowerBaseYen||r.lowerBaseYen+r.perSenderYen<=0||
    r.upperBaseYen+50*r.perSenderYen>9090909||(!old&&typeof options.eligibilityRequired!=='boolean')||
    (old&&(Object.keys(old) as (keyof CommercialPriceRules)[]).some(k=>old[k]!==r[k]))||
    (old&&options.eligibilityRequired!==undefined&&options.eligibilityRequired!==(id===COMMERCIAL_PRICE_VERSION_IDS.unSpecial))) throw new CommercialPricingInputError('INVALID_PRICE_VERSION');
  return r;
}

export type CommercialPricePreview =
  | { status: 'CALCULATED'; priceVersionId: CommercialPriceVersionId; contractedSenderSeats: number;
      monthlySubtotalYen: number; fullMonthCapacityBytes: number }
  | { status: 'QUOTE_REQUIRED'; priceVersionId: CommercialPriceVersionId; contractedSenderSeats: number };

export class CommercialPricingInputError extends Error {
  constructor(public readonly code: 'INVALID_PRICE_VERSION' | 'INVALID_SENDER_SEATS' | 'ELIGIBILITY_NOT_APPROVED' | 'INVALID_CHANGE_TIME') {
    super(code);
  }
}

const FIVE_GB_BYTES = 5_000_000_000;

/** Tax-exclusive preview only. It never finalizes an invoice, tax, proration, discount or eligibility. */
export function previewCommercialMonthlyPrice(
  priceVersionId: CommercialPriceVersionId,
  contractedSenderSeats: number,
  options: CommercialPricingOptions = {},
): CommercialPricePreview {
  const rules=approvedCommercialRules(priceVersionId,options);
  if (!Number.isSafeInteger(contractedSenderSeats) || contractedSenderSeats <= 0) {
    throw new CommercialPricingInputError('INVALID_SENDER_SEATS');
  }
  if (contractedSenderSeats > Math.floor(Number.MAX_SAFE_INTEGER / FIVE_GB_BYTES)) {
    throw new CommercialPricingInputError('INVALID_SENDER_SEATS');
  }
  if ((options.eligibilityRequired ?? priceVersionId === COMMERCIAL_PRICE_VERSION_IDS.unSpecial) && options.unSpecialEligibilityApproved !== true) {
    throw new CommercialPricingInputError('ELIGIBILITY_NOT_APPROVED');
  }
  if (contractedSenderSeats > 50) {
    return { status: 'QUOTE_REQUIRED', priceVersionId, contractedSenderSeats };
  }
  const lowerTier=contractedSenderSeats<=rules.lowerTierMax;
  const baseYen=lowerTier?rules.lowerBaseYen:rules.upperBaseYen,perSenderYen=rules.perSenderYen;
  const monthlySubtotalYen = baseYen + perSenderYen * contractedSenderSeats;
  const fullMonthCapacityBytes = FIVE_GB_BYTES * contractedSenderSeats;
  if (!Number.isSafeInteger(monthlySubtotalYen) || !Number.isSafeInteger(fullMonthCapacityBytes)) {
    throw new CommercialPricingInputError('INVALID_SENDER_SEATS');
  }
  return { status: 'CALCULATED', priceVersionId, contractedSenderSeats, monthlySubtotalYen, fullMonthCapacityBytes };
}


export interface CommercialChangeAmounts {
  readonly subtotalYen: number;
  readonly taxYen: number;
  readonly totalYen: number;
}

export type CommercialContractChangePreview =
  | { status: 'QUOTE_REQUIRED'; priceVersionId: CommercialPriceVersionId; currentSeats: number; requestedSeats: number }
  | { status: 'CALCULATED'; priceVersionId: CommercialPriceVersionId; periodId: string;
      currentSeats: number; requestedSeats: number;
      change: 'INCREASE' | 'DECREASE' | 'CANCEL' | 'UNCHANGED';
      /** Increase becomes effective only after verified payment and scheduled amount confirmation. */
      timing: 'AFTER_VERIFICATION' | 'NEXT_RENEWAL' | 'NONE';
      nextRenewalAt: number; quoteExpiresAt: number; periodDays: number; remainingDays: number;
      dueNow: CommercialChangeAmounts; nextRecurring: CommercialChangeAmounts };

function commercialChangeAmounts(subtotalYen: number): CommercialChangeAmounts {
  // Existing commercialManualPayment contract: 10% tax, rounded down per payment.
  const taxYen = Math.floor(subtotalYen / 10);
  return { subtotalYen, taxYen, totalYen: subtotalYen + taxYen };
}

/** Pure server-side preview; no authorization, charge, schedule update or entitlement mutation. */
export function previewCommercialContractChange(input: {
  priceVersionId: CommercialPriceVersionId; currentSeats: number; requestedSeats: number;
  period: ContractPeriod; requestedAt: number;
}, options: CommercialPricingOptions = {}): CommercialContractChangePreview {
  const { priceVersionId, currentSeats, requestedSeats, requestedAt } = input;
  const current = previewCommercialMonthlyPrice(priceVersionId, currentSeats, options);
  if (!Number.isSafeInteger(requestedSeats) || requestedSeats < 0) {
    throw new CommercialPricingInputError('INVALID_SENDER_SEATS');
  }
  const next = requestedSeats === 0 ? null : previewCommercialMonthlyPrice(priceVersionId, requestedSeats, options);
  const period = validateContractPeriod(input.period);
  if (!Number.isSafeInteger(requestedAt) || requestedAt < period.startsAt || requestedAt >= period.endsAt) {
    throw new CommercialPricingInputError('INVALID_CHANGE_TIME');
  }
  if (current.status === 'QUOTE_REQUIRED' || next?.status === 'QUOTE_REQUIRED') {
    return { status: 'QUOTE_REQUIRED', priceVersionId, currentSeats, requestedSeats };
  }
  const DAY_MS = 86_400_000;
  const periodStartDay = contractAnniversaryAt(contractLocalDate(period.startsAt), 0);
  const requestDay = contractAnniversaryAt(contractLocalDate(requestedAt), 0);
  const periodDays = (period.endsAt - periodStartDay) / DAY_MS;
  const remainingDays = (period.endsAt - requestDay) / DAY_MS;
  const nextSubtotal = next?.monthlySubtotalYen ?? 0;
  const change = requestedSeats > currentSeats ? 'INCREASE' : requestedSeats === 0 ? 'CANCEL' :
    requestedSeats < currentSeats ? 'DECREASE' : 'UNCHANGED';
  // Include the requested JST calendar day; exclude the next renewal day.
  // Round the positive tax-exclusive difference down once, including any tier transition.
  const immediateSubtotal = change === 'INCREASE' ?
    Math.floor((nextSubtotal - current.monthlySubtotalYen) * remainingDays / periodDays) : 0;
  return { status: 'CALCULATED', priceVersionId, periodId: period.periodId, currentSeats, requestedSeats, change,
    timing: change === 'INCREASE' ? 'AFTER_VERIFICATION' : change === 'UNCHANGED' ? 'NONE' : 'NEXT_RENEWAL',
    nextRenewalAt: period.endsAt, quoteExpiresAt: Math.min(requestDay + DAY_MS, period.endsAt),
    periodDays, remainingDays, dueNow: commercialChangeAmounts(immediateSubtotal),
    nextRecurring: commercialChangeAmounts(nextSubtotal) };
}
