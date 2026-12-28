# MCP catalogue integration for Nexus

> Status: API shipped in PR #181 (`3a2b624`); Nexus UI work tracked in `Kasitek-Labs/kastek#161`.

Integration guide for wiring the combined MCP catalogue (curated connectors + Official MCP Registry) into `Kasitek-Labs/kastek`:

- `products/cloud/web/src/nexus-ui/features/ApplicationsScreen.tsx`
- `products/cloud/web/src/nexus-ui/features/ToolBindingPicker.tsx`

All endpoints live under `/v1/mcp/*` and follow the repository's existing JSON error envelope (`{ error: { code, message, requestId, details? } }`; see [API contract helpers](../api-contracts.md)).

## Unified Discover view

`ApplicationsScreen.tsx` should render a single Discover surface with two primary views over the same server-side search endpoint, plus a persistent manual entry path:

| UI surface | Query parameters | What it returns |
|---|---|---|
| **Recommended** | `source=curated&compatibility=connectable` | Verified, curated connectors (`MCP_CATALOGUE`, currently 24 entries) enriched with matched upstream metadata, tenant `connection`, `connectionCount`, and optional `oauthApp` status. |
| **Explore** | `source=registry&compatibility=connectable` (or `source=all` for combined search) | Community servers synced from the Official MCP Registry (`https://registry.modelcontextprotocol.io` by default), excluding `deleted`, `deprecated` (unless `includeDeprecated=true`), and `incompatible` entries. |
| **Manual custom URL** | None (submits directly to `POST /v1/mcp/connections` without `catalogueId`) | Connects any HTTPS MCP endpoint (or private URL when `MCP_ALLOW_PRIVATE_URLS=true`). Must remain visible regardless of sync state. |

### Search, deduplication, and pagination rules

- **Server-side search**: pass `q` (matches `name`, `registryName`, `aliases`, `publisherNamespace`, `category`, and `description`) and optional `category`, `verification` (`verified | community | all`), `source` (`curated | registry | all`), `compatibility` (`compatible | compatible_with_setup | incompatible | connectable | all`), and `includeDeprecated` (`true | false`).
- **Sorting**: server sorts verified entries before community entries, then by query relevance score, compatibility priority (`compatible` -> `compatible_with_setup` -> `incompatible`), `name`, and `id`.
- **Deduplication**: `CURATED_REGISTRY_MAPPINGS` matches registry records to curated entries by verified reverse-DNS `registryNames` or normalized `remoteUrls` (never by display name alone). Unmatched registry entries receive deterministic `reg_<16-hex>` IDs.
- **Pagination**: `limit` defaults to `24` (clamped to `1..100`). Pass the returned opaque `nextCursor` on the next request with identical filter parameters. Cursors expire after 15 minutes and are bound to a SHA-256 hash of the active filter set; expired or mismatched cursors return `400 MCP_INVALID_CURSOR`.
- **`toolCount`**: always `null` on catalogue listings. Real tool counts exist only on connected servers (`connection.tool_count`) after discovery.
- **`ToolBindingPicker.tsx`**: bind only accepted tools from existing connections (`GET /v1/mcp/connections/:id/tools`). Do not bind unaccepted catalogue listings directly to agents.

## Explicit UI states

Combine `GET /v1/mcp/catalogue/status` (or search response metadata `freshness`, `lastSyncedAt`, `stale`) with listing fields (`compatibility`, `requiresSetup`, `oauthApp`, `setupNote`, `setupSteps`):

