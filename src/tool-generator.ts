export type Access = "read" | "write";
export type ListShape = "array" | "rows" | "items" | "none";

export interface ToolMetadata {
  method: string;
  path: string;
  tag: string;
  paginationType: "offset" | "cursor" | "page" | "none";
  pathParams: string[];
  access: Access;
  listShape: ListShape;
  summary: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
  /** Normalized 200-response `data` schema, when the operation declares one. */
  responseSchema?: Record<string, unknown>;
  metadata: ToolMetadata;
}

type Obj = Record<string, unknown>;

export interface NormalizedSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  description?: string;
}

export function stripHtml(text: string): string {
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepMerge(a: unknown, b: unknown): unknown {
  if (isObj(a) && isObj(b)) {
    const out: Obj = { ...a };
    for (const [k, v] of Object.entries(b)) {
      out[k] = k in out ? deepMerge(out[k], v) : v;
    }
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b) && a.every((x) => typeof x === "string")) {
    return [...new Set([...a, ...b])];
  }
  return b;
}

function stripDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDescriptions);
  if (!isObj(value)) return value;
  const out: Obj = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] =
      k === "description" && typeof v === "string"
        ? stripHtml(v)
        : stripDescriptions(v);
  }
  return out;
}

interface Flat {
  properties: Obj;
  required: string[];
  description?: string;
}

function union(a: string[], b: string[]): string[] {
  return [...new Set([...a, ...b])];
}

function flatten(schema: Obj): Flat {
  let properties: Obj = isObj(schema.properties) ? { ...schema.properties } : {};
  let required: string[] = Array.isArray(schema.required)
    ? [...(schema.required as string[])]
    : [];
  let description =
    typeof schema.description === "string" ? schema.description : undefined;

  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) {
      if (!isObj(part)) continue;
      const f = flatten(part);
      properties = deepMerge(properties, f.properties) as Obj;
      required = union(required, f.required);
      description ??= f.description;
    }
  }

  const variants = (
    Array.isArray(schema.anyOf)
      ? schema.anyOf
      : Array.isArray(schema.oneOf)
        ? schema.oneOf
        : []
  ).filter(isObj);
  if (variants.length > 0) {
    const flats = variants.map(flatten);
    for (const f of flats) {
      properties = deepMerge(properties, f.properties) as Obj;
    }
    if (flats.length === 1) {
      required = union(required, flats[0].required);
      description ??= flats[0].description;
    } else {
      const common = flats
        .map((f) => f.required)
        .reduce((acc, r) => acc.filter((x) => r.includes(x)));
      required = union(required, common);
      const note = `Accepts ${flats.length} shapes.`;
      description = description ? `${description} ${note}` : note;
    }
  }

  return { properties, required, description };
}

export function normalizeSchema(schema: Record<string, unknown>): NormalizedSchema {
  const flat = flatten(schema);
  const out: NormalizedSchema = {
    type: "object",
    properties: stripDescriptions(flat.properties) as Obj,
  };
  if (flat.required.length > 0) out.required = flat.required;
  if (flat.description) out.description = stripHtml(flat.description);
  return out;
}

const READ_SEGMENTS = new Set(["primeCost", "list", "cursor", "components", "download"]);

export function classifyAccess(method: string, path: string): Access {
  if (method.toUpperCase() === "GET") return "read";
  const segments = path
    .split("/")
    .filter((seg) => seg && !/^\{.*\}$/.test(seg));
  const last = (segments[segments.length - 1] ?? "").replace(/^api-/, "");
  return /^read/.test(last) || READ_SEGMENTS.has(last) ? "read" : "write";
}

export function detectListShape(responseSchema: unknown): ListShape {
  if (!isObj(responseSchema)) return "none";
  if (responseSchema.type === "array") return "array";
  const props = isObj(responseSchema.properties) ? responseSchema.properties : {};
  if ("rows" in props) return "rows";
  if ("items" in props) return "items";
  return "none";
}

const EXCLUDED_PATHS = [
  "/org2/images/download",
  "/org2/auth/api-login",
  "/org2/auth/api-refresh",
  "/org2/auth/api-selectCompany",
  "/org2/auth/api-verifyCompanyAccess",
];

