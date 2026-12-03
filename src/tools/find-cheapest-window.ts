import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  alignToPriceSlotStartMs,
  eleringSlotDurationMs,
  eleringSlotEndMs,
} from "../elering/slots.js";
import {
  MAX_WINDOW_MINUTES,
  MIN_WINDOW_MINUTES,
  findCheapestQuarterHourWindow,
  toQuarterHourSlots,
  type CheapestWindowMatch,
} from "../prices/cheapest-window.js";
import {
  SLOT_DURATION_MINUTES,
  SLOT_DURATION_MS,
  formatLocalDateTime,
  formatPriceSlot,
  formattedPriceSlotSchema,
} from "../prices/format.js";
import {
  filterSlotsInRange,
  getPublishedHorizonEnd,
  parseIsoDateTime,
  toInclusiveApiEnd,
  validateTimeRange,
  type TimeRange,
} from "../prices/range.js";
import { HELSINKI_TZ } from "../prices/timezone.js";
import type { ServerDeps } from "../server.js";
import { toToolErrorResult } from "./errors.js";

const findCheapestWindowInputSchema = {
  durationMinutes: z
    .number()
    .int()
    .min(MIN_WINDOW_MINUTES)
    .max(MAX_WINDOW_MINUTES)
    .multipleOf(SLOT_DURATION_MINUTES)
    .describe("Required contiguous window duration in minutes (15 to 1440, multiple of 15)."),
  start: z
    .string()
    .optional()
    .describe(
      "Search range start as ISO-8601 date-time with timezone offset. Defaults to the current time.",
    ),
  end: z
    .string()
    .optional()
    .describe(
      "Exclusive search range end as ISO-8601 date-time with timezone offset. Defaults to the last published day-ahead slot. Maximum span is 7 days.",
    ),
};

export const findCheapestWindowOutputSchema = z.object({
  found: z.boolean(),
  timeZone: z.string(),
  durationMinutes: z.number().int(),
  searchStart: z.string(),
  searchEnd: z.string(),
  windowStart: z.string().nullable(),
  windowEnd: z.string().nullable(),
  windowStartLocal: z.string().nullable(),
  windowEndLocal: z.string().nullable(),
  averageEurPerMwh: z.number().nullable(),
  averageCentsPerKwh: z.number().nullable(),
  slots: z.array(formattedPriceSlotSchema),
  message: z.string().optional(),
});

export type FindCheapestWindowOutput = z.infer<typeof findCheapestWindowOutputSchema>;

interface SearchArgs {
  durationMinutes: number;
  start?: string | undefined;
  end?: string | undefined;
}

type SearchRangeResolution =
  | { ok: true; range: TimeRange }
  | { ok: false; searchStart: Date; searchEnd: Date; message: string };

function resolveSearchRange(args: SearchArgs, now: Date): SearchRangeResolution {
  const startDate = args.start !== undefined ? parseIsoDateTime(args.start, "start") : now;
  const horizonEnd = getPublishedHorizonEnd(now);

  if (args.end === undefined && startDate.getTime() >= horizonEnd.getTime()) {
    return {
      ok: false,
      searchStart: startDate,
      searchEnd: startDate,
      message: `Not enough published data in range: ${formatLocalDateTime(startDate, HELSINKI_TZ)} (${HELSINKI_TZ}) is beyond the published day-ahead horizon. Tomorrow's prices normally appear around 13:00 CET.`,
    };
  }

  const endDate = args.end !== undefined ? parseIsoDateTime(args.end, "end") : horizonEnd;
  const range = validateTimeRange(startDate, endDate);

  if (range.end.getTime() - range.start.getTime() < args.durationMinutes * 60 * 1000) {
    return {
      ok: false,
      searchStart: range.start,
      searchEnd: range.end,
      message: `Not enough published data in range: the requested search range is shorter than ${String(args.durationMinutes)} minutes.`,
    };
  }

  return { ok: true, range };
}

function buildNotFoundResult(options: {
  durationMinutes: number;
  searchStart: Date;
  searchEnd: Date;
  message: string;
}): CallToolResult {
  const structuredContent: FindCheapestWindowOutput = {
    found: false,
    timeZone: HELSINKI_TZ,
    durationMinutes: options.durationMinutes,
    searchStart: options.searchStart.toISOString(),
    searchEnd: options.searchEnd.toISOString(),
    windowStart: null,
    windowEnd: null,
    windowStartLocal: null,
    windowEndLocal: null,
    averageEurPerMwh: null,
    averageCentsPerKwh: null,
    slots: [],
    message: options.message,
  };
  return {
    content: [{ type: "text", text: options.message }],
    structuredContent,
  };
}

