import { describe, it, expect, vi, beforeEach } from "vitest";
import type { BimpClient } from "../../src/client.js";
import { BimpApiError } from "../../src/errors.js";
import {
  buildToolList,
  formatResult,
  handleToolCall,
  parseFlags,
  suggestToolNames,
  type ServerContext,
} from "../../src/server-tools.js";
import type { Access, ListShape, ToolDefinition } from "../../src/tool-generator.js";
import { createUtilityTools } from "../../src/utilities.js";
import { createNomenclaturesTools } from "../../src/nomenclatures-extended.js";
import { createSalesAggregateTool } from "../../src/sales-aggregate-tool.js";
import { createInventoryTurnoversTool } from "../../src/inventory-turnovers-tool.js";

function def(name: string, path: string, access: Access, listShape: ListShape): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
    metadata: {
      method: "POST",
      path,
      tag: "T",
      paginationType: "none",
      pathParams: [],
      access,
      listShape,
      summary: "",
    },
  };
}

const defs = [
  def("bimp_salesInvoice_readList", "/org2/salesInvoice/api-readList", "read", "array"),
  def("bimp_salesInvoice_create", "/org2/salesInvoice/api-create", "write", "none"),
  def("bimp_salesInvoice_update", "/org2/salesInvoice/api-update", "write", "none"),
  def("bimp_salesInvoice_cancel", "/org2/salesInvoice/api-cancel", "write", "none"),
  def("bimp_writeOffOfInventories_readList", "/org2/writeOff/api-readList", "read", "rows"),
];

let request: ReturnType<typeof vi.fn>;

function makeCtx(over: Partial<Pick<ServerContext, "readOnly" | "writeSplit">> = {}): ServerContext {
  request = vi.fn().mockResolvedValue({ success: true, data: [] });
  const client = {
    request,
    listCompanies: vi.fn().mockResolvedValue([]),
    switchCompany: vi.fn(),
    describeCompany: vi.fn(),
  } as unknown as BimpClient;
  const toolMap = new Map(defs.map((d) => [d.name, d]));
  return {
    client,
    tools: defs,
    toolMap,
    utilities: [
      ...createUtilityTools(client, toolMap),
      createSalesAggregateTool(client),
      createInventoryTurnoversTool(client, toolMap),
      ...createNomenclaturesTools(client),
    ],
    readOnly: false,
    writeSplit: true,
    ...over,
  };
}

const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content[0].text ?? "";
const READ_ONLY_COPY = "Write operations are disabled: server runs with BIMP_MCP_READ_ONLY=true.";

