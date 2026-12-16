import { describe, expect, test } from "bun:test";
import {
  AGENTIC_CHECK_IDS,
  AI_CRAWLERS,
  MAX_AGENTIC_REQUESTS,
  agenticChecks,
  classifyLlmsTxt,
  crawlerPolicy,
  hasFrameworkRoot,
  isJsonDocument,
  looksLikeHtml,
  parseContentSignals,
  visibleWordCount,
} from "../src/core/agentic.ts";
import type { CheckResult } from "../src/core/check-result.ts";
import type { FetchOptions, FetchResult, Fetcher } from "../src/core/fetch.ts";
import { parseRobots } from "../src/core/robots.ts";

const ORIGIN = "https://site.test";

interface Route {
  status?: number;
  type?: string;
  body?: string;
  headers?: Record<string, string>;
  fetchStatus?: FetchResult["status"];
}

const result = (url: string, r: Route): FetchResult => ({
  status: r.fetchStatus ?? "ok",
  url,
  httpStatus: r.fetchStatus !== undefined && r.fetchStatus !== "ok" ? null : (r.status ?? 200),
  contentType: r.type ?? "text/plain",
  headers: r.headers ?? {},
  body: r.body ?? "",
  bytes: (r.body ?? "").length,
  redirectStatuses: [],
  setCookies: [],
  redirects: [],
  reason: null,
  blockVendor: null,
});

/** A fake fetcher: known paths answer, others answer `fallback` (default a real 404). Records every call. */
function fake(routes: Record<string, Route>, fallback: Route = { status: 404, type: "text/html", body: "<html><body>Not found</body></html>" }) {
  const calls: { url: string; options: FetchOptions | undefined }[] = [];
  const fetch: Fetcher = async (url, options) => {
    calls.push({ url, options });
    const path = new URL(url).pathname;
    return result(url, routes[path] ?? fallback);
  };
  return { fetch, calls };
}

const ids = (rs: readonly CheckResult[], id: string): CheckResult[] => rs.filter((r) => r.id === id);
const one = (rs: readonly CheckResult[], id: string): CheckResult => {
  const found = ids(rs, id);
  expect(found.length).toBe(1);
  return found[0] as CheckResult;
};
const run = (routes: Record<string, Route>, fallback?: Route) => {
  const f = fake(routes, fallback);
  return agenticChecks(ORIGIN, { fetch: f.fetch, random: () => "abc123" }).then((results) => ({ results, calls: f.calls }));
};
const robots = (body: string): Route => ({ body, type: "text/plain" });

