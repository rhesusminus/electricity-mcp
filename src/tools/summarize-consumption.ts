import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { RESOLUTIONS, type ConsumptionRow } from "../consumption/datahub-csv.js";
import {
  consumptionFilesInputSchema,
  findConsumptionGaps,
  loadConsumptionFiles,
  type ConsumptionGap,
  type LoadedConsumption,
} from "../consumption/load.js";
import { AREA_TIMEZONES } from "../prices/areas.js";
import { formatLocalDateTime, roundKwh } from "../prices/format.js";
import { listLocalMonths, type LocalMonthWindow } from "../prices/range.js";
import { toToolErrorResult } from "./errors.js";

export const MAX_REPORTED_GAPS = 20;

const summarizeConsumptionInputSchema = {
  files: consumptionFilesInputSchema,
};

const monthSummarySchema = z.object({
  month: z.string(),
  kWh: z.number(),
  complete: z.boolean(),
  gapCount: z
    .number()
    .int()
    .nonnegative()
    .describe("Number of missing-interval gaps inside overall coverage within this month."),
  coveredFrom: z
    .string()
    .optional()
    .describe(
      "Local Europe/Helsinki start time when overall coverage begins after the start of this month.",
    ),
  coveredTo: z
    .string()
    .optional()
    .describe(
      "Local Europe/Helsinki end time when overall coverage ends before the end of this month.",
    ),
});

const gapRangeSchema = z.object({
  start: z.string(),
  end: z.string(),
  startLocal: z.string(),
  endLocal: z.string(),
  durationMinutes: z.number().int().positive(),
});

export const summarizeConsumptionOutputSchema = z.object({
  timeZone: z.string(),
  fileCount: z.number().int().positive(),
  intervalCount: z.number().int().positive(),
  coverage: z.object({
    start: z.string(),
    end: z.string(),
    startLocal: z.string(),
    endLocal: z.string(),
  }),
  resolutions: z.array(z.enum(RESOLUTIONS)),
  totalKwh: z.number(),
  months: z.array(monthSummarySchema),
  gaps: z.object({
    totalCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
    ranges: z.array(gapRangeSchema),
  }),
  nonOkQuality: z.object({
    totalCount: z.number().int().nonnegative(),
    countsByValue: z.record(z.string(), z.number().int().nonnegative()),
  }),
});

export type SummarizeConsumptionOutput = z.infer<typeof summarizeConsumptionOutputSchema>;

type MonthSummary = SummarizeConsumptionOutput["months"][number];

interface Coverage {
  start: Date;
  end: Date;
  timeZone: string;
}

function summarizeMonth(
  window: LocalMonthWindow,
  monthRows: readonly ConsumptionRow[],
  coverage: Coverage,
): MonthSummary {
  const monthStartMs = window.start.getTime();
  const monthEndMs = window.end.getTime();
  const coverageStartMs = coverage.start.getTime();
  const coverageEndMs = coverage.end.getTime();
  const startsLate = coverageStartMs > monthStartMs;
  const endsEarly = coverageEndMs < monthEndMs;
  const monthGaps = findConsumptionGaps(
    monthRows,
    Math.max(monthStartMs, coverageStartMs),
    Math.min(monthEndMs, coverageEndMs),
  );
  const kwhSum = monthRows.reduce((sum, row) => sum + row.kwh, 0);

  return {
    month: window.month,
    kWh: roundKwh(kwhSum),
    complete: !startsLate && !endsEarly && monthGaps.length === 0,
    gapCount: monthGaps.length,
    ...(startsLate ? { coveredFrom: formatLocalDateTime(coverage.start, coverage.timeZone) } : {}),
    ...(endsEarly ? { coveredTo: formatLocalDateTime(coverage.end, coverage.timeZone) } : {}),
  };
}

function buildMonthlySummaries(
  rows: readonly ConsumptionRow[],
  coverage: Coverage,
): MonthSummary[] {
  const monthWindows = listLocalMonths(coverage.start, coverage.end, coverage.timeZone);
  const summaries: MonthSummary[] = [];
  let rowIndex = 0;

  for (const window of monthWindows) {
    const monthStartMs = window.start.getTime();
    const monthEndMs = window.end.getTime();
    while (rowIndex < rows.length && (rows[rowIndex]?.endMs ?? 0) <= monthStartMs) {
      rowIndex += 1;
    }
    let scan = rowIndex;
    while (scan < rows.length && (rows[scan]?.startMs ?? monthEndMs) < monthEndMs) {
      scan += 1;
    }
    summaries.push(summarizeMonth(window, rows.slice(rowIndex, scan), coverage));
    rowIndex = scan;
  }

  return summaries;
}

function formatGapRange(
  gap: ConsumptionGap,
  timeZone: string,
): SummarizeConsumptionOutput["gaps"]["ranges"][number] {
  const startDate = new Date(gap.startMs);
  const endDate = new Date(gap.endMs);
  return {
    start: startDate.toISOString(),
    end: endDate.toISOString(),
    startLocal: formatLocalDateTime(startDate, timeZone),
    endLocal: formatLocalDateTime(endDate, timeZone),
    durationMinutes: gap.durationMinutes,
  };
}

