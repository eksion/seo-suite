import { describe, expect, test } from "bun:test";
import { bareHostname, isDowngrade, MAX_URL_LENGTH, parseSafeUrl } from "../src/core/url.ts";

const reason = (raw: string, ports?: readonly number[]) => {
  const r = parseSafeUrl(raw, ports);
  return r.ok ? "ok" : r.reason;
};

describe("parseSafeUrl()", () => {
  test("accepts ordinary http and https URLs", () => {
    expect(reason("https://example.com/a?b=1#c")).toBe("ok");
    expect(reason("http://example.com")).toBe("ok");
    expect(reason("https://sub.example.co.id:443/path")).toBe("ok");
  });

  test("rejects other schemes", () => {
    for (const u of ["file:///etc/passwd", "ftp://example.com", "gopher://x", "javascript:alert(1)", "data:text/html,hi"]) {
      expect(reason(u)).toBe("scheme");
    }
  });

  test("rejects userinfo", () => {
    expect(reason("https://user:pass@example.com/")).toBe("userinfo");
    expect(reason("https://user@example.com/")).toBe("userinfo");
  });

  test("rejects the backslash and encoded-@ confusions from claude-seo #110", () => {
    expect(reason("http://evil.com\\@127.0.0.1/")).toBe("invalid_characters");
    expect(reason("http://127.0.0.1\\.good.com/")).toBe("invalid_characters");
    // %40 in the path or query never reaches the authority, so the host stays good.com and userinfo is absent.
    const r = parseSafeUrl("http://good.com/%40127.0.0.1");
    expect(r.ok && r.url.hostname).toBe("good.com");
    expect(reason("http://127.0.0.1%2523@good.com/")).toBe("userinfo");
  });

  test("rejects whitespace, control characters and tabs/newlines smuggled into the URL", () => {
    for (const u of ["https://exa mple.com/", "https://example.com/\n", "https://exa\tmple.com", "https://example.com/\u0000"]) {
      expect(reason(u)).toBe("invalid_characters");
    }
  });

  test("ports: only 80 and 443 by default, others when allowed", () => {
    expect(reason("http://example.com:22/")).toBe("port");
    expect(reason("https://example.com:8443/")).toBe("port");
    expect(reason("https://example.com:8443/", [443, 8443])).toBe("ok");
  });

  test("rejects over-long and malformed URLs", () => {
    expect(reason(`https://example.com/${"a".repeat(MAX_URL_LENGTH)}`)).toBe("too_long");
    expect(reason("not a url")).toBe("invalid_characters");
    expect(reason("//example.com")).toBe("invalid_url");
    expect(reason("https://")).toBe("invalid_url");
  });

  test("normalizes hosts the way the fetcher will use them", () => {
    const r = parseSafeUrl("https://EXAMPLE.com./Path");
    expect(r.ok && r.url.hostname).toBe("example.com.");
    // WHATWG URL turns decimal, hex and octal IPv4 into dotted quads, which is what we then check.
    for (const u of ["http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/", "http://127.1/"]) {
      const p = parseSafeUrl(u);
      expect(p.ok && p.url.hostname).toBe("127.0.0.1");
    }
  });

  test("IPv6 literals lose their brackets for classification", () => {
    const p = parseSafeUrl("http://[::ffff:7f00:1]/");
    expect(p.ok && bareHostname(p.url)).toBe("::ffff:7f00:1");
  });
});

describe("isDowngrade()", () => {
  test("flags https to http only", () => {
    expect(isDowngrade(new URL("https://a.com"), new URL("http://a.com"))).toBe(true);
    expect(isDowngrade(new URL("http://a.com"), new URL("https://a.com"))).toBe(false);
    expect(isDowngrade(new URL("https://a.com"), new URL("https://b.com"))).toBe(false);
  });
});
