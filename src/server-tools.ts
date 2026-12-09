import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { BimpClient } from "./client.js";
import { BimpApiError, READ_ONLY_COPY, WriteRouteError } from "./errors.js";
import { getListItems } from "./list-shape.js";
import type { Access, ToolDefinition } from "./tool-generator.js";
import { describeEntity, describeOperation, listEntities } from "./schema-describe.js";
import { project, type UtilityTool } from "./utilities.js";
import { getTelemetry, noteResult } from "./telemetry.js";

/**
 * Maximum response size in characters. MCP clients have tool result size
 * limits, so larger results are truncated to stay within safe bounds.
 */
export const MAX_RESPONSE_SIZE = 80_000;

export interface ServerContext {
  client: BimpClient;
  tools: ToolDefinition[];
  toolMap: Map<string, ToolDefinition>;
  utilities: UtilityTool[];
  readOnly: boolean;
  writeSplit: boolean;
}

const TRUTHY = new Set(["true", "1", "yes", "on"]);
const FALSY = new Set(["", "false", "0", "no", "off"]);

/**
 * Mode flags from the environment. Values are trimmed and case-insensitive.
 * BIMP_MCP_READ_ONLY fails closed: any value that is neither truthy nor falsy
 * turns read-only on and emits one warning. BIMP_MCP_WRITE_SPLIT is off only
 * for an explicit falsy word.
 */
export function parseFlags(
  env: NodeJS.ProcessEnv,
  warn: (message: string) => void = (message) => console.error(message)
): { readOnly: boolean; writeSplit: boolean } {
  const ro = (env.BIMP_MCP_READ_ONLY ?? "").trim().toLowerCase();
  let readOnly = TRUTHY.has(ro);
  if (!readOnly && !FALSY.has(ro)) {
    readOnly = true;
    warn(
      `bimp-mcp: unrecognised BIMP_MCP_READ_ONLY=${JSON.stringify(env.BIMP_MCP_READ_ONLY)}; ` +
        "running read-only (use true/false)."
    );
  }
  const split = (env.BIMP_MCP_WRITE_SPLIT ?? "").trim().toLowerCase();
  const writeSplit = !(split !== "" && FALSY.has(split));
  return { readOnly, writeSplit };
}

/** One-line startup summary of the effective mode. Logs no other env value. */
export function modeLine(flags: { readOnly: boolean; writeSplit: boolean }): string {
  return `bimp-mcp: mode=${flags.writeSplit ? "split" : "legacy"} read-only=${flags.readOnly}`;
}
const SCHEMA_HINT = "Use bimp_api_schema to see an operation's parameters.";

const READ_ANNOTATIONS = { readOnlyHint: true };
const WRITE_ANNOTATIONS = { destructiveHint: true, idempotentHint: false };
const SWITCH_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false };

// --- output ---------------------------------------------------------------

/** Tells the caller how to get the rest after a truncation; gets the returned item count. */
export type TruncationHint = (returned: number) => string;

const NEUTRAL_HINT: TruncationHint = () =>
  "Narrow the request (filters, smaller pages or fewer fields) to get the rest.";

/** Tool-aware truncation hints. Generated ops (bimp_api, bimp_api_write, direct names) use `bimp_api`. */
export const TRUNCATION_HINTS: Record<string, TruncationHint> = {
  bimp_api: (n) =>
    `Lower params.pagination.count (e.g. count=${n}) and page with params.pagination.offset, ` +
    "or use fields/light to shrink each item.",
  bimp_fetch_all: (n) =>
    `Re-call with limit=${n} and iterate with skip (skip=0, then skip=${n}, ...), ` +
    "or use fields/light to shrink each item.",
  bimp_inventory_turnovers: (n) =>
    `Lower limit (e.g. limit=${n}) or use a coarser groupBy ` +
    "(nomenclature_warehouse -> nomenclature -> warehouse).",
};

/**
 * Compact JSON; on overflow, truncates the located list and reports `_truncated`
 * with `hint` (neutral by default). Sibling keys are kept; a top-level numeric
 * `count` becomes the returned length and a top-level `hasMore` becomes true.
 */
