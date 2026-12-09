import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Telemetry,
  classifyToolError,
  fingerprint,
  getTelemetry,
  initTelemetry,
  loadSalt,
  noteResult,
  recordRequest,
  resolveTelemetrySink,
  setTelemetry,
  shapeOf,
  type RequestRecord,
} from "../../src/telemetry.js";
import { BimpApiError, READ_ONLY_COPY } from "../../src/errors.js";
import { BimpClient, DIRECT_AUTH_MISSING } from "../../src/client.js";
import { trackedToolCall, type ServerContext } from "../../src/server-tools.js";
import type { ToolDefinition } from "../../src/tool-generator.js";
import { summarize } from "../../src/request-log.js";

const UUID = "7f2c1e9a-3b4d-4c5e-8f60-112233445566";
const HOME = "/home/u";

function req(over: Partial<RequestRecord> = {}): RequestRecord {
  return {
    method: "POST",
    path: "/org2/salesInvoice/api-readList",
    params: { count: 100 },
    status: 200,
    latencyMs: 120,
    authMs: 5,
    bytes: 2048,
    attempts: 1,
    refreshed: false,
    throttled: 0,
    ...over,
  };
}

function capture() {
  const lines: Array<{ path: string; event: Record<string, unknown> }> = [];
  const write = (path: string, line: string) => lines.push({ path, event: JSON.parse(line) });
  return { lines, write };
}

const ok = (text: string) => ({ content: [{ type: "text", text }] });

afterEach(() => setTelemetry(null));

describe("resolveTelemetrySink", () => {
  it("is off by default", () => {
    expect(resolveTelemetrySink({}, HOME)).toBeNull();
    expect(resolveTelemetrySink({ BIMP_MCP_TELEMETRY: "off" }, HOME)).toBeNull();
    expect(resolveTelemetrySink({ BIMP_MCP_TELEMETRY: "" }, HOME)).toBeNull();
  });

  it("turns on with on / TRUE / 1 / yes into the default state dir", () => {
    for (const v of ["on", "TRUE", "1", " yes "]) {
      expect(resolveTelemetrySink({ BIMP_MCP_TELEMETRY: v }, HOME)).toEqual({
        kind: "daily",
        dir: "/home/u/.local/state/bimp-mcp/telemetry",
      });
    }
  });

  it("prefers BIMP_MCP_TELEMETRY_DIR, then XDG_STATE_HOME", () => {
    expect(
      resolveTelemetrySink({ BIMP_MCP_TELEMETRY: "on", XDG_STATE_HOME: "/xdg" }, HOME)
    ).toEqual({ kind: "daily", dir: "/xdg/bimp-mcp/telemetry" });
    expect(
      resolveTelemetrySink(
        { BIMP_MCP_TELEMETRY: "on", XDG_STATE_HOME: "/xdg", BIMP_MCP_TELEMETRY_DIR: "~/t" },
        HOME
      )
    ).toEqual({ kind: "daily", dir: "/home/u/t" });
  });

  it("BIMP_MCP_LOG_FILE wins and works without BIMP_MCP_TELEMETRY", () => {
    expect(resolveTelemetrySink({ BIMP_MCP_LOG_FILE: "/tmp/x.jsonl" }, HOME)).toEqual({
      kind: "file",
      path: "/tmp/x.jsonl",
    });
    expect(
      resolveTelemetrySink({ BIMP_MCP_LOG_FILE: "/tmp/x.jsonl", BIMP_MCP_TELEMETRY: "on" }, HOME)
    ).toEqual({ kind: "file", path: "/tmp/x.jsonl" });
  });
});

