import type { BimpClient } from "./client.js";
import type { Access, ToolDefinition } from "./tool-generator.js";
import { getListItems } from "./list-shape.js";
import { READ_ONLY_COPY, WriteRouteError } from "./errors.js";

export interface UtilityTool {
  name: string;
  description: string;
  /** read tools stay available in read-only mode; write tools are hidden and rejected. */
  access: Access;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  handler: (params: Record<string, unknown>) => Promise<unknown>;
}

const PAGE_SIZE = 100;
const DEFAULT_DETAIL_LIMIT = 25;

interface PriceSyncListInput {
  uuid: string;
  name?: string;
}

interface PriceSyncItemInput {
  article?: string;
  sku?: string;
  nomenclatureUuid?: string;
  name?: string;
  sourceRow?: number;
  prices: Record<string, number>;
}

interface PriceRecord {
  nomenclatureUuid: string;
  prices: Array<{ amount: number; date: string; currency: string }>;
}

interface PriceOperation {
  action: "create" | "update" | "skip";
  reason: string;
  priceListName: string;
  priceListUuid: string;
  nomenclatureUuid: string;
  amount: number;
  date: string;
  article?: string;
  sku?: string;
  sourceRow?: number;
  existingAmount?: number;
  existingDate?: string;
}

interface ResolvedPriceSyncItem {
  source: PriceSyncItemInput;
  nomenclature: Record<string, unknown>;
  matchMethod: "uuid" | "article" | "normalizedArticle" | "sku";
}

/**
 * Derive the "read" tool name from a "readList" tool name.
 * bimp_foo_readList       -> bimp_foo_read
 * bimp_foo_readList_cursor -> bimp_foo_read
 */
function deriveReadToolName(listToolName: string): string {
  return listToolName.replace(/_readList(?:_cursor)?$/, "_read");
}

function normalizeMatchKey(value: string): string {
  return value.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function sameMoney(a: number | undefined, b: number): boolean {
  return typeof a === "number" && Math.abs(roundMoney(a) - roundMoney(b)) < 0.005;
}

function indexByKey(
  items: Array<Record<string, unknown>>,
  keyFn: (item: Record<string, unknown>) => string
): Map<string, Array<Record<string, unknown>>> {
  const index = new Map<string, Array<Record<string, unknown>>>();
  for (const item of items) {
    const key = keyFn(item);
    if (!key) continue;
    const bucket = index.get(key) ?? [];
    bucket.push(item);
    index.set(key, bucket);
  }
  return index;
}

/**
 * Run promises in batches of `concurrency`, collecting all settled results.
 */
async function runInBatches<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number
): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = [];
  for (let i = 0; i < tasks.length; i += concurrency) {
    const batch = tasks.slice(i, i + concurrency);
    const settled = await Promise.allSettled(batch.map((fn) => fn()));
    results.push(...settled);
  }
  return results;
}

/**
 * Internal batch-read logic shared by bimp_fetch_all (enrich) and bimp_batch_read.
 */
async function batchReadUuids(
  client: BimpClient,
  toolDef: ToolDefinition,
  uuids: string[],
  concurrency: number
): Promise<{ items: unknown[]; errors: Array<{ uuid: string; error: string }> }> {
  const items: unknown[] = [];
  const errors: Array<{ uuid: string; error: string }> = [];

  const tasks = uuids.map((uuid) => async () => {
    const response = (await client.request(
      toolDef.metadata.method,
      toolDef.metadata.path,
      { uuid },
      { retry: true }
    )) as { success: boolean; data: unknown };
    return { uuid, data: response.data };
  });

  const results = await runInBatches(tasks, concurrency);

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === "fulfilled") {
      items.push(result.value.data);
    } else {
      errors.push({
        uuid: uuids[i],
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  }

  return { items, errors };
}

// Filters the BIMP server ignores on /org2/nomenclature/api-readList (confirmed by
// integration testing). We paginate unfiltered and apply these locally. Other keys
// (nameContains, periodable, etc.) still flow through to the API.
const CLIENT_FILTER_KEYS = ["article", "articleContains", "isKit"] as const;

function splitFilters(filters: Record<string, unknown>): {
  serverFilters: Record<string, unknown>;
  clientFilters: Record<string, unknown>;
} {
  const serverFilters: Record<string, unknown> = {};
  const clientFilters: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filters)) {
    if ((CLIENT_FILTER_KEYS as readonly string[]).includes(key)) {
      clientFilters[key] = value;
    } else {
      serverFilters[key] = value;
    }
  }
  return { serverFilters, clientFilters };
}

