import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import type { EleringClient } from "../../src/elering/client.js";
import { EleringError } from "../../src/elering/errors.js";
import type { EleringPricesByArea } from "../../src/elering/schemas.js";
import { createServer } from "../../src/server.js";
import { getPricesOutputSchema } from "../../src/tools/get-prices.js";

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

describe("get_prices tool", () => {
  it("computes summary and converts exclusive end to inclusive API end", async () => {
    const getPrices = vi.fn(
      async (): Promise<EleringPricesByArea> =>
        Promise.resolve({
          ...makeEmptyPrices(),
          ee: [
            { timestamp: 1795824000, price: 100 },
            { timestamp: 1795824900, price: 50 },
            { timestamp: 1795825800, price: 150 },
            { timestamp: 1795826700, price: 100 },
          ],
        }),
    );
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "get_prices",
        arguments: {
          area: "EE",
          start: "2026-11-28T00:00:00.000Z",
          end: "2026-11-28T01:00:00.000Z",
        },
      });

      expect(result.isError).toBeFalsy();
      expect(getPrices).toHaveBeenCalledWith(
        new Date("2026-11-28T00:00:00.000Z"),
        new Date("2026-11-28T00:59:59.999Z"),
      );

      const parsed = getPricesOutputSchema.parse(result.structuredContent);
      expect(parsed.slots).toHaveLength(4);
      expect(parsed.summary).toEqual({
        min: { eurPerMwh: 50, centsPerKwh: 5 },
        max: { eurPerMwh: 150, centsPerKwh: 15 },
        average: { eurPerMwh: 100, centsPerKwh: 10 },
        count: 4,
        expectedCount: 4,
        complete: true,
      });
    } finally {
      await close();
    }
  });

  it("defaults to today through tomorrow local time and reports unpublished tomorrow prices", async () => {
    const todaySlots = Array.from({ length: 96 }, (_, i) => ({
      timestamp: 1795816800 + i * 900, // 2026-11-27T22:00:00Z + i*15m
      price: 80 + i,
    }));
    const getPrices = vi.fn(
      async (): Promise<EleringPricesByArea> =>
        Promise.resolve({
          ...makeEmptyPrices(),
          fi: todaySlots,
        }),
    );
    const { client, close } = await connectInMemory(
      { getCurrentPrice: vi.fn(), getPrices },
      () => new Date("2026-11-28T08:00:00.000Z"),
    );
    try {
      const result = await client.callTool({
        name: "get_prices",
        arguments: { area: "FI" },
      });

      expect(result.isError).toBeFalsy();
      const parsed = getPricesOutputSchema.parse(result.structuredContent);
      expect(parsed.start).toBe("2026-11-27T22:00:00.000Z");
      expect(parsed.end).toBe("2026-11-29T22:00:00.000Z");
      expect(parsed.summary.count).toBe(96);
      expect(parsed.summary.expectedCount).toBe(192);
      expect(parsed.summary.complete).toBe(false);

      const text = extractFirstText(result.content);
      expect(text).toContain("96 of 192 expected 15-minute slots are missing");
      expect(text).toContain("Tomorrow's day-ahead prices may not be published yet");
    } finally {
      await close();
    }
  });

  it("rejects reversed or over-7-day ranges before calling Elering", async () => {
    const getPrices = vi.fn();
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const reversed = await client.callTool({
        name: "get_prices",
        arguments: {
          start: "2026-11-29T00:00:00Z",
          end: "2026-11-28T00:00:00Z",
        },
      });
      expect(reversed.isError).toBe(true);
      expect(extractFirstText(reversed.content)).toContain("must be earlier than end");

      const tooLong = await client.callTool({
        name: "get_prices",
        arguments: {
          start: "2026-11-20T00:00:00Z",
          end: "2026-11-28T00:00:00Z",
        },
      });
      expect(tooLong.isError).toBe(true);
      expect(extractFirstText(tooLong.content)).toContain("7 days");
      expect(getPrices).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("returns isError when Elering fails", async () => {
    const getPrices = vi.fn(async () =>
      Promise.reject(
        new EleringError({
          status: 500,
          messages: ["Internal error"],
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
        name: "get_prices",
        arguments: {
          start: "2026-11-28T00:00:00Z",
          end: "2026-11-28T02:00:00Z",
        },
      });
      expect(result.isError).toBe(true);
      expect(extractFirstText(result.content)).toContain("Internal error");
    } finally {
      await close();
    }
  });
});
