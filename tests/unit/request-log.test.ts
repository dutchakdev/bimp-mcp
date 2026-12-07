import { describe, it, expect } from "vitest";
import { existsSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarize, logRequest, redactParams, type LogEntry } from "../../src/request-log.js";

function line(e: Partial<LogEntry>): string {
  const full: LogEntry = {
    ts: "2026-06-23T00:00:00.000Z", method: "POST", path: "/x",
    params: "{}", status: 200, latencyMs: 100, bytes: 10, ...e,
  };
  return JSON.stringify(full);
}

describe("summarize", () => {
  it("groups by path with percentiles, bytes, error counts", () => {
    const rows = summarize([
      line({ path: "/a", latencyMs: 100, bytes: 10, status: 200 }),
      line({ path: "/a", latencyMs: 300, bytes: 20, status: 500 }),
      line({ path: "/b", latencyMs: 50, bytes: 5, status: 200 }),
    ]);
    const a = rows.find((r) => r.path === "/a")!;
    expect(a.calls).toBe(2);
    expect(a.totalBytes).toBe(30);
    expect(a.errors).toBe(1);
    expect(a.p50).toBeGreaterThanOrEqual(100);
    expect(rows.find((r) => r.path === "/b")!.calls).toBe(1);
  });

  it("ignores malformed lines", () => {
    const rows = summarize(["not json", "", line({ path: "/a" })]);
    expect(rows).toHaveLength(1);
  });
});

describe("logRequest (disabled by default)", () => {
  const entry: LogEntry = {
    ts: "2026-06-23T00:00:00.000Z", method: "POST", path: "/x",
    params: "{}", status: 200, latencyMs: 1, bytes: 1,
  };

  it("writes nothing and never throws when BIMP_MCP_LOG_FILE is unset", () => {
    const saved = process.env.BIMP_MCP_LOG_FILE;
    const probe = join(tmpdir(), `bimp-telemetry-off-${process.pid}.jsonl`);
    try { rmSync(probe); } catch { /* not there */ }
    delete process.env.BIMP_MCP_LOG_FILE;

    expect(() => logRequest(entry)).not.toThrow();
    expect(existsSync(probe)).toBe(false); // nothing written anywhere by default

    if (saved === undefined) delete process.env.BIMP_MCP_LOG_FILE;
    else process.env.BIMP_MCP_LOG_FILE = saved;
  });

  it("writes a JSONL line only after BIMP_MCP_LOG_FILE is explicitly set", () => {
    const saved = process.env.BIMP_MCP_LOG_FILE;
    const file = join(tmpdir(), `bimp-telemetry-on-${process.pid}.jsonl`);
    try { rmSync(file); } catch { /* not there */ }
    process.env.BIMP_MCP_LOG_FILE = file;

    logRequest(entry);
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf-8").trim()).path).toBe("/x");

    rmSync(file);
    if (saved === undefined) delete process.env.BIMP_MCP_LOG_FILE;
    else process.env.BIMP_MCP_LOG_FILE = saved;
  });
});

describe("redactParams", () => {
  it("redactParams hides nested secrets (Review Focus 5)", () => {
    expect(
      redactParams({
        url: "u",
        secret: "s",
        extraHeaders: { X: "y" },
        items: [{ password: "p", name: "n" }],
        accessToken: "t",
      })
    ).toEqual({
      url: "u",
      secret: "***",
      extraHeaders: "***",
      items: [{ password: "***", name: "n" }],
      accessToken: "***",
    });
  });

  it("passes primitives and null through", () => {
    expect(redactParams(null)).toBeNull();
    expect(redactParams(5)).toBe(5);
  });
});
