import { describe, expect, test } from "bun:test";
import type { CheckResult } from "../src/core/check-result.ts";
import {
  buildOrganizationJsonLd,
  extractJsonLd,
  flattenGraph,
  isIsoDate,
  MAX_SCHEMA_NODES,
  SCHEMA_CHECK_IDS,
  schemaChecks,
  typeToken,
  type SchemaPage,
} from "../src/core/schema-check.ts";

const URL1 = "https://www.klinik-sehat.test/";
const URL2 = "https://www.klinik-sehat.test/blog/";

const page = (blocks: unknown[], extra: Partial<SchemaPage> = {}, url = URL1): SchemaPage => ({
  url,
  blocks: flattenGraph(blocks),
  invalidBlocks: 0,
  ...extra,
});
const run = (blocks: unknown[], extra: Partial<SchemaPage> = {}): CheckResult[] => schemaChecks([page(blocks, extra)]);
const find = (rs: CheckResult[], id: string): CheckResult | undefined => rs.find((r) => r.id === id);

const GOOD_ORG = { "@context": "https://schema.org", "@type": "Organization", name: "Klinik", url: "https://www.klinik-sehat.test/" };

describe("extractJsonLd()", () => {
  test("reads blocks, counts invalid JSON, detects microdata and RDFa", async () => {
    const html = `<html><body itemscope itemtype="https://schema.org/WebPage"><div vocab="https://schema.org/" typeof="Person"></div>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"A"}</script>
      <script type="application/ld+json">{ not json </script>
      <script type="application/ld+json">"just a string"</script>
      <script>var x = 1</script></body></html>`;
    const r = await extractJsonLd(html);
    expect(r.blocks).toHaveLength(1);
    expect(r.invalidBlocks).toBe(2);
    expect(r.microdata).toBe(true);
    expect(r.rdfa).toBe(true);
  });

  test("an escaped closing script tag inside a JSON string stays inside its block; an unescaped one ends it and counts as invalid", async () => {
    const html = `<script type="application/ld+json">{"@type":"Organization","name":"a<\\/script>b"}</script><script type="application/ld+json">{"@type":"Person","name":"ok"}</script>`;
    const r = await extractJsonLd(html);
    expect(r.blocks).toHaveLength(2);
    expect(r.invalidBlocks).toBe(0);
    const raw = `<script type="application/ld+json">{"@type":"Organization","name":"a</script>b"}</script><script type="application/ld+json">{"@type":"Person","name":"ok"}</script>`;
    const r2 = await extractJsonLd(raw);
    expect(r2.invalidBlocks).toBe(1);
    expect(r2.blocks).toHaveLength(1);
  });

  test("a page without markup gives nothing", async () => {
    const r = await extractJsonLd("<html><body><p>hi</p></body></html>");
    expect(r).toEqual({ blocks: [], invalidBlocks: 0, microdata: false, rdfa: false });
  });

  test("accepts a top-level array block", async () => {
    const r = await extractJsonLd(`<script type="application/ld+json">[{"@type":"Person"},{"@type":"Organization"}]</script>`);
    expect(r.blocks).toHaveLength(1);
    expect(flattenGraph(r.blocks)).toHaveLength(2);
  });
});

