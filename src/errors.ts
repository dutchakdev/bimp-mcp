export const READ_ONLY_COPY = "Write operations are disabled: server runs with BIMP_MCP_READ_ONLY=true.";

/**
 * A utility refused an operation it does not take (a write handed to a read
 * utility, a non-update op handed to bimp_bulk_update). `render` builds the
 * message for the server mode: it gets the tool that accepts writes
 * (bimp_api_write in split mode, bimp_api in legacy mode), or null when the
 * server is read-only. `message` is the split-mode text.
 */
export class WriteRouteError extends Error {
  constructor(readonly render: (writeTool: string | null) => string) {
    super(render("bimp_api_write"));
    this.name = "WriteRouteError";
  }
}

export class BimpApiError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly errors: string[];
  readonly warnings: string[];

  constructor(
    status: number,
    method: string,
    path: string,
    errors: string[],
    warnings: string[],
    detail: string
  ) {
    super(`BIMP ${status} ${method} ${path}${detail ? `: ${detail}` : ""}`);
    this.name = "BimpApiError";
    this.status = status;
    this.method = method;
    this.path = path;
    this.errors = errors;
    this.warnings = warnings;
  }
}

function collectMessages(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      if (item) out.push(item);
    } else if (item && typeof item === "object") {
      const msg = (item as { message?: unknown }).message;
      if (typeof msg === "string" && msg) out.push(msg);
    }
  }
  return out;
}

export function toBimpApiError(
  status: number,
  method: string,
  path: string,
  body: string
): BimpApiError {
  let errors: string[] = [];
  let warnings: string[] = [];
  try {
    const parsed = JSON.parse(body) as { errors?: unknown; warnings?: unknown } | null;
    if (parsed && typeof parsed === "object") {
      errors = collectMessages(parsed.errors);
      warnings = collectMessages(parsed.warnings);
    }
  } catch {
    // not JSON — fall back to the raw body below
  }
  const detail = errors.length > 0 ? errors.join("; ") : body.slice(0, 300);
  return new BimpApiError(status, method, path, errors, warnings, detail);
}
