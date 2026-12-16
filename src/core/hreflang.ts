// Hreflang validation done by code (not by the model): scan <link rel="alternate" hreflang>, read the same
// annotations from a sitemap (<xhtml:link>), and check codes, self-references, return tags and targets.
// Pure functions: no network. Results hold counts, URLs and language codes only, never page text.

import { check, type CheckResult, type CheckSeverity, type CheckStatus } from "./check-result.ts";
import { normalizeUrl } from "./crawl.ts";
import { decodeEntities } from "./html.ts";

export interface HreflangEntry {
  /** The code exactly as written, trimmed. */
  readonly lang: string;
  /** Absolute, normalised URL. */
  readonly href: string;
}

export interface HreflangFacts {
  readonly entries: readonly HreflangEntry[];
  /** hreflang links skipped because the code was empty or the href was not an http(s) URL. */
  readonly unusable: number;
}

export interface HreflangPage {
  readonly url: string;
  readonly facts: HreflangFacts;
  readonly canonical: string | null;
  /** Final HTTP status when the page was fetched (null or absent: not fetched). */
  readonly httpStatus?: number | null;
  readonly noindex?: boolean;
}

export type SitemapAlternates = ReadonlyMap<string, readonly { readonly lang: string; readonly href: string }[]>;

export const HREFLANG_CHECK_IDS = [
  "hreflang-missing-self",
  "hreflang-missing-return-tag",
  "hreflang-invalid-code",
  "hreflang-missing-x-default",
  "hreflang-points-to-non-200",
  "hreflang-points-to-noindex",
  "hreflang-canonical-mismatch",
  "hreflang-duplicate-language",
  "hreflang-in-html-and-sitemap-disagree",
] as const;

