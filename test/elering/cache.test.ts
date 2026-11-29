import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCachedEleringClient, resolveCacheDir } from "../../src/elering/cache.js";
import type { EleringClient } from "../../src/elering/client.js";
import type { EleringPricesByArea, EleringSlot } from "../../src/elering/schemas.js";
import { eleringSlotDurationMs } from "../../src/elering/slots.js";
import type { Area, LowercaseArea } from "../../src/prices/areas.js";

const DAY_MS = 24 * 60 * 60 * 1000;

interface FakeInnerOptions {
  omitSlot?: { area: LowercaseArea; timestamp: number } | undefined;
}

interface FakeInnerClient {
  client: EleringClient;
  priceCalls: Array<{ start: Date; end: Date }>;
  currentPriceCalls: Area[];
}

function deterministicPrice(timestamp: number, areaOffset: number): number {
  return Math.round(((timestamp % 100_000) / 100 + areaOffset) * 100) / 100;
}

function generateDeterministicPrices(
  start: Date,
  end: Date,
  omitSlot?: { area: LowercaseArea; timestamp: number },
): EleringPricesByArea {
  const startMs = start.getTime();
  const endMs = end.getTime();
  const data: EleringPricesByArea = { ee: [], fi: [], lv: [], lt: [] };
  if (startMs > endMs) {
    return data;
  }

  let cursorMs = Math.floor(startMs / DAY_MS) * DAY_MS;
  while (cursorMs <= endMs) {
    const timestamp = Math.floor(cursorMs / 1000);
    if (cursorMs >= startMs) {
      const entries: ReadonlyArray<readonly [LowercaseArea, number]> = [
        ["ee", 1],
        ["fi", 2],
        ["lv", 3],
        ["lt", 4],
      ];
      for (const [area, offset] of entries) {
        if (omitSlot?.area === area && omitSlot.timestamp === timestamp) {
          continue;
        }
        data[area].push({ timestamp, price: deterministicPrice(timestamp, offset) });
      }
    }
    cursorMs += eleringSlotDurationMs(timestamp);
  }
  return data;
}

function createFakeInnerClient(options: FakeInnerOptions = {}): FakeInnerClient {
  const priceCalls: Array<{ start: Date; end: Date }> = [];
  const currentPriceCalls: Area[] = [];

  const client: EleringClient = {
    getCurrentPrice(area: Area): Promise<EleringSlot> {
      currentPriceCalls.push(area);
      return Promise.resolve({
        timestamp: 1764374400,
        price: 42.5 + currentPriceCalls.length,
      });
    },
    getPrices(start: Date, end: Date): Promise<EleringPricesByArea> {
      priceCalls.push({ start: new Date(start.getTime()), end: new Date(end.getTime()) });
      return Promise.resolve(generateDeterministicPrices(start, end, options.omitSlot));
    },
  };

  return { client, priceCalls, currentPriceCalls };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    // ENOENT means the cache file does not exist.
    return false;
  }
}

