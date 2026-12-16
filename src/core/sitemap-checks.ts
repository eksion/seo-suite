// Sitemap quality checks computed by code: protocol limits, URL and lastmod validity, and how the sitemap
// agrees with what the crawl actually found (status, redirects, noindex, canonical, coverage). Pure: no network.

import { check, type CheckResult, type CheckSeverity, type CheckStatus } from "./check-result.ts";
import { normalizeUrl } from "./crawl.ts";
import type { FetchStatus } from "./fetch.ts";
import type { SitemapEntry } from "./sitemap.ts";

export interface SitemapFileInput {
  readonly url: string;
  /** Uncompressed size in bytes. */
  readonly bytes: number;
  readonly urls: readonly SitemapEntry[];
  readonly kind: "urlset" | "sitemapindex" | "unknown";
  readonly invalid: number;
  readonly truncated: boolean;
}

export interface CrawledPageInput {
  readonly url: string;
  readonly status: FetchStatus;
  readonly httpStatus: number | null;
  readonly redirectedTo: string | null;
  readonly canonical: string | null;
  readonly noindex: boolean;
}

export interface SitemapChecksInput {
  readonly sitemapFiles: readonly SitemapFileInput[];
  readonly crawledPages: readonly CrawledPageInput[];
  readonly origin: string;
  /** False when the crawl stopped at its page limit. Default true. A partial crawl never proves "not in the sitemap". */
  readonly crawlComplete?: boolean;
}

export const SITEMAP_CHECK_IDS = [
  "sitemap-over-50k-urls",
  "sitemap-over-50mib",
  "sitemap-invalid-loc",
  "sitemap-duplicate-urls",
  "sitemap-cross-host",
  "sitemap-lastmod-invalid",
  "sitemap-lastmod-all-identical",
  "sitemap-lastmod-missing",
  "sitemap-url-not-200",
  "sitemap-url-redirects",
  "sitemap-url-noindex",
  "sitemap-url-non-canonical",
  "sitemap-url-http-on-https-site",
  "sitemap-coverage",
] as const;

const MAX_URLS = 50_000;
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_LOC_LENGTH = 2048;
const IDENTICAL_SHARE = 0.95;
const IDENTICAL_MIN_URLS = 20;

// W3C Datetime: YYYY, YYYY-MM, YYYY-MM-DD, or a date with time and a required zone (Z or ±hh:mm).
const W3C_DATE = /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/;
const W3C_DATETIME = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export const isW3cDatetime = (s: string): boolean => W3C_DATE.test(s) || (W3C_DATETIME.test(s) && !Number.isNaN(Date.parse(s)));

const siteKey = (host: string): string => host.toLowerCase().replace(/^www\./, "");
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function result(id: string, status: CheckStatus, severity: CheckSeverity, summary: string, urls: readonly string[], count: number, detail?: Record<string, string | number | boolean | null>): CheckResult {
  return check({ id, status, severity, summary, urls, count, ...(detail === undefined ? {} : { detail }) });
}

const allEntries = (files: readonly SitemapFileInput[]): { file: string; entry: SitemapEntry }[] =>
  files.filter((f) => f.kind !== "sitemapindex").flatMap((f) => f.urls.map((entry) => ({ file: f.url, entry })));

const isAbsoluteHttp = (s: string): boolean => /^https?:\/\/[^\s/]+/i.test(s) && URL.canParse(s);

function sizeChecks(files: readonly SitemapFileInput[]): CheckResult[] {
  const out: CheckResult[] = [];
  const many = files.filter((f) => f.urls.length >= MAX_URLS && (f.truncated || f.urls.length > MAX_URLS));
  const big = files.filter((f) => f.bytes > MAX_BYTES);
  if (many.length > 0) out.push(result("sitemap-over-50k-urls", "proven", "medium", `${plural(many.length, "sitemap file lists", "sitemap files list")} more than 50,000 URLs, the protocol limit.`, many.map((f) => f.url), many.length));
  if (big.length > 0) out.push(result("sitemap-over-50mib", "proven", "medium", `${plural(big.length, "sitemap file is", "sitemap files are")} larger than 50 MiB uncompressed, the protocol limit.`, big.map((f) => f.url), big.length));
  return out;
}

