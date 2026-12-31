#!/usr/bin/env bash
#
# Isolated Compose admission test for the GAM Seller MCP Node.
#
# Runs from the repository root. Builds the current tree into a uniquely named,
# ephemeral Compose project on an internal Docker network with no published ports.
# Caddy terminates local TLS with its internal CA (no ACME), and a local client
# container trusts only that CA (no -k). It checks:
#   GET  /health -> 200 with persistence_healthy:true
#   GET  /metrics -> 404
#   POST /mcp (initialize) -> 200
#   POST /mcp with a foreign Origin -> 403
#   POST /mcp with an empty JSON array -> 400
#
# This single-client smoke test checks TLS and admission rules. It does not
# test per-IP quotas behind a trusted proxy.
#
# Uses only synthetic pilot-publisher config, the local file anchor sink, and no
# GAM, TSA, S3, production secrets, or host changes. Cleans up only its own
# Compose project, its built image, and its temporary directory.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

for tool in docker awk cp mkdir mktemp chmod date sleep grep; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Missing required command: $tool" >&2; exit 1; }
done
docker compose version >/dev/null 2>&1 || { echo "docker compose plugin is required" >&2; exit 1; }

DOMAIN="seller.test"
PROJECT="gsm-adm-$(date -u +%Y%m%d%H%M%S)-$$-${RANDOM}"
NODE_IMAGE="${PROJECT}-seller-mcp-node"
READY_TIMEOUT="${READY_TIMEOUT:-90}"
if ! [[ "$READY_TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
  echo "READY_TIMEOUT must be a positive integer number of seconds" >&2
  exit 1
fi

TMP=""
COMPOSE_FILE=""

compose() {
  docker compose -p "$PROJECT" -f "$COMPOSE_FILE" "$@"
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  set +e
  if [ -n "$COMPOSE_FILE" ] && [ -f "$COMPOSE_FILE" ]; then
    compose down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1 || true
  fi
  if [ -n "$NODE_IMAGE" ]; then
    docker image rm -f "$NODE_IMAGE" >/dev/null 2>&1 || true
  fi
  if [ -n "$TMP" ] && [ -d "$TMP" ]; then
    rm -rf -- "$TMP"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

dump_logs() {
  echo "--- compose logs (tail) ---" >&2
  compose logs --no-color --tail=80 >&2 || true
}

TMP="$(mktemp -d "${TMPDIR:-/tmp}/gsm-admission.XXXXXX")"
COMPOSE_FILE="$TMP/compose.yml"
mkdir -p "$TMP/config" "$TMP/caddy" "$TMP/client"

for f in deployment.json catalog.json entitlements.json pricing.json; do
  cp "$ROOT/config/examples/pilot-publisher/$f" "$TMP/config/$f"
done

awk -v domain="$DOMAIN" '
  {
    line = $0
    if (line ~ /^[[:space:]]*\{\$DOMAIN\}[[:space:]]*\{/) {
      gsub(/\{\$DOMAIN\}/, domain, line)
      print line
      print "\ttls internal"
    } else {
      gsub(/\{\$DOMAIN\}/, domain, line)
      print line
    }
  }
' "$ROOT/deploy/Caddyfile" > "$TMP/caddy/Caddyfile"

grep -Fq "${DOMAIN} {" "$TMP/caddy/Caddyfile" || { echo "Generated Caddyfile lacks the ${DOMAIN} site" >&2; exit 1; }
if grep -Fq '{$DOMAIN}' "$TMP/caddy/Caddyfile"; then
  echo "Generated Caddyfile still contains the DOMAIN placeholder" >&2
  exit 1
fi
grep -Eq '^[[:space:]]*tls internal[[:space:]]*$' "$TMP/caddy/Caddyfile" || { echo "Generated Caddyfile lacks tls internal" >&2; exit 1; }

cat > "$TMP/client/check.sh" <<'CLIENT_EOF'
#!/bin/sh
set -eu

CA="/client/root.crt"
BASE="https://seller.test"
MODE="${1:-verify}"
READY_TIMEOUT="${READY_TIMEOUT:-90}"

fail() {
  echo "FAIL: $*" >&2
  if [ -n "${OUT:-}" ] && [ -s "$OUT/curl.err" ]; then
    echo "curl stderr:" >&2
    cat "$OUT/curl.err" >&2
  fi
  exit 1
}

if [ "$MODE" = "wait-ready" ]; then
  deadline=$(( $(date +%s) + READY_TIMEOUT ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if [ -s "$CA" ] && curl --silent --show-error --fail --cacert "$CA" \
        --connect-timeout 2 --max-time 5 "$BASE/health" >/dev/null 2>&1; then
      echo "ok Caddy and node are ready over validated local TLS"
      exit 0
    fi
    sleep 1
  done
  echo "FAIL: Caddy/node not ready at $BASE within ${READY_TIMEOUT}s" >&2
  exit 1
fi

[ -s "$CA" ] || fail "Caddy internal root CA not found at $CA"

OUT="/tmp/admission-client.$$"
mkdir -p "$OUT"
trap 'rm -rf "$OUT"' EXIT

request() {
  method=$1
  url=$2
  out=$3
  shift 3
  status=$(curl --silent --show-error --cacert "$CA" \
    --connect-timeout 5 --max-time 15 \
    --request "$method" --output "$out" --write-out '%{http_code}' \
    "$@" "$url" 2>"$OUT/curl.err") || status="${status:-000}"
  printf '%s' "$status"
}

INIT_BODY='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"admission-compose-test","version":"0.0.1"}}}'

status=$(request GET "$BASE/health" "$OUT/health.json")
[ "$status" = "200" ] || fail "GET /health expected 200, got $status"
grep -Eq '"persistence_healthy"[[:space:]]*:[[:space:]]*true' "$OUT/health.json" \
  || fail "GET /health body does not report persistence_healthy:true"
echo "ok GET /health 200 persistence_healthy=true"

status=$(request GET "$BASE/metrics" "$OUT/metrics.body")
[ "$status" = "404" ] || fail "GET /metrics expected 404, got $status"
echo "ok GET /metrics 404"

status=$(request POST "$BASE/mcp" "$OUT/init.body" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data-binary "$INIT_BODY")
[ "$status" = "200" ] || fail "POST /mcp initialize expected 200, got $status"
echo "ok POST /mcp initialize 200"

status=$(request POST "$BASE/mcp" "$OUT/origin.body" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Origin: https://evil.example' \
  --data-binary "$INIT_BODY")
[ "$status" = "403" ] || fail "POST /mcp with foreign Origin expected 403, got $status"
echo "ok POST /mcp foreign Origin 403"

status=$(request POST "$BASE/mcp" "$OUT/array.body" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data-binary '[]')
[ "$status" = "400" ] || fail "POST /mcp with empty JSON array expected 400, got $status"
echo "ok POST /mcp empty JSON array 400"
CLIENT_EOF

cat > "$COMPOSE_FILE" <<COMPOSE_EOF
services:
  seller-mcp-node:
    image: "${NODE_IMAGE}"
    build:
      context: "${ROOT}"
    environment:
      MCP_HTTP_HOST: "0.0.0.0"
      MCP_HTTP_PORT: "3900"
      MCP_ALLOWED_HOSTS: "${DOMAIN}"
      MCP_CONFIG_DIR: "/app/config"
      MCP_DATA_DIR: "/app/data"
      MCP_KEYS_DIR: "/app/keys"
      MCP_REQUIRE_OPERATOR_CONFIG: "1"
      MCP_REQUIRE_IDEMPOTENCY_KEY: "1"
      MCP_ANCHOR_SINK: "file"
    volumes:
      - "${TMP}/config:/app/config:ro"
      - "mcp-keys:/app/keys"
      - "mcp-data:/app/data"
    expose:
      - "3900"
    networks:
      - internal
    restart: "no"

  caddy:
    image: caddy:2
    depends_on:
      - seller-mcp-node
    volumes:
      - "${TMP}/caddy/Caddyfile:/etc/caddy/Caddyfile:ro"
      - "caddy-data:/data"
      - "caddy-config:/config"
    networks:
      internal:
        aliases:
          - "${DOMAIN}"
    restart: "no"

  client:
    image: curlimages/curl:8.12.1
    entrypoint: ["/bin/sh", "/client/check.sh"]
    volumes:
      - "${TMP}/client:/client:ro"
    networks:
      - internal
    depends_on:
      - caddy
    restart: "no"

volumes:
  mcp-keys:
  mcp-data:
  caddy-data:
  caddy-config:

networks:
  internal:
    internal: true
COMPOSE_EOF

chmod 755 "$TMP" "$TMP/config" "$TMP/caddy" "$TMP/client"
chmod 644 "$TMP/config/"*.json "$TMP/caddy/Caddyfile" "$TMP/client/check.sh" "$COMPOSE_FILE"

echo "Ephemeral Compose project: $PROJECT"
echo "Building and starting node + Caddy on an internal network (no published ports)..."
compose up -d --build seller-mcp-node caddy

NODE_READY=0
DEADLINE=$((SECONDS + READY_TIMEOUT))
while [ "$SECONDS" -lt "$DEADLINE" ]; do
  if compose exec -T seller-mcp-node \
      wget -qO- http://127.0.0.1:3900/health 2>/dev/null | grep -q '"persistence_healthy":true'; then
    NODE_READY=1
    break
  fi
  sleep 1
done
if [ "$NODE_READY" -ne 1 ]; then
  echo "FAIL: node did not become ready within ${READY_TIMEOUT}s" >&2
  dump_logs
  exit 1
fi
echo "ok node ready on its direct loopback health probe"

# Only the public root certificate belongs in the client. Keep Caddy's private keys on its own volume.
DEADLINE=$((SECONDS + READY_TIMEOUT))
until compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt > "$TMP/client/root.crt" 2>/dev/null && [ -s "$TMP/client/root.crt" ]; do
  if [ "$SECONDS" -ge "$DEADLINE" ]; then
    echo "FAIL: missing Caddy internal root certificate" >&2
    exit 1
  fi
  sleep 1
done
chmod 644 "$TMP/client/root.crt"

if ! compose run --rm -T --no-deps -e "READY_TIMEOUT=$READY_TIMEOUT" client wait-ready; then
  echo "FAIL: Caddy did not become ready over validated local TLS within ${READY_TIMEOUT}s" >&2
  dump_logs
  exit 1
fi

if ! compose run --rm -T --no-deps -e "READY_TIMEOUT=$READY_TIMEOUT" client verify; then
  dump_logs
  exit 1
fi

echo "PASS: isolated Compose admission test"
