import { z } from "zod";
import type { EleringSlot } from "../elering/schemas.js";
import { AREA_TIMEZONES, type Area } from "./areas.js";

export const SLOT_DURATION_MINUTES = 15;
export const SLOT_DURATION_SECONDS = SLOT_DURATION_MINUTES * 60;
export const SLOT_DURATION_MS = SLOT_DURATION_SECONDS * 1000;

export const pricePointSchema = z.object({
  eurPerMwh: z.number(),
  centsPerKwh: z.number(),
});

export type PricePoint = z.infer<typeof pricePointSchema>;

export const formattedPriceSlotSchema = pricePointSchema.extend({
  start: z.string(),
  startLocal: z.string(),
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

export function roundToDecimals(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function eurPerMwhToCentsPerKwh(eurPerMwh: number): number {
  const rounded = Math.round(eurPerMwh * 100) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Convert a raw EUR/MWh value into rounded EUR/MWh (2 decimals) and c/kWh (3 decimals),
 * both derived directly from the raw value.
 */
export function formatPricePoint(rawEurPerMwh: number): PricePoint {
  return {
    eurPerMwh: roundToDecimals(rawEurPerMwh, 2),
    centsPerKwh: eurPerMwhToCentsPerKwh(rawEurPerMwh),
  };
}

export function getLocalDateTimeParts(date: Date, timeZone: string): LocalDateTimeParts {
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

export function formatPriceSlot(slot: EleringSlot, area: Area): FormattedPriceSlot {
  const startDate = new Date(slot.timestamp * 1000);
  const timeZone = AREA_TIMEZONES[area];
  return {
    start: startDate.toISOString(),
    startLocal: formatLocalDateTime(startDate, timeZone),
    eurPerMwh: slot.price,
    centsPerKwh: eurPerMwhToCentsPerKwh(slot.price),
  };
}
