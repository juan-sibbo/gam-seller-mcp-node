import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { Agent, request, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type Server } from "http";
import type { AddressInfo } from "net";
import { mkdtempSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildServer } from "../src/server.js";
import { startHttpServer, httpOptionsFromEnv, MCP_PATH, HEALTH_PATH, METRICS_PATH, type HttpOptions } from "../src/http.js";
import { buildHealthReport } from "../src/health.js";
import { loadOrCreateKeyPair } from "../src/identity/keystore.js";
import { generateDevKeyPair, type KeyPairBundle } from "../src/identity/jwk.js";
import { TokenIssuer } from "../src/identity/issuer.js";
import { TokenValidator } from "../src/identity/validator.js";
import { createMemoryDenylist } from "../src/identity/denylist.js";
import { BUYER_ISS, BUYER_AUD } from "../src/identity/types.js";
import { WellKnownService, WELL_KNOWN_PATH, WELL_KNOWN_CACHE_TTL_SECONDS } from "../src/discovery/well-known.js";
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

// Fase A — HTTP transport integration tests.
// Real node:http server on an ephemeral port; real StreamableHTTP MCP client.

const openServers: Server[] = [];
const openClients: Client[] = [];

function trackServer(server: Server): void {
  openServers.push(server);
}

function trackClient(client: Client): Client {
  openClients.push(client);
  return client;
}

afterEach(async () => {
  for (const client of openClients.splice(0)) {
    try {
      await client.close();
    } catch {
      // already closed by the test
    }
  }
  for (const server of openServers.splice(0)) {
    if (!server.listening) continue;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const ENTITLED_BUYER = "test-buyer-001";
const UNKNOWN_BUYER = "intruder-999";

describe("keystore — persistent RS256 keys (I-9)", () => {
  it("creates on first boot and reloads the SAME key on the second", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keystore-test-"));
    const path = join(dir, "node.private.jwk.json");

    const first = await loadOrCreateKeyPair(path);
    const second = await loadOrCreateKeyPair(path);
    // Same RSA modulus = same identity across restarts
    expect(second.publicJwk.n).toBe(first.publicJwk.n);

    // The persisted file is a private RSA JWK
    const stored = JSON.parse(readFileSync(path, "utf-8"));
    expect(stored.kty).toBe("RSA");
    expect(stored.d).toBeTruthy();
  });

  it("FAIL-CLOSED: corrupt key file refuses to boot instead of silently rotating identity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keystore-test-"));
    const path = join(dir, "corrupt.jwk.json");
    writeFileSync(path, "{ not json", "utf-8");
    await expect(loadOrCreateKeyPair(path)).rejects.toThrow(/fail-closed/i);
  });

  it("a token issued before 'restart' validates after reload (persistence is the point)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keystore-test-"));
    const path = join(dir, "node.private.jwk.json");

    const boot1 = await loadOrCreateKeyPair(path);
    const { token } = await new TokenIssuer(boot1.privateKey).issue();

    const boot2 = await loadOrCreateKeyPair(path); // simulated restart
    const validator = new TokenValidator(boot2.publicKey, createMemoryDenylist());
    expect((await validator.validate(token)).valid).toBe(true);
  });
});

