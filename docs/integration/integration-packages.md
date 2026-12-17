# Portable integration packages

> Status: current as of 2026-12-17 (Plan 8, AGT-57) · Schema version `1.0`

An integration package is a declarative bundle for moving a reusable
integration setup between tenants without shipping executable code, tenant
data, live credentials or inherited grants.

## Bundle contents

```json
{
  "schemaVersion": "1.0",
  "kind": "IntegrationPackage",
  "name": "procurement",
  "version": "1.0.0",
  "manifest": { "kind": "Application", "name": "procurement", "version": "1.0.0" },
  "workflow": { "schemaVersion": "1.0", "id": "procurement-flow" },
  "uiContracts": { "components": [], "clientTools": [], "events": [] },
  "agents": [
    {
      "schemaVersion": "1.0",
      "kind": "AgentDefinition",
      "name": "buyer",
      "declaredPermissions": ["procurement:read", "procurement:request"],
      "config": { "toolRefs": ["inventory_lookup", "preview_order", "request_purchase"] }
    }
  ],
  "setup": {
    "instructions": "Supply your own procurement connection and accept the tools/permissions.",
    "connections": [{ "ref": "procurement-backend", "kind": "http" }],
    "toolBindings": [
      { "tool": "inventory_lookup", "connection": "procurement-backend", "path": "/inventory", "method": "GET" }
    ]
  }
}
```

- **Schema references**: the application manifest owns `schemas`; workflow
  schemas, tool input/output references, UI contracts and agent `toolRefs`
  must all resolve inside the bundle.
- **UI contracts**: `uiContracts.components`, `clientTools` and `events` must
  match the manifest declarations so the bundle cannot smuggle extra UI
  capability.
- **Setup instructions**: human-readable text plus logical connection refs
  and relative tool paths/methods. No endpoint host, credential, token,
  tenant id, local resource id or grants array is allowed; validation scans
  for secrets, executable keys/values and tenant/local leak fields.
- **Agent templates**: portable agent definitions reference tools by logical
  `toolRefs`; installation resolves them to the destination tenant's own tool
  ids.

## API and SDK

| Operation | HTTP | SDK |
|---|---|---|
| Validate a package (no persistence) | `POST /v1/integration-packages/validate` | `client.validateIntegrationPackage(pkg)` |
| Export scoped application/workflow/agents | `POST /v1/integration-packages/export` | `client.exportIntegrationPackage({ applicationId, workflowId, agentIds })` |
| Preview diff, blockers and acceptance requirements | `POST /v1/integration-packages/preview` | `client.previewIntegrationPackage(pkg)` |
| Install or update with tenant-owned connections | `POST /v1/integration-packages/install` | `client.installIntegrationPackage({ package, connections, acceptedTools, acceptedPermissions, previewDigest })` |
| List installed packages in scope | `GET /v1/integration-packages/installs` | `client.listIntegrationPackageInstalls()` |

Installation requires workspace-admin write authority. The bundle itself
grants nothing. The caller must:

1. **Bind each logical connection** to an existing `http_connections` or
   `mcp_connections` id in the destination tenant (`connections`); missing,
   disabled or foreign connections fail closed.
2. **Accept every required tool** explicitly (`acceptedTools`). On a first
   install all manifest tools require acceptance; on an update newly added
   tools require acceptance. Accepting a tool does not grant execution rights
   to any principal.
3. **Accept every declared permission** explicitly (`acceptedPermissions`).
   Refusing any declared permission returns `403 PACKAGE_GRANT_REFUSED` and
   creates zero resources.
4. **Review updates**: call preview first and pass its `previewDigest` to
   install. Updating without the reviewed digest returns
   `409 PACKAGE_DIFF_UNREVIEWED`. Breaking schema changes (removed properties,
   added required fields, changed types/narrowed enums, closed schemas) and
   removed tools block with `409` and preserve the previous install.

Installing atomically creates/reuses the application manifest version,
registers/updates tools and versions against the supplied connections,
creates or versions the workflow as a published revision, creates or versions
agent templates with resolved tool ids, and records the install revision in
`integration_package_installs`. No source-tenant connection, credential,
grant or resource id is copied.

## Repeated setup steps removed

The verified procurement package export/import removes these repeated
setup steps in the destination tenant:

- authoring/reconciling the application manifest, schemas and UI contract
  declarations;
- re-declaring the same managed tools, retry/idempotency rules and relative
  paths;
- re-authoring and publishing the same workflow graph;
- recreating the buyer/viewer agent templates and logical tool bindings;
- documenting setup steps inconsistently across teams.

It does **not** remove the necessary local steps: provisioning the destination
connection/secret, reviewing the diff, explicitly accepting tools and
accepting declared permissions. Those remain tenant-owned decisions.

## Distribution decision

Distribution is justified for this narrow declarative scope: the second
independent application confirmed repeated manifest/tool/workflow/agent
template setup, and the package round-trip into a clean tenant removed that
setup without a core fork. The evidence does **not** justify a marketplace,
hosted executable packages, reseller billing or automatic grant inheritance;
those remain non-goals. Package distribution should stay tenant/admin-driven
through the API/SDK until more independent apps reproduce the same setup
savings.

## Verification

`test/plan8-integration-packages.test.ts` exports a sample tenant, checks the
bundle for tenant/credential/id/grant leakage, installs into a clean second
tenant using its own connection, activates two packaged agents without source
edits, executes an installed tool against the destination backend, and tests
reviewed update acceptance plus breaking-schema, removed-tool and
refused-grant rejections.
