export const COMMERCIAL_PRICE_VERSION_IDS = {
  general: 'issue-13-general-v1',
  unSpecial: 'issue-13-un-special-v1',
} as const;

export type CommercialPriceVersionId = typeof COMMERCIAL_PRICE_VERSION_IDS[keyof typeof COMMERCIAL_PRICE_VERSION_IDS];
export const COMMERCIAL_PRICE_RULES = {
  [COMMERCIAL_PRICE_VERSION_IDS.general]: { lowerTierMax:10, lowerBaseYen:1500, upperBaseYen:3000, perSenderYen:300, quoteFrom:51 },
  [COMMERCIAL_PRICE_VERSION_IDS.unSpecial]: { lowerTierMax:10, lowerBaseYen:1200, upperBaseYen:2500, perSenderYen:200, quoteFrom:51 },
} as const;

export type CommercialPricePreview =
  | { status: 'CALCULATED'; priceVersionId: CommercialPriceVersionId; contractedSenderSeats: number;
      monthlySubtotalYen: number; fullMonthCapacityBytes: number }
  | { status: 'QUOTE_REQUIRED'; priceVersionId: CommercialPriceVersionId; contractedSenderSeats: number };

export class CommercialPricingInputError extends Error {
  constructor(public readonly code: 'INVALID_PRICE_VERSION' | 'INVALID_SENDER_SEATS' | 'ELIGIBILITY_NOT_APPROVED') {
    super(code);
  }
}

const FIVE_GB_BYTES = 5_000_000_000;

/** Tax-exclusive preview only. It never finalizes an invoice, tax, proration, discount or eligibility. */
export function previewCommercialMonthlyPrice(
  priceVersionId: CommercialPriceVersionId,
  contractedSenderSeats: number,
  options: { unSpecialEligibilityApproved?: boolean } = {},
): CommercialPricePreview {
  if (!Object.values(COMMERCIAL_PRICE_VERSION_IDS).includes(priceVersionId)) {
    throw new CommercialPricingInputError('INVALID_PRICE_VERSION');
  }
  if (!Number.isSafeInteger(contractedSenderSeats) || contractedSenderSeats <= 0) {
    throw new CommercialPricingInputError('INVALID_SENDER_SEATS');
  }
  if (contractedSenderSeats > Math.floor(Number.MAX_SAFE_INTEGER / FIVE_GB_BYTES)) {
    throw new CommercialPricingInputError('INVALID_SENDER_SEATS');
  }
  if (priceVersionId === COMMERCIAL_PRICE_VERSION_IDS.unSpecial && options.unSpecialEligibilityApproved !== true) {
    throw new CommercialPricingInputError('ELIGIBILITY_NOT_APPROVED');
  }
  if (contractedSenderSeats > 50) {
    return { status: 'QUOTE_REQUIRED', priceVersionId, contractedSenderSeats };
  }
  const rules=COMMERCIAL_PRICE_RULES[priceVersionId],lowerTier=contractedSenderSeats<=rules.lowerTierMax;
  const baseYen=lowerTier?rules.lowerBaseYen:rules.upperBaseYen,perSenderYen=rules.perSenderYen;
  const monthlySubtotalYen = baseYen + perSenderYen * contractedSenderSeats;
  const fullMonthCapacityBytes = FIVE_GB_BYTES * contractedSenderSeats;
  if (!Number.isSafeInteger(monthlySubtotalYen) || !Number.isSafeInteger(fullMonthCapacityBytes)) {
    throw new CommercialPricingInputError('INVALID_SENDER_SEATS');
  }
  return { status: 'CALCULATED', priceVersionId, contractedSenderSeats, monthlySubtotalYen, fullMonthCapacityBytes };
}
