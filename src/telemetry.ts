/**
 * Telemetry v2: opt-in local JSONL events for finding optimizations.
 *
 * Three events, each `{ v: 2, ev, ts, session, ... }`:
 * - `session` once per server process (version, client, auth mode, flags);
 * - `tool` once per MCP tool call (shape of the arguments, duration, outcome,
 *   BIMP request counters, truncation);
 * - `request` once per BIMP HTTP request, tied to its tool call by `call`.
 *
 * Values never leave the shape: strings become "<str>" / "<uuid>" unless the
 * key is allowlisted, long arrays collapse to `{ $len, $of }`. Writing is
 * best-effort: any failure is swallowed so a full disk or a read-only home
 * never breaks a tool call.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

export type TelemetrySink = { kind: "file"; path: string } | { kind: "daily"; dir: string };

export type ErrorKind =
  | "unknown_tool"
  | "write_route"
  | "read_only"
  | "bimp_4xx"
  | "bimp_5xx"
  | "auth"
  | "transport"
  | "other";

export interface RequestRecord {
  method: string;
  path: string;
  params: Record<string, unknown>;
  status: number;
  latencyMs: number;
  authMs: number;
  bytes: number;
  attempts: number;
  refreshed: boolean;
  /** 429 responses seen across the attempts, including ones a retry recovered from. */
  throttled: number;
  error?: "transport";
}

export interface SessionInfo {
  server: string;
  client: { name: string; version: string } | null;
  auth: "direct" | "service";
  writeSplit: boolean;
  readOnly: boolean;
  tools: number;
}

type Env = Record<string, string | undefined>;
type ToolResult = { content: Array<{ type: string; text?: string }>; isError?: boolean };

