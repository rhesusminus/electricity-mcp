import { z } from "zod";
import type { EleringSlot } from "../elering/schemas.js";
import { AREA_TIMEZONES, type Area } from "./areas.js";

export const SLOT_DURATION_MINUTES = 15;
export const SLOT_DURATION_SECONDS = SLOT_DURATION_MINUTES * 60;
export const SLOT_DURATION_MS = SLOT_DURATION_SECONDS * 1000;

export const formattedPriceSlotSchema = z.object({
  start: z.string(),
  startLocal: z.string(),
  eurPerMwh: z.number(),
  centsPerKwh: z.number(),
});

export type FormattedPriceSlot = z.infer<typeof formattedPriceSlotSchema>;

export function roundToDecimals(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function eurPerMwhToCentsPerKwh(eurPerMwh: number): number {
  return roundToDecimals(eurPerMwh / 10, 3);
}

function getDateTimeParts(
  date: Date,
  timeZone: string,
): Record<Intl.DateTimeFormatPartTypes, string> {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const part of formatter.formatToParts(date)) {
    parts[part.type] = part.value;
  }
  return {
    year: parts.year ?? "0000",
    month: parts.month ?? "01",
    day: parts.day ?? "01",
    hour: parts.hour ?? "00",
    minute: parts.minute ?? "00",
    second: parts.second ?? "00",
    dayPeriod: parts.dayPeriod ?? "",
    era: parts.era ?? "",
    fractionalSecond: parts.fractionalSecond ?? "",
    literal: parts.literal ?? "",
    timeZoneName: parts.timeZoneName ?? "",
    weekday: parts.weekday ?? "",
    unknown: parts.unknown ?? "",
  };
}

export function formatLocalDateTime(date: Date, timeZone: string): string {
  const parts = getDateTimeParts(date, timeZone);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export function formatLocalTime(date: Date, timeZone: string): string {
  const parts = getDateTimeParts(date, timeZone);
  return `${parts.hour}:${parts.minute}`;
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
