import type { z } from "zod";
import type { Area } from "../prices/areas.js";
import { EleringError } from "./errors.js";
import {
  eleringCurrentPriceResponseSchema,
  eleringErrorBodySchema,
  eleringPricesResponseSchema,
  type EleringPricesByArea,
  type EleringSlot,
} from "./schemas.js";

export const DEFAULT_ELERING_BASE_URL = "https://dashboard.elering.ee/api";
export const DEFAULT_TIMEOUT_MS = 10_000;

export interface EleringClientOptions {
  fetch?: typeof globalThis.fetch | undefined;
  baseUrl?: string | undefined;
  timeoutMs?: number | undefined;
}

export interface EleringClient {
  getCurrentPrice(area: Area): Promise<EleringSlot>;
  /**
   * Fetch 15-minute Nord Pool price slots for all areas in `[start, end]`.
   *
   * Elering's `end` query parameter is inclusive of the 15-minute slot whose
   * timestamp equals `end` (verified live on 2026-11-28: `00:00:00.000Z` to
   * `00:45:00.000Z` returns 4 slots including `00:45`, while `00:44:59.999Z`
   * returns 3 slots). Callers wanting a half-open `[start, end)` interval
   * should pass `new Date(end.getTime() - 1)`.
   */
  getPrices(start: Date, end: Date): Promise<EleringPricesByArea>;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
}

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string[] {
  return issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "<root>";
    return `${path}: ${issue.message}`;
  });
}

async function readResponseText(response: Response, url: string): Promise<string> {
  try {
    return await response.text();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new EleringError({
      status: response.status,
      messages: [`Failed to read response body: ${message}`],
      url,
      cause: error,
    });
  }
}

async function parseErrorResponse(response: Response, url: string): Promise<EleringError> {
  const rawText = await readResponseText(response, url);
  try {
    const parsedJson: unknown = JSON.parse(rawText);
    const parsedBody = eleringErrorBodySchema.safeParse(parsedJson);
    if (parsedBody.success && parsedBody.data.messages && parsedBody.data.messages.length > 0) {
      return new EleringError({
        status: response.status,
        messages: parsedBody.data.messages,
        url,
      });
    }
  } catch {
    // Non-JSON error body; fall back to HTTP status text and body excerpt below.
  }
  const fallback = rawText.trim().length > 0 ? rawText.trim().slice(0, 200) : response.statusText;
  return new EleringError({
    status: response.status,
    messages: [fallback || `HTTP ${String(response.status)}`],
    url,
  });
}

async function fetchJson(
  fetchFn: typeof globalThis.fetch,
  url: string,
  timeoutMs: number,
): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new EleringError({
      messages: [`Request failed: ${message}`],
      url,
      cause: error,
    });
  }

  if (!response.ok) {
    throw await parseErrorResponse(response, url);
  }

  const rawText = await readResponseText(response, url);
  try {
    const body: unknown = JSON.parse(rawText);
    return { status: response.status, body };
  } catch (error: unknown) {
    throw new EleringError({
      status: response.status,
      messages: ["Response body is not valid JSON"],
      url,
      cause: error,
    });
  }
}

function parseApiPayload<T>(
  schema: z.ZodType<
    { success: true; data: T } | { success: false; messages?: string[] | undefined }
  >,
  body: unknown,
  status: number,
  url: string,
): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new EleringError({
      status,
      messages: formatZodIssues(parsed.error.issues),
      url,
    });
  }
  if (!parsed.data.success) {
    const messages =
      parsed.data.messages && parsed.data.messages.length > 0
        ? parsed.data.messages
        : ["Elering API returned success=false"];
    throw new EleringError({ status, messages, url });
  }
  return parsed.data.data;
}

export function createEleringClient(options: EleringClientOptions = {}): EleringClient {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_ELERING_BASE_URL);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async getCurrentPrice(area: Area): Promise<EleringSlot> {
      const url = `${baseUrl}/nps/price/${area}/current`;
      const { status, body } = await fetchJson(fetchFn, url, timeoutMs);
      const slots = parseApiPayload(eleringCurrentPriceResponseSchema, body, status, url);
      const slot = slots[0];
      if (slot === undefined) {
        throw new EleringError({
          status,
          messages: [`No current price slot returned for area ${area}`],
          url,
        });
      }
      return slot;
    },

    async getPrices(start: Date, end: Date): Promise<EleringPricesByArea> {
      const params = new URLSearchParams({
        start: start.toISOString(),
        end: end.toISOString(),
      });
      const url = `${baseUrl}/nps/price?${params.toString()}`;
      const { status, body } = await fetchJson(fetchFn, url, timeoutMs);
      return parseApiPayload(eleringPricesResponseSchema, body, status, url);
    },
  };
}
