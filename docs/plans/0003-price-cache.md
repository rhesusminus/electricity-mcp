# Plan 0003: Cache past spot prices on disk

## Context

Every price tool call fetches from Elering again, even for past days whose day-ahead prices are final and never
change. A one-year `compare_contracts` backtest makes ~12 HTTP calls, and comparing several offers over the same
year repeats all of them. That is pointless traffic. Plan 0001 deferred caching "until real usage shows the
need"; the user now wants it on principle.

Outcome: past days are fetched from Elering once and then served from a local cache for every later call, in
every session. Today, tomorrow and anything not yet final always come from the network. Tool behaviour and
output stay byte-for-byte the same.

Follow `~/standards/CODING_STANDARDS.md`, as in plans 0001 and 0002. Use pnpm only (never npm/npx). No new
dependencies.

## Out of scope

- DuckDB or any database, and caching consumption CSVs. The user may plan these later.
- Caching `getCurrentPrice`, or caching today/tomorrow with any TTL.
- A disable flag, a size limit or cleanup. The cache is small (~15 KB per day, ~5 MB per year) and the README
  says it is safe to delete.

## Design

**A caching decorator around the existing client.** New `src/elering/cache.ts` exports
`createCachedEleringClient(inner: EleringClient, options: { cacheDir: string; now: () => Date }): EleringClient`.
It implements the same `EleringClient` interface (`src/elering/client.ts`), so no tool changes.
`getCurrentPrice` passes straight through.

**Cache unit: one UTC day, all four areas.** One file per UTC day: `<cacheDir>/prices/YYYY-MM-DD.json`.
UTC days avoid DST entirely and match Elering's UTC timestamps; every tool asks for arbitrary ranges, so a
day is the natural reusable unit. File content:
`{ "version": 1, "day": "YYYY-MM-DD", "data": EleringPricesByArea }` with only that day's slots.

