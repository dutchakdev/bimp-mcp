import { describe, it, expect, vi } from "vitest";
import type { BimpClient } from "../../src/client.js";
import type { ToolDefinition } from "../../src/tool-generator.js";
import {
  aggregateTurnovers,
  deriveStockMetrics,
  toMinor,
  type Qty,
  type TurnoverRow,
} from "../../src/inventory-turnovers.js";
import { createInventoryTurnoversTool } from "../../src/inventory-turnovers-tool.js";

const q = (o: Partial<Qty> = {}): Qty => ({
  opening: 0,
  receipt: 0,
  sale: 0,
  writeOff: 0,
  transfer: 0,
  closing: 0,
  ...o,
});

function row(
  nom: string,
  wh: string,
  quantity: Partial<Qty>,
  cost: Partial<Qty> = {}
): TurnoverRow {
  return {
    warehouse: { uuid: `wh-${wh}`, name: `Warehouse ${wh}` },
    nomenclature: { uuid: `n-${nom}`, name: `Item ${nom}` },
    quantity: q(quantity),
    cost: q(cost),
  };
}

const base = { groupBy: "nomenclature" as const, nonZero: true, sortBy: "sale" as const, limit: 200, days: 30 };

describe("aggregateTurnovers", () => {
  it("sums one nomenclature across two warehouses", () => {
    const out = aggregateTurnovers([row("a", "1", { sale: 31 }), row("a", "2", { sale: 9 })], base);
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0].qty.sale).toBe(40);
    expect(out.rows[0].uuid).toBe("n-a");
  });

  it("cost sums in minor units", () => {
    const out = aggregateTurnovers(
      [row("a", "1", { sale: 1 }, { sale: 0.1 }), row("a", "2", { sale: 1 }, { sale: 0.2 })],
      base
    );
    expect(out.rows[0].costMinor.sale).toBe(30);
    expect(toMinor(-0.03)).toBe(-3);
    const neg = aggregateTurnovers([row("b", "1", { sale: 1 }, { sale: -0.03 })], base);
    expect(neg.rows[0].costMinor.sale).toBe(-3);
    expect(Number.isInteger(out.totals.costMinor.sale)).toBe(true);
  });

  it("nonZero drops all-zero rows", () => {
    const rows = [row("a", "1", { sale: 1 }), row("z", "1", {})];
    expect(aggregateTurnovers(rows, base).rows.map((r) => r.uuid)).toEqual(["n-a"]);
    expect(aggregateTurnovers(rows, { ...base, nonZero: false }).rows).toHaveLength(2);
  });

  it("totals cover every group, before nonZero and limit (I4)", () => {
    const rows = [row("a", "1", { sale: 2, closing: 1 }, { closing: 1 }), row("z", "1", {}, { closing: 0.05 })];
    const filtered = aggregateTurnovers(rows, { ...base, nonZero: true, limit: 1 });
    const all = aggregateTurnovers(rows, { ...base, nonZero: false });
    expect(filtered.rows.map((r) => r.uuid)).toEqual(["n-a"]);
    expect(filtered.totals).toEqual(all.totals);
    expect(filtered.totals.costMinor.closing).toBe(105);
  });

  it("sortBy and limit", () => {
    const rows = [
      row("a", "1", { sale: 5, closing: 1 }),
      row("b", "1", { sale: 1, closing: 50 }),
      row("c", "1", { sale: 3, closing: 7 }),
    ];
    const out = aggregateTurnovers(rows, { ...base, sortBy: "closing", limit: 1 });
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0].uuid).toBe("n-b");
    expect(out.totals.qty.closing).toBe(58);
    expect(out.totals.qty.sale).toBe(9);
  });

  it("breaks sort ties by name ascending", () => {
    const rows = [row("b", "1", { sale: 2 }), row("a", "1", { sale: 2 })];
    expect(aggregateTurnovers(rows, base).rows.map((r) => r.name)).toEqual(["Item a", "Item b"]);
  });

  it("nomenclature_warehouse keeps warehouse", () => {
    const out = aggregateTurnovers(
      [row("a", "1", { sale: 2 }), row("a", "2", { sale: 3 })],
      { ...base, groupBy: "nomenclature_warehouse" }
    );
    expect(out.rows).toHaveLength(2);
    expect(out.rows[0].warehouse?.uuid).toBe("wh-2");
    expect(out.rows[0].uuid).toBe("n-a");
  });

  it("groups by warehouse", () => {
    const out = aggregateTurnovers(
      [row("a", "1", { sale: 2 }), row("b", "1", { sale: 3 })],
      { ...base, groupBy: "warehouse" }
    );
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ uuid: "wh-1", name: "Warehouse 1" });
    expect(out.rows[0].qty.sale).toBe(5);
  });
});

