#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { BimpClient, type BimpClientConfig } from "./client.js";
import { generateTools, type ToolDefinition } from "./tool-generator.js";
import { createUtilityTools } from "./utilities.js";
import { createNomenclaturesTools } from "./nomenclatures-extended.js";
import { createSalesAggregateTool } from "./sales-aggregate-tool.js";
import { createInventoryTurnoversTool } from "./inventory-turnovers-tool.js";
import { buildToolList, handleToolCall, parseFlags, type ServerContext } from "./server-tools.js";
import { PROMPT_TEXTS } from "./prompts.js";
import { loadSpec } from "./spec-loader.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const config: BimpClientConfig =
  process.env.BIMP_AUTH_PROVIDER === "service"
    ? {
        authProvider: "service",
        authUrl: process.env.BIMP_AUTH_URL ?? "",
        authKey: process.env.BIMP_AUTH_KEY ?? "",
        baseUrl: process.env.BIMP_BASE_URL,
      }
    : {
        authProvider: "direct",
        email: process.env.BIMP_EMAIL ?? "",
        password: process.env.BIMP_PASSWORD ?? "",
        companyCode: process.env.BIMP_COMPANY_CODE ?? "",
        baseUrl: process.env.BIMP_BASE_URL,
      };

const { spec, shadowed } = loadSpec(resolve(__dirname, ".."));
for (const op of shadowed) {
  console.error(`[bimp-mcp] overlay shadows upstream: ${op}`);
}

const client = new BimpClient(config);
const generatedTools = generateTools(spec);

const toolMap = new Map<string, ToolDefinition>();
for (const tool of generatedTools) {
  toolMap.set(tool.name, tool);
}

const ctx: ServerContext = {
  client,
  tools: generatedTools,
  toolMap,
  utilities: [
    ...createUtilityTools(client, toolMap),
    createSalesAggregateTool(client),
    createInventoryTurnoversTool(client, toolMap),
    ...createNomenclaturesTools(client),
  ],
  ...parseFlags(process.env),
};

const { version } = JSON.parse(
  readFileSync(resolve(__dirname, "..", "package.json"), "utf8")
) as { version: string };

const server = new McpServer(
  { name: "bimp-mcp", version },
  { capabilities: { tools: {}, logging: {} } }
);

// Register prompts via McpServer (uses Zod, type-safe)
for (const [name, prompt] of Object.entries(PROMPT_TEXTS)) {
  server.registerPrompt(
    name,
    { description: prompt.description },
    () => ({
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: prompt.text },
        },
      ],
    })
  );
}

// Low-level handlers own every tool (raw JSON Schema from OpenAPI).
const lowLevelServer = server.server;

lowLevelServer.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: buildToolList(ctx),
}));

lowLevelServer.setRequestHandler(CallToolRequestSchema, async (request) =>
  handleToolCall(ctx, request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>)
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("BIMP MCP server started");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
