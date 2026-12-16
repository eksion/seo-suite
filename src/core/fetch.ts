// Safe fetcher. The only way the suite touches URLs that come from users, pages or the model.
// External URLs go through node:http(s) with a pinned lookup; global fetch is never used here.
// See specs/core-fetch.md (private repo) for the rule ids (F1-F8, P1-P4, H1-H5).

import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import zlib from "node:zlib";
import { decodeBody } from "./decode.ts";
import { ipFamily, isPublicIp, type Address } from "./ip.ts";
import { crawlDelayMs, isAllowed, parseRobots, ROBOTS_MAX_BYTES, type RobotsRules } from "./robots.ts";
import { redactSecrets } from "./untrusted.ts";
import { bareHostname, isDowngrade, parseSafeUrl, DEFAULT_ALLOWED_PORTS } from "./url.ts";
import { DEFAULT_USER_AGENT, PRODUCT_TOKEN } from "./version.ts";
import { classifyBlock, type HeaderBag } from "./waf.ts";

export type FetchStatus =
  | "ok"
  | "blocked_by_waf"
  | "blocked_by_robots"
  | "auth_required"
  | "rate_limited"
  | "timeout"
  | "dns_error"
  | "tls_error"
  | "ssrf_rejected"
  | "too_large"
  | "non_html"
  | "error";

export interface FetchOptions {
  readonly userAgent?: string | undefined;
  /** Token matched against robots.txt `User-agent` lines. */
  readonly productToken?: string | undefined;
  readonly maxBytes?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxRedirects?: number | undefined;
  readonly respectRobots?: boolean | undefined;
  readonly method?: "GET" | "HEAD" | undefined;
  /** Custom request headers. Sent only to `headersOrigin`, also across redirects (F7). */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly headersOrigin?: string | undefined;
  /** Exact private IPs that may be contacted (local-site mode, F5). Never set from model input. */
  readonly allowedPrivateAddresses?: readonly string[] | undefined;
  readonly allowDowngrade?: boolean | undefined;
  readonly allowedPorts?: readonly number[] | undefined;
  /** Allowed content types for 2xx responses; "any" disables the check. Default: HTML, XML and text. */
  readonly acceptTypes?: readonly string[] | "any" | undefined;
  readonly minDelayMs?: number | undefined;
  readonly maxRetries?: number | undefined;
  /** Extra CA certificate, for tests only. */
  readonly tlsCa?: string | Uint8Array | undefined;
}

export interface FetchResult {
  readonly status: FetchStatus;
  /** Final URL, or the requested one when the fetch failed early. */
  readonly url: string;
  readonly httpStatus: number | null;
  readonly contentType: string | null;
  readonly headers: Readonly<Record<string, string>>;
  /** Raw response text. Callers must wrap it with wrapUntrusted() before it reaches a model. */
  readonly body: string | null;
  readonly bytes: number;
  readonly redirects: readonly string[];
  /** HTTP status of each redirect hop, in order (same length as `redirects`). */
  readonly redirectStatuses: readonly number[];
  /** Raw Set-Cookie lines of the final response. Only the transport checks read them, and only the cookie NAMES leave that module. */
  readonly setCookies: readonly string[];
  readonly reason: string | null;
  readonly blockVendor: string | null;
}

export interface FetchDeps {
  readonly resolve?: (host: string) => Promise<readonly Address[]>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const DEFAULTS = {
  maxBytes: 2_000_000,
  timeoutMs: 15_000,
  maxRedirects: 5,
  minDelayMs: 500,
  maxRetries: 2,
} as const;

const DEFAULT_ACCEPT: readonly string[] = [
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "text/xml",
  "application/xml",
  "application/rss+xml",
  "application/atom+xml",
];

const FORBIDDEN_CUSTOM_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "user-agent", "accept-encoding"]);
const ROBOTS_TTL_MS = 60 * 60 * 1000;
const RETRY_AFTER_CAP_MS = 30_000;

const defaultResolve = async (host: string): Promise<readonly Address[]> => {
  const rows = await dns.lookup(host, { all: true, verbatim: true });
  return rows.flatMap((r) => (r.family === 4 || r.family === 6 ? [{ address: r.address, family: r.family as 4 | 6 }] : []));
};

