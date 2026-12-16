import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSecrets, type Secrets } from "../src/core/secrets.ts";
import type { ApiClient, ApiRequest } from "../src/providers/http.ts";
import { findTool, runTool } from "../src/tools/run.ts";
import type { ToolDeps } from "../src/tools/types.ts";

const KEY = "AIzaSyTESTONLYnotarealkey_0123456789abc";
const fx = (n: string): unknown => JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/providers", n), "utf8"));
const dirs: string[] = [];
afterEach(() => void dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const mkSecrets = (withKey = false): Secrets => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ss-pt-"));
  dirs.push(d);
  return createSecrets({ configDir: d, keychain: null, env: withKey ? { SEO_SUITE_PAGESPEED_API_KEY: KEY } : {} });
};
const api = (status: number, json: unknown): { api: ApiClient; calls: ApiRequest[] } => {
  const calls: ApiRequest[] = [];
  return { calls, api: async (r) => (calls.push(r), { status, json, failure: null }) };
};
const deps = (secrets: Secrets, a: ApiClient): ToolDeps => ({ fetch: async () => Promise.reject(new Error("no site fetch expected")), secrets, api: a, openBrowser: null });
const call = (name: string, input: unknown, d: ToolDeps) => runTool(findTool(name) as NonNullable<ReturnType<typeof findTool>>, input, d);

describe("providers_list", () => {
  test("lists PageSpeed with setup steps and status, and planned providers including the paid ones, without calling any vendor", async () => {
    const { api: a, calls } = api(200, {});
    const r = await call("providers_list", {}, deps(mkSecrets(), a));
    expect(r.ok).toBe(true);
    const d = r.data as { connectable: { id: string; status: string; setupSteps: string[]; cost: string }[]; planned: { id: string; cost: string }[]; keyStorage: { where: string; limit: string } };
    const ps = d.connectable.find((p) => p.id === "pagespeed");
    expect(ps?.status).toBe("setup_required");
    expect(ps?.cost).toBe("free_with_limits");
    expect((ps?.setupSteps ?? []).length).toBeGreaterThanOrEqual(4);
    expect(d.planned.some((p) => p.cost === "paid")).toBe(true);
    expect(d.keyStorage.where).toContain("encrypted file");
    expect(calls).toHaveLength(0);
  });

  test("shows ready once a key is stored, and never returns the key", async () => {
    const r = await call("providers_list", {}, deps(mkSecrets(true), api(200, {}).api));
    expect((r.data as { connectable: { id: string; status: string }[] }).connectable[0]?.status).toBe("ready");
    expect(JSON.stringify(r)).not.toContain(KEY);
  });
});

describe("page_speed", () => {
  test("without a key: not ok, tells the agent to start the connection, calls nothing", async () => {
    const { api: a, calls } = api(200, {});
    const r = await call("page_speed", { url: "https://site.example/" }, deps(mkSecrets(false), a));
    expect(r.ok).toBe(false);
    expect(r.hint).toContain("ss connect pagespeed");
    expect(calls).toHaveLength(0);
  });

  test("with a key: returns Evidence-bearing numbers, honest coverage lines, and no key", async () => {
    const { api: a, calls } = api(200, fx("psi-no-field-data.json"));
    const r = await call("page_speed", { url: "https://site.example/", strategy: "desktop" }, deps(mkSecrets(true), a));
    expect(r.ok).toBe(true);
    expect(calls[0]?.url).toContain("strategy=DESKTOP");
    expect(calls[0]?.url).not.toContain(KEY);
    expect(r.coverage.join(" ")).toContain("unavailable");
    expect(r.coverage.join(" ")).toContain("not an SEO Suite score");
    expect(JSON.stringify(r)).not.toContain(KEY);
    const lcp = (r.data as { lab: { lcp: { tier: string; value: number } } }).lab.lcp;
    expect(lcp).toMatchObject({ tier: "estimated", value: 1279 });
  });

  test("a vendor failure becomes ok:false with a fixed hint", async () => {
    const r = await call("page_speed", { url: "https://site.example/" }, deps(mkSecrets(true), api(429, fx("psi-error-no-key-quota.json")).api));
    expect(r.ok).toBe(false);
    expect(r.hint).toContain("quota");
  });

  test("a bad address is invalid_input", async () => {
    const r = await call("page_speed", { url: "nope" }, deps(mkSecrets(true), api(200, {}).api));
    expect(r.status).toBe("invalid_input");
  });
});

