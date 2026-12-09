import { describe, it, expect, vi, beforeEach } from "vitest";
import { BimpClient } from "../../src/client.js";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const COMPANIES = [
  { code: "000001272", name: "Демонстраційна компанія NEW", uuid: "u-demo" },
  { code: "000001220", name: "HEYLOVE", uuid: "u-hey" },
  { code: "000001398", name: "NAILSMADE Shop", uuid: "u-nails" },
];
const ORGANIZATIONS = [
  { uuid: "o1", name: "ТОВ ХЕЙЛАВ" },
  { uuid: "o2", name: "ФОП Дутчак Роман Ігорович" },
];

function json(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) };
}

type Init = { body?: string; headers: Record<string, string> };
type Reply = ReturnType<typeof json>;
type Routes = Record<string, (body: Record<string, unknown>, init: Init) => Reply | Promise<Reply>>;

function route(routes: Routes) {
  mockFetch.mockImplementation(async (url: string, init: Init) => {
    const key = Object.keys(routes).find((k) => url.endsWith(k));
    if (!key) throw new Error(`unexpected fetch ${url}`);
    return routes[key](init?.body ? JSON.parse(init.body) : {}, init);
  });
}

const SERVICE_ROUTES: Routes = {
  "/v1/token": () => json({ accessToken: "company-token", version: 3 }),
  "/v1/status": () => json({ state: "valid", currentVersion: 3, companyCode: "000001220" }),
  "/org2/company/api-readDetailedList": () => json({ success: true, data: COMPANIES }),
  "/org2/organization/api-readList": () => json({ success: true, data: ORGANIZATIONS }),
};

function serviceClient() {
  return new BimpClient({ authProvider: "service", authUrl: "https://auth.example", authKey: "k" });
}

describe("describeCompany", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it("names the company bimp-auth is pinned to, not one of its legal entities", async () => {
    route(SERVICE_ROUTES);
    const ctx = await serviceClient().describeCompany();
    expect(ctx.mode).toBe("service");
    expect(ctx.company).toEqual({ code: "000001220", name: "HEYLOVE" });
    expect(ctx.organizations).toEqual(["ТОВ ХЕЙЛАВ", "ФОП Дутчак Роман Ігорович"]);
    expect(ctx.companies).toEqual([
      { code: "000001272", name: "Демонстраційна компанія NEW", active: false },
      { code: "000001220", name: "HEYLOVE", active: true },
      { code: "000001398", name: "NAILSMADE Shop", active: false },
    ]);
    expect(ctx.note).toMatch(/bimp-auth/);
  });

  it("sends the consumer key to /v1/status", async () => {
    route(SERVICE_ROUTES);
    await serviceClient().describeCompany();
    const status = mockFetch.mock.calls.find(([url]) => String(url).endsWith("/v1/status"));
    expect(status?.[0]).toBe("https://auth.example/v1/status");
    expect(status?.[1].headers["x-bimp-auth-key"]).toBe("k");
  });

  it("still lists companies when /v1/status is unavailable, with no active company", async () => {
    route({ ...SERVICE_ROUTES, "/v1/status": () => json({ error: "nope" }, 500) });
    const ctx = await serviceClient().describeCompany();
    expect(ctx.company).toBeNull();
    expect(ctx.companies.every((c) => !c.active)).toBe(true);
  });

  it("returns an empty organization list when that read fails", async () => {
    route({ ...SERVICE_ROUTES, "/org2/organization/api-readList": () => json({ message: "x" }, 500) });
    const ctx = await serviceClient().describeCompany();
    expect(ctx.organizations).toEqual([]);
    expect(ctx.company?.name).toBe("HEYLOVE");
  });

  it("propagates a bimp-auth token failure", async () => {
    route({ ...SERVICE_ROUTES, "/v1/token": () => json({ error: "forbidden" }, 403) });
    await expect(serviceClient().describeCompany()).rejects.toThrow(/403/);
  });

  it("propagates an HTTP error from the company list", async () => {
    route({ ...SERVICE_ROUTES, "/org2/company/api-readDetailedList": () => json({ message: "boom" }, 500) });
    await expect(serviceClient().describeCompany()).rejects.toThrow(/500/);
  });

  it("treats success:false from the company list as an error, not as zero companies", async () => {
    route({
      ...SERVICE_ROUTES,
      "/org2/company/api-readDetailedList": () => json({ success: false, message: "Access denied" }),
    });
    await expect(serviceClient().describeCompany()).rejects.toThrow(/company list.*Access denied/);
  });

  it("reads every organization page, not only the first 100", async () => {
    const all = Array.from({ length: 101 }, (_, i) => ({ uuid: `o${i}`, name: `ФОП ${i}` }));
    route({
      ...SERVICE_ROUTES,
      "/org2/organization/api-readList": (body) => {
        const { offset, count } = body.pagination as { offset: number; count: number };
        return json({ success: true, data: all.slice(offset, offset + count) });
      },
    });
    const ctx = await serviceClient().describeCompany();
    expect(ctx.organizations).toHaveLength(101);
    expect(ctx.organizations.at(-1)).toBe("ФОП 100");
  });

  it("marks the configured company active in direct mode", async () => {
    route({
      "/org2/auth/api-login": () => json({ success: true, data: { accessToken: "a", refreshToken: "r" } }),
      "/org2/auth/api-selectCompany": () => json({ success: true, data: { companyAccessToken: "c" } }),
      "/org2/company/api-readDetailedList": () => json({ success: true, data: COMPANIES }),
      "/org2/organization/api-readList": () => json({ success: true, data: [] }),
    });
    const client = new BimpClient({ email: "e", password: "p", companyCode: "000001398" });
    const ctx = await client.describeCompany();
    expect(ctx.mode).toBe("direct");
    expect(ctx.company).toEqual({ code: "000001398", name: "NAILSMADE Shop" });
  });

  it("follows bimp_auth_switchCompany by uuid in direct mode", async () => {
    route({
      "/org2/auth/api-login": () => json({ success: true, data: { accessToken: "a", refreshToken: "r" } }),
      "/org2/auth/api-selectCompany": () => json({ success: true, data: { companyAccessToken: "c" } }),
      "/org2/company/api-readDetailedList": () => json({ success: true, data: COMPANIES }),
      "/org2/organization/api-readList": () => json({ success: true, data: [] }),
    });
    const client = new BimpClient({ email: "e", password: "p", companyCode: "000001398" });
    await client.request("POST", "/org2/organization/api-readList", {});
    await client.switchCompany("u-hey");
    const ctx = await client.describeCompany();
    expect(ctx.company).toEqual({ code: "000001220", name: "HEYLOVE" });
  });
});

