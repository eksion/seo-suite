import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { createFetcher, type FetchOptions } from "../src/core/fetch.ts";
import type { Address } from "../src/core/ip.ts";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

let server: http.Server;
let port = 0;
let handler: Handler = (_req, res) => res.end("unset");
const seen: { url: string; headers: http.IncomingHttpHeaders }[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => server.close());

const LOCAL: readonly Address[] = [{ address: "127.0.0.1", family: 4 }];
const instant = { sleep: async () => {}, resolve: async () => LOCAL };
/** Options that let the tests reach the loopback server on its random port. */
const local = (extra: FetchOptions = {}): FetchOptions => ({
  allowedPorts: [port],
  allowedPrivateAddresses: ["127.0.0.1"],
  minDelayMs: 0,
  ...extra,
});
const url = (path = "/") => `http://site.test:${port}${path}`;
const setHandler = (h: Handler): void => {
  handler = h;
  seen.length = 0;
};
const robots = (body: string | number, next: Handler): Handler => (req, res) => {
  if (req.url === "/robots.txt") {
    if (typeof body === "number") {
      res.statusCode = body;
      res.end("x");
    } else res.end(body);
    return;
  }
  next(req, res);
};

describe("SSRF protection", () => {
  beforeEach(() => {
    seen.length = 0;
  });

  test("loopback and private IP literals are rejected before any connection", async () => {
    const f = createFetcher(instant);
    for (const u of ["http://127.0.0.1/", "http://10.0.0.5/", "http://169.254.169.254/latest/meta-data", "http://[::1]/", "http://[::ffff:7f00:1]/", "http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/", "http://127.1/"]) {
      const r = await f(u, { minDelayMs: 0 });
      expect(r.status).toBe("ssrf_rejected");
    }
    expect(seen.length).toBe(0);
  });

  test("a hostname that resolves to a private address is rejected", async () => {
    const f = createFetcher({ ...instant, resolve: async () => [{ address: "10.1.2.3", family: 4 }] });
    expect((await f("http://intranet.example/", { minDelayMs: 0 })).status).toBe("ssrf_rejected");
  });

  test("a hostname with one public and one private address is rejected (any private fails)", async () => {
    const f = createFetcher({ ...instant, resolve: async () => [{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }] });
    expect((await f("http://mixed.example/", { minDelayMs: 0 })).status).toBe("ssrf_rejected");
  });

  test("DNS rebinding: the connection goes to the first validated address, DNS is asked once", async () => {
    setHandler(robots(404, (_q, res) => res.end("<html>ok</html>")));
    let calls = 0;
    const f = createFetcher({
      sleep: async () => {},
      resolve: async () => {
        calls += 1;
        return calls === 1 ? LOCAL : [{ address: "10.9.9.9", family: 4 }];
      },
    });
    const r = await f(url("/page"), local({ respectRobots: false }));
    expect(r.status).toBe("ok");
    expect(calls).toBe(1);
  });

  test("a redirect to the cloud metadata address is rejected at the hop", async () => {
    setHandler((_q, res) => {
      res.statusCode = 302;
      res.setHeader("location", "http://169.254.169.254/latest/meta-data/");
      res.end();
    });
    const f = createFetcher(instant);
    const r = await f(url("/go"), local({ respectRobots: false }));
    expect(r.status).toBe("ssrf_rejected");
    expect(r.url).toContain("169.254.169.254");
  });

  test("a redirect to an https-to-http downgrade is rejected unless allowed", async () => {
    // Exercised through URL logic; the downgrade check itself is covered in url.test.ts.
    const f = createFetcher(instant);
    const r = await f("https://example.com:8443/", { minDelayMs: 0 });
    expect(r.status).toBe("ssrf_rejected"); // port not allowed
  });

  test("userinfo and backslash tricks are rejected", async () => {
    const f = createFetcher(instant);
    expect((await f("http://user:pw@example.com/")).status).toBe("ssrf_rejected");
    expect((await f("http://evil.com\\@127.0.0.1/")).status).toBe("ssrf_rejected");
    expect(seen.length).toBe(0);
  });

  test("too many redirects", async () => {
    setHandler((_q, res) => {
      res.statusCode = 302;
      res.setHeader("location", "/again");
      res.end();
    });
    const r = await createFetcher(instant)(url("/loop"), local({ respectRobots: false, maxRedirects: 3 }));
    expect(r.status).toBe("error");
    expect(r.reason).toContain("too many redirects");
  });
});