function invalidLocCheck(files: readonly SitemapFileInput[]): CheckResult | null {
  const bad = allEntries(files).filter(({ entry }) => entry.loc.length >= MAX_LOC_LENGTH || !isAbsoluteHttp(entry.loc));
  const dropped = files.reduce((n, f) => n + f.invalid, 0);
  const total = bad.length + dropped;
  if (total === 0) return null;
  return result("sitemap-invalid-loc", "proven", "medium", `${plural(total, "sitemap entry has", "sitemap entries have")} a <loc> that is missing, not an absolute http(s) URL, or 2048 characters or longer.`, [...new Set([...bad.map((b) => b.file), ...files.filter((f) => f.invalid > 0).map((f) => f.url)])], total, { unparseable: dropped, tooLongOrRelative: bad.length });
}

function duplicateCheck(files: readonly SitemapFileInput[]): CheckResult | null {
  const seen = new Map<string, number>();
  for (const { entry } of allEntries(files)) {
    const k = normalizeUrl(entry.loc) ?? entry.loc;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  const dupes = [...seen].filter(([, n]) => n > 1);
  if (dupes.length === 0) return null;
  const extra = dupes.reduce((n, [, c]) => n + c - 1, 0);
  return result("sitemap-duplicate-urls", "proven", "low", `${plural(dupes.length, "URL appears", "URLs appear")} more than once in the sitemap files (${extra} extra entries).`, dupes.map(([u]) => u), dupes.length, { extraEntries: extra });
}

function crossHostCheck(files: readonly SitemapFileInput[], origin: string): CheckResult | null {
  const site = siteKey(new URL(origin).host);
  const other = allEntries(files).filter(({ entry }) => URL.canParse(entry.loc) && siteKey(new URL(entry.loc).host) !== site);
  if (other.length === 0) return null;
  const hosts = [...new Set(other.map(({ entry }) => new URL(entry.loc).host.toLowerCase()))].slice(0, 5);
  return result("sitemap-cross-host", "proven", "medium", `${plural(other.length, "sitemap URL points", "sitemap URLs point")} to a different host than the audited site.`, other.map((o) => o.entry.loc), other.length, { hosts: hosts.join(" ") });
}

function lastmodChecks(files: readonly SitemapFileInput[]): CheckResult[] {
  const entries = allEntries(files).map((e) => e.entry);
  if (entries.length === 0) return [];
  const out: CheckResult[] = [];
  const present = entries.filter((e) => e.lastmod !== null);
  const invalid = present.filter((e) => !isW3cDatetime(e.lastmod as string));
  if (invalid.length > 0) out.push(result("sitemap-lastmod-invalid", "proven", "low", `${plural(invalid.length, "lastmod value is", "lastmod values are")} not a W3C datetime (YYYY-MM-DD or a full date and time with a zone).`, invalid.map((e) => e.loc), invalid.length));
  const missing = entries.length - present.length;
  if (missing > 0) out.push(result("sitemap-lastmod-missing", "proven", "info", `${plural(missing, "sitemap entry has", "sitemap entries have")} no lastmod.`, entries.filter((e) => e.lastmod === null).map((e) => e.loc), missing, { total: entries.length }));
  const counts = new Map<string, number>();
  for (const e of present) counts.set(e.lastmod as string, (counts.get(e.lastmod as string) ?? 0) + 1);
  const [top, topCount] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  if (entries.length >= IDENTICAL_MIN_URLS && topCount / entries.length >= IDENTICAL_SHARE) {
    out.push(result("sitemap-lastmod-all-identical", "needs_check", "low", `${topCount} of ${entries.length} sitemap entries share the same lastmod (${top}), so crawlers cannot tell which pages changed.`, [], topCount, { total: entries.length, value: top }));
  }
  return out;
}

/** Pages from the sitemap that the crawl fetched, keyed by normalised sitemap URL. */
function crawledInSitemap(input: SitemapChecksInput): { page: CrawledPageInput; loc: string }[] {
  const byUrl = new Map(input.crawledPages.map((p) => [normalizeUrl(p.url) ?? p.url, p] as const));
  const locs = new Set(allEntries(input.sitemapFiles).map(({ entry }) => normalizeUrl(entry.loc) ?? entry.loc));
  return [...locs].flatMap((loc) => {
    const page = byUrl.get(loc);
    return page === undefined ? [] : [{ page, loc }];
  });
}

const pageCheck = (rows: { page: CrawledPageInput; loc: string }[], id: string, status: CheckStatus, severity: CheckSeverity, wording: readonly [one: string, many: string], pick: (p: CrawledPageInput) => boolean): CheckResult | null => {
  const hit = rows.filter((r) => pick(r.page));
  if (hit.length === 0) return null;
  return result(id, status, severity, `${plural(hit.length, "sitemap URL", "sitemap URLs")} ${hit.length === 1 ? wording[0] : wording[1]}.`, hit.map((h) => h.loc), hit.length, { examined: rows.length });
};

function crawlChecks(input: SitemapChecksInput): CheckResult[] {
  const rows = crawledInSitemap(input);
  if (rows.length === 0) return [];
  const httpsSite = new URL(input.origin).protocol === "https:";
  return [
    pageCheck(rows, "sitemap-url-not-200", "proven", "high", ["does not answer with HTTP 200", "do not answer with HTTP 200"], (p) => p.redirectedTo === null && p.httpStatus !== null && p.httpStatus !== 200),
    pageCheck(rows, "sitemap-url-redirects", "proven", "low", ["redirects to another URL (a sitemap should list final URLs)", "redirect to another URL (a sitemap should list final URLs)"], (p) => p.redirectedTo !== null),
    pageCheck(rows, "sitemap-url-noindex", "proven", "high", ["carries a noindex directive although the sitemap lists it (contradiction)", "carry a noindex directive although the sitemap lists them (contradiction)"], (p) => p.noindex),
    pageCheck(rows, "sitemap-url-non-canonical", "needs_check", "medium", ["declares a canonical URL that points elsewhere", "declare a canonical URL that points elsewhere"], (p) => p.canonical !== null && !sameUrl(p.canonical, p.redirectedTo ?? p.url)),
    httpsSite ? pageCheck(rows, "sitemap-url-http-on-https-site", "proven", "medium", ["uses http:// although the site is served over https", "use http:// although the site is served over https"], (p) => p.url.startsWith("http://")) : null,
  ].filter((r): r is CheckResult => r !== null);
}

const sameUrl = (a: string, b: string): boolean => (normalizeUrl(a) ?? a) === (normalizeUrl(b) ?? b);

function coverageCheck(input: SitemapChecksInput): CheckResult | null {
  const listed = new Set(allEntries(input.sitemapFiles).map(({ entry }) => normalizeUrl(entry.loc) ?? entry.loc));
  if (listed.size === 0) return null;
  const truncated = input.sitemapFiles.some((f) => f.truncated);
  const missing = input.crawledPages
    .filter((p) => p.status === "ok" && p.httpStatus === 200 && !p.noindex && p.redirectedTo === null && (p.canonical === null || sameUrl(p.canonical, p.url)))
    .map((p) => normalizeUrl(p.url) ?? p.url)
    .filter((u) => !listed.has(u));
  if (missing.length === 0) return null;
  const partial = input.crawlComplete === false || truncated;
  const why = [input.crawlComplete === false ? "The crawl stopped at its page limit" : "", truncated ? "a sitemap file was cut off" : ""].filter(Boolean).join(" and ");
  const note = partial ? ` ${why[0]?.toUpperCase() ?? ""}${why.slice(1)}, so this is only about the pages that were examined.` : "";
  return result("sitemap-coverage", "needs_check", partial ? "info" : "low", `${plural(missing.length, "crawled indexable page was", "crawled indexable pages were")} not found in the sitemap entries that were read.${note}`, missing, missing.length, { crawlComplete: input.crawlComplete !== false, sitemapTruncated: truncated, sitemapUrls: listed.size });
}

/** Run every sitemap check. Returns findings only; an empty array means the examined data passed. */
export function sitemapChecks(input: SitemapChecksInput): CheckResult[] {
  const files = input.sitemapFiles;
  return [
    ...sizeChecks(files),
    invalidLocCheck(files),
    duplicateCheck(files),
    crossHostCheck(files, input.origin),
    ...lastmodChecks(files),
    ...crawlChecks(input),
    coverageCheck(input),
  ].filter((r): r is CheckResult => r !== null);
}
