import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractSpecFromDocsHtml,
  diffSpecs,
  renderDiffMarkdown,
} from "../src/spec-sync.js";
import type { OpenAPISpec } from "../src/spec-loader.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const specPath = resolve(root, "bimp-api.json");
const check = process.argv.includes("--check");

const baseUrl = process.env.BIMP_BASE_URL ?? "https://app.bimpsoft.com";
const FETCH_TIMEOUT_MS = 60_000;

// Exit codes: 0 = no drift (or spec written), 1 = drift (--check only),
// 2 = could not compare (network, HTTP, timeout or parse error).
function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

let next: OpenAPISpec;
let prev: OpenAPISpec;
try {
  const res = await fetch(`${baseUrl}/docs`, {
    headers: { "User-Agent": "bimp-mcp-spec-sync" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) fail(`Failed to fetch ${baseUrl}/docs: HTTP ${res.status}`);
  next = extractSpecFromDocsHtml(await res.text());
  prev = JSON.parse(readFileSync(specPath, "utf-8")) as OpenAPISpec;
} catch (error) {
  fail(`Failed to load the spec from ${baseUrl}/docs: ${error instanceof Error ? error.message : String(error)}`);
}

const diff = diffSpecs(prev, next);
console.log(renderDiffMarkdown(diff));

if (check) {
  const drift = diff.added.length + diff.removed.length + diff.changed.length > 0;
  process.exit(drift ? 1 : 0);
}
writeFileSync(specPath, JSON.stringify(next, null, 2) + "\n");
