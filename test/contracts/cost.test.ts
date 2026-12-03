import { describe, expect, it } from "vitest";
import type { ConsumptionRow } from "../../src/consumption/datahub-csv.js";
import { BacktestInputError } from "../../src/contracts/errors.js";
import {
  computeMonthDaysCovered,
  priceContracts,
  rankWithDifferences,
  type EvaluatedContract,
} from "../../src/contracts/cost.js";
import type { EleringSlot } from "../../src/elering/schemas.js";
import {
  ELERING_15M_SWITCH_TIMESTAMP_SECONDS,
  alignToPriceSlotStartMs,
} from "../../src/elering/slots.js";
import { getLocalMonthStart, listLocalMonths } from "../../src/prices/range.js";

function makeRow(isoStart: string, resolution: "PT15M" | "PT1H", kwh: number): ConsumptionRow {
  const startMs = Date.parse(isoStart);
  const durationMs = resolution === "PT15M" ? 15 * 60_000 : 60 * 60_000;
  return {
    startMs,
    endMs: startMs + durationMs,
    durationMs,
    resolution,
    kwh,
    quality: "OK",
  };
}

function makeSlot(isoStart: string, eurPerMwh: number): EleringSlot {
  return {
    timestamp: Math.floor(Date.parse(isoStart) / 1000),
    price: eurPerMwh,
  };
}

const QUOTED_AT_255 = new Date("2025-11-01T00:00:00Z");

