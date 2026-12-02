import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/server.js";
import { generateDevKeyPair } from "../src/identity/jwk.js";
import { TokenIssuer } from "../src/identity/issuer.js";
import { TokenValidator } from "../src/identity/validator.js";
import { createMemoryDenylist } from "../src/identity/denylist.js";
import { BUYER_ISS, BUYER_AUD } from "../src/identity/types.js";
import { WellKnownService } from "../src/discovery/well-known.js";
import { TEST_DEPLOYMENT_CONFIG } from "../src/config/deployment.js";
import { CatalogStore, TEST_CATALOG_CONFIG } from "../src/catalog/store.js";
import { PricingStore, TEST_PRICING_CONFIG } from "../src/pricing/store.js";
import { EntitlementStore } from "../src/policy/entitlements.js";
import { AllowedSurface } from "../src/policy/types.js";
import { RateLimiter } from "../src/rate-limiter/limiter.js";
import { createMemoryLedger } from "../src/audit/ledger.js";
import { ReplayGuard } from "../src/audit/replay.js";
import { IntentStore } from "../src/intent/store.js";
import { ForecastEngine } from "../src/forecast/engine.js";
import { ForecastUnavailableError, type ForecastSource } from "../src/forecast/source.js";
import { EventClass } from "../src/audit/event.js";

// Per-buyer family entitlements (catalog buyer_access) must hold on EVERY tool that takes a
// family_id, not only on discover_products. In TEST_CATALOG_CONFIG, test-buyer-001 is entitled
// to display-ros but not to branded-content, which exists and has a firm price of 45.
const BUYER = "test-buyer-001";
const ENTITLED_FAMILY = "display-ros";
const NOT_ENTITLED_FAMILY = "branded-content";
const NONEXISTENT_FAMILY = "no-such-family";

// Mirrors GamForecastSource: a family outside its configuration is unknown_family.
const gamLikeSource: ForecastSource = {
  live: true,
  async getAvailsBucket(family_id) {
    if (family_id === NONEXISTENT_FAMILY) throw new ForecastUnavailableError("unknown_family");
    return "low";
  },
  async getAvailability(family_id) {
    if (family_id === NONEXISTENT_FAMILY) throw new ForecastUnavailableError("unknown_family");
    return { units: 5_000, viewableUnits: null, asOf: null };
  },
};

async function setup(forecastEngine = new ForecastEngine()) {
  const keyPair = await generateDevKeyPair();
  const issuer = new TokenIssuer(keyPair.privateKey);
  const ledger = createMemoryLedger();
  const intentStore = new IntentStore();
  const server = buildServer({
    store: new EntitlementStore({
      entitlements: [
        {
          buyer_id: BUYER,
          surfaces: [AllowedSurface.PRODUCT_DISCOVERY, AllowedSurface.FORECAST, AllowedSurface.INTENT],
          scopes: ["gam.readonly"],
          phase: "phase-1-readonly",
        },
      ],
    }),
    issuer,
    validator: new TokenValidator(keyPair.publicKey, createMemoryDenylist(), BUYER_ISS, BUYER_AUD),
    wellKnown: new WellKnownService(keyPair.privateKey, keyPair.publicKey, TEST_DEPLOYMENT_CONFIG),
    catalog: new CatalogStore(TEST_CATALOG_CONFIG),
    pricingStore: new PricingStore(TEST_PRICING_CONFIG),
    rateLimiter: new RateLimiter(0),
    forecastEngine,
    forecastRateLimiter: new RateLimiter(0),
    availabilityRateLimiter: new RateLimiter(0),
    intentRateLimiter: new RateLimiter(0),
    ledger,
    replayGuard: new ReplayGuard(),
    intentStore,
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-buyer", version: "0.0.1" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const token = (await issuer.issue(BUYER, BUYER_AUD)).token;
  let n = 0;
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: { token, client_request_id: `r-${n++}`, ...args } });
  return { client, call, ledger, intentStore };
}

const text = (res: Awaited<ReturnType<Client["callTool"]>>) => (res.content as Array<{ text: string }>)[0]!.text;

const FAMILY_TOOLS = [
  { tool: "get_forecast", args: { period: "2026-10" } },
  { tool: "check_availability", args: { period: "2026-10", impressions: 1_000 } },
  { tool: "create_intent", args: { period: "2026-10", price_ref: 45 } },
] as const;

describe("family entitlement on every family-taking tool", () => {
  for (const { tool, args } of FAMILY_TOOLS) {
    it(`${tool} refuses a family the buyer is not entitled to`, async () => {
      const { call } = await setup();
      const res = await call(tool, { ...args, family_id: NOT_ENTITLED_FAMILY });
      expect(res.isError).toBe(true);
    });

    it(`${tool} still serves a family the buyer is entitled to`, async () => {
      const { call } = await setup();
      const price_ref = tool === "create_intent" ? 4.5 : undefined;
      const res = await call(tool, { ...args, family_id: ENTITLED_FAMILY, ...(price_ref ? { price_ref } : {}) });
      expect(res.isError).toBeFalsy();
    });
  }

  it("create_intent stores no intent for a family the buyer is not entitled to", async () => {
    const { call, intentStore } = await setup();
    await call("create_intent", { family_id: NOT_ENTITLED_FAMILY, period: "2026-10", price_ref: 45 });
    expect(intentStore.byBuyer(BUYER).filter((i) => i.family_id === NOT_ENTITLED_FAMILY)).toEqual([]);
  });

  for (const [sourceLabel, engine] of [
    ["synthetic", () => new ForecastEngine()],
    ["gam-like", () => new ForecastEngine(gamLikeSource)],
  ] as const) {
    for (const { tool, args } of FAMILY_TOOLS) {
      it(`${tool} (${sourceLabel} source) answers a non-entitled family exactly as a nonexistent one`, async () => {
        const { call } = await setup(engine());
        const withoutRequestId = async (family_id: string) => {
          const res = await call(tool, { ...args, family_id });
          const { request_id, ...envelope } = JSON.parse(text(res)) as Record<string, unknown>;
          expect(request_id).toBeTruthy();
          return { isError: res.isError, envelope };
        };
        expect(await withoutRequestId(NOT_ENTITLED_FAMILY)).toEqual(await withoutRequestId(NONEXISTENT_FAMILY));
      });
    }
  }

  it("audits a refused family as a SCOPE_RESOLUTION deny without naming the family", async () => {
    const { call, ledger } = await setup();
    const res = await call("get_forecast", { family_id: NOT_ENTITLED_FAMILY, period: "2026-10" });
    const { request_id } = JSON.parse(text(res)) as { request_id: string };
    const denies = ledger
      .allEntries()
      .filter((e) => e.event_class === EventClass.SCOPE_RESOLUTION && e.request_id === request_id && e.payload.outcome === "DENY");
    expect(denies.map((e) => e.payload)).toEqual([{ outcome: "DENY", surface: AllowedSurface.FORECAST, reason: "family_not_entitled" }]);
  });
});
