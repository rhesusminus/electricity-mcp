# Plan 0004: Finland-only scope and review fixes

Branch: `fix/fi-only-review-fixes`. On approval, this plan is copied to `docs/plans/0004-fi-only-review-fixes.md` and
committed on `main`. Then it is handed to `/implement`.

## Context

An external review of the server found real bugs and accuracy problems. The user also decided to narrow the
product to Finland. The Baltic areas (EE, LV, LT) are not needed: `EE` as the default area makes no sense for a
Finnish backtesting tool, and the Baltic areas stop FI days from being cached.

Outcome:

- Every tool works on FI only, and `area` is gone from tool inputs and outputs.
- Dates before 2025-10-01 (hourly prices) work in `get_prices` and `find_cheapest_window`.
- Overlapping OmaDatahub exports merge cleanly when an estimate was later finalized.
- Backtests across VAT changes are fair to fixed contracts as well as spot.
- The README describes the new behaviour.

Follow `~/standards/CODING_STANDARDS.md`, as in plans 0001-0003. Use pnpm only (never npm/npx). No new
dependencies.

## Out of scope

- New contract types: day/night, seasonal, promotions, capped spot and consumption-effect hybrids. These may be
  planned later.
- English or Swedish OmaDatahub headers. Only the error message gets better (step 3).
- Checks on `Tuotteen tyyppi` / `Lukeman tyyppi`. Their codes for production metering points are not verified.
  Negative kWh is rejected instead (step 3).
- The sub-30 s gap schema invariant (review item 7). It can't happen with real data.

## Steps (commit after each; reproduce each bug with a failing test before fixing it)

### 1. FI-only scope

- **Time zone constant.** Delete `src/prices/areas.ts` and `test/prices/areas.test.ts`. Add
  `src/prices/timezone.ts` exporting `HELSINKI_TZ = "Europe/Helsinki"`. Replace the three local
  `const HELSINKI_TZ = AREA_TIMEZONES.FI` copies (`src/contracts/vat.ts`, `src/contracts/cost.ts`,
  `src/tools/compare-contracts.ts`) and every other `AREA_*` use with it.
- **Elering client** (`src/elering/client.ts`, `src/elering/schemas.ts`):
  - `getCurrentPrice()` takes no argument and calls `/nps/price/FI/current`.
  - `getPrices(start, end)` returns `EleringSlot[]` (FI only).
  - The response schema keeps only `fi: z.array(eleringSlotSchema)`. Zod strips the other keys, so Elering may
    keep sending them.
  - Remove `EleringPricesByArea` and `eleringPricesByAreaSchema`.
- **Cache** (`src/elering/cache.ts`):
  - Store `{ version: 2, day, slots: EleringSlot[] }`. Version 1 files fail the schema, so they count as misses
    and get overwritten.
  - Completeness is checked on FI only. Remove `AREA_KEYS`, `mapPricesByArea` and the per-area merge plumbing,
    and simplify to one slot list.
  - Set `MAX_FETCH_RUN_DAYS` to 32 and comment why: a Helsinki calendar month touches 32 UTC days, so one month
    is one request on a cold cache. Update the 31-day split test.
- **Tools** (`get-current-price.ts`, `get-prices.ts`, `find-cheapest-window.ts`, `compare-contracts.ts`):
  - Remove the `area` input and the `area` output field.
  - Default ranges and the published horizon use `HELSINKI_TZ`. `getDefaultPricesRange(now)` and
    `getPublishedHorizonEnd(now)` drop the area parameter, and `formatPriceSlot(slot)` drops it too.
  - Text output says "in Finland (FI)".
  - Tool descriptions say Finland instead of "Baltic or Finnish ... default EE".
- **Tests and fixtures:**
  - Update unit, e2e and live tests.
  - Rename `test/fixtures/current-ee.json` to `current-fi.json`.
  - Drop `error-unknown-area.json` and its test if nothing else needs it.
  - Fixtures that still contain `ee`/`lv`/`lt` keys may stay. Add one client test showing the extra keys are
    ignored.
  - Add a cache test: a day with complete FI data is cached even when the raw Elering response lacks other areas.

### 2. Hourly prices before 2025-10-01 (review item 6)

Reproduce first with an e2e test on the existing hourly fixture `test/fixtures/prices-2025-09-10.json`:

