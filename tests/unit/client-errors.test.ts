import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BimpClient } from "../../src/client.js";
import { BimpApiError } from "../../src/errors.js";
import { initTelemetry, setTelemetry } from "../../src/telemetry.js";
import { handleToolCall, type ServerContext } from "../../src/server-tools.js";
import type { ToolDefinition } from "../../src/tool-generator.js";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const PATH = "/org2/salesInvoice/api-readList";

function newClient(retryBaseMs = 0): BimpClient {
  return new BimpClient({
    email: "test@test.com",
    password: "pass",
    companyCode: "000001",
    retryBaseMs,
  });
}

function mockLogin(): void {
  mockFetch
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: { accessToken: "at", refreshToken: "rt" } }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: { companyAccessToken: "cat" } }),
    });
}

function errResp(status: number, body: string, headers: Record<string, string> = {}) {
  return {
    ok: false,
    status,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

const okResp = {
  ok: true,
  status: 200,
  json: async () => ({ success: true, data: [] }),
};

const apiCalls = () =>
  mockFetch.mock.calls.filter((c) => !String(c[0]).includes("/org2/auth/"));

describe("BimpClient error bodies and retry", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockLogin();
  });

  it("400 surfaces BIMP validation messages", async () => {
    mockFetch.mockResolvedValueOnce(
      errResp(
        400,
        '{"success":false,"errors":[{"message":"body must have required property \'period\'"}],"warnings":[]}'
      )
    );
    const err = (await newClient().request("POST", PATH, {}).catch((e: unknown) => e)) as BimpApiError;
    expect(err).toBeInstanceOf(BimpApiError);
    expect(err.status).toBe(400);
    expect(err.message).toContain("body must have required property 'period'");
    expect(err.errors).toEqual(["body must have required property 'period'"]);
  });

  it("non-JSON error body is included, truncated", async () => {
    const html = "<" + "x".repeat(999);
    mockFetch.mockResolvedValueOnce(errResp(502, html));
    const err = (await newClient().request("POST", PATH, {}).catch((e: unknown) => e)) as BimpApiError;
    expect(err).toBeInstanceOf(BimpApiError);
    expect(err.message).toContain(html.slice(0, 300));
    expect(err.message).not.toContain(html.slice(0, 301));
    expect(err.message.length).toBeLessThan(450);
  });

  it("retry: true retries 503 then succeeds", async () => {
    mockFetch.mockResolvedValueOnce(errResp(503, "busy")).mockResolvedValueOnce(okResp);
    await expect(newClient().request("POST", PATH, {}, { retry: true })).resolves.toEqual({
      success: true,
      data: [],
    });
    expect(apiCalls()).toHaveLength(2);
  });

  it("retry: true gives up after 3 attempts", async () => {
    mockFetch.mockResolvedValue(errResp(503, "busy"));
    const err = (await newClient().request("POST", PATH, {}, { retry: true }).catch((e: unknown) => e)) as BimpApiError;
    expect(err).toBeInstanceOf(BimpApiError);
    expect(err.status).toBe(503);
    expect(apiCalls()).toHaveLength(3);
  });

  it("retry: true retries network errors", async () => {
    mockFetch
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(okResp);
    await expect(newClient().request("POST", PATH, {}, { retry: true })).resolves.toBeDefined();
    expect(apiCalls()).toHaveLength(2);
  });

  it("writes are never retried (Review Focus 2)", async () => {
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    mockFetch.mockRejectedValue(abort);
    await expect(newClient().request("POST", "/org2/salesInvoice/api-create", {})).rejects.toBe(
      abort
    );
    expect(apiCalls()).toHaveLength(1);
  });

  it("does not retry non-retryable statuses even with retry: true", async () => {
    mockFetch.mockResolvedValue(errResp(400, "{}"));
    await expect(newClient().request("POST", PATH, {}, { retry: true })).rejects.toBeInstanceOf(
      BimpApiError
    );
    expect(apiCalls()).toHaveLength(1);
  });

  describe("Retry-After", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("Retry-After is capped at 10s", async () => {
      mockFetch
        .mockResolvedValueOnce(errResp(429, "slow down", { "retry-after": "30" }))
        .mockResolvedValueOnce(okResp);
      const p = newClient(500).request("POST", PATH, {}, { retry: true });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(apiCalls()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(p).resolves.toBeDefined();
      expect(apiCalls()).toHaveLength(2);
    });
  });
});

describe("telemetry redaction in the client", () => {
  let state: string;
  let file: string;
  beforeEach(() => {
    mockFetch.mockReset();
    mockLogin();
    state = mkdtempSync(join(tmpdir(), "bimp-mcp-redact-"));
    file = join(state, "log.jsonl");
  });
  afterEach(() => {
    setTelemetry(null);
    rmSync(state, { recursive: true, force: true });
  });

  it("BIMP_MCP_LOG_FILE receives a v2 request line with secrets hidden", async () => {
    initTelemetry({ BIMP_MCP_LOG_FILE: file, XDG_STATE_HOME: state }, state);
    mockFetch.mockResolvedValueOnce(okResp);
    await newClient().request("POST", "/org2/webhook/api-upsert", {
      secret: "s",
      url: "u",
      extraHeaders: { X: "y" },
    });
    expect(existsSync(file)).toBe(true);
    const lines = readFileSync(file, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]) as { v: number; ev: string; path: string; params: unknown };
    expect(entry).toMatchObject({ v: 2, ev: "request", path: "/org2/webhook/api-upsert" });
    expect(entry.params).toEqual({ secret: "<secret>", url: "<str>", extraHeaders: "<secret>" });
    expect(readFileSync(file, "utf-8")).not.toContain('"u"');
  });
});

describe("Review Focus 2 end to end", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockLogin();
  });

  it("bimp_api_write create that times out surfaces once and is never retried", async () => {
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    mockFetch.mockRejectedValue(abort);
    const createDef: ToolDefinition = {
      name: "bimp_salesInvoice_create",
      description: "",
      inputSchema: { type: "object", properties: {} },
      metadata: {
        method: "POST",
        path: "/org2/salesInvoice/api-create",
        tag: "SalesInvoice",
        paginationType: "none",
        pathParams: [],
        access: "write",
        listShape: "none",
        summary: "",
      },
    };
    const ctx: ServerContext = {
      client: newClient(),
      tools: [createDef],
      toolMap: new Map([[createDef.name, createDef]]),
      utilities: [],
      readOnly: false,
      writeSplit: true,
    };
    const r = await handleToolCall(ctx, "bimp_api_write", {
      tool_name: "bimp_salesInvoice_create",
      params: { counterparty: { uuid: "c" } },
    });
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toBe("Error: aborted");
    expect(apiCalls()).toHaveLength(1);
    expect(String(apiCalls()[0][0])).toContain("/org2/salesInvoice/api-create");
  });
});
