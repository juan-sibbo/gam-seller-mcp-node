import { describe, it, expect, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { IntentStore } from "../src/intent/store.js";
import { buildServer, revokeUnentitledIntents, sweepExpiredIntents } from "../src/server.js";
import { createMemoryIntentStore } from "../src/intent/store.js";
import { CatalogStore, TEST_CATALOG_CONFIG } from "../src/catalog/store.js";
import { AuditLedger, createMemoryLedger } from "../src/audit/ledger.js";
import { PseudonymService } from "../src/audit/pseudonym.js";
import { EventClass } from "../src/audit/event.js";
import { ReplayGuard } from "../src/audit/replay.js";
import { generateDevKeyPair } from "../src/identity/jwk.js";
import { TokenIssuer } from "../src/identity/issuer.js";
import { TokenValidator } from "../src/identity/validator.js";
import { createMemoryDenylist } from "../src/identity/denylist.js";
import { BUYER_ISS, BUYER_AUD } from "../src/identity/types.js";
import { WellKnownService } from "../src/discovery/well-known.js";
import { TEST_DEPLOYMENT_CONFIG } from "../src/config/deployment.js";
import { PricingStore, TEST_PRICING_CONFIG } from "../src/pricing/store.js";
import { ForecastEngine } from "../src/forecast/engine.js";
import { EntitlementStore, TEST_ENTITLEMENTS_INTENT_CONFIG } from "../src/policy/entitlements.js";
import { RateLimiter } from "../src/rate-limiter/limiter.js";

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

  it("holds intents on a family granted in buyer_access but not defined in catalog.json", () => {
    const danglingCatalog = new CatalogStore({
      families: TEST_CATALOG_CONFIG.families,
      buyer_access: { [BUYER]: ["display-ros", "not-defined"] },
    });
    const store = createMemoryIntentStore();
    const ledger = createMemoryLedger();
    const held = intentOn(store, "not-defined");

    const { result, printed } = withStderr(() =>
      revokeUnentitledIntents(store, danglingCatalog, ledger, {}, false)
    );

    expect(result).toEqual([]);
    expect(store.byBuyer(BUYER).map((i) => i.intent_id)).toEqual([held.intent_id]);
    expect(revokedEvents(ledger)).toEqual([]);
    expect(printed).toContain("not defined in catalog.json");
    expect(printed).toContain(held.intent_id);
    expect(printed).toContain("MCP_FORCE_INTENT_RECONCILE=1");
  });

  it("revokes a dangling family grant when MCP_FORCE_INTENT_RECONCILE=1", () => {
    const danglingCatalog = new CatalogStore({
      families: TEST_CATALOG_CONFIG.families,
      buyer_access: { [BUYER]: ["display-ros", "not-defined"] },
    });
    const store = createMemoryIntentStore();
    const ledger = createMemoryLedger();
    const held = intentOn(store, "not-defined");

    const { result } = withStderr(() =>
      revokeUnentitledIntents(store, danglingCatalog, ledger, { MCP_FORCE_INTENT_RECONCILE: "1" }, false)
    );

    expect(result.map((i) => i.intent_id)).toEqual([held.intent_id]);
    expect(store.byBuyer(BUYER)).toEqual([]);
    expect(revokedEvents(ledger).map((e) => e.payload)).toEqual([
      { intent_id: held.intent_id, reason: "family_not_entitled" },
    ]);
  });

  it("revokes a legitimate withdrawal when nobody grants the family anymore", () => {
    const withdrawnCatalog = new CatalogStore({
      families: TEST_CATALOG_CONFIG.families.filter((f) => f.family_id !== "branded-content"),
      buyer_access: { [BUYER]: ["display-ros"] },
    });
    const store = createMemoryIntentStore();
    const ledger = createMemoryLedger();
    const stray = intentOn(store, "branded-content");

    const { result } = withStderr(() =>
      revokeUnentitledIntents(store, withdrawnCatalog, ledger, {}, false)
    );

    expect(result.map((i) => i.intent_id)).toEqual([stray.intent_id]);
    expect(store.byBuyer(BUYER)).toEqual([]);
    expect(revokedEvents(ledger)).toHaveLength(1);
  });
});

