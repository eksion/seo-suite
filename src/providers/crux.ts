// Chrome UX Report API adapter: how real Chrome visitors experienced a page or a whole site over 28 days, and a weekly history.
// Numbers are "measured" (real visits), with the collection period Google reports. A page or site with too little traffic has NO data: that is
// reported as unavailable, never as zero. CLS arrives as a string in this API; it is parsed here.

import { evidence, type Evidence } from "../core/evidence.ts";
import type { Secrets } from "../core/secrets.ts";
import { scrub } from "../core/secrets.ts";
import { classifyGoogleError } from "./classify.ts";
import type { ApiClient } from "./http.ts";
import type { CallOutcome, StatusReport } from "./types.ts";

const BASE = "https://chromeuxreport.googleapis.com/v1/records";
const PRODUCT = "Chrome UX Report";
const SETUP_HINT = "No Google key is stored yet. The Chrome UX Report uses the same kind of key as PageSpeed; ask the agent to connect it (and enable the Chrome UX Report API on the Google project).";

/** The key may be stored under either provider: one Google key can serve both APIs. */
const REFS = [{ provider: "crux", name: "api_key" }, { provider: "pagespeed", name: "api_key" }] as const;

export type FormFactor = "PHONE" | "DESKTOP" | "TABLET";
export type Rating = "good" | "needs_improvement" | "poor";

/** Fixed metric list: the model never picks API metric names. `good` and `poor` edges are Google's published Core Web Vitals thresholds. */
const METRICS = [
  { api: "largest_contentful_paint", key: "lcp", unit: "ms", good: 2500, poor: 4000 },
  { api: "interaction_to_next_paint", key: "inp", unit: "ms", good: 200, poor: 500 },
  { api: "cumulative_layout_shift", key: "cls", unit: "unitless", good: 0.1, poor: 0.25 },
  { api: "first_contentful_paint", key: "fcp", unit: "ms", good: 1800, poor: 3000 },
  { api: "experimental_time_to_first_byte", key: "ttfb", unit: "ms", good: 800, poor: 1800 },
] as const;
type MetricKey = (typeof METRICS)[number]["key"];

export interface CruxMetric {
  readonly p75: Evidence<number>;
  /** Share of visits that fell in each band, 0 to 1. Google's own histogram, three bands. */
  readonly shares: { readonly good: Evidence<number>; readonly needsImprovement: Evidence<number>; readonly poor: Evidence<number> };
  /** Computed by code from p75 against Google's published thresholds. Core Web Vitals pass when p75 is "good". */
  readonly rating: Rating;
}

export interface CruxResult {
  readonly target: { readonly kind: "url" | "origin"; readonly value: string };
  readonly formFactor: FormFactor | "ALL";
  /** The 28-day window Google aggregated over (the API lags about two days). */
  readonly period: { readonly from: string; readonly to: string };
  readonly metrics: Readonly<Partial<Record<MetricKey, CruxMetric>>>;
  readonly normalizedUrl: string | null;
}

export interface CruxHistoryPoint {
  readonly period: { readonly from: string; readonly to: string };
  readonly p75: Evidence<number> | null;
}
export interface CruxHistory {
  readonly target: { readonly kind: "url" | "origin"; readonly value: string };
  readonly formFactor: FormFactor | "ALL";
  /** Oldest first. A period with no value for the metric is null, not zero. */
  readonly series: Readonly<Partial<Record<MetricKey, readonly CruxHistoryPoint[]>>>;
  /** Plain-language direction of the last four periods against the four before, from p75 values. */
  readonly trend: Readonly<Partial<Record<MetricKey, "better" | "worse" | "flat" | "unknown">>>;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null);
