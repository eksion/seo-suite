// A small HTTP client for vendor APIs. NOT the site fetcher: provider hosts are fixed in code (never taken from model or page input),
// so the SSRF and robots rules of the crawler do not apply, and a 403 or 429 from a vendor is a quota or permission answer, not a firewall block.
// API keys travel in a header, never in the URL, so they cannot end up in logs, error text or browser history.

export interface ApiRequest {
  readonly url: string;
  readonly method?: "GET" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly json?: unknown;
  /** application/x-www-form-urlencoded body (OAuth token endpoint). Never logged. */
  readonly form?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface ApiResponse {
  /** 0 when no answer arrived (network error, timeout). */
  readonly status: number;
  /** Parsed JSON, or null when the body was empty or not JSON. */
  readonly json: unknown;
  readonly failure: "timeout" | "network" | "too_large" | null;
}

export type ApiClient = (req: ApiRequest) => Promise<ApiResponse>;

const MAX_BYTES = 8_000_000;
const DEFAULT_TIMEOUT_MS = 100_000;

/** Hosts an adapter may talk to. An adapter that builds any other host is a bug, and fails closed. */
export const ALLOWED_API_HOSTS: ReadonlySet<string> = new Set(["www.googleapis.com", "chromeuxreport.googleapis.com", "oauth2.googleapis.com", "searchconsole.googleapis.com"]);

export function createApiClient(extraHosts: readonly string[] = []): ApiClient {
  const hosts = new Set([...ALLOWED_API_HOSTS, ...extraHosts]);
  return async (req) => {
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return { status: 0, json: null, failure: "network" };
    }
    if (url.protocol !== "https:" || !hosts.has(url.hostname)) return { status: 0, json: null, failure: "network" };
    try {
      const res = await fetch(url, {
        method: req.method ?? "GET",
        redirect: "error",
        signal: AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        headers: {
          accept: "application/json",
          ...(req.json !== undefined ? { "content-type": "application/json" } : {}),
          ...(req.form !== undefined ? { "content-type": "application/x-www-form-urlencoded" } : {}),
          ...req.headers,
        },
        ...(req.json !== undefined ? { body: JSON.stringify(req.json) } : req.form !== undefined ? { body: new URLSearchParams(req.form as Record<string, string>).toString() } : {}),
      });
      const text = await res.text();
      if (text.length > MAX_BYTES) return { status: res.status, json: null, failure: "too_large" };
      let json: unknown = null;
      try {
        json = text === "" ? null : JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, json, failure: null };
    } catch (e) {
      const name = (e as { name?: string }).name ?? "";
      return { status: 0, json: null, failure: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network" };
    }
  };
}

/** The `error.details[].reason` Google puts in its error bodies (for example API_KEY_INVALID), or null. */
export function googleErrorReason(json: unknown): string | null {
  const details = (json as { error?: { details?: unknown } } | null)?.error?.details;
  if (!Array.isArray(details)) return null;
  for (const d of details) {
    const reason = (d as { reason?: unknown } | null)?.reason;
    if (typeof reason === "string") return reason;
  }
  return null;
}
