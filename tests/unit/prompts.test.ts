import { describe, it, expect } from "vitest";
import { PROMPT_TEXTS } from "../../src/prompts.js";

describe("prompts", () => {
  it("erp context covers new entities and tools", () => {
    const text = PROMPT_TEXTS.bimp_erp_context.text;
    for (const needle of [
      "refundSupplier",
      "paymentToSupplier",
      "inventoryPosting",
      "counterpartyNomenclature",
      "party",
      "financing-balance",
      "production-task",
      "webhook",
      "saveExternalId",
      "bimp_api_write",
      "bimp_api_schema",
    ]) {
      expect(text, needle).toContain(needle);
    }
  });

  it("data analysis prompt routes stock questions", () => {
    const text = PROMPT_TEXTS.bimp_data_analysis.text;
    expect(text).toContain("bimp_inventory_turnovers");
    expect(text).toContain("readMovements");
  });

  it("split wording is mode-qualified and syncPrices is a dry run by default (M5)", () => {
    expect(PROMPT_TEXTS.bimp_erp_context.text).toContain("In the default split mode it rejects write operations");
    const bulk = PROMPT_TEXTS.bimp_bulk_operations.text;
    expect(bulk).toContain("bimp_priceList_syncPrices");
    expect(bulk).toContain("dry run by default");
    expect(bulk).toContain("apply: true");
  });

  it("workflow prompts mention cancel", () => {
    expect(PROMPT_TEXTS.bimp_sales_workflow.text).toContain("api-cancel");
    expect(PROMPT_TEXTS.bimp_procurement_workflow.text).toContain("api-cancel");
  });
});
