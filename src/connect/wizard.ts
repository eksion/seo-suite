// Local connection page. The user pastes an API key into a page served on this computer only; the key never goes through the chat,
// the model, a command line or a URL. See specs/core-secrets.md (rules K1-K4 and "Local page security").
//
// Defences: bound to 127.0.0.1 on a random port; a one-time token in the URL; a CSRF token inside the page; strict Host and Origin checks
// (DNS-rebinding and cross-site POST); a nonce-based CSP with no external resources; at most 5 failed attempts; closes itself after success or timeout.

import crypto from "node:crypto";
import type { Secrets } from "../core/secrets.ts";
import type { ProviderInfo } from "../providers/types.ts";

export type VerifyResult = { readonly ok: true; readonly note?: string } | { readonly ok: false; readonly hint: string };
export type Verifier = (key: string) => Promise<VerifyResult>;

export interface WizardOptions {
  readonly provider: ProviderInfo;
  readonly secrets: Secrets;
  /** One real call that proves the key works. Receives the key; must never echo it. */
  readonly verify: Verifier;
  /** Shape check before any network call (length, characters). Returns a hint when the text cannot be a key. */
  readonly looksWrong?: (key: string) => string | null;
  readonly openBrowser?: ((url: string) => void) | null;
  readonly timeoutMs?: number;
  readonly maxFailures?: number;
}

export type WizardOutcome =
  | { readonly kind: "saved"; readonly backend: string; readonly note: string | null }
  | { readonly kind: "timeout" }
  | { readonly kind: "too_many_failures" }
  | { readonly kind: "stopped" };

export interface WizardHandle {
  readonly url: string;
  readonly providerId: string;
  readonly expiresAt: number;
  readonly done: Promise<WizardOutcome>;
  stop(): void;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const MAX_BODY = 4096;

export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
export const randomToken = (): string => crypto.randomBytes(24).toString("base64url");
export const same = (a: string, b: string): boolean => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function renderPage(p: ProviderInfo, csrf: string, nonce: string): string {
  const steps = p.setup.map((x) => `<li>${esc(x)}</li>`).join("");
  const link = p.setupUrl === null ? "" : `<p><a href="${esc(p.setupUrl)}" target="_blank" rel="noopener noreferrer">Open the page where the key is made</a></p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>Connect ${esc(p.name)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#1b1b1b}h1{font-size:1.4rem}input{width:100%;padding:.6rem;font:inherit;box-sizing:border-box}button{margin-top:.8rem;padding:.6rem 1.2rem;font:inherit;cursor:pointer}.note{background:#f3f3f3;padding:.7rem 1rem;border-radius:.4rem}#out{margin-top:1rem;font-weight:600}.ok{color:#116611}.bad{color:#a11}</style></head>
<body><h1>Connect ${esc(p.name)}</h1><p>${esc(p.gives)}</p><p class="note">${esc(p.limits)}</p><h2>How to get the key</h2><ol>${steps}</ol>${link}
<h2>Paste the key here</h2><p>It stays on this computer. It is tested once with ${esc(p.name)} and then stored in your system keychain (or an encrypted file). Nobody else, including your AI agent, can read it.</p>
<form id="f" autocomplete="off"><label for="k">Key</label><input id="k" name="k" type="password" autocomplete="off" spellcheck="false" required><button type="submit">Test and save</button></form><div id="out" role="status"></div>
<script nonce="${nonce}">const f=document.getElementById("f"),o=document.getElementById("out");f.addEventListener("submit",async e=>{e.preventDefault();o.className="";o.textContent="Testing the key...";try{const r=await fetch("/save",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({csrf:${JSON.stringify(csrf)},key:document.getElementById("k").value})});const j=await r.json();document.getElementById("k").value="";o.className=j.ok?"ok":"bad";o.textContent=j.message;if(j.ok)f.remove()}catch(_){o.className="bad";o.textContent="Could not reach the local page. Ask your agent to start the connection again."}});</script></body></html>`;
}

export const headers = (nonce?: string): Record<string, string> => ({
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; ${nonce === undefined ? "" : `script-src 'nonce-${nonce}'; `}connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
});

export const json = (status: number, body: { ok: boolean; message: string }): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...headers(), "content-type": "application/json; charset=utf-8" } });

