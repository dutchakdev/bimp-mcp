import { describe, it, expect } from "vitest";
import { summarize } from "../../src/request-log.js";

/** A v1 line, as written before 0.7.2. */
function line(e: Partial<Record<string, unknown>>): string {
  return JSON.stringify({
    ts: "2026-06-23T00:00:00.000Z", method: "POST", path: "/x",
    params: "{}", status: 200, latencyMs: 100, bytes: 10, ...e,
  });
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
