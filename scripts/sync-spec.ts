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
const res = await fetch(`${baseUrl}/docs`, {
  headers: { "User-Agent": "bimp-mcp-spec-sync" },
});
if (!res.ok) {
  console.error(`Failed to fetch ${baseUrl}/docs: HTTP ${res.status}`);
  process.exit(2);
}
const next = extractSpecFromDocsHtml(await res.text());
const prev = JSON.parse(readFileSync(specPath, "utf-8")) as OpenAPISpec;

const diff = diffSpecs(prev, next);
console.log(renderDiffMarkdown(diff));

if (check) {
  const drift = diff.added.length + diff.removed.length + diff.changed.length > 0;
  process.exit(drift ? 1 : 0);
}
writeFileSync(specPath, JSON.stringify(next, null, 2) + "\n");
