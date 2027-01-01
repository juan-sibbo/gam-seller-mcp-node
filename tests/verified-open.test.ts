import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  readdirSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLedger } from "../src/audit/ledger.js";
import { HeadHashAnchor, type AnchorRecord, type AnchorSink } from "../src/audit/anchor.js";
import { EventClass } from "../src/audit/event.js";
import {
  AuditOpenError,
  classifyAudit,
  assertRestorable,
  ensureGenesisAnchor,
  anchorLedgerHead,
  type AuditVolumeState,
} from "../src/audit/open.js";

// E03-1 — verified audit opening. Read-only classification/verification before serving, genesis
// anchoring with persistence confirmation, and the "audit history without a ledger / ledger
// without required overlays" checks. Network-free: the anchor sink is the local file or an
// in-process double.

const AUDIT_ERROR_PREFIX = "[audit] FATAL: ledger integrity check failed on startup";

function reasonOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AuditOpenError);
    return (err as AuditOpenError).reason;
  }
  throw new Error("expected an AuditOpenError");
}

function snapshotDir(dir: string): string[] {
  if (!existsSync(dir)) return ["<missing>"];
  const rows: string[] = [];
  const walk = (current: string, prefix: string) => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        rows.push(`D ${rel}`);
        walk(full, rel);
      } else {
        rows.push(`F ${rel} ${readFileSync(full).toString("base64")}`);
      }
    }
  };
  walk(dir, "");
  return rows;
}

async function rejection(fn: () => Promise<unknown>): Promise<{ reason?: string; message?: string }> {
  try {
    await fn();
  } catch (err) {
    return err as { reason?: string; message?: string };
  }
  throw new Error("expected a rejection");
}

