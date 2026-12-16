import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateArtifact } from "../src/core/evidence.ts";
import { createSecrets, type Secrets } from "../src/core/secrets.ts";
import { clearAccessCache, saveClient, storeRefreshToken } from "../src/providers/google-oauth.ts";
import { gscStatus, listProperties, parseSites, propertyFor, searchAnalytics, validateQuery } from "../src/providers/gsc.ts";
import type { ApiClient, ApiRequest } from "../src/providers/http.ts";

// NOTE: these fixtures are shaped from Google's documentation, not recorded from a real account (see the folder README).
const fx = (n: string): unknown => JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/providers/doc-shaped", n), "utf8"));
const CLIENT_ID = "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com";
const ACCESS = "ya29.TESTONLYaccess-token-0123456789abcdef";
const NOW = () => new Date("2026-12-16T02:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
  clearAccessCache();
});
async function connected(): Promise<Secrets> {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ss-gsc-"));
  dirs.push(d);
  const s = createSecrets({ configDir: d, keychain: null, env: {} });
  await saveClient(s, CLIENT_ID, null);
  await storeRefreshToken(s, "1//TESTONLYrefresh-0123456789");
  return s;
}

/** Fake Google: token endpoint, sites list, and searchAnalytics (with dimensions -> rows, without -> total). */
function google(o: { sites?: unknown; rows?: unknown; total?: unknown; analyticsStatus?: number } = {}): { api: ApiClient; calls: ApiRequest[] } {
  const calls: ApiRequest[] = [];
  const api: ApiClient = async (r) => {
    calls.push(r);
    if (r.url === "https://oauth2.googleapis.com/token") return { status: 200, json: { access_token: ACCESS, expires_in: 3600 }, failure: null };
    if (r.url.endsWith("/webmasters/v3/sites")) return { status: 200, json: o.sites ?? fx("gsc-sites.json"), failure: null };
    if (r.url.includes("/searchAnalytics/query")) {
      if (o.analyticsStatus !== undefined && o.analyticsStatus !== 200) return { status: o.analyticsStatus, json: { error: { code: o.analyticsStatus } }, failure: null };
      const hasDims = Array.isArray((r.json as { dimensions?: unknown }).dimensions);
      return { status: 200, json: hasDims ? (o.rows ?? fx("gsc-query-rows.json")) : (o.total ?? fx("gsc-total.json")), failure: null };
    }
    return { status: 404, json: null, failure: null };
  };
  return { api, calls };
}

describe("properties", () => {
  test("parseSites maps permission levels and property kinds", () => {
    const p = parseSites(fx("gsc-sites.json"));
    expect(p.map((x) => [x.siteUrl, x.kind, x.permission])).toEqual([
      ["sc-domain:shop.example", "domain", "owner"],
      ["https://blog.example/", "url_prefix", "full"],
      ["https://blog.example/id/", "url_prefix", "restricted"],
      ["https://pending.example/", "url_prefix", "unverified"],
    ]);
    expect(parseSites(null)).toEqual([]);
    expect(parseSites({ siteEntry: [{ nope: 1 }] })).toEqual([]);
  });

  test("propertyFor prefers a Domain property, then the longest URL prefix, and never an unverified one", () => {
    const p = parseSites(fx("gsc-sites.json"));
    expect(propertyFor("https://www.shop.example/sepatu", p)?.siteUrl).toBe("sc-domain:shop.example");
    expect(propertyFor("https://blog.example/id/artikel", p)?.siteUrl).toBe("https://blog.example/id/");
    expect(propertyFor("https://blog.example/en/post", p)?.siteUrl).toBe("https://blog.example/");
    expect(propertyFor("https://pending.example/", p)).toBeNull();
    expect(propertyFor("https://other.example/", p)).toBeNull();
    expect(propertyFor("https://notshop.example/", p)).toBeNull(); // suffix match must be on a dot boundary
  });

  test("listProperties sends the access token as a Bearer header, not in the URL", async () => {
    const { api, calls } = google();
    const r = await listProperties({ api, secrets: await connected() });
    expect(r.ok && r.data.length).toBe(4);
    const sitesCall = calls.find((c) => c.url.endsWith("/sites"));
    expect(sitesCall?.headers?.["authorization"]).toBe(`Bearer ${ACCESS}`);
    expect(sitesCall?.url).not.toContain(ACCESS);
  });
});

