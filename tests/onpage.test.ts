import { describe, expect, test } from "bun:test";
import {
  DOM_DEPTH_TRACKING_CAP,
  ONPAGE_CHECK_IDS,
  ONPAGE_NOT_EXAMINED_ID,
  THIN_WORDS,
  isThinContent,
  onPageChecks,
  scanPage,
  urlFacts,
  xRobotsBlocksIndexing,
  type PageScan,
  type ResponseHeaders,
} from "../src/core/onpage.ts";

const URL_OK = "https://klinik.test/layanan/";
const HEADERS: ResponseHeaders = { "content-type": "text/html; charset=utf-8" };
const TITLE = "Klinik Gigi Sehat di Jakarta Selatan";
const DESC = "Klinik gigi dengan dokter berpengalaman dan jadwal fleksibel.";

interface Opts {
  readonly head?: string;
  readonly body?: string;
  readonly html?: string;
  readonly doctype?: string;
}

/** A clean page: every check passes unless the test adds something. */
function page(o: Opts = {}): string {
  const head =
    o.head ??
    `<meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${TITLE}</title>
<meta name="description" content="${DESC}"><link rel="canonical" href="${URL_OK}">
<meta property="og:title" content="x"><meta property="og:url" content="${URL_OK}"><meta property="og:image" content="https://klinik.test/a.jpg">
<meta name="twitter:card" content="summary">`;
  return `${o.doctype ?? "<!doctype html>"}<html${o.html ?? ' lang="id"'}><head>${head}</head><body>${o.body ?? "<main><h1>Judul</h1><p>Teks.</p></main>"}</body></html>`;
}

const scan = (html: string, url = URL_OK, headers: ResponseHeaders = HEADERS): Promise<PageScan> => scanPage(html, url, headers);
const run = async (html: string, url = URL_OK, headers: ResponseHeaders = HEADERS) =>
  onPageChecks([{ url, scan: await scan(html, url, headers) }]);
const ids = async (html: string, url = URL_OK, headers: ResponseHeaders = HEADERS): Promise<string[]> =>
  (await run(html, url, headers)).map((r) => r.id);

describe("a clean page", () => {
  test("produces no findings except nothing at all", async () => {
    expect(await ids(page())).toEqual([]);
  });
  test("an empty page does not throw and is reported as missing basics", async () => {
    const found = await ids("");
    expect(found).toContain("missing-doctype");
    expect(found).toContain("missing-viewport");
  });
  test("a page with garbage markup does not throw", async () => {
    const s = await scan("<<<div<a href=>><img <b></i></a></p><td></tr>");
    expect(s.words).toBeGreaterThanOrEqual(0);
  });
  test("every id in ONPAGE_CHECK_IDS is unique and kebab-case", () => {
    expect(new Set(ONPAGE_CHECK_IDS).size).toBe(ONPAGE_CHECK_IDS.length);
    expect(ONPAGE_CHECK_IDS.every((id) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))).toBe(true);
  });
  test("THIN_WORDS is one constant, 200", async () => {
    expect(THIN_WORDS).toBe(200);
    expect(isThinContent(await scan(page()))).toBe(true);
    const long = `<main>${"<p>kata</p>".repeat(THIN_WORDS)}</main>`;
    expect(isThinContent(await scan(page({ body: long })))).toBe(false);
  });
});

