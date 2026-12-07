import { describe, it, expect, vi, beforeEach } from "vitest";
import { createUtilityTools, type UtilityTool } from "../../src/utilities.js";
import type { BimpClient } from "../../src/client.js";
import type { ToolDefinition } from "../../src/tool-generator.js";

function def(
  name: string,
  path: string,
  paginationType: ToolDefinition["metadata"]["paginationType"],
  listShape: ToolDefinition["metadata"]["listShape"]
): ToolDefinition {
  return {
    name,
    description: "",
    inputSchema: { type: "object", properties: {} },
    metadata: {
      method: "POST",
      path,
      tag: "T",
      paginationType,
      pathParams: [],
      access: "read",
      listShape,
      summary: "",
    },
  };
}

const rowsTool = def("bimp_writeOffOfInventories_readList", "/org2/writeOffOfInventories/api-readList", "offset", "rows");
const arrayTool = def("bimp_nomenclature_readList", "/org2/nomenclature/api-readList", "offset", "array");
const cursorTool = def("bimp_inventory_cursor", "/org2/inventory/api-cursor", "cursor", "items");
const movementsTool = def("bimp_inventory_readMovements", "/org2/inventory/api-readMovements", "offset", "array");
const pageTool = def("bimp_inventory_readList", "/org2/inventory/api-readList", "page", "array");
const noneTool = def("bimp_currency_readList", "/org2/currency/api-readList", "none", "array");

const mk = (n: number, start = 0) =>
  Array.from({ length: n }, (_, i) => ({ uuid: `u${start + i}`, idx: start + i }));

