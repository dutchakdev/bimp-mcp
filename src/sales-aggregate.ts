export type SaleLine = {
  productUuid: string; productName: string;
  qty: number; amount: number; currency: string; date: string;
};
export type Rates = Record<string, number>;

export function toUah(amount: number, currency: string, rates: Rates): number {
  const r = rates[currency];
  return amount * (typeof r === "number" && r > 0 ? r : 1);
}

export function monthKey(dateIso: string): string {
  return dateIso.slice(0, 7);
}

export type ProductAgg = {
  productUuid: string; productName: string;
  byMonth: Record<string, { rev: number; qty: number }>;
  totalRev: number; totalQty: number;
};

export function aggregate(lines: SaleLine[], rates: Rates): Record<string, ProductAgg> {
  const out: Record<string, ProductAgg> = {};
  for (const ln of lines) {
    const rev = toUah(ln.amount, ln.currency, rates);
    const p = (out[ln.productUuid] ??= {
      productUuid: ln.productUuid, productName: ln.productName,
      byMonth: {}, totalRev: 0, totalQty: 0,
    });
    const mk = monthKey(ln.date);
    const cell = (p.byMonth[mk] ??= { rev: 0, qty: 0 });
    cell.rev += rev; cell.qty += ln.qty;
    p.totalRev += rev; p.totalQty += ln.qty;
  }
  return out;
}

export type AbcRow = {
  productUuid: string; productName: string;
  revenue: number; revShare: number; cumShare: number; qty: number;
  abc: "A" | "B" | "C";
};

export function classifyAbc(aggs: ProductAgg[]): AbcRow[] {
  const total = aggs.reduce((s, a) => s + a.totalRev, 0) || 1;
  const sorted = [...aggs].sort((a, b) => b.totalRev - a.totalRev);
  let cum = 0;
  const epsilon = 1e-9;
  return sorted.map((a) => {
    const revShare = a.totalRev / total;
    cum += revShare;
    const abc: "A" | "B" | "C" = cum <= 0.8 + epsilon ? "A" : cum <= 0.95 + epsilon ? "B" : "C";
    return {
      productUuid: a.productUuid, productName: a.productName,
      revenue: a.totalRev, revShare, cumShare: cum, qty: a.totalQty, abc,
    };
  });
}