describe("title and description", () => {
  test("title-too-long is needs_check above 60 characters", async () => {
    const r = (await run(page({ head: `<meta charset=utf-8><title>${"a".repeat(61)}</title>` }))).find((x) => x.id === "title-too-long");
    expect(r?.status).toBe("needs_check");
    expect(r?.summary).toContain("width");
  });
  test("a 60 character title is fine", async () => {
    expect(await ids(page({ head: `<title>${"a".repeat(60)}</title>` }))).not.toContain("title-too-long");
  });
  test("title-too-short under 20 characters", async () => {
    expect(await ids(page({ head: "<title>Beranda</title>" }))).toContain("title-too-short");
  });
  test("no title at all is not 'too short'", async () => {
    expect(await ids(page({ head: "" }))).not.toContain("title-too-short");
  });
  test("multiple-titles is proven", async () => {
    const r = (await run(page({ head: `<title>${TITLE}</title><title>${TITLE}</title>` }))).find((x) => x.id === "multiple-titles");
    expect(r?.status).toBe("proven");
  });
  test("an svg title is not a second page title", async () => {
    const body = `<main><svg><title>Ikon</title></svg><p>x</p></main>`;
    expect(await ids(page({ body }))).not.toContain("multiple-titles");
  });
  test("description-too-long above 160 characters is needs_check", async () => {
    const r = (await run(page({ head: `<meta name="description" content="${"d".repeat(161)}">` }))).find((x) => x.id === "description-too-long");
    expect(r?.status).toBe("needs_check");
  });
  test("a 160 character description is fine", async () => {
    expect(await ids(page({ head: `<meta name="description" content="${"d".repeat(160)}">` }))).not.toContain("description-too-long");
  });
  test("characters are counted, not UTF-16 units", async () => {
    const s = await scan(page({ head: `<title>${"😀".repeat(30)}</title>` }));
    expect(s.titleLength).toBe(30);
  });
  test("duplicate-meta-tags flags two descriptions", async () => {
    const head = `<meta name="description" content="a"><meta name="description" content="b">`;
    expect(await ids(page({ head }))).toContain("duplicate-meta-tags");
  });
  test("duplicate-meta-tags flags two og:title but not two og:image", async () => {
    const two = `<meta property="og:title" content="a"><meta property="og:title" content="b">`;
    expect(await ids(page({ head: two }))).toContain("duplicate-meta-tags");
    const images = `<meta property="og:image" content="a"><meta property="og:image" content="b">`;
    expect(await ids(page({ head: images }))).not.toContain("duplicate-meta-tags");
  });
});

describe("canonical and social tags", () => {
  test("canonical-missing when the page has none", async () => {
    expect(await ids(page({ head: "<title>x</title>" }))).toContain("canonical-missing");
  });
  test("a canonical in the Link header counts", async () => {
    const headers = { ...HEADERS, link: `<${URL_OK}>; rel="canonical"` };
    expect(await ids(page({ head: "<title>x</title>" }), URL_OK, headers)).not.toContain("canonical-missing");
  });
  test("canonical-multiple", async () => {
    const head = `<link rel="canonical" href="/a"><link rel="canonical" href="/b">`;
    expect(await ids(page({ head }))).toContain("canonical-multiple");
    expect(await ids(page())).not.toContain("canonical-multiple");
  });
  test("og-url-differs-from-canonical ignores a trailing slash and fragment", async () => {
    const same = `<link rel="canonical" href="https://klinik.test/a/"><meta property="og:url" content="https://klinik.test/a#x">`;
    expect(await ids(page({ head: same }))).not.toContain("og-url-differs-from-canonical");
    const diff = `<link rel="canonical" href="https://klinik.test/a"><meta property="og:url" content="https://klinik.test/b">`;
    expect(await ids(page({ head: diff }))).toContain("og-url-differs-from-canonical");
  });
  test("open-graph-missing and og-image-missing are separate", async () => {
    const none = await ids(page({ head: "<title>x</title>" }));
    expect(none).toContain("open-graph-missing");
    expect(none).not.toContain("og-image-missing");
    const noImage = await ids(page({ head: `<meta property="og:title" content="x">` }));
    expect(noImage).toContain("og-image-missing");
    expect(noImage).not.toContain("open-graph-missing");
  });
  test("twitter-card-missing is info severity", async () => {
    const r = (await run(page({ head: "<title>x</title>" }))).find((x) => x.id === "twitter-card-missing");
    expect(r?.severity).toBe("info");
    expect(await ids(page())).not.toContain("twitter-card-missing");
  });
});

