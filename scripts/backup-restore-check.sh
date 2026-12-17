#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
RESTORE_DB="${RESTORE_DB:-kasitek_agent_server_restore_check}"
DUMP_FILE="${DUMP_FILE:-/tmp/agent-server-backup.sql}"
FENCE_FILE="${FENCE_FILE:-/tmp/agent-server-restore-fences.json}"
PSQL="${PSQL:-psql}"
PG_DUMP="${PG_DUMP:-pg_dump}"
WITH_STACK="${WITH_STACK:-false}"
UI_ENABLED="${UI_ENABLED:-true}"
STACK_PORT="${STACK_PORT:-3197}"

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"
if [ -x node_modules/.bin/tsx ]; then
  TSX=(node_modules/.bin/tsx)
else
  TSX=(pnpm exec tsx)
fi

now_ms() {
  python3 - <<'PY'
import time
print(int(time.time() * 1000))
PY
}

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
RESTORE_URL="$(database_url "$RESTORE_DB")"

# Export authoritative fences from the online source before taking the dump.
# The bundle contains business receipts and is written with mode 0600.
umask 077
DATABASE_URL="$DATABASE_URL" "${TSX[@]}" scripts/restore-reconcile.ts export --out "$FENCE_FILE" >/tmp/agent-server-fence-export.json
chmod 600 "$FENCE_FILE"
EXPORT_SUMMARY="$(cat /tmp/agent-server-fence-export.json)"
echo "restore_fences_exported $EXPORT_SUMMARY"

psql_exec() {
  "$PSQL" "$@"
}

# Recreate the disposable restore target.
"$PG_DUMP" --version >/dev/null
psql_exec "$BASE_URL" -v ON_ERROR_STOP=1 -c "drop database if exists \"$RESTORE_DB\"" >/dev/null
psql_exec "$BASE_URL" -v ON_ERROR_STOP=1 -c "create database \"$RESTORE_DB\"" >/dev/null

DUMP_START="$(now_ms)"
"$PG_DUMP" "$DATABASE_URL" --no-owner --no-acl >"$DUMP_FILE"
psql_exec "$RESTORE_URL" -v ON_ERROR_STOP=1 <"$DUMP_FILE" >/dev/null
RESTORE_END="$(now_ms)"

# Apply migrations and scope backfill on the restored database, then apply the
# newer source fences so old restored credentials/effects cannot be reactivated
# silently.
DATABASE_URL="$RESTORE_URL" "${TSX[@]}" apps/api/src/migrate-main.ts >/dev/null
MIGRATE_END="$(now_ms)"
DATABASE_URL="$RESTORE_URL" "${TSX[@]}" scripts/restore-reconcile.ts apply --file "$FENCE_FILE" >/tmp/agent-server-fence-apply.json
DATABASE_URL="$RESTORE_URL" "${TSX[@]}" scripts/restore-reconcile.ts verify --file "$FENCE_FILE" >/tmp/agent-server-fence-verify.json
DATABASE_URL="$RESTORE_URL" "${TSX[@]}" scripts/restore-reconcile.ts validate >/tmp/agent-server-restore-validate.json
RECONCILE_END="$(now_ms)"

COUNT="$("$PSQL" "$RESTORE_URL" -tAc "select count(*) from information_schema.tables where table_schema = 'public';")"
SCOPE_MISMATCHES="$(python3 - <<'PY'
import json
report = json.load(open('/tmp/agent-server-restore-validate.json'))
print(report.get('report', {}).get('scopeBackfill', {}).get('unresolvedMismatches', 0))
PY
)"

