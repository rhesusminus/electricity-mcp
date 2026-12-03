# electricity-mcp

An MCP (Model Context Protocol) server over stdio that exposes Nord Pool day-ahead electricity prices for Finland (`FI`, `Europe/Helsinki`) and historical Finnish electricity contract backtesting against metered consumption CSVs.

Ask an AI assistant questions like:

- "What does electricity cost right now in Finland?"
- "Show me tomorrow's electricity prices."
- "When is the cheapest 3-hour window tonight to charge the car?"
- "Which months do my Fingrid OmaDatahub CSV exports cover, and what is missing?"
- "Compare my current Finnish spot contract against this fixed-price offer over the last 12 months."

## Tools

All tools operate on Finland (`FI`, `Europe/Helsinki`) with no `area` parameter, and return both a human-readable text summary and `structuredContent` matching a declared `outputSchema`.

### Spot price tools

These three tools report raw Nord Pool `FI` exchange prices only. Slots are 15-minute from `2025-10-01` (`2025-09-30T22:00:00Z`) onward and hourly before that; every formatted slot includes `durationMinutes` (`15` or `60`).

- **`get_current_price`** - Takes no arguments and returns the current `FI` price slot (`start`, `startLocal`, `durationMinutes`, `slotEnd`, `slotEndLocal`, `eurPerMwh`, `centsPerKwh`), using the real slot length for `slotEnd`.
- **`get_prices`** - Returns `FI` price slots and summary statistics (`min`, `max`, `average`, `count`, `expectedCount`, `complete`) for an ISO-8601 time range up to 7 days. Defaults to the start of today through the end of tomorrow in `Europe/Helsinki`. Expected slot counts and published coverage respect both pre-switch hourly slots and post-switch 15-minute slots, and missing slots are reported when tomorrow's prices are not published yet.
- **`find_cheapest_window`** - Finds the cheapest contiguous window of `durationMinutes` (15 to 1440, multiple of 15) within a time range (defaults to now through the last published slot). Pre-2025-10-01 hourly slots are expanded into four 15-minute slots at the same price before searching, and the text output notes when hourly prices were included. Never spans gaps in data; returns `found: false` with an explanation if not enough published data fits.

### Finnish consumption and contract backtest tools

These two tools operate on metered consumption exported from Fingrid's [OmaDatahub](https://oma.datahub.fi/) customer portal. Contract comparisons (`compare_contracts`) are **historical backtests only** (what each contract would have cost over a past period, not a forecast).

**Privacy:** Both tools validate that all CSV files come from the same metering point, and never return the metering point ID in tool output or error messages.

- **`summarize_consumption`** - Reads 1 to 50 absolute `.csv` paths (max 50 MB each) from the same metering point, merges and deduplicates `PT15M` and/or `PT1H` rows, and reports:
  - coverage start/end in ISO UTC and `Europe/Helsinki` local time
  - resolutions seen and total kWh
  - per-month kWh and completeness across Helsinki calendar months (so you can see what months are incomplete or still missing)
  - merged missing-interval gaps inside coverage (up to 20 listed, plus total count)
  - counts of non-`OK` quality rows by code
  - Makes no HTTP calls.