describe("indexing and document basics", () => {
  test("x-robots-tag noindex is needs_check, never proven", async () => {
    const headers = { ...HEADERS, "x-robots-tag": "noindex, nofollow" };
    const r = (await run(page(), URL_OK, headers)).find((x) => x.id === "x-robots-tag-noindex");
    expect(r?.status).toBe("needs_check");
  });
  test("x-robots-tag for another bot does not apply", () => {
    expect(xRobotsBlocksIndexing(["bingbot: noindex"])).toBe(false);
    expect(xRobotsBlocksIndexing(["googlebot: noindex"])).toBe(true);
    expect(xRobotsBlocksIndexing(["bingbot: noindex, googlebot: nofollow"])).toBe(false);
    expect(xRobotsBlocksIndexing(["none"])).toBe(true);
    expect(xRobotsBlocksIndexing(["nofollow"])).toBe(false);
    expect(xRobotsBlocksIndexing(["unavailable_after: 25 Jun 2030 15:00:00 PST"])).toBe(false);
  });
  test("header names are matched case-insensitively and may be arrays", async () => {
    const headers = { ...HEADERS, "X-Robots-Tag": ["index", "noindex"] };
    expect(await ids(page(), URL_OK, headers)).toContain("x-robots-tag-noindex");
  });
  test("meta-refresh-redirect needs a url", async () => {
    const yes = `<meta http-equiv="refresh" content="0; url=/baru">`;
    expect(await ids(page({ head: yes }))).toContain("meta-refresh-redirect");
    const reload = `<meta http-equiv="refresh" content="300">`;
    expect(await ids(page({ head: reload }))).not.toContain("meta-refresh-redirect");
  });
  test("missing-doctype", async () => {
    expect(await ids(page({ doctype: "" }))).toContain("missing-doctype");
    expect(await ids(page())).not.toContain("missing-doctype");
  });
  test("missing-charset is satisfied by the HTTP header alone", async () => {
    const head = `<title>${TITLE}</title><meta name="viewport" content="x">`;
    expect(await ids(page({ head }), URL_OK, { "content-type": "text/html" })).toContain("missing-charset");
    expect(await ids(page({ head }))).not.toContain("missing-charset");
  });
  test("charset-mismatch between meta and header", async () => {
    const head = `<meta charset="iso-8859-1"><meta name="viewport" content="x">`;
    expect(await ids(page({ head }))).toContain("charset-mismatch");
    const same = `<meta charset="UTF8"><meta name="viewport" content="x">`;
    expect(await ids(page({ head: same }))).not.toContain("charset-mismatch");
  });
  test("missing-lang and missing-viewport", async () => {
    const found = await ids(page({ html: "", head: "<title>x</title>" }));
    expect(found).toContain("missing-lang");
    expect(found).toContain("missing-viewport");
    expect(await ids(page())).not.toContain("missing-lang");
  });
  test("uses-frames", async () => {
    const found = await ids(page({ body: '<frameset cols="50%,50%"><frame src="a.html"><frame src="b.html"></frameset>' }));
    expect(found).toContain("uses-frames");
    expect(await ids(page())).not.toContain("uses-frames");
  });
  test("deprecated-html-tags lists tags as a count, not names in text", async () => {
    const r = (await run(page({ body: "<center><font>x</font></center>" }))).find((x) => x.id === "deprecated-html-tags");
    expect(r?.count).toBe(1);
    expect(r?.summary).not.toContain("font");
  });
  test("placeholder-text finds lorem ipsum in visible text only", async () => {
    expect(await ids(page({ body: "<p>Lorem ipsum dolor sit amet</p>" }))).toContain("placeholder-text");
    expect(await ids(page({ body: "<script>var a='lorem ipsum'</script><p>Halo</p>" }))).not.toContain("placeholder-text");
  });
});

