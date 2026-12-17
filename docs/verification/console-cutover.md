# Console foundation, live integration and cutover (#126 Phases 2–6)

> Status: implementation and qualification record · 2026-12-17 · Branch `feat/console-foundation` on top of merged #128 (Phase 0/1 prototype) and #129 (#124/#125 backend contracts). The React console is the default at `/ui`; `UI_CONSOLE=legacy` restores the previous console without changing data.

## Phase 2 — build and distribution foundation

- **Root integration:** `apps/console` builds from the root workspace without a standalone lockfile (`apps/console/pnpm-lock.yaml` removed). Root `package.json` adds `build:console`, extended `build`/`typecheck` and `dev:console`, plus the React/Vite/Lucide dev dependencies; `pnpm-lock.yaml` updated. `apps/console/vite.config.ts` sets `root` to the package and `base: "/ui/"`, outputting `apps/console/dist`.
- **Development proxy:** `pnpm dev:console` serves the React app with `server.proxy` for `/ui/(api|session|login|register|auth|account|activity|run-events|run-timelines|evaluations/runs|oauth)` to `CONSOLE_DEV_API` (default `http://127.0.0.1:3100`).
- **Serving (`apps/api/src/app.ts`):** `/ui` and `/ui/` serve `apps/console/dist/index.html` when `ui.console === "react"`; `/ui/assets/:file` serves hashed JS/CSS/map/image assets with `cache-control: public, max-age=31536000, immutable` and the correct MIME type (path-traversal validated, 404 JSON for missing assets). The existing `readUiAsset` legacy routes remain when `UI_CONSOLE=legacy`.
- **SPA fallback:** implemented in the existing `setNotFoundHandler` rather than a wildcard route, so `/ui/api/*`, `/ui/login`, `/ui/register`, `/ui/session`, `/ui/account/password`, `/ui/auth/config`, `/ui/activity/stream`, `/ui/run-events/stream`, `/ui/evaluations/runs/:id/events/stream`, `/ui/run-timelines/:id/stream`, `/ui/oauth/*`, `/ui/vendor/*` and asset-like paths can never return SPA HTML. Only `GET/HEAD` requests with HTML navigation `Accept`/`Sec-Fetch-Mode: navigate` and no reserved prefix/file extension receive the shell; everything else keeps the JSON error envelope.
- **Security headers/CSP:** React HTML and assets keep `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'` plus `nosniff`, referrer, frame and permissions headers. The React build uses no inline `<script>` or external fonts; `style-src-attr 'unsafe-inline'` is the single deliberate addition for React `style` attributes (kept out of legacy pages and style elements/scripts). Theme/font assets are local.
- **Reversible switch:** `apps/api/src/config.ts` adds `UI_CONSOLE: "react" | "legacy"` (default `react` via `configFromEnv`). Manual `ServerConfig` objects in older tests omit `ui.console` and continue to select legacy, keeping legacy suites green. Switching is code/env-only and independent of migrations/data.
- **Dockerfile/.dockerignore:** the existing `COPY apps /app/apps` plus root `pnpm install --frozen-lockfile && pnpm build` now builds the console into `/app/apps/console/dist`; the runtime stage copies `/app` including the built console, so no new image layer or Vite server is required. `.dockerignore` excludes nested `apps/console/node_modules` and `apps/console/dist` so fresh images build from source.
- **Console-disabled/headless mode:** the existing `ui.enabled === false` guard rejects `/ui`, `/ui/`, `/ui/agents`, assets and `/ui/api/*` with 404 JSON while `/health` remains available.

## Phase 3 — auth, shell, transport and streams

