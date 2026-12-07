---
name: bimp-erp-context
description: ERP domain knowledge for BIMP (bimpsoft.com). Use when working with BIMP MCP tools — provides entity relationships, Ukrainian terminology mapping, API patterns, and planning/accounting field reference.
---

# BIMP ERP Context

Use this skill when working with BIMP MCP tools to understand the ERP domain, entity relationships, and API behavior.

## Entity Relationships

```
Organization
  +-- Warehouse (storage locations)
  +-- Employee (staff)
  +-- Currency / VAT (reference data)
  |
  +-- Nomenclature (products & services)
  |     +-- NomenclatureGroup (categories)
  |     +-- UnitOfMeasurement
  |     +-- Specification (BOM: materials + quantities)
  |     +-- PriceList (per-product prices)
  |     +-- Inventory (stock balances per warehouse)
  |
  +-- Counterparty (customers & suppliers)
  |     +-- Contract (terms, currency, price list)
  |
  +-- Sales: Order -> SalesInvoice -> CustomerPayment
  |         (returns: customer-inventories-return, refundToCustomer)
  +-- Procurement: SupplierInvoice -> PurchaseInvoice -> paymentToSupplier
  |         (returns: refundSupplier = goods, refundFromSupplier = money)
  +-- Supplier catalog: counterpartyNomenclature (products per supplier)
  +-- Production: Specification -> ProductionOrder -> ProductionAssembly
  +-- Inventory: Movement, Write-off, inventoryPosting, party (batches)
  +-- Finance: financing-balance (read-only), interaccountTransfer, otherIncome,
  |            additionalSpendings, enteringOpeningBalances, loans / investments
  +-- Production extras: production-task
  +-- Integration: webhook (+ webhooks/destinations), api-saveExternalId
```

## Full Production Chain

```
Counterparty (supplier)
  -> PurchaseInvoice (procure components)
    -> Inventory (components in stock)
      -> Specification (BOM: components -> product)
        -> ProductionOrder (plan production)
          -> ProductionAssembly (execute)
            -> Inventory (finished goods)
              -> SalesInvoice (sell to customer)
```

## Ukrainian Terminology

| Ukrainian | English | API Entity |
|-----------|---------|------------|
| Номенклатура | Product | nomenclature |
| Контрагент | Counterparty | counterparty |
| Специфікація | Specification/BOM | specification |
| Замовлення покупця | Customer Order | invoiceForCustomerPayment |
| Реалізація | Sales Invoice | salesInvoice |
| Прихідна накладна | Purchase Invoice | purchaseInvoice |
| Виробничий наказ | Production Order | production-order |
| Склад | Warehouse | warehouse |
| Оплата постачальнику | Payment to Supplier | paymentToSupplier |
| Повернення постачальнику | Supplier Return (goods) | refundSupplier |
| Повернення коштів від постачальника | Refund from Supplier (money) | refundFromSupplier |
| Оприбуткування | Inventory Posting | inventoryPosting |
| Партія | Party (batch) | party |
| Виробниче завдання | Production Task | production-task |
| Залишки | Inventory | inventory |

## Key API Behaviors

1. **readList returns INCOMPLETE data** for many entities (salesInvoice, specification, purchaseInvoice, production-order). Use `bimp_fetch_all` with `enrich=true` or call the `read` endpoint for full details.
2. **No total count** in paginated responses. Last page: `data.length < requested count`.
3. **Max page size is 100** for offset/count pagination.
4. **All mutations are POST** — even updates and deletes.
5. **UUID is the primary key** for all entities.
6. **`access-token` header, not `Authorization: Bearer`.** All requests — including `api-selectCompany` — authenticate via a header literally named `access-token`. After `api-login` use `accessToken` there; after `api-selectCompany` use `companyAccessToken`.
7. **Reads vs writes.** Reads go through `bimp_api`, writes (including `api-cancel`) through `bimp_api_write`. Use `bimp_api_schema` to discover parameters. Under `BIMP_MCP_READ_ONLY=true` writes are rejected.
8. **Cancel, don't delete.** Posted documents are reversed with their `api-cancel` operation (`bimp_{entity}_cancel`).
9. **External IDs.** `api-saveExternalId` (salesInvoice, counterparty, nomenclature, invoiceForCustomerPayment) maps a BIMP record to its id in another system so syncs stay idempotent.
10. **Three list shapes**: `data[]`, `data{rows,total}`, `data{items,next_cursor}`; `bimp_fetch_all` normalises them.
11. **Stock questions** (selling, stuck, days of cover): `bimp_inventory_turnovers`. Revenue/ABC/seasonality: `bimp_sales_aggregate`. Avoid `readMovements` for sales: no sale price and about 1 s per page.
12. **`Наименование` is globally unique** across nomenclatures. Collisions on create return 400. Add a suffix (e.g. `Collection`, `Kit`) to disambiguate.