const toNum = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const pad = (n: unknown): string => String(toNum(n) ?? 0).padStart(2, "0");
const dateOf = (d: unknown): string | null => {
  const o = obj(d);
  const y = toNum(o?.["year"]);
  return o === null || y === null ? null : `${y}-${pad(o["month"])}-${pad(o["day"])}`;
};
const periodOf = (p: unknown): { from: string; to: string } | null => {
  const o = obj(p);
  const from = dateOf(o?.["firstDate"]);
  const to = dateOf(o?.["lastDate"]);
  return from === null || to === null ? null : { from, to };
};

export const ratingOf = (value: number, good: number, poor: number): Rating => (value <= good ? "good" : value <= poor ? "needs_improvement" : "poor");

export interface CruxDeps {
  readonly api: ApiClient;
  readonly secrets: Secrets;
  readonly now?: () => Date;
}

async function keyOf(secrets: Secrets): Promise<string | null> {
  for (const ref of REFS) {
    const k = await secrets.get(ref);
    if (k !== null) return k;
  }
  return null;
}

export async function cruxStatus(secrets: Secrets): Promise<StatusReport> {
  return (await keyOf(secrets)) !== null ? { status: "ready", hint: "A Google key is stored. If the call is refused, enable the Chrome UX Report API on the key's project." } : { status: "setup_required", hint: SETUP_HINT };
}

export interface CruxQuery {
  readonly target: { readonly kind: "url" | "origin"; readonly value: string };
  readonly formFactor?: FormFactor | undefined;
}

