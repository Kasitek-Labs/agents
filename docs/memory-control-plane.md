# Memory control plane (MEM-20)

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
