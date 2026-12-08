import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { evidence } from "../src/core/evidence.ts";
import { canonicalJson, checkName, hashInputs, isReserved, openStore, StoreError, STORE_DIR, type Store } from "../src/core/store.ts";

let dir = "";
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "ss-store-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const gsc = { tier: "measured", source: "gsc", market: "ID", period: null, unit: "clicks" } as const;
const open = (extra: { now?: () => Date } = {}): Promise<Store> => openStore({ projectDir: dir, consent: true, ...extra });
const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "no error";
  } catch (e) {
    return e instanceof StoreError ? e.code : `other: ${String(e)}`;
  }
};

describe("creating and opening", () => {
  test("refuses to create the folder without consent (S6)", async () => {
    expect(await code(openStore({ projectDir: dir }))).toBe("consent_required");
    await expect(fs.stat(path.join(dir, STORE_DIR))).rejects.toThrow();
  });

  test("creates project.json, a .gitignore (S8), and owner-only permissions", async () => {
    const s = await open();
    const meta = await s.meta();
    expect(meta.schema_version).toBe(1);
    expect(meta.id).toMatch(/^p_[0-9a-f]{12}$/);
    expect(await fs.readFile(path.join(s.root, ".gitignore"), "utf8")).toContain("connections.json");
    if (process.platform !== "win32") {
      expect((await fs.stat(s.root)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(path.join(s.root, "project.json"))).mode & 0o777).toBe(0o600);
    }
  });

  test("reopening an existing project needs no consent and keeps the same id", async () => {
    const first = await (await open()).meta();
    const again = await (await openStore({ projectDir: dir })).meta();
    expect(again.id).toBe(first.id);
  });

  test("a project from a newer version opens read-only with a warning (S5)", async () => {
    const s = await open();
    await fs.writeFile(path.join(s.root, "project.json"), JSON.stringify({ schema_version: 99, id: "p_x", created_at: "2030-01-01T00:00:00.000Z" }));
    const ro = await openStore({ projectDir: dir });
    expect(ro.readOnly).toBe(true);
    expect(ro.warnings[0]).toContain("newer SEO Suite");
    expect(await code(ro.writeText("profile.md", "x"))).toBe("read_only");
    expect(await code(ro.appendLog({ kind: "audit", inputs: {}, verdict: "v", artifact: null, sources: [] }))).toBe("read_only");
    expect(await ro.readText("profile.md")).toBeNull();
  });

  test("a project.json without a version is rejected, not guessed", async () => {
    const s = await open();
    await fs.writeFile(path.join(s.root, "project.json"), JSON.stringify({ id: "p_x" }));
    expect(await code(openStore({ projectDir: dir }))).toBe("unsupported_version");
  });
});

describe("names and paths (S10)", () => {
  test.each(["../../etc/passwd", "../x", "a/../../b", "/etc/passwd", "a//b", "a\\b", "C:/x", ".", "..", "a/./b", "UPPER", "with space", "bad$char", "-lead", "trail-", ""])(
    "rejects %p",
    (name) => {
      expect(() => checkName(name)).toThrow(StoreError);
    },
  );

  test.each(["profile.md", "artifacts/briefs/jasa-website-klinik.md", "baselines/2026-12-08/crawl.json", "a_b-c.d"])("accepts %p", (name) => {
    expect(checkName(name).length).toBeGreaterThan(0);
  });

  test("rejects names that are too deep or too long", () => {
    expect(() => checkName("a/b/c/d/e/f")).toThrow(StoreError);
    expect(() => checkName("a".repeat(201))).toThrow(StoreError);
  });

  test("writing through a symlink that points outside the store is refused", async () => {
    const s = await open();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "ss-outside-"));
    await fs.symlink(outside, path.join(s.root, "artifacts"));
    expect(await code(s.writeText("artifacts/evil.md", "x"))).toBe("path_escape");
    await expect(fs.readdir(outside)).resolves.toEqual([]);
    await fs.rm(outside, { recursive: true, force: true });
  });

  test("a symlinked file inside the store is not overwritten through the link", async () => {
    const s = await open();
    const victim = path.join(dir, "victim.txt");
    await fs.writeFile(victim, "original");
    await fs.symlink(victim, path.join(s.root, "profile.md"));
    expect(await code(s.writeText("profile.md", "pwned"))).toBe("path_escape");
    expect(await fs.readFile(victim, "utf8")).toBe("original");
  });
});

