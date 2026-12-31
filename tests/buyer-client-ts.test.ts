import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server, IncomingMessage } from "http";
import type { AddressInfo } from "net";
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
import { buildServer } from "../src/server.js";
import { startHttpServer } from "../src/http.js";
import { MetricsRegistry } from "../src/metrics/registry.js";
import { SellerMcpBuyerClient } from "../examples/buyer-client-ts/client.js";

// Drives the example buyer client against a real ephemeral-port node — keeps the example
// honest (no bit-rot) and doubles as the buyer-flow integration for the client.

const ENTITLED_BUYER = "test-buyer-001";
const UNKNOWN_BUYER = "intruder-999";

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

function withFetchSpy(
  handler: (
    input: FetchInput,
    init: FetchInit,
    passthrough: () => Promise<Response>
  ) => Promise<Response> | Response
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: FetchInput, init?: FetchInit) =>
    Promise.resolve(handler(input, init, () => original(input, init)))) as typeof fetch;
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    globalThis.fetch = original;
  };
}

interface TestNode {
  server: Server;
  baseUrl: string;
  metrics: MetricsRegistry;
  entitledToken: string;
  unknownToken: string;
  createClient(info?: ConstructorParameters<typeof SellerMcpBuyerClient>[1]): SellerMcpBuyerClient;
  close(): Promise<void>;
}

async function startTestNode(): Promise<TestNode> {
  const keyPair = await generateDevKeyPair();
  const wellKnown = new WellKnownService(keyPair.privateKey, keyPair.publicKey, TEST_DEPLOYMENT_CONFIG);
  const issuer = new TokenIssuer(keyPair.privateKey);
  const entitledToken = (await issuer.issue(ENTITLED_BUYER, BUYER_AUD)).token;
  const unknownToken = (await issuer.issue(UNKNOWN_BUYER, BUYER_AUD)).token;
  const metrics = new MetricsRegistry();
  const deps = {
    store: new EntitlementStore(TEST_ENTITLEMENTS_DEMO_CONFIG),
    issuer,
    validator: new TokenValidator(keyPair.publicKey, createMemoryDenylist(), BUYER_ISS, BUYER_AUD),
    wellKnown,
    catalog: new CatalogStore(TEST_CATALOG_CONFIG),
    pricingStore: new PricingStore(TEST_PRICING_CONFIG),
    // windowMs=0 disables the per-buyer window: these tests reuse the entitled buyer across
    // several calls and are not exercising rate limiting (same pattern as catalog.test.ts).
    rateLimiter: new RateLimiter(0),
    forecastEngine: new ForecastEngine(),
    forecastRateLimiter: new RateLimiter(0),
    ledger: createMemoryLedger(),
    // The client sends a fresh client_request_id per call, so this runs the default (required) posture.
    replayGuard: new ReplayGuard(),
    metricsRegistry: metrics,
  };
  const server = await startHttpServer(
    { makeServer: () => buildServer(deps), wellKnown, metricsRegistry: metrics },
    { host: "127.0.0.1", port: 0 }
  );
  const { port } = server.address() as AddressInfo;
  const clients: SellerMcpBuyerClient[] = [];
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    metrics,
    entitledToken,
    unknownToken,
    createClient(info) {
      const client = new SellerMcpBuyerClient(`http://127.0.0.1:${port}`, info);
      clients.push(client);
      return client;
    },
    async close() {
      for (const client of clients) {
        try {
          await client.close();
        } catch {
          // keep cleaning up the remaining clients and the server
        }
      }
      await closeServer(server);
    },
  };
}

describe("examples/buyer-client-ts — SellerMcpBuyerClient against a live node", () => {
  let node: TestNode;
  let buyer: SellerMcpBuyerClient;
  let entitledToken: string;
  let unknownToken: string;

  beforeAll(async () => {
    node = await startTestNode();
    entitledToken = node.entitledToken;
    unknownToken = node.unknownToken;
    buyer = node.createClient({ name: "buyer-client-test" });
    await buyer.connect();
  });

  afterAll(async () => {
    await buyer.close();
    await node.close();
  });

  it("reads the signed capability document (node_id + audience-blind posture)", async () => {
    const caps = await buyer.capabilities();
    expect(caps.node_id).toBeTruthy();
    expect(caps.privacy_posture.end_user_personal_data).toBe("none");
  });

  it("discovers product families for an entitled buyer", async () => {
    const families = await buyer.discoverProducts({ token: entitledToken });
    expect(families.length).toBeGreaterThan(0);
    expect(families[0]!.family_id).toBeTruthy();
  });

  it("throws a typed BuyerAccessError (AUTH_FAILED) for an unknown buyer (Default-Deny)", async () => {
    await expect(buyer.discoverProducts({ token: unknownToken })).rejects.toMatchObject({
      name: "BuyerAccessError",
      code: "AUTH_FAILED",
    });
  });

  it("returns a coarse, synthetic forecast bucket", async () => {
    const [family] = await buyer.discoverProducts({ token: entitledToken });
    const forecast = await buyer.getForecast(family!.family_id, "Q4-2026", { token: entitledToken });
    expect(forecast.synthetic).toBe(true);
    expect(["low", "mid", "high"]).toContain(forecast.bucket);
  });
});

