import { describe, it, expect, vi, afterEach } from "vitest";
import {
  SessionRegistry,
  type SessionLimits,
  type ReserveResult,
} from "../src/http-sessions.js";

interface FakeTransport {
  closed: number;
  close(): Promise<void>;
}

function makeClock(start = 0): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function makeTransport(onClose?: () => void): FakeTransport {
  const t: FakeTransport = {
    closed: 0,
    async close() {
      t.closed += 1;
      onClose?.();
    },
  };
  return t;
}

function limits(overrides: Partial<SessionLimits> = {}): SessionLimits {
  return {
    maxSessions: 10,
    maxSessionsPerIp: 10,
    sessionIdleMs: 600_000,
    ...overrides,
  };
}

function commit(
  registry: SessionRegistry<FakeTransport>,
  id: string,
  ip: string,
  transport: FakeTransport = makeTransport()
): FakeTransport {
  const result = registry.reserve(ip);
  if (!result.ok) throw new Error(`reserve failed: ${result.reason}`);
  result.reservation.commit(id, transport);
  return transport;
}

function reserveOk<T>(result: ReserveResult<T>): Extract<ReserveResult<T>, { ok: true }> {
  if (!result.ok) throw new Error(`reserve failed: ${result.reason}`);
  return result;
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SessionRegistry — limits and reservations", () => {
  it("enforces the global cap and frees a slot on remove", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(limits({ maxSessions: 2 }), clock.now);

    commit(registry, "s1", "ip-1");
    commit(registry, "s2", "ip-2");
    expect(registry.size).toBe(2);
    expect(registry.reserve("ip-3")).toEqual({ ok: false, reason: "global_limit" });

    registry.remove("s1");
    expect(registry.size).toBe(1);

    const next = makeTransport();
    reserveOk(registry.reserve("ip-3")).reservation.commit("s3", next);
    expect(registry.size).toBe(2);
    expect(registry.reserve("ip-4")).toEqual({ ok: false, reason: "global_limit" });
  });

  it("repeated remove of the same id does not free an extra slot", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(
      limits({ maxSessions: 5, maxSessionsPerIp: 2 }),
      clock.now
    );

    commit(registry, "s1", "ip-a");
    commit(registry, "s2", "ip-a");
    registry.remove("s1");
    registry.remove("s1");

    commit(registry, "s3", "ip-a");
    expect(registry.reserve("ip-a")).toEqual({ ok: false, reason: "ip_limit" });
  });

  it("enforces the per-IP cap first and then the global cap", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(
      limits({ maxSessions: 5, maxSessionsPerIp: 1 }),
      clock.now
    );

    commit(registry, "s1", "ip-a");
    expect(registry.reserve("ip-a")).toEqual({ ok: false, reason: "ip_limit" });
    const other = makeTransport();
    reserveOk(registry.reserve("ip-b")).reservation.commit("s2", other);

    const both = new SessionRegistry<FakeTransport>(
      limits({ maxSessions: 1, maxSessionsPerIp: 1 }),
      clock.now
    );
    commit(both, "s1", "ip-a");
    expect(both.reserve("ip-a")).toEqual({ ok: false, reason: "ip_limit" });
    expect(both.reserve("ip-b")).toEqual({ ok: false, reason: "global_limit" });
  });

  it("counts pending reservations before commit and release frees them once", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(
      limits({ maxSessions: 1, maxSessionsPerIp: 1 }),
      clock.now
    );

    const first = reserveOk(registry.reserve("ip-a"));
    expect(registry.size).toBe(0);
    expect(registry.reserve("ip-b")).toEqual({ ok: false, reason: "global_limit" });
    expect(registry.reserve("ip-a")).toEqual({ ok: false, reason: "ip_limit" });

    first.reservation.release();
    first.reservation.release();

    const second = reserveOk(registry.reserve("ip-a"));
    second.reservation.release();
    const third = reserveOk(registry.reserve("ip-a"));
    third.reservation.commit("s1", makeTransport());
    expect(registry.size).toBe(1);
  });

  it("release after commit leaves the committed session untouched", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(
      limits({ maxSessions: 1, maxSessionsPerIp: 1 }),
      clock.now
    );

    const transport = makeTransport();
    const reservation = reserveOk(registry.reserve("ip-a")).reservation;
    reservation.commit("s1", transport);
    reservation.release();

    expect(registry.size).toBe(1);
    expect(registry.get("s1")).toBe(transport);
    expect(transport.closed).toBe(0);
    expect(registry.reserve("ip-b")).toEqual({ ok: false, reason: "global_limit" });
  });

  it("commit after release closes the transport and does not occupy a slot", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(
      limits({ maxSessions: 1, maxSessionsPerIp: 1 }),
      clock.now
    );

    const reservation = reserveOk(registry.reserve("ip-a")).reservation;
    reservation.release();
    const abandoned = makeTransport();
    reservation.commit("ghost", abandoned);

    expect(abandoned.closed).toBe(1);
    expect(registry.size).toBe(0);
    expect(registry.get("ghost")).toBeUndefined();

    const real = makeTransport();
    reserveOk(registry.reserve("ip-b")).reservation.commit("real", real);
    expect(registry.size).toBe(1);
  });

  it("a second commit does nothing", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(limits(), clock.now);

    const reservation = reserveOk(registry.reserve("ip-a")).reservation;
    const first = makeTransport();
    const second = makeTransport();
    reservation.commit("s1", first);
    reservation.commit("s2", second);

    expect(registry.size).toBe(1);
    expect(registry.get("s1")).toBe(first);
    expect(registry.get("s2")).toBeUndefined();
    expect(second.closed).toBe(0);
  });
});

