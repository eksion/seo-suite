// Credential storage for provider adapters. See specs/core-secrets.md (rules K1-K8) and ADR-009.
// Order when reading: environment variable, OS keychain, encrypted file. Writing goes to the keychain, or to the file when the keychain is unavailable.
// Nothing outside provider adapters may call get(): no tool returns a secret, and no result, log or error contains one.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type SecretBackend = "env" | "keychain" | "file";

/** The part of Bun.secrets this module uses. Injected in tests. */
export interface KeychainLike {
  get(o: { service: string; name: string }): Promise<string | null>;
  set(o: { service: string; name: string; value: string }): Promise<void>;
  delete(o: { service: string; name: string }): Promise<boolean>;
}

export interface SecretsDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Folder for key and secrets.enc. Default: $XDG_CONFIG_HOME/seo-suite or ~/.config/seo-suite. */
  readonly configDir?: string;
  /** null = no keychain at all (forces the file backend). Default: Bun.secrets when it works. */
  readonly keychain?: KeychainLike | null;
  readonly service?: string;
}

export interface BackendReport {
  readonly active: Exclude<SecretBackend, "env">;
  /** Why the preferred backends were skipped, in plain words. Never contains a secret. */
  readonly skipped: readonly { readonly backend: SecretBackend; readonly reason: string }[];
  readonly limit: string;
}

export interface SecretRef {
  readonly provider: string;
  readonly name: string;
}

export interface Secrets {
  /** Provider adapters only. */
  get(ref: SecretRef): Promise<string | null>;
  has(ref: SecretRef): Promise<{ present: boolean; backend: SecretBackend | null }>;
  set(ref: SecretRef, value: string): Promise<SecretBackend>;
  remove(ref: SecretRef): Promise<void>;
  describe(): Promise<BackendReport>;
}

const SERVICE = "seo-suite";
const FILE_LIMIT = "The encrypted file protects against accidental disclosure (backups, screen sharing, a stray copy), not against another program running as the same user.";
const ID = /^[a-z][a-z0-9_]{0,40}$/;

const assertRef = (r: SecretRef): void => {
  if (!ID.test(r.provider) || !ID.test(r.name)) throw new RangeError("secret provider and name must be short lowercase identifiers");
};

export const envNameFor = (r: SecretRef): string => `SEO_SUITE_${r.provider}_${r.name}`.toUpperCase().replace(/[^A-Z0-9]/g, "_");
const slot = (r: SecretRef): string => `${r.provider}.${r.name}`;

const defaultConfigDir = (env: Readonly<Record<string, string | undefined>>): string => {
  const base = env["XDG_CONFIG_HOME"] !== undefined && env["XDG_CONFIG_HOME"] !== "" ? env["XDG_CONFIG_HOME"] : path.join(os.homedir(), ".config");
  return path.join(base, "seo-suite");
};

/** Replace every occurrence of a known secret value in a text. Used on provider errors before they leave the adapter. */
export function scrub(text: string, secret: string | null | undefined): string {
  if (secret === null || secret === undefined || secret.length < 8) return text;
  return text.split(secret).join("[redacted]");
}

// ---------------------------------------------------------------------------------------------- encrypted file

interface FileBox {
  readonly v: 1;
  readonly iv: string;
  readonly tag: string;
  readonly data: string;
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, content, { mode: 0o600 });
  await fs.rename(tmp, file);
}

async function loadKey(dir: string, create: boolean): Promise<Buffer | null> {
  const file = path.join(dir, "key");
  try {
    const raw = Buffer.from(await fs.readFile(file, "utf8"), "base64");
    if (raw.length === 32) return raw;
  } catch {
    // missing or unreadable: fall through
  }
  if (!create) return null;
  const key = crypto.randomBytes(32);
  await atomicWrite(file, key.toString("base64"));
  return key;
}

async function readBox(dir: string): Promise<Record<string, string>> {
  const key = await loadKey(dir, false);
  if (key === null) return {};
  let box: FileBox;
  try {
    box = JSON.parse(await fs.readFile(path.join(dir, "secrets.enc"), "utf8")) as FileBox;
  } catch {
    return {};
  }
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"));
    d.setAuthTag(Buffer.from(box.tag, "base64"));
    const plain = Buffer.concat([d.update(Buffer.from(box.data, "base64")), d.final()]).toString("utf8");
    const parsed = JSON.parse(plain) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, string>) : {};
  } catch {
    // Wrong key or damaged file: treat as empty rather than guessing. The user can run `ss connect` again.
    return {};
  }
}

