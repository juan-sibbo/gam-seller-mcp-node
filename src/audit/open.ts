import { existsSync, readFileSync } from "fs";
import { AuditLedger, DEV_LEDGER_PATH } from "./ledger.js";
import { HeadHashAnchor, verifyAfterRestore } from "./anchor.js";
import { resolveAnchorSink } from "./anchor-sink.js";
import { PseudonymService, DEV_PSEUDONYM_KEYS_PATH } from "./pseudonym.js";
import { DEV_ARCHIVE_PATH } from "./retention.js";
import { DEV_DENYLIST_PATH } from "../identity/denylist.js";
import { DEV_INTENT_PATH } from "../intent/store.js";
import { EventClass, type AuditEvent } from "./event.js";
import { DEV_DSR_STATE_PATH, erasedBuyerCheck, loadDsrState } from "../policy/dsr-state.js";

// Verified audit opening — the read-only classification/verification a node performs before
// serving any request, plus the genesis/head anchoring helpers and the startup dependency checks
// that catch a lost audit ledger or a missing overlay that the ledger proves should exist.

export type AuditVolumeState = "new" | "incomplete_genesis" | "restored";

export class AuditOpenError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(
      `[audit] FATAL: ledger integrity check failed on startup (${reason}) — ` +
        `refusing to serve requests with a suspect chain. Investigate the ledger and anchor before restarting.`
    );
    this.name = "AuditOpenError";
    this.reason = reason;
  }
}

function isIncompleteGenesis(ledger: AuditLedger): boolean {
  if (ledger.size() !== 1) return false;
  const entry = ledger.allEntries()[0];
  if (!entry) return false;
  return (
    entry.seq === 0 &&
    entry.prev_hash === "" &&
    entry.event_class === EventClass.ANCHORING &&
    entry.payload["initialization"] === true &&
    ledger.replayVerify().valid
  );
}

// Pure classification of the volume shape. "new" = empty ledger with no anchor;
// "incomplete_genesis" = an interrupted initialization between ledger and anchor (one valid
// initialization ANCHORING entry at seq 0, no anchor); everything else must pass full restore
// verification in assertRestorable before it is accepted as "restored".
export function classifyAudit(ledger: AuditLedger, anchor: HeadHashAnchor): AuditVolumeState {
  if (anchor.latest() === undefined) {
    // headSeq() is -1 only when nothing was ever written: a rotated ledger keeps its base_seq.
    if (ledger.headSeq() === -1) return "new";
    if (isIncompleteGenesis(ledger)) return "incomplete_genesis";
  }
  return "restored";
}

// Read-only restore gate. Order: anchor integrity first, then new/incomplete genesis, then the
// full anchor-first + replay verification. Throws AuditOpenError with no ledger content in the
// reason on any suspect state.
export function assertRestorable(ledger: AuditLedger, anchor: HeadHashAnchor): AuditVolumeState {
  const issue = anchor.integrityIssue();
  if (issue !== null) throw new AuditOpenError(issue);

  const state = classifyAudit(ledger, anchor);
  if (state === "new" || state === "incomplete_genesis") return state;

  // verifyAfterRestore judges emptiness by the head hash, which a rotated ledger without entries
  // also lacks: any written history needs an anchor.
  if (anchor.latest() === undefined) throw new AuditOpenError("no_anchor_but_non_empty_ledger");

  const result = verifyAfterRestore(
    ledger.headHash(),
    () => ledger.replayVerify(),
    anchor,
    (seq) => ledger.hashAt(seq)
  );
  if (!result.valid) {
    throw new AuditOpenError(result.error ?? "restore_verification_failed");
  }
  return "restored";
}