// ISO 639-1 language codes (current, non-deprecated).
const LANGUAGES = new Set(
  `aa ab ae af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu`.split(" "),
);
// ISO 15924 scripts that occur in hreflang practice.
const SCRIPTS = new Set("Latn Cyrl Arab Hans Hant Hebr Grek Deva Thai Hang Jpan Kore Beng Taml Armn Geor Ethi Khmr Laoo Mymr Sinh Telu Knda Mlym Gujr Guru Orya Tibt Mong Hani Hira Kana".split(" "));
// ISO 3166-1 alpha-2 region codes.
const REGIONS = new Set(
  `AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.split(" "),
);

export type CodeVerdict =
  | { readonly state: "valid" }
  /** Right letters, wrong case (for example "EN-us"): Google accepts it, the canonical spelling is `suggestion`. */
  | { readonly state: "case"; readonly suggestion: string }
  /** Not a valid hreflang value. `suggestion` is set when a clear fix exists (for example "en_US" → "en-US"). */
  | { readonly state: "invalid"; readonly suggestion: string | null };

const titleCase = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

/** Canonical spelling when `code` has valid language, optional script and optional region parts; else null. */
function canonicalCode(code: string): string | null {
  const parts = code.split("-");
  const lang = (parts.shift() ?? "").toLowerCase();
  if (!LANGUAGES.has(lang)) return null;
  const out = [lang];
  if (parts[0] !== undefined && parts[0].length === 4) {
    const script = titleCase(parts.shift() as string);
    if (!SCRIPTS.has(script)) return null;
    out.push(script);
  }
  if (parts[0] !== undefined && parts[0].length === 2) {
    const region = (parts.shift() as string).toUpperCase();
    if (!REGIONS.has(region)) return null;
    out.push(region);
  }
  return parts.length === 0 ? out.join("-") : null;
}

/** Validate one hreflang value: "x-default", or ISO 639-1 [-ISO 15924 script] [-ISO 3166-1 region]. */
export function validateHreflangCode(raw: string): CodeVerdict {
  const code = raw.trim();
  if (code.toLowerCase() === "x-default") return code === "x-default" ? { state: "valid" } : { state: "case", suggestion: "x-default" };
  const canonical = canonicalCode(code.replace(/_/g, "-"));
  if (canonical === null) return { state: "invalid", suggestion: null };
  if (code.includes("_")) return { state: "invalid", suggestion: canonical };
  return canonical === code ? { state: "valid" } : { state: "case", suggestion: canonical };
}

const resolve = (href: string | null, base: string): string | null => (href === null || href.trim() === "" ? null : normalizeUrl(href.trim(), base));

/** Read <link rel="alternate" hreflang="…" href="…"> from raw HTML. */
export function scanHreflang(html: string, pageUrl: string): HreflangFacts {
  const entries: HreflangEntry[] = [];
  let unusable = 0;
  new HTMLRewriter()
    .on("link", {
      element: (e) => {
        const lang = e.getAttribute("hreflang");
        const rel = (e.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
        if (lang === null || !rel.includes("alternate")) return;
        const href = resolve(e.getAttribute("href"), pageUrl);
        if (lang.trim() === "" || href === null) unusable += 1;
        else entries.push({ lang: lang.trim(), href });
      },
    })
    .transform(html);
  return { entries, unusable };
}

const URL_BLOCK = /<(?:[\w-]+:)?url\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?url\s*>/gi;
const LINK_TAG = /<(?:[\w-]+:)?link\b([^>]*)>/gi;
const ATTR = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const attrsOf = (tag: string): Map<string, string> =>
  new Map([...tag.matchAll(ATTR)].map((m) => [(m[1] ?? "").toLowerCase(), decodeEntities(m[2] ?? m[3] ?? "")] as const));

/** Read <xhtml:link rel="alternate" hreflang href> annotations from sitemap XML, keyed by the page's <loc>. */
export function parseSitemapAlternates(xml: string, maxUrls = 50_000): Map<string, HreflangEntry[]> {
  const out = new Map<string, HreflangEntry[]>();
  let seen = 0;
  for (const block of xml.matchAll(URL_BLOCK)) {
    if (seen++ >= maxUrls) break;
    const body = block[1] ?? "";
    const loc = /<(?:[\w-]+:)?loc\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?loc\s*>/i.exec(body)?.[1];
    const page = loc === undefined ? null : normalizeUrl(decodeEntities(loc).trim());
    if (page === null) continue;
    const entries: HreflangEntry[] = [];
    for (const link of body.matchAll(LINK_TAG)) {
      const a = attrsOf(link[1] ?? "");
      const href = resolve(a.get("href") ?? null, page);
      if ((a.get("rel") ?? "").toLowerCase() !== "alternate" || !(a.get("hreflang") ?? "").trim() || href === null) continue;
      entries.push({ lang: (a.get("hreflang") as string).trim(), href });
    }
    if (entries.length > 0) out.set(page, [...(out.get(page) ?? []), ...entries]);
  }
  return out;
}

// ---- checks ----

interface Node {
  readonly url: string;
  readonly entries: readonly HreflangEntry[];
  readonly canonical: string | null;
  readonly httpStatus: number | null;
  readonly noindex: boolean;
  readonly crawled: boolean;
  /** Entries from the sitemap when the page also has HTML annotations (for the disagreement check). */
  readonly sitemapEntries: readonly HreflangEntry[] | null;
}

const key = (u: string): string => normalizeUrl(u) ?? u;
const langKey = (lang: string): string => lang.toLowerCase().replace(/_/g, "-");

function normaliseAlternates(alts: SitemapAlternates | undefined): Map<string, HreflangEntry[]> {
  const out = new Map<string, HreflangEntry[]>();
  for (const [page, list] of alts ?? []) {
    const entries = list.map((e) => ({ lang: e.lang, href: key(e.href) }));
    out.set(key(page), [...(out.get(key(page)) ?? []), ...entries]);
  }
  return out;
}

function buildNodes(pages: readonly HreflangPage[], alts: SitemapAlternates | undefined): Map<string, Node> {
  const sm = normaliseAlternates(alts);
  const nodes = new Map<string, Node>();
  for (const p of pages) {
    const k = key(p.url);
    const fromSitemap = sm.get(k) ?? null;
    const html = p.facts.entries.map((e) => ({ lang: e.lang, href: key(e.href) }));
    const canonical = p.canonical === null ? null : normalizeUrl(p.canonical, p.url);
    const entries = html.length > 0 ? html : (fromSitemap ?? []);
    nodes.set(k, { url: k, entries, canonical, httpStatus: p.httpStatus ?? null, noindex: p.noindex === true, crawled: true, sitemapEntries: html.length > 0 ? fromSitemap : null });
  }
  for (const [k, entries] of sm) {
    if (!nodes.has(k)) nodes.set(k, { url: k, entries, canonical: null, httpStatus: null, noindex: false, crawled: false, sitemapEntries: null });
  }
  return nodes;
}

function result(id: string, status: CheckStatus, severity: CheckSeverity, summary: string, urls: readonly string[], count: number, detail?: Record<string, string | number | boolean | null>): CheckResult {
  return check({ id, status, severity, summary, urls, count, ...(detail === undefined ? {} : { detail }) });
}

const withEntries = (nodes: Map<string, Node>): Node[] => [...nodes.values()].filter((n) => n.entries.length > 0);
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function missingSelf(nodes: Node[]): CheckResult | null {
  const bad = nodes.filter((n) => !n.entries.some((e) => e.href === n.url));
  if (bad.length === 0) return null;
  return result("hreflang-missing-self", "proven", "medium", `${plural(bad.length, "page has", "pages have")} hreflang annotations but no entry that points to the page itself.`, bad.map((n) => n.url), bad.length);
}

function missingReturn(nodes: Map<string, Node>): CheckResult | null {
  const pairs = new Set<string>();
  const missing: string[] = [];
  for (const a of withEntries(nodes).filter((n) => n.crawled)) {
    for (const e of a.entries) {
      const b = nodes.get(e.href);
      // Only when both pages were examined: a page that was never crawled cannot be said to lack a return link.
      if (b === undefined || !b.crawled || b.url === a.url || (b.httpStatus !== null && b.httpStatus !== 200)) continue;
      if (b.entries.some((x) => x.href === a.url) || pairs.has(`${a.url} ${b.url}`)) continue;
      pairs.add(`${a.url} ${b.url}`);
      missing.push(b.url);
    }
  }
  if (pairs.size === 0) return null;
  return result("hreflang-missing-return-tag", "proven", "medium", `${plural(pairs.size, "hreflang link has", "hreflang links have")} no return link: the target page does not list the page that points to it.`, missing, new Set(missing).size, { pairs: pairs.size });
}

function invalidCodes(nodes: Node[]): CheckResult | null {
  const pages = new Set<string>();
  const codes = new Set<string>();
  let invalid = 0;
  let caseOnly = 0;
  for (const n of nodes) {
    for (const e of n.entries) {
      const v = validateHreflangCode(e.lang);
      if (v.state === "valid") continue;
      pages.add(n.url);
      codes.add(e.lang);
      if (v.state === "invalid") invalid += 1;
      else caseOnly += 1;
    }
  }
  if (pages.size === 0) return null;
  const status: CheckStatus = invalid > 0 ? "proven" : "needs_check";
  const summary = invalid > 0
    ? `${plural(invalid, "hreflang value is", "hreflang values are")} not a valid language[-script][-region] code.`
    : `${plural(caseOnly, "hreflang value uses", "hreflang values use")} non-standard letter case only (language lower case, region upper case).`;
  return result("hreflang-invalid-code", status, invalid > 0 ? "medium" : "low", summary, [...pages], pages.size, { invalid, caseOnly, codes: [...codes].slice(0, 10).join(" ") });
}

function missingXDefault(nodes: Node[]): CheckResult | null {
  const bad = nodes.filter((n) => {
    const langs = new Set(n.entries.map((e) => langKey(e.lang)).filter((l) => l !== "x-default"));
    return langs.size >= 2 && !n.entries.some((e) => langKey(e.lang) === "x-default");
  });
  if (bad.length === 0) return null;
  return result("hreflang-missing-x-default", "needs_check", "low", `${plural(bad.length, "page lists", "pages list")} several languages but no x-default entry.`, bad.map((n) => n.url), bad.length);
}

function badTargets(nodes: Map<string, Node>, id: string, severity: CheckSeverity, wording: string, isBad: (t: Node) => boolean): CheckResult | null {
  const targets = new Set<string>();
  const sources = new Set<string>();
  for (const a of withEntries(nodes)) {
    for (const e of a.entries) {
      const t = nodes.get(e.href);
      if (t === undefined || !t.crawled || !isBad(t)) continue;
      targets.add(t.url);
      sources.add(a.url);
    }
  }
  if (targets.size === 0) return null;
  return result(id, "proven", severity, `${plural(targets.size, "hreflang target", "hreflang targets")} ${wording}.`, [...targets], targets.size, { sourcePages: sources.size });
}

function canonicalMismatch(nodes: Map<string, Node>): CheckResult | null {
  const out = badTargets(nodes, "hreflang-canonical-mismatch", "medium", "declare a canonical URL that differs from the hreflang URL", (t) => t.canonical !== null && key(t.canonical) !== t.url);
  return out;
}

function duplicateLanguage(nodes: Node[]): CheckResult | null {
  const bad = nodes.filter((n) => {
    const byLang = new Map<string, Set<string>>();
    for (const e of n.entries) byLang.set(langKey(e.lang), (byLang.get(langKey(e.lang)) ?? new Set()).add(e.href));
    return [...byLang.values()].some((hrefs) => hrefs.size > 1);
  });
  if (bad.length === 0) return null;
  return result("hreflang-duplicate-language", "proven", "medium", `${plural(bad.length, "page lists", "pages list")} the same language code for two different URLs.`, bad.map((n) => n.url), bad.length);
}

const signature = (entries: readonly HreflangEntry[]): string => [...new Set(entries.map((e) => `${langKey(e.lang)} ${key(e.href)}`))].sort().join("\n");

function htmlSitemapDisagree(nodes: Node[]): CheckResult | null {
  const bad = nodes.filter((n) => n.sitemapEntries !== null && signature(n.entries) !== signature(n.sitemapEntries));
  if (bad.length === 0) return null;
  return result("hreflang-in-html-and-sitemap-disagree", "needs_check", "medium", `${plural(bad.length, "page has", "pages have")} hreflang annotations in both the HTML and the sitemap, and the two sets differ.`, bad.map((n) => n.url), bad.length);
}

/**
 * Validate hreflang across a set of crawled pages. Annotations come from each page's HTML; a page without HTML
 * annotations uses its sitemap `<xhtml:link>` entries instead (that is valid hreflang, not "missing").
 * Returns findings only; no finding means the examined annotations passed that check.
 */
export function hreflangChecks(pages: readonly HreflangPage[], sitemapAlternates?: SitemapAlternates): CheckResult[] {
  const map = buildNodes(pages, sitemapAlternates);
  const nodes = withEntries(map);
  if (nodes.length === 0) return [];
  return [
    missingSelf(nodes),
    missingReturn(map),
    invalidCodes(nodes),
    missingXDefault(nodes),
    badTargets(map, "hreflang-points-to-non-200", "high", "do not answer with HTTP 200", (t) => t.httpStatus !== null && t.httpStatus !== 200),
    badTargets(map, "hreflang-points-to-noindex", "high", "carry a noindex directive", (t) => t.noindex),
    canonicalMismatch(map),
    duplicateLanguage(nodes),
    htmlSitemapDisagree(nodes),
  ].filter((r): r is CheckResult => r !== null);
}
