#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { isEntrypoint } from "./entrypoint.js";
import { PolicyEngine } from "./policy/engine.js";
import { EntitlementStore, loadEntitlementsFromFile } from "./policy/entitlements.js";
import { DEV_DSR_STATE_PATH, loadDsrState } from "./policy/dsr-state.js";
import { AllowedSurface } from "./policy/types.js";
import {
  conformsToDisclosure,
  CreateIntentDisclosure,
  DiscoverProductsDisclosure,
  ForecastDisclosure,
  CheckAvailabilityDisclosure,
  RevokeIntentDisclosure,
  type Disclosure,
} from "./policy/disclosure.js";
import { ErrorCode, makeSafeError } from "./errors/envelope.js";
import { loadOrCreateKeyPair } from "./identity/keystore.js";
import { TokenIssuer } from "./identity/issuer.js";
import { TokenValidator } from "./identity/validator.js";
import { Denylist, DEV_DENYLIST_PATH } from "./identity/denylist.js";
import { BUYER_ISS, BUYER_AUD } from "./identity/types.js";
import { WellKnownService } from "./discovery/well-known.js";
import { CatalogStore, FAMILY_ID_RE, loadCatalogFromFile } from "./catalog/store.js";
import { PricingStore, loadPricingFromFile } from "./pricing/store.js";
import { projectFamily } from "./catalog/projection.js";
import { IntentStore, type Intent, DEFAULT_INTENT_TTL_MS, DEV_INTENT_PATH } from "./intent/store.js";
import { resolveHandoffSink, NullHandoffSink, type HandoffSink } from "./intent/handoff.js";
import { RateLimiter } from "./rate-limiter/limiter.js";
import { ForecastEngine } from "./forecast/engine.js";
import { loadForecastSourceFromFile, SeededForecastSource } from "./forecast/seeded-source.js";
import { ForecastUnavailableError, GAM_REFRESH_INTERVAL_MS, loadGamForecastSourceFromFile, type GamForecastSource } from "./forecast/gam-source.js";
import type { ForecastSource } from "./forecast/source.js";
import { PERIOD_RE, canonicalPeriod } from "./forecast/period.js";
import { loadDisclosurePolicyFromFile } from "./forecast/disclosure-policy.js";
import { loadDeploymentConfigFromFile } from "./config/deployment.js";
import { isDemoMode, demoFallbackFiles, assertOperatorConfigWhenRequired, requiresIdempotencyKey } from "./config/resolve.js";
import { AuditLedger } from "./audit/ledger.js";
import { ReplayGuard } from "./audit/replay.js";
import { HeadHashAnchor, ANCHOR_INTERVAL_MS } from "./audit/anchor.js";
import { assertRestorable, ensureGenesisAnchor, openVerifiedAudit } from "./audit/open.js";
import { RetentionService, DEV_ARCHIVE_PATH, runRetentionCycle, RETENTION_INTERVAL_MS } from "./audit/retention.js";
import { EventClass } from "./audit/event.js";
import { startHttpServer, httpOptionsFromEnv } from "./http.js";
import { buildHealthReport } from "./health.js";
import { packageVersion } from "./config/paths.js";
import { MetricsRegistry, MetricTool, ToolOutcome, AuthFailReason, HandoffOutcome } from "./metrics/registry.js";
import { randomUUID } from "crypto";
import { OwnerLease } from "./owner-lease.js";
import { setStateGuard } from "./state-guard.js";

// Buyer contract shape. Bumped 0.1.0 → 0.2.0 in v0.4 Bloque A: buyer surfaces no longer
// accept a buyer_id argument (identity is derived from the token's sub) — a breaking
// change to the tool input shape, so the contract version moves.
const CONTRACT_VERSION = "0.2.0";

// How often the background sweep ages out expired intents (v0.6+ intent lifecycle).
// A minute is fine: the intent TTL is minutes-to-hours and expiry is not latency-sensitive.
const INTENT_SWEEP_INTERVAL_MS = 60_000;

// Demo-mode "try me": the buyer that the bundled pilot-publisher example grants catalog
// access to, and the TTL of the ready-to-use token the node prints on boot in demo mode.
const DEMO_BUYER_ID = "pilot-buyer-001";
const DEMO_TOKEN_TTL_SECONDS = 24 * 60 * 60;

// Buyer-supplied strings, bounded so the SDK refuses an oversized or malformed value before any
// handler runs and nothing of it reaches the ledger. A buyer JWT (RS256, a handful of claims) is
// under 1 KB; the token cap leaves room for larger claim sets.
const MAX_TOKEN_LENGTH = 8 * 1024;
const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
// A JWT is base64url segments joined by dots, all ASCII, so the length cap is also a byte cap.
const TOKEN_RE = /^[A-Za-z0-9_.-]*$/;
const TOKEN_INPUT = z.string().max(MAX_TOKEN_LENGTH).regex(TOKEN_RE).optional().describe("Buyer bearer JWT (RS256, aud=seller-mcp-node). Identity is derived from token.sub.");
const CLIENT_REQUEST_ID_INPUT = z.string().regex(CLIENT_REQUEST_ID_RE).optional().describe("Idempotency key for replay detection (1-128 of A-Z a-z 0-9 . _ : -) — required on every call unless the operator opted out; fresh value per call");
const FAMILY_ID_INPUT = z.string().regex(FAMILY_ID_RE).describe("Product family ID from discover_products");
// Parsed to the canonical spelling here, so the ledger, the intent store and the handoff only ever
// see one form of a period.
const PERIOD_INPUT = z.string().regex(PERIOD_RE).transform((period) => canonicalPeriod(period)!).describe("Target period: YYYY-MM, Qn-YYYY or YYYY-Qn, years 2000-2099 (e.g. 2026-10, Q4-2026); every spelling of a period gets the same answer");
const INTENT_ID_INPUT = z.uuid().transform((id) => id.toLowerCase()).describe("The intent_id returned by create_intent");

interface ServerDeps {
  store: EntitlementStore;
  issuer: TokenIssuer;
  validator: TokenValidator;
  wellKnown: WellKnownService;
  catalog: CatalogStore;
  pricingStore: PricingStore;
  rateLimiter: RateLimiter;
  forecastEngine: ForecastEngine;
  forecastRateLimiter: RateLimiter;
  // check_availability limiter. Optional for back-compat with existing buildServer call sites;
  // when absent a fresh per-server limiter with the default read policy is used.
  availabilityRateLimiter?: RateLimiter;
  ledger: AuditLedger;
  replayGuard: ReplayGuard;
  // Commitment store (v0.5 Bloque B). Optional for back-compat with existing buildServer
  // call sites that predate create_intent; when absent a fresh per-server store is used.
  // main() always passes ONE shared instance so intents survive across HTTP connections
  // (buildServer is called per-connection) — the same reason ledger/replayGuard are shared.
  intentStore?: IntentStore;
  // Per-buyer rate limiter for create_intent (N=1/T=30s). Optional/shared for the same
  // reason as intentStore: main() passes one instance so the throttle holds across
  // connections. Absent → a fresh per-server limiter (fine for single-call tests).
  intentRateLimiter?: RateLimiter;
  // Per-buyer rate limiter for revoke_intent (C-13). Separate instance from create's so a
  // revoke never consumes a buyer's create budget (and vice-versa). Optional/shared for the
  // same reason as intentRateLimiter. Uses a shorter window (see REVOKE_INTENT_RATE_LIMIT_WINDOW_MS).
  revokeIntentRateLimiter?: RateLimiter;
  // Optional operator metrics. When absent, every handler runs unchanged and no
  // series are recorded — observability is additive, never on the request's critical path.
  metricsRegistry?: MetricsRegistry;
  // When true, an authenticated request without a client_request_id is rejected (issue #82):
  // client_request_id drives SEC-GATE-3 replay detection, so omitting it must not bypass the gate.
  // Absent → read from MCP_REQUIRE_IDEMPOTENCY_KEY (required by default since v0.9.0; explicit
  // opt-out only). Injectable for tests.
  requireIdempotencyKey?: boolean;
  // Delivery sink for a committed intent — closes the handoff loop to the publisher's classic
  // sales rails (src/intent/handoff.ts). Optional/back-compat: absent → NullHandoffSink (no
  // delivery, create_intent unchanged). main() passes the operator-selected sink (MCP_INTENT_HANDOFF).
  handoffSink?: HandoffSink;
}

