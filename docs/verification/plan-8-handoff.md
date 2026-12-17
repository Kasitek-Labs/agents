# Plan 8 — Expand from evidence — release notes and wave handoff

- Date: 2026-12-17
- Owner: Agents platform delivery
- Status: implementation complete and verified on `feat/c12-expand-evidence`; migration `0060_plan8_ecosystem.sql` included.
- Pull request: [https://github.com/Kasitek-Labs/agents/pull/122](https://github.com/Kasitek-Labs/agents/pull/122)
- Wave: Plan 8 of 8 · C12 · Expansion validation (AGT-55, AGT-56, AGT-57)

## Scope delivered

### AGT-55 — Integrate a second customer application from public docs

- Added `examples/procurement/` as a separate second-application fixture:
  - `manifest.json` — independent `procurement` application identity with
    `inventory_lookup`, `preview_order`, protected `request_purchase`,
    `PurchasePicker` component, `purchase-choice-v1` and procurement domain
    schemas.
  - `backend.mjs` — synthetic host backend using only Node.js built-ins.
    Owns customer tokens, `procurement:read`/`procurement:request` capability
    checks, customer-scoped inventory, quote previews and idempotent purchase
    requests.
  - `run.mjs` — public `@kasitek/agents-client` setup (register manifest,
    env secret ref + managed HTTP connection, publish tools, create Buyer and
    Viewer agents). No `packages/core`, `apps/api` or Field Manager imports.
  - `onboarding-record.json` — eight onboarding steps, measured automated
    setup time (`111 ms` local verification), hand-written code (`336` lines
    across `backend.mjs`/`run.mjs`; Field Manager `246`), zero core imports,
    zero manual admin interventions, empty missing-contracts/blockers and
    effort comparison with Field Manager.
  - `README.md` — setup, verified flow and catalog-isolation notes.
- `test/plan8-procurement.test.ts` proves:
  - public manifest catalogs for Field Manager and Procurement have disjoint
    tools, schemas, components and events; a procurement browser token cannot
    register or read the `field-manager` audience;
  - fixture source imports only Node built-ins, the public SDK and relative
    fixture files; onboarding record contents match the delivered evidence;
  - inventory lookup → selection (commit-once revision control, identical
    retry returns the same receipt) → preview → approval (identical retry)
    → one deduplicated purchase order on approval;
  - rejection produces zero `POST /purchase-requests` calls and no orders;
  - provider idempotency retry returns the original order and creates no
    second order;
  - backend independently rejects cross-customer reads and viewer writes;
    another user cannot read or answer the interaction.

**Onboarding effort comparison:** both hosts reuse the same public SDK,
managed connection/secret-ref pattern, embedded browser session and persisted
interaction contracts. Procurement required +90 fixture lines for its own
inventory/quote/approval domain and zero platform forks; missing public
contracts: none. No blockers were recorded.

### AGT-56 — Test protocol adapters with a second client

- Added browser-safe `@kasitek/agents-client/ag-ui` (`sdk/typescript/src/ag-ui.ts`)
  exporting:
  - `AgUiEventAdapter` + `replayCanonicalEvents` for the documented AG-UI
    naming subset and out-of-order/duplicate replay;
  - `resolveDeclarativeInteraction` for the allowlisted A2UI-style subset
    (`selection` v1, `technician-picker` v1, `confirmation` v1, `form` v1)
    with explicit fallback for unknown/custom/out-of-version/unsafe
    components;
  - `createAgUiReferenceClient` — non-React, non-native client over the
    existing browser client/session SSE/interactions/frontend-tool endpoints
    with cursor reconnect and canonical pending-state recovery;
  - versioned `PROTOCOL_COMPATIBILITY_MATRIX` (`ag-ui-reference/1.0`,
    `a2ui-declarative/1.0`, canonical state machine `interactions/1.0`).
- Added browser SDK helpers `ackFrontendInvocation` and
  `completeFrontendInvocation`; the reference client handles frontend
  actions through the canonical ack/result endpoints and emits explicit
  non-authoritative tool results.
- Added `docs/protocol-adapters.md` with the versioned mapping matrix,
  allowlisted components/fallback rules, unsupported mappings and explicit
  non-claims (no shared mutable state deltas, no native AG-UI human wait,
  no arbitrary A2UI components/actions/expressions, no streaming tool args).
- `test/plan8-protocol-adapters.test.ts`, `sdk/typescript/test/ag-ui.test.mjs`
  and `test/fixtures/plan8/agui-out-of-order.json` prove:
  - lifecycle (`RUN_STARTED`/`RUN_FINISHED`), stream text, server tool,
    frontend action, wait and result mappings;
  - unknown custom component uses the declared selection fallback and stays
    pending; unsafe props fall back safely; approval fallback is
    confirmation-only;
  - a second reference client reconnects from the committed cursor, recovers
    the same pending interaction id/revision from server state, completes
    selection, handles the frontend action and receives the final result;
  - another user sees no pending interaction and gets 404 on read/respond;
  - selection→approval conversion is rejected locally
    (`PROTOCOL_APPROVAL_CONVERSION_BLOCKED`) and by the server
    (`400 SELECTION_CANNOT_APPROVE`); `approve()` requires an approval
    interaction;
  - frontend result receipts remain `authoritative: false`;
  - shuffled + duplicated canonical events replay to the same receipt summary
    as commit order and match the server interaction receipt;
  - docs/matrix contain the versioned adapter identifiers and unsupported
    non-claims.

### AGT-57 — Validate portable integration packages and templates

- Added migration `0060_plan8_ecosystem.sql` with scoped
  `integration_package_installs` snapshots/history fields.
- Added `packages/core/src/integration-packages.ts`:
  - strict data-only bundle schema (`schemaVersion: "1.0"`,
    `kind: "IntegrationPackage"`) containing manifest + schema references,
    optional workflow, UI contracts, portable agent templates, setup
    instructions/connections/tool bindings;
  - validation rejects secrets, executable keys/values, tenant/local ids,
    inherited `grants`, unknown fields, unresolved tool/schema/connection
    references and UI-contract mismatch; provider endpoint hosts are not
    stored in the bundle;
  - schema compatibility diff detects breaking changes (`TYPE_CHANGED`,
    added required fields, removed properties, narrowed enums, removed
    schemas, closed additionalProperties) and reviewable changes;
  - reviewable `diffIntegrationPackages` reports added/removed/changed tools,
    schemas, workflow, UI contracts, agents and setup; `TOOL_REMOVED` and
    breaking schema blockers fail closed;
  - `exportIntegrationPackage` derives a sanitized bundle from a scoped
    application/workflow/agents (logical tool refs, connection refs and
    relative paths only);
  - `previewIntegrationPackage` returns current vs next digests, diff,
    required tool/permission/connection acceptance and a review digest;
  - `installIntegrationPackage` atomically creates/reuses the application
    version, creates/updates tools and versions against the destination
    tenant's bound connections, creates/publishes the workflow, creates or
    versions agents with resolved tool ids + `agent_version_tools` bindings,
    and stores the install snapshot.
- Added API routes + generated OpenAPI/SDK methods:
  - `POST /v1/integration-packages/validate`
  - `POST /v1/integration-packages/export`
  - `POST /v1/integration-packages/preview`
  - `POST /v1/integration-packages/install`
  - `GET /v1/integration-packages/installs`
- Added `docs/integration/integration-packages.md` documenting bundle format,
  acceptance rules, removed repeated setup steps and distribution decision.
- `test/plan8-integration-packages.test.ts` proves:
  - sample-tenant export contains manifest/schemas/UI/workflow/agents/setup,
    logical `toolRefs`/`declaredPermissions`, and no tenant ids, local
    connection/tool ids, env token names, secret values, `Bearer` tokens or
    inherited `grants`;
  - clean tenant: refused declared permission → `403 PACKAGE_GRANT_REFUSED`
    with zero resources; missing own connection →
    `400 CONNECTION_BINDING_REQUIRED`; missing tool acceptance →
    `409 TOOL_ACCEPTANCE_REQUIRED`; successful install binds all tools to
    the destination tenant's connection, creates 3 tools + 2 agents + a
    published workflow;
  - packaged `buyer`/`viewer` agents activate/deploy without source edits;
    buyer executes `inventory_lookup` against the destination backend while
    the source backend receives zero calls;
  - update preview lists new `cancel_purchase` tool and compatible schema
    addition; update without reviewed digest → `409 PACKAGE_DIFF_UNREVIEWED`;
    missing new-tool acceptance → `409 TOOL_ACCEPTANCE_REQUIRED`; accepted
    update creates tool/version revision 2;
  - breaking schema change → `409 REQUIRED_FIELD_ADDED` with prior install
    preserved; removed tool → `409 TOOL_REMOVED` with prior install/tool
    preserved.

**Repeated setup steps removed:** manifest/schema/UI contract authoring,
managed tool/retry declarations, workflow graph publishing and agent template
logical bindings. Local connection provisioning, diff review and explicit
tool/permission acceptance remain tenant responsibilities.

**Distribution decision:** justified for declarative tenant/admin-driven
packages — the independent second application repeated manifest/tool/
workflow/agent-template setup, and clean-tenant import removed that setup
without a core fork. Not justified for a marketplace, executable packages,
reseller billing or automatic grant inheritance; those remain deferred.

### Schema and contracts

- Migration `0060_plan8_ecosystem.sql` adds scoped `integration_package_installs`
  with unique package name per scope, bundle snapshot, application/workflow/
  agent binding metadata, accepted tools/permissions, tenant connection
  bindings, last diff and revision.
- OpenAPI source + generated JSON and SDK refreshed to **328 paths / 397
  operations**; `docs/verification/headless-parity.md` updated to 418
  registered pairs = 397 documented + 21 reviewed non-public exceptions.
- New browser-safe SDK export `./ag-ui`; existing browser client gained
  additive `ackFrontendInvocation`/`completeFrontendInvocation` wrappers over
  the already-documented frontend invocation endpoints.
- No engineering tracked files, roadmap rows or CSV exports required edits:
  the delivered work implements the existing AGT-55/56/57 cards without
  changing their scope.

## Verification

- Plan 8 targeted suites (local PostgreSQL 18 `127.0.0.1:55439`):
  - `test/plan8-procurement.test.ts` — 2/2 passed.
  - `test/plan8-protocol-adapters.test.ts` — 3/3 passed.
  - `test/plan8-integration-packages.test.ts` — 1/1 passed.
  - `test/headless-parity.test.ts`, `test/openapi-contract.test.ts`,
    `test/migrations.test.ts`, `test/scopes-api.test.ts` — 17/17 passed.
- SDK: `pnpm --dir sdk/typescript build` clean and
  `pnpm --dir sdk/typescript test` — 23/23 passed (including 4 new AG-UI
  adapter tests).
- `pnpm lint` and `pnpm typecheck` — clean.
- OpenAPI/SDK regenerated: 328 paths / 397 operations (up from 392; +5
  integration package operations); headless parity inventory 418 registered =
  397 documented + 21 reviewed non-public exceptions, 0 gaps.
- Full suite: `DATABASE_URL=postgresql://postgres@127.0.0.1:55439/plan8_full
  ENGINE_BINARY_REQUIRED=true pnpm test` — **120 test files / 634 tests
  passed** (all prior wave regressions plus the three new Plan 8 suites).
- `pnpm build` — clean (migration `0060_plan8_ecosystem.sql` copied to `dist`).
- **CI flake fix:** async event/status projections (`run.started` → `running`) are
  now flushed before the final outcome transaction writes `waiting`/terminal
  status, preventing a projected `running` update from overwriting `waiting`.
  Verified by `test/server.test.ts -t "requires a fresh approval when arguments change"`.

## Evidence artifacts

- `examples/procurement/` — procurement fixture, manifest, onboarding record,
  README.
- `sdk/typescript/src/ag-ui.ts`, `docs/protocol-adapters.md`,
  `test/fixtures/plan8/agui-out-of-order.json`,
  `test/plan8-protocol-adapters.test.ts`, `sdk/typescript/test/ag-ui.test.mjs`.
- `packages/core/src/integration-packages.ts`,
  `packages/db/migrations/0060_plan8_ecosystem.sql`,
  `docs/integration/integration-packages.md`,
  `test/plan8-integration-packages.test.ts`.
- `docs/verification/headless-parity.md`, `docs/verification/ui-parity.md`,
  `docs/verification/implementation-matrix.md`, `CHANGELOG.md`.

## Known gaps / deferred

- **Plan 7 hosted qualification remains untested:** no hosted target access;
  `hosted` stays `untested`/`HOSTED_ACCESS_UNAVAILABLE` and the parity claim
  remains blocked. This is independent of Plan 8 and must not be flipped
  without a passing hosted observation.
- **Plan 8 non-goals remain deferred:** marketplace storefronts, visual
  Studio, Voice, reseller billing, live business writes and the
  memory-enabled MEM lane.
- **Protocol subset limits:** AG-UI shared mutable state/deltas, native
  human waits, streaming tool args and arbitrary A2UI components/actions are
  intentionally unsupported; they are documented as non-claims rather than
  silently approximated.
- **Package scope:** packages target http/mcp declarative applications with
  one logical connection ref per package in this validation; multi-connection
  package mapping, marketplace discovery and executable bundles are deferred.
- **Evals repository:** no Plan 8 code changes were required; prior Plan 7
  Evals merge remains `1e749d4`.
