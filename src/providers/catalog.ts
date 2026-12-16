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
    "Use the same Google Cloud project and key as PageSpeed (one key can serve both), or make a new key.",
    "Open Library, find \"Chrome UX Report API\" and press Enable.",
    "Make sure the key is allowed to call the Chrome UX Report API.",
    "Ask your agent to start the connection and paste the key on the page that opens.",
  ],
  setupUrl: "https://console.cloud.google.com/apis/library/chromeuxreport.googleapis.com",
};

export const GSC: ProviderInfo = {
  id: "gsc",
  name: "Google Search Console",
  kind: "official",
  needs: "oauth",
  cost: "free",
  gives: "Your own site's clicks, impressions, click-through rate and average position in Google, by search phrase, page, country, device and date, for about the last 16 months. Read-only.",
  limits: "Free. Google returns the top rows only (not every phrase), hides rare phrases for privacy, and shows data only for sites your Google account can see in Search Console. New sites may show nothing for days or weeks.",
  secrets: ["client_id", "client_secret", "refresh_token"],
  setup: [
    "Make sure your site is added and verified in Google Search Console (search.google.com/search-console) with the Google account you will use here.",
    "Open Google Cloud's Personal mode page (link below) while signed in with that SAME Google account. Personal mode means only you can use this sign-in client, and Google needs no review for it.",
    "Choose or create a project, set Application type to \"Desktop app\", give it a name (for example SEO Suite), tick \"Use this client for an AI-powered agent\" if shown, accept the terms, and press Continue.",
    "Copy the Client ID and the Client secret from the box that appears. The secret is shown only once; you can also press Download JSON and keep the file private.",
    "In the same project open Library, search for \"Google Search Console API\" and press Enable.",
    "Ask your agent to start the Search Console connection. A page opens on your computer: paste the Client ID and secret there (never in the chat), then press Sign in with Google and allow read-only access.",
    "If Personal mode is not offered, or the site's Search Console access is on a different Google account, tell the agent: it will explain the longer route (a published External app).",
  ],
  // Link form taken from Google's own documentation (Workspace MCP guide, 2026-12-15). Its "apis" list is Workspace-specific, so it is left out.
  setupUrl: "https://console.cloud.google.com/auth/overview/personal?clientType=desktop&isAgent=true",
};

/** Providers implemented so far. The planned ones (Search Console, Bing, IndexNow, Common Crawl, paid adapters) are added as they are built. */
export const CATALOG: readonly ProviderInfo[] = [PAGESPEED, CRUX, GSC];

/** Known and planned, but not built yet. Listed so the user can see what exists on the roadmap; none of these can be connected today. */
export const PLANNED: readonly { readonly id: string; readonly name: string; readonly needs: "none" | "api_key" | "oauth"; readonly cost: "free" | "free_with_limits" | "paid" }[] = [
  { id: "bing_webmaster", name: "Bing Webmaster Tools", needs: "api_key", cost: "free" },
  { id: "indexnow", name: "IndexNow", needs: "api_key", cost: "free" },
  { id: "common_crawl", name: "Common Crawl", needs: "none", cost: "free" },
  { id: "dataforseo", name: "DataForSEO (keywords, SERP, backlinks)", needs: "api_key", cost: "paid" },
  { id: "ahrefs", name: "Ahrefs", needs: "api_key", cost: "paid" },
  { id: "seranking", name: "SE Ranking", needs: "api_key", cost: "paid" },
];

export const findProvider = (id: string): ProviderInfo | undefined => CATALOG.find((p) => p.id === id);
