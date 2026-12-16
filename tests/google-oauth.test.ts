import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSecrets, type Secrets } from "../src/core/secrets.ts";
import { startOAuthWizard } from "../src/connect/oauth-wizard.ts";
import type { WizardHandle } from "../src/connect/wizard.ts";
import { accessToken, clearAccessCache, clientOf, consentUrl, disconnect, exchangeCode, GSC_SCOPE, pkcePair, saveClient, storeRefreshToken } from "../src/providers/google-oauth.ts";
import type { ApiClient, ApiRequest } from "../src/providers/http.ts";
import type { ProviderInfo } from "../src/providers/types.ts";

const CLIENT_ID = "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com";
const CLIENT_SECRET = "GOCSPX-TESTONLYsecret_0123456789";
const REFRESH = "1//TESTONLYrefresh-token-0123456789abcdef";
const ACCESS = "ya29.TESTONLYaccess-token-0123456789abcdef";
const PROVIDER: ProviderInfo = { id: "gsc", name: "Google Search Console", kind: "official", needs: "oauth", cost: "free", gives: "Clicks and impressions.", limits: "Free.", secrets: ["client_id", "client_secret", "refresh_token"], setup: ["Step one."], setupUrl: null };

const dirs: string[] = [];
const open: WizardHandle[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.stop();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  clearAccessCache();
});
const mkSecrets = (): Secrets => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ss-oauth-"));
  dirs.push(d);
  return createSecrets({ configDir: d, keychain: null, env: {} });
};
type Reply = { status: number; json: unknown };
const fakeApi = (reply: (r: ApiRequest) => Reply): { api: ApiClient; calls: ApiRequest[] } => {
  const calls: ApiRequest[] = [];
  return { calls, api: async (r) => (calls.push(r), { ...reply(r), failure: null }) };
};
const tokenOk: Reply = { status: 200, json: { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3599, scope: GSC_SCOPE, token_type: "Bearer" } };

describe("PKCE and the consent URL", () => {
  test("verifier is 43-128 chars of the allowed alphabet and the challenge is its S256 hash", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(verifier).toMatch(/^[A-Za-z0-9._~-]+$/);
    expect(challenge).toBe(crypto.createHash("sha256").update(verifier).digest("base64url"));
    expect(pkcePair().verifier).not.toBe(verifier);
  });

  test("the consent URL asks only for read-only Search Console, offline access, S256, and carries state", () => {
    const u = new URL(consentUrl({ clientId: CLIENT_ID, redirectUri: "http://127.0.0.1:5555/callback", challenge: "abc", state: "st" }));
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(u.searchParams.get("scope")).toBe(GSC_SCOPE);
    expect(u.searchParams.get("scope")).not.toContain("webmasters ");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("state")).toBe("st");
    expect(u.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:5555/callback");
  });
});

