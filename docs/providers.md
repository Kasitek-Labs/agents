# Model provider connections

Status: current as of 2026-12-19.

A Nexus Agent Server can hold several model provider connections at once,
including several connections for the same provider preset (for example two
OpenAI accounts or a hosted endpoint plus a local gateway). Agent revisions bind
to an opaque connection ID and an exact model ID. Credentials stay server-side,
encrypted, and are resolved only when a run or connection operation executes.

## Objects and contracts

| Object | Meaning |
|---|---|
| **Preset** | A runtime provider family and protocol adapter (for example `openai`, `openai-responses`, `anthropic`, `google`, `ollama`, `custom`). Presets are declared by `@kasitek/runtime`; the Agent Server exposes them through versioned capabilities. |
| **Connection** | A tenant-owned named instance of a preset with a stable opaque ID (`pc_…`), endpoint URL, validated non-secret settings, encrypted credential (or secret reference), credential version, status and optimistic concurrency version. Multiple connections per preset are allowed. |
| **Model** | A model identifier within a connection. Discovery is optional and cached; manual model IDs are always accepted. |
| **Binding** | `config.model.connectionId` plus `config.model.model` on an agent revision. A binding selects one connection and exact model ID; the provider is never inferred from the model name. |

`GET /v1/capabilities` returns:

- `providerCatalogue.version` (`1`), `presets[]` and `brands[]`.
- `providerConnections.version` (`1`), `supported`, `canManage`,
  `localEndpointsApproved`, `defaultBinding` and `authorModelSelection`.

Each catalogue preset includes its stable runtime ID, brand/grouping metadata,
protocol, default endpoint, credential requirement, configurable fields,
discovery method, declared capabilities (unknown capabilities are `null`, never
fabricated) and pricing metadata when declared. Protocol variants such as
`openai-responses` or `opencode-anthropic` are grouped under their brand while
keeping their exact runtime adapter ID. `custom` retains its identity while
using the OpenAI-compatible adapter. A new runtime preset that reuses an existing
protocol appears automatically: no Nexus database or rendering change is needed.

## Permissions

- **Workspace admin**: create, edit, test, rotate, disable/enable, delete,
  inspect dependencies and set the default connection/model pair.
- **Agent author (non-admin)**: list active connections (safe display data only)
  and their models, and select an approved connection/model in agent drafts.
- Every operation is tenant-scoped. Cross-tenant connection IDs are rejected as
  not found. Project-restricted API keys cannot manage workspace-wide provider
  connections or use legacy provider writes/tests and see only safe active
  views/model discovery; existing project scope checks continue to gate agent
  runs and exports. Audit events record actor, connection ID, action and outcome
  (`provider_connection.*` in `audit_log`) without secrets.

## Agent Server API