describe("shapeOf", () => {
  it("masks strings and keeps numbers, booleans and null", () => {
    expect(shapeOf({ name: "ТОВ Ромашка", uuid: UUID, count: 100, light: true, x: null })).toEqual({
      name: "<str>",
      uuid: "<uuid>",
      count: 100,
      light: true,
      x: null,
    });
  });

  it("keeps allowlisted keys", () => {
    expect(
      shapeOf({
        tool_name: "bimp_salesInvoice_readList",
        entity: "salesInvoice",
        mode: "abc",
        fields: ["uuid", "name", "article"],
        dateFrom: "2026-01-01",
        params: { tool: "bimp_x", comment: "secret" },
      })
    ).toEqual({
      tool_name: "bimp_salesInvoice_readList",
      entity: "salesInvoice",
      mode: "abc",
      fields: ["uuid", "name", "article"],
      dateFrom: "2026-01-01",
      params: { tool: "bimp_x", comment: "<str>" },
    });
  });

  it("hides secret-looking keys whatever the value", () => {
    expect(shapeOf({ secret: 42, password: "p", extraHeaders: { X: "y" }, url: "u" })).toEqual({
      secret: "<secret>",
      password: "<secret>",
      extraHeaders: "<secret>",
      url: "<str>",
    });
  });

  it("long arrays collapse", () => {
    const uuids = Array.from({ length: 5000 }, () => UUID);
    expect(shapeOf({ uuids })).toEqual({ uuids: { $len: 5000, $of: "<uuid>" } });
    expect(shapeOf([1, 2, 3])).toEqual([1, 2, 3]);
    expect(shapeOf([{ a: "x" }, {}, {}, {}])).toEqual({ $len: 4, $of: { a: "<str>" } });
    expect(JSON.stringify(shapeOf({ uuids })).length).toBeLessThan(60);
  });
});

describe("fingerprint", () => {
  it("is stable across key order, salted, 16 hex chars", () => {
    const a = fingerprint({ b: 1, a: { y: [1, 2], x: "s" } }, "salt");
    const b = fingerprint({ a: { x: "s", y: [1, 2] }, b: 1 }, "salt");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint({ b: 1 }, "other")).not.toBe(fingerprint({ b: 1 }, "salt"));
    expect(fingerprint({ b: 2 }, "salt")).not.toBe(fingerprint({ b: 1 }, "salt"));
  });
});

describe("classifyToolError", () => {
  it("maps the server's real error copies", () => {
    expect(classifyToolError("Unknown tool: bimp_x. Use bimp_api_schema with entity to list operations.")).toBe(
      "unknown_tool"
    );
    expect(classifyToolError("Unknown entity: foo.")).toBe("unknown_tool");
    expect(classifyToolError(READ_ONLY_COPY)).toBe("read_only");
    expect(classifyToolError(`Error: bimp_x_create is not a read operation. ${READ_ONLY_COPY}`)).toBe("read_only");
    expect(classifyToolError("bimp_salesInvoice_create is a write operation. Use bimp_api_write.")).toBe(
      "write_route"
    );
    expect(classifyToolError("Error: bimp_x_create is not a read operation. Use bimp_api_write for write operations.")).toBe(
      "write_route"
    );
    expect(
      classifyToolError(new BimpApiError(422, "POST", "/org2/x/api-create", [], [], "bad").message)
    ).toBe("bimp_4xx");
    expect(classifyToolError("BIMP 503 POST /org2/x/api-readList: down")).toBe("bimp_5xx");
    expect(classifyToolError(`Error: ${DIRECT_AUTH_MISSING}`)).toBe("auth");
    expect(classifyToolError("Error: BIMP auth service error: 403 on GET /v1/token")).toBe("auth");
    expect(classifyToolError("Error: BIMP login failed: check BIMP_EMAIL/BIMP_PASSWORD")).toBe("auth");
    expect(classifyToolError("Error: fetch failed")).toBe("transport");
    expect(classifyToolError("Error: something odd")).toBe("other");
  });
});

