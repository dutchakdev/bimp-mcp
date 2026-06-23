import nodeFetch from "node-fetch";
import { logRequest } from "./request-log.js";

function _fetch(url: string | URL, init?: RequestInit): Promise<Response> {
  const fn =
    typeof globalThis.fetch === "function"
      ? globalThis.fetch
      : (nodeFetch as unknown as typeof globalThis.fetch);
  return fn(url, init);
}

export interface DirectBimpClientConfig {
  authProvider?: "direct";
  email: string;
  password: string;
  companyCode: string;
  baseUrl?: string;
  timeout?: number;
}

export interface ServiceBimpClientConfig {
  authProvider: "service";
  authUrl: string;
  authKey: string;
  baseUrl?: string;
  timeout?: number;
}

export type BimpClientConfig = DirectBimpClientConfig | ServiceBimpClientConfig;

interface TokenState {
  accessToken: string;
  refreshToken: string;
  companyAccessToken: string;
}

interface CompanyAccessToken {
  accessToken: string;
  version?: number;
}

interface AuthFailureContext {
  path: string;
}

interface AuthProvider {
  getCompanyAccessToken(): Promise<CompanyAccessToken>;
  handleRejectedToken(token: CompanyAccessToken, context: AuthFailureContext): Promise<void>;
  isRejectedTokenStatus(status: number): boolean;
  listCompanies(): Promise<unknown>;
  switchCompany(codeOrUuid: string): Promise<void>;
}

type BimpFetch = (
  method: string,
  pathTemplate: string,
  params: Record<string, unknown>,
  headers: Record<string, string>,
  timeout?: number
) => Promise<Response>;

interface TokenResponse {
  accessToken: string;
  version: number;
}

export class BimpClient {
  private config: { baseUrl: string; timeout: number };
  private authProvider: AuthProvider;
  private readonly mode: "direct" | "service";

  constructor(config: BimpClientConfig) {
    this.config = {
      baseUrl: config.baseUrl ?? "https://app.bimpsoft.com",
      timeout: config.timeout ?? 30_000,
    };
    this.authProvider = createAuthProvider(config, this.rawFetch.bind(this), this.config.timeout);
    this.mode = config.authProvider === "service" ? "service" : "direct";
  }

  async request(
    method: string,
    path: string,
    params: Record<string, unknown> = {},
    options?: { timeout?: number }
  ): Promise<unknown> {
    const start = Date.now();
    const token = await this.authProvider.getCompanyAccessToken();
    const result = await this.executeRequest(method, path, params, token, options?.timeout);

    if (this.authProvider.isRejectedTokenStatus(result.status)) {
      await this.authProvider.handleRejectedToken(token, { path });
      const retryToken = await this.authProvider.getCompanyAccessToken();
      const retry = await this.executeRequest(method, path, params, retryToken, options?.timeout);
      const finalStatus = retry.status;
      logRequest(entryFor(method, path, params, finalStatus, start, retry.data));
      if (!retry.ok) {
        throw new Error(`BIMP API error: ${retry.status} on ${method} ${path}`);
      }
      return retry.data;
    }

    logRequest(entryFor(method, path, params, result.status, start, result.data));
    if (!result.ok) {
      throw new Error(`BIMP API error: ${result.status} on ${method} ${path}`);
    }
    return result.data;
  }

  async switchCompany(codeOrUuid: string): Promise<void> {
    await this.authProvider.switchCompany(codeOrUuid);
  }

  async listCompanies(): Promise<unknown> {
    return this.authProvider.listCompanies();
  }

  async describeCompany(): Promise<{ mode: "direct" | "service"; activeOrganization: string; note: string }> {
    let activeOrganization = "(unknown)";
    try {
      const res = (await this.request("POST", "/org2/salesInvoice/api-readList", {
        pagination: { offset: 0, count: 1 },
      })) as { data?: Array<{ organization?: { name?: string } }> };
      activeOrganization = res.data?.[0]?.organization?.name ?? "(unknown)";
    } catch {
      // best effort — describing the company must never throw
    }
    const note =
      this.mode === "service"
        ? "Service auth mode: the company is fixed by the auth-service token; listing/switching companies is unavailable. activeOrganization is derived from your data."
        : "Direct auth mode. Use bimp_auth_listCompanies output above for the full list.";
    return { mode: this.mode, activeOrganization, note };
  }

