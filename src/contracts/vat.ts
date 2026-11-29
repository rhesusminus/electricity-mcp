import { AREA_TIMEZONES } from "../prices/areas.js";
import { getLocalMidnight } from "../prices/range.js";

export interface VatPeriod {
  /** Inclusive start date in Europe/Helsinki (YYYY-MM-DD), or null for earliest period. */
  fromDate: string | null;
  /** Inclusive UTC timestamp (ms) where this rate starts, or -Infinity for earliest period. */
  startMs: number;
  /** Finnish VAT rate as a decimal (e.g. 0.255 for 25.5%). */
  rate: number;
}

const HELSINKI_TZ = AREA_TIMEZONES.FI;

function parseHelsinkiDateStartMs(dateStr: string): number {
  const [yearStr, monthStr, dayStr] = dateStr.split("-");
  return getLocalMidnight(Number(yearStr), Number(monthStr), Number(dayStr), HELSINKI_TZ).getTime();
}

function makeVatPeriod(fromDate: string | null, rate: number): VatPeriod {
  return {
    fromDate,
    startMs: fromDate === null ? Number.NEGATIVE_INFINITY : parseHelsinkiDateStartMs(fromDate),
    rate,
  };
}

/**
 * Finnish electricity VAT rates by delivery date in Europe/Helsinki (source: vero.fi):
 * - until 2022-11-30: 24%
 * - 2022-12-01 to 2023-04-30: 10% (temporary reduction)
 * - 2023-05-01 to 2024-08-31: 24%
 * - from 2024-09-01: 25.5%
 */
export const FI_VAT_PERIODS: readonly VatPeriod[] = [
  makeVatPeriod(null, 0.24),
  makeVatPeriod("2022-12-01", 0.1),
  makeVatPeriod("2023-05-01", 0.24),
  makeVatPeriod("2024-09-01", 0.255),
];

export function vatRateAtMs(timestampMs: number): number {
  if (!Number.isFinite(timestampMs)) {
    throw new Error(`VAT lookup needs a finite timestamp, got ${String(timestampMs)}.`);
  }
  // The first period starts at -Infinity, so every finite timestamp has a match.
  const period = FI_VAT_PERIODS.findLast((candidate) => timestampMs >= candidate.startMs);
  if (period === undefined) {
    throw new Error("FI_VAT_PERIODS must start with a period from -Infinity.");
  }
  return period.rate;
}

export function vatRateAt(date: Date): number {
  return vatRateAtMs(date.getTime());
}
