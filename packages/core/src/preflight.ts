import { createHash } from "node:crypto";
import type { Database } from "../../db/src/db.js";
import type { ServerConfig } from "./config.js";
import { canonicalManifestJson } from "./applications.js";
import { derivedPermissions, portableDefinitionDigest, type PortableAgentDefinition } from "./agent-definition.js";
import { grantsSatisfy } from "./access.js";
import { isHttpConnectionRevoked } from "./http-connections.js";
import { workspaceSpendUsd } from "./usage.js";
import { documentAclAllows, isDocumentExpired } from "./knowledge/access.js";
import { resolveWorkflowReference } from "./workflows/store.js";
import {
  cataloguePreset,
  isManagedInferenceModelAllowed,
  isManagedInferencePreset,
  managedInferenceModelAllowlist,
} from "./provider-catalog.js";
import {
  MemoryControlPlaneError,
  getMemoryBinding,
  previewMemoryBinding,
} from "./memory/control-plane.js";

/**
 * Side-effect-free dependency preflight (AGT-21). Resolves every reference
 * in a portable definition against one destination workspace using only
 * existence/status reads — no resource creation and no secret resolution —
 * and returns a destination-specific plan digest with field-precise
 * blockers and authorized remediations.
 */
export interface PreflightBlocker {
  path: string;
  code: string;
  message: string;
  remedy: string;
}

export interface PreflightWarning {
  path: string;
  code: string;
  message: string;
  remedy: string;
}

export interface PreflightBindings {
  tools: Array<{ ref: string; kind: string | null; toolId: string; name: string }>;
  connections: Array<{ ref: string; kind: "http" | "mcp"; connectionId: string; status: string }>;
  knowledgeBases: Array<{ id: string; name: string; status: string; accessibleDocuments: number }>;
  delegates: Array<{ logical: string; agentId: string; name: string }>;
  providerConfigured: boolean;
  webSearchEnabled: boolean;
  memory?: {
    bindingId: string;
    storeId: string;
    modes: string[];
    defaultMode: string;
    ready: boolean;
  };
  workflows: Array<{
    ref: string;
    workflowId: string;
    name: string;
    revision: number;
    digest: string;
  }>;
}

export interface PreflightPlan {
  digest: string;
  definitionDigest: string;
  ready: boolean;
  blockers: PreflightBlocker[];
  warnings: PreflightWarning[];
  requiredCapabilities: string[];
  bindings: PreflightBindings;
  expectedRevisions: {
    tools: Record<string, { toolId: string; version: number }>;
    httpConnections: Record<string, { status: string; revision: number }>;
    mcpConnections: Record<string, { status: string }>;
    workflows: Record<string, { workflowId: string; revision: number; digest: string }>;
  };
  scope: { tenantId: string; projectId: string | null; environmentId: string | null };
}

export interface PreflightScope {
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  legacyDefault: boolean;
}

