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

| Evaluation capture and governance (Plan 6) | `test/plan6-capture-core.test.ts`, `test/plan6-api.test.ts`, `test/plan6-gates-api.test.ts`, `test/plan6-console-ui.test.ts`; sanitized capture transform/masking/control verification/destination draft + explicit publish/withdrawal invalidation, gate policy revisions/bindings/mappings/eligibility explanation, decision-time activation block, optional calibrated judge connections/redaction/budget/fail-closed rubric grading, replay/sandbox isolation, worker limits/pause/reconcile/drain |
| Plan 6 replay/sandbox and worker core | `test/plan6-isolation-core.test.ts` (replay observation availability, pure regrade, sandbox memory blockers/tool allowlist); `test/plan6-worker-core.test.ts` (admission limits, cost reservations, worker leases/epochs, cleanup quarantine, queue health); `test/plan6-judges-core.test.ts` (judge config digest/calibration/resolve/invoke/apply) |


Run with:

```bash
DATABASE_URL=postgresql://... ENGINE_BINARY_REQUIRED=true pnpm test
pnpm lint && pnpm typecheck && pnpm build
```
