import { describe, it, expect } from "vitest";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSpec } from "../../src/spec-loader.js";
import {
  generateTools,
  pathToToolName,
  normalizeSchema,
  classifyAccess,
  detectListShape,
  type ToolDefinition,
} from "../../src/tool-generator.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("pathToToolName", () => {
  it("converts standard POST path", () => {
    expect(pathToToolName("/org2/nomenclature/api-readList")).toBe(
      "bimp_nomenclature_readList"
    );
  });

  it("converts path with hyphens in entity", () => {
    expect(pathToToolName("/org2/customer-inventories-return/api-read")).toBe(
      "bimp_customer_inventories_return_read"
    );
  });

  it("converts v2 path", () => {
    expect(pathToToolName("/org2/integrationSettings/api-create/v2")).toBe(
      "bimp_integrationSettings_create_v2"
    );
  });

  it("converts cursor path", () => {
    expect(pathToToolName("/org2/inventory/api-readList/cursor")).toBe(
      "bimp_inventory_readList_cursor"
    );
  });

  it("converts path with path params", () => {
    expect(pathToToolName("/org2/inventory/api-read/{productHex}/stock")).toBe(
      "bimp_inventory_read_stock"
    );
  });

  it("converts undocumented internal paths without api prefix", () => {
    expect(pathToToolName("/org2/contracts/upsert")).toBe(
      "bimp_contracts_upsert"
    );
    expect(pathToToolName("/org2/projects/readDocuments")).toBe(
      "bimp_projects_readDocuments"
    );
  });
});

describe("generateTools", () => {
  const minimalSpec = {
    openapi: "3.1.0",
    info: { title: "Test", version: "0.1.0" },
    components: { securitySchemes: {}, schemas: {} },
    paths: {
      "/org2/nomenclature/api-readList": {
        post: {
          tags: ["Nomenclature"],
          description: "A request to view a list of nomenclatures",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    pagination: {
                      type: "object",
                      properties: {
                        offset: { type: "number", default: 0 },
                        count: { type: "number", default: 10, maximum: 100 },
                      },
                      required: ["offset", "count"],
                    },
                    name: { type: "string", description: "Filter by name" },
                  },
                  required: ["pagination"],
                },
              },
            },
            required: true,
          },
          security: [{ tokenAuth: [] }],
          responses: { "200": { description: "Default Response" } },
        },
      },
      "/org2/images/download": {
        get: {
          tags: ["images"],
          parameters: [],
          responses: { "200": { description: "Default Response" } },
        },
      },
      "/org2/auth/api-login": {
        post: {
          tags: ["Auth"],
          description: "Login",
          responses: { "200": { description: "Default Response" } },
        },
      },
      "/org2/auth/api-verifyCompanyAccess": {
        post: {
          tags: ["Auth"],
          description: "Verify",
          responses: { "200": { description: "Default Response" } },
        },
      },
      "/org2/inventory/api-readList": {
        get: {
          tags: ["Inventory"],
          description: "Read inventory list",
          parameters: [
            { in: "query", name: "page", schema: { type: "number" } },
            { in: "query", name: "pageSize", schema: { type: "number" } },
            {
              in: "header",
              name: "accept-language",
              schema: { type: "string" },
            },
          ],
          responses: { "200": { description: "Default Response" } },
        },
      },
      "/org2/contracts/upsert": {
        post: {
          tags: ["Contract"],
          description: "Internal contract upsert",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    GUID: { type: "string", format: "uuid" },
                    Наименование: { type: "string" },
                  },
                },
              },
            },
            required: true,
          },
          security: [{ tokenAuth: [] }],
          responses: { "200": { description: "Default Response" } },
        },
      },
      "/org2/projects/readDocuments": {
        post: {
          tags: ["Project"],
          description: "Internal project documents read",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    Контрагент: { type: "string", format: "uuid" },
                    pagination: {
                      type: "object",
                      properties: {
                        index: { type: "number" },
                        length: { type: "number" },
                      },
                    },
                  },
                  required: ["pagination"],
                },
              },
            },
            required: true,
          },
          security: [{ tokenAuth: [] }],
          responses: { "200": { description: "Default Response" } },
        },
      },
    },
  };

  it("generates tools from spec", () => {
    const tools = generateTools(minimalSpec);
    const names = tools.map((t) => t.name);
    expect(names).toContain("bimp_nomenclature_readList");
    expect(names).toContain("bimp_inventory_readList");
  });

  it("excludes auth/internal/binary endpoints", () => {
    const tools = generateTools(minimalSpec);
    const names = tools.map((t) => t.name);
    expect(names).not.toContain("bimp_auth_login");
    expect(names).not.toContain("bimp_auth_verifyCompanyAccess");
    expect(names).not.toContain("bimp_images_download");
  });

  it("transforms POST requestBody to inputSchema", () => {
    const tools = generateTools(minimalSpec);
    const tool = tools.find((t) => t.name === "bimp_nomenclature_readList")!;
    expect(tool.inputSchema.type).toBe("object");
    expect(tool.inputSchema.properties).toHaveProperty("pagination");
    expect(tool.inputSchema.properties).toHaveProperty("name");
  });

  it("transforms GET query params to inputSchema, strips accept-language", () => {
    const tools = generateTools(minimalSpec);
    const tool = tools.find((t) => t.name === "bimp_inventory_readList")!;
    expect(tool.inputSchema.properties).toHaveProperty("page");
    expect(tool.inputSchema.properties).toHaveProperty("pageSize");
    expect(tool.inputSchema.properties).not.toHaveProperty("accept-language");
  });

  it("stores metadata on each tool", () => {
    const tools = generateTools(minimalSpec);
    const tool = tools.find((t) => t.name === "bimp_nomenclature_readList")!;
    expect(tool.metadata.method).toBe("POST");
    expect(tool.metadata.path).toBe("/org2/nomenclature/api-readList");
    expect(tool.metadata.tag).toBe("Nomenclature");
    expect(tool.metadata.paginationType).toBe("offset");
  });

  it("detects pagination type from path and schema", () => {
    const tools = generateTools(minimalSpec);

    const offsetTool = tools.find(
      (t) => t.name === "bimp_nomenclature_readList"
    )!;
    expect(offsetTool.metadata.paginationType).toBe("offset");

    const pageTool = tools.find(
      (t) => t.name === "bimp_inventory_readList"
    )!;
    expect(pageTool.metadata.paginationType).toBe("page");
  });

  it("generates undocumented internal endpoints", () => {
    const tools = generateTools(minimalSpec);
    const contractTool = tools.find((t) => t.name === "bimp_contracts_upsert")!;
    const projectTool = tools.find(
      (t) => t.name === "bimp_projects_readDocuments"
    )!;

    expect(contractTool.metadata.path).toBe("/org2/contracts/upsert");
    expect(contractTool.inputSchema.properties).toHaveProperty("Наименование");
    expect(projectTool.metadata.path).toBe("/org2/projects/readDocuments");
    expect(projectTool.metadata.paginationType).toBe("none");
    expect(projectTool.inputSchema.required).toEqual(["pagination"]);
  });
});

