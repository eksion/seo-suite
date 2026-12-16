import { describe, expect, test } from "bun:test";
import { HREFLANG_CHECK_IDS, hreflangChecks, parseSitemapAlternates, scanHreflang, validateHreflangCode, type HreflangPage } from "../src/core/hreflang.ts";

const EN = "https://site.test/en/";
const FR = "https://site.test/fr/";
const DE = "https://site.test/de/";
const link = (lang: string, href: string): string => `<link rel="alternate" hreflang="${lang}" href="${href}">`;
const html = (...links: string[]): string => `<html><head>${links.join("")}</head><body>x</body></html>`;
const page = (url: string, links: [string, string][], extra: Partial<HreflangPage> = {}): HreflangPage => ({
  url, facts: scanHreflang(html(...links.map(([l, h]) => link(l, h))), url), canonical: url, httpStatus: 200, ...extra,
});
const ids = (r: ReturnType<typeof hreflangChecks>): string[] => r.map((c) => c.id);
const find = (r: ReturnType<typeof hreflangChecks>, id: string) => r.find((c) => c.id === id);
const good = (): HreflangPage[] => [
  page(EN, [["en", EN], ["fr", FR], ["x-default", EN]]),
  page(FR, [["en", EN], ["fr", FR], ["x-default", EN]]),
];

describe("scanHreflang()", () => {
  test("reads hreflang alternates", () => {
    const f = scanHreflang(html(link("en", EN), link("fr", FR)), EN);
    expect(f.entries).toEqual([{ lang: "en", href: EN }, { lang: "fr", href: FR }]);
    expect(f.unusable).toBe(0);
  });
  test("resolves relative hrefs against the page URL", () => {
    const f = scanHreflang(html(link("fr", "/fr/")), EN);
    expect(f.entries[0]?.href).toBe(FR);
  });
  test("ignores alternates without hreflang and links that are not alternate", () => {
    const f = scanHreflang(`<link rel="alternate" href="/feed"><link rel="canonical" hreflang="en" href="/x"><link rel="stylesheet" href="/a.css">`, EN);
    expect(f.entries).toEqual([]);
  });
  test("handles multi-token rel and uppercase attributes", () => {
    const f = scanHreflang(`<LINK REL="Alternate Home" HREFLANG="de" HREF="${DE}">`, EN);
    expect(f.entries).toEqual([{ lang: "de", href: DE }]);
  });
  test("counts unusable entries", () => {
    const f = scanHreflang(html(link("", EN), link("en", "javascript:void(0)"), link("fr", "")), EN);
    expect(f.entries).toEqual([]);
    expect(f.unusable).toBe(3);
  });
  test("html with no hreflang yields empty facts", () => {
    expect(scanHreflang("<html></html>", EN)).toEqual({ entries: [], unusable: 0 });
  });
  test("trims the language code", () => {
    expect(scanHreflang(html(link(" en-GB ", EN)), EN).entries[0]?.lang).toBe("en-GB");
  });
});

describe("validateHreflangCode()", () => {
  test("valid codes", () => {
    for (const c of ["en", "fr", "id", "en-US", "en-GB", "zh-Hans", "zh-Hant-TW", "pt-BR", "x-default"]) expect(validateHreflangCode(c).state).toBe("valid");
  });
  test('"en_US" is invalid with the fix en-US', () => {
    expect(validateHreflangCode("en_US")).toEqual({ state: "invalid", suggestion: "en-US" });
  });
  test('"EN-us" is only wrong case and can be normalised', () => {
    expect(validateHreflangCode("EN-us")).toEqual({ state: "case", suggestion: "en-US" });
  });
  test("x-default in other case is a case issue", () => {
    expect(validateHreflangCode("X-Default")).toEqual({ state: "case", suggestion: "x-default" });
  });
  test("ISO 639-2 and made-up codes are invalid", () => {
    for (const c of ["eng", "xx", "english", "uk-UK", "en-XX", "en-USA", "", "en-", "-US", "en-US-x", "en-Latn-US-1"]) expect(validateHreflangCode(c).state).toBe("invalid");
  });
  test("a bare region is not a language", () => {
    expect(validateHreflangCode("US").state).toBe("invalid");
  });
  test("an unknown script is invalid", () => {
    expect(validateHreflangCode("zh-Xxxx-CN").state).toBe("invalid");
  });
});