function matchesClientFilters(
  item: Record<string, unknown>,
  filters: Record<string, unknown>
): boolean {
  if (Object.keys(filters).length === 0) return true;

  const article = String(item.article ?? item["Артикул"] ?? "").toLowerCase();
  const isKit = item.isKit ?? item["ЭтоНабор"];

  if (typeof filters.article === "string") {
    if (article !== (filters.article as string).toLowerCase()) return false;
  }
  if (typeof filters.articleContains === "string") {
    if (!article.includes((filters.articleContains as string).toLowerCase())) return false;
  }
  if (typeof filters.isKit === "boolean") {
    if (Boolean(isKit) !== filters.isKit) return false;
  }
  return true;
}

/**
 * Project items to reduce payload size.
 * - `fields`: keep only these top-level keys.
 * - `light`: collapse nested objects to {uuid,name}; drop nested objects that
 *   have neither uuid nor name (e.g. measurements). Arrays and scalars pass through.
 * Returns items unchanged when neither is given.
 */
export function project(
  items: Array<Record<string, unknown>>,
  fields?: string[],
  light?: boolean
): Array<Record<string, unknown>> {
  if ((!fields || fields.length === 0) && !light) return items;
  return items.map((item) => {
    const picked: Record<string, unknown> =
      fields && fields.length > 0
        ? Object.fromEntries(fields.filter((f) => f in item).map((f) => [f, item[f]]))
        : { ...item };
    if (!light) return picked;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(picked)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const o = v as Record<string, unknown>;
        if ("uuid" in o || "name" in o) {
          out[k] = { uuid: o.uuid, name: o.name };
        }
        // else: drop nested object without uuid/name
      } else {
        out[k] = v;
      }
    }
    return out;
  });
}

type Row = Record<string, unknown>;

const DEFAULT_PAGE_CONCURRENCY = 4;
const MAX_PAGE_CONCURRENCY = 8;

/** Hard stop for every pager: at most this many page requests per call. */
export const MAX_PAGES = 1000;
export const PAGE_CAP_WARNING =
  `Stopped after ${MAX_PAGES} pages (page cap); the result is incomplete. ` +
  "Narrow the filters or the period to fetch the rest.";

/** Items from a pager; `capped` is true when it stopped at MAX_PAGES with more data possible. */
export interface PagedItems {
  items: Row[];
  capped: boolean;
}

function clampPageConcurrency(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : DEFAULT_PAGE_CONCURRENCY;
  return Math.min(MAX_PAGE_CONCURRENCY, Math.max(1, n));
}

/**
 * Offset pagination with concurrent page windows. Items come back in offset
 * order (results are collected per page index, never by completion order) and
 * are trimmed to `limit`. A window never requests pages past the one that
 * reaches `limit`, and stops at the first short page (later pages in that
 * window are discarded). For `rows` shape the first page's `total` bounds the
 * remaining pages. Never requests more than MAX_PAGES pages.
 */
export async function fetchOffsetPages(
  client: BimpClient,
  toolDef: ToolDefinition,
  body: Record<string, unknown>,
  opts: { pageConcurrency: number; limit?: number; onRequest?: () => void }
): Promise<PagedItems> {
  const concurrency = clampPageConcurrency(opts.pageConcurrency);
  const limit = opts.limit && opts.limit > 0 ? opts.limit : undefined;
  // Natural end (limit, or the rows-shape total); the loop also stops at MAX_PAGES.
  let endPage = limit ? Math.ceil(limit / PAGE_SIZE) : Infinity;

  const fetchPage = async (page: number): Promise<{ items: Row[]; total?: number }> => {
    opts.onRequest?.();
    const response = await client.request(
      toolDef.metadata.method,
      toolDef.metadata.path,
      { ...body, pagination: { offset: page * PAGE_SIZE, count: PAGE_SIZE } },
      { retry: true }
    );
    const items = (getListItems(response)?.items ?? []) as Row[];
    const total = (response as { data?: { total?: unknown } } | null)?.data?.total;
    return { items, total: typeof total === "number" ? total : undefined };
  };

  const all: Row[] = [];
  let nextPage = 0;

  if (toolDef.metadata.listShape === "rows" && endPage > 0) {
    // Page 1 alone: its `total` tells us how many pages remain.
    const first = await fetchPage(0);
    all.push(...first.items);
    nextPage = 1;
    if (first.items.length < PAGE_SIZE) return finish(all, limit, false);
    if (first.total !== undefined) endPage = Math.min(endPage, Math.ceil(first.total / PAGE_SIZE));
  }

  let short = false;
  const stopPage = () => Math.min(endPage, MAX_PAGES);
  while (nextPage < stopPage() && !(limit && all.length >= limit)) {
    const windowEnd = Math.min(nextPage + concurrency, stopPage());
    const pages = Array.from({ length: windowEnd - nextPage }, (_, i) => nextPage + i);
    const results = await Promise.all(pages.map(fetchPage));
    for (const r of results) {
      all.push(...r.items);
      if (r.items.length < PAGE_SIZE) {
        short = true;
        break; // discard later pages in this window
      }
    }
    if (short) break;
    nextPage = windowEnd;
  }

  // Capped: stopped at MAX_PAGES on a full page before the natural end.
  const capped = !short && nextPage >= MAX_PAGES && endPage > MAX_PAGES && !(limit && all.length >= limit);
  return finish(all, limit, capped);
}

