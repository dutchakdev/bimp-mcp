# BIMP MCP API Refresh & Hardening (v0.7.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every public BIMP operation (254 upstream) callable and discoverable through a small, read/write-separated MCP tool surface, with clear errors, safe retries, working pagination on every list shape, and server-side stock aggregation.

**Architecture:** The upstream OpenAPI spec is synced verbatim into `bimp-api.json`. Our private ops live in `bimp-api.overlay.json` and are merged at load. The generator normalizes `allOf`/`anyOf`, classifies each op as read/write, and records its list shape. Tool routing moves out of `index.ts` into a testable `server-tools.ts`, which enforces the read/write split and the read-only mode.

**Tech Stack:** TypeScript (ESM, `.js` import suffixes), Node ≥20, `@modelcontextprotocol/sdk` ^1.32.2, Vitest, tsx.

**Spec:** `docs/superpowers/specs/2026-12-07-api-refresh-design.md`

## Global Constraints

- Work only in `bimp-mcp.worktrees/api-refresh` (branch `feat/api-refresh-2026-12`, based on `v0.6.0`). Never touch `bimp-mcp.worktrees/runtime`.
- No `git push`, tag, `npm publish`, or deploy. Commit steps run only when the user has authorized commits for this execution; otherwise leave changes staged.
- Code, comments, docs, test names, and commit messages are in English.
- **Write endpoints:**
  - Never called against the service-mode company or HEYLOVE (`000001220`).
  - Write integration tests run only on `000001398` with direct auth.
  - Live smoke checks run with `BIMP_MCP_READ_ONLY=true`.
- New money math uses integer minor units (`Math.round(x * 100)`), never accumulated floats.
- **Tool surface:**
  - Feature toggle `BIMP_MCP_WRITE_SPLIT`: default on; `false` or `0` turns it off.
  - Split on: `tools/list` has exactly **15 tools**. Split off (legacy): **14**, without `bimp_api_write`, and `bimp_api` accepts writes.
  - `BIMP_MCP_READ_ONLY=true` (accepts `true` or `1`) overrides both: **11 tools**, writes rejected everywhere.
  - Read-only mode hides `bimp_api_write`, `bimp_bulk_update`, `bimp_nomenclatures_upsert`, and `bimp_priceList_syncPrices`.
- **Classification:**
  - GET → `read`.
  - Last non-param path segment, with `api-` stripped, matching `/^read/` or in `{primeCost, list, cursor, components, download}` → `read`.
  - Anything else → `write`.
- **Retry:**
  - Only when the caller passes `{ retry: true }`.
  - Triggers: statuses 429/502/503/504, network errors, and timeouts.
  - 3 attempts total, backoff `retryBaseMs · 2^n` + jitter (`retryBaseMs` default 500), `Retry-After` honored but capped at 10 000 ms.
- **Telemetry:** before logging, values of keys matching `/secret|password|token|authorization|authkey|extraheaders/i` are replaced with `"***"`, recursively.
- Tool results are compact JSON; `MAX_RESPONSE_SIZE = 80_000` chars.
- `pageConcurrency`: default 4, max 8.

## Review Focus

1. **Write op via the backward-compat direct name in read-only mode.** `bimp_salesInvoice_create` called directly must be rejected exactly like `bimp_api_write` is. Pinned in Task 4.
2. **Network timeout on a create.** It must surface once, never be retried, and never create a duplicate. Pinned in Task 3.
3. **Concurrent pages resolving out of order with `limit`.** The result is exactly `skip..skip+limit` in offset order, with no duplicates or gaps. Pinned in Task 6.
4. **A read-only utility handed a write op.** `bimp_batch_read {tool:"bimp_salesInvoice_cancel"}` would otherwise mass-cancel under `readOnlyHint`; it must be rejected before any request. Likewise `bimp_bulk_update` with a `create`/`cancel`/`delete` op. Pinned in Task 4.
5. **Secrets nested inside arrays/objects of a write body** (`webhook/api-upsert` `extraHeaders`, `secret`). Redacted in the telemetry line. Pinned in Task 3.

---

## File Structure

| File | Responsibility | Task |
|---|---|---|
| `src/tool-generator.ts` (modify) | normalize schemas, classify access, list shape, HTML strip, collision guard | 1 |
| `bimp-api.overlay.json` (create) | ours-only ops (`contracts/read`, `contracts/upsert`, `projects/readDocuments`) | 2 |
| `src/spec-loader.ts` (create) | merge upstream + overlay | 2 |
| `src/spec-sync.ts` (create) | extract spec from docs HTML | 2 |
| `src/spec-diff.ts` (create) | diff two specs, render markdown | 2 |
| `scripts/sync-spec.ts` (create) | CLI: fetch → diff → write / `--check` | 2 |
| `.github/workflows/spec-drift.yml` (create) | weekly drift signal | 2 |
| `src/errors.ts` (create) | `BimpApiError` | 3 |
| `src/client.ts` (modify) | error bodies, retry | 3 |
| `src/request-log.ts` (modify) | `redactParams` | 3 |
| `src/list-shape.ts` (create) | locate/replace list arrays in responses | 4 |
| `src/server-tools.ts` (create) | tool list, routing, read/write + read-only enforcement, output formatting | 4 |
| `src/index.ts` (modify) | wiring only | 4 |
| `src/schema-describe.ts` (create) | compact op/entity descriptions | 5 |
| `src/utilities.ts` (modify) | `access` on tools, fetch_all shapes/cursor/concurrency, shared offset pager | 4, 6 |
| `src/inventory-turnovers.ts` (create) | pure aggregation + derived metrics | 7 |
| `src/inventory-turnovers-tool.ts` (create) | `bimp_inventory_turnovers` | 7 |
| `src/prompts.ts`, `bimp-mcp-guide/SKILL.md`, `bimp-erp-context/SKILL.md`, `CLAUDE.md`, `README.md` (modify) | docs | 2,4–8 |
| `scripts/smoke-readonly.ts` (create) | live read-only E2E over stdio | 9 |
| `package.json`, `.github/workflows/ci.yml` (modify) | SDK, engines, matrix, version | 9 |

---

### Task 0: Workspace setup

