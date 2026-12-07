# BIMP MCP — API refresh & hardening (v0.7.0) — Design

- **Date:** 2026-12-07
- **Status:** draft, awaiting approval
- **Base:** `v0.6.0` (`chore/runtime-v0.6.0-merge` @ `67acfdc` — the build the configured MCP actually runs from `bimp-mcp.worktrees/runtime/dist`)
- **Branch / worktree:** `feat/api-refresh-2026-12` @ `bimp-mcp.worktrees/api-refresh`

## 1. Intent

Bring the MCP up to date with the BIMP public API, which has grown since the spec
was last imported (2026-03-29), and remove the friction agents hit today: endpoints
with invisible parameters, opaque errors, list endpoints `bimp_fetch_all` cannot
paginate, and no way to let a client auto-approve reads while gating writes. Keep the
tool surface small (the 143 → 9 tool reduction in `506efc1` was deliberate).

## 2. Findings (evidence, measured 2026-12-07)

| # | Finding | Evidence | Consequence |
|---|---|---|---|
| F1 | Upstream grew 144 → 254 operations: **+113 new, 42 changed**, 3 ours-only | Live spec is embedded JSON in `https://app.bimpsoft.com/docs` (`<script id="api-reference" type="application/json">`); no standalone URL; `github.com/Bimpsoft/public-api` is stale (2022) | New ops are unreachable: `bimp_api` rejects names absent from `bimp-api.json` |
| F2 | Ours-only ops `/org2/contracts/read`, `/org2/contracts/upsert`, `/org2/projects/readDocuments` (added in `ccf36d6`) are not in the public spec | diff | A naive overwrite of `bimp-api.json` deletes them |
| F3 | Generator reads only top-level `properties`; request bodies built with `allOf`/`anyOf` get an **empty input schema and pagination `none`** | `tool-generator.ts`; 7 such ops in production today (`nomenclature/api-create`, `readLeftovers`, `readPrices`, `contract/api-readList`, `invoiceForCustomerPayment/api-create|update`, `purchaseInvoice/api-update`), 12 after refresh (+`readMovements`, `readTurnovers`, `readBatches`, `primeCost`, `salesInvoice/api-readExternalIdsList`) | Agents guess fields blind; `bimp_fetch_all` does a single request on paginated ops |
| F4 | `bimp_fetch_all` assumes `data` is an array | Live list shapes: 49 × `data[]`, 6 × `data{rows,total}` (`writeOffOfInventories`, `inventoryPosting`, `additionalSpendings`, `refundToCustomer`, `movementOfInventories`, `machinery`), 2 × `data{items,next_cursor}` (inventory cursor) | Spreading an object throws `TypeError` on those 8 ops |
| F5 | Cursor branch sends `cursor`/`count`; API expects `lastId`/`limit` (+`lastBatchId` with `byBatches`) and returns `data.next_cursor` / `data.next_cursor_batch_id` | spec params vs `utilities.ts` | Cursor pagination via `bimp_fetch_all` is broken |
| F6 | Errors drop the response body | 400 body is `{"success":false,"errors":[{"message":"body must have required property 'period'"}],"warnings":[]}`; client throws `BIMP API error: 400 on POST …` | Agent can't self-correct |
| F7 | No parameter discovery for agents | `bimp_api` description lists only `entity: actions` | Grows worse at 254 ops |
| F8 | No read/write separation | `bimp_api` executes reads, creates, updates, and (new) ~20 `cancel`/`delete` ops | Clients can't auto-approve reads only; no read-only mode for production companies |
| F9 | Telemetry logs raw `params` (first 300 chars) | `entryFor()` in `client.ts`; new `webhook/api-upsert` carries `secret`, `extraHeaders` | Secrets in `BIMP_MCP_LOG_FILE` when telemetry is on |
| F10 | Tool results are pretty-printed (`JSON.stringify(x, null, 2)`) | `index.ts` `truncateResponse` | Whitespace costs tokens and fills the 80k-char cap sooner |
| F11 | New stock analytics are usable but heavy | Nov 2026, service-auth company: `readTurnovers` = 2,354 rows / 24 pages / 24 s; `readMovements(salesInvoice)` = 5,016 rows / 51 sequential pages / 50 s (≈1 s/page, rising with offset) | Raw turnovers don't fit one tool result → need server-side aggregation; deep offset paging needs parallelism |
| F12 | `readMovements` does **not** beat the current sales path | Same month: 146 invoices → list + enrich = 148 calls run 8-parallel; movements carry `cost` but no sale price | Do not rebuild `bimp_sales_aggregate` on movements |
| F13 | `cost` in turnovers/movements looks like a placeholder in this company (0.01 per unit) | probe rows | Quantity is the trustworthy dimension; cost is reported but flagged |
| F14 | Hygiene | SDK `1.28.0` (latest `1.32.2`); server version hard-coded `0.6.0`; CI tests Node 18 while README says 20+; docs say "~135 tools" but 12 are exposed; README misses `bimp_priceList_syncPrices` | Drift and misleading docs |

