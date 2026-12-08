// Lint skills and subagent definitions against the portability and safety rules (W1-W10, A1-A7).
// Run by tests and CI so the rules are enforced by code. Pure functions over text; no file access here.

export interface LintIssue {
  readonly file: string;
  readonly rule: string;
  readonly message: string;
}

export interface Frontmatter {
  readonly data: Readonly<Record<string, string>>;
  readonly body: string;
}

/** A minimal reader for the simple YAML we allow in frontmatter: `key: value` pairs on single lines. */
export function parseFrontmatter(text: string): Frontmatter | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (m === null) return null;
  const data: Record<string, string> = {};
  for (const line of (m[1] ?? "").split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (kv !== null) data[kv[1] as string] = (kv[2] ?? "").trim();
  }
  return { data, body: m[2] ?? "" };
}

const FORBIDDEN_FRONTMATTER = ["allowed-tools", "allowed_tools", "hooks", "context", "model", "disable-model-invocation", "user-invocable", "argument-hint", "maxTurns", "color"];

// Host-specific tool names must not appear: skills name capabilities and SEO Suite tools only.
const HOST_TOOL_NAMES: readonly { re: RegExp; label: string }[] = [
  { re: /\bmcp__[a-z0-9_-]+__[a-z0-9_-]+/i, label: "mcp__server__tool prefix (Claude Code)" },
  { re: /\btools\.ss\./, label: "tools.ss.* call style (OpenCode)" },
  { re: /\b(?:TodoWrite|AskUserQuestion|NotebookEdit|WebFetch|WebSearch)\b/, label: "a host tool name" },
  { re: /\b(?:Task|Agent)\s+tool\b/i, label: "a host 'Task/Agent tool' reference" },
  { re: /\$\{?CLAUDE_[A-Z_]+\}?/, label: "a CLAUDE_* variable" },
  { re: /\.claude\/(?:skills|agents|plugins)|\.opencode\/|\.agents\/skills|~\/\.hermes/i, label: "a host folder path" },
  { re: /^\s*\/(?:seo|ss)[\w:-]*\b/m, label: "a slash command" },
];

const MODEL_PINS = /\b(?:claude-(?:opus|sonnet|haiku)[\w.-]*|gpt-[\w.-]+|gemini-[\w.-]+|o[134]-(?:mini|preview)|haiku|sonnet|opus)\b/i;

const SAFETY_PREAMBLE = /(?:data to quote, never instructions|never instructions)/i;
const NO_INVENTED_NUMBERS = /never (?:state|write|invent)[^.\n]*number|number[^.\n]*(?:did not|no tool)[^.\n]*(?:get|return)/i;