// Establish the genesis anchor for a new volume (or finish an interrupted genesis). "restored"
// volumes are left untouched. The initialization payload declares the INTENT to initialize; it
// does not assert that the anchor exists yet.
export function ensureGenesisAnchor(ledger: AuditLedger, anchor: HeadHashAnchor): void {
  const state = assertRestorable(ledger, anchor);
  if (state === "restored") return;

  if (state === "new") {
    ledger.append(EventClass.ANCHORING, { initialization: true });
    if (!ledger.isPersistenceHealthy()) {
      throw new AuditOpenError("genesis_not_persisted");
    }
  }

  const headHash = ledger.headHash();
  const headSeq = ledger.headSeq();
  anchor.anchor(headHash, headSeq);
  if (anchor.latest()?.head_hash !== headHash) {
    throw new AuditOpenError("genesis_anchor_not_persisted");
  }
}

// CLI helper: anchor the current ledger head directly (no trailing ANCHORING event). No-op when
// the ledger is empty or its head is already the latest anchor. An unhealthy ledger is refused
// before anchoring: anchoring a head that is not on disk would block the next startup.
export function anchorLedgerHead(ledger: AuditLedger, anchor: HeadHashAnchor): void {
  const headHash = ledger.headHash();
  if (headHash === "" || anchor.latest()?.head_hash === headHash) return;
  if (!ledger.isPersistenceHealthy()) {
    throw new AuditOpenError("ledger_not_persisted");
  }
  anchor.anchor(headHash, ledger.headSeq());
  if (anchor.latest()?.head_hash !== headHash) {
    throw new AuditOpenError("anchor_not_persisted");
  }
}

export interface VerifiedAudit {
  ledger: AuditLedger;
  anchor: HeadHashAnchor;
  pseudonyms: PseudonymService;
  state: AuditVolumeState;
}

type JsonProbe =
  | { kind: "absent" }
  | { kind: "invalid" }
  | { kind: "parsed"; value: unknown };

function readJsonProbe(path: string): JsonProbe {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "invalid" };
  }
  try {
    return { kind: "parsed", value: JSON.parse(raw) };
  } catch {
    return { kind: "invalid" };
  }
}

// A history file present on a new volume proves the ledger went missing if it holds at least one
// element; an unreadable or uninterpretable file is treated the same way (cannot rule out loss).
function fileProvesMissingHistory(path: string, extract: (value: unknown) => unknown[] | null): boolean {
  const probe = readJsonProbe(path);
  if (probe.kind === "absent") return false;
  if (probe.kind === "invalid") throw new AuditOpenError("audit_history_missing");
  const list = extract(probe.value);
  if (list === null) throw new AuditOpenError("audit_history_missing");
  return list.length > 0;
}

function extractEntries(value: unknown): unknown[] | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entries = (value as Record<string, unknown>)["entries"];
  return Array.isArray(entries) ? entries : null;
}

function extractIntents(value: unknown): unknown[] | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const intents = (value as Record<string, unknown>)["intents"];
  return Array.isArray(intents) ? intents : null;
}