describe("managed files cannot be overwritten by callers (S2)", () => {
  test.each(["project.json", "research-log.jsonl", "connections.json", ".gitignore", "research-log.jsonl.lock", "artifacts/x.lock", "artifacts/x.tmp"])(
    "writeText and writeArtifact refuse %p",
    async (name) => {
      const s = await open();
      await s.appendLog({ kind: "audit", inputs: { a: 1 }, verdict: "v", artifact: null, sources: [] });
      const logBefore = await fs.readFile(path.join(s.root, "research-log.jsonl"), "utf8");
      expect(await code(s.writeText(name, "x"))).toBe("invalid_name");
      expect(await code(s.writeArtifact(name, { a: "b" }))).toBe("invalid_name");
      expect(await fs.readFile(path.join(s.root, "research-log.jsonl"), "utf8")).toBe(logBefore);
      expect((await s.meta()).schema_version).toBe(1);
    },
  );

  test("a file with a managed name in a subfolder is a normal file", async () => {
    const s = await open();
    await s.writeText("artifacts/project.json", "{}");
    expect(await s.readText("artifacts/project.json")).toBe("{}");
  });

  test("the project still opens after refused overwrite attempts", async () => {
    const s = await open();
    await s.writeText("project.json", "").catch(() => undefined);
    expect((await openStore({ projectDir: dir })).readOnly).toBe(false);
  });
});

describe("artifacts (S1, S2, S3)", () => {
  test("a bare number is refused and nothing is written", async () => {
    const s = await open();
    const err = await s.writeArtifact("keyword-map.json", { clusters: [{ name: "jasa website", volume: 1200 }] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).code).toBe("validation_failed");
    expect((err as StoreError).violations[0]?.rule).toBe("E1");
    expect(await s.readText("keyword-map.json")).toBeNull();
  });

  test("a valid artifact round-trips as readable JSON", async () => {
    const s = await open();
    const value = { clusters: [{ name: "x", clicks: evidence(5, gsc) }] };
    await s.writeArtifact("keyword-map.json", value);
    const text = (await s.readText("keyword-map.json")) ?? "";
    expect(text).toContain("\n"); // pretty-printed for humans (S3)
    expect(await s.readJson("keyword-map.json")).toEqual(JSON.parse(JSON.stringify(value)));
  });

  test("allow-listed bare numbers pass", async () => {
    const s = await open();
    await s.writeArtifact("a.json", { schema_version: 1 }, { allowBareNumbers: ["schema_version"] });
    expect(await s.readJson("a.json")).toEqual({ schema_version: 1 });
  });

  test("overwrites are atomic: no temporary files are left behind", async () => {
    const s = await open();
    for (let i = 0; i < 5; i += 1) await s.writeText("profile.md", `v${i}`);
    expect(await s.readText("profile.md")).toBe("v4");
    expect((await s.list("")).filter((n) => n.includes(".tmp"))).toEqual([]);
  });

  test("nested directories are created and listed", async () => {
    const s = await open();
    await s.writeText("artifacts/briefs/one.md", "1");
    await s.writeText("artifacts/briefs/two.md", "2");
    expect(await s.list("artifacts/briefs")).toEqual(["one.md", "two.md"]);
    expect(await s.list("artifacts")).toEqual(["briefs/"]);
    expect(await s.list("missing")).toEqual([]);
  });

  test("reading a missing file returns null, not an error", async () => {
    expect(await (await open()).readText("nope.md")).toBeNull();
  });
});

