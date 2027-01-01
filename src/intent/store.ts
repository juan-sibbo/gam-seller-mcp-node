import { randomUUID } from "crypto";
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "fs";
import { dirname } from "path";
import { dataPath } from "../config/paths.js";
import { DurabilityHealth } from "../durability.js";
import { assertStateOwned } from "../state-guard.js";

// File-backed store of buyer commitments — v0.5 Bloque B (plan-core-v04 §3).
// An Intent records that an AUTHENTICATED buyer expressed firm intent over a product
// at its current firm price, with a TTL. It is NOT a GAM order nor a real inventory
// hold (SOFT_LOCK_* is deferred to Tier 2) — it is the A′-compatible handoff artifact
// the classic rails pick up.
//
// Per-buyer boundary (hard rule): an intent is write-your-own + read-your-own state.
// get() is buyer-scoped, so a buyer can never read or affect another buyer's intent —
// this is the store-level enforcement of the cross_buyer_state denylist (policy/types.ts).

export type IntentStatus = "active" | "expired" | "revoked";

export interface Intent {
  intent_id: string;
  buyer_id: string;
  family_id: string;
  period: string;
  firm_price: number;
  currency: string;
  status: IntentStatus;
  created_at: string; // ISO 8601
  expires_at: string; // ISO 8601
}

export interface CreateIntentInput {
  buyer_id: string;
  family_id: string;
  period: string;
  firm_price: number;
  currency: string;
  // ISO 8601 instant the underlying firm price goes stale. The intent must NOT outlive
  // the offer it pins, so expires_at is capped at this instant (fail-closed on staleness).
  price_valid_until: string;
  now?: Date; // injectable for testing
}

// Default commitment lifetime — aligns with the replay window and buyer token TTL.
// The effective expiry is min(now + this, price_valid_until): an intent can never
// outlive the firm price it commits to.
export const DEFAULT_INTENT_TTL_MS = 15 * 60 * 1000;

// On-disk shape. Only live (active) intents are ever held in memory — revoke/expiry evict —
// so the persisted set is exactly the active set, and a reload restores every revocable
// commitment. Terminal events already live in the ledger (the record of record).
interface IntentStoreFile {
  intents: Intent[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isParseableDate(v: unknown): v is string {
  return typeof v === "string" && !Number.isNaN(Date.parse(v));
}

function isIntentStatus(v: unknown): v is IntentStatus {
  return v === "active" || v === "expired" || v === "revoked";
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

function corruptIntentStore(path: string, reason: string): Error {
  return new Error(
    `[intent] Corrupt intent store at ${path} — refusing to start (fail-closed). Cause: ${reason}`
  );
}

function parseIntents(raw: string, path: string): Intent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw corruptIntentStore(path, "invalid JSON");
  }
  if (!isRecord(parsed)) throw corruptIntentStore(path, "not an object");
  if (!Array.isArray(parsed.intents)) {
    throw corruptIntentStore(path, "intents is not an array");
  }
  const intents: Intent[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < parsed.intents.length; i++) {
    const v = parsed.intents[i];
    if (!isRecord(v)) throw corruptIntentStore(path, `intents[${i}] must be an object`);
    const intent_id = v.intent_id;
    const buyer_id = v.buyer_id;
    const family_id = v.family_id;
    const period = v.period;
    const currency = v.currency;
    const firm_price = v.firm_price;
    const status = v.status;
    const created_at = v.created_at;
    const expires_at = v.expires_at;
    if (!isNonEmptyString(intent_id)) {
      throw corruptIntentStore(path, `intents[${i}].intent_id must be a non-empty string`);
    }
    if (!isNonEmptyString(buyer_id)) {
      throw corruptIntentStore(path, `intents[${i}].buyer_id must be a non-empty string`);
    }
    if (!isNonEmptyString(family_id)) {
      throw corruptIntentStore(path, `intents[${i}].family_id must be a non-empty string`);
    }
    if (!isNonEmptyString(period)) {
      throw corruptIntentStore(path, `intents[${i}].period must be a non-empty string`);
    }
    if (!isNonEmptyString(currency)) {
      throw corruptIntentStore(path, `intents[${i}].currency must be a non-empty string`);
    }
    if (typeof firm_price !== "number" || !Number.isFinite(firm_price) || firm_price < 0) {
      throw corruptIntentStore(path, `intents[${i}].firm_price must be a finite number >= 0`);
    }
    if (!isIntentStatus(status)) {
      throw corruptIntentStore(path, `intents[${i}].status is invalid`);
    }
    if (!isParseableDate(created_at)) {
      throw corruptIntentStore(path, `intents[${i}].created_at must be a parseable date`);
    }
    if (!isParseableDate(expires_at)) {
      throw corruptIntentStore(path, `intents[${i}].expires_at must be a parseable date`);
    }
    if (seen.has(intent_id)) {
      throw corruptIntentStore(path, `intents[${i}].intent_id is duplicated`);
    }
    seen.add(intent_id);
    intents.push({
      intent_id,
      buyer_id,
      family_id,
      period,
      firm_price,
      currency,
      status,
      created_at,
      expires_at,
    });
  }
  return intents;
}

export class IntentStore {
  private readonly byId = new Map<string, Intent>();
  private readonly ttlMs: number;
  private readonly persistPath: string | null;
  private readonly durability = new DurabilityHealth("intent", "intent store");