- [ ] **Step 1:** In the worktree, `npm ci`.
- [ ] **Step 2:** Get a green baseline.
  Run: `npm test`
  Expected: `Tests  N passed`, no failures. Record N.

---

### Task 1: Generator — normalization, access, list shape

**Files:**
- Modify: `src/tool-generator.ts`
- Test: `tests/unit/tool-generator.test.ts`

**Interfaces:**
- Produces:
  - `export type Access = "read" | "write"`
  - `export type ListShape = "array" | "rows" | "items" | "none"`
  - `ToolMetadata` gains `access: Access`, `listShape: ListShape`, `summary: string`.
  - `ToolDefinition` gains `responseSchema?: Record<string, unknown>` (the normalized 200-response `data` schema).
  - `export function normalizeSchema(schema: Record<string, unknown>): { type: "object"; properties: Record<string, unknown>; required?: string[]; description?: string }`
    - Deep-merges `allOf`; `required` is the union.
    - Top-level `anyOf`/`oneOf` → union of properties, `required` = intersection, plus the description `"Accepts N shapes."`. A single object-like variant is taken as-is.
    - Strips HTML from every nested `description`.
  - `export function classifyAccess(method: string, path: string): Access`
  - `export function detectListShape(responseSchema: unknown): ListShape`
    - Input is the 200 schema's `data` property.
    - `type: array` → `array`; object with `rows` → `rows`; object with `items` → `items`; else `none`.
  - `export function stripHtml(text: string): string` removes tags and decodes `&quot; &amp; &lt; &gt; &#39;`.
  - `generateTools(spec)` throws `Error("Duplicate tool name <name>: <pathA> and <pathB>")` on a collision.

- [ ] **Step 1: Write failing tests**
  - `normalizeSchema merges allOf filters + pagination`
    - Fixture: the `readTurnovers` request shape, i.e. `allOf[{properties:{dateFrom,dateTo,warehouseUuids,nomenclatureUuids}, required:[dateFrom,dateTo]}, {properties:{pagination:{properties:{offset,count}}}, required:[pagination]}]`.
    - Expect property keys `["dateFrom","dateTo","warehouseUuids","nomenclatureUuids","pagination"]` and `required` equal to `["dateFrom","dateTo","pagination"]`.
  - `normalizeSchema resolves allOf nested inside anyOf`
    - Fixture: `anyOf[{allOf[{allOf[{properties:{name,unitOfMeasurementUuid},required:[name,unitOfMeasurementUuid]},{properties:{fullName,article}}]}]}, {properties:{name,isKit},required:[name]}]`.
    - Expect properties ⊇ `name, unitOfMeasurementUuid, fullName, article, isKit`, `required` equal to `["name"]`, and a description containing `"Accepts 2 shapes."`.
  - `normalizeSchema strips HTML from nested descriptions`
    - Fixture description: `'obtainable from the <a href="https://x">/warehouse/api-readList</a> request &quot;x&quot;'`.
    - Expect `'obtainable from the /warehouse/api-readList request "x"'`.
  - `generateTools detects offset pagination through allOf`: an op with the allOf fixture → `metadata.paginationType === "offset"` and `inputSchema.required` contains `"dateFrom"`.
  - `classifyAccess` table:

    | method | path | expected |
    |---|---|---|
    | GET | `/org2/inventory/api-readList/cursor` | read |
    | GET | `/org2/inventory/kits/{kitGuid}/components` | read |
    | POST | `/org2/webhooks/destinations/list` | read |
    | POST | `/org2/nomenclature/api-primeCost` | read |
    | POST | `/org2/projects/readDocuments` | read |
    | POST | `/org2/salesInvoice/api-readByExternalId` | read |
    | POST | `/org2/salesInvoice/api-cancel` | write |
    | POST | `/org2/integrationSettings/api-create/v2` | write |
    | POST | `/org2/integrationSettings/lastUploadDateChange` | write |
    | POST | `/org2/counterparty/api-saveExternalId` | write |
    | POST | `/org2/contracts/upsert` | write |
    | POST | `/org2/foo/api-somethingNew` | write |

  - `detectListShape`:
    - `{type:"array"}` → `array`
    - `{type:"object",properties:{rows:{},total:{}}}` → `rows`
    - `{type:"object",properties:{items:{},next_cursor:{}}}` → `items`
    - `{type:"object",properties:{totalBalance:{}}}` → `none`
    - `undefined` → `none`
  - `generateTools throws on duplicate tool names`: paths `/org2/a-b/api-read` and `/org2/a_b/api-read` → throws matching `/Duplicate tool name bimp_a_b_read/`.
  - `real spec: no op with a request body has an empty input schema`
    - Load `bimp-api.json` from the repo root and run `generateTools`.
    - For every tool whose source op has `requestBody`: `Object.keys(inputSchema.properties).length > 0`.
- [ ] **Step 2: Confirm they fail.**
  Run: `npx vitest run --project unit tests/unit/tool-generator.test.ts`
  Expected: FAIL (`normalizeSchema` / `classifyAccess` not exported).
- [ ] **Step 3: Implement.** Apply `normalizeSchema` to request bodies before property extraction and pagination detection. Store `responseSchema` from `responses["200"].content["application/json"].schema.properties.data`, normalized. `summary` is `op.summary ?? stripHtml(op.description ?? "")`, truncated to 160 chars.
- [ ] **Step 4: Confirm they pass.**
  Run: `npm test`
  Expected: all unit tests pass. Existing generator tests are unchanged.
- [ ] **Step 5: Commit** — `feat: normalize allOf/anyOf request schemas and classify read/write ops`

---

### Task 2: Spec sourcing — overlay, sync, drift check, import live spec

**Files:**
- Create: `bimp-api.overlay.json`, `src/spec-loader.ts`, `src/spec-sync.ts`, `src/spec-diff.ts`, `scripts/sync-spec.ts`, `.github/workflows/spec-drift.yml`
- Modify: `bimp-api.json` (regenerated), `src/index.ts` (load via `loadSpec`), `package.json` (`scripts`, `files`), `README.md`
- Test: `tests/unit/spec-sync.test.ts`