| State | Detection signal | Required UI behavior |
|---|---|---|
| `empty` | `entries.length === 0` with HTTP `200` and `freshness` is `"fresh"` or `"never_synced"` | For filtered searches, show "No matching servers" with a clear-filters action and link to manual custom URL entry. For `freshness: "never_synced"` on Explore, show that the registry index has not completed its first sync yet; keep Recommended and manual entry active. |
| `stale` | `freshness === "stale"` or `stale === true` (last success older than 24 hours) | Keep cached listings browsable. Show a non-blocking banner with `lastSyncedAt` (and `lastError` from `/status` if present). Offer an admin-only "Refresh catalogue" button (`POST /v1/mcp/catalogue/sync`). On app open, call the background trigger (`POST /v1/mcp/catalogue/sync` with `{ "background": true }`) and re-read status/search when it finishes. |
| `offline` | Request to `/v1/mcp/catalogue/search` or `/status` fails due to network error / timeout / `5xx` | Keep already-loaded Recommended/curated items or cached state visible if available. Show an offline/unreachable banner with Retry and keep manual custom URL entry and existing connections accessible. |
| `disabled` | `status.enabled === false` or `freshness === "disabled"` (`MCP_REGISTRY_SYNC_ENABLED=false`), or `entries: []` from `GET /v1/mcp/catalogue` (`MCP_CATALOGUE_ENABLED=false`) | When `registrySync` is disabled, switch Explore to curated-only mode (hide or mark registry discovery as disabled; see rollback note below). If `MCP_CATALOGUE_ENABLED=false`, hide catalogue tabs and show manual custom URL entry only. Existing connections stay usable. |
| `setup_required` | Listing has `requiresSetup: true`, `compatibility: "compatible_with_setup"`, or `oauthApp?.configured === false` | Render a clear "Setup required" badge and surface `setupNote`, `authHints.requiredHeaders`, `setupSteps`, and `oauthApp.callbackUrl` (when present) before submitting `POST /v1/mcp/connections`. For `compatibility: "incompatible"`, disable Connect and show `compatibilityReason` plus `setupSteps`. |

## HTTP API reference and examples

All `/v1/mcp/*` requests require authentication. When using OAuth bridge tokens, `GET` requires `tools:read` and mutations require `tools:write`. Route-level checks require `tools:write` or `admin` (not project-restricted) for `/v1/mcp/connections` mutations, and `providers:manage` or `admin` (not project-restricted) for `POST /v1/mcp/catalogue/sync`.

### 1. `GET /v1/mcp/catalogue` (legacy curated list)

Kept for backward compatibility with older clients. Returns only curated entries from `MCP_CATALOGUE`, enriched with the tenant's first matching `connection` and optional `oauthApp` status. Never includes Official MCP Registry entries and does not paginate. Returns `{ "entries": [] }` when `MCP_CATALOGUE_ENABLED=false`.

Request:

```http
GET /v1/mcp/catalogue HTTP/1.1
Authorization: Bearer <token>
```

Response (`200 OK`):

```json
{
  "entries": [
    {
      "id": "linear",
      "name": "Linear",
      "description": "Search and manage issues, projects, and cycles.",
      "category": "Productivity",
      "serverUrl": "https://mcp.linear.app/mcp",
      "auth": "oauth",
      "registration": "auto",
      "docsUrl": "https://linear.app/docs/mcp",
      "risk": "medium",
      "requiresSetup": false,
      "icon": { "text": "L", "color": "#5e6ad2" },
      "connection": null
    },
    {
      "id": "github",
      "name": "GitHub",
      "description": "Triage issues, pull requests, CI, and repositories.",
      "category": "Developer",
      "serverUrl": "https://api.githubcopilot.com/mcp/",
      "auth": "oauth",
      "registration": "pre_registered",
      "docsUrl": "https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/customize-copilot/extend-copilot-with-tools-and-context/set-up-the-github-mcp-server",
      "risk": "high",
      "requiresSetup": true,
      "setupNote": "Requires GitHub Copilot access. Configure a GitHub OAuth app in Settings → OAuth apps or use a bearer connection with a personal access token.",
      "icon": { "text": "G", "color": "#24292f" },
      "connection": null,
      "oauthApp": {
        "family": "github",
        "name": "GitHub",
        "description": "GitHub OAuth app",
        "setupNote": "Configure a GitHub OAuth app in Settings → OAuth apps.",
        "docsUrl": "https://docs.github.com/...",
        "scopes": [],
        "providers": [{ "id": "github", "name": "GitHub" }],
        "configured": false,
        "source": "none",
        "workspaceConfigured": false,
        "deploymentConfigured": false,
        "callbackUrl": "https://agents.example.com/v1/mcp/oauth/callback"
      }
    }
  ]
}
```

