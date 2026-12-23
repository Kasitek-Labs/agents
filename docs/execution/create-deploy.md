# Create, test, deploy and roll back an agent

> Status: implemented pre-production contract (issue #125). The console and SDK share these public HTTP operations; console-only business actions are not allowed.

An **agent** is the unit of work. Each agent has a stable ID, zero or one **Draft** (the editable/testable candidate) and zero or one **Live** pointer (the immutable version serving ordinary new traffic). A fresh workspace does not ask for tenant IDs, project names or environments. A **project** is an optional group that answers "which agents belong together?"; it is not an environment.

## Concepts and identifiers

| Concept | Identifier | Meaning |
| --- | --- | --- |
| Agent | `agents.id` | Stable across renames, draft edits, deploys and rollbacks. |
| Current draft | `agent_drafts.id` | At most one active lifecycle draft per agent (`lifecycle_current = true`). Editing never changes Live. |
| Immutable version | `agent_versions.id` | A frozen config snapshot (`version` is monotonic per agent, starting at 1). Publishing creates a candidate; it does not activate it. |
| Deployment | `deployments.id` | A pinned binding of one version, created lazily by a deploy/activation or by a sandbox test. A deployment can exist without being Live. |
| Live pointer | `environment_pointers.id` | The one pointer that makes a deployment Live for future sessions. `revision` is a compare-and-swap guard. Existing internal scope columns are retained; new clients never supply environment IDs. |
| Deployment history | `deployment_history.id` | Append-only events (`activated`, `promoted`, `rolled_back`, `paused`, `resumed`). A version's `published`/`activated` fields are distinct. |
| Project group | `projects.id` | Optional grouping and access boundary. Renames preserve IDs. Ungrouped agents have `projectId: null`. |
| Creator attribution | `ownership_links` + `agents.created_via` | Trusted principal ID and API-key label attribution, preserved across key rotation. API keys and key hashes are never returned in agent metadata. |

A never-deployed agent has a draft and an initial version candidate, but `live: null`. A draft-only agent cannot be invoked. An unchanged Live agent reports `changeStatus: "no_changes"`; editing its draft reports `pending_changes`; a paused Live agent reports `state: "paused"` while retaining its serving version.

## State transitions

| Action | Endpoint | Required outcome |
| --- | --- | --- |
| Create | `POST /v1/workspace/agents` | Draft only. No deployment, pointer, session or job. Ungrouped unless `projectId` is supplied (or bound by a restricted key). |
| List All agents | `GET /v1/workspace/agents` | Each readable agent once across groups, including ungrouped agents; server-side search/filter/keyset pagination and permission-filtered counts. |
| Detail | `GET /v1/workspace/agents/{id}` | Draft revision/config hash, change status, Live version, pointer revision, pause state, project, safe creator, versions and history. |
| Edit draft | `PUT /v1/workspace/agents/{id}/draft` | Revision-checked save; stale saves return `409 REVISION_CONFLICT` with `currentRevision`/`currentConfigHash`. Never writes Live or versions. Digest mismatch returns `409 DRAFT_CONFLICT`. |
| Test draft | `POST /v1/agent-drafts/{draftId}/test-runs` | Fixture mode rewrites tools to echo sandbox stubs and records results separately; stale evidence is flagged when the draft changes. Live-mode tests require `agents:live-test` and explicit `live: true`. |
| Deploy | `POST /v1/workspace/agents/{id}/deploy` (or `POST /v1/agents/{id}/deploy` for a lifecycle agent) | One operation: guard draft revision/config digest/expected Live revision, validate preflight/MCP/release gates, reuse or freeze an immutable version, create/reuse deployment, CAS-activate the pointer, append history and audit. Retries with the same `Idempotency-Key` return the stored receipt. |
| Discard draft | `POST /v1/workspace/agents/{id}/draft/discard` | Restore the current Live config, or the initial version for a never-deployed agent. Revision increments; destructive confirmation is a console concern. |
| Delete draft-only agent | `DELETE /v1/workspace/agents/{id}` | Only when there are no deployments, pointer or history; otherwise `409 AGENT_HAS_DEPLOYMENT_HISTORY`. |
| Roll back | `POST /v1/workspace/agents/{id}/rollback` | Choose a previously activated deployment/version, recheck authorization, preflight and gates, CAS-move the pointer, append `rolled_back` history. Only future sessions move; draft work is preserved and flagged `staleBase` when its base no longer matches Live. |
| Pause / resume | `POST /v1/workspace/agents/{id}/pause` / `resume` | Pause/resume the agent's Live deployment. A paused agent never falls through to a draft or another deployment. |
| Move / ungroup | `PATCH /v1/workspace/agents/{id}` `{ "projectId": "..." \| null }` | Requires rights over source and destination. Draft-only agents move; agents with deployment history return `409 AGENT_MOVE_BLOCKED` with remediation. |
| Remove group | `DELETE /v1/projects/{id}` | Nonempty groups require `{ "reassignTo": "..." }` or `{ "ungroup": true }`; otherwise `409 PROJECT_NOT_EMPTY` includes `agentIds`. Groups are archived and never cascade-delete agents or history. Live-history agents block unsafe moves. |

### Deploy transaction and concurrency

The deploy operation runs in one database transaction with the agent row locked and the Live pointer row locked `FOR UPDATE`:

1. If `revision`/`If-Match` is supplied, reject a stale draft with `409 REVISION_CONFLICT` (details include `currentRevision`, `currentConfigHash`). If `expectedConfigHash` is supplied and differs, reject `409 PUBLISH_CONFLICT`.
2. If `expectedLiveRevision` (or legacy `expectedPointerRevision`) differs from the pointer revision, reject `409 REVISION_CONFLICT` (details include `currentLiveRevision`).
3. Reuse an existing immutable version with the same config hash, otherwise freeze the next version and bind tools/knowledge/MCP references.
4. Run the same preflight, MCP discovery, deployment gate policy and release-evidence checks as activation. Any blocker returns `409 ACTIVATION_BLOCKED` / `EVIDENCE_REQUIRED` / `MCP_TOOL_REMOVED`; the transaction rolls back, so the old Live pointer, version set and draft are intact.
5. Create or reuse the deployment, CAS-update/insert the pointer, append `deployment_history`, and audit `agent.deploy` + `agent.activate`.
6. Update the draft's `base_version_id`/`published_version_id` without bumping the draft revision. A concurrent edit that waited on the lock can still save against its reviewed revision afterwards, preserving newer edits.

Deployment is idempotent by resource state and optionally by `Idempotency-Key`; replaying a timed-out deploy returns the stored response and does not duplicate pointer moves, history or audit events.

### Agent answer style and tool-detail disclosure

Eligible user-facing Live and Draft root or fork chats receive one default conversational instruction, appended at execution time in `buildAgentDefinition` after the author's instructions and web-tool guidance. The instruction and example are reproduced verbatim:

> Answer directly. For simple requests, keep responses brief. Describe actions in natural language without mentioning internal tool names. Summarize relevant tool results instead of reproducing raw output, unless explicitly requested. Preserve important limitations and uncertainties.
>
> For example, if the user asks “How many projects do I have in Linear?” and the verified total is 16, say “You have 16 projects in Linear.” Avoid “I called `mcp_linear__ListProjects` and got `totalCount: 16`.”

A short precedence sentence makes the style subordinate to explicit agent contracts and permitted user output formats. Eligibility is resolved once per run by the executor (`runs.mode` Live/Draft, session `root`/`fork`, no parent run, not evaluation-isolated, not a draft test run). The same decision applies to normal execution, approval resume, retries and continuation. Delegate targets, child sessions, workflows, isolated evaluations, draft test runs and title/summary generation do not receive it. Stored instructions, model selection, deployment version and policy are unchanged, and existing chats pick it up on their next eligible run without republishing.

The eligible paths also enable Runtime `conversationalToolResults`: successful single-text MCP results reach the model as plain text and oversized tool results use one bounded plain preview through recording, compaction and request trimming. Structured, mixed, annotated and error results keep the existing safe path; events, artifacts, caches and approvals are unchanged. Set `config.communicationRule: false` to opt a version out of both the instruction and this presentation.

The instruction is presentation guidance only: it never relaxes access control or redaction and steps aside when the user requests technical detail, code, exact JSON or a legitimate identifier. See [communication-rule.md](architecture/communication-rule.md) for verification evidence, limitations and rollback.

## Wire examples

```bash
# Create an ungrouped draft-only agent through the SDK
curl -X POST "$BASE/v1/workspace/agents" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"name":"Campaign Strategist","config":{"instructions":"Plan campaigns.","model":{"model":"deterministic"}}}'
# -> 201 { agent: { id, draft: { id, revision: 1, configHash }, live: null, changeStatus: "draft_only" }, versionId, version: 1, ... }

# Edit the current draft (revision guard)
curl -X PUT "$BASE/v1/workspace/agents/$AGENT/draft" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"config":{"instructions":"Plan campaigns v2.","model":{"model":"deterministic"}},"revision":1,"expectedConfigHash":"..."}'

# Test the draft in the Playground/sandbox (no Live effect)
curl -X POST "$BASE/v1/agent-drafts/$DRAFT/test-runs" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"mode":"fixture","content":"Draft a launch plan"}'

# One Deploy operation with guards and idempotency
curl -X POST "$BASE/v1/workspace/agents/$AGENT/deploy" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: launch-2026-12-17" \
  -d '{"revision":2,"expectedConfigHash":"...","expectedLiveRevision":0}'
# -> 201 { id: deploymentId, deploymentId, versionId, version: 2, pointer: { deploymentId, revision: 1 }, ... }

# Invoke ordinary traffic by stable agent ID (never creates an implicit deployment)
curl -X POST "$BASE/v1/sessions" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"agentId":"'$AGENT'","title":"Live chat"}'
# Before Deploy -> 409 { error: { code: "AGENT_NOT_DEPLOYED" } } with zero sessions/jobs/deployments created.

# Roll back only this agent (Live chats follow on their next message)
curl -X POST "$BASE/v1/workspace/agents/$AGENT/rollback" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"expectedLiveRevision":1}'
```

## Permissions and key restrictions

New least-privilege grants are independent; legacy `agents:write` remains a combined compatibility grant for old clients:

| Capability | Grants accepted |
| --- | --- |
| Read inventory/detail | `agents:read`, `agents:author`, or admin |
| Author create/edit/move/discard/delete | `agents:author` (or legacy `agents:write`) |
| Test draft | `agents:test` (or legacy `agents:write`); live tests also require `agents:live-test` |
| Deploy/rollback/pause/resume | `agents:deploy` (or legacy `agents:write`) |
| Invoke/create session | `agents:invoke` (or legacy `sessions:write`) |

A creation-only key (`agents:author`) cannot test, deploy or invoke. `POST /v1/api-keys` accepts `projectId` to bind a key to one group on the server. The restriction is not a header: attempts to pass another `projectId` through body, query, headers or target IDs fail with `403 KEY_PROJECT_RESTRICTED` (or a non-enumerating `404` for resource reads). Key rotation preserves `projectId`, ownership attribution and history; the old key is revoked immediately.

`GET /v1/workspace/agents` accepts `projectId`, `ungrouped=true`, `q`, `state` (`draft_only`, `live`, `no_changes`, `pending_changes`, `paused`), `limit`, `cursor` and `workspaceTenantId`. Cursors are bound to caller, filters and grants. Counts are permission-filtered (`all`, `ungrouped`, `live`, `draftOnly`, `pendingChanges`, `paused`, `filtered`, `byProject`). Every row includes `can` flags so the console can disable actions without guessing authority.

Multi-tenant and delegated callers are filtered by tenant, principal, operator grants and key group restrictions on reads, writes, search, counts, history and deep links. A project filter is never an authorization check by itself.

## Entry-point resolution matrix

| Entry point | Resolution for lifecycle agents | Legacy compatibility |
| --- | --- | --- |
| Direct `POST /v1/sessions` with `agentId` | Live pointer only; `AGENT_NOT_DEPLOYED` if absent. Paused pointer stays paused. | Legacy `lifecycle_mode=false` agents keep pointer → recent explicit deployment → implicit latest-version deployment (bounded compatibility path). |
| Direct `POST /v1/sessions` with `deploymentId` | Deployment must belong to the agent/tenant and caller permissions; the session is pinned to `deployment_id` (use `pinned: true` with `agentId` to pin to the creation-time pointer). | Existing explicit-deployment callers unchanged. |
| Session messages, streams, retries, approvals, resumes, worker/scheduled runs | Unpinned Live sessions resolve the agent's active deployment on each new message; pinned sessions use their pinned deployment. Run rows keep the deployment/version that executed. Draft turns use the latest saved draft. Paused deployments deny tool effects. | Existing non-paired sessions are marked pinned on migration; new unpinned chats follow the pointer. |
| Embedded browser sessions `POST /v1/embedded-sessions` | With `agentId`, resolves Live pointer only; `AGENT_NOT_DEPLOYED` if absent. Renewal refuses a superseded pointer. | Legacy deployed agents keep existing resolution. |
| Workflows/triggers | Bind an explicit deployment/revision at creation; they do not guess a version from an agent ID. | Unchanged. |
| Evaluations | Target `agentId` + explicit `versionId`; mock/sandbox runs use that immutable candidate and never move Live. | Unchanged. |
| Knowledge, credentials, approvals, audit, evaluations | Scoped through the agent's effective project/group authorization context; secrets are referenced, never copied on move. Configuration changes leak into Live only through a new immutable version. Immediate safety controls (revoked credentials/grants, paused deployments, disabled connections, removed MCP tools) still deny at execution time. | Existing scoped resources remain compatible. |
| SDK | `createAgent` without an environment uses the workspace contract; `listWorkspaceAgents`, `getWorkspaceAgent`, `updateWorkspaceAgentDraft`, `discardWorkspaceAgentDraft`, `deleteWorkspaceAgent`, `deployWorkspaceAgent`, `rollbackWorkspaceAgent`, `pauseWorkspaceAgent`, `resumeWorkspaceAgent`, `createAgentSession` are available. | Scoped SDK calls that include `environmentId` still call `/v1/agents` with scope headers. |

## Upgrade path and compatibility

Migration `0062_agent_workspace_lifecycle` is additive:

- `projects.archived_at` lets removed groups disappear without deleting agents/history.
- `agents.lifecycle_mode` defaults `false`, marking existing rows as legacy; `agents.created_via` records trusted attribution.
- `agent_drafts.lifecycle_current` defaults `false` and has a partial unique index for one current lifecycle draft per agent; existing draft history rows remain valid.
- `api_keys.project_id` stores a server-bound group restriction with a tenant-safe composite FK.

Run the read-only inventory before cutover and retain its output with release evidence:

```bash
DATABASE_URL=... pnpm lifecycle:inventory
```

It reports counts and affected IDs (no secrets) for default projects/environments, null/partial scopes, multiple active drafts per agent, scoped pointers, multiple pointers per agent, legacy deployments without pointers, paused Live agents and conflicting bindings. It never guesses Live from the newest version, merges agents by name, discards drafts or broadens access; ambiguous records remain on the legacy path for explicit operator review.

Compatibility and deprecation plan:

1. Legacy `POST /v1/agents`, explicitly scoped `GET /v1/agents`, scoped drafts and legacy activation/rollback routes remain supported for `lifecycle_mode=false` agents and explicitly scoped clients.
2. New unscoped SDK `createAgent` calls use the Draft/Live workspace contract. Existing scoped calls with `environmentId` stay on `/v1/agents`.
3. Legacy implicit latest-version session creation is confined to `lifecycle_mode=false` rows; a documented removal window can drop it after operators migrate. No new console flow uses it.
4. `GET /v1/agents` still returns the explicitly scoped legacy view; All agents uses `GET /v1/workspace/agents`. Console/API parity is enforced by the headless route inventory and OpenAPI tests.

## Upgrade rehearsal and rollback

1. Back up PostgreSQL, run `pnpm migrate`, and run `pnpm lifecycle:inventory` on a copy of production data.
2. Resolve/review mismatches (partial scopes, multiple pointers, unscoped deployments) before enabling the new console flow. Existing traffic continues using legacy records untouched.
3. Deploy API/SDK/console together. Verify a draft-only agent returns `AGENT_NOT_DEPLOYED`, a restricted key cannot escape its group, and deploy/rollback only moves that agent.
4. Reconcile releases made after cutover from `environment_pointers`, `deployment_history` and `audit_log` (`agent.deploy`, `agent.activate`, `agent.rollback`); all writes are transactional and idempotent receipts live in `idempotency_receipts`.
5. Application rollback is code-only: leave additive columns in place (they default for old code). Do not drop columns or restore over newer writes without reconciling Live pointers and history.

## Ripple reference integration

See [`examples/growth-workspace`](../../examples/growth-workspace/README.md) for an executable SDK-only flow: create the Ripple group, issue a group-restricted backend key, create Campaign Strategist and Content Writer without environment IDs, test a draft, deploy v1, edit/deploy v2, verify a pinned existing conversation, and roll back only Campaign Strategist. The same journey is asserted end-to-end in `test/workspace-agent-lifecycle.test.ts`.

## Verification

- `test/workspace-agent-lifecycle.test.ts` — reference journey, ungrouped/draft-only `AGENT_NOT_DEPLOYED` with zero side effects, restricted-key overrides, least-privilege grants, key rotation, group move/remove, pinned sessions, rollback/pause, race/idempotency/gate rollback, upgrade inventory and tenant isolation.
- `test/headless-parity.test.ts`, `test/openapi-contract.test.ts`, `test/sdk-contract.test.ts`, `test/react-console-parity.test.ts` — contract/SDK/console parity coverage.
- `test/scopes-api.test.ts`, `test/agent-drafts.test.ts`, `test/deployment-activation.test.ts`, `test/server.test.ts` — legacy compatibility path.
- `pnpm --dir sdk/typescript build && pnpm --dir sdk/typescript test`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test`.

## Diagram

![Create and deploy an agent](../diagrams/04-create-deploy.svg)

[Editable Mermaid source](../diagrams/04-create-deploy.mmd) · [Documentation index](../README.md)
