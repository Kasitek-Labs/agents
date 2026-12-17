# Implementation test matrix

| Area | Evidence |
|---|---|
| Auth and tenant isolation | `test/server.test.ts` API key, expiry, role, cross-tenant tests |
| Agent registry/deployments | `test/server.test.ts` create/deploy/pin/concurrency tests |
| Tools | inline, HTTP, MCP, versions, grants, schema rejection, retry, idempotency tests |
| MCP connectors | `test/mcp.test.ts`, `test/mcp-oauth.test.ts`, `test/mcp-ui.test.ts`; catalogue, custom MCP, bearer/OAuth, CIMD metadata, issuer validation, refresh, legacy backfill/rollback, SSRF, UI attach/delete guard |
| Live activity | `test/activity-ui.test.ts`, `test/server.test.ts`; session SSE, recursive subagent lanes, collapse/expand, stop-button cancellation, child-run attribution |
| Tool-effect lifecycle | `test/tool-effects.test.ts` replay, stale reclaim, concurrent duplicates, provider-success crash |
| Conversations/messages | transcript, pagination, restart, idempotency tests |
| Runs | inline, queue, engine, approval, denial, cancel, late-event, metrics tests |
| Multi-agent | task delegation, handoff routing, session tree, cascade, restart tests |
| Approvals | local exactly-once; engine `test/approval-dispatcher.test.ts` retry, stale reclaim, max-attempt, cancel race |
| SSE | persisted event stream and `Last-Event-ID` replay test |
| Queue durability | `test/worker.test.ts` fencing, cancellation, drain, expiry, dead-letter |
| Execution engine | `test/engine-contract.test.ts`, `test/engine-api-e2e.test.ts`, `test/engine-child-e2e.test.ts`, dispatcher/reconciler/projector tests; crash replay, fencing, approvals, cancel, budgets, tenancy routing |
| API contracts | `test/openapi-contract.test.ts`; `docs/api-versioning.md` |
| Migrations | `test/migrations.test.ts`; checksum, rollback, concurrent, clean DB |
| Secrets | `test/secrets.test.ts`; env/file/Vault, rotation, redaction |
| Quotas/limits | `test/rate-limit.test.ts`, `test/server.test.ts` |
| Retention/legal hold | `test/retention.test.ts`, tenant export/delete tests |
| Observability | `test/telemetry.test.ts`, metrics tests, `docs/operations/slo.md`, `ops/grafana-dashboard.json` |
| Provider resilience | `test/resilience.test.ts` timeout, retry, circuit, fallback, budget stop |
| UI | Playwright create/send/approve/cancel/tree/run-events/dead-jobs flows |
| SDK | `sdk/typescript/test/client.test.mjs` typed client, token rotation, HTTPS, retry, pagination, SSE, browser guard |
| Compose | `scripts/compose-smoke.sh` engine profile |
| Load | `scripts/load-smoke.mjs` |
| Backup/restore | `scripts/backup-restore-check.sh` |
| Chaos | `docs/verification/chaos.md`, `scripts/chaos-db-down.sh` |
| Live model | OpenRouter smoke through Compose engine mode |
| Customer evaluations | `test/evaluation-catalog.test.ts`, `test/evaluation-import-export.test.ts`, `test/evaluation-preview.test.ts`, `test/evaluation-runs.test.ts`, `test/evaluation-progress.test.ts`, `test/evaluation-experiments.test.ts`, `test/evaluations-console-ui.test.ts`; scoped catalog/revisions, portable import/export, preview blockers, bounded mock/sandbox runs, SSE progress + trace gate, comparisons/baselines, console author/monitor/compare |
| Durable workflows | `test/workflows.test.ts`, `test/workflow-runs.test.ts`, `test/workflow-approvals.test.ts`, `test/workflow-triggers.test.ts`, `test/workflows-console-ui.test.ts`; graph validation/simulation, durable waits/outbox reconciliation, digest-bound approvals/consent, uncertain tool-effect reconciliation, schedule/event triggers, authoring/trigger console |
| Run timelines and inboxes | `test/run-inspector-ui.test.ts`, `test/inboxes-console-ui.test.ts`; redacted session/workflow timelines, request-ID lookup, stream resume, export redaction, permitted recovery controls, input/approval queues with races/expiry/confidential projection |
| Outbound webhooks | `test/webhooks-delivery.test.ts`, `test/developers-console-ui.test.ts`; signed exact-body deliveries, stable event IDs across retries, filtered events, key rotation, retry budgets, inactive stop, audited replay without business tool re-execution |
| Runtime typed steps and waits | runtime `test/typed-step.test.ts` (bounded typed extraction, handoff limits/grants, approval suspension); execution SDK `test/signal-wait-conformance.test.mjs`, `test/gate-g5-recovery.test.mjs` (real engine wait resume + journal replay forgetting preference); evals `packages/core/test/field-service-journey.test.ts` |

