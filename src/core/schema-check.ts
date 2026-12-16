// Structured-data validation in code: extract JSON-LD blocks, flatten them into nodes, and report FACTS
// (invalid JSON, missing context/type, relative URLs, placeholders, bad dates, retired types, missing required
// properties, nesting depth). Page text is never echoed: results carry counts, URLs, ids and allow-listed type names.

import { check, type CheckResult, type CheckSeverity, type CheckStatus } from "./check-result.ts";

export const SCHEMA_CHECK_IDS = [
  "schema-invalid-json",
  "schema-missing-context",
  "schema-missing-type",
  "schema-relative-url",
  "schema-placeholder-values",
  "schema-bad-date",
  "schema-deprecated-type",
  "schema-faqpage-info",
  "schema-missing-required",
  "schema-too-deep",
  "schema-type-site-wide-absent",
  "schema-only-after-js",
  "schema-microdata-or-rdfa-detected",
  "schema-not-examined",
] as const;

export const MAX_SCHEMA_NODES = 2000;
export const MAX_SCHEMA_DEPTH = 8;
const MAX_TRAVERSAL_DEPTH = 64;
const MAX_QUEUE = 20_000;
const MAX_BLOCKS = 100;

/** One JSON-LD object. `props` is untrusted page data: read it, never print it. */
export interface SchemaNode {
  readonly id: string | null;
  /** Schema.org type names with any schema.org prefix removed. Untrusted: report through `typeToken`. */
  readonly types: readonly string[];
  readonly props: Readonly<Record<string, unknown>>;
  /** A block root or a member of a root-level @graph (not nested inside another object). */
  readonly topLevel: boolean;
  /** 1 for a block root or graph member, +1 for each nested object. */
  readonly depth: number;
  /** The block this node came from declares an @context. */
  readonly hasContext: boolean;
}

export interface SchemaPage {
  readonly url: string;
  readonly blocks: readonly SchemaNode[];
  readonly invalidBlocks: number;
  /** Markup only appeared after JavaScript ran (not in the raw HTML). */
  readonly renderedOnly?: boolean;
  readonly microdata?: boolean;
  readonly rdfa?: boolean;
}

// ---------------------------------------------------------------- helpers

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const toArray = (v: unknown): unknown[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

function hasValue(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === "string") return v.trim() !== "";
  if (Array.isArray(v)) return v.some(hasValue);
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------- extraction

/** Read every JSON-LD block of a page, plus whether microdata or RDFa attributes exist. */
export async function extractJsonLd(html: string): Promise<{ blocks: unknown[]; invalidBlocks: number; microdata: boolean; rdfa: boolean }> {
  const raw: string[] = [];
  let active = false;
  let microdata = false;
  let rdfa = false;
  const rewriter = new HTMLRewriter()
    .on("script", {
      element: (e) => {
        active = (e.getAttribute("type") ?? "").toLowerCase().includes("ld+json");
        if (!active) return;
        raw.push("");
        e.onEndTag(() => void (active = false));
      },
      text: (t) => void (active && raw.length > 0 && (raw[raw.length - 1] += t.text)),
    })
    .on("[itemscope], [itemtype]", { element: () => void (microdata = true) })
    .on("[vocab], [typeof]", { element: () => void (rdfa = true) });
  await rewriter.transform(new Response(html)).text();

  const blocks: unknown[] = [];
  let invalidBlocks = 0;
  for (const text of raw.slice(0, MAX_BLOCKS)) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null) blocks.push(parsed);
      else invalidBlocks += 1;
    } catch {
      invalidBlocks += 1;
    }
  }
  return { blocks, invalidBlocks, microdata, rdfa };
}

// ---------------------------------------------------------------- flattening

interface QueueItem {
  readonly value: unknown;
  readonly depth: number;
  readonly top: boolean;
  readonly ctx: boolean;
}

