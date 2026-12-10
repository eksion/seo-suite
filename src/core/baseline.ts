// A baseline is a compact snapshot of what a crawl saw, kept so a later crawl can say what CHANGED.
// Pure functions: no I/O, no network. The diff states facts about two crawls; it never says what caused a change.
// Page text (titles, descriptions, canonicals) is untrusted: callers wrap it before it reaches a model.

import type { CrawlResult } from "./crawl.ts";

export interface SnapshotPage {
  readonly url: string;
  readonly status: string;
  readonly httpStatus: number | null;
  readonly redirectedTo: string | null;
  readonly title: string | null;
  readonly metaDescription: string | null;
  readonly canonical: string | null;
  readonly noindex: boolean;
  readonly hasH1: boolean;
}

export interface Snapshot {
  readonly schema: "baseline.v1";
  readonly date: string;
  readonly startUrl: string;
  readonly pathPrefix: string | null;
  /** The page limit the crawl used, so a later comparison can repeat it. */
  readonly pageLimit: number;
  /** "complete" only when the crawl saw every page it found. Anything else means the page set may be partial. */
  readonly stoppedBecause: string;
  readonly pages: readonly SnapshotPage[];
}

const NOINDEX = (d: readonly string[]): boolean => d.includes("noindex") || d.includes("none");

export function makeSnapshot(r: CrawlResult, meta: { date: string; pathPrefix: string | null; pageLimit: number }): Snapshot {
  return {
    schema: "baseline.v1",
    date: meta.date,
    startUrl: r.startUrl,
    pathPrefix: meta.pathPrefix,
    pageLimit: meta.pageLimit,
    stoppedBecause: r.stoppedBecause,
    pages: r.pages.map((p) => ({
      url: p.url,
      status: p.status,
      httpStatus: p.httpStatus,
      redirectedTo: p.redirectedTo,
      title: p.facts?.title ?? null,
      metaDescription: p.facts?.metaDescription ?? null,
      canonical: p.facts?.canonical ?? null,
      noindex: p.facts !== null && Object.values(p.facts.metaRobots).some(NOINDEX),
      hasH1: p.facts !== null && p.facts.h1.some((t) => t !== ""),
    })),
  };
}

/** Numbers that are structure, not metrics (see ValidateOptions). */
export const SNAPSHOT_STRUCTURAL_NUMBERS: readonly string[] = ["pageLimit", "pages[*].httpStatus"];

export type ChangeKind = "now_error" | "error_fixed" | "title" | "description" | "canonical" | "noindex_added" | "noindex_removed" | "h1_lost" | "h1_gained" | "redirect";

export interface Change {
  readonly url: string;
  readonly kind: ChangeKind;
  /** Raw page text for `title`, `description` and `canonical`; the caller must wrap it as untrusted. */
  readonly before: string | null;
  readonly after: string | null;
}

export interface Diff {
  readonly comparable: boolean;
  /** Why the two crawls cannot be compared page by page, or null. */
  readonly caveat: string | null;
  readonly changes: readonly Change[];
  /** In the new crawl only. */
  readonly added: readonly string[];
  /** In the old crawl only AND the new crawl was complete: the page was not found any more. */
  readonly notFoundAnyMore: readonly string[];
  /** In the old crawl only but a crawl hit its page limit, so absence proves nothing. */
  readonly notSeenThisTime: readonly string[];
  /** Counts of each fact in both crawls, derived by code from the pages. */
  readonly totals: Readonly<Record<string, { readonly before: number; readonly after: number }>>;
}

const isError = (p: SnapshotPage): boolean => p.status === "ok" && (p.httpStatus ?? 0) >= 400;
const examined = (p: SnapshotPage): boolean => p.status === "ok" && (p.httpStatus ?? 0) < 400;

