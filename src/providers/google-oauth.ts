// Google OAuth 2.0 for installed apps: loopback redirect + PKCE (S256) + state. Read-only Search Console scope only (rule K8).
// BYOK first: the user's own OAuth client (best made in Google's "Personal mode"), stored on this computer. An optional shared client
// owned by the project can be configured in code later; it is null until one exists.
// Tokens: the refresh token is stored (keychain or encrypted file). Access tokens live in memory only and are never returned by a tool.

import crypto from "node:crypto";
import type { Secrets } from "../core/secrets.ts";
import { scrub } from "../core/secrets.ts";
import type { ApiClient } from "./http.ts";

export const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

export const GSC = "gsc";
const REF = {
  clientId: { provider: GSC, name: "client_id" },
  clientSecret: { provider: GSC, name: "client_secret" },
  refresh: { provider: GSC, name: "refresh_token" },
} as const;

/** A project-owned client for people who do not want to make their own. Null until the maintainer creates one. */
export const SHARED_CLIENT: { readonly id: string; readonly secret: string | null } | null = null;

export const CLIENT_ID_SHAPE = /^[0-9]{6,30}-[a-z0-9]{10,64}\.apps\.googleusercontent\.com$/;

export interface Client {
  readonly id: string;
  readonly secret: string | null;
  readonly source: "own" | "shared";
}

export async function clientOf(secrets: Secrets): Promise<Client | null> {
  const id = await secrets.get(REF.clientId);
  if (id !== null) return { id, secret: await secrets.get(REF.clientSecret), source: "own" };
  return SHARED_CLIENT === null ? null : { ...SHARED_CLIENT, source: "shared" };
}

export async function saveClient(secrets: Secrets, id: string, secret: string | null): Promise<void> {
  await secrets.set(REF.clientId, id);
  if (secret !== null && secret !== "") await secrets.set(REF.clientSecret, secret);
  else await secrets.remove(REF.clientSecret);
  // A new client invalidates any token made for the old one.
  await secrets.remove(REF.refresh);
  accessCache.clear();
}

export const hasRefreshToken = async (secrets: Secrets): Promise<boolean> => (await secrets.has(REF.refresh)).present;

// ---------------------------------------------------------------------------------------------- PKCE and the consent URL

const b64url = (b: Buffer): string => b.toString("base64url");
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(crypto.randomBytes(48)); // 64 characters, inside the 43-128 range
  return { verifier, challenge: b64url(crypto.createHash("sha256").update(verifier).digest()) };
}

export function consentUrl(o: { clientId: string; redirectUri: string; challenge: string; state: string }): string {
  const q = new URLSearchParams({
    client_id: o.clientId,
    redirect_uri: o.redirectUri,
    response_type: "code",
    scope: GSC_SCOPE,
    code_challenge: o.challenge,
    code_challenge_method: "S256",
    state: o.state,
    access_type: "offline",
    prompt: "consent",
  });
  return `${AUTH_ENDPOINT}?${q.toString()}`;
}

// ---------------------------------------------------------------------------------------------- token calls

export type TokenFailure = "reconnect_required" | "client_invalid" | "scope_missing" | "unavailable";
export type TokenOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: TokenFailure; readonly hint: string };

const HINTS: Readonly<Record<TokenFailure, string>> = {
  reconnect_required: "Google no longer accepts the Search Console sign-in (it was revoked, expired, or the password changed). Ask the agent to connect Search Console again.",
  client_invalid: "Google did not accept the OAuth client (wrong Client ID or secret, or the client was deleted). Check it in the Google Cloud console, then connect again.",
  scope_missing: "Search Console access was not granted. When signing in, the box for Search Console must stay ticked. Connect again and allow it.",
  unavailable: "Google's sign-in service could not be reached. Try again in a minute.",
};
const fail = <T>(failure: TokenFailure, extra?: string): TokenOutcome<T> => ({ ok: false, failure, hint: extra === undefined ? HINTS[failure] : `${HINTS[failure]} ${extra}` });

