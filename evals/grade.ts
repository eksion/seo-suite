// Grade a finished audit run: reads the saved findings.json and report.md under a project folder and prints the score.
//   bun evals/grade.ts <project dir>
// Exit code 0 when every check passes, 1 otherwise, 2 when nothing was saved.

import fs from "node:fs";
import path from "node:path";
import { scoreAudit } from "./score.ts";
import { currentSite } from "./sites/index.ts";

const { answerKey } = currentSite();

const dir = process.argv[2];
if (dir === undefined) {
  console.error("usage: bun evals/grade.ts <project dir>");
  process.exit(2);
}
const auditRoot = path.join(dir, ".seo-suite", "artifacts", "audit");
const day = fs.existsSync(auditRoot) ? fs.readdirSync(auditRoot).sort().at(-1) : undefined;
if (day === undefined) {
  console.error("No saved audit found.");
  process.exit(2);
}
const findings = JSON.parse(fs.readFileSync(path.join(auditRoot, day, "findings.json"), "utf8"));
const reportPath = path.join(auditRoot, day, "report.md");
const report = fs.existsSync(reportPath) ? fs.readFileSync(reportPath, "utf8") : "";
const score = scoreAudit(answerKey, { findings, report });
for (const c of score.checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.label} (${c.detail})`);
console.log(`\n${score.passed}/${score.total} checks passed`);
process.exit(score.passed === score.total ? 0 : 1);
