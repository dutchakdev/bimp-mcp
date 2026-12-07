import { describe, it, expect } from "vitest";
import {
  mergeSpecs,
  extractSpecFromDocsHtml,
  diffSpecs,
  renderDiffMarkdown,
} from "../../src/spec-sync.js";
import { loadSpec, type OpenAPISpec } from "../../src/spec-loader.js";
import { generateTools } from "../../src/tool-generator.js";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function dummyPaths(n: number): Record<string, unknown> {
  const paths: Record<string, unknown> = {};
  for (let i = 0; i < n; i++) paths[`/org2/dummy${i}/api-read`] = { post: { summary: "d" } };
  return paths;
}

function html(spec: unknown): string {
  return `<html><body><script id="api-reference" type="application/json" data-configuration="{&quot;spec&quot;:{}}">${JSON.stringify(spec)}</script></body></html>`;
}

function op(summary: string, reqProps?: unknown) {
  return {
    summary,
    ...(reqProps
      ? { requestBody: { content: { "application/json": { schema: reqProps } } } }
      : {}),
  };
}

describe("extractSpecFromDocsHtml", () => {
  it("parses the embedded script", () => {
    const spec = extractSpecFromDocsHtml(html({ openapi: "3.1.0", paths: dummyPaths(101) }));
    expect(spec.openapi).toBe("3.1.0");
  });

  it("throws when the script tag is missing", () => {
    expect(() => extractSpecFromDocsHtml("<html></html>")).toThrow(/api-reference script not found/);
  });

  it("rejects a spec with <=100 paths", () => {
    expect(() =>
      extractSpecFromDocsHtml(html({ openapi: "3.1.0", paths: dummyPaths(100) }))
    ).toThrow(/Unexpected spec/);
  });
});

describe("mergeSpecs", () => {
  it("overlay adds private ops and wins on conflict", () => {
    const upstream = { openapi: "3.1.0", paths: { "/org2/contracts/read": { post: op("up") } } } as unknown as OpenAPISpec;
    const overlay = {
      paths: {
        "/org2/contracts/read": { post: op("ours") },
        "/org2/projects/readDocuments": { post: op("docs") },
      },
    } as unknown as { paths: OpenAPISpec["paths"] };
    const { spec, shadowed } = mergeSpecs(upstream, overlay);
    expect(spec.paths["/org2/contracts/read"].post.summary).toBe("ours");
    expect(spec.paths["/org2/projects/readDocuments"].post).toBeDefined();
    expect(shadowed).toEqual(["POST /org2/contracts/read"]);
  });
});

describe("diffSpecs", () => {
  const prev = {
    paths: {
      A: { post: op("a", { type: "object", properties: { id: { type: "string" } } }) },
      B: { post: op("b") },
    },
  } as unknown as OpenAPISpec;
  const next = {
    paths: {
      A: {
        post: op("a", {
          allOf: [
            { type: "object", properties: { id: { type: "string" } } },
            { type: "object", properties: { period: { type: "string" } } },
          ],
        }),
      },
      C: { post: op("c") },
    },
  } as unknown as OpenAPISpec;

  it("reports added, removed and changed fields", () => {
    const d = diffSpecs(prev, next);
    expect(d.added).toEqual(["POST C"]);
    expect(d.removed).toEqual(["POST B"]);
    expect(d.changed[0].op).toBe("POST A");
    expect(d.changed[0].addedFields).toContain("req:period");
  });

  it("renderDiffMarkdown first line", () => {
    const md = renderDiffMarkdown(diffSpecs(prev, next));
    expect(md.split("\n")[0]).toBe("+1 new, −1 removed, 1 changed");
  });
});

describe("real overlay", () => {
  it("loadSpec exposes the private ops as tools with correct access", () => {
    const { spec } = loadSpec(ROOT);
    const tools = generateTools(spec);
    const access = (name: string) => tools.find((t) => t.name === name)?.metadata.access;
    expect(access("bimp_contracts_read")).toBe("read");
    expect(access("bimp_contracts_upsert")).toBe("write");
    expect(access("bimp_projects_readDocuments")).toBe("read");
    for (const [p, m] of [
      ["/org2/contracts/read", "post"],
      ["/org2/contracts/upsert", "post"],
      ["/org2/projects/readDocuments", "post"],
    ]) {
      expect((spec.paths[p][m] as Record<string, unknown>)["x-bimp-private"]).toBe(true);
    }
  });

  it("overlay ops are never reported as removed against upstream", () => {
    const upstream = JSON.parse(
      readFileSync(resolve(ROOT, "bimp-api.json"), "utf-8")
    ) as OpenAPISpec;
    const diff = diffSpecs(upstream, loadSpec(ROOT).spec);
    expect(diff.removed).toEqual([]);
    expect(diff.added).toEqual(
      expect.arrayContaining([
        "POST /org2/contracts/read",
        "POST /org2/contracts/upsert",
        "POST /org2/projects/readDocuments",
      ])
    );
  });
});
