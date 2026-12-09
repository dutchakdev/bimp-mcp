/**
 * Report over telemetry files from one or several machines: where the agent
 * spends context, which calls fail and why, which calls repeat, and how the
 * BIMP endpoints behave. Pure apart from `readEventFiles`.
 */
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

export interface SessionEvent {
  ev: "session";
  ts: string;
  session: string;
  server?: string;
  client?: { name?: string; version?: string } | null;
  host?: string;
}

export interface ToolEvent {
  ev: "tool";
  ts: string;
  session: string;
  tool: string;
  op?: string;
  fp?: string;
  durationMs: number;
  ok: boolean;
  error?: string;
  outChars: number;
  truncated?: unknown;
  requests: number;
}

export interface RequestEvent {
  ev: "request";
  ts: string;
  session?: string | null;
  method: string;
  path: string;
  status: number;
  latencyMs: number;
  authMs?: number;
  bytes: number;
  attempts?: number;
  /** 429s across attempts (v2 from 0.7.2); absent in older lines. */
  throttled?: number;
}

export type TelemetryEvent = SessionEvent | ToolEvent | RequestEvent;

export interface Report {
  overview: {
    from: string | null;
    to: string | null;
    files: number | null;
    machines: string[];
    clients: Array<{ client: string; sessions: number; toolCalls: number }>;
    servers: string[];
    sessions: number;
    toolCalls: number;
    requests: number;
  };
  tools: Array<{
    tool: string;
    calls: number;
    tokens: number;
    p95Tokens: number;
    p50Ms: number;
    p95Ms: number;
    truncatedPct: number;
    errorPct: number;
    requestsPerCall: number;
  }>;
  errors: Array<{ kind: string; count: number; tools: Array<{ tool: string; count: number }> }>;
  repeated: Array<{ tool: string; groups: number; extraCalls: number; extraTokens: number }>;
  endpoints: Array<{
    method: string;
    path: string;
    calls: number;
    p50Ms: number;
    p95Ms: number;
    p50AuthMs: number;
    retries: number;
    http429: number;
    errors: number;
    mb: number;
  }>;
  chains: Array<{ chain: string; count: number }>;
  unknownTools: Array<{ name: string; count: number }>;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** One event per valid line; malformed lines and unknown event types are skipped. */
export function parseEvents(lines: string[]): TelemetryEvent[] {
  const out: TelemetryEvent[] = [];
  for (const raw of lines) {
    if (!raw.trim()) continue;
    let e: unknown;
    try {
      e = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isObj(e)) continue;
    const ts = str(e.ts);
    if (!ts || Number.isNaN(Date.parse(ts))) continue;
    if (e.ev === undefined && e.v === undefined) {
      // v1 line (before 0.7.2): one BIMP request, no session. Other tools'
      // JSONL lacks these typed fields and is skipped.
      if (
        typeof e.path !== "string" ||
        typeof e.method !== "string" ||
        typeof e.status !== "number" ||
        typeof e.latencyMs !== "number"
      ) {
        continue;
      }
      out.push({
        ev: "request",
        ts,
        session: null,
        method: str(e.method) ?? "?",
        path: e.path,
        status: num(e.status),
        latencyMs: num(e.latencyMs),
        bytes: num(e.bytes),
      });
      continue;
    }
    if (e.v !== 2) continue;
    const session = str(e.session);
    if (e.ev === "session" && session) {
      out.push({
        ev: "session",
        ts,
        session,
        server: str(e.server),
        client: isObj(e.client) ? { name: str(e.client.name), version: str(e.client.version) } : null,
        host: str(e.host),
      });
    } else if (e.ev === "tool" && session && typeof e.tool === "string" && typeof e.ok === "boolean") {
      out.push({
        ev: "tool",
        ts,
        session,
        tool: e.tool,
        op: str(e.op),
        fp: str(e.fp),
        durationMs: num(e.durationMs),
        ok: e.ok === true,
        error: str(e.error),
        outChars: num(e.outChars),
        truncated: e.truncated,
        requests: num(e.requests),
      });
    } else if (e.ev === "request" && typeof e.path === "string" && typeof e.status === "number") {
      out.push({
        ev: "request",
        ts,
        session: session ?? null,
        method: str(e.method) ?? "?",
        path: e.path,
        status: num(e.status),
        latencyMs: num(e.latencyMs),
        authMs: num(e.authMs),
        bytes: num(e.bytes),
        attempts: typeof e.attempts === "number" ? e.attempts : 1,
        throttled: typeof e.throttled === "number" ? e.throttled : undefined,
      });
    }
  }
  return out;
}

/**
 * Reads files and directories (`*.jsonl`, one level deep). Missing paths are
 * reported, not fatal.
 */
export function readEventFiles(paths: string[]): {
  events: TelemetryEvent[];
  files: number;
  missing: string[];
} {
  const events: TelemetryEvent[] = [];
  const missing: string[] = [];
  let files = 0;
  const seen = new Set<string>();
  const readOne = (file: string) => {
    try {
      // A LOG_FILE inside the telemetry directory is named twice; read it once.
      const real = realpathSync(file);
      if (seen.has(real)) return;
      seen.add(real);
      // One by one: a spread of a large day's events exceeds the argument limit.
      for (const e of parseEvents(readFileSync(file, "utf8").split("\n"))) events.push(e);
      files += 1;
    } catch {
      missing.push(file);
    }
  };
  for (const p of paths) {
    let isDir = false;
    try {
      isDir = statSync(p).isDirectory();
    } catch {
      missing.push(p);
      continue;
    }
    if (!isDir) {
      readOne(p);
      continue;
    }
    for (const name of readdirSync(p).sort()) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(p, name);
      try {
        if (!statSync(file).isFile()) continue;
      } catch {
        continue;
      }
      readOne(file);
    }
  }
  return { events, files, missing };
}

