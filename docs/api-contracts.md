# API contract helpers

> Status: current as of 2026-12-15

Shared helpers live in [`apps/api/src/contracts.ts`](../apps/api/src/contracts.ts) and are applied to new scoped operations first (`/v1/projects`, `/v1/environments`, `/v1/operator-grants`, readiness and capability discovery).

## Errors and request IDs

* Every JSON error uses `{ error: { code, message, requestId, fieldPath?, retryable?, details? } }`.
* `requestId` is Fastify's request ID; the `onSend` hook stamps it into legacy route-level error objects that omit it.
* Validation errors set `fieldPath`; conflicts and authorization failures set `retryable: false`. Thrown `ApiHttpError` values keep their status, code and safe fields through the global error handler.

## Resource revisions

* Scoped mutable resources (`projects`, `environments`) expose an integer `revision`.
* Edits accept `If-Match: "<revision>"` (or `expectedRevision` / `revision` in the JSON body) and return `409 REVISION_CONFLICT` with `details.currentRevision` when stale.
* Updates increment the revision atomically (`where id = $1 and tenant_id = $2 and revision = $3`) and set an `ETag` response header.

## Scoped idempotency receipts

* Mutating scoped operations accept `Idempotency-Key`.
* A receipt is keyed by `(tenant_id, principal_id, operation scope, key)` and stored in `idempotency_receipts`.
* The same key and payload from the same identity replays the stored status/body with `idempotency-replayed: true`; a changed payload returns `409 IDEMPOTENCY_CONFLICT` without mutating.
* Concurrent requests serialize on a transaction-scoped advisory lock, so one mutation and one audit record are written.
* Receipt bodies are redacted before storage. Credential-shaped keys (`key`, `token`, `secret`, `password`, `authorization`, …) and secret values are replaced with `[REDACTED]`; a replay never reissues a one-time secret.

## Opaque cursors

* New list operations accept `limit` (1–200) and `cursor`.
* Cursors are HMAC-signed keyset positions bound to tenant, principal, environment and a hash of the active filters.
* A cursor from another identity, filter set or environment returns `400 INVALID_CURSOR`.

## Legacy v1 exceptions

Existing consumers keep their v1 behaviour during the compatibility window. The following legacy shapes are intentionally unchanged:

| Area | Legacy exception |
|---|---|
| Agent edits | `PATCH /v1/agents/{id}` keeps `expectedUpdatedAt` optimistic check and `409 AGENT_CONFLICT`; no `revision` field yet |
| Agent versions | `POST /v1/agents/{id}/versions` keeps `expectedVersion` and `409 VERSION_CONFLICT` |
| Session messages | `POST /v1/sessions/{id}/messages` keeps body `idempotencyKey` backed by `run_idempotency`; header receipts are not required for old clients |
| Lists | Existing `GET /v1/agents`, `GET /v1/sessions`, `GET /v1/runs/{id}/events`, knowledge and MCP lists keep their current filters/limits; they do not return `nextCursor` |
| Session transcripts | Existing `before` sequence pagination is unchanged |
| SSE streams | Existing `Last-Event-ID` / `after` event-id resumption is unchanged |
| Tools, knowledge, MCP, approvals, provider and tenant admin routes | Existing request/response shapes and error codes are unchanged; new rule adoption is additive and documented per operation |

Adding a new management operation requires the helpers above unless it explicitly documents a compatibility exception here.

## Model cost provenance

The bundled runtime preserves provider-reported model costs across supported
HTTP model protocols, including streamed usage. Model completion events and ATIF
trajectories carry that amount with its provider source. When only token counts
are available, configured model pricing supplies an estimate. Missing pricing
remains unavailable. Historical events with no captured cost are not backfilled.
