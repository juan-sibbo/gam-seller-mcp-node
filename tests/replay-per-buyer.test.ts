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
import { ForecastEngine } from "../src/forecast/engine.js";
import { EntitlementStore, TEST_ENTITLEMENTS_DEMO_CONFIG } from "../src/policy/entitlements.js";
import { RateLimiter } from "../src/rate-limiter/limiter.js";
import { createMemoryLedger } from "../src/audit/ledger.js";
import { ReplayGuard } from "../src/audit/replay.js";

// SEC-GATE-3 replay slots belong to the authenticated buyer: a caller who cannot authenticate
// must not consume one, and two buyers never share one.
const BUYER_A = "test-buyer-001";
const BUYER_B = "pilot-buyer-001";
const SHARED_ID = "shared-request-id-1";

async function setup() {
  const keyPair = await generateDevKeyPair();
  const issuer = new TokenIssuer(keyPair.privateKey);
  const otherIssuer = new TokenIssuer((await generateDevKeyPair()).privateKey);
  const server = buildServer({
    store: new EntitlementStore(TEST_ENTITLEMENTS_DEMO_CONFIG),
    issuer,
    validator: new TokenValidator(keyPair.publicKey, createMemoryDenylist(), BUYER_ISS, BUYER_AUD),
    wellKnown: new WellKnownService(keyPair.privateKey, keyPair.publicKey, TEST_DEPLOYMENT_CONFIG),
    catalog: new CatalogStore(TEST_CATALOG_CONFIG),
    pricingStore: new PricingStore(TEST_PRICING_CONFIG),
    rateLimiter: new RateLimiter(0),
    forecastEngine: new ForecastEngine(),
    forecastRateLimiter: new RateLimiter(0),
    ledger: createMemoryLedger(),
    replayGuard: new ReplayGuard(),
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-buyer", version: "0.0.1" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const tokenOf = async (buyer: string) => (await issuer.issue(buyer, BUYER_AUD)).token;
  // Signed by a key the node does not trust: well-formed, names buyer B, never authenticates.
  const forgedTokenOf = async (buyer: string) => (await otherIssuer.issue(buyer, BUYER_AUD)).token;
  const discover = async (args: Record<string, unknown>) => {
    const res = await client.callTool({ name: "discover_products", arguments: args });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as { code?: string; message?: string };
    return { isError: res.isError === true, code: body.code, message: body.message };
  };
  return { discover, tokenOf, forgedTokenOf };
}

describe("SEC-GATE-3 replay slots are scoped to the authenticated buyer", () => {
  it("an anonymous call carrying buyer B's id does not burn it", async () => {
    const { discover, tokenOf } = await setup();
    expect(await discover({ client_request_id: SHARED_ID })).toMatchObject({ isError: true, code: "AUTH_FAILED" });
    expect(await discover({ token: await tokenOf(BUYER_B), client_request_id: SHARED_ID })).toMatchObject({ isError: false });
  });

  it("a call with an untrusted token naming buyer B does not burn B's id", async () => {
    const { discover, tokenOf, forgedTokenOf } = await setup();
    const forged = await discover({ token: await forgedTokenOf(BUYER_B), client_request_id: SHARED_ID });
    expect(forged).toMatchObject({ isError: true, code: "AUTH_FAILED" });
    expect(await discover({ token: await tokenOf(BUYER_B), client_request_id: SHARED_ID })).toMatchObject({ isError: false });
  });

  it("buyers A and B can each use the same id once", async () => {
    const { discover, tokenOf } = await setup();
    expect(await discover({ token: await tokenOf(BUYER_A), client_request_id: SHARED_ID })).toMatchObject({ isError: false });
    expect(await discover({ token: await tokenOf(BUYER_B), client_request_id: SHARED_ID })).toMatchObject({ isError: false });
  });

  it("the same buyer reusing an id still gets the generic replay rejection", async () => {
    const { discover, tokenOf } = await setup();
    const token = await tokenOf(BUYER_A);
    expect(await discover({ token, client_request_id: SHARED_ID })).toMatchObject({ isError: false });
    expect(await discover({ token, client_request_id: SHARED_ID })).toEqual({
      isError: true,
      code: "INVALID_REQUEST",
      message: "Invalid request.",
    });
    expect(await discover({ token: await tokenOf(BUYER_B), client_request_id: SHARED_ID })).toMatchObject({ isError: false });
  });
});

describe("ReplayGuard.claim", () => {
  it("grants the first claim of a (buyer, id) pair and refuses a repeat within the window", () => {
    const guard = new ReplayGuard(60_000);
    expect(guard.claim(BUYER_A, SHARED_ID)).toBe(true);
    expect(guard.claim(BUYER_A, SHARED_ID)).toBe(false);
    expect(guard.claim(BUYER_B, SHARED_ID)).toBe(true);
  });

  it("does not confuse buyer and id boundaries", () => {
    const guard = new ReplayGuard(60_000);
    expect(guard.claim("a", "b:c")).toBe(true);
    expect(guard.claim("a:b", "c")).toBe(true);
  });

  it("grants the pair again once the window has passed", () => {
    const guard = new ReplayGuard(0);
    expect(guard.claim(BUYER_A, SHARED_ID)).toBe(true);
    expect(guard.claim(BUYER_A, SHARED_ID)).toBe(true);
  });
});
