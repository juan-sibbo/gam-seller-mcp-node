# Publisher Deployment Guide

This guide walks through deploying your own GAM Seller MCP Node — from zero to a running,
correctly configured node that buyer agents can connect to.

## Prerequisites

- Node.js 22+ (or Docker)
- A Google Ad Manager network (for future live integration — not required for current MVP)
- The four config files described below

## Step 1 — Clone and build

```bash
git clone https://github.com/juan-sibbo/gam-seller-mcp-node.git
cd gam-seller-mcp-node
npm install
npm run build
```

## Step 2 — Configure

Copy the worked example and edit the four JSON files for your publisher:

```bash
cp -r config/examples/pilot-publisher config/
```

### `config/deployment.json` — legal and operational metadata

```json
{
  "node_id_prefix": "your-network-name",
  "dsr_contact": "privacy@yourpublisher.com",
  "controller_model": "publisher-controller-node-processor",
  "controller_name": "Your Publisher Ltd.",
  "retention": { "hot_days": 90, "archive_months": 12 }
}
```

`node_id_prefix` (optional) sets the node's advertised identity: the signed well-known document
reports `node_id` as `<node_id_prefix>-seller-mcp-node`, so each publisher's node is
distinguishable. Omit it to use the shared default id. It must be a DNS-safe slug (lowercase
letters, digits and hyphens; no leading/trailing hyphen).

The node refuses to start unless the legal config is valid: `dsr_contact` must be a concrete
contact (no placeholders), `controller_model` must be `operator-controller` or
`publisher-controller-node-processor`, `controller_name` must be set, and `retention.hot_days` /
`retention.archive_months` must be positive integers. This is intentional — a node without a
valid DSR contact cannot lawfully respond to GDPR requests.

### `config/catalog.json` — product families and buyer access

```json
{
  "families": [
    { "family_id": "display-ros", "label": "Run of Site — Display", "consent_context": null, "legal_basis_provenance": null },
    { "family_id": "video-pre-roll", "label": "Pre-Roll Video", "consent_context": null, "legal_basis_provenance": null }
  ],
  "buyer_access": {
    "wemass-buyer-001": ["display-ros", "video-pre-roll"],
    "agency-buyer-002": ["display-ros"]
  }
}
```

`buyer_access` maps buyer IDs to the family IDs they can see. Buyers not listed get an empty
result (Default-Deny), not an error.

### `config/entitlements.json` — MCP surface grants

```json
{
  "entitlements": [
    { "buyer_id": "wemass-buyer-001", "surface": "PRODUCT_DISCOVERY", "scope": "read" },
    { "buyer_id": "wemass-buyer-001", "surface": "FORECAST",           "scope": "read" },
    { "buyer_id": "agency-buyer-002", "surface": "PRODUCT_DISCOVERY",  "scope": "read" }
  ]
}
```

A buyer must have a `PRODUCT_DISCOVERY` entitlement to call `discover_products`, and a `FORECAST`
entitlement to call `get_forecast`. Missing either returns `AUTH_FAILED`.

### `config/pricing.json` — firm list prices (optional)

```json
{
  "prices": [
    { "family_id": "display-ros",  "currency": "EUR", "list_price": 4.50, "valid_until": "2026-12-31T23:59:59Z" },
    { "family_id": "video-pre-roll","currency": "EUR", "list_price": 18.0, "valid_until": "2026-12-31T23:59:59Z" }
  ]
}
```

Prices are optional. If a family has no price entry, `pricing_options` is omitted from the
`discover_products` response for that family. Expired prices fail closed (omitted), never stale.

### `config/forecast.json` — seed availability from real numbers (optional)

By default `get_forecast` returns a deterministic **synthetic** bucket. For a pilot on real
inventory you can seed the buckets from the publisher's own availability — a **one-time GAM
report export**, not a live API call — so the Low/Mid/High answers reflect real seasonality.

```json
{
  "thresholds": { "mid": 2000000, "high": 20000000 },
  "buckets": [
    { "family_id": "display-ros",   "period": "Q4-2026", "avail_impressions": 24500000 },
    { "family_id": "video-pre-roll","period": "Q4-2026", "avail_impressions": 1200000 },
    { "family_id": "branded-content","period": "Q4-2026", "bucket": "low" }
  ]
}
```

