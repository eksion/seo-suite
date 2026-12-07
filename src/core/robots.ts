// robots.txt per RFC 9309: groups, longest-match rules, Allow wins ties, Crawl-delay as a floor.

export interface RobotsRule {
  readonly allow: boolean;
  readonly path: string;
}

export interface RobotsGroup {
  readonly agents: readonly string[];
  readonly rules: readonly RobotsRule[];
  readonly crawlDelaySeconds: number | null;
}

export interface RobotsRules {
  readonly groups: readonly RobotsGroup[];
  readonly sitemaps: readonly string[];
}

/** RFC 9309 asks crawlers to parse at least 500 KiB and allows ignoring the rest. */
export const ROBOTS_MAX_BYTES = 500 * 1024;

interface MutableGroup {
  agents: string[];
  rules: RobotsRule[];
  crawlDelaySeconds: number | null;
}

export function parseRobots(text: string): RobotsRules {
  const groups: MutableGroup[] = [];
  const sitemaps: string[] = [];
  let current: MutableGroup | null = null;
  let lastWasAgent = false;

  for (const rawLine of text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    const line = (rawLine.split("#")[0] ?? "").trim();
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === "user-agent") {
      if (!lastWasAgent || current === null) {
        current = { agents: [], rules: [], crawlDelaySeconds: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (field === "sitemap") {
      if (value !== "") sitemaps.push(value);
    } else if (current !== null && (field === "allow" || field === "disallow")) {
      if (value !== "") current.rules.push({ allow: field === "allow", path: value });
    } else if (current !== null && field === "crawl-delay") {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.crawlDelaySeconds = n;
    }
  }
  return { groups, sitemaps };
}

/** Groups naming our product token are merged; otherwise the `*` groups apply (RFC 9309 section 2.2.1). */
export function groupFor(rules: RobotsRules, productToken: string): RobotsGroup {
  const token = productToken.toLowerCase();
  const pick = (name: string): RobotsGroup[] => rules.groups.filter((g) => g.agents.includes(name));
  const matched = pick(token).length > 0 ? pick(token) : pick("*");
  return {
    agents: [token],
    rules: matched.flatMap((g) => g.rules),
    crawlDelaySeconds: matched.reduce<number | null>((acc, g) => g.crawlDelaySeconds ?? acc, null),
  };
}

function patternToRegExp(pattern: string): RegExp {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const escaped = body.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}${anchored ? "$" : ""}`);
}

/** pathAndQuery is the URL path plus query string, e.g. "/a/b?x=1". */
export function isAllowed(rules: RobotsRules, productToken: string, pathAndQuery: string): boolean {
  let best: RobotsRule | null = null;
  for (const rule of groupFor(rules, productToken).rules) {
    if (!patternToRegExp(rule.path).test(pathAndQuery)) continue;
    const longer = best === null || rule.path.length > best.path.length;
    const tieAllow = best !== null && rule.path.length === best.path.length && rule.allow && !best.allow;
    if (longer || tieAllow) best = rule;
  }
  return best === null ? true : best.allow;
}

export function crawlDelayMs(rules: RobotsRules, productToken: string): number {
  const d = groupFor(rules, productToken).crawlDelaySeconds;
  return d === null ? 0 : Math.round(d * 1000);
}
