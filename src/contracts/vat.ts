import { AREA_TIMEZONES } from "../prices/areas.js";
import { getLocalMonthStart } from "../prices/range.js";

export interface VatPeriod {
  /** Inclusive start date in Europe/Helsinki (YYYY-MM-DD), or null for earliest period. */
  fromDate: string | null;
  /** Exclusive UTC timestamp where this rate starts, or -Infinity for earliest period. */
  startMs: number;
  /** Finnish VAT rate as a decimal (e.g. 0.255 for 25.5%). */
  rate: number;
}

const HELSINKI_TZ = AREA_TIMEZONES.FI;

/**
 * Finnish electricity VAT rates by delivery date in Europe/Helsinki (source: vero.fi):
 * - until 2022-11-30: 24%
 * - 2022-12-01 to 2023-04-30: 10% (temporary reduction)
 * - 2023-05-01 to 2024-08-31: 24%
 * - from 2024-09-01: 25.5%
 */
export const FI_VAT_PERIODS: readonly VatPeriod[] = [
  { fromDate: null, startMs: Number.NEGATIVE_INFINITY, rate: 0.24 },
  {
    fromDate: "2022-12-01",
    startMs: getLocalMonthStart(2022, 12, HELSINKI_TZ).getTime(),
    rate: 0.1,
  },
  {
    fromDate: "2023-05-01",
    startMs: getLocalMonthStart(2023, 5, HELSINKI_TZ).getTime(),
    rate: 0.24,
  },
  {
    fromDate: "2024-09-01",
    startMs: getLocalMonthStart(2024, 9, HELSINKI_TZ).getTime(),
    rate: 0.255,
  },
];

export function vatRateAtMs(timestampMs: number): number {
  let rate = 0.24;
  for (const period of FI_VAT_PERIODS) {
    if (timestampMs >= period.startMs) {
      rate = period.rate;
    } else {
      break;
    }
  }
  return rate;
}

export function vatRateAt(date: Date): number {
  return vatRateAtMs(date.getTime());
}
