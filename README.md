# electricity-mcp

An MCP (Model Context Protocol) server over stdio that exposes Nord Pool day-ahead electricity prices for the Baltic and Finnish bidding zones (`EE`, `FI`, `LV`, `LT`).

Ask an AI assistant questions like:

- "What does electricity cost right now in Estonia?"
- "Show me tomorrow's prices in Finland."
- "When is the cheapest 3-hour window tonight to charge the car?"

## Tools

All tools accept `area` (`EE` | `FI` | `LV` | `LT`, defaulting to `EE`) and return both a human-readable text summary and `structuredContent` matching a declared `outputSchema`.

- **`get_current_price`** - Returns the current 15-minute price slot (`start`, `startLocal`, `slotEnd`, `slotEndLocal`, `eurPerMwh`, `centsPerKwh`).
- **`get_prices`** - Returns 15-minute price slots and summary statistics (`min`, `max`, `average`, `count`, `expectedCount`, `complete`) for an ISO-8601 time range up to 7 days. Defaults to the start of today through the end of tomorrow in the area's local timezone (`Europe/Tallinn` for `EE`/`LV`/`LT`, `Europe/Helsinki` for `FI`). Reports missing slots when tomorrow's prices are not published yet.
- **`find_cheapest_window`** - Finds the cheapest contiguous window of `durationMinutes` (15 to 1440, multiple of 15) within a time range (defaults to now through the last published slot). Never spans gaps in data; returns `found: false` with an explanation if not enough published data fits.

## Data source and attribution

Price data is fetched from the public [Elering dashboard API](https://dashboard.elering.ee/) (`https://dashboard.elering.ee/api`), which publishes Nord Pool day-ahead market prices at 15-minute resolution. No API key is required.

Day-ahead prices for the next calendar day are normally published around 13:00 CET.

## Units and exclusions

- Prices are reported in both **EUR/MWh** (raw exchange unit) and **c/kWh** (`EUR/MWh / 10`, rounded to 3 decimal places).
- Prices can be negative.
- **Excluded:** All prices are raw Nord Pool exchange prices only. They exclude VAT, network/transmission fees, renewable energy charges, and retailer margins.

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
pnpm lint        # ESLint (strict type-checked, zero warnings)
pnpm typecheck   # TypeScript check across src/ and test/
pnpm test        # Unit tests + stdio E2E tests against local fake server (no network)
pnpm test:live   # Live stdio E2E tests against dashboard.elering.ee
pnpm build       # Compile TypeScript to dist/
```

## Add to Claude Code

After building, register the server with Claude Code using the absolute path to `dist/index.js`:

```bash
claude mcp add electricity -- node /abs/path/dist/index.js
```
