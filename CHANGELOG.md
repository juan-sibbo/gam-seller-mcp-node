# Changelog

## [Unreleased]

### Breaking — audit state and operator commands

- **Unreadable or malformed state files stop the boot.** A denylist, intent store, pseudonym key
  store, ledger archive, DSR overlay or key file that is corrupt or cannot be read (for example,
  bad permissions) now stops the node instead of being treated as absent or empty. An operator
  command stops only for the stores it uses: `issue-token` does not check the content of the
  denylist, for example. Malformed entries in the denylist, intent store or archive are rejected, and so is a
  `dsr-state.json` with an unknown `schema_version`: its hashes used to be hashed again, which
  re-exposed erased buyers. A TSA or S3 submission log that cannot be read also stops the boot; a
  damaged line in it only resubmits that anchor.
- **A damaged anchor file stops the boot.** A torn last line is reported as `anchor_torn_tail`; any
  other damage as `anchor_corrupt`. The file sink also refuses to append to a damaged anchor file.
  Copy `data` and `keys` with the node stopped before any repair.
- **A volume with history and no ledger stops the boot.** If the denylist, intent store or ledger
  archive has entries (or cannot be read) and there is no ledger, the node refuses to start
  (`audit_history_missing`). Restore the complete `data` set from a consistent copy.
- **Custom anchor sinks.** A sink set by `MCP_ANCHOR_SINK=<module>` must return in `readAll()` the
  records it saved. The node re-reads each anchor to confirm it before trusting it and does not
  boot if the record is missing. The optional methods `integrityIssue()` and `persistedHead()` are
  available for diagnostics and for that confirmation.

### Changed — boot reconciliation of intents

- **Boot reconciliation with an inconsistent catalog.** An active intent whose family is still
  granted to its buyer in `buyer_access` but is missing from `families` is now held, with a warning
  that lists the ids, because the configuration is inconsistent; before, it was revoked. Holding it
  is a temporary safeguard: it does not grant the buyer the family and does not make the intent
  sellable. Fix the catalog, or set `MCP_FORCE_INTENT_RECONCILE=1` to revoke it. A grant removed
  from `buyer_access` is still revoked.

### Fixed — closed periods with live GAM

- **A period stops being offered when it ends in the GAM network's time zone.** Before, the last
  forecast of a month or quarter was still served for up to 90 minutes after it closed. Now
  `get_forecast` and `check_availability` return `NOT_FOUND`, and it is not suggested as an
  alternative, even if GAM is not answering. A refresh that crosses midnight does not save a period
  that closed meanwhile.
- **Fixed `periods` in `gam.json`.** Two spellings of one period are queried once, with a warning at
  boot. When every configured period is over, the log says so.
- **Unknown network time zone.** If GAM returns a time zone the node does not know, the refresh is
  reported as failed; before, it stopped the boot.
- **Examples.** The TypeScript buyer client and the demo ask for a quarter that is open today instead
  of a fixed `Q4-2026`. `PILOT_PERIOD` still wins in `agent.ts`.
- **Not changed.** `create_intent` still accepts a closed period. `forecast.json` and the synthetic
  source have no network time zone, so they still answer periods that are over: do not use them as a
  commercial offer.

### Breaking — DSR commands and erased buyers

- **`restrict` and `unrestrict` return code 4 when they do not apply.** `restrict` on an unknown buyer
  used to print `NO-OP` and return 0 with nothing restricted. `unrestrict` on an unknown or erased
  buyer also returns 4. Scripts that expect 0 must handle 4. Repeating a restriction already in force
  still returns 0.
- **The DSR commands honour `MCP_REQUIRE_OPERATOR_CONFIG`.** With it, they refuse to run on the bundled
  example config. Without it, they warn on stderr.
- **`issue-token` refuses an erased buyer.** It exits with code 1 and issues no token.
- **`issue-token` and `revoke-token` read `dsr-state.json`.** If it is damaged or unreadable they stop,
  as the node already did. The guide explains what to do when a revocation is urgent.
- **`pseudonym` can be `null` in an export.** It is `null` when the node holds no key for the buyer.
  The export adds `status` with `in_config`, `restricted` and `erased`; the `suppress` result adds
  `already_erased` and `restriction_removed`.

### Fixed — an erased buyer no longer regains an identity

- **No new key after an erasure.** A call with a token of an erased buyer, `issue-token`,
  `revoke-token` or `export` created a new pseudonym key and wrote the plain `buyer_id` back to
  `pseudonym-keys.json`. Now none of them does. Rejected calls are recorded without the buyer; the
  caller still gets `AUTH_FAILED`.
- **`export` is read-only for keys.** It no longer creates a key for a buyer the node does not know.
- **A failed save no longer changes memory.** If `dsr-state.json` cannot be saved, a restriction, its
  removal or an erasure is not applied in memory either, so repeating it works.
- **The `suppress` message no longer promises irreversible anonymity.** It reports the local key only.
  The guide lists what an erasure does not reach.
- **Recovery guide.** `docs/PUBLISHER-DEPLOYMENT.md` explains how to restore lost restrictions and what
  to check before starting the node.

**Operators who erased a buyer with an earlier version:** if that buyer was exported, called the node
or had a token issued or revoked afterwards, a new key may exist. Stop the node and run `suppress`
again for each erased buyer in your record.

### Fixed — DSR restrictions no longer depend on the config

- **A restriction (Art. 18) is kept when the buyer is not in `entitlements.json`.** Before, loading
  `dsr-state.json` dropped it without a warning, and the next save removed it from the file: a
  `restrict`, `unrestrict` or `suppress` of another buyer, or the migration of the old format at
  boot or on any `dsr` command, `export` included. If the buyer came back to the config, the node
  served them. Restrictions already lost this way cannot be recovered from the ledger: compare
  `dsr-state.json` with your own record of requests and repeat the missing ones.
- **`unrestrict` and `suppress` work on a restricted buyer that is not in the config.** Both remove
  the plain id from `dsr-state.json`. `unrestrict` only lifts the restriction: access still depends
  on `entitlements.json`, and the command's message now says so.

### Fixed — verified start, shutdown anchor and recovery

- **Verified opening before any write.** The node and the operator commands (`issue-token`,
  `revoke-token`, `dsr`) read and verify the ledger, the anchor and the files the ledger proves must
  exist before writing any data or key file. They use the same `MCP_ANCHOR_SINK` destination. If
  that verification fails they exit with code 1 and leave the files as they were, except the owner
  lease.
  `issue-token` prints a token only after its audit record and local anchor are saved.
- **First start and interrupted initialization.** A volume confirmed new gets an `anchoring` event
  with `initialization: true` followed by the anchor. The first open writes no `restore` event. A
  start interrupted between the two completes on the next boot.
- **Boot and shutdown anchor.** The node does not listen until the boot anchor is saved and read
  back locally. On `SIGTERM` or `SIGINT` it anchors the head locally if it still owns the state,
  releases the lease and exits 0; if it has lost the lease it exits 1 without writing an anchor.
  After `SIGKILL` there is no closing anchor: entries after the last anchor are checked by replaying
  the chain, and the lease takes up to 20 s to become free.
- **Anchor and lease limits.** Saving the local anchor mirror does not confirm submission to a TSA
  or S3; pending records are retried at boot and on every anchor cycle. The node does not promise
  durability across a power cut. The lease is a file with a clock, not a distributed lock: one node
  per volume, on a filesystem that guarantees exclusive file creation. A process suspended for more
  than 20 s loses the lease and exits; the orchestrator must restart it.
- **`revoke-token` failure points.** If saving the denylist fails, the token is still valid after a
  restart. If the command fails after that, the token is revoked but its audit record is missing:
  fix the directory and run `revoke-token` again.
