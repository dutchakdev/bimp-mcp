#!/usr/bin/env node
/**
 * bimp-mcp-telemetry [--json] [--top N] [paths…]
 *
 * Reads telemetry files or directories (`*.jsonl`, one level deep) from one or
 * several machines and prints a markdown report (or JSON with --json).
 * Without paths it reads this machine's telemetry directory.
 */
import { homedir } from "node:os";
import { buildReport, readEventFiles, renderReport } from "./telemetry-report.js";
import { telemetryDir } from "./telemetry.js";

const USAGE = "usage: bimp-mcp-telemetry [--json] [--top N] [file-or-dir ...]";

function main(argv: string[]): number {
  let json = false;
  let top: number | undefined;
  const paths: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--top") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1) {
        console.error(USAGE);
        return 2;
      }
      top = n;
    } else if (a === "-h" || a === "--help") {
      console.log(USAGE);
      return 0;
    } else paths.push(a);
  }
  if (paths.length === 0) {
    paths.push(telemetryDir(process.env, homedir()));
    if (process.env.BIMP_MCP_LOG_FILE?.trim()) paths.push(process.env.BIMP_MCP_LOG_FILE.trim());
  }

  const { events, files, missing } = readEventFiles(paths);
  for (const m of missing) console.error(`bimp-mcp-telemetry: cannot read ${m}`);
  if (events.length === 0) {
    console.error(`bimp-mcp-telemetry: no telemetry events in ${paths.join(", ")}`);
    return missing.length === paths.length ? 1 : 0;
  }
  const report = buildReport(events, { top, files });
  console.log(json ? JSON.stringify(report, null, 2) : renderReport(report));
  return 0;
}

process.exitCode = main(process.argv.slice(2));
