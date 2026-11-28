import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findCheapestWindowOutputSchema } from "../../src/tools/find-cheapest-window.js";
import { getCurrentPriceOutputSchema } from "../../src/tools/get-current-price.js";
import { getPricesOutputSchema } from "../../src/tools/get-prices.js";
import {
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
      "find_cheapest_window",
      "get_current_price",
      "get_prices",
    ]);
    for (const tool of tools) {
      expect(tool.description).toContain("excludes VAT");
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.outputSchema?.type).toBe("object");
    }
  });

  it("executes get_current_price over stdio against the fake Elering server", async () => {
    const result = await mcp.client.callTool({
      name: "get_current_price",
      arguments: { area: "EE" },
    });

    expect(result.isError).toBeFalsy();
    const parsed = getCurrentPriceOutputSchema.parse(result.structuredContent);
    expect(parsed.area).toBe("EE");
    expect(parsed.timeZone).toBe("Europe/Tallinn");
    expect(Date.parse(parsed.slotEnd) - Date.parse(parsed.start)).toBe(15 * 60 * 1000);
  });

  it("executes get_prices over stdio against the fake Elering server", async () => {
    const result = await mcp.client.callTool({
      name: "get_prices",
      arguments: {
        area: "EE",
        start: "2026-11-28T00:00:00+02:00",
        end: "2026-11-29T00:00:00+02:00",
      },
    });

    expect(result.isError).toBeFalsy();
    const parsed = getPricesOutputSchema.parse(result.structuredContent);
    expect(parsed.slots).toHaveLength(96);
    expect(parsed.summary.count).toBe(96);
    expect(parsed.summary.expectedCount).toBe(96);
    expect(parsed.summary.complete).toBe(true);
  });

  it("executes find_cheapest_window over stdio against the fake Elering server", async () => {
    const result = await mcp.client.callTool({
      name: "find_cheapest_window",
      arguments: {
        area: "FI",
        durationMinutes: 120,
        start: "2026-11-28T00:00:00+02:00",
        end: "2026-11-29T00:00:00+02:00",
      },
    });

    expect(result.isError).toBeFalsy();
    const parsed = findCheapestWindowOutputSchema.parse(result.structuredContent);
    expect(parsed.found).toBe(true);
    expect(parsed.area).toBe("FI");
    expect(parsed.timeZone).toBe("Europe/Helsinki");
    expect(parsed.slots).toHaveLength(8);
    expect(parsed.windowStart).not.toBeNull();
    expect(parsed.windowEnd).not.toBeNull();
  });
});