  // persistPath: when set, active intents are file-backed and survive a restart (issue #50 —
  // a v0.7 revoke_intent handle is only durable if the state behind it is). null → in-memory
  // only (tests / dev without a data dir), same opt-in shape as the denylist.
  constructor(ttlMs: number = DEFAULT_INTENT_TTL_MS, persistPath: string | null = null) {
    this.ttlMs = ttlMs;
    this.persistPath = persistPath;
    if (persistPath) {
      this.load();
    }
  }

  create(input: CreateIntentInput): Intent {
    const now = input.now ?? new Date();
    // Cap the TTL at the firm price's own validity — never commit past a stale offer.
    const ttlExpiry = now.getTime() + this.ttlMs;
    const priceExpiry = Date.parse(input.price_valid_until);
    const expiresAt = new Date(Math.min(ttlExpiry, priceExpiry));

    const intent: Intent = {
      intent_id: randomUUID(),
      buyer_id: input.buyer_id,
      family_id: input.family_id,
      period: input.period,
      firm_price: input.firm_price,
      currency: input.currency,
      status: "active",
      created_at: now.toISOString(),
      expires_at: expiresAt.toISOString(),
    };
    this.byId.set(intent.intent_id, intent);
    this.save();
    return intent;
  }

  // Buyer-scoped read. Returns the intent ONLY if it belongs to the asking buyer —
  // a cross-buyer read resolves to undefined (never leak another buyer's state).
  get(intent_id: string, buyer_id: string): Intent | undefined {
    const intent = this.byId.get(intent_id);
    if (!intent || intent.buyer_id !== buyer_id) return undefined;
    return intent;
  }

  // Revoke a buyer's own active, non-expired intent (v0.6+ lifecycle). Returns the revoked
  // intent (status "revoked") so the caller can emit INTENT_REVOKED, or undefined if it is
  // absent, owned by another buyer (cross-buyer denied), already terminal, or past its TTL.
  // The intent is evicted — the ledger event is the record of record (no read surface yet).
  revoke(intent_id: string, buyer_id: string, now: Date = new Date()): Intent | undefined {
    const intent = this.byId.get(intent_id);
    if (!intent || intent.buyer_id !== buyer_id) return undefined; // absent or cross-buyer
    if (intent.status !== "active" || Date.parse(intent.expires_at) <= now.getTime()) {
      return undefined; // already terminal, or lapsed (a sweep will emit its expiry)
    }
    this.byId.delete(intent_id);
    this.save();
    return { ...intent, status: "revoked" };
  }

  // Age out intents whose TTL has passed: evict each active intent past its expiry and return
  // it with status "expired" so the caller can emit INTENT_EXPIRED. Idempotent — an intent is
  // only returned the first time it lapses (it is removed), so the event fires exactly once.
  sweepExpired(now: Date = new Date()): Intent[] {
    const expired: Intent[] = [];
    for (const [id, intent] of this.byId) {
      if (intent.status === "active" && Date.parse(intent.expires_at) <= now.getTime()) {
        expired.push({ ...intent, status: "expired" });
        this.byId.delete(id);
      }
    }
    if (expired.length > 0) this.save();
    return expired;
  }

  // Active intents still inside their TTL. Read-only, so a caller can audit before it evicts.
  // A lapsed intent is left for sweepExpired, so it ends as expired whatever the call order.
  activeAt(now: Date = new Date()): Intent[] {
    return Array.from(this.byId.values()).filter(
      (intent) => intent.status === "active" && Date.parse(intent.expires_at) > now.getTime()
    );
  }

