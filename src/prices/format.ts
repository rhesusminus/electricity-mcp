import { z } from "zod";
import type { EleringSlot } from "../elering/schemas.js";
import {
  SLOT_DURATION_MINUTES,
  SLOT_DURATION_MS,
  SLOT_DURATION_SECONDS,
  eleringSlotDurationMinutes,
  type SlotDurationMinutes,
} from "../elering/slots.js";
import { HELSINKI_TZ } from "./timezone.js";

export { SLOT_DURATION_MINUTES, SLOT_DURATION_MS, SLOT_DURATION_SECONDS };

export const pricePointSchema = z.object({
  eurPerMwh: z.number(),
  centsPerKwh: z.number(),
});

export type PricePoint = z.infer<typeof pricePointSchema>;

export const formattedPriceSlotSchema = pricePointSchema.extend({
  start: z.string(),
  startLocal: z.string(),
  durationMinutes: z.union([z.literal(15), z.literal(60)]),
});

export type FormattedPriceSlot = z.infer<typeof formattedPriceSlotSchema>;

export interface LocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

export function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value) || value === 0) {
    return 0;
  }
  const factor = 10 ** decimals;
  const sign = value < 0 ? -1 : 1;
  // Normalize binary float representation dust (e.g. 1.255 * 100 === 125.49999999999999)
  // before half-away-from-zero rounding.
  const absScaled = Number((Math.abs(value) * factor).toPrecision(12));
  return normalizeZero((sign * Math.round(absScaled)) / factor);
}

export function roundEur(value: number): number {
  return roundTo(value, 2);
}

export function roundCentsPerKwh(value: number): number {
  return roundTo(value, 3);
}

export function roundKwh(value: number): number {
  return roundTo(value, 6);
}

// Nord Pool day-ahead prices are quoted to 0.01 EUR/MWh (Elering pads them to 4 decimals), so integer hundredths are exact.
export function toHundredths(eurPerMwh: number): number {
  return normalizeZero(Math.round(eurPerMwh * 100));
}

export function eurPerMwhToCentsPerKwh(eurPerMwh: number): number {
  return toHundredths(eurPerMwh) / 1000;
}

function formatPricePointFromHundredths(hundredths: number): PricePoint {
  const normalized = normalizeZero(hundredths);
  return {
    eurPerMwh: normalized / 100,
    centsPerKwh: normalized / 1000,
  };
}

export function formatPricePoint(rawEurPerMwh: number): PricePoint {
  return formatPricePointFromHundredths(toHundredths(rawEurPerMwh));
}

export function formatAveragePricePoint(sumHundredths: number, count: number): PricePoint {
  const avgHundredths = Math.round(sumHundredths / count);
  return formatPricePointFromHundredths(avgHundredths);
}

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = dateTimeFormatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    dateTimeFormatters.set(timeZone, formatter);
  }
  return formatter;
}

export function getLocalDateTimeParts(date: Date, timeZone: string): LocalDateTimeParts {
  const formatter = getDateTimeFormatter(timeZone);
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

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function pad4(value: number): string {
  return String(value).padStart(4, "0");
}

export function formatLocalDateTime(date: Date, timeZone: string): string {
  const parts = getLocalDateTimeParts(date, timeZone);
  return `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

export function formatLocalTime(date: Date, timeZone: string): string {
  const parts = getLocalDateTimeParts(date, timeZone);
  return `${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

export function formatYearMonth(year: number, month: number): string {
  return `${pad4(year)}-${pad2(month)}`;
}

export function formatLocalYearMonth(date: Date, timeZone: string): string {
  const parts = getLocalDateTimeParts(date, timeZone);
  return formatYearMonth(parts.year, parts.month);
}

export function formatPriceSlot(
  slot: EleringSlot,
  durationMinutes: SlotDurationMinutes = eleringSlotDurationMinutes(slot.timestamp),
): FormattedPriceSlot {
  const startDate = new Date(slot.timestamp * 1000);
  return {
    start: startDate.toISOString(),
    startLocal: formatLocalDateTime(startDate, HELSINKI_TZ),
    durationMinutes,
    ...formatPricePoint(slot.price),
  };
}
