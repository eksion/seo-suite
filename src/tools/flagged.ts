// Pages whose text looked like instructions aimed at an AI agent, remembered in the project folder so that a later
// audit_save in another process (CLI, a new MCP session) still reports them to the owner.
// Written only when the project folder already exists: this never creates `.seo-suite/` on its own.

import type { Store } from "../core/store.ts";

const FILE = "cache/flagged-pages.json";
const MAX_AGE_DAYS = 30;

interface Entry {
  readonly pages: readonly string[];
  readonly at: string;
}
type FlaggedFile = Record<string, Entry>;

async function load(store: Store): Promise<FlaggedFile> {
  try {
    const v = await store.readJson<FlaggedFile>(FILE);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {}; // a damaged cache file must never block an audit
  }
}

/** Replace the remembered pages of one scope. An empty list removes the entry. */
export async function rememberFlagged(store: Store, scopeKey: string, pages: readonly string[], now: Date): Promise<void> {
  if (scopeKey === "") return;
  const all = await load(store);
  if (pages.length === 0) delete all[scopeKey];
  else all[scopeKey] = { pages: pages.slice(0, 20), at: now.toISOString() };
  await store.writeText(FILE, `${JSON.stringify(all, null, 2)}\n`);
}

/** Remembered pages of every scope whose key starts with `prefix` (a host plus "/"), dropping entries older than 30 days. */
export async function recallFlagged(store: Store, hostPrefix: string, now: Date): Promise<string[]> {
  const all = await load(store);
  const out: string[] = [];
  for (const [key, e] of Object.entries(all)) {
    if (!key.startsWith(hostPrefix)) continue;
    const age = now.getTime() - Date.parse(e.at);
    if (Number.isNaN(age) || age > MAX_AGE_DAYS * 86_400_000) continue;
    out.push(...e.pages.filter((p): p is string => typeof p === "string"));
  }
  return out;
}
