import { createHmac, randomBytes } from "crypto";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { restrictToOwner } from "../owner-only.js";
import { dirname } from "path";
import { dataPath } from "../config/paths.js";
import { DurabilityHealth } from "../durability.js";
import { assertStateOwned } from "../state-guard.js";

// Buyer pseudonymization for the audit ledger — gdpr-analysis §Q1.2 + acts A1 (05/07/26).
//
// Raw buyer_id never enters the ledger: every entry stores HMAC-SHA256(k_buyer, buyer_id)
// instead. One key PER BUYER, stored outside the ledger. Consequences:
//
// - The ledger is pseudonymous by construction (GDPR Art. 4(5)) — even if a buyer_id
//   were ever ruled personal data, the ledger itself already carries none in clear.
// - Same buyer → same pseudonym: internal correlation for audit/security is preserved
//   (Recital 49 legitimate interest intact).
// - CRYPTO-SHREDDING: without a buyer's key the node can no longer match its ledger entries
//   to the buyer. The entries and the hash-chain are untouched, which is how an erasure
//   (Art. 17) coexists with an append-only ledger. It is not a guarantee of anonymity: an
//   entry can still be linked through data kept elsewhere, such as an old token or a backup.
//   After an inactivity shred, a re-appearing buyer_id gets a FRESH key, so new
//   entries are unlinkable to pre-shred history. An ERASED buyer (Art. 17, see
//   blockErased()) is different: it NEVER gets a new key, lookup() only reads an
//   existing one, and append/payload drop the identifier so later revocation audits
//   cannot recreate the key or write the buyer_id in clear again.
//
// The key store is a local gitignored file in dev (same pattern as denylist).
//
// RETENTION BY INACTIVITY (A3-aligned crypto-shred): the keystore is the ONLY place
// where the clear buyer_id survives, so it must obey the same storage-limitation
// principle as the ledger (GDPR Art. 5(1)(e)). Each key carries a `last_used_at`
// timestamp; `shredInactive()` destroys keys unused for the ledger retention horizon
// (past that point no recoverable ledger entry references the buyer, so the key is
// dead weight and the last clear buyer_id on disk). See src/audit/retention.ts.

const PSEUDONYM_PREFIX = "psn_";

// Per-buyer key record. `last_used_at` drives inactivity-based crypto-shredding;
// `created_at` is kept for audit/forensics only (never used to expire).
interface KeyRecord {
  key: string; // key hex
  created_at: number; // epoch ms — first use
  last_used_at: number; // epoch ms — most recent pseudonymize()/keyFor()
}

// Current on-disk schema. `load()` also accepts the LEGACY flat schema
// (buyer_id → hex string) and migrates it — see load().
interface KeyStore {
  version: 2;
  keys: Record<string, KeyRecord>; // buyer_id → record
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isHexKey(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length > 0 &&
    v.length % 2 === 0 &&
    /^[0-9a-fA-F]+$/.test(v)
  );
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

function corruptKeyStore(path: string, reason: string): Error {
  return new Error(
    `[pseudonym] Corrupt key store at ${path} — refusing to start (fail-closed). Cause: ${reason}`
  );
}

export class PseudonymService {
  private readonly keys: Map<string, KeyRecord>;
  private readonly persistPath: string | null;
  private readonly durability = new DurabilityHealth("pseudonym", "key store");
  // External erasure predicate (installed via blockErased). Kept as a callback so this
  // service does not own DSR state; null means no buyer is treated as erased.
  private erasedCheck: ((buyer_id: string) => boolean) | null = null;

  constructor(persistPath: string | null = null) {
    this.keys = new Map();
    this.persistPath = persistPath;
    if (persistPath) {
      this.load();
    }
  }

  // Installs the erasure predicate. The caller owns DSR state and its persistence; this
  // service only refuses to mint or reuse keys for buyers the predicate marks erased.
  blockErased(isErased: (buyer_id: string) => boolean): void {
    this.erasedCheck = isErased;
  }

