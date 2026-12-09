import { readFileSync } from "node:fs";

/**
 * Per-endpoint roll-up of request lines. Reads both formats: v1 lines from
 * releases before 0.7.2 (`params` as a string) and v2 `ev: "request"` events.
 * Session and tool events carry no `path` and are skipped.
 */
export type RequestLine = { path: string; status: number; latencyMs: number; bytes: number };

export type SummaryRow = {
  path: string; calls: number; p50: number; p95: number;
  totalBytes: number; errors: number;
};

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

export function summarize(lines: string[]): SummaryRow[] {
  const groups = new Map<string, RequestLine[]>();
  for (const raw of lines) {
    if (!raw.trim()) continue;
    let e: RequestLine & { ev?: unknown };
    try { e = JSON.parse(raw) as RequestLine & { ev?: unknown }; } catch { continue; }
    if (!e || typeof e.path !== "string") continue;
    if (e.ev !== undefined && e.ev !== "request") continue;
    if (!groups.has(e.path)) groups.set(e.path, []);
    groups.get(e.path)!.push(e);
  }
  const rows: SummaryRow[] = [];
  for (const [path, entries] of groups) {
    const lat = entries.map((x) => x.latencyMs).sort((a, b) => a - b);
    rows.push({
      path,
      calls: entries.length,
      p50: pct(lat, 50),
      p95: pct(lat, 95),
      totalBytes: entries.reduce((s, x) => s + (x.bytes || 0), 0),
      errors: entries.filter((x) => x.status >= 400).length,
    });
  }
  return rows.sort((a, b) => b.totalBytes - a.totalBytes);
}

export function summarizeFile(file: string): SummaryRow[] {
  return summarize(readFileSync(file, "utf-8").split("\n"));
}