const normalizeType = (t: string): string => t.trim().replace(/^https?:\/\/schema\.org\//i, "").replace(/^schema:/i, "");

function typesOf(o: Record<string, unknown>): string[] {
  return toArray(o["@type"])
    .filter((t): t is string => typeof t === "string")
    .map(normalizeType)
    .filter((t) => t !== "");
}

const isReference = (o: Record<string, unknown>): boolean => {
  const keys = Object.keys(o);
  return keys.length === 1 && keys[0] === "@id";
};

const isGraphContainer = (o: Record<string, unknown>): boolean =>
  Array.isArray(o["@graph"]) && typesOf(o).length === 0 && Object.keys(o).every((k) => k === "@context" || k === "@id" || k === "@graph");

function enqueueChildren(obj: Record<string, unknown>, item: QueueItem, queue: QueueItem[]): void {
  for (const [key, value] of Object.entries(obj)) {
    if (key === "@context") continue;
    const graph = key === "@graph";
    for (const child of toArray(value)) {
      if (!isRecord(child) || queue.length >= MAX_QUEUE) continue;
      queue.push({ value: child, depth: graph ? item.depth : item.depth + 1, top: graph && item.top, ctx: item.ctx });
    }
  }
}

function rootItems(blocks: readonly unknown[]): QueueItem[] {
  const items: QueueItem[] = [];
  for (const block of blocks) {
    for (const v of Array.isArray(block) ? block : [block]) {
      items.push({ value: v, depth: 1, top: true, ctx: isRecord(v) && hasValue(v["@context"]) });
    }
  }
  return items;
}

/** Turn parsed JSON-LD into a flat list of nodes. Handles @graph, array types and cyclic structures; capped at 2000 nodes. */
export function flattenGraph(blocks: readonly unknown[]): SchemaNode[] {
  const nodes: SchemaNode[] = [];
  const seen = new WeakSet<object>();
  const queue = rootItems(blocks);
  for (let i = 0; i < queue.length && nodes.length < MAX_SCHEMA_NODES; i += 1) {
    const item = queue[i];
    if (item === undefined || !isRecord(item.value) || seen.has(item.value) || item.depth > MAX_TRAVERSAL_DEPTH) continue;
    const obj = item.value;
    seen.add(obj);
    if (!isGraphContainer(obj) && !isReference(obj)) {
      const id = obj["@id"];
      nodes.push({ id: typeof id === "string" ? id : null, types: typesOf(obj), props: obj, topLevel: item.top, depth: item.depth, hasContext: item.ctx });
    }
    enqueueChildren(obj, item, queue);
  }
  return nodes;
}

// ---------------------------------------------------------------- type vocabulary

const LOCAL_BUSINESS_TYPES: ReadonlySet<string> = new Set([
  "LocalBusiness", "Restaurant", "Store", "Dentist", "Physician", "MedicalClinic", "Hospital", "Hotel", "LodgingBusiness",
  "AutoRepair", "BarOrPub", "CafeOrCoffeeShop", "HealthAndBeautyBusiness", "HairSalon", "BeautySalon", "LegalService", "Attorney",
  "RealEstateAgent", "FinancialService", "AccountingService", "ProfessionalService", "HomeAndConstructionBusiness", "Plumber",
  "Electrician", "GymHealthClub",
]);
const ORGANIZATION_TYPES: ReadonlySet<string> = new Set([
  "Organization", "Corporation", "NGO", "OnlineStore", "EducationalOrganization", "School", "CollegeOrUniversity", ...LOCAL_BUSINESS_TYPES,
]);
const DEPRECATED_TYPES: ReadonlySet<string> = new Set([
  "HowTo", "SpecialAnnouncement", "ClaimReview", "CourseInfo", "EstimatedSalary", "LearningVideo", "VehicleListing", "PracticeProblem",
]);
const OTHER_TYPES = [
  "Person", "WebSite", "WebPage", "AboutPage", "ContactPage", "CollectionPage", "ItemPage", "ProfilePage", "SearchResultsPage",
  "Article", "BlogPosting", "NewsArticle", "TechArticle", "Report", "ScholarlyArticle", "Blog", "Product", "ProductGroup", "Offer",
  "AggregateOffer", "AggregateRating", "Review", "Rating", "Brand", "BreadcrumbList", "ListItem", "ItemList", "FAQPage", "QAPage",
  "Question", "Answer", "HowToStep", "HowToSection", "ImageObject", "VideoObject", "AudioObject", "MediaObject", "Event", "Place",
  "PostalAddress", "GeoCoordinates", "ContactPoint", "OpeningHoursSpecification", "MonetaryAmount", "PriceSpecification",
  "UnitPriceSpecification", "Service", "Course", "Recipe", "JobPosting", "SoftwareApplication", "MobileApplication", "WebApplication",
  "Dataset", "Book", "Movie", "Vehicle", "DiscussionForumPosting", "Comment", "SiteNavigationElement", "WPHeader", "WPFooter",
  "WPSideBar", "SearchAction", "ReadAction", "EntryPoint", "Quiz", "OccupationalAggregateRating", "CreativeWork", "Thing", "Language",
  "Country", "AdministrativeArea", "State", "City", "DefinedTerm", "PropertyValue", "Audience", "Occupation", "ProgramMembership",
];
/** Fixed allow-list of Schema.org type names that may appear in results. Anything else is reported as "unknown-type". */
const ALLOWED_TYPES: ReadonlySet<string> = new Set([...ORGANIZATION_TYPES, ...DEPRECATED_TYPES, ...OTHER_TYPES]);

/** A type name that is safe to print: the name itself when on the allow-list, else "unknown-type". */
export const typeToken = (t: string): string => (ALLOWED_TYPES.has(t) ? t : "unknown-type");

const tokenList = (types: Iterable<string>): string => [...new Set([...types].map(typeToken))].sort().join(", ");

// ---------------------------------------------------------------- value scanning

function stringValues(node: SchemaNode, keys?: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(node.props)) {
    if (key === "@context" || key === "@type" || (keys !== undefined && !keys.has(key))) continue;
    for (const v of toArray(value)) if (typeof v === "string") out.push(v);
  }
  return out;
}

