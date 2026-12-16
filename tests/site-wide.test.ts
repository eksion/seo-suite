import { describe, expect, test } from "bun:test";
import type { CrawledPage } from "../src/core/crawl.ts";
import { brokenLinkCheck, brokenLinks, responsiveHeadingCheck, siteWideTotals } from "../src/core/site-wide.ts";

const O = "https://x.test";
const page = (path: string, over: Partial<CrawledPage> = {}, outlinks: string[] = []): CrawledPage =>
  ({ url: `${O}${path}`, depth: 0, status: "ok", httpStatus: 200, redirectedTo: null, redirectHops: 0, leftSite: false, reason: null, facts: {} as never, outlinks: outlinks.map((l) => `${O}${l}`), deep: null, ...over }) as CrawledPage;
const gone = (path: string) => page(path, { httpStatus: 404, facts: null });

describe("brokenLinks()", () => {
  test("names every page that links to a 404, most-linked target first", () => {
    const pages = [page("/", {}, ["/a", "/b"]), page("/a", {}, ["/b"]), page("/c", {}, ["/b"]), gone("/b")];
    const r = brokenLinks(pages);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ target: `${O}/b`, httpStatus: 404, sourceCount: 3 });
    expect(r[0]?.sources).toEqual([`${O}/`, `${O}/a`, `${O}/c`]);
  });
  test("a firewall block (status not ok) is not a broken link", () => {
    const blocked = page("/b", { status: "blocked_by_waf", httpStatus: 403, facts: null });
    expect(brokenLinks([page("/", {}, ["/b"]), blocked])).toEqual([]);
  });
  test("a page that was never fetched is not accused", () => {
    expect(brokenLinks([page("/", {}, ["/never-fetched"])])).toEqual([]);
  });
  test("a broken page linking to itself does not count as its own source; sources of un-examined pages are ignored", () => {
    const r = brokenLinks([gone("/b"), page("/x", { facts: null, status: "blocked_by_waf" }, ["/b"])]);
    expect(r[0]?.sourceCount).toBe(0);
  });
  test("sources are capped at 10 but sourceCount is exact", () => {
    const many = Array.from({ length: 25 }, (_, i) => page(`/p${i}`, {}, ["/b"]));
    const r = brokenLinks([...many, gone("/b")]);
    expect(r[0]?.sources).toHaveLength(10);
    expect(r[0]?.sourceCount).toBe(25);
  });
});

describe("brokenLinkCheck()", () => {
  test("is proven, lists the broken targets, and never contains page text", () => {
    const [c] = brokenLinkCheck([page("/", {}, ["/b"]), gone("/b")]);
    expect(c?.id).toBe("broken-internal-links");
    expect(c?.status).toBe("proven");
    expect(c?.urls).toEqual([`${O}/b`]);
    expect(c?.summary).toBe("1 internal link target answers with an HTTP error; 1 examined page links to it.");
  });
  test("returns nothing when no examined page links to an error", () => {
    expect(brokenLinkCheck([page("/", {}, []), gone("/orphan")])).toEqual([]);
  });
});

describe("siteWideTotals()", () => {
  test("sums images and links over examined pages only, and counts pages below the thin limit", () => {
    const scan = (words: number, total: number, missingAlt: number) => ({ words, images: { total, missingAlt, decorative: 1, missingDimensions: 2 }, links: { withoutText: 1, toHttp: 0 } }) as never;
    const pages = [page("/", { deep: { scan: scan(500, 10, 3) } as never }), page("/b", { deep: { scan: scan(50, 4, 0) } as never }), page("/err", { httpStatus: 500, facts: null, deep: { scan: scan(0, 99, 99) } as never })];
    const t = siteWideTotals(pages, 200);
    expect(t.pagesExamined).toBe(2);
    expect(t.images).toEqual({ total: 14, missingAlt: 3, decorative: 2, missingDimensions: 4 });
    expect(t.links).toEqual({ withoutText: 2, toHttp: 0 });
    expect(t.words.belowThin).toBe(1);
  });
});

describe("responsiveHeadingCheck()", () => {
  const withVariants = (path: string, n: number) => page(path, { facts: { headingsWithResponsiveVariants: n } as never });
  test("reports an info fact with exact counts and the pages", () => {
    const [c] = responsiveHeadingCheck([withVariants("/", 2), withVariants("/b", 1), withVariants("/c", 0)]);
    expect(c?.id).toBe("responsive-heading-variants");
    expect(c?.severity).toBe("info");
    expect(c?.count).toBe(2);
    expect(c?.detail).toEqual({ headings: 3 });
    expect(c?.urls).toEqual([`${O}/`, `${O}/b`]);
  });
  test("nothing to report when no page has one", () => {
    expect(responsiveHeadingCheck([withVariants("/", 0)])).toEqual([]);
  });
  test("pages that were not examined are ignored", () => {
    expect(responsiveHeadingCheck([page("/", { status: "blocked_by_waf", httpStatus: 403, facts: { headingsWithResponsiveVariants: 5 } as never })])).toEqual([]);
  });
});
