export interface SessionLimits {
  maxSessions: number;
  maxSessionsPerIp: number;
  sessionIdleMs: number;
}

export interface SessionReservation<T> {
  commit(id: string, transport: T): void;
  release(): void;
}

export type ReserveResult<T> =
  | { ok: true; reservation: SessionReservation<T> }
  | { ok: false; reason: "ip_limit" | "global_limit" };

interface SessionRecord<T> {
  transport: T;
  ip: string;
  lastActivity: number;
  inFlight: number;
}

type ReservationState = "pending" | "committed" | "released";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class SessionRegistry<T extends { close(): Promise<void> }> {
  private readonly limits: SessionLimits;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionRecord<T>>();
  // Pending reservations and confirmed sessions share one per-IP counter.
  private readonly ipOccupancy = new Map<string, number>();
  private pendingCount = 0;
  private closed = false;
  private closingAll: Promise<void> | null = null;

  constructor(limits: SessionLimits, now: () => number) {
    this.limits = limits;
    this.now = now;
  }

  reserve(ip: string): ReserveResult<T> {
    this.sweep();
    if (this.closed) return { ok: false, reason: "global_limit" };
    const ipCount = this.ipOccupancy.get(ip) ?? 0;
    if (ipCount >= this.limits.maxSessionsPerIp) {
      return { ok: false, reason: "ip_limit" };
    }
    if (this.sessions.size + this.pendingCount >= this.limits.maxSessions) {
      return { ok: false, reason: "global_limit" };
    }
    this.ipOccupancy.set(ip, ipCount + 1);
    this.pendingCount += 1;
    return { ok: true, reservation: this.createReservation(ip) };
  }

  get(id: string): T | undefined {
    this.sweep();
    return this.sessions.get(id)?.transport;
  }

  begin(id: string): { transport: T; end(): void } | undefined {
    this.sweep();
    const session = this.sessions.get(id);
    if (!session) return undefined;
    session.lastActivity = this.now();
    session.inFlight += 1;
    let ended = false;
    return {
      transport: session.transport,
      end: (): void => {
        if (ended) return;
        ended = true;
        if (this.sessions.get(id) !== session) return;
        session.inFlight -= 1;
        session.lastActivity = this.now();
      },
    };
  }

  remove(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    this.releaseIpSlot(session.ip);
  }

  sweep(): number {
    const current = this.now();
    const expired: Array<{ id: string; session: SessionRecord<T> }> = [];
    for (const [id, session] of this.sessions) {
      if (
        session.inFlight === 0 &&
        current - session.lastActivity >= this.limits.sessionIdleMs
      ) {
        expired.push({ id, session });
      }
    }
    if (expired.length === 0) return 0;
    // Remove every expired entry before closing so reentrant remove() from
    // transport.close() finds nothing left to free.
    for (const { id, session } of expired) {
      this.sessions.delete(id);
      this.releaseIpSlot(session.ip);
    }
    for (const { session } of expired) {
      this.closeInBackground(session.transport);
    }
    return expired.length;
  }

  closeAll(): Promise<void> {
    if (this.closingAll) return this.closingAll;
    this.closed = true;
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    this.ipOccupancy.clear();
    this.pendingCount = 0;
    const closings = sessions.map((session) => this.startClose(session.transport));
    this.closingAll = Promise.allSettled(closings).then((results) => {
      for (const result of results) {
        if (result.status === "rejected") {
          this.reportCloseFailure(result.reason);
        }
      }
    });
    return this.closingAll;
  }

  get size(): number {
    return this.sessions.size;
  }

  private createReservation(ip: string): SessionReservation<T> {
    let state: ReservationState = "pending";
    return {
      commit: (id: string, transport: T): void => {
        if (state === "committed") return;
        if (state === "released" || this.closed) {
          state = "committed";
          this.closeInBackground(transport);
          return;
        }
        state = "committed";
        this.pendingCount -= 1;
        this.sessions.set(id, {
          transport,
          ip,
          lastActivity: this.now(),
          inFlight: 0,
        });
      },
      release: (): void => {
        if (state !== "pending") return;
        state = "released";
        if (this.closed) return;
        this.pendingCount -= 1;
        this.releaseIpSlot(ip);
      },
    };
  }

  private releaseIpSlot(ip: string): void {
    const count = this.ipOccupancy.get(ip);
    if (count === undefined) return;
    if (count <= 1) this.ipOccupancy.delete(ip);
    else this.ipOccupancy.set(ip, count - 1);
  }

  private startClose(transport: T): Promise<void> {
    try {
      return Promise.resolve(transport.close());
    } catch (err) {
      return Promise.reject(err);
    }
  }

  private closeInBackground(transport: T): void {
    this.startClose(transport).catch((err) => this.reportCloseFailure(err));
  }

  private reportCloseFailure(err: unknown): void {
    process.stderr.write(`[http] session close failed: ${errorMessage(err)}\n`);
  }
}
