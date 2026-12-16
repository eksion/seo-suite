import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSecrets, type Secrets } from "../src/core/secrets.ts";
import { PAGESPEED } from "../src/providers/catalog.ts";
import { renderPage, startWizard, type Verifier, type WizardHandle } from "../src/connect/wizard.ts";

const KEY = "AIzaSyTESTONLYnotarealkey_0123456789abc";
const open: WizardHandle[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.stop();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const mkSecrets = (): Secrets => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ss-wiz-"));
  dirs.push(d);
  return createSecrets({ configDir: d, keychain: null, env: {} });
};

async function begin(over: { verify?: Verifier; maxFailures?: number; timeoutMs?: number; secrets?: Secrets } = {}) {
  const secrets = over.secrets ?? mkSecrets();
  const verifyCalls: string[] = [];
  const verify: Verifier = over.verify ?? (async (k) => (verifyCalls.push(k), { ok: true, note: "Tested with one real call." }));
  const h = await startWizard({ provider: PAGESPEED, secrets, verify, openBrowser: null, ...(over.maxFailures !== undefined ? { maxFailures: over.maxFailures } : {}), ...(over.timeoutMs !== undefined ? { timeoutMs: over.timeoutMs } : {}) });
  open.push(h);
  const u = new URL(h.url);
  const base = `http://${u.host}`;
  const token = u.searchParams.get("t") as string;
  const page = async (): Promise<{ html: string; csrf: string }> => {
    const html = await (await fetch(`${base}/?t=${token}`)).text();
    return { html, csrf: /"csrf":"|csrf:"([^"]+)"/.exec(html)?.[1] ?? /csrf:\"?([A-Za-z0-9_-]+)/.exec(html)?.[1] ?? "" };
  };
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/save`, { method: "POST", headers: { "content-type": "application/json", origin: base, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { h, base, token, secrets, verifyCalls, page, post };
}

const csrfOf = (html: string): string => /JSON\.stringify\(\{csrf:"([^"]+)"/.exec(html)?.[1] ?? "";

describe("startWizard(): who may reach it", () => {
  test("binds to loopback only and the URL carries a one-time token", async () => {
    const { h } = await begin();
    expect(h.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?t=[A-Za-z0-9_-]{20,}$/);
  });

  test("the page needs the token: no token or a wrong token gives 404", async () => {
    const { base, token } = await begin();
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/?t=wrong`)).status).toBe(404);
    expect((await fetch(`${base}/?t=${token}`)).status).toBe(200);
  });

  test("a request with another Host header (DNS rebinding) is refused", async () => {
    const { base, token } = await begin();
    const r = await fetch(`${base}/?t=${token}`, { headers: { host: "evil.example" } });
    expect(r.status).toBe(404);
  });

  test("unknown paths and methods are 404", async () => {
    const { base } = await begin();
    expect((await fetch(`${base}/admin`)).status).toBe(404);
    expect((await fetch(`${base}/save`)).status).toBe(404);
  });
});

