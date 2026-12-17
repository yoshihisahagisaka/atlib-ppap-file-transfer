import { identifier, integer, requireValue } from './commercialUsage';

/** Phase 5-B1: internal anniversary-period candidate. Not a provider calendar adapter. */
export interface ContractPeriod {
  readonly bindingId: string;
  readonly sequence: number;
  readonly anchorLocalDate: string;
  readonly initialCapturedAt: number;
  readonly periodId: string;
  readonly startsAt: number;
  readonly endsAt: number;
}
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
function dateParts(value: string): { year: number; month: number; day: number } {
  requireValue(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), 'INVALID_CONTRACT_DATE');
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7)), day = Number(value.slice(8, 10));
  requireValue(year >= 2000 && year <= 9999 && month >= 1 && month <= 12 && day >= 1 && day <= 31, 'INVALID_CONTRACT_DATE');
  const utc = new Date(Date.UTC(year, month - 1, day));
  requireValue(utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day, 'INVALID_CONTRACT_DATE');
  return { year, month, day };
}
export function contractLocalDate(at: number): string {
  integer(at, 'CONTRACT_TIME');
  const shifted = new Date(at + JST_OFFSET_MS);
  requireValue(Number.isFinite(shifted.getTime()) && shifted.getUTCFullYear() >= 2000 && shifted.getUTCFullYear() <= 9999, 'INVALID_CONTRACT_TIME');
  return shifted.toISOString().slice(0, 10);
}
/** Preserve the original anchor day; clamp only the target month (SSG010 simulator evidence). */
export function contractAnniversaryAt(anchorLocalDate: string, monthOffset: number): number {
  const { year, month, day } = dateParts(anchorLocalDate);
  integer(monthOffset, 'CONTRACT_MONTH_OFFSET');
  const index = year * 12 + month - 1 + monthOffset;
  const targetYear = Math.floor(index / 12), targetMonth = index % 12;
  requireValue(Number.isSafeInteger(index) && targetYear <= 9999, 'INVALID_CONTRACT_MONTH_OFFSET');
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return Date.UTC(targetYear, targetMonth, Math.min(day, lastDay)) - JST_OFFSET_MS;
}
/** The caller must supply a confirmed boundary; this function never guesses provider dates. */
export function contractPeriod(input: {
  bindingId: string; sequence: number; anchorLocalDate: string;
  initialCapturedAt: number; confirmedEndsAt: number;
}): ContractPeriod {
  const bindingId = identifier(input.bindingId), sequence = integer(input.sequence, 'CONTRACT_SEQUENCE', 1);
  integer(input.initialCapturedAt, 'INITIAL_CAPTURED_AT');
  integer(input.confirmedEndsAt, 'CONFIRMED_PERIOD_END');
  const anchorAt = contractAnniversaryAt(input.anchorLocalDate, 0);
  requireValue(contractLocalDate(input.initialCapturedAt) === input.anchorLocalDate && input.initialCapturedAt >= anchorAt, 'CONTRACT_ANCHOR_MISMATCH');
  const startsAt = sequence === 1 ? input.initialCapturedAt : contractAnniversaryAt(input.anchorLocalDate, sequence - 1);
  const endsAt = contractAnniversaryAt(input.anchorLocalDate, sequence);
  requireValue(endsAt === input.confirmedEndsAt && startsAt < endsAt, 'CONTRACT_PERIOD_BOUNDARY_MISMATCH');
  return { bindingId, sequence, anchorLocalDate: input.anchorLocalDate, initialCapturedAt: input.initialCapturedAt, periodId: identifier(`contract:${bindingId}:${sequence}`), startsAt, endsAt };
}

/** Revalidate persisted period fields, including the original anchor and exact boundary. */
export function validateContractPeriod(period: ContractPeriod): ContractPeriod {
  const checked = contractPeriod({ bindingId: period.bindingId, sequence: period.sequence,
    anchorLocalDate: period.anchorLocalDate, initialCapturedAt: period.initialCapturedAt,
    confirmedEndsAt: period.endsAt });
  requireValue(period.periodId === checked.periodId && period.startsAt === checked.startsAt, 'CONTRACT_PERIOD_MISMATCH');
  return checked;
}