describe("audit open — pure verification and genesis helpers", () => {
  let dir: string;
  let dataDir: string;
  let keysDir: string;
  let ledgerPath: string;
  let anchorPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "verified-open-pure-"));
    dataDir = join(dir, "data");
    keysDir = join(dir, "keys");
    mkdirSync(dataDir);
    mkdirSync(keysDir);
    ledgerPath = join(dataDir, "audit-ledger.json");
    anchorPath = join(dataDir, "anchor-records.jsonl");
  });
  afterEach(() => {
    delete process.env.MCP_DATA_DIR;
    delete process.env.MCP_KEYS_DIR;
    delete process.env.MCP_ANCHOR_SINK;
    rmSync(dir, { recursive: true, force: true });
  });

  it("AuditOpenError carries the required fatal message and no content data", () => {
    const err = new AuditOpenError("some_reason");
    expect(err.reason).toBe("some_reason");
    expect(err.message).toBe(
      `${AUDIT_ERROR_PREFIX} (some_reason) — refusing to serve requests with a suspect chain. ` +
        `Investigate the ledger and anchor before restarting.`
    );
  });

  it("table: new volume → new; history without anchor → no_anchor_but_non_empty_ledger; anchor without book → anchored_entry_missing", () => {
    // New volume: empty ledger, no anchor.
    const emptyLedger = new AuditLedger(ledgerPath);
    const emptyAnchor = new HeadHashAnchor(anchorPath);
    expect(classifyAudit(emptyLedger, emptyAnchor)).toBe("new");
    expect(assertRestorable(emptyLedger, emptyAnchor)).toBe("new");
    expect(readdirSync(dataDir)).toEqual([]); // read-only

    // History without anchor.
    const historyLedger = new AuditLedger(ledgerPath);
    historyLedger.append(EventClass.TOKEN_ISSUANCE, { jti: "j1" });
    expect(reasonOf(() => assertRestorable(historyLedger, emptyAnchor))).toBe(
      "no_anchor_but_non_empty_ledger"
    );

    // Anchor without book.
    const anchoredOnlyDir = mkdtempSync(join(tmpdir(), "verified-open-anchor-only-"));
    try {
      const onlyAnchor = new HeadHashAnchor(join(anchoredOnlyDir, "anchor.jsonl"));
      onlyAnchor.anchor("deadbeef", 0);
      const noBook = new AuditLedger(join(anchoredOnlyDir, "ledger.json"));
      expect(reasonOf(() => assertRestorable(noBook, onlyAnchor))).toBe("anchored_entry_missing");
    } finally {
      rmSync(anchoredOnlyDir, { recursive: true, force: true });
    }
  });

  it("table: incomplete genesis is returned as such and anchored without adding a ledger event", () => {
    const ledger = new AuditLedger(ledgerPath);
    const anchor = new HeadHashAnchor(anchorPath);
    ledger.append(EventClass.ANCHORING, { initialization: true });

    expect(classifyAudit(ledger, anchor)).toBe("incomplete_genesis");
    expect(assertRestorable(ledger, anchor)).toBe("incomplete_genesis");
    expect(anchor.count()).toBe(0);

    ensureGenesisAnchor(ledger, anchor);
    expect(ledger.size()).toBe(1);
    expect(ledger.allEntries().map((e) => e.event_class)).toEqual([EventClass.ANCHORING]);
    expect(anchor.latest()?.head_hash).toBe(ledger.headHash());
    expect(anchor.latest()?.seq).toBe(0);
    expect(new HeadHashAnchor(anchorPath).latest()?.head_hash).toBe(ledger.headHash());
  });

  it("any other non-empty ledger without an anchor stays no_anchor_but_non_empty_ledger", () => {
    const wrongClass = new AuditLedger(join(dataDir, "wrong-class.json"));
    wrongClass.append(EventClass.BUYER_AUTHENTICATION, { outcome: "allow" });
    expect(reasonOf(() => assertRestorable(wrongClass, new HeadHashAnchor(anchorPath)))).toBe(
      "no_anchor_but_non_empty_ledger"
    );

    const wrongPayload = new AuditLedger(join(dataDir, "wrong-payload.json"));
    wrongPayload.append(EventClass.ANCHORING, { initialization: false });
    expect(reasonOf(() => assertRestorable(wrongPayload, new HeadHashAnchor(anchorPath)))).toBe(
      "no_anchor_but_non_empty_ledger"
    );

    const twoEntries = new AuditLedger(join(dataDir, "two-entries.json"));
    twoEntries.append(EventClass.ANCHORING, { initialization: true });
    twoEntries.append(EventClass.BUYER_AUTHENTICATION, { outcome: "allow" });
    expect(reasonOf(() => assertRestorable(twoEntries, new HeadHashAnchor(anchorPath)))).toBe(
      "no_anchor_but_non_empty_ledger"
    );
  });

  it("a rotated ledger left without entries or anchor is lost history, not a new volume", () => {
    writeFileSync(
      ledgerPath,
      JSON.stringify({ schema_version: 1, base_seq: 3, carry_prev_hash: "a".repeat(64), entries: [] })
    );
    const ledger = new AuditLedger(ledgerPath);
    const anchor = new HeadHashAnchor(anchorPath);

    expect(classifyAudit(ledger, anchor)).toBe("restored");
    expect(reasonOf(() => assertRestorable(ledger, anchor))).toBe("no_anchor_but_non_empty_ledger");
  });

  it("table: genesis not persisted does not write the anchor; unconfirmed anchor write fails", () => {
    const blockedLedgerPath = join(dataDir, "sub", "ledger.json");
    const ledger = new AuditLedger(blockedLedgerPath); // ENOENT → empty
    const anchor = new HeadHashAnchor(anchorPath);
    writeFileSync(join(dataDir, "sub"), "x"); // block ledger writes

    expect(reasonOf(() => ensureGenesisAnchor(ledger, anchor))).toBe("genesis_not_persisted");
    expect(anchor.count()).toBe(0);
    expect(anchor.latest()).toBeUndefined();
    expect(existsSync(anchorPath)).toBe(false);

    // New, healthy ledger but a sink that does not persist/confirm the anchor.
    const healthyLedger = new AuditLedger(join(dataDir, "healthy-ledger.json"));
    const unconfirmedSink: AnchorSink = {
      append: () => {},
      readAll: () => [],
      isHealthy: () => true,
    };
    const unconfirmedAnchor = new HeadHashAnchor(unconfirmedSink);
    expect(reasonOf(() => ensureGenesisAnchor(healthyLedger, unconfirmedAnchor))).toBe(
      "genesis_anchor_not_persisted"
    );
    expect(unconfirmedAnchor.latest()).toBeUndefined();
  });

  it("simulated abrupt stop after genesis plus traffic (no later anchor) reopens as restored", () => {
    const firstLedger = new AuditLedger(ledgerPath);
    const firstAnchor = new HeadHashAnchor(anchorPath);
    ensureGenesisAnchor(firstLedger, firstAnchor);
    expect(firstLedger.allEntries().map((e) => e.event_class)).toEqual([EventClass.ANCHORING]);
    expect(firstAnchor.latest()?.seq).toBe(0);

    firstLedger.append(EventClass.TOKEN_ISSUANCE, { jti: "j1" });
    firstLedger.append(EventClass.BUYER_AUTHENTICATION, { outcome: "allow" }, { buyer_id: "b1" });

    // New objects read from disk, as after a crash.
    const reopenedLedger = new AuditLedger(ledgerPath);
    const reopenedAnchor = new HeadHashAnchor(anchorPath);
    expect(classifyAudit(reopenedLedger, reopenedAnchor)).toBe("restored");
    expect(assertRestorable(reopenedLedger, reopenedAnchor)).toBe("restored");
    expect(reopenedAnchor.latest()?.seq).toBe(0);
    expect(reopenedLedger.headSeq()).toBe(2);
  });

  it("anchor integrity issues fail closed before classifying a new volume", () => {
    const first = { seq: 0, head_hash: "h0", timestamp: "2026-01-01T00:00:00.000Z" };
    const torn = JSON.stringify(first) + "\n" + '{"seq":1,"head_hash":"tor';
    writeFileSync(anchorPath, torn, "utf-8");
    const ledger = new AuditLedger(ledgerPath);
    const anchor = new HeadHashAnchor(anchorPath);
    expect(reasonOf(() => assertRestorable(ledger, anchor))).toBe("anchor_torn_tail");

    const corruptPath = join(dataDir, "corrupt-anchor.jsonl");
    writeFileSync(
      corruptPath,
      [JSON.stringify(first), "broken", JSON.stringify({ ...first, seq: 2 })].join("\n") + "\n",
      "utf-8"
    );
    const corruptAnchor = new HeadHashAnchor(corruptPath);
    expect(reasonOf(() => assertRestorable(ledger, corruptAnchor))).toBe("anchor_corrupt");
  });

  it("tampered ledger fails restore verification with a wrapped reason", () => {
    const ledger = new AuditLedger(ledgerPath);
    const anchor = new HeadHashAnchor(anchorPath);
    ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "j1" });
    anchor.anchor(ledger.headHash(), ledger.headSeq());

    const raw = JSON.parse(readFileSync(ledgerPath, "utf-8")) as {
      entries: Array<{ payload: Record<string, unknown> }>;
    };
    raw.entries[0].payload = { jti: "forged" };
    writeFileSync(ledgerPath, JSON.stringify(raw), "utf-8");

    const reopened = new AuditLedger(ledgerPath);
    const reason = reasonOf(() => assertRestorable(reopened, anchor));
    expect(reason).toMatch(/replay_failed_at_seq_0/);
  });

  it("anchorLedgerHead is a no-op when empty or already anchored, else anchors the head directly", () => {
    const ledger = new AuditLedger(ledgerPath);
    const anchor = new HeadHashAnchor(anchorPath);

    anchorLedgerHead(ledger, anchor);
    expect(anchor.count()).toBe(0);

    ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "j1" });
    anchorLedgerHead(ledger, anchor);
    expect(anchor.latest()?.head_hash).toBe(ledger.headHash());
    expect(anchor.latest()?.seq).toBe(ledger.headSeq());
    expect(ledger.allEntries().map((e) => e.event_class)).toEqual([EventClass.TOKEN_ISSUANCE]);

    anchorLedgerHead(ledger, anchor);
    expect(anchor.count()).toBe(1); // already anchored → no duplicate
  });

  it("anchorLedgerHead refuses to anchor an unhealthy ledger head", () => {
    const blockedLedgerPath = join(dataDir, "sub2", "ledger.json");
    const ledger = new AuditLedger(blockedLedgerPath);
    writeFileSync(join(dataDir, "sub2"), "x");
    ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "j1" });
    expect(ledger.isPersistenceHealthy()).toBe(false);

    const anchor = new HeadHashAnchor(anchorPath);
    expect(reasonOf(() => anchorLedgerHead(ledger, anchor))).toBe("ledger_not_persisted");
    expect(anchor.count()).toBe(0);
    expect(existsSync(anchorPath)).toBe(false);
  });

  it("anchorLedgerHead throws when the anchor is not confirmed by storage", () => {
    const ledger = new AuditLedger(ledgerPath);
    ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "j1" });
    const unconfirmedSink: AnchorSink = {
      append: () => {},
      readAll: () => [],
      isHealthy: () => true,
    };
    const anchor = new HeadHashAnchor(unconfirmedSink);
    expect(reasonOf(() => anchorLedgerHead(ledger, anchor))).toBe("anchor_not_persisted");
  });
});