### 2. `GET /v1/mcp/catalogue/search`

Primary endpoint for Recommended and Explore discovery.

Query parameters:

- `q` (string, optional)
- `category` (string, optional, case-insensitive exact match)
- `verification`: `"verified" | "community" | "all"` (default `"all"`)
- `source`: `"curated" | "registry" | "all"` (default `"all"`)
- `compatibility`: `"compatible" | "compatible_with_setup" | "incompatible" | "connectable" | "all"` (default `"connectable"`)
- `includeDeprecated`: `"true"` to include deprecated upstream entries (default `false`)
- `limit`: integer `1..100` (default `24`)
- `cursor`: opaque base64url cursor from `nextCursor`

Request:

```http
GET /v1/mcp/catalogue/search?q=postgres&source=all&compatibility=connectable&limit=2 HTTP/1.1
Authorization: Bearer <token>
```

Response (`200 OK`):

```json
{
  "entries": [
    {
      "id": "neon",
      "source": "curated",
      "verification": "verified",
      "name": "Neon",
      "registryName": "tech.neon/mcp",
      "publisherNamespace": "tech.neon",
      "description": "Manage Postgres projects, branches, and databases.",
      "category": "Developer",
      "serverUrl": "https://mcp.neon.tech/mcp",
      "transport": "streamable_http",
      "auth": "oauth",
      "registration": "auto",
      "risk": "high",
      "requiresSetup": false,
      "setupNote": null,
      "docsUrl": "https://neon.com/docs/ai/neon-mcp-server",
      "websiteUrl": "https://neon.com",
      "repositoryUrl": null,
      "icon": { "text": "N", "color": "#00e599" },
      "iconUrl": null,
      "compatibility": "compatible",
      "compatibilityReason": null,
      "upstreamStatus": "active",
      "latestUpstreamVersion": "1.2.0",
      "lastReviewedVersion": null,
      "metadataDigest": "b8c4e1...64-hex",
      "aliases": ["neon", "postgres", "postgresql", "database"],
      "toolCount": null,
      "lastSyncedAt": "2026-12-28T06:00:00.000Z",
      "connection": null,
      "connectionCount": 0
    },
    {
      "id": "reg_4f91a2c8d307b512",
      "source": "registry",
      "verification": "community",
      "name": "Postgres Explorer",
      "registryName": "io.example/postgres-mcp",
      "publisherNamespace": "io.example",
      "description": "Read-only SQL explorer over remote MCP.",
      "category": "Community",
      "serverUrl": "https://mcp.example.com/postgres",
      "transport": "streamable_http",
      "auth": "unknown",
      "registration": null,
      "risk": null,
      "requiresSetup": true,
      "setupNote": "Requires header(s): Authorization",
      "docsUrl": "https://example.com/postgres-mcp",
      "websiteUrl": "https://example.com/postgres-mcp",
      "repositoryUrl": "https://github.com/example/postgres-mcp",
      "icon": null,
      "iconUrl": null,
      "compatibility": "compatible_with_setup",
      "compatibilityReason": "Requires header(s): Authorization",
      "upstreamStatus": "active",
      "latestUpstreamVersion": "0.4.1",
      "lastReviewedVersion": null,
      "metadataDigest": "9e12f7...64-hex",
      "aliases": [],
      "toolCount": null,
      "lastSyncedAt": "2026-12-28T06:00:00.000Z",
      "connection": null,
      "connectionCount": 0
    }
  ],
  "nextCursor": "eyJvZmZzZXQiOjIsImZpbHRlckhhc2giOiJhMWIyYzNkNGU1ZjY3ODkwIiwiZXhwIjoxNzk4NDM4NTAwMDAwfQ",
  "total": 5,
  "freshness": "fresh",
  "lastSyncedAt": "2026-12-28T06:00:00.000Z",
  "stale": false
}
```

Error (`400 Bad Request` on expired or filter-mismatched cursor):