describe("httpOptionsFromEnv", () => {
  it("defaults to 127.0.0.1:3900 (external bind is an infra act)", () => {
    const opts = httpOptionsFromEnv({});
    expect(opts.host).toBe("127.0.0.1");
    expect(opts.port).toBe(3900);
  });

  it("rejects a non-numeric port", () => {
    expect(() => httpOptionsFromEnv({ MCP_HTTP_PORT: "abc" })).toThrow(/Invalid MCP_HTTP_PORT/);
  });

  it("parses MCP_ALLOWED_ORIGINS, trimming and ignoring empty entries", () => {
    const opts = httpOptionsFromEnv({
      MCP_ALLOWED_ORIGINS:
        "https://agent.example, , https://agent.example, https://agent.example:8443",
    });
    expect(opts.allowedOrigins).toEqual([
      "https://agent.example",
      "https://agent.example:8443",
    ]);
  });

  it("rejects non-canonical HTTPS allowed origins", () => {
    for (const bad of [
      "http://agent.example",
      "https://agent.example/",
      "https://Agent.Example",
      "https://agent.example/path",
      "null",
    ]) {
      expect(() => httpOptionsFromEnv({ MCP_ALLOWED_ORIGINS: bad })).toThrow(
        `[http] Invalid allowed origin: ${bad}`
      );
    }
  });

  it("omits new keys when their env vars are absent or empty", () => {
    const variants = [
      httpOptionsFromEnv({}),
      httpOptionsFromEnv({
        MCP_ALLOWED_ORIGINS: "",
        MCP_TRUSTED_PROXY: "",
        MCP_HTTP_MAX_SESSIONS_PER_IP: "",
      }),
      httpOptionsFromEnv({ MCP_ALLOWED_ORIGINS: " , " }),
    ];
    for (const opts of variants) {
      expect("allowedOrigins" in opts).toBe(false);
      expect("trustedProxy" in opts).toBe(false);
      expect("maxSessionsPerIp" in opts).toBe(false);
    }
  });

  it("accepts a normalized trusted proxy only with MCP_ALLOWED_HOSTS", () => {
    expect(
      httpOptionsFromEnv({
        MCP_TRUSTED_PROXY: " 127.0.0.1 ",
        MCP_ALLOWED_HOSTS: "seller.example.com",
      }).trustedProxy
    ).toBe("127.0.0.1");
    expect(
      httpOptionsFromEnv({
        MCP_TRUSTED_PROXY: "::ffff:127.0.0.1",
        MCP_ALLOWED_HOSTS: "seller.example.com",
      }).trustedProxy
    ).toBe("127.0.0.1");
    expect(
      httpOptionsFromEnv({
        MCP_TRUSTED_PROXY: "2001:DB8::1",
        MCP_ALLOWED_HOSTS: "seller.example.com",
      }).trustedProxy
    ).toBe("2001:db8::1");
  });

  it("rejects an invalid trusted proxy or a proxy without allowed hosts", () => {
    for (const bad of ["not-an-ip", "127.0.0.1:80", "localhost"]) {
      expect(() =>
        httpOptionsFromEnv({
          MCP_TRUSTED_PROXY: bad,
          MCP_ALLOWED_HOSTS: "seller.example.com",
        })
      ).toThrow(`[http] Invalid MCP_TRUSTED_PROXY: ${bad}`);
    }
    expect(() => httpOptionsFromEnv({ MCP_TRUSTED_PROXY: "127.0.0.1" })).toThrow(
      /MCP_TRUSTED_PROXY.*MCP_ALLOWED_HOSTS/
    );
    expect(() =>
      httpOptionsFromEnv({ MCP_TRUSTED_PROXY: "127.0.0.1", MCP_ALLOWED_HOSTS: "" })
    ).toThrow(/MCP_TRUSTED_PROXY.*MCP_ALLOWED_HOSTS/);
  });

  it("parses MCP_HTTP_MAX_SESSIONS_PER_IP strictly between 1 and 32", () => {
    expect(httpOptionsFromEnv({ MCP_HTTP_MAX_SESSIONS_PER_IP: "1" }).maxSessionsPerIp).toBe(1);
    expect(httpOptionsFromEnv({ MCP_HTTP_MAX_SESSIONS_PER_IP: "32" }).maxSessionsPerIp).toBe(32);
    for (const bad of ["0", "33", "-1", "1.5", "abc", " 4", "32 "]) {
      expect(() =>
        httpOptionsFromEnv({ MCP_HTTP_MAX_SESSIONS_PER_IP: bad })
      ).toThrow(`[http] Invalid MCP_HTTP_MAX_SESSIONS_PER_IP: ${bad}`);
    }
  });

  it("returns all new keys together when configured", () => {
    const opts = httpOptionsFromEnv({
      MCP_ALLOWED_HOSTS: "seller.example.com",
      MCP_ALLOWED_ORIGINS: "https://agent.example",
      MCP_TRUSTED_PROXY: "127.0.0.1",
      MCP_HTTP_MAX_SESSIONS_PER_IP: "4",
    });
    expect(opts).toMatchObject({
      allowedHosts: ["seller.example.com"],
      allowedOrigins: ["https://agent.example"],
      trustedProxy: "127.0.0.1",
      maxSessionsPerIp: 4,
    });
  });
});

const sharedKeyPairPromise = generateDevKeyPair();

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

interface TestServer {
  baseUrl: string;
  port: number;
  server: Server;
  issuer: TokenIssuer;
  ledger: ReturnType<typeof createMemoryLedger>;
  metrics: MetricsRegistry;
  replayGuard: ReplayGuard;
  makeServerCalls: () => number;
}

interface StartTestServerOptions {
  http?: Partial<HttpOptions>;
  limits?: Partial<HttpLimits>;
  now?: () => number;
  makeServer?: (real: () => McpServer) => McpServer;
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
      clientInfo: { name: "http-admission-test", version: "0.0.1" },
    },
  };
}

function initHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...extra,
  };
}

function sessionHeaders(sessionId: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...initHeaders(),
    "mcp-session-id": sessionId,
    "mcp-protocol-version": "2025-06-18",
    ...extra,
  };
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

function requestWithAgent(
  agent: Agent,
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers, agent }, (res) => {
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

function startStreamingPost(
  port: number,
  headers: Record<string, string>,
  agent?: Agent
): { req: ClientRequest; response: Promise<RawResponse> } {
  let resolveResponse!: (value: RawResponse) => void;
  let rejectResponse!: (err: Error) => void;
  const response = new Promise<RawResponse>((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });
  const req = request(
    {
      host: "127.0.0.1",
      port,
      method: "POST",
      path: MCP_PATH,
      headers,
      ...(agent ? { agent } : {}),
    },
    (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolveResponse({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf-8"),
        });
      });
    }
  );
  req.on("error", (err) => rejectResponse(err));
  return { req, response };
}

async function openSession(
  port: number,
  extraHeaders: Record<string, string> = {}
): Promise<{ sessionId: string; response: RawResponse }> {
  const response = await rawRequest(
    port,
    "POST",
    MCP_PATH,
    initHeaders(extraHeaders),
    JSON.stringify(initializeBody())
  );
  const sessionId = response.headers["mcp-session-id"];
  if (response.status !== 200 || typeof sessionId !== "string") {
    throw new Error(`initialize failed: ${response.status} ${response.body}`);
  }
  return { sessionId, response };
}

function openSse(
  port: number,
  sessionId: string
): Promise<{ req: ClientRequest; res: IncomingMessage; ended: Promise<void> }> {
  return new Promise((resolve, reject) => {
    let gotResponse = false;
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: MCP_PATH,
        headers: {
          accept: "text/event-stream",
          "mcp-session-id": sessionId,
          "mcp-protocol-version": "2025-06-18",
        },
      },
      (res) => {
        gotResponse = true;
        const ended = new Promise<void>((endResolve) => {
          res.on("data", () => undefined);
          res.on("end", endResolve);
          res.on("close", endResolve);
        });
        resolve({ req, res, ended });
      }
    );
    req.on("error", (err) => {
      if (!gotResponse) reject(err);
    });
    req.end();
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("condition not met");
}

function postToolsList(server: TestServer, xff?: string): Promise<RawResponse> {
  const headers: Record<string, string> = initHeaders();
  if (xff !== undefined) headers["x-forwarded-for"] = xff;
  return rawRequest(
    server.port,
    "POST",
    MCP_PATH,
    headers,
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  );
}

