import { describe, expect, test } from "bun:test";
import { crawlDelayMs, groupFor, isAllowed, parseRobots } from "../src/core/robots.ts";

const TOKEN = "seosuite";

describe("parseRobots() and isAllowed()", () => {
  test("no rules means everything is allowed", () => {
    expect(isAllowed(parseRobots(""), TOKEN, "/anything")).toBe(true);
  });

  test("wildcard group applies when our token is not named", () => {
    const r = parseRobots("User-agent: *\nDisallow: /private/\n");
    expect(isAllowed(r, TOKEN, "/private/a")).toBe(false);
    expect(isAllowed(r, TOKEN, "/public")).toBe(true);
  });

  test("a group naming our token replaces the wildcard group", () => {
    const r = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: SEOSuite\nDisallow: /admin\n");
    expect(isAllowed(r, TOKEN, "/blog")).toBe(true);
    expect(isAllowed(r, TOKEN, "/admin/x")).toBe(false);
  });

  test("longest match wins and Allow wins a tie", () => {
    const r = parseRobots("User-agent: *\nDisallow: /a\nAllow: /a/b\nDisallow: /c\nAllow: /c\n");
    expect(isAllowed(r, TOKEN, "/a/x")).toBe(false);
    expect(isAllowed(r, TOKEN, "/a/b/x")).toBe(true);
    expect(isAllowed(r, TOKEN, "/c")).toBe(true);
  });

  test("supports * wildcards and the $ end anchor", () => {
    const r = parseRobots("User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp*/cache\n");
    expect(isAllowed(r, TOKEN, "/docs/file.pdf")).toBe(false);
    expect(isAllowed(r, TOKEN, "/docs/file.pdf?x=1")).toBe(true);
    expect(isAllowed(r, TOKEN, "/tmp123/cache")).toBe(false);
  });

  test("empty Disallow allows everything", () => {
    expect(isAllowed(parseRobots("User-agent: *\nDisallow:\n"), TOKEN, "/x")).toBe(true);
  });

  test("consecutive User-agent lines share one group; comments and BOM are ignored", () => {
    const r = parseRobots("\uFEFF# comment\nUser-agent: googlebot\nUser-agent: seosuite\nDisallow: /x # trailing\n");
    expect(isAllowed(r, TOKEN, "/x")).toBe(false);
    expect(isAllowed(r, "googlebot", "/x")).toBe(false);
    expect(isAllowed(r, "bingbot", "/x")).toBe(true);
  });

  test("matching is case-insensitive for agents and directive names", () => {
    const r = parseRobots("USER-AGENT: SeoSuite\nDISALLOW: /Admin\n");
    expect(isAllowed(r, "seosuite", "/Admin")).toBe(false);
    expect(isAllowed(r, "seosuite", "/admin")).toBe(true); // paths are case-sensitive
  });

  test("collects sitemaps regardless of group", () => {
    const r = parseRobots("Sitemap: https://a.com/s.xml\nUser-agent: *\nDisallow:\nSitemap: https://a.com/t.xml\n");
    expect(r.sitemaps).toEqual(["https://a.com/s.xml", "https://a.com/t.xml"]);
  });

  test("handles CRLF and CR line endings", () => {
    expect(isAllowed(parseRobots("User-agent: *\r\nDisallow: /x\r\n"), TOKEN, "/x")).toBe(false);
    expect(isAllowed(parseRobots("User-agent: *\rDisallow: /x\r"), TOKEN, "/x")).toBe(false);
  });
});

describe("crawl-delay", () => {
  test("is read as a floor in milliseconds", () => {
    expect(crawlDelayMs(parseRobots("User-agent: *\nCrawl-delay: 2.5\n"), TOKEN)).toBe(2500);
  });

  test("is zero when absent or invalid", () => {
    expect(crawlDelayMs(parseRobots("User-agent: *\nDisallow:\n"), TOKEN)).toBe(0);
    expect(crawlDelayMs(parseRobots("User-agent: *\nCrawl-delay: soon\n"), TOKEN)).toBe(0);
  });

  test("groupFor merges rules of all groups that name the token", () => {
    const g = groupFor(parseRobots("User-agent: seosuite\nDisallow: /a\n\nUser-agent: seosuite\nDisallow: /b\n"), TOKEN);
    expect(g.rules.map((r) => r.path)).toEqual(["/a", "/b"]);
  });
});
