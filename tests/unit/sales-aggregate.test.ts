import { describe, it, expect } from "vitest";
import { toUah, monthKey, aggregate, classifyAbc, monthToSeason, computeSeasonality, type SaleLine } from "../../src/sales-aggregate.js";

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

  it("classifies a single dominant product as A", () => {
    const rows = classifyAbc([
      { productUuid: "x", productName: "x", byMonth: {}, totalRev: 100, totalQty: 1 },
    ]);
    expect(rows[0].abc).toBe("A");
  });

  it("keeps the item that crosses 80% in A (cumulative-before rule)", () => {
    const rows = classifyAbc([
      { productUuid: "a", productName: "a", byMonth: {}, totalRev: 50, totalQty: 1 },
      { productUuid: "b", productName: "b", byMonth: {}, totalRev: 35, totalQty: 1 },
      { productUuid: "c", productName: "c", byMonth: {}, totalRev: 10, totalQty: 1 },
      { productUuid: "d", productName: "d", byMonth: {}, totalRev: 5, totalQty: 1 },
    ]);
    expect(rows.map((r) => r.abc)).toEqual(["A", "A", "B", "C"]);
  });
});

describe("monthToSeason", () => {
  it("maps months to meteorological seasons", () => {
    expect(monthToSeason(1)).toBe("winter");
    expect(monthToSeason(4)).toBe("spring");
    expect(monthToSeason(7)).toBe("summer");
    expect(monthToSeason(10)).toBe("autumn");
    expect(monthToSeason(12)).toBe("winter");
  });
});

describe("computeSeasonality", () => {
  it("flags a strong single-season product", () => {
    const agg = {
      productUuid: "p",
      productName: "Sunscreen",
      byMonth: {
        "2025-06": { rev: 100, qty: 1 },
        "2025-07": { rev: 100, qty: 1 },
        "2025-08": { rev: 100, qty: 1 },
        "2025-01": { rev: 10, qty: 1 },
        "2025-03": { rev: 10, qty: 1 },
        "2025-10": { rev: 10, qty: 1 },
      },
      totalRev: 330,
      totalQty: 6,
    };
    const [row] = computeSeasonality([agg]);
    expect(row.mainSeasons).toContain("summer");
    expect(row.nonSeasonal).toBe(false);
    expect(row.confidence).toBe("ok");
  });

  it("marks an evenly-sold product non-seasonal", () => {
    const byMonth: Record<string, { rev: number; qty: number }> = {};
    for (let m = 1; m <= 12; m++)
      byMonth[`2025-${String(m).padStart(2, "0")}`] = { rev: 100, qty: 1 };
    const [row] = computeSeasonality([
      { productUuid: "p", productName: "Base", byMonth, totalRev: 1200, totalQty: 12 },
    ]);
    expect(row.nonSeasonal).toBe(true);
  });

  it("averages a month-slot across the distinct years it appears", () => {
    // June in two years (100, 300) -> slot mean 200; January in one year -> 200.
    // Equal slot means => summer and winter shares are equal. This only holds if
    // the slot is divided by the count of distinct YEARS (2 for June), not by the
    // number of observed months.
    const agg = {
      productUuid: "p",
      productName: "Seasonal",
      byMonth: {
        "2024-06": { rev: 100, qty: 1 },
        "2025-06": { rev: 300, qty: 1 },
        "2025-01": { rev: 200, qty: 1 },
      },
      totalRev: 600,
      totalQty: 3,
    };
    const [row] = computeSeasonality([agg]);
    expect(row.shares.summer).toBeCloseTo(0.5, 5);
    expect(row.shares.winter).toBeCloseTo(0.5, 5);
  });
});