function streamChunkedOverLimit(port: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let responseStatus = 0;
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: MCP_PATH,
        headers: initHeaders(),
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
    for (let i = 0; i < 4; i++) req.write("x".repeat(65536));
    req.write("x");
  });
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
          ...initHeaders(extraHeaders),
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

async function startTestServer(options: StartTestServerOptions = {}): Promise<TestServer> {
  const keyPair = await sharedKeyPairPromise;
  const denylist = createMemoryDenylist();
  const wellKnown = new WellKnownService(keyPair.privateKey, keyPair.publicKey, TEST_DEPLOYMENT_CONFIG);
  const issuer = new TokenIssuer(keyPair.privateKey);
  const ledger = createMemoryLedger();
  const metrics = new MetricsRegistry();
  const replayGuard = new ReplayGuard();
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
    ledger,
    replayGuard,
    requireIdempotencyKey: false,
    metricsRegistry: metrics,
  };
  const realMakeServer = () => buildServer(serverDeps);
  let calls = 0;
  const httpServer = await startHttpServer(
    {
      makeServer: () => {
        calls += 1;
        return options.makeServer ? options.makeServer(realMakeServer) : realMakeServer();
      },
      wellKnown,
      metricsRegistry: metrics,
      limits: options.limits,
      now: options.now,
    },
    { host: "127.0.0.1", port: 0, ...options.http }
  );
  trackServer(httpServer);
  const { port } = httpServer.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    server: httpServer,
    issuer,
    ledger,
    metrics,
    replayGuard,
    makeServerCalls: () => calls,
  };
}

describe("HTTP transport — E-12 canonical route + MCP endpoint", () => {
  let httpServer: Server;
  let baseUrl: string;
  let wellKnown: WellKnownService;
  let keyPair: KeyPairBundle;
  let issuer: TokenIssuer;
  let deps: Parameters<typeof buildServer>[0];
  let makeServerCalls = 0;

  beforeAll(async () => {
    keyPair = await generateDevKeyPair();
    const denylist = createMemoryDenylist();
    wellKnown = new WellKnownService(keyPair.privateKey, keyPair.publicKey, TEST_DEPLOYMENT_CONFIG);
    issuer = new TokenIssuer(keyPair.privateKey);
    deps = {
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
      requireIdempotencyKey: false, // not exercising SEC-GATE-3 — see idempotency-required.test.ts
    };
    httpServer = await startHttpServer(
      {
        makeServer: () => {
          makeServerCalls += 1;
          return buildServer(deps);
        },
        wellKnown,
        getHealth: () => buildHealthReport(true, "test-node"),
      },
      { host: "127.0.0.1", port: 0 } // ephemeral port
    );
    const { port } = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(() => {
    httpServer.close();
  });

  it("GET /.well-known/seller-mcp-capabilities is PUBLIC and RS256-verifiable", async () => {
    const res = await fetch(baseUrl + WELL_KNOWN_PATH);
    expect(res.status).toBe(200);
    const signedDoc = await res.text();
    const doc = await wellKnown.verify(signedDoc);
    expect(doc.node_id).toBeTruthy();
    expect(doc.privacy_posture.end_user_personal_data).toBe("none");
  });

  it("GET /health returns a 200 non-sensitive readiness snapshot", async () => {
    const res = await fetch(baseUrl + HEALTH_PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toEqual({ status: "ok", version: "test-node", persistence_healthy: true });
  });

  it("POST /mcp accepts exactly 262144 bytes and rejects 262145 bytes with 413", async () => {
    // The cap is a literal contract (262144 bytes): a body at the limit passes the size gate
    // and reaches parsing (400), while one byte over is refused before buffering/parsing with
    // a generic 413 that does not disclose the cap (soap-fault-redaction §2).
    const atLimit = await fetch(baseUrl + MCP_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: "x".repeat(262144),
    });
    expect(atLimit.status).toBe(400);
    expect(atLimit.status).not.toBe(413);

    const overLimit = await fetch(baseUrl + MCP_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: "x".repeat(262145),
    });
    expect(overLimit.status).toBe(413);
  });

  it("POST /mcp still accepts a normal-sized (sub-cap) body — the cap does not reject valid calls", async () => {
    // A well-formed but non-initialize JSON-RPC body under the cap must pass the size gate and
    // reach session routing (→ 400 "no valid session"), proving 413 is about SIZE, not content.
    const res = await fetch(baseUrl + MCP_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(400);
    expect(res.status).not.toBe(413);
  });

  it("well-known Cache-Control honors the ratified ≤15 min buyer-side TTL (e12 §6)", async () => {
    const res = await fetch(baseUrl + WELL_KNOWN_PATH);
    const cacheControl = res.headers.get("cache-control") ?? "";
    const maxAge = Number(/max-age=(\d+)/.exec(cacheControl)?.[1]);
    expect(maxAge).toBe(WELL_KNOWN_CACHE_TTL_SECONDS);
    expect(maxAge).toBeLessThanOrEqual(900);
  });

  it("unknown routes → 404 with empty body (no surface disclosure)", async () => {
    const res = await fetch(baseUrl + "/admin");
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
  });

  it("POST /mcp without a session and without initialize → 400", async () => {
    const res = await fetch(baseUrl + MCP_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
    });
    expect(res.status).toBe(400);
  });

  it("full MCP flow over HTTP: initialize → discover_products (entitled) → DENY (unknown)", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(baseUrl + MCP_PATH));
    const client = new Client({ name: "http-test-buyer", version: "0.0.1" });
    await client.connect(transport);

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["check_availability", "create_intent", "discover_products", "get_forecast", "revoke_intent", "well_known_capabilities"]);

    const ok = await client.callTool({ name: "discover_products", arguments: { token: (await issuer.issue(ENTITLED_BUYER, BUYER_AUD)).token } });
    expect(ok.isError).toBeFalsy();
    const body = JSON.parse((ok.content as Array<{ text: string }>)[0].text);
    expect(Array.isArray(body.families)).toBe(true);

    const denied = await client.callTool({ name: "discover_products", arguments: { token: (await issuer.issue(UNKNOWN_BUYER, BUYER_AUD)).token } });
    expect(denied.isError).toBe(true);
    expect(JSON.parse((denied.content as Array<{ text: string }>)[0].text).code).toBe("AUTH_FAILED");

    await client.close();
  });

  it("POST /mcp rejects JSON-RPC arrays with 400 without spending the buyer's replay id or tool quota, and keeps the session working", async () => {
    const fresh = await startTestServer();
    const transport = new StreamableHTTPClientTransport(new URL(fresh.baseUrl + MCP_PATH));
    const client = trackClient(new Client({ name: "http-array-buyer", version: "0.0.1" }));
    await client.connect(transport);
    const sessionId = transport.sessionId!;
    const protocolVersion = transport.protocolVersion ?? "2025-06-18";
    const token = (await fresh.issuer.issue(ENTITLED_BUYER, BUYER_AUD)).token;
    const ledgerBefore = fresh.ledger.size();
    const serversBefore = fresh.makeServerCalls();
    const clientRequestId = "array-then-single-1";

    const ordinaryArray = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "discover_products", arguments: { token, client_request_id: clientRequestId } },
      },
    ];
    for (const body of [ordinaryArray, []]) {
      const res = await fetch(fresh.baseUrl + MCP_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
          "mcp-protocol-version": protocolVersion,
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        jsonrpc: "2.0",
        error: { code: -32600, message: "Invalid Request" },
        id: null,
      });
      expect(res.headers.get("mcp-session-id")).toBeNull();
    }
    expect(fresh.ledger.size()).toBe(ledgerBefore);
    expect(fresh.replayGuard.size()).toBe(0);
    expect(fresh.makeServerCalls()).toBe(serversBefore);

    const single = await client.callTool({
      name: "discover_products",
      arguments: { token, client_request_id: clientRequestId },
    });
    expect(single.isError).toBeFalsy();
    expect(fresh.ledger.size()).toBeGreaterThan(ledgerBefore);
    expect(fresh.replayGuard.size()).toBe(1);
    await client.close();
  });

  // The node rejects every JSON-RPC array, including a batch over 100 messages, before the SDK
  // dispatches any element; the test keeps asserting the 400 for the oversized batch.
  it("POST /mcp rejects a JSON-RPC batch over 100 messages as an array before the SDK", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(baseUrl + MCP_PATH));
    const client = new Client({ name: "http-batch-buyer", version: "0.0.1" });
    await client.connect(transport);
    const ledgerBefore = deps.ledger.size();
    const token = (await issuer.issue(ENTITLED_BUYER, BUYER_AUD)).token;
    const batch = Array.from({ length: 101 }, (_, id) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "discover_products", arguments: { token } },
    }));
    const res = await fetch(baseUrl + MCP_PATH, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": transport.sessionId!,
        "mcp-protocol-version": transport.protocolVersion ?? "2025-06-18",
      },
      body: JSON.stringify(batch),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      jsonrpc: "2.0",
      error: { code: -32600, message: "Invalid Request" },
      id: null,
    });
    expect(deps.ledger.size()).toBe(ledgerBefore);
    await client.close();
  });
});

