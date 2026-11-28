import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { EleringError } from "../elering/errors.js";
import { AREA_NAMES, AREA_TIMEZONES, DEFAULT_AREA, areaSchema } from "../prices/areas.js";
import {
  SLOT_DURATION_MS,
  formatLocalDateTime,
  formatLocalTime,
  formatPriceSlot,
  formattedPriceSlotSchema,
} from "../prices/format.js";
import type { ServerDeps } from "../server.js";

const getCurrentPriceInputSchema = {
  area: areaSchema
    .default(DEFAULT_AREA)
    .describe(
      "Nord Pool bidding area: EE (Estonia), FI (Finland), LV (Latvia), or LT (Lithuania). Defaults to EE.",
    ),
};

export const getCurrentPriceOutputSchema = formattedPriceSlotSchema.extend({
  area: areaSchema,
  timeZone: z.string(),
  slotEnd: z.string(),
  slotEndLocal: z.string(),
});

export type GetCurrentPriceOutput = z.infer<typeof getCurrentPriceOutputSchema>;

function formatCurrentPriceText(output: GetCurrentPriceOutput): string {
  const areaName = AREA_NAMES[output.area];
  const slotEndTime = formatLocalTime(new Date(output.slotEnd), output.timeZone);
  return [
    `Current electricity price in ${areaName} (${output.area}): ${output.centsPerKwh.toFixed(3)} c/kWh (${output.eurPerMwh.toFixed(2)} EUR/MWh)`,
    `Slot: ${output.startLocal}-${slotEndTime} (${output.timeZone})`,
    "Note: Raw Nord Pool exchange price; excludes VAT, network fees, and retailer margin.",
  ].join("\n");
}

export function registerGetCurrentPrice(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    "get_current_price",
    {
      title: "Get current electricity price",
      description:
        "Get the current 15-minute Nord Pool day-ahead electricity price for a Baltic or Finnish bidding area (EE, FI, LV, LT; default EE) from the Elering API. Reports raw exchange price only; excludes VAT, network fees, and retailer margin.",
      inputSchema: getCurrentPriceInputSchema,
      outputSchema: getCurrentPriceOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ area }): Promise<CallToolResult> => {
      try {
        const rawSlot = await deps.eleringClient.getCurrentPrice(area);
        const formatted = formatPriceSlot(rawSlot, area);
        const timeZone = AREA_TIMEZONES[area];
        const slotEndDate = new Date(rawSlot.timestamp * 1000 + SLOT_DURATION_MS);

        const structuredContent: GetCurrentPriceOutput = {
          area,
          timeZone,
          ...formatted,
          slotEnd: slotEndDate.toISOString(),
          slotEndLocal: formatLocalDateTime(slotEndDate, timeZone),
        };

        return {
          content: [{ type: "text", text: formatCurrentPriceText(structuredContent) }],
          structuredContent,
        };
      } catch (error: unknown) {
        if (error instanceof EleringError) {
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
