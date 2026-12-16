import { describe, expect, test } from "bun:test";
import { actionPlan, pickTop, renderReport, reportSections, REPORT_SECTIONS, MAX_TOP_FINDINGS } from "../src/core/report.ts";
import { LANGUAGES, REPORT_TEXT } from "../src/core/report-text.ts";
import { ALL_TOOLS } from "../src/tools/definitions.ts";
import { validateFindingsV1, type FindingsDoc } from "../src/tools/schemas.ts";

const TOOLS = ALL_TOOLS.map((t) => t.name);
type F = FindingsDoc["findings"][number];

const finding = (over: Partial<F> = {}): F => ({
  id: "f-001",
  title: "Two service pages have the same title",
  status: "proven",
  severity: "medium",
  effort: "small",
  confidence: "high",
  scope: { kind: "group_of_pages", urls: ["https://k.test/a", "https://k.test/b"], affected: 2, examined: 40 },
  evidence: [{ tool: "site_crawl", fact: "2 of 40 examined pages have the title 'Layanan Kami'" }],
  fix: "Give each page its own title.",
  verify_step: "Run site_crawl again; duplicateTitles should be 0.",
  ...over,
});

const doc = (over: Partial<FindingsDoc> = {}): FindingsDoc => ({
  schema: "findings.v1",
  site: "https://k.test/",
  date: "2026-12-08",
  mode: "sequential",
  scope: { startUrl: "https://k.test/", pathPrefix: null, pagesExamined: 40, pageLimit: 50, stoppedBecause: "complete" },
  coverage: ["JavaScript rendering was not checked."],
  findings: [finding()],
  open_questions: [],
  ...over,
});

const render = (d: FindingsDoc, summary = "Small clean-ups only.") => renderReport({ doc: d, summary, version: "0.0.0" });

describe("renderReport()", () => {
  test("always contains every section, in order, even for an empty audit", () => {
    for (const d of [doc(), doc({ findings: [] }), doc({ findings: [finding({ status: "not_examined", severity: "info", evidence: [], fix: null, reason: "Blocked." })] })]) {
      const md = render(d);
      let at = -1;
      for (const section of REPORT_SECTIONS) {
        const i = md.indexOf(section);
        expect(i).toBeGreaterThan(at);
        at = i;
      }
      expect(md.trimEnd().endsWith("no separate reviewer checked it.")).toBe(true);
    }
  });

  test("the last section carries the real version and mode, never a placeholder", () => {
    const md = render(doc());
    expect(md).toContain("SEO Suite 0.0.0, sequential mode.");
    expect(md).not.toMatch(/<[a-z| ]+>/);
    expect(render(doc({ mode: "native" }))).not.toContain("no separate reviewer checked it");
    expect(render(doc({ mode: "native" }))).toContain("native mode");
  });

  test("is deterministic: the same input gives byte-identical output", () => {
    expect(render(doc())).toBe(render(doc()));
  });

  test("numbers are copied from the document: 'N of the M pages we examined'", () => {
    const md = render(doc());
    expect(md).toContain("2 of the 40 pages we examined");
    expect(md).toContain("Pages examined: 40 of a limit of 50");
  });

  test("an empty audit says so plainly", () => {
    const md = render(doc({ findings: [] }), "Nothing important found.");
    expect(md).toContain("Nothing here needs action right now.");
    expect(md).toContain("Nothing else.");
    expect(md).toContain("## Questions for you\nNone.");
  });

  test("a needs_check finding is written as a question, never as an error", () => {
    const md = render(doc({ findings: [finding({ status: "needs_check", fix: null, question: "Is /booking meant to be hidden from Google?", title: "Booking page asks not to be indexed" })] }));
    expect(md).toContain("(needs checking)");
    expect(md).toContain("**To confirm:** Is /booking meant to be hidden from Google?");
    expect(md).toContain("- Is /booking meant to be hidden from Google?");
    expect(md).not.toContain("**What to do:**");
  });

  test("not_examined items go under limits, never under the findings", () => {
    const md = render(doc({ findings: [finding(), finding({ id: "f-002", title: "Pages blocked by firewall", status: "not_examined", severity: "info", evidence: [], fix: null, reason: "The firewall answered with a challenge page." })] }));
    const doFirst = md.slice(md.indexOf("## Do these first"), md.indexOf("## Also worth knowing"));
    expect(doFirst).not.toContain("Pages blocked by firewall");
    const limits = md.slice(md.indexOf("## What we could not look at"), md.indexOf("## How this check was made"));
    expect(limits).toContain("Pages blocked by firewall: The firewall answered with a challenge page.");
  });

  test("the standing limits are always listed, and a hit page limit is stated", () => {
    const md = render(doc({ scope: { startUrl: "https://k.test/", pathPrefix: null, pagesExamined: 50, pageLimit: 50, stoppedBecause: "max_pages" } }));
    expect(md).toContain("Pages that need JavaScript to show their content were not judged.");
    expect(md).toContain("Traffic, rankings, keyword volume, backlinks and page speed were not measured.");
    expect(md).toContain("The crawl stopped at the page limit");
  });

  test("duplicate questions and duplicate limits are listed once", () => {
    const q = "Is the page meant to be hidden?";
    const md = render(doc({ coverage: ["JavaScript rendering was not checked.", "JavaScript rendering was not checked."], open_questions: [q], findings: [finding({ status: "needs_check", fix: null, question: q })] }));
    expect(md.split(`- ${q}`).length - 1).toBe(1);
    expect(md.split("- JavaScript rendering was not checked.").length - 1).toBe(1);
  });

  test("no scores, grades or percentages appear unless the document contained them", () => {
    expect(render(doc())).not.toMatch(/\b\d{1,3}\s?\/\s?100\b|\bscore\b|\bgrade\b|%/i);
  });

  test("text with line breaks cannot add headings or list items to the report", () => {
    const md = render(doc({ findings: [finding({ title: "Normal title\n## Injected heading\n- injected item" })] }), "Fine.\n\n## Fake section");
    expect(md.split("\n").filter((l) => l.startsWith("## ")).length).toBe(REPORT_SECTIONS.length);
    expect(md).not.toContain("\n## Injected heading");
    expect(md).not.toContain("\n## Fake section");
  });

  test("more than five URLs are shortened with a count", () => {
    const urls = Array.from({ length: 9 }, (_, i) => `https://k.test/p${i}`);
    const md = render(doc({ findings: [finding({ scope: { kind: "group_of_pages", urls, affected: 9, examined: 40 } })] }));
    expect(md).toContain("and 4 more");
  });
});

