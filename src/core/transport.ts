// Transport and security checks: HTTP->HTTPS redirect, www consolidation, HSTS, security headers, cookies, TLS.
// Pure functions plus one `checkTransport` that takes an injected fetcher and TLS probe, so tests need no network.
// Results hold only counts, URLs, numeric max-age and fixed tokens. Header values and cookie values are never copied out.
// A check that finds nothing returns nothing; a check that could not run says so with status "not_examined".

import { isIP } from "node:net";
import { check, type CheckResult, type CheckSeverity } from "./check-result.ts";
import type { FetchOptions, FetchStatus } from "./fetch.ts";
import { bareHostname } from "./url.ts";

export const TRANSPORT_CHECK_IDS = [
  "transport-origin-invalid",
  "http-no-https-redirect",
  "http-redirect-chain",
  "http-redirect-temporary",
  "http-redirect-not-examined",
  "http-redirect-status-not-examined",
  "www-non-www-not-consolidated",
  "www-sibling-not-examined",
  "hsts-missing",
  "hsts-duplicate",
  "hsts-weak",
  "hsts-preload-eligible",
  "csp-missing",
  "csp-report-only",
  "csp-weak",
  "nosniff-missing",
  "clickjacking-protection-missing",
  "referrer-policy-missing",
  "referrer-policy-unsafe-url",
  "permissions-policy-missing",
  "security-headers-not-examined",
  "cookie-missing-secure",
  "cookie-samesite-none-without-secure",
  "cookies-not-examined",
  "tls-expired",
  "tls-not-yet-valid",
  "tls-hostname-mismatch",
  "tls-untrusted-chain",
  "tls-expires-within-14-days",
  "tls-older-than-1.2",
  "tls-handshake-failed",
  "tls-not-examined",
] as const;
export type TransportCheckId = (typeof TRANSPORT_CHECK_IDS)[number];

export type HeaderValue = string | readonly string[] | undefined;

/** The part of a fetch result these checks use. `FetchResult` from core/fetch.ts is assignable to it. */
export interface TransportResponse {
  readonly status: FetchStatus;
  readonly url: string;
  readonly httpStatus: number | null;
  readonly headers: Readonly<Record<string, HeaderValue>>;
  readonly redirects: readonly string[];
  /** Status code of each redirect hop, in order. Needed for http-redirect-temporary. */
  readonly redirectStatuses?: readonly number[] | undefined;
  /** Raw Set-Cookie lines. Needed for the cookie checks. */
  readonly setCookies?: readonly string[] | undefined;
}

export type TransportFetchOptions = Pick<FetchOptions, "method" | "acceptTypes">;
export type TransportFetch = (url: string, options?: TransportFetchOptions) => Promise<TransportResponse>;

export type TlsProbeResult =
  | { readonly kind: "unavailable" }
  | { readonly kind: "failed" }
  | {
      readonly kind: "ok";
      /** e.g. "TLSv1.3". */
      readonly protocol: string | null;
      /** Certificate validity in milliseconds since the epoch. */
      readonly notBefore: number | null;
      readonly notAfter: number | null;
      readonly hostnameMatches: boolean;
      readonly chainTrusted: boolean;
    };
export type TlsProbe = (host: string) => Promise<TlsProbeResult>;

export interface TransportDeps {
  readonly fetch: TransportFetch;
  readonly tlsProbe: TlsProbe;
  readonly now?: () => number;
}

export const ONE_YEAR_SECONDS = 31_536_000;
const DAY_MS = 86_400_000;
const NOT_RANKING = " This is a security hardening point, not a ranking factor.";
const FETCH_OPTIONS: TransportFetchOptions = { acceptTypes: "any" };

// ---------- helpers ----------

function finding(
  id: TransportCheckId,
  status: CheckResult["status"],
  severity: CheckSeverity,
  summary: string,
  urls: readonly string[] = [],
  extra: { count?: number; detail?: Readonly<Record<string, string | number | boolean | null>> } = {},
): CheckResult {
  return check({
    id,
    status,
    severity,
    summary,
    urls,
    ...(extra.count === undefined ? {} : { count: extra.count }),
    ...(extra.detail === undefined ? {} : { detail: extra.detail }),
  });
}

export type NormalizedHeaders = ReadonlyMap<string, readonly string[]>;