describe("token exchange and refresh", () => {
  const client = { id: CLIENT_ID, secret: CLIENT_SECRET, source: "own" as const };

  test("exchangeCode sends the verifier and code as a form, never as JSON or in the URL", async () => {
    const { api, calls } = fakeApi(() => tokenOk);
    const r = await exchangeCode(api, client, "CODE", "VERIFIER", "http://127.0.0.1:1/callback");
    expect(r.ok).toBe(true);
    expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/token");
    expect(calls[0]?.form).toMatchObject({ code: "CODE", code_verifier: "VERIFIER", grant_type: "authorization_code", client_id: CLIENT_ID });
    expect(calls[0]?.url).not.toContain("CODE");
  });

  test("a grant without the Search Console scope is refused (the user unticked it)", async () => {
    const { api } = fakeApi(() => ({ status: 200, json: { ...(tokenOk.json as object), scope: "openid" } }));
    const r = await exchangeCode(api, client, "C", "V", "http://127.0.0.1:1/callback");
    expect(!r.ok && r.failure).toBe("scope_missing");
  });

  test("Google's error codes become plain failures: invalid_grant -> reconnect, invalid_client -> client_invalid", async () => {
    expect(await exchangeCode(fakeApi(() => ({ status: 400, json: { error: "invalid_grant" } })).api, client, "C", "V", "x")).toMatchObject({ ok: false, failure: "reconnect_required" });
    expect(await exchangeCode(fakeApi(() => ({ status: 401, json: { error: "invalid_client" } })).api, client, "C", "V", "x")).toMatchObject({ ok: false, failure: "client_invalid" });
    expect(await exchangeCode(fakeApi(() => ({ status: 503, json: null })).api, client, "C", "V", "x")).toMatchObject({ ok: false, failure: "unavailable" });
  });

  test("accessToken refreshes once, then serves from memory until a minute before expiry", async () => {
    const secrets = mkSecrets();
    await saveClient(secrets, CLIENT_ID, null);
    await storeRefreshToken(secrets, REFRESH);
    const { api, calls } = fakeApi(() => ({ status: 200, json: { access_token: ACCESS, expires_in: 3600 } }));
    let t = 1_000_000;
    expect(await accessToken(api, secrets, () => t)).toEqual({ ok: true, value: ACCESS });
    expect(await accessToken(api, secrets, () => t + 1000)).toEqual({ ok: true, value: ACCESS });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.form).toMatchObject({ grant_type: "refresh_token", refresh_token: REFRESH });
    expect(calls[0]?.form?.["client_secret"]).toBeUndefined(); // no secret stored: none sent
    t += 3600 * 1000;
    await accessToken(api, secrets, () => t);
    expect(calls).toHaveLength(2);
  });

  test("a revoked refresh token (invalid_grant) is deleted, and the hint never contains it", async () => {
    const secrets = mkSecrets();
    await saveClient(secrets, CLIENT_ID, CLIENT_SECRET);
    await storeRefreshToken(secrets, REFRESH);
    const r = await accessToken(fakeApi(() => ({ status: 400, json: { error: "invalid_grant", error_description: `bad ${REFRESH}` } })).api, secrets);
    expect(!r.ok && r.failure).toBe("reconnect_required");
    expect(JSON.stringify(r)).not.toContain(REFRESH);
    expect(await secrets.get({ provider: "gsc", name: "refresh_token" })).toBeNull();
  });

  test("saving a new client drops the old refresh token (a token belongs to one client)", async () => {
    const secrets = mkSecrets();
    await saveClient(secrets, CLIENT_ID, null);
    await storeRefreshToken(secrets, REFRESH);
    await saveClient(secrets, "999999999999-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz.apps.googleusercontent.com", null);
    expect(await secrets.get({ provider: "gsc", name: "refresh_token" })).toBeNull();
  });

  test("no client at all: accessToken says so without calling Google", async () => {
    const { api, calls } = fakeApi(() => tokenOk);
    const r = await accessToken(api, mkSecrets());
    expect(!r.ok && r.failure).toBe("client_invalid");
    expect(calls).toHaveLength(0);
    expect(await clientOf(mkSecrets())).toBeNull();
  });

  test("disconnect revokes at Google and deletes the token; the client is kept unless asked", async () => {
    const secrets = mkSecrets();
    await saveClient(secrets, CLIENT_ID, CLIENT_SECRET);
    await storeRefreshToken(secrets, REFRESH);
    const { api, calls } = fakeApi(() => ({ status: 200, json: {} }));
    expect(await disconnect(api, secrets, false)).toEqual({ revokedAtGoogle: true });
    expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/revoke");
    expect(calls[0]?.form).toEqual({ token: REFRESH });
    expect(await secrets.get({ provider: "gsc", name: "refresh_token" })).toBeNull();
    expect((await clientOf(secrets))?.id).toBe(CLIENT_ID);
    await disconnect(api, secrets, true);
    expect(await clientOf(secrets)).toBeNull();
  });
});

