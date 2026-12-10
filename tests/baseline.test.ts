import { describe, expect, test } from "bun:test";
import { baselineFile, diffSnapshots, type Snapshot, type SnapshotPage } from "../src/core/baseline.ts";

const pg = (path: string, over: Partial<SnapshotPage> = {}): SnapshotPage => ({
  url: `https://k.test${path}`,
  status: "ok",
  httpStatus: 200,
  redirectedTo: null,
  title: `Title ${path}`,
  metaDescription: `Desc ${path}`,
  canonical: null,
  noindex: false,
  hasH1: true,
  ...over,
});
const snap = (pages: SnapshotPage[], over: Partial<Snapshot> = {}): Snapshot => ({ schema: "baseline.v1", date: "2026-12-01", startUrl: "https://k.test/", pathPrefix: null, pageLimit: 50, stoppedBecause: "complete", pages, ...over });
const kinds = (b: Snapshot, a: Snapshot) => diffSnapshots(b, a).changes.map((c) => `${new URL(c.url).pathname}:${c.kind}`).sort();

describe("diffSnapshots()", () => {
  test("identical crawls have no changes", () => {
    const s = snap([pg("/"), pg("/a")]);
    expect(diffSnapshots(s, s).changes).toEqual([]);
  });

  test("detects each kind of change on a page seen in both", () => {
    const before = snap([pg("/"), pg("/title"), pg("/desc"), pg("/canon"), pg("/idx"), pg("/h1"), pg("/err"), pg("/fixed", { status: "ok", httpStatus: 404, title: null })]);
    const after = snap([
      pg("/"),
      pg("/title", { title: "New" }),
      pg("/desc", { metaDescription: null }),
      pg("/canon", { canonical: "https://other.test/" }),
      pg("/idx", { noindex: true }),
      pg("/h1", { hasH1: false }),
      pg("/err", { httpStatus: 500, title: null }),
      pg("/fixed"),
    ]);
    expect(kinds(before, after)).toEqual(["/canon:canonical", "/desc:description", "/err:now_error", "/fixed:error_fixed", "/h1:h1_lost", "/idx:noindex_added", "/title:title"]);
  });

  test("a page that turned into an error does not also report a 'title changed' to null", () => {
    const k = kinds(snap([pg("/a")]), snap([pg("/a", { httpStatus: 404, title: null })]));
    expect(k).toEqual(["/a:now_error"]);
  });

  test("a firewall block on the second crawl is not a regression (status is not ok)", () => {
    const k = kinds(snap([pg("/a")]), snap([pg("/a", { status: "blocked_by_waf", httpStatus: 403, title: null, metaDescription: null })]));
    expect(k).toEqual([]);
  });

  test("a page missing from a COMPLETE second crawl is 'not found any more'; new pages are 'added'", () => {
    const d = diffSnapshots(snap([pg("/"), pg("/gone")]), snap([pg("/"), pg("/new")]));
    expect(d.notFoundAnyMore).toEqual(["https://k.test/gone"]);
    expect(d.notSeenThisTime).toEqual([]);
    expect(d.added).toEqual(["https://k.test/new"]);
    expect(d.caveat).toBeNull();
  });

  test("if either crawl hit its page limit, absence proves nothing and a caveat is given", () => {
    const d = diffSnapshots(snap([pg("/"), pg("/gone")]), snap([pg("/")], { stoppedBecause: "max_pages" }));
    expect(d.notFoundAnyMore).toEqual([]);
    expect(d.notSeenThisTime).toEqual(["https://k.test/gone"]);
    expect(d.caveat).toContain("page limit");
  });

  test("crawls of different sections are not compared", () => {
    const d = diffSnapshots(snap([pg("/")]), snap([pg("/blog/")], { pathPrefix: "/blog/" }));
    expect(d.comparable).toBe(false);
    expect(d.changes).toEqual([]);
  });

  test("www and non-www are the same scope", () => {
    expect(diffSnapshots(snap([pg("/")]), snap([pg("/")], { startUrl: "https://www.k.test/" })).comparable).toBe(true);
  });

  test("totals count each fact in both crawls, by code", () => {
    const d = diffSnapshots(snap([pg("/a"), pg("/b", { title: null })]), snap([pg("/a"), pg("/b", { title: null }), pg("/c", { title: null })]));
    expect(d.totals["missingTitle"]).toEqual({ before: 1, after: 2 });
    expect(d.totals["pagesSeen"]).toEqual({ before: 2, after: 3 });
  });
});

describe("baselineFile()", () => {
  test("names a scope by host and section", () => {
    expect(baselineFile("https://www.Klinik.test/", null)).toBe("klinik.test--site.json");
    expect(baselineFile("https://klinik.test/blog/", "/blog/")).toBe("klinik.test--blog.json");
    expect(baselineFile("klinik.test", "/Blog/Tips")).toBe("klinik.test--blog-tips.json");
  });
  test("an unparseable URL gives null, never a throw", () => {
    expect(baselineFile("http://", null)).toBeNull();
  });
});