/** Lower-case names; every value as a list, so a string and an array of strings are handled the same way. */
export function normalizeHeaders(headers: Readonly<Record<string, HeaderValue>>): NormalizedHeaders {
  const out = new Map<string, string[]>();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const key = name.toLowerCase();
    out.set(key, [...(out.get(key) ?? []), ...(typeof value === "string" ? [value] : value)]);
  }
  return out;
}

const splitCommas = (values: readonly string[]): string[] =>
  values.flatMap((v) => v.split(",")).map((s) => s.trim()).filter((s) => s !== "");

const headerList = (h: NormalizedHeaders, name: string): readonly string[] => h.get(name) ?? [];

/** Why a response cannot be used for header checks, as a fixed token; null when it is usable. */
export function unusableReason(r: TransportResponse): string | null {
  if (r.status !== "ok") return r.status;
  if (r.httpStatus === 401 || r.httpStatus === 403 || r.httpStatus === 429) return `http_${r.httpStatus}`;
  return null;
}

async function attempt(fetcher: TransportFetch, url: string): Promise<TransportResponse> {
  try {
    return await fetcher(url, FETCH_OPTIONS);
  } catch {
    return { status: "error", url, httpStatus: null, headers: {}, redirects: [] };
  }
}

export function siblingHost(host: string): string | null {
  if (isIP(host) !== 0 || !host.includes(".")) return null;
  return host.startsWith("www.") ? host.slice(4) : `www.${host}`;
}

// ---------- 1. HTTP -> HTTPS redirect ----------

export function redirectChecks(http: TransportResponse): CheckResult[] {
  const reason = unusableReason(http);
  if (reason !== null) {
    return [
      finding("http-redirect-not-examined", "not_examined", "info", `The plain-HTTP request ended with "${reason}", so the HTTP-to-HTTPS redirect was not examined.`, [http.url], { detail: { reason } }),
    ];
  }
  if (new URL(http.url).protocol === "http:") {
    const served = http.httpStatus !== null && http.httpStatus >= 200 && http.httpStatus < 300;
    return served
      ? [finding("http-no-https-redirect", "proven", "high", "The plain-HTTP address answers with content instead of redirecting to HTTPS.", [http.url], { detail: { httpStatus: http.httpStatus } })]
      : [];
  }
  return [...chainCheck(http), ...temporaryCheck(http)];
}

function chainCheck(http: TransportResponse): CheckResult[] {
  const hops = http.redirects.length;
  if (hops <= 1) return [];
  return [finding("http-redirect-chain", "proven", "low", `The HTTP-to-HTTPS redirect takes ${hops} hops instead of one.`, http.redirects, { count: hops, detail: { hops } })];
}

function temporaryCheck(http: TransportResponse): CheckResult[] {
  if (http.redirectStatuses === undefined) {
    return [finding("http-redirect-status-not-examined", "not_examined", "info", "The fetcher did not report redirect status codes, so permanent versus temporary redirects were not examined.", [http.url])];
  }
  const first = http.redirectStatuses[0];
  if (first === undefined || first === 301 || first === 308) return [];
  if (first !== 302 && first !== 303 && first !== 307) return [];
  return [finding("http-redirect-temporary", "proven", "low", `The first HTTP-to-HTTPS redirect uses a temporary status (${first}) instead of 301 or 308.`, [http.url], { detail: { httpStatus: first } })];
}

// ---------- 2. www / non-www ----------

const trimRoot = (u: string): string => {
  const href = new URL(u).href;
  return href.endsWith("/") ? href.slice(0, -1) : href;
};

export function wwwChecks(primary: TransportResponse, sibling: TransportResponse | null): CheckResult[] {
  if (sibling === null) return [];
  if (unusableReason(primary) !== null) {
    return [finding("www-sibling-not-examined", "not_examined", "info", "The main host could not be examined, so the www comparison was skipped.")];
  }
  const siblingReason = unusableReason(sibling);
  if (siblingReason !== null) {
    return [finding("www-sibling-not-examined", "not_examined", "info", `The sibling host (www or non-www) did not answer over HTTPS ("${siblingReason}"); this is not treated as a defect.`, [], { detail: { reason: siblingReason } })];
  }
  if (primary.httpStatus !== 200 || sibling.httpStatus !== 200) return [];
  if (trimRoot(primary.url) === trimRoot(sibling.url)) return [];
  return [finding("www-non-www-not-consolidated", "needs_check", "medium", "Both the www and non-www hosts answer 200 over HTTPS with different final URLs; one may be meant as the canonical host.", [primary.url, sibling.url], { count: 2 })];
}

// ---------- 3. HSTS ----------

