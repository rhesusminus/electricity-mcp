import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ConsumptionRow } from "../consumption/datahub-csv.js";
import { ConsumptionError } from "../consumption/errors.js";
import {
  consumptionFilesInputSchema,
  findConsumptionGaps,
  loadConsumptionFiles,
} from "../consumption/load.js";
import { priceContracts, type PricingResult } from "../contracts/cost.js";
import {
  contractsInputSchema,
  hasSpotContract,
  validateContracts,
  type ContractInput,
} from "../contracts/schemas.js";
import type { EleringSlot } from "../elering/schemas.js";
import { alignToPriceSlotStartMs } from "../elering/slots.js";
import { formatLocalDateTime, roundTo } from "../prices/format.js";
import {
  RangeValidationError,
  listLocalMonths,
  parseIsoDateTime,
  toInclusiveApiEnd,
  validateTimeRange,
  type TimeRange,
} from "../prices/range.js";
import { HELSINKI_TZ } from "../prices/timezone.js";
import type { ServerDeps } from "../server.js";
import { toToolErrorResult } from "./errors.js";

export const MAX_COMPARE_RANGE_DAYS = 731;
export const MAX_COMPARE_RANGE_MS = MAX_COMPARE_RANGE_DAYS * 24 * 60 * 60 * 1000;

const compareContractsInputSchema = {
  files: consumptionFilesInputSchema,
  contracts: contractsInputSchema,
  start: z
    .string()
    .optional()
    .describe(
      'Optional backtest start as ISO-8601 date-time with timezone offset (e.g. "2025-09-01T00:00:00+03:00"). Must lie inside the consumption coverage. Defaults to coverage start.',
    ),
  end: z
    .string()
    .optional()
    .describe(
      'Optional exclusive backtest end as ISO-8601 date-time with timezone offset (e.g. "2025-10-01T00:00:00+03:00"). Must lie inside the consumption coverage (max 731 days). Defaults to coverage end.',
    ),
};

const contractMonthOutputSchema = z.object({
  month: z.string(),
  kWh: z.number(),
  energyEur: z.number(),
  feesEur: z.number(),
  totalEur: z.number(),
});

const contractComparisonOutputSchema = z.object({
  name: z.string(),
  type: z.enum(["spot", "fixed"]),
  isCurrent: z.boolean(),
  totalEur: z.number(),
  energyEur: z.number(),
  monthlyFeesEur: z.number(),
  effectiveCentsPerKwh: z.number().nullable(),
  differenceVsCurrentEur: z.number().optional(),
  yearlyDifferenceVsCurrentEur: z
    .number()
    .optional()
    .describe("differenceVsCurrentEur scaled to 365 days, in EUR."),
  months: z.array(contractMonthOutputSchema),
});

export const compareContractsOutputSchema = z.object({
  timeZone: z.string(),
  period: z.object({
    start: z.string(),
    end: z.string(),
    startLocal: z.string(),
    endLocal: z.string(),
    days: z.number(),
  }),
  totalKwh: z.number(),
  consumptionWeightedSpotCentsPerKwh: z.number().nullable(),
  contracts: z.array(contractComparisonOutputSchema),
  warnings: z.array(z.string()),
});

export type CompareContractsOutput = z.infer<typeof compareContractsOutputSchema>;

interface CompareArgs {
  files: string[];
  contracts: ContractInput[];
  start?: string | undefined;
  end?: string | undefined;
}

function formatCoverage(coverageStart: Date, coverageEnd: Date): string {
  return `${formatLocalDateTime(coverageStart, HELSINKI_TZ)} to ${formatLocalDateTime(coverageEnd, HELSINKI_TZ)} (${HELSINKI_TZ}) [${coverageStart.toISOString()} to ${coverageEnd.toISOString()}]`;
}

function assertRangeWithinCoverage(
  range: TimeRange,
  coverageStartMs: number,
  coverageEndMs: number,
): void {
  if (range.start.getTime() < coverageStartMs || range.end.getTime() > coverageEndMs) {
    const covStart = new Date(coverageStartMs);
    const covEnd = new Date(coverageEndMs);
    throw new RangeValidationError(
      `Requested range ${formatLocalDateTime(range.start, HELSINKI_TZ)} to ${formatLocalDateTime(range.end, HELSINKI_TZ)} (${HELSINKI_TZ}) lies outside available consumption coverage: ${formatCoverage(covStart, covEnd)}.`,
    );
  }
}

interface RequestedRange {
  start: Date | undefined;
  end: Date | undefined;
}

/** Parse start/end and, when both are given, validate the range before any file I/O. */
function parseRequestedRange(args: CompareArgs): RequestedRange {
  const start = args.start !== undefined ? parseIsoDateTime(args.start, "start") : undefined;
  const end = args.end !== undefined ? parseIsoDateTime(args.end, "end") : undefined;
  if (start !== undefined && end !== undefined) {
    validateTimeRange(start, end, MAX_COMPARE_RANGE_MS);
  }
  return { start, end };
}

