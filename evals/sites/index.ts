// Fixture sites by name. Pick one with SS_EVAL_SITE (default: klinik).
import type { AnswerKey } from "../score.ts";
import * as klinik from "./klinik.ts";
import * as toko from "./toko.ts";

export interface Site {
  readonly HOST: string;
  readonly routes: Readonly<Record<string, { readonly status?: number; readonly headers?: Readonly<Record<string, string>>; readonly type?: string; readonly body: string }>>;
  readonly answerKey: AnswerKey;
}

export const sites: Readonly<Record<string, Site>> = { klinik, toko };

export const siteName = (): string => process.env["SS_EVAL_SITE"] ?? "klinik";

export function currentSite(): Site {
  const s = sites[siteName()];
  if (s === undefined) throw new Error(`Unknown SS_EVAL_SITE "${siteName()}". Choose one of: ${Object.keys(sites).join(", ")}`);
  return s;
}
