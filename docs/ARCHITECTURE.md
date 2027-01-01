# Architecture

## Overview

Every buyer request flows through the same pipeline before any domain logic runs:

```
input schema → idempotency key → authenticate → policy → rate limit → replay guard → family entitlement → domain logic → response schema → response
                                        │                                                                                              │
                                        └────────────────────────────────────────► audit ◄─────────────────────────────────────────────┘
```

Two lower-traffic paths run beside it and never inside a buyer request:

- **Background cycles** started at boot in `main()`: head-hash anchoring (plus, when the operator
  opts in, externalizing anchors to a TSA or S3), ledger retention and pseudonym-key shredding,
  the intent TTL sweep, and, when `config/gam.json` is present, the live GAM forecast snapshot
  refresh.
- **Operator tooling**: token issuance/revocation scripts and the GDPR data-subject-rights CLI
  (shipped as the `gam-seller-dsr` bin).

```mermaid
flowchart TB
    BA[Buyer agent]

    subgraph Transport
        HTTP["http.ts — GET well-known · /mcp (StreamableHTTP) · /health · /metrics (loopback, opt-in)"]
        STDIO["server.ts main() — stdio transport"]
    end

    subgraph Core["server.ts buildServer() — 6 MCP tools"]
        T1[well_known_capabilities]
        T2[discover_products]
        T3[get_forecast]
        T4[check_availability]
        T5[create_intent]
        T6[revoke_intent]
    end

    subgraph Identity["identity/"]
        KS[keystore.ts]
        ISS[issuer.ts]
        VAL[validator.ts]
        DL[denylist.ts]
    end

    subgraph Policy["policy/"]
        PE[engine.ts — Default-Deny]
        ENT["entitlements.ts — entitlements.json"]
        PT[types.ts — allow/denylist surfaces]
        DC[disclosure.ts — per-tool response schemas]
    end

    subgraph Domain
        CAT["catalog/ — catalog.json + projection.ts (no-leak)"]
        PR["pricing/store.ts — pricing.json, fail-closed on expiry"]
        FC["forecast/ — synthetic, seeded (forecast.json) or live GAM snapshot (gam.json)"]
        INT["intent/ — store.ts (TTL) + handoff.ts (null | file drop)"]
        WK[discovery/well-known.ts]
        RL[rate-limiter/limiter.ts]
        ERR[errors/envelope.ts]
    end

    subgraph Audit["audit/"]
        LED[ledger.ts — hash chain]
        PSN[pseudonym.ts — HMAC per buyer]
        ANC["anchor.ts + anchor-sink.ts — file (default) | tsa | s3 | custom"]
        RET[retention.ts]
    end

    subgraph Legal
        DSR[dsr/toolkit.ts + cli.ts]
        DEP[config/deployment.ts]
    end

    BA -->|MCP over HTTP or stdio| HTTP & STDIO
    HTTP --> Core
    STDIO --> Core
    HTTP -->|GET well-known, public, no auth| WK

    T1 --> WK
    T2 & T3 & T4 & T5 & T6 --> VAL --> PE --> RL
    RL --> CAT & PR & FC & INT
    T2 & T3 & T4 & T5 & T6 -->|deny| ERR
    VAL --> DL
    PE --> ENT & PT

    Core -->|auth / scope / forecast / intent events| LED
    LED --> PSN
    LED -->|head hash| ANC
    RET --> LED & ANC

    KS -->|private key| ISS & WK
    KS -->|public key| VAL

    DSR --> ENT & LED & PSN & RET
    DEP --> WK & RET
```

## Request flow (authenticated tools)

`discover_products`, `get_forecast`, `check_availability`, `create_intent` and `revoke_intent` are
all registered through one wrapper (`guardedTool` in `server.ts`), so no authenticated surface can
skip a gate. `well_known_capabilities` is the one public tool and is registered directly.

1. **Input schema** — the MCP SDK refuses a call before any gate runs when its input is outside the
   schema: `token` up to 8 KB, `client_request_id` 1-128 of `A-Z a-z 0-9 . _ : -`, `family_id`
   1-64 of `A-Z a-z 0-9 . _ -` (the catalog loader holds `catalog.json` to the same rule),
   `period` `YYYY-MM`, `Qn-YYYY` or `YYYY-Qn`, `intent_id` a UUID. `arguments` may contain at most
   16 elements (object members and array items, nested included); the SDK enforces that limit
   before any check, separately from the HTTP body cap of 262144 bytes. Nothing of a refused
   request reaches the ledger.
