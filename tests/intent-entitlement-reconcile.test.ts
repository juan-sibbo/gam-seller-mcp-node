import { describe, it, expect } from "vitest";
import { revokeUnentitledIntents } from "../src/server.js";
import { createMemoryIntentStore } from "../src/intent/store.js";
import { CatalogStore, TEST_CATALOG_CONFIG } from "../src/catalog/store.js";
import { createMemoryLedger } from "../src/audit/ledger.js";
import { EventClass } from "../src/audit/event.js";

// test-buyer-001 is granted display-ros and video-pre-roll in TEST_CATALOG_CONFIG, not branded-content.
const BUYER = "test-buyer-001";
const catalog = new CatalogStore(TEST_CATALOG_CONFIG);

function intentOn(store: ReturnType<typeof createMemoryIntentStore>, family_id: string) {
  return store.create({
    buyer_id: BUYER,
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
