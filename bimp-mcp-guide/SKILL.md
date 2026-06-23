---
name: bimp-mcp-guide
description: Guide for using BIMP MCP tools effectively. Use when you have bimp-mcp tools available — covers tool naming, pagination, data fetching patterns, bulk operations, and workflow recipes.
---

# BIMP MCP Tools Guide

Use this skill when BIMP MCP tools are available to understand tool naming, data fetching patterns, and workflow recipes.

## Tool Naming Convention

All tools follow `bimp_{entity}_{action}`:

| Action | Description | Example |
|--------|-------------|---------|
| readList | List with pagination | `bimp_nomenclature_readList` |
| read | Read single by UUID | `bimp_nomenclature_read` |
| create | Create new | `bimp_nomenclature_create` |
| update | Update existing | `bimp_nomenclature_update` |
| delete | Delete by UUID | `bimp_nomenclature_delete` |
| readStatuses | Get available statuses | `bimp_salesInvoice_readStatuses` |
| updateStatus | Change status | `bimp_salesInvoice_updateStatus` |

## Utility Tools

### bimp_fetch_all
Auto-paginate any readList endpoint. Handles offset, cursor, and page pagination.

```json
{
  "tool": "bimp_nomenclature_readList",
  "limit": 50,
  "enrich": true,
  "filters": { "nameContains": "gel" }
}
```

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
  "tool": "bimp_nomenclature_read",
  "uuids": ["uuid1", "uuid2", "uuid3"],
  "concurrency": 10
}
```

### bimp_bulk_update
Update multiple items in parallel. Works for create too.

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
| `bimp_auth_listCompanies` | List accessible companies |
| `bimp_auth_switchCompany` | Switch by code or UUID |

## Common Workflows

### Fetch All Products with Details
```
bimp_fetch_all { tool: "bimp_nomenclature_readList", enrich: true }
```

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
- Set `BIMP_MCP_LOG_FILE` to capture per-call telemetry (latency, bytes) when diagnosing slow workflows
