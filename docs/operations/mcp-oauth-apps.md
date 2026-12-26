---
owner: platform-engineering
status: current
last_reviewed: 2026-12-24
---

# MCP OAuth apps

MCP connectors that cannot register an OAuth client automatically use an
administrator-configured OAuth app shared across each provider family. The
official families are **Google** (`google-drive`, `gmail`, `google-calendar`),
**Slack**, **GitHub**, **Asana**, **PayPal** and **Box**. Automatic providers
such as Linear, Notion, Sentry and the other `registration: "auto"` catalogue
entries keep using SDK discovery plus DCR/CIMD with no OAuth app setup.

## Configure workspace or deployment apps

Pre-registered providers resolve in this order:

1. Workspace app in **Settings → OAuth apps** (`PUT /v1/mcp/oauth-apps/{provider}`).
2. Deployment app from environment variables or `ServerConfig.mcp.oauthApps`.
3. `409 MCP_CLIENT_REGISTRATION_REQUIRED` with setup guidance and the callback URL.

A workspace row is authoritative for that workspace and provider family; deployment
credentials are ignored for that family, including when the workspace row cannot be
decrypted. Remove the workspace row (`DELETE /v1/mcp/oauth-apps/{provider}`) to restore
the deployment app. OAuth app endpoints require an admin/owner or `providers:manage`.
`GET /v1/mcp/catalogue` exposes member-readable configured/blocked status without
client IDs or secrets; `GET /v1/mcp/oauth-apps` includes the non-secret client ID for
admins. Secrets are write-only and never returned.

Deployment environment pairs (both variables required together):

```bash
GOOGLE_OAUTH_CLIENT_ID=
GOOGLE_OAUTH_CLIENT_SECRET=
SLACK_OAUTH_CLIENT_ID=
SLACK_OAUTH_CLIENT_SECRET=
GITHUB_OAUTH_CLIENT_ID=
GITHUB_OAUTH_CLIENT_SECRET=
ASANA_OAUTH_CLIENT_ID=
ASANA_OAUTH_CLIENT_SECRET=
PAYPAL_OAUTH_CLIENT_ID=
PAYPAL_OAUTH_CLIENT_SECRET=
BOX_OAUTH_CLIENT_ID=
BOX_OAUTH_CLIENT_SECRET=
```

Programmatic deployments can pass the same map as
`ServerConfig.mcp.oauthApps[family] = { clientId, clientSecret }`.
Production requires an HTTPS `PUBLIC_BASE_URL` when deployment OAuth apps are
configured. The callback URL is `<PUBLIC_BASE_URL>/v1/mcp/oauth/callback`; register
that exact URL with the provider. All API and worker processes must have the same
deployment OAuth app env, `PUBLIC_BASE_URL` and `SECRETS_KEY`; deployment env is
process configuration, not shared database storage. Workspace app edits take effect
without restart; deployment changes require all processes to be restarted together.

## Token binding, rotation and reconnect

Saved tokens include the non-secret `oauth_client_id` that issued them (and app
source where known). Refresh proceeds only when the currently resolved app exists and
its client ID matches that provenance. Tokens are bound to the issuing OAuth client:

- **Secret-only rotation with the same client ID** uses the new secret and refreshes
  without reconnect. Existing refresh tokens remain usable if the provider accepts
  the rotated secret.
- **Changing a client ID** (editing a workspace app, adding an override with a
  different client ID, deleting an override and falling back to a deployment app with
  a different client ID, or changing deployment env client ID) never sends the old
  refresh token to the new client. Tokens are preserved, the connection is marked
  `needs_auth`, and the user must reconnect interactively. Access tokens remain usable
  until expiry.
- Updating a workspace app's client ID requires submitting a new client secret.
  Changing only the secret does not require entering a new client ID.
- Interactive reconnect starts fresh authorization with the current app, drops stale
  refresh/id tokens from an earlier client and records the new provenance.
- Pending authorization states record the initiating client ID, source and redirect
  URI. App removal, source/client ID changes or callback URL drift between start and
  callback reject the callback with restart guidance; same-app secret rotation while
  pending is allowed.

## Remove legacy per-connection OAuth clients

The per-connection client ID/secret/scope fields, `PATCH
/v1/mcp/connections/{id}/oauth/client`, and the `updateOAuthClient` path are removed.
OAuth connection create/update requests with legacy `clientId`/`clientSecret` fields
return `400 MCP_LEGACY_OAUTH_CLIENT_FIELDS`; catalogue scope overrides are rejected.
Custom MCP servers use DCR/CIMD, bearer or no auth; a non-secret optional scope hint
may be supplied for custom DCR/CIMD servers when discovery does not advertise scopes.
A custom server requiring a manually registered OAuth client is unsupported.

Run the cleanup command once after the new server is live, under maintenance/quiescence
for OAuth refresh traffic (or provide an equivalent pre-traffic backfill job):

```bash
# inspect counts first (default is dry-run)
DATABASE_URL=postgresql://... pnpm oauth-apps:scrub-connection-clients --dry-run
# execute while OAuth writes are quiescent/locked
DATABASE_URL=postgresql://... pnpm oauth-apps:scrub-connection-clients --execute
# idempotency check
DATABASE_URL=postgresql://... pnpm oauth-apps:scrub-connection-clients --execute
```

