import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
});
