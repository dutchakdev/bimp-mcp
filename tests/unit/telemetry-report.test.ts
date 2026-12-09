import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildReport, parseEvents, readEventFiles, renderReport } from "../../src/telemetry-report.js";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

const session = (id: string, ts: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    v: 2, ev: "session", ts, session: id, server: "0.7.2",
    client: { name: "claude-code", version: "2.1.0" }, auth: "service",
    writeSplit: true, readOnly: false, tools: 15, node: "v22", platform: "darwin", host: "m1",
    ...over,
  });

let n = 0;
const tool = (id: string, ts: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    v: 2, ev: "tool", ts, session: id, tool: "bimp_api", op: "bimp_salesInvoice_readList",
    args: {}, fp: "aaaa", durationMs: 100, ok: true, outChars: 400, requests: 1, retries: 0,
    refreshes: 0, bimpMs: 90, authMs: 5, bimpBytes: 1000, call: `c${n++}`,
    ...over,
  });

const request = (id: string | null, ts: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    v: 2, ev: "request", ts, session: id ?? S1, call: null, method: "POST",
    path: "/org2/salesInvoice/api-readList", params: {}, status: 200, latencyMs: 100,
    authMs: 10, bytes: 1_000_000, attempts: 1, refreshed: false,
    ...over,
  });

const v1 = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    ts: "2026-06-23T00:00:00.000Z", method: "POST", path: "/org2/old/api-readList",
    params: "{}", status: 200, latencyMs: 50, bytes: 10, ...over,
  });

describe("parseEvents", () => {
  it("ignores foreign JSONL and v2 lines without a version or time", () => {
    const events = parseEvents([
      JSON.stringify({ path: "/health" }),
      JSON.stringify({ ts: "2026-01-01T00:00:00Z", path: "/x", level: "info", msg: "hi" }),
      JSON.stringify({ ev: "tool", ts: "2026-12-09T10:00:00Z", session: S1, tool: "bimp_api" }),
      JSON.stringify({ v: 2, ev: "tool", session: S1, tool: "bimp_api", durationMs: 1, ok: true, outChars: 1, requests: 0 }),
      v1(),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ path: "/org2/old/api-readList" });
  });

  it("skips malformed lines and turns v1 lines into request events", () => {
    const events = parseEvents([
      "not json",
      "",
      '{"v":2,"ev":"tool"',
      "[1,2]",
      JSON.stringify({ v: 2, ev: "weird", ts: "x", session: S1 }),
      tool(S1, "2026-12-09T10:00:00Z"),
      v1(),
    ]);
    expect(events.map((e) => e.ev)).toEqual(["tool", "request"]);
    expect(events[1]).toMatchObject({ ev: "request", path: "/org2/old/api-readList", latencyMs: 50 });
  });
});

