# UI and package retirement

> Status: implemented 2026-12-19 · Tracking issue [Kasitek-Labs/kastek#117](https://github.com/Kasitek-Labs/kastek/issues/117)

The Nexus server in this repository is now **headless**. The single official Nexus frontend lives in the hosted Nexus client in the KasiTek Cloud repository at `kastek/products/cloud/web` (Nexus screens under `src/nexus-ui/`). This repository keeps the versioned API, SSE streams, OAuth/account protocol endpoints, execution workers and the public SDK.

## What was removed

- `apps/console` and its build/dev scripts, dependencies and browser tests.
- `packages/ui` (`@kasitek/agents-ui`) and every package/subpath/style import of it.
- Bundled management HTML/assets, `/ui` and `/ui/assets/*` static serving, and the SPA catch-all fallback.
- The `/ui/api/*` console proxy adapter. Management clients call public `/v1` operations directly with their own scoped credential.
- `.github/workflows/publish-ui.yml`. No new `@kasitek/agents-ui` versions are published; previously published versions remain available from the registry for existing consumers.

## Retained protocol endpoints

These routes remain because they are part of server authentication/OAuth/streaming protocols, not management UI:

| Route | Purpose |
|---|---|
| `GET /ui/auth/config`, `POST /ui/login`, `POST /ui/register` | Local account sign-in and first-run registration protocol |
| `POST /ui/account/password`, `POST /ui/account/forgot-password`, `POST /ui/account/reset-password` | Local account password-change and reset protocol |
| `GET /ui/oauth/authorize`, `GET /ui/oauth/login.js`, `GET /ui/oauth/styles.css` | First-party OAuth consent bridge |
| `GET /ui/activity/stream`, `GET /ui/run-events/stream`, `GET /ui/evaluations/runs/{id}/events/stream`, `GET /ui/run-timelines/{id}/stream` | Resumable SSE streams used by local/hosted browser clients (cookie session or Bearer) |
| `GET /ui/session` | Local cookie-session status protocol endpoint |

Old management URLs such as `/ui`, `/ui/`, `/ui/assets/*` and unknown `/ui/*` management paths now return the standard JSON error envelope with HTTP 404. They never serve HTML and do not redirect to hosted Nexus.

## Hosted frontend and direct connections

Hosted Nexus connects to existing local or remote servers with a scoped server API credential. Browser-direct connections keep the credential in tab memory only and require the server to allow the hosted origin through `CORS_ALLOWED_ORIGINS`; never send loopback endpoints to a cloud proxy. API and SDK clients continue to work without KasiTek sign-in.

## Downstream migration

1. Replace `@kasitek/agents-ui` imports with the hosted Nexus client or your own UI built on the public `/v1` API/SDK.
2. Call `/v1` endpoints with a scoped Bearer credential instead of `/ui/api/*`.
3. Use `GET /v1/capabilities` (authenticated) to verify server version, API compatibility and resource kinds before connecting a server.
4. Update deployment scripts that referenced `UI_ENABLED`; it has been removed because the server is always headless.

## Verification

- `test/headless-retirement.test.ts` checks the removed paths/workflow/dependencies, the headless build and that old management URLs return JSON 404.
- `test/headless-parity.test.ts` classifies every registered route against OpenAPI and the reviewed protocol baseline.
- `test/plan7-hosting-qualification.test.ts` and `reference/hosting-qualification/run.mjs` verify the `console-mirror` scenario against the retired `/ui` route and bearer API.
