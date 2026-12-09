import { describe, it, expect, vi } from "vitest";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BimpClient } from "../../src/client.js";
import { generateTools } from "../../src/tool-generator.js";
import { loadSpec } from "../../src/spec-loader.js";
import { buildUtilities } from "../../src/build-utilities.js";
import { handleToolCall, type ServerContext } from "../../src/server-tools.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const live = process.env.BIMP_AUTH_PROVIDER === "service" && !!process.env.BIMP_AUTH_KEY;

/** Previous full calendar month, computed at run time. */
function previousMonth(now = new Date()) {
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const last = new Date(next.getTime() - 86_400_000);
  const day = (d: Date) => d.toISOString().slice(0, 10);
  return {
    dateFrom: day(first),
    dateTo: day(last),
    period: [first.toISOString(), next.toISOString()],
  };
}

describe.skipIf(!live)("live read-only (service mode)", () => {
  const client = new BimpClient({
    authProvider: "service",
    authUrl: process.env.BIMP_AUTH_URL ?? "",
    authKey: process.env.BIMP_AUTH_KEY ?? "",
    baseUrl: process.env.BIMP_BASE_URL,
  });
  const { spec } = loadSpec(resolve(__dirname, "../.."));
  const tools = generateTools(spec);
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const ctx: ServerContext = {
    client,
    tools,
    toolMap,
    utilities: buildUtilities(client, toolMap),
    readOnly: true, // hard-coded: live tests must never be able to write
    writeSplit: true,
  };

  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await handleToolCall(ctx, name, args);
    const text = (res.content[0] as { text: string }).text;
    return { isError: Boolean(res.isError), text };
  };
  const json = async (name: string, args: Record<string, unknown>) => {
    const r = await call(name, args);
    expect(r.isError, r.isError ? r.text.slice(0, 200) : "").toBe(false);
    return JSON.parse(r.text);
  };

  const month = previousMonth();

  it("bimp_api reads with projection", async () => {
    const res = await json("bimp_api", {
      tool_name: "bimp_salesInvoice_readList",
      params: { pagination: { offset: 0, count: 3 } },
      fields: ["uuid", "date"],
    });
    const items: Array<Record<string, unknown>> = res.data ?? res.items;
    expect(items.length).toBeGreaterThan(0);
    expect(items.length).toBeLessThanOrEqual(3);
    for (const it of items) {
      expect(Object.keys(it).every((k) => k === "uuid" || k === "date")).toBe(true);
    }
  });

  it("BIMP validation error is surfaced", async () => {
    const r = await call("bimp_api", {
      tool_name: "bimp_inventory_readMovements",
      params: { pagination: { offset: 0, count: 1 } },
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("period");
  });

  it("write is refused before any request", async () => {
    const spy = vi.spyOn(client, "request");
    try {
      const r = await call("bimp_api_write", { tool_name: "bimp_salesInvoice_create" });
      expect(r.isError).toBe(true);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("schema discovery", async () => {
    const res = await json("bimp_api_schema", { tool_name: "bimp_inventory_readTurnovers" });
    const params: Array<{ name: string; required?: boolean }> = res.params;
    const dateFrom = params.find((p) => p.name === "dateFrom");
    expect(dateFrom).toBeDefined();
    expect(dateFrom!.required).toBe(true);
  });

  it("rows-shaped list paginates", async () => {
    const res = await json("bimp_fetch_all", {
      tool: "bimp_writeOffOfInventories_readList",
      limit: 5,
    });
    expect(res.items.length).toBeLessThanOrEqual(5);
  });

  it("concurrent pages equal sequential pages", async () => {
    const base = {
      tool: "bimp_inventory_readMovements",
      filters: { period: month.period, documentTypes: ["salesInvoice"] },
      limit: 250,
    };
    const key = (r: { document?: { uuid?: string }; nomenclature?: { uuid?: string }; quantity?: unknown }) =>
      `${r.document?.uuid}|${r.nomenclature?.uuid}|${r.quantity}`;
    const concurrent = await json("bimp_fetch_all", { ...base, pageConcurrency: 4 });
    const sequential = await json("bimp_fetch_all", { ...base, pageConcurrency: 1 });
    // More than one page, so the concurrent window is actually exercised.
    expect(sequential.items.length).toBeGreaterThan(100);
    expect(concurrent.items.length).toBe(sequential.items.length);
    expect(concurrent.items.map(key)).toEqual(sequential.items.map(key));
  });

  it("cursor pagination", async (ctx) => {
    const orgs = await json("bimp_fetch_all", { tool: "bimp_organization_readList", limit: 1 });
    const whs = await json("bimp_fetch_all", { tool: "bimp_warehouse_readList", limit: 1 });
    expect(orgs.items.length).toBeGreaterThan(0);
    expect(whs.items.length).toBeGreaterThan(0);
    const orgId = orgs.items[0].uuid;
    const warehouseId = whs.items[0].uuid;
    const res = await json("bimp_fetch_all", {
      tool: "bimp_inventory_readList_cursor",
      filters: { orgId, warehouseId },
      limit: 150,
    });
    // The service company has no cursor stock (empty data.items, also seen via
    // the v0.6 client), so skip visibly instead of passing vacuously.
    if (res.items.length === 0) {
      ctx.skip("inventory cursor returned no items for the service company (verified upstream behaviour)");
    }
    expect(res.items.length).toBeGreaterThan(0);
    expect(res.items.length).toBeLessThanOrEqual(150);
    const ids = res.items.map((i: Record<string, unknown>) => JSON.stringify(i.uuid ?? i.id ?? i));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("stock turnovers", async () => {
    const res = await json("bimp_inventory_turnovers", {
      dateFrom: month.dateFrom,
      dateTo: month.dateTo,
      limit: 5,
    });
    expect(res.rows.length).toBeLessThanOrEqual(5);
    expect(res.meta.sourceRows).toBeGreaterThan(0);
    for (const row of res.rows) {
      const values = Object.values(row.costMinor ?? {});
      expect(values.length).toBeGreaterThan(0);
      for (const v of values) {
        expect(Number.isInteger(v)).toBe(true);
      }
    }
  });

  it("bimp_auth_listCompanies names the company bimp-auth pins, not a legal entity", async () => {
    const res = await json("bimp_auth_listCompanies", {});
    expect(res.mode).toBe("service");
    expect(res.company?.code).toMatch(/^\d+$/);
    const active = res.companies.filter((c: { active: boolean }) => c.active);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ code: res.company.code, name: res.company.name });
    expect(Array.isArray(res.organizations)).toBe(true);
  });
});
