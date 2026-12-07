import { describe, expect, test } from "bun:test";
import { classifyBlock } from "../src/core/waf.ts";

const CF_PAGE = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script></body></html>';

describe("classifyBlock()", () => {
  test("a Cloudflare challenge page on 403 is a WAF block, never a site defect", () => {
    const v = classifyBlock(403, {}, CF_PAGE);
    expect(v).toMatchObject({ kind: "blocked_by_waf", vendor: "cloudflare" });
  });

  test("a Cloudflare challenge served with HTTP 200 is still a block", () => {
    expect(classifyBlock(200, {}, CF_PAGE)).toMatchObject({ kind: "blocked_by_waf", vendor: "cloudflare" });
  });

  test("the cf-mitigated header is enough", () => {
    expect(classifyBlock(403, { "cf-mitigated": "challenge" }, "")).toMatchObject({ vendor: "cloudflare" });
  });

  test("other vendors are recognised from headers and bodies", () => {
    expect(classifyBlock(403, { "x-sucuri-id": "123" }, "")).toMatchObject({ vendor: "sucuri" });
    expect(classifyBlock(403, {}, "Request unsuccessful. Incapsula incident ID: 123-456")).toMatchObject({ vendor: "imperva" });
    expect(classifyBlock(403, { "x-amzn-waf-action": "block" }, "")).toMatchObject({ vendor: "aws_waf" });
  });

  test("429 is a rate limit, not a block verdict", () => {
    expect(classifyBlock(429, {}, "")).toEqual({ kind: "rate_limited", reason: "429 Too Many Requests" });
  });

  test("401 means authentication is required", () => {
    expect(classifyBlock(401, {}, "")).toMatchObject({ kind: "auth_required" });
  });

  test("a bare 403 cannot be called a defect: it is reported as not examinable", () => {
    const v = classifyBlock(403, {}, "Forbidden");
    expect(v).toMatchObject({ kind: "blocked_by_waf", vendor: null });
    expect(v?.reason).toContain("cannot tell");
  });

  test("normal pages are not flagged, even when they talk about WAFs", () => {
    const article = `<html><head><title>How Cloudflare works</title></head><body>${"Cloudflare is a CDN and WAF. ".repeat(40)}</body></html>`;
    expect(classifyBlock(200, {}, article)).toBeNull();
    expect(classifyBlock(404, {}, "Not found")).toBeNull();
    expect(classifyBlock(500, {}, "Server error")).toBeNull();
  });

  test("a large 200 page that merely contains a signature string is not flagged", () => {
    const big = `${"<p>content</p>".repeat(5000)}<script src="/cdn-cgi/challenge-platform/x"></script>`;
    expect(classifyBlock(200, {}, big)).toBeNull();
  });

  test("array-valued headers are handled", () => {
    expect(classifyBlock(403, { "cf-mitigated": ["challenge"] }, "")).toMatchObject({ vendor: "cloudflare" });
  });
});