describe("Telemetry", () => {
  const now = () => new Date("2026-12-09T10:00:00.000Z");

  it("runTool writes one tool event with counters", async () => {
    const { lines, write } = capture();
    const t = new Telemetry({ sink: { kind: "daily", dir: "/d" }, salt: "s", host: "m1", now, write });
    setTelemetry(t);
    const args = { tool_name: "bimp_salesInvoice_readList", params: { count: 100, comment: "x" } };
    const res = await t.runTool("bimp_api", args, async () => {
      recordRequest(req());
      recordRequest(req({ attempts: 3, refreshed: true, latencyMs: 80, authMs: 7, bytes: 1000 }));
      noteResult({ truncated: { total: 500, returned: 120 }, items: 500 });
      return ok("abcdef");
    });
    expect(res).toEqual(ok("abcdef"));
    const tools = lines.filter((l) => l.event.ev === "tool");
    const requests = lines.filter((l) => l.event.ev === "request");
    expect(tools).toHaveLength(1);
    expect(requests).toHaveLength(2);
    expect(lines.every((l) => l.path === "/d/m1-2026-12-09.jsonl")).toBe(true);
    const ev = tools[0].event;
    expect(ev).toMatchObject({
      v: 2,
      ev: "tool",
      ts: "2026-12-09T10:00:00.000Z",
      session: t.session,
      tool: "bimp_api",
      op: "bimp_salesInvoice_readList",
      args: { tool_name: "bimp_salesInvoice_readList", params: { count: 100, comment: "<str>" } },
      ok: true,
      outChars: 6,
      truncated: { total: 500, returned: 120 },
      items: 500,
      requests: 2,
      retries: 2,
      refreshes: 1,
      bimpMs: 200,
      authMs: 12,
      bimpBytes: 3048,
    });
    expect(ev.fp).toBe(fingerprint(args, "s"));
    expect(typeof ev.durationMs).toBe("number");
    expect(ev.error).toBeUndefined();
    expect(requests[0].event).toMatchObject({
      v: 2,
      ev: "request",
      call: ev.call,
      method: "POST",
      path: "/org2/salesInvoice/api-readList",
      params: { count: 100 },
      status: 200,
    });
  });

  it("records error kind for isError results and for throws", async () => {
    const { lines, write } = capture();
    const t = new Telemetry({ sink: { kind: "file", path: "/f.jsonl" }, salt: "s", now, write });
    await t.runTool("bimp_api", {}, async () => ({
      content: [{ type: "text", text: "BIMP 404 POST /org2/x/api-read: nope" }],
      isError: true,
    }));
    await expect(
      t.runTool("bimp_fetch_all", { tool: "bimp_x_readList" }, async () => {
        throw new Error("fetch failed");
      })
    ).rejects.toThrow("fetch failed");
    const tools = lines.map((l) => l.event).filter((e) => e.ev === "tool");
    expect(tools[0]).toMatchObject({ ok: false, error: "bimp_4xx" });
    expect(tools[1]).toMatchObject({ ok: false, error: "transport", op: "bimp_x_readList" });
    expect(lines.every((l) => l.path === "/f.jsonl")).toBe(true);
  });

  it("concurrent calls keep their own counters", async () => {
    const { lines, write } = capture();
    const t = new Telemetry({ sink: { kind: "file", path: "/f" }, salt: "s", now, write });
    setTelemetry(t);
    const tick = () => new Promise((r) => setTimeout(r, 1));
    const a = t.runTool("a", {}, async () => {
      for (let i = 0; i < 3; i++) {
        await tick();
        recordRequest(req());
      }
      return ok("a");
    });
    const b = t.runTool("b", {}, async () => {
      await tick();
      recordRequest(req());
      return ok("b");
    });
    await Promise.all([a, b]);
    const tools = Object.fromEntries(
      lines.map((l) => l.event).filter((e) => e.ev === "tool").map((e) => [e.tool, e])
    );
    expect(tools.a.requests).toBe(3);
    expect(tools.b.requests).toBe(1);
    const reqs = lines.map((l) => l.event).filter((e) => e.ev === "request");
    expect(reqs.filter((r) => r.call === tools.a.call)).toHaveLength(3);
    expect(reqs.filter((r) => r.call === tools.b.call)).toHaveLength(1);
  });

  it("write failure never breaks the call", async () => {
    const t = new Telemetry({
      sink: { kind: "file", path: "/f" },
      salt: "s",
      now,
      write: () => {
        throw new Error("ENOSPC");
      },
    });
    setTelemetry(t);
    t.started({ server: "0.7.2", client: null, auth: "direct", writeSplit: true, readOnly: false, tools: 15 });
    const res = await t.runTool("bimp_api", {}, async () => {
      recordRequest(req());
      return ok("fine");
    });
    expect(res).toEqual(ok("fine"));
  });

  it("request outside a call has call null; noteResult outside a call is a no-op", () => {
    const { lines, write } = capture();
    setTelemetry(new Telemetry({ sink: { kind: "file", path: "/f" }, salt: "s", now, write }));
    noteResult({ items: 3 });
    recordRequest(req({ status: 0, error: "transport" }));
    expect(lines).toHaveLength(1);
    expect(lines[0].event).toMatchObject({ ev: "request", call: null, status: 0, error: "transport" });
  });

  it("started() writes the session event", () => {
    const { lines, write } = capture();
    const t = new Telemetry({ sink: { kind: "file", path: "/f" }, salt: "s", host: "omarchy", now, write });
    t.started({
      server: "0.7.2",
      client: { name: "claude-code", version: "2.1.0" },
      auth: "service",
      writeSplit: true,
      readOnly: false,
      tools: 15,
    });
    expect(lines[0].event).toEqual({
      v: 2,
      ev: "session",
      ts: "2026-12-09T10:00:00.000Z",
      session: t.session,
      server: "0.7.2",
      client: { name: "claude-code", version: "2.1.0" },
      auth: "service",
      writeSplit: true,
      readOnly: false,
      tools: 15,
      node: process.version,
      platform: process.platform,
      host: "omarchy",
    });
  });

  it("recordRequest and noteResult are no-ops without an active instance", () => {
    expect(getTelemetry()).toBeNull();
    expect(() => recordRequest(req())).not.toThrow();
    expect(() => noteResult({ items: 1 })).not.toThrow();
  });
});