const turnoversSchema = {
  allOf: [
    {
      type: "object",
      properties: {
        dateFrom: { type: "string" },
        dateTo: { type: "string" },
        warehouseUuids: { type: "array" },
        nomenclatureUuids: { type: "array" },
      },
      required: ["dateFrom", "dateTo"],
    },
    {
      type: "object",
      properties: {
        pagination: {
          type: "object",
          properties: { offset: { type: "integer" }, count: { type: "integer" } },
        },
      },
      required: ["pagination"],
    },
  ],
};

describe("normalizeSchema", () => {
  it("merges allOf filters + pagination", () => {
    const n = normalizeSchema(turnoversSchema);
    expect(Object.keys(n.properties)).toEqual([
      "dateFrom",
      "dateTo",
      "warehouseUuids",
      "nomenclatureUuids",
      "pagination",
    ]);
    expect(n.required).toEqual(["dateFrom", "dateTo", "pagination"]);
  });

  it("resolves allOf nested inside anyOf", () => {
    const n = normalizeSchema({
      anyOf: [
        {
          allOf: [
            {
              allOf: [
                {
                  properties: {
                    name: { type: "string" },
                    unitOfMeasurementUuid: { type: "string" },
                  },
                  required: ["name", "unitOfMeasurementUuid"],
                },
                { properties: { fullName: {}, article: {} } },
              ],
            },
          ],
        },
        { properties: { name: { type: "string" }, isKit: {} }, required: ["name"] },
      ],
    });
    for (const k of ["name", "unitOfMeasurementUuid", "fullName", "article", "isKit"]) {
      expect(n.properties).toHaveProperty(k);
    }
    expect(n.required).toEqual(["name"]);
    expect(n.description).toContain("Accepts 2 shapes.");
  });

  it("strips HTML from nested descriptions", () => {
    const n = normalizeSchema({
      type: "object",
      properties: {
        x: {
          type: "string",
          description:
            'obtainable from the <a href="https://x">/warehouse/api-readList</a> request &quot;x&quot;',
        },
      },
    });
    expect((n.properties.x as { description: string }).description).toBe(
      'obtainable from the /warehouse/api-readList request "x"'
    );
  });
});

