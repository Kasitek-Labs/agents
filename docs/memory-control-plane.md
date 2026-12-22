# Memory control plane

The Agents API exposes a logical control plane for KasiTek Memory stores, immutable category versions and reusable agent bindings. No store credentials or raw memory values are stored or returned by these endpoints; secrets are referenced by existing `secret_refs` ids.

## Endpoints

All routes require `Authorization: Bearer <api-key>` and use the caller's resolved project/environment scope (or `x-project-id` / `x-environment-id` overrides). OAuth tokens need `memory:read` for GET requests and `memory:write` for mutations.

| Route | Purpose |
|---|---|
| `POST /v1/memory/stores` | Register a logical store (`in-memory`, `sqlite`, `postgres`, `pgvector`) with modes, durability, optional embedding metadata and logical `secretRef`. Raw credential fields are rejected. |
| `GET /v1/memory/stores` | List permitted store metadata in the request scope. |
| `POST /v1/memory/stores/{id}/test` | Return redacted capability health (`ready`, `misconfigured`, `disabled`), secret/resolver availability, embedding configuration and checks. |
| `POST /v1/memory/categories` | Publish an immutable category version with pinned schema, subjects, keys, retention, recall budgets, searchable fields and digest. Versions must be sequential and cannot be republished. |
| `GET /v1/memory/categories` | List the latest published version per category. |
| `GET /v1/memory/categories/{id}/versions` | List all published versions (newest first). |
| `POST /v1/memory/bindings/preview` | Validate a binding without creating resources; returns blockers/warnings, store health, resolved categories and effective retrieval policy. |
| `POST /v1/memory/bindings` | Create a reusable binding (`storeId`, category versions, `allowedModes`, `defaultMode`, `outage`, `required`, `allowRemoteQueryText`, limits). Rejects invalid/unavailable configurations. |
| `GET /v1/memory/bindings`, `GET /v1/memory/bindings/{id}` | List or fetch bindings in scope. |

Store modes `semantic` and `hybrid` are accepted only for `pgvector`, require registered embedding provider metadata, and must be supported by the referenced store for a binding. `postgres`/`pgvector` stores require a logical database `secretRef`. Remote embedding query-text egress defaults to denied (`allowRemoteQueryText: false`).

## Agent preflight and exports

`AgentVersionConfig.memoryBindingId` references a registered binding logically. Portable definitions accept the field, preflight validates that the binding is active in the destination scope, resolves category versions and store health without creating resources, and reports blockers such as `MEMORY_BINDING_NOT_FOUND`, `MEMORY_CATEGORY_VERSION_MISSING`, `MEMORY_MODE_UNSUPPORTED`, and `MEMORY_STORE_UNAVAILABLE`. Warnings are used for optional `outage: "omit"` bindings when `required: false`. Exports contain only the logical binding id — never store credentials or secret reference contents.

## Verification

`test/memory-control-plane.test.ts` covers registration/health/binding via raw HTTP, tenant isolation, raw credential and missing-secret rejection, immutable/sequential category versions, unsupported modes and missing versions, preflight readiness/blockers, safe exports and migration `0061_memory_control_plane`.

## Authorization, revocation and redaction

Memory control-plane routes require separate memory permissions: `memory:manage` for store/category/binding configuration and redacted health tests, `memory:read` for record recall/list/activity access, `memory:write` for remember/correct operations and `memory:forget` for logical deletion and deletion status. Admins hold all memory permissions; other principals need the matching grant (or `memory:*`). A principal that can test store health cannot read memory facts, and a record reader cannot change configuration.

API key or principal grant revocation takes effect on the next request. Memory audit metadata uses an allow-list (`memoryActivityMetadata`) of non-sensitive identifiers such as store/binding/category ids, versions, modes, counts and status codes; values, lookup text, vectors, credentials and raw provider errors are excluded. `memoryActivityMetadata` and permission helpers live in `packages/core/src/memory/auth.ts` for reuse by record/recall/activity routes.

## Records, recall, deletion and activity

Routes under `/v1/memory` use the separate permissions and are scoped to the resolved project/environment plus a registered active store:

