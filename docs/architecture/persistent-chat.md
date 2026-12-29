# Persistent agent chat

Status — implemented December 2026. See [the implementation plan](persistent-chat-plan.md) for the release goal and gates.

## Schema choice

Chats extend the existing unified `sessions` row and `session_transcript` instead of introducing a second authoritative conversation store.

- `sessions.session_id` is the stable user-facing chat ID.
- Migration `0070_persistent_chat.sql` adds chat metadata to `sessions`: mode (`live`/`draft`), stable owner, origin, `title_manual`, archive/delete state, optimistic `revision`, `last_activity_at`, draft snapshot references and model connection override.
- Migration `0072_chat_deployment_follow.sql` adds `sessions.deployment_pinned` and per-run deployment provenance (`runs.deployment_id`, `runs.agent_version`, `runs.version_source`).
- Migration `0078_session_reasoning_effort.sql` adds `sessions.reasoning_effort` for the model picker's selected reasoning effort; null means automatic/provider default and each turn records the effective value in `runs.input.reasoningEffort`.
- `session_transcript` remains the single authoritative message transcript. Draft and Live chats use the same ordered transcript contract.
- `runs` records per-turn provenance: client request ID, attempt/retry link, resolved model/provider metadata, draft revision/config hash, mode, agent version reference, deployment reference and version source. Provider secrets and internal model traces are not stored in transcripts or provider metadata.
- `chat_requests` stores owner-scoped client request receipts so a lost create/send response replays the same chat and turn.
- Scoped indexes cover recent activity with a `(updated_at, session_id)` tie-breaker, title/transcript search and per-session attempt history.

Draft chats never reference an ephemeral deployment from the durable session row. Each turn captures the latest saved draft revision/config hash before execution, records it on the run, persists the visible result through the normal transcript commit, and only then removes the ephemeral sandbox deployment. One-off `/v1/agent-drafts/{id}/test-runs` behavior is preserved for existing clients.

## Ownership and privacy

Identity is derived from verified credentials in `packages/core/src/chat.ts`, never from a rotating token, browser key or pairing ID:

- API keys/UI login: verified local principal.
- Paired Cloud users: verified Cloud issuer + workspace + subject (not the local pairing ID or access token).
- Embedded browser sessions: host-verified `businessSubject` when present; otherwise isolated by service principal. Legacy deployment-scoped host-created sessions remain reachable by an embedded token bound to the same deployment/agent.

Chats are private by default. Every route resolves the session owner before returning data or accepting mutations, then checks current agent/workspace permissions and project/environment scope. This covers list/search, open, messages, retry/stop/control, transcript, tree, fork, activity and activity streams, generic run/run-event routes, run timeline views/exports/streams, approvals, exports and delete/archive. Foreign, missing and deleted chats return 404 without revealing existence. Internal/child/embedded sessions are excluded from personal history by default. Workspace administrators retain explicit privileged read/audit access by ID where existing operational flows require it; personal list/search remains owner-filtered.

Backfill only assigns ownership to legacy Live root/fork sessions with provable origin (published deployment, not a draft test sandbox) and a unique owner (ownership-link creator or sole run principal). Ambiguous sessions keep a null owner and stay out of personal history.

## API and SDK contract

The public contract is published in `docs/openapi.json` (`docs/openapi.source.json`) and `sdk/typescript`.

| Operation | Route |
| --- | --- |
| Create, optionally with first message and `clientRequestId` | `POST /v1/sessions` (`pinned: true` or `deploymentId` pins; otherwise Live follows the active deployment) |
| List, filter (`agentId`, `mode`, `archived`, `q`) and stable cursor pagination | `GET /v1/sessions` |
| Open ordered messages (`before`/`after`/`limit`), latest run and context notice | `GET /v1/sessions/{id}` |
| Rename, model override/reset, archive/restore, optimistic revision conflict | `PATCH /v1/sessions/{id}` + `/archive`, `/restore` |
| Delete immediately and stop active work | `DELETE /v1/sessions/{id}` |
| Send with `clientRequestId` retry semantics | `POST /v1/sessions/{id}/messages` |
| Retry last failed turn as a distinct attempt | `POST /v1/sessions/{id}/retry` |
| Manually continue a length-truncated reply | `POST /v1/sessions/{id}/continue` |
| Stop active run | `POST /v1/sessions/{id}/stop` |
| Resume/reconcile events | `GET /v1/sessions/{id}/events/stream` (Last-Event-ID / `after`, snapshot reconciliation) |