- **`compare_contracts`** - Backtests 1 to 10 Finnish electricity contracts (`spot` with margin + monthly fee, or `fixed` with c/kWh + monthly fee) against the consumption CSVs over the full coverage or an explicit sub-range (up to 731 days, e.g. a single past bill period to verify accuracy).
  - Ranks contracts cheapest first with total EUR, energy EUR, prorated monthly fees EUR, effective c/kWh, monthly breakdown, and (when one contract sets `isCurrent: true`) differences vs current plus yearly-equivalent difference (the text line for the `[current]` contract omits the redundant `vs current` suffix).
  - Fetches `FI` spot prices from Elering only when at least one `spot` contract is included, one Helsinki calendar month per API request, sequentially (finished UTC days are served from the local [price cache](#price-cache) after the first fetch). Handles both pre-switch hourly `FI` prices and post-switch 15-minute `FI` prices via time-weighted overlap averaging.
  - Missing spot prices fail the call rather than estimating.
  - Emits warnings for:
    - consumption gaps inside the selected range (priced as zero use, noting that monthly fees still count for the whole range so effective c/kWh is overstated)
    - non-`OK` quality rows inside the selected range
    - short periods under 360 days when `isCurrent: true` is set (noting that yearly equivalents scale linearly to 365 days and seasonal use/prices make them a rough guide only)

## Data sources and attribution

- **Spot prices:** Fetched from the public [Elering dashboard API](https://dashboard.elering.ee/) (`https://dashboard.elering.ee/api`), which publishes Nord Pool day-ahead market prices. No API key is required. Day-ahead prices for the next calendar day are normally published around 13:00 CET. Transient Elering failures (network errors, timeouts, HTTP 429, or 5xx responses) are retried once after 500 ms; other 4xx responses and invalid JSON/schema payloads are not retried.
- **Metered consumption (Finland):** Semicolon-delimited CSV exports from Fingrid's [OmaDatahub](https://oma.datahub.fi/) portal using the **Finnish language setting** (`Mittauspisteen tunnus;Tuotteen tyyppi;Resoluutio;Yksikkötyyppi;Lukeman tyyppi;Alkuaika;Määrä;Laatu`). Both decimal commas and decimal points, UTF-8 BOM, CRLF/LF line endings, and mixed `PT15M`/`PT1H` resolutions are accepted.
  - **Overlapping exports:** When two files share an interval with the same start and duration but different kWh values, an `OK` reading supersedes a non-`OK` estimate (such as `ARV`); two differing `OK` rows or two differing non-`OK` rows still fail as a conflict.
  - **Negative quantities:** Negative kWh values are rejected with an error because only consumption exports are supported (not production/export data).

## Price cache

Finished UTC days whose `FI` day-ahead prices are complete are cached on disk as `<cache-dir>/prices/YYYY-MM-DD.json` (cache format version 2, storing `FI` slots only), so past days are fetched from Elering once and reused across calls and sessions. Consecutive cache misses are fetched in runs of up to 32 UTC days so a cold Helsinki calendar month fits in a single request. Legacy version 1 cache files fail validation, count as misses, and are overwritten automatically. The current UTC day, future days, incomplete days, and `get_current_price` are never cached and always come from the network.

The cache directory is resolved in this order:

1. `ELECTRICITY_MCP_CACHE_DIR`, if set (must be an absolute path; a relative path causes the server to exit on startup).
2. `$XDG_CACHE_HOME/electricity-mcp`, if `XDG_CACHE_HOME` is set and absolute.
3. `~/.cache/electricity-mcp`.

The cache is safe to delete at any time; missing or corrupted files are simply fetched from Elering again. Cache write failures never fail a tool call.

## Units, VAT, and exclusions

- **Raw spot tools (`get_current_price`, `get_prices`, `find_cheapest_window`):** Prices are reported in both **EUR/MWh** and **c/kWh** (`EUR/MWh / 10`, rounded to 3 decimal places) and can be negative. They are raw Nord Pool exchange prices only and **exclude VAT, network/transmission fees, renewable energy charges, and retailer margins**.
- **Contract backtest (`compare_contracts`):**
  - **Backtest only:** Evaluates past metered usage against past Nord Pool `FI` prices. It does not forecast future bills or prices.
  - **Supported contract types:** Spot + margin and flat fixed price only. Day/night, seasonal, promotions, capped spot, and consumption-effect hybrids are out of scope.
  - **VAT re-basing (Finland, vero.fi):** All contract inputs (`marginCentsPerKwh`, `priceCentsPerKwh`, `monthlyFeeEur`) are treated as quoted **including today's Finnish VAT** (matching consumer offers), converted to an ex-VAT base (`input / (1 + currentVatRate)`), and re-based to the historical Finnish electricity VAT rate for each delivery date (or delivery month for standing fees) in `Europe/Helsinki`. Raw Nord Pool `FI` spot prices receive the same historical delivery VAT:
    - until `2022-11-30`: 24%
    - `2022-12-01` to `2023-04-30`: 10% (temporary cut)
    - `2023-05-01` to `2024-08-31`: 24%
    - from `2024-09-01`: 25.5%
    - Negative spot prices receive the same VAT multiplier (VAT is netted at invoice level, increasing the credit).
  - **Excluded:** Distribution network fees and electricity tax are excluded because they are identical regardless of electricity retailer and do not change the contract ranking.

## Requirements

- Node.js 26+ (see `.nvmrc`)
- pnpm (`pnpm@12.23.0`)

## Install and build

```bash
pnpm install
pnpm build
```

## Development and testing

```bash
pnpm lint        # Biome lint, format and import-order check (zero warnings)
pnpm format      # Apply Biome formatting and safe fixes
pnpm typecheck   # TypeScript check across src/ and test/
pnpm test        # Unit tests + stdio E2E tests against local fake server (no network)
pnpm test:live   # Live stdio E2E tests against dashboard.elering.ee
pnpm build       # Compile TypeScript to dist/
```

`pnpm install` sets up a husky pre-commit hook that runs `biome check --write` on staged files through lint-staged. Formatting and safe fixes are applied to the commit automatically, and remaining lint errors block it.

## Add to Claude Code

After building, register the server with Claude Code using the absolute path to `dist/index.js`:

```bash
claude mcp add electricity -- node /abs/path/to/electricity-mcp/dist/index.js
```
