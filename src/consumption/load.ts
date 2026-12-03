import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import { z } from "zod";
import {
  parseDatahubCsv,
  type ConsumptionRow,
  type ParsedDatahubCsv,
  type Resolution,
} from "./datahub-csv.js";
import { ConsumptionError } from "./errors.js";

export const MIN_CONSUMPTION_FILES = 1;
export const MAX_CONSUMPTION_FILES = 50;
export const MAX_CONSUMPTION_FILE_BYTES = 50 * 1024 * 1024;

export const consumptionFilesInputSchema = z
  .array(z.string().min(1))
  .min(MIN_CONSUMPTION_FILES)
  .max(MAX_CONSUMPTION_FILES)
  .describe(
    "1 to 50 absolute paths to Fingrid Datahub consumption CSV files (.csv, max 50 MB each) from the same metering point.",
  );

export interface ConsumptionGap {
  startMs: number;
  endMs: number;
  durationMinutes: number;
}

export interface LoadedConsumption {
  fileCount: number;
  rows: readonly ConsumptionRow[];
  coverageStartMs: number;
  coverageEndMs: number;
  resolutions: readonly Resolution[];
  totalKwh: number;
  gaps: readonly ConsumptionGap[];
  nonOkQualityCounts: Readonly<Record<string, number>>;
}

async function validateFilePath(filePath: string): Promise<void> {
  if (!isAbsolute(filePath)) {
    throw new ConsumptionError(
      `Invalid consumption file path "${filePath}": path must be absolute.`,
    );
  }
  if (extname(filePath).toLowerCase() !== ".csv") {
    throw new ConsumptionError(
      `Invalid consumption file path "${filePath}": file must end in .csv.`,
    );
  }

  let fileStats;
  try {
    fileStats = await stat(filePath);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ConsumptionError(`Cannot access consumption file "${filePath}": ${detail}`, {
      cause: error,
    });
  }

  if (!fileStats.isFile()) {
    throw new ConsumptionError(
      `Invalid consumption file path "${filePath}": path must be a regular file.`,
    );
  }
  if (fileStats.size > MAX_CONSUMPTION_FILE_BYTES) {
    throw new ConsumptionError(
      `Consumption file "${filePath}" exceeds the ${String(MAX_CONSUMPTION_FILE_BYTES / (1024 * 1024))} MB size limit (${String(fileStats.size)} bytes).`,
    );
  }
}

function mergeAndDeduplicateRows(allRows: readonly ConsumptionRow[]): ConsumptionRow[] {
  const sorted = [...allRows].sort((a, b) => a.startMs - b.startMs || a.durationMs - b.durationMs);
  const merged: ConsumptionRow[] = [];

  for (const row of sorted) {
    const previous = merged[merged.length - 1];
    if (previous === undefined) {
      merged.push(row);
      continue;
    }

    if (row.startMs === previous.startMs) {
      if (row.durationMs !== previous.durationMs) {
        throw new ConsumptionError(
          `Conflicting resolutions for interval starting at ${new Date(row.startMs).toISOString()}.`,
        );
      }
      if (row.kwh !== previous.kwh) {
        if (previous.quality !== "OK" && row.quality === "OK") {
          merged[merged.length - 1] = row;
          continue;
        }
        if (previous.quality === "OK" && row.quality !== "OK") {
          continue;
        }
        throw new ConsumptionError(
          `Conflicting duplicate interval starting at ${new Date(row.startMs).toISOString()}: values ${String(previous.kwh)} kWh and ${String(row.kwh)} kWh differ.`,
        );
      }
      if (previous.quality !== "OK" && row.quality === "OK") {
        merged[merged.length - 1] = row;
      }
      continue;
    }

    if (row.startMs < previous.endMs) {
      throw new ConsumptionError(
        `Overlapping consumption intervals at ${new Date(row.startMs).toISOString()}.`,
      );
    }

    merged.push(row);
  }

  return merged;
}

/**
 * Find missing consumption ranges inside the half-open interval `[rangeStartMs, rangeEndMs)`.
 * Consecutive missing intervals are merged into single gap ranges.
 */
