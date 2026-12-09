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
- **Optional local telemetry (off by default)** — `BIMP_MCP_TELEMETRY=on` records tool calls, BIMP requests and sessions as JSONL (shapes, never values); `bimp-mcp-telemetry` turns files from several machines into an optimization report

## Install / update (macOS, Ubuntu)

The simplest way to run a released version: no git checkout, no build step, no sudo. Requires Node.js 20+ and `curl`.

```bash
# install or update to the latest release
curl -fsSL https://raw.githubusercontent.com/dutchakdev/bimp-mcp/main/scripts/update.sh | bash

# pin a specific version (also works for rolling back)
curl -fsSL https://raw.githubusercontent.com/dutchakdev/bimp-mcp/main/scripts/update.sh | bash -s -- v0.7.0
```

The script downloads the `.tgz` asset of the GitHub Release, installs it into `~/.local/share/bimp-mcp/versions/<version>`, checks that the server answers an MCP handshake, and only then moves the `current` link. A failed install never touches the active version; the 3 newest versions are kept.

```mermaid
flowchart LR
  A[GitHub Release .tgz] --> B[versions/X.Y.Z.partial<br/>npm install]
  B --> C{MCP handshake<br/>tools/list}
  C -- ok --> D[versions/X.Y.Z]
  D --> E[current → versions/X.Y.Z]
  C -- fail --> F[exit 1, current unchanged]
```

Register the stable entry point once; later updates only move the link:

```bash
claude mcp add bimp -s user -t stdio \
  -e BIMP_AUTH_PROVIDER=service -e BIMP_AUTH_URL=https://platform.hey.ua/bimp-auth -e BIMP_AUTH_KEY=<key> \
  -- node ~/.local/share/bimp-mcp/current/node_modules/bimp-mcp/dist/index.js
```

After an update, reconnect the server in your client (Claude Code: `/mcp` → `bimp` → Reconnect). Roll back with `ln -sfn versions/<old> ~/.local/share/bimp-mcp/current`.

| Env | Default | Meaning |
|-----|---------|---------|
| `BIMP_MCP_HOME` | `~/.local/share/bimp-mcp` | install root |
| `BIMP_MCP_KEEP` | `3` | installed versions to keep |
| `BIMP_MCP_TARBALL` | — | install a local `.tgz` instead of downloading |

> The `bimp-mcp` package on npmjs.com is stale (0.4.0); use the script or the GitHub Release asset.

## Authentication

Two modes:

- **service** (recommended) — the token comes from the bimp-auth service (e.g. `https://platform.hey.ua/bimp-auth`). The key is issued for one company, so the company is fixed by the key; no BIMP password on the machine.
- **direct** — log in with `BIMP_EMAIL` / `BIMP_PASSWORD` and select `BIMP_COMPANY_CODE`; `bimp_auth_switchCompany` can change it.

| Env | Mode | Meaning |
|-----|------|---------|
| `BIMP_AUTH_PROVIDER` | both | `service` or `direct` (case and surrounding spaces ignored). Unset: `service` if `BIMP_AUTH_KEY` is set and `BIMP_EMAIL` is not, otherwise `direct`. Any other value stops the server with an error. |
| `BIMP_AUTH_URL`, `BIMP_AUTH_KEY` | service | bimp-auth endpoint and consumer key (`token:read` scope) |
| `BIMP_EMAIL`, `BIMP_PASSWORD`, `BIMP_COMPANY_CODE` | direct | BIMP login and company code |
| `BIMP_BASE_URL` | both | default `https://app.bimpsoft.com` |
| `BIMP_MCP_ENV_FILE` | both | settings file to read (see below) |

**Settings file.** Some MCP clients start servers without the `env` block from their config. The server therefore also reads `~/.config/bimp-mcp/bimp.env` (`$XDG_CONFIG_HOME/bimp-mcp/bimp.env`): all of it when the client passed no auth variables, and only its `BIMP_MCP_*` options (telemetry, read-only, write split) when the client did pass auth — so one line in this file switches an option on for every client on the machine. `BIMP_MCP_ENV_FILE` names another file, which is always read in full (`~/` is expanded). Format is `KEY=value` per line (`export` and `# comments` allowed; quote a value that contains ` #`). Variables the client did pass always win; an empty value counts as not passed, so a config template with `BIMP_EMAIL=""` still picks up the file.

