# Architecture

## Overview

Every buyer request flows through the same pipeline before any domain logic runs:

```
transport → authenticate → policy decision → rate limit → replay guard → domain logic → response
                                 │                                             │
                                 └──────────────────► audit ◄──────────────────┘
```

Two lower-traffic paths run beside it and never inside a buyer request:

- **Background cycles** started at boot in `main()`: head-hash anchoring (plus, when the operator
  opts in, externalizing anchors to a TSA or S3), ledger retention and pseudonym-key shredding,
  and the intent TTL sweep.
- **Operator tooling**: token issuance/revocation scripts and the GDPR data-subject-rights CLI
  (shipped as the `gam-seller-dsr` bin).

```mermaid
flowchart TB
    BA[Buyer agent]

    subgraph Transport
        HTTP["http.ts — GET well-known · /mcp (StreamableHTTP) · /health · /metrics (loopback, opt-in)"]
        STDIO["server.ts main() — stdio transport"]
    end

    subgraph Core["server.ts buildServer() — 5 MCP tools"]
        T1[well_known_capabilities]
        T2[discover_products]
        T3[get_forecast]
        T4[create_intent]
        T5[revoke_intent]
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
    T2 & T3 & T4 & T5 --> VAL --> PE --> RL
    RL --> CAT & PR & FC & INT
    T2 & T3 & T4 & T5 -->|deny| ERR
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

`discover_products`, `get_forecast`, `create_intent` and `revoke_intent` are all registered through
one wrapper (`guardedTool` in `server.ts`), so no authenticated surface can skip a gate:

1. **Input schema** — the MCP SDK refuses a string input outside its format before any gate runs:
   `token` up to 8 KB, `client_request_id` 1-128 of `A-Z a-z 0-9 . _ : -`, `family_id` 1-64 of
   `A-Z a-z 0-9 . _ -` (the catalog loader holds `catalog.json` to the same rule), `period`
   `YYYY-MM` or `Qn-YYYY`, `intent_id` a UUID. Nothing of a refused request reaches the ledger.
2. **Idempotency key present** — since v0.9.0 a request without a `client_request_id` is rejected.
   `MCP_REQUIRE_IDEMPOTENCY_KEY=0` is an explicit operator opt-out for legacy clients.
3. **Authenticate** — a buyer token is **required** on every authenticated surface; there is no
   anonymous path (`require_auth: false` is not supported and refuses to boot). The token is
   validated (RS256 signature → claims with `aud=seller-mcp-node` → revocation denylist) and the
   buyer identity is the token's `sub`. There is no `buyer_id` input, so a buyer can only ever act
   as itself. An invalid or revoked token returns the same generic `AUTH_FAILED` as a policy deny.
4. **Replay guard (SEC-GATE-3)** — a `client_request_id` the same buyer already used within the
   window is rejected. Slots are keyed by (buyer, id), so a caller that fails authentication never
   consumes one and two buyers may use the same id.
5. **Policy decision** — Default-Deny, in a fixed order: surface denylisted → entitlement exists
   for this buyer (loaded from `entitlements.json`) → covers this surface → scope → phase. Any
   failure denies.
6. **Rate limit** — checked (and only consumed) after the first gates pass; every authenticated
   tool has its own limiter.
7. **Domain logic**
   - `discover_products`: the buyer's entitled families, projected field by field (unknown keys
     are dropped), each with its firm list price when one is configured and not expired.
   - `get_forecast`: a Low/Mid/High bucket from the live GAM snapshot (`gam.json`,
     `synthetic: false`), from operator-seeded numbers (`forecast.json`) or from the synthetic
     source — both labelled `synthetic: true`. The GAM snapshot is refreshed at boot and every
     30 minutes, outside the buyer request path.
   - `create_intent`: rejected unless `price_ref` equals the family's current firm price; records
     a buyer-scoped intent whose expiry is capped by the price's `valid_until`. Optionally
     delivered to the publisher's sales rails as a local JSONL drop (`MCP_INTENT_HANDOFF=file`),
     off the request path. Never a GAM order or an inventory hold.
   - `revoke_intent`: a buyer can withdraw only its own active intents.
   - **Disclosure gate** — before any response leaves, it is validated against the tool's strict
     schema (`src/policy/disclosure.ts`; errors against the safe error envelope). An undeclared
     field anywhere in the payload withholds the whole response and returns `INTERNAL_ERROR`.
     The surface denylist (step 5) decides who may call a tool; this decides what it may return.
8. **Audit** — every meaningful step (auth outcome, scope decision, forecast request, intent
   created/revoked/expired) is appended to the ledger, with the buyer identifier pseudonymized
   first.

## Public discovery path

`GET /.well-known/seller-mcp-capabilities` (and the `well_known_capabilities` tool) is
intentionally unauthenticated: it is the trust anchor a buyer agent reads *before* it can
authenticate to anything else, so gating it behind auth would be a bootstrapping deadlock. Its
content is coarse by construction (capability list + privacy posture) and the response is a
signed, cacheable document — cheap to verify, cheap to serve repeatedly.

## Audit chain

Every audit entry is pseudonymized before it is hashed into the chain, so the chain never carries
a raw buyer identifier (attribution fields sit outside the hash input by design — see
[ADR-4](adr/ADR-4.md)). Chain integrity is verified on startup, and a corrupt ledger, or one
edited without recomputing the chain, stops the node (fail-closed). The head hash is anchored on a periodic cycle to an append-only
sink: a local file by default, or — when the operator opts in via `MCP_ANCHOR_SINK` — an RFC 3161
timestamp authority, an S3 Object Lock bucket, or a custom sink module. Only the head hash / anchor
record leaves the process, and only from that background cycle.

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

Not every refusal is recorded either: authentication, scope and intent outcomes are, but
replay, rate-limit and price-mismatch refusals are counted only in metrics.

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