describe("priceContracts", () => {
  it("rejects intervals outside the requested range on either side", () => {
    const contracts = [
      { type: "fixed" as const, name: "F", priceCentsPerKwh: 8, monthlyFeeEur: 0 },
    ];
    const rangeStart = new Date("2025-09-15T00:00:00Z");
    const rangeEnd = new Date("2025-09-16T00:00:00Z");
    for (const iso of ["2025-09-14T23:45:00Z", "2025-09-16T00:00:00Z"]) {
      expect(() =>
        priceContracts({
          intervals: [makeRow(iso, "PT15M", 1)],
          rangeStart,
          rangeEnd,
          contracts,
          quotedAt: QUOTED_AT_255,
        }),
      ).toThrow("falls outside the requested range");
    }
  });

  it("prices 15-minute consumption against hourly Elering prices before the 2025-10-01 switch", () => {
    // 2025-09-15T10:00Z is before ELERING_15M_SWITCH_TIMESTAMP_SECONDS (hourly price slot)
    const start = new Date("2025-09-15T10:00:00Z");
    const end = new Date("2025-09-15T11:00:00Z");
    expect(Math.floor(start.getTime() / 1000)).toBeLessThan(ELERING_15M_SWITCH_TIMESTAMP_SECONDS);

    const intervals: ConsumptionRow[] = [
      makeRow("2025-09-15T10:00:00Z", "PT15M", 1),
      makeRow("2025-09-15T10:15:00Z", "PT15M", 2),
      makeRow("2025-09-15T10:30:00Z", "PT15M", 3),
      makeRow("2025-09-15T10:45:00Z", "PT15M", 4),
    ];
    // 100 EUR/MWh = 10 c/kWh excl VAT; with 25.5% VAT = 12.55 c/kWh; + 0.45 margin = 13.00 c/kWh
    const eleringSlots: EleringSlot[] = [makeSlot("2025-09-15T10:00:00Z", 100)];

    const result = priceContracts({
      intervals,
      rangeStart: start,
      rangeEnd: end,
      eleringSlots,
      contracts: [{ type: "spot", name: "Spot", marginCentsPerKwh: 0.45, monthlyFeeEur: 0 }],
      quotedAt: QUOTED_AT_255,
    });

    expect(result.totalKwh).toBe(10);
    expect(result.consumptionWeightedSpotCentsPerKwh).toBe(12.55);
    expect(result.contracts[0]).toMatchObject({
      energyEur: 1.3,
      monthlyFeesEur: 0,
      totalEur: 1.3,
      effectiveCentsPerKwh: 13,
    });
  });

  it("prices hourly consumption against 15-minute Elering prices using time-weighted average", () => {
    // 2025-10-15T10:00Z is after ELERING_15M_SWITCH_TIMESTAMP_SECONDS (15-min price slots)
    const start = new Date("2025-10-15T10:00:00Z");
    const end = new Date("2025-10-15T11:00:00Z");
    expect(Math.floor(start.getTime() / 1000)).toBeGreaterThanOrEqual(
      ELERING_15M_SWITCH_TIMESTAMP_SECONDS,
    );

    const intervals: ConsumptionRow[] = [makeRow("2025-10-15T10:00:00Z", "PT1H", 10)];
    // 15-min prices: 40, 80, 120, 160 EUR/MWh -> average 100 EUR/MWh = 10 c/kWh excl VAT
    // With 25.5% VAT = 12.55 c/kWh; + 0 margin -> 10 kWh * 12.55 c/kWh = 1.255 EUR -> 1.26 EUR
    const eleringSlots: EleringSlot[] = [
      makeSlot("2025-10-15T10:00:00Z", 40),
      makeSlot("2025-10-15T10:15:00Z", 80),
      makeSlot("2025-10-15T10:30:00Z", 120),
      makeSlot("2025-10-15T10:45:00Z", 160),
    ];

    const result = priceContracts({
      intervals,
      rangeStart: start,
      rangeEnd: end,
      eleringSlots,
      contracts: [{ type: "spot", name: "Spot", marginCentsPerKwh: 0, monthlyFeeEur: 0 }],
      quotedAt: QUOTED_AT_255,
    });

    expect(result.consumptionWeightedSpotCentsPerKwh).toBe(12.55);
    expect(result.contracts[0]).toMatchObject({
      energyEur: 1.26,
      totalEur: 1.26,
      effectiveCentsPerKwh: 12.55,
    });
  });

  it("applies VAT multiplier to negative spot prices (increasing the credit)", () => {
    const start = new Date("2025-10-15T00:00:00Z");
    const end = new Date("2025-10-15T00:15:00Z");
    // -100 EUR/MWh = -10 c/kWh excl VAT -> with 25.5% VAT = -12.55 c/kWh; + 0.55 margin = -12.00 c/kWh
    // 10 kWh * -12.00 c/kWh = -1.20 EUR
    const result = priceContracts({
      intervals: [makeRow("2025-10-15T00:00:00Z", "PT15M", 10)],
      rangeStart: start,
      rangeEnd: end,
      eleringSlots: [makeSlot("2025-10-15T00:00:00Z", -100)],
      contracts: [{ type: "spot", name: "Spot", marginCentsPerKwh: 0.55, monthlyFeeEur: 0 }],
      quotedAt: QUOTED_AT_255,
    });

    expect(result.consumptionWeightedSpotCentsPerKwh).toBe(-12.55);
    expect(result.contracts[0]).toMatchObject({
      energyEur: -1.2,
      totalEur: -1.2,
      effectiveCentsPerKwh: -12,
    });
  });

  it("re-bases fixed prices, margins, and monthly fees to historical VAT in January 2023 (10%)", () => {
    // Full January 2023 (31 days, temporary 10% electricity VAT)
    const janStart = getLocalMonthStart(2023, 1, "Europe/Helsinki");
    const febStart = getLocalMonthStart(2023, 2, "Europe/Helsinki");
    // 100 kWh consumed in Jan 2023
    const intervals: ConsumptionRow[] = [makeRow("2023-01-15T10:00:00Z", "PT1H", 100)];
    // Spot 50 EUR/MWh = 5.0 c/kWh ex-VAT
    const eleringSlots: EleringSlot[] = [makeSlot("2023-01-15T10:00:00Z", 50)];

    const result = priceContracts({
      intervals,
      rangeStart: janStart,
      rangeEnd: febStart,
      eleringSlots,
      contracts: [
        { type: "fixed", name: "Fixed 10c", priceCentsPerKwh: 10, monthlyFeeEur: 5 },
        { type: "spot", name: "Spot 0.5c", marginCentsPerKwh: 0.5, monthlyFeeEur: 5 },
      ],
      quotedAt: QUOTED_AT_255,
    });

    const fixed = result.contracts.find((c) => c.name === "Fixed 10c");
    const spot = result.contracts.find((c) => c.name === "Spot 0.5c");
    // Fixed energy: 100 kWh * (10 / 1.255 * 1.10) c/kWh = 876.494... c = 8.76 EUR
    // Fixed fee: 5 / 1.255 * 1.10 = 4.3824... = 4.38 EUR
    expect(fixed).toMatchObject({
      energyEur: 8.76,
      monthlyFeesEur: 4.38,
      totalEur: 13.15,
    });
    // Spot energy: 100 kWh * (5 + 0.5 / 1.255) * 1.10 c/kWh = 593.8247... c = 5.94 EUR
    // Spot fee: 4.38 EUR -> total = 10.3207... = 10.32 EUR
    expect(spot).toMatchObject({
      energyEur: 5.94,
      monthlyFeesEur: 4.38,
      totalEur: 10.32,
    });
  });

  it("prorates monthly fees accurately across a partial month and both DST months", () => {
    // Full March 2025 (31 days, 743h spring-forward DST): must charge exactly 1.0x monthly fee
    const marStart = getLocalMonthStart(2025, 3, "Europe/Helsinki");
    const aprStart = getLocalMonthStart(2025, 4, "Europe/Helsinki");
    const marWindow = listLocalMonths(marStart, aprStart, "Europe/Helsinki")[0];
    if (marWindow === undefined) {
      expect.unreachable("Expected March 2025 month window");
    }
    expect(computeMonthDaysCovered(marWindow, marStart.getTime(), aprStart.getTime())).toBe(31);

    // Full October 2025 (31 days, 745h fall-back DST): must charge exactly 1.0x monthly fee
    const octStart = getLocalMonthStart(2025, 10, "Europe/Helsinki");
    const novStart = getLocalMonthStart(2025, 11, "Europe/Helsinki");
    const octWindow = listLocalMonths(octStart, novStart, "Europe/Helsinki")[0];
    if (octWindow === undefined) {
      expect.unreachable("Expected October 2025 month window");
    }
    expect(computeMonthDaysCovered(octWindow, octStart.getTime(), novStart.getTime())).toBe(31);

    // Partial October 2025 spanning fall-back DST day (Oct 20 00:00 to Nov 1 00:00 = 12 full local days)
    const oct20Start = new Date("2025-10-19T21:00:00Z"); // 2025-10-20 00:00 EEST
    expect(computeMonthDaysCovered(octWindow, oct20Start.getTime(), novStart.getTime())).toBe(12);

    // Price a fixed contract across full March (31/31) + partial April (15/30 = 0.5)
    const apr16Start = new Date("2025-04-15T21:00:00Z"); // 2025-04-16 00:00 EEST
    const result = priceContracts({
      intervals: [
        makeRow("2025-03-15T10:00:00Z", "PT1H", 10),
        makeRow("2025-04-10T10:00:00Z", "PT1H", 10),
      ],
      rangeStart: marStart,
      rangeEnd: apr16Start,
      contracts: [{ type: "fixed", name: "Fixed", priceCentsPerKwh: 10, monthlyFeeEur: 6 }],
      quotedAt: QUOTED_AT_255,
    });

    // March fee: 6.00 * 31/31 = 6.00; April fee: 6.00 * 15/30 = 3.00 -> total fees = 9.00 EUR
    expect(result.periodDays).toBe(46);
    expect(result.contracts[0]).toMatchObject({
      energyEur: 2,
      monthlyFeesEur: 9,
      totalEur: 11,
      months: [
        { month: "2025-03", kWh: 10, energyEur: 1, feesEur: 6, totalEur: 7 },
        { month: "2025-04", kWh: 10, energyEur: 1, feesEur: 3, totalEur: 4 },
      ],
    });
  });

  it("fails naming the first uncovered interval when a spot price slot is missing", () => {
    const start = new Date("2025-10-15T10:00:00Z");
    const end = new Date("2025-10-15T11:00:00Z");
    const intervals: ConsumptionRow[] = [makeRow("2025-10-15T10:00:00Z", "PT1H", 1)];
    // Missing 10:30 slot
    const eleringSlots: EleringSlot[] = [
      makeSlot("2025-10-15T10:00:00Z", 50),
      makeSlot("2025-10-15T10:15:00Z", 50),
      makeSlot("2025-10-15T10:45:00Z", 50),
    ];

    expect(() =>
      priceContracts({
        intervals,
        rangeStart: start,
        rangeEnd: end,
        eleringSlots,
        contracts: [{ type: "spot", name: "Spot", marginCentsPerKwh: 0.5, monthlyFeeEur: 4 }],
        quotedAt: QUOTED_AT_255,
      }),
    ).toThrow(BacktestInputError);
    expect(() =>
      priceContracts({
        intervals,
        rangeStart: start,
        rangeEnd: end,
        eleringSlots,
        contracts: [{ type: "spot", name: "Spot", marginCentsPerKwh: 0.5, monthlyFeeEur: 4 }],
        quotedAt: QUOTED_AT_255,
      }),
    ).toThrow("2025-10-15T10:00:00.000Z");
  });

  it("matches hand-computed spot and fixed totals to the exact cent", () => {
    // Period: 1 full day in September 2025 (30-day month, VAT = 25.5%)
    // 2025-09-10 00:00 to 2025-09-11 00:00 Europe/Helsinki = 2025-09-09T21:00:00Z to 2025-09-10T21:00:00Z
    // 12 hours * 1.5 kWh @ 40 EUR/MWh (4.0 c/kWh excl VAT -> 5.02 c/kWh incl 25.5% VAT)
    // 12 hours * 2.5 kWh @ 120 EUR/MWh (12.0 c/kWh excl VAT -> 15.06 c/kWh incl 25.5% VAT)
    // Total kWh = 18 + 30 = 48 kWh
    // Spot (margin 0.45 c/kWh, fee 4.50 EUR/mo):
    //   energy = 18 * (5.02 + 0.45) + 30 * (15.06 + 0.45) = 98.46 + 465.30 = 563.76 c = 5.6376 EUR -> 5.64 EUR
    //   fee = 4.50 * 1/30 = 0.15 EUR
    //   total = 5.7876 EUR -> 5.79 EUR; effective = 578.76 / 48 = 12.0575 -> 12.058 c/kWh
    //   weighted spot incl VAT = (18 * 5.02 + 30 * 15.06) / 48 = 542.16 / 48 = 11.295 c/kWh
    // Fixed (8.50 c/kWh, fee 6.00 EUR/mo, isCurrent=true):
    //   energy = 48 * 8.50 = 408 c = 4.08 EUR
    //   fee = 6.00 * 1/30 = 0.20 EUR
    //   total = 4.28 EUR; effective = 428 / 48 = 8.916666... -> 8.917 c/kWh
    // Diff Spot vs Current: 5.7876 - 4.28 = +1.5076 EUR -> +1.51 EUR
    const rangeStart = new Date("2025-09-09T21:00:00Z");
    const rangeEnd = new Date("2025-09-10T21:00:00Z");
    const intervals: ConsumptionRow[] = [];
    const eleringSlots: EleringSlot[] = [];

    for (let hour = 0; hour < 24; hour += 1) {
      const iso = new Date(rangeStart.getTime() + hour * 3_600_000).toISOString();
      const isFirstHalf = hour < 12;
      intervals.push(makeRow(iso, "PT1H", isFirstHalf ? 1.5 : 2.5));
      eleringSlots.push(makeSlot(iso, isFirstHalf ? 40 : 120));
    }

    const result = priceContracts({
      intervals,
      rangeStart,
      rangeEnd,
      eleringSlots,
      contracts: [
        { type: "spot", name: "Spot 0.45", marginCentsPerKwh: 0.45, monthlyFeeEur: 4.5 },
        {
          type: "fixed",
          name: "Fixed 8.50",
          priceCentsPerKwh: 8.5,
          monthlyFeeEur: 6,
          isCurrent: true,
        },
      ],
      quotedAt: QUOTED_AT_255,
    });

    expect(result.totalKwh).toBe(48);
    expect(result.periodDays).toBe(1);
    expect(result.consumptionWeightedSpotCentsPerKwh).toBe(11.295);
    expect(result.contracts).toEqual([
      {
        name: "Fixed 8.50",
        type: "fixed",
        isCurrent: true,
        totalEur: 4.28,
        energyEur: 4.08,
        monthlyFeesEur: 0.2,
        effectiveCentsPerKwh: 8.917,
        differenceVsCurrentEur: 0,
        yearlyDifferenceVsCurrentEur: 0,
        months: [
          {
            month: "2025-09",
            kWh: 48,
            energyEur: 4.08,
            feesEur: 0.2,
            totalEur: 4.28,
          },
        ],
      },
      {
        name: "Spot 0.45",
        type: "spot",
        isCurrent: false,
        totalEur: 5.79,
        energyEur: 5.64,
        monthlyFeesEur: 0.15,
        effectiveCentsPerKwh: 12.058,
        differenceVsCurrentEur: 1.51,
        // 1.5076 EUR over 1 day * 365 = 550.274 -> 550.27
        yearlyDifferenceVsCurrentEur: 550.27,
        months: [
          {
            month: "2025-09",
            kWh: 48,
            energyEur: 5.64,
            feesEur: 0.15,
            totalEur: 5.79,
          },
        ],
      },
    ]);
  });

  it("rejects duplicate contract names and multiple current contracts", () => {
    const start = new Date("2025-10-01T00:00:00Z");
    const end = new Date("2025-10-01T01:00:00Z");

    expect(() =>
      priceContracts({
        intervals: [],
        rangeStart: start,
        rangeEnd: end,
        contracts: [
          { type: "fixed", name: "Same", priceCentsPerKwh: 8, monthlyFeeEur: 4 },
          { type: "fixed", name: "Same", priceCentsPerKwh: 9, monthlyFeeEur: 3 },
        ],
        quotedAt: QUOTED_AT_255,
      }),
    ).toThrow(BacktestInputError);

    expect(() =>
      priceContracts({
        intervals: [],
        rangeStart: start,
        rangeEnd: end,
        contracts: [
          { type: "fixed", name: "A", priceCentsPerKwh: 8, monthlyFeeEur: 4, isCurrent: true },
          { type: "fixed", name: "B", priceCentsPerKwh: 9, monthlyFeeEur: 3, isCurrent: true },
        ],
        quotedAt: QUOTED_AT_255,
      }),
    ).toThrow(BacktestInputError);
  });

  it("aligns timestamps to hourly slots before the 2025-10-01 switch and 15-minute slots from it onward", () => {
    // Before switch: 2025-09-30T21:30Z falls in hourly slot [21:00Z, 22:00Z)
    expect(alignToPriceSlotStartMs(Date.parse("2025-09-30T21:30:00Z"))).toBe(
      Date.parse("2025-09-30T21:00:00Z"),
    );
    // At and after switch: 2025-09-30T22:20Z falls in 15-min slot [22:15Z, 22:30Z)
    expect(alignToPriceSlotStartMs(Date.parse("2025-09-30T22:20:00Z"))).toBe(
      Date.parse("2025-09-30T22:15:00Z"),
    );
  });
});

