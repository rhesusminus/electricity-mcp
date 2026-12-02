import { describe, expect, it } from "vitest";
import {
  eurPerMwhToCentsPerKwh,
  formatAveragePricePoint,
  formatLocalDateTime,
  formatLocalYearMonth,
  formatPricePoint,
  formatPriceSlot,
  getLocalDateTimeParts,
  roundCentsPerKwh,
  roundEur,
  roundKwh,
  toHundredths,
} from "../../src/prices/format.js";

describe("format", () => {
  it("converts EUR/MWh to c/kWh rounded to 3 decimals", () => {
    expect(eurPerMwhToCentsPerKwh(110.89)).toBe(11.089);
    expect(eurPerMwhToCentsPerKwh(-5.12)).toBe(-0.512);
    expect(eurPerMwhToCentsPerKwh(0)).toBe(0);
    expect(eurPerMwhToCentsPerKwh(-0.0001)).toBe(0);
    expect(eurPerMwhToCentsPerKwh(123.4567)).toBe(12.346);
  });

  it("formats a price point consistently from raw EUR/MWh", () => {
    expect(formatPricePoint(100 / 3)).toEqual({
      eurPerMwh: 33.33,
      centsPerKwh: 3.333,
    });
    expect(formatPricePoint(-12.345)).toEqual({
      eurPerMwh: -12.34,
      centsPerKwh: -1.234,
    });
  });

  it("computes average price points directly from integer hundredths without float drift", () => {
    const prices = [-15.04, 218.6, 7.95, 116.15];
    const sumHundredths = prices.reduce((acc, price) => acc + toHundredths(price), 0);
    expect(sumHundredths).toBe(32766);
    expect(formatAveragePricePoint(sumHundredths, prices.length)).toEqual({
      eurPerMwh: 81.92,
      centsPerKwh: 8.192,
    });

    // Negative exact half: -131065 / 2 = -65532.5 -> Math.round gives -65532
    expect(formatAveragePricePoint(-131065, 2)).toEqual({
      eurPerMwh: -655.32,
      centsPerKwh: -65.532,
    });
  });

  it("extracts numeric local date-time parts", () => {
    expect(getLocalDateTimeParts(new Date("2026-11-27T22:05:09.000Z"), "Europe/Tallinn")).toEqual({
      year: 2026,
      month: 11,
      day: 28,
      hour: 0,
      minute: 5,
      second: 9,
    });
  });

  it("avoids negative zero when converting to hundredths or averaging", () => {
    expect(Object.is(toHundredths(-0.0001), -0)).toBe(false);
    expect(toHundredths(-0.0001)).toBe(0);
    const avg = formatAveragePricePoint(-1, 4);
    expect(Object.is(avg.eurPerMwh, -0)).toBe(false);
    expect(Object.is(avg.centsPerKwh, -0)).toBe(false);
    expect(avg).toEqual({ eurPerMwh: 0, centsPerKwh: 0 });
  });

  it("formats local date-time in 24-hour clock including midnight as 00:00", () => {
    const midnightTallinn = new Date("2026-11-27T22:00:00.000Z");
    expect(formatLocalDateTime(midnightTallinn, "Europe/Tallinn")).toBe("2026-11-28 00:00");
    expect(formatLocalDateTime(midnightTallinn, "Europe/Helsinki")).toBe("2026-11-28 00:00");
  });

  it("formats DST summer time correctly in Europe/Tallinn and Europe/Helsinki", () => {
    const summerSlot = new Date("2026-07-01T21:15:00.000Z");
    expect(formatLocalDateTime(summerSlot, "Europe/Tallinn")).toBe("2026-07-02 00:15");
    expect(formatLocalDateTime(summerSlot, "Europe/Helsinki")).toBe("2026-07-02 00:15");
  });

  it("formats a price slot with UTC ISO, local time, durationMinutes, EUR/MWh, and c/kWh", () => {
    const formatted = formatPriceSlot({ timestamp: 1795824000, price: 150.12 });
    expect(formatted).toEqual({
      start: "2026-11-28T00:00:00.000Z",
      startLocal: "2026-11-28 02:00",
      durationMinutes: 15,
      eurPerMwh: 150.12,
      centsPerKwh: 15.012,
    });

    const hourly = formatPriceSlot({
      timestamp: Date.parse("2025-09-10T00:00:00Z") / 1000,
      price: 40,
    });
    expect(hourly).toEqual({
      start: "2025-09-10T00:00:00.000Z",
      startLocal: "2025-09-10 03:00",
      durationMinutes: 60,
      eurPerMwh: 40,
      centsPerKwh: 4,
    });
  });

  it("rounds EUR, c/kWh, and kWh consistently without negative zero", () => {
    expect(roundEur(12.345)).toBe(12.35);
    expect(roundEur(1.255)).toBe(1.26);
    expect(roundEur(-1.255)).toBe(-1.26);
    expect(roundEur(-0.001)).toBe(0);
    expect(Object.is(roundEur(-0.001), -0)).toBe(false);
    expect(roundCentsPerKwh(8.1236)).toBe(8.124);
    expect(roundCentsPerKwh(12.0575)).toBe(12.058);
    expect(roundKwh(0.1 + 0.2)).toBe(0.3);
    expect(formatLocalYearMonth(new Date("2025-09-30T21:00:00.000Z"), "Europe/Helsinki")).toBe(
      "2025-10",
    );
  });
});
