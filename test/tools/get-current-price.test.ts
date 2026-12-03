import { describe, expect, it, vi } from "vitest";
import type { EleringClient } from "../../src/elering/client.js";
import { EleringError } from "../../src/elering/errors.js";
import { assertToolSuccess, connectInMemory, extractFirstText } from "../helpers/mcp.js";

describe("get_current_price tool", () => {
  it("returns current FI slot with slotEnd and Europe/Helsinki local time", async () => {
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
      expect(getCurrentPrice).toHaveBeenCalledWith();
      assertToolSuccess(result);
      expect(result.structuredContent).toEqual({
        timeZone: "Europe/Helsinki",
        start: "2026-11-28T01:45:00.000Z",
        startLocal: "2026-11-28 03:45",
        durationMinutes: 15,
        slotEnd: "2026-11-28T02:00:00.000Z",
        slotEndLocal: "2026-11-28 04:00",
        eurPerMwh: 116,
        centsPerKwh: 11.6,
      });
      const text = extractFirstText(result.content);
      expect(text).toContain("in Finland (FI)");
      expect(text).toContain("11.600 c/kWh");
      expect(text).toContain("Europe/Helsinki");
      expect(text).toContain("excludes VAT");
    } finally {
      await close();
    }
  });

  it("handles negative FI prices", async () => {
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
        arguments: {},
      });
      expect(getCurrentPrice).toHaveBeenCalledWith();
      assertToolSuccess(result);
      expect(result.structuredContent).toMatchObject({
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
            url: "https://dashboard.elering.ee/api/nps/price/FI/current",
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
