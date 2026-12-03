import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  formatAveragePricePoint,
  formatLocalDateTime,
  formatPricePoint,
  formatPriceSlot,
  formattedPriceSlotSchema,
  pricePointSchema,
  toHundredths,
  type FormattedPriceSlot,
} from "../prices/format.js";
import {
  countExpectedSlots,
  filterSlotsInRange,
  getDefaultPricesRange,
  getLocalDayStart,
  resolveTimeRange,
  toInclusiveApiEnd,
} from "../prices/range.js";
import { HELSINKI_TZ } from "../prices/timezone.js";
import type { ServerDeps } from "../server.js";
import { toToolErrorResult } from "./errors.js";

const getPricesInputSchema = {
  start: z
    .string()
    .optional()
    .describe(
      'Range start as ISO-8601 date-time with timezone offset (e.g. "2026-11-28T00:00:00+02:00"). Defaults to start of today in Europe/Helsinki time.',
    ),
  end: z
    .string()
    .optional()
    .describe(
      'Exclusive range end as ISO-8601 date-time with timezone offset (e.g. "2026-11-29T00:00:00+02:00"). Defaults to end of tomorrow in Europe/Helsinki time. Maximum span is 7 days.',
    ),
};

const pricesSummarySchema = z.object({
  min: pricePointSchema.nullable(),
  max: pricePointSchema.nullable(),
  average: pricePointSchema.nullable(),
  count: z.number().int().nonnegative(),
  expectedCount: z.number().int().nonnegative(),
  complete: z.boolean(),
});

export const getPricesOutputSchema = z.object({
  timeZone: z.string(),
  start: z.string(),
  end: z.string(),
  startLocal: z.string(),
  endLocal: z.string(),
  slots: z.array(formattedPriceSlotSchema),
  summary: pricesSummarySchema,
});

export type GetPricesOutput = z.infer<typeof getPricesOutputSchema>;

function buildSummary(
  slots: readonly FormattedPriceSlot[],
  expectedCount: number,
): GetPricesOutput["summary"] {
  const count = slots.length;
  const complete = count === expectedCount;
  const first = slots[0];
  if (first === undefined) {
    return { min: null, max: null, average: null, count, expectedCount, complete };
  }

  let minPrice = first.eurPerMwh;
  let maxPrice = first.eurPerMwh;
  let sumHundredths = 0;
  for (const slot of slots) {
    if (slot.eurPerMwh < minPrice) {
      minPrice = slot.eurPerMwh;
    }
    if (slot.eurPerMwh > maxPrice) {
      maxPrice = slot.eurPerMwh;
    }
    sumHundredths += toHundredths(slot.eurPerMwh);
  }
  return {
    min: formatPricePoint(minPrice),
    max: formatPricePoint(maxPrice),
    average: formatAveragePricePoint(sumHundredths, count),
    count,
    expectedCount,
    complete,
  };
}

function formatPricesText(output: GetPricesOutput, now: Date): string {
  const { summary, slots } = output;
  const lines: string[] = [
    `Electricity prices in Finland (FI) for ${output.startLocal} to ${output.endLocal} (${output.timeZone}):`,
  ];

  if (summary.min === null || summary.max === null || summary.average === null) {
    lines.push(
      `No published prices available in this range (0 of ${String(summary.expectedCount)} slots).`,
    );
  } else {
    const first = slots[0];
    const last = slots[slots.length - 1];
    lines.push(
      `Summary (${String(summary.count)}/${String(summary.expectedCount)} slots): min ${summary.min.centsPerKwh.toFixed(3)} c/kWh (${summary.min.eurPerMwh.toFixed(2)} EUR/MWh), max ${summary.max.centsPerKwh.toFixed(3)} c/kWh (${summary.max.eurPerMwh.toFixed(2)} EUR/MWh), avg ${summary.average.centsPerKwh.toFixed(3)} c/kWh (${summary.average.eurPerMwh.toFixed(2)} EUR/MWh).`,
    );
    if (first !== undefined && last !== undefined) {
      const coveredEnd = formatLocalDateTime(
        new Date(Date.parse(last.start) + last.durationMinutes * 60_000),
        output.timeZone,
      );
      lines.push(`Published coverage: ${first.startLocal} to ${coveredEnd} (${output.timeZone}).`);
    }
  }

  if (!summary.complete) {
    const missing = Math.max(0, summary.expectedCount - summary.count);
    const endOfToday = getLocalDayStart(now, output.timeZone, 1);
    const reachesTomorrow = Date.parse(output.end) > endOfToday.getTime();
    const tomorrowHint = reachesTomorrow
      ? " Tomorrow's day-ahead prices may not be published yet (normally published around 13:00 CET)."
      : "";
    lines.push(
      `Incomplete data: ${String(missing)} of ${String(summary.expectedCount)} expected price slots are missing.${tomorrowHint}`,
    );
  }

  lines.push(
    "Note: Raw Nord Pool exchange prices; exclude VAT, network fees, and retailer margin.",
  );
  return lines.join("\n");
}

export function registerGetPrices(server: McpServer, deps: ServerDeps): void {
  const getNow = deps.now ?? (() => new Date());

  server.registerTool(
    "get_prices",
    {
      title: "Get electricity prices for a time range",
      description:
        "Get Nord Pool day-ahead electricity price slots (15-minute, or hourly before 2025-10-01) and summary statistics (min, max, average, completeness) for Finland (FI) over a time range up to 7 days. Defaults to start of today through end of tomorrow in Europe/Helsinki time. Reports raw exchange prices only; excludes VAT, network fees, and retailer margin.",
      inputSchema: getPricesInputSchema,
      outputSchema: getPricesOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ start, end }): Promise<CallToolResult> => {
      try {
        const now = getNow();
        const defaults = getDefaultPricesRange(now);
        const range = resolveTimeRange({
          start,
          end,
          defaultStart: defaults.start,
          defaultEnd: defaults.end,
        });

        const rawSlots = await deps.eleringClient.getPrices(
          range.start,
          toInclusiveApiEnd(range.end),
        );
        const filteredSlots = filterSlotsInRange(rawSlots, range.start, range.end);
        const slots = filteredSlots.map((slot) => formatPriceSlot(slot));
        const expectedCount = countExpectedSlots(range.start, range.end);
        const summary = buildSummary(slots, expectedCount);

        const structuredContent: GetPricesOutput = {
          timeZone: HELSINKI_TZ,
          start: range.start.toISOString(),
          end: range.end.toISOString(),
          startLocal: formatLocalDateTime(range.start, HELSINKI_TZ),
          endLocal: formatLocalDateTime(range.end, HELSINKI_TZ),
          slots,
          summary,
        };

        return {
          content: [{ type: "text", text: formatPricesText(structuredContent, now) }],
          structuredContent,
        };
      } catch (error: unknown) {
        return toToolErrorResult(error);
      }
    },
  );
}
