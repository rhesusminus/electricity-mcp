import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ConsumptionError } from "../consumption/errors.js";
import { BacktestInputError } from "../contracts/errors.js";
import { EleringError } from "../elering/errors.js";
import { RangeValidationError } from "../prices/range.js";

export function toToolErrorResult(error: unknown): CallToolResult {
  if (
    error instanceof EleringError ||
    error instanceof RangeValidationError ||
    error instanceof ConsumptionError ||
    error instanceof BacktestInputError
  ) {
    return {
      isError: true,
      content: [{ type: "text", text: error.message }],
    };
  }
  throw error;
}
