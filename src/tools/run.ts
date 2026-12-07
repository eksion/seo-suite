// The single execution path used by both the MCP server and the CLI.

import { redactSecrets } from "../core/untrusted.ts";
import { ALL_TOOLS } from "./definitions.ts";
import { result, type ToolDefinition, type ToolDeps, type ToolResult } from "./types.ts";

export function findTool(name: string): ToolDefinition | undefined {
  return ALL_TOOLS.find((t) => t.name === name);
}

export function findToolByCli(path: readonly string[]): ToolDefinition | undefined {
  return ALL_TOOLS.find((t) => t.cli.length === path.length && t.cli.every((p, i) => p === path[i]));
}

/** Redact credential-like strings from every string in a result before it leaves the process. */
function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value) as unknown as T;
  if (Array.isArray(value)) return value.map(redactDeep) as unknown as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as unknown as T;
  }
  return value;
}

export async function runTool(tool: ToolDefinition, rawInput: unknown, deps: ToolDeps): Promise<ToolResult> {
  const parsed = tool.input.safeParse(rawInput ?? {});
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
    return result({ ok: false, status: "invalid_input", data: null, hint: `Check the arguments: ${problems}` });
  }
  try {
    return redactDeep(await tool.run(parsed.data, deps));
  } catch (e) {
    const message = redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300);
    return result({ ok: false, status: "error", data: null, hint: `Unexpected error: ${message}`, coverage: ["The tool failed before finishing."] });
  }
}

/** Stable JSON text, identical for MCP and CLI. */
export function toJson(r: ToolResult): string {
  return JSON.stringify(r, null, 2);
}
