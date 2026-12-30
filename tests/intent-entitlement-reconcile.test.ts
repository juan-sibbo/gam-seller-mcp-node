import { describe, it, expect, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { IntentStore } from "../src/intent/store.js";
import { revokeUnentitledIntents } from "../src/server.js";
import { createMemoryIntentStore } from "../src/intent/store.js";
import { CatalogStore, TEST_CATALOG_CONFIG } from "../src/catalog/store.js";
import { AuditLedger, createMemoryLedger } from "../src/audit/ledger.js";
import { PseudonymService } from "../src/audit/pseudonym.js";
import { EventClass } from "../src/audit/event.js";

// test-buyer-001 is granted display-ros and video-pre-roll in TEST_CATALOG_CONFIG, not branded-content.
const BUYER = "test-buyer-001";
const GHOST = "ghost-buyer";
const catalog = new CatalogStore(TEST_CATALOG_CONFIG);

function intentOn(store: IntentStore, family_id: string, now?: Date, buyer_id: string = BUYER) {
  return store.create({
    now,
    buyer_id,
    family_id,
    period: "Q4-2026",
    firm_price: 4.5,
    currency: "EUR",
    price_valid_until: "2099-01-01T00:00:00Z",
  });
}

describe("boot reconciliation: active intents only on granted families", () => {
  it("revokes an active intent on a family the buyer is not granted, and audits it", () => {
    const store = createMemoryIntentStore();
    const ledger = createMemoryLedger();
    const stray = intentOn(store, "branded-content");

    const revoked = revokeUnentitledIntents(store, catalog, ledger);

    expect(revoked.map((i) => i.intent_id)).toEqual([stray.intent_id]);
    expect(store.byBuyer(BUYER)).toEqual([]);
    const events = ledger.allEntries().filter((e) => e.event_class === EventClass.INTENT_REVOKED);
    expect(events.map((e) => e.payload)).toEqual([{ intent_id: stray.intent_id, reason: "family_not_entitled" }]);
  });

  it("keeps intents on granted families and is idempotent", () => {
    const store = createMemoryIntentStore();
    const ledger = createMemoryLedger();
    const kept = intentOn(store, "display-ros");
    intentOn(store, "branded-content");

    revokeUnentitledIntents(store, catalog, ledger);
    const second = revokeUnentitledIntents(store, catalog, ledger);

    expect(second).toEqual([]);
    expect(store.byBuyer(BUYER).map((i) => i.intent_id)).toEqual([kept.intent_id]);
    expect(ledger.allEntries().filter((e) => e.event_class === EventClass.INTENT_REVOKED)).toHaveLength(1);
  });
});

describe("boot reconciliation edge cases", () => {
  it("leaves a lapsed intent on an ungranted family to the expiry sweep", () => {
    const store = createMemoryIntentStore();
    const ledger = createMemoryLedger();
    intentOn(store, "branded-content", new Date("2026-01-01T00:00:00Z"));

    expect(revokeUnentitledIntents(store, catalog, ledger)).toEqual([]);
    expect(store.sweepExpired().map((i) => i.status)).toEqual(["expired"]);
  });

  it("persists the revocation, so a reloaded store no longer holds the intent", () => {
    const dir = mkdtempSync(join(tmpdir(), "intent-reconcile-"));
    try {
      const path = join(dir, "intents.json");
      intentOn(new IntentStore(undefined, path), "branded-content");

      revokeUnentitledIntents(new IntentStore(undefined, path), catalog, createMemoryLedger());

      expect(new IntentStore(undefined, path).byBuyer(BUYER)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("boot reconciliation audits before it mutates", () => {
  it("leaves every intent stored and prints the ids when an audit append fails part way", () => {
    const dir = mkdtempSync(join(tmpdir(), "intent-reconcile-"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const path = join(dir, "intents.json");
      const seed = new IntentStore(undefined, path);
      const ids = [intentOn(seed, "branded-content"), intentOn(seed, "branded-content"), intentOn(seed, "display-ros")].map((i) => i.intent_id);
      const ledger = createMemoryLedger();
      const append = ledger.append.bind(ledger);
      let revocations = 0;
      ledger.append = (event_class, ...rest) => {
        if (event_class === EventClass.INTENT_REVOKED && ++revocations === 2) throw new Error("ledger write failed");
        return append(event_class, ...rest);
      };

      expect(() => revokeUnentitledIntents(new IntentStore(undefined, path), catalog, ledger)).toThrow("ledger write failed");

      expect(new IntentStore(undefined, path).byBuyer(BUYER).map((i) => i.intent_id).sort()).toEqual([...ids].sort());
      const printed = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(printed).toContain(ids[0]);
      expect(printed).toContain(ids[1]);
    } finally {
      stderr.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("boot reconciliation safety valve", () => {
  const revokedEvents = (ledger: ReturnType<typeof createMemoryLedger>) =>
    ledger.allEntries().filter((e) => e.event_class === EventClass.INTENT_REVOKED);

  function withStderr<T>(fn: () => T): { result: T; printed: string } {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const result = fn();
      return { result, printed: stderr.mock.calls.map(([chunk]) => String(chunk)).join("") };
    } finally {
      stderr.mockRestore();
    }
  }

  it("skips reconciliation in demo mode and says so", () => {
    const store = createMemoryIntentStore();
    const ledger = createMemoryLedger();
    const stray = intentOn(store, "branded-content");

    const { result, printed } = withStderr(() => revokeUnentitledIntents(store, catalog, ledger, {}, true));

    expect(result).toEqual([]);
    expect(store.byBuyer(BUYER).map((i) => i.intent_id)).toEqual([stray.intent_id]);
    expect(revokedEvents(ledger)).toEqual([]);
    expect(printed).toMatch(/demo/i);
  });

  it("revokes a withdrawn grant even when it covers every active intent", () => {
    const store = createMemoryIntentStore();
    const ledger = createMemoryLedger();
    intentOn(store, "branded-content");
    intentOn(store, "branded-content");

    const { result } = withStderr(() => revokeUnentitledIntents(store, catalog, ledger, {}, false));

    expect(result).toHaveLength(2);
    expect(store.byBuyer(BUYER)).toEqual([]);
    expect(revokedEvents(ledger)).toHaveLength(2);
  });

  it("holds the intents of a buyer missing from catalog.json, names them, and revokes the rest", () => {
    const store = createMemoryIntentStore();
    const ledger = createMemoryLedger();
    const held = intentOn(store, "display-ros", undefined, GHOST);
    const stray = intentOn(store, "branded-content");

    const { result, printed } = withStderr(() => revokeUnentitledIntents(store, catalog, ledger, {}, false));

    expect(result.map((i) => i.intent_id)).toEqual([stray.intent_id]);
    expect(store.byBuyer(GHOST).map((i) => i.intent_id)).toEqual([held.intent_id]);
    expect(printed).toContain("MCP_FORCE_INTENT_RECONCILE=1");
    expect(printed).toContain(held.intent_id);
  });

  for (const value of ["1", "true", "YES"]) {
    it(`revokes the intents of a missing buyer when MCP_FORCE_INTENT_RECONCILE=${value}`, () => {
      const store = createMemoryIntentStore();
      const ledger = createMemoryLedger();
      intentOn(store, "display-ros", undefined, GHOST);

      const { result } = withStderr(() => revokeUnentitledIntents(store, catalog, ledger, { MCP_FORCE_INTENT_RECONCILE: value }, false));

      expect(result).toHaveLength(1);
      expect(store.byBuyer(GHOST)).toEqual([]);
    });
  }

  it("keeps the intents stored when the ledger cannot persist the revocations", () => {
    const dir = mkdtempSync(join(tmpdir(), "reconcile-ro-"));
    try {
      const ledger = new AuditLedger(join(dir, "ledger.json"), new PseudonymService(join(dir, "pk.json")));
      ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "j1" });
      chmodSync(dir, 0o500);
      const store = createMemoryIntentStore();
      const stray = intentOn(store, "branded-content");

      const { result } = withStderr(() => revokeUnentitledIntents(store, catalog, ledger, {}, false));

      expect(ledger.isPersistenceHealthy()).toBe(false);
      expect(result).toEqual([]);
      expect(store.byBuyer(BUYER).map((i) => i.intent_id)).toEqual([stray.intent_id]);
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