describe("buildReport", () => {
  it("joins sessions across files", () => {
    // Session starts before midnight (file of day 1); its tools land in the next day's file.
    const day1 = parseEvents([session(S1, "2026-12-08T23:59:00Z")]);
    const day2 = parseEvents([
      tool(S1, "2026-12-09T00:01:00Z"),
      tool(S1, "2026-12-09T00:02:00Z", { tool: "bimp_fetch_all", op: "bimp_x_readList" }),
      session(S2, "2026-12-09T08:00:00Z", { client: { name: "codex", version: "0.9" }, host: "m4" }),
      tool(S2, "2026-12-09T08:01:00Z"),
    ]);
    const r = buildReport([...day1, ...day2], { files: 2 });
    expect(r.overview).toMatchObject({
      files: 2,
      sessions: 2,
      toolCalls: 3,
      from: "2026-12-08T23:59:00Z",
      to: "2026-12-09T08:01:00Z",
    });
    expect(r.overview.machines.sort()).toEqual(["m1", "m4"]);
    expect(r.overview.servers).toEqual(["0.7.2"]);
    const clients = Object.fromEntries(r.overview.clients.map((c) => [c.client, c]));
    expect(clients["claude-code@2.1.0"]).toMatchObject({ sessions: 1, toolCalls: 2 });
    expect(clients["codex@0.9"]).toMatchObject({ sessions: 1, toolCalls: 1 });
  });

  it("ranks tools by estimated tokens (chars / 4)", () => {
    const r = buildReport(
      parseEvents([
        tool(S1, "2026-12-09T10:00:00Z", { outChars: 4002, truncated: { total: 9, returned: 3 } }),
        tool(S1, "2026-12-09T10:01:00Z", { outChars: 2, ok: false, error: "bimp_4xx", fp: "b" }),
        tool(S1, "2026-12-09T10:02:00Z", { tool: "bimp_api_schema", op: undefined, outChars: 40, requests: 0, fp: "c" }),
      ])
    );
    expect(r.tools[0]).toMatchObject({
      tool: "bimp_api bimp_salesInvoice_readList",
      calls: 2,
      tokens: 1001,
      truncatedPct: 50,
      errorPct: 50,
      requestsPerCall: 1,
    });
    expect(r.tools[1]).toMatchObject({ tool: "bimp_api_schema", calls: 1, tokens: 10 });
  });

  it("counts repeated identical calls per session", () => {
    const r = buildReport(
      parseEvents([
        tool(S1, "2026-12-09T10:00:00Z"),
        tool(S1, "2026-12-09T10:01:00Z"),
        tool(S1, "2026-12-09T10:02:00Z"),
        tool(S2, "2026-12-09T10:03:00Z"), // same fp, other session: not a repeat
        tool(S1, "2026-12-09T10:04:00Z", { fp: "other" }),
      ])
    );
    expect(r.repeated).toEqual([
      { tool: "bimp_api bimp_salesInvoice_readList", groups: 1, extraCalls: 2, extraTokens: 200 },
    ]);
  });

  it("groups errors by kind and lists unknown tool names", () => {
    const r = buildReport(
      parseEvents([
        tool(S1, "2026-12-09T10:00:00Z", { ok: false, error: "unknown_tool", tool: "bimp_salesInvoice_list", op: undefined }),
        tool(S1, "2026-12-09T10:01:00Z", { ok: false, error: "unknown_tool", tool: "bimp_api", op: "bimp_foo_read" }),
        tool(S1, "2026-12-09T10:02:00Z", { ok: false, error: "unknown_tool", tool: "bimp_salesInvoice_list", op: undefined }),
        tool(S1, "2026-12-09T10:03:00Z", { ok: false, error: "auth" }),
      ])
    );
    expect(r.errors[0]).toMatchObject({ kind: "unknown_tool", count: 3 });
    expect(r.errors[1]).toMatchObject({ kind: "auth", count: 1 });
    expect(r.unknownTools).toEqual([
      { name: "bimp_salesInvoice_list", count: 2 },
      { name: "bimp_foo_read", count: 1 },
    ]);
  });

  it("summarises BIMP endpoints, v1 lines included", () => {
    const r = buildReport(
      parseEvents([
        request(S1, "2026-12-09T10:00:00Z", { latencyMs: 100, authMs: 10 }),
        request(S1, "2026-12-09T10:00:01Z", { latencyMs: 300, authMs: 30, attempts: 3, status: 429, throttled: 3 }),
        request(S1, "2026-12-09T10:00:02Z", { status: 0, error: "transport", bytes: 0 }),
        v1(),
      ])
    );
    const inv = r.endpoints.find((e) => e.path === "/org2/salesInvoice/api-readList")!;
    expect(inv).toMatchObject({ method: "POST", calls: 3, retries: 2, http429: 3, errors: 2, mb: 2 });
    expect(inv.p95Ms).toBe(300);
    expect(inv.p50AuthMs).toBe(10);
    expect(r.endpoints.find((e) => e.path === "/org2/old/api-readList")).toMatchObject({ calls: 1 });
  });

  it("counts tool chains within a session in time order", () => {
    const r = buildReport(
      parseEvents([
        tool(S1, "2026-12-09T10:01:00Z", { tool: "bimp_fetch_all", op: "bimp_x_readList" }),
        tool(S1, "2026-12-09T10:00:00Z", { tool: "bimp_api_schema", op: undefined }),
        tool(S2, "2026-12-09T10:00:30Z", { tool: "bimp_api_schema", op: undefined }),
        tool(S2, "2026-12-09T10:00:40Z", { tool: "bimp_fetch_all", op: "bimp_x_readList" }),
        tool(S2, "2026-12-09T10:00:50Z", { tool: "bimp_api_schema", op: undefined }),
      ])
    );
    expect(r.chains[0]).toEqual({ chain: "bimp_api_schema → bimp_fetch_all bimp_x_readList", count: 2 });
    expect(r.chains).toHaveLength(2);
  });

  it("renderReport contains every section heading", () => {
    const md = renderReport(buildReport(parseEvents([session(S1, "2026-12-09T10:00:00Z"), tool(S1, "2026-12-09T10:01:00Z")])));
    for (const h of [
      "# bimp-mcp telemetry report",
      "## Overview",
      "## Tools by context cost",
      "## Errors by kind",
      "## Repeated identical calls",
      "## BIMP endpoints",
      "## Tool chains",
      "## Unknown tool names",
    ]) {
      expect(md).toContain(h);
    }
    expect(md).toContain("chars / 4");
  });
});

