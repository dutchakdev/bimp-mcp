/**
 * Read-only end-to-end smoke test: spawns the built server over stdio with
 * BIMP_MCP_READ_ONLY=true and checks the tool surface plus a few live reads.
 * Never performs a write: the write-shaped calls below must be refused.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
env.BIMP_MCP_READ_ONLY = "true";

const transport = new StdioClientTransport({
  command: "node",
  args: [resolve(root, "dist/index.js")],
  env,
  stderr: "ignore",
});
const client = new Client({ name: "smoke-readonly", version: "0.0.0" });

function check(cond: boolean, label: string): void {
  if (!cond) throw new Error(`FAILED: ${label}`);
  console.log(`ok   ${label}`);
}

async function call(name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ type: string; text?: string }>;
  };
  return { isError: Boolean(res.isError), text: res.content[0]?.text ?? "" };
}

function previousMonth(now = new Date()) {
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const last = new Date(next.getTime() - 86_400_000);
  const day = (d: Date) => d.toISOString().slice(0, 10);
  return { dateFrom: day(first), dateTo: day(last) };
}

async function main() {
  await client.connect(transport);

  const { tools } = await client.listTools();
  check(tools.length === 11, `(a) listTools returns 11 tools (got ${tools.length})`);
  check(!tools.some((t) => t.name === "bimp_api_write"), "(a) bimp_api_write is hidden");

  const schema = await call("bimp_api_schema", { tool_name: "bimp_inventory_readTurnovers" });
  check(!schema.isError && schema.text.includes("dateFrom"), "(b) schema lists dateFrom");

  const turnovers = await call("bimp_inventory_turnovers", { ...previousMonth(), limit: 5 });
  check(!turnovers.isError, "(c) turnovers call succeeds");
  const parsed = JSON.parse(turnovers.text) as { rows: unknown[]; meta: { sourceRows: number } };
  check(parsed.rows.length <= 5, `(c) at most 5 rows (got ${parsed.rows.length})`);
  check(parsed.meta.sourceRows > 0, `(c) meta.sourceRows > 0 (got ${parsed.meta.sourceRows})`);

  const write = await call("bimp_api", { tool_name: "bimp_salesInvoice_create" });
  check(write.isError, "(d) write op is refused");

  const movements = await call("bimp_api", {
    tool_name: "bimp_inventory_readMovements",
    params: { pagination: { offset: 0, count: 1 } },
  });
  check(movements.isError && movements.text.includes("period"), "(e) BIMP validation error mentions period");

  console.log("SMOKE OK");
}

main()
  .then(() => client.close())
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