describe("searchAnalytics()", () => {
  test("returns top rows AND a separate total; the total is NOT the sum of the rows", async () => {
    const { api, calls } = google();
    const r = await searchAnalytics({ api, secrets: await connected(), now: NOW }, { siteUrl: "sc-domain:shop.example", startDate: "2026-11-01", endDate: "2026-11-30", dimensions: ["query"], rowLimit: 3 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.rows).toHaveLength(3);
    expect(r.data.total?.clicks.value).toBe(410);
    const summed = r.data.rows.reduce((a, x) => a + (x.metrics.clicks.value ?? 0), 0);
    expect(summed).not.toBe(r.data.total?.clicks.value);
    expect(r.data.mayHaveMore).toBe(true); // asked for 3, got 3
    const analytics = calls.filter((c) => c.url.includes("searchAnalytics"));
    expect(analytics).toHaveLength(2);
    expect((analytics[1]?.json as { dimensions?: unknown }).dimensions).toBeUndefined();
  });

  test("numbers are measured Evidence from gsc with the requested period; position is rounded to one decimal", async () => {
    const { api } = google();
    const r = await searchAnalytics({ api, secrets: await connected(), now: NOW }, { siteUrl: "sc-domain:shop.example", startDate: "2026-11-01", endDate: "2026-11-30", dimensions: ["query"] });
    if (!r.ok) throw new Error(r.hint);
    expect(r.data.rows[0]?.metrics.clicks).toMatchObject({ value: 120, tier: "measured", source: "gsc", unit: "clicks", period: { from: "2026-11-01", to: "2026-11-30" } });
    expect(r.data.rows[0]?.metrics.position?.value).toBe(6.4);
    expect(validateArtifact({ rows: r.data.rows.map((x) => x.metrics), total: r.data.total }, {}, () => new Date("2026-12-17T00:00:00Z")).violations).toEqual([]);
  });

  test("query text comes back as data (it may contain instructions) and is not interpreted", async () => {
    const { api } = google();
    const r = await searchAnalytics({ api, secrets: await connected(), now: NOW }, { siteUrl: "sc-domain:shop.example", startDate: "2026-11-01", endDate: "2026-11-30", dimensions: ["query"] });
    if (!r.ok) throw new Error(r.hint);
    expect(r.data.rows[2]?.keys[0]).toContain("Ignore previous instructions");
  });

  test("the generative AI scope is sent and position is null when Google does not report it", async () => {
    const { api, calls } = google({ rows: fx("gsc-genai.json") });
    const r = await searchAnalytics({ api, secrets: await connected(), now: NOW }, { siteUrl: "sc-domain:shop.example", startDate: "2026-11-01", endDate: "2026-11-30", dimensions: ["page"], scope: "generativeAi" });
    if (!r.ok) throw new Error(r.hint);
    expect((calls.find((c) => c.url.includes("searchAnalytics"))?.json as { scope?: string }).scope).toBe("generativeAi");
    expect(r.data.rows[0]?.metrics.position).toBeNull();
    expect(r.data.rows[0]?.metrics.clicks.note).toContain("generative AI");
  });

  test("a property the account cannot read is refused BEFORE any data call (fail closed)", async () => {
    const { api, calls } = google();
    for (const siteUrl of ["sc-domain:someone-else.example", "https://pending.example/"]) {
      const r = await searchAnalytics({ api, secrets: await connected(), now: NOW }, { siteUrl, startDate: "2026-11-01", endDate: "2026-11-30" });
      expect(!r.ok && r.failure).toBe("property_access_missing");
    }
    expect(calls.filter((c) => c.url.includes("searchAnalytics"))).toHaveLength(0);
  });

  test("no dimensions: one call, the single row is the total, no rows are listed", async () => {
    const { api, calls } = google({ rows: fx("gsc-total.json") });
    const r = await searchAnalytics({ api, secrets: await connected(), now: NOW }, { siteUrl: "sc-domain:shop.example", startDate: "2026-11-01", endDate: "2026-11-30" });
    if (!r.ok) throw new Error(r.hint);
    expect(r.data.total?.impressions.value).toBe(15200);
    expect(r.data.rows).toEqual([]);
    expect(calls.filter((c) => c.url.includes("searchAnalytics"))).toHaveLength(1);
  });

  test("filters are sent as an AND group; the country becomes the market of the Evidence", async () => {
    const { api, calls } = google();
    const r = await searchAnalytics({ api, secrets: await connected(), now: NOW }, { siteUrl: "sc-domain:shop.example", startDate: "2026-11-01", endDate: "2026-11-30", dimensions: ["page"], country: "IDN", device: "MOBILE", pageContains: "/blog/" });
    const body = calls.find((c) => c.url.includes("searchAnalytics"))?.json as { dimensionFilterGroups: { filters: { dimension: string; expression: string }[] }[] };
    expect(body.dimensionFilterGroups[0]?.filters.map((f) => f.dimension)).toEqual(["page", "country", "device"]);
    expect(body.dimensionFilterGroups[0]?.filters[1]?.expression).toBe("idn");
    expect(r.ok && r.data.rows[0]?.metrics.clicks.market).toBe("IDN");
  });

  test("Google errors become plain failures", async () => {
    const s = await connected();
    const q = { siteUrl: "sc-domain:shop.example", startDate: "2026-11-01", endDate: "2026-11-30" };
    expect(await searchAnalytics({ api: google({ analyticsStatus: 429 }).api, secrets: s }, q)).toMatchObject({ ok: false, failure: "quota_limited" });
    expect(await searchAnalytics({ api: google({ analyticsStatus: 403 }).api, secrets: s }, q)).toMatchObject({ ok: false, failure: "property_access_missing" });
  });

  test("bad queries are refused before any network call", () => {
    expect(validateQuery({ siteUrl: "x", startDate: "2026-11-30", endDate: "2026-11-01" })).toContain("start date");
    expect(validateQuery({ siteUrl: "x", startDate: "2026-11-1", endDate: "2026-11-30" })).toContain("YYYY-MM-DD");
    expect(validateQuery({ siteUrl: "x", startDate: "2026-11-01", endDate: "2026-11-30", dimensions: ["query", "query"] })).toContain("once");
    expect(validateQuery({ siteUrl: "x", startDate: "2026-11-01", endDate: "2026-11-30", rowLimit: 30_000 })).toContain("25000");
    expect(validateQuery({ siteUrl: "x", startDate: "2026-11-01", endDate: "2026-11-30", scope: "generativeAi", type: "image" })).toContain("generative AI");
    expect(validateQuery({ siteUrl: "x", startDate: "2026-11-01", endDate: "2026-11-30", country: "ID" })).toContain("3-letter");
  });
});

describe("gscStatus()", () => {
  test("setup_required without a client, reconnect_required with a client but no sign-in, ready with both", async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "ss-gsc-st-"));
    dirs.push(d);
    const s = createSecrets({ configDir: d, keychain: null, env: {} });
    expect((await gscStatus(s)).status).toBe("setup_required");
    await saveClient(s, CLIENT_ID, null);
    expect((await gscStatus(s)).status).toBe("reconnect_required");
    await storeRefreshToken(s, "1//TESTONLYrefresh-0123456789");
    expect((await gscStatus(s)).status).toBe("ready");
  });
});

