import { readFileSync, writeFileSync, appendFileSync, renameSync, mkdirSync } from "fs";
import { dirname } from "path";
import { dataPath } from "../config/paths.js";
import { DurabilityHealth } from "../durability.js";
import { assertStateOwned } from "../state-guard.js";

// External head-hash anchoring — decision-package Bloque 2 §2.1 + §2.2.
// Ratified: cloud-immutable (Object Lock) destination; 60-min batch; head-hash-first verify.
//
// T-LOG-03: hash-chain alone is NOT tamper-evident without external anchoring. An adversary
// with write access to the ledger can recompute an internally-consistent chain; the externally
// anchored head hash is what exposes that. For the anchor to hold against the OPERATOR (T-1,
// issue #85) — not merely a third party — two properties matter:
//   1. It is APPEND-ONLY: a record, once written, is never rewritten or deleted. The default
//      sink writes one JSONL line per record (never re-serializing the file), so the code has
//      no path that rewrites anchor history — unlike the previous whole-file overwrite, which
//      contradicted this module's own "append-only" claim.
//   2. In production it lives in a WRITE-ONCE destination the operator cannot rewrite (S3 Object
//      Lock, GCS Bucket Lock, a notary/timestamping service). That destination is what actually
//      closes T-1; a local append-only file is the dev simulation and the WORM-ready precondition,
//      NOT itself tamper-proof against someone with disk access. The AnchorSink seam below makes
//      wiring a real WORM store an operator config act, not a code change.

export interface AnchorRecord {
  seq: number;           // highest ledger seq anchored
  head_hash: string;
  timestamp: string;     // ISO 8601
}

// A structurally valid anchor record. An invalid record on disk is evidence of corruption, not
// something to silently ignore: seq must be a non-negative integer, head_hash a non-empty string
// and timestamp a parseable date.
function isValidAnchorRecord(value: unknown): value is AnchorRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.seq !== "number" || !Number.isInteger(record.seq) || record.seq < 0) return false;
  if (typeof record.head_hash !== "string" || record.head_hash.trim() === "") return false;
  if (typeof record.timestamp !== "string" || record.timestamp.trim() === "") return false;
  return !Number.isNaN(Date.parse(record.timestamp));
}

// The persistence destination for anchor records. Implementations MUST be append-only: append()
// may never rewrite or delete a previously-appended record. The default (AppendOnlyFileAnchorSink)
// writes a local JSONL file; a production deployment injects a sink that writes to a cloud WORM
// store — that external immutability is what makes the anchor tamper-evident against the operator.
export interface AnchorSink {
  // Record an anchor synchronously and durably. MUST be append-only and MUST NOT block on the
  // network — a network-backed sink writes a local durability line here and defers the external
  // submission to reconcile() (local-first, externalize-async).
  append(record: AnchorRecord): void;
  readAll(): AnchorRecord[];
  isHealthy(): boolean;
  // Optional: push any not-yet-externalized records to the external store (e.g. POST to a TSA,
  // PUT to S3 Object Lock). Called on boot and on the periodic anchor cycle. Idempotent; a
  // failure re-queues the record for the next cycle. Sinks with no external store omit it.
  reconcile?(): Promise<void>;
  // Optional integrity diagnostics: null when the stored anchor history is intact or absent, a
  // reason code otherwise. Sinks that cannot diagnose omit it (treated as healthy).
  integrityIssue?(): string | null;
  // Optional: the last record actually stored, re-read without side effects. undefined when the
  // store is empty or has an integrity issue. Used to confirm a write before trusting it in memory.
  persistedHead?(): AnchorRecord | undefined;
}

// Default sink: an append-only local JSONL file. Each anchor() writes exactly one line via
// appendFileSync — the file is only ever extended, never re-serialized. Reading NEVER writes: a
// legacy JSON-array file (the previous format) is read in place and migrated atomically (tmp +
// rename) on the first append, preserving every old record plus the new one. A torn trailing line
// (an append interrupted by a crash) is diagnosed: readAll returns the longest valid prefix, and
// append refuses to add bytes to a damaged file.
export class AppendOnlyFileAnchorSink implements AnchorSink {
  private readonly durability = new DurabilityHealth("anchor", "anchor");

  constructor(private readonly persistPath: string) {}

