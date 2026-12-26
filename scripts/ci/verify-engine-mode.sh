#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

: "${DATABASE_URL:?Set DATABASE_URL to a disposable PostgreSQL database for the engine-mode test suite}"
EXECUTION_DIR="${EXECUTION_DIR:-../execution}"
if [[ ! -d "$EXECUTION_DIR" ]]; then
  echo "Execution checkout is missing at $EXECUTION_DIR; check out Kasitek-Labs/execution beside this repository" >&2
  exit 1
fi

(cd "$EXECUTION_DIR" && cargo build -p kasitek-execution-server)
pnpm install --frozen-lockfile
pnpm build
pnpm migrate
ENGINE_BINARY_REQUIRED=true pnpm test \
  test/engine-api-e2e.test.ts \
  test/engine-contract.test.ts \
  test/engine-run-executor.test.ts \
  test/run-session.test.ts \
  test/engine-interactive-session.test.ts \
  test/engine-child-e2e.test.ts