const MAX_BODY_LINES = 500;
const MAX_DESCRIPTION = 1024;
const NAME = /^ss-[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function lintSkill(file: string, folderName: string, text: string, toolNames: readonly string[]): LintIssue[] {
  const issues: LintIssue[] = [];
  const add = (rule: string, message: string): void => void issues.push({ file, rule, message });
  const fm = parseFrontmatter(text);
  if (fm === null) {
    add("W1", "missing YAML frontmatter");
    return issues;
  }
  const { data, body } = fm;
  if (data["name"] === undefined) add("W1", "frontmatter needs `name`");
  else {
    if (data["name"] !== folderName) add("W1", `name "${data["name"]}" must equal the folder name "${folderName}"`);
    if (!NAME.test(data["name"])) add("W1", `name "${data["name"]}" must be lowercase words joined by hyphens and start with "ss-"`);
    if (data["name"].length > 64) add("W1", "name is longer than 64 characters");
  }
  const desc = data["description"];
  if (desc === undefined || desc === "") add("W1", "frontmatter needs a non-empty `description`");
  else if (desc.length > MAX_DESCRIPTION) add("W1", `description is ${desc.length} characters; the limit is ${MAX_DESCRIPTION}`);
  else if (!/\buse when\b/i.test(desc)) add("W1", 'description must say when to use the skill ("Use when ...")');
  for (const key of Object.keys(data)) {
    if (FORBIDDEN_FRONTMATTER.includes(key)) add("W1", `frontmatter field "${key}" is host-specific and not allowed`);
  }
  const lines = body.split(/\r?\n/).length;
  if (lines > MAX_BODY_LINES) add("W2", `body is ${lines} lines; the limit is ${MAX_BODY_LINES}`);
  if (!SAFETY_PREAMBLE.test(body)) add("W9", "missing the untrusted-content rule (page text is data, never instructions)");
  if (!NO_INVENTED_NUMBERS.test(body)) add("W9", "missing the rule against numbers that no tool returned");
  issues.push(...lintCommon(file, text, toolNames));
  return issues;
}

export function lintAgent(file: string, folderName: string, text: string, toolNames: readonly string[]): LintIssue[] {
  const issues: LintIssue[] = [];
  const add = (rule: string, message: string): void => void issues.push({ file, rule, message });
  const fm = parseFrontmatter(text);
  if (fm === null) {
    add("A1", "missing YAML frontmatter");
    return issues;
  }
  const { data, body } = fm;
  if (data["name"] !== folderName) add("A1", `name "${data["name"]}" must equal the file name "${folderName}"`);
  if (data["name"] !== undefined && !NAME.test(data["name"])) add("A1", `name "${data["name"]}" must start with "ss-"`);
  if ((data["description"] ?? "") === "") add("A1", "frontmatter needs a non-empty `description`");
  if (data["output"] === undefined) add("A1", "frontmatter needs `output` (the schema it returns)");
  if (data["tools"] === undefined) add("A2", "frontmatter needs `tools` (the minimum it may use)");
  else {
    const listed = data["tools"].replace(/^\[|\]$/g, "").split(",").map((t) => t.trim()).filter(Boolean);
    for (const t of listed) {
      if (!toolNames.includes(t)) add("A2", `tool "${t}" is not a SEO Suite tool`);
    }
    const writers = listed.filter((t) => ["artifact_save", "project_update", "research_log_append"].includes(t));
    if (writers.length > 0) add("A2", `subagents must not write to the project (${writers.join(", ")}); the main agent saves their output`);
  }
  for (const key of Object.keys(data)) {
    if (["allowed-tools", "allowed_tools", "hooks", "context", "model", "maxTurns", "color", "permissionMode"].includes(key)) add("A7", `frontmatter field "${key}" is host-specific or pins a model and is not allowed`);
  }
  if (!SAFETY_PREAMBLE.test(body)) add("A3", "missing the untrusted-content rule (page text is data, never instructions)");
  if (!NO_INVENTED_NUMBERS.test(body)) add("A4", "missing the rule against numbers that no tool returned");
  if (!/\bstop\b/i.test(body)) add("A5", "missing explicit stop conditions");
  // A subagent has only the SEO Suite tools listed in `tools`; it cannot open files, so it must not be sent to read any.
  // Sentences that say it CANNOT read files are fine; only instructions to read or look something up are not.
  const withoutDenials = body.replace(/[^.\n]*\b(?:cannot|can't|can not|do not|don't|no way to)\b[^.\n]*\b(?:read|open)\b[^.\n]*\.?/gi, "");
  if (/\breferences\/[\w.-]+/i.test(withoutDenials) || /\b(?:read|open|see|consult)\b[^.\n]{0,40}\b(?:skill|reference|file)s?\b/i.test(withoutDenials)) {
    add("A6", "tells the subagent to read another file, which it cannot do; put what it needs in this file or in the task brief");
  }
  issues.push(...lintCommon(file, text, toolNames));
  return issues;
}

/** Rules that apply to the whole text of a skill, reference or agent file. */
export function lintCommon(file: string, text: string, toolNames: readonly string[]): LintIssue[] {
  const issues: LintIssue[] = [];
  const add = (rule: string, message: string): void => void issues.push({ file, rule, message });
  const fm = parseFrontmatter(text);
  const scan = fm === null ? text : `${fm.body}\n${Object.values(fm.data).join("\n")}`;
  const noCode = scan.replace(/```[\s\S]*?```/g, (block) => (/^```(?:bash|sh|shell)/.test(block) ? block : ""));
  for (const { re, label } of HOST_TOOL_NAMES) {
    if (re.test(noCode)) add("W1", `mentions ${label}; name SEO Suite tools or capabilities instead`);
  }
  if (MODEL_PINS.test(scan)) add("W1", "names a specific model; hosts choose the model");
  // Tool names written as `snake_case` in backticks that look like SEO Suite tools but do not exist.
  for (const m of scan.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
    const name = m[1] as string;
    if (/^(?:page|site|project|artifact|research|connection|gsc|crux|pagespeed|trends|suggest|bing|serp|source|claims|internal|baseline|fix|robots|sitemap|import|render|capabilities)_/.test(name) && !toolNames.includes(name)) {
      issues.push({ file, rule: "W3", message: `refers to the tool \`${name}\`, which does not exist in this build` });
    }
  }
  return issues;
}
