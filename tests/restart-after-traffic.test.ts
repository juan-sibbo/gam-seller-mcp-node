import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLedger, createMemoryLedger } from "../src/audit/ledger.js";
import { createMemoryAnchor, HeadHashAnchor, verifyAfterRestore } from "../src/audit/anchor.js";
import { PseudonymService } from "../src/audit/pseudonym.js";
import { EventClass } from "../src/audit/event.js";
import { anchorHead, startGamRefresh, verifyRestoredLedger } from "../src/server.js";
import type { GamForecastSource } from "../src/forecast/gam-source.js";

// Regression: a node that served ANY audited traffic after its last anchor could not restart.
// Boot anchors the head and appends an ANCHORING event (so the head moves past the anchor at
// once), and anchoring then runs only every 60 min. Startup verification required the latest
// anchor to equal the CURRENT head, so the next boot — graceful restart or crash — failed
// head_hash_mismatch. The anchor pins a PREFIX of the chain: entries after it are the legitimate
// unanchored tail (the ratified 60-min exposure window), verified by chain replay.

const verify = (ledger: ReturnType<typeof createMemoryLedger>, anchor: ReturnType<typeof createMemoryAnchor>) =>
  verifyAfterRestore(ledger.headHash(), () => ledger.replayVerify(), anchor, (seq) => ledger.hashAt(seq));

describe("restart after traffic (anchor pins a prefix, not the head)", () => {
  it("a node that served traffic after its boot anchor restarts clean", () => {
    const ledger = createMemoryLedger();
    const anchor = createMemoryAnchor();
    ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "j1" });
    anchorHead(ledger, anchor); // boot: anchor + trailing ANCHORING event
    ledger.append(EventClass.BUYER_AUTHENTICATION, {}, { buyer_id: "b1" }); // traffic
    ledger.append(EventClass.INTENT_CREATED, {}, { buyer_id: "b1" });

    const result = verify(ledger, anchor);
    expect(result.valid).toBe(true);
    expect(result.replayResult?.valid).toBe(true);
  });

  it("detects a rewritten anchored prefix (recomputed chain)", () => {
    const honest = createMemoryLedger();
    const anchor = createMemoryAnchor();
    honest.append(EventClass.BUYER_AUTHENTICATION, { outcome: "denied" }, { buyer_id: "b1" });
    anchor.anchor(honest.headHash(), honest.headSeq());

    // Operator rewrites history: an internally consistent chain with different content.
    const forged = createMemoryLedger();
    forged.append(EventClass.BUYER_AUTHENTICATION, { outcome: "ok" }, { buyer_id: "b1" });
    forged.append(EventClass.SCOPE_RESOLUTION, {}, { buyer_id: "b1" });

    const result = verify(forged, anchor);
    expect(result.valid).toBe(false);
    expect(result.error).toBe("anchored_prefix_mismatch");
  });

  it("detects truncation below the anchored entry", () => {
    const full = createMemoryLedger();
    const anchor = createMemoryAnchor();
    full.append(EventClass.BUYER_AUTHENTICATION, {});
    full.append(EventClass.SCOPE_RESOLUTION, {});
    anchor.anchor(full.headHash(), full.headSeq()); // anchored seq 1

    const truncated = createMemoryLedger();
    truncated.append(EventClass.BUYER_AUTHENTICATION, {});

    const result = verify(truncated, anchor);
    expect(result.valid).toBe(false);
    expect(result.error).toBe("anchored_entry_missing");
  });
});

// Boot as main() runs it, against files on disk: open the ledger and anchor, verify the restored
// chain, anchor the head.
describe("RESTORE event across restarts", () => {
  let dir: string;
  const p = (name: string) => join(dir, name);
  const open = () => new AuditLedger(p("ledger.json"), new PseudonymService(p("pk.json")));
  const boot = (): AuditLedger => {
    const ledger = open();
    const anchor = new HeadHashAnchor(p("anchor.json"));
    verifyRestoredLedger(ledger, anchor);
    anchorHead(ledger, anchor);
    return ledger;
  };
  const classes = (ledger: AuditLedger) => ledger.allEntries().map((e) => e.event_class);
  const issueTokenAndAnchor = (): AuditLedger => {
    const ledger = open();
    ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "j1" });
    anchorHead(ledger, new HeadHashAnchor(p("anchor.json")));
    return ledger;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "restore-event-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("a first boot restores nothing and records nothing", () => {
    expect(classes(boot())).toEqual([]);
  });

  it("a restart after traffic records one RESTORE, covered by the boot anchor", () => {
    const first = issueTokenAndAnchor();
    first.append(EventClass.BUYER_AUTHENTICATION, {}, { buyer_id: "b1" });
    const headBeforeRestart = first.headSeq();

    const restarted = boot();

    const restore = restarted.allEntries().find((e) => e.event_class === EventClass.RESTORE);
    expect(restore?.payload).toEqual({ restored_head_seq: headBeforeRestart, anchor_seq: 0 });
    expect(classes(restarted).slice(-2)).toEqual([EventClass.RESTORE, EventClass.ANCHORING]);
    expect(new HeadHashAnchor(p("anchor.json")).latest()?.seq).toBe(restore?.seq);
  });

  it("every restart verifies and records its own RESTORE", () => {
    issueTokenAndAnchor();

    boot();
    const third = boot();

    expect(classes(third).filter((c) => c === EventClass.RESTORE)).toHaveLength(2);
    expect(third.replayVerify().valid).toBe(true);
  });

  it("a suspect chain refuses to boot and records nothing", () => {
    issueTokenAndAnchor();
    const tampered = JSON.parse(readFileSync(p("ledger.json"), "utf-8"));
    tampered.entries[0].payload = { jti: "forged" };
    writeFileSync(p("ledger.json"), JSON.stringify(tampered));

    expect(() => boot()).toThrow(/ledger integrity check failed/);
    expect(classes(open())).not.toContain(EventClass.RESTORE);
  });
});

describe("fresh live-GAM node restarts before its first hourly anchor", () => {
  let dir: string;
  const p = (name: string) => join(dir, name);
  const gamSource = {
    refresh: async () => ({ ok: 0, failed: 4, skipped: 0, errors: [] }),
    snapshotSize: () => 0,
  } as unknown as GamForecastSource;
  const boot = async (): Promise<AuditLedger> => {
    const ledger = new AuditLedger(p("ledger.json"), new PseudonymService(p("pk.json")));
    const anchor = new HeadHashAnchor(p("anchor.json"));
    verifyRestoredLedger(ledger, anchor);
    anchorHead(ledger, anchor);
    await startGamRefresh(gamSource, ledger, anchor);
    return ledger;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gam-first-boot-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("the initial snapshot fill is anchored, so a restart with no buyer traffic verifies", async () => {
    await boot();

    const restarted = await boot();

    expect(restarted.allEntries().map((e) => e.event_class)).toContain(EventClass.RESTORE);
    expect(restarted.replayVerify().valid).toBe(true);
  });
});