**Interfaces:**
- Consumes: `normalizeSchema` (Task 1) for field flattening.
- Produces:
  - `export function mergeSpecs(upstream: OpenAPISpec, overlay: { paths: OpenAPISpec["paths"] }): { spec: OpenAPISpec; shadowed: string[] }`
    - `shadowed` entries look like `"POST /org2/contracts/read"`.
    - The overlay wins per path + method.
  - `export function loadSpec(rootDir: string): { spec: OpenAPISpec; shadowed: string[] }` reads `bimp-api.json` + `bimp-api.overlay.json`.
  - `export function extractSpecFromDocsHtml(html: string): OpenAPISpec`
    - Body of `<script id="api-reference" type="application/json" …>`, JSON-parsed.
    - Throws `"api-reference script not found"` if absent.
    - Throws `"Unexpected spec: …"` unless `openapi` starts with `"3."` and there are more than 100 paths.
  - `export interface SpecDiff { added: string[]; removed: string[]; changed: Array<{ op: string; addedFields: string[]; removedFields: string[] }> }`
    - `op` = `"POST /org2/x/api-y"`.
    - Fields are prefixed `req:` / `res:` and dotted, with `[]` for arrays, via normalized schemas.
  - `export function diffSpecs(prev: OpenAPISpec, next: OpenAPISpec): SpecDiff`
  - `export function renderDiffMarkdown(diff: SpecDiff): string` — first line `"+A new, −R removed, C changed"`.
  - npm scripts: `spec:sync` → `tsx scripts/sync-spec.ts`; `spec:check` → `tsx scripts/sync-spec.ts --check`.

- [ ] **Step 1: Write failing tests** (`tests/unit/spec-sync.test.ts`)
  - `extractSpecFromDocsHtml parses the embedded script`
    - Fixture HTML: a `<script id="api-reference" type="application/json" data-configuration="{&quot;spec&quot;:{}}">` whose body is `{"openapi":"3.1.0","paths":{…101 dummy paths…}}`.
    - Expect `openapi === "3.1.0"`.
  - `extractSpecFromDocsHtml throws when the script tag is missing` → `/api-reference script not found/`.
  - `extractSpecFromDocsHtml rejects a spec with ≤100 paths` → `/Unexpected spec/`.
  - `mergeSpecs: overlay adds private ops and wins on conflict`
    - Upstream has `POST /org2/contracts/read` with summary `"up"`; overlay has the same op with summary `"ours"` plus `POST /org2/projects/readDocuments`.
    - Expect the merged summary to be `"ours"`, `shadowed` to equal `["POST /org2/contracts/read"]`, and both ops to be present.
  - `diffSpecs reports added, removed and changed fields`
    - `prev` has ops A, B; `next` has A (with request field `period` added through `allOf`), C.
    - Expect `added=["POST C"]`, `removed=["POST B"]`, `changed[0].addedFields` to contain `"req:period"`.
  - `renderDiffMarkdown first line`: the diff above → starts with `"+1 new, −1 removed, 1 changed"`.
- [ ] **Step 2: Confirm they fail.**
  Run: `npx vitest run --project unit tests/unit/spec-sync.test.ts`
  Expected: FAIL (modules missing).
- [ ] **Step 3: Implement the three modules.**
- [ ] **Step 4: Create `bimp-api.overlay.json`.** Move the three private ops out of `bimp-api.json` verbatim into `{ "paths": { … } }`, adding `"x-bimp-private": true` on each op.
- [ ] **Step 5: Wire it up.**
  - `index.ts` uses `loadSpec(resolve(__dirname, ".."))` and writes each `shadowed` entry to stderr as `"[bimp-mcp] overlay shadows upstream: <op>"`.
  - Add `bimp-api.overlay.json` to `package.json` `files`.
- [ ] **Step 6: Implement `scripts/sync-spec.ts`.**
  - Fetch `${process.env.BIMP_BASE_URL ?? "https://app.bimpsoft.com"}/docs` with `User-Agent: bimp-mcp-spec-sync`.
  - Extract the spec and diff it against the current `bimp-api.json`.
  - Print the markdown to stdout.
  - Without `--check`: write the file (`JSON.stringify(spec, null, 2) + "\n"`).
  - With `--check`: exit 1 if there is any added, removed, or changed op.
- [ ] **Step 7: Run the tests.**
  Run: `npm test`
  Expected: PASS.
- [ ] **Step 8: Import the live spec.**
  Run: `npm run spec:sync | head -1`
  Expected: `+113 new, −0 removed, 42 changed`. Small deviations mean upstream moved since 2026-12-07; record the actual line in the commit message.
- [ ] **Step 8a: Review removed fields.** Scan the full diff output for `req:` entries in removed fields.
  - Expected: only `POST /org2/movementOfInventories/api-readList` (`filters.author[].uuid`, `filters.fromWarehouse[].uuid`, `filters.organization[].uuid`, `filters.toWarehouse[].uuid`).
  - Any other removed request field may be a local hand-edit. If so, stop, restore that op into `bimp-api.overlay.json`, and note it in the commit message.
- [ ] **Step 9: Verify the generator on the merged spec.**
  Run: `npx tsx -e 'import {loadSpec} from "./src/spec-loader.ts"; import {generateTools} from "./src/tool-generator.ts"; const t=generateTools(loadSpec(".").spec); const c={read:0,write:0}; t.forEach(x=>c[x.metadata.access]++); console.log(t.length,c.read,c.write, t.find(x=>x.name==="bimp_inventory_readTurnovers")?.metadata.paginationType)'`
  Expected: `251 139 112 offset` (as of 2026-12-07).
- [ ] **Step 10: Confirm there is no drift.**
  Run: `npm run spec:check; echo $?`
  Expected: exit `0`.
- [ ] **Step 11: Add `.github/workflows/spec-drift.yml`.**
  - Triggers: `schedule: cron "0 7 * * 1"` and `workflow_dispatch`.
  - Steps: Node 22, `npm ci`, then `npm run spec:check | tee -a "$GITHUB_STEP_SUMMARY"`.
  - Use `set -o pipefail` so drift fails the job.
