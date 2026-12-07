import { describe, it, expect, vi, beforeEach } from "vitest";
import { createUtilityTools, type UtilityTool } from "../../src/utilities.js";
import type { BimpClient } from "../../src/client.js";
import type { ToolDefinition } from "../../src/tool-generator.js";

function createMockClient() {
  return {
    request: vi.fn(),
  } as unknown as BimpClient;
}

function createToolMap(tools: ToolDefinition[]): Map<string, ToolDefinition> {
  const map = new Map<string, ToolDefinition>();
  for (const t of tools) map.set(t.name, t);
  return map;
}

const nomenclatureReadList: ToolDefinition = {
  name: "bimp_nomenclature_readList",
  description: "List nomenclatures",
  inputSchema: { type: "object", properties: {} },
  metadata: {
    method: "POST",
    path: "/org2/nomenclature/api-readList",
    tag: "Nomenclature",
    paginationType: "offset",
    pathParams: [],
    access: "read",
    listShape: "none",
    summary: "",
  },
};

const nomenclatureRead: ToolDefinition = {
  name: "bimp_nomenclature_read",
  description: "Read one nomenclature",
  inputSchema: { type: "object", properties: {} },
  metadata: {
    method: "POST",
    path: "/org2/nomenclature/api-read",
    tag: "Nomenclature",
    paginationType: "none",
    pathParams: [],
    access: "read",
    listShape: "none",
    summary: "",
  },
};

const nomenclatureUpdate: ToolDefinition = {
  name: "bimp_nomenclature_update",
  description: "Update nomenclature",
  inputSchema: { type: "object", properties: {} },
  metadata: {
    method: "POST",
    path: "/org2/nomenclature/api-update",
    tag: "Nomenclature",
    paginationType: "none",
    pathParams: [],
    access: "write",
    listShape: "none",
    summary: "",
  },
};

describe("bimp_fetch_all", () => {
  let client: ReturnType<typeof createMockClient>;
  let tools: UtilityTool[];

  beforeEach(() => {
    client = createMockClient();
    const toolMap = createToolMap([nomenclatureReadList, nomenclatureRead]);
    tools = createUtilityTools(client as unknown as BimpClient, toolMap);
  });

  function getFetchAll() {
    return tools.find((t) => t.name === "bimp_fetch_all")!;
  }

  it("paginates offset/count until partial page", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest.mockResolvedValueOnce({
      success: true,
      data: Array.from({ length: 100 }, (_, i) => ({ uuid: `u${i}` })),
    });
    mockRequest.mockResolvedValueOnce({
      success: true,
      data: Array.from({ length: 30 }, (_, i) => ({ uuid: `u${100 + i}` })),
    });

    const fetchAll = getFetchAll();
    const result = (await fetchAll.handler({
      tool: "bimp_nomenclature_readList",
      pageConcurrency: 1,
    })) as { items: unknown[]; count: number };

    expect(result.count).toBe(130);
    expect(result.items).toHaveLength(130);
    expect(mockRequest).toHaveBeenCalledTimes(2);

    const call1 = mockRequest.mock.calls[0];
    expect(call1[2]).toMatchObject({ pagination: { offset: 0, count: 100 } });
    const call2 = mockRequest.mock.calls[1];
    expect(call2[2]).toMatchObject({ pagination: { offset: 100, count: 100 } });
  });

  it("stops at limit", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest.mockResolvedValueOnce({
      success: true,
      data: Array.from({ length: 100 }, (_, i) => ({ uuid: `u${i}` })),
    });

    const fetchAll = getFetchAll();
    const result = (await fetchAll.handler({
      tool: "bimp_nomenclature_readList",
      limit: 50,
    })) as { items: unknown[]; count: number };

    expect(result.count).toBe(50);
    expect(result.items).toHaveLength(50);
  });

  it("passes filters through", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest.mockResolvedValueOnce({ success: true, data: [{ uuid: "u1" }] });

    const fetchAll = getFetchAll();
    await fetchAll.handler({
      tool: "bimp_nomenclature_readList",
      filters: { nameContains: "paint" },
    });

    const call = mockRequest.mock.calls[0];
    expect(call[2]).toMatchObject({ nameContains: "paint" });
  });

  it("enriches with read endpoint when enrich=true", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest.mockResolvedValueOnce({
      success: true,
      data: [{ uuid: "u1" }, { uuid: "u2" }],
    });
    mockRequest.mockResolvedValueOnce({
      success: true,
      data: { uuid: "u1", fullField: "yes" },
    });
    mockRequest.mockResolvedValueOnce({
      success: true,
      data: { uuid: "u2", fullField: "yes" },
    });

    const fetchAll = getFetchAll();
    const result = (await fetchAll.handler({
      tool: "bimp_nomenclature_readList",
      enrich: true,
      pageConcurrency: 1,
    })) as { items: Array<{ fullField?: string }>; count: number };

    expect(result.items[0]).toHaveProperty("fullField", "yes");
    expect(result.count).toBe(2);
  });

  it("enrich with limit reads only the returned items and reports hasMore (I5)", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest.mockImplementation(async (_m: string, path: string, body: { uuid?: string }) =>
      path.endsWith("api-readList")
        ? { success: true, data: [{ uuid: "u1" }, { uuid: "u2" }, { uuid: "u3" }] }
        : { success: true, data: { uuid: body.uuid, fullField: "yes" } }
    );

    const result = (await getFetchAll().handler({
      tool: "bimp_nomenclature_readList",
      enrich: true,
      limit: 2,
    })) as { items: Array<{ uuid: string }>; count: number; hasMore: boolean };

    expect(result.items.map((i) => i.uuid)).toEqual(["u1", "u2"]);
    expect(result.count).toBe(2);
    expect(result.hasMore).toBe(true);
    const reads = mockRequest.mock.calls.filter((c) => String(c[1]).endsWith("api-read"));
    expect(reads.map((c) => c[2].uuid)).toEqual(["u1", "u2"]);
  });
});

