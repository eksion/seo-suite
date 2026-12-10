// Fill the structural parts of a findings.v1 document from what the code already knows, and tidy unambiguous
// spellings, BEFORE validation. A small model should spend its effort on judgement, not on bookkeeping.
// Pure: no I/O. Everything it changes is returned in `notes` so the user and the agent can see it.

export interface CrawlFacts {
  readonly startUrl: string;
  readonly pathPrefix: string | null;
  readonly pagesExamined: number;
  readonly pageLimit: number;
  readonly stoppedBecause: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** "Needs Check", "needs-check", " NEEDS_CHECK " -> "needs_check". Anything else is left for validation to reject. */
const tidyEnum = (v: unknown, allowed: readonly string[]): unknown => {
  if (typeof v !== "string") return v;
  const t = v.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return allowed.includes(t) ? t : v;
};

/** A valid example shown when a document is rejected, so the next attempt can copy the shape. */
export const FINDING_EXAMPLE = {
  id: "f-001",
  title: "Two service pages have the same title",
  status: "proven",
  severity: "medium",
  effort: "small",
  confidence: "high",
  scope: { kind: "group_of_pages", urls: ["https://example.com/a", "https://example.com/b"], affected: 2, examined: 42 },
  evidence: [{ tool: "site_crawl", fact: "2 of 42 examined pages have the title 'Services'" }],
  fix: "Give each page a title that names its own service.",
  verify_step: "Run site_crawl again; duplicateTitles should be 0.",
};

export function completeFindings(raw: Record<string, unknown>, crawl: CrawlFacts | null, today: string): { doc: Record<string, unknown>; notes: string[] } {
  const notes: string[] = [];
  const doc: Record<string, unknown> = { ...raw };
  const fill = (key: string, value: unknown): void => {
    if (doc[key] === undefined) {
      doc[key] = value;
      notes.push(`${key} was filled in by SEO Suite`);
    }
  };

  fill("schema", "findings.v1");
  fill("date", today);
  fill("mode", "sequential");
  fill("coverage", []);
  fill("open_questions", []);
  doc["mode"] = tidyEnum(doc["mode"], ["native", "sequential"]);
  if (crawl !== null) {
    fill("site", crawl.startUrl);
    const given = isObj(doc["scope"]) ? doc["scope"] : {};
    const scope: Record<string, unknown> = { ...given, startUrl: given["startUrl"] ?? crawl.startUrl, pathPrefix: given["pathPrefix"] === undefined ? crawl.pathPrefix : given["pathPrefix"] };
    // Counts come from the crawl, never from the model. A different value is replaced, and says so.
    for (const k of ["pagesExamined", "pageLimit", "stoppedBecause"] as const) {
      if (given[k] !== undefined && given[k] !== crawl[k]) notes.push(`scope.${k} was replaced with the value from the crawl (${String(crawl[k])})`);
      scope[k] = crawl[k];
    }
    if (doc["scope"] === undefined) notes.push("scope was filled in from the crawl");
    doc["scope"] = scope;
  }

  if (Array.isArray(doc["findings"])) {
    doc["findings"] = doc["findings"].map((f: unknown) => {
      if (!isObj(f)) return f;
      const out: Record<string, unknown> = { ...f };
      out["status"] = tidyEnum(out["status"], ["proven", "needs_check", "not_examined"]);
      out["severity"] = tidyEnum(out["severity"], ["high", "medium", "low", "info"]);
      out["effort"] = tidyEnum(out["effort"], ["small", "medium", "large"]);
      out["confidence"] = tidyEnum(out["confidence"], ["high", "medium", "low"]);
      if (isObj(out["scope"])) {
        const s: Record<string, unknown> = { ...out["scope"] };
        s["kind"] = tidyEnum(s["kind"], ["page", "group_of_pages", "site"]);
        const urls = Array.isArray(s["urls"]) ? s["urls"] : [];
        if (s["kind"] === undefined && urls.length > 0) s["kind"] = urls.length === 1 ? "page" : "group_of_pages";
        // One named page is one affected page; for anything larger only the model knows how many.
        if (s["affected"] === undefined && s["kind"] === "page") s["affected"] = 1;
        if (s["examined"] === undefined && crawl !== null) s["examined"] = crawl.pagesExamined;
        out["scope"] = s;
      }
      return out;
    });
  }
  return { doc, notes };
}
