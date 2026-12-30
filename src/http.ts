import { createServer, type IncomingMessage, type ServerResponse, type Server } from "http";
import { randomUUID } from "crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WellKnownService } from "./discovery/well-known.js";
import { WELL_KNOWN_PATH, WELL_KNOWN_CACHE_TTL_SECONDS } from "./discovery/well-known.js";
import type { MetricsRegistry } from "./metrics/registry.js";
import type { HealthReport } from "./health.js";

// HTTP transport — Fase A (stdio → StreamableHTTP).
// Two surfaces only:
//   GET  /.well-known/seller-mcp-capabilities  — the E-12 trust anchor at its CANONICAL
//        route (e12-signoff §5 RATIFIED). Public by design; Cache-Control aligned with
//        the ratified buyer-side TTL (§6, ≤15 min).
//   POST/GET/DELETE /mcp — StreamableHTTP MCP endpoint (session-per-buyer-agent).
// Anything else → 404 with an empty body (no surface disclosure).
//
// Default bind is 127.0.0.1: serving EXTERNALLY (0.0.0.0 / public host) remains an
// infra act gated by blockers #8/#10 — the operator must set MCP_HTTP_HOST explicitly.

export const MCP_PATH = "/mcp";
export const METRICS_PATH = "/metrics";
export const HEALTH_PATH = "/health";

// Maximum accepted request-body size on the /mcp POST surface. MCP JSON-RPC calls are small
// (a buyer token + a few coarse params), so 256 KiB is generous headroom; the cap bounds the
// memory a single request can force the process to buffer, closing an unbounded-body OOM /
// backpressure vector on the HTTP transport. Enforced while streaming, so it also holds for
// chunked bodies that carry no (or a spoofed) Content-Length.
export const MAX_REQUEST_BODY_BYTES = 256 * 1024;

// Loopback-only exposure for /metrics. The default bind is 127.0.0.1, but a request
// can still arrive from elsewhere if the operator binds externally (infra act #8/#10);
// the metrics surface must never be reachable off-host. Accept IPv4 loopback, IPv6
// loopback, and the IPv4-mapped-IPv6 form Node reports on dual-stack sockets.
export function isLoopback(remoteAddress: string): boolean {
  return (
    remoteAddress === "127.0.0.1" ||
    remoteAddress === "::1" ||
    remoteAddress === "::ffff:127.0.0.1"
  );
}

export interface HttpOptions {
  host: string;
  port: number;
  // Host names, besides loopback ones, that requests may name (MCP_ALLOWED_HOSTS, comma-separated).
  allowedHosts?: string[];
}

export function httpOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): HttpOptions {
  const host = env.MCP_HTTP_HOST ?? "127.0.0.1";
  const port = env.MCP_HTTP_PORT ? Number(env.MCP_HTTP_PORT) : 3900;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`[http] Invalid MCP_HTTP_PORT: ${env.MCP_HTTP_PORT}`);
  }
  const allowedHosts = (env.MCP_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter((h) => h !== "");
  return { host, port, ...(allowedHosts.length > 0 ? { allowedHosts } : {}) };
}

const LOOPBACK_HOST_NAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

// DNS-rebinding guard. A page in the operator's browser can rebind its own name to 127.0.0.1 and
// reach a loopback-bound node from 127.0.0.1, so the socket address proves nothing; the Host header
// still carries the page's name. A loopback-bound node, or one given MCP_ALLOWED_HOSTS, answers
// only to loopback names and the allowed ones. A node bound to a public address without the list
// accepts any name, since only the operator knows the public one.
export function hostGuard(opts: HttpOptions): (hostHeader: string | undefined) => boolean {
  const allowed = opts.allowedHosts ?? [];
  if (!LOOPBACK_HOST_NAMES.has(opts.host) && allowed.length === 0) return () => true;
  // Compared by name: the port a client puts in Host depends on the proxy in front of the node.
  const hostName = (host: string) => host.toLowerCase().replace(/:\d+$/, "");
  const names = new Set([...LOOPBACK_HOST_NAMES, ...allowed.map(hostName)]);
  return (hostHeader) => hostHeader !== undefined && names.has(hostName(hostHeader));
}