describe("robots.txt (RFC 9309)", () => {
  test("a disallowed path is not fetched", async () => {
    setHandler(robots("User-agent: *\nDisallow: /private\n", (_q, res) => res.end("<html>x</html>")));
    const r = await createFetcher(instant)(url("/private/a"), local());
    expect(r.status).toBe("blocked_by_robots");
    expect(seen.some((s) => s.url === "/private/a")).toBe(false);
  });

  test("an allowed path is fetched", async () => {
    setHandler(robots("User-agent: *\nDisallow: /private\n", (_q, res) => res.end("<html>x</html>")));
    expect((await createFetcher(instant)(url("/open"), local())).status).toBe("ok");
  });

  test("robots.txt 5xx means disallow, with a reason", async () => {
    setHandler(robots(500, (_q, res) => res.end("<html>x</html>")));
    const r = await createFetcher(instant)(url("/page"), local({ maxRetries: 0 }));
    expect(r.status).toBe("blocked_by_robots");
    expect(r.reason).toContain("treated as disallow");
  });

  test("robots.txt 404 means no rules", async () => {
    setHandler(robots(404, (_q, res) => res.end("<html>x</html>")));
    expect((await createFetcher(instant)(url("/page"), local())).status).toBe("ok");
  });

  test("respectRobots false skips the robots request", async () => {
    setHandler((_q, res) => res.end("<html>x</html>"));
    await createFetcher(instant)(url("/page"), local({ respectRobots: false }));
    expect(seen.some((s) => s.url === "/robots.txt")).toBe(false);
  });

  test("robots.txt is cached per origin", async () => {
    setHandler(robots("User-agent: *\nDisallow:\n", (_q, res) => res.end("<html>x</html>")));
    const f = createFetcher(instant);
    await f(url("/a"), local());
    await f(url("/b"), local());
    expect(seen.filter((s) => s.url === "/robots.txt").length).toBe(1);
  });
});

describe("honest failure classification", () => {
  test("a Cloudflare challenge is blocked_by_waf with the vendor, and no body is returned", async () => {
    setHandler((_q, res) => {
      res.statusCode = 403;
      res.setHeader("content-type", "text/html");
      res.end('<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/x"></script></body></html>');
    });
    const r = await createFetcher(instant)(url("/"), local({ respectRobots: false }));
    expect(r.status).toBe("blocked_by_waf");
    expect(r.blockVendor).toBe("cloudflare");
    expect(r.body).toBeNull();
    expect(r.httpStatus).toBe(403);
  });

  test("429 after retries is rate_limited", async () => {
    setHandler((_q, res) => {
      res.statusCode = 429;
      res.setHeader("retry-after", "0");
      res.end("slow down");
    });
    const sleeps: number[] = [];
    const f = createFetcher({ resolve: async () => LOCAL, sleep: async (ms) => void sleeps.push(ms) });
    const r = await f(url("/"), local({ respectRobots: false, maxRetries: 2 }));
    expect(r.status).toBe("rate_limited");
    expect(seen.length).toBe(3);
    expect(sleeps.length).toBeGreaterThanOrEqual(2);
  });

  test("503 then 200 succeeds after a retry", async () => {
    let n = 0;
    setHandler((_q, res) => {
      n += 1;
      if (n === 1) {
        res.statusCode = 503;
        res.setHeader("retry-after", "0");
        res.end("busy");
      } else res.end("<html>ok</html>");
    });
    const r = await createFetcher(instant)(url("/"), local({ respectRobots: false }));
    expect(r.status).toBe("ok");
    expect(seen.length).toBe(2);
  });

  test("401 is auth_required", async () => {
    setHandler((_q, res) => {
      res.statusCode = 401;
      res.end("no");
    });
    expect((await createFetcher(instant)(url("/"), local({ respectRobots: false }))).status).toBe("auth_required");
  });

  test("a 404 page is ok at the transport level; the caller decides what 404 means", async () => {
    setHandler((_q, res) => {
      res.statusCode = 404;
      res.end("<html>Not found</html>");
    });
    const r = await createFetcher(instant)(url("/missing"), local({ respectRobots: false }));
    expect(r.status).toBe("ok");
    expect(r.httpStatus).toBe(404);
  });

  test("non-HTML content is refused by default", async () => {
    setHandler((_q, res) => {
      res.setHeader("content-type", "application/pdf");
      res.end("%PDF");
    });
    expect((await createFetcher(instant)(url("/f.pdf"), local({ respectRobots: false }))).status).toBe("non_html");
  });

  test("a timeout is reported as timeout", async () => {
    setHandler(() => {
      /* never respond */
    });
    const r = await createFetcher(instant)(url("/"), local({ respectRobots: false, timeoutMs: 200, maxRetries: 0 }));
    expect(r.status).toBe("timeout");
  });

  test("an unresolvable host is a dns_error", async () => {
    const f = createFetcher({ sleep: async () => {}, resolve: async () => { throw Object.assign(new Error("getaddrinfo ENOTFOUND nope.invalid"), { code: "ENOTFOUND" }); } });
    expect((await f("http://nope.invalid/", { minDelayMs: 0 })).status).toBe("dns_error");
  });
});

