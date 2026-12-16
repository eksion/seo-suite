// Run every deterministic check over one crawl and return a single, ordered list of CheckResults.
// The model never computes these numbers: it reads them, judges them, and explains them to the owner.
// Pure orchestration: the crawl, the fetcher and the TLS probe are injected, so tests need no network.

import type { CheckResult, CheckSeverity, CheckStatus } from "./check-result.ts";
import type { CrawlResult } from "./crawl.ts";
import type { Fetch } from "./crawl.ts";
import { agenticChecks } from "./agentic.ts";
import { hreflangChecks, parseSitemapAlternates, type HreflangPage, type SitemapAlternates } from "./hreflang.ts";
import { onPageChecks } from "./onpage.ts";
import { flattenGraph, schemaChecks, type SchemaPage } from "./schema-check.ts";
import { brokenLinkCheck, responsiveHeadingCheck } from "./site-wide.ts";
import { sitemapChecks } from "./sitemap-checks.ts";
import { checkTransport, type TlsProbe, type TransportFetch } from "./transport.ts";

export interface AuditChecksDeps {
  readonly fetch: Fetch;
  readonly tlsProbe: TlsProbe;
  readonly now?: () => number;
}

export interface AuditChecksResult {
  readonly checks: readonly CheckResult[];
  /** Check groups that could not run, with a fixed reason. A group that fails never hides the others. */
  readonly groupsNotRun: readonly { readonly group: string; readonly reason: string }[];
}

const SEVERITY_ORDER: Readonly<Record<CheckSeverity, number>> = { high: 0, medium: 1, low: 2, info: 3 };
const STATUS_ORDER: Readonly<Record<CheckStatus, number>> = { proven: 0, needs_check: 1, not_examined: 2 };

/** Most important first: proven before needs_check before not_examined, then severity, then id (stable, so reports do not shuffle). */
export function orderChecks(checks: readonly CheckResult[]): CheckResult[] {
  return [...checks].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const examined = (p: CrawlResult["pages"][number]) => p.status === "ok" && p.facts !== null && (p.httpStatus ?? 0) < 400;

function pageInputs(r: CrawlResult) {
  const ok = r.pages.filter(examined);
  const isNoindex = (p: (typeof ok)[number]): boolean => Object.values(p.facts?.metaRobots ?? {}).some((d) => d.includes("noindex") || d.includes("none"));
  return {
    onpage: r.pages.map((p) => ({ url: p.url, scan: examined(p) && p.deep !== null ? p.deep.scan : null })),
    hreflang: ok.filter((p) => p.deep !== null).map<HreflangPage>((p) => ({ url: p.url, facts: (p.deep as NonNullable<typeof p.deep>).hreflang, canonical: p.facts?.canonical ?? null, httpStatus: p.httpStatus, noindex: isNoindex(p) })),
    schema: ok.filter((p) => p.deep !== null).map<SchemaPage>((p) => {
      const s = (p.deep as NonNullable<typeof p.deep>).schema;
      return { url: p.url, blocks: flattenGraph(s.blocks), invalidBlocks: s.invalidBlocks, microdata: s.microdata, rdfa: s.rdfa };
    }),
    sitemap: r.pages.map((p) => ({ url: p.url, status: p.status, httpStatus: p.httpStatus, redirectedTo: p.redirectedTo, canonical: p.facts?.canonical ?? null, noindex: p.facts !== null && isNoindex(p as (typeof ok)[number]) })),
  };
}

/** Alternates declared only in the sitemap (valid hreflang): merged across all sitemap files read. */
function sitemapAlternates(r: CrawlResult): SitemapAlternates {
  const merged = new Map<string, { lang: string; href: string }[]>();
  for (const f of r.sitemapFiles) for (const [url, alts] of parseSitemapAlternates(f.xml)) merged.set(url, [...(merged.get(url) ?? []), ...alts]);
  return merged;
}

async function guarded(group: string, notRun: { group: string; reason: string }[], run: () => CheckResult[] | Promise<CheckResult[]>): Promise<CheckResult[]> {
  try {
    return await run();
  } catch {
    notRun.push({ group, reason: "this group of checks failed unexpectedly and was skipped; the other groups are unaffected" });
    return [];
  }
}

/** Adapt the crawl fetcher to what transport checks need. They are the same requests, with the same SSRF and robots rules. */
const asTransportFetch = (fetch: Fetch): TransportFetch => async (url, options) => {
  const r = await fetch(url, { ...options, respectRobots: false, acceptTypes: "any" });
  return { status: r.status, url: r.url, httpStatus: r.httpStatus, headers: r.headers, redirects: r.redirects, redirectStatuses: r.redirectStatuses, setCookies: r.setCookies };
};

export async function runAuditChecks(crawl: CrawlResult, deps: AuditChecksDeps): Promise<AuditChecksResult> {
  const notRun: { group: string; reason: string }[] = [];
  const inputs = pageInputs(crawl);
  const origin = crawl.origin;
  const complete = crawl.stoppedBecause === "complete";
  const [transport, agentic] = await Promise.all([
    guarded("transport", notRun, () => checkTransport(origin, { fetch: asTransportFetch(deps.fetch), tlsProbe: deps.tlsProbe, ...(deps.now ? { now: deps.now } : {}) })),
    guarded("agentic", notRun, () => agenticChecks(origin, { fetch: deps.fetch })),
  ]);
  const local = await Promise.all([
    guarded("on-page", notRun, () => onPageChecks(inputs.onpage)),
    guarded("sitemap", notRun, () =>
      sitemapChecks({
        sitemapFiles: crawl.sitemapFiles.map((f) => ({ url: f.url, bytes: f.bytes, urls: f.urls, kind: f.kind, invalid: f.invalid, truncated: f.truncated })),
        crawledPages: inputs.sitemap,
        origin,
        crawlComplete: complete,
      }),
    ),
    guarded("hreflang", notRun, () => hreflangChecks(inputs.hreflang, sitemapAlternates(crawl))),
    guarded("schema", notRun, () => schemaChecks(inputs.schema)),
    guarded("links", notRun, () => [...brokenLinkCheck(crawl.pages), ...responsiveHeadingCheck(crawl.pages)]),
  ]);
  return { checks: orderChecks([...transport, ...agentic, ...local.flat()]), groupsNotRun: notRun };
}
