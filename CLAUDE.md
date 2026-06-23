# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

MCP (Model Context Protocol) server for the BIMP ERP system (bimpsoft.com). Dynamically generates ~135 MCP tools from an OpenAPI spec, plus 5 utility tools for bulk operations and analytics, optional JSONL telemetry, and 6 MCP prompts for ERP context.

## Commands

```bash
npm start                   # Start MCP server (stdio transport)
npm test                    # Unit tests (no API needed)
npm run test:integration    # Integration tests (requires .env)
npm run test:functional     # Functional E2E tests (requires .env)
npm run test:all            # All tests
npm run test:watch          # Unit tests in watch mode
```

## Architecture

- **`bimp-api.json`** — OpenAPI 3.1 spec. Source of truth for tool generation. To add a new API endpoint, edit this file and restart the server.
- **`src/client.ts`** — HTTP client with auto-login (env vars), token refresh on 401, and company switching. All API requests go through `BimpClient.request()`, which also emits telemetry (`logRequest`) and exposes `describeCompany()` for service-mode company context.
- **`src/request-log.ts`** — Optional JSONL telemetry, **off by default**. `logRequest` appends one line per call only when `BIMP_MCP_LOG_FILE` is set (no-op otherwise, never throws); `summarize`/`summarizeFile` roll up per-endpoint calls/latency/bytes.
- **`src/tool-generator.ts`** — Parses OpenAPI spec at startup, generates MCP tool definitions. Path `/org2/{entity}/api-{action}` becomes tool `bimp_{entity}_{action}`.
- **`src/utilities.ts`** — Utility tools: `bimp_fetch_all` (auto-pagination + enrich, plus `fields`/`light` projection via the exported `project()` helper), `bimp_batch_read` (parallel detail reads), `bimp_bulk_update` (mass updates), `bimp_nomenclature_findByArticle`.
- **`src/sales-aggregate.ts`** — Pure analytics core (no I/O): FX normalization, product×month aggregation, ABC classification (cumulative-before-item Pareto), seasonality. Shared by the MCP tool (and any offline analytics script).
- **`src/sales-aggregate-tool.ts`** — `bimp_sales_aggregate` MCP tool: server-side paginate+enrich+aggregate over a period (modes: matrix/abc/seasonality/all). Registered into the `utilityTools` array in `index.ts`.
- **`src/nomenclatures-extended.ts`** — Three hardcoded tools for undocumented `/org2/nomenclatures/` endpoints. English↔1C Cyrillic field mapping for planning fields (minStock, maxStock, speedOfDemand, etc.).
- **`src/prompts.ts`** — Six MCP prompts providing ERP domain context, workflow guides, and data analysis patterns.
- **`src/index.ts`** — Wires McpServer with prompts (Zod) and low-level handlers for dynamic tools (raw JSON Schema).

## Key API Patterns

- **No total count** in paginated responses — pagination stops when `data.length < requested count`
- **readList returns incomplete data** for many entities (salesInvoice, specification, etc.) — use `enrich: true` in `bimp_fetch_all` or call the `read` endpoint separately
- **Three pagination types**: offset/count (POST, max 100), cursor (GET inventory), page/pageSize (GET inventory)
- **Auth flow**: login → accessToken → selectCompany → companyAccessToken → all requests
- **Undocumented API layer** at `/org2/nomenclatures/` (plural, note: different from `/org2/nomenclature/` singular) — exposes planning/accounting fields using 1C-style Cyrillic field names
- **Product-level sales analysis** — do NOT enrich every invoice through the agent (thousands of round-trips, tens of MB). Use `bimp_sales_aggregate` (server-side). FX is normalized to UAH with a static fallback (BIMP exposes no rate API); export-heavy data is mostly non-UAH, so cross-currency ABC is rate-sensitive (seasonality is not).
- **`nomenclature-group` path uses a hyphen** (`/org2/nomenclature-group/api-readList`), unlike the underscore in the tool name `bimp_nomenclature_group_readList`.

## Testing

- Unit tests mock BimpClient, no API calls needed
- Integration/functional tests use test company **nailsmade shop** (code: 000001398)
- Do NOT modify data in HEYLOVE company (000001220) — read only
