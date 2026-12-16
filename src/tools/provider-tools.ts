// Tools for data providers: list what exists and what is connected, connect a key through the local page, disconnect, and run PageSpeed.
// No tool here can read or return a stored secret.

import { z } from "zod";
import { openInBrowser, startWizard, type VerifyResult, type WizardHandle } from "../connect/wizard.ts";
import { createSecrets, type Secrets } from "../core/secrets.ts";
import { CATALOG, findProvider, PLANNED } from "../providers/catalog.ts";
import { classifyGoogleError } from "../providers/classify.ts";
import { createApiClient, type ApiClient } from "../providers/http.ts";
import { createGuard, DEFAULT_BUDGETS, type Guard } from "../providers/budget.ts";
import { cruxStatus, runCrux, runCruxHistory, type FormFactor } from "../providers/crux.ts";
import { pagespeedStatus, runPageSpeed } from "../providers/pagespeed.ts";
import type { ProviderInfo, StatusReport } from "../providers/types.ts";
import { result, type ToolDefinition, type ToolDeps } from "./types.ts";

const confirm = z.boolean().optional().describe("Set to true only after the user agreed to this action");

let defaultSecrets: Secrets | null = null;
export const defaultSecretsStore = (): Secrets => (defaultSecrets ??= createSecrets());
const secretsOf = (d: ToolDeps): Secrets => d.secrets ?? defaultSecretsStore();
let defaultApi: ApiClient | null = null;
const apiOf = (d: ToolDeps): ApiClient => d.api ?? (defaultApi ??= createApiClient());

let defaultGuard: Guard | null = null;
const guardOf = (d: ToolDeps): Guard => d.guard ?? (defaultGuard ??= createGuard());
const clock = (d: ToolDeps): Date => d.now?.() ?? new Date();

/** Ask the guard before a vendor call. Returns a tool result to hand back when the call must not go ahead, or null when it may. */
async function guarded(d: ToolDeps, provider: string, confirmFlag: boolean | undefined): Promise<ReturnType<typeof result> | null> {
  const decision = await guardOf(d).check(provider, { confirm: confirmFlag === true, now: clock(d) });
  if (decision.allow) return null;
  return result({
    ok: false,
    status: decision.reason === "confirm" ? "confirmation_required" : "error",
    data: { budget: decision.snapshot, reason: decision.reason },
    hint: decision.hint,
    coverage: ["Nothing was sent to the data source."],
  });
}

/** One connection page per provider at a time: starting a second closes the first. */
const wizards = new Map<string, WizardHandle>();

const statusOf = (p: ProviderInfo, secrets: Secrets): Promise<StatusReport> =>
  p.id === "pagespeed" ? pagespeedStatus(secrets) : p.id === "crux" ? cruxStatus(secrets) : Promise.resolve({ status: "unavailable", hint: "This provider has no adapter yet." });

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

/** One real call that proves a Google key works with the Chrome UX Report API. Never echoes the key. */
export function cruxVerifier(api: ApiClient): (key: string) => Promise<VerifyResult> {
  return async (key) => {
    const res = await api({ url: "https://chromeuxreport.googleapis.com/v1/records:queryRecord", method: "POST", headers: { "x-goog-api-key": key }, json: { origin: "https://web.dev", formFactor: "PHONE", metrics: ["largest_contentful_paint"] } });
    if (res.status === 200) return { ok: true, note: "It was tested with one real Chrome UX Report call." };
    return { ok: false, hint: classifyGoogleError(res, "Chrome UX Report").hint };
  };
}

export const verifierFor = (id: string, api: ApiClient): ((key: string) => Promise<VerifyResult>) => (id === "crux" ? cruxVerifier(api) : pagespeedVerifier(api));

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
        const b = await guardOf(deps).snapshot(p.id, clock(deps));
        return { id: p.id, name: p.name, kind: p.kind, needs: p.needs, cost: p.cost, gives: p.gives, limits: p.limits, status: s.status, hint: s.hint, setupSteps: p.setup, setupUrl: p.setupUrl, ...(b === null ? {} : { todaysUse: { used: b.usedToday, askAfter: b.confirmAfter, dailyLimit: b.dailyLimit, unit: b.unit } }) };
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
      verify: verifierFor(info.id, apiOf(deps)),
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
  confirm,
});