describe("bimp_fetch_all list shapes", () => {
  let request: ReturnType<typeof vi.fn>;
  let fetchAll: UtilityTool;

  beforeEach(() => {
    request = vi.fn();
    const client = { request } as unknown as BimpClient;
    const map = new Map<string, ToolDefinition>();
    for (const t of [rowsTool, arrayTool, cursorTool, movementsTool, pageTool, noneTool]) map.set(t.name, t);
    fetchAll = createUtilityTools(client, map).find((t) => t.name === "bimp_fetch_all")!;
  });

  it("rows shape uses total", async () => {
    request
      .mockResolvedValueOnce({ data: { rows: mk(100), total: 150 } })
      .mockResolvedValueOnce({ data: { rows: mk(50, 100), total: 150 } });
    const res = (await fetchAll.handler({ tool: rowsTool.name })) as { items: unknown[]; count: number };
    expect(res.items).toHaveLength(150);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][3]).toEqual({ retry: true });
  });

  it("cursor uses lastId/limit and next_cursor", async () => {
    request
      .mockResolvedValueOnce({ data: { items: mk(100), next_cursor: "c1" } })
      .mockResolvedValueOnce({ data: { items: mk(3, 100), next_cursor: null } });
    const res = (await fetchAll.handler({ tool: cursorTool.name })) as { items: unknown[] };
    expect(res.items).toHaveLength(103);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][2]).toMatchObject({ limit: 100 });
    expect(request.mock.calls[0][2]).not.toHaveProperty("lastId");
    expect(request.mock.calls[1][2]).toMatchObject({ limit: 100, lastId: "c1" });
  });

  it("cursor with byBatches passes lastBatchId", async () => {
    request
      .mockResolvedValueOnce({ data: { items: mk(100), next_cursor: "c1", next_cursor_batch_id: "b1" } })
      .mockResolvedValueOnce({ data: { items: mk(2, 100), next_cursor: null } });
    await fetchAll.handler({
      tool: cursorTool.name,
      filters: { orgId: "o", warehouseId: "w", byBatches: true },
    });
    expect(request.mock.calls[0][2]).not.toHaveProperty("lastBatchId");
    expect(request.mock.calls[1][2]).toMatchObject({ lastId: "c1", lastBatchId: "b1", byBatches: true });
  });

  it("out-of-order pages keep offset order", async () => {
    const resolvers = new Map<number, () => void>();
    request.mockImplementation((_m: string, _p: string, body: { pagination: { offset: number } }) => {
      const offset = body.pagination.offset;
      return new Promise((resolve) => {
        resolvers.set(offset, () => resolve({ data: mk(100, offset) }));
      });
    });
    const p = fetchAll.handler({ tool: arrayTool.name, pageConcurrency: 4, limit: 150 });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    // page at offset 100 completes before page at offset 0
    resolvers.get(100)!();
    await Promise.resolve();
    resolvers.get(0)!();
    const res = (await p) as { items: Array<{ idx: number }> };
    expect(res.items).toHaveLength(150);
    expect(res.items.map((i) => i.idx)).toEqual(Array.from({ length: 150 }, (_, i) => i));
    expect(request).toHaveBeenCalledTimes(2); // never past the page reaching limit
  });

  it("stops at first short page in a window", async () => {
    request.mockImplementation(async (_m: string, _p: string, body: { pagination: { offset: number } }) => {
      const off = body.pagination.offset;
      if (off === 0) return { data: mk(100) };
      if (off === 100) return { data: mk(10, 100) };
      return { data: mk(100, off) };
    });
    const res = (await fetchAll.handler({ tool: arrayTool.name, pageConcurrency: 4 })) as {
      items: Array<{ idx: number }>;
    };
    expect(res.items).toHaveLength(110);
    expect(res.items[109].idx).toBe(109);
    expect(request).toHaveBeenCalledTimes(4); // one window only
  });

  describe("hasMore with limit (I5)", () => {
    const data = mk(300);
    beforeEach(() => {
      request.mockImplementation(async (_m: string, _p: string, body: { pagination: { offset: number } }) => ({
        data: data.slice(body.pagination.offset, body.pagination.offset + 100),
      }));
    });
    type Res = { items: Array<{ idx: number }>; count: number; hasMore: boolean };

    it("limit 50 of 300 rows: hasMore true, the probe item is never returned", async () => {
      const res = (await fetchAll.handler({ tool: arrayTool.name, limit: 50 })) as Res;
      expect(res.hasMore).toBe(true);
      expect(res.count).toBe(50);
      expect(res.items.map((i) => i.idx)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    });

    it("limit 50 skip 50: hasMore true", async () => {
      const res = (await fetchAll.handler({ tool: arrayTool.name, limit: 50, skip: 50 })) as Res;
      expect(res.hasMore).toBe(true);
      expect(res.items.map((i) => i.idx)).toEqual(Array.from({ length: 50 }, (_, i) => 50 + i));
    });

    it("limit 50 skip 250: hasMore false", async () => {
      const res = (await fetchAll.handler({ tool: arrayTool.name, limit: 50, skip: 250 })) as Res;
      expect(res.hasMore).toBe(false);
      expect(res.items.map((i) => i.idx)).toEqual(Array.from({ length: 50 }, (_, i) => 250 + i));
    });

    it("limit equal to the remaining rows: hasMore false", async () => {
      const res = (await fetchAll.handler({ tool: arrayTool.name, limit: 300 })) as Res;
      expect(res.hasMore).toBe(false);
      expect(res.count).toBe(300);
    });
  });

  describe("page cap (H1)", () => {
    const fullPage = mk(100);
    type Res = { items: unknown[]; count: number; hasMore: boolean; _warning?: string };
    const runaway = () => {
      if (request.mock.calls.length > 1050) throw new Error("runaway pager");
    };

    it("offset pager stops at 1000 pages with hasMore and a warning", async () => {
      request.mockImplementation(async () => {
        runaway();
        return { data: fullPage };
      });
      const res = (await fetchAll.handler({ tool: arrayTool.name, pageConcurrency: 8 })) as Res;
      expect(request).toHaveBeenCalledTimes(1000);
      expect(res.items).toHaveLength(100_000);
      expect(res.hasMore).toBe(true);
      expect(res._warning).toContain("1000 pages");
    });

    it("cursor pager stops at 1000 pages with hasMore and a warning", async () => {
      request.mockImplementation(async () => {
        runaway();
        return { data: { items: fullPage, next_cursor: "c" } };
      });
      const res = (await fetchAll.handler({ tool: cursorTool.name })) as Res;
      expect(request).toHaveBeenCalledTimes(1000);
      expect(res.hasMore).toBe(true);
      expect(res._warning).toContain("1000 pages");
    });

    it("page pager stops at 1000 pages with hasMore and a warning", async () => {
      request.mockImplementation(async () => {
        runaway();
        return { data: fullPage };
      });
      const res = (await fetchAll.handler({ tool: pageTool.name })) as Res;
      expect(request).toHaveBeenCalledTimes(1000);
      expect(res.hasMore).toBe(true);
      expect(res._warning).toContain("1000 pages");
    });

    it("no warning when the data ends before the cap", async () => {
      request.mockResolvedValueOnce({ data: mk(100) }).mockResolvedValueOnce({ data: mk(5, 100) });
      const res = (await fetchAll.handler({ tool: arrayTool.name, pageConcurrency: 1 })) as Res;
      expect(res.hasMore).toBe(false);
      expect(res).not.toHaveProperty("_warning");
    });
  });

  describe("single-object responses (M7)", () => {
    it("none branch: a single object is a clear error, not a spread TypeError", async () => {
      request.mockResolvedValue({ success: true, data: { uuid: "x", name: "one" } });
      const err = (await fetchAll.handler({ tool: noneTool.name }).catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe(
        "bimp_currency_readList did not return a list, so bimp_fetch_all cannot paginate it. Call it with bimp_api instead."
      );
    });

    it("page branch: a single object is a clear error", async () => {
      request.mockResolvedValue({ success: true, data: { uuid: "x" } });
      await expect(fetchAll.handler({ tool: pageTool.name })).rejects.toThrow(/did not return a list/);
    });

    it("page and none branches read data.items lists and empty data", async () => {
      request.mockResolvedValueOnce({ data: { items: mk(3) } });
      const page = (await fetchAll.handler({ tool: pageTool.name })) as { items: unknown[] };
      expect(page.items).toHaveLength(3);
      request.mockResolvedValueOnce({ success: true });
      const none = (await fetchAll.handler({ tool: noneTool.name })) as { items: unknown[] };
      expect(none.items).toEqual([]);
    });
  });

  it("required body fields flow through filters", async () => {
    request.mockResolvedValue({ data: mk(5) });
    await fetchAll.handler({
      tool: movementsTool.name,
      filters: { period: ["a", "b"], documentTypes: ["salesInvoice"] },
    });
    for (const call of request.mock.calls) {
      expect(call[2]).toHaveProperty("period", ["a", "b"]);
      expect(call[2]).toHaveProperty("pagination");
    }
  });
});
