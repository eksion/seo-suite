import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createFetcher } from "../src/core/fetch.ts";
import { ALL_TOOLS } from "../src/tools/definitions.ts";
import { runTool } from "../src/tools/run.ts";
import { checkKnownArtifact, schemaIdOf } from "../src/tools/schemas.ts";
import type { ToolDeps } from "../src/tools/types.ts";

const TOOLS = ALL_TOOLS.map((t) => t.name);
const NOW = new Date("2026-12-08T12:00:00Z");

const finding = (over: Record<string, unknown> = {}) => ({
  id: "f-001",
  title: "Two pages share the same title",
  status: "proven",
  severity: "medium",
  effort: "small",
  confidence: "high",
  scope: { kind: "group_of_pages", urls: ["https://klinik.test/a", "https://klinik.test/b"], affected: 2, examined: 40 },
  evidence: [{ tool: "site_crawl", fact: "2 of 40 examined pages have the title 'Klinik'" }],
  fix: "Give each page its own title that names the service it describes.",
  verify_step: "Run site_crawl again and check that duplicateTitles is 0.",
  ...over,
});

const doc = (over: Record<string, unknown> = {}) => ({
  schema: "findings.v1",
  site: "https://klinik.test/",
  date: "2026-12-08",
  mode: "sequential",
  scope: { startUrl: "https://klinik.test/", pathPrefix: null, pagesExamined: 40, pageLimit: 50, stoppedBecause: "complete" },
  coverage: ["JavaScript rendering was not checked."],
  findings: [finding()],
  open_questions: [],
  ...over,
});

const check = (content: unknown) => checkKnownArtifact(content, TOOLS, NOW);
const problems = (content: unknown): string[] => {
  const r = check(content);
  return r.known && !r.ok ? r.problems.map((p) => `${p.path}: ${p.message}`) : [];
};

describe("checkKnownArtifact()", () => {
  test("unknown or missing schema ids are not our business", () => {
    expect(check({ foo: 1 })).toEqual({ known: false });
    expect(check({ schema: "something.else" })).toEqual({ known: false });
    expect(check([1, 2])).toEqual({ known: false });
    expect(schemaIdOf("text")).toBeNull();
  });

  test("a complete valid findings file passes and lists the structural number paths", () => {
    const r = check(doc());
    expect(r).toMatchObject({ known: true, ok: true });
    expect(r.known && r.ok && r.allowBareNumbers).toContain("findings[*].scope.affected");
  });

  test("a proven finding must have evidence and a fix", () => {
    expect(problems(doc({ findings: [finding({ evidence: [] })] })).join("\n")).toContain("needs at least one piece of evidence");
    expect(problems(doc({ findings: [finding({ fix: null })] })).join("\n")).toContain("needs a fix");
  });

  test("evidence may only cite tools that exist", () => {
    const msg = problems(doc({ findings: [finding({ evidence: [{ tool: "ahrefs_magic", fact: "traffic is 9000" }] })] })).join("\n");
    expect(msg).toContain('"ahrefs_magic" is not a SEO Suite tool');
    expect(msg).toContain("site_crawl");
  });

  test("needs_check must say what to confirm; not_examined must say why", () => {
    expect(problems(doc({ findings: [finding({ status: "needs_check", fix: null })] })).join("\n")).toContain("must say what to confirm");
    expect(problems(doc({ findings: [finding({ status: "not_examined", evidence: [], fix: null })] })).join("\n")).toContain("must say why");
    expect(check(doc({ findings: [finding({ status: "needs_check", fix: null, question: "Ask the owner whether the page is meant to be hidden." })] }))).toMatchObject({ ok: true });
    expect(check(doc({ findings: [finding({ status: "not_examined", evidence: [], fix: null, reason: "The site's firewall blocked the crawler." })] }))).toMatchObject({ ok: true });
  });

  test("counts must be consistent: affected <= examined <= limit", () => {
    expect(problems(doc({ findings: [finding({ scope: { kind: "site", urls: ["https://klinik.test/"], affected: 50, examined: 40 } })] })).join("\n")).toContain("affected cannot be larger than examined");
    expect(problems(doc({ scope: { startUrl: "https://klinik.test/", pathPrefix: null, pagesExamined: 60, pageLimit: 50, stoppedBecause: "complete" } })).join("\n")).toContain("cannot be larger than pageLimit");
  });

  test("duplicate ids and malformed ids are rejected", () => {
    expect(problems(doc({ findings: [finding(), finding()] })).join("\n")).toContain("duplicate id f-001");
    expect(problems(doc({ findings: [finding({ id: "one" })] })).join("\n")).toContain("ids look like");
  });

  test("a future date is rejected, today and yesterday are fine", () => {
    expect(problems(doc({ date: "2027-03-01" })).join("\n")).toContain("in the future");
    expect(check(doc({ date: "2026-12-07" }))).toMatchObject({ ok: true });
  });

  test("unknown fields are rejected so invented columns do not slip in", () => {
    expect(problems(doc({ health_score: 82 })).join("\n")).toContain("health_score");
    expect(problems(doc({ findings: [finding({ impact_score: 9 })] })).join("\n")).toContain("impact_score");
  });

  test("negative or fractional counts and bad enums are rejected", () => {
    expect(problems(doc({ findings: [finding({ scope: { kind: "page", urls: ["https://klinik.test/"], affected: -1, examined: 3 } })] })).length).toBeGreaterThan(0);
    expect(problems(doc({ findings: [finding({ scope: { kind: "page", urls: ["https://klinik.test/"], affected: 1.5, examined: 3 } })] })).length).toBeGreaterThan(0);
    expect(problems(doc({ findings: [finding({ severity: "critical" })] })).length).toBeGreaterThan(0);
  });

  test("a finding must name at least one URL, and at most ten", () => {
    expect(problems(doc({ findings: [finding({ scope: { kind: "site", urls: [], affected: 0, examined: 0 } })] })).length).toBeGreaterThan(0);
    const many = Array.from({ length: 11 }, (_, i) => `https://klinik.test/${i}`);
    expect(problems(doc({ findings: [finding({ scope: { kind: "group_of_pages", urls: many, affected: 11, examined: 40 } })] })).length).toBeGreaterThan(0);
  });
});