- [ ] **Step 12: Docs.** Add a README section "Refreshing the API spec" covering `spec:sync`, `spec:check`, the overlay file and the drift workflow, plus the spec-sync Mermaid flow from spec §5.
- [ ] **Step 13: Commit** — `feat: sync BIMP spec from live docs with private overlay and drift check`

---

### Task 3: Client — error bodies, read-only retry, telemetry redaction

**Files:**
- Create: `src/errors.ts`
- Modify: `src/client.ts`, `src/request-log.ts`
- Test: `tests/unit/client-errors.test.ts`, `tests/unit/request-log.test.ts`

**Interfaces:**
- Produces:
  - `export class BimpApiError extends Error { readonly status: number; readonly method: string; readonly path: string; readonly errors: string[]; readonly warnings: string[] }`
    - Message: `BIMP <status> <METHOD> <path>: <errors joined by "; ">`.
    - With no parseable errors, the message ends with the first 300 chars of the raw body.
  - `export function toBimpApiError(status: number, method: string, path: string, body: string): BimpApiError`
  - `BimpClient.request(method, path, params?, options?: { timeout?: number; retry?: boolean }): Promise<unknown>`
  - `BimpClientConfig` (both variants) gains `retryBaseMs?: number` (default 500).
  - `export function redactParams(value: unknown): unknown` in `request-log.ts`.

- [ ] **Step 1: Write failing tests** (direct-auth client, login + selectCompany mocked first; `retryBaseMs: 0`)
  - `400 surfaces BIMP validation messages`
    - Mock body: `{"success":false,"errors":[{"message":"body must have required property 'period'"}],"warnings":[]}`.
    - Rejects with a `BimpApiError` where `.status === 400` and the message contains `"body must have required property 'period'"`.
  - `non-JSON error body is included, truncated`: 502 with an HTML body of 1 000 chars → the message contains the first 300 chars and its length is under 450.
  - `retry: true retries 503 then succeeds`: 503 then 200 → resolves, with 2 non-auth fetch calls.
  - `retry: true gives up after 3 attempts`: 503 ×3 → rejects with a `BimpApiError`, after exactly 3 non-auth calls.
  - `retry: true retries network errors`: fetch rejects with `TypeError("fetch failed")`, then 200 → resolves.
  - `writes are never retried (Review Focus 2)`: no `retry` option, fetch rejects with `AbortError` → rejects after exactly 1 non-auth call.
  - `Retry-After is capped at 10s`
    - Fake timers, `retryBaseMs: 500`; 429 with header `Retry-After: 30`, then 200.
    - After advancing 9 999 ms only 1 call has happened; after 10 000 ms, 2.
  - `redactParams hides nested secrets (Review Focus 5)`
    - Input `{url:"u", secret:"s", extraHeaders:{X:"y"}, items:[{password:"p", name:"n"}], accessToken:"t"}`.
    - Expect `{url:"u", secret:"***", extraHeaders:"***", items:[{password:"***", name:"n"}], accessToken:"***"}`.
  - `logRequest writes redacted params`: `BIMP_MCP_LOG_FILE` set to a tmp file, request a body with `secret:"s"` → the log line does not contain `"s"` as a value and does contain `"***"`.
