import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { request, type IncomingHttpHeaders, type Server } from "http";
import type { AddressInfo } from "net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../src/server.js";
import {
  startHttpServer,
  isLoopback,
  MCP_PATH,
  METRICS_PATH,
  HEALTH_PATH,
  type HttpOptions,
} from "../src/http.js";
import { generateDevKeyPair, type KeyPairBundle } from "../src/identity/jwk.js";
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
import { MetricsRegistry } from "../src/metrics/registry.js";
import type { HttpLimits } from "../src/http-admission.js";

// Integration test over the real HTTP transport: /metrics served on loopback,
// scraped end-to-end, and reflecting activity driven through the MCP client.

const openServers: Server[] = [];

afterEach(async () => {
  for (const server of openServers.splice(0)) {
    if (!server.listening) continue;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function rawRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf-8"),
        });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const sharedKeyPairPromise = generateDevKeyPair();

interface MetricsTestServer {
  port: number;
  baseUrl: string;
  server: Server;
  issuer: TokenIssuer;
  metrics: MetricsRegistry;
}

interface MetricsTestOptions {
  http?: Partial<HttpOptions>;
  limits?: Partial<HttpLimits>;
  now?: () => number;
}

let initializeId = 1;

function initializeBody(): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: initializeId++,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "http-metrics-admission-test", version: "0.0.1" },
    },
  };
}

function jsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...extra,
  };
}

async function startMetricsTestServer(
  options: MetricsTestOptions = {}
): Promise<MetricsTestServer> {
  const keyPair = await sharedKeyPairPromise;
  const denylist = createMemoryDenylist();
  const wellKnown = new WellKnownService(keyPair.privateKey, keyPair.publicKey, TEST_DEPLOYMENT_CONFIG);
  const issuer = new TokenIssuer(keyPair.privateKey);
  const metrics = new MetricsRegistry();
  const serverDeps: Parameters<typeof buildServer>[0] = {
    store: new EntitlementStore(TEST_ENTITLEMENTS_DEMO_CONFIG),
    issuer,
    validator: new TokenValidator(keyPair.publicKey, denylist, BUYER_ISS, BUYER_AUD),
    wellKnown,
    catalog: new CatalogStore(TEST_CATALOG_CONFIG),
    pricingStore: new PricingStore(TEST_PRICING_CONFIG),
    rateLimiter: new RateLimiter(),
    forecastEngine: new ForecastEngine(),
    forecastRateLimiter: new RateLimiter(),
    ledger: createMemoryLedger(),
    replayGuard: new ReplayGuard(),
    requireIdempotencyKey: false,
    metricsRegistry: metrics,
  };
  const httpServer = await startHttpServer(
    {
      makeServer: () => buildServer(serverDeps),
      wellKnown,
      metricsRegistry: metrics,
      limits: options.limits,
      now: options.now,
    },
    { host: "127.0.0.1", port: 0, ...options.http }
  );
  openServers.push(httpServer);
  const { port } = httpServer.address() as AddressInfo;
  return { port, baseUrl: `http://127.0.0.1:${port}`, server: httpServer, issuer, metrics };
}

function declaredHugeContentLength(
  port: number,
  extraHeaders: Record<string, string> = {}
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let responseStatus = 0;
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: MCP_PATH,
        headers: {
          ...jsonHeaders(extraHeaders),
          "content-length": String(4 * 1024 * 1024),
        },
      },
      (res) => {
        responseStatus = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        const finish = (): void => {
          if (settled) return;
          settled = true;
          req.destroy();
          resolve({
            status: responseStatus,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        };
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", finish);
        res.on("close", finish);
      }
    );
    req.on("error", () => {
      if (settled) return;
      if (responseStatus !== 0) {
        settled = true;
        resolve({ status: responseStatus, headers: {}, body: "" });
        return;
      }
      settled = true;
      reject(new Error("request failed before response"));
    });
    req.flushHeaders();
  });
}

const ENTITLED_BUYER = "pilot-buyer-001";

let httpServer: Server;
let baseUrl: string;
let keyPair: KeyPairBundle;
let metrics: MetricsRegistry;
let issuer: TokenIssuer;

