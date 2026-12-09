# Telemetry v2 (v0.7.2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tool-level, request-level and session telemetry in JSONL, switchable per machine via `bimp.env`, plus a report that merges files from several machines.

**Architecture:** New `src/telemetry.ts` (sink resolution, value masking, fingerprint, error classification, `Telemetry` with `AsyncLocalStorage` call context). `index.ts` wraps every tool call; `BimpClient.request` and `formatResult` report into the current call. New `src/telemetry-report.ts` (pure) + `src/telemetry-report-cli.ts`.

**Tech Stack:** TypeScript, Node 20+, vitest, `node:async_hooks`, `node:crypto`.

**Spec:** `docs/superpowers/specs/2026-12-09-telemetry-v2-design.md`

**Execution:** native (inline TDD), then one Codex review of the whole branch, then release v0.7.2 — as the user asked.

## Global Constraints

- Never log string values from tool arguments or BIMP params, except keys `tool_name, tool, entity, mode, groupBy, fields, dateFrom, dateTo, period, currency`. Strings → `"<str>"` / `"<uuid>"`; arrays longer than 3 → `{ "$len": N, "$of": <shape of first> }`.
- Telemetry errors never reach the tool call; disabled telemetry adds no file I/O.
- Opt-in only: `BIMP_MCP_TELEMETRY` (on/1/true/yes, case-insensitive) or `BIMP_MCP_LOG_FILE`.
- Daily file: `<dir>/<host>-<YYYY-MM-DD>.jsonl` (UTC date); dir = `BIMP_MCP_TELEMETRY_DIR` → `$XDG_STATE_HOME/bimp-mcp/telemetry` → `~/.local/state/bimp-mcp/telemetry`. `BIMP_MCP_LOG_FILE` wins when both are set.
- Every event has `v: 2`, `ev` (`session` | `tool` | `request`), `ts` (ISO), `session` (uuid).
- Salt: `~/.local/state/bimp-mcp/telemetry-salt` (`$XDG_STATE_HOME` respected), 32 random bytes hex, mode 600; fingerprint = first 16 hex of HMAC-SHA256(salt, canonical JSON with sorted keys).
- Error kinds: `unknown_tool, write_route, read_only, bimp_4xx, bimp_5xx, auth, transport, other`.

## Review Focus

1. Telemetry directory unwritable or disk full → tool call still returns its normal result (Task 2 test `write failure never breaks the call`).
2. Two tool calls running concurrently → each request is attributed to its own call (Task 2 test `concurrent calls keep their own counters`).
3. Huge arguments (5,000 uuids) → shape stays tiny (`$len`), fingerprint still stable (Task 2 test `long arrays collapse`).
4. Garbage or half-written lines, foreign files in the directory → report skips them (Task 4 test `skips malformed lines and non-jsonl files`).
5. Session spanning midnight / several machines → report joins tool events to sessions by id across files (Task 4 test `joins sessions across files`).

---

### Task 1: `bimp.env` options apply to every client

**Files:** Modify `src/auth-config.ts` (`envFileFallback`); Test `tests/unit/auth-config.test.ts`.

- [ ] Test `loads only BIMP_MCP_* options from the default file when the client passed auth`: env `{ BIMP_EMAIL: "a@b.c", BIMP_PASSWORD: "p" }`, file has auth vars + `BIMP_MCP_TELEMETRY=on` → `values` equals `{ BIMP_MCP_TELEMETRY: "on" }`, `loadedFrom` is the default path. Replace the old "skips the default file" test. `BIMP_MCP_ENV_FILE` inside a file is never applied.
- [ ] Run → FAIL; implement; run → PASS; commit `feat: bimp.env BIMP_MCP_* options apply to every client`.

### Task 2: telemetry core

**Files:** Create `src/telemetry.ts`, `tests/unit/telemetry.test.ts`.

**Produces:**
- `type TelemetrySink = { kind: "file"; path: string } | { kind: "daily"; dir: string }`
- `resolveTelemetrySink(env: Record<string, string | undefined>, home: string): TelemetrySink | null`
- `shapeOf(value: unknown, key?: string): unknown`
- `fingerprint(value: unknown, salt: string): string`
- `type ErrorKind = "unknown_tool" | "write_route" | "read_only" | "bimp_4xx" | "bimp_5xx" | "auth" | "transport" | "other"`; `classifyToolError(text: string): ErrorKind`
- `interface RequestRecord { method: string; path: string; params: Record<string, unknown>; status: number; latencyMs: number; authMs: number; bytes: number; attempts: number; refreshed: boolean; error?: "transport" }`
- `interface SessionInfo { server: string; client: { name: string; version: string } | null; auth: "direct" | "service"; writeSplit: boolean; readOnly: boolean; tools: number }`
- `class Telemetry { constructor(o: { sink: TelemetrySink; salt: string; host?: string; session?: string; now?: () => Date; write?: (path: string, line: string) => void }); readonly session: string; started(info: SessionInfo): void; runTool<T extends { content: Array<{ type: string; text?: string }>; isError?: boolean }>(tool: string, args: Record<string, unknown>, fn: () => Promise<T>): Promise<T>; request(r: RequestRecord): void }`
- Module state: `setTelemetry(t: Telemetry | null): void`, `getTelemetry(): Telemetry | null`, `recordRequest(r: RequestRecord): void`, `noteResult(n: { truncated?: { total: number; returned: number } | "raw"; items?: number }): void` (no-ops without an active call), `initTelemetry(env, home): Telemetry | null` (resolves sink, creates dir 700 / salt 600, sets active; returns null when off or on any fs error).