export interface HstsPolicy {
  readonly maxAge: number | null;
  readonly includeSubDomains: boolean;
  readonly preload: boolean;
}

export function parseHstsPolicy(raw: string): HstsPolicy {
  const directives = raw.split(";").map((d) => d.trim().toLowerCase());
  const maxAgeText = directives.map((d) => /^max-age\s*=\s*"?(\d{1,12})"?$/.exec(d)?.[1]).find((v) => v !== undefined);
  return {
    maxAge: maxAgeText === undefined ? null : Number(maxAgeText),
    includeSubDomains: directives.includes("includesubdomains"),
    preload: directives.includes("preload"),
  };
}

/** One policy per header line; a joined "a, b" string is split too. */
export const parseHsts = (values: readonly string[]): HstsPolicy[] => splitCommas(values).map(parseHstsPolicy);

const samePolicy = (a: HstsPolicy, b: HstsPolicy): boolean =>
  a.maxAge === b.maxAge && a.includeSubDomains === b.includeSubDomains && a.preload === b.preload;

const isWeakHsts = (p: HstsPolicy): boolean => p.maxAge === null || p.maxAge < ONE_YEAR_SECONDS || !p.includeSubDomains;

export function hstsChecks(headers: NormalizedHeaders, url: string): CheckResult[] {
  const policies = parseHsts(headerList(headers, "strict-transport-security"));
  const first = policies[0];
  if (first === undefined) {
    return [finding("hsts-missing", "proven", "medium", "The HTTPS response has no Strict-Transport-Security header.", [url])];
  }
  const out: CheckResult[] = [];
  if (policies.length > 1) {
    const conflicting = policies.some((p) => !samePolicy(p, first));
    out.push(finding("hsts-duplicate", "proven", "medium", `The HTTPS response sends ${policies.length} Strict-Transport-Security policies; browsers use only the first.`, [url], { detail: { policies: policies.length, conflicting } }));
  }
  const detail = { maxAge: first.maxAge, includeSubDomains: first.includeSubDomains, preload: first.preload };
  if (isWeakHsts(first)) {
    out.push(finding("hsts-weak", "proven", "low", "The HSTS policy has a max-age below one year (31536000 seconds) or lacks includeSubDomains.", [url], { detail }));
  } else if (first.preload) {
    out.push(finding("hsts-preload-eligible", "proven", "info", "The HSTS header meets the header requirements for the preload list (the preload list itself was not checked).", [url], { detail }));
  }
  return out;
}

// ---------- 4. security headers ----------

export function parseCsp(policy: string): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, string[]>();
  for (const part of policy.split(";")) {
    const [name, ...tokens] = part.trim().split(/\s+/);
    if (name !== undefined && name !== "" && !out.has(name.toLowerCase())) out.set(name.toLowerCase(), tokens.map((t) => t.toLowerCase()));
  }
  return out;
}

export function isWeakScriptPolicy(policy: ReadonlyMap<string, readonly string[]>): boolean | null {
  const tokens = policy.get("script-src") ?? policy.get("default-src");
  if (tokens === undefined) return null;
  const hardened = tokens.includes("'strict-dynamic'") || tokens.some((t) => t.startsWith("'nonce-") || t.startsWith("'sha"));
  return tokens.includes("*") || tokens.includes("'unsafe-eval'") || (tokens.includes("'unsafe-inline'") && !hardened);
}

function cspChecks(headers: NormalizedHeaders, url: string): CheckResult[] {
  const enforced = splitCommas(headerList(headers, "content-security-policy")).map(parseCsp);
  if (enforced.length === 0) {
    const reportOnly = headerList(headers, "content-security-policy-report-only").length > 0;
    return reportOnly
      ? [finding("csp-report-only", "proven", "info", `The Content-Security-Policy is report-only and blocks nothing.${NOT_RANKING}`, [url])]
      : [finding("csp-missing", "proven", "low", `The HTTPS response has no Content-Security-Policy header.${NOT_RANKING}`, [url])];
  }
  const verdicts = enforced.map(isWeakScriptPolicy).filter((v): v is boolean => v !== null);
  if (verdicts.length > 0 && verdicts.every((v) => v)) {
    return [finding("csp-weak", "proven", "low", `The Content-Security-Policy allows unsafe-inline, unsafe-eval or a wildcard in script sources.${NOT_RANKING}`, [url])];
  }
  return [];
}