- **Recovery guide and key path.** `docs/PUBLISHER-DEPLOYMENT.md` has a new section, "When the node
  refuses to start", with the recovery table and what the node cannot detect. The key rotation
  steps now name the real file, `keys/node-rs256.private.jwk.json`.
- **Unsaved revocation.** An intent whose revocation could not be saved no longer gets a second
  terminal audit event on a later pass.

## [0.12.0] — per-buyer replay, granted families, hardening

Consolidates the changes since 0.11.1: replay detection scoped to the
authenticated buyer, family entitlement enforced on every family-taking tool, stricter input and
config formats, boot reconciliation of intents on ungranted families, updated MCP SDK, HTTP
admission limits and session caps, and hardening of secret files and Google calls. No new tools;
the buyer contract stays `0.2.0`.

### Breaking — operator config that booted before can now stop the boot

Check these files before you upgrade. Each rule fails the boot with a message that names the entry.

- **`catalog.json`**: every `family_id` must be 1-64 letters, digits, `.`, `_` or `-`, starting
  with a letter or digit. A buyer can only send ids in that format, so a family outside it was
  unreachable.
- **`forecast.json`** and **`gam.json` `periods`**: every period must be `YYYY-MM`, `Qn-YYYY` or
  `YYYY-Qn` with a year from 2000 to 2099.
- **`forecast.json`**: two seeds for the same family and period are refused, also when they spell
  the period differently (`Q4-2026` and `2026-Q4`). Before, the last one won silently.

To migrate, rename or remove the entries the boot message names, and restart.

### Breaking — HTTP clients and proxies

Before upgrading, check these changes against buyer clients, reverse proxies and existing
deployments:

- **One message per POST.** Send one JSON-RPC message per `POST /mcp`. Any JSON array (empty, one
  message or many) returns `400` with code `-32600` and nothing is dispatched. A body over `262144`
  bytes returns `413`; an empty body or invalid JSON returns `400` with `-32700`.
- **Origin.** A request without `Origin` is accepted. A present `Origin` on `/mcp` (any method) must
  match one of the exact HTTPS origins in `MCP_ALLOWED_ORIGINS` (comma-separated, empty by default)
  or the node returns `403`. The node sends no CORS headers.
- **Quotas.** The node allows 60 POST/min per client IP and 180 POST/min in total, in a fixed window,
  and returns `429` when either is spent. This is separate from the per-buyer, per-tool limits.
  Buyers behind one NAT share the per-IP quota. Rejection responses are generic and do not name the
  limit or its value; wait for the next minute window before retrying.
- **Sessions.** At most 32 sessions are open at once and `MCP_HTTP_MAX_SESSIONS_PER_IP` (`1`-`32`,
  default `8`) per IP; opening another returns `503`. A session with no POST for 600 s closes, and an
  open GET SSE does not keep it alive. An unknown or expired session id now returns `404` with
  `-32001` (was `400`); the client must run `initialize` again. A client that closes without an HTTP
  DELETE leaves its session occupied until it expires; in the TypeScript SDK, call
  `transport.terminateSession()` before `client.close()`. The example buyer client in
  `examples/buyer-client-ts` now ends its HTTP session in `close()`, so repeated runs do not exhaust
  the per-IP limit.
- **Trusted proxy.** `MCP_TRUSTED_PROXY` is one literal IP. Only when the connection comes from that
  IP does the node take the client IP from the last `X-Forwarded-For` value. Without it, every buyer
  behind a proxy shares the proxy's IP, and therefore its quota and sessions. Setting
  `MCP_TRUSTED_PROXY` without `MCP_ALLOWED_HOSTS` stops the boot.
- **Hosts and the Docker recipe.** A node bound to loopback accepts only loopback names and returns
  `421` for any other `Host`. Behind a proxy that forwards the public name, list that name in
  `MCP_ALLOWED_HOSTS` or the proxy's requests fail. The `deploy/` recipe now sets
  `MCP_ALLOWED_HOSTS` to `DOMAIN` and uses its own Docker network `edge` with a fixed IP for Caddy.
  To upgrade an existing installation, run `down` without `-v` (which would delete the keys and the
  audit ledger), then `up -d --build`.
- **Anchor backend in the Docker recipe.** `deploy/.env.example` used to set
  `MCP_ANCHOR_SINK=tsa` and now sets `file`. A `deploy/.env` copied from the old template keeps
  `tsa`, and the node does not boot if the container does not receive `MCP_TSA_URL`.
  `deploy/docker-compose.prod.yml` passes only `MCP_ANCHOR_SINK`, so adding `MCP_TSA_URL` to
  `deploy/.env` is not enough. Two options: set `file` and accept a local anchor, which is not
  independent evidence; or keep `tsa` and add `MCP_TSA_URL` with a second Compose file, as
  `deploy/README.md` explains. Anyone with a working TSA should keep its configuration and state.
  The boot failure existed before 0.12.0.

### Changed — for buyer agents

- Replay detection (SEC-GATE-3) runs after authentication, policy and the rate limit, keyed by the
  authenticated buyer. Another caller cannot spend your `client_request_id`; two buyers may use
  the same value.
- A call refused before it changed any state gives its `client_request_id` back, so you can retry
  it with the same value: an invalid argument such as a stale `price_ref`, a family outside your
  grant, a temporary `UNAVAILABLE`, or `RATE_LIMITED`. A call that wrote state keeps the value
  spent, so a retry cannot repeat the change.
- A retry still counts against the tool's rate limit. `create_intent` allows one call per buyer
  every 30 seconds, so a retry after a stale `price_ref` answers `RATE_LIMITED` until the window
  ends; after the window, retrying a spent value returns `INVALID_REQUEST`. That code has several
  causes (a spent value, a stale or mismatched `price_ref`, an unknown intent), so it does not show
  that an earlier call had any effect, nor that the publisher received it.
- A repeated `client_request_id` inside the rate window now answers `RATE_LIMITED` rather than
  `INVALID_REQUEST`.
- **Family entitlement.** `get_forecast`, `check_availability` and `create_intent` serve only
  families in the buyer's `catalog.json` grant; a family outside the grant gets the same answer as
  a family that does not exist, so a buyer cannot probe other families. The refusal is audited, and
  only a catalog family is recorded with its id. Every authenticated tool registers through
  `guardedTool`; a family input must be named `family_id` and is required exactly for
  family-scoped tools, or the boot fails.
- Every string input is bounded in the tool schema, and an out-of-format value is refused before
  any handler runs: `token` up to 8 KB of base64url characters, `client_request_id` 1-128 of
  `A-Z a-z 0-9 . _ : -`, `family_id` the 1-64 format above, `period` `YYYY-MM`, `Qn-YYYY` or
  `YYYY-Qn` (years 2000-2099), `intent_id` a UUID matched case-insensitively. A period is stored and
  answered in one spelling (`2026-10`, `Q4-2026`), and every source key uses that spelling.

### Changed — operators

- **Family grants and boot reconciliation.** Before upgrading, review `buyer_access` in
  `catalog.json`: `get_forecast`, `check_availability` and `create_intent` serve only families
  listed for the buyer, and a missing grant gets the same answer as an unknown family. At boot the
  node revokes each active intent whose buyer is no longer granted its family, prints the ids to
  stderr so you can retract them from the handoff destination, and audits each as `INTENT_REVOKED`
  with reason `family_not_entitled`. It skips this on the bundled demo catalog. It holds the
  intents of a buyer missing from `catalog.json`, which usually means a typo in a buyer key,
  unless `MCP_FORCE_INTENT_RECONCILE=1` (`1`, `true` or `yes`) is set. If the ledger cannot persist
  the revocations, the intents stay stored until a later boot.