export function formatResult(
  result: unknown,
  maxSize: number = MAX_RESPONSE_SIZE,
  hint: TruncationHint = NEUTRAL_HINT
): string {
  const json = JSON.stringify(result) ?? "null";
  const list = getListItems(result);
  if (list) noteResult({ items: list.items.length });
  if (json.length <= maxSize) return json;

  if (list) {
    const total = list.items.length;
    const build = (n: number) => {
      const out = list.replace(list.items.slice(0, n)) as Record<string, unknown>;
      if (typeof out.count === "number") out.count = n;
      if (typeof out.hasMore === "boolean") out.hasMore = true;
      return JSON.stringify({
        ...out,
        _truncated: {
          total,
          returned: n,
          message: `Response truncated: showing ${n} of ${total} items. ${hint(n)}`,
        },
      });
    };

    let lo = 0;
    let hi = total;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (build(mid).length <= maxSize) lo = mid;
      else hi = mid - 1;
    }
    const out = build(lo);
    if (out.length <= maxSize) {
      noteResult({ truncated: { total, returned: lo } });
      return out;
    }
  }

  noteResult({ truncated: "raw" });
  return (
    json.slice(0, maxSize) +
    "... [TRUNCATED: response exceeded size limit. Use limit or filters to reduce result size.]"
  );
}

// --- catalog and suggestions ---------------------------------------------

function splitName(name: string): { entity: string; action: string } {
  const parts = name.replace(/^bimp_/, "").split("_");
  const action = parts.pop() ?? "";
  return { entity: parts.join("_"), action };
}

