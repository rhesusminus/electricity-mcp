import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getCurrentPriceOutputSchema } from "../../src/tools/get-current-price.js";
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
    const currentTool = tools.find((tool) => tool.name === "get_current_price");
    expect(currentTool).toBeDefined();
    expect(currentTool?.description).toContain("excludes VAT");
    expect(currentTool?.inputSchema.type).toBe("object");
    expect(currentTool?.outputSchema?.type).toBe("object");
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
});
