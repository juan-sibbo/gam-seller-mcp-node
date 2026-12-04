import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../../src/server.js";
import { generateDevKeyPair } from "../../src/identity/jwk.js";
import { TokenIssuer } from "../../src/identity/issuer.js";
import { TokenValidator } from "../../src/identity/validator.js";
import { createMemoryDenylist } from "../../src/identity/denylist.js";
import { BUYER_ISS, BUYER_AUD } from "../../src/identity/types.js";
import { WellKnownService } from "../../src/discovery/well-known.js";
import { TEST_DEPLOYMENT_CONFIG } from "../../src/config/deployment.js";
import { CatalogStore, TEST_CATALOG_CONFIG } from "../../src/catalog/store.js";
import { PricingStore, TEST_PRICING_CONFIG } from "../../src/pricing/store.js";
import { EntitlementStore } from "../../src/policy/entitlements.js";
import { AllowedSurface } from "../../src/policy/types.js";
import { RateLimiter } from "../../src/rate-limiter/limiter.js";
import { createMemoryLedger } from "../../src/audit/ledger.js";
import { ReplayGuard } from "../../src/audit/replay.js";
import { IntentStore } from "../../src/intent/store.js";
import { ForecastEngine } from "../../src/forecast/engine.js";

// A buyer entitled to every family-taking surface, served over MCP by the real buildServer.
// In TEST_CATALOG_CONFIG, test-buyer-001 is entitled to display-ros but not to branded-content,
// which exists and has a firm price of 45.
export const BUYER = "test-buyer-001";
export const ENTITLED_FAMILY = "display-ros";
export const NOT_ENTITLED_FAMILY = "branded-content";

export async function setupFamilyServer(
  forecastEngine = new ForecastEngine(),
  overrides: Partial<Parameters<typeof buildServer>[0]> = {}
) {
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
    revokeIntentRateLimiter: new RateLimiter(0),
    ledger,
    replayGuard: new ReplayGuard(),
    intentStore,
    ...overrides,
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-buyer", version: "0.0.1" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const token = (await issuer.issue(BUYER, BUYER_AUD)).token;
  let n = 0;
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: { token, client_request_id: `r-${n++}`, ...args } });
  return { client, call, ledger: overrides.ledger ?? ledger, intentStore: overrides.intentStore ?? intentStore };
}

export const responseText = (res: Awaited<ReturnType<Client["callTool"]>>) =>
  (res.content as Array<{ text: string }>)[0]!.text;
