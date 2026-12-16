// Google PageSpeed Insights v5 adapter. One real call per page and device. Every number leaves as Evidence.
//
// Source labels (see ADR-006): lab numbers are `pagespeed_lab` and tier "estimated" (one simulated load on Google's servers, not what visitors
// experienced). Field numbers are `crux` and tier "measured" (real Chrome visitors). Scores Lighthouse computes are Google's own and are
// reported as "Google's Lighthouse score", never as an SEO Suite score.

import { evidence, type Evidence } from "../core/evidence.ts";
import type { Secrets } from "../core/secrets.ts";
import { scrub } from "../core/secrets.ts";
import { classifyGoogleError } from "./classify.ts";
import type { ApiClient } from "./http.ts";
import type { CallOutcome, StatusReport } from "./types.ts";

const ENDPOINT = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
const PRODUCT = "PageSpeed Insights";
const REF = { provider: "pagespeed", name: "api_key" } as const;
const SETUP_HINT = "No PageSpeed key is stored yet. Run `ss connect pagespeed`; the agent can walk you through getting a free key.";

export type Strategy = "mobile" | "desktop";

/** Lab metrics worth reporting. Fixed list: the model never picks audit names. */
const LAB_METRICS = [
  { audit: "first-contentful-paint", key: "fcp", unit: "ms" },
  { audit: "largest-contentful-paint", key: "lcp", unit: "ms" },
  { audit: "cumulative-layout-shift", key: "cls", unit: "unitless" },
  { audit: "total-blocking-time", key: "tbt", unit: "ms" },
  { audit: "speed-index", key: "speedIndex", unit: "ms" },
  { audit: "server-response-time", key: "serverResponse", unit: "ms" },
] as const;

const FIELD_METRICS = [
  { api: "LARGEST_CONTENTFUL_PAINT_MS", key: "lcp", unit: "ms", divisor: 1 },
  { api: "INTERACTION_TO_NEXT_PAINT", key: "inp", unit: "ms", divisor: 1 },
  { api: "CUMULATIVE_LAYOUT_SHIFT_SCORE", key: "cls", unit: "unitless", divisor: 100 },
  { api: "FIRST_CONTENTFUL_PAINT_MS", key: "fcp", unit: "ms", divisor: 1 },
  { api: "EXPERIMENTAL_TIME_TO_FIRST_BYTE", key: "ttfb", unit: "ms", divisor: 1 },
] as const;

export type FieldCategory = "FAST" | "AVERAGE" | "SLOW";

export interface FieldMetric {
  /** 75th percentile of real visits, as Google reports it. */
  readonly p75: Evidence<number>;
  /** Google's own verdict for this metric against its published thresholds. */
  readonly category: FieldCategory | null;
}

export interface LighthouseScores {
  /** Google's Lighthouse scores, 0 to 100. Not an SEO Suite score, and not a ranking factor by themselves. */
  readonly performance: Evidence<number>;
  readonly accessibility: Evidence<number>;
  readonly bestPractices: Evidence<number>;
  readonly seo: Evidence<number>;
}

