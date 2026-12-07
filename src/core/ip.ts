// IP classification for SSRF protection (F2). Fails closed: anything unparseable is not public.

import { isIP } from "node:net";

export interface Address {
  readonly address: string;
  readonly family: 4 | 6;
}

const V4_BLOCKED: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8], // "this" network, unspecified
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata (169.254.169.254)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, includes broadcast
];

export function parseIPv4(s: string): readonly [number, number, number, number] | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : Number.NaN));
  if (nums.some((n) => Number.isNaN(n) || n > 255)) return null;
  return nums as unknown as readonly [number, number, number, number];
}

function v4ToInt(o: readonly [number, number, number, number]): number {
  return ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
}

function inCidr(ip: number, base: string, bits: number): boolean {
  const b = parseIPv4(base);
  if (!b) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((ip & mask) >>> 0) === ((v4ToInt(b) & mask) >>> 0);
}

export function isPublicIPv4(s: string): boolean {
  const o = parseIPv4(s);
  if (!o) return false;
  const n = v4ToInt(o);
  return !V4_BLOCKED.some(([base, bits]) => inCidr(n, base, bits));
}

/** Expand an IPv6 string to eight 16-bit groups, or null if it is not valid. */
export function parseIPv6(input: string): readonly number[] | null {
  if (input.includes("%")) return null; // zone ids: reject
  let s = input;
  if (s.includes(".")) {
    const cut = s.lastIndexOf(":");
    const v4 = parseIPv4(s.slice(cut + 1));
    if (!v4) return null;
    s = `${s.slice(0, cut + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const toGroups = (h: string): string[] => (h === "" ? [] : h.split(":"));
  const head = toGroups(halves[0] ?? "");
  const tail = halves.length === 2 ? toGroups(halves[1] ?? "") : [];
  const fillCount = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : fillCount < 1) return null;
  const groups = [...head, ...new Array<string>(halves.length === 2 ? fillCount : 0).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.map((g) => Number.parseInt(g, 16));
}

function embeddedV4(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

export function isPublicIPv6(s: string): boolean {
  const g = parseIPv6(s);
  if (!g) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (firstFiveZero && g5 === 0xffff) return isPublicIPv4(embeddedV4(g6, g7)); // IPv4-mapped
  if (firstFiveZero && g5 === 0) return false; // ::, ::1, IPv4-compatible
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPublicIPv4(embeddedV4(g6, g7)); // NAT64
  }
  if (g0 === 0x2002) return isPublicIPv4(embeddedV4(g1, g2)); // 6to4
  if (g0 === 0x2001 && g1 < 0x200) return false; // Teredo and IETF protocol assignments
  if (g0 === 0x2001 && g1 === 0xdb8) return false; // documentation
  return (g0 & 0xe000) === 0x2000; // only global unicast 2000::/3 is allowed
}

/** True only for addresses that are routable on the public internet. */
export function isPublicIp(address: string): boolean {
  const v = isIP(address);
  if (v === 4) return isPublicIPv4(address);
  if (v === 6) return isPublicIPv6(address);
  return false;
}

export function ipFamily(address: string): 4 | 6 | null {
  const v = isIP(address);
  return v === 4 || v === 6 ? v : null;
}