Compatibility details:

- A second simultaneous send in one chat returns `409 CHAT_BUSY` with `retryable: true` and the active run ID; independent chats run concurrently.
- Stale updates from another tab/device return `409 REVISION_CONFLICT` with `details.currentRevision`.
- Create sends short first-message titles immediately; model-generated titles only replace non-manual titles. Manual renames are preserved. Greeting/acknowledgement-only first turns stay pending instead of becoming permanent titles; a failed/timed-out model title call (15s timeout) also stays pending and retries after a later completed turn. Session list/detail expose `titlePending` so Nexus can refresh the sidebar once the generated title lands.
- Retry reuses the existing user turn row, restores it to context, and records a new run with `attempt + 1` and `retry_of_run_id`; user text is not duplicated.
- Stop/delete cancel active provider work, stop late events from restoring deleted chats, and remove deleted chats from history, search and context immediately.
- Live chats follow the active deployment on each new turn. `409 DEPLOYMENT_UNAVAILABLE` means a pinned or active deployment is no longer resolvable in scope; history remains readable.
- Chat model selections may include a provider-advertised `reasoningEffort`. Omitting it (or clearing it with a model selection) selects automatic/provider default. Reads expose `session.reasoningEffort: string | null`; unsupported effort levels or efforts on models without advertised levels return `400 INVALID_REASONING_EFFORT`. Switching a chat to a different deployment connection clears both the model override and its reasoning effort.
- `409 CHAT_BUSY` still applies while a run is active, so a deployment change cannot race an in-flight turn in the same chat.
- Safe chat activity projection (`GET /v1/runs/{id}/activity?view=activity` and the `view=activity` SSE streams) exposes `message.completed` boundaries with public assistant `content`, `turn`, `messageId`, `hasToolCalls` and `toolCallIds` only (no raw tool arguments or reasoning), and never projects private `reasoning.delta`. Historical `includeDeltas=0` responses omit `text.delta` chunks while retaining `message.completed` boundaries.
- The SDK exposes `createChat`, `listChats`, `searchChats`, `getChat`, `updateChat`, `archiveChat`, `restoreChat`, `deleteChat`, `sendChatMessage`, `retryChat`, `continueChat`, `stopChat`, `streamChatEvents` and a standalone `sdk/typescript/examples/persistent-chat.ts` example that starts two chats and resumes one from a new process.

## Output length and manual continuation

Provider output limits are not imposed by the chat API. The agent's optional `model.maxOutputTokens` is forwarded unchanged; otherwise the provider decides its own output length. When a provider stops because it reached that limit, the runtime records `finishReason: "max_tokens"` on the run and the committed final assistant message is stored with metadata `{ finishReason: "max_tokens", truncated: true, resumable: true }`. This metadata is part of the persisted transcript, so clients can render the same state after reload.

`POST /v1/sessions/{id}/continue` is the only continuation path. It returns `409 NOTHING_TO_CONTINUE` unless the latest visible assistant message carries those flags, and `409 CHAT_BUSY` while a run is active. A successful call creates a new run with a hidden continuation prompt (kept in model context, `ui_visible = false` in the transcript) and produces a new visible assistant message. There is no automatic retry, replay or continuation, and a length stop that also emitted tool calls is not marked resumable because its text is not the complete final answer.

Draft and Live chats share the same behavior and the same server-side check. Nexus Chat shows **Continue generating** only for that flagged final message and only when no run is active or sending.

## Draft and Live context