describe("HTTP admission — origin, quota, sessions, body limits", () => {
  it("JSON-RPC arrays consume one POST quota unit", async () => {
    const server = await startTestServer({
      limits: { postsPerMinutePerIp: 2, postsPerMinuteGlobal: 2 },
    });
    const { sessionId } = await openSession(server.port);
    const arrayRes = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      sessionHeaders(sessionId),
      JSON.stringify([])
    );
    expect(arrayRes.status).toBe(400);
    const next = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      initHeaders(),
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    );
    expect(next.status).toBe(429);
    expect(JSON.parse(next.body).error).toEqual({
      code: -32000,
      message: "Too many requests",
    });
  });

  it("POST quota admits 60 per IP and resets at 60_000 ms", async () => {
    let t = 0;
    const server = await startTestServer({
      now: () => t,
      http: { trustedProxy: "127.0.0.1" },
    });
    for (let i = 0; i < 60; i++) {
      const res = await postToolsList(server, "198.51.100.1");
      expect(res.status).toBe(400);
    }
    const limited = await postToolsList(server, "198.51.100.1");
    expect(limited.status).toBe(429);
    expect(JSON.parse(limited.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Too many requests" },
      id: null,
    });
    expect(limited.headers.connection).toBe("close");

    t = 59_999;
    expect((await postToolsList(server, "198.51.100.1")).status).toBe(429);
    t = 60_000;
    expect((await postToolsList(server, "198.51.100.1")).status).toBe(400);
  });

  it("global POST quota is shared across IPs while /health and well-known stay available", async () => {
    const server = await startTestServer({ http: { trustedProxy: "127.0.0.1" } });
    for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3"]) {
      for (let i = 0; i < 60; i++) {
        expect((await postToolsList(server, ip)).status).toBe(400);
      }
    }
    const fourth = await postToolsList(server, "198.51.100.4");
    expect(fourth.status).toBe(429);
    expect(JSON.parse(fourth.body).error).toEqual({ code: -32000, message: "Too many requests" });

    const health = await rawRequest(server.port, "GET", HEALTH_PATH, { "x-forwarded-for": "198.51.100.4" });
    expect(health.status).toBe(200);
    const wellKnown = await rawRequest(server.port, "GET", WELL_KNOWN_PATH, {
      "x-forwarded-for": "198.51.100.4",
    });
    expect(wellKnown.status).toBe(200);
  });

  it("without trustedProxy X-Forwarded-For does not change the quota identity; with it the last address counts", async () => {
    const direct = await startTestServer();
    for (let i = 0; i < 60; i++) {
      expect((await postToolsList(direct, `198.51.100.${i + 1}`)).status).toBe(400);
    }
    expect((await postToolsList(direct, "203.0.113.200")).status).toBe(429);

    const proxied = await startTestServer({ http: { trustedProxy: "127.0.0.1" } });
    for (let i = 0; i < 60; i++) {
      expect((await postToolsList(proxied, `10.0.0.${(i % 5) + 1}, 203.0.113.50`)).status).toBe(400);
    }
    expect((await postToolsList(proxied, "10.0.0.99, 203.0.113.50")).status).toBe(429);
    expect((await postToolsList(proxied, "10.0.0.99, 203.0.113.51")).status).toBe(400);
  });

  it("two buyers behind the same IP can open sessions and call discover_products", async () => {
    const server = await startTestServer({ http: { trustedProxy: "127.0.0.1" } });
    const buyerHeaders = { "x-forwarded-for": "198.51.100.77" };
    const clientA = trackClient(new Client({ name: "buyer-a", version: "0.0.1" }));
    const clientB = trackClient(new Client({ name: "buyer-b", version: "0.0.1" }));
    await clientA.connect(
      new StreamableHTTPClientTransport(new URL(server.baseUrl + MCP_PATH), {
        requestInit: { headers: buyerHeaders },
      })
    );
    await clientB.connect(
      new StreamableHTTPClientTransport(new URL(server.baseUrl + MCP_PATH), {
        requestInit: { headers: buyerHeaders },
      })
    );
    const tokenA = (await server.issuer.issue("test-buyer-001", BUYER_AUD)).token;
    const tokenB = (await server.issuer.issue("pilot-buyer-001", BUYER_AUD)).token;
    const resultA = await clientA.callTool({
      name: "discover_products",
      arguments: { token: tokenA, client_request_id: "same-ip-buyer-a" },
    });
    const resultB = await clientB.callTool({
      name: "discover_products",
      arguments: { token: tokenB, client_request_id: "same-ip-buyer-b" },
    });
    expect(resultA.isError).toBeFalsy();
    expect(resultB.isError).toBeFalsy();
  });

  it("concurrent initialize with maxSessions 1 admits one and rejects the other with 503 without a second makeServer", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = await startTestServer({
      limits: { maxSessions: 1, maxSessionsPerIp: 1 },
      http: { trustedProxy: "127.0.0.1" },
      makeServer: (real) => {
        const inner = real();
        return {
          connect: async (transport: unknown) => {
            await gate;
            return inner.connect(transport as StreamableHTTPServerTransport);
          },
        } as unknown as McpServer;
      },
    });
    const initFrom = (ip: string): Promise<RawResponse> =>
      rawRequest(
        server.port,
        "POST",
        MCP_PATH,
        initHeaders({ "x-forwarded-for": ip }),
        JSON.stringify(initializeBody())
      );
    const first = initFrom("198.51.100.1");
    await waitFor(() => server.makeServerCalls() === 1);
    const second = await initFrom("198.51.100.2");
    expect(second.status).toBe(503);
    expect(JSON.parse(second.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Service unavailable" },
      id: null,
    });
    release();
    const firstRes = await first;
    expect(firstRes.status).toBe(200);
    expect(server.makeServerCalls()).toBe(1);
  });

  it("maxSessionsPerIp rejects a second session from the same IP while another IP can open one", async () => {
    const server = await startTestServer({
      limits: { maxSessions: 5, maxSessionsPerIp: 1 },
      http: { trustedProxy: "127.0.0.1" },
    });
    const first = await openSession(server.port, { "x-forwarded-for": "198.51.100.10" });
    const second = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      initHeaders({ "x-forwarded-for": "198.51.100.10" }),
      JSON.stringify(initializeBody())
    );
    expect(second.status).toBe(503);
    expect(JSON.parse(second.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Service unavailable" },
      id: null,
    });
    const other = await openSession(server.port, { "x-forwarded-for": "198.51.100.11" });
    expect(other.sessionId).toBeTruthy();
    expect(other.sessionId).not.toBe(first.sessionId);
  });

  it("failed session initialization (bad Accept or makeServer throw) releases its slot", async () => {
    const badAcceptServer = await startTestServer({
      limits: { maxSessions: 1, maxSessionsPerIp: 1 },
    });
    const badAccept = await rawRequest(
      badAcceptServer.port,
      "POST",
      MCP_PATH,
      { "content-type": "application/json", accept: "application/json" },
      JSON.stringify(initializeBody())
    );
    expect(badAccept.status).toBe(406);
    const afterBadAccept = await openSession(badAcceptServer.port);
    expect(afterBadAccept.sessionId).toBeTruthy();

    let calls = 0;
    const throwingServer = await startTestServer({
      limits: { maxSessions: 1, maxSessionsPerIp: 1 },
      makeServer: (real) => {
        calls += 1;
        if (calls === 1) throw new Error("boom");
        return real();
      },
    });
    const failed = await rawRequest(
      throwingServer.port,
      "POST",
      MCP_PATH,
      initHeaders(),
      JSON.stringify(initializeBody())
    );
    expect(failed.status).toBe(500);
    const retried = await openSession(throwingServer.port);
    expect(retried.sessionId).toBeTruthy();

    let connectCalls = 0;
    const connectThrowingServer = await startTestServer({
      limits: { maxSessions: 1, maxSessionsPerIp: 1 },
      makeServer: (real) => {
        const inner = real();
        return {
          connect: async (transport: unknown) => {
            connectCalls += 1;
            if (connectCalls === 1) throw new Error("connect boom");
            return inner.connect(transport as StreamableHTTPServerTransport);
          },
        } as unknown as McpServer;
      },
    });
    const connectFailed = await rawRequest(
      connectThrowingServer.port,
      "POST",
      MCP_PATH,
      initHeaders(),
      JSON.stringify(initializeBody())
    );
    expect(connectFailed.status).toBe(500);
    const afterConnectFailure = await openSession(connectThrowingServer.port);
    expect(afterConnectFailure.sessionId).toBeTruthy();

    let handleCalls = 0;
    const handleThrowingServer = await startTestServer({
      limits: { maxSessions: 1, maxSessionsPerIp: 1 },
      makeServer: (real) => {
        const inner = real();
        return {
          connect: async (transport: unknown) => {
            const target = transport as StreamableHTTPServerTransport;
            const original = target.handleRequest.bind(target);
            target.handleRequest = async (req, res, body) => {
              handleCalls += 1;
              if (handleCalls === 1) throw new Error("handle boom");
              return original(req, res, body);
            };
            return inner.connect(target);
          },
        } as unknown as McpServer;
      },
    });
    const handleFailed = await rawRequest(
      handleThrowingServer.port,
      "POST",
      MCP_PATH,
      initHeaders(),
      JSON.stringify(initializeBody())
    );
    expect(handleFailed.status).toBe(500);
    const afterHandleFailure = await openSession(handleThrowingServer.port);
    expect(afterHandleFailure.sessionId).toBeTruthy();
  });

  it("session idle boundary: alive at 599_999 ms", async () => {
    let t = 0;
    const server = await startTestServer({
      now: () => t,
      limits: { maxSessions: 1, maxSessionsPerIp: 1, sessionIdleMs: 600_000 },
    });
    const { sessionId } = await openSession(server.port);
    t = 599_999;
    const res = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      sessionHeaders(sessionId),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    );
    expect(res.status).toBe(202);
  });

  it("session expires at 600_000 ms and a new session is admitted with maxSessions 1", async () => {
    let t = 0;
    const server = await startTestServer({
      now: () => t,
      limits: { maxSessions: 1, maxSessionsPerIp: 1, sessionIdleMs: 600_000 },
    });
    const { sessionId } = await openSession(server.port);
    t = 600_000;
    const expired = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      sessionHeaders(sessionId),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    );
    expect(expired.status).toBe(404);
    expect(JSON.parse(expired.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
    const fresh = await openSession(server.port);
    expect(fresh.sessionId).not.toBe(sessionId);
  });

  it("an in-flight POST keeps the session alive past the idle window", async () => {
    let t = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const server = await startTestServer({
      now: () => t,
      limits: { sessionIdleMs: 600_000, maxSessions: 2, maxSessionsPerIp: 2 },
      makeServer: (real) => {
        const inner = real();
        return {
          connect: async (transport: unknown) => {
            const target = transport as StreamableHTTPServerTransport;
            const original = target.handleRequest.bind(target);
            target.handleRequest = async (req, res, body) => {
              if (req.headers["x-hold"] === "1") {
                markStarted();
                await gate;
              }
              return original(req, res, body);
            };
            return inner.connect(target);
          },
        } as unknown as McpServer;
      },
    });
    const { sessionId } = await openSession(server.port);
    t = 100;
    const held = rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      sessionHeaders(sessionId, { "x-hold": "1" }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    );
    await started;
    t = 3_600_000;
    const sse = await openSse(server.port, sessionId);
    expect(sse.res.statusCode).toBe(200);
    sse.req.destroy();
    release();
    const heldRes = await held;
    expect(heldRes.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 20));
    t = 4_200_000;
    const expired = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      sessionHeaders(sessionId),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    );
    expect(expired.status).toBe(404);
    expect(JSON.parse(expired.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
  });

  it("an open GET SSE stream does not keep the session alive and is closed on expiry", async () => {
    let t = 0;
    const server = await startTestServer({
      now: () => t,
      limits: { maxSessions: 1, maxSessionsPerIp: 1, sessionIdleMs: 600_000 },
    });
    const { sessionId } = await openSession(server.port);
    const sse = await openSse(server.port, sessionId);
    expect(sse.res.statusCode).toBe(200);
    t = 600_000;
    const scrape = await rawRequest(server.port, "GET", METRICS_PATH);
    expect(scrape.status).toBe(200);
    await withTimeout(sse.ended, 2000);
    const after = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      sessionHeaders(sessionId),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    );
    expect(after.status).toBe(404);
    sse.req.destroy();
  });

  it("DELETE frees the session slot and repeating it returns 404", async () => {
    const server = await startTestServer({ limits: { maxSessions: 1, maxSessionsPerIp: 1 } });
    const { sessionId } = await openSession(server.port);
    const del = await rawRequest(server.port, "DELETE", MCP_PATH, { "mcp-session-id": sessionId });
    expect(del.status).toBe(200);
    const again = await rawRequest(server.port, "DELETE", MCP_PATH, { "mcp-session-id": sessionId });
    expect(again.status).toBe(404);
    expect(JSON.parse(again.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
    const fresh = await openSession(server.port);
    expect(fresh.sessionId).not.toBe(sessionId);
  });

  it("Origin: absent and listed pass; foreign and null get 403 without CORS reflection or makeServer", async () => {
    const server = await startTestServer({ http: { allowedOrigins: ["https://agent.example"] } });
    const toolsList = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const absent = await rawRequest(server.port, "POST", MCP_PATH, initHeaders(), toolsList);
    expect(absent.status).toBe(400);
    const listed = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      initHeaders({ origin: "https://agent.example" }),
      toolsList
    );
    expect(listed.status).toBe(400);
    expect(
      Object.keys(listed.headers).some((header) => header.startsWith("access-control-"))
    ).toBe(false);

    for (const origin of ["https://evil.example", "null"]) {
      const rejected = await rawRequest(
        server.port,
        "POST",
        MCP_PATH,
        initHeaders({ origin }),
        JSON.stringify(initializeBody())
      );
      expect(rejected.status).toBe(403);
      expect(JSON.parse(rejected.body)).toEqual({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Forbidden" },
        id: null,
      });
      expect(rejected.headers.connection).toBe("close");
      expect(
        Object.keys(rejected.headers).some((header) => header.startsWith("access-control-"))
      ).toBe(false);
    }
    const getRejected = await rawRequest(server.port, "GET", MCP_PATH, {
      origin: "https://evil.example",
    });
    expect(getRejected.status).toBe(403);
    expect(
      Object.keys(getRejected.headers).some((header) => header.startsWith("access-control-"))
    ).toBe(false);
    expect(server.makeServerCalls()).toBe(0);
  });

  it("streamed chunked bodies over the cap get 413 before upload completes, and a huge declared Content-Length gets 413", async () => {
    const chunkedServer = await startTestServer();
    // The chunked helper never calls req.end(), so receiving the response proves rejection precedes upload completion.
    const chunked = await withTimeout(streamChunkedOverLimit(chunkedServer.port), 2000);
    expect(chunked.status).toBe(413);
    expect(JSON.parse(chunked.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32600, message: "Request too large" },
      id: null,
    });
    expect(chunked.headers.connection).toBe("close");
    const chunkedMetrics = await rawRequest(chunkedServer.port, "GET", METRICS_PATH);
    expect(chunkedMetrics.body).toMatch(
      /^mcp_http_rejected_total\{reason="body_too_large"\} 1$/m
    );

    const declaredServer = await startTestServer();
    const declared = await withTimeout(declaredHugeContentLength(declaredServer.port), 2000);
    expect(declared.status).toBe(413);
    expect(JSON.parse(declared.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32600, message: "Request too large" },
      id: null,
    });
    expect(declared.headers.connection).toBe("close");
    const declaredMetrics = await rawRequest(declaredServer.port, "GET", METRICS_PATH);
    expect(declaredMetrics.body).toMatch(
      /^mcp_http_rejected_total\{reason="body_too_large"\} 1$/m
    );
  });

  it("empty body with a valid session gets 400 parse error and does not hang", async () => {
    const server = await startTestServer();
    const { sessionId } = await openSession(server.port);
    const res = await withTimeout(
      rawRequest(server.port, "POST", MCP_PATH, sessionHeaders(sessionId), ""),
      2000
    );
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error" },
      id: null,
    });
  });

  it("an unparseable request URL returns 400 with an empty body, not 500", async () => {
    const server = await startTestServer();
    const res = await rawRequest(server.port, "GET", "http://[");
    expect(res.status).toBe(400);
    expect(res.body).toBe("");
  });

  it("a client that aborts mid-body leaves the session to expire normally without parse_error", async () => {
    let t = 0;
    const server = await startTestServer({
      now: () => t,
      limits: { maxSessions: 1, maxSessionsPerIp: 1, sessionIdleMs: 600_000 },
    });
    const { sessionId } = await openSession(server.port);
    await new Promise<void>((resolve) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: server.port,
          method: "POST",
          path: MCP_PATH,
          headers: sessionHeaders(sessionId, { "content-length": "1000" }),
        },
        () => undefined
      );
      req.on("error", () => undefined);
      req.write('{"jsonrpc":');
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 20);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    t = 600_000;
    const scrape = await rawRequest(server.port, "GET", METRICS_PATH);
    expect(scrape.status).toBe(200);
    expect(scrape.body).toMatch(/^mcp_active_sessions 0$/m);
    expect(scrape.body).not.toContain('mcp_http_rejected_total{reason="parse_error"}');
    const after = await rawRequest(
      server.port,
      "POST",
      MCP_PATH,
      sessionHeaders(sessionId),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    );
    expect(after.status).toBe(404);
  });

  it("httpServer.close() completes while a GET SSE stream is open", async () => {
    const server = await startTestServer();
    const { sessionId } = await openSession(server.port);
    const sse = await openSse(server.port, sessionId);
    expect(sse.res.statusCode).toBe(200);
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        server.server.close((err?: Error) => {
          if (err) reject(err);
          else resolve();
        });
      }),
      3000
    );
    expect(server.server.listening).toBe(false);
    sse.req.destroy();
  });
});

