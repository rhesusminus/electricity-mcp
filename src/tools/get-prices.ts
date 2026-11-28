import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { EleringError } from "../elering/errors.js";
import type { EleringSlot } from "../elering/schemas.js";
import {
  AREA_NAMES,
  AREA_RESPONSE_KEYS,
  AREA_TIMEZONES,
  DEFAULT_AREA,
  areaSchema,
} from "../prices/areas.js";
import {
  SLOT_DURATION_MS,
  eurPerMwhToCentsPerKwh,
  formatLocalDateTime,
  formatPriceSlot,
  formattedPriceSlotSchema,
  roundToDecimals,
  type FormattedPriceSlot,
} from "../prices/format.js";
import {
  RangeValidationError,
  countExpectedSlots,
  getDefaultPricesRange,
  getLocalDayStart,
  resolveTimeRange,
  toInclusiveApiEnd,
} from "../prices/range.js";
import type { ServerDeps } from "../server.js";

const getPricesInputSchema = {
  area: areaSchema
    .default(DEFAULT_AREA)
    .describe(
      "Nord Pool bidding area: EE (Estonia), FI (Finland), LV (Latvia), or LT (Lithuania). Defaults to EE.",
    ),
  start: z
    .string()
    .optional()
    .describe(
      'Range start as ISO-8601 date-time with timezone offset (e.g. "2026-11-28T00:00:00+02:00"). Defaults to start of today in the area timezone.',
    ),
  end: z
    .string()
    .optional()
    .describe(
      'Exclusive range end as ISO-8601 date-time with timezone offset (e.g. "2026-11-29T00:00:00+02:00"). Defaults to end of tomorrow in the area timezone. Maximum span is 7 days.',
    ),
};

const priceSummaryPointSchema = z.object({
  eurPerMwh: z.number(),
  centsPerKwh: z.number(),
});

const pricesSummarySchema = z.object({
  min: priceSummaryPointSchema.nullable(),
  max: priceSummaryPointSchema.nullable(),
  average: priceSummaryPointSchema.nullable(),
  count: z.number().int().nonnegative(),
  expectedCount: z.number().int().nonnegative(),
  complete: z.boolean(),
});

export const getPricesOutputSchema = z.object({
  area: areaSchema,
  timeZone: z.string(),
  start: z.string(),
  end: z.string(),
  startLocal: z.string(),
  endLocal: z.string(),
  slots: z.array(formattedPriceSlotSchema),
  summary: pricesSummarySchema,
});

export type GetPricesOutput = z.infer<typeof getPricesOutputSchema>;

function filterAndSortSlots(slots: readonly EleringSlot[], start: Date, end: Date): EleringSlot[] {
  const startMs = start.getTime();
  const endMs = end.getTime();
  return slots
    .filter((slot) => {
      const slotMs = slot.timestamp * 1000;
      return slotMs >= startMs && slotMs < endMs;
    })
    .sort((a, b) => a.timestamp - b.timestamp);
}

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
  let sum = 0;
  for (const slot of slots) {
    if (slot.eurPerMwh < minPrice) {
      minPrice = slot.eurPerMwh;
    }
    if (slot.eurPerMwh > maxPrice) {
      maxPrice = slot.eurPerMwh;
    }
    sum += slot.eurPerMwh;
  }
  const avgEur = roundToDecimals(sum / count, 2);
  return {
    min: { eurPerMwh: minPrice, centsPerKwh: eurPerMwhToCentsPerKwh(minPrice) },
    max: { eurPerMwh: maxPrice, centsPerKwh: eurPerMwhToCentsPerKwh(maxPrice) },
    average: { eurPerMwh: avgEur, centsPerKwh: eurPerMwhToCentsPerKwh(avgEur) },
    count,
    expectedCount,
    complete,
  };
}

function formatPricesText(output: GetPricesOutput, now: Date): string {
  const areaName = AREA_NAMES[output.area];
  const { summary, slots } = output;
  const lines: string[] = [
    `Electricity prices in ${areaName} (${output.area}) for ${output.startLocal} to ${output.endLocal} (${output.timeZone}):`,
  ];

  if (summary.min === null || summary.max === null || summary.average === null) {
    lines.push(`No published prices available in this range (0 of ${String(summary.expectedCount)} slots).`);
  } else {
    const first = slots[0];
    const last = slots[slots.length - 1];
    lines.push(
      `Summary (${String(summary.count)}/${String(summary.expectedCount)} slots): min ${summary.min.centsPerKwh.toFixed(3)} c/kWh (${summary.min.eurPerMwh.toFixed(2)} EUR/MWh), max ${summary.max.centsPerKwh.toFixed(3)} c/kWh (${summary.max.eurPerMwh.toFixed(2)} EUR/MWh), avg ${summary.average.centsPerKwh.toFixed(3)} c/kWh (${summary.average.eurPerMwh.toFixed(2)} EUR/MWh).`,
    );
    if (first !== undefined && last !== undefined) {
      const coveredEnd = formatLocalDateTime(
        new Date(Date.parse(last.start) + SLOT_DURATION_MS),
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
      `Incomplete data: ${String(missing)} of ${String(summary.expectedCount)} expected 15-minute slots are missing.${tomorrowHint}`,
    );
  }

  lines.push("Note: Raw Nord Pool exchange prices; exclude VAT, network fees, and retailer margin.");
  return lines.join("\n");
}

export function registerGetPrices(server: McpServer, deps: ServerDeps): void {
  const getNow = deps.now ?? (() => new Date());

  server.registerTool(
    "get_prices",
    {
      title: "Get electricity prices for a time range",
      description:
        "Get 15-minute Nord Pool day-ahead electricity prices and summary statistics (min, max, average, completeness) for a Baltic or Finnish bidding area (EE, FI, LV, LT; default EE) over a time range up to 7 days. Defaults to start of today through end of tomorrow in the area's local timezone. Reports raw exchange prices only; excludes VAT, network fees, and retailer margin.",
      inputSchema: getPricesInputSchema,
      outputSchema: getPricesOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ area, start, end }): Promise<CallToolResult> => {
      try {
        const now = getNow();
        const defaults = getDefaultPricesRange(now, area);
        const range = resolveTimeRange({
          start,
          end,
          defaultStart: defaults.start,
          defaultEnd: defaults.end,
        });

        const pricesByArea = await deps.eleringClient.getPrices(
          range.start,
          toInclusiveApiEnd(range.end),
        );
        const rawAreaSlots = pricesByArea[AREA_RESPONSE_KEYS[area]];
        const filteredSlots = filterAndSortSlots(rawAreaSlots, range.start, range.end);
        const slots = filteredSlots.map((slot) => formatPriceSlot(slot, area));
        const expectedCount = countExpectedSlots(range.start, range.end);
        const summary = buildSummary(slots, expectedCount);
        const timeZone = AREA_TIMEZONES[area];

        const structuredContent: GetPricesOutput = {
          area,
          timeZone,
          start: range.start.toISOString(),
          end: range.end.toISOString(),
          startLocal: formatLocalDateTime(range.start, timeZone),
          endLocal: formatLocalDateTime(range.end, timeZone),
          slots,
          summary,
        };

        return {
          content: [{ type: "text", text: formatPricesText(structuredContent, now) }],
          structuredContent,
        };
      } catch (error: unknown) {
        if (error instanceof RangeValidationError || error instanceof EleringError) {
          return {
            isError: true,
            content: [{ type: "text", text: error.message }],
          };
        }
        throw error;
      }
    },
  );
}
