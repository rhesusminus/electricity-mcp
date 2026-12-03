import type { EleringSlot } from "../elering/schemas.js";
import { eleringSlotDurationMs } from "../elering/slots.js";
import {
  SLOT_DURATION_MINUTES,
  SLOT_DURATION_MS,
  SLOT_DURATION_SECONDS,
  formatAveragePricePoint,
  toHundredths,
} from "./format.js";

export const MIN_WINDOW_MINUTES = SLOT_DURATION_MINUTES;
export const MAX_WINDOW_MINUTES = 1440;

export interface CheapestWindowMatch {
  windowStartTimestamp: number;
  windowEndTimestamp: number;
  averageEurPerMwh: number;
  averageCentsPerKwh: number;
  slots: EleringSlot[];
}

function validateDurationMinutes(durationMinutes: number): number {
  if (
    !Number.isInteger(durationMinutes) ||
    durationMinutes < MIN_WINDOW_MINUTES ||
    durationMinutes > MAX_WINDOW_MINUTES ||
    durationMinutes % SLOT_DURATION_MINUTES !== 0
  ) {
    throw new RangeError(
      `durationMinutes must be a multiple of ${String(SLOT_DURATION_MINUTES)} between ${String(MIN_WINDOW_MINUTES)} and ${String(MAX_WINDOW_MINUTES)}`,
    );
  }
  return durationMinutes / SLOT_DURATION_MINUTES;
}

function deduplicateSortedSlots(slots: readonly EleringSlot[]): EleringSlot[] {
  const sorted = [...slots].sort((a, b) => a.timestamp - b.timestamp);
  const unique: EleringSlot[] = [];
  for (const slot of sorted) {
    const previous = unique[unique.length - 1];
    if (previous === undefined || slot.timestamp !== previous.timestamp) {
      unique.push(slot);
    }
  }
  return unique;
}

function sumWindowHundredths(
  slots: readonly EleringSlot[],
  startIndex: number,
  length: number,
): number {
  let sumHundredths = 0;
  for (let i = startIndex; i < startIndex + length; i += 1) {
    const slot = slots[i];
    if (slot !== undefined) {
      sumHundredths += toHundredths(slot.price);
    }
  }
  return sumHundredths;
}

function locateBestWindowStart(
  slots: readonly EleringSlot[],
  windowSize: number,
): { startIndex: number; sumHundredths: number } | null {
  let runStart = 0;
  let best: { startIndex: number; sumHundredths: number } | null = null;

  for (let i = 0; i < slots.length; i += 1) {
    const current = slots[i];
    const previous = i > 0 ? slots[i - 1] : undefined;
    if (
      current !== undefined &&
      previous !== undefined &&
      current.timestamp - previous.timestamp !== SLOT_DURATION_SECONDS
    ) {
      runStart = i;
    }

    if (i - runStart + 1 >= windowSize) {
      const startIndex = i - windowSize + 1;
      const sumHundredths = sumWindowHundredths(slots, startIndex, windowSize);
      if (best === null || sumHundredths < best.sumHundredths) {
        best = { startIndex, sumHundredths };
      }
    }
  }

  return best;
}

/**
 * Expand pre-2025-10-01 hourly slots into four 15-minute slots at the same price.
 * Post-switch 15-minute slots are returned unchanged.
 */
export function toQuarterHourSlots(slots: readonly EleringSlot[]): EleringSlot[] {
  const expanded: EleringSlot[] = [];
  for (const slot of slots) {
    const steps = eleringSlotDurationMs(slot.timestamp) / SLOT_DURATION_MS;
    for (let i = 0; i < steps; i += 1) {
      expanded.push({
        timestamp: slot.timestamp + i * SLOT_DURATION_SECONDS,
        price: slot.price,
      });
    }
  }
  return expanded;
}

/**
 * Find the cheapest contiguous window across already-15-minute slots.
 * Ties are broken in favour of the earliest window. A window never spans missing slots.
 */
export function findCheapestQuarterHourWindow(
  slots: readonly EleringSlot[],
  durationMinutes: number,
): CheapestWindowMatch | null {
  const windowSize = validateDurationMinutes(durationMinutes);
  const uniqueSlots = deduplicateSortedSlots(slots);
  if (uniqueSlots.length < windowSize) {
    return null;
  }

  const best = locateBestWindowStart(uniqueSlots, windowSize);
  if (best === null) {
    return null;
  }

  const matchedSlots = uniqueSlots.slice(best.startIndex, best.startIndex + windowSize);
  const firstSlot = matchedSlots[0];
  const lastSlot = matchedSlots[matchedSlots.length - 1];
  if (firstSlot === undefined || lastSlot === undefined) {
    return null;
  }

  const average = formatAveragePricePoint(best.sumHundredths, windowSize);
  return {
    windowStartTimestamp: firstSlot.timestamp,
    windowEndTimestamp: lastSlot.timestamp + SLOT_DURATION_SECONDS,
    averageEurPerMwh: average.eurPerMwh,
    averageCentsPerKwh: average.centsPerKwh,
    slots: matchedSlots,
  };
}

/**
 * Find the contiguous 15-minute slot window of `durationMinutes` with the lowest average price.
 * Hourly slots before 2025-10-01 are split into four 15-minute slots at the same price.
 * Ties are broken in favour of the earliest window. A window never spans missing slots.
 */
export function findCheapestWindow(
  slots: readonly EleringSlot[],
  durationMinutes: number,
): CheapestWindowMatch | null {
  return findCheapestQuarterHourWindow(toQuarterHourSlots(slots), durationMinutes);
}
