import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { EleringClient } from "./elering/client.js";
import { registerCompareContracts } from "./tools/compare-contracts.js";
import { registerFindCheapestWindow } from "./tools/find-cheapest-window.js";
import { registerGetCurrentPrice } from "./tools/get-current-price.js";
import { registerGetPrices } from "./tools/get-prices.js";
import { registerSummarizeConsumption } from "./tools/summarize-consumption.js";

export const SERVER_NAME = "electricity-mcp";
export const SERVER_VERSION = "0.1.0";

export interface ServerDeps {
  eleringClient: EleringClient;
  now?: (() => Date) | undefined;
}

export function createServer(deps: ServerDeps): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  registerGetCurrentPrice(server, deps);
  registerGetPrices(server, deps);
  registerFindCheapestWindow(server, deps);
  registerSummarizeConsumption(server);
  registerCompareContracts(server, deps);

  return server;
}
