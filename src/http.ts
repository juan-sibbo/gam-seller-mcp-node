import { createServer, type IncomingMessage, type ServerResponse, type Server } from "http";
import { randomUUID } from "crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WellKnownService } from "./discovery/well-known.js";
import { WELL_KNOWN_PATH, WELL_KNOWN_CACHE_TTL_SECONDS } from "./discovery/well-known.js";
import { HttpRejectReason, type MetricsRegistry } from "./metrics/registry.js";
import type { HealthReport } from "./health.js";
import {
  PostQuota,
  clientIp,
  isAllowedOrigin,
  normalizeIp,
  parseAllowedOrigins,
  resolveHttpLimits,
  type HttpLimits,
} from "./http-admission.js";
import { SessionRegistry } from "./http-sessions.js";

// HTTP transport — StreamableHTTP MCP endpoint plus operator surfaces.
//   GET  /.well-known/seller-mcp-capabilities  — the E-12 trust anchor at its CANONICAL
//        route (e12-signoff §5 RATIFIED). Public by design; Cache-Control aligned with
//        the ratified buyer-side TTL (§6, ≤15 min).
//   POST/GET/DELETE /mcp — StreamableHTTP MCP endpoint (session-per-buyer-agent), with
//        Origin, POST-quota, body-size, session and idle-expiry admission controls.
//   GET  /metrics — loopback-only operator scrape target (no registry injected → 404).
//   GET  /health  — non-sensitive liveness/readiness snapshot.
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
  // Browser-like Origin values admitted to /mcp (MCP_ALLOWED_ORIGINS, canonical HTTPS).
  allowedOrigins?: string[];
  // Single proxy peer whose X-Forwarded-For last address is trusted (MCP_TRUSTED_PROXY).
  trustedProxy?: string;
  // Per-IP session cap from MCP_HTTP_MAX_SESSIONS_PER_IP; resolveHttpLimits applies it.
  maxSessionsPerIp?: number;
}

function splitEnvList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

function parseTrustedProxy(raw: string | undefined, hasAllowedHosts: boolean): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = normalizeIp(raw);
  if (normalized === undefined) {
    throw new Error(`[http] Invalid MCP_TRUSTED_PROXY: ${raw}`);
  }
  if (!hasAllowedHosts) {
    throw new Error("[http] MCP_TRUSTED_PROXY requires MCP_ALLOWED_HOSTS to be set");
  }
  return normalized;
}

function parseMaxSessionsPerIp(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`[http] Invalid MCP_HTTP_MAX_SESSIONS_PER_IP: ${raw}`);
  }
  const value = Number(raw);
  if (value < 1 || value > 32) {
    throw new Error(`[http] Invalid MCP_HTTP_MAX_SESSIONS_PER_IP: ${raw}`);
  }
  return value;
}

export function httpOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): HttpOptions {
  const host = env.MCP_HTTP_HOST ?? "127.0.0.1";
  const port = env.MCP_HTTP_PORT ? Number(env.MCP_HTTP_PORT) : 3900;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`[http] Invalid MCP_HTTP_PORT: ${env.MCP_HTTP_PORT}`);
  }
  const allowedHosts = splitEnvList(env.MCP_ALLOWED_HOSTS);
  const originValues = splitEnvList(env.MCP_ALLOWED_ORIGINS);
  const allowedOrigins = originValues.length > 0 ? parseAllowedOrigins(originValues) : undefined;
  const trustedProxy = parseTrustedProxy(env.MCP_TRUSTED_PROXY, allowedHosts.length > 0);
  const maxSessionsPerIp = parseMaxSessionsPerIp(env.MCP_HTTP_MAX_SESSIONS_PER_IP);
  return {
    host,
    port,
    ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
    ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
    ...(trustedProxy !== undefined ? { trustedProxy } : {}),
    ...(maxSessionsPerIp !== undefined ? { maxSessionsPerIp } : {}),
  };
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
  limits?: Partial<HttpLimits>;
  // Test-only clock for quotas and session idle expiry.
  now?: () => number;
}

interface ServerContext {
  deps: HttpDeps;
  opts: HttpOptions;
  sessions: SessionRegistry<StreamableHTTPServerTransport>;
  quota: PostQuota;
  isAllowedHost: (hostHeader: string | undefined) => boolean;
}

type BodyReadResult =
  | { kind: "body"; text: string }
  | { kind: "too_large" }
  | { kind: "aborted" };

