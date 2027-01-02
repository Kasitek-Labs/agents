# Managed web search opt-in

Status: current as of 2027-01-01.

The Agent Server can use KasiTek-hosted web search through the existing
`remote` search provider and a scoped, revocable workspace grant. The upstream
Tavily, Brave or Exa key stays in Cloud; the Agent Server receives only the
grant token, stores it encrypted in `web_search_credentials`, and sends it to
Cloud `POST /v1/search`.

## Behavior

- `GET /v1/capabilities` reports
  `webSearch.managedSearch: { configured, provider: "remote" }`.
- Saving or using provider `remote` requires `KASITEK_SEARCH_URL` on the Agent
  Server. The endpoint is fixed to that operator-configured URL. Caller-supplied
  different `baseUrl` values are rejected with `ENDPOINT_NOT_ALLOWED`, and a
  stored mismatched destination fails closed before any outbound request.
- `GET /v1/web-search` includes the `remote` provider (`Nexus Search`,
  `managed: true`) when managed search is configured or a remote credential is
  stored. `managedSearch` reports `{ configured, provider, name, hasApiKey }`.
- The managed credential is the workspace grant token, stored encrypted like
  other search credentials and never returned. Rotating saves a new grant while
  preserving settings and BYOK credentials; deleting the `remote` credential
  disables it only when it is the active provider.
- BYOK Tavily, Brave and Exa credentials and settings remain independent and
  unchanged. Hosted Nexus provisioning skips switching providers when an
  explicit BYOK credential or selection exists.
- Requests use the existing `RemoteSearchProvider`: redirects are not followed,
  gateway errors map to non-retryable auth/quota failures, and the upstream
  provider key never reaches the Agent Server or browser.
- Existing `web_search` and `web_fetch` tools, quotas, cache, domain filters
  and per-run/session call caps are unchanged.

## Local setup

1. On hosted Nexus Cloud API configure `CLOUD_SEARCH_PROVIDER`,
   `CLOUD_SEARCH_API_KEY`, `CLOUD_PUBLIC_URL` and the three `CLOUD_BILLING_*`
   values. Confirm `GET /api/v1/workspaces/:id/inference` reports
   `search.configured: true`.
2. On the Agent Server set:
   ```sh
   KASITEK_SEARCH_URL=http://127.0.0.1:4160/v1/search
   ```
   HTTPS is required except for HTTP loopback development origins. Restart the
   API and workers.
3. Pair the Agent Server with hosted Nexus using a ceiling that includes
   `web_search:manage`. Hosted Nexus creates the workspace grant and configures
   the `remote` provider automatically for eligible paid workspaces; for proxy
   pairings Cloud may also call `POST /api/v1/workspaces/:workspaceId/hosts/:hostId/managed-search`.
4. Headless alternative:
   ```sh
   # Hosted Cloud API (authenticated workspace session)
   POST /api/v1/workspaces/:workspaceId/inference/grants
   # Agent Server (admin API key or paired manager)
   PUT /v1/web-search
   {
     "provider": "remote",
     "apiKey": "<grant token>",
     "enabled": true
   }
   ```
5. Existing search settings such as `defaultLimit`, `allowedDomains`,
   `dailySearchQuota` and cache TTLs are preserved when omitted from rotation
   updates.

## Revocation and rollback

- Revoke the grant in hosted Nexus
  (`POST .../inference/grants/:id/revoke`) or
  `DELETE /api/v1/workspaces/:workspaceId/hosts/:hostId/managed-search`.
  Subsequent searches fail with `403 GRANT_REVOKED`; no upstream call is made.
- On the Agent Server call `DELETE /v1/web-search/credentials/remote` or rotate
  to a new grant with `PUT /v1/web-search`. Unset `KASITEK_SEARCH_URL` and
  restart to remove the explicit opt-in.
- No database migration is required: managed search uses the existing
  `web_search_settings` and `web_search_credentials` tables. BYOK providers
  keep working without `KASITEK_SEARCH_URL`.

## Verification

`test/managed-web-search.test.ts` covers configuration gating, advertised
capability, endpoint trust restrictions, grant execution, rotation, revocation,
BYOK preservation and tampered destination rejection. `test/nexus-pairing.test.ts`
includes a paired manager search journey. Hosted Nexus tests cover the Cloud
gate, quota key, host provisioning and a real paired Cloud -> Agent Server ->
search fixture.
