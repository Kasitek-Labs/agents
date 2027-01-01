// Generated from docs/openapi.json by scripts/generate-sdk.mjs. Do not edit.

export const openapiOperations = [
  {
    "method": "GET",
    "path": "/health",
    "description": null
  },
  {
    "method": "GET",
    "path": "/ready",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/telemetry",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/agents",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/agents/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/agents/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/versions",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/deploy",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/tools",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/tools",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/runs/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/runs/{id}/trajectory",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/runs/{id}/events",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/runs/{id}/events/stream",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/runs/{id}/cancel",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/runs/{id}/approve",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/sessions/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/sessions/{id}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/sessions/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/messages",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/steer",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/ask",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/wait",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/resume",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/close",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/cancel",
    "description": null
  },
  {
    "method": "GET",
    "path": "/ui/session",
    "description": null
  },
  {
    "method": "POST",
    "path": "/ui/session",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/ui/session",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/quotas",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/quotas",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/outbox",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/outbox/{id}/replay",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/outbox/reclaim",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/tenant",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/tenant",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/tenant/export",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/tenant/legal-hold",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/users",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/users/invitations",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/users/invitations",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/providers",
    "description": "Legacy default-only compatibility view. New clients use /v1/provider-connections with /v1/capabilities negotiation."
  },
  {
    "method": "PUT",
    "path": "/v1/providers",
    "description": "Legacy default-only write. Updates only the legacy-managed connection and rejects ambiguous writes with 409 AMBIGUOUS_LEGACY_WRITE."
  },
  {
    "method": "POST",
    "path": "/v1/providers/test",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/system",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge/health",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/knowledge-bases/{id}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/knowledge-bases/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/health",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/upload-sessions",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/upload-sessions/{sessionId}",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/knowledge-bases/{id}/upload-sessions/{sessionId}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/knowledge-bases/{id}/upload-sessions/{sessionId}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/upload-sessions/{sessionId}/complete",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/upload-sessions/{sessionId}/cancel",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/documents",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}/chunks",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}/download",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}/reindex",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/jobs",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/jobs/{jobId}/cancel",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/reembed",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/index-versions/{version}/activate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/search",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/retrieve",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/stats",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/events",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/events/stream",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/evaluate",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/evaluations",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/evaluations/{evaluationId}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/feedback",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/feedback",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/agents/{id}/knowledge-bases",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/knowledge-bases",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/agents/{id}/knowledge-bases/{kbId}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/runs/{id}/activity",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/activity",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/activity/stream",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge/webhooks",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge/webhooks",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/knowledge/webhooks/{webhookId}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge/webhooks/{webhookId}/deliveries",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge/retention",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}/acl",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/retrieval-logs",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/compact",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge/dashboard",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/knowledge-bases/{id}/feedback/{feedbackId}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/ensure-default",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/catalogue",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/catalogue/search",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/catalogue/status",
    "description": "Returns { status: McpRegistrySyncStatus }. status.syncing is true while a background or manual sync holds the registry lease or an in-process trigger is starting; poll briefly until false. There is no periodic refresh scheduler."
  },
  {
    "method": "POST",
    "path": "/v1/mcp/catalogue/sync",
    "description": "On-demand catalogue refresh only; there are no scheduled startup or timer syncs. With { \"background\": true } the call returns immediately with 202 { accepted:true, reason:\"started\", status } or 200 { accepted:false, reason:\"in_progress\"|\"disabled\", status }; background triggers always use mode auto, honor MCP_REGISTRY_SYNC_ENABLED=false, and are coalesced by the in-process guard and DB lease; every returned status includes status.syncing (true when accepted or already in progress, false when disabled/idle). Without background, admin/providers:manage triggers an awaited sync (force:true) and receives { result, status }."
  },
  {
    "method": "GET",
    "path": "/v1/mcp/catalogue/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/oauth-apps",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/mcp/oauth-apps/{provider}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/mcp/oauth-apps/{provider}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/connections",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/mcp/connections",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/connections/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/mcp/connections/{id}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/mcp/connections/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/mcp/connections/{id}/discover",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/connections/{id}/tools",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/mcp/connections/{id}/oauth/start",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/mcp/connections/{id}/oauth/disconnect",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/oauth/callback",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/health",
    "description": null
  },
  {
    "method": "GET",
    "path": "/oauth/client-metadata.json",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/models",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/approvals",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/approvals/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/approvals/decide",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/approval-policies",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/approval-policies",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/approval-dispatch",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/approval-dispatch/{id}/replay",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/approvals/{id}/decision",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/approvals/preview",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/approvals/revoke-all",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/approvals/audit",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/sessions",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/sessions/{id}/transcript",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/sessions/{id}/tree",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/fork",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/sessions/{id}/activity",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/sessions",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/web-search",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/web-search",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/web-search/test",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/web-search/usage",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/web-search/credentials/{provider}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/auth/me",
    "description": "Returns the tenant, principal, role and effective grants for the presented API key or OAuth token."
  },
  {
    "method": "GET",
    "path": "/v1/tools/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/tools/{id}/versions",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/api-keys",
    "description": "Lists key metadata for the tenant. The raw key value is never returned; only the hash, label and timestamps."
  },
  {
    "method": "POST",
    "path": "/v1/api-keys",
    "description": "Creates an API key. The raw key is returned once in this response and never again."
  },
  {
    "method": "POST",
    "path": "/v1/api-keys/{hash}/rotate",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/api-keys/{hash}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/secret-refs",
    "description": "Returns non-secret reference metadata. Referenced secret values are never returned."
  },
  {
    "method": "POST",
    "path": "/v1/secret-refs",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/audit",
    "description": "Returns the most recent 200 audit entries for the tenant. Metadata is redacted by the server."
  },
  {
    "method": "GET",
    "path": "/v1/sessions/{id}/events/stream",
    "description": "Resumes from Last-Event-ID or ?after=. An out-of-range cursor reconciles a committed transcript snapshot before streaming live events. Authorization and ownership are revalidated while the stream is open."
  },
  {
    "method": "GET",
    "path": "/v1/capabilities",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/projects",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/projects",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/projects/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/projects/{id}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/projects/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/environments",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/environments",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/environments/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/environments/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/operator-grants",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/operator-grants",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/operator-grants/{id}/revoke",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/template-references",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/template-references",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/template-references/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/template-references/{id}/revoke",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/readiness",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/access/preview",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/applications/validate",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/applications",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/applications",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/applications/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/applications/{id}/disable",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/connections/{id}/discovery",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/mcp/connections/{id}/discovery/accept",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/mcp/connections/{id}/discovery/reject",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/connections",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/connections/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/connections/{id}/dependencies",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/connections/{id}/test",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/http-connections",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/http-connections",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/http-connections/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/http-connections/{id}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/http-connections/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/http-connections/{id}/dependencies",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/http-connections/{id}/test",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/http-connections/{id}/rotate",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/connections/{id}/rotations",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/connections/{id}/rotate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/connections/{id}/revoke",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/agent-drafts",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agent-drafts",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/agent-drafts/{id}",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/agent-drafts/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agent-drafts/{id}/archive",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agent-definitions/parse",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agent-definitions/serialize",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agent-definitions/preflight",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agent-drafts/{id}/test-runs",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agent-drafts/{id}/publish",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/activate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/rollback",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/agents/{id}/activation",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/deployments/{id}/pause",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/deployments/{id}/resume",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/release-evidence",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/release-evidence",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/release-evidence/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/release-policies",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/release-policies",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/usage-costs",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge/citations/access",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}/retention",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/embedded-sessions",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/embedded-sessions",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/embedded-sessions/{id}/renew",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/embedded-sessions/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/frontend-tools/registrations",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/frontend-tools/registrations",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/frontend-tools/invocations",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/frontend-tools/invocations/{id}/ack",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/frontend-tools/invocations/{id}/result",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/frontend-tools/state",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/frontend-tools/state",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/interactions",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/interactions/pending",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/interactions/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/interactions/{id}/respond",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/interactions/{id}/cancel",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/interactions/expire",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/principals",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/api-keys/{hash}/preview",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/suites",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/suites",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/suites/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/suites/{id}/revisions/{revision}",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/evaluations/suites/{id}/draft",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/suites/{id}/validate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/suites/{id}/publish",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/suites/{id}/archive",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/datasets",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/datasets",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/datasets/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/datasets/{id}/revisions/{revision}",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/evaluations/datasets/{id}/draft",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/datasets/{id}/validate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/datasets/{id}/publish",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/datasets/{id}/archive",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/graders",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/graders",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/graders/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/graders/{id}/revisions/{revision}",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/evaluations/graders/{id}/draft",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/graders/{id}/validate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/graders/{id}/publish",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/graders/{id}/archive",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/suites/{id}/export",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/imports/preview",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/imports",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/preview",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/runs",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/runs",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/runs/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/runs/{id}/trials",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/runs/{id}/evidence",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/runs/{id}/cancel",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/runs/{id}/repeat",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/runs/{id}/events/stream",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/runs/{id}/trials/{trialId}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/experiments",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/experiments",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/experiments/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/experiments/{id}/comparison",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/comparisons",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/baselines",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/baselines",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflows",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/workflows",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflows/validate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflows/simulate",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/workflows/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/workflows/{id}/revisions/{revision}",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/workflows/{id}/draft",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflows/{id}/validate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflows/{id}/publish",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflows/{id}/simulate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-runs",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/workflow-runs",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/workflow-runs/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-runs/{id}/signal",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-runs/{id}/cancel",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/workflow-approvals",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/workflow-approvals/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-approvals/{id}/decision",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-approvals/{id}/revoke",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-runs/{id}/changes",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-runs/{id}/consent",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/client-portal/approvals/{token}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/client-portal/approvals/{token}/decision",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/tool-effects",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/tool-effects/{scope}/{key}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/tool-effects/{scope}/{key}/resolve",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-triggers",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/workflow-triggers",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/workflow-triggers/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-triggers/{id}/versions",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-triggers/{id}/activate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-triggers/{id}/stop",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-triggers/tick",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workflow-trigger-events/{eventName}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/run-timelines/lookup",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/run-timelines/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/run-timelines/{id}/export",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/run-timelines/{id}/stream",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/webhook-endpoints",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/webhook-endpoints",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/webhook-endpoints/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/webhook-endpoints/{id}/test",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/webhook-endpoints/{id}/rotate-key",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/webhook-endpoints/{id}/deactivate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/webhook-endpoints/{id}/activate",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/webhook-deliveries",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/webhook-deliveries/dispatch",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/webhook-deliveries/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/webhook-deliveries/{id}/replay",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/captures",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/captures",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/captures/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/captures/{id}/review",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/captures/{id}/reject",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/captures/{id}/expire",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/captures/{id}/withdraw",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/gate-policies",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/gate-policies",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/gate-policies/{id}",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/evaluations/gate-policies/{id}/draft",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/gate-policies/{id}/publish",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/gate-policies/{id}/archive",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/gate-policies/{id}/bind",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/gate-eligibility",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/target-mappings",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/target-mappings",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/target-mappings/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/target-mappings/{id}/revisions",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/target-mappings/{id}/revisions/{revision}/approve",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/target-mappings/{id}/revisions/{revision}/revoke",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/judge-connections",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/judge-connections",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/judge-connections/{id}",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/evaluations/judge-connections/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/judge-connections/{id}/calibrations",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/judge-connections/{id}/calibrations",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/judge-calibrations/{id}/review",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/worker/health",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/worker/limits",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/evaluations/worker/limits",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/worker/reconcile",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/evaluations/worker/drain",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/evaluations/gate-decisions",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/operations/health",
    "description": "Returns queue, human wait, lease, effect, provider latency, budget, evaluation, webhook and worker capacity health for the caller scope. Never includes prompts, payloads or secrets."
  },
  {
    "method": "GET",
    "path": "/v1/operations/metrics",
    "description": "Structured bounded metrics snapshot for the caller tenant/project/environment scope."
  },
  {
    "method": "GET",
    "path": "/v1/operations/incidents",
    "description": "Structured incidents with safe resource ids, correlation ids and links to filtered operations views or run timelines."
  },
  {
    "method": "GET",
    "path": "/v1/operations/incidents/lookup",
    "description": "Matches a run, workflow run, wait, approval, outbox job, evaluation run or tool effect inside the caller scope."
  },
  {
    "method": "GET",
    "path": "/v1/private-connectors",
    "description": "Lists outbound private connector registrations in the caller scope. Token hashes are never returned."
  },
  {
    "method": "POST",
    "path": "/v1/private-connectors",
    "description": "Creates an outbound private connector and reveals its one-time enrollment token."
  },
  {
    "method": "GET",
    "path": "/v1/private-connectors/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/private-connectors/{id}",
    "description": "Optimistic revision update for name, host label, allowed services and capability grants."
  },
  {
    "method": "POST",
    "path": "/v1/private-connectors/{id}/rotate-enrollment",
    "description": "Reveals a new one-time enrollment token and revokes existing connector sessions."
  },
  {
    "method": "POST",
    "path": "/v1/private-connectors/{id}/disconnect",
    "description": "Connector disconnect/enable/revoke lifecycle transition; revoked is terminal and fails closed."
  },
  {
    "method": "POST",
    "path": "/v1/private-connectors/{id}/enable",
    "description": "Connector disconnect/enable/revoke lifecycle transition; revoked is terminal and fails closed."
  },
  {
    "method": "POST",
    "path": "/v1/private-connectors/{id}/revoke",
    "description": "Connector disconnect/enable/revoke lifecycle transition; revoked is terminal and fails closed."
  },
  {
    "method": "POST",
    "path": "/v1/private-connectors/{id}/invoke",
    "description": "Bridges one allowlisted capability through the outbound connector host using persisted invocations. No direct network fallback occurs."
  },
  {
    "method": "POST",
    "path": "/v1/connector/exchange",
    "description": "Host-only unauthenticated enrollment step: exchanges a one-time enrollment token for a short-lived pcs_ session token."
  },
  {
    "method": "GET",
    "path": "/v1/connector/session",
    "description": "Validates a pcs_ connector session token and returns its connector capabilities."
  },
  {
    "method": "POST",
    "path": "/v1/connector/session/renew",
    "description": "Rotates the pcs_ session token and extends its TTL."
  },
  {
    "method": "POST",
    "path": "/v1/connector/heartbeat",
    "description": "Records connector/session liveness and returns granted capabilities."
  },
  {
    "method": "POST",
    "path": "/v1/connector/invocations/claim",
    "description": "Claims pending allowlisted invocations for this connector host with lease fencing."
  },
  {
    "method": "POST",
    "path": "/v1/connector/invocations/{id}/heartbeat",
    "description": "Extends a claimed invocation lease held by this connector session."
  },
  {
    "method": "POST",
    "path": "/v1/connector/invocations/{id}/complete",
    "description": "Stores a result or error for a claimed invocation. Identical replays are idempotent; conflicts and late completions fail closed."
  },
  {
    "method": "GET",
    "path": "/v1/enterprise/identity-providers",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/enterprise/identity-providers",
    "description": "Creates an explicit federated OIDC identity provider. Client secrets are encrypted and never returned."
  },
  {
    "method": "GET",
    "path": "/v1/enterprise/identity-providers/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/enterprise/identity-providers/{id}",
    "description": "Optimistic revision update for provider fields; snapshots a new revision."
  },
  {
    "method": "POST",
    "path": "/v1/enterprise/identity-providers/{id}/status",
    "description": "Disabling revokes existing federated sessions and API keys; no local fallback is created."
  },
  {
    "method": "GET",
    "path": "/v1/enterprise/identity-providers/{id}/revisions",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/enterprise/identity-providers/{id}/rollback",
    "description": "Restores sanitized provider fields and mappings from a prior revision while preserving the current encrypted client secret."
  },
  {
    "method": "GET",
    "path": "/v1/enterprise/identity-providers/{id}/group-mappings",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/enterprise/identity-providers/{id}/group-mappings",
    "description": "Explicit exact group allow-list mapping to a role and grant set; recomputes current federated principals immediately."
  },
  {
    "method": "PATCH",
    "path": "/v1/enterprise/group-mappings/{id}",
    "description": "Updates group mapping and recomputes federated principal authority."
  },
  {
    "method": "DELETE",
    "path": "/v1/enterprise/group-mappings/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/enterprise/identity-providers/{id}/exchange",
    "description": "Unauthenticated login step: exchanges an authorization code with the configured IdP, maps exact groups, and issues a federated session token. Outages and unmapped identities fail closed."
  },
  {
    "method": "POST",
    "path": "/v1/enterprise/identity-providers/{id}/reconcile",
    "description": "Updates a federated principal's groups and immediately recomputes role/grants or revokes sessions when unmapped."
  },
  {
    "method": "GET",
    "path": "/v1/secret-resolvers",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/secret-resolvers",
    "description": "Creates an optional customer-managed vault or HTTP secret resolver with immutable revision snapshots."
  },
  {
    "method": "GET",
    "path": "/v1/secret-resolvers/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/secret-resolvers/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/secret-resolvers/{id}/rotate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/secret-resolvers/{id}/test",
    "description": "Resolves a reference without returning its value and records availability/needs_test status."
  },
  {
    "method": "POST",
    "path": "/v1/secret-resolvers/{id}/status",
    "description": "Revocation is terminal; disabled/revoked resolvers fail closed for secret resolution."
  },
  {
    "method": "GET",
    "path": "/v1/secret-resolvers/{id}/revisions",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/secret-resolvers/{id}/rollback",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/integration-packages/validate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/integration-packages/export",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/integration-packages/preview",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/integration-packages/install",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/integration-packages/installs",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/memory/stores",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/memory/stores",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/memory/stores/{id}/test",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/memory/categories",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/memory/categories",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/memory/categories/{id}/versions",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/memory/bindings/preview",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/memory/bindings",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/memory/bindings",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/memory/bindings/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/workspace/agents",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workspace/agents",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/workspace/agents/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/workspace/agents/{id}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/workspace/agents/{id}",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/workspace/agents/{id}/draft",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workspace/agents/{id}/draft/discard",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workspace/agents/{id}/deploy",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workspace/agents/{id}/rollback",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workspace/agents/{id}/pause",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/workspace/agents/{id}/resume",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/memory/records",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/memory/records",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/memory/records/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/memory/records/{id}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/memory/records/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/memory/recall",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/memory/deletions/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/memory/activity",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/provider-connections",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/provider-connections",
    "description": "Admin only. Accepts Idempotency-Key. Secrets are encrypted server-side and never returned."
  },
  {
    "method": "GET",
    "path": "/v1/provider-connections/default",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/provider-connections/default",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/provider-connections/test",
    "description": "Performs model discovery with the same outbound policy as inference. Never runs a billable inference prompt."
  },
  {
    "method": "GET",
    "path": "/v1/provider-connections/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/provider-connections/{id}",
    "description": "Admin only. version (or If-Match) is required for stale-edit protection. A fresh credential is required when the destination changes; in-use connections cannot change destination in place."
  },
  {
    "method": "DELETE",
    "path": "/v1/provider-connections/{id}",
    "description": "Rejected while referenced by a default binding, agent draft, agent version or queued/running run."
  },
  {
    "method": "POST",
    "path": "/v1/provider-connections/{id}/rotate-key",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/provider-connections/{id}/disable",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/provider-connections/{id}/enable",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/provider-connections/{id}/dependencies",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/provider-connections/{id}/test",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/provider-connections/{id}/models",
    "description": "Cached by tenant, connection, configuration and credential version. Supports refresh=true and bounded limit/cursor pagination. Manual model IDs remain valid when discovery is unsupported."
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/retry",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/continue",
    "description": "Only valid when the latest visible assistant message was persisted with finishReason=max_tokens and truncated=true. The continuation prompt is kept in model context but is not shown in the visible transcript."
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/stop",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/archive",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/restore",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/eval/v1/capabilities",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/eval/v1/scopes/{scopeId}/state",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/eval/v1/scopes/{scopeId}/seed",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/eval/v1/scopes/{scopeId}/reset",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/pairing/requests",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/pairing",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/pairing/{pairingId}/revoke",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/pairing/key/rotate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/pairing/inspect",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/pairing/complete",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/pairing/revoke",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/pairing/capabilities",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/pairing/enroll",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/pairing/enroll/activate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/tools/http/validate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/tools/http/test",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/tools/http/import/openapi/preview",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/tools/http/import/curl/preview",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/tools/http/import/commit",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/channels/preview/widget.js",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/mcp/oauth-apps/{provider}/rotate-webhook-secret",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/channels",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/channels/whatsapp/embedded-signup",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/channels/meta/oauth/start",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/channels/meta/oauth/callback",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/channels/meta/oauth/sessions/{state}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/channels/meta/oauth/sessions/{state}/select",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/channels/catalogue",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/agents/{id}/channels",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/channels",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/channels/{channelId}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/channels/{channelId}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/channels/{channelId}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/webhooks/channels/{channelId}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/webhooks/channels/{channelId}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/webhooks/meta",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/webhooks/meta",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/webhooks/meta/workspaces/{tenantId}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/webhooks/meta/workspaces/{tenantId}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/channels/{channelId}/rotate-webhook-secret",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/tools/builtin",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/public/widgets/{publicKey}/config",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/public/widgets/{publicKey}/sessions",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/public/widgets/{publicKey}/sessions/{sessionId}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/public/widgets/{publicKey}/sessions/{sessionId}/messages",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/public/widgets/{publicKey}/sessions/{sessionId}/messages",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/public/widgets/{publicKey}/sessions/{sessionId}/events/stream",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/public/widgets/{publicKey}/widget.js",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/conversations",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/conversations/analytics",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/conversations/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/conversations/{id}/messages",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/conversations/{id}/review",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/conversations/{id}/archive",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/conversations/{id}/restore",
    "description": null
  }
] as const;

export type OpenAPIOperation = (typeof openapiOperations)[number];
export type OpenAPIPath = OpenAPIOperation["path"];