type Raw =
  | { readonly kind: "response"; readonly httpStatus: number; readonly headers: HeaderBag; readonly body: Uint8Array }
  | { readonly kind: "fail"; readonly status: FetchStatus; readonly reason: string };

interface Resolved {
  readonly userAgent: string;
  readonly productToken: string;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly maxRedirects: number;
  readonly respectRobots: boolean;
  readonly method: "GET" | "HEAD";
  readonly headers: Readonly<Record<string, string>>;
  readonly headersOrigin: string | null;
  readonly allowedPrivate: ReadonlySet<string>;
  readonly allowDowngrade: boolean;
  readonly allowedPorts: readonly number[];
  readonly acceptTypes: readonly string[] | "any";
  readonly minDelayMs: number;
  readonly maxRetries: number;
  readonly tlsCa: string | Uint8Array | undefined;
}

function resolveOptions(o: FetchOptions): Resolved {
  return {
    userAgent: o.userAgent ?? DEFAULT_USER_AGENT,
    productToken: o.productToken ?? PRODUCT_TOKEN,
    maxBytes: o.maxBytes ?? DEFAULTS.maxBytes,
    timeoutMs: o.timeoutMs ?? DEFAULTS.timeoutMs,
    maxRedirects: o.maxRedirects ?? DEFAULTS.maxRedirects,
    respectRobots: o.respectRobots ?? true,
    method: o.method ?? "GET",
    headers: o.headers ?? {},
    headersOrigin: o.headersOrigin ?? null,
    allowedPrivate: new Set(o.allowedPrivateAddresses ?? []),
    allowDowngrade: o.allowDowngrade ?? false,
    allowedPorts: o.allowedPorts ?? DEFAULT_ALLOWED_PORTS,
    acceptTypes: o.acceptTypes ?? DEFAULT_ACCEPT,
    minDelayMs: o.minDelayMs ?? DEFAULTS.minDelayMs,
    maxRetries: o.maxRetries ?? DEFAULTS.maxRetries,
    tlsCa: o.tlsCa,
  };
}

function cookieLines(h: HeaderBag): string[] {
  const v = Object.entries(h).find(([k]) => k.toLowerCase() === "set-cookie")?.[1];
  return v === undefined ? [] : Array.isArray(v) ? [...v] : [v as string];
}

function flattenHeaders(h: HeaderBag): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || k.toLowerCase() === "set-cookie") continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : (v as string);
  }
  return out;
}

function classifyError(e: unknown): { status: FetchStatus; reason: string } {
  const err = e as { code?: string; message?: string };
  const code = err.code ?? "";
  const message = redactSecrets(err.message ?? String(e));
  if (code === "SS_TIMEOUT") return { status: "timeout", reason: "request timed out" };
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_NODATA") return { status: "dns_error", reason: message };
  if (
    code.startsWith("ERR_TLS") ||
    code.startsWith("ERR_SSL") ||
    /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH/.test(code) ||
    /certificate|handshake|ssl|tls/i.test(message)
  ) {
    return { status: "tls_error", reason: message };
  }
  return { status: "error", reason: message };
}

function contentTypeAllowed(ct: string, accept: readonly string[] | "any"): boolean {
  if (accept === "any") return true;
  const base = ct.split(";")[0]?.trim().toLowerCase() ?? "";
  return base === "" ? true : accept.includes(base);
}

function retryAfterMs(h: HeaderBag): number | null {
  const raw = h["retry-after"];
  const v = Array.isArray(raw) ? raw[0] : (raw as string | undefined);
  if (v === undefined) return null;
  if (/^\d+$/.test(v.trim())) return Math.min(Number(v) * 1000, RETRY_AFTER_CAP_MS);
  const date = Date.parse(v);
  return Number.isNaN(date) ? null : Math.min(Math.max(date - Date.now(), 0), RETRY_AFTER_CAP_MS);
}

