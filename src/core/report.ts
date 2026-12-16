// Render a findings.v1 document as the owner-facing Markdown report. Pure function: same input, same output.
// Every number printed here is copied from the document; nothing is computed or estimated. The model writes the
// summary and the "next step" wording; code writes every section, so a report can never stop half way.

import type { FindingsDoc } from "../tools/schemas.ts";
import { REPORT_TEXT, type Language, type ReportText } from "./report-text.ts";

type Finding = FindingsDoc["findings"][number];

export interface ReportInput {
  readonly doc: FindingsDoc;
  /** Two to four sentences for the owner, written by the agent. Plain words. */
  readonly summary: string;
  readonly version: string;
  /** Language of the fixed wording. The agent writes the summary and finding text in the user's language itself. Default "en". */
  readonly language?: Language;
}

export const MAX_TOP_FINDINGS = 3;
const SEVERITY_ORDER: Readonly<Record<Finding["severity"], number>> = { high: 0, medium: 1, low: 2, info: 3 };

/** Always shown, because the crawl never covers them (see ss-audit). */
export const ALWAYS_NOT_MEASURED: readonly string[] = REPORT_TEXT.en.alwaysNotMeasured;

const plain = (s: string): string => s.replace(/\r?\n+/g, " ").replace(/[ \t]+/g, " ").trim();

/** Findings the owner should act on first: proven or needs-checking, most severe first, original order on ties. */
export function pickTop(findings: readonly Finding[]): Finding[] {
  return findings
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => f.status !== "not_examined" && f.severity !== "info")
    .sort((a, b) => SEVERITY_ORDER[a.f.severity] - SEVERITY_ORDER[b.f.severity] || a.i - b.i)
    .slice(0, MAX_TOP_FINDINGS)
    .map(({ f }) => f);
}

export type PlanGroup = "now" | "schedule" | "decide";

/** Sort actionable findings into plan groups by status and effort. Most severe first, original order on ties. No model judgement involved. */
export function actionPlan(findings: readonly Finding[]): Record<PlanGroup, Finding[]> {
  const out: Record<PlanGroup, Finding[]> = { now: [], schedule: [], decide: [] };
  findings
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => f.status !== "not_examined" && f.severity !== "info")
    .sort((a, b) => SEVERITY_ORDER[a.f.severity] - SEVERITY_ORDER[b.f.severity] || a.i - b.i)
    .forEach(({ f }) => out[f.status === "needs_check" ? "decide" : f.effort === "small" ? "now" : "schedule"].push(f));
  return out;
}

function pagesLine(f: Finding, t: ReportText): string {
  const shown = f.scope.urls.slice(0, 5).join(", ");
  const more = f.scope.urls.length > 5 ? t.andMore(f.scope.urls.length - 5) : "";
  return `${shown}${more}`;
}

export function renderReport({ doc, summary, version, language = "en" }: ReportInput): string {
  const t = REPORT_TEXT[language];
  const countLine = (f: Finding): string => (f.scope.kind === "site" ? t.siteLine : t.countLine(f.scope.affected, f.scope.examined));
  const top = pickTop(doc.findings);
  const topIds = new Set(top.map((f) => f.id));
  const rest = doc.findings.filter((f) => !topIds.has(f.id) && f.status !== "not_examined");
  const notExamined = doc.findings.filter((f) => f.status === "not_examined");
  const questions = [
    ...doc.findings.filter((f) => f.status === "needs_check" && (f.question ?? "") !== "").map((f) => plain(f.question as string)),
    ...doc.open_questions.map(plain),
  ];
  const seen = new Set<string>();
  const uniqueQuestions = questions.filter((q) => (seen.has(q) ? false : (seen.add(q), true)));
  const out: string[] = [];

  out.push(`# ${t.title(doc.site)}`);
  out.push(t.meta(doc.date, doc.scope.pagesExamined, doc.scope.pageLimit));
  out.push("");
  out.push(`## ${t.sections.summary}`);
  out.push(plain(summary) || t.noSummary);
  out.push("");

  out.push(`## ${t.sections.first}`);
  if (top.length === 0) {
    out.push(t.nothingToDo);
  } else {
    top.forEach((f, i) => {
      out.push(`### ${i + 1}. ${plain(f.title)} (${t.status[f.status]})`);
      out.push(`- **${t.labels.found}:** ${countLine(f)}.`);
      out.push(`- **${t.labels.pages}:** ${pagesLine(f, t)}`);
      if (f.evidence.length > 0) out.push(`- **${t.labels.evidence}:** ${f.evidence.map((e) => `${plain(e.fact)} (${e.tool})`).join("; ")}`);
      if (f.status === "needs_check") {
        out.push(`- **${t.labels.toConfirm}:** ${plain(f.question ?? "")}`);
        if (f.fix !== null) out.push(`- **${t.labels.ifProblem}:** ${plain(f.fix)}`);
      } else if (f.fix !== null) {
        out.push(`- **${t.labels.whatToDo}:** ${plain(f.fix)}`);
      }
      out.push(`- **${t.labels.verify}:** ${plain(f.verify_step)}`);
      out.push(`- **${t.labels.sure}:** ${t.sure(f.confidence, f.effort)}`);
      out.push("");
    });
  }

  out.push(`## ${t.sections.also}`);
  if (rest.length === 0) out.push(t.nothingElse);
  else for (const f of rest) out.push(`- ${plain(f.title)} (${t.status[f.status]}, ${t.severityWord[f.severity]}): ${countLine(f)}.`);
  out.push("");

  out.push(`## ${t.sections.plan}`);
  const plan = actionPlan(doc.findings);
  const groups: [PlanGroup, string][] = [["now", t.plan.now], ["schedule", t.plan.schedule], ["decide", t.plan.decide]];
  if (groups.every(([g]) => plan[g].length === 0)) out.push(t.plan.empty);
  for (const [g, label] of groups) {
    if (plan[g].length === 0) continue;
    out.push(`**${label}**`);
    plan[g].forEach((f, i) => out.push(`${i + 1}. ${t.plan.line(plain(f.title), f.scope.kind === "site" ? null : f.scope.affected, f.scope.examined, t.severityWord[f.severity], f.effort)}`));
    out.push("");
  }

  out.push(`## ${t.sections.questions}`);
  if (uniqueQuestions.length === 0) out.push(t.none);
  else for (const q of uniqueQuestions) out.push(`- ${q}`);
  out.push("");

  out.push(`## ${t.sections.limits}`);
  const limits = [...doc.coverage.map(plain), ...notExamined.map((f) => `${plain(f.title)}: ${plain(f.reason ?? t.noReason)}`), ...t.alwaysNotMeasured];
  const seenLimits = new Set<string>();
  for (const l of limits) if (!seenLimits.has(l)) (seenLimits.add(l), out.push(`- ${l}`));
  if (doc.scope.stoppedBecause === "max_pages") out.push(`- ${t.stoppedAtLimit}`);
  out.push("");

  out.push(`## ${t.sections.method}`);
  out.push(t.method(version, doc.mode));
  if (doc.mode === "sequential") out.push(t.sequentialNote);
  out.push("");
  return out.join("\n");
}

/** The sections a complete report must contain, in order. Tests and the tool use this to prove nothing is missing. */
export const reportSections = (language: Language = "en"): readonly string[] => {
  const s = REPORT_TEXT[language].sections;
  return [s.summary, s.first, s.also, s.plan, s.questions, s.limits, s.method].map((x) => `## ${x}`);
};
export const REPORT_SECTIONS: readonly string[] = reportSections("en");