describe("readEventFiles and the CLI", () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it("skips malformed lines and non-jsonl files", () => {
    dir = mkdtempSync(join(tmpdir(), "bimp-report-"));
    writeFileSync(join(dir, "m1-2026-12-09.jsonl"), `${session(S1, "2026-12-09T10:00:00Z")}\ngarbage\n${tool(S1, "2026-12-09T10:01:00Z")}\n{"half":`);
    writeFileSync(join(dir, "notes.txt"), tool(S1, "2026-12-09T10:02:00Z"));
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "deep.jsonl"), tool(S1, "2026-12-09T10:03:00Z"));
    const { events, files, missing } = readEventFiles([dir, join(dir, "absent.jsonl")]);
    expect(files).toBe(1);
    expect(missing).toEqual([join(dir, "absent.jsonl")]);
    expect(events.map((e) => e.ev)).toEqual(["session", "tool"]);
  });

  it("without paths reads the directory configured in bimp.env", () => {
    dir = mkdtempSync(join(tmpdir(), "bimp-report-"));
    const telDir = join(dir, "custom-tel");
    mkdirSync(telDir);
    writeFileSync(join(telDir, "m1-2026-12-09.jsonl"), `${session(S1, "2026-12-09T10:00:00Z")}\n${tool(S1, "2026-12-09T10:01:00Z")}\n`);
    mkdirSync(join(dir, "config", "bimp-mcp"), { recursive: true });
    writeFileSync(join(dir, "config", "bimp-mcp", "bimp.env"), "BIMP_MCP_TELEMETRY_DIR=~/custom-tel\n");
    const root = resolve(__dirname, "../..");
    const env: Record<string, string | undefined> = { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state") };
    for (const k of ["BIMP_MCP_TELEMETRY_DIR", "BIMP_MCP_LOG_FILE", "BIMP_MCP_ENV_FILE", "BIMP_AUTH_KEY", "BIMP_EMAIL"]) delete env[k];
    const out = execFileSync(process.execPath, ["--import", "tsx", "src/telemetry-report-cli.ts", "--json"], {
      cwd: root,
      encoding: "utf8",
      env,
    });
    expect(JSON.parse(out).overview.toolCalls).toBe(1);
  });

  it("reads a file named twice (directory and LOG_FILE inside it) once", () => {
    dir = mkdtempSync(join(tmpdir(), "bimp-report-"));
    const file = join(dir, "all.jsonl");
    writeFileSync(file, `${tool(S1, "2026-12-09T10:01:00Z")}\n`);
    const { events, files } = readEventFiles([dir, file, join(dir, ".", "all.jsonl")]);
    expect(files).toBe(1);
    expect(events).toHaveLength(1);
  });

  it("reads a file with more lines than a spread call allows", () => {
    dir = mkdtempSync(join(tmpdir(), "bimp-report-"));
    const line = JSON.stringify({ ts: "2026-12-09T10:00:00Z", method: "POST", path: "/x", status: 200, latencyMs: 1, bytes: 1 });
    writeFileSync(join(dir, "big.jsonl"), `${Array.from({ length: 150_000 }, () => line).join("\n")}\n`);
    const { events, files, missing } = readEventFiles([dir]);
    expect(missing).toEqual([]);
    expect(files).toBe(1);
    expect(events).toHaveLength(150_000);
  });

  it("prints the markdown report for a directory", () => {
    dir = mkdtempSync(join(tmpdir(), "bimp-report-"));
    writeFileSync(join(dir, "m1-2026-12-09.jsonl"), `${session(S1, "2026-12-09T10:00:00Z")}\n${tool(S1, "2026-12-09T10:01:00Z")}\n`);
    const root = resolve(__dirname, "../..");
    const out = execFileSync(process.execPath, ["--import", "tsx", "src/telemetry-report-cli.ts", dir], {
      cwd: root,
      encoding: "utf8",
    });
    expect(out).toContain("## Overview");
    expect(out).toContain("claude-code@2.1.0");
    const json = execFileSync(
      process.execPath,
      ["--import", "tsx", "src/telemetry-report-cli.ts", "--json", "--top", "1", dir],
      { cwd: root, encoding: "utf8" }
    );
    expect(JSON.parse(json).overview.toolCalls).toBe(1);
  });
});