function finish(items: Row[], limit: number | undefined, capped: boolean): PagedItems {
  return { items: limit && items.length > limit ? items.slice(0, limit) : items, capped };
}

/** Sequential cursor pagination: each call depends on the previous next_cursor. */
async function fetchCursorPages(
  client: BimpClient,
  toolDef: ToolDefinition,
  body: Record<string, unknown>,
  limit?: number
): Promise<PagedItems> {
  const all: Row[] = [];
  const byBatches = Boolean(body.byBatches);
  let lastId: unknown;
  let lastBatchId: unknown;
  for (let page = 1; ; page++) {
    const params: Record<string, unknown> = {
      ...body,
      limit: PAGE_SIZE,
      ...(lastId ? { lastId } : {}),
      ...(byBatches && lastBatchId ? { lastBatchId } : {}),
    };
    const response = await client.request(
      toolDef.metadata.method,
      toolDef.metadata.path,
      params,
      { retry: true }
    );
    const items = (getListItems(response)?.items ?? []) as Row[];
    all.push(...items);
    if (limit && all.length >= limit) return { items: all.slice(0, limit), capped: false };

    const data = (response as { data?: Record<string, unknown> } | null)?.data ?? {};
    lastId = data.next_cursor;
    lastBatchId = data.next_cursor_batch_id;
    if (!lastId || items.length < PAGE_SIZE) return { items: all, capped: false };
    if (page >= MAX_PAGES) return { items: all, capped: true };
  }
}

/**
 * List items of a page/none response via getListItems. Missing data is an
 * empty list; a single object (or any other non-list) is a clear error.
 */
function listItemsOf(toolName: string, response: unknown): Row[] {
  const located = getListItems(response);
  if (located) return located.items as Row[];
  const data = (response as { data?: unknown } | null)?.data;
  if (data === undefined || data === null) return [];
  throw new Error(
    `${toolName} did not return a list, so bimp_fetch_all cannot paginate it. Call it with bimp_api instead.`
  );
}

/** Read utilities run under readOnlyHint, so they must never reach a write op. */
export function assertReadOp(toolName: string, toolDef: ToolDefinition): void {
  if (toolDef.metadata.access !== "read") {
    throw new WriteRouteError(
      (writeTool) =>
        `${toolName} is not a read operation. ` +
        (writeTool ? `Use ${writeTool} for write operations.` : READ_ONLY_COPY)
    );
  }
}

