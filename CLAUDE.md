# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

MCP (Model Context Protocol) server for the BIMP ERP system (bimpsoft.com). Generates 251 operations (139 read, 112 write) from an OpenAPI spec (upstream `bimp-api.json` merged with our `bimp-api.overlay.json`). They are reached through meta tools: `bimp_api` (reads), `bimp_api_write` (writes), `bimp_api_schema` (parameter discovery). Default split mode lists 15 tools (14 with `BIMP_MCP_WRITE_SPLIT=false`, 11 with `BIMP_MCP_READ_ONLY=true`). Plus utility/analytics tools, optional JSONL telemetry, and 6 MCP prompts for ERP context.

## Commands

```bash
npm start                   # Start MCP server (stdio transport)
npm test                    # Unit tests (no API needed)
npm run test:integration    # Integration tests (requires .env)
npm run test:functional     # Functional E2E tests (requires .env)
npm run test:live           # Live read-only suite (service auth from .env; skipped without it)
npm run smoke:readonly      # Build + stdio smoke of dist/index.js with BIMP_MCP_READ_ONLY=true (needs .env)
npm run test:all            # All vitest projects, now including live (calls the real ERP, reads only, when .env has service auth)
npm run test:watch          # Unit tests in watch mode
npm run spec:sync           # Fetch live OpenAPI spec, print diff, overwrite bimp-api.json
npm run spec:check          # Same diff, no write; exit 1 on drift, 2 if the docs cannot be fetched/parsed
npm run telemetry:report    # Report over telemetry files/dirs (default: local telemetry dir; --json, --top N)
scripts/update.sh [vX.Y.Z]  # Install/update a GitHub Release into ~/.local/share/bimp-mcp (macOS/Ubuntu, Node 20+)
```

## Releasing

Bump `version` in `package.json`, commit `release: vX.Y.Z`, push `main`, then push an annotated tag `vX.Y.Z` (first line = title, body = release notes). `.github/workflows/release.yml` tests, publishes, and attaches `bimp-mcp-X.Y.Z.tgz` to the GitHub Release — the asset `scripts/update.sh` installs. npm publish is `continue-on-error` (npmjs `bimp-mcp` is stuck at 0.4.0 until `NPM_TOKEN` is fixed).

## Architecture

