import type { BimpClient } from "./client.js";
import type { ToolDefinition } from "./tool-generator.js";
import { assertReadOp, fetchOffsetPages, PAGE_CAP_WARNING, type UtilityTool } from "./utilities.js";
import {
  aggregateTurnovers,
  QTY_KEYS,
  type GroupBy,
  type Qty,
  type TurnoverRow,
} from "./inventory-turnovers.js";

const OP = "bimp_inventory_readTurnovers";
const GROUP_BYS: GroupBy[] = ["nomenclature", "warehouse", "nomenclature_warehouse"];
const SORT_BYS: Array<keyof Qty> = ["sale", "closing", "receipt", "writeOff", "opening"];
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
const COST_NOTE =
  "cost is BIMP's accounting cost in company currency (minor units); it can be a placeholder where prime cost is not maintained";
const DATE_ERR = (name: string) => `${name} must be a real date in YYYY-MM-DD format`;

function parseDay(value: unknown, name: string): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(DATE_ERR(name));
  const [y, m, d] = value.split("-").map(Number);
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) {
    throw new Error(DATE_ERR(name));
  }
  return t;
}

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

function toQty(v: unknown): Qty {
  const o = (v ?? {}) as Record<string, unknown>;
  const out = {} as Qty;
  for (const k of QTY_KEYS) out[k] = num(o[k]);
  return out;
}

function toRow(raw: Record<string, unknown>): TurnoverRow {
  const wh = (raw.warehouse ?? {}) as Record<string, unknown>;
  const nom = (raw.nomenclature ?? {}) as Record<string, unknown>;
  return {
    warehouse: { uuid: String(wh.uuid ?? ""), name: String(wh.name ?? "") },
    nomenclature: { uuid: String(nom.uuid ?? ""), name: String(nom.name ?? "") },
    quantity: toQty(raw.quantity),
    cost: toQty(raw.cost),
  };
}

export function createInventoryTurnoversTool(
  client: BimpClient,
  toolMap: Map<string, ToolDefinition>
): UtilityTool {
  return {
    name: "bimp_inventory_turnovers",
    access: "read",
    description:
      "Server-side stock-movement analytics over a period: paginates inventory readTurnovers " +
      "(warehouse x nomenclature rows) and returns compact per-group opening/receipt/sale/writeOff/" +
      "transfer/closing quantities, costs in integer minor units (costMinor), sellThrough and " +
      "daysOfCover. Use for stock, turnover and cover questions; use bimp_sales_aggregate for " +
      "revenue/ABC/seasonality. params: dateFrom, dateTo (YYYY-MM-DD, inclusive, required); " +
      "warehouseUuids, nomenclatureUuids (optional filters); groupBy nomenclature (default) | " +
      "warehouse | nomenclature_warehouse; nonZero (default true); sortBy sale (default) | closing | " +
      "receipt | writeOff | opening; limit (output rows, default 200, max 1000; totals cover all groups); " +
      "pageConcurrency (1-8, default 4).",
    inputSchema: {
      type: "object",
      properties: {
        dateFrom: { type: "string", description: "Period start, YYYY-MM-DD (inclusive)." },
        dateTo: { type: "string", description: "Period end, YYYY-MM-DD (inclusive)." },
        warehouseUuids: { type: "array", items: { type: "string" }, description: "Restrict to these warehouses." },
        nomenclatureUuids: { type: "array", items: { type: "string" }, description: "Restrict to these nomenclatures." },
        groupBy: { type: "string", enum: GROUP_BYS, description: "Grouping (default nomenclature)." },
        nonZero: { type: "boolean", description: "Drop groups whose quantities are all 0 (default true)." },
        sortBy: { type: "string", enum: SORT_BYS, description: "Quantity to sort by, descending (default sale)." },
        limit: {
          type: "number",
          maximum: MAX_LIMIT,
          description: `Max output rows (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}); totals ignore it.`,
        },
        pageConcurrency: { type: "number", description: "Parallel page fetches, 1-8 (default 4)." },
      },
      required: ["dateFrom", "dateTo"],
    },
    handler: async (params: Record<string, unknown>) => {
      const from = parseDay(params.dateFrom, "dateFrom");
      const to = parseDay(params.dateTo, "dateTo");
      if (from > to) throw new Error("dateFrom must be on or before dateTo");
      const days = Math.round((to - from) / 86_400_000) + 1;

      const groupBy = (params.groupBy as GroupBy | undefined) ?? "nomenclature";
      if (!GROUP_BYS.includes(groupBy)) throw new Error(`groupBy must be one of: ${GROUP_BYS.join(", ")}`);
      const sortBy = (params.sortBy as keyof Qty | undefined) ?? "sale";
      if (!SORT_BYS.includes(sortBy)) throw new Error(`sortBy must be one of: ${SORT_BYS.join(", ")}`);
      const nonZero = params.nonZero === undefined ? true : Boolean(params.nonZero);
      const limitRaw = params.limit === undefined ? DEFAULT_LIMIT : Number(params.limit);
      const limit = Math.min(
        MAX_LIMIT,
        Number.isFinite(limitRaw) && limitRaw >= 0 ? Math.floor(limitRaw) : DEFAULT_LIMIT
      );

      const toolDef = toolMap.get(OP);
      if (!toolDef) throw new Error(`Operation ${OP} is not available in the loaded API spec`);
      assertReadOp(OP, toolDef);

      const body: Record<string, unknown> = {
        dateFrom: params.dateFrom,
        dateTo: params.dateTo,
      };
      for (const key of ["warehouseUuids", "nomenclatureUuids"] as const) {
        const v = params[key];
        if (Array.isArray(v) && v.length > 0) body[key] = v;
      }

      let pages = 0;
      const { items: raw, capped } = await fetchOffsetPages(client, toolDef, body, {
        pageConcurrency: Number(params.pageConcurrency ?? 4),
        onRequest: () => {
          pages++;
        },
      });

      const agg = aggregateTurnovers(
        raw.map((r) => toRow(r as Record<string, unknown>)),
        { groupBy, nonZero, sortBy, limit, days }
      );

      // Small keys first and rows last, so a truncated response keeps totals/meta.
      return {
        period: [params.dateFrom, params.dateTo],
        groupBy,
        totals: agg.totals,
        meta: { sourceRows: raw.length, pages, returned: agg.rows.length, costNote: COST_NOTE },
        ...(capped ? { _warning: PAGE_CAP_WARNING } : {}),
        rows: agg.rows,
      };
    },
  };
}