```bash
mkdir -p ~/.config/bimp-mcp && chmod 700 ~/.config/bimp-mcp
cat > ~/.config/bimp-mcp/bimp.env <<'EOF'
BIMP_AUTH_PROVIDER=service
BIMP_AUTH_URL=https://platform.hey.ua/bimp-auth
BIMP_AUTH_KEY=<key>
BIMP_BASE_URL=https://app.bimpsoft.com
EOF
chmod 600 ~/.config/bimp-mcp/bimp.env
```

```mermaid
flowchart LR
  A[client env] --> B{auth vars passed<br/>or BIMP_MCP_ENV_FILE?}
  B -- none passed --> C[read ~/.config/bimp-mcp/bimp.env]
  B -- BIMP_MCP_ENV_FILE --> D[read that file]
  B -- passed --> O[read only BIMP_MCP_* options<br/>from bimp.env]
  O --> E
  C --> E[BIMP_AUTH_PROVIDER<br/>or infer from BIMP_AUTH_KEY]
  D --> E
  E -- service --> S[bimp-auth token]
  E -- direct --> L[login + selectCompany]
  E -- other value --> X[exit 1 with error]
```

At startup the server logs where its settings came from and the chosen mode, e.g. `bimp-mcp: loaded 4 setting(s) from /Users/me/.config/bimp-mcp/bimp.env` and `bimp-mcp: auth=service (BIMP_AUTH_PROVIDER)`. If direct mode is chosen without credentials, the server still starts and lists its tools, but every ERP call fails with `Direct auth is not configured: BIMP_EMAIL and BIMP_PASSWORD are empty...` instead of a bare login error.

**Codex in the ChatGPT desktop app.** Its cloud-environment runner starts MCP servers without the `env` block, so the server used to fall back to direct mode and fail with `BIMP login failed`. With the settings file in place (0.7.1+) it needs only the command; on 0.7.0 and older pass the file to Node yourself, before the script path:

```toml
[mcp_servers.bimp]
command = "/path/to/node"
args = [
  "--env-file=/Users/me/.config/bimp-mcp/bimp.env",   # only needed before 0.7.1
  "/Users/me/.local/share/bimp-mcp/current/node_modules/bimp-mcp/dist/index.js",
]
```

That runner reads the MCP config only when it starts: after changing it, quit ChatGPT completely (⌘Q) and reopen it. A new chat thread is not enough.

**Check.** `bimp_auth_listCompanies` shows what the server is connected to:

```json
{
  "mode": "service",
  "company": { "code": "000001220", "name": "HEYLOVE" },
  "organizations": ["ТОВ ХЕЙЛАВ", "ФОП ..."],
  "companies": [
    { "code": "000001220", "name": "HEYLOVE", "active": true },
    { "code": "000001398", "name": "NAILSMADE Shop", "active": false }
  ],
  "note": "..."
}
```

`organizations` are the legal entities inside the company (ТОВ/ФОП), not companies. In service mode the active company comes from bimp-auth (`/v1/status`); if that call fails, `company` is `null` and the list is still returned. `organizations` lists up to 2,000 entities; if reading them fails, it is `[]`. A failure of the company list itself (bad key, login error, `success: false`) is reported as a tool error. 0.7.0 returned `{ mode, activeOrganization, note }` here in service mode, where `activeOrganization` was the legal entity of the latest sales invoice.

## Quick Start (from source)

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
  R & W & F --> C[BimpClient<br/>BimpApiError · read-only retry · opt-in telemetry]
  C --> B[(BIMP API)]