const URL_KEYS: ReadonlySet<string> = new Set(["url", "image", "logo"]);
const DATE_KEYS: ReadonlySet<string> = new Set([
  "datePublished", "dateModified", "dateCreated", "datePosted", "startDate", "endDate", "validFrom", "validThrough",
  "uploadDate", "birthDate", "priceValidUntil",
]);
// Template text a site forgot to replace. Prose that merely contains "your company" is NOT a placeholder (it is common in FAQ answers),
// so the "your ..." forms only count when they make up the whole value.
const PLACEHOLDER_ANYWHERE = /lorem ipsum|\btodo\b|\btbd\b|example\.(?:com|org|net)\b|yourdomain|(?<![\d.])0{4,}(?!\d)|\bx{4,}\b/i;
const PLACEHOLDER_WHOLE = /^\s*(?:your[ _-](?:company|name|business|site)(?: name)?|company name|business name|site name)\s*$/i;
const PLACEHOLDER = { test: (v: string): boolean => PLACEHOLDER_ANYWHERE.test(v) || PLACEHOLDER_WHOLE.test(v) };
const ISO_DATE = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)?)?$/;

/** True for ISO 8601 calendar dates and date-times (year, year-month, date, or date + time with optional offset). */
export function isIsoDate(s: string): boolean {
  const m = ISO_DATE.exec(s.trim());
  if (m === null) return false;
  const [, y, mo, d, h, mi, sec] = m;
  const month = mo === undefined ? 1 : Number(mo);
  const day = d === undefined ? 1 : Number(d);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(Number(y), month, 0)).getUTCDate()) return false;
  return (h === undefined || Number(h) < 24) && (mi === undefined || Number(mi) < 60) && (sec === undefined || Number(sec) < 60);
}

const isAbsoluteUrl = (s: string): boolean => /^https?:\/\/[^\s/]/i.test(s.trim());

// ---------------------------------------------------------------- required properties

interface Rule {
  readonly label: string;
  readonly types: ReadonlySet<string>;
  /** Property names; "a|b" means one of a or b must be present. */
  readonly props: readonly string[];
  /** Extra problems found inside values that are present. Returns fixed tokens. */
  readonly extra?: (node: SchemaNode) => string[];
}

const objectsOf = (v: unknown): Record<string, unknown>[] => toArray(v).filter(isRecord).filter((o) => !isReference(o));

function breadcrumbProblems(node: SchemaNode): string[] {
  const items = objectsOf(node.props["itemListElement"]);
  const out: string[] = [];
  if (items.some((i) => !hasValue(i["position"]))) out.push("itemListElement.position");
  const named = (i: Record<string, unknown>): boolean => hasValue(i["name"]) || objectsOf(i["item"]).some((x) => hasValue(x["name"]));
  if (items.some((i) => !named(i))) out.push("itemListElement.name");
  return out;
}

