# Plan 0002: Compare electricity contracts against real consumption (Finland)

## Context

electricity-mcp (plan 0001, merged in PR #1) reports raw Nord Pool prices only. The user wants to compare their
current Finnish electricity contract against offers they receive, using their own metered consumption.
They will type offer terms in by hand, and they have two past bills they will give the model as context. They
have Fingrid Datahub CSV exports and will download more. This is a **backtest only**: what each contract would
have cost over a past period. No forecasting.

The result: two new tools. One shows what consumption data the CSVs cover, so the user knows what is still
missing. The other prices any number of contracts over the same past period and ranks them. Pricing a bill's
exact date range must reproduce the energy part of that bill, which is how the user checks the tool is right.

Follow `~/standards/CODING_STANDARDS.md` throughout, as in plan 0001. Use pnpm only (never npm/npx).

## Out of scope

- Forecasting future costs.
- Day/night, seasonal and hybrid (part spot, part fixed) contracts. Only **spot + margin** and **fixed price**.
- Distribution network fees and electricity tax. They are the same whatever retailer is chosen, so they don't
  change the ranking. Tool descriptions and text output say so.
- Reading bills or scraping offers. The model reads the bills; the user types the offers.
- Areas other than FI. The VAT rules below are Finnish.
- Persisting consumption between calls. Each call reads the files it is given.

## Facts (verified 2026-11-28)

### Datahub CSV (real export from the user)

```
Mittauspisteen tunnus;Tuotteen tyyppi;Resoluutio;Yksikkötyyppi;Lukeman tyyppi;Alkuaika;Määrä;Laatu
643000000000000000;8716867000030;PT15M;kWh;BN01;2026-06-30T21:00:00Z;0,177000;OK
643000000000000000;8716867000030;PT15M;kWh;BN01;2026-06-30T21:15:00Z;0,209000;OK
```

(The metering point ID is masked here. The real one is personal data.)

- `;`-delimited, with this exact Finnish header.
- `Määrä` uses a **decimal comma** (`0,177000`). Fingrid's docs say decimal point, so accept both.
- `Alkuaika` is UTC (`Z`) and marks the **start** of the interval. Fingrid does no time conversion in the CSV.
- `Resoluutio` is `PT15M` here. Older data can be `PT1H`, and one file or several files may mix the two.
- `Laatu` is `OK` in the sample. Other values exist (estimated or missing readings) but we haven't seen them.
  Keep the raw value, count the non-`OK` rows and report them. Don't drop the rows.
- The file may start with a UTF-8 BOM and may use CRLF line endings. Handle both.

### Finnish VAT on electricity (vero.fi)

| Delivery date (Europe/Helsinki) | VAT |
| --- | --- |
| until 2022-11-30 | 24% |
| 2022-12-01 to 2023-04-30 | 10% (temporary cut) |
| 2023-05-01 to 2024-08-31 | 24% |
| from 2024-09-01 | 25.5% |

### Elering prices

- `getPrices(start, end)` in `src/elering/client.ts` accepts up to 1 year per call.
- FI prices before Nord Pool's 15-minute switch (2025-10-01) are **hourly** slots. The implementer confirms the
  switch date with a live call and records it in a code comment.
- Prices are EUR/MWh excluding VAT, as in plan 0001.

## Pricing model

Finnish consumer offers quote prices **including VAT**. Inputs follow that:

- `spot`: `{ type: "spot", name, marginCentsPerKwh, monthlyFeeEur }`. The margin can be 0 or negative.
- `fixed`: `{ type: "fixed", name, priceCentsPerKwh, monthlyFeeEur }`.
- Both take an optional `isCurrent: true`. At most one contract may set it.
- All amounts include VAT. They are treated as constant over the whole backtest period.

Cost of one consumption interval of `kWh`, starting at `t`:

- spot: `kWh * spotCentsPerKwh(t) * (1 + VAT(t)) + kWh * marginCentsPerKwh`
- fixed: `kWh * priceCentsPerKwh`

Rules:

- **Spot price for an interval:** the time-weighted average of the Elering slots that overlap it. This covers
  15-minute consumption against hourly prices, and hourly consumption against 15-minute prices.
- **Missing prices:** if any interval lacks price coverage, the call fails with an error naming the first
  uncovered interval. Never estimate a missing price.
- **Negative spot prices** get the same VAT multiplier. VAT is netted at invoice level, so a negative price
  becomes a larger credit. Document this in a comment.
- **Monthly fees:** for each calendar month in Europe/Helsinki, `monthlyFeeEur * daysCovered / daysInMonth`.
- **Rounding:** compute with unrounded values and round only for output, through one helper. EUR gets 2
  decimals and c/kWh gets 3.

## Tools

Both tools take `files: string[]` (1 to 50 absolute paths to `.csv` files). Files are read with
`node:fs/promises`.

- Reject a path that isn't absolute, doesn't end in `.csv`, isn't a regular file or is larger than 50 MB.
  Check before reading.
- Rows from several files are merged and sorted. An exact duplicate interval (same start, same kWh) counts once.
- A duplicate interval with a **different** kWh is an error.
- Files with different metering point IDs are an error, because they are different places.
- **Never put the metering point ID in any tool output or error message.**
- Errors come back as `isError` results through `src/tools/errors.ts`. Add a `ConsumptionError` to the cases it
  maps. Everything else is still rethrown.

### 1. `summarize_consumption`

- Input: `{ files }`.
- No HTTP calls.
- Output:
  - coverage `start`/`end` as ISO UTC plus local Helsinki time
  - the resolutions seen
  - total kWh
  - kWh per month (Helsinki calendar)
  - gaps: missing intervals inside the coverage as merged ranges, at most 20 listed, plus the total count
  - counts of non-`OK` quality rows by value
- The text says plainly which months are complete and which aren't, so the user knows what to download next.

### 2. `compare_contracts`

- Input: `{ files, contracts (1 to 10), start?, end? }`.
- Default range: the full consumption coverage.
- An explicit range must lie inside the coverage; otherwise the error states the coverage. This is how a single
  bill period gets priced.
- Validate the range with `validateTimeRange` from `src/prices/range.ts`, passing `maxSpanMs` for 731 days.
  The 7-day limit only applies to `get_prices`.
- Contract names must be unique.
- Spot prices are fetched only when at least one spot contract is given. Fetch FI prices one Helsinki calendar
  month per call, in order, with no cache. Use the existing client.
- Gaps in consumption inside the range don't fail the call. The result carries a warning with the gap count and
  says they were priced as zero use.
- Output:
  - `period`, `totalKwh`, and `consumptionWeightedSpotCentsPerKwh` including VAT (when spot was fetched)
  - `contracts[]` ranked cheapest first, each with `name`, `type`, `totalEur`, `energyEur`, `monthlyFeesEur`,
    `effectiveCentsPerKwh` (total / kWh) and `months[]` (`month`, `kWh`, `energyEur`, `feesEur`, `totalEur`)
  - when a contract is marked current, `differenceVsCurrentEur` on every contract
  - `warnings[]`
- The text gives a compact ranking with the yearly-equivalent difference against the current contract. It
  states that network fees and electricity tax are excluded and are the same for every retailer.

## Code layout

```
src/consumption/
  datahub-csv.ts       # pure: parse CSV text -> { meteringPointId, rows[] }; no I/O
  load.ts              # read files, validate paths, merge/dedupe, coverage + gaps
  errors.ts            # ConsumptionError
src/contracts/
  schemas.ts           # zod contract input schema (discriminated union on type)
  vat.ts               # FI VAT periods table + vatRateAt(date)
  cost.ts              # pure pricing: intervals + price slots + contracts -> results
src/tools/
  summarize-consumption.ts
  compare-contracts.ts
```

Register both in `src/server.ts` like the existing tools.

**Reuse, don't duplicate:**

- **Elering client:** `createEleringClient`, `getPrices` (`src/elering/client.ts`).
- **Range helpers** (`src/prices/range.ts`): `parseIsoDateTime`, `validateTimeRange`, `RangeValidationError`,
  `getLocalDayStart`, `toInclusiveApiEnd`.
- **Formatting and units** (`src/prices/format.ts`): `getLocalDateTimeParts`, `formatLocalDateTime`,
  `eurPerMwhToCentsPerKwh`.
- **Areas:** `AREA_TIMEZONES.FI` (`src/prices/areas.ts`).
- **Errors:** `toToolErrorResult` (`src/tools/errors.ts`).
- **Tests:** the helpers in `test/helpers/` and `startFakeEleringServer` / `spawnBuiltServer` in
  `test/e2e/helpers.ts`.
- **New shared helper:** if month bucketing in Helsinki time is needed by both tools, write it once in
  `src/prices/format.ts` or `range.ts` and use it in both.

## Steps (commit after each)

1. **CSV parser and loader.** Fixtures in `test/fixtures/datahub/` are built from the real format above with a
   fake metering point ID (`643000000000000000`). Write them by hand from that header. Never copy a user file
   into the repo.
   - Cover: decimal comma and point, BOM and CRLF, `PT1H`, mixed resolutions, non-`OK` quality, exact and
     conflicting duplicates, mismatched metering point IDs, a wrong header, and path validation (relative path,
     wrong extension, directory, too large).
2. **`summarize_consumption` tool** with tool tests and an e2e case.
3. **VAT table and pricing engine.**
   - Unit tests for each VAT boundary (2022-11-30/12-01, 2023-04-30/05-01, 2024-08-31/09-01 in Helsinki time).
   - Hourly price vs 15-minute consumption, and 15-minute price vs hourly consumption.
   - A negative spot price, fee proration across a partial month and a DST month, and a missing price.
   - A hand-computed spot and fixed example checked to the cent.
4. **`compare_contracts` tool.**
   - Extend the fake Elering to serve a multi-month range: add a fixture recorded with `curl` covering at least
     one hourly-era month and one 15-minute-era month for FI.
   - Tool tests: ranking, `isCurrent` difference, the at-most-one-current error, an explicit range outside the
     coverage, fixed-only contracts doing no HTTP call, and a consumption gap producing a warning.
   - An e2e case over stdio.
   - A live test (shapes only) for a short real range.
5. **README.** Document both tools, the CSV source (OmaDatahub export), the VAT assumptions, the exclusions,
   and that it is a backtest.

## Verification

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:live` and `pnpm build` all pass with zero warnings.
- Tests that spawn the server forward the proxy env vars, as the existing `buildSpawnEnv` does.
- **Reviewer check with real data, done by Claude, not agy:**
  1. Run a headless session:
     `claude -p --strict-mcp-config --mcp-config <scratch json> --allowedTools "mcp__electricity__*" -- "<question>" < /dev/null`
     The questions point at the user's real CSV paths, which the user supplies at review time.
  2. Ask it to summarize the user's consumption, then to compare the current contract (terms from a bill)
     against a sample offer.
  3. Price one bill's exact period with the current contract's terms. The energy and fee amount must match
     that bill's retailer part (energy + basic fee, incl. VAT) to within a few cents. If it doesn't, find out
     why before calling it done.
