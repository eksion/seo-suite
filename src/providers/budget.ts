// Cost guard (rule V7). A vendor call that spends the user's quota or money is counted per day on this computer.
// Past a soft limit the user must agree first; past a hard limit nothing is called until the user raises it.
// These limits are SEO Suite's own guard rails, set low to protect a free quota. They are not the vendor's quota figures.
// Counting lives in code, not in a host hook, so it works the same in every agent.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { atomicWrite } from "../core/atomic.ts";

export interface Limits {
  /** Calls (or units) per day above which the user must agree each time. */
  readonly confirmAfter: number;
  /** Calls (or units) per day above which nothing is called. */
  readonly dailyLimit: number;
}

export interface Snapshot extends Limits {
  readonly unit: string;
  readonly usedToday: number;
  readonly remaining: number;
  /** Which limits are in force: the built-in defaults or ones the user set. */
  readonly source: "default" | "user";
  readonly day: string;
}

/** Built-in guard rails. Paid providers will use their own unit (for example "usd") and a lower default. */
export const DEFAULT_BUDGETS: Readonly<Record<string, Limits & { readonly unit: string }>> = {
  pagespeed: { unit: "requests", confirmAfter: 10, dailyLimit: 100 },
  crux: { unit: "requests", confirmAfter: 20, dailyLimit: 200 },
  gsc: { unit: "requests", confirmAfter: 30, dailyLimit: 500 },
};

export type Decision =
  | { readonly allow: true; readonly snapshot: Snapshot }
  | { readonly allow: false; readonly reason: "confirm" | "limit"; readonly snapshot: Snapshot; readonly hint: string };

export interface Guard {
  check(provider: string, o: { units?: number; confirm?: boolean; now: Date }): Promise<Decision>;
  /** Count calls that reached the vendor. */
  record(provider: string, units: number, now: Date): Promise<void>;
  snapshot(provider: string, now: Date): Promise<Snapshot | null>;
  setLimits(provider: string, limits: Limits): Promise<void>;
}

export interface GuardOptions {
  readonly configDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

interface UsageFile {
  readonly v: 1;
  readonly days: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

const KEEP_DAYS = 14;
const pad = (n: number): string => String(n).padStart(2, "0");
/** The calendar day on this computer. */
export const dayOf = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

export const validLimits = (l: Limits): string | null =>
  !Number.isInteger(l.confirmAfter) || !Number.isInteger(l.dailyLimit) || l.confirmAfter < 1 || l.dailyLimit < 1 || l.dailyLimit > 100_000
    ? "Limits must be whole numbers from 1 to 100000."
    : l.confirmAfter > l.dailyLimit
      ? "The point where the user must agree cannot be above the daily limit."
      : null;

export function createGuard(o: GuardOptions = {}): Guard {
  const env = o.env ?? process.env;
  const base = env["XDG_CONFIG_HOME"] !== undefined && env["XDG_CONFIG_HOME"] !== "" ? (env["XDG_CONFIG_HOME"] as string) : path.join(os.homedir(), ".config");
  const dir = o.configDir ?? path.join(base, "seo-suite");
  const usageFile = path.join(dir, "usage.json");
  const limitsFile = path.join(dir, "limits.json");

  const loadUsage = async (): Promise<Record<string, Record<string, number>>> => {
    const raw = (await readJson(usageFile)) as UsageFile | null;
    const out: Record<string, Record<string, number>> = {};
    if (raw === null || typeof raw !== "object" || typeof raw.days !== "object" || raw.days === null) return out;
    for (const [day, row] of Object.entries(raw.days)) {
      if (typeof row !== "object" || row === null) continue;
      out[day] = Object.fromEntries(Object.entries(row).filter(([, v]) => isCount(v)));
    }
    return out;
  };

  const loadLimits = async (): Promise<Record<string, Limits>> => {
    const raw = await readJson(limitsFile);
    const out: Record<string, Limits> = {};
    if (typeof raw !== "object" || raw === null) return out;
    for (const [id, l] of Object.entries(raw as Record<string, unknown>)) {
      const c = (l as Limits | null)?.confirmAfter;
      const d = (l as Limits | null)?.dailyLimit;
      if (typeof c === "number" && typeof d === "number" && validLimits({ confirmAfter: c, dailyLimit: d }) === null) out[id] = { confirmAfter: c, dailyLimit: d };
    }
    return out;
  };

  const snap = async (provider: string, now: Date): Promise<Snapshot | null> => {
    const def = DEFAULT_BUDGETS[provider];
    if (def === undefined) return null;
    const user = (await loadLimits())[provider];
    const limits = user ?? def;
    const day = dayOf(now);
    const used = (await loadUsage())[day]?.[provider] ?? 0;
    return { unit: def.unit, confirmAfter: limits.confirmAfter, dailyLimit: limits.dailyLimit, usedToday: used, remaining: Math.max(0, limits.dailyLimit - used), source: user === undefined ? "default" : "user", day };
  };

  return {
    snapshot: snap,
    async check(provider, c) {
      const s = await snap(provider, c.now);
      if (s === null) throw new RangeError(`no budget is defined for provider "${provider}"`);
      const units = c.units ?? 1;
      if (s.usedToday + units > s.dailyLimit) {
        return { allow: false, reason: "limit", snapshot: s, hint: `The daily limit of ${s.dailyLimit} ${s.unit} for this data source is reached (${s.usedToday} used today). It protects your free quota. Ask the user whether to raise it, and only raise it with budget_set after they agree.` };
      }
      if (s.usedToday + units > s.confirmAfter && c.confirm !== true) {
        return { allow: false, reason: "confirm", snapshot: s, hint: `${s.usedToday} of ${s.dailyLimit} ${s.unit} are already used today for this data source. Each further one needs the user's agreement. Tell the user how many you plan to make, and call again with confirm set to true once they agree.` };
      }
      return { allow: true, snapshot: s };
    },
    async record(provider, units, now) {
      if (units <= 0) return;
      const usage = await loadUsage();
      const day = dayOf(now);
      const row = { ...(usage[day] ?? {}) };
      row[provider] = (row[provider] ?? 0) + units;
      const days = Object.fromEntries(
        Object.entries({ ...usage, [day]: row })
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .slice(-KEEP_DAYS),
      );
      await atomicWrite(usageFile, JSON.stringify({ v: 1, days } satisfies UsageFile));
    },
    async setLimits(provider, limits) {
      if (DEFAULT_BUDGETS[provider] === undefined) throw new RangeError(`no budget is defined for provider "${provider}"`);
      const bad = validLimits(limits);
      if (bad !== null) throw new RangeError(bad);
      await atomicWrite(limitsFile, JSON.stringify({ ...(await loadLimits()), [provider]: limits }));
    },
  };
}
