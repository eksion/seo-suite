// Site-wide facts computed from one crawl: which pages link to a URL that answers with an error, and totals for images and links.
// Pure and deterministic. Results carry URLs, counts and fixed wording only, never page text.

import { check, type CheckResult } from "./check-result.ts";
import type { CrawledPage } from "./crawl.ts";

export const BROKEN_LINK_SOURCE_LIMIT = 10;

const isRealError = (p: CrawledPage): boolean => p.status === "ok" && (p.httpStatus ?? 0) >= 400;
const examined = (p: CrawledPage): boolean => p.status === "ok" && p.facts !== null && (p.httpStatus ?? 0) < 400;

export interface BrokenLink {
  readonly target: string;
  readonly httpStatus: number;
  /** Pages that link to the target, in crawl order. */
  readonly sources: readonly string[];
  readonly sourceCount: number;
}

/** URLs that answered 4xx/5xx (a firewall block is not an answer from the page) with the pages that link to them. */
export function brokenLinks(pages: readonly CrawledPage[]): BrokenLink[] {
  const broken = new Map<string, number>();
  for (const p of pages) if (isRealError(p)) broken.set(p.url, p.httpStatus as number);
  const sources = new Map<string, string[]>();
  for (const p of pages) {
    if (!examined(p)) continue;
    for (const link of p.outlinks) if (broken.has(link) && link !== p.url) sources.set(link, [...(sources.get(link) ?? []), p.url]);
  }
  return [...broken]
    .map(([target, httpStatus]) => {
      const from = sources.get(target) ?? [];
      return { target, httpStatus, sources: from.slice(0, BROKEN_LINK_SOURCE_LIMIT), sourceCount: from.length };
    })
    .sort((a, b) => b.sourceCount - a.sourceCount || (a.target < b.target ? -1 : 1));
}

/** One check: internal links that lead to an error page, naming the pages that carry them. Proven: the target's own answer shows it. */
export function brokenLinkCheck(pages: readonly CrawledPage[]): CheckResult[] {
  const links = brokenLinks(pages).filter((b) => b.sourceCount > 0);
  if (links.length === 0) return [];
  const sourcePages = new Set(links.flatMap((b) => b.sources));
  return [
    check({
      id: "broken-internal-links",
      status: "proven",
      severity: "medium",
      summary: `${links.length} ${links.length === 1 ? "internal link target answers" : "internal link targets answer"} with an HTTP error; ${sourcePages.size} examined ${sourcePages.size === 1 ? "page links" : "pages link"} to ${links.length === 1 ? "it" : "them"}.`,
      urls: links.map((b) => b.target),
      count: links.length,
      detail: { sourcePagesShown: sourcePages.size, worstTargetSources: links[0]?.sourceCount ?? 0 },
    }),
  ];
}

/** Headings that carry a desktop and a mobile wording in the same HTML. A fact, never a defect: it explains text that looks repeated in raw HTML. */
export function responsiveHeadingCheck(pages: readonly CrawledPage[]): CheckResult[] {
  const hit = pages.filter((p) => examined(p) && (p.facts?.headingsWithResponsiveVariants ?? 0) > 0);
  if (hit.length === 0) return [];
  const total = hit.reduce((a, p) => a + (p.facts?.headingsWithResponsiveVariants ?? 0), 0);
  return [
    check({
      id: "responsive-heading-variants",
      status: "proven",
      severity: "info",
      summary: `${total} ${total === 1 ? "heading holds" : "headings hold"} a separate wording for different screen sizes on ${hit.length} examined ${hit.length === 1 ? "page" : "pages"}; the text is read once, so it is not repeated content.`,
      urls: hit.map((p) => p.url),
      count: hit.length,
      detail: { headings: total },
    }),
  ];
}

export interface SiteWideTotals {
  readonly pagesExamined: number;
  readonly images: { readonly total: number; readonly missingAlt: number; readonly decorative: number; readonly missingDimensions: number };
  readonly links: { readonly withoutText: number; readonly toHttp: number };
  readonly words: { readonly belowThin: number };
}

/** Totals over every examined page, counted by code. They describe the pages crawled, not the whole site if the crawl stopped early. */
export function siteWideTotals(pages: readonly CrawledPage[], thinWords: number): SiteWideTotals {
  const scans = pages.filter(examined).flatMap((p) => (p.deep === null ? [] : [p.deep.scan]));
  const sum = (pick: (s: (typeof scans)[number]) => number): number => scans.reduce((a, s) => a + pick(s), 0);
  return {
    pagesExamined: scans.length,
    images: { total: sum((s) => s.images.total), missingAlt: sum((s) => s.images.missingAlt), decorative: sum((s) => s.images.decorative), missingDimensions: sum((s) => s.images.missingDimensions) },
    links: { withoutText: sum((s) => s.links.withoutText), toHttp: sum((s) => s.links.toHttp) },
    words: { belowThin: scans.filter((s) => s.words < thinWords).length },
  };
}
