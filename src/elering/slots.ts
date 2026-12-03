import type { EleringSlot } from "./schemas.js";

export const SLOT_DURATION_MINUTES = 15;
export const SLOT_DURATION_SECONDS = SLOT_DURATION_MINUTES * 60;
export const SLOT_DURATION_MS = SLOT_DURATION_SECONDS * 1000;

const HOUR_MINUTES = 60;
const HOUR_MS = HOUR_MINUTES * 60 * 1000;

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
const ELERING_15M_SWITCH_MS = ELERING_15M_SWITCH_TIMESTAMP_SECONDS * 1000;

export type SlotDurationMinutes = 15 | 60;

export function eleringSlotDurationMinutes(timestampSeconds: number): SlotDurationMinutes {
  return timestampSeconds < ELERING_15M_SWITCH_TIMESTAMP_SECONDS
    ? HOUR_MINUTES
    : SLOT_DURATION_MINUTES;
}

export function eleringSlotDurationMs(timestampSeconds: number): number {
  return timestampSeconds < ELERING_15M_SWITCH_TIMESTAMP_SECONDS ? HOUR_MS : SLOT_DURATION_MS;
}

export function eleringSlotEndMs(slot: EleringSlot): number {
  return slot.timestamp * 1000 + eleringSlotDurationMs(slot.timestamp);
}

/**
 * Floor a UTC timestamp (ms) to the start of the Elering price slot that covers it,
 * using 60-minute slots before ELERING_15M_SWITCH_TIMESTAMP_SECONDS and 15-minute slots from it onward.
 */
export function alignToPriceSlotStartMs(timestampMs: number): number {
  const slotMs = eleringSlotDurationMs(Math.floor(timestampMs / 1000));
  return Math.floor(timestampMs / slotMs) * slotMs;
}

/**
 * List expected Elering slot start timestamps (ms) in `[startMs, endMs)`.
 * Aligns `startMs` up to the grid of its era (hourly before the 15-minute switch,
 * 15-minute from it onward) and steps forward using each slot's real duration.
 */
export function listExpectedSlotStartsMs(startMs: number, endMs: number): number[] {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) {
    return [];
  }

  const initialGridMs = startMs < ELERING_15M_SWITCH_MS ? HOUR_MS : SLOT_DURATION_MS;
  let cursorMs = Math.ceil(startMs / initialGridMs) * initialGridMs;
  const startsMs: number[] = [];

  while (cursorMs < endMs) {
    startsMs.push(cursorMs);
    cursorMs += eleringSlotDurationMs(Math.floor(cursorMs / 1000));
  }

  return startsMs;
}