- **Dependencies.** `@modelcontextprotocol/sdk` 1.30.0 → 1.32.3 and `zod` ^4.4.3 → ^4.6.7; the lock
  file is refreshed. No direct runtime dependency was added or removed. JSON-RPC batches (arrays of
  any length, including empty or one message) are refused by the node before the SDK, and tool
  arguments are capped at 16 elements (counted across nested objects and arrays) via
  `maxToolInputElements`.
- **Authentication audit.** `BUYER_AUTHENTICATION` is written only for a verified buyer identity
  (`allow`) or a revoked token whose signature verified (`deny`, without `buyer_id`). A missing,
  badly signed, expired, wrong-audience or subject-less token does not write to the ledger; it
  counts in `mcp_auth_failures_total{reason="token_invalid"}`. Whoever counted those events in the
  ledger must use the metric. Scope decisions and intent decisions (created, revoked, expired) of
  authenticated buyers remain audited; replay, rate-limit, price-mismatch and HTTP-transport
  refusals are only in metrics.
- **HTTP rejection metric.** `mcp_http_rejected_total{reason}` counts MCP requests refused by the
  node's admission controls before any tool runs, by reason: `host`, `origin`, `ip_quota`,
  `global_quota`, `body_too_large`, `parse_error`, `batch`, `no_session`, `session_not_found`,
  `session_limit`, `session_ip_limit`. It is a cumulative counter with no IP, origin, session or
  buyer label. It does not count malformed URLs, unknown routes, denied `/metrics` requests, errors
  answered by the MCP SDK or internal errors; bodies refused by Caddy never reach the node. Compute
  the per-minute rate in Prometheus, for example `rate(mcp_http_rejected_total[5m]) * 60`.

### Hardened

- The RS256 private key and the pseudonym HMAC key store are written with mode `0600` and
  tightened to `0600` on every load, so files left looser by an older version are fixed too; the
  key directory is created `0700` and the Docker image creates `data/` and `keys/` with `0700`. A
  failure to change a mode is reported to stderr, not fatal.
- OAuth token exchanges and GAM SOAP calls end on a 60 s deadline instead of waiting on a hung
  endpoint.

### Limits and scope

- No new MCP tools; the buyer contract stays `0.2.0`. Forecasts, list prices and disclosure rules
  are unchanged.
- Family entitlement covers the authenticated family-taking tools; `discover_products` continues
  to list only the buyer's granted families. Intent reconciliation runs at boot, not on catalog
  changes while the node is running.
- HTTP quotas, sessions, replay and rate-limit state are in memory per process; the
  single-instance constraint is unchanged. One IP can hold up to 8 of the 32 sessions, and three
  IPs can exhaust the 180 POST/min global quota. IPv6 addresses are counted one by one; there is
  no prefix grouping.

## [0.11.1] — 2026-09-30 — a node that restarts

### Fixed — a node that served traffic could not restart (`head_hash_mismatch`)

- **Incident root cause:** startup verification required the latest anchor to equal the CURRENT
  ledger head. Anchoring runs at boot (followed by an `ANCHORING` event, so the head moves past the
  anchor at once) and then every 60 min, so any audited activity after the last anchor made the
  next boot — graceful restart or crash — fail `head_hash_mismatch`. With `restart: unless-stopped`
  the container crash-looped. Operator CLIs that anchor the exact head masked it in tests and in
  `pilot.sh`.
- **Fix:** the anchor pins a **prefix** of the chain. Boot verifies that the entry at the anchored
  seq still carries the anchored hash (`anchored_prefix_mismatch` if history was rewritten,
  `anchored_entry_missing` if the chain was truncated below the anchor), then replays the whole
  chain including the unanchored tail. The tail is the exposure window the 60-min cadence already
  accepts. `AuditLedger.hashAt(seq)` supports the check (rotation-aware).
- **Canon:** amends how decision-package §2.3 ("head-hash-first, then full replay") is applied —
  the anchor is compared against the entry it anchored, not the current head. Signed by the owner
  2026-09-30.
- Regression: `tests/restart-after-traffic.test.ts` and the end-to-end restart in
  `tests/owner-lease-e2e.test.ts` (fails under the previous rule).

### Fixed — operator commands against a running node lost writes or bricked the next boot

- **Incident:** minting a buyer token against a live node — the procedure `deploy/README.md`
  documented (`docker compose exec … issue-buyer-token`) — lost the `token_issuance` audit event
  (the node rewrote the ledger from memory) and left an orphan anchor, so the next boot failed
  `head_hash_mismatch`; with `restart: unless-stopped` the container crash-looped. The command
  could not even run in the image (no `scripts/`, no `tsx`).
- **Same root cause, found while fixing:** every file-backed store is loaded once and rewritten
  from memory, so a second writer is ignored or overwritten. A `revoke-token` was not enforced by a
  live node until restart; a DSR `restrict` (Art. 18) was not enforced; a DSR `suppress` (Art. 17)
  could be undone by the node's next save (re-persisting the shredded pseudonym key and purged
  intents). Pinned in `tests/state-ownership-hazard.test.ts`.
- **Fix — single state owner.** The node takes an owner lease on its data directory at boot
  (O_EXCL file + heartbeat, taken over automatically 20 s after a crash) and releases it on
  SIGTERM/SIGINT. Operator commands take the same lease and are **refused with exit code 3** while
  the node runs; a second node on the same volume refuses to boot. A lease left by a crashed
  predecessor with the node's own pid (container restart: pid 1, same hostname) is taken over at
  once, so recovery after SIGKILL takes seconds. End-to-end regression in
  `tests/owner-lease-e2e.test.ts`.
- **New `gam-seller-admin` bin** (`issue-token`, `revoke-token`, `dsr …`), compiled into `dist/`
  and on PATH in the image. `gam-seller-dsr` stays (now lease-guarded); `scripts/*.ts` are dev
  wrappers over the same code. Procedure: stop → `docker compose run --rm --no-deps seller-mcp-node
  gam-seller-admin issue-token <buyer_id>` → start.
- **Container:** SIGTERM is now handled (node as PID 1 ignored it, so `docker stop` waited out its
  timeout); healthcheck on `/health` requiring `persistence_healthy`; build context excludes `.git`,
  env files, key material and operator config (`gam.json`, `forecast.json`).

## [0.11.0] — 2026-09-29 — availability a buyer can act on

### `check_availability` — an answer a buyer can act on

- **New tool** (`family_id`, `period`, `impressions`): answers `available`, `partial` (up to
  `deliverable_up_to`) or `unavailable`, with `as_of` and `valid_for_seconds`. Served from the same
  forecast source as `get_forecast` (live GAM snapshot, seeded or synthetic); no outbound call on
  the request path. `get_forecast` and its Low/Mid/High buckets stay for compatibility.
- **Real volumes.** `deliverable_up_to` is the forecast rounded down to 2 significant figures by
  default (2,784,312 → 2,700,000): honest about forecast precision, never more than GAM forecasts.
  Buyers with access get the figure a sales rep would give them; buckets were a minimization choice
  that treated the entitled buyer as an adversary, and that premise is retired.
- **Publisher options** (`disclosure` block in `gam.json` / `forecast.json`): `significant_figures`,
  `haircut` (safety margin), `min_quantity`, or a coarser `ladder` (e.g. 1-2-5) for a publisher that
  prefers to show less. Fail-closed parsing.
- **What stays protected:** other buyers' bookings (matched/possible/reserved units are never used),
  floors, deals and audience data; the ledger records the decision, not volumes.
- **Product-shaped forecasts:** `gam.json` families accept `priority` (6–10), sent on the
  prospective line item, because GAM availability is conditioned on it.
- **Viewable impressions:** `viewable_up_to`, from the viewable forecast GAM returns alongside the
  total (rounded the same way); `null` when the source does not forecast it.