describe("generateTools with allOf bodies", () => {
  it("detects offset pagination through allOf", () => {
    const tools = generateTools({
      paths: {
        "/org2/inventory/api-readTurnovers": {
          post: {
            requestBody: {
              content: { "application/json": { schema: turnoversSchema } },
            },
          },
        },
      },
    } as never);
    expect(tools[0].metadata.paginationType).toBe("offset");
    expect(tools[0].inputSchema.required).toContain("dateFrom");
  });

  it("throws on duplicate tool names", () => {
    expect(() =>
      generateTools({
        paths: {
          "/org2/a-b/api-read": { post: {} },
          "/org2/a_b/api-read": { post: {} },
        },
      } as never)
    ).toThrow(/Duplicate tool name bimp_a_b_read/);
  });

  it("real spec: no op with a request body has an empty input schema", () => {
    const { spec } = loadSpec(ROOT);
    const tools = generateTools(spec);
    const empty = tools.filter((t) => {
      const op = spec.paths[t.metadata.path][t.metadata.method.toLowerCase()];
      return op.requestBody && Object.keys(t.inputSchema.properties).length === 0;
    });
    expect(empty.map((t) => t.name)).toEqual([]);
  });

  it("populates access, listShape, summary and responseSchema", () => {
    const tools = generateTools({
      paths: {
        "/org2/x/api-readList": {
          post: {
            summary: "List x",
            responses: {
              "200": {
                content: {
                  "application/json": {
                    schema: {
                      properties: {
                        data: { type: "object", properties: { rows: {} } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "/org2/x/api-cancel": { post: { description: "<b>Cancel</b> it" } },
      },
    } as never);
    expect(tools[0].metadata.access).toBe("read");
    expect(tools[0].metadata.listShape).toBe("rows");
    expect(tools[0].metadata.summary).toBe("List x");
    expect(tools[0].responseSchema).toBeDefined();
    expect(tools[1].metadata.access).toBe("write");
    expect(tools[1].metadata.listShape).toBe("none");
    expect(tools[1].metadata.summary).toBe("Cancel it");
    expect(tools[1].responseSchema).toBeUndefined();
  });
});

describe("classifyAccess", () => {
  const cases: Array<[string, string, string]> = [
    ["GET", "/org2/inventory/api-readList/cursor", "read"],
    ["GET", "/org2/inventory/kits/{kitGuid}/components", "read"],
    ["POST", "/org2/webhooks/destinations/list", "read"],
    ["POST", "/org2/nomenclature/api-primeCost", "read"],
    ["POST", "/org2/projects/readDocuments", "read"],
    ["POST", "/org2/salesInvoice/api-readByExternalId", "read"],
    ["POST", "/org2/salesInvoice/api-cancel", "write"],
    ["POST", "/org2/integrationSettings/api-create/v2", "write"],
    ["POST", "/org2/integrationSettings/lastUploadDateChange", "write"],
    ["POST", "/org2/counterparty/api-saveExternalId", "write"],
    ["POST", "/org2/contracts/upsert", "write"],
    ["POST", "/org2/foo/api-somethingNew", "write"],
  ];
  it.each(cases)("%s %s -> %s", (m, p, expected) => {
    expect(classifyAccess(m, p)).toBe(expected);
  });
});

describe("detectListShape", () => {
  it("classifies response data shapes", () => {
    expect(detectListShape({ type: "array" })).toBe("array");
    expect(detectListShape({ type: "object", properties: { rows: {}, total: {} } })).toBe("rows");
    expect(detectListShape({ type: "object", properties: { items: {}, next_cursor: {} } })).toBe("items");
    expect(detectListShape({ type: "object", properties: { totalBalance: {} } })).toBe("none");
    expect(detectListShape(undefined)).toBe("none");
  });
});

describe("description sanitization", () => {
  it("strips HTML from GET query param descriptions", () => {
    const tools = generateTools({
      paths: {
        "/org2/x/api-read": {
          get: {
            parameters: [
              {
                in: "query",
                name: "q",
                schema: {
                  type: "string",
                  description: '<a href="x">/warehouse/api-readList</a> &quot;q&quot;',
                },
              },
            ],
          },
        },
      },
    } as never);
    expect(
      (tools[0].inputSchema.properties.q as { description: string }).description
    ).toBe('/warehouse/api-readList "q"');
  });

  it("strips HTML from tool description and summary", () => {
    const tools = generateTools({
      paths: {
        "/org2/x/api-read": {
          post: {
            summary: '<b>Read</b> &quot;x&quot;',
            description: '<p>See <a href="y">z</a> &quot;x&quot;</p>',
          },
        },
      },
    } as never);
    for (const text of [tools[0].description, tools[0].metadata.summary]) {
      expect(text).not.toMatch(/<|&quot;/);
    }
    expect(tools[0].metadata.summary).toBe('Read "x"');
  });
});
