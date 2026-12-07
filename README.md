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

- **~135 auto-generated tools** from OpenAPI 3.1 spec — edit `bimp-api.json`, restart, done
- **5 utility tools** for bulk operations & analytics: `bimp_fetch_all` (with `fields`/`light` projection), `bimp_batch_read`, `bimp_bulk_update`, `bimp_nomenclature_findByArticle`, `bimp_sales_aggregate`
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

### Auto-generated (~135 tools)

Generated from `bimp-api.json` at startup. Naming: `bimp_{entity}_{action}`.

| Domain | Examples |
|---|---|
| **Sales** | `bimp_salesInvoice_readList`, `bimp_salesInvoice_create`, `bimp_invoiceForCustomerPayment_readList` |
| **Inventory** | `bimp_nomenclature_readList`, `bimp_inventory_readList_cursor`, `bimp_movementOfInventories_create` |
| **Finance** | `bimp_customerPayment_readList`, `bimp_supplierPayment_create`, `bimp_cashBox_readList` |
| **Manufacturing** | `bimp_production_order_readList`, `bimp_production_assembly_create`, `bimp_specification_read` |
| **Procurement** | `bimp_purchaseInvoice_readList`, `bimp_invoiceForSupplierPayment_create` |
| **Reference Data** | `bimp_counterparty_readList`, `bimp_employee_readList`, `bimp_warehouse_readList` |
| **Auth** | `bimp_auth_listCompanies`, `bimp_auth_switchCompany` |

### Utility tools

| Tool | Purpose |
|---|---|
| `bimp_fetch_all` | Auto-paginate any readList. Supports offset/count, cursor, page/pageSize. Optional `enrich` mode fetches full details per record. `fields=[...]` projects to chosen keys and `light=true` collapses nested objects to `{uuid,name}` to shrink large pages under the response-size limit. |
| `bimp_batch_read` | Parallel read of full details for an array of UUIDs with configurable concurrency. |
| `bimp_bulk_update` | Mass update records with batched concurrency and per-item error reporting. |
| `bimp_nomenclature_findByArticle` | Find nomenclature records by article/SKU with local filtering. |
| `bimp_sales_aggregate` | Aggregate posted sales by product over a `period`, entirely server-side (paginate + enrich + group), returning a compact matrix instead of thousands of raw invoices. `mode`: `matrix` / `abc` (cumulative-revenue classes) / `seasonality` (seasonal shares + main seasons) / `all`. Designed for ABC and seasonality analysis. |

## Prompts

| Prompt | Description |
|---|---|
| `bimp_erp_context` | Entity structure, relationships, Ukrainian terminology mapping |
| `bimp_data_analysis` | Data analysis patterns, pagination quirks, enrichment strategies |
| `bimp_bulk_operations` | Mass operation patterns: price updates, bulk edits, imports |
| `bimp_sales_workflow` | Sales process: order, realization, payment, returns |
| `bimp_production_workflow` | Production: specification, order, assembly, material write-offs |
| `bimp_procurement_workflow` | Procurement: supplier invoice, purchase invoice, contracts |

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