function totalsOf(pages: readonly SnapshotPage[]): Record<string, number> {
  const ok = pages.filter((p) => p.status === "ok" && (p.httpStatus ?? 0) < 400);
  const titles = new Map<string, number>();
  for (const p of ok) if (p.title) titles.set(p.title, (titles.get(p.title) ?? 0) + 1);
  return {
    pagesSeen: pages.length,
    httpErrors: pages.filter(isError).length,
    missingTitle: ok.filter((p) => !p.title).length,
    duplicateTitleGroups: [...titles.values()].filter((n) => n > 1).length,
    missingDescription: ok.filter((p) => !p.metaDescription).length,
    missingH1: ok.filter((p) => !p.hasH1).length,
    noindex: ok.filter((p) => p.noindex).length,
  };
}

export function diffSnapshots(before: Snapshot, after: Snapshot): Diff {
  const scopeOf = (s: Snapshot): string => `${new URL(s.startUrl).host.replace(/^www\./, "")}${s.pathPrefix ?? "/"}`;
  const totals: Record<string, { before: number; after: number }> = {};
  const tb = totalsOf(before.pages);
  const ta = totalsOf(after.pages);
  for (const k of Object.keys(tb)) totals[k] = { before: tb[k] ?? 0, after: ta[k] ?? 0 };

  if (scopeOf(before) !== scopeOf(after)) {
    return { comparable: false, caveat: "The two crawls covered different parts of the site, so they were not compared.", changes: [], added: [], notFoundAnyMore: [], notSeenThisTime: [], totals };
  }
  const partial = before.stoppedBecause !== "complete" || after.stoppedBecause !== "complete";
  const caveat = partial ? "At least one crawl stopped at its page limit, so a page missing from one of them may simply not have been reached. Changes below compare only pages seen in both." : null;

  const was = new Map(before.pages.map((p) => [p.url, p]));
  const now = new Map(after.pages.map((p) => [p.url, p]));
  const changes: Change[] = [];
  for (const [url, b] of was) {
    const a = now.get(url);
    if (a === undefined) continue;
    const add = (kind: ChangeKind, x: string | null, y: string | null): void => void changes.push({ url, kind, before: x, after: y });
    if (!isError(b) && isError(a)) add("now_error", String(b.httpStatus ?? ""), String(a.httpStatus ?? ""));
    if (isError(b) && !isError(a) && a.status === "ok") add("error_fixed", String(b.httpStatus ?? ""), String(a.httpStatus ?? ""));
    if (b.redirectedTo !== a.redirectedTo) add("redirect", b.redirectedTo, a.redirectedTo);
    if (!examined(b) || !examined(a) || isError(b) || isError(a)) continue;
    if (b.title !== a.title) add("title", b.title, a.title);
    if (b.metaDescription !== a.metaDescription) add("description", b.metaDescription, a.metaDescription);
    if (b.canonical !== a.canonical) add("canonical", b.canonical, a.canonical);
    if (!b.noindex && a.noindex) add("noindex_added", null, null);
    if (b.noindex && !a.noindex) add("noindex_removed", null, null);
    if (b.hasH1 && !a.hasH1) add("h1_lost", null, null);
    if (!b.hasH1 && a.hasH1) add("h1_gained", null, null);
  }
  const added = [...now.keys()].filter((u) => !was.has(u));
  const gone = [...was.keys()].filter((u) => !now.has(u));
  return {
    comparable: true,
    caveat,
    changes,
    added,
    notFoundAnyMore: partial ? [] : gone,
    notSeenThisTime: partial ? gone : [],
    totals,
  };
}

/** File name of the snapshot of one scope, e.g. klinik-sehat.test--blog.json ("site" for the whole site). Null for a URL that cannot be parsed. */
export function baselineFile(startUrl: string, pathPrefix: string | null | undefined): string | null {
  let host: string;
  try {
    host = new URL(startUrl.includes("://") ? startUrl : `https://${startUrl}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
  if (host === "") return null;
  const part = (pathPrefix ?? "").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase();
  return `${host}--${part === "" ? "site" : part}.json`;
}

/** Store-relative path: baselines/<date>/<file>. */
export const baselinePath = (date: string, startUrl: string, pathPrefix: string | null): string | null => {
  const f = baselineFile(startUrl, pathPrefix);
  return f === null ? null : `baselines/${date}/${f}`;
};
