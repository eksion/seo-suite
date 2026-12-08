import { describe, expect, test } from "bun:test";
import {
  aggregate,
  evidence,
  EvidenceError,
  renderValue,
  validateArtifact,
  weakest,
  type Evidence,
  type EvidenceMeta,
} from "../src/core/evidence.ts";

const FIXED = () => new Date("2026-12-07T00:00:00.000Z");
const gscMeta: EvidenceMeta = {
  tier: "measured",
  source: "gsc",
  market: "ID",
  period: { from: "2026-09-01", to: "2026-11-30" },
  unit: "impressions",
};

describe("evidence()", () => {
  test("sets collected_at in code", () => {
    const e = evidence(1200, gscMeta, FIXED);
    expect(e.collected_at).toBe("2026-12-07T00:00:00.000Z");
  });

  test("zero is a measurement, null is unavailable, and they stay distinct", () => {
    expect(evidence(0, gscMeta, FIXED).value).toBe(0);
    expect(evidence(null, gscMeta, FIXED).value).toBeNull();
  });

  test("E2/E3: a relative Trends index cannot be labelled searches/month", () => {
    const meta: EvidenceMeta = { tier: "relative", source: "trends_rss", market: "ID", period: null, unit: "searches/month" };
    expect(() => evidence(85, meta, FIXED)).toThrow(EvidenceError);
    expect(() => evidence(85, meta, FIXED)).toThrow(/E3/);
  });

  test("E2: hypothesis cannot carry searches/month", () => {
    const meta: EvidenceMeta = { tier: "hypothesis", source: "model", market: null, period: null, unit: "searches/month" };
    expect(() => evidence(500, meta, FIXED)).toThrow(/E2/);
  });

  test("E3: relative values need a relative unit", () => {
    const bad: EvidenceMeta = { tier: "relative", source: "trends_rss", market: "ID", period: null, unit: "clicks" };
    expect(() => evidence(10, bad, FIXED)).toThrow(/E3/);
    const ok: EvidenceMeta = { ...bad, unit: "index0-100" };
    expect(evidence(85, ok, FIXED).value).toBe(85);
  });

  test("E4: hypothesis may only carry a count", () => {
    const meta: EvidenceMeta = { tier: "hypothesis", source: "model", market: null, period: null, unit: "impressions" };
    expect(() => evidence(10, meta, FIXED)).toThrow(/E4/);
    expect(evidence(3, { ...meta, unit: "count" }, FIXED).value).toBe(3);
  });

  test("E5: measured needs an allow-listed source", () => {
    const meta: EvidenceMeta = { tier: "measured", source: "some_scraper", market: null, period: null, unit: "clicks" };
    expect(() => evidence(5, meta, FIXED)).toThrow(/E5/);
  });

  test("estimated Bing volume is allowed", () => {
    const meta: EvidenceMeta = { tier: "estimated", source: "bing_webmaster", market: "ID", period: null, unit: "searches/month" };
    expect(evidence(900, meta, FIXED).value).toBe(900);
  });
});

describe("weakest() and aggregate()", () => {
  test("orders tiers", () => {
    expect(weakest("measured", "relative")).toBe("relative");
    expect(weakest("estimated", "measured")).toBe("estimated");
    expect(weakest("hypothesis", "measured")).toBe("hypothesis");
  });

  test("rejects an empty list", () => {
    expect(() => weakest()).toThrow(RangeError);
  });

  test("E7: aggregate of measured and relative inputs is relative", () => {
    const a = evidence(10, gscMeta, FIXED);
    const b = evidence(20, { ...gscMeta, tier: "relative", source: "trends_rss", unit: "index0-100" }, FIXED);
    const sum = aggregate([a, b], (v) => v.reduce((x, y) => x + y, 0), { source: "computed", market: "ID", period: null, unit: "index0-100" }, FIXED);
    expect(sum.tier).toBe("relative");
    expect(sum.value).toBe(30);
  });

  test("aggregate with a missing input is unavailable, not a partial sum", () => {
    const a = evidence(10, gscMeta, FIXED);
    const b = evidence(null, gscMeta, FIXED);
    const sum = aggregate([a, b], (v) => v.reduce((x, y) => x + y, 0), { source: "gsc", market: "ID", period: null, unit: "impressions" }, FIXED);
    expect(sum.value).toBeNull();
    expect(sum.note).toContain("unavailable");
  });

  test("aggregate of nothing is unavailable", () => {
    const sum = aggregate([], () => 0, { source: "gsc", market: "ID", period: null, unit: "impressions" }, FIXED);
    expect(sum.value).toBeNull();
  });
});

describe("validateArtifact()", () => {
  test("E1: a bare number fails", () => {
    const r = validateArtifact({ clusters: [{ name: "jasa website", volume: 1200 }] }, {}, FIXED);
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toMatchObject({ rule: "E1", path: "clusters[0].volume" });
  });

  test("allow-listed bare numbers pass", () => {
    const r = validateArtifact({ schema_version: 1 }, { allowBareNumbers: ["schema_version"] }, FIXED);
    expect(r.ok).toBe(true);
  });

  test("a valid artifact passes", () => {
    const art = { clusters: [{ name: "x", impressions: evidence(5, gscMeta, FIXED) }] };
    expect(validateArtifact(art, {}, FIXED).ok).toBe(true);
  });

  test("E6: a caller-supplied future or malformed collected_at is rejected", () => {
    const future: Evidence = { ...evidence(1, gscMeta, FIXED), collected_at: "2030-01-01T00:00:00.000Z" };
    const garbage: Evidence = { ...evidence(1, gscMeta, FIXED), collected_at: "yesterday" };
    expect(validateArtifact({ a: future }, {}, FIXED).violations[0]?.rule).toBe("E6");
    expect(validateArtifact({ a: garbage }, {}, FIXED).violations[0]?.rule).toBe("E6");
  });

  test("a hand-built object that breaks a rule is caught even without the constructor", () => {
    const forged = {
      value: 85, tier: "relative", source: "trends_rss", market: "ID", period: null,
      collected_at: "2026-12-07T00:00:00.000Z", unit: "searches/month",
    };
    const r = validateArtifact({ k: forged }, {}, FIXED);
    expect(r.ok).toBe(false);
    expect(r.violations.some((v) => v.rule === "E3")).toBe(true);
  });

  test("[*] in an allow-list path matches any array index, and nothing else", () => {
    const art = { pages: [{ depth: 1, words: 9 }, { depth: 2 }], depth: 7 };
    const r = validateArtifact(art, { allowBareNumbers: ["pages[*].depth"] }, FIXED);
    expect(r.violations.map((v) => v.path).sort()).toEqual(["depth", "pages[0].words"]);
  });

  test("strings and null are fine", () => {
    expect(validateArtifact({ title: "x", note: null, tags: ["a"] }, {}, FIXED).ok).toBe(true);
  });
});

describe("renderValue()", () => {
  test("renders provenance", () => {
    expect(renderValue(evidence(1200, gscMeta, FIXED))).toBe("1,200 impressions (measured, gsc, ID, 2026-09-01..2026-11-30)");
  });

  test("renders unavailable", () => {
    expect(renderValue(evidence(null, gscMeta, FIXED))).toBe("unavailable (no source)");
    expect(renderValue(evidence(null, { ...gscMeta, note: "not connected" }, FIXED))).toBe("unavailable (not connected)");
  });
});
