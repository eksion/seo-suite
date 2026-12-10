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
  /** Pages whose text looked like instructions, per site (host without "www."), from the latest crawl of that site. */
  readonly flaggedPages: Map<string, readonly string[]>;
  /** Structural facts of the latest crawl per site, so audit_save can fill in the scope itself. */
  readonly crawls: Map<string, CrawlFacts>;
}

export const createSession = (): Session => ({ flaggedPages: new Map(), crawls: new Map() });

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
  readonly run: (input: z.infer<S>, deps: ToolDeps) => Promise<ToolResult>;
}

export const result = <D>(partial: Partial<ToolResult<D>> & { data: D | null; ok: boolean; status: ToolStatus }): ToolResult<D> => ({
  coverage: [],
  warnings: [],
  hint: null,
  ...partial,
});
