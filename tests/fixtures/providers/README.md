# Recorded provider responses

Each file is a real API response, trimmed to the fields the adapters read (the full responses are about 900 KB because of screenshots and audit detail).

- `psi-with-field-data.json`: PageSpeed Insights v5, mobile, `https://web.dev/`, recorded 2026-12-16. Has real-user data.
- `psi-no-field-data.json`: PageSpeed Insights v5, mobile, recorded 2026-12-16 for a small business site, host rewritten to `site.example`. Its `loadingExperience` holds only `initial_url`: not enough real-user data.
- `crux-origin-phone.json`, `crux-url-phone.json`, `crux-history-origin.json`: Chrome UX Report API responses for `https://web.dev`, recorded 2026-12-16, trimmed to the metrics the adapter reads.
- `crux-error-not-found.json` (a site with too little Chrome traffic, HTTP 404), `crux-error-invalid-url.json` (HTTP 400), `crux-error-api-not-enabled.json` (HTTP 403 before the API was enabled for the project): recorded.

If a provider changes its response, record a new file here and let the contract test fail loudly.

## Search Console (recorded 2026-12-16 from a real account)

`gsc-sites.json` (other properties renamed to `.example`), `gsc-total.json`, `gsc-by-page.json` (public pages of w2nstudio.com),
`gsc-by-date.json`, `gsc-genai-query-refused.json` (Google's real HTTP 400 for scope generativeAi grouped by query).
Search phrases are NOT recorded (they are the owner's private data): the query rows in `doc-shaped/` stay synthetic.
Facts the recordings showed: days without impressions come back with position 0 (meaning no data); the generative AI scope
cannot be grouped by query or searchAppearance; the top-level total has no `keys`.