```

### Read tools

Annotated `readOnlyHint: true`, safe to auto-approve.

| Tool | Purpose |
|---|---|
| `bimp_api` | Call any **read** operation (`tool_name`, `params`). Optional `fields` / `light` shrink list results. Reads are retried on 429/502/503/504 and network errors. |
| `bimp_api_schema` | Describe operations (parameters, response fields) by `tool_name` or `entity`. |
| `bimp_auth_listCompanies` | Auth mode, active company (code + name), its organizations (legal entities), and every company on the account with `active` marked. See "Authentication". |
| `bimp_fetch_all` | Auto-paginate any readList (offset, cursor, page; `data` / `data.rows` / `data.items` shapes). Offset pages are fetched concurrently (`pageConcurrency`, 1-8, default 4). Required body fields (e.g. `period`) go in `filters`. `enrich` fetches full details per record; `fields` / `light` project results. Returns `{ items, count, skip, hasMore }`; with `limit`, `hasMore` tells whether more items follow. Every pager stops after 1000 pages, then returns `hasMore: true` and a `_warning`. Accepts read operations only. |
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
| `bimp_priceList_syncPrices` | Sync a price list to a target price map: reads existing prices, creates or updates only the missing or different ones. Dry run by default (returns the plan); `apply: true` writes. |

`bimp_auth_switchCompany` changes the session company, not ERP data. It is neither read-only nor destructive and stays available in read-only mode. It works in direct auth only; in service mode the bimp-auth key fixes the company.

Generated names such as `bimp_salesInvoice_readList` can still be called directly for backward compatibility. Direct **read** names work in every mode. In the default split mode a direct **write** name (e.g. `bimp_salesInvoice_create`) is refused before any request with `bimp_salesInvoice_create is a write operation. Use bimp_api_write.`; legacy mode (`BIMP_MCP_WRITE_SPLIT=false`) still runs it; read-only mode refuses it like every other write.

### Large results

Tool results are compact JSON capped at 80,000 characters. A larger result is cut to fit: the list is shortened, every other key (e.g. `totals`, `meta`) is kept, and `_truncated: { total, returned, message }` says how to get the rest. The hint depends on the tool: `bimp_api` — lower `params.pagination.count` or use `fields` / `light`; `bimp_fetch_all` — use `limit` / `skip` or `fields` / `light` (its `count` then equals the returned length and `hasMore` is `true`); `bimp_inventory_turnovers` — lower `limit` or use a coarser `groupBy`.

### Read-only mode

Set `BIMP_MCP_READ_ONLY=true` (or `1`, `yes`, `on`; case and surrounding spaces are ignored) to make the server unable to change ERP data. The flag fails closed: unset, empty, `false`, `0`, `no` or `off` keep writes enabled, and **any other value turns read-only on** and logs a one-line warning to stderr. At startup the server logs its effective mode to stderr, e.g. `bimp-mcp: mode=split read-only=false`.

- `bimp_api_write`, `bimp_bulk_update`, `bimp_nomenclatures_upsert` and `bimp_priceList_syncPrices` are not listed.
- Write operations are rejected on every route (`bimp_api`, `bimp_api_write`, direct generated names, utilities) with `Write operations are disabled: server runs with BIMP_MCP_READ_ONLY=true.` and no request reaches BIMP.
- It overrides `BIMP_MCP_WRITE_SPLIT`.

Claude Code allowlist hint: allow `mcp__bimp__bimp_api` and the other read tools by name in your permissions (not a `mcp__bimp__*` wildcard), and leave `mcp__bimp__bimp_api_write` and the write utilities on prompt. In split mode a direct generated write name is refused, so writes can only go through `bimp_api_write`. This is safe only while `BIMP_MCP_WRITE_SPLIT` is on (see below).

### `BIMP_MCP_WRITE_SPLIT` toggle

Default on. Setting it to `false`, `0`, `no` or `off` (any case) brings back the v0.6 routing; any other value keeps it on:

| | `WRITE_SPLIT` on (default) | `WRITE_SPLIT=false` (legacy) |
|---|---|---|
| `bimp_api` | read operations only, `readOnlyHint: true` | read and write operations, `destructiveHint: true` |
| `bimp_api_write` | listed | not listed, but still callable |
| direct generated write names | refused, error names `bimp_api_write` | executed |

Do not use the read-tool allowlist hint in legacy mode: `bimp_api` can write there.

### Migrating from 0.6

Writes moved from `bimp_api` to `bimp_api_write`: calling `bimp_api` (or a direct generated write name) with a create/update/cancel/delete operation now returns an error that names `bimp_api_write`. Update prompts and permission allowlists accordingly, or set `BIMP_MCP_WRITE_SPLIT=false` to keep the old `bimp_api` routing.

`BIMP_MCP_WRITE_SPLIT=false` does **not** restore everything. These differ from 0.6 in both modes:

- **Utility guards.** `bimp_fetch_all` and `bimp_batch_read` accept read operations only. `bimp_bulk_update` accepts only `update*` / `upsert` operations, so a create, cancel, delete or `bimp_counterparty_insert` through it now fails before any request; send those one by one through `bimp_api` (legacy) or `bimp_api_write` (split). The guard error names the write route of the current mode: `bimp_api_write` in split mode, `bimp_api` in legacy mode.
- **Error format.** Errors from BIMP read `BIMP <status> <METHOD> <path>: <BIMP's own message>`.
- **Output.** Results are compact JSON (no indentation); oversized lists are truncated with a tool-specific `_truncated` hint (see "Large results").
- **`bimp_fetch_all` with `limit`** now reports `hasMore` correctly (0.6 always returned `false`).
- **Flags.** `BIMP_MCP_READ_ONLY` is case-insensitive and fails closed: a value such as `TRUE` or `enabled` now turns read-only on.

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