describe("images", () => {
  test("images-missing-alt flags an img without alt", async () => {
    const r = (await run(page({ body: '<img src="a.png" width="1" height="1">' }))).find((x) => x.id === "images-missing-alt");
    expect(r?.status).toBe("proven");
  });
  test("decorative alt=\"\" and role=presentation are not defects but are counted as a fact", async () => {
    const body = '<img src="a.png" alt="" width="1" height="1"><img src="b.png" role="presentation" width="1" height="1">';
    const s = await scan(page({ body }));
    expect(s.images.missingAlt).toBe(0);
    expect(s.images.decorative).toBe(2);
    expect(await ids(page({ body }))).not.toContain("images-missing-alt");
  });
  test("images-missing-dimensions needs both attributes to be absent", async () => {
    expect(await ids(page({ body: '<img src="a.png" alt="x">' }))).toContain("images-missing-dimensions");
    expect(await ids(page({ body: '<img src="a.png" alt="x" width="10">' }))).not.toContain("images-missing-dimensions");
  });
  test("aspect-ratio in inline style avoids the dimension flag", async () => {
    const body = '<img src="a.png" alt="x" style="aspect-ratio: 16 / 9">';
    expect(await ids(page({ body }))).not.toContain("images-missing-dimensions");
  });
  test("first-image-lazy-loaded is needs_check and only for the first image", async () => {
    const lazyFirst = '<main><img src="a.png" alt="x" width="1" height="1" loading="lazy"></main>';
    const r = (await run(page({ body: lazyFirst }))).find((x) => x.id === "first-image-lazy-loaded");
    expect(r?.status).toBe("needs_check");
    const lazySecond = '<main><img src="a.png" alt="x" width="1" height="1"><img src="b.png" alt="x" width="1" height="1" loading="lazy"></main>';
    expect(await ids(page({ body: lazySecond }))).not.toContain("first-image-lazy-loaded");
  });
  test("the first image in main wins over an earlier lazy logo", async () => {
    const body = '<header><img src="l.png" alt="logo" width="1" height="1" loading="lazy"></header><main><img src="a.png" alt="x" width="1" height="1"></main>';
    expect(await ids(page({ body }))).not.toContain("first-image-lazy-loaded");
  });
});

describe("links", () => {
  test("links-without-text flags an empty link but not aria-label or image alt", async () => {
    expect(await ids(page({ body: '<a href="/a"></a>' }))).toContain("links-without-text");
    expect(await ids(page({ body: '<a href="/a" aria-label="Beranda"></a>' }))).not.toContain("links-without-text");
    expect(await ids(page({ body: '<a href="/a"><img src="x.png" alt="Logo" width="1" height="1"></a>' }))).not.toContain("links-without-text");
    expect(await ids(page({ body: '<a href="/a"><img src="x.png" alt="" width="1" height="1"></a>' }))).toContain("links-without-text");
  });
  test("an anchor without href is not a link", async () => {
    expect(await ids(page({ body: "<a name=x></a>" }))).not.toContain("links-without-text");
  });
  test("generic-anchor-text covers English and Indonesian", async () => {
    const found = await ids(page({ body: '<p><a href="/a">Click here</a> <a href="/b">Selengkapnya</a></p>' }));
    expect(found).toContain("generic-anchor-text");
    const r = (await run(page({ body: '<p><a href="/a">Click here!</a> <a href="/b">Klik di sini</a></p>' }))).find((x) => x.id === "generic-anchor-text");
    expect(r?.detail?.["items"]).toBe(2);
  });
  test("a generic link inside nav or footer is ignored", async () => {
    expect(await ids(page({ body: '<nav><a href="/a">Read more</a></nav><footer><a href="/b">here</a></footer>' }))).not.toContain("generic-anchor-text");
  });
  test("descriptive anchor text is fine", async () => {
    expect(await ids(page({ body: '<a href="/a">Jadwal dokter gigi</a>' }))).not.toContain("generic-anchor-text");
  });
  test("links-to-http on an https page only", async () => {
    const body = '<a href="http://lama.test/">Situs lama</a>';
    expect(await ids(page({ body }))).toContain("links-to-http");
    expect(await ids(page({ body }), "http://klinik.test/")).not.toContain("links-to-http");
  });
  test("mixed-content flags http subresources on an https page", async () => {
    const body = '<img src="http://x.test/a.png" alt="x" width="1" height="1"><script src="http://x.test/a.js"></script><iframe src="http://x.test/"></iframe>';
    const r = (await run(page({ body }))).find((x) => x.id === "mixed-content");
    expect(r?.detail?.["items"]).toBe(3);
    expect(r?.status).toBe("proven");
  });
  test("mixed-content flags http stylesheets and preloads", async () => {
    const head = `<link rel="stylesheet" href="http://x.test/a.css"><link rel="preload" href="http://x.test/f.woff2" as="font">`;
    expect(await ids(page({ head }))).toContain("mixed-content");
  });
  test("mixed-content is not reported on an http page or for plain links", async () => {
    const body = '<img src="http://x.test/a.png" alt="x" width="1" height="1">';
    expect(await ids(page({ body }), "http://klinik.test/")).not.toContain("mixed-content");
    expect(await ids(page({ body: '<a href="http://x.test/">ok</a>' }))).not.toContain("mixed-content");
  });
});