export interface PageSpeedResult {
  readonly url: string;
  readonly finalUrl: string;
  readonly strategy: Strategy;
  readonly lighthouseVersion: string;
  readonly lab: Readonly<Record<string, Evidence<number>>>;
  readonly scores: LighthouseScores;
  /** Real-visitor data for this exact URL, or null when Google has too little of it. */
  readonly fieldPage: Readonly<Record<string, FieldMetric>> | null;
  readonly fieldOrigin: Readonly<Record<string, FieldMetric>> | null;
  /** Lighthouse opportunities with estimated time savings, largest first. Estimates from Google, not measurements. */
  readonly opportunities: readonly { readonly audit: string; readonly savingsMs: Evidence<number> }[];
  readonly warnings: readonly string[];
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export interface PageSpeedDeps {
  readonly api: ApiClient;
  readonly secrets: Secrets;
  readonly now?: () => Date;
}

export async function pagespeedStatus(secrets: Secrets): Promise<StatusReport> {
  const has = await secrets.has(REF);
  return has.present
    ? { status: "ready", hint: "A PageSpeed key is stored." }
    : { status: "setup_required", hint: SETUP_HINT };
}

function labMetrics(audits: Json, collectedAt: () => Date): Record<string, Evidence<number>> {
  const out: Record<string, Evidence<number>> = {};
  for (const m of LAB_METRICS) {
    const value = num(obj(audits[m.audit])?.["numericValue"]);
    out[m.key] = evidence(value === null ? null : Math.round(value * 1000) / 1000, { tier: "estimated", source: "pagespeed_lab", market: null, period: null, unit: m.unit, note: value === null ? "Lighthouse did not report this metric" : "one simulated page load on Google's servers; not real visitors" }, collectedAt);
  }
  return out;
}

function score(categories: Json, id: string, collectedAt: () => Date): Evidence<number> {
  const s = num(obj(categories[id])?.["score"]);
  return evidence(s === null ? null : Math.round(s * 100), { tier: "estimated", source: "pagespeed_lab", market: null, period: null, unit: "points", note: "Google's Lighthouse score from one simulated load, not an SEO Suite score" }, collectedAt);
}

function fieldBlock(experience: unknown, collectedAt: () => Date, label: string): Record<string, FieldMetric> | null {
  const metrics = obj(obj(experience)?.["metrics"]);
  if (metrics === null) return null;
  const out: Record<string, FieldMetric> = {};
  for (const m of FIELD_METRICS) {
    const row = obj(metrics[m.api]);
    const p = num(row?.["percentile"]);
    if (row === null || p === null) continue;
    const cat = row["category"];
    out[m.key] = {
      p75: evidence(p / m.divisor, { tier: "measured", source: "crux", market: null, period: null, unit: m.unit, note: `${label}; 75th percentile of real Chrome visits over the last 28 days (PageSpeed does not return exact dates)` }, collectedAt),
      category: cat === "FAST" || cat === "AVERAGE" || cat === "SLOW" ? cat : null,
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}

function opportunities(audits: Json, collectedAt: () => Date): PageSpeedResult["opportunities"] {
  return Object.entries(audits)
    .flatMap(([audit, a]) => {
      const d = obj(obj(a)?.["details"]);
      const ms = d?.["type"] === "opportunity" ? num(d["overallSavingsMs"]) : null;
      return ms !== null && ms > 0 ? [{ audit, ms }] : [];
    })
    .sort((a, b) => b.ms - a.ms || (a.audit < b.audit ? -1 : 1))
    .slice(0, 10)
    .map(({ audit, ms }) => ({ audit, savingsMs: evidence(Math.round(ms), { tier: "estimated", source: "pagespeed_lab", market: null, period: null, unit: "ms", note: "Lighthouse's estimate of time saved if fixed; not a measurement" }, collectedAt) }));
}

/** Pure: turn one PageSpeed response into a typed result. Exported for tests against recorded responses. */
export function parsePageSpeed(json: unknown, requestedUrl: string, strategy: Strategy, now: () => Date): PageSpeedResult | null {
  const root = obj(json);
  const lr = obj(root?.["lighthouseResult"]);
  if (root === null || lr === null) return null;
  const audits = obj(lr["audits"]) ?? {};
  const categories = obj(lr["categories"]) ?? {};
  const warnings = Array.isArray(lr["runWarnings"]) ? lr["runWarnings"].filter((w): w is string => typeof w === "string").slice(0, 5).map(() => "Lighthouse reported a warning about this run (see the Google report).") : [];
  const runtimeError = obj(lr["runtimeError"]);
  if (runtimeError !== null) warnings.push("Lighthouse reported a runtime error, so some numbers may be missing.");
  return {
    url: requestedUrl,
    finalUrl: typeof lr["finalUrl"] === "string" ? lr["finalUrl"] : requestedUrl,
    strategy,
    lighthouseVersion: typeof lr["lighthouseVersion"] === "string" ? lr["lighthouseVersion"] : "unknown",
    lab: labMetrics(audits, now),
    scores: { performance: score(categories, "performance", now), accessibility: score(categories, "accessibility", now), bestPractices: score(categories, "best-practices", now), seo: score(categories, "seo", now) },
    fieldPage: fieldBlock(root["loadingExperience"], now, "this page"),
    fieldOrigin: fieldBlock(root["originLoadingExperience"], now, "the whole site"),
    opportunities: opportunities(audits, now),
    warnings,
  };
}

export async function runPageSpeed(deps: PageSpeedDeps, url: string, strategy: Strategy): Promise<CallOutcome<PageSpeedResult>> {
  const now = deps.now ?? (() => new Date());
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return { ok: false, failure: "invalid_input", hint: "Give a full address such as https://example.com/." };
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") return { ok: false, failure: "invalid_input", hint: "Only http and https addresses can be tested." };
  const key = await deps.secrets.get(REF);
  if (key === null) return { ok: false, failure: "setup_required", hint: SETUP_HINT };
  const q = new URLSearchParams({ url: target.href, strategy: strategy.toUpperCase() });
  for (const c of ["PERFORMANCE", "SEO", "ACCESSIBILITY", "BEST_PRACTICES"]) q.append("category", c);
  const res = await deps.api({ url: `${ENDPOINT}?${q.toString()}`, headers: { "x-goog-api-key": key } });
  if (res.status !== 200) {
    const c = classifyGoogleError(res, PRODUCT);
    return { ok: false, failure: c.failure, hint: scrub(c.hint, key) };
  }
  const parsed = parsePageSpeed(res.json, target.href, strategy, now);
  return parsed === null ? { ok: false, failure: "unavailable", hint: "PageSpeed Insights answered, but the answer had no Lighthouse result." } : { ok: true, data: parsed };
}