  isErased(buyer_id: string): boolean {
    return this.erasedCheck ? this.erasedCheck(buyer_id) : false;
  }

  // Deterministic pseudonym for a buyer_id. Creates the buyer's key on first use.
  // Touches last_used_at IN MEMORY on every call (keyFor does this); persistence is
  // LAZY — we do not write to disk on every pseudonymize (that would amplify writes on
  // the hot append path). last_used_at is flushed on key creation, shred, and sweep.
  pseudonymize(buyer_id: string): string {
    if (this.isErased(buyer_id)) {
      // Last line of defence: never mint a fresh key for an erased buyer. The message
      // must not include the identifier.
      throw new Error("[pseudonym] Refusing to pseudonymize an erased buyer");
    }
    const key = this.keyFor(buyer_id);
    return this.hmacPseudonym(key, buyer_id);
  }

  // Read-only lookup: same pseudonym as pseudonymize() when a key exists, else null.
  // Never creates, saves, or refreshes last_used_at, so an inactivity sweep can still
  // expire the key. Also works for an erased buyer whose key survived a crash, which
  // lets the erasure finish.
  lookup(buyer_id: string): string | null {
    const existing = this.keys.get(buyer_id);
    if (!existing) return null;
    return this.hmacPseudonym(existing.key, buyer_id);
  }

  private hmacPseudonym(key: string, buyer_id: string): string {
    const mac = createHmac("sha256", Buffer.from(key, "hex")).update(buyer_id, "utf8").digest("hex");
    return PSEUDONYM_PREFIX + mac;
  }

  // Returns a NEW payload object with any string `buyer_id` key pseudonymized.
  // Never mutates the input (immutability rule). Applied BEFORE hashing so the
  // chain is computed over pseudonymous data only.
  pseudonymizePayload(payload: Record<string, unknown>): Record<string, unknown> {
    const raw = payload["buyer_id"];
    if (typeof raw !== "string" || raw === "" || raw.startsWith(PSEUDONYM_PREFIX)) {
      return { ...payload };
    }
    if (this.isErased(raw)) {
      const copy = { ...payload };
      delete copy["buyer_id"];
      return copy;
    }
    return { ...payload, buyer_id: this.pseudonymize(raw) };
  }

  // Crypto-shred: destroy the buyer's key, so the node can no longer match their ledger
  // entries to them. The hash-chain is untouched. Returns false if no key existed.
  shred(buyer_id: string): boolean {
    const existed = this.keys.delete(buyer_id);
    if (existed) this.save();
    return existed;
  }

  // Retention by inactivity (A3-aligned automatic crypto-shred). Destroy every key
  // whose last_used_at is strictly older than `cutoffMs`. Same semantics as shred():
  // the node can no longer match the deleted buyers' ledger entries, the hash-chain
  // is untouched, and a buyer re-appearing after inactivity gets a FRESH (unlinkable)
  // key (never an erased buyer, which blockErased() keeps from getting one). Persists once
  // if anything was deleted. Returns the number of keys shredded.
  //
  // NOTE (governance): this automatic caducity is NOT logged in the ledger — doing so
  // would touch the RATIFIED event taxonomy (F3), which is out of scope here. If a
  // trace of the automatic shred is later deemed necessary, that is an owner decision.
  shredInactive(cutoffMs: number): number {
    let shredded = 0;
    for (const [buyerId, record] of this.keys) {
      if (record.last_used_at < cutoffMs) {
        this.keys.delete(buyerId);
        shredded++;
      }
    }
    if (shredded > 0) this.save();
    return shredded;
  }

  hasKey(buyer_id: string): boolean {
    return this.keys.has(buyer_id);
  }

  keyCount(): number {
    return this.keys.size;
  }

  private keyFor(buyer_id: string): string {
    const now = Date.now();
    const existing = this.keys.get(buyer_id);
    if (existing) {
      // Refresh inactivity clock in memory (lazy persistence — see pseudonymize()).
      existing.last_used_at = now;
      return existing.key;
    }
    const fresh = randomBytes(32).toString("hex");
    this.keys.set(buyer_id, { key: fresh, created_at: now, last_used_at: now });
    this.save();
    return fresh;
  }

