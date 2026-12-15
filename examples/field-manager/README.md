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

The executable two-actor/two-tenant proof (scripted model runs, backend call
counts, Support write denial at dispatch, revocation without deleting the
installation) lives in `test/field-manager.test.ts`.
