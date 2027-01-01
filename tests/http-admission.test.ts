import { describe, it, expect } from "vitest";
import { isIP } from "net";
import {
  DEFAULT_HTTP_LIMITS,
  PostQuota,
  clientIp,
  isAllowedOrigin,
  normalizeIp,
  parseAllowedOrigins,
  resolveHttpLimits,
  type HttpLimits,
} from "../src/http-admission.js";

const LIMITS = { postsPerMinutePerIp: 60, postsPerMinuteGlobal: 180 };

describe("PostQuota", () => {
  it("admits 60 POST per IP and the 61st gets ip_quota until the window reopens at 60_000 ms", () => {
    let t = 0;
    const now = () => t;
    const quota = new PostQuota(LIMITS, now);

    for (let i = 0; i < 60; i++) {
      expect(quota.admit("1.1.1.1")).toBe("ok");
    }
    expect(quota.admit("1.1.1.1")).toBe("ip_quota");

    t = 59_999;
    expect(quota.admit("1.1.1.1")).toBe("ip_quota");

    t = 60_000;
    expect(quota.admit("1.1.1.1")).toBe("ok");
  });

  it("exhausts the global quota after 180 POST and rejections do not grow trackedIps", () => {
    const quota = new PostQuota(LIMITS, () => 0);

    for (const ip of ["1.1.1.1", "2.2.2.2", "3.3.3.3"]) {
      for (let i = 0; i < 60; i++) {
        expect(quota.admit(ip)).toBe("ok");
      }
    }
    expect(quota.admit("4.4.4.4")).toBe("global_quota");

    for (let i = 0; i < 1000; i++) {
      const ip = `9.9.${Math.floor(i / 256)}.${i % 256}`;
      expect(quota.admit(ip)).toBe("global_quota");
    }
    expect(quota.trackedIps).toBe(3);
  });

  it("ip_quota rejections do not consume the global quota", () => {
    const quota = new PostQuota(LIMITS, () => 0);

    for (let i = 0; i < 60; i++) expect(quota.admit("1.1.1.1")).toBe("ok");
    for (let i = 0; i < 50; i++) {
      expect(quota.admit("1.1.1.1")).toBe("ip_quota");
    }
    for (let i = 0; i < 60; i++) expect(quota.admit("2.2.2.2")).toBe("ok");
    for (let i = 0; i < 60; i++) expect(quota.admit("3.3.3.3")).toBe("ok");
    expect(quota.trackedIps).toBe(3);
  });

  it("two buyers behind the same IP share the quota (30 + 30 and the next one is rejected)", () => {
    const quota = new PostQuota(LIMITS, () => 0);

    for (let i = 0; i < 30; i++) expect(quota.admit("5.5.5.5")).toBe("ok");
    for (let i = 0; i < 30; i++) expect(quota.admit("5.5.5.5")).toBe("ok");
    expect(quota.admit("5.5.5.5")).toBe("ip_quota");
  });

  it("a backwards clock opens a new window and does not block", () => {
    let t = 10_000;
    const quota = new PostQuota(
      { postsPerMinutePerIp: 1, postsPerMinuteGlobal: 1 },
      () => t
    );

    expect(quota.admit("1.1.1.1")).toBe("ok");
    expect(quota.admit("1.1.1.1")).toBe("ip_quota");

    t = 5_000;
    expect(quota.admit("1.1.1.1")).toBe("ok");

    t = 1_000;
    expect(quota.admit("2.2.2.2")).toBe("ok");
  });

  it("starts with no tracked IPs", () => {
    const quota = new PostQuota(LIMITS, () => 0);
    expect(quota.trackedIps).toBe(0);
  });
});