function requestOnce(
  url: URL,
  pinned: Address | null,
  o: Resolved,
  extraHeaders: Readonly<Record<string, string>>,
  method: "GET" | "HEAD",
  maxBytes: number,
  accept: readonly string[] | "any",
): Promise<Raw> {
  return new Promise((resolve) => {
    let settled = false;
    let req: http.ClientRequest | undefined;
    const timer = setTimeout(() => {
      req?.destroy(Object.assign(new Error("timeout"), { code: "SS_TIMEOUT" }));
    }, o.timeoutMs);
    const finish = (r: Raw): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const fail = (e: unknown): void => finish({ kind: "fail", ...classifyError(e) });

    const isHttps = url.protocol === "https:";
    const lib = isHttps ? https : http;
    const lookup =
      pinned === null
        ? undefined
        : (_host: string, options: { all?: boolean }, cb: (...a: unknown[]) => void): void => {
            if (options?.all === true) cb(null, [{ address: pinned.address, family: pinned.family }]);
            else cb(null, pinned.address, pinned.family);
          };

    const headers: Record<string, string> = {
      "user-agent": o.userAgent,
      "accept-encoding": "gzip, deflate",
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5",
      ...extraHeaders,
    };

    try {
      req = lib.request(
        {
          protocol: url.protocol,
          host: bareHostname(url),
          port: url.port === "" ? (isHttps ? 443 : 80) : Number(url.port),
          path: `${url.pathname}${url.search}`,
          method,
          headers,
          ...(lookup === undefined ? {} : { lookup }),
          ...(isHttps && o.tlsCa !== undefined ? { ca: o.tlsCa as string } : {}),
        } as https.RequestOptions,
        (res) => {
          const status = res.statusCode ?? 0;
          const ct = String(res.headers["content-type"] ?? "");
          if (status >= 200 && status < 300 && method === "GET" && !contentTypeAllowed(ct, accept)) {
            res.destroy();
            finish({ kind: "fail", status: "non_html", reason: `content type "${ct || "unknown"}" is not an allowed page type` });
            return;
          }
          const enc = String(res.headers["content-encoding"] ?? "identity").toLowerCase();
          let stream: NodeJS.ReadableStream = res;
          if (enc === "gzip" || enc === "x-gzip") stream = res.pipe(zlib.createGunzip());
          else if (enc === "deflate") stream = res.pipe(zlib.createInflate());
          else if (enc !== "identity" && enc !== "") {
            res.destroy();
            finish({ kind: "fail", status: "error", reason: `unsupported content-encoding "${enc}"` });
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          stream.on("data", (c: Buffer) => {
            total += c.length;
            if (total > maxBytes) {
              finish({ kind: "fail", status: "too_large", reason: `response is larger than ${maxBytes} bytes after decompression` });
              req?.destroy();
              return;
            }
            chunks.push(c);
          });
          stream.on("end", () => finish({ kind: "response", httpStatus: status, headers: res.headers as HeaderBag, body: Buffer.concat(chunks) }));
          stream.on("error", fail);
          res.on("error", fail);
          res.on("aborted", () => fail(Object.assign(new Error("connection aborted"), { code: "ECONNRESET" })));
        },
      );
      req.on("error", fail);
      req.end();
    } catch (e) {
      fail(e);
    }
  });
}

interface RobotsEntry {
  readonly mode: "rules" | "allow_all" | "disallow_all";
  readonly rules: RobotsRules | null;
  readonly reason: string | null;
  readonly at: number;
}

export interface Fetcher {
  (rawUrl: string, options?: FetchOptions): Promise<FetchResult>;
}

/** Create a fetcher with its own robots cache and per-host throttle. */
export function createFetcher(deps: FetchDeps = {}): Fetcher {
  const resolveHost = deps.resolve ?? defaultResolve;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());
  const robotsCache = new Map<string, RobotsEntry>();
  const queues = new Map<string, Promise<void>>();
  const lastEnd = new Map<string, number>();
  const hostDelays = new Map<string, number>();

  /** One request in flight per host, with a minimum gap between requests (P2). */
  async function withHost<T>(host: string, minDelayMs: number, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(host) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => {
      release = r;
    });
    queues.set(host, previous.then(() => mine));
    await previous;
    try {
      const gap = Math.max(minDelayMs, hostDelays.get(host) ?? 0);
      const last = lastEnd.get(host);
      if (last !== undefined && gap > 0) {
        const wait = last + gap - now();
        if (wait > 0) await sleep(wait);
      }
      return await task();
    } finally {
      lastEnd.set(host, now());
      release();
    }
  }

  async function resolveSafe(
    url: URL,
    o: Resolved,
  ): Promise<{ ok: true; pinned: Address | null } | { ok: false; status: FetchStatus; reason: string }> {
    const host = bareHostname(url);
    const literal = isIP(host) !== 0;
    let addresses: readonly Address[];
    if (literal) {
      addresses = [{ address: host, family: ipFamily(host) as 4 | 6 }];
    } else {
      try {
        addresses = await resolveHost(host);
      } catch (e) {
        return { ok: false, ...classifyError(e), status: "dns_error" as const };
      }
      if (addresses.length === 0) return { ok: false, status: "dns_error", reason: `no addresses for ${host}` };
    }
    const blocked = addresses.find((a) => !isPublicIp(a.address) && !o.allowedPrivate.has(a.address));
    if (blocked !== undefined) {
      return { ok: false, status: "ssrf_rejected", reason: `${host} resolves to a non-public address (${blocked.address})` };
    }
    return { ok: true, pinned: literal ? null : (addresses[0] as Address) };
  }

  function customHeadersFor(url: URL, o: Resolved): Record<string, string> {
    if (o.headersOrigin === null || url.origin !== o.headersOrigin) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.headers)) {
      const name = k.toLowerCase();
      if (FORBIDDEN_CUSTOM_HEADERS.has(name)) continue;
      out[name] = v;
    }
    return out;
  }

  /** One URL, with retries on 429/503. */
  async function requestWithRetries(url: URL, pinned: Address | null, o: Resolved, maxBytes: number, accept: readonly string[] | "any", method: "GET" | "HEAD"): Promise<Raw> {
    const extra = customHeadersFor(url, o);
    for (let attempt = 0; ; attempt += 1) {
      const raw = await withHost(url.host, o.minDelayMs, () => requestOnce(url, pinned, o, extra, method, maxBytes, accept));
      if (raw.kind === "response" && (raw.httpStatus === 429 || raw.httpStatus === 503) && attempt < o.maxRetries) {
        await sleep(retryAfterMs(raw.headers) ?? 1000 * 2 ** attempt);
        continue;
      }
      return raw;
    }
  }

  async function robotsFor(url: URL, o: Resolved): Promise<RobotsEntry> {
    const cached = robotsCache.get(url.origin);
    if (cached !== undefined && now() - cached.at < ROBOTS_TTL_MS) return cached;
    const entry = await loadRobots(url, o);
    robotsCache.set(url.origin, entry);
    if (entry.rules !== null) hostDelays.set(url.host, crawlDelayMs(entry.rules, o.productToken));
    return entry;
  }

  async function loadRobots(url: URL, o: Resolved): Promise<RobotsEntry> {
    const at = now();
    const robotsUrl = new URL("/robots.txt", url.origin);
    const r = await followRedirects(robotsUrl.href, o, { checkRobots: false, maxBytes: ROBOTS_MAX_BYTES, accept: "any", maxRedirects: 5 });
    if (r.status === "ssrf_rejected") return { mode: "disallow_all", rules: null, reason: `robots.txt location rejected: ${r.reason ?? ""}`, at };
    if (r.httpStatus === null) {
      return { mode: "disallow_all", rules: null, reason: `robots.txt unreachable (${r.status}${r.reason ? `: ${r.reason}` : ""}); treated as disallow (RFC 9309)`, at };
    }
    if (r.httpStatus >= 500) {
      return { mode: "disallow_all", rules: null, reason: `robots.txt returned ${r.httpStatus}; treated as disallow (RFC 9309)`, at };
    }
    if (r.httpStatus >= 400) return { mode: "allow_all", rules: null, reason: null, at };
    if (r.httpStatus >= 200 && r.httpStatus < 300 && r.body !== null) {
      return { mode: "rules", rules: parseRobots(r.body), reason: null, at };
    }
    return { mode: "allow_all", rules: null, reason: null, at };
  }

  interface FollowOptions {
    readonly checkRobots: boolean;
    readonly maxBytes: number;
    readonly accept: readonly string[] | "any";
    readonly maxRedirects: number;
  }

  async function followRedirects(rawUrl: string, o: Resolved, f: FollowOptions): Promise<FetchResult> {
    const redirects: string[] = [];
    const redirectStatuses: number[] = [];
    const base = { redirects, redirectStatuses, setCookies: [] as string[], headers: {}, contentType: null, body: null, bytes: 0, httpStatus: null, blockVendor: null } as const;
    const failed = (status: FetchStatus, url: string, reason: string): FetchResult => ({ ...base, status, url, reason });

    let parsed = parseSafeUrl(rawUrl, o.allowedPorts);
    if (!parsed.ok) return failed("ssrf_rejected", rawUrl, parsed.message);
    let current = parsed.url;

    for (let hop = 0; hop <= f.maxRedirects; hop += 1) {
      const safe = await resolveSafe(current, o);
      if (!safe.ok) return failed(safe.status, current.href, safe.reason);

      if (f.checkRobots && o.respectRobots) {
        const entry = await robotsFor(current, o);
        const allowed =
          entry.mode === "allow_all" ? true : entry.mode === "disallow_all" ? false : isAllowed(entry.rules as RobotsRules, o.productToken, `${current.pathname}${current.search}`);
        if (!allowed) {
          const reason = entry.reason ?? `robots.txt disallows ${current.pathname} for ${o.productToken}`;
          return failed("blocked_by_robots", current.href, reason);
        }
      }

      const method = f.checkRobots ? o.method : "GET";
      const raw = await requestWithRetries(current, safe.pinned, o, f.maxBytes, f.accept, method);
      if (raw.kind === "fail") return { ...base, status: raw.status, url: current.href, reason: raw.reason };

      const headers = flattenHeaders(raw.headers);
      const location = headers["location"];
      if (raw.httpStatus >= 300 && raw.httpStatus < 400 && location !== undefined) {
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          return failed("error", current.href, "redirect with an invalid Location header");
        }
        parsed = parseSafeUrl(next.href, o.allowedPorts);
        if (!parsed.ok) return failed("ssrf_rejected", next.href, `redirect rejected: ${parsed.message}`);
        if (isDowngrade(current, parsed.url) && !o.allowDowngrade) {
          return failed("ssrf_rejected", parsed.url.href, "redirect from https to http (downgrade) rejected");
        }
        redirects.push(parsed.url.href);
        redirectStatuses.push(raw.httpStatus);
        current = parsed.url;
        continue;
      }

      const verdict = classifyBlock(raw.httpStatus, raw.headers, new TextDecoder().decode(raw.body.subarray(0, 8192)), raw.body.length);
      const text = raw.body.length === 0 ? "" : decodeBody(raw.body, headers["content-type"] ?? null);
      const result: FetchResult = {
        status: "ok",
        url: current.href,
        httpStatus: raw.httpStatus,
        contentType: headers["content-type"] ?? null,
        headers,
        body: method === "HEAD" ? null : text,
        bytes: raw.body.length,
        redirects,
        redirectStatuses,
        setCookies: cookieLines(raw.headers),
        reason: null,
        blockVendor: null,
      };
      if (verdict === null) return result;
      const status: FetchStatus = verdict.kind;
      return { ...result, status, body: null, reason: verdict.reason, blockVendor: verdict.kind === "blocked_by_waf" ? verdict.vendor : null };
    }
    return failed("error", current.href, `too many redirects (more than ${f.maxRedirects})`);
  }

  return (rawUrl, options = {}) => {
    const o = resolveOptions(options);
    return followRedirects(rawUrl, o, { checkRobots: true, maxBytes: o.maxBytes, accept: o.acceptTypes, maxRedirects: o.maxRedirects });
  };
}

/** Shared default fetcher. Prefer createFetcher() when you need isolated state (tests, parallel projects). */
export const safeFetch: Fetcher = createFetcher();
