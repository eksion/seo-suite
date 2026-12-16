// Extract SEO-relevant facts from raw HTML using Bun's streaming HTMLRewriter.
// Pure facts only: no scoring, no judgement. All text returned here is untrusted page content.

import { detectInjection } from "./untrusted.ts";

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", copy: "©", reg: "®", trade: "™",
  ndash: "–", mdash: "—", hellip: "…", laquo: "«", raquo: "»", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  bull: "•", middot: "·", euro: "€", pound: "£", yen: "¥", cent: "¢", times: "×", deg: "°", eacute: "é",
};

/** Decode the common HTML entities. Unknown or invalid entities are left as they are. */
export function decodeEntities(s: string): string {
  return s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,9}));/g, (whole, dec?: string, hex?: string, name?: string) => {
    if (name !== undefined) return NAMED_ENTITIES[name] ?? whole;
    const code = dec !== undefined ? Number(dec) : Number.parseInt(hex ?? "", 16);
    if (!Number.isInteger(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
    return String.fromCodePoint(code);
  });
}

const collapse = (s: string): string => decodeEntities(s).replace(/\s+/g, " ").trim();

export type LinkKind = "internal" | "external" | "non_http" | "fragment" | "invalid";

export interface LinkFact {
  readonly href: string;
  readonly text: string;
  readonly kind: LinkKind;
  readonly nofollow: boolean;
}

export interface PageFacts {
  readonly lang: string | null;
  readonly title: string | null;
  readonly titleCount: number;
  readonly metaDescription: string | null;
  /** Directives per robots-like meta name (robots, googlebot, bingbot), lower-cased. */
  readonly metaRobots: Readonly<Record<string, readonly string[]>>;
  /** Canonical URL resolved against the page URL, or null. */
  readonly canonical: string | null;
  readonly h1: readonly string[];
  readonly h2: readonly string[];
  /**
   * Headings that hold two or more screen-size variants of the same text (for example a desktop line and a mobile line, one of them hidden
   * by CSS classes). Their text is counted once, from the first variant, so the two lines are never read as one repeated sentence.
   */
  readonly headingsWithResponsiveVariants: number;
  readonly links: readonly LinkFact[];
  readonly images: { readonly total: number; readonly withoutAltAttribute: number; readonly emptyAlt: number };
  readonly jsonLdTypes: readonly string[];
  readonly jsonLdInvalid: number;
  readonly words: number;
  readonly scriptCount: number;
  /** True when the visible body text looks like instructions aimed at an AI agent (advisory). */
  readonly instructionLikeText: boolean;
}

/** Class tokens that show or hide an element at certain screen widths: Tailwind (hidden, xl:hidden, md:inline), Bootstrap (d-none, d-md-block). */
const VISIBILITY_TOKEN = /^(?:hidden|(?:[a-z0-9]+:)+(?:hidden|block|inline|inline-block|flex|inline-flex|grid)|d-none|d-(?:sm|md|lg|xl|xxl)-(?:none|block|inline|inline-block|flex))$/;
export const isVisibilityVariant = (className: string | null): boolean => (className ?? "").split(/\s+/).some((t) => VISIBILITY_TOKEN.test(t));

interface HeadingState {
  /** Number of visibility-variant children seen so far in this heading. */
  variants: number;
  /** 1-based index of the variant being read, or null when outside any variant. */
  active: number | null;
}

const ROBOT_META_NAMES: ReadonlySet<string> = new Set(["robots", "googlebot", "bingbot"]);
const SKIPPED_TEXT_CONTAINERS = "script, style, noscript, template, svg";
// Elements that separate words visually. Inline tags (b, i, span, a) must not add a separator.
const BLOCK_ELEMENTS =
  "address, article, aside, blockquote, br, dd, details, div, dl, dt, fieldset, figcaption, figure, footer, form, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, summary, table, tbody, td, tfoot, th, thead, tr, ul";
const BLOCK_TAGS: ReadonlySet<string> = new Set(BLOCK_ELEMENTS.split(",").map((t) => t.trim()));
const MAX_LIST = 500;

