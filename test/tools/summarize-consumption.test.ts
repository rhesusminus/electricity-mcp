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
        { month: "2025-11", kWh: 0.75, complete: false, gapCount: 1 },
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
});
