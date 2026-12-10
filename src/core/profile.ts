// The project profile (`profile.md`) is plain Markdown that people and agents can read. Six fixed `##` sections hold
// the facts every skill needs. Code reads them back so a skill never has to guess the owner's language or market.
// Pure functions: no I/O.

export const PROFILE_SECTIONS = ["Offer", "Buyers", "Market", "Language", "Conversion", "Avoid"] as const;
export type ProfileSection = (typeof PROFILE_SECTIONS)[number];

/** Sections a profile must have for "setup is done" (spec: offer, market, language, conversion). */
export const REQUIRED_SECTIONS: readonly ProfileSection[] = ["Offer", "Market", "Language", "Conversion"];

/** Words that mean "not filled in". A section holding only these counts as missing. */
const EMPTY = /^(?:[-*]?\s*)?(?:tbd|todo|unknown|n\/a|none yet|\?+|-+|belum ada|tidak tahu)\.?$/i;

export interface ParsedProfile {
  /** Text under each recognised `##` heading, trimmed. A heading with no usable text is absent. */
  readonly sections: Readonly<Partial<Record<ProfileSection, string>>>;
  /** Required sections that are absent or empty. */
  readonly missing: readonly ProfileSection[];
  /** Language code taken from the Language section (`id`, `en`, ...), or null when it cannot be read as one. */
  readonly language: string | null;
}

const NAMES: ReadonlyMap<string, ProfileSection> = new Map(PROFILE_SECTIONS.map((s) => [s.toLowerCase(), s]));

/** "Indonesian", "Bahasa Indonesia", "id" -> "id"; "English", "en" -> "en"; anything else -> null (never guess). */
export function languageCodeOf(text: string): string | null {
  const t = text.toLowerCase();
  const id = /\b(?:indonesian|bahasa indonesia|bahasa)\b|^\s*id\b/.test(t);
  const en = /\benglish\b|^\s*en\b/.test(t);
  if (id && !en) return "id";
  if (en && !id) return "en";
  return null;
}

export function parseProfile(markdown: string): ParsedProfile {
  const sections: Partial<Record<ProfileSection, string>> = {};
  let current: ProfileSection | null = null;
  let buf: string[] = [];
  const flush = (): void => {
    if (current === null) return;
    const text = buf.join("\n").trim();
    if (text !== "" && !text.split("\n").every((l) => EMPTY.test(l.trim()) || l.trim() === "")) sections[current] = text;
  };
  for (const line of markdown.split(/\r?\n/)) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h !== null) {
      flush();
      current = NAMES.get((h[1] ?? "").toLowerCase()) ?? null;
      buf = [];
    } else if (current !== null) buf.push(line);
  }
  flush();
  const missing = REQUIRED_SECTIONS.filter((s) => sections[s] === undefined);
  return { sections, missing, language: sections.Language === undefined ? null : languageCodeOf(sections.Language) };
}

/** A blank profile to start from. */
export const PROFILE_TEMPLATE = PROFILE_SECTIONS.map((s) => `## ${s}\n`).join("\n");