describe("clientIp", () => {
  it("an untrusted peer ignores X-Forwarded-For and uses the peer", () => {
    expect(clientIp("10.0.0.5", "1.1.1.1, 2.2.2.2")).toBe("10.0.0.5");
  });

  it("a trusted proxy takes the last entry of X-Forwarded-For", () => {
    expect(clientIp("10.0.0.5", "1.1.1.1, 2.2.2.2", "10.0.0.5")).toBe(
      "2.2.2.2"
    );
  });

  it("joins header arrays and takes the last entry", () => {
    expect(
      clientIp("10.0.0.5", ["1.1.1.1, 2.2.2.2", "3.3.3.3"], "10.0.0.5")
    ).toBe("3.3.3.3");
    expect(clientIp("10.0.0.5", ["1.1.1.1", "2.2.2.2"], "10.0.0.5")).toBe(
      "2.2.2.2"
    );
  });

  it("an invalid last entry returns the peer (does not look earlier)", () => {
    expect(clientIp("10.0.0.5", "1.1.1.1, not-an-ip", "10.0.0.5")).toBe(
      "10.0.0.5"
    );
    expect(clientIp("10.0.0.5", "1.1.1.1, ", "10.0.0.5")).toBe("10.0.0.5");
    expect(clientIp("10.0.0.5", "", "10.0.0.5")).toBe("10.0.0.5");
    expect(clientIp("10.0.0.5", undefined, "10.0.0.5")).toBe("10.0.0.5");
  });

  it("normalizes ::ffff: in socket and trustedProxy before comparing them", () => {
    expect(clientIp("::ffff:10.0.0.5", "2.2.2.2", "10.0.0.5")).toBe("2.2.2.2");
    expect(clientIp("10.0.0.5", "2.2.2.2", "::ffff:10.0.0.5")).toBe("2.2.2.2");
    expect(
      clientIp("::ffff:0a00:0005", "2.2.2.2", "::ffff:10.0.0.5")
    ).toBe("2.2.2.2");
  });

  it("ignores the header without trustedProxy", () => {
    expect(clientIp("10.0.0.5", "2.2.2.2")).toBe("10.0.0.5");
  });

  it("a trustedProxy different from the peer ignores the header", () => {
    expect(clientIp("10.0.0.5", "2.2.2.2", "10.0.0.9")).toBe("10.0.0.5");
  });

  it("missing or invalid remote returns unknown", () => {
    expect(clientIp(undefined, "2.2.2.2", "10.0.0.5")).toBe("unknown");
    expect(clientIp("not-an-ip", "2.2.2.2", "10.0.0.5")).toBe("unknown");
  });

  it("normalizes the IP returned from X-Forwarded-For", () => {
    expect(clientIp("10.0.0.5", "2001:DB8::1", "10.0.0.5")).toBe(
      "2001:db8::1"
    );
    expect(clientIp("10.0.0.5", "::ffff:2.2.2.2", "10.0.0.5")).toBe("2.2.2.2");
  });
});