function validate(q: CruxQuery): string | null {
  let u: URL;
  try {
    u = new URL(q.target.value);
  } catch {
    return "Give a full address such as https://example.com/.";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "Only http and https addresses can be looked up.";
  return null;
}

const body = (q: CruxQuery): Json => ({
  [q.target.kind]: q.target.kind === "origin" ? new URL(q.target.value).origin : new URL(q.target.value).href,
  ...(q.formFactor !== undefined ? { formFactor: q.formFactor } : {}),
  metrics: METRICS.map((m) => m.api),
});

export function parseCrux(json: unknown, q: CruxQuery, now: () => Date): CruxResult | null {
  const record = obj(obj(json)?.["record"]);
  const metrics = obj(record?.["metrics"]);
  const period = periodOf(record?.["collectionPeriod"]);
  if (record === null || metrics === null || period === null) return null;
  const out: Partial<Record<MetricKey, CruxMetric>> = {};
  const ev = (value: number | null, unit: string, note: string): Evidence<number> =>
    evidence(value, { tier: "measured", source: "crux", market: null, period, unit, note }, now);
  for (const m of METRICS) {
    const row = obj(metrics[m.api]);
    const p75 = toNum(obj(row?.["percentiles"])?.["p75"]);
    const hist = Array.isArray(row?.["histogram"]) ? (row["histogram"] as unknown[]) : [];
    const dens = hist.map((b) => toNum(obj(b)?.["density"]));
    if (row === null || p75 === null || dens.length !== 3 || dens.some((d) => d === null)) continue;
    const [g, n, p] = dens as [number, number, number];
    out[m.key] = {
      p75: ev(p75, m.unit, "75th percentile of real Chrome visits"),
      shares: { good: ev(g, "share", "share of visits rated good by Google's thresholds"), needsImprovement: ev(n, "share", "share of visits that need improvement"), poor: ev(p, "share", "share of visits rated poor") },
      rating: ratingOf(p75, m.good, m.poor),
    };
  }
  if (Object.keys(out).length === 0) return null;
  const norm = obj(obj(json)?.["urlNormalizationDetails"]);
  const key = obj(record["key"]);
  const ff = key?.["formFactor"];
  return {
    target: q.target,
    formFactor: ff === "PHONE" || ff === "DESKTOP" || ff === "TABLET" ? ff : "ALL",
    period,
    metrics: out,
    normalizedUrl: typeof norm?.["normalizedUrl"] === "string" ? norm["normalizedUrl"] : null,
  };
}

async function send<T>(deps: CruxDeps, op: "queryRecord" | "queryHistoryRecord", q: CruxQuery, parse: (json: unknown, now: () => Date) => T | null): Promise<CallOutcome<T>> {
  const bad = validate(q);
  if (bad !== null) return { ok: false, failure: "invalid_input", hint: bad };
  const key = await keyOf(deps.secrets);
  if (key === null) return { ok: false, failure: "setup_required", hint: SETUP_HINT };
  const res = await deps.api({ url: `${BASE}:${op}`, method: "POST", headers: { "x-goog-api-key": key }, json: body(q) });
  if (res.status === 404) {
    return { ok: false, failure: "not_found", hint: "Google has no real-visitor data for this address: too few Chrome visits. That is common for small sites. It is not zero and not a problem with the site." };
  }
  if (res.status !== 200) {
    const c = classifyGoogleError(res, PRODUCT);
    return { ok: false, failure: c.failure, hint: scrub(c.hint, key) };
  }
  const parsed = parse(res.json, deps.now ?? (() => new Date()));
  return parsed === null ? { ok: false, failure: "unavailable", hint: "The Chrome UX Report answered, but without usable numbers." } : { ok: true, data: parsed };
}

export const runCrux = (deps: CruxDeps, q: CruxQuery): Promise<CallOutcome<CruxResult>> => send(deps, "queryRecord", q, (j, now) => parseCrux(j, q, now));

// ---------------------------------------------------------------------------------------------- history

const TREND_WINDOW = 4;
const FLAT_BAND = 0.05;

/** "better" when the last four periods' average p75 is lower than the four before by more than 5 percent (lower is better for these metrics). */
export function trendOf(values: readonly (number | null)[]): "better" | "worse" | "flat" | "unknown" {
  const v = values.filter((x): x is number => x !== null);
  if (values.length < TREND_WINDOW * 2 || v.length < TREND_WINDOW * 2) return "unknown";
  const avg = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
  const last = avg(values.slice(-TREND_WINDOW) as number[]);
  const before = avg(values.slice(-TREND_WINDOW * 2, -TREND_WINDOW) as number[]);
  if (before === 0) return last === 0 ? "flat" : "worse";
  const change = (last - before) / before;
  return Math.abs(change) <= FLAT_BAND ? "flat" : change < 0 ? "better" : "worse";
}

export function parseCruxHistory(json: unknown, q: CruxQuery, now: () => Date): CruxHistory | null {
  const record = obj(obj(json)?.["record"]);
  const metrics = obj(record?.["metrics"]);
  const periods = Array.isArray(record?.["collectionPeriods"]) ? (record["collectionPeriods"] as unknown[]).map(periodOf) : [];
  if (record === null || metrics === null || periods.length === 0 || periods.some((p) => p === null)) return null;
  const series: Partial<Record<MetricKey, CruxHistoryPoint[]>> = {};
  const trend: Partial<Record<MetricKey, "better" | "worse" | "flat" | "unknown">> = {};
  for (const m of METRICS) {
    const p75s = obj(obj(metrics[m.api])?.["percentilesTimeseries"])?.["p75s"];
    if (!Array.isArray(p75s) || p75s.length !== periods.length) continue;
    const values = p75s.map(toNum);
    series[m.key] = values.map((v, i) => {
      const period = periods[i] as { from: string; to: string };
      return { period, p75: v === null ? null : evidence(v, { tier: "measured", source: "crux", market: null, period, unit: m.unit, note: "75th percentile of real Chrome visits in this 28-day window" }, now) };
    });
    trend[m.key] = trendOf(values);
  }
  if (Object.keys(series).length === 0) return null;
  const ff = obj(record["key"])?.["formFactor"];
  return { target: q.target, formFactor: ff === "PHONE" || ff === "DESKTOP" || ff === "TABLET" ? ff : "ALL", series, trend };
}

export const runCruxHistory = (deps: CruxDeps, q: CruxQuery): Promise<CallOutcome<CruxHistory>> => send(deps, "queryHistoryRecord", q, (j, now) => parseCruxHistory(j, q, now));
