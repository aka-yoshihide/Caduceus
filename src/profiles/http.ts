// Sandboxed HTTP client for profiles. Everything goes through the global
// fetch with: an absolute URL, http/https only, a per-call timeout, and a
// response size cap. This is the single network door profiles have; the
// registry tools remain available through ctx.tools. Defaults come from
// config.profiles.httpTimeoutMs and config.profiles.httpMaxBytes.
export interface SandboxHttpResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  json?: unknown;
  truncated: boolean;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

const HARD_MAX_BODY = 5_000_000;
const MAX_HEADERS = 40;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BODY = 200_000;

export class SandboxHttp {
  constructor(
    private budget: { charge: (cost?: number) => void },
    private log: { warn: (...a: unknown[]) => void },
    private limits: { timeoutMs?: number; maxBytes?: number } = {},
  ) {}

  private async request(
    method: HttpMethod,
    url: string,
    options: { headers?: Record<string, string>; body?: unknown; timeoutMs?: number; maxBytes?: number } = {},
  ): Promise<SandboxHttpResult> {
    let parsed: URL;
    try {
      parsed = new URL(String(url));
    } catch {
      throw new Error(`invalid url: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("only http(s) urls are allowed");
    // Loopback is allowed (MCP servers and local tooling run there); private
    // ranges other than loopback are fine to block only if a deployment needs
    // it — keep the default open and documented.
    this.budget.charge(2);

    const defaultTimeout = Math.max(1000, Number(this.limits.timeoutMs) || DEFAULT_TIMEOUT_MS);
    const defaultMaxBytes = Math.min(HARD_MAX_BODY, Math.max(200, Number(this.limits.maxBytes) || DEFAULT_MAX_BODY));
    const timeoutMs = Math.min(120000, Math.max(1000, Number(options.timeoutMs) || defaultTimeout));
    const maxBytes = Math.min(HARD_MAX_BODY, Math.max(200, Number(options.maxBytes) || defaultMaxBytes));
    const headers: Record<string, string> = {
      "user-agent": "Caduceus/0.1 (profile http)",
      ...(options.headers ?? {}),
    };
    let body: string | undefined;
    if (options.body !== undefined && options.body !== null) {
      if (typeof options.body === "string") body = options.body;
      else {
        body = JSON.stringify(options.body);
        headers["content-type"] ||= "application/json";
      }
    }

    const res = await fetch(parsed, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    const truncated = raw.length > maxBytes;
    if (truncated) {
      this.log.warn(`profile http response from ${parsed.host} truncated to ${maxBytes} chars`);
    }
    const text = truncated ? raw.slice(0, maxBytes) : raw;
    let json: unknown;
    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("json")) {
      try {
        json = JSON.parse(text);
      } catch {
        /* leave undefined */
      }
    }
    const headerObj: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of res.headers) {
      if (count++ >= MAX_HEADERS) break;
      headerObj[k] = v;
    }
    return { status: res.status, headers: headerObj, body: text, json, truncated };
  }

  get = (url: string, options?: { headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number }) =>
    this.request("GET", url, options);

  post = (
    url: string,
    body?: unknown,
    options?: { headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number },
  ) => this.request("POST", url, { ...options, body });

  put = (
    url: string,
    body?: unknown,
    options?: { headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number },
  ) => this.request("PUT", url, { ...options, body });

  patch = (
    url: string,
    body?: unknown,
    options?: { headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number },
  ) => this.request("PATCH", url, { ...options, body });

  del = (url: string, options?: { headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number }) =>
    this.request("DELETE", url, options);

  fetch = (
    url: string,
    options: { method?: HttpMethod; headers?: Record<string, string>; body?: unknown; timeoutMs?: number; maxBytes?: number } = {},
  ) => this.request(options.method ?? "GET", url, options);
}

export function createSandboxHttp(
  budget: { charge: (cost?: number) => void },
  log: { warn: (...a: unknown[]) => void },
  limits: { timeoutMs?: number; maxBytes?: number } = {},
): SandboxHttp {
  return new SandboxHttp(budget, log, limits);
}