| Route | Behavior |
|---|---|
| `POST /v1/memory/records` | Remember explicit typed values. Requires `memory:write`, `Idempotency-Key`, a published category version and valid value/source. Replays return the same receipt; changed input under the same key returns 409. |
| `GET /v1/memory/records`, `GET /v1/memory/records/{id}` | List/inspect visible active records with `memory:read`, optional subject/category filters and signed cursor pagination bound to query + caller. Forgotten/expired records return 404. |
| `PATCH /v1/memory/records/{id}` | Correct with `memory:write`, `If-Match: "g<gen>.r<rev>"` (missing 428, stale 412), `Idempotency-Key` and concurrent row locking. |
| `DELETE /v1/memory/records/{id}` | Forget with `memory:forget`, `If-Match` and `Idempotency-Key`; returns 202 pending receipt, hides record immediately (404/recall empty) while cleanup remains pending. Replay returns the same receipt. |
| `GET /v1/memory/deletions/{id}` | Read pending/cleanup status by record id or forget operation id with `memory:read`. |
| `POST /v1/memory/recall` | Explicit-key and bounded lexical recall over permitted active records; explicit keys rank first, then matched terms, recency and stable id; empty text with no keys yields empty. |
| `GET /v1/memory/activity` | Redacted activity history (allow-listed metadata only; no values or query text). |

The headless TypeScript SDK exposes `rememberMemoryRecord`, `listMemoryRecords`, `inspectMemoryRecord`, `correctMemoryRecord`, `forgetMemoryRecord`, `getMemoryDeletionStatus`, `recallMemory` and `listMemoryActivity`; OpenAPI/SDK artifacts are regenerated from `docs/openapi.source.json`. A runnable headless example lives at `sdk/typescript/examples/memory-records.ts`.

## Library-backed records and cutover

Agents records, revisions, receipts, ranking, expiry and deletion cleanup live only in the configured `@kasitek/memory` adapter. `packages/core/src/memory/client.ts` is the single subject-bound client factory used by the record API and future Runtime integration. Agents keeps only control-plane metadata and the redacted `memory_activity` audit table.

`memory_record_refs` (migration `0064_memory_record_refs.sql`) is a metadata index from a record id to its immutable store, subject, category version and key. By-id operations use it to construct the bound Memory client; it holds no values, revisions, receipts or deletion state. List requests without a subject fan out through the referenced subjects and merge only library-visible records.

The Agent scope maps to the Memory scope with stable sentinels for legacy null project/environment fields, and the store id is the Memory namespace. For normal scoped records this preserves the record id derivation used by the record API. `@kasitek/memory` is currently pinned in `vendor/kasitek-memory-0.1.0.tgz`; `pnpm check:memory-boundaries` verifies its SHA-256, rejects direct `memory_records`/`memory_receipts` code access and rejects private library imports. The only legacy-table reader is the offline cutover tool.

For an installation with pre-cutover rows in `memory_records`/`memory_receipts`:

1. Pause writes for the affected stores and take a verified backup of both Agents and the configured Memory backends.
2. Run `DATABASE_URL=... pnpm memory:import-records`. The importer resolves each store secret server-side, checks the derived record id, preserves active heads/revisions and latest replayable receipts, carries forgotten heads as hidden state with erasure markers/pending cleanup, and upserts `memory_record_refs`. It stops on unmappable state and is idempotent on rerun.
3. Verify replay of an imported operation returns the same receipt and one current revision, and forgotten records remain hidden.
4. Resume traffic on the library-backed path. Retire the obsolete `memory_records`/`memory_receipts` tables only in a separate reviewed migration after verification and backup retention are complete.
5. Rollback before new writes: restore the backed-up Agents and Memory stores. After new writes, stop traffic and recover from the authoritative Memory store plus the latest erasure journal; never restore stale data.

## Runtime-managed recall

An agent version with `config.memoryBindingId` resolves its binding at run start and resume:

- `POST /v1/sessions` accepts optional `memorySubject: { type, id }` and `memoryTemporary: true|false`. The subject is stored on the session and is immutable for its runs. It is distinct from the caller's principal identity.
- The Agents executor builds one `ManagedMemoryPort` per run from the binding, using the same `packages/core/src/memory/client.ts` factory as the record API. Runtime receives only opaque record revision references in durable state; resolved values exist only in the transient model request before a new call.
- Each retrieve/resolve call constructs a fresh subject-bound Memory client and rechecks the principal's current `memory:read` grant in PostgreSQL. A revoked grant or unavailable store fails a required binding; an optional binding omits memory and emits the runtime outage event.
- Recall uses the binding's default mode and limits. The platform never automatically writes final model output into memory; explicit writes continue through the public record API/SDK.
- `memoryTemporary: true` skips constructing the port or policy, so no memory read, write, ranking or receipt occurs even when the agent has a required binding. This is the session-level temporary mode before the first message.
- Delegated child agents do not inherit the parent's memory binding or port. An unbound agent version behaves exactly as before.

