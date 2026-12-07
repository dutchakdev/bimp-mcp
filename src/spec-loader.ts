import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { OpenAPISpec } from "./tool-generator.js";
import { mergeSpecs } from "./spec-sync.js";

export type { OpenAPISpec } from "./tool-generator.js";

/** Load the upstream spec (`bimp-api.json`) merged with the private overlay. */
export function loadSpec(rootDir: string): { spec: OpenAPISpec; shadowed: string[] } {
  const upstream = JSON.parse(
    readFileSync(resolve(rootDir, "bimp-api.json"), "utf-8")
  ) as OpenAPISpec;
  const overlay = JSON.parse(
    readFileSync(resolve(rootDir, "bimp-api.overlay.json"), "utf-8")
  ) as { paths: OpenAPISpec["paths"] };
  return mergeSpecs(upstream, overlay);
}