```json
{
  "error": {
    "code": "MCP_INVALID_CURSOR",
    "message": "Catalogue pagination cursor is expired or does not match the current filters",
    "requestId": "req-123"
  }
}
```

### 3. `GET /v1/mcp/catalogue/:id`

Returns full listing details (`remotes`, `packages`, `setupRequirements`, `provenance`, `authHints`, `setupSteps`), tenant `connection` / `connectionCount`, and optional `oauthApp`. Always capture `metadataDigest` from this response (or the search result) and send it as `expectedListingDigest` when connecting to a registry listing.

Request:

```http
GET /v1/mcp/catalogue/reg_4f91a2c8d307b512 HTTP/1.1
Authorization: Bearer <token>
```

Response (`200 OK`):

```json
{
  "listing": {
    "id": "reg_4f91a2c8d307b512",
    "source": "registry",
    "verification": "community",
    "name": "Postgres Explorer",
    "registryName": "io.example/postgres-mcp",
    "publisherNamespace": "io.example",
    "description": "Read-only SQL explorer over remote MCP.",
    "category": "Community",
    "serverUrl": "https://mcp.example.com/postgres",
    "transport": "streamable_http",
    "auth": "unknown",
    "registration": null,
    "risk": null,
    "requiresSetup": true,
    "setupNote": "Requires header(s): Authorization",
    "docsUrl": "https://example.com/postgres-mcp",
    "websiteUrl": "https://example.com/postgres-mcp",
    "repositoryUrl": "https://github.com/example/postgres-mcp",
    "icon": null,
    "iconUrl": null,
    "compatibility": "compatible_with_setup",
    "compatibilityReason": "Requires header(s): Authorization",
    "upstreamStatus": "active",
    "latestUpstreamVersion": "0.4.1",
    "lastReviewedVersion": null,
    "metadataDigest": "9e12f7...64-hex",
    "aliases": [],
    "toolCount": null,
    "lastSyncedAt": "2026-12-28T06:00:00.000Z",
    "remotes": [
      {
        "type": "streamable-http",
        "url": "https://mcp.example.com/postgres",
        "headers": [
          { "name": "Authorization", "required": true, "isSecret": true, "description": "Bearer API token" }
        ]
      }
    ],
    "packages": [],
    "setupRequirements": {
      "requiresHeaders": true,
      "requiredHeaderNames": ["Authorization"],
      "hasUrlVariables": false,
      "oauthLikely": false,
      "notes": ["Bearer API token"]
    },
    "provenance": {
      "source": "registry",
      "curatedId": null,
      "registryName": "io.example/postgres-mcp",
      "version": "0.4.1",
      "upstreamUpdatedAt": "2026-12-20T12:00:00.000Z",
      "publishedAt": "2026-12-15T09:00:00.000Z"
    },
    "authHints": {
      "type": "unknown",
      "requiredHeaders": ["Authorization"],
      "notes": ["Bearer API token"]
    },
    "setupSteps": [
      "Provide the required request headers: Authorization.",
      "Create the custom MCP connection and complete authentication if requested by the server.",
      "Discover and accept the server's tool catalogue before running an agent."
    ],
    "connection": null,
    "connectionCount": 0
  }
}
```

Error (`404 Not Found`):

```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "Catalogue listing not found",
    "requestId": "req-124"
  }
}
```

### 4. `GET /v1/mcp/catalogue/status`

Reports index health and freshness for the UI state machine.

Request:

```http
GET /v1/mcp/catalogue/status HTTP/1.1
Authorization: Bearer <token>
```

Response (`200 OK`):

```json
{
  "status": {
    "indexId": "official",
    "enabled": true,
    "syncing": false,
    "freshness": "fresh",
    "activeGeneration": "gen_01j...",
    "checkpoint": "2026-12-28T06:00:00.000Z",
    "lastStartedAt": "2026-12-28T05:59:48.000Z",
    "lastSucceededAt": "2026-12-28T06:00:00.000Z",
    "lastDurationMs": 12450,
    "lastError": null,
    "lastErrorAt": null,
    "counts": {
      "total": 412,
      "compatible": 185,
      "curatedMatched": 14
    }
  }
}
```

