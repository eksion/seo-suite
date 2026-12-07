import { describe, expect, test } from "bun:test";
import { isPublicIp, isPublicIPv4, isPublicIPv6, parseIPv6 } from "../src/core/ip.ts";

describe("IPv4", () => {
  test.each([
    "127.0.0.1", "127.255.255.254", "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255",
    "192.168.1.1", "169.254.169.254", "169.254.0.1", "100.64.0.1", "100.127.255.255", "0.0.0.0",
    "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255", "192.0.2.1", "198.51.100.7",
    "203.0.113.9", "198.18.0.1",
  ])("blocks %s", (ip) => expect(isPublicIPv4(ip)).toBe(false));

  test.each(["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "11.0.0.1", "223.255.255.255"])(
    "allows public %s", (ip) => expect(isPublicIPv4(ip)).toBe(true),
  );

  test.each(["", "1.2.3", "1.2.3.4.5", "256.1.1.1", "01.2.3.4a", "a.b.c.d", "1.2.3.-4"])(
    "treats malformed %p as not public", (ip) => expect(isPublicIPv4(ip)).toBe(false),
  );
});

describe("IPv6", () => {
  test.each([
    "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "::ffff:7f00:1",
    "64:ff9b::7f00:1", "64:ff9b::a00:1", "2002:7f00:1::1", "2002:a9fe:a9fe::1",
    "2001:db8::1", "2001:0::1", "fd00:ec2::254",
  ])("blocks %s", (ip) => expect(isPublicIp(ip)).toBe(false));

  test.each(["2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "2a00:1450:4001::200e"])(
    "allows public %s", (ip) => expect(isPublicIp(ip)).toBe(true),
  );

  test("rejects zone identifiers and malformed text", () => {
    expect(isPublicIPv6("fe80::1%eth0")).toBe(false);
    expect(isPublicIPv6("2001::db8::1")).toBe(false);
    expect(isPublicIPv6("12345::1")).toBe(false);
    expect(isPublicIPv6("not-an-ip")).toBe(false);
  });

  test("parseIPv6 expands compressed forms and embedded IPv4", () => {
    expect(parseIPv6("::1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIPv6("::ffff:1.2.3.4")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304]);
    expect(parseIPv6("1:2:3:4:5:6:7:8")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe("isPublicIp()", () => {
  test("rejects hostnames and the non-canonical IPv4 notations the OS resolver would accept", () => {
    // Decimal, hex and octal forms are not valid dotted quads for net.isIP, so they are never "public IPs".
    for (const s of ["2130706433", "0x7f000001", "0177.0.0.1", "127.1", "localhost", "example.com"]) {
      expect(isPublicIp(s)).toBe(false);
    }
  });
});