describe("url hygiene", () => {
  const flagged = async (url: string): Promise<string[]> => (await ids(page(), url)).filter((i) => i.startsWith("url-"));
  test("a tidy URL has no url-* finding", async () => {
    expect(await flagged("https://klinik.test/layanan/gigi")).toEqual([]);
  });
  test("url-too-long above 100 characters", async () => {
    expect(await flagged(`https://klinik.test/${"a".repeat(90)}`)).toContain("url-too-long");
  });
  test("url-has-parameters ignores tracking parameters", async () => {
    expect(await flagged("https://klinik.test/a?id=3")).toContain("url-has-parameters");
    expect(await flagged("https://klinik.test/a?utm_source=x&gclid=1&fbclid=2")).not.toContain("url-has-parameters");
  });
  test("url-uppercase, url-underscores", async () => {
    expect(await flagged("https://klinik.test/Layanan")).toContain("url-uppercase");
    expect(await flagged("https://Klinik.test/layanan")).not.toContain("url-uppercase");
    expect(await flagged("https://klinik.test/a_b")).toContain("url-underscores");
  });
  test("url-non-ascii and url-double-slash", async () => {
    expect(await flagged("https://klinik.test/caf%C3%A9")).toContain("url-non-ascii");
    expect(await flagged("https://klinik.test/a//b")).toContain("url-double-slash");
    expect(await flagged("https://klinik.test/a/b")).not.toContain("url-double-slash");
  });
  test("url checks are needs_check", async () => {
    const r = (await run(page(), "https://klinik.test/a_b")).find((x) => x.id === "url-underscores");
    expect(r?.status).toBe("needs_check");
    expect(urlFacts("not a url").tooLong).toBe(false);
  });
});

describe("size and DOM", () => {
  test("html-over-2mb", async () => {
    const big = page({ body: `<p>${"a".repeat(2 * 1024 * 1024)}</p>` });
    expect(await ids(big)).toContain("html-over-2mb");
    expect(await ids(page())).not.toContain("html-over-2mb");
  });
  test("deep-dom above 32 levels", async () => {
    const deep = `${"<div>".repeat(40)}x${"</div>".repeat(40)}`;
    expect(await ids(page({ body: deep }))).toContain("deep-dom");
    const shallow = `${"<div>".repeat(10)}x${"</div>".repeat(10)}`;
    expect(await ids(page({ body: shallow }))).not.toContain("deep-dom");
  });
  test("wide-dom-node above 60 children", async () => {
    const wide = `<ul>${"<li>a</li>".repeat(61)}</ul>`;
    expect(await ids(page({ body: wide }))).toContain("wide-dom-node");
    expect(await ids(page({ body: `<ul>${"<li>a</li>".repeat(60)}</ul>` }))).not.toContain("wide-dom-node");
  });
  test("unclosed li elements do not count as nesting", async () => {
    const s = await scan(page({ body: `<ul>${"<li>a".repeat(100)}</ul>` }));
    expect(s.maxDomDepth).toBeLessThan(10);
  });
  test("1 MB of nested divs does not blow the stack", async () => {
    const n = 200_000;
    const html = page({ body: `${"<div>".repeat(n)}x${"</div>".repeat(n)}` });
    expect(html.length).toBeGreaterThan(1_000_000);
    const s = await scan(html);
    expect(s.maxDomDepth).toBeGreaterThan(DOM_DEPTH_TRACKING_CAP);
    expect(await ids(html)).toContain("deep-dom");
  });
  test("heading-level-skip inside main only", async () => {
    expect(await ids(page({ body: "<main><h2>a</h2><h4>b</h4></main>" }))).toContain("heading-level-skip");
    expect(await ids(page({ body: "<main><h1>a</h1><h2>b</h2><h3>c</h3><h2>d</h2></main>" }))).not.toContain("heading-level-skip");
    expect(await ids(page({ body: "<h1>a</h1><h4>b</h4>" }))).not.toContain("heading-level-skip");
  });
});