describe("createCachedEleringClient", () => {
  const FIXED_NOW = new Date("2026-11-29T12:00:00.000Z");
  let cacheDir: string;

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), "electricity-mcp-cache-test-"));
  });

  afterEach(async () => {
    await rm(cacheDir, { recursive: true, force: true });
  });

  it("serves a second call for a past range from disk with no inner call", async () => {
    const fake = createFakeInnerClient();
    const cached = createCachedEleringClient(fake.client, {
      cacheDir,
      now: () => FIXED_NOW,
    });
    const start = new Date("2026-11-27T00:00:00.000Z");
    const end = new Date("2026-11-28T23:59:59.999Z");

    const first = await cached.getPrices(start, end);
    expect(fake.priceCalls).toHaveLength(1);

    const second = await cached.getPrices(start, end);
    expect(fake.priceCalls).toHaveLength(1);
    expect(second).toEqual(first);
    expect(second).toEqual(generateDeterministicPrices(start, end));

    expect(await fileExists(join(cacheDir, "prices", "2026-11-27.json"))).toBe(true);
    expect(await fileExists(join(cacheDir, "prices", "2026-11-28.json"))).toBe(true);
  });

  it("caches yesterday while fetching today every time without writing today's file", async () => {
    const fake = createFakeInnerClient();
    const cached = createCachedEleringClient(fake.client, {
      cacheDir,
      now: () => FIXED_NOW,
    });
    const start = new Date("2026-11-28T06:00:00.000Z");
    const end = new Date("2026-11-29T18:00:00.000Z");
    const expected = generateDeterministicPrices(start, end);

    const first = await cached.getPrices(start, end);
    expect(first).toEqual(expected);
    expect(fake.priceCalls).toHaveLength(2);
    expect(fake.priceCalls[0]).toEqual({
      start: new Date("2026-11-28T00:00:00.000Z"),
      end: new Date("2026-11-28T23:59:59.999Z"),
    });
    expect(fake.priceCalls[1]).toEqual({
      start: new Date("2026-11-29T00:00:00.000Z"),
      end,
    });

    const second = await cached.getPrices(start, end);
    expect(second).toEqual(expected);
    expect(fake.priceCalls).toHaveLength(3);
    expect(fake.priceCalls[2]).toEqual({
      start: new Date("2026-11-29T00:00:00.000Z"),
      end,
    });

    expect(await fileExists(join(cacheDir, "prices", "2026-11-28.json"))).toBe(true);
    expect(await fileExists(join(cacheDir, "prices", "2026-11-29.json"))).toBe(false);
  });

  it.each([
    {
      name: "mid-day start and end",
      startIso: "2026-11-20T10:15:00.000Z",
      endIso: "2026-11-20T14:30:00.000Z",
    },
    {
      name: "inclusive end exactly on a UTC day and slot boundary",
      startIso: "2026-11-20T00:00:00.000Z",
      endIso: "2026-11-21T00:00:00.000Z",
    },
    {
      name: "multi-day range",
      startIso: "2026-11-18T06:00:00.000Z",
      endIso: "2026-11-21T18:00:00.000Z",
    },
    {
      name: "15-minute switch day 2025-09-30 UTC",
      startIso: "2025-09-30T00:00:00.000Z",
      endIso: "2025-09-30T23:59:59.999Z",
    },
    {
      name: "pre-switch hourly day",
      startIso: "2025-09-10T00:00:00.000Z",
      endIso: "2025-09-10T23:59:59.999Z",
    },
    {
      name: "Helsinki autumn DST fallback (25-hour local day)",
      startIso: "2026-10-24T21:00:00.000Z",
      endIso: "2026-10-25T21:59:59.999Z",
    },
    {
      name: "Helsinki spring DST jump (23-hour local day)",
      startIso: "2026-03-28T22:00:00.000Z",
      endIso: "2026-03-29T20:59:59.999Z",
    },
  ])(
    "preserves exact inner.getPrices output on miss and hit: $name",
    async ({ startIso, endIso }) => {
      const fake = createFakeInnerClient();
      const cached = createCachedEleringClient(fake.client, {
        cacheDir,
        now: () => FIXED_NOW,
      });
      const start = new Date(startIso);
      const end = new Date(endIso);
      const expected = generateDeterministicPrices(start, end);

      const first = await cached.getPrices(start, end);
      expect(first).toEqual(expected);
      const callsAfterMiss = fake.priceCalls.length;
      expect(callsAfterMiss).toBeGreaterThan(0);

      const second = await cached.getPrices(start, end);
      expect(second).toEqual(expected);
      expect(fake.priceCalls).toHaveLength(callsAfterMiss);

      if (startIso === "2025-09-30T00:00:00.000Z") {
        // 22 hourly slots (00:00..21:00) + 8 quarter-hour slots (22:00..23:45)
        expect(first.ee).toHaveLength(30);
        expect(first.fi).toHaveLength(30);
        expect(first.lv).toHaveLength(30);
        expect(first.lt).toHaveLength(30);
      }
    },
  );

  it("returns an incomplete day without caching it", async () => {
    const missingTs = Math.floor(Date.parse("2026-11-25T12:00:00.000Z") / 1000);
    const fake = createFakeInnerClient({ omitSlot: { area: "lt", timestamp: missingTs } });
    const cached = createCachedEleringClient(fake.client, {
      cacheDir,
      now: () => FIXED_NOW,
    });
    const start = new Date("2026-11-25T00:00:00.000Z");
    const end = new Date("2026-11-25T23:59:59.999Z");
    const expected = generateDeterministicPrices(start, end, {
      area: "lt",
      timestamp: missingTs,
    });

    const first = await cached.getPrices(start, end);
    expect(first).toEqual(expected);
    expect(first.lt).toHaveLength(95);
    expect(await fileExists(join(cacheDir, "prices", "2026-11-25.json"))).toBe(false);

    const second = await cached.getPrices(start, end);
    expect(second).toEqual(expected);
    expect(fake.priceCalls).toHaveLength(2);
  });

  it.each([
    {
      name: "corrupt JSON",
      content: "{not valid json",
    },
    {
      name: "wrong version",
      content: JSON.stringify({
        version: 2,
        day: "2026-11-20",
        data: generateDeterministicPrices(
          new Date("2026-11-20T00:00:00.000Z"),
          new Date("2026-11-20T23:59:59.999Z"),
        ),
      }),
    },
    {
      name: "mismatched day field",
      content: JSON.stringify({
        version: 1,
        day: "2026-11-19",
        data: generateDeterministicPrices(
          new Date("2026-11-20T00:00:00.000Z"),
          new Date("2026-11-20T23:59:59.999Z"),
        ),
      }),
    },
    {
      name: "incomplete cached data",
      content: JSON.stringify({
        version: 1,
        day: "2026-11-20",
        data: { ee: [], fi: [], lv: [], lt: [] },
      }),
    },
  ])("treats $name as a miss and overwrites the cache file", async ({ content }) => {
    const pricesDir = join(cacheDir, "prices");
    const filePath = join(pricesDir, "2026-11-20.json");
    await mkdir(pricesDir, { recursive: true });
    await writeFile(filePath, content, "utf8");

    const fake = createFakeInnerClient();
    const cached = createCachedEleringClient(fake.client, {
      cacheDir,
      now: () => FIXED_NOW,
    });
    const start = new Date("2026-11-20T00:00:00.000Z");
    const end = new Date("2026-11-20T23:59:59.999Z");
    const expected = generateDeterministicPrices(start, end);

    const first = await cached.getPrices(start, end);
    expect(first).toEqual(expected);
    expect(fake.priceCalls).toHaveLength(1);

    const rewritten: unknown = JSON.parse(await readFile(filePath, "utf8"));
    expect(rewritten).toEqual({ version: 1, day: "2026-11-20", data: expected });

    const second = await cached.getPrices(start, end);
    expect(second).toEqual(expected);
    expect(fake.priceCalls).toHaveLength(1);
  });

  it("carries on when cacheDir is unwritable and reports one stderr line", async () => {
    const regularFile = join(cacheDir, "not-a-directory");
    await writeFile(regularFile, "blocker", "utf8");

    const stderrLines: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    });

    try {
      const fake = createFakeInnerClient();
      const cached = createCachedEleringClient(fake.client, {
        cacheDir: regularFile,
        now: () => FIXED_NOW,
      });
      const start = new Date("2026-11-20T00:00:00.000Z");
      const end = new Date("2026-11-22T23:59:59.999Z");
      const expected = generateDeterministicPrices(start, end);

      const first = await cached.getPrices(start, end);
      expect(first).toEqual(expected);
      expect(stderrLines).toHaveLength(1);
      expect(stderrLines[0]).toMatch(/^electricity-mcp: price cache write failed: .+\n$/);

      const second = await cached.getPrices(start, end);
      expect(second).toEqual(expected);
      expect(stderrLines).toHaveLength(1);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("splits consecutive runs of misses at 31 days and around cached days", async () => {
    const fake = createFakeInnerClient();
    const cached = createCachedEleringClient(fake.client, {
      cacheDir,
      now: () => FIXED_NOW,
    });
    // 65 consecutive past days: 2026-09-01 through 2026-11-04
    const start = new Date("2026-09-01T00:00:00.000Z");
    const end = new Date("2026-11-04T23:59:59.999Z");

    const result = await cached.getPrices(start, end);
    expect(result.fi).toHaveLength(65 * 96);
    expect(fake.priceCalls).toEqual([
      {
        start: new Date("2026-09-01T00:00:00.000Z"),
        end: new Date("2026-10-01T23:59:59.999Z"),
      },
      {
        start: new Date("2026-10-02T00:00:00.000Z"),
        end: new Date("2026-11-01T23:59:59.999Z"),
      },
      {
        start: new Date("2026-11-02T00:00:00.000Z"),
        end: new Date("2026-11-04T23:59:59.999Z"),
      },
    ]);

    // Pre-warm middle day of a fresh 5-day range, then request the full 5 days.
    const midDayStart = new Date("2026-11-12T00:00:00.000Z");
    const midDayEnd = new Date("2026-11-12T23:59:59.999Z");
    await cached.getPrices(midDayStart, midDayEnd);
    fake.priceCalls.length = 0;

    const fiveDayStart = new Date("2026-11-10T00:00:00.000Z");
    const fiveDayEnd = new Date("2026-11-14T23:59:59.999Z");
    const fiveDayResult = await cached.getPrices(fiveDayStart, fiveDayEnd);
    expect(fiveDayResult).toEqual(generateDeterministicPrices(fiveDayStart, fiveDayEnd));
    expect(fake.priceCalls).toEqual([
      {
        start: new Date("2026-11-10T00:00:00.000Z"),
        end: new Date("2026-11-11T23:59:59.999Z"),
      },
      {
        start: new Date("2026-11-13T00:00:00.000Z"),
        end: new Date("2026-11-14T23:59:59.999Z"),
      },
    ]);
  });

  it("passes getCurrentPrice straight through to inner", async () => {
    const fake = createFakeInnerClient();
    const cached = createCachedEleringClient(fake.client, {
      cacheDir,
      now: () => FIXED_NOW,
    });

    const first = await cached.getCurrentPrice("FI");
    const second = await cached.getCurrentPrice("FI");

    expect(fake.currentPriceCalls).toEqual(["FI", "FI"]);
    expect(first.price).toBe(43.5);
    expect(second.price).toBe(44.5);
  });
});

