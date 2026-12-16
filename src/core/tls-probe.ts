// Real TLS probe for the transport checks. It connects to ONE address that the caller already validated as public,
// so the SSRF rules of the fetcher also hold here: the hostname is never resolved a second time.
// ONE handshake that does not abort on a bad certificate, so the dates and protocol can still be read; trust and host
// name are judged from what Node reports. Nothing is ever sent after the handshake.

import dns from "node:dns/promises";
import tls from "node:tls";
import { isPublicIp } from "./ip.ts";
import type { TlsProbe, TlsProbeResult } from "./transport.ts";

export interface TlsProbeDeps {
  /** Resolve a host to ONE public address (the same resolver and public-IP rule the fetcher uses). Null when none is public. */
  readonly resolvePublic: (host: string) => Promise<{ address: string; family: 4 | 6 } | null>;
  readonly timeoutMs?: number;
  /** Port to connect to. Defaults to 443; tests use a local server. */
  readonly port?: number;
  /** Extra CA certificate (PEM), for tests only. */
  readonly ca?: string;
}

interface Handshake {
  /** Node's authorization error code, e.g. CERT_HAS_EXPIRED, or null when the chain is trusted. */
  readonly authError: string | null;
  readonly hostMismatch: boolean;
  readonly protocol: string | null;
  readonly notBefore: number | null;
  readonly notAfter: number | null;
}

/** One handshake. Resolves with what was seen, or null when the connection could not be made. */
function handshake(host: string, address: string, port: number, timeoutMs: number, ca?: string): Promise<Handshake | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: Handshake | null, s?: tls.TLSSocket): void => {
      if (done) return;
      done = true;
      s?.destroy();
      resolve(v);
    };
    const socket = tls.connect({ host: address, port, servername: host, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"], ...(ca === undefined ? {} : { ca: [...tls.rootCertificates, ca] }) }, () => {
      const cert = socket.getPeerCertificate();
      const err = socket.authorizationError ? String(socket.authorizationError) : null;
      const hostError = hostnameError(cert, host);
      const empty = cert === null || Object.keys(cert).length === 0;
      finish(
        {
          authError: err,
          hostMismatch: hostError !== null,
          protocol: socket.getProtocol(),
          notBefore: empty ? null : Date.parse(cert.valid_from),
          notAfter: empty ? null : Date.parse(cert.valid_to),
        },
        socket,
      );
    });
    socket.setTimeout(timeoutMs, () => finish(null, socket));
    socket.once("error", () => finish(null, socket));
  });
}

function hostnameError(cert: tls.PeerCertificate, host: string): string | null {
  try {
    return tls.checkServerIdentity(host, cert) === undefined ? null : "ERR_TLS_CERT_ALTNAME_INVALID";
  } catch {
    return "ERR_TLS_CERT_ALTNAME_INVALID";
  }
}

const DATE_ERRORS: ReadonlySet<string> = new Set(["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "ERR_TLS_CERT_EXPIRED"]);
const NAME_ERRORS: ReadonlySet<string> = new Set(["ERR_TLS_CERT_ALTNAME_INVALID", "HOSTNAME_MISMATCH"]);
const finite = (n: number | null): number | null => (n === null || Number.isNaN(n) ? null : n);

export function createTlsProbe(deps: TlsProbeDeps): TlsProbe {
  const timeoutMs = deps.timeoutMs ?? 10_000;
  return async (host: string): Promise<TlsProbeResult> => {
    const addr = await deps.resolvePublic(host).catch(() => null);
    if (addr === null) return { kind: "unavailable" };
    const checked = await handshake(host, addr.address, deps.port ?? 443, timeoutMs, deps.ca);
    if (checked === null) return { kind: "failed" };
    // Expiry and "not yet valid" have their own findings, so they must not also count as an untrusted chain.
    const chainBroken = checked.authError !== null && !DATE_ERRORS.has(checked.authError) && !NAME_ERRORS.has(checked.authError);
    return {
      kind: "ok",
      protocol: checked.protocol,
      notBefore: finite(checked.notBefore),
      notAfter: finite(checked.notAfter),
      hostnameMatches: !checked.hostMismatch,
      chainTrusted: !chainBroken,
    };
  };
}

/** The resolver the real probe uses: the first PUBLIC address of the host, or null. Private and loopback answers are never connected to. */
export async function resolveFirstPublic(host: string): Promise<{ address: string; family: 4 | 6 } | null> {
  const rows = await dns.lookup(host, { all: true, verbatim: true });
  const hit = rows.find((r) => (r.family === 4 || r.family === 6) && isPublicIp(r.address));
  return hit === undefined ? null : { address: hit.address, family: hit.family as 4 | 6 };
}

/** The probe tools use when none is injected. */
export const defaultTlsProbe: TlsProbe = createTlsProbe({ resolvePublic: resolveFirstPublic });