export async function preflightAgentDefinition(
  db: Database,
  config: ServerConfig,
  input: {
    definition: PortableAgentDefinition;
    scope: PreflightScope;
    principalGrants: readonly string[];
    principalId?: string;
  },
): Promise<PreflightPlan> {
  const { definition, scope } = input;
  const cfg = definition.config;
  const blockers: PreflightBlocker[] = [];
  const warnings: PreflightWarning[] = [];
  const capabilities = new Set<string>();
  const bindings: PreflightBindings = {
    tools: [],
    connections: [],
    knowledgeBases: [],
    delegates: [],
    providerConfigured: false,
    webSearchEnabled: false,
    workflows: [],
  };
  const expectedRevisions: PreflightPlan["expectedRevisions"] = {
    tools: {},
    httpConnections: {},
    mcpConnections: {},
    workflows: {},
  };
  const block = (path: string, code: string, message: string, remedy: string) =>
    blockers.push({ path, code, message, remedy });
  const warn = (path: string, code: string, message: string, remedy: string) =>
    warnings.push({ path, code, message, remedy });

  // Provider: presence/capability checks only — never decrypt or read the
  // credential value. Explicit bindings resolve their exact connection; legacy
  // unbound agents use the workspace default compatibility path.
  const modelName = String(cfg.model?.model ?? "");
  const modelCfg = (cfg.model ?? {}) as Record<string, unknown>;
  const hasToolRequirements =
    (cfg.tools?.length ?? 0) > 0 ||
    (cfg.toolRefs?.length ?? 0) > 0 ||
    (cfg.delegates?.length ?? 0) > 0 ||
    (cfg.builtinTools?.length ?? 0) > 0 ||
    (cfg.handoffs?.length ?? 0) > 0;
  const requestedConnectionId =
    typeof modelCfg.connectionId === "string" ? modelCfg.connectionId.trim() : "";
  if (modelName === "deterministic" || modelName === "scripted") {
    if (!requestedConnectionId) bindings.providerConfigured = true;
  }
  if (modelName !== "deterministic" && modelName !== "scripted" || requestedConnectionId) {
    capabilities.add("provider");
    if (requestedConnectionId) {
      const connection = await db.one<{
        id: string;
        name: string;
        status: string;
        preset_id: string;
        base_url: string;
        encrypted_api_key: string | null;
        secret_ref_id: string | null;
      }>(
        `select id, name, status, preset_id, base_url, encrypted_api_key, secret_ref_id from provider_connections
         where id = $1 and tenant_id = $2`,
        [requestedConnectionId, scope.tenantId],
      );
      if (!connection) {
        block(
          "/config/model/connectionId",
          "CONNECTION_NOT_FOUND",
          `provider connection "${requestedConnectionId}" is not available in this workspace`,
          "Select an available provider connection in the agent configuration.",
        );
      } else if (connection.status !== "active") {
        block(
          "/config/model/connectionId",
          "CONNECTION_DISABLED",
          `provider connection "${connection.name}" is disabled`,
          "Re-enable the provider connection or select another connection in the agent configuration.",
        );
      } else {
        bindings.providerConfigured = true;
        if (isManagedInferencePreset(connection.preset_id)) {
          if (
            !isManagedInferenceModelAllowed(
              connection.preset_id,
              modelName,
              managedInferenceModelAllowlist(connection.base_url),
            )
          ) {
            block(
              "/config/model/model",
              "MODEL_NOT_ALLOWED",
              "This model is not offered for Nexus Default in this workspace",
              `Select an available Nexus Default model or another provider connection.`,
            );
          }
          if (!config.managedInference?.endpointUrl) {
            block(
              "/config/model/model",
              "MANAGED_INFERENCE_NOT_CONFIGURED",
              "Nexus Default is not enabled on this Agent Server",
              "Set KASITEK_INFERENCE_URL on the Agent Server and opt in from hosted Nexus.",
            );
          }
          if (!connection.encrypted_api_key && !connection.secret_ref_id) {
            block(
              "/config/model/connectionId",
              "INFERENCE_GRANT_MISSING",
              `provider connection "${connection.name}" has no workspace inference grant`,
              "Create a scoped grant in hosted Nexus and rotate the connection credential.",
            );
          }
        }
        const catalogue = cataloguePreset(connection.preset_id);
        if (catalogue?.capabilities.known) {
          if (
            modelCfg.structuredOutput === true &&
            catalogue.capabilities.supportsStructuredOutput === false
          ) {
            block(
              "/config/model/structuredOutput",
              "INCOMPATIBLE_MODEL",
              `provider connection "${connection.name}" (${catalogue.displayName}) does not support structured outputs`,
              "Select a connection/model that supports structured outputs or remove the requirement.",
            );
          }
          if (hasToolRequirements && catalogue.capabilities.supportsTools === false) {
            block(
              "/config/model/connectionId",
              "INCOMPATIBLE_MODEL",
              `provider connection "${connection.name}" (${catalogue.displayName}) does not support tool calling`,
              "Select a tool-capable provider connection or remove the tool requirements.",
            );
          }
        }
      }
    } else {
      const defaultConnection = await db.one<{
        id: string;
        preset_id: string;
        base_url: string;
        encrypted_api_key: string | null;
        secret_ref_id: string | null;
        model?: string;
      }>(
        `select pc.id, pc.preset_id, pc.base_url, pc.encrypted_api_key, pc.secret_ref_id, b.model
         from provider_default_bindings b
         join provider_connections pc on pc.id = b.connection_id and pc.tenant_id = b.tenant_id
         where b.tenant_id = $1 and pc.status = 'active'`,
        [scope.tenantId],
      );
      if (defaultConnection && isManagedInferencePreset(defaultConnection.preset_id)) {
        if (
          !isManagedInferenceModelAllowed(
            defaultConnection.preset_id,
            defaultConnection.model ?? modelName,
            managedInferenceModelAllowlist(defaultConnection.base_url),
          )
        ) {
          block(
            "/config/model/model",
            "MODEL_NOT_ALLOWED",
            "This model is not offered for Nexus Default in this workspace",
            `Select an available Nexus Default model in the workspace default binding or use another connection.`,
          );
        }
        if (!config.managedInference?.endpointUrl) {
          block(
            "/config/model/model",
            "MANAGED_INFERENCE_NOT_CONFIGURED",
            "Nexus Default is not enabled on this Agent Server",
            "Set KASITEK_INFERENCE_URL on the Agent Server and opt in from hosted Nexus.",
          );
        }
        if (!defaultConnection.encrypted_api_key && !defaultConnection.secret_ref_id) {
          block(
            "/config/model/model",
            "INFERENCE_GRANT_MISSING",
            "the workspace default Nexus Default connection has no inference grant",
            "Create a scoped grant in hosted Nexus and rotate the connection credential.",
          );
        }
      }
      let configured = Boolean(defaultConnection) || Boolean(config.model.apiKey);
      if (!configured) {
        const legacyConnection = await db.one<{ id: string }>(
          `select id from provider_connections
           where tenant_id = $1 and legacy_managed = true and status = 'active'
           order by created_at asc limit 1`,
          [scope.tenantId],
        );
        configured = Boolean(legacyConnection);
      }
      if (!configured) {
        const anyConnection = await db.one(
          `select 1 as ok from provider_connections where tenant_id = $1 limit 1`,
          [scope.tenantId],
        );
        if (!anyConnection) {
          const row = await db.one(
            `select 1 as ok from provider_credentials where tenant_id = $1`,
            [scope.tenantId],
          );
          configured = Boolean(row);
        }
      }
      bindings.providerConfigured = configured;
      if (!configured) {
        block(
          "/config/model/model",
          "PROVIDER_NOT_CONFIGURED",
          `no provider credential is configured for model "${modelName}"`,
          "Configure a model provider connection in Settings, or use the deterministic model.",
        );
      }
    }
  }

  // Model routing (AGT-58): bounded fallbacks, capability compatibility,
  // data-location policy and workspace budget — all read-only checks.
  if (modelCfg.fallbacks !== undefined || modelCfg.structuredOutput !== undefined || modelCfg.toolSupport !== undefined || modelCfg.dataLocation !== undefined) {
    capabilities.add("model-routing");
  }
  if (modelCfg.fallbacks !== undefined) {
    const fallbacks = modelCfg.fallbacks;
    if (
      !Array.isArray(fallbacks) ||
      fallbacks.length > 3 ||
      fallbacks.some((entry) => !entry || typeof entry !== "object" || typeof (entry as { model?: unknown }).model !== "string" || !(entry as { model: string }).model.trim())
    ) {
      block("/config/model/fallbacks", "FALLBACK_BOUNDS", "fallbacks must be at most 3 entries of { model }", "Keep at most three bounded fallback models.");
    }
  }
  if (modelCfg.structuredOutput === true && modelName === "deterministic") {
    block("/config/model/structuredOutput", "INCOMPATIBLE_MODEL", "the deterministic model does not support structured output", "Use a structured-output-capable model or drop the structured output requirement.");
  }
  if (modelCfg.toolSupport === false && hasToolRequirements) {
    block("/config/model/toolSupport", "INCOMPATIBLE_MODEL", "definition requires tools but the model routing declares no tool support", "Use a tool-capable model or remove the tool requirements.");
  }
  if (modelCfg.toolSupport === true && modelName === "deterministic" && hasToolRequirements) {
    block("/config/model/toolSupport", "INCOMPATIBLE_MODEL", "the deterministic model does not execute tool calls", "Use a tool-capable model for definitions that require tools.");
  }
  if (typeof modelCfg.dataLocation === "string" && config.model.allowedDataLocations?.length) {
    if (!config.model.allowedDataLocations.includes(modelCfg.dataLocation)) {
      block("/config/model/dataLocation", "DATA_LOCATION_DENIED", `data location "${modelCfg.dataLocation}" is not permitted in this workspace`, "Route to an approved data location or remove the location constraint.");
    }
  }
  if (config.model.workspaceBudgetUsd !== undefined) {
    const spend = await workspaceSpendUsd(db, scope.tenantId, 30);
    if (spend >= config.model.workspaceBudgetUsd) {
      block("/config/model", "BUDGET_EXHAUSTED", `workspace spend $${spend.toFixed(2)} has reached the $${config.model.workspaceBudgetUsd} budget`, "Raise the workspace budget or wait for the spend window to roll over.");
    }
  }

  // Web search: settings presence/enabled only.
  if (cfg.builtinTools?.some((tool) => tool === "web_search" || tool === "web_fetch")) {
    capabilities.add("web-search");
    const settings = await db.one<{ enabled: boolean }>(
      `select enabled from web_search_settings where tenant_id = $1`,
      [scope.tenantId],
    );
    bindings.webSearchEnabled = settings?.enabled === true;
    if (!bindings.webSearchEnabled) {
      block("/config/builtinTools", "WEB_SEARCH_DISABLED", "Web search tools are requested, but web search is not enabled in this workspace", "Configure a web search provider under Providers → Web search, or remove Web search and Web fetch from this agent.");
    }
  }

  // Tools: inline definitions and logical references resolve by scoped name.
  const checkHttpConnection = async (connectionId: string, ref: string, path: string) => {
    const conn = await db.one<{ id: string; status: string; revision: number }>(
      `select id, status, revision from http_connections where id = $1 and tenant_id = $2`,
      [connectionId, scope.tenantId],
    );
    if (!conn) {
      block(path, "CONNECTION_NOT_FOUND", "HTTP connection was not found in this workspace", "Create the managed HTTP connection in this environment.");
      return;
    }
    bindings.connections.push({ ref, kind: "http", connectionId: conn.id, status: conn.status });
    expectedRevisions.httpConnections[conn.id] = { status: conn.status, revision: Number(conn.revision) };
    const revoked = conn.status !== "disabled" && await isHttpConnectionRevoked(db, scope.tenantId, conn.id);
    if (conn.status === "disabled" || revoked) {
      block(
        path,
        "CONNECTION_DISABLED",
        revoked ? "HTTP connection credentials have been revoked" : "HTTP connection is disabled",
        revoked
          ? "Rotate the connection credentials or remove the tool binding."
          : "Re-enable the connection or remove the tool binding.",
      );
    } else if (conn.status !== "available") {
      warn(path, "CONNECTION_UNAVAILABLE", `HTTP connection status is "${conn.status}"`, "Run a connection test; unavailable connections can recover before deployment.");
    }
  };

  const resolveTool = async (
    logical: string,
    expectedKind: string | undefined,
    path: string,
    inlineHttpConnectionId?: string,
  ) => {
    const params: unknown[] = [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault, logical];
    const clause = `(t.tenant_id = $1 and ((t.project_id = $2 and t.environment_id = $3) or ($4::boolean and t.project_id is null and t.environment_id is null)) and t.name = $5)`;
    const row = await db.one<{ id: string; name: string; kind: string; http_connection_id: string | null }>(
      `select t.id, t.name, t.kind, t.http_connection_id from tools t where ${clause}`,
      params,
    );
    if (!row) {
      block(path, "TOOL_NOT_FOUND", `tool "${logical}" was not found in this workspace`, "Create the tool in this environment, fix the logical name, or remove the reference.");
      return;
    }
    if (expectedKind && row.kind !== expectedKind) {
      block(path, "TOOL_KIND_MISMATCH", `tool "${logical}" is kind "${row.kind}", not "${expectedKind}"`, "Use a tool of the declared kind or update the definition.");
      return;
    }
    const versionRow = await db.one<{ version: number }>(
      `select coalesce(max(version), 0) as version from tool_versions where tool_id = $1`,
      [row.id],
    );
    const version = Number(versionRow?.version ?? 0);
    bindings.tools.push({ ref: logical, kind: row.kind, toolId: row.id, name: row.name });
    expectedRevisions.tools[logical] = { toolId: row.id, version };
    if (
      row.http_connection_id &&
      row.http_connection_id !== inlineHttpConnectionId &&
      !Object.prototype.hasOwnProperty.call(expectedRevisions.httpConnections, row.http_connection_id)
    ) {
      await checkHttpConnection(row.http_connection_id, logical, path);
    }
  };

  capabilities.add("tools");
  for (const [index, tool] of (cfg.tools ?? []).entries()) {
    const name = String(tool.name ?? "");
    const inlineHttpConnectionId =
      tool.kind !== "mcp" && typeof tool.connectionId === "string" ? tool.connectionId : undefined;
    await resolveTool(
      name,
      typeof tool.kind === "string" ? tool.kind : undefined,
      `/config/tools/${index}/name`,
      inlineHttpConnectionId,
    );
    const mcpId = isRecord(tool.mcp) && typeof tool.mcp.connectionId === "string"
      ? tool.mcp.connectionId : undefined;
    const connectionId = tool.kind === "mcp" ? mcpId : inlineHttpConnectionId;
    if (tool.kind === "mcp" && !connectionId) {
      block(`/config/tools/${index}/mcp`, "CONNECTION_NOT_FOUND", "MCP tools require a managed connection", "Select a managed MCP connection.");
      continue;
    }
    if (!connectionId) continue;
    if (tool.kind === "mcp") {
      const row = await db.one<{ id: string; status: string }>(
        `select id, status from mcp_connections where id = $1 and tenant_id = $2`,
        [connectionId, scope.tenantId],
      );
      if (!row) {
        block(`/config/tools/${index}/connectionId`, "CONNECTION_NOT_FOUND", "MCP connection was not found in this workspace", "Create or select the MCP connection in this environment.");
      } else {
        bindings.connections.push({ ref: name, kind: "mcp", connectionId: row.id, status: row.status });
        expectedRevisions.mcpConnections[row.id] = { status: row.status };
        if (row.status === "disabled") {
          block(`/config/tools/${index}/connectionId`, "CONNECTION_DISABLED", "MCP connection is disabled", "Re-enable the connection, then rediscover its tools.");
        } else if (row.status !== "connected") {
          block(`/config/tools/${index}/connectionId`, "CONNECTION_NOT_CONNECTED", `MCP connection status is "${row.status}"`, "Reconnect and rediscover the MCP connection before deploying.");
        } else {
          const accepted = await db.one<{ id: string }>(
            `select id from mcp_discovery_snapshots where tenant_id = $1 and connection_id = $2 and status = 'accepted'`,
            [scope.tenantId, row.id],
          );
          if (!accepted) {
            block(
              `/config/tools/${index}/connectionId`,
              "MCP_DISCOVERY_REQUIRED",
              "MCP connection has no accepted tool snapshot",
              "Run discovery and accept tools on this MCP connection before deploying.",
            );
          }
        }
      }
    } else {
      await checkHttpConnection(connectionId, name, `/config/tools/${index}/connectionId`);
    }
  }
  for (const [index, ref] of (cfg.toolRefs ?? []).entries()) {
    await resolveTool(ref, undefined, `/config/toolRefs/${index}`);
  }

  // Knowledge bases: presence + readiness (no document reads).
  if (cfg.knowledgeBaseIds?.length) {
    capabilities.add("knowledge");
    for (const [index, kbId] of cfg.knowledgeBaseIds.entries()) {
      const row = await db.one<{ id: string; name: string; status: string }>(
        `select id, name, status from knowledge_bases kb
         where kb.id = $1 and kb.tenant_id = $2
           and ((kb.project_id = $3 and kb.environment_id = $4) or ($5::boolean and kb.project_id is null and kb.environment_id is null))`,
        [kbId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
      );
      if (!row) {
        block(`/config/knowledgeBaseIds/${index}`, "KNOWLEDGE_BASE_NOT_FOUND", `knowledge base "${kbId}" was not found in this workspace`, "Create the knowledge base in this environment or remove the reference.");
      } else {
        // AGT-59: count documents the deploying principal can actually
        // retrieve (ready, unexpired, ACL-visible). Zero visibility is a
        // warning, not a blocker: deployment may still be intended.
        const identity = { principalId: input.principalId ?? "", grants: input.principalGrants };
        const documents = await db.query<{ acl: Record<string, unknown>; expires_at: Date | null }>(
          `select acl, expires_at from knowledge_documents
           where tenant_id = $1 and kb_id = $2 and status = 'ready'`,
          [scope.tenantId, row.id],
        );
        const accessibleDocuments = documents.filter(
          (doc) => !isDocumentExpired(doc.expires_at) && documentAclAllows(doc.acl as never, identity),
        ).length;
        bindings.knowledgeBases.push({ id: row.id, name: row.name, status: row.status, accessibleDocuments });
        if (row.status !== "ready") {
          block(`/config/knowledgeBaseIds/${index}`, "KNOWLEDGE_BASE_NOT_READY", `knowledge base is not ready (status "${row.status}")`, "Finish indexing the knowledge base before deploying.");
        }
        if (accessibleDocuments === 0) {
          warn(`/config/knowledgeBaseIds/${index}`, "KNOWLEDGE_NO_ACCESS", `knowledge base "${row.name}" has no documents accessible to the deploying principal`, "Grant the deploying principal access to documents in this knowledge base or remove the reference.");
        }
      }
    }
  }

  // Delegates/handoffs resolve by logical agent name in scope.
  const delegateEntries = [...(cfg.delegates ?? []), ...(cfg.handoffs ?? [])];
  if (delegateEntries.length) capabilities.add("delegation");
  for (const [collection, entries] of [["delegates", cfg.delegates ?? []], ["handoffs", cfg.handoffs ?? []]] as const) {
    for (const [index, entry] of entries.entries()) {
      const logical = String((entry as { agentId?: unknown }).agentId ?? "");
      const agentRow = await db.one<{ id: string; name: string }>(
        `select id, name from agents a
         where a.tenant_id = $1 and a.name = $2
           and ((a.project_id = $3 and a.environment_id = $4) or ($5::boolean and a.project_id is null and a.environment_id is null))
         order by a.created_at asc limit 1`,
        [scope.tenantId, logical, scope.projectId, scope.environmentId, scope.legacyDefault],
      );
      if (!agentRow) {
        block(`/config/${collection}/${index}/agentId`, "DELEGATE_NOT_FOUND", `agent "${logical}" was not found in this workspace`, "Create the delegate agent in this environment or fix the logical name.");
      } else {
        bindings.delegates.push({ logical, agentId: agentRow.id, name: agentRow.name });
      }
      const recoveryMode = (entry as { recoveryMode?: unknown }).recoveryMode;
      if (recoveryMode !== undefined) {
        capabilities.add("recovery");
        block(
          `/config/${collection}/${index}/recoveryMode`,
          "RECOVERY_MODE_UNAVAILABLE",
          `recovery mode ${JSON.stringify(recoveryMode)} is not available in this workspace`,
          "Remove the recovery requirement or use parent-routed delegation.",
        );
      }
    }
  }

  // Permissions: the caller must hold every derived permission.
  for (const required of derivedPermissions(cfg)) {
    if (!grantsSatisfy(input.principalGrants, [required])) {
      block("/declaredPermissions", "MISSING_PERMISSION", `caller does not hold required permission "${required}"`, "Ask a workspace admin to grant this permission, or remove the feature that requires it.");
    }
  }

  // Unsupported optional contracts can never be treated as ready.
  const metadata = isRecord(cfg.metadata) ? cfg.metadata : {};
  const context = isRecord(cfg.context) ? cfg.context : {};
  if (cfg.memoryBindingId !== undefined) {
    const memoryBindingId = cfg.memoryBindingId;
    if (typeof memoryBindingId !== "string" || memoryBindingId.trim().length === 0) {
      block(
        "/config/memoryBindingId",
        "INVALID_MEMORY_BINDING",
        "memoryBindingId must be a non-blank logical binding reference",
        "Provide a registered memory binding id or remove the field.",
      );
    } else {
      capabilities.add("memory");
      try {
        const binding = await getMemoryBinding(db, scope.tenantId, memoryBindingId);
        if (
          binding.status !== "active" ||
          binding.projectId !== scope.projectId ||
          binding.environmentId !== scope.environmentId
        ) {
          block(
            "/config/memoryBindingId",
            "MEMORY_BINDING_NOT_AVAILABLE",
            `memory binding "${memoryBindingId}" is not active in this scope`,
            "Create or activate the binding in this project/environment.",
          );
        } else {
          const preview = await previewMemoryBinding(
            db,
            {
              tenantId: scope.tenantId,
              projectId: scope.projectId,
              environmentId: scope.environmentId,
            },
            {
              name: binding.name,
              storeId: binding.storeId,
              categories: binding.categories,
              allowedModes: binding.allowedModes,
              defaultMode: binding.defaultMode,
              outage: binding.outage,
              required: binding.required,
              allowRemoteQueryText: binding.allowRemoteQueryText,
              limits: binding.limits,
            },
            { nameRequired: true },
          );
          if (!preview.ready) {
            for (const blocker of preview.blockers) {
              block(
                `/config/memoryBindingId${blocker.path}`,
                blocker.code,
                blocker.message,
                blocker.remedy,
              );
            }
            for (const warning of preview.warnings) {
              warn(
                `/config/memoryBindingId${warning.path}`,
                warning.code,
                warning.message,
                warning.remedy,
              );
            }
          } else {
            bindings.memory = {
              bindingId: binding.id,
              storeId: binding.storeId,
              modes: preview.effective.modes,
              defaultMode: preview.effective.defaultMode,
              ready: true,
            };
            for (const warning of preview.warnings) {
              warn(
                `/config/memoryBindingId${warning.path}`,
                warning.code,
                warning.message,
                warning.remedy,
              );
            }
          }
        }
      } catch (error) {
        if (error instanceof MemoryControlPlaneError) {
          block(
            "/config/memoryBindingId",
            error.code === "MEMORY_BINDING_NOT_FOUND"
              ? "MEMORY_BINDING_NOT_FOUND"
              : error.code,
            error.message,
            "Register the memory binding in this scope before publishing.",
          );
        } else {
          throw error;
        }
      }
    }
  }
  if (metadata.memory !== undefined || context.memory !== undefined || metadata.memoryEnabled === true) {
    capabilities.add("memory");
    block("/config/metadata/memory", "UNSUPPORTED_CAPABILITY", "memory contracts are not available in this workspace yet", "Remove the memory contract; memory-enabled variants ship in a later lane.");
  }
  if (metadata.workflow !== undefined) {
    capabilities.add("workflow");
    const raw = metadata.workflow;
    let refName = "";
    let refId: string | undefined;
    let version: number | undefined;
    let refValid = true;
    if (typeof raw === "string") {
      refName = raw.trim();
    } else if (isRecord(raw)) {
      if (typeof raw.name === "string") refName = raw.name.trim();
      else if (typeof raw.workflow === "string") refName = raw.workflow.trim();
      if (typeof raw.id === "string") refId = raw.id.trim();
      if (raw.version !== undefined) {
        if (typeof raw.version === "number" && Number.isInteger(raw.version) && raw.version > 0) {
          version = raw.version;
        } else {
          refValid = false;
          block("/config/metadata/workflow/version", "INVALID_WORKFLOW_REF", "workflow version must be a positive integer", "Use a published workflow revision number or omit version to follow the latest published revision.");
        }
      }
    } else {
      refValid = false;
    }
    if (refValid && !refName && !refId) {
      refValid = false;
    }
    if (!refValid) {
      block("/config/metadata/workflow", "INVALID_WORKFLOW_REF", "workflow reference must be a name, id or { name, version } object", "Reference a workflow by logical name/id or { name, version }.");
    } else {
      const resolved = await resolveWorkflowReference(
        db,
        {
          tenantId: scope.tenantId,
          projectId: scope.projectId,
          environmentId: scope.environmentId,
          legacyDefault: scope.legacyDefault,
        },
        { ...(refName ? { name: refName } : {}), ...(refId ? { id: refId } : {}), ...(version !== undefined ? { version } : {}) },
      );
      if (!resolved.ok) {
        const remedy =
          resolved.code === "WORKFLOW_NOT_FOUND"
            ? "Create and publish the workflow in this environment or fix the reference."
            : resolved.code === "WORKFLOW_NOT_PUBLISHED"
              ? "Publish a workflow revision before referencing it."
              : "Use an existing published revision or omit version.";
        block("/config/metadata/workflow", resolved.code, resolved.message, remedy);
      } else {
        const ref = refName || refId || resolved.resolved.workflowId;
        bindings.workflows.push({
          ref,
          workflowId: resolved.resolved.workflowId,
          name: resolved.resolved.name,
          revision: resolved.resolved.revision,
          digest: resolved.resolved.digest,
        });
        expectedRevisions.workflows[ref] = {
          workflowId: resolved.resolved.workflowId,
          revision: resolved.resolved.revision,
          digest: resolved.resolved.digest,
        };
      }
    }
  }
  if (metadata.ui !== undefined) capabilities.add("ui");

  const definitionDigest = portableDefinitionDigest(definition);
  const digest = createHash("sha256")
    .update(
      canonicalManifestJson({
        definitionDigest,
        scope,
        bindings,
        expectedRevisions,
        requiredCapabilities: [...capabilities].sort(),
        blockerCodes: blockers.map((b) => `${b.path}:${b.code}`),
      }),
    )
    .digest("hex");
  return {
    digest,
    definitionDigest,
    ready: blockers.length === 0,
    blockers,
    warnings,
    requiredCapabilities: [...capabilities].sort(),
    bindings,
    expectedRevisions,
    scope: { tenantId: scope.tenantId, projectId: scope.projectId, environmentId: scope.environmentId },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