describe("single terminal event per intent", () => {
  it("does not append a second terminal event after a failed reconciliation, reconcile, sweep or revoke_intent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "intent-terminal-"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const ledger = new AuditLedger(join(dir, "ledger.json"), new PseudonymService(join(dir, "pk.json")));
      ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "seed" });

      const store = createMemoryIntentStore();
      const stray = intentOn(store, "branded-content");
      const terminalFor = (id: string) =>
        ledger
          .allEntries()
          .filter(
            (e) =>
              (e.event_class === EventClass.INTENT_REVOKED || e.event_class === EventClass.INTENT_EXPIRED) &&
              e.payload.intent_id === id
          );

      mkdirSync(join(dir, "ledger.json.tmp"));
      expect(revokeUnentitledIntents(store, catalog, ledger, {}, false)).toEqual([]);
      expect(ledger.isPersistenceHealthy()).toBe(false);
      expect(store.byBuyer(BUYER).map((i) => i.intent_id)).toEqual([stray.intent_id]);
      expect(terminalFor(stray.intent_id)).toHaveLength(1);

      revokeUnentitledIntents(store, catalog, ledger, {}, false);
      expect(terminalFor(stray.intent_id)).toHaveLength(1);
      expect(store.byBuyer(BUYER).map((i) => i.intent_id)).toEqual([stray.intent_id]);

      rmSync(join(dir, "ledger.json.tmp"), { recursive: true, force: true });
      ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "heal" });
      expect(ledger.isPersistenceHealthy()).toBe(true);
      const again = revokeUnentitledIntents(store, catalog, ledger, {}, false);
      expect(again.map((i) => i.intent_id)).toEqual([stray.intent_id]);
      expect(store.byBuyer(BUYER)).toEqual([]);
      expect(terminalFor(stray.intent_id)).toHaveLength(1);

      const sweepStore = createMemoryIntentStore();
      const lapsed = intentOn(sweepStore, "display-ros", new Date(Date.now() - 60 * 60 * 1000));
      ledger.append(
        EventClass.INTENT_REVOKED,
        { intent_id: lapsed.intent_id, reason: "family_not_entitled" },
        { buyer_id: BUYER }
      );
      sweepExpiredIntents(sweepStore, ledger, new Date());
      expect(sweepStore.byBuyer(BUYER)).toEqual([]);
      expect(terminalFor(lapsed.intent_id)).toHaveLength(1);

      const revokeStore = createMemoryIntentStore();
      const active = intentOn(revokeStore, "display-ros");
      ledger.append(
        EventClass.INTENT_REVOKED,
        { intent_id: active.intent_id, reason: "family_not_entitled" },
        { buyer_id: BUYER }
      );

      const keyPair = await generateDevKeyPair();
      const issuer = new TokenIssuer(keyPair.privateKey);
      const validator = new TokenValidator(keyPair.publicKey, createMemoryDenylist(), BUYER_ISS, BUYER_AUD);
      const wellKnown = new WellKnownService(keyPair.privateKey, keyPair.publicKey, TEST_DEPLOYMENT_CONFIG);
      const server = buildServer({
        store: new EntitlementStore(TEST_ENTITLEMENTS_INTENT_CONFIG),
        issuer,
        validator,
        wellKnown,
        catalog,
        pricingStore: new PricingStore(TEST_PRICING_CONFIG),
        rateLimiter: new RateLimiter(),
        forecastEngine: new ForecastEngine(),
        forecastRateLimiter: new RateLimiter(),
        ledger,
        replayGuard: new ReplayGuard(),
        requireIdempotencyKey: false,
        intentStore: revokeStore,
      });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "terminal-test", version: "0" });
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        const { token } = await issuer.issue(BUYER, BUYER_AUD);
        const res = await client.callTool({
          name: "revoke_intent",
          arguments: { intent_id: active.intent_id, token, client_request_id: randomUUID() },
        });
        expect(res.isError).not.toBe(true);
        const body = JSON.parse((res.content as Array<{ text: string }>)[0].text) as { intent_id: string; status: string };
        expect(body).toMatchObject({ intent_id: active.intent_id, status: "revoked" });
        expect(revokeStore.byBuyer(BUYER)).toEqual([]);
        expect(terminalFor(active.intent_id)).toHaveLength(1);
      } finally {
        await client.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }
    } finally {
      stderr.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
