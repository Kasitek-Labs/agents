> **Superseded 2026-12-19:** The bundled server console and `@kasitek/agents-ui` package were retired; the Nexus screens moved to the hosted frontend in `kastek/products/cloud/web`. This document is retained as historical design/implementation evidence. See [UI retirement](ui-retirement.md).

# Console foundation, live integration and cutover (#126 Phases 2–6)

> Status: implementation and qualification record · 2026-12-17 · Branch `feat/console-foundation` on top of merged #128 (Phase 0/1 prototype) and #129 (#124/#125 backend contracts). The React console is the only console served at `/ui`; legacy `ui/` assets, legacy serving routes, legacy DOM browser suites and vendor sync script have been removed.

## Phase 2 — build and distribution foundation

- **Root integration:** `apps/console` builds from the root workspace without a standalone lockfile (`apps/console/pnpm-lock.yaml` removed). Root `package.json` adds `build:console`, extended `build`/`typecheck` and `dev:console`, plus the React/Vite/Lucide dev dependencies; `pnpm-lock.yaml` updated. `apps/console/vite.config.ts` sets `root` to the package and `base: "/ui/"`, outputting `apps/console/dist`.
- **Development proxy:** `pnpm dev:console` proxies `/ui/(api|session|login|register|auth|account|activity|run-events|run-timelines|evaluations/runs|oauth)` to `CONSOLE_DEV_API` (default `http://127.0.0.1:3100`).
- **Serving (`apps/api/src/app.ts`):** `/ui` and `/ui/` serve `apps/console/dist/index.html`; `/ui/assets/:file` serves hashed JS/CSS/map/image assets with `cache-control: public, max-age=31536000, immutable` and MIME validation (path-traversal validated, 404 JSON for missing assets). Legacy `/ui/app.js`, `/ui/styles.css` and `/ui/vendor/*` routes are gone and return 404 JSON.
- **SPA fallback:** implemented in `setNotFoundHandler` so `/ui/api/*`, `/ui/login`, `/ui/register`, `/ui/session`, `/ui/account/password`, `/ui/auth/config`, `/ui/activity/stream`, `/ui/run-events/stream`, `/ui/evaluations/runs/:id/events/stream`, `/ui/run-timelines/:id/stream`, `/ui/oauth/*` and asset-like paths never return SPA HTML. Only `GET/HEAD` HTML navigations without reserved prefixes/extensions receive the shell; everything else keeps the JSON error envelope.
- **Security headers/CSP:** React HTML/assets keep `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'` plus `nosniff`, referrer, frame and permissions headers. No inline scripts/external fonts; `style-src-attr 'unsafe-inline'` is the single deliberate addition for React style attributes (kept out of legacy pages).
- **Single console:** `UI_CONSOLE` and `UiConfig.console` were removed from configuration; `/ui` always serves the built React console. Legacy `ui/`, `scripts/sync-ui-vendor.mjs`, the root vendor sync build step and legacy DOM browser test suites were removed.
- **Docker/root build:** existing `COPY apps /app/apps` + root `pnpm install --frozen-lockfile && pnpm build` builds the console into `/app/apps/console/dist`; `.dockerignore` excludes nested `apps/console/node_modules` and `apps/console/dist`.
- **Console-disabled mode:** `ui.enabled === false` rejects `/ui`, `/ui/`, SPA paths, assets and `/ui/api/*` with 404 JSON while `/health` remains available.

## Phase 3 — auth, shell, transport and streams