function buildFoundResult(
  durationMinutes: number,
  range: TimeRange,
  match: CheapestWindowMatch,
  includedHourlySlots: boolean,
): CallToolResult {
  const windowStartDate = new Date(match.windowStartTimestamp * 1000);
  const windowEndDate = new Date(match.windowEndTimestamp * 1000);
  const structuredContent: FindCheapestWindowOutput = {
    found: true,
    timeZone: HELSINKI_TZ,
    durationMinutes,
    searchStart: range.start.toISOString(),
    searchEnd: range.end.toISOString(),
    windowStart: windowStartDate.toISOString(),
    windowEnd: windowEndDate.toISOString(),
    windowStartLocal: formatLocalDateTime(windowStartDate, HELSINKI_TZ),
    windowEndLocal: formatLocalDateTime(windowEndDate, HELSINKI_TZ),
    averageEurPerMwh: match.averageEurPerMwh,
    averageCentsPerKwh: match.averageCentsPerKwh,
    slots: match.slots.map((slot) => formatPriceSlot(slot, SLOT_DURATION_MINUTES)),
  };

  const lines = [
    `Cheapest ${String(durationMinutes)}-minute window in Finland (FI):`,
    `Window: ${structuredContent.windowStartLocal ?? ""} to ${structuredContent.windowEndLocal ?? ""} (${HELSINKI_TZ})`,
    `Average price: ${match.averageCentsPerKwh.toFixed(3)} c/kWh (${match.averageEurPerMwh.toFixed(2)} EUR/MWh) across ${String(structuredContent.slots.length)} contiguous 15-minute slots.`,
  ];
  if (includedHourlySlots) {
    lines.push(
      "Prices before 2025-10-01 are hourly; each hour's price applies to its four 15-minute slots.",
    );
  }
  lines.push(
    "Note: Raw Nord Pool exchange price; excludes VAT, network fees, and retailer margin.",
  );

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent,
  };
}

async function handleFindCheapestWindow(
  deps: ServerDeps,
  getNow: () => Date,
  args: SearchArgs,
): Promise<CallToolResult> {
  const resolved = resolveSearchRange(args, getNow());
  if (!resolved.ok) {
    return buildNotFoundResult({
      durationMinutes: args.durationMinutes,
      searchStart: resolved.searchStart,
      searchEnd: resolved.searchEnd,
      message: resolved.message,
    });
  }

  const { range } = resolved;
  const rangeStartMs = range.start.getTime();
  const rangeEndMs = range.end.getTime();
  const fetchStart = new Date(alignToPriceSlotStartMs(rangeStartMs));
  const rawSlots = await deps.eleringClient.getPrices(fetchStart, toInclusiveApiEnd(range.end));
  const includedHourlySlots = rawSlots.some(
    (slot) =>
      slot.timestamp * 1000 < rangeEndMs &&
      eleringSlotEndMs(slot) > rangeStartMs &&
      eleringSlotDurationMs(slot.timestamp) > SLOT_DURATION_MS,
  );
  const rangeSlots = filterSlotsInRange(
    toQuarterHourSlots(rawSlots),
    range.start,
    range.end,
  ).filter((slot) => slot.timestamp * 1000 + SLOT_DURATION_MS <= rangeEndMs);
  const match = findCheapestQuarterHourWindow(rangeSlots, args.durationMinutes);

  if (match === null) {
    const neededSlots = args.durationMinutes / SLOT_DURATION_MINUTES;
    return buildNotFoundResult({
      durationMinutes: args.durationMinutes,
      searchStart: range.start,
      searchEnd: range.end,
      message: `Not enough published data in range to fit a contiguous ${String(args.durationMinutes)}-minute window (received ${String(rangeSlots.length)} 15-minute slots; need ${String(neededSlots)} contiguous slots). Day-ahead prices for tomorrow normally appear around 13:00 CET.`,
    });
  }

  return buildFoundResult(args.durationMinutes, range, match, includedHourlySlots);
}

export function registerFindCheapestWindow(server: McpServer, deps: ServerDeps): void {
  const getNow = deps.now ?? (() => new Date());

  server.registerTool(
    "find_cheapest_window",
    {
      title: "Find cheapest electricity window",
      description:
        "Find the cheapest contiguous window of a given duration (15 to 1440 minutes, multiple of 15) in Nord Pool day-ahead electricity prices (15-minute slots, or hourly before 2025-10-01) for Finland (FI). Defaults to searching from now through the last published slot. Never spans gaps in data. Reports raw exchange price only; excludes VAT, network fees, and retailer margin.",
      inputSchema: findCheapestWindowInputSchema,
      outputSchema: findCheapestWindowOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args): Promise<CallToolResult> => {
      try {
        return await handleFindCheapestWindow(deps, getNow, args);
      } catch (error: unknown) {
        return toToolErrorResult(error);
      }
    },
  );
}
