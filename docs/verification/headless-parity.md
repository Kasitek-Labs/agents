# Headless management parity matrix

> Status: current as of 2026-12-16 (Plan 6) · Card: [AGT-01](../../../engineering/products/agents/platform/public-api.md#agt-01), [AGT-02](../../../engineering/products/agents/platform/public-api.md#agt-02)

This matrix records every route registered by `apps/api/src/app.ts` against the published contract in [`docs/openapi.json`](../openapi.json), and inventories the console's browser adapters. It is enforced by [`test/headless-parity.test.ts`](../../test/headless-parity.test.ts) and the reviewed exception list in [`headless-parity-baseline.json`](headless-parity-baseline.json).

## Method

1. Build an isolated app with `buildApp(...)` and collect every `onRoute` registration.
2. Normalize Fastify parameters (`:id` → `{id}`) and compare HTTP methods with the OpenAPI operations generated from `docs/openapi.source.json`.
3. Exclude automatic `HEAD` routes (79 at review time) from the inventory; they mirror their `GET` operations.
4. Any route registered but absent from OpenAPI must be listed in `headless-parity-baseline.json` with a `disposition`, `owner` and `reason`. New unexplained gaps fail CI. Stale baseline entries also fail CI.
5. Scan `ui/app.js` for `api("METHOD", "/v1/...")` calls, normalize dynamic parameters, and require every call to map to a documented public operation through the console proxy (`/ui/api/*`).

### Current inventory

| Measure | Count |
|---|---:|
| Unique registered method/path pairs (GET/POST/PUT/PATCH/DELETE) | 371 |
| Documented OpenAPI operations | 350 |
| Reviewed non-public exceptions | 21 |
| Registered public operations missing from OpenAPI | 0 |
| Documented operations missing from the live router | 0 |
| Console `api()` calls that do not map to a documented operation | 0 |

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

The reviewed baseline is [`headless-parity-baseline.json`](headless-parity-baseline.json). It contains 19 method/path pairs in three categories:

| Disposition | Count | Routes |
|---|---:|---|
| `internal` | 1 | `GET /metrics` |
| `transport` | 2 | `POST /oauth/token`, `POST /oauth/revoke` |
| `browser-adapter` | 16 | `GET /ui/activity/stream`, `GET /ui/run-events/stream`, `GET /ui/app.js`, `GET /ui/styles.css`, `GET /ui/auth/config`, `POST /ui/login`, `POST /ui/register`, `GET /ui/oauth/authorize`, `GET /ui/oauth/login.js`, `GET /ui/oauth/styles.css`, `GET /ui/vendor/{file}`, and `GET/POST/PUT/PATCH/DELETE /ui/api/*` |

Owners: `internal` → `agents-ops`; `transport` → `agents-oauth`; `browser-adapter` → `agents-console`.

### Browser adapters

* The console calls public `/v1` operations through the same-origin `/ui/api/*` proxy (cookie session + CSRF). The proxy does not add authority; the underlying `/v1` operation remains the contract.
* The console's live timelines use browser SSE adapters `/ui/run-events/stream` and `/ui/activity/stream`. Their public equivalents are `GET /v1/runs/{id}/events/stream`, `GET /v1/sessions/{id}/events/stream` and `GET /v1/activity/stream` / `GET /v1/sessions/{id}/activity`.
* `GET /ui` and `/ui/session` were already documented in OpenAPI and are not exceptions.
* All 73 unique console `api()` calls map to documented public operations through the `/v1` contract.

## Fixture verification

The contract test includes the review verification from AGT-01:

* Removing `POST /v1/agents/{id}/deploy` from a fixture copy of the OpenAPI document makes the inventory report `POST /v1/agents/{id}/deploy` as an unexplained registered method.
* Adding `api("POST", "/v1/ui-only-action")` to a fixture copy of `ui/app.js` makes the console scan report `{ method: "POST", path: "/v1/ui-only-action", screen: "console" }`.

## Scoped management additions (AGT-07 / AGT-40)

The scoped shell adds and documents these public operations; the parity inventory keeps them in OpenAPI and the SDK:

* `GET /v1/capabilities`, `GET /v1/readiness`, `POST /v1/access/preview`, `GET|POST /v1/applications`, `POST /v1/applications/validate`, `GET /v1/applications/{id}`, `POST /v1/applications/{id}/disable`
* `GET|POST /v1/projects`, `GET|PATCH /v1/projects/{id}`
* `GET|POST /v1/environments`, `GET|PATCH /v1/environments/{id}`
* `GET|POST /v1/operator-grants`, `POST /v1/operator-grants/{id}/revoke`
* `GET|POST /v1/template-references`, `GET /v1/template-references/{id}`, `POST /v1/template-references/{id}/revoke`

## Changing the baseline

Add a disposition, owner and reason only after reviewing why a route is intentionally outside the public contract. When a route becomes public, document it in `docs/openapi.source.json`, regenerate with `pnpm generate:openapi && pnpm generate:sdk`, and remove its baseline entry — the test fails on stale entries.

[Documentation index](../README.md)