  private async executeRequest(
    method: string,
    pathTemplate: string,
    params: Record<string, unknown>,
    token: CompanyAccessToken,
    timeout?: number
  ): Promise<{ ok: boolean; status: number; data: unknown }> {
    const resp = await this.rawFetch(
      method,
      pathTemplate,
      params,
      { "access-token": token.accessToken },
      timeout
    );

    if (this.authProvider.isRejectedTokenStatus(resp.status)) {
      return { ok: false, status: resp.status, data: null };
    }

    const json = (await resp.json()) as unknown;
    return { ok: resp.ok, status: resp.status, data: json };
  }

  private async rawFetch(
    method: string,
    pathTemplate: string,
    params: Record<string, unknown>,
    headers: Record<string, string>,
    timeout?: number
  ): Promise<Response> {
    let path = pathTemplate;
    const bodyParams = { ...params };
    const pathParamRegex = /\{(\w+)\}/g;
    let match;
    while ((match = pathParamRegex.exec(pathTemplate)) !== null) {
      const paramName = match[1];
      if (paramName in bodyParams) {
        path = path.replace(`{${paramName}}`, String(bodyParams[paramName]));
        delete bodyParams[paramName];
      }
    }

    let url = `${this.config.baseUrl}${path}`;

    const fetchOptions: RequestInit & { signal?: AbortSignal } = {
      method,
      headers: {
        "accept-language": "uk-UA",
        "content-type": "application/json",
        ...headers,
      },
    };

    if (method === "GET") {
      const queryParams = new URLSearchParams();
      for (const [key, value] of Object.entries(bodyParams)) {
        if (value !== undefined && value !== null) {
          queryParams.set(key, String(value));
        }
      }
      const qs = queryParams.toString();
      if (qs) url += `?${qs}`;
    } else {
      fetchOptions.body = JSON.stringify(bodyParams);
    }

    const controller = new AbortController();
    const timeoutMs = timeout ?? this.config.timeout;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    fetchOptions.signal = controller.signal;

    try {
      return await _fetch(url, fetchOptions);
    } finally {
      clearTimeout(timer);
    }
  }
}

function entryFor(
  method: string,
  path: string,
  params: Record<string, unknown>,
  status: number,
  start: number,
  data: unknown
) {
  let bytes = 0;
  try { bytes = JSON.stringify(data).length; } catch { /* ignore */ }
  return {
    ts: new Date(start).toISOString(),
    method, path,
    params: JSON.stringify(params).slice(0, 300),
    status, latencyMs: Date.now() - start, bytes,
  };
}

class DirectAuthProvider implements AuthProvider {
  private tokens: TokenState | null = null;
  private loginPromise: Promise<void> | null = null;

  constructor(
    private readonly config: DirectBimpClientConfig,
    private readonly fetchBimp: BimpFetch
  ) {}

  async getCompanyAccessToken(): Promise<CompanyAccessToken> {
    await this.ensureAuthenticated();
    return { accessToken: this.tokens!.companyAccessToken };
  }

  async handleRejectedToken(): Promise<void> {
    await this.refreshAuth();
  }

  isRejectedTokenStatus(status: number): boolean {
    return status === 401 || status === 498;
  }

  async switchCompany(codeOrUuid: string): Promise<void> {
    if (!this.tokens) {
      throw new Error("Must be logged in before switching company");
    }
    const body: Record<string, string> = codeOrUuid.includes("-")
      ? { uuid: codeOrUuid }
      : { code: codeOrUuid };

    const resp = await this.fetchBimp(
      "POST",
      "/org2/auth/api-selectCompany",
      body,
      { "access-token": this.tokens.accessToken }
    );
    const json = (await resp.json()) as {
      success: boolean;
      data: { companyAccessToken: string };
    };
    if (!json.success) {
      throw new Error("Failed to switch company");
    }
    this.tokens.companyAccessToken = json.data.companyAccessToken;
  }

  async listCompanies(): Promise<unknown> {
    await this.ensureAuthenticated();
    const resp = await this.fetchBimp(
      "POST",
      "/org2/company/api-readDetailedList",
      {},
      { "access-token": this.tokens!.accessToken }
    );
    const json = (await resp.json()) as { success: boolean; data: unknown };
    return json.data;
  }

  private async ensureAuthenticated(): Promise<void> {
    if (this.tokens) return;
    if (this.loginPromise) {
      await this.loginPromise;
      return;
    }
    this.loginPromise = this.login();
    try {
      await this.loginPromise;
    } finally {
      this.loginPromise = null;
    }
  }

