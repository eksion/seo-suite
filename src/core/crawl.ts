// Bounded, same-site breadth-first crawl on top of the safe fetcher (P1-P4).
// No JavaScript rendering. Every page skipped or not reached is accounted for in the result.

import type { FetchOptions, FetchResult, FetchStatus } from "./fetch.ts";
import { extractPage, type PageFacts } from "./html.ts";
import { parseSitemap } from "./sitemap.ts";
import { scanPage, type PageScan } from "./onpage.ts";
import { scanHreflang, type HreflangFacts } from "./hreflang.ts";
import { extractJsonLd } from "./schema-check.ts";

export interface CrawlOptions {
  readonly startUrl: string;
  /** Hard cap on pages fetched (default 50, max 500). */
  readonly maxPages?: number;
  /** Maximum link depth from the start page (default 5). */
  readonly maxDepth?: number;
  /** Seed the queue from the site's XML sitemaps (default true). */
  readonly useSitemap?: boolean;
  /** Only crawl URLs whose path starts with this prefix, e.g. "/blog/". */
  readonly pathPrefix?: string | undefined;
}

export type Fetch = (url: string, options?: FetchOptions) => Promise<FetchResult>;

export interface CrawledPage {
  readonly url: string;
  readonly depth: number;
  readonly status: FetchStatus;
  readonly httpStatus: number | null;
  readonly redirectedTo: string | null;
  /** Number of redirects followed to reach the final URL (2 or more is a chain). */
  readonly redirectHops: number;
  /** True when the URL redirected to another site; its content was not examined. */
  readonly leftSite: boolean;
  readonly reason: string | null;
  readonly facts: PageFacts | null;
  /** Internal links found on this page (same site, normalised, deduplicated). */
  readonly outlinks: readonly string[];
  /** Facts for the deeper checks, scanned once while the HTML is in memory. Null when the page was not examined. */
  readonly deep: DeepFacts | null;
}

/** What the per-check modules need from one page. The HTML itself is never kept. */
export interface DeepFacts {
  readonly scan: PageScan;
  readonly hreflang: HreflangFacts;
  readonly schema: { readonly blocks: readonly unknown[]; readonly invalidBlocks: number; readonly microdata: boolean; readonly rdfa: boolean };
}

/** One sitemap file as read: kept so the sitemap checks can examine entries, sizes and dates. */
export interface SitemapFileFacts {
  readonly url: string;
  readonly bytes: number;
  readonly kind: "urlset" | "sitemapindex" | "unknown";
  readonly urls: readonly { readonly loc: string; readonly lastmod: string | null }[];
  readonly invalid: number;
  readonly truncated: boolean;
  /** The raw XML, kept only so hreflang alternates can be read from it. Dropped before anything is saved. */
  readonly xml: string;
}

export interface CrawlResult {
  readonly startUrl: string;
  readonly origin: string;
  readonly pages: readonly CrawledPage[];
  readonly sitemap: {
    readonly found: readonly string[];
    readonly urls: number;
    readonly invalid: number;
    readonly truncated: boolean;
    /** Sitemap URLs that point at another host (for example the site moved domain). Count plus up to 5 hosts. */
    readonly otherHosts: { readonly count: number; readonly hosts: readonly string[] };
  };
  /** URLs known but not fetched, grouped by reason. Counts only, plus a short sample. */
  readonly notFetched: Readonly<Record<string, { readonly count: number; readonly sample: readonly string[] }>>;
  readonly stoppedBecause: "complete" | "max_pages" | "max_depth_only" | "start_failed";
  /** Every sitemap file that was read, for the sitemap and hreflang checks. */
  readonly sitemapFiles: readonly SitemapFileFacts[];
}

const HARD_MAX_PAGES = 500;
const SAMPLE = 10;
const MAX_SITEMAP_FILES = 10;
const MAX_SITEMAP_URLS = 5000;
// Extensions that are never HTML pages; skipping them saves requests (the fetcher would refuse them anyway).
const ASSET_EXT = /\.(?:jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|pdf|zip|gz|rar|7z|tar|mp[34]|m4[av]|mov|avi|webm|wav|ogg|css|js|mjs|json|xml|txt|woff2?|ttf|otf|eot|docx?|xlsx?|pptx?|csv|exe|dmg|apk)$/i;

const siteKey = (host: string): string => host.toLowerCase().replace(/^www\./, "");

/**
 * Normalise a URL for deduplication: drop the fragment, lowercase scheme and host,
 * remove default ports, and sort query parameters. Path case is kept (paths are case-sensitive).
 */
