#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required (admin connection to the server)}"
UPGRADE_DB="${UPGRADE_DB:-kasitek_agent_server_upgrade_check}"
UPGRADE_DUMP_FILE="${UPGRADE_DUMP_FILE:-/tmp/agent-server-pre-scope.sql}"
PSQL="${PSQL:-psql}"
PG_DUMP="${PG_DUMP:-pg_dump}"
STACK_PORT="${STACK_PORT:-3198}"

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"
if [ -x node_modules/.bin/tsx ]; then
  TSX=(node_modules/.bin/tsx)
else
  TSX=(pnpm exec tsx)
fi

database_url() {
  python3 - "$DATABASE_URL" "$1" <<'PY'
import sys
from urllib.parse import urlparse, urlunparse
url, db = sys.argv[1], sys.argv[2]
u = urlparse(url)
print(urlunparse((u.scheme, u.netloc, f"/{db}", "", "", "")))
PY
}

BASE_URL="$(database_url postgres)"
UPGRADE_URL="$(database_url "$UPGRADE_DB")"

"$PSQL" "$BASE_URL" -v ON_ERROR_STOP=1 -c "drop database if exists \"$UPGRADE_DB\"" >/dev/null
"$PSQL" "$BASE_URL" -v ON_ERROR_STOP=1 -c "create database \"$UPGRADE_DB\"" >/dev/null

PRE_SCOPE_SUMMARY="$("${TSX[@]}" scripts/upgrade-rehearsal.ts pre-scope --database-url "$UPGRADE_URL")"
echo "upgrade_pre_scope $PRE_SCOPE_SUMMARY"
"$PG_DUMP" "$UPGRADE_URL" --no-owner --no-acl >"$UPGRADE_DUMP_FILE"

if ! UPGRADE_SUMMARY="$("${TSX[@]}" scripts/upgrade-rehearsal.ts upgrade --database-url "$UPGRADE_URL")"; then
  echo "upgrade_complete $UPGRADE_SUMMARY" >&2
  exit 1
fi
echo "upgrade_complete $UPGRADE_SUMMARY"

run_stack_check() {
  local ui_enabled="$1"
  local expected_ui="$2"
  local pid=""
  local log="/tmp/agent-server-upgrade-${ui_enabled}.log"
  if [ -f dist/apps/api/src/api-main.js ]; then
    local cmd=(node dist/apps/api/src/api-main.js)
  else
    local cmd=("${TSX[@]}" apps/api/src/api-main.ts)
  fi
  DATABASE_URL="$UPGRADE_URL" \
  UI_ENABLED="$ui_enabled" \
  EXECUTION_MODE=inline \
  REGISTRATION_MODE=closed \
  MODEL_MODE=deterministic \
  SERVER_API_KEY="upgrade-check-key" \
  SERVER_TENANT_ID="tenant-upgrade-check" \
  SERVER_PRINCIPAL_ID="principal-upgrade-check" \
  SERVER_PRINCIPAL_NAME="Upgrade check" \
  SERVER_PRINCIPAL_ROLE=admin \
  SERVER_TENANT_NAME="Upgrade check" \
  UI_SESSION_SECRET="upgrade-check-ui-session-secret-32chars" \
  SECRETS_KEY="upgrade-check-secrets-key-32chars-long" \
  KNOWLEDGE_WORKER_INLINE=false \
  PORT="$STACK_PORT" \
  "${cmd[@]}" >"$log" 2>&1 &
  pid=$!
  local ready=false
  for _ in $(seq 1 80); do
    if curl -fsS "http://127.0.0.1:${STACK_PORT}/health" >/dev/null 2>&1 && \
       curl -fsS "http://127.0.0.1:${STACK_PORT}/ready" >/dev/null 2>&1; then
      ready=true
      break
    fi
    sleep 0.5
  done
  if [ "$ready" != "true" ]; then
    echo "upgrade API did not become ready with UI_ENABLED=$ui_enabled" >&2
    cat "$log" >&2 || true
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    exit 1
  fi
  local ui_status
  ui_status="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${STACK_PORT}/ui")"
  if [ "$ui_status" != "$expected_ui" ]; then
    echo "expected /ui $expected_ui with UI_ENABLED=$ui_enabled, got $ui_status" >&2
    cat "$log" >&2 || true
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    exit 1
  fi
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  echo "upgrade_stack_ok ui_enabled=$ui_enabled ui_status=$ui_status"
}

run_stack_check true 200
run_stack_check false 404

echo "upgrade_rehearsal_ok pre_scope_dump=$UPGRADE_DUMP_FILE"