/** One `entity: action, action` line per entity, for ops of the given access (or all). */
export function buildCatalog(tools: ToolDefinition[], access: Access | "all"): string {
  const byEntity = new Map<string, string[]>();
  for (const tool of tools) {
    if (access !== "all" && tool.metadata.access !== access) continue;
    const { entity, action } = splitName(tool.name);
    if (!byEntity.has(entity)) byEntity.set(entity, []);
    byEntity.get(entity)!.push(action);
  }
  return [...byEntity.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([entity, actions]) => `${entity}: ${actions.join(", ")}`)
    .join("\n");
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Closest names to `query`: substring matches first, then small edit distance. */
export function suggestToolNames(query: string, names: string[], max = 10): string[] {
  const q = query.toLowerCase();
  const threshold = Math.max(3, Math.ceil(q.length / 4));
  return names
    .map((name) => {
      const n = name.toLowerCase();
      const substring = n.includes(q) || q.includes(n);
      return { name, substring, dist: editDistance(q, n) };
    })
    .filter((c) => c.substring || c.dist <= threshold)
    .sort((a, b) => Number(b.substring) - Number(a.substring) || a.dist - b.dist)
    .slice(0, max)
    .map((c) => c.name);
}

// --- tool list ------------------------------------------------------------

function canWrite(ctx: ServerContext): boolean {
  return !ctx.readOnly;
}

export function buildToolList(ctx: ServerContext): Tool[] {
  const { tools, readOnly, writeSplit } = ctx;
  // bimp_api executes writes only in legacy mode (split off) and not read-only.
  const apiWrites = canWrite(ctx) && !writeSplit;

  const apiDescription = apiWrites
    ? "Call any BIMP ERP API endpoint (read and write; legacy mode, BIMP_MCP_WRITE_SPLIT=false). " +
      "tool_name is bimp_{entity}_{action}, e.g. bimp_specification_readList, bimp_salesInvoice_create.\n\n" +
      "Available entities and actions:\n" +
      buildCatalog(tools, "all") +
      "\n\nCommon params: readList needs {pagination:{offset:0,count:100}}, read needs {uuid}, " +
      "create/update need entity-specific fields. " +
      "Filter by date: {periodable:[\"2026-01-01T00:00:00.000Z\",\"2026-12-31T23:59:59.000Z\"]}\n" +
      SCHEMA_HINT
    : "Call a read-only BIMP ERP API endpoint. " +
      "tool_name is bimp_{entity}_{action}, e.g. bimp_specification_readList, bimp_salesInvoice_read. " +
      (readOnly
        ? "Write operations are disabled (BIMP_MCP_READ_ONLY=true).\n\n"
        : "Write operations live in bimp_api_write.\n\n") +
      "Available entities and actions:\n" +
      buildCatalog(tools, "read") +
      "\n\nCommon params: readList needs {pagination:{offset:0,count:100}}, read needs {uuid}. " +
      "Filter by date: {periodable:[\"2026-01-01T00:00:00.000Z\",\"2026-12-31T23:59:59.000Z\"]}. " +
      "Use fields=[...] and/or light=true to shrink list results.\n" +
      SCHEMA_HINT;

  const list: Tool[] = [
    {
      name: "bimp_api",
      description: apiDescription,
      inputSchema: {
        type: "object",
        properties: {
          tool_name: {
            type: "string",
            description: "Operation name: bimp_{entity}_{action} (e.g. bimp_specification_readList)",
          },
          params: {
            type: "object",
            description: "Parameters for the call. readList: {pagination:{offset:0,count:100}}. read: {uuid:\"...\"}.",
          },
          fields: {
            type: "array",
            items: { type: "string" },
            description: "Project each list item to only these top-level keys.",
          },
          light: {
            type: "boolean",
            description: "Collapse nested objects to {uuid,name} and drop nested objects without them.",
          },
        },
        required: ["tool_name"],
      },
      annotations: apiWrites ? WRITE_ANNOTATIONS : READ_ANNOTATIONS,
    },
  ];

  if (writeSplit && !readOnly) {
    list.push({
      name: "bimp_api_write",
      description:
        "Call a BIMP ERP API endpoint that changes data (create, update, cancel, delete, ...). " +
        "Read operations live in bimp_api.\n\n" +
        "Available entities and actions:\n" +
        buildCatalog(tools, "write") +
        "\n" +
        SCHEMA_HINT,
      inputSchema: {
        type: "object",
        properties: {
          tool_name: {
            type: "string",
            description: "Operation name: bimp_{entity}_{action} (e.g. bimp_salesInvoice_create)",
          },
          params: { type: "object", description: "Entity fields for the call." },
        },
        required: ["tool_name"],
      },
      annotations: WRITE_ANNOTATIONS,
    });
  }

  list.push(
    {
      name: "bimp_api_schema",
      description:
        "Describe BIMP API operations. Pass tool_name for one operation's parameters and response fields, " +
        "or entity to list that entity's operations.",
      inputSchema: {
        type: "object",
        properties: {
          tool_name: { type: "string", description: "Operation name, e.g. bimp_salesInvoice_create" },
          entity: { type: "string", description: "Entity name, e.g. salesInvoice" },
        },
      },
      annotations: READ_ANNOTATIONS,
    },
    {
      name: "bimp_auth_listCompanies",
      description:
        "Show which BIMP company requests run against: auth mode, the active company (code + name), " +
        "its organizations (legal entities such as ТОВ/ФОП — not companies), and every company on the account with `active` marked",
      inputSchema: { type: "object", properties: {} },
      annotations: READ_ANNOTATIONS,
    },
    {
      name: "bimp_auth_switchCompany",
      description: "Switch to a different company by code (e.g. '000001398') or UUID",
      inputSchema: {
        type: "object",
        properties: {
          codeOrUuid: { type: "string", description: "Company code or UUID to switch to" },
        },
        required: ["codeOrUuid"],
      },
      annotations: SWITCH_ANNOTATIONS,
    }
  );

  // Default-deny: anything not explicitly "read" is treated as a write.
  for (const t of ctx.utilities) {
    if (readOnly && t.access !== "read") continue;
    list.push({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as Tool["inputSchema"],
      annotations: t.access === "read" ? READ_ANNOTATIONS : WRITE_ANNOTATIONS,
    });
  }

  return list;
}

// --- call routing ---------------------------------------------------------

function text(value: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

function unknownTool(ctx: ServerContext, name: string): CallToolResult {
  const suggestions = suggestToolNames(name, [...ctx.toolMap.keys()]);
  const didYouMean = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
  return text(
    `Unknown tool: ${name}.${didYouMean} Use bimp_api_schema with entity to list operations.`,
    true
  );
}

/** Metadata only (never calls the API), available in every mode. `tool_name` wins over `entity`. */
function describeSchema(ctx: ServerContext, args: Record<string, unknown>): CallToolResult {
  const toolName = typeof args.tool_name === "string" ? args.tool_name : "";
  const entity = typeof args.entity === "string" ? args.entity : "";
  if (toolName) {
    const def = ctx.toolMap.get(toolName);
    return def ? text(formatResult(describeOperation(def))) : unknownTool(ctx, toolName);
  }
  if (entity) {
    const operations = describeEntity(entity, ctx.tools);
    if (operations.length > 0) return text(formatResult({ entity, operations }));
    const suggestions = suggestToolNames(entity, listEntities(ctx.tools), 10);
    const didYouMean = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
    return text(`Unknown entity: ${entity}.${didYouMean}`, true);
  }
  return text("Provide tool_name or entity.", true);
}

type Entry = "bimp_api" | "bimp_api_write" | "direct";

/** Executes one generated operation. The single path to client.request for generated ops. */
async function executeOp(
  ctx: ServerContext,
  entry: Entry,
  toolName: string,
  callParams: Record<string, unknown>,
  projection?: { fields?: string[]; light?: boolean }
): Promise<CallToolResult> {
  const toolDef = ctx.toolMap.get(toolName);
  if (!toolDef) return unknownTool(ctx, toolName);

  // Default-deny: anything not explicitly "read" is treated as a write.
  const access = toolDef.metadata.access;
  const isRead = access === "read";
  if (!isRead && ctx.readOnly) return text(READ_ONLY_COPY, true);
  // In split mode writes go only through bimp_api_write: bimp_api and direct
  // generated names refuse them. Legacy mode keeps both routes working.
  if (entry !== "bimp_api_write" && !isRead && ctx.writeSplit) {
    return text(`${toolName} is a write operation. Use bimp_api_write.`, true);
  }
  if (entry === "bimp_api_write" && access === "read") {
    return text(`${toolName} is a read operation. Use bimp_api.`, true);
  }

  let result = await ctx.client.request(
    toolDef.metadata.method,
    toolDef.metadata.path,
    callParams,
    isRead ? { retry: true } : undefined
  );

  const { fields, light } = projection ?? {};
  if ((fields && fields.length > 0) || light) {
    const list = getListItems(result);
    if (list) {
      result = list.replace(project(list.items as Array<Record<string, unknown>>, fields, light));
    }
  }
  return text(formatResult(result, MAX_RESPONSE_SIZE, TRUNCATION_HINTS.bimp_api));
}

/** handleToolCall, recorded as a telemetry tool event when telemetry is on. */
export function trackedToolCall(
  ctx: ServerContext,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  const telemetry = getTelemetry();
  return telemetry
    ? telemetry.runTool(name, args, () => handleToolCall(ctx, name, args))
    : handleToolCall(ctx, name, args);
}

export async function handleToolCall(
  ctx: ServerContext,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  try {
    if (name === "bimp_auth_listCompanies") {
      return text(formatResult(await ctx.client.describeCompany()));
    }
    if (name === "bimp_auth_switchCompany") {
      await ctx.client.switchCompany(args.codeOrUuid as string);
      return text(`Switched to company: ${args.codeOrUuid}`);
    }
    if (name === "bimp_api_schema") {
      return describeSchema(ctx, args);
    }

    const utility = ctx.utilities.find((t) => t.name === name);
    if (utility) {
      if (utility.access !== "read" && ctx.readOnly) return text(READ_ONLY_COPY, true);
      return text(formatResult(await utility.handler(args), MAX_RESPONSE_SIZE, TRUNCATION_HINTS[utility.name]));
    }

    if (name === "bimp_api" || name === "bimp_api_write") {
      const callParams = (args.params ?? {}) as Record<string, unknown>;
      const projection =
        name === "bimp_api"
          ? { fields: args.fields as string[] | undefined, light: args.light as boolean | undefined }
          : undefined;
      return await executeOp(ctx, name, String(args.tool_name ?? ""), callParams, projection);
    }

    // Direct generated names stay routable for backward compatibility: reads in
    // every mode, writes only in legacy mode (executeOp enforces this).
    return await executeOp(ctx, "direct", name, args);
  } catch (error) {
    if (error instanceof BimpApiError) return text(error.message, true);
    if (error instanceof WriteRouteError) {
      // Name the route that accepts writes in this mode (none when read-only).
      const writeTool = ctx.readOnly ? null : ctx.writeSplit ? "bimp_api_write" : "bimp_api";
      return text(`Error: ${error.render(writeTool)}`, true);
    }
    const message = error instanceof Error ? error.message : String(error);
    return text(`Error: ${message}`, true);
  }
}
