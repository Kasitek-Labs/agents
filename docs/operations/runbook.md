# Operations runbook

## Start

```bash
pnpm migrate
pnpm build
pnpm start:api
EXECUTION_MODE=queue pnpm start:worker
```

For engine mode:

```bash
EXECUTION_MODE=engine ENGINE_URL=... ENGINE_TOKEN=... pnpm start:api
EXECUTION_MODE=engine ENGINE_URL=... ENGINE_TOKEN=... pnpm start:engine-dispatcher
EXECUTION_MODE=engine ENGINE_URL=... ENGINE_TOKEN=... pnpm start:engine-reconciler
EXECUTION_MODE=engine ENGINE_URL=... ENGINE_TOKEN=... pnpm start:engine-event-projector
EXECUTION_MODE=engine ENGINE_URL=... ENGINE_TOKEN=... pnpm start:engine-worker
```

Engine-mode topology:

- `start:api` accepts runs and commits the run + outbox row.
- `start:engine-dispatcher` submits queued runs to the engine.
- `start:engine-worker` leases and executes runs. Use at least two slots for delegated
  child tasks so a parent can wait while a child runs:
  `ENGINE_WORKER_CONCURRENCY=4`.
- `start:engine-reconciler` repairs server status from engine terminal state.
- `start:engine-event-projector` copies engine events into `engine_run_events`.

For per-tenant engine deployments, set `ENGINE_TENANTS_JSON` with a tenant → engine
connection map. Each tenant engine has its own queue, rate limit, key, and retention
boundary. Tenants without an override use the default engine.

## Failure recovery by execution mode

When a run fails, start from the run record and its events:

```bash
curl -H "Authorization: Bearer $KEY" "$BASE/v1/runs/$RUN_ID"
curl -H "Authorization: Bearer $KEY" "$BASE/v1/runs/$RUN_ID/events"
curl -H "Authorization: Bearer $KEY" "$BASE/v1/runs/$RUN_ID/activity"
curl -H "Authorization: Bearer $KEY" "$BASE/v1/run-timelines/$RUN_ID"
curl -H "Authorization: Bearer $KEY" "$BASE/v1/operations/incidents/lookup?q=$RUN_ID"
```

A failed run reports a structured error (`code`, `message`, `retryable`), the
run events and activity stream show retries and terminal transitions, the run
timeline collects the correlated failures and receipts, and the audit log keeps
the `run.submit` receipt. Queue and engine failures with an outbox job can be
replayed with `POST /v1/outbox/<id>/replay`, which resets the job to `pending`
and a failed run to `accepted`; completed and cancelled runs are not
resurrected. Inline failures have no outbox job: fix the cause and send a new
message or run.

| Mode | Where execution happens | Recovery behavior | Safe operator action |
|---|---|---|---|
| `inline` | API process | No background worker or lease; an API crash loses in-flight work. | Inspect the failed run, fix the cause (provider credential, tool, approval), then send a new message or run; there is no outbox job to replay. |
| `queue` | Separate worker (`start:worker`) claiming outbox rows with `FOR UPDATE SKIP LOCKED` | Claims carry `lease_owner`, attempt fencing token and `lease_expires_at`; expired claims are reclaimed to `pending` and runs move to `retrying`. A stale worker cannot commit after losing its claim. | Inspect `GET /v1/outbox?status=dead`; `POST /v1/outbox/<id>/replay` resets a dead job and failed run; `POST /v1/outbox/reclaim` releases expired claims. |
| `engine` | Dispatcher submits outbox rows to the Execution Engine; engine workers lease and journal steps; reconciler and event projector repair projections | The engine owns durable step journals, leases, retries and suspension; the dispatcher submits idempotently and the reconciler repairs terminal status. | Use `GET /v1/run-timelines/$RUN_ID` and the engine run inspector; check dispatcher/reconciler/projector health; replay the dispatcher outbox job with `POST /v1/outbox/<id>/replay` after the engine reports a terminal failure. |