`freshness` values: `"disabled"`, `"never_synced"`, `"fresh"`, `"stale"`. `syncing: true` while a background/manual sync holds the registry lease or an in-process trigger is starting; poll `/status` until `syncing: false` (finite brief polling only, no periodic refresh timer).

### 5. `POST /v1/mcp/catalogue/sync`

Catalogue refresh is on demand only: there is no startup, hourly, or other scheduled timer sync. Two modes share this route:

#### Manual refresh (admin)

Triggers an immediate synchronous registry sync (`force: true`). Requires `admin` role or `providers:manage` grant (not project-restricted). Audited as `mcp.catalogue.sync`.

Request:

```http
POST /v1/mcp/catalogue/sync HTTP/1.1
Authorization: Bearer <admin-token>
Content-Type: application/json

{
  "mode": "auto"
}
```

`mode` accepts `"auto"` (default; incremental when a checkpoint exists, otherwise bootstrap), `"incremental"`, or `"rebuild"`.

The first download stages each page into an inactive database generation and publishes it only after the complete crawl succeeds. It requests latest versions and uses page-bounded memory, with a 5,000-page safety ceiling at 100 entries per page. Failed staging is discarded and any accepted generation remains available. Large registries can take several minutes on first use; later refreshes use the saved update checkpoint.

Response (`200 OK`):

```json
{
  "result": {
    "ok": true,
    "mode": "incremental",
    "pagesFetched": 2,
    "recordsProcessed": 134,
    "checkpoint": "2026-12-28T06:05:10.000Z",
    "durationMs": 3210
  },
  "status": {
    "indexId": "official",
    "enabled": true,
    "syncing": false,
    "freshness": "fresh",
    "activeGeneration": "gen_01j...",
    "checkpoint": "2026-12-28T06:05:10.000Z",
    "lastStartedAt": "2026-12-28T06:05:07.000Z",
    "lastSucceededAt": "2026-12-28T06:05:10.000Z",
    "lastDurationMs": 3210,
    "lastError": null,
    "lastErrorAt": null,
    "counts": {
      "total": 415,
      "compatible": 188,
      "curatedMatched": 14
    }
  }
}
```

If another worker holds the sync lease, `result` returns `{ "ok": true, "mode": "skipped", "skippedReason": "lease_held", "pagesFetched": 0, "recordsProcessed": 0, "checkpoint": null, "durationMs": 4 }`.

#### App-open background trigger (any authenticated caller)

Call on app open with `{ "background": true }`. The server returns immediately without waiting for upstream pages; cached catalogue reads stay non-blocking. This path always runs `mode: "auto"` and never forces a run when `MCP_REGISTRY_SYNC_ENABLED=false`. Concurrent triggers are coalesced with the in-process in-flight guard and the existing DB sync lease.

Request:

```http
POST /v1/mcp/catalogue/sync HTTP/1.1
Authorization: Bearer <token>
Content-Type: application/json

{
  "background": true
}
```

Response (`202 Accepted`, sync started):

```json
{
  "accepted": true,
  "reason": "started",
  "status": {
    "indexId": "official",
    "enabled": true,
    "syncing": true,
    "freshness": "never_synced",
    "activeGeneration": null,
    "checkpoint": null,
    "lastStartedAt": null,
    "lastSucceededAt": null,
    "lastDurationMs": null,
    "lastError": null,
    "lastErrorAt": null,
    "counts": { "total": 0, "compatible": 0, "curatedMatched": 0 }
  }
}
```

Response (`200 OK`, not started because coalesced or disabled):

```json
{
  "accepted": false,
  "reason": "in_progress",
  "status": { "enabled": true, "syncing": true, "freshness": "never_synced", "indexId": "official" }
}
```

`reason` is `"started"`, `"in_progress"` (already running in this process or another holds the DB lease), or `"disabled"` (auto trigger honored `MCP_REGISTRY_SYNC_ENABLED=false`). Disabled responses also include `status.syncing: false`. Poll `GET /v1/mcp/catalogue/status` until `status.syncing === false` or re-read search after it completes.