// Event-based reader so an over-sized upload can be answered immediately; destroying the
// request stream via an async iterator would reset the socket before the client sees 413.
function readBody(req: IncomingMessage): Promise<BodyReadResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = (): void => {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onAborted);
      req.removeListener("aborted", onAborted);
      req.removeListener("close", onClose);
    };
    const settle = (result: BodyReadResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
        settle({ kind: "too_large" });
        req.resume();
        return;
      }
      chunks.push(buf);
    };
    const onEnd = (): void => {
      settle({ kind: "body", text: Buffer.concat(chunks).toString("utf-8") });
    };
    const onAborted = (): void => {
      settle({ kind: "aborted" });
    };
    const onClose = (): void => {
      if (!req.complete) settle({ kind: "aborted" });
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onAborted);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

function hasOversizedContentLength(req: IncomingMessage): boolean {
  const raw = req.headers["content-length"];
  if (typeof raw !== "string") return false;
  const declared = Number(raw);
  return Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES;
}

function parseRequestUrl(rawUrl: string | undefined): URL | undefined {
  try {
    return new URL(rawUrl ?? "/", "http://localhost");
  } catch {
    return undefined;
  }
}

function hasProxyHeaders(req: IncomingMessage): boolean {
  return Object.keys(req.headers).some((name) => {
    const lower = name.toLowerCase();
    return lower === "forwarded" || lower.startsWith("x-forwarded-");
  });
}

function isConnectionAlive(req: IncomingMessage, res: ServerResponse): boolean {
  return (
    !res.destroyed &&
    !res.writableEnded &&
    !res.closed &&
    req.socket !== undefined &&
    !req.socket.destroyed
  );
}

interface RejectSpec {
  status: number;
  reason?: HttpRejectReason;
  code?: number;
  message?: string;
  close?: boolean;
}

// Single admission-rejection helper: every rejected request increments its reason exactly once.
function reject(res: ServerResponse, metrics: MetricsRegistry | undefined, spec: RejectSpec): void {
  if (spec.reason !== undefined && metrics !== undefined) {
    metrics.increment("mcp_http_rejected_total", { reason: spec.reason });
  }
  const headers: Record<string, string> = {};
  if (spec.close) headers.Connection = "close";
  if (spec.message !== undefined) {
    headers["Content-Type"] = "application/json";
    res.writeHead(spec.status, headers);
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: spec.code ?? -32603, message: spec.message },
        id: null,
      })
    );
    return;
  }
  res.writeHead(spec.status, headers);
  res.end();
}

function rejectNoSession(res: ServerResponse, metrics: MetricsRegistry | undefined): void {
  reject(res, metrics, {
    status: 400,
    reason: HttpRejectReason.NO_SESSION,
    code: -32000,
    message: "Bad Request: no valid session",
  });
}

function rejectSessionNotFound(res: ServerResponse, metrics: MetricsRegistry | undefined): void {
  reject(res, metrics, {
    status: 404,
    reason: HttpRejectReason.SESSION_NOT_FOUND,
    code: -32001,
    message: "Session not found",
  });
}

function rejectTooLarge(res: ServerResponse, metrics: MetricsRegistry | undefined): void {
  reject(res, metrics, {
    status: 413,
    reason: HttpRejectReason.BODY_TOO_LARGE,
    code: -32600,
    message: "Request too large",
    close: true,
  });
}

function rejectParseError(res: ServerResponse, metrics: MetricsRegistry | undefined): void {
  reject(res, metrics, {
    status: 400,
    reason: HttpRejectReason.PARSE_ERROR,
    code: -32700,
    message: "Parse error",
  });
}

async function serveWellKnown(ctx: ServerContext, res: ServerResponse): Promise<void> {
  const signedDoc = await ctx.deps.wellKnown.sign();
  res.writeHead(200, {
    "Content-Type": "application/jose",
    "Cache-Control": `public, max-age=${WELL_KNOWN_CACHE_TTL_SECONDS}`,
  });
  res.end(signedDoc);
}

function serveMetrics(ctx: ServerContext, req: IncomingMessage, res: ServerResponse): void {
  if (!ctx.deps.metricsRegistry) {
    reject(res, undefined, { status: 404 });
    return;
  }
  if (!isLoopback(req.socket.remoteAddress ?? "") || hasProxyHeaders(req)) {
    reject(res, undefined, { status: 403 });
    return;
  }
  ctx.sessions.sweep();
  ctx.deps.metricsRegistry.set("mcp_active_sessions", ctx.sessions.size);
  res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
  res.end(ctx.deps.metricsRegistry.render());
}

function serveHealth(ctx: ServerContext, res: ServerResponse): void {
  const report = ctx.deps.getHealth
    ? ctx.deps.getHealth()
    : { status: "ok" as const, version: "unknown", persistence_healthy: true };
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(report));
}

