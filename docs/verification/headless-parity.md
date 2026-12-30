# Headless management parity matrix

> Status: current as of 2026-12-29 (headless server; bundled console retired)

This matrix records every route registered by `apps/api/src/app.ts` against the published contract in [`docs/openapi.json`](../openapi.json), and inventories the retained browser/protocol endpoints. It is enforced by [`test/headless-parity.test.ts`](../../test/headless-parity.test.ts) and the reviewed exception list in [`headless-parity-baseline.json`](headless-parity-baseline.json). The bundled React console and `@kasitek/agents-ui` package were retired; see [UI retirement](ui-retirement.md).

## Method

1. Build an isolated app with `buildApp(...)` and collect every `onRoute` registration.
2. Normalize Fastify parameters (`:id` → `{id}`) and compare HTTP methods with the OpenAPI operations generated from `docs/openapi.source.json`.
3. Exclude automatic `HEAD` routes (79 at review time) from the inventory; they mirror their `GET` operations.
4. Any route registered but absent from OpenAPI must be listed in `headless-parity-baseline.json` with a `disposition`, `owner` and `reason`. New unexplained gaps fail CI. Stale baseline entries also fail CI.
5. Scan the hosted Nexus frontend (`kastek/products/cloud/web`) against the documented public `/v1` contract in its own verification suite. The retired server console is no longer scanned here.

### Current inventory

| Measure | Count |
|---|---:|
| Unique registered method/path pairs (GET/POST/PUT/PATCH/DELETE) | 505 |
| Documented OpenAPI operations | 483 |
| Reviewed non-public exceptions | 22 |
| Registered public operations missing from OpenAPI | 0 |
| Documented operations missing from the live router | 0 |
| Retired console proxy `/ui/api/*` routes | 0 |

## Public candidates — now documented

These were the eleven candidates identified in the planning baseline. Each exists in Fastify, is now documented in `docs/openapi.source.json` / `docs/openapi.json`, is part of the generated SDK operation list and has handwritten `AgentServerClient` methods with live contract coverage.

| Method and path | Disposition | Owner | Contract notes |
|---|---|---|---|
| `GET /v1/auth/me` | public | agents-platform | Caller tenant, principal, role, grants, server version |
| `GET /v1/tools/{id}` | public | agents-platform | Tool detail and version history; secrets redacted |
| `POST /v1/tools/{id}/versions` | public | agents-platform | Schema required; 400/404 responses typed |
| `GET /v1/api-keys` | public (admin) | agents-platform | Key metadata only; raw key never returned |
| `POST /v1/api-keys` | public (admin) | agents-platform | Raw key returned once; optional label/expiry |
| `POST /v1/api-keys/{hash}/rotate` | public (admin) | agents-platform | New raw key returned once; old key revoked |
| `DELETE /v1/api-keys/{hash}` | public (admin) | agents-platform | Revokes key; 404 when absent |
| `GET /v1/secret-refs` | public (admin) | agents-platform | Reference metadata only; secret values never returned |
| `POST /v1/secret-refs` | public (admin) | agents-platform | Provider restricted to `env`, `file` or `vault` |
| `GET /v1/audit` | public (admin) | agents-platform | Latest 200 tenant audit entries; metadata redacted |
| `GET /v1/sessions/{id}/events/stream` | public (SSE) | agents-platform | Resumes from `Last-Event-ID` or `after` query |

## Reviewed non-public routes

The reviewed baseline is [`headless-parity-baseline.json`](headless-parity-baseline.json). It contains 22 method/path pairs in three categories:

| Disposition | Count | Routes |
|---|---:|---|
| `internal` | 1 | `GET /metrics` |
| `transport` | 2 | `POST /oauth/token`, `POST /oauth/revoke` |
| `browser-adapter` | 19 | `GET /ui/activity/stream`, `GET /ui/run-events/stream`, `GET /ui/evaluations/runs/{id}/events/stream`, `GET /ui/run-timelines/{id}/stream`, `GET /ui/auth/config`, `POST /ui/login`, `POST /ui/register`, `POST /ui/account/password`, `POST /ui/account/forgot-password`, `POST /ui/account/reset-password`, `GET /ui/oauth/authorize`, `GET /ui/oauth/login.js`, `GET /ui/oauth/styles.css`, `GET /ui/nexus/connect`, `GET /ui/nexus/connect.js`, `GET /ui/nexus/connect.css`, `POST /ui/nexus/connect/inspect`, `POST /ui/nexus/connect/approve`, `POST /ui/nexus/connect/deny` |

Owners: `internal` → `agents-ops`; `transport` → `agents-oauth`; `browser-adapter` → `agents-console`.

### Retained browser/protocol endpoints

