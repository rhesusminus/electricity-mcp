import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCachedEleringClient } from "../../src/elering/cache.js";
import { createEleringClient } from "../../src/elering/client.js";
import { compareContractsOutputSchema } from "../../src/tools/compare-contracts.js";
import { findCheapestWindowOutputSchema } from "../../src/tools/find-cheapest-window.js";
import { getCurrentPriceOutputSchema } from "../../src/tools/get-current-price.js";
import { getPricesOutputSchema } from "../../src/tools/get-prices.js";
import { spawnBuiltServer, type SpawnedMcpClient } from "../e2e/helpers.js";
import { assertToolSuccess } from "../helpers/mcp.js";

describe("MCP server live tests against dashboard.elering.ee", () => {
  let mcp: SpawnedMcpClient;

  beforeAll(async () => {
    mcp = await spawnBuiltServer();
  });

  afterAll(async () => {
    await mcp.close();
  });

  it("fetches get_current_price for EE with valid output shape", async () => {
    const result = await mcp.client.callTool({
      name: "get_current_price",
      arguments: { area: "EE" },
    });

    assertToolSuccess(result);
    const parsed = getCurrentPriceOutputSchema.parse(result.structuredContent);
    expect(parsed.area).toBe("EE");
    expect(parsed.timeZone).toBe("Europe/Tallinn");
    expect(Date.parse(parsed.slotEnd) - Date.parse(parsed.start)).toBe(15 * 60 * 1000);
  });

  it("fetches get_prices for EE with valid output shape", async () => {
    const result = await mcp.client.callTool({
      name: "get_prices",
      arguments: { area: "EE" },
    });

    assertToolSuccess(result);
    const parsed = getPricesOutputSchema.parse(result.structuredContent);
    expect(parsed.area).toBe("EE");
    expect(parsed.slots.length).toBeGreaterThan(0);
    expect(parsed.summary.count).toBe(parsed.slots.length);
  });

  it("fetches find_cheapest_window for FI with valid output shape", async () => {
    const result = await mcp.client.callTool({
      name: "find_cheapest_window",
      arguments: { area: "FI", durationMinutes: 120 },
    });

    assertToolSuccess(result);
    const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
    expect(parsed.area).toBe("FI");
    expect(parsed.timeZone).toBe("Europe/Helsinki");
    if (parsed.found) {
      expect(parsed.slots).toHaveLength(8);
      expect(parsed.windowStart).not.toBeNull();
      expect(parsed.windowEnd).not.toBeNull();
    }
  });

  it("runs compare_contracts against live FI Elering prices with valid output shape", async () => {
    const fixtureFile = resolve(import.meta.dirname, "../fixtures/datahub/pt15m-bom-crlf.csv");
    const result = await mcp.client.callTool({
      name: "compare_contracts",
      arguments: {
        files: [fixtureFile],
        contracts: [
          {
            type: "spot",
            name: "Spot live",
            marginCentsPerKwh: 0.45,
            monthlyFeeEur: 4.5,
            isCurrent: true,
          },
          {
            type: "fixed",
            name: "Fixed live",
            priceCentsPerKwh: 8.5,
            monthlyFeeEur: 3.9,
          },
        ],
      },
    });

    assertToolSuccess(result);
    const parsed = compareContractsOutputSchema.parse(result.structuredContent);
    expect(parsed.timeZone).toBe("Europe/Helsinki");
    expect(parsed.totalKwh).toBe(0.8);
    expect(parsed.consumptionWeightedSpotCentsPerKwh).not.toBeNull();
    expect(parsed.contracts).toHaveLength(2);
    expect(parsed.contracts.every((c) => c.differenceVsCurrentEur !== undefined)).toBe(true);
  });

  it("caches a completed past day from live Elering and skips network on the second fetch", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "electricity-mcp-live-cache-"));
    let fetchCount = 0;
    const countingFetch: typeof globalThis.fetch = (input, init) => {
      fetchCount += 1;
      return globalThis.fetch(input, init);
    };
    try {
      const client = createCachedEleringClient(createEleringClient({ fetch: countingFetch }), {
        cacheDir,
        now: () => new Date(),
      });
      const start = new Date("2025-10-15T00:00:00.000Z");
      const end = new Date("2025-10-15T23:59:59.999Z");

      const first = await client.getPrices(start, end);
      expect(fetchCount).toBe(1);
      expect(first.ee).toHaveLength(96);
      expect(first.fi).toHaveLength(96);
      expect(first.lv).toHaveLength(96);
      expect(first.lt).toHaveLength(96);

      const second = await client.getPrices(start, end);
      expect(fetchCount).toBe(1);
      expect(second).toEqual(first);
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });
});
