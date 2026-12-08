// Render a findings.v1 document as the owner-facing Markdown report. Pure function: same input, same output.
// Every number printed here is copied from the document; nothing is computed or estimated. The model writes the
// summary and the "next step" wording; code writes every section, so a report can never stop half way.

import type { FindingsDoc } from "../tools/schemas.ts";

type Finding = FindingsDoc["findings"][number];

export interface ReportInput {
  readonly doc: FindingsDoc;
  /** Two to four sentences for the owner, written by the agent. Plain words. */
  readonly summary: string;
  readonly version: string;
}

export const MAX_TOP_FINDINGS = 3;
const SEVERITY_ORDER: Readonly<Record<Finding["severity"], number>> = { high: 0, medium: 1, low: 2, info: 3 };
const STATUS_LABEL: Readonly<Record<Finding["status"], string>> = { proven: "proven", needs_check: "needs checking", not_examined: "not examined" };

/** Always shown, because the crawl never covers them (see ss-audit). */
export const ALWAYS_NOT_MEASURED: readonly string[] = [
  "Pages that need JavaScript to show their content were not judged.",
  "Traffic, rankings, keyword volume, backlinks and page speed were not measured.",
];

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

function pagesLine(f: Finding): string {
  const shown = f.scope.urls.slice(0, 5).join(", ");
  const more = f.scope.urls.length > 5 ? ` and ${f.scope.urls.length - 5} more` : "";
  return `${shown}${more}`;
}

function countLine(f: Finding): string {
  return `${f.scope.affected} of the ${f.scope.examined} pages we examined`;
}

export function renderReport({ doc, summary, version }: ReportInput): string {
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

  out.push(`# Website check: ${doc.site}`);
  out.push(`Date: ${doc.date} · Pages examined: ${doc.scope.pagesExamined} of a limit of ${doc.scope.pageLimit}`);
  out.push("");
  out.push("## The short version");
  out.push(plain(summary) || "No summary was written.");
  out.push("");

  out.push("## Do these first");
  if (top.length === 0) {
    out.push("Nothing here needs action right now.");
  } else {
    top.forEach((f, i) => {
      out.push(`### ${i + 1}. ${plain(f.title)} (${STATUS_LABEL[f.status]})`);
      out.push(`- **What we found:** ${countLine(f)}.`);
      out.push(`- **Pages:** ${pagesLine(f)}`);
      if (f.evidence.length > 0) out.push(`- **Evidence:** ${f.evidence.map((e) => `${plain(e.fact)} (${e.tool})`).join("; ")}`);
      if (f.status === "needs_check") {
        out.push(`- **To confirm:** ${plain(f.question ?? "")}`);
        if (f.fix !== null) out.push(`- **If it is a problem:** ${plain(f.fix)}`);
      } else if (f.fix !== null) {
        out.push(`- **What to do:** ${plain(f.fix)}`);
      }
      out.push(`- **How to check it worked:** ${plain(f.verify_step)}`);
      out.push(`- **How sure we are:** ${f.confidence}; effort ${f.effort}`);
      out.push("");
    });
  }

  out.push("## Also worth knowing");
  if (rest.length === 0) out.push("Nothing else.");
  else for (const f of rest) out.push(`- ${plain(f.title)} (${STATUS_LABEL[f.status]}, ${f.severity}): ${countLine(f)}.`);
  out.push("");

  out.push("## Questions for you");
  if (uniqueQuestions.length === 0) out.push("None.");
  else for (const q of uniqueQuestions) out.push(`- ${q}`);
  out.push("");

  out.push("## What we could not look at");
  const limits = [...doc.coverage.map(plain), ...notExamined.map((f) => `${plain(f.title)}: ${plain(f.reason ?? "no reason given")}`), ...ALWAYS_NOT_MEASURED];
  const seenLimits = new Set<string>();
  for (const l of limits) if (!seenLimits.has(l)) (seenLimits.add(l), out.push(`- ${l}`));
  if (doc.scope.stoppedBecause === "max_pages") out.push("- The crawl stopped at the page limit, so counts describe the pages examined, not the whole site.");
  out.push("");

  out.push("## How this check was made");
  out.push(`SEO Suite ${version}, ${doc.mode} mode. Pages were fetched politely and the site's robots.txt was followed. Every number above comes from a tool result; none is an estimate.`);
  if (doc.mode === "sequential") out.push("The main agent did the analysis itself; no separate reviewer checked it.");
  out.push("");
  return out.join("\n");
}

/** The sections a complete report must contain, in order. Tests and the tool use this to prove nothing is missing. */
export const REPORT_SECTIONS: readonly string[] = [
  "## The short version",
  "## Do these first",
  "## Also worth knowing",
  "## Questions for you",
  "## What we could not look at",
  "## How this check was made",
];