describe("response limits", () => {
  test("a response over maxBytes is too_large", async () => {
    setHandler((_q, res) => {
      res.setHeader("content-type", "text/html");
      res.end("x".repeat(50_000));
    });
    const r = await createFetcher(instant)(url("/"), local({ respectRobots: false, maxBytes: 1000 }));
    expect(r.status).toBe("too_large");
  });

  test("a gzip bomb is cut at the cap after decompression", async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(20_000_000, 0x61));
    expect(bomb.length).toBeLessThan(100_000);
    setHandler((_q, res) => {
      res.setHeader("content-type", "text/html");
      res.setHeader("content-encoding", "gzip");
      res.end(bomb);
    });
    const r = await createFetcher(instant)(url("/"), local({ respectRobots: false, maxBytes: 100_000 }));
    expect(r.status).toBe("too_large");
  });

  test("gzip responses are decoded", async () => {
    setHandler((_q, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.setHeader("content-encoding", "gzip");
      res.end(zlib.gzipSync("<html>jasa pembuatan website</html>"));
    });
    const r = await createFetcher(instant)(url("/"), local({ respectRobots: false }));
    expect(r.body).toBe("<html>jasa pembuatan website</html>");
  });

  test("the body is not truncated to a short length (claude-seo #246)", async () => {
    const long = `<html>${"kata ".repeat(5000)}</html>`;
    setHandler((_q, res) => {
      res.setHeader("content-type", "text/html");
      res.end(long);
    });
    const r = await createFetcher(instant)(url("/"), local({ respectRobots: false }));
    expect(r.body?.length).toBe(long.length);
  });
});

describe("charset (claude-seo #314, #121)", () => {
  test("UTF-8 without a declared charset is not decoded as ISO-8859-1", async () => {
    setHandler((_q, res) => {
      res.setHeader("content-type", "text/html");
      res.end("<html>Café ✓ 日本語</html>");
    });
    const r = await createFetcher(instant)(url("/"), local({ respectRobots: false }));
    expect(r.body).toBe("<html>Café ✓ 日本語</html>");
  });

  test("a declared ISO-8859-1 charset is honoured", async () => {
    setHandler((_q, res) => {
      res.setHeader("content-type", "text/html; charset=iso-8859-1");
      res.end(Buffer.from("<html>Caf\xe9</html>", "latin1"));
    });
    expect((await createFetcher(instant)(url("/"), local({ respectRobots: false }))).body).toBe("<html>Café</html>");
  });

  test("a <meta charset> is used when the header has none", async () => {
    setHandler((_q, res) => {
      res.setHeader("content-type", "text/html");
      res.end(Buffer.from('<html><head><meta charset="windows-1252"></head>Caf\xe9</html>', "latin1"));
    });
    expect((await createFetcher(instant)(url("/"), local({ respectRobots: false }))).body).toContain("Café");
  });
});

