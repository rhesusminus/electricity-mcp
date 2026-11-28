import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import type { EleringClient } from "../../src/elering/client.js";
import { EleringError } from "../../src/elering/errors.js";
import { createServer } from "../../src/server.js";

function extractFirstText(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  const first: unknown = content[0];
  if (
    typeof first === "object" &&
    first !== null &&
    "text" in first &&
    typeof first.text === "string"
  ) {
    return first.text;
  }
  return "";
}

async function connectInMemory(eleringClient: EleringClient): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const server = createServer({ eleringClient });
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

describe("get_current_price tool", () => {
  it("defaults to EE and returns current slot with slotEnd and local time", async () => {
    const getCurrentPrice = vi.fn(async () =>
      Promise.resolve({ timestamp: 1795830300, price: 116 }),
    );
    const eleringClient: EleringClient = {
      getCurrentPrice,
      getPrices: vi.fn(),
    };
    const { client, close } = await connectInMemory(eleringClient);
    try {
      const result = await client.callTool({ name: "get_current_price", arguments: {} });
      expect(getCurrentPrice).toHaveBeenCalledWith("EE");
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        area: "EE",
        timeZone: "Europe/Tallinn",
        start: "2026-11-28T01:45:00.000Z",
        startLocal: "2026-11-28 03:45",
        slotEnd: "2026-11-28T02:00:00.000Z",
        slotEndLocal: "2026-11-28 04:00",
        eurPerMwh: 116,
        centsPerKwh: 11.6,
      });
      const text = extractFirstText(result.content);
      expect(text).toContain("11.600 c/kWh");
      expect(text).toContain("Europe/Tallinn");
      expect(text).toContain("excludes VAT");
    } finally {
      await close();
    }
  });

  it("uses Europe/Helsinki for FI", async () => {
    const getCurrentPrice = vi.fn(async () =>
      Promise.resolve({ timestamp: 1795830300, price: -5.5 }),
    );
    const eleringClient: EleringClient = {
      getCurrentPrice,
      getPrices: vi.fn(),
    };
    const { client, close } = await connectInMemory(eleringClient);
    try {
      const result = await client.callTool({
        name: "get_current_price",
        arguments: { area: "FI" },
      });
      expect(getCurrentPrice).toHaveBeenCalledWith("FI");
      expect(result.structuredContent).toMatchObject({
        area: "FI",
        timeZone: "Europe/Helsinki",
        eurPerMwh: -5.5,
        centsPerKwh: -0.55,
      });
    } finally {
      await close();
    }
  });

  it("returns isError when EleringClient throws EleringError", async () => {
    const eleringClient: EleringClient = {
      getCurrentPrice: vi.fn(async () =>
        Promise.reject(
          new EleringError({
            status: 503,
            messages: ["Upstream down"],
            url: "https://dashboard.elering.ee/api/nps/price/EE/current",
          }),
        ),
      ),
      getPrices: vi.fn(),
    };
    const { client, close } = await connectInMemory(eleringClient);
    try {
      const result = await client.callTool({ name: "get_current_price", arguments: {} });
      expect(result.isError).toBe(true);
      const text = extractFirstText(result.content);
      expect(text).toContain("Upstream down");
    } finally {
      await close();
    }
  });
});