describe("initTelemetry", () => {
  let tmp: string | null = null;
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = null;
  });

  it("returns null and touches nothing when off", () => {
    tmp = mkdtempSync(join(tmpdir(), "bimp-tel-"));
    expect(initTelemetry({ XDG_STATE_HOME: tmp }, tmp)).toBeNull();
    expect(readdirSync(tmp)).toEqual([]);
    expect(getTelemetry()).toBeNull();
  });

  it("creates the dir (700) and salt (600), reuses the salt, sets the active instance", () => {
    tmp = mkdtempSync(join(tmpdir(), "bimp-tel-"));
    const env = { BIMP_MCP_TELEMETRY: "on", XDG_STATE_HOME: tmp };
    const t = initTelemetry(env, tmp);
    expect(t).not.toBeNull();
    expect(getTelemetry()).toBe(t);
    const dir = join(tmp, "bimp-mcp", "telemetry");
    const saltPath = join(tmp, "bimp-mcp", "telemetry-salt");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(saltPath).mode & 0o777).toBe(0o600);
    const salt = readFileSync(saltPath, "utf8").trim();
    expect(salt).toMatch(/^[0-9a-f]{64}$/);
    initTelemetry(env, tmp);
    expect(readFileSync(saltPath, "utf8").trim()).toBe(salt);
  });

  it("returns null when the directory cannot be created", () => {
    tmp = mkdtempSync(join(tmpdir(), "bimp-tel-"));
    const blocker = join(tmp, "file");
    writeFileSync(blocker, "x");
    expect(initTelemetry({ BIMP_MCP_TELEMETRY: "on", BIMP_MCP_TELEMETRY_DIR: join(blocker, "sub"), XDG_STATE_HOME: tmp }, tmp)).toBeNull();
    expect(getTelemetry()).toBeNull();
  });
});