function faqProblems(node: SchemaNode): string[] {
  const questions = objectsOf(node.props["mainEntity"]);
  const out: string[] = [];
  if (questions.some((q) => !hasValue(q["name"]))) out.push("mainEntity.name");
  if (questions.some((q) => !hasValue(q["acceptedAnswer"]))) out.push("mainEntity.acceptedAnswer");
  return out;
}

const RULES: readonly Rule[] = [
  { label: "Organization", types: new Set(["Organization"]), props: ["name", "url"] },
  { label: "LocalBusiness", types: LOCAL_BUSINESS_TYPES, props: ["name", "address", "telephone|url"] },
  { label: "Article", types: new Set(["Article", "BlogPosting", "NewsArticle"]), props: ["headline", "datePublished", "author"] },
  { label: "Product", types: new Set(["Product"]), props: ["name", "offers|review|aggregateRating"] },
  { label: "Offer", types: new Set(["Offer"]), props: ["price|priceSpecification", "priceCurrency|priceSpecification"] },
  { label: "BreadcrumbList", types: new Set(["BreadcrumbList"]), props: ["itemListElement"], extra: breadcrumbProblems },
  { label: "Person", types: new Set(["Person"]), props: ["name"] },
  { label: "WebSite", types: new Set(["WebSite"]), props: ["url"] },
  { label: "FAQPage", types: new Set(["FAQPage"]), props: ["mainEntity"], extra: faqProblems },
];
/** Types that are usually small helper objects when nested (an author, a publisher): not judged for missing properties. */
const HELPER_TYPES: ReadonlySet<string> = new Set(["Organization", "Person", "WebSite"]);

/** Missing-required findings for one node as fixed tokens like "Offer.price|priceSpecification". */
function missingFor(node: SchemaNode): string[] {
  const out: string[] = [];
  for (const rule of RULES) {
    if (!node.types.some((t) => rule.types.has(t))) continue;
    for (const p of rule.props) if (!p.split("|").some((k) => hasValue(node.props[k]))) out.push(`${rule.label}.${p}`);
    out.push(...(rule.extra?.(node) ?? []).map((x) => `${rule.label}.${x}`));
  }
  return out;
}

// ---------------------------------------------------------------- node-level checks (one table)

interface NodeCheck {
  readonly id: (typeof SCHEMA_CHECK_IDS)[number];
  readonly status: CheckStatus;
  readonly severity: CheckSeverity;
  /** How many items on this page, from the page's nodes. */
  readonly count: (nodes: readonly SchemaNode[]) => number;
  readonly summary: (items: number, pages: number) => string;
  readonly detail?: (pages: readonly SchemaPage[]) => Record<string, string>;
}

const on = (pages: number): string => `on ${plural(pages, "page", "pages")}`;