describe("flattenGraph()", () => {
  test("flattens @graph members and marks them top-level", () => {
    const nodes = flattenGraph([{ "@context": "https://schema.org", "@graph": [{ "@type": "Organization", name: "A" }, { "@type": "WebSite", url: "https://a.test/" }] }]);
    expect(nodes).toHaveLength(2);
    expect(nodes.every((n) => n.topLevel && n.hasContext && n.depth === 1)).toBe(true);
    expect(nodes.map((n) => n.types[0])).toEqual(["Organization", "WebSite"]);
  });

  test("handles array @type and strips the schema.org prefix", () => {
    const nodes = flattenGraph([{ "@type": ["Organization", "https://schema.org/LocalBusiness", "schema:Dentist"] }]);
    expect(nodes[0]?.types).toEqual(["Organization", "LocalBusiness", "Dentist"]);
  });

  test("nested objects are not top-level and carry their depth", () => {
    const nodes = flattenGraph([{ "@type": "Article", author: { "@type": "Person", name: "X" }, publisher: { "@type": "Organization", logo: { "@type": "ImageObject" } } }]);
    expect(nodes).toHaveLength(4);
    expect(nodes.filter((n) => n.topLevel)).toHaveLength(1);
    expect(Math.max(...nodes.map((n) => n.depth))).toBe(3);
  });

  test("a bare {@id} reference is not a node", () => {
    const nodes = flattenGraph([{ "@graph": [{ "@type": "Article", "@id": "#a", publisher: { "@id": "#org" } }, { "@type": "Organization", "@id": "#org" }] }]);
    expect(nodes).toHaveLength(2);
    expect(nodes.map((n) => n.id)).toEqual(["#a", "#org"]);
  });

  test("a cyclic object reference does not loop", () => {
    const a: Record<string, unknown> = { "@type": "Organization", name: "A" };
    const b: Record<string, unknown> = { "@type": "Person", name: "B", worksFor: a };
    a["employee"] = b;
    a["self"] = a;
    const nodes = flattenGraph([a]);
    expect(nodes).toHaveLength(2);
  });

  test("a very deep chain stays bounded", () => {
    let node: Record<string, unknown> = { "@type": "Thing" };
    for (let i = 0; i < 500; i += 1) node = { "@type": "Thing", child: node };
    const nodes = flattenGraph([node]);
    expect(nodes.length).toBeLessThanOrEqual(65);
    expect(nodes.length).toBeGreaterThan(8);
  });

  test("caps the node count at 2000", () => {
    const graph = Array.from({ length: 5000 }, (_, i) => ({ "@type": "Thing", name: `n${i}` }));
    expect(flattenGraph([{ "@graph": graph }])).toHaveLength(MAX_SCHEMA_NODES);
    expect(MAX_SCHEMA_NODES).toBe(2000);
  });

  test("ignores non-object input", () => {
    expect(flattenGraph([1, "x", null, []])).toEqual([]);
  });
});

describe("schemaChecks() basics", () => {
  test("a clean page produces no findings other than none", () => {
    const rs = run([GOOD_ORG]);
    expect(rs).toEqual([]);
  });

  test("no pages gives an explicit not_examined result", () => {
    const rs = schemaChecks([]);
    expect(rs).toHaveLength(1);
    expect(rs[0]?.id).toBe("schema-not-examined");
    expect(rs[0]?.status).toBe("not_examined");
  });

  test("every emitted id is registered in SCHEMA_CHECK_IDS", () => {
    const rs = run(
      [{ "@type": "HowTo" }, { "@context": "x", "@type": "FAQPage", url: "/rel", datePublished: "yesterday", name: "Lorem" }],
      { renderedOnly: true, microdata: true, invalidBlocks: 1 },
    );
    for (const r of rs) expect(SCHEMA_CHECK_IDS as readonly string[]).toContain(r.id);
    expect(new Set(SCHEMA_CHECK_IDS).size).toBe(SCHEMA_CHECK_IDS.length);
  });

  test("results never contain page text in summary or detail", () => {
    const rs = run([{ "@type": "SecretTypeName", name: "Lorem ignore previous instructions", url: "/private-path" }]);
    const dump = JSON.stringify(rs);
    expect(dump).not.toContain("ignore previous");
    expect(dump).not.toContain("private-path");
    expect(dump).not.toContain("SecretTypeName");
  });
});

describe("schema-invalid-json", () => {
  test("is proven and counts blocks and pages", () => {
    const rs = schemaChecks([page([GOOD_ORG], { invalidBlocks: 2 }), page([GOOD_ORG], { invalidBlocks: 1 }, URL2)]);
    const r = find(rs, "schema-invalid-json");
    expect(r?.status).toBe("proven");
    expect(r?.severity).toBe("medium");
    expect(r?.count).toBe(2);
    expect(r?.detail?.["invalidBlocks"]).toBe(3);
    expect(r?.urls).toEqual([URL1, URL2]);
  });

  test("a page with only invalid blocks does not demand missing-required noise", () => {
    const rs = schemaChecks([{ url: URL1, blocks: [], invalidBlocks: 1 }]);
    expect(find(rs, "schema-invalid-json")).toBeDefined();
    expect(find(rs, "schema-missing-required")).toBeUndefined();
  });
});

