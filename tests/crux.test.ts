import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateArtifact } from "../src/core/evidence.ts";
import { createSecrets } from "../src/core/secrets.ts";
import type { ApiClient, ApiRequest } from "../src/providers/http.ts";
import { cruxStatus, parseCrux, parseCruxHistory, ratingOf, runCrux, runCruxHistory, trendOf } from "../src/providers/crux.ts";

const fx = (n: string): unknown => JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/providers", n), "utf8"));
const NOW = () => new Date("2026-12-16T02:00:00Z");
const KEY = "AIzaSyTESTONLYnotarealkey_0123456789abc";
const origin = { kind: "origin", value: "https://web.dev" } as const;
const secrets = (env: Record<string, string> = { SEO_SUITE_CRUX_API_KEY: KEY }) => createSecrets({ configDir: fs.mkdtempSync(path.join(os.tmpdir(), "ss-crux-")), keychain: null, env });
const fake = (status: number, json: unknown): { api: ApiClient; calls: ApiRequest[] } => {
  const calls: ApiRequest[] = [];
  return { calls, api: async (r) => (calls.push(r), { status, json, failure: null }) };
};

describe("parseCrux() on recorded responses", () => {
  const r = parseCrux(fx("crux-origin-phone.json"), { target: origin, formFactor: "PHONE" }, NOW);

  test("p75 values are measured Evidence tagged with the 28-day period Google reported", () => {
    expect(r?.period).toEqual({ from: "2026-11-17", to: "2026-12-14" });
    expect(r?.metrics.lcp?.p75).toMatchObject({ value: 3055, tier: "measured", source: "crux", unit: "ms", period: { from: "2026-11-17", to: "2026-12-14" } });
    expect(r?.metrics.inp?.p75.value).toBe(200);
    expect(r?.formFactor).toBe("PHONE");
  });

  test("CLS arrives as a string and is parsed to a number", () => {
    expect(r?.metrics.cls?.p75.value).toBe(0.03);
    expect(r?.metrics.cls?.p75.unit).toBe("unitless");
  });

  test("the rating is computed by code from p75 against Google's published thresholds", () => {
    expect(r?.metrics.lcp?.rating).toBe("needs_improvement"); // 3055 ms: between 2500 and 4000
    expect(r?.metrics.inp?.rating).toBe("good"); // 200 ms is exactly the good edge
    expect(r?.metrics.cls?.rating).toBe("good");
    expect(r?.metrics.ttfb?.rating).toBe("poor"); // 1928 ms
  });

  test("the three band shares add up to about 1 and are Evidence", () => {
    const s = r?.metrics.lcp?.shares;
    const sum = (s?.good.value ?? 0) + (s?.needsImprovement.value ?? 0) + (s?.poor.value ?? 0);
    expect(sum).toBeGreaterThan(0.99);
    expect(sum).toBeLessThan(1.01);
    expect(s?.good.unit).toBe("share");
  });

  test("the whole result passes the evidence validator", () => {
    expect(validateArtifact({ metrics: r?.metrics }, {}, () => new Date("2026-12-17T00:00:00Z")).violations).toEqual([]);
  });

  test("only the metrics in the fixed list are returned (no experimental extras)", () => {
    expect(Object.keys(r?.metrics ?? {}).sort()).toEqual(["cls", "fcp", "inp", "lcp", "ttfb"]);
  });

  test("a page-level record parses the same way", () => {
    const p = parseCrux(fx("crux-url-phone.json"), { target: { kind: "url", value: "https://web.dev/" }, formFactor: "PHONE" }, NOW);
    expect(p?.metrics.lcp?.p75.value).toBe(2975);
    expect(p?.metrics.cls?.p75.value).toBe(0.01);
  });

  test("garbage in gives null, not a crash", () => {
    for (const bad of [null, "x", {}, { record: {} }, { record: { metrics: {}, collectionPeriod: {} } }]) {
      expect(parseCrux(bad, { target: origin }, NOW)).toBeNull();
    }
  });

  test("a metric with a damaged histogram is skipped, the others stay", () => {
    const j = structuredClone(fx("crux-origin-phone.json")) as { record: { metrics: Record<string, { histogram: unknown[] }> } };
    j.record.metrics["largest_contentful_paint"] = { histogram: [{ start: 0, density: 0.5 }] } as never;
    const p = parseCrux(j, { target: origin }, NOW);
    expect(p?.metrics.lcp).toBeUndefined();
    expect(p?.metrics.inp).toBeDefined();
  });
});

describe("ratingOf() and the edges", () => {
  test("at the good edge is good, just above is needs_improvement, above the poor edge is poor", () => {
    expect(ratingOf(2500, 2500, 4000)).toBe("good");
    expect(ratingOf(2501, 2500, 4000)).toBe("needs_improvement");
    expect(ratingOf(4000, 2500, 4000)).toBe("needs_improvement");
    expect(ratingOf(4001, 2500, 4000)).toBe("poor");
    expect(ratingOf(0.1, 0.1, 0.25)).toBe("good");
  });
});

