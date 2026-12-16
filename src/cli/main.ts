#!/usr/bin/env bun
import { openInBrowser, startWizard } from "../connect/wizard.ts";
import { safeFetch } from "../core/fetch.ts";
import { createSecrets } from "../core/secrets.ts";
import { CATALOG, findProvider } from "../providers/catalog.ts";
import { createApiClient } from "../providers/http.ts";
import { pagespeedVerifier } from "../tools/provider-tools.ts";
import { VERSION } from "../core/version.ts";
import { serveStdio } from "../mcp/server.ts";
import { ALL_TOOLS } from "../tools/definitions.ts";
import { findToolByCli, runTool, toJson } from "../tools/run.ts";
import { createSession } from "../tools/types.ts";

const USAGE = `SEO Suite ${VERSION}

Usage:
  ss <tool> [--json '<arguments>'] [--url <url>]
  ss mcp                          start the MCP server on stdio
  ss connect <provider>           connect a data source: opens a page on this computer where you paste your key

Tools:
${ALL_TOOLS.map((t) => `  ss ${t.cli.join(" ").padEnd(16)} ${t.description.split(". ")[0]}`).join("\n")}

Every tool prints one JSON object: { ok, status, data, coverage, warnings, hint }.`;

/** Split argv into the tool path (leading words) and flags. */
export function parseArgs(argv: readonly string[]): { path: string[]; json: string | null; flags: Record<string, string> } {
  const path: string[] = [];
  const flags: Record<string, string> = {};
  let json: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] as string;
    if (a === "--json") {
      json = argv[i + 1] ?? "";
      i += 1;
    } else if (a.startsWith("--")) {
      flags[a.slice(2)] = argv[i + 1] ?? "";
      i += 1;
    } else if (Object.keys(flags).length === 0 && json === null) {
      path.push(a);
    }
  }
  return { path, json, flags };
}

/** `ss connect <provider>`: the same local page the agent can open, for people who run it themselves. Waits until it is saved, times out, or is stopped. */
export async function connectCommand(providerId: string | undefined, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const info = providerId === undefined ? undefined : findProvider(providerId);
  if (info === undefined) {
    err(`Say which data source to connect. Available now: ${CATALOG.map((p) => p.id).join(", ")}.\nExample: ss connect pagespeed`);
    return 2;
  }
  const secrets = createSecrets();
  out(`${info.name}\n\n${info.gives}\n\nHow to get the key:\n${info.setup.map((s, i) => `  ${i + 1}. ${s}`).join("\n")}\n${info.setupUrl === null ? "" : `\nWhere: ${info.setupUrl}\n`}`);
  const handle = await startWizard({ provider: info, secrets, verify: pagespeedVerifier(createApiClient()), openBrowser: openInBrowser });
  out(`\nA page is opening in your browser. If it does not, open this address on this computer:\n  ${handle.url}\n\nPaste the key there, not here. Waiting up to 10 minutes...`);
  const outcome = await handle.done;
  if (outcome.kind === "saved") {
    out(`\nConnected. The key is stored in ${outcome.backend === "keychain" ? "your system keychain" : "an encrypted file in your user folder"}.`);
    return 0;
  }
  err(outcome.kind === "timeout" ? "\nTimed out. Run the command again when the key is ready." : outcome.kind === "too_many_failures" ? "\nToo many wrong tries. Run the command again with a fresh key." : "\nStopped.");
  return 1;
}

/** Exit code that tells the entry point to keep the process alive (the MCP server runs until stdin closes). */
export const KEEP_RUNNING = -1;

export async function main(argv: readonly string[], out: (s: string) => void = console.log, err: (s: string) => void = console.error): Promise<number> {
  const [first] = argv;
  if (first === undefined || first === "help" || first === "--help" || first === "-h") {
    out(USAGE);
    return first === undefined ? 2 : 0;
  }
  if (first === "--version" || first === "-v" || first === "version") {
    out(VERSION);
    return 0;
  }
  if (first === "connect") {
    return connectCommand(argv[1], out, err);
  }
  if (first === "mcp") {
    await serveStdio();
    return KEEP_RUNNING;
  }

  const { path, json, flags } = parseArgs(argv);
  const tool = findToolByCli(path);
  if (tool === undefined) {
    err(`Unknown command: ss ${path.join(" ")}\n\n${USAGE}`);
    return 2;
  }
  let input: unknown = flags;
  if (json !== null) {
    try {
      input = JSON.parse(json);
    } catch {
      err("--json must be valid JSON, for example: --json '{\"url\":\"https://example.com\"}'");
      return 2;
    }
  }
  // A CLI call is one process, so nothing is remembered between commands; pass the crawl's list explicitly there.
  const r = await runTool(tool, input, { fetch: safeFetch, session: createSession() });
  out(toJson(r));
  return r.ok ? 0 : 1;
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  if (code !== KEEP_RUNNING) process.exit(code);
}
