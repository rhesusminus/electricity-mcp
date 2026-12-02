import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { eleringSlotEndMs } from "../elering/slots.js";
import {
  formatLocalDateTime,
  formatLocalTime,
  formatPriceSlot,
  formattedPriceSlotSchema,
} from "../prices/format.js";
import { HELSINKI_TZ } from "../prices/timezone.js";
import type { ServerDeps } from "../server.js";
import { toToolErrorResult } from "./errors.js";

const getCurrentPriceInputSchema = {};

export const getCurrentPriceOutputSchema = formattedPriceSlotSchema.extend({
  timeZone: z.string(),
  slotEnd: z.string(),
  slotEndLocal: z.string(),
});

export type GetCurrentPriceOutput = z.infer<typeof getCurrentPriceOutputSchema>;

function formatCurrentPriceText(output: GetCurrentPriceOutput): string {
  const slotEndTime = formatLocalTime(new Date(output.slotEnd), output.timeZone);
  return [
    `Current electricity price in Finland (FI): ${output.centsPerKwh.toFixed(3)} c/kWh (${output.eurPerMwh.toFixed(2)} EUR/MWh)`,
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
        "Get the current Nord Pool day-ahead electricity price slot (15-minute, or hourly before 2025-10-01) for Finland (FI) from the Elering API. Reports raw exchange price only; excludes VAT, network fees, and retailer margin.",
      inputSchema: getCurrentPriceInputSchema,
      outputSchema: getCurrentPriceOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (): Promise<CallToolResult> => {
      try {
        const rawSlot = await deps.eleringClient.getCurrentPrice();
        const formatted = formatPriceSlot(rawSlot);
        const slotEndDate = new Date(eleringSlotEndMs(rawSlot));

        const structuredContent: GetCurrentPriceOutput = {
          timeZone: HELSINKI_TZ,
          ...formatted,
          slotEnd: slotEndDate.toISOString(),
          slotEndLocal: formatLocalDateTime(slotEndDate, HELSINKI_TZ),
        };

        return {
          content: [{ type: "text", text: formatCurrentPriceText(structuredContent) }],
          structuredContent,
        };
      } catch (error: unknown) {
        return toToolErrorResult(error);
      }
    },
  );
}
