---
name: bimp-mcp-guide
description: Guide for using BIMP MCP tools effectively. Use when you have bimp-mcp tools available — covers tool naming, pagination, data fetching patterns, bulk operations, and workflow recipes.
---

# BIMP MCP Tools Guide

Use this skill when BIMP MCP tools are available to understand tool naming, data fetching patterns, and workflow recipes.

## Tool Surface (v0.7)

The server exposes 15 tools by default (251 generated operations behind them: 139 read, 112 write):

| Tool | Use |
|------|-----|
| `bimp_api` | Call any **read** operation: `{ "tool_name": "bimp_specification_readList", "params": {...}, "fields": [...], "light": true }` |
| `bimp_api_write` | Call any **write** operation (create, update, cancel, delete, upsert). Never retried |
| `bimp_api_schema` | Discover parameters: `{ "tool_name": "bimp_salesInvoice_create" }` for one operation, `{ "entity": "salesInvoice" }` to list an entity's operations. Metadata only, works in every mode |
| `bimp_auth_listCompanies`, `bimp_auth_switchCompany` | Company selection |
| `bimp_fetch_all`, `bimp_batch_read`, `bimp_bulk_update`, `bimp_nomenclature_findByArticle` | Utilities (below) |
| `bimp_sales_aggregate`, `bimp_inventory_turnovers` | Server-side analytics (below) |
| `bimp_nomenclatures_read`, `bimp_nomenclatures_readList`, `bimp_nomenclatures_upsert`, `bimp_priceList_syncPrices` | Extended nomenclature and price-list sync |

Workflow: unsure about parameters, call `bimp_api_schema` first, then `bimp_api` (reads) or `bimp_api_write` (writes).
Do not guess parameter names.

Modes:
- `BIMP_MCP_READ_ONLY=true` hides `bimp_api_write`, `bimp_bulk_update`, `bimp_nomenclatures_upsert` and `bimp_priceList_syncPrices` (11 tools) and rejects every write with no request sent.
- `BIMP_MCP_WRITE_SPLIT=false` is the legacy mode (14 tools): no `bimp_api_write`, and `bimp_api` accepts writes.
- Calling a write operation through `bimp_api` in the default mode returns an error naming `bimp_api_write`.
- The generated names below (`bimp_salesInvoice_readList`, ...) are the `tool_name` values. Call them through `bimp_api` / `bimp_api_write`. A direct call by generated name still works for reads; in the default mode a direct write name (e.g. `bimp_salesInvoice_create`) is refused with the same error, so writes go only through `bimp_api_write` (legacy mode still runs them).

List results come in three shapes (`data[]`, `data{rows,total}`, `data{items,next_cursor}`); `bimp_fetch_all` handles all of them.

## Tool Naming Convention

All operations follow `bimp_{entity}_{action}`:

| Action | Description | Example |
|--------|-------------|---------|
| readList | List with pagination | `bimp_nomenclature_readList` |
| read | Read single by UUID | `bimp_salesInvoice_read` |
| create | Create new | `bimp_nomenclature_create` |
| update | Update existing | `bimp_nomenclature_update` |
| delete | Delete by UUID | `bimp_webhook_delete` |
| cancel | Reverse a posted document | `bimp_salesInvoice_cancel` |
| readStatuses | Get available statuses | `bimp_counterparty_readStatuses` |
| updateStatus | Change status | `bimp_counterparty_updateStatus` |

Not every entity has every action (there is no `bimp_nomenclature_read`, for example); check with `bimp_api_schema { "entity": "..." }`.

## Utility Tools

### bimp_fetch_all
Auto-paginate any readList endpoint. Handles offset, cursor, and page pagination.

```json
{
  "tool": "bimp_salesInvoice_readList",
  "limit": 50,
  "enrich": true,
  "filters": { "periodable": ["2026-01-01T00:00:00.000Z", "2026-03-31T23:59:59.000Z"] }
}
```

The result is `{ items, count, skip, hasMore }`. With `limit`, `hasMore` says whether more items follow (page on with `skip`). A pager stops after 1000 pages and then returns `hasMore: true` plus a `_warning`. `enrich` needs a matching `_read` operation (`bimp_salesInvoice_read` exists, `bimp_nomenclature_read` does not).

**Always use `enrich: true`** for salesInvoice, specification, purchaseInvoice, production-order — their readList data is incomplete.

**Client-side filters** (applied locally because the server ignores these on nomenclature endpoints): `filters.article`, `filters.articleContains`, `filters.isKit`. All other filter keys flow through to the API.

### bimp_nomenclature_findByArticle
Paginate + locally filter nomenclature by article. Faster than `bimp_fetch_all` when you know the SKU.

```json
{ "article": "HL-DTK-TBNU", "exact": true }
```

### bimp_batch_read
Read multiple items by UUID in parallel.

```json
{
  "tool": "bimp_salesInvoice_read",
  "uuids": ["uuid1", "uuid2", "uuid3"],
  "concurrency": 10
}
```