- [ ] **Step 2: Confirm they fail.**
  Run: `npx vitest run --project unit tests/unit/client-errors.test.ts tests/unit/request-log.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement.**
  - On non-OK responses, read the body as text. If the mock lacks `text()`, fall back to `JSON.stringify(await resp.json())`.
  - The retry loop wraps `executeRequest` and stays outside the existing 401/498 token-refresh path.
  - Retry `Retry-After` uses seconds × 1000, capped at 10 000.
  - `entryFor` logs `JSON.stringify(redactParams(params)).slice(0, 300)`.
- [ ] **Step 4: Run all unit tests.**
  Run: `npm test`
  Expected: PASS, including the existing `client.test.ts`.
- [ ] **Step 5: Commit** — `feat: surface BIMP error messages, retry idempotent reads, redact telemetry`

---

### Task 4: Tool routing — read/write split, read-only mode, annotations, compact output

**Files:**
- Create: `src/list-shape.ts`, `src/server-tools.ts`
- Modify:
  - `src/index.ts`: wiring only. Delete the dead `server.registerTool` auth registrations and declare `capabilities: { tools: {}, logging: {} }`.
  - `src/utilities.ts`, `src/nomenclatures-extended.ts`, `src/sales-aggregate-tool.ts`: add `access`.
  - `README.md`
- Test: `tests/unit/server-tools.test.ts`

**Interfaces:**
- Consumes:
  - `ToolDefinition.metadata.access` / `listShape` (Task 1)
  - `BimpApiError` (Task 3)
  - `project()` (existing, `utilities.ts`)
- Produces:
  - `UtilityTool` gains `access: Access` (required).
    - read: `bimp_fetch_all`, `bimp_batch_read`, `bimp_nomenclature_findByArticle`, `bimp_sales_aggregate`, `bimp_nomenclatures_read`, `bimp_nomenclatures_readList`
    - write: `bimp_bulk_update`, `bimp_priceList_syncPrices`, `bimp_nomenclatures_upsert`
  - `export function getListItems(result: unknown): { items: unknown[]; replace(items: unknown[]): unknown } | null` in `list-shape.ts`. It finds the list at `items`, `data`, `data.rows`, or `data.items`; `replace` returns a shallow copy with that array swapped.
  - `export interface ServerContext { client: BimpClient; tools: ToolDefinition[]; toolMap: Map<string, ToolDefinition>; utilities: UtilityTool[]; readOnly: boolean; writeSplit: boolean }`
  - `export function parseFlags(env: NodeJS.ProcessEnv): { readOnly: boolean; writeSplit: boolean }`
    - `readOnly` is true for `"true"` or `"1"`.
    - `writeSplit` is false only for `"false"` or `"0"`; default true.
  - `export function buildToolList(ctx: ServerContext): Tool[]` (`Tool` from `@modelcontextprotocol/sdk/types.js`, including `annotations`)
  - `export async function handleToolCall(ctx: ServerContext, name: string, args: Record<string, unknown>): Promise<CallToolResult>`
  - `export function formatResult(result: unknown, maxSize?: number): string` — compact JSON. On overflow it truncates the located list and adds `_truncated: { total, returned, message }`.
  - `export function suggestToolNames(query: string, names: string[], max?: number): string[]`
  - `export function buildCatalog(tools: ToolDefinition[], access: Access): string`
  - Annotations:
    - read tools: `{ readOnlyHint: true }`
    - write tools: `{ destructiveHint: true, idempotentHint: false }`
    - `bimp_auth_switchCompany`: `{ readOnlyHint: false, destructiveHint: false }`
  - Error copy (exact):
    - `"<tool_name> is a write operation. Use bimp_api_write."`
    - `"<tool_name> is a read operation. Use bimp_api."`
    - `"Write operations are disabled: server runs with BIMP_MCP_READ_ONLY=true."`
    - `"Unknown tool: <name>. Did you mean: <a>, <b>, …? Use bimp_api_schema with entity to list operations."`

- [ ] **Step 1: Write failing tests** (mock client; small `ToolDefinition` fixtures for `bimp_salesInvoice_readList` (read, `array`), `bimp_salesInvoice_create` (write), `bimp_writeOffOfInventories_readList` (read, `rows`))
  - `tool list has 14 tools with annotations`: full current utility set (before Task 7) → 14 names; `bimp_api` has `readOnlyHint: true`; `bimp_api_write` has `destructiveHint: true`.
  - `read-only mode lists 10 tools`: `readOnly: true` → `bimp_api_write`, `bimp_bulk_update`, `bimp_nomenclatures_upsert`, `bimp_priceList_syncPrices` are absent.
  - `parseFlags`:
    - `{}` → `{readOnly:false, writeSplit:true}`
    - `{BIMP_MCP_WRITE_SPLIT:"false"}` and `"0"` → `writeSplit:false`
    - `{BIMP_MCP_WRITE_SPLIT:"yes"}` → `writeSplit:true`
    - `{BIMP_MCP_READ_ONLY:"1"}` → `readOnly:true`
  - `legacy mode: bimp_api accepts writes`
    - `writeSplit:false` → 13 tools (14 after Task 7), no `bimp_api_write`.
    - `bimp_api` has `destructiveHint: true` and no `readOnlyHint`.
    - `bimp_api {tool_name:"bimp_salesInvoice_create"}` calls `client.request` without `{retry:true}`.
    - The `bimp_api` description catalog includes `salesInvoice: … create`.
  - `legacy mode keeps bimp_api_write callable`: `writeSplit:false`, `bimp_api_write {tool_name:"bimp_salesInvoice_create"}` → request made.
  - `read-only overrides legacy`: `writeSplit:false, readOnly:true`, `bimp_api` with a write op → `isError` with the read-only copy; 10 tools (11 after Task 7).
  - `bimp_api rejects write ops`: `{tool_name:"bimp_salesInvoice_create"}` → `isError`, the exact copy above, and `client.request` is not called.
  - `bimp_api_write rejects read ops` → the exact copy; not called.
  - `read-only mode rejects direct write names (Review Focus 1)`: `handleToolCall(ctx,"bimp_salesInvoice_create",{})` and `handleToolCall(ctx,"bimp_api_write",{tool_name:"bimp_salesInvoice_create"})` → both `isError` with the read-only copy; not called.
  - `bimp_api passes retry for reads, bimp_api_write does not`: `client.request` 4th argument is `{ retry: true }` for reads and not `{ retry: true }` for writes.
  - `BimpApiError becomes isError text`: request rejects with `new BimpApiError(...)` → result text equals the error message.
  - `unknown tool suggests close names`: `"bimp_salesInvoices_readList"` → the text contains `bimp_salesInvoice_readList`, and the list has ≤10 names.
  - `bimp_api applies fields/light to rows-shaped lists`: the response `{success:true,data:{rows:[{uuid:"1",name:"a",warehouse:{uuid:"w",name:"W",x:1},extra:2}],total:1}}` with `fields:["uuid","warehouse"], light:true` → `data.rows[0]` deep-equals `{uuid:"1",warehouse:{uuid:"w",name:"W"}}`.
  - `read-only utilities reject write ops (Review Focus 4)`: `bimp_batch_read {tool:"bimp_salesInvoice_cancel", uuids:["a"]}` and `bimp_fetch_all {tool:"bimp_salesInvoice_create"}` → `isError` containing `"is not a read operation"`; `client.request` not called.
  - `bulk_update accepts only update/upsert ops`: `bimp_bulk_update` with `bimp_salesInvoice_cancel` → `isError` containing `"accepts only update/upsert operations"`; with `bimp_salesInvoice_update` → proceeds.
  - `formatResult is compact`: the output contains no `"\n"`.
  - `formatResult truncates data.rows`: 2 000 rows of ~100 chars with `maxSize: 20_000` → valid JSON ≤ 20 000 chars, `_truncated.total === 2000`.
- [ ] **Step 2: Confirm they fail.**
  Run: `npx vitest run --project unit tests/unit/server-tools.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Move routing, truncation and catalog building from `index.ts` into `server-tools.ts`.
  - `bimp_api` inputSchema adds `fields` (string[]) and `light` (boolean).
  - The `bimp_api` / `bimp_api_write` descriptions use `buildCatalog` for their access level and end with `"Use bimp_api_schema to see an operation's parameters."`.
  - `bimp_api_schema` is listed here with a placeholder handler that returns `isError: "not implemented"`. Task 5 replaces it.
  - Access guards live in `utilities.ts`:
    - `fetch_all` and `batch_read` check `toolDef.metadata.access === "read"`.
    - `bulk_update` checks `access === "write"`, and that the last action segment starts with `update` or equals `upsert`.
  - The server version is read from `package.json` at runtime via `readFileSync(resolve(__dirname, "..", "package.json"))`.
  - `index.ts` builds the context with `parseFlags(process.env)`.
- [ ] **Step 4: Run all unit tests.**
  Run: `npm test && npm run build`
  Expected: PASS, and the build exits 0.