describe("HTTP admission — slow bodies and session lifetime", () => {
  it("a slow POST body keeps its session alive past the idle window", async () => {
    let t = 0;
    const server = await startTestServer({
      now: () => t,
      limits: { maxSessions: 1, maxSessionsPerIp: 1, sessionIdleMs: 600_000 },
    });
    const { sessionId } = await openSession(server.port);
    const notification = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    const pending = startStreamingPost(server.port, sessionHeaders(sessionId));
    pending.req.write(notification.slice(0, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    t = 600_001;
    const scrape = await rawRequest(server.port, "GET", METRICS_PATH);
    expect(scrape.status).toBe(200);
    expect(scrape.body).toMatch(/^mcp_active_sessions 1$/m);
    pending.req.write(notification.slice(10));
    pending.req.end();
    const res = await withTimeout(pending.response, 2000);
    expect(res.status).toBe(202);
  });

  it("an aborted slow POST releases its session so it can expire", async () => {
    let t = 0;
    const server = await startTestServer({
      now: () => t,
      limits: { maxSessions: 1, maxSessionsPerIp: 1, sessionIdleMs: 600_000 },
    });
    const { sessionId } = await openSession(server.port);
    const pending = startStreamingPost(server.port, sessionHeaders(sessionId));
    void pending.response.catch(() => undefined);
    pending.req.write('{"jsonrpc":');
    await new Promise((resolve) => setTimeout(resolve, 50));
    t = 600_001;
    const protectedScrape = await rawRequest(server.port, "GET", METRICS_PATH);
    expect(protectedScrape.body).toMatch(/^mcp_active_sessions 1$/m);
    pending.req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    t = 1_200_001;
    const expiredScrape = await rawRequest(server.port, "GET", METRICS_PATH);
    expect(expiredScrape.body).toMatch(/^mcp_active_sessions 0$/m);
  });

  it("DELETE during a slow POST body makes the completed POST return 404", async () => {
    const server = await startTestServer();
    const { sessionId } = await openSession(server.port);
    const notification = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    const pending = startStreamingPost(server.port, sessionHeaders(sessionId));
    pending.req.write(notification.slice(0, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const del = await rawRequest(server.port, "DELETE", MCP_PATH, { "mcp-session-id": sessionId });
    expect(del.status).toBe(200);
    pending.req.write(notification.slice(10));
    pending.req.end();
    const res = await withTimeout(pending.response, 2000);
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
  });

  it("invalid JSON or an array with an unknown session returns the body error before 404", async () => {
    const server = await startTestServer();
    const unknown = "unknown-session-order";
    const invalid = await rawRequest(server.port, "POST", MCP_PATH, sessionHeaders(unknown), "{bad");
    expect(invalid.status).toBe(400);
    expect(JSON.parse(invalid.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error" },
      id: null,
    });
    const batch = await rawRequest(server.port, "POST", MCP_PATH, sessionHeaders(unknown), "[]");
    expect(batch.status).toBe(400);
    expect(JSON.parse(batch.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32600, message: "Invalid Request" },
      id: null,
    });
    const tooLarge = await declaredHugeContentLength(server.port, {
      "mcp-session-id": unknown,
      "mcp-protocol-version": "2025-06-18",
    });
    expect(tooLarge.status).toBe(413);
    expect(JSON.parse(tooLarge.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32600, message: "Request too large" },
      id: null,
    });
  });
});

describe("HTTP server close with in-flight responses", () => {
  it("closes a keep-alive connection when its held response finishes after server.close", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const server = await startTestServer({
      limits: { maxSessions: 1, maxSessionsPerIp: 1 },
      makeServer: (real) => {
        const inner = real();
        return {
          connect: async (transport: unknown) => {
            const target = transport as StreamableHTTPServerTransport;
            const original = target.handleRequest.bind(target);
            target.handleRequest = async (req, res, body) => {
              if (req.headers["x-hold"] === "1") {
                markStarted();
                await gate;
              }
              return original(req, res, body);
            };
            return inner.connect(target);
          },
        } as unknown as McpServer;
      },
    });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const init = await requestWithAgent(
        agent,
        server.port,
        "POST",
        MCP_PATH,
        initHeaders(),
        JSON.stringify(initializeBody())
      );
      expect(init.status).toBe(200);
      const sessionId = init.headers["mcp-session-id"];
      expect(typeof sessionId).toBe("string");
      const held = requestWithAgent(
        agent,
        server.port,
        "POST",
        MCP_PATH,
        sessionHeaders(sessionId as string, { "x-hold": "1" }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
      );
      await started;
      let closeError: Error | undefined;
      let closedAt = 0;
      const closePromise = new Promise<void>((resolve) => {
        server.server.close((err?: Error) => {
          closeError = err;
          closedAt = Date.now();
          resolve();
        });
      });
      const releaseStartedAt = Date.now();
      release();
      const heldRes = await withTimeout(held, 2000);
      expect(heldRes.status).toBe(404);
      await withTimeout(closePromise, 1000);
      expect(closeError).toBeUndefined();
      expect(closedAt - releaseStartedAt).toBeLessThan(1000);
    } finally {
      agent.destroy();
    }
  });

  it("closes a keep-alive connection after a partial body completes during server.close", async () => {
    const server = await startTestServer();
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const split = Math.floor(body.length / 2);
      const pending = startStreamingPost(server.port, initHeaders(), agent);
      pending.req.write(body.slice(0, split));
      await new Promise((resolve) => setTimeout(resolve, 20));
      let closeError: Error | undefined;
      let closedAt = 0;
      const closePromise = new Promise<void>((resolve) => {
        server.server.close((err?: Error) => {
          closeError = err;
          closedAt = Date.now();
          resolve();
        });
      });
      const resumedAt = Date.now();
      pending.req.write(body.slice(split));
      pending.req.end();
      const res = await withTimeout(pending.response, 2000);
      expect(res.status).toBe(400);
      await withTimeout(closePromise, 1000);
      expect(closeError).toBeUndefined();
      expect(closedAt - resumedAt).toBeLessThan(1000);
    } finally {
      agent.destroy();
    }
  });

  it("a partial body aborted during server.close still lets close finish", async () => {
    const server = await startTestServer();
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const pending = startStreamingPost(server.port, initHeaders(), agent);
      void pending.response.catch(() => undefined);
      pending.req.write('{"jsonrpc":');
      await new Promise((resolve) => setTimeout(resolve, 20));
      let closeError: Error | undefined;
      let closedAt = 0;
      const closePromise = new Promise<void>((resolve) => {
        server.server.close((err?: Error) => {
          closeError = err;
          closedAt = Date.now();
          resolve();
        });
      });
      const abortAt = Date.now();
      pending.req.destroy();
      await withTimeout(closePromise, 1000);
      expect(closeError).toBeUndefined();
      expect(closedAt - abortAt).toBeLessThan(1000);
    } finally {
      agent.destroy();
    }
  });
});