describe("artifact_save with findings.v1", () => {
  const withProject = async (fn: (d: ToolDeps, dir: string) => Promise<void>): Promise<void> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ss-findings-"));
    try {
      await fn({ fetch: createFetcher({ sleep: async () => {} }), projectDir: dir, now: () => NOW }, dir);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  };
  const save = (d: ToolDeps, content: unknown) => runTool(ALL_TOOLS.find((t) => t.name === "artifact_save")!, { name: "audit/2026-12-08/findings.json", content, confirm: true }, d);

  test("a valid findings file is saved, with bare structural counts accepted", async () => {
    await withProject(async (d, dir) => {
      const r = await save(d, doc());
      expect(r.ok).toBe(true);
      const saved = JSON.parse(await fs.readFile(path.join(dir, ".seo-suite", "artifacts", "audit", "2026-12-08", "findings.json"), "utf8"));
      expect(saved.findings[0].scope.affected).toBe(2);
    });
  });

  test("an invalid findings file is refused with a list of what to fix, and nothing is written", async () => {
    await withProject(async (d, dir) => {
      const r = await save(d, doc({ findings: [finding({ evidence: [] })] }));
      expect(r.ok).toBe(false);
      expect(r.status).toBe("invalid_input");
      expect(r.hint).toContain("needs at least one piece of evidence");
      await expect(fs.stat(path.join(dir, ".seo-suite", "artifacts", "audit"))).rejects.toThrow();
    });
  });

  test("a metric smuggled into a findings file is still caught by the evidence validator", async () => {
    await withProject(async (d) => {
      const bad = doc();
      (bad.findings[0] as Record<string, unknown>)["evidence"] = [{ tool: "site_crawl", fact: "fine" }];
      // an extra bare number outside the allow-listed structural paths must still be refused (strict schema catches it)
      const r = await save(d, { ...bad, monthly_searches: 1200 });
      expect(r.ok).toBe(false);
    });
  });

  test("other JSON artifacts keep the old rules: bare numbers refused, no schema needed", async () => {
    await withProject(async (d) => {
      const r = await runTool(ALL_TOOLS.find((t) => t.name === "artifact_save")!, { name: "keyword-map.json", content: { clusters: [{ volume: 1200 }] }, confirm: true }, d);
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r.data)).toContain("E1");
    });
  });
});

describe("capabilities_get", () => {
  test("gives today's UTC date from the injected clock so skills never guess it", async () => {
    const r = await runTool(ALL_TOOLS.find((t) => t.name === "capabilities_get")!, {}, { fetch: createFetcher({ sleep: async () => {} }), now: () => NOW });
    expect((r.data as { today: string }).today).toBe("2026-12-08");
  });
});
