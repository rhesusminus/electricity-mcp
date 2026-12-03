import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DATAHUB_CSV_HEADER } from "../../src/consumption/datahub-csv.js";
import { getLocalMonthStart } from "../../src/prices/range.js";
import {
  MAX_REPORTED_GAPS,
  summarizeConsumptionOutputSchema,
} from "../../src/tools/summarize-consumption.js";
import { assertToolSuccess, connectInMemory, extractFirstText } from "../helpers/mcp.js";

const FIXTURES_DIR = resolve(import.meta.dirname, "../fixtures/datahub");
const FAKE_MPID = "643000000000000000";

function buildHourlyMonthCsv(year: number, month: number, kwhPerHour: number): string {
  const start = getLocalMonthStart(year, month, "Europe/Helsinki").getTime();
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const end = getLocalMonthStart(nextYear, nextMonth, "Europe/Helsinki").getTime();
  const lines = [DATAHUB_CSV_HEADER];
  for (let ts = start; ts < end; ts += 3_600_000) {
    lines.push(
      `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;${new Date(ts).toISOString()};${kwhPerHour.toFixed(6).replace(".", ",")};OK`,
    );
  }
  return `${lines.join("\n")}\n`;
}

describe("summarize_consumption tool", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "electricity-mcp-summary-"));
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("reports complete and incomplete months, gaps, non-OK quality, and makes no HTTP calls", async () => {
    const sepFile = join(tempDir, "2025-09.csv");
    const novPartialFile = join(tempDir, "2025-11-partial.csv");
    await writeFile(sepFile, buildHourlyMonthCsv(2025, 9, 0.5), "utf8");
    await writeFile(
      novPartialFile,
      [
        DATAHUB_CSV_HEADER,
        `${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-31T22:00:00Z;0,250000;OK`,
        `${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-31T22:15:00Z;0,500000;ARV`,
      ].join("\n"),
      "utf8",
    );

    const getPrices = vi.fn();
    const getCurrentPrice = vi.fn();
    const { client, close } = await connectInMemory({ getCurrentPrice, getPrices });
    try {
      const result = await client.callTool({
        name: "summarize_consumption",
        arguments: { files: [sepFile, novPartialFile] },
      });

      assertToolSuccess(result);
      expect(getPrices).not.toHaveBeenCalled();
      expect(getCurrentPrice).not.toHaveBeenCalled();

      const parsed = summarizeConsumptionOutputSchema.parse(result.structuredContent);
      expect(parsed.timeZone).toBe("Europe/Helsinki");
      expect(parsed.fileCount).toBe(2);
      expect(parsed.resolutions).toEqual(["PT15M", "PT1H"]);
      expect(parsed.totalKwh).toBe(360.75);
      expect(parsed.months).toEqual([
        { month: "2025-09", kWh: 360, complete: true, gapCount: 0 },
        { month: "2025-10", kWh: 0, complete: false, gapCount: 1 },
        {
          month: "2025-11",
          kWh: 0.75,
          complete: false,
          gapCount: 0,
          coveredTo: "2025-11-01 00:30",
        },
      ]);
      expect(parsed.gaps.totalCount).toBe(1);
      expect(parsed.gaps.truncated).toBe(false);
      expect(parsed.nonOkQuality).toEqual({
        totalCount: 1,
        countsByValue: { ARV: 1 },
      });

      const text = extractFirstText(result.content);
      expect(text).toContain("Complete months (1): 2025-09");
      expect(text).toContain("Incomplete months (2): 2025-10");
      expect(text).toContain("data ends 2025-11-01 00:30");
      expect(text).toContain("ARV=1");
      expect(text).not.toContain(FAKE_MPID);
    } finally {
      await close();
    }
  });

  it("caps reported gap ranges at 20 while preserving totalCount", async () => {
    const manyGapsFile = join(tempDir, "many-gaps.csv");
    const lines = [DATAHUB_CSV_HEADER];
    const baseMs = Date.parse("2025-10-01T00:00:00Z");
    // 26 rows spaced 30 minutes apart -> 25 gaps of 15 minutes each
    for (let i = 0; i < 26; i += 1) {
      const ts = new Date(baseMs + i * 30 * 60_000).toISOString();
      lines.push(`${FAKE_MPID};8716867000030;PT15M;kWh;BN01;${ts};0,100000;OK`);
    }
    await writeFile(manyGapsFile, `${lines.join("\n")}\n`, "utf8");

    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices: vi.fn(),
    });
    try {
      const result = await client.callTool({
        name: "summarize_consumption",
        arguments: { files: [manyGapsFile] },
      });

      assertToolSuccess(result);
      const parsed = summarizeConsumptionOutputSchema.parse(result.structuredContent);
      expect(parsed.gaps.totalCount).toBe(25);
      expect(parsed.gaps.truncated).toBe(true);
      expect(parsed.gaps.ranges).toHaveLength(MAX_REPORTED_GAPS);
    } finally {
      await close();
    }
  });

  it("returns isError for invalid files without leaking metering point IDs", async () => {
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices: vi.fn(),
    });
    try {
      const mismatch = await client.callTool({
        name: "summarize_consumption",
        arguments: {
          files: [
            resolve(FIXTURES_DIR, "pt15m-bom-crlf.csv"),
            resolve(FIXTURES_DIR, "other-metering-point.csv"),
          ],
        },
      });
      expect(mismatch.isError).toBe(true);
      const errorText = extractFirstText(mismatch.content);
      expect(errorText).toContain("different metering points");
      expect(errorText).not.toContain("643000000000000000");
      expect(errorText).not.toContain("643000000000000001");
    } finally {
      await close();
    }
  });

  it("distinguishes coverage-boundary cuts from real gaps in partly covered months", async () => {
    // 1. Month cut by coverage end with no real gaps: 2026-11-01 00:00 to 2026-11-01 02:00 EET
    const cutEndFile = join(tempDir, "cut-end.csv");
    await writeFile(
      cutEndFile,
      [
        DATAHUB_CSV_HEADER,
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2026-10-31T22:00:00Z;1,000000;OK`,
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2026-10-31T23:00:00Z;1,500000;OK`,
      ].join("\n"),
      "utf8",
    );

    // 2. Month cut by coverage start with no real gaps: 2025-09-30 22:00 to 2025-10-01 00:00 EEST
    const cutStartFile = join(tempDir, "cut-start.csv");
    await writeFile(
      cutStartFile,
      [
        DATAHUB_CSV_HEADER,
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2025-09-30T19:00:00Z;1,000000;OK`,
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2025-09-30T20:00:00Z;1,000000;OK`,
      ].join("\n"),
      "utf8",
    );

    // 3. Month cut by coverage end AND containing a 1-hour real gap inside coverage:
    //    2026-11-01 00:00..01:00, missing 01:00..02:00, 02:00..03:00 EET
    const cutAndGapFile = join(tempDir, "cut-and-gap.csv");
    await writeFile(
      cutAndGapFile,
      [
        DATAHUB_CSV_HEADER,
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2026-10-31T22:00:00Z;1,000000;OK`,
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2026-11-01T00:00:00Z;2,000000;OK`,
      ].join("\n"),
      "utf8",
    );

    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices: vi.fn(),
    });
    try {
      const endRes = await client.callTool({
        name: "summarize_consumption",
        arguments: { files: [cutEndFile] },
      });
      assertToolSuccess(endRes);
      const endParsed = summarizeConsumptionOutputSchema.parse(endRes.structuredContent);
      expect(endParsed.gaps.totalCount).toBe(0);
      expect(endParsed.months).toEqual([
        {
          month: "2026-11",
          kWh: 2.5,
          complete: false,
          gapCount: 0,
          coveredTo: "2026-11-01 02:00",
        },
      ]);
      const endText = extractFirstText(endRes.content);
      expect(endText).toContain("incomplete (data ends 2026-11-01 02:00)");
      expect(endText).toContain("Gaps inside coverage: none.");
      expect(endText).not.toContain("gap(s)");

      const startRes = await client.callTool({
        name: "summarize_consumption",
        arguments: { files: [cutStartFile] },
      });
      assertToolSuccess(startRes);
      const startParsed = summarizeConsumptionOutputSchema.parse(startRes.structuredContent);
      expect(startParsed.gaps.totalCount).toBe(0);
      expect(startParsed.months).toEqual([
        {
          month: "2025-09",
          kWh: 2,
          complete: false,
          gapCount: 0,
          coveredFrom: "2025-09-30 22:00",
        },
      ]);
      const startText = extractFirstText(startRes.content);
      expect(startText).toContain("incomplete (data starts 2025-09-30 22:00)");
      expect(startText).toContain("Gaps inside coverage: none.");
      expect(startText).not.toContain("gap(s)");

      const bothRes = await client.callTool({
        name: "summarize_consumption",
        arguments: { files: [cutAndGapFile] },
      });
      assertToolSuccess(bothRes);
      const bothParsed = summarizeConsumptionOutputSchema.parse(bothRes.structuredContent);
      expect(bothParsed.gaps.totalCount).toBe(1);
      expect(bothParsed.months).toEqual([
        {
          month: "2026-11",
          kWh: 3,
          complete: false,
          gapCount: 1,
          coveredTo: "2026-11-01 03:00",
        },
      ]);
      const bothText = extractFirstText(bothRes.content);
      expect(bothText).toContain("incomplete (1 gap(s), data ends 2026-11-01 03:00)");
    } finally {
      await close();
    }
  });

  it("prefers finalized OK reading over earlier ARV estimate when overlapping exports differ in kWh", async () => {
    const estimateFile = join(tempDir, "overlap-estimate.csv");
    const finalizedFile = join(tempDir, "overlap-finalized.csv");
    await writeFile(
      estimateFile,
      [
        DATAHUB_CSV_HEADER,
        `${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:00:00Z;0,500000;ARV`,
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      finalizedFile,
      [
        DATAHUB_CSV_HEADER,
        `${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:00:00Z;0,600000;OK`,
      ].join("\n"),
      "utf8",
    );

    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices: vi.fn(),
    });
    try {
      const result = await client.callTool({
        name: "summarize_consumption",
        arguments: { files: [estimateFile, finalizedFile] },
      });

      assertToolSuccess(result);
      const parsed = summarizeConsumptionOutputSchema.parse(result.structuredContent);
      expect(parsed.totalKwh).toBe(0.6);
      expect(parsed.nonOkQuality).toEqual({ totalCount: 0, countsByValue: {} });
    } finally {
      await close();
    }
  });
});