describe("SessionRegistry — idle expiry", () => {
  it("expires at 600_000 ms, not at 599_999, and does not renew on get", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(limits(), clock.now);
    const transport = commit(registry, "s1", "ip-a");

    clock.advance(599_999);
    expect(registry.get("s1")).toBe(transport);

    clock.advance(1);
    expect(registry.get("s1")).toBeUndefined();
    expect(registry.begin("s1")).toBeUndefined();
    expect(transport.closed).toBe(1);
    expect(registry.size).toBe(0);

    const replacement = makeTransport();
    reserveOk(registry.reserve("ip-a")).reservation.commit("s2", replacement);
    expect(registry.size).toBe(1);
  });

  it("begin sweeps expired sessions itself", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(limits(), clock.now);
    const transport = commit(registry, "s1", "ip-a");

    clock.advance(600_000);
    expect(registry.begin("s1")).toBeUndefined();
    expect(transport.closed).toBe(1);
    expect(registry.size).toBe(0);
  });

  it("begin/end renews activity and counts from end", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(limits(), clock.now);
    const transport = commit(registry, "s1", "ip-a");

    clock.advance(400_000);
    const work = registry.begin("s1");
    expect(work?.transport).toBe(transport);

    clock.advance(150_000);
    work?.end();

    clock.advance(599_999);
    expect(registry.get("s1")).toBe(transport);

    clock.advance(1);
    expect(registry.get("s1")).toBeUndefined();
    expect(transport.closed).toBe(1);
  });

  it("keeps a session alive while any POST is in flight", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(limits(), clock.now);
    const transport = commit(registry, "s1", "ip-a");

    const first = registry.begin("s1");
    const second = registry.begin("s1");
    expect(first?.transport).toBe(transport);
    expect(second?.transport).toBe(transport);

    clock.advance(3_600_000);
    expect(registry.sweep()).toBe(0);
    expect(registry.get("s1")).toBe(transport);

    first?.end();
    first?.end();
    expect(registry.sweep()).toBe(0);
    expect(registry.get("s1")).toBe(transport);

    second?.end();
    clock.advance(599_999);
    expect(registry.sweep()).toBe(0);
    clock.advance(1);
    expect(registry.sweep()).toBe(1);
    expect(registry.get("s1")).toBeUndefined();
    expect(transport.closed).toBe(1);
  });
});

