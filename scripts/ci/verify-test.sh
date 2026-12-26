#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

: "${DATABASE_URL:?Set DATABASE_URL to a disposable PostgreSQL database for the server test suite}"
EXECUTION_DIR="${EXECUTION_DIR:-../execution}"
if [[ ! -d "$EXECUTION_DIR" ]]; then
  echo "Execution checkout is missing at $EXECUTION_DIR; check out Kasitek-Labs/execution beside this repository" >&2
  exit 1
fi

(cd "$EXECUTION_DIR" && cargo build -p kasitek-execution-server && cargo test -p kasitek-execution-server)

pnpm install --frozen-lockfile
pnpm check:memory-boundaries
pnpm lint && pnpm typecheck && pnpm build
pnpm generate:openapi
pnpm generate:sdk
git diff --exit-code docs/openapi.json sdk/typescript/src/generated.ts sdk/typescript/src/schema.ts
pnpm migrate

EXECUTION_MODE=engine \
POSTGRES_PASSWORD=test \
SERVER_API_KEY=test \
UI_SESSION_SECRET=test-ui-session-secret-at-least-32-chars \
SECRETS_KEY=test-secrets-key-at-least-32-chars \
docker compose --profile engine config >/dev/null
EXECUTION_MODE=engine \
POSTGRES_PASSWORD=test \
SERVER_API_KEY=test \
UI_SESSION_SECRET=test-ui-session-secret-at-least-32-chars \
SECRETS_KEY=test-secrets-key-at-least-32-chars \
docker compose -f deploy/compose.yaml --profile engine config >/dev/null

ENGINE_BINARY_REQUIRED=true pnpm test \
  --exclude test/engine-api-e2e.test.ts \
  --exclude test/engine-contract.test.ts \
  --exclude test/engine-run-executor.test.ts \
  --exclude test/run-session.test.ts \
  --exclude test/engine-interactive-session.test.ts \
  --exclude test/engine-child-e2e.test.ts
