// Tools for data providers: list what exists and what is connected, connect a key through the local page, disconnect, and run PageSpeed.
// No tool here can read or return a stored secret.

import { z } from "zod";
import { openInBrowser, startWizard, type VerifyResult, type WizardHandle } from "../connect/wizard.ts";
import { createSecrets, type Secrets } from "../core/secrets.ts";
import { CATALOG, findProvider, PLANNED } from "../providers/catalog.ts";
import { classifyGoogleError } from "../providers/classify.ts";
import { createApiClient, type ApiClient } from "../providers/http.ts";
import { pagespeedStatus, runPageSpeed } from "../providers/pagespeed.ts";
import type { ProviderInfo, StatusReport } from "../providers/types.ts";
import { result, type ToolDefinition, type ToolDeps } from "./types.ts";

const confirm = z.boolean().optional().describe("Set to true only after the user agreed to this action");

let defaultSecrets: Secrets | null = null;
export const defaultSecretsStore = (): Secrets => (defaultSecrets ??= createSecrets());
const secretsOf = (d: ToolDeps): Secrets => d.secrets ?? defaultSecretsStore();
let defaultApi: ApiClient | null = null;
const apiOf = (d: ToolDeps): ApiClient => d.api ?? (defaultApi ??= createApiClient());

/** One connection page per provider at a time: starting a second closes the first. */
const wizards = new Map<string, WizardHandle>();

const statusOf = (p: ProviderInfo, secrets: Secrets): Promise<StatusReport> =>
  p.id === "pagespeed" ? pagespeedStatus(secrets) : Promise.resolve({ status: "unavailable", hint: "This provider has no adapter yet." });

const PROBE_URL = "https://example.com/";

/** One real call that proves a Google key works with PageSpeed. Never echoes the key. */
export function pagespeedVerifier(api: ApiClient): (key: string) => Promise<VerifyResult> {
  return async (key) => {
    const q = new URLSearchParams({ url: PROBE_URL, strategy: "MOBILE", category: "PERFORMANCE" });
    const res = await api({ url: `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${q.toString()}`, headers: { "x-goog-api-key": key } });
    if (res.status === 200) return { ok: true, note: "It was tested with one real PageSpeed call." };
    return { ok: false, hint: classifyGoogleError(res, "PageSpeed Insights").hint };
  };
}

// ---------------------------------------------------------------------------------------------- providers_list

const none = z.object({});

const providersList: ToolDefinition<typeof none> = {
  name: "providers_list",
  cli: ["providers"],
  description:
    "List every data provider SEO Suite knows: what it gives, what it costs, what it needs (nothing, an API key, or a Google sign-in), and whether it is connected right now. Use it to tell the user what could be switched on and how. Never returns a key. Providers that are listed as planned cannot be connected yet.",
  input: none,
  readOnly: true,
  async run(_in, deps) {
    const secrets = secretsOf(deps);
    const connectable = await Promise.all(
      CATALOG.map(async (p) => {
        const s = await statusOf(p, secrets);
        return { id: p.id, name: p.name, kind: p.kind, needs: p.needs, cost: p.cost, gives: p.gives, limits: p.limits, status: s.status, hint: s.hint, setupSteps: p.setup, setupUrl: p.setupUrl };
      }),
    );
    const backend = await secrets.describe();
    return result({
      ok: true,
      status: "ok",
      data: { connectable, planned: PLANNED, keyStorage: { where: backend.active === "keychain" ? "the system keychain" : "an encrypted file in your user folder", limit: backend.limit, skipped: backend.skipped } },
      coverage: ["Status is read from what is stored on this machine; no vendor was contacted."],
      warnings: [],
    });
  },
};

// ---------------------------------------------------------------------------------------------- connection_begin

const beginInput = z.object({ provider: z.string().min(1).max(40).describe("Provider id from providers_list, for example pagespeed"), confirm });

