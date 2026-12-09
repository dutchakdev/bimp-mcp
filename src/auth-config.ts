import type { BimpClientConfig } from "./client.js";

type Env = Record<string, string | undefined>;

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const AUTH_VARS = ["BIMP_AUTH_PROVIDER", "BIMP_AUTH_KEY", "BIMP_EMAIL", "BIMP_PASSWORD"];

/**
 * Parse a dotenv-style file: KEY=VALUE, `#` comments, optional `export`.
 * Quoted values are taken verbatim up to the closing quote (so `=` and `#`
 * survive) and anything after it is ignored. In unquoted values `#` starts a
 * comment only after whitespace, as in a shell, so `abc#def` stays intact.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    if (!KEY_RE.test(key)) continue;
    // Look for the comment before trimming: in `KEY= # note` the space after `=` counts.
    const rest = line.slice(eq + 1);
    const start = rest.trimStart();
    const quote = start[0];
    const close = quote === '"' || quote === "'" ? start.indexOf(quote, 1) : -1;
    out[key] = close > 0 ? start.slice(1, close) : rest.replace(/\s#.*$/, "").trim();
  }
  return out;
}

function isSet(v: string | undefined): boolean {
  return v !== undefined && v.trim() !== "";
}

export interface EnvFileResult {
  /** Path the values came from, or null when nothing was loaded. */
  loadedFrom: string | null;
  /** Only the variables the environment did not already set. */
  values: Record<string, string>;
  /** Set when BIMP_MCP_ENV_FILE names a file that cannot be read. */
  missing?: string;
}

/**
 * Some MCP clients start servers without the `env` block from their config
 * (ChatGPT's embedded Codex in cloud environments does). This lets the server
 * find its settings on its own: an explicit BIMP_MCP_ENV_FILE always loads;
 * the default `$XDG_CONFIG_HOME/bimp-mcp/bimp.env` (or `~/.config/...`) loads
 * fully when no auth variables were passed, and only its BIMP_MCP_* options
 * otherwise. Existing variables always win.
 */
export function envFileFallback(
  env: Env,
  home: string,
  readFile: (path: string) => string | null
): EnvFileResult {
  const explicit = env.BIMP_MCP_ENV_FILE?.trim();
  // A client that passed its own auth still gets the machine-wide BIMP_MCP_*
  // options (telemetry, flags) from the default file, but never its auth.
  let optionsOnly = false;
  let path: string;
  if (explicit) {
    path = explicit.startsWith("~/") ? `${home}/${explicit.slice(2)}` : explicit;
  } else {
    optionsOnly = AUTH_VARS.some((k) => isSet(env[k]));
    const configHome = env.XDG_CONFIG_HOME?.trim() || `${home}/.config`;
    path = `${configHome}/bimp-mcp/bimp.env`;
  }

  const text = readFile(path);
  if (text === null) {
    return explicit ? { loadedFrom: null, values: {}, missing: path } : { loadedFrom: null, values: {} };
  }

  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(parseEnvFile(text))) {
    if (k === "BIMP_MCP_ENV_FILE" || isSet(env[k])) continue;
    if (optionsOnly && !k.startsWith("BIMP_MCP_")) continue;
    values[k] = v;
  }
  if (optionsOnly && Object.keys(values).length === 0) return { loadedFrom: null, values: {} };
  return { loadedFrom: path, values };
}

export interface ResolvedAuthConfig {
  config: BimpClientConfig;
  /** How the mode was chosen, for the startup log line. */
  source: string;
}

/** Choose the auth mode from the environment. Throws on an unknown BIMP_AUTH_PROVIDER. */
export function resolveAuthConfig(env: Env): ResolvedAuthConfig {
  const raw = env.BIMP_AUTH_PROVIDER?.trim() ?? "";
  const provider = raw.toLowerCase();
  const baseUrl = env.BIMP_BASE_URL?.trim() || undefined;

  let mode: "service" | "direct";
  let source: string;
  if (provider === "service" || provider === "direct") {
    mode = provider;
    source = "BIMP_AUTH_PROVIDER";
  } else if (provider === "") {
    const inferService = isSet(env.BIMP_AUTH_KEY) && !isSet(env.BIMP_EMAIL);
    mode = inferService ? "service" : "direct";
    source = inferService ? "inferred from BIMP_AUTH_KEY" : "default";
  } else {
    // Never echo the value: a misplaced key or password lands in the client's log.
    throw new Error(
      `BIMP_AUTH_PROVIDER must be "service" or "direct", got an unrecognized ${raw.length}-character value (not shown)`
    );
  }

  const config: BimpClientConfig =
    mode === "service"
      ? {
          authProvider: "service",
          authUrl: env.BIMP_AUTH_URL?.trim() ?? "",
          authKey: env.BIMP_AUTH_KEY?.trim() ?? "",
          baseUrl,
        }
      : {
          authProvider: "direct",
          email: env.BIMP_EMAIL?.trim() ?? "",
          password: env.BIMP_PASSWORD ?? "",
          companyCode: env.BIMP_COMPANY_CODE?.trim() ?? "",
          baseUrl,
        };
  return { config, source };
}