- **Alternatives:** when the volume does not fit, up to 3 family × period pairs where it does —
  same family first, then other families the buyer is entitled to — from the same snapshot.
- **Media kit in `discover_products`:** optional `formats`, `channel` and `properties` per family in
  `catalog.json`; with `gam.json`, formats and channel are filled from the forecast targeting.
  Validated at load (malformed values stop the boot).

## [0.10.0] — 2026-09-29 — live GAM forecast

### Live Google Ad Manager forecast (#4, #115)

- **`GamForecastSource` is real.** Opt-in via `config/gam.json` (template:
  `config/examples/pilot-publisher/gam.sample.json`): network code, service-account key path
  (`GAM_SA_KEY_PATH` wins) and, per catalog family, its GAM targeting — sizes, environment
  (`BROWSER` / `VIDEO_PLAYER`) and optional ad units. Without the file nothing changes.
  Precedence: `gam.json` > `forecast.json` > synthetic.
- **Snapshot model.** The node calls `ForecastService.getAvailabilityForecast` for every configured
  family × period at boot and every 30 minutes, and answers buyers from that snapshot. A buyer
  request never makes an outbound call, so buyers cannot generate load on the publisher's GAM.
  A pair whose last good value is older than 90 minutes is withheld.
- **Read-only by construction.** Forecasts use prospective line items that are never saved —
  nothing in GAM is created, modified or reserved. Only `availableUnits` is kept, reduced to a
  Low/Mid/High bucket; raw availability never reaches buyers or the ledger.
- **No new dependencies.** Service-account OAuth uses `jose`; the two SOAP operations are built by
  hand (Google ships no Node client), following the XSD element order of the official client.
  Video line items carry `requestPlatformTargeting` and `videoMaxDuration`, which GAM requires.
- **Scope, honestly:** forecast only. Catalog families are still mapped to GAM targeting by hand,
  prices stay static list prices, and the adapter has been validated against one GAM network.

### Buyer-facing changes

- **`synthetic` can now be `false`.** It is derived from the forecast source: `false` only for the
  live GAM snapshot, `true` for synthetic and seeded data as before. Buyers that treated it as a
  constant should read it.
- **`get_forecast` errors.** On a live-GAM node, a family or period outside the snapshot returns
  `NOT_FOUND`; a snapshot not loaded yet or out of date returns `UNAVAILABLE`. Any other forecast
  error returns the generic `INTERNAL_ERROR` — previously an unexpected error message thrown by a
  source could be echoed to the buyer by the MCP SDK.

### Operators

- **Egress surface:** `src/gam/auth.ts` and `src/gam/soap.ts` are declared (Google OAuth + Ad
  Manager SOAP, boot and refresh cycle only), pinned by `tests/egress-surface.test.ts`.
- **Boot log:** `[forecast] GAM initial snapshot: N ok, M failed, K skipped`, with the GAM fault per
  failed pair. Refresh failures never stop the node.
- **Metrics:** new `unavailable` outcome on the tool-outcome counter.
- **WSL2:** if the log shows `fetch failed (ETIMEDOUT)`, start with
  `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000`.

## [0.9.0] — 2026-09-29 — disclosure gate, idempotency by default, real-inventory pilot enablement

### ⚠️ Breaking: idempotency key required by default