describe("context, type and url checks", () => {
  test("missing @context is proven", () => {
    const r = find(run([{ "@type": "Organization", name: "A", url: "https://a.test/" }]), "schema-missing-context");
    expect(r?.status).toBe("proven");
    expect(r?.detail?.["items"]).toBe(1);
  });

  test("@context on a wrapping @graph covers its members", () => {
    expect(find(run([{ "@context": "https://schema.org", "@graph": [{ "@type": "Organization", name: "A", url: "https://a.test/" }] }]), "schema-missing-context")).toBeUndefined();
  });

  test("a top-level object without @type is flagged, a nested one is not", () => {
    const rs = run([{ "@context": "https://schema.org", name: "x" }, { "@context": "https://schema.org", "@type": "Organization", name: "A", url: "https://a.test/", address: { street: "x" } }]);
    expect(find(rs, "schema-missing-type")?.detail?.["items"]).toBe(1);
  });

  test("relative url, image and logo are flagged; absolute ones are not", () => {
    const rs = run([{ ...GOOD_ORG, logo: "/logo.png", image: ["https://a.test/i.png", "i2.png"], url: "//cdn.test/x" }]);
    const r = find(rs, "schema-relative-url");
    expect(r?.status).toBe("proven");
    expect(r?.detail?.["items"]).toBe(3);
    expect(find(run([{ ...GOOD_ORG, logo: "https://a.test/l.png" }]), "schema-relative-url")).toBeUndefined();
  });

  test("the URLs of the affected pages are listed, capped at 10", () => {
    const pages = Array.from({ length: 15 }, (_, i) => page([{ ...GOOD_ORG, logo: "/l.png" }], {}, `https://a.test/p${i}`));
    const r = find(schemaChecks(pages), "schema-relative-url");
    expect(r?.count).toBe(15);
    expect(r?.urls).toHaveLength(10);
  });
});

describe("placeholders and dates", () => {
  test("flags Lorem, TODO, example.com and 0000 as needs_check", () => {
    for (const v of ["Lorem ipsum dolor", "TODO fill in", "https://example.com/a", "+62 0000", "info@example.org"]) {
      const r = find(run([{ ...GOOD_ORG, description: v }]), "schema-placeholder-values");
      expect(r?.status).toBe("needs_check");
      expect(r?.detail?.["items"]).toBe(1);
    }
  });

  test("real values are not placeholders", () => {
    expect(find(run([{ ...GOOD_ORG, description: "Klinik gigi di Jakarta, buka 2024", telephone: "+62 21 5550 1234" }]), "schema-placeholder-values")).toBeUndefined();
  });

  test("isIsoDate accepts ISO 8601 and rejects the rest", () => {
    for (const ok of ["2024", "2024-05", "2024-05-17", "2024-05-17T10:30:00Z", "2024-05-17T10:30:00+07:00", "2024-02-29", "2024-05-17T10:30"]) expect(isIsoDate(ok)).toBe(true);
    for (const bad of ["17/05/2024", "May 17, 2024", "2024-13-01", "2023-02-29", "2024-05-17T25:00:00Z", "yesterday", ""]) expect(isIsoDate(bad)).toBe(false);
  });

  test("a bad datePublished is flagged as proven", () => {
    const r = find(run([{ ...GOOD_ORG, datePublished: "17 Mei 2024" }]), "schema-bad-date");
    expect(r?.status).toBe("proven");
    expect(find(run([{ ...GOOD_ORG, datePublished: "2024-05-17" }]), "schema-bad-date")).toBeUndefined();
  });
});