describe("deriveStockMetrics defaults (spec 5.7)", () => {
  it("computes sellThrough and daysOfCover", () => {
    const m = deriveStockMetrics(q({ opening: 35, receipt: 33, sale: 31, closing: 37 }), 30);
    expect(m.sellThrough).toBe(0.4559);
    expect(m.daysOfCover).toBe(35.8);
  });
  it("null sellThrough when nothing available", () => {
    expect(deriveStockMetrics(q({ sale: 3, closing: 1 }), 30).sellThrough).toBeNull();
  });
  it("null daysOfCover when no sales", () => {
    expect(deriveStockMetrics(q({ opening: 5, closing: 5 }), 30).daysOfCover).toBeNull();
  });
});

function setup(pages: unknown[][] | ((offset: number) => unknown[]), withOp = true) {
  const request = vi.fn(async (_m: string, _p: string, body: { pagination: { offset: number } }) => {
    const items = typeof pages === "function" ? pages(body.pagination.offset) : pages[body.pagination.offset / 100] ?? [];
    return { success: true, data: items };
  });
  const client = { request } as unknown as BimpClient;
  const def: ToolDefinition = {
    name: "bimp_inventory_readTurnovers",
    description: "",
    inputSchema: { type: "object", properties: {} },
    metadata: {
      method: "POST",
      path: "/org2/inventory/api-readTurnovers",
      tag: "Inventory",
      paginationType: "offset",
      pathParams: [],
      access: "read",
      listShape: "array",
      summary: "",
    },
  };
  const toolMap = new Map<string, ToolDefinition>(withOp ? [[def.name, def]] : []);
  return { request, tool: createInventoryTurnoversTool(client, toolMap) };
}