**Off by default, local only.** Telemetry writes JSON Lines to files on the machine
that runs the server; nothing is sent anywhere. Its purpose is finding optimizations:
which tools cost the agent the most context, which calls fail and why, which calls
repeat, and how BIMP endpoints behave (latency, auth time, retries, 429s).

Turn it on for every MCP client on a machine with one line in the settings file
(read even by clients that pass their own auth env):

```bash
echo 'BIMP_MCP_TELEMETRY=on' >> ~/.config/bimp-mcp/bimp.env
```

Restart the clients; the server logs `bimp-mcp: telemetry on (<dir>)` to stderr.

| Variable | Default | Meaning |
|----------|---------|---------|
| `BIMP_MCP_TELEMETRY` | off | `on`, `1`, `true`, `yes` (any case) turn it on |
| `BIMP_MCP_TELEMETRY_DIR` | `~/.local/state/bimp-mcp/telemetry` (`$XDG_STATE_HOME` respected) | directory for daily files `<host>-<YYYY-MM-DD>.jsonl` (UTC date) |
| `BIMP_MCP_LOG_FILE` | — | write every event to this one file instead (wins over the directory; works without `BIMP_MCP_TELEMETRY`, as before 0.7.2) |

The directory is created with mode `700` and files with `600`; an existing
`BIMP_MCP_LOG_FILE` (created `644` by older versions) is tightened to `600` at start,
and one that is not a regular file (a directory, FIFO or device) is refused. If the
directory cannot be created the server logs a warning and runs without telemetry; a
failed write never affects a tool call.

### Events

Every line has `v: 2`, `ev`, `ts` (ISO, UTC) and `session` (one uuid per server process).

| `ev` | When | Fields |
|------|------|--------|
| `session` | once, after the client's `initialize` | `server` (bimp-mcp version), `client` `{name, version}`, `auth` (`direct`/`service`), `writeSplit`, `readOnly`, `tools`, `node`, `platform`, `host` |
| `tool` | each MCP tool call | `tool`, `op` (the operation named by `tool_name`/`tool`), `args` (shape), `fp` (fingerprint), `durationMs`, `ok`, `error` (kind), `outChars`, `truncated`, `items`, `requests`, `retries`, `refreshes`, `bimpMs`, `authMs`, `bimpBytes`, `call` |
| `request` | each BIMP HTTP request | `call` (the tool call it belongs to, or `null`), `method`, `path`, `params` (shape), `status` (final; `0` on a network failure), `latencyMs`, `authMs`, `bytes`, `attempts`, `refreshed`, `throttled` (429s seen, including ones a retry recovered from), `error` |

Error kinds: `unknown_tool`, `write_route`, `read_only`, `bimp_4xx`, `bimp_5xx`, `auth`,
`transport`, `other`.

**Privacy rule: shapes, not values.** Arguments and BIMP params are logged as their
shape. Numbers, booleans and `null` are kept; strings become `"<str>"` or `"<uuid>"`;
values under secret-like keys (`secret`, `password`, `token`, `authorization`,
`authkey`, `extraHeaders`) become `"<secret>"`; arrays longer than 3 become
`{ "$len": N, "$of": <shape of the first item> }`. Only these keys keep their text,
and only when the value has the expected format (an operation name, a date, a short
word, a field name; anything else is masked): `tool_name, tool, entity, mode, groupBy,
fields, dateFrom, dateTo, period, currency`. A tool name or operation that does not
look like one is logged as `"<invalid>"`. `fp` is an HMAC-SHA256 of the full
arguments with a per-machine salt (`~/.local/state/bimp-mcp/telemetry-salt`, mode
`600`; if it cannot be stored, a per-process salt is used): equal calls on one machine
get the same `fp`, but it cannot be reversed or matched across machines. Tool output
is never logged, only its length.

