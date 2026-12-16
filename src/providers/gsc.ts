// Google Search Console API adapter: the user's own properties, and clicks / impressions / CTR / position from Search Analytics.
// Shapes follow Google's API reference (webmasters/v3, read 2026-12-16). Until a real account has been tried, the fixtures are SHAPED FROM
// THE DOCUMENTATION, not recorded; the catalog says so.
//
// Honesty rules from the documentation:
// - The API returns the TOP rows, not all rows ("does not guarantee to return all data rows"). Totals are asked for separately (no dimension)
//   and are never computed by adding up returned rows.
// - Rare queries are anonymised and missing from query rows, so query rows add up to less than the total.
// - Dates are Pacific Time. Final data lags by about two days; fresh data is opt-in and marked as such.
// - Properties are bound per call: a property the account cannot see is refused before any data call (rule K7).

import { evidence, type Evidence } from "../core/evidence.ts";
import type { Secrets } from "../core/secrets.ts";
import { accessToken, clientOf, hasRefreshToken } from "./google-oauth.ts";
import type { ApiClient } from "./http.ts";
import type { CallOutcome, StatusReport } from "./types.ts";

const BASE = "https://www.googleapis.com/webmasters/v3";
export const MAX_ROWS = 25_000;
export const DEFAULT_ROWS = 100;

export interface Property {
  readonly siteUrl: string;
  readonly kind: "domain" | "url_prefix" | "other";
  readonly permission: "owner" | "full" | "restricted" | "unverified" | "other";
}

export type Dimension = "query" | "page" | "country" | "device" | "date" | "searchAppearance";
export type SearchType = "web" | "image" | "video" | "news" | "discover" | "googleNews";

export interface AnalyticsQuery {
  readonly siteUrl: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly dimensions?: readonly Dimension[];
  readonly type?: SearchType;
  /** "generativeAi" = only AI Overviews / AI Mode appearances (Google: data from 2026-05-18). */
  readonly scope?: "overall" | "generativeAi";
  readonly rowLimit?: number;
  readonly pageContains?: string;
  readonly queryContains?: string;
  readonly country?: string;
  readonly device?: "DESKTOP" | "MOBILE" | "TABLET";
  readonly fresh?: boolean;
}

export interface Metrics {
  readonly clicks: Evidence<number>;
  readonly impressions: Evidence<number>;
  /** 0 to 1, as Google reports it. */
  readonly ctr: Evidence<number>;
  /** Average position; null when Google does not report it (Discover, News, generative AI scope). */
  readonly position: Evidence<number> | null;
}

export interface AnalyticsResult {
  readonly siteUrl: string;
  readonly period: { readonly from: string; readonly to: string };
  readonly dimensions: readonly Dimension[];
  readonly type: SearchType;
  readonly scope: "overall" | "generativeAi";
  /** The site total for the same filters, from a separate call without dimensions. Null when it could not be read. */
  readonly total: Metrics | null;
  /** Top rows only, sorted by clicks (or by date when grouped by date). Keys are untrusted text (queries come from searchers). */
  readonly rows: readonly { readonly keys: readonly string[]; readonly metrics: Metrics }[];
  /** True when as many rows came back as were asked for: there are probably more. */
  readonly mayHaveMore: boolean;
  readonly aggregation: string | null;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

const PERMISSIONS: Readonly<Record<string, Property["permission"]>> = { siteOwner: "owner", siteFullUser: "full", siteRestrictedUser: "restricted", siteUnverifiedUser: "unverified" };

export function parseSites(json: unknown): Property[] {
  const list = obj(json)?.["siteEntry"];
  if (!Array.isArray(list)) return [];
  return list.flatMap((e) => {
    const o = obj(e);
    const siteUrl = o?.["siteUrl"];
    if (typeof siteUrl !== "string") return [];
    const perm = PERMISSIONS[String(o?.["permissionLevel"])] ?? "other";
    const kind: Property["kind"] = siteUrl.startsWith("sc-domain:") ? "domain" : /^https?:\/\//.test(siteUrl) ? "url_prefix" : "other";
    return [{ siteUrl, kind, permission: perm }];
  });
}

/** Properties that can actually be read: an unverified entry is listed by Google but has no data access. */
export const readable = (p: Property): boolean => p.permission === "owner" || p.permission === "full" || p.permission === "restricted";

/** Which of the user's properties covers this site, preferring a Domain property, then the longest matching URL prefix. */
export function propertyFor(url: string, props: readonly Property[]): Property | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return props.find((p) => p.siteUrl === url && readable(p)) ?? null;
  }
  const host = u.hostname.toLowerCase();
  const usable = props.filter(readable);
  const domain = usable.find((p) => p.kind === "domain" && (host === p.siteUrl.slice(10).toLowerCase() || host.endsWith(`.${p.siteUrl.slice(10).toLowerCase()}`)));
  if (domain !== undefined) return domain;
  const prefixes = usable.filter((p) => p.kind === "url_prefix" && u.href.toLowerCase().startsWith(p.siteUrl.toLowerCase())).sort((a, b) => b.siteUrl.length - a.siteUrl.length);
  return prefixes[0] ?? null;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function validateQuery(q: AnalyticsQuery): string | null {
  if (!ISO_DAY.test(q.startDate) || !ISO_DAY.test(q.endDate)) return "Dates must be YYYY-MM-DD.";
  if (q.startDate > q.endDate) return "The start date must not be after the end date.";
  const dims = q.dimensions ?? [];
  if (new Set(dims).size !== dims.length) return "A dimension can be used only once.";
  if (q.rowLimit !== undefined && (!Number.isInteger(q.rowLimit) || q.rowLimit < 1 || q.rowLimit > MAX_ROWS)) return `rowLimit must be 1 to ${MAX_ROWS}.`;
  if (q.scope === "generativeAi" && q.type !== undefined && !["web", "discover"].includes(q.type)) return "The generative AI scope works only with web or discover results.";
  if (q.scope === "generativeAi" && dims.some((d) => d === "query" || d === "searchAppearance")) return "The generative AI scope cannot be grouped by query or searchAppearance (Google refuses it). Group by page, date, country or device instead.";
  if (q.country !== undefined && !/^[a-z]{3}$/i.test(q.country)) return "Country must be a 3-letter ISO code, for example idn.";
  return null;
}