function buildStructuredOutput(loaded: LoadedConsumption): SummarizeConsumptionOutput {
  const timeZone = AREA_TIMEZONES.FI;
  const coverageStart = new Date(loaded.coverageStartMs);
  const coverageEnd = new Date(loaded.coverageEndMs);
  const months = buildMonthlySummaries(loaded.rows, {
    start: coverageStart,
    end: coverageEnd,
    timeZone,
  });
  const reportedGaps = loaded.gaps
    .slice(0, MAX_REPORTED_GAPS)
    .map((gap) => formatGapRange(gap, timeZone));
  const nonOkTotal = Object.values(loaded.nonOkQualityCounts).reduce(
    (sum, count) => sum + count,
    0,
  );

  return {
    timeZone,
    fileCount: loaded.fileCount,
    intervalCount: loaded.rows.length,
    coverage: {
      start: coverageStart.toISOString(),
      end: coverageEnd.toISOString(),
      startLocal: formatLocalDateTime(coverageStart, timeZone),
      endLocal: formatLocalDateTime(coverageEnd, timeZone),
    },
    resolutions: [...loaded.resolutions],
    totalKwh: roundKwh(loaded.totalKwh),
    months,
    gaps: {
      totalCount: loaded.gaps.length,
      truncated: loaded.gaps.length > MAX_REPORTED_GAPS,
      ranges: reportedGaps,
    },
    nonOkQuality: {
      totalCount: nonOkTotal,
      countsByValue: { ...loaded.nonOkQualityCounts },
    },
  };
}

function formatGapsAndQualityLines(output: SummarizeConsumptionOutput): string[] {
  const lines: string[] = [];

  if (output.gaps.totalCount === 0) {
    lines.push("Gaps inside coverage: none.");
  } else {
    const truncatedNote = output.gaps.truncated
      ? ` (showing first ${String(output.gaps.ranges.length)})`
      : "";
    lines.push(`Gaps inside coverage: ${String(output.gaps.totalCount)}${truncatedNote}:`);
    for (const gap of output.gaps.ranges) {
      lines.push(`- ${gap.startLocal} to ${gap.endLocal} (${String(gap.durationMinutes)} min)`);
    }
  }

  if (output.nonOkQuality.totalCount > 0) {
    const breakdown = Object.entries(output.nonOkQuality.countsByValue)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([code, count]) => `${code}=${String(count)}`)
      .join(", ");
    lines.push(`Non-OK quality rows: ${String(output.nonOkQuality.totalCount)} (${breakdown}).`);
  } else {
    lines.push("Non-OK quality rows: none.");
  }

  return lines;
}

function formatMonthIncompleteReasons(month: MonthSummary): string {
  const reasons: string[] = [];
  if (month.gapCount > 0) {
    reasons.push(`${String(month.gapCount)} gap(s)`);
  }
  if (month.coveredFrom !== undefined) {
    reasons.push(`data starts ${month.coveredFrom}`);
  }
  if (month.coveredTo !== undefined) {
    reasons.push(`data ends ${month.coveredTo}`);
  }
  return reasons.join(", ");
}

function formatSummaryText(output: SummarizeConsumptionOutput): string {
  const completeMonths = output.months.filter((m) => m.complete).map((m) => m.month);
  const incompleteMonths = output.months.filter((m) => !m.complete);

  const lines: string[] = [
    `Consumption summary (${output.timeZone}, ${String(output.fileCount)} file(s), ${String(output.intervalCount)} intervals):`,
    `Coverage: ${output.coverage.startLocal} to ${output.coverage.endLocal} (${output.timeZone}) [${output.coverage.start} to ${output.coverage.end}]`,
    `Resolutions: ${output.resolutions.join(", ")}`,
    `Total consumption: ${output.totalKwh.toFixed(3)} kWh`,
    `Complete months (${String(completeMonths.length)}): ${completeMonths.length > 0 ? completeMonths.join(", ") : "none"}`,
  ];

  if (incompleteMonths.length > 0) {
    const details = incompleteMonths
      .map((m) => `${m.month} (${m.kWh.toFixed(3)} kWh, ${formatMonthIncompleteReasons(m)})`)
      .join(", ");
    lines.push(`Incomplete months (${String(incompleteMonths.length)}): ${details}`);
  } else {
    lines.push("Incomplete months (0): none");
  }

  lines.push("Monthly breakdown:");
  for (const month of output.months) {
    const status = month.complete
      ? "complete"
      : `incomplete (${formatMonthIncompleteReasons(month)})`;
    lines.push(`- ${month.month}: ${month.kWh.toFixed(3)} kWh [${status}]`);
  }

  lines.push(...formatGapsAndQualityLines(output));
  return lines.join("\n");
}

export function registerSummarizeConsumption(server: McpServer): void {
  server.registerTool(
    "summarize_consumption",
    {
      title: "Summarize metered electricity consumption (Finland)",
      description:
        "Read 1 to 50 Finnish Fingrid Datahub consumption CSV exports (PT15M and/or PT1H, kWh), merge and deduplicate them, and report coverage in UTC and Europe/Helsinki time, total and monthly kWh, which Helsinki calendar months are complete or incomplete, missing interval gaps (up to 20 listed), and non-OK reading quality counts. Performs local file reading only (no HTTP calls).",
      inputSchema: summarizeConsumptionInputSchema,
      outputSchema: summarizeConsumptionOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ files }): Promise<CallToolResult> => {
      try {
        const loaded = await loadConsumptionFiles(files);
        const structuredContent = buildStructuredOutput(loaded);
        return {
          content: [{ type: "text", text: formatSummaryText(structuredContent) }],
          structuredContent,
        };
      } catch (error: unknown) {
        return toToolErrorResult(error);
      }
    },
  );
}