- `get_prices` for that Helsinki day reports `complete: false` with 96 expected slots.
- `find_cheapest_window` with `durationMinutes: 180` returns `found: false`.

Then fix:

- **Shared slot grid.** In `src/elering/slots.ts` add:
  - `listExpectedSlotStartsMs(startMs, endMs)`: the slot starts in `[startMs, endMs)` on Elering's grid. The
    first start is aligned up to the grid of its era: hourly before `ELERING_15M_SWITCH_TIMESTAMP_SECONDS`,
    15-minute after. The walk then uses `eleringSlotDurationMs`.
  - `eleringSlotEndMs(slot)`.

  Reuse `listExpectedSlotStartsMs` in `cache.ts` (replacing `expectedDaySlotTimestamps`) and in
  `countExpectedSlots` (`src/prices/range.ts`).
- **Slot length in the output.** Add `durationMinutes` (60 or 15) to `formattedPriceSlotSchema` /
  `formatPriceSlot` (`src/prices/format.ts`). `get_current_price`'s `slotEnd` and the "Published coverage" end
  in `get-prices.ts` use the real slot length. Change the text "expected 15-minute slots" to "expected price
  slots". Tool descriptions say slots are 15-minute, or hourly before 2025-10-01.
- **`find_cheapest_window`** (`src/prices/cheapest-window.ts`):
  - Before searching, split each hourly slot into four 15-minute slots at the same price
    (`toQuarterHourSlots`). The existing contiguity check and window maths then stay as they are.
  - When the searched data included hourly slots, the text adds: "Prices before 2025-10-01 are hourly; each
    hour's price applies to its four 15-minute slots."
- **Tests:**
  - The reproduction tests now pass (24/24 complete; a 180-minute window is found).
  - Add unit tests for `listExpectedSlotStartsMs`: a pre-switch range, a post-switch range, the switch day
    2025-09-30 UTC (30 slots), and a start that isn't on the grid.
  - Add unit tests for `toQuarterHourSlots`.

### 3. Consumption CSV fixes (review item 5)

- **Estimate finalized later.** In `mergeAndDeduplicateRows` (`src/consumption/load.ts`), when two rows share a
  start and duration but differ in kWh:
  - If exactly one has quality `OK`, keep it.
  - Otherwise throw the existing conflict error.

  Reproduce first with two overlapping fixture CSVs in `summarize_consumption`: one has a row as `ARV`
  0.5 kWh, the other has the same row as `OK` 0.6 kWh. That merge fails today. After the fix, the total uses
  0.6 and there are no non-OK rows.
- **Negative kWh.** `parseKwh` (`src/consumption/datahub-csv.ts`) rejects values below zero:
  `Negative quantity "<v>" on line <n>: only consumption exports are supported (this looks like production or
  export data).` Update `DECIMAL_NUMBER_PATTERN` to match.
- **Header hint.** The existing wrong-header error adds: "Export the CSV from OmaDatahub with the Finnish
  language setting." Extend the `wrong-header.csv` test.

### 4. VAT across rate changes (review item 2)

Today, spot gets the VAT of its delivery date, while margins, fixed prices and fees keep today's 25.5% across
the whole backtest.

- `PriceContractsOptions` (`src/contracts/cost.ts`) gets `quotedAt: Date`. `compare-contracts.ts` passes the
  server's `now`.
- Every contract input is treated as quoted at `vatRateAt(quotedAt)`:
  - Ex-VAT base = input / (1 + quote rate).
  - Energy per interval = `kwh * (spotExVat + marginBase) * (1 + vatRateAtMs(interval.startMs))` for spot, and
    `kwh * priceBase * (1 + rate)` for fixed.
  - Monthly fee per month = `feeBase * (1 + vatRateAtMs(month.window.start))`, prorated as today.
- Every Finnish VAT change so far starts on the 1st of a month. Add a test in `test/contracts/vat.test.ts` that
  asserts this for `FI_VAT_PERIODS`, so a future mid-month change fails loudly instead of mispricing fees.
- Tests:
  - A backtest in January 2023 (10%) prices a fixed 10 c/kWh contract at `10 / 1.255 * 1.10`.
  - A backtest inside 2025 (25.5%) is unchanged.
