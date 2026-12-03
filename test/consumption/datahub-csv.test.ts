import { describe, expect, it } from "vitest";
import { DATAHUB_CSV_HEADER, parseDatahubCsv } from "../../src/consumption/datahub-csv.js";
import { ConsumptionError } from "../../src/consumption/errors.js";
import { readFixture } from "../helpers/fixtures.js";

const FAKE_MPID = "643000000000000000";

describe("parseDatahubCsv", () => {
  it("parses UTF-8 BOM, CRLF line endings, PT15M rows, and decimal comma", () => {
    const csv = `\uFEFF${DATAHUB_CSV_HEADER}\r\n${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2026-06-30T21:00:00Z;0,177000;OK\r\n${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2026-06-30T21:15:00Z;0,209000;OK\r\n`;
    const parsed = parseDatahubCsv(csv);

    expect(parsed.meteringPointId).toBe(FAKE_MPID);
    expect(parsed.rows).toEqual([
      {
        startMs: Date.parse("2026-06-30T21:00:00Z"),
        endMs: Date.parse("2026-06-30T21:15:00Z"),
        durationMs: 15 * 60 * 1000,
        resolution: "PT15M",
        kwh: 0.177,
        quality: "OK",
      },
      {
        startMs: Date.parse("2026-06-30T21:15:00Z"),
        endMs: Date.parse("2026-06-30T21:30:00Z"),
        durationMs: 15 * 60 * 1000,
        resolution: "PT15M",
        kwh: 0.209,
        quality: "OK",
      },
    ]);
  });

  it("parses PT1H rows with decimal point and preserves non-OK quality codes", () => {
    const parsed = parseDatahubCsv(readFixture("datahub/pt1h-point-quality.csv"));

    expect(parsed.meteringPointId).toBe(FAKE_MPID);
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.rows[0]).toMatchObject({
      resolution: "PT1H",
      durationMs: 60 * 60 * 1000,
      kwh: 1.25,
      quality: "OK",
    });
    expect(parsed.rows[1]).toMatchObject({ kwh: 0.75, quality: "ARV" });
    expect(parsed.rows[2]).toMatchObject({ kwh: 0.5, quality: "PUUTT" });
  });

  it("parses mixed PT1H and PT15M resolutions in one file", () => {
    const parsed = parseDatahubCsv(readFixture("datahub/mixed-resolutions.csv"));
    expect(parsed.rows).toHaveLength(5);
    expect(parsed.rows[0]?.resolution).toBe("PT1H");
    expect(parsed.rows[1]?.resolution).toBe("PT15M");
  });

  it("rejects wrong headers with a Finnish language export hint", () => {
    const wrongHeader = readFixture("datahub/wrong-header.csv");
    expect(() => parseDatahubCsv(wrongHeader)).toThrow(ConsumptionError);
    expect(() => parseDatahubCsv(wrongHeader)).toThrow("Unexpected Datahub CSV header");
    expect(() => parseDatahubCsv(wrongHeader)).toThrow(
      "Export the CSV from OmaDatahub with the Finnish language setting.",
    );
  });

  it("rejects negative kWh quantities as production or export data", () => {
    const negComma = `${DATAHUB_CSV_HEADER}\n${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:00:00Z;-0,5;OK\n`;
    expect(() => parseDatahubCsv(negComma)).toThrow(
      'Negative quantity "-0,5" on line 2: only consumption exports are supported (this looks like production or export data).',
    );

    const negDot = `${DATAHUB_CSV_HEADER}\n${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:00:00Z;-1.25;OK\n`;
    expect(() => parseDatahubCsv(negDot)).toThrow(
      'Negative quantity "-1.25" on line 2: only consumption exports are supported (this looks like production or export data).',
    );

    const negZero = `${DATAHUB_CSV_HEADER}\n${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:00:00Z;-0,000000;OK\n`;
    expect(parseDatahubCsv(negZero).rows[0]?.kwh).toBe(0);
    expect(Object.is(parseDatahubCsv(negZero).rows[0]?.kwh, -0)).toBe(false);
  });

  it("rejects empty files and header-only files", () => {
    expect(() => parseDatahubCsv("")).toThrow(ConsumptionError);
    expect(() => parseDatahubCsv(`${DATAHUB_CSV_HEADER}\n`)).toThrow(ConsumptionError);
  });

  it("rejects invalid resolution, unit, quantity, timestamp, and mismatched metering point without leaking ID", () => {
    const badResolution = `${DATAHUB_CSV_HEADER}\n${FAKE_MPID};8716867000030;PT30M;kWh;BN01;2025-10-01T00:00:00Z;0,1;OK\n`;
    expect(() => parseDatahubCsv(badResolution)).toThrow(
      'Unsupported resolution "PT30M" on line 2: expected PT15M or PT1H.',
    );

    const badUnit = `${DATAHUB_CSV_HEADER}\n${FAKE_MPID};8716867000030;PT15M;MWh;BN01;2025-10-01T00:00:00Z;0,1;OK\n`;
    expect(() => parseDatahubCsv(badUnit)).toThrow("Unsupported unit");

    const badQty = `${DATAHUB_CSV_HEADER}\n${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:00:00Z;1,2,3;OK\n`;
    expect(() => parseDatahubCsv(badQty)).toThrow("Invalid consumption quantity");

    const badTs = `${DATAHUB_CSV_HEADER}\n${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01 00:00:00;0,1;OK\n`;
    expect(() => parseDatahubCsv(badTs)).toThrow("Invalid timestamp");

    const otherId = "643000000000000099";
    const mixedMpid = [
      DATAHUB_CSV_HEADER,
      `${FAKE_MPID};8716867000030;PT15M;kWh;BN01;2025-10-01T00:00:00Z;0,1;OK`,
      `${otherId};8716867000030;PT15M;kWh;BN01;2025-10-01T00:15:00Z;0,2;OK`,
    ].join("\n");
    try {
      parseDatahubCsv(mixedMpid);
      expect.unreachable("Expected parseDatahubCsv to throw");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ConsumptionError);
      const message = error instanceof Error ? error.message : "";
      expect(message).toContain("multiple metering points");
      expect(message).not.toContain(FAKE_MPID);
      expect(message).not.toContain(otherId);
    }
  });
});
