import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import type { EleringClient } from "../../src/elering/client.js";
import { EleringError } from "../../src/elering/errors.js";
import type { EleringPricesByArea } from "../../src/elering/schemas.js";
import { createServer } from "../../src/server.js";
import { findCheapestWindowOutputSchema } from "../../src/tools/find-cheapest-window.js";

function extractFirstText(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  const first: unknown = content[0];
  if (typeof first === "object" && first !== null && "text" in first && typeof first.text === "string") {
    return first.text;
  }
  return "";
}

async function connectInMemory(
  eleringClient: EleringClient,
  now?: () => Date,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createServer({ eleringClient, now });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "unit-test-client", version: "0.1.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

function makeEmptyPrices(): EleringPricesByArea {
  return { ee: [], fi: [], lv: [], lt: [] };
}

describe("find_cheapest_window tool", () => {
  it("finds the cheapest contiguous window and returns formatted local times", async () => {
    const getPrices = vi.fn(
      async (): Promise<EleringPricesByArea> =>
        Promise.resolve({
          ...makeEmptyPrices(),
          fi: [
            { timestamp: 1795824000, price: 90 },
            { timestamp: 1795824900, price: 20 },
            { timestamp: 1795825800, price: 10 },
            { timestamp: 1795826700, price: 80 },
          ],
        }),
    );
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: {
          area: "FI",
          durationMinutes: 30,
          start: "2026-11-28T00:00:00.000Z",
          end: "2026-11-28T01:00:00.000Z",
        },
      });

      expect(result.isError).toBeFalsy();
      const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
      expect(parsed.found).toBe(true);
      expect(parsed.area).toBe("FI");
      expect(parsed.timeZone).toBe("Europe/Helsinki");
      expect(parsed.windowStart).toBe("2026-11-28T00:15:00.000Z");
      expect(parsed.windowEnd).toBe("2026-11-28T00:45:00.000Z");
      expect(parsed.windowStartLocal).toBe("2026-11-28 02:15");
      expect(parsed.windowEndLocal).toBe("2026-11-28 02:45");
      expect(parsed.averageEurPerMwh).toBe(15);
      expect(parsed.averageCentsPerKwh).toBe(1.5);
      expect(parsed.slots).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it("returns found=false (not an error) when not enough published data fits", async () => {
    const getPrices = vi.fn(
      async (): Promise<EleringPricesByArea> =>
        Promise.resolve({
          ...makeEmptyPrices(),
          ee: [
            { timestamp: 1795824000, price: 50 },
            { timestamp: 1795824900, price: 60 },
          ],
        }),
    );
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "find_cheapest_window",
        arguments: {
          area: "EE",
          durationMinutes: 60,
          start: "2026-11-28T00:00:00.000Z",
          end: "2026-11-28T04:00:00.000Z",
        },
      });

      expect(result.isError).toBeFalsy();
      const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
      expect(parsed.found).toBe(false);
      expect(parsed.slots).toEqual([]);
      expect(parsed.message).toContain("Not enough published data in range");
      expect(extractFirstText(result.content)).toContain("Not enough published data in range");
    } finally {
      await close();
    }
  });

  it("defaults to searching from now through the published horizon", async () => {
    const now = new Date("2026-11-28T00:00:00.000Z");
    const getPrices = vi.fn(
      async (): Promise<EleringPricesByArea> =>
        Promise.resolve({
          ...makeEmptyPrices(),
          ee: [
            { timestamp: 1795824000, price: 40 },
            { timestamp: 1795824900, price: 20 },
          ],
        }),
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

      expect(result.isError).toBeFalsy();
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
});
