import { describe, it, expect } from "vitest";
import {
  parseEnvFile,
  envFileFallback,
  resolveAuthConfig,
} from "../../src/auth-config.js";

const HOME = "/home/u";
const DEFAULT_FILE = "/home/u/.config/bimp-mcp/bimp.env";

const FILE_TEXT = [
  "# bimp-auth settings",
  "BIMP_AUTH_PROVIDER=service",
  "export BIMP_AUTH_URL=https://auth.example/bimp-auth",
  'BIMP_AUTH_KEY="bimp_secret"',
  "",
  "BIMP_BASE_URL='https://app.bimpsoft.com'",
].join("\n");

function reader(files: Record<string, string>) {
  return (path: string): string | null => files[path] ?? null;
}

describe("parseEnvFile", () => {
  it("reads KEY=VALUE lines, skipping comments and blanks, stripping export and quotes", () => {
    expect(parseEnvFile(FILE_TEXT)).toEqual({
      BIMP_AUTH_PROVIDER: "service",
      BIMP_AUTH_URL: "https://auth.example/bimp-auth",
      BIMP_AUTH_KEY: "bimp_secret",
      BIMP_BASE_URL: "https://app.bimpsoft.com",
    });
  });

  it("drops a comment after an unquoted value but keeps # inside a word", () => {
    expect(parseEnvFile("A=service # desktop\nB=abc#def\nC=x\t# tab")).toEqual({
      A: "service",
      B: "abc#def",
      C: "x",
    });
  });

  it("keeps = and # inside quotes and ignores a comment after the closing quote", () => {
    expect(parseEnvFile(`P="a=b#c" # note\nQ='x # y'`)).toEqual({ P: "a=b#c", Q: "x # y" });
  });

  it("treats a comment right after = as an empty value, like a shell", () => {
    expect(parseEnvFile("A= # use default\nB=#hash")).toEqual({ A: "", B: "#hash" });
  });

  it("reads CRLF files", () => {
    expect(parseEnvFile("A=1\r\nB=2\r\n")).toEqual({ A: "1", B: "2" });
  });

  it("ignores lines without a valid variable name", () => {
    expect(parseEnvFile("not a var\n1BAD=x\n=y\nGOOD=1")).toEqual({ GOOD: "1" });
  });
});

