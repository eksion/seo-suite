import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSecrets, envNameFor, scrub, type KeychainLike } from "../src/core/secrets.ts";

const REF = { provider: "pagespeed", name: "api_key" };
const VALUE = "AIzaSyTESTONLYnotarealkey_0123456789abc";
let dir = "";
beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), "ss-secrets-"))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const memoryKeychain = (): KeychainLike & { store: Map<string, string> } => {
  const store = new Map<string, string>();
  const k = (o: { service: string; name: string }) => `${o.service}/${o.name}`;
  return {
    store,
    get: async (o) => store.get(k(o)) ?? null,
    set: async (o) => void store.set(k(o), o.value),
    delete: async (o) => store.delete(k(o)),
  };
};
const brokenKeychain = (): KeychainLike => {
  const fail = async (): Promise<never> => Promise.reject(Object.assign(new Error("libsecret not available"), { code: "ERR_SECRETS_PLATFORM_ERROR" }));
  return { get: fail, set: fail, delete: fail };
};

describe("storage chain", () => {
  test("a stored secret goes to the keychain when it works and reads back", async () => {
    const kc = memoryKeychain();
    const s = createSecrets({ configDir: dir, keychain: kc, env: {} });
    expect(await s.set(REF, VALUE)).toBe("keychain");
    expect(await s.get(REF)).toBe(VALUE);
    expect(fs.existsSync(path.join(dir, "secrets.enc"))).toBe(false);
  });

  test("a broken keychain (headless Linux) falls back to the encrypted file, and says why", async () => {
    const s = createSecrets({ configDir: dir, keychain: brokenKeychain(), env: {} });
    expect(await s.set(REF, VALUE)).toBe("file");
    expect(await s.get(REF)).toBe(VALUE);
    const report = await s.describe();
    expect(report.active).toBe("file");
    expect(report.skipped[0]).toEqual({ backend: "keychain", reason: "the OS keychain service is not available on this machine" });
    expect(report.limit).toContain("not against another program running as the same user");
  });

  test("no keychain at all uses the file", async () => {
    const s = createSecrets({ configDir: dir, keychain: null, env: {} });
    expect(await s.set(REF, VALUE)).toBe("file");
    expect((await s.describe()).skipped[0]?.reason).toContain("no OS keychain");
  });

  test("an environment variable wins over everything and is reported as env", async () => {
    const kc = memoryKeychain();
    const env = { [envNameFor(REF)]: "from-env-0123456789" };
    const s = createSecrets({ configDir: dir, keychain: kc, env });
    await s.set(REF, VALUE);
    expect(await s.get(REF)).toBe("from-env-0123456789");
    expect((await s.has(REF)).backend).toBe("env");
  });

  test("envNameFor builds a predictable variable name", () => {
    expect(envNameFor(REF)).toBe("SEO_SUITE_PAGESPEED_API_KEY");
  });

  test("a missing secret is null and has() says so", async () => {
    const s = createSecrets({ configDir: dir, keychain: null, env: {} });
    expect(await s.get(REF)).toBeNull();
    expect(await s.has(REF)).toEqual({ present: false, backend: null });
  });

  test("remove() deletes from the keychain and from the file", async () => {
    const kc = memoryKeychain();
    const a = createSecrets({ configDir: dir, keychain: kc, env: {} });
    await a.set(REF, VALUE);
    await a.remove(REF);
    expect(await a.get(REF)).toBeNull();
    const b = createSecrets({ configDir: dir, keychain: null, env: {} });
    await b.set(REF, VALUE);
    await b.remove(REF);
    expect(await b.get(REF)).toBeNull();
  });

  test("two providers do not see each other's secrets", async () => {
    const s = createSecrets({ configDir: dir, keychain: null, env: {} });
    await s.set(REF, VALUE);
    expect(await s.get({ provider: "bing", name: "api_key" })).toBeNull();
  });
});

describe("encrypted file", () => {
  test("the file on disk never contains the secret in clear, and key and file are mode 0600", async () => {
    const s = createSecrets({ configDir: dir, keychain: null, env: {} });
    await s.set(REF, VALUE);
    const enc = fs.readFileSync(path.join(dir, "secrets.enc"), "utf8");
    expect(enc).not.toContain(VALUE);
    expect(enc).not.toContain("AIza");
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(dir, "secrets.enc")).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(dir, "key")).mode & 0o777).toBe(0o600);
    }
  });

  test("setting a second secret keeps the first", async () => {
    const s = createSecrets({ configDir: dir, keychain: null, env: {} });
    await s.set(REF, VALUE);
    await s.set({ provider: "bing", name: "api_key" }, "bing-key-0123456789");
    expect(await s.get(REF)).toBe(VALUE);
    expect(await s.get({ provider: "bing", name: "api_key" })).toBe("bing-key-0123456789");
  });

  test("a different key file makes the old secrets unreadable (null), never garbage", async () => {
    const s = createSecrets({ configDir: dir, keychain: null, env: {} });
    await s.set(REF, VALUE);
    fs.writeFileSync(path.join(dir, "key"), Buffer.alloc(32, 7).toString("base64"));
    expect(await s.get(REF)).toBeNull();
  });

  test("a damaged file is treated as empty and can be rewritten", async () => {
    const s = createSecrets({ configDir: dir, keychain: null, env: {} });
    await s.set(REF, VALUE);
    fs.writeFileSync(path.join(dir, "secrets.enc"), "{not json");
    expect(await s.get(REF)).toBeNull();
    await s.set(REF, "second-value-0123456789");
    expect(await s.get(REF)).toBe("second-value-0123456789");
  });

  test("a tampered ciphertext fails authentication and reads as null", async () => {
    const s = createSecrets({ configDir: dir, keychain: null, env: {} });
    await s.set(REF, VALUE);
    const box = JSON.parse(fs.readFileSync(path.join(dir, "secrets.enc"), "utf8")) as { data: string };
    const raw = Buffer.from(box.data, "base64");
    raw[0] = (raw[0] ?? 0) ^ 0xff;
    fs.writeFileSync(path.join(dir, "secrets.enc"), JSON.stringify({ ...box, data: raw.toString("base64") }));
    expect(await s.get(REF)).toBeNull();
  });

  test("no temporary files are left behind", async () => {
    const s = createSecrets({ configDir: dir, keychain: null, env: {} });
    await s.set(REF, VALUE);
    expect(fs.readdirSync(dir).sort()).toEqual(["key", "secrets.enc"]);
  });
});

describe("input rules", () => {
  const s = () => createSecrets({ configDir: dir, keychain: null, env: {} });
  test("rejects an empty value and a value with a line break", async () => {
    await expect(s().set(REF, "  ")).rejects.toThrow(RangeError);
    await expect(s().set(REF, "abc\ndef")).rejects.toThrow(RangeError);
  });
  test("rejects odd provider or secret names", async () => {
    await expect(s().get({ provider: "../etc", name: "x" })).rejects.toThrow(RangeError);
    await expect(s().set({ provider: "a", name: "B C" }, "value-12345678")).rejects.toThrow(RangeError);
  });
});

describe("scrub()", () => {
  test("removes every occurrence of a known secret from a text", () => {
    expect(scrub(`error calling https://x?key=${VALUE} again ${VALUE}`, VALUE)).toBe("error calling https://x?key=[redacted] again [redacted]");
  });
  test("leaves text alone when the secret is unknown or too short to be a key", () => {
    expect(scrub("hello", null)).toBe("hello");
    expect(scrub("a b c", "a")).toBe("a b c");
  });
});