describe("startWizard(): saving a key", () => {
  test("the page shows the provider's setup steps, and the key goes only into the store", async () => {
    const { page, post, secrets, verifyCalls } = await begin();
    const { html } = await page();
    expect(html).toContain("PageSpeed");
    expect(html).toContain("API key");
    const csrf = csrfOf(html);
    expect(csrf.length).toBeGreaterThan(20);
    const r = await post({ csrf, key: KEY });
    const body = (await r.json()) as { ok: boolean; message: string };
    expect(body.ok).toBe(true);
    expect(JSON.stringify(body)).not.toContain(KEY);
    expect(verifyCalls).toEqual([KEY]);
    expect(await secrets.get({ provider: "pagespeed", name: "api_key" })).toBe(KEY);
  });

  test("the saved outcome never contains the key", async () => {
    const { page, post, h } = await begin();
    await post({ csrf: csrfOf((await page()).html), key: KEY });
    const out = await h.done;
    expect(out.kind).toBe("saved");
    expect(JSON.stringify(out)).not.toContain(KEY);
  });

  test("a wrong CSRF token is refused and nothing is tested or stored", async () => {
    const { post, secrets, verifyCalls } = await begin();
    const r = await post({ csrf: "nope", key: KEY });
    expect(r.status).toBe(403);
    expect(verifyCalls).toEqual([]);
    expect(await secrets.get({ provider: "pagespeed", name: "api_key" })).toBeNull();
  });

  test("a cross-site POST (wrong Origin) or a POST with no Origin is refused", async () => {
    const { page, post, verifyCalls } = await begin();
    const csrf = csrfOf((await page()).html);
    expect((await post({ csrf, key: KEY }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ csrf, key: KEY }, { origin: "null" })).status).toBe(403);
    expect(verifyCalls).toEqual([]);
  });

  test("a non-JSON content type, bad JSON, and an oversized body are refused", async () => {
    const { page, post } = await begin();
    const csrf = csrfOf((await page()).html);
    expect((await post(JSON.stringify({ csrf, key: KEY }), { "content-type": "text/plain" })).status).toBe(415);
    expect((await post("{not json")).status).toBe(400);
    expect((await post({ csrf, key: "x".repeat(10_000) })).status).toBe(413);
  });

  test("text that cannot be a key (empty, spaces, line breaks) is rejected before any network call", async () => {
    const { page, post, verifyCalls } = await begin();
    const csrf = csrfOf((await page()).html);
    for (const key of ["", "   ", "abc def", "abc\ndef"]) {
      const body = (await (await post({ csrf, key })).json()) as { ok: boolean };
      expect(body.ok).toBe(false);
    }
    expect(verifyCalls).toEqual([]);
  });

  test("a key the provider rejects is not stored, and the failure hint is shown", async () => {
    const { page, post, secrets } = await begin({ verify: async () => ({ ok: false, hint: "Google did not accept the key." }) });
    const body = (await (await post({ csrf: csrfOf((await page()).html), key: KEY })).json()) as { ok: boolean; message: string };
    expect(body).toEqual({ ok: false, message: "Google did not accept the key." });
    expect(await secrets.get({ provider: "pagespeed", name: "api_key" })).toBeNull();
  });

  test("a verifier that throws becomes a fixed message, never the thrown text", async () => {
    const { page, post } = await begin({ verify: async () => Promise.reject(new Error(`boom with ${KEY}`)) });
    const text = await (await post({ csrf: csrfOf((await page()).html), key: KEY })).text();
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("boom");
  });

  test("after too many failures the wizard closes itself", async () => {
    const { page, post, h } = await begin({ maxFailures: 2, verify: async () => ({ ok: false, hint: "no" }) });
    const csrf = csrfOf((await page()).html);
    await post({ csrf, key: KEY });
    const last = await post({ csrf, key: KEY });
    expect(last.status).toBe(429);
    expect((await h.done).kind).toBe("too_many_failures");
  });

  test("it times out by itself", async () => {
    const { h } = await begin({ timeoutMs: 60 });
    expect((await h.done).kind).toBe("timeout");
  });

  test("stop() ends it", async () => {
    const { h } = await begin();
    h.stop();
    expect((await h.done).kind).toBe("stopped");
  });
});

describe("renderPage()", () => {
  test("escapes provider text, uses no external resource, and sets a nonce-based CSP-ready script", () => {
    const evil = { ...PAGESPEED, name: "<script>alert(1)</script>", setup: ["<img src=x onerror=alert(1)>"] };
    const html = renderPage(evil, "csrf-token", "NONCE123");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain('<script nonce="NONCE123">');
    expect(html).not.toMatch(/(?:src|href)="https?:\/\/(?!console\.cloud\.google\.com)/);
  });

  test("the response carries a strict content security policy and no-store", async () => {
    const { base, token } = await begin();
    const r = await fetch(`${base}/?t=${token}`);
    const csp = r.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
  });
});