function pct(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

const round1 = (x: number) => Math.round(x * 10) / 10;
const tokens = (chars: number) => Math.round(chars / 4);
const toolKey = (t: ToolEvent) => (t.op ? `${t.tool} ${t.op}` : t.tool);
const time = (ts: string) => {
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? 0 : ms;
};

function countBy<T>(items: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of items) {
    const k = key(x);
    const list = m.get(k);
    if (list) list.push(x);
    else m.set(k, [x]);
  }
  return m;
}

export function buildReport(
  events: TelemetryEvent[],
  opts: { top?: number; files?: number } = {}
): Report {
  const top = opts.top ?? 15;
  const sessions = events.filter((e): e is SessionEvent => e.ev === "session");
  const tools = events.filter((e): e is ToolEvent => e.ev === "tool");
  const requests = events.filter((e): e is RequestEvent => e.ev === "request");

  // Overview -------------------------------------------------------------
  const stamps = events.map((e) => e.ts).filter((ts) => ts && !Number.isNaN(Date.parse(ts)));
  stamps.sort((a, b) => time(a) - time(b));
  const sessionInfo = new Map(sessions.map((s) => [s.session, s]));
  const clientOf = (id: string) => {
    const c = sessionInfo.get(id)?.client;
    return c?.name ? `${c.name}@${c.version ?? "?"}` : "unknown";
  };
  const clientRows = new Map<string, { sessions: Set<string>; toolCalls: number }>();
  const rowFor = (c: string) => {
    let row = clientRows.get(c);
    if (!row) clientRows.set(c, (row = { sessions: new Set(), toolCalls: 0 }));
    return row;
  };
  for (const s of sessions) rowFor(clientOf(s.session)).sessions.add(s.session);
  for (const t of tools) {
    const row = rowFor(clientOf(t.session));
    row.sessions.add(t.session);
    row.toolCalls += 1;
  }
  const sessionIds = new Set<string>([...sessions.map((s) => s.session), ...tools.map((t) => t.session)]);

  const overview: Report["overview"] = {
    from: stamps[0] ?? null,
    to: stamps[stamps.length - 1] ?? null,
    files: opts.files ?? null,
    machines: [...new Set(sessions.map((s) => s.host).filter((h): h is string => !!h))].sort(),
    clients: [...clientRows]
      .map(([client, r]) => ({ client, sessions: r.sessions.size, toolCalls: r.toolCalls }))
      .sort((a, b) => b.toolCalls - a.toolCalls),
    servers: [...new Set(sessions.map((s) => s.server).filter((v): v is string => !!v))].sort(),
    sessions: sessionIds.size,
    toolCalls: tools.length,
    requests: requests.length,
  };

  // Tools by context cost --------------------------------------------------
  const toolRows: Report["tools"] = [...countBy(tools, toolKey)].map(([tool, list]) => {
    const chars = list.map((t) => t.outChars);
    const durations = list.map((t) => t.durationMs);
    return {
      tool,
      calls: list.length,
      tokens: tokens(chars.reduce((a, b) => a + b, 0)),
      p95Tokens: tokens(pct(chars, 95)),
      p50Ms: pct(durations, 50),
      p95Ms: pct(durations, 95),
      truncatedPct: round1((100 * list.filter((t) => t.truncated !== undefined).length) / list.length),
      errorPct: round1((100 * list.filter((t) => !t.ok).length) / list.length),
      requestsPerCall: round1(list.reduce((a, t) => a + t.requests, 0) / list.length),
    };
  });
  toolRows.sort((a, b) => b.tokens - a.tokens || b.calls - a.calls);

  // Errors by kind -----------------------------------------------------------
  const failed = tools.filter((t) => !t.ok);
  const errorRows: Report["errors"] = [...countBy(failed, (t) => t.error ?? "other")]
    .map(([kind, list]) => ({
      kind,
      count: list.length,
      tools: [...countBy(list, toolKey)]
        .map(([tool, l]) => ({ tool, count: l.length }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 3),
    }))
    .sort((a, b) => b.count - a.count);

  // Repeated identical calls (same session, tool, op and argument fingerprint)
  const repeatAcc = new Map<string, { groups: number; extraCalls: number; extraChars: number }>();
  for (const [, list] of countBy(
    tools.filter((t) => t.fp),
    (t) => `${t.session}\u0000${toolKey(t)}\u0000${t.fp}`
  )) {
    if (list.length < 2) continue;
    const ordered = [...list].sort((a, b) => time(a.ts) - time(b.ts));
    const key = toolKey(ordered[0]);
    const acc = repeatAcc.get(key) ?? { groups: 0, extraCalls: 0, extraChars: 0 };
    acc.groups += 1;
    acc.extraCalls += ordered.length - 1;
    acc.extraChars += ordered.slice(1).reduce((a, t) => a + t.outChars, 0);
    repeatAcc.set(key, acc);
  }
  const repeated: Report["repeated"] = [...repeatAcc]
    .map(([tool, a]) => ({ tool, groups: a.groups, extraCalls: a.extraCalls, extraTokens: tokens(a.extraChars) }))
    .sort((a, b) => b.extraCalls - a.extraCalls || b.extraTokens - a.extraTokens);

  // BIMP endpoints -----------------------------------------------------------
  const endpoints: Report["endpoints"] = [...countBy(requests, (r) => `${r.method} ${r.path}`)]
    .map(([, list]) => {
      const latency = list.map((r) => r.latencyMs);
      return {
        method: list[0].method,
        path: list[0].path,
        calls: list.length,
        p50Ms: pct(latency, 50),
        p95Ms: pct(latency, 95),
        p50AuthMs: pct(
          list.filter((r) => r.authMs !== undefined).map((r) => r.authMs as number),
          50
        ),
        retries: list.reduce((a, r) => a + Math.max(0, (r.attempts ?? 1) - 1), 0),
        http429: list.reduce((a, r) => a + (r.throttled ?? (r.status === 429 ? 1 : 0)), 0),
        errors: list.filter((r) => r.status === 0 || r.status >= 400).length,
        mb: Math.round(list.reduce((a, r) => a + r.bytes, 0) / 10_000) / 100,
      };
    })
    .sort((a, b) => b.calls - a.calls || b.p95Ms - a.p95Ms);

  // Tool chains: consecutive tool calls within one session -------------------
  const chainCounts = new Map<string, number>();
  for (const [, list] of countBy(tools, (t) => t.session)) {
    const ordered = [...list].sort((a, b) => time(a.ts) - time(b.ts));
    for (let i = 1; i < ordered.length; i++) {
      const chain = `${toolKey(ordered[i - 1])} → ${toolKey(ordered[i])}`;
      chainCounts.set(chain, (chainCounts.get(chain) ?? 0) + 1);
    }
  }
  const chains = [...chainCounts]
    .map(([chain, count]) => ({ chain, count }))
    .sort((a, b) => b.count - a.count || a.chain.localeCompare(b.chain));

  // Unknown tool names -------------------------------------------------------
  const unknownTools = [...countBy(failed.filter((t) => t.error === "unknown_tool"), (t) => t.op ?? t.tool)]
    .map(([name, list]) => ({ name, count: list.length }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  return {
    overview,
    tools: toolRows.slice(0, top),
    errors: errorRows,
    repeated: repeated.slice(0, top),
    endpoints: endpoints.slice(0, top),
    chains: chains.slice(0, top),
    unknownTools: unknownTools.slice(0, top),
  };
}

function table(head: string[], rows: Array<Array<string | number>>): string {
  if (rows.length === 0) return "_none_";
  const esc = (v: string | number) => String(v).replace(/\|/g, "\\|");
  return [
    `| ${head.join(" | ")} |`,
    `| ${head.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.map(esc).join(" | ")} |`),
  ].join("\n");
}

export function renderReport(r: Report): string {
  const o = r.overview;
  const lines = [
    "# bimp-mcp telemetry report",
    "",
    "## Overview",
    "",
    `- Period: ${o.from ?? "—"} … ${o.to ?? "—"}`,
    ...(o.files !== null ? [`- Files: ${o.files}`] : []),
    `- Machines: ${o.machines.join(", ") || "—"}`,
    `- Clients: ${o.clients.map((c) => `${c.client} (${c.sessions} sessions, ${c.toolCalls} calls)`).join(", ") || "—"}`,
    `- Server versions: ${o.servers.join(", ") || "—"}`,
    `- Sessions: ${o.sessions} · tool calls: ${o.toolCalls} · BIMP requests: ${o.requests}`,
    "",
    "## Tools by context cost",
    "",
    "≈tokens is an estimate: characters returned to the agent (chars / 4).",
    "",
    table(
      ["tool", "calls", "≈tokens", "≈tokens p95", "p50 ms", "p95 ms", "truncated %", "error %", "requests/call"],
      r.tools.map((t) => [t.tool, t.calls, t.tokens, t.p95Tokens, t.p50Ms, t.p95Ms, t.truncatedPct, t.errorPct, t.requestsPerCall])
    ),
    "",
    "## Errors by kind",
    "",
    table(
      ["kind", "count", "top tools"],
      r.errors.map((e) => [e.kind, e.count, e.tools.map((t) => `${t.tool} ×${t.count}`).join(", ")])
    ),
    "",
    "## Repeated identical calls",
    "",
    "Same session, tool and arguments (salted fingerprint). Extra calls are candidates for caching or a better tool.",
    "",
    table(
      ["tool", "groups", "extra calls", "≈extra tokens"],
      r.repeated.map((x) => [x.tool, x.groups, x.extraCalls, x.extraTokens])
    ),
    "",
    "## BIMP endpoints",
    "",
    table(
      ["endpoint", "calls", "p50 ms", "p95 ms", "p50 auth ms", "retries", "429", "errors", "MB"],
      r.endpoints.map((e) => [`${e.method} ${e.path}`, e.calls, e.p50Ms, e.p95Ms, e.p50AuthMs, e.retries, e.http429, e.errors, e.mb])
    ),
    "",
    "## Tool chains",
    "",
    table(["chain", "count"], r.chains.map((c) => [c.chain, c.count])),
    "",
    "## Unknown tool names",
    "",
    table(["name", "count"], r.unknownTools.map((u) => [u.name, u.count])),
    "",
  ];
  return lines.join("\n");
}