Error (`403 Forbidden`) (manual refresh without admin/providers:manage):

```json
{
  "error": {
    "code": "FORBIDDEN",
    "message": "Admin access is required to refresh the MCP catalogue",
    "requestId": "req-125"
  }
}
```

### 6. `POST /v1/mcp/connections`

Creates a connection from a curated entry, a registry listing, or a custom manual URL. Requires `admin` role or `tools:write` grant (not project-restricted).

Request (registry listing with TOCTOU `expectedListingDigest` guard):

```http
POST /v1/mcp/connections HTTP/1.1
Authorization: Bearer <token>
Content-Type: application/json

{
  "name": "Postgres Explorer",
  "catalogueId": "reg_4f91a2c8d307b512",
  "expectedListingDigest": "9e12f7...64-hex",
  "serverUrl": "https://mcp.example.com/postgres",
  "transport": "streamable_http",
  "authType": "bearer",
  "token": "tok_example_secret"
}
```

- For curated connectors, pass `catalogueId` (e.g. `"linear"`). `serverUrl` and `authType` default from the curated entry; `scope` overrides are rejected (`400 MCP_INVALID_CONNECTION`).
- For custom manual URLs, omit `catalogueId` and supply `name`, `serverUrl`, and `authType` (`"none" | "bearer" | "oauth"`). Optional `scope` hints are allowed only on custom DCR/CIMD connections.
- Do **not** send legacy `clientId` / `clientSecret` fields (`400 MCP_LEGACY_OAUTH_CLIENT_FIELDS`); OAuth apps are managed via `/v1/mcp/oauth-apps/:provider`.
- When `expectedListingDigest` is supplied (or connecting a registry listing whose `serverUrl` changed), the server enforces TOCTOU checks against the current listing.

Response (`201 Created`):

```json
{
  "connection": {
    "id": "conn_01j...",
    "catalogue_id": "reg_4f91a2c8d307b512",
    "name": "Postgres Explorer",
    "description": null,
    "icon_data": null,
    "server_url": "https://mcp.example.com/postgres",
    "transport": "streamable_http",
    "auth_type": "bearer",
    "auth_config": {
      "headerNames": ["Authorization"]
    },
    "status": "connected",
    "last_error": null,
    "account_label": null,
    "account_email": null,
    "created_by": "principal_01j...",
    "created_at": "2026-12-28T06:10:00.000Z",
    "updated_at": "2026-12-28T06:10:00.000Z",
    "tool_count": 3,
    "tools": []
  }
}
```

For `authType: "oauth"`, initial discovery is deferred until authorization completes, so `status` starts as `"pending"` and `tool_count` is `0`. For `authType: "none"` or `"bearer"`, initial discovery runs inline during creation (setting `status` to `"connected"`, or `"error"` with `last_error` if discovery fails); pass `includeTools` on create to restrict which tools are accepted from that initial snapshot.

Relevant error codes from `POST /v1/mcp/connections`:

| Status | Code | Condition |
|---|---|---|
| `400` | `MCP_CATALOGUE_INCOMPATIBLE` | Registry listing has no connectable remote HTTP/SSE endpoint |
| `400` | `MCP_LEGACY_OAUTH_CLIENT_FIELDS` | Legacy `clientId` or `clientSecret` passed in request body |
| `400` | `MCP_INVALID_CONNECTION` | Missing `name` / `serverUrl`, or `scope` override on a curated entry |
| `400` | `MCP_INVALID_HEADER` | `Authorization` header supplied on an `oauth` connection |
| `404` | `MCP_CATALOGUE_NOT_FOUND` | Unknown `catalogueId` |
| `404` | `MCP_DISABLED` | `MCP_CONNECTIONS_ENABLED=false` |
| `409` | `MCP_CATALOGUE_LISTING_CHANGED` | `expectedListingDigest` mismatch or `serverUrl` not in current listing remotes |
| `409` | `MCP_CATALOGUE_LISTING_DELETED` | Upstream registry listing marked `deleted` |
| `409` | `MCP_NAME_TAKEN` | Duplicate connection name (case-insensitive) in tenant |
| `409` | `MCP_OAUTH_PENDING` | Another OAuth connection for the same `catalogueId` / `serverUrl` is pending |
| `409` | `MCP_CONNECTION_LIMIT` | Tenant reached `MCP_MAX_CONNECTIONS_PER_TENANT` (default `50`) |