All routes require normal API authentication. Admin-only routes are marked.

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/v1/provider-connections` | List connections (admins see disabled too), default pair and `canManage`. |
| `POST` | `/v1/provider-connections` | (admin) Create a connection. Accepts `Idempotency-Key`. Optional `model` + `setDefault`, or first connection with a model, selects the default pair. |
| `GET` | `/v1/provider-connections/default` | Read the default connection/model pair. |
| `PUT` | `/v1/provider-connections/default` | (admin) Atomically set the default connection/model pair. |
| `POST` | `/v1/provider-connections/test` | (admin) Test before save using the same outbound policy as inference. Does not send a billable inference prompt. |
| `GET` | `/v1/provider-connections/:id` | Read a connection; admins also get dependency inspection. |
| `PATCH` | `/v1/provider-connections/:id` | (admin) Edit with `version` or `If-Match` optimistic concurrency. Destination changes require a fresh credential and are blocked while in use. |
| `POST` | `/v1/provider-connections/:id/rotate-key` | (admin) Rotate credential, increment `credentialVersion`, invalidate caches. Agents do not need republishing. |
| `POST` | `/v1/provider-connections/:id/disable` | (admin) Disable with affected draft/version/deployment/queued-run dependencies. |
| `POST` | `/v1/provider-connections/:id/enable` | (admin) Re-enable. |
| `GET` | `/v1/provider-connections/:id/dependencies` | (admin) Inspect drafts, versions, deployments, queued runs and default binding. |
| `DELETE` | `/v1/provider-connections/:id` | (admin) Delete only when unreferenced and not the default; otherwise `409 CONNECTION_IN_USE` with reassignment steps. |
| `POST` | `/v1/provider-connections/:id/test` | (admin) Retest saved connection with its stored credential. |
| `GET` | `/v1/provider-connections/:id/models` | Model discovery for authors/admin on active connections, with `refresh`, bounded `limit` and opaque `cursor`. |
| `GET` | `/v1/models` | Legacy default connection model list. |

### Errors

Errors use `{ error: { code, message, details?, retryable?, requestId } }`.
Important codes: `CREDENTIAL_REQUIRED`,
`CREDENTIAL_REQUIRED_FOR_DESTINATION_CHANGE`, `CONNECTION_NAME_CONFLICT`,
`STALE_CONNECTION`, `CONNECTION_DISABLED`, `CONNECTION_NOT_FOUND`,
`CONNECTION_IN_USE`, `CONNECTION_IN_USE_DESTINATION_CHANGE`,
`INVALID_CREDENTIALS` (401), `FORBIDDEN` (403), `MISSING_ENDPOINT` (404),
`UNSUPPORTED_MODEL_LISTING` (422), `RATE_LIMITED` (429),
`CONNECTIVITY_ERROR` (502), `PROVIDER_TIMEOUT` (504),
`PROVIDER_REDIRECT_BLOCKED` (502), `PROVIDER_RESPONSE_INVALID` (502),
`ENDPOINT_NOT_ALLOWED` (400) and `UNKNOWN_PROVIDER_CONNECTION` (400).

Model discovery is cached per tenant, connection, configuration fingerprint and
credential version (default TTL 300 s, override with
`PROVIDER_MODEL_DISCOVERY_CACHE_TTL_MS`). Rotation, endpoint/settings edits and
manual refresh invalidate it. Upstream discovery is bounded (10 s timeout, at most
5 pages, default 2000 models via `PROVIDER_MODEL_DISCOVERY_MAX_MODELS`).

## Credentials and outbound policy

- Keys are encrypted with `SECRETS_KEY` and never returned in list, history,
  error, audit, run payload, event, export or browser state. A credential can
  instead reference a tenant-owned `secret_refs` row (`secretRefId`), resolved at
  execution time with the existing secret resolver support.
- Omitting a key on edit/test reuses the saved credential only when the provider
  preset and normalized endpoint are unchanged. Destination changes require a
  fresh key or secret reference. Switching to a keyless preset clears the old
  secret rather than forwarding it.
- Test, discovery and inference share `providerFetch`: URL scheme/credential
  checks, DNS resolution checks for non-IP hosts, redirect responses are blocked
  (`redirect: "manual"`) so credentials are never forwarded, and provider keys
  are sent in headers (`Authorization: Bearer`, `x-api-key`, `x-goog-api-key`,
  `api-key` for Azure), never in URLs.
- Cloud metadata and link-local destinations (`169.254.169.254`, `fd00:ec2::254`,
  `metadata.google.internal`, etc.) are always denied.
- Private, loopback and `.local` endpoints and non-80/443 ports are denied by
  default. Set `PROVIDER_ALLOW_LOCAL_ENDPOINTS=true` on the **Agent Server**
  operator environment to approve local inference targets on the Agent Server's
  network. `localhost` means the Agent Server machine, not the user's browser;
  browsers connect to Nexus UI, while the server calls the model endpoint.

## Agent lifecycle and execution

- New drafts created with a model that is not `deterministic`/`scripted` preselect
  the workspace default connection/model pair when one exists (except in
  server-wide `MODEL_MODE=deterministic` mode). Agent authors can choose another
  active connection/model in the UI/API.
- Draft saves validate that an explicit `connectionId` belongs to the tenant.
  Publishing, version creation and deployment additionally require the connection
  to be active and compatible with declared tool/structured-output requirements
  when preset capabilities are known `false` (unknown capabilities do not block).
- Playground draft test runs accept an optional `model: { connectionId, model }`
  override on `POST /v1/agent-drafts/:id/test-runs`. The server applies the same
  tenant, active-connection, capability and managed free-model validation, then
  uses the override only on the ephemeral sandbox version. The stored draft,
  published versions, deployments and workspace default stay unchanged; requests
  without `model` use the draft binding.
- Live session model overrides (`POST /v1/sessions`,
  `POST /v1/sessions/:id/messages`, `PATCH /v1/sessions/:id`) accept a model ID
  or `{ model, connectionId?, reasoningEffort? }` and keep the pinned deployment's
  connection binding fixed. Bound deployments validate the tenant-owned active
  connection, capabilities and managed free-model restrictions; `PATCH` with
  `model: null` clears the per-session override. Unbound legacy deployments keep
  their existing compatibility path.
- Model discovery returns `reasoningEfforts?: string[]` only when the provider
  publishes explicit per-model effort metadata: OpenRouter
  `reasoning.supported_efforts` (excluding `none` when `mandatory: true`),
  Anthropic `capabilities.effort`, and DeepSeek `effort.supported_levels`.
  OpenAI `/models`, Google model listings and other providers do not expose
  per-model effort enums, so the field is omitted rather than fabricated. The
  managed `kasitek-auto` catalogue preserves `reasoningEfforts` returned by the
  Cloud gateway.
- Session selection `reasoningEffort` is persisted on `sessions.reasoning_effort`
  (migration `0078_session_reasoning_effort`), surfaced as
  `session.reasoningEffort: string | null` on chat reads, and omitted/null means
  the provider/model default. Non-empty values must be explicitly advertised for
  the selected connection/model or the request fails `400 INVALID_REASONING_EFFORT`.
  Draft sandbox `POST /v1/agent-drafts/:id/test-runs` and durable Draft chats use
  the same validation. At execution the selection resolves to runtime
  `ModelConfig.reasoningEffort` / `ModelRequest.reasoningEffort` and adapters map
  it to OpenAI Chat `reasoning_effort`, OpenAI Responses `reasoning.effort`,
  Anthropic Messages `output_config.effort`, or Gemini
  `generationConfig.thinkingConfig.thinkingLevel`; omission sends none of these.
- `createProviderAwareModelFactory` resolves explicit bindings to that exact
  tenant-owned connection at execution time for inline, queue and engine workers.
  A missing, disabled or decrypt-failed binding throws an actionable
  `ProviderError`; it never falls back to another connection, environment key or
  the deterministic adapter.
- Unbound legacy agents remain supported through the default connection/model
  resolution path (including legacy `provider_credentials` rows on installations
  without connection records). Changing the workspace default does not move
  published agents because versions carry their own `connectionId`.
- Runs emit a `provider.resolved` event with safe metadata
  (`connectionId`, `presetId`, `protocol`, `model`, `credentialVersion`), record
  the connection/preset reference on usage cost records, and classify provider
  failures with `code`, `failureCategory` and `connectionId` in run errors/events.
- Portable agent definition export strips `connectionId`; validation rejects
  definitions embedding a server-local `connectionId` (`LOCAL_PROVIDER_CONNECTION`),
  so importing elsewhere requires explicit connection selection/reselection.
  Cloning preserves the binding within the same server.
- Legacy `/v1/providers` keeps a default-only compatibility view/write. Legacy PUT
  updates only the legacy-managed connection and returns
  `409 AMBIGUOUS_LEGACY_WRITE` when connections exist without a legacy-managed
  row or the default is managed elsewhere. Old keys are not reused across
  destination changes. Old UI + new server: GET works; PUT is rejected if
  ambiguous. New UI detects `/v1/capabilities.providerConnections`; against an old
  server it shows an upgrade notice instead of offering multi-connection controls.

## Migration, rollback and restore

Migration `0067_provider_connections` is additive. It creates
`provider_connections` and `provider_default_bindings` and backfills each
existing `provider_credentials` row once with a deterministic ID
(`pc_legacy_<hash>`), preserving provider, endpoint, encrypted credential and
model. A default binding is created only when the legacy model is non-empty; no
model is invented. Legacy `openai` rows using a non-OpenAI endpoint are flagged
`review_reason = 'ambiguous_custom_mapping'` for operator review. The migration is
idempotent.

Rollback is code-only/restore-based: deploy the previous application version
(legacy provider routes remain functional because `provider_credentials` is kept
in sync for legacy-managed connections), or restore from backup. Do not collapse
multiple connections into one legacy row; disable new configuration writes while
rolling back and retain all connection records for compatible workers.

The restore fence scanner also inspects `provider_connections` for credentials
matching provider revocation tombstones.

## SDK example

```ts
import { AgentServerClient } from "@kasitek/agents-sdk";

