import { SLOT_DURATION_MS } from "../prices/format.js";

const HOUR_MS = 60 * 60 * 1000;

/**
 * Verified live against dashboard.elering.ee on 2026-11-28 (FI) and 2026-11-29 (EE, FI, LV, LT):
 * All four Nord Pool areas (EE, FI, LV, LT) switched from 60-minute to 15-minute market time units
 * at the same timestamp: delivery day 2025-10-01 00:00 CEST = 2025-09-30T22:00:00Z
 * (2025-10-01 01:00 Europe/Helsinki).
 * Last hourly slot (all four areas): 2025-09-30T21:00:00Z (timestamp 1759266000, 60 min).
 * First 15-minute slot (all four areas): 2025-09-30T22:00:00Z (timestamp 1759269600, 15 min).
 * Switch day 2025-09-30 UTC has 30 slots per area (22 hourly + 8 quarter-hour).
 */
export const ELERING_15M_SWITCH_TIMESTAMP_SECONDS = 1759269600;

export function eleringSlotDurationMs(timestampSeconds: number): number {
  return timestampSeconds < ELERING_15M_SWITCH_TIMESTAMP_SECONDS ? HOUR_MS : SLOT_DURATION_MS;
}
