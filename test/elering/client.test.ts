import { describe, expect, it, vi } from "vitest";
import { createEleringClient } from "../../src/elering/client.js";
import { EleringError } from "../../src/elering/errors.js";
import { readFixture } from "../helpers/fixtures.js";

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
    const fixture = readFixture("current-fi.json");
    const fetchFn = makeFakeFetch((url, init) => {
      expect(url).toBe("https://example.test/api/nps/price/FI/current");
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
    const slot = await client.getCurrentPrice();

    expect(slot.timestamp).toBeTypeOf("number");
    expect(slot.price).toBeTypeOf("number");
  });

  it("parses getPrices from a recorded full-day Elering fixture and ignores non-FI area keys", async () => {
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
    const slots = await client.getPrices(start, end);

    expect(slots).toHaveLength(96);
    expect(slots[0]?.timestamp).toBeTypeOf("number");
    expect(slots[0]?.price).toBeTypeOf("number");
  });

  it("accepts getPrices responses containing only fi or malformed extra area keys", async () => {
    const fetchFn = makeFakeFetch(
      () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              fi: [{ timestamp: 1795824000, price: 42.5 }],
              ee: "ignored",
              lv: null,
            },
          }),
          { status: 200 },
        ),
    );
    const client = createEleringClient({ fetch: fetchFn, baseUrl: "https://example.test/api" });
    const slots = await client.getPrices(
      new Date("2026-11-28T00:00:00.000Z"),
      new Date("2026-11-28T00:15:00.000Z"),
    );

    expect(slots).toEqual([{ timestamp: 1795824000, price: 42.5 }]);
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
    const client = createEleringClient({
      fetch: fetchFn,
      baseUrl: "https://example.test/api",
      retryDelayMs: 0,
    });

    await expect(client.getCurrentPrice()).rejects.toMatchObject({
      name: "EleringError",
      status: 503,
      messages: ["Service Unavailable"],
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("retries once on transient 503, 429, or network errors and succeeds when the retry succeeds", async () => {
    const fixture = readFixture("current-fi.json");
    let calls = 0;
    const fetch503ThenOk = makeFakeFetch(() => {
      calls += 1;
      if (calls === 1) {
        return new Response("Service Unavailable", { status: 503 });
      }
      return new Response(fixture, { status: 200 });
    });
    const client503 = createEleringClient({
      fetch: fetch503ThenOk,
      baseUrl: "https://example.test/api",
      retryDelayMs: 0,
    });
    const slot503 = await client503.getCurrentPrice();
    expect(slot503.price).toBeTypeOf("number");
    expect(fetch503ThenOk).toHaveBeenCalledTimes(2);

    let calls429 = 0;
    const fetch429ThenOk = makeFakeFetch(() => {
      calls429 += 1;
      if (calls429 === 1) {
        return new Response("Too Many Requests", { status: 429 });
      }
      return new Response(fixture, { status: 200 });
    });
    const client429 = createEleringClient({
      fetch: fetch429ThenOk,
      baseUrl: "https://example.test/api",
      retryDelayMs: 0,
    });
    const slot429 = await client429.getCurrentPrice();
    expect(slot429.price).toBeTypeOf("number");
    expect(fetch429ThenOk).toHaveBeenCalledTimes(2);

    let netCalls = 0;
    const fetchNetThenOk = makeFakeFetch(() => {
      netCalls += 1;
      if (netCalls === 1) {
        throw new TypeError("fetch failed");
      }
      return new Response(fixture, { status: 200 });
    });
    const clientNet = createEleringClient({
      fetch: fetchNetThenOk,
      baseUrl: "https://example.test/api",
      retryDelayMs: 0,
    });
    const slotNet = await clientNet.getCurrentPrice();
    expect(slotNet.price).toBeTypeOf("number");
    expect(fetchNetThenOk).toHaveBeenCalledTimes(2);
  });

  it("does not retry on 400 responses, invalid JSON, or schema errors", async () => {
    const fetch400 = makeFakeFetch(
      () => new Response(readFixture("error-bad-request.json"), { status: 400 }),
    );
    const client400 = createEleringClient({
      fetch: fetch400,
      baseUrl: "https://example.test/api",
      retryDelayMs: 0,
    });
    await expect(client400.getCurrentPrice()).rejects.toBeInstanceOf(EleringError);
    expect(fetch400).toHaveBeenCalledTimes(1);

    const fetchBadJson = makeFakeFetch(() => new Response("<html>oops</html>", { status: 200 }));
    const clientBadJson = createEleringClient({
      fetch: fetchBadJson,
      baseUrl: "https://example.test/api",
      retryDelayMs: 0,
    });
    await expect(clientBadJson.getCurrentPrice()).rejects.toBeInstanceOf(EleringError);
    expect(fetchBadJson).toHaveBeenCalledTimes(1);

    const fetchBadSchema = makeFakeFetch(
      () => new Response(JSON.stringify({ success: true, data: "wrong" }), { status: 200 }),
    );
    const clientBadSchema = createEleringClient({
      fetch: fetchBadSchema,
      baseUrl: "https://example.test/api",
      retryDelayMs: 0,
    });
    await expect(clientBadSchema.getCurrentPrice()).rejects.toBeInstanceOf(EleringError);
    expect(fetchBadSchema).toHaveBeenCalledTimes(1);
  });

  it("throws EleringError when success is false", async () => {
    const fetchFn = makeFakeFetch(
      () =>
        new Response(JSON.stringify({ success: false, messages: ["Upstream unavailable"] }), {
          status: 200,
        }),
    );
    const client = createEleringClient({ fetch: fetchFn, baseUrl: "https://example.test/api" });

    await expect(client.getCurrentPrice()).rejects.toMatchObject({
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
      await client.getCurrentPrice();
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

    await expect(client.getCurrentPrice()).rejects.toMatchObject({
      name: "EleringError",
      status: 200,
      messages: ["No current price slot returned for Finland (FI)"],
    });
  });

  it("throws EleringError when 200 response body is not valid JSON", async () => {
    const fetchFn = makeFakeFetch(() => new Response("<html>oops</html>", { status: 200 }));
    const client = createEleringClient({ fetch: fetchFn, baseUrl: "https://example.test/api" });

    await expect(client.getCurrentPrice()).rejects.toMatchObject({
      name: "EleringError",
      status: 200,
      messages: ["Response body is not valid JSON"],
    });
  });

  it("wraps fetch rejections and timeouts into EleringError", async () => {
    const fetchFn = makeFakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    const client = createEleringClient({
      fetch: fetchFn,
      baseUrl: "https://example.test/api",
      retryDelayMs: 0,
    });

    await expect(client.getCurrentPrice()).rejects.toMatchObject({
      name: "EleringError",
      status: undefined,
      messages: ["Request failed: fetch failed"],
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("wraps body-read failures on 200 responses as read failures instead of JSON errors", async () => {
    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("connection reset while reading body"));
      },
    });
    const fetchFn = makeFakeFetch(() => new Response(brokenStream, { status: 200 }));
    const client = createEleringClient({
      fetch: fetchFn,
      baseUrl: "https://example.test/api",
      retryDelayMs: 0,
    });

    await expect(client.getCurrentPrice()).rejects.toMatchObject({
      name: "EleringError",
      status: 200,
      messages: ["Failed to read response body: connection reset while reading body"],
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("wraps body-read failures on non-2xx responses into EleringError", async () => {
    const stderrLines: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    });

    try {
      const fetchFn = makeFakeFetch(() => {
        const brokenStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("timeout reading error body"));
          },
        });
        return new Response(brokenStream, { status: 502 });
      });
      const client = createEleringClient({
        fetch: fetchFn,
        baseUrl: "https://example.test/api",
        retryDelayMs: 0,
      });

      await expect(client.getCurrentPrice()).rejects.toMatchObject({
        name: "EleringError",
        status: 502,
        messages: ["Failed to read response body: timeout reading error body"],
      });
      expect(stderrLines).toEqual([
        "electricity-mcp: failed to cancel retryable response body: timeout reading error body\n",
      ]);
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