interface HttpDeps {
  // One McpServer per MCP session — buildServer is cheap and sessions stay isolated.
  makeServer: () => McpServer;
  wellKnown: WellKnownService;
  // Optional operator-facing metrics. When absent, /metrics does not exist (404) —
  // a deployment opts in by injecting the shared registry (same instance buildServer holds).
  metricsRegistry?: MetricsRegistry;
  // Optional health snapshot provider for GET /health. When absent, /health still answers
  // with a basic liveness ("ok" + version unknown) — the process is up if it can reply.
  getHealth?: () => HealthReport;
}

// Thrown by readJsonBody when the stream crosses MAX_REQUEST_BODY_BYTES. Distinguished from a
// JSON parse error so the caller can answer 413 (too large) rather than 400 (malformed).
class PayloadTooLargeError extends Error {}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    // Fail fast the instant the cap is crossed — never accumulate an unbounded body in memory.
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
}

function jsonRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

export async function startHttpServer(deps: HttpDeps, opts: HttpOptions): Promise<Server> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const isAllowedHost = hostGuard(opts);

  const httpServer = createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host)) {
        res.writeHead(421).end();
        return;
      }
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

      // E-12 trust anchor at its canonical route — public, no auth, no audit event
      // (the 16 ratified event classes contain no discovery-read class; set is closed).
      if (url.pathname === WELL_KNOWN_PATH && req.method === "GET") {
        const signedDoc = await deps.wellKnown.sign();
        res.writeHead(200, {
          "Content-Type": "application/jose",
          "Cache-Control": `public, max-age=${WELL_KNOWN_CACHE_TTL_SECONDS}`,
        });
        res.end(signedDoc);
        return;
      }

      // Operator metrics — Prometheus scrape target. Loopback-only, no auth (the host
      // boundary IS the authorization boundary), never cached. When no registry is
      // injected the route does not exist at all (404), indistinguishable from any
      // other unknown path — the feature is off by omission.
      if (url.pathname === METRICS_PATH && req.method === "GET") {
        if (!deps.metricsRegistry) {
          res.writeHead(404).end();
          return;
        }
        if (!isLoopback(req.socket.remoteAddress ?? "")) {
          // Empty body — do not confirm the route exists to an off-host caller.
          res.writeHead(403).end();
          return;
        }
        deps.metricsRegistry.set("mcp_active_sessions", sessions.size);
        res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
        res.end(deps.metricsRegistry.render());
        return;
      }

      // Health snapshot — for orchestrators, load balancers, uptime checks. Public by
      // design (an off-host probe must reach it), but the payload is deliberately
      // non-sensitive: node version + aggregate durability signal only, never buyer data
      // or counts. Always 200 when the process can answer (liveness); a degraded audit
      // durability shows in the body (status:"degraded"), not as a dropped connection.
      if (url.pathname === HEALTH_PATH && req.method === "GET") {
        const report = deps.getHealth
          ? deps.getHealth()
          : { status: "ok" as const, version: "unknown", persistence_healthy: true };
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(report));
        return;
      }

      if (url.pathname !== MCP_PATH) {
        res.writeHead(404).end();
        return;
      }

      let body: unknown;
      if (req.method === "POST") {
        try {
          body = await readJsonBody(req);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            // Generic 413 — do not echo the cap value (soap-fault-redaction §2).
            jsonRpcError(res, 413, -32600, "Request too large");
            return;
          }
          jsonRpcError(res, 400, -32700, "Parse error");
          return;
        }
      }

      const sessionId = req.headers["mcp-session-id"];
      let transport = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;

      if (!transport) {
        // Only an initialize request may open a new session.
        if (req.method !== "POST" || sessionId !== undefined || !isInitializeRequest(body)) {
          jsonRpcError(res, 400, -32000, "Bad Request: no valid session");
          return;
        }
        const newTransport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id): void => {
            sessions.set(id, newTransport);
          },
        });
        newTransport.onclose = () => {
          if (newTransport.sessionId) sessions.delete(newTransport.sessionId);
        };
        await deps.makeServer().connect(newTransport);
        transport = newTransport;
      }

      await transport.handleRequest(req, res, body);
    } catch (err) {
      // Never leak internals over the wire (soap-fault-redaction §2).
      process.stderr.write(`[http] request error: ${err instanceof Error ? err.message : String(err)}\n`);
      if (!res.headersSent) {
        jsonRpcError(res, 500, -32603, "Internal error");
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(opts.port, opts.host, resolve);
  });

  return httpServer;
}