describe("direct auth company switching", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it("re-selects the switched company when a 401 forces a token refresh", async () => {
    const selected: Array<Record<string, unknown>> = [];
    let rejectNext = false;
    route({
      "/org2/auth/api-login": () => json({ success: true, data: { accessToken: "a", refreshToken: "r" } }),
      "/org2/auth/api-refresh": () => json({ success: true, data: { accessToken: "a2", refreshToken: "r2" } }),
      "/org2/auth/api-selectCompany": (body) => {
        selected.push(body);
        return json({ success: true, data: { companyAccessToken: `token-${body.code ?? body.uuid}` } });
      },
      "/org2/warehouse/api-readList": (_body, init) => {
        if (rejectNext) {
          rejectNext = false;
          return json({}, 401);
        }
        return json({ success: true, data: [{ token: init.headers["access-token"] }] });
      },
    });
    const client = new BimpClient({ email: "e", password: "p", companyCode: "000001398" });
    await client.request("POST", "/org2/warehouse/api-readList", {});
    await client.switchCompany("u-hey");
    rejectNext = true;
    const res = (await client.request("POST", "/org2/warehouse/api-readList", {})) as {
      data: Array<{ token: string }>;
    };
    expect(selected.at(-1)).toEqual({ uuid: "u-hey" });
    expect(res.data[0].token).toBe("token-u-hey");
  });
});

describe("direct auth switch racing a token refresh", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it("does not let a slow refresh overwrite a company switch made meanwhile", async () => {
    let rejectNext = false;
    let holdOriginalSelect = false;
    let releaseHeldSelect: (() => void) | undefined;
    route({
      "/org2/auth/api-login": () => json({ success: true, data: { accessToken: "a", refreshToken: "r" } }),
      "/org2/auth/api-refresh": () => json({ success: true, data: { accessToken: "a2", refreshToken: "r2" } }),
      "/org2/auth/api-selectCompany": (body) => {
        const reply = json({ success: true, data: { companyAccessToken: `token-${body.code ?? body.uuid}` } });
        if (holdOriginalSelect && body.code === "000001398") {
          holdOriginalSelect = false;
          return new Promise<Reply>((resolve) => {
            releaseHeldSelect = () => resolve(reply);
          });
        }
        return reply;
      },
      "/org2/warehouse/api-readList": (_body, init) => {
        if (rejectNext) {
          rejectNext = false;
          return json({}, 401);
        }
        return json({ success: true, data: [{ token: init.headers["access-token"] }] });
      },
    });
    const client = new BimpClient({ email: "e", password: "p", companyCode: "000001398" });
    await client.request("POST", "/org2/warehouse/api-readList", {});

    rejectNext = true;
    holdOriginalSelect = true;
    const inFlight = client.request("POST", "/org2/warehouse/api-readList", {}); // 401 → refresh, select held
    await vi.waitFor(() => expect(releaseHeldSelect).toBeDefined());
    const switching = client.switchCompany("u-hey");
    await new Promise((r) => setTimeout(r, 0));
    releaseHeldSelect!();
    await Promise.all([inFlight, switching]);

    const res = (await client.request("POST", "/org2/warehouse/api-readList", {})) as {
      data: Array<{ token: string }>;
    };
    expect(res.data[0].token).toBe("token-u-hey");
  });
});

describe("direct auth without credentials", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it("fails before calling BIMP and points at service auth", async () => {
    const client = new BimpClient({ email: "", password: "", companyCode: "" });
    await expect(client.request("POST", "/org2/organization/api-readList", {})).rejects.toThrow(
      /BIMP_EMAIL.*BIMP_PASSWORD.*BIMP_AUTH_PROVIDER=service/s
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
