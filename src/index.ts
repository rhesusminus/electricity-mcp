#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createEleringClient } from "./elering/client.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  const baseUrl = process.env["ELERING_BASE_URL"];
  const eleringClient = createEleringClient({ baseUrl });
  const server = createServer({ eleringClient });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

try {
  await main();
} catch (error: unknown) {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`Fatal error starting electricity-mcp: ${message}\n`);
  process.exitCode = 1;
}
