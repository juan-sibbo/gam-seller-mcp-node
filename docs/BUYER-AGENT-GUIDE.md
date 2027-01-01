# Buyer Agent Integration Guide

This guide explains how to write a buyer agent that uses a GAM Seller MCP Node to discover
sell-side ad inventory and commit to it.

## The buyer session

A well-behaved buyer agent follows this sequence:

```
1. GET /.well-known/seller-mcp-capabilities   ← verify trust anchor before connecting
2. MCP initialize + notifications/initialized ← establish session
3. tools/call well_known_capabilities         ← confirm node identity and privacy posture
4. tools/call discover_products               ← list product families + firm prices
5. tools/call get_forecast (per family)       ← get coarse availability for planning
6. tools/call create_intent                   ← commit to a family at its firm price (optional)
7. tools/call revoke_intent                   ← withdraw a commitment you made (optional)
```

Steps 1–5 are read-only. Steps 6–7 are the only writes a buyer can make, and they only ever
affect that buyer's own commitments — never the ad server, never another buyer. Steps 1 and 3 are
both trust checks — step 1 uses HTTP before the MCP session exists, step 3 uses the MCP tool within
the session. A cautious agent does both.

## TypeScript example (MCP SDK)

```typescript
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const client = new Client({ name: "my-buyer-agent", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(
  new URL("http://seller-node.example.com/mcp")
);
await client.connect(transport);

// 1. Get the trust anchor (verify before trusting any other response)
const wk = await client.callTool({ name: "well_known_capabilities", arguments: {} });
const jwsPayload = JSON.parse(
  Buffer.from(wk.content[0].text.split(".")[1], "base64url").toString("utf-8")
);
console.log("node_id:", jwsPayload.node_id);
console.log("privacy_posture:", jwsPayload.privacy_posture);
// Verify: privacy_posture.end_user_personal_data must be "none"

// Your identity is derived from a buyer bearer token (aud=seller-mcp-node) issued to you
// by the node operator (scripts/issue-buyer-token.ts). There is NO buyer_id argument —
// the node reads your identity from the token's `sub`, so you cannot act as another buyer.
const token = process.env.SELLER_MCP_BUYER_TOKEN;  // provisioned out of band

// 2. Discover available product families
const disc = await client.callTool({
  name: "discover_products",
  arguments: { token, client_request_id: crypto.randomUUID() },  // idempotency key: required
});
const { families } = JSON.parse(disc.content[0].text);
// families: [{ family_id, label, pricing_options? }, ...]

// 3. Get forecast for each family
for (const family of families) {
  const fc = await client.callTool({
    name: "get_forecast",
    arguments: {
      token,
      family_id: family.family_id,
      period: "Q4-2026",
      client_request_id: crypto.randomUUID(),
    },
  });
  const { bucket } = JSON.parse(fc.content[0].text);
  console.log(`${family.label}: ${bucket}`);  // "low" | "mid" | "high"
}

// 4. Commit to a family at its firm price (optional — this is the only write you can make).
//    price_ref MUST equal the family's current list_price, or the node rejects it (fail-closed).
const chosen = families.find((f) => f.pricing_options);
if (chosen) {
  const created = await client.callTool({
    name: "create_intent",
    arguments: {
      token,
      family_id: chosen.family_id,
      period: "Q4-2026",
      price_ref: chosen.pricing_options.list_price,
      client_request_id: crypto.randomUUID(),  // idempotency
    },
  });
  const { intent_id, expires_at } = JSON.parse(created.content[0].text);
  console.log(`intent ${intent_id} valid until ${expires_at}`);

  // 5. Change your mind? Withdraw your own intent (optional).
  await client.callTool({
    name: "revoke_intent",
    arguments: { token, intent_id, client_request_id: crypto.randomUUID() },
  });
}

await transport.terminateSession();
await client.close();
```

## Python example (requests, no MCP SDK)

See [`sandbox/buyer-agent-probe.py`](../sandbox/buyer-agent-probe.py) for a complete
external probe that exercises the HTTP transport using only Python's `requests` library,
with no shared code with the server. It serves as both a reference implementation and a
CI interop check.

## Understanding the response shapes

### `well_known_capabilities`

Returns a **JWS compact serialization** (three dot-separated segments: header.payload.signature).
Decode the middle segment (base64url) to get the capability document:

