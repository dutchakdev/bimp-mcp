import { describe, it, expect, vi, beforeEach } from "vitest";
import { BimpClient } from "../../src/client.js";

// Mock global fetch
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

describe("BimpClient", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it("should create client with default base URL", () => {
    const client = new BimpClient({
      email: "test@test.com",
      password: "pass",
      companyCode: "000001",
    });
    expect(client).toBeDefined();
  });

  it("should auto-login on first request", async () => {
    const client = new BimpClient({
      email: "test@test.com",
      password: "pass",
      companyCode: "000001",
    });

    // Mock login response
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { accessToken: "at-123", refreshToken: "rt-456" },
        }),
      })
      // Mock selectCompany response
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { companyAccessToken: "cat-789" },
        }),
      })
      // Mock actual request
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: [{ uuid: "a" }] }),
      });

    const result = await client.request(
      "POST",
      "/org2/nomenclature/api-readList",
      { pagination: { offset: 0, count: 10 } }
    );

    expect(result).toEqual({ success: true, data: [{ uuid: "a" }] });
    expect(mockFetch).toHaveBeenCalledTimes(3);

    // Verify login call
    const loginCall = mockFetch.mock.calls[0];
    expect(loginCall[0]).toContain("/org2/auth/api-login");

    // Verify selectCompany call
    const selectCall = mockFetch.mock.calls[1];
    expect(selectCall[0]).toContain("/org2/auth/api-selectCompany");

    // Verify actual request has access-token header
    const apiCall = mockFetch.mock.calls[2];
    expect(apiCall[1].headers["access-token"]).toBe("cat-789");
  });

  it("should reuse token on subsequent requests", async () => {
    const client = new BimpClient({
      email: "test@test.com",
      password: "pass",
      companyCode: "000001",
    });

    // Login + selectCompany + first request
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { accessToken: "at-123", refreshToken: "rt-456" },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { companyAccessToken: "cat-789" },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: [] }),
      })
      // Second request — no login needed
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: [] }),
      });

    await client.request("POST", "/org2/nomenclature/api-readList", {});
    await client.request("POST", "/org2/nomenclature/api-readList", {});

    // 3 for first request (login + select + api), 1 for second
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it("should refresh token on 401 and retry", async () => {
    const client = new BimpClient({
      email: "test@test.com",
      password: "pass",
      companyCode: "000001",
    });

    // Initial login + selectCompany
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { accessToken: "at-123", refreshToken: "rt-456" },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { companyAccessToken: "cat-789" },
        }),
      })
      // First attempt — 401
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({}) })
      // Refresh token
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { accessToken: "at-new", refreshToken: "rt-new" },
        }),
      })
      // Re-selectCompany
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { companyAccessToken: "cat-new" },
        }),
      })
      // Retry request — success
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: [{ uuid: "b" }] }),
      });

    const result = await client.request(
      "POST",
      "/org2/nomenclature/api-readList",
      {}
    );

    expect(result).toEqual({ success: true, data: [{ uuid: "b" }] });
  });

  it("should not refresh direct auth on non-token 403 responses", async () => {
    const client = new BimpClient({
      email: "test@test.com",
      password: "pass",
      companyCode: "000001",
    });

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { accessToken: "at-123", refreshToken: "rt-456" },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { companyAccessToken: "cat-789" },
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        json: async () => ({ error: "forbidden" }),
      });

    await expect(
      client.request("POST", "/org2/nomenclature/api-readList", {})
    ).rejects.toThrow("BIMP 403 POST /org2/nomenclature/api-readList");
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("should use auth service token for each request without direct login", async () => {
    const client = new BimpClient({
      authProvider: "service",
      authUrl: "https://auth.example",
      authKey: "consumer-key",
      baseUrl: "https://bimp.example",
    });

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          tokenType: "companyAccessToken",
          accessToken: "broker-token-1",
          version: 1,
          source: "cache",
          issuedAt: "2026-05-13T00:00:00.000Z",
          expiresAt: null,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: [{ uuid: "a" }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          tokenType: "companyAccessToken",
          accessToken: "broker-token-2",
          version: 2,
          source: "cache",
          issuedAt: "2026-05-13T00:01:00.000Z",
          expiresAt: null,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: [{ uuid: "b" }] }),
      });

    const first = await client.request("POST", "/org2/nomenclature/api-readList", {});
    const second = await client.request("POST", "/org2/nomenclature/api-readList", {});

    expect(first).toEqual({ success: true, data: [{ uuid: "a" }] });
    expect(second).toEqual({ success: true, data: [{ uuid: "b" }] });
    expect(mockFetch).toHaveBeenCalledTimes(4);

    expect(mockFetch.mock.calls[0][0]).toBe("https://auth.example/v1/token");
    expect(mockFetch.mock.calls[0][1].headers["x-bimp-auth-key"]).toBe("consumer-key");
    expect(mockFetch.mock.calls[1][0]).toContain("/org2/nomenclature/api-readList");
    expect(mockFetch.mock.calls[1][1].headers["access-token"]).toBe("broker-token-1");
    expect(mockFetch.mock.calls[2][0]).toBe("https://auth.example/v1/token");
    expect(mockFetch.mock.calls[3][1].headers["access-token"]).toBe("broker-token-2");
  });

  it.each([401, 403, 498])(
    "should report rejected auth service token and retry once on %i",
    async (status) => {
      const client = new BimpClient({
        authProvider: "service",
        authUrl: "https://auth.example/",
        authKey: "consumer-key",
        baseUrl: "https://bimp.example",
      });

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            tokenType: "companyAccessToken",
            accessToken: "broker-token-1",
            version: 7,
            source: "cache",
            issuedAt: "2026-05-13T00:00:00.000Z",
            expiresAt: null,
          }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status,
          json: async () => ({}),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            accepted: true,
            currentVersion: 8,
            action: "marked_invalid",
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            tokenType: "companyAccessToken",
            accessToken: "broker-token-2",
            version: 8,
            source: "refresh",
            issuedAt: "2026-05-13T00:01:00.000Z",
            expiresAt: null,
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: [{ uuid: "b" }] }),
        });

      const result = await client.request("POST", "/org2/nomenclature/api-readList", {});

      expect(result).toEqual({ success: true, data: [{ uuid: "b" }] });
      expect(mockFetch).toHaveBeenCalledTimes(5);
      expect(mockFetch.mock.calls[2][0]).toBe(
        "https://auth.example/v1/token/report-invalid"
      );
      expect(mockFetch.mock.calls[2][1].method).toBe("POST");
      expect(JSON.parse(mockFetch.mock.calls[2][1].body)).toEqual({
        version: 7,
        reason: "bimp_401",
        details: {
          endpoint: "/org2/nomenclature/api-readList",
        },
      });
      expect(mockFetch.mock.calls[4][1].headers["access-token"]).toBe("broker-token-2");
    }
  );

  it("should reject company switching when auth service provides the company token", async () => {
    const client = new BimpClient({
      authProvider: "service",
      authUrl: "https://auth.example",
      authKey: "consumer-key",
    });

    await expect(client.switchCompany("000001")).rejects.toThrow(
      "Company switching is not available when BIMP_AUTH_PROVIDER=service"
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("should list companies with the company token from the auth service", async () => {
    const client = new BimpClient({
      authProvider: "service",
      authUrl: "https://auth.example",
      authKey: "consumer-key",
    });
    const companies = [{ code: "000001220", name: "HEYLOVE", uuid: "u1" }];
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ accessToken: "company-token", version: 1 }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true, data: companies }) });

    await expect(client.listCompanies()).resolves.toEqual(companies);
    expect(mockFetch.mock.calls[1][0]).toBe("https://app.bimpsoft.com/org2/company/api-readDetailedList");
    expect(mockFetch.mock.calls[1][1].headers["access-token"]).toBe("company-token");
  });

  it("should handle GET requests with query params", async () => {
    const client = new BimpClient({
      email: "test@test.com",
      password: "pass",
      companyCode: "000001",
    });

    // Login + select + request
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { accessToken: "at", refreshToken: "rt" },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { companyAccessToken: "cat" },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: [] }),
      });

    await client.request("GET", "/org2/inventory/api-readList", {
      page: 1,
      pageSize: 50,
    });

    const apiCall = mockFetch.mock.calls[2];
    expect(apiCall[0]).toContain("page=1");
    expect(apiCall[0]).toContain("pageSize=50");
    expect(apiCall[1].method).toBe("GET");
  });

  it("should substitute path parameters", async () => {
    const client = new BimpClient({
      email: "test@test.com",
      password: "pass",
      companyCode: "000001",
    });

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { accessToken: "at", refreshToken: "rt" },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { companyAccessToken: "cat" },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: {} }),
      });

    await client.request(
      "GET",
      "/org2/inventory/api-read/{productHex}/stock",
      { productHex: "abc123", orgId: "org1" }
    );

    const apiCall = mockFetch.mock.calls[2];
    expect(apiCall[0]).toContain("/org2/inventory/api-read/abc123/stock");
    expect(apiCall[0]).toContain("orgId=org1");
    expect(apiCall[0]).not.toContain("productHex");
  });
});