async function handleRequest(ctx: ServerContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!ctx.isAllowedHost(req.headers.host)) {
    reject(res, ctx.deps.metricsRegistry, { status: 421, reason: HttpRejectReason.HOST });
    return;
  }
  const url = parseRequestUrl(req.url);
  if (!url) {
    reject(res, undefined, { status: 400 });
    return;
  }
  if (url.pathname === WELL_KNOWN_PATH && req.method === "GET") {
    await serveWellKnown(ctx, res);
    return;
  }
  if (url.pathname === METRICS_PATH && req.method === "GET") {
    serveMetrics(ctx, req, res);
    return;
  }
  if (url.pathname === HEALTH_PATH && req.method === "GET") {
    serveHealth(ctx, res);
    return;
  }
  if (url.pathname !== MCP_PATH) {
    reject(res, undefined, { status: 404 });
    return;
  }
  await handleMcp(ctx, req, res);
}

async function handleMcp(ctx: ServerContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isAllowedOrigin(req.headers.origin, ctx.opts.allowedOrigins ?? [])) {
    reject(res, ctx.deps.metricsRegistry, {
      status: 403,
      reason: HttpRejectReason.ORIGIN,
      code: -32000,
      message: "Forbidden",
      close: true,
    });
    return;
  }
  if (req.method !== "POST") {
    await handleNonPostMcp(ctx, req, res);
    return;
  }
  const ip = clientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], ctx.opts.trustedProxy);
  const admission = ctx.quota.admit(ip);
  if (admission !== "ok") {
    reject(res, ctx.deps.metricsRegistry, {
      status: 429,
      reason:
        admission === "ip_quota" ? HttpRejectReason.IP_QUOTA : HttpRejectReason.GLOBAL_QUOTA,
      code: -32000,
      message: "Too many requests",
      close: true,
    });
    return;
  }
  await handlePostMcp(ctx, res, req, ip);
}

interface PostSessionState {
  sessionId?: string;
  work?: { transport: StreamableHTTPServerTransport; end(): void };
}

function beginPostSession(
  ctx: ServerContext,
  req: IncomingMessage,
  res: ServerResponse
): PostSessionState | undefined {
  const rawSessionId = req.headers["mcp-session-id"];
  const sessionId =
    typeof rawSessionId === "string" && rawSessionId !== "" ? rawSessionId : undefined;
  if (sessionId === undefined) return {};
  if (!isConnectionAlive(req, res)) return undefined;
  const work = ctx.sessions.begin(sessionId);
  if (work) res.once("close", work.end);
  return { sessionId, work };
}

async function handlePostMcp(
  ctx: ServerContext,
  res: ServerResponse,
  req: IncomingMessage,
  ip: string
): Promise<void> {
  const session = beginPostSession(ctx, req, res);
  if (!session) return;
  if (hasOversizedContentLength(req)) {
    req.resume();
    rejectTooLarge(res, ctx.deps.metricsRegistry);
    return;
  }
  const read = await readBody(req);
  if (read.kind === "aborted") return;
  if (read.kind === "too_large") {
    rejectTooLarge(res, ctx.deps.metricsRegistry);
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    rejectParseError(res, ctx.deps.metricsRegistry);
    return;
  }
  if (Array.isArray(body)) {
    reject(res, ctx.deps.metricsRegistry, {
      status: 400,
      reason: HttpRejectReason.BATCH,
      code: -32600,
      message: "Invalid Request",
    });
    return;
  }
  await routePostBody(ctx, req, res, ip, body, session);
}

async function routePostBody(
  ctx: ServerContext,
  req: IncomingMessage,
  res: ServerResponse,
  ip: string,
  body: unknown,
  session: PostSessionState
): Promise<void> {
  if (session.sessionId === undefined) {
    if (!isInitializeRequest(body)) {
      rejectNoSession(res, ctx.deps.metricsRegistry);
      return;
    }
    await createSession(ctx, req, res, ip, body);
    return;
  }
  if (!isConnectionAlive(req, res)) return;
  const transport = ctx.sessions.get(session.sessionId);
  if (!session.work || !transport || transport !== session.work.transport) {
    rejectSessionNotFound(res, ctx.deps.metricsRegistry);
    return;
  }
  await transport.handleRequest(req, res, body);
}