beforeAll(async () => {
  keyPair = await generateDevKeyPair();
  const denylist = createMemoryDenylist();
  const wellKnown = new WellKnownService(keyPair.privateKey, keyPair.publicKey, TEST_DEPLOYMENT_CONFIG);
  metrics = new MetricsRegistry();
  issuer = new TokenIssuer(keyPair.privateKey);
  const deps = {
    store: new EntitlementStore(TEST_ENTITLEMENTS_DEMO_CONFIG),
    issuer,
    validator: new TokenValidator(keyPair.publicKey, denylist, BUYER_ISS, BUYER_AUD),
    wellKnown,
    catalog: new CatalogStore(TEST_CATALOG_CONFIG),
    pricingStore: new PricingStore(TEST_PRICING_CONFIG),
    rateLimiter: new RateLimiter(),
    forecastEngine: new ForecastEngine(),
    forecastRateLimiter: new RateLimiter(),
    ledger: createMemoryLedger(),
    replayGuard: new ReplayGuard(),
    requireIdempotencyKey: false, // not exercising SEC-GATE-3 — see idempotency-required.test.ts
    metricsRegistry: metrics,
  };
  httpServer = await startHttpServer(
    { makeServer: () => buildServer(deps), wellKnown, metricsRegistry: metrics },
    { host: "127.0.0.1", port: 0 }
  );
  const { port } = httpServer.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  httpServer.close();
});

async function connectClient(): Promise<Client> {
  const client = new Client({ name: "metrics-http-buyer", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl + MCP_PATH));
  await client.connect(transport);
  return client;
}

describe("HTTP /metrics — loopback scrape target", () => {
  it("serves Prometheus text on GET /metrics from loopback", async () => {
    const res = await fetch(baseUrl + METRICS_PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/plain/);
    const body = await res.text();
    expect(body).toContain("mcp_tool_calls_total");
    expect(body).toContain("# TYPE mcp_active_sessions gauge");
  });

  it("reflects a tool call driven through the MCP client", async () => {
    const client = await connectClient();
    await client.callTool({ name: "discover_products", arguments: { token: (await issuer.issue(ENTITLED_BUYER, BUYER_AUD)).token } });
    await client.close();

    const body = await (await fetch(baseUrl + METRICS_PATH)).text();
    // At least one successful discover_products call is now recorded.
    const match = body.match(/^mcp_tool_calls_total\{tool="discover_products",outcome="success"\} (\d+)$/m);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThanOrEqual(1);
    // The scrape must never carry the buyer id.
    expect(body).not.toContain(ENTITLED_BUYER);
  });

  it("exposes mcp_active_sessions as a live gauge at scrape time", async () => {
    const body = await (await fetch(baseUrl + METRICS_PATH)).text();
    expect(body).toMatch(/^mcp_active_sessions \d+$/m);
  });

  it("rejects /metrics when any Forwarded or X-Forwarded-* header arrives, even over loopback", async () => {
    const port = Number(new URL(baseUrl).port);
    for (const headers of [
      { "x-forwarded-for": "198.51.100.1" },
      { "x-forwarded-proto": "https" },
      { forwarded: "for=198.51.100.1" },
    ]) {
      const res = await rawRequest(port, "GET", METRICS_PATH, headers);
      expect(res.status).toBe(403);
      expect(res.body).toBe("");
    }
  });
});

describe("isLoopback — the /metrics exposure guard", () => {
  it("accepts IPv4, IPv6 and IPv4-mapped-IPv6 loopback", () => {
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("::1")).toBe(true);
    expect(isLoopback("::ffff:127.0.0.1")).toBe(true);
  });

  it("rejects off-host and empty remote addresses (403 path)", () => {
    expect(isLoopback("10.0.0.5")).toBe(false);
    expect(isLoopback("203.0.113.7")).toBe(false);
    expect(isLoopback("192.168.1.20")).toBe(false);
    expect(isLoopback("")).toBe(false);
  });
});

