import { describe, it, expect, vi } from "vitest";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSpec } from "../../src/spec-loader.js";
import { generateTools, type ToolDefinition } from "../../src/tool-generator.js";
import { describeOperation, describeEntity, type ParamDoc } from "../../src/schema-describe.js";
import { handleToolCall, type ServerContext } from "../../src/server-tools.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BimpClient } from "../../src/client.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const realTools = generateTools(loadSpec(ROOT).spec);

function tool(over: Partial<ToolDefinition> & { name: string }): ToolDefinition {
  return {
    description: over.name,
    inputSchema: { type: "object", properties: {} },
    metadata: {
      method: "POST",
      path: "/org2/inventory/api-readTurnovers",
      tag: "Inventory",
      paginationType: "offset",
      pathParams: [],
      access: "read",
      listShape: "array",
      summary: "Turnovers",
    },
    ...over,
  };
}

const turnovers = tool({
  name: "bimp_inventory_readTurnovers",
  inputSchema: {
    type: "object",
    properties: {
      dateFrom: { type: "string", description: 'see <a href="https://x">/warehouse/api-readList</a> ' + "x".repeat(300) },
      dateTo: { type: "string" },
      status: { type: "string", enum: ["a", "b"] },
      pagination: {
        type: "object",
        properties: { offset: { type: "integer" }, count: { type: "integer" } },
      },
    },
    required: ["dateFrom", "dateTo"],
  },
  responseSchema: {
    type: "array",
    items: {
      type: "object",
      properties: {
        warehouse: { type: "object", properties: { uuid: { type: "string" }, name: { type: "string" } } },
        quantity: { type: "object", properties: { sale: { type: "number" }, buy: { type: "number" } } },
      },
    },
  },
});

function depth(params: ParamDoc[]): number {
  return params.length === 0 ? 0 : 1 + Math.max(...params.map((p) => depth(p.children ?? [])));
}

describe("describeOperation", () => {
  it("describes allOf params with required flags", () => {
    const d = describeOperation(turnovers);
    expect(d.params.find((p) => p.name === "dateFrom")).toMatchObject({ type: "string", required: true });
    expect(d.params.find((p) => p.name === "status")).toMatchObject({ required: false, enum: ["a", "b"] });
    const pg = d.params.find((p) => p.name === "pagination")!;
    expect(pg.children!.map((c) => c.name)).toEqual(expect.arrayContaining(["offset", "count"]));
    expect(d).toMatchObject({ tool: "bimp_inventory_readTurnovers", access: "read", pagination: "offset" });
  });

  it("descriptions are stripped and capped", () => {
    const d = describeOperation(turnovers);
    const desc = d.params.find((p) => p.name === "dateFrom")!.description!;
    expect(desc).not.toContain("<a");
    expect(desc.length).toBeLessThanOrEqual(120);
    const all = describeOperation(realTools.find((t) => t.name === "bimp_salesInvoice_create")!);
    const walk = (ps: ParamDoc[]) =>
      ps.forEach((p) => {
        if (p.description) {
          expect(p.description).not.toContain("<a");
          expect(p.description.length).toBeLessThanOrEqual(120);
        }
        walk(p.children ?? []);
      });
    walk(all.params);
  });

  it("nesting stops at depth 3", () => {
    const deep = tool({
      name: "bimp_x_create",
      inputSchema: {
        type: "object",
        properties: {
          l1: {
            type: "object",
            properties: {
              l2: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    l3: { type: "object", properties: { l4: { type: "object", properties: { l5: { type: "string" } } } } },
                  },
                },
              },
            },
          },
        },
      },
    });
    const d = describeOperation(deep);
    expect(depth(d.params)).toBe(3);
    expect(d.params[0].children![0].type).toBe("array<object>");
  });

  it("merges nested allOf when describing a param (M6)", () => {
    const d = describeOperation(
      tool({
        name: "bimp_integrationSettings_create",
        inputSchema: {
          type: "object",
          properties: {
            organizationForPrint: {
              type: "object",
              allOf: [
                {
                  type: "object",
                  properties: { uuid: { type: "string" }, name: { type: "string" } },
                  required: ["uuid", "name"],
                },
                {
                  allOf: [
                    { type: "object", properties: { isVatPayer: { type: "boolean" } }, required: ["isVatPayer"] },
                  ],
                },
              ],
            },
          },
          required: ["organizationForPrint"],
        },
      })
    );
    const org = d.params.find((p) => p.name === "organizationForPrint")!;
    expect(org).toMatchObject({ type: "object", required: true });
    expect(org.children).toEqual([
      { name: "uuid", type: "string", required: true },
      { name: "name", type: "string", required: true },
      { name: "isVatPayer", type: "boolean", required: true },
    ]);
  });

  it("falls back to items.enum for array params (M6)", () => {
    const d = describeOperation(
      tool({
        name: "bimp_counterparty_readList",
        inputSchema: {
          type: "object",
          properties: {
            types: {
              type: "array",
              items: { type: "string", enum: ["isCustomer", "isSupplier", "isSoleProprietor"] },
            },
          },
        },
      })
    );
    expect(d.params.find((p) => p.name === "types")).toMatchObject({
      type: "array<string>",
      enum: ["isCustomer", "isSupplier", "isSoleProprietor"],
    });
  });

  it("response lists data fields", () => {
    const d = describeOperation(turnovers);
    expect(d.response).toEqual(expect.arrayContaining(["warehouse.name", "quantity.sale"]));
  });

  it("real spec size budget", () => {
    const create = realTools.find((t) => t.name === "bimp_salesInvoice_create")!;
    expect(JSON.stringify(describeOperation(create)).length).toBeLessThan(8000);
  });
});