### bimp_bulk_update
Update multiple items in parallel. Accepts only `update*` / `upsert` operations; `create`, `cancel` and `delete` are rejected before any request (use `bimp_api_write` for those). Not available in read-only mode.

```json
{
  "tool": "bimp_nomenclature_update",
  "items": [{ "uuid": "...", "name": "New Name" }],
  "concurrency": 5
}
```

### bimp_sales_aggregate
Server-side sales aggregation by product over a period — paginates, enriches, and
groups **inside the MCP**, returning a compact matrix instead of thousands of raw
invoices. Use this for ABC analysis, seasonality, and revenue/quantity rankings
instead of fetching every invoice through the agent.

```json
{
  "period": ["2025-07-01T00:00:00.000Z", "2026-06-30T23:59:59.999Z"],
  "mode": "all"
}
```

`mode`: `matrix` (per-product revenue/qty + monthly) · `abc` (adds cumulative-revenue
A/B/C classes) · `seasonality` (adds seasonal shares + main seasons) · `all` (default).
Posted documents only. FX is normalised to UAH (static fallback; non-UAH share can be
large for export-heavy data — interpret cross-currency ABC with care).

### bimp_inventory_turnovers
Server-side stock analytics over `dateFrom`..`dateTo` (`YYYY-MM-DD`). Use it for stock questions: what is selling, what is stuck, days of cover. Returns per nomenclature (or warehouse) quantities, `costMinor`, `sellThrough` and `daysOfCover`, so raw `readTurnovers` rows (thousands, dozens of pages) never reach the agent.

```json
{ "dateFrom": "2026-10-01", "dateTo": "2026-10-31", "groupBy": "nomenclature", "sortBy": "sale", "limit": 50 }
```

Output is `{ period, groupBy, totals, meta, rows }`; `totals` cover every group (before `nonZero` and `limit`), `limit` is capped at 1000. If the response is still too large it is truncated to fewer `rows` with `_truncated` (lower `limit` or use a coarser `groupBy`).

Do not rebuild sales analytics on `readMovements`: it carries cost but no sale price and pages slowly (5,016 rows over 51 sequential pages took about 50 s). Use `bimp_sales_aggregate` for revenue. Cost is indicative only (see `meta.costNote`).

### bimp_priceList_syncPrices
Syncs a price list to a target map: reads existing prices, then creates or updates only the missing or different ones. **Dry run by default**: it returns the plan (`mode: "dry-run"`, `plannedWrites`) and writes nothing. Pass `apply: true` to write; even then nothing is written while any item has duplicate matches or a missing price. A write tool, hidden in read-only mode.

### Shrinking large readList pages
`bimp_fetch_all` accepts `fields: [...]` (project to chosen top-level keys) and
`light: true` (collapse nested objects to `{uuid,name}`, drop nested objects without
them). A 100-row `salesInvoice` page otherwise exceeds the response-size limit because
of bloated nested headers.

```json
{ "tool": "bimp_salesInvoice_readList", "limit": 100, "light": true,
  "fields": ["uuid", "date", "sum", "counterparty"] }
```

## Extended Nomenclature Tools

For planning/accounting fields and kit (набір) support not in the standard API:

| Tool | Purpose |
|------|---------|
| `bimp_nomenclatures_read` | Full product card with minStock, maxStock, speedOfDemand, kit composition |
| `bimp_nomenclatures_upsert` | Create/update with planning fields, kit composition, VAT/expense accounts |
| `bimp_nomenclatures_readList` | List all with minStock |
| `bimp_nomenclature_findByArticle` | Find by article/SKU — paginates and filters locally (server-side article filter is broken) |

### Two parallel API surfaces

BIMP exposes two nomenclature surfaces. Pick the right one:

| What | Documented singular (`/org2/nomenclature/*`) | Internal plural (`/org2/nomenclatures/*`) |
|------|----------------------------------------------|------------------------------------------|
| readList | `api-readList` | `readList` |
| read | `api-read` (partial fields) | `read` (full card incl. `СоставНабора`, `МинимальныйОстаток`) |
| create | `api-create` (strict schema, **rejects `isKit`**) | `upsert` (no uuid = create) |
| update | `api-update` (strict schema) | `upsert` (with uuid = update) |

**Rule of thumb:** planning fields or kits → plural (`bimp_nomenclatures_*`). Everything else → singular.

### Creating a kit (набір)

`bimp_nomenclatures_upsert` accepts high-level kit fields. Pass `kitComposition` and the tool fetches each component, computes `Ссылка` (1C inside-out GUID encoding), and builds the full 1C `СоставНабора` payload:

