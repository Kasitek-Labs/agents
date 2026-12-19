# Clean-install reference scenario

> Status: current as of 2026-12-15

## Headless reference client

[`reference/clean-install/`](../../reference/clean-install/) is a standalone client whose only dependency is the public TypeScript SDK `@kasitek/agents-client`. It imports no server package (`packages/core`, `packages/db`), opens no database connection, and makes no `/ui` requests.

The scenario uses supported bootstrap configuration:

```bash
MODEL_MODE=deterministic        # deterministic model, no external model credential
UI_ENABLED=false                # browser assets omitted for the headless run
EXECUTION_MODE=inline
SERVER_API_KEY=...              # scoped bootstrap identity (admin for audit evidence)
SERVER_TENANT_ID=...
SERVER_PRINCIPAL_ID=...
```

Steps recorded by `reference/clean-install/run.mjs`:

1. Read `/v1/auth/me` and `/v1/capabilities` with the bootstrap key.
2. Verify an insufficient key fails explicitly (`401 UNAUTHORIZED` with a request ID).
3. Create a read-only agent (no tools), deploy it, start a session, send one message on the deterministic model, and wait for the completed run and transcript.
4. Stream `/v1/runs/{id}/events/stream`, disconnect after the first event, reconnect with `Last-Event-ID`, and assert unique event IDs, completion observed, and unchanged output.
5. Read `/v1/audit` and verify correlated `agent.create`, `agent.deploy`, `session.create` and `run.submit` entries.
6. Emit redacted request/evidence JSON. Authorization headers and token-shaped values are redacted; the client asserts the bootstrap key and invalid key never appear in the output.

## Local / CI commands

```bash
pnpm build
(cd sdk/typescript && pnpm install --frozen-lockfile --ignore-workspace && pnpm build && pnpm test)
pnpm --dir reference/clean-install install --frozen-lockfile
DATABASE_URL=postgresql://... pnpm smoke:clean-install
```

`scripts/clean-install-smoke.sh` resets the schema before each of two runs, starts the built API with the headless deterministic configuration, runs the reference client, verifies `/ui` returns 404, and stores redacted evidence in `CLEAN_INSTALL_OUTPUT_DIR` (default `/tmp/agents-clean-install`). The CI job `clean-install` in `.github/workflows/ci.yml` runs this twice from clean schemas and uploads the evidence artifact.

## UI parity and scoped shell

[`ui-parity.md`](ui-parity.md) holds the UI/SDK parity matrix. [`test/react-console-parity.test.ts`](../../test/react-console-parity.test.ts) maps every typed `/v1` call in the React console to a documented public operation and fails on undocumented mutations. [`test/react-console-ui.test.ts`](../../test/react-console-ui.test.ts) covers first-operator setup, provider connection, agent create/test/deploy, stream reconnect, denied-edit parity, scoped-key directory restrictions, stale-data clearing on user switch and legacy deep links; [`test/react-console-serving.test.ts`](../../test/react-console-serving.test.ts) covers disabled-mode serving and legacy URL translation.
