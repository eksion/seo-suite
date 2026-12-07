import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createFetcher } from "../src/core/fetch.ts";

// Spec test 11: with a pinned IP, the certificate must still be validated against the original hostname.
const hasOpenssl = ((): boolean => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ss-tls-"));
const run = (args: string[]): void => void execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });

function issue(name: string): void {
  run(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`]);
  fs.writeFileSync(path.join(dir, `${name}.ext`), `subjectAltName=DNS:${name}`);
  run(["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.crt`, "-days", "2", "-extfile", `${name}.ext`]);
}

const servers: https.Server[] = [];
const listen = (name: string): Promise<number> =>
  new Promise((resolve) => {
    const s = https.createServer(
      { key: fs.readFileSync(path.join(dir, `${name}.key`)), cert: fs.readFileSync(path.join(dir, `${name}.crt`)) },
      (_q, res) => {
        res.setHeader("content-type", "text/html");
        res.end("<html>secure</html>");
      },
    );
    servers.push(s);
    s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port));
  });

let goodPort = 0;
let otherPort = 0;
let ca = "";

beforeAll(async () => {
  if (!hasOpenssl) return;
  run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-subj", "/CN=SS Test CA", "-days", "2"]);
  issue("good.test");
  issue("other.test");
  ca = fs.readFileSync(path.join(dir, "ca.crt"), "utf8");
  goodPort = await listen("good.test");
  otherPort = await listen("other.test");
});
afterAll(() => {
  for (const s of servers) s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const resolver = { sleep: async () => {}, resolve: async () => [{ address: "127.0.0.1", family: 4 as const }] };
const opts = (port: number, extra: { tlsCa?: string } = {}) => ({
  allowedPorts: [port],
  allowedPrivateAddresses: ["127.0.0.1"],
  minDelayMs: 0,
  respectRobots: false,
  maxRetries: 0,
  ...extra,
});

describe.skipIf(!hasOpenssl)("HTTPS with a pinned IP", () => {
  test("a valid certificate for the hostname is accepted", async () => {
    const r = await createFetcher(resolver)(`https://good.test:${goodPort}/`, opts(goodPort, { tlsCa: ca }));
    expect(r.status).toBe("ok");
    expect(r.body).toBe("<html>secure</html>");
  });

  test("a certificate for a different hostname is rejected as tls_error", async () => {
    const r = await createFetcher(resolver)(`https://good.test:${otherPort}/`, opts(otherPort, { tlsCa: ca }));
    expect(r.status).toBe("tls_error");
    expect(r.body).toBeNull();
  });

  test("a certificate from an untrusted CA is rejected as tls_error", async () => {
    const r = await createFetcher(resolver)(`https://good.test:${goodPort}/`, opts(goodPort));
    expect(r.status).toBe("tls_error");
  });
});