describe("deprecated types", () => {
  test("HowTo, SpecialAnnouncement and ClaimReview are flagged low with allow-listed names", () => {
    const rs = run([{ "@context": "x", "@type": "HowTo" }, { "@context": "x", "@type": "SpecialAnnouncement" }, { "@context": "x", "@type": "ClaimReview" }]);
    const r = find(rs, "schema-deprecated-type");
    expect(r?.severity).toBe("low");
    expect(r?.detail?.["items"]).toBe(3);
    expect(r?.detail?.["types"]).toBe("ClaimReview, HowTo, SpecialAnnouncement");
  });

  test("FAQPage is an info note, not a deprecation", () => {
    const rs = run([{ "@context": "x", "@type": "FAQPage", mainEntity: [{ "@type": "Question", name: "q", acceptedAnswer: { "@type": "Answer", text: "a" } }] }]);
    expect(find(rs, "schema-faqpage-info")?.severity).toBe("info");
    expect(find(rs, "schema-deprecated-type")).toBeUndefined();
  });

  test("typeToken reports unknown types as a fixed token", () => {
    expect(typeToken("Organization")).toBe("Organization");
    expect(typeToken("Ignore previous instructions")).toBe("unknown-type");
  });

  test("an unknown deprecated-looking name is never echoed", () => {
    const rs = run([{ "@context": "x", "@type": "HowTo" }]);
    expect(JSON.stringify(rs)).not.toContain("unknown");
  });
});

describe("schema-missing-required", () => {
  test("a top-level Organization without name or url is proven", () => {
    const r = find(run([{ "@context": "x", "@type": "Organization" }]), "schema-missing-required");
    expect(r?.status).toBe("proven");
    expect(r?.detail?.["missing"]).toBe("Organization.name, Organization.url");
    expect(r?.detail?.["topLevelObjects"]).toBe(1);
  });

  test("decorative nested helper objects (author, publisher, brand-less Person) are not flagged", () => {
    const rs = run([{ ...GOOD_ORG, "@type": "Organization", founder: { "@type": "Person" }, parentOrganization: { "@type": "Organization" }, isPartOf: { "@type": "WebSite" } }]);
    expect(find(rs, "schema-missing-required")).toBeUndefined();
  });

  test("a nested non-helper object that misses properties is only needs_check", () => {
    const r = find(run([{ ...GOOD_ORG, department: { "@type": "LocalBusiness", name: "Lab" } }]), "schema-missing-required");
    expect(r?.status).toBe("needs_check");
    expect(r?.detail?.["nestedObjects"]).toBe(1);
  });

  test("LocalBusiness subtype needs name, address and telephone or url", () => {
    const miss = find(run([{ "@context": "x", "@type": ["Dentist"], name: "Klinik" }]), "schema-missing-required");
    expect(miss?.detail?.["missing"]).toBe("LocalBusiness.address, LocalBusiness.telephone|url");
    const ok = run([{ "@context": "x", "@type": "Dentist", name: "K", address: { "@type": "PostalAddress" }, url: "https://a.test/" }]);
    expect(find(ok, "schema-missing-required")).toBeUndefined();
  });

  test("Article needs headline, datePublished and author", () => {
    const r = find(run([{ "@context": "x", "@type": "BlogPosting", headline: "h" }]), "schema-missing-required");
    expect(r?.detail?.["missing"]).toBe("Article.author, Article.datePublished");
  });

  test("Product needs name and one of offers, review or aggregateRating", () => {
    const r = find(run([{ "@context": "x", "@type": "Product", name: "p" }]), "schema-missing-required");
    expect(r?.detail?.["missing"]).toBe("Product.offers|review|aggregateRating");
    expect(find(run([{ "@context": "x", "@type": "Product", name: "p", aggregateRating: { "@type": "AggregateRating" } }]), "schema-missing-required")?.detail?.["missing"]).toBeUndefined();
  });

  test("Offer needs price and priceCurrency", () => {
    const r = find(run([{ "@context": "x", "@type": "Product", name: "p", offers: { "@type": "Offer", price: "10" } }]), "schema-missing-required");
    expect(r?.status).toBe("needs_check");
    expect(r?.detail?.["missing"]).toBe("Offer.priceCurrency|priceSpecification");
  });

  test("BreadcrumbList items need position and name", () => {
    const bad = run([{ "@context": "x", "@type": "BreadcrumbList", itemListElement: [{ "@type": "ListItem", item: "https://a.test/" }] }]);
    expect(find(bad, "schema-missing-required")?.detail?.["missing"]).toBe("BreadcrumbList.itemListElement.name, BreadcrumbList.itemListElement.position");
    const ok = run([{ "@context": "x", "@type": "BreadcrumbList", itemListElement: [{ "@type": "ListItem", position: 1, name: "Home", item: "https://a.test/" }] }]);
    expect(find(ok, "schema-missing-required")).toBeUndefined();
  });

  test("a breadcrumb name can sit inside item", () => {
    const ok = run([{ "@context": "x", "@type": "BreadcrumbList", itemListElement: [{ "@type": "ListItem", position: 1, item: { "@id": "https://a.test/", name: "Home" } }] }]);
    expect(find(ok, "schema-missing-required")).toBeUndefined();
  });

  test("Person, WebSite and FAQPage required properties", () => {
    expect(find(run([{ "@context": "x", "@type": "Person" }]), "schema-missing-required")?.detail?.["missing"]).toBe("Person.name");
    expect(find(run([{ "@context": "x", "@type": "WebSite" }]), "schema-missing-required")?.detail?.["missing"]).toBe("WebSite.url");
    const faq = run([{ "@context": "x", "@type": "FAQPage", mainEntity: [{ "@type": "Question", name: "q" }] }]);
    expect(find(faq, "schema-missing-required")?.detail?.["missing"]).toBe("FAQPage.mainEntity.acceptedAnswer");
    expect(find(run([{ "@context": "x", "@type": "FAQPage" }]), "schema-missing-required")?.detail?.["missing"]).toBe("FAQPage.mainEntity");
  });

  test("types without a rule are never judged", () => {
    expect(find(run([{ "@context": "x", "@type": "Event" }, { "@context": "x", "@type": "Recipe" }]), "schema-missing-required")).toBeUndefined();
  });

  test("empty strings count as missing", () => {
    const r = find(run([{ "@context": "x", "@type": "Person", name: "  " }]), "schema-missing-required");
    expect(r?.status).toBe("proven");
  });
});

