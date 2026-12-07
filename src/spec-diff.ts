import { normalizeSchema, type OpenAPISpec } from "./tool-generator.js";

export interface SpecDiff {
  added: string[];
  removed: string[];
  changed: Array<{ op: string; addedFields: string[]; removedFields: string[] }>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const METHODS = ["get", "post", "put", "patch", "delete"];

function collectFields(schema: unknown, prefix: string, out: Set<string>): void {
  if (!isObj(schema)) return;
  let node = schema;
  if (node.allOf || node.anyOf || node.oneOf) {
    node = normalizeSchema(node) as unknown as Obj;
  }
  if (isObj(node.items)) {
    collectFields(node.items, `${prefix}[]`, out);
  }
  if (!isObj(node.properties)) return;
  for (const [key, child] of Object.entries(node.properties)) {
    const path = prefix ? `${prefix}.${key}` : key;
    out.add(path);
    collectFields(child, path, out);
  }
}

function opFields(operation: Obj): Set<string> {
  const out = new Set<string>();
  const reqSchema = (operation.requestBody as Obj | undefined)?.content as Obj | undefined;
  const req = (reqSchema?.["application/json"] as Obj | undefined)?.schema;
  const reqFields = new Set<string>();
  collectFields(req, "", reqFields);
  for (const f of reqFields) out.add(`req:${f}`);

  const res = ((operation.responses as Obj | undefined)?.["200"] as Obj | undefined)?.content as
    | Obj
    | undefined;
  const resSchema = (res?.["application/json"] as Obj | undefined)?.schema;
  const resFields = new Set<string>();
  collectFields(resSchema, "", resFields);
  for (const f of resFields) out.add(`res:${f}`);
  return out;
}

function indexOps(spec: OpenAPISpec): Map<string, Obj> {
  const ops = new Map<string, Obj>();
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const method of METHODS) {
      const operation = (item as Obj)[method];
      if (isObj(operation)) ops.set(`${method.toUpperCase()} ${path}`, operation);
    }
  }
  return ops;
}

export function diffSpecs(prev: OpenAPISpec, next: OpenAPISpec): SpecDiff {
  const a = indexOps(prev);
  const b = indexOps(next);
  const diff: SpecDiff = {
    added: [...b.keys()].filter((k) => !a.has(k)).sort(),
    removed: [...a.keys()].filter((k) => !b.has(k)).sort(),
    changed: [],
  };
  for (const [op, nextOp] of [...b.entries()].sort(([x], [y]) => x.localeCompare(y))) {
    const prevOp = a.get(op);
    if (!prevOp) continue;
    const before = opFields(prevOp);
    const after = opFields(nextOp);
    const addedFields = [...after].filter((f) => !before.has(f)).sort();
    const removedFields = [...before].filter((f) => !after.has(f)).sort();
    if (addedFields.length > 0 || removedFields.length > 0) {
      diff.changed.push({ op, addedFields, removedFields });
    }
  }
  return diff;
}

export function renderDiffMarkdown(diff: SpecDiff): string {
  const lines = [
    `+${diff.added.length} new, −${diff.removed.length} removed, ${diff.changed.length} changed`,
  ];
  if (diff.added.length > 0) {
    lines.push("", "## New operations", ...diff.added.map((o) => `- ${o}`));
  }
  if (diff.removed.length > 0) {
    lines.push("", "## Removed operations", ...diff.removed.map((o) => `- ${o}`));
  }
  if (diff.changed.length > 0) {
    lines.push("", "## Changed operations");
    for (const c of diff.changed) {
      lines.push(`- ${c.op}`);
      for (const f of c.addedFields) lines.push(`  - + ${f}`);
      for (const f of c.removedFields) lines.push(`  - − ${f}`);
    }
  }
  return lines.join("\n");
}