2. **Idempotency key present** — since v0.9.0 a request without a `client_request_id` is rejected.
   `MCP_REQUIRE_IDEMPOTENCY_KEY=0` is an explicit operator opt-out for legacy clients.
3. **Authenticate** — a buyer token is **required** on every authenticated surface; there is no
   anonymous path (`require_auth: false` is not supported and refuses to boot). The token is
   validated (RS256 signature → claims with `aud=seller-mcp-node` → revocation denylist) and the
   buyer identity is the token's `sub`. There is no `buyer_id` input, so a buyer can only ever act
   as itself. An invalid or revoked token returns the same generic `AUTH_FAILED` as a policy deny.
4. **Policy decision** — Default-Deny, in a fixed order: surface denylisted → entitlement exists
   for this buyer (loaded from `entitlements.json`) → covers this surface → scope → phase. Any
   failure denies.
5. **Rate limit** — checked (and only consumed) after the first gates pass; every authenticated
   tool has its own limiter.
6. **Replay guard (SEC-GATE-3)** — a `client_request_id` the same buyer already used within the
   window is rejected. Slots are keyed by (buyer, id), so a caller that fails authentication never
   consumes one and two buyers may use the same id. It runs after the rate limit, so a replayed
   call costs quota, while a throttled call does not spend its id.
7. **Family entitlement** — for tools that take `family_id` (`get_forecast`,
   `check_availability`, `create_intent`), the family must be in the buyer's `catalog.json` grant.
   A family outside the grant gets the tool's unknown-family answer, so a buyer cannot tell it
   from a family that does not exist; the refusal is audited as a scope decision, and only a
   catalog family is recorded with its id. A refused family gives its `client_request_id` back.
8. **Domain logic**
   - `discover_products`: the buyer's entitled families, projected field by field (unknown keys
     are dropped), each with its firm list price when one is configured and not expired.
   - `get_forecast`: a Low/Mid/High bucket from the live GAM snapshot (`gam.json`,
     `synthetic: false`), from operator-seeded numbers (`forecast.json`) or from the synthetic
     source — both labelled `synthetic: true`. The GAM snapshot is refreshed at boot and every
     30 minutes, outside the buyer request path.
   - `check_availability`: available, partial (up to `deliverable_up_to`) or unavailable from the
     same forecast source, with its viewable share when forecast and, when the volume does not
     fit, up to 3 alternatives where it does; alternatives name only families the buyer is
     granted.
   - `create_intent`: rejected unless `price_ref` equals the family's current firm price; records
     a buyer-scoped intent whose expiry is capped by the price's `valid_until`. Optionally
     delivered to the publisher's sales rails as a local JSONL drop (`MCP_INTENT_HANDOFF=file`),
     off the request path. Never a GAM order or an inventory hold.
   - `revoke_intent`: a buyer can withdraw only its own active intents. A create or revoke refused
     before any state change gives its `client_request_id` back; a handler that wrote state keeps
     the value spent.
9. **Response schema** — before any response leaves, it is validated against the tool's strict
   schema (`src/policy/disclosure.ts`; errors against the safe error envelope). An undeclared
   field anywhere in the payload withholds the whole response and returns `INTERNAL_ERROR`. The
   policy decision (step 4) decides who may call a tool; this decides what it may return.
10. **Audit** — verified authentication outcomes, scope decisions, forecast requests and intent
    lifecycle decisions (created, revoked, expired) of authenticated buyers are appended to the
    ledger, with the buyer identifier pseudonymized first. Unverified authentication, replay,
    rate-limit, price-mismatch and HTTP admission refusals are counted only in metrics.

## Public discovery path

`GET /.well-known/seller-mcp-capabilities` (and the `well_known_capabilities` tool) is
intentionally unauthenticated: it is the trust anchor a buyer agent reads *before* it can
authenticate to anything else, so gating it behind auth would be a bootstrapping deadlock. Its
content is coarse by construction (capability list + privacy posture) and the response is a
signed, cacheable document — cheap to verify, cheap to serve repeatedly.

## Audit chain