function requestBody(q: AnalyticsQuery, withDimensions: boolean): Json {
  const filters: Json[] = [];
  if (q.pageContains !== undefined) filters.push({ dimension: "page", operator: "contains", expression: q.pageContains });
  if (q.queryContains !== undefined) filters.push({ dimension: "query", operator: "contains", expression: q.queryContains });
  if (q.country !== undefined) filters.push({ dimension: "country", operator: "equals", expression: q.country.toLowerCase() });
  if (q.device !== undefined) filters.push({ dimension: "device", operator: "equals", expression: q.device });
  return {
    startDate: q.startDate,
    endDate: q.endDate,
    ...(withDimensions && (q.dimensions ?? []).length > 0 ? { dimensions: q.dimensions } : {}),
    type: q.type ?? "web",
    ...(q.scope === "generativeAi" ? { scope: "generativeAi" } : {}),
    ...(filters.length > 0 ? { dimensionFilterGroups: [{ groupType: "and", filters }] } : {}),
    rowLimit: withDimensions ? (q.rowLimit ?? DEFAULT_ROWS) : 1,
    ...(q.fresh === true ? { dataState: "all" } : {}),
  };
}

function metricsOf(row: Json, q: AnalyticsQuery, now: () => Date, label: string): Metrics | null {
  const clicks = num(row["clicks"]);
  const impressions = num(row["impressions"]);
  const ctr = num(row["ctr"]);
  if (clicks === null || impressions === null || ctr === null) return null;
  const period = { from: q.startDate, to: q.endDate };
  const note = `${label}; Search Console, ${q.type ?? "web"} results${q.scope === "generativeAi" ? " in Google's generative AI features" : ""}${q.fresh === true ? "; includes fresh data that may still change" : ""}`;
  const ev = (v: number, unit: string): Evidence<number> => evidence(v, { tier: "measured", source: "gsc", market: q.country?.toUpperCase() ?? null, period, unit, note }, now);
  // Google sends position 0 for rows with no impressions; that means "no data", not "first place". Also absent in the generative AI scope.
  const pos = impressions === 0 ? null : num(row["position"]);
  return { clicks: ev(clicks, "clicks"), impressions: ev(impressions, "impressions"), ctr: ev(ctr, "share"), position: pos === null ? null : ev(Math.round(pos * 10) / 10, "position") };
}

export interface GscDeps {
  readonly api: ApiClient;
  readonly secrets: Secrets;
  readonly now?: () => Date;
}

export async function gscStatus(secrets: Secrets): Promise<StatusReport> {
  if ((await clientOf(secrets)) === null) return { status: "setup_required", hint: "Search Console is not connected. The agent can walk you through making your own free sign-in client and connecting it." };
  if (!(await hasRefreshToken(secrets))) return { status: "reconnect_required", hint: "A sign-in client is saved, but nobody is signed in to Search Console yet. Ask the agent to connect Search Console." };
  return { status: "ready", hint: "Search Console is connected (read-only)." };
}