```json
{
  "node_id": "gam-seller-mcp-...",
  "version": "0.2.0",
  "posture": "audience_blind",
  "capability_families": ["display-ros", "video-pre-roll", "branded-content"],
  "privacy_posture": {
    "end_user_personal_data": "none",
    "audience_segmentation": "not_offered_v1"
  },
  "issued_at": "2026-07-22T..."
}
```

### `discover_products`

```json
{
  "families": [
    {
      "family_id": "display-ros",
      "label": "Run of Site — Display",
      "consent_context": null,
      "legal_basis_provenance": null,
      "formats": ["300x250", "728x90", "300x600"],
      "channel": "display",
      "properties": ["example.com"],
      "pricing_options": {
        "list_price": 4.5,
        "currency": "EUR",
        "valid_until": "2026-12-31T23:59:59Z"
      }
    }
  ],
  "request_id": "..."
}
```

`pricing_options` appears only when the publisher has configured a firm list price for the family
and the price has not expired. Absent `pricing_options` means "no published price" — not "free."

`formats` (creative sizes), `channel` (`display` or `video`) and `properties` (sites) describe what
the family is, as in a media kit. Each appears only when the publisher has described it.

### `get_forecast`

```json
{
  "family_id": "display-ros",
  "period": "Q4-2026",
  "bucket": "mid",
  "synthetic": true,
  "request_id": "..."
}
```

`bucket` is one of `"low"`, `"mid"`, or `"high"`. `synthetic: false` means the bucket comes from
the publisher's live Google Ad Manager forecast (refreshed every 30 minutes); `synthetic: true`
means it is generated or pre-loaded data, not a live read. A publisher on live GAM answers only the
families and periods it has mapped: anything else returns `NOT_FOUND`. So does a period that is over
in the publisher's ad-server time zone, which the node does not tell you: near the end of a month or
quarter, ask for the next one. Retrying a closed period does not help. The dates in this guide are
illustrative; use periods that are open when you ask.

With `synthetic: true`, a period that is already over may still get an answer. Do not treat it as an
offer.

### `check_availability`

Ask whether the publisher can deliver a volume: `family_id`, `period` and `impressions`.

```json
{
  "family_id": "display-ros",
  "period": "2026-10",
  "requested_impressions": 2800000,
  "status": "partial",
  "deliverable_up_to": 2700000,
  "viewable_up_to": 1300000,
  "alternatives": [
    { "family_id": "display-ros", "period": "2026-11", "deliverable_up_to": 3100000, "viewable_up_to": 1500000 }
  ],
  "as_of": "2026-10-03T10:30:00.000Z",
  "valid_for_seconds": 1800,
  "synthetic": false,
  "request_id": "..."
}
```

`status` is `available` (your volume fits), `partial` (the publisher can offer up to
`deliverable_up_to`) or `unavailable`. `deliverable_up_to` is the publisher's forecast for this
product and period, rounded down to 2 significant figures by default (2,784,312 → 2,700,000) —
a forecast has no unit-level precision. It is an estimate under the product's forecast conditions,
not a reservation; to commit, use `create_intent`. `viewable_up_to` is the viewable share of that
volume when the publisher's ad server forecasts it (else `null`). When your volume does not fit,
`alternatives` lists up to 3 places where it does — other periods of the same family first, then
other families you have access to; it is empty when your request fits. `as_of` is when the
forecast was taken; `synthetic` works as in `get_forecast`.

**A period that has already started** is only partly covered: with `synthetic: false`, the figure runs
from about the time of the forecast to the end of the period, not from its first day. `as_of` is when
the node received the forecast, not the exact start of that coverage.

**Do not add figures together.** A quarter contains its months, families can share inventory, and each
alternative is a separate forecast. No figure reserves inventory.

### `create_intent`

```json
{
  "intent_id": "3f2b8c1d-4e5a-4b6c-9d7e-8f9012345678",
  "status": "active",
  "firm_price": 4.5,
  "expires_at": "2026-07-31T12:15:00Z",
  "request_id": "..."
}
```

Records a firm, time-boxed buying intent over a family at its current firm price. `expires_at` is
capped at the price's own `valid_until` — an intent never outlives the offer it pins. This is **not**
a GAM order or an inventory hold; it is the handoff artifact the classic sales rails pick up.
Fail-closed: if `price_ref` does not match the family's current firm price (or the price has expired),
the call returns `INVALID_REQUEST` — with the same generic envelope, so neither the real price nor the
family's existence leaks.

