# Plan 0001: Initial implementation of electricity-mcp

## Goal

A working MCP server (stdio transport) that lets an AI assistant answer questions like
"what does electricity cost right now in Estonia?", "show me tomorrow's prices" and
"when is the cheapest 3-hour window tonight to charge the car?". Data comes from the
Elering dashboard API (Nord Pool day-ahead prices for the Baltic and Finnish bidding zones).

The project is TypeScript on Node 26, managed with **pnpm**. Plain `npm` does not work in the
dev sandbox, so never use it (or `npx`); use `pnpm` and `pnpm exec` / `pnpm dlx`.

Follow `~/standards/CODING_STANDARDS.md` throughout. The rule IDs below (STY-*, BND-*, ...) refer to it.

## Out of scope for this plan

- HTTP / SSE transport (stdio only for now).
- Grid balance, system production/consumption, imbalance prices (`/api/system`, `/api/balance`).
  They exist and can be a later plan.
- Network fees, VAT and retail margins. We report the raw exchange price only and say so in
  tool descriptions.
- Publishing to the npm registry.

## Elering API facts (verified 2026-11-28)

Base URL: `https://dashboard.elering.ee/api`. No auth. All responses are JSON.

| Endpoint | Returns |
| --- | --- |
| `GET /nps/price/{AREA}/current` | `{"success":true,"data":[{"timestamp":1795828500,"price":110.89}]}`, the current 15-min slot |
| `GET /nps/price/{AREA}/latest` | Same shape, the **last published** slot (usually tomorrow ~23:45 local), not the current one |
| `GET /nps/price?start=<ISO>&end=<ISO>` | `{"success":true,"data":{"ee":[...],"fi":[...],"lv":[...],"lt":[...]}}`, all four areas at once |

- `AREA` is one of `EE`, `FI`, `LV`, `LT` (uppercase in the path). The range endpoint uses lowercase keys.
- `timestamp` is Unix **seconds** (UTC) marking the **start** of the slot.
- `price` is **EUR/MWh**, and can be negative.
- Resolution is **15 minutes** (Nord Pool moved to 15-min MTU in 2025). Don't assume hourly.
- `start`/`end` are ISO-8601 with zone, e.g. `2026-11-27T22:00:00.000Z`. The end is inclusive
  of the slot starting at `end`. The implementer should confirm this with a live call and document it in code.
- Errors are HTTP 400 with `{"status":"BAD_REQUEST","messages":["..."]}`. Seen:
  unknown area, unparseable date, `"Maximum period is 1 year"`.
- A reversed range (`start > end`) returns **200 with empty arrays**, not an error. We have
  to catch this ourselves (BND-2).
- Day-ahead prices for tomorrow normally appear around 13:00 CET. Before that, ranges that reach
  into tomorrow come back short. Tools must report what's missing, not pretend it's complete.

## Tech stack

Pin exact versions in `package.json` (no `^`/`~`). Skip any release younger than 14 days. At the time
of writing that rules out vitest 5.1.2 and eslint 10.16.0, so take the previous patch/minor.

- Runtime: Node 26 (`"engines": {"node": ">=26"}`, `.nvmrc` with `26`), ESM (`"type": "module"`).
  `@types/node` on the 26.x line to match.
- `@modelcontextprotocol/sdk` 1.x: use `McpServer` + `StdioServerTransport`, register tools with `registerTool`.
- `zod` 4.x for tool input schemas **and** for parsing Elering responses (BND-1: responses are `unknown` until parsed).
- `typescript` (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `module`/`moduleResolution` `NodeNext`).
- `vitest` for tests.
- `eslint` + `typescript-eslint` (strict-type-checked preset, `no-explicit-any` as error) and `prettier`.
- Use the built-in `fetch` and `Intl`/`Temporal`-free date math on Unix timestamps. No date library
  unless timezone formatting turns out to need one (`Intl.DateTimeFormat` with `timeZone: "Europe/Tallinn"` should be enough).
- Set `packageManager` in `package.json` to the pnpm version in use (`pnpm -v`).

## Project layout

```
src/
  index.ts              # entry: build server, connect stdio transport
  server.ts             # createServer(deps): McpServer with all tools registered
  elering/
    client.ts           # EleringClient: thin typed HTTP client, injectable fetch
    schemas.ts          # zod schemas for Elering responses
    errors.ts           # EleringError (status, messages, url)
  prices/
    areas.ts            # Area type + list, single source of truth (SRC-1)
    range.ts            # shared input validation for time ranges (SRC-2)
    cheapest-window.ts  # pure algorithm, no I/O
    format.ts           # EUR/MWh -> c/kWh, local time formatting
  tools/
    get-current-price.ts
    get-prices.ts
    find-cheapest-window.ts
test/
  ... mirrors src, plus e2e/
docs/plans/
```

Each tool file exports one `register...(server, deps)` function (named exports, STY-5).

## Tools

All tools take `area` as an enum `EE | FI | LV | LT` defaulting to `EE`. They return both a short
human-readable `text` content block and `structuredContent` matching a declared `outputSchema`.
Each slot is reported as
`{ start: ISO-UTC, startLocal: "2026-11-28 00:15" (Europe/Tallinn for EE/LV/LT, Europe/Helsinki for FI), eurPerMwh, centsPerKwh }`.
`centsPerKwh = eurPerMwh / 10`, rounded to 3 decimals. Every tool description says the price
excludes VAT, network fees and retailer margin.

