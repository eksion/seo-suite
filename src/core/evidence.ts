// Evidence: every number in a saved artifact carries provenance. See ADR-006.

export type Tier = "measured" | "estimated" | "relative" | "hypothesis";

export interface Period {
  readonly from: string;
  readonly to: string;
}

export interface Evidence<T = number> {
  readonly value: T | null;
  readonly tier: Tier;
  readonly source: string;
  readonly market: string | null;
  readonly period: Period | null;
  readonly collected_at: string;
  readonly unit: string;
  readonly note?: string;
}

export interface Violation {
  readonly path: string;
  readonly rule: "E1" | "E2" | "E3" | "E4" | "E5" | "E6";
  readonly message: string;
}

export type EvidenceMeta = Omit<Evidence, "value" | "collected_at">;

export class EvidenceError extends Error {
  constructor(
    readonly rule: Violation["rule"],
    message: string,
  ) {
    super(`${rule}: ${message}`);
    this.name = "EvidenceError";
  }
}

const TIER_ORDER: readonly Tier[] = ["measured", "estimated", "relative", "hypothesis"];

/** Sources whose numbers are directly observed for a target the user owns or the code fetched itself. */
export const MEASURED_SOURCES: ReadonlySet<string> = new Set([
  "gsc",
  "ga4",
  "crux",
  "crawl",
  "bing_webmaster_own_site",
]);

const ABSOLUTE_VOLUME_UNITS: ReadonlySet<string> = new Set(["searches/month"]);
const RELATIVE_UNITS: ReadonlySet<string> = new Set(["index0-100", "bucket", "rank"]);

/** The weakest of the given tiers (measured is strongest, hypothesis is weakest). */
export function weakest(...tiers: readonly Tier[]): Tier {
  if (tiers.length === 0) throw new RangeError("weakest() needs at least one tier");
  let worst = 0;
  for (const t of tiers) {
    const i = TIER_ORDER.indexOf(t);
    if (i < 0) throw new RangeError(`unknown tier: ${String(t)}`);
    if (i > worst) worst = i;
  }
  return TIER_ORDER[worst] as Tier;
}

/** Rules that can be decided from one Evidence object (E2-E5). */
function checkRules(e: Evidence<unknown>): Pick<Violation, "rule" | "message">[] {
  const out: Pick<Violation, "rule" | "message">[] = [];
  const hasValue = e.value !== null;

  if (ABSOLUTE_VOLUME_UNITS.has(e.unit) && hasValue) {
    if (e.tier === "relative" || e.tier === "hypothesis") {
      out.push({
        rule: e.tier === "relative" ? "E3" : "E2",
        message: `${e.unit} cannot carry a value for tier "${e.tier}"; leave it null`,
      });
    }
  }
  if (e.tier === "relative" && hasValue && !RELATIVE_UNITS.has(e.unit)) {
    out.push({
      rule: "E3",
      message: `relative values must use a relative unit (${[...RELATIVE_UNITS].join(", ")}), got "${e.unit}"`,
    });
  }
  if (e.tier === "hypothesis" && hasValue && e.unit !== "count") {
    out.push({ rule: "E4", message: 'hypothesis tier may only carry a value when unit is "count"' });
  }
  if (e.tier === "measured" && !MEASURED_SOURCES.has(e.source)) {
    out.push({ rule: "E5", message: `source "${e.source}" is not allowed for tier "measured"` });
  }
  return out;
}

/**
 * Build an Evidence object. `collected_at` is set here, by code, never by the caller (E6).
 * Throws EvidenceError when a rule is broken.
 */
export function evidence<T = number>(
  value: NoInfer<T> | null,
  meta: EvidenceMeta,
  now: () => Date = () => new Date(),
): Evidence<T> {
  const candidate: Evidence<T> = { ...meta, value, collected_at: now().toISOString() };
  const [first] = checkRules(candidate);
  if (first) throw new EvidenceError(first.rule, first.message);
  return candidate;
}