const client = new AgentServerClient({ baseUrl: "https://agents.example.com", apiKey });

// Discover connections and connect a provider (admin).
const listed = await client.listProviderConnections();
const connection = await client.createProviderConnection({
  name: "Production OpenAI",
  presetId: "openai",
  apiKey: process.env.OPENAI_API_KEY!,
  model: "gpt-4.1-mini",
  setDefault: true,
});
const models = await client.listProviderConnectionModels(connection.connection.id, { refresh: true });

// Bind an agent revision to the connection + exact model ID.
const agent = await client.createAgent("Support agent", {
  instructions: "Answer support questions carefully.",
  model: { connectionId: connection.connection.id, model: models.models[0].id },
});
const detail = await client.getWorkspaceAgent(agent.id);
await client.deployWorkspaceAgent(agent.id, { revision: detail.draft!.revision });

// Rotate without republishing; runs resolve the current credential at execution time.
await client.rotateProviderConnectionKey(connection.connection.id, { apiKey: nextKey });
```

## Verification evidence

Automated checks in this repository (tested commits are recorded with the PR):

- `pnpm typecheck` and `pnpm test` passed with provider connection, catalogue,
  migration, binding, credential rotation/revocation, restore fence, SDK and
  OpenAPI contract suites included.
- `test/provider-connections.test.ts` covers: multiple accounts for one preset
  with distinct sentinel keys on separate controlled HTTP endpoints, tenant
  isolation and overlapping names across two tenants, encrypted storage and
  secret-free responses/audit metadata/run diagnostics, endpoint/redirect policy,
  discovery pagination/cache/refresh/rotation invalidation, classified test
  errors, keyless local and custom presets, Google/Anthropic header auth with no
  URL keys, legacy default-only compatibility and ambiguous write rejection,
  migration idempotency/backfill/no-invented-model/review flag, project-
  restricted key denial, draft default preselection, publish/deploy binding
  validation, portable export stripping and import rejection.
- A populated copy of the provider-mode database was migrated/restored and
  re-migrated (`schema_migrations` 67, connections, default pair and agents
  preserved; no plaintext keys) to exercise restore on copied data.
- `kastek` `@kasitek/cloud-web` typecheck, production build and unit tests passed;
  a Playwright run against the real hosted UI connected to a provider-mode Agent
  Server exercised the full provider manager and agent flows (catalogue search,
  connect/test/edit/rotate/default/disable, duplicate-provider connections,
  auto-preselected model, searchable model picker, draft vs live models,
  Playground draft/live runs, Activity run diagnostics). Screenshots were captured
  outside the repository; no raw key appeared in UI text, browser storage, logs or
  responses.
- SDK and HTTP verification against the provider-mode Agent Server ran two
  concurrent agents bound to different connections with overlapping model IDs
  across OpenAI Chat, Anthropic Messages and Google Gemini controlled endpoints,
  verified upstream credentials per endpoint, default changes not moving
  published agents, key rotation without republishing, rollback restoring the
  original binding, fail-closed disabled connections, in-use delete rejection and
  persistence across a server restart.
- **Live vendor verification is still blocked**: no authorized live provider
  credentials were available in this environment. The controlled HTTP endpoints
  exercise real wire protocols, auth headers, streaming and isolation, but are
  not evidence of a real vendor account. Complete the live checklist below with
  authorized credentials and bounded spend before treating vendor live
  compatibility as verified.

## Preset support matrix

Source of truth: `@kasitek/runtime` `BUILTIN_MODEL_PROVIDERS` plus the Agent
Server `custom` preset. Runtime adapters: OpenAI Chat Completions (`openai-chat`),
OpenAI Responses (`openai-responses`), Anthropic Messages (`anthropic-messages`),
Google Gemini (`google-gemini`).

Evidence labels:

- **Mocked**: covered by Agent Server/runtime tests with controlled HTTP fixtures
  (catalogue, discovery, auth headers, classification, execution isolation,
  custom/keyless, Google/Anthropic/OpenAI discovery and chat/messages inference).
- **Live**: verified with an authorized real provider credential and bounded
  usage. **Not performed in this environment** — no live provider credentials are
  available here. This is the remaining closure blocker for live verification of
  at least two distinct protocols; record exact provider/model/credential-owner
  evidence when run in a credentialed environment.

All HTTP presets share the same endpoint policy, redirect blocking, timeout,
retry and classification code. `Streaming` is implemented by every runtime
adapter protocol; `Tools`/`Structured output` are shown as declared (`Yes`/`No`)
or `Unknown` when the preset does not declare capability metadata (the Agent
Server must not invent it).

| Preset ID | Brand | Variant | Protocol | Default endpoint | Key | Discovery | Tools | Structured output | Evidence |
|---|---|---|---|---|---|---|---|---|---|
| `openai` | OpenAI | Chat Completions | openai-chat | `https://api.openai.com/v1` | Required | openai-models | Yes | Yes | Mocked (chat + discovery); live not run |
| `openai-responses` | OpenAI | Responses API | openai-responses | `https://api.openai.com/v1` | Required | openai-models | Unknown | Unknown | Mocked (protocol adapter) |
| `openrouter` | OpenRouter | — | openai-chat | `https://openrouter.ai/api/v1` | Required | openai-models | Unknown | Unknown | Mocked (discovery/free filter/pagination) |
| `anthropic` | Anthropic | Messages API | anthropic-messages | `https://api.anthropic.com` | Required | anthropic-models | Yes | Unknown | Mocked (messages auth/inference/discovery) |
| `google` | Google Gemini | Gemini API | google-gemini | `https://generativelanguage.googleapis.com/v1beta` | Required | google-models | Yes | Yes | Mocked (header auth/discovery) |
| `google-openai` | Google Gemini | OpenAI-compatible | openai-chat | `https://generativelanguage.googleapis.com/v1beta/openai` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `deepseek` | DeepSeek | — | openai-chat | `https://api.deepseek.com/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `opencode` | OpenCode Console | Chat Completions | openai-chat | `https://opencode.ai/inference/openai/v1` | Required | openai-models | Unknown | Unknown | Mocked (adapter selection test) |
| `opencode-responses` | OpenCode Console | Responses API | openai-responses | `https://opencode.ai/inference/openai/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `opencode-anthropic` | OpenCode Console | Anthropic Messages | anthropic-messages | `https://opencode.ai/inference/anthropic` | Required | anthropic-models | Unknown | Unknown | Catalogue/mock harness |
| `opencode-google` | OpenCode Console | Google Gemini | google-gemini | `https://opencode.ai/inference/google/v1beta` | Required | google-models | Unknown | Unknown | Catalogue/mock harness |
| `opencode-go` | OpenCode Go | Chat Completions | openai-chat | `https://opencode.ai/inference/go/openai/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `opencode-go-responses` | OpenCode Go | Responses API | openai-responses | `https://opencode.ai/inference/go/openai/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `opencode-go-anthropic` | OpenCode Go | Anthropic Messages | anthropic-messages | `https://opencode.ai/inference/go/anthropic` | Required | anthropic-models | Unknown | Unknown | Catalogue/mock harness |
| `opencode-go-google` | OpenCode Go | Google Gemini | google-gemini | `https://opencode.ai/inference/go/google/v1beta` | Required | google-models | Unknown | Unknown | Catalogue/mock harness |
| `groq` | Groq | — | openai-chat | `https://api.groq.com/openai/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `together` | Together AI | — | openai-chat | `https://api.together.xyz/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `fireworks` | Fireworks AI | — | openai-chat | `https://api.fireworks.ai/inference/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `mistral` | Mistral AI | — | openai-chat | `https://api.mistral.ai/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `xai` | xAI (Grok) | — | openai-chat | `https://api.x.ai/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `perplexity` | Perplexity | — | openai-chat | `https://api.perplexity.ai` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `cerebras` | Cerebras | — | openai-chat | `https://api.cerebras.ai/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `sambanova` | SambaNova | — | openai-chat | `https://api.sambanova.ai/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `moonshot` | Moonshot AI (Kimi) | — | openai-chat | `https://api.moonshot.ai/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `qwen` | Alibaba DashScope (Qwen) | — | openai-chat | `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `zhipu` | Zhipu AI (GLM) | — | openai-chat | `https://open.bigmodel.cn/api/paas/v4` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `minimax` | MiniMax | — | openai-chat | `https://api.minimax.io/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `nvidia` | NVIDIA NIM | — | openai-chat | `https://integrate.api.nvidia.com/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `nebius` | Nebius AI Studio | — | openai-chat | `https://api.studio.nebius.com/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `hyperbolic` | Hyperbolic | — | openai-chat | `https://api.hyperbolic.xyz/v1` | Required | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `azure-openai` | Azure OpenAI | — | openai-chat | `https://YOUR_RESOURCE.openai.azure.com/openai/v1` | Required | openai-models (deployment + apiVersion fields; manual entry supported) | Unknown | Unknown | Mocked (catalogue/config fields); live not run |
| `ollama` | Ollama | Local | openai-chat | `http://127.0.0.1:11434/v1` | Optional | openai-models | Unknown | Unknown | Mocked (keyless local + policy approval) |
| `vllm` | vLLM | Local | openai-chat | `http://127.0.0.1:8000/v1` | Optional | openai-models | Unknown | Unknown | Mocked (keyless preset catalogue) |
| `lmstudio` | LM Studio | Local | openai-chat | `http://127.0.0.1:1234/v1` | Optional | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `litellm` | LiteLLM | Proxy | openai-chat | `http://127.0.0.1:4000/v1` | Optional | openai-models | Unknown | Unknown | Catalogue/mock harness |
| `custom` | Custom OpenAI-compatible | — | openai-chat (OpenAI-compatible adapter) | none; `baseUrl` required | Optional | openai-models | Unknown | Unknown | Mocked (identity preserved, key required field, chat inference) |

