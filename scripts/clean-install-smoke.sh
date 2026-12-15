#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

: "${DATABASE_URL:?Set DATABASE_URL to a disposable PostgreSQL database for the clean-install smoke test}"

API_KEY="${CLEAN_INSTALL_API_KEY:-clean-install-bootstrap-key}"
PORT="${CLEAN_INSTALL_PORT:-3199}"
BASE_URL="http://127.0.0.1:${PORT}"
OUTPUT_DIR="${CLEAN_INSTALL_OUTPUT_DIR:-${TMPDIR:-/tmp}/agents-clean-install}"
mkdir -p "$OUTPUT_DIR"
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

if [ ! -f dist/apps/api/src/api-main.js ]; then
  echo "dist/apps/api/src/api-main.js is missing; run pnpm build first" >&2
  exit 1
fi
if [ ! -f sdk/typescript/dist/index.js ]; then
  echo "sdk/typescript/dist/index.js is missing; build the SDK first" >&2
  exit 1
fi
if [ ! -d reference/clean-install/node_modules/@kasitek/agents-client ]; then
  pnpm --dir reference/clean-install install --frozen-lockfile
fi

reset_database() {
  node --input-type=module - <<'NODE'
import pg from "pg";
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
await client.query("drop schema if exists public cascade");
await client.query("create schema public");
await client.end();
NODE
}

wait_ready() {
  for _ in $(seq 1 60); do
    if curl -fsS "${BASE_URL}/health" >/dev/null 2>&1 && curl -fsS "${BASE_URL}/ready" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

for run in 1 2; do
  reset_database
  LOG_FILE="${OUTPUT_DIR}/api-${run}.log"
  MODEL_MODE=deterministic \
  UI_ENABLED=false \
  EXECUTION_MODE=inline \
  REGISTRATION_MODE=closed \
  SERVER_API_KEY="$API_KEY" \
  SERVER_TENANT_ID=tenant-clean-install \
  SERVER_PRINCIPAL_ID=principal-clean-install \
  SERVER_PRINCIPAL_NAME="Clean install bootstrap" \
  SERVER_TENANT_NAME="Clean install workspace" \
  SERVER_PRINCIPAL_ROLE=admin \
  RATE_LIMIT_PER_MINUTE=1000 \
  UI_SESSION_SECRET=clean-install-ui-session-secret-32chars \
  SECRETS_KEY=clean-install-secrets-key-32chars-long \
  KNOWLEDGE_STORAGE_DIR="${OUTPUT_DIR}/knowledge-${run}" \
  KNOWLEDGE_EMBEDDING_PROVIDER=deterministic \
  KNOWLEDGE_EMBEDDING_MODEL=deterministic-1536 \
  KNOWLEDGE_EMBEDDING_DIM=1536 \
  KNOWLEDGE_WORKER_INLINE=false \
  PORT="$PORT" \
  node dist/apps/api/src/api-main.js >"$LOG_FILE" 2>&1 &
  SERVER_PID=$!

  if ! wait_ready; then
    echo "clean-install server did not become ready (run ${run})" >&2
    cat "$LOG_FILE" >&2 || true
    exit 1
  fi

  AGENT_BASE_URL="$BASE_URL" \
  AGENT_API_KEY="$API_KEY" \
  REFERENCE_OUTPUT="${OUTPUT_DIR}/evidence-${run}.json" \
  node reference/clean-install/run.mjs > "${OUTPUT_DIR}/stdout-${run}.json"

  # Console assets are deliberately disabled for the headless clean install.
  UI_STATUS="$(curl -s -o /dev/null -w '%{http_code}' "${BASE_URL}/ui")"
  if [ "$UI_STATUS" != "404" ]; then
    echo "expected /ui to be disabled (404), got ${UI_STATUS}" >&2
    exit 1
  fi

  kill "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
  SERVER_PID=""
  echo "clean-install run ${run}: ok (${OUTPUT_DIR}/evidence-${run}.json)"
done

echo "clean-install smoke passed twice from clean schemas"