export function normalizeUrl(raw: string, base?: string): string | null {
  let u: URL;
  try {
    u = base === undefined ? new URL(raw) : new URL(raw, base);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.hash = "";
  if ((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443")) u.port = "";
  const params = [...u.searchParams.entries()].sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1));
  u.search = params.length === 0 ? "" : new URLSearchParams(params).toString();
  // WHATWG URL keeps a bare "?" when search is set to "", so strip it explicitly.
  return u.href.endsWith("?") ? u.href.slice(0, -1) : u.href;
}

class Tally {
  private readonly groups = new Map<string, { count: number; sample: string[] }>();
  add(reason: string, url: string): void {
    const g = this.groups.get(reason) ?? { count: 0, sample: [] };
    g.count += 1;
    if (g.sample.length < SAMPLE) g.sample.push(url);
    this.groups.set(reason, g);
  }
  toJSON(): Record<string, { count: number; sample: string[] }> {
    return Object.fromEntries(this.groups);
  }
}

async function readSitemaps(fetch: Fetch, origin: URL, hints: readonly string[]): Promise<{ found: string[]; urls: string[]; invalid: number; truncated: boolean; otherHosts: { count: number; hosts: string[] }; files: SitemapFileFacts[] }> {
  const queue = hints.length > 0 ? [...hints] : [new URL("/sitemap.xml", origin).href];
  const seen = new Set<string>();
  const found: string[] = [];
  const files: SitemapFileFacts[] = [];
  const urls: string[] = [];
  let invalid = 0;
  let truncated = false;
  const other = { count: 0, hosts: [] as string[] };
  const noteOther = (host: string): void => {
    other.count += 1;
    const h = host.toLowerCase();
    if (other.hosts.length < 5 && !other.hosts.includes(h)) other.hosts.push(h);
  };
  while (queue.length > 0 && seen.size < MAX_SITEMAP_FILES) {
    const next = queue.shift() as string;
    if (seen.has(next)) continue;
    seen.add(next);
    let target: URL;
    try {
      target = new URL(next);
    } catch {
      continue;
    }
    if (siteKey(target.host) !== siteKey(origin.host)) {
      noteOther(target.host); // a sitemap file hosted elsewhere is reported, not followed
      continue;
    }
    const r = await fetch(next, { acceptTypes: "any", maxBytes: 10_000_000 });
    if (r.status !== "ok" || r.body === null || (r.httpStatus ?? 0) >= 400) continue;
    const parsed = parseSitemap(r.body);
    if (parsed.kind === "unknown") continue;
    found.push(next);
    files.push({ url: next, bytes: r.bytes, kind: parsed.kind, urls: parsed.urls, invalid: parsed.invalid, truncated: parsed.truncated, xml: r.body });
    invalid += parsed.invalid;
    truncated ||= parsed.truncated;
    for (const s of parsed.sitemaps) queue.push(s.loc);
    for (const u of parsed.urls) {
      let host = "";
      try {
        host = new URL(u.loc).host;
      } catch {
        continue;
      }
      if (siteKey(host) !== siteKey(origin.host)) {
        noteOther(host);
        continue;
      }
      if (urls.length >= MAX_SITEMAP_URLS) {
        truncated = true;
        break;
      }
      urls.push(u.loc);
    }
  }
  if (queue.length > 0) truncated = true;
  return { found, urls, invalid, truncated, otherHosts: other, files };
}

/** Scan one page for the deeper checks while its HTML is in memory. Never throws: a scan failure just leaves the page without deep facts. */
async function scanDeep(html: string, url: string, headers: Readonly<Record<string, string>>): Promise<DeepFacts | null> {
  try {
    const [scan, schema] = await Promise.all([scanPage(html, url, headers), extractJsonLd(html)]);
    return { scan, hreflang: scanHreflang(html, url), schema };
  } catch {
    return null;
  }
}

export async function crawlSite(opts: CrawlOptions, fetch: Fetch): Promise<CrawlResult> {
  const maxPages = Math.min(Math.max(1, opts.maxPages ?? 50), HARD_MAX_PAGES);
  const maxDepth = Math.max(0, opts.maxDepth ?? 5);
  const start = normalizeUrl(opts.startUrl);
  const empty = { found: [], urls: 0, invalid: 0, truncated: false, otherHosts: { count: 0, hosts: [] } };
  if (start === null) {
    return { startUrl: opts.startUrl, origin: "", pages: [], sitemap: empty, notFetched: {}, stoppedBecause: "start_failed", sitemapFiles: [] };
  }
  const startUrl = new URL(start);
  const site = siteKey(startUrl.host);
  const prefix = opts.pathPrefix ?? "/";
  const skipped = new Tally();
  const pages: CrawledPage[] = [];
  const known = new Set<string>([start]);
  const queue: { url: string; depth: number }[] = [{ url: start, depth: 0 }];

  const inScope = (url: string): string | null => {
    const u = new URL(url);
    if (siteKey(u.host) !== site) return "other_site";
    if (u.protocol !== startUrl.protocol && u.host === startUrl.host) return null; // http/https variants of the same host are fine
    if (!u.pathname.startsWith(prefix)) return "outside_path_prefix";
    if (ASSET_EXT.test(u.pathname)) return "not_a_page";
    return null;
  };
  const enqueue = (raw: string, depth: number): void => {
    const n = normalizeUrl(raw);
    if (n === null || known.has(n)) return;
    known.add(n);
    const why = inScope(n);
    if (why !== null) return void skipped.add(why, n);
    if (depth > maxDepth) return void skipped.add("max_depth", n);
    queue.push({ url: n, depth });
  };

  // The start page first, so the result always says whether the site itself was reachable.
  let sitemapInfo = empty as CrawlResult["sitemap"];
  let sitemapFiles: readonly SitemapFileFacts[] = [];
  let stopped: CrawlResult["stoppedBecause"] = "complete";

  while (queue.length > 0) {
    if (pages.length >= maxPages) {
      stopped = "max_pages";
      for (const q of queue.splice(0)) skipped.add("max_pages", q.url);
      break;
    }
    const { url, depth } = queue.shift() as { url: string; depth: number };
    const r = await fetch(url);
    const finalUrl = normalizeUrl(r.url) ?? r.url;
    const redirectedTo = finalUrl !== url ? finalUrl : null;
    // The redirect target has now been fetched under this entry: drop any queued copy and never fetch it again.
    if (redirectedTo !== null) {
      known.add(redirectedTo);
      const i = queue.findIndex((q) => q.url === redirectedTo);
      if (i >= 0) queue.splice(i, 1);
    }
    let facts: PageFacts | null = null;
    let deep: DeepFacts | null = null;
    const outlinks: string[] = [];
    // A redirect that leaves the audited site ends here: the other site's page is not this site's content.
    const leftSite = redirectedTo !== null && siteKey(new URL(redirectedTo).host) !== site;

    if (!leftSite && r.status === "ok" && r.body !== null && (r.httpStatus ?? 0) < 400) {
      facts = await extractPage(r.body, r.url);
      deep = await scanDeep(r.body, r.url, r.headers);
      const seen = new Set<string>();
      for (const link of facts.links) {
        if (link.kind !== "internal" && link.kind !== "external") continue;
        const n = normalizeUrl(link.href);
        if (n === null || seen.has(n)) continue;
        seen.add(n);
        if (link.kind === "internal") outlinks.push(n);
        // External links go through enqueue() too, so they are counted as "other_site" instead of vanishing.
        enqueue(n, depth + 1);
      }
    }
    pages.push({ url, depth, status: r.status, httpStatus: r.httpStatus, redirectedTo, redirectHops: r.redirects.length, leftSite, reason: r.reason, facts, outlinks, deep });

    // After the start page succeeds, seed the queue from the sitemaps listed in robots.txt, or /sitemap.xml.
    if (pages.length === 1) {
      if (r.status !== "ok" || (r.httpStatus ?? 0) >= 400) {
        stopped = "start_failed";
        break;
      }
      if (opts.useSitemap !== false) {
        const robots = await fetch(new URL("/robots.txt", startUrl).href, { respectRobots: false, acceptTypes: "any", maxBytes: 512 * 1024 });
        const hints = robots.status === "ok" && robots.body !== null && (robots.httpStatus ?? 0) < 400
          ? [...robots.body.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)].map((m) => m[1] as string)
          : [];
        const sm = await readSitemaps(fetch, startUrl, hints);
        sitemapInfo = { found: sm.found, urls: sm.urls.length, invalid: sm.invalid, truncated: sm.truncated, otherHosts: sm.otherHosts };
        sitemapFiles = sm.files;
        for (const u of sm.urls) enqueue(u, 1);
      }
    }
  }

  if (stopped === "complete" && skipped.toJSON()["max_depth"] !== undefined && queue.length === 0) stopped = "max_depth_only";
  return { startUrl: start, origin: startUrl.origin, pages, sitemap: sitemapInfo, notFetched: skipped.toJSON(), stoppedBecause: stopped, sitemapFiles };
}
