import { describe, expect, it } from "vitest";
import {
  ELERING_15M_SWITCH_TIMESTAMP_SECONDS,
  eleringSlotDurationMinutes,
  eleringSlotDurationMs,
  eleringSlotEndMs,
  listExpectedSlotStartsMs,
} from "../../src/elering/slots.js";

describe("elering slots", () => {
  it("lists hourly slot starts for a pre-switch range", () => {
    const startMs = Date.parse("2025-09-10T00:00:00.000Z");
    const endMs = Date.parse("2025-09-11T00:00:00.000Z");
    const starts = listExpectedSlotStartsMs(startMs, endMs);

    expect(starts).toHaveLength(24);
    expect(starts[0]).toBe(startMs);
    expect(starts[1]).toBe(startMs + 60 * 60 * 1000);
    expect(starts[starts.length - 1]).toBe(Date.parse("2025-09-10T23:00:00.000Z"));
  });

  it("lists 15-minute slot starts for a post-switch range", () => {
    const startMs = Date.parse("2026-11-28T00:00:00.000Z");
    const endMs = Date.parse("2026-11-29T00:00:00.000Z");
    const starts = listExpectedSlotStartsMs(startMs, endMs);

    expect(starts).toHaveLength(96);
    expect(starts[0]).toBe(startMs);
    expect(starts[1]).toBe(startMs + 15 * 60 * 1000);
    expect(starts[starts.length - 1]).toBe(Date.parse("2026-11-28T23:45:00.000Z"));
  });

  it("lists 30 slot starts on the switch day 2025-09-30 UTC (22 hourly + 8 quarter-hour)", () => {
    const startMs = Date.parse("2025-09-30T00:00:00.000Z");
    const endMs = Date.parse("2025-10-01T00:00:00.000Z");
    const starts = listExpectedSlotStartsMs(startMs, endMs);

    expect(starts).toHaveLength(30);
    expect(starts[21]).toBe(Date.parse("2025-09-30T21:00:00.000Z"));
    expect(starts[22]).toBe(ELERING_15M_SWITCH_TIMESTAMP_SECONDS * 1000);
    expect(starts[23]).toBe(Date.parse("2025-09-30T22:15:00.000Z"));
    expect(starts[29]).toBe(Date.parse("2025-09-30T23:45:00.000Z"));
  });

  it("aligns off-grid starts up to the era grid", () => {
    // Pre-switch: 00:15 aligns up to 01:00
    const preSwitch = listExpectedSlotStartsMs(
      Date.parse("2025-09-10T00:15:00.000Z"),
      Date.parse("2025-09-10T03:00:00.000Z"),
    );
    expect(preSwitch).toEqual([
      Date.parse("2025-09-10T01:00:00.000Z"),
      Date.parse("2025-09-10T02:00:00.000Z"),
    ]);

    // Pre-switch inside last hourly slot: 21:30 aligns up to 22:00 (first 15-min slot)
    const acrossSwitch = listExpectedSlotStartsMs(
      Date.parse("2025-09-30T21:30:00.000Z"),
      Date.parse("2025-09-30T22:30:00.000Z"),
    );
    expect(acrossSwitch).toEqual([
      Date.parse("2025-09-30T22:00:00.000Z"),
      Date.parse("2025-09-30T22:15:00.000Z"),
    ]);

    // Post-switch: 00:07 aligns up to 00:15
    const postSwitch = listExpectedSlotStartsMs(
      Date.parse("2026-11-28T00:07:00.000Z"),
      Date.parse("2026-11-28T00:45:00.000Z"),
    );
    expect(postSwitch).toEqual([
      Date.parse("2026-11-28T00:15:00.000Z"),
      Date.parse("2026-11-28T00:30:00.000Z"),
    ]);
  });

  it("computes real slot end and duration before and after the switch", () => {
    const hourlySlot = { timestamp: ELERING_15M_SWITCH_TIMESTAMP_SECONDS - 3600, price: 40 };
    const quarterSlot = { timestamp: ELERING_15M_SWITCH_TIMESTAMP_SECONDS, price: 45 };

    expect(eleringSlotDurationMinutes(hourlySlot.timestamp)).toBe(60);
    expect(eleringSlotDurationMs(hourlySlot.timestamp)).toBe(60 * 60 * 1000);
    expect(eleringSlotEndMs(hourlySlot)).toBe(ELERING_15M_SWITCH_TIMESTAMP_SECONDS * 1000);

    expect(eleringSlotDurationMinutes(quarterSlot.timestamp)).toBe(15);
    expect(eleringSlotDurationMs(quarterSlot.timestamp)).toBe(15 * 60 * 1000);
    expect(eleringSlotEndMs(quarterSlot)).toBe((ELERING_15M_SWITCH_TIMESTAMP_SECONDS + 900) * 1000);
  });
});