describe("research log (S2, S4)", () => {
  const entry = (inputs: unknown, kind: "keywords" | "trends" | "audit" = "keywords") => ({ kind, inputs, verdict: "done", artifact: null, sources: ["gsc"] as string[] });

  test("canonical hashing ignores key order and undefined fields", () => {
    expect(hashInputs({ a: 1, b: { c: 2, d: [1, 2] } })).toBe(hashInputs({ b: { d: [1, 2], c: 2 }, a: 1, z: undefined }));
    expect(hashInputs({ a: 1 })).not.toBe(hashInputs({ a: 2 }));
    expect(canonicalJson({ b: 1, a: [2, { y: 1, x: 2 }] })).toBe('{"a":[2,{"x":2,"y":1}],"b":1}');
  });

  test("the same research inside its TTL is found; a different input is not", async () => {
    const s = await open();
    await s.appendLog(entry({ seeds: ["jasa website"], market: "ID" }));
    const hit = await s.findLog("keywords", { market: "ID", seeds: ["jasa website"] });
    expect(hit?.verdict).toBe("done");
    expect(hit?.ttl_days).toBe(30);
    expect(await s.findLog("keywords", { seeds: ["lain"], market: "ID" })).toBeNull();
    expect(await s.findLog("trends", { seeds: ["jasa website"], market: "ID" })).toBeNull();
  });

  test("after the TTL the entry is no longer returned", async () => {
    let t = Date.parse("2026-12-01T00:00:00Z");
    const s = await open({ now: () => new Date(t) });
    await s.appendLog(entry({ q: 1 }, "trends")); // 1-day TTL
    t += 23 * 3_600_000;
    expect(await s.findLog("trends", { q: 1 })).not.toBeNull();
    t += 2 * 3_600_000;
    expect(await s.findLog("trends", { q: 1 })).toBeNull();
  });

  test("a caller can narrow the window, and the newest matching entry wins", async () => {
    let t = Date.parse("2026-12-01T00:00:00Z");
    const s = await open({ now: () => new Date(t) });
    await s.appendLog({ ...entry({ q: 1 }), verdict: "old" });
    t += 5 * 86_400_000;
    await s.appendLog({ ...entry({ q: 1 }), verdict: "new" });
    expect((await s.findLog("keywords", { q: 1 }))?.verdict).toBe("new");
    t += 2 * 86_400_000;
    expect((await s.findLog("keywords", { q: 1 }, 3))?.verdict).toBe("new");
    expect(await s.findLog("keywords", { q: 1 }, 1)).toBeNull();
  });

  test("a corrupt line does not hide the valid entries around it", async () => {
    const s = await open();
    await s.appendLog(entry({ q: 1 }));
    await fs.appendFile(path.join(s.root, "research-log.jsonl"), '{"id":"rl_torn","kind":"keyw\n');
    await s.appendLog({ ...entry({ q: 2 }), verdict: "after" });
    expect((await s.findLog("keywords", { q: 1 }))?.verdict).toBe("done");
    expect((await s.findLog("keywords", { q: 2 }))?.verdict).toBe("after");
  });

  test("an entry dated in the future is never trusted as fresh", async () => {
    const s = await open({ now: () => new Date("2026-12-01T00:00:00Z") });
    await fs.writeFile(path.join(s.root, "research-log.jsonl"), `${JSON.stringify({ id: "rl_f", at: "2030-01-01T00:00:00.000Z", kind: "keywords", inputs_hash: hashInputs({ q: 1 }), inputs: {}, verdict: "x", artifact: null, sources: [], ttl_days: 30 })}\n`);
    expect(await s.findLog("keywords", { q: 1 })).toBeNull();
  });

  test("verdicts are capped so the log cannot grow without bound", async () => {
    const s = await open();
    const e = await s.appendLog({ ...entry({ q: 1 }), verdict: "x".repeat(5000) });
    expect(e.verdict.length).toBe(500);
  });

  test("50 concurrent appends from this process all land intact (acceptance 1)", async () => {
    const s = await open();
    await Promise.all(Array.from({ length: 50 }, (_, i) => s.appendLog(entry({ i }))));
    const lines = (await fs.readFile(path.join(s.root, "research-log.jsonl"), "utf8")).trim().split("\n");
    expect(lines.length).toBe(50);
    for (const l of lines) JSON.parse(l);
    expect(new Set(lines.map((l) => (JSON.parse(l) as { id: string }).id)).size).toBe(50);
  });

  test("appends from separate processes do not corrupt the log (also true without the lock on local disks; the lock test above covers the lock itself)", async () => {
    const s = await open();
    const script = `
      import { openStore } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "core", "store.ts"))};
      const s = await openStore({ projectDir: ${JSON.stringify(dir)} });
      const id = process.argv[2];
      for (let i = 0; i < 15; i += 1) await s.appendLog({ kind: "audit", inputs: { id, i }, verdict: "v", artifact: null, sources: [] });
    `;
    const file = path.join(dir, "worker.ts");
    await fs.writeFile(file, script);
    const run = (id: string): Promise<number> =>
      new Promise((resolve) => {
        const c = spawn(process.execPath, [file, id], { stdio: "ignore" });
        c.on("exit", (code) => resolve(code ?? 1));
      });
    const codes = await Promise.all(["a", "b", "c", "d"].map(run));
    expect(codes).toEqual([0, 0, 0, 0]);
    const lines = (await fs.readFile(path.join(s.root, "research-log.jsonl"), "utf8")).trim().split("\n");
    expect(lines.length).toBe(60);
    for (const l of lines) JSON.parse(l);
    await expect(fs.stat(path.join(s.root, "research-log.jsonl.lock"))).rejects.toThrow();
  }, 30_000);

  test("an append waits while another writer holds a fresh lock, then proceeds when it is released", async () => {
    const s = await open();
    const lock = path.join(s.root, "research-log.jsonl.lock");
    await fs.writeFile(lock, "");
    let finished = false;
    const pending = s.appendLog(entry({ q: "held" })).then(() => void (finished = true));
    await new Promise((r) => setTimeout(r, 200));
    expect(finished).toBe(false);
    await expect(fs.readFile(path.join(s.root, "research-log.jsonl"), "utf8")).rejects.toThrow();
    await fs.rm(lock);
    await pending;
    expect(finished).toBe(true);
    expect((await s.findLog("keywords", { q: "held" }))?.verdict).toBe("done");
  });

  test("a stale lock left by a crashed process is cleared", async () => {
    const s = await open();
    const lock = path.join(s.root, "research-log.jsonl.lock");
    await fs.writeFile(lock, "");
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lock, old, old);
    await s.appendLog(entry({ q: 1 }));
    expect((await s.findLog("keywords", { q: 1 }))?.verdict).toBe("done");
  });
});

describe("no secrets in the store (acceptance 6)", () => {
  test("a full write cycle leaves no credential-like content", async () => {
    const s = await open();
    await s.writeText("profile.md", "Klinik gigi di Yogyakarta");
    await s.writeArtifact("audit/findings.json", { findings: [{ url: "https://x.test/", clicks: evidence(3, gsc) }] });
    await s.appendLog({ kind: "audit", inputs: { site: "https://x.test/" }, verdict: "ok", artifact: "audit/findings.json", sources: ["gsc"] });
    const all: string[] = [];
    const walk = async (d: string): Promise<void> => {
      for (const e of await fs.readdir(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else all.push(await fs.readFile(p, "utf8"));
      }
    };
    await walk(s.root);
    expect(all.join("\n")).not.toMatch(/AIza[0-9A-Za-z_-]{20,}|ya29\.|gh[pousr]_[A-Za-z0-9]{20,}|BEGIN (RSA )?PRIVATE KEY|Bearer\s+[A-Za-z0-9._-]{12,}/);
  });
});
