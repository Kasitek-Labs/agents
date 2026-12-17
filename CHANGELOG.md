# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Memory configuration and library-backed records: `@kasitek/memory` now owns managed record revisions, receipts, ranking, expiry and deletion; Agents keeps the logical control plane and redacted activity. Adds subject-bound client factory, `memory_record_refs` subject index (migration 0064), pinned integrity-checked library artifact with boundary CI check, offline legacy importer (`pnpm memory:import-records`) with idempotent replay evidence, and the Memory console (stores with health tests, immutable category versions, dependency-aware binding preview/publish and agent editor memory-binding assignment).
- Agent-centric workspace lifecycle (pre-production): optional project groups without environment setup; server-bound group restrictions on API keys; separate `agents:author`, `agents:test`, `agents:deploy` and `agents:invoke` least-privilege grants; `GET/POST /v1/workspace/agents` permission-filtered inventory and draft-only creation; revision-checked workspace draft update/discard and draft-only delete; one transactional/cas-guarded deploy operation with preflight, MCP/release gates, immutable versions, activation history, idempotent receipts and rollback preserving drafts; `AGENT_NOT_DEPLOYED` for never-deployed lifecycle agents instead of implicit latest-version deployment; group move/ungroup/archive safety; read-only `pnpm lifecycle:inventory` upgrade report (migration `0062_agent_workspace_lifecycle`, additive) and a KasiTek Growth restricted-key SDK example. Legacy lifecycle rows retain a bounded environment-scoped compatibility path.
- Account security: signed-in console password change (`POST /ui/account/password`, Settings → Account) that verifies the current password, preserves the current session and revokes other browser sessions and `ui-login` keys; local operator recovery via `pnpm account:reset-password` with hidden TTY input or `--password-stdin`, redacted output and redacted `user.password.reset` audit; documented deferral of email reset.
- Plan 8 expansion validation: independent Procurement second-application fixture (inventory lookup, read-only quote preview, selection/approval interactions and idempotent protected purchase request using only public SDK/HTTP contracts; onboarding record and catalog/audience isolation vs Field Manager); browser-safe AG-UI reference client and A2UI-style declarative subset with explicit unsupported-mapping non-claims, unknown-component fallback, cursor reconnect, out-of-order replay fixtures and permission/approval-conversion guards; portable declarative integration packages with sanitized export, reviewable update diffs, explicit tool/permission acceptance, clean-tenant connection binding, atomic install/update and breaking-schema/removed-tool/refused-grant protections (migration 0060).
- Customer evaluation catalog, portable import/export, budgeted preview, bounded mock/sandbox runs with streaming progress and trace-gated diagnostics, paired experiment comparison and scoped baselines (AGT-61–70).
- Declarative workflows with immutable revisions, static validation, fixture simulation, durable run/outbox ledger, action-digest approvals with portal review and consent rechecks, uncertain tool-effect reconciliation, versioned schedule/event triggers, and the Workflows console (AGT-32, 35–38, 46–48).
- Separate input and workflow approval inboxes with responder-scoped pending lists, stale/race/double-submit/expiry handling and confidential projection for ineligible approvers (AGT-47).
- Redacted run detail timelines with request-ID lookup, resumable SSE entries, redacted exports, permitted recovery actions and controlled tool-effect reconciliation in the run inspector (AGT-48).
- Signed outbound webhook endpoints with filtered events, one-time HMAC signing secrets, key rotation metadata, retry budgets, durable delivery outbox, audited replay without re-invoking business tools, and the Developers console (AGT-60).
- Bounded typed agent steps in `@kasitek/runtime`, real-engine signal/wait conformance and Gate G5 journal-replay recovery tests, and the field-service evaluation journey suite.
- Hardening: async run event/status projections flush before the final run outcome transaction writes waiting/failed status, preventing a delayed `run.started` projection from overwriting `waiting` with `running`; workflow run worker leases, agent-step tool effect replay safety, worker-hosted webhook dispatcher, previous-signature rotation grace, payload request-ID lookup, browser event stream close handling, and portal capability projection fix.
- Plan 7 qualify and pilot: scoped tenant-safe operations health/metrics/incidents APIs and console with bounded Prometheus labels, human-wait separation, worker heartbeats/capacity, request/trace correlation, spend-window budgets and quota enforcement; restore/upgrade fences with quarantined restore (`OUTBOUND_EFFECTS_DISABLED`), restore-fence export/apply/verify/validate, pre-scope upgrade rehearsal and rollback docs; outbound authenticated private connector pilot with one-time enrollment, short-lived sessions, allowlisted Field Manager capabilities, lease/result fencing, rotation/disconnect/revoke and no direct-network fallback; optional federated identity provider adapter with explicit group mappings, exchange, revision rollback and immediate group-removal revocation; optional external HTTP/Vault secret resolvers with scoped refs, rotation/revisions/tests and fail-closed outage/expiry behavior; Community self-hosted/hosted qualification harness and Evals report/gate CLI with pinned AGT-78 lifecycle suite parity through SDK and console (migration 0059).
- Plan 6 evaluation governance and capture: permissioned production capture proposals with sanitized transforms, masking reports, control-verified review into immutable regression cases, destination suite draft updates and withdrawal invalidation of dependent evidence; replay and sandbox isolation with explicit missing-observation blockers and blocked production tools/memory; versioned deployment gate policies, target mappings, evidence projection from evaluation runs and commit-time eligibility explanations/decision history; optional calibrated judge connections with redacted field permissions, qualification/invalidation and budgeted usage; evaluation worker admission limits, cost reservations, leases with epochs, cleanup reconciliation, queue health and disable-and-drain controls; Governance and capture-wizard console surfaces (migration 0058).

## [0.1.0] - 2026-12-09

### Added
- First public release of **KasiTek Agents** (`Kasitek-Labs/agents`) under the **Sustainable Use License v1.0 (`SUL-1.0`)**, with the TypeScript client SDK (`@kasitek/agents-client`) under **Apache-2.0**.
- Self-hosted agent control plane with Fastify API, SSE streaming, built-in operator UI, PostgreSQL + pgvector storage, knowledge ingestion/retrieval, MCP connectors, approval policies, `@kasitek/runtime` execution, and durable workers backed by **KasiTek Execution** (`Kasitek-Labs/execution`).
- Image-based Community self-hosting Docker Compose stack under [`deploy/compose.yaml`](deploy/compose.yaml) and [`deploy/.env.example`](deploy/.env.example).
- Standalone `Dockerfile`, published container image (`ghcr.io/kasitek-labs/agents`), and npm TypeScript SDK (`@kasitek/agents-client`) with provenance.

## [0.0.0]

- Initial agent server V1 implementation: registry, tools, conversations,
  runs, sessions, multi-agent handoff, approvals, SSE, Postgres stores,
  queue worker, execution-engine worker, API keys, metrics, Docker, CI.

[Unreleased]: https://github.com/Kasitek-Labs/agents/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Kasitek-Labs/agents/releases/tag/v0.1.0