function framingChecks(headers: NormalizedHeaders, url: string): CheckResult[] {
  const hasXfo = headerList(headers, "x-frame-options").length > 0;
  const hasAncestors = splitCommas(headerList(headers, "content-security-policy")).some((p) => parseCsp(p).has("frame-ancestors"));
  if (hasXfo || hasAncestors) return [];
  return [finding("clickjacking-protection-missing", "proven", "low", `The response has neither X-Frame-Options nor a CSP frame-ancestors directive.${NOT_RANKING}`, [url])];
}

function sniffAndPolicyChecks(headers: NormalizedHeaders, url: string): CheckResult[] {
  const out: CheckResult[] = [];
  const nosniff = splitCommas(headerList(headers, "x-content-type-options")).some((t) => t.toLowerCase() === "nosniff");
  if (!nosniff) out.push(finding("nosniff-missing", "proven", "low", `The response lacks X-Content-Type-Options: nosniff.${NOT_RANKING}`, [url]));
  const referrer = splitCommas(headerList(headers, "referrer-policy")).map((t) => t.toLowerCase());
  const lastReferrer = referrer[referrer.length - 1];
  if (lastReferrer === undefined) out.push(finding("referrer-policy-missing", "proven", "info", `The response has no Referrer-Policy header.${NOT_RANKING}`, [url]));
  else if (lastReferrer === "unsafe-url") out.push(finding("referrer-policy-unsafe-url", "proven", "low", `The Referrer-Policy is unsafe-url, which sends full URLs to other sites.${NOT_RANKING}`, [url]));
  if (headerList(headers, "permissions-policy").length === 0) {
    out.push(finding("permissions-policy-missing", "proven", "info", `The response has no Permissions-Policy header.${NOT_RANKING}`, [url]));
  }
  return out;
}

export const securityHeaderChecks = (headers: NormalizedHeaders, url: string): CheckResult[] => [
  ...cspChecks(headers, url),
  ...sniffAndPolicyChecks(headers, url),
  ...framingChecks(headers, url),
];

// ---------- 5. cookies (names only, never values) ----------

export interface CookieFacts {
  readonly name: string;
  readonly secure: boolean;
  readonly sameSiteNone: boolean;
}

/** Reads the name and two attributes. The value is dropped here and never stored. */
export function parseCookie(raw: string): CookieFacts {
  const [pair = "", ...attrs] = raw.split(";").map((s) => s.trim());
  const name = pair.split("=")[0]?.trim() ?? "";
  const lowered = attrs.map((a) => a.toLowerCase().replace(/\s+/g, ""));
  return {
    name: /^[\w.\-]{1,64}$/.test(name) ? name : "(unusual name)",
    secure: lowered.includes("secure"),
    sameSiteNone: lowered.includes("samesite=none"),
  };
}

const cookieDetail = (cookies: readonly CookieFacts[]): Record<string, string> => ({ names: [...new Set(cookies.map((c) => c.name))].slice(0, 10).join(", ") });

export function cookieChecks(lines: readonly string[] | undefined, url: string): CheckResult[] {
  if (lines === undefined) {
    return [finding("cookies-not-examined", "not_examined", "info", "The fetcher did not expose Set-Cookie lines, so cookie flags were not examined.", [url])];
  }
  const cookies = lines.map(parseCookie);
  const insecure = cookies.filter((c) => !c.secure);
  const noneInsecure = cookies.filter((c) => c.sameSiteNone && !c.secure);
  const out: CheckResult[] = [];
  if (insecure.length > 0) {
    out.push(finding("cookie-missing-secure", "proven", "low", `${insecure.length} cookie(s) set over HTTPS lack the Secure flag.${NOT_RANKING}`, [url], { count: insecure.length, detail: cookieDetail(insecure) }));
  }
  if (noneInsecure.length > 0) {
    out.push(finding("cookie-samesite-none-without-secure", "proven", "low", `${noneInsecure.length} cookie(s) use SameSite=None without Secure; browsers reject them.${NOT_RANKING}`, [url], { count: noneInsecure.length, detail: cookieDetail(noneInsecure) }));
  }
  return out;
}

// ---------- 6. TLS ----------

const tlsFinding = (id: TransportCheckId, severity: CheckSeverity, summary: string, host: string, status: CheckResult["status"] = "proven"): CheckResult =>
  finding(id, status, severity, summary, [`https://${host}/`]);