describe("bimp_fetch_all client-side filters", () => {
  let client: ReturnType<typeof createMockClient>;
  let tools: UtilityTool[];

  beforeEach(() => {
    client = createMockClient();
    const toolMap = createToolMap([nomenclatureReadList, nomenclatureRead]);
    tools = createUtilityTools(client as unknown as BimpClient, toolMap);
  });

  function getFetchAll() {
    return tools.find((t) => t.name === "bimp_fetch_all")!;
  }

  it("does not forward article filter to the API", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest.mockResolvedValueOnce({ success: true, data: [] });

    const fetchAll = getFetchAll();
    await fetchAll.handler({
      tool: "bimp_nomenclature_readList",
      filters: { article: "HL-TB-001", nameContains: "tip" },
    });

    const body = mockRequest.mock.calls[0][2] as Record<string, unknown>;
    expect(body).not.toHaveProperty("article");
    expect(body).toHaveProperty("nameContains", "tip");
  });

  it("filters by article exact match locally", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest.mockResolvedValueOnce({
      success: true,
      data: [
        { uuid: "u1", article: "HL-TB-001" },
        { uuid: "u2", article: "HL-TB-002" },
        { uuid: "u3", article: "HL-TB-001" },
      ],
    });

    const fetchAll = getFetchAll();
    const result = (await fetchAll.handler({
      tool: "bimp_nomenclature_readList",
      filters: { article: "HL-TB-001" },
    })) as { items: Array<{ uuid: string }>; count: number };

    expect(result.count).toBe(2);
    expect(result.items.map((i) => i.uuid)).toEqual(["u1", "u3"]);
  });

  it("filters by isKit locally", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest.mockResolvedValueOnce({
      success: true,
      data: [
        { uuid: "u1", isKit: true },
        { uuid: "u2", isKit: false },
      ],
    });

    const fetchAll = getFetchAll();
    const result = (await fetchAll.handler({
      tool: "bimp_nomenclature_readList",
      filters: { isKit: true },
    })) as { items: Array<{ uuid: string }>; count: number };

    expect(result.count).toBe(1);
    expect(result.items[0].uuid).toBe("u1");
  });
});