  private async login(): Promise<void> {
    const loginResp = await this.fetchBimp(
      "POST",
      "/org2/auth/api-login",
      { email: this.config.email, password: this.config.password },
      {}
    );
    const loginJson = (await loginResp.json()) as {
      success: boolean;
      data: { accessToken: string; refreshToken: string };
    };
    if (!loginJson.success) {
      throw new Error("BIMP login failed");
    }

    const selectResp = await this.fetchBimp(
      "POST",
      "/org2/auth/api-selectCompany",
      { code: this.config.companyCode },
      { "access-token": loginJson.data.accessToken }
    );
    const selectJson = (await selectResp.json()) as {
      success: boolean;
      data: { companyAccessToken: string };
    };
    if (!selectJson.success) {
      throw new Error("BIMP company selection failed");
    }

    this.tokens = {
      accessToken: loginJson.data.accessToken,
      refreshToken: loginJson.data.refreshToken,
      companyAccessToken: selectJson.data.companyAccessToken,
    };
  }

  private async refreshAuth(): Promise<void> {
    if (!this.tokens) {
      await this.login();
      return;
    }

    try {
      const refreshResp = await this.fetchBimp(
        "POST",
        "/org2/auth/api-refresh",
        { refreshToken: this.tokens.refreshToken },
        { "access-token": this.tokens.accessToken }
      );

      if (!refreshResp.ok) {
        this.tokens = null;
        await this.login();
        return;
      }

      const refreshJson = (await refreshResp.json()) as {
        success: boolean;
        data: { accessToken: string; refreshToken: string };
      };

      const selectResp = await this.fetchBimp(
        "POST",
        "/org2/auth/api-selectCompany",
        { code: this.config.companyCode },
        { "access-token": refreshJson.data.accessToken }
      );
      const selectJson = (await selectResp.json()) as {
        success: boolean;
        data: { companyAccessToken: string };
      };

      this.tokens = {
        accessToken: refreshJson.data.accessToken,
        refreshToken: refreshJson.data.refreshToken,
        companyAccessToken: selectJson.data.companyAccessToken,
      };
    } catch {
      this.tokens = null;
      await this.login();
    }
  }
}

class ServiceAuthProvider implements AuthProvider {
  private readonly authUrl: string;

  constructor(
    private readonly config: ServiceBimpClientConfig,
    private readonly timeout: number
  ) {
    if (!config.authUrl) {
      throw new Error("BIMP_AUTH_URL is required when BIMP_AUTH_PROVIDER=service");
    }
    if (!config.authKey) {
      throw new Error("BIMP_AUTH_KEY is required when BIMP_AUTH_PROVIDER=service");
    }
    this.authUrl = config.authUrl.replace(/\/+$/, "");
  }

  async getCompanyAccessToken(): Promise<CompanyAccessToken> {
    const response = await this.requestJson("GET", "/v1/token");
    const token = response as Partial<TokenResponse>;

    if (typeof token.accessToken !== "string" || token.accessToken.length === 0) {
      throw new Error("BIMP auth service returned an invalid token response");
    }
    if (typeof token.version !== "number") {
      throw new Error("BIMP auth service returned an invalid token version");
    }

    return {
      accessToken: token.accessToken,
      version: token.version,
    };
  }

  async handleRejectedToken(
    token: CompanyAccessToken,
    context: AuthFailureContext
  ): Promise<void> {
    await this.requestJson("POST", "/v1/token/report-invalid", {
      version: token.version,
      reason: "bimp_401",
      details: {
        endpoint: context.path,
      },
    });
  }

  isRejectedTokenStatus(status: number): boolean {
    return status === 401 || status === 403 || status === 498;
  }

  async switchCompany(): Promise<void> {
    throw new Error("Company switching is not available when BIMP_AUTH_PROVIDER=service");
  }

  async listCompanies(): Promise<unknown> {
    throw new Error("Company listing is only available in direct auth mode");
  }

  private async requestJson(
    method: string,
    path: string,
    body?: Record<string, unknown>
  ): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    const init: RequestInit & { signal?: AbortSignal } = {
      method,
      headers: {
        "x-bimp-auth-key": this.config.authKey,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      signal: controller.signal,
    };

    if (body) {
      init.body = JSON.stringify(body);
    }

    try {
      const resp = await _fetch(`${this.authUrl}${path}`, init);
      if (!resp.ok) {
        throw new Error(`BIMP auth service error: ${resp.status} on ${method} ${path}`);
      }
      return (await resp.json()) as unknown;
    } finally {
      clearTimeout(timer);
    }
  }
}

function createAuthProvider(
  config: BimpClientConfig,
  fetchBimp: BimpFetch,
  timeout: number
): AuthProvider {
  if (config.authProvider === "service") {
    return new ServiceAuthProvider(config, timeout);
  }
  return new DirectAuthProvider(config, fetchBimp);
}
