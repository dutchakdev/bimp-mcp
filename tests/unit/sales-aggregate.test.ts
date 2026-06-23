import { describe, it, expect } from "vitest";
import { toUah, monthKey, aggregate, classifyAbc, type SaleLine } from "../../src/sales-aggregate.js";

const rates = { UAH: 1, USD: 40 };

describe("toUah", () => {
  it("passes UAH through and converts USD", () => {
    expect(toUah(100, "UAH", rates)).toBe(100);
    expect(toUah(10, "USD", rates)).toBe(400);
  });
  it("falls back to 1x for unknown currency", () => {
    expect(toUah(5, "EUR", rates)).toBe(5);
  });
});

describe("monthKey", () => {
  it("extracts YYYY-MM", () => {
    expect(monthKey("2026-03-14T10:00:00")).toBe("2026-03");
  });
});

describe("aggregate", () => {
  it("sums revenue and qty per product per month, FX-normalized", () => {
    const lines: SaleLine[] = [
      { productUuid: "p1", productName: "A", qty: 2, amount: 100, currency: "UAH", date: "2026-01-05T00:00:00" },
      { productUuid: "p1", productName: "A", qty: 3, amount: 10, currency: "USD", date: "2026-01-20T00:00:00" },
      { productUuid: "p2", productName: "B", qty: 1, amount: 50, currency: "UAH", date: "2026-02-01T00:00:00" },
    ];
    const agg = aggregate(lines, rates);
    expect(agg.p1.totalRev).toBe(500); // 100 + 10*40
    expect(agg.p1.totalQty).toBe(5);
    expect(agg.p1.byMonth["2026-01"].rev).toBe(500);
    expect(agg.p2.totalRev).toBe(50);
  });
});

describe("classifyAbc", () => {
  it("assigns A/B/C by cumulative revenue share", () => {
    const aggs = [
      { productUuid: "a", productName: "a", byMonth: {}, totalRev: 800, totalQty: 1 },
      { productUuid: "b", productName: "b", byMonth: {}, totalRev: 150, totalQty: 1 },
      { productUuid: "c", productName: "c", byMonth: {}, totalRev: 50, totalQty: 1 },
    ];
    const rows = classifyAbc(aggs);
    expect(rows.map((r) => r.abc)).toEqual(["A", "B", "C"]);
    expect(rows[0].cumShare).toBeCloseTo(0.8, 5);
  });
});