describe("openVerifiedAudit — read-only boot checks with module-level DEV paths", () => {
  let dataDir: string;
  let keysDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "verified-open-data-"));
    keysDir = mkdtempSync(join(tmpdir(), "verified-open-keys-"));
  });
  afterEach(() => {
    delete process.env.MCP_DATA_DIR;
    delete process.env.MCP_KEYS_DIR;
    delete process.env.MCP_ANCHOR_SINK;
    vi.resetModules();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(keysDir, { recursive: true, force: true });
  });

  async function loadFresh(extraEnv: NodeJS.ProcessEnv = {}) {
    vi.resetModules();
    process.env.MCP_DATA_DIR = dataDir;
    process.env.MCP_KEYS_DIR = keysDir;
    for (const [key, value] of Object.entries(extraEnv)) process.env[key] = value;
    const open = await import("../src/audit/open.js");
    const ledgerMod = await import("../src/audit/ledger.js");
    const anchorMod = await import("../src/audit/anchor.js");
    return { open, ledgerMod, anchorMod };
  }

  async function seedRestoredLedger(
    events: Array<{ cls: EventClass; payload: Record<string, unknown>; buyer_id?: string }>
  ) {
    const mods = await loadFresh();
    const ledger = new mods.ledgerMod.AuditLedger(join(dataDir, "audit-ledger.json"));
    for (const event of events) {
      ledger.append(event.cls, event.payload, event.buyer_id ? { buyer_id: event.buyer_id } : {});
    }
    const anchor = new mods.anchorMod.HeadHashAnchor(join(dataDir, "anchor-records.json"));
    anchor.anchor(ledger.headHash(), ledger.headSeq());
    return mods;
  }

  it("a new volume creates no files in the data or keys directory", async () => {
    const { open } = await loadFresh();
    const beforeData = snapshotDir(dataDir);
    const beforeKeys = snapshotDir(keysDir);

    const opened = await open.openVerifiedAudit();

    expect(opened.state).toBe("new");
    expect(opened.ledger.size()).toBe(0);
    expect(opened.anchor.latest()).toBeUndefined();
    expect(opened.pseudonyms).toBeDefined();
    expect(snapshotDir(dataDir)).toEqual(beforeData);
    expect(snapshotDir(keysDir)).toEqual(beforeKeys);
  });

  it("a new volume rejects audit_history_missing when a history file has elements, leaving files untouched", async () => {
    const cases: Array<[string, string]> = [
      ["denylist.json", JSON.stringify({ entries: [{ jti: "a", expiresAt: Date.now() + 60_000 }] })],
      ["intents.json", JSON.stringify({ intents: [{ intent_id: "i1" }] })],
      ["ledger-archive.json", JSON.stringify([{ from_seq: 0, to_seq: 0 }])],
    ];
    for (const [name, content] of cases) {
      rmSync(dataDir, { recursive: true, force: true });
      mkdirSync(dataDir);
      const { open } = await loadFresh();
      writeFileSync(join(dataDir, name), content, "utf-8");
      const beforeData = snapshotDir(dataDir);
      const beforeKeys = snapshotDir(keysDir);

      const err = await rejection(() => open.openVerifiedAudit());
      expect(err.reason).toBe("audit_history_missing");
      expect(err.message).toContain(AUDIT_ERROR_PREFIX);
      expect(snapshotDir(dataDir)).toEqual(beforeData);
      expect(snapshotDir(keysDir)).toEqual(beforeKeys);
    }
  });

  it("a new volume rejects audit_history_missing when a history file is unreadable or uninterpretable", async () => {
    const cases: Array<[string, string | null]> = [
      ["denylist.json", "{broken"],
      ["denylist.json", "{}"], // missing entries array
      ["intents.json", "{\"intents\":\"nope\"}"],
      ["ledger-archive.json", "{}"], // not an array
      ["ledger-archive.json", "{broken"],
    ];
    for (const [name, content] of cases) {
      rmSync(dataDir, { recursive: true, force: true });
      mkdirSync(dataDir);
      const { open } = await loadFresh();
      if (content === null) mkdirSync(join(dataDir, name)); // unreadable (EISDIR)
      else writeFileSync(join(dataDir, name), content, "utf-8");
      const beforeData = snapshotDir(dataDir);
      const beforeKeys = snapshotDir(keysDir);

      const err = await rejection(() => open.openVerifiedAudit());
      expect(err.reason).toBe("audit_history_missing");
      expect(snapshotDir(dataDir)).toEqual(beforeData);
      expect(snapshotDir(keysDir)).toEqual(beforeKeys);
    }
  });

  it("a new volume allows empty history files and ignores dsr-state, pseudonym keys and node keys without a ledger", async () => {
    const { open } = await loadFresh();
    writeFileSync(join(dataDir, "denylist.json"), JSON.stringify({ entries: [] }), "utf-8");
    writeFileSync(join(dataDir, "intents.json"), JSON.stringify({ intents: [] }), "utf-8");
    writeFileSync(join(dataDir, "ledger-archive.json"), JSON.stringify([]), "utf-8");
    writeFileSync(
      join(dataDir, "dsr-state.json"),
      JSON.stringify({ schema_version: 1, suppressed: ["x"], restricted: ["buyer-1"] }),
      "utf-8"
    );
    writeFileSync(
      join(dataDir, "pseudonym-keys.json"),
      JSON.stringify({ version: 2, keys: { "buyer-1": { key: "ab", created_at: 1, last_used_at: 1 } } }),
      "utf-8"
    );
    writeFileSync(join(keysDir, "node-rs256.private.jwk.json"), "{}", "utf-8");
    const beforeData = snapshotDir(dataDir);
    const beforeKeys = snapshotDir(keysDir);

    const opened = await open.openVerifiedAudit();

    expect(opened.state).toBe("new");
    expect(snapshotDir(dataDir)).toEqual(beforeData);
    expect(snapshotDir(keysDir)).toEqual(beforeKeys);
  });

  it("denylist absence: live token revocation rejects and present denylist opens; rejection changes nothing", async () => {
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const { open } = await seedRestoredLedger([
      { cls: EventClass.TOKEN_REVOCATION, payload: { revoked_until: future } },
    ]);
    const beforeData = snapshotDir(dataDir);
    const beforeKeys = snapshotDir(keysDir);

    const err = await rejection(() => open.openVerifiedAudit());
    expect(err.reason).toBe("denylist_missing");
    expect(snapshotDir(dataDir)).toEqual(beforeData);
    expect(snapshotDir(keysDir)).toEqual(beforeKeys);

    writeFileSync(join(dataDir, "denylist.json"), JSON.stringify({ entries: [] }), "utf-8");
    const opened = await open.openVerifiedAudit();
    expect(opened.state).toBe("restored");
    expect(opened.ledger.size()).toBe(1);
  });

  it("intent store absence: live intent rejects and present intents.json opens; rejection changes nothing", async () => {
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const { open } = await seedRestoredLedger([
      {
        cls: EventClass.INTENT_CREATED,
        payload: { intent_id: "i1", family_id: "f1", period: "2026-Q1", expires_at: future },
      },
    ]);
    const beforeData = snapshotDir(dataDir);
    const beforeKeys = snapshotDir(keysDir);

    const err = await rejection(() => open.openVerifiedAudit());
    expect(err.reason).toBe("intent_store_missing");
    expect(snapshotDir(dataDir)).toEqual(beforeData);
    expect(snapshotDir(keysDir)).toEqual(beforeKeys);

    writeFileSync(join(dataDir, "intents.json"), JSON.stringify({ intents: [] }), "utf-8");
    const opened = await open.openVerifiedAudit();
    expect(opened.state).toBe("restored");
  });

  it("pseudonym key absence: a pseudonymized buyer entry rejects and present keys open; rejection changes nothing", async () => {
    const { open } = await seedRestoredLedger([
      { cls: EventClass.BUYER_AUTHENTICATION, payload: { outcome: "allow" }, buyer_id: "buyer-1" },
    ]);
    expect(JSON.stringify(JSON.parse(readFileSync(join(dataDir, "audit-ledger.json"), "utf-8")))).toContain("psn_");
    const beforeData = snapshotDir(dataDir);
    const beforeKeys = snapshotDir(keysDir);

    const err = await rejection(() => open.openVerifiedAudit());
    expect(err.reason).toBe("pseudonym_keys_missing");
    expect(snapshotDir(dataDir)).toEqual(beforeData);
    expect(snapshotDir(keysDir)).toEqual(beforeKeys);

    writeFileSync(join(dataDir, "pseudonym-keys.json"), JSON.stringify({ version: 2, keys: {} }), "utf-8");
    const opened = await open.openVerifiedAudit();
    expect(opened.state).toBe("restored");
  });

  it("ledger archive absence: a rotated ledger rejects and present archive opens; rejection changes nothing", async () => {
    const { open, ledgerMod, anchorMod } = await loadFresh();
    const ledger = new ledgerMod.AuditLedger(join(dataDir, "audit-ledger.json"));
    ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "j1" });
    ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "j2" });
    ledger.rotateOut(Date.now() + 60_000); // rotate everything out
    ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "j3" }); // first retained entry has seq > 0
    const anchor = new anchorMod.HeadHashAnchor(join(dataDir, "anchor-records.json"));
    anchor.anchor(ledger.headHash(), ledger.headSeq());

    const beforeData = snapshotDir(dataDir);
    const beforeKeys = snapshotDir(keysDir);

    const err = await rejection(() => open.openVerifiedAudit());
    expect(err.reason).toBe("ledger_archive_missing");
    expect(snapshotDir(dataDir)).toEqual(beforeData);
    expect(snapshotDir(keysDir)).toEqual(beforeKeys);

    writeFileSync(join(dataDir, "ledger-archive.json"), JSON.stringify([]), "utf-8");
    const opened = await open.openVerifiedAudit();
    expect(opened.state).toBe("restored");
    expect(opened.ledger.size()).toBe(1);
  });

  it("an emptied rotated ledger (headSeq >= 0) also requires the archive", async () => {
    const { open, ledgerMod, anchorMod } = await loadFresh();
    const ledger = new ledgerMod.AuditLedger(join(dataDir, "audit-ledger.json"));
    ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "j1" });
    ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "j2" });
    ledger.rotateOut(Date.now() + 60_000);
    expect(ledger.size()).toBe(0);
    expect(ledger.headSeq()).toBeGreaterThanOrEqual(0);
    const carryHash = ledger.allEntries()[0]?.hash;
    expect(carryHash).toBeUndefined();
    // Anchor the carried hash at the last rotated seq, which is what hashAt(baseSeq - 1) resolves.
    const lastSeq = ledger.headSeq();
    const carried = (ledger as unknown as { carryPrevHash: string }).carryPrevHash;
    expect(carried).not.toBe("");
    writeFileSync(
      join(dataDir, "anchor-records.json"),
      JSON.stringify({ seq: lastSeq, head_hash: carried, timestamp: new Date().toISOString() }) + "\n",
      "utf-8"
    );

    const err = await rejection(() => open.openVerifiedAudit());
    expect(err.reason).toBe("ledger_archive_missing");

    writeFileSync(join(dataDir, "ledger-archive.json"), JSON.stringify([]), "utf-8");
    const opened = await open.openVerifiedAudit();
    expect(opened.state).toBe("restored");
  });

  it("expired revocations and finished or expired intents do not require overlay files", async () => {
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const past = new Date(Date.now() - 86_400_000).toISOString();
    const { open } = await seedRestoredLedger([
      { cls: EventClass.TOKEN_REVOCATION, payload: { revoked_until: past } },
      {
        cls: EventClass.INTENT_CREATED,
        payload: { intent_id: "i-revoked", family_id: "f1", period: "2026-Q1", expires_at: future },
      },
      { cls: EventClass.INTENT_REVOKED, payload: { intent_id: "i-revoked" } },
      {
        cls: EventClass.INTENT_CREATED,
        payload: { intent_id: "i-expired", family_id: "f1", period: "2026-Q1", expires_at: future },
      },
      { cls: EventClass.INTENT_EXPIRED, payload: { intent_id: "i-expired", expires_at: future } },
      {
        cls: EventClass.INTENT_CREATED,
        payload: { intent_id: "i-old", family_id: "f1", period: "2026-Q1", expires_at: past },
      },
    ]);

    const opened = await open.openVerifiedAudit();

    expect(opened.state).toBe("restored");
    expect(existsSync(join(dataDir, "denylist.json"))).toBe(false);
    expect(existsSync(join(dataDir, "intents.json"))).toBe(false);
  });

  it("fails closed on a torn anchor without creating or modifying any file", async () => {
    const { open } = await loadFresh();
    const good: AnchorRecord = { seq: 0, head_hash: "abc", timestamp: new Date().toISOString() };
    writeFileSync(
      join(dataDir, "anchor-records.json"),
      JSON.stringify(good) + "\n" + '{"seq":1,"head_hash":"tor',
      "utf-8"
    );
    const beforeData = snapshotDir(dataDir);
    const beforeKeys = snapshotDir(keysDir);

    const err = await rejection(() => open.openVerifiedAudit());
    expect(err.reason).toBe("anchor_torn_tail");
    expect(snapshotDir(dataDir)).toEqual(beforeData);
    expect(snapshotDir(keysDir)).toEqual(beforeKeys);
  });
});

// Type-level smoke check that the exported state union matches the contract.
const states: AuditVolumeState[] = ["new", "incomplete_genesis", "restored"];
void states;