function classifyTokenError(status: number, json: unknown): TokenFailure {
  if (status === 0 || status >= 500) return "unavailable";
  const err = (json as { error?: unknown } | null)?.error;
  if (err === "invalid_grant") return "reconnect_required";
  if (err === "invalid_client" || err === "unauthorized_client" || err === "deleted_client") return "client_invalid";
  return status === 401 ? "client_invalid" : "unavailable";
}

const grantedScopes = (json: unknown): readonly string[] => {
  const s = (json as { scope?: unknown } | null)?.scope;
  return typeof s === "string" ? s.split(/\s+/).filter(Boolean) : [];
};

export async function exchangeCode(api: ApiClient, client: Client, code: string, verifier: string, redirectUri: string): Promise<TokenOutcome<{ refreshToken: string; accessToken: string; expiresIn: number }>> {
  const res = await api({
    url: TOKEN_ENDPOINT,
    method: "POST",
    form: { client_id: client.id, ...(client.secret === null ? {} : { client_secret: client.secret }), code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirectUri },
  });
  if (res.status !== 200) return fail(classifyTokenError(res.status, res.json));
  const j = res.json as { refresh_token?: unknown; access_token?: unknown; expires_in?: unknown } | null;
  if (!grantedScopes(res.json).includes(GSC_SCOPE)) return fail("scope_missing");
  if (typeof j?.refresh_token !== "string" || typeof j.access_token !== "string") return fail("unavailable", "The answer had no token.");
  return { ok: true, value: { refreshToken: j.refresh_token, accessToken: j.access_token, expiresIn: typeof j.expires_in === "number" ? j.expires_in : 3600 } };
}

// Access tokens: memory only, per client, refreshed a minute before they expire.
const accessCache = new Map<string, { token: string; until: number }>();

export async function accessToken(api: ApiClient, secrets: Secrets, now: () => number = Date.now): Promise<TokenOutcome<string>> {
  const client = await clientOf(secrets);
  if (client === null) return fail("client_invalid", "No OAuth client is set up yet.");
  const refresh = await secrets.get(REF.refresh);
  if (refresh === null) return fail("reconnect_required");
  const cached = accessCache.get(client.id);
  if (cached !== undefined && cached.until > now()) return { ok: true, value: cached.token };
  const res = await api({ url: TOKEN_ENDPOINT, method: "POST", form: { client_id: client.id, ...(client.secret === null ? {} : { client_secret: client.secret }), refresh_token: refresh, grant_type: "refresh_token" } });
  if (res.status !== 200) {
    const f = classifyTokenError(res.status, res.json);
    if (f === "reconnect_required") await secrets.remove(REF.refresh);
    return { ok: false, failure: f, hint: scrub(HINTS[f], refresh) };
  }
  const j = res.json as { access_token?: unknown; expires_in?: unknown } | null;
  if (typeof j?.access_token !== "string") return fail("unavailable", "The answer had no token.");
  const ttl = typeof j.expires_in === "number" ? j.expires_in : 3600;
  accessCache.set(client.id, { token: j.access_token, until: now() + Math.max(0, ttl - 60) * 1000 });
  return { ok: true, value: j.access_token };
}

export async function storeRefreshToken(secrets: Secrets, token: string): Promise<void> {
  await secrets.set(REF.refresh, token);
  accessCache.clear();
}

/** Revoke at Google (best effort) and delete everything stored for Search Console. Returns whether Google confirmed the revocation. */
export async function disconnect(api: ApiClient, secrets: Secrets, alsoForgetClient: boolean): Promise<{ revokedAtGoogle: boolean }> {
  const refresh = await secrets.get(REF.refresh);
  let revoked = false;
  if (refresh !== null) {
    const res = await api({ url: REVOKE_ENDPOINT, method: "POST", form: { token: refresh } });
    revoked = res.status === 200;
  }
  await secrets.remove(REF.refresh);
  if (alsoForgetClient) {
    await secrets.remove(REF.clientId);
    await secrets.remove(REF.clientSecret);
  }
  accessCache.clear();
  return { revokedAtGoogle: revoked };
}

/** Test hook: forget cached access tokens. */
export const clearAccessCache = (): void => accessCache.clear();
