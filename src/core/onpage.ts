// On-page checks computed by code from raw HTML (no JavaScript rendering).
// scanPage() reads facts from one page; onPageChecks() turns facts from many pages into CheckResults.
// Results hold counts, example URLs and fixed wording only: never text copied from a page.

import { check, type CheckResult, type CheckSeverity, type CheckStatus } from "./check-result.ts";
import { decodeEntities } from "./html.ts";

/** The one thin-content threshold (words of visible text) used everywhere in this suite. */
export const THIN_WORDS = 200;
export const TITLE_MAX_CHARS = 60;
export const TITLE_MIN_CHARS = 20;
export const DESCRIPTION_MAX_CHARS = 160;
export const URL_MAX_CHARS = 100;
/** Googlebot reads only the first 2 MB of an HTML file. */
export const HTML_MAX_BYTES = 2 * 1024 * 1024;
export const DOM_MAX_DEPTH = 32;
export const DOM_MAX_CHILDREN = 60;
/**
 * Nesting is tracked exactly up to this depth, then stopped: HTMLRewriter end-tag handlers cost time quadratic in depth,
 * and a page this deep is already reported by deep-dom. maxDomDepth is therefore "at least" beyond this cap.
 */
export const DOM_DEPTH_TRACKING_CAP = 256;
export const ONPAGE_NOT_EXAMINED_ID = "onpage-not-examined";

export type ResponseHeaders = Record<string, string | string[] | undefined>;
type El = HTMLRewriterTypes.Element;

export interface UrlFacts {
  readonly tooLong: boolean;
  readonly hasParameters: boolean;
  readonly uppercase: boolean;
  readonly underscores: boolean;
  readonly nonAscii: boolean;
  readonly doubleSlash: boolean;
}

/** Raw facts about one page. Every field is a boolean, a number or a short token; no page text. */
export interface PageScan {
  readonly bytes: number;
  readonly https: boolean;
  readonly doctype: boolean;
  readonly hasLang: boolean;
  readonly hasViewport: boolean;
  readonly titleCount: number;
  /** Characters in the first title, 0 when there is none. */
  readonly titleLength: number;
  /** Characters in the first meta description, null when there is none. */
  readonly descriptionLength: number | null;
  /** Meta names that appear twice (description, robots, viewport, og:*). Repeatable og:image/video/audio are ignored. */
  readonly duplicateMetaTags: number;
  readonly canonicalCount: number;
  readonly canonicalInHeader: boolean;
  readonly canonical: string | null;
  readonly ogUrl: string | null;
  readonly ogTagCount: number;
  readonly hasOgImage: boolean;
  readonly hasTwitterCard: boolean;
  readonly xRobotsNoindex: boolean;
  readonly metaRefreshRedirect: boolean;
  readonly metaCharset: string | null;
  readonly headerCharset: string | null;
  readonly frames: number;
  readonly deprecatedTags: readonly string[];
  readonly placeholderText: boolean;
  readonly words: number;
  readonly images: {
    readonly total: number;
    readonly missingAlt: number;
    /** alt="" or role=presentation/none or aria-hidden: a deliberate choice, never a defect. */
    readonly decorative: number;
    readonly missingDimensions: number;
    readonly firstLazyLoaded: boolean;
  };
  readonly links: { readonly withoutText: number; readonly genericAnchor: number; readonly toHttp: number };
  readonly mixedContent: number;
  readonly url: UrlFacts;
  readonly maxDomDepth: number;
  readonly maxDomChildren: number;
  readonly headingSkips: number;
}

/** True when the page has fewer than THIN_WORDS words of visible text. */
export const isThinContent = (scan: PageScan): boolean => scan.words < THIN_WORDS;

// ---------------------------------------------------------------- helpers

const collapse = (s: string): string => decodeEntities(s).replace(/\s+/g, " ").trim();
const charCount = (s: string): number => [...s].length;
const attr = (e: El, name: string): string => (e.getAttribute(name) ?? "").trim();
const isHttpUrl = (v: string | null): boolean => v !== null && /^\s*http:\/\//i.test(v);
const normCharset = (v: string): string => {
  const n = v.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  return n === "latin1" || n === "l1" ? "iso88591" : n;
};