## Authentication Flow

```
POST /org2/auth/api-login            (no header)
  -> { accessToken, refreshToken }

POST /org2/auth/api-selectCompany    (header: access-token: <accessToken>)
  body: { uuid } or { code }
  -> { companyAccessToken }

POST /org2/<anything>                (header: access-token: <companyAccessToken>)
```

Python smoke test:

```python
resp = requests.post(f"{base}/org2/auth/api-login",
    json={"email": email, "password": password})
access_token = resp.json()["data"]["accessToken"]

resp = requests.post(f"{base}/org2/auth/api-selectCompany",
    json={"code": "000001398"},
    headers={"access-token": access_token})
company_token = resp.json()["data"]["companyAccessToken"]

# All subsequent calls:
headers = {"access-token": company_token}
```

## Two Nomenclature API Surfaces

- `/org2/nomenclature/*` (singular, camelCase, strict schema) — documented. Does NOT support kits (`isKit` is rejected by `api-create`).
- `/org2/nomenclatures/*` (plural, 1C-style Russian/Ukrainian field names) — internal, used by web UI. Single `upsert` endpoint for both create and update. Only surface that supports kits (наборів) and full planning fields.

MCP: `bimp_nomenclatures_*` wrappers hide the 1C field names (minStock ↔ МинимальныйОстаток, etc.) and handle kit composition. Use them for planning fields and kits.

## `Ссылка` — 1C Inside-Out GUID Encoding

Kit components reference their parent nomenclature via a `Ссылка` field: base64 of the UUID bytes reordered using 1C's inside-out layout:

```python
import base64, uuid

def uuid_to_reference(uuid_str: str) -> str:
    b = uuid.UUID(uuid_str).bytes
    # inside-out: b[8..10] + b[10..16] + b[6..8] + b[4..6] + b[0..4]
    reordered = b[8:10] + b[10:16] + b[6:8] + b[4:6] + b[0:4]
    return base64.b64encode(reordered).decode()
```

Without the correct `Ссылка`, the server accepts the payload but the kit composition is silently broken. `bimp_nomenclatures_upsert` computes this automatically when you pass `kitComposition`.

## Planning & Accounting Fields

Available only via extended tools (`bimp_nomenclatures_read`, `bimp_nomenclatures_upsert`):

| Field | Description |
|-------|-------------|
| minStock | Minimum stock level — triggers reorder |
| maxStock | Maximum stock level — replenishment target |
| speedOfDemand | Demand rate per period |
| insuranceReserve | Safety stock buffer |
| deliveryTerm | Delivery lead time in days |
| plannedCost | Planned unit cost |

These are NOT available on the standard `/org2/nomenclature/` operations (`bimp_nomenclature_readList` and friends; there is no `bimp_nomenclature_read`).

## Procurement Analysis Pattern

1. Read planning fields via `bimp_nomenclatures_read` for each product
2. Get current stock via `bimp_nomenclature_readStocks`
3. Fetch BOMs via `bimp_fetch_all` with `tool=bimp_specification_readList`, `enrich=true`
4. Calculate deficit: `max(0, minStock - currentStock)`
5. Explode BOM to get required component quantities
6. Compare component needs against component stock
7. Prioritize by `deliveryTerm` (longest lead time first)
