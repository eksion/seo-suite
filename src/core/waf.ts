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

const SIGNATURE_STATUSES: ReadonlySet<number> = new Set([200, 202, 401, 403, 406, 429, 503]);
const SMALL_PAGE_CHARS = 30_000;

/**
 * Returns a verdict when the response is a block, a rate limit or an auth wall; null otherwise.
 * `bodySnippet` is the start of the body (a few KB is enough).
 */
export function classifyBlock(status: number, headers: HeaderBag, bodySnippet: string): BlockVerdict | null {
  const fromHeaders = vendorFromHeaders(headers);
  if (status === 429) {
    return { kind: "rate_limited", reason: "429 Too Many Requests" };
  }
  if (SIGNATURE_STATUSES.has(status)) {
    // On a 200 only trust headers or a short challenge-like page, to avoid flagging normal pages.
    const smallEnough = status !== 200 || bodySnippet.length < SMALL_PAGE_CHARS;
    const vendor = fromHeaders ?? (smallEnough ? vendorFromBody(bodySnippet) : null);
    if (vendor !== null) {
      return { kind: "blocked_by_waf", vendor, reason: `${status} with a ${vendor} challenge or block page` };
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