const TRACKING_PARAM = /^(?:utm_.*|gclid|fbclid|msclkid|dclid|mc_cid|mc_eid|_ga)$/i;

export function urlFacts(raw: string): UrlFacts {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { tooLong: false, hasParameters: false, uppercase: false, underscores: false, nonAscii: false, doubleSlash: false };
  }
  const path = u.pathname;
  return {
    tooLong: raw.length > URL_MAX_CHARS,
    hasParameters: [...u.searchParams.keys()].some((k) => !TRACKING_PARAM.test(k)),
    uppercase: /[A-Z]/.test(path.replace(/%[0-9a-f]{2}/gi, "")),
    underscores: path.includes("_"),
    nonAscii: /[^\x00-\x7f]/.test(raw) || /%[89a-f][0-9a-f]/i.test(path) || u.hostname.includes("xn--"),
    doubleSlash: path.includes("//"),
  };
}

function headerValues(headers: ResponseHeaders, name: string): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name || value === undefined) continue;
    out.push(...(Array.isArray(value) ? value : [value]));
  }
  return out;
}

const KNOWN_ROBOTS_DIRECTIVE =
  /^(?:all|none|noindex|nofollow|noarchive|nosnippet|notranslate|noimageindex|indexifembedded|unavailable_after|max-snippet|max-image-preview|max-video-preview)$/;