```mermaid
flowchart LR
  C[MCP client] -->|tools/call| T[runTool<br/>shape · fp · timer]
  T --> H[handleToolCall]
  H --> R[BimpClient.request<br/>attempts · refresh · authMs]
  R --> B[(BIMP API)]
  R -. request event .-> F[(daily JSONL<br/>host-date.jsonl)]
  H --> X[formatResult<br/>items · truncated]
  X --> T
  T -. tool event .-> F
  F --> P[bimp-mcp-telemetry<br/>report]
```

### Report

```bash
bimp-mcp-telemetry                       # this machine's telemetry directory
bimp-mcp-telemetry ~/telemetry/m1 ~/telemetry/m4/m4-2026-12-09.jsonl
bimp-mcp-telemetry --json --top 30 ~/telemetry/*
npm run telemetry:report -- <paths>      # from a source checkout
```

With the `scripts/update.sh` install the command is not on `PATH`; run it as
`~/.local/share/bimp-mcp/current/node_modules/.bin/bimp-mcp-telemetry` (or alias it).

Arguments are files or directories (`*.jsonl` one level deep). Without arguments it
reads where this machine's server writes, honouring `BIMP_MCP_TELEMETRY_DIR` and
`BIMP_MCP_LOG_FILE` from the environment or `bimp.env`. Lines that are not bimp-mcp
events are skipped. The markdown report
has: overview (period, machines, clients, server versions, sessions), tools by context
cost (≈tokens = characters / 4, an estimate; p50/p95 ms; truncated %; error %;
requests per call), errors by kind, repeated identical calls (same session, tool and
`fp`), BIMP endpoints (p50/p95 latency, auth time, retries, 429s, errors, MB), tool
chains (which tool follows which) and unknown tool names. Files written before 0.7.2
(`BIMP_MCP_LOG_FILE` request lines) are still read as endpoint data.

**Collecting from several machines.** Copy each machine's directory into its own
subdirectory (file names carry only the short host name, so two hosts called
`worker.a` and `worker.b` would collide in one folder), e.g.
`rsync -a m4:.local/state/bimp-mcp/telemetry/ ~/telemetry/m4/`, then run
`bimp-mcp-telemetry ~/telemetry/*`.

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
  `closing`, `receipt`, `writeOff`, `opening`), `limit` (output rows, default 200, max 1000),
  `pageConcurrency` (1-8, default 4).
- **Output:** `{ period, groupBy, totals, meta, rows }` — `rows` last, so a truncated response
  still carries `totals` and `meta`. Each row has `qty` and `costMinor`
  (`opening`, `receipt`, `sale`, `writeOff`, `transfer`, `closing`), plus `sellThrough` and
  `daysOfCover`. `totals` cover every group, before `nonZero` and `limit`. `meta` has
  `sourceRows`, `pages` (list requests made), `returned` and `costNote`. If the source has
  more than 1000 pages the tool stops there and adds `_warning` (totals are then partial).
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

Both exit `2` when the docs page cannot be fetched (60 s timeout) or parsed, so `1` always
means drift.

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
npm run test:live         # Live read-only suite against the real ERP (service auth from .env)
npm run smoke:readonly    # Build, start dist/index.js over stdio with BIMP_MCP_READ_ONLY=true, check tools and a few live reads (needs .env)
npm run test:all          # All vitest projects, including the live one
```

`test:live` runs only when `BIMP_AUTH_PROVIDER=service` and `BIMP_AUTH_KEY` are set, and
otherwise skips. Its context is hard-coded read-only, and `smoke:readonly` forces
`BIMP_MCP_READ_ONLY=true`, so neither can write. Note that `test:all` now includes the live
project: with service credentials in `.env` it calls the real ERP (reads only).

## License

[MIT](LICENSE)