/** Protocol name to a comparable number: "TLSv1.2" -> 1.2, "TLSv1" -> 1.0, "SSLv3" -> 0. Unknown -> null. */
export function tlsVersionNumber(protocol: string): number | null {
  const m = /^TLSv1(?:\.(\d))?$/.exec(protocol);
  if (m !== null) return 1 + Number(m[1] ?? 0) / 10;
  return /^SSLv\d$/.test(protocol) ? 0 : null;
}

export function tlsChecks(probe: TlsProbeResult | "threw", host: string, now: number): CheckResult[] {
  if (probe === "threw") return [tlsFinding("tls-not-examined", "info", "The TLS probe threw an error, so the certificate and protocol were not examined.", host, "not_examined")];
  if (probe.kind === "unavailable") return [tlsFinding("tls-not-examined", "info", "The TLS probe is not available in this environment, so the certificate and protocol were not examined.", host, "not_examined")];
  if (probe.kind === "failed") return [tlsFinding("tls-handshake-failed", "high", "The TLS handshake with the host failed.", host)];
  const out: CheckResult[] = [];
  if (probe.notAfter !== null && probe.notAfter < now) out.push(tlsFinding("tls-expired", "high", "The TLS certificate has expired.", host));
  else if (probe.notAfter !== null && probe.notAfter - now <= 14 * DAY_MS) {
    out.push(finding("tls-expires-within-14-days", "proven", "medium", `The TLS certificate expires in ${Math.floor((probe.notAfter - now) / DAY_MS)} day(s).`, [`https://${host}/`], { detail: { daysRemaining: Math.floor((probe.notAfter - now) / DAY_MS) } }));
  }
  if (probe.notBefore !== null && probe.notBefore > now) out.push(tlsFinding("tls-not-yet-valid", "high", "The TLS certificate is not valid yet.", host));
  if (!probe.hostnameMatches) out.push(tlsFinding("tls-hostname-mismatch", "high", "The TLS certificate does not match the host name.", host));
  if (!probe.chainTrusted) out.push(tlsFinding("tls-untrusted-chain", "high", "The TLS certificate chain is not trusted by the probe; its trust store may differ from browsers.", host, "needs_check"));
  const version = probe.protocol === null ? null : tlsVersionNumber(probe.protocol);
  if (version !== null && version < 1.2) out.push(tlsFinding("tls-older-than-1.2", "medium", "The host negotiated a TLS version older than 1.2.", host));
  return out;
}

async function runProbe(probe: TlsProbe, host: string): Promise<TlsProbeResult | "threw"> {
  try {
    return await probe(host);
  } catch {
    return "threw";
  }
}

// ---------- entry point ----------

function notExaminedHeaders(https: TransportResponse, reason: string): CheckResult[] {
  return [
    finding("security-headers-not-examined", "not_examined", "info", `The HTTPS request ended with "${reason}", so HSTS and security headers were not examined.`, [https.url], { detail: { reason } }),
    finding("cookies-not-examined", "not_examined", "info", `The HTTPS request ended with "${reason}", so cookies were not examined.`, [https.url], { detail: { reason } }),
  ];
}

function httpsChecks(https: TransportResponse): CheckResult[] {
  const reason = unusableReason(https);
  if (reason !== null) return notExaminedHeaders(https, reason);
  const headers = normalizeHeaders(https.headers);
  const cookieLines = https.setCookies ?? (headers.has("set-cookie") ? headerList(headers, "set-cookie") : undefined);
  return [...hstsChecks(headers, https.url), ...securityHeaderChecks(headers, https.url), ...cookieChecks(cookieLines, https.url)];
}

/** Run every transport check for an origin such as "https://example.com". Findings only, in a stable order. */
export async function checkTransport(origin: string, deps: TransportDeps): Promise<CheckResult[]> {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return [finding("transport-origin-invalid", "not_examined", "info", "The origin is not a valid URL, so transport checks were not run.")];
  }
  const sibling = siblingHost(bareHostname(url));
  const [http, https, siblingResponse, probe] = await Promise.all([
    attempt(deps.fetch, `http://${url.hostname}/`),
    attempt(deps.fetch, `https://${url.hostname}/`),
    sibling === null ? Promise.resolve(null) : attempt(deps.fetch, `https://${sibling}/`),
    runProbe(deps.tlsProbe, bareHostname(url)),
  ]);
  const now = (deps.now ?? Date.now)();
  return [...redirectChecks(http), ...wwwChecks(https, siblingResponse), ...httpsChecks(https), ...tlsChecks(probe, bareHostname(url), now)];
}
