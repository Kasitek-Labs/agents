# Plan 5 — Evaluate & execute — release notes and wave handoff

- Date: 2026-12-16
- Owner: Agents platform / Evals delivery
- Status: implementation complete; all four PRs merged to main on 2026-12-16 (runtime #69 `bf4fdee`, execution #110 `4e4188a`, evals #124 `3ee739c`, agents #118 `ca8c41a` after CI-green fix `ff7153f`).

## Repository state

| Repo | Branch | Work commits (local) | Notes |
|---|---|---|---|
| Agents | `feat/c5-evaluate-execute` | C8/C9 commits through `9fa760a` (evaluations `e338ba3`, `3e2fc0c`; workflows `9078047`, `d895f40`, `54b21bf`, `083ea44`, `58e4e92`; console `631cb00`, `9cddbb1`, `62cafa9`, `9fa760a`), first-scope race fix `ef734ad`, docs/handoff `b50a769`/`c26a9af`, review hardening `f398248`/`f4fb727` | Migrations 0047–0057; OpenAPI 316 ops / 336 registered method-path pairs |
| Runtime | `feat/c5-durable-workflows` | `54be69d` | Bounded typed agent steps with handoff grant/limit preservation |
| Execution | `feat/c5-durable-workflows` | `06a9720`, `7376725` | Real-engine wait/signal conformance, producer response contract, Gate G5 journal replay |
| Evals | `feat/c5-durable-workflows` | `a13f462` | Field-service journey suite, synthetic test host and deterministic evidence artifact |

All four feature branches were pushed to `origin`, PRs opened against `main`, and merged on 2026-12-16: [runtime #69](https://github.com/Kasitek-Labs/runtime/pull/69), [execution #110](https://github.com/Kasitek-Labs/execution/pull/110), [evals #124](https://github.com/Kasitek-Labs/evals/pull/124), [agents #118](https://github.com/Kasitek-Labs/agents/pull/118). `engineering` was left untouched (its untracked `next-development-cycle.md` was preserved). Uncommitted work: none in the four feature repos.

## Completed and verified

### C8 · Customer evaluations (AGT-61–70)
- Catalog/revisions, portable import/export, preview blockers/isolation digest, bounded mock/sandbox runs, SSE progress + trace gate, paired comparisons, scope-safe promotion and console authoring/monitoring/comparison.
- Full agents regression after C8/C9: `DATABASE_URL=postgresql://postgres@127.0.0.1:55439/kasitek_agent_server_test pnpm test` — 98 test files / 516 tests passed; agents SDK `pnpm build && pnpm test` — 19/19 passed (including the browser-stream close regression).
- Post-merge verification on main (2026-12-16): agents `DATABASE_URL=postgresql://postgres@127.0.0.1:55439/kasitek_agent_server_test ENGINE_BINARY_REQUIRED=true pnpm test` — 98 files / 516 tests passed with the compiled execution engine; agents SDK build+test 19/19; runtime `pnpm test` — 25 files / 183 tests passed; execution SDK `pnpm test` — 5/5 against compiled engine server; evals `pnpm verify` — 62 passed | 1 skipped (63 files), 365 passed | 2 skipped tests, plus boundaries, typecheck, engine-consumer and validate smoke/templates/regression.
- Commands (agents repo, throwaway Postgres on `127.0.0.1:55439`):
  - `DATABASE_URL=postgresql://postgres@127.0.0.1:55439/kasitek_agent_server_test pnpm exec vitest run test/evaluations-console-ui.test.ts test/evaluation-catalog.test.ts test/evaluation-import-export.test.ts test/evaluation-preview.test.ts test/evaluation-runs.test.ts test/evaluation-progress.test.ts test/evaluation-experiments.test.ts` — all pass.
  - `pnpm lint && pnpm typecheck` — clean.

### C9 · Durable workflows, approvals & recovery (AGT-32–39, 46–48, 60)
- Workflow contract/validator/simulator and resolver refs; durable run ledger with wait/outbox reconciliation; digest-bound approvals with supervisor/portal review, separation of duty, change/opt-out invalidation and execution-time rechecks; uncertain tool-effect reconciliation ledger with audited operator resolution; versioned schedule/event triggers with pause/stop/concurrency/missed-run controls; Workflows console; input/approval inboxes; redacted run inspector with resumable stream and controlled reconciliation; signed outbound webhooks with filtered events, rotation, retry budgets, inactive stop and audited replay; Developers console.
- Cross-repo evidence:
  - Agents full regression (2026-12-16): `DATABASE_URL=postgresql://postgres@127.0.0.1:55439/kasitek_agent_server_test pnpm test` — 98 test files / 516 tests passed after fixing first-workspace scope ordering in `ui/app.js` (`ef734ad`). Targeted C9 suites: `test/workflows.test.ts`, `test/workflow-runs.test.ts`, `test/workflow-approvals.test.ts`, `test/workflow-triggers.test.ts`, `test/tool-effects.test.ts`, `test/engine-api-e2e.test.ts`, `test/workflows-console-ui.test.ts`, `test/inboxes-console-ui.test.ts`, `test/run-inspector-ui.test.ts`, `test/webhooks-delivery.test.ts`, `test/developers-console-ui.test.ts`, parity/OpenAPI/migration tests pass; lint/typecheck clean.
  - Runtime: `pnpm test` (25 files / 183 tests, including `test/typed-step.test.ts` 7 tests) passes; `tsc` clean.
  - Execution SDK: `cd sdk/typescript && pnpm test` — 5/5 pass against compiled `kasitek-execution-server`, including `signal-wait-conformance` and `gate-g5-recovery`.
  - Evals: `pnpm verify` — 62 test files / 365 tests pass, boundaries/typecheck/engine-consumer/smoke/templates/regression validations pass; `packages/core/test/field-service-journey.test.ts` publishes deterministic `suites/field-service/evidence.json` (11 cases, 7 pass / 4 intentionally failing injected cases).

### Gate G5 · Recovery proof
- Provider deduplication after worker death between provider success and ledger receipt: `test/engine-api-e2e.test.ts` (mock provider creates one job; replacement replays same provider idempotency key and returns original receipt; manual-reconciliation unknown effect blocks blind replay until audited operator resolution).
- Uncertain write reconciliation through console: `test/run-inspector-ui.test.ts` (manual HTTP receiver commits job then times out; workflow run failed `EFFECT_RECONCILIATION_REQUIRED`, effect `unknown`; request-ID lookup, operator reconciles with receipt through inspector; mock job hits/count stay 1; replay/retry never creates second job).
- Replaying a committed step cannot recreate a forgotten preference: `execution/sdk/typescript/test/gate-g5-recovery.test.mjs` (real engine + runtime durable adapter; preference tool step commits, worker crashes, preference deleted while down, resume replays journal output without re-executing tool; preference stays deleted).
- Field-service journey grading: Evals `suites/field-service/field-service.yaml` + test host `packages/core/test/field-service-journey.test.ts` (positive, denied, stale-price, change-request, opt-out, revoked permission, fabricated/missing evidence).

## Review hardening

- `f398248` — closed a portal-capability disclosure: `GET /v1/workflow-approvals/:id` now returns `portalUrl` only to admins, the original requester, or the portal caller; ineligible/unrelated readers get redacted coordination metadata only. Regression assertions added in `test/workflow-approvals.test.ts`.
- `f4fb727` — workflow worker hardening: migration `0057_workflow_run_leases` adds renewable Postgres claim leases with stale-takeover support so two worker instances cannot process one workflow run in parallel; workflow agent steps now load configured/bound tools, pass the shared `PgToolEffectStore`, and rewrite tool idempotency keys to deterministic workflow-step keys so replay after a crash reuses committed provider effects instead of re-invoking tools. Tests in `test/workflow-runs.test.ts` cover blocked concurrent worker, stale lease takeover, configured-tool execution, and agent-step replay with one provider hit.
- Browser stream hardening — `createBrowserClient().streamSessionEvents` now stops processing remaining buffered SSE events once `close()` is called from a callback, so `lastEventId` reflects only delivered events and a resume from that cursor cannot skip `run.completed`. Regression test added in `sdk/typescript/test/client.test.mjs` (covers multiple events in one chunk and resume). Fixes the CI timeout observed in `test/embedded-streams.test.ts` ("resumes from the last committed cursor without duplicates").
- `f4fb727` — webhook hardening: added `WebhookDispatcher` loop wired into both `worker-main` and `engine-supervisor-main` (always-on outbox delivery in worker processes in addition to the controlled dispatch tick); rotation grace now emits `x-kasitek-signature-previous` + `x-kasitek-signature-key-previous` headers during `previousKeyExpiresAt` so consumers holding the old secret can verify while rotating; request-ID lookup now also searches tool-effect input/output/receipt/error JSON for provider/host request IDs. Tests added in `test/webhooks-delivery.test.ts` and `test/run-inspector-ui.test.ts`.

## Decisions and remaining risks

- Durable-wait workflow graphs require an engine connection (`executionMode=engine` plus engine URL); inline/queue modes reject them with `409 WORKFLOW_DURABILITY_REQUIRED` by design. Trigger activation performs the same mode preflight.
- Mock evaluation runs use the deterministic adapter and intentionally create zero deployments; sandbox runs create isolated unactivated manifests and clean them up.
- Webhook signing secrets are returned once at create/rotate; DB stores them encrypted via `secretsKeyFor(config)`. Endpoint URLs targeting localhost/private addresses require explicit `allowedHosts`. During the rotation grace window deliveries carry both active and previous-key signatures.
- Webhook delivery runs continuously in `worker-main`/`engine-supervisor-main` via `WebhookDispatcher`, with the controlled `POST /v1/webhook-deliveries/dispatch` tick retained for deterministic tests/operations. Replay still waits for one delivery attempt synchronously (bounded by the endpoint timeout) so the audit response includes the attempt result.
- Workflow waits remain backed by the PostgreSQL run/wait/outbox ledger under `executionMode=engine`; the Execution engine journal is used for agent runs, not workflow transitions. Workflow worker leases (`0057`) now prevent multi-instance duplicate processing, and tool effects within workflow steps are replay-safe.
- Memory lane remains a non-goal of Plan 5; `memory` repo still only contains its initial placeholder commit. The Gate G5 forgotten-preference behavior is verified at the Runtime/Execution boundary with a test memory adapter; MEM-10/11 implementation is deferred to the memory wave.
- Field-service suite contains intentionally failing injected cases and is kept out of `validate:*` CLI scripts (which require all reference solutions to pass) to preserve its negative-case evidence.
- All four PRs are merged to main; merged verification suites pass. Release notes should still be attached to the wave-exit tracking issue.

## Next action

All Plan 5 PRs are merged and post-merge verification is green. Follow-up work is limited to attaching release notes to the wave-exit tracking issue and separately approved deferred items (memory-enabled MEM lane, separate evaluations worker deployment, workflow waits in the engine journal if desired).

## Acceptance

- Merged main heads on 2026-12-16: Agents `ca8c41a` (PR #118), Runtime `bf4fdee` (PR #69), Execution `4e4188a` (PR #110), Evals `3ee739c` (PR #124).
- Unresolved limitations: memory-enabled variant deferred; evaluations runs use an in-process bounded worker; webhook replay performs one synchronous delivery attempt (continuous dispatch runs via worker-hosted `WebhookDispatcher`); workflow waits remain in PostgreSQL with worker leases. All deterministic automated checks listed above pass.