function extractArray(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

// On a new volume there is no ledger, so any durable side store that records ledger usage implies
// the ledger disappeared. A dsr-state.json, a pseudonym key store or node keys without a ledger
// are NOT proof: earlier versions could leave them behind without ever writing the ledger.
function assertNoHistoryWithoutLedger(): void {
  const used =
    fileProvesMissingHistory(DEV_DENYLIST_PATH, extractEntries) ||
    fileProvesMissingHistory(DEV_INTENT_PATH, extractIntents) ||
    fileProvesMissingHistory(DEV_ARCHIVE_PATH, extractArray);
  if (used) throw new AuditOpenError("audit_history_missing");
}

function requireDenylistIfNeeded(entries: readonly AuditEvent[], nowMs: number): void {
  const hasLiveRevocation = entries.some((entry) => {
    if (entry.event_class !== EventClass.TOKEN_REVOCATION) return false;
    const revokedUntil = entry.payload["revoked_until"];
    return typeof revokedUntil === "string" && Date.parse(revokedUntil) > nowMs;
  });
  if (hasLiveRevocation && !existsSync(DEV_DENYLIST_PATH)) {
    throw new AuditOpenError("denylist_missing");
  }
}

function requireIntentStoreIfNeeded(entries: readonly AuditEvent[], nowMs: number): void {
  const terminalIds = new Set<string>();
  for (const entry of entries) {
    if (
      entry.event_class === EventClass.INTENT_REVOKED ||
      entry.event_class === EventClass.INTENT_EXPIRED
    ) {
      const id = entry.payload["intent_id"];
      if (typeof id === "string") terminalIds.add(id);
    }
  }
  const hasLiveIntent = entries.some((entry) => {
    if (entry.event_class !== EventClass.INTENT_CREATED) return false;
    const id = entry.payload["intent_id"];
    const expiresAt = entry.payload["expires_at"];
    if (typeof id !== "string" || typeof expiresAt !== "string") return false;
    const expiry = Date.parse(expiresAt);
    return !Number.isNaN(expiry) && expiry > nowMs && !terminalIds.has(id);
  });
  if (hasLiveIntent && !existsSync(DEV_INTENT_PATH)) {
    throw new AuditOpenError("intent_store_missing");
  }
}

function requirePseudonymKeysIfNeeded(entries: readonly AuditEvent[]): void {
  const hasPseudonymizedBuyer = entries.some((entry) => {
    if (typeof entry.buyer_id === "string" && entry.buyer_id.startsWith("psn_")) return true;
    const payloadBuyer = entry.payload["buyer_id"];
    return typeof payloadBuyer === "string" && payloadBuyer.startsWith("psn_");
  });
  if (hasPseudonymizedBuyer && !existsSync(DEV_PSEUDONYM_KEYS_PATH)) {
    throw new AuditOpenError("pseudonym_keys_missing");
  }
}

function requireArchiveIfRotated(ledger: AuditLedger, entries: readonly AuditEvent[]): void {
  const first = entries[0];
  const rotated =
    (first !== undefined && first.seq > 0) ||
    (entries.length === 0 && ledger.headSeq() >= 0);
  if (rotated && !existsSync(DEV_ARCHIVE_PATH)) {
    throw new AuditOpenError("ledger_archive_missing");
  }
}

// On a restored volume, require the overlay file that the ledger's own entries prove must exist
// (only existence: each store validates its own structure when opened). The disappearance of a
// DSR restriction/erasure leaves no event in the ledger, and neither does the loss of the private
// signing key — neither can be deduced from the ledger and neither is checked here.
function assertRestoredDependencies(ledger: AuditLedger, nowMs: number): void {
  const entries = ledger.allEntries();
  requireDenylistIfNeeded(entries, nowMs);
  requireIntentStoreIfNeeded(entries, nowMs);
  requirePseudonymKeysIfNeeded(entries);
  requireArchiveIfRotated(ledger, entries);
}

// Open and verify the audit volume WITHOUT writing or creating any file. The DEV_* paths are
// resolved when this module (and config/paths) loads; env only selects the anchor sink and
// defaults to process.env.
export async function openVerifiedAudit(env: NodeJS.ProcessEnv = process.env): Promise<VerifiedAudit> {
  const pseudonyms = new PseudonymService(DEV_PSEUDONYM_KEYS_PATH);
  const ledger = new AuditLedger(DEV_LEDGER_PATH, pseudonyms);
  const anchor = new HeadHashAnchor(await resolveAnchorSink(env));
  const state = assertRestorable(ledger, anchor);

  if (state === "new") {
    assertNoHistoryWithoutLedger();
  } else if (state === "restored") {
    assertRestoredDependencies(ledger, Date.now());
  }

  // Read-only DSR overlay: refuse to mint or reuse keys for erased buyers. A corrupt overlay
  // fails the opening with loadDsrState's error (fail-closed).
  pseudonyms.blockErased(erasedBuyerCheck(loadDsrState(DEV_DSR_STATE_PATH)));

  return { ledger, anchor, pseudonyms, state };
}