/** Aggregate computed in code from Evidence inputs: the tier is the weakest input tier (E7). */
export function aggregate(
  inputs: readonly Evidence[],
  compute: (values: readonly number[]) => number,
  meta: Omit<EvidenceMeta, "tier">,
  now: () => Date = () => new Date(),
): Evidence {
  if (inputs.length === 0) {
    return evidence(null, { ...meta, tier: "hypothesis", note: meta.note ?? "no inputs" }, now);
  }
  const tier = weakest(...inputs.map((i) => i.tier));
  const values = inputs.map((i) => i.value);
  if (values.some((v) => v === null)) {
    return evidence(null, { ...meta, tier, note: meta.note ?? "one or more inputs unavailable" }, now);
  }
  return evidence(compute(values as number[]), { ...meta, tier }, now);
}

function isEvidenceShaped(x: unknown): x is Evidence<unknown> {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return "tier" in o && "source" in o && "unit" in o && "value" in o;
}

/** Fields that are plain numbers but are not metrics (identifiers, counters of our own bookkeeping). */
export interface ValidateOptions {
  /**
   * JSON paths allowed to hold a bare number because they are structure, not metrics
   * (an HTTP status, a link depth, a count of items the code itself enumerated).
   * Dot notation; `[*]` matches any array index, e.g. "pages[*].depth".
   */
  readonly allowBareNumbers?: readonly string[];
}

/** Turn an allow-list path with `[*]` into a matcher for concrete paths like "pages[3].depth". */
function pathMatcher(patterns: readonly string[]): (path: string) => boolean {
  const exact = new Set(patterns.filter((p) => !p.includes("[*]")));
  const wild = patterns
    .filter((p) => p.includes("[*]"))
    .map((p) => new RegExp(`^${p.split("[*]").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\[\\d+\\]")}$`));
  return (path) => exact.has(path) || wild.some((re) => re.test(path));
}

/**
 * Walk an artifact and report every violation of E1 (bare numbers), E2-E5, and E6 (a
 * `collected_at` that is missing, not an ISO timestamp, or in the future).
 */
export function validateArtifact(
  artifact: unknown,
  opts: ValidateOptions = {},
  now: () => Date = () => new Date(),
): { ok: boolean; violations: Violation[] } {
  const allowed = pathMatcher(opts.allowBareNumbers ?? []);
  const violations: Violation[] = [];
  const limit = now().getTime() + 60_000;

  const walk = (node: unknown, path: string): void => {
    if (isEvidenceShaped(node)) {
      for (const v of checkRules(node)) violations.push({ path, ...v });
      const ts = typeof node.collected_at === "string" ? Date.parse(node.collected_at) : NaN;
      if (Number.isNaN(ts) || ts > limit) {
        violations.push({ path, rule: "E6", message: "collected_at must be a past ISO timestamp set by code" });
      }
      return;
    }
    if (typeof node === "number") {
      if (!allowed(path)) {
        violations.push({ path, rule: "E1", message: "bare number; wrap it in Evidence with source and tier" });
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, `${path}[${i}]`));
      return;
    }
    if (typeof node === "object" && node !== null) {
      for (const [k, v] of Object.entries(node)) walk(v, path === "" ? k : `${path}.${k}`);
    }
  };

  walk(artifact, "");
  return { ok: violations.length === 0, violations };
}

/** Human-readable rendering, e.g. "1,200 impressions (measured, gsc, ID, 2026-09-01..2026-11-30)". */
export function renderValue(e: Evidence<unknown>): string {
  if (e.value === null) return `unavailable${e.note ? ` (${e.note})` : " (no source)"}`;
  const v = typeof e.value === "number" ? e.value.toLocaleString("en-US") : String(e.value);
  const parts = [e.tier, e.source];
  if (e.market) parts.push(e.market);
  if (e.period) parts.push(`${e.period.from}..${e.period.to}`);
  return `${v} ${e.unit} (${parts.join(", ")})${e.note ? `; ${e.note}` : ""}`;
}
