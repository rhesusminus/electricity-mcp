import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DATAHUB_CSV_HEADER } from "../../src/consumption/datahub-csv.js";
import type { EleringSlot } from "../../src/elering/schemas.js";
import { compareContractsOutputSchema } from "../../src/tools/compare-contracts.js";
import { assertToolSuccess, connectInMemory, extractFirstText } from "../helpers/mcp.js";

const FIXTURES_DIR = resolve(import.meta.dirname, "../fixtures/datahub");
const FAKE_MPID = "643000000000000000";

describe("compare_contracts tool", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "electricity-mcp-compare-"));
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("ranks contracts cheapest first, computes differenceVsCurrentEur, and fetches one Helsinki month per call", async () => {
    // Spans end of Sep 2025 (hourly era) into start of Oct 2025 (15-min era)
    const csvPath = join(tempDir, "sep-oct.csv");
    await writeFile(
      csvPath,
      [
        DATAHUB_CSV_HEADER,
        // 2025-09-30 23:00-24:00 EEST (Sep 2025, hourly)
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2025-09-30T20:00:00Z;10,000000;OK`,
        // 2025-10-01 00:00-01:00 EEST (Oct 2025, still last hourly Elering slot)
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2025-09-30T21:00:00Z;10,000000;OK`,
        // 2025-10-01 01:00-01:15 EEST (Oct 2025, first 15-min Elering slot)
        `${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-09-30T22:00:00Z;5,000000;OK`,
      ].join("\n"),
      "utf8",
    );

    const allFiSlots: EleringSlot[] = [
      { timestamp: Date.parse("2025-09-30T20:00:00Z") / 1000, price: 40 },
      { timestamp: Date.parse("2025-09-30T21:00:00Z") / 1000, price: 60 },
      { timestamp: Date.parse("2025-09-30T22:00:00Z") / 1000, price: 80 },
    ];
    const getPrices = vi.fn(async (start: Date, end: Date): Promise<EleringSlot[]> => {
      const startMs = start.getTime();
      const endMs = end.getTime();
      return Promise.resolve(
        allFiSlots.filter((s) => s.timestamp * 1000 >= startMs && s.timestamp * 1000 <= endMs),
      );
    });

    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "compare_contracts",
        arguments: {
          files: [csvPath],
          contracts: [
            {
              type: "fixed",
              name: "Expensive fixed",
              priceCentsPerKwh: 12,
              monthlyFeeEur: 5,
              isCurrent: true,
            },
            {
              type: "spot",
              name: "Cheap spot",
              marginCentsPerKwh: 0.4,
              monthlyFeeEur: 4,
            },
            {
              type: "fixed",
              name: "Mid fixed",
              priceCentsPerKwh: 9,
              monthlyFeeEur: 3,
            },
          ],
        },
      });

      assertToolSuccess(result);
      // Must have fetched 2 Helsinki calendar months in chronological order: Sep 2025 then Oct 2025
      expect(getPrices).toHaveBeenCalledTimes(2);
      expect(getPrices).toHaveBeenNthCalledWith(
        1,
        new Date("2025-09-30T20:00:00.000Z"),
        new Date("2025-09-30T20:59:59.999Z"),
      );
      expect(getPrices).toHaveBeenNthCalledWith(
        2,
        new Date("2025-09-30T21:00:00.000Z"),
        new Date("2025-09-30T22:14:59.999Z"),
      );

      const parsed = compareContractsOutputSchema.parse(result.structuredContent);
      expect(parsed.totalKwh).toBe(25);
      expect(parsed.consumptionWeightedSpotCentsPerKwh).not.toBeNull();
      expect(parsed.warnings).toEqual([
        `Yearly equivalents scale a ${String(parsed.period.days)}-day period linearly to 365 days; seasonal use and prices make them a rough guide only.`,
      ]);
      expect(parsed.contracts.map((c) => c.name)).toEqual([
        "Cheap spot",
        "Mid fixed",
        "Expensive fixed",
      ]);
      expect(parsed.contracts[0]?.differenceVsCurrentEur).toBeLessThan(0);
      expect(parsed.contracts[2]?.isCurrent).toBe(true);
      expect(parsed.contracts[2]?.differenceVsCurrentEur).toBe(0);

      const text = extractFirstText(result.content);
      const currentLine = text.split("\n").find((line) => line.includes("[current]"));
      expect(currentLine).toBeDefined();
      expect(currentLine).not.toContain("vs current");
      expect(text).toContain("/yr equiv.");
      expect(text).toContain("Distribution network fees and electricity tax are excluded");
      expect(text).not.toContain(FAKE_MPID);
    } finally {
      await close();
    }
  });

  it("does no HTTP call when all contracts are fixed", async () => {
    const getPrices = vi.fn();
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "compare_contracts",
        arguments: {
          files: [resolve(FIXTURES_DIR, "pt15m-bom-crlf.csv")],
          contracts: [
            { type: "fixed", name: "Fixed A", priceCentsPerKwh: 8, monthlyFeeEur: 3 },
            { type: "fixed", name: "Fixed B", priceCentsPerKwh: 9, monthlyFeeEur: 0 },
          ],
        },
      });

      assertToolSuccess(result);
      expect(getPrices).not.toHaveBeenCalled();

      const parsed = compareContractsOutputSchema.parse(result.structuredContent);
      expect(parsed.consumptionWeightedSpotCentsPerKwh).toBeNull();
      expect(parsed.contracts).toHaveLength(2);
      expect(parsed.contracts[0]?.differenceVsCurrentEur).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("rejects multiple isCurrent contracts before touching files or Elering", async () => {
    const getPrices = vi.fn();
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "compare_contracts",
        arguments: {
          files: ["/nonexistent/should-not-be-read.csv"],
          contracts: [
            { type: "fixed", name: "A", priceCentsPerKwh: 8, monthlyFeeEur: 3, isCurrent: true },
            { type: "fixed", name: "B", priceCentsPerKwh: 9, monthlyFeeEur: 3, isCurrent: true },
          ],
        },
      });

      expect(result.isError).toBe(true);
      expect(extractFirstText(result.content)).toContain("At most one contract may set isCurrent");
      expect(getPrices).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("rejects a reversed explicit range before touching files or Elering", async () => {
    const getPrices = vi.fn();
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "compare_contracts",
        arguments: {
          files: ["/nonexistent/should-not-be-read.csv"],
          contracts: [{ type: "fixed", name: "A", priceCentsPerKwh: 8, monthlyFeeEur: 3 }],
          start: "2025-10-01T00:00:00+03:00",
          end: "2025-09-01T00:00:00+03:00",
        },
      });

      expect(result.isError).toBe(true);
      const text = extractFirstText(result.content);
      expect(text).toContain("must be earlier than end");
      expect(text).not.toContain("should-not-be-read");
      expect(getPrices).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("rejects an explicit range outside consumption coverage and reports available coverage", async () => {
    const getPrices = vi.fn();
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "compare_contracts",
        arguments: {
          files: [resolve(FIXTURES_DIR, "pt15m-bom-crlf.csv")],
          start: "2025-09-01T00:00:00+03:00",
          end: "2025-10-01T01:00:00Z",
          contracts: [{ type: "fixed", name: "Fixed", priceCentsPerKwh: 8, monthlyFeeEur: 3 }],
        },
      });

      expect(result.isError).toBe(true);
      const errorText = extractFirstText(result.content);
      expect(errorText).toContain("outside available consumption coverage");
      expect(errorText).toContain("2025-10-01T00:00:00.000Z");
      expect(errorText).toContain("2025-10-01T01:00:00.000Z");
      expect(errorText).not.toContain(FAKE_MPID);
      expect(getPrices).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("emits a warning when there is a consumption gap inside the range", async () => {
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices: vi.fn(),
    });
    try {
      // mixed-resolutions (21:00..23:00) + pt15m-bom-crlf (00:00..01:00) has a 1-hour gap 23:00..00:00
      const result = await client.callTool({
        name: "compare_contracts",
        arguments: {
          files: [
            resolve(FIXTURES_DIR, "mixed-resolutions.csv"),
            resolve(FIXTURES_DIR, "pt15m-bom-crlf.csv"),
          ],
          contracts: [{ type: "fixed", name: "Fixed", priceCentsPerKwh: 10, monthlyFeeEur: 0 }],
        },
      });

      assertToolSuccess(result);
      const parsed = compareContractsOutputSchema.parse(result.structuredContent);
      expect(parsed.warnings).toHaveLength(1);
      expect(parsed.warnings[0]).toContain("1 gap(s)");
      expect(parsed.warnings[0]).toContain(
        "priced as zero use (0 kWh). Monthly fees still count for the whole range, so effective c/kWh is overstated.",
      );
    } finally {
      await close();
    }
  });

  it("omits yearly-equivalent warning when period is at least 360 days", async () => {
    const fullYearFile = join(tempDir, "full-year.csv");
    await writeFile(
      fullYearFile,
      [
        DATAHUB_CSV_HEADER,
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2024-12-31T22:00:00Z;1,000000;OK`,
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2025-12-31T21:00:00Z;1,000000;OK`,
      ].join("\n"),
      "utf8",
    );

    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices: vi.fn(),
    });
    try {
      const result = await client.callTool({
        name: "compare_contracts",
        arguments: {
          files: [fullYearFile],
          contracts: [
            {
              type: "fixed",
              name: "Current fixed",
              priceCentsPerKwh: 8,
              monthlyFeeEur: 3,
              isCurrent: true,
            },
            { type: "fixed", name: "Alt fixed", priceCentsPerKwh: 9, monthlyFeeEur: 2 },
          ],
        },
      });

      assertToolSuccess(result);
      const parsed = compareContractsOutputSchema.parse(result.structuredContent);
      expect(parsed.period.days).toBeGreaterThanOrEqual(360);
      expect(parsed.warnings.some((w) => w.includes("Yearly equivalents"))).toBe(false);
    } finally {
      await close();
    }
  });

  it("explains coverage, 731-day limit, and start/end when default coverage exceeds 731 days", async () => {
    const multiYearFile = join(tempDir, "multi-year.csv");
    await writeFile(
      multiYearFile,
      [
        DATAHUB_CSV_HEADER,
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2023-01-01T00:00:00Z;1,000000;OK`,
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2026-01-01T00:00:00Z;1,000000;OK`,
      ].join("\n"),
      "utf8",
    );

    const getPrices = vi.fn();
    const { client, close } = await connectInMemory({
      getCurrentPrice: vi.fn(),
      getPrices,
    });
    try {
      const result = await client.callTool({
        name: "compare_contracts",
        arguments: {
          files: [multiYearFile],
          contracts: [{ type: "fixed", name: "Fixed", priceCentsPerKwh: 8, monthlyFeeEur: 3 }],
        },
      });

      expect(result.isError).toBe(true);
      const errorText = extractFirstText(result.content);
      expect(errorText).toContain("2023-01-01T00:00:00.000Z");
      expect(errorText).toContain("2026-01-01T01:00:00.000Z");
      expect(errorText).toContain("731 days");
      expect(errorText).toContain("start");
      expect(errorText).toContain("end");
      expect(errorText).not.toContain(FAKE_MPID);
      expect(getPrices).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("passes deps.now as quotedAt so January 2023 consumption re-bases from current VAT", async () => {
    const jan2023File = join(tempDir, "jan-2023.csv");
    await writeFile(
      jan2023File,
      [
        DATAHUB_CSV_HEADER,
        `${FAKE_MPID};8716867000030;PT1H;kWh;BN01;2023-01-15T10:00:00Z;100,000000;OK`,
      ].join("\n"),
      "utf8",
    );

    const { client: client2025, close: close2025 } = await connectInMemory(
      { getCurrentPrice: vi.fn(), getPrices: vi.fn() },
      () => new Date("2025-11-01T00:00:00Z"),
    );
    const { client: client2023, close: close2023 } = await connectInMemory(
      { getCurrentPrice: vi.fn(), getPrices: vi.fn() },
      () => new Date("2023-01-20T00:00:00Z"),
    );
    try {
      const args = {
        files: [jan2023File],
        contracts: [{ type: "fixed", name: "Fixed 10c", priceCentsPerKwh: 10, monthlyFeeEur: 0 }],
      };

      const res2025 = await client2025.callTool({ name: "compare_contracts", arguments: args });
      assertToolSuccess(res2025);
      const parsed2025 = compareContractsOutputSchema.parse(res2025.structuredContent);
      // 100 kWh * (10 / 1.255 * 1.10) c/kWh = 876.494... c = 8.76 EUR, effective 8.765 c/kWh
      expect(parsed2025.contracts[0]).toMatchObject({
        energyEur: 8.76,
        totalEur: 8.76,
        effectiveCentsPerKwh: 8.765,
      });

      const res2023 = await client2023.callTool({ name: "compare_contracts", arguments: args });
      assertToolSuccess(res2023);
      const parsed2023 = compareContractsOutputSchema.parse(res2023.structuredContent);
      // Quoted at 10% VAT for 10% delivery -> 10.00 EUR, effective 10 c/kWh
      expect(parsed2023.contracts[0]).toMatchObject({
        energyEur: 10,
        totalEur: 10,
        effectiveCentsPerKwh: 10,
      });
    } finally {
      await close2025();
      await close2023();
    }
  });
});
