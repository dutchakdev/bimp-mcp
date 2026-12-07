import type { BimpClient } from "./client.js";
import type { ToolDefinition } from "./tool-generator.js";
import { createUtilityTools, type UtilityTool } from "./utilities.js";
import { createNomenclaturesTools } from "./nomenclatures-extended.js";
import { createSalesAggregateTool } from "./sales-aggregate-tool.js";
import { createInventoryTurnoversTool } from "./inventory-turnovers-tool.js";

/** Assembles the full utility-tool list. Shared by the server entry point and the live tests. */
export function buildUtilities(
  client: BimpClient,
  toolMap: Map<string, ToolDefinition>
): UtilityTool[] {
  return [
    ...createUtilityTools(client, toolMap),
    createSalesAggregateTool(client),
    createInventoryTurnoversTool(client, toolMap),
    ...createNomenclaturesTools(client),
  ];
}