function makeEvaluated(
  inputIndex: number,
  name: string,
  unroundedTotalEur: number,
  isCurrent = false,
): EvaluatedContract {
  return {
    inputIndex,
    unroundedTotalEur,
    result: {
      name,
      type: "fixed",
      isCurrent,
      totalEur: Math.round(unroundedTotalEur * 100) / 100,
      energyEur: Math.round(unroundedTotalEur * 100) / 100,
      monthlyFeesEur: 0,
      effectiveCentsPerKwh: 10,
      months: [],
    },
  };
}

describe("rankWithDifferences", () => {
  it("sorts cheapest first, preserves input order on ties, and computes differences vs current", () => {
    const entries: EvaluatedContract[] = [
      makeEvaluated(0, "Expensive", 150.0, true),
      makeEvaluated(1, "Tie A", 100.0),
      makeEvaluated(2, "Cheapest", 80.0),
      makeEvaluated(3, "Tie B", 100.0),
    ];

    const ranked = rankWithDifferences(entries, 182.5);

    expect(ranked.map((c) => c.name)).toEqual(["Cheapest", "Tie A", "Tie B", "Expensive"]);
    expect(ranked.map((c) => c.differenceVsCurrentEur)).toEqual([-70, -50, -50, 0]);
    expect(ranked.map((c) => c.yearlyDifferenceVsCurrentEur)).toEqual([-140, -100, -100, 0]);
  });

  it("omits both differences when no contract is marked current", () => {
    const entries: EvaluatedContract[] = [
      makeEvaluated(0, "Second", 120.0),
      makeEvaluated(1, "First", 90.0),
    ];

    const ranked = rankWithDifferences(entries, 30);

    expect(ranked.map((c) => c.name)).toEqual(["First", "Second"]);
    expect(ranked.every((c) => c.differenceVsCurrentEur === undefined)).toBe(true);
    expect(ranked.every((c) => c.yearlyDifferenceVsCurrentEur === undefined)).toBe(true);
  });
});
