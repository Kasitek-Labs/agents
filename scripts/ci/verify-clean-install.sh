#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

: "${DATABASE_URL:?Set DATABASE_URL to a disposable PostgreSQL database for the clean-install smoke test}"
export CLEAN_INSTALL_OUTPUT_DIR="${CLEAN_INSTALL_OUTPUT_DIR:-${GITHUB_WORKSPACE:-$PWD}/clean-install-artifacts}"

pnpm install --frozen-lockfile
pnpm check:memory-boundaries
pnpm build
pnpm --dir sdk/typescript install --frozen-lockfile --ignore-workspace
pnpm --dir sdk/typescript build
pnpm --dir sdk/typescript test
pnpm --dir reference/clean-install install --frozen-lockfile
./scripts/clean-install-smoke.sh
