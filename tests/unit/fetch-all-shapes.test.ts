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

const mk = (n: number, start = 0) =>
  Array.from({ length: n }, (_, i) => ({ uuid: `u${start + i}`, idx: start + i }));

describe("bimp_fetch_all list shapes", () => {
  let request: ReturnType<typeof vi.fn>;
  let fetchAll: UtilityTool;

  beforeEach(() => {
    request = vi.fn();
    const client = { request } as unknown as BimpClient;
    const map = new Map<string, ToolDefinition>();
    for (const t of [rowsTool, arrayTool, cursorTool, movementsTool]) map.set(t.name, t);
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