const EXCLUDED_PATH_PATTERNS = [/\/integration\/zohoPeople\//];

export function pathToToolName(path: string): string {
  let cleaned = path.replace(/^\/org2\//, "");
  cleaned = cleaned.replace(/\/api-/, "_");
  cleaned = cleaned.replace(/\/\{[^}]+\}/g, "");
  cleaned = cleaned.replace(/\//g, "_");
  cleaned = cleaned.replace(/-/g, "_");
  return `bimp_${cleaned}`;
}

function detectPaginationType(
  path: string,
  method: string,
  schema: Record<string, unknown>
): ToolMetadata["paginationType"] {
  if (path.includes("/cursor")) return "cursor";
  const properties = (schema.properties ?? {}) as Record<string, unknown>;
  if ("pagination" in properties) {
    const pagination = properties.pagination as Record<string, unknown>;
    const paginationProperties = (pagination.properties ?? {}) as Record<
      string,
      unknown
    >;
    if ("offset" in paginationProperties && "count" in paginationProperties) {
      return "offset";
    }
  }
  if (method === "GET") {
    const params = Object.keys(properties);
    if (params.includes("page") || params.includes("pageSize")) return "page";
  }
  return "none";
}

function extractPathParams(path: string): string[] {
  const params: string[] = [];
  const regex = /\{(\w+)\}/g;
  let match;
  while ((match = regex.exec(path)) !== null) {
    params.push(match[1]);
  }
  return params;
}

export interface OpenAPISpec {
  paths: Record<string, Record<string, OpenAPIOperation>>;
  [key: string]: unknown;
}

interface OpenAPIOperation {
  tags?: string[];
  summary?: string;
  description?: string;
  requestBody?: {
    content?: {
      "application/json"?: {
        schema?: Record<string, unknown>;
      };
    };
  };
  parameters?: Array<{
    in: string;
    name: string;
    schema?: Record<string, unknown>;
    required?: boolean;
    description?: string;
  }>;
  responses?: Record<string, unknown>;
  security?: Array<Record<string, unknown>>;
}

function getResponseData(op: OpenAPIOperation): Obj | undefined {
  const res = op.responses?.["200"];
  if (!isObj(res) || !isObj(res.content)) return undefined;
  const json = res.content["application/json"];
  if (!isObj(json) || !isObj(json.schema)) return undefined;
  const props = json.schema.properties;
  if (!isObj(props) || !isObj(props.data)) return undefined;
  return props.data;
}

/** Normalize a response `data` schema; array/scalar types are kept as-is. */
function normalizeResponse(data: Obj): Obj {
  if (data.allOf || data.anyOf || data.oneOf) {
    return normalizeSchema(data) as unknown as Obj;
  }
  return stripDescriptions(data) as Obj;
}

export function generateTools(spec: OpenAPISpec): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  const seen = new Map<string, string>();

  for (const [path, methods] of Object.entries(spec.paths)) {
    if (EXCLUDED_PATHS.includes(path)) continue;
    if (EXCLUDED_PATH_PATTERNS.some((p) => p.test(path))) continue;

    for (const [method, operation] of Object.entries(methods)) {
      if (typeof operation !== "object" || operation === null) continue;
      const op = operation as OpenAPIOperation;

      const name = pathToToolName(path);
      const previous = seen.get(name);
      if (previous !== undefined) {
        throw new Error(`Duplicate tool name ${name}: ${previous} and ${path}`);
      }
      seen.set(name, path);
      const tag = op.tags?.[0] ?? "Unknown";
      const description = stripHtml(
        op.description ?? `${method.toUpperCase()} ${path}`
      );
      const pathParams = extractPathParams(path);

      let properties: Record<string, unknown> = {};
      let required: string[] = [];

      if (method.toUpperCase() === "GET" || method.toUpperCase() === "DELETE") {
        const params = (op.parameters ?? []).filter(
          (p) => p.in === "query" && p.name !== "accept-language"
        );
        for (const param of params) {
          const paramSchema = (stripDescriptions(
            param.schema ?? { type: "string" }
          ) ?? {}) as Obj;
          if (param.description && !paramSchema.description) {
            paramSchema.description = stripHtml(param.description);
          }
          properties[param.name] = paramSchema;
          if (param.required) required.push(param.name);
        }
      } else {
        const bodySchema =
          op.requestBody?.content?.["application/json"]?.schema;
        if (bodySchema) {
          const normalized = normalizeSchema(bodySchema);
          properties = normalized.properties;
          required = normalized.required ? [...normalized.required] : [];
        }
      }

      for (const pp of pathParams) {
        if (!(pp in properties)) {
          properties[pp] = {
            type: "string",
            description: `Path parameter: ${pp}`,
          };
        }
        if (!required.includes(pp)) {
          required.push(pp);
        }
      }

      const inputSchema: ToolDefinition["inputSchema"] = {
        type: "object" as const,
        properties,
      };
      if (required.length > 0) {
        inputSchema.required = required;
      }

      const paginationType = detectPaginationType(
        path,
        method.toUpperCase(),
        inputSchema
      );

      const rawData = getResponseData(op);
      const responseSchema = rawData ? normalizeResponse(rawData) : undefined;
      const summary = stripHtml(op.summary ?? op.description ?? "").slice(0, 160);

      const tool: ToolDefinition = {
        name,
        description,
        inputSchema,
        metadata: {
          method: method.toUpperCase(),
          path,
          tag,
          paginationType,
          pathParams,
          access: classifyAccess(method, path),
          listShape: detectListShape(responseSchema),
          summary,
        },
      };
      if (responseSchema) tool.responseSchema = responseSchema;
      tools.push(tool);
    }
  }

  return tools;
}
