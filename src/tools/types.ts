// One tool definition, two doors (MCP and CLI). See specs/surface-cli-mcp.md in the private repo.

import type { z } from "zod";
import type { FetchStatus } from "../core/fetch.ts";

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

export interface ToolDeps {
  readonly fetch: (url: string, options?: import("../core/fetch.ts").FetchOptions) => Promise<import("../core/fetch.ts").FetchResult>;
  /** The user's project folder; the store lives in `<projectDir>/.seo-suite/`. Defaults to the working directory. */
  readonly projectDir?: string | undefined;
  readonly now?: (() => Date) | undefined;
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