- [ ] **Step 5: Docs.**
  - README: tools table split into Read / Write.
  - Read-only mode (`BIMP_MCP_READ_ONLY`), with the Claude Code allowlist hint: allow `mcp__bimp__bimp_api` and the other read tools; keep writes on prompt.
  - The `BIMP_MCP_WRITE_SPLIT` toggle: what changes, and that switching it off brings v0.6 behaviour back. Note that the allowlist hint is unsafe in legacy mode, because `bimp_api` can write there.
  - "Migrating from 0.6": writes moved to `bimp_api_write`.
  - The request-flow Mermaid diagram from spec §5.
- [ ] **Step 6: Commit** — `feat!: split bimp_api into read and write tools with annotations and read-only mode`

---

### Task 5: `bimp_api_schema` — on-demand parameter discovery

**Files:**
- Create: `src/schema-describe.ts`
- Modify: `src/server-tools.ts` (replace the placeholder handler)
- Test: `tests/unit/schema-describe.test.ts`

**Interfaces:**
- Consumes: `ToolDefinition` with `responseSchema` and `metadata.summary` (Task 1); `suggestToolNames` (Task 4).
- Produces:
  - `export interface ParamDoc { name: string; type: string; required: boolean; enum?: Array<string | number>; description?: string; children?: ParamDoc[] }`
  - `export interface OperationDescription { tool: string; method: string; path: string; access: Access; summary: string; pagination: ToolMetadata["paginationType"]; listShape: ListShape; params: ParamDoc[]; response: string[] }`
  - `export function describeOperation(tool: ToolDefinition): OperationDescription`
    - `description` ≤120 chars.
    - `children` stop at depth 3.
    - Array item properties are described as children of the array param, whose `type` is `"array<object>"`.
    - `response` = dotted `data` field names to depth 2.
  - `export function describeEntity(entity: string, tools: ToolDefinition[]): Array<{ tool: string; access: Access; summary: string }>`
  - `bimp_api_schema` input: `{ tool_name?: string; entity?: string }`.
    - With neither → `isError: "Provide tool_name or entity."`.
    - An unknown name → the Task 4 unknown-tool copy.

- [ ] **Step 1: Write failing tests**
  - `describes allOf params with required flags`: the `readTurnovers` fixture → `params.find(p=>p.name==="dateFrom")` is `{type:"string", required:true}`, and the `pagination` children include `offset`/`count`.
  - `descriptions are stripped and capped`: no description contains `"<a"`; every description length ≤120.
  - `nesting stops at depth 3`: a 5-level fixture → the deepest `children` depth is 3.
  - `response lists data fields`: turnovers response fixture → `response` includes `"warehouse.name"` and `"quantity.sale"`.
  - `entity listing`: `describeEntity("inventory", realTools)` includes `{tool:"bimp_inventory_readTurnovers", access:"read"}`.
  - `real spec size budget`: `JSON.stringify(describeOperation(<bimp_salesInvoice_create from real spec>)).length < 8000`.
  - `tool handler`: `handleToolCall(ctx,"bimp_api_schema",{})` → `isError` with `"Provide tool_name or entity."`.
- [ ] **Step 2: Confirm they fail.**
  Run: `npx vitest run --project unit tests/unit/schema-describe.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement both functions and the handler** (`formatResult` output).
- [ ] **Step 4: Run all unit tests.**
  Run: `npm test`
  Expected: PASS.
- [ ] **Step 5: Docs.** Add a README "Discovering parameters" paragraph with one example call and output excerpt.
- [ ] **Step 6: Commit** — `feat: add bimp_api_schema for on-demand parameter discovery`

---

### Task 6: `bimp_fetch_all` — every list shape, fixed cursor, concurrent pages

**Files:**
- Modify: `src/utilities.ts`
- Test: `tests/unit/utilities.test.ts`, `tests/unit/fetch-all-shapes.test.ts`

**Interfaces:**
- Consumes: `metadata.listShape` (Task 1), `getListItems` (Task 4), `request(..., { retry: true })` (Task 3).
- Produces:
  - `export async function fetchOffsetPages(client: BimpClient, toolDef: ToolDefinition, body: Record<string, unknown>, opts: { pageConcurrency: number; limit?: number }): Promise<Array<Record<string, unknown>>>` returns items in offset order, at most `limit`.
  - `bimp_fetch_all` input gains `pageConcurrency` (integer 1–8, default 4).

- [ ] **Step 1: Write failing tests** (`fetch-all-shapes.test.ts`)
  - `rows shape uses total`
    - `{data:{rows:[100 items],total:150}}`, then `{data:{rows:[50 items],total:150}}`.
    - Expect 150 items and exactly 2 calls.
  - `cursor uses lastId/limit and next_cursor`
    - Call 1 params contain `limit:100` and no `lastId`.
    - Response 1: `{data:{items:[100],next_cursor:"c1"}}`; call 2 params `lastId:"c1"`.
    - Response 2: `{data:{items:[3],next_cursor:null}}` → 103 items.
  - `cursor with byBatches passes lastBatchId`: `filters:{orgId,warehouseId,byBatches:true}`, response 1 `next_cursor_batch_id:"b1"` → call 2 params include `lastBatchId:"b1"`.
  - `out-of-order pages keep offset order (Review Focus 3)`
    - `pageConcurrency:4`, `limit:150`.
    - Page responses resolve with delays page2 < page1 < page3; each page has 100 items tagged with their offset index.
    - Expect exactly 150 items, indices `0..149` strictly increasing, no duplicates.
  - `stops at first short page in a window`: `pageConcurrency:4`, page 1 full and page 2 of 10 items → 110 items; items from pages 3–4 are discarded even if they return data.
  - `required body fields flow through filters`: `filters:{period:["a","b"],documentTypes:["salesInvoice"]}` on a `readMovements` fixture → every call body has `period` and `pagination`.
- [ ] **Step 2: Confirm they fail.**
  Run: `npx vitest run --project unit tests/unit/fetch-all-shapes.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The offset branch delegates to `fetchOffsetPages`. Windows of `pageConcurrency` consecutive pages; for the `rows` shape use `total` to compute the remaining pages.
  - Rewrite the cursor branch per spec §5.6.
  - Use `{ retry: true }` on every list and enrich request.
  - Existing tests that assert sequential call counts pass `pageConcurrency: 1`.
  - Update the tool description: `filters` carries required non-pagination body fields; `readMovements` example.