let segmenter: Intl.Segmenter | undefined;
function countWords(text: string): number {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "word" });
  let n = 0;
  for (const seg of segmenter.segment(text)) if (seg.isWordLike === true) n += 1;
  return n;
}

function collectJsonLdTypes(node: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || out.size >= 100) return;
  if (Array.isArray(node)) {
    for (const item of node) collectJsonLdTypes(item, out, depth + 1);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const obj = node as Record<string, unknown>;
  const t = obj["@type"];
  for (const v of Array.isArray(t) ? t : [t]) if (typeof v === "string") out.add(v);
  for (const v of Object.values(obj)) if (typeof v === "object" && v !== null) collectJsonLdTypes(v, out, depth + 1);
}

type ElementHandlers = Parameters<HTMLRewriter["on"]>[1];

/** Collect heading text, reading only the first screen-size variant when a heading holds several. */
// Bun runs only one end-tag callback per element when several handlers match it, and the block-element handler already matches headings,
// so nothing here depends on onEndTag: states are kept in a list and counted when the document is done.
function headingHandlers(list: string[], get: () => HeadingState | null, set: (h: HeadingState | null) => void, all: HeadingState[]): ElementHandlers {
  return {
    element: () => {
      list.push("");
      const state: HeadingState = { variants: 0, active: null };
      all.push(state);
      set(state);
    },
    text: (t) => {
      const h = get();
      if (list.length === 0 || (h !== null && h.active !== null && h.active > 1)) return;
      list[list.length - 1] += t.text;
    },
  };
}

/** A child of a heading that shows or hides itself by screen width starts a new variant. Nested elements stay inside the current one. */
/** Starts a variant and returns the function that ends it, or null when this element is not a new variant. */
function enterVariant(h: HeadingState | null, e: { getAttribute(n: string): string | null }): (() => void) | null {
  if (h === null || h.active !== null || !isVisibilityVariant(e.getAttribute("class"))) return null;
  h.variants += 1;
  h.active = h.variants;
  return () => void (h.active = null);
}