Draft and Live histories are separate sessions. Draft turn context is built on the server from the selected chat transcript only; browser prompt concatenation is removed for durable chats. The runtime context policy budgets tokens and preserves complete recent turns while the full transcript remains saved. Failed/cancelled attempts are excluded from replay, and the session detail exposes context/compaction notices so the UI can show when earlier history is outside the context window.

Draft runs use the latest saved draft on each turn, strip managed-memory bindings and simulate tools in fixture mode by default (live tool tests remain explicitly grant/confirmation gated). Publishing/deploying never moves Draft messages into Live and leaves Draft history readable.

## Live deployment tracking

A Live chat follows the agent's currently active deployment on each new message, including after a deploy or rollback. The chat ID and transcript never change; each accepted turn snapshots the deployment, version and version source on its `runs` row before execution. The active deployment is resolved from the scoped `environment_pointers` row for the chat's agent.

- **In-flight work** keeps the run's `agent_version_id` and `deployment_id` even if the pointer moves while the run is executing.
- **Idempotent replays** return the original run and do not re-resolve or move the chat.
- **Pin a chat** with `deploymentId` (the deployment to pin) or `pinned: true` (pin to the deployment resolved at creation). Pinned chats are for tests, evaluations and long-running comparisons; embedded browser sessions are pinned automatically.
- **Existing API/embedded chats** created before this change stay on their starting deployment. Existing paired Nexus chats begin following the active deployment. New chats created with an explicit `deploymentId` (evaluation/test targets) or by an embedded host stay pinned; other new Live chats follow.
- **Draft chats** never use deployment tracking; they continue to use the latest saved draft per turn.
- **Scope, permissions and pause** are re-evaluated on every turn. The resolved deployment must be in the chat's project/environment scope, the agent must still permit invoke, and deployment pause and tool grants continue to be enforced by the execution access gate.
- **Tool set and config** come from the resolved version's bindings on each turn, so a newly deployed tool set is available on the next message and disappears again after rollback.
- **Model overrides** are validated against the resolved deployment. A chat-level override that belongs to a different provider connection is cleared for that turn and the deployed model is used.
- The Chat API exposes `deploymentPinned`, `deploymentVersion`, `activeVersion`, `effectiveVersion` and `versionSource`; each transcript message carries the `version` and `deploymentId` that produced it so clients can render accurate headers and inline version transitions.

## Retention and purge

- Archive is reversible and never deletes messages.
- Delete is immediate for product surfaces: `deleted_at` hides the chat from history/search/context/streams/exports; active runs are cancelled; `chat_requests` and session idempotency rows are removed.
- `pnpm cleanup` (and the `CLEANUP_INTERVAL_MS` loop) runs the hard-purge job `purgeDeletedChats` in addition to general retention. It hard-deletes soft-deleted chats once `deleted_at` is older than `CHAT_PURGE_RETENTION_DAYS` (defaults to `RETENTION_DAYS`, 30 days). `DRY_RUN=true` prints the same counts without deleting.
- The purge is one transaction and skips tenants under `legal_hold`, plus any chat whose session tree still has an active run, pending outbox job or pending approval. It deletes root/fork chats and their internal child sessions together with ownership links, transcripts, checkpoints, messages, state, chat requests, draft test runs, runs and dependent run/engine events, activity events, approvals/decisions/signoffs/dispatch, outbox jobs, idempotency rows, frontend tool invocations, interaction requests, private connector invocations, knowledge retrieval logs/feedback.
- Usage/cost records, evaluation/release evidence, audit logs and backups are not chat transcript storage and remain under their separate retention policies; backups follow the documented backup retention window. Until purge, delete remains a logical deletion and UI copy says the chat is removed immediately from product surfaces; legal-hold and backup-retention exceptions are explained in the UI.

## Memory experiments

Cross-chat recall remains opt-in and independent of transcript persistence. Chat works with memory disabled. A chat only gets managed memory when its agent version references a `memoryBindingId` and the session supplies a memory subject, or when memory is explicitly used through the record API/SDK; Draft chats never write to production memory. See [memory-control-plane.md](../memory-control-plane.md) for the binding, inspection, activity and forgetting contract and the paired experiment procedure.
