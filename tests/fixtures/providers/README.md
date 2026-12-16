# Recorded provider responses

Each file is a real API response, trimmed to the fields the adapters read (the full responses are about 900 KB because of screenshots and audit detail).

- `psi-with-field-data.json`: PageSpeed Insights v5, mobile, `https://web.dev/`, recorded 2026-12-16. Has real-user data.
- `psi-no-field-data.json`: PageSpeed Insights v5, mobile, recorded 2026-12-16 for a small business site, host rewritten to `site.example`. Its `loadingExperience` holds only `initial_url`: not enough real-user data.
- `crux-*.json`: see the file header comments in `tests/crux.test.ts` for which are recorded and which are shaped from the documentation.

If a provider changes its response, record a new file here and let the contract test fail loudly.