### Verification

`test/memory-runtime-integration.test.ts` covers live recall, correction visibility, subject isolation, temporary sessions with zero recall activity, unbound agents and explicit failure when a required binding has no subject. `test/memory-control-plane.test.ts` covers the configuration contract.

### Engine recovery evidence

`test/engine-api-e2e.test.ts` runs the managed-memory flow through the real `kasitek-execution-server` worker protocol (`EngineDispatcher` + `EngineWorker` + `EngineExecutionAdapter`) against the pinned Execution engine build. It verifies:

- a bound agent receives the managed memory block through the engine and completes normally;
- after a worker crash following the committed retrieval step, forgetting the record through `DELETE /v1/memory/records/{id}` before recovery means the resumed model request contains no `<managed_memory>` block and no forgotten value, while the record remains 404 and deletion cleanup remains pending;
- after revoking the session principal's `memory:read` grant during a crash, recovery fails the run with zero new model calls.

Only opaque revision references cross the engine step journal; resolved text is re-created from the live Memory store at the uncommitted model-call boundary. Run this proof with `DATABASE_URL=... pnpm --dir agents exec vitest run test/engine-api-e2e.test.ts -t "managed memory through the engine"` and the Execution engine binary available at `execution/target/debug/kasitek-execution-server` (`ENGINE_BINARY_REQUIRED=true` in CI).

## Explorer and standalone host

The Memory section's **Explorer** tab lists records for an explicitly entered subject and store, runs a recall probe, shows provenance and expiry, and offers revision-checked correction and conditional forgetting. It uses only the public records/deletion routes. A stale tab receives `412 MEMORY_VERSION_CONFLICT`, displays a conflict message and must reload/review the latest revision; it never retries blindly. A successful forget removes the row immediately and shows cleanup status from `GET /v1/memory/deletions/{id}` until the adapter reports completion. The UI explains that transcripts, tool logs and previous model outputs follow separate retention.

Roles with only `memory:read` can use the Explorer (entering the store id supplied by their administrator) but no configuration or write controls. Roles with `memory:manage` but not record grants see configuration only.

For a product host, [`examples/memory-host`](../examples/memory-host/README.md) demonstrates optional controls with only `@kasitek/agents-client`: the host backend resolves its own workspace session and subject, checks its own permission, and forwards list/recall/correct/forget/session requests to Agents. It has no Memory import, database driver, store credential or recall loop. The sample's workspace switch clears displayed results before loading the new subject; a denied workspace receives 403 with no data; session creation forwards `memoryTemporary: true`.


## Persistent chat memory experiments (opt-in)

Cross-chat recall is independent of transcript persistence and remains opt-in. A chat transcript is saved even when memory is disabled; a bound agent recalls only through its configured `memoryBindingId` and explicit memory subject. Draft chats strip managed-memory bindings and never write production memory. Explicit writes/corrections/forgetting use the record API/SDK above and are visible in redacted activity.

Paired experiment (isolated test stores only):

1. Register a separate test store, category and scoped binding; bind a test agent version to it. Keep an unbound agent (memory off) as the control.
2. In chat A on the bound agent with subject `customer:c1`, save the synthetic fact via `POST /v1/memory/records` (explicit write, not automatic final-output memory). Verify the next turn/model call contains the managed-memory block. Restart the server and verify chat A still recalls it from the store while chat A transcript remains intact.
3. In chat B on the memory-off control with the same synthetic prompt, verify no `<managed_memory>` block and no recall. Then explicitly bind the scoped memory configuration, save the fact for that subject, and verify chat B now recalls it intentionally.
4. Verify another user cannot open chat A (owner isolation) and another memory subject/store cannot read the synthetic fact. Verify `DELETE /v1/memory/records/{id}` (with `If-Match` and `Idempotency-Key`) removes future recall immediately while deletion cleanup may remain pending; activity shows redacted operations without values. Existing `test/memory-runtime-integration.test.ts` covers recall, correction, subject isolation, temporary sessions, memory-off/unbound agents and explicit required-binding failure; `test/persistent-chat-memory-experiment.test.ts` covers the paired persistent-chat experiment, and chat tests cover memory-off persistent chats and Draft binding stripping.