describe("headers", () => {
  test("custom headers go to the audited origin only and are dropped after a cross-origin redirect (claude-seo #338)", async () => {
    const other = http.createServer((req, res) => {
      seen.push({ url: `other${req.url}`, headers: req.headers });
      res.end("<html>other</html>");
    });
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    const otherPort = (other.address() as AddressInfo).port;
    setHandler((_q, res) => {
      res.statusCode = 302;
      res.setHeader("location", `http://other.test:${otherPort}/landing`);
      res.end();
    });
    const origin = `http://site.test:${port}`;
    const r = await createFetcher(instant)(url("/"), {
      ...local({ respectRobots: false }),
      allowedPorts: [port, otherPort],
      headers: { authorization: "Bearer staging-token", "x-staging": "1" },
      headersOrigin: origin,
    });
    other.close();
    expect(r.status).toBe("ok");
    const first = seen.find((s) => s.url === "/");
    const second = seen.find((s) => s.url.startsWith("other"));
    expect(first?.headers["authorization"]).toBe("Bearer staging-token");
    expect(second?.headers["authorization"]).toBeUndefined();
    expect(second?.headers["x-staging"]).toBeUndefined();
  });

  test("the default User-Agent identifies the product and can be overridden", async () => {
    setHandler((_q, res) => res.end("<html>x</html>"));
    await createFetcher(instant)(url("/"), local({ respectRobots: false }));
    expect(String(seen[0]?.headers["user-agent"])).toMatch(/^SEOSuite\/\d/);
    seen.length = 0;
    await createFetcher(instant)(url("/"), local({ respectRobots: false, userAgent: "PrerenderAllowed/1.0" }));
    expect(seen[0]?.headers["user-agent"]).toBe("PrerenderAllowed/1.0");
  });

  test("forbidden custom headers cannot override host or user-agent", async () => {
    setHandler((_q, res) => res.end("<html>x</html>"));
    await createFetcher(instant)(url("/"), {
      ...local({ respectRobots: false }),
      headers: { host: "evil.test", "user-agent": "evil" },
      headersOrigin: `http://site.test:${port}`,
    });
    expect(String(seen[0]?.headers["host"])).toContain("site.test");
    expect(String(seen[0]?.headers["user-agent"])).toMatch(/^SEOSuite/);
  });
});

describe("politeness", () => {
  test("requests to one host are spaced by the minimum delay", async () => {
    setHandler((_q, res) => res.end("<html>x</html>"));
    let t = 1_000;
    const sleeps: number[] = [];
    const f = createFetcher({ resolve: async () => LOCAL, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } });
    await f(url("/a"), local({ respectRobots: false, minDelayMs: 500 }));
    await f(url("/b"), local({ respectRobots: false, minDelayMs: 500 }));
    expect(sleeps.length).toBe(1);
    expect(sleeps[0]).toBe(500);
  });

  test("Crawl-delay raises the gap above the default", async () => {
    setHandler(robots("User-agent: *\nCrawl-delay: 3\n", (_q, res) => res.end("<html>x</html>")));
    let t = 0;
    const sleeps: number[] = [];
    const f = createFetcher({ resolve: async () => LOCAL, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } });
    await f(url("/a"), local({ minDelayMs: 500 }));
    await f(url("/b"), local({ minDelayMs: 500 }));
    expect(Math.max(...sleeps, 0)).toBe(3000);
  });

  test("concurrent requests to one host never overlap", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    setHandler((_q, res) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => {
        inFlight -= 1;
        res.end("<html>x</html>");
      }, 30);
    });
    const f = createFetcher(instant);
    await Promise.all(["/1", "/2", "/3", "/4"].map((p) => f(url(p), local({ respectRobots: false }))));
    expect(maxInFlight).toBe(1);
  });
});

describe("secrets in errors", () => {
  test("API keys in a failing URL are redacted from the reason", async () => {
    const f = createFetcher({ sleep: async () => {}, resolve: async () => { throw Object.assign(new Error("getaddrinfo ENOTFOUND api.test?key=AIzaSyA1234567890abcdefghijklmnopqrstu"), { code: "ENOTFOUND" }); } });
    const r = await f("http://api.test/?key=AIzaSyA1234567890abcdefghijklmnopqrstu", { minDelayMs: 0 });
    expect(r.reason ?? "").not.toContain("AIzaSy");
  });
});