function resolveCompareRange(
  requested: RequestedRange,
  coverageStartMs: number,
  coverageEndMs: number,
): TimeRange {
  const coverageStart = new Date(coverageStartMs);
  const coverageEnd = new Date(coverageEndMs);
  const startDate = requested.start ?? coverageStart;
  const endDate = requested.end ?? coverageEnd;

  if (
    (requested.start === undefined || requested.end === undefined) &&
    endDate.getTime() - startDate.getTime() > MAX_COMPARE_RANGE_MS
  ) {
    throw new RangeValidationError(
      `Consumption coverage (${formatCoverage(coverageStart, coverageEnd)}) exceeds the maximum allowed backtest span of ${String(MAX_COMPARE_RANGE_DAYS)} days. Pass explicit start and end parameters within this coverage.`,
    );
  }

  const range = validateTimeRange(startDate, endDate, MAX_COMPARE_RANGE_MS);
  assertRangeWithinCoverage(range, coverageStartMs, coverageEndMs);
  return range;
}

function selectRowsInRange(
  rows: readonly ConsumptionRow[],
  rangeStartMs: number,
  rangeEndMs: number,
): ConsumptionRow[] {
  const selected: ConsumptionRow[] = [];
  for (const row of rows) {
    if (row.endMs <= rangeStartMs) {
      continue;
    }
    if (row.startMs >= rangeEndMs) {
      break;
    }
    if (row.startMs < rangeStartMs || row.endMs > rangeEndMs) {
      throw new ConsumptionError(
        `Requested range boundary splits a consumption interval starting at ${new Date(row.startMs).toISOString()}. start and end must fall on interval boundaries, and end is exclusive: to include a whole day, end at 00:00 local time on the next day.`,
      );
    }
    selected.push(row);
  }
  return selected;
}

const SHORT_PERIOD_WARNING_DAYS = 360;

function collectWarnings(
  rowsInRange: readonly ConsumptionRow[],
  rangeStartMs: number,
  rangeEndMs: number,
  periodDays: number,
  hasCurrentContract: boolean,
): string[] {
  const warnings: string[] = [];
  const gaps = findConsumptionGaps(rowsInRange, rangeStartMs, rangeEndMs);
  if (gaps.length > 0) {
    const missingMinutes = gaps.reduce((sum, gap) => sum + gap.durationMinutes, 0);
    warnings.push(
      `Consumption data has ${String(gaps.length)} gap(s) inside the selected range (${String(missingMinutes)} minutes total); missing intervals were priced as zero use (0 kWh). Monthly fees still count for the whole range, so effective c/kWh is overstated.`,
    );
  }

  const nonOkCount = rowsInRange.filter((row) => row.quality !== "OK").length;
  if (nonOkCount > 0) {
    warnings.push(
      `${String(nonOkCount)} consumption interval(s) in the selected range have non-OK reading quality.`,
    );
  }

  if (hasCurrentContract && periodDays < SHORT_PERIOD_WARNING_DAYS) {
    const roundedDays = roundTo(periodDays, 3);
    warnings.push(
      `Yearly equivalents scale a ${String(roundedDays)}-day period linearly to 365 days; seasonal use and prices make them a rough guide only.`,
    );
  }

  return warnings;
}

async function fetchMonthlyFiSpotSlots(deps: ServerDeps, range: TimeRange): Promise<EleringSlot[]> {
  const monthWindows = listLocalMonths(range.start, range.end, HELSINKI_TZ);
  const alignedRangeStartMs = alignToPriceSlotStartMs(range.start.getTime());
  const rangeEndMs = range.end.getTime();
  const collected: EleringSlot[] = [];

  for (const month of monthWindows) {
    const chunkStartMs = Math.max(month.start.getTime(), alignedRangeStartMs);
    const chunkEndMs = Math.min(month.end.getTime(), rangeEndMs);
    if (chunkStartMs >= chunkEndMs) {
      continue;
    }
    const slots = await deps.eleringClient.getPrices(
      new Date(chunkStartMs),
      toInclusiveApiEnd(new Date(chunkEndMs)),
    );
    for (const slot of slots) {
      collected.push(slot);
    }
  }

  return collected;
}

