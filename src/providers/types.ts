// The shared shape of every data provider. See specs/core-providers.md (rules V1-V7).
// An adapter turns one vendor API into Evidence-bearing results and honest statuses. Skills never name endpoints or vendors' tool names.

import type { Evidence } from "../core/evidence.ts";

export type ProviderStatus =
  | "ready"
  | "setup_required"
  | "reconnect_required"
  | "quota_limited"
  | "property_access_missing"
  | "unavailable";

export type ProviderNeeds = "none" | "api_key" | "oauth";
export type ProviderKind = "official" | "unofficial";
export type ProviderCost = "free" | "free_with_limits" | "paid";

/** What a user sees in the catalog: a provider can be listed and known to exist without being active. */
export interface ProviderInfo {
  readonly id: string;
  readonly name: string;
  readonly kind: ProviderKind;
  readonly needs: ProviderNeeds;
  readonly cost: ProviderCost;
  /** One plain sentence: what this provider gives that nothing else here does. */
  readonly gives: string;
  /** Plain sentence on cost and limits, with the source of the figure. */
  readonly limits: string;
  /** Secret names this provider stores (never values). */
  readonly secrets: readonly string[];
  /** Short setup steps for the owner, in order. The agent reads these to the user; the wizard shows them. */
  readonly setup: readonly string[];
  /** Where the user creates the key or grants access. A documentation or console page, never a secret. */
  readonly setupUrl: string | null;
}

export interface StatusReport {
  readonly status: ProviderStatus;
  /** A plain sentence for the user. Never contains a secret. */
  readonly hint: string;
}

/** Failure classes an adapter reports instead of throwing. */
export type CallFailure =
  | "setup_required"
  | "key_invalid"
  | "api_not_enabled"
  | "quota_limited"
  | "not_found"
  | "property_access_missing"
  | "unavailable"
  | "invalid_input";

export type CallOutcome<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly failure: CallFailure; readonly hint: string };

/** A number the provider returned, always with its provenance. */
export type Measured = Evidence<number>;
