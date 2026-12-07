<p align="center">
  <img src="assets/header.png" alt="HEYLOVE x BIMP" width="480" />
</p>

<h1 align="center">BIMP MCP</h1>

<p align="center">
  MCP server for <a href="https://bimpsoft.com">BIMP ERP</a> — a Ukrainian cloud ERP for small and medium businesses
</p>

<p align="center">
  <a href="https://github.com/dutchakdev/bimp-mcp/actions/workflows/ci.yml"><img src="https://github.com/dutchakdev/bimp-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/dutchakdev/bimp-mcp/actions/workflows/release.yml"><img src="https://github.com/dutchakdev/bimp-mcp/actions/workflows/release.yml/badge.svg" alt="Release" /></a>
  <a href="https://www.npmjs.com/package/bimp-mcp"><img src="https://img.shields.io/npm/v/bimp-mcp" alt="npm" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/bimp-mcp" alt="Node.js" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT" /></a>
</p>

<p align="center">
  Enable LLMs to interact with BIMP data through the <a href="https://modelcontextprotocol.io">Model Context Protocol</a>:<br/>
  read, create, update entities, perform bulk operations, and analyze business data.
</p>

---

## Features

- **251 operations (139 read, 112 write)** generated from the OpenAPI 3.1 spec and exposed through `bimp_api` (read), `bimp_api_write` (write) and `bimp_api_schema` (parameter discovery) — 15 tools in total; private operations live in `bimp-api.overlay.json`, upstream updates come from `npm run spec:sync`
- **Read-only mode** (`BIMP_MCP_READ_ONLY=true`) and tool annotations so clients can auto-approve reads and gate writes
- **Utility tools** for bulk operations & analytics: `bimp_fetch_all` (with `fields`/`light` projection), `bimp_batch_read`, `bimp_bulk_update`, `bimp_nomenclature_findByArticle`, `bimp_sales_aggregate`, `bimp_inventory_turnovers`, `bimp_priceList_syncPrices`
- **6 MCP prompts** with ERP domain context, workflow guides, and data analysis patterns
- **Auto-authentication** — direct login or service auth broker, transparent token refresh on 401
- **Optional JSONL telemetry (off by default)** — opt in by setting `BIMP_MCP_LOG_FILE` to record every API call (latency, bytes, status)

## Quick Start

### Prerequisites

