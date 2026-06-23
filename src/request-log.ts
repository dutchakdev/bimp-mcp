import { appendFileSync, readFileSync } from "node:fs";

export type LogEntry = {
  ts: string; method: string; path: string; params: string;
  status: number; latencyMs: number; bytes: number;
};

export type SummaryRow = {
  path: string; calls: number; p50: number; p95: number;
  totalBytes: number; errors: number;
};

export function logRequest(entry: LogEntry): void {
  const file = process.env.BIMP_MCP_LOG_FILE;
  if (!file) return;
  try {
    appendFileSync(file, JSON.stringify(entry) + "\n");
  } catch {
    // telemetry must never break the request path
  }
}

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

export function summarize(lines: string[]): SummaryRow[] {
  const groups = new Map<string, LogEntry[]>();
  for (const raw of lines) {
    if (!raw.trim()) continue;
    let e: LogEntry;
    try { e = JSON.parse(raw) as LogEntry; } catch { continue; }
    if (!e || typeof e.path !== "string") continue;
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