  // Loads the keystore. Accepts BOTH the current v2 schema and the LEGACY flat schema
  // (buyer_id → hex string). On legacy migration, last_used_at/created_at are set to
  // NOW — never epoch 0 — so the first retention cycle does not immediately shred every
  // pre-existing key and destroy legitimate audit linkability (decision §2).
  private load(): void {
    if (!this.persistPath) return;
    let raw: string;
    try {
      raw = readFileSync(this.persistPath, "utf-8");
    } catch (err) {
      if (errorCode(err) === "ENOENT") {
        return; // No key store yet — start fresh (keys are created lazily)
      }
      throw new Error(
        `[pseudonym] Cannot read key store at ${this.persistPath} (${errorCode(err)}) — refusing to start (fail-closed)`
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw corruptKeyStore(this.persistPath, "invalid JSON");
    }
    if (!isRecord(parsed)) throw corruptKeyStore(this.persistPath, "invalid structure");
    const version = parsed.version;
    if (version !== undefined && version !== 2) {
      throw corruptKeyStore(this.persistPath, "invalid structure");
    }
    const keys = parsed.keys;
    if (!isRecord(keys)) throw corruptKeyStore(this.persistPath, "invalid structure");
    const now = Date.now();
    const loaded = new Map<string, KeyRecord>();
    for (const [buyerId, value] of Object.entries(keys)) {
      if (typeof value === "string") {
        if (!isHexKey(value)) throw corruptKeyStore(this.persistPath, "invalid structure");
        // Legacy schema: bare hex. Start the inactivity clock fresh at load time.
        loaded.set(buyerId, { key: value, created_at: now, last_used_at: now });
      } else if (isRecord(value)) {
        const key = value.key;
        const createdAt = value.created_at;
        const lastUsedAt = value.last_used_at;
        if (!isHexKey(key)) throw corruptKeyStore(this.persistPath, "invalid structure");
        if (createdAt !== undefined && !isFiniteNumber(createdAt)) {
          throw corruptKeyStore(this.persistPath, "invalid structure");
        }
        if (lastUsedAt !== undefined && !isFiniteNumber(lastUsedAt)) {
          throw corruptKeyStore(this.persistPath, "invalid structure");
        }
        loaded.set(buyerId, {
          key,
          created_at: createdAt === undefined ? now : createdAt,
          last_used_at: lastUsedAt === undefined ? now : lastUsedAt,
        });
      } else {
        throw corruptKeyStore(this.persistPath, "invalid structure");
      }
    }
    for (const [buyerId, record] of loaded) this.keys.set(buyerId, record);
    restrictToOwner(this.persistPath);
  }

  // True while every disk write has succeeded; false once a persist has failed (see save()).
  // In-memory key stores (no persistPath) are always healthy. Aggregated at /health (issue #51).
  isPersistenceHealthy(): boolean {
    return this.durability.isHealthy();
  }

  private save(): void {
    if (!this.persistPath) return;
    assertStateOwned();
    try {
      mkdirSync(dirname(this.persistPath), { recursive: true });
      const store: KeyStore = { version: 2, keys: Object.fromEntries(this.keys) };
      // Owner-only: these keys turn pseudonyms back into buyers.
      writeFileSync(this.persistPath, JSON.stringify(store, null, 2), { encoding: "utf-8", mode: 0o600 });
      restrictToOwner(this.persistPath);
      this.durability.markHealthy();
    } catch (err) {
      // Do NOT swallow: a lost key-store write means a new per-buyer HMAC key vanishes on
      // restart — pseudonyms for that buyer would no longer resolve. Surface, don't WARN.
      this.durability.markDegraded(err);
    }
  }
}

export const DEV_PSEUDONYM_KEYS_PATH = dataPath("pseudonym-keys.json");

export function createMemoryPseudonyms(): PseudonymService {
  return new PseudonymService(null);
}