```json
{
  "name": "Display Tips Nude Collection",
  "article": "HL-DTK-TBNU",
  "kitComposition": [
    { "nomenclatureUuid": "<comp-uuid-1>", "quantity": 1 },
    { "nomenclatureUuid": "<comp-uuid-2>", "quantity": 2 }
  ],
  "unitOfMeasurementUuid": "c1e185d0-5644-11eb-9d11-00155db7d90a",
  "vatRateUuid": "0411f5f4-8bbc-11eb-9d1f-00155d4ff206",
  "expenseAccountUuid": "4b2b1d79-a1ba-11eb-9d21-00155d4ff206"
}
```

To update a kit, add `uuid`. Reference GUIDs above are Ukrainian defaults (Без ПДВ / Незавершене виробництво / шт); fetch real ones from your company if different.

### Common 400/422 errors

| Error | Cause | Fix |
|-------|-------|-----|
| `headers must have required property 'access-token'` | Used `Authorization: Bearer` on auth or API request | Use `access-token: <token>` on every call |
| `Номенклатура з найменуванням: X вже створена` | Name is globally unique across nomenclatures | Add a suffix (e.g. `... Collection`, `... Kit`) or upsert with existing uuid |
| `pagination.count must be ≤ 100` | Requested page > 100 | Max page size is 100; paginate |
| 422 from `/api-create` with `isKit` | Singular endpoint's schema rejects `isKit` | Use `bimp_nomenclatures_upsert` instead |

### Name uniqueness

`Наименование` is globally unique. A product `"Display Tips Tint Base «Nude»"` can't coexist with a kit of the same name. Before bulk-creating kits, check for collisions and add a suffix like `Collection` or `Kit`.

## Auth Tools

| Tool | Purpose |
|------|---------|
| `bimp_auth_listCompanies` | Auth mode, active company (code + name), its `organizations` (legal entities ТОВ/ФОП — not companies), all companies with `active` marked |
| `bimp_auth_switchCompany` | Switch by code or UUID (direct auth only; a bimp-auth key pins its company) |

## Common Workflows

### Fetch All Products with Details
```
bimp_fetch_all { tool: "bimp_nomenclature_readList", light: true }
```
There is no `bimp_nomenclature_read`, so `enrich` does not apply here; for the full card (planning fields, kits) read single products with `bimp_nomenclatures_read`.

### Sales Analysis for a Period
```
bimp_fetch_all {
  tool: "bimp_salesInvoice_readList",
  enrich: true,
  filters: { periodable: ["2026-01-01T00:00:00.000Z", "2026-03-31T23:59:59.000Z"] }
}
```

### Check What Can Be Produced
1. `bimp_fetch_all { tool: "bimp_specification_readList", enrich: true }` — get BOMs
2. `bimp_nomenclature_readStocks` — get current inventory
3. For each spec: min(stock[component] / bom[component].quantity) = max producible units

### Mass Price Update
1. `bimp_fetch_all { tool: "bimp_nomenclature_readList" }` — get products
2. Calculate new prices
3. `bimp_bulk_update { tool: "bimp_priceList_updatePrice", items: [...] }`

### Production Planning with Planning Fields
1. `bimp_nomenclatures_read { uuid }` — get minStock, speedOfDemand, deliveryTerm
2. `bimp_nomenclature_readStocks` — current stock
3. deficit = max(0, minStock - currentStock)
4. Check BOMs for component requirements
5. Create production orders for feasible items

### ABC / Seasonality (product analytics)
Do **not** fetch every invoice through the agent — that is thousands of round-trips
and tens of MB of context. Use the server-side aggregator:
1. `bimp_sales_aggregate { period: [from, to], mode: "abc" }` — ABC by cumulative revenue
2. `bimp_sales_aggregate { period: [historyFrom, to], mode: "seasonality" }` — seasonal shares
3. `mode: "all"` returns the per-product matrix + ABC + seasonality in one call.

Caveats: FX is normalised to UAH with a static fallback rate (export-heavy data can be
mostly non-UAH — cross-currency ABC is rate-sensitive; seasonality is not). Returns are
not netted. For file (CSV/XLSX) outputs, import the same core (`src/sales-aggregate.ts`)
into an offline script.

## Tips

- Use `bimp_fetch_all` instead of manual pagination; add `light: true` / `fields` to keep big pages under the size limit
- For product-level sales analysis, prefer `bimp_sales_aggregate` over enriching invoices one by one
- Always `enrich: true` for documents with product lines
- Filter by period with `periodable: [start, end]` in ISO format
- Counterparties can be both customer (`isCustomer`) and supplier (`isSupplier`)
- Documents use `EntryStatus: 0` (Draft) / `EntryStatus: 1` (Posted)
- Stock questions: `bimp_inventory_turnovers`; revenue/ABC/seasonality: `bimp_sales_aggregate`
- Writes need `bimp_api_write`; check parameters with `bimp_api_schema` first
- Set `BIMP_MCP_LOG_FILE` to capture per-call telemetry (latency, bytes) when diagnosing slow workflows; secret-like keys are redacted
- New private operations go into `bimp-api.overlay.json`; upstream spec updates come from `npm run spec:sync`