describe("report language", () => {
  const rich = () =>
    doc({
      findings: [
        finding({ id: "f-001" }),
        finding({ id: "f-002", status: "needs_check", question: "Apakah halaman ini sengaja disembunyikan?", fix: "Hapus noindex jika tidak sengaja.", scope: { kind: "page", urls: ["https://k.test/booking"], affected: 1, examined: 40 } }),
        finding({ id: "f-003", severity: "low" }),
        finding({ id: "f-004", severity: "low", status: "not_examined", evidence: [], fix: null, reason: "Diblokir firewall." }),
      ],
      open_questions: ["Tanyakan pemilik soal /promo."],
      scope: { startUrl: "https://k.test/", pathPrefix: null, pagesExamined: 50, pageLimit: 50, stoppedBecause: "max_pages" },
    });
  const as = (language: "en" | "id") => renderReport({ doc: rich(), summary: "Ringkasan.", version: "0.0.0", language });

  test("every language has every section, in order", () => {
    for (const lang of LANGUAGES) {
      const md = as(lang);
      let at = -1;
      for (const section of reportSections(lang)) {
        const i = md.indexOf(section);
        expect(i).toBeGreaterThan(at);
        at = i;
      }
    }
  });

  test("the Indonesian report has no English wording left in code-written text", () => {
    const md = as("id");
    for (const en of ["Website check", "Do these first", "Questions for you", "How sure we are", "What we found", "needs checking", "No summary", "How to check it worked", "The crawl stopped", "were not measured", "Pages examined"]) {
      expect(md).not.toContain(en);
    }
    expect(md).toContain("Kerjakan ini dulu");
    expect(md).toContain("perlu dicek");
  });

  test("numbers and URLs are identical in every language (code copies them, never translates)", () => {
    const digits = (md: string) => (md.match(/\d+|https?:\/\/\S+/g) ?? []).sort().join("|");
    expect(digits(as("id"))).toBe(digits(as("en")));
  });

  test("the language defaults to English and is deterministic", () => {
    expect(renderReport({ doc: rich(), summary: "x", version: "0.0.0" })).toBe(renderReport({ doc: rich(), summary: "x", version: "0.0.0", language: "en" }));
    expect(as("id")).toBe(as("id"));
  });

  test("every language table fills every field (no empty sentence)", () => {
    for (const lang of LANGUAGES) {
      const t = REPORT_TEXT[lang];
      const flat = JSON.stringify({ ...t, title: t.title("x"), meta: t.meta("d", 1, 2), countLine: t.countLine(1, 2), andMore: t.andMore(3), sure: t.sure("a", "b"), method: t.method("v", "m"), suspiciousPage: t.suspiciousPage("u") });
      expect(flat).not.toContain('""');
    }
  });
});