export async function extractPage(html: string, pageUrl: string): Promise<PageFacts> {
  const base = new URL(pageUrl);
  const baseHost = base.hostname.replace(/^www\./i, "").toLowerCase();

  let lang: string | null = null;
  const titles: string[] = [];
  let metaDescription: string | null = null;
  const metaRobots: Record<string, string[]> = {};
  let canonicalRaw: string | null = null;
  const h1: string[] = [];
  const h2: string[] = [];
  let heading: HeadingState | null = null;
  const headingStates: HeadingState[] = [];
  const rawLinks: { href: string; rel: string; text: string }[] = [];
  const images = { total: 0, withoutAltAttribute: 0, emptyAlt: 0 };
  const ldRaw: string[] = [];
  let scriptCount = 0;
  let skipDepth = 0;
  let bodyText = "";
  let ldActive = false;

  const rewriter = new HTMLRewriter()
    .on("html", { element: (e) => void (lang ??= e.getAttribute("lang")) })
    .on("title", {
      element: () => void titles.push(""),
      text: (t) => void (titles.length > 0 && (titles[titles.length - 1] += t.text)),
    })
    .on("meta", {
      element: (e) => {
        const name = (e.getAttribute("name") ?? "").toLowerCase();
        const content = e.getAttribute("content");
        if (content === null) return;
        if (name === "description" && metaDescription === null) metaDescription = content;
        if (ROBOT_META_NAMES.has(name)) {
          const list = (metaRobots[name] ??= []);
          for (const d of content.toLowerCase().split(",")) {
            const token = d.trim();
            if (token !== "") list.push(token);
          }
        }
      },
    })
    .on("link", {
      element: (e) => {
        const rel = (e.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
        if (rel.includes("canonical") && canonicalRaw === null) canonicalRaw = e.getAttribute("href");
      },
    })
    .on("h1", headingHandlers(h1, () => heading, (h) => (heading = h), headingStates))
    .on("h2", headingHandlers(h2, () => heading, (h) => (heading = h), headingStates))
    .on("a[href]", {
      element: (e) => void rawLinks.push({ href: e.getAttribute("href") ?? "", rel: (e.getAttribute("rel") ?? "").toLowerCase(), text: "" }),
      text: (t) => {
        const last = rawLinks[rawLinks.length - 1];
        if (last !== undefined) last.text += t.text;
      },
    })
    .on("img", {
      element: (e) => {
        images.total += 1;
        const alt = e.getAttribute("alt");
        if (alt === null) images.withoutAltAttribute += 1;
        else if (alt.trim() === "") images.emptyAlt += 1;
      },
    })
    .on("script", {
      element: (e) => {
        scriptCount += 1;
        ldActive = (e.getAttribute("type") ?? "").toLowerCase().includes("ld+json");
        if (!ldActive) return;
        ldRaw.push("");
        e.onEndTag(() => void (ldActive = false));
      },
      text: (t) => {
        if (ldActive && ldRaw.length > 0) ldRaw[ldRaw.length - 1] += t.text;
      },
    })
    .on(SKIPPED_TEXT_CONTAINERS, {
      element: (e) => {
        skipDepth += 1;
        e.onEndTag(() => void (skipDepth -= 1));
      },
    })
    .on(BLOCK_ELEMENTS, {
      element: (e) => {
        bodyText += " ";
        if (e.canHaveContent) e.onEndTag(() => void (bodyText += " "));
      },
    })
    // Registered AFTER the block handler on purpose: Bun keeps only the last end-tag callback of an element, so a block-level variant
    // (a <div class="hidden md:block"> inside a heading) must close the variant AND add the separating space the block handler would have added.
    .on("h1 *, h2 *", {
      element: (e) => {
        const closed = enterVariant(heading as HeadingState | null, e);
        if (closed === null) return;
        const isBlock = BLOCK_TAGS.has(e.tagName.toLowerCase()); // read now: the element object is not valid inside the end-tag callback
        if (e.canHaveContent) e.onEndTag(() => void (closed(), isBlock && (bodyText += " ")));
        else closed();
      },
    })
    .on("body", { text: (t) => void (skipDepth === 0 && (bodyText += t.text)) });

  await rewriter.transform(new Response(html)).text();

  const links: LinkFact[] = rawLinks.slice(0, MAX_LIST).map(({ href, rel, text }) => {
    const nofollow = rel.split(/\s+/).includes("nofollow");
    const clean = decodeEntities(href).trim();
    const linkText = collapse(text);
    if (clean.startsWith("#")) return { href: clean, text: linkText, kind: "fragment" as const, nofollow };
    try {
      const u = new URL(clean, base);
      if (u.protocol !== "http:" && u.protocol !== "https:") return { href: u.href, text: linkText, kind: "non_http" as const, nofollow };
      const same = u.hostname.replace(/^www\./i, "").toLowerCase() === baseHost;
      return { href: u.href, text: linkText, kind: same ? ("internal" as const) : ("external" as const), nofollow };
    } catch {
      return { href: clean, text: linkText, kind: "invalid" as const, nofollow };
    }
  });

  const types = new Set<string>();
  let jsonLdInvalid = 0;
  for (const raw of ldRaw) {
    try {
      collectJsonLdTypes(JSON.parse(raw), types);
    } catch {
      jsonLdInvalid += 1;
    }
  }

  let canonical: string | null = null;
  if (canonicalRaw !== null) {
    try {
      canonical = new URL(decodeEntities(canonicalRaw).trim(), base).href;
    } catch {
      canonical = null;
    }
  }

  const text = collapse(bodyText);
  return {
    lang,
    title: titles.length > 0 ? collapse(titles[0] ?? "") : null,
    titleCount: titles.length,
    metaDescription: metaDescription === null ? null : collapse(metaDescription),
    metaRobots,
    canonical,
    h1: h1.slice(0, MAX_LIST).map(collapse),
    h2: h2.slice(0, MAX_LIST).map(collapse),
    headingsWithResponsiveVariants: headingStates.filter((h) => h.variants > 1).length,
    links,
    images,
    jsonLdTypes: [...types],
    jsonLdInvalid,
    words: countWords(text),
    scriptCount,
    instructionLikeText: detectInjection(text).length > 0,
  };
}
