import { describe, expect, test } from "bun:test";
import { completeFindings, type CrawlFacts } from "../src/tools/complete.ts";
import { validateFindingsV1 } from "../src/tools/schemas.ts";

const CRAWL: CrawlFacts = { startUrl: "https://k.test/", pathPrefix: null, pagesExamined: 42, pageLimit: 50, stoppedBecause: "complete" };
const TOOLS = ["site_crawl", "page_inspect"];
const NOW = new Date("2026-12-10T08:00:00Z");
const finding = (over: Record<string, unknown> = {}) => ({
  id: "f-001",
  title: "Two pages share a title",
  status: "proven",
  severity: "medium",
  effort: "small",
  confidence: "high",
  scope: { urls: ["https://k.test/a", "https://k.test/b"], affected: 2 },
  evidence: [{ tool: "site_crawl", fact: "2 of 42 pages share a title" }],
  fix: "Give each page its own title.",
  verify_step: "Run site_crawl again.",
  ...over,
});

describe("completeFindings()", () => {
  test("a model that writes only findings still gets a valid document", () => {
    const { doc, notes } = completeFindings({ findings: [finding()] }, CRAWL, "2026-12-10");
    const r = validateFindingsV1(doc, TOOLS, NOW);
    expect(r.ok).toBe(true);
    expect(notes.join(" ")).toContain("date");
    if (r.ok) {
      expect(r.doc.scope).toEqual({ startUrl: "https://k.test/", pathPrefix: null, pagesExamined: 42, pageLimit: 50, stoppedBecause: "complete" });
      expect(r.doc.findings[0]?.scope.kind).toBe("group_of_pages");
      expect(r.doc.findings[0]?.scope.examined).toBe(42);
    }
  });

  test("crawl numbers are never taken from the model: a wrong value is replaced and reported", () => {
    const { doc, notes } = completeFindings({ scope: { startUrl: "https://k.test/", pathPrefix: null, pagesExamined: 5, pageLimit: 50, stoppedBecause: "complete" }, findings: [] }, CRAWL, "2026-12-10");
    expect((doc["scope"] as any).pagesExamined).toBe(42);
    expect(notes.join(" ")).toContain("scope.pagesExamined was replaced");
  });

  test("friendly spellings of an enum are tidied; a real mistake is left for validation to reject", () => {
    const { doc } = completeFindings({ findings: [finding({ status: "Needs Check", severity: "HIGH", effort: "Small", confidence: "very high" })] }, CRAWL, "2026-12-10");
    const f = (doc["findings"] as any[])[0];
    expect([f.status, f.severity, f.effort]).toEqual(["needs_check", "high", "small"]);
    expect(f.confidence).toBe("very high");
    const r = validateFindingsV1(doc, TOOLS, NOW);
    expect(r.ok).toBe(false);
  });

  test("never invents judgement: a missing severity or fix is still an error", () => {
    const f = finding();
    delete (f as Record<string, unknown>)["severity"];
    const { doc } = completeFindings({ findings: [f] }, CRAWL, "2026-12-10");
    const r = validateFindingsV1(doc, TOOLS, NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.some((p) => p.path.includes("severity"))).toBe(true);
  });

  test("a single named page counts as one affected page; a group does not get a guessed count", () => {
    const one = completeFindings({ findings: [finding({ scope: { urls: ["https://k.test/a"] } })] }, CRAWL, "2026-12-10").doc["findings"] as any[];
    expect(one[0].scope.affected).toBe(1);
    const many = completeFindings({ findings: [finding({ scope: { urls: ["https://k.test/a", "https://k.test/b"] } })] }, CRAWL, "2026-12-10").doc["findings"] as any[];
    expect(many[0].scope.affected).toBeUndefined();
  });

  test("without a crawl in this session nothing about the scope is invented", () => {
    const { doc } = completeFindings({ findings: [] }, null, "2026-12-10");
    expect(doc["scope"]).toBeUndefined();
    expect(doc["site"]).toBeUndefined();
  });

  test("a document that is not an object of findings is passed through for validation to reject", () => {
    const { doc } = completeFindings({ findings: "oops" }, CRAWL, "2026-12-10");
    expect(validateFindingsV1(doc, TOOLS, NOW).ok).toBe(false);
  });
});