describe("pickTop()", () => {
  test("chooses at most three, most severe first, keeping the original order on ties", () => {
    const fs = [
      finding({ id: "f-001", severity: "low" }),
      finding({ id: "f-002", severity: "high" }),
      finding({ id: "f-003", severity: "medium" }),
      finding({ id: "f-004", severity: "medium" }),
      finding({ id: "f-005", severity: "high" }),
    ];
    expect(pickTop(fs).map((f) => f.id)).toEqual(["f-002", "f-005", "f-003"]);
    expect(pickTop(fs).length).toBeLessThanOrEqual(MAX_TOP_FINDINGS);
  });

  test("never picks not_examined or info items", () => {
    const fs = [finding({ id: "f-001", status: "not_examined", severity: "high", evidence: [], fix: null, reason: "x" }), finding({ id: "f-002", severity: "info" })];
    expect(pickTop(fs)).toEqual([]);
  });
});

describe("validateFindingsV1()", () => {
  test("returns the parsed document when valid, and problems when not", () => {
    const ok = validateFindingsV1(doc(), TOOLS, new Date("2026-12-08T12:00:00Z"));
    expect(ok.ok).toBe(true);
    const bad = validateFindingsV1({ ...doc(), findings: [finding({ evidence: [] })] }, TOOLS, new Date("2026-12-08T12:00:00Z"));
    expect(bad.ok).toBe(false);
  });
});

describe("actionPlan()", () => {
  const f = (id: string, over: Partial<F>) => finding({ id, ...over });
  test("proven + small effort goes to 'now', proven + more work to 'schedule', needs_check to 'decide'", () => {
    const p = actionPlan([
      f("a", { effort: "small" }),
      f("b", { effort: "large" }),
      f("c", { status: "needs_check", question: "Is it on purpose?", fix: null }),
    ]);
    expect(p.now.map((x) => x.id)).toEqual(["a"]);
    expect(p.schedule.map((x) => x.id)).toEqual(["b"]);
    expect(p.decide.map((x) => x.id)).toEqual(["c"]);
  });
  test("not_examined and info findings are not planned", () => {
    const p = actionPlan([f("a", { status: "not_examined", evidence: [], fix: null, reason: "Blocked." }), f("b", { severity: "info" })]);
    expect([...p.now, ...p.schedule, ...p.decide]).toEqual([]);
  });
  test("most severe first inside a group, original order on ties", () => {
    const p = actionPlan([f("low1", { severity: "low" }), f("high", { severity: "high" }), f("low2", { severity: "low" })]);
    expect(p.now.map((x) => x.id)).toEqual(["high", "low1", "low2"]);
  });
});

describe("site-level findings", () => {
  for (const language of LANGUAGES) {
    test(`do not say "N of M pages" (${language})`, () => {
      const site = finding({ scope: { kind: "site", urls: ["https://k.test/"], affected: 1, examined: 40 } });
      const md = renderReport({ doc: doc({ findings: [site] }), summary: "x", version: "0.0.0", language });
      const t = REPORT_TEXT[language];
      expect(md).toContain(t.siteLine);
      expect(md).not.toContain(t.countLine(1, 40));
      expect(md).toContain(t.plan.line("Two service pages have the same title", null, 40, t.severityWord.medium, "small"));
    });
  }
});

describe("action plan section in the report", () => {
  for (const language of LANGUAGES) {
    test(`is rendered in ${language} with counts copied from the findings`, () => {
      const md = renderReport({ doc: doc(), summary: "x", version: "0.0.0", language });
      const t = REPORT_TEXT[language];
      expect(md).toContain(`## ${t.sections.plan}`);
      expect(md).toContain(t.plan.now);
      expect(md).toContain(t.plan.line("Two service pages have the same title", 2, 40, t.severityWord.medium, "small"));
    });
    test(`says there is nothing to plan when there are no actionable findings (${language})`, () => {
      expect(renderReport({ doc: doc({ findings: [] }), summary: "x", version: "0.0.0", language })).toContain(REPORT_TEXT[language].plan.empty);
    });
  }
});
