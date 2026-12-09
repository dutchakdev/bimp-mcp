import { describe, it, expect, vi, beforeEach } from "vitest";
import type { BimpClient } from "../../src/client.js";
import { BimpApiError } from "../../src/errors.js";
import { getListItems } from "../../src/list-shape.js";
import {
  buildToolList,
  formatResult,
  handleToolCall,
  MAX_RESPONSE_SIZE,
  modeLine,
  parseFlags,
  suggestToolNames,
  type ServerContext,
} from "../../src/server-tools.js";
import type { Access, ListShape, ToolDefinition } from "../../src/tool-generator.js";
import { createUtilityTools, type UtilityTool } from "../../src/utilities.js";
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
      idempotentHint: false,
    });
    for (const n of ["bimp_bulk_update", "bimp_nomenclatures_upsert", "bimp_priceList_syncPrices"]) {
      const annotations = list.find((t) => t.name === n)!.annotations;
      expect(annotations, n).toMatchObject({ destructiveHint: true });
      expect(annotations, n).not.toHaveProperty("readOnlyHint");
    }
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
    expect(request.mock.calls[0][3]?.retry).toBeUndefined();
  });

  it("legacy mode keeps bimp_api_write callable", async () => {
    const ctx = makeCtx({ writeSplit: false });
    await handleToolCall(ctx, "bimp_api_write", { tool_name: "bimp_salesInvoice_create" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("bimp_api description names the write route per mode and uses a real example (M1)", () => {
    const split = buildToolList(makeCtx()).find((t) => t.name === "bimp_api")!.description!;
    expect(split).toContain("Write operations live in bimp_api_write.");
    const ro = buildToolList(makeCtx({ readOnly: true })).find((t) => t.name === "bimp_api")!.description!;
    expect(ro).not.toContain("bimp_api_write");
    expect(ro).toContain("Write operations are disabled (BIMP_MCP_READ_ONLY=true).");
    for (const d of [split, ro]) {
      expect(d).toContain("bimp_salesInvoice_read");
      expect(d).not.toContain("bimp_nomenclature_read");
    }
    const batch = makeCtx().utilities.find((t) => t.name === "bimp_batch_read")!;
    const toolProp = batch.inputSchema.properties.tool as { description: string };
    expect(toolProp.description).toBe("Name of a read tool (e.g. bimp_salesInvoice_read)");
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

  it("normalizes case and whitespace; unknown READ_ONLY values fail closed (I2)", () => {
    const warn = vi.fn();
    for (const v of ["TRUE", " true ", "True", "yes", "on", "enabled"]) {
      expect(parseFlags({ BIMP_MCP_READ_ONLY: v }, warn).readOnly, JSON.stringify(v)).toBe(true);
    }
    for (const v of ["", "off", "OFF", "false", "0", "no", " No "]) {
      expect(parseFlags({ BIMP_MCP_READ_ONLY: v }, warn).readOnly, JSON.stringify(v)).toBe(false);
    }
    // only the unrecognised value warns, once, and names it
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('"enabled"');
    expect(warn.mock.calls[0][0]).not.toContain("\n");
  });

  it("write split turns off only for false/0/no/off, any case (I2)", () => {
    expect(parseFlags({ BIMP_MCP_WRITE_SPLIT: "FALSE" }).writeSplit).toBe(false);
    expect(parseFlags({ BIMP_MCP_WRITE_SPLIT: "No" }).writeSplit).toBe(false);
    expect(parseFlags({ BIMP_MCP_WRITE_SPLIT: " off " }).writeSplit).toBe(false);
    expect(parseFlags({ BIMP_MCP_WRITE_SPLIT: "" }).writeSplit).toBe(true);
    expect(parseFlags({ BIMP_MCP_WRITE_SPLIT: "whatever" }).writeSplit).toBe(true);
  });

  it("formats the startup mode line (I2)", () => {
    expect(modeLine({ readOnly: false, writeSplit: true })).toBe("bimp-mcp: mode=split read-only=false");
    expect(modeLine({ readOnly: true, writeSplit: false })).toBe("bimp-mcp: mode=legacy read-only=true");
  });
});

describe("default-deny access (I3)", () => {
  function mysteryDef(): ToolDefinition {
    const d = def("bimp_mystery_doThing", "/org2/mystery/api-doThing", "read", "none");
    (d.metadata as { access?: Access }).access = undefined;
    return d;
  }

  it("a generated op with undefined access is hidden and refused in read-only mode", async () => {
    const ctx = makeCtx({ readOnly: true });
    const mystery = mysteryDef();
    ctx.tools = [...ctx.tools, mystery];
    ctx.toolMap.set(mystery.name, mystery);
    const api = buildToolList(ctx).find((t) => t.name === "bimp_api")!;
    expect(api.description).not.toContain("doThing");
    for (const [name, args] of [
      ["bimp_api", { tool_name: mystery.name }],
      [mystery.name, {}],
    ] as Array<[string, Record<string, unknown>]>) {
      const r = await handleToolCall(ctx, name, args);
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toBe(READ_ONLY_COPY);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("bimp_api refuses an op with undefined access in split mode", async () => {
    const ctx = makeCtx();
    const mystery = mysteryDef();
    ctx.toolMap.set(mystery.name, mystery);
    const r = await handleToolCall(ctx, "bimp_api", { tool_name: mystery.name });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("bimp_mystery_doThing is a write operation. Use bimp_api_write.");
    expect(request).not.toHaveBeenCalled();
  });

  it("a utility with undefined access is hidden and refused in read-only mode", async () => {
    const ctx = makeCtx({ readOnly: true });
    const handler = vi.fn(async () => ctx.client.request("POST", "/org2/mystery/api-doThing", {}));
    ctx.utilities = [
      ...ctx.utilities,
      {
        name: "bimp_mystery_tool",
        description: "mystery",
        inputSchema: { type: "object", properties: {} },
        handler,
      } as unknown as UtilityTool,
    ];
    expect(buildToolList(ctx).map((t) => t.name)).not.toContain("bimp_mystery_tool");
    const r = await handleToolCall(ctx, "bimp_mystery_tool", {});
    expect(r.isError).toBe(true);
    expect(text(r)).toBe(READ_ONLY_COPY);
    expect(handler).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("a utility with undefined access gets write annotations when listed", () => {
    const ctx = makeCtx();
    ctx.utilities = [
      ...ctx.utilities,
      {
        name: "bimp_mystery_tool",
        description: "mystery",
        inputSchema: { type: "object", properties: {} },
        handler: vi.fn(),
      } as unknown as UtilityTool,
    ];
    const t = buildToolList(ctx).find((x) => x.name === "bimp_mystery_tool")!;
    expect(t.annotations).toMatchObject({ destructiveHint: true });
    expect(t.annotations).not.toHaveProperty("readOnlyHint");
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
    expect(request.mock.calls[1][3]?.retry).toBeUndefined();
  });

  it("direct generated names stay routable", async () => {
    await handleToolCall(ctx, "bimp_salesInvoice_readList", {});
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][3]).toEqual({ retry: true });
  });

  it("split mode rejects a direct generated write name before any request (M3)", async () => {
    const r = await handleToolCall(ctx, "bimp_salesInvoice_create", {});
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("bimp_salesInvoice_create is a write operation. Use bimp_api_write.");
    expect(request).not.toHaveBeenCalled();
  });

  it("legacy mode keeps direct generated write names working (M3)", async () => {
    const legacy = makeCtx({ writeSplit: false });
    const r = await handleToolCall(legacy, "bimp_salesInvoice_create", { a: 1 });
    expect(r.isError).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][2]).toEqual({ a: 1 });
    expect(request.mock.calls[0][3]?.retry).toBeUndefined();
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

  it("fetch_all enrich refuses a derived read op that is not a read, before any request (I3)", async () => {
    const ctx = makeCtx();
    const badRead = def("bimp_salesInvoice_read", "/org2/salesInvoice/api-read", "write", "none");
    ctx.toolMap.set(badRead.name, badRead);
    request.mockResolvedValue({ success: true, data: [{ uuid: "a" }] });
    const r = await handleToolCall(ctx, "bimp_fetch_all", { tool: "bimp_salesInvoice_readList", enrich: true });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("bimp_salesInvoice_read is not a read operation");
    expect(request).not.toHaveBeenCalled();
  });

  it("turnovers refuses a readTurnovers op that is not a read, before any request (I3)", async () => {
    const ctx = makeCtx();
    const badOp = def("bimp_inventory_readTurnovers", "/org2/inventory/api-readTurnovers", "write", "array");
    ctx.toolMap.set(badOp.name, badOp);
    const r = await handleToolCall(ctx, "bimp_inventory_turnovers", { dateFrom: "2026-11-01", dateTo: "2026-11-30" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("bimp_inventory_readTurnovers is not a read operation");
    expect(request).not.toHaveBeenCalled();
  });

  it("guard errors name the write route for the mode (M2)", async () => {
    const args = { tool: "bimp_salesInvoice_cancel", uuids: ["a"] };
    const split = await handleToolCall(makeCtx(), "bimp_batch_read", args);
    expect(text(split)).toBe("Error: bimp_salesInvoice_cancel is not a read operation. Use bimp_api_write for write operations.");
    const legacy = await handleToolCall(makeCtx({ writeSplit: false }), "bimp_batch_read", args);
    expect(text(legacy)).toBe("Error: bimp_salesInvoice_cancel is not a read operation. Use bimp_api for write operations.");
    const ro = await handleToolCall(makeCtx({ readOnly: true }), "bimp_batch_read", args);
    expect(text(ro)).toBe(`Error: bimp_salesInvoice_cancel is not a read operation. ${READ_ONLY_COPY}`);
    for (const r of [split, legacy, ro]) expect(r.isError).toBe(true);

    const bulk = await handleToolCall(makeCtx({ writeSplit: false }), "bimp_bulk_update", {
      tool: "bimp_salesInvoice_cancel",
      items: [{ uuid: "a" }],
    });
    expect(bulk.isError).toBe(true);
    expect(text(bulk)).toBe(
      "Error: bimp_salesInvoice_cancel is not allowed: bimp_bulk_update accepts only update/upsert operations. " +
        "Use bimp_api for create, cancel, delete and other single operations."
    );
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

  it("uses a neutral hint by default and the caller's hint when given (I1)", () => {
    const items = Array.from({ length: 500 }, (_, i) => ({ id: i, pad: "x".repeat(90) }));
    const neutral = JSON.parse(formatResult({ items }, 10_000));
    expect(neutral._truncated.message).toMatch(/^Response truncated: showing \d+ of 500 items\./);
    expect(neutral._truncated.message).not.toContain("skip");
    const custom = JSON.parse(formatResult({ items }, 10_000, (n) => `Try ${n}.`));
    expect(custom._truncated.message).toContain(`Try ${custom._truncated.returned}.`);
  });
});

describe("list location (I1)", () => {
  it("finds a top-level rows array and keeps every sibling key", () => {
    const loc = getListItems({ period: ["a", "b"], totals: { x: 1 }, rows: [1, 2, 3], meta: { y: 2 } })!;
    expect(loc.items).toEqual([1, 2, 3]);
    expect(loc.replace([1])).toEqual({ period: ["a", "b"], totals: { x: 1 }, rows: [1], meta: { y: 2 } });
  });

  it("checks items, data, data.rows and data.items before top-level rows", () => {
    expect(getListItems({ items: [1], rows: [2] })!.items).toEqual([1]);
    expect(getListItems({ data: [1], rows: [2] })!.items).toEqual([1]);
    expect(getListItems({ data: { rows: [1] }, rows: [2] })!.items).toEqual([1]);
    expect(getListItems({ data: { items: [1] }, rows: [2] })!.items).toEqual([1]);
  });
});

describe("output truncation through handleToolCall (I1)", () => {
  const turnoversDef = def("bimp_inventory_readTurnovers", "/org2/inventory/api-readTurnovers", "read", "array");

  it("turnovers output above the limit stays valid JSON and keeps totals and meta", async () => {
    const ctx = makeCtx();
    ctx.toolMap.set(turnoversDef.name, turnoversDef);
    const source = Array.from({ length: 1000 }, (_, i) => ({
      warehouse: { uuid: `wh-${i % 7}`, name: `Warehouse number ${i % 7} `.padEnd(40, "w") },
      nomenclature: { uuid: `nom-${i}`, name: `Nomenclature item ${i} `.padEnd(40, "n") },
      quantity: { opening: 5, receipt: 3, sale: 1 + (i % 9), writeOff: 0, transfer: 0, closing: 7 },
      cost: { opening: 1.5, receipt: 0.9, sale: 0.3, writeOff: 0, transfer: 0, closing: 2.1 },
    }));
    request.mockImplementation(async (_m: string, _p: string, body: { pagination: { offset: number } }) => ({
      success: true,
      data: source.slice(body.pagination.offset, body.pagination.offset + 100),
    }));
    const r = await handleToolCall(ctx, "bimp_inventory_turnovers", {
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
      groupBy: "nomenclature_warehouse",
      limit: 1000,
    });
    expect(r.isError).toBeUndefined();
    const raw = text(r);
    expect(raw.length).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
    const out = JSON.parse(raw);
    expect(Object.keys(out).slice(0, 4)).toEqual(["period", "groupBy", "totals", "meta"]);
    expect(out.totals.qty.sale).toBe(source.reduce((s, x) => s + x.quantity.sale, 0));
    expect(out.meta.sourceRows).toBe(1000);
    expect(out._truncated.total).toBe(1000);
    expect(out._truncated.returned).toBe(out.rows.length);
    expect(out.rows.length).toBeGreaterThan(0);
    expect(out.rows.length).toBeLessThan(1000);
    expect(out._truncated.message).toContain("limit");
    expect(out._truncated.message).toContain("groupBy");
  });

  it("bimp_api truncation hint mentions pagination", async () => {
    const ctx = makeCtx();
    request.mockResolvedValue({
      success: true,
      data: Array.from({ length: 2000 }, (_, i) => ({ uuid: `u${i}`, pad: "x".repeat(60) })),
    });
    const r = await handleToolCall(ctx, "bimp_api", { tool_name: "bimp_salesInvoice_readList" });
    const out = JSON.parse(text(r));
    expect(out.success).toBe(true);
    expect(out._truncated.total).toBe(2000);
    expect(out._truncated.message).toContain("pagination");
  });

  it("fetch_all truncation sets count to the returned length and hasMore true", async () => {
    const ctx = makeCtx();
    request.mockResolvedValue({
      success: true,
      data: Array.from({ length: 1000 }, (_, i) => ({ uuid: `u${i}`, pad: "x".repeat(150) })),
    });
    const r = await handleToolCall(ctx, "bimp_fetch_all", { tool: "bimp_salesInvoice_readList" });
    const out = JSON.parse(text(r));
    expect(out._truncated.total).toBe(1000);
    expect(out.items.length).toBe(out._truncated.returned);
    expect(out.count).toBe(out.items.length);
    expect(out.hasMore).toBe(true);
    expect(out._truncated.message).toContain("skip");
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

describe("bimp_auth_listCompanies", () => {
  it("returns the company context: the pinned company, its legal entities and the account's companies", async () => {
    const ctx = makeCtx();
    vi.mocked(ctx.client.describeCompany).mockResolvedValue({
      mode: "service",
      company: { code: "000001220", name: "HEYLOVE" },
      organizations: ["ТОВ ХЕЙЛАВ"],
      companies: [{ code: "000001220", name: "HEYLOVE", active: true }],
      note: "n",
    });
    const r = await handleToolCall(ctx, "bimp_auth_listCompanies", {});
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(text(r)).company).toEqual({ code: "000001220", name: "HEYLOVE" });
  });

  it("reports the real failure instead of answering with a fallback", async () => {
    const ctx = makeCtx();
    vi.mocked(ctx.client.describeCompany).mockRejectedValue(new Error("BIMP auth service error: 403 on GET /v1/token"));
    const r = await handleToolCall(ctx, "bimp_auth_listCompanies", {});
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("403 on GET /v1/token");
    expect(ctx.client.listCompanies).not.toHaveBeenCalled();
  });
});