## 3. Goals, non-goals, anti-goals

**Goals**
- G1. Every public BIMP operation is callable, and its parameters are discoverable by the agent.
- G2. Upstream drift is detected automatically; refreshing is one command and never loses ours-only ops.
- G3. Reads and writes are separate tools with MCP annotations, so a client can auto-approve reads and gate writes; an env switch makes the server read-only.
- G4. A failed call tells the agent why (BIMP's own validation messages).
- G5. Fewer tokens per answer: compact JSON, projection on `bimp_api` lists, server-side stock aggregation.
- G6. `bimp_fetch_all` paginates every list shape and is faster on deep offset pagination.

**Non-goals**
- One MCP tool per endpoint.
- Rebuilding `bimp_sales_aggregate` on `readMovements` (F12).
- A webhook receiver. The MCP only manages subscriptions, through the generic write tool.
- Publishing to npm, tagging, pushing, or rolling out to the runtime worktree. Each needs a separate explicit ask.
- Converting float money in existing `sales-aggregate` / `priceList_syncPrices` to minor units (separate change).

**Anti-goals** (failure even if it "works")
- Auto-retrying a non-idempotent write (duplicate documents).
- Losing the ours-only ops on refresh.
- `tools/list` growing past 15 tools.
- Writing to a production company from tests.

## 4. Approaches

**Exposing 113 new operations**

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | Generic meta-tool + on-demand schema tool | Small `tools/list`; agent pays one extra call to learn params of an unfamiliar op | **Chosen** |
| B | One MCP tool per operation (254) | Params visible upfront, but tens of thousands of schema tokens every session; reverses `506efc1` | Rejected |
| C | Hand-written domain tools | Best ergonomics, maintenance on every BIMP release | Only where server-side aggregation is needed (turnovers) |

**Read/write control**

| | Approach | Verdict |
|---|---|---|
| i | Split into `bimp_api` (read) + `bimp_api_write` (write), annotations per tool, plus `BIMP_MCP_READ_ONLY` | **Chosen**: client permission layers work per tool, not per argument |
| ii | Single tool with a `confirm: true` argument | Rejected: the client can't see or gate on arguments |
| iii | Env read-only mode only | Kept as an addition to (i), not instead of it |

## 5. Design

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

### 5.1 Spec sourcing
- `bimp-api.json` holds the upstream spec verbatim, written only by `npm run spec:sync`.
- `bimp-api.overlay.json` holds the ours-only ops (F2) in OpenAPI `paths` format, each marked `"x-bimp-private": true`.
- At startup, `index.ts` merges `overlay.paths` over `upstream.paths` (per path + method). When an overlay op shadows an upstream op, it logs a warning to stderr.
- `scripts/sync-spec.ts`:
  1. Fetch `/docs` and extract the `api-reference` script body.
  2. Parse it and sanity-check it: `openapi` is 3.x and there are more than 100 paths.
  3. Write `bimp-api.json` (2-space indent, upstream key order).
  4. Print a markdown diff against the previous file: added/removed ops and changed request/response fields.
- With `--check`, the script writes nothing and exits 1 on drift.
- The diff logic lives in pure `src/spec-diff.ts` and is unit-tested.
- `.github/workflows/spec-drift.yml` runs weekly (Mon 07:00 UTC) and on manual dispatch: `spec:sync --check`, with the diff written to `$GITHUB_STEP_SUMMARY`. The job fails on drift as a signal only; it is separate from `ci.yml`.
- Add `bimp-api.overlay.json` to `files` in `package.json`.

### 5.2 Generator (`tool-generator.ts`)
- **`normalizeSchema`**:
  - Recursively merges `allOf`: properties are merged and `required` is the union.
  - For top-level `anyOf`/`oneOf`: one object-like variant → use it; several → union of properties, `required` = intersection, and the description says "accepts N shapes".
  - Runs before property and pagination extraction.
- **`ToolMetadata` gains:**
  - `access: "read" | "write"`. GET → read. A last path segment (sans `api-`) matching `/^read/` or in `{primeCost, list, cursor, components, download}` → read. **Everything else → write (default-deny).**
  - `listShape: "array" | "rows" | "items" | "none"`, taken from the 200-response `data` schema.
  - `summary`: the operation summary, or the description with HTML stripped.
- HTML tags and entities are stripped from every description exposed to agents.
- Startup throws if two operations map to the same tool name (0 today).

### 5.3 Tool surface

| Tool | Access / annotations | Notes |
|---|---|---|
| `bimp_api` | `readOnlyHint: true` | Executes `access=read` ops only. A write op returns `isError` that names `bimp_api_write`. New optional `fields` / `light` (reuses `project()`) for list results |
| `bimp_api_write` | `destructiveHint: true`, `idempotentHint: false` | Executes `access=write` ops only. Not listed and rejected when `BIMP_MCP_READ_ONLY=true` |
| `bimp_api_schema` (new) | `readOnlyHint: true` | Input `tool_name` **or** `entity`. Returns method, path, access, summary, pagination, listShape, compact request params (name, type, required, enum, description ≤120 chars, nesting ≤3 levels) and response `data` fields (≤2 levels). With `entity`: its ops with one-line summaries |
| `bimp_inventory_turnovers` (new) | `readOnlyHint: true` | §5.7 |
| `bimp_fetch_all`, `bimp_batch_read`, `bimp_sales_aggregate`, `bimp_nomenclature_findByArticle`, `bimp_nomenclatures_read`, `bimp_nomenclatures_readList`, `bimp_auth_listCompanies` | `readOnlyHint: true` | unchanged behaviour (`fetch_all` per §5.6) |
| `bimp_bulk_update`, `bimp_nomenclatures_upsert`, `bimp_priceList_syncPrices` | `destructiveHint: true` | hidden in read-only mode |
| `bimp_auth_switchCompany` | not read-only, not destructive | unchanged |

- Utilities that take an operation name enforce its access class, because the tool's own annotation is what the client gates on:
  - `bimp_fetch_all` and `bimp_batch_read` accept only `read` ops. Otherwise `batch_read` with a `…_cancel` op would mass-cancel under `readOnlyHint`.
  - `bimp_bulk_update` accepts only `write` ops whose action starts with `update` or equals `upsert`. Mass create/cancel/delete goes one call at a time through `bimp_api_write`.
- The catalogs in the `bimp_api` and `bimp_api_write` descriptions list only the ops each tool accepts. Each line is `entity: actions` and the catalog points to `bimp_api_schema`.
- An unknown `tool_name` returns up to 10 closest names (substring first, then edit distance), not the full list.
- `CallTool` still accepts direct generated names (`bimp_salesInvoice_readList`) for backward compatibility, with the same read/write and read-only rules.
- Total: 15 tools today vs 12 before; 11 in read-only mode.

**Feature toggle `BIMP_MCP_WRITE_SPLIT`** (default `true`; `false` or `0` turns it off), so the split can be switched off without a release.

| | `WRITE_SPLIT=true` (default) | `WRITE_SPLIT=false` (legacy, v0.6 behaviour) |
|---|---|---|
| `bimp_api` | read ops only, `readOnlyHint: true` | read and write ops, `destructiveHint: true`, catalog lists all ops |
| `bimp_api_write` | listed | not listed. Calls are still routed under the write rules, so clients that learned the name keep working |
| Tool count | 15 | 14 |

- `BIMP_MCP_READ_ONLY=true` overrides both: writes are rejected everywhere, and the count is 11 in either mode.
- Utility access guards (above) apply in both modes.

### 5.4 Client (`client.ts`)
- **`BimpApiError`** (`status`, `method`, `path`, `errors: string[]`, `warnings: string[]`).
  - Message: `BIMP 400 POST /org2/inventory/api-readMovements: body must have required property 'period'`.
  - A non-JSON body (e.g. a 502 HTML page) uses its first 300 chars.
  - Tool handlers return this message with `isError`.
- **Retry** only when the caller marks the call idempotent (`request(…, { retry: true })`). The `bimp_api` read path and read utilities do; writes never do.
  - Triggers: 429, 502, 503, 504, network errors, timeouts.
  - 3 attempts total, backoff `500 ms · 2^n` + jitter, honouring `Retry-After` up to 10 s.
- **Telemetry redaction:** before truncation, values whose keys match `/secret|password|token|authorization|authkey|extraheaders/i` are replaced with `"***"`, recursively.
- Whether BIMP ever answers HTTP 200 with `success:false` is unverified. If the builder observes it, raise `BimpApiError` for it too.

### 5.5 Output
- Tool results are compact JSON (`JSON.stringify(result)`). `MAX_RESPONSE_SIZE` stays at 80,000 chars.
- Truncation also finds arrays at `data.rows` and `data.items`.

### 5.6 `bimp_fetch_all`
- Items are extracted by `listShape` (`data` / `data.rows` / `data.items`).
- Cursor: send `lastId` = previous `next_cursor` and `limit`. When `byBatches`, also send `lastBatchId` = `next_cursor_batch_id`. Stop when `next_cursor` is null/absent or the page is short.
- Offset: new `pageConcurrency` (default 4, max 8), read ops only.
  - Fetch a window of consecutive pages concurrently, stop at the first short page, and discard later pages.
  - For `rows` shape, `total` gives the exact page count.
- Required non-pagination body fields (e.g. `period`, `dateFrom`) keep flowing through `filters`. The description says so, with a `readMovements` example.

### 5.7 New tool `bimp_inventory_turnovers`
- **Input:**
  - `dateFrom`, `dateTo` (`YYYY-MM-DD`, inclusive)
  - `warehouseUuids?`, `nomenclatureUuids?`
  - `groupBy`: `nomenclature` (default) | `warehouse` | `nomenclature_warehouse`
  - `nonZero` (default `true`: drop rows whose quantities are all 0)
  - `sortBy`: `sale` (default) | `closing` | `receipt` | `writeOff` | `opening`
  - `limit` (default 200)
- **Source row semantics** (probe 2026-12-07):
  - One row = warehouse × nomenclature for the whole period.
  - `quantity` and `cost` each carry `opening`, `receipt`, `sale`, `writeOff`, `transfer` and `closing` as separate numbers.
  - `cost` values are row totals, not unit cost: `opening` 35 pcs ↔ `cost.opening` 0.35. They are summed as-is.
  - Summing across warehouses of the same nomenclature is valid; transfers net out.
  - Whether `transfer` is signed is unverified (it was 0 in samples); it is summed as-is.
- **Process:** paginate `readTurnovers` with `pageConcurrency`, then aggregate per group.
  - Quantities are summed as numbers.
  - Cost is summed in **integer minor units** (`Math.round(cost*100)`) and returned as `costMinor`, following the house rule on money.
- **Derived per row:**
  - `sellThrough = sale / (opening + receipt)` (null when the denominator is 0)
  - `daysOfCover = closing / (sale / days)` (null when sale = 0)

  The exact formulas are a business decision. They are isolated in one pure function so they can be tuned.
- **Output:** `{ period, groupBy, rows: [{ uuid, name, warehouse?, qty: {opening, receipt, sale, writeOff, transfer, closing}, costMinor: {…}, sellThrough, daysOfCover }], totals, meta: { sourceRows, pages, returned, costNote } }`. `costNote` warns that cost may be unreliable (F13).

### 5.8 Prompts, skills, docs
- **`src/prompts.ts`:**
  - `bimp_erp_context`: new entities — party/batches, counterpartyNomenclature, refundSupplier/refundFromSupplier, paymentToSupplier, inventoryPosting, enteringOpeningBalances, additionalSpendings, interaccountTransfer, loans/investments, otherIncome, financing-balance, production-task, webhooks, external-ID mapping.
  - `bimp_data_analysis`: turnovers/movements guidance with the F11/F12 numbers.
  - Workflow prompts: the `cancel` ops and supplier returns.
- **Repo skills** `bimp-mcp-guide/SKILL.md` and `bimp-erp-context/SKILL.md`: the new tools, read/write split, schema discovery.
- **README:**
  - Tool table and read-only mode.
  - "Refreshing the API spec" section.
  - Migration note: writes moved to `bimp_api_write`.
  - Both Mermaid diagrams (request flow, spec sync).
  - Fix the tool count; document `bimp_priceList_syncPrices`.
- **CLAUDE.md:** architecture list (overlay, spec-diff, sync script, new tools), corrected counts.

### 5.9 Hygiene
- `@modelcontextprotocol/sdk` → `^1.32.2`.
- The server version is read from `package.json` at runtime.
- `engines.node` set to `>=20`; CI matrix 20/22/24.
- `package.json` version set to `0.7.0`. No tag, no publish.

## 6. Constraints
- **Tests:**
  - Unit tests mock `BimpClient`, as they do today.
  - Write-path integration tests run only on the test company **nailsmade shop (000001398)** with direct auth. They run only if direct-auth credentials for it are supplied; otherwise the write path is verified by unit tests with mocks.
  - The current `.env` is service mode (bimp-auth) on a production company. Use it for **read-only** live tests only.
  - **Live read-only suite:** a separate vitest project `live` (`tests/live/**`, `npm run test:live`), kept apart from the write-capable `integration`/`functional` suites.
    - It runs only when `BIMP_AUTH_PROVIDER=service` and `BIMP_AUTH_KEY` are set, and is skipped otherwise.
    - It always builds its server context with `readOnly: true` and calls only `read` ops.
    - bimp-auth consumer scopes cover token operations, not BIMP API verbs. Read-only is therefore enforced by the MCP, not by the key.
- **Runtime:** `bimp-mcp.worktrees/runtime` (what Claude Code runs) is not touched. Rollout is a separate ask.
- No push, tag, publish, or deploy.
- **Order:** generator normalization (§5.2) lands before importing the new spec, so no op is ever schema-blind on the branch.

## 7. Left to the builder
- Fuzzy-match algorithm details.
- The exact text rendering of `bimp_api_schema` output, within the §5.3 limits.
- Module file layout.
- Test fixtures.
- The jitter formula.
- Whether `spec:sync` keeps a backup of the previous file.

## 8. Calls made in this design (review these)
1. Base on `v0.6.0` (runtime branch), not `main` (3 commits behind).
2. Overlay file merged at load time, rather than patching `bimp-api.json` during sync.
3. `bimp_api` becomes read-only, and writes move to `bimp_api_write`. This is **breaking** for any prompt or skill that writes through `bimp_api`. Two mitigations: an error message naming the new tool, and the `BIMP_MCP_WRITE_SPLIT=false` toggle, which restores v0.6 behaviour. The user approved this "with a toggle"; the toggle defaults to on.
4. Default-deny classification: an unknown action is a write.
5. `pageConcurrency` default 4 (no 429s observed; BIMP rate limits undocumented).
6. Read-only mode hides `bimp_priceList_syncPrices` entirely, including its dry-run.
7. `sellThrough` / `daysOfCover` as the derived stock metrics.
8. `bimp_bulk_update` is limited to `update*`/`upsert` ops; `fetch_all` and `batch_read` are limited to read ops.
9. The current `bimp-api.json` is treated as an unedited upstream copy. The only request field upstream removed is in `movementOfInventories/api-readList` filters, which looks like an upstream refactor. The sync step still reviews every removed field before committing.
10. `feat/abc-seasonality-mcp-telemetry` is treated as superseded (its commits landed on `main` under new hashes). It is not merged or deleted.
