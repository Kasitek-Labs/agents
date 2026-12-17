# Standalone memory host example (MEM-25)

This sample shows optional end-user memory controls in an independent product host. The host backend talks to KasiTek Agents only through the published `@kasitek/agents-client` SDK and Node.js built-ins.

- `backend.mjs` — tiny HTTP host. Resolves the authenticated workspace and end-user subject in the host, checks that the user may use memory controls, then calls the public Agents SDK for list, recall, correct, forget/deletion status and session creation (including `memoryTemporary: true`).
- `run.mjs` — walkthrough that seeds two subjects, starts the host and exercises workspace isolation, denied access, correction, stale-tab conflict and optional temporary-session selection.

## Boundaries

- **No direct Memory dependency:** the host does not import `@kasitek/memory`, `@kasitek/runtime`, Agents packages, or a database driver.
- **No database credentials:** only `AGENT_API_KEY` is configured; the host never connects to a memory store.
- **No product-managed recall loop:** the host never assembles memory blocks or writes conversation turns. Agents and Runtime own recall.
- **Workspace switch:** the sample clears its local display before loading the new workspace; the backend re-derives the subject from the workspace session on every request, including a fresh check immediately before deletion.
- **Denied requests:** the host returns 403 without calling Agents or returning facts; Agents independently enforces current grants.
- **Temporary conversations:** `POST /session` forwards `memoryTemporary: true` through `createAgentSession`; Agents skips all managed-memory operations.

## Setup

An administrator/operator first configures a memory store, publishes the `appointment-preferences` category (or another category + key) and assigns the binding to an agent. Then:

```bash
cd examples/memory-host
pnpm install
AGENT_BASE_URL=http://127.0.0.1:3100 \
AGENT_API_KEY=dev-key \
AGENT_MEMORY_STORE_ID=<store-id> \
AGENT_MEMORY_CATEGORY_ID=appointment-preferences \
AGENT_MEMORY_AGENT_ID=<bound-agent-id> \
node run.mjs
```

The sample uses the documented `appointment-preferences` / `preferred-slot` category and value shape, and the default `tenant-a` workspace unless `AGENT_MEMORY_TENANT_ID` is set.

`test/memory-host-example.test.ts` statically verifies the example imports and forbidden dependencies, and exercises the host HTTP boundary against a mock Agents client if extended.
