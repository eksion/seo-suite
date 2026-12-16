// One tool definition, two doors (MCP and CLI). See specs/surface-cli-mcp.md in the private repo.

import type { z } from "zod";
import type { FetchStatus } from "../core/fetch.ts";
import type { CrawlFacts } from "./complete.ts";

export type ToolStatus = "ok" | "confirmation_required" | "invalid_input" | "error" | FetchStatus;

/** Every tool returns this envelope. */
export interface ToolResult<D = unknown> {
  readonly ok: boolean;
  readonly status: ToolStatus;
  readonly data: D | null;
  /** What was and was not examined. Always present so limits are never hidden. */
  readonly coverage: readonly string[];
  readonly warnings: readonly string[];
  /** A short, concrete next action for the user or agent when ok is false. */
  readonly hint: string | null;
}

/**
 * What the running server remembers between tool calls in one session (one MCP connection or one CLI process).
 * It lets a later tool use what an earlier tool saw, so safety information does not depend on the model repeating it.
 */
export interface Session {
  /** Pages whose text looked like instructions, per scope key (see scopeKeyOf), from the latest crawl of that scope. */
  readonly flaggedPages: Map<string, readonly string[]>;
  /** Structural facts of the latest crawl per scope key, so audit_save can fill in the scope itself. */
  readonly crawls: Map<string, CrawlFacts>;
}

export const createSession = (): Session => ({ flaggedPages: new Map(), crawls: new Map() });

/** Memory key: site plus the part of the site that was crawled ("/" = whole site). A crawl of /blog/ never overwrites a whole-site crawl. */
export function scopeKeyOf(url: string, pathPrefix: string | null | undefined): string {
  const host = siteKeyOf(url);
  if (host === "") return "";
  const p = (pathPrefix ?? "").trim();
  return host + (p === "" ? "/" : p.startsWith("/") ? p : `/${p}`);
}

/** Entries of a scope-keyed map that belong to one site, newest last. */
export function entriesForSite<T>(map: ReadonlyMap<string, T>, url: string): [string, T][] {
  const host = siteKeyOf(url);
  return host === "" ? [] : [...map].filter(([k]) => k.startsWith(`${host}/`));
}

/** True when the page lies inside the audited part of the site. */
export function inScope(pageUrl: string, pathPrefix: string | null | undefined): boolean {
  const p = (pathPrefix ?? "").trim();
  if (p === "" || p === "/") return true;
  try {
    return new URL(pageUrl).pathname.startsWith(p.startsWith("/") ? p : `/${p}`);
  } catch {
    return false;
  }
}

/** Same key for www and non-www, any scheme and port. */
export function siteKeyOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

export interface ToolDeps {
  readonly fetch: (url: string, options?: import("../core/fetch.ts").FetchOptions) => Promise<import("../core/fetch.ts").FetchResult>;
  /** The user's project folder; the store lives in `<projectDir>/.seo-suite/`. Defaults to the working directory. */
  readonly projectDir?: string | undefined;
  readonly now?: (() => Date) | undefined;
  /** Credential storage. Defaults to the real one (env, OS keychain, encrypted file). Only provider code reads values from it. */
  readonly secrets?: import("../core/secrets.ts").Secrets | undefined;
  /** HTTP client for vendor APIs. Defaults to the real one. Tests inject a fake. */
  readonly api?: import("../providers/http.ts").ApiClient | undefined;
  /** Daily budget for calls that spend a vendor quota. Defaults to the real one (files in the user's config folder). */
  readonly guard?: import("../providers/budget.ts").Guard | undefined;
  /** Opens the local connection page in the user's browser. null = never open one (tests, headless). Default: try to open. */
  readonly openBrowser?: ((url: string) => void) | null | undefined;
  /** Certificate and protocol probe for the transport checks. Defaults to the real node:tls probe. */
  readonly tlsProbe?: import("../core/transport.ts").TlsProbe | undefined;
  /** Memory for this session. When absent, tools fall back to what the caller passes explicitly. */
  readonly session?: Session | undefined;
}

export interface ToolDefinition<S extends z.ZodType = z.ZodType> {
  /** snake_case MCP tool name. */
  readonly name: string;
  /** CLI path, e.g. ["page", "inspect"] becomes `ss page inspect`. */
  readonly cli: readonly string[];
  readonly description: string;
  readonly input: S;
  /** True when the tool never writes outside the cache and never spends quota. */
  readonly readOnly: boolean;
  /**
   * True when the tool spends the user's request quota at a vendor but writes nothing on this machine.
   * It is not read-only (it has a cost). It accepts an optional `confirm`: the budget guard (rule V7) asks for the user's agreement only once the day's soft limit is passed, and refuses past the hard limit.
   */
  readonly spendsQuota?: boolean;
  readonly run: (input: z.infer<S>, deps: ToolDeps) => Promise<ToolResult>;
}

export const result = <D>(partial: Partial<ToolResult<D>> & { data: D | null; ok: boolean; status: ToolStatus }): ToolResult<D> => ({
  coverage: [],
  warnings: [],
  hint: null,
  ...partial,
});