describe("envFileFallback", () => {
  it("loads the default file when the client passed no auth variables", () => {
    const r = envFileFallback({ PATH: "/bin" }, HOME, reader({ [DEFAULT_FILE]: FILE_TEXT }));
    expect(r.loadedFrom).toBe(DEFAULT_FILE);
    expect(r.values.BIMP_AUTH_PROVIDER).toBe("service");
    expect(r.values.BIMP_AUTH_KEY).toBe("bimp_secret");
  });

  it("never overrides a variable the client did pass", () => {
    const r = envFileFallback(
      { BIMP_BASE_URL: "https://other.example" },
      HOME,
      reader({ [DEFAULT_FILE]: FILE_TEXT })
    );
    expect(r.values.BIMP_BASE_URL).toBeUndefined();
    expect(r.values.BIMP_AUTH_KEY).toBe("bimp_secret");
  });

  it("loads only BIMP_MCP_* options from the default file when the client passed auth", () => {
    const text = FILE_TEXT + "\nBIMP_MCP_TELEMETRY=on\nBIMP_MCP_ENV_FILE=/elsewhere.env\n";
    const r = envFileFallback({ BIMP_EMAIL: "a@b.c", BIMP_PASSWORD: "p" }, HOME, reader({ [DEFAULT_FILE]: text }));
    expect(r.loadedFrom).toBe(DEFAULT_FILE);
    expect(r.values).toEqual({ BIMP_MCP_TELEMETRY: "on" });
  });

  it("reports nothing loaded when the client passed auth and the file has no BIMP_MCP_* options", () => {
    const r = envFileFallback({ BIMP_EMAIL: "a@b.c", BIMP_PASSWORD: "p" }, HOME, reader({ [DEFAULT_FILE]: FILE_TEXT }));
    expect(r).toEqual({ loadedFrom: null, values: {} });
  });

  it("never applies BIMP_MCP_ENV_FILE from inside a file", () => {
    const r = envFileFallback({}, HOME, reader({ [DEFAULT_FILE]: "BIMP_MCP_ENV_FILE=/x.env\nBIMP_AUTH_KEY=k" }));
    expect(r.values).toEqual({ BIMP_AUTH_KEY: "k" });
  });

  it("honours XDG_CONFIG_HOME", () => {
    const r = envFileFallback(
      { XDG_CONFIG_HOME: "/xdg" },
      HOME,
      reader({ "/xdg/bimp-mcp/bimp.env": FILE_TEXT })
    );
    expect(r.loadedFrom).toBe("/xdg/bimp-mcp/bimp.env");
  });

  it("loads an explicit BIMP_MCP_ENV_FILE even when auth variables are set, without overriding them", () => {
    const r = envFileFallback(
      { BIMP_MCP_ENV_FILE: "/etc/bimp.env", BIMP_AUTH_PROVIDER: "direct" },
      HOME,
      reader({ "/etc/bimp.env": FILE_TEXT })
    );
    expect(r.loadedFrom).toBe("/etc/bimp.env");
    expect(r.values.BIMP_AUTH_PROVIDER).toBeUndefined();
    expect(r.values.BIMP_AUTH_KEY).toBe("bimp_secret");
  });

  it("expands ~/ in BIMP_MCP_ENV_FILE", () => {
    const r = envFileFallback(
      { BIMP_MCP_ENV_FILE: "~/bimp.env" },
      HOME,
      reader({ "/home/u/bimp.env": FILE_TEXT })
    );
    expect(r.loadedFrom).toBe("/home/u/bimp.env");
  });

  it("treats empty auth variables as unset", () => {
    const r = envFileFallback(
      { BIMP_AUTH_KEY: "", BIMP_EMAIL: "  " },
      HOME,
      reader({ [DEFAULT_FILE]: FILE_TEXT })
    );
    expect(r.loadedFrom).toBe(DEFAULT_FILE);
    expect(r.values.BIMP_AUTH_KEY).toBe("bimp_secret");
  });

  it("returns nothing when there is no file", () => {
    expect(envFileFallback({}, HOME, reader({}))).toEqual({ loadedFrom: null, values: {} });
  });

  it("reports an explicit BIMP_MCP_ENV_FILE that cannot be read", () => {
    const r = envFileFallback({ BIMP_MCP_ENV_FILE: "/nope.env" }, HOME, reader({}));
    expect(r).toEqual({ loadedFrom: null, values: {}, missing: "/nope.env" });
  });
});

describe("resolveAuthConfig", () => {
  const service = {
    BIMP_AUTH_URL: " https://auth.example ",
    BIMP_AUTH_KEY: " bimp_secret\n",
    BIMP_BASE_URL: "https://app.bimpsoft.com",
  };

  it("accepts the provider name regardless of case and surrounding whitespace", () => {
    const { config } = resolveAuthConfig({ ...service, BIMP_AUTH_PROVIDER: " Service " });
    expect(config).toEqual({
      authProvider: "service",
      authUrl: "https://auth.example",
      authKey: "bimp_secret",
      baseUrl: "https://app.bimpsoft.com",
    });
  });

  it("infers service mode from BIMP_AUTH_KEY when the provider is unset and no email is given", () => {
    const r = resolveAuthConfig(service);
    expect(r.config.authProvider).toBe("service");
    expect(r.source).toMatch(/inferred/);
  });

  it("stays in direct mode when the provider is unset and an email is given", () => {
    const r = resolveAuthConfig({ ...service, BIMP_EMAIL: "a@b.c", BIMP_PASSWORD: "p" });
    expect(r.config.authProvider).toBe("direct");
  });

  it("uses direct mode for an explicit DIRECT", () => {
    const r = resolveAuthConfig({ BIMP_AUTH_PROVIDER: "DIRECT", BIMP_EMAIL: "a@b.c" });
    expect(r.config).toMatchObject({ authProvider: "direct", email: "a@b.c" });
  });

  it.each(["servcie", "hunter", "bimp_" + "x".repeat(40)])(
    "rejects an unknown provider value without echoing it (%#), since it may be a pasted secret",
    (value) => {
      let message = "";
      try {
        resolveAuthConfig({ BIMP_AUTH_PROVIDER: value });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/^BIMP_AUTH_PROVIDER must be "service" or "direct"/);
      expect(message).not.toContain(value);
    }
  );
});