function createFetchAllTool(
  client: BimpClient,
  toolMap: Map<string, ToolDefinition>
): UtilityTool {
  return {
    name: "bimp_fetch_all",
    access: "read",
    description:
      "Auto-paginate any readList endpoint to fetch all items. " +
      "Supports offset, cursor, page, and none pagination types, and the data / data.rows / data.items list shapes. " +
      "Offset pages are fetched concurrently (pageConcurrency, default 4, max 8). " +
      "Required non-pagination body fields (e.g. period for readMovements) go in filters: filters:{period:[from,to], documentTypes:[...]}. " +
      "Use enrich=true to call the corresponding read endpoint for full details on each item.\n\n" +
      "Client-side filters (applied AFTER pagination, because the server ignores them on /org2/nomenclature/*): " +
      "filters.article (exact), filters.articleContains, filters.isKit. " +
      "Other filter keys (nameContains, periodable, etc.) are passed through to the API as-is.\n\n" +
      "IMPORTANT: Always set limit (recommended: 50 with enrich, 200 without) to avoid response truncation. " +
      "Use skip to paginate through results: first call skip=0 limit=50, then skip=50 limit=50, etc. " +
      "If the response contains _truncated, use skip and limit to get remaining items. " +
      "Use fields=[...] and/or light=true to shrink large pages (projection + nested-object collapse).",
    inputSchema: {
      type: "object",
      properties: {
        tool: {
          type: "string",
          description: "Name of a readList tool to paginate (e.g. bimp_nomenclature_readList)",
        },
        skip: {
          type: "number",
          description: "Number of items to skip from the beginning (default: 0). Use with limit to paginate: skip=0 limit=50, then skip=50 limit=50, etc.",
        },
        limit: {
          type: "number",
          description: "Maximum number of items to return. RECOMMENDED: 50 with enrich=true, 200 without enrich. Avoid omitting to prevent response truncation.",
        },
        enrich: {
          type: "boolean",
          description: "If true, fetch full details for each item via the corresponding read endpoint",
        },
        filters: {
          type: "object",
          description: "Filter parameters. Known client-side keys (article, articleContains, name, nameContains, isKit) are applied locally after pagination. All others are passed to the API. Required non-pagination body fields go here, e.g. readMovements: filters:{period:[from,to], documentTypes:[...]}.",
        },
        pageConcurrency: {
          type: "integer",
          minimum: 1,
          maximum: MAX_PAGE_CONCURRENCY,
          default: DEFAULT_PAGE_CONCURRENCY,
          description: "Offset pagination only: pages fetched concurrently per window (1-8, default 4). Results stay in offset order.",
        },
        fields: {
          type: "array",
          items: { type: "string" },
          description: "Project each returned item to only these top-level keys (reduces payload).",
        },
        light: {
          type: "boolean",
          description: "Collapse nested objects to {uuid,name} and drop nested objects without them, so larger pages fit under the response-size limit.",
        },
      },
      required: ["tool"],
    },
    handler: async (params: Record<string, unknown>) => {
      const toolName = params.tool as string;
      const skip = (params.skip as number) ?? 0;
      const limit = params.limit as number | undefined;
      const enrich = params.enrich as boolean | undefined;
      const fields = params.fields as string[] | undefined;
      const light = params.light as boolean | undefined;
      const rawFilters = (params.filters ?? {}) as Record<string, unknown>;
      const { serverFilters, clientFilters } = splitFilters(rawFilters);
      const hasClientFilters = Object.keys(clientFilters).length > 0;
      // Effective limit accounts for skip: fetch skip+limit+1 items (the extra
      // one only proves hasMore and is never returned), then slice.
      // With client-side filters we can't pre-limit the API fetch because the
      // server returns unfiltered pages — we have to paginate fully then filter.
      const fetchLimit = limit && !hasClientFilters ? skip + limit + 1 : undefined;

      const toolDef = toolMap.get(toolName);
      if (!toolDef) {
        throw new Error(`Tool not found: ${toolName}`);
      }
      assertReadOp(toolName, toolDef);
      // The enrich op is derived from the list name, so check it before any request.
      const readToolName = deriveReadToolName(toolName);
      const readToolDef = enrich ? toolMap.get(readToolName) : undefined;
      if (readToolDef) assertReadOp(readToolName, readToolDef);

      let allItems: Array<Record<string, unknown>> = [];
      let capped = false;
      const paginationType = toolDef.metadata.paginationType;

      if (paginationType === "offset") {
        ({ items: allItems, capped } = await fetchOffsetPages(client, toolDef, serverFilters, {
          pageConcurrency: clampPageConcurrency(params.pageConcurrency),
          limit: fetchLimit,
        }));
      } else if (paginationType === "cursor") {
        ({ items: allItems, capped } = await fetchCursorPages(client, toolDef, serverFilters, fetchLimit));
      } else if (paginationType === "page") {
        for (let page = 1; ; page++) {
          const requestParams: Record<string, unknown> = {
            ...serverFilters,
            page,
            pageSize: PAGE_SIZE,
          };

          const response = await client.request(
            toolDef.metadata.method,
            toolDef.metadata.path,
            requestParams,
            { retry: true }
          );

          const items = listItemsOf(toolName, response);
          allItems.push(...items);

          if (fetchLimit && allItems.length >= fetchLimit) {
            allItems = allItems.slice(0, fetchLimit);
            break;
          }

          if (items.length < PAGE_SIZE) {
            break;
          }

          if (page >= MAX_PAGES) {
            capped = true;
            break;
          }
        }
      } else {
        // paginationType === "none" — single request
        const requestParams: Record<string, unknown> = { ...serverFilters };

        const response = await client.request(
          toolDef.metadata.method,
          toolDef.metadata.path,
          requestParams,
          { retry: true }
        );

        allItems.push(...listItemsOf(toolName, response));

        if (fetchLimit && allItems.length > fetchLimit) {
          allItems = allItems.slice(0, fetchLimit);
        }
      }

      // Apply client-side filters before skip/limit
      if (hasClientFilters) {
        allItems = allItems.filter((item) => matchesClientFilters(item, clientFilters));
      }

      // Apply skip — slice off the first `skip` items — then trim to limit
      // (drops the hasMore probe item, or the client-filtered surplus).
      const totalFetched = allItems.length;
      if (skip > 0) {
        allItems = allItems.slice(skip);
      }
      if (limit && allItems.length > limit) {
        allItems = allItems.slice(0, limit);
      }
      const hasMore = capped || (limit ? totalFetched > skip + limit : false);
      const warning = capped ? { _warning: PAGE_CAP_WARNING } : {};

      // Enrich: call the read endpoint for each item
      if (enrich && allItems.length > 0) {
        if (!readToolDef) {
          throw new Error(
            `Cannot enrich: read tool not found (expected ${readToolName})`
          );
        }

        const uuids = allItems
          .map((item) => item.uuid as string)
          .filter(Boolean);

        const { items: enrichedItems } = await batchReadUuids(
          client,
          readToolDef,
          uuids,
          10
        );

        return {
          ...warning,
          items: project(enrichedItems as Array<Record<string, unknown>>, fields, light),
          count: enrichedItems.length,
          skip,
          hasMore,
        };
      }

      return {
        ...warning,
        items: project(allItems, fields, light),
        count: allItems.length,
        skip,
        hasMore,
      };
    },
  };
}