| Plan 7 operations health, metrics and incidents (AGT-50) | `test/plan7-operations-core.test.ts`, `test/plan7-operations-api.test.ts`; scoped queue/outbox/lease/approval/human-wait/effect/latency/budget/cancellation/evaluation/knowledge/webhook/worker capacity health, bounded tenant-labelled Prometheus metrics, request/trace correlation, budget admission blocks, worker heartbeats and incident lookup/redaction |
| Plan 7 restore/upgrade fences and quarantine (AGT-51) | `test/plan7-restore-fences-core.test.ts`, `test/plan7-quarantine.test.ts`; revocation tombstones, terminal effect/idempotency/wait response fences, restored-state validation, dry-run/atomic failure, `scripts/restore-reconcile.ts`, `scripts/backup-restore-check.sh`, `scripts/upgrade-rehearsal.sh`, pre-scope 29→59 migration rehearsal with UI enabled/disabled, quarantined API/worker effects disabled |
| Plan 7 private connectivity pilot (AGT-52) | `test/plan7-private-connectivity-core.test.ts`, `test/plan7-private-connectivity-api.test.ts`; outbound-only enrollment/session tokens, allowlisted Field Manager capabilities, claim/lease/result idempotency and conflict fencing, timeout/unknown-write handling, disconnect/enable/revoke/rotation, tenant/scope isolation, no network fallback |
| Plan 7 enterprise identity and secret resolver adapters (AGT-53) | `test/plan7-enterprise-core.test.ts`, `test/plan7-enterprise-api.test.ts`, `test/plan7-secrets-core.test.ts`; explicit group mappings, federated exchange, group-removal immediate revocation, provider disable/outage fail-closed, revisions/rollback, external HTTP/Vault resolver CRUD/test/rotate/revisions/rollback, scope/expiry/outage fail-closed and baseline without optional dependencies |
| Plan 7 hosting qualification and customer lifecycle (AGT-54/AGT-78) | `test/plan7-hosting-qualification.test.ts`, `test/plan7-lifecycle.test.ts`, `test/plan7-console-ui.test.ts`; Community self-hosted observation harness (first run, second agent, verified domain write, grant isolation, denial, rollback guard, crash/idempotency fixture, console mirror, mock evaluation mode), Evals `qualify hosting report` gate with hosted `untested` blocker, pinned AGT-78 lifecycle suite parity via SDK and native UI, two-tenant/benchmark isolation, missing coverage and unauthorized-effect hard-gate blocks, separately authorized activation after approved evidence, stopped evaluation worker leaves production sessions usable, optional judge rubric remains explicitly unsupported |
| Evaluation capture and governance (Plan 6) | `test/plan6-capture-core.test.ts`, `test/plan6-api.test.ts`, `test/plan6-gates-api.test.ts`, `test/plan6-console-ui.test.ts`; sanitized capture transform/masking/control verification/destination draft + explicit publish/withdrawal invalidation, gate policy revisions/bindings/mappings/eligibility explanation, decision-time activation block, optional calibrated judge connections/redaction/budget/fail-closed rubric grading, replay/sandbox isolation, worker limits/pause/reconcile/drain |
| Plan 6 replay/sandbox and worker core | `test/plan6-isolation-core.test.ts` (replay observation availability, pure regrade, sandbox memory blockers/tool allowlist); `test/plan6-worker-core.test.ts` (admission limits, cost reservations, worker leases/epochs, cleanup quarantine, queue health); `test/plan6-judges-core.test.ts` (judge config digest/calibration/resolve/invoke/apply) |
| Plan 8 second customer application (AGT-55) | `test/plan8-procurement.test.ts`; independent procurement manifest/backend/embed-safe setup using only public SDK/HTTP/Node built-ins, disjoint application catalogs and browser audiences, selection/rejection/retry approval flow with zero writes on rejection and one idempotent order on approval, backend cross-customer/viewer denials, onboarding record comparison with Field Manager |
| Plan 8 protocol adapters and second client (AGT-56) | `test/plan8-protocol-adapters.test.ts`, `sdk/typescript/test/ag-ui.test.mjs`, `test/fixtures/plan8/agui-out-of-order.json`; AG-UI reference client mapping lifecycle/stream/tool/frontend/wait/result events, allowlisted declarative component subset and unknown/custom fallback, cursor reconnect on same server state, cross-user denial, selection→approval conversion blocked locally and server-side, frontend non-authoritative receipts, out-of-order duplicate replay receipt parity, versioned compatibility matrix/non-claims |
| Plan 8 portable integration packages (AGT-57) | `test/plan8-integration-packages.test.ts`; sanitized export of application/schemas/UI/workflow/agent templates, clean-tenant install with its own connection and explicit tool/permission acceptance, activation/execution of packaged agents without source edits, reviewed diff + accepted new tool update, breaking schema/removed tool/refused grant rejections preserving prior state |


Run with:

```bash
DATABASE_URL=postgresql://... ENGINE_BINARY_REQUIRED=true pnpm test
pnpm lint && pnpm typecheck && pnpm build
```