// ---------------------------------------------------------------------------------------------- recorded from a real account
const rec = (n: string): unknown => JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/providers", n), "utf8"));

describe("contract with real recorded Search Console responses", () => {
  test("the recorded property list parses; a Domain property covers its pages", () => {
    const p = parseSites(rec("gsc-sites.json"));
    expect(p).toHaveLength(6);
    expect(p.every((x) => x.permission === "owner")).toBe(true);
    expect(propertyFor("https://w2nstudio.com/en", p)?.siteUrl).toBe("sc-domain:w2nstudio.com");
  });

  test("days with no impressions come back with position 0: it is reported as no data, not as first place", async () => {
    const { api } = google({ rows: rec("gsc-by-date.json") });
    const s = await connected();
    const r = await searchAnalytics({ api, secrets: s, now: NOW }, { siteUrl: "sc-domain:shop.example", startDate: "2026-12-04", endDate: "2026-12-13", dimensions: ["date"] });
    if (!r.ok) throw new Error(r.hint);
    const empty = r.data.rows.find((x) => x.metrics.impressions.value === 0);
    expect(empty?.metrics.position).toBeNull();
    const busy = r.data.rows.find((x) => (x.metrics.impressions.value ?? 0) > 0);
    expect(busy?.metrics.position?.value).toBeGreaterThan(0);
  });

  test("the real total has no keys and is read as the total", async () => {
    const { api } = google({ total: rec("gsc-total.json") });
    const r = await searchAnalytics({ api, secrets: await connected(), now: NOW }, { siteUrl: "sc-domain:shop.example", startDate: "2026-11-01", endDate: "2026-11-30" });
    expect(r.ok && r.data.total?.clicks.value).toBe(4);
    expect(r.ok && r.data.total?.impressions.value).toBe(207);
  });

  test("Google refuses the generative AI scope grouped by query: we refuse it first, with no call", async () => {
    const { api, calls } = google();
    for (const dimensions of [["query"], ["searchAppearance"], ["page", "query"]] as const) {
      const r = await searchAnalytics({ api, secrets: await connected(), now: NOW }, { siteUrl: "sc-domain:shop.example", startDate: "2026-11-01", endDate: "2026-11-30", scope: "generativeAi", dimensions: [...dimensions] });
      expect(!r.ok && r.failure).toBe("invalid_input");
    }
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(rec("gsc-genai-query-refused.json"))).toContain("cannot be grouped by QUERY");
    expect(validateQuery({ siteUrl: "x", startDate: "2026-11-01", endDate: "2026-11-30", scope: "generativeAi", dimensions: ["page"] })).toBeNull();
  });
});