describe("resolveCacheDir", () => {
  it("uses ELECTRICITY_MCP_CACHE_DIR when set and absolute", () => {
    expect(
      resolveCacheDir({
        ELECTRICITY_MCP_CACHE_DIR: "/var/tmp/custom-cache",
        XDG_CACHE_HOME: "/xdg/cache",
      }),
    ).toBe("/var/tmp/custom-cache");
  });

  it("rejects a relative ELECTRICITY_MCP_CACHE_DIR", () => {
    expect(() => resolveCacheDir({ ELECTRICITY_MCP_CACHE_DIR: "relative/cache" })).toThrow(
      /ELECTRICITY_MCP_CACHE_DIR must be an absolute path/,
    );
  });

  it("uses XDG_CACHE_HOME/electricity-mcp when set and absolute", () => {
    expect(resolveCacheDir({ XDG_CACHE_HOME: "/xdg/cache" })).toBe("/xdg/cache/electricity-mcp");
  });

  it("ignores a relative XDG_CACHE_HOME and falls back to ~/.cache/electricity-mcp", () => {
    expect(resolveCacheDir({ XDG_CACHE_HOME: "relative/xdg" })).toBe(
      join(homedir(), ".cache", "electricity-mcp"),
    );
  });

  it("falls back to ~/.cache/electricity-mcp when unset", () => {
    expect(resolveCacheDir({})).toBe(join(homedir(), ".cache", "electricity-mcp"));
  });
});
