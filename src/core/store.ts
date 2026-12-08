// Local per-project store: plain files under `<project>/.seo-suite/`. See specs/core-store.md (private repo).
// Rules S1-S10: validated writes, atomic writes, append-only log, TTL reuse, versioning, slug-only names.

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { validateArtifact, type ValidateOptions, type Violation } from "./evidence.ts";

export const SCHEMA_VERSION = 1;
export const STORE_DIR = ".seo-suite";

export type LogKind = "keywords" | "trends" | "audit" | "demand" | "sources" | "crawl";

/** Default reuse windows in days (S4). */
export const DEFAULT_TTL_DAYS: Readonly<Record<LogKind, number>> = {
  keywords: 30,
  demand: 30,
  sources: 30,
  audit: 7,
  crawl: 7,
  trends: 1,
};

export interface ProjectMeta {
  readonly schema_version: number;
  readonly id: string;
  readonly created_at: string;
}

export interface LogEntry {
  readonly id: string;
  readonly at: string;
  readonly kind: LogKind;
  readonly inputs_hash: string;
  readonly inputs: unknown;
  readonly verdict: string;
  readonly artifact: string | null;
  readonly sources: readonly string[];
  readonly ttl_days: number;
}

export type StoreErrorCode =
  | "invalid_name"
  | "path_escape"
  | "validation_failed"
  | "read_only"
  | "not_initialized"
  | "consent_required"
  | "unsupported_version";

export class StoreError extends Error {
  constructor(
    readonly code: StoreErrorCode,
    message: string,
    readonly violations: readonly Violation[] = [],
  ) {
    super(message);
    this.name = "StoreError";
  }
}

export interface StoreOptions {
  /** The user's project folder. The store lives in `<projectDir>/.seo-suite/`. */
  readonly projectDir: string;
  readonly now?: () => Date;
}

export interface Store {
  readonly root: string;
  readonly readOnly: boolean;
  readonly warnings: readonly string[];
  meta(): Promise<ProjectMeta>;
  readText(name: string): Promise<string | null>;
  /** Write a Markdown/text file. Name is a relative path of slug segments (S10). */
  writeText(name: string, content: string): Promise<void>;
  /** Write JSON after validating that every number carries evidence (S1). */
  writeArtifact(name: string, value: unknown, opts?: ValidateOptions): Promise<void>;
  readJson<T = unknown>(name: string): Promise<T | null>;
  appendLog(entry: Omit<LogEntry, "id" | "at" | "inputs_hash" | "ttl_days"> & { ttl_days?: number }): Promise<LogEntry>;
  findLog(kind: LogKind, inputs: unknown, ttlDays?: number): Promise<LogEntry | null>;
  list(dir: string): Promise<string[]>;
}

const SEGMENT = /^[a-z0-9](?:[a-z0-9._-]{0,78}[a-z0-9])?$/;

/** Files the store manages itself. Generic writers refuse them so no caller can corrupt the project (S2). */
const RESERVED_NAMES: ReadonlySet<string> = new Set(["project.json", "research-log.jsonl", "connections.json", ".gitignore"]);
const RESERVED_SUFFIXES: readonly string[] = [".lock", ".tmp"];

/** True when a store-relative name is managed by the store itself and must not be written by callers. */
export function isReserved(name: string): boolean {
  const parts = name.split("/");
  const last = parts[parts.length - 1] ?? "";
  return parts.length === 1 && RESERVED_NAMES.has(last) || RESERVED_SUFFIXES.some((x) => last.endsWith(x));
}
const MAX_DEPTH = 5;
const GITIGNORE = "# Local data that should not be shared\ncache/\nconnections.json\n";

/** Stable JSON: object keys sorted, so equal inputs always hash equally (S4). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const hashInputs = (inputs: unknown): string => createHash("sha256").update(canonicalJson(inputs)).digest("hex");

/**
 * Validate a store-relative name: lowercase slug segments separated by "/". Rejects traversal,
 * absolute paths, dots-only segments, backslashes and anything that is not a plain slug (S10).
 */
