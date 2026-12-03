import { describe, expect, it } from "vitest";
import {
  MAX_RANGE_DAYS,
  RangeValidationError,
  countExpectedSlots,
  getDefaultPricesRange,
  getLocalDayStart,
  getLocalMonthStart,
  listLocalMonths,
  parseIsoDateTime,
  resolveTimeRange,
  toInclusiveApiEnd,
  validateTimeRange,
} from "../../src/prices/range.js";

describe("range validation and DST slot counting", () => {
  it("parses valid ISO-8601 strings with timezone offsets", () => {
    expect(parseIsoDateTime("2026-11-27T22:00:00.000Z", "start").toISOString()).toBe(
      "2026-11-27T22:00:00.000Z",
    );
    expect(parseIsoDateTime("2026-11-28T00:00:00+02:00", "start").toISOString()).toBe(
      "2026-11-27T22:00:00.000Z",
    );
  });

  it("rejects unparseable strings, missing offsets, and impossible calendar dates", () => {
    expect(() => parseIsoDateTime("not-a-date", "start")).toThrow(RangeValidationError);
    expect(() => parseIsoDateTime("2026-11-28T00:00:00", "start")).toThrow(RangeValidationError);
    expect(() => parseIsoDateTime("2026-02-30T00:00:00Z", "start")).toThrow(RangeValidationError);
  });

  it("rejects reversed or zero-length ranges", () => {
    const start = new Date("2026-11-28T10:00:00.000Z");
    const earlier = new Date("2026-11-28T09:00:00.000Z");
    expect(() => validateTimeRange(start, earlier)).toThrow(RangeValidationError);
    expect(() => validateTimeRange(start, start)).toThrow(RangeValidationError);
  });

  it("enforces the 7-day maximum range span", () => {
    const start = new Date("2026-11-28T00:00:00.000Z");
    const exactlySevenDays = new Date(start.getTime() + MAX_RANGE_DAYS * 24 * 60 * 60 * 1000);
    const overSevenDays = new Date(exactlySevenDays.getTime() + 1);

    expect(validateTimeRange(start, exactlySevenDays)).toEqual({
      start,
      end: exactlySevenDays,
    });
    expect(() => validateTimeRange(start, overSevenDays)).toThrow(RangeValidationError);
  });

  it("computes expectedCount for normal, spring-forward (23h), and fall-back (25h) days", () => {
    const normalDayStart = getLocalDayStart(new Date("2026-11-28T12:00:00Z"), "Europe/Helsinki", 0);
    const normalDayEnd = getLocalDayStart(new Date("2026-11-28T12:00:00Z"), "Europe/Helsinki", 1);
    expect(normalDayStart.toISOString()).toBe("2026-11-27T22:00:00.000Z");
    expect(normalDayEnd.toISOString()).toBe("2026-11-28T22:00:00.000Z");
    expect(countExpectedSlots(normalDayStart, normalDayEnd)).toBe(96);

    // 2027-03-28: clocks spring forward 03:00 -> 04:00 in Europe/Helsinki (23-hour day = 92 slots)
    const springStart = getLocalDayStart(new Date("2027-03-28T12:00:00Z"), "Europe/Helsinki", 0);
    const springEnd = getLocalDayStart(new Date("2027-03-28T12:00:00Z"), "Europe/Helsinki", 1);
    expect(springStart.toISOString()).toBe("2027-03-27T22:00:00.000Z");
    expect(springEnd.toISOString()).toBe("2027-03-28T21:00:00.000Z");
    expect(countExpectedSlots(springStart, springEnd)).toBe(92);

    // 2026-10-25: clocks fall back 04:00 -> 03:00 in Europe/Helsinki (25-hour day = 100 slots)
    const fallStart = getLocalDayStart(new Date("2026-10-25T12:00:00Z"), "Europe/Helsinki", 0);
    const fallEnd = getLocalDayStart(new Date("2026-10-25T12:00:00Z"), "Europe/Helsinki", 1);
    expect(fallStart.toISOString()).toBe("2026-10-24T21:00:00.000Z");
    expect(fallEnd.toISOString()).toBe("2026-10-25T22:00:00.000Z");
    expect(countExpectedSlots(fallStart, fallEnd)).toBe(100);
  });

  it("handles unaligned start and end times in countExpectedSlots", () => {
    expect(
      countExpectedSlots(
        new Date("2026-11-28T00:07:00.000Z"),
        new Date("2026-11-28T01:00:00.000Z"),
      ),
    ).toBe(3);
    expect(
      countExpectedSlots(
        new Date("2026-11-28T00:02:00.000Z"),
        new Date("2026-11-28T00:10:00.000Z"),
      ),
    ).toBe(0);
    expect(
      countExpectedSlots(
        new Date("2026-11-28T00:00:00.000Z"),
        new Date("2026-11-28T00:45:01.000Z"),
      ),
    ).toBe(4);
  });

  it("computes default prices range as start of today to end of tomorrow local time", () => {
    const now = new Date("2026-11-28T10:30:00.000Z");
    const range = getDefaultPricesRange(now);
    expect(range.start.toISOString()).toBe("2026-11-27T22:00:00.000Z");
    expect(range.end.toISOString()).toBe("2026-11-29T22:00:00.000Z");
    expect(countExpectedSlots(range.start, range.end)).toBe(192);
  });

  it("resolves partial or default ranges via resolveTimeRange", () => {
    const defaultStart = new Date("2026-11-27T22:00:00.000Z");
    const defaultEnd = new Date("2026-11-29T22:00:00.000Z");
    expect(resolveTimeRange({ defaultStart, defaultEnd })).toEqual({
      start: defaultStart,
      end: defaultEnd,
    });
    expect(
      resolveTimeRange({
        start: "2026-11-28T00:00:00+02:00",
        end: "2026-11-28T02:00:00+02:00",
        defaultStart,
        defaultEnd,
      }),
    ).toEqual({
      start: new Date("2026-11-27T22:00:00.000Z"),
      end: new Date("2026-11-28T00:00:00.000Z"),
    });
  });

  it("converts half-open end to inclusive API end by subtracting 1ms", () => {
    expect(toInclusiveApiEnd(new Date("2026-11-28T00:45:00.000Z")).toISOString()).toBe(
      "2026-11-28T00:44:59.999Z",
    );
  });

  it("lists Helsinki calendar months across DST transitions with exact UTC boundaries", () => {
    const start = getLocalMonthStart(2025, 9, "Europe/Helsinki");
    const end = getLocalMonthStart(2025, 11, "Europe/Helsinki");
    expect(start.toISOString()).toBe("2025-08-31T21:00:00.000Z");
    expect(end.toISOString()).toBe("2025-10-31T22:00:00.000Z");

    const months = listLocalMonths(start, end, "Europe/Helsinki");
    expect(months).toEqual([
      {
        month: "2025-09",
        year: 2025,
        monthNumber: 9,
        start: new Date("2025-08-31T21:00:00.000Z"),
        end: new Date("2025-09-30T21:00:00.000Z"),
        daysInMonth: 30,
      },
      {
        month: "2025-10",
        year: 2025,
        monthNumber: 10,
        start: new Date("2025-09-30T21:00:00.000Z"),
        end: new Date("2025-10-31T22:00:00.000Z"),
        daysInMonth: 31,
      },
    ]);
  });
});