async function handleNonPostMcp(
  ctx: ServerContext,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const rawSessionId = req.headers["mcp-session-id"];
  const sessionId =
    typeof rawSessionId === "string" && rawSessionId !== "" ? rawSessionId : undefined;
  if (sessionId === undefined) {
    rejectNoSession(res, ctx.deps.metricsRegistry);
    return;
  }
  const transport = ctx.sessions.get(sessionId);
  if (!transport) {
    rejectSessionNotFound(res, ctx.deps.metricsRegistry);
    return;
  }
  await transport.handleRequest(req, res);
}

async function closeTransportQuietly(transport: StreamableHTTPServerTransport): Promise<void> {
  try {
    await transport.close();
  } catch (err) {
    process.stderr.write(
      `[http] transport close failed: ${err instanceof Error ? err.message : String(err)}\n`
    );
  }
}

async function createSession(
  ctx: ServerContext,
  req: IncomingMessage,
  res: ServerResponse,
  ip: string,
  body: unknown
): Promise<void> {
  const reserved = ctx.sessions.reserve(ip);
  if (!reserved.ok) {
    reject(res, ctx.deps.metricsRegistry, {
      status: 503,
      reason:
        reserved.reason === "ip_limit"
          ? HttpRejectReason.SESSION_IP_LIMIT
          : HttpRejectReason.SESSION_LIMIT,
      code: -32000,
      message: "Service unavailable",
    });
    return;
  }
  const { reservation } = reserved;
  let committed = false;
  const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id): void => {
      committed = true;
      reservation.commit(id, transport);
    },
  });
  transport.onclose = (): void => {
    if (transport.sessionId) ctx.sessions.remove(transport.sessionId);
  };
  try {
    await ctx.deps.makeServer().connect(transport);
    await transport.handleRequest(req, res, body);
  } finally {
    if (!committed) {
      reservation.release();
      await closeTransportQuietly(transport);
    }
  }
}

async function serveRequest(ctx: ServerContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    await handleRequest(ctx, req, res);
  } catch (err) {
    process.stderr.write(
      `[http] request error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    if (!res.headersSent) {
      if (!res.destroyed) {
        reject(res, undefined, { status: 500, code: -32603, message: "Internal error" });
      }
    } else if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}

function listen(httpServer: Server, opts: HttpOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    httpServer.once("error", onError);
    httpServer.listen(opts.port, opts.host, () => {
      httpServer.removeListener("error", onError);
      resolve();
    });
  });
}

function closeIdleAfterResponse(httpServer: Server, res: ServerResponse): void {
  const socket = res.socket;
  if (socket?.destroyed) return;
  httpServer.closeIdleConnections();
  if (socket && !socket.destroyed) {
    setImmediate(() => {
      if (!socket.destroyed) httpServer.closeIdleConnections();
    });
  }
}

function installClose(
  httpServer: Server,
  sweepTimer: NodeJS.Timeout,
  sessions: SessionRegistry<StreamableHTTPServerTransport>,
  markClosing: () => void
): void {
  const nativeClose = httpServer.close.bind(httpServer);
  httpServer.close = ((callback?: (err?: Error) => void): Server => {
    clearInterval(sweepTimer);
    markClosing();
    // Native "close" never fires while a GET SSE response stays open, so end sessions first.
    void sessions.closeAll();
    return nativeClose(callback);
  }) as typeof httpServer.close;
}

export async function startHttpServer(deps: HttpDeps, opts: HttpOptions): Promise<Server> {
  const now = deps.now ?? Date.now;
  const limits = resolveHttpLimits({
    ...(opts.maxSessionsPerIp !== undefined ? { maxSessionsPerIp: opts.maxSessionsPerIp } : {}),
    ...deps.limits,
  });
  const sessions = new SessionRegistry<StreamableHTTPServerTransport>(
    {
      maxSessions: limits.maxSessions,
      maxSessionsPerIp: limits.maxSessionsPerIp,
      sessionIdleMs: limits.sessionIdleMs,
    },
    now
  );
  const ctx: ServerContext = {
    deps,
    opts,
    sessions,
    quota: new PostQuota(limits, now),
    isAllowedHost: hostGuard(opts),
  };
  const closeState: { server?: Server; closing: boolean } = { closing: false };
  const httpServer = createServer((req, res) => {
    res.once("close", () => {
      if (closeState.closing && closeState.server) {
        closeIdleAfterResponse(closeState.server, res);
      }
    });
    void serveRequest(ctx, req, res);
  });
  closeState.server = httpServer;
  await listen(httpServer, opts);
  const sweepTimer = setInterval(() => sessions.sweep(), 60_000);
  sweepTimer.unref();
  installClose(httpServer, sweepTimer, sessions, () => {
    closeState.closing = true;
  });
  return httpServer;
}