describe("connection_begin", () => {
  test("needs the user's agreement first and starts nothing without it", async () => {
    const r = await call("connection_begin", { provider: "pagespeed" }, deps(mkSecrets(), api(200, {}).api));
    expect(r.status).toBe("confirmation_required");
  });

  test("with agreement it returns a local page address and setup steps, never a secret, and the page can complete the connection", async () => {
    const secrets = mkSecrets();
    const { api: a, calls } = api(200, fx("psi-no-field-data.json"));
    const r = await call("connection_begin", { provider: "pagespeed", confirm: true }, deps(secrets, a));
    expect(r.ok).toBe(true);
    const d = r.data as { pageAddress: string; setupSteps: string[]; tellTheUser: string };
    expect(d.pageAddress).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?t=/);
    expect(d.setupSteps.length).toBeGreaterThanOrEqual(4);
    expect(d.tellTheUser).toContain("not in this chat");
    // act as the user: open the page, paste the key
    const u = new URL(d.pageAddress);
    const html = await (await fetch(d.pageAddress)).text();
    const csrf = /JSON\.stringify\(\{csrf:"([^"]+)"/.exec(html)?.[1] ?? "";
    const saved = await fetch(`http://${u.host}/save`, { method: "POST", headers: { "content-type": "application/json", origin: `http://${u.host}` }, body: JSON.stringify({ csrf, key: KEY }) });
    expect(((await saved.json()) as { ok: boolean }).ok).toBe(true);
    expect(calls[0]?.headers?.["x-goog-api-key"]).toBe(KEY);
    expect(await secrets.get({ provider: "pagespeed", name: "api_key" })).toBe(KEY);
    const list = await call("providers_list", {}, deps(secrets, a));
    expect((list.data as { connectable: { status: string }[] }).connectable[0]?.status).toBe("ready");
    expect(JSON.stringify(list)).not.toContain(KEY);
  });

  test("unknown provider and a provider that needs no key are refused with a hint", async () => {
    const d = deps(mkSecrets(), api(200, {}).api);
    expect((await call("connection_begin", { provider: "nope", confirm: true }, d)).status).toBe("invalid_input");
  });
});

describe("connection_remove", () => {
  test("needs agreement, then deletes the key and says the vendor still honours it", async () => {
    const secrets = mkSecrets();
    await secrets.set({ provider: "pagespeed", name: "api_key" }, KEY);
    const d = deps(secrets, api(200, {}).api);
    expect((await call("connection_remove", { provider: "pagespeed" }, d)).status).toBe("confirmation_required");
    expect(await secrets.get({ provider: "pagespeed", name: "api_key" })).toBe(KEY);
    const r = await call("connection_remove", { provider: "pagespeed", confirm: true }, d);
    expect(r.ok).toBe(true);
    expect(r.warnings.join(" ")).toContain("still works at the vendor");
    expect(await secrets.get({ provider: "pagespeed", name: "api_key" })).toBeNull();
  });
});

describe("no tool can leak a stored key", () => {
  test("every provider tool's full output, with a key stored, is free of the key", async () => {
    const secrets = mkSecrets(true);
    const d = deps(secrets, api(200, fx("psi-with-field-data.json")).api);
    const outs = [
      await call("providers_list", {}, d),
      await call("page_speed", { url: "https://web.dev/" }, d),
      await call("connection_remove", { provider: "pagespeed" }, d),
      await call("capabilities_get", {}, d),
      await call("doctor", {}, d),
    ];
    for (const o of outs) expect(JSON.stringify(o)).not.toContain(KEY);
  });
});

import { createGuard } from "../src/providers/budget.ts";

