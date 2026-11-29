import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { AREAS, AREA_RESPONSE_KEYS, type Area, type LowercaseArea } from "../prices/areas.js";
import type { EleringClient } from "./client.js";
import {
  eleringPricesByAreaSchema,
  type EleringPricesByArea,
  type EleringSlot,
} from "./schemas.js";
import { eleringSlotDurationMs } from "./slots.js";

const CACHE_VERSION = 1;
const CACHE_SUBDIR = "prices";
const CACHE_APP_DIR = "electricity-mcp";
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FETCH_RUN_DAYS = 31;

const AREA_KEYS: readonly LowercaseArea[] = AREAS.map((area) => AREA_RESPONSE_KEYS[area]);

const cacheFileSchema = z.object({
  version: z.literal(CACHE_VERSION),
  day: z.string(),
  data: eleringPricesByAreaSchema,
});

interface UtcDay {
  isoDate: string;
  startMs: number;
  endMs: number;
}

export interface CachedEleringClientOptions {
  cacheDir: string;
  now: () => Date;
}

export function resolveCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = env["ELECTRICITY_MCP_CACHE_DIR"];
  if (override !== undefined && override.length > 0) {
    if (!isAbsolute(override)) {
      throw new Error(`ELECTRICITY_MCP_CACHE_DIR must be an absolute path, got "${override}"`);
    }
    return override;
  }

  const xdgCacheHome = env["XDG_CACHE_HOME"];
  if (xdgCacheHome !== undefined && xdgCacheHome.length > 0 && isAbsolute(xdgCacheHome)) {
    return join(xdgCacheHome, CACHE_APP_DIR);
  }

  return join(homedir(), ".cache", CACHE_APP_DIR);
}

function utcDayStartMs(timestampMs: number): number {
  return Math.floor(timestampMs / DAY_MS) * DAY_MS;
}

function listUtcDays(startMs: number, endMs: number): UtcDay[] {
  const firstDayStart = utcDayStartMs(startMs);
  const lastDayStart = utcDayStartMs(endMs);
  const days: UtcDay[] = [];

  for (let dayStart = firstDayStart; dayStart <= lastDayStart; dayStart += DAY_MS) {
    days.push({
      isoDate: new Date(dayStart).toISOString().slice(0, 10),
      startMs: dayStart,
      endMs: dayStart + DAY_MS,
    });
  }
  return days;
}

function expectedDaySlotTimestamps(dayStartMs: number): number[] {
  const dayEndMs = dayStartMs + DAY_MS;
  const timestamps: number[] = [];
  let cursorMs = dayStartMs;

  while (cursorMs < dayEndMs) {
    const timestampSeconds = Math.floor(cursorMs / 1000);
    timestamps.push(timestampSeconds);
    cursorMs += eleringSlotDurationMs(timestampSeconds);
  }
  return timestamps;
}

function isCompleteAreaDay(
  slots: readonly EleringSlot[],
  expectedTimestamps: readonly number[],
): boolean {
  if (slots.length !== expectedTimestamps.length) {
    return false;
  }
  for (let i = 0; i < expectedTimestamps.length; i += 1) {
    if (slots[i]?.timestamp !== expectedTimestamps[i]) {
      return false;
    }
  }
  return true;
}

function isCompleteDay(data: EleringPricesByArea, dayStartMs: number): boolean {
  const expectedTimestamps = expectedDaySlotTimestamps(dayStartMs);
  return AREA_KEYS.every((key) => isCompleteAreaDay(data[key], expectedTimestamps));
}

function sliceAreaSlots(
  slots: readonly EleringSlot[],
  startMs: number,
  endMs: number,
): EleringSlot[] {
  return slots
    .filter((slot) => {
      const slotMs = slot.timestamp * 1000;
      return slotMs >= startMs && slotMs < endMs;
    })
    .sort((a, b) => a.timestamp - b.timestamp);
}

function sliceAndSortDay(
  data: EleringPricesByArea,
  startMs: number,
  endMs: number,
): EleringPricesByArea {
  return {
    ee: sliceAreaSlots(data.ee, startMs, endMs),
    fi: sliceAreaSlots(data.fi, startMs, endMs),
    lv: sliceAreaSlots(data.lv, startMs, endMs),
    lt: sliceAreaSlots(data.lt, startMs, endMs),
  };
}

function groupMissRuns(missedDays: readonly UtcDay[]): UtcDay[][] {
  const runs: UtcDay[][] = [];
  let current: UtcDay[] = [];

  for (const day of missedDays) {
    const prev = current[current.length - 1];
    if (prev !== undefined && prev.endMs === day.startMs && current.length < MAX_FETCH_RUN_DAYS) {
      current.push(day);
    } else {
      current = [day];
      runs.push(current);
    }
  }
  return runs;
}

function mergeAreaSlots(
  chunks: readonly EleringPricesByArea[],
  key: LowercaseArea,
  startMs: number,
  endMs: number,
): EleringSlot[] {
  const merged: EleringSlot[] = [];
  for (const chunk of chunks) {
    for (const slot of chunk[key]) {
      const slotMs = slot.timestamp * 1000;
      if (slotMs >= startMs && slotMs <= endMs) {
        merged.push(slot);
      }
    }
  }
  merged.sort((a, b) => a.timestamp - b.timestamp);
  return merged;
}