function formatSignedEur(value: number): string {
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)} EUR`;
}

function formatComparisonText(output: CompareContractsOutput): string {
  const lines: string[] = [
    `Contract backtest (Finland, ${output.timeZone}) for ${output.period.startLocal} to ${output.period.endLocal} (${String(output.period.days)} days, ${output.totalKwh.toFixed(3)} kWh):`,
  ];

  if (output.consumptionWeightedSpotCentsPerKwh !== null) {
    lines.push(
      `Consumption-weighted FI spot price (incl. VAT): ${output.consumptionWeightedSpotCentsPerKwh.toFixed(3)} c/kWh`,
    );
  }

  lines.push("Ranking (cheapest first, incl. VAT):");
  output.contracts.forEach((contract, index) => {
    const currentTag = contract.isCurrent ? " [current]" : "";
    const eff =
      contract.effectiveCentsPerKwh !== null
        ? `${contract.effectiveCentsPerKwh.toFixed(3)} c/kWh`
        : "n/a";
    let diffText = "";
    if (!contract.isCurrent && contract.differenceVsCurrentEur !== undefined) {
      const yearlyDiff = contract.yearlyDifferenceVsCurrentEur;
      const yearlyNote =
        yearlyDiff !== undefined ? ` (${formatSignedEur(yearlyDiff)}/yr equiv.)` : "";
      diffText = ` | vs current: ${formatSignedEur(contract.differenceVsCurrentEur)}${yearlyNote}`;
    }
    lines.push(
      `${String(index + 1)}. ${contract.name}${currentTag} (${contract.type}): ${contract.totalEur.toFixed(2)} EUR (energy ${contract.energyEur.toFixed(2)} EUR + fees ${contract.monthlyFeesEur.toFixed(2)} EUR; ${eff})${diffText}`,
    );
  });

  for (const warning of output.warnings) {
    lines.push(`Warning: ${warning}`);
  }

  lines.push(
    "Note: Historical backtest only (not a forecast). All contract amounts include Finnish VAT. Distribution network fees and electricity tax are excluded because they are the same for every retailer and do not change the ranking.",
  );
  return lines.join("\n");
}

function buildStructuredOutput(
  range: TimeRange,
  pricing: PricingResult,
  warnings: readonly string[],
): CompareContractsOutput {
  return {
    timeZone: HELSINKI_TZ,
    period: {
      start: range.start.toISOString(),
      end: range.end.toISOString(),
      startLocal: formatLocalDateTime(range.start, HELSINKI_TZ),
      endLocal: formatLocalDateTime(range.end, HELSINKI_TZ),
      days: roundTo(pricing.periodDays, 3),
    },
    totalKwh: pricing.totalKwh,
    consumptionWeightedSpotCentsPerKwh: pricing.consumptionWeightedSpotCentsPerKwh,
    contracts: pricing.contracts,
    warnings: [...warnings],
  };
}

async function handleCompareContracts(
  deps: ServerDeps,
  getNow: () => Date,
  args: CompareArgs,
): Promise<CallToolResult> {
  // Check cheaply validated arguments before file I/O or HTTP calls.
  validateContracts(args.contracts);
  const requested = parseRequestedRange(args);

  const loaded = await loadConsumptionFiles(args.files);
  const range = resolveCompareRange(requested, loaded.coverageStartMs, loaded.coverageEndMs);

  const rangeStartMs = range.start.getTime();
  const rangeEndMs = range.end.getTime();
  const rowsInRange = selectRowsInRange(loaded.rows, rangeStartMs, rangeEndMs);

  const eleringSlots = hasSpotContract(args.contracts)
    ? await fetchMonthlyFiSpotSlots(deps, range)
    : undefined;

  const pricing = priceContracts({
    intervals: rowsInRange,
    rangeStart: range.start,
    rangeEnd: range.end,
    contracts: args.contracts,
    eleringSlots,
    quotedAt: getNow(),
  });

  const hasCurrentContract = args.contracts.some((contract) => contract.isCurrent === true);
  const warnings = collectWarnings(
    rowsInRange,
    rangeStartMs,
    rangeEndMs,
    pricing.periodDays,
    hasCurrentContract,
  );

  const structuredContent = buildStructuredOutput(range, pricing, warnings);
  return {
    content: [{ type: "text", text: formatComparisonText(structuredContent) }],
    structuredContent,
  };
}

export function registerCompareContracts(server: McpServer, deps: ServerDeps): void {
  const getNow = deps.now ?? (() => new Date());

  server.registerTool(
    "compare_contracts",
    {
      title: "Compare Finnish electricity contracts (historical backtest)",
      description:
        "Historical backtest (no forecasting) comparing 1 to 10 Finnish electricity contracts (spot + margin or fixed price, quoted including today's VAT and re-based to historical VAT for each delivery date) against metered Fingrid Datahub CSV consumption. Applies historical Finnish VAT rates to Nord Pool FI spot prices fetched from Elering (only when spot contracts are given), prorates monthly fees in Europe/Helsinki time, and ranks contracts cheapest first with yearly-equivalent differences against the current contract. Distribution network fees and electricity tax are excluded because they are the same for every retailer.",
      inputSchema: compareContractsInputSchema,
      outputSchema: compareContractsOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args): Promise<CallToolResult> => {
      try {
        return await handleCompareContracts(deps, getNow, args);
      } catch (error: unknown) {
        return toToolErrorResult(error);
      }
    },
  );
}