**Tool event fields:** `tool, op` (`args.tool_name ?? args.tool` when a string), `args` (shape), `fp`, `durationMs, ok, error?` (kind), `outChars, truncated?, items?, requests, retries, refreshes, bimpMs, authMs, bimpBytes`, `call` (uuid). **Request event:** `call` (or null), `method, path, params` (shape), `status, latencyMs, authMs, bytes, attempts, refreshed, error?`. **Session event:** `SessionInfo` + `node, platform, host`.

- [ ] Tests: sink resolution (off by default; on/TRUE/1; dir precedence; LOG_FILE wins); `shapeOf` (strings, uuid, allowlist, numbers, nested, `long arrays collapse` with 5,000 uuids → `{ $len: 5000, $of: "<uuid>" }`); fingerprint (same input & key order → same; different salt → different; 16 hex); `classifyToolError` against real copies: `Unknown tool: x.`, `READ_ONLY_COPY`, `bimp_salesInvoice_create is a write operation. Use bimp_api_write.`, `new BimpApiError(422,…).message`, `BIMP 503 …`, `DIRECT_AUTH_MISSING`, `BIMP auth service error: 403 …`, `BIMP login failed…`, `fetch failed` → transport, else other; `runTool` writes one tool event with counters from two `recordRequest` calls and a `noteResult`; `concurrent calls keep their own counters`; `write failure never breaks the call`; daily path `<host>-2026-12-09.jsonl`; `started()` writes the session event.
- [ ] Run → FAIL; implement; run → PASS; commit `feat: telemetry v2 core`.

### Task 3: wire it in

**Files:** Modify `src/client.ts` (`request`, `sendWithTokenRefresh`, remove `entryFor`/`logRequest` use), `src/server-tools.ts` (`formatResult` → `noteResult`), `src/index.ts` (init, `oninitialized` → `started`, wrap `handleToolCall` in `runTool` when active), `src/request-log.ts` (drop `logRequest`/`redactParams`; `summarize` keeps reading `path/latencyMs/bytes/status` from v1 and v2 request lines). Tests: `tests/unit/client-errors.test.ts`, `tests/unit/request-log.test.ts`, new cases in `tests/unit/telemetry.test.ts`.

**Consumes:** Task 2 API.

- [ ] Tests: client under `runTool` with mocked fetch → request event with `attempts: 2` after a 503 retry (`retry: true`), `refreshed: true` after a 401, `authMs >= 0`, secret/string params shaped (`"<str>"`), transport failure logged with `status: 0, error: "transport"`; `formatResult` oversized list → tool event `truncated: { total, returned }`; `summarize` accepts v2 request lines and ignores tool/session lines.
- [ ] Run → FAIL; implement; run → PASS; `npm test`, `npx tsc --noEmit`; commit `feat: emit tool, request and session telemetry`.

### Task 4: report

**Files:** Create `src/telemetry-report.ts`, `src/telemetry-report-cli.ts` (shebang, `#!/usr/bin/env node`), `tests/unit/telemetry-report.test.ts`; Modify `package.json` (`bin.bimp-mcp-telemetry`, script `telemetry:report`).

**Produces:** `parseEvents(lines: string[]): TelemetryEvent[]` (v1 lines → request events), `buildReport(events, opts?: { top?: number }): Report`, `renderReport(r: Report): string` (markdown), CLI `bimp-mcp-telemetry [--json] [--top N] [paths…]` (files or directories; directories → `*.jsonl` one level; default = local telemetry dir).

Report sections: overview (period, files, machines, clients name@version, server versions, sessions, tool calls, requests); tools by context cost (tool/op, calls, ≈tokens total = chars/4, ≈tokens p95, p50/p95 ms, truncated %, error %, requests per call); errors by kind (count, top tools); repeated identical calls (same session + tool + op + fp, extra calls); BIMP endpoints (calls, p50/p95 latency, p50 authMs, retries, 429 count, errors, MB); tool chains (consecutive tools within a session); unknown tool names.

- [ ] Tests: `skips malformed lines and non-jsonl files`; `joins sessions across files`; repeated calls counted per session; tokens = round(chars/4); v1 lines counted as endpoints; `renderReport` contains each section heading; CLI on a temp dir prints the markdown (spawn `tsx`).
- [ ] Run → FAIL; implement; run → PASS; commit `feat: telemetry report across machines`.

### Task 5: docs, review, release

- [ ] README "Telemetry" rewritten (enable via `bimp.env`, files, event fields, privacy rule, report command, collecting from several machines, Mermaid flow); CLAUDE.md module lines; `bimp-mcp-guide` untouched unless it mentions telemetry.
- [ ] Full verification: `npm test`, `tsc`, build, `npm run test:live`, `npm run smoke:readonly`, stdio run with `BIMP_MCP_TELEMETRY=on` + report on the produced file.
- [ ] Codex review (`codex/gpt-6.2-sol`, high) of the branch diff; fix confirmed findings with tests; scoped re-check.
- [ ] `release: v0.7.2` (package.json + lock), fast-forward `main`, push, annotated tag, watch CI, verify the Release asset.