The command locks rows, preserves tokens and connections, and never prints secrets.
It classifies stored `credentials.client` records:

- **Proven SDK-managed DCR/CIMD** (explicit `auth_config.clientSource`, CIMD metadata
  client IDs, or SDK DCR response metadata with discovery evidence): preserved, marked
  `sdk_dcr`/`sdk_cimd`, with token provenance backfilled from the client ID.
- **Legacy manual clients** (old `create`/`updateOAuthClient` shape, including manual
  credentials attached to automatic providers): scrubbed; old client ID is copied to
  token provenance where provable; tokens are preserved. Pre-registered connections
  continue if a configured workspace/deployment app has the same client ID, otherwise
  they are marked `needs_auth`.
- **Ambiguous records**: scrubbed and marked `needs_auth` rather than leaving an
  unmanaged secret. Automatic/custom servers can re-register on reconnect when they
  support DCR/CIMD.

Because new runtime code treats missing token provenance conservatively, do not serve
refresh traffic between deploying this code and running the backfill/cleanup.

## Rollout and rollback

1. Apply migration `0074_mcp_oauth_apps` and deploy Agent Server + Nexus UI together
   (or gate the UI on server capability). Old PATCH routes return 404 and legacy OAuth
   client fields return 400; old browser tabs must reload.
2. Configure deployment OAuth apps on every API/worker process and/or workspace apps
   in **Settings → OAuth apps**. Confirm the HTTPS public callback URL.
3. Quiesce OAuth refresh traffic, run cleanup dry-run then execute, confirm a second
   run makes no changes, then resume traffic.
4. Reconnect pre-registered connections whose tokens were issued by a removed client
   ID when prompted. Proven automatic/custom DCR/CIMD connections continue.
5. Rollback hides/disables the OAuth apps UI and reverts env parsing; existing tokens
   and connections remain stored. Removed per-connection credentials are intentionally
   not restored, so rolling back to pre-feature code may require forward redeploy or
   reconnect. Never delete tokens or reintroduce per-connection app credentials.

## Google Web application setup

1. In Google Cloud Console create an OAuth 2.0 **Web application** client (not
   Desktop/`installed`). Do not import a `credentials.json` path.
2. Register the exact callback URL shown in **Settings → OAuth apps**.
3. Enable the Gmail, Google Calendar and/or Google Drive APIs needed by the connectors
   and configure the OAuth consent screen scopes. Enable “Use this client for an
   AI-powered agent” where required.
4. Configure test users or publish/verify the consent screen as appropriate for the
   deployment. KasiTek does not automate Google Cloud project creation, consent
   verification or app review.
5. Enter the client ID and secret in **Settings → OAuth apps** (workspace override) or
   set `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` on the deployment. One
   Google app covers Gmail, Google Calendar and Google Drive.

## Release record

```text
Change: Workspace/deployment OAuth apps for official pre-registered MCP provider families; removal of per-connection OAuth clients with token provenance, pending-state binding and classification-aware cleanup.
Owner: Agents platform.
Risk: high (credential storage, OAuth client binding and migration cleanup).
Affected services and user surfaces: Agent Server API/workers/core/SDK/OpenAPI, Nexus Settings → OAuth apps and Tools Connect flow, migration 0074_mcp_oauth_apps.
Platform release version or release ID: not set by this change; commit and migration 0074 are identifiers.
API/schema/migration changes: adds mcp_oauth_apps and mcp_oauth_states snapshot columns; removes PATCH /v1/mcp/connections/{id}/oauth/client; adds GET/PUT/DELETE /v1/mcp/oauth-apps; removes legacy client fields from connection input; adds token/client provenance metadata inside existing encrypted credentials.
Feature flag or rollout method: no flag; coordinated server + UI release, configure apps, quiescent cleanup dry-run/execute, reconnect affected connections.
Analytics events and success metrics: audit actions mcp.oauth_app.update and mcp.oauth_app.delete plus existing mcp.oauth.* actions; counts-only scrub result. Success is configured app resolution, zero secret leakage and zero leftover manual client credentials.
Logs, metrics, dashboards, and alerts: existing structured request/audit logs; no secret values. Cleanup reports counts only. No new dashboards; watch mcp.oauth.* failures and needs_auth counts via GET /v1/mcp/health.
User, API, internal, and operational documentation: docs/operations/mcp-oauth-apps.md, docs/operations/runbook.md, docs/security/threat-model.md, docs README, OpenAPI/SDK, .env.example, CHANGELOG.md, Nexus README/release notes.
Validation evidence: test/mcp-oauth-apps.test.ts, test/mcp-oauth.test.ts, test/config-env.test.ts, test/migrations.test.ts, OpenAPI/headless parity tests, full pnpm test, lint, typecheck, build, memory-boundary check, Nexus typecheck/test/build/boundaries.
Rollback or disable plan: hide/disable OAuth apps UI and stop using workspace rows; revert env parsing. Removed per-connection client credentials are not restored; tokens and connections remain. Never delete tokens or re-enable per-connection credentials.
Post-release review date: 2027-01-24 (or before production promotion).
```