describe("bimp_nomenclature_findByArticle", () => {
  let client: ReturnType<typeof createMockClient>;
  let tools: UtilityTool[];

  beforeEach(() => {
    client = createMockClient();
    const toolMap = createToolMap([nomenclatureReadList]);
    tools = createUtilityTools(client as unknown as BimpClient, toolMap);
  });

  function getFindByArticle() {
    return tools.find((t) => t.name === "bimp_nomenclature_findByArticle")!;
  }

  it("returns exact matches only by default", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest.mockResolvedValueOnce({
      success: true,
      data: [
        { uuid: "u1", article: "HL-TB-001" },
        { uuid: "u2", article: "HL-TB-0010" },
      ],
    });

    const find = getFindByArticle();
    const result = (await find.handler({ article: "HL-TB-001" })) as {
      items: Array<{ uuid: string }>;
      count: number;
    };

    expect(result.count).toBe(1);
    expect(result.items[0].uuid).toBe("u1");
  });

  it("substring match with exact=false", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest.mockResolvedValueOnce({
      success: true,
      data: [
        { uuid: "u1", article: "HL-TB-001" },
        { uuid: "u2", article: "HL-TB-0010" },
        { uuid: "u3", article: "XX-YY-999" },
      ],
    });

    const find = getFindByArticle();
    const result = (await find.handler({ article: "HL-TB", exact: false })) as {
      items: Array<{ uuid: string }>;
      count: number;
    };

    expect(result.count).toBe(2);
  });
});

describe("bimp_batch_read", () => {
  let client: ReturnType<typeof createMockClient>;
  let tools: UtilityTool[];

  beforeEach(() => {
    client = createMockClient();
    const toolMap = createToolMap([nomenclatureRead]);
    tools = createUtilityTools(client as unknown as BimpClient, toolMap);
  });

  function getBatchRead() {
    return tools.find((t) => t.name === "bimp_batch_read")!;
  }

  it("reads all UUIDs in parallel batches", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest.mockImplementation(async (_m: string, _p: string, params: Record<string, unknown>) => ({
      success: true,
      data: { uuid: params.uuid, name: "item" },
    }));

    const batchRead = getBatchRead();
    const result = (await batchRead.handler({
      tool: "bimp_nomenclature_read",
      uuids: ["u1", "u2", "u3"],
      concurrency: 2,
    })) as { items: unknown[]; errors: unknown[] };

    expect(result.items).toHaveLength(3);
    expect(result.errors).toHaveLength(0);
  });

  it("collects errors without stopping", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest
      .mockResolvedValueOnce({ success: true, data: { uuid: "u1" } })
      .mockRejectedValueOnce(new Error("API error"))
      .mockResolvedValueOnce({ success: true, data: { uuid: "u3" } });

    const batchRead = getBatchRead();
    const result = (await batchRead.handler({
      tool: "bimp_nomenclature_read",
      uuids: ["u1", "u2", "u3"],
      concurrency: 10,
    })) as { items: unknown[]; errors: Array<{ uuid: string }> };

    expect(result.items).toHaveLength(2);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].uuid).toBe("u2");
  });
});

describe("bimp_bulk_update", () => {
  let client: ReturnType<typeof createMockClient>;
  let tools: UtilityTool[];

  beforeEach(() => {
    client = createMockClient();
    const toolMap = createToolMap([nomenclatureUpdate]);
    tools = createUtilityTools(client as unknown as BimpClient, toolMap);
  });

  function getBulkUpdate() {
    return tools.find((t) => t.name === "bimp_bulk_update")!;
  }

  it("updates all items", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest.mockResolvedValue({ success: true, data: {} });

    const bulkUpdate = getBulkUpdate();
    const result = (await bulkUpdate.handler({
      tool: "bimp_nomenclature_update",
      items: [
        { uuid: "u1", name: "A" },
        { uuid: "u2", name: "B" },
      ],
    })) as { updated: number; errors: unknown[] };

    expect(result.updated).toBe(2);
    expect(result.errors).toHaveLength(0);
  });

  it("reports errors per UUID", async () => {
    const mockRequest = client.request as ReturnType<typeof vi.fn>;
    mockRequest
      .mockResolvedValueOnce({ success: true, data: {} })
      .mockRejectedValueOnce(new Error("Validation error"));

    const bulkUpdate = getBulkUpdate();
    const result = (await bulkUpdate.handler({
      tool: "bimp_nomenclature_update",
      items: [
        { uuid: "u1", name: "A" },
        { uuid: "u2", name: "B" },
      ],
      concurrency: 10,
    })) as { updated: number; errors: Array<{ uuid: string }> };

    expect(result.updated).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].uuid).toBe("u2");
  });
});