- [ ] **Step 4: Run all unit tests.**
  Run: `npm test`
  Expected: PASS.
- [ ] **Step 5: Commit** — `fix: paginate rows/items list shapes and BIMP cursor params; add concurrent pages`

---

### Task 7: `bimp_inventory_turnovers` — server-side stock aggregation

**Files:**
- Create: `src/inventory-turnovers.ts`, `src/inventory-turnovers-tool.ts`
- Modify: `src/index.ts` / `src/server-tools.ts` (register it as a read utility), `README.md`
- Test: `tests/unit/inventory-turnovers.test.ts`

**Interfaces:**
- Consumes: `fetchOffsetPages` (Task 6).
- Produces:
  - `export interface Qty { opening: number; receipt: number; sale: number; writeOff: number; transfer: number; closing: number }`
  - `export interface TurnoverRow { warehouse: { uuid: string; name: string }; nomenclature: { uuid: string; name: string }; quantity: Qty; cost: Qty }`
  - `export type GroupBy = "nomenclature" | "warehouse" | "nomenclature_warehouse"`
  - `export interface AggregatedRow { uuid: string; name: string; warehouse?: { uuid: string; name: string }; qty: Qty; costMinor: Qty; sellThrough: number | null; daysOfCover: number | null }`
  - `export function toMinor(amount: number): number` (`Math.round(amount * 100)`; `-0.03 → -3`)
  - `export function deriveStockMetrics(qty: Qty, days: number): { sellThrough: number | null; daysOfCover: number | null }`
  - `export function aggregateTurnovers(rows: TurnoverRow[], opts: { groupBy: GroupBy; nonZero: boolean; sortBy: keyof Qty; limit: number; days: number }): { rows: AggregatedRow[]; totals: { qty: Qty; costMinor: Qty } }`
    - Totals cover all groups, before `limit`.
    - Cost is summed as `toMinor` of each row.
  - `export function createInventoryTurnoversTool(client: BimpClient, toolMap: Map<string, ToolDefinition>): UtilityTool` (`access: "read"`)
    - Input: `dateFrom`, `dateTo` (`YYYY-MM-DD`), `warehouseUuids?`, `nomenclatureUuids?`, `groupBy?` (default `nomenclature`), `nonZero?` (default true), `sortBy?` (default `sale`), `limit?` (default 200), `pageConcurrency?`.
    - Output: `{ period: [dateFrom, dateTo], groupBy, rows, totals, meta: { sourceRows, pages, returned, costNote } }`.
    - `costNote` = `"cost is BIMP's accounting cost in company currency (minor units); it can be a placeholder where prime cost is not maintained"`.

- [ ] **Step 1: Write failing tests**
  - `sums one nomenclature across two warehouses`: two rows with the same nomenclature, sale 31 and 9 → one row with `qty.sale === 40`.
  - `cost sums in minor units`
    - Costs 0.1 and 0.2 → `costMinor.sale === 30`.
    - Cost −0.03 → −3.
  - `nonZero drops all-zero rows`: true removes the all-zero row; false keeps it.
  - `sortBy and limit`: `sortBy:"closing", limit:1` → the row with the highest closing; `totals` still include every row.
  - `nomenclature_warehouse keeps warehouse`: rows carry `warehouse.uuid`.
  - `deriveStockMetrics defaults (spec §5.7)`
    - `{opening:35, receipt:33, sale:31, closing:37}`, days 30 → `sellThrough === 0.4559` (4 decimals) and `daysOfCover === 35.8` (1 decimal).
    - `opening+receipt === 0` → `sellThrough === null`.
    - `sale === 0` → `daysOfCover === null`.
  - `tool validates dates`
    - `dateFrom:"2026-11-01T00:00:00Z"` → throws `/YYYY-MM-DD/`.
    - `dateFrom > dateTo` → throws `/dateFrom must be on or before dateTo/`.
  - `tool calls readTurnovers with filters`: the request path is `/org2/inventory/api-readTurnovers`, and the body has `dateFrom`, `dateTo`, `warehouseUuids` and `pagination`. `days` is computed inclusively: Nov 1–30 → 30.
- [ ] **Step 2: Confirm they fail.**
  Run: `npx vitest run --project unit tests/unit/inventory-turnovers.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement** `toMinor`, `aggregateTurnovers`, and the tool.
  - Source rows are warehouse × nomenclature for the whole period.
  - `cost.*` are row totals, not unit cost (spec §5.7): sum them; never multiply by qty.
- [ ] **Step 4 (human input): `deriveStockMetrics`.**
  - This is the one business-rule function in the plan; the tests in Step 1 pin the spec defaults.
  - Stop and ask the user whether they want to write or adjust the 5–10 line body (e.g. sell-through including transfers, cover from average daily sale).
  - If they change the formulas, update the Step 1 expectations to match, and record the rule in the README.
- [ ] **Step 5: Run all unit tests.**
  Run: `npm test`
  Expected: PASS. Update the Task 4 count tests to the final numbers: 15 tools with the split on, 14 in legacy, 11 in read-only.
- [ ] **Step 6: Docs.** Add a README "Analytics: stock turnovers" section: when to use it versus `bimp_sales_aggregate`, the F11/F12 measurements, and the cost caveat.
- [ ] **Step 7: Commit** — `feat: add bimp_inventory_turnovers server-side stock aggregation`

---

### Task 8: Prompts, skills, project docs

**Files:**
- Modify: `src/prompts.ts`, `bimp-mcp-guide/SKILL.md`, `bimp-erp-context/SKILL.md`, `CLAUDE.md`, `README.md`
- Test: `tests/unit/prompts.test.ts` (create)

- [ ] **Step 1: Write failing tests**
  - `erp context covers new entities and tools`: `PROMPT_TEXTS.bimp_erp_context.text` contains each of `refundSupplier`, `paymentToSupplier`, `inventoryPosting`, `counterpartyNomenclature`, `party`, `financing-balance`, `production-task`, `webhook`, `saveExternalId`, `bimp_api_write`, `bimp_api_schema`.
  - `data analysis prompt routes stock questions`: `bimp_data_analysis.text` contains `bimp_inventory_turnovers` and `readMovements`.
  - `workflow prompts mention cancel`: `bimp_sales_workflow.text` and `bimp_procurement_workflow.text` contain `api-cancel`.
- [ ] **Step 2: Confirm they fail.**
  Run: `npx vitest run --project unit tests/unit/prompts.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Update the prompt texts** per spec §5.8.
