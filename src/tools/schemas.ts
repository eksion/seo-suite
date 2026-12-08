// Shapes of artifacts that skills save. A known `schema` id is validated strictly; see skills/ss-audit.
// Kept free of imports from definitions.ts: the registered tool names are passed in.

import * as z from "zod/v4";

const url = z.string().url().max(2048);
const text = (max: number) => z.string().trim().min(1).max(max);

const FindingV1 = z
  .object({
    id: z.string().regex(/^f-\d{3}$/, 'ids look like "f-001"'),
    title: text(200),
    /** proven: the problem itself is established by evidence. needs_check: the fact is established but whether it is a problem
     *  depends on something unknown (intent, rendering, data we do not have). not_examined: could not be looked at. */
    status: z.enum(["proven", "needs_check", "not_examined"]),
    /** A judgement, not a measurement. */
    severity: z.enum(["high", "medium", "low", "info"]),
    effort: z.enum(["small", "medium", "large"]),
    confidence: z.enum(["high", "medium", "low"]),
    scope: z
      .object({
        kind: z.enum(["page", "group_of_pages", "site"]),
        urls: z.array(url).min(1).max(10),
        affected: z.number().int().min(0),
        examined: z.number().int().min(0),
      })
      .strict(),
    evidence: z.array(z.object({ tool: text(60), fact: text(400) }).strict()).max(10),
    fix: text(600).nullable(),
    verify_step: text(400),
    question: text(300).nullable().optional(),
    reason: text(300).nullable().optional(),
  })
  .strict();

const FindingsV1 = z
  .object({
    schema: z.literal("findings.v1"),
    site: url,
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD"),
    mode: z.enum(["native", "sequential"]),
    scope: z
      .object({
        startUrl: url,
        pathPrefix: z.string().max(200).nullable(),
        pagesExamined: z.number().int().min(0),
        pageLimit: z.number().int().min(1).max(500),
        stoppedBecause: z.string().max(40),
      })
      .strict(),
    coverage: z.array(text(300)).max(30),
    findings: z.array(FindingV1).max(40),
    open_questions: z.array(text(300)).max(10),
  })
  .strict();

export type FindingsDoc = z.infer<typeof FindingsV1>;

/** Numbers that are structure (counts the code enumerated), not metrics. Used when saving findings.v1. */
export const FINDINGS_STRUCTURAL_NUMBERS: readonly string[] = [
  "scope.pagesExamined",
  "scope.pageLimit",
  "findings[*].scope.affected",
  "findings[*].scope.examined",
];

export interface SchemaProblem {
  readonly path: string;
  readonly message: string;
}

export type KnownArtifactCheck =
  | { readonly known: false }
  | { readonly known: true; readonly ok: true; readonly allowBareNumbers: readonly string[] }
  | { readonly known: true; readonly ok: false; readonly problems: readonly SchemaProblem[] };

export function schemaIdOf(content: unknown): string | null {
  if (typeof content !== "object" || content === null || Array.isArray(content)) return null;
  const id = (content as { schema?: unknown }).schema;
  return typeof id === "string" ? id : null;
}

export type FindingsCheck =
  | { readonly ok: true; readonly doc: FindingsDoc }
  | { readonly ok: false; readonly problems: readonly SchemaProblem[] };

/**
 * Validate a findings.v1 document: shape first, then the rules that need more than a shape.
 * `toolNames` are the registered tools: a finding may only cite evidence from a tool that exists.
 */
export function validateFindingsV1(content: unknown, toolNames: readonly string[], now: Date): FindingsCheck {
  const parsed = FindingsV1.safeParse(content);
  const problems: SchemaProblem[] = [];
  if (!parsed.success) {
    for (const i of parsed.error.issues.slice(0, 12)) problems.push({ path: i.path.join(".") || "(root)", message: i.message });
    return { ok: false, problems };
  }
  const d = parsed.data;
  const tools = new Set(toolNames);
  const ids = new Set<string>();
  const latest = now.getTime() + 36 * 3_600_000;
  if (Date.parse(`${d.date}T00:00:00Z`) > latest) problems.push({ path: "date", message: "the date is in the future; use today's date from capabilities_get" });
  if (d.scope.pagesExamined > d.scope.pageLimit) problems.push({ path: "scope.pagesExamined", message: "cannot be larger than pageLimit" });

  d.findings.forEach((f, i) => {
    const at = `findings[${i}]`;
    if (ids.has(f.id)) problems.push({ path: `${at}.id`, message: `duplicate id ${f.id}` });
    ids.add(f.id);
    if (f.scope.affected > f.scope.examined) problems.push({ path: `${at}.scope`, message: "affected cannot be larger than examined" });
    if (f.status === "proven" && f.evidence.length === 0) problems.push({ path: `${at}.evidence`, message: "a proven finding needs at least one piece of evidence" });
    if (f.status === "proven" && f.fix === null) problems.push({ path: `${at}.fix`, message: "a proven finding needs a fix" });
    if (f.status === "needs_check" && (f.question ?? "") === "") problems.push({ path: `${at}.question`, message: "a needs_check finding must say what to confirm and with whom" });
    if (f.status === "not_examined" && (f.reason ?? "") === "") problems.push({ path: `${at}.reason`, message: "a not_examined item must say why it could not be examined" });
    f.evidence.forEach((e, j) => {
      if (!tools.has(e.tool)) problems.push({ path: `${at}.evidence[${j}].tool`, message: `"${e.tool}" is not a SEO Suite tool; cite one of: ${[...tools].join(", ")}` });
    });
  });
  return problems.length > 0 ? { ok: false, problems: problems.slice(0, 12) } : { ok: true, doc: d };
}

/** Validate an artifact against its declared schema, if the schema is one we know. */
export function checkKnownArtifact(content: unknown, toolNames: readonly string[], now: Date): KnownArtifactCheck {
  if (schemaIdOf(content) !== "findings.v1") return { known: false };
  const r = validateFindingsV1(content, toolNames, now);
  return r.ok ? { known: true, ok: true, allowBareNumbers: FINDINGS_STRUCTURAL_NUMBERS } : { known: true, ok: false, problems: r.problems };
}