async function bearer(deps: GscDeps): Promise<CallOutcome<string>> {
  const t = await accessToken(deps.api, deps.secrets);
  if (t.ok) return { ok: true, data: t.value };
  return { ok: false, failure: t.failure === "unavailable" ? "unavailable" : "setup_required", hint: t.hint };
}

function apiFailure(status: number): { failure: "property_access_missing" | "quota_limited" | "unavailable" | "invalid_input" | "setup_required"; hint: string } {
  if (status === 401) return { failure: "setup_required", hint: "Google did not accept the Search Console sign-in. Ask the agent to connect Search Console again." };
  if (status === 403) return { failure: "property_access_missing", hint: "This Google account cannot read that Search Console property. Use a property listed by search_console_properties, or ask the site owner to add this account as a user in Search Console." };
  if (status === 429) return { failure: "quota_limited", hint: "Search Console says the query quota is used up for now. Wait about 15 minutes and try a smaller date range or fewer dimensions." };
  if (status === 400) return { failure: "invalid_input", hint: "Search Console rejected the request. Check the dates and filters." };
  return { failure: "unavailable", hint: `Search Console answered with an error (HTTP ${status}). Try again later.` };
}

export async function listProperties(deps: GscDeps): Promise<CallOutcome<Property[]>> {
  const t = await bearer(deps);
  if (!t.ok) return t;
  const res = await deps.api({ url: `${BASE}/sites`, headers: { authorization: `Bearer ${t.data}` } });
  if (res.status !== 200) {
    const f = apiFailure(res.status);
    return { ok: false, failure: f.failure === "property_access_missing" ? "unavailable" : f.failure, hint: f.hint };
  }
  return { ok: true, data: parseSites(res.json) };
}

export async function searchAnalytics(deps: GscDeps, q: AnalyticsQuery): Promise<CallOutcome<AnalyticsResult>> {
  const bad = validateQuery(q);
  if (bad !== null) return { ok: false, failure: "invalid_input", hint: bad };
  const props = await listProperties(deps);
  if (!props.ok) return props;
  const prop = props.data.find((p) => p.siteUrl === q.siteUrl);
  if (prop === undefined || !readable(prop)) {
    return { ok: false, failure: "property_access_missing", hint: "That property is not one this Google account can read. Call search_console_properties and use a siteUrl from that list exactly as written." };
  }
  const t = await bearer(deps);
  if (!t.ok) return t;
  const now = deps.now ?? (() => new Date());
  const url = `${BASE}/sites/${encodeURIComponent(q.siteUrl)}/searchAnalytics/query`;
  const call = (withDims: boolean) => deps.api({ url, method: "POST", headers: { authorization: `Bearer ${t.data}` }, json: requestBody(q, withDims) });
  const dims = q.dimensions ?? [];
  const main = await call(true);
  if (main.status !== 200) {
    const f = apiFailure(main.status);
    return { ok: false, failure: f.failure, hint: f.hint };
  }
  const rawRows = Array.isArray(obj(main.json)?.["rows"]) ? (obj(main.json)?.["rows"] as unknown[]) : [];
  const rows = rawRows.flatMap((r) => {
    const o = obj(r);
    const m = o === null ? null : metricsOf(o, q, now, "one row");
    const keys = Array.isArray(o?.["keys"]) ? (o?.["keys"] as unknown[]).map(String) : [];
    return m === null ? [] : [{ keys, metrics: m }];
  });
  let total: Metrics | null = null;
  if (dims.length === 0) {
    total = rows[0]?.metrics ?? null;
  } else {
    const t2 = await call(false);
    const first = t2.status === 200 ? obj((obj(t2.json)?.["rows"] as unknown[] | undefined)?.[0]) : null;
    total = first === null ? null : metricsOf(first, q, now, "total for the property and filters");
  }
  const asked = dims.length === 0 ? 1 : (q.rowLimit ?? DEFAULT_ROWS);
  const agg = obj(main.json)?.["responseAggregationType"];
  return {
    ok: true,
    data: {
      siteUrl: q.siteUrl,
      period: { from: q.startDate, to: q.endDate },
      dimensions: dims,
      type: q.type ?? "web",
      scope: q.scope ?? "overall",
      total,
      rows: dims.length === 0 ? [] : rows,
      mayHaveMore: dims.length > 0 && rows.length >= asked,
      aggregation: typeof agg === "string" ? agg : null,
    },
  };
}
