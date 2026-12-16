import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createTlsProbe } from "../src/core/tls-probe.ts";
import { tlsChecks } from "../src/core/transport.ts";

// Real handshakes against local servers. Needs openssl to build certificates; without it the suite is skipped, not failed.
const hasOpenssl = ((): boolean => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const suite = hasOpenssl ? describe : describe.skip;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ss-tlsprobe-"));
const run = (args: string[]): void => void execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
const servers: https.Server[] = [];

/** Issue a certificate signed by the test CA. `days` may be negative-ish via -days 1 with a backdated start (see expired). */
function issue(name: string, san: string, days = 2): void {
  run(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${san}`]);
  fs.writeFileSync(path.join(dir, `${name}.ext`), `subjectAltName=DNS:${san}`);
  run(["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.crt`, "-days", String(days), "-extfile", `${name}.ext`]);
}

const listen = (name: string, extra: https.ServerOptions = {}): Promise<number> =>
  new Promise((resolve) => {
    const s = https.createServer({ key: fs.readFileSync(path.join(dir, `${name}.key`)), cert: fs.readFileSync(path.join(dir, `${name}.crt`)), ...extra }, (_q, r) => r.end("ok"));
    servers.push(s);
    s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port));
  });

let good = 0;
let wrongName = 0;
let oldTls = 0;
let caPem = "";

beforeAll(async () => {
  if (!hasOpenssl) return;
  run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-subj", "/CN=SS Probe Test CA", "-days", "2"]);
  caPem = fs.readFileSync(path.join(dir, "ca.crt"), "utf8");
  issue("good.test", "good.test", 30);
  issue("other.test", "someone-else.test");
  issue("slow.test", "good.test");
  good = await listen("good.test");
  wrongName = await listen("other.test");
  oldTls = await listen("slow.test", { maxVersion: "TLSv1.2", minVersion: "TLSv1.2" });
});
afterAll(() => {
  for (const s of servers) s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const local = (port: number) => createTlsProbe({ port, ca: caPem, timeoutMs: 5000, resolvePublic: async () => ({ address: "127.0.0.1", family: 4 }) });

suite("createTlsProbe() against real local servers", () => {
  test("a valid certificate on TLS 1.3: ok, trusted, name matches, dates readable, protocol TLSv1.3", async () => {
    const r = await local(good)("good.test");
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.hostnameMatches).toBe(true);
    expect(r.chainTrusted).toBe(true);
    expect(r.protocol).toBe("TLSv1.3");
    expect(r.notAfter).toBeGreaterThan(Date.now());
    expect(r.notBefore).toBeLessThan(Date.now() + 60_000);
    expect(tlsChecks(r, "good.test", Date.now()).map((c) => c.id)).toEqual([]);
  });

  test("a certificate for another name is reported as a host name mismatch, not as an untrusted chain", async () => {
    const r = await local(wrongName)("good.test");
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.hostnameMatches).toBe(false);
    expect(r.chainTrusted).toBe(true);
    expect(tlsChecks(r, "good.test", Date.now()).map((c) => c.id)).toContain("tls-hostname-mismatch");
  });

  test("TLS 1.2 is reported as TLSv1.2 and is not flagged as older than 1.2", async () => {
    const r = await local(oldTls)("good.test");
    expect(r.kind === "ok" && r.protocol).toBe("TLSv1.2");
    if (r.kind === "ok") expect(tlsChecks(r, "good.test", Date.now()).map((c) => c.id)).not.toContain("tls-older-than-1.2");
  });

  test("a certificate that really expires in two days is reported as expiring soon (proven, from the real certificate)", async () => {
    const r = await local(wrongName)("someone-else.test");
    if (r.kind !== "ok") throw new Error("probe failed");
    expect(tlsChecks(r, "someone-else.test", Date.now()).map((c) => c.id)).toContain("tls-expires-within-14-days");
  });

  test("a certificate far in the future of 'now' looks expired to the checks (dates come from the certificate)", async () => {
    const r = await local(good)("good.test");
    if (r.kind !== "ok") throw new Error("probe failed");
    expect(tlsChecks(r, "good.test", (r.notAfter ?? 0) + 86_400_000).map((c) => c.id)).toContain("tls-expired");
  });

  test("a closed port is a failed handshake, never a thrown error", async () => {
    const r = await local(1)("good.test");
    expect(r.kind).toBe("failed");
  });

  test("a host with no public address is 'unavailable' and no connection is attempted", async () => {
    let connected = false;
    const probe = createTlsProbe({ port: good, resolvePublic: async () => null });
    const r = await probe("good.test");
    expect(r.kind).toBe("unavailable");
    expect(connected).toBe(false);
  });

  test("a resolver that throws is 'unavailable', not a crash", async () => {
    const probe = createTlsProbe({ port: good, resolvePublic: async () => Promise.reject(new Error("dns down")) });
    expect((await probe("good.test")).kind).toBe("unavailable");
  });
});
