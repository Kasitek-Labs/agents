# Clean-install reference client

A standalone client that provisions a read-only agent and runs one turn through
only the public REST API and TypeScript SDK (`@kasitek/agents-client`). It never
imports `packages/core` or `packages/db`, opens a database connection, or calls
`/ui` routes.

```bash
pnpm --dir reference/clean-install install
AGENT_BASE_URL=http://127.0.0.1:3100 \
AGENT_API_KEY="$SERVER_API_KEY" \
REFERENCE_OUTPUT=/tmp/clean-install-evidence.json \
node reference/clean-install/run.mjs
```

The client expects the server to run with supported bootstrap configuration and
the deterministic test model (`MODEL_MODE=deterministic`). `scripts/clean-install-smoke.sh`
runs the whole scenario twice from a freshly reset schema with the headless server (no browser UI assets).