// revoke_intent throttle window (C-13). Deliberately shorter than create's ratified 30s: a
// buyer must be able to withdraw several of their OWN intents in succession, so revoking is not
// held to the create quota (that would trap a legitimate multi-revoke). This is defense-in-depth
// against a tight spam loop — NOT the ratified per-request quota (RATE_LIMIT_WINDOW_MS).
const REVOKE_INTENT_RATE_LIMIT_WINDOW_MS = 2_000;
// Upper bound on check_availability's requested volume — far above any real campaign, rejects junk.
const MAX_REQUESTED_IMPRESSIONS = 10_000_000_000;

// Family-taking tools are found by the `family_id` input name, so it is the only family-like
// input name allowed: any other would escape the family check.
export function assertFamilyScopeDeclared(name: string, schema: z.ZodRawShape, hasFamilyScope: boolean): void {
  const renamed = Object.keys(schema).filter((key) => /famil/i.test(key) && key !== "family_id");
  if (renamed.length > 0) {
    throw new Error(`${name}: a family input must be named family_id, not ${renamed.join(", ")}`);
  }
  if (("family_id" in schema) !== hasFamilyScope) {
    throw new Error(`${name}: a tool takes family_id if and only if it declares a family scope`);
  }
}

function buildServer(deps: ServerDeps): McpServer {
  const { store, validator, wellKnown, catalog, pricingStore, rateLimiter, forecastEngine, forecastRateLimiter, ledger, replayGuard, metricsRegistry } = deps;
  const availabilityRateLimiter = deps.availabilityRateLimiter ?? new RateLimiter();
  // SEC-GATE-3 posture: when required, an authenticated request must carry a client_request_id
  // (issue #82) so replay detection cannot be bypassed by omission. Default from env: required.
  const requireIdempotencyKey = deps.requireIdempotencyKey ?? requiresIdempotencyKey();
  // Shared commitment store when provided (main() path); a per-server fallback keeps
  // legacy call sites that never touch create_intent working unchanged.
  const intentStore = deps.intentStore ?? new IntentStore();
  const intentRateLimiter = deps.intentRateLimiter ?? new RateLimiter();
  const revokeIntentRateLimiter = deps.revokeIntentRateLimiter ?? new RateLimiter(REVOKE_INTENT_RATE_LIMIT_WINDOW_MS);
  // Handoff delivery — NullHandoffSink by default so create_intent is unchanged when no handoff
  // is configured (main() injects the operator-selected sink).
  const handoffSink = deps.handoffSink ?? new NullHandoffSink();
  const policy = new PolicyEngine(store);

  // Record a handler's terminal outcome: the labelled call counter plus the current
  // ledger size (which reflects any audit appends this request made). No buyer_id
  // ever reaches these labels — see the MetricsRegistry security invariant.
  function recordOutcome(tool: MetricTool, outcome: ToolOutcome): void {
    metricsRegistry?.increment("mcp_tool_calls_total", { tool, outcome });
    metricsRegistry?.set("mcp_audit_ledger_entries_total", ledger.size());
  }

  const server = new McpServer({
    name: "gam-seller-mcp-node",
    version: CONTRACT_VERSION,
  }, { maxToolInputElements: 16 });

  // Derive the buyer identity from a validated buyer token (v0.4 Bloque A — buyer→node
  // identity binding). Returns { buyer_id } (== token.sub) on success, or null on any
  // failure. There is NO buyer_id input anywhere: a request's identity comes ONLY from
  // its token, so a caller can never act as another buyer (the pre-v0.4 impersonation
  // hole). No token → no derivable identity → deny (require_auth posture, A3).
  // Revocation or invalid token → AUTH_FAILED (soap-fault-redaction-signoff §4 Option A).
  // Emits BUYER_AUTHENTICATION only for a verified buyer identity (allow), an erased buyer
  // (deny, no buyer_id) or a revoked jti (deny, no buyer_id); unverified junk never reaches the
  // ledger. An erased buyer (Art. 17) stays denied before any allow or pseudonym is created.
  // The ledger pseudonymizes buyer_id.
  async function authenticate(
    token: string | undefined,
    surface: AllowedSurface,
    request_id: string
  ): Promise<{ buyer_id: string } | null> {
    if (!token) return null;
    const validation = await validator.validate(token);
    if (validation.valid) {
      const buyer_id = validation.claims?.sub ?? "";
      if (buyer_id === "") return null;
      if (store.isErased(buyer_id)) {
        ledger.append(EventClass.BUYER_AUTHENTICATION, { outcome: "deny", surface }, { buyer_id: "", request_id });
        return null;
      }
      ledger.append(EventClass.BUYER_AUTHENTICATION, { outcome: "allow", surface }, { buyer_id, request_id });
      return { buyer_id };
    }
    if (validation.error === "jti_revoked") {
      ledger.append(EventClass.BUYER_AUTHENTICATION, { outcome: "deny", surface }, { buyer_id: "", request_id });
    }
    return null;
  }

  // Run the Policy Engine and audit the decision.
  // Emits SCOPE_RESOLUTION with outcome + reason (payload is minimized: no entitlement internals).
  function resolveScope(buyer_id: string, surface: AllowedSurface, request_id: string): boolean {
    const decision = policy.decide({
      buyer_id,
      surface,
      scope: "gam.readonly",
      phase: "phase-1-readonly",
      request_id,
    });
    ledger.append(
      EventClass.SCOPE_RESOLUTION,
      { outcome: decision.outcome, surface, reason: decision.reason },
      { buyer_id, request_id }
    );
    return decision.outcome === "ALLOW";
  }

  function authFailedResult(request_id: string) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify(makeSafeError(ErrorCode.AUTH_FAILED, "Authentication failed.", request_id, CONTRACT_VERSION)) }],
      isError: true,
    };
  }

  function replayResult(request_id: string) {
    // Generic message — a replayed request must not be distinguishable from any other
    // invalid request (soap-fault-redaction-signoff §2).
    return {
      content: [{ type: "text" as const, text: JSON.stringify(makeSafeError(ErrorCode.INVALID_REQUEST, "Invalid request.", request_id, CONTRACT_VERSION)) }],
      isError: true,
    };
  }

  function invalidRequestResult(request_id: string) {
    // Generic message — a fail-closed price rejection must not leak the real firm price
    // or whether the family exists (soap-fault-redaction-signoff §2). Same envelope as
    // replayResult by design: the buyer cannot distinguish the reason.
    return {
      content: [{ type: "text" as const, text: JSON.stringify(makeSafeError(ErrorCode.INVALID_REQUEST, "Invalid request.", request_id, CONTRACT_VERSION)) }],
      isError: true,
    };
  }

  function rateLimitedResult(request_id: string) {
    // soap-fault-redaction-signoff §2: generic message, no quota value exposed.
    return {
      content: [{ type: "text" as const, text: JSON.stringify(makeSafeError(ErrorCode.RATE_LIMITED, "Too many requests, retry later.", request_id, CONTRACT_VERSION)) }],
      isError: true,
    };
  }

  type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
  // A handler's refusal decided before it changed any state. The guard gives the call's
  // client_request_id back so the buyer can retry it. A handler that has written anything returns a
  // plain ToolResult, or throws, and the id stays spent.
  interface Rejection {
    rejected: ToolResult;
  }
  const reject = (result: ToolResult): Rejection => ({ rejected: result });
  interface GuardedContext {
    buyer_id: string;
    request_id: string;
  }
  // A tool that takes a family_id serves only the families in the buyer's catalog entitlement.
  // A refused family answers with the tool's own unknown-family result, so a buyer cannot tell
  // a family it was not granted from one that does not exist.
  interface FamilyScope {
    unknownFamilyResult: (request_id: string) => ToolResult;
    outcome: ToolOutcome;
  }

  // Only a catalog family is recorded: an unknown id is buyer-chosen text of any length.
  function checkFamilyEntitlement(buyer_id: string, family_id: string, surface: AllowedSurface, request_id: string): boolean {
    if (catalog.discover(buyer_id).some((f) => f.family_id === family_id)) return true;
    const payload = catalog.hasFamily(family_id)
      ? { outcome: "DENY", surface, reason: "family_not_entitled", family_id }
      : { outcome: "DENY", surface, reason: "family_unknown" };
    ledger.append(EventClass.SCOPE_RESOLUTION, payload, { buyer_id, request_id });
    return false;
  }

  // Register an AUTHENTICATED tool behind the uniform security prologue —
  // idempotency-key presence → token auth (Bloque A) → policy (default-deny) → optional per-surface
  // rate limit → replay (SEC-GATE-3, scoped to the buyer) → family entitlement (tools taking a
  // family_id) — before the domain handler runs. The rate limit comes before the replay check, so a
  // replayed id costs quota and a throttled call does not spend its id. A family refusal or a
  // handler Rejection gives the id back; nothing else does.
  // This makes the gate STRUCTURAL: an authenticated surface cannot be registered WITHOUT it
  // (there is no raw server.tool path for authed tools), so the README's "adding a new tool cannot
  // bypass this" holds by construction, not convention (#67 / C-02). The rate limiter stays
  // per-surface: each tool passes its own instance (every authenticated tool has one since #80,
  // revoke_intent included).
  // Only `well_known_capabilities` (public trust anchor) is registered raw, by design.
  // The epilogue is the disclosure gate: every guarded tool MUST declare a strict response
  // schema (src/policy/disclosure.ts), and a response carrying any undeclared field is replaced
  // by a generic INTERNAL_ERROR before it leaves the node. The surface label above only decides
  // WHO may call a tool; this decides WHAT the tool may return.
  function guardedTool<Args>(
    name: string,
    description: string,
    schema: z.ZodRawShape,
    annotations: ToolAnnotations,
    guard: { surface: AllowedSurface; metricTool: MetricTool; rateLimiter?: RateLimiter; disclosure: Disclosure; family?: FamilyScope },
    handle: (args: Args, ctx: GuardedContext) => ToolResult | Rejection | Promise<ToolResult | Rejection>
  ): void {
    assertFamilyScopeDeclared(name, schema, guard.family !== undefined);
    server.tool(name, description, schema, annotations, async (args) => {
      const request_id = randomUUID();
      const { token, client_request_id } = args as { token?: string; client_request_id?: string };

      // SEC-GATE-3 fail-closed posture (#82): when required, an authenticated request MUST carry a
      // client_request_id — otherwise omitting it would silently bypass replay detection after auth.
      // Generic INVALID_REQUEST (no disclosure of the reason, soap-fault-redaction §2).
      if (requireIdempotencyKey && client_request_id === undefined) {
        recordOutcome(guard.metricTool, ToolOutcome.INVALID_REQUEST);
        return invalidRequestResult(request_id);
      }

      // Identity from token.sub, never input (Bloque A: no impersonation surface).
      const auth = await authenticate(token, guard.surface, request_id);
      if (!auth) {
        metricsRegistry?.increment("mcp_auth_failures_total", { tool: guard.metricTool, reason: AuthFailReason.TOKEN_INVALID });
        recordOutcome(guard.metricTool, ToolOutcome.AUTH_FAILED);
        return authFailedResult(request_id);
      }
      const { buyer_id } = auth;

      // Policy (default-deny) — the allowlist gate.
      if (!resolveScope(buyer_id, guard.surface, request_id)) {
        metricsRegistry?.increment("mcp_auth_failures_total", { tool: guard.metricTool, reason: AuthFailReason.SCOPE_DENIED });
        recordOutcome(guard.metricTool, ToolOutcome.AUTH_FAILED);
        return authFailedResult(request_id);
      }

      // Rate limit — per-surface, consumed ONLY on authorized requests. Absent → no throttle.
      if (guard.rateLimiter && !guard.rateLimiter.check(buyer_id)) {
        metricsRegistry?.increment("mcp_rate_limited_total", { tool: guard.metricTool });
        recordOutcome(guard.metricTool, ToolOutcome.RATE_LIMITED);
        return rateLimitedResult(request_id);
      }

      // Replay (SEC-GATE-3) after auth, so a caller can only ever consume its own buyer's slots.
      if (client_request_id !== undefined && !replayGuard.claim(buyer_id, client_request_id)) {
        metricsRegistry?.increment("mcp_replay_rejected_total", { tool: guard.metricTool });
        recordOutcome(guard.metricTool, ToolOutcome.REPLAY_REJECTED);
        return replayResult(request_id);
      }
      const releaseRequestId = () => {
        if (client_request_id !== undefined) replayGuard.release(buyer_id, client_request_id);
      };

      // After the rate limit, so a refused family costs the same quota as an unknown one.
      if (guard.family && !checkFamilyEntitlement(buyer_id, (args as { family_id: string }).family_id, guard.surface, request_id)) {
        releaseRequestId();
        recordOutcome(guard.metricTool, guard.family.outcome);
        return guard.family.unknownFamilyResult(request_id);
      }

      const outcome = await handle(args as Args, { buyer_id, request_id });
      if ("rejected" in outcome) releaseRequestId();
      const result = "rejected" in outcome ? outcome.rejected : outcome;
      if (!conformsToDisclosure(result, guard.disclosure)) {
        // A handler bug, never buyer-triggerable: surface it to the operator (tool name only, no
        // payload — the payload is exactly what must not travel) and fail closed to the buyer.
        metricsRegistry?.increment("mcp_disclosure_rejected_total", { tool: guard.metricTool });
        process.stderr.write(`[disclosure] ${name}: response does not match its declared schema — withheld\n`);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(makeSafeError(ErrorCode.INTERNAL_ERROR, "An internal error occurred.", request_id, CONTRACT_VERSION)) }],
          isError: true,
        };
      }
      return result;
    });
  }

  // /.well-known/seller-mcp-capabilities — e12-discovery-trust-anchor-signoff.md §2 Opción A.
  // PUBLIC BY DESIGN: this document is the trust anchor a buyer verifies BEFORE any
  // authenticated interaction — gating it behind an entitlement would be a bootstrap
  // deadlock (E-12: "legible, cacheable, sin dependencia de registro externo").
  // Its content is coarse and non-sensitive by construction (§7 fija el contenido mínimo).
  // No entitlement check; no audit event (the 16 ratified classes contain no discovery-read
  // class and the set is closed — decision-package Bloque 2 §2.4).
  server.tool(
    "well_known_capabilities",
    "Return the signed RS256 capability document for this Seller MCP Node.",
    {},
    {
      title: "Capabilities & Trust Anchor",
      readOnlyHint: true,
      openWorldHint: false,
    },
    async () => {
      const signedDoc = await wellKnown.sign();
      // Public, unguarded surface — the only terminal outcome is success.
      recordOutcome(MetricTool.WELL_KNOWN_CAPABILITIES, ToolOutcome.SUCCESS);
      return { content: [{ type: "text", text: signedDoc }] };
    }
  );

  // Product discovery — adapter-boundary-allowed-surfaces-signoff.md §3 (allowlist MVP surface 2)
  // Order: token auth → policy → rate limit. Rate state is only consumed on authorized requests.
  guardedTool<{ token?: string; client_request_id?: string }>(
    "discover_products",
    "Discover coarse product families available to this buyer.",
    {
      token: TOKEN_INPUT,
      client_request_id: CLIENT_REQUEST_ID_INPUT,
    },
    { title: "Discover Products", readOnlyHint: true, openWorldHint: false },
    { surface: AllowedSurface.PRODUCT_DISCOVERY, metricTool: MetricTool.DISCOVER_PRODUCTS, rateLimiter, disclosure: DiscoverProductsDisclosure },
    (_args, { buyer_id, request_id }) => {
      // Synthetic catalog from config — zero GAM (S4).
      // Egress no-leak guard (C4): projectFamily copies ONLY the buyer-facing fields by name,
      // never spreads the raw config object — so a sensitive key added to catalog.json can
      // never reach a buyer. consent_context/legal_basis_provenance are forced to the Pilar 3
      // reserved null. SEC-GATE-13 bisturí: attach the UNIFORM list price when available; only
      // the list price is exposed (per-buyer/exact pricing stays denied — DP-AB-01 §3/§5.1).
      const families = catalog.discover(buyer_id).map((f) =>
        projectFamily(f, pricingStore.priceFor(f.family_id))
      );
      recordOutcome(MetricTool.DISCOVER_PRODUCTS, ToolOutcome.SUCCESS);
      return { content: [{ type: "text", text: JSON.stringify({ families, request_id }) }] };
    }
  );

  function forecastNotFoundResult(request_id: string) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify(makeSafeError(ErrorCode.NOT_FOUND, "No forecast is available for this family and period.", request_id, CONTRACT_VERSION)) }],
      isError: true,
    };
  }
  const forecastFamilyScope: FamilyScope = { unknownFamilyResult: forecastNotFoundResult, outcome: ToolOutcome.UNAVAILABLE };

  // Buyer-safe mapping of a forecast-source failure: no source/GAM detail travels (a thrown message
  // would otherwise be echoed to the buyer by the MCP SDK). Unexpected errors go to the operator log.
  function forecastErrorResult(err: unknown, metricTool: MetricTool, request_id: string) {
    let code: ErrorCode;
    let message: string;
    if (err instanceof ForecastUnavailableError) {
      recordOutcome(metricTool, ToolOutcome.UNAVAILABLE);
      if (err.reason === "unknown_family" || err.reason === "unknown_period") return forecastNotFoundResult(request_id);
      [code, message] = [ErrorCode.UNAVAILABLE, "Forecast temporarily unavailable."];
    } else {
      process.stderr.write(`[forecast] source error: ${err instanceof Error ? err.message : String(err)}\n`);
      [code, message] = [ErrorCode.INTERNAL_ERROR, "An internal error occurred."];
      recordOutcome(metricTool, ToolOutcome.INTERNAL_ERROR);
    }
    return {
      content: [{ type: "text" as const, text: JSON.stringify(makeSafeError(code, message, request_id, CONTRACT_VERSION)) }],
      isError: true,
    };
  }

  // Forecast (bucketized) — s5-forecast-demo-mode-authorization-2026-07-04.md
  // Returns Low/Mid/High availability bucket. synthetic: false only when the source is a live GAM
  // snapshot (config/gam.json); synthetic and seeded sources stay synthetic: true.
  // Z3: response contains only inventory-level data — no audience attributes.
  guardedTool<{ family_id: string; period: string; token?: string; client_request_id?: string }>(
    "get_forecast",
    "Get a coarse availability forecast (Low/Mid/High) for a product family and period. `synthetic` tells whether the bucket comes from a live ad-server forecast.",
    {
      family_id: FAMILY_ID_INPUT,
      period: PERIOD_INPUT,
      token: TOKEN_INPUT,
      client_request_id: CLIENT_REQUEST_ID_INPUT,
    },
    { title: "Get Availability Forecast", readOnlyHint: true, openWorldHint: false },
    { surface: AllowedSurface.FORECAST, metricTool: MetricTool.GET_FORECAST, rateLimiter: forecastRateLimiter, disclosure: ForecastDisclosure, family: forecastFamilyScope },
    async ({ family_id, period }, { buyer_id, request_id }) => {
      let result;
      try {
        result = await forecastEngine.forecast(family_id, period);
      } catch (err) {
        return reject(forecastErrorResult(err, MetricTool.GET_FORECAST, request_id));
      }
      // FORECAST_REQUEST payload is minimized: bucket + coarse identifiers only
      // (no raw avails — KANON §Logs-y-Audit).
      ledger.append(
        EventClass.FORECAST_REQUEST,
        { family_id, period, bucket: result.bucket, synthetic: result.synthetic },
        { buyer_id, request_id }
      );
      recordOutcome(MetricTool.GET_FORECAST, ToolOutcome.SUCCESS);
      return { content: [{ type: "text", text: JSON.stringify({ ...result, request_id }) }] };
    }
  );

  // Availability check — "can you deliver N impressions of this family in this period?"
  // Answers available / partial (up to X) / unavailable. X is the publisher's commercial
  // availability: the forecast estimate rounded down by the disclosure policy (default 2
  // significant figures; disclosure-policy.ts). Served from the forecast source's snapshot — no
  // outbound call on the request path. Z3: inventory-level data only.
  guardedTool<{ family_id: string; period: string; impressions: number; token?: string; client_request_id?: string }>(
    "check_availability",
    "Check whether the publisher can deliver a number of impressions of a product family in a period. Returns available, partial (with the volume it can offer) or unavailable, the viewable share when forecast, and — if the volume does not fit — up to 3 alternative periods or families where it does. Figures are forecast estimates, rounded down (2 significant figures by default), not reservations.",
    {
      family_id: FAMILY_ID_INPUT,
      period: PERIOD_INPUT,
      impressions: z.number().int().positive().max(MAX_REQUESTED_IMPRESSIONS).describe("Impressions the buyer wants to deliver in the period"),
      token: TOKEN_INPUT,
      client_request_id: CLIENT_REQUEST_ID_INPUT,
    },
    { title: "Check Availability", readOnlyHint: true, openWorldHint: false },
    { surface: AllowedSurface.FORECAST, metricTool: MetricTool.CHECK_AVAILABILITY, rateLimiter: availabilityRateLimiter, disclosure: CheckAvailabilityDisclosure, family: forecastFamilyScope },
    async ({ family_id, period, impressions }, { buyer_id, request_id }) => {
      let result;
      try {
        // Alternatives only ever name families this buyer is entitled to see.
        const entitled = new Set(catalog.discover(buyer_id).map((f) => f.family_id));
        result = await forecastEngine.checkAvailability(family_id, period, impressions, entitled);
      } catch (err) {
        return reject(forecastErrorResult(err, MetricTool.CHECK_AVAILABILITY, request_id));
      }
      // Minimized like FORECAST_REQUEST: status + coarse identifiers, no volumes.
      ledger.append(
        EventClass.FORECAST_REQUEST,
        { kind: "availability_check", family_id, period, status: result.status, alternatives: result.alternatives.length, synthetic: result.synthetic },
        { buyer_id, request_id }
      );
      recordOutcome(MetricTool.CHECK_AVAILABILITY, ToolOutcome.SUCCESS);
      return { content: [{ type: "text", text: JSON.stringify({ ...result, request_id }) }] };
    }
  );

  // Commitment primitive — plan-core-v04 §3 (Bloque B, v0.5). Registers that an
  // AUTHENTICATED buyer expresses firm intent over a product at its CURRENT firm price,
  // with a TTL. NOT a GAM order nor a real inventory hold (SOFT_LOCK_* deferred to Tier 2)
  // — it is the A′-compatible handoff artifact the classic rails pick up. Zero GAM.
  // Order mirrors the read tools: token auth → policy → rate limit → replay → family entitlement → firm-price fail-closed → emit.
  // Anti-abuse — create_intent is the only write surface, so it throttles per buyer via its
  // own limiter (intentRateLimiter, N=1/T=30s), passed to the guard below.
  guardedTool<{ family_id: string; period: string; price_ref: number; token?: string; client_request_id?: string }>(
    "create_intent",
    "Register a firm buying intent over a product family at its current firm price (soft commitment with TTL). Not a GAM order or inventory hold.",
    {
      family_id: FAMILY_ID_INPUT,
      period: PERIOD_INPUT,
      price_ref: z.number().describe("The firm list price the buyer commits to; must match the family's current firm price"),
      token: TOKEN_INPUT,
      client_request_id: CLIENT_REQUEST_ID_INPUT,
    },
    { title: "Create Buying Intent", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    { surface: AllowedSurface.INTENT, metricTool: MetricTool.CREATE_INTENT, rateLimiter: intentRateLimiter, disclosure: CreateIntentDisclosure, family: { unknownFamilyResult: invalidRequestResult, outcome: ToolOutcome.INVALID_REQUEST } },
    ({ family_id, period, price_ref }, { buyer_id, request_id }) => {
      // Fail-closed on a stale or non-matching firm price (plan §3): priceFor returns
      // undefined when the family is unknown OR its firm price has expired — never commit
      // over a stale offer. A mismatched price_ref is rejected identically, with the same
      // generic envelope, so neither the real price nor the family's existence leaks.
      const price = pricingStore.priceFor(family_id);
      if (!price || price.list_price !== price_ref) {
        recordOutcome(MetricTool.CREATE_INTENT, ToolOutcome.INVALID_REQUEST);
        return reject(invalidRequestResult(request_id));
      }

      const intent = intentStore.create({
        buyer_id,
        family_id,
        period,
        firm_price: price.list_price,
        currency: price.currency,
        price_valid_until: price.valid_until,
      });

      // INTENT_CREATED — class already ratified (event.ts:11). Payload is minimized: no
      // firm_price (exact pricing stays out of the ledger — KANON §Logs-y-Audit) and no
      // cross-buyer data. The ledger pseudonymizes buyer_id before hashing.
      ledger.append(
        EventClass.INTENT_CREATED,
        { intent_id: intent.intent_id, family_id, period, expires_at: intent.expires_at },
        { buyer_id, request_id }
      );
      recordOutcome(MetricTool.CREATE_INTENT, ToolOutcome.SUCCESS);

      // Close the handoff loop — deliver the committed intent to the publisher's classic sales
      // rails via the operator-configured sink. FIRE-AND-FORGET, off the request's critical path:
      // a slow/failing sink must NEVER delay the buyer's response nor fail the commit (the ledger
      // already holds the record of record above). The failure is surfaced (metric + stderr),
      // never swallowed. Payload goes to the publisher's OWN first-party system, so it MAY carry
      // firm_price / buyer_id — this is not the pseudonymized ledger.
      void handoffSink
        .emit({
          intent_id: intent.intent_id,
          buyer_id,
          family_id,
          period,
          firm_price: intent.firm_price,
          currency: intent.currency,
          created_at: intent.created_at,
          expires_at: intent.expires_at,
        })
        .then(() => {
          metricsRegistry?.increment("mcp_intent_handoff_total", { outcome: HandoffOutcome.DELIVERED });
        })
        .catch((err: unknown) => {
          metricsRegistry?.increment("mcp_intent_handoff_total", { outcome: HandoffOutcome.FAILED });
          process.stderr.write(
            `[handoff] intent ${intent.intent_id} delivery failed (${handoffSink.kind}): ` +
              `${err instanceof Error ? err.message : String(err)}\n`
          );
        });

      return {
        content: [{ type: "text", text: JSON.stringify({
          intent_id: intent.intent_id,
          status: intent.status,
          firm_price: intent.firm_price,
          expires_at: intent.expires_at,
          request_id,
        }) }],
      };
    }
  );

  // Revoke one of your OWN active intents (v0.6+ intent lifecycle). Within the already-ratified
  // INTENT surface (write/read-your-own) — revoking is affecting your own state, never another
  // buyer's. Order: token auth → policy → rate-limit → replay → buyer-scoped revoke → INTENT_REVOKED.
  // A revoke that matches nothing (unknown id, another buyer's intent, already terminal, or
  // lapsed) returns the same generic INVALID_REQUEST — the buyer cannot probe others' intents.
  // Anti-abuse (C-13): a revokeIntentRateLimiter IS passed so the rate-limit stage covers EVERY
  // authenticated surface — no tool bypasses it. It uses a deliberately shorter window than create
  // (2s vs 30s) so a buyer can still withdraw several of their own intents in succession; it is
  // defense-in-depth, explicitly NOT the ratified per-request quota (RATE_LIMIT_WINDOW_MS).
  guardedTool<{ intent_id: string; token?: string; client_request_id?: string }>(
    "revoke_intent",
    "Revoke one of your own active intents by id. Idempotent per client_request_id.",
    {
      intent_id: INTENT_ID_INPUT,
      token: TOKEN_INPUT,
      client_request_id: CLIENT_REQUEST_ID_INPUT,
    },
    { title: "Revoke Buying Intent", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    { surface: AllowedSurface.INTENT, metricTool: MetricTool.REVOKE_INTENT, rateLimiter: revokeIntentRateLimiter, disclosure: RevokeIntentDisclosure },
    ({ intent_id }, { buyer_id, request_id }) => {
      // Buyer-scoped: undefined when the intent is absent, another buyer's, terminal, or lapsed.
      const revoked = intentStore.revoke(intent_id, buyer_id);
      if (!revoked) {
        recordOutcome(MetricTool.REVOKE_INTENT, ToolOutcome.INVALID_REQUEST);
        return reject(invalidRequestResult(request_id));
      }

      // INTENT_REVOKED — ratified class (event.ts:13). Payload minimized; buyer pseudonymized.
      if (!terminalIntentIds(ledger).has(revoked.intent_id)) {
        ledger.append(
          EventClass.INTENT_REVOKED,
          { intent_id: revoked.intent_id },
          { buyer_id, request_id }
        );
      }
      recordOutcome(MetricTool.REVOKE_INTENT, ToolOutcome.SUCCESS);
      return {
        content: [{ type: "text", text: JSON.stringify({ intent_id: revoked.intent_id, status: revoked.status, request_id }) }],
      };
    }
  );

  return server;
}

// Ids of the intents that already have a terminal event in the hot ledger. An event the ledger
// could not save stays in memory while its intent stays stored, so a later pass must not add a
// second one.
function terminalIntentIds(ledger: AuditLedger): Set<string> {
  const ids = new Set<string>();
  for (const entry of ledger.allEntries()) {
    if (
      entry.event_class !== EventClass.INTENT_REVOKED &&
      entry.event_class !== EventClass.INTENT_EXPIRED
    ) {
      continue;
    }
    const id = entry.payload["intent_id"];
    if (typeof id === "string") ids.add(id);
  }
  return ids;
}

// Age out expired intents and emit INTENT_EXPIRED for each (v0.6+ intent lifecycle). Wired on
// a timer in main(); exported so the emission logic is unit-testable without a live server.
// The store evicts each lapsed intent, so re-running is a no-op once everything has expired.
function sweepExpiredIntents(intentStore: IntentStore, ledger: AuditLedger, now: Date = new Date()): void {
  const expired = intentStore.sweepExpired(now);
  if (expired.length === 0) return;
  const terminal = terminalIntentIds(ledger);
  for (const intent of expired) {
    if (terminal.has(intent.intent_id)) continue;
    ledger.append(
      EventClass.INTENT_EXPIRED,
      { intent_id: intent.intent_id, expires_at: intent.expires_at },
      { buyer_id: intent.buyer_id }
    );
  }
}

const FORCE_INTENT_RECONCILE_ENV = "MCP_FORCE_INTENT_RECONCILE";

// An active intent may only stand on a family its buyer is granted now. Run at boot, it revokes
// intents made before family entitlement was enforced, or left behind when catalog.json removes a
// grant. The handoff sink is not told, so the ids go to stderr for the operator to retract.
// Intents of a buyer missing from catalog.json are held unless forced: that is what a typo in a
// buyer key looks like, and a revocation cannot be undone. Ids are printed and audited before the
// store changes, and nothing is removed while the ledger cannot persist, so a revocation is never
// left without its record.
function revokeUnentitledIntents(
  intentStore: IntentStore,
  catalog: CatalogStore,
  ledger: AuditLedger,
  env: NodeJS.ProcessEnv = process.env,
  demoCatalog: boolean = demoFallbackFiles().includes("catalog.json")
): Intent[] {
  if (demoCatalog) {
    process.stderr.write("[intent] Demo catalog: skipping the boot revocation of intents on ungranted families.\n");
    return [];
  }
  const granted = (intent: Intent) => catalog.discover(intent.buyer_id).some((f) => f.family_id === intent.family_id);
  const ungranted = intentStore.activeAt().filter((intent) => !granted(intent));
  if (ungranted.length === 0) return [];
  const forced = ["1", "true", "yes"].includes((env[FORCE_INTENT_RECONCILE_ENV] ?? "").trim().toLowerCase());
  const held = forced ? [] : ungranted.filter((intent) => !catalog.hasBuyer(intent.buyer_id));
  const heldDangling = forced
    ? []
    : ungranted.filter(
        (intent) => !held.includes(intent) && catalog.hasDanglingGrant(intent.buyer_id, intent.family_id)
      );
  if (held.length > 0) {
    process.stderr.write(
      `[intent] WARNING: holding ${held.length} active intent(s) of buyers missing from catalog.json, which ` +
        `usually means a typo in a buyer key. Fix catalog.json and restart, or set ` +
        `${FORCE_INTENT_RECONCILE_ENV}=1 to revoke them: ${held.map((i) => i.intent_id).join(", ")}\n`
    );
  }
  if (heldDangling.length > 0) {
    process.stderr.write(
      `[intent] WARNING: holding ${heldDangling.length} active intent(s) on families granted in buyer_access but ` +
        `not defined in catalog.json, which usually means a catalog.json write error. Fix catalog.json and restart, ` +
        `or set ${FORCE_INTENT_RECONCILE_ENV}=1 to revoke them: ${heldDangling.map((i) => i.intent_id).join(", ")}\n`
    );
  }
  const revoked = ungranted
    .filter((intent) => !held.includes(intent) && !heldDangling.includes(intent))
    .map((intent): Intent => ({ ...intent, status: "revoked" }));
  if (revoked.length === 0) return revoked;
  process.stderr.write(
    `[intent] Revoking ${revoked.length} active intent(s) on families their buyer is not granted. ` +
      `Retract them from the handoff destination (also in the ledger as intent_revoked, reason ` +
      `family_not_entitled): ${revoked.map((i) => i.intent_id).join(", ")}\n`
  );
  const terminal = terminalIntentIds(ledger);
  for (const intent of revoked) {
    if (terminal.has(intent.intent_id)) continue;
    ledger.append(
      EventClass.INTENT_REVOKED,
      { intent_id: intent.intent_id, reason: "family_not_entitled" },
      { buyer_id: intent.buyer_id }
    );
  }
  if (!ledger.isPersistenceHealthy()) {
    process.stderr.write("[intent] ERROR: the ledger could not persist the revocations; the intents stay stored until a later boot.\n");
    return [];
  }
  intentStore.evict(revoked.map((i) => i.intent_id));
  return revoked;
}

// Anchor the ledger head externally — decision-package Bloque 2 §2.2 (60-min batch, RATIFIED).
// Skips when the ledger is empty or the head hasn't moved since the last anchor.
// The ANCHORING event is appended AFTER the anchor write, so the anchored hash always
// covers a stable prefix (same pattern as tests/audit.test.ts).
function anchorHead(ledger: AuditLedger, anchor: HeadHashAnchor): void {
  const headHash = ledger.headHash();
  if (headHash === "" || anchor.latest()?.head_hash === headHash) return;
  if (!ledger.isPersistenceHealthy()) {
    process.stderr.write("[audit] WARNING: ledger is not persisted; skipping anchor.\n");
    return;
  }
  const record = anchor.anchor(headHash, ledger.headSeq());
  if (anchor.latest()?.head_hash !== headHash) {
    process.stderr.write("[audit] WARNING: anchor was not persisted; next cycle will retry.\n");
    return;
  }
  ledger.append(EventClass.ANCHORING, { anchored_head_hash: record.head_hash, anchor_seq: record.seq });
}

function recordRestore(ledger: AuditLedger, anchor: HeadHashAnchor): void {
  const latest = anchor.latest();
  if (latest === undefined) return;
  ledger.append(EventClass.RESTORE, { restored_head_seq: ledger.headSeq(), anchor_seq: latest.seq });
}

// Boot-time restore verification — decision-package Bloque 2 §2.3. Fail-closed: a head-hash
// mismatch or replay failure means the on-disk ledger is suspect, so the node refuses to serve
// rather than append to an untrustworthy chain. A verified chain with prior state (any anchor
// exists) records RESTORE before the boot anchor, so that anchor covers it. A first run (empty
// ledger, no anchor) restored nothing and records nothing.
function verifyRestoredLedger(ledger: AuditLedger, anchor: HeadHashAnchor): void {
  const state = assertRestorable(ledger, anchor);
  if (state === "restored") recordRestore(ledger, anchor);
}

function anchorBoot(ledger: AuditLedger, anchor: HeadHashAnchor): void {
  const headHash = ledger.headHash();
  anchorHead(ledger, anchor);
  if (!ledger.isPersistenceHealthy() || anchor.latest()?.head_hash !== headHash) {
    throw new Error("[audit] FATAL: the boot anchor could not be saved — refusing to serve.");
  }
}

// One snapshot fill, recorded as FORECAST_CACHE_FILL with pair counts only: no volumes, and no
// error text (it can carry SOAP faults). Every cycle is recorded, a failed one included, so the
// ledger shows when buyers were answered from an aging snapshot.
async function refreshGamSnapshot(source: GamForecastSource, ledger: AuditLedger, cycle: "initial" | "refresh"): Promise<void> {
  const r = await source.refresh();
  ledger.append(EventClass.FORECAST_CACHE_FILL, { cycle, ok: r.ok, failed: r.failed, skipped: r.skipped });
  process.stderr.write(
    `[forecast] GAM ${cycle === "initial" ? "initial snapshot" : cycle}: ${r.ok} ok, ${r.failed} failed, ${r.skipped} skipped ` +
      `(snapshot ${source.snapshotSize()} family/period pairs)\n`
  );
  for (const e of r.errors) process.stderr.write(`[forecast]   ${e}\n`);
}

// Live GAM forecast: first snapshot at boot (awaited, so buyers see live data from the first call
// when GAM is reachable), then one refresh per forecast TTL. Refresh failures are logged and never
// crash the node — stale entries are withheld by the source itself (GAM_MAX_STALENESS_MS).
async function startGamRefresh(source: GamForecastSource, ledger: AuditLedger, anchor: HeadHashAnchor): Promise<void> {
  process.stderr.write(`[forecast] Live GAM forecast source active (config/gam.json) — synthetic: false.\n`);
  await refreshGamSnapshot(source, ledger, "initial");
  // On a first boot the boot anchor had an empty ledger to pin, so this fill would be the only,
  // unanchored entry and any restart before the hourly anchor would fail no_anchor_but_non_empty_ledger.
  anchorHead(ledger, anchor);
  setInterval(() => {
    refreshGamSnapshot(source, ledger, "refresh").catch((err: unknown) =>
      process.stderr.write(`[forecast] GAM refresh crashed: ${err instanceof Error ? err.message : String(err)}\n`)
    );
  }, GAM_REFRESH_INTERVAL_MS).unref();
}

// Single state owner (src/owner-lease.ts). Taken before any store is opened: a second node on the
// same volume, or an operator command running against a live node, would otherwise overwrite
// each other's writes (lost token issuance → head_hash_mismatch on the next boot; revocations
// and DSR restrictions ignored; Art. 17 erasures undone). Module-level so the fatal-boot path can
// release it too.
const ownerLease = new OwnerLease();

// Filled only after audit verification AND the boot anchor are on disk; null during startup.
let shutdownAudit: { ledger: AuditLedger; anchor: HeadHashAnchor } | null = null;

function releaseOwnerLease(): void {
  try {
    ownerLease.release();
  } catch (err) {
    process.stderr.write(`[lease] release failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

function loseOwnership(): never {
  process.stderr.write("[lease] FATAL: lost ownership of the state directory — refusing to keep writing. Exiting.\n");
  process.exit(1);
}

// Close-time local anchor: it records the current head in the local mirror only, so it does not
// confirm external submission (TSA/S3 is retried/reconciled on the next boot) and makes no promise
// of durability against a power cut.
function anchorHeadOnShutdown(): void {
  const audit = shutdownAudit;
  if (!audit) return;
  const { ledger, anchor } = audit;
  try {
    const headHash = ledger.headHash();
    if (headHash === "" || anchor.latest()?.head_hash === headHash) return;
    if (!ledger.isPersistenceHealthy()) {
      process.stderr.write("[audit] WARNING: ledger is not persisted; skipping the shutdown anchor.\n");
      return;
    }
    anchor.anchor(headHash, ledger.headSeq());
    if (anchor.latest()?.head_hash !== headHash) {
      process.stderr.write("[audit] WARNING: the shutdown anchor could not be saved; the next boot will retry.\n");
    }
  } catch (err) {
    process.stderr.write(
      `[audit] WARNING: the shutdown anchor failed: ${err instanceof Error ? err.message : String(err)}\n`
    );
  }
}

// Release the lease on a graceful stop so an operator command can run right after
// `docker compose stop`. Also makes SIGTERM effective when node is PID 1 in a container (no
// default handler there — `docker stop` otherwise waits its full timeout and SIGKILLs).
function installShutdownHandlers(): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      if (!ownerLease.holds()) loseOwnership();
      process.stderr.write(`[lease] ${signal} received — releasing state ownership and exiting.\n`);
      anchorHeadOnShutdown();
      releaseOwnerLease();
      process.exit(0);
    });
  }
}

async function main() {
  ownerLease.acquire("server");
  setStateGuard(() => {
    if (!ownerLease.holds()) loseOwnership();
  });
  installShutdownHandlers();
  ownerLease.startHeartbeat(() => loseOwnership());

  // Fail-closed: an invalid legal config (missing dsr_contact, bad retention) must
  // prevent startup — loadDeploymentConfigFromFile throws before anything serves.
  const deployment = loadDeploymentConfigFromFile();

  // Read and validate every operator config before writing anything to data or keys.
  // Fail-closed: an invalid entitlements config (unknown surface, empty buyer_id) must
  // prevent startup — loadEntitlementsFromFile throws before anything serves.
  const entitlementsConfig = loadEntitlementsFromFile();
  const baseCatalog = loadCatalogFromFile();
  // Fail-closed: loadPricingFromFile throws on missing/unparseable valid_until (D7).
  const pricingStore = loadPricingFromFile();
  // Atomic deploy boundary (C-02): if the operator declared a real deployment
  // (MCP_REQUIRE_OPERATOR_CONFIG), a fall back to the demo example is a fatal boot error — a real
  // node must never serve example config unknowingly. No-op when the flag is unset (dev/demo).
  assertOperatorConfigWhenRequired();
  // Forecast source, highest precedence first:
  //   1. config/gam.json   — live GAM ForecastService snapshot (synthetic: false).
  //   2. config/forecast.json — seeded buckets from a one-time GAM report export (synthetic: true).
  //   3. deterministic synthetic source (synthetic: true).
  const gamSource = loadGamForecastSourceFromFile();
  const forecastSource: ForecastSource = gamSource ?? loadForecastSourceFromFile();
  // With a live GAM source, families without formats/channel in catalog.json take them from their
  // forecast targeting, so discover_products describes what the buyer is forecasting.
  const catalog = gamSource ? baseCatalog.withMediaKitDefaults(gamSource.mediaKitHints()) : baseCatalog;
  const disclosurePolicy = loadDisclosurePolicyFromFile();
  const forecastEngine = new ForecastEngine(forecastSource, disclosurePolicy);
  if (forecastSource instanceof SeededForecastSource) {
    process.stderr.write(
      `[forecast] Seeded forecast source active (config/forecast.json, ${forecastSource.seedCount()} ` +
        `family/period pairs) — buckets reflect operator-provided avails; results stay labeled ` +
        `synthetic (pre-loaded, not a live GAM read).\n`
    );
  }
  // Handoff delivery sink (MCP_INTENT_HANDOFF) — closes the loop so a committed intent reaches
  // the publisher's classic sales rails. Default is NullHandoffSink (no delivery). A notification,
  // NOT a GAM order or inventory hold. Fail-closed on a misconfigured destination (resolve throws).
  const handoffSink = resolveHandoffSink();
  if (handoffSink.kind !== "null") {
    process.stderr.write(
      `[handoff] Intent handoff sink active (${handoffSink.kind}) — committed intents are delivered ` +
        `to the publisher's sales rails. A notification, not a GAM order/hold.\n`
    );
  }
  // Demo mode: no operator config was found, so the node booted on the bundled
  // pilot-publisher example. Surface this loudly — a real deployment must never run
  // on demo data unknowingly. Point MCP_CONFIG_DIR at real config/ files to exit it.
  const demoMode = isDemoMode();
  if (demoMode) {
    process.stderr.write(
      `[demo] No operator config found — running on the bundled pilot-publisher example ` +
        `(${demoFallbackFiles().join(", ")}). This is a DEMO, not a real deployment: the ` +
        `catalog, prices and forecasts are illustrative. Provide real config by setting ` +
        `MCP_CONFIG_DIR to a directory with your own deployment.json/catalog.json/` +
        `entitlements.json/pricing.json.\n`
    );
  }
  const rateLimiter = new RateLimiter();
  const forecastRateLimiter = new RateLimiter();
  const availabilityRateLimiter = new RateLimiter();
  const replayGuard = new ReplayGuard();
  // Shared create_intent rate limiter (N=1/T=30s) — one instance so the throttle holds
  // across connections, same reason as the discover/forecast limiters above.
  const intentRateLimiter = new RateLimiter();
  // Shared revoke_intent rate limiter (C-13) — one instance for the same cross-connection
  // reason; shorter window than create so withdrawing several of your own intents isn't trapped.
  const revokeIntentRateLimiter = new RateLimiter(REVOKE_INTENT_RATE_LIMIT_WINDOW_MS);
  // Shared metrics registry — the same instance backs both the tool handlers and the
  // /metrics HTTP route, so counters recorded in-handler are visible at scrape time.
  const metricsRegistry = new MetricsRegistry();

  // Audit chain: pseudonymized ledger + external head-hash anchoring (S3, wired S7).
  const { ledger, anchor, pseudonyms, state: auditState } = await openVerifiedAudit();
  process.stderr.write("[audit] Ledger integrity verified on startup.\n");

  // Strict reads of every durable overlay before any store may write or create a file.
  const denylist = new Denylist(DEV_DENYLIST_PATH);
  // Shared commitment store (v0.5 Bloque B) — one instance for the whole process so
  // intents survive across HTTP connections (buildServer runs per-connection). File-backed
  // (issue #50) so a committed intent stays revocable and TTL-auditable across a restart;
  // a corrupt overlay fails closed on load.
  const intentStore = new IntentStore(DEFAULT_INTENT_TTL_MS, DEV_INTENT_PATH);
  const retention = new RetentionService(deployment.retention, anchor, DEV_ARCHIVE_PATH);
  // Read-only check: a corrupt DSR overlay must refuse the boot before a key pair is written.
  // EntitlementStore loads it again below, where a legacy overlay may be migrated.
  loadDsrState(DEV_DSR_STATE_PATH);

  // Persistent identity (Fase A): same RS256 key across restarts — outstanding tokens
  // and cached well-known signatures survive a reboot (e12 §6 TTL semantics).
  const keyPair = await loadOrCreateKeyPair();
  process.stderr.write("[identity] RS256 key pair loaded (persistent, keys/ gitignored)\n");
  const issuer = new TokenIssuer(keyPair.privateKey);
  // Buyer→node identity axis (Bloque A): the validator guarding buyer surfaces accepts
  // ONLY buyer bearer tokens (aud=seller-mcp-node), never Domain-2 node↔adapter tokens.
  const validator = new TokenValidator(keyPair.publicKey, denylist, BUYER_ISS, BUYER_AUD);
  const wellKnown = new WellKnownService(keyPair.privateKey, keyPair.publicKey, deployment);
  // Fail-closed: the persistent DSR overlay is applied on top of entitlements, so
  // restrictions/erasures exercised via the DSR CLI are enforced from boot (and a corrupt
  // overlay also fails closed). The constructor may migrate a legacy dsr-state.json.
  const store = new EntitlementStore(entitlementsConfig, DEV_DSR_STATE_PATH);

  ensureGenesisAnchor(ledger, anchor);
  if (auditState === "restored") recordRestore(ledger, anchor);
  anchorBoot(ledger, anchor);
  shutdownAudit = { ledger, anchor };

  if (demoMode) {
    // Immediate "try me": mint a real, signed buyer token for the demo buyer (who has
    // catalog access in the example entitlements) and print it. The buyer surfaces still
    // require a valid token — there is no anonymous path, even in demo — but the node hands
    // you one so `discover_products` / `get_forecast` work on the first call. Demo only.
    const demoIssuer = new TokenIssuer(keyPair.privateKey, DEMO_TOKEN_TTL_SECONDS);
    const { token: demoToken } = await demoIssuer.issue(DEMO_BUYER_ID, BUYER_AUD);
    process.stderr.write(
      `[demo] Ready-to-use demo buyer token (sub=${DEMO_BUYER_ID}, valid 24h). Pass it as the ` +
        `\`token\` argument to discover_products / get_forecast:\n${demoToken}\n`
    );
  }

  // Externalize pending anchors to the write-once store (TSA/S3) — no-op for the local file sink.
  // Fire-and-forget on the cycle: a network hiccup must never block serving; failures re-queue.
  void anchor.reconcile();
  setInterval(() => {
    anchorHead(ledger, anchor);
    void anchor.reconcile();
  }, ANCHOR_INTERVAL_MS).unref();

  // After restore verification: each refresh cycle appends to the ledger.
  if (gamSource) await startGamRefresh(gamSource, ledger, anchor);

  // Enforce ledger retention automatically (A3 SIGNED: 90d hot → 12m archive → purge).
  // Without this scheduled cycle, rotate()/purge() never run and the "automatic" purge
  // would be dead code — the ledger would grow unbounded, breaking storage limitation
  // (GDPR Art. 5(1)(e)). Runs once at startup to catch up on downtime, then on a timer.
  // The same cycle also crypto-shreds pseudonym keys inactive beyond the retention
  // horizon (hot_days + archive_months): the keystore is the only place the clear
  // buyer_id survives, so it obeys the same storage-limitation principle as the ledger.
  runRetentionCycle(retention, ledger, Date.now(), pseudonyms);
  setInterval(() => runRetentionCycle(retention, ledger, Date.now(), pseudonyms), RETENTION_INTERVAL_MS).unref();

  // Age out expired intents on a timer, emitting INTENT_EXPIRED (v0.6+ intent lifecycle).
  // Without this the TTL would be advisory: a lapsed commitment would linger as "active" and
  // its expiry would never be audited. Runs once at startup to reconcile intents that lapsed
  // during downtime (issue #50) — the reloaded set must not leave a dangling INTENT_CREATED
  // with no terminal event — then on a timer.
  sweepExpiredIntents(intentStore, ledger);
  revokeUnentitledIntents(intentStore, catalog, ledger);
  setInterval(() => sweepExpiredIntents(intentStore, ledger), INTENT_SWEEP_INTERVAL_MS).unref();

  const deps: ServerDeps = { store, issuer, validator, wellKnown, catalog, pricingStore, rateLimiter, forecastEngine, forecastRateLimiter, availabilityRateLimiter, ledger, replayGuard, intentStore, intentRateLimiter, revokeIntentRateLimiter, metricsRegistry, handoffSink };
  // Built before either transport serves: over HTTP a server is built per session, so a tool
  // registration error would otherwise surface only at initialize while /health says ok.
  const server = buildServer(deps);

  // Fase A: --http serves StreamableHTTP on 127.0.0.1 (external bind = infra act, #8/#10).
  // Default remains stdio for MCP-host usage.
  if (process.argv.includes("--http")) {
    const opts = httpOptionsFromEnv();
    await startHttpServer(
      {
        makeServer: () => buildServer(deps),
        wellKnown,
        metricsRegistry,
        // Health aggregates the durability flag of every file-backed store (v0.6 E1,
        // extended to all stores per #51): /health is "degraded" if ANY store's last disk
        // write failed. Per-store detail is on stderr (ERROR), not in the public payload.
        getHealth: () =>
          buildHealthReport(
            [ledger, denylist, intentStore, pseudonyms, anchor, retention].every((s) =>
              s.isPersistenceHealthy()
            ),
            packageVersion()
          ),
      },
      opts
    );
    process.stderr.write(
      `GAM Seller MCP Node started on http://${opts.host}:${opts.port} (MCP at /mcp, well-known at canonical route; dev context, read-only MVP)\n`
    );
    return;
  }

  const transport = new StdioServerTransport();

  await server.connect(transport);
  process.stderr.write("GAM Seller MCP Node started (stdio; dev context, read-only MVP, G5 signed 04/07/26)\n");
}

export { buildServer, anchorHead, anchorBoot, sweepExpiredIntents, revokeUnentitledIntents, verifyRestoredLedger, refreshGamSnapshot, startGamRefresh, terminalIntentIds };
export type { ServerDeps };

// Only boot when executed directly — importing buildServer (tests, tooling) must not
// start a transport or touch dev data files.
const isDirectRun = isEntrypoint(import.meta.url, process.argv[1]);
if (isDirectRun) {
  main().catch((err: unknown) => {
    process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    releaseOwnerLease();
    process.exit(1);
  });
}
