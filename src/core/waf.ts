// Classify responses that mean "we were blocked", not "the site is broken" (H1).
// A block must never be reported as a defect of the audited site.

export type BlockVerdict =
  | { readonly kind: "blocked_by_waf"; readonly vendor: string | null; readonly reason: string }
  | { readonly kind: "rate_limited"; readonly reason: string }
  | { readonly kind: "auth_required"; readonly reason: string };

export type HeaderBag = Readonly<Record<string, string | readonly string[] | undefined>>;

const first = (h: HeaderBag, name: string): string => {
  const v = h[name];
  return (Array.isArray(v) ? v[0] : (v as string | undefined)) ?? "";
};

interface BodySignature {
  readonly vendor: string;
  readonly re: RegExp;
}

// Strong, vendor-specific markers only, so a page that merely talks about Cloudflare is not flagged.
const BODY_SIGNATURES: readonly BodySignature[] = [
  { vendor: "cloudflare", re: /<title>\s*Just a moment\.\.\.\s*<\/title>|\/cdn-cgi\/challenge-platform\/|cf-browser-verification|Attention Required! \| Cloudflare/i },
  { vendor: "imperva", re: /_Incapsula_Resource|Incapsula incident ID/i },
  { vendor: "akamai", re: /Reference #\d+\.[0-9a-f.]+|errors\.edgesuite\.net/i },
  { vendor: "sucuri", re: /Sucuri Website Firewall|sucuri\.net\/privacy/i },
  { vendor: "datadome", re: /captcha-delivery\.com|datadome/i },
  { vendor: "perimeterx", re: /px-captcha|perimeterx|human security/i },
  { vendor: "aws_waf", re: /AwsWafIntegration|aws-waf-token/i },
];

function vendorFromHeaders(h: HeaderBag): string | null {
  if (first(h, "cf-mitigated") !== "") return "cloudflare";
  if (first(h, "x-sucuri-id") !== "" || first(h, "x-sucuri-block") !== "") return "sucuri";
  if (first(h, "x-amzn-waf-action") !== "") return "aws_waf";
  if (first(h, "x-datadome") !== "" || first(h, "x-datadome-response") !== "") return "datadome";
  if (first(h, "x-iinfo") !== "" && first(h, "x-cdn").toLowerCase().includes("imperva")) return "imperva";
  return null;
}

function vendorFromBody(body: string): string | null {
  return BODY_SIGNATURES.find((s) => s.re.test(body))?.vendor ?? null;
}

// Home-made or unknown bot shields serve a tiny "checking your browser" page and let JavaScript set a cookie and reload.
// No vendor name is needed, but ONE signal is not enough: a real page may have such a title. Two independent signals are required.
const CHALLENGE_TITLE = /<title>[^<]{0,60}(?:checking your browser|just a moment|verify(?:ing)? (?:you are|that you are|you\u2019re) (?:a )?human|one moment|please wait|ddos protection|security check|attention required)[^<]{0,60}<\/title>/i;
const CHALLENGE_SIGNALS: readonly RegExp[] = [
  /enable javascript(?: and cookies)?\b/i, // asks the visitor to turn on JavaScript or cookies
  /document\.cookie\s*=[\s\S]{0,400}location\.reload|location\.reload[\s\S]{0,400}document\.cookie\s*=/i, // sets a cookie, then reloads
  /<meta[^>]+name=["']robots["'][^>]+content=["'][^"']*noindex/i, // a challenge page that hides itself from search
];
/** A small interstitial that asks the visitor to prove it is a browser. Needs the title AND at least one more signal. */
export function looksLikeChallengePage(body: string): boolean {
  return CHALLENGE_TITLE.test(body) && CHALLENGE_SIGNALS.some((re) => re.test(body));
}

const SIGNATURE_STATUSES: ReadonlySet<number> = new Set([200, 202, 401, 403, 406, 429, 503]);
/** A challenge or block page is small. A page bigger than this is real content, whatever strings it contains. */
const SMALL_PAGE_BYTES = 30_000;

/**
 * Returns a verdict when the response is a block, a rate limit or an auth wall; null otherwise.
 * `bodySnippet` is the start of the body (a few KB is enough). `totalBytes` is the full size of the body; it defaults to the
 * snippet's length, which is only right when the caller passed the whole body.
 */
export function classifyBlock(status: number, headers: HeaderBag, bodySnippet: string, totalBytes: number = bodySnippet.length): BlockVerdict | null {
  const fromHeaders = vendorFromHeaders(headers);
  if (status === 429) {
    return { kind: "rate_limited", reason: "429 Too Many Requests" };
  }
  if (SIGNATURE_STATUSES.has(status)) {
    // On a 200 only trust headers or a short challenge-like page, to avoid flagging normal pages.
    const smallEnough = status !== 200 || totalBytes < SMALL_PAGE_BYTES;
    const vendor = fromHeaders ?? (smallEnough ? vendorFromBody(bodySnippet) : null);
    if (vendor !== null) {
      return { kind: "blocked_by_waf", vendor, reason: `${status} with a ${vendor} challenge or block page` };
    }
    if (totalBytes < SMALL_PAGE_BYTES && looksLikeChallengePage(bodySnippet)) {
      return { kind: "blocked_by_waf", vendor: null, reason: `${status} with a "checking your browser" page (a bot check; the site's real page was not served)` };
    }
  }
  if (status === 401) return { kind: "auth_required", reason: "401 Unauthorized" };
  if (status === 403) {
    return {
      kind: "blocked_by_waf",
      vendor: null,
      reason: "403 Forbidden without a known WAF signature; cannot tell whether the site blocks crawlers or the page is restricted",
    };
  }
  return null;
}
