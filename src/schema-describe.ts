import { stripHtml } from "./tool-generator.js";
import type { Access, ListShape, ToolDefinition, ToolMetadata } from "./tool-generator.js";

export interface ParamDoc {
  name: string;
  type: string;
  required: boolean;
  enum?: Array<string | number>;
  description?: string;
  children?: ParamDoc[];
}

export interface OperationDescription {
  tool: string;
  method: string;
  path: string;
  access: Access;
  summary: string;
  pagination: ToolMetadata["paginationType"];
  listShape: ListShape;
  params: ParamDoc[];
  response: string[];
}

type Obj = Record<string, unknown>;

const MAX_PARAM_DEPTH = 3;
const MAX_RESPONSE_DEPTH = 2;
const MAX_DESCRIPTION = 120;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cap(text: string): string {
  const clean = stripHtml(text).replace(/\s+/g, " ").trim();
  return clean.length <= MAX_DESCRIPTION ? clean : clean.slice(0, MAX_DESCRIPTION - 3) + "...";
}

/** Non-null alternatives of an unflattened anyOf/oneOf, if any. */
function variants(schema: Obj): Obj[] {
  const alts = (schema.anyOf ?? schema.oneOf) as unknown;
  if (!Array.isArray(alts)) return [];
  return alts.filter((a): a is Obj => isObj(a) && a.type !== "null");
}

/** Properties and item schema of `schema`, looking one level into anyOf when needed. */
function shapeOf(schema: Obj): { props?: Obj; itemSchema?: Obj } {
  const sources = [schema, ...variants(schema)];
  for (const s of sources) {
    if (isObj(s.properties)) return { props: s.properties };
    if (isObj(s.items) && isObj(s.items.properties)) return { props: s.items.properties, itemSchema: s.items };
  }
  return {};
}

function typeOf(schema: Obj): string {
  const t = schema.type;
  if (t === "array") {
    const item = isObj(schema.items) ? schema.items : {};
    const inner = typeOf(item);
    return inner === "any" ? "array" : `array<${inner}>`;
  }
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.filter((x) => x !== "null").join("|") || "any";
  if (isObj(schema.properties)) return "object";
  const alts = variants(schema);
  if (alts.length > 0) return [...new Set(alts.map(typeOf))].join("|");
  return "any";
}

function describeParams(properties: Obj, required: string[], depth: number): ParamDoc[] {
  return Object.entries(properties).map(([name, raw]) => {
    const schema = isObj(raw) ? raw : {};
    const doc: ParamDoc = { name, type: typeOf(schema), required: required.includes(name) };
    if (Array.isArray(schema.enum)) {
      doc.enum = schema.enum.filter((v): v is string | number => typeof v === "string" || typeof v === "number");
    }
    if (typeof schema.description === "string") {
      const d = cap(schema.description);
      if (d) doc.description = d;
    }
    if (depth < MAX_PARAM_DEPTH) {
      const { props, itemSchema } = shapeOf(schema);
      if (props) {
        const req = (itemSchema ?? schema).required;
        const children = describeParams(props, Array.isArray(req) ? (req as string[]) : [], depth + 1);
        if (children.length > 0) doc.children = children;
      }
    }
    return doc;
  });
}

function responseFields(schema: unknown, listShape: ListShape): string[] {
  let node = isObj(schema) ? schema : undefined;
  if (!node) return [];
  if (node.type === "array" && isObj(node.items)) node = node.items;
  if ((listShape === "rows" || listShape === "items") && isObj(node.properties)) {
    const wrapped = node.properties[listShape];
    if (isObj(wrapped) && isObj(wrapped.items)) node = wrapped.items;
  }
  const out: string[] = [];
  const walk = (s: Obj, prefix: string, depth: number) => {
    const { props } = shapeOf(s);
    if (!props) return;
    for (const [key, raw] of Object.entries(props)) {
      const child = isObj(raw) ? raw : {};
      const path = prefix + key;
      const nested = depth < MAX_RESPONSE_DEPTH ? shapeOf(child).props : undefined;
      if (nested) walk(child, path + ".", depth + 1);
      else out.push(path);
    }
  };
  walk(node, "", 1);
  return out;
}

export function describeOperation(tool: ToolDefinition): OperationDescription {
  const { inputSchema, metadata } = tool;
  return {
    tool: tool.name,
    method: metadata.method,
    path: metadata.path,
    access: metadata.access,
    summary: metadata.summary,
    pagination: metadata.paginationType,
    listShape: metadata.listShape,
    params: describeParams(inputSchema.properties, inputSchema.required ?? [], 1),
    response: responseFields(tool.responseSchema, metadata.listShape),
  };
}

function entityOfPath(path: string): string {
  return (path.split("/")[2] ?? "").replace(/-/g, "_");
}

/** Distinct entity names (as in tool names, `-` shown as `_`). */
export function listEntities(tools: ToolDefinition[]): string[] {
  return [...new Set(tools.map((t) => entityOfPath(t.metadata.path)).filter(Boolean))].sort();
}

export function describeEntity(
  entity: string,
  tools: ToolDefinition[]
): Array<{ tool: string; access: Access; summary: string }> {
  const wanted = entity.replace(/-/g, "_");
  return tools
    .filter((t) => entityOfPath(t.metadata.path) === wanted)
    .map((t) => ({ tool: t.name, access: t.metadata.access, summary: t.metadata.summary }));
}
