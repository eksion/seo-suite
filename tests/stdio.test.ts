import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import path from "node:path";

// Runs the real entry point as a child process over stdio, the way an agent host does.
const ENTRY = path.join(import.meta.dir, "..", "src", "cli", "main.ts");

function rpc(lines: readonly object[], waitFor: number, timeoutMs = 15_000): Promise<{ replies: any[]; exitedEarly: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ENTRY, "mcp"], { stdio: ["pipe", "pipe", "pipe"] });
    const replies: any[] = [];
    let buf = "";
    let exitedEarly = false;
    const done = (): void => {
      clearTimeout(timer);
      child.kill();
      resolve({ replies, exitedEarly });
    };
    const timer = setTimeout(done, timeoutMs);
    child.on("exit", () => {
      exitedEarly = replies.length < waitFor;
      done();
    });
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line !== "") replies.push(JSON.parse(line));
      }
      if (replies.length >= waitFor) done();
    });
    for (const l of lines) child.stdin.write(`${JSON.stringify(l)}\n`);
  });
}

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "probe", version: "0" } } };
const READY = { jsonrpc: "2.0", method: "notifications/initialized" };

describe("ss mcp over a real stdio process", () => {
  test("stays running, answers initialize and lists every tool", async () => {
    const { replies, exitedEarly } = await rpc([INIT, READY, { jsonrpc: "2.0", id: 2, method: "tools/list" }], 2);
    expect(exitedEarly).toBe(false);
    expect(replies[0].result.serverInfo.name).toBe("ss");
    const names = replies[1].result.tools.map((t: any) => t.name).sort();
    expect(names).toEqual(["artifact_save", "capabilities_get", "doctor", "page_inspect", "project_get", "project_update", "research_log_append", "research_log_find", "robots_check", "site_crawl"]);
  }, 30_000);

  test("a tool call returns the standard envelope", async () => {
    const { replies } = await rpc([INIT, READY, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "doctor", arguments: {} } }], 2);
    const env = JSON.parse(replies[1].result.content[0].text);
    expect(env).toMatchObject({ ok: true, status: "ok" });
  }, 30_000);

  test("an SSRF attempt through MCP is refused with a hint", async () => {
    const { replies } = await rpc([INIT, READY, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "page_inspect", arguments: { url: "http://169.254.169.254/latest/meta-data/" } } }], 2);
    const env = JSON.parse(replies[1].result.content[0].text);
    expect(env.status).toBe("ssrf_rejected");
    expect(replies[1].result.isError).toBe(true);
  }, 30_000);
});