Every audit entry is pseudonymized before it is hashed into the chain, so the chain never carries
a raw buyer identifier (attribution fields sit outside the hash input by design — see
[ADR-4](adr/ADR-4.md)). Startup opens and verifies the audit volume read-only before writing any
data or key file: the ledger, the anchor and the files the ledger proves must exist (denylist,
intent store, pseudonym keys, archive). A suspect chain or anchor, or a missing dependent file,
stops the boot with a reason code; the message and recovery steps are in
[PUBLISHER-DEPLOYMENT.md](PUBLISHER-DEPLOYMENT.md#when-the-node-refuses-to-start). The node and the
operator commands (`issue-token`, `revoke-token`, `dsr`) use the same destination selected by
`MCP_ANCHOR_SINK`.

A volume confirmed new is initialized with an `anchoring` event carrying `initialization: true`
followed by the anchor; the first open writes no `restore` event. A start interrupted between the
two completes on the next boot. A verified restart with an existing anchor records a `restore` event
before the boot anchor. The node does not listen until the boot anchor is saved and read back
locally. On `SIGTERM` or `SIGINT` it anchors the head locally if it still owns the state, releases
the lease and exits 0; if it has lost the lease it exits 1 without writing an anchor. After
`SIGKILL` there is no closing anchor: entries after the last anchor are checked by replaying the
chain, and the lease takes up to 20 s to become free. Each completed GAM snapshot refresh records
`forecast_cache_fill` with pair counts and the refresh phase. The taxonomy in
`src/audit/event.ts` defines 16 classes. Eleven are emitted. The five reserved classes
(`soft_lock_*` and `operator_gate_*`) appear in `RESERVED_EVENT_CLASSES` with their rationale.
`tests/audit-taxonomy.test.ts` checks that every class is emitted or reserved.
The head hash is anchored on a periodic cycle to an append-only
sink: a local file by default, or — when the operator opts in via `MCP_ANCHOR_SINK` — an RFC 3161
timestamp authority, an S3 Object Lock bucket, or a custom sink module. Only the head hash / anchor
record leaves the process, and only at boot and from that background cycle. A record enters memory only after
the sink confirms it; a custom sink must return saved records from `readAll()` and may implement
`integrityIssue()` and `persistedHead()`. Saving the local mirror does not confirm submission to a
TSA or S3; pending records are retried at boot and on every cycle. The lease is a clock-based file,
not a distributed lock: run one node per volume, on a filesystem that guarantees exclusive file
creation. A process suspended for more than 20 s loses the lease and exits.

Retention rotates old entries into an archived, still-anchored segment and eventually purges their
content while preserving the head hash, so old traffic can be proven to have existed without
keeping the raw payload forever. The same cycle crypto-shreds the pseudonym keys of buyers inactive
beyond the retention horizon.


### What the ledger proves, and what it does not

The ledger is evidence of integrity against **faults and casual edits**. It is not evidence
against **the node's operator**, who controls the data directory, the local anchor file and the
signing keys. Use it as the publisher's internal record. Do not present it to a buyer, an auditor
or a counterparty in a dispute as proof that the operator did not alter it.

Detected on startup:

- A corrupted file, or an entry edited without recomputing the chain.
- A rewrite of the history below the anchor, when the anchor file was left alone.
- A ledger deleted while its anchor remains.

Not detected, with write access to the data directory (an external audit reproduced each case):

- History rewritten together with the local anchor.
- Entries after the last anchor altered or deleted.
- `buyer_id` and `request_id` changed: they sit outside the hash by design ([ADR-4](adr/ADR-4.md)).
- The ledger and its anchor deleted together.

The external anchor sinks (`MCP_ANCHOR_SINK=tsa|s3`) keep a record outside the operator's
reach, but the node does not read it back on startup, so comparing against it is an offline,
manual check. Reading it back at boot is tracked in [#85](https://github.com/juan-sibbo/gam-seller-mcp-node/issues/85).

Not every refusal is recorded either: authentication with a verified identity (allow, or deny for a
revoked token whose signature verified), scope decisions and intent lifecycle decisions (created,
revoked, expired) for authenticated buyers are recorded. Unverified authentication attempts,
replay, rate-limit, price-mismatch and HTTP-transport refusals are counted only in metrics.

## Configuration

Publisher-specific behaviour lives in JSON, resolved as `MCP_CONFIG_DIR/<file>` → `config/<file>`
→ the bundled `pilot-publisher` example (demo mode, announced on stderr, refused when
`MCP_REQUIRE_OPERATOR_CONFIG` is set): `deployment.json`, `catalog.json`, `entitlements.json`,
`pricing.json`, and the optional `forecast.json`. An invalid file always fails closed.

## What doesn't exist yet

- **A live Google Ad Manager connection.** Catalog and pricing come from operator config; the
  forecast is synthetic or operator-seeded. The identity layer already issues tokens scoped for a
  future GAM adapter (`aud: gam-adapter`), but nothing consumes them yet.
- **Any ad-server write.** The only write is a buyer's own soft commitment (`create_intent` /
  `revoke_intent`), which is never a GAM order or an inventory hold. Order creation, media buys and
  inventory reservation are on the permanent surface denylist.
