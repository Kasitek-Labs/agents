# Field Manager shared-application example

One application installation, two agents, independent grants (AGT-13):

- `manifest.json` — the versioned Field Manager application manifest (AGT-10).
- `backend.mjs` — synthetic backend that independently checks the caller's
  customer and capabilities on every request.
- `run.mjs` — SDK setup against a live deterministic-mode Agents server:
  registers the manifest once, creates the managed HTTP connection, publishes
  `availability` and `create_job`, then creates **Dispatch** (availability +
  create_job) and **Support** (availability only in its principal grants)
  from configuration alone.

```bash
pnpm --dir examples/field-manager install
AGENT_BASE_URL=http://127.0.0.1:3100 AGENT_API_KEY=... node examples/field-manager/run.mjs
```

## Embed demo (AGT-31)

`embed.mjs` proves the embedded-client path using only published SDK entry
points (`@kasitek/agents-client`): a host backend mints a deployment-scoped
browser token, the browser client registers the `open_job` frontend tool,
exposes synthetic-backend availability in a technician picker, resumes the
same request after closing the picker, submits a choice, and opens the job
host-side — with zero `POST /jobs` writes. Identity is application-owned:
set `AGENT_USER_ID` to the end-user principal that already exists on the
Agents server; the example never creates or assumes admin principals.

```bash
AGENT_BASE_URL=http://127.0.0.1:3100 AGENT_API_KEY=... \
AGENT_USER_ID=<end-user-principal> node examples/field-manager/embed.mjs
```

The browser + SDK-only scenarios against the same backend (with request
counts and denied Support writes) live in `test/field-manager-embed.test.ts`.

The executable two-actor/two-tenant proof (scripted model runs, backend call
counts, Support write denial at dispatch, revocation without deleting the
installation) lives in `test/field-manager.test.ts`.
