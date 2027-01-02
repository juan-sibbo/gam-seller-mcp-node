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

A `family_id` is 1-64 letters, digits, `.`, `_` or `-`, starting with a letter or digit. Buyers can
only send ids in that format, so the node refuses to boot on a catalog family outside it.

### `config/entitlements.json` — MCP surface grants

```json
{
  "entitlements": [
    {
      "buyer_id": "wemass-buyer-001",
      "surfaces": ["product_discovery", "forecast", "intent"],
      "scopes": ["gam.readonly"],
      "phase": "phase-1-readonly"
    },
    {
      "buyer_id": "agency-buyer-002",
      "surfaces": ["product_discovery"],
      "scopes": ["gam.readonly"],
      "phase": "phase-1-readonly"
    }
  ]
}
```

Each buyer has one entry: `surfaces` lists the surfaces it may call. `product_discovery` covers
`discover_products`; `forecast` covers `get_forecast` and `check_availability`; `intent` covers
`create_intent` and `revoke_intent`. `well_known_capabilities` is public and needs no entitlement.
Missing a surface returns `AUTH_FAILED`. Keep one entry per buyer: a repeated `buyer_id` replaces
the earlier entry, so its surfaces are not added. `scopes` must include `gam.readonly` and `phase`
must match the node's phase (`phase-1-readonly`).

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

A seeded family is served only to buyers whose `catalog.json` `buyer_access` grants it. A family that is in `forecast.json` but in no grant is unreachable, like a family that does not exist.

Each entry sets **exactly one** of `avail_impressions` (mapped through `thresholds`:
`>= high → high`, `>= mid → mid`, else `low`) or a literal `bucket`. An unseeded family/period
falls through to the synthetic source, so a partial seed still answers every request. A `period`
is `YYYY-MM`, `Qn-YYYY` or `YYYY-Qn`, the only formats a buyer can send; any other value stops the
boot. A copy-ready template lives at [`config/examples/pilot-publisher/forecast.sample.json`](../config/examples/pilot-publisher/forecast.sample.json).

> **Seeded periods do not close by themselves.** `forecast.json` has no network time zone, so a period
> that is over keeps being answered and suggested as an alternative until you remove it. The
> synthetic default answers any period, past ones included. Do not use either as a commercial offer.
> The periods and figures above are illustrative: use your own.