describe("history", () => {
  const h = parseCruxHistory(fx("crux-history-origin.json"), { target: origin, formFactor: "PHONE" }, NOW);

  test("returns 25 weekly windows, oldest first, with measured Evidence per window", () => {
    expect(h?.series.lcp).toHaveLength(25);
    expect(h?.series.lcp?.[0]?.period).toEqual({ from: "2026-05-31", to: "2026-06-27" });
    expect(h?.series.lcp?.[24]?.period.to).toBe("2026-12-12");
    expect(h?.series.lcp?.[0]?.p75).toMatchObject({ value: 2871, tier: "measured", source: "crux" });
  });

  test("the history passes the evidence validator", () => {
    expect(validateArtifact({ s: h?.series }, {}, () => new Date("2026-12-17T00:00:00Z")).violations).toEqual([]);
  });

  test("the trend is computed by code from the last four windows against the four before", () => {
    expect(["better", "worse", "flat"]).toContain(h?.trend.lcp ?? "missing");
    expect(trendOf([100, 100, 100, 100, 80, 80, 80, 80])).toBe("better");
    expect(trendOf([100, 100, 100, 100, 130, 130, 130, 130])).toBe("worse");
    expect(trendOf([100, 100, 100, 100, 102, 102, 102, 102])).toBe("flat");
  });

  test("not enough windows or gaps give 'unknown', never a guess", () => {
    expect(trendOf([1, 2, 3])).toBe("unknown");
    expect(trendOf([100, null, 100, 100, 80, 80, 80, 80])).toBe("unknown");
  });

  test("a window with no value is null, not zero", () => {
    const j = structuredClone(fx("crux-history-origin.json")) as { record: { metrics: { largest_contentful_paint: { percentilesTimeseries: { p75s: (number | null)[] } } } } };
    j.record.metrics.largest_contentful_paint.percentilesTimeseries.p75s[3] = null;
    const g = parseCruxHistory(j, { target: origin }, NOW);
    expect(g?.series.lcp?.[3]?.p75).toBeNull();
  });
});

describe("runCrux()", () => {
  test("POSTs to queryRecord with the key in a header, the origin only, the fixed metric list, and no key in the URL or body", async () => {
    const { api, calls } = fake(200, fx("crux-origin-phone.json"));
    const out = await runCrux({ api, secrets: secrets(), now: NOW }, { target: { kind: "origin", value: "https://web.dev/some/page?x=1" }, formFactor: "PHONE" });
    expect(out.ok).toBe(true);
    const c = calls[0] as ApiRequest;
    expect(c.method).toBe("POST");
    expect(c.url).toBe("https://chromeuxreport.googleapis.com/v1/records:queryRecord");
    expect(c.headers?.["x-goog-api-key"]).toBe(KEY);
    expect(JSON.stringify(c.json)).not.toContain(KEY);
    expect((c.json as { origin: string }).origin).toBe("https://web.dev");
    expect((c.json as { metrics: string[] }).metrics).toContain("largest_contentful_paint");
  });

  test("uses the PageSpeed key when no separate key is stored (one Google key can serve both)", async () => {
    const { api, calls } = fake(200, fx("crux-origin-phone.json"));
    const out = await runCrux({ api, secrets: secrets({ SEO_SUITE_PAGESPEED_API_KEY: KEY }), now: NOW }, { target: origin });
    expect(out.ok).toBe(true);
    expect(calls[0]?.headers?.["x-goog-api-key"]).toBe(KEY);
  });

  test("a 404 'data not found' is reported as not_found with an honest explanation, not as an error or zero", async () => {
    const out = await runCrux({ api: fake(404, fx("crux-error-not-found.json")).api, secrets: secrets(), now: NOW }, { target: { kind: "origin", value: "https://small-site.example" } });
    expect(!out.ok && out.failure).toBe("not_found");
    if (!out.ok) {
      expect(out.hint).toContain("too few Chrome visits");
      expect(out.hint).toContain("not zero");
    }
  });

  test("the recorded 'API not enabled' answer says what to enable", async () => {
    const out = await runCrux({ api: fake(403, fx("crux-error-api-not-enabled.json")).api, secrets: secrets(), now: NOW }, { target: origin });
    expect(!out.ok && out.failure).toBe("api_not_enabled");
    if (!out.ok) expect(out.hint).toContain("enable that API");
  });

  test("no key means setup_required and no call", async () => {
    const { api, calls } = fake(200, {});
    const out = await runCrux({ api, secrets: secrets({}), now: NOW }, { target: origin });
    expect(!out.ok && out.failure).toBe("setup_required");
    expect(calls).toHaveLength(0);
  });

  test("a bad address is rejected before any call", async () => {
    const { api, calls } = fake(200, {});
    for (const v of ["nope", "ftp://x.test", "javascript:1"]) {
      expect((await runCrux({ api, secrets: secrets(), now: NOW }, { target: { kind: "url", value: v } })).ok).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  test("the key never appears in any failure", async () => {
    const echoed = { error: { code: 403, message: `denied for ${KEY}`, details: [{ reason: "ACCESS_DENIED" }] } };
    const out = await runCrux({ api: fake(403, echoed).api, secrets: secrets(), now: NOW }, { target: origin });
    expect(JSON.stringify(out)).not.toContain(KEY);
  });
});

describe("runCruxHistory() and status", () => {
  test("calls queryHistoryRecord and returns a series", async () => {
    const { api, calls } = fake(200, fx("crux-history-origin.json"));
    const out = await runCruxHistory({ api, secrets: secrets(), now: NOW }, { target: origin, formFactor: "PHONE" });
    expect(calls[0]?.url).toContain("queryHistoryRecord");
    expect(out.ok && out.data.series.lcp?.length).toBe(25);
  });

  test("status is ready with a stored key (either name) and setup_required without, with no network", async () => {
    expect((await cruxStatus(secrets({}))).status).toBe("setup_required");
    expect((await cruxStatus(secrets())).status).toBe("ready");
    expect((await cruxStatus(secrets({ SEO_SUITE_PAGESPEED_API_KEY: KEY }))).status).toBe("ready");
  });
});
