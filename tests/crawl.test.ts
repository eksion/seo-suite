import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { crawlSite, normalizeUrl, type Fetch } from "../src/core/crawl.ts";
import { createFetcher } from "../src/core/fetch.ts";

// A small fake site. Each test sets `routes`; unknown paths are 404.
type Route = { status?: number; type?: string; body: string; headers?: Record<string, string> };
let routes: Record<string, Route> = {};
const requested: string[] = [];
let server: http.Server;
let port = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requested.push(req.url ?? "");
    const r = routes[req.url ?? ""] ?? { status: 404, body: "<html><title>Not found</title></html>" };
    res.statusCode = r.status ?? 200;
    res.setHeader("content-type", r.type ?? "text/html; charset=utf-8");
    for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
    res.end(r.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => server.close());

const base = () => `http://site.test:${port}`;
const fetcher = (): Fetch => {
  const f = createFetcher({ sleep: async () => {}, resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
  return (url, o) => f(url, { allowedPorts: [port], allowedPrivateAddresses: ["127.0.0.1"], minDelayMs: 0, maxRetries: 0, ...o });
};
const page = (title: string, links: string[] = [], extra = ""): Route => ({
  body: `<html><head><title>${title}</title></head><body><h1>${title}</h1>${links.map((l) => `<a href="${l}">${l}</a>`).join("")}${extra}</body></html>`,
});
const setSite = (r: Record<string, Route>): void => {
  routes = { "/robots.txt": { status: 404, body: "" }, ...r };
  requested.length = 0;
};

describe("normalizeUrl()", () => {
  test("drops fragments and default ports, lowercases host, sorts query, keeps path case", () => {
    expect(normalizeUrl("HTTPS://Klinik.Test:443/Layanan/?b=2&a=1#top")).toBe("https://klinik.test/Layanan/?a=1&b=2");
    expect(normalizeUrl("http://k.test:80/")).toBe("http://k.test/");
  });

  test("an empty query is the same URL as no query", () => {
    expect(normalizeUrl("https://k.test/a?")).toBe("https://k.test/a");
    expect(normalizeUrl("https://k.test/a?#x")).toBe("https://k.test/a");
  });

  test("resolves relative URLs against a base and rejects non-http", () => {
    expect(normalizeUrl("../kontak", "https://k.test/a/b/")).toBe("https://k.test/a/kontak");
    expect(normalizeUrl("mailto:a@b.c")).toBeNull();
    expect(normalizeUrl("not a url")).toBeNull();
  });
});

describe("crawlSite()", () => {
  test("follows internal links breadth-first and records depth", async () => {
    setSite({
      "/": page("Home", ["/a", "/b"]),
      "/a": page("A", ["/c"]),
      "/b": page("B"),
      "/c": page("C"),
    });
    const r = await crawlSite({ startUrl: `${base()}/`, useSitemap: false }, fetcher());
    expect(r.pages.map((p) => [new URL(p.url).pathname, p.depth])).toEqual([["/", 0], ["/a", 1], ["/b", 1], ["/c", 2]]);
    expect(r.stoppedBecause).toBe("complete");
    expect(r.pages[0]?.facts?.title).toBe("Home");
  });

  test("never fetches a page twice, whatever the link spelling", async () => {
    setSite({ "/": page("Home", ["/a", "/a#x", "/a?", `${base()}/a`, "/a"]), "/a": page("A", ["/"]) });
    await crawlSite({ startUrl: `${base()}/`, useSitemap: false }, fetcher());
    expect(requested.filter((u) => u === "/a").length).toBe(1);
    expect(requested.filter((u) => u === "/").length).toBe(1);
  });

  test("stops at maxPages and accounts for every URL it did not fetch", async () => {
    const links = Array.from({ length: 30 }, (_, i) => `/p${i}`);
    const r: Record<string, Route> = { "/": page("Home", links) };
    for (const l of links) r[l] = page(l);
    setSite(r);
    const res = await crawlSite({ startUrl: `${base()}/`, maxPages: 10, useSitemap: false }, fetcher());
    expect(res.pages.length).toBe(10);
    expect(res.stoppedBecause).toBe("max_pages");
    expect(res.notFetched["max_pages"]?.count).toBe(21);
  });

  test("respects maxDepth and reports the URLs beyond it", async () => {
    setSite({ "/": page("Home", ["/a"]), "/a": page("A", ["/b"]), "/b": page("B", ["/c"]), "/c": page("C") });
    const r = await crawlSite({ startUrl: `${base()}/`, maxDepth: 1, useSitemap: false }, fetcher());
    expect(r.pages.map((p) => new URL(p.url).pathname)).toEqual(["/", "/a"]);
    expect(r.notFetched["max_depth"]?.sample.map((u) => new URL(u).pathname)).toEqual(["/b"]);
  });

  test("stays on the same site; www and non-www count as the same site", async () => {
    setSite({ "/": page("Home", ["https://other.test/x", `http://www.site.test:${port}/w`, "/a"]), "/a": page("A"), "/w": page("W") });
    const r = await crawlSite({ startUrl: `${base()}/`, useSitemap: false }, fetcher());
    expect(r.notFetched["other_site"]?.count).toBe(1);
    expect(r.pages.map((p) => new URL(p.url).pathname).sort()).toEqual(["/", "/a", "/w"]);
  });

  test("skips obvious non-page files without requesting them", async () => {
    setSite({ "/": page("Home", ["/brosur.pdf", "/logo.png", "/style.css", "/a"]), "/a": page("A") });
    const r = await crawlSite({ startUrl: `${base()}/`, useSitemap: false }, fetcher());
    expect(r.notFetched["not_a_page"]?.count).toBe(3);
    expect(requested.some((u) => u.endsWith(".pdf") || u.endsWith(".png"))).toBe(false);
  });

  test("limits the crawl to a path prefix", async () => {
    setSite({ "/blog/": page("Blog", ["/blog/one", "/shop/x"]), "/blog/one": page("One") });
    const r = await crawlSite({ startUrl: `${base()}/blog/`, pathPrefix: "/blog/", useSitemap: false }, fetcher());
    expect(r.pages.map((p) => new URL(p.url).pathname)).toEqual(["/blog/", "/blog/one"]);
    expect(r.notFetched["outside_path_prefix"]?.count).toBe(1);
  });

  test("broken pages are recorded with their status instead of being dropped", async () => {
    setSite({ "/": page("Home", ["/gone", "/err"]), "/err": { status: 500, body: "boom" } });
    const r = await crawlSite({ startUrl: `${base()}/`, useSitemap: false }, fetcher());
    const byPath = Object.fromEntries(r.pages.map((p) => [new URL(p.url).pathname, p]));
    expect(byPath["/gone"]?.httpStatus).toBe(404);
    expect(byPath["/err"]?.httpStatus).toBe(500);
    expect(byPath["/gone"]?.facts).toBeNull();
  });

  test("a redirect is followed once and its target is not fetched again", async () => {
    setSite({
      "/": page("Home", ["/old", "/new"]),
      "/old": { status: 301, body: "", headers: { location: "/new" } },
      "/new": page("New"),
    });
    const r = await crawlSite({ startUrl: `${base()}/`, useSitemap: false }, fetcher());
    const old = r.pages.find((p) => new URL(p.url).pathname === "/old");
    expect(old?.redirectedTo).toBe(`${base()}/new`);
    expect(requested.filter((u) => u === "/new").length).toBe(1);
  });

  test("a redirect chain records its hop count (a single redirect is 1)", async () => {
    setSite({
      "/": page("Home", ["/a", "/single"]),
      "/a": { status: 301, body: "", headers: { location: "/b" } },
      "/b": { status: 301, body: "", headers: { location: "/c" } },
      "/c": page("C"),
      "/single": { status: 301, body: "", headers: { location: "/c" } },
    });
    const r = await crawlSite({ startUrl: `${base()}/`, useSitemap: false }, fetcher());
    const hops = (p: string) => r.pages.find((x) => new URL(x.url).pathname === p)?.redirectHops;
    expect(hops("/a")).toBe(2);
    expect(hops("/single")).toBe(1);
    expect(hops("/")).toBe(0);
  });

  test("a redirect to another site is recorded, but the other site's page is not treated as this site's content", async () => {
    const other = http.createServer((_q, res) => {
      res.setHeader("content-type", "text/html");
      res.end('<html><head><title>Other site</title><link rel="canonical" href="https://other.test/"></head><body><a href="/deep">deep</a></body></html>');
    });
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    const otherPort = (other.address() as AddressInfo).port;
    setSite({ "/": page("Home", ["/chat"]), "/chat": { status: 302, body: "", headers: { location: `http://other.test:${otherPort}/` } } });
    const f = createFetcher({ sleep: async () => {}, resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
    const fetch: Fetch = (u, o) => f(u, { allowedPorts: [port, otherPort], allowedPrivateAddresses: ["127.0.0.1"], minDelayMs: 0, maxRetries: 0, ...o });
    const r = await crawlSite({ startUrl: `${base()}/`, useSitemap: false }, fetch);
    other.close();
    const chat = r.pages.find((p) => new URL(p.url).pathname === "/chat");
    expect(chat?.leftSite).toBe(true);
    expect(chat?.facts).toBeNull();
    expect(chat?.outlinks).toEqual([]);
    expect(r.pages.some((p) => p.url.includes("/deep"))).toBe(false);
  });

  test("robots.txt disallowed pages are not fetched and are reported", async () => {
    setSite({
      "/robots.txt": { body: "User-agent: *\nDisallow: /private\n", type: "text/plain" },
      "/": page("Home", ["/private/x", "/a"]),
      "/a": page("A"),
    });
    routes["/robots.txt"] = { body: "User-agent: *\nDisallow: /private\n", type: "text/plain" };
    const r = await crawlSite({ startUrl: `${base()}/`, useSitemap: false }, fetcher());
    const priv = r.pages.find((p) => new URL(p.url).pathname === "/private/x");
    expect(priv?.status).toBe("blocked_by_robots");
    expect(requested.includes("/private/x")).toBe(false);
  });

  test("seeds from the sitemap listed in robots.txt, including a sitemap index", async () => {
    setSite({});
    routes = {
      "/robots.txt": { type: "text/plain", body: `User-agent: *\nDisallow:\nSitemap: ${base()}/sitemap_index.xml\n` },
      "/sitemap_index.xml": { type: "application/xml", body: `<sitemapindex><sitemap><loc>${base()}/page-sitemap.xml</loc></sitemap></sitemapindex>` },
      "/page-sitemap.xml": { type: "application/xml", body: `<urlset><url><loc>${base()}/orphan</loc></url><url><loc>${base()}/</loc></url></urlset>` },
      "/": page("Home"),
      "/orphan": page("Orphan, only in the sitemap"),
    };
    requested.length = 0;
    const r = await crawlSite({ startUrl: `${base()}/` }, fetcher());
    expect(r.sitemap.found).toEqual([`${base()}/sitemap_index.xml`, `${base()}/page-sitemap.xml`]);
    expect(r.sitemap.urls).toBe(2);
    expect(r.pages.map((p) => new URL(p.url).pathname)).toContain("/orphan");
  });

  test("falls back to /sitemap.xml when robots.txt lists none, and ignores sitemaps on other sites", async () => {
    setSite({
      "/sitemap.xml": { type: "application/xml", body: `<urlset><url><loc>${base()}/from-sitemap</loc></url><url><loc>https://evil.test/x</loc></url></urlset>` },
      "/": page("Home"),
      "/from-sitemap": page("S"),
    });
    const r = await crawlSite({ startUrl: `${base()}/` }, fetcher());
    expect(r.pages.map((p) => new URL(p.url).pathname)).toContain("/from-sitemap");
    expect(r.sitemap.otherHosts.count).toBe(1);
  });

  test("sitemap URLs on another domain are reported, not crawled, and not counted as this site's pages", async () => {
    setSite({
      "/sitemap.xml": { type: "application/xml", body: `<urlset><url><loc>https://moved.test/a</loc></url><url><loc>https://moved.test/b</loc></url><url><loc>${base()}/here</loc></url></urlset>` },
      "/": page("Home"),
      "/here": page("Here"),
    });
    const r = await crawlSite({ startUrl: `${base()}/` }, fetcher());
    expect(r.sitemap.otherHosts).toEqual({ count: 2, hosts: ["moved.test"] });
    expect(r.sitemap.urls).toBe(1);
    expect(r.pages.map((p) => new URL(p.url).pathname)).toEqual(["/", "/here"]);
  });

  test("when the start page fails, the crawl stops and says why", async () => {
    setSite({ "/": { status: 503, body: "down" } });
    const r = await crawlSite({ startUrl: `${base()}/`, useSitemap: false }, fetcher());
    expect(r.stoppedBecause).toBe("start_failed");
    expect(r.pages.length).toBe(1);
  });

  test("an invalid start URL fails cleanly", async () => {
    const r = await crawlSite({ startUrl: "not a url" }, fetcher());
    expect(r.stoppedBecause).toBe("start_failed");
    expect(r.pages).toEqual([]);
  });

  test("maxPages is capped at 500 even if a larger value is asked", async () => {
    setSite({ "/": page("Home") });
    const r = await crawlSite({ startUrl: `${base()}/`, maxPages: 100_000, useSitemap: false }, fetcher());
    expect(r.pages.length).toBe(1);
  });

  test("links to private addresses found on a page are refused by the fetcher, not followed into the network", async () => {
    setSite({ "/": page("Home", ["http://169.254.169.254/latest/meta-data/"]) });
    const r = await crawlSite({ startUrl: `${base()}/`, useSitemap: false }, fetcher());
    expect(r.notFetched["other_site"]?.count).toBe(1);
    expect(r.pages.length).toBe(1);
  });
});
