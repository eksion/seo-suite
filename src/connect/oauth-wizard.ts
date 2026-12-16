// Local page for Google sign-in (Search Console). Step 1: the user pastes THEIR OWN OAuth client (BYOK), unless one is already stored or a
// shared client exists. Step 2: "Sign in with Google" opens Google's consent screen; Google sends the user back to this computer
// (loopback redirect), the code is exchanged with PKCE, the refresh token is stored. Tokens and the client secret never reach the chat.
//
// Same defences as the API-key page (127.0.0.1, random port, one-time token, CSRF, Host and Origin checks, nonce CSP, timeout), plus a
// one-time OAuth `state` that must come back unchanged, and a PKCE verifier that never leaves this process.

import crypto from "node:crypto";
import type { Secrets } from "../core/secrets.ts";
import { CLIENT_ID_SHAPE, clientOf, consentUrl, exchangeCode, pkcePair, saveClient, storeRefreshToken, type Client } from "../providers/google-oauth.ts";
import type { ApiClient } from "../providers/http.ts";
import type { ProviderInfo } from "../providers/types.ts";
import { esc, headers, json, randomToken, same, type WizardHandle, type WizardOutcome } from "./wizard.ts";

export interface OAuthWizardOptions {
  readonly provider: ProviderInfo;
  readonly secrets: Secrets;
  readonly api: ApiClient;
  /** Called after sign-in with a fresh access token, to prove access (for example list the user's properties). Returns a short note or a failure hint. */
  readonly verify: (accessToken: string) => Promise<{ ok: true; note: string } | { ok: false; hint: string }>;
  readonly openBrowser?: ((url: string) => void) | null;
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const MAX_BODY = 4096;
const STYLE = "body{font:16px/1.5 system-ui,sans-serif;max-width:42rem;margin:2rem auto;padding:0 1rem;color:#1b1b1b}h1{font-size:1.4rem}input{width:100%;padding:.6rem;font:inherit;box-sizing:border-box;margin-bottom:.6rem}button,a.btn{display:inline-block;margin-top:.6rem;padding:.6rem 1.2rem;font:inherit;cursor:pointer;border:1px solid #444;border-radius:.3rem;background:#fff;color:#111;text-decoration:none}.note{background:#f3f3f3;padding:.7rem 1rem;border-radius:.4rem}#out{margin-top:1rem;font-weight:600}.ok{color:#116611}.bad{color:#a11}";

function page(title: string, body: string, nonce?: string, script?: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}${script === undefined || nonce === undefined ? "" : `<script nonce="${nonce}">${script}</script>`}</body></html>`;
}

export function renderClientStep(p: ProviderInfo, csrf: string, nonce: string): string {
  const steps = p.setup.map((x) => `<li>${esc(x)}</li>`).join("");
  const link = p.setupUrl === null ? "" : `<p><a href="${esc(p.setupUrl)}" target="_blank" rel="noopener noreferrer">Open the Google page where the client is made</a></p>`;
  const body = `<h1>Connect ${esc(p.name)}</h1><p>${esc(p.gives)}</p><p class="note">${esc(p.limits)}</p><h2>1. Make your own sign-in client</h2><ol>${steps}</ol>${link}
<h2>2. Paste it here</h2><p>It stays on this computer. Nobody else, including your AI agent, can read it.</p>
<form id="f" autocomplete="off"><label for="id">Client ID</label><input id="id" spellcheck="false" placeholder="123...-abc.apps.googleusercontent.com" required><label for="sec">Client secret</label><input id="sec" type="password" spellcheck="false" autocomplete="off"><button type="submit">Save and sign in with Google</button></form><div id="out" role="status"></div>`;
  const script = `const f=document.getElementById("f"),o=document.getElementById("out");f.addEventListener("submit",async e=>{e.preventDefault();o.className="";o.textContent="Saving...";try{const r=await fetch("/client",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({csrf:${JSON.stringify(csrf)},id:document.getElementById("id").value,secret:document.getElementById("sec").value})});const j=await r.json();document.getElementById("sec").value="";if(j.ok&&j.next){o.className="ok";o.textContent="Opening Google sign-in...";location.href=j.next}else{o.className="bad";o.textContent=j.message}}catch(_){o.className="bad";o.textContent="Could not reach the local page. Ask your agent to start the connection again."}});`;
  return page(`Connect ${p.name}`, body, nonce, script);
}

export function renderSignInStep(p: ProviderInfo, client: Client, signInPath: string): string {
  const own = client.source === "own" ? "your own sign-in client (saved earlier)" : "the shared SEO Suite sign-in client";
  return page(`Connect ${p.name}`, `<h1>Connect ${esc(p.name)}</h1><p>${esc(p.gives)}</p><p class="note">This uses ${esc(own)}. Google will ask you to allow <b>read-only</b> access to Search Console. Choose the Google account that can see your site in Search Console.</p><p><a class="btn" href="${esc(signInPath)}">Sign in with Google</a></p>`);
}

const resultPage = (ok: boolean, message: string): string => page("SEO Suite", `<h1>${ok ? "Connected" : "Not connected"}</h1><p class="${ok ? "ok" : "bad"}">${esc(message)}</p><p>You can close this page and go back to your agent.</p>`);

export async function startOAuthWizard(o: OAuthWizardOptions): Promise<WizardHandle> {
  const token = randomToken();
  const csrf = randomToken();
  let finished = false;
  let resolveDone!: (v: WizardOutcome) => void;
  const done = new Promise<WizardOutcome>((r) => (resolveDone = r));
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** One sign-in attempt at a time: its state and PKCE verifier. */
  let pending: { state: string; verifier: string; client: Client } | null = null;
  let attempts = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const host = `127.0.0.1:${server.port}`;
      const redirectUri = `http://${host}/callback`;
      const notFound = (): Response => new Response("Not found", { status: 404, headers: headers() });
      if (req.headers.get("host") !== host) return notFound();
      const html = (body: string, nonce?: string, status = 200): Response => new Response(body, { status, headers: { ...headers(nonce), "content-type": "text/html; charset=utf-8" } });

      const beginSignIn = async (client: Client): Promise<string> => {
        const { verifier, challenge } = pkcePair();
        const state = randomToken();
        pending = { state, verifier, client };
        return consentUrl({ clientId: client.id, redirectUri, challenge, state });
      };

      if (req.method === "GET" && url.pathname === "/") {
        if (!same(url.searchParams.get("t") ?? "", token)) return notFound();
        const client = await clientOf(o.secrets);
        if (client !== null && url.searchParams.get("change") !== "1") return html(renderSignInStep(o.provider, client, `/signin?t=${token}`));
        const nonce = crypto.randomBytes(16).toString("base64");
        return html(renderClientStep(o.provider, csrf, nonce), nonce);
      }

      if (req.method === "GET" && url.pathname === "/signin") {
        if (!same(url.searchParams.get("t") ?? "", token)) return notFound();
        const client = await clientOf(o.secrets);
        if (client === null) return html(resultPage(false, "No sign-in client is saved yet. Start again from the page your agent gave you."), undefined, 400);
        return new Response(null, { status: 302, headers: { ...headers(), location: await beginSignIn(client) } });
      }

      if (req.method === "POST" && url.pathname === "/client") {
        if (req.headers.get("origin") !== `http://${host}`) return json(403, { ok: false, message: "Request refused." });
        if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) return json(415, { ok: false, message: "Request refused." });
        const text = await req.text();
        if (text.length > MAX_BODY) return json(413, { ok: false, message: "That is too long." });
        let b: { csrf?: unknown; id?: unknown; secret?: unknown };
        try {
          b = JSON.parse(text) as typeof b;
        } catch {
          return json(400, { ok: false, message: "Request refused." });
        }
        if (typeof b.csrf !== "string" || !same(b.csrf, csrf)) return json(403, { ok: false, message: "Request refused." });
        const id = typeof b.id === "string" ? b.id.trim() : "";
        const secret = typeof b.secret === "string" ? b.secret.trim() : "";
        if (!CLIENT_ID_SHAPE.test(id)) return json(200, { ok: false, message: "That does not look like a Client ID. It ends with .apps.googleusercontent.com. Copy it again from the Google page." });
        if (secret !== "" && !/^[A-Za-z0-9_-]{10,100}$/.test(secret)) return json(200, { ok: false, message: "That does not look like a client secret. Copy it again, without spaces." });
        await saveClient(o.secrets, id, secret === "" ? null : secret);
        return json(200, { ok: true, message: "Saved.", next: await beginSignIn({ id, secret: secret === "" ? null : secret, source: "own" }) } as never);
      }

      if (req.method === "GET" && url.pathname === "/callback") {
        const state = url.searchParams.get("state") ?? "";
        const current = pending;
        if (current === null || !same(state, current.state)) return html(resultPage(false, "This sign-in link is no longer valid. Start again from the page your agent gave you."), undefined, 400);
        pending = null; // a state is used once, whatever happens next
        attempts += 1;
        const error = url.searchParams.get("error");
        if (error !== null) {
          const message = error === "access_denied" ? "You chose not to allow access. Nothing was stored." : error === "org_internal" || error === "client_user_mismatch" ? "Google refused this account for this client. With a Personal-mode client, sign in with the same Google account that made the client." : "Google did not complete the sign-in.";
          if (attempts >= 5) finish({ kind: "too_many_failures" });
          return html(resultPage(false, message));
        }
        const code = url.searchParams.get("code") ?? "";
        if (code === "") return html(resultPage(false, "Google did not send a sign-in code."), undefined, 400);
        const ex = await exchangeCode(o.api, current.client, code, current.verifier, redirectUri);
        if (!ex.ok) {
          if (attempts >= 5) finish({ kind: "too_many_failures" });
          return html(resultPage(false, ex.hint));
        }
        let verdict: { ok: true; note: string } | { ok: false; hint: string };
        try {
          verdict = await o.verify(ex.value.accessToken);
        } catch {
          verdict = { ok: false, hint: "Signed in, but Search Console could not be read. Try again in a minute." };
        }
        if (!verdict.ok) return html(resultPage(false, verdict.hint));
        await storeRefreshToken(o.secrets, ex.value.refreshToken);
        const backend = (await o.secrets.has({ provider: "gsc", name: "refresh_token" })).backend ?? "file";
        finish({ kind: "saved", backend, note: verdict.note });
        return html(resultPage(true, `Search Console is connected (read-only). ${verdict.note}`));
      }
      return notFound();
    },
  });

  function finish(outcome: WizardOutcome): void {
    if (finished) return;
    finished = true;
    if (timer !== null) clearTimeout(timer);
    resolveDone(outcome);
    setTimeout(() => void server.stop(true), 800);
  }

  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
  const url = `http://127.0.0.1:${server.port}/?t=${token}`;
  if (o.openBrowser !== null && o.openBrowser !== undefined) {
    try {
      o.openBrowser(url);
    } catch {
      // the URL is also returned
    }
  }
  return { url, providerId: o.provider.id, expiresAt: Date.now() + timeoutMs, done, stop: () => finish({ kind: "stopped" }) };
}