const ON = new Set(["on", "1", "true", "yes"]);
/** Operation names: `bimp_salesInvoice_readList`. */
const OP_RE = /^bimp_[A-Za-z0-9_]{1,96}$/;
const WORD_RE = /^[A-Za-z][A-Za-z_-]{0,31}$/;
const DATE_RE = /^\d{4}-\d{2}(-\d{2})?([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
/**
 * Keys whose string values are kept as text, each only in its expected format;
 * anything else under them is masked like any other string.
 */
const ALLOWLIST: Record<string, RegExp> = {
  tool_name: OP_RE,
  tool: OP_RE,
  entity: /^[a-z][A-Za-z_-]{0,47}$/,
  mode: WORD_RE,
  groupBy: WORD_RE,
  fields: /^[\p{L}\p{N}_.]{1,48}$/u,
  dateFrom: DATE_RE,
  dateTo: DATE_RE,
  period: /^(?:[A-Za-z][A-Za-z_-]{0,31}|\d{4}(?:-\d{2}){0,2})$/,
  currency: /^[A-Za-z]{3}$/,
};
/** MCP tool names as the client sent them. */
const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,96}$/;
const ARRAY_KEEP = 3;
/** Allowlisted string lists (e.g. `fields`) stay readable up to this length. */
const ALLOWLIST_ARRAY_KEEP = 20;
const MAX_DEPTH = 8;
/** Keys whose values are hidden entirely, even numbers or objects. */
const SENSITIVE_KEY = /secret|password|token|authorization|authkey|extraheaders/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function expandHome(p: string, home: string): string {
  return p.startsWith("~/") ? join(home, p.slice(2)) : p;
}

function stateDir(env: Env, home: string): string {
  const xdg = env.XDG_STATE_HOME?.trim();
  return join(xdg || join(home, ".local", "state"), "bimp-mcp");
}

/** Where daily files go: BIMP_MCP_TELEMETRY_DIR, else the XDG state dir. */
export function telemetryDir(env: Env, home: string): string {
  const dir = env.BIMP_MCP_TELEMETRY_DIR?.trim();
  return dir ? expandHome(dir, home) : join(stateDir(env, home), "telemetry");
}

export function resolveTelemetrySink(env: Env, home: string): TelemetrySink | null {
  const file = env.BIMP_MCP_LOG_FILE?.trim();
  if (file) return { kind: "file", path: expandHome(file, home) };
  if (!ON.has((env.BIMP_MCP_TELEMETRY ?? "").trim().toLowerCase())) return null;
  return { kind: "daily", dir: telemetryDir(env, home) };
}

function maskString(s: string): string {
  return UUID_RE.test(s) ? "<uuid>" : "<str>";
}

export function shapeOf(value: unknown, key?: string, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (key !== undefined && SENSITIVE_KEY.test(key)) return "<secret>";
  const format = key !== undefined && Object.hasOwn(ALLOWLIST, key) ? ALLOWLIST[key] : undefined;
  const allowed = format !== undefined;
  if (typeof value === "string") return format?.test(value) ? value : maskString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= MAX_DEPTH) return "<deep>";
  if (Array.isArray(value)) {
    const keep =
      allowed && value.every((v) => typeof v === "string") ? ALLOWLIST_ARRAY_KEEP : ARRAY_KEEP;
    if (value.length > keep) return { $len: value.length, $of: shapeOf(value[0], key, depth + 1) };
    return value.map((v) => shapeOf(v, key, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = shapeOf(v, k, depth + 1);
    }
    return out;
  }
  return `<${typeof value}>`;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonical((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/** Salted, so equal arguments match within one machine's data but the hash reveals nothing. */
export function fingerprint(value: unknown, salt: string): string {
  return createHmac("sha256", salt)
    .update(JSON.stringify(canonical(value)) ?? "null")
    .digest("hex")
    .slice(0, 16);
}

export function classifyToolError(text: string): ErrorKind {
  const t = text.replace(/^Error: /, "");
  if (/^(Unknown (tool|entity):|Tool not found:)/.test(t)) return "unknown_tool";
  if (t.includes("BIMP_MCP_READ_ONLY=true")) return "read_only";
  if (/ is (a write|a read|not a read) operation\b| is not allowed: bimp_bulk_update/.test(t)) {
    return "write_route";
  }
  const status = /^BIMP (\d{3}) /.exec(t);
  if (status) return status[1].startsWith("5") ? "bimp_5xx" : "bimp_4xx";
  if (
    /^Direct auth is not configured|^BIMP auth service|^BIMP login failed|^BIMP company selection failed|^BIMP_AUTH_(URL|KEY) is required|^Must be logged in|^Failed to switch company/.test(
      t
    )
  ) {
    return "auth";
  }
  if (/fetch failed|ECONN(REFUSED|RESET)|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(t)) {
    return "transport";
  }
  return "other";
}

interface CallState {
  id: string;
  requests: number;
  retries: number;
  refreshes: number;
  bimpMs: number;
  authMs: number;
  bimpBytes: number;
  truncated?: { total: number; returned: number } | "raw";
  items?: number;
}

const calls = new AsyncLocalStorage<CallState>();

function defaultWrite(path: string, line: string): void {
  appendFileSync(path, `${line}\n`, { mode: 0o600 });
}

function shortHost(): string {
  return hostname().split(".")[0] || "host";
}

export class Telemetry {
  readonly session: string;
  private readonly sink: TelemetrySink;
  private readonly salt: string;
  private readonly host: string;
  private readonly now: () => Date;
  private readonly write: (path: string, line: string) => void;

  constructor(o: {
    sink: TelemetrySink;
    salt: string;
    host?: string;
    session?: string;
    now?: () => Date;
    write?: (path: string, line: string) => void;
  }) {
    this.sink = o.sink;
    this.salt = o.salt;
    this.host = (o.host ?? shortHost()).replace(/[^A-Za-z0-9._-]/g, "_");
    this.session = o.session ?? randomUUID();
    this.now = o.now ?? (() => new Date());
    this.write = o.write ?? defaultWrite;
  }

  private emit(ev: "session" | "tool" | "request", fields: Record<string, unknown>): void {
    try {
      const date = this.now();
      const ts = date.toISOString();
      const path =
        this.sink.kind === "file"
          ? this.sink.path
          : join(this.sink.dir, `${this.host}-${ts.slice(0, 10)}.jsonl`);
      this.write(path, JSON.stringify({ v: 2, ev, ts, session: this.session, ...fields }));
    } catch {
      // Best-effort: telemetry never breaks the server.
    }
  }

  started(info: SessionInfo): void {
    this.emit("session", {
      ...info,
      node: process.version,
      platform: process.platform,
      host: this.host,
    });
  }

  async runTool<T extends ToolResult>(
    tool: string,
    args: Record<string, unknown>,
    fn: () => Promise<T>
  ): Promise<T> {
    const state: CallState = {
      id: randomUUID(),
      requests: 0,
      retries: 0,
      refreshes: 0,
      bimpMs: 0,
      authMs: 0,
      bimpBytes: 0,
    };
    const started = performance.now();
    const finish = (ok: boolean, error: ErrorKind | undefined, outChars: number) => {
      let op: unknown;
      let shape: unknown;
      let fp: string | undefined;
      try {
        const named = args.tool_name ?? args.tool;
        if (typeof named === "string") op = OP_RE.test(named) ? named : "<invalid>";
        shape = shapeOf(args);
        fp = fingerprint(args, this.salt);
      } catch {
        // odd arguments (cycles, BigInt) must not cost the call
      }
      this.emit("tool", {
        tool: TOOL_NAME_RE.test(tool) ? tool : "<invalid>",
        op,
        args: shape,
        fp,
        durationMs: Math.round(performance.now() - started),
        ok,
        error,
        outChars,
        truncated: state.truncated,
        items: state.items,
        requests: state.requests,
        retries: state.retries,
        refreshes: state.refreshes,
        bimpMs: state.bimpMs,
        authMs: state.authMs,
        bimpBytes: state.bimpBytes,
        call: state.id,
      });
    };

    let result: T;
    try {
      result = await calls.run(state, fn);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      finish(false, classifyToolError(message), 0);
      throw err;
    }
    try {
      const texts = Array.isArray(result?.content)
        ? result.content.map((c) => (typeof c?.text === "string" ? c.text : ""))
        : [];
      const outChars = texts.reduce((n, s) => n + s.length, 0);
      const failed = result?.isError === true;
      finish(!failed, failed ? classifyToolError(texts[0] ?? "") : undefined, outChars);
    } catch {
      // never let accounting change the result
    }
    return result;
  }

  request(r: RequestRecord): void {
    const state = calls.getStore();
    if (state) {
      state.requests += 1;
      state.retries += Math.max(0, r.attempts - 1);
      if (r.refreshed) state.refreshes += 1;
      state.bimpMs += r.latencyMs;
      state.authMs += r.authMs;
      state.bimpBytes += r.bytes;
    }
    let params: unknown;
    try {
      params = shapeOf(r.params);
    } catch {
      params = "<unreadable>";
    }
    this.emit("request", {
      call: state?.id ?? null,
      method: r.method,
      path: r.path,
      params,
      status: r.status,
      latencyMs: r.latencyMs,
      authMs: r.authMs,
      bytes: r.bytes,
      attempts: r.attempts,
      refreshed: r.refreshed,
      throttled: r.throttled,
      error: r.error,
    });
  }
}

let active: Telemetry | null = null;

export function setTelemetry(t: Telemetry | null): void {
  active = t;
}

export function getTelemetry(): Telemetry | null {
  return active;
}

export function recordRequest(r: RequestRecord): void {
  active?.request(r);
}

/** Lets the formatter report truncation and list size for the current tool call. */
export function noteResult(n: {
  truncated?: { total: number; returned: number } | "raw";
  items?: number;
}): void {
  const state = calls.getStore();
  if (!state) return;
  if (n.truncated !== undefined) state.truncated = n.truncated;
  if (n.items !== undefined) state.items = n.items;
}

const SALT_RE = /^[0-9a-f]{64}$/;

function readSalt(path: string): string | null {
  try {
    const v = readFileSync(path, "utf8").trim();
    return SALT_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * The machine's fingerprint salt. A new one is published atomically (link of a
 * fully written 600 file), so when two servers start together the loser reads
 * the winner's salt instead of overwriting it. Throws when it cannot be stored.
 */
export function loadSalt(path: string, generate: () => string = () => randomBytes(32).toString("hex")): string {
  const existing = readSalt(path);
  if (existing) {
    try {
      chmodSync(path, 0o600);
    } catch {
      // not ours to change; still usable
    }
    return existing;
  }
  const salt = generate();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${salt}\n`, { mode: 0o600 });
  try {
    linkSync(tmp, path);
    return salt;
  } catch (err) {
    const winner = readSalt(path);
    if (winner) return winner;
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    renameSync(tmp, path); // a corrupt salt file: replace it
    return salt;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // already linked away or renamed
    }
  }
}

/**
 * Turns telemetry on when the env asks for it: creates the directory (700)
 * and the per-machine salt (600), then makes the instance active. Returns
 * null, with nothing touched, when telemetry is off; null as well when the
 * filesystem refuses, so the server runs on without it.
 */
export function initTelemetry(env: Env, home: string): Telemetry | null {
  const sink = resolveTelemetrySink(env, home);
  if (!sink) return null;
  try {
    // mode applies only to directories created here; an existing one keeps its own.
    if (sink.kind === "daily") {
      mkdirSync(sink.dir, { recursive: true, mode: 0o700 });
    } else {
      mkdirSync(dirname(sink.path), { recursive: true, mode: 0o700 });
      let isFile: boolean | null = null;
      try {
        isFile = statSync(sink.path).isFile();
      } catch {
        // created on the first write, with mode 600
      }
      if (isFile === false) return null; // a directory, FIFO or device would block or fail
      if (isFile) {
        try {
          chmodSync(sink.path, 0o600); // logs from before 0.7.2 were created 644
        } catch {
          // not ours to change
        }
      }
    }
  } catch {
    return null;
  }
  let salt: string;
  try {
    salt = loadSalt(join(stateDir(env, home), "telemetry-salt"));
  } catch {
    // No place to keep a salt: fingerprints stay consistent within this process only.
    salt = randomBytes(32).toString("hex");
  }
  const t = new Telemetry({ sink, salt });
  setTelemetry(t);
  return t;
}