describe("SessionRegistry — removal and close failures", () => {
  it("sweep deletes all expired sessions, reports close failures, and continues", async () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(limits(), clock.now);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const rejecting: FakeTransport = {
      closed: 0,
      async close() {
        rejecting.closed += 1;
        throw new Error("reject boom");
      },
    };
    const throwing: FakeTransport = {
      closed: 0,
      close() {
        throwing.closed += 1;
        throw new Error("sync boom");
      },
    };
    const healthy = makeTransport();

    commit(registry, "s-reject", "ip-1", rejecting);
    commit(registry, "s-throw", "ip-2", throwing);
    commit(registry, "s-ok", "ip-3", healthy);

    clock.advance(600_000);
    expect(registry.sweep()).toBe(3);
    expect(registry.size).toBe(0);
    expect(rejecting.closed).toBe(1);
    expect(throwing.closed).toBe(1);
    expect(healthy.closed).toBe(1);

    await flushMicrotasks();
    const messages = stderr.mock.calls.map((call) => String(call[0]));
    expect(messages).toHaveLength(2);
    expect(messages).toContain("[http] session close failed: reject boom\n");
    expect(messages).toContain("[http] session close failed: sync boom\n");
  });

  it("reentrant remove from close does not double-free slots or drop other sessions", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(
      limits({ maxSessions: 5, maxSessionsPerIp: 1 }),
      clock.now
    );

    const reentrant: FakeTransport = {
      closed: 0,
      async close() {
        reentrant.closed += 1;
        registry.remove("s1");
      },
    };
    commit(registry, "s1", "ip-a", reentrant);
    clock.advance(400_000);
    const other = commit(registry, "s2", "ip-b");

    clock.advance(200_000);
    expect(registry.sweep()).toBe(1);
    expect(reentrant.closed).toBe(1);
    expect(registry.size).toBe(1);
    expect(registry.get("s2")).toBe(other);

    const fresh = makeTransport();
    reserveOk(registry.reserve("ip-a")).reservation.commit("s3", fresh);
    expect(registry.reserve("ip-a")).toEqual({ ok: false, reason: "ip_limit" });
  });

  it("end after removal is harmless", () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(limits(), clock.now);
    commit(registry, "s1", "ip-a");

    const work = registry.begin("s1");
    expect(work).toBeDefined();
    registry.remove("s1");
    expect(() => work?.end()).not.toThrow();
    expect(registry.size).toBe(0);
  });
});

describe("SessionRegistry — closeAll", () => {
  it("closes all transports in parallel, awaits them, and rejects later reserves", async () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(limits(), clock.now);
    const releases: Array<() => void> = [];
    function gatedTransport(): FakeTransport {
      const t: FakeTransport = {
        closed: 0,
        close() {
          t.closed += 1;
          return new Promise<void>((resolve) => releases.push(resolve));
        },
      };
      return t;
    }

    const t1 = gatedTransport();
    const t2 = gatedTransport();
    commit(registry, "s1", "ip-a", t1);
    commit(registry, "s2", "ip-b", t2);

    let resolved = false;
    const closing = registry.closeAll().then(() => {
      resolved = true;
    });
    expect(t1.closed).toBe(1);
    expect(t2.closed).toBe(1);
    expect(releases).toHaveLength(2);
    expect(resolved).toBe(false);

    for (const release of releases) release();
    await closing;
    expect(resolved).toBe(true);
    expect(registry.size).toBe(0);
    expect(registry.reserve("ip-c")).toEqual({ ok: false, reason: "global_limit" });

    await registry.closeAll();
    expect(t1.closed).toBe(1);
    expect(t2.closed).toBe(1);
  });

  it("late commit of a pending reservation closes its transport and reports failures", async () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(limits(), clock.now);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const pending = reserveOk(registry.reserve("ip-a")).reservation;
    const rejecting: FakeTransport = {
      closed: 0,
      async close() {
        rejecting.closed += 1;
        throw new Error("late boom");
      },
    };

    await registry.closeAll();
    pending.commit("late", rejecting);

    expect(rejecting.closed).toBe(1);
    expect(registry.size).toBe(0);
    await flushMicrotasks();
    expect(stderr.mock.calls.map((call) => String(call[0]))).toContain(
      "[http] session close failed: late boom\n"
    );
  });

  it("reports close failures during closeAll and still resolves", async () => {
    const clock = makeClock();
    const registry = new SessionRegistry<FakeTransport>(limits(), clock.now);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const rejecting: FakeTransport = {
      closed: 0,
      async close() {
        rejecting.closed += 1;
        throw new Error("closeAll boom");
      },
    };
    const healthy = makeTransport();
    commit(registry, "s1", "ip-a", rejecting);
    commit(registry, "s2", "ip-b", healthy);

    await expect(registry.closeAll()).resolves.toBeUndefined();
    expect(rejecting.closed).toBe(1);
    expect(healthy.closed).toBe(1);
    expect(registry.size).toBe(0);
    expect(stderr.mock.calls.map((call) => String(call[0]))).toContain(
      "[http] session close failed: closeAll boom\n"
    );
  });
});