describe("hreflangChecks(): clean", () => {
  test("a correct pair yields no findings", () => {
    expect(hreflangChecks(good())).toEqual([]);
  });
  test("no annotations anywhere yields no findings (hreflang is optional)", () => {
    expect(hreflangChecks([page(EN, []), page(FR, [])])).toEqual([]);
  });
  test("every id is documented", () => {
    const pages = [page(EN, [["en_US", EN], ["fr", FR], ["de", DE]], { canonical: "https://site.test/x" }), page(FR, [["fr", FR]], { httpStatus: 404 })];
    for (const c of hreflangChecks(pages)) expect(HREFLANG_CHECK_IDS).toContain(c.id as (typeof HREFLANG_CHECK_IDS)[number]);
  });
});

describe("self reference and return tags", () => {
  test("missing self reference is proven", () => {
    const r = hreflangChecks([page(EN, [["fr", FR], ["de", DE]]), page(FR, [["en", EN], ["fr", FR]])]);
    const c = find(r, "hreflang-missing-self");
    expect(c?.status).toBe("proven");
    expect(c?.urls).toEqual([EN]);
  });
  test("an x-default entry that points to the page counts as a self reference (language pickers)", () => {
    const r = hreflangChecks([page(EN, [["fr", FR], ["x-default", EN]]), page(FR, [["en", EN], ["fr", FR]])]);
    expect(find(r, "hreflang-missing-self")).toBeUndefined();
  });
  test("self reference is matched after normalisation (fragment, default port)", () => {
    const r = hreflangChecks([page(EN, [["en", "https://site.test:443/en/#top"], ["fr", FR], ["x-default", EN]]), page(FR, [["en", EN], ["fr", FR]])]);
    expect(find(r, "hreflang-missing-self")).toBeUndefined();
  });
  test("missing return tag when both pages were crawled", () => {
    const r = hreflangChecks([page(EN, [["en", EN], ["fr", FR], ["x-default", EN]]), page(FR, [["fr", FR]])]);
    const c = find(r, "hreflang-missing-return-tag");
    expect(c?.status).toBe("proven");
    expect(c?.urls).toEqual([FR]);
    expect(c?.detail?.["pairs"]).toBe(1);
  });
  test("no return-tag claim when the target page was not crawled", () => {
    const r = hreflangChecks([page(EN, [["en", EN], ["fr", FR], ["x-default", EN]])]);
    expect(find(r, "hreflang-missing-return-tag")).toBeUndefined();
  });
  test("a target with no hreflang at all lacks a return tag", () => {
    const r = hreflangChecks([page(EN, [["en", EN], ["fr", FR], ["x-default", EN]]), page(FR, [])]);
    expect(find(r, "hreflang-missing-return-tag")?.count).toBe(1);
  });
  test("a page that is not a 200 is reported as non-200, not as missing return tag", () => {
    const r = hreflangChecks([page(EN, [["en", EN], ["fr", FR], ["x-default", EN]]), page(FR, [], { httpStatus: 404 })]);
    expect(find(r, "hreflang-missing-return-tag")).toBeUndefined();
    expect(find(r, "hreflang-points-to-non-200")).toBeDefined();
  });
});

describe("invalid codes", () => {
  test('"en_US" is a proven invalid code', () => {
    const r = hreflangChecks([page(EN, [["en_US", EN], ["fr", FR], ["x-default", EN]]), page(FR, [["en_US", EN], ["fr", FR]])]);
    const c = find(r, "hreflang-invalid-code");
    expect(c?.status).toBe("proven");
    expect(c?.detail?.["codes"]).toBe("en_US");
  });
  test('"EN-us" alone is needs_check and low', () => {
    const r = hreflangChecks([page(EN, [["EN-us", EN], ["fr", FR], ["x-default", EN]]), page(FR, [["EN-us", EN], ["fr", FR]])]);
    const c = find(r, "hreflang-invalid-code");
    expect(c?.status).toBe("needs_check");
    expect(c?.severity).toBe("low");
    expect(c?.detail?.["caseOnly"]).toBe(2);
  });
  test("invalid wins over case-only in the same result", () => {
    const r = hreflangChecks([page(EN, [["en", EN], ["EN-us", "https://site.test/us/"], ["eng", FR], ["x-default", EN]])]);
    const c = find(r, "hreflang-invalid-code");
    expect(c?.status).toBe("proven");
    expect(c?.detail?.["invalid"]).toBe(1);
    expect(c?.detail?.["caseOnly"]).toBe(1);
  });
});