export function findConsumptionGaps(
  rows: readonly ConsumptionRow[],
  rangeStartMs: number,
  rangeEndMs: number,
): ConsumptionGap[] {
  if (rangeStartMs >= rangeEndMs) {
    return [];
  }

  const gaps: ConsumptionGap[] = [];
  let cursor = rangeStartMs;

  for (const row of rows) {
    if (row.endMs <= rangeStartMs) {
      continue;
    }
    if (row.startMs >= rangeEndMs) {
      break;
    }
    const clippedStart = Math.max(row.startMs, rangeStartMs);
    const clippedEnd = Math.min(row.endMs, rangeEndMs);
    if (clippedStart > cursor) {
      gaps.push({
        startMs: cursor,
        endMs: clippedStart,
        durationMinutes: Math.round((clippedStart - cursor) / 60_000),
      });
    }
    if (clippedEnd > cursor) {
      cursor = clippedEnd;
    }
  }

  if (cursor < rangeEndMs) {
    gaps.push({
      startMs: cursor,
      endMs: rangeEndMs,
      durationMinutes: Math.round((rangeEndMs - cursor) / 60_000),
    });
  }

  return gaps;
}

function summarizeRows(rows: readonly ConsumptionRow[]): {
  resolutions: Resolution[];
  totalKwh: number;
  nonOkQualityCounts: Record<string, number>;
} {
  const resolutionSet = new Set<Resolution>();
  const nonOkQualityCounts: Record<string, number> = {};
  let totalKwh = 0;

  for (const row of rows) {
    resolutionSet.add(row.resolution);
    totalKwh += row.kwh;
    if (row.quality !== "OK") {
      nonOkQualityCounts[row.quality] = (nonOkQualityCounts[row.quality] ?? 0) + 1;
    }
  }

  return {
    resolutions: [...resolutionSet].sort(),
    totalKwh,
    nonOkQualityCounts,
  };
}

function combineParsedFiles(parsedFiles: readonly ParsedDatahubCsv[]): ConsumptionRow[] {
  let expectedMeteringPointId: string | undefined;
  const allRows: ConsumptionRow[] = [];

  for (const parsed of parsedFiles) {
    if (expectedMeteringPointId === undefined) {
      expectedMeteringPointId = parsed.meteringPointId;
    } else if (parsed.meteringPointId !== expectedMeteringPointId) {
      throw new ConsumptionError(
        "Consumption files belong to different metering points; all files must be from the same metering point.",
      );
    }
    for (const row of parsed.rows) {
      allRows.push(row);
    }
  }

  return mergeAndDeduplicateRows(allRows);
}

async function readAndParseFile(filePath: string): Promise<ParsedDatahubCsv> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ConsumptionError(`Failed to read consumption file "${filePath}": ${detail}`, {
      cause: error,
    });
  }
  try {
    return parseDatahubCsv(text);
  } catch (error: unknown) {
    if (error instanceof ConsumptionError) {
      throw new ConsumptionError(`Error in "${filePath}": ${error.message}`, { cause: error });
    }
    throw error;
  }
}

export async function loadConsumptionFiles(files: readonly string[]): Promise<LoadedConsumption> {
  if (files.length < MIN_CONSUMPTION_FILES || files.length > MAX_CONSUMPTION_FILES) {
    throw new ConsumptionError(
      `Expected between ${String(MIN_CONSUMPTION_FILES)} and ${String(MAX_CONSUMPTION_FILES)} CSV files, got ${String(files.length)}.`,
    );
  }

  for (const filePath of files) {
    await validateFilePath(filePath);
  }

  const parsedFiles: ParsedDatahubCsv[] = [];
  for (const filePath of files) {
    parsedFiles.push(await readAndParseFile(filePath));
  }

  const rows = combineParsedFiles(parsedFiles);
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (first === undefined || last === undefined) {
    throw new ConsumptionError("No consumption rows found across provided files.");
  }

  const coverageStartMs = first.startMs;
  const coverageEndMs = last.endMs;
  const { resolutions, totalKwh, nonOkQualityCounts } = summarizeRows(rows);
  const gaps = findConsumptionGaps(rows, coverageStartMs, coverageEndMs);

  return {
    fileCount: files.length,
    rows,
    coverageStartMs,
    coverageEndMs,
    resolutions,
    totalKwh,
    gaps,
    nonOkQualityCounts,
  };
}
