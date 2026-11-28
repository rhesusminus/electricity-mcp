import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { eleringPricesResponseSchema } from "../../src/elering/schemas.js";

const ROOT_DIR = resolve(import.meta.dirname, "../..");
const FIXTURES_DIR = resolve(ROOT_DIR, "test/fixtures");
export const DIST_ENTRY_PATH = resolve(ROOT_DIR, "dist/index.js");

export function readFixture(name: string): string {
  return readFileSync(resolve(FIXTURES_DIR, name), "utf8");
}

export interface FakeEleringServer {
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startFakeEleringServer(): Promise<FakeEleringServer> {
  const currentFixture = readFixture("current-ee.json");
  const parsedPrices = eleringPricesResponseSchema.parse(
    JSON.parse(readFixture("prices-day.json")),
  );
  if (!parsedPrices.success) {
    throw new Error("Expected prices-day.json fixture to have success=true");
  }
  const fixtureData = parsedPrices.data;
  const unknownAreaFixture = readFixture("error-unknown-area.json");

  const httpServer: HttpServer = createHttpServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");

    if (/^\/api\/nps\/price\/(EE|FI|LV|LT)\/current$/.test(reqUrl.pathname)) {
      res.statusCode = 200;
      res.end(currentFixture);
      return;
    }

    if (reqUrl.pathname === "/api/nps/price") {
      const startParam = reqUrl.searchParams.get("start");
      const endParam = reqUrl.searchParams.get("end");
      const startMs = startParam !== null ? Date.parse(startParam) : Number.NEGATIVE_INFINITY;
      const endMs = endParam !== null ? Date.parse(endParam) : Number.POSITIVE_INFINITY;
      const inRange = (slot: { timestamp: number; price: number }): boolean => {
        const slotMs = slot.timestamp * 1000;
        return slotMs >= startMs && slotMs <= endMs;
      };
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          success: true,
          data: {
            ee: fixtureData.ee.filter(inRange),
            fi: fixtureData.fi.filter(inRange),
            lv: fixtureData.lv.filter(inRange),
            lt: fixtureData.lt.filter(inRange),
          },
        }),
      );
      return;
    }

    res.statusCode = 400;
    res.end(unknownAreaFixture);
  });

  await new Promise<void>((resolveReady) => {
    httpServer.listen(0, "127.0.0.1", resolveReady);
  });

  const address = httpServer.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP address for fake Elering HTTP server");
  }
  const { port }: AddressInfo = address;

  return {
    baseUrl: `http://127.0.0.1:${String(port)}/api`,
    close: async () => {
      await new Promise<void>((resolveClose, rejectClose) => {
        httpServer.close((err) => {
          if (err) {
            rejectClose(err);
          } else {
            resolveClose();
          }
        });
      });
    },
  };
}

export interface SpawnedMcpClient {
  client: Client;
  close: () => Promise<void>;
}

export async function spawnBuiltServer(options?: {
  eleringBaseUrl?: string | undefined;
}): Promise<SpawnedMcpClient> {
  const env: Record<string, string> = {
    ...getDefaultEnvironment(),
  };
  if (options?.eleringBaseUrl !== undefined) {
    env["ELERING_BASE_URL"] = options.eleringBaseUrl;
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_ENTRY_PATH],
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "e2e-test-client", version: "0.1.0" });
  await client.connect(transport);

  return {
    client,
    close: async () => {
      await client.close();
    },
  };
}