describe("wiring: client and tool calls", () => {
  const mockFetch = vi.fn();
  const PATH = "/org2/salesInvoice/api-readList";
  const okResp = (data: unknown = []) => ({
    ok: true,
    status: 200,
    json: async () => ({ success: true, data }),
  });
  const errResp = (status: number, body = "{}") => ({
    ok: false,
    status,
    headers: { get: () => null },
    text: async () => body,
    json: async () => JSON.parse(body),
  });
  const newClient = () =>
    new BimpClient({ email: "e@x", password: "p", companyCode: "000001", retryBaseMs: 0 });
  const readDef: ToolDefinition = {
    name: "bimp_salesInvoice_readList",
    description: "",
    inputSchema: { type: "object", properties: {} },
    metadata: {
      method: "POST",
      path: PATH,
      tag: "SalesInvoice",
      paginationType: "offset",
      pathParams: [],
      access: "read",
      listShape: "array",
      summary: "",
    },
  };
  let events: Array<Record<string, unknown>>;

  beforeEach(() => {
    vi.stubGlobal("fetch", mockFetch);
    mockFetch.mockReset();
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { accessToken: "at", refreshToken: "rt" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { companyAccessToken: "cat" } }),
      });
    events = [];
    setTelemetry(
      new Telemetry({
        sink: { kind: "file", path: "/f" },
        salt: "s",
        write: (_p, line) => events.push(JSON.parse(line)),
      })
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const requests = () => events.filter((e) => e.ev === "request");

  it("records attempts after a retried 503 and auth time", async () => {
    mockFetch.mockResolvedValueOnce(errResp(503)).mockResolvedValueOnce(okResp());
    await newClient().request("POST", PATH, { count: 5 }, { retry: true });
    expect(requests()).toHaveLength(1);
    const r = requests()[0];
    expect(r).toMatchObject({ method: "POST", path: PATH, status: 200, attempts: 2, refreshed: false });
    expect(r.params).toEqual({ count: 5 });
    expect(typeof r.authMs).toBe("number");
    expect(r.authMs as number).toBeGreaterThanOrEqual(0);
    expect(typeof r.latencyMs).toBe("number");
    expect(r.bytes as number).toBeGreaterThan(0);
  });

  it("counts a 429 that a retry later turned into 200", async () => {
    mockFetch.mockResolvedValueOnce(errResp(429)).mockResolvedValueOnce(okResp());
    await newClient().request("POST", PATH, {}, { retry: true });
    expect(requests()[0]).toMatchObject({ status: 200, attempts: 2, throttled: 1 });
  });

  it("keeps the refresh when the retried request then fails in transport", async () => {
    mockFetch
      .mockResolvedValueOnce(errResp(401, ""))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { accessToken: "at2", refreshToken: "rt2" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { companyAccessToken: "cat2" } }),
      })
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(newClient().request("POST", PATH, {})).rejects.toThrow("fetch failed");
    expect(requests()[0]).toMatchObject({ status: 0, error: "transport", refreshed: true });
  });

  it("records a token refresh after a 401", async () => {
    mockFetch
      .mockResolvedValueOnce(errResp(401, ""))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { accessToken: "at2", refreshToken: "rt2" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { companyAccessToken: "cat2" } }),
      })
      .mockResolvedValueOnce(okResp());
    await newClient().request("POST", PATH, {});
    expect(requests()).toHaveLength(1);
    expect(requests()[0]).toMatchObject({ status: 200, attempts: 1, refreshed: true });
  });

  it("shapes params, hiding secrets", async () => {
    mockFetch.mockResolvedValueOnce(okResp());
    await newClient().request("POST", "/org2/webhook/api-upsert", {
      secret: "s",
      url: "https://hook",
      extraHeaders: { X: "y" },
    });
    expect(requests()[0].params).toEqual({ secret: "<secret>", url: "<str>", extraHeaders: "<secret>" });
  });

  it("records a transport failure as status 0", async () => {
    mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(newClient().request("POST", PATH, {})).rejects.toThrow("fetch failed");
    expect(requests()).toHaveLength(1);
    expect(requests()[0]).toMatchObject({ status: 0, error: "transport", attempts: 1 });
  });

  it("records a BIMP error status", async () => {
    mockFetch.mockResolvedValueOnce(errResp(422, '{"errors":["bad"]}'));
    await expect(newClient().request("POST", PATH, {})).rejects.toThrow("BIMP 422");
    expect(requests()[0]).toMatchObject({ status: 422, attempts: 1 });
  });

  it("trackedToolCall reports truncation and items for an oversized list", async () => {
    const rows = Array.from({ length: 3000 }, (_, i) => ({ uuid: UUID, name: `row ${i} `.repeat(4) }));
    mockFetch.mockResolvedValueOnce(okResp(rows));
    const ctx: ServerContext = {
      client: newClient(),
      tools: [readDef],
      toolMap: new Map([[readDef.name, readDef]]),
      utilities: [],
      readOnly: false,
      writeSplit: true,
    };
    const res = await trackedToolCall(ctx, "bimp_api", {
      tool_name: "bimp_salesInvoice_readList",
      params: { pagination: { offset: 0, count: 100 } },
    });
    expect(res.isError).toBeFalsy();
    const tool = events.find((e) => e.ev === "tool")!;
    expect(tool).toMatchObject({
      tool: "bimp_api",
      op: "bimp_salesInvoice_readList",
      ok: true,
      requests: 1,
      items: 3000,
    });
    const truncated = tool.truncated as { total: number; returned: number };
    expect(truncated.total).toBe(3000);
    expect(truncated.returned).toBeLessThan(3000);
    expect(requests()[0].call).toBe(tool.call);
  });

  it("trackedToolCall calls straight through when telemetry is off", async () => {
    setTelemetry(null);
    const ctx: ServerContext = {
      client: newClient(),
      tools: [],
      toolMap: new Map(),
      utilities: [],
      readOnly: false,
      writeSplit: true,
    };
    const res = await trackedToolCall(ctx, "nope", {});
    expect(res.isError).toBe(true);
    expect(events).toEqual([]);
  });

  it("summarize reads v2 request lines and ignores tool/session lines", () => {
    const lines = [
      JSON.stringify({ v: 2, ev: "session", ts: "t", session: "s", server: "0.7.2" }),
      JSON.stringify({ v: 2, ev: "tool", ts: "t", session: "s", tool: "bimp_api", durationMs: 9 }),
      JSON.stringify({ v: 2, ev: "request", ts: "t", session: "s", call: null, method: "POST", path: "/a", params: {}, status: 200, latencyMs: 100, bytes: 10 }),
      JSON.stringify({ ts: "t", method: "POST", path: "/a", params: "{}", status: 500, latencyMs: 300, bytes: 20 }),
    ];
    const rows = summarize(lines);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ path: "/a", calls: 2, totalBytes: 30, errors: 1 });
  });
});