async function writeBox(dir: string, values: Readonly<Record<string, string>>): Promise<void> {
  const key = (await loadKey(dir, true)) as Buffer;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(JSON.stringify(values), "utf8"), c.final()]);
  const box: FileBox = { v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
  await atomicWrite(path.join(dir, "secrets.enc"), JSON.stringify(box));
}

// ---------------------------------------------------------------------------------------------- keychain

const bunKeychain = (): KeychainLike | null => {
  const s = (globalThis as { Bun?: { secrets?: KeychainLike } }).Bun?.secrets;
  return s ?? null;
};

async function keychainWorks(k: KeychainLike | null, service: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (k === null) return { ok: false, reason: "no OS keychain is available in this runtime" };
  try {
    await k.get({ service, name: "probe" });
    return { ok: true };
  } catch (e) {
    const code = (e as { code?: string }).code ?? "";
    return { ok: false, reason: code === "ERR_SECRETS_PLATFORM_ERROR" ? "the OS keychain service is not available on this machine" : "the OS keychain could not be used" };
  }
}

// ---------------------------------------------------------------------------------------------- public

export function createSecrets(deps: SecretsDeps = {}): Secrets {
  const env = deps.env ?? process.env;
  const dir = deps.configDir ?? defaultConfigDir(env);
  const service = deps.service ?? SERVICE;
  const keychain = deps.keychain === undefined ? bunKeychain() : deps.keychain;
  let chain: Promise<{ ok: true } | { ok: false; reason: string }> | null = null;
  const keychainState = (): Promise<{ ok: true } | { ok: false; reason: string }> => (chain ??= keychainWorks(keychain, service));

  const fromEnv = (r: SecretRef): string | null => {
    const v = env[envNameFor(r)];
    return v !== undefined && v !== "" ? v : null;
  };

  const get = async (r: SecretRef): Promise<string | null> => {
    assertRef(r);
    const e = fromEnv(r);
    if (e !== null) return e;
    if (keychain !== null && (await keychainState()).ok) {
      const v = await keychain.get({ service, name: slot(r) }).catch(() => null);
      if (v !== null && v !== "") return v;
    }
    const f = (await readBox(dir))[slot(r)];
    return f !== undefined && f !== "" ? f : null;
  };

  return {
    get,
    async has(r) {
      assertRef(r);
      if (fromEnv(r) !== null) return { present: true, backend: "env" };
      if (keychain !== null && (await keychainState()).ok) {
        const v = await keychain.get({ service, name: slot(r) }).catch(() => null);
        if (v !== null && v !== "") return { present: true, backend: "keychain" };
      }
      return (await readBox(dir))[slot(r)] !== undefined ? { present: true, backend: "file" } : { present: false, backend: null };
    },
    async set(r, value) {
      assertRef(r);
      if (value.trim() === "" || /[\r\n]/.test(value)) throw new RangeError("a secret must be a single non-empty line");
      if (keychain !== null && (await keychainState()).ok) {
        await keychain.set({ service, name: slot(r), value });
        return "keychain";
      }
      const box = await readBox(dir);
      await writeBox(dir, { ...box, [slot(r)]: value });
      return "file";
    },
    async remove(r) {
      assertRef(r);
      if (keychain !== null && (await keychainState()).ok) await keychain.delete({ service, name: slot(r) }).catch(() => false);
      const box = await readBox(dir);
      if (slot(r) in box) {
        const { [slot(r)]: _gone, ...rest } = box;
        await writeBox(dir, rest);
      }
    },
    async describe() {
      const k = await keychainState();
      const skipped: { backend: SecretBackend; reason: string }[] = [];
      if (!k.ok) skipped.push({ backend: "keychain", reason: k.reason });
      return { active: k.ok ? "keychain" : "file", skipped, limit: k.ok ? "The OS keychain asks the OS to guard the value." : FILE_LIMIT };
    },
  };
}
