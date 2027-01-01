# Hosting recipe — the node on a server, behind TLS

Everything here is **configuration**. It turns "put the node on a server" into filling in two
values (a domain and your config path). No node code changes; no credentials beyond your own
config and TLS (which Caddy obtains automatically).

## What you get

```
Buyer agent ──HTTPS──▶ Caddy (:443, auto-cert) ──HTTP──▶ seller-mcp-node (:3900, internal only)
```

- **Caddy** terminates TLS with an automatically-issued, auto-renewing certificate for your
  `DOMAIN` (closes the "no TLS in transit" deployment-boundary item, issue #86).
- **The node** runs with the production guards on: real operator config required
  (`MCP_REQUIRE_OPERATOR_CONFIG=1`), idempotency key required (`MCP_REQUIRE_IDEMPOTENCY_KEY=1`),
  and the handoff loop closed (`MCP_INTENT_HANDOFF=file`). Its audit anchor backend comes from
  `MCP_ANCHOR_SINK`. `docker-compose.prod.yml` and `deploy/.env.example` both use `file`, which
  keeps the anchor on the server in the `mcp-data` volume (`/app/data/anchor-records.json`). That
  is enough for a trial, but not independent evidence: whoever controls the server or the volume
  can rewrite the ledger and the anchor together. For an anchor outside the server, overlay the
  extra configuration on the `seller-mcp-node` service with a second Compose file that you
  maintain and pass with another `-f` after the production file. For `tsa`, the code requires
  `MCP_TSA_URL`; for `s3`, it requires `MCP_S3_BUCKET` on an Object Lock bucket and an image with
  the optional `@aws-sdk/client-s3` package. Do not put credentials in versioned files. It accepts
  only the hostnames in `MCP_ALLOWED_HOSTS` and only trusts `X-Forwarded-For` from the proxy IP in
  `MCP_TRUSTED_PROXY`. It is never published to the host — only Caddy is.

A minimal `tsa` overlay:

```yaml
services:
  seller-mcp-node:
    environment:
      MCP_ANCHOR_SINK: tsa
      MCP_TSA_URL: "${MCP_TSA_URL:?set MCP_TSA_URL}"
```

Pass it after the production file:
`docker compose -f deploy/docker-compose.prod.yml -f <overlay>.yml --env-file deploy/.env up -d --build`.

## Admission limits and the trusted proxy

Caddy reaches the node over the private `edge` Docker network. The node trusts the client IP in
`X-Forwarded-For` only when the connection comes from the single IP in `MCP_TRUSTED_PROXY`. The
recipe pins Caddy to that IP (`MCP_TRUSTED_PROXY`, default `172.30.53.2`) and gives the node a
dynamic address in the same network. Without a trusted proxy every buyer behind Caddy would share
Caddy's IP and therefore its quota and sessions.

The compose file sets `MCP_ALLOWED_HOSTS` to `DOMAIN`; setting `MCP_ALLOWED_HOSTS` in
`deploy/.env` has no effect. Change `DOMAIN` to change the accepted hostname. The node refuses to
start if `MCP_TRUSTED_PROXY` is set without `MCP_ALLOWED_HOSTS`, and this recipe always sets both.

Add these variables to `deploy/.env` by hand. They are not listed in `deploy/.env.example`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MCP_TRUSTED_PROXY` | `172.30.53.2` | One literal IP. Only a connection from this IP is trusted to supply the client IP in the last `X-Forwarded-For` value. Also sets Caddy's fixed address. |
| `MCP_ALLOWED_ORIGINS` | empty | Optional comma-separated list of exact HTTPS origins (for example `https://agent.example`). A request to `/mcp` without `Origin` is accepted; an unlisted `Origin` gets 403. |
| `MCP_HTTP_MAX_SESSIONS_PER_IP` | `8` | Optional integer from 1 to 32: sessions allowed per client IP. |
| `MCP_PROXY_SUBNET` | `172.30.53.0/28` | Subnet for the `edge` network. |
| `MCP_PROXY_DYNAMIC_RANGE` | `172.30.53.8/29` | Docker dynamic address range inside the subnet. Caddy's fixed IP must stay outside it. |

Fixed limits do not depend on these variables: 60 POST/min per client IP and 180 POST/min in total,
32 sessions in total, 600 s idle expiry, and a 262144-byte request body cap on `/mcp`. A session
without a POST for 600 s closes; an open GET SSE does not keep it alive. An unknown or expired
session returns 404 (`-32001`), and opening another beyond a session limit returns 503. A client
that closes without HTTP DELETE leaves its session occupied until expiry; in the TypeScript SDK,
call `transport.terminateSession()` before `client.close()`.

The recipe covers a direct topology: buyers connect to Caddy on ports 80/443, with no CDN, load
balancer or other proxy in front. The Caddyfile does not declare `trusted_proxies`. Caddy
therefore discards a client-supplied `X-Forwarded-For` and sends the real connecting IP to the
node. With a proxy or CDN in front, the node sees that intermediary's IP: all buyers share one
quota and one set of sessions. Using one requires configuring and testing real client IP
preservation first; this recipe does not do it, and that topology is not covered. Buyers behind
one NAT share one per-IP quota and the 8 per-IP sessions.

Verify client separation on the intended host before onboarding buyers. Docker can present a
gateway address to Caddy instead of the original source address. An internal network test does
not cover published ports. Comparing just one IPv4 client with one IPv6 client could miss a
shared gateway for all IPv6 traffic.

1. On an isolated staging deployment with the same network path, set
   `MCP_HTTP_MAX_SESSIONS_PER_IP=1` and start with no sessions. Use two external clients with
   distinct public IPv4 addresses. Force IPv4 to the same Caddy endpoint on port 443.
2. Open one MCP session from the first client and keep it open. A second initialization from
   that client must return 503. During that time the other client must successfully initialize
   a session (200 with a session ID). Close both sessions with DELETE.
3. Before publishing AAAA, repeat the entire check with two distinct external IPv6 source
   addresses, forcing IPv6 with no IPv4 fallback. Use a client-side DNS override for the test
   hostname if needed, keeping TLS verification enabled. IPv6 limits apply per address.
4. Restore the intended session limit. Admit buyers only on address families that passed.
   Keep the A record alone if only IPv4 passed. If both clients share a quota, check source
   address preservation through Docker and Caddy before repeating the test.

If `172.30.53.0/28` clashes with another network on the host, change all three network variables
together. Keep Caddy's IP inside the subnet and outside the dynamic range. For example:

```bash
MCP_PROXY_SUBNET=172.31.53.0/28
MCP_PROXY_DYNAMIC_RANGE=172.31.53.8/29
MCP_TRUSTED_PROXY=172.31.53.2
```

After changing the subnet, recreate the network. Run `down` without `-v`: `-v` deletes the
volumes holding the keys and the audit log.

```bash
C="docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env"
$C down
$C up -d
```

## Steps

```bash
cp deploy/.env.example deploy/.env
# 1. point a DNS A record for DOMAIN at this server's public IPv4 address
#    (add AAAA only after the IPv4/IPv6 check in "Admission limits and the trusted proxy")
# 2. edit deploy/.env — set DOMAIN and CONFIG_DIR (your real config dir)
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env up -d --build
```

Verify:

```bash
curl https://$DOMAIN/health
curl https://$DOMAIN/.well-known/seller-mcp-capabilities
```

Mint a buyer token and hand it to a buyer agent. Operator commands write the node's state, so
they run with the node **stopped** (a live node owns the state and refuses them — exit 3):

```bash
C="docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env"
$C stop seller-mcp-node
$C run --rm --no-deps seller-mcp-node gam-seller-admin issue-token <buyer_id>   # token on stdout
$C start seller-mcp-node
```

The same pattern serves `gam-seller-admin revoke-token <token>` and
`gam-seller-admin dsr <export|restrict|unrestrict|suppress> <buyer_id>`. Keep the stop short: the
node is unavailable to buyers while it is stopped.

Before writing any state or key file except the owner lease, the node and the operator commands
verify the ledger, the anchor and the files the ledger proves must exist. If the node refuses to start, do not delete
files: stop it, copy `data` and `keys` together, and follow
[When the node refuses to start](../docs/PUBLISHER-DEPLOYMENT.md#when-the-node-refuses-to-start).

## What is still on the human side

- **DNS + a host/VM** with ports 80/443 reachable (any cloud VM; buyers connect directly to Caddy on
  80/443 with no CDN, load balancer or other proxy in front — see
  [Admission limits and the trusted proxy](#admission-limits-and-the-trusted-proxy)).
- **Your real config** (`deployment/catalog/entitlements/pricing[/forecast].json`).
- **The GAM last mile** — a service account for live avails. Until then the node runs on
  seeded/synthetic forecasts and makes no ad-server writes. See
  [`../docs/PUBLISHER-DEPLOYMENT.md`](../docs/PUBLISHER-DEPLOYMENT.md#the-last-mile--live-gam).
