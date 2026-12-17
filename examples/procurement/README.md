# Procurement — second customer application fixture (AGT-55)

An independent second host built only from the public Agents documentation,
`@kasitek/agents-client` SDK/HTTP contract and Node.js built-ins. It shares
zero imports with `packages/core`, `apps/api` or Field Manager application code.

- `manifest.json` — independent `procurement` application identity: inventory
  lookup, quote preview, protected purchase request, `PurchasePicker`
  component, `purchase-choice-v1` response and procurement-specific schemas.
- `backend.mjs` — synthetic procurement backend with its own customer tokens,
  capability checks (`procurement:read`, `procurement:request`), customer
  scoped inventory, quote previews and idempotent purchase requests.
- `run.mjs` — public SDK setup: register manifest, bind a tenant-owned managed
  HTTP connection, publish the three tools and create Buyer/Viewer agents.
- `onboarding-record.json` — onboarding steps, time, custom code, missing
  contracts, platform-fork blockers and effort comparison with Field Manager.

## Verified flow

1. **Inventory lookup** — customer-scoped read via managed HTTP tool.
2. **Preview** — read-only quote creation; the backend computes price and
   verifies quantity.
3. **User selection** — the agent asks `ask_user` with the built-in
   `selection` component; the response is committed once under revision
   control and an identical retry returns the same receipt.
4. **Protected purchase request** — the agent asks an explicit `approval`
   interaction. Rejection produces zero `POST /purchase-requests` calls.
   Approval calls the managed write tool with a deduplication header; a
   provider retry with the same idempotency key returns the original order and
   creates no second order.
5. **Catalog isolation** — the Field Manager and Procurement manifests have
   disjoint tool names, schemas, components and events; browser tokens are
   bound to `audience=procurement` and cannot register or read
   `audience=field-manager`. Backend tokens independently reject
   cross-customer reads and viewer writes.

Run `test/plan8-procurement.test.ts` for the executable proof. The fixture
records **no missing contract and no required core fork**; the only platform
support needed was the already-public application manifest registry, managed
HTTP tools, embedded sessions, frontend/state contracts and persisted
interactions.
