import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { safeFetch } from "../core/fetch.ts";
import { VERSION } from "../core/version.ts";
import { ALL_TOOLS } from "../tools/definitions.ts";
import { findTool, runTool, toJson } from "../tools/run.ts";
import { createSession, type ToolDeps } from "../tools/types.ts";

type JsonSchema = Record<string, unknown>;

/** The JSON Schema advertised to clients comes from the same zod schema the tool validates with. */
function advertisedSchema(tool: (typeof ALL_TOOLS)[number]): JsonSchema {
  const schema = (tool.input as unknown as { toJSONSchema(): JsonSchema }).toJSONSchema();
  const { $schema: _drop, ...rest } = schema;
  return { type: "object", ...rest };
}

// Arguments are validated by runTool(), not by the SDK, so MCP and the CLI return the same envelope
// for the same bad input (including the same hint) instead of two different error formats.
export function createServer(base: ToolDeps = { fetch: safeFetch }): Server {
  // One memory per server instance, that is, per agent connection.
  const deps: ToolDeps = { ...base, session: base.session ?? createSession() };
  const server = new Server({ name: "ss", version: VERSION }, { capabilities: { tools: {} } });

  server.setRequestHandler("tools/list", async () => ({
    tools: ALL_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: advertisedSchema(t) as { type: "object" },
      annotations: { readOnlyHint: t.readOnly, openWorldHint: true },
    })),
  }));

  server.setRequestHandler("tools/call", async (request) => {
    const tool = findTool(request.params.name);
    if (tool === undefined) {
      return { content: [{ type: "text" as const, text: `Unknown tool: ${request.params.name}` }], isError: true };
    }
    const r = await runTool(tool, request.params.arguments ?? {}, deps);
    return { content: [{ type: "text" as const, text: toJson(r) }], ...(r.ok ? {} : { isError: true }) };
  });

  return server;
}

export async function serveStdio(): Promise<void> {
  await createServer().connect(new StdioServerTransport());
}