- Update the `contractInputSchema` descriptions: prices are quoted including today's VAT and are re-based to the
  historical VAT for each delivery date.

### 5. Backtest warnings and output (review items 3, 4 and the current-line nit)

- In `compare-contracts.ts`, when a contract is `isCurrent` and the period is under 360 days, add a warning:
  `Yearly equivalents scale a <N>-day period linearly to 365 days; seasonal use and prices make them a rough
  guide only.`
- Extend the consumption-gap warning: `... priced as zero use (0 kWh). Monthly fees still count for the whole
  range, so effective c/kWh is overstated.`
- Leave out the `| vs current: ...` part of the text line for the `[current]` contract itself.
  `structuredContent` stays as it is.

### 6. Retry transient Elering failures

- In `fetchJson` (`src/elering/client.ts`), retry once on a network error, a timeout, HTTP 429 or a 5xx, after
  `retryDelayMs`.
- Add `retryDelayMs?: number` to `EleringClientOptions` (default 500). Tests pass 0.
- No retry on other 4xx responses, or on JSON or schema errors.
- Tests: one 503 then success gives one result and 2 calls; two 503s throw an `EleringError` after 2 calls; a 400
  makes 1 call.

### 7. Cache `Intl.DateTimeFormat`

`getLocalDateTimeParts` (`src/prices/format.ts`) reuses one formatter per time zone from a module-level `Map`.
The existing tests cover it.

### 8. README and package description

Rewrite the README for the new scope:

- FI only, with no `area` parameter.
- `durationMinutes` on slots, and hourly history before 2025-10-01 (how `find_cheapest_window` treats it).
- The cache holds FI only, cache version 2, and 32-day request runs.
- The CSV merge rule for estimates finalized later, negative kWh rejected, and the Finnish header requirement.
- The VAT re-basing rule.
- The new warnings.
- One retry on transient Elering errors.

Update the `package.json` `description` to say Finland. Don't touch CHANGELOG or generated files.

## Reuse

- `eleringSlotDurationMs`, `ELERING_15M_SWITCH_TIMESTAMP_SECONDS`: `src/elering/slots.ts`.
- `filterSlotsInRange`, `listLocalMonths`, `getLocalMidnight`: `src/prices/range.ts`.
- `vatRateAt`, `vatRateAtMs`, `FI_VAT_PERIODS`: `src/contracts/vat.ts`.
- `findConsumptionGaps`: `src/consumption/load.ts`.
- Test helpers: `test/helpers/`, and `startFakeEleringServer` / `spawnBuiltServer` / `buildSpawnEnv` in
  `test/e2e/helpers.ts`.

## Testing notes

- Tests that spawn the server must keep forwarding the proxy vars (`HTTP(S)_PROXY`, `NO_PROXY`, lowercase
  forms, `NODE_USE_ENV_PROXY`), as `buildSpawnEnv` already does.
- `buildSpawnEnv` already points `ELECTRICITY_MCP_CACHE_DIR` at a temp dir. Keep it that way.
- No new dependencies, so pnpm 12 `allowBuilds` doesn't come into it.

## Verification

- `pnpm lint`, `pnpm typecheck`, `pnpm exec prettier --check .`, `pnpm test`, `pnpm test:live` and
  `pnpm build` all pass with zero warnings.
- **Reviewer check with real data, done by Claude, not agy.** Use a headless session with a fresh
  `ELECTRICITY_MCP_CACHE_DIR`:
  `claude -p --strict-mcp-config --mcp-config <scratch json> --allowedTools "mcp__electricity__*" -- "<question>" < /dev/null`
  1. Price October 2026 with the Vattenfall terms (spot, margin 0.50, fee 2.97, current) against the user's
     real CSV. The total must still be 27.19 EUR, because that month is all at 25.5%. There must be no
     `vs current` text on the current line, and there must be a yearly-equivalent warning.
  2. `get_prices` for 2025-09-10 (Helsinki) reports 24/24 slots, complete, `durationMinutes: 60`.
  3. `find_cheapest_window`, 3 hours, from 2025-09-10T00:00+03:00 to 2025-09-11T00:00+03:00, returns
     `found: true`.
  4. `get_current_price` with no arguments returns an FI slot. The tool list shows no `area` parameter.
  5. The cache files under `prices/` hold only `slots` (FI) and `version: 2`.