describe("inventory turnovers tool", () => {
  it("is a read utility", () => {
    expect(setup([]).tool.access).toBe("read");
    expect(setup([]).tool.name).toBe("bimp_inventory_turnovers");
  });

  it("validates dates", async () => {
    const { tool, request } = setup([]);
    await expect(tool.handler({ dateFrom: "2026-11-01T00:00:00Z", dateTo: "2026-11-30" })).rejects.toThrow(/YYYY-MM-DD/);
    await expect(tool.handler({ dateFrom: "2026-02-30", dateTo: "2026-11-30" })).rejects.toThrow(/YYYY-MM-DD/);
    await expect(tool.handler({ dateFrom: "2026-11-30", dateTo: "2026-11-01" })).rejects.toThrow(
      /dateFrom must be on or before dateTo/
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("throws a clear error when the operation is missing", async () => {
    const { tool } = setup([], false);
    await expect(tool.handler({ dateFrom: "2026-11-01", dateTo: "2026-11-30" })).rejects.toThrow(
      /bimp_inventory_readTurnovers/
    );
  });

  it("calls readTurnovers with filters", async () => {
    const { tool, request } = setup([
      [
        {
          warehouse: { uuid: "w1", name: "W1" },
          nomenclature: { uuid: "n1", name: "N1" },
          quantity: { opening: 35, receipt: 33, sale: 31, writeOff: 0, transfer: 0, closing: 37 },
          cost: { opening: 0.35, receipt: 0.33, sale: 0.31, writeOff: 0, transfer: 0, closing: 0.37 },
        },
      ],
    ]);
    const out = (await tool.handler({
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
      warehouseUuids: ["w1"],
      pageConcurrency: 1,
    })) as any;
    expect(request).toHaveBeenCalledTimes(1);
    const [method, path, body] = request.mock.calls[0];
    expect(method).toBe("POST");
    expect(path).toBe("/org2/inventory/api-readTurnovers");
    expect(body).toMatchObject({
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
      warehouseUuids: ["w1"],
      pagination: { offset: 0, count: 100 },
    });
    expect(body).not.toHaveProperty("nomenclatureUuids");
    expect(out.period).toEqual(["2026-11-01", "2026-11-30"]);
    expect(out.groupBy).toBe("nomenclature");
    expect(out.rows[0]).toMatchObject({ uuid: "n1", sellThrough: 0.4559, daysOfCover: 35.8 });
    expect(out.rows[0].costMinor.sale).toBe(31);
    expect(out.meta).toMatchObject({ sourceRows: 1, pages: 1, returned: 1 });
    expect(out.meta.costNote).toBe(
      "cost is BIMP's accounting cost in company currency (minor units); it can be a placeholder where prime cost is not maintained"
    );
  });

  it("fetches every source row (limit applies to output only) and coerces bad numbers", async () => {
    const mk = (i: number) => ({
      warehouse: { uuid: "w1", name: "W1" },
      nomenclature: { uuid: `n${i}`, name: `N${i}` },
      quantity: { sale: i % 2 === 0 ? "x" : 1 },
      cost: {},
    });
    const full = Array.from({ length: 100 }, (_, i) => mk(i));
    const { tool, request } = setup([full, [mk(100), mk(101)]]);
    const out = (await tool.handler({ dateFrom: "2026-11-01", dateTo: "2026-11-30", limit: 5, nonZero: false, pageConcurrency: 1 })) as any;
    expect(request).toHaveBeenCalledTimes(2);
    expect(out.meta).toMatchObject({ sourceRows: 102, pages: 2, returned: 5 });
    expect(out.totals.qty.sale).toBe(51);
  });

  it("clamps limit to 1000 (I1)", async () => {
    const mk = (i: number) => ({
      warehouse: { uuid: "w1", name: "W1" },
      nomenclature: { uuid: `n${i}`, name: `N${i}` },
      quantity: { sale: 1 },
      cost: {},
    });
    const all = Array.from({ length: 1200 }, (_, i) => mk(i));
    const { tool } = setup((offset) => all.slice(offset, offset + 100));
    const out = (await tool.handler({ dateFrom: "2026-11-01", dateTo: "2026-11-30", limit: 5000 })) as any;
    expect(out.rows).toHaveLength(1000);
    expect(out.meta.returned).toBe(1000);
    expect(out.totals.qty.sale).toBe(1200);
  });

  it("puts period, groupBy, totals and meta before rows (I1)", async () => {
    const { tool } = setup([[]]);
    const out = (await tool.handler({ dateFrom: "2026-11-01", dateTo: "2026-11-30" })) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(["period", "groupBy", "totals", "meta", "rows"]);
  });

  it("stops at the 1000-page cap and warns (H1)", async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({
      warehouse: { uuid: "w1", name: "W1" },
      nomenclature: { uuid: `n${i}`, name: `N${i}` },
      quantity: { sale: 1 },
      cost: {},
    }));
    let calls = 0;
    const { tool, request } = setup(() => {
      calls++;
      if (calls > 1050) throw new Error("runaway pager");
      return page;
    });
    const out = (await tool.handler({ dateFrom: "2026-11-01", dateTo: "2026-11-30", pageConcurrency: 8 })) as any;
    expect(request).toHaveBeenCalledTimes(1000);
    expect(out.meta.pages).toBe(1000);
    expect(out._warning).toContain("1000 pages");
  });
});