export async function startWizard(o: WizardOptions): Promise<WizardHandle> {
  const token = randomToken();
  const csrf = randomToken();
  const maxFailures = o.maxFailures ?? 5;
  let failures = 0;
  let finished = false;
  let resolveDone!: (v: WizardOutcome) => void;
  const done = new Promise<WizardOutcome>((r) => (resolveDone = r));
  let timer: ReturnType<typeof setTimeout> | null = null;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const expectedHost = `127.0.0.1:${server.port}`;
      if (req.headers.get("host") !== expectedHost) return new Response("Not found", { status: 404, headers: headers() });
      if (req.method === "GET" && url.pathname === "/") {
        if (!same(url.searchParams.get("t") ?? "", token)) return new Response("Not found", { status: 404, headers: headers() });
        const nonce = crypto.randomBytes(16).toString("base64");
        return new Response(renderPage(o.provider, csrf, nonce), { headers: { ...headers(nonce), "content-type": "text/html; charset=utf-8" } });
      }
      if (req.method === "POST" && url.pathname === "/save") {
        if (req.headers.get("origin") !== `http://${expectedHost}`) return json(403, { ok: false, message: "Request refused." });
        if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) return json(415, { ok: false, message: "Request refused." });
        const text = await req.text();
        if (text.length > MAX_BODY) return json(413, { ok: false, message: "That is too long to be a key." });
        let body: { csrf?: unknown; key?: unknown };
        try {
          body = JSON.parse(text) as { csrf?: unknown; key?: unknown };
        } catch {
          return json(400, { ok: false, message: "Request refused." });
        }
        if (typeof body.csrf !== "string" || !same(body.csrf, csrf)) return json(403, { ok: false, message: "Request refused." });
        const key = typeof body.key === "string" ? body.key.trim() : "";
        const shape = key === "" ? "Paste the key first." : /[\s\u0000-\u001f]/.test(key) ? "A key has no spaces or line breaks. Paste only the key." : (o.looksWrong?.(key) ?? null);
        if (shape !== null) return fail(shape);
        let verdict: VerifyResult;
        try {
          verdict = await o.verify(key);
        } catch {
          verdict = { ok: false, hint: "The test could not be completed. Try again in a minute." };
        }
        if (!verdict.ok) return fail(verdict.hint);
        const backend = await o.secrets.set({ provider: o.provider.id, name: "api_key" }, key);
        finish({ kind: "saved", backend, note: verdict.note ?? null });
        return json(200, { ok: true, message: `Connected. The key works and is stored (${backend === "keychain" ? "system keychain" : "encrypted file"}). You can close this page and go back to your agent.${verdict.note !== undefined ? ` ${verdict.note}` : ""}` });
      }
      return new Response("Not found", { status: 404, headers: headers() });
    },
  });

  function fail(message: string): Response {
    failures += 1;
    if (failures >= maxFailures) {
      finish({ kind: "too_many_failures" });
      return json(429, { ok: false, message: "Too many tries. Ask your agent to start the connection again." });
    }
    return json(200, { ok: false, message });
  }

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
      // The URL is also returned, so the user can open it by hand.
    }
  }
  return { url, providerId: o.provider.id, expiresAt: Date.now() + timeoutMs, done, stop: () => finish({ kind: "stopped" }) };
}

/** Best-effort browser opening without a shell: the URL is built by this module and passed as one argument. */
export function openInBrowser(url: string): void {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/\?t=[A-Za-z0-9_-]+$/.test(url)) return;
  const cmd = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
  try {
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
  } catch {
    // No opener on this machine (headless Linux, WSL without a browser): the printed URL is the fallback.
  }
}
