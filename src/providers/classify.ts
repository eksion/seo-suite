// One place that turns a vendor's error answer into a failure class and a fixed, safe hint.
// Hints are fixed wording: vendor error text is never echoed (it can carry project numbers or echo input).

import { googleErrorReason, type ApiResponse } from "./http.ts";
import type { CallFailure } from "./types.ts";

export interface Classified {
  readonly failure: CallFailure;
  readonly hint: string;
}

/** `product` is the plain name used in the hint, for example "PageSpeed Insights". */
export function classifyGoogleError(res: ApiResponse, product: string): Classified {
  if (res.failure === "timeout") return { failure: "unavailable", hint: `${product} did not answer in time. Try again in a minute.` };
  if (res.failure === "network") return { failure: "unavailable", hint: `${product} could not be reached from this machine. Check the internet connection.` };
  if (res.failure === "too_large") return { failure: "unavailable", hint: `${product} sent an answer that is too large to read.` };
  const reason = googleErrorReason(res.json);
  if (reason === "API_KEY_INVALID" || reason === "API_KEY_EXPIRED") return { failure: "key_invalid", hint: `Google did not accept the ${product} key. Run \`ss connect\` again and paste a fresh key.` };
  if (res.status === 429) return { failure: "quota_limited", hint: `${product} says the daily or per-minute quota is used up. Wait, or check the quota page of your Google Cloud project.` };
  if (res.status === 403 || reason === "SERVICE_DISABLED" || reason === "API_KEY_SERVICE_BLOCKED" || reason === "ACCESS_DENIED") {
    return { failure: "api_not_enabled", hint: `The key is valid but ${product} is not allowed for it. In the Google Cloud console, enable that API for the project and make sure the key's restrictions allow it.` };
  }
  if (res.status === 404) return { failure: "not_found", hint: `${product} has no data for this address.` };
  if (res.status === 400) return { failure: "invalid_input", hint: `${product} rejected the request. Check the address is a full http(s) URL.` };
  return { failure: "unavailable", hint: `${product} answered with an error (HTTP ${res.status}). Try again later.` };
}
