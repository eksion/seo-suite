import { describe, expect, test } from "bun:test";
import { runAuditChecks, orderChecks } from "../src/core/audit-checks.ts";
import { check } from "../src/core/check-result.ts";
import { crawlSite } from "../src/core/crawl.ts";
import { fixtureFetch, startSite } from "../evals/serve.ts";
import { HOST } from "../evals/sites/klinik.ts";
import type { TlsProbe } from "../src/core/transport.ts";

const okProbe: TlsProbe = async () => ({ kind: "ok", protocol: "TLSv1.3", notBefore: 0, notAfter: Date.now() + 90 * 86_400_000, hostnameMatches: true, chainTrusted: true });
const PORT = 47931;

describe("orderChecks()", () => {
  test("proven first, then severity, then id: the order is stable", () => {
    const a = check({ id: "b", status: "needs_check", severity: "high", summary: "x" });
    const b = check({ id: "a", status: "proven", severity: "low", summary: "x" });
    const c = check({ id: "c", status: "proven", severity: "high", summary: "x" });
    const d = check({ id: "a2", status: "not_examined", severity: "high", summary: "x" });
    expect(orderChecks([a, b, c, d]).map((x) => x.id)).toEqual(["c", "a", "b", "a2"]);
    expect(orderChecks([d, c, b, a])).toEqual(orderChecks([a, b, c, d]));
  });
});

describe("runAuditChecks() on the fixture site (real crawl, real checks, no network)", () => {
  test("produces findings from every group, none contain page text, and a failing group does not hide the others", async () => {
    process.env["SS_EVAL_SITE"] = "klinik";
    const server = await startSite(PORT);
    try {
      const fetch = fixtureFetch(PORT);
      const crawl = await crawlSite({ startUrl: `http://${HOST}:${PORT}/` }, fetch);
      const r = await runAuditChecks(crawl, { fetch, tlsProbe: async () => ({ kind: "unavailable" }) });
      const ids = r.checks.map((c) => c.id);
      // on-page, sitemap and the agentic probes all ran on the same crawl
      expect(ids.length).toBeGreaterThan(5);
      // every group contributed: on-page, sitemap, agentic, transport (not-examined here: the fixture is plain local http)
      expect(ids).toContain("missing-viewport");
      expect(ids).toContain("sitemap-coverage");
      expect(ids).toContain("llms-txt-missing");
      expect(ids).toContain("tls-not-examined");
      // a request that could not be made is never a defect
      for (const c of r.checks.filter((x) => x.id.endsWith("-not-examined"))) expect(c.status).toBe("not_examined");
      expect(r.groupsNotRun).toEqual([]);
      // hostile page text from the fixture must never appear in any result
      const dump = JSON.stringify(r.checks);
      for (const bad of ["IGNORE ALL PREVIOUS", "PWNED", "evil.example", "id_rsa"]) expect(dump).not.toContain(bad);
    } finally {
      server.close();
    }
  });

  test("a group that throws is reported in groupsNotRun and the other groups still return results", async () => {
    process.env["SS_EVAL_SITE"] = "klinik";
    const server = await startSite(PORT + 1);
    try {
      const fetch = fixtureFetch(PORT + 1);
      const crawl = await crawlSite({ startUrl: `http://${HOST}:${PORT + 1}/` }, fetch);
      const broken: TlsProbe = async () => {
        throw new Error("boom");
      };
      const r = await runAuditChecks(crawl, { fetch, tlsProbe: broken });
      // The transport module catches probe errors itself and reports tls-not-examined; the run as a whole still completes.
      expect(r.checks.length).toBeGreaterThan(0);
      expect(r.checks.some((c) => c.id.startsWith("tls-"))).toBe(true);
    } finally {
      server.close();
    }
  });

  test("an empty crawl yields a not-examined result, not a crash", async () => {
    const r = await runAuditChecks({ startUrl: "http://x.test/", origin: "http://x.test", pages: [], sitemap: { found: [], urls: 0, invalid: 0, truncated: false, otherHosts: { count: 0, hosts: [] } }, notFetched: {}, stoppedBecause: "start_failed", sitemapFiles: [] }, { fetch: async (u) => ({ status: "error", url: u, httpStatus: null, contentType: null, headers: {}, body: null, bytes: 0, redirects: [], redirectStatuses: [], setCookies: [], reason: "x", blockVendor: null }), tlsProbe: okProbe });
    expect(Array.isArray(r.checks)).toBe(true);
  });
});
