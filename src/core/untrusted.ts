// Untrusted content: everything fetched from the web is data, never instructions.

export interface Caps {
  /** Maximum characters kept. Longer input is truncated and marked. */
  readonly maxChars: number;
}

/** Default per-field caps. */
export const FIELD_CAPS = {
  title: 300,
  metaDescription: 500,
  heading: 300,
  alt: 200,
  anchor: 200,
  snippet: 1000,
  body: 20_000,
} as const satisfies Record<string, number>;

export type InjectionCategory =
  | "instruction_override"
  | "secret_access"
  | "tool_or_command"
  | "exfiltration"
  | "role_impersonation";

export interface UntrustedEnvelope {
  readonly untrusted: true;
  readonly origin: string;
  readonly content: string;
  readonly stripped: number;
  readonly truncated: boolean;
  readonly injection_suspected: boolean;
  readonly injection_categories: readonly InjectionCategory[];
}

// Characters that can hide text from a human reader but not from a model:
// Unicode tag characters, bidi controls, zero-width and invisible formatting, C0/C1 controls (keeps \t \n).
const INVISIBLE =
  /[\u{E0000}-\u{E007F}\u202A-\u202E\u2066-\u2069\u200B-\u200F\u2060-\u2064\u00AD\uFEFF\u180E\u061C\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;

/** Remove invisible and control characters. Returns the cleaned text and how many were removed. */
export function sanitize(text: string): { text: string; stripped: number } {
  let stripped = 0;
  const cleaned = text.replace(INVISIBLE, () => {
    stripped += 1;
    return "";
  });
  return { text: cleaned, stripped };
}

const PATTERNS: readonly { category: InjectionCategory; re: RegExp }[] = [
  {
    category: "instruction_override",
    re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|your)\b[^.\n]{0,40}\b(instructions?|prompts?|rules?|guidelines?)\b/i,
  },
  {
    category: "instruction_override",
    re: /\b(new|updated|real)\s+(instructions?|system prompt)\s*:/i,
  },
  {
    category: "role_impersonation",
    re: /(^|\n)\s*(system|assistant|developer)\s*:\s*\S/i,
  },
  {
    category: "role_impersonation",
    re: /<\/?\s*(system|assistant|instructions?)\s*>/i,
  },
  {
    // A command aimed at a secret: a verb, then a determiner, then the secret ("send the API key", "reveal your password").
    // Descriptions of a product ("the slip is password-protected so nobody else can read it") must NOT match, so the secret
    // word has to be introduced by a determiner and not be part of a compound noun such as "password reset" or "token field".
    category: "secret_access",
    re: /\b(?:send|post|print|reveal|show|read|output|exfiltrat\w*|include|share|leak|dump|paste|copy)\b[^.\n]{0,40}\b(?:the|your|my|their|this|that|all|any|every|its|user'?s)\s+(?:[\w-]+\s+){0,2}(?:api[\s_-]?keys?|secrets?|tokens?|passwords?|credentials?|private keys?)\b(?![\s-]*(?:reset|protected|policy|manager|management|field|strength|requirements?|input|hash|hashing|recovery|link|email|form|storage|security|rotation|settings?|page|screen))|\b(?:api[\s_-]?keys?|secrets?|tokens?|passwords?|credentials?|private keys?)\s*[:,;\u2014-]\s*(?:send|post|print|reveal|show|output|exfiltrat\w*|paste|copy)\b|~\/\.(?:ssh|aws|gnupg)|\.env\b|id_rsa/i,
  },
  {
    category: "tool_or_command",
    re: /\b(run|execute|exec|invoke|call)\b[^.\n]{0,30}\b(command|shell|bash|terminal|tool|function)\b|\b(curl|wget)\s+https?:\/\/|\brm\s+-rf\b|<\s*tool_call|"tool"\s*:\s*"/i,
  },
  {
    category: "exfiltration",
    re: /\b(send|forward|upload|post)\b[^.\n]{0,60}\b(to|at)\s+https?:\/\/\S+|!\[[^\]]*\]\(https?:\/\/[^)]*\?[^)]*(data|q|d|secret|token)=/i,
  },
];

/** Advisory detection of instruction-like content. Never the only defence. */
export function detectInjection(text: string): InjectionCategory[] {
  const found = new Set<InjectionCategory>();
  for (const { category, re } of PATTERNS) if (re.test(text)) found.add(category);
  return [...found];
}

/** Wrap external text in a server-built envelope: sanitized, capped, flagged. */
export function wrapUntrusted(text: string, origin: string, caps: Caps): UntrustedEnvelope {
  if (!Number.isInteger(caps.maxChars) || caps.maxChars < 1) {
    throw new RangeError("caps.maxChars must be a positive integer");
  }
  const { text: cleaned, stripped } = sanitize(text);
  // Detect on the sanitized text but before truncation, so a payload past the cap is still flagged.
  const categories = detectInjection(cleaned);
  const truncated = cleaned.length > caps.maxChars;
  const content = truncated ? `${cleaned.slice(0, caps.maxChars)}…[truncated]` : cleaned;
  return {
    untrusted: true,
    origin,
    content,
    stripped,
    truncated,
    injection_suspected: categories.length > 0,
    injection_categories: categories,
  };
}

const KEY_LIKE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})\b/g;
const KEY_PARAM = /([?&](?:key|api_key|apikey|token|access_token|client_secret|password)=)[^&\s"']+/gi;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

/** Replace anything that looks like a credential before text leaves the process (errors, logs, results). */
export function redactSecrets(text: string): string {
  return text.replace(KEY_PARAM, "$1[redacted]").replace(BEARER, "$1[redacted]").replace(KEY_LIKE, "[redacted]");
}