const NODE_CHECKS: readonly NodeCheck[] = [
  {
    id: "schema-missing-context", status: "proven", severity: "medium",
    count: (ns) => ns.filter((n) => n.topLevel && !n.hasContext).length,
    summary: (i, p) => `${plural(i, "JSON-LD object has", "JSON-LD objects have")} no @context ${on(p)}, so search engines may ignore the markup.`,
  },
  {
    id: "schema-missing-type", status: "proven", severity: "medium",
    count: (ns) => ns.filter((n) => n.topLevel && n.types.length === 0).length,
    summary: (i, p) => `${plural(i, "top-level JSON-LD object has", "top-level JSON-LD objects have")} no @type ${on(p)}.`,
  },
  {
    id: "schema-relative-url", status: "proven", severity: "medium",
    count: (ns) => ns.reduce((a, n) => a + stringValues(n, URL_KEYS).filter((v) => v.trim() !== "" && !isAbsoluteUrl(v)).length, 0),
    summary: (i, p) => `${plural(i, "url/image/logo value is", "url/image/logo values are")} not an absolute http(s) URL ${on(p)}.`,
  },
  {
    id: "schema-placeholder-values", status: "needs_check", severity: "medium",
    count: (ns) => ns.reduce((a, n) => a + stringValues(n).filter((v) => PLACEHOLDER.test(v)).length, 0),
    summary: (i, p) => `${plural(i, "value looks", "values look")} like placeholder text (Lorem, TODO, example.com, 0000) ${on(p)}; check whether it is real.`,
  },
  {
    id: "schema-bad-date", status: "proven", severity: "medium",
    count: (ns) => ns.reduce((a, n) => a + stringValues(n, DATE_KEYS).filter((v) => !isIsoDate(v)).length, 0),
    summary: (i, p) => `${plural(i, "date value is", "date values are")} not valid ISO 8601 ${on(p)}.`,
  },
  {
    id: "schema-deprecated-type", status: "proven", severity: "low",
    count: (ns) => ns.filter((n) => n.types.some((t) => DEPRECATED_TYPES.has(t))).length,
    summary: (i, p) => `${plural(i, "object uses", "objects use")} a type Google no longer shows rich results for ${on(p)}.`,
    detail: (pages) => ({ types: tokenList(pages.flatMap((pg) => pg.blocks.flatMap((n) => n.types.filter((t) => DEPRECATED_TYPES.has(t))))) }),
  },
  {
    id: "schema-faqpage-info", status: "needs_check", severity: "info",
    count: (ns) => ns.filter((n) => n.types.includes("FAQPage")).length,
    summary: (i, p) => `${plural(i, "FAQPage object", "FAQPage objects")} ${on(p)}: Google Search stopped showing FAQ rich results on 7 May 2026 (Google Search Central changelog). The markup is still valid and may stay; it no longer produces a rich result in Google.`,
  },
  {
    id: "schema-too-deep", status: "needs_check", severity: "low",
    count: (ns) => ns.filter((n) => n.depth > MAX_SCHEMA_DEPTH).length,
    summary: (i, p) => `${plural(i, "object is", "objects are")} nested deeper than ${MAX_SCHEMA_DEPTH} levels ${on(p)}.`,
  },
];

interface Tally {
  readonly urls: string[];
  readonly items: number;
}

function tally(pages: readonly SchemaPage[], count: (p: SchemaPage) => number): Tally {
  const urls: string[] = [];
  let items = 0;
  for (const page of pages) {
    const n = count(page);
    if (n > 0) urls.push(page.url);
    items += n;
  }
  return { urls, items };
}

function fromTally(spec: Pick<NodeCheck, "id" | "status" | "severity">, t: Tally, summary: string, detail: Record<string, string | number | boolean | null>): CheckResult | null {
  if (t.urls.length === 0) return null;
  return check({ id: spec.id, status: spec.status, severity: spec.severity, summary, urls: t.urls, count: t.urls.length, detail: { items: t.items, ...detail } });
}

function runNodeCheck(spec: NodeCheck, pages: readonly SchemaPage[]): CheckResult | null {
  const t = tally(pages, (p) => spec.count(p.blocks));
  return fromTally(spec, t, spec.summary(t.items, t.urls.length), spec.detail?.(pages) ?? {});
}

// ---------------------------------------------------------------- page-level checks

function invalidJsonCheck(pages: readonly SchemaPage[]): CheckResult | null {
  const t = tally(pages, (p) => p.invalidBlocks);
  const summary = `${plural(t.items, "JSON-LD block", "JSON-LD blocks")} could not be parsed as a JSON object ${on(t.urls.length)}.`;
  return fromTally({ id: "schema-invalid-json", status: "proven", severity: "medium" }, t, summary, { invalidBlocks: t.items });
}

function missingRequiredCheck(pages: readonly SchemaPage[]): CheckResult | null {
  const missing = new Set<string>();
  let top = 0;
  let nested = 0;
  const t = tally(pages, (p) => {
    let n = 0;
    for (const node of p.blocks) {
      if (!node.topLevel && node.types.some((x) => HELPER_TYPES.has(x))) continue;
      const found = missingFor(node);
      if (found.length === 0) continue;
      n += 1;
      if (node.topLevel) top += 1;
      else nested += 1;
      for (const f of found) missing.add(f);
    }
    return n;
  });
  const summary = `${plural(t.items, "object is", "objects are")} missing required properties ${on(t.urls.length)}.`;
  const status: CheckStatus = top > 0 ? "proven" : "needs_check";
  const detail = { topLevelObjects: top, nestedObjects: nested, missing: [...missing].sort().slice(0, 20).join(", ") };
  return fromTally({ id: "schema-missing-required", status, severity: "medium" }, t, summary, detail);
}