function mergeAndFilterPrices(
  chunks: readonly EleringPricesByArea[],
  startMs: number,
  endMs: number,
): EleringPricesByArea {
  return {
    ee: mergeAreaSlots(chunks, "ee", startMs, endMs),
    fi: mergeAreaSlots(chunks, "fi", startMs, endMs),
    lv: mergeAreaSlots(chunks, "lv", startMs, endMs),
    lt: mergeAreaSlots(chunks, "lt", startMs, endMs),
  };
}

async function readDayCache(pricesDir: string, day: UtcDay): Promise<EleringPricesByArea | null> {
  const filePath = join(pricesDir, `${day.isoDate}.json`);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    // Missing or unreadable cache file is treated as a cache miss.
    return null;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    // Corrupt JSON is treated as a cache miss and overwritten on fetch.
    return null;
  }

  const parsed = cacheFileSchema.safeParse(parsedJson);
  if (!parsed.success || parsed.data.day !== day.isoDate) {
    return null;
  }
  if (!isCompleteDay(parsed.data.data, day.startMs)) {
    return null;
  }
  return parsed.data.data;
}

async function writeDayCache(
  pricesDir: string,
  day: UtcDay,
  data: EleringPricesByArea,
): Promise<void> {
  await mkdir(pricesDir, { recursive: true });
  const targetPath = join(pricesDir, `${day.isoDate}.json`);
  const tempPath = join(pricesDir, `.${day.isoDate}.${String(process.pid)}.${randomUUID()}.tmp`);
  const payload = JSON.stringify({
    version: CACHE_VERSION,
    day: day.isoDate,
    data,
  });

  try {
    await writeFile(tempPath, payload, "utf8");
    await rename(tempPath, targetPath);
  } catch (error: unknown) {
    try {
      await rm(tempPath, { force: true });
    } catch {
      // Best-effort temp file cleanup; the original write/rename error is rethrown below.
    }
    throw error;
  }
}

async function fetchAndCacheMissRun(
  inner: EleringClient,
  pricesDir: string,
  run: readonly UtcDay[],
  reportWriteError: (error: unknown) => void,
): Promise<EleringPricesByArea[]> {
  const firstDay = run[0];
  const lastDay = run[run.length - 1];
  if (firstDay === undefined || lastDay === undefined) {
    return [];
  }

  const fetched = await inner.getPrices(new Date(firstDay.startMs), new Date(lastDay.endMs - 1));
  const results: EleringPricesByArea[] = [];

  for (const day of run) {
    const dayData = sliceAndSortDay(fetched, day.startMs, day.endMs);
    results.push(dayData);
    if (isCompleteDay(dayData, day.startMs)) {
      try {
        await writeDayCache(pricesDir, day, dayData);
      } catch (error: unknown) {
        reportWriteError(error);
      }
    }
  }
  return results;
}

export function createCachedEleringClient(
  inner: EleringClient,
  options: CachedEleringClientOptions,
): EleringClient {
  const pricesDir = join(options.cacheDir, CACHE_SUBDIR);
  let writeErrorReported = false;

  const reportWriteError = (error: unknown): void => {
    if (writeErrorReported) {
      return;
    }
    writeErrorReported = true;
    const raw = error instanceof Error ? error.message : String(error);
    const singleLine = raw.replace(/\s+/g, " ").trim();
    process.stderr.write(`electricity-mcp: price cache write failed: ${singleLine}\n`);
  };

  return {
    getCurrentPrice(area: Area): Promise<EleringSlot> {
      return inner.getCurrentPrice(area);
    },

    async getPrices(start: Date, end: Date): Promise<EleringPricesByArea> {
      const startMs = start.getTime();
      const endMs = end.getTime();
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
        return inner.getPrices(start, end);
      }

      const nowMs = options.now().getTime();
      const allDays = listUtcDays(startMs, endMs);
      const pastDays = allDays.filter((day) => day.endMs <= nowMs);
      const liveDays = allDays.filter((day) => day.endMs > nowMs);

      const chunks: EleringPricesByArea[] = [];
      const missedDays: UtcDay[] = [];

      for (const day of pastDays) {
        const cached = await readDayCache(pricesDir, day);
        if (cached !== null) {
          chunks.push(cached);
        } else {
          missedDays.push(day);
        }
      }

      for (const run of groupMissRuns(missedDays)) {
        const fetchedDays = await fetchAndCacheMissRun(inner, pricesDir, run, reportWriteError);
        chunks.push(...fetchedDays);
      }

      const firstLiveDay = liveDays[0];
      if (firstLiveDay !== undefined) {
        const liveStartMs = Math.max(startMs, firstLiveDay.startMs);
        chunks.push(await inner.getPrices(new Date(liveStartMs), end));
      }

      return mergeAndFilterPrices(chunks, startMs, endMs);
    },
  };
}
