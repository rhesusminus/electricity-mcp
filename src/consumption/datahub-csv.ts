import { SLOT_DURATION_MS } from "../elering/slots.js";
import { parseIsoDateTime, RangeValidationError } from "../prices/range.js";
import { ConsumptionError } from "./errors.js";

export const DATAHUB_CSV_HEADER =
  "Mittauspisteen tunnus;Tuotteen tyyppi;Resoluutio;Yksikkötyyppi;Lukeman tyyppi;Alkuaika;Määrä;Laatu";

const EXPECTED_COLUMNS = DATAHUB_CSV_HEADER.split(";");
const DECIMAL_NUMBER_PATTERN = /^\d+(?:[.,]\d+)?$/;

export const RESOLUTIONS = ["PT15M", "PT1H"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

export const RESOLUTION_DURATION_MS: Readonly<Record<Resolution, number>> = {
  PT15M: SLOT_DURATION_MS,
  PT1H: 60 * 60 * 1000,
};

export interface ConsumptionRow {
  startMs: number;
  endMs: number;
  durationMs: number;
  resolution: Resolution;
  kwh: number;
  quality: string;
}

export interface ParsedDatahubCsv {
  meteringPointId: string;
  rows: ConsumptionRow[];
}

function isResolution(value: string): value is Resolution {
  // Widen the readonly tuple so includes() accepts an arbitrary string.
  return (RESOLUTIONS as readonly string[]).includes(value);
}

function stripBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function parseKwh(raw: string, lineNumber: number): number {
  const trimmed = raw.trim();
  if (trimmed.startsWith("-") && DECIMAL_NUMBER_PATTERN.test(trimmed.slice(1))) {
    const parsed = Number(trimmed.replace(",", "."));
    if (parsed < 0) {
      throw new ConsumptionError(
        `Negative quantity "${trimmed}" on line ${String(lineNumber)}: only consumption exports are supported (this looks like production or export data).`,
      );
    }
    return 0;
  }
  if (!DECIMAL_NUMBER_PATTERN.test(trimmed)) {
    throw new ConsumptionError(
      `Invalid consumption quantity "${trimmed}" on line ${String(lineNumber)}: expected a decimal number using "." or ",".`,
    );
  }
  const parsed = Number(trimmed.replace(",", "."));
  if (!Number.isFinite(parsed)) {
    throw new ConsumptionError(
      `Invalid consumption quantity "${trimmed}" on line ${String(lineNumber)}: value is not finite.`,
    );
  }
  return parsed;
}

function parseRowTimestampMs(raw: string, lineNumber: number): number {
  const trimmed = raw.trim();
  try {
    return parseIsoDateTime(trimmed, "Alkuaika").getTime();
  } catch (error: unknown) {
    if (error instanceof RangeValidationError) {
      throw new ConsumptionError(
        `Invalid timestamp on line ${String(lineNumber)}: ${error.message}`,
        {
          cause: error,
        },
      );
    }
    throw error;
  }
}

function validateHeader(headerLine: string): void {
  const columns = headerLine.split(";").map((col) => col.trim());
  const matches =
    columns.length === EXPECTED_COLUMNS.length &&
    EXPECTED_COLUMNS.every((expected, index) => columns[index] === expected);
  if (!matches) {
    throw new ConsumptionError(
      `Unexpected Datahub CSV header. Expected: "${DATAHUB_CSV_HEADER}". Export the CSV from OmaDatahub with the Finnish language setting.`,
    );
  }
}

function parseDataRow(
  line: string,
  lineNumber: number,
): { meteringPointId: string; row: ConsumptionRow } {
  const fields = line.split(";");
  if (fields.length !== EXPECTED_COLUMNS.length) {
    throw new ConsumptionError(
      `Invalid column count on line ${String(lineNumber)}: expected ${String(EXPECTED_COLUMNS.length)}, got ${String(fields.length)}.`,
    );
  }

  const meteringPointId = (fields[0] ?? "").trim();
  if (meteringPointId.length === 0) {
    throw new ConsumptionError(`Missing metering point identifier on line ${String(lineNumber)}.`);
  }

  const resolutionRaw = (fields[2] ?? "").trim();
  if (!isResolution(resolutionRaw)) {
    throw new ConsumptionError(
      `Unsupported resolution "${resolutionRaw}" on line ${String(lineNumber)}: expected ${RESOLUTIONS.join(" or ")}.`,
    );
  }

  const unit = (fields[3] ?? "").trim();
  if (unit !== "kWh") {
    throw new ConsumptionError(
      `Unsupported unit "${unit}" on line ${String(lineNumber)}: expected "kWh".`,
    );
  }

  const startMs = parseRowTimestampMs(fields[5] ?? "", lineNumber);
  const durationMs = RESOLUTION_DURATION_MS[resolutionRaw];
  const kwh = parseKwh(fields[6] ?? "", lineNumber);
  const quality = (fields[7] ?? "").trim();
  if (quality.length === 0) {
    throw new ConsumptionError(`Missing quality code on line ${String(lineNumber)}.`);
  }

  return {
    meteringPointId,
    row: {
      startMs,
      endMs: startMs + durationMs,
      durationMs,
      resolution: resolutionRaw,
      kwh,
      quality,
    },
  };
}

export function parseDatahubCsv(csvText: string): ParsedDatahubCsv {
  const normalized = stripBom(csvText).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const lines = normalized.split("\n");
  const headerLine = lines[0];
  if (headerLine === undefined || headerLine.trim().length === 0) {
    throw new ConsumptionError("Consumption CSV is empty.");
  }

  validateHeader(headerLine);

  let meteringPointId: string | undefined;
  const rows: ConsumptionRow[] = [];

  for (let index = 1; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    if (rawLine.trim().length === 0) {
      continue;
    }
    const lineNumber = index + 1;
    const parsed = parseDataRow(rawLine, lineNumber);
    if (meteringPointId === undefined) {
      meteringPointId = parsed.meteringPointId;
    } else if (parsed.meteringPointId !== meteringPointId) {
      throw new ConsumptionError(
        `CSV contains rows from multiple metering points (mismatch at line ${String(lineNumber)}).`,
      );
    }
    rows.push(parsed.row);
  }

  if (meteringPointId === undefined || rows.length === 0) {
    throw new ConsumptionError("Consumption CSV contains no data rows.");
  }

  return { meteringPointId, rows };
}