describe("site-wide aggregation", () => {
  test("counts pages, caps examples at 10 and keeps order", async () => {
    const bad = await scan(page({ doctype: "" }));
    const pages = Array.from({ length: 15 }, (_, i) => ({ url: `https://klinik.test/p${i}`, scan: bad }));
    const r = onPageChecks(pages).find((x) => x.id === "missing-doctype");
    expect(r?.count).toBe(15);
    expect(r?.urls).toHaveLength(10);
    expect(r?.urls[0]).toBe("https://klinik.test/p0");
  });
  test("pages with a null scan are never counted", async () => {
    const bad = await scan(page({ doctype: "" }));
    const r = onPageChecks([
      { url: "https://klinik.test/a", scan: bad },
      { url: "https://klinik.test/404", scan: null },
    ]).find((x) => x.id === "missing-doctype");
    expect(r?.count).toBe(1);
    expect(r?.detail?.["examined"]).toBe(1);
    expect(r?.detail?.["notExamined"]).toBe(1);
    expect(r?.urls).not.toContain("https://klinik.test/404");
  });
  test("nothing examined yields one not_examined result", () => {
    const out = onPageChecks([{ url: "https://klinik.test/x", scan: null }]);
    expect(out).toHaveLength(1);
    expect(out[0]?.id).toBe(ONPAGE_NOT_EXAMINED_ID);
    expect(out[0]?.status).toBe("not_examined");
    expect(onPageChecks([])[0]?.status).toBe("not_examined");
  });
  test("a duplicated URL is counted once", async () => {
    const bad = await scan(page({ doctype: "" }));
    const r = onPageChecks([{ url: "https://klinik.test/a", scan: bad }, { url: "https://klinik.test/a", scan: bad }]).find((x) => x.id === "missing-doctype");
    expect(r?.count).toBe(1);
  });
  test("results never contain page text", async () => {
    const secret = "RAHASIA-JUDUL-PANJANG-".repeat(5);
    const html = page({ head: `<title>${secret}</title>`, body: `<center>${secret}</center><a href="/a">${secret}</a>` });
    const json = JSON.stringify(await run(html));
    expect(json).not.toContain("RAHASIA");
  });
  test("every returned id is a known id", async () => {
    const html = page({ doctype: "", html: "", head: "<title>a</title>", body: '<center><img src="http://x.test/a.png"><a href="/a"></a>lorem ipsum</center>' });
    const known = new Set(ONPAGE_CHECK_IDS);
    for (const r of await run(html, "https://klinik.test/A_b?id=1")) expect(known.has(r.id)).toBe(true);
  });
});

describe("declarative shadow DOM (found on developer.mozilla.org)", () => {
  const scan = async (body: string) => scanPage(`<!doctype html><html lang="en"><head><title>A title that is long enough</title></head><body>${body}</body></html>`, "https://x.test/", {});
  test("links inside <template shadowrootmode> have their text counted: not flagged as link without text", async () => {
    const s = await scan('<x-menu><template shadowrootmode="open"><ul><li><a href="/de/">Deutsch</a></li></ul></template></x-menu>');
    expect(s.links.withoutText).toBe(0);
  });
  test("the legacy shadowroot attribute works the same", async () => {
    const s = await scan('<x-menu><template shadowroot="open"><a href="/de/">Deutsch</a></template></x-menu>');
    expect(s.links.withoutText).toBe(0);
  });
  test("an ordinary inert <template> is still skipped, so its text does not count as page content", async () => {
    const s = await scan("<template><p>hidden words that are never shown to anyone</p></template><p>shown</p>");
    expect(s.words).toBeLessThan(4);
  });
  test("an empty link is still flagged inside a shadow root", async () => {
    const s = await scan('<template shadowrootmode="open"><a href="/x"></a></template>');
    expect(s.links.withoutText).toBe(1);
  });
});
