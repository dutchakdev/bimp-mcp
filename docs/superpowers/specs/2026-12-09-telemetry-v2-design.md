# bimp-mcp telemetry v2 (v0.7.2) — Design

Status: approved by the user in chat on 2026-12-09 ("так" to the proposal below). Release as v0.7.2.

## Intent

Collect telemetry from every machine that runs bimp-mcp (m1, m4, Omarchy; Claude Code, Codex, Hermes, …) and use it later to find optimizations. The user did not name one target, so the data must answer the questions that usually pay off most:

- how much context each tool costs the agent (response size, truncation);
- which calls repeat with identical arguments (cache candidates);
- where agents make mistakes (unknown tool names, writes through the read route, BIMP validation errors);
- how many BIMP requests, retries, 429s and token refreshes one tool call causes, and where latency goes (including the bimp-auth token fetch in service mode);
- which tools are chained together often (candidates for a combined tool).

## Today (v0.7.1)

`src/request-log.ts` appends one JSONL line per final BIMP HTTP attempt when `BIMP_MCP_LOG_FILE` is set: `ts, method, path, params` (secret keys redacted, truncated to 300 chars), `status, latencyMs, bytes`. No tool-level events, no link between a tool call and its requests, no retries/refreshes/transport errors, no session context. `summarize()` groups by path.

## Goals

1. **Tool event** per MCP tool call: tool, target operation (`tool_name` / `tool` argument), argument shape, salted fingerprint of the arguments, duration, ok / error kind, output characters, truncation, list items returned, and the BIMP requests / retries / refreshes / latency / bytes the call caused.
2. **Request event** per BIMP request, linked to the tool call: method, path, parameter shape, final status (0 for transport failure), total latency, time spent getting the token (`authMs`), attempts, whether the token was refreshed, bytes.
3. **Session event** per server process: bimp-mcp version, Node, platform, host, MCP client name and version (from `initialize`), auth mode, write-split / read-only flags, tool count.
4. **One switch per machine:** `BIMP_MCP_TELEMETRY=on` in `~/.config/bimp-mcp/bimp.env` turns it on for every client, including clients that pass their own auth env (today the file is ignored for them). Daily files `~/.local/state/bimp-mcp/telemetry/<host>-<YYYY-MM-DD>.jsonl` (`$XDG_STATE_HOME`, override `BIMP_MCP_TELEMETRY_DIR`). `BIMP_MCP_LOG_FILE=<path>` keeps working and receives all v2 events.
5. **Report** over files and directories from several machines: overview (period, machines, clients, versions), tools by context cost, errors by kind, repeated identical calls, BIMP endpoints (p50/p95, auth time, retries, 429, errors, bytes), tool chains, unknown tool names. Markdown by default, `--json` for machines.

## Non-goals / anti-goals

- No network shipping. Files stay on the machine; the JSONL format is ready for OpenObserve/Loki later.
- **Never log string values** from arguments or BIMP parameters (business data: names, phones, SKUs) — except a small allowlist of keys whose values are operation names, modes, field names or dates. No response bodies.
- Telemetry must never break or slow down a tool call noticeably: all writes are best-effort, any telemetry error is swallowed. When disabled, the code path is a plain call.
- Not on by default: it is opt-in per machine.

## Decisions (my calls, stated to the user)

- **Shape, not values:** numbers, booleans and null are kept; strings become `"<str>"` or `"<uuid>"`; arrays longer than 3 become `{ "$len": N, "$of": <shape of first> }`. Allowlisted keys keep their string values: `tool_name, tool, entity, mode, groupBy, fields, dateFrom, dateTo, period, currency`.
- **Fingerprint:** HMAC-SHA256 over canonical JSON (sorted keys) of the raw arguments, first 16 hex chars, with a random per-install salt in `~/.local/state/bimp-mcp/telemetry-salt` (mode 600). Equal fingerprints within a machine mean identical calls; values cannot be recovered by guessing.
- **Error kinds** (classified from the tool result text, one function, tested against the real error copy): `unknown_tool`, `write_route`, `read_only`, `bimp_4xx`, `bimp_5xx`, `auth`, `transport`, `other`.
- **Correlation:** `AsyncLocalStorage` carries the call id and counters from the tool wrapper into `BimpClient.request` and `formatResult`.
- **Context cost:** log characters; the report estimates tokens as chars / 4 and says it is an estimate.
- **Files per host and day** so files from several machines can be copied into one directory without collisions.
- **bimp.env change:** `BIMP_MCP_*` keys from the default file apply even when the client passed auth variables; auth variables still load only when the client passed none.
- **Report CLI:** `dist/telemetry-report-cli.js` (also `bin: bimp-mcp-telemetry`, `npm run telemetry:report`); default input is the local telemetry directory.
- v1 request lines (no `ev` field) are still read by the report and by `summarize()`.

## Approaches considered

1. **Tool-level events + correlated request events + report (chosen).** Answers the agent-side questions, which is where the user's optimizations are most likely.
2. Keep request-only logging and add fields (retries, auth time). Cheap, but blind to context cost and agent mistakes — the main levers.
3. Ship events to OpenObserve directly. Needs auth/config per machine and network failure handling; premature before we know which data matters. JSONL now keeps that door open.

## Left to the builder

Exact field names beyond those above, report table layout, how many rows per section (default 15).
