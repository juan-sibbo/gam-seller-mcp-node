// Request-level replay guard — SEC-GATE-3 (replay/dedupe validation).
// Prevents a buyer from replaying the same client_request_id within a dedupe window.
// Combined with jti denylist (S2), covers both token-level and request-level replay.
//
// Slots are scoped to the authenticated buyer: the key is (buyer_id, client_request_id), so a
// caller can only ever consume its own ids. After expiry, the slot is pruned.
// A claimed slot is released only by a call refused before it changed any state, so the buyer can
// retry it; a call that wrote state, or failed partway, keeps its slot until the window ends.

export class ReplayGuard {
  private readonly seen: Map<string, number>; // slotKey(buyer_id, client_request_id) → expiresAt (unix ms)
  private readonly windowMs: number;

  // Default window: 15 min — aligns with domain-2 SLO and token TTL.
  // Any request replayed within this window is detected.
  constructor(windowMs = 15 * 60 * 1000) {
    this.seen = new Map();
    this.windowMs = windowMs;
  }

  // Claims the slot for this buyer's client_request_id: true on first use within the window
  // (now recorded), false on a replay. Check and record happen in one call so no caller can
  // act between them.
  claim(buyer_id: string, client_request_id: string): boolean {
    const key = slotKey(buyer_id, client_request_id);
    const now = Date.now();
    const exp = this.seen.get(key);
    if (exp !== undefined && now < exp) return false;
    this.seen.set(key, now + this.windowMs);
    return true;
  }

  // Gives a claimed slot back. Only for a call refused before it changed any state.
  release(buyer_id: string, client_request_id: string): void {
    this.seen.delete(slotKey(buyer_id, client_request_id));
  }

  // Prune expired entries.
  prune(): number {
    const now = Date.now();
    let removed = 0;
    for (const [key, exp] of this.seen) {
      if (now >= exp) {
        this.seen.delete(key);
        removed++;
      }
    }
    return removed;
  }

  size(): number {
    return this.seen.size;
  }

  getWindowMs(): number {
    return this.windowMs;
  }
}

// JSON-encoded so no (buyer_id, client_request_id) pair can collide with another across the
// field boundary.
function slotKey(buyer_id: string, client_request_id: string): string {
  return JSON.stringify([buyer_id, client_request_id]);
}
