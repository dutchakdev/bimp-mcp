import {
  aggregate,
  classifyAbc,
  computeSeasonality,
  type SaleLine,
} from "./sales-aggregate.js";

type ClientLike = {
  request(method: string, path: string, params?: Record<string, unknown>): Promise<unknown>;
};

// Static FX fallback (BIMP exposes no rate API). Override via env.
const FX: Record<string, number> = {
  UAH: 1,
  USD: Number(process.env.BIMP_USD_UAH ?? 41.5),
  EUR: Number(process.env.BIMP_EUR_UAH ?? 45.0),
};

export function createSalesAggregateTool(client: ClientLike) {
  return {
    name: "bimp_sales_aggregate",
    access: "read" as const,
    description:
      "Aggregate posted sales by product over a period, entirely server-side " +
      "(paginate + enrich + group), returning a compact matrix instead of thousands " +
      "of raw invoices. Use this for ABC analysis, seasonality, and revenue/quantity " +
      "rankings. params: period [fromISO, toISO] (required); mode one of 'matrix' " +
      "(per-product revenue/qty), 'abc' (adds ABC classes by cumulative revenue), " +
      "'seasonality' (adds seasonal shares + main seasons), 'all' (default); " +
      "concurrency (enrich parallelism, default 8).",
    inputSchema: {
      type: "object" as const,
      properties: {
        period: {
          type: "array",
          items: { type: "string" },
          description: "[fromISO, toISO], e.g. [\"2025-07-01T00:00:00.000Z\",\"2026-06-30T23:59:59.999Z\"]",
        },
        mode: {
          type: "string",
          enum: ["matrix", "abc", "seasonality", "all"],
          description: "What to compute (default 'all').",
        },
        concurrency: { type: "number", description: "Enrich concurrency (default 8)." },
      },
      required: ["period"],
    },
    handler: async (params: Record<string, unknown>) => {
      const period = params.period as [string, string];
      const mode = (params.mode as string) ?? "all";
      const concurrency = (params.concurrency as number) ?? 8;

      // 1. paginate posted headers
      const headers: { uuid: string; date: string; currency: string }[] = [];
      let offset = 0;
      for (;;) {
        const res = (await client.request("POST", "/org2/salesInvoice/api-readList", {
          pagination: { offset, count: 100 },
          periodable: period,
        })) as {
          data: Array<{ uuid: string; date: string; EntryStatus?: number; currency?: { name?: string } }>;
        };
        const page = res.data ?? [];
        for (const inv of page) {
          if (inv.EntryStatus !== 1) continue;
          headers.push({ uuid: inv.uuid, date: inv.date, currency: inv.currency?.name ?? "UAH" });
        }
        if (page.length < 100) break;
        offset += 100;
      }

      // 2. enrich (bounded concurrency)
      const lines: SaleLine[] = [];
      let i = 0;
      async function worker(): Promise<void> {
        for (;;) {
          const idx = i++;
          if (idx >= headers.length) return;
          const h = headers[idx];
          try {
            const res = (await client.request("POST", "/org2/salesInvoice/api-read", {
              uuid: h.uuid,
            })) as {
              data: { products?: Array<{ count?: number; sum?: number; product?: { uuid?: string; name?: string } }> };
            };
            for (const p of res.data?.products ?? []) {
              if (!p.product?.uuid) continue;
              lines.push({
                productUuid: p.product.uuid,
                productName: p.product.name ?? "(no name)",
                qty: Number(p.count ?? 0),
                amount: Number(p.sum ?? 0),
                currency: h.currency,
                date: h.date,
              });
            }
          } catch {
            /* skip unreadable invoice */
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(concurrency, headers.length || 1) }, () => worker())
      );

      // 3. aggregate
      const aggMap = aggregate(lines, FX);
      const aggs = Object.values(aggMap);
      const products = aggs.map((a) => ({
        productUuid: a.productUuid,
        name: a.productName,
        revenue: Math.round(a.totalRev),
        qty: a.totalQty,
      }));

      const out: Record<string, unknown> = {
        period,
        invoices: headers.length,
        lines: lines.length,
        products,
      };
      if (mode === "abc" || mode === "all") out.abc = classifyAbc(aggs);
      if (mode === "seasonality" || mode === "all") out.seasonality = computeSeasonality(aggs);
      return out;
    },
  };
}
