import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareContractsOutputSchema } from "../../src/tools/compare-contracts.js";
import { findCheapestWindowOutputSchema } from "../../src/tools/find-cheapest-window.js";
import { getCurrentPriceOutputSchema } from "../../src/tools/get-current-price.js";
import { getPricesOutputSchema } from "../../src/tools/get-prices.js";
import { summarizeConsumptionOutputSchema } from "../../src/tools/summarize-consumption.js";
import { assertToolSuccess, extractFirstText } from "../helpers/mcp.js";
import {
  buildSpawnEnv,
  spawnBuiltServer,
  startFakeEleringServer,
  type FakeEleringServer,
  type SpawnedMcpClient,
} from "./helpers.js";

describe("MCP server stdio e2e", () => {
  let fakeServer: FakeEleringServer;
  let mcp: SpawnedMcpClient;

  beforeAll(async () => {
    fakeServer = await startFakeEleringServer();
    mcp = await spawnBuiltServer({ eleringBaseUrl: fakeServer.baseUrl });
  });

  afterAll(async () => {
    await mcp.close();
    await fakeServer.close();
  });

  it("lists registered tools with input and output schemas", async () => {
    const { tools } = await mcp.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "compare_contracts",
      "find_cheapest_window",
      "get_current_price",
      "get_prices",
      "summarize_consumption",
    ]);
    for (const tool of tools) {
      if (tool.name === "summarize_consumption") {
        expect(tool.description).toContain("Datahub");
      } else if (tool.name === "compare_contracts") {
        expect(tool.description).toContain("network fees and electricity tax are excluded");
      } else {
        expect(tool.description).toContain("excludes VAT");
      }
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.properties).not.toHaveProperty("area");
      expect(tool.outputSchema?.type).toBe("object");
    }
  });

  it("executes get_current_price over stdio against the fake Elering server", async () => {
    const result = await mcp.client.callTool({
      name: "get_current_price",
      arguments: {},
    });

    assertToolSuccess(result);
    const parsed = getCurrentPriceOutputSchema.parse(result.structuredContent);
    expect(parsed.timeZone).toBe("Europe/Helsinki");
    expect(Date.parse(parsed.slotEnd) - Date.parse(parsed.start)).toBe(15 * 60 * 1000);
  });

  it("executes get_prices over stdio against the fake Elering server", async () => {
    const result = await mcp.client.callTool({
      name: "get_prices",
      arguments: {
        start: "2026-11-28T00:00:00+02:00",
        end: "2026-11-29T00:00:00+02:00",
      },
    });

    assertToolSuccess(result);
    const parsed = getPricesOutputSchema.parse(result.structuredContent);
    expect(parsed.timeZone).toBe("Europe/Helsinki");
    expect(parsed.slots).toHaveLength(96);
    expect(parsed.summary.count).toBe(96);
    expect(parsed.summary.expectedCount).toBe(96);
    expect(parsed.summary.complete).toBe(true);
  });

  it("executes find_cheapest_window over stdio against the fake Elering server", async () => {
    const result = await mcp.client.callTool({
      name: "find_cheapest_window",
      arguments: {
        durationMinutes: 120,
        start: "2026-11-28T00:00:00+02:00",
        end: "2026-11-29T00:00:00+02:00",
      },
    });

    assertToolSuccess(result);
    const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
    expect(parsed.found).toBe(true);
    expect(parsed.timeZone).toBe("Europe/Helsinki");
    expect(parsed.slots).toHaveLength(8);
    expect(parsed.windowStart).not.toBeNull();
    expect(parsed.windowEnd).not.toBeNull();
  });

  it("handles pre-2025-10-01 hourly prices in get_prices and find_cheapest_window", async () => {
    const pricesResult = await mcp.client.callTool({
      name: "get_prices",
      arguments: {
        start: "2025-09-10T00:00:00+03:00",
        end: "2025-09-11T00:00:00+03:00",
      },
    });
    assertToolSuccess(pricesResult);
    const parsedPrices = getPricesOutputSchema.parse(pricesResult.structuredContent);
    expect(parsedPrices.slots).toHaveLength(24);
    expect(parsedPrices.slots.every((slot) => slot.durationMinutes === 60)).toBe(true);
    expect(parsedPrices.summary.count).toBe(24);
    expect(parsedPrices.summary.expectedCount).toBe(24);
    expect(parsedPrices.summary.complete).toBe(true);
    expect(extractFirstText(pricesResult.content)).toContain(
      "Published coverage: 2025-09-10 00:00 to 2025-09-11 00:00 (Europe/Helsinki).",
    );

    const windowResult = await mcp.client.callTool({
      name: "find_cheapest_window",
      arguments: {
        durationMinutes: 180,
        start: "2025-09-10T00:00:00+03:00",
        end: "2025-09-11T00:00:00+03:00",
      },
    });
    assertToolSuccess(windowResult);
    const parsedWindow = findCheapestWindowOutputSchema.parse(windowResult.structuredContent);
    expect(parsedWindow.found).toBe(true);
    expect(parsedWindow.slots).toHaveLength(12);
    expect(parsedWindow.slots.every((slot) => slot.durationMinutes === 15)).toBe(true);
    expect(extractFirstText(windowResult.content)).toContain(
      "Prices before 2025-10-01 are hourly; each hour's price applies to its four 15-minute slots.",
    );
  });

  it("executes summarize_consumption over stdio against local CSV fixtures", async () => {
    const fixturesDir = resolve(import.meta.dirname, "../fixtures/datahub");
    const result = await mcp.client.callTool({
      name: "summarize_consumption",
      arguments: {
        files: [
          resolve(fixturesDir, "pt15m-bom-crlf.csv"),
          resolve(fixturesDir, "mixed-resolutions.csv"),
        ],
      },
    });

    assertToolSuccess(result);
    const parsed = summarizeConsumptionOutputSchema.parse(result.structuredContent);
    expect(parsed.fileCount).toBe(2);
    expect(parsed.intervalCount).toBe(9);
    expect(parsed.resolutions).toEqual(["PT15M", "PT1H"]);
    expect(parsed.totalKwh).toBe(2.8);
    expect(parsed.gaps.totalCount).toBe(1);
    expect(extractFirstText(result.content)).not.toContain("643000000000000000");
  });

  it("executes compare_contracts over stdio against the multi-month fake Elering server", async () => {
    const fixturesDir = resolve(import.meta.dirname, "../fixtures/datahub");
    const result = await mcp.client.callTool({
      name: "compare_contracts",
      arguments: {
        files: [
          resolve(fixturesDir, "sep-2025-hourly.csv"),
          resolve(fixturesDir, "mixed-resolutions.csv"),
          resolve(fixturesDir, "pt15m-bom-crlf.csv"),
        ],
        contracts: [
          {
            type: "spot",
            name: "Current spot",
            marginCentsPerKwh: 0.45,
            monthlyFeeEur: 4.5,
            isCurrent: true,
          },
          {
            type: "fixed",
            name: "Fixed 8.5c",
            priceCentsPerKwh: 8.5,
            monthlyFeeEur: 3.9,
          },
        ],
      },
    });

    assertToolSuccess(result);
    const parsed = compareContractsOutputSchema.parse(result.structuredContent);
    expect(parsed.totalKwh).toBe(5);
    expect(parsed.consumptionWeightedSpotCentsPerKwh).not.toBeNull();
    expect(parsed.contracts).toHaveLength(2);
    expect(parsed.contracts[0]?.months.map((m) => m.month)).toEqual(["2025-09", "2025-10"]);
    expect(parsed.contracts.every((c) => c.differenceVsCurrentEur !== undefined)).toBe(true);
    expect(parsed.warnings).toHaveLength(2);
    expect(parsed.warnings.some((w) => w.includes("effective c/kWh is overstated"))).toBe(true);
    expect(parsed.warnings.some((w) => w.includes("Yearly equivalents scale"))).toBe(true);
    expect(extractFirstText(result.content)).not.toContain("643000000000000000");
  });

  it("propagates Elering 400 error messages as isError over stdio", async () => {
    const errorServer = await startFakeEleringServer({
      forceBadRequestFixture: "error-bad-request.json",
    });
    const errorMcp = await spawnBuiltServer({ eleringBaseUrl: errorServer.baseUrl });
    try {
      const result = await errorMcp.client.callTool({
        name: "get_prices",
        arguments: {
          start: "2026-11-28T00:00:00+02:00",
          end: "2026-11-29T00:00:00+02:00",
        },
      });
      expect(result.isError).toBe(true);
      expect(extractFirstText(result.content)).toContain("Maximum period is 1 year");
    } finally {
      await errorMcp.close();
      await errorServer.close();
    }
  });

  it("serves repeated and cross-process get_prices calls for a past fixture day from disk cache", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "electricity-mcp-e2e-cache-"));
    const cacheFakeServer = await startFakeEleringServer();
    let firstMcp: SpawnedMcpClient | undefined;
    let secondMcp: SpawnedMcpClient | undefined;
    const args = {
      start: "2025-10-15T00:00:00Z",
      end: "2025-10-16T00:00:00Z",
    };

    try {
      firstMcp = await spawnBuiltServer({ eleringBaseUrl: cacheFakeServer.baseUrl, cacheDir });

      const firstResult = await firstMcp.client.callTool({ name: "get_prices", arguments: args });
      assertToolSuccess(firstResult);
      const firstParsed = getPricesOutputSchema.parse(firstResult.structuredContent);
      expect(firstParsed.slots).toHaveLength(96);
      expect(firstParsed.summary.complete).toBe(true);
      expect(cacheFakeServer.requestCounts.price).toBe(1);

      const secondResult = await firstMcp.client.callTool({ name: "get_prices", arguments: args });
      assertToolSuccess(secondResult);
      const secondParsed = getPricesOutputSchema.parse(secondResult.structuredContent);
      expect(secondParsed).toEqual(firstParsed);
      expect(cacheFakeServer.requestCounts.price).toBe(1);

      await firstMcp.close();
      firstMcp = undefined;

      secondMcp = await spawnBuiltServer({
        eleringBaseUrl: "http://127.0.0.1:9/api",
        cacheDir,
      });
      const offlineResult = await secondMcp.client.callTool({
        name: "get_prices",
        arguments: args,
      });
      assertToolSuccess(offlineResult);
      const offlineParsed = getPricesOutputSchema.parse(offlineResult.structuredContent);
      expect(offlineParsed).toEqual(firstParsed);
    } finally {
      if (firstMcp !== undefined) {
        await firstMcp.close();
      }
      if (secondMcp !== undefined) {
        await secondMcp.close();
      }
      await cacheFakeServer.close();
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it("forwards allow-listed proxy vars for live runs, sets a fresh temp cache dir, and omits unrelated env vars", () => {
    const sourceEnv = {
      HTTPS_PROXY: "http://proxy.internal:8080",
      http_proxy: "http://proxy.internal:8080",
      NO_PROXY: "127.0.0.1,localhost",
      NODE_USE_ENV_PROXY: "1",
      ELECTRICITY_MCP_CACHE_DIR: "/user/real/cache",
      UNRELATED_SECRET: "should-not-leak",
    };

    const liveEnv = buildSpawnEnv({ sourceEnv });
    const secondLiveEnv = buildSpawnEnv({ sourceEnv });
    const fakeEnv = buildSpawnEnv({ eleringBaseUrl: "http://127.0.0.1:1234/api", sourceEnv });
    const customEnv = buildSpawnEnv({ cacheDir: "/custom/test/cache", sourceEnv });

    expect(liveEnv["HTTPS_PROXY"]).toBe("http://proxy.internal:8080");
    expect(liveEnv["http_proxy"]).toBe("http://proxy.internal:8080");
    expect(liveEnv["NO_PROXY"]).toBe("127.0.0.1,localhost");
    expect(liveEnv["NODE_USE_ENV_PROXY"]).toBe("1");
    expect(liveEnv["UNRELATED_SECRET"]).toBeUndefined();

    for (const env of [liveEnv, secondLiveEnv, fakeEnv]) {
      const dir = env["ELECTRICITY_MCP_CACHE_DIR"];
      expect(dir).toBeDefined();
      expect(isAbsolute(dir ?? "")).toBe(true);
      expect(dir?.startsWith(tmpdir())).toBe(true);
      expect(dir).not.toBe("/user/real/cache");
    }
    expect(liveEnv["ELECTRICITY_MCP_CACHE_DIR"]).not.toBe(
      secondLiveEnv["ELECTRICITY_MCP_CACHE_DIR"],
    );
    expect(customEnv["ELECTRICITY_MCP_CACHE_DIR"]).toBe("/custom/test/cache");
  });
});
