// The shape every deterministic check returns. A check states a FACT found by code and how sure we are;
// the audit (model + owner) decides what it means. Pure data: no I/O, no page text.

export type CheckStatus = "proven" | "needs_check" | "not_examined";
export type CheckSeverity = "high" | "medium" | "low" | "info";

export interface CheckResult {
  /** Stable kebab-case id, e.g. "http-no-https-redirect". Never changes once released: reports and baselines refer to it. */
  readonly id: string;
  /**
   * proven: the evidence itself shows the problem, whatever the owner intended.
   * needs_check: the fact is established, but whether it is a problem depends on something code cannot know.
   * not_examined: the check could not run (blocked, timed out, no network, input missing). NEVER skip silently: say why in `summary`.
   */
  readonly status: CheckStatus;
  /** A suggestion based on the kind of problem. The audit may lower or raise it. */
  readonly severity: CheckSeverity;
  /** One plain-English sentence. Built from fixed wording plus counts and URLs. NEVER contains text copied from a page. */
  readonly summary: string;
  /** Up to 10 example URLs, in a stable order. */
  readonly urls: readonly string[];
  /** How many pages/items are affected. Derived by code from what was examined; never estimated. */
  readonly count: number;
  /** Extra machine-readable facts (numbers, booleans, short fixed tokens). No page text. */
  readonly detail?: Readonly<Record<string, string | number | boolean | null>>;
}

export const MAX_EXAMPLE_URLS = 10;

/** First `MAX_EXAMPLE_URLS` distinct URLs, order preserved. */
export const exampleUrls = (urls: readonly string[]): string[] => [...new Set(urls)].slice(0, MAX_EXAMPLE_URLS);

/** Build a result and cap the examples, so every check enforces the same limits. */
export function check(r: Omit<CheckResult, "urls" | "count"> & { urls?: readonly string[]; count?: number }): CheckResult {
  const urls = exampleUrls(r.urls ?? []);
  return { ...r, urls, count: r.count ?? urls.length };
}