- **Live console bootstrap:** in default builds `ConsoleProvider` calls `/ui/auth/config` and `/ui/session`; loading, offline (with retry) and unauthenticated states are distinct full-screen states. Sign-in supports email/password, API-key sign-in, registration with invite/setup/open gating, logout, session expiry/revocation (401 from any adapter call or stream triggers clear-and-sign-in with notice), and restores deep links. `/v1/auth/me` bootstraps default workspace scope rows for fresh accounts.
- **Account & security (#124):** `/settings/account` uses the real `POST /ui/account/password` through the cookie adapter with CSRF; mirrors client validation (required fields, ≥10 chars, differs from current, confirmation match), shows server error messages, clears fields/toggles, reports `revokedSessions`/`revokedLoginKeys`, hides the form when `/ui/session` reports `hasPasswordAccount: false` (API-key-only state), never renders a forgot-password link, and signs out/returns to sign-in on 401.
- **Browser-safe transport:** `apps/console/src/app/api.ts` is a typed same-origin adapter (`/ui/api/v1/...` only, CSRF header on mutations, JSON error envelope → `ApiError` with code/details/request-id/retry-after, 401 unauthorized handler, `NETWORK_ERROR` for offline). It does not import the server-only `@kasitek/agents-client`; code examples for that SDK live only in documentation screens. Session/account/stream endpoints are explicit non-`/v1` exceptions.
- **Parity scanning:** `test/react-console-parity.test.ts` scans every `apiV1(...)` call in `apps/console/src` against `docs/openapi.json` (fails on undocumented operations) and documents/enforces the session/account adapter exceptions. Existing legacy parity/headless tests remain intact.
- **Shared streams:** `apps/console/src/app/stream.ts` implements a browser fetch-SSE abstraction with chunk-safe parsing, `Last-Event-ID`, cross-reconnect event-ID dedupe, bounded exponential reconnect, caller abort and 401 stop. `RunInspector` subscribes to the direct `/ui/run-timelines/:id/stream` route for terminal events and shows stream state; live Playground sessions stream from `/ui/run-events/stream?runId=`; `test/react-console-stream.test.ts` covers chunking, duplicate suppression, reconnect headers, revocation stop and cancellation.

## Phase 4 — shipped core agent journey

Live browser test: `test/react-console-ui.test.ts` (Playwright against real Fastify + PostgreSQL + deterministic model, built console assets).

- **First run & auth:** first registered owner lands on Agents onboarding; provider keys are saved via `PUT /v1/providers`, shown masked, never returned; API-key-only/logout/login paths exercised.
- **Inventory:** All agents loads `GET /v1/workspace/agents`; optional project grouping filters; Growth/SDK/API/Console attribution, Live/Draft/pending/blocked states, timestamps, search, filtered-empty states and direct deep links.
- **Configure:** real `PUT /v1/workspace/agents/:id/draft` revision-checked autosave; two-tab concurrent edits raise a conflict banner with **Reload latest draft** and **Overwrite with my edits**; errors keep unsaved edits visible; beforeunload guard while saving.
- **Playground:** defaults to Draft with explicit fixture sandbox banner; calls `POST /v1/agent-drafts/:id/test-runs` with `mode: "fixture"` and displays actual sandbox output/trace. Live target streams a real `/v1/sessions` conversation against the pinned Live deployment through `/ui/run-events/stream`, with Stop/cancel, Retry last message, tool/approval traces and explicit Live warning (never silently falls back). Test conversation persists across tab switches via in-memory cache cleared on logout.
- **Deploy:** review dialog shows candidate, diff summary, last draft test/sandbox note, tools/knowledge and impact; confirm calls `POST /v1/workspace/agents/:id/deploy` with revision/config hash/expected Live revision. Blocked deploy (release evidence policy scoped to the Growth project) shows the server error (`EVIDENCE_REQUIRED`) and leaves Live unchanged; only after confirmed success does the toast/Live badge update.
- **Rollback/pause/resume/pinning:** Versions lists immutable versions, rolls back via `POST /v1/workspace/agents/:id/rollback {toVersionId, expectedLiveRevision}`; Pause Live/Resume Live call the lifecycle endpoints. Test verifies two agents remain untouched/draft-only, an existing session stays pinned to its original deployment across a new deploy, and a new session after rollback resolves back to the restored deployment.
- **Agent-directory isolation:** scoped read-only API key sees only its project group, cannot discover out-of-scope agents via search, direct URL or direct `/ui/api` fetch; switching API-key user clears previous inventory; revoking the login key causes the next authorized call to return to sign-in with a session-expired notice.

## Phase 5 — slice status

| Area | Implemented in React live path | Evidence | Remaining gap / disposition |
| --- | --- | --- | --- |
| Agents & Playground | Directory, create, overview, configure, draft test-run sandbox, live streaming Playground session (`/v1/sessions` + `/v1/sessions/:id/messages` + direct `/ui/run-events/stream` via shared SSE abstraction with stop/cancel, retry and tool/approval traces), deploy review/confirmation, rollback, pause/resume, discard draft, delete draft-only agent, Versions evidence display, conflict recovery, Activity/Activity tab, connected-applications summary | `react-console-ui.test.ts` tests 1, 2; stream unit tests | Move project and advanced definition/delegation editor remain backlog; legacy console retains them under `UI_CONSOLE=legacy`. |
| Approvals | Unified pending queue for workflow approvals + interactions, dynamic interaction fields, respondent eligibility/self-approval messaging, confirmation, duplicate-decision stale handling and refresh | `react-console-ui.test.ts` test 4 | Approval rule management UI remains backlog. |
| Activity & Operations | Activity rows built from real `/v1/activity` events, failed filter persisted across inspector back-navigation, run inspector summary/timeline/approval wait/redacted tool payload/version, copy redacted details, live stream subscription; Operations loads real health/queue/incidents/dead jobs and replays outbox job; correlation lookup; incident lookup | `react-console-ui.test.ts` test 4; stream unit tests | Timeline export/cancel-run/uncertain-effect reconciliation UI remains backlog. |
| Applications | Live list/detail from `/v1/connections`, permissions/impact/credential state display | Serving/live load | Live credential connect/reconnect/rotate returns explicit `NOT_AVAILABLE` (no fake success); MCP catalogue/discovery and web-search settings UI remain backlog. |
| Knowledge | Live list, New collection, Add text (upload session → part upload → complete → job polling), agent Configure attaches real knowledge-base IDs | Live load; Configure; `apiV1Binary` adapter | File upload, document download/ACL/retention/reindex/cancel-job UI remains backlog. |
| Workflows | Live workflow list; New workflow raw JSON editor; explicit Publish (revision-checked); workflow approvals appear in Approvals | Live load; test 4; React parity scan | Trigger authoring/tick, simulation fixtures, workflow inspector dedicated view and edit/publish revisions UI remain backlog. |
| Evaluations | Live suite/dataset/grader/run counts; release evidence linkage via Versions; evidence policy configurable in Governance | Serving/live load | Authoring/compare/governance/captures/judges/worker UI remains backlog. |
| Usage | Live cost-record count and reported cost total with missing-data labeling | Live load | Budgets read/edit UI remains backlog. |
| Developers | Quickstart/docs content; API key creation with project binding/least-privilege grant checkboxes, one-time secret reveal cleared from DOM, revoke confirmation; webhook endpoint add with server event types, one-time signing secret reveal, pause/resume, signing-key rotation reveal-once, diagnostics test event, delivery drawer, failed delivery replay confirmation + audit | `react-console-ui.test.ts` test 5 | API key rotation UI, manual dispatch/clock override diagnostics UI remain backlog. |
| Settings | Account/password (#124), API-key-only state, active session; Team member list + invitation link creation; Providers connect/save masked key with server-side presets; Governance release evidence policy save + recent redacted audit table; System real `/v1/system` + operations diagnostics; sign out | `react-console-ui.test.ts` tests 1; live loads; React parity scan | Principals list, SSO/OpenID/web-search provider settings UI remain backlog. |

## Phase 6 — qualification, cutover and legacy retention

### Automated evidence executed locally

- `pnpm lint` — pass.
- `pnpm typecheck` — pass (server + console strict TS).
- `pnpm build` — pass (server compile, migrations copy, console Vite build).
- `pnpm exec vitest run test/react-console-serving.test.ts test/react-console-ui.test.ts test/react-console-stream.test.ts test/react-console-parity.test.ts` — **4 files / 14 tests passed**:
  - serving/switch/fallback/CSP/immutable asset/console-disabled/legacy-mode tests;
  - 5 real-browser live journeys covering the six acceptance scenarios;
  - stream chunk/dedupe/reconnect/401/cancel tests;
  - React API/OpenAPI parity and no-server-SDK-in-browser checks.
- Existing legacy browser/unit suites still select legacy by default for manually constructed configs; production env config selects React. Rollback rehearsal is a code/env switch (`UI_CONSOLE=legacy`) with no data/migration change; both console HTML entrypoints are tested against the same database schema.
- Phase 0/1 prototype verification and screenshots remain in `docs/verification/console-prototype/`; baseline comparisons and lazy-loading measurements are in `console-baseline.md`.

### Rollout / rollback procedure

1. Run database migrations and `pnpm lifecycle:inventory` per #125; no migration is console-specific.
2. Deploy the single Fastify + worker image built by root `pnpm build`; React is served at `/ui` by default (`UI_CONSOLE` unset/`react`).
3. Rollback triggers: auth failures, missing required legacy-only workflows, wrong-agent data or broken streaming — set `UI_CONSOLE=legacy` and restart API (no data/schema change), or roll back the deployment image. Deep links continue to resolve because the legacy UI keeps its query-string routes; React translates legacy query links when forward-switched.
4. After rollout soak and completion of the remaining Phase 5 backlog items, remove `UI_CONSOLE=legacy`, legacy static routes, `scripts/sync-ui-vendor.mjs`, legacy `ui/` assets and the legacy test suites only after their equivalents are migrated.

### Known gaps / why legacy assets remain

- The React console is the default and covers the core acceptance scenarios, but the remaining legacy-only slices listed in the Phase 5 table (full credential rotation/MCP/web-search management, knowledge upload/ingest, workflow authoring/triggers, evaluation authoring/governance, agent advanced/destructive actions, live streaming chat/human-input Playground, approval rule management, audit/SSO settings, webhook key rotation/diagnostics) are reachable only through the legacy console fallback today.
- Legacy `ui/` assets, `scripts/sync-ui-vendor.mjs` and legacy test suites are intentionally retained for that fallback/rollback path; removing them now would break the reversible switch and the existing qualification suites. #126 should remain open while these gaps are finished and legacy retirement is completed.