function createBatchReadTool(
  client: BimpClient,
  toolMap: Map<string, ToolDefinition>
): UtilityTool {
  return {
    name: "bimp_batch_read",
    access: "read",
    description:
      "Read multiple items by UUID in parallel. Provide the read tool name and an array of UUIDs.",
    inputSchema: {
      type: "object",
      properties: {
        tool: {
          type: "string",
          description: "Name of a read tool (e.g. bimp_salesInvoice_read)",
        },
        uuids: {
          type: "array",
          items: { type: "string" },
          description: "Array of UUIDs to read",
        },
        concurrency: {
          type: "number",
          description: "Number of parallel requests (default: 10)",
        },
      },
      required: ["tool", "uuids"],
    },
    handler: async (params: Record<string, unknown>) => {
      const toolName = params.tool as string;
      const uuids = params.uuids as string[];
      const concurrency = (params.concurrency as number) ?? 10;

      const toolDef = toolMap.get(toolName);
      if (!toolDef) {
        throw new Error(`Tool not found: ${toolName}`);
      }

      assertReadOp(toolName, toolDef);

      return batchReadUuids(client, toolDef, uuids, concurrency);
    },
  };
}

function createBulkUpdateTool(
  client: BimpClient,
  toolMap: Map<string, ToolDefinition>
): UtilityTool {
  return {
    name: "bimp_bulk_update",
    access: "write",
    description:
      "Update multiple items in parallel. Provide the update tool name and an array of items (each must include uuid).",
    inputSchema: {
      type: "object",
      properties: {
        tool: {
          type: "string",
          description: "Name of an update tool (e.g. bimp_nomenclature_update)",
        },
        items: {
          type: "array",
          items: { type: "object" },
          description: "Array of objects to update (each must contain uuid)",
        },
        concurrency: {
          type: "number",
          description: "Number of parallel requests (default: 5)",
        },
      },
      required: ["tool", "items"],
    },
    handler: async (params: Record<string, unknown>) => {
      const toolName = params.tool as string;
      const items = params.items as Array<Record<string, unknown>>;
      const concurrency = (params.concurrency as number) ?? 5;

      const toolDef = toolMap.get(toolName);
      if (!toolDef) {
        throw new Error(`Tool not found: ${toolName}`);
      }

      const action = toolName.split("_").pop() ?? "";
      if (
        toolDef.metadata.access !== "write" ||
        !(action.startsWith("update") || action === "upsert")
      ) {
        throw new WriteRouteError(
          (writeTool) =>
            `${toolName} is not allowed: bimp_bulk_update accepts only update/upsert operations. ` +
            (writeTool ? `Use ${writeTool} for create, cancel, delete and other single operations.` : READ_ONLY_COPY)
        );
      }

      let updated = 0;
      const errors: Array<{ uuid: string; error: string }> = [];

      const tasks = items.map((item) => async () => {
        await client.request(
          toolDef.metadata.method,
          toolDef.metadata.path,
          item
        );
        return item.uuid as string;
      });

      const results = await runInBatches(tasks, concurrency);

      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        if (result.status === "fulfilled") {
          updated++;
        } else {
          errors.push({
            uuid: (items[i].uuid as string) ?? `item[${i}]`,
            error: result.reason instanceof Error ? result.reason.message : String(result.reason),
          });
        }
      }

      return { updated, errors };
    },
  };
}