describe("review fixes", () => {
  it("allowlisted values keep their text only in their expected format", () => {
    expect(
      shapeOf({
        tool_name: "sk-live-0123456789abcdef0123456789abcdef secret",
        tool: "bimp_x_readList",
        entity: "salesInvoice",
        mode: "abc",
        dateFrom: "2026-01-01",
        dateTo: "my password",
        fields: ["Мінімальний_залишок", "sk-live-0123456789abcdef0123456789abcdef0123456789"],
      })
    ).toEqual({
      tool_name: "<str>",
      tool: "bimp_x_readList",
      entity: "salesInvoice",
      mode: "abc",
      dateFrom: "2026-01-01",
      dateTo: "<str>",
      fields: ["Мінімальний_залишок", "<str>"],
    });
  });

  it("tool events never keep an odd tool name or op as text", async () => {
    const { lines, write } = capture();
    const t = new Telemetry({ sink: { kind: "file", path: "/f" }, salt: "s", write });
    await t.runTool("my secret token 123", { tool_name: "not an op name" }, async () => ok("x"));
    expect(lines[0].event).toMatchObject({ tool: "<invalid>", op: "<invalid>" });
  });

  it("classifies the bulk tools' unknown-operation copy", () => {
    expect(classifyToolError("Error: Tool not found: bimp_foo_readList")).toBe("unknown_tool");
  });
});

