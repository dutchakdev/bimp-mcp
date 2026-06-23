import { describe, it, expect, vi } from "vitest";
import { createSalesAggregateTool } from "../../src/sales-aggregate-tool.js";

function mockClient() {
  return {
    request: vi.fn(async (_method: string, path: string, params: any) => {
      if (path.includes("api-readList")) {
        return {
          data: params.pagination.offset === 0
            ? [{ uuid: "i1", date: "2026-01-01T00:00:00", EntryStatus: 1, currency: { name: "UAH" } }]
            : [],
        };
      }
      return { data: { products: [{ count: 2, sum: 100, product: { uuid: "p1", name: "A" } }] } };
    }),
  };
}

describe("bimp_sales_aggregate", () => {
  it("returns compact per-product aggregate with ABC", async () => {
    const tool = createSalesAggregateTool(mockClient() as any);
    const out: any = await tool.handler({
      period: ["2026-01-01T00:00:00.000Z", "2026-01-31T23:59:59.999Z"],
      mode: "abc",
    });
    expect(out.products).toHaveLength(1);
    expect(out.products[0].revenue).toBe(100);
    expect(out.abc[0].abc).toBe("A");
  });
});