describe("x-default", () => {
  test("missing x-default with 2+ languages is needs_check", () => {
    const r = hreflangChecks([page(EN, [["en", EN], ["fr", FR]]), page(FR, [["en", EN], ["fr", FR]])]);
    const c = find(r, "hreflang-missing-x-default");
    expect(c?.status).toBe("needs_check");
    expect(c?.count).toBe(2);
  });
  test("a single language does not need x-default", () => {
    expect(find(hreflangChecks([page(EN, [["en", EN]])]), "hreflang-missing-x-default")).toBeUndefined();
  });
  test("X-DEFAULT in other case counts as present", () => {
    const r = hreflangChecks([page(EN, [["en", EN], ["fr", FR], ["X-Default", EN]]), page(FR, [["en", EN], ["fr", FR], ["X-Default", EN]])]);
    expect(find(r, "hreflang-missing-x-default")).toBeUndefined();
  });
});

describe("targets", () => {
  test("target answering 404 is proven non-200", () => {
    const pages = good();
    pages[1] = page(FR, [["en", EN], ["fr", FR], ["x-default", EN]], { httpStatus: 404 });
    const c = find(hreflangChecks(pages), "hreflang-points-to-non-200");
    expect(c?.status).toBe("proven");
    expect(c?.urls).toEqual([FR]);
    expect(c?.detail?.["sourcePages"]).toBe(2);
  });
  test("a target that redirects (3xx final status) is non-200", () => {
    const pages = good();
    pages[1] = page(FR, [["en", EN], ["fr", FR], ["x-default", EN]], { httpStatus: 301 });
    expect(find(hreflangChecks(pages), "hreflang-points-to-non-200")).toBeDefined();
  });
  test("a target with unknown status is not accused", () => {
    const pages = good();
    pages[1] = page(FR, [["en", EN], ["fr", FR], ["x-default", EN]], { httpStatus: null });
    expect(find(hreflangChecks(pages), "hreflang-points-to-non-200")).toBeUndefined();
  });
  test("target with noindex is flagged", () => {
    const pages = good();
    pages[1] = page(FR, [["en", EN], ["fr", FR], ["x-default", EN]], { noindex: true });
    expect(find(hreflangChecks(pages), "hreflang-points-to-noindex")?.urls).toEqual([FR]);
  });
  test("canonical that differs from the hreflang URL is flagged", () => {
    const pages = good();
    pages[1] = page(FR, [["en", EN], ["fr", FR], ["x-default", EN]], { canonical: "https://site.test/fr-other/" });
    const c = find(hreflangChecks(pages), "hreflang-canonical-mismatch");
    expect(c?.urls).toEqual([FR]);
  });
  test("a relative canonical equal to the URL is not a mismatch", () => {
    const pages = good();
    pages[1] = page(FR, [["en", EN], ["fr", FR], ["x-default", EN]], { canonical: "/fr/" });
    expect(find(hreflangChecks(pages), "hreflang-canonical-mismatch")).toBeUndefined();
  });
  test("a target without canonical is not a mismatch", () => {
    const pages = good();
    pages[1] = page(FR, [["en", EN], ["fr", FR], ["x-default", EN]], { canonical: null });
    expect(find(hreflangChecks(pages), "hreflang-canonical-mismatch")).toBeUndefined();
  });
});

describe("duplicate language", () => {
  test("same code for two URLs is flagged", () => {
    const r = hreflangChecks([page(EN, [["en", EN], ["fr", FR], ["fr", "https://site.test/fr-2/"], ["x-default", EN]])]);
    expect(find(r, "hreflang-duplicate-language")?.urls).toEqual([EN]);
  });
  test("same code in different case with different URLs is a duplicate", () => {
    const r = hreflangChecks([page(EN, [["en-US", EN], ["EN-us", "https://site.test/us/"]])]);
    expect(find(r, "hreflang-duplicate-language")).toBeDefined();
  });
  test("the same code listed twice for the same URL is not a duplicate", () => {
    const r = hreflangChecks([page(EN, [["en", EN], ["en", EN]])]);
    expect(find(r, "hreflang-duplicate-language")).toBeUndefined();
  });
});