function createPriceListSyncPricesTool(
  client: BimpClient,
  toolMap: Map<string, ToolDefinition>
): UtilityTool {
  return {
    name: "bimp_priceList_syncPrices",
    access: "write",
    description:
      "Bulk dry-run/apply sync for price-list item prices with compact output. " +
      "Fetches nomenclature once, matches items by uuid/article/normalized article/sku, " +
      "reads existing price maps, then creates or updates only missing/different prices.",
    inputSchema: {
      type: "object",
      properties: {
        priceLists: {
          type: "array",
          items: {
            type: "object",
            properties: {
              uuid: { type: "string" },
              name: {
                type: "string",
                description:
                  "Optional display name. Item prices may be keyed by this name or by uuid.",
              },
            },
            required: ["uuid"],
          },
        },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              nomenclatureUuid: { type: "string" },
              article: { type: "string" },
              sku: { type: "string" },
              name: { type: "string" },
              sourceRow: { type: "number" },
              prices: {
                type: "object",
                additionalProperties: { type: "number" },
                description:
                  "Map of price list name or uuid to amount.",
              },
            },
            required: ["prices"],
          },
        },
        effectiveDate: {
          type: "string",
          description:
            "Price effective date used for create/update, in ISO 8601 format.",
        },
        apply: {
          type: "boolean",
          description: "When false, only returns the dry-run plan. Default false.",
        },
        concurrency: {
          type: "number",
          description: "Parallel write requests when apply=true. Default 8.",
        },
        detailLimit: {
          type: "number",
          description: "Maximum unmatched/duplicate/error/sample details returned. Default 25.",
        },
      },
      required: ["priceLists", "items", "effectiveDate"],
    },
    handler: async (params: Record<string, unknown>) => {
      const priceLists = params.priceLists as PriceSyncListInput[];
      const items = params.items as PriceSyncItemInput[];
      const effectiveDate = String(params.effectiveDate ?? "").trim();
      const apply = (params.apply as boolean | undefined) ?? false;
      const concurrency = (params.concurrency as number | undefined) ?? 8;
      const detailLimit = (params.detailLimit as number | undefined) ?? DEFAULT_DETAIL_LIMIT;

      if (!Array.isArray(priceLists) || priceLists.length === 0) {
        throw new Error("priceLists must be a non-empty array");
      }
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error("items must be a non-empty array");
      }
      if (!effectiveDate) {
        throw new Error("effectiveDate is required");
      }

      const nomenclatureListTool = toolMap.get("bimp_nomenclature_readList");
      const readPriceTool = toolMap.get("bimp_priceList_readPrice");
      const createPriceTool = toolMap.get("bimp_priceList_createPrice");
      const updatePriceTool = toolMap.get("bimp_priceList_updatePrice");
      if (!nomenclatureListTool || !readPriceTool || !createPriceTool || !updatePriceTool) {
        throw new Error("Required nomenclature/priceList tools are not available");
      }

      const nomenclature: Array<Record<string, unknown>> = [];
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const response = (await client.request(
          nomenclatureListTool.metadata.method,
          nomenclatureListTool.metadata.path,
          { pagination: { offset, count: PAGE_SIZE } }
        )) as { success: boolean; data: Array<Record<string, unknown>> };

        const page = response.data ?? [];
        nomenclature.push(...page);
        if (page.length < PAGE_SIZE) break;
      }

      const byUuid = new Map(
        nomenclature
          .filter((item) => typeof item.uuid === "string")
          .map((item) => [item.uuid as string, item])
      );
      const byArticle = indexByKey(nomenclature, (item) => String(item.article ?? "").trim());
      const byNormalizedArticle = indexByKey(nomenclature, (item) =>
        normalizeMatchKey(String(item.article ?? ""))
      );
      const bySku = indexByKey(nomenclature, (item) => String(item.sku ?? "").trim());

      const matched: ResolvedPriceSyncItem[] = [];
      const unmatched: PriceSyncItemInput[] = [];
      const duplicateMatches: Array<{
        source: PriceSyncItemInput;
        matches: Array<Record<string, unknown>>;
      }> = [];

      for (const item of items) {
        if (item.nomenclatureUuid) {
          const nomenclatureItem = byUuid.get(item.nomenclatureUuid);
          if (nomenclatureItem) {
            matched.push({ source: item, nomenclature: nomenclatureItem, matchMethod: "uuid" });
          } else {
            unmatched.push(item);
          }
          continue;
        }

        const article = String(item.article ?? "").trim();
        const exactMatches = article ? byArticle.get(article) ?? [] : [];
        const normalizedMatches = article
          ? byNormalizedArticle.get(normalizeMatchKey(article)) ?? []
          : [];
        const skuMatches = item.sku ? bySku.get(String(item.sku).trim()) ?? [] : [];
        const matches =
          exactMatches.length > 0
            ? exactMatches
            : normalizedMatches.length > 0
              ? normalizedMatches
              : skuMatches;
        const matchMethod =
          exactMatches.length > 0
            ? "article"
            : normalizedMatches.length > 0
              ? "normalizedArticle"
              : "sku";

        if (matches.length === 0) {
          unmatched.push(item);
        } else if (matches.length > 1) {
          duplicateMatches.push({ source: item, matches });
        } else {
          matched.push({ source: item, nomenclature: matches[0], matchMethod });
        }
      }

      const existingByList = new Map<string, Map<string, PriceRecord>>();
      const existingSummary: Record<string, { total: number; withPrices: number }> = {};
      for (const priceList of priceLists) {
        const response = (await client.request(
          readPriceTool.metadata.method,
          readPriceTool.metadata.path,
          { priceListUuid: priceList.uuid }
        )) as { success: boolean; data: PriceRecord[] };

        const priceMap = new Map(
          (response.data ?? []).map((record) => [record.nomenclatureUuid, record])
        );
        existingByList.set(priceList.uuid, priceMap);
        existingSummary[priceList.name ?? priceList.uuid] = {
          total: priceMap.size,
          withPrices: [...priceMap.values()].filter((record) => record.prices.length > 0).length,
        };
      }

      const operations: PriceOperation[] = [];
      const missingPrices: Array<{ source: PriceSyncItemInput; priceList: PriceSyncListInput }> = [];

      for (const item of matched) {
        const nomenclatureUuid = String(item.nomenclature.uuid ?? "");
        for (const priceList of priceLists) {
          const priceKey = priceList.name && priceList.name in item.source.prices
            ? priceList.name
            : priceList.uuid;
          const rawAmount = item.source.prices[priceKey];
          const amount = typeof rawAmount === "number" ? roundMoney(rawAmount) : Number.NaN;
          if (!Number.isFinite(amount)) {
            missingPrices.push({ source: item.source, priceList });
            continue;
          }

          const existing = existingByList.get(priceList.uuid)?.get(nomenclatureUuid);
          const prices = [...(existing?.prices ?? [])].sort((a, b) =>
            Date.parse(a.date) - Date.parse(b.date)
          );
          const exactDate = prices.find((price) => price.date === effectiveDate);
          const latest = prices.at(-1);
          const baseOperation = {
            priceListName: priceList.name ?? priceList.uuid,
            priceListUuid: priceList.uuid,
            nomenclatureUuid,
            amount,
            article: item.source.article,
            sku: item.source.sku,
            sourceRow: item.source.sourceRow,
          };

          if (exactDate) {
            operations.push({
              ...baseOperation,
              action: sameMoney(exactDate.amount, amount) ? "skip" : "update",
              reason: sameMoney(exactDate.amount, amount)
                ? "same_amount_same_date"
                : "different_amount_same_date",
              date: exactDate.date,
              existingAmount: exactDate.amount,
              existingDate: exactDate.date,
            });
          } else if (latest && sameMoney(latest.amount, amount)) {
            operations.push({
              ...baseOperation,
              action: "skip",
              reason: "same_amount_latest_date",
              date: latest.date,
              existingAmount: latest.amount,
              existingDate: latest.date,
            });
          } else {
            operations.push({
              ...baseOperation,
              action: "create",
              reason: latest ? "different_amount_no_effective_date" : "missing_price",
              date: effectiveDate,
              existingAmount: latest?.amount,
              existingDate: latest?.date,
            });
          }
        }
      }

      const operationCounts: Record<string, Record<PriceOperation["action"], number>> = {};
      for (const priceList of priceLists) {
        operationCounts[priceList.name ?? priceList.uuid] = { create: 0, update: 0, skip: 0 };
      }
      for (const operation of operations) {
        operationCounts[operation.priceListName][operation.action] += 1;
      }

      const matchMethodCounts = matched.reduce<Record<string, number>>((acc, item) => {
        acc[item.matchMethod] = (acc[item.matchMethod] ?? 0) + 1;
        return acc;
      }, {});

      const writeOps = operations.filter((operation) => operation.action !== "skip");
      let successfulWrites = 0;
      const errors: Array<{ operation: PriceOperation; error: string }> = [];

      if (apply && duplicateMatches.length === 0 && missingPrices.length === 0) {
        const tasks = writeOps.map((operation) => async () => {
          const toolDef = operation.action === "create" ? createPriceTool : updatePriceTool;
          await client.request(toolDef.metadata.method, toolDef.metadata.path, {
            nomenclatureUuid: operation.nomenclatureUuid,
            priceListUuid: operation.priceListUuid,
            amount: operation.amount,
            date: operation.date,
          });
          return operation;
        });

        const results = await runInBatches(tasks, concurrency);
        for (let i = 0; i < results.length; i++) {
          const result = results[i];
          if (result.status === "fulfilled") {
            successfulWrites++;
          } else {
            errors.push({
              operation: writeOps[i],
              error: result.reason instanceof Error ? result.reason.message : String(result.reason),
            });
          }
        }
      }

      const compactSource = (item: PriceSyncItemInput) => ({
        article: item.article,
        sku: item.sku,
        nomenclatureUuid: item.nomenclatureUuid,
        name: item.name,
        sourceRow: item.sourceRow,
      });

      return {
        mode: apply ? "apply" : "dry-run",
        effectiveDate,
        sourceItems: items.length,
        nomenclatureFetched: nomenclature.length,
        matched: matched.length,
        unmatched: unmatched.length,
        duplicateMatches: duplicateMatches.length,
        missingPrices: missingPrices.length,
        matchMethodCounts,
        existingSummary,
        operationCounts,
        requestedWrites: apply ? writeOps.length : 0,
        successfulWrites,
        failedWrites: errors.length,
        plannedWrites: writeOps.length,
        samples: {
          unmatched: unmatched.slice(0, detailLimit).map(compactSource),
          duplicateMatches: duplicateMatches.slice(0, detailLimit).map((item) => ({
            source: compactSource(item.source),
            matches: item.matches.slice(0, 5).map((match) => ({
              uuid: match.uuid,
              article: match.article,
              sku: match.sku,
              name: match.name,
            })),
          })),
          missingPrices: missingPrices.slice(0, detailLimit).map((item) => ({
            source: compactSource(item.source),
            priceList: item.priceList.name ?? item.priceList.uuid,
          })),
          plannedWrites: writeOps.slice(0, detailLimit),
          errors: errors.slice(0, detailLimit),
        },
      };
    },
  };
}

