import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createEleringClient } from "../../src/elering/client.js";
import { EleringError } from "../../src/elering/errors.js";

const FIXTURES_DIR = resolve(import.meta.dirname, "../fixtures");

function readFixture(name: string): string {
  return readFileSync(resolve(FIXTURES_DIR, name), "utf8");
}

function makeFakeFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof globalThis.fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return await handler(url, init);
  });
}

describe("createEleringClient", () => {
  it("parses getCurrentPrice from a recorded Elering fixture", async () => {
    const fixture = readFixture("current-ee.json");
    const fetchFn = makeFakeFetch((url, init) => {
      expect(url).toBe("https://example.test/api/nps/price/EE/current");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(fixture, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const client = createEleringClient({
      fetch: fetchFn,
      baseUrl: "https://example.test/api/",
    });
    const slot = await client.getCurrentPrice("EE");

    expect(slot.timestamp).toBeTypeOf("number");
    expect(slot.price).toBeTypeOf("number");
  });

  it("parses getPrices from a recorded full-day Elering fixture", async () => {
    const fixture = readFixture("prices-day.json");
    const start = new Date("2026-11-27T22:00:00.000Z");
    const end = new Date("2026-11-28T21:45:00.000Z");
    const fetchFn = makeFakeFetch((url) => {
      const parsed = new URL(url);
      expect(parsed.pathname).toBe("/api/nps/price");
      expect(parsed.searchParams.get("start")).toBe("2026-11-27T22:00:00.000Z");
      expect(parsed.searchParams.get("end")).toBe("2026-11-28T21:45:00.000Z");
      return new Response(fixture, { status: 200 });
    });

    const client = createEleringClient({
      fetch: fetchFn,
      baseUrl: "https://example.test/api",
    });
    const prices = await client.getPrices(start, end);

    expect(prices.ee).toHaveLength(96);
    expect(prices.fi).toHaveLength(96);
    expect(prices.lv).toHaveLength(96);
    expect(prices.lt).toHaveLength(96);
  });

  it("parses BAD_REQUEST JSON error responses into EleringError", async () => {
    const fixture = readFixture("error-bad-request.json");
    const fetchFn = makeFakeFetch(() => new Response(fixture, { status: 400 }));
    const client = createEleringClient({ fetch: fetchFn, baseUrl: "https://example.test/api" });

    let caught: unknown;
    try {
      await client.getPrices(
        new Date("2025-01-01T00:00:00.000Z"),
        new Date("2026-11-28T00:00:00.000Z"),
      );
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(EleringError);
    if (caught instanceof EleringError) {
      expect(caught.status).toBe(400);
      expect(caught.messages).toEqual(["Maximum period is 1 year"]);
      expect(caught.url).toContain("/nps/price?");
    }
  });

  it("handles non-JSON HTTP error responses", async () => {
    const fetchFn = makeFakeFetch(
      () => new Response("Service Unavailable", { status: 503, statusText: "Service Unavailable" }),
    );
    const client = createEleringClient({ fetch: fetchFn, baseUrl: "https://example.test/api" });

    await expect(client.getCurrentPrice("FI")).rejects.toMatchObject({
      name: "EleringError",
      status: 503,
      messages: ["Service Unavailable"],
    });
  });

  it("throws EleringError when success is false", async () => {
    const fetchFn = makeFakeFetch(
      () =>
        new Response(JSON.stringify({ success: false, messages: ["Upstream unavailable"] }), {
          status: 200,
        }),
    );
    const client = createEleringClient({ fetch: fetchFn, baseUrl: "https://example.test/api" });

    await expect(client.getCurrentPrice("EE")).rejects.toMatchObject({
      name: "EleringError",
      status: 200,
      messages: ["Upstream unavailable"],
    });
  });

  it("throws EleringError with zod issues when response fails schema validation", async () => {
    const fetchFn = makeFakeFetch(
      () =>
        new Response(JSON.stringify({ success: true, data: [{ timestamp: "bad", price: null }] }), {
          status: 200,
        }),
    );
    const client = createEleringClient({ fetch: fetchFn, baseUrl: "https://example.test/api" });

    let caught: unknown;
    try {
      await client.getCurrentPrice("EE");
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(EleringError);
    if (caught instanceof EleringError) {
      expect(caught.status).toBe(200);
      expect(caught.messages.some((m) => m.includes("timestamp"))).toBe(true);
    }
  });

  it("throws EleringError when current price data array is empty", async () => {
    const fetchFn = makeFakeFetch(
      () => new Response(JSON.stringify({ success: true, data: [] }), { status: 200 }),
    );
    const client = createEleringClient({ fetch: fetchFn, baseUrl: "https://example.test/api" });

    await expect(client.getCurrentPrice("LV")).rejects.toMatchObject({
      name: "EleringError",
      status: 200,
      messages: ["No current price slot returned for area LV"],
    });
  });

  it("throws EleringError when 200 response body is not valid JSON", async () => {
    const fetchFn = makeFakeFetch(() => new Response("<html>oops</html>", { status: 200 }));
    const client = createEleringClient({ fetch: fetchFn, baseUrl: "https://example.test/api" });

    await expect(client.getCurrentPrice("LT")).rejects.toMatchObject({
      name: "EleringError",
      status: 200,
      messages: ["Response body is not valid JSON"],
    });
  });

  it("wraps fetch rejections and timeouts into EleringError", async () => {
    const fetchFn = makeFakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    const client = createEleringClient({ fetch: fetchFn, baseUrl: "https://example.test/api" });

    await expect(client.getCurrentPrice("EE")).rejects.toMatchObject({
      name: "EleringError",
      status: undefined,
      messages: ["Request failed: fetch failed"],
    });
  });

  it("wraps body-read failures on 200 responses as read failures instead of JSON errors", async () => {
    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("connection reset while reading body"));
      },
    });
    const fetchFn = makeFakeFetch(() => new Response(brokenStream, { status: 200 }));
    const client = createEleringClient({ fetch: fetchFn, baseUrl: "https://example.test/api" });

    await expect(client.getCurrentPrice("EE")).rejects.toMatchObject({
      name: "EleringError",
      status: 200,
      messages: ["Failed to read response body: connection reset while reading body"],
    });
  });

  it("wraps body-read failures on non-2xx responses into EleringError", async () => {
    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("timeout reading error body"));
      },
    });
    const fetchFn = makeFakeFetch(() => new Response(brokenStream, { status: 502 }));
    const client = createEleringClient({ fetch: fetchFn, baseUrl: "https://example.test/api" });

    await expect(client.getCurrentPrice("EE")).rejects.toMatchObject({
      name: "EleringError",
      status: 502,
      messages: ["Failed to read response body: timeout reading error body"],
    });
  });
});