### `revoke_intent`

```json
{
  "intent_id": "3f2b8c1d-4e5a-4b6c-9d7e-8f9012345678",
  "status": "revoked",
  "request_id": "..."
}
```

Withdraws one of **your own** active intents. Revoking an unknown id, another buyer's intent, or an
already-terminal one returns the same generic `INVALID_REQUEST` — you cannot probe others' intents.

## Error responses

All errors return `isError: true` and a JSON body:

```json
{ "code": "AUTH_FAILED", "request_id": "..." }
```

Possible codes:

| Code | Meaning |
|------|---------|
| `AUTH_FAILED` | Missing/invalid/revoked token, or the token's buyer is not entitled |
| `RATE_LIMITED` | Exceeded N=1/T=30s per buyer (identity from token.sub) |
| `INVALID_REQUEST` | Missing or duplicate `client_request_id`; or a stale/mismatched `price_ref` on `create_intent`; or a `revoke_intent` that matches none of your own active intents |
| `NOT_FOUND` | `get_forecast` / `check_availability` for a family or period the node does not forecast |
| `UNAVAILABLE` | `get_forecast` / `check_availability` on a live-GAM node whose forecast is not loaded yet or is out of date; retry later |

Error responses are deliberately opaque: `AUTH_FAILED` covers all denial reasons to prevent
probing for entitlement structure.

## Replay protection

Every authenticated call must carry a `client_request_id` (the node rejects calls without one
unless its operator has explicitly opted out):

```typescript
await client.callTool({
  name: "discover_products",
  arguments: {
    token,
    client_request_id: crypto.randomUUID(),  // unique per call
  },
});
```

Omitting `client_request_id` returns `INVALID_REQUEST`. Use a fresh value for each logical call.
The node spends the value when the call changes state or succeeds, and a repeat of a spent value
returns `INVALID_REQUEST`. A call refused before any state change gives the value back, so you can
retry it with the same value: an invalid argument such as a stale `price_ref`, a family outside
your grant, a temporary `UNAVAILABLE`, or `RATE_LIMITED`. A call that fails after it changed state
keeps the value spent, so a retry with it cannot repeat the change.

A retry still counts against the tool's rate limit. `create_intent` allows one call per buyer every
30 seconds, so a retry after a stale `price_ref` answers `RATE_LIMITED` until the window ends.

If you lose a response, retrying with the same `client_request_id` after the window can return
`INVALID_REQUEST`. That answer is ambiguous: it may mean your value was already spent, or that the
request itself is invalid, such as a stale `price_ref`. `INVALID_REQUEST` does not prove that an
intent exists or that the publisher received it, and no tool lets you query an intent. For
`create_intent`, do not retry with a new `client_request_id` without checking: you could register
a second intent. Confirm with the publisher's sales team instead.

## HTTP sessions and limits

Over the HTTP transport, send one JSON-RPC message per `POST /mcp`; a JSON array is refused. The
node returns generic HTTP errors that do not say which limit was hit:

- `400` — invalid JSON, an empty body, a JSON-RPC array, or a request other than `initialize`
  without an `mcp-session-id` header. Initialize first and send the session id on later requests.
- `403` — the `Origin` header is not allowed. Use an origin the publisher configured, or omit it.
- `404` — the session id is unknown or expired (JSON-RPC `-32001`). Create a new `Client` and a
  new `StreamableHTTPClientTransport`, then initialize again; the SDK transport keeps the old
  session id and sends it on later requests.
- `413` — the request body is too large. Send a smaller request.
- `429` — the HTTP request quota is spent. Wait a minute before retrying; buyers behind the same
  NAT share the quota.
- `503` — the session limit is reached. Close your own idle sessions or wait for them to expire.

Sessions expire after inactivity on POST requests; an open SSE GET does not keep a session alive.
Call `await transport.terminateSession()` when you are done: it sends HTTP DELETE and releases the
session. Without that DELETE, the session keeps its slot until it expires after 600 s without POST
activity.

Tool arguments can contain at most 16 elements (nested object members and array items included);
the SDK refuses a larger call before any check.