describe("normalizeIp", () => {
  it("returns undefined when missing or not an IP literal", () => {
    expect(normalizeIp(undefined)).toBeUndefined();
    expect(normalizeIp("")).toBeUndefined();
    expect(normalizeIp("   ")).toBeUndefined();
    expect(normalizeIp("not-an-ip")).toBeUndefined();
    expect(normalizeIp("1.2.3.4:80")).toBeUndefined();
    expect(normalizeIp("example.com")).toBeUndefined();
  });

  it("trims spaces and accepts an IPv4 literal", () => {
    expect(normalizeIp("1.2.3.4")).toBe("1.2.3.4");
    expect(normalizeIp("  1.2.3.4  ")).toBe("1.2.3.4");
  });

  it("converts IPv4-mapped IPv6 to IPv4", () => {
    expect(normalizeIp("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(normalizeIp("::FFFF:1.2.3.4")).toBe("1.2.3.4");
    expect(normalizeIp("::ffff:102:304")).toBe("1.2.3.4");
    expect(normalizeIp("0:0:0:0:0:ffff:102:304")).toBe("1.2.3.4");
  });

  it("canonicalizes IPv6 to compressed lowercase form", () => {
    expect(normalizeIp("2001:DB8:0:0:0:0:0:1")).toBe("2001:db8::1");
    expect(normalizeIp("2001:db8::1")).toBe("2001:db8::1");
    expect(normalizeIp("0:0:0:0:0:0:0:1")).toBe("::1");
    expect(normalizeIp("  2001:DB8::1  ")).toBe("2001:db8::1");
  });

  it("strips the zone from an IPv6 address before canonicalizing", () => {
    expect(normalizeIp("fe80::1%eth0")).toBe("fe80::1");
    expect(normalizeIp("FE80:0:0:0:0:0:0:1%eth0")).toBe("fe80::1");
    expect(normalizeIp("1.2.3.4%eth0")).toBeUndefined();
  });

  it("agrees with net.isIP on zone-less IP literals", () => {
    const cases = [
      "0.0.0.0",
      "255.255.255.255",
      "256.1.1.1",
      "01.2.3.4",
      "1.2.3",
      "1.2.3.4.5",
      "0x7f.0.0.1",
      "2130706433",
      "1.2.3.4 5",
      "::",
      "::1",
      "1::",
      "1:2:3:4:5:6:7:8",
      "1:2:3:4:5:6:7",
      "1:2:3:4:5:6:7:8:9",
      "1::2::3",
      "12345::",
      "::ffff:1.2.3.4",
      "::ffff:256.1.1.1",
      "::1.2.3.4",
      "64:ff9b::1.2.3.4",
      "1.2.3.4::",
      "::1]",
      "[::1]",
      "::1/64",
      "::g",
      ":::",
      ":",
      "",
      "not-an-ip",
      "1.2.3.4",
      "127.0.0.1",
      "10.0.0.255",
      "1.2.3.04",
      "1.2.3.-1",
      "1.2.3.+4",
      "1..2.3",
      "1.2.3.",
      ".1.2.3",
      "1.2.3.256",
      "0000:0000:0000:0000:0000:0000:0000:0000",
      "2001:DB8::1",
      "fe80::1",
      "::ffff:102:304",
      "::ffff:0:1.2.3.4",
      "::ffff:01.2.3.4",
      "1:2:3:4:5:6:1.2.3.4",
      "1:2:3:4:5:6:7:1.2.3.4",
      "::1.2.3.256",
      "::1.2.3.4.5",
      ":::1",
      "1:::",
      "::ffff:",
      "1:2:3:4:5:6:7:8:9:10",
      "abcd::EF01",
      "00000::",
      "64:ff9b::192.0.2.33",
    ];
    expect(cases.length).toBeGreaterThanOrEqual(40);
    for (const value of cases) {
      expect(normalizeIp(value) !== undefined, value).toBe(isIP(value) !== 0);
    }
  });
});

describe("parseAllowedOrigins", () => {
  it("accepts canonical HTTPS origins and non-standard ports", () => {
    expect(
      parseAllowedOrigins([
        "https://agent.example",
        "https://agent.example:8443",
      ])
    ).toEqual(["https://agent.example", "https://agent.example:8443"]);
    expect(parseAllowedOrigins([])).toEqual([]);
  });

  it("returns a new array without duplicates", () => {
    const input = [
      "https://agent.example",
      "https://agent.example",
      "https://other.example",
    ];
    const result = parseAllowedOrigins(input);
    expect(result).not.toBe(input);
    expect(result).toEqual([
      "https://agent.example",
      "https://other.example",
    ]);
  });

  const invalid = [
    "http://agent.example",
    "https://agent.example/",
    "https://agent.example/path",
    "https://user:pass@agent.example",
    "https://Agent.Example",
    "https://agent.example:443",
    "*",
    "null",
    "",
    "not a url",
    "https://agent.example?x=1",
    "https://agent.example#frag",
    "ftp://agent.example",
  ];

  it.each(invalid)("rejects %j with the exact message", (value) => {
    expect(() => parseAllowedOrigins([value])).toThrow(
      `[http] Invalid allowed origin: ${value}`
    );
  });
});

describe("isAllowedOrigin", () => {
  const allowed = ["https://agent.example", "https://agent.example:8443"];

  it("undefined (no Origin header) is always allowed", () => {
    expect(isAllowedOrigin(undefined, allowed)).toBe(true);
    expect(isAllowedOrigin(undefined, [])).toBe(true);
  });

  it("requires an exact text match", () => {
    expect(isAllowedOrigin("https://agent.example", allowed)).toBe(true);
    expect(isAllowedOrigin("https://agent.example:8443", allowed)).toBe(true);
    expect(isAllowedOrigin("https://agent.example/", allowed)).toBe(false);
    expect(isAllowedOrigin("https://Agent.Example", allowed)).toBe(false);
    expect(isAllowedOrigin("https://other.example", allowed)).toBe(false);
  });

  it("rejects empty string and null when not in the list", () => {
    expect(isAllowedOrigin("", allowed)).toBe(false);
    expect(isAllowedOrigin("null", allowed)).toBe(false);
    expect(isAllowedOrigin("", [])).toBe(false);
    expect(isAllowedOrigin("null", [])).toBe(false);
  });

  it("with an empty list rejects any present origin", () => {
    expect(isAllowedOrigin("https://agent.example", [])).toBe(false);
  });
});

describe("resolveHttpLimits", () => {
  const defaults: HttpLimits = {
    postsPerMinutePerIp: 60,
    postsPerMinuteGlobal: 180,
    maxSessions: 32,
    maxSessionsPerIp: 8,
    sessionIdleMs: 600_000,
  };
  const keys = Object.keys(defaults) as (keyof HttpLimits)[];

  it("DEFAULT_HTTP_LIMITS has the expected values and is frozen", () => {
    expect(DEFAULT_HTTP_LIMITS).toEqual(defaults);
    expect(Object.isFrozen(DEFAULT_HTTP_LIMITS)).toBe(true);
  });

  it("with no arguments returns a new object with the defaults", () => {
    const result = resolveHttpLimits();
    expect(result).toEqual(defaults);
    expect(result).not.toBe(DEFAULT_HTTP_LIMITS);
  });

  it("treats a key with an undefined value as the default", () => {
    const result = resolveHttpLimits({ maxSessions: undefined });
    expect(result).toEqual(defaults);
  });

  it("applies all valid overrides", () => {
    expect(
      resolveHttpLimits({
        postsPerMinutePerIp: 10,
        postsPerMinuteGlobal: 20,
        maxSessions: 4,
        maxSessionsPerIp: 2,
        sessionIdleMs: 1_000,
      })
    ).toEqual({
      postsPerMinutePerIp: 10,
      postsPerMinuteGlobal: 20,
      maxSessions: 4,
      maxSessionsPerIp: 2,
      sessionIdleMs: 1_000,
    });
  });

  it("rejects values that are not safe integers >= 1 with the key in the message", () => {
    const badValues: unknown[] = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "60"];
    for (const key of keys) {
      for (const value of badValues) {
        expect(() =>
          resolveHttpLimits({ [key]: value } as Partial<HttpLimits>)
        ).toThrow(`[http] Invalid limit ${key}: ${String(value)}`);
      }
    }
  });

  it("maxSessions: 1 caps the default per-IP limit to 1", () => {
    const result = resolveHttpLimits({ maxSessions: 1 });
    expect(result.maxSessions).toBe(1);
    expect(result.maxSessionsPerIp).toBe(1);
    expect(result.postsPerMinutePerIp).toBe(60);
    expect(result.postsPerMinuteGlobal).toBe(180);
  });

  it("postsPerMinuteGlobal: 10 caps the default per-IP limit to 10", () => {
    const result = resolveHttpLimits({ postsPerMinuteGlobal: 10 });
    expect(result.postsPerMinuteGlobal).toBe(10);
    expect(result.postsPerMinutePerIp).toBe(10);
  });

  it("throws when explicit maxSessionsPerIp exceeds maxSessions", () => {
    expect(() =>
      resolveHttpLimits({ maxSessions: 4, maxSessionsPerIp: 5 })
    ).toThrow(/maxSessionsPerIp/);
    expect(() =>
      resolveHttpLimits({ maxSessions: 1, maxSessionsPerIp: 8 })
    ).toThrow(/maxSessionsPerIp/);
    expect(() => resolveHttpLimits({ maxSessionsPerIp: 40 })).toThrow(
      /maxSessionsPerIp/
    );
  });

  it("throws when explicit postsPerMinutePerIp exceeds postsPerMinuteGlobal", () => {
    expect(() =>
      resolveHttpLimits({ postsPerMinuteGlobal: 10, postsPerMinutePerIp: 11 })
    ).toThrow(/postsPerMinutePerIp/);
    expect(() => resolveHttpLimits({ postsPerMinutePerIp: 181 })).toThrow(
      /postsPerMinutePerIp/
    );
  });

  it("allows explicit per-IP limits equal to the global limit", () => {
    expect(
      resolveHttpLimits({ maxSessions: 4, maxSessionsPerIp: 4 })
    ).toMatchObject({ maxSessions: 4, maxSessionsPerIp: 4 });
    expect(
      resolveHttpLimits({
        postsPerMinuteGlobal: 10,
        postsPerMinutePerIp: 10,
      })
    ).toMatchObject({ postsPerMinuteGlobal: 10, postsPerMinutePerIp: 10 });
  });

  it("allows an explicit lower per-IP limit with default maxSessions", () => {
    const result = resolveHttpLimits({ maxSessionsPerIp: 5 });
    expect(result.maxSessions).toBe(32);
    expect(result.maxSessionsPerIp).toBe(5);
  });
});
