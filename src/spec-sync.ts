import type { OpenAPISpec } from "./tool-generator.js";

export { diffSpecs, renderDiffMarkdown, type SpecDiff } from "./spec-diff.js";

const METHODS = ["get", "post", "put", "patch", "delete"];

/** Overlay wins per path + method. `shadowed` lists upstream ops it replaced. */
export function mergeSpecs(
  upstream: OpenAPISpec,
  overlay: { paths: OpenAPISpec["paths"] }
): { spec: OpenAPISpec; shadowed: string[] } {
  const paths: OpenAPISpec["paths"] = { ...upstream.paths };
  const shadowed: string[] = [];
  for (const [path, item] of Object.entries(overlay.paths)) {
    const merged = { ...(paths[path] ?? {}) };
    for (const method of Object.keys(item)) {
      if (merged[method] && METHODS.includes(method)) {
        shadowed.push(`${method.toUpperCase()} ${path}`);
      }
      merged[method] = item[method];
    }
    paths[path] = merged;
  }
  return { spec: { ...upstream, paths }, shadowed };
}

/** Extract the OpenAPI spec embedded in the BIMP docs page. */
export function extractSpecFromDocsHtml(html: string): OpenAPISpec {
  const match = html.match(
    /<script\b[^>]*\bid="api-reference"[^>]*>([\s\S]*?)<\/script>/
  );
  if (!match) throw new Error("api-reference script not found");
  const spec = JSON.parse(match[1]) as OpenAPISpec;
  const pathCount = Object.keys(spec.paths ?? {}).length;
  if (typeof spec.openapi !== "string" || !spec.openapi.startsWith("3.") || pathCount <= 100) {
    throw new Error(
      `Unexpected spec: openapi=${String(spec.openapi)}, paths=${pathCount}`
    );
  }
  return spec;
}
