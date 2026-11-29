import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  eleringPricesResponseSchema,
  type EleringPricesByArea,
  type EleringSlot,
} from "../../src/elering/schemas.js";
import { readFixture } from "../helpers/fixtures.js";

const ROOT_DIR = resolve(import.meta.dirname, "../..");
export const DIST_ENTRY_PATH = resolve(ROOT_DIR, "dist/index.js");

export const PROXY_ENV_VARS = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
] as const;

export interface FakeEleringServerOptions {
  forceBadRequestFixture?: "error-bad-request.json" | "error-unknown-area.json" | undefined;
}

export interface FakeEleringServer {
  baseUrl: string;
  requestCounts: {
    readonly total: number;
    readonly price: number;
    readonly currentPrice: number;
  };
  close: () => Promise<void>;
}

function mergeSlots(slotLists: readonly (readonly EleringSlot[])[]): EleringSlot[] {
  const byTimestamp = new Map<number, EleringSlot>();
  for (const list of slotLists) {
    for (const slot of list) {
      byTimestamp.set(slot.timestamp, slot);
    }
  }
  return [...byTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp);
}

function loadMergedPriceFixtures(names: readonly string[]): EleringPricesByArea {
  const datasets: EleringPricesByArea[] = names.map((name) => {
    const parsed = eleringPricesResponseSchema.parse(JSON.parse(readFixture(name)));
    if (!parsed.success) {
      throw new Error(`Expected ${name} fixture to have success=true`);
    }
    return parsed.data;
  });
  return {
    ee: mergeSlots(datasets.map((d) => d.ee)),
    fi: mergeSlots(datasets.map((d) => d.fi)),
    lv: mergeSlots(datasets.map((d) => d.lv)),
    lt: mergeSlots(datasets.map((d) => d.lt)),
  };
}

export async function startFakeEleringServer(
  options: FakeEleringServerOptions = {},
): Promise<FakeEleringServer> {
  const currentFixture = readFixture("current-ee.json");
  const fixtureData = loadMergedPriceFixtures(["prices-day.json", "prices-2025-09-10.json"]);
  const unknownAreaFixture = readFixture("error-unknown-area.json");
  const forcedErrorBody =
    options.forceBadRequestFixture !== undefined
      ? readFixture(options.forceBadRequestFixture)
      : undefined;

  let totalRequests = 0;
  let priceRequests = 0;
  let currentPriceRequests = 0;

  const httpServer: HttpServer = createHttpServer((req, res) => {
    totalRequests += 1;
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");

    if (forcedErrorBody !== undefined) {
      res.statusCode = 400;
      res.end(forcedErrorBody);
      return;
    }

    if (/^\/api\/nps\/price\/(EE|FI|LV|LT)\/current$/.test(reqUrl.pathname)) {
      currentPriceRequests += 1;
      res.statusCode = 200;
      res.end(currentFixture);
      return;
    }

    if (reqUrl.pathname === "/api/nps/price") {
      priceRequests += 1;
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
    requestCounts: {
      get total(): number {
        return totalRequests;
      },
      get price(): number {
        return priceRequests;
      },
      get currentPrice(): number {
        return currentPriceRequests;
      },
    },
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

export function buildSpawnEnv(options?: {
  eleringBaseUrl?: string | undefined;
  cacheDir?: string | undefined;
  sourceEnv?: Readonly<Record<string, string | undefined>> | undefined;
}): Record<string, string> {
  const sourceEnv = options?.sourceEnv ?? process.env;
  // getDefaultEnvironment() never inherits proxy vars; they are added below only for live runs.
  const env: Record<string, string> = {
    ...getDefaultEnvironment(),
    ELECTRICITY_MCP_CACHE_DIR:
      options?.cacheDir ?? join(tmpdir(), `electricity-mcp-test-cache-${randomUUID()}`),
  };

  if (options?.eleringBaseUrl !== undefined) {
    env["ELERING_BASE_URL"] = options.eleringBaseUrl;
    return env;
  }

  for (const key of PROXY_ENV_VARS) {
    const value = sourceEnv[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

export interface SpawnedMcpClient {
  client: Client;
  close: () => Promise<void>;
}

export async function spawnBuiltServer(options?: {
  eleringBaseUrl?: string | undefined;
  cacheDir?: string | undefined;
}): Promise<SpawnedMcpClient> {
  const env = buildSpawnEnv({
    eleringBaseUrl: options?.eleringBaseUrl,
    cacheDir: options?.cacheDir,
  });
  const ownedCacheDir =
    options?.cacheDir === undefined ? env["ELECTRICITY_MCP_CACHE_DIR"] : undefined;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_ENTRY_PATH],
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "e2e-test-client", version: "0.1.0" });
  try {
    await client.connect(transport);
  } catch (error: unknown) {
    if (ownedCacheDir !== undefined) {
      await rm(ownedCacheDir, { recursive: true, force: true });
    }
    throw error;
  }

  return {
    client,
    close: async () => {
      try {
        await client.close();
      } finally {
        if (ownedCacheDir !== undefined) {
          await rm(ownedCacheDir, { recursive: true, force: true });
        }
      }
    },
  };
}