- [ ] **Step 4: Update the docs.**
  - Skills and CLAUDE.md: tool names, read/write split, schema discovery, overlay/sync, new modules, and correct counts.
  - README: final pass for the tool table, the features list (no "~135 tools"), and `bimp_priceList_syncPrices` documented.
- [ ] **Step 5: Verify the docs.**
  Run: `npm test && grep -rnE "~1[34][0-9] (auto-generated )?tools|135 tools|3 utility tools" README.md CLAUDE.md bimp-mcp-guide bimp-erp-context src; echo "grep exit $?"`
  Expected: tests pass; `grep exit 1` (no stale counts).
- [ ] **Step 6: Commit** — `docs: cover refreshed API, read/write split and stock analytics in prompts and guides`

---

### Task 9: Hygiene, live read-only tests, release prep, end-to-end verification

**Files:**
- Modify:
  - `package.json`: `@modelcontextprotocol/sdk` `^1.32.2`, `engines.node` `>=20`, `version` `0.7.0`, script `test:live`
  - `package-lock.json`
  - `.github/workflows/ci.yml`: matrix `[20, 22, 24]`
  - `vitest.config.ts`: add project `live`, with `include: ["tests/live/**/*.test.ts"]`, `testTimeout: 120_000`, `setupFiles: ["tests/setup-env.ts"]`
- Create: `tests/live/readonly.test.ts`, `scripts/smoke-readonly.ts`

- [ ] **Step 1: Bump the SDK.**
  Run: `npm install @modelcontextprotocol/sdk@^1.32.2 && npm test && npm run build`
  Expected: PASS, and the build exits 0. On a type error from the SDK change, fix the call site; do not pin back.
- [ ] **Step 2: Bump `engines`, the CI matrix, and the version to `0.7.0`.**
- [ ] **Step 3: Write `scripts/smoke-readonly.ts`.**
  - Uses `Client` + `StdioClientTransport` from the SDK and spawns `node dist/index.js` with the env from `.env` plus `BIMP_MCP_READ_ONLY=true`.
  - It asserts:
    - (a) `listTools` returns 11 tools, without `bimp_api_write`.
    - (b) `bimp_api_schema {tool_name:"bimp_inventory_readTurnovers"}` lists the `dateFrom` param.
    - (c) `bimp_inventory_turnovers` for the previous full calendar month with `limit:5` returns ≤5 rows and `meta.sourceRows > 0`.
    - (d) `bimp_api {tool_name:"bimp_salesInvoice_create"}` returns `isError`.
    - (e) `bimp_api {tool_name:"bimp_inventory_readMovements", params:{pagination:{offset:0,count:1}}}` returns `isError` text containing `"period"` (the BIMP message surfaced).
  - It prints `SMOKE OK` or exits 1.
  - Add the npm script `"smoke:readonly": "npm run build && tsx --env-file=.env scripts/smoke-readonly.ts"`.
- [ ] **Step 3a: Write the live read-only suite** (`tests/live/readonly.test.ts`).
  - Guard: `describe.skipIf(process.env.BIMP_AUTH_PROVIDER !== "service" || !process.env.BIMP_AUTH_KEY)`.
  - Builds `BimpClient` in service mode from env, and a `ServerContext` with **`readOnly: true` hard-coded**. Never reads `BIMP_MCP_READ_ONLY` from env.
  - Every test calls `handleToolCall`. Tests:
    - `bimp_api reads with projection`: `bimp_salesInvoice_readList` with `params:{pagination:{offset:0,count:3}}, fields:["uuid","date"]` → ≤3 items, each with only `uuid` and `date`.
    - `BIMP validation error is surfaced`: `bimp_inventory_readMovements` with `params:{pagination:{offset:0,count:1}}` → `isError` text containing `"period"`.
    - `write is refused before any request`: spy `client.request`; `bimp_api_write {tool_name:"bimp_salesInvoice_create"}` → `isError`; spy not called.
    - `schema discovery`: `bimp_api_schema {tool_name:"bimp_inventory_readTurnovers"}` → `params` include `dateFrom` (required).
    - `rows-shaped list paginates`: `bimp_fetch_all {tool:"bimp_writeOffOfInventories_readList", limit:5}` → ≤5 items, not an error.
    - `concurrent pages equal sequential pages`
      - Previous full calendar month as `period` (ISO, end exclusive), `documentTypes:["salesInvoice"]`, `limit:250`.
      - `bimp_fetch_all {tool:"bimp_inventory_readMovements", filters:{period, documentTypes}}` with `pageConcurrency:4`, then with `1`.
      - Same length, and the same sequence of `document.uuid + nomenclature.uuid + quantity`.
    - `cursor pagination`
      - Take `orgId` from `bimp_organization_readList` and `warehouseId` from `bimp_warehouse_readList`.
      - `bimp_fetch_all {tool:"bimp_inventory_readList_cursor", filters:{orgId, warehouseId}, limit:150}` → not an error, ≤150 items, no duplicate item ids.
    - `stock turnovers`: `bimp_inventory_turnovers` for the previous full month with `limit:5` → ≤5 rows, `meta.sourceRows > 0`, every `costMinor` value an integer.
- [ ] **Step 3b: Run it.**
  Run: `npm run test:live`
  Expected: all pass. Paste the run time into the task report.
- [ ] **Step 4: Full verification.**
  Run: `npm test && npm run build && npm run spec:check && npm run test:live && npm run smoke:readonly`
  Expected: all unit tests pass; spec check exits 0; live suite passes; `SMOKE OK`.
- [ ] **Step 5: Commit** — `chore: bump MCP SDK, Node 20+, v0.7.0, live read-only tests and smoke`
- [ ] **Step 6:** Hand off via superpowers:finishing-a-development-branch. Rollout to `bimp-mcp.worktrees/runtime`, tagging and publishing each wait for an explicit user ask.