describe("startOAuthWizard(): the local sign-in page", () => {
  const begin = async (secrets: Secrets, reply: (r: ApiRequest) => Reply = () => tokenOk, verifyOk = true) => {
    const { api, calls } = fakeApi(reply);
    const h = await startOAuthWizard({ provider: PROVIDER, secrets, api, openBrowser: null, verify: async () => (verifyOk ? { ok: true, note: "2 properties found." } : { ok: false, hint: "No Search Console property is visible to this account." }) });
    open.push(h);
    const u = new URL(h.url);
    return { h, calls, base: `http://${u.host}`, token: u.searchParams.get("t") as string };
  };
  const csrfOf = (html: string): string => /JSON\.stringify\(\{csrf:"([^"]+)"/.exec(html)?.[1] ?? "";
  const postClient = (base: string, body: unknown, origin = base) => fetch(`${base}/client`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });

  /** Pretend to be Google: follow the consent URL's redirect_uri back with a code and the same state. */
  const googleRedirect = (consent: string, extra: Record<string, string> = { code: "AUTHCODE" }) => {
    const u = new URL(consent);
    const cb = new URL(u.searchParams.get("redirect_uri") as string);
    cb.searchParams.set("state", u.searchParams.get("state") as string);
    for (const [k, v] of Object.entries(extra)) cb.searchParams.set(k, v);
    return fetch(cb, { redirect: "manual" });
  };

  test("without a stored client the page asks for the user's own client; with a valid one it goes to Google and completes", async () => {
    const secrets = mkSecrets();
    const { h, base, token, calls } = await begin(secrets);
    const html = await (await fetch(`${base}/?t=${token}`)).text();
    expect(html).toContain("Client ID");
    const r = (await (await postClient(base, { csrf: csrfOf(html), id: CLIENT_ID, secret: CLIENT_SECRET })).json()) as { ok: boolean; next: string };
    expect(r.ok).toBe(true);
    expect(r.next).toStartWith("https://accounts.google.com/o/oauth2/v2/auth?");
    expect(JSON.stringify(r)).not.toContain(CLIENT_SECRET);
    const done = await googleRedirect(r.next);
    expect(await done.text()).toContain("connected");
    expect((await h.done).kind).toBe("saved");
    expect(calls[0]?.form?.["code_verifier"]).toBeDefined();
    expect(await secrets.get({ provider: "gsc", name: "refresh_token" })).toBe(REFRESH);
    expect((await clientOf(secrets))?.source).toBe("own");
  });

  test("a stored client skips straight to the 'Sign in with Google' step", async () => {
    const secrets = mkSecrets();
    await saveClient(secrets, CLIENT_ID, null);
    const { base, token } = await begin(secrets);
    const html = await (await fetch(`${base}/?t=${token}`)).text();
    expect(html).toContain("Sign in with Google");
    const go = await fetch(`${base}/signin?t=${token}`, { redirect: "manual" });
    expect(go.status).toBe(302);
    expect(go.headers.get("location")).toStartWith("https://accounts.google.com/");
  });

  test("a wrong or reused state is refused and nothing is exchanged", async () => {
    const secrets = mkSecrets();
    await saveClient(secrets, CLIENT_ID, null);
    const { base, token, calls } = await begin(secrets);
    const consent = (await fetch(`${base}/signin?t=${token}`, { redirect: "manual" })).headers.get("location") as string;
    const cb = new URL(new URL(consent).searchParams.get("redirect_uri") as string);
    cb.searchParams.set("state", "forged");
    cb.searchParams.set("code", "X");
    expect((await fetch(cb)).status).toBe(400);
    expect(calls).toHaveLength(0);
    await googleRedirect(consent);
    expect((await googleRedirect(consent)).status).toBe(400); // used once
  });

  test("the user pressing Cancel at Google stores nothing", async () => {
    const secrets = mkSecrets();
    await saveClient(secrets, CLIENT_ID, null);
    const { base, token, calls } = await begin(secrets);
    const consent = (await fetch(`${base}/signin?t=${token}`, { redirect: "manual" })).headers.get("location") as string;
    const res = await googleRedirect(consent, { error: "access_denied" });
    expect(await res.text()).toContain("chose not to allow");
    expect(calls).toHaveLength(0);
    expect(await secrets.get({ provider: "gsc", name: "refresh_token" })).toBeNull();
  });

  test("a Personal-mode mismatch explains which account to use", async () => {
    const secrets = mkSecrets();
    await saveClient(secrets, CLIENT_ID, null);
    const { base, token } = await begin(secrets);
    const consent = (await fetch(`${base}/signin?t=${token}`, { redirect: "manual" })).headers.get("location") as string;
    expect(await (await googleRedirect(consent, { error: "client_user_mismatch" })).text()).toContain("same Google account that made the client");
  });

  test("if Search Console cannot be read after sign-in, the token is NOT stored", async () => {
    const secrets = mkSecrets();
    await saveClient(secrets, CLIENT_ID, null);
    const { base, token } = await begin(secrets, () => tokenOk, false);
    const consent = (await fetch(`${base}/signin?t=${token}`, { redirect: "manual" })).headers.get("location") as string;
    expect(await (await googleRedirect(consent)).text()).toContain("No Search Console property");
    expect(await secrets.get({ provider: "gsc", name: "refresh_token" })).toBeNull();
  });

  test("a malformed Client ID or secret is refused with a hint; a cross-site POST or wrong CSRF is refused", async () => {
    const secrets = mkSecrets();
    const { base, token } = await begin(secrets);
    const csrf = csrfOf(await (await fetch(`${base}/?t=${token}`)).text());
    expect(((await (await postClient(base, { csrf, id: "not-a-client", secret: "" })).json()) as { message: string }).message).toContain(".apps.googleusercontent.com");
    expect(((await (await postClient(base, { csrf, id: CLIENT_ID, secret: "has spaces in it" })).json()) as { ok: boolean }).ok).toBe(false);
    expect((await postClient(base, { csrf, id: CLIENT_ID, secret: "" }, "https://evil.example")).status).toBe(403);
    expect((await postClient(base, { csrf: "nope", id: CLIENT_ID, secret: "" })).status).toBe(403);
    expect(await clientOf(secrets)).toBeNull();
  });

  test("the page and the callback never show a token or the client secret", async () => {
    const secrets = mkSecrets();
    const { base, token } = await begin(secrets);
    const html = await (await fetch(`${base}/?t=${token}`)).text();
    const r = (await (await postClient(base, { csrf: csrfOf(html), id: CLIENT_ID, secret: CLIENT_SECRET })).json()) as { next: string };
    const final = await (await googleRedirect(r.next)).text();
    for (const s of [REFRESH, ACCESS, CLIENT_SECRET]) {
      expect(final).not.toContain(s);
      expect(html).not.toContain(s);
      expect(r.next).not.toContain(s);
    }
  });

  test("no token in the URL means 404 for the start page and the sign-in path", async () => {
    const { base } = await begin(mkSecrets());
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/signin`)).status).toBe(404);
  });
});