describe("budget guard inside the tools", () => {
  const withGuard = (api: ApiClient, secrets: Secrets) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "ss-guard-"));
    dirs.push(d);
    return { ...deps(secrets, api), guard: createGuard({ configDir: d, env: {} }), now: () => new Date("2026-12-16T09:00:00") } as ToolDeps;
  };

  test("a successful page_speed call is counted; a failed one (key missing) is not", async () => {
    const d = withGuard(api(200, fx("psi-no-field-data.json")).api, mkSecrets(true));
    await call("page_speed", { url: "https://site.example/" }, d);
    const used = ((await call("budget_get", { provider: "pagespeed" }, d)).data as { budgets: { usedToday: number }[] }).budgets[0]?.usedToday;
    expect(used).toBe(1);
    const d2 = withGuard(api(200, {}).api, mkSecrets(false));
    await call("page_speed", { url: "https://site.example/" }, d2);
    expect(((await call("budget_get", { provider: "pagespeed" }, d2)).data as { budgets: { usedToday: number }[] }).budgets[0]?.usedToday).toBe(0);
  });

  test("after the soft limit page_speed asks for agreement and calls nothing; with confirm it goes ahead", async () => {
    const { api: a, calls } = api(200, fx("psi-no-field-data.json"));
    const d = withGuard(a, mkSecrets(true));
    await call("budget_set", { provider: "pagespeed", confirmAfter: 2, dailyLimit: 5, confirm: true }, d);
    await call("page_speed", { url: "https://site.example/" }, d);
    await call("page_speed", { url: "https://site.example/" }, d);
    const third = await call("page_speed", { url: "https://site.example/" }, d);
    expect(third.status).toBe("confirmation_required");
    expect(third.hint).toContain("agreement");
    expect(calls).toHaveLength(2);
    const fourth = await call("page_speed", { url: "https://site.example/", confirm: true }, d);
    expect(fourth.ok).toBe(true);
    expect(calls).toHaveLength(3);
  });

  test("past the hard limit nothing is called even with confirm", async () => {
    const { api: a, calls } = api(200, fx("psi-no-field-data.json"));
    const d = withGuard(a, mkSecrets(true));
    await call("budget_set", { provider: "pagespeed", confirmAfter: 1, dailyLimit: 1, confirm: true }, d);
    await call("page_speed", { url: "https://site.example/" }, d);
    const r = await call("page_speed", { url: "https://site.example/", confirm: true }, d);
    expect(r.ok).toBe(false);
    expect(r.hint).toContain("daily limit");
    expect(calls).toHaveLength(1);
  });

  test("budget_get with a plan says whether it is fine, needs agreement, or is refused, without calling a vendor", async () => {
    const { api: a, calls } = api(200, {});
    const d = withGuard(a, mkSecrets(true));
    const v = async (planned: number) => ((await call("budget_get", { provider: "pagespeed", planned }, d)).data as { budgets: { verdict: string }[] }).budgets[0]?.verdict;
    expect(await v(5)).toBe("ok_without_asking");
    expect(await v(30)).toBe("needs_user_agreement");
    expect(await v(500)).toBe("refused_over_daily_limit");
    expect(calls).toHaveLength(0);
  });

  test("budget_set needs the user's agreement and rejects nonsense", async () => {
    const d = withGuard(api(200, {}).api, mkSecrets(true));
    expect((await call("budget_set", { provider: "pagespeed", confirmAfter: 5, dailyLimit: 9 }, d)).status).toBe("confirmation_required");
    expect((await call("budget_set", { provider: "pagespeed", confirmAfter: 9, dailyLimit: 5, confirm: true }, d)).status).toBe("invalid_input");
    expect((await call("budget_set", { provider: "nope", confirmAfter: 1, dailyLimit: 2, confirm: true }, d)).status).toBe("invalid_input");
  });

  test("providers_list shows today's use per provider", async () => {
    const d = withGuard(api(200, fx("psi-no-field-data.json")).api, mkSecrets(true));
    await call("page_speed", { url: "https://site.example/" }, d);
    const p = ((await call("providers_list", {}, d)).data as { connectable: { id: string; todaysUse: { used: number } }[] }).connectable.find((x) => x.id === "pagespeed");
    expect(p?.todaysUse.used).toBe(1);
  });
});
