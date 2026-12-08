import { describe, expect, test } from "bun:test";
import { parseSitemap } from "../src/core/sitemap.ts";

describe("parseSitemap()", () => {
  test("reads a urlset with lastmod", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://klinik.test/</loc><lastmod>2026-11-01</lastmod></url>
  <url><loc>https://klinik.test/layanan/</loc></url>
</urlset>`;
    const r = parseSitemap(xml);
    expect(r.kind).toBe("urlset");
    expect(r.urls).toEqual([
      { loc: "https://klinik.test/", lastmod: "2026-11-01" },
      { loc: "https://klinik.test/layanan/", lastmod: null },
    ]);
    expect(r.sitemaps).toEqual([]);
  });

  test("reads a sitemap index", () => {
    const xml = `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>https://klinik.test/post-sitemap.xml</loc><lastmod>2026-12-01T10:00:00+07:00</lastmod></sitemap>
  <sitemap><loc>https://klinik.test/page-sitemap.xml</loc></sitemap>
</sitemapindex>`;
    const r = parseSitemap(xml);
    expect(r.kind).toBe("sitemapindex");
    expect(r.sitemaps.map((s) => s.loc)).toEqual(["https://klinik.test/post-sitemap.xml", "https://klinik.test/page-sitemap.xml"]);
    expect(r.urls).toEqual([]);
  });

  test("decodes entities and CDATA in loc, and handles namespace prefixes", () => {
    const xml = `<s:urlset xmlns:s="http://www.sitemaps.org/schemas/sitemap/0.9">
  <s:url><s:loc>https://klinik.test/?a=1&amp;b=2</s:loc></s:url>
  <s:url><s:loc><![CDATA[https://klinik.test/cari?q=gigi&kota=yogya]]></s:loc></s:url>
</s:urlset>`;
    const r = parseSitemap(xml);
    expect(r.urls.map((u) => u.loc)).toEqual(["https://klinik.test/?a=1&b=2", "https://klinik.test/cari?q=gigi&kota=yogya"]);
  });

  test("ignores image and video extension blocks inside a url entry", () => {
    const xml = `<urlset><url><loc>https://klinik.test/a</loc><image:image><image:loc>https://cdn.test/x.jpg</image:loc></image:image></url></urlset>`;
    expect(parseSitemap(xml).urls.map((u) => u.loc)).toEqual(["https://klinik.test/a"]);
  });

  test("skips non-http and missing loc values and counts them", () => {
    const xml = `<urlset><url><loc>javascript:alert(1)</loc></url><url><loc>/relative</loc></url><url><lastmod>2026</lastmod></url><url><loc>ftp://x.test/</loc></url><url><loc>https://ok.test/</loc></url></urlset>`;
    const r = parseSitemap(xml);
    expect(r.urls.map((u) => u.loc)).toEqual(["https://ok.test/"]);
    expect(r.invalid).toBe(4);
  });

  test("caps the number of entries and reports truncation", () => {
    const xml = `<urlset>${Array.from({ length: 30 }, (_, i) => `<url><loc>https://k.test/${i}</loc></url>`).join("")}</urlset>`;
    const r = parseSitemap(xml, 10);
    expect(r.urls.length).toBe(10);
    expect(r.truncated).toBe(true);
  });

  test("HTML or empty input is unknown with no entries", () => {
    expect(parseSitemap("<html><body>Not a sitemap</body></html>")).toMatchObject({ kind: "unknown", urls: [], sitemaps: [] });
    expect(parseSitemap("")).toMatchObject({ kind: "unknown", urls: [], sitemaps: [] });
  });
});