Managed platform inference (`kasitek-auto` / "Nexus Default") is an
explicit self-hosted opt-in to KasiTek Cloud's free OpenRouter route, defaulting
to `openrouter/free`.
It requires `KASITEK_INFERENCE_URL` and a scoped revocable workspace grant, never
the upstream OpenRouter key. See [Set up Nexus Default managed inference](operations/managed-inference.md).
Existing agents, defaults, legacy credentials and BYOK connections are never
silently redirected, and standalone operation without `KASITEK_INFERENCE_URL`
is unchanged.

Managed web search uses the same scoped workspace grant model through the
`remote` search provider. Set `KASITEK_SEARCH_URL` on the Agent Server; the
endpoint is fixed by operator configuration and the upstream search provider
key stays in Cloud. BYOK Tavily, Brave and Exa credentials are preserved. See
[Managed web search opt-in](operations/managed-web-search.md).

Local presets require `PROVIDER_ALLOW_LOCAL_ENDPOINTS=true` on the Agent Server
(or an operator-approved reachable network endpoint). Azure deployment names and
optional `apiVersion` are validated as bounded non-secret settings; manual model
IDs remain accepted when discovery is unavailable.

### Live verification checklist (blocked here)

1. Use two distinct protocols (for example OpenAI and Anthropic, or OpenAI and
   Google Gemini) with authorized test credentials and explicit spend caps.
2. Create one connection per provider plus a second connection for one provider;
   confirm model discovery, test-before-save (no inference prompt), agent binding,
   inference, rotation, disable/revoke and restart persistence.
3. Capture redacted request evidence proving each upstream receives only its
   intended credential and record commands, SHAs, dates, models and spend.
