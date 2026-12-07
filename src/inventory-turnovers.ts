/**
 * Pure aggregation for BIMP `readTurnovers` rows (no I/O).
 * Source rows are warehouse x nomenclature for the whole period; `cost.*` are
 * row totals (not unit cost), so they are summed as-is in integer minor units.
 */

export interface Qty {
  opening: number;
  receipt: number;
  sale: number;
  writeOff: number;
  transfer: number;
  closing: number;
}

export interface TurnoverRow {
  warehouse: { uuid: string; name: string };
  nomenclature: { uuid: string; name: string };
  quantity: Qty;
  cost: Qty;
}

export type GroupBy = "nomenclature" | "warehouse" | "nomenclature_warehouse";

export interface AggregatedRow {
  uuid: string;
  name: string;
  warehouse?: { uuid: string; name: string };
  qty: Qty;
  costMinor: Qty;
  sellThrough: number | null;
  daysOfCover: number | null;
}

export const QTY_KEYS: ReadonlyArray<keyof Qty> = [
  "opening",
  "receipt",
  "sale",
  "writeOff",
  "transfer",
  "closing",
];

const emptyQty = (): Qty => ({ opening: 0, receipt: 0, sale: 0, writeOff: 0, transfer: 0, closing: 0 });

/** Convert a currency amount to integer minor units (e.g. -0.03 -> -3). */
export function toMinor(amount: number): number {
  return Math.round(amount * 100);
}

const round = (n: number, decimals: number): number => {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
};

// Business-rule hook: the formulas below are the spec 5.7 defaults and are
// isolated here so they can be tuned without touching the aggregation.
export function deriveStockMetrics(
  qty: Qty,
  days: number
): { sellThrough: number | null; daysOfCover: number | null } {
  const available = qty.opening + qty.receipt;
  const sellThrough = available === 0 ? null : round(qty.sale / available, 4);
  const daysOfCover = qty.sale === 0 || days <= 0 ? null : round(qty.closing / (qty.sale / days), 1);
  return { sellThrough, daysOfCover };
}

export function aggregateTurnovers(
  rows: TurnoverRow[],
  opts: { groupBy: GroupBy; nonZero: boolean; sortBy: keyof Qty; limit: number; days: number }
): { rows: AggregatedRow[]; totals: { qty: Qty; costMinor: Qty } } {
  const groups = new Map<string, AggregatedRow>();

  for (const r of rows) {
    let key: string;
    let uuid: string;
    let name: string;
    let warehouse: { uuid: string; name: string } | undefined;
    if (opts.groupBy === "warehouse") {
      key = r.warehouse.uuid;
      uuid = r.warehouse.uuid;
      name = r.warehouse.name;
    } else if (opts.groupBy === "nomenclature_warehouse") {
      key = `${r.nomenclature.uuid}|${r.warehouse.uuid}`;
      uuid = r.nomenclature.uuid;
      name = r.nomenclature.name;
      warehouse = { uuid: r.warehouse.uuid, name: r.warehouse.name };
    } else {
      key = r.nomenclature.uuid;
      uuid = r.nomenclature.uuid;
      name = r.nomenclature.name;
    }

    let g = groups.get(key);
    if (!g) {
      g = { uuid, name, qty: emptyQty(), costMinor: emptyQty(), sellThrough: null, daysOfCover: null };
      if (warehouse) g.warehouse = warehouse;
      groups.set(key, g);
    }
    for (const k of QTY_KEYS) {
      g.qty[k] += r.quantity[k];
      g.costMinor[k] += toMinor(r.cost[k]);
    }
  }

  // Totals cover every group, before the nonZero filter and the limit.
  const totals = { qty: emptyQty(), costMinor: emptyQty() };
  for (const g of groups.values()) {
    for (const k of QTY_KEYS) {
      totals.qty[k] += g.qty[k];
      totals.costMinor[k] += g.costMinor[k];
    }
  }

  let list = [...groups.values()];
  if (opts.nonZero) list = list.filter((g) => QTY_KEYS.some((k) => g.qty[k] !== 0));

  list.sort((a, b) => b.qty[opts.sortBy] - a.qty[opts.sortBy] || a.name.localeCompare(b.name));

  const out = list.slice(0, Math.max(0, opts.limit));
  for (const g of out) Object.assign(g, deriveStockMetrics(g.qty, opts.days));

  return { rows: out, totals };
}