STACK_SUMMARY=""
STACK_PID=""
cleanup() {
  if [ -n "$STACK_PID" ]; then
    kill "$STACK_PID" 2>/dev/null || true
    wait "$STACK_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

if [ "$WITH_STACK" = "true" ]; then
  if [ -f dist/apps/api/src/api-main.js ]; then
    API_CMD=(node dist/apps/api/src/api-main.js)
  else
    API_CMD=("${TSX[@]}" apps/api/src/api-main.ts)
  fi
  OUTBOUND_EFFECTS_DISABLED=true \
  UI_ENABLED="$UI_ENABLED" \
  DATABASE_URL="$RESTORE_URL" \
  EXECUTION_MODE=inline \
  REGISTRATION_MODE=closed \
  MODEL_MODE=deterministic \
  SERVER_API_KEY="${RESTORE_API_KEY:-restore-check-key}" \
  SERVER_TENANT_ID=tenant-restore-check \
  SERVER_PRINCIPAL_ID=principal-restore-check \
  SERVER_PRINCIPAL_NAME="Restore check" \
  SERVER_PRINCIPAL_ROLE=admin \
  SERVER_TENANT_NAME="Restore check" \
  UI_SESSION_SECRET="${UI_SESSION_SECRET:-restore-check-ui-session-secret-32chars}" \
  SECRETS_KEY="${SECRETS_KEY:-restore-check-secrets-key-32chars-long}" \
  KNOWLEDGE_WORKER_INLINE=false \
  PORT="$STACK_PORT" \
  "${API_CMD[@]}" >/tmp/agent-server-restore-api.log 2>&1 &
  STACK_PID=$!
  READY=false
  for _ in $(seq 1 60); do
    if curl -fsS "http://127.0.0.1:${STACK_PORT}/health" >/dev/null 2>&1 && \
       curl -fsS "http://127.0.0.1:${STACK_PORT}/ready" >/dev/null 2>&1; then
      READY=true
      break
    fi
    sleep 0.5
  done
  if [ "$READY" != "true" ]; then
    echo "restore-check API did not become ready" >&2
    cat /tmp/agent-server-restore-api.log >&2 || true
    exit 1
  fi
  UI_STATUS="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${STACK_PORT}/ui")"
  if [ "$UI_ENABLED" = "true" ] && [ "$UI_STATUS" != "200" ]; then
    echo "expected /ui 200 with UI_ENABLED=true, got $UI_STATUS" >&2
    exit 1
  fi
  if [ "$UI_ENABLED" != "true" ] && [ "$UI_STATUS" != "404" ]; then
    echo "expected /ui 404 with UI_ENABLED=$UI_ENABLED, got $UI_STATUS" >&2
    exit 1
  fi
  BLOCK_RESPONSE="$(curl -s -w '\n%{http_code}' -X POST "http://127.0.0.1:${STACK_PORT}/v1/agents" \
    -H "authorization: Bearer ${RESTORE_API_KEY:-restore-check-key}" \
    -H "content-type: application/json" \
    -d '{"name":"quarantine-must-block","config":{"instructions":"noop","model":{"model":"scripted"}}}')"
  BLOCK_STATUS="$(printf '%s' "$BLOCK_RESPONSE" | tail -n 1)"
  BLOCK_BODY="$(printf '%s' "$BLOCK_RESPONSE" | sed '$d')"
  if [ "$BLOCK_STATUS" != "503" ] || ! printf '%s' "$BLOCK_BODY" | grep -q 'OUTBOUND_EFFECTS_DISABLED'; then
    echo "expected quarantined POST /v1/agents 503 OUTBOUND_EFFECTS_DISABLED, got $BLOCK_STATUS $BLOCK_BODY" >&2
    exit 1
  fi
  STACK_SUMMARY=" ui_status=$UI_STATUS quarantine_block=$BLOCK_STATUS"
  kill "$STACK_PID" 2>/dev/null || true
  wait "$STACK_PID" 2>/dev/null || true
  STACK_PID=""
fi

TOTAL_DOWNTIME_MS=$((RECONCILE_END - DUMP_START))
RESTORE_MS=$((RESTORE_END - DUMP_START))
MIGRATE_MS=$((MIGRATE_END - RESTORE_END))
RECONCILE_MS=$((RECONCILE_END - MIGRATE_END))

python3 - "$COUNT" "$SCOPE_MISMATCHES" "$DUMP_FILE" "$FENCE_FILE" "$RESTORE_MS" "$MIGRATE_MS" "$RECONCILE_MS" "$TOTAL_DOWNTIME_MS" "$STACK_SUMMARY" <<'PY'
import json, sys
count, mismatches, dump, fence, restore_ms, migrate_ms, reconcile_ms, downtime_ms, stack = sys.argv[1:]
export = json.load(open('/tmp/agent-server-fence-export.json'))
apply = json.load(open('/tmp/agent-server-fence-apply.json'))
verify = json.load(open('/tmp/agent-server-fence-verify.json'))
validate = json.load(open('/tmp/agent-server-restore-validate.json'))
summary = {
  "ok": True,
  "tables": int(count),
  "scope_mismatches": int(mismatches),
  "revocations": export.get("revocations", 0),
  "tool_effects": export.get("toolEffects", 0),
  "idempotency_receipts": export.get("idempotencyReceipts", 0),
  "run_idempotency": export.get("runIdempotency", 0),
  "wait_responses": export.get("workflowWaitResponses", 0),
  "restore_applied": apply.get("ok"),
  "restore_verified": verify.get("ok"),
  "restore_validated": validate.get("ok"),
  "dump": dump,
  "fence_bundle": fence,
  "restore_seconds": round(int(restore_ms) / 1000, 3),
  "migrate_seconds": round(int(migrate_ms) / 1000, 3),
  "reconcile_seconds": round(int(reconcile_ms) / 1000, 3),
  "downtime_seconds": round(int(downtime_ms) / 1000, 3),
  "stack": stack.strip() or None,
}
print("backup_restore_ok " + json.dumps(summary, separators=(",", ":")))
PY
