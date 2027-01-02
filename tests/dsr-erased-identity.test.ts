import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "crypto";
import { setupFamilyServer, BUYER, ENTITLED_FAMILY, responseText } from "./support/family-server.js";
import { EntitlementStore } from "../src/policy/entitlements.js";
import { AllowedSurface } from "../src/policy/types.js";
import { EventClass } from "../src/audit/event.js";
import { RateLimiter } from "../src/rate-limiter/limiter.js";
import { ReplayGuard } from "../src/audit/replay.js";

// E05-4 — the erased-buyer barriers in front of authentication and issuance. In-memory only:
// here the pseudonym service has NO blockErased installed, so the authenticate gate is tested
// on its own.

function storeWithBuyer(): EntitlementStore {
  return new EntitlementStore({
    entitlements: [
      {
        buyer_id: BUYER,
        surfaces: [AllowedSurface.PRODUCT_DISCOVERY, AllowedSurface.FORECAST, AllowedSurface.INTENT],
        scopes: ["gam.readonly"],
        phase: "phase-1-readonly",
      },
    ],
  });
}

const TOOL_CALLS: Array<{ name: string; args: Record<string, unknown> }> = [
  { name: "discover_products", args: {} },
  { name: "get_forecast", args: { family_id: ENTITLED_FAMILY, period: "2026-10" } },
  { name: "check_availability", args: { family_id: ENTITLED_FAMILY, period: "2026-10", impressions: 1000 } },
  { name: "create_intent", args: { family_id: ENTITLED_FAMILY, period: "2026-10", price_ref: 1 } },
  { name: "revoke_intent", args: { intent_id: randomUUID() } },
];

function normalized(res: Awaited<ReturnType<Awaited<ReturnType<typeof setupFamilyServer>>["call"]>>): string {
  const parsed = JSON.parse(responseText(res)) as Record<string, unknown>;
  delete parsed["request_id"];
  return JSON.stringify(parsed);
}

describe("erased buyer identity barriers (in memory)", () => {
  it("D1: every authenticated tool denies an erased buyer without minting a key", async () => {
    const store = storeWithBuyer();
    store.remove(BUYER);
    const { call, ledger } = await setupFamilyServer(undefined, { store });
    const pseudonyms = ledger.getPseudonyms();

    for (const { name, args } of TOOL_CALLS) {
      const before = ledger.allEntries().length;
      const res = await call(name, args);
      expect(res.isError, name).toBe(true);
      const text = responseText(res);
      expect(JSON.parse(text)).toMatchObject({ code: "AUTH_FAILED" });

      const added = ledger.allEntries().slice(before);
      expect(added, name).toHaveLength(1);
      const event = added[0]!;
      expect(event.event_class, name).toBe(EventClass.BUYER_AUTHENTICATION);
      expect(event.payload["outcome"], name).toBe("deny");
      expect(event.buyer_id, name).toBeUndefined();
      expect(event.payload["buyer_id"], name).toBeUndefined();
      expect(pseudonyms.hasKey(BUYER), name).toBe(false);
      expect(JSON.stringify(ledger.allEntries())).not.toContain(BUYER);
    }
  });

  it("D2: erased, restricted and unconfigured buyers get identical responses except request_id", async () => {
    const erasedStore = storeWithBuyer();
    erasedStore.remove(BUYER);
    const restrictedStore = storeWithBuyer();
    restrictedStore.suspend(BUYER);
    const unknownStore = new EntitlementStore({ entitlements: [] });

    const erased = await setupFamilyServer(undefined, { store: erasedStore });
    const restricted = await setupFamilyServer(undefined, { store: restrictedStore });
    const unknown = await setupFamilyServer(undefined, { store: unknownStore });

    const responses = await Promise.all(
      [erased, restricted, unknown].map(async (s) => {
        const res = await s.call("discover_products", {});
        expect(res.isError).toBe(true);
        return normalized(res);
      })
    );
    expect(responses[0]).toBe(responses[1]);
    expect(responses[0]).toBe(responses[2]);
  });

  it("D3: a restricted buyer with a valid token is denied and its events carry its pseudonym", async () => {
    const store = storeWithBuyer();
    store.suspend(BUYER);
    const { call, ledger } = await setupFamilyServer(undefined, { store });
    const before = ledger.allEntries().length;
    const res = await call("discover_products", {});
    expect(res.isError).toBe(true);
    expect(JSON.parse(responseText(res))).toMatchObject({ code: "AUTH_FAILED" });

    const added = ledger.allEntries().slice(before);
    expect(added.length).toBeGreaterThan(0);
    for (const event of added) {
      expect(typeof event.buyer_id).toBe("string");
      expect(event.buyer_id).toMatch(/^psn_/);
    }
  });

  it("D4: an erased buyer never reaches rateLimiter.check or replayGuard.claim", async () => {
    const store = storeWithBuyer();
    store.remove(BUYER);
    const limiter = new RateLimiter(0);
    const replayGuard = new ReplayGuard();
    const check = vi.spyOn(limiter, "check");
    const claim = vi.spyOn(replayGuard, "claim");
    const { call } = await setupFamilyServer(undefined, {
      store,
      rateLimiter: limiter,
      forecastRateLimiter: limiter,
      availabilityRateLimiter: limiter,
      intentRateLimiter: limiter,
      revokeIntentRateLimiter: limiter,
      replayGuard,
    });

    const res = await call("discover_products", {});
    expect(res.isError).toBe(true);
    expect(check).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });
});
