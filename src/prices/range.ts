import { z } from "zod";
import type { EleringSlot } from "../elering/schemas.js";
import { AREA_TIMEZONES, type Area } from "./areas.js";
import { SLOT_DURATION_MS } from "./format.js";

export const MAX_RANGE_DAYS = 7;
export const MAX_RANGE_MS = MAX_RANGE_DAYS * 24 * 60 * 60 * 1000;

const isoDateTimeWithOffsetSchema = z.iso.datetime({ offset: true });

export class RangeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RangeValidationError";
  }
}

export interface TimeRange {
  start: Date;
  end: Date;
}

export interface ResolveTimeRangeOptions {
  start?: string | undefined;
  end?: string | undefined;
  defaultStart: Date;
  defaultEnd: Date;
  maxSpanMs?: number | undefined;
}

export function parseIsoDateTime(value: string, fieldName: string): Date {
  const parsed = isoDateTimeWithOffsetSchema.safeParse(value);
  if (!parsed.success) {
    throw new RangeValidationError(
      `Invalid ${fieldName} "${value}": must be an ISO-8601 date-time with timezone offset (e.g. "2026-11-28T00:00:00+02:00" or "2026-11-27T22:00:00Z").`,
    );
  }
  const timestamp = Date.parse(parsed.data);
  if (!Number.isFinite(timestamp)) {
    throw new RangeValidationError(`Invalid ${fieldName} "${value}": could not be parsed as a date.`);
  }
  return new Date(timestamp);
}

export function validateTimeRange(
  start: Date,
  end: Date,
  maxSpanMs: number = MAX_RANGE_MS,
): TimeRange {
  const startMs = start.getTime();
  const endMs = end.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new RangeValidationError("Start and end must be valid dates.");
  }
  if (startMs >= endMs) {
    throw new RangeValidationError(
      `Invalid time range: start (${start.toISOString()}) must be earlier than end (${end.toISOString()}).`,
    );
  }
  const spanMs = endMs - startMs;
  if (spanMs > maxSpanMs) {
    const maxDays = maxSpanMs / (24 * 60 * 60 * 1000);
    throw new RangeValidationError(
      `Time range exceeds maximum allowed span of ${String(maxDays)} days.`,
    );
  }
  return { start, end };
}

export function resolveTimeRange(options: ResolveTimeRangeOptions): TimeRange {
  const start =
    options.start !== undefined
      ? parseIsoDateTime(options.start, "start")
      : options.defaultStart;
  const end =
    options.end !== undefined ? parseIsoDateTime(options.end, "end") : options.defaultEnd;
  return validateTimeRange(start, end, options.maxSpanMs ?? MAX_RANGE_MS);
}

/**
 * Count the number of 15-minute slots starting in the half-open interval `[start, end)`.
 */
export function countExpectedSlots(start: Date, end: Date): number {
  const firstSlotMs = Math.ceil(start.getTime() / SLOT_DURATION_MS) * SLOT_DURATION_MS;
  const endSlotMs = Math.ceil(end.getTime() / SLOT_DURATION_MS) * SLOT_DURATION_MS;
  return Math.max(0, (endSlotMs - firstSlotMs) / SLOT_DURATION_MS);
}

/**
 * Convert a half-open `[start, end)` upper bound into Elering's inclusive `end` parameter.
 */
export function toInclusiveApiEnd(exclusiveEnd: Date): Date {
  return new Date(exclusiveEnd.getTime() - 1);
}

function getLocalDateTimeParts(
  date: Date,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map = new Map<Intl.DateTimeFormatPartTypes, number>();
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") {
      map.set(part.type, Number(part.value));
    }
  }
  return {
    year: map.get("year") ?? 0,
    month: map.get("month") ?? 1,
    day: map.get("day") ?? 1,
    hour: map.get("hour") ?? 0,
    minute: map.get("minute") ?? 0,
    second: map.get("second") ?? 0,
  };
}

function getTimeZoneOffsetMs(utcDate: Date, timeZone: string): number {
  const parts = getLocalDateTimeParts(utcDate, timeZone);
  const localAsUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const flooredUtcMs = Math.floor(utcDate.getTime() / 1000) * 1000;
  return localAsUtcMs - flooredUtcMs;
}

export function getLocalDayStart(referenceDate: Date, timeZone: string, dayOffset = 0): Date {
  const local = getLocalDateTimeParts(referenceDate, timeZone);
  const shiftedCalendar = new Date(Date.UTC(local.year, local.month - 1, local.day + dayOffset));
  const utcGuessMs = Date.UTC(
    shiftedCalendar.getUTCFullYear(),
    shiftedCalendar.getUTCMonth(),
    shiftedCalendar.getUTCDate(),
    0,
    0,
    0,
    0,
  );
  const initialOffsetMs = getTimeZoneOffsetMs(new Date(utcGuessMs), timeZone);
  const candidateMs = utcGuessMs - initialOffsetMs;
  const refinedOffsetMs = getTimeZoneOffsetMs(new Date(candidateMs), timeZone);
  return new Date(utcGuessMs - refinedOffsetMs);
}

/**
 * Default range for `get_prices`: start of today to end of tomorrow in the area's local timezone.
 */
export function getDefaultPricesRange(now: Date, area: Area): TimeRange {
  const timeZone = AREA_TIMEZONES[area];
  return {
    start: getLocalDayStart(now, timeZone, 0),
    end: getLocalDayStart(now, timeZone, 2),
  };
}

/**
 * Upper bound covering all published day-ahead prices (through tomorrow 23:45 CET / 00:45 EET day+2).
 */
export function getPublishedHorizonEnd(now: Date, area: Area): Date {
  const timeZone = AREA_TIMEZONES[area];
  const endOfTomorrow = getLocalDayStart(now, timeZone, 2);
  return new Date(endOfTomorrow.getTime() + 2 * 60 * 60 * 1000);
}

/**
 * Filter slots to the half-open interval `[start, end)` and sort chronologically.
 */
export function filterSlotsInRange(
  slots: readonly EleringSlot[],
  start: Date,
  end: Date,
): EleringSlot[] {
  const startMs = start.getTime();
  const endMs = end.getTime();
  return slots
    .filter((slot) => {
      const slotMs = slot.timestamp * 1000;
      return slotMs >= startMs && slotMs < endMs;
    })
    .sort((a, b) => a.timestamp - b.timestamp);
}
