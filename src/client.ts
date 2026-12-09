import nodeFetch from "node-fetch";
import { getTelemetry, recordRequest } from "./telemetry.js";
import { toBimpApiError } from "./errors.js";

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
  retryBaseMs?: number;
}

export interface ServiceBimpClientConfig {
  authProvider: "service";
  authUrl: string;
  authKey: string;
  baseUrl?: string;
  timeout?: number;
  retryBaseMs?: number;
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
  /** Code (or uuid, after a switch by uuid) of the company the token belongs to. */
  activeCompany(): Promise<string | null>;
  switchCompany(codeOrUuid: string): Promise<void>;
}

/** What `bimp_auth_listCompanies` returns: the company, its legal entities, and the account's companies. */
export interface CompanyContext {
  mode: "direct" | "service";
  /** The company requests run against; null when it cannot be determined. */
  company: { code: string; name: string | null } | null;
  /** Legal entities (ТОВ/ФОП) inside the active company — not companies. */
  organizations: string[];
  companies: Array<{ code: string; name: string; active: boolean }>;
  note: string;
}

export const DIRECT_AUTH_MISSING =
  "Direct auth is not configured: BIMP_EMAIL and BIMP_PASSWORD are empty. " +
  "To use bimp-auth instead, set BIMP_AUTH_PROVIDER=service with BIMP_AUTH_URL and BIMP_AUTH_KEY " +
  "(in the MCP client's env or in ~/.config/bimp-mcp/bimp.env).";

type BimpFetch = (
  method: string,
  pathTemplate: string,
  params: Record<string, unknown>,
  headers: Record<string, string>,
  timeout?: number
) => Promise<Response>;

interface RequestResult {
  ok: boolean;
  status: number;
  data: unknown;
  errorBody: string;
  retryAfter: string | null;
}

const MAX_ATTEMPTS = 3;
const MAX_RETRY_AFTER_MS = 10_000;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

