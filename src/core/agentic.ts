// Agent-readiness checks: AI-crawler policy in robots.txt, Content-Signal, llms.txt, soft-404 catch-all,
// Markdown delivery, agent discovery files and a server-rendered-shell hint. Every fact is computed by code;
// summaries use fixed wording and never contain text copied from a page. All requests go through the injected fetcher.

import { check, type CheckResult } from "./check-result.ts";
import type { FetchOptions, FetchResult, Fetcher } from "./fetch.ts";
import { isAllowed, parseRobots, type RobotsRules } from "./robots.ts";

export const AGENTIC_CHECK_IDS = [
  "robots-unreachable",
  "ai-crawler-policy",
  "content-signal-missing",
  "content-signal-invalid",
  "llms-txt-missing",
  "llms-txt-invalid",
  "llms-full-txt",
  "soft-404-catchall",
  "markdown-delivery",
  "well-known-files",
  "server-rendered-shell",
] as const;

/** Outbound requests per `agenticChecks` call: robots, llms, llms-full, probe, home, markdown, 4 well-known = 10. */
export const MAX_AGENTIC_REQUESTS = 12;
// Same as the fetcher default: real home pages are often over 1 MB once decompressed (w2nstudio.com is 1.5 MB).
const MAX_BODY_BYTES = 2_000_000;
const MIN_LLMS_CHARS = 50;
const SHELL_WORD_LIMIT = 50;

export type CrawlerKind = "training" | "search" | "user";
export interface AiCrawler {
  readonly token: string;
  readonly kind: CrawlerKind;
}

export const AI_CRAWLERS: readonly AiCrawler[] = [
  { token: "GPTBot", kind: "training" },
  { token: "OAI-SearchBot", kind: "search" },
  { token: "ChatGPT-User", kind: "user" },
  { token: "ClaudeBot", kind: "training" },
  { token: "Claude-SearchBot", kind: "search" },
  { token: "Claude-User", kind: "user" },
  { token: "anthropic-ai", kind: "training" },
  { token: "PerplexityBot", kind: "search" },
  { token: "Perplexity-User", kind: "user" },
  { token: "Google-Extended", kind: "training" },
  { token: "Applebot-Extended", kind: "training" },
  { token: "CCBot", kind: "training" },
  { token: "Bytespider", kind: "training" },
];

export const WELL_KNOWN_FILES: readonly { readonly name: string; readonly path: string }[] = [
  { name: "api-catalog", path: "/.well-known/api-catalog" },
  { name: "ai-catalog.json", path: "/.well-known/ai-catalog.json" },
  { name: "agent-card.json", path: "/.well-known/agent-card.json" },
  { name: "oauth-protected-resource", path: "/.well-known/oauth-protected-resource" },
];

export interface AgenticDeps {
  readonly fetch: Fetcher;
  /** Source of the random part of the soft-404 probe path. Injectable so tests are deterministic. */
  readonly random?: (() => string) | undefined;
}

// ---------------------------------------------------------------------------------------------- pure helpers

export type CrawlerAccess = "allow" | "disallow";

/** Whether each AI crawler may fetch "/" under RFC 9309 group matching (own group wins, else `*`, longest rule, Allow wins ties). */
export function crawlerPolicy(rules: RobotsRules): Record<string, CrawlerAccess> {
  return Object.fromEntries(AI_CRAWLERS.map((c) => [c.token, isAllowed(rules, c.token, "/") ? "allow" : "disallow"]));
}

const SIGNAL_LINE = /^\s*content-signal\s*:(.*)$/i;
const SIGNAL_PAIR = /^(?:search|ai-input|ai-train)=(?:yes|no)$/;

export interface ContentSignalFacts {
  /** Number of `Content-Signal:` lines. */
  readonly lines: number;
  /** Lines whose value is not a comma-separated list of search|ai-input|ai-train = yes|no pairs. */
  readonly invalid: number;
}

export function parseContentSignals(robotsText: string): ContentSignalFacts {
  let lines = 0;
  let invalid = 0;
  for (const raw of robotsText.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    const m = SIGNAL_LINE.exec(raw.split("#")[0] ?? "");
    if (m === null) continue;
    lines += 1;
    const pairs = (m[1] ?? "").split(",").map((p) => p.trim());
    if (pairs.some((p) => !SIGNAL_PAIR.test(p))) invalid += 1;
  }
  return { lines, invalid };
}

/** True for an HTML document, so an HTML soft-404 is never mistaken for a text/JSON/Markdown file. */
export function looksLikeHtml(body: string, contentType: string | null): boolean {
  if (/^\s*(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>])/i.test(body)) return true;
  return (contentType ?? "").toLowerCase().includes("html") && /<\/(?:html|body|head)>/i.test(body);
}