  append(record: AnchorRecord): void {
    // Called OUTSIDE the try/catch: losing ownership of the state directory is fatal and must
    // propagate to the caller, never be downgraded to a durability warning.
    assertStateOwned();
    try {
      if (!isValidAnchorRecord(record)) {
        this.durability.markDegraded(new Error("refusing to append a structurally invalid anchor record"));
        return;
      }
      const issue = this.integrityIssue();
      if (issue !== null) {
        // Damaged file: write nothing at all. The anchor is not confirmed and stays unqueued.
        this.durability.markDegraded(new Error(`anchor history integrity issue: ${issue}`));
        return;
      }

      let raw: string | null = null;
      try {
        raw = readFileSync(this.persistPath, "utf-8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          this.durability.markDegraded(err);
          return;
        }
      }

      mkdirSync(dirname(this.persistPath), { recursive: true });

      if (raw === null) {
        appendFileSync(this.persistPath, JSON.stringify(record) + "\n", "utf-8");
        this.durability.markHealthy();
        return;
      }

      // Legacy v0 format: a JSON array. Migrate atomically on the first append — old records plus
      // the new one rendered as JSONL via tmp + rename (content preserved, format upgraded).
      if (raw.trimStart().startsWith("[")) {
        const existing = this.readAll();
        const lines = [...existing, record].map((r) => JSON.stringify(r) + "\n").join("");
        const tmpPath = `${this.persistPath}.tmp`;
        writeFileSync(tmpPath, lines, "utf-8");
        renameSync(tmpPath, this.persistPath);
        this.durability.markHealthy();
        return;
      }

      // JSONL: separate from a complete last record that lacks a final newline, so two objects
      // never share one line.
      const separator = raw.length > 0 && !raw.endsWith("\n") ? "\n" : "";
      appendFileSync(this.persistPath, separator + JSON.stringify(record) + "\n", "utf-8");
      this.durability.markHealthy();
    } catch (err) {
      // Do NOT swallow: a lost anchor write means the external tamper-evidence for the ledger
      // head is not persisted — surface it (health flag + ERROR), never a WARNING.
      this.durability.markDegraded(err);
    }
  }

  readAll(): AnchorRecord[] {
    const raw = this.readRawForReadAll();
    if (raw === null) return [];
    if (raw.trim() === "") return [];

    // Legacy v0 format: a single JSON array. Read-only here; migration happens on first append.
    if (raw.trimStart().startsWith("[")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return [];
      }
      if (!Array.isArray(parsed) || !parsed.every(isValidAnchorRecord)) return [];
      return parsed as AnchorRecord[];
    }

    // v1 format: JSONL, one record per line. Parse the longest valid prefix — a failed line is a
    // torn append (only ever the last line, since we only append), so we stop and keep the rest.
    const records: AnchorRecord[] = [];
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (t === "") continue;
      try {
        const parsed = JSON.parse(t) as unknown;
        if (!isValidAnchorRecord(parsed)) break;
        records.push(parsed);
      } catch {
        break;
      }
    }
    return records;
  }

  // Diagnose the stored anchor history by re-reading the file. null = intact or absent.
  integrityIssue(): string | null {
    let raw: string;
    try {
      raw = readFileSync(this.persistPath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      return "anchor_corrupt";
    }
    if (raw.trim() === "") return null;

    // Legacy array: valid only if it parses to an array of structurally valid records.
    if (raw.trimStart().startsWith("[")) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed) && parsed.every(isValidAnchorRecord) ? null : "anchor_corrupt";
      } catch {
        return "anchor_corrupt";
      }
    }

    const lines = raw.split("\n");
    let lastNonEmpty = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim() !== "") lastNonEmpty = i;
    }
    let badIndex = -1;
    let badCount = 0;
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t === "") continue;
      let ok = false;
      try {
        ok = isValidAnchorRecord(JSON.parse(t) as unknown);
      } catch {
        ok = false;
      }
      if (!ok) {
        badCount++;
        badIndex = i;
        if (badCount > 1) return "anchor_corrupt";
      }
    }
    if (badCount === 0) return null;
    // Only the final non-empty line is bad → likely an interrupted append. Anything earlier (or
    // more than one bad line) means the stored history itself is corrupt.
    return badIndex === lastNonEmpty ? "anchor_torn_tail" : "anchor_corrupt";
  }

  // Last record re-read from disk, with no side effects. undefined when absent or damaged.
  persistedHead(): AnchorRecord | undefined {
    if (this.integrityIssue() !== null) return undefined;
    try {
      const records = this.readAll();
      return records.length > 0 ? records[records.length - 1] : undefined;
    } catch {
      return undefined;
    }
  }

  isHealthy(): boolean {
    return this.durability.isHealthy();
  }

  private readRawForReadAll(): string | null {
    try {
      return readFileSync(this.persistPath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      const code = (err as NodeJS.ErrnoException).code ?? "unknown";
      throw new Error(
        `[anchor] Cannot read anchor records (${code}) — refusing to start (fail-closed)`
      );
    }
  }
}

export class HeadHashAnchor {
  private records: AnchorRecord[] = [];
  private readonly sink: AnchorSink | null;

  // Accepts a sink (production WORM store or a custom impl), a file path (wrapped in the default
  // append-only file sink — the back-compatible dev/CLI path), or null (in-memory only).
  constructor(dest: AnchorSink | string | null = null) {
    if (dest === null) {
      this.sink = null;
    } else if (typeof dest === "string") {
      this.sink = new AppendOnlyFileAnchorSink(dest);
    } else {
      this.sink = dest;
    }
    if (this.sink) {
      this.records = [...this.sink.readAll()];
    }
  }