/** True when an X-Robots-Tag header says noindex/none for all agents or for Googlebot. */
export function xRobotsBlocksIndexing(values: readonly string[]): boolean {
  for (const value of values) {
    let agent = "";
    for (const token of value.split(",")) {
      let directive = token;
      const m = /^\s*([a-z][a-z0-9_-]*)\s*:\s*(.*)$/i.exec(token);
      if (m !== null && !KNOWN_ROBOTS_DIRECTIVE.test((m[1] ?? "").toLowerCase())) {
        agent = (m[1] ?? "").toLowerCase();
        directive = m[2] ?? "";
      }
      if ((agent === "" || agent === "googlebot") && /^\s*(?:noindex|none)\s*$/i.test(directive)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- scanner state

interface AnchorRec {
  text: string;
  labelled: boolean;
  readonly chrome: boolean;
}

interface Node {
  readonly tag: string;
  readonly skip: boolean;
  readonly inSvg: boolean;
  readonly chrome: boolean;
  readonly main: boolean;
  readonly anchor: AnchorRec | null;
  readonly own: AnchorRec | null;
  children: number;
}

interface Draft {
  readonly base: URL | null;
  readonly https: boolean;
  readonly stack: Node[];
  doctype: boolean;
  hasLang: boolean;
  hasViewport: boolean;
  titles: string[];
  descriptions: string[];
  metaCounts: Map<string, number>;
  canonicalCount: number;
  canonical: string | null;
  ogUrl: string | null;
  ogTagCount: number;
  hasOgImage: boolean;
  hasTwitterCard: boolean;
  refresh: boolean;
  metaCharset: string | null;
  frames: number;
  deprecated: Set<string>;
  text: string[];
  imgTotal: number;
  imgMissingAlt: number;
  imgDecorative: number;
  imgMissingDims: number;
  firstImg: boolean | null;
  firstMainImg: boolean | null;
  linkNoText: number;
  linkGeneric: number;
  linkHttp: number;
  mixed: number;
  headingSkips: number;
  lastHeading: number;
  maxDepth: number;
  maxChildren: number;
}

const SKIP_TEXT = new Set(["script", "style", "noscript", "template", "svg", "title", "head"]);
const CHROME_TAGS = new Set(["nav", "footer", "header", "aside"]);
const CHROME_ROLES = new Set(["navigation", "contentinfo", "banner", "complementary"]);
const DEPRECATED_TAGS = new Set([
  "acronym", "applet", "basefont", "big", "blink", "center", "dir", "font", "isindex", "marquee", "nobr", "noframes", "spacer", "strike", "tt",
]);
const REPEATABLE_META = /^og:(?:image|video|audio|locale:alternate)/;
const MIXED_SRC_TAGS = new Set(["img", "script", "iframe", "source", "video", "audio", "embed", "track"]);
const GENERIC_ANCHORS = new Set([
  "click here", "read more", "learn more", "here", "more", "link", "this page", "details", "view", "website", "continue", "go",
  "selengkapnya", "baca selengkapnya", "lihat selengkapnya", "baca lebih lanjut", "klik di sini", "klik disini", "klik di sini untuk selengkapnya",
]);
const PLACEHOLDER_RE = /\blorem ipsum\b|\bdolor sit amet\b|\bconsectetur adipiscing\b/i;

function newDraft(url: string): Draft {
  let base: URL | null = null;
  try {
    base = new URL(url);
  } catch {
    base = null;
  }
  const root: Node = { tag: "#root", skip: false, inSvg: false, chrome: false, main: false, anchor: null, own: null, children: 0 };
  return {
    base, https: base?.protocol === "https:", stack: [root], doctype: false, hasLang: false, hasViewport: false,
    titles: [], descriptions: [], metaCounts: new Map(), canonicalCount: 0, canonical: null, ogUrl: null, ogTagCount: 0,
    hasOgImage: false, hasTwitterCard: false, refresh: false, metaCharset: null, frames: 0, deprecated: new Set(), text: [],
    imgTotal: 0, imgMissingAlt: 0, imgDecorative: 0, imgMissingDims: 0, firstImg: null, firstMainImg: null,
    linkNoText: 0, linkGeneric: 0, linkHttp: 0, mixed: 0, headingSkips: 0, lastHeading: 0, maxDepth: 0, maxChildren: 0,
  };
}

const top = (s: Draft): Node => s.stack[s.stack.length - 1] as Node;

function resolveUrl(s: Draft, raw: string): string | null {
  if (s.base === null || raw.trim() === "") return null;
  try {
    return new URL(decodeEntities(raw).trim(), s.base).href;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- DOM stack (implied end tags handled without recursion)

const BLOCKS_CLOSING_P = new Set([
  "address", "article", "aside", "blockquote", "div", "dl", "fieldset", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6",
  "header", "hr", "main", "nav", "ol", "p", "pre", "section", "table", "ul",
]);
const CELLS = new Set(["td", "th"]);
const SECTIONS = new Set(["thead", "tbody", "tfoot", "tr", "td", "th"]);
const CLOSES: Readonly<Record<string, ReadonlySet<string>>> = {
  li: new Set(["li"]), dt: new Set(["dt", "dd"]), dd: new Set(["dt", "dd"]), option: new Set(["option"]),
  tr: new Set(["tr", "td", "th"]), td: CELLS, th: CELLS, thead: SECTIONS, tbody: SECTIONS, tfoot: SECTIONS, body: new Set(["head"]),
};

const HEAD_CONTENT = new Set(["title", "meta", "link", "script", "style", "base", "noscript", "template"]);

const closesTop = (tag: string, openTag: string): boolean =>
  (openTag === "p" && BLOCKS_CLOSING_P.has(tag)) ||
  (openTag === "head" && !HEAD_CONTENT.has(tag)) ||
  (CLOSES[tag]?.has(openTag) ?? false);

function finalizeAnchor(s: Draft, a: AnchorRec): void {
  const text = collapse(a.text);
  if (text === "") {
    if (!a.labelled) s.linkNoText += 1;
    return;
  }
  if (a.chrome || text.length > 200) return;
  const normalised = text.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (GENERIC_ANCHORS.has(normalised)) s.linkGeneric += 1;
}

/** Pop nodes until only `keep` remain (keep >= 1: the root stays). */
function popTo(s: Draft, keep: number): void {
  while (s.stack.length > keep) {
    const node = s.stack.pop() as Node;
    if (node.own !== null) finalizeAnchor(s, node.own);
  }
}

function closeNode(s: Draft, node: Node): void {
  const idx = s.stack.lastIndexOf(node);
  if (idx > 0) popTo(s, idx);
}

const isShadowRoot = (e: El): boolean => e.hasAttribute("shadowrootmode") || e.hasAttribute("shadowroot");

function pushNode(s: Draft, tag: string, e: El, parent: Node): void {
  if (s.stack.length > DOM_DEPTH_TRACKING_CAP) {
    s.maxDepth = Math.max(s.maxDepth, s.stack.length);
    return;
  }
  const role = attr(e, "role").toLowerCase();
  const chrome = parent.chrome || CHROME_TAGS.has(tag) || CHROME_ROLES.has(role);
  const own: AnchorRec | null =
    tag === "a" && e.hasAttribute("href")
      ? { text: "", labelled: attr(e, "aria-label") !== "" || attr(e, "aria-labelledby") !== "", chrome }
      : null;
  const node: Node = {
    tag, chrome, own, children: 0,
    // A plain <template> is inert, but a declarative shadow root (<template shadowrootmode>) IS rendered content.
    skip: parent.skip || (SKIP_TEXT.has(tag) && !(tag === "template" && isShadowRoot(e))),
    inSvg: parent.inSvg || tag === "svg",
    main: parent.main || tag === "main",
    anchor: own ?? parent.anchor,
  };
  s.stack.push(node);
  if (s.stack.length - 1 > s.maxDepth) s.maxDepth = s.stack.length - 1;
  e.onEndTag(() => closeNode(s, node));
}

// ---------------------------------------------------------------- element handlers

function onMeta(s: Draft, e: El): void {
  const content = e.getAttribute("content") ?? "";
  const keys = [attr(e, "name"), attr(e, "property")].map((k) => k.toLowerCase()).filter((k) => k !== "");
  for (const key of keys) onMetaKey(s, key, content);
  const charset = attr(e, "charset");
  if (charset !== "") s.metaCharset ??= charset.toLowerCase();
  const httpEquiv = attr(e, "http-equiv").toLowerCase();
  if (httpEquiv === "refresh" && /url\s*=/i.test(content)) s.refresh = true;
  const m = httpEquiv === "content-type" ? /charset\s*=\s*["']?([^\s;"']+)/i.exec(content) : null;
  if (m !== null) s.metaCharset ??= (m[1] ?? "").toLowerCase();
}

function onMetaKey(s: Draft, key: string, content: string): void {
  if (key === "description") s.descriptions.push(content);
  if (key === "viewport") s.hasViewport = true;
  if (key === "twitter:card") s.hasTwitterCard = true;
  if (key.startsWith("og:")) s.ogTagCount += 1;
  if (key === "og:image" && content.trim() !== "") s.hasOgImage = true;
  if (key === "og:url") s.ogUrl ??= resolveUrl(s, content);
  const tracked = key === "description" || key === "robots" || key === "viewport" || (key.startsWith("og:") && !REPEATABLE_META.test(key));
  if (tracked) s.metaCounts.set(key, (s.metaCounts.get(key) ?? 0) + 1);
}

function onLink(s: Draft, e: El): void {
  const rel = attr(e, "rel").toLowerCase().split(/\s+/);
  const href = e.getAttribute("href");
  if (rel.includes("canonical") && href !== null && href.trim() !== "") {
    s.canonicalCount += 1;
    s.canonical ??= resolveUrl(s, href);
  }
}

function onImg(s: Draft, e: El, parent: Node): void {
  s.imgTotal += 1;
  const alt = e.getAttribute("alt");
  const role = attr(e, "role").toLowerCase();
  const decorative = role === "presentation" || role === "none" || attr(e, "aria-hidden") === "true" || (alt !== null && alt.trim() === "");
  if (decorative) s.imgDecorative += 1;
  else if (alt === null) s.imgMissingAlt += 1;
  if (alt !== null && alt.trim() !== "" && parent.anchor !== null) parent.anchor.labelled = true;
  if (lacksDimensions(e)) s.imgMissingDims += 1;
  const lazy = attr(e, "loading").toLowerCase() === "lazy";
  s.firstImg ??= lazy;
  if (parent.main) s.firstMainImg ??= lazy;
}

/** Neither width nor height, no aspect-ratio, and no inline width+height: the browser cannot reserve space. */
function lacksDimensions(e: El): boolean {
  if (e.hasAttribute("width") || e.hasAttribute("height")) return false;
  const style = e.getAttribute("style") ?? "";
  if (/aspect-ratio\s*:/i.test(style)) return false;
  return !(/(?:^|;)\s*width\s*:/i.test(style) && /(?:^|;)\s*height\s*:/i.test(style));
}

function onHeading(s: Draft, tag: string, parent: Node): void {
  if (!parent.main) return;
  const level = Number(tag.slice(1));
  if (s.lastHeading > 0 && level > s.lastHeading + 1) s.headingSkips += 1;
  s.lastHeading = level;
}

function checkMixed(s: Draft, tag: string, e: El): void {
  if (!s.https) return;
  const src = MIXED_SRC_TAGS.has(tag) && (isHttpUrl(e.getAttribute("src")) || (tag === "video" && isHttpUrl(e.getAttribute("poster"))));
  const link = tag === "link" && /\b(?:stylesheet|preload)\b/i.test(attr(e, "rel")) && isHttpUrl(e.getAttribute("href"));
  if (src || link) s.mixed += 1;
}

function noteTag(s: Draft, tag: string, e: El, parent: Node): void {
  switch (tag) {
    case "html":
      s.hasLang ||= attr(e, "lang") !== "" || attr(e, "xml:lang") !== "";
      return;
    case "title":
      if (!parent.inSvg) s.titles.push("");
      return;
    case "meta":
      return onMeta(s, e);
    case "link":
      return onLink(s, e);
    case "img":
      return onImg(s, e, parent);
    case "a":
      if (s.https && isHttpUrl(e.getAttribute("href"))) s.linkHttp += 1;
      return;
    case "frame":
    case "frameset":
      s.frames += 1;
      return;
    default:
      if (/^h[1-6]$/.test(tag)) onHeading(s, tag, parent);
      if (DEPRECATED_TAGS.has(tag)) s.deprecated.add(tag);
  }
}

function onElement(s: Draft, e: El): void {
  const tag = e.tagName.toLowerCase();
  while (s.stack.length > 1 && closesTop(tag, top(s).tag)) popTo(s, s.stack.length - 1);
  const parent = top(s);
  if (s.stack.length > 1) {
    parent.children += 1;
    if (parent.children > s.maxChildren) s.maxChildren = parent.children;
  }
  noteTag(s, tag, e, parent);
  checkMixed(s, tag, e);
  if (e.canHaveContent) pushNode(s, tag, e, parent);
}

function onText(s: Draft, t: HTMLRewriterTypes.Text): void {
  const n = top(s);
  if (n.tag === "title") {
    if (!n.inSvg) s.titles[Math.max(0, s.titles.length - 1)] = (s.titles[s.titles.length - 1] ?? "") + t.text;
    else if (n.anchor !== null && t.text.trim() !== "") n.anchor.labelled = true;
    return;
  }
  if (n.skip) return;
  s.text.push(t.text);
  if (t.lastInTextNode) s.text.push(" ");
  if (n.anchor !== null) n.anchor.text += t.text;
}

// ---------------------------------------------------------------- scanPage

let segmenter: Intl.Segmenter | undefined;
function countWords(text: string): number {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "word" });
  let n = 0;
  for (const seg of segmenter.segment(text)) if (seg.isWordLike === true) n += 1;
  return n;
}

function headerCharsetOf(headers: ResponseHeaders): string | null {
  for (const v of headerValues(headers, "content-type")) {
    const m = /charset\s*=\s*["']?([^\s;"']+)/i.exec(v);
    if (m !== null) return (m[1] ?? "").toLowerCase();
  }
  return null;
}

function finalize(s: Draft, html: string, url: string, headers: ResponseHeaders): PageScan {
  const text = collapse(s.text.join(""));
  const firstDescription = s.descriptions[0];
  const lazy = s.firstMainImg ?? s.firstImg ?? false;
  return {
    bytes: Buffer.byteLength(html),
    https: s.https,
    doctype: s.doctype,
    hasLang: s.hasLang,
    hasViewport: s.hasViewport,
    titleCount: s.titles.length,
    titleLength: s.titles[0] === undefined ? 0 : charCount(collapse(s.titles[0])),
    descriptionLength: firstDescription === undefined ? null : charCount(collapse(firstDescription)),
    duplicateMetaTags: [...s.metaCounts.values()].filter((n) => n > 1).length,
    canonicalCount: s.canonicalCount,
    canonicalInHeader: headerValues(headers, "link").some((v) => /rel\s*=\s*"?canonical\b/i.test(v)),
    canonical: s.canonical,
    ogUrl: s.ogUrl,
    ogTagCount: s.ogTagCount,
    hasOgImage: s.hasOgImage,
    hasTwitterCard: s.hasTwitterCard,
    xRobotsNoindex: xRobotsBlocksIndexing(headerValues(headers, "x-robots-tag")),
    metaRefreshRedirect: s.refresh,
    metaCharset: s.metaCharset,
    headerCharset: headerCharsetOf(headers),
    frames: s.frames,
    deprecatedTags: [...s.deprecated].sort(),
    placeholderText: PLACEHOLDER_RE.test(text),
    words: countWords(text),
    images: {
      total: s.imgTotal, missingAlt: s.imgMissingAlt, decorative: s.imgDecorative,
      missingDimensions: s.imgMissingDims, firstLazyLoaded: lazy,
    },
    links: { withoutText: s.linkNoText, genericAnchor: s.linkGeneric, toHttp: s.linkHttp },
    mixedContent: s.mixed,
    url: urlFacts(url),
    maxDomDepth: s.maxDepth,
    maxDomChildren: s.maxChildren,
    headingSkips: s.headingSkips,
  };
}

/** Read the on-page facts of one HTML document. Never throws on odd markup. */
export async function scanPage(html: string, url: string, headers: ResponseHeaders): Promise<PageScan> {
  const s = newDraft(url);
  const rewriter = new HTMLRewriter()
    .onDocument({ doctype: () => void (s.doctype = true), text: (t) => onText(s, t) })
    .on("*", { element: (e) => onElement(s, e) });
  await rewriter.transform(new Response(html)).text();
  popTo(s, 1);
  return finalize(s, html, url, headers);
}

// ---------------------------------------------------------------- site-wide checks

interface Rule {
  readonly id: string;
  readonly status: CheckStatus;
  readonly severity: CheckSeverity;
  /** Fixed wording, completes "<n> of <m> examined pages ...". */
  readonly text: string;
  /** Items found on one page (0 = page not affected). */
  readonly items: (s: PageScan) => number;
}

const flag = (b: boolean): number => (b ? 1 : 0);
const normUrl = (href: string): string => {
  const u = new URL(href);
  u.hash = "";
  return u.href.replace(/\/$/, "");
};
const charsetMismatch = (s: PageScan): boolean =>
  s.metaCharset !== null && s.headerCharset !== null && normCharset(s.metaCharset) !== normCharset(s.headerCharset);

const HEAD_RULES: readonly Rule[] = [
  { id: "title-too-long", status: "needs_check", severity: "low", items: (s) => flag(s.titleLength > TITLE_MAX_CHARS),
    text: `have a title over ${TITLE_MAX_CHARS} characters; the visible width varies by letters, so confirm in a search preview` },
  { id: "title-too-short", status: "needs_check", severity: "low", items: (s) => flag(s.titleLength > 0 && s.titleLength < TITLE_MIN_CHARS),
    text: `have a title under ${TITLE_MIN_CHARS} characters; whether it is too short depends on the page, so check it` },
  { id: "multiple-titles", status: "proven", severity: "medium", items: (s) => flag(s.titleCount > 1), text: "have more than one title element" },
  { id: "description-too-long", status: "needs_check", severity: "low", items: (s) => flag((s.descriptionLength ?? 0) > DESCRIPTION_MAX_CHARS),
    text: `have a meta description over ${DESCRIPTION_MAX_CHARS} characters; the visible width varies, so confirm in a search preview` },
  { id: "duplicate-meta-tags", status: "proven", severity: "low", items: (s) => s.duplicateMetaTags,
    text: "repeat a meta tag that should appear once (description, robots, viewport or og:*)" },
  { id: "canonical-missing", status: "proven", severity: "low", items: (s) => flag(s.canonicalCount === 0 && !s.canonicalInHeader),
    text: "declare no canonical URL in the HTML or the Link header" },
  { id: "canonical-multiple", status: "proven", severity: "medium", items: (s) => flag(s.canonicalCount > 1), text: "declare more than one canonical link" },
  { id: "og-url-differs-from-canonical", status: "proven", severity: "low",
    items: (s) => flag(s.canonical !== null && s.ogUrl !== null && normUrl(s.canonical) !== normUrl(s.ogUrl)),
    text: "have an og:url that differs from the canonical URL" },
  { id: "open-graph-missing", status: "proven", severity: "low", items: (s) => flag(s.ogTagCount === 0), text: "have no Open Graph tags" },
  { id: "og-image-missing", status: "proven", severity: "low", items: (s) => flag(s.ogTagCount > 0 && !s.hasOgImage),
    text: "have Open Graph tags but no og:image" },
  { id: "twitter-card-missing", status: "proven", severity: "info", items: (s) => flag(!s.hasTwitterCard), text: "have no twitter:card tag" },
];

const INDEXING_RULES: readonly Rule[] = [
  { id: "x-robots-tag-noindex", status: "needs_check", severity: "high", items: (s) => flag(s.xRobotsNoindex),
    text: "send an X-Robots-Tag noindex header for all agents or Googlebot; whether that is intended cannot be known from code" },
  { id: "meta-refresh-redirect", status: "proven", severity: "medium", items: (s) => flag(s.metaRefreshRedirect),
    text: "redirect with a meta refresh tag" },
  { id: "missing-doctype", status: "proven", severity: "low", items: (s) => flag(!s.doctype), text: "have no doctype" },
  { id: "missing-charset", status: "proven", severity: "low", items: (s) => flag(s.metaCharset === null && s.headerCharset === null),
    text: "declare no character set in the HTML or the Content-Type header" },
  { id: "charset-mismatch", status: "proven", severity: "medium", items: (s) => flag(charsetMismatch(s)),
    text: "declare a character set in the HTML that differs from the Content-Type header" },
  { id: "missing-lang", status: "proven", severity: "low", items: (s) => flag(!s.hasLang), text: "have no lang attribute on the html element" },
  { id: "missing-viewport", status: "proven", severity: "medium", items: (s) => flag(!s.hasViewport), text: "have no viewport meta tag" },
  { id: "uses-frames", status: "proven", severity: "medium", items: (s) => s.frames, text: "use frame or frameset elements" },
  { id: "deprecated-html-tags", status: "proven", severity: "low", items: (s) => s.deprecatedTags.length, text: "use obsolete HTML tags" },
  { id: "placeholder-text", status: "proven", severity: "medium", items: (s) => flag(s.placeholderText),
    text: "show placeholder text such as lorem ipsum" },
];

const CONTENT_RULES: readonly Rule[] = [
  { id: "images-missing-alt", status: "proven", severity: "medium", items: (s) => s.images.missingAlt,
    text: "have images with no alt attribute (decorative images with alt=\"\" or role=presentation are not counted)" },
  { id: "images-missing-dimensions", status: "needs_check", severity: "low", items: (s) => s.images.missingDimensions,
    text: "have images with no width, height, aspect-ratio or inline size; a stylesheet may still reserve the space" },
  { id: "first-image-lazy-loaded", status: "needs_check", severity: "low", items: (s) => flag(s.images.firstLazyLoaded),
    text: "lazy-load the first image; it may be below the fold, which would be fine" },
  { id: "links-without-text", status: "proven", severity: "medium", items: (s) => s.links.withoutText,
    text: "have links with no text, aria-label or image alt" },
  { id: "generic-anchor-text", status: "needs_check", severity: "low", items: (s) => s.links.genericAnchor,
    text: "have links in the content with generic text such as \"click here\"; surrounding context may make them clear" },
  { id: "links-to-http", status: "proven", severity: "low", items: (s) => s.links.toHttp, text: "link from an https page to an http URL" },
  { id: "mixed-content", status: "proven", severity: "medium", items: (s) => s.mixedContent,
    text: "load http resources (images, scripts, frames, media or stylesheets) on an https page" },
];

const URL_RULES: readonly Rule[] = [
  { id: "url-too-long", status: "needs_check", severity: "low", items: (s) => flag(s.url.tooLong), text: `have a URL over ${URL_MAX_CHARS} characters` },
  { id: "url-has-parameters", status: "needs_check", severity: "low", items: (s) => flag(s.url.hasParameters),
    text: "have a URL with query parameters other than tracking ones" },
  { id: "url-uppercase", status: "needs_check", severity: "low", items: (s) => flag(s.url.uppercase), text: "have uppercase letters in the URL path" },
  { id: "url-underscores", status: "needs_check", severity: "low", items: (s) => flag(s.url.underscores), text: "have underscores in the URL path" },
  { id: "url-non-ascii", status: "needs_check", severity: "low", items: (s) => flag(s.url.nonAscii), text: "have non-ASCII characters in the URL" },
  { id: "url-double-slash", status: "needs_check", severity: "low", items: (s) => flag(s.url.doubleSlash), text: "have a double slash in the URL path" },
];

const SIZE_RULES: readonly Rule[] = [
  { id: "html-over-2mb", status: "proven", severity: "medium", items: (s) => flag(s.bytes > HTML_MAX_BYTES),
    text: "have an HTML document over 2 MB, the part of a file Googlebot reads" },
  { id: "deep-dom", status: "needs_check", severity: "low", items: (s) => flag(s.maxDomDepth > DOM_MAX_DEPTH),
    text: `nest elements deeper than ${DOM_MAX_DEPTH} levels` },
  { id: "wide-dom-node", status: "needs_check", severity: "low", items: (s) => flag(s.maxDomChildren > DOM_MAX_CHILDREN),
    text: `have an element with more than ${DOM_MAX_CHILDREN} child elements` },
  { id: "heading-level-skip", status: "proven", severity: "low", items: (s) => s.headingSkips,
    text: "skip a heading level inside main (for example h2 straight to h4)" },
];

const RULES: readonly Rule[] = [...HEAD_RULES, ...INDEXING_RULES, ...CONTENT_RULES, ...URL_RULES, ...SIZE_RULES];

/** Every id onPageChecks can return (the not-examined result uses ONPAGE_NOT_EXAMINED_ID). */
export const ONPAGE_CHECK_IDS: readonly string[] = RULES.map((r) => r.id);

export interface OnPageInput {
  readonly url: string;
  /** null = the page was not ok or its HTML was not read: it is skipped and never counted. */
  readonly scan: PageScan | null;
}

function runRule(rule: Rule, pages: readonly { url: string; scan: PageScan }[], skipped: number): CheckResult | null {
  const hit = pages.map((p) => ({ url: p.url, items: rule.items(p.scan) })).filter((h) => h.items > 0);
  if (hit.length === 0) return null;
  return check({
    id: rule.id,
    status: rule.status,
    severity: rule.severity,
    summary: `${hit.length} of ${pages.length} examined pages ${rule.text}.`,
    urls: hit.map((h) => h.url),
    count: hit.length,
    detail: { examined: pages.length, notExamined: skipped, items: hit.reduce((n, h) => n + h.items, 0) },
  });
}

/**
 * Site-wide on-page checks. Only checks with at least one affected page are returned.
 * Pages with a null scan are not examined and never counted; their number is in `detail.notExamined`.
 */
export function onPageChecks(pages: readonly OnPageInput[]): CheckResult[] {
  const seen = new Set<string>();
  const examined: { url: string; scan: PageScan }[] = [];
  let skipped = 0;
  for (const p of pages) {
    if (seen.has(p.url)) continue;
    seen.add(p.url);
    if (p.scan === null) skipped += 1;
    else examined.push({ url: p.url, scan: p.scan });
  }
  if (examined.length === 0) {
    return [check({
      id: ONPAGE_NOT_EXAMINED_ID, status: "not_examined", severity: "info", count: 0,
      summary: "No page HTML was examined, so no on-page check ran.",
      detail: { examined: 0, notExamined: skipped },
    })];
  }
  return RULES.map((r) => runRule(r, examined, skipped)).filter((r): r is CheckResult => r !== null);
}