describe("HTTP admission metrics — reject reasons and session gauge", () => {
  it("increments each of the 11 rejection reasons exactly once and never echoes IP, origin or session id", async () => {
    let t = 0;
    const server = await startMetricsTestServer({
      now: () => t,
      http: {
        trustedProxy: "127.0.0.1",
        allowedOrigins: ["https://agent.example"],
      },
      limits: {
        postsPerMinutePerIp: 1,
        postsPerMinuteGlobal: 1,
        maxSessions: 1,
        maxSessionsPerIp: 1,
        sessionIdleMs: 10_000_000,
      },
    });
    const ipA = "198.51.100.7";
    const ipB = "198.51.100.8";
    const badOrigin = "https://secret-origin.example";
    const unknownSession = "secret-session-id-123";

    const hostRes = await rawRequest(server.port, "GET", HEALTH_PATH, { host: "evil.example" });
    expect(hostRes.status).toBe(421);

    const originRes = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      jsonHeaders({ origin: badOrigin, "x-forwarded-for": ipA }),
      JSON.stringify(initializeBody())
    );
    expect(originRes.status).toBe(403);

    const parseRes = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      jsonHeaders({ "x-forwarded-for": ipA }),
      "{not json"
    );
    expect(parseRes.status).toBe(400);

    const ipQuotaRes = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      jsonHeaders({ "x-forwarded-for": ipA }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    );
    expect(ipQuotaRes.status).toBe(429);

    const globalQuotaRes = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      jsonHeaders({ "x-forwarded-for": ipB }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    );
    expect(globalQuotaRes.status).toBe(429);

    t += 60_000;
    const noSessionRes = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      jsonHeaders({ "x-forwarded-for": ipA }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    );
    expect(noSessionRes.status).toBe(400);

    t += 60_000;
    const batchRes = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      jsonHeaders({ "x-forwarded-for": ipA }),
      JSON.stringify([])
    );
    expect(batchRes.status).toBe(400);

    t += 60_000;
    const largeRes = await declaredHugeContentLength(server.port, { "x-forwarded-for": ipA });
    expect(largeRes.status).toBe(413);

    const unknownSessionRes = await rawRequest(server.port, "GET", MCP_PATH, {
      accept: "text/event-stream",
      "mcp-session-id": unknownSession,
    });
    expect(unknownSessionRes.status).toBe(404);

    t += 60_000;
    const initRes = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      jsonHeaders({ "x-forwarded-for": ipA }),
      JSON.stringify(initializeBody())
    );
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers["mcp-session-id"];
    expect(typeof sessionId).toBe("string");

    t += 60_000;
    const ipLimitRes = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      jsonHeaders({ "x-forwarded-for": ipA }),
      JSON.stringify(initializeBody())
    );
    expect(ipLimitRes.status).toBe(503);

    t += 60_000;
    const globalLimitRes = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      jsonHeaders({ "x-forwarded-for": ipB }),
      JSON.stringify(initializeBody())
    );
    expect(globalLimitRes.status).toBe(503);

    const scrape = await rawRequest(server.port, "GET", METRICS_PATH);
    expect(scrape.status).toBe(200);
    const reasons = [
      "host",
      "origin",
      "ip_quota",
      "global_quota",
      "body_too_large",
      "parse_error",
      "batch",
      "no_session",
      "session_not_found",
      "session_limit",
      "session_ip_limit",
    ];
    for (const reason of reasons) {
      expect(scrape.body).toMatch(
        new RegExp(`^mcp_http_rejected_total\\{reason="${reason}"\\} 1$`, "m")
      );
    }
    expect(scrape.body).not.toContain(ipA);
    expect(scrape.body).not.toContain(ipB);
    expect(scrape.body).not.toContain(badOrigin);
    expect(scrape.body).not.toContain(unknownSession);
    expect(scrape.body).not.toContain(sessionId as string);
  });

  it("mcp_active_sessions drops after idle expiry with a fake clock", async () => {
    let t = 0;
    const server = await startMetricsTestServer({ now: () => t });
    const initRes = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      jsonHeaders(),
      JSON.stringify(initializeBody())
    );
    expect(initRes.status).toBe(200);

    const active = await rawRequest(server.port, "GET", METRICS_PATH);
    expect(active.status).toBe(200);
    expect(active.body).toMatch(/^mcp_active_sessions 1$/m);

    t = 599_999;
    const stillActive = await rawRequest(server.port, "GET", METRICS_PATH);
    expect(stillActive.body).toMatch(/^mcp_active_sessions 1$/m);

    t = 600_000;
    const expired = await rawRequest(server.port, "GET", METRICS_PATH);
    expect(expired.status).toBe(200);
    expect(expired.body).toMatch(/^mcp_active_sessions 0$/m);
  });
});