describe("SellerMcpBuyerClient.close — releases the node session", () => {
  it("lets nine sequential connect/close cycles succeed and leaves no active session", async () => {
    const node = await startTestNode();
    try {
      for (let i = 0; i < 9; i++) {
        const client = node.createClient();
        await client.connect();
        await client.close();
      }
      const res = await fetch(`${node.baseUrl}/metrics`);
      const text = await res.text();
      const active = /^mcp_active_sessions (\d+)$/m.exec(text)?.[1];
      expect(active).toBe("0");
    } finally {
      await node.close();
    }
  }, 15_000);

  it("rejects a ninth concurrent session and frees a slot on close", async () => {
    const node = await startTestNode();
    try {
      const clients: SellerMcpBuyerClient[] = [];
      for (let i = 0; i < 8; i++) {
        const client = node.createClient();
        await client.connect();
        clients.push(client);
      }
      const ninth = node.createClient();
      await expect(ninth.connect()).rejects.toBeTruthy();
      await clients[0]!.close();
      await expect(ninth.connect()).resolves.toBeUndefined();
      await ninth.close();
    } finally {
      await node.close();
    }
  }, 15_000);

  it("sends a single DELETE for repeated and concurrent close calls", async () => {
    const node = await startTestNode();
    let deletes = 0;
    const onRequest = (req: IncomingMessage): void => {
      if (req.method === "DELETE") deletes += 1;
    };
    node.server.on("request", onRequest);
    try {
      const first = node.createClient();
      await first.connect();
      await first.close();
      await first.close();
      expect(deletes).toBe(1);

      const second = node.createClient();
      await second.connect();
      await Promise.all([second.close(), second.close()]);
      expect(deletes).toBe(2);
    } finally {
      node.server.off("request", onRequest);
      await node.close();
    }
  }, 15_000);

  it("resolves close against a stopped node and rejects a later connect", async () => {
    const node = await startTestNode();
    try {
      const client = node.createClient();
      await client.connect();
      await closeServer(node.server);
      const started = Date.now();
      await expect(client.close()).resolves.toBeUndefined();
      expect(Date.now() - started).toBeLessThan(1_500);
      await expect(client.connect()).rejects.toBeTruthy();
    } finally {
      await node.close();
    }
  }, 15_000);

  it("resolves close when the node already dropped the session (404)", async () => {
    const node = await startTestNode();
    try {
      const client = node.createClient();
      let sessionId: string | undefined;
      const capture = withFetchSpy(async (_input, _init, passthrough) => {
        const response = await passthrough();
        sessionId = response.headers.get("mcp-session-id") ?? sessionId;
        return response;
      });
      try {
        await client.connect();
      } finally {
        capture();
      }
      if (!sessionId) throw new Error("session id was not captured");
      const gone = await fetch(`${node.baseUrl}/mcp`, {
        method: "DELETE",
        headers: { "mcp-session-id": sessionId },
      });
      expect(gone.status).toBe(200);
      await expect(client.close()).resolves.toBeUndefined();
    } finally {
      await node.close();
    }
  }, 15_000);

  it("bounds close to the timeout when DELETE never answers", async () => {
    const node = await startTestNode();
    try {
      const client = node.createClient();
      await client.connect();
      let deleteAttempts = 0;
      const restore = withFetchSpy((_input, init, passthrough) => {
        if (init?.method?.toUpperCase() !== "DELETE") return passthrough();
        deleteAttempts += 1;
        const signal = init.signal;
        return new Promise<Response>((_resolve, reject) => {
          if (!signal) return;
          const abort = (): void => {
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          };
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      });
      try {
        const started = Date.now();
        await expect(client.close()).resolves.toBeUndefined();
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(1_900);
        expect(elapsed).toBeLessThan(4_000);
        expect(deleteAttempts).toBe(1);
      } finally {
        restore();
      }
    } finally {
      await node.close();
    }
  }, 15_000);

  it("propagates a DELETE 500 after local cleanup and allows reconnecting", async () => {
    const node = await startTestNode();
    try {
      const client = node.createClient();
      await client.connect();
      let deleteAttempts = 0;
      const restore = withFetchSpy((_input, init, passthrough) => {
        if (init?.method?.toUpperCase() !== "DELETE") return passthrough();
        deleteAttempts += 1;
        return new Response(null, { status: 500, statusText: "Internal Server Error" });
      });
      try {
        await expect(client.close()).rejects.toMatchObject({ code: 500 });
        expect(deleteAttempts).toBe(1);
        await expect(client.close()).resolves.toBeUndefined();
        expect(deleteAttempts).toBe(1);
      } finally {
        restore();
      }
      await expect(client.connect()).resolves.toBeUndefined();
    } finally {
      await node.close();
    }
  }, 15_000);
});
