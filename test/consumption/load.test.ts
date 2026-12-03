import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATAHUB_CSV_HEADER } from "../../src/consumption/datahub-csv.js";
import { ConsumptionError } from "../../src/consumption/errors.js";
import {
  MAX_CONSUMPTION_FILE_BYTES,
  findConsumptionGaps,
  loadConsumptionFiles,
} from "../../src/consumption/load.js";

const FIXTURES_DIR = resolve(import.meta.dirname, "../fixtures/datahub");
const FAKE_MPID = "643000000000000000";

describe("loadConsumptionFiles", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "electricity-mcp-load-"));
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("merges and sorts multiple files, deduplicates exact duplicates, and tracks gaps and quality", async () => {
    const fileA = join(tempDir, "part-a.csv");
    const fileB = join(tempDir, "part-b.csv");
    await writeFile(
      fileA,
      [
        `\uFEFF${DATAHUB_CSV_HEADER}`,
        `${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:00:00Z;0,200000;OK`,
        `${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:15:00Z;0,300000;ARV`,
      ].join("\r\n"),
      "utf8",
    );
    await writeFile(
      fileB,
      [
        DATAHUB_CSV_HEADER,
        // Exact duplicate of 00:15 with updated OK quality, plus a 30-min gap before 01:00
        `${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:15:00Z;0.300000;OK`,
        `${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T01:00:00Z;0.500000;PUUTT`,
      ].join("\n"),
      "utf8",
    );

    const loaded = await loadConsumptionFiles([fileB, fileA]);

    expect(loaded.fileCount).toBe(2);
    expect(loaded.rows).toHaveLength(3);
    expect(loaded.coverageStartMs).toBe(Date.parse("2025-10-01T00:00:00Z"));
    expect(loaded.coverageEndMs).toBe(Date.parse("2025-10-01T01:15:00Z"));
    expect(loaded.resolutions).toEqual(["PT15M"]);
    expect(loaded.totalKwh).toBeCloseTo(1.0, 9);
    expect(loaded.gaps).toEqual([
      {
        startMs: Date.parse("2025-10-01T00:30:00Z"),
        endMs: Date.parse("2025-10-01T01:00:00Z"),
        durationMinutes: 30,
      },
    ]);
    expect(loaded.nonOkQualityCounts).toEqual({ PUUTT: 1 });
  });

  it("supports mixed PT1H and PT15M across files without gaps", async () => {
    const loaded = await loadConsumptionFiles([
      resolve(FIXTURES_DIR, "mixed-resolutions.csv"),
      resolve(FIXTURES_DIR, "pt15m-bom-crlf.csv"),
    ]);

    expect(loaded.resolutions).toEqual(["PT15M", "PT1H"]);
    expect(loaded.rows).toHaveLength(9);
    expect(loaded.gaps).toEqual([
      {
        startMs: Date.parse("2025-09-30T23:00:00Z"),
        endMs: Date.parse("2025-10-01T00:00:00Z"),
        durationMinutes: 60,
      },
    ]);
  });

  it("rejects conflicting duplicate intervals with different kWh unless exactly one is OK", async () => {
    const okA = join(tempDir, "dup-ok-a.csv");
    const okB = join(tempDir, "dup-ok-b.csv");
    const arvA = join(tempDir, "dup-arv-a.csv");
    const arvB = join(tempDir, "dup-arv-b.csv");
    await writeFile(
      okA,
      `${DATAHUB_CSV_HEADER}\n${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:00:00Z;0,200000;OK\n`,
    );
    await writeFile(
      okB,
      `${DATAHUB_CSV_HEADER}\n${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:00:00Z;0,250000;OK\n`,
    );
    await writeFile(
      arvA,
      `${DATAHUB_CSV_HEADER}\n${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:00:00Z;0,500000;ARV\n`,
    );
    await writeFile(
      arvB,
      `${DATAHUB_CSV_HEADER}\n${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:00:00Z;0,550000;ARV\n`,
    );

    // Two differing OK rows -> conflict
    await expect(loadConsumptionFiles([okA, okB])).rejects.toThrow(ConsumptionError);
    await expect(loadConsumptionFiles([okA, okB])).rejects.toThrow(
      "Conflicting duplicate interval starting at 2025-10-01T00:00:00.000Z",
    );

    // Two differing non-OK rows -> conflict
    await expect(loadConsumptionFiles([arvA, arvB])).rejects.toThrow(
      "Conflicting duplicate interval starting at 2025-10-01T00:00:00.000Z",
    );

    // One ARV and one OK -> keeps OK in either file order
    const arvThenOk = await loadConsumptionFiles([arvA, okA]);
    expect(arvThenOk.totalKwh).toBe(0.2);
    expect(arvThenOk.nonOkQualityCounts).toEqual({});

    const okThenArv = await loadConsumptionFiles([okA, arvA]);
    expect(okThenArv.totalKwh).toBe(0.2);
    expect(okThenArv.nonOkQualityCounts).toEqual({});
  });

  it("rejects mismatched metering point IDs across files without leaking either ID", async () => {
    const fileA = resolve(FIXTURES_DIR, "pt15m-bom-crlf.csv");
    const fileB = resolve(FIXTURES_DIR, "other-metering-point.csv");

    try {
      await loadConsumptionFiles([fileA, fileB]);
      expect.unreachable("Expected loadConsumptionFiles to throw");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ConsumptionError);
      const message = error instanceof Error ? error.message : "";
      expect(message).toContain("different metering points");
      expect(message).not.toContain("643000000000000000");
      expect(message).not.toContain("643000000000000001");
    }
  });

  it("validates path constraints before reading: relative path, wrong extension, directory, too large", async () => {
    await expect(loadConsumptionFiles([])).rejects.toThrow(ConsumptionError);
    await expect(loadConsumptionFiles(["relative/path.csv"])).rejects.toThrow(
      "path must be absolute",
    );

    const txtPath = join(tempDir, "not-csv.txt");
    await writeFile(txtPath, "hello");
    await expect(loadConsumptionFiles([txtPath])).rejects.toThrow("must end in .csv");

    const dirCsvPath = join(tempDir, "folder.csv");
    await writeFile(join(tempDir, "placeholder"), "x");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(dirCsvPath, { recursive: true });
    await expect(loadConsumptionFiles([dirCsvPath])).rejects.toThrow("must be a regular file");

    const hugeCsvPath = join(tempDir, "huge.csv");
    const handle = await open(hugeCsvPath, "w");
    try {
      await handle.truncate(MAX_CONSUMPTION_FILE_BYTES + 1);
    } finally {
      await handle.close();
    }
    await expect(loadConsumptionFiles([hugeCsvPath])).rejects.toThrow("50 MB size limit");
  });

  it("merges consecutive missing intervals in findConsumptionGaps", () => {
    const t0 = Date.parse("2025-10-01T00:00:00Z");
    const rows = [
      {
        startMs: t0 + 15 * 60_000,
        endMs: t0 + 30 * 60_000,
        durationMs: 15 * 60_000,
        resolution: "PT15M" as const,
        kwh: 0.1,
        quality: "OK",
      },
      {
        startMs: t0 + 75 * 60_000,
        endMs: t0 + 90 * 60_000,
        durationMs: 15 * 60_000,
        resolution: "PT15M" as const,
        kwh: 0.2,
        quality: "OK",
      },
    ];
    const gaps = findConsumptionGaps(rows, t0, t0 + 120 * 60_000);
    expect(gaps).toEqual([
      { startMs: t0, endMs: t0 + 15 * 60_000, durationMinutes: 15 },
      { startMs: t0 + 30 * 60_000, endMs: t0 + 75 * 60_000, durationMinutes: 45 },
      { startMs: t0 + 90 * 60_000, endMs: t0 + 120 * 60_000, durationMinutes: 30 },
    ]);
  });
});