function createFindByArticleTool(
  client: BimpClient,
  toolMap: Map<string, ToolDefinition>
): UtilityTool {
  return {
    name: "bimp_nomenclature_findByArticle",
    access: "read",
    description:
      "Find nomenclature records by article (SKU). Server-side article filtering on " +
      "/org2/nomenclature/api-readList is unreliable, so this tool paginates and filters " +
      "locally. Use exact=false for substring match.",
    inputSchema: {
      type: "object",
      properties: {
        article: { type: "string", description: "Article value to match" },
        exact: {
          type: "boolean",
          description: "When true (default), only exact case-insensitive matches are returned; when false, substring.",
        },
        limit: {
          type: "number",
          description: "Max matching items to return (default 50).",
        },
      },
      required: ["article"],
    },
    handler: async (params: Record<string, unknown>) => {
      const article = String(params.article ?? "").trim();
      if (!article) {
        throw new Error("article is required");
      }
      const exact = (params.exact as boolean | undefined) ?? true;
      const limit = (params.limit as number | undefined) ?? 50;

      const toolDef = toolMap.get("bimp_nomenclature_readList");
      if (!toolDef) {
        throw new Error("bimp_nomenclature_readList not available");
      }

      const needle = article.toLowerCase();
      const matches: Array<Record<string, unknown>> = [];

      let offset = 0;
      while (matches.length < limit) {
        const response = (await client.request(
          toolDef.metadata.method,
          toolDef.metadata.path,
          { pagination: { offset, count: PAGE_SIZE } }
        )) as { success: boolean; data: Array<Record<string, unknown>> };

        const page = response.data ?? [];
        if (page.length === 0) break;

        for (const item of page) {
          const itemArticle = String(item.article ?? item["Артикул"] ?? "").toLowerCase();
          const hit = exact ? itemArticle === needle : itemArticle.includes(needle);
          if (hit) {
            matches.push(item);
            if (matches.length >= limit) break;
          }
        }

        if (page.length < PAGE_SIZE) break;
        offset += PAGE_SIZE;
      }

      return { items: matches, count: matches.length };
    },
  };
}

export function createUtilityTools(
  client: BimpClient,
  toolMap: Map<string, ToolDefinition>
): UtilityTool[] {
  return [
    createFetchAllTool(client, toolMap),
    createBatchReadTool(client, toolMap),
    createBulkUpdateTool(client, toolMap),
    createPriceListSyncPricesTool(client, toolMap),
    createFindByArticleTool(client, toolMap),
  ];
}