### Selective tool acceptance reminder

Treat tool discovery and acceptance as an explicit review gate (especially for community registry servers and subsequent re-discoveries):

1. Non-OAuth connections (`none` / `bearer`) run initial discovery automatically during `POST /v1/mcp/connections`. Only a connection's **first** snapshot is auto-accepted when no accepted snapshot or tools exist yet (preserving legacy create flows); pass `includeTools` on `POST /v1/mcp/connections` to selectively limit that first accepted set. OAuth connections stay `"pending"` until `POST /v1/mcp/connections/:id/oauth/start` and the callback complete, then run `POST /v1/mcp/connections/:id/discover`.
2. **Subsequent** calls to `POST /v1/mcp/connections/:id/discover` always stage a `pending` snapshot without modifying active tools so server updates cannot silently widen grants.
3. Inspect staged additions/changes/removals and `affectedDeployments` via `GET /v1/mcp/connections/:id/discovery`.
4. Explicitly accept reviewed tools via `POST /v1/mcp/connections/:id/discovery/accept` (pass `{ "snapshotId": "...", "names": ["tool_a", "tool_b"] }` for selective acceptance, or omit `names` to accept the full snapshot), or reject via `POST /v1/mcp/connections/:id/discovery/reject`.
5. Only accepted tools are returned from `GET /v1/mcp/connections/:id/tools` and allowed in `ToolBindingPicker.tsx` / agent runs (connections with no accepted tool catalogue fail runs with `409 MCP_DISCOVERY_REQUIRED`).

## Configuration and curated-only rollback

Environment variables (`packages/core/src/config.ts`):

| Variable | Default | Purpose |
|---|---|---|
| `MCP_CONNECTIONS_ENABLED` | `"true"` | Master switch for `/v1/mcp/connections` creation |
| `MCP_CATALOGUE_ENABLED` | `"true"` | Enables `/v1/mcp/catalogue*` reads |
| `MCP_REGISTRY_SYNC_ENABLED` | `"true"` | Enables on-demand Official MCP Registry sync (app-open background trigger and admin manual refresh); set `false` to opt out of automatic triggers |
| `MCP_REGISTRY_BASE_URL` | `"https://registry.modelcontextprotocol.io"` | Upstream Official MCP Registry base URL |
| `MCP_ALLOW_PRIVATE_URLS` | `"false"` | Permits private/loopback URLs for self-hosted testing only |

### Rolling back to curated-only mode

1. Set `MCP_REGISTRY_SYNC_ENABLED=false` and restart the API process.
   - There is no startup or periodic registry sync worker to disable; the API process starts without any scheduled catalogue refresh.
   - App-open background triggers return `{ accepted: false, reason: "disabled" }` with no upstream calls.
   - Non-forced sync calls return `{ ok: true, mode: "skipped", skippedReason: "disabled" }`.
   - `GET /v1/mcp/catalogue/status` immediately reports `enabled: false` and `freshness: "disabled"`.
2. Do **not** delete rows from `mcp_connections`. Existing connections (including those created from `reg_*` listings) remain intact and continue executing against their stored `server_url` and credentials.
3. Do **not** trigger manual admin `POST /v1/mcp/catalogue/sync` while rolled back, because the manual path invokes `syncCatalogue({ mode, force: true })` and overrides `enabled: false` for a single admin-initiated run.
4. Note on cached rows: `buildCombinedListings` still reads any previously synced rows in `mcp_registry_servers` if an active generation exists in `mcp_registry_sync_state`. When Nexus sees `freshness: "disabled"`, it should default Discover to Recommended (`source=curated`) or use `GET /v1/mcp/catalogue` (which always returns curated entries only) so users do not browse unmaintained registry entries during rollback.
