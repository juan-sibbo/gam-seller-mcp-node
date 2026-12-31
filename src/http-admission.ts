export interface HttpLimits {
  postsPerMinutePerIp: number;
  postsPerMinuteGlobal: number;
  maxSessions: number;
  maxSessionsPerIp: number;
  sessionIdleMs: number;
}

export const DEFAULT_HTTP_LIMITS: Readonly<HttpLimits> = Object.freeze({
  postsPerMinutePerIp: 60,
  postsPerMinuteGlobal: 180,
  maxSessions: 32,
  maxSessionsPerIp: 8,
  sessionIdleMs: 600_000,
});

function resolveLimit(
  overrides: Partial<HttpLimits>,
  key: keyof HttpLimits
): number {
  const value =
    overrides[key] === undefined ? DEFAULT_HTTP_LIMITS[key] : overrides[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`[http] Invalid limit ${key}: ${String(value)}`);
  }
  return value;
}

export function resolveHttpLimits(
  overrides: Partial<HttpLimits> = {}
): HttpLimits {
  const resolved: HttpLimits = {
    postsPerMinutePerIp: resolveLimit(overrides, "postsPerMinutePerIp"),
    postsPerMinuteGlobal: resolveLimit(overrides, "postsPerMinuteGlobal"),
    maxSessions: resolveLimit(overrides, "maxSessions"),
    maxSessionsPerIp: resolveLimit(overrides, "maxSessionsPerIp"),
    sessionIdleMs: resolveLimit(overrides, "sessionIdleMs"),
  };

  // An implicit per-IP cap must never exceed the effective global cap.
  if (overrides.maxSessionsPerIp === undefined) {
    resolved.maxSessionsPerIp = Math.min(
      resolved.maxSessionsPerIp,
      resolved.maxSessions
    );
  } else if (resolved.maxSessionsPerIp > resolved.maxSessions) {
    throw new Error(
      `[http] Invalid limit maxSessionsPerIp: ${resolved.maxSessionsPerIp} exceeds maxSessions ${resolved.maxSessions}`
    );
  }

  if (overrides.postsPerMinutePerIp === undefined) {
    resolved.postsPerMinutePerIp = Math.min(
      resolved.postsPerMinutePerIp,
      resolved.postsPerMinuteGlobal
    );
  } else if (resolved.postsPerMinutePerIp > resolved.postsPerMinuteGlobal) {
    throw new Error(
      `[http] Invalid limit postsPerMinutePerIp: ${resolved.postsPerMinutePerIp} exceeds postsPerMinuteGlobal ${resolved.postsPerMinuteGlobal}`
    );
  }

  return resolved;
}

// Validated locally to keep this module free of network imports (egress-surface guard).
const IPV4_OCTET = /^(0|[1-9][0-9]{0,2})$/;
const IPV6_LITERAL = /^[0-9a-fA-F:.]+$/;

function isIpv4Literal(value: string): boolean {
  const octets = value.split(".");
  return (
    octets.length === 4 &&
    octets.every((octet) => IPV4_OCTET.test(octet) && Number(octet) <= 255)
  );
}

export function normalizeIp(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;

  const zoneIndex = trimmed.indexOf("%");
  const address = zoneIndex === -1 ? trimmed : trimmed.slice(0, zoneIndex);
  const hasColon = address.includes(":");

  if (!hasColon && isIpv4Literal(address)) {
    return zoneIndex === -1 ? address : undefined;
  }
  if (!hasColon || !IPV6_LITERAL.test(address)) return undefined;

  try {
    const hostname = new URL(`http://[${address}]/`).hostname;
    const canonical = hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
    if (mapped) {
      const high = parseInt(mapped[1], 16);
      const low = parseInt(mapped[2], 16);
      return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
    }
    return canonical;
  } catch {
    return undefined;
  }
}

export function clientIp(
  remote: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustedProxy?: string
): string {
  const peer = normalizeIp(remote);
  if (peer === undefined) return "unknown";

  if (trustedProxy === undefined || normalizeIp(trustedProxy) !== peer) {
    return peer;
  }
  if (forwardedFor === undefined) return peer;

  const combined = Array.isArray(forwardedFor)
    ? forwardedFor.join(",")
    : forwardedFor;
  const parts = combined.split(",");
  const forwarded = normalizeIp(parts[parts.length - 1]);
  return forwarded ?? peer;
}

export function parseAllowedOrigins(values: readonly string[]): string[] {
  const allowed: string[] = [];
  for (const value of values) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`[http] Invalid allowed origin: ${value}`);
    }
    if (url.protocol !== "https:" || url.origin !== value) {
      throw new Error(`[http] Invalid allowed origin: ${value}`);
    }
    if (!allowed.includes(value)) allowed.push(value);
  }
  return allowed;
}

export function isAllowedOrigin(
  origin: string | undefined,
  allowed: readonly string[]
): boolean {
  if (origin === undefined) return true;
  return allowed.includes(origin);
}

export type PostAdmission = "ok" | "ip_quota" | "global_quota";

const POST_QUOTA_WINDOW_MS = 60_000;

export class PostQuota {
  private readonly perIpLimit: number;
  private readonly globalLimit: number;
  private readonly clock: () => number;
  private readonly ipCounts = new Map<string, number>();
  private windowStart: number | undefined;
  private globalCount = 0;

  constructor(
    limits: Pick<HttpLimits, "postsPerMinutePerIp" | "postsPerMinuteGlobal">,
    now: () => number
  ) {
    this.perIpLimit = limits.postsPerMinutePerIp;
    this.globalLimit = limits.postsPerMinuteGlobal;
    this.clock = now;
  }

  admit(ip: string): PostAdmission {
    const current = this.clock();
    // A backwards clock jump must also open a fresh window instead of blocking.
    if (
      this.windowStart === undefined ||
      current < this.windowStart ||
      current - this.windowStart >= POST_QUOTA_WINDOW_MS
    ) {
      this.windowStart = current;
      this.ipCounts.clear();
      this.globalCount = 0;
    }

    // Both quotas are checked before mutating so rejections cost nothing.
    const used = this.ipCounts.get(ip) ?? 0;
    if (used >= this.perIpLimit) return "ip_quota";
    if (this.globalCount >= this.globalLimit) return "global_quota";

    this.ipCounts.set(ip, used + 1);
    this.globalCount += 1;
    return "ok";
  }

  get trackedIps(): number {
    return this.ipCounts.size;
  }
}
