import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateArtifact } from "../src/core/evidence.ts";
import { createSecrets } from "../src/core/secrets.ts";
import type { ApiClient, ApiRequest } from "../src/providers/http.ts";
import { pagespeedStatus, parsePageSpeed, runPageSpeed } from "../src/providers/pagespeed.ts";

const fx = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/providers", name), "utf8"));
const NOW = () => new Date("2026-12-16T02:00:00Z");
const KEY = "AIzaSyTESTONLYnotarealkey_0123456789abc";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ss-ps-"));
const secrets = (withKey: boolean) => {
  const s = createSecrets({ configDir: fs.mkdtempSync(path.join(dir, "c-")), keychain: null, env: withKey ? { SEO_SUITE_PAGESPEED_API_KEY: KEY } : {} });
  return s;
};
const fake = (status: number, json: unknown, failure: "timeout" | "network" | "too_large" | null = null): { api: ApiClient; calls: ApiRequest[] } => {
  const calls: ApiRequest[] = [];
  return { calls, api: async (r) => (calls.push(r), { status, json, failure }) };
};

describe("parsePageSpeed() on recorded responses", () => {
  test("a page with real-visitor data: lab numbers are 'estimated', field numbers are 'measured' with p75 and Google's verdict", () => {
    const r = parsePageSpeed(fx("psi-with-field-data.json"), "https://web.dev/", "mobile", NOW);
    expect(r).not.toBeNull();
    if (r === null) return;
    expect(r.lab["lcp"]?.tier).toBe("estimated");
    expect(r.lab["lcp"]?.source).toBe("pagespeed_lab");
    expect(r.lab["lcp"]?.unit).toBe("ms");
    expect(r.fieldPage?.["lcp"]?.p75.tier).toBe("measured");
    expect(r.fieldPage?.["lcp"]?.p75.source).toBe("crux");
    expect(r.fieldPage?.["lcp"]?.p75.value).toBe(2975);
    expect(r.fieldPage?.["lcp"]?.category).toBe("AVERAGE");
    expect(r.fieldPage?.["inp"]?.p75.value).toBe(214);
  });

  test("the field CLS value is scaled by 100 (Google sends 1 for 0.01)", () => {
    const r = parsePageSpeed(fx("psi-with-field-data.json"), "https://web.dev/", "mobile", NOW);
    expect(r?.fieldPage?.["cls"]?.p75.value).toBe(0.01);
    expect(r?.fieldPage?.["cls"]?.p75.unit).toBe("unitless");
  });

  test("a small site has no field data: fieldPage and fieldOrigin are null, never zeros", () => {
    const r = parsePageSpeed(fx("psi-no-field-data.json"), "https://site.example/", "mobile", NOW);
    expect(r?.fieldPage).toBeNull();
    expect(r?.fieldOrigin).toBeNull();
    expect(r?.lab["lcp"]?.value).toBe(1279);
  });

  test("Lighthouse scores are 0-100 points with a note that they are Google's, not an SEO Suite score", () => {
    const r = parsePageSpeed(fx("psi-no-field-data.json"), "https://site.example/", "mobile", NOW);
    expect(r?.scores.performance.value).toBe(100);
    expect(r?.scores.accessibility.value).toBe(97);
    expect(r?.scores.performance.unit).toBe("points");
    expect(r?.scores.performance.note).toContain("not an SEO Suite score");
  });

  test("opportunities are sorted by estimated saving and marked as estimates", () => {
    const r = parsePageSpeed(fx("psi-with-field-data.json"), "https://web.dev/", "mobile", NOW);
    expect(r?.opportunities.length).toBeGreaterThan(0);
    expect(r?.opportunities[0]?.audit).toBe("unused-css-rules");
    expect(r?.opportunities[0]?.savingsMs.tier).toBe("estimated");
  });

  test("every number leaves as Evidence: the whole result passes the evidence validator", () => {
    const r = parsePageSpeed(fx("psi-with-field-data.json"), "https://web.dev/", "mobile", NOW);
    const check = validateArtifact({ lab: r?.lab, scores: r?.scores, field: r?.fieldPage, opportunities: r?.opportunities }, {}, () => new Date("2026-12-17T00:00:00Z"));
    expect(check.violations).toEqual([]);
  });

  test("a response with no Lighthouse result is null, not a crash", () => {
    expect(parsePageSpeed({ kind: "x" }, "https://a.test/", "mobile", NOW)).toBeNull();
    expect(parsePageSpeed(null, "https://a.test/", "mobile", NOW)).toBeNull();
    expect(parsePageSpeed("text", "https://a.test/", "mobile", NOW)).toBeNull();
  });

  test("a metric Lighthouse did not report is value null with a note, not 0", () => {
    const j = structuredClone(fx("psi-no-field-data.json")) as { lighthouseResult: { audits: Record<string, unknown> } };
    delete j.lighthouseResult.audits["total-blocking-time"];
    const r = parsePageSpeed(j, "https://site.example/", "mobile", NOW);
    expect(r?.lab["tbt"]?.value).toBeNull();
    expect(r?.lab["tbt"]?.note).toContain("did not report");
  });
});