  // Anchor the current head hash. Append-only — the sink never deletes or overwrites. The record
  // enters memory ONLY when storage confirmed it (the last persisted record matches its seq and
  // head_hash): latest() must never be the sole proof of an unpersisted anchor, so a failed write
  // leaves the head unanchored and the next cycle retries it. Without a sink (in-memory) it is
  // always kept.
  anchor(headHash: string, highestSeq: number): AnchorRecord {
    const record: AnchorRecord = {
      seq: highestSeq,
      head_hash: headHash,
      timestamp: new Date().toISOString(),
    };
    if (!this.sink) {
      this.records.push(record);
      return record;
    }
    this.sink.append(record);
    const persisted = this.sink.persistedHead
      ? this.sink.persistedHead()
      : (() => {
          const all = this.sink!.readAll();
          return all.length > 0 ? all[all.length - 1] : undefined;
        })();
    if (persisted && persisted.seq === record.seq && persisted.head_hash === record.head_hash) {
      this.records.push(record);
    }
    return record;
  }

  // Diagnostic passthrough to the sink (null when there is no sink or it cannot report one).
  integrityIssue(): string | null {
    if (!this.sink?.integrityIssue) return null;
    return this.sink.integrityIssue();
  }

  // Returns the most recently anchored record, or undefined if none.
  latest(): AnchorRecord | undefined {
    return this.records.length > 0 ? this.records[this.records.length - 1] : undefined;
  }

  all(): readonly AnchorRecord[] {
    return this.records;
  }

  count(): number {
    return this.records.length;
  }

  // True while every anchor write has succeeded; false once one has failed. In-memory anchors
  // (no sink) are always healthy. Aggregated at /health (issue #51).
  isPersistenceHealthy(): boolean {
    return this.sink ? this.sink.isHealthy() : true;
  }

  // Externalize any pending records to the sink's write-once store (no-op for the local file
  // sink and in-memory anchors). Called on boot and on the periodic anchor cycle.
  async reconcile(): Promise<void> {
    await this.sink?.reconcile?.();
  }
}

// Restore verification — decision-package Bloque 2 §2.3.
// Step 1 (anchor-first): the latest anchor pins a PREFIX of the chain — the entry at its seq must
//   still carry the anchored hash. If it does not (rewritten history) or is gone (truncation below
//   the anchor), the chain is suspect: do not proceed.
// Step 2 (full replay): verify every entry's hash and chain linkage, including the tail after
//   the anchor. If any entry fails: chain is tampered.
// Entries after the latest anchor are the legitimate unanchored tail — the exposure window the
// 60-min anchoring cadence ratifies. Comparing the anchor against the CURRENT head instead (the
// previous implementation) rejected every node that served traffic after its last anchor, so a
// restart after any activity failed head_hash_mismatch.
export interface RestoreVerifyResult {
  valid: boolean;
  headHashMatch: boolean;
  replayResult?: { valid: boolean; failedAt?: number; error?: string };
  error?: string;
}

export function verifyAfterRestore(
  ledgerHeadHash: string,
  replayVerify: () => { valid: boolean; failedAt?: number; error?: string },
  anchor: HeadHashAnchor,
  hashAt: (seq: number) => string | undefined
): RestoreVerifyResult {
  const latestAnchor = anchor.latest();

  if (!latestAnchor) {
    // No anchor exists yet — empty ledger or first run.
    // Only valid if the ledger is also empty.
    const headHashMatch = ledgerHeadHash === "";
    return { valid: headHashMatch, headHashMatch, error: headHashMatch ? undefined : "no_anchor_but_non_empty_ledger" };
  }

  // Step 1: anchor-first check — the anchored entry is still in the chain, unchanged.
  const anchoredHash = hashAt(latestAnchor.seq);
  const headHashMatch = anchoredHash === latestAnchor.head_hash;
  if (!headHashMatch) {
    return {
      valid: false,
      headHashMatch,
      error: anchoredHash === undefined ? "anchored_entry_missing" : "anchored_prefix_mismatch",
    };
  }

  // Step 2: full replay
  const replayResult = replayVerify();
  return {
    valid: replayResult.valid,
    headHashMatch,
    replayResult,
    error: replayResult.valid ? undefined : `replay_failed_at_seq_${replayResult.failedAt}`,
  };
}

export function createMemoryAnchor(): HeadHashAnchor {
  return new HeadHashAnchor(null);
}

export const DEV_ANCHOR_PATH = dataPath("anchor-records.json");

// Anchoring interval in milliseconds — ratified as 60 min (decision-package §2.2).
export const ANCHOR_INTERVAL_MS = 60 * 60 * 1000;
