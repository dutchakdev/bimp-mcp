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
import { homedir } from "node:os";
import { BimpClient, type BimpClientConfig } from "./client.js";
import { envFileFallback, resolveAuthConfig } from "./auth-config.js";
import { generateTools, type ToolDefinition } from "./tool-generator.js";
import {
  buildToolList,
  handleToolCall,
  modeLine,
  parseFlags,
  type ServerContext,
} from "./server-tools.js";
import { PROMPT_TEXTS } from "./prompts.js";
import { buildUtilities } from "./build-utilities.js";
import { loadSpec } from "./spec-loader.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Some MCP clients start servers without the config's `env` block, so fall back
// to ~/.config/bimp-mcp/bimp.env (or BIMP_MCP_ENV_FILE). Passed variables win.
const envFile = envFileFallback(process.env, homedir(), (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
});
Object.assign(process.env, envFile.values);
if (envFile.loadedFrom) {
  console.error(`bimp-mcp: loaded ${Object.keys(envFile.values).length} setting(s) from ${envFile.loadedFrom}`);
}
if (envFile.missing) {
  console.error(`bimp-mcp: BIMP_MCP_ENV_FILE is not readable: ${envFile.missing}`);
}

let config: BimpClientConfig;
try {
  const auth = resolveAuthConfig(process.env);
  config = auth.config;
  console.error(`bimp-mcp: auth=${config.authProvider} (${auth.source})`);
} catch (error) {
  console.error(`bimp-mcp: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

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

const flags = parseFlags(process.env);
console.error(modeLine(flags));

const ctx: ServerContext = {
  client,
  tools: generatedTools,
  toolMap,
  utilities: buildUtilities(client, toolMap),
  ...flags,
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