export function checkName(name: string): string[] {
  if (name === "" || name.length > 200) throw new StoreError("invalid_name", "name must be 1-200 characters");
  if (name.startsWith("/") || name.includes("\\") || /^[A-Za-z]:/.test(name)) {
    throw new StoreError("path_escape", `"${name}" is not a relative store path`);
  }
  const parts = name.split("/");
  if (parts.length > MAX_DEPTH) throw new StoreError("invalid_name", `at most ${MAX_DEPTH} path segments`);
  for (const part of parts) {
    if (part === "." || part === ".." || part === "") throw new StoreError("path_escape", `"${name}" contains a traversal segment`);
    if (!SEGMENT.test(part)) throw new StoreError("invalid_name", `segment "${part}" must be a lowercase slug (a-z, 0-9, ".", "_", "-")`);
  }
  return parts;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Reject if any existing parent in the path is a symlink pointing outside the root (S10). */
async function assertInside(root: string, target: string): Promise<void> {
  const realRoot = await fs.realpath(root);
  let probe = target;
  while (!(await exists(probe))) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const real = await fs.realpath(probe);
  const rel = path.relative(realRoot, real);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new StoreError("path_escape", "path resolves outside the store");
  const st = await fs.lstat(target).catch(() => null);
  if (st?.isSymbolicLink() === true) throw new StoreError("path_escape", "refusing to write through a symbolic link");
}

async function writeAtomic(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, content, { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

/** Serialise appends from this process; the file lock below guards other processes. */
const appendQueues = new Map<string, Promise<unknown>>();

async function withFileLock<T>(lockPath: string, task: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const handle = await fs.open(lockPath, "wx");
      await handle.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const stale = await fs.stat(lockPath).then((s) => Date.now() - s.mtimeMs > 10_000).catch(() => false);
      if (stale) await fs.rm(lockPath, { force: true });
      else if (Date.now() > deadline) throw new StoreError("read_only", "could not lock the research log (another process is writing)");
      else await new Promise((r) => setTimeout(r, 15));
    }
  }
  try {
    return await task();
  } finally {
    await fs.rm(lockPath, { force: true });
  }
}

export interface OpenOptions extends StoreOptions {
  /** True once the user agreed to save in this project (S6). Required to create the store. */
  readonly consent?: boolean;
}

export async function openStore(opts: OpenOptions): Promise<Store> {
  const now = opts.now ?? (() => new Date());
  const root = path.join(path.resolve(opts.projectDir), STORE_DIR);
  const metaFile = path.join(root, "project.json");

  const warnings: string[] = [];
  let readOnly = false;
  let meta: ProjectMeta;

  if (await exists(metaFile)) {
    const parsed = JSON.parse(await fs.readFile(metaFile, "utf8")) as ProjectMeta;
    meta = parsed;
    if (typeof parsed.schema_version !== "number") throw new StoreError("unsupported_version", "project.json has no schema_version");
    if (parsed.schema_version > SCHEMA_VERSION) {
      readOnly = true;
      warnings.push(`This project was created by a newer SEO Suite (schema ${parsed.schema_version}); opened read-only. Update SEO Suite to change it.`);
    }
  } else {
    if (opts.consent !== true) {
      throw new StoreError("consent_required", "No SEO Suite data exists in this folder yet. Ask the user before creating .seo-suite/ here.");
    }
    meta = { schema_version: SCHEMA_VERSION, id: `p_${randomBytes(6).toString("hex")}`, created_at: now().toISOString() };
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    await writeAtomic(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
    await writeAtomic(path.join(root, ".gitignore"), GITIGNORE);
  }

  const ensureWritable = (): void => {
    if (readOnly) throw new StoreError("read_only", "this project is read-only (created by a newer version)");
  };
  const resolve = async (name: string): Promise<string> => {
    const parts = checkName(name);
    const target = path.join(root, ...parts);
    await assertInside(root, target);
    return target;
  };
  const resolveForWrite = async (name: string): Promise<string> => {
    if (isReserved(name)) throw new StoreError("invalid_name", `"${name}" is managed by SEO Suite and cannot be written directly`);
    return resolve(name);
  };
  const logFile = path.join(root, "research-log.jsonl");
  const readText = async (name: string): Promise<string | null> => {
    const file = await resolve(name);
    return fs.readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e)));
  };

  return {
    root,
    readOnly,
    warnings,
    async meta() {
      return meta;
    },
    readText,
    async readJson<T>(name: string) {
      const text = await readText(name);
      return text === null ? null : (JSON.parse(text) as T);
    },
    async writeText(name, content) {
      ensureWritable();
      await writeAtomic(await resolveForWrite(name), content);
    },
    async writeArtifact(name, value, validateOpts = {}) {
      ensureWritable();
      const { ok, violations } = validateArtifact(value, validateOpts, now);
      if (!ok) {
        const first = violations[0];
        throw new StoreError("validation_failed", `artifact rejected: ${violations.length} problem(s), first: ${first?.rule} at "${first?.path}" (${first?.message})`, violations);
      }
      await writeAtomic(await resolveForWrite(name), `${JSON.stringify(value, null, 2)}\n`);
    },
    async appendLog(entry) {
      ensureWritable();
      const full: LogEntry = {
        id: `rl_${randomBytes(6).toString("hex")}`,
        at: now().toISOString(),
        kind: entry.kind,
        inputs_hash: hashInputs(entry.inputs),
        inputs: entry.inputs,
        verdict: entry.verdict.slice(0, 500),
        artifact: entry.artifact,
        sources: entry.sources,
        ttl_days: entry.ttl_days ?? DEFAULT_TTL_DAYS[entry.kind],
      };
      const prior = appendQueues.get(logFile) ?? Promise.resolve();
      const run = prior.then(() =>
        withFileLock(`${logFile}.lock`, async () => {
          await fs.mkdir(root, { recursive: true });
          await fs.appendFile(logFile, `${JSON.stringify(full)}\n`, { mode: 0o600 });
        }),
      );
      appendQueues.set(logFile, run.catch(() => undefined));
      await run;
      return full;
    },
    async findLog(kind, inputs, ttlDays) {
      const text = await fs.readFile(logFile, "utf8").catch(() => "");
      const hash = hashInputs(inputs);
      let best: LogEntry | null = null;
      for (const line of text.split("\n")) {
        if (line.trim() === "") continue;
        let e: LogEntry;
        try {
          e = JSON.parse(line) as LogEntry;
        } catch {
          continue; // a torn or corrupt line must not hide the valid ones
        }
        if (e.kind !== kind || e.inputs_hash !== hash) continue;
        const windowDays = ttlDays ?? e.ttl_days;
        const ageMs = now().getTime() - Date.parse(e.at);
        if (Number.isNaN(ageMs) || ageMs < 0 || ageMs > windowDays * 86_400_000) continue;
        if (best === null || e.at > best.at) best = e;
      }
      return best;
    },
    async list(dir) {
      const parts = dir === "" ? [] : checkName(dir);
      const target = path.join(root, ...parts);
      await assertInside(root, target);
      const entries = await fs.readdir(target, { withFileTypes: true }).catch(() => []);
      return entries.filter((e) => !e.name.endsWith(".tmp") && !e.name.endsWith(".lock")).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort();
    },
  };
}