> **Still labeled synthetic.** Seeding makes the numbers realistic, but the node keeps
> `synthetic: true` on every forecast result — pre-loaded data is not a live avail. Only the live
> GAM source (see [The last mile](#the-last-mile--live-gam)) reports `synthetic: false`. This keeps
> the node honest: it never claims a live GAM connection it does not have.

Omit the file entirely to keep the v1 synthetic behavior. A present-but-malformed `forecast.json`
fails closed (the node refuses to start) — the same contract as the other config files.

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
MCP_ALLOWED_HOSTS=seller.example.com    # optional: public names a loopback-bound node answers to
MCP_ALLOWED_ORIGINS=https://agent.example   # optional: exact HTTPS origins accepted on /mcp; empty accepts requests without Origin only
MCP_TRUSTED_PROXY=10.0.0.2              # optional: one literal proxy IP allowed to supply X-Forwarded-For
MCP_HTTP_MAX_SESSIONS_PER_IP=8          # optional: 1-32 sessions per client IP
```

A node bound to `127.0.0.1` answers only to requests whose `Host` names `127.0.0.1`,
`localhost` or `[::1]`, and refuses any other name with `421`. This stops a web page in your
browser from reaching the node by rebinding its own DNS name to `127.0.0.1`. If a reverse proxy
on the same machine forwards the public host name, list that name in `MCP_ALLOWED_HOSTS`. A node
bound to `0.0.0.0`, as in the Docker recipe, checks the names only when `MCP_ALLOWED_HOSTS` is set.

`MCP_TRUSTED_PROXY` names one literal IP. Only when a connection comes from that IP does the node
read the client IP from the last value of `X-Forwarded-For`. Without it, every buyer behind a proxy
shares the proxy's IP, and therefore its quotas and sessions. Setting `MCP_TRUSTED_PROXY` without
`MCP_ALLOWED_HOSTS` refuses to start. An absent `Origin` header is accepted; a present `Origin` on
`/mcp` (any method) must match one of the comma-separated HTTPS origins in `MCP_ALLOWED_ORIGINS`
(empty by default), or the node returns `403`. The node sends no CORS headers.

`POST /mcp` takes one JSON-RPC message and at most 262144 bytes of body. The node allows 60 POST/min
per client IP (shared by buyers behind one NAT) and 180 POST/min in total, in a fixed window; these
are separate from the per-buyer, per-tool limits. It allows 32 concurrent sessions in total and
`MCP_HTTP_MAX_SESSIONS_PER_IP` (1-32, default 8) per IP. A session without a POST for 600 s closes;
an open GET SSE does not keep it alive. Refusal responses are generic and do not name the limit or
its value. `/health` and the well-known document do not consume quota or check `Origin`, but they
do check `Host`. IPv6 addresses are counted individually, with no prefix grouping.

| Condition | Response |
| --- | --- |
| JSON-RPC array (empty, one message or many) | `400`, code `-32600`; nothing is dispatched |
| Empty body or invalid JSON | `400`, code `-32700` |
| `Origin` present and not in `MCP_ALLOWED_ORIGINS` | `403` |
| Unknown or expired session id | `404`, code `-32001`; the client must send `initialize` again |
| Body over 262144 bytes | `413` |
| Per-IP or global POST quota spent | `429` |
| Session limit reached | `503` |

A client that closes without sending HTTP DELETE leaves its session occupied until it expires; in
the TypeScript SDK, call `transport.terminateSession()` before `client.close()`.

The RS256 private key and the pseudonym key store are kept at mode `0600`: the node sets it on
every start, so files written by an older version are tightened too. The Docker image creates
`data/` and `keys/` with mode `0700`. A name in `MCP_ALLOWED_HOSTS` is matched without its port. Calls to Google (OAuth and the GAM SOAP API) end after 60 s.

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
  OK  Cache-Control present ('max-age=840')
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
# {"status":"ok","version":"0.12.0","persistence_healthy":true}
```

It always returns `200` while the process can answer (liveness). Watch the body:
`status:"degraded"` / `persistence_healthy:false` means a disk write to the audit ledger has
failed — the node is still serving, but audit durability is at risk. **Alert on it** (and check
disk / the `MCP_DATA_DIR` volume); it is not a reason to drop traffic.

**`GET /metrics`** — Prometheus exposition, **loopback-only** and only present when metrics are
enabled. It returns `403` if the request does not come from loopback or carries `Forwarded` or any
`X-Forwarded-*` header. A proxy on the same machine that does not add those headers is not detected,
so block `/metrics` in the proxy; scrape it from a local agent and never expose it off-host.

`mcp_http_rejected_total{reason}` counts MCP requests refused by the node's admission controls before
any tool runs, by reason: `host`, `origin`, `ip_quota`, `global_quota`, `body_too_large`,
`parse_error`, `batch`, `no_session`, `session_not_found`, `session_limit`, `session_ip_limit`. It
is a cumulative counter with no IP, origin, session or buyer label. It does not count malformed
URLs, unknown routes, denied `/metrics` requests, errors answered by the MCP SDK or internal
errors; bodies refused by Caddy never reach the node. Compute the per-minute rate in Prometheus,
for example `rate(mcp_http_rejected_total[5m]) * 60`.

## When the node refuses to start

Before writing any data or key file, the node and the operator commands (`issue-token`,
`revoke-token`, `dsr`) read and verify the ledger, the anchor and the files the ledger proves must
exist. They use the same anchor destination set by `MCP_ANCHOR_SINK`. If a check fails, the process
exits with code 1 and leaves the files as they were, except the owner lease. A later failure, such
as a boot anchor that cannot be saved, also exits 1, but the `restore` event, a new key or a
migrated DSR overlay may already be written; the next start verifies them. `issue-token` prints a
token only after its audit record and local anchor are saved.

The node does not listen until the boot anchor is saved and read back from disk. A volume is
initialized only after it is confirmed new: the node appends an `anchoring` event with
`initialization: true`, then writes the anchor. The first open writes no `restore` event. If the
start stops between the two, the next boot completes the initialization.

On `SIGTERM` or `SIGINT` the node anchors the head locally if it still owns the state, releases
the lease and exits 0. If it has lost the lease, it exits 1 without writing an anchor. After
`SIGKILL` there is no closing anchor: entries written after the last anchor are checked by replaying
the chain, and the lease takes up to 20 s to become free.

If `revoke-token` fails while saving the denylist, the token remains valid after a restart. If it
fails after that point, the token is revoked but its audit record is missing: fix the state
directory and run `revoke-token` again.

Limits:

- Saving the local anchor mirror does not confirm submission to a TSA or S3. The node retries
  pending records at boot and on every anchor cycle.
- The node does not promise durability across a power cut.
- The lease is a file with a clock, not a distributed lock. Run one node per volume, on a filesystem
  that guarantees exclusive file creation. A process suspended for more than 20 s loses the lease
  and exits; the orchestrator must restart it.
- A custom sink (`MCP_ANCHOR_SINK=<module>`) must return in `readAll()` every record it saved. The
  node re-reads the last record to confirm the anchor and does not start if it does not appear. The
  optional methods `integrityIssue()` and `persistedHead()` report damage to the stored history and
  re-read the last record without side effects.

### Recovering from a refused start

Stop the node and copy `data` and `keys` complete before touching anything. Do not delete files to
"fix" the start.

The audit gate prints its reason in parentheses. `Corrupt ...` and `Cannot read ...` are store error
messages.

| Message | Meaning | Action |
| --- | --- | --- |
| `anchor_torn_tail` | The last line of the anchor file is incomplete (an interrupted write). That line was never a confirmed anchor. | With the copy made, remove only that incomplete last line and start the node. The node verifies the earlier anchors. |
| `anchor_corrupt`, `anchored_prefix_mismatch`, `replay_failed_at_seq_N` | Content altered or damaged. | Restore `data` from a coherent copy and investigate. Do not edit the file or anchor it again. |
| `anchored_entry_missing` | The ledger is missing or has fewer entries than the anchored ones. | Restore the complete set from the same copy. |
| `no_anchor_but_non_empty_ledger` | There is history without an anchor. | Restore the complete set from the same copy. |
| `audit_history_missing` | There are revocations, intents or an archive without a ledger. | Restore the complete set from the same copy. |
| `denylist_missing`, `intent_store_missing`, `pseudonym_keys_missing`, `ledger_archive_missing` | The ledger proves that file existed. | Restore the complete set from the same copy. |
| `genesis_not_persisted`, `genesis_anchor_not_persisted`, `ledger_not_persisted`, `anchor_not_persisted`, the boot anchor could not be saved | Directory space or permissions. | Fix the directory and repeat the command or start. |
| `Corrupt ...` or `Cannot read ...` from the denylist, intents, pseudonyms, keys, archive, DSR overlay or TSA/S3 submission log | File permissions or content. | Fix the permissions. If the content is damaged, restore the complete set from the same copy. |

The copy must include `data` and `keys` together and be taken with the node stopped. Restoring an
older copy loses revocations, DSR restrictions and erasures made after it: repeat them before
starting. The product has no command to accept a history that does not verify; doing so would be an
operator decision that leaves the earlier evidence without value.

The node cannot detect the disappearance of `dsr-state.json` (the ledger has no event for it) or of
the private key (a new key is generated and issued tokens stop working).

#### Urgent revocation while `dsr-state.json` is damaged

`issue-token` and `revoke-token` also read `dsr-state.json`, so they refuse to run if it cannot be
read. The node does not start with that file either.

1. **Keep the service stopped.** While it is stopped, this node accepts no token. If a node is still
   running, stop it: it loaded its state earlier and would keep serving.
2. Copy `data` and `keys`.
3. Fix the permissions, or restore the complete set from one coherent copy. Do not delete
   `dsr-state.json` or replace it with an empty one: the node would start and serve restricted and
   erased buyers that the config still grants.
4. Repeat the restrictions, erasures and revocations made after that copy.
5. Run the urgent `revoke-token` and check for code 0.
6. Run the pre-start check, then start the node.

## Rotating keys

RS256 keys are stored in `keys/node-rs256.private.jwk.json` (gitignored). To rotate:

1. Stop the node
2. Delete `keys/node-rs256.private.jwk.json`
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

Run the CLI with the same `MCP_CONFIG_DIR`, `MCP_DATA_DIR`, `MCP_KEYS_DIR` and anchor settings as
the node, and with `MCP_REQUIRE_OPERATOR_CONFIG=1`. With that variable the CLI exits with code 1 and
changes no DSR state if `deployment.json` or `entitlements.json` is missing from your config
directory. Without it, the CLI falls back to the bundled example config and prints a warning on
stderr; stdout stays valid JSON.

Restrictions and erasures live in `dsr-state.json`, apart from `entitlements.json`. Removing a buyer
from the config and adding them back later does not lift a restriction. `unrestrict` lifts it even
if the buyer is not in the config, and grants nothing: access still depends on `entitlements.json`.

To drive the toolkit programmatically from an installed package, import it from the built
distribution (not `src/`, which is not shipped):

```typescript
import { DsrToolkit } from "gam-seller-mcp-node/dist/dsr/toolkit.js";
// export, restrict, erase a buyer's pseudonymized audit records
```

See [`src/dsr/toolkit.ts`](../src/dsr/toolkit.ts) for the API and [`src/dsr/cli.ts`](../src/dsr/cli.ts)
for the CLI that wraps it.

### Exit codes

Exit code 0 means the state you asked for is in force. Check the code and the message.

| Command | Buyer | Result | Code |
| --- | --- | --- | --- |
| `restrict` | In the config, not restricted | Restriction saved | 0 |
| `restrict` | Already restricted, in the config or not | Nothing changes; the restriction stays | 0 |
| `restrict` | Already erased | Nothing changes; access stays denied | 0 |
| `restrict` | Unknown | **Nothing is restricted** | 4 |
| `unrestrict` | Restricted | Restriction lifted; access still depends on `entitlements.json` | 0 |
| `unrestrict` | In the config, not restricted | Nothing changes | 0 |
| `unrestrict` | Erased or unknown | Nothing changes | 4 |
| `suppress` | Any | Erasure saved; a note on stderr if the node held nothing for that id | 0 |
| `export` | Any | JSON on stdout; a note on stderr if the node holds nothing for that id | 0 |

Any command can also return 1 (usage, configuration or storage error) or 3 (a node is running on this
state directory). After a 1, do not assume the change was saved: fix the cause, run the command
again and check with `export`.

An unknown buyer is one that is not in `entitlements.json`, not restricted and not erased. Versions
up to 0.12.0 returned 0 for an unknown buyer, so a 0 in an old script log does not prove that a
restriction was applied.

### Reading an export

`export` changes no key and creates none. Its `status` field tells the cases apart:

| `in_config` | `restricted` | `erased` | Meaning |
| --- | --- | --- | --- |
| true | false | false | Has a grant and is not restricted |
| true | true | false | Restricted; the grant exists but is not served |
| false | true | false | Restricted, with no grant in this config |
| false | false | true | Erased; denied even if the config grants access |
| false | false | false | Unknown to this node with this config |

`pseudonym` is `null` when the node holds no key for that buyer. The ledger lists are then empty
because entries cannot be matched, not because no entry was ever written.

### Recovering lost restrictions

Versions up to 0.12.0 could drop a restriction from `dsr-state.json` when the buyer was not in the
config. Neither that loss nor the loss of the whole file leaves a trace in the ledger. The only
reference is **your own record of requests**. Follow these steps after upgrading from those versions,
after restoring a copy, or if `dsr-state.json` was lost, and before handling new requests:

1. Stop the node and keep it stopped until step 7. Copy `data` and `keys` together.
2. Set the environment as above, with `MCP_REQUIRE_OPERATOR_CONFIG=1`.
3. List every buyer in your record whose restriction or erasure should be in force, with its exact
   `buyer_id`.
4. Run `export <buyer_id>` for each one and compare `status` with your record.
5. Repeat what is missing:
   - **Restriction.** Run `restrict <buyer_id>`. Code 4 means the buyer is not in
     `entitlements.json`, so nothing was saved. If your record confirms the id, add its grant while
     the node is stopped, run `restrict` again, check for code 0, and remove the grant if the buyer
     should not have one. The restriction stays.
   - **Erasure.** Check the id twice, then run `suppress <buyer_id>`. An erasure cannot be undone,
     and a mistyped id stays blocked.
6. Run the pre-start check below.
7. Start the node.

If your record is incomplete, the node cannot tell you what is missing. Resolve that with whoever is
responsible for privacy in your organization before you start the node.

### Pre-start check

Before starting the node after any of these operations, confirm all of the following:

- [ ] The node has been stopped since the first command, and no command returned 3.
- [ ] Every command ended with code 0. Each 1 or 4 was resolved and the command repeated.
- [ ] `export` shows `restricted: true` for every restriction in your record.
- [ ] `export` shows `erased: true` and `pseudonym: null` for every erasure.
- [ ] No buyer in your record appears as unknown.
- [ ] The config directory is the one the node will use, and stderr shows no example-config warning.
- [ ] Token revocations made after the restored copy have been repeated.

After starting, `/health` must report `persistence_healthy: true`. If you hold a test token for a
restricted buyer, a call with it must return `AUTH_FAILED`. That error alone does not tell you why:
unknown, restricted and erased buyers get the same answer.

### Interrupted erasure

If `suppress` stops halfway or returns 1, run it again with the node stopped. Once the erasure is
recorded in `dsr-state.json`, the node denies the buyer and does not use a key that was left behind,
but it does not delete that key at boot. Only repeating `suppress` completes the deletion.

### Tokens of an erased buyer

Tokens issued before the erasure stop working, and `issue-token` refuses that `buyer_id`. You can
still revoke an old token: the revocation is recorded without the buyer. To trade again, the buyer
needs a new `buyer_id`.

### What an erasure does and does not do

`suppress` removes the buyer's access, purges its intents from this node and deletes its local
pseudonym key. When it finishes with code 0:

> No local pseudonym key remains for this buyer. This does not erase existing audit records or
> external copies.

- **Audit records stay.** The ledger and its archive keep their entries until retention removes
  them. Without the key, the node can no longer match them to the buyer.
  The `anonymized_*` counts in the result are the entries the node could match before it deleted the
  key; the field name is not a guarantee of anonymity.
- **Links may remain outside the node.** Token issuance entries keep the token id (`jti`) next to the
  pseudonym. A buyer token carries `sub` and `jti` in readable form, so someone who holds an old
  token and a copy of the ledger may be able to link them. This is inferred from the data format; it
  has not been tested. Treat stored tokens as identifying data.
- **Copies are not reached.** Backups of `data` can contain the old key and intents. Handoff
  deliveries, CRM records and logs outside the node are not changed. Restoring a copy made before the
  erasure brings the data back: run `suppress` again before starting the node.
- **The recorded hash is not secret.** `dsr-state.json` keeps a SHA-256 of the erased `buyer_id` so it
  can recognise it. A short or predictable id can be guessed by trying candidates.

This section describes what the software does. It is not a statement that data is anonymous or that a
legal obligation is met; your privacy lead decides that.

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

At boot the node revokes each active intent whose buyer is no longer granted its family, and prints
the ids to stderr so you can retract them from the handoff destination. It skips this when the
catalog is the bundled demo one. It holds the intents of a buyer that is missing from `catalog.json`,
because that usually means a typo in a buyer key: fix the key, or set `MCP_FORCE_INTENT_RECONCILE=1`
when removing the buyer was intended. It also holds, with a warning, the intents of a family that is
granted in `buyer_access` but missing from `families`, a catalog error: add the family, or set
`MCP_FORCE_INTENT_RECONCILE=1` to revoke them anyway. A grant removed from `buyer_access` is still
revoked. If the ledger cannot persist the revocations, the intents stay stored until a later boot.

## Pilot road-readiness checklist

Going from the demo track to a real pilot ("secondary roads") is all configuration. Set these and
you are running on the publisher's real data with production-grade guards, short of a live GAM
connection:

```
MCP_CONFIG_DIR=/etc/gam-seller/config    # your real deployment/catalog/entitlements/pricing(+forecast).json
MCP_REQUIRE_OPERATOR_CONFIG=1            # refuse to boot on the bundled demo example (no accidental demo in prod)
# MCP_REQUIRE_IDEMPOTENCY_KEY=0          # default: required. Set 0 ONLY for legacy clients — reopens the replay bypass (#82)
MCP_ANCHOR_SINK=file                     # local anchor for the rehearsal
MCP_INTENT_HANDOFF=file                  # close the handoff loop to your sales rails
```

- The local anchor shares the host with the ledger. For independent timestamping, set
  `MCP_ANCHOR_SINK=tsa` and provide `MCP_TSA_URL` to the node. If an existing deployment
  uses a TSA, preserve its configuration and state. For Compose, follow the
  [overlay instructions](../deploy/README.md).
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

**When a period closes.** A month or quarter stops being offered at the first instant of the day after
it ends, in the time zone of your GAM network — not in UTC, nor in the server's time zone. From then
on it returns `NOT_FOUND` and is not suggested as an alternative, even if the last forecast is recent
or GAM is not answering. The new month and quarter of the default window appear on the next refresh,
up to 30 minutes later. `create_intent` does not check this yet: it still accepts a closed period.

- With a fixed `periods` list, update it before its periods end. When all of them are over, buyers get
  `NOT_FOUND` for everything and the log says so on every refresh.
- Two spellings of one period (`Q4-2026` and `2026-Q4`) are queried once, with a warning at boot.

**A period that has already started** is forecast from the moment of the query to its end, not from
its first day. The figure for the current month shrinks as the month goes by.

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
are never used, and the audit ledger records the decision, not volumes. Each refresh cycle is
recorded as a `forecast_cache_fill` event with pair counts only (ok, failed, skipped).

**Describe your families like a media kit.** In `catalog.json`, each family can carry `formats`
(creative sizes, e.g. `"300x250"`), `channel` (`"display"` or `"video"`) and `properties` (the
domains it runs on). They are shown to buyers in `discover_products`. With `gam.json`, families that
omit `formats` / `channel` take them from their forecast targeting; what you write in
`catalog.json` wins. Malformed values stop the boot.

**Forecast conditions.** GAM's availability depends on the prospective line item: dates, sizes,
ad units, environment and priority. Mirror how the product is really sold — set `priority` (6–10,
STANDARD line items) on a family when it is not sold at GAM's default priority.

### Overlapping inventory

Each family × period is a separate forecast. **Volumes are not additive and reserve nothing**: two
figures can count the same impressions.

- A quarter contains its months. Do not add a quarter to its months, nor treat the sum of the months
  as the quarter.
- Two families without `ad_unit_ids` both cover the whole network, and a family without it covers the
  ad units of every other family.
- The same ad unit in two families overlaps. So does a parent with its child: descendants are always
  included, and the node does not read your ad unit tree, so it cannot warn you.
- Different sizes, environment or priority do not prove that the inventory is separate. Your Ad Ops
  team has to confirm it.

Before offering a family, have Ad Ops fill in this sheet, and compare the node's figure with GAM's
under the same conditions. Leave a family out of `buyer_access` in `catalog.json` until its sheet is
approved; the node does not enforce this.

| Field | Value |
| --- | --- |
| `family_id` and commercial name | |
| Ad units included, descendants and exclusions | |
| Sizes sold | |
| Environment and, for video, the real maximum duration (the node queries with a fixed 30 s) | |
| Line item type and priority it is sold at (the node queries as `STANDARD`) | |
| Price unit | |
| Families that share inventory with it | |
| Period tested, node figure, GAM figure, time of each | |
| Offered? Who decided, and when | |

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
(`product_discovery` for `discover_products`, `forecast` for `get_forecast` and
`check_availability`, `intent` for `create_intent` and `revoke_intent`).

**discover_products returns an empty families array**
The buyer is entitled to the surface but has no families in `config/catalog.json`'s `buyer_access`
map. Add the buyer → family mappings.

**pricing_options missing from discover_products**
Either the family has no entry in `config/pricing.json`, or the `valid_until` date has passed.
Update the pricing config and restart the node.