Tool side effects are claimed in `tool_effects` by `(tenant, tool, runId:callId)`
before invocation; a completed claim returns the stored result without calling
the external tool again, but exactly-once external effects remain
provider-dependent. See [dead local jobs](#dead-local-jobs) and
[replaying a failed engine submission](#replaying-a-failed-engine-submission).

## Account recovery and password changes

Signed-in email/password accounts change their own password in **Settings →
Account → Account & security**. The current session remains valid; other
browser sessions and `ui-login` keys are revoked. Programmatic and OAuth API
keys remain valid.

If an operator is locked out, reset the password locally on the API host:

```bash
DATABASE_URL=postgresql://... pnpm account:reset-password --email admin@example.com
# scripted, one password line on stdin:
printf '%s\n' "$NEW_PASSWORD" | DATABASE_URL=postgresql://... pnpm account:reset-password --email admin@example.com --password-stdin
```

The tenant defaults to `SERVER_TENANT_ID`; add `--tenant <id>` when needed.
The command uses hidden TTY input by default, validates the existing password
policy, updates the scrypt hash, and revokes all browser sessions and
`ui-login` keys for that account. It reports the account status (without
changing it) and redacted counts as JSON. Exit codes: `0` success, `1`
unexpected/database error, `2` invalid input/password, `3` account not found.
Never pass passwords as command-line arguments. Configure `SMTP_URL` or
`RESEND_API_KEY`, `MAIL_FROM` and `PUBLIC_BASE_URL` to enable account emails
(password reset and team invitations); the operator command remains the
break-glass recovery path.

## Agent lifecycle upgrade and recovery

Agent groups (projects) are optional; operators never need to name
environments for normal hosted Nexus/SDK use. Before enabling the Draft/Live
hosted Nexus UI on an existing database, run the read-only inventory and retain its
JSON output with release evidence:

```bash
DATABASE_URL=... pnpm lifecycle:inventory
```

The inventory reports default scope records, null/partial scopes, multiple
active drafts, scoped/multiple pointers, legacy deployments without pointers,
paused Live agents and conflicting bindings without exposing secrets. Resolve
ambiguous records explicitly; do not guess Live from the newest version or
delete drafts. Legacy `POST /v1/agents`, scoped `GET /v1/agents` and implicit
latest-version session creation remain available only for legacy rows during
the documented compatibility window.

Recovery:

- **Agent not deployed:** ordinary invocation returns `409 AGENT_NOT_DEPLOYED`.
  Open the agent in hosted Nexus or call the deploy operation; do not create a
  deployment by hand.
- **Stale draft conflict:** reload the agent, reconcile the newer revision and
  save again. Never overwrite by forcing a revision.
- **Failed deploy/gate:** the previous Live pointer is unchanged because deploy
  is transactional. Fix the reported blockers (provider/tool/MCP/evidence) and
  retry with the same reviewed revision/config digest.
- **Rollback:** rolls back only the selected agent and preserves drafts. Live
  chats keep their id and history and use the rolled-back deployment on their
  next message; in-flight turns finish on their original version. Explicitly
  pinned chats (tests/evaluation/embedded) stay on their pinned deployment.
- **Group removal:** nonempty groups require explicit reassignment or
  ungrouping. Agents with deployment history are blocked from group moves;
  create a new agent in the destination group instead.

See `docs/execution/create-deploy.md` for the full state machine, wire
examples and deprecation plan.

## Health

- `GET /health`
- `GET /ready`
- `GET /metrics` with bearer auth

## MCP connections

MCP connectors are configured in Settings → Tools. Workspace credentials are shared by all agents in the tenant.
Pre-registered OAuth apps are configured once per official provider family (Google, Slack, GitHub, Asana, PayPal, Box)
in **Settings → OAuth apps** or through deployment env/`ServerConfig.mcp.oauthApps`; see
[`mcp-oauth-apps.md`](mcp-oauth-apps.md) for setup, token binding, cleanup and the Google guide. Automatic providers
such as Linear keep using SDK DCR/CIMD with no OAuth app setup.

- `GET /v1/mcp/health` reports connection counts by status.
- A `needs_auth` connection must be reconnected with `POST /v1/mcp/connections/{id}/oauth/start` or from the UI.
- Changing an OAuth app client ID invalidates refresh for connections issued by the previous client; secret-only rotation with the same client ID refreshes without reconnect.
- `POST /v1/mcp/connections/{id}/discover` refreshes the cached tool list.
- Deleting a connection that an agent version references disables it instead of breaking the agent. Detach it from the agent, then delete it.
- Tokens and client secrets are encrypted with `SECRETS_KEY`; rotate the key only with a planned credential reset.
- CIMD and pre-registered OAuth apps require a stable HTTPS `PUBLIC_BASE_URL` in production. All API/worker processes must share the same deployment OAuth env, public URL and secrets key.
- `MCP_ALLOW_PRIVATE_URLS=true` is required for local or private-network MCP servers. Keep it false in production.

Legacy per-connection OAuth client removal (run dry-run first, then execute under OAuth quiescence):

```bash
DATABASE_URL=postgresql://... pnpm oauth-apps:scrub-connection-clients --dry-run
DATABASE_URL=postgresql://... pnpm oauth-apps:scrub-connection-clients --execute
```

Mock Compose smoke (mock MCP + OAuth provider):

```bash
pnpm smoke:mcp
```

MCP tools require a managed connection. Recreate URL-only tools through Connections and rebind affected agents before rollout.

## Backup/restore

Back up the server PostgreSQL database as one unit. The execution engine owns separate
journal storage; back it up using its own procedure. Restore the server database
before restarting API/worker/engine processes.

Validate locally with:

```bash
DATABASE_URL=postgresql://... pnpm backup:check
```

If the client `pg_dump` is older than the server, set `PG_DUMP=/usr/lib/postgresql/<major>/bin/pg_dump`.

## Release checklist

- `pnpm typecheck`
- `pnpm build`
- `DATABASE_URL=... pnpm test`
- run migrations on the target database
- smoke `/health`, `/ready`
- create agent, deploy, session, message
- verify SSE reconnect
- verify approval and cancellation
- verify MCP catalogue, custom MCP discovery, OAuth reconnect, and agent attachment
- run one live model smoke test
- verify backup/restore procedure

## MCP release gate

- [ ] Catalogue entries have been verified against the real provider with a test account.
- [ ] `PUBLIC_BASE_URL` is HTTPS and the OAuth callback is registered with every provider.
- [ ] `MCP_ALLOW_PRIVATE_URLS=false` in production.
- [ ] Migrations `0018`, `0019` and `0074` are applied.
- [ ] Legacy per-connection OAuth client cleanup `--dry-run` and `--execute` ran under OAuth quiescence and a repeat run was a no-op.
- [ ] Deployment OAuth apps are identical on all API/worker processes and required connections were reconnected after client ID changes.
- [ ] Mock MCP/OAuth smoke and load tests pass in the target environment.
- [ ] `MCP_CONNECTIONS_ENABLED` and `MCP_CATALOGUE_ENABLED` match the rollout plan.

## Tenant quotas and throttling

Quotas are optional and unlimited when unset. Set them through the admin API:

```bash
curl -X PUT -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"maxAgents":100,"maxConversations":1000,"maxRuns":10000,"maxSessions":100,"maxToolCalls":50000}' \
  "$BASE/v1/quotas"
```

Use `RATE_LIMIT_STORE=postgres` for a shared limiter across API replicas. The API
returns `429` with `retry-after` for rate limits and `QUOTA_EXCEEDED` for quotas.

## Retention and tenant data

Set legal hold before an investigation:

```bash
curl -X PUT -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"enabled":true}' "$BASE/v1/tenant/legal-hold"
```

Export or delete a tenant (admin only):

```bash
curl -H "Authorization: Bearer $KEY" "$BASE/v1/tenant/export"
curl -X DELETE -H "Authorization: Bearer $KEY" "$BASE/v1/tenant"
```

Deletion is refused for legal hold or active runs. Retention runs via
`pnpm cleanup` or a loop with `CLEANUP_INTERVAL_MS`; it skips tenants under
legal hold. Set `CHAT_PURGE_RETENTION_DAYS` to control hard-purge of chats
soft-deleted longer than that window (defaults to `RETENTION_DAYS`, 30 days);
`DRY_RUN=true pnpm cleanup` reports counts without deleting. Soft-deleted chats
past the window are purged only when no active run, pending outbox job or
pending approval remains; audit logs, usage records, evaluation evidence and
backups retain their separate policies.

## Dead local jobs

Queue-mode jobs move to `dead` after bounded retries. Inspect and replay:

```bash
curl -H "Authorization: Bearer $KEY" "$BASE/v1/outbox?status=dead"
curl -X POST -H "Authorization: Bearer $KEY" "$BASE/v1/outbox/<id>/replay"
curl -X POST -H "Authorization: Bearer $KEY" "$BASE/v1/outbox/reclaim"
```

Replay resets a failed run to `accepted`; completed/cancelled runs are not
resurrected. Reclaim releases expired running claims for another worker.

## Stuck approvals

Engine-mode approvals are written to a durable outbox. Inspect and replay:

```bash
curl -H "Authorization: Bearer $KEY" "$BASE/v1/approval-outbox?status=failed"
curl -X POST -H "Authorization: Bearer $KEY" "$BASE/v1/approval-outbox/<id>/replay"
```

## Retention

Define retention for session transcripts, runs, events, sessions, and engine journals.
Delete by tenant and age; never delete rows needed by an in-flight run.

## Engine TLS and credentials

- Terminate public TLS at the reverse proxy/load balancer.
- The Node engine client uses Node's system trust. For a private CA, set
  `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` on API, dispatcher, reconciler, projector,
  and worker processes.
- Client-certificate mTLS is terminated at the proxy in the current deployment.
- Per-tenant engine connections carry their own token/tenant ID via
  `ENGINE_TENANTS_JSON`. Rotate by rolling the engine deployment and the server
  processes together; there is no live token hot-reload yet.

## SSE and scale

API replicas poll shared PostgreSQL for committed run and knowledge events
using the `Last-Event-ID` cursor (about 250 ms run-event and 500 ms
knowledge-event latency), so no sticky sessions or Redis relay are required
([ADR 0009](../decisions/0009-multi-replica-sse.md)). Use
`RATE_LIMIT_STORE=postgres` when running more than one API replica; the default
in-memory limiter is per replica. Engine workers can scale independently; the
engine queue is the coordination point.

## Alerts

Alert on:

- pending outbox jobs older than the dispatch SLO;
- failed outbox jobs / `ENGINE_SUBMIT_FAILED`;
- engine executions failed or retrying above baseline;
- lease-expiry rate;
- budget-exceeded rate by tenant;
- engine queue depth and worker availability;
- tenant request throttling and dispatcher/reconciler lag.

## Rollout and rollback

1. Enable engine mode for one tenant via `ENGINE_TENANTS_JSON`.
2. Keep the queue worker available as a rollback path.
3. Run a staging tenant through the child-run/crash/approval matrix.
4. Verify engine status and server projections converge.
5. Roll back by removing the tenant override and returning it to queue mode;
   reconcile any in-flight engine runs before deleting their data.

## Retention

Each tenant engine deployment has its own database and retention boundary. Purge
terminal executions with the engine admin purge endpoint, then purge the matching
server run rows/events by tenant. Never delete rows needed by an in-flight run.

## Replaying a failed engine submission

```bash
pnpm replay:outbox <outbox-job-id>
```

This resets the job to pending, clears the failed run error, and returns the run to
queued. Submission is idempotent by run ID, so replaying an already-accepted run is
safe.


## Engine backup and restore

Back up the server PostgreSQL database and each tenant engine database separately.
For an engine restore:

1. Stop dispatcher and worker processes.
2. Restore the engine database and the server database to compatible points.
3. Start the reconciler and event projector.
4. Requeue unmatched queued runs from the outbox, or mark them failed.
5. Verify `/ready`, engine `/health`, and one synthetic run.

Alert rules live in `ops/prometheus-alerts.yml`; wire them into the deployment's
Prometheus/Alertmanager.

## High availability

- API: stateless behind a load balancer. Set `RATE_LIMIT_STORE=postgres`; SSE
  streams poll shared PostgreSQL with a `Last-Event-ID` cursor, so no sticky
  sessions are required ([ADR 0009](../decisions/0009-multi-replica-sse.md)).
- Workers: scale horizontally. Use separate worker pools per tenant engine.
- Dispatcher/reconciler/projector: run at least one of each; they are safe to
  duplicate because jobs are leased and projections are idempotent.
- Engine: multiple engine replicas may share a PostgreSQL store; leasing uses
  `FOR UPDATE SKIP LOCKED`. Each process still serializes its own API calls.
- PostgreSQL: use the operator's HA/PITR setup. Back up server and engine
  databases separately and reconcile after restore.

## Tenant retention job

```bash
pnpm retention:tenant <tenant-id> <before-iso>
```

Deletes terminal server runs, outbox rows, approvals, run events, and engine event
projections for that tenant. Purge the matching engine deployment journal
separately with its admin purge endpoint.

## Database-down chaos

With the Compose stack running:

```bash
BASE_URL=http://127.0.0.1:3100 pnpm chaos:db
```

Expected: `/health` 200, `/ready` 500 while Postgres is stopped, then `/ready`
200 after recovery. Dashboards: `ops/grafana-dashboard.json`.

## Web search

Configure **Settings → Web search**:

1. Choose Tavily, Brave, or Exa.
2. Save the provider API key and run **Test connection**.
3. Enable web search for the tenant.
4. Enable **Web access** on the agent.

Brave uses LLM Context when the plan includes `llm_context`; otherwise it falls
back to Web Search. If searches fail, check the provider key, daily quota,
and the provider’s status page. Cache entries are tenant-scoped and expire
automatically; no manual purge is normally needed.

Managed web search is an explicit self-hosted opt-in: set `KASITEK_SEARCH_URL`
to the Cloud `POST /v1/search` endpoint and configure the `remote` provider
with a scoped workspace grant from hosted Nexus. No Tavily, Brave or Exa key
enters the Agent Server. Existing BYOK search credentials remain independent.
See [Managed web search opt-in](managed-web-search.md).

## Evaluation governance and worker operations

- **Capture evidence:** `POST /v1/evaluations/captures` stores a sanitized transform before persistence; `POST /v1/evaluations/captures/:id/withdraw` purges sanitized content and invalidates dependent suite evidence/runs. Reviewers with `evaluations:review` approve controls via `POST .../review`; destination suite drafts are never auto-published.
- **Deployment gates:** versioned gate policies are authored under `/v1/evaluations/gate-policies`, published with revision CAS, and bound to a scope or agent with `/bind`. Activation and rollback re-evaluate persisted evidence at commit time and record redacted explanations under `evaluation_gate_decisions`; `GET /v1/evaluations/gate-eligibility?agentId=&versionId=` previews the decision. Ungated projects report `not_required`, never a pass.
- **Judge connections:** optional calibrated judges live under `/v1/evaluations/judge-connections`; API keys are write-only. Changing provider, model, base URL, permissions or budget invalidates prior calibrations. A disabled or unqualified judge never passes a mandatory rubric.
- **Evaluation worker health:** `GET /v1/evaluations/worker/health` exposes queue depth, active/stale leases, cleanup pending/failed, reservations and limits. `PUT /v1/evaluations/worker/limits` updates per-tenant limits or pauses admissions while keeping evidence readable. The worker process periodically runs `reconcileEvaluationWorker` to reclaim expired leases, settle reservations and clean up sandbox deployments.
- **Disable-and-drain procedure:** pause admissions with `PUT /v1/evaluations/worker/limits { "paused": true }` or `POST /v1/evaluations/worker/drain`; drain clears in-flight tenant leases and resets running trials to pending without altering terminal runs or retained evidence. Run `POST /v1/evaluations/worker/reconcile` until `cleanupPending`, `cleanupFailed`, `staleLeases` and active reservations settle; quarantined cleanups (for example pointer-active deployments) require operator review before resuming admissions.

## Quarantined restore and self-hosted upgrade rehearsal

### Restore into a disposable environment

Use `scripts/backup-restore-check.sh` (wrapped by `pnpm backup:check`) against a disposable restore database while the source database remains online:

1. The script exports restore fences from the source (`connection_revocations`, completed/unknown `tool_effects` receipts, `idempotency_receipts`, `run_idempotency`, terminal wait responses) into a mode-0600 JSON bundle.
2. It dumps the source with a matching `pg_dump` client, restores into `RESTORE_DB`, applies all migrations plus `scope_backfill`, and runs `restore-reconcile apply|verify|validate`.
3. `verify` fails when a revocation tombstone is missing, a completed/unknown effect receipt was downgraded or lost, or an idempotency fence is missing. `validate` fails on unscoped resources, missing default scopes, unresolved `scope_backfill_mismatches`, missing/invalid binding snapshots, dangling deployment pointers, orphaned waits/approvals, or active credential rows older than a revocation tombstone.
4. With `WITH_STACK=true` the script starts a disposable API with `OUTBOUND_EFFECTS_DISABLED=true`, verifies `/health` and `/ready` respond, confirms the retired management UI routes (`/ui`, `/ui/`) return JSON 404, and confirms an effectful `POST /v1/agents` returns `503 OUTBOUND_EFFECTS_DISABLED`.
5. The summary line records `tables`, `scope_mismatches`, revocation/effect/idempotency counts, wait counts, console mode, and measured restore/migrate/reconcile/downtime seconds.

**Restoring older state:** the restore fence bundle is authoritative for newer revocations, completed/unknown effect receipts and idempotency responses. Re-applying fences blocks restored old credentials (providers, web-search, MCP, HTTP connections, secret refs) at use sites because their timestamps predate the revocation tombstone, and keeps completed provider writes from being re-executed. Explicitly save a fresh credential after a revocation when rotation is intended. Keep `OUTBOUND_EFFECTS_DISABLED=true` until validation passes; clear quarantine only after reconciling current revocations, operation keys and resuming at most one waiting run.

### Pre-scope upgrade and console modes

Run `scripts/upgrade-rehearsal.sh` to prove the Community stack upgrades from a pre-scope snapshot (`schema_migrations` up to `0029`) to current head:

- The script builds a disposable pre-scope database, restores it, runs migrations (including `0030_projects_environments` through current head) and scope backfill, and validates default scopes, ownership links, zero unscoped rows and mismatch reporting.
- It starts the headless stack; `/ui` and `/ui/` return JSON 404 while `/health`, `/ready`, protocol endpoints and `/v1` stay available.
- A failed migration rolls back its single transaction; if `runScopeBackfill` fails after migrations, inspect `scope_backfill_checkpoints` and `scope_backfill_mismatches`, resume `pnpm migrate` idempotently from the checkpoint, or restore the pre-upgrade dump and redeploy the previously pinned image (`KASITEK_AGENTS_VERSION`). Never run old workers against the new schema or point new workers at a partially validated restore.
- Record measured downtime and the restore/reconcile summary JSON with the release evidence.

### Quarantine flag

Set `OUTBOUND_EFFECTS_DISABLED=true` on API and worker processes during restore validation. The API rejects non-GET/HEAD/OPTIONS `/v1/*` mutations with `503 OUTBOUND_EFFECTS_DISABLED`, workers claim no jobs, model/tool/webhook/approval/workflow/evaluation effects are disabled, and `/v1/operations/health`/`/v1/system` report the quarantine state. `/health`, `/ready` and read-only API reads remain available for validation; `/ui` management routes are retired and return 404. Remove the flag only after the restore checklist is complete.

## Operations health, metrics, budgets and incident drill-down

- `GET /v1/operations/health` returns the caller tenant/project/environment scoped snapshot: agent/workflow/evaluation/knowledge/webhook queues, outbox lag, expired leases, approvals, human waits (separate from worker processing age; timer waits excluded), tool effects, provider latency, spend/budget, cancellations and live worker capacity. It never includes prompts, payloads, URLs or secrets.
- `GET /v1/operations/metrics` returns the bounded structured metrics snapshot; `GET /metrics` (bearer auth) renders Prometheus text where every sample line carries `tenant="..."` and only bounded labels (`operation`, `mode`, `result_class`, `status`, `kind`). Scrape with the intended `x-project-id`/`x-environment-id` headers to get that scope.
- `GET /v1/operations/incidents` lists structured incidents (dead jobs, expired leases, stalled workflows, unresolved tool effects, pending human waits, stuck approvals, evaluation cleanup/lease failures, dead webhooks, budget exhaustion) with safe resource ids, correlation ids (`requestId`, `runId`, `workflowRunId`, `stepId`, `approvalId`, `effectKey`) and links to filtered views/timelines. `GET /v1/operations/incidents/lookup?q=...` resolves a request/run/step/approval/provider-key/effect identifier inside the caller scope only.
- The hosted Nexus **Operations** view renders health cards, human waits, worker capacity, provider latency, incident lists and correlation lookup; incident alert links navigate to the filtered operations view and timeline deep links.
- Request admission stores sanitized `x-request-id` values (or generates one, echoed on the response) and the trace ID from `traceparent` on runs, workflow runs and evaluation runs so incidents can be traced across API, workers and engine steps.
- Worker heartbeats: API (`<worker-id>-api`) and worker (`<worker-id>`) processes heartbeat every 10s and report `state="stopped"` on shutdown; stale heartbeats (>30s) are shown separately from live capacity. During `OUTBOUND_EFFECTS_DISABLED=true`, workers report `mode=quarantined`/stopped and do not execute effects.
- Budgets: set `maxSpendUsd` and `spendWindowDays` via `PUT /v1/quotas` (or `WORKSPACE_BUDGET_USD` as fallback). Once spend in the window reaches the limit, new session messages, workflow runs, evaluation runs and activation/resume model work fail with `402 BUDGET_EXHAUSTED`; existing queued work rechecks budget before starting. Leave the limit unset for unlimited usage.

## Private application connectivity pilot

Enable with `PRIVATE_CONNECTIVITY_ENABLED=true` on the API (disabled by default; capabilities report `privateConnectivity.enabled`). The pilot supports only two Field Manager capabilities: `field-manager/availability` (read) and `field-manager/create_job` (write). Connectors are outbound-only; no customer endpoint URL is stored or accepted, and invocation only reads/writes PostgreSQL. There is no direct HTTP/MCP fallback.

Admin lifecycle (admin bearer key; scope headers apply):

1. `POST /v1/private-connectors` with `name`, optional `hostLabel`, `allowedServices`, `capabilities` (defaults to both allowlisted capabilities). The response reveals the one-time `pce_...` enrollment token (24h expiry). Save it on the connector host immediately; hashes are never returned.
2. `POST /v1/private-connectors/{id}/rotate-enrollment` issues a new enrollment token and revokes active connector sessions. `GET /v1/private-connectors`/`{id}` list sanitized state; `PATCH /v1/private-connectors/{id}` uses `expectedRevision` CAS for name/host/capability updates.
3. On the connector host, `POST /v1/connector/exchange` with `{connectorId, enrollmentToken, ttlSeconds?}` (no principal API key) returns a short-lived `pcs_...` session token (default 600s, clamped 60–3600s). Use `Authorization: Bearer pcs_...` on host calls:
   - `GET /v1/connector/session` validates the session and returns granted capabilities.
   - `POST /v1/connector/session/renew` rotates the `pcs_` token and extends expiry (old token stops working).
   - `POST /v1/connector/heartbeat` updates liveness/capabilities.
   - `POST /v1/connector/invocations/claim` leases pending allowlisted invocations (`limit`, `leaseSeconds`); only registered/granted capabilities are eligible.
   - `POST /v1/connector/invocations/{id}/heartbeat` renews a claimed lease; `POST /v1/connector/invocations/{id}/complete` stores exactly one `result` or `error` (up to 256 KiB JSON). Identical replays return the stored receipt; conflicting or late completions return 409/410 and fail closed.
4. Callers trigger a capability with `POST /v1/private-connectors/{id}/invoke` (`capability`, `arguments`, optional `toolName`/`runId`/`sessionId`/`idempotencyKey`/`timeoutMs`). The helper holds the request in PostgreSQL until a host claims/completes it; timeout/lease expiry marks the invocation expired with `outcomeUnknown` for claimed writes. Reusing a completed `idempotencyKey` returns the stored result without redelivery.
5. Rotation/support: rotate enrollment, have the host re-enroll, then update capabilities with CAS. `POST /v1/private-connectors/{id}/disconnect` fails closed (disabled); `.../enable` restores active while retaining the capability grant; `.../revoke` is terminal, revokes sessions, expires pending/claimed invocations with unknown-write markers, and writes a `connector` revocation tombstone that survives restores. Revoked/disabled connectors, unregistered destinations/capabilities and tenant mismatches return 4xx and never attempt network fallback.

## Enterprise identity and external secret resolvers

Both adapters are optional and disabled by default; Community remains independently runnable without configuring either dependency.

### Federated identity provider (`ENTERPRISE_IDENTITY_ENABLED=true`)

- Admin routes: `GET|POST /v1/enterprise/identity-providers`, `GET|PATCH /v1/enterprise/identity-providers/{id}`, `POST .../{id}/status`, `GET .../{id}/revisions`, `POST .../{id}/rollback`, `GET|POST .../{id}/group-mappings`, `PATCH|DELETE /v1/enterprise/group-mappings/{id}`, `POST .../{id}/reconcile`. Client secrets are encrypted with `SECRETS_KEY` and never returned (`hasClientSecret` only).
- Create explicit exact-group mappings to `admin` or `user` roles with grant arrays (no wildcard group mapping). Unmapped group claims fail `403 IDENTITY_NOT_MAPPED`; provider errors/timeouts return `503 IDENTITY_PROVIDER_UNAVAILABLE` and never widen access or create a local fallback account.
- Login exchange: `POST /v1/enterprise/identity-providers/{id}/exchange` (unauthenticated login step) accepts `{code, redirectUri?}`, exchanges at the provider token/userinfo endpoints, creates/updates the federated principal and issues a `fed_...` bearer token (`GET /v1/auth/me` shows live role/grants). `POST .../{id}/reconcile` with `{subject, groups}` updates a principal's groups immediately; mapped roles/grants take effect on the next request and losing all mappings revokes the federated sessions/API keys without redeploying any agent. `.../status` disabled revokes all sessions and blocks login; `.../rollback` restores a sanitized provider/mapping revision while preserving the current client secret.
- Provider rollback and mapping updates require admin; `audit_log` records redacted actions. The local admin/key path is untouched by provider outages or disable.

### External secret resolver (`ENTERPRISE_SECRET_RESOLVERS_ENABLED=true`)

- Admin routes: `GET|POST /v1/secret-resolvers`, `GET|PATCH /v1/secret-resolvers/{id}`, `POST .../{id}/rotate`, `POST .../{id}/test`, `POST .../{id}/status`, `GET .../{id}/revisions`, `POST .../{id}/rollback`. Providers are `http` (GET `{baseUrl}/{encodeURIComponent(reference)}` returning `{value, expiresAt?}`) or `vault` (KV v1/v2 path with configurable `mount`, `kvVersion`, `field`), optionally authenticated with an env/file `authSecretRefId`. Resolver creation/rotation snapshots immutable revisions with canonical digests.
- Create external secret references with `POST /v1/secret-refs` (`resolverId`, `provider` matching the resolver or `external`, optional `projectId`/`environmentId` scope). Legacy `env`/`file`/`vault` references keep their existing behavior when no resolver is selected.
- `POST .../test` resolves `reference` or `config.testReference` and records `active`/`needs_test`/`unavailable` plus sanitized error code/latency; it never returns the secret value. Every use resolves live (no persistent caching), rejects expired values (`410 SECRET_EXPIRED`), disabled/revoked resolvers (`409`), unavailable providers (`503 SECRET_RESOLVER_UNAVAILABLE`) and scope mismatches (`403 SECRET_SCOPE_DENIED`). There is no fallback to global `VAULT_*`, env/file providers or cached values: an outage or expiry fails closed rather than widening access.
- Rotation: `PATCH`/`rotate` with `expectedRevision` CAS changes `baseUrl`/`config`/`authSecretRefId` and adds a revision; `status` supports `active`/`disabled`/`revoked` (revoked terminal); `rollback` restores a prior provider/baseUrl/config revision with CAS. When the external resolver is disabled, the Community baseline still runs with legacy secret references only.