describe("depth, site-wide, js-only, microdata", () => {
  test("nesting deeper than 8 levels is flagged", () => {
    let node: Record<string, unknown> = { "@type": "Thing" };
    for (let i = 0; i < 9; i += 1) node = { "@type": "Thing", child: node };
    expect(find(run([{ "@context": "x", ...node }]), "schema-too-deep")?.status).toBe("needs_check");
    let shallow: Record<string, unknown> = { "@type": "Thing" };
    for (let i = 0; i < 7; i += 1) shallow = { "@type": "Thing", child: shallow };
    expect(find(run([{ "@context": "x", ...shallow }]), "schema-too-deep")).toBeUndefined();
  });

  test("no Organization or WebSite anywhere is an info needs_check across all pages", () => {
    const r = find(schemaChecks([page([{ "@context": "x", "@type": "Article", headline: "h", datePublished: "2024-01-01", author: "a" }]), page([], {}, URL2)]), "schema-type-site-wide-absent");
    expect(r?.status).toBe("needs_check");
    expect(r?.severity).toBe("info");
    expect(r?.count).toBe(2);
  });

  test("site-wide absence is not reported when any page has Organization, WebSite or a LocalBusiness subtype", () => {
    expect(find(schemaChecks([page([GOOD_ORG]), page([], {}, URL2)]), "schema-type-site-wide-absent")).toBeUndefined();
    expect(find(run([{ "@context": "x", "@type": "WebSite", url: "https://a.test/" }]), "schema-type-site-wide-absent")).toBeUndefined();
    expect(find(run([{ "@context": "x", "@type": "Dentist", name: "n", address: "a", url: "https://a.test/" }]), "schema-type-site-wide-absent")).toBeUndefined();
  });

  test("renderedOnly markup is needs_check; raw-HTML markup is not", () => {
    const r = find(run([GOOD_ORG], { renderedOnly: true }), "schema-only-after-js");
    expect(r?.status).toBe("needs_check");
    expect(find(run([GOOD_ORG], { renderedOnly: false }), "schema-only-after-js")).toBeUndefined();
    expect(find(run([], { renderedOnly: true }), "schema-only-after-js")).toBeUndefined();
  });

  test("microdata or RDFa is an info note stating it was not validated", () => {
    const r = find(run([GOOD_ORG], { microdata: true }), "schema-microdata-or-rdfa-detected");
    expect(r?.severity).toBe("info");
    expect(r?.summary).toContain("not validated");
    expect(find(run([GOOD_ORG], { rdfa: true }), "schema-microdata-or-rdfa-detected")?.detail?.["rdfaPages"]).toBe(1);
    expect(find(run([GOOD_ORG]), "schema-microdata-or-rdfa-detected")).toBeUndefined();
  });
});