Each entry sets **exactly one** of `avail_impressions` (mapped through `thresholds`:
`>= high → high`, `>= mid → mid`, else `low`) or a literal `bucket`. An unseeded family/period
falls through to the synthetic source, so a partial seed still answers every request. A copy-ready
template lives at [`config/examples/pilot-publisher/forecast.sample.json`](../config/examples/pilot-publisher/forecast.sample.json).

> **Still labeled synthetic.** Seeding makes the numbers realistic, but the node keeps
> `synthetic: true` on every forecast result — pre-loaded data is not a live avail. Only the live
> GAM source (see [The last mile](#the-last-mile--live-gam)) reports `synthetic: false`. This keeps
> the node honest: it never claims a live GAM connection it does not have.

Omit the file entirely to keep the v1 synthetic behavior. A present-but-malformed `forecast.json`
fails closed (the node refuses to start) — the same contract as the other config files.

### `config/adcp.json` — AdCP discovery (optional)

AdCP buyer agents and sales platforms such as `prebid/salesagent` 3.x check
`https://<publisher-domain>/.well-known/adagents.json` to confirm that a publisher authorized a
sales agent. `adcp.json` is operator config, not that file. From it the node builds and serves the
authoritative [AdCP 3.2.12 adagents.json](https://adcontextprotocol.org/schemas/3.2.12/adagents.json)
at its own `/.well-known/adagents.json`. The publisher hosts only a small pointer to it. To
authorize this node, do these steps:

1. Copy [`config/examples/pilot-publisher/adcp.sample.json`](../config/examples/pilot-publisher/adcp.sample.json)
   to `adcp.json` in your `MCP_CONFIG_DIR`. Replace every `[[...]]` placeholder.
   - `agent_url` must be exactly the URL the node answers MCP at: `https://<node-host>/mcp`.
     The node refuses a trailing slash, another path, credentials, a query, or a fragment.
   - `publisher_domain` is the bare lowercase hostname that hosts the pointer (for example
     `pubnews.com`; no scheme, port, or path). The node stamps it on every property, so another
     domain that points at the node's file cannot reuse the properties.
   - `properties` lists the sites and apps the node sells. Each property needs a unique
     `property_id` that uses only lowercase letters, digits, and underscores. A `domain`
     identifier must be a bare lowercase hostname.
2. Start the node with `--http`. The node serves the authoritative document at
   `https://<node-host>/.well-known/adagents.json`. The document authorizes `agent_url` for
   every `property_id`. Its `last_updated` value is the modification time of `adcp.json`. The
   node reads `adcp.json` only at boot, so restart it to apply an edit.
3. Print the pointer file and host it at `https://<publisher-domain>/.well-known/adagents.json`:

   ```bash
   gam-seller-adagents pointer > adagents.json
   # Docker: docker compose run --rm seller-mcp-node gam-seller-adagents pointer
   ```

   The pointer contains only `authoritative_location`, which points to the node's route. You
   can run the command next to a live node because it does not write state.

The authoritative URL must answer `200` directly, with no redirect. Validators refuse
redirects, so an http-to-https rewrite or a trailing-slash rewrite in front of the node breaks
authorization.

If the node host is the publisher domain (`agent_url` host equals `publisher_domain`), no
pointer is needed. A pointer there would point at itself, and the official SDK rejects it as a
circular `authoritative_location`. `gam-seller-adagents pointer` exits with code 3 and says so.
Serve the node's document at the publisher's root directly instead.

If the publisher already hosts an `adagents.json` that authorizes other agents, do not replace
it with the pointer. A file is either a pointer or a full list of agents. Instead, copy
`properties` and the node's `authorized_agents` entry from the node's document into the
publisher's own file. Keep `property_id` values the same in both files.

The node serves an `adcp.json` found in `MCP_CONFIG_DIR` even in demo mode. It does not read
one from the bundled demo, so `/.well-known/adagents.json` answers 404 until you provide the
file. An invalid `adcp.json` prevents an `--http` boot. The node also refuses a file that has
an unknown key, a duplicate `property_id`, an `agent_url` that is not exactly
`https://<host>/mcp`, a missing or malformed `publisher_domain`, or an unfilled placeholder.

## Step 3 — Run

### stdio (for MCP-host clients like Claude Desktop)

```bash
npm start
```

Add to your MCP host config:
```json
{
  "mcpServers": {
    "gam-seller": {
      "command": "node",
      "args": ["/path/to/gam-seller-mcp-node/dist/server.js"]
    }
  }
}
```

### HTTP transport (for remote buyer agents)

```bash
npm run start:http   # binds to 127.0.0.1:3900 by default
```

Environment variables:
```
MCP_HTTP_HOST=0.0.0.0    # change only if you're behind a reverse proxy
MCP_HTTP_PORT=3900
MCP_DATA_DIR=/var/lib/gam-seller/data   # optional: audit ledger, denylist, anchors, pseudonym keys
MCP_KEYS_DIR=/var/lib/gam-seller/keys   # optional: persistent RS256 keypair
```

Persistence paths resolve relative to the installed module by default (not the launch
directory), so the node cannot fail open to a fresh empty state if started from elsewhere.
Point `MCP_DATA_DIR` / `MCP_KEYS_DIR` at a durable, backed-up volume in production.

**Important:** do not expose port 3900 directly to the internet. Put it behind a reverse proxy
(nginx, Caddy) that handles TLS termination. This is a single-instance profile: the rate
limiter, replay guard, and intent store are in-memory per process, so run exactly one instance
(scaling out needs shared state — not yet supported).

### Docker

```bash
docker compose up
```

Edit `docker-compose.yml` to bind-mount your config files:

```yaml
volumes:
  - ./my-config/deployment.json:/app/config/deployment.json:ro
  - ./my-config/catalog.json:/app/config/catalog.json:ro
  - ./my-config/entitlements.json:/app/config/entitlements.json:ro
  - ./my-config/pricing.json:/app/config/pricing.json:ro
  - gam-seller-keys:/app/keys
  - gam-seller-audit:/app/data
```

## Step 4 — Verify

```bash
# Check the well-known document (no auth needed)
curl http://127.0.0.1:3900/.well-known/seller-mcp-capabilities

# Run the external Python probe
python3 sandbox/buyer-agent-probe.py http://127.0.0.1:3900
```

Expected probe output:
```
1. GET well-known trust anchor …
  OK  status 200
  OK  Cache-Control present ('max-age=3600')
  OK  body is JWS compact (3 dot-separated parts)
...
=== PROBE PASSED: all assertions green ===
```

## Health & monitoring

**`GET /health`** — a non-sensitive readiness snapshot for load balancers, orchestrators, and
uptime checks. Public by design (an off-host probe must reach it); it carries only the node
version and an aggregate durability signal — never buyer data or counts.

```bash
curl http://127.0.0.1:3900/health
# {"status":"ok","version":"0.8.0","persistence_healthy":true}
```

It always returns `200` while the process can answer (liveness). Watch the body:
`status:"degraded"` / `persistence_healthy:false` means a disk write to the audit ledger has
failed — the node is still serving, but audit durability is at risk. **Alert on it** (and check
disk / the `MCP_DATA_DIR` volume); it is not a reason to drop traffic.

**`GET /metrics`** — Prometheus exposition, **loopback-only** (403 off-host) and only present
when metrics are enabled. Scrape it from a local agent; never expose it off-host.

## Rotating keys

RS256 keys are stored in `keys/node.private.jwk.json` (gitignored). To rotate:

1. Stop the node
2. Delete `keys/node.private.jwk.json`
3. Restart — a new key pair is generated automatically
4. Outstanding tokens signed with the old key will fail validation; re-issue tokens to buyers

## GDPR / data-subject requests

The node ships a **DSR operator CLI** (`gam-seller-dsr`, also `gam-seller-admin dsr`) that handles
Art. 15/17/18/20 requests for buyer audit data. It operates on the same file-backed stores the
server persists (paths honor `MCP_DATA_DIR`) — it is not a separate copy of the data.

**Run it with the node stopped.** A running node owns its state directory (owner lease) and the
CLI is refused with exit code 3. This is deliberate: the node keeps its stores in memory, so a
restriction written behind its back would not be enforced until a restart, and an erasure would
be undone by the node's next write. Stop the node, run the command, start the node — the
restriction or erasure is enforced from that boot on.

```bash
# Installed via npm (the bin is on PATH after `npm i -g gam-seller-mcp-node`),
# or run without a global install straight from the package:
npx --package gam-seller-mcp-node gam-seller-dsr export <buyer_id>     # Art. 15/20 — portable JSON to stdout
npx --package gam-seller-mcp-node gam-seller-dsr suppress <buyer_id>   # Art. 17 — crypto-shred + erase entitlement
npx --package gam-seller-mcp-node gam-seller-dsr restrict <buyer_id>   # Art. 18 — suspend entitlement (record kept)
npx --package gam-seller-mcp-node gam-seller-dsr unrestrict <buyer_id> # Art. 18 — lift a restriction
```

In a Docker deployment, run the same bin in a one-off container with the service's volumes and
config, while the node is stopped:

```bash
docker compose stop seller-mcp-node
docker compose run --rm --no-deps seller-mcp-node gam-seller-dsr suppress <buyer_id>
docker compose start seller-mcp-node
```

To drive the toolkit programmatically from an installed package, import it from the built
distribution (not `src/`, which is not shipped):

```typescript
import { DsrToolkit } from "gam-seller-mcp-node/dist/dsr/toolkit.js";
// export, restrict, erase a buyer's pseudonymized audit records
```

See [`src/dsr/toolkit.ts`](../src/dsr/toolkit.ts) for the API and [`src/dsr/cli.ts`](../src/dsr/cli.ts)
for the CLI that wraps it.

## Closing the handoff loop

A `create_intent` records a firm, time-boxed commitment — but by default nothing tells your sales
team it happened. To close the loop, enable the **handoff sink** so every committed intent is
delivered to your classic sales rails:

```
MCP_INTENT_HANDOFF=file
MCP_INTENT_HANDOFF_FILE=/var/lib/gam-seller/data/intent-handoff.jsonl   # optional; this is the default under MCP_DATA_DIR
```

The node appends one JSON line per commitment (`intent_id`, `buyer_id`, `family_id`, `period`,
`firm_price`, `currency`, `expires_at`). Point your own forwarder at that file — a cron importer,
a webhook shim, a CRM sync, whatever fits. A committed record looks like:

```json
{"intent_id":"…","buyer_id":"wemass-buyer-001","family_id":"display-ros","period":"Q4-2026","firm_price":4.5,"currency":"EUR","created_at":"…","expires_at":"…"}
```

Two deliberate properties:

- **The handoff makes no outbound call.** Delivery is a local file drop; forwarding is your
  process, not the node's. Buyer request handling makes no network egress — the node's only
  outbound connections are the operator-opted audit anchors (`MCP_ANCHOR_SINK=tsa|s3|<module>`),
  which run outside the request path. A URL in `MCP_INTENT_HANDOFF` is refused, with a pointer
  back to the file drop.
- **A handoff is a notification, never a hold.** It does not touch an ad server, reserve inventory,
  or create a GAM order. Delivery is fire-and-forget: a slow or failing forwarder never delays or
  fails the buyer's commit (the audit ledger is the record of record). Delivery outcomes are on the
  `mcp_intent_handoff_total` metric.

## Pilot road-readiness checklist

Going from the demo track to a real pilot ("secondary roads") is all configuration. Set these and
you are running on the publisher's real data with production-grade guards, short of a live GAM
connection:

```
MCP_CONFIG_DIR=/etc/gam-seller/config    # your real deployment/catalog/entitlements/pricing(+forecast).json
MCP_REQUIRE_OPERATOR_CONFIG=1            # refuse to boot on the bundled demo example (no accidental demo in prod)
# MCP_REQUIRE_IDEMPOTENCY_KEY=0          # default: required. Set 0 ONLY for legacy clients — reopens the replay bypass (#82)
MCP_ANCHOR_SINK=tsa                      # anchor the audit head-hash to an RFC 3161 timestamp authority (third-party tamper-evidence)
MCP_INTENT_HANDOFF=file                  # close the handoff loop to your sales rails
```

- Put the HTTP transport behind a reverse proxy that terminates **TLS** (the node speaks plaintext
  HTTP on loopback by design — issue #86).
- Mint buyer tokens with `gam-seller-admin issue-token <buyer_id>` (node stopped; in Docker, see
  [`deploy/README.md`](../deploy/README.md)) and hand one to each buyer agent; identity is derived
  from the token's `sub`, never a request argument.
- Verify the boot log shows `Seeded forecast source active` and `Intent handoff sink active`, and
  that **no** `[demo]` line appears (proof you are on real config, not the example).

## The last mile — live GAM

Everything above runs **without** a Google Ad Manager connection. Replacing the seeded/synthetic
forecast with live avails needs a credential only you can provide, and one config file:

1. **Service account.** Create one in Google Cloud, download its JSON key, and store it outside
   the repo with `chmod 600`. In GAM (*Admin → Global settings → API access*) enable API access,
   then add the service-account email as a user of the network. Give it the **smallest role that
   can read inventory and run forecasts** — no reporting, trafficking or write permissions are
   needed. Prefer one service account per network, so a leaked key reaches one publisher only.
2. **`gam.json`** in your config dir (template:
   [`config/examples/pilot-publisher/gam.sample.json`](../config/examples/pilot-publisher/gam.sample.json)):
   the numeric `network_code`, the key path (`service_account_key_path`, or env `GAM_SA_KEY_PATH`,
   which wins), and one entry per catalog family with its GAM targeting — `sizes`, optional
   `environment` (`BROWSER` default, or `VIDEO_PLAYER`) and optional `ad_unit_ids` (default: the
   whole network). Optional `thresholds` (same semantics as `forecast.json`) and `periods`
   (`YYYY-MM` / `Qn-YYYY`; default: the current and next 2 months plus the current and next
   quarter).
3. **Boot and check the log.** `[forecast] GAM initial snapshot: N ok, 0 failed` means every
   family × period was answered by GAM. Failures are logged per pair with the GAM fault and never
   stop the node; a pair that keeps failing is withheld from buyers once its last good value is
   older than 90 minutes.

What the adapter does: at boot and every 30 minutes it calls `getAvailabilityForecast` with a
**prospective line item** per family × period — built in memory, never saved, so nothing in GAM
is created, modified or reserved. It keeps only `availableUnits`, reduced to a Low/Mid/High
bucket. Buyers are answered from that snapshot (`synthetic: false`); a buyer request never
triggers a GAM call. A family missing from `gam.json` or a period outside the snapshot returns
`NOT_FOUND`.

**How volumes are presented (`check_availability`).** Buyers see your forecast for the product and
period, rounded down to 2 significant figures by default (2,784,312 → 2,700,000): a forecast has no
unit-level precision, and rounding down means the node never offers more than GAM forecasts. Adjust
it in the optional `disclosure` block of `gam.json` (or `forecast.json`):

```json
"disclosure": { "significant_figures": 2, "haircut": 1, "min_quantity": 0 }
```

- `significant_figures` — precision, 1 to 6. Default 2.
- `haircut` — fraction of the forecast you offer, (0, 1]. Default 1; lower it if your forecasts are
  volatile and you would rather not promise the full figure.
- `min_quantity` — below this, the answer is `unavailable`. Default 0.
- `ladder` — instead of `significant_figures`, present volumes in coarser steps, e.g. `[1, 2, 5]` for
  1k, 2k, 5k, 10k… Only if you prefer to show less; it is your commercial choice.

Other GAM figures — matched, possible and reserved units, which reflect other buyers' bookings —
are never used, and the audit ledger records the decision, not volumes.

**Describe your families like a media kit.** In `catalog.json`, each family can carry `formats`
(creative sizes, e.g. `"300x250"`), `channel` (`"display"` or `"video"`) and `properties` (the
domains it runs on). They are shown to buyers in `discover_products`. With `gam.json`, families that
omit `formats` / `channel` take them from their forecast targeting; what you write in
`catalog.json` wins. Malformed values stop the boot.

**Forecast conditions.** GAM's availability depends on the prospective line item: dates, sizes,
ad units, environment and priority. Mirror how the product is really sold — set `priority` (6–10,
STANDARD line items) on a family when it is not sold at GAM's default priority.

> **WSL2 note.** If the log shows `fetch failed (ETIMEDOUT)` while other tools reach Google fine,
> Node's IPv4/IPv6 fallback is giving up too early. Start the node with
> `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000`.

## Troubleshooting

**Node refuses to start with "invalid deployment config"**
Check `config/deployment.json` — `dsr_contact` must be a concrete non-empty contact,
`controller_model` must be `operator-controller` or `publisher-controller-node-processor`,
`controller_name` must be set, and `retention.hot_days` / `retention.archive_months` must be
positive integers. An optional `node_id_prefix` must be a DNS-safe slug.

**All buyers get AUTH_FAILED**
Check `config/entitlements.json` — the buyer must have an entry for the surface they're calling
(`PRODUCT_DISCOVERY` for `discover_products`, `FORECAST` for `get_forecast`).

**discover_products returns an empty families array**
The buyer is entitled to the surface but has no families in `config/catalog.json`'s `buyer_access`
map. Add the buyer → family mappings.

**pricing_options missing from discover_products**
Either the family has no entry in `config/pricing.json`, or the `valid_until` date has passed.
Update the pricing config and restart the node.
