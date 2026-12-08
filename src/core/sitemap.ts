// Parse XML sitemaps and sitemap indexes (sitemaps.org protocol). Pure function: no network.
// The caller fetches with the safe fetcher and decides which child sitemaps to follow.

import { decodeEntities } from "./html.ts";

export interface SitemapEntry {
  readonly loc: string;
  readonly lastmod: string | null;
}

export interface ParsedSitemap {
  readonly kind: "urlset" | "sitemapindex" | "unknown";
  readonly urls: readonly SitemapEntry[];
  readonly sitemaps: readonly SitemapEntry[];
  /** Entries skipped because they were not absolute http(s) URLs. */
  readonly invalid: number;
  /** True when the input held more entries than `maxEntries` and was cut. */
  readonly truncated: boolean;
}

/** The protocol limit for one sitemap file. */
export const SITEMAP_MAX_ENTRIES = 50_000;

const BLOCK = /<((?:[\w-]+:)?)(url|sitemap)\b[^>]*>([\s\S]*?)<\/\1\2\s*>/gi;
const tagText = (block: string, tag: string): string | null => {
  const m = new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}\\s*>`, "i").exec(block);
  if (m === null) return null;
  const raw = (m[1] ?? "").replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1");
  return decodeEntities(raw).trim();
};

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function parseSitemap(xml: string, maxEntries: number = SITEMAP_MAX_ENTRIES): ParsedSitemap {
  const head = xml.slice(0, 4096).toLowerCase();
  const kind: ParsedSitemap["kind"] = /<(?:[\w-]+:)?sitemapindex\b/.test(head) ? "sitemapindex" : /<(?:[\w-]+:)?urlset\b/.test(head) ? "urlset" : "unknown";
  const urls: SitemapEntry[] = [];
  const sitemaps: SitemapEntry[] = [];
  let invalid = 0;
  let truncated = false;

  for (const m of xml.matchAll(BLOCK)) {
    if (urls.length + sitemaps.length >= maxEntries) {
      truncated = true;
      break;
    }
    const tag = (m[2] ?? "").toLowerCase();
    const body = m[3] ?? "";
    const loc = tagText(body, "loc");
    if (loc === null || !isHttpUrl(loc)) {
      invalid += 1;
      continue;
    }
    const entry = { loc, lastmod: tagText(body, "lastmod") };
    if (tag === "sitemap") sitemaps.push(entry);
    else urls.push(entry);
  }
  return { kind, urls, sitemaps, invalid, truncated };
}
