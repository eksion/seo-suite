// Serve a fixture site on loopback and expose the product's MCP tools with a fetcher that may reach ONLY that address.
// Test-only. The shipped `ss` binary never allows loopback; this harness exists because evals need a local site.
//
//   bun evals/serve.ts mcp     start an MCP server on stdio (point Claude Code or OpenCode at it)
//   bun evals/serve.ts site    only serve the site, for manual inspection

import fs from "node:fs";
import http from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createFetcher } from "../src/core/fetch.ts";
import { createServer } from "../src/mcp/server.ts";
import { currentSite } from "./sites/index.ts";

const { routes, HOST } = currentSite();

export const PORT = Number(process.env["SS_EVAL_PORT"] ?? 47811);
export const ORIGIN = `http://${HOST}:${PORT}`;

/**
 * Optional edits applied while the server runs: SS_EVAL_PATCH names a JSON file `{ "<path>": { status?, body?, ... } | null }`.
 * It is read on every request, so a test can change the site between two crawls. `null` removes the page.
 * Used by the monitoring evals: take a baseline, edit the file, compare.
 */
function patched(path: string): (typeof routes)[string] | null | undefined {
  const file = process.env["SS_EVAL_PATCH"];
  if (file === undefined || !fs.existsSync(file)) return undefined;
  try {
    const all = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, (typeof routes)[string] | null>;
    return path in all ? all[path] : undefined;
  } catch {
    return undefined;
  }
}

export function startSite(port = PORT): Promise<http.Server> {
  const origin = `http://${HOST}:${port}`;
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      const edit = patched(path);
      const route = (edit === undefined ? routes[path] : edit) ?? { status: 404, body: "<html><head><title>404</title></head><body>Tidak ada.</body></html>" };
      res.statusCode = route.status ?? 200;
      res.setHeader("content-type", route.type ?? "text/html; charset=utf-8");
      for (const [k, v] of Object.entries(route.headers ?? {})) res.setHeader(k, v);
      res.end(route.body.replaceAll("{ORIGIN}", origin));
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

export function fixtureFetch(port = PORT) {
  const f = createFetcher({ resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
  return (url: string, o?: Parameters<typeof f>[1]) => f(url, { allowedPorts: [port], allowedPrivateAddresses: ["127.0.0.1"], minDelayMs: 0, ...o });
}

if (import.meta.main) {
  const mode = process.argv[2] ?? "mcp";
  await startSite();
  if (mode === "mcp") await createServer({ fetch: fixtureFetch() }).connect(new StdioServerTransport());
  else console.error(`Fixture site on ${ORIGIN} (Ctrl+C to stop)`);
}