- **Live bootstrap:** `ConsoleProvider` calls `/ui/auth/config` and `/ui/session`; loading, offline (retry) and unauthenticated states are full-screen states. Sign-in supports email/password, API-key exchange, registration with invite/setup/open gating, logout, 401 expiry/revocation handling, deep-link restore and legacy query translation (`/ui?agent=`, `?view=...`, `?tab=...`). `/v1/auth/me` bootstraps default scope rows for fresh accounts.
- **Account & security (#124):** `/settings/account` uses real `POST /ui/account/password` through the cookie adapter with CSRF; client validation, server errors, clear-on-success, revocation counts, API-key-only state from `hasPasswordAccount`. Follow-up: sign-in **Forgot password?** uses email reset (`POST /ui/account/forgot-password`, `POST /ui/account/reset-password`) with single-use hashed tokens; SMTP config and the operator CLI fallback are documented in `docs/authentication.md`.
- **Browser-safe transport:** `apps/console/src/app/api.ts` is a typed same-origin adapter (`/ui/api/v1/...` only, CSRF on mutations, JSON error envelope → `ApiError`, 401 handler, `NETWORK_ERROR`, binary `apiV1Binary` for upload parts). No server-only SDK import in browser code (`@kasitek/agents-client` only in documentation strings).
- **Parity scanner:** `test/react-console-parity.test.ts` scans every `apiV1` call in `apps/console/src` against `docs/openapi.json` and documents session/account transport exceptions.
- **Shared streams:** `apps/console/src/app/stream.ts` implements fetch-SSE with chunk-safe parsing, `Last-Event-ID`, cross-reconnect event-ID dedupe, bounded exponential reconnect, caller abort and 401 stop. Used by RunInspector (`/ui/run-timelines/:id/stream`) and live Playground (`/ui/run-events/stream?runId=`). Unit tests cover chunking, replay dedupe, revocation stop and cancellation.

## Phase 4 — shipped core agent journey

Live browser test: `test/react-console-ui.test.ts` (Playwright against real Fastify + PostgreSQL + deterministic model, built console assets).

- **First run & auth:** first registered owner lands on Agents onboarding; provider keys save via `PUT /v1/providers`, shown masked, never returned; logout/relogin with changed password exercised.
- **Inventory:** All agents loads `GET /v1/workspace/agents`; optional project grouping filters; source attribution, statuses, search, filtered-empty and deep links; scoped read-only key cannot discover out-of-scope agents via search/direct URL/API.
- **Configure:** revision-checked autosave (`PUT /v1/workspace/agents/:id/draft`); two-tab conflict banner with Reload latest / Overwrite with my edits; Advanced full-definition JSON editor preserving unsupported fields and explicit save; Project group move via `PATCH`; Discard draft and Delete draft-only agent confirmations.
- **Playground:** defaults to Draft sandbox (`POST /v1/agent-drafts/:id/test-runs`, `mode: "fixture"`). Live target starts a real `/v1/sessions` conversation against the pinned Live deployment, streams `/ui/run-events/stream`, supports Stop/cancel, Retry last message, tool/approval trace updates and explicit Live warnings. Conversation cache clears on logout.
- **Deploy/rollback/pause:** Deploy review calls `POST /v1/workspace/agents/:id/deploy` with revision/hash/expected Live revision; blocked release-evidence policy (`EVIDENCE_REQUIRED`) leaves Live unchanged; Versions rollback calls `POST .../rollback` and leaves other agents/drafts intact; Pause/Resume Live call lifecycle endpoints; existing sessions stay pinned across deployments, new session after rollback resolves to restored deployment.

## Phase 5 — slice status

| Area | Implemented in React live path | Evidence | Remaining gap |
| --- | --- | --- | --- |
| Agents & Playground | Directory, create, overview, configure, Project group move/ungroup, advanced full-definition JSON editor, structured Delegation editor (`delegates`/`handoffs` JSON with revision-checked draft save), draft test-run sandbox, live streaming Playground session with stop/retry/traces, deploy review/confirm, rollback, pause/resume, discard draft, delete draft-only agent, Versions, conflict recovery, Activity tab, connected applications | `react-console-ui.test.ts` journeys 1, 2; stream unit tests | Inline live human-input prompts stay linked to Approvals rather than rendered as chat form widgets. |
| Approvals | Unified pending queue for workflow approvals + interactions, dynamic interaction fields, eligibility/self-approval messaging, duplicate/stale handling, refresh; Organization approval policy editor (mode ask/auto/full/custom, locked, rules JSON, save/reset) + Agent-scoped override editor (agent selector, mode, lock, rules JSON) | `react-console-ui.test.ts` journeys 4, 7 | Session-scoped policy editing and escalation/auto-review advanced fields stay API-only. |
| Activity & Operations | Events-backed Activity, failed filter persistence, run inspector timeline/redacted payload/copy/details, RunInspector stream state, Operations health/queues/incidents/dead-job replay/correlation lookup | `react-console-ui.test.ts` journey 4; stream tests | Timeline export, cancel-run and uncertain tool-effect reconciliation UI. |
| Applications | Manifests list, Validate/Register manifest JSON + Disable; MCP connections list, New MCP connection (none/bearer/OAuth fields, transport, approval flag), OAuth client ID/secret/scope editor, OAuth start/disconnect, Discover tools + Accept all/Reject pending review modal; New managed HTTP connection, HTTP connection edit (optimistic revision) and delete/disable-by-references; connections list/detail, Test connection, revision-checked Rotate credential (staged validation, version bump), Revoke with reason, rotation history | `react-console-ui.test.ts` journeys 7, 8; React parity scan | OAuth callback/browser consent flow remains with the provider/server callback (external to the console SPA). |
| Knowledge | Collections list, New collection, Add text or Upload file (chunked 8 MB upload session → part upload → complete → job polling), document list per collection, Download (citation access check + grant URL), Chunks viewer, collection Jobs modal with cancel queued/running jobs, Retention expiry set/clear, ACL JSON editor, Reindex, Delete confirmation; agent Configure attaches real knowledge IDs | Live loads; `apiV1Binary` adapter; React parity scan | Bulk document operations and ingestion cost breakdown. |
| Workflows | Definitions list, New workflow raw JSON, Edit draft revision (load revision → Validate → Save draft with expectedRevision), explicit Publish, Simulate modal with temporary fixture JSON array (blank uses definition fixtures) and result viewer; Triggers tab: list, New trigger JSON config, Manage (activate version, stop condition, server detail, Create draft trigger version from config/workflow/deployment/principal), controlled-clock scheduler tick; Runs list + server snapshot inspector; workflow approvals in Approvals | Live loads; `react-console-ui.test.ts` journeys 4, 9; React parity scan | Raw JSON authoring is the advanced path (no node-graph canvas). |
| Evaluations | Catalog lists, New evaluation resource (suite/dataset/grader JSON), Publish, Run mock against deployed agent (preview → run), recent runs; sub-tabs: Compare runs (baseline/candidate + variable, experiments list), Gate policies (list/create/publish/archive/inspect), Captures (list/inspect/reject/withdraw with expectedRevision/reason), Worker health diagnostics; governance release evidence policy | `react-console-ui.test.ts` journey 6 (author/publish/mock run); React parity scan | Experiment/baseline creation, gate bind/target-mapping approval, judge connections/calibrations, worker limits/drain, full capture review/accept wizard. |
| Usage | Live cost-record count and reported total with missing-data labeling; admin Workspace budgets & quotas card (`GET/PUT /v1/quotas`) with spend budget, spend window, max runs/agents, existing quota summary and validation | Live load; React parity scan | Server exposes tenant-scoped quotas only (no per-project budget API). |
| Developers | Quickstart/docs; API key create with project binding/grants, secret reveal-once cleared from DOM, rotate confirmation with replacement reveal-once, revoke confirmation; webhook add with server event types + secret reveal-once, pause/resume, rotate signing key reveal-once, delivery drawer, replay confirmation + audit; Delivery diagnostics with controlled-clock input, Dispatch due deliveries, and clock applied to test/replay | `react-console-ui.test.ts` journey 5; React parity scan | Per-delivery full attempt-log history beyond current drawer. |
| Settings | Account/password, API-key-only state, active session; Team members + invitation link; OIDC Single sign-on card (list/create providers, server-side client secret, enable/disable, feature-gated error when enterprise identity is off, Manage modal with group mappings add/list and revision rollback); Providers connect/masked key; Web search provider enable/save/test; Governance release evidence policy + principals/grants + recent redacted audit; System/Operations diagnostics; sign out | `react-console-ui.test.ts` journeys 1, 7; React parity scan | Federated OIDC login initiation is not exposed by the server API (only admin config + unauthenticated token exchange endpoint). |

## Phase 6 — qualification and cutover

### Automated evidence executed locally

- `pnpm lint` — pass.
- `pnpm typecheck` — pass (server + console strict TS).
- `pnpm build` — pass (server compile, migrations copy, console Vite build).
- `DATABASE_URL=.../kasitek_agent_server_test pnpm exec vitest run test/react-console-ui.test.ts test/react-console-serving.test.ts test/react-console-stream.test.ts test/react-console-parity.test.ts test/headless-parity.test.ts` — **5 files / 24 tests passed**:
  - serving/SPA fallback/CSP/immutable asset/disabled-mode/purged-legacy-asset-404 tests;
  - **10 real-browser live journeys**: registration/provider/create/test/deploy/live Playground/password; Growth agents + conflict + blocked deploy + pause/resume + rollback + pinned sessions; restricted key discovery + stale data clear + revoked session; interactions + duplicate approval + failed run inspector/filter persistence; API keys + webhooks + replay + controlled-clock dispatch; evaluation authoring/publish/mock run; connection test/rotate/revoke + org approval policy; HTTP connection edit/delete with optimistic revision; workflow edit/validate/simulation fixtures; evaluation target mapping create/inspect + worker limits/judges load;
  - stream chunk/dedupe/reconnect/401/cancel tests;
  - React API/OpenAPI parity + no server-only SDK in browser code.
- Full local suite after legacy purge: `DATABASE_URL=.../kasitek_agent_server_test pnpm test` — **111 test files / 624 tests passed** (includes the React console suites, headless parity, account/password recovery, MCP OAuth API and server API suites).
- `test/headless-parity.test.ts` passes with reviewed baseline entries for `/ui/` and `/ui/assets/{file}` and scans React console sources against OpenAPI; targeted auth/account/MCP/parity suites passed 131 tests after legacy UI browser test removal.
- `docs/verification/headless-parity-baseline.json` documents the new browser-adapter routes.
- Phase 0/1 prototype verification and screenshots remain in `docs/verification/console-prototype/`; performance/budget comparisons are in `console-baseline.md`.

### Rollout / rollback

1. Run database migrations and `pnpm lifecycle:inventory` per #125; no migration is console-specific.
2. Deploy the single Fastify + worker image built by root `pnpm build`; the React console is served at `/ui`.
3. Rollback without data/schema change: roll back the deployment image; migrations remain compatible and no legacy console fallback is shipped.
4. Legacy retirement is complete: React `apps/console/dist` is the only console, and `ui/`, legacy serving routes, `UI_CONSOLE`, vendor sync scripts and legacy DOM suites are removed from the repository.

### Residual feature notes

The legacy console is purged; everything below is limited by available server contracts rather than a fallback UI.
- Session-scoped approval policy editing and escalation/auto-review advanced fields stay API-only (organization + agent editors are present).
- Federated OIDC browser login initiation is not exposed by the server API (provider configuration, group mappings, revision rollback and the token-exchange endpoint are present).
- Server quotas are tenant-scoped only; there is no per-project budget API.
- Judge connection model/baseUrl editing and calibration threshold input stay API-level (create, enable/disable, inspect, calibrate and review UI are present).
- Workflow authoring uses the advanced JSON editor rather than a visual node-graph canvas.
- Inline live human-input prompts stay linked to Approvals instead of rendering form widgets inside the chat transcript.

### Legacy retirement executed

- Deleted `ui/` (`index.html`, `app.js`, `styles.css`, `vendor/marked.umd.js`, `vendor/purify.min.js`) and `scripts/sync-ui-vendor.mjs`.
- Removed `UI_CONSOLE`/`UiConfig.console`, `readUiAsset`, legacy `/ui/app.js`, `/ui/styles.css`, `/ui/vendor/:file` routes, and legacy branches from serving/fallback handling.
- Removed root `sync:ui-vendor` script and legacy vendor step from `pnpm build`; removed legacy eslint globals/ignores.
- Removed legacy DOM Playwright suites (`account-security-console`, `activity-ui`, `agent-draft-console-ui`, `applications-console-ui`, `developers-console-ui`, `evaluations-console-ui`, `governance-console-ui`, `inboxes-console-ui`, `knowledge-console-ui`, `mcp-ui`, `plan6-console-ui`, `plan7-console-ui`, `release-console-ui`, `run-inspector-ui`, `scoped-shell-ui`, `workflows-console-ui`) and `ui-sdk-parity.test.ts`; removed legacy UI browser blocks from `server.test.ts` and the legacy MCP OAuth browser test.
- Repointed `test/headless-parity.test.ts` to scan `apps/console/src` `apiV1(...)` calls against OpenAPI and removed stale `/ui/app.js`, `/ui/styles.css`, `/ui/vendor/{file}` baseline entries; `react-console-parity.test.ts` remains the React/OpenAPI scanner.