- **`client_request_id` is now required on every authenticated call** (SEC-GATE-3, #82). Until
  now it was optional unless the operator set `MCP_REQUIRE_IDEMPOTENCY_KEY=1`, so the default
  deployment let a request bypass replay detection simply by omitting the key. The gate is now
  on by default; a call without the key gets the generic `INVALID_REQUEST`. Operators with legacy
  clients can explicitly opt out with `MCP_REQUIRE_IDEMPOTENCY_KEY=0|false|no|off`.
- **Example buyer client** (`examples/buyer-client-ts`) now sends a fresh UUID per call when the
  caller supplies none, so it works against the new default unchanged. The buyer guide examples
  carry the key on every call.

### Disclosure gate — what a tool may return

- **The surface denylist was a label check, not a payload check.** Each tool declares an allowed
  surface label when it is registered; the policy engine denies denylisted labels, but never looked
  at what the handler returned. A tool registered under an allowed label could therefore return
  internal fields (GAM ids, floors, deal refs) — only per-handler projection stopped that. The
  README and design principles claimed "adding a new tool cannot bypass this", which overstated it.
  Flagged by an external review; confirmed in code.
- **Now structural.** `guardedTool` requires a strict disclosure schema per tool
  (`src/policy/disclosure.ts`) and validates every response before it leaves the node (errors
  against the safe error envelope). Any undeclared field, at any depth, withholds the response and
  returns a generic `INTERNAL_ERROR`; the operator sees `mcp_disclosure_rejected_total{tool}` and a
  stderr line naming the tool (never the payload). A new authenticated tool cannot be registered
  without a schema. Pinned by `tests/disclosure-gate.test.ts`, including a forecast engine that
  leaks a field through `get_forecast`'s result spread.
- README, `docs/DESIGN-PRINCIPLES.md` and `docs/ARCHITECTURE.md` now describe the two gates
  separately: the denylist decides who may call a tool; the disclosure gate decides what it may
  return.

### Real-inventory pilot enablement

Two config-driven seams that let a pilot run on a publisher's real inventory shape **without** a
live GAM connection (the ForecastService adapter stays a stub pending a service account). No new
MCP tools; the audience-blind, no-egress-on-the-request-path, no-ad-server-writes posture is unchanged.

### Seeded forecast source

- **`config/forecast.json` (opt-in).** A `SeededForecastSource` seeds Low/Mid/High buckets from
  operator-provided numbers — a one-time GAM report export, mapped through configurable
  `thresholds`, or literal buckets. Absent → the deterministic synthetic source (unchanged v1
  behavior); present-but-malformed → fail-closed (refuses to boot). Resolves the long-standing
  bucket-threshold placeholder (blocker #6) with the publisher's own figures.
- **Honesty invariant preserved.** Seeding makes buckets realistic but `ForecastEngine` still
  labels every result `synthetic: true` — pre-loaded data is not a live avail. No live-GAM claim
  is introduced (README ↔ code parity stays green).

### Intent handoff sink

- **`MCP_INTENT_HANDOFF=file` (opt-in).** Closes the loop: a committed intent is delivered to the
  publisher's classic sales rails as a JSONL drop (`FileHandoffSink`), which an operator-owned
  forwarder tails. Default is `NullHandoffSink` (no delivery; `create_intent` unchanged).
- **No egress on the request path.** The handoff makes no outbound call — a URL value is refused
  with a pointer to the file drop. Delivery is fire-and-forget off the request path: a slow/failing sink
  never delays or fails the buyer's commit (the ledger is the record of record); failures surface
  on `mcp_intent_handoff_total{outcome="failed"}` and stderr, never swallowed.

### Egress claims aligned with the external audit anchors

- **Public contract corrected.** The README and deployment guide claimed the node makes "no
  outbound calls (SSRF/egress deny-all)", while the TSA (#94) and S3 (#95) anchor backends make
  operator-configured outbound connections. The contract now reads: buyer request handling makes
  no outbound network calls; the only egress is the operator-opted audit anchor, outside the
  request path. Disclosure (what may appear in buyer responses) and network egress (which external
  systems the process may reach) are now named separately.
- **Honest guardrail.** The static grep for the text `fetch(` passed while the TSA backend POSTed
  through an injected fetch reference. It is replaced by `tests/egress-surface.test.ts`: network
  capabilities (global fetch, network modules, non-literal dynamic imports) may live only in the
  declared modules; anchor backends are reachable only via the operator-config resolver, never
  from `buildServer`; no buyer-facing tool accepts a destination-like argument. A new outbound
  capability fails CI until it is declared on purpose.

### Documentation drift corrected

- **`docs/ARCHITECTURE.md` re-synced with the code.** It still described three tools, an optional
  token ("if a token is present"), code-fixture entitlements and a single anchor file. It now
  covers the five tools behind the shared `guardedTool` gate, token-mandatory identity
  (`token.sub`), `entitlements.json`, synthetic/seeded forecast sources, the intent store and
  handoff sink, the selectable anchor sinks, and which work runs in background cycles rather than
  in the buyer request path.
- **"Read-only" wording retired.** Since v0.5 the node has one write — the buyer's own soft
  commitment — so the package/registry description and the design principle now say what is
  actually true: no ad-server writes.

## [0.1.0] — 2026-07-22

First tagged release. Everything below was developed iteratively and is now stable enough
to version.

### Core request pipeline

- **MCP server skeleton + Default-Deny policy engine.** Three tools (`well_known_capabilities`,
  `discover_products`, `get_forecast`) behind a fixed allow/deny surface list. A bug in any
  gate fails closed, not open.
- **RS256 identity layer.** Token issuance and validation, fail-closed revocation denylist,
  persistent key pair across restarts (tokens survive a reboot).
- **Signed well-known capability document.** RS256-signed trust anchor served at the canonical
  `/.well-known/seller-mcp-capabilities` route; cacheable (max-age=3600).
- **Replay detection (SEC-GATE-3).** Optional `client_request_id` deduplication before auth,
  so a replayed request never reaches token validation.

### Audit and data protection

- **Hash-chained audit ledger.** Append-only, pseudonymized (HMAC-SHA256 buyer IDs), with
  periodic external head-hash anchoring. Tamper-evident rather than just append-only.
- **GDPR/consent hardening.** Data-subject-rights toolkit (export, restrict, erase — Art.
  15/17/18/20). Deployment-level legal configuration (DSR contact, retention window) that
  must be valid for the node to start.

### Inventory and pricing

- **Synthetic catalog + per-buyer access grants.** Product family discovery driven by
  `config/catalog.json`; buyers see only families they're entitled to.
- **Firm list price surface (SEC-GATE-13 bisturí).** `pricing_options` attached to
  discovered families when a non-expired price exists in `config/pricing.json`. Fail-closed
  on missing or stale `valid_until` — an expired price is never served.
- **Bucketized forecast.** Low / Mid / High availability per family and period. Currently
  synthetic; GAM ForecastService adapter seam in place.
- **Per-buyer rate limiting.** N=1 / T=30s, configurable.

### Transport and deployment

- **HTTP transport.** StreamableHTTP on 127.0.0.1:3900 alongside the default stdio transport.
- **Docker packaging.** Multi-stage build, non-root runtime, healthcheck, persistent volumes
  for keys and audit data.
- **Worked publisher example.** `config/examples/pilot-publisher/` — swap three JSON files
  to deploy for a different publisher with no code changes.

### Testing

- Unit tests for all modules (policy, pricing, identity, audit, catalog, forecast, DSR).
- Integration tests over real in-memory MCP transports.
- HTTP transport tests over an ephemeral-port server.
- End-to-end buyer-agent session tests (D9).
- External Python interop probe — exercises the HTTP transport with no shared Node.js code.
- CI via GitHub Actions on every push.

### Community

- CONTRIBUTING.md, SECURITY.md, CODE_OF_CONDUCT.md.
- Issue templates: bug report, feature request, publisher integration.
- PR template with security-impact checklist.
- docs/BUYER-AGENT-GUIDE.md and docs/PUBLISHER-DEPLOYMENT.md.

## Unreleased

- Nothing yet.

## [0.2.0] — 2026-07-27

Second release. The theme is **making the privacy posture real at runtime**: the retention and
minimization commitments the node advertises in its well-known document are now enforced
automatically, not merely documented. Plus observability and a source-agnostic forecast core.

### Data protection and GDPR

- **Automatic ledger retention (A3).** The hot → archive → purge lifecycle is now enforced on a
  schedule (startup catch-up + periodic tick), not just defined. Previously `rotate()`/`purge()`
  existed but were never called, so the audit ledger grew without bound. Head-hash anchors still
  survive purge indefinitely — a hash without its ledger is not personal data.
- **Pseudonym keystore retention (crypto-shred by inactivity).** The per-buyer pseudonym keys —
  the one place a raw `buyer_id` still persisted in clear — now expire on the same A3 horizon. An
  inactive buyer's key is destroyed, making its ledger entries irreversibly anonymous without
  breaking the hash-chain; a re-appearing buyer gets a fresh, unlinkable key. The keystore gains a
  `last_used_at` stamp and migrates the previous on-disk format transparently.

### Observability

- **Prometheus metrics endpoint.** `/metrics` exposes request, auth, and policy counters for
  scraping.

### Forecast

- **Source-agnostic forecast engine.** `ForecastEngine` now takes an injectable `ForecastSource`.
  The default `SyntheticForecastSource` preserves the deterministic bucketing; a `GamForecastSource`
  stub is present but throws until a real GAM credential is authorized — so the `synthetic: true`
  invariant stays honest by construction.

### Dependencies and toolchain

- jose 5 → 6 (migrated off the removed `KeyLike` type to the global `CryptoKey`, and generate
  extractable RS256 keys so JWK persistence keeps working), zod 3 → 4, @types/node 18 → 26.
- GitHub Actions bumped: checkout v7, setup-node v7, setup-python v7. Dependabot configured for
  weekly npm + Actions updates.
- Repo hygiene: package.json metadata, `.nvmrc` (Node 22), `.editorconfig`.

### Testing

- Added integration coverage that `pricing_options` is absent when every configured price is expired.

## [0.3.0] — 2026-07-28

Third release. The theme is **making data-subject rights enforceable across restarts, not
just implementable**: an Art. 17 erasure or an Art. 18 restriction now survives a process
restart and a later config redeploy — plus a typed buyer client so integrators have a worked
starting point.

### Data protection and GDPR

- **Persistent DSR overlay.** Erasures (Art. 17) and restrictions (Art. 18) are now recorded in
  a durable overlay, kept deliberately separate from `config/entitlements.json` so a config
  redeploy can never silently re-grant an erased buyer or lift a restriction. The overlay is
  re-applied on boot and **fails closed on a corrupt file** — the node refuses to start rather
  than silently re-expose an erased buyer. Previously restrict/reinstate/erase mutated an
  in-memory map that died with the process, so a right exercised via the CLI evaporated on the
  next restart.
- **Operable DSR CLI on real state.** `scripts/dsr.ts` exposes `export`, `restrict`,
  `unrestrict`, and `suppress` (Art. 15/20, 18, 17), reading the real `config/entitlements.json`
  and persisting every mutation to the overlay — so `export` reflects a buyer's actual grants and
  each action survives a restart. `suppress` crypto-shreds the buyer's pseudonym key and reports
  how many ledger entries become irreversibly anonymous.
- **Hardened DSR persistence path.** Pre-release audit fixes: the entitlement erasure is persisted
  to the durable overlay *before* the pseudonym key is shredded (crash-safe ordering), and
  affected-entry counts are taken while the pseudonym is still computable.

### Examples

- **Typed TypeScript buyer client + quickstart.** `examples/buyer-client-ts/` — a worked, typed
  client and demo showing how a buyer agent connects over the transport and calls the read-only
  tools. Seed of the buyer SDK.

## [0.4.0] — 2026-07-29

Fourth release. The theme is **identity — closing the impersonation hole**: a buyer's
identity is now bound to its bearer token and can no longer be asserted as free input. This
is the first of the two Tier-0 "engine" blockers; the second — a minimal commitment
primitive (`create_intent`) — is re-sequenced to **v0.5** because it needs an owner allowlist
amendment (new `INTENT` surface) before it can land.

### Identity — buyer→node binding (BREAKING)

- **Buyer identity is now derived from the token, never from input.** `discover_products` and
  `get_forecast` no longer accept a `buyer_id` argument; the request's identity is the `sub` of
  a validated buyer bearer token (`aud=seller-mcp-node`). This closes the pre-v0.4 impersonation
  hole where the token was optional and `buyer_id` arrived as free input, so any caller could act
  as any buyer. **Breaking:** the buyer contract version moves `0.1.0 → 0.2.0`.
- **A dedicated buyer audience axis.** The validator guarding buyer surfaces accepts only buyer
  tokens (`aud=seller-mcp-node`), separate from the Domain-2 node↔adapter axis — a Domain-2 token
  is rejected on a buyer surface.
- **Token issuance and revocation CLIs.** `scripts/issue-buyer-token.ts <buyer_id>` mints a buyer
  token signed with the node's persistent key; `scripts/revoke-token.ts <token>` adds its `jti` to
  the durable denylist (which prevails over a valid signature).
- **`require_auth` enforcement (fail-closed).** New deployment flag, defaults to `true`. Because
  identity is derived solely from the token, there is no anonymous path — a deployment that sets
  `require_auth:false` refuses to boot rather than pretend to honor it.
- **Example buyer client + guide updated** to the token-only contract (identity via `token`, no
  `buyer_id`).

## [0.5.0] — 2026-07-29

Fifth release. The theme is **commitment — the engine reaches B**: an authenticated buyer can
now turn a firm offer into a recorded, per-buyer commitment. This closes the second and last
Tier-0 "engine" blocker. With identity (v0.4) and commitment (this release) in place, the core
seller-agent loop — authenticate → discover with price → commit — no longer has a broken part.

### Commitment primitive — `create_intent`

- **New `create_intent` tool.** An authenticated buyer registers a firm intent over a product
  family at its current firm price, with a TTL. It is **not** a GAM order nor a real inventory
  hold (`SOFT_LOCK_*` stays deferred to the future GAM tier) — it is the A′-compatible handoff
  artifact the classic direct-deal rails pick up. Zero GAM. Additive: existing tools are
  unchanged, so the buyer contract version stays `0.2.0`.
- **Identity from the token only.** Like the read tools, the committing buyer is the `sub` of a
  validated buyer token; there is no `buyer_id` input to spoof.
- **Fail-closed on a stale offer.** The intent is refused (generic `INVALID_REQUEST`) if the
  firm price is unknown, expired, or does not match the buyer's `price_ref` — a commitment is
  never recorded over a stale or misquoted offer, and neither the real price nor the family's
  existence leaks.
- **Per-buyer, never cross-buyer.** Intents are write-your-own and read-your-own; a buyer can
  never read or affect another buyer's intent (`cross_buyer_state` stays denied). The intent's
  TTL is capped at the firm price's own validity.
- **Auditable and minimized.** A valid commitment emits the already-ratified `INTENT_CREATED`
  event; the payload carries no exact price and the ledger pseudonymizes the buyer.
- **Idempotent writes.** A replayed `client_request_id` never records a second commitment.
- **Governance.** The new `INTENT` surface was added to the adapter-boundary allowlist by a
  ratified amendment (owner+security, 2026-07-29); the denylist is unchanged and still prevails.

## [0.6.0] — 2026-07-30

Sixth release. The theme is **enforcement hardening**: with both Tier-0 engine blockers closed
(v0.4 identity, v0.5 commitment), this pass tightens the guarantees around the loop — closing an
anti-abuse gap, making no-leak structural, giving security acts an audit trail, and removing two
ways persistence could fail silently or fail open. No new buyer-facing tools; the contract stays
`0.2.0`.

### Anti-abuse

- **`create_intent` is now rate-limited per buyer (N=1/T=30s)**, like `discover_products` and
  `get_forecast`. It is the only write surface and previously had no throttle, so a buyer could
  flood the commitment store with distinct requests. Checked after policy, before any write.

### No-leak (structural)

- **Discovery output guard.** `discover_products` no longer spreads the raw catalog object; a
  projection copies only the buyer-facing whitelist by name and forces the reserved Pilar 3
  fields to null. A sensitive key mis-added to `catalog.json` (an internal floor, a GAM
  line-item id, a deal ref) can no longer reach a buyer — the no-leak guarantee is now
  structural rather than dependent on config-editing discipline.

### Auditability

- **Token issuance and revocation are audited.** The issue/revoke CLIs previously populated the
  keystore/denylist with no ledger event, leaving revocation — a security-critical act —
  untraceable. Both now emit the ratified `TOKEN_ISSUANCE`/`TOKEN_REVOCATION` events (token never
  logged; buyer pseudonymized; correlatable by `jti`).

### Persistence integrity

- **Store paths are CWD-independent.** The `data/` and `keys/` locations resolve relative to the
  module (via `import.meta.url`), not the launch directory, so starting the server from another
  directory can no longer fail open to a fresh empty state. Optional `MCP_DATA_DIR`/`MCP_KEYS_DIR`
  overrides for deployment.
- **Ledger write failures are surfaced, not swallowed.** A failed disk write used to be a benign
  `WARNING`; it now flips a persistence-health flag (`isPersistenceHealthy()`) and logs at `ERROR`
  with the cause — a lost audit entry on a tamper-evident ledger is no longer invisible.

## [0.7.0] — 2026-07-30

Seventh release. The theme is **the intent lifecycle**: a commitment can now end — it expires
when its TTL lapses, or the buyer revokes it. This closes the loop opened in v0.5 and wires the
last two ratified `INTENT_*` audit classes. Additive; the buyer contract stays `0.2.0`.

### Commitment lifecycle

- **`revoke_intent` tool.** A buyer revokes one of its own active intents by id. It lives inside
  the already-ratified `INTENT` surface (affecting your own state), so no new governance act is
  needed. Revoking an intent that is unknown, another buyer's, already terminal, or lapsed returns
  the same generic `INVALID_REQUEST` — a buyer can never probe or affect another buyer's intent.
  A valid revoke emits the ratified `INTENT_REVOKED` (buyer pseudonymized, payload minimized).
- **TTL is now enforced.** `create_intent` recorded an `expires_at` but nothing acted on it. A
  background sweep ages out intents past their TTL, emitting `INTENT_EXPIRED` for each. An expired
  or revoked intent is evicted — the ledger event is the durable record.

## [0.8.0] — 2026-07-30

Eighth release. The theme is **operability** — the first slice of getting the node into a real
pilot. It adds a health endpoint and firms up the deployment profile; no buyer-facing surface
changes, contract stays `0.2.0`.

### Health & operability

- **`GET /health`.** A non-sensitive readiness snapshot — `{ status, version, persistence_healthy }`
  — for load balancers, orchestrators, and uptime checks. Public by design (an off-host probe must
  reach it), carrying only the node version and an aggregate durability signal; never buyer data or
  counts (so, unlike `/metrics`, it is safe off-loopback). It always returns `200` while the process
  can answer; `status:"degraded"` surfaces the ledger durability flag (v0.6) — a failed audit write
  while the node keeps serving, something to alert on rather than a reason to drop traffic.
- **Deployment profile.** The guide documents `/health` and the loopback-only `/metrics`, the
  `MCP_DATA_DIR` / `MCP_KEYS_DIR` overrides for persistent volumes, and makes the single-instance
  constraint explicit (the rate limiter, replay guard, and intent store are in-memory per process).

## [0.8.1] — 2026-08-05

Patch release. The theme is **installability** — making the published package actually runnable
by anyone who discovers it. No buyer-facing surface changes, contract stays `0.2.0`.

### Distribution

- **Runs out of the box (demo mode).** `npx gam-seller-mcp-node` with no config previously
  crashed: the tarball shipped no `config/*.json` and the loaders fail-close on a missing file.
  The package now bundles a `pilot-publisher` example and, when no operator config is found,
  boots on it — announced on stderr as a demo — instead of failing. A real deployment points
  `MCP_CONFIG_DIR` at its own config directory. **Invalid** config still fails closed; only
  **absent** config drops to the demo.
- **npm badges.** README now shows npm version and monthly-downloads badges.

## [0.8.2] — 2026-08-05

Patch release. Fixes a launch bug in 0.8.1: the server never started when run through
its bin (the intended `npx` path). Contract stays `0.2.0`.

### Fixed

- **`npx gam-seller-mcp-node` now actually starts.** The "run only when executed directly"
  guard compared `import.meta.url` to `process.argv[1]` by string. Launched via the package
  bin, `argv[1]` is the `node_modules/.bin` symlink, not the real `dist/server.js`, so the
  comparison failed, `main()` never ran, and the process exited 0 in silence. The check now
  resolves symlinks on both sides (`realpathSync`) via a small `isEntrypoint` helper, covered
  by a regression test that reproduces the symlinked-bin invocation.

## [0.8.3] — 2026-08-05

Patch release. Makes the demo immediately usable and prepares the package for the official
MCP Registry. Contract stays `0.2.0`.

### Added

- **One-paste demo.** In demo mode the node now mints and prints a real, signed buyer token
  for the example buyer (who has catalog access) on startup. Buyer surfaces still require a
  token — there is no anonymous path, even in demo — but you no longer have to issue one:
  copy the printed token, pass it as `token`, and `discover_products` / `get_forecast`
  return the example families, prices and forecasts on the first call.
- **`mcpName` metadata** (`io.github.juan-sibbo/gam-seller-mcp-node`) so the package can be
  published to the official MCP Registry.

## [0.8.4] — 2026-08-21

Patch release. Hardens the HTTP transport against unbounded request bodies. Contract stays `0.2.0`.

### Hardened

- **Request-body size cap on `POST /mcp` (backpressure / OOM guard).** The HTTP transport
  buffered the entire request body in memory before parsing, so a single large POST could drive
  the process to OOM — an unbounded-body vector on the shipped `--http` surface. Bodies are now
  rejected with `413` the instant they cross `MAX_REQUEST_BODY_BYTES` (256 KiB), enforced while
  streaming so the guard also holds for chunked bodies with no (or a spoofed) `Content-Length`.
  The `413` is generic and does not disclose the cap value (soap-fault-redaction §2). MCP
  JSON-RPC calls are small, so valid buyer traffic is unaffected.

## [0.8.5] — 2026-08-22

Patch release. Batches the governance + durability work merged since 0.8.4: a structural scope
gate, per-store durability health, a shippable DSR CLI, a rate limit on the last unthrottled
surface, and durable ledger rotation state. Contract stays `0.2.0`.

### Added

- **`gam-seller-dsr` CLI bin (#78).** The DSR toolkit ships as an installable binary, so an
  operator can run Art. 15/17/18/20 data-subject requests without a checkout (DRIFT-REPORT D6).

### Changed

- **Structural scope gate via a `guardedTool` wrapper (#72, C-02).** Every authenticated tool now
  runs through one uniform prologue — replay → token auth → policy (default-deny) → per-surface
  rate limit — so a newly registered surface cannot bypass the gate by omission. The guarantee is
  by construction, not convention.
- **Durability health surfaced in every store (#77, #51).** A failed disk write in any file-backed
  store (denylist, intents, pseudonyms, anchor, retention) now flips an observable durability flag
  aggregated at `/health`, instead of a silent per-store warning — matching the ledger's E1 signal.

### Hardened

- **`revoke_intent` is now rate-limited (#80, C-13).** The one authenticated surface that lacked a
  throttle now has one, on a deliberately shorter window (2s) than `create_intent` so a buyer can
  still withdraw several of their own intents in succession. Every authenticated surface is now
  throttled — pinned by a cross-surface test that fails if a new tool is wired without a limiter.
- **Rotation state now survives a restart (ledger on-disk format → v1) (#90, C-07).** The ledger
  persisted only its entries, not the rotation cursor (`base_seq` + `carry_prev_hash`) that the
  automatic retention rotation advances. After a rotation, a restart reloaded the chain with
  `carry_prev_hash=""`, so `replayVerify` reported a false `chain_break` and the fail-closed startup
  integrity check refused to boot — a legitimate, rotated ledger would self-report as tampered. The
  on-disk format is now a versioned wrapper `{ schema_version, base_seq, carry_prev_hash, entries }`
  that restores the rotation cursor; legacy bare-array ledgers are migrated transparently on load.
  Pinned by a rotate → persist → reload → `replayVerify` test.

## [0.8.13] — 2026-08-24

Patch release. Removes the raw `buyer_id` retained after an Art. 17 erasure. Contract stays `0.2.0`.

### Hardened

- **DSR suppression list stores a hash, not the raw `buyer_id` (issue #83).** The persistent DSR
  overlay recorded an Art. 17 erasure by keeping the buyer's raw id in a `suppressed` list — so the
  identity the erasure was meant to forget survived at rest. Enforcing "stay erased" only needs to
  *recognise* the same id if it reappears, not retain it: `suppressed` now stores a one-way SHA-256
  hash of the `buyer_id`, and the entitlement check hashes the incoming id to match. The hash is
  stable (independent of the shreddable per-buyer ledger pseudonym, so it survives the crypto-shred)
  and deterministic (a re-appearing erased buyer is still denied). A legacy overlay (raw ids) is
  migrated to hashes transparently on first load (on-disk `schema_version: 1`). `restricted`
  (Art. 18) stays the raw id by design — a restriction is a reversible limitation, and reinstating
  the specific grant requires knowing who is restricted.

## [0.8.12] — 2026-08-24

Patch release. Closes the SEC-GATE-3 bypass-by-omission. Contract stays `0.2.0`.

### Added

- **`MCP_REQUIRE_IDEMPOTENCY_KEY` — mandatory replay key in production (issue #82).**
  `client_request_id` drives SEC-GATE-3 (replay detection) but is optional by default, so a
  request that simply omits it bypasses replay detection entirely. When this flag is set, an
  authenticated request WITHOUT a `client_request_id` is rejected (generic `INVALID_REQUEST`, no
  disclosure) on **every** authenticated surface — the replay gate can no longer be bypassed by
  omission. Off by default for back-compat; a real deployment opts in, same fail-closed posture as
  `MCP_REQUIRE_OPERATOR_CONFIG`.

## [0.8.11] — 2026-08-23

Patch release. Two guardrails against misconfiguration and documentation drift. Contract stays `0.2.0`.

### Added

- **`MCP_REQUIRE_OPERATOR_CONFIG` — atomic deploy boundary (C-02).** With no operator config the
  node falls back to the bundled pilot-publisher example ("demo mode") — right for `npx`/dev, but a
  real deployment must never serve example entitlements (real access to demo families) unknowingly.
  When this flag is set, **any** fall back to the demo example is a **fatal boot error** naming the
  offending files — refusing to start beats serving demo config in production. Off by default, so
  the one-paste demo is unaffected. Fixes the runtime half of the "atomic deploy boundary" the demo
  mode already announced but did not enforce.
- **README ↔ code parity check in CI (C-27).** A test (`tests/readme-claims.test.ts`, part of the
  existing CI run) pins the specific drift classes this project actually hit, so a refutable README
  claim fails the build instead of a reader noticing weeks later: every repo path referenced in the
  README must exist; the documented MCP tool set must equal what `server.ts` registers (both
  directions); the anchor WORM backends the README claims (`tsa`/`s3` via `MCP_ANCHOR_SINK`) must be
  backed by real code; and the README must not claim a live GAM connection while the adapter is a
  stub. Guards the credential in **both** directions — over- and under-claiming.

## [0.8.10] — 2026-08-23

Patch release. Adds the second external WORM backend for the anchor — S3 Object Lock — so a
deployment now has two write-once options, chosen by config. Contract stays `0.2.0`.

### Added

- **`MCP_ANCHOR_SINK=s3` — S3 Object Lock timestamping backend (C-08, issue #85).** Each anchored
  head-hash is written as its own object to an S3 bucket with **Object Lock in COMPLIANCE mode**
  plus a retain-until date. In that mode an object cannot be overwritten or deleted until the
  retention expires — **not even by the account root** — so the operator cannot rewrite anchor
  history. AWS enforces the immutability, not the node.
  - The AWS SDK is an **optional dependency** (`peerDependenciesMeta`), imported dynamically only
    when the `s3` backend is selected, so the core install stays at three dependencies. A
    deployment that uses this backend installs `@aws-sdk/client-s3` itself; selecting `s3` without
    it fails closed with a clear message.
  - Config: `MCP_S3_BUCKET` (required, fail-closed), `MCP_S3_REGION`/`AWS_REGION`, `MCP_S3_PREFIX`
    (default `anchors/`), `MCP_S3_RETENTION_DAYS` (default ~10 years), `MCP_S3_OBJECT_LOCK_MODE`
    (default `COMPLIANCE`). Same local-first, externalize-async flow as the TSA backend: durable
    local mirror on `append`, S3 PUTs on `reconcile`, a local manifest so a restart never re-PUTs
    an already-locked object nor drops a pending one.

  With this, the two chosen WORM backends — **`tsa`** (RFC 3161) and **`s3`** (Object Lock) — both
  live in `main` and are selected at deploy time by `MCP_ANCHOR_SINK`; there is no code change to
  switch. Closing the operator threat (T-1) still requires pointing at a live write-once
  destination (a TSA URL, or a locked bucket) — an infrastructure act.

## [0.8.9] — 2026-08-23

Patch release. Adds the first real external WORM backend for the anchor — RFC 3161 timestamping.
Contract stays `0.2.0`.

### Added

- **`MCP_ANCHOR_SINK=tsa` — RFC 3161 timestamping backend (C-08, issue #85).** Each anchored
  head-hash is submitted to a Time-Stamp Authority (`MCP_TSA_URL`), which returns a signed
  timestamp token attesting the hash existed at that time. Unlike a local file, that token is
  **third-party tamper-evidence**: it is signed by the TSA's key, so the operator cannot forge it.
  No new npm dependency — the RFC 3161 `TimeStampReq` is a small fixed ASN.1 DER structure built
  by hand and POSTed with the built-in `fetch`; the opaque token bytes are stored for later
  offline verification (e.g. `openssl ts -verify`).
- **Local-first, externalize-async anchor flow.** `AnchorSink` gains an optional `reconcile()`;
  a network-backed sink writes each record to an append-only **local mirror synchronously** (so
  durability and `readAll` never block on the network) and pushes pending records to the external
  store on boot and on the periodic anchor cycle. A TSA outage or a crash mid-submit re-queues the
  record — the obligation to timestamp it survives a restart — and a failure surfaces at `/health`
  via the durability signal. The local `file` sink is unaffected (no `reconcile`).

  Note: TSA (like S3 Object Lock, next) is now a genuine external write-once destination, so this
  is the first backend that actually advances C-08 against the operator threat (T-1), not just the
  local-file precondition.

## [0.8.8] — 2026-08-23

Patch release. Makes the anchor destination operator-selectable — the config half of the WORM
seam started in 0.8.7. Contract stays `0.2.0`.

### Added

- **`MCP_ANCHOR_SINK` — operator-selectable anchor destination (C-08, issue #85).** The external
  tamper-evidence store is now chosen at deploy time by configuration, not baked into the code:
  - unset or `file` → the bundled append-only local JSONL sink (the dev/simulation default);
  - a **module specifier** (a path or a package) → a custom `AnchorSink` is dynamically imported
    (the module exports an `AnchorSink`, or a factory `(env) => AnchorSink`, as `default` or
    `createAnchorSink`). This is the **bring-your-own-WORM-backend** seam that the built-in `tsa`
    (RFC 3161 timestamping) and `s3` (S3 Object Lock) backends plug into in the next releases.

  Misconfiguration **fails closed**: an anchor sink that cannot be loaded or is invalid stops the
  boot rather than silently falling back to the local file (which would quietly weaken the very
  tamper-evidence the operator asked for). Resolution is async so a backend can lazy-load an
  optional dependency without bloating the core package.

## [0.8.7] — 2026-08-23

Patch release. Makes the external head-hash anchor genuinely append-only and injectable, so a
production deployment can point it at a write-once (WORM) destination without a code change.
Contract stays `0.2.0`.

### Hardened

- **Append-only anchor + WORM sink seam (C-08, issue #85).** The head-hash anchor is the ledger's
  external tamper-evidence: it only holds against an operator who rewrites the ledger (T-1) if the
  anchor itself cannot be rewritten. The previous `save()` re-serialized the *entire* anchor file
  on every write — a whole-file overwrite that contradicted the module's own "append-only" claim
  and gave a code path that rewrites anchor history. The anchor now:
  - writes **one JSONL line per record** via `appendFileSync` — the file is only ever extended,
    never re-serialized (a legacy JSON-array file is migrated to JSONL once, transparently, at the
    same path; a torn trailing line from an interrupted append is tolerated on read);
  - persists through an injectable **`AnchorSink`**, so a deployment can supply a sink that writes
    to a cloud write-once store (S3 Object Lock, GCS Bucket Lock, a timestamping/notary service)
    as operator configuration rather than a code change.

  Scope note: a local append-only file removes the programmatic rewrite path and is the WORM-ready
  precondition, but is **not itself** tamper-proof against someone with disk access — closing T-1
  requires wiring a real write-once destination through the sink (an infrastructure act).

## [0.8.6] — 2026-08-22

Patch release. Makes the intent store's on-disk write atomic, closing the last non-atomic
persistence path. Contract stays `0.2.0`.

### Hardened

- **Atomic `intents.json` write (temp file + rename).** `IntentStore.save()` wrote the store
  with a bare `writeFileSync`, so a crash or `ENOSPC` mid-write could leave a torn `intents.json`.
  Because `load()` is fail-closed on a corrupt file, a torn write turned into a node that refuses
  to restart. The write now goes to a `.tmp` file and is renamed over the target — atomic at the
  FS level on POSIX, so a reader always sees either the old file or the new one, never a partial
  one. Same pattern the ledger already used; the intent store was the last store still writing
  non-atomically. Pinned by a test that blocks the temp path and asserts the committed file
  survives.

[0.9.0]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.9.0
[0.8.13]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.13
[0.8.12]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.12
[0.8.11]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.11
[0.8.10]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.10
[0.8.9]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.9
[0.8.8]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.8
[0.8.7]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.7
[0.8.6]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.6
[0.8.5]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.5
[0.8.4]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.4
[0.8.3]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.3
[0.8.2]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.2
[0.8.1]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.1
[0.8.0]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.8.0
[0.7.0]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.7.0
[0.6.0]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.6.0
[0.5.0]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.5.0
[0.4.0]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.4.0
[0.3.0]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.3.0
[0.2.0]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.2.0
[0.1.0]: https://github.com/juan-sibbo/gam-seller-mcp-node/releases/tag/v0.1.0
