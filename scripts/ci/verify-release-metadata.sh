#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

node --test scripts/release/release-scripts.test.mjs
TAG="v$(node -p "require('./package.json').version")"
node scripts/release/validate-release.mjs --tag "$TAG" --skip-source-check
