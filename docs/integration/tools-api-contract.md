# Tools and HTTP connections API contract

> Status: baseline, PR #181 (`3a2b624`), and PR #183 (`f544d5a`) reflect implemented code. `#176` Part 2 entries (`capabilities.tools` and `/v1/tools/http/*`) specify the target contract for branch `feat/http-builder-importers-176` and are **not yet registered** on commit `f544d5a`.

Contract reference for HTTP connections, tool definitions, built-in tools, MCP catalogue endpoints, and the `#176` HTTP builder/importer surface. See [API contract helpers](../api-contracts.md) for shared error, revision, idempotency, and cursor rules, and [MCP catalogue integration for Nexus](mcp-catalogue-nexus.md) for full MCP discovery examples.

## Delivery status matrix

| Endpoint / feature | Status | Introduced |
|---|---|---|
| `GET/POST /v1/tools`, `GET /v1/tools/:id`, `POST /v1/tools/:id/versions`, `GET /v1/tools/builtin` | Shipped | Prior baseline (extended with `connection` / `connectionId` / origin checks in PR #183) |
| `GET /v1/mcp/catalogue`, `/v1/mcp/connections*` | Shipped | Prior baseline |
| `GET /v1/mcp/catalogue/search`, `GET /v1/mcp/catalogue/:id`, `GET /v1/mcp/catalogue/status`, `POST /v1/mcp/catalogue/sync` | Shipped | PR #181 (`#177`) |
| `GET/POST /v1/http-connections`, `GET/PATCH/DELETE /v1/http-connections/:id`, `GET /v1/http-connections/:id/dependencies` | Shipped | Prior baseline + auth/verification fields & `If-Match`/`Idempotency-Key`/`nextCursor` in PR #183 (`#176` Part 1) |
| `POST /v1/http-connections/:id/test`, `POST /v1/http-connections/:id/rotate` | Shipped | PR #183 (`#176` Part 1) |
| Hardened HTTP execution (`http-tools.ts`, `http-connections.ts`: `bearer`, `api_key`, `basic`, `custom_headers`, SSRF/redirect guards, byte limits, deadlines) | Shipped | PR #183 (`#176` Part 1) |
| `GET /v1/capabilities` `tools` flags | Target contract | `#176` Part 2 (not yet on `f544d5a`) |
| `POST /v1/tools/http/validate` | Target contract | `#176` Part 2 (not yet on `f544d5a`) |
| `POST /v1/tools/http/test` | Target contract | `#176` Part 2 (not yet on `f544d5a`) |
| `POST /v1/tools/http/import/openapi/preview` | Target contract | `#176` Part 2 (not yet on `f544d5a`) |
| `POST /v1/tools/http/import/curl/preview` | Target contract | `#176` Part 2 (not yet on `f544d5a`) |
| `POST /v1/tools/http/import/commit` | Target contract | `#176` Part 2 (not yet on `f544d5a`) |

## Baseline endpoints and compatibility constraints

Existing consumers retain their v1 contracts:

- **`/v1/http-connections`**: CRUD, `/dependencies`, `/test`, `/rotate`. Uses the new API contract helpers (`ETag` + `If-Match`/`revision`, `Idempotency-Key` on `POST`/`PATCH`, HMAC-signed `nextCursor` on `GET` list).
- **`/v1/tools` & `/v1/tools/:id/versions`**: Legacy shapes are preserved (`GET /v1/tools` returns `{ tools }` without `nextCursor`; secrets inside `config` are redacted). New `httpConnectionId` and inline `connection` fields are additive.
- **`/v1/tools/builtin`**: Returns `{ tools: [{ id, label, description, configured, requiresSetup, setupNote? }] }` from `BUILTIN_TOOL_CATALOGUE`.
- **`/v1/mcp/catalogue` & `/v1/mcp/connections`**: Legacy `{ entries }` list remains curated-only; new search/detail/status/sync routes are additive (see [mcp-catalogue-nexus.md](mcp-catalogue-nexus.md)).
- **Unified connection lifecycle (`/v1/connections*`)**: HTTP connections also appear under `GET /v1/connections`, `GET /v1/connections/:id`, `GET /v1/connections/:id/dependencies`, `POST /v1/connections/:id/test`, `GET /v1/connections/:id/rotations`, `POST /v1/connections/:id/rotate`, and `POST /v1/connections/:id/revoke` (`connection_kind = 'http'`).
- **Agent `toolIds` vs `toolRefs`**:
  - Environment-local agent configs bind UUIDs in `config.toolIds` (`apps/api/src/app.ts`).
  - Portable agent definitions and integration packages bind logical tool names in `config.toolRefs` and reject `config.toolIds` with `LOCAL_TOOL_IDS` (`packages/core/src/agent-definition.ts`).
- **Legacy inline HTTP GET query & POST JSON preservation** (`packages/core/src/http-tools.ts`):
  - `GET` / `HEAD` requests serialize top-level `args` into URL query parameters (arrays append repeated keys; objects are JSON-stringified; `null`/`undefined` are skipped; a query-location `api_key` auth parameter cannot be overridden by `args`).
  - `POST` / `PUT` / `PATCH` / `DELETE` requests set `content-type: application/json` and send `JSON.stringify(args)`.
  - Legacy `config.authToken` (Bearer) and `config.signingSecret` (HMAC-SHA256 `x-signature`) remain supported when `httpAuth` is not provided.
  - Action-level request signing uses `config.signingSecretRef` (a tenant-scoped `secret_refs` row ID) instead of a raw secret. The action draft field `signingSecretRef` is accepted by validate/test/save/version/import flows; the referenced secret value is resolved only when live-testing or executing the tool. Connection auth types are unchanged and do not represent HMAC signing.
  - Platform headers are always stamped and cannot be overridden: `idempotency-key` (or configured `idempotencyHeader`), `x-run-id`, `x-tenant-id`, `x-tool-call-id`, `x-timestamp`, and optional `x-signature`.
  - Write-risk defaults: `method === "GET"` defaults to `risk: "read"`; all other methods default to `risk: "write"`. Non-`read` tools must declare either `retry: { mode: "manual" }` (defaults `requiresApproval: true`) or `retry: { mode: "deduplicated", ... }` with `idempotencyHeader`.
  - Runtime safety limits: `maxResponseBytes` defaults to `4 MiB`, `maxRedirects` is `5`, `defaultTimeoutMs` is `30s`, `maxTotalDeadlineMs` is `120s`, `maxRetryAfterMs` is `30s`. Cross-origin redirects are blocked whenever credentials or `approvedOrigin` are set; non-`307`/`308` redirects are blocked for requests with bodies.

## Canonical Connection + Action model

1. **Connection (`http_connections`)**: reusable origin and auth configuration (`baseUrl`, optional `healthPath`, `authType`: `"none" | "bearer" | "api_key" | "basic" | "custom_headers"`, secret ref or encrypted secret, `status`, `verificationState`, `testProof`, `revision`).
   - `baseUrl` must be `https://` (or `http://` only for loopback hosts during local development), with no embedded credentials.
   - `verificationState` is derived: `"disabled"` (`status === "disabled"`), `"authentication_required"` (`status === "needs_auth"`), `"verified"` (`status === "available"` and `testProof` is `"reachability"` or `"authenticated"`), `"unverified"` (`lastHealthAt` is set without passing proof), or `"saved"` (never tested).
   - Protected headers (`PROTECTED_HTTP_HEADERS` + `ALWAYS_DENIED_HEADERS`) are rejected in `custom_headers` (including `Authorization`, which must use `bearer` or `basic`).
   - `DELETE /v1/http-connections/:id` disables (`status = 'disabled'`, `deleted: false, disabled: true`) when any tool references it; otherwise it hard-deletes.
   - Revoked HTTP connections (`connection_revocations` newer than the latest succeeded `credential_rotations` row) fail runtime auth and new tool binding until rotated.
2. **Action (`tools` + `tool_versions`)**: immutable versioned operation schema (`name`, `kind: "http"`, `schema`, optional `outputSchema`, `config`, `httpConnectionId`).
   - Bind an existing connection via `connectionId` (top-level or `config.connectionId`), or create one atomically via inline `connection` on `POST /v1/tools` (mutually exclusive with `connectionId`).
   - When bound to a connection, full `url` values must match the connection's origin; relative paths resolve against `baseUrl`.
   - When unbound and `url` is a full HTTP(S) URL, the server checks `findHttpConnectionsByOrigin`; if multiple active connections match that origin, creation fails with `409 AMBIGUOUS_HTTP_CONNECTION`.
3. **MCP tools** remain on `mcp_connections` + staged/accepted discovery snapshots (`POST /v1/tools` with `kind: "mcp"` returns `400 MCP_CONNECTION_REQUIRED`).
4. **Built-in tools** remain server-owned via `GET /v1/tools/builtin`.

## Capability discovery (`GET /v1/capabilities`)

On commit `f544d5a`, `GET /v1/capabilities` does **not** yet emit a `tools` block. In `#176` Part 2, add the additive `tools` object:

```json
{
  "tools": {
    "httpConnections": true,
    "httpActionBuilder": true,
    "httpImporters": ["openapi", "curl"],
    "mcpCatalogueSearch": true,
    "builtinMetadata": true
  }
}
```

Client degradation rules for older servers:

- Missing `capabilities.tools` or `httpConnections !== true`: disable reusable HTTP connection management UI; fall back to legacy tool forms.
- `httpActionBuilder !== true`: hide guided `/v1/tools/http/validate` and `/v1/tools/http/test` flows.
- `httpImporters` missing or missing `"openapi"` / `"curl"`: hide the corresponding importer tab.
- `mcpCatalogueSearch !== true`: fall back to legacy `GET /v1/mcp/catalogue`.
- `builtinMetadata !== true`: render only `{ id, label, description, configured, requiresSetup, setupNote }`.

## Permissions matrix

All routes require an authenticated principal. `canManageTools(auth)` and `canManageProviders(auth)` both require `!auth.restrictedProjectId`.

| Route | Scope / grant check | OAuth bridge scope |
|---|---|---|
| `GET /v1/http-connections`, `GET /v1/http-connections/:id`, `GET /v1/http-connections/:id/dependencies` | `resolveScope(..., "agents:read")` | Not mapped (no prefix rule) |
| `POST /v1/http-connections`, `POST /v1/http-connections/:id/rotate` | `resolveScope(..., "agents:write")` + `canManageTools` (`admin` or `tools:write`) | Not mapped |
| `PATCH /v1/http-connections/:id`, `DELETE /v1/http-connections/:id` | Same-tenant check + `canManageTools` (`admin` or `tools:write`) | Not mapped |
| `POST /v1/http-connections/:id/test` | `resolveScope(..., "tools:write")` + `canManageTools` (`admin` or `tools:write`) | Not mapped |
| `GET /v1/tools`, `GET /v1/tools/:id` | `resolveScope(..., "tools:read")` | `tools:read` |
| `GET /v1/tools/builtin` | Authenticated tenant | `tools:read` |
| `POST /v1/tools`, `POST /v1/tools/:id/versions` | `resolveScope(..., "tools:write")` (+ `canManageTools` when inline `connection` is present) | `tools:write` |
| `POST /v1/tools/http/validate`, `/test`, `/import/*/preview`, `/import/commit` (`#176` Part 2) | `resolveScope(..., "tools:write")` + `canManageTools` (`admin` or `tools:write`) | `tools:write` |
| `GET /v1/mcp/catalogue*` | Authenticated tenant | `tools:read` |
| `POST /v1/mcp/catalogue/sync` | `canManageProviders` (`admin` or `providers:manage`) | `tools:write` |

## Field-level error codes

All error responses use `{ error: { code, message, requestId, fieldPath?, retryable?, details? } }`.

| Status | `code` | Typical `fieldPath` | Trigger |
|---|---|---|---|
| `400` | `INVALID_HTTP_CONNECTION` | `name`, `baseUrl`, `healthPath`, `path`, `method`, `testPath` | Missing/oversized name, non-HTTPS/non-loopback `baseUrl`, embedded credentials, `healthPath` missing leading `/`, invalid probe method |
| `400` | `INVALID_HTTP_CONNECTION_AUTH` | `auth`, `auth.authType`, `auth.secretRefId`, `auth.secret`, `auth.username`, `auth.password`, `auth.headerName`, `auth.paramName`, `auth.location`, `auth.prefix`, `auth.headers.<name>`, `auth.headerSecretRefs.<name>` | Unsupported `authType`, mutually exclusive `secretRefId` + inline secret, missing required auth fields, unknown `secretRefId`, control chars, duplicate headers |
| `400` | `INVALID_HEADER_NAME` | `headerName`, `auth.headerName`, `auth.headers.<name>` | Empty or non-RFC token header name or control characters |
| `400` | `PROTECTED_HEADER` | `headerName`, `auth.headers.<name>`, `auth.headerSecretRefs.<name>` | Attempt to configure a protected/denied header, or `Authorization` in `custom_headers` |
| `400` | `INVALID_BASE_URL` | `baseUrl` | Malformed URL passed to origin matching |
| `400` | `INVALID_DESTINATION` | — | Probe `path` / `testPath` is protocol-relative (`//`) or leaves the connection origin |
| `400` | `ROTATION_TEST_FAILED` | — | Staged credential failed probe during `/rotate`; active credential remains unchanged |
| `400` | `REVISION_REQUIRED` | `revision` | `PATCH /v1/http-connections/:id` omitted `If-Match` and body `revision`/`expectedRevision` |
| `400` | `INVALID_REVISION` | `If-Match`, `revision` | Non-integer revision or mismatch between `If-Match` and body |
| `400` | `INVALID_PAGINATION` / `INVALID_CURSOR` | `limit`, `cursor` | `limit` outside `1..200`, or invalid/expired/mismatched cursor |
| `400` | `INVALID_TOOL` | `connection`, `connectionId`, `outputSchema`, `config.url`, `retry`, `signingSecretRef` | Inline `connection` on non-HTTP tool or combined with `connectionId`, disabled/revoked connection, invalid `outputSchema`, cross-origin URL, write tool missing retry declaration or `idempotencyHeader`, non-string or unknown tenant `signingSecretRef` on save/version/import (draft validation/test results report `INVALID_SIGNING_SECRET_REF` or `SECRET_REF_NOT_FOUND` at `fieldPath = "signingSecretRef"`) (note: missing `name`/`inputSchema` on `POST /v1/tools` currently returns HTTP `200` with `{ error: { code: "INVALID_TOOL" } }` for legacy compatibility) |
| `400` | `MCP_CONNECTION_REQUIRED` | — | `POST /v1/tools` or `/:id/versions` called with `kind: "mcp"` |
| `401` | `CREDENTIAL_UNAVAILABLE` | — | Stored secret ref or encrypted secret could not be decrypted/resolved |
| `403` | `HTTP_CONNECTION_DISABLED` / `HTTP_CONNECTION_REVOKED` | — | Runtime auth attempted on a disabled or revoked connection |
| `403` | `FORBIDDEN` | — | Caller lacks required role/grant or is project-restricted |
| `404` | `NOT_FOUND` | — | Connection or tool not found in scope |
| `409` | `HTTP_CONNECTION_EXISTS` | `name`, `connection.name` | Case-insensitive duplicate connection name in tenant |
| `409` | `AMBIGUOUS_HTTP_CONNECTION` | `connectionId` | Unbound full URL matches multiple active connections (`details.matchingConnections` lists them) |
| `409` | `REVISION_CONFLICT` | — | Stale `If-Match` / `revision` (`details.currentRevision` included on `PATCH`) |
| `409` | `IDEMPOTENCY_CONFLICT` | — | Reused `Idempotency-Key` with a different request payload |

Runtime `HttpToolError` codes raised by `executeHttpTool` (also surfaced during HTTP tool tests): `HTTP_INVALID_URL`, `HTTP_ORIGIN_MISMATCH`, `HTTP_HOST_NOT_ALLOWED`, `HTTP_PRIVATE_ADDRESS_BLOCKED`, `HTTP_DNS_RESOLUTION_FAILED`, `HTTP_INVALID_HEADER`, `HTTP_PROTECTED_HEADER`, `HTTP_INVALID_REDIRECT`, `HTTP_TOO_MANY_REDIRECTS`, `HTTP_CROSS_ORIGIN_REDIRECT_BLOCKED`, `HTTP_WRITE_REDIRECT_BLOCKED`, `HTTP_RESPONSE_TOO_LARGE`, `HTTP_MALFORMED_RESPONSE`, `HTTP_UNEXPECTED_CONTENT_TYPE`, `HTTP_TIMEOUT`, `HTTP_ABORTED`, `HTTP_NETWORK_ERROR`, `HTTP_<status>`.

## Headless examples — shipped endpoints

### `POST /v1/http-connections`

Auth fields may be supplied nested under `auth` or at the top level (`authType`, `secretRefId`, `secret`, `username`, `password`, `headerName`, `paramName`, `location`, `prefix`, `headers`, `headerSecretRefs`). Supported `authType` modes: `none`, `bearer` (optional `headerName`, `prefix`), `api_key` (`location: "header" | "query"` with `headerName` or `paramName`), `basic` (`username` + `password`/`secret`/`secretRefId`), and `custom_headers` (`headers` and/or `headerSecretRefs`, never `secretRefId`).

Request:

```http
POST /v1/http-connections HTTP/1.1
Authorization: Bearer <token>
Idempotency-Key: conn-crm-001
Content-Type: application/json

{
  "name": "Acme CRM",
  "baseUrl": "https://api.acme-crm.example",
  "healthPath": "/v1/me",
  "auth": {
    "authType": "bearer",
    "secretRefId": "sec_01j..."
  }
}
```

Response (`201 Created`, header `ETag: "1"`, optional `idempotency-replayed: true`):

```json
{
  "connection": {
    "id": "hconn_01j...",
    "tenantId": "ten_01j...",
    "projectId": "proj_01j...",
    "environmentId": "env_01j...",
    "name": "Acme CRM",
    "baseUrl": "https://api.acme-crm.example",
    "healthPath": "/v1/me",
    "authType": "bearer",
    "hasAuth": true,
    "secretRefId": "sec_01j...",
    "authConfig": {},
    "status": "unavailable",
    "verificationState": "saved",
    "testProof": "none",
    "lastHealthAt": null,
    "lastErrorCode": null,
    "revision": 1,
    "createdAt": "2026-12-28T06:00:00.000Z",
    "updatedAt": "2026-12-28T06:00:00.000Z"
  }
}
```

### `GET /v1/http-connections`

```http
GET /v1/http-connections?limit=25 HTTP/1.1
Authorization: Bearer <token>
```

Response (`200 OK`):

```json
{
  "connections": [
    {
      "id": "hconn_01j...",
      "tenantId": "ten_01j...",
      "projectId": "proj_01j...",
      "environmentId": "env_01j...",
      "name": "Acme CRM",
      "baseUrl": "https://api.acme-crm.example",
      "healthPath": "/v1/me",
      "authType": "bearer",
      "hasAuth": true,
      "secretRefId": "sec_01j...",
      "authConfig": {},
      "status": "available",
      "verificationState": "verified",
      "testProof": "authenticated",
      "lastHealthAt": "2026-12-28T06:01:00.000Z",
      "lastErrorCode": null,
      "revision": 1,
      "createdAt": "2026-12-28T06:00:00.000Z",
      "updatedAt": "2026-12-28T06:01:00.000Z"
    }
  ],
  "nextCursor": "eyJzb3J0Ijoi..."
}
```

### `GET /v1/http-connections/:id`

Returns `200 OK` with `ETag: "<revision>"` and `{ "connection": { ... } }` (same object shape as above), or `404 NOT_FOUND`.

### `PATCH /v1/http-connections/:id`

Requires `If-Match: "<revision>"` (or body `revision` / `expectedRevision`). Changing `name`, `baseUrl`, or auth resets `status` to `"unavailable"`; changing `baseUrl` or auth resets `testProof` to `"none"`.

```http
PATCH /v1/http-connections/hconn_01j... HTTP/1.1
Authorization: Bearer <token>
If-Match: "1"
Idempotency-Key: conn-crm-patch-001
Content-Type: application/json

{
  "healthPath": "/v1/status",
  "auth": {
    "authType": "api_key",
    "location": "header",
    "headerName": "X-API-Key",
    "secretRefId": "sec_02j..."
  }
}
```

Returns `200 OK` with `ETag: "2"` and `{ "connection": { ... } }`.

### `DELETE /v1/http-connections/:id`

Unreferenced (`200 OK`):

```json
{ "deleted": true, "disabled": false, "references": 0 }
```

Referenced by tools (`200 OK`, connection disabled instead of deleted):

```json
{ "deleted": false, "disabled": true, "references": 3 }
```

### `GET /v1/http-connections/:id/dependencies`

```json
{
  "dependencies": {
    "tools": [{ "id": "tool_01j...", "name": "lookup_contact" }],
    "agents": [{ "id": "agt_01j...", "name": "Support Agent" }],
    "deployments": [{ "id": "dep_01j...", "name": "prod", "agentId": "agt_01j..." }]
  }
}
```

### `POST /v1/http-connections/:id/test`

Optional body: `{ "path": "/v1/me", "method": "GET" | "HEAD" }`. Uses `healthPath` when `path` is omitted. If neither is set, returns `ok: true` with `proof: "none"`.

```json
{
  "result": {
    "ok": true,
    "status": "available",
    "verificationState": "verified",
    "proof": "authenticated",
    "latencyMs": 142,
    "message": "HTTP connection authenticated successfully."
  }
}
```

`proof` is `"authenticated"` for `2xx` with auth, `"reachability"` for `2xx` with `authType: "none"`, or `"none"` otherwise (`401`/`403` sets `status: "needs_auth"`, `verificationState: "authentication_required"`).

### `POST /v1/http-connections/:id/rotate`

Stages and optionally probes the new credential against `testPath` (or stored `healthPath`) before committing atomically under a transaction advisory lock. Accepts `If-Match` / `expectedRevision` / `revision`.

```http
POST /v1/http-connections/hconn_01j.../rotate HTTP/1.1
Authorization: Bearer <token>
If-Match: "2"
Content-Type: application/json

{
  "authType": "bearer",
  "secretRefId": "sec_03j...",
  "testPath": "/v1/me"
}
```

Response (`200 OK`, header `ETag: "3"`):

```json
{
  "connection": { "id": "hconn_01j...", "revision": 3, "status": "available", "verificationState": "verified", "testProof": "authenticated", "...": "..." },
  "rotationId": "rot_01j...",
  "credentialVersion": 1,
  "probed": true,
  "proof": "authenticated"
}
```

### `POST /v1/tools` and `POST /v1/tools/:id/versions`

Create with an existing `connectionId` (or pass inline `connection: { name, baseUrl, healthPath?, auth }` to create both atomically; mutually exclusive with `connectionId`):

```http
POST /v1/tools HTTP/1.1
Authorization: Bearer <token>
Content-Type: application/json

{
  "name": "create_ticket",
  "kind": "http",
  "connectionId": "hconn_01j...",
  "inputSchema": {
    "type": "object",
    "properties": { "title": { "type": "string" } },
    "required": ["title"]
  },
  "outputSchema": {
    "type": "object",
    "properties": { "id": { "type": "string" } }
  },
  "config": {
    "url": "/v1/tickets",
    "method": "POST"
  },
  "risk": "write",
  "retry": { "mode": "deduplicated", "maxAttempts": 3 },
  "idempotencyHeader": "Idempotency-Key"
}
```

Response (`200 OK`):

```json
{
  "id": "tool_01j...",
  "versionId": "tver_01j...",
  "name": "create_ticket",
  "kind": "http",
  "version": 1,
  "projectId": "proj_01j...",
  "environmentId": "env_01j...",
  "httpConnectionId": "hconn_01j..."
}
```

When inline `connection` is supplied, the response also includes `"connection": { ...HttpConnectionView }`.

`POST /v1/tools/:id/versions` accepts `{ schema, config?, connectionId?, outputSchema?, risk?, retry?, url?, allowedHosts?, idempotencyHeader? }`, inherits `retry` and `idempotencyHeader` from the latest version when omitted, and returns `{ "id": "<versionId>", "toolId": "<id>", "version": 2 }`.

### `GET /v1/tools` and `GET /v1/tools/:id`

- `GET /v1/tools`: `{ "tools": [{ "id", "name", "kind", "schema", "config", "latest_version" }] }` (secrets in `config` redacted).
- `GET /v1/tools/:id`: `{ "tool": { "id", "name", "kind", "schema", "config", "httpConnectionId" }, "versions": [{ "id", "version", "schema", "config", "config_hash", "published", "created_at" }] }`.

### `GET /v1/tools/builtin`

Current response on `f544d5a`:

```json
{
  "tools": [
    {
      "id": "web_search",
      "label": "Web search",
      "description": "Search the live web.",
      "configured": false,
      "requiresSetup": true,
      "setupNote": "Configure a web search provider under Providers → Web search."
    },
    {
      "id": "current_time",
      "label": "Current time",
      "description": "Get the current time in any timezone, with date math.",
      "configured": true,
      "requiresSetup": false
    }
  ]
}
```

## Headless examples — target contract (`#176` Part 2)

> Not yet implemented on `f544d5a`. These endpoints are specified for `feat/http-builder-importers-176` and gated by `GET /v1/capabilities` -> `tools`.

All endpoints below require `tools:write` (or `admin`, not project-restricted) and reuse `validateManagedHttpTool`, `prepareHttpConnectionAuth`, and `executeHttpTool` safety guards (SSRF, origin pinning, protected headers, secret redaction, response byte limits).

#### Action-level request signing (`signingSecretRef`)

- HTTP action drafts, `POST /v1/tools`, `POST /v1/tools/:id/versions`, and `/v1/tools/http/import/commit` operations accept an optional top-level `signingSecretRef` string (or `config.signingSecretRef`); provider references are created/listed through the admin-only `POST/GET /v1/secret-refs` metadata APIs. The ref must be a non-empty string without control characters and must exist in the caller's tenant (`secret_refs.id`).
- Validation/save/import checks only tenant-scoped reference existence without resolving the secret value. Invalid draft values return `errors[].code = INVALID_SIGNING_SECRET_REF` at `fieldPath = "signingSecretRef"`; missing references return `SECRET_REF_NOT_FOUND` at `fieldPath = "signingSecretRef"` in validate/test draft results, or `400 INVALID_TOOL` (`fieldPath = "signingSecretRef"`) on save/version/import. Passing `null` or omitting the field clears signing on a new tool version.
- Live `POST /v1/tools/http/test` resolves the referenced secret through the existing tenant-scoped secret resolver and injects `signingSecret` into execution only. Runtime and live-test signing use the existing HMAC-SHA256 `x-signature` over `${timestamp}\n${method}\n${target}\n${body}` with stamped `x-run-id`, `x-tenant-id`, `x-tool-call-id`, `x-timestamp`, and idempotency headers. A resolution failure returns `ok: false`, `mode: "live"`, `error.code = "CREDENTIAL_UNAVAILABLE"` with a generic message; the secret value is scrubbed from masked previews, raw previews, projected output, and errors, and `x-signature` is masked in previews.
- Saved tools keep only `signingSecretRef` in config (returned on reads); raw legacy `config.signingSecret` remains redacted and is never required for new action drafts. Connections still reject `x-signature`/`x-timestamp` as protected headers.

### `POST /v1/tools/http/validate`

Validates a draft HTTP action (path/URL templates, method, headers, query/body mapping, `inputSchema`, `outputSchema`, `risk`, `retry`, `idempotencyHeader`, and optional `connectionId` origin check) without persisting or sending outbound traffic.

Request:

```json
{
  "name": "lookup_contact",
  "connectionId": "hconn_01j...",
  "method": "GET",
  "path": "/v1/contacts/{contactId}",
  "inputSchema": {
    "type": "object",
    "properties": { "contactId": { "type": "string" } },
    "required": ["contactId"]
  },
  "risk": "read"
}
```

Response (`200 OK`):

```json
{
  "valid": true,
  "issues": [],
  "resolvedUrlPreview": "https://api.acme-crm.example/v1/contacts/{contactId}",
  "normalizedAction": {
    "name": "lookup_contact",
    "method": "GET",
    "path": "/v1/contacts/{contactId}",
    "risk": "read"
  }
}
```

### `POST /v1/tools/http/test`

Executes a single bounded dry-run against the approved connection origin with supplied sample `args`, redacting secrets and honoring `HTTP_TOOL_LIMITS`. Never persists credentials or mutates tool definitions.

Request:

```json
{
  "connectionId": "hconn_01j...",
  "action": {
    "name": "lookup_contact",
    "method": "GET",
    "path": "/v1/contacts/{contactId}",
    "risk": "read"
  },
  "args": { "contactId": "ct_123" }
}
```

Response (`200 OK`):

```json
{
  "ok": true,
  "status": 200,
  "latencyMs": 185,
  "contentType": "application/json",
  "truncated": false,
  "body": { "id": "ct_123", "email": "ada@example.com" }
}
```

### `POST /v1/tools/http/import/openapi/preview`

Parses an OpenAPI document (JSON/YAML string or object) into candidate connection metadata and action drafts with per-operation warnings and compatibility diagnostics. Performs no writes.

Request:

```json
{
  "spec": "{ \"openapi\": \"3.1.0\", \"info\": { \"title\": \"Acme CRM\", \"version\": \"1.0\" }, \"servers\": [{ \"url\": \"https://api.acme-crm.example\" }], \"paths\": { ... } }"
}
```

Response (`200 OK`):

```json
{
  "previewId": "imp_01j...",
  "digest": "sha256:...",
  "connectionCandidate": {
    "name": "Acme CRM",
    "baseUrl": "https://api.acme-crm.example",
    "authCandidates": [{ "authType": "bearer", "schemeName": "bearerAuth" }]
  },
  "actions": [
    {
      "operationId": "getContact",
      "name": "get_contact",
      "method": "GET",
      "path": "/v1/contacts/{id}",
      "risk": "read",
      "inputSchema": { "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] },
      "warnings": []
    }
  ],
  "warnings": []
}
```

### `POST /v1/tools/http/import/curl/preview`

Parses a single `curl` command into one candidate connection and one action draft. Detected inline credentials are flagged as redacted placeholders rather than persisted or echoed back in plaintext.

Request:

```json
{
  "command": "curl -X POST https://api.acme-crm.example/v1/notes -H \"Authorization: Bearer $TOKEN\" -H \"Content-Type: application/json\" -d '{\"body\":\"hello\"}'"
}
```

Response (`200 OK`):

```json
{
  "previewId": "imp_02j...",
  "digest": "sha256:...",
  "connectionCandidate": {
    "baseUrl": "https://api.acme-crm.example",
    "authCandidates": [{ "authType": "bearer", "redacted": true }]
  },
  "action": {
    "name": "post_v1_notes",
    "method": "POST",
    "path": "/v1/notes",
    "risk": "write",
    "inputSchema": { "type": "object", "properties": { "body": { "type": "string" } } },
    "warnings": ["Write tools require retry.mode = deduplicated (with idempotencyHeader) or manual before commit."]
  }
}
```

### `POST /v1/tools/http/import/commit`

Atomically persists the selected imported actions bound to an existing `connectionId` or a newly supplied `connection` object. Rejects unknown/stale digests and write actions missing explicit retry policy; supports `Idempotency-Key`.

Request:

```json
{
  "connectionId": "hconn_01j...",
  "digest": "sha256:...",
  "selected": ["get_contact"]
}
```

Response (`201 Created`):

```json
{
  "httpConnectionId": "hconn_01j...",
  "tools": [
    {
      "id": "tool_02j...",
      "versionId": "tver_02j...",
      "name": "get_contact",
      "kind": "http",
      "version": 1
    }
  ]
}
```


## Exact published tool bindings

GET /v1/agents/:id returns bindings on each published versions[] entry.
Each binding contains toolId, toolVersionId and version from agent_version_tools
and its referenced tool_versions row, within the authorized agent tenant.
A null version or version ID means the reference cannot establish an exact
pinned version. Clients must show an unavailable baseline for that binding.
Do not infer the version from creation timestamps or the latest workspace tool.
This is additive and requires the server change delivered alongside Nexus #161.