- **`bimp-api.json`** — Upstream OpenAPI 3.1 spec, kept verbatim from `app.bimpsoft.com/docs`. Do not hand-edit; refresh it with `npm run spec:sync`.
- **`bimp-api.overlay.json`** — Our private operations (each `x-bimp-private`). To add a new private endpoint, edit this file and restart the server. The overlay wins per path + method.
- **`src/spec-loader.ts`** — `loadSpec` merges upstream + overlay. **`src/spec-sync.ts`** (fetch/extract/merge) and **`src/spec-diff.ts`** (operation and `req:`/`res:` field diff) back **`scripts/sync-spec.ts`**, which runs `spec:sync` / `spec:check`.
- **`src/server-tools.ts`** — Meta-tool layer: `bimp_api` / `bimp_api_write` / `bimp_api_schema` routing, read/write guards (default-deny: any access other than `read` is a write), `parseFlags` (`BIMP_MCP_WRITE_SPLIT`, `BIMP_MCP_READ_ONLY`; trimmed, case-insensitive, read-only fails closed), tool annotations, `formatResult` (compact JSON, 80k char cap, list truncation with tool-aware `TRUNCATION_HINTS`) and the tool catalog.
- **`src/errors.ts`** — `BimpApiError` (carries the API's own message and status), `WriteRouteError` (utility guard errors, rendered per mode with the write route) and `READ_ONLY_COPY`.
- **`src/list-shape.ts`** — `getListItems` locates the list in a result: `items`, `data[]`, `data.rows`, `data.items`, then a top-level `rows` (tool outputs such as turnovers).
- **`src/schema-describe.ts`** — Builds the `bimp_api_schema` output (params up to 3 levels, response fields up to 2).
- **`src/client.ts`** — HTTP client with auto-login (env vars), token refresh on 401, opt-in retry (`{ retry: true }`, reads only), and company switching. All API requests go through `BimpClient.request()`, which also records telemetry (`recordRequest`: attempts, token refresh, auth time, bytes, transport failures) and exposes `describeCompany()` (active company via bimp-auth `/v1/status` or the configured code, organizations = legal entities, all companies; backs `bimp_auth_listCompanies`, errors propagate).
- **`src/auth-config.ts`** — Startup auth config (pure): `envFileFallback` reads `~/.config/bimp-mcp/bimp.env` (or `BIMP_MCP_ENV_FILE`) when the client passed no auth vars — some clients drop the MCP `env` block; when the client did pass auth, only `BIMP_MCP_*` options are taken from the default file; `resolveAuthConfig` normalizes `BIMP_AUTH_PROVIDER` (trim, case-insensitive, infers service from `BIMP_AUTH_KEY`, throws on unknown values).
- **`src/telemetry.ts`** — Telemetry v2, **off by default** (`BIMP_MCP_TELEMETRY=on` or `BIMP_MCP_LOG_FILE`). JSONL `session`/`tool`/`request` events into daily `<host>-<date>.jsonl` files; `shapeOf` logs shapes, never string values (allowlisted keys excepted, secret-like keys → `<secret>`); salted `fingerprint`; `classifyToolError`; `AsyncLocalStorage` ties requests to their tool call. Best-effort: write failures never reach a tool call. Wired via `initTelemetry` (index.ts), `trackedToolCall` (server-tools.ts), `recordRequest` (client.ts), `noteResult` (formatResult).
- **`src/telemetry-report.ts`** + **`src/telemetry-report-cli.ts`** — `bimp-mcp-telemetry` / `npm run telemetry:report`: report over files from several machines (tools by context cost, errors, repeated calls, endpoints, chains, unknown tools). Reads v1 `BIMP_MCP_LOG_FILE` lines too.
- **`src/request-log.ts`** — `summarize`/`summarizeFile`: legacy per-endpoint roll-up (v1 and v2 request lines).
- **`src/tool-generator.ts`** — Parses OpenAPI spec at startup, generates MCP tool definitions. Path `/org2/{entity}/api-{action}` becomes operation `bimp_{entity}_{action}`, classified `read` or `write` (GET, `read*`, `primeCost`/`list`/`cursor`/`components`/`download` are reads), with list shape and pagination metadata.
- **`src/utilities.ts`** — Utility tools: `bimp_fetch_all` (auto-pagination + enrich, plus `fields`/`light` projection via the exported `project()` helper), `bimp_batch_read` (parallel detail reads, reads only), `bimp_bulk_update` (mass `update*`/`upsert` only), `bimp_nomenclature_findByArticle`, `bimp_priceList_syncPrices`. Also the shared pagers (`fetchOffsetPages`, cursor, page; all capped at `MAX_PAGES` = 1000) and `assertReadOp`.
- **`src/build-utilities.ts`** — `buildUtilities` assembles the full utility-tool list (utilities, sales aggregate, inventory turnovers, extended nomenclatures). Shared by `index.ts` and the live tests; register new utility tools here.
- **`src/sales-aggregate.ts`** — Pure analytics core (no I/O): FX normalization, product×month aggregation, ABC classification (cumulative-before-item Pareto), seasonality. Shared by the MCP tool (and any offline analytics script).
- **`src/sales-aggregate-tool.ts`** — `bimp_sales_aggregate` MCP tool: server-side paginate+enrich+aggregate over a period (modes: matrix/abc/seasonality/all). Registered in `src/build-utilities.ts`.
- **`src/inventory-turnovers.ts`** — Pure core for stock analytics (no I/O): groups `readTurnovers` rows, sums quantities and costs in integer minor units, derives `sellThrough` / `daysOfCover` (`deriveStockMetrics`). **`src/inventory-turnovers-tool.ts`** — `bimp_inventory_turnovers` MCP tool: fetches pages concurrently and returns only the aggregate.
- **`src/nomenclatures-extended.ts`** — Three hardcoded tools for undocumented `/org2/nomenclatures/` endpoints. English↔1C Cyrillic field mapping for planning fields (minStock, maxStock, speedOfDemand, etc.).
- **`src/prompts.ts`** — Six MCP prompts providing ERP domain context, workflow guides, and data analysis patterns.
- **`src/index.ts`** — Wires McpServer with prompts (Zod) and low-level handlers (raw JSON Schema); builds the tool list from `server-tools.ts` and logs the effective mode once to stderr (`bimp-mcp: mode=split read-only=false`).

## Key API Patterns

- **No total count** in paginated responses — pagination stops when `data.length < requested count`
- **readList returns incomplete data** for many entities (salesInvoice, specification, etc.) — use `enrich: true` in `bimp_fetch_all` or call the `read` endpoint separately
- **Three list shapes**: `data[]`, `data: { rows, total }`, `data: { items, next_cursor }` — handled by `list-shape.ts`; `bimp_fetch_all` normalises them
- **Read/write split** — in split mode `bimp_api` and direct generated write names reject writes with an error naming `bimp_api_write`; `BIMP_MCP_READ_ONLY=true` rejects writes on every route (direct names and utilities included) before any request
- **Stock questions** (what sells, what is stuck, days of cover) — use `bimp_inventory_turnovers`, not raw `readTurnovers` (24 pages / 2,354 rows) or `readMovements` (no sale price, ~1 s/page). Revenue/ABC stays on `bimp_sales_aggregate`
- **Three pagination types**: offset/count (POST, max 100), cursor (GET inventory), page/pageSize (GET inventory)
- **Auth flow**: direct — login → accessToken → selectCompany → companyAccessToken → all requests; service — bimp-auth `GET /v1/token` per request (company pinned by the key, no switching). The company token is enough for `company/api-readDetailedList`, so listing works in both modes
- **Undocumented API layer** at `/org2/nomenclatures/` (plural, note: different from `/org2/nomenclature/` singular) — exposes planning/accounting fields using 1C-style Cyrillic field names
- **Product-level sales analysis** — do NOT enrich every invoice through the agent (thousands of round-trips, tens of MB). Use `bimp_sales_aggregate` (server-side). FX is normalized to UAH with a static fallback (BIMP exposes no rate API); export-heavy data is mostly non-UAH, so cross-currency ABC is rate-sensitive (seasonality is not).
- **`nomenclature-group` path uses a hyphen** (`/org2/nomenclature-group/api-readList`), unlike the underscore in the tool name `bimp_nomenclature_group_readList`.

## Testing

- Unit tests mock BimpClient, no API calls needed
- Integration/functional tests use test company **nailsmade shop** (code: 000001398)
- Do NOT modify data in HEYLOVE company (000001220) — read only