describe("runPageSpeed()", () => {
  test("sends the key in a header, never in the URL, and asks for the four categories", async () => {
    const { api, calls } = fake(200, fx("psi-no-field-data.json"));
    const out = await runPageSpeed({ api, secrets: secrets(true), now: NOW }, "https://site.example/", "mobile");
    expect(out.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).not.toContain(KEY);
    expect(calls[0]?.url).not.toContain("key=");
    expect(calls[0]?.headers?.["x-goog-api-key"]).toBe(KEY);
    expect(calls[0]?.url).toContain("strategy=MOBILE");
    for (const c of ["PERFORMANCE", "SEO", "ACCESSIBILITY", "BEST_PRACTICES"]) expect(calls[0]?.url).toContain(`category=${c}`);
  });

  test("without a stored key it says setup_required and makes no network call", async () => {
    const { api, calls } = fake(200, {});
    const out = await runPageSpeed({ api, secrets: secrets(false) }, "https://site.example/", "desktop");
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.failure).toBe("setup_required");
      expect(out.hint).toContain("ss connect pagespeed");
    }
    expect(calls).toHaveLength(0);
  });

  test("an invalid address is rejected before any call", async () => {
    const { api, calls } = fake(200, {});
    for (const bad of ["not a url", "ftp://x.test/", "javascript:alert(1)"]) {
      const out = await runPageSpeed({ api, secrets: secrets(true) }, bad, "mobile");
      expect(out.ok).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  test("a recorded 'API key not valid' answer becomes key_invalid with a fixed hint (no vendor text)", async () => {
    const { api } = fake(400, fx("psi-error-invalid-key.json"));
    const out = await runPageSpeed({ api, secrets: secrets(true) }, "https://site.example/", "mobile");
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.failure).toBe("key_invalid");
      expect(out.hint).toContain("ss connect");
      expect(out.hint).not.toContain("API key not valid. Please pass");
    }
  });

  test("a recorded quota answer becomes quota_limited", async () => {
    const { api } = fake(429, fx("psi-error-no-key-quota.json"));
    const out = await runPageSpeed({ api, secrets: secrets(true) }, "https://site.example/", "mobile");
    expect(!out.ok && out.failure).toBe("quota_limited");
  });

  test("timeouts and network errors are 'unavailable', never thrown", async () => {
    for (const f of ["timeout", "network"] as const) {
      const out = await runPageSpeed({ api: fake(0, null, f).api, secrets: secrets(true) }, "https://site.example/", "mobile");
      expect(!out.ok && out.failure).toBe("unavailable");
    }
  });

  test("an error hint never contains the key even if a vendor message echoed it", async () => {
    const echoed = { error: { code: 400, message: `bad key ${KEY}`, details: [{ reason: "API_KEY_INVALID" }] } };
    const out = await runPageSpeed({ api: fake(400, echoed).api, secrets: secrets(true) }, "https://site.example/", "mobile");
    expect(JSON.stringify(out)).not.toContain(KEY);
  });

  test("a 200 answer with no Lighthouse result is reported as unavailable", async () => {
    const out = await runPageSpeed({ api: fake(200, { kind: "pagespeedonline#result" }).api, secrets: secrets(true) }, "https://site.example/", "mobile");
    expect(!out.ok && out.failure).toBe("unavailable");
  });
});

describe("pagespeedStatus()", () => {
  test("setup_required without a key, ready with one, and it never calls the network", async () => {
    expect((await pagespeedStatus(secrets(false))).status).toBe("setup_required");
    expect((await pagespeedStatus(secrets(true))).status).toBe("ready");
  });
});