### 1. `get_current_price`
- Input: `{ area? }`
- Calls `/nps/price/{AREA}/current`.
- Output: the current slot plus `slotEnd` (start + 15 min).

### 2. `get_prices`
- Input: `{ area?, start?, end? }` (ISO-8601 strings). Defaults: start of today to end of tomorrow,
  local time of the area.
- Validation (shared in `range.ts`, used by every tool that takes a range): parseable, `start < end`,
  span at most 7 days for this tool (keeps responses small for the LLM; the API allows 1 year).
  Reject before any HTTP call (BND-2) with a clear message.
- Calls `/nps/price`, picks the area's array.
- Output: `slots[]`, plus a summary `{ min, max, average, count, expectedCount, complete }`, where
  `complete` is `count === expectedCount`. If tomorrow isn't published yet, the text says so.

### 3. `find_cheapest_window`
- Input: `{ area?, durationMinutes (15..1440, multiple of 15), start?, end? }`. Defaults: from now to
  the last published slot.
- Algorithm in `cheapest-window.ts` (pure, fully unit-tested): sliding window over contiguous
  15-min slots, minimise the average price. If slots are missing, a window can't span the gap.
- Output: `{ windowStart, windowEnd, averageEurPerMwh, averageCentsPerKwh, slots[] }`, or a
  clear "not enough published data in range" result (not an exception) when no window fits.

## Elering client

- `createEleringClient({ fetch = globalThis.fetch, baseUrl, timeoutMs = 10_000 })`.
- Methods: `getCurrentPrice(area)`, `getPrices(start: Date, end: Date)`.
- Uses `AbortSignal.timeout`. On non-2xx, parse the `BAD_REQUEST` body if possible and throw
  `EleringError` with status, messages and URL. On a body that fails the zod schema, throw
  `EleringError` with the zod issues (never return unvalidated data, BND-1).
- Treat `success: false` as an error too.
- No retries or caching in this plan. Add them later only if real usage shows the need.

Tool handlers catch `EleringError` and return `isError: true` with a message the LLM can act on.
Anything else propagates (STY-7: no empty catch, no swallowing).

## Steps

Work in this order and commit after each step (`feat: ...`, `chore: ...`). Don't add co-author
lines to commits.

1. **Scaffold.** `pnpm init`, `package.json` fields above, `tsconfig.json`, `eslint.config.js`,
   `.prettierrc`, `.gitignore` (`node_modules`, `dist`, `coverage`), `.nvmrc`.
   Scripts: `build` (`tsc`), `dev` (`tsx src/index.ts`), `start` (`node dist/index.js`),
   `lint`, `format`, `typecheck`, `test`, `test:live`. Add a `bin` entry pointing to `dist/index.js`
   with a `#!/usr/bin/env node` shebang.
2. **Areas, schemas, client.** Including unit tests with a fake `fetch`. Record real response bodies
   as fixtures in `test/fixtures/` (fetch them once with `curl`, don't hand-write them).
3. **Range validation and formatting.** Unit tests cover DST boundaries: 2027-03-28 (23-hour day,
   92 slots) and 2026-10-25 (25-hour day, 100 slots) for `expectedCount`.
4. **Server with `get_current_price`.** Then the e2e test (below) for this one tool, so the full
   path works before more tools are added.
5. **`get_prices`.**
6. **`cheapest-window.ts` + `find_cheapest_window`.** Algorithm tests: single cheapest slot,
   tie-breaking (earliest wins), negative prices, gaps in data, duration longer than data.
7. **README.** What it does, data source and attribution to Elering, units and what's excluded,
   install/build, and how to add it to Claude Code:
   `claude mcp add electricity -- node /abs/path/dist/index.js`.

## Testing

- **Unit** (`pnpm test`): no network. Fake `fetch` plus recorded fixtures.
- **E2E** (`test/e2e/`, part of `pnpm test`): spawn the built server via the SDK `Client` +
  `StdioClientTransport`, list tools and check their schemas, and call each tool. Point the server at a
  local fake Elering via an `ELERING_BASE_URL` env var (a small `node:http` server in the test
  serving the fixtures). This tests the real stdio protocol path without the network.
- **Live** (`pnpm test:live`, separate vitest project, not in default `test`): the same e2e calls
  against the real API, asserting shapes only, not values. This is the check that our assumptions
  about Elering still hold.
- Finally, do a manual check the way a user would: register the server with
  `claude mcp add`, then in a Claude Code session ask "what's the electricity price in Estonia right
  now?" and "cheapest 2 hours tonight in Finland?". Confirm the answers match
  `curl https://dashboard.elering.ee/api/nps/price/EE/current`.

## Definition of done

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:live` and `pnpm build` all pass with zero
  warnings.
- No `any`, no unexplained `as` casts, no default exports, no empty catches.
- The manual check above works, and its output reads well: sensible rounding, local times labelled with timezone.

## Sandbox notes for the implementer

- Network is allow-listed: `registry.npmjs.org`, `github.com`, `api.github.com` and
  `dashboard.elering.ee` work. Everything else fails silently (curl gives HTTP code `000`).
- `npm`/`npx` can't write `~/.npm`, so use pnpm only.
- Node 26 must be installed **outside** the sandbox (`nvm install 26`). `~/.nvm` is read-only
  inside it and `nodejs.org` is not allow-listed. Check `node -v` before starting; if it isn't 26,
  stop and ask the user rather than working on another version.
- `rm`, `mv`, `cp`, `chmod` and `xargs` are blocked in the shell. Use file tools, and
  `node -e` with `fs` if you really need to delete or move something.