  // Remove intents by id and persist once. OPERATOR path (boot reconciliation), not buyer-scoped.
  evict(intent_ids: readonly string[]): void {
    for (const id of intent_ids) this.byId.delete(id);
    if (intent_ids.length > 0) this.save();
  }

  // Count of live (non-terminal) intents held. Terminal ones are evicted on revoke/expiry.
  size(): number {
    return this.byId.size;
  }

  // Every active intent held for a buyer_id. OPERATOR/DSR path (Art. 15/20 export) — NOT a
  // buyer-facing surface. Buyer isolation still holds at the tool layer (get/revoke are
  // buyer-scoped); this bulk read is only reachable through the DSR toolkit, never a tool.
  byBuyer(buyer_id: string): Intent[] {
    return Array.from(this.byId.values()).filter((intent) => intent.buyer_id === buyer_id);
  }

  // Erase every intent held for a buyer_id and return the count. DSR erasure (Art. 17):
  // intents.json is the ONLY store that holds a raw buyer_id, so crypto-shredding the ledger
  // pseudonym does not reach it — erasure must purge this overlay explicitly. OPERATOR path.
  purgeBuyer(buyer_id: string): number {
    let purged = 0;
    for (const [id, intent] of this.byId) {
      if (intent.buyer_id === buyer_id) {
        this.byId.delete(id);
        purged++;
      }
    }
    if (purged > 0) this.save();
    return purged;
  }

  // Restore active intents from disk. Intents that lapsed while the node was down are loaded
  // AS-IS (still "active") so the boot expiry sweep emits their INTENT_EXPIRED — the ledger
  // must not end with a dangling INTENT_CREATED and no terminal event (issue #50).
  private load(): void {
    if (!this.persistPath) return;
    let raw: string;
    try {
      raw = readFileSync(this.persistPath, "utf-8");
    } catch (err) {
      if (errorCode(err) === "ENOENT") {
        return; // No file yet — a fresh start is legitimate (first boot).
      }
      throw new Error(
        `[intent] Cannot read intent store at ${this.persistPath} (${errorCode(err)}) — refusing to start (fail-closed)`
      );
    }
    // A corrupt overlay MUST NOT fail open: silently starting empty would drop every live
    // commitment (a buyer's revoke_intent would fail on a valid handle, and the TTL sweep
    // would never emit INTENT_EXPIRED). Fail-closed: refuse to start until an operator
    // inspects/removes the file — same rule as the denylist/DSR overlay.
    const intents = parseIntents(raw, this.persistPath);
    for (const intent of intents) {
      if (intent.status === "active") this.byId.set(intent.intent_id, intent);
    }
  }

  // True while every disk write has succeeded; false once a persist has failed (see save()).
  // In-memory stores (no persistPath) are always healthy. Aggregated at /health (issue #51).
  isPersistenceHealthy(): boolean {
    return this.durability.isHealthy();
  }

  private save(): void {
    if (!this.persistPath) return;
    assertStateOwned();
    // Atomic write: write to .tmp then rename over the target. On POSIX, rename(2) is atomic at
    // the FS level, so a crash mid-write leaves either the old file or the new file intact, never
    // a torn one. This matters because load() is fail-closed on a corrupt intents.json — a torn
    // write would otherwise block the node from restarting. Mirrors the ledger's atomic save.
    const tmpPath = `${this.persistPath}.tmp`;
    try {
      mkdirSync(dirname(this.persistPath), { recursive: true });
      const file: IntentStoreFile = { intents: Array.from(this.byId.values()) };
      writeFileSync(tmpPath, JSON.stringify(file, null, 2), "utf-8");
      renameSync(tmpPath, this.persistPath);
      this.durability.markHealthy();
    } catch (err) {
      // Do NOT swallow: a lost intent write means a committed/revoked intent silently
      // reverts on restart. Surface it (health flag + ERROR) instead of a benign WARNING.
      this.durability.markDegraded(err);
    }
  }
}

// Default path for dev — gitignored data/ directory (via MCP_DATA_DIR).
export const DEV_INTENT_PATH = dataPath("intents.json");

// In-memory-only store (for tests — no disk I/O).
export function createMemoryIntentStore(ttlMs: number = DEFAULT_INTENT_TTL_MS): IntentStore {
  return new IntentStore(ttlMs, null);
}