export function isJsonDocument(body: string): boolean {
  try {
    const v: unknown = JSON.parse(body);
    return typeof v === "object" && v !== null;
  } catch {
    return false;
  }
}

export type LlmsTxtState = "missing" | "invalid" | "valid";

/** llms.txt is optional. Valid means an H1, at least one Markdown link and at least 50 characters. */
export function classifyLlmsTxt(r: FetchResult): LlmsTxtState {
  const body = r.body ?? "";
  if (r.httpStatus !== 200 || body.trim() === "" || looksLikeHtml(body, r.contentType)) return "missing";
  const hasH1 = /^[^\S\n]*#[^\S\n]+\S/m.test(body);
  const hasLink = /\[[^\]\n]+\]\([^)\s]+\)/.test(body);
  return hasH1 && hasLink && body.trim().length >= MIN_LLMS_CHARS ? "valid" : "invalid";
}

export function visibleWordCount(html: string): number {
  const text = html
    .slice(0, MAX_BODY_BYTES)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ");
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

export function hasFrameworkRoot(html: string): boolean {
  return /<div\b[^>]*\bid=["'](?:root|app|__next|__nuxt|___gatsby|svelte)["']/i.test(html) || /<(?:app-root|ion-app)\b/i.test(html);
}

/** A fixed token when the response means "we could not look" (blocked, challenged, failed), else null. */
export function blockedReason(r: FetchResult, blockingHttp: readonly number[] = [401, 403, 429]): string | null {
  if (r.status !== "ok") return r.status;
  if (r.httpStatus !== null && blockingHttp.includes(r.httpStatus)) return `http_${r.httpStatus}`;
  return null;
}

// ---------------------------------------------------------------------------------------------- request plumbing

interface Ctx {
  readonly origin: string;
  readonly random: () => string;
  readonly get: (path: string, extra?: FetchOptions) => Promise<FetchResult>;
}

const failure = (url: string, reason: string): FetchResult => ({
  status: "error",
  url,
  httpStatus: null,
  contentType: null,
  headers: {},
  body: null,
  bytes: 0,
  redirects: [],
  redirectStatuses: [],
  setCookies: [],
  reason,
  blockVendor: null,
});

/** One request at a time is the caller's job; this enforces the budget and turns a throw into a failed result. */
function makeCtx(origin: string, deps: AgenticDeps): Ctx {
  let used = 0;
  const get = async (path: string, extra: FetchOptions = {}): Promise<FetchResult> => {
    const url = `${origin}${path}`;
    if (used >= MAX_AGENTIC_REQUESTS) return failure(url, "request budget exhausted");
    used += 1;
    try {
      return await deps.fetch(url, { acceptTypes: "any", maxBytes: MAX_BODY_BYTES, ...extra });
    } catch {
      return failure(url, "fetcher threw");
    }
  };
  return { origin, random: deps.random ?? (() => Math.random().toString(36).slice(2, 12)), get };
}

const notExamined = (id: string, label: string, token: string, urls: readonly string[]): CheckResult =>
  check({ id, status: "not_examined", severity: "info", summary: `${label} was not examined: the request ended with "${token}".`, urls });

// ---------------------------------------------------------------------------------------------- robots.txt

const POLICY_SUMMARY: Readonly<Record<CrawlerKind, string>> = {
  search: "robots.txt disallows the site root for AI search crawlers, so the site will not appear in those assistants' answers while the block stands. This may be intended.",
  training: "robots.txt disallows the site root for AI training crawlers. Blocking training is a choice, not a defect.",
  user: "robots.txt disallows the site root for AI fetchers that act when a person asks an assistant to open a page. This may be intended.",
};

export function policyChecks(rules: RobotsRules, robotsUrl: string): CheckResult[] {
  const policy = crawlerPolicy(rules);
  const out: CheckResult[] = [];
  for (const kind of ["search", "training", "user"] as const) {
    const group = AI_CRAWLERS.filter((c) => c.kind === kind);
    const blocked = group.filter((c) => policy[c.token] === "disallow");
    if (blocked.length === 0) continue;
    out.push(
      check({
        id: "ai-crawler-policy",
        status: "needs_check",
        severity: kind === "search" ? "medium" : "info",
        summary: POLICY_SUMMARY[kind],
        urls: [robotsUrl],
        count: blocked.length,
        detail: { outcome: `${kind}_blocked`, ...Object.fromEntries(AI_CRAWLERS.map((c) => [c.token, policy[c.token] ?? "allow"])) },
      }),
    );
  }
  if (out.length > 0) return out;
  return [
    check({
      id: "ai-crawler-policy",
      status: "proven",
      severity: "info",
      summary: "robots.txt allows the site root for every AI crawler checked.",
      urls: [robotsUrl],
      count: 0,
      detail: { outcome: "all_allowed", ...Object.fromEntries(AI_CRAWLERS.map((c) => [c.token, policy[c.token] ?? "allow"])) },
    }),
  ];
}

function contentSignalChecks(text: string, robotsUrl: string): CheckResult[] {
  const facts = parseContentSignals(text);
  if (facts.lines === 0) {
    return [
      check({
        id: "content-signal-missing",
        status: "proven",
        severity: "info",
        summary: "robots.txt has no Content-Signal line. It is optional and still a draft proposal.",
        urls: [robotsUrl],
        count: 0,
      }),
    ];
  }
  if (facts.invalid === 0) return [];
  return [
    check({
      id: "content-signal-invalid",
      status: "proven",
      severity: "info",
      summary: "robots.txt has Content-Signal lines that are not comma-separated search, ai-input or ai-train values set to yes or no.",
      urls: [robotsUrl],
      count: facts.invalid,
    }),
  ];
}

async function robotsChecks(ctx: Ctx): Promise<CheckResult[]> {
  const url = `${ctx.origin}/robots.txt`;
  const r = await ctx.get("/robots.txt", { respectRobots: false });
  const blocked = blockedReason(r, [429]);
  if (blocked !== null) return [notExamined("robots-unreachable", "robots.txt", blocked, [url])];
  const code = r.httpStatus ?? 0;
  if (code >= 500) {
    return [
      check({
        id: "robots-unreachable",
        status: "proven",
        severity: "medium",
        summary: `robots.txt answered HTTP ${code}. Under RFC 9309 crawlers treat that as "disallow everything", so the AI crawler policy was not evaluated.`,
        urls: [url],
        detail: { httpStatus: code },
      }),
    ];
  }
  if (code >= 400) {
    return [
      check({
        id: "robots-unreachable",
        status: "proven",
        severity: "info",
        summary: `No robots.txt (HTTP ${code}): crawling is allowed for every crawler.`,
        urls: [url],
        count: 0,
        detail: { httpStatus: code },
      }),
    ];
  }
  if (code < 200 || code >= 300) return [notExamined("robots-unreachable", "robots.txt", `http_${code}`, [url])];
  const raw = r.body ?? "";
  const text = looksLikeHtml(raw, r.contentType) ? "" : raw; // an HTML page served as robots.txt carries no rules
  return [...policyChecks(parseRobots(text), url), ...contentSignalChecks(text, url)];
}

// ---------------------------------------------------------------------------------------------- llms.txt

async function llmsChecks(ctx: Ctx): Promise<CheckResult[]> {
  const url = `${ctx.origin}/llms.txt`;
  const r = await ctx.get("/llms.txt");
  const blocked = blockedReason(r);
  if (blocked !== null) return [notExamined("llms-txt-missing", "llms.txt", blocked, [url])];
  const state = classifyLlmsTxt(r);
  if (state === "valid") return [];
  if (state === "missing") {
    return [
      check({
        id: "llms-txt-missing",
        status: "proven",
        severity: "info",
        summary: "No llms.txt file was found. It is optional and is not a ranking factor in search engines.",
        urls: [url],
        count: 0,
      }),
    ];
  }
  return [
    check({
      id: "llms-txt-invalid",
      status: "proven",
      severity: "info",
      summary: "llms.txt exists but lacks a Markdown H1 heading, a Markdown link, or at least 50 characters. The file is optional.",
      urls: [url],
      detail: { bytes: r.bytes },
    }),
  ];
}

async function llmsFullCheck(ctx: Ctx): Promise<CheckResult[]> {
  const url = `${ctx.origin}/llms-full.txt`;
  const r = await ctx.get("/llms-full.txt");
  const blocked = blockedReason(r);
  if (blocked !== null) return [notExamined("llms-full-txt", "llms-full.txt", blocked, [url])];
  const body = r.body ?? "";
  if (r.httpStatus !== 200 || body.trim() === "" || looksLikeHtml(body, r.contentType)) return [];
  return [check({ id: "llms-full-txt", status: "proven", severity: "info", summary: "An llms-full.txt file is present.", urls: [url], detail: { bytes: r.bytes } })];
}

// ---------------------------------------------------------------------------------------------- soft 404

async function soft404Check(ctx: Ctx): Promise<CheckResult[]> {
  const path = `/ss-probe-${ctx.random().replace(/[^a-z0-9]/gi, "")}`;
  const url = `${ctx.origin}${path}`;
  const r = await ctx.get(path);
  const blocked = blockedReason(r);
  if (blocked !== null) return [notExamined("soft-404-catchall", "The soft-404 probe", blocked, [url])];
  const code = r.httpStatus ?? 0;
  if (code >= 500) return [notExamined("soft-404-catchall", "The soft-404 probe", `http_${code}`, [url])];
  if (code < 200 || code >= 300) return [];
  return [
    check({
      id: "soft-404-catchall",
      status: "proven",
      severity: "medium",
      summary: `A request for a URL that cannot exist returned HTTP ${code} instead of 404, so the site serves soft 404 pages.`,
      urls: [url],
      detail: { httpStatus: code },
    }),
  ];
}

// ---------------------------------------------------------------------------------------------- home page

async function markdownCheck(ctx: Ctx): Promise<CheckResult[]> {
  const url = `${ctx.origin}/`;
  const r = await ctx.get("/", { headers: { accept: "text/markdown" }, headersOrigin: ctx.origin });
  const blocked = blockedReason(r);
  if (blocked !== null) return [notExamined("markdown-delivery", "Markdown delivery", blocked, [url])];
  if (r.httpStatus !== 200 || !(r.contentType ?? "").toLowerCase().startsWith("text/markdown")) return [];
  const vary = (r.headers["vary"] ?? "").toLowerCase().split(",").map((v) => v.trim());
  return [
    check({
      id: "markdown-delivery",
      status: "proven",
      severity: "info",
      summary: "The home page is served as text/markdown when the request asks for it.",
      urls: [url],
      detail: { varyAccept: vary.includes("accept") || vary.includes("*") },
    }),
  ];
}

async function shellCheck(ctx: Ctx): Promise<CheckResult[]> {
  const url = `${ctx.origin}/`;
  const r = await ctx.get("/");
  const blocked = blockedReason(r);
  if (blocked !== null) return [notExamined("server-rendered-shell", "The home page", blocked, [url])];
  const body = r.body ?? "";
  if (r.httpStatus !== 200 || !looksLikeHtml(body, r.contentType) || !hasFrameworkRoot(body)) return [];
  const words = visibleWordCount(body);
  if (words >= SHELL_WORD_LIMIT) return [];
  return [
    check({
      id: "server-rendered-shell",
      status: "needs_check",
      severity: "low",
      summary: "The home page HTML has few visible words and a JavaScript framework root. This check does not run JavaScript, so the content could not be judged.",
      urls: [url],
      detail: { visibleWords: words },
    }),
  ];
}

// ---------------------------------------------------------------------------------------------- well-known files

type WellKnownState = "json" | "absent" | "not_json" | "not_examined";

async function wellKnownState(ctx: Ctx, path: string): Promise<WellKnownState> {
  const r = await ctx.get(path);
  if (blockedReason(r) !== null) return "not_examined";
  const body = r.body ?? "";
  if (r.httpStatus !== 200 || body.trim() === "") return "absent";
  return !looksLikeHtml(body, r.contentType) && isJsonDocument(body) ? "json" : "not_json";
}

async function wellKnownCheck(ctx: Ctx): Promise<CheckResult[]> {
  const states: WellKnownState[] = [];
  for (const f of WELL_KNOWN_FILES) states.push(await wellKnownState(ctx, f.path));
  if (states.every((s) => s === "not_examined")) {
    return [notExamined("well-known-files", "The agent discovery files", "blocked", WELL_KNOWN_FILES.map((f) => `${ctx.origin}${f.path}`))];
  }
  const found = WELL_KNOWN_FILES.filter((_, i) => states[i] === "json");
  return [
    check({
      id: "well-known-files",
      status: "proven",
      severity: "info",
      summary: `${found.length} of ${WELL_KNOWN_FILES.length} agent discovery files were found as valid JSON. None is required.`,
      urls: found.map((f) => `${ctx.origin}${f.path}`),
      count: found.length,
      detail: Object.fromEntries(WELL_KNOWN_FILES.map((f, i) => [f.name, states[i] ?? "absent"])),
    }),
  ];
}

// ---------------------------------------------------------------------------------------------- entry point

function originOf(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** Runs every agent-readiness check against one origin: at most 10 requests, one at a time. Never throws. */
export async function agenticChecks(origin: string, deps: AgenticDeps): Promise<CheckResult[]> {
  const base = originOf(origin);
  if (base === null) return [notExamined("robots-unreachable", "The site", "invalid_origin", [])];
  const ctx = makeCtx(base, deps);
  const results: CheckResult[] = [];
  for (const step of [robotsChecks, llmsChecks, llmsFullCheck, soft404Check, shellCheck, markdownCheck, wellKnownCheck]) {
    results.push(...(await step(ctx)));
  }
  return results;
}