* The `/ui/api/*` console proxy, `/ui`, `/ui/`, `/ui/assets/{file}` and SPA fallback were removed; they return JSON 404. `GET /ui/session` remains documented in OpenAPI.
* Live streams use `/ui/run-events/stream` and `/ui/activity/stream` with cookie session or Bearer auth. Their public equivalents are `GET /v1/runs/{id}/events/stream`, `GET /v1/sessions/{id}/events/stream` and `GET /v1/activity/stream` / `GET /v1/sessions/{id}/activity`.
* The `/ui/nexus/connect` HTML/JS/CSS page and its `inspect`/`approve`/`deny` POST steps are a narrow, intentionally local UI exception for one-time Nexus enrollment handoff; they require a local administrator UI session, CSRF and same-origin checks, are rate-limited, and are not a general management API. See [Secure Nexus server pairing](../operations/secure-pairing.md).
* Hosted Nexus calls public `/v1` operations directly (browser-direct or through the cloud control-plane gateway); the server does not add a UI-only authority layer.
* The parity test's fixture verification now checks that adding an undocumented route is reported and that the retired `/ui/api/*` proxy is absent.

## Fixture verification

The contract test includes the review verification:

* Removing `POST /v1/agents/{id}/deploy` from a fixture copy of the OpenAPI document makes the inventory report `POST /v1/agents/{id}/deploy` as an unexplained registered method.
* Old management routes (`/ui`, `/ui/assets/*`, `/ui/api/*`) are absent from the router and return JSON 404.

## Scoped management additions

The scoped shell adds and documents these public operations; the parity inventory keeps them in OpenAPI and the SDK:

* `GET /v1/capabilities`, `GET /v1/readiness`, `POST /v1/access/preview`, `GET|POST /v1/applications`, `POST /v1/applications/validate`, `GET /v1/applications/{id}`, `POST /v1/applications/{id}/disable`
* Channel management (Phase 1A): `GET /v1/channels/catalogue`, `GET /v1/channels/preview/widget.js` (authenticated isolated preview asset), `GET|POST /v1/agents/{id}/channels`, `GET|PATCH|DELETE /v1/channels/{channelId}`
* Public website widget (Phases 1B–1C): `GET /v1/public/widgets/{publicKey}/config`, `POST /v1/public/widgets/{publicKey}/sessions`, `GET /v1/public/widgets/{publicKey}/sessions/{sessionId}`, `GET|POST /v1/public/widgets/{publicKey}/sessions/{sessionId}/messages`, `GET /v1/public/widgets/{publicKey}/sessions/{sessionId}/events/stream`, `GET /v1/public/widgets/{publicKey}/widget.js` (webhook execution routes are not registered yet)
* `GET|POST /v1/projects`, `GET|PATCH /v1/projects/{id}`
* `GET|POST /v1/environments`, `GET|PATCH /v1/environments/{id}`
* `GET|POST /v1/operator-grants`, `POST /v1/operator-grants/{id}/revoke`
* `GET|POST /v1/template-references`, `GET /v1/template-references/{id}`, `POST /v1/template-references/{id}/revoke`

## Operations and pilot surfaces

Documented in `docs/openapi.source.json` and the generated SDK operation list:

* Operations: `GET /v1/operations/health`, `GET /v1/operations/metrics`, `GET /v1/operations/incidents`, `GET /v1/operations/incidents/lookup`
* Private connectivity: `/v1/private-connectors*` admin/lifecycle/invoke routes and `/v1/connector/*` host protocol routes (`exchange`, `session`, `session/renew`, `heartbeat`, `invocations/claim`, `invocations/{id}/heartbeat`, `invocations/{id}/complete`)
* Enterprise identity: `/v1/enterprise/identity-providers*` provider/revision/status/rollback/group-mapping/exchange/reconcile routes
* Secret resolvers: `/v1/secret-resolvers*` resolver/revision/rotate/test/status/rollback routes; `/v1/secret-refs` accepts optional resolver/scope fields

The reviewed baseline has 22 non-public routes (`GET /metrics` remains an internal Prometheus scrape adapter, now scoped and tenant-labelled). The federated code exchange route is the only unauthenticated `/v1` enterprise path; it is documented in OpenAPI and guarded by the enterprise identity feature flag plus provider/revision/mapping checks.

## Ecosystem and package surfaces

Documented in `docs/openapi.source.json` and the generated SDK operation list:

* Portable integration packages: `POST /v1/integration-packages/validate`, `POST /v1/integration-packages/export`, `POST /v1/integration-packages/preview`, `POST /v1/integration-packages/install`, `GET /v1/integration-packages/installs`.
* AG-UI reference client and declarative components are browser-safe SDK surfaces (`@kasitek/agents-client/ag-ui`) and do not add server routes or bypass existing browser-token permissions.
* Procurement uses existing public application, tool, embedded-session and interaction operations; no privileged route was added for the second application.

## Changing the baseline

Add a disposition, owner and reason only after reviewing why a route is intentionally outside the public contract. When a route becomes public, document it in `docs/openapi.source.json`, regenerate with `pnpm generate:openapi && pnpm generate:sdk`, and remove its baseline entry — the test fails on stale entries.

[Documentation index](../README.md)