describe("crawlerPolicy() group matching", () => {
  test("no rules allows every token", () => {
    const p = crawlerPolicy(parseRobots(""));
    expect(Object.keys(p).length).toBe(AI_CRAWLERS.length);
    expect(Object.values(p).every((v) => v === "allow")).toBe(true);
  });

  test("Disallow: / for GPTBot only", () => {
    const p = crawlerPolicy(parseRobots("User-agent: GPTBot\nDisallow: /\n"));
    expect(p["GPTBot"]).toBe("disallow");
    expect(p["ClaudeBot"]).toBe("allow");
    expect(p["CCBot"]).toBe("allow");
  });

  test("multiple User-agent lines share one group", () => {
    const p = crawlerPolicy(parseRobots("User-agent: GPTBot\nUser-agent: CCBot\nUser-agent: Bytespider\nDisallow: /\n"));
    expect(p["GPTBot"]).toBe("disallow");
    expect(p["CCBot"]).toBe("disallow");
    expect(p["Bytespider"]).toBe("disallow");
    expect(p["PerplexityBot"]).toBe("allow");
  });

  test("the * group is the fallback", () => {
    const p = crawlerPolicy(parseRobots("User-agent: *\nDisallow: /\n"));
    expect(Object.values(p).every((v) => v === "disallow")).toBe(true);
  });

  test("a named group wins over *, matched case-insensitively", () => {
    const p = crawlerPolicy(parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: gptbot\nAllow: /\n"));
    expect(p["GPTBot"]).toBe("allow");
    expect(p["ClaudeBot"]).toBe("disallow");
  });

  test("Allow: / overrides Disallow: / by tie rule inside the group", () => {
    const p = crawlerPolicy(parseRobots("User-agent: GPTBot\nDisallow: /\nAllow: /\n"));
    expect(p["GPTBot"]).toBe("allow");
  });

  test("a longer Disallow beats a shorter Allow, but only for / when it is exactly /", () => {
    const p = crawlerPolicy(parseRobots("User-agent: ClaudeBot\nAllow: /\nDisallow: /private\n"));
    expect(p["ClaudeBot"]).toBe("allow");
  });

  test("Disallow limited to a subpath does not block the root", () => {
    expect(crawlerPolicy(parseRobots("User-agent: GPTBot\nDisallow: /admin/\n"))["GPTBot"]).toBe("allow");
  });

  test("an empty Disallow allows", () => {
    expect(crawlerPolicy(parseRobots("User-agent: GPTBot\nDisallow:\n"))["GPTBot"]).toBe("allow");
  });
});

describe("pure helpers", () => {
  test("parseContentSignals counts lines and invalid lines", () => {
    expect(parseContentSignals("User-agent: *\nContent-Signal: search=yes, ai-train=no\n")).toEqual({ lines: 1, invalid: 0 });
    expect(parseContentSignals("Content-Signal: search=maybe\ncontent-signal: ai-input=yes")).toEqual({ lines: 2, invalid: 1 });
    expect(parseContentSignals("User-agent: *\n")).toEqual({ lines: 0, invalid: 0 });
    expect(parseContentSignals("Content-Signal: \n").invalid).toBe(1);
  });

  test("looksLikeHtml", () => {
    expect(looksLikeHtml("<!DOCTYPE html><html></html>", "text/plain")).toBe(true);
    expect(looksLikeHtml("  <html lang=en>", null)).toBe(true);
    expect(looksLikeHtml("# Title\n[a](/b)", "text/plain")).toBe(false);
    expect(looksLikeHtml("# Title", "text/html")).toBe(false);
  });

  test("isJsonDocument accepts objects and arrays only", () => {
    expect(isJsonDocument('{"a":1}')).toBe(true);
    expect(isJsonDocument("[1]")).toBe(true);
    expect(isJsonDocument("<html>")).toBe(false);
    expect(isJsonDocument("42")).toBe(false);
  });

  test("visibleWordCount ignores scripts, styles, head and comments", () => {
    const html = "<html><head><title>One two</title><style>a b c</style></head><body><script>var x = 1 2 3</script><!-- hidden words --><p>Hello brave &amp; new world</p></body></html>";
    expect(visibleWordCount(html)).toBe(4);
  });

  test("hasFrameworkRoot", () => {
    expect(hasFrameworkRoot('<body><div id="root"></div>')).toBe(true);
    expect(hasFrameworkRoot("<div id='__next'>")).toBe(true);
    expect(hasFrameworkRoot("<app-root></app-root>")).toBe(true);
    expect(hasFrameworkRoot('<div id="main">')).toBe(false);
  });

  test("classifyLlmsTxt", () => {
    const ok = (body: string, type = "text/plain", status = 200): FetchResult => result(`${ORIGIN}/llms.txt`, { body, type, status });
    const good = "# Site\n\n> Summary\n\n- [Docs](https://site.test/docs): the docs\n";
    expect(classifyLlmsTxt(ok(good))).toBe("valid");
    expect(classifyLlmsTxt(ok("<!doctype html><html><body>Welcome home</body></html>", "text/html"))).toBe("missing");
    expect(classifyLlmsTxt(ok(good, "text/plain", 404))).toBe("missing");
    expect(classifyLlmsTxt(ok(""))).toBe("missing");
    expect(classifyLlmsTxt(ok("Just a paragraph of prose that is quite long enough to pass the length gate."))).toBe("invalid");
    expect(classifyLlmsTxt(ok("# T\n[a](/b)"))).toBe("invalid");
    expect(classifyLlmsTxt({ ...ok(good), body: null })).toBe("missing");
  });

  test("check ids are unique kebab-case", () => {
    expect(new Set(AGENTIC_CHECK_IDS).size).toBe(AGENTIC_CHECK_IDS.length);
    expect(AGENTIC_CHECK_IDS.every((i) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(i))).toBe(true);
  });
});

describe("agenticChecks() robots.txt", () => {
  test("a 5xx robots.txt is proven and skips the policy", async () => {
    const { results } = await run({ "/robots.txt": { status: 503, body: "" } });
    const r = one(results, "robots-unreachable");
    expect(r.status).toBe("proven");
    expect(r.severity).toBe("medium");
    expect(ids(results, "ai-crawler-policy").length).toBe(0);
  });

  test("a 429 robots.txt is not_examined", async () => {
    const { results } = await run({ "/robots.txt": { status: 429, body: "" } });
    expect(one(results, "robots-unreachable").status).toBe("not_examined");
    expect(ids(results, "ai-crawler-policy").length).toBe(0);
  });

  test("a 404 robots.txt is info and says crawling is allowed", async () => {
    const { results } = await run({});
    const r = one(results, "robots-unreachable");
    expect(r.severity).toBe("info");
    expect(r.summary).toContain("crawling is allowed");
  });

  test("an HTML page served as robots.txt carries no rules", async () => {
    const { results } = await run({ "/robots.txt": { body: "<html><body>User-agent: *\nDisallow: /</body></html>", type: "text/html" } });
    expect(one(results, "ai-crawler-policy").detail?.["outcome"]).toBe("all_allowed");
  });

  test("everything allowed gives one info result listing every token", async () => {
    const { results } = await run({ "/robots.txt": robots("User-agent: *\nDisallow: /admin\n") });
    const r = one(results, "ai-crawler-policy");
    expect(r.severity).toBe("info");
    expect(r.detail?.["GPTBot"]).toBe("allow");
    expect(Object.keys(r.detail ?? {}).length).toBe(AI_CRAWLERS.length + 1);
  });

  test("blocking only a training crawler is needs_check info, never a defect", async () => {
    const { results } = await run({ "/robots.txt": robots("User-agent: GPTBot\nDisallow: /\n") });
    const r = one(results, "ai-crawler-policy");
    expect(r.status).toBe("needs_check");
    expect(r.severity).toBe("info");
    expect(r.detail?.["GPTBot"]).toBe("disallow");
    expect(r.detail?.["OAI-SearchBot"]).toBe("allow");
    expect(r.summary).toContain("not a defect");
  });

  test("blocking search crawlers is needs_check medium", async () => {
    const { results } = await run({ "/robots.txt": robots("User-agent: OAI-SearchBot\nUser-agent: PerplexityBot\nDisallow: /\n") });
    const r = one(results, "ai-crawler-policy");
    expect(r.status).toBe("needs_check");
    expect(r.severity).toBe("medium");
    expect(r.count).toBe(2);
    expect(r.detail?.["outcome"]).toBe("search_blocked");
  });

  test("a wildcard block yields one result per kind with the right severities", async () => {
    const { results } = await run({ "/robots.txt": robots("User-agent: *\nDisallow: /\n") });
    const policies = ids(results, "ai-crawler-policy");
    expect(policies.map((p) => p.detail?.["outcome"]).sort()).toEqual(["search_blocked", "training_blocked", "user_blocked"]);
    expect(policies.every((p) => p.status === "needs_check")).toBe(true);
    expect(policies.filter((p) => p.severity === "medium").length).toBe(1);
  });

  test("no result ever calls a block high severity or proven", async () => {
    const { results } = await run({ "/robots.txt": robots("User-agent: *\nDisallow: /\n") });
    for (const p of ids(results, "ai-crawler-policy")) {
      expect(p.severity === "high").toBe(false);
      expect(p.status === "proven").toBe(false);
    }
  });
});

describe("agenticChecks() Content-Signal", () => {
  test("missing line", async () => {
    const { results } = await run({ "/robots.txt": robots("User-agent: *\nAllow: /\n") });
    const r = one(results, "content-signal-missing");
    expect(r.severity).toBe("info");
    expect(ids(results, "content-signal-invalid").length).toBe(0);
  });

  test("valid line produces neither result", async () => {
    const { results } = await run({ "/robots.txt": robots("User-agent: *\nContent-Signal: search=yes, ai-train=no\nAllow: /\n") });
    expect(ids(results, "content-signal-missing").length).toBe(0);
    expect(ids(results, "content-signal-invalid").length).toBe(0);
  });

  test("invalid line", async () => {
    const { results } = await run({ "/robots.txt": robots("User-agent: *\nContent-Signal: train=sometimes\n") });
    const r = one(results, "content-signal-invalid");
    expect(r.severity).toBe("info");
    expect(r.count).toBe(1);
  });
});

describe("agenticChecks() llms.txt", () => {
  const good = "# Site\n\n> Summary line\n\n- [Docs](https://site.test/docs): everything\n";

  test("missing is info and says it is optional", async () => {
    const { results } = await run({});
    const r = one(results, "llms-txt-missing");
    expect(r.severity).toBe("info");
    expect(r.summary).toContain("optional");
    expect(r.summary).toContain("not a ranking factor");
  });

  test("an HTML soft-404 served as llms.txt counts as missing", async () => {
    const { results } = await run({ "/llms.txt": { status: 200, type: "text/html", body: "<!doctype html><html><body>Welcome to our home page</body></html>" } });
    expect(one(results, "llms-txt-missing").status).toBe("proven");
    expect(ids(results, "llms-txt-invalid").length).toBe(0);
  });

  test("a valid file yields no llms result", async () => {
    const { results } = await run({ "/llms.txt": { body: good } });
    expect(ids(results, "llms-txt-missing").length).toBe(0);
    expect(ids(results, "llms-txt-invalid").length).toBe(0);
  });

  test("a file with no link is invalid", async () => {
    const { results } = await run({ "/llms.txt": { body: "# Title\n\nThis file has plenty of prose but no Markdown links at all." } });
    expect(one(results, "llms-txt-invalid").severity).toBe("info");
  });

  test("a 403 on llms.txt is not_examined", async () => {
    const { results } = await run({ "/llms.txt": { status: 403, body: "no" } });
    expect(one(results, "llms-txt-missing").status).toBe("not_examined");
  });

  test("llms-full.txt is a fact when real and absent when HTML", async () => {
    const real = await run({ "/llms-full.txt": { body: "# Full\n\nLots of content here, more than fifty characters long." } });
    expect(one(real.results, "llms-full-txt").status).toBe("proven");
    const html = await run({ "/llms-full.txt": { type: "text/html", body: "<html><body>home</body></html>" } });
    expect(ids(html.results, "llms-full-txt").length).toBe(0);
  });
});

describe("agenticChecks() soft-404 probe", () => {
  test("a catch-all that returns 200 is proven medium and uses the injected random", async () => {
    const { results, calls } = await run({}, { status: 200, type: "text/html", body: "<html><body>Welcome</body></html>" });
    const r = one(results, "soft-404-catchall");
    expect(r.status).toBe("proven");
    expect(r.severity).toBe("medium");
    expect(r.urls).toEqual([`${ORIGIN}/ss-probe-abc123`]);
    expect(calls.some((c) => c.url === `${ORIGIN}/ss-probe-abc123`)).toBe(true);
  });

  test("a real 404 gives no result", async () => {
    const { results } = await run({});
    expect(ids(results, "soft-404-catchall").length).toBe(0);
  });

  test("a 403 challenge on the probe is not_examined", async () => {
    const { results } = await run({ "/ss-probe-abc123": { status: 403, type: "text/html", body: "<html>Just a moment</html>" } });
    expect(one(results, "soft-404-catchall").status).toBe("not_examined");
  });

  test("a 429 on the probe is not_examined", async () => {
    const { results } = await run({ "/ss-probe-abc123": { status: 429, body: "" } });
    expect(one(results, "soft-404-catchall").status).toBe("not_examined");
  });

  test("a blocked-by-robots probe is not_examined", async () => {
    const { results } = await run({ "/ss-probe-abc123": { fetchStatus: "blocked_by_robots" } });
    expect(one(results, "soft-404-catchall").summary).toContain("blocked_by_robots");
  });

  test("a probe path is sanitised from odd random output", async () => {
    const f = fake({});
    await agenticChecks(ORIGIN, { fetch: f.fetch, random: () => "../x y?" });
    expect(f.calls.some((c) => c.url === `${ORIGIN}/ss-probe-xy`)).toBe(true);
  });
});

describe("agenticChecks() markdown, well-known, shell", () => {
  test("markdown delivery with Vary: Accept is a fact and asks for markdown", async () => {
    const { results, calls } = await run({ "/": { type: "text/markdown; charset=utf-8", body: "# Home\n", headers: { vary: "Accept-Encoding, Accept" } } });
    const r = one(results, "markdown-delivery");
    expect(r.status).toBe("proven");
    expect(r.detail?.["varyAccept"]).toBe(true);
    const homeCalls = calls.filter((c) => c.url === `${ORIGIN}/` && c.options?.headers?.["accept"] === "text/markdown");
    expect(homeCalls.length).toBe(1);
  });

  test("markdown without Vary is reported with varyAccept false", async () => {
    const { results } = await run({ "/": { type: "text/markdown", body: "# Home\n" } });
    expect(one(results, "markdown-delivery").detail?.["varyAccept"]).toBe(false);
  });

  test("an HTML home page is not markdown delivery", async () => {
    const { results } = await run({ "/": { type: "text/html", body: "<html><body>Hello</body></html>" } });
    expect(ids(results, "markdown-delivery").length).toBe(0);
  });

  test("well-known files: JSON counts, HTML soft-404 does not", async () => {
    const { results } = await run({
      "/.well-known/api-catalog": { type: "application/linkset+json", body: '{"linkset":[]}' },
      "/.well-known/agent-card.json": { type: "text/html", body: "<!doctype html><html><body>Hi</body></html>" },
      "/.well-known/ai-catalog.json": { type: "application/json", body: "not json at all" },
    });
    const r = one(results, "well-known-files");
    expect(r.count).toBe(1);
    expect(r.urls).toEqual([`${ORIGIN}/.well-known/api-catalog`]);
    expect(r.detail?.["api-catalog"]).toBe("json");
    expect(r.detail?.["agent-card.json"]).toBe("not_json");
    expect(r.detail?.["ai-catalog.json"]).toBe("not_json");
    expect(r.detail?.["oauth-protected-resource"]).toBe("absent");
  });

  test("well-known files all blocked is not_examined", async () => {
    const { results } = await run({
      "/.well-known/api-catalog": { status: 403 },
      "/.well-known/ai-catalog.json": { status: 403 },
      "/.well-known/agent-card.json": { status: 403 },
      "/.well-known/oauth-protected-resource": { status: 403 },
    });
    expect(one(results, "well-known-files").status).toBe("not_examined");
  });

  test("a tiny framework shell is needs_check, not thin", async () => {
    const { results } = await run({ "/": { type: "text/html", body: '<html><head><title>App</title></head><body><div id="root"></div><script src="/a.js"></script></body></html>' } });
    const r = one(results, "server-rendered-shell");
    expect(r.status).toBe("needs_check");
    expect(r.summary).toContain("could not be judged");
    expect(r.summary.toLowerCase()).not.toContain("thin");
    expect(r.detail?.["visibleWords"]).toBe(0);
  });

  test("a page with plenty of words and a root div is fine", async () => {
    const words = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
    const { results } = await run({ "/": { type: "text/html", body: `<html><body><div id="root"><p>${words}</p></div></body></html>` } });
    expect(ids(results, "server-rendered-shell").length).toBe(0);
  });

  test("a short page with no framework root is not flagged", async () => {
    const { results } = await run({ "/": { type: "text/html", body: "<html><body><p>Hi</p></body></html>" } });
    expect(ids(results, "server-rendered-shell").length).toBe(0);
  });
});

describe("agenticChecks() safety", () => {
  test("never exceeds the request budget, one request at a time, all on the origin", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const urls: string[] = [];
    const fetch: Fetcher = async (url) => {
      urls.push(url);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return result(url, { status: 404, type: "text/html", body: "<html></html>" });
    };
    await agenticChecks(ORIGIN, { fetch, random: () => "r" });
    expect(urls.length).toBeLessThanOrEqual(MAX_AGENTIC_REQUESTS);
    expect(maxInFlight).toBe(1);
    expect(urls.every((u) => u.startsWith(`${ORIGIN}/`))).toBe(true);
  });

  test("an origin with a path only uses the origin", async () => {
    const f = fake({});
    await agenticChecks("https://site.test/some/page?x=1", { fetch: f.fetch });
    expect(f.calls.every((c) => c.url.startsWith(`${ORIGIN}/`))).toBe(true);
    expect(f.calls[0]?.url).toBe(`${ORIGIN}/robots.txt`);
  });

  test("robots.txt is fetched without robots enforcement; pages keep it on", async () => {
    const f = fake({});
    await agenticChecks(ORIGIN, { fetch: f.fetch });
    expect(f.calls[0]?.options?.respectRobots).toBe(false);
    expect(f.calls.slice(1).every((c) => c.options?.respectRobots !== false)).toBe(true);
  });

  test("a throwing fetcher never crashes and yields not_examined results", async () => {
    const fetch: Fetcher = async () => {
      throw new Error("boom");
    };
    const results = await agenticChecks(ORIGIN, { fetch });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.status === "not_examined")).toBe(true);
  });

  test("a non-text (null) body never crashes", async () => {
    const fetch: Fetcher = async (url) => ({ ...result(url, { status: 200, type: "image/png" }), body: null });
    const results = await agenticChecks(ORIGIN, { fetch });
    expect(Array.isArray(results)).toBe(true);
  });

  test("an invalid origin is not_examined and makes no request", async () => {
    const f = fake({});
    const results = await agenticChecks("not a url", { fetch: f.fetch });
    expect(f.calls.length).toBe(0);
    expect(results[0]?.status).toBe("not_examined");
  });

  test("every emitted id is a declared id and no summary carries page text", async () => {
    const secret = "PAGE-TEXT-SENTINEL";
    const { results } = await run(
      { "/robots.txt": robots(`User-agent: GPTBot\nDisallow: /\n# ${secret}`), "/": { type: "text/html", body: `<html><body><div id="root">${secret}</div></body></html>` } },
      { status: 200, type: "text/html", body: `<html>${secret}</html>` },
    );
    const declared: readonly string[] = AGENTIC_CHECK_IDS;
    expect(results.every((r) => declared.includes(r.id))).toBe(true);
    expect(results.some((r) => JSON.stringify(r).includes(secret))).toBe(false);
  });
});