describe("sitemap hreflang", () => {
  const xml = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url><loc>${EN}</loc>
    <xhtml:link rel="alternate" hreflang="en" href="${EN}"/>
    <xhtml:link rel="alternate" hreflang="fr" href="${FR}"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="${EN}"/></url>
  <url><loc>${FR}</loc>
    <xhtml:link rel="alternate" hreflang="en" href="${EN}"/>
    <xhtml:link rel="alternate" hreflang="fr" href="${FR}"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="${EN}"/></url>
</urlset>`;
  test("parseSitemapAlternates reads xhtml:link entries per loc", () => {
    const m = parseSitemapAlternates(xml);
    expect(m.size).toBe(2);
    expect(m.get(EN)).toEqual([{ lang: "en", href: EN }, { lang: "fr", href: FR }, { lang: "x-default", href: EN }]);
  });
  test("handles attribute order, single quotes and entities", () => {
    const x = `<urlset><url><loc>${EN}</loc><xhtml:link href='${FR}?a=1&amp;b=2' hreflang='fr' rel='alternate'/></url></urlset>`;
    expect(parseSitemapAlternates(x).get(EN)).toEqual([{ lang: "fr", href: "https://site.test/fr/?a=1&b=2" }]);
  });
  test("ignores links that are not alternate or lack hreflang", () => {
    const x = `<urlset><url><loc>${EN}</loc><xhtml:link rel="canonical" hreflang="en" href="${EN}"/><xhtml:link rel="alternate" href="${FR}"/></url></urlset>`;
    expect(parseSitemapAlternates(x).size).toBe(0);
  });
  test("sitemap-only hreflang is valid: pages with no HTML tags give no findings", () => {
    const pages = [page(EN, []), page(FR, [])];
    expect(hreflangChecks(pages, parseSitemapAlternates(xml))).toEqual([]);
  });
  test("sitemap-only hreflang is still validated (missing x-default)", () => {
    const x = xml.replaceAll(/<xhtml:link[^>]*x-default[^>]*\/>/g, "");
    const r = hreflangChecks([page(EN, []), page(FR, [])], parseSitemapAlternates(x));
    expect(ids(r)).toEqual(["hreflang-missing-x-default"]);
  });
  test("sitemap-only: a missing return entry is found", () => {
    const x = `<urlset><url><loc>${EN}</loc><xhtml:link rel="alternate" hreflang="en" href="${EN}"/><xhtml:link rel="alternate" hreflang="fr" href="${FR}"/></url>
      <url><loc>${FR}</loc><xhtml:link rel="alternate" hreflang="fr" href="${FR}"/></url></urlset>`;
    expect(find(hreflangChecks([page(EN, []), page(FR, [])], parseSitemapAlternates(x)), "hreflang-missing-return-tag")).toBeDefined();
  });
  test("sitemap entries for pages that were not crawled are still validated (self check)", () => {
    const x = `<urlset><url><loc>${EN}</loc><xhtml:link rel="alternate" hreflang="fr" href="${FR}"/></url></urlset>`;
    expect(find(hreflangChecks([], parseSitemapAlternates(x)), "hreflang-missing-self")?.urls).toEqual([EN]);
  });
  test("HTML and sitemap that agree produce no disagreement", () => {
    expect(hreflangChecks(good(), parseSitemapAlternates(xml))).toEqual([]);
  });
  test("HTML and sitemap that differ are flagged as needs_check", () => {
    const x = xml.replace(`hreflang="fr" href="${FR}"/>`, `hreflang="de" href="${DE}"/>`);
    const c = find(hreflangChecks(good(), parseSitemapAlternates(x)), "hreflang-in-html-and-sitemap-disagree");
    expect(c?.status).toBe("needs_check");
    expect(c?.urls).toContain(EN);
  });
  test("HTML wins over the sitemap for the other checks", () => {
    const x = xml.replaceAll("x-default", "xx");
    expect(find(hreflangChecks(good(), parseSitemapAlternates(x)), "hreflang-invalid-code")).toBeUndefined();
  });
  test("a sitemap Map built by the caller works too", () => {
    const m = new Map([[EN, [{ lang: "en", href: EN }, { lang: "fr", href: FR }, { lang: "x-default", href: EN }]], [FR, [{ lang: "en", href: EN }, { lang: "fr", href: FR }, { lang: "x-default", href: EN }]]]);
    expect(hreflangChecks([page(EN, []), page(FR, [])], m)).toEqual([]);
  });
});

describe("result hygiene", () => {
  test("results never carry more than 10 example URLs but count everything", () => {
    const pages = Array.from({ length: 15 }, (_, i) => page(`https://site.test/p${i}/`, [["en", "https://site.test/elsewhere/"], ["fr", "https://site.test/f/"]]));
    const c = find(hreflangChecks(pages), "hreflang-missing-self");
    expect(c?.urls.length).toBe(10);
    expect(c?.count).toBe(15);
  });
  test("ids are stable and unique", () => {
    expect(new Set(HREFLANG_CHECK_IDS).size).toBe(HREFLANG_CHECK_IDS.length);
    expect(HREFLANG_CHECK_IDS.length).toBe(9);
  });
});
