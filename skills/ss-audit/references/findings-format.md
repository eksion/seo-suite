# findings.v1

Pass this document to `audit_save` as `findings`, together with a `summary`. Use the `today` value from `capabilities_get` for `date`. The tool checks the document and returns what to fix if it is invalid. Unknown fields are rejected on purpose. The tool also writes `findings.json` and the report for you.

**Short form.** After `site_crawl`, you may pass only `findings` (and `open_questions`, `coverage` if you have any). The tool fills in `schema`, `site`, `date`, `mode`, and the whole top-level `scope` from the crawl, and for a single-page finding it fills in `scope.kind`, `affected` and `examined`. It also accepts `Needs Check` or `HIGH` and writes `needs_check` or `high`. It never fills in `severity`, `effort`, `confidence`, `fix` or evidence: those are your judgement. If a document is rejected, `data.exampleFinding` shows one valid finding to copy.

```json
{
  "schema": "findings.v1",
  "site": "https://klinik-sehat.example/",
  "date": "2026-12-08",
  "mode": "sequential",
  "scope": {
    "startUrl": "https://klinik-sehat.example/",
    "pathPrefix": null,
    "pagesExamined": 42,
    "pageLimit": 50,
    "stoppedBecause": "complete"
  },
  "coverage": [
    "JavaScript rendering was not checked.",
    "Search Console is not connected, so traffic and rankings were not looked at."
  ],
  "findings": [
    {
      "id": "f-001",
      "title": "Two service pages have the same title",
      "status": "proven",
      "severity": "medium",
      "effort": "small",
      "confidence": "high",
      "scope": {
        "kind": "group_of_pages",
        "urls": ["https://klinik-sehat.example/layanan/behel", "https://klinik-sehat.example/layanan/kawat-gigi"],
        "affected": 2,
        "examined": 42
      },
      "evidence": [
        { "tool": "site_crawl", "fact": "2 of 42 examined pages have the title 'Layanan Kami'" }
      ],
      "fix": "Give each service page a title that names the service it describes.",
      "verify_step": "Run site_crawl again on the same site; duplicateTitles should be 0."
    },
    {
      "id": "f-002",
      "title": "The booking page asks Google not to index it",
      "status": "needs_check",
      "severity": "high",
      "effort": "small",
      "confidence": "medium",
      "scope": { "kind": "page", "urls": ["https://klinik-sehat.example/booking"], "affected": 1, "examined": 42 },
      "evidence": [{ "tool": "page_inspect", "fact": "robots meta contains noindex" }],
      "fix": null,
      "verify_step": "After the owner decides, run page_inspect on the page and check the robots meta.",
      "question": "Ask the owner whether the booking page is meant to appear in Google."
    },
    {
      "id": "f-003",
      "title": "Pages blocked by the site's firewall",
      "status": "not_examined",
      "severity": "info",
      "effort": "small",
      "confidence": "high",
      "scope": { "kind": "group_of_pages", "urls": ["https://klinik-sehat.example/blog/"], "affected": 0, "examined": 42 },
      "evidence": [],
      "fix": null,
      "verify_step": "Ask the owner to allow the SEO Suite crawler, then crawl again.",
      "reason": "The firewall answered with a challenge page, so these pages were not seen."
    }
  ],
  "open_questions": []
}
```

## Field rules

- `mode`: `native` if a subagent produced the findings, `sequential` if you did it yourself.
- `scope.stoppedBecause`: copy `stoppedBecause` from the crawl (`complete`, `max_pages`, `max_depth_only`).
- `findings[].status`
  - `proven` needs at least one `evidence` item and a non-null `fix`.
  - `needs_check` needs `question`.
  - `not_examined` needs `reason`.
- `scope.urls`: one to ten URLs. `affected` may not be larger than `examined`; `pagesExamined` may not be larger than `pageLimit`.
- `evidence[].tool` must be a SEO Suite tool name you actually called.
- `severity`: `high`, `medium`, `low`, `info`. `effort`: `small`, `medium`, `large`. `confidence`: `high`, `medium`, `low`.
- No scores, no extra fields.
