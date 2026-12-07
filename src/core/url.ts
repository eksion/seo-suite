// URL parsing for the fetcher (F1). Parse once with the WHATWG URL class and use only that result.

import { isIP } from "node:net";

export type UrlRejection =
  | "too_long"
  | "invalid_characters"
  | "invalid_url"
  | "scheme"
  | "userinfo"
  | "port"
  | "host";

export type ParsedUrl =
  | { readonly ok: true; readonly url: URL }
  | { readonly ok: false; readonly reason: UrlRejection; readonly message: string };

export const MAX_URL_LENGTH = 2048;
export const DEFAULT_ALLOWED_PORTS: readonly number[] = [80, 443];

// Backslashes, whitespace and control characters are where URL parsers disagree with each other.
const FORBIDDEN_RAW = /[\\\u0000-\u0020\u007f-\u009f]/;
const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$/;

const reject = (reason: UrlRejection, message: string): ParsedUrl => ({ ok: false, reason, message });

/** Hostname without the brackets WHATWG URL keeps around IPv6 literals. */
export function bareHostname(url: URL): string {
  const h = url.hostname.toLowerCase();
  return h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
}

export function parseSafeUrl(raw: string, allowedPorts: readonly number[] = DEFAULT_ALLOWED_PORTS): ParsedUrl {
  if (raw.length > MAX_URL_LENGTH) return reject("too_long", `URL is longer than ${MAX_URL_LENGTH} characters`);
  if (FORBIDDEN_RAW.test(raw)) {
    return reject("invalid_characters", "URL contains backslashes, whitespace or control characters");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return reject("invalid_url", "not a valid absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return reject("scheme", `scheme "${url.protocol}" is not allowed; only http and https`);
  }
  if (url.username !== "" || url.password !== "") return reject("userinfo", "credentials in the URL are not allowed");
  const defaultPort = url.protocol === "https:" ? 443 : 80;
  const port = url.port === "" ? defaultPort : Number(url.port);
  if (!allowedPorts.includes(port)) return reject("port", `port ${port} is not allowed`);
  const host = bareHostname(url);
  if (host === "" || (isIP(host) === 0 && !HOSTNAME.test(host))) {
    return reject("host", "hostname contains unexpected characters");
  }
  return { ok: true, url };
}

/** https to http is a downgrade; the fetcher rejects it unless the caller allows it (F4). */
export function isDowngrade(from: URL, to: URL): boolean {
  return from.protocol === "https:" && to.protocol === "http:";
}

export function originOf(url: URL): string {
  return url.origin;
}