function siteWideAbsentCheck(pages: readonly SchemaPage[]): CheckResult | null {
  const nodes = pages.flatMap((p) => p.blocks);
  if (nodes.some((n) => n.types.some((t) => ORGANIZATION_TYPES.has(t) || t === "WebSite"))) return null;
  return check({
    id: "schema-type-site-wide-absent", status: "needs_check", severity: "info",
    summary: `No Organization or WebSite markup was found on ${plural(pages.length, "examined page", "examined pages")}; add it only if it fits this site.`,
    urls: pages.map((p) => p.url), count: pages.length, detail: { pagesExamined: pages.length },
  });
}

function onlyAfterJsCheck(pages: readonly SchemaPage[]): CheckResult | null {
  const t = tally(pages, (p) => (p.renderedOnly === true && p.blocks.length > 0 ? 1 : 0));
  const summary = `Structured data appears only after JavaScript runs ${on(t.urls.length)}; crawlers that skip rendering will not see it.`;
  return fromTally({ id: "schema-only-after-js", status: "needs_check", severity: "low" }, t, summary, {});
}

function microdataRdfaCheck(pages: readonly SchemaPage[]): CheckResult | null {
  const t = tally(pages, (p) => (p.microdata === true || p.rdfa === true ? 1 : 0));
  const summary = `Microdata or RDFa markup was found ${on(t.urls.length)}; this check reads only JSON-LD, so that markup was not validated.`;
  return fromTally({ id: "schema-microdata-or-rdfa-detected", status: "proven", severity: "info" }, t, summary, {
    microdataPages: pages.filter((p) => p.microdata === true).length,
    rdfaPages: pages.filter((p) => p.rdfa === true).length,
  });
}

/** Run every structured-data check over the examined pages. Only findings are returned; no pages gives one not_examined result. */
export function schemaChecks(pages: readonly SchemaPage[]): CheckResult[] {
  if (pages.length === 0) {
    return [check({ id: "schema-not-examined", status: "not_examined", severity: "info", summary: "No pages were examined, so structured data was not checked.", count: 0 })];
  }
  const byId = new Map(NODE_CHECKS.map((spec) => [spec.id, runNodeCheck(spec, pages)] as const));
  const ordered = [
    invalidJsonCheck(pages),
    ...(["schema-missing-context", "schema-missing-type", "schema-relative-url", "schema-placeholder-values", "schema-bad-date", "schema-deprecated-type", "schema-faqpage-info"] as const).map((id) => byId.get(id) ?? null),
    missingRequiredCheck(pages),
    byId.get("schema-too-deep") ?? null,
    siteWideAbsentCheck(pages),
    onlyAfterJsCheck(pages),
    microdataRdfaCheck(pages),
  ];
  return ordered.filter((r): r is CheckResult => r !== null);
}

// ---------------------------------------------------------------- fix kit

export interface OrganizationFacts {
  readonly name?: string;
  readonly url?: string;
  readonly logo?: string;
  readonly sameAs?: readonly string[];
  readonly telephone?: string;
  readonly email?: string;
}

const given = (v: string | undefined): string | null => (v !== undefined && v.trim() !== "" ? v.trim() : null);

/**
 * Organization JSON-LD from facts the owner supplied. Only given fields are emitted; every other field is listed in
 * `unknown` so a human fills it in. Relative url/logo/sameAs values are not emitted (they would fail schema-relative-url).
 */
export function buildOrganizationJsonLd(facts: OrganizationFacts): { jsonld: Record<string, unknown>; unknown: string[] } {
  const jsonld: Record<string, unknown> = { "@context": "https://schema.org", "@type": "Organization" };
  const unknown: string[] = [];
  const put = (key: string, value: string | null, absolute: boolean): void => {
    if (value !== null && (!absolute || isAbsoluteUrl(value))) jsonld[key] = value;
    else unknown.push(key);
  };
  put("name", given(facts.name), false);
  put("url", given(facts.url), true);
  put("logo", given(facts.logo), true);
  const sameAs = (facts.sameAs ?? []).map((s) => s.trim()).filter(isAbsoluteUrl);
  if (sameAs.length > 0) jsonld["sameAs"] = sameAs;
  else unknown.push("sameAs");
  put("telephone", given(facts.telephone), false);
  put("email", given(facts.email), false);
  return { jsonld, unknown };
}