describe("describeEntity", () => {
  it("lists an entity's operations", () => {
    const list = describeEntity("inventory", realTools);
    expect(list).toContainEqual(expect.objectContaining({ tool: "bimp_inventory_readTurnovers", access: "read" }));
  });

  it("treats - and _ as equal in entity names", () => {
    const a = describeEntity("nomenclature_group", realTools).map((x) => x.tool);
    const b = describeEntity("nomenclature-group", realTools).map((x) => x.tool);
    expect(a.length).toBeGreaterThan(0);
    expect(a).toEqual(b);
  });

  it("returns [] for unknown entity", () => {
    expect(describeEntity("nope", realTools)).toEqual([]);
  });
});

describe("bimp_api_schema handler", () => {
  const request = vi.fn();
  const toolMap = new Map(realTools.map((t) => [t.name, t]));
  const mk = (readOnly = false): ServerContext => ({
    client: { request } as unknown as BimpClient,
    tools: realTools,
    toolMap,
    utilities: [],
    readOnly,
    writeSplit: true,
  });
  const body = (r: CallToolResult) => (r.content[0] as { text?: string }).text ?? "";

  it("requires tool_name or entity", async () => {
    const r = await handleToolCall(mk(), "bimp_api_schema", {});
    expect(r.isError).toBe(true);
    expect(body(r)).toContain("Provide tool_name or entity.");
  });

  it("describes an operation, including writes in read-only mode, without calling the API", async () => {
    const r = await handleToolCall(mk(true), "bimp_api_schema", { tool_name: "bimp_salesInvoice_create" });
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(body(r))).toMatchObject({ tool: "bimp_salesInvoice_create", access: "write" });
    expect(request).not.toHaveBeenCalled();
  });

  it("tool_name wins over entity", async () => {
    const r = await handleToolCall(mk(), "bimp_api_schema", {
      tool_name: "bimp_inventory_readTurnovers",
      entity: "salesInvoice",
    });
    expect(JSON.parse(body(r)).tool).toBe("bimp_inventory_readTurnovers");
  });

  it("unknown tool_name uses the unknown-tool copy", async () => {
    const r = await handleToolCall(mk(), "bimp_api_schema", { tool_name: "bimp_salesInvoice_creat" });
    expect(r.isError).toBe(true);
    expect(body(r)).toMatch(/^Unknown tool: bimp_salesInvoice_creat\. Did you mean: .*bimp_salesInvoice_create.*\? Use bimp_api_schema with entity to list operations\.$/);
  });

  it("lists an entity and suggests on unknown entity", async () => {
    const ok = await handleToolCall(mk(), "bimp_api_schema", { entity: "inventory" });
    expect(JSON.parse(body(ok)).operations).toContainEqual(
      expect.objectContaining({ tool: "bimp_inventory_readTurnovers" })
    );
    const bad = await handleToolCall(mk(), "bimp_api_schema", { entity: "salesInvoic" });
    expect(bad.isError).toBe(true);
    expect(body(bad)).toMatch(/^Unknown entity: salesInvoic\. Did you mean: .*salesInvoice/);
  });
});