/** Wraps a rejected fetch (network failure or timeout) so only transport errors are retried. */
class TransportError extends Error {
  constructor(readonly cause: unknown) {
    super("BIMP transport error");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readBodyText(resp: Response): Promise<string> {
  try {
    if (typeof resp.text === "function") return await resp.text();
    return JSON.stringify(await resp.json());
  } catch {
    return "";
  }
}

interface TokenResponse {
  accessToken: string;
  version: number;
}

export class BimpClient {
  private config: { baseUrl: string; timeout: number; retryBaseMs: number };
  private authProvider: AuthProvider;
  private readonly mode: "direct" | "service";

  constructor(config: BimpClientConfig) {
    this.config = {
      baseUrl: config.baseUrl ?? "https://app.bimpsoft.com",
      timeout: config.timeout ?? 30_000,
      retryBaseMs: config.retryBaseMs ?? 500,
    };
    this.authProvider = createAuthProvider(config, this.rawFetch.bind(this), this.config.timeout);
    this.mode = config.authProvider === "service" ? "service" : "direct";
  }

  async request(
    method: string,
    path: string,
    params: Record<string, unknown> = {},
    options?: { timeout?: number; retry?: boolean }
  ): Promise<unknown> {
    const start = performance.now();
    const maxAttempts = options?.retry ? MAX_ATTEMPTS : 1;
    // Updated as each step happens, so a failure after a refresh still reports it.
    const stats = { authMs: 0, refreshed: false };
    let throttled = 0;
    const record = (status: number, bytes: () => number, attempts: number, error?: "transport") => {
      if (!getTelemetry()) return;
      recordRequest({
        method,
        path,
        params,
        status,
        latencyMs: Math.round(performance.now() - start),
        authMs: Math.round(stats.authMs),
        bytes: bytes(),
        attempts,
        refreshed: stats.refreshed,
        throttled,
        error,
      });
    };

    const authStart = performance.now();
    let token = await this.authProvider.getCompanyAccessToken();
    stats.authMs += performance.now() - authStart;

    for (let attempt = 1; ; attempt++) {
      let result: RequestResult;
      try {
        ({ result, token } = await this.sendWithTokenRefresh(
          method, path, params, token, stats, options?.timeout
        ));
      } catch (err) {
        if (err instanceof TransportError) {
          if (attempt < maxAttempts) {
            await sleep(this.backoffMs(attempt, undefined));
            continue;
          }
          record(0, () => 0, attempt, "transport");
          throw err.cause;
        }
        throw err;
      }

      if (result.status === 429) throttled += 1;
      if (attempt < maxAttempts && RETRYABLE_STATUSES.has(result.status)) {
        await sleep(this.backoffMs(attempt, result.retryAfter));
        continue;
      }

      record(result.status, () => responseBytes(result), attempt);
      if (!result.ok) {
        throw toBimpApiError(result.status, method, path, result.errorBody);
      }
      return result.data;
    }
  }

  private backoffMs(attempt: number, retryAfter: string | null | undefined): number {
    const seconds = retryAfter ? Number(retryAfter) : NaN;
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
    }
    const base = this.config.retryBaseMs * 2 ** (attempt - 1);
    return base + Math.floor(Math.random() * (base / 4 + 1));
  }

  private async sendWithTokenRefresh(
    method: string,
    path: string,
    params: Record<string, unknown>,
    token: CompanyAccessToken,
    stats: { authMs: number; refreshed: boolean },
    timeout?: number
  ): Promise<{ result: RequestResult; token: CompanyAccessToken }> {
    const result = await this.executeRequest(method, path, params, token, timeout);
    if (!this.authProvider.isRejectedTokenStatus(result.status)) {
      return { result, token };
    }
    stats.refreshed = true;
    const authStart = performance.now();
    try {
      await this.authProvider.handleRejectedToken(token, { path });
      token = await this.authProvider.getCompanyAccessToken();
    } finally {
      stats.authMs += performance.now() - authStart;
    }
    const retried = await this.executeRequest(method, path, params, token, timeout);
    return { result: retried, token };
  }

  async switchCompany(codeOrUuid: string): Promise<void> {
    await this.authProvider.switchCompany(codeOrUuid);
  }

  /** Companies on the account. The company token is enough, so this works in both auth modes. */
  async listCompanies(): Promise<unknown[]> {
    const res = (await this.request("POST", "/org2/company/api-readDetailedList", {})) as {
      success?: boolean;
      message?: unknown;
      data?: unknown;
    } | null;
    // A 200 with success:false (or no list) is a failure, not "zero companies".
    if (res?.success === false || !Array.isArray(res?.data)) {
      const reason = typeof res?.message === "string" && res.message ? res.message : "unexpected response";
      throw new Error(`BIMP company list failed: ${reason}`);
    }
    return res.data;
  }

  /**
   * The company list is required (its errors propagate); the active code and
   * the organizations are best-effort and degrade to null / [].
   */
  async describeCompany(): Promise<CompanyContext> {
    const [rows, activeRef, organizations] = await Promise.all([
      this.listCompanies(),
      this.authProvider.activeCompany().catch(() => null),
      this.readOrganizationNames().catch(() => [] as string[]),
    ]);

    const list = (Array.isArray(rows) ? rows : []) as Array<{ code?: string; name?: string; uuid?: string }>;
    const companies = list.map((r) => ({
      code: String(r.code ?? ""),
      name: String(r.name ?? ""),
      active: activeRef !== null && (r.code === activeRef || r.uuid === activeRef),
    }));
    const activeRow = companies.find((c) => c.active);
    const company = activeRow
      ? { code: activeRow.code, name: activeRow.name }
      : activeRef !== null
        ? { code: activeRef, name: null }
        : null;

    const entities = '"organizations" are the legal entities (ТОВ/ФОП) inside the company, not companies.';
    const note =
      this.mode === "service"
        ? `Service auth mode: bimp-auth pins the company; switching is unavailable here, use a bimp-auth key issued for another company. ${entities}`
        : `Direct auth mode: switch with bimp_auth_switchCompany({ codeOrUuid }). ${entities}`;
    return { mode: this.mode, company, organizations, companies, note };
  }

  private async readOrganizationNames(): Promise<string[]> {
    const PAGE = 100;
    const MAX_PAGES = 20;
    const names: string[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = (await this.request("POST", "/org2/organization/api-readList", {
        pagination: { offset: page * PAGE, count: PAGE },
      })) as { data?: Array<{ name?: unknown }> };
      const rows = Array.isArray(res.data) ? res.data : [];
      for (const o of rows) {
        if (typeof o.name === "string" && o.name) names.push(o.name);
      }
      if (rows.length < PAGE) break;
    }
    return names;
  }

  private async executeRequest(
    method: string,
    pathTemplate: string,
    params: Record<string, unknown>,
    token: CompanyAccessToken,
    timeout?: number
  ): Promise<RequestResult> {
    let resp: Response;
    try {
      resp = await this.rawFetch(
        method,
        pathTemplate,
        params,
        { "access-token": token.accessToken },
        timeout
      );
    } catch (err) {
      throw new TransportError(err);
    }
    const retryAfter = resp.headers?.get?.("retry-after") ?? null;

    if (this.authProvider.isRejectedTokenStatus(resp.status)) {
      return { ok: false, status: resp.status, data: null, errorBody: "", retryAfter };
    }

    if (!resp.ok) {
      return {
        ok: false,
        status: resp.status,
        data: null,
        errorBody: await readBodyText(resp),
        retryAfter,
      };
    }

    const json = (await resp.json()) as unknown;
    return { ok: true, status: resp.status, data: json, errorBody: "", retryAfter };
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

/** Response size for telemetry; computed only when telemetry is on. */
function responseBytes(result: RequestResult): number {
  if (!result.ok) return result.errorBody.length;
  try {
    return JSON.stringify(result.data)?.length ?? 0;
  } catch {
    return 0;
  }
}

class DirectAuthProvider implements AuthProvider {
  private tokens: TokenState | null = null;
  private loginPromise: Promise<void> | null = null;
  private active: string;
  /** Login, refresh and switch run one at a time, so a slow one cannot overwrite a newer session. */
  private sessionQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly config: DirectBimpClientConfig,
    private readonly fetchBimp: BimpFetch
  ) {
    this.active = config.companyCode;
  }

  async activeCompany(): Promise<string | null> {
    return this.active || null;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.sessionQueue.then(fn);
    this.sessionQueue = run.catch(() => undefined);
    return run;
  }

  /** selectCompany body for the active company: UUIDs contain "-", codes do not. */
  private selectBody(ref: string = this.active): Record<string, string> {
    return ref.includes("-") ? { uuid: ref } : { code: ref };
  }

  async getCompanyAccessToken(): Promise<CompanyAccessToken> {
    await this.ensureAuthenticated();
    return { accessToken: this.tokens!.companyAccessToken };
  }

  async handleRejectedToken(): Promise<void> {
    await this.serialize(() => this.refreshAuth());
  }

  isRejectedTokenStatus(status: number): boolean {
    return status === 401 || status === 498;
  }

  async switchCompany(codeOrUuid: string): Promise<void> {
    await this.serialize(async () => {
      if (!this.tokens) {
        throw new Error("Must be logged in before switching company");
      }
      const resp = await this.fetchBimp(
        "POST",
        "/org2/auth/api-selectCompany",
        this.selectBody(codeOrUuid),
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
      this.active = codeOrUuid;
    });
  }

  private async ensureAuthenticated(): Promise<void> {
    if (this.tokens) return;
    if (this.loginPromise) {
      await this.loginPromise;
      return;
    }
    this.loginPromise = this.serialize(() => (this.tokens ? Promise.resolve() : this.login()));
    try {
      await this.loginPromise;
    } finally {
      this.loginPromise = null;
    }
  }

  private async login(): Promise<void> {
    if (!this.config.email || !this.config.password) {
      throw new Error(DIRECT_AUTH_MISSING);
    }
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
      throw new Error(
        "BIMP login failed: check BIMP_EMAIL/BIMP_PASSWORD, or use bimp-auth with BIMP_AUTH_PROVIDER=service"
      );
    }

    const selectResp = await this.fetchBimp(
      "POST",
      "/org2/auth/api-selectCompany",
      this.selectBody(),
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
        this.selectBody(),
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

  async activeCompany(): Promise<string | null> {
    const status = (await this.requestJson("GET", "/v1/status")) as { companyCode?: unknown };
    return typeof status.companyCode === "string" && status.companyCode ? status.companyCode : null;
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