const pageSpeed: ToolDefinition<typeof speedInput> = {
  name: "page_speed",
  cli: ["page", "speed"],
  description:
    "Test one page with Google PageSpeed Insights: simulated load numbers (Lighthouse, one run on Google's servers, estimated), Google's own Lighthouse scores, real-visitor numbers from Chrome when Google has enough data, and Lighthouse's biggest estimated time savings. Needs a free Google key (connection_begin pagespeed). Uses one request of the user's quota per call. Small sites usually have no real-visitor data; that is reported as unavailable, never as zero.",
  input: speedInput,
  readOnly: false,
  spendsQuota: true,
  async run({ url, strategy, confirm: ok }, deps) {
    const stop = await guarded(deps, "pagespeed", ok);
    if (stop !== null) return stop;
    const out = await runPageSpeed({ api: apiOf(deps), secrets: secretsOf(deps), ...(deps.now ? { now: deps.now } : {}) }, url, strategy ?? "mobile");
    if (!out.ok) {
      const status = out.failure === "invalid_input" ? "invalid_input" : "error";
      return result({ ok: false, status, data: { reason: out.failure }, hint: out.hint, coverage: ["PageSpeed Insights was not run, or did not answer."] });
    }
    await guardOf(deps).record("pagespeed", 1, clock(deps));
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

// ---------------------------------------------------------------------------------------------- real-visitor data (CrUX)

const visitorInput = z.object({
  url: z.string().min(1).max(2048).describe("Full address of a page, or of the site's home page when scope is origin"),
  scope: z.enum(["page", "origin"]).optional().describe("page = this exact URL; origin = every page of the site together (default origin)"),
  device: z.enum(["phone", "desktop", "tablet", "all"]).optional().describe("Device class (default phone, which is what Google mostly ranks on)"),
  confirm,
});

const FORM: Record<"phone" | "desktop" | "tablet", FormFactor> = { phone: "PHONE", desktop: "DESKTOP", tablet: "TABLET" };
const queryOf = (i: z.infer<typeof visitorInput>) => ({
  target: { kind: i.scope === "page" ? ("url" as const) : ("origin" as const), value: i.url },
  ...((i.device ?? "phone") === "all" ? {} : { formFactor: FORM[(i.device ?? "phone") as "phone" | "desktop" | "tablet"] }),
});

const realVisitorData: ToolDefinition<typeof visitorInput> = {
  name: "real_visitor_data",
  cli: ["visitors", "now"],
  description:
    "How real Chrome visitors experienced a page or a whole site over the last 28 days, from the Chrome UX Report: loading (LCP), responsiveness (INP), layout stability (CLS), first paint, server response, each with the 75th-percentile value, the share of visits in good / needs improvement / poor, and a rating computed by code against Google's published thresholds. Measured, not simulated. Small sites often have no data: that is reported as unavailable, never as zero. Needs a free Google key with the Chrome UX Report API enabled (connection_begin crux).",
  input: visitorInput,
  readOnly: false,
  spendsQuota: true,
  async run(input, deps) {
    const stop = await guarded(deps, "crux", input.confirm);
    if (stop !== null) return stop;
    const out = await runCrux({ api: apiOf(deps), secrets: secretsOf(deps), ...(deps.now ? { now: deps.now } : {}) }, queryOf(input));
    if (!out.ok) {
      return result({ ok: false, status: out.failure === "invalid_input" ? "invalid_input" : "error", data: { reason: out.failure }, hint: out.hint, coverage: ["Real-visitor data was not returned."] });
    }
    await guardOf(deps).record("crux", 1, clock(deps));
    return result({
      ok: true,
      status: "ok",
      data: out.data,
      coverage: [
        `Real Chrome visits over ${out.data.period.from} to ${out.data.period.to} (28 days, about two days behind today), ${out.data.formFactor === "ALL" ? "all devices" : out.data.formFactor.toLowerCase()}.`,
        "Only visitors on Chrome who share usage statistics are counted. Other browsers and devices are not.",
        "Ratings use Google's published Core Web Vitals thresholds; a site passes a metric when its 75th percentile is rated good.",
      ],
    });
  },
};

const realVisitorHistory: ToolDefinition<typeof visitorInput> = {
  name: "real_visitor_history",
  cli: ["visitors", "history"],
  description:
    "The weekly history (up to about 25 windows of 28 days) of real-visitor loading, responsiveness and layout stability for a page or site, from the Chrome UX Report, with a trend computed by code (last four windows against the four before). Use it to tell whether speed got better or worse after a change. Same key and limits as real_visitor_data; sites with too little traffic have no history.",
  input: visitorInput,
  readOnly: false,
  spendsQuota: true,
  async run(input, deps) {
    const stop = await guarded(deps, "crux", input.confirm);
    if (stop !== null) return stop;
    const out = await runCruxHistory({ api: apiOf(deps), secrets: secretsOf(deps), ...(deps.now ? { now: deps.now } : {}) }, queryOf(input));
    if (!out.ok) {
      return result({ ok: false, status: out.failure === "invalid_input" ? "invalid_input" : "error", data: { reason: out.failure }, hint: out.hint, coverage: ["Real-visitor history was not returned."] });
    }
    await guardOf(deps).record("crux", 1, clock(deps));
    const n = Math.max(...Object.values(out.data.series).map((s) => s?.length ?? 0));
    return result({
      ok: true,
      status: "ok",
      data: out.data,
      coverage: [
        `${n} windows of 28 days, oldest first. Windows overlap, so neighbouring values move slowly.`,
        "A trend of \"unknown\" means there were fewer than eight windows with data, or gaps; it is not \"flat\".",
        "Only Chrome visitors who share usage statistics are counted.",
      ],
    });
  },
};

// ---------------------------------------------------------------------------------------------- budget_get / budget_set

const budgetGetInput = z.object({
  provider: z.string().min(1).max(40).optional().describe("Provider id, for example pagespeed. Omit to see all."),
  planned: z.number().int().min(1).max(100_000).optional().describe("How many calls you intend to make now. Tells you whether the user must agree first."),
});

const budgetGet: ToolDefinition<typeof budgetGetInput> = {
  name: "budget_get",
  cli: ["budget"],
  description:
    "See today's use and the limits of each data source that spends a free quota, and, when you pass `planned`, whether that many calls would need the user's agreement or would be refused. Use it BEFORE a bulk job (for example speed tests on many pages) so the user hears the cost first. Read-only; calls no vendor. The limits are SEO Suite's own guard rails, not the vendor's quota.",
  input: budgetGetInput,
  readOnly: true,
  async run({ provider, planned }, deps) {
    const ids = provider === undefined ? Object.keys(DEFAULT_BUDGETS) : [provider];
    if (ids.some((id) => DEFAULT_BUDGETS[id] === undefined)) {
      return result({ ok: false, status: "invalid_input", data: null, hint: `No budget exists for that provider. Budgets exist for: ${Object.keys(DEFAULT_BUDGETS).join(", ")}.` });
    }
    const guard = guardOf(deps);
    const rows = [];
    for (const id of ids) {
      const s = await guard.snapshot(id, clock(deps));
      if (s === null) continue;
      const verdict = planned === undefined ? null : s.usedToday + planned > s.dailyLimit ? "refused_over_daily_limit" : s.usedToday + planned > s.confirmAfter ? "needs_user_agreement" : "ok_without_asking";
      rows.push({ provider: id, ...s, ...(planned === undefined ? {} : { planned, verdict }) });
    }
    return result({ ok: true, status: "ok", data: { budgets: rows }, coverage: ["Counted on this computer only. Calls made from another computer or another tool are not included, so the vendor's own quota page is the final word."] });
  },
};

const budgetSetInput = z.object({
  provider: z.string().min(1).max(40),
  confirmAfter: z.number().int().min(1).max(100_000).describe("Calls per day after which every further call needs the user's agreement"),
  dailyLimit: z.number().int().min(1).max(100_000).describe("Calls per day after which nothing is called"),
  confirm,
});

const budgetSet: ToolDefinition<typeof budgetSetInput> = {
  name: "budget_set",
  cli: ["budget", "set"],
  description: "Change the daily limits for one data source, after the user asked for it and agreed. This only changes SEO Suite's own guard rails on this computer; it does not change the vendor's quota.",
  input: budgetSetInput,
  readOnly: false,
  async run({ provider, confirmAfter, dailyLimit, confirm: ok }, deps) {
    if (DEFAULT_BUDGETS[provider] === undefined) return result({ ok: false, status: "invalid_input", data: null, hint: `No budget exists for that provider. Budgets exist for: ${Object.keys(DEFAULT_BUDGETS).join(", ")}.` });
    if (ok !== true) {
      return result({ ok: false, status: "confirmation_required", data: null, hint: `This changes how many ${provider} calls may be made per day on this computer. Ask the user, then call again with confirm set to true.` });
    }
    try {
      await guardOf(deps).setLimits(provider, { confirmAfter, dailyLimit });
    } catch (e) {
      return result({ ok: false, status: "invalid_input", data: null, hint: e instanceof RangeError ? e.message : "The limits could not be saved." });
    }
    return result({ ok: true, status: "ok", data: await guardOf(deps).snapshot(provider, clock(deps)), coverage: ["The limits were saved on this computer."] });
  },
};

export const PROVIDER_TOOLS: readonly ToolDefinition[] = [providersList, connectionBegin, connectionRemove, pageSpeed, realVisitorData, realVisitorHistory, budgetGet, budgetSet] as readonly ToolDefinition[];
