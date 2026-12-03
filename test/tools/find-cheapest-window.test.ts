import { describe, expect, it, vi } from "vitest";
import { EleringError } from "../../src/elering/errors.js";
import type { EleringSlot } from "../../src/elering/schemas.js";
import { findCheapestWindowOutputSchema } from "../../src/tools/find-cheapest-window.js";
import { assertToolSuccess, connectInMemory, extractFirstText } from "../helpers/mcp.js";

describe("find_cheapest_window tool", () => {
  it("finds the cheapest contiguous window and returns formatted local times", async () => {
    const getPrices = vi.fn(async (): Promise<EleringSlot[]> =>
      Promise.resolve([
        { timestamp: 1795824000, price: 90 },
        { timestamp: 1795824900, price: 20 },
        { timestamp: 1795825800, price: 10 },
        { timestamp: 1795826700, price: 80 },
      ]),
    );
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: {
          durationMinutes: 30,
          start: "2026-11-28T00:00:00.000Z",
          end: "2026-11-28T01:00:00.000Z",
        },
      });

      assertToolSuccess(result);
      const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
      expect(parsed.found).toBe(true);
      expect(parsed.timeZone).toBe("Europe/Helsinki");
      expect(parsed.windowStart).toBe("2026-11-28T00:15:00.000Z");
      expect(parsed.windowEnd).toBe("2026-11-28T00:45:00.000Z");
      expect(parsed.windowStartLocal).toBe("2026-11-28 02:15");
      expect(parsed.windowEndLocal).toBe("2026-11-28 02:45");
      expect(parsed.averageEurPerMwh).toBe(15);
      expect(parsed.averageCentsPerKwh).toBe(1.5);
      expect(parsed.slots).toHaveLength(2);
      expect(extractFirstText(result.content)).toContain("in Finland (FI)");
    } finally {
      await close();
    }
  });

  it("returns found=false (not an error) when not enough published data fits", async () => {
    const getPrices = vi.fn(async (): Promise<EleringSlot[]> =>
      Promise.resolve([
        { timestamp: 1795824000, price: 50 },
        { timestamp: 1795824900, price: 60 },
      ]),
    );
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: {
          durationMinutes: 60,
          start: "2026-11-28T00:00:00.000Z",
          end: "2026-11-28T04:00:00.000Z",
        },
      });

      assertToolSuccess(result);
      const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
      expect(parsed.found).toBe(false);
      expect(parsed.slots).toEqual([]);
      expect(parsed.message).toContain("Not enough published data in range");
      expect(extractFirstText(result.content)).toContain("Not enough published data in range");
    } finally {
      await close();
    }
  });

  it("returns found=false without calling Elering when start is past the published horizon", async () => {
    const now = new Date("2026-11-28T10:00:00.000Z");
    const getPrices = vi.fn();
    const { client, close } = await connectInMemory(
      { getCurrentPrice: vi.fn(), getPrices },
      () => now,
    );
    try {
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: {
          durationMinutes: 60,
          start: "2026-12-01T00:00:00+02:00",
        },
      });

      assertToolSuccess(result);
      const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
      expect(parsed.found).toBe(false);
      expect(parsed.slots).toEqual([]);
      expect(parsed.message).toContain("beyond the published day-ahead horizon");
      expect(getPrices).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("returns found=false without calling Elering when range is shorter than duration", async () => {
    const getPrices = vi.fn();
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: {
          durationMinutes: 120,
          start: "2026-11-28T00:00:00.000Z",
          end: "2026-11-28T01:00:00.000Z",
        },
      });

      assertToolSuccess(result);
      const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
      expect(parsed.found).toBe(false);
      expect(parsed.slots).toEqual([]);
      expect(parsed.message).toContain("shorter than 120 minutes");
      expect(getPrices).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("defaults to searching from now through the published horizon", async () => {
    const now = new Date("2026-11-28T00:00:00.000Z");
    const getPrices = vi.fn(async (): Promise<EleringSlot[]> =>
      Promise.resolve([
        { timestamp: 1795824000, price: 40 },
        { timestamp: 1795824900, price: 20 },
      ]),
    );
    const { client, close } = await connectInMemory(
      { getCurrentPrice: vi.fn(), getPrices },
      () => now,
    );
    try {
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: { durationMinutes: 30 },
      });

      assertToolSuccess(result);
      expect(getPrices).toHaveBeenCalledTimes(1);
      const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
      expect(parsed.found).toBe(true);
      expect(parsed.searchStart).toBe("2026-11-28T00:00:00.000Z");
    } finally {
      await close();
    }
  });

  it("rejects invalid ranges before calling Elering", async () => {
    const getPrices = vi.fn();
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: {
          durationMinutes: 60,
          start: "2026-11-29T00:00:00Z",
          end: "2026-11-28T00:00:00Z",
        },
      });
      expect(result.isError).toBe(true);
      expect(getPrices).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("returns isError when Elering fails", async () => {
    const getPrices = vi.fn(async () =>
      Promise.reject(
        new EleringError({
          status: 502,
          messages: ["Bad Gateway"],
          url: "https://dashboard.elering.ee/api/nps/price",
        }),
      ),
    );
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: {
          durationMinutes: 60,
          start: "2026-11-28T00:00:00Z",
          end: "2026-11-28T04:00:00Z",
        },
      });
      expect(result.isError).toBe(true);
      expect(extractFirstText(result.content)).toContain("Bad Gateway");
    } finally {
      await close();
    }
  });

  it("splits pre-2025-10-01 hourly slots before filtering so a 12:30Z end is respected", async () => {
    const allHourlySlots: EleringSlot[] = [
      { timestamp: Date.parse("2025-09-10T10:00:00.000Z") / 1000, price: 50 },
      { timestamp: Date.parse("2025-09-10T11:00:00.000Z") / 1000, price: 40 },
      { timestamp: Date.parse("2025-09-10T12:00:00.000Z") / 1000, price: 10 },
    ];
    const getPrices = vi.fn(async (start: Date, end: Date): Promise<EleringSlot[]> =>
      Promise.resolve(
        allHourlySlots.filter(
          (slot) =>
            slot.timestamp * 1000 >= start.getTime() && slot.timestamp * 1000 <= end.getTime(),
        ),
      ),
    );
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: {
          durationMinutes: 60,
          start: "2025-09-10T10:00:00.000Z",
          end: "2025-09-10T12:30:00.000Z",
        },
      });

      assertToolSuccess(result);
      const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
      expect(parsed.found).toBe(true);
      expect(parsed.windowStart).toBe("2025-09-10T11:30:00.000Z");
      expect(parsed.windowEnd).toBe("2025-09-10T12:30:00.000Z");
      expect(parsed.averageEurPerMwh).toBe(25);
      expect(parsed.slots).toHaveLength(4);
    } finally {
      await close();
    }
  });

  it("keeps usable quarters from an hourly slot starting before search start (10:30Z)", async () => {
    const allHourlySlots: EleringSlot[] = [
      { timestamp: Date.parse("2025-09-10T10:00:00.000Z") / 1000, price: 10 },
      { timestamp: Date.parse("2025-09-10T11:00:00.000Z") / 1000, price: 50 },
    ];
    const getPrices = vi.fn(async (start: Date, end: Date): Promise<EleringSlot[]> =>
      Promise.resolve(
        allHourlySlots.filter(
          (slot) =>
            slot.timestamp * 1000 >= start.getTime() && slot.timestamp * 1000 <= end.getTime(),
        ),
      ),
    );
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: {
          durationMinutes: 30,
          start: "2025-09-10T10:30:00.000Z",
          end: "2025-09-10T12:00:00.000Z",
        },
      });

      assertToolSuccess(result);
      const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
      expect(parsed.found).toBe(true);
      expect(parsed.windowStart).toBe("2025-09-10T10:30:00.000Z");
      expect(parsed.windowEnd).toBe("2025-09-10T11:00:00.000Z");
      expect(parsed.averageEurPerMwh).toBe(10);
      expect(parsed.slots).toHaveLength(2);
      expect(extractFirstText(result.content)).toContain(
        "Prices before 2025-10-01 are hourly; each hour's price applies to its four 15-minute slots.",
      );
    } finally {
      await close();
    }
  });

  it("drops slots that end past a non-quarter-hour search end", async () => {
    const slots: EleringSlot[] = [
      { timestamp: Date.parse("2026-11-10T11:30:00.000Z") / 1000, price: 10 },
      { timestamp: Date.parse("2026-11-10T11:45:00.000Z") / 1000, price: 50 },
      { timestamp: Date.parse("2026-11-10T12:00:00.000Z") / 1000, price: 5 },
    ];
    const getPrices = vi.fn(async (start: Date, end: Date): Promise<EleringSlot[]> =>
      Promise.resolve(
        slots.filter(
          (slot) =>
            slot.timestamp * 1000 >= start.getTime() && slot.timestamp * 1000 <= end.getTime(),
        ),
      ),
    );
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const searchEnd = "2026-11-10T12:10:00.000Z";
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: {
          durationMinutes: 15,
          start: "2026-11-10T11:40:00.000Z",
          end: searchEnd,
        },
      });

      assertToolSuccess(result);
      const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
      expect(parsed.found).toBe(true);
      expect(parsed.windowStart).toBe("2026-11-10T11:45:00.000Z");
      expect(parsed.windowEnd).toBe("2026-11-10T12:00:00.000Z");
      expect(Date.parse(parsed.windowEnd ?? "")).toBeLessThanOrEqual(Date.parse(searchEnd));
      expect(parsed.averageEurPerMwh).toBe(50);
    } finally {
      await close();
    }
  });

  it("omits the hourly-prices note when every quarter of an overlapping pre-switch hour is filtered out", async () => {
    const slots: EleringSlot[] = [
      { timestamp: Date.parse("2025-09-30T21:00:00.000Z") / 1000, price: 10 },
      { timestamp: Date.parse("2025-09-30T22:00:00.000Z") / 1000, price: 30 },
      { timestamp: Date.parse("2025-09-30T22:15:00.000Z") / 1000, price: 40 },
    ];
    const getPrices = vi.fn(async (start: Date, end: Date): Promise<EleringSlot[]> =>
      Promise.resolve(
        slots.filter(
          (slot) =>
            slot.timestamp * 1000 >= start.getTime() && slot.timestamp * 1000 <= end.getTime(),
        ),
      ),
    );
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: {
          durationMinutes: 30,
          start: "2025-09-30T21:50:00.000Z",
          end: "2025-09-30T23:00:00.000Z",
        },
      });

      assertToolSuccess(result);
      const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
      expect(parsed.found).toBe(true);
      expect(parsed.windowStart).toBe("2025-09-30T22:00:00.000Z");
      expect(parsed.windowEnd).toBe("2025-09-30T22:30:00.000Z");
      expect(extractFirstText(result.content)).not.toContain("Prices before 2025-10-01 are hourly");
    } finally {
      await close();
    }
  });
});
