// The list of data providers SEO Suite knows about, active or not. The user sees this list so a paid or keyed provider
// is never invisible: it shows what it needs, what it costs, and whether it is connected.

import type { ProviderInfo } from "./types.ts";

export const PAGESPEED: ProviderInfo = {
  id: "pagespeed",
  name: "Google PageSpeed Insights",
  kind: "official",
  needs: "api_key",
  cost: "free_with_limits",
  gives: "A speed and quality test of one page (Lighthouse, run by Google), plus real-visitor data from Chrome when Google has enough of it.",
  limits: "Free. Without your own key Google's shared quota is used up, so a key is needed in practice. Google documents a daily quota per project; see the Google Cloud console for yours.",
  secrets: ["api_key"],
  setup: [
    "Open the Google Cloud console and create or pick a project (a free Google account is enough; no payment card is needed for this API).",
    "Open Library, find \"PageSpeed Insights API\" and press Enable.",
    "Open Credentials, press Create credentials, choose API key, and copy it.",
    "Restrict the key to the PageSpeed Insights API (and the Chrome UX Report API if you also want real-visitor history).",
    "Ask your agent to start the connection: it opens a small page on your own computer where you paste the key. Never paste a key into the chat.",
  ],
  setupUrl: "https://console.cloud.google.com/apis/credentials",
};

/** Defined, not yet in the catalog: its adapter is not built. Added to CATALOG when it is. */
export const CRUX: ProviderInfo = {
  id: "crux",
  name: "Chrome UX Report (real-visitor data)",
  kind: "official",
  needs: "api_key",
  cost: "free_with_limits",
  gives: "How real Chrome visitors experienced a page or a whole site over the last 28 days, and a history of up to about 40 weekly periods.",
  limits: "Free, 150 queries per minute per Google Cloud project (Google's documentation). Only pages and sites with enough Chrome traffic have data; small sites often have none.",
  secrets: ["api_key"],
  setup: [
    "Use the same Google Cloud project and key as PageSpeed, or make a new key.",
    "Open Library, find \"Chrome UX Report API\" and press Enable.",
    "Make sure the key is allowed to call the Chrome UX Report API.",
    "Ask your agent to start the connection and paste the key on the page that opens.",
  ],
  setupUrl: "https://console.cloud.google.com/apis/library/chromeuxreport.googleapis.com",
};

/** Providers implemented so far. The planned ones (Search Console, Bing, IndexNow, Common Crawl, paid adapters) are added as they are built. */
export const CATALOG: readonly ProviderInfo[] = [PAGESPEED];

/** Known and planned, but not built yet. Listed so the user can see what exists on the roadmap; none of these can be connected today. */
export const PLANNED: readonly { readonly id: string; readonly name: string; readonly needs: "none" | "api_key" | "oauth"; readonly cost: "free" | "free_with_limits" | "paid" }[] = [
  { id: "crux", name: "Chrome UX Report (real-visitor history)", needs: "api_key", cost: "free_with_limits" },
  { id: "gsc", name: "Google Search Console", needs: "oauth", cost: "free" },
  { id: "bing_webmaster", name: "Bing Webmaster Tools", needs: "api_key", cost: "free" },
  { id: "indexnow", name: "IndexNow", needs: "api_key", cost: "free" },
  { id: "common_crawl", name: "Common Crawl", needs: "none", cost: "free" },
  { id: "dataforseo", name: "DataForSEO (keywords, SERP, backlinks)", needs: "api_key", cost: "paid" },
  { id: "ahrefs", name: "Ahrefs", needs: "api_key", cost: "paid" },
  { id: "seranking", name: "SE Ranking", needs: "api_key", cost: "paid" },
];

export const findProvider = (id: string): ProviderInfo | undefined => CATALOG.find((p) => p.id === id);