- Node.js 20+
- A [BIMP ERP](https://bimpsoft.com) account with API access

### 1. Configure environment

Create a `.env` file (see `.env.example`):

Direct auth:

```env
BIMP_BASE_URL=https://app.bimpsoft.com
BIMP_EMAIL=your@email.com
BIMP_PASSWORD=your-password
BIMP_COMPANY_CODE=000001398
```

Service auth:

```env
BIMP_AUTH_PROVIDER=service
BIMP_AUTH_URL=https://platform.hey.ua/bimp-auth
BIMP_AUTH_KEY=your-service-auth-key
BIMP_BASE_URL=https://app.bimpsoft.com
```

### 2. Install and run

```bash
npm install
npm start
```

For development with auto-reload:

```bash
npm run dev
```

### 3. Connect your MCP client

Add to `claude_desktop_config.json` (Claude Desktop) or equivalent:

```json
{
  "mcpServers": {
    "bimp": {
      "command": "npx",
      "args": ["tsx", "src/index.ts"],
      "cwd": "/path/to/bimp-mcp",
      "env": {
        "BIMP_EMAIL": "your@email.com",
        "BIMP_PASSWORD": "your-password",
        "BIMP_COMPANY_CODE": "000001398"
      }
    }
  }
}
```

## Tools

Generated operations (251, from `bimp-api.json` plus `bimp-api.overlay.json`, named `bimp_{entity}_{action}`) are not listed one by one. They are reached through three meta tools. The default (split) mode lists 15 tools; `BIMP_MCP_WRITE_SPLIT=false` lists 14 and `BIMP_MCP_READ_ONLY=true` lists 11. Every operation is classified `read` or `write`: GET, `read*` actions and `primeCost`/`list`/`cursor`/`components`/`download` are reads; everything else is a write.

```mermaid
flowchart LR
  subgraph Build time
    D[app.bimpsoft.com/docs] -->|npm run spec:sync| U[bimp-api.json<br/>upstream, verbatim]
    O[bimp-api.overlay.json<br/>ours-only ops]
  end
  U --> M[merge: overlay wins]
  O --> M
  M --> G[generator<br/>normalize allOf/anyOf · access · listShape · pagination]
  G --> R[bimp_api · read]
  G --> W[bimp_api_write · write]
  G --> S[bimp_api_schema]
  G --> F[bimp_fetch_all / utilities]
  R & W & F --> C[BimpClient<br/>BimpApiError · read-only retry · redacted telemetry]
  C --> B[(BIMP API)]
```

### Read tools

Annotated `readOnlyHint: true`, safe to auto-approve.

| Tool | Purpose |
|---|---|
| `bimp_api` | Call any **read** operation (`tool_name`, `params`). Optional `fields` / `light` shrink list results. Reads are retried on 429/502/503/504 and network errors. |
| `bimp_api_schema` | Describe operations (parameters, response fields) by `tool_name` or `entity`. |
| `bimp_auth_listCompanies` | List accessible companies. |
| `bimp_fetch_all` | Auto-paginate any readList (offset, cursor, page; `data` / `data.rows` / `data.items` shapes). Offset pages are fetched concurrently (`pageConcurrency`, 1-8, default 4). Required body fields (e.g. `period`) go in `filters`. `enrich` fetches full details per record; `fields` / `light` project results. Accepts read operations only. |
| `bimp_batch_read` | Parallel read of full details for an array of UUIDs. Accepts read operations only. |
| `bimp_nomenclature_findByArticle` | Find nomenclature records by article/SKU with local filtering. |
| `bimp_sales_aggregate` | Server-side sales aggregation over a `period`: `matrix` / `abc` / `seasonality` / `all`. |
| `bimp_inventory_turnovers` | Server-side stock-movement aggregation over `dateFrom`..`dateTo`: per nomenclature / warehouse quantities, `costMinor`, `sellThrough`, `daysOfCover`. See "Analytics: stock turnovers". |
| `bimp_nomenclatures_read`, `bimp_nomenclatures_readList` | Product cards with planning/accounting fields (extended, undocumented endpoint). |

### Discovering parameters

`bimp_api_schema` tells an agent how to call an operation without loading ~250 tool schemas. Pass `tool_name` for one operation (parameters up to 3 levels deep, required flags, enums, `data` response fields up to 2 levels), or `entity` to list an entity's operations (`-` and `_` are interchangeable). `tool_name` wins if both are given. It is metadata only, never calls the API, and works for write operations in every mode, including read-only.

```json
{ "tool_name": "bimp_inventory_readTurnovers" }
```

```json
{
  "tool": "bimp_inventory_readTurnovers", "access": "read", "pagination": "offset", "listShape": "array",
  "params": [
    { "name": "dateFrom", "type": "string", "required": true, "description": "First day of the period (YYYY-MM-DD), included" },
    { "name": "pagination", "type": "object", "required": true,
      "children": [{ "name": "offset", "type": "number", "required": true }, { "name": "count", "type": "number", "required": true }] }
  ],
  "response": ["warehouse.uuid", "warehouse.name", "quantity.sale", "cost.closing"]
}
```

(Excerpt; descriptions are HTML-stripped and capped at 120 characters.)

### Write tools

Annotated `destructiveHint: true`, keep them on prompt. Hidden and rejected in read-only mode.

| Tool | Purpose |
|---|---|
| `bimp_api_write` | Call any **write** operation (create, update, cancel, delete, ...). Never retried. |
| `bimp_bulk_update` | Mass update with batched concurrency. Accepts only `update*` / `upsert` operations. |
| `bimp_nomenclatures_upsert` | Create or update a product via the extended endpoint. |
| `bimp_priceList_syncPrices` | Sync a price list to a target price map: reads existing prices, creates or updates only the missing or different ones. |

`bimp_auth_switchCompany` changes the session company, not ERP data. It is neither read-only nor destructive and stays available in read-only mode.

Generated names such as `bimp_salesInvoice_readList` can still be called directly for backward compatibility, under the same read/write and read-only rules.

### Read-only mode

Set `BIMP_MCP_READ_ONLY=true` (or `1`) to make the server unable to change ERP data:

- `bimp_api_write`, `bimp_bulk_update`, `bimp_nomenclatures_upsert` and `bimp_priceList_syncPrices` are not listed.
- Write operations are rejected on every route (`bimp_api`, `bimp_api_write`, direct generated names, utilities) with `Write operations are disabled: server runs with BIMP_MCP_READ_ONLY=true.` and no request reaches BIMP.
- It overrides `BIMP_MCP_WRITE_SPLIT`.

Claude Code allowlist hint: allow `mcp__bimp__bimp_api` and the other read tools in your permissions, and leave `mcp__bimp__bimp_api_write` and the write utilities on prompt. This is safe only while `BIMP_MCP_WRITE_SPLIT` is on (see below).

### `BIMP_MCP_WRITE_SPLIT` toggle

Default on. Setting it to `false` or `0` brings back the v0.6 behaviour:

| | `WRITE_SPLIT` on (default) | `WRITE_SPLIT=false` (legacy) |
|---|---|---|
| `bimp_api` | read operations only, `readOnlyHint: true` | read and write operations, `destructiveHint: true` |
| `bimp_api_write` | listed | not listed, but still callable |

Do not use the read-tool allowlist hint in legacy mode: `bimp_api` can write there.

### Migrating from 0.6

Writes moved from `bimp_api` to `bimp_api_write`: calling `bimp_api` with a create/update/cancel/delete operation now returns an error that names `bimp_api_write`. Update prompts and permission allowlists accordingly, or set `BIMP_MCP_WRITE_SPLIT=false` to keep the old behaviour. Tool results are now compact JSON (no indentation), and errors from BIMP carry the API's own message.

## Prompts

| Prompt | Description |
|---|---|
| `bimp_erp_context` | Entity structure, relationships, Ukrainian terminology mapping, read/write tool split |
| `bimp_data_analysis` | Data analysis patterns, pagination quirks, enrichment strategies, stock analytics routing |
| `bimp_bulk_operations` | Mass operation patterns: price updates, bulk edits, imports |
| `bimp_sales_workflow` | Sales process: order, realization, payment, returns, cancels |
| `bimp_production_workflow` | Production: specification, order, assembly, material write-offs |
| `bimp_procurement_workflow` | Procurement: supplier invoice, purchase invoice, supplier payments and returns, contracts |

## Telemetry

**Telemetry is disabled by default.** Opt in by setting `BIMP_MCP_LOG_FILE`; the
server then records every BIMP API call as JSON Lines — one object per request with
`ts`, `method`, `path`, `params` (truncated), `status`, `latencyMs`, and `bytes`.
Auth credentials never pass through this path, so they are not logged. When the
variable is unset, logging is a no-op (nothing is written) and never throws.

```env
BIMP_MCP_LOG_FILE=logs/session.jsonl
```

Summarise a log per endpoint (calls, p50/p95 latency, bytes, errors) with the
`summarizeFile` helper in `src/request-log.ts`.

> In **service auth** mode, `bimp_auth_listCompanies` returns the active-company
> context (`{ mode, activeOrganization, note }`) instead of an opaque error,
> since the company is fixed by the auth-service token.

## Analytics: ABC & seasonality

`bimp_sales_aggregate` computes product-level revenue/quantity, ABC classes (by
cumulative revenue), and seasonal shares **server-side** over a period — the right
entry point for ABC and seasonality analysis, since it avoids enriching thousands
of invoices through the client. The engine is the pure, dependency-free core in
`src/sales-aggregate.ts`, which you can also import into an offline script when you
need file (CSV/XLSX) outputs.

> Revenue is FX-normalised to UAH with a static fallback rate (BIMP exposes no rate
> API). For export-heavy data the non-UAH share can be large, so cross-currency ABC
> is rate-sensitive; per-product seasonality is not.

## Analytics: stock turnovers

`bimp_inventory_turnovers` aggregates `POST /org2/inventory/api-readTurnovers`
**server-side**. Use it for stock questions (what is selling, what is stuck, how many
days of cover are left); use `bimp_sales_aggregate` for revenue, ABC and seasonality.

- **Input:** `dateFrom`, `dateTo` (`YYYY-MM-DD`, inclusive), optional `warehouseUuids` /
  `nomenclatureUuids`, `groupBy` (`nomenclature` default, `warehouse`,
  `nomenclature_warehouse`), `nonZero` (default `true`), `sortBy` (`sale` default,
  `closing`, `receipt`, `writeOff`, `opening`), `limit` (output rows, default 200),
  `pageConcurrency` (1-8, default 4).
- **Output:** `{ period, groupBy, rows, totals, meta }`. Each row has `qty` and `costMinor`
  (`opening`, `receipt`, `sale`, `writeOff`, `transfer`, `closing`), plus `sellThrough` and
  `daysOfCover`. `totals` cover every group, before `limit`. `meta` has `sourceRows`,
  `pages` (list requests made), `returned` and `costNote`.
- **Derived metrics** (defaults, isolated in `deriveStockMetrics`):
  `sellThrough = sale / (opening + receipt)`, 4 decimals, `null` when the denominator is 0;
  `daysOfCover = closing / (sale / days)`, 1 decimal, `null` when `sale` is 0. `days` is the
  inclusive period length.
- **Why server-side:** in a Nov 2026 measurement on the service-auth company,
  `readTurnovers` returned 2,354 rows over 24 pages in about 24 s, too much for one tool
  result. The tool fetches the pages in parallel and returns only the aggregate. By contrast
  `readMovements(salesInvoice)` returned 5,016 rows over 51 sequential pages (about 50 s,
  roughly 1 s/page and rising with offset) and carries `cost` but no sale price, so it does
  **not** beat the existing list + enrich path of `bimp_sales_aggregate` (146 invoices = 148
  calls, 8 in parallel). Sales analytics stay on `bimp_sales_aggregate`.
- **Cost caveat:** `cost.*` are row **totals** (35 pcs with cost 0.35), not unit cost, and
  are summed as-is in integer minor units (`costMinor`, never float). The value is BIMP's
  accounting cost in company currency and can be a placeholder where prime cost is not
  maintained (`meta.costNote`), so treat it as indicative.
- Quantities are summed across warehouses; transfers are summed as-is (their sign
  convention is unverified).

## Refreshing the API spec

BIMP publishes its OpenAPI spec only inside the docs page (`https://app.bimpsoft.com/docs`).
`bimp-api.json` holds that upstream spec verbatim; operations that exist only in our
deployment live in `bimp-api.overlay.json` (each marked `x-bimp-private`). At startup the
server merges both with `loadSpec`; the overlay wins per path + method, and any shadowed
upstream operation is logged to stderr.

```bash
npm run spec:sync   # fetch the live spec, print a diff summary, overwrite bimp-api.json
npm run spec:check  # same diff, no write; exits 1 on any added/removed/changed operation
```

The diff lists new and removed operations plus added/removed request (`req:`) and
response (`res:`) fields, computed on normalized schemas. The `Spec drift` GitHub workflow
runs `spec:check` every Monday (07:00 UTC) and on manual dispatch, writing the diff to the
job summary; a failure is a signal to run `spec:sync` and review the diff.

```mermaid
flowchart LR
  D[app.bimpsoft.com/docs] -->|npm run spec:sync| U[bimp-api.json<br/>upstream, verbatim]
  O[bimp-api.overlay.json<br/>ours-only ops]
  U --> M[merge: overlay wins]
  O --> M
  M --> G[tool generator]
  G --> T[MCP tools]
```

## Testing

```bash
npm test                  # Unit tests (mocked, no API calls)
npm run test:integration  # Integration tests (requires env vars)
npm run test:functional   # Functional E2E tests (requires env vars)
npm run test:all          # All tests
```

## License

[MIT](LICENSE)
