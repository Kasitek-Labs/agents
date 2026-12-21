# Nexus Default managed inference opt-in

Status: current as of 2026-12-20.

The Agent Server can explicitly use KasiTek-hosted free inference through a
scoped, revocable KasiTek workspace grant. It does not require a separate
inference service and does not receive the upstream OpenRouter key.

## Behavior

- The catalog exposes the synthetic preset `kasitek-auto`
  (`Nexus Default`, OpenAI-compatible chat protocol) and reports
  `providerConnections.managedInference` in `GET /v1/capabilities`.
- Creating a `kasitek-auto` connection requires `KASITEK_INFERENCE_URL` on the
  Agent Server. The connection endpoint is fixed to that configured value;
  caller-supplied different base URLs are rejected with
  `ENDPOINT_NOT_ALLOWED`.
- Managed connections default to `openrouter/free` and accept other OpenRouter
  `:free` chat model IDs (for example
  `meta-llama/llama-3.3-70b-instruct:free`). Default binding and agent
  draft/version validation reject paid model IDs with `MODEL_NOT_ALLOWED`; the
  Cloud API remains the final check against the live free OpenRouter model
  list.
- The connection credential is the workspace grant token, stored encrypted like
  other provider credentials (or via a secret reference in hosted Nexus)
  and never returned. Rotating the connection key replaces the grant.
- Provider model discovery for `kasitek-auto` calls
  `<KASITEK_INFERENCE_URL>/models` with the grant token and lists the free
  OpenRouter chat models, with `openrouter/free` first. If that list is
  unavailable, discovery falls back to `openrouter/free` only.
- Requests go to `<KASITEK_INFERENCE_URL>/chat/completions` with the grant as
  Bearer token, through the same upstream policy/redirect/timeout guard as
  other providers. The Agent Server never sends the upstream provider key.
- Streaming, tool calls and cancellation use the existing OpenAI-compatible
  runtime adapter and resilience path. Managed connections never add model
  fallbacks; model fallbacks configured on agents are ignored for managed
  bindings.
- The cloud API reports the actual upstream model in `x-kasitek-model`. The
  Agent Server preserves it as the provider's served model, records it in usage
  costs (`usage_cost_records.model`) and emits a `provider.served` run event when
  it differs from the requested model. Composed playback and run events expose
  the actual model in hosted Nexus.
- Workers, the API worker and engine workers share `createProviderAwareModelFactory`,
  so all execution paths use the same managed binding resolution. Preflight
  resolves managed bindings without reading credentials and blocks missing
  server configuration, disallowed models and missing grants.
- Existing agents, workspace defaults, legacy `provider_credentials` and BYOK
  connections are untouched. Adding `kasitek-auto` as the default is rejected
  with `DEFAULT_CHANGED` when agents, credentials or an existing default are
  present; hosted Nexus then adds it as a non-default connection. Without
  `KASITEK_INFERENCE_URL`, offline standalone operation is unchanged.

## Local setup

1. On hosted Nexus Cloud API, configure the server-only
   `CLOUD_OPENROUTER_API_KEY`, `CLOUD_PUBLIC_URL` and bounded inference quotas
   (see `kastek/products/cloud/docs/managed-inference.md`). Start it and confirm
   `GET /api/v1/workspaces/:id/inference` returns `available: true`.
2. On the Agent Server set:
   ```sh
   KASITEK_INFERENCE_URL=http://127.0.0.1:4160/v1/inference
   ```
   For local/private endpoints set `PROVIDER_ALLOW_LOCAL_ENDPOINTS=true` only if
   needed for other providers; the managed endpoint is operator-approved and
   validated separately. Restart the API/workers.
3. In hosted Nexus (signed into a KasiTek workspace) open the connected Agent
   Server workspace → Settings → Model providers and choose **Enable Nexus
   Default**. Review the prompt-routing disclosure. Hosted Nexus creates a
   workspace grant and configures the connection. For a new KasiTek-managed
   workspace with no existing provider configuration, this happens automatically
   as the workspace default.
4. Headless alternative:
   ```sh
   # Hosted Cloud API (authenticated workspace session)
   POST /api/v1/workspaces/:workspaceId/inference/grants
   # Agent Server (admin API key)
   POST /v1/provider-connections
   {
     "name": "Nexus Default",
     "presetId": "kasitek-auto",
     "apiKey": "<grant token>",
     "model": "openrouter/free"
   }
   ```
   Add `"setDefault": true` only for a fresh workspace with no agents,
   credentials or default binding.

## Revocation and rollback

- Revoke a grant in hosted Nexus (`POST .../inference/grants/:id/revoke`) or
  disable the workspace policy. Subsequent requests fail with `403
  GRANT_REVOKED` / `INFERENCE_NOT_ENTITLED`; hosted Nexus surfaces the failure.
- On the Agent Server rotate the connection key to a new grant, disable the
  connection, or delete it when unreferenced. Unset `KASITEK_INFERENCE_URL` and
  restart to remove the explicit opt-in; existing BYOK connections and the
  standalone environment-credential path continue unchanged.
- No Agent Server database migration is required: managed connections use the
  existing `provider_connections` schema and encrypted credential storage.

## Verification

`test/managed-inference.test.ts` covers configuration gating, fixed
endpoint/model, BYOK/default isolation, streaming tool calls, actual model
reporting, cancellation, upstream error redaction and preflight. Existing
provider tests continue to pass.