const connectionBegin: ToolDefinition<typeof beginInput> = {
  name: "connection_begin",
  cli: ["connection", "begin"],
  description:
    "Start connecting an API-key provider. Opens a small page on the user's own computer (127.0.0.1) where THEY paste the key; it is tested once and stored in the system keychain or an encrypted file. Returns the page address and the setup steps to read to the user. The key never passes through the chat, this tool or the model. Never ask the user to paste a key into the chat.",
  input: beginInput,
  readOnly: false,
  async run({ provider, confirm: ok }, deps) {
    const info = findProvider(provider);
    if (info === undefined) {
      return result({ ok: false, status: "invalid_input", data: null, hint: `Unknown provider. Known: ${CATALOG.map((p) => p.id).join(", ")}. Call providers_list to see what exists.` });
    }
    if (info.needs !== "api_key") {
      return result({ ok: false, status: "invalid_input", data: null, hint: `${info.name} does not use an API key, so there is nothing to paste here.` });
    }
    if (ok !== true) {
      return result({ ok: false, status: "confirmation_required", data: null, hint: `This opens a small page on the user's own computer so they can paste a ${info.name} key. Tell the user, and call again with confirm set to true once they agree.` });
    }
    wizards.get(info.id)?.stop();
    const handle = await startWizard({
      provider: info,
      secrets: secretsOf(deps),
      verify: pagespeedVerifier(apiOf(deps)),
      openBrowser: deps.openBrowser === undefined ? openInBrowser : deps.openBrowser,
    });
    wizards.set(info.id, handle);
    void handle.done.then(() => {
      if (wizards.get(info.id) === handle) wizards.delete(info.id);
    });
    return result({
      ok: true,
      status: "ok",
      data: {
        provider: info.id,
        pageAddress: handle.url,
        opensInBrowser: deps.openBrowser !== null,
        validForMinutes: 10,
        setupSteps: info.setup,
        setupUrl: info.setupUrl,
        tellTheUser: "A page for pasting the key should be open in your browser. If it did not open, copy the page address into your browser. Paste the key there, not in this chat. The test can take up to 30 seconds. Tell me when it says Connected.",
      },
      coverage: ["Nothing was stored yet. The key is stored only after the user pastes it and the test call succeeds."],
      warnings: [],
    });
  },
};

// ---------------------------------------------------------------------------------------------- connection_remove

const removeInput = z.object({ provider: z.string().min(1).max(40), confirm });

const connectionRemove: ToolDefinition<typeof removeInput> = {
  name: "connection_remove",
  cli: ["connection", "remove"],
  description: "Disconnect a provider: delete its stored key from this machine. Needs the user's agreement. Does not revoke the key at the vendor; tell the user they can delete it in the vendor's console.",
  input: removeInput,
  readOnly: false,
  async run({ provider, confirm: ok }, deps) {
    const info = findProvider(provider);
    if (info === undefined) return result({ ok: false, status: "invalid_input", data: null, hint: "Unknown provider. Call providers_list." });
    if (ok !== true) {
      return result({ ok: false, status: "confirmation_required", data: null, hint: `This deletes the stored ${info.name} key from this machine. Ask the user, then call again with confirm set to true.` });
    }
    const secrets = secretsOf(deps);
    for (const name of info.secrets) await secrets.remove({ provider: info.id, name });
    wizards.get(info.id)?.stop();
    return result({
      ok: true,
      status: "ok",
      data: { provider: info.id, removed: true },
      coverage: ["The key was deleted from this machine."],
      warnings: ["The key still works at the vendor until it is deleted there too. Delete it in the vendor's console if it should stop working everywhere."],
    });
  },
};

// ---------------------------------------------------------------------------------------------- page_speed

const speedInput = z.object({
  url: z.string().min(1).max(2048).describe("Full address of one page"),
  strategy: z.enum(["mobile", "desktop"]).optional().describe("Device to simulate (default mobile)"),
});

const pageSpeed: ToolDefinition<typeof speedInput> = {
  name: "page_speed",
  cli: ["page", "speed"],
  description:
    "Test one page with Google PageSpeed Insights: simulated load numbers (Lighthouse, one run on Google's servers, estimated), Google's own Lighthouse scores, real-visitor numbers from Chrome when Google has enough data, and Lighthouse's biggest estimated time savings. Needs a free Google key (connection_begin pagespeed). Uses one request of the user's quota per call. Small sites usually have no real-visitor data; that is reported as unavailable, never as zero.",
  input: speedInput,
  readOnly: false,
  spendsQuota: true,
  async run({ url, strategy }, deps) {
    const out = await runPageSpeed({ api: apiOf(deps), secrets: secretsOf(deps), ...(deps.now ? { now: deps.now } : {}) }, url, strategy ?? "mobile");
    if (!out.ok) {
      const status = out.failure === "invalid_input" ? "invalid_input" : "error";
      return result({ ok: false, status, data: { reason: out.failure }, hint: out.hint, coverage: ["PageSpeed Insights was not run, or did not answer."] });
    }
    const d = out.data;
    const coverage = [
      "One simulated page load on Google's servers. The numbers vary between runs and are not what real visitors saw (estimated).",
      d.fieldPage === null ? "Real-visitor data for this page: unavailable (Google has too little Chrome traffic for it)." : "Real-visitor data for this page is from Chrome over the last 28 days (measured).",
      d.fieldOrigin === null ? "Real-visitor data for the whole site: unavailable." : "Real-visitor data for the whole site is included (measured).",
      "Lighthouse scores are Google's, not an SEO Suite score, and are not ranking factors on their own.",
    ];
    return result({ ok: true, status: "ok", data: d, coverage, warnings: [...d.warnings] });
  },
};

export const PROVIDER_TOOLS: readonly ToolDefinition[] = [providersList, connectionBegin, connectionRemove, pageSpeed] as readonly ToolDefinition[];
