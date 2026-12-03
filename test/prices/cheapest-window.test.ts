import { describe, expect, it } from "vitest";
import type { EleringSlot } from "../../src/elering/schemas.js";
import { ELERING_15M_SWITCH_TIMESTAMP_SECONDS } from "../../src/elering/slots.js";
import {
  findCheapestQuarterHourWindow,
  toQuarterHourSlots,
} from "../../src/prices/cheapest-window.js";

const BASE_TS = 1795824000; // 2026-11-28T00:00:00Z
const STEP = 900; // 15 minutes

function makeSlots(prices: readonly number[], startTs = BASE_TS): EleringSlot[] {
  return prices.map((price, index) => ({
    timestamp: startTs + index * STEP,
    price,
  }));
}

describe("findCheapestQuarterHourWindow", () => {
  it("finds a single cheapest 15-minute slot", () => {
    const slots = makeSlots([100, 40, 80, 60]);
    const match = findCheapestQuarterHourWindow(slots, 15);

    expect(match).toEqual({
      windowStartTimestamp: BASE_TS + STEP,
      windowEndTimestamp: BASE_TS + 2 * STEP,
      averageEurPerMwh: 40,
      averageCentsPerKwh: 4,
      slots: [{ timestamp: BASE_TS + STEP, price: 40 }],
    });
  });

  it("finds the cheapest multi-slot window", () => {
    const slots = makeSlots([120, 100, 30, 20, 40, 110]);
    const match = findCheapestQuarterHourWindow(slots, 45);

    expect(match).not.toBeNull();
    expect(match?.windowStartTimestamp).toBe(BASE_TS + 2 * STEP);
    expect(match?.windowEndTimestamp).toBe(BASE_TS + 5 * STEP);
    expect(match?.averageEurPerMwh).toBe(30);
    expect(match?.averageCentsPerKwh).toBe(3);
    expect(match?.slots).toHaveLength(3);
  });

  it("breaks ties in favour of the earliest window", () => {
    const slots = makeSlots([50, 10, 20, 90, 15, 15, 50]);
    const match = findCheapestQuarterHourWindow(slots, 30);

    expect(match).not.toBeNull();
    expect(match?.windowStartTimestamp).toBe(BASE_TS + STEP);
    expect(match?.windowEndTimestamp).toBe(BASE_TS + 3 * STEP);
    expect(match?.averageEurPerMwh).toBe(15);
  });

  it("breaks decimal ties in favour of the earliest window without float drift", () => {
    const slots = makeSlots([0.1, 0.2, 0.3, 50, 0.3, 0.2, 0.1]);
    const match = findCheapestQuarterHourWindow(slots, 45);

    expect(match).not.toBeNull();
    expect(match?.windowStartTimestamp).toBe(BASE_TS);
    expect(match?.windowEndTimestamp).toBe(BASE_TS + 3 * STEP);
    expect(match?.averageEurPerMwh).toBe(0.2);
    expect(match?.averageCentsPerKwh).toBe(0.02);
  });

  it("rounds exact-half integer-hundredths averages consistently including negative sums", () => {
    const positiveHalf = findCheapestQuarterHourWindow(
      makeSlots([-15.04, 218.6, 7.95, 116.15]),
      60,
    );
    expect(positiveHalf?.averageEurPerMwh).toBe(81.92);
    expect(positiveHalf?.averageCentsPerKwh).toBe(8.192);

    const negativeHalf = findCheapestQuarterHourWindow(makeSlots([-655.32, -655.33]), 30);
    expect(negativeHalf?.averageEurPerMwh).toBe(-655.32);
    expect(negativeHalf?.averageCentsPerKwh).toBe(-65.532);
  });

  it("handles negative electricity prices", () => {
    const slots = makeSlots([10, -5, -15, -2, 20]);
    const match = findCheapestQuarterHourWindow(slots, 30);

    expect(match).not.toBeNull();
    expect(match?.windowStartTimestamp).toBe(BASE_TS + STEP);
    expect(match?.windowEndTimestamp).toBe(BASE_TS + 3 * STEP);
    expect(match?.averageEurPerMwh).toBe(-10);
    expect(match?.averageCentsPerKwh).toBe(-1);
  });

  it("never spans gaps in data", () => {
    // Cheap slots 0, 1 followed by a missing slot at index 2, then cheap slot 3, then higher slots 4, 5
    const slots: EleringSlot[] = [
      { timestamp: BASE_TS, price: 1 },
      { timestamp: BASE_TS + STEP, price: 1 },
      // gap at BASE_TS + 2 * STEP
      { timestamp: BASE_TS + 3 * STEP, price: 1 },
      { timestamp: BASE_TS + 4 * STEP, price: 50 },
      { timestamp: BASE_TS + 5 * STEP, price: 50 },
    ];

    const match = findCheapestQuarterHourWindow(slots, 45);
    expect(match).not.toBeNull();
    expect(match?.windowStartTimestamp).toBe(BASE_TS + 3 * STEP);
    expect(match?.windowEndTimestamp).toBe(BASE_TS + 6 * STEP);
    expect(match?.averageEurPerMwh).toBe(33.67);
  });

  it("returns null when gaps prevent any contiguous window from fitting", () => {
    const slots: EleringSlot[] = [
      { timestamp: BASE_TS, price: 10 },
      { timestamp: BASE_TS + STEP, price: 10 },
      // gap
      { timestamp: BASE_TS + 3 * STEP, price: 10 },
      { timestamp: BASE_TS + 4 * STEP, price: 10 },
    ];
    expect(findCheapestQuarterHourWindow(slots, 45)).toBeNull();
  });

  it("returns null when duration is longer than available data", () => {
    const slots = makeSlots([10, 20, 30]);
    expect(findCheapestQuarterHourWindow(slots, 60)).toBeNull();
    expect(findCheapestQuarterHourWindow([], 15)).toBeNull();
  });

  it("sorts unsorted input slots and deduplicates identical timestamps", () => {
    const slots: EleringSlot[] = [
      { timestamp: BASE_TS + 2 * STEP, price: 20 },
      { timestamp: BASE_TS, price: 100 },
      { timestamp: BASE_TS + STEP, price: 10 },
      { timestamp: BASE_TS + STEP, price: 999 },
    ];
    const match = findCheapestQuarterHourWindow(slots, 30);
    expect(match?.windowStartTimestamp).toBe(BASE_TS + STEP);
    expect(match?.averageEurPerMwh).toBe(15);
  });

  it("rejects invalid durationMinutes values", () => {
    const slots = makeSlots([10, 20]);
    expect(() => findCheapestQuarterHourWindow(slots, 0)).toThrow(RangeError);
    expect(() => findCheapestQuarterHourWindow(slots, 20)).toThrow(RangeError);
    expect(() => findCheapestQuarterHourWindow(slots, 1455)).toThrow(RangeError);
  });

  it("finds a cheapest window across pre-switch hourly slots expanded to quarters", () => {
    const hourStart = Date.parse("2025-09-10T00:00:00.000Z") / 1000;
    const hourlySlots: EleringSlot[] = [
      { timestamp: hourStart, price: 100 },
      { timestamp: hourStart + 3600, price: 20 },
      { timestamp: hourStart + 7200, price: 30 },
      { timestamp: hourStart + 10800, price: 80 },
    ];

    const match = findCheapestQuarterHourWindow(toQuarterHourSlots(hourlySlots), 90);
    expect(match).not.toBeNull();
    expect(match?.windowStartTimestamp).toBe(hourStart + 3600);
    expect(match?.windowEndTimestamp).toBe(hourStart + 3600 + 90 * 60);
    expect(match?.averageEurPerMwh).toBe(23.33);
    expect(match?.slots).toHaveLength(6);
  });
});

describe("toQuarterHourSlots", () => {
  it("expands pre-switch hourly slots into four 15-minute slots and preserves post-switch slots", () => {
    const lastHourlyTs = ELERING_15M_SWITCH_TIMESTAMP_SECONDS - 3600;
    const firstQuarterTs = ELERING_15M_SWITCH_TIMESTAMP_SECONDS;

    const expanded = toQuarterHourSlots([
      { timestamp: lastHourlyTs, price: 50 },
      { timestamp: firstQuarterTs, price: 60 },
      { timestamp: firstQuarterTs + 900, price: 70 },
    ]);

    expect(expanded).toEqual([
      { timestamp: lastHourlyTs, price: 50 },
      { timestamp: lastHourlyTs + 900, price: 50 },
      { timestamp: lastHourlyTs + 1800, price: 50 },
      { timestamp: lastHourlyTs + 2700, price: 50 },
      { timestamp: firstQuarterTs, price: 60 },
      { timestamp: firstQuarterTs + 900, price: 70 },
    ]);
  });
});