describe("tool list", () => {
  it("tool list has 15 tools with annotations", () => {
    const list = buildToolList(makeCtx());
    expect(list).toHaveLength(15);
    expect(list.find((t) => t.name === "bimp_api")!.annotations).toMatchObject({ readOnlyHint: true });
    expect(list.find((t) => t.name === "bimp_api_write")!.annotations).toMatchObject({
      destructiveHint: true,
    });
    expect(list.find((t) => t.name === "bimp_auth_switchCompany")!.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
    });
  });

  it("read-only mode lists 11 tools", () => {
    const names = buildToolList(makeCtx({ readOnly: true })).map((t) => t.name);
    expect(names).toHaveLength(11);
    for (const n of ["bimp_api_write", "bimp_bulk_update", "bimp_nomenclatures_upsert", "bimp_priceList_syncPrices"]) {
      expect(names).not.toContain(n);
    }
  });

  it("legacy mode: bimp_api accepts writes", async () => {
    const ctx = makeCtx({ writeSplit: false });
    const list = buildToolList(ctx);
    expect(list).toHaveLength(14);
    expect(list.map((t) => t.name)).not.toContain("bimp_api_write");
    const api = list.find((t) => t.name === "bimp_api")!;
    expect(api.annotations).toMatchObject({ destructiveHint: true });
    expect(api.annotations).not.toHaveProperty("readOnlyHint");
    expect(api.description).toMatch(/salesInvoice: .*create/);

    await handleToolCall(ctx, "bimp_api", { tool_name: "bimp_salesInvoice_create", params: { a: 1 } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][3]).not.toEqual({ retry: true });
  });

  it("legacy mode keeps bimp_api_write callable", async () => {
    const ctx = makeCtx({ writeSplit: false });
    await handleToolCall(ctx, "bimp_api_write", { tool_name: "bimp_salesInvoice_create" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("read-only overrides legacy", async () => {
    const ctx = makeCtx({ writeSplit: false, readOnly: true });
    expect(buildToolList(ctx)).toHaveLength(11);
    const r = await handleToolCall(ctx, "bimp_api", { tool_name: "bimp_salesInvoice_create" });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe(READ_ONLY_COPY);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("parseFlags", () => {
  it("parses read-only and write-split", () => {
    expect(parseFlags({})).toEqual({ readOnly: false, writeSplit: true });
    expect(parseFlags({ BIMP_MCP_WRITE_SPLIT: "false" }).writeSplit).toBe(false);
    expect(parseFlags({ BIMP_MCP_WRITE_SPLIT: "0" }).writeSplit).toBe(false);
    expect(parseFlags({ BIMP_MCP_WRITE_SPLIT: "yes" }).writeSplit).toBe(true);
    expect(parseFlags({ BIMP_MCP_READ_ONLY: "1" }).readOnly).toBe(true);
    expect(parseFlags({ BIMP_MCP_READ_ONLY: "true" }).readOnly).toBe(true);
  });
});

describe("routing", () => {
  let ctx: ServerContext;
  beforeEach(() => {
    ctx = makeCtx();
  });

  it("bimp_api rejects write ops", async () => {
    const r = await handleToolCall(ctx, "bimp_api", { tool_name: "bimp_salesInvoice_create" });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("bimp_salesInvoice_create is a write operation. Use bimp_api_write.");
    expect(request).not.toHaveBeenCalled();
  });

  it("bimp_api_write rejects read ops", async () => {
    const r = await handleToolCall(ctx, "bimp_api_write", { tool_name: "bimp_salesInvoice_readList" });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("bimp_salesInvoice_readList is a read operation. Use bimp_api.");
    expect(request).not.toHaveBeenCalled();
  });

  it("read-only mode rejects direct write names and every other write route", async () => {
    const ro = makeCtx({ readOnly: true });
    const routes: Array<[string, Record<string, unknown>]> = [
      ["bimp_salesInvoice_create", {}],
      ["bimp_api_write", { tool_name: "bimp_salesInvoice_create" }],
      ["bimp_api", { tool_name: "bimp_salesInvoice_create" }],
      ["bimp_bulk_update", { tool: "bimp_salesInvoice_update", items: [{ uuid: "a" }] }],
      ["bimp_nomenclatures_upsert", { name: "x" }],
      ["bimp_priceList_syncPrices", {}],
    ];
    for (const [name, args] of routes) {
      const r = await handleToolCall(ro, name, args);
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toBe(READ_ONLY_COPY);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("bimp_api passes retry for reads, bimp_api_write does not", async () => {
    await handleToolCall(ctx, "bimp_api", { tool_name: "bimp_salesInvoice_readList" });
    expect(request.mock.calls[0][3]).toEqual({ retry: true });
    await handleToolCall(ctx, "bimp_api_write", { tool_name: "bimp_salesInvoice_create" });
    expect(request.mock.calls[1][3]).not.toEqual({ retry: true });
  });

  it("direct generated names stay routable", async () => {
    await handleToolCall(ctx, "bimp_salesInvoice_readList", {});
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("BimpApiError becomes isError text", async () => {
    request.mockRejectedValue(new BimpApiError(400, "POST", "/p", ["bad"], [], "bad"));
    const r = await handleToolCall(ctx, "bimp_api", { tool_name: "bimp_salesInvoice_readList" });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("BIMP 400 POST /p: bad");
  });

  it("unknown tool suggests close names", async () => {
    const r = await handleToolCall(ctx, "bimp_api", { tool_name: "bimp_salesInvoices_readList" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("bimp_salesInvoice_readList");
    expect(text(r)).toContain("Use bimp_api_schema with entity to list operations.");
    const names = text(r).match(/Did you mean: (.*?)\?/)![1].split(", ");
    expect(names.length).toBeLessThanOrEqual(10);
  });

  it("bimp_api applies fields/light to rows-shaped lists", async () => {
    request.mockResolvedValue({
      success: true,
      data: { rows: [{ uuid: "1", name: "a", warehouse: { uuid: "w", name: "W", x: 1 }, extra: 2 }], total: 1 },
    });
    const r = await handleToolCall(ctx, "bimp_api", {
      tool_name: "bimp_writeOffOfInventories_readList",
      fields: ["uuid", "warehouse"],
      light: true,
    });
    const out = JSON.parse(text(r));
    expect(out.data.rows[0]).toEqual({ uuid: "1", warehouse: { uuid: "w", name: "W" } });
    expect(out.data.total).toBe(1);
  });
});

describe("utility access guards", () => {
  it("read-only utilities reject write ops", async () => {
    const ctx = makeCtx();
    const a = await handleToolCall(ctx, "bimp_batch_read", { tool: "bimp_salesInvoice_cancel", uuids: ["a"] });
    const b = await handleToolCall(ctx, "bimp_fetch_all", { tool: "bimp_salesInvoice_create" });
    for (const r of [a, b]) {
      expect(r.isError).toBe(true);
      expect(text(r)).toContain("is not a read operation");
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("bulk_update accepts only update/upsert ops", async () => {
    const ctx = makeCtx();
    const bad = await handleToolCall(ctx, "bimp_bulk_update", {
      tool: "bimp_salesInvoice_cancel",
      items: [{ uuid: "a" }],
    });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("accepts only update/upsert operations");
    expect(request).not.toHaveBeenCalled();

    const ok = await handleToolCall(ctx, "bimp_bulk_update", {
      tool: "bimp_salesInvoice_update",
      items: [{ uuid: "a" }],
    });
    expect(ok.isError).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("formatResult", () => {
  it("is compact", () => {
    expect(formatResult({ a: [1, 2], b: { c: 1 } })).not.toContain("\n");
  });

  it("truncates data.rows", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => ({ id: i, pad: "x".repeat(90) }));
    const out = formatResult({ success: true, data: { rows, total: 2000 } }, 20_000);
    expect(out.length).toBeLessThanOrEqual(20_000);
    const parsed = JSON.parse(out);
    expect(parsed._truncated.total).toBe(2000);
    expect(parsed._truncated.returned).toBe(parsed.data.rows.length);
    expect(parsed.data.rows.length).toBeLessThan(2000);
  });
});

describe("suggestToolNames", () => {
  it("includes the true name and caps at 10", () => {
    const names = Array.from({ length: 30 }, (_, i) => `bimp_salesInvoice_readList${i}`).concat(
      "bimp_salesInvoice_readList"
    );
    const out = suggestToolNames("bimp_salesInvoices_readList", names);
    expect(out).toContain("bimp_salesInvoice_readList");
    expect(out.length).toBeLessThanOrEqual(10);
  });
});
