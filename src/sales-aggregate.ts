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
    // Classify by cumulative share BEFORE this item (standard Pareto convention):
    // the top item is always A, and the item that crosses 80% stays in A. This
    // avoids misclassifying a dominant product (e.g. a single 100%-revenue item
    // would be "C" under a cumulative-inclusive rule).
    const cumBefore = cum;
    cum += revShare;
    const abc: "A" | "B" | "C" =
      cumBefore < 0.8 - epsilon ? "A" : cumBefore < 0.95 - epsilon ? "B" : "C";
    return {
      productUuid: a.productUuid, productName: a.productName,
      revenue: a.totalRev, revShare, cumShare: cum, qty: a.totalQty, abc,
    };
  });
}

export type Season = "winter" | "spring" | "summer" | "autumn";

export function monthToSeason(month: number): Season {
  if (month === 12 || month === 1 || month === 2) return "winter";
  if (month >= 3 && month <= 5) return "spring";
  if (month >= 6 && month <= 8) return "summer";
  return "autumn";
}

export type SeasonalRow = {
  productUuid: string;
  productName: string;
  shares: Record<Season, number>;
  mainSeasons: Season[];
  nonSeasonal: boolean;
  confidence: "ok" | "low";
};

export function computeSeasonality(
  aggs: ProductAgg[],
  opts: { threshold?: number; minMonths?: number } = {}
): SeasonalRow[] {
  const threshold = opts.threshold ?? 0.325;
  const minMonths = opts.minMonths ?? 6;

  return aggs.map((a) => {
    // mean revenue per calendar-month-slot (1..12), averaged across years it appears
    const slotSum = new Array(13).fill(0);
    const slotYears = new Array(13).fill(0).map(() => new Set<string>());
    for (const [mk, cell] of Object.entries(a.byMonth)) {
      const [y, m] = mk.split("-");
      const mi = Number(m);
      slotSum[mi] += cell.rev;
      slotYears[mi].add(y);
    }
    const slotMean = new Array(13).fill(0);
    let observedMonths = 0;
    for (let mi = 1; mi <= 12; mi++) {
      const years = slotYears[mi].size;
      if (years > 0) {
        slotMean[mi] = slotSum[mi] / years;
        observedMonths++;
      }
    }
    const seasonRev: Record<Season, number> = { winter: 0, spring: 0, summer: 0, autumn: 0 };
    for (let mi = 1; mi <= 12; mi++) {
      seasonRev[monthToSeason(mi)] += slotMean[mi];
    }
    const grand =
      seasonRev.winter + seasonRev.spring + seasonRev.summer + seasonRev.autumn || 1;
    const shares: Record<Season, number> = {
      winter: seasonRev.winter / grand,
      spring: seasonRev.spring / grand,
      summer: seasonRev.summer / grand,
      autumn: seasonRev.autumn / grand,
    };
    const mainSeasons = (Object.keys(shares) as Season[]).filter((s) => shares[s] >= threshold);
    const nonSeasonal = mainSeasons.length === 0 || mainSeasons.length === 4;
    const confidence: "ok" | "low" =
      observedMonths < minMonths || a.totalRev === 0 ? "low" : "ok";
    return {
      productUuid: a.productUuid,
      productName: a.productName,
      shares,
      mainSeasons,
      nonSeasonal,
      confidence,
    };
  });
}