describe("salt and sink hardening", () => {
  let tmp: string | null = null;
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = null;
  });

  it("a salt published by a concurrent first start wins", () => {
    tmp = mkdtempSync(join(tmpdir(), "bimp-tel-"));
    const path = join(tmp, "bimp-mcp", "telemetry-salt");
    const other = "b".repeat(64);
    const salt = loadSalt(path, () => {
      // Another process publishes its salt while this one is generating.
      mkdirSync(join(tmp!, "bimp-mcp"), { recursive: true });
      writeFileSync(path, `${other}\n`, { mode: 0o600 });
      return "a".repeat(64);
    });
    expect(salt).toBe(other);
    expect(readFileSync(path, "utf8").trim()).toBe(other);
  });

  it("tightens a readable salt to 600", () => {
    tmp = mkdtempSync(join(tmpdir(), "bimp-tel-"));
    const path = join(tmp, "telemetry-salt");
    writeFileSync(path, `${"c".repeat(64)}\n`, { mode: 0o644 });
    chmodSync(path, 0o644);
    expect(loadSalt(path)).toBe("c".repeat(64));
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("keeps logging with a per-process salt when the state dir is not writable", () => {
    tmp = mkdtempSync(join(tmpdir(), "bimp-tel-"));
    const blocker = join(tmp, "state");
    writeFileSync(blocker, "x"); // XDG_STATE_HOME is a file: no salt can be stored
    const file = join(tmp, "log.jsonl");
    const t = initTelemetry({ BIMP_MCP_LOG_FILE: file, XDG_STATE_HOME: blocker }, tmp);
    expect(t).not.toBeNull();
  });

  it("tightens an existing BIMP_MCP_LOG_FILE to 600", () => {
    tmp = mkdtempSync(join(tmpdir(), "bimp-tel-"));
    const file = join(tmp, "old.jsonl");
    writeFileSync(file, "", { mode: 0o644 });
    chmodSync(file, 0o644);
    initTelemetry({ BIMP_MCP_LOG_FILE: file, XDG_STATE_HOME: tmp }, tmp);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("refuses a BIMP_MCP_LOG_FILE that is not a regular file", () => {
    tmp = mkdtempSync(join(tmpdir(), "bimp-tel-"));
    const dir = join(tmp, "a-dir");
    mkdirSync(dir);
    expect(initTelemetry({ BIMP_MCP_LOG_FILE: dir, XDG_STATE_HOME: tmp }, tmp)).toBeNull();
  });
});

describe("re-check fixes", () => {
  let tmp: string | null = null;
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = null;
  });

  it("allowlisted arrays collapse after 3 like any other", () => {
    expect(shapeOf({ fields: ["uuid", "name", "article", "price"] })).toEqual({
      fields: { $len: 4, $of: "uuid" },
    });
    expect(shapeOf({ fields: ["uuid", "name"] })).toEqual({ fields: ["uuid", "name"] });
  });

  it("does not change the mode of a file behind a symlinked BIMP_MCP_LOG_FILE or salt", () => {
    tmp = mkdtempSync(join(tmpdir(), "bimp-tel-"));
    const shared = join(tmp, "shared.jsonl");
    writeFileSync(shared, "");
    chmodSync(shared, 0o644);
    const link = join(tmp, "log.jsonl");
    symlinkSync(shared, link);
    const state = join(tmp, "state");
    mkdirSync(join(state, "bimp-mcp"), { recursive: true });
    const sharedSalt = join(tmp, "shared-salt");
    writeFileSync(sharedSalt, `${"d".repeat(64)}\n`);
    chmodSync(sharedSalt, 0o644);
    symlinkSync(sharedSalt, join(state, "bimp-mcp", "telemetry-salt"));
    expect(initTelemetry({ BIMP_MCP_LOG_FILE: link, XDG_STATE_HOME: state }, tmp)).not.toBeNull();
    expect(statSync(shared).mode & 0o777).toBe(0o644);
    expect(statSync(sharedSalt).mode & 0o777).toBe(0o644);
  });
});