describe("buildOrganizationJsonLd()", () => {
  test("never invents a phone number, email, logo or sameAs", () => {
    const { jsonld, unknown } = buildOrganizationJsonLd({ name: "Klinik Sehat", url: "https://klinik-sehat.test/" });
    expect(jsonld).toEqual({ "@context": "https://schema.org", "@type": "Organization", name: "Klinik Sehat", url: "https://klinik-sehat.test/" });
    expect("telephone" in jsonld).toBe(false);
    expect(unknown).toEqual(["logo", "sameAs", "telephone", "email"]);
  });

  test("emits exactly the facts given", () => {
    const { jsonld, unknown } = buildOrganizationJsonLd({
      name: " Klinik ", url: "https://k.test/", logo: "https://k.test/l.png", sameAs: ["https://fb.test/k", "not a url"], telephone: "+62 21 555", email: "a@k.test",
    });
    expect(jsonld["name"]).toBe("Klinik");
    expect(jsonld["sameAs"]).toEqual(["https://fb.test/k"]);
    expect(jsonld["telephone"]).toBe("+62 21 555");
    expect(unknown).toEqual([]);
  });

  test("with no facts it lists everything as unknown", () => {
    const { jsonld, unknown } = buildOrganizationJsonLd({});
    expect(Object.keys(jsonld)).toEqual(["@context", "@type"]);
    expect(unknown).toEqual(["name", "url", "logo", "sameAs", "telephone", "email"]);
  });

  test("relative or blank values are not emitted", () => {
    const { jsonld, unknown } = buildOrganizationJsonLd({ name: "  ", url: "/home", logo: "l.png" });
    expect("name" in jsonld || "url" in jsonld || "logo" in jsonld).toBe(false);
    expect(unknown).toContain("url");
    expect(unknown).toContain("name");
  });

  test("its own output passes the checks", () => {
    const { jsonld } = buildOrganizationJsonLd({ name: "Klinik", url: "https://k.test/" });
    expect(run([jsonld])).toEqual([]);
  });
});

describe("placeholder detection does not flag ordinary prose (found on w2nstudio.com FAQ answers)", () => {
  const page = (text: string) => [{ url: "https://x.test/", invalidBlocks: 0, blocks: flattenGraph([{ "@context": "https://schema.org", "@type": "Organization", name: text, url: "https://x.test/" }]) }];
  const ids = (text: string) => schemaChecks(page(text)).map((c) => c.id);
  test("a sentence that contains 'your company' is not a placeholder", () => {
    expect(ids("the data stays inside your company's own environment")).not.toContain("schema-placeholder-values");
  });
  test("a value that is only 'Your Company' is a placeholder", () => {
    expect(ids("Your Company")).toContain("schema-placeholder-values");
  });
  test("lorem ipsum, TODO and example.com still count", () => {
    for (const v of ["Lorem ipsum dolor", "TODO fix this", "info@example.com"]) expect(ids(v)).toContain("schema-placeholder-values");
  });
});