**When a day may be cached** (both must hold):
1. The day is over: `dayEnd <= now()`.
2. It is complete: every area (`ee`, `fi`, `lv`, `lt`) has exactly the expected slot timestamps for the day,
   walking from `dayStart` with `eleringSlotDurationMs` (60 min before the 15-minute switch, 15 min after).
   So a normal day has 96 slots per area, a pre-switch day 24, and the switch day (2025-09-30 UTC) 22 hourly
   plus 8 quarter-hour slots. An incomplete day (missing data, a day before Elering's history) is returned
   but never written, so it is fetched again next time.

**`getPrices(start, end)` flow** (`end` is inclusive, as documented on the interface):
1. List the UTC days that overlap `[start, end]`.
2. For each day that is over, read its cache file. A missing file, unreadable file, bad JSON, wrong `version`
   or `day`, failed `eleringPricesByAreaSchema` parse, or failed completeness check is a miss.
3. Fetch misses from `inner.getPrices` in runs of consecutive days, using whole-day bounds
   (`dayStart` to `dayEnd - 1 ms`) and at most 31 days per request. Write each complete day.
4. Fetch the not-yet-over days (today and later) with one `inner.getPrices` call, from
   `max(start, firstLiveDayStart)` to `end`. Never write them.
5. Merge per area, sort by timestamp and keep only slots with `start <= slot <= end`.

**Key invariant:** for any `(start, end)`, the cached client returns exactly what `inner.getPrices(start, end)`
would. Tests check this directly.

**Writes never fail a call.** Create the directory with `mkdir({ recursive: true })`. Write to a temp file in
the same directory, then `rename`, so two servers (two Claude sessions) can't leave a half-written file. On any
read or write error, carry on with the network data. Report the first write error per process as one line on
stderr (`electricity-mcp: price cache write failed: <message>`). stdout is the MCP channel; never write there.

**Location.** `resolveCacheDir(env)` in `cache.ts`:
1. `ELECTRICITY_MCP_CACHE_DIR`, if set (must be absolute; otherwise exit at startup with a clear error, like
   other fatal startup errors in `src/index.ts`).
2. Else `$XDG_CACHE_HOME/electricity-mcp`, if `XDG_CACHE_HOME` is set and absolute.
3. Else `~/.cache/electricity-mcp` (`os.homedir()`).

**Wiring.** In `src/index.ts`, wrap the client:
`createCachedEleringClient(createEleringClient({ baseUrl }), { cacheDir: resolveCacheDir(process.env), now: () => new Date() })`.
`createServer` and the tools stay unchanged.

**Move the slot-length facts to `src/elering/`.** `FI_15M_SWITCH_TIMESTAMP_SECONDS` and
`eleringSlotDurationMs` are in `src/contracts/cost.ts` but describe Elering data, and the cache now needs them.
Move them (with their verification comment) to a new `src/elering/slots.ts`, and import them in `cost.ts`.
Before relying on them for all four areas, check with a live call that EE, LV and LT switched to 15-minute
slots at the same timestamp as FI, and record the result in the comment. If they differ, stop and report
`status: blocked` with what you found.

## Reuse

- `EleringClient`, `createEleringClient`: `src/elering/client.ts`.
- `eleringPricesByAreaSchema`, `EleringPricesByArea`, `EleringSlot`: `src/elering/schemas.ts`.
- `eleringSlotDurationMs`, `FI_15M_SWITCH_TIMESTAMP_SECONDS`: moved from `src/contracts/cost.ts`.
- `SLOT_DURATION_MS`: `src/prices/format.ts`.
- Tests: `test/helpers/`, and `startFakeEleringServer` / `spawnBuiltServer` / `buildSpawnEnv` in
  `test/e2e/helpers.ts`.

## Steps (commit after each)

1. **Move slot facts.** Create `src/elering/slots.ts`, update imports, and do the live check above. No
   behaviour change; all existing tests pass unchanged.
2. **Cache decorator** in `src/elering/cache.ts`, with unit tests in `test/elering/cache.test.ts`. Use a fake
   inner client that makes up deterministic slots for any range (for example, a price derived from the
   timestamp) and counts calls, a temp dir per test (`mkdtemp` under `os.tmpdir()`, removed afterwards) and a
   fixed `now`. Cover:
   - A second call for a past range makes no inner call and returns the same data.
   - A range spanning yesterday and today serves yesterday from the cache and fetches today every time; today's
     file is never written.
   - The invariant holds for: a mid-day start, an inclusive `end` exactly on a slot boundary, a multi-day range,
     the switch day 2025-09-30, and a range over a DST change in Helsinki.
   - An incomplete day (one area missing one slot) is returned but not written.
   - A corrupt file, a wrong `version` and a file whose `day` doesn't match are treated as misses and
     overwritten.
   - An unwritable cache dir (point it at a regular file) still returns correct data and writes one stderr
     line, not one per day.
   - Runs of misses are split at 31 days.
   - `getCurrentPrice` passes through.
   - `resolveCacheDir`: override, XDG, home default, and a relative override rejected.
3. **Wire into `src/index.ts`** and the tests that spawn the server.
   - `buildSpawnEnv` in `test/e2e/helpers.ts` always sets `ELECTRICITY_MCP_CACHE_DIR` to a fresh temp dir, so
     tests never touch the user's real cache or mix fixture data into it. Extend the existing env test to
     assert this.
   - Give the fake Elering server a request counter.
   - E2E case: call `get_prices` for a past fixture day twice in one server and check that the fake server saw
     one price request. Then start a second server on the same cache dir with an unreachable
     `ELERING_BASE_URL` (`http://127.0.0.1:9/api`) and check that the same call still succeeds.
   - Live test (`test/live/`): through the cached client with a temp dir, fetch one past day twice, and check
     with a counting `fetch` wrapper that the second call made no request.
4. **README.** Add a "Price cache" section: what is cached (finished UTC days only), where (the three-step
   location), that deleting it is safe, and `ELECTRICITY_MCP_CACHE_DIR`. Update the `compare_contracts` line
   that says "with no cache".

## Testing notes

- Tests that spawn the server must keep forwarding the proxy vars (`HTTP(S)_PROXY`, `NO_PROXY`, lowercase
  forms, `NODE_USE_ENV_PROXY`), as `buildSpawnEnv` already does.
- No new dependencies, so pnpm 12 `allowBuilds` doesn't come into it.

## Verification

- `pnpm lint`, `pnpm typecheck`, `pnpm exec prettier --check .`, `pnpm test`, `pnpm test:live` and
  `pnpm build` all pass with zero warnings.
- **Reviewer check with real data, done by Claude, not agy:**
  1. With a fresh scratch dir as `ELECTRICITY_MCP_CACHE_DIR` in the scratch MCP config, run a headless session:
     `claude -p --strict-mcp-config --mcp-config <scratch json> --allowedTools "mcp__electricity__*" -- "<question>" < /dev/null`
     and price October 2026 with the Vattenfall terms (spot, margin 0.50, fee 2.97, current) against the user's
     real CSV. The total must still be 27.19 EUR, and `prices/2026-09-30.json` to `prices/2026-10-31.json`
     must exist (UTC days covering the Helsinki month).
  2. Run the same question again with `ELERING_BASE_URL=http://127.0.0.1:9/api` in the config. It must give the
     same 27.19 EUR without any network access.
  3. Ask for today's prices with that same broken base URL. It must fail with an Elering error, which shows
     today is never served from the cache.
