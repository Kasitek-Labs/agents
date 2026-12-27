import { createHash, randomBytes, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import type { PoolClient } from "pg";
import type { AgentVersionConfig, RunRow, ToolConfig } from "../../../packages/contracts/src/types.js";
import type { Database } from "../../../packages/db/src/db.js";
import type { ServerConfig } from "../../../packages/core/src/config.js";
import { authenticate, hashApiKey, type AuthContext } from "../../../packages/core/src/auth.js";
import {
  PairingError,
  activateEnrollmentPairing,
  assertPairedRoutePermission,
  authenticatePairedRequest,
  completePairing,
  createPairingRequest,
  enrollWithCloud,
  getPairingCapabilities,
  inspectPairingCode,
  isLoopbackOrigin,
  listPairings,
  pairedReauthorize,
  revokePairingByAdmin,
  revokePairingWithCloudGrant,
  rotateServerIdentityKey,
} from "../../../packages/core/src/nexus-pairing.js";
import {
  evaluateEffectiveAccess,
  grantsSatisfy,
  intersectAccessGrants,
  resolveAccessControls,
  workspacePermissions,
  wrapToolDefinitionsWithAccessGate,
  type AccessToolRef,
  type DelegationConstraints,
  type DelegationMode,
} from "../../../packages/core/src/access.js";
import { canonicalManifestJson, validateApplicationManifest } from "../../../packages/core/src/applications.js";
import {
  IntegrationPackageError,
  exportIntegrationPackage,
  installIntegrationPackage,
  listIntegrationPackageInstalls,
  previewIntegrationPackage,
  validateIntegrationPackage,
  type IntegrationPackageScope,
} from "../../../packages/core/src/integration-packages.js";
import { outboundEffectsDisabled } from "../../../packages/core/src/quarantine.js";
import { registerEvaluationTestScopeRoutes } from "./evaluation-test-scopes.js";
import {
  BudgetExhaustedError,
  assertTenantBudgetAvailable,
  getOperationsHealth,
  listOperationalIncidents,
  lookupOperationalIncident,
  renderTenantPrometheusMetrics,
  type OperationsScope,
} from "../../../packages/core/src/operations.js";
import {
  EnterpriseError,
  createIdentityGroupMapping,
  createIdentityProvider,
  deleteIdentityGroupMapping,
  exchangeFederatedLogin,
  getIdentityProvider,
  listIdentityGroupMappings,
  listIdentityProviderRevisions,
  listIdentityProviders,
  reconcileFederatedPrincipal,
  rollbackIdentityProvider,
  setIdentityProviderStatus,
  updateIdentityGroupMapping,
  updateIdentityProvider,
} from "../../../packages/core/src/enterprise.js";
import {
  SecretResolverError,
  createSecretResolver,
  getSecretResolver,
  listSecretResolverRevisions,
  listSecretResolvers,
  rollbackSecretResolver,
  rotateSecretResolver,
  setSecretResolverStatus,
  testSecretResolver,
  updateSecretResolver,
} from "../../../packages/core/src/secrets.js";
import {
  PrivateConnectorError,
  claimConnectorInvocations,
  completeConnectorInvocation,
  connectorInvoke,
  createPrivateConnector,
  exchangeConnectorEnrollment,
  getPrivateConnector,
  heartbeatConnector,
  heartbeatConnectorInvocation,
  listPrivateConnectors,
  renewConnectorSession,
  rotateConnectorEnrollment,
  setPrivateConnectorStatus,
  updatePrivateConnector,
  authenticateConnectorSession,
  type PrivateConnectorScope,
} from "../../../packages/core/src/private-connectivity.js";
import {
  PortableDefinitionError,
  derivedPermissions,
  parsePortableDefinition,
  type PortableAgentDefinition,
  portableDefinitionDigest,
  serializePortableDefinition,
} from "../../../packages/core/src/agent-definition.js";
import {
  validatePortableDefinition,
} from "../../../packages/core/src/agent-definition.js";
import { preflightAgentDefinition } from "../../../packages/core/src/preflight.js";
import { listUsageCosts } from "../../../packages/core/src/usage.js";
import {
  ackFrontendInvocation,
  completeFrontendInvocation,
  createFrontendInvocation,
  findFrontendRegistration,
  FrontendToolError,
  invocationReceipt,
  publishAppState,
  readAppState,
  upsertFrontendRegistration,
  validateFrontendRegistration,
} from "../../../packages/core/src/frontend-tools.js";
import {
  archiveCatalogResource,
  commitEvaluationImport,
  exportEvaluationSuite,
  planEvaluationImport,
  CatalogError,
  createCatalogResource,
  evaluationPayloadDigest,
  getCatalogResource,
  getCatalogRevision,
  listCatalogResources,
  publishCatalogRevision,
  updateCatalogDraft,
  suiteDependencies,
  validateDatasetPayload,
  validateGraderPayload,
  validateSuitePayload,
  type EvaluationResourceKind,
  type EvaluationImportRemapping,
  validateSuitePublication,
} from "../../../packages/core/src/evaluations/catalog.js";
import { previewEvaluation } from "../../../packages/core/src/evaluations/preview.js";
import {
  createWorkflow,
  getWorkflow,
  getWorkflowRevision,
  listWorkflows,
  publishWorkflow,
  simulateWorkflowForScope,
  updateWorkflowDraft,
  validateWorkflowForScope,
  WorkflowError,
  type WorkflowScope,
} from "../../../packages/core/src/workflows/store.js";
import type { WorkflowFixture } from "../../../packages/core/src/workflows/contract.js";
import {
  WEBHOOK_EVENT_TYPES,
  WebhookError,
  activateWebhookEndpoint,
  createWebhookEndpoint,
  deactivateWebhookEndpoint,
  dispatchWebhookDeliveries,
  getWebhookDelivery,
  getWebhookEndpoint,
  listWebhookDeliveries,
  listWebhookEndpoints,
  replayWebhookDelivery,
  rotateWebhookEndpointKey,
  sendWebhookTestDelivery,
} from "../../../packages/core/src/webhooks.js";
import {
  TimelineNotFoundError,
  buildRunTimeline,
  exportRunTimeline,
  lookupRunTimeline,
  timelineEntriesAfterCursor,
  type TimelineEntry,
} from "../../../packages/core/src/run-timeline.js";
import { loadRunAtifV2 } from "../../../packages/core/src/trajectory/atif-v2.js";
import {
  RUN_ACTIVITY_EVENT_TYPES,
  RunActivityStore,
  projectRunActivityEvent,
} from "../../../packages/core/src/run-activity.js";
import {
  ProductTelemetryClient,
  detectTelemetryDeployment,
  sanitizeTelemetryError,
} from "../../../packages/core/src/product-telemetry.js";
import {
  activateWorkflowTriggerVersion,
  createWorkflowTrigger,
  createWorkflowTriggerVersion,
  deliverWorkflowTriggerEvent,
  getWorkflowTrigger,
  listWorkflowTriggers,
  stopTriggersForWorkflowRun,
  stopWorkflowTrigger,
  tickWorkflowTriggers,
} from "../../../packages/core/src/workflows/triggers.js";
import {
  cancelWorkflowRun,
  createWorkflowRun,
  inspectWorkflowRun,
  listWorkflowRuns,
  runWorkflowWorker,
  serializeWorkflowRun,
  submitWorkflowSignal,
  workflowModeDiscovery,
  type WorkflowWorkerContext,
} from "../../../packages/core/src/workflows/runtime.js";
import {
  decideWorkflowApproval,
  getWorkflowApproval,
  getWorkflowApprovalByPortalToken,
  listWorkflowApprovals,
  requestWorkflowChange,
  revokeWorkflowApproval,
  serializeWorkflowApproval,
  updateWorkflowConsent,
  type ApprovalCaller,
} from "../../../packages/core/src/workflows/approvals.js";
import {
  computeEvaluationComparison,
  createEvaluationExperiment,
  listBaselines,
  listExperiments,
  loadExperiment,
  promoteBaseline,
  serializeExperiment,
} from "../../../packages/core/src/evaluations/experiments.js";
import {
  cancelEvaluationRun,
  claimNextEvaluationTrial,
  createEvaluationRun,
  evaluationRunPayloadHash,
  expandEvaluationTrials,
  finalizeEvaluationRunIfDone,
  emitEvaluationRunEvent,
  gradeLocalTrial,
  listEvaluationRuns,
  listEvaluationTrials,
  loadEvaluationRun,
  resumeInterruptedEvaluationRuns,
  type ExpandedTrialSpec,
} from "../../../packages/core/src/evaluations/runs.js";
import {
  extractReplayObservations,
  gradeReplayObservation,
} from "../../../packages/core/src/evaluations/isolation.js";
import {
  JudgeError,
  applyJudgeGrade,
  createJudgeCalibration,
  createJudgeConnection,
  getJudgeConnection,
  invokeJudgeRubric,
  listJudgeCalibrations,
  listJudgeConnections,
  resolveQualifiedJudge,
  reviewJudgeCalibration,
  updateJudgeConnection,
} from "../../../packages/core/src/evaluations/judges.js";
import {
  GateError,
  addTargetMappingRevision,
  approveTargetMappingRevision,
  archiveGatePolicy,
  bindGatePolicy,
  buildEvaluationEvidence,
  createGatePolicy,
  createTargetMapping,
  evaluateDeploymentGate,
  getEffectiveGatePolicy,
  getGatePolicy,
  getTargetMapping,
  listGateDecisions,
  listGatePolicies,
  listTargetMappings,
  publishGatePolicy,
  revokeTargetMappingRevision,
  updateGatePolicyDraft,
} from "../../../packages/core/src/evaluations/gates.js";
import {
  CaptureError,
  expireEvaluationCapture,
  inspectEvaluationCapture,
  listEvaluationCaptures,
  proposeEvaluationCapture,
  rejectEvaluationCapture,
  reviewEvaluationCapture,
  validateSuiteCaptureRefs,
  withdrawCapturesForSource,
  withdrawEvaluationCapture,
} from "../../../packages/core/src/evaluations/capture.js";
import {
  EVALUATION_WORKER_DRAIN_DOC,
  EvaluationQueueError,
  checkEvaluationAdmission,
  claimEvaluationRunLease,
  cleanupEvaluationRunResources,
  disableAndDrainEvaluationTenant,
  finalizeEvaluationTrialWithLease,
  evaluationLeaseIsCurrent,
  getEvaluationQueueHealth,
  getEvaluationQueueLimits,
  reconcileEvaluationWorker,
  releaseEvaluationRunLease,
  renewEvaluationRunLease,
  reserveEvaluationAdmission,
  updateEvaluationQueueLimits,
} from "../../../packages/core/src/evaluations/worker.js";
import {
  cancelInteraction,
  createInteraction,
  expireOverdueInteractions,
  InteractionError,
  interactionReceipt,
  listPendingInteractions,
  loadInteractionForResponder,
  respondToInteraction,
  serializeInteraction,
  type InteractionKind,
} from "../../../packages/core/src/interactions.js";
import {
  CredentialRotationError,
  getUnifiedConnection,
  listConnectionRotations,
  listUnifiedConnections,
  parseConnectionId,
  revokeConnectionCredential,
  rotateConnectionCredential,
  serializeHttpConnection,
  testUnifiedConnection,
} from "../../../packages/core/src/connections.js";
import {
  HttpConnectionError,
  findHttpConnectionsByOrigin,
  getHttpConnectionDependencies,
  isHttpConnectionRevoked,
  prepareHttpConnectionAuth,
  rotateHttpConnectionCredential,
  testHttpConnection,
  type HttpConnectionInputAuth,
} from "../../../packages/core/src/http-connections.js";
import {
  ApiHttpError,
  CursorCodec,
  apiErrorResponse,
  etagForRevision,
  executeIdempotentMutation,
  parseExpectedRevision,
  parsePagination,
  sha256Json,
} from "./contracts.js";
import {
  activeOperatorGrants,
  grantCoversScope,
  legacyDefaultAllowed,
  requireAdmin,
  requireWorkspaceAdmin,
  requestedScope,
  resolveScope,
  resourceInScope,
  sanitizeTemplateDefinition,
  scopeFilterSql,
  serializeEnvironment,
  serializeOperatorGrant,
  serializeProject,
  type OperatorGrantAccessRow,
  type ResolvedScope,
} from "./scope-access.js";
import { ensureDefaultScope } from "../../../packages/db/src/scopes.js";
import { ensureProjectEnvironment } from "../../../packages/core/src/workspace-agents.js";
import {
  AccountError,
  acceptInvitation,
  changeAccountPassword,
  countAccounts,
  createAccount,
  createInvitation,
  createLoginKey,
  createPasswordResetRequest,
  findAccountByEmail,
  findAccountByPrincipal,
  listAccounts,
  listPendingInvitations,
  resetPasswordWithToken,
  verifyPassword,
} from "../../../packages/core/src/accounts.js";
import { buildInvitationEmail, buildPasswordResetEmail } from "./emails.js";
import { createResendMailer, createSmtpMailer, type Mailer } from "./mailer.js";
import {
  getMaskedProvider,
  getProviderCredential,
  listProviderPresets,
  saveProviderCredential,
  secretsKeyFor,
} from "../../../packages/core/src/providers.js";
import {
  MANAGED_INFERENCE_MODEL,
  MANAGED_INFERENCE_PRESET_ID,
  PROVIDER_CONNECTION_API_VERSION,
  ProviderError,
  cataloguePreset,
  isManagedInferenceModelAllowed,
  isManagedInferencePreset,
  managedInferenceModelAllowlist,
  normalizeBaseUrl,
  providerCatalogue,
  resolveProviderEndpointPolicy,
  resolveRuntimePreset,
} from "../../../packages/core/src/provider-catalog.js";
import {
  connectionDependencies,
  createProviderConnectionInTransaction,
  deleteProviderConnection,
  executorFor,
  executorForClient,
  fetchProviderModelsForPreset,
  getDefaultBindingRow,
  getProviderConnectionRow,
  getProviderConnectionView,
  listConnectionModels,
  listProviderConnections,
  recordProviderConnectionAudit,
  rotateProviderConnectionKeyInTransaction,
  setDefaultProviderBinding,
  setProviderConnectionStatus,
  testProviderConnectionConfig,
  updateProviderConnectionInTransaction,
  type Executor,
} from "../../../packages/core/src/provider-connections.js";
import { buildAgentDefinition, createSessionPort, type ModelFactory , createDeterministicModelFactory } from "../../../packages/core/src/runtime.js";
import { PgAgentSessionStore } from "../../../packages/core/src/session-store.js";
import { PgSessionTranscriptStore } from "../../../packages/core/src/session-transcript.js";
import {
  ACTIVE_RUN_STATUSES,
  chatOwnerForAuth,
  decodeChatCursor,
  encodeChatCursor,
  isActiveRunStatus,
  normalizeChatModelInput,
  shortChatTitle,
} from "../../../packages/core/src/chat.js";
import { WebSearchService } from "../../../packages/core/src/web-search/service.js";
import { builtinToolCatalogue } from "../../../packages/core/src/builtin-tools.js";
import {
  ApprovalPolicyValidationError,
  approvalScopeKeyForPending,
  escalatePendingApprovals,
  expirePendingApprovals,
  type ApprovalClassifier,
  resolveApprovalPolicy,
  validateApprovalPolicy,
  withApprovalPolicy,
} from "../../../packages/core/src/approvals/index.js";
import type {
  AgentMessage,
  AgentSessionDescriptor,
  ApprovalDecision,
  ApprovalPolicy,
  ApprovalScope,
  JsonObject,
  PendingApproval,
  ToolAnnotations,
  ToolRisk,
  ToolSource,
} from "@kasitek/runtime";
import { approvalScopesFor, evaluateApproval } from "@kasitek/runtime";
import { LocalRunExecutor } from "../../../packages/core/src/executor.js";
import { createEngineClientForTenant } from "../../../packages/core/src/engine-executor.js";
import { EngineSessionPort } from "../../../packages/core/src/engine-session.js";
import { FixedWindowRateLimiter, PgRateLimiter, type RateLimiter } from "../../../packages/core/src/rate-limit.js";
import { QuotaExceededError, checkQuota } from "../../../packages/core/src/quotas.js";
import { assertSafeToolUrl, redactSecrets } from "../../../packages/core/src/security.js";
import {
  createSpanId,
  createTraceId,
  createTraceparent,
  parseTraceparent,
  type ServerSpan,
  type ServerTracer,
} from "../../../packages/core/src/telemetry.js";
import {
  PgToolEffectStore,
  ToolEffectResolutionError,
  getToolEffect,
  listToolEffects,
  resolveToolEffect,
  toolEffectMetrics,
} from "../../../packages/core/src/tool-effects.js";
import { providerMetrics } from "../../../packages/core/src/resilience.js";
import { bindInlineToolsWithClient, bindToolsWithClient } from "../../../packages/core/src/app-bind.js";
import { cancelDescendantSessions } from "../../../packages/core/src/cancellation.js";
import {
  UiSessionService,
  parseCookies,
  safeTokenEqual,
  serializeSessionCookie,
  sessionCookieName,
} from "../../../packages/core/src/ui-auth.js";
import {
  ActivityStore,
  KnowledgeNoEvidenceError,
  KnowledgeQuotaError,
  createKnowledgeService,
  type CitationMode,
  type KnowledgeService,
  evaluateDocumentAccess,
  issueCitationGrant,
  verifyCitationGrant,
} from "../../../packages/core/src/knowledge/index.js";
import {
  McpClientRegistrationRequired,
  McpError,
  createMcpConnectionService,
  mcpToolMetrics,
  type McpConnectionInput,
  type McpConnectionPatch,
  type McpConnectionService,
} from "../../../packages/core/src/mcp/index.js";
import {
  MemoryControlPlaneError,
  createMemoryBinding,
  getMemoryBinding,
  listMemoryBindings,
  listMemoryCategories,
  listMemoryCategoryVersions,
  listMemoryStores,
  previewMemoryBinding,
  publishMemoryCategory,
  registerMemoryStore,
  testMemoryStore,
} from "../../../packages/core/src/memory/control-plane.js";
import {
  assertMemoryPermission,
  memoryActivityMetadata,
  type MemoryPermission,
} from "../../../packages/core/src/memory/auth.js";
import {
  correctMemoryRecord,
  createAgentsMemoryClientFactory,
  forgetMemoryRecord,
  inspectMemoryRecord,
  listMemoryActivity,
  listMemoryRecords,
  memoryDeletionStatus,
  recallMemoryRecords,
  rememberMemoryRecord,
  type MemorySubjectInput,
} from "../../../packages/core/src/memory/records.js";

export interface AppDependencies {
  db: Database;
  config: ServerConfig;
  modelFactory: ModelFactory;
  logger?: boolean;
  tracer?: ServerTracer;
  knowledge?: KnowledgeService;
  mcp?: McpConnectionService;
  approvalClassifier?: ApprovalClassifier;
  generateSessionTitles?: boolean;
  webSearch?: WebSearchService;
  /** Optional observer used by contract tests to inventory registered routes. */
  onRoute?: (route: { method: string | string[]; url: string }) => void;
  /** Plan 7: deterministic model factory for mock evaluation runs (defaults to built-in deterministic adapter). */
  evaluationMockModelFactory?: ModelFactory;
  /** Optional mailer override (tests or custom transports). Defaults to SMTP_URL or RESEND_API_KEY. */
  mailer?: Mailer;
  /** Optional fetch implementation for Cloud JWKS verification in isolated tests. */
  pairingFetch?: typeof fetch;
  /** Optional anonymous product telemetry client override. */
  productTelemetry?: ProductTelemetryClient;
}

interface AgentBody {
  name: string;
  config: AgentVersionConfig;
}

interface ToolBody {
  name: string;
  kind: ToolConfig["kind"];
  inputSchema: ToolConfig["inputSchema"];
  config?: Record<string, unknown>;
}

const toolSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  inputSchema: z.record(z.string(), z.unknown()),
  kind: z.enum(["echo", "http", "mcp", "custom"]).optional(),
  url: z.string().url().optional(),
  requiredGrants: z.array(z.string()).optional(),
  requiresApproval: z.boolean().optional(),
  timeoutMs: z.number().positive().optional(),
  secretRef: z.string().optional(),
  mcp: z.object({
    connectionId: z.string().trim().min(1, "MCP tools require a managed connection"),
    prefix: z.string().optional(),
    includeTools: z.array(z.string()).optional(),
    requiredGrants: z.array(z.string()).optional(),
    requiresApproval: z.boolean().optional(),
    retryPolicy: z.object({
      defaultMode: z.enum(["manual", "deduplicated", "read_only"]).optional(),
      tools: z.record(z.string(), z.enum(["manual", "deduplicated", "read_only"])).optional(),
      evidence: z.string().max(500).optional(),
    }).strict().optional(),
  }).strict().optional(),
}).passthrough().refine(tool => tool.kind !== "mcp" || !!tool.mcp, {
  message: "MCP tools require a managed connection",
});

const sessionPolicySchema = z.object({
  maxDepth: z.number().int().positive().optional(),
  maxFanOut: z.number().int().positive().optional(),
  maxConcurrentSessions: z.number().int().positive().optional(),
  maxHandoffs: z.number().int().positive().optional(),
  maxMessageBytes: z.number().int().positive().optional(),
  maxMailbox: z.number().int().positive().optional(),
  reserveRatio: z.number().min(0).max(1).optional(),
  reserveCapTokens: z.number().int().positive().optional(),
  delivery: z.enum(["next-turn", "interrupt", "manual"]).optional(),
  allowedAgentIds: z.array(z.string()).optional(),
}).optional();

const agentConfigSchema = z.object({
  instructions: z.string().min(1),
  tuning: z.string().optional(),
  builtinTools: z
    .array(z.enum(["system_health", "web_search", "web_fetch", "current_time", "calculate", "json_extract"]))
    .optional(),
  webSearchProvider: z.enum(["tavily", "brave", "exa"]).optional(),
  model: z.object({ model: z.string().min(1) }).passthrough(),
  sessionPolicy: sessionPolicySchema,
  tools: z.array(toolSchema).optional(),
  toolIds: z.array(z.string()).optional(),
  knowledgeBaseIds: z.array(z.string().min(1)).optional(),
  citationMode: z.enum(["none", "document", "link", "detailed"]).optional(),
  limits: z.record(z.string(), z.unknown()).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
  retrieval: z.record(z.string(), z.unknown()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  handoffs: z.array(z.object({ agentId: z.string().min(1), description: z.string().min(1) }).passthrough()).optional(),
  delegates: z.array(z.object({ agentId: z.string().min(1) }).passthrough()).optional(),
}).passthrough();

/**
 * Validate an explicit provider connection binding on an agent revision.
 * Optionally preselect the workspace default connection/model pair for new
 * drafts. Never infers a provider from the model name: unbound configs stay on
 * the legacy compatibility path.
 */
async function validateAgentModelBinding(
  exec: Executor,
  tenantId: string,
  config: AgentVersionConfig,
  options: { requireActive: boolean; autoBind?: boolean },
): Promise<AgentVersionConfig> {
  const rawConnectionId =
    typeof config.model?.connectionId === "string" ? config.model.connectionId : "";
  let connectionId = rawConnectionId.trim();
  let model = config.model;
  let changed = false;

  if (!connectionId && options.autoBind) {
    const modelName = typeof model.model === "string" ? model.model : "";
    const isDeterministic = modelName === "deterministic" || modelName === "scripted";
    if (!isDeterministic) {
      const binding = await getDefaultBindingRow(exec, tenantId);
      if (binding) {
        const connection = await getProviderConnectionRow(exec, tenantId, binding.connection_id);
        if (connection && connection.status === "active") {
          connectionId = connection.id;
          model = { ...model, connectionId: connection.id, model: binding.model };
          changed = true;
        }
      }
    }
  }

  if (!connectionId) return changed ? { ...config, model } : config;

  const connection = await getProviderConnectionRow(exec, tenantId, connectionId);
  if (!connection) {
    throw new ApiHttpError(
      400,
      "UNKNOWN_PROVIDER_CONNECTION",
      `provider connection "${connectionId}" was not found in this workspace. Select an available connection in the agent configuration.`,
      {
        fieldPath: "config.model.connectionId",
        retryable: false,
        details: { connectionId },
      },
    );
  }
  if (options.requireActive && connection.status !== "active") {
    throw new ApiHttpError(
      409,
      "CONNECTION_DISABLED",
      `provider connection "${connection.name}" is disabled. Re-enable it or select another connection before publishing or deploying.`,
      {
        fieldPath: "config.model.connectionId",
        retryable: false,
        details: { connectionId, connectionName: connection.name },
      },
    );
  }
  if (isManagedInferencePreset(connection.preset_id)) {
    const modelName = typeof model.model === "string" ? model.model.trim() : "";
    if (
      !isManagedInferenceModelAllowed(
        connection.preset_id,
        modelName,
        managedInferenceModelAllowlist(connection.base_url),
      )
    ) {
      throw new ApiHttpError(
        400,
        "MODEL_NOT_ALLOWED",
        "This model is not offered by Nexus Default for this workspace.",
        {
          fieldPath: "config.model.model",
          retryable: false,
          details: {
            connectionId,
            presetId: connection.preset_id,
            allowedModel: MANAGED_INFERENCE_MODEL,
          },
        },
      );
    }
  }
  const catalogue = cataloguePreset(connection.preset_id);
  if (catalogue?.capabilities.known) {
    const needsTools =
      (config.tools?.length ?? 0) > 0 ||
      (config.toolIds?.length ?? 0) > 0 ||
      (config.builtinTools?.length ?? 0) > 0 ||
      (config.delegates?.length ?? 0) > 0 ||
      (config.handoffs?.length ?? 0) > 0;
    if (
      model.structuredOutput === true &&
      catalogue.capabilities.supportsStructuredOutput === false
    ) {
      throw new ApiHttpError(
        400,
        "INCOMPATIBLE_MODEL",
        `provider connection "${connection.name}" (${catalogue.displayName}) does not support structured outputs.`,
        {
          fieldPath: "config.model.structuredOutput",
          retryable: false,
          details: { connectionId, presetId: catalogue.id, capability: "supportsStructuredOutput" },
        },
      );
    }
    if (needsTools && catalogue.capabilities.supportsTools === false) {
      throw new ApiHttpError(
        400,
        "INCOMPATIBLE_MODEL",
        `provider connection "${connection.name}" (${catalogue.displayName}) does not support tool calling required by this agent.`,
        {
          fieldPath: "config.tools",
          retryable: false,
          details: { connectionId, presetId: catalogue.id, capability: "supportsTools" },
        },
      );
    }
  }
  return changed ? { ...config, model } : config;
}

/**
 * Validate a per-session Live model override against the deployment's pinned
 * revision. Bound connections keep their exact connection ID, remain active
 * and tenant-scoped, and managed inference stays free-model only. Legacy
 * unbound deployments keep the existing compatibility path.
 */
async function validateDeploymentModelOverride(
  exec: Executor,
  tenantId: string,
  deploymentId: string,
  modelName: string | null | undefined,
): Promise<void> {
  if (!modelName) return;
  const deployment = await exec.one<{ config: AgentVersionConfig }>(
    `select av.config
     from deployments d
     join agent_versions av on av.id = d.version_id
     where d.id = $1 and d.tenant_id = $2`,
    [deploymentId, tenantId],
  );
  const config = deployment?.config;
  const connectionId = typeof config?.model?.connectionId === "string" ? config.model.connectionId.trim() : "";
  if (!config || !connectionId) return;
  await validateAgentModelBinding(
    exec,
    tenantId,
    { ...config, model: { ...config.model, model: modelName } },
    { requireActive: true },
  );
}

function applyUiSecurityHeaders(reply: FastifyReply): void {
  reply.header("cache-control", "no-store");
  reply.header(
    "content-security-policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  reply.header("x-content-type-options", "nosniff");
  reply.header("referrer-policy", "no-referrer");
  reply.header("x-frame-options", "DENY");
  reply.header("permissions-policy", "camera=(), microphone=(), geolocation=()");
}

function uiError(reply: FastifyReply, status: number, code: string, message: string): { error: { code: string; message: string; requestId: string } } {
  reply.code(status);
  return { error: { code, message, requestId: reply.request.id } };
}

function parseApiKeyExpiry(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const expiry = new Date(value);
  if (Number.isNaN(expiry.getTime()) || expiry.getTime() <= Date.now()) {
    throw new Error("expiresAt must be a future ISO timestamp");
  }
  return expiry;
}

function hashConfig(config: unknown): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

async function resolveAgentVersion(
  db: Database,
  tenantId: string,
  agentId: string,
  versionId?: string,
): Promise<{ id: string; config: AgentVersionConfig } | undefined> {
  if (versionId) {
    return db.one<{ id: string; config: AgentVersionConfig }>(
      `select av.id, av.config
       from agent_versions av join agents a on a.id = av.agent_id
       where av.id = $1 and av.agent_id = $2 and a.tenant_id = $3`,
      [versionId, agentId, tenantId],
    );
  }
  return db.one<{ id: string; config: AgentVersionConfig }>(
    `select av.id, av.config
     from agent_versions av join agents a on a.id = av.agent_id
     where a.tenant_id = $1 and av.agent_id = $2
     order by av.version desc limit 1`,
    [tenantId, agentId],
  );
}

async function agentKnowledgeFor(
  knowledge: KnowledgeService,
  tenantId: string,
  agentVersionId: string,
  config: AgentVersionConfig,
): Promise<{
  port?: import("@kasitek/runtime").KnowledgePort;
  retrieval?: import("@kasitek/runtime").RetrievalConfig;
  citationMode?: CitationMode;
}> {
  const attachment = await knowledge.agentKnowledgeConfig(tenantId, agentVersionId);
  const targets = [...attachment.targets];
  for (const kbId of config.knowledgeBaseIds ?? []) {
    if (!targets.some((target) => target.knowledgeBaseId === kbId)) {
      targets.push({ knowledgeBaseId: kbId });
    }
  }
  const citationMode = config.citationMode ?? attachment.citationMode;
  const retrieval = config.retrieval ?? attachment.retrieval;
  if (targets.length === 0) {
    return {
      ...(retrieval ? { retrieval } : {}),
      ...(citationMode ? { citationMode } : {}),
    };
  }
  return {
    port: knowledge.knowledgePort(tenantId, targets, { citationMode }),
    ...(retrieval ? { retrieval } : {}),
    ...(citationMode ? { citationMode } : {}),
  };
}

function knowledgeError(
  reply: FastifyReply,
  error: unknown,
): { error: { code: string; message: string } } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof KnowledgeQuotaError) {
    reply.code(429);
    return { error: { code: error.code, message } };
  }
  if (error instanceof KnowledgeNoEvidenceError) {
    reply.code(422);
    return { error: { code: "NO_EVIDENCE", message } };
  }
  if (/not found|no longer exists/i.test(message)) {
    reply.code(404);
    return { error: { code: "NOT_FOUND", message } };
  }
  if (
    /required|invalid|unsupported|checksum|expired|incomplete|cancelled|exceeds|must be|empty|not pending/i.test(
      message,
    )
  ) {
    reply.code(400);
    return { error: { code: "INVALID_KNOWLEDGE_REQUEST", message } };
  }
  reply.code(500);
  return { error: { code: "KNOWLEDGE_ERROR", message } };
}

function memoryControlError(
  reply: FastifyReply,
  error: unknown,
): { error: { code: string; message: string; details?: unknown } } {
  if (error instanceof MemoryControlPlaneError) {
    reply.code(error.status);
    return {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    };
  }
  throw error;
}

function mcpError(
  reply: FastifyReply,
  error: unknown,
): { error: { code: string; message: string; details?: unknown } } {
  if (error instanceof McpClientRegistrationRequired) {
    reply.code(409);
    return {
      error: {
        code: error.code,
        message: error.message,
        ...(error.discovered ? { details: error.discovered } : {}),
      },
    };
  }
  if (error instanceof McpError) {
    reply.code(error.statusCode);
    return { error: { code: error.code, message: error.message } };
  }
  const message = error instanceof Error ? error.message : String(error);
  reply.code(502);
  return { error: { code: "MCP_ERROR", message } };
}

async function audit(
  db: { query: (text: string, values?: unknown[]) => Promise<unknown> },
  auth: { tenantId: string; principalId: string },
  action: string,
  resourceType: string,
  resourceId?: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await db.query(
    `insert into audit_log(tenant_id, principal_id, action, resource_type, resource_id, metadata)
     values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [auth.tenantId, auth.principalId, action, resourceType, resourceId ?? null, JSON.stringify(metadata)],
  );
}

const EMBEDDED_ROUTE_ALLOWLIST: Array<{ method: string; pattern: RegExp }> = [
  { method: "GET", pattern: /^\/v1\/sessions$/ },
  { method: "POST", pattern: /^\/v1\/sessions$/ },
  { method: "GET", pattern: /^\/v1\/sessions\/[^/]+$/ },
  { method: "POST", pattern: /^\/v1\/sessions\/[^/]+\/messages$/ },
  { method: "GET", pattern: /^\/v1\/sessions\/[^/]+\/transcript$/ },
  { method: "GET", pattern: /^\/v1\/sessions\/[^/]+\/activity$/ },
  { method: "GET", pattern: /^\/v1\/sessions\/[^/]+\/events\/stream$/ },
  { method: "GET", pattern: /^\/v1\/auth\/me$/ },
  { method: "POST", pattern: /^\/v1\/frontend-tools\/registrations$/ },
  { method: "GET", pattern: /^\/v1\/frontend-tools\/registrations$/ },
  { method: "POST", pattern: /^\/v1\/frontend-tools\/invocations\/[^/]+\/ack$/ },
  { method: "POST", pattern: /^\/v1\/frontend-tools\/invocations\/[^/]+\/result$/ },
  { method: "GET", pattern: /^\/v1\/frontend-tools\/state$/ },
  { method: "PUT", pattern: /^\/v1\/frontend-tools\/state$/ },
  { method: "GET", pattern: /^\/v1\/interactions\/pending$/ },
  { method: "GET", pattern: /^\/v1\/interactions\/[^/]+$/ },
  { method: "POST", pattern: /^\/v1\/interactions\/[^/]+\/respond$/ },
  { method: "GET", pattern: /^\/v1\/evaluations\/runs$/ },
  { method: "GET", pattern: /^\/v1\/evaluations\/runs\/[^/]+$/ },
  { method: "GET", pattern: /^\/v1\/evaluations\/runs\/[^/]+\/trials$/ },
  { method: "GET", pattern: /^\/v1\/evaluations\/runs\/[^/]+\/trials\/[^/]+$/ },
  { method: "GET", pattern: /^\/v1\/evaluations\/runs\/[^/]+\/evidence$/ },
  { method: "GET", pattern: /^\/v1\/evaluations\/runs\/[^/]+\/events\/stream$/ },
];

/**
 * Browser-session token enforcement (AGT-26): origin must be allowlisted,
 * only interaction routes are reachable, and session creation/access stays
 * bound to the token's deployment. Returns a denial or null.
 */
async function embeddedRequestDenial(
  request: FastifyRequest,
  auth: AuthContext,
): Promise<{ code: string; message: string } | null> {
  const embedded = auth.embedded!;
  const origin = request.headers.origin;
  if (origin && !embedded.allowedOrigins.includes(origin)) {
    return { code: "EMBEDDED_ORIGIN_DENIED", message: "origin is not allowed for this browser session" };
  }
  const pathname = request.url.split("?")[0]!;
  const allowed = EMBEDDED_ROUTE_ALLOWLIST.some(
    (entry) => entry.method === request.method && entry.pattern.test(pathname),
  );
  if (!allowed) {
    return { code: "EMBEDDED_TOKEN_FORBIDDEN", message: "browser session tokens cannot access management routes" };
  }
  if (request.method === "POST" && pathname === "/v1/sessions") {
    const body = (request.body ?? {}) as { deploymentId?: unknown; agentId?: unknown };
    if (typeof body.deploymentId === "string" && body.deploymentId !== embedded.deploymentId) {
      return { code: "EMBEDDED_DEPLOYMENT_MISMATCH", message: "browser session is bound to a different deployment" };
    }
    if (typeof body.agentId === "string" && body.agentId !== embedded.agentId) {
      return { code: "EMBEDDED_DEPLOYMENT_MISMATCH", message: "browser session is bound to a different agent" };
    }
    if (!body.deploymentId && !body.agentId) {
      request.body = { ...body, deploymentId: embedded.deploymentId };
    }
  }
  const sessionMatch = pathname.match(/^\/v1\/sessions\/([^/]+)/);
  if (sessionMatch) {
    const db = (request.server as unknown as { db: Database }).db;
    const row = await db.one<{ deployment_id: string | null }>(
      `select deployment_id from sessions where session_id = $1 and tenant_id = $2`,
      [sessionMatch[1], auth.tenantId],
    );
    if (row && row.deployment_id && row.deployment_id !== embedded.deploymentId) {
      return { code: "EMBEDDED_DEPLOYMENT_MISMATCH", message: "browser session is bound to a different deployment" };
    }
  }
  return null;
}

async function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply,
  config?: ServerConfig,
  pairingFetch?: typeof fetch,
): Promise<void> {
  const server = request.server as unknown as { db: Database };
  const dpopHeader = request.headers.dpop;
  const dpop = Array.isArray(dpopHeader) ? dpopHeader[0] : dpopHeader;
  const pathname = request.url.split("?")[0] ?? request.url;
  const paired = config
    ? await authenticatePairedRequest(server.db, config, {
        authorization: request.headers.authorization,
        dpop,
        method: request.method,
        path: pathname,
        ...(pairingFetch ? { fetchImpl: pairingFetch } : {}),
      })
    : null;
  const auth =
    paired ??
    (await authenticate(server.db, request.headers.authorization));
  if (!auth) {
    reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "A valid bearer API key is required", requestId: request.id } });
    return;
  }
  request.auth = auth;
  if (auth.paired) {
    assertPairedRoutePermission(auth, request.method, request.routeOptions.url ?? pathname);
  }
  if (auth.embedded) {
    const denial = await embeddedRequestDenial(request, auth);
    if (denial) {
      reply.code(403).send({
        error: { code: denial.code, message: denial.message, requestId: request.id },
      });
      return;
    }
  }
}

async function sessionHandle(
  deps: AppDependencies & { knowledge: KnowledgeService },
  auth: { tenantId: string; principalId: string; grants: readonly string[]; role: "admin" | "user" },
  sessionId: string,
) {
  const row = await deps.db.one<{
    descriptor: AgentSessionDescriptor;
    root_session_id: string | null;
  }>(
    `select descriptor, root_session_id from sessions where session_id = $1 and tenant_id = $2`,
    [sessionId, auth.tenantId],
  );
  if (!row) return undefined;
  const pinned = await deps.db.one<{ id: string; config: AgentVersionConfig }>(
    `select av.id, av.config
     from sessions s
     join deployments d on d.id = s.deployment_id and d.tenant_id = s.tenant_id
     join agent_versions av on av.id = d.version_id
     where s.session_id = $1 and s.tenant_id = $2`,
    [sessionId, auth.tenantId],
  );
  const version =
    pinned ??
    (await deps.db.one<{ id: string; config: AgentVersionConfig }>(
      `select av.id, av.config from agent_versions av join agents a on a.id = av.agent_id
       where a.tenant_id = $1 and av.agent_id = $2 and av.published = true
       order by av.version desc limit 1`,
      [auth.tenantId, row.descriptor.agentId],
    ));
  if (!version) return undefined;
  const store = new PgAgentSessionStore(deps.db, auth.tenantId);
  if (deps.config.executionMode === "engine") {
    const port = new EngineSessionPort(
      deps.db,
      createEngineClientForTenant(deps.config, auth.tenantId),
      {
        tenantId: auth.tenantId,
        rootSessionId: row.root_session_id ?? sessionId,
      },
    );
    const handle = await port.attach(sessionId);
    return { handle, store, descriptor: row.descriptor, sessionId };
  }
  const model = await deps.modelFactory(version.config, auth.tenantId);
  const agentKnowledge = await agentKnowledgeFor(
    deps.knowledge,
    auth.tenantId,
    version.id,
    version.config,
  );
  const sessionPolicy = await resolveApprovalPolicy(deps.db, auth.tenantId, {
    agentId: row.descriptor.agentId,
    sessionId: row.root_session_id ?? sessionId,
  });
  const agent = buildAgentDefinition(
    row.descriptor.agentId,
    withApprovalPolicy(version.config, sessionPolicy),
    version.config.tools ?? [],
    [],
    undefined,
    new PgToolEffectStore(deps.db, auth.tenantId, { owner: sessionId }),
    {
      ...(agentKnowledge.port ? { knowledge: agentKnowledge.port } : {}),
      ...(agentKnowledge.retrieval ? { retrieval: agentKnowledge.retrieval } : {}),
      ...(agentKnowledge.citationMode ? { citationMode: agentKnowledge.citationMode } : {}),
      ...(deps.webSearch
        ? { webSearch: deps.webSearch, tenantId: auth.tenantId }
        : {}),
    },
    [],
    version.config.contextPolicy,
  );
  const port = createSessionPort({
    model,
    agents: { [row.descriptor.agentId]: agent },
    store,
    tenantId: auth.tenantId,
    principalId: auth.principalId,
    grants: auth.grants,
    ...(version.config.sessionPolicy ? { policy: version.config.sessionPolicy } : {}),
    ...(agentKnowledge.port ? { knowledge: agentKnowledge.port } : {}),
  });
  const handle = await port.attach(sessionId);
  return { handle, store, descriptor: row.descriptor, sessionId };
}

function idempotencyKey(request: FastifyRequest): string | undefined {
  const value = request.headers["idempotency-key"];
  return typeof value === "string" ? value : Array.isArray(value) ? value[0] : undefined;
}

function normalizeModel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return undefined;
  const model = value.trim();
  if (!model || model.length > 200) return undefined;
  return model;
}

function sessionMessage(sessionId: string, agentId: string, content: string, type: AgentMessage["type"] = "message"): AgentMessage {
  return {
    id: crypto.randomUUID(),
    sessionId,
    from: { sessionId, agentId: "parent", kind: "agent" },
    to: { sessionId, agentId, kind: "agent" },
    type,
    content,
    createdAtMs: Date.now(),
  };
}

export function buildApp(deps: AppDependencies): FastifyInstance {
  const configuredUiSecret = deps.config.ui?.sessionSecret;
  if (
    process.env.NODE_ENV === "production" &&
    (!configuredUiSecret || configuredUiSecret === "dev-ui-session-secret-change-me")
  ) {
    throw new Error("UI_SESSION_SECRET (32+ characters) is required in production");
  }
  const app = Fastify({
    // Approval IDs include two run UUIDs and a provider-generated tool call ID.
    routerOptions: { maxParamLength: 512 },
    logger: deps.logger ?? false,
    bodyLimit: 1024 * 1024,
    genReqId: (rawRequest) => {
      const header = rawRequest.headers["x-request-id"];
      const value = Array.isArray(header) ? header[0] : header;
      return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : randomUUID();
    },
  });
  if (deps.onRoute) {
    const observe = deps.onRoute;
    app.addHook("onRoute", (route) => {
      observe({ method: route.method, url: route.url });
    });
  }
  const knowledge =
    deps.knowledge ??
    createKnowledgeService(deps.db, deps.config, { workerId: deps.config.workerId });
  const mcp =
    deps.mcp ??
    createMcpConnectionService(deps.db, deps.config, {
      ...(deps.tracer ? { tracer: deps.tracer } : {}),
    });
  const allowedCorsOrigins = new Set(deps.config.corsAllowedOrigins ?? []);
  const sseCorsHeaders = (request: FastifyRequest): Record<string, string> => {
    const origin = request.headers.origin;
    if (!origin || !allowedCorsOrigins.has(origin)) return {};
    return { "access-control-allow-origin": origin, vary: "Origin" };
  };
  const pairingCorsPaths = new Set(["/v1/pairing/capabilities", "/v1/pairing/enroll/activate"]);
  const hasPairingCloudOrigin = async (origin: string): Promise<boolean> => {
    let normalized: string;
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
      normalized = parsed.origin;
    } catch {
      return false;
    }
    const found = await deps.db
      .one<{ ok: number }>(
        `select 1 as ok from nexus_pairings where cloud_issuer = $1 and status in ('pending', 'active') limit 1`,
        [normalized],
      )
      .catch(() => undefined);
    return Boolean(found);
  };
  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (!origin) return;
    const requestPath = request.url.split("?")[0] ?? request.url;
    const isConfiguredCors = allowedCorsOrigins.has(origin);
    let allowOrigin = isConfiguredCors;
    let isPairingCorsOnly = false;
    if (!allowOrigin && pairingCorsPaths.has(requestPath)) {
      if (isLoopbackOrigin(origin) || (await hasPairingCloudOrigin(origin))) {
        allowOrigin = true;
        isPairingCorsOnly = true;
      }
    }
    if (!allowOrigin) return;
    reply.header("access-control-allow-origin", origin);
    reply.header("vary", "Origin");
    if (request.method === "OPTIONS" && request.headers["access-control-request-method"]) {
      reply.header(
        "access-control-allow-methods",
        isPairingCorsOnly
          ? requestPath === "/v1/pairing/capabilities"
            ? "GET, OPTIONS"
            : "POST, OPTIONS"
          : "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD",
      );
      reply.header(
        "access-control-allow-headers",
        isPairingCorsOnly
          ? "authorization, dpop, content-type, accept"
          : "authorization, dpop, content-type, accept, x-project-id, x-environment-id, x-workspace-tenant-id, if-match, idempotency-key, last-event-id, x-csrf-token, x-requested-with",
      );
      reply.header("access-control-max-age", "600");
      reply.code(204).send();
    }
  });
  const activity = new ActivityStore(deps.db);
  const runActivity = new RunActivityStore(deps.db);
  const memoryClients = createAgentsMemoryClientFactory(deps.db);
  app.addHook("onClose", async () => {
    await memoryClients.close();
  });
  app.addContentTypeParser(
    ["application/octet-stream", "application/pdf"],
    {
      parseAs: "buffer",
      bodyLimit: deps.config.knowledge?.maxFileBytes ?? 104_857_600,
    },
    (_request, body, done) => {
      done(null, body);
    },
  );
  app.server.requestTimeout = deps.config.requestTimeoutMs ?? 30_000;
  app.server.headersTimeout = deps.config.requestTimeoutMs ?? 30_000;
  app.server.timeout = deps.config.requestTimeoutMs ?? 30_000;
  app.server.maxRequestsPerSocket = deps.config.maxRequestsPerSocket ?? 1_000;
  const productTelemetry =
    deps.productTelemetry ??
    new ProductTelemetryClient({
      product: "agent-server",
      version: deps.config.serverVersion ?? "0.1.0",
      deployment: detectTelemetryDeployment(process.env, "self-hosted"),
      env: process.env,
    });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiHttpError) {
      reply.code(error.statusCode).send(apiErrorResponse(reply, error));
      return;
    }
    if (error instanceof PairingError) {
      reply.code(error.statusCode).send({
        error: { code: error.code, message: error.message, requestId: request.id },
      });
      return;
    }
    if (error instanceof HttpConnectionError) {
      reply.code(error.statusCode).send({
        error: {
          code: error.code,
          message: redactSecrets(error.message),
          ...(error.fieldPath ? { fieldPath: error.fieldPath } : {}),
          retryable: false,
          requestId: request.id,
        },
      });
      return;
    }
    if (error instanceof ProviderError) {
      reply.code(error.httpStatus).send({
        error: {
          code: error.code,
          message: redactSecrets(error.message),
          details: error.details,
          retryable: error.retryable,
          requestId: request.id,
        },
      });
      return;
    }
    request.log.error({ error: redactSecrets(error instanceof Error ? error.message : String(error)) }, "request failed");
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode === 413) {
      reply.code(413).send({
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body exceeds the configured limit",
          requestId: request.id,
        },
      });
      return;
    }
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      reply.code(statusCode).send({
        error: {
          code: "REQUEST_ERROR",
          message: redactSecrets(error instanceof Error ? error.message : String(error)),
          requestId: request.id,
        },
      });
      return;
    }
    void productTelemetry.emit("error.unhandled", {
      errorCode: "internal",
      errorStage: "unknown",
      success: false,
      ...sanitizeTelemetryError(error),
    });
    reply.code(500).send({
      error: {
        code: "INTERNAL_ERROR",
        message:
          process.env.NODE_ENV === "production"
            ? "Internal server error"
            : redactSecrets(error instanceof Error ? error.message : String(error)),
        requestId: request.id,
      },
    });
  });
  // Uniform envelope normalization: stamp requestId into any JSON error
  // envelope that lacks one (route-level { error: { code, message } }
  // returns, uiError, auth shortcuts), so every API error carries all of
  // code + message + requestId. Non-JSON payloads (SSE, assets) untouched.
  app.addHook("onSend", (request, reply, payload, done) => {
    try {
      const contentType = String(reply.getHeader("content-type") ?? "");
      if (typeof payload === "string" && contentType.includes("application/json")) {
        const parsed = JSON.parse(payload) as { error?: { code?: unknown; requestId?: unknown } };
        if (
          parsed &&
          typeof parsed === "object" &&
          parsed.error &&
          typeof parsed.error === "object" &&
          typeof parsed.error.code === "string" &&
          parsed.error.requestId === undefined
        ) {
          parsed.error.requestId = request.id;
          done(null, JSON.stringify(parsed));
          return;
        }
      }
    } catch {
      // Fall through with the original payload.
    }
    done();
  });

  // Uniform envelope for unmatched routes (Fastify's default 404 is not
  // shaped like our other errors). The server is headless: old management
  // URLs return JSON 404 and never serve an SPA or redirect to the cloud.
  app.setNotFoundHandler(async (request, reply) => {
    reply.code(404).send({
      error: {
        code: "NOT_FOUND",
        message: `Route ${request.method} ${request.url} not found`,
        requestId: request.id,
      },
    });
  });
  (app as unknown as { db: Database }).db = deps.db;
  (app as unknown as { knowledge: KnowledgeService }).knowledge = knowledge;
  (app as unknown as { mcp: McpConnectionService }).mcp = mcp;
  const webSearch =
    deps.webSearch ?? new WebSearchService(deps.db, secretsKeyFor(deps.config));
  const executor = new LocalRunExecutor({
    db: deps.db,
    config: deps.config,
    modelFactory: deps.modelFactory,
    ...(deps.tracer ? { tracer: deps.tracer } : {}),
    ...(deps.config.runSource ? { runSource: deps.config.runSource } : {}),
    knowledge,
    mcp,
    memoryClients,
    ...(deps.approvalClassifier ? { approvalClassifier: deps.approvalClassifier } : {}),
    ...(deps.generateSessionTitles ? { generateSessionTitles: true } : {}),
    productTelemetry,
    webSearch,
    logger: app.log,
  });
  if (deps.config.evaluationWorkerInline !== false && !outboundEffectsDisabled(deps.config)) {
    void resumeInterruptedEvaluationRuns(deps.db)
      .then((ids) => {
        for (const id of ids) if (deps.config.evaluationWorkerInline !== false && !outboundEffectsDisabled(deps.config)) void runEvaluationWorker(id);
      })
      .catch(() => undefined);
  }
  const limiter: RateLimiter =
    (deps.config.rateLimitStore ?? "memory") === "postgres"
      ? new PgRateLimiter(deps.db)
      : new FixedWindowRateLimiter();
  const uiLoginLimiter = new FixedWindowRateLimiter();
  const mailer =
    deps.mailer ??
    (deps.config.smtpUrl
      ? createSmtpMailer({
          smtpUrl: deps.config.smtpUrl,
          ...(deps.config.mailFrom ? { from: deps.config.mailFrom } : {}),
        })
      : deps.config.resendApiKey
        ? createResendMailer({
            apiKey: deps.config.resendApiKey,
            ...(deps.config.mailFrom ? { from: deps.config.mailFrom } : {}),
          })
        : undefined);
  const passwordResetEnabled = Boolean(
    mailer || deps.config.passwordResetDebugReturnLink,
  );
  const approvalDecisionLimiter = new FixedWindowRateLimiter();
  const maxConcurrentRequests = deps.config.maxConcurrentRequests ?? 200;
  let activeRequests = 0;
  const metrics = {
    requests: 0,
    errors: 0,
    durationMs: 0,
    sseConnections: 0,
    rateLimited: 0,
    quotaRejected: 0,
    busy: 0,
  };
  const requestSpans = new WeakMap<object, ServerSpan>();
  const annotateRequest = (request: FastifyRequest, key: string, value: string): void => {
    requestSpans.get(request)?.setAttribute(key, value);
  };
  app.addHook("onRequest", async (request, reply) => {
    metrics.requests += 1;
    reply.header("x-request-id", request.id);
    if (activeRequests >= maxConcurrentRequests) {
      metrics.busy += 1;
      reply.code(503).send({
        error: { code: "SERVER_BUSY", message: "Too many concurrent requests" },
      });
      return;
    }
    activeRequests += 1;
    (request as unknown as { activeCounted?: boolean }).activeCounted = true;
    const incoming = typeof request.headers.traceparent === "string"
      ? parseTraceparent(request.headers.traceparent)
      : undefined;
    const traceId = incoming?.traceId ?? createTraceId();
    const span = deps.tracer?.startSpan(
      "http.request",
      { method: request.method, url: request.url },
      { traceId, ...(incoming?.parentSpanId ? { parentSpanId: incoming.parentSpanId } : {}) },
    );
    request.headers.traceparent = createTraceparent(traceId, span?.spanId ?? createSpanId());
    if (span) requestSpans.set(request, span);
  });
  app.addHook("onResponse", async (request, reply) => {
    if ((request as unknown as { activeCounted?: boolean }).activeCounted) {
      activeRequests = Math.max(0, activeRequests - 1);
    }
    metrics.durationMs += reply.elapsedTime;
    if (reply.statusCode >= 400) metrics.errors += 1;
    const span = requestSpans.get(request);
    if (span) {
      span.setAttribute("http.status_code", reply.statusCode);
      span.end();
      requestSpans.delete(request);
    }
  });

  const uiSessions = new UiSessionService(deps.db, {
    secret: configuredUiSecret ?? "dev-ui-session-secret-change-me",
    ttlSeconds: deps.config.ui?.sessionTtlSeconds ?? 28_800,
  });
  const cursorCodec = new CursorCodec(secretsKeyFor(deps.config));
  const auditScoped = async (
    executor: { query: (text: string, values?: unknown[]) => Promise<unknown> },
    auth: { tenantId: string; principalId: string },
    scope: ResolvedScope,
    action: string,
    resourceType: string,
    resourceId?: string,
    metadata: Record<string, unknown> = {},
  ): Promise<void> => {
    await audit(
      executor,
      scope.via === "operator-grant"
        ? { tenantId: scope.tenantId, principalId: auth.principalId }
        : auth,
      action,
      resourceType,
      resourceId,
      {
        ...metadata,
        ...(scope.via === "operator-grant"
          ? { actorTenantId: auth.tenantId, actorPrincipalId: auth.principalId, operatorGrantIds: scope.grantIds }
          : {}),
      },
    );
  };
  const isoOrNullValue = (value: unknown): string | null =>
    value instanceof Date ? value.toISOString() : typeof value === "string" ? value : value ? String(value) : null;

  const serializeChatSession = (
    row: Record<string, any>,
    extras: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    ...row,
    id: row.id ?? row.session_id,
    sessionId: row.session_id,
    agentId: row.active_agent_id ?? row.agent_id ?? null,
    activeAgentId: row.active_agent_id ?? row.agent_id ?? null,
    kind: row.kind ?? null,
    visibility: row.visibility ?? null,
    deploymentId: row.deployment_id ?? null,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    mode: row.mode ?? "live",
    title: row.title ?? null,
    titleManual: row.title_manual === true,
    titlePending:
      deps.generateSessionTitles === true &&
      (row.kind === "root" || row.kind === "fork") &&
      row.title_manual !== true &&
      !row.auto_title_at &&
      !row.deleted_at,
    archivedAt: isoOrNullValue(row.archived_at),
    deletedAt: isoOrNullValue(row.deleted_at),
    revision: Number(row.revision ?? 1),
    lastActivityAt: isoOrNullValue(row.last_activity_at ?? row.updated_at),
    createdAt: isoOrNullValue(row.created_at),
    updatedAt: isoOrNullValue(row.updated_at),
    ownerKind: row.owner_kind ?? null,
    origin: row.origin ?? "api",
    draftId: row.draft_id ?? null,
    draftRevision: row.draft_revision ?? null,
    draftConfigHash: row.draft_config_hash ?? null,
    deploymentPinned: row.deployment_pinned === true,
    model: row.model ?? null,
    modelConnectionId: row.model_connection_id ?? null,
    runState: row.latest_run_status ?? row.run_state ?? null,
    latestRunStatus: row.latest_run_status ?? row.run_state ?? null,
    ...extras,
  });

  /**
   * Chat header/version metadata. An unpinned Live chat reports the active
   * pointer target as the version its next message will use; a pinned chat
   * reports its fixed deployment. Draft chats report no deployment.
   */
  const chatDeploymentExtras = (row: Record<string, any>): Record<string, unknown> => {
    if ((row.mode ?? "live") === "draft") {
      return {
        deploymentPinned: false,
        deploymentVersion: null,
        activeDeploymentId: null,
        activeVersion: null,
        effectiveDeploymentId: null,
        effectiveVersion: null,
        versionSource: "draft",
      };
    }
    const pinned = row.deployment_pinned === true;
    const sessionDeploymentId = row.session_deployment_id ?? row.deployment_id ?? null;
    const sessionVersion = row.session_deployment_version ?? null;
    const activeDeploymentId = row.active_deployment_id ?? null;
    const activeVersion = row.active_deployment_version ?? null;
    const effectiveDeploymentId = pinned
      ? sessionDeploymentId
      : activeDeploymentId ?? sessionDeploymentId;
    const effectiveVersion = pinned ? sessionVersion : activeVersion ?? sessionVersion;
    return {
      deploymentPinned: pinned,
      deploymentVersion:
        sessionVersion === null || sessionVersion === undefined ? null : Number(sessionVersion),
      activeDeploymentId,
      activeVersion: activeVersion === null || activeVersion === undefined ? null : Number(activeVersion),
      effectiveDeploymentId,
      effectiveVersion:
        effectiveVersion === null || effectiveVersion === undefined ? null : Number(effectiveVersion),
      versionSource: pinned ? "pinned" : activeDeploymentId || sessionDeploymentId ? "active" : "pinned",
    };
  };

  /**
   * Resolve a session for a verified chat owner. Root/fork sessions require a
   * matching stable owner; child/internal sessions inherit the owner of their
   * root. Missing, deleted and foreign sessions are indistinguishable (404).
   */
  const resolveOwnedSessionRow = async (
    auth: Pick<AuthContext, "tenantId" | "principalId"> & Partial<Pick<AuthContext, "embedded" | "paired" | "role">>,
    sessionId: string,
    options: { allowDeleted?: boolean; allowAdminRead?: boolean } = {},
  ): Promise<Record<string, any> | undefined> => {
    const adminRead = options.allowAdminRead === true && auth.role === "admin";
    const owner = chatOwnerForAuth(auth);
    const row = await deps.db.one<Record<string, any>>(
      `select s.* from sessions s
       where s.session_id = $1 and s.tenant_id = $2
         and ($3::boolean or s.deleted_at is null)`,
      [sessionId, auth.tenantId, options.allowDeleted === true],
    );
    if (!row) return undefined;
    const embeddedDeploymentMatch = (candidate: Record<string, any>): boolean =>
      Boolean(
        auth.embedded &&
          candidate.origin !== "embedded" &&
          candidate.deployment_id === auth.embedded.deploymentId &&
          candidate.active_agent_id === auth.embedded.agentId,
      );
    if (row.kind === "root" || row.kind === "fork") {
      if (
        !adminRead &&
        row.owner_principal_id !== owner.ownerPrincipalId &&
        !embeddedDeploymentMatch(row)
      ) return undefined;
      return row;
    }
    const rootId = row.root_session_id ?? row.parent_session_id ?? row.session_id;
    const root = await deps.db.one<Record<string, any>>(
      `select * from sessions
       where session_id = $1 and tenant_id = $2
         and ($3::boolean or deleted_at is null)`,
      [rootId, auth.tenantId, options.allowDeleted === true],
    );
    if (
      !root ||
      (!adminRead &&
        root.owner_principal_id !== owner.ownerPrincipalId &&
        !embeddedDeploymentMatch(root))
    ) return undefined;
    return { ...row, root_row: root, owner_principal_id: root.owner_principal_id };
  };

  const resolveOwnedRun = async (
    auth: Pick<AuthContext, "tenantId" | "principalId" | "role" | "embedded" | "paired">,
    runId: string,
    options: { allowAdminRead?: boolean } = {},
  ): Promise<{ run: RunRow; session: Record<string, any> } | undefined> => {
    const run = await deps.db.one<RunRow>(
      `select * from runs where id = $1 and tenant_id = $2`,
      [runId, auth.tenantId],
    );
    if (!run) return undefined;
    const session = await resolveOwnedSessionRow(auth, run.session_id, {
      allowAdminRead: options.allowAdminRead === true,
    });
    if (!session) return undefined;
    return { run, session };
  };

  /**
   * Activity and legacy UI streams allow filtering by an unknown runId (they
   * return an empty stream/list for historical clients), but must hide runs
   * that exist and belong to another owner or a deleted chat.
   */
  const activityRunDenied = async (
    auth: Pick<AuthContext, "tenantId" | "principalId" | "role" | "embedded" | "paired">,
    runId: string,
  ): Promise<boolean> => {
    const run = await deps.db.one<{ session_id: string }>(
      `select session_id from runs where id = $1 and tenant_id = $2`,
      [runId, auth.tenantId],
    );
    if (!run) return false;
    return !(await resolveOwnedSessionRow(auth, run.session_id));
  };

  const ownedSessionTreeIdsSql = (tenantParam: number, ownerParam: number): string =>
    `select owned_root.session_id from sessions owned_root
       where owned_root.tenant_id = $${tenantParam}
         and owned_root.owner_principal_id = $${ownerParam}
         and owned_root.deleted_at is null
         and owned_root.kind in ('root', 'fork')
     union
     select owned_child.session_id from sessions owned_child
       join sessions owned_parent
         on owned_parent.session_id = coalesce(owned_child.root_session_id, owned_child.parent_session_id)
        and owned_parent.tenant_id = owned_child.tenant_id
       where owned_child.tenant_id = $${tenantParam}
         and owned_parent.owner_principal_id = $${ownerParam}
         and owned_child.deleted_at is null
         and owned_parent.deleted_at is null`;

  const scopedCursorBinding = (
    auth: { tenantId: string; principalId: string },
    environmentId: string | null,
    filters: unknown,
    accessIds: readonly string[] = [],
  ) => ({
    tenantId: auth.tenantId,
    principalId: auth.principalId,
    environmentId,
    filterHash: sha256Json({ filters, accessIds: [...accessIds].sort() }),
  });
  const serializeTemplateReference = (row: Record<string, unknown>) => ({
    id: row.id,
    sourceTenantId: row.source_tenant_id,
    sourceAgentId: row.source_agent_id,
    targetTenantId: row.target_tenant_id,
    targetProjectId: row.target_project_id ?? null,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    revokedAt: row.revoked_at instanceof Date ? row.revoked_at.toISOString() : row.revoked_at ?? null,
    revokedByPrincipalId: row.revoked_by_principal_id ?? null,
    revision: Number(row.revision),
    readOnly: true,
  });
  const serializeApplication = (row: Record<string, unknown>) => ({
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    version: row.version,
    digest: row.digest,
    manifest: row.manifest,
    enabled: !row.disabled_at,
    disabledAt: row.disabled_at instanceof Date ? row.disabled_at.toISOString() : row.disabled_at ?? null,
    revision: Number(row.revision),
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  });
  const serializeAgentDraft = (row: Record<string, unknown>) => ({
    id: row.id,
    tenantId: row.tenant_id,
    agentId: row.agent_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    config: row.config,
    configHash: row.config_hash,
    baseVersionId: row.base_version_id ?? null,
    baseVersion: row.base_version ?? null,
    revision: Number(row.revision),
    archivedAt: row.archived_at instanceof Date ? row.archived_at.toISOString() : row.archived_at ?? null,
    publishedVersionId: row.published_version_id ?? null,
    publishedAt: row.published_at instanceof Date ? row.published_at.toISOString() : row.published_at ?? null,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  });
  const uiSecureCookies = deps.config.ui?.secureCookies ?? false;
  const resolveUiOrBearerAuth = async (
    request: FastifyRequest,
  ): Promise<AuthContext | null> => {
    const token = parseCookies(request.headers.cookie)[sessionCookieName()];
    const session = token ? await uiSessions.verify(token) : undefined;
    if (session) {
      return {
        tenantId: session.tenantId,
        principalId: session.principalId,
        role: session.role,
        grants: session.grants,
      };
    }
    const dpopHeader = request.headers.dpop;
    const pathname = request.url.split("?")[0] ?? request.url;
    const paired = await authenticatePairedRequest(deps.db, deps.config, {
      authorization: request.headers.authorization,
      dpop: Array.isArray(dpopHeader) ? dpopHeader[0] : dpopHeader,
      method: request.method,
      path: pathname,
      ...(deps.pairingFetch ? { fetchImpl: deps.pairingFetch } : {}),
    });
    if (paired) {
      assertPairedRoutePermission(paired, request.method, request.routeOptions.url ?? pathname);
      return paired;
    }
    const auth = await authenticate(deps.db, request.headers.authorization);
    if (!auth) return null;
    return auth;
  };
  const sessionPayload = (
    session: { csrfToken: string; expiresAt: Date },
    auth: {
      tenantId: string;
      principalId: string;
      role: "admin" | "user";
      grants?: readonly string[];
      restrictedProjectId?: string | null;
    },
    account?: { email: string; display_name: string | null },
  ) => ({
    authenticated: true,
    tenantId: auth.tenantId,
    principalId: auth.principalId,
    role: auth.role,
    grants: auth.grants ?? [],
    capabilities: {
      manageProviders: canManageProviders(auth),
      manageWebSearch: canManageWebSearch(auth),
      manageTools: canManageTools(auth),
    },
    hasPasswordAccount: Boolean(account),
    ...(account ? { email: account.email, displayName: account.display_name } : {}),
    csrfToken: session.csrfToken,
    expiresAt: session.expiresAt.toISOString(),
  });
  const loginLimited = (request: FastifyRequest, key: string) =>
    uiLoginLimiter.check(`ui-login:${request.ip}:${key}`, 10, 60_000);
  const uiSessionCleanup = setInterval(() => {
    void uiSessions.cleanupExpired().catch(() => undefined);
  }, 3_600_000);
  (uiSessionCleanup as unknown as { unref?: () => void }).unref?.();
  app.addHook("onClose", async () => clearInterval(uiSessionCleanup));

  const quotaRejected = (reply: FastifyReply, error: QuotaExceededError) => {
    metrics.quotaRejected += 1;
    reply.code(429);
    return {
      error: {
        code: "QUOTA_EXCEEDED",
        message: error.message,
        resource: error.resource,
        limit: error.limit,
      },
    };
  };

  const operationsScopeOf = (scope: ResolvedScope): OperationsScope => ({
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    legacyDefault: legacyDefaultAllowed(scope),
  });
  const requestTraceId = (request: FastifyRequest): string => {
    const raw = typeof request.headers.traceparent === "string" ? request.headers.traceparent : undefined;
    return parseTraceparent(raw)?.traceId ?? createTraceId();
  };
  const requestCorrelation = (request: FastifyRequest): { requestId: string; traceId: string } => ({
    requestId: request.id,
    traceId: requestTraceId(request),
  });
  const assertBudgetAvailable = async (
    scope: { tenantId: string; projectId?: string | null; environmentId?: string | null },
    additionalUsd = 0,
  ): Promise<void> => {
    try {
      await assertTenantBudgetAvailable(deps.db, deps.config, scope.tenantId, {
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(scope.environmentId ? { environmentId: scope.environmentId } : {}),
        additionalUsd,
      });
    } catch (error) {
      if (error instanceof BudgetExhaustedError) {
        throw new ApiHttpError(402, "BUDGET_EXHAUSTED", error.message, {
          retryable: false,
          details: error.details,
        });
      }
      throw error;
    }
  };

  // First-party OAuth bridge for local evaluation clients.
  const oauthTokenScopes = new Map<string, Set<string>>();
  const requiredOAuthScope = (method: string, rawUrl: string): string | undefined => {
    const path = new URL(rawUrl, "http://local").pathname;
    if (path === "/v1/auth/me") return undefined;
    if (path.startsWith("/v1/agents")) return method === "GET" ? "agents:read" : "agents:write";
    if (path.startsWith("/v1/tools")) return method === "GET" ? "tools:read" : "tools:write";
    if (path.startsWith("/v1/knowledge")) return method === "GET" ? "knowledge:read" : "knowledge:write";
    if (path.startsWith("/v1/memory")) return method === "GET" ? "memory:read" : "memory:write";
    if (path.startsWith("/v1/mcp")) return method === "GET" ? "tools:read" : "tools:write";
    if (path.startsWith("/v1/sessions") || path.startsWith("/v1/runs")) return method === "GET" ? "runs:read" : "sessions:write";
    if (path.startsWith("/v1/approvals")) return "approvals:write";
    if (
      path.startsWith("/v1/projects") ||
      path.startsWith("/v1/environments") ||
      path.startsWith("/v1/operator-grants") ||
      path.startsWith("/v1/template-references") ||
      path.startsWith("/v1/capabilities")
    ) {
      return method === "GET" ? "agents:read" : "agents:write";
    }
    return undefined;
  };
  const oauthCodes = new Map<string, {
    tenantId: string;
    principalId: string;
    redirectUri: string;
    challenge: string;
    scopes: string[];
    expiresAt: number;
  }>();
  const oauthScopes = new Set([
    "agents:read",
    "agents:write",
    "tools:read",
    "tools:write",
    "knowledge:read",
    "knowledge:write",
    "memory:read",
    "memory:write",
    "sessions:write",
    "runs:read",
    "approvals:write",
  ]);
  const oauthLoginScript = `(function () {
    const form = document.getElementById("oauth-login-form");
    if (!form) return;
    const error = document.getElementById("oauth-login-error");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const email = document.getElementById("oauth-email").value;
      const password = document.getElementById("oauth-password").value;
      const apiKey = document.getElementById("oauth-api-key").value;
      const response = email
        ? await fetch("/ui/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) })
        : await fetch("/ui/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apiKey }) });
      if (response.ok) {
        location.reload();
        return;
      }
      const payload = await response.json().catch(() => ({}));
      error.textContent = payload?.error?.message || "Sign-in failed";
    });
  })();`;
  const oauthStyles = `body{font:15px/1.45 Inter,Arial,sans-serif;color:#172b39;background:#f4f6f7;margin:0}main{max-width:560px;margin:8vh auto;background:#fff;border:1px solid #d9e1e5;border-radius:10px;padding:28px}h1{font-size:24px;margin:0 0 6px}p{color:#536773}label{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#536773;margin-top:16px}input{width:100%;box-sizing:border-box;margin-top:5px;padding:9px 10px;border:1px solid #c4d0d7;border-radius:5px;font:inherit}button{margin-top:20px;padding:10px 14px;border:0;border-radius:5px;background:#245f88;color:#fff;font:inherit;cursor:pointer}.secondary{background:transparent;color:#245f88;border:1px solid #c4d0d7;margin-left:8px}.error{color:#a12b1c}.scope{font-family:monospace;font-size:12px;background:#f4f6f7;padding:2px 5px;border-radius:4px}.note{font-size:12px;color:#536773}`;

  app.get("/ui/oauth/styles.css", async (_request, reply) => {
    reply.type("text/css; charset=utf-8");
    return oauthStyles;
  });
  app.get("/ui/oauth/login.js", async (_request, reply) => {
    reply.type("application/javascript; charset=utf-8");
    return oauthLoginScript;
  });

  app.get("/ui/oauth/authorize", async (request, reply) => {
    applyUiSecurityHeaders(reply);
    const query = request.query as Record<string, string | undefined>;
    const redirectUri = query.redirect_uri ?? "";
    const clientId = query.client_id ?? "";
    const challenge = query.code_challenge ?? "";
    const responseType = query.response_type ?? "";
    const method = query.code_challenge_method ?? "";
    if (clientId !== "evals") return reply.code(400).type("text/plain").send("unknown oauth client");
    if (responseType !== "code") return reply.code(400).type("text/plain").send("response_type must be code");
    if (method !== "S256" || !challenge) return reply.code(400).type("text/plain").send("PKCE S256 is required");
    if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/oauth\/callback$/.test(redirectUri)) {
      return reply.code(400).type("text/plain").send("redirect_uri must be a loopback callback");
    }
    const token = parseCookies(request.headers.cookie)[sessionCookieName()];
    const session = token ? await uiSessions.verify(token) : undefined;
    if (!session) {
      reply.type("text/html; charset=utf-8");
      return `<!doctype html><html><head><meta charset="utf-8"><title>Authorize Spectra</title><link rel="stylesheet" href="/ui/oauth/styles.css"></head><body><main><h1>Connect Spectra</h1><p>Sign in to authorize Spectra to create and run eval agents in this workspace.</p><form id="oauth-login-form"><label>Email<input id="oauth-email" type="email" autocomplete="username"></label><label>Password<input id="oauth-password" type="password" autocomplete="current-password"></label><button type="submit">Sign in</button><p class="error" id="oauth-login-error"></p><p class="note">Or use an API key</p><label>API key<input id="oauth-api-key" type="password"></label></form><script src="/ui/oauth/login.js" defer></script></main></body></html>`;
    }
    if (query.consent !== "1") {
      reply.type("text/html; charset=utf-8");
      const scopes = String(query.scope ?? "").split(/\s+/).filter(Boolean);
      const params = new URLSearchParams({ ...query, consent: "1" } as Record<string, string>);
      const cancel = new URL(redirectUri);
      cancel.searchParams.set("error", "access_denied");
      if (query.state) cancel.searchParams.set("state", query.state);
      return `<!doctype html><html><head><meta charset="utf-8"><title>Authorize Spectra</title><link rel="stylesheet" href="/ui/oauth/styles.css"></head><body><main><h1>Authorize Spectra</h1><p>Signed in as <strong>${String(session.principalId).replace(/</g, "&lt;")}</strong> in tenant <strong>${String(session.tenantId).replace(/</g, "&lt;")}</strong>.</p><p>This will allow the evaluation harness to:</p><p>${scopes.map((scope) => `<span class="scope">${scope.replace(/</g, "&lt;")}</span>`).join(" ")}</p><p class="note">The harness will create eval agents, tools, and knowledge bases in this tenant.</p><a href="/ui/oauth/authorize?${params.toString()}"><button>Authorize</button></a><a class="secondary" href="${cancel.toString().replace(/"/g, "&quot;")}"><button class="secondary">Cancel</button></a></main></body></html>`;
    }
    const code = randomUUID().replace(/-/g, "");
    const scopes = String(query.scope ?? "").split(/\s+/).filter((scope) => oauthScopes.has(scope));
    oauthCodes.set(code, {
      tenantId: session.tenantId,
      principalId: session.principalId,
      redirectUri,
      challenge,
      scopes,
      expiresAt: Date.now() + 5 * 60_000,
    });
    const redirect = new URL(redirectUri);
    redirect.searchParams.set("code", code);
    if (query.state) redirect.searchParams.set("state", query.state);
    return reply.redirect(redirect.toString());
  });

  app.post("/oauth/token", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const code = String(body.code ?? "");
    const clientId = String(body.client_id ?? "");
    const redirectUri = String(body.redirect_uri ?? "");
    const verifier = String(body.code_verifier ?? "");
    if (clientId !== "evals") return reply.code(400).send({ error: "invalid_client" });
    const grant = oauthCodes.get(code);
    if (!grant || grant.expiresAt <= Date.now()) {
      oauthCodes.delete(code);
      return reply.code(400).send({ error: "invalid_grant" });
    }
    if (grant.redirectUri !== redirectUri) return reply.code(400).send({ error: "invalid_grant" });
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (challenge !== grant.challenge) return reply.code(400).send({ error: "invalid_grant" });
    oauthCodes.delete(code);
    const raw = `sk_eval_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;
    const tokenHash = hashApiKey(raw);
    oauthTokenScopes.set(tokenHash, new Set(grant.scopes));
    const expiresAt = new Date(Date.now() + 30 * 24 * 3600_000);
    await deps.db.query(
      `insert into api_keys(key_hash, tenant_id, principal_id, label, expires_at)
       values ($1, $2, $3, $4, $5)`,
      [tokenHash, grant.tenantId, grant.principalId, "oauth:evals", expiresAt],
    );
    reply.header("cache-control", "no-store");
    return {
      access_token: raw,
      token_type: "Bearer",
      expires_in: Math.floor((expiresAt.getTime() - Date.now()) / 1000),
      scope: grant.scopes.join(" "),
    };
  });

  app.post("/oauth/revoke", async (request) => {
    const header = request.headers.authorization;
    if (header?.startsWith("Bearer ")) {
      const key = header.slice("Bearer ".length).trim();
      if (key) {
        const keyHash = hashApiKey(key);
        oauthTokenScopes.delete(keyHash);
        await deps.db.query(`update api_keys set revoked_at = now() where key_hash = $1 and label = 'oauth:evals'`, [keyHash]);
      }
    }
    return { revoked: true };
  });

  app.get("/ui/auth/config", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    const mode = deps.config.registrationMode ?? "setup";
    const accountCount = await countAccounts(deps.db, deps.config.tenantId);
    return {
      registrationMode: mode,
      registrationOpen: mode === "open",
      setupRequired: mode === "setup" && accountCount === 0,
      bootstrapAvailable: Boolean(deps.config.bootstrapAdminEmail),
      passwordResetEnabled,
    };
  });

  app.post("/ui/login", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const body = (request.body ?? {}) as { email?: string; password?: string };
    const email = String(body.email ?? "").trim();
    const password = String(body.password ?? "");
    if (!email || !password) {
      return uiError(reply, 400, "INVALID_CREDENTIALS", "Email and password are required");
    }
    const limit = loginLimited(request, email.toLowerCase());
    if (!limit.allowed) {
      reply.header("retry-after", String(limit.retryAfterSeconds));
      return uiError(reply, 429, "RATE_LIMITED", "Too many sign-in attempts");
    }
    const account = await findAccountByEmail(deps.db, deps.config.tenantId, email);
    if (
      !account ||
      account.status !== "active" ||
      !(await verifyPassword(password, account.password_hash))
    ) {
      return uiError(reply, 401, "UNAUTHORIZED", "Invalid email or password");
    }
    const ttl = deps.config.ui?.sessionTtlSeconds ?? 28_800;
    const { apiKey, auth } = await createLoginKey(deps.db, account, ttl);
    const session = await uiSessions.create(apiKey, auth);
    await audit(deps.db, auth, "ui.login", "ui_session", account.id);
    reply.header(
      "set-cookie",
      serializeSessionCookie(session.token, {
        maxAgeSeconds: ttl,
        secure: uiSecureCookies,
      }),
    );
    return sessionPayload(session, auth, account);
  });

  app.post("/ui/register", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const body = (request.body ?? {}) as {
      email?: string;
      password?: string;
      name?: string;
      inviteToken?: string;
    };
    const email = String(body.email ?? "").trim();
    const password = String(body.password ?? "");
    if (!email || !password) {
      return uiError(reply, 400, "INVALID_REGISTRATION", "Email and password are required");
    }
    const limit = loginLimited(request, `register:${email.toLowerCase()}`);
    if (!limit.allowed) {
      reply.header("retry-after", String(limit.retryAfterSeconds));
      return uiError(reply, 429, "RATE_LIMITED", "Too many registration attempts");
    }
    try {
      let account;
      if (body.inviteToken) {
        account = await acceptInvitation(deps.db, {
          token: body.inviteToken,
          email,
          password,
          ...(body.name ? { displayName: body.name } : {}),
        });
      } else {
        const mode = deps.config.registrationMode ?? "setup";
        const accountCount = await countAccounts(deps.db, deps.config.tenantId);
        if (mode !== "open" && !(mode === "setup" && accountCount === 0)) {
          return uiError(
            reply,
            403,
            "REGISTRATION_CLOSED",
            mode === "invite"
              ? "Registration requires an invitation"
              : "Registration is closed on this server",
          );
        }
        account = await createAccount(deps.db, {
          tenantId: deps.config.tenantId,
          email,
          password,
          ...(body.name ? { displayName: body.name } : {}),
          role: accountCount === 0 ? "admin" : "user",
        });
      }
      const ttl = deps.config.ui?.sessionTtlSeconds ?? 28_800;
      const { apiKey, auth } = await createLoginKey(deps.db, account, ttl);
      const session = await uiSessions.create(apiKey, auth);
      await audit(deps.db, auth, "ui.register", "ui_session", account.id);
      reply.header(
        "set-cookie",
        serializeSessionCookie(session.token, {
          maxAgeSeconds: ttl,
          secure: uiSecureCookies,
        }),
      );
      return sessionPayload(session, auth, account);
    } catch (error) {
      if (error instanceof AccountError) {
        const status =
          error.code === "ACCOUNT_EXISTS" ? 409 : error.code === "INVALID_INVITATION" ? 400 : 400;
        return uiError(reply, status, error.code, error.message);
      }
      throw error;
    }
  });

  app.post("/ui/session", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const loginLimit = uiLoginLimiter.check(`ui-login:${request.ip}`, 10, 60_000);
    if (!loginLimit.allowed) {
      reply.header("retry-after", String(loginLimit.retryAfterSeconds));
      return uiError(reply, 429, "RATE_LIMITED", "Too many sign-in attempts");
    }
    const body = (request.body ?? {}) as { apiKey?: string };
    const apiKey = body.apiKey?.trim();
    if (!apiKey) return uiError(reply, 400, "INVALID_SESSION", "apiKey is required");
    const auth = await authenticate(deps.db, `Bearer ${apiKey}`);
    if (!auth) return uiError(reply, 401, "UNAUTHORIZED", "A valid API key is required");
    const session = await uiSessions.create(apiKey, auth);
    await uiSessions.cleanupExpired();
    await audit(deps.db, auth, "ui.login", "ui_session", session.token.slice(0, 8));
    const account = await findAccountByPrincipal(deps.db, auth.tenantId, auth.principalId);
    reply.header(
      "set-cookie",
      serializeSessionCookie(session.token, {
        maxAgeSeconds: deps.config.ui?.sessionTtlSeconds ?? 28_800,
        secure: uiSecureCookies,
      }),
    );
    return sessionPayload(session, auth, account);
  });

  app.get("/ui/session", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const token = parseCookies(request.headers.cookie)[sessionCookieName()];
    const session = token ? await uiSessions.verify(token) : undefined;
    if (!session) return uiError(reply, 401, "UNAUTHORIZED", "No active UI session");
    const account = await findAccountByPrincipal(deps.db, session.tenantId, session.principalId);
    return sessionPayload(session, session, account);
  });

  app.post("/ui/account/password", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const token = parseCookies(request.headers.cookie)[sessionCookieName()];
    const session = token ? await uiSessions.verify(token) : undefined;
    if (!session) return uiError(reply, 401, "UNAUTHORIZED", "No active UI session");
    const csrfToken = request.headers["x-csrf-token"];
    if (typeof csrfToken !== "string" || !safeTokenEqual(csrfToken, session.csrfToken)) {
      return uiError(reply, 403, "CSRF_FAILED", "A valid CSRF token is required");
    }
    const limit = uiLoginLimiter.check(
      `account-password:${session.tenantId}:${session.principalId}`,
      10,
      60_000,
    );
    if (!limit.allowed) {
      reply.header("retry-after", String(limit.retryAfterSeconds));
      return uiError(reply, 429, "RATE_LIMITED", "Too many password change attempts");
    }
    const body = (request.body ?? {}) as { currentPassword?: unknown; newPassword?: unknown };
    const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
    const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
    if (!currentPassword || !newPassword) {
      return uiError(
        reply,
        400,
        "INVALID_PASSWORD_CHANGE",
        "Current password and new password are required",
      );
    }
    try {
      const result = await changeAccountPassword(deps.db, {
        tenantId: session.tenantId,
        principalId: session.principalId,
        currentPassword,
        newPassword,
        currentSessionId: session.id,
        currentApiKey: session.apiKey,
      });
      await audit(deps.db, session, "user.password.change", "user_account", result.accountId, {
        revokedSessions: result.revokedSessions,
        revokedLoginKeys: result.revokedLoginKeys,
      });
      return {
        changed: true,
        revokedSessions: result.revokedSessions,
        revokedLoginKeys: result.revokedLoginKeys,
      };
    } catch (error) {
      if (error instanceof AccountError) {
        const status =
          error.code === "ACCOUNT_INACTIVE"
            ? 403
            : error.code === "ACCOUNT_NOT_FOUND"
              ? 404
              : 400;
        return uiError(reply, status, error.code, error.message);
      }
      throw error;
    }
  });

  app.post("/ui/account/forgot-password", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!passwordResetEnabled) {
      return uiError(
        reply,
        503,
        "PASSWORD_RESET_UNAVAILABLE",
        "Password reset is not available on this server",
      );
    }
    const ipLimit = uiLoginLimiter.check(`forgot-password:ip:${request.ip}`, 20, 60_000);
    if (!ipLimit.allowed) {
      reply.header("retry-after", String(ipLimit.retryAfterSeconds));
      return uiError(reply, 429, "RATE_LIMITED", "Too many password reset requests");
    }
    const body = (request.body ?? {}) as { email?: unknown };
    const email = typeof body.email === "string" ? body.email.trim() : "";
    if (!email) {
      return uiError(reply, 400, "INVALID_EMAIL", "Enter your email address");
    }
    const emailLimit = uiLoginLimiter.check(
      `forgot-password:email:${email.toLowerCase()}`,
      5,
      60_000,
    );
    if (!emailLimit.allowed) {
      reply.header("retry-after", String(emailLimit.retryAfterSeconds));
      return uiError(reply, 429, "RATE_LIMITED", "Too many password reset requests");
    }
    const ttlSeconds = deps.config.passwordResetTtlSeconds ?? 1_800;
    const resetRequest = await createPasswordResetRequest(deps.db, {
      tenantId: deps.config.tenantId,
      email,
      ttlSeconds,
    });
    if (!resetRequest) return { sent: true };
    const baseUrl = (deps.config.publicBaseUrl ?? `http://localhost:${deps.config.port}`).replace(/\/+$/, "");
    const resetUrl = `${baseUrl}/ui/reset-password?token=${encodeURIComponent(resetRequest.token)}`;
    await audit(
      deps.db,
      { tenantId: resetRequest.account.tenant_id, principalId: resetRequest.account.principal_id },
      "user.password.reset_requested",
      "user_account",
      resetRequest.account.id,
      { source: "email_link" },
    );
    if (mailer) {
      try {
        await mailer.send({
          to: resetRequest.account.email,
          ...buildPasswordResetEmail({
            resetUrl,
            expiresInMinutes: Math.max(1, Math.ceil(ttlSeconds / 60)),
            displayName: resetRequest.account.display_name,
          }),
        });
      } catch (error) {
        request.log.error(
          { error: error instanceof Error ? error.message : String(error) },
          "password reset email failed",
        );
      }
    }
    return deps.config.passwordResetDebugReturnLink
      ? { sent: true, debugResetUrl: resetUrl }
      : { sent: true };
  });

  app.post("/ui/account/reset-password", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!passwordResetEnabled) {
      return uiError(
        reply,
        503,
        "PASSWORD_RESET_UNAVAILABLE",
        "Password reset is not available on this server",
      );
    }
    const limit = uiLoginLimiter.check(`reset-password:${request.ip}`, 10, 60_000);
    if (!limit.allowed) {
      reply.header("retry-after", String(limit.retryAfterSeconds));
      return uiError(reply, 429, "RATE_LIMITED", "Too many password reset attempts");
    }
    const body = (request.body ?? {}) as { token?: unknown; newPassword?: unknown };
    const token = typeof body.token === "string" ? body.token.trim() : "";
    const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
    if (!token || !newPassword) {
      return uiError(
        reply,
        400,
        "INVALID_PASSWORD_RESET",
        "Reset token and new password are required",
      );
    }
    try {
      await resetPasswordWithToken(deps.db, {
        tenantId: deps.config.tenantId,
        token,
        newPassword,
      });
      return { reset: true };
    } catch (error) {
      if (error instanceof AccountError) {
        return uiError(reply, 400, error.code, error.message);
      }
      throw error;
    }
  });

  app.get("/ui/activity/stream", async (request, reply) => {
    const auth = await resolveUiOrBearerAuth(request);
    if (!auth) {
      reply.code(401);
      return { error: { code: "UNAUTHORIZED", message: "Authentication required" } };
    }
    const query = request.query as {
      runId?: string;
      sessionId?: string;
      includeInternal?: string;
    };
    if (query.sessionId && !(await resolveOwnedSessionRow(auth, query.sessionId))) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    if (query.runId && (await activityRunDenied(auth, query.runId))) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    return streamActivityEvents(
      request,
      reply,
      deps.db,
      auth.tenantId,
      {
        ...(query.runId ? { runId: query.runId } : {}),
        ...(query.sessionId ? { sessionId: query.sessionId } : {}),
        ownerPrincipalId: chatOwnerForAuth(auth).ownerPrincipalId,
        includeInternal: auth.role === "admin" && query.includeInternal === "true",
      },
      metrics,
      sseCorsHeaders(request),
      {
        reauthorize: async () => {
          if (auth.paired && !(await pairedReauthorize(deps.db, auth as AuthContext))) return false;
          if (query.sessionId && !(await resolveOwnedSessionRow(auth, query.sessionId))) return false;
          if (query.runId && (await activityRunDenied(auth, query.runId))) return false;
          return true;
        },
      },
    );
  });

  app.get("/ui/run-events/stream", async (request, reply) => {
    const auth = await resolveUiOrBearerAuth(request);
    if (!auth) {
      reply.code(401);
      return { error: { code: "UNAUTHORIZED", message: "Authentication required" } };
    }
    const query = request.query as { runId?: string; view?: string };
    if (!query.runId) {
      reply.code(400);
      return { error: { code: "INVALID_RUN", message: "runId is required" } };
    }
    if (query.view === "activity") {
      const access = await resolveRunActivityAccess(auth, query.runId, request);
      if (!access) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "run not found" } };
      }
      return streamEvents(
        request,
        reply,
        deps.db,
        auth.tenantId,
        "run_id",
        query.runId,
        metrics,
        {
          reauthorize: async () => {
            if (auth.paired && !(await pairedReauthorize(deps.db, auth as AuthContext))) return false;
            try {
              return Boolean(await resolveRunActivityAccess(auth, query.runId!, request));
            } catch (error) {
              if (error instanceof ApiHttpError && [401, 403, 404].includes(error.statusCode)) return false;
              throw error;
            }
          },
          validateCursor: true,
          eventTypes: RUN_ACTIVITY_EVENT_TYPES,
          project: projectRunActivityEvent,
        },
        sseCorsHeaders(request),
      );
    }
    // Legacy clients keep the raw run-event stream and envelope; the safe
    // projection is opt-in through `view=activity`.
    if (await activityRunDenied(auth, query.runId)) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    return streamEvents(
      request,
      reply,
      deps.db,
      auth.tenantId,
      "run_id",
      query.runId,
      metrics,
      {
        reauthorize: async () => {
          if (auth.paired && !(await pairedReauthorize(deps.db, auth as AuthContext))) return false;
          return !(await activityRunDenied(auth, query.runId!));
        },
        validateCursor: true,
      },
      sseCorsHeaders(request),
    );
  });

  app.get("/ui/evaluations/runs/:id/events/stream", async (request, reply) => {
    const auth = await resolveUiOrBearerAuth(request);
    if (!auth) {
      reply.code(401);
      return { error: { code: "UNAUTHORIZED", message: "Authentication required" } };
    }
    const { id } = request.params as { id: string };
    const projectHeader = request.headers["x-project-id"];
    const environmentHeader = request.headers["x-environment-id"];
    const projectId = typeof projectHeader === "string" && projectHeader ? projectHeader : null;
    const environmentId = typeof environmentHeader === "string" && environmentHeader ? environmentHeader : null;
    const run = await deps.db.one<{ id: string }>(
      `select id from evaluation_runs
       where id = $1 and tenant_id = $2
         and ($3::text is null or project_id = $3)
         and ($4::text is null or environment_id = $4)`,
      [id, auth.tenantId, projectId, environmentId],
    );
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "evaluation run not found" } };
    }
    const query = request.query as { cursor?: string };
    let lastId = Number(request.headers["last-event-id"] ?? query.cursor ?? 0);
    if (!Number.isFinite(lastId) || lastId < 0) lastId = 0;
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...sseCorsHeaders(request),
    });
    reply.raw.write(`retry: 1000\n\n`);
    metrics.sseConnections += 1;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      metrics.sseConnections = Math.max(0, metrics.sseConnections - 1);
      clearInterval(timer);
      clearInterval(heartbeat);
      reply.raw.end();
    };
    const reauthorize = async () => {
      if (!auth.paired) return true;
      if (!(await pairedReauthorize(deps.db, auth as AuthContext))) return false;
      const currentRun = await deps.db.one<{ id: string }>(
        `select id from evaluation_runs where id = $1 and tenant_id = $2`,
        [id, auth.tenantId],
      );
      return Boolean(currentRun);
    };
    const send = async () => {
      if (closed) return;
      if (!(await reauthorize())) {
        closed = true;
        metrics.sseConnections = Math.max(0, metrics.sseConnections - 1);
        clearInterval(timer);
        clearInterval(heartbeat);
        reply.raw.write(`event: closed\ndata: ${JSON.stringify({ reason: "authorization_lost" })}\n\n`);
        reply.raw.end();
        return;
      }
      const events = await deps.db.query<{ id: string; type: string; data: unknown; created_at: Date }>(
        `select id, type, data, created_at from evaluation_run_events
         where tenant_id = $1 and run_id = $2 and id > $3 order by id asc limit 100`,
        [auth.tenantId, id, lastId],
      );
      for (const event of events) {
        lastId = Number(event.id);
        reply.raw.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
    };
    void send().catch(() => close());
    const timer = setInterval(() => { void send().catch(() => close()); }, 250);
    const heartbeat = setInterval(() => { if (!closed) reply.raw.write(": ping\n\n"); }, 15000);
    request.raw.on("close", () => close());
  });

  app.get("/ui/run-timelines/:id/stream", async (request, reply) => {
    const auth = await resolveUiOrBearerAuth(request);
    if (!auth) {
      reply.code(401);
      return { error: { code: "UNAUTHORIZED", message: "Authentication required" } };
    }
    const { id } = request.params as { id: string };
    const scope = await resolveScope(
      deps.db,
      auth as AuthContext,
      "runs:read",
      requestedScope(request),
    );
    try {
      await assertTimelineRunOwned(auth as AuthContext, id);
    } catch {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    return streamRunTimelineSse(request, reply, scope, {
      principalId: auth.principalId,
      role: auth.role,
      grants: auth.grants,
    }, id, {
      reauthorize: async () => {
        if (auth.paired && !(await pairedReauthorize(deps.db, auth as AuthContext))) return false;
        try {
          await assertTimelineRunOwned(auth as AuthContext, id);
          return true;
        } catch {
          return false;
        }
      },
    });
  });

  app.delete("/ui/session", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const token = parseCookies(request.headers.cookie)[sessionCookieName()];
    const session = token ? await uiSessions.verify(token) : undefined;
    if (session) {
      const csrfToken = request.headers["x-csrf-token"];
      if (typeof csrfToken !== "string" || !safeTokenEqual(csrfToken, session.csrfToken)) {
        return uiError(reply, 403, "CSRF_FAILED", "A valid CSRF token is required");
      }
      await uiSessions.destroy(token!);
      await deps.db.query(`delete from api_keys where key_hash = $1`, [hashApiKey(session.apiKey)]);
      await audit(deps.db, session, "ui.logout", "ui_session", session.id);
    }
    reply.header("set-cookie", serializeSessionCookie("", { maxAgeSeconds: 0, secure: uiSecureCookies }));
    reply.code(204);
    return "";
  });

  app.get("/health", async () => ({ status: "ok" }));
  app.get("/v1/telemetry", async () => productTelemetry.publicStatus());
  app.get("/metrics", async (request, reply) => {
    const auth = await authenticate(deps.db, request.headers.authorization);
    if (!auth) {
      reply.code(401);
      return { error: { code: "UNAUTHORIZED", message: "A valid bearer API key is required" } };
    }
    const scope = await resolveScope(deps.db, auth, "projects:read", requestedScope(request));
    const query = (request.query ?? {}) as Record<string, unknown>;
    const windowSeconds =
      typeof query.windowSeconds === "string" && Number.isFinite(Number(query.windowSeconds))
        ? Number(query.windowSeconds)
        : undefined;
    const health = await getOperationsHealth(deps.db, operationsScopeOf(scope), {
      ...(windowSeconds !== undefined ? { windowSeconds } : {}),
      config: deps.config,
    });
    const sessionCounts = await deps.db.one<{ sessions: string; root_sessions: string }>(
      `select count(*)::text as sessions,
              count(*) filter (where s.visibility = 'user' and s.kind in ('root', 'fork'))::text as root_sessions
       from sessions s
       where ${scopeFilterSql(scope, "s", { tenant: 1, project: 2, environment: 3, legacyDefault: 4 })}`,
      [scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope)],
    );
    const knowledgeStats = knowledge.cacheStats();
    const lines = renderTenantPrometheusMetrics(health, {
      processCounters: {
        kasitek_http_requests_total: metrics.requests,
        kasitek_http_errors_total: metrics.errors,
        kasitek_http_rate_limited_total: metrics.rateLimited,
        kasitek_http_quota_rejected_total: metrics.quotaRejected,
        kasitek_http_busy_total: metrics.busy,
        kasitek_http_active_requests: activeRequests,
        kasitek_http_duration_ms_sum: metrics.durationMs,
        kasitek_sse_connections: metrics.sseConnections,
        kasitek_root_sessions: Number(sessionCounts?.root_sessions ?? 0),
        kasitek_sessions: Number(sessionCounts?.sessions ?? 0),
        kasitek_tool_effect_claims_total: toolEffectMetrics.claims,
        kasitek_tool_effect_replays_total: toolEffectMetrics.replays,
        kasitek_tool_effect_stale_reclaims_total: toolEffectMetrics.staleReclaims,
        kasitek_tool_effect_failures_total: toolEffectMetrics.failures,
        kasitek_provider_requests_total: providerMetrics.requests,
        kasitek_provider_failures_total: providerMetrics.failures,
        kasitek_provider_retries_total: providerMetrics.retries,
        kasitek_provider_timeouts_total: providerMetrics.timeouts,
        kasitek_provider_circuit_opens_total: providerMetrics.circuitOpens,
        kasitek_provider_fallbacks_total: providerMetrics.fallbacks,
        kasitek_knowledge_cache_entries: knowledgeStats.size,
        kasitek_knowledge_cache_hits: knowledgeStats.hits,
        kasitek_knowledge_cache_misses: knowledgeStats.misses,
        kasitek_mcp_tool_calls_total: mcpToolMetrics.calls,
        kasitek_mcp_tool_failures_total: mcpToolMetrics.failures,
      },
    });
    reply.type("text/plain; version=0.0.4");
    return lines;
  });
  app.get("/ready", async () => {
    await deps.db.one("select 1 as ok");
    const serverVersion = deps.config.serverVersion ?? process.env.npm_package_version ?? "0.0.0";
    return {
      status: "ready",
      serverVersion,
      ...(deps.config.buildId ? { buildId: deps.config.buildId } : {}),
      ...(deps.config.buildDigest ? { buildDigest: deps.config.buildDigest } : {}),
    };
  });

  registerEvaluationTestScopeRoutes(app, deps.db, deps.config);

  const pairingLimiter = new FixedWindowRateLimiter();
  const pairingRateLimited = (request: FastifyRequest, key: string): boolean => {
    const result = pairingLimiter.check(`nexus-pairing:${key}:${request.ip}`, 60, 60_000);
    if (result.allowed) return false;
    throw new PairingError(429, "RATE_LIMITED", "Too many pairing attempts");
  };

  app.post("/v1/pairing/requests", async (request, reply) => {
    const auth = request.auth!;
    requireAdmin(auth);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const created = await createPairingRequest(
      deps.db,
      deps.config,
      {
        cloudIssuer: body.cloudIssuer,
        cloudWorkspaceId: body.cloudWorkspaceId,
        serverUrl: body.serverUrl,
        product: body.product,
        permissions: body.permissions,
        ttlSeconds: body.ttlSeconds,
      },
      { tenantId: auth.tenantId, principalId: auth.principalId },
    );
    reply.code(201);
    return created;
  });

  app.get("/v1/pairing", async (request) => {
    const auth = request.auth!;
    requireAdmin(auth);
    return { pairings: await listPairings(deps.db, auth.tenantId) };
  });

  app.post("/v1/pairing/:pairingId/revoke", async (request) => {
    const auth = request.auth!;
    requireAdmin(auth);
    const { pairingId } = request.params as { pairingId: string };
    return revokePairingByAdmin(deps.db, pairingId, {
      tenantId: auth.tenantId,
      principalId: auth.principalId,
    });
  });

  app.post("/v1/pairing/key/rotate", async (request) => {
    const auth = request.auth!;
    requireAdmin(auth);
    return rotateServerIdentityKey(deps.db, deps.config, {
      tenantId: auth.tenantId,
      principalId: auth.principalId,
    });
  });

  app.get("/v1/pairing/capabilities", async (request) => {
    pairingRateLimited(request, "capabilities");
    return getPairingCapabilities(deps.db, deps.config);
  });

  app.post("/v1/pairing/enroll", async (request) => {
    const auth = request.auth!;
    requireAdmin(auth);
    const body = (request.body ?? {}) as Record<string, unknown>;
    return enrollWithCloud(
      deps.db,
      deps.config,
      { tenantId: auth.tenantId, principalId: auth.principalId },
      {
        cloudIssuer: body.cloudIssuer,
        token: body.token,
        inspectOnly: body.inspectOnly,
        serverOrigin: body.serverOrigin,
        preset: body.preset,
        permissions: body.permissions,
      },
      deps.pairingFetch ? { fetchImpl: deps.pairingFetch } : undefined,
    );
  });

  app.post("/v1/pairing/enroll/activate", async (request) => {
    pairingRateLimited(request, "enroll-activate");
    const body = (request.body ?? {}) as { enrollmentId?: unknown; pairingId?: unknown };
    const dpopHeader = request.headers.dpop;
    return activateEnrollmentPairing(deps.db, deps.config, {
      enrollmentId: body.enrollmentId,
      pairingId: body.pairingId,
      authorization: request.headers.authorization,
      dpop: Array.isArray(dpopHeader) ? dpopHeader[0] : dpopHeader,
      method: request.method,
      path: request.url.split("?")[0] ?? request.url,
      ...(deps.pairingFetch ? { fetchImpl: deps.pairingFetch } : {}),
    });
  });

  app.post("/v1/pairing/inspect", async (request) => {
    pairingRateLimited(request, "inspect");
    const body = (request.body ?? {}) as { code?: unknown };
    return inspectPairingCode(deps.db, deps.config, body.code);
  });

  app.post("/v1/pairing/complete", async (request) => {
    pairingRateLimited(request, "complete");
    const body = (request.body ?? {}) as { code?: unknown };
    const dpopHeader = request.headers.dpop;
    return completePairing(deps.db, deps.config, {
      code: body.code,
      authorization: request.headers.authorization,
      dpop: Array.isArray(dpopHeader) ? dpopHeader[0] : dpopHeader,
      method: request.method,
      path: request.url.split("?")[0] ?? request.url,
      ...(deps.pairingFetch ? { fetchImpl: deps.pairingFetch } : {}),
    });
  });

  app.post("/v1/pairing/revoke", async (request) => {
    pairingRateLimited(request, "revoke");
    const dpopHeader = request.headers.dpop;
    return revokePairingWithCloudGrant(deps.db, deps.config, {
      authorization: request.headers.authorization,
      dpop: Array.isArray(dpopHeader) ? dpopHeader[0] : dpopHeader,
      method: request.method,
      path: request.url.split("?")[0] ?? request.url,
      ...(deps.pairingFetch ? { fetchImpl: deps.pairingFetch } : {}),
    });
  });

  app.addHook("preHandler", async (request, reply) => {
    if (request.method === "GET" && (request.url === "/v1/telemetry" || request.url.startsWith("/v1/telemetry?"))) return;
    if (request.url.startsWith("/v1/mcp/oauth/callback")) return;
    if (request.url.startsWith("/v1/client-portal/")) return;
    const pairingPath = request.url.split("?")[0] ?? request.url;
    if (
      pairingPath === "/v1/pairing/capabilities" ||
      pairingPath === "/v1/pairing/inspect" ||
      pairingPath === "/v1/pairing/complete" ||
      pairingPath === "/v1/pairing/enroll/activate" ||
      pairingPath === "/v1/pairing/revoke"
    ) {
      return;
    }
    // Federated login code exchange is the unauthenticated login step; all
    // other enterprise identity routes require a principal API key.
    if (/^\/v1\/enterprise\/identity-providers\/[^/]+\/exchange(?:\?|$)/.test(request.url)) return;
    // Private connector hosts authenticate with short-lived connector session
    // tokens (pcs_...), never tenant principal API keys.
    if (request.url.startsWith("/v1/connector/")) return;
    if (!request.url.startsWith("/v1/")) return;
    if (request.method === "OPTIONS") return;
    await requireAuth(request, reply, deps.config, deps.pairingFetch);
    if (!request.auth) return;
    const authorization = request.headers.authorization;
    if (authorization?.startsWith("Bearer ")) {
      const tokenHash = hashApiKey(authorization.slice("Bearer ".length).trim());
      const scopes = oauthTokenScopes.get(tokenHash);
      const required = requiredOAuthScope(request.method, request.url);
      if (scopes && required && !scopes.has(required)) {
        return reply.code(403).send({
          error: { code: "FORBIDDEN", message: `OAuth token is missing scope ${required}` },
        });
      }
    }
    const result = await limiter.check(
      `${request.auth.tenantId}:${request.auth.principalId}`,
      deps.config.rateLimitPerMinute,
    );
    reply.header("x-ratelimit-remaining", String(result.remaining));
    if (!result.allowed) {
      metrics.rateLimited += 1;
      reply.header("retry-after", String(result.retryAfterSeconds));
      reply.code(429).send({
        error: { code: "RATE_LIMITED", message: "Too many requests", retryAfterSeconds: result.retryAfterSeconds },
      });
    }
    if (
      outboundEffectsDisabled(deps.config) &&
      !["GET", "HEAD", "OPTIONS"].includes(request.method) &&
      request.url.startsWith("/v1/")
    ) {
      return reply.code(503).send({
        error: {
          code: "OUTBOUND_EFFECTS_DISABLED",
          message: "outbound effects are disabled for restore validation",
        },
      });
    }
  });

  function canManageProviders(auth: {
    role: string;
    grants?: readonly string[];
    restrictedProjectId?: string | null;
  }): boolean {
    return !auth.restrictedProjectId && (auth.role === "admin" || grantsSatisfy(auth.grants, ["providers:manage"]));
  }
  function canManageWebSearch(auth: {
    role: string;
    grants?: readonly string[];
    restrictedProjectId?: string | null;
  }): boolean {
    return !auth.restrictedProjectId && (auth.role === "admin" || grantsSatisfy(auth.grants, ["web_search:manage"]));
  }
  function canManageTools(auth: {
    role: string;
    grants?: readonly string[];
    restrictedProjectId?: string | null;
  }): boolean {
    return !auth.restrictedProjectId && (auth.role === "admin" || grantsSatisfy(auth.grants, ["tools:write"]));
  }
  function canManageConnection(
    auth: { role: string; grants?: readonly string[]; restrictedProjectId?: string | null },
    compositeId: string,
  ): boolean {
    if (auth.restrictedProjectId) return false;
    if (auth.role === "admin") return true;
    const parsed = parseConnectionId(compositeId);
    if (!parsed) return false;
    const grant =
      parsed.kind === "provider"
        ? "providers:manage"
        : parsed.kind === "web-search"
          ? "web_search:manage"
          : "tools:write";
    return grantsSatisfy(auth.grants, [grant]);
  }
  const toolsAccessError = (reply: FastifyReply) => {
    reply.code(403);
    return { error: { code: "FORBIDDEN", message: "tools:write permission or admin role required" } };
  };

  app.get("/v1/auth/me", async (request) => {
    const auth = request.auth!;
    const defaultScope = await resolveScope(deps.db, auth, "projects:read");
    return {
      tenantId: auth.tenantId,
      principalId: auth.principalId,
      role: auth.role,
      grants: auth.grants,
      capabilities: {
        manageProviders: canManageProviders(auth),
        manageWebSearch: canManageWebSearch(auth),
        manageTools: canManageTools(auth),
      },
      serverVersion: deps.config.serverVersion ?? process.env.npm_package_version ?? "0.0.0",
      defaultScope: {
        projectId: defaultScope.projectId,
        environmentId: defaultScope.environmentId,
        projectName: defaultScope.projectName,
        environmentName: defaultScope.environmentName,
        isProduction: defaultScope.isProduction,
      },
    };
  });

  // ---------------------------------------------------------------------------
  // Projects, environments, delegated operator grants and discovery (AGT-07)
  // ---------------------------------------------------------------------------

  app.get("/v1/capabilities", async (request) => {
    const auth = request.auth!;
    const defaultScope = await resolveScope(deps.db, auth, "projects:read");
    const enabledModes = [deps.config.executionMode];
    return {
      tenantId: auth.tenantId,
      principalId: auth.principalId,
      role: auth.role,
      serverVersion: deps.config.serverVersion ?? process.env.npm_package_version ?? "0.0.0",
      apiVersion: "1.0",
      memory: {
        enabled: deps.config.memory?.enabled === true,
      },
      operationsInsights: {
        health: true,
        metrics: true,
        incidents: true,
        budgets: auth.role === "admin",
      },
      privateConnectivity: {
        enabled: deps.config.privateConnectivity?.enabled === true,
        outboundOnly: true,
      },
      enterprise: {
        identityFederation: deps.config.enterprise?.identityEnabled === true,
        secretResolvers: deps.config.enterprise?.secretResolversEnabled === true,
      },
      providerCatalogue: providerCatalogue(),
      providerConnections: {
        version: PROVIDER_CONNECTION_API_VERSION,
        supported: true,
        canManage: canManageProviders(auth),
        localEndpointsApproved: resolveProviderEndpointPolicy(deps.config).allowLocalEndpoints,
        defaultBinding: true,
        authorModelSelection: true,
        managedInference: {
          configured: Boolean(deps.config.managedInference?.endpointUrl),
          presetId: MANAGED_INFERENCE_PRESET_ID,
          model: MANAGED_INFERENCE_MODEL,
        },
      },
      webSearch: {
        canManage: canManageWebSearch(auth),
      },
      execution: {
        mode: deps.config.executionMode,
        enabledModes,
        engineConfigured: Boolean(deps.config.engine || deps.config.engines),
        queueConfigured: deps.config.executionMode === "queue",
        capabilities: workflowModeDiscovery(deps.config).capabilities,
        modes: workflowModeDiscovery(deps.config).modes,
      },
      evaluationTestCapabilities: {
        version: 1,
        enabled: deps.config.evaluationTestCapabilities === true,
        operations: deps.config.evaluationTestCapabilities === true ? ["state", "seed", "reset"] : [],
      },
      resourceKinds: [
        "project",
        "environment",
        "agent",
        "deployment",
        "tool",
        "knowledge_base",
        "mcp_connection",
        "session",
        "run",
        "operator_grant",
        "template_reference",
        "integration_package",
      ],
      operations: {
        projects: { read: true, write: auth.role === "admin" },
        environments: { read: true, write: auth.role === "admin" },
        operatorGrants: { read: true, write: auth.role === "admin" },
        templateReferences: { read: true, write: auth.role === "admin" },
        integrationPackages: {
          read: true,
          preview: true,
          install: auth.role === "admin",
        },
      },
      defaultScope: {
        projectId: defaultScope.projectId,
        environmentId: defaultScope.environmentId,
      },
    };
  });

  app.get("/v1/readiness", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "projects:read", requestedScope(request));
    const legacyDefault = legacyDefaultAllowed(scope);
    const scopeParams = [scope.tenantId, scope.projectId, scope.environmentId, legacyDefault];
    const agentCounts = await deps.db.one<{ agents: number; deployed: number }>(
      `select count(*)::int as agents,
              count(distinct d.agent_id)::int as deployed
       from agents a
       left join deployments d on d.agent_id = a.id and d.tenant_id = a.tenant_id
         and d.project_id = a.project_id and d.environment_id = a.environment_id
       where ${scopeFilterSql(scope, "a", { tenant: 1, project: 2, environment: 3, legacyDefault: 4 })}`,
      scopeParams,
    );
    const toolCount = await deps.db.one<{ count: number }>(
      `select count(*)::int as count from tools t
       where ${scopeFilterSql(scope, "t", { tenant: 1, project: 2, environment: 3, legacyDefault: 4 })}`,
      scopeParams,
    );
    const sessionCount = await deps.db.one<{ count: number }>(
      `select count(*)::int as count from sessions s
       where ${scopeFilterSql(scope, "s", { tenant: 1, project: 2, environment: 3, legacyDefault: 4 })}`,
      scopeParams,
    );
    const deterministicModel = deps.config.model.mode === "deterministic";
    let providerConfigured = deterministicModel;
    if (!providerConfigured) {
      try {
        const credential = await getProviderCredential(deps.db, scope.tenantId, secretsKeyFor(deps.config));
        providerConfigured = Boolean(credential);
      } catch {
        providerConfigured = false;
      }
    }
    const agents = agentCounts?.agents ?? 0;
    const deployed = agentCounts?.deployed ?? 0;
    const setupItems = [
      { id: "workspace", label: "Workspace bootstrap identity", done: true },
      { id: "scope", label: "Project and environment selected", done: true },
      {
        id: "model",
        label: deterministicModel ? "Deterministic model enabled" : "Model provider configured",
        done: providerConfigured,
      },
      { id: "agent", label: "Create a first agent", done: agents > 0 },
      { id: "deployment", label: "Deploy an agent", done: deployed > 0 },
    ];
    const canManage = auth.role === "admin";
    return {
      ready: true,
      scope: {
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        projectName: scope.projectName,
        environmentId: scope.environmentId,
        environmentName: scope.environmentName,
        isDefaultProject: scope.isDefaultProject,
        isDefaultEnvironment: scope.isDefaultEnvironment,
        isProduction: scope.isProduction,
        access: scope.via,
      },
      identity: {
        tenantId: auth.tenantId,
        principalId: auth.principalId,
        role: auth.role,
        canManage,
      },
      execution: {
        mode: deps.config.executionMode,
        enabledModes: [deps.config.executionMode],
        engineConfigured: Boolean(deps.config.engine || deps.config.engines),
        queueConfigured: deps.config.executionMode === "queue",
      },
      counts: {
        agents,
        deployedAgents: deployed,
        tools: toolCount?.count ?? 0,
        sessions: sessionCount?.count ?? 0,
      },
      setup: {
        complete: setupItems.every((item) => item.done),
        items: setupItems,
      },
      capabilities: {
        resourceKinds: [
          "project",
          "environment",
          "agent",
          "deployment",
          "tool",
          "knowledge_base",
          "mcp_connection",
          "session",
          "run",
          "operator_grant",
          "template_reference",
          "integration_package",
        ],
      },
    };
  });

  app.post("/v1/access/preview", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = request.auth!;
    const body = (request.body ?? {}) as {
      toolName?: unknown;
      tool?: unknown;
      arguments?: Record<string, unknown>;
      agentId?: unknown;
      sessionId?: unknown;
      deploymentId?: unknown;
      delegation?: unknown;
      activeStopConditions?: unknown;
    };
    const inlineTool =
      body.tool && typeof body.tool === "object" && !Array.isArray(body.tool)
        ? (body.tool as Record<string, unknown>)
        : undefined;
    const toolName =
      typeof body.toolName === "string" && body.toolName.trim()
        ? body.toolName.trim()
        : inlineTool && typeof inlineTool.name === "string"
          ? inlineTool.name.trim()
          : "";
    if (!toolName) {
      throw new ApiHttpError(400, "INVALID_REQUEST", "toolName is required", {
        fieldPath: "toolName",
        retryable: false,
      });
    }
    let delegationOverride: DelegationConstraints | undefined;
    if (body.delegation !== undefined && body.delegation !== null) {
      if (typeof body.delegation !== "object" || Array.isArray(body.delegation)) {
        throw new ApiHttpError(400, "INVALID_REQUEST", "delegation must be an object", {
          fieldPath: "delegation",
          retryable: false,
        });
      }
      const raw = body.delegation as Record<string, unknown>;
      const modes: DelegationMode[] = ["assistant", "supervised", "autonomous"];
      if (raw.mode !== undefined && !modes.includes(raw.mode as DelegationMode)) {
        throw new ApiHttpError(400, "INVALID_REQUEST", "delegation.mode is invalid", {
          fieldPath: "delegation.mode",
          retryable: false,
        });
      }
      delegationOverride = {
        ...(raw.mode !== undefined ? { mode: raw.mode as DelegationMode } : {}),
        ...(typeof raw.expiresAt === "string" ? { expiresAt: raw.expiresAt } : {}),
        ...(typeof raw.maxSpendUsd === "number" ? { maxSpendUsd: raw.maxSpendUsd } : {}),
        ...(typeof raw.maxActions === "number" ? { maxActions: raw.maxActions } : {}),
        ...(Array.isArray(raw.stopConditions)
          ? { stopConditions: raw.stopConditions.filter((entry): entry is string => typeof entry === "string") }
          : {}),
      };
    }
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    let accessible = true;
    let toolRef: AccessToolRef;
    if (inlineTool && typeof inlineTool.name === "string") {
      toolRef = {
        name: inlineTool.name,
        ...(typeof inlineTool.description === "string" ? { description: inlineTool.description } : {}),
        ...(inlineTool.risk ? { risk: inlineTool.risk as AccessToolRef["risk"] } : {}),
        ...(inlineTool.source ? { source: inlineTool.source as AccessToolRef["source"] } : {}),
        ...(typeof inlineTool.connectionId === "string" ? { connectionId: inlineTool.connectionId } : {}),
        ...(typeof inlineTool.target === "string" ? { target: inlineTool.target } : {}),
        ...(Array.isArray(inlineTool.requiredGrants)
          ? { requiredGrants: inlineTool.requiredGrants.filter((entry): entry is string => typeof entry === "string") }
          : {}),
      };
    } else {
      const row = await deps.db.one<{
        name: string;
        kind: string;
        config: Record<string, unknown> | null;
      }>(
        `select name, kind, config from tools where tenant_id = $1 and name = $2`,
        [scope.tenantId, toolName],
      );
      if (!row) {
        accessible = false;
        toolRef = { name: toolName, description: toolName };
      } else {
        const config = row.config ?? {};
        toolRef = {
          name: row.name,
          description: typeof config.description === "string" ? config.description : row.name,
          ...(config.risk ? { risk: config.risk as AccessToolRef["risk"] } : {}),
          ...(config.source ? { source: config.source as AccessToolRef["source"] } : {}),
          ...(typeof config.connectionId === "string" ? { connectionId: config.connectionId } : {}),
          ...(typeof config.target === "string" ? { target: config.target } : {}),
          ...(Array.isArray(config.requiredGrants)
            ? { requiredGrants: config.requiredGrants.filter((entry): entry is string => typeof entry === "string") }
            : {}),
        };
      }
    }
    const agentId = typeof body.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (agentId) {
      const agent = await deps.db.one(
        `select id from agents where id = $1 and tenant_id = $2`,
        [agentId, scope.tenantId],
      );
      if (!agent) accessible = false;
    }
    const deploymentId =
      typeof body.deploymentId === "string" && body.deploymentId.trim() ? body.deploymentId.trim() : null;
    if (deploymentId) {
      const deployment = await deps.db.one(
        `select id from deployments where id = $1 and tenant_id = $2`,
        [deploymentId, scope.tenantId],
      );
      if (!deployment) accessible = false;
    }
    const dbPolicy = await resolveApprovalPolicy(deps.db, scope.tenantId, {
      ...(agentId ? { agentId } : {}),
      ...(typeof body.sessionId === "string" && body.sessionId.trim()
        ? { sessionId: body.sessionId.trim() }
        : {}),
    });
    // Mirror execution: DB-resolved policy merged over the agent config policy.
    let policy = dbPolicy;
    if (!policy && agentId) {
      const version = await deps.db.one<{ config: AgentVersionConfig }>(
        `select av.config from agent_versions av join agents a on a.id = av.agent_id
         where a.tenant_id = $1 and av.agent_id = $2 and av.published = true
         order by av.version desc limit 1`,
        [scope.tenantId, agentId],
      );
      policy = version?.config.approvalPolicy;
    }
    const controls = await resolveAccessControls(deps.db, {
      tenantId: scope.tenantId,
      principalId: auth.principalId,
      deploymentId,
    });
    const decision = evaluateEffectiveAccess({
      tenantId: scope.tenantId,
      principalId: auth.principalId,
      grants: auth.grants,
      accessible,
      tool: toolRef,
      args: (body.arguments ?? {}) as never,
      policy,
      delegation: delegationOverride ?? controls.delegation,
      workspacePaused: controls.workspacePaused,
      deploymentPaused: controls.deploymentPaused,
      activeStopConditions: Array.isArray(body.activeStopConditions)
        ? body.activeStopConditions.filter((entry): entry is string => typeof entry === "string")
        : undefined,
      usage: controls.usage,
    });
    return {
      decision: decision.decision,
      reasonCode: decision.reasonCode,
      reason: decision.reason,
      risk: decision.risk,
      hardDeny: decision.hardDeny,
      ...(decision.matchedRuleId ? { matchedRuleId: decision.matchedRuleId } : {}),
      ...(decision.delegationMode ? { delegationMode: decision.delegationMode } : {}),
    };
  });

  // ---------------------------------------------------------------------------
  // Agent-centric workspace lifecycle: optional project groups, server-bound
  // key restrictions, one current draft and one live pointer per agent.
  // Legacy explicitly scoped routes remain available as a compatibility path.
  // ---------------------------------------------------------------------------

  interface WorkspaceAgentBaseRow {
    id: string;
    tenant_id: string;
    name: string;
    project_id: string | null;
    environment_id: string | null;
    lifecycle_mode: boolean;
    created_via: string | null;
    created_at: Date | string;
    updated_at: Date | string;
  }

  interface WorkspaceAgentLoaded {
    agent: WorkspaceAgentBaseRow;
    scope: ResolvedScope;
    permissions: ReturnType<typeof workspacePermissions>;
  }

  const safeWorkspaceAttribution = (value: string | null | undefined): string | null => {
    if (!value) return null;
    const trimmed = value.trim().slice(0, 120);
    if (!trimmed) return null;
    if (trimmed === "ui-login") return "console";
    if (trimmed.startsWith("oauth:")) return trimmed;
    return redactSecrets(trimmed).replace(/\bsk_[A-Za-z0-9_-]{6,}\b/g, "[redacted]");
  };

  const workspaceActionDenied = (action: string): never => {
    throw new ApiHttpError(403, "FORBIDDEN", `Caller lacks the grant required to ${action} this agent`, {
      retryable: false,
    });
  };

  const assertWorkspaceAction = (
    permissions: ReturnType<typeof workspacePermissions>,
    action: "read" | "author" | "test" | "deploy" | "invoke",
  ) => {
    if (!permissions[action]) workspaceActionDenied(action);
  };

  const workspaceOperatorCoverage = async (auth: AuthContext, agent: WorkspaceAgentBaseRow) => {
    const grants = await activeOperatorGrants(deps.db, auth);
    const covering = grants.filter((grant) => {
      if (grant.workspace_tenant_id !== agent.tenant_id) return false;
      if (agent.project_id === null) {
        return grant.project_id === null && grant.environment_id === null;
      }
      if (grant.project_id !== null && grant.project_id !== agent.project_id) return false;
      if (grant.environment_id !== null) {
        return agent.environment_id !== null && grant.environment_id === agent.environment_id;
      }
      return true;
    });
    return covering;
  };

  async function resolveWorkspaceAgentScope(
    auth: AuthContext,
    agent: WorkspaceAgentBaseRow,
  ): Promise<{ scope: ResolvedScope; permissions: ReturnType<typeof workspacePermissions> }> {
    if (agent.tenant_id !== auth.tenantId) {
      const grants = await workspaceOperatorCoverage(auth, agent);
      if (grants.length === 0) {
        throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
      }
      const grantIds = grants.map((grant) => grant.id);
      const grantPermissions = [...new Set(grants.flatMap((grant) => grant.grants ?? []))];
      const project = agent.project_id
        ? await deps.db.one<{ name: string; is_default: boolean }>(
            `select name, is_default from projects where id = $1 and tenant_id = $2`,
            [agent.project_id, agent.tenant_id],
          )
        : undefined;
      const env = agent.environment_id
        ? await deps.db.one<{ name: string; is_default: boolean; is_production: boolean }>(
            `select name, is_default, is_production from environments where id = $1 and project_id = $2 and tenant_id = $3`,
            [agent.environment_id, agent.project_id, agent.tenant_id],
          )
        : undefined;
      const scope: ResolvedScope = {
        tenantId: agent.tenant_id,
        projectId: agent.project_id ?? "",
        environmentId: agent.environment_id ?? "",
        projectName: project?.name ?? "Ungrouped",
        environmentName: env?.name ?? "Default",
        isDefaultProject: Boolean(project?.is_default),
        isDefaultEnvironment: Boolean(env?.is_default),
        isProduction: Boolean(env?.is_production),
        via: "operator-grant",
        grantIds,
        grantPermissions,
        actorTenantId: auth.tenantId,
        actorPrincipalId: auth.principalId,
      };
      return {
        scope,
        permissions: workspacePermissions(auth, { via: "operator-grant", grantPermissions }),
      };
    }
    if (auth.restrictedProjectId && agent.project_id !== auth.restrictedProjectId) {
      throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
    }
    if (agent.project_id) {
      const project = await deps.db.one<{ id: string; name: string; is_default: boolean; archived_at: Date | null }>(
        `select id, name, is_default, archived_at from projects where id = $1 and tenant_id = $2`,
        [agent.project_id, agent.tenant_id],
      );
      if (!project || project.archived_at) {
        throw new ApiHttpError(404, "NOT_FOUND", "agent group not found", { retryable: false });
      }
      let environmentId = agent.environment_id;
      let environmentName: string;
      let environmentDefault: boolean;
      let environmentProduction: boolean;
      if (environmentId) {
        const environment = await deps.db.one<{
          name: string;
          is_default: boolean;
          is_production: boolean;
        }>(
          `select name, is_default, is_production from environments
           where id = $1 and project_id = $2 and tenant_id = $3`,
          [environmentId, agent.project_id, agent.tenant_id],
        );
        if (!environment) {
          throw new ApiHttpError(404, "NOT_FOUND", "agent environment binding is missing", { retryable: false });
        }
        environmentName = environment.name;
        environmentDefault = environment.is_default;
        environmentProduction = environment.is_production;
      } else {
        const ensured = await deps.db.tx((client) =>
          ensureProjectEnvironment(client, agent.tenant_id, agent.project_id!),
        );
        environmentId = ensured.id;
        environmentName = ensured.name;
        environmentDefault = ensured.isDefault;
        environmentProduction = ensured.isProduction;
      }
      const scope: ResolvedScope = {
        tenantId: agent.tenant_id,
        projectId: project.id,
        environmentId,
        projectName: project.name,
        environmentName,
        isDefaultProject: project.is_default,
        isDefaultEnvironment: environmentDefault,
        isProduction: environmentProduction,
        via: "member",
        grantIds: [],
        grantPermissions: [],
        actorTenantId: auth.tenantId,
        actorPrincipalId: auth.principalId,
      };
      return { scope, permissions: workspacePermissions(auth) };
    }
    // Ungrouped agents use the tenant's internal default scope for execution,
    // storage scopes and legacy compatibility; grouping remains null.
    const defaults = await deps.db.tx(async (client) => {
      const ids = await ensureDefaultScope(client, agent.tenant_id);
      const row = await client.query<{
        project_name: string;
        project_default: boolean;
        environment_name: string;
        environment_default: boolean;
        environment_production: boolean;
      }>(
        `select p.name as project_name, p.is_default as project_default,
                e.name as environment_name, e.is_default as environment_default,
                e.is_production as environment_production
         from projects p join environments e on e.project_id = p.id and e.tenant_id = p.tenant_id
         where p.id = $1 and e.id = $2 and p.tenant_id = $3`,
        [ids.projectId, ids.environmentId, agent.tenant_id],
      );
      return { ids, info: row.rows[0] };
    });
    const scope: ResolvedScope = {
      tenantId: agent.tenant_id,
      projectId: defaults.ids.projectId,
      environmentId: defaults.ids.environmentId,
      projectName: defaults.info?.project_name ?? "Default project",
      environmentName: defaults.info?.environment_name ?? "Default environment",
      isDefaultProject: defaults.info?.project_default ?? true,
      isDefaultEnvironment: defaults.info?.environment_default ?? true,
      isProduction: defaults.info?.environment_production ?? false,
      via: "member",
      grantIds: [],
      grantPermissions: [],
      actorTenantId: auth.tenantId,
      actorPrincipalId: auth.principalId,
    };
    return { scope, permissions: workspacePermissions(auth) };
  }

  async function loadWorkspaceAgent(
    auth: AuthContext,
    id: string,
    action: "read" | "author" | "test" | "deploy" | "invoke" | null = "read",
  ): Promise<WorkspaceAgentLoaded> {
    const agent = await deps.db.one<WorkspaceAgentBaseRow>(
      `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
              created_via, created_at, updated_at
       from agents where id = $1`,
      [id],
    );
    if (!agent) throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
    const resolved = await resolveWorkspaceAgentScope(auth, agent);
    if (action) assertWorkspaceAction(resolved.permissions, action);
    return { agent, ...resolved };
  }

  const workspaceAgentSummarySelect = `
    select a.id, a.tenant_id, a.name, a.created_at, a.updated_at, a.project_id, a.environment_id,
           a.lifecycle_mode, a.created_via,
           p.name as project_name, p.is_default as project_is_default,
           p.archived_at as project_archived_at,
           d.id as draft_id, d.revision as draft_revision, d.config as draft_config,
           d.config_hash as draft_config_hash, d.base_version_id as draft_base_version_id,
           d.base_version as draft_base_version, d.updated_at as draft_updated_at,
           d.published_version_id as draft_published_version_id,
           live.deployment_id as live_deployment_id, live.pointer_revision as live_pointer_revision,
           live.deployment_paused as live_paused, live.updated_at as live_updated_at,
           dv.id as live_version_id, dv.version as live_version, dv.config as live_version_config,
           dv.config_hash as live_version_config_hash,
           v.id as latest_version_id, v.version as latest_version,
           v.config as latest_version_config, v.config_hash as latest_version_config_hash,
           own.created_by_tenant_id as created_by_tenant_id,
           own.created_by_principal_id as created_by_principal_id
    from agents a
    left join projects p on p.id = a.project_id and p.tenant_id = a.tenant_id
    left join lateral (
      select dr.* from agent_drafts dr
      where dr.agent_id = a.id and dr.archived_at is null
      order by dr.lifecycle_current desc, dr.updated_at desc, dr.created_at desc
      limit 1
    ) d on true
    left join lateral (
      select ep.deployment_id, ep.revision as pointer_revision, ep.updated_at,
             dep.paused as deployment_paused
      from environment_pointers ep
      join deployments dep on dep.id = ep.deployment_id and dep.agent_id = ep.agent_id
      where ep.agent_id = a.id and ep.tenant_id = a.tenant_id
      order by ep.updated_at desc, ep.revision desc
      limit 1
    ) live on true
    left join agent_versions dv on dv.id = (
      select dep.version_id from deployments dep where dep.id = live.deployment_id
    )
    left join lateral (
      select av.id, av.version, av.config, av.config_hash
      from agent_versions av
      where av.agent_id = a.id and av.version > 0
      order by av.version desc limit 1
    ) v on true
    left join ownership_links own on own.resource_type = 'agent' and own.resource_id = a.id
  `;

  const serializeWorkspaceAgentSummary = (
    row: Record<string, unknown>,
    permissions: ReturnType<typeof workspacePermissions>,
  ) => {
    const isolatedGroupId =
      row.project_id && row.project_is_default === false && !row.project_archived_at
        ? String(row.project_id)
        : null;
    const project = isolatedGroupId
      ? { id: isolatedGroupId, name: String(row.project_name ?? "") }
      : null;
    const live =
      row.live_deployment_id && row.live_version_id
        ? {
            deploymentId: String(row.live_deployment_id),
            versionId: String(row.live_version_id),
            version: Number(row.live_version),
            pointerRevision: Number(row.live_pointer_revision ?? 0),
            paused: Boolean(row.live_paused),
            updatedAt: isoOrNull(row.live_updated_at),
          }
        : null;
    const liveConfigHash = row.live_version_config_hash ? String(row.live_version_config_hash) : null;
    const draft =
      row.draft_id
        ? {
            id: String(row.draft_id),
            revision: Number(row.draft_revision),
            configHash: String(row.draft_config_hash),
            config: row.draft_config ?? null,
            baseVersionId: row.draft_base_version_id ? String(row.draft_base_version_id) : null,
            baseVersion: row.draft_base_version === null || row.draft_base_version === undefined
              ? null
              : Number(row.draft_base_version),
            publishedVersionId: row.draft_published_version_id
              ? String(row.draft_published_version_id)
              : null,
            updatedAt: isoOrNull(row.draft_updated_at),
            staleBase: Boolean(
              live &&
                row.draft_base_version_id &&
                String(row.draft_base_version_id) !== String(row.live_version_id) &&
                String(row.draft_config_hash) !== liveConfigHash,
            ),
          }
        : null;
    const configHash = draft?.configHash ?? (row.latest_version_config_hash ? String(row.latest_version_config_hash) : null);
    let changeStatus: "draft_only" | "no_changes" | "pending_changes" = "draft_only";
    if (live) {
      changeStatus = configHash && configHash === liveConfigHash ? "no_changes" : "pending_changes";
    }
    const state = live?.paused ? "paused" : changeStatus;
    const createdBy = {
      principalId: row.created_by_principal_id ? String(row.created_by_principal_id) : null,
      integration: safeWorkspaceAttribution(row.created_via ? String(row.created_via) : null),
      tenantId: row.created_by_tenant_id ? String(row.created_by_tenant_id) : null,
    };
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      name: String(row.name),
      lifecycleMode: Boolean(row.lifecycle_mode),
      projectId: isolatedGroupId,
      project,
      draftRevision: draft?.revision ?? null,
      draft,
      live,
      liveVersion: live?.version ?? null,
      pointerRevision: live?.pointerRevision ?? 0,
      paused: live?.paused ?? false,
      changeStatus,
      state,
      configHash,
      createdBy,
      createdAt: isoOrNull(row.created_at),
      updatedAt: isoOrNull(row.updated_at),
      can: {
        read: permissions.read,
        author: permissions.author,
        test: permissions.test,
        deploy: permissions.deploy,
        invoke: permissions.invoke,
      },
    };
  };

  const serializeWorkspaceAgentDetail = async (
    loaded: WorkspaceAgentLoaded,
  ) => {
    const row = await deps.db.one<Record<string, unknown>>(
      `${workspaceAgentSummarySelect} where a.id = $1`,
      [loaded.agent.id],
    );
    if (!row) throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
    const summary = serializeWorkspaceAgentSummary(row, loaded.permissions);
    let detailDraft: Record<string, unknown> | null = summary.draft ? { ...summary.draft } : null;
    if (detailDraft?.id) {
      const lastTest = await deps.db.one<Record<string, unknown>>(
        `select * from agent_draft_test_runs
         where draft_id = $1 and tenant_id = $2
         order by created_at desc limit 1`,
        [String(detailDraft.id), loaded.agent.tenant_id],
      );
      if (lastTest) {
        detailDraft = {
          ...detailDraft,
          lastTestRun: {
            id: lastTest.id,
            draftId: lastTest.draft_id,
            agentId: lastTest.agent_id,
            configHash: lastTest.config_hash,
            mode: lastTest.mode,
            status: lastTest.status,
            runId: lastTest.run_id ?? null,
            output: lastTest.output ?? null,
            resultDigest: lastTest.result_digest ?? null,
            sideEffects: lastTest.side_effects ?? [],
            createdByPrincipalId: lastTest.created_by_principal_id ?? null,
            createdAt: isoOrNull(lastTest.created_at),
            completedAt: isoOrNull(lastTest.completed_at),
          },
          testStale: lastTest.config_hash !== detailDraft.configHash,
        } as Record<string, unknown>;
      } else {
        detailDraft = { ...detailDraft, lastTestRun: null, testStale: false };
      }
    }
    const versions = await deps.db.query<Record<string, unknown>>(
      `select av.id, av.version, av.config_hash, av.published, av.created_at,
              av.config->'model'->>'model' as model,
              av.config->'model'->>'connectionId' as connection_id,
              exists (
                select 1 from deployments d
                where d.agent_id = av.agent_id and d.version_id = av.id and d.tenant_id = $2
              ) as has_deployment,
              exists (
                select 1 from deployment_history h
                join deployments d on d.id = h.deployment_id
                where h.agent_id = av.agent_id and h.tenant_id = $2 and d.version_id = av.id
                  and h.action in ('activated', 'promoted', 'rolled_back')
              ) as activated,
              (
                select max(h.created_at) from deployment_history h
                join deployments d on d.id = h.deployment_id
                where h.agent_id = av.agent_id and h.tenant_id = $2 and d.version_id = av.id
                  and h.action in ('activated', 'promoted', 'rolled_back')
              ) as last_activated_at,
              (
                select max(d.created_at) from deployments d
                where d.agent_id = av.agent_id and d.version_id = av.id and d.tenant_id = $2
              ) as first_deployment_at
       from agent_versions av
       where av.agent_id = $1 and av.version > 0
       order by av.version desc`,
      [loaded.agent.id, loaded.agent.tenant_id],
    );
    const history = await deps.db.query<Record<string, unknown>>(
      `select h.*, d.version_id, av.version as version,
              exists (
                select 1 from environment_pointers ep
                where ep.agent_id = h.agent_id and ep.tenant_id = h.tenant_id
                  and ep.deployment_id = h.deployment_id
              ) as still_live
       from deployment_history h
       left join deployments d on d.id = h.deployment_id
       left join agent_versions av on av.id = d.version_id
       where h.agent_id = $1 and h.tenant_id = $2
       order by h.created_at desc, h.id desc limit 100`,
      [loaded.agent.id, loaded.agent.tenant_id],
    );
    const agentRow = await deps.db.one<{ lifecycle_mode: boolean }>(
      `select lifecycle_mode from agents where id = $1`,
      [loaded.agent.id],
    );
    type LiveSummary = NonNullable<typeof summary.live>;
    let liveDetail:
      | (LiveSummary & { model?: string | null; connectionId?: string | null })
      | null = summary.live ?? null;
    if (summary.live?.versionId) {
      const liveVersion = await deps.db.one<{
        config: { model?: { model?: string; connectionId?: string } };
      }>(`select config from agent_versions where id = $1`, [summary.live.versionId]);
      liveDetail = {
        ...summary.live,
        model: liveVersion?.config?.model?.model ?? null,
        connectionId: liveVersion?.config?.model?.connectionId ?? null,
      };
    }
    return {
      agent: {
        ...summary,
        draft: detailDraft,
        live: liveDetail,
        lifecycleMode: agentRow?.lifecycle_mode ?? summary.lifecycleMode,
      },
      draft: detailDraft,
      live: liveDetail,
      versions: versions.map((version) => ({
        id: String(version.id),
        version: Number(version.version),
        configHash: String(version.config_hash),
        published: Boolean(version.published),
        hasDeployment: Boolean(version.has_deployment),
        activated: Boolean(version.activated),
        currentlyLive: summary.live?.versionId === String(version.id),
        model: version.model ? String(version.model) : null,
        connectionId: version.connection_id ? String(version.connection_id) : null,
        createdAt: isoOrNull(version.created_at),
        firstDeploymentAt: isoOrNull(version.first_deployment_at),
        lastActivatedAt: isoOrNull(version.last_activated_at),
      })),
      history: history.map((entry) => ({
        ...serializeHistory(entry),
        versionId: entry.version_id ? String(entry.version_id) : null,
        version: entry.version ? Number(entry.version) : null,
        stillLive: Boolean(entry.still_live),
      })),
    };
  };

  async function issueWorkspaceAgentDraft(
    client: PoolClient,
    input: {
      tenantId: string;
      agentId: string;
      projectId: string | null;
      environmentId: string | null;
      name: string;
      config: AgentVersionConfig;
      baseVersionId: string | null;
      baseVersion: number | null;
      principalId: string;
    },
  ): Promise<Record<string, unknown>> {
    await client.query(
      `update agent_drafts
       set lifecycle_current = false
       where tenant_id = $1 and agent_id = $2 and lifecycle_current = true and archived_at is null`,
      [input.tenantId, input.agentId],
    );
    const id = randomUUID();
    const inserted = await client.query<Record<string, unknown>>(
      `insert into agent_drafts(
         id, tenant_id, agent_id, project_id, environment_id, name, config, config_hash,
         base_version_id, base_version, created_by_principal_id, lifecycle_current
       ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, true)
       returning *`,
      [
        id,
        input.tenantId,
        input.agentId,
        input.projectId,
        input.environmentId,
        input.name,
        JSON.stringify(input.config),
        hashConfig(input.config),
        input.baseVersionId,
        input.baseVersion,
        input.principalId,
      ],
    );
    return inserted.rows[0]!;
  }

  app.get("/v1/projects", async (request) => {
    const auth = request.auth!;
    const query = request.query as Record<string, unknown>;
    const { limit, cursor } = parsePagination(query);
    const workspaceFilter = typeof query.workspaceTenantId === "string" && query.workspaceTenantId ? query.workspaceTenantId : null;
    const grants = await activeOperatorGrants(deps.db, auth, "projects:read");
    if (
      workspaceFilter &&
      workspaceFilter !== auth.tenantId &&
      !grants.some((grant) => grant.workspace_tenant_id === workspaceFilter)
    ) {
      throw new ApiHttpError(404, "NOT_FOUND", "workspace not found", { retryable: false });
    }
    const grantIds = grants.map((grant) => grant.id);
    const binding = scopedCursorBinding(auth, null, { workspaceFilter }, grantIds);
    const position = cursor ? cursorCodec.decode(cursor, binding) : undefined;
    const rows = await deps.db.query<Record<string, unknown>>(
      `select p.*, case when p.tenant_id = $1 then 'owner' else 'delegated' end as access
       from projects p
       where (
         p.tenant_id = $1
         or exists (
           select 1 from operator_grants g
           where g.id = any($2::text[])
             and g.workspace_tenant_id = p.tenant_id
             and (g.project_id is null or g.project_id = p.id)
         )
       )
       and p.archived_at is null
       and ($3::text is null or p.tenant_id = $3)
       and (
         $4::timestamptz is null
         or p.created_at < $4::timestamptz
         or (p.created_at = $4::timestamptz and p.id < $5)
       )
       order by p.created_at desc, p.id desc
       limit $6`,
      [auth.tenantId, grantIds, workspaceFilter, position?.sort ?? null, position?.id ?? null, limit + 1],
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    return {
      projects: page.map(serializeProject),
      ...(hasMore && last
        ? {
            nextCursor: cursorCodec.encode(binding, {
              sort: new Date(last.created_at as string | Date).toISOString(),
              id: String(last.id),
            }),
          }
        : {}),
    };
  });

  app.post("/v1/projects", async (request, reply) => {
    const auth = request.auth!;
    requireAdmin(auth);
    const body = (request.body ?? {}) as { name?: unknown; description?: unknown };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 200) {
      throw new ApiHttpError(400, "INVALID_PROJECT", "name is required and must be at most 200 characters", {
        fieldPath: "name",
        retryable: false,
      });
    }
    const description =
      body.description === undefined || body.description === null
        ? null
        : typeof body.description === "string"
          ? body.description.trim().slice(0, 2000)
          : (() => {
              throw new ApiHttpError(400, "INVALID_PROJECT", "description must be a string", {
                fieldPath: "description",
                retryable: false,
              });
            })();
    const result = await executeIdempotentMutation(
      deps.db,
      request,
      auth,
      {
        scope: "POST /v1/projects",
        payload: { name, description },
        run: async (client) => {
          const duplicate = await client.query(
            `select id from projects where tenant_id = $1 and lower(name) = lower($2)`,
            [auth.tenantId, name],
          );
          if (duplicate.rows.length > 0) {
            throw new ApiHttpError(409, "PROJECT_EXISTS", "A project with that name already exists", {
              fieldPath: "name",
              retryable: false,
            });
          }
          const id = randomUUID();
          const inserted = await client.query<Record<string, unknown>>(
            `insert into projects(id, tenant_id, name, description)
             values ($1, $2, $3, $4)
             returning *`,
            [id, auth.tenantId, name, description],
          );
          const row = inserted.rows[0]!;
          await audit(client, auth, "project.create", "project", id, { name });
          return { status: 201, resourceId: id, body: { project: serializeProject(row) } };
        },
      },
    );
    reply.code(result.status);
    reply.header("etag", etagForRevision(1));
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.get("/v1/projects/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const grants = await activeOperatorGrants(deps.db, auth, "projects:read");
    const grantIds = grants.map((grant) => grant.id);
    const row = await deps.db.one<Record<string, unknown>>(
      `select p.*, case when p.tenant_id = $1 then 'owner' else 'delegated' end as access
       from projects p
       where p.id = $2
         and p.archived_at is null
         and (
           p.tenant_id = $1
           or exists (
             select 1 from operator_grants g
             where g.id = any($3::text[])
               and g.workspace_tenant_id = p.tenant_id
               and (g.project_id is null or g.project_id = p.id)
           )
         )`,
      [auth.tenantId, id, grantIds],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "project not found" } };
    }
    reply.header("etag", etagForRevision(Number(row.revision)));
    return { project: serializeProject(row) };
  });

  app.patch("/v1/projects/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const expected = parseExpectedRevision(request, body);
    if (expected === undefined) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "If-Match or revision is required", {
        fieldPath: "revision",
        retryable: false,
      });
    }
    const name = body.name === undefined ? undefined : typeof body.name === "string" ? body.name.trim() : "";
    if (name !== undefined && (!name || name.length > 200)) {
      throw new ApiHttpError(400, "INVALID_PROJECT", "name must be 1-200 characters", {
        fieldPath: "name",
        retryable: false,
      });
    }
    const description = body.description === undefined ? undefined : body.description === null ? null : typeof body.description === "string" ? body.description.trim().slice(0, 2000) : undefined;
    if (body.description !== undefined && description === undefined) {
      throw new ApiHttpError(400, "INVALID_PROJECT", "description must be a string or null", {
        fieldPath: "description",
        retryable: false,
      });
    }
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: `PATCH /v1/projects/${id}`,
      payload: { name, description, expected },
      run: async (client) => {
        const current = await client.query<Record<string, unknown>>(
          `select * from projects where id = $1 and tenant_id = $2 for update`,
          [id, auth.tenantId],
        );
        if (current.rows.length === 0 || (current.rows[0]! as { archived_at?: unknown }).archived_at) {
          throw new ApiHttpError(404, "NOT_FOUND", "project not found", { retryable: false });
        }
        const row = current.rows[0]!;
        requireWorkspaceAdmin(auth, String(row.tenant_id));
        if (Number(row.revision) !== expected) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "project was updated concurrently", {
            retryable: false,
            details: { currentRevision: Number(row.revision) },
          });
        }
        if (name !== undefined) {
          const duplicate = await client.query(
            `select id from projects where tenant_id = $1 and lower(name) = lower($2) and id <> $3`,
            [auth.tenantId, name, id],
          );
          if (duplicate.rows.length > 0) {
            throw new ApiHttpError(409, "PROJECT_EXISTS", "A project with that name already exists", {
              fieldPath: "name",
              retryable: false,
            });
          }
        }
        const updated = await client.query<Record<string, unknown>>(
          `update projects
           set name = coalesce($3, name),
               description = case when $4::boolean then $5::text else description end,
               revision = revision + 1,
               updated_at = now()
           where id = $1 and tenant_id = $2 and revision = $6
           returning *`,
          [id, auth.tenantId, name ?? null, description !== undefined, description ?? null, expected],
        );
        if (updated.rows.length === 0) throw new ApiHttpError(409, "REVISION_CONFLICT", "project was updated concurrently", { retryable: false });
        const next = updated.rows[0]!;
        await audit(client, auth, "project.update", "project", id, { revision: Number(next.revision) });
        return { status: 200, resourceId: id, body: { project: serializeProject(next) } };
      },
    });
    reply.code(result.status);
    reply.header("etag", etagForRevision(Number((result.body as { project: Record<string, unknown> }).project.revision)));
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.delete("/v1/projects/:id", async (request, reply) => {
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const query = (request.query ?? {}) as Record<string, unknown>;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const ungroup = query.ungroup === "true" || query.ungroup === "1" || body.ungroup === true;
    const reassignRaw = body.reassignTo ?? query.reassignTo;
    let reassignTo: string | null = null;
    if (reassignRaw !== undefined && reassignRaw !== null && reassignRaw !== "") {
      if (typeof reassignRaw !== "string") {
        throw new ApiHttpError(400, "INVALID_PROJECT_REMOVAL", "reassignTo must be a project id", {
          fieldPath: "reassignTo",
          retryable: false,
        });
      }
      reassignTo = reassignRaw.trim();
    }
    if (ungroup && reassignTo) {
      throw new ApiHttpError(400, "INVALID_PROJECT_REMOVAL", "choose either ungroup or reassignTo, not both", {
        retryable: false,
      });
    }
    if (auth.restrictedProjectId && auth.restrictedProjectId !== id) {
      throw new ApiHttpError(403, "KEY_PROJECT_RESTRICTED", "API key is restricted to another group", { retryable: false });
    }
    const result = await executeIdempotentMutation<Record<string, unknown>>(deps.db, request, auth, {
      scope: `DELETE /v1/projects/${id}`,
      payload: { ungroup, reassignTo },
      run: async (client) => {
        const projectResult = await client.query<{
          id: string;
          name: string;
          tenant_id: string;
          is_default: boolean;
          archived_at: Date | null;
        }>(
          `select id, name, tenant_id, is_default, archived_at from projects
           where id = $1 and tenant_id = $2 for update`,
          [id, auth.tenantId],
        );
        const project = projectResult.rows[0];
        if (!project || project.archived_at) {
          throw new ApiHttpError(404, "NOT_FOUND", "project not found", { retryable: false });
        }
        if (project.is_default) {
          throw new ApiHttpError(400, "DEFAULT_PROJECT_IMMUTABLE", "The internal default project cannot be removed", {
            retryable: false,
          });
        }
        if (reassignTo === id) {
          throw new ApiHttpError(400, "INVALID_PROJECT_REMOVAL", "reassignTo must name a different project", {
            fieldPath: "reassignTo",
            retryable: false,
          });
        }
        let destination: { id: string; is_default: boolean } | null = null;
        if (reassignTo) {
          const destinationResult = await client.query<{ id: string; is_default: boolean }>(
            `select id, is_default from projects
             where id = $1 and tenant_id = $2 and archived_at is null`,
            [reassignTo, auth.tenantId],
          );
          destination = destinationResult.rows[0] ?? null;
          if (!destination) {
            throw new ApiHttpError(404, "NOT_FOUND", "destination project not found", {
              fieldPath: "reassignTo",
              retryable: false,
            });
          }
          if (destination.is_default) {
            throw new ApiHttpError(400, "INVALID_PROJECT_REMOVAL", "reassignTo cannot be the internal default project; use ungroup instead", {
              fieldPath: "reassignTo",
              retryable: false,
            });
          }
          if (auth.restrictedProjectId && auth.restrictedProjectId !== destination.id) {
            throw new ApiHttpError(403, "KEY_PROJECT_RESTRICTED", "API key is restricted to another group", { retryable: false });
          }
        }
        const agents = await client.query<{
          id: string;
          project_id: string | null;
          environment_id: string | null;
          lifecycle_mode: boolean;
        }>(
          `select id, project_id, environment_id, lifecycle_mode from agents
           where tenant_id = $1 and project_id = $2 order by id for update`,
          [auth.tenantId, id],
        );
        if (agents.rows.length > 0 && !ungroup && !destination) {
          throw new ApiHttpError(
            409,
            "PROJECT_NOT_EMPTY",
            "This project still contains agents. Reassign them to another project or pass ungroup=true; no agents or history were removed.",
            { retryable: false, details: { agentCount: agents.rows.length, agentIds: agents.rows.map((row) => row.id) } },
          );
        }
        let destinationEnvironmentId: string | null = null;
        if (destination) {
          const environment = await ensureProjectEnvironment(client, auth.tenantId, destination.id);
          destinationEnvironmentId = environment.id;
        }
        let movedAgents = 0;
        for (const agent of agents.rows) {
          const dependencyCount = await client.query<{ count: number }>(
            `select (
               (select count(*)::int from deployments where agent_id = $1 and tenant_id = $2)
               + (select count(*)::int from deployment_history where agent_id = $1 and tenant_id = $2)
               + (select count(*)::int from environment_pointers where agent_id = $1 and tenant_id = $2)
             )::int as count`,
            [agent.id, auth.tenantId],
          );
          if (Number(dependencyCount.rows[0]?.count ?? 0) > 0) {
            throw new ApiHttpError(
              409,
              "AGENT_MOVE_BLOCKED",
              "A project containing agents with deployment history cannot be reassigned or ungrouped safely; move draft-only agents first or keep the project.",
              {
                retryable: false,
                details: { agentId: agent.id, fromProjectId: id, toProjectId: destination?.id ?? null },
              },
            );
          }
          await client.query(
            `update agents set project_id = $2, environment_id = $3, updated_at = now()
             where id = $1 and tenant_id = $4`,
            [agent.id, destination?.id ?? null, destinationEnvironmentId, auth.tenantId],
          );
          await client.query(
            `update agent_drafts set project_id = $2, environment_id = $3, updated_at = now()
             where tenant_id = $1 and agent_id = $4 and archived_at is null`,
            [auth.tenantId, destination?.id ?? null, destinationEnvironmentId, agent.id],
          );
          await client.query(
            `update ownership_links set project_id = $2, environment_id = $3
             where resource_type = 'agent' and resource_id = $1`,
            [agent.id, destination?.id ?? null, destinationEnvironmentId],
          );
          movedAgents += 1;
        }
        // Remove the group from listings without cascading agents, draft
        // history or other resources that still reference the project row.
        await client.query(
          `update projects
           set archived_at = now(),
               name = left($2 || ' [archived ' || id || ']', 240),
               revision = revision + 1,
               updated_at = now()
           where id = $1 and tenant_id = $3`,
          [id, project.name, auth.tenantId],
        );
        await audit(client, auth, "project.delete", "project", id, {
          name: project.name,
          reassignedAgents: movedAgents,
          reassignTo: destination?.id ?? null,
          ungroup,
          archived: true,
        });
        return {
          status: 200,
          resourceId: id,
          body: {
            deleted: true,
            archived: true,
            projectId: id,
            reassignedAgents: movedAgents,
            reassignTo: destination?.id ?? null,
            ungrouped: ungroup,
          },
        };
      },
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.get("/v1/environments", async (request) => {
    const auth = request.auth!;
    const query = request.query as Record<string, unknown>;
    const { limit, cursor } = parsePagination(query);
    const projectFilter = typeof query.projectId === "string" && query.projectId ? query.projectId : null;
    const workspaceFilter = typeof query.workspaceTenantId === "string" && query.workspaceTenantId ? query.workspaceTenantId : null;
    const grants = await activeOperatorGrants(deps.db, auth, "projects:read");
    if (
      workspaceFilter &&
      workspaceFilter !== auth.tenantId &&
      !grants.some((grant) => grant.workspace_tenant_id === workspaceFilter)
    ) {
      throw new ApiHttpError(404, "NOT_FOUND", "workspace not found", { retryable: false });
    }
    if (projectFilter) {
      const project = await deps.db.one<{ id: string; tenant_id: string }>(
        `select id, tenant_id from projects where id = $1`,
        [projectFilter],
      );
      const visible =
        project &&
        (project.tenant_id === auth.tenantId ||
          grants.some(
            (grant) =>
              grant.workspace_tenant_id === project.tenant_id &&
              (grant.project_id === null || grant.project_id === project.id),
          ));
      if (!visible) {
        throw new ApiHttpError(404, "NOT_FOUND", "project not found", { retryable: false });
      }
    }
    const grantIds = grants.map((grant) => grant.id);
    const binding = scopedCursorBinding(auth, null, { projectFilter, workspaceFilter }, grantIds);
    const position = cursor ? cursorCodec.decode(cursor, binding) : undefined;
    const rows = await deps.db.query<Record<string, unknown>>(
      `select e.*, case when e.tenant_id = $1 then 'owner' else 'delegated' end as access
       from environments e
       where (
         e.tenant_id = $1
         or exists (
           select 1 from operator_grants g
           where g.id = any($2::text[])
             and g.workspace_tenant_id = e.tenant_id
             and (g.project_id is null or g.project_id = e.project_id)
             and (g.environment_id is null or g.environment_id = e.id)
         )
       )
       and ($3::text is null or e.project_id = $3)
       and ($4::text is null or e.tenant_id = $4)
       and (
         $5::timestamptz is null
         or e.created_at < $5::timestamptz
         or (e.created_at = $5::timestamptz and e.id < $6)
       )
       order by e.created_at desc, e.id desc
       limit $7`,
      [auth.tenantId, grantIds, projectFilter, workspaceFilter, position?.sort ?? null, position?.id ?? null, limit + 1],
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    return {
      environments: page.map(serializeEnvironment),
      ...(hasMore && last
        ? {
            nextCursor: cursorCodec.encode(binding, {
              sort: new Date(last.created_at as string | Date).toISOString(),
              id: String(last.id),
            }),
          }
        : {}),
    };
  });

  app.post("/v1/environments", async (request, reply) => {
    const auth = request.auth!;
    requireAdmin(auth);
    const body = (request.body ?? {}) as {
      projectId?: unknown;
      name?: unknown;
      description?: unknown;
      isProduction?: unknown;
    };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 200) {
      throw new ApiHttpError(400, "INVALID_ENVIRONMENT", "name is required and must be at most 200 characters", {
        fieldPath: "name",
        retryable: false,
      });
    }
    if (body.isProduction !== undefined && typeof body.isProduction !== "boolean") {
      throw new ApiHttpError(400, "INVALID_ENVIRONMENT", "isProduction must be a boolean", {
        fieldPath: "isProduction",
        retryable: false,
      });
    }
    const description =
      body.description === undefined || body.description === null
        ? null
        : typeof body.description === "string"
          ? body.description.trim().slice(0, 2000)
          : (() => {
              throw new ApiHttpError(400, "INVALID_ENVIRONMENT", "description must be a string", {
                fieldPath: "description",
                retryable: false,
              });
            })();
    let projectId: string;
    if (typeof body.projectId === "string" && body.projectId.trim()) {
      const project = await deps.db.one<{ id: string; tenant_id: string }>(
        `select id, tenant_id from projects where id = $1`,
        [body.projectId.trim()],
      );
      if (!project || project.tenant_id !== auth.tenantId) {
        throw new ApiHttpError(404, "NOT_FOUND", "project not found", { retryable: false });
      }
      projectId = project.id;
    } else {
      const scope = await deps.db.tx((client) => ensureDefaultScope(client, auth.tenantId));
      projectId = scope.projectId;
    }
    const isProduction = body.isProduction === true;
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: "POST /v1/environments",
      payload: { projectId, name, description, isProduction },
      run: async (client) => {
        const duplicate = await client.query(
          `select id from environments where project_id = $1 and lower(name) = lower($2)`,
          [projectId, name],
        );
        if (duplicate.rows.length > 0) {
          throw new ApiHttpError(409, "ENVIRONMENT_EXISTS", "An environment with that name already exists", {
            fieldPath: "name",
            retryable: false,
          });
        }
        const id = randomUUID();
        const inserted = await client.query<Record<string, unknown>>(
          `insert into environments(id, tenant_id, project_id, name, description, is_production)
           values ($1, $2, $3, $4, $5, $6)
           returning *`,
          [id, auth.tenantId, projectId, name, description, isProduction],
        );
        await audit(client, auth, "environment.create", "environment", id, {
          projectId,
          name,
          isProduction,
        });
        return { status: 201, resourceId: id, body: { environment: serializeEnvironment(inserted.rows[0]!) } };
      },
    });
    reply.code(result.status);
    reply.header("etag", etagForRevision(1));
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.get("/v1/environments/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const row = await deps.db.one<Record<string, unknown>>(
      `select e.*, p.name as project_name from environments e
       join projects p on p.id = e.project_id and p.tenant_id = e.tenant_id
       where e.id = $1`,
      [id],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "environment not found" } };
    }
    const target = {
      tenantId: String(row.tenant_id),
      projectId: String(row.project_id),
      environmentId: String(row.id),
    };
    if (target.tenantId !== auth.tenantId) {
      const grants = await activeOperatorGrants(deps.db, auth, "projects:read");
      if (!grants.some((grant) => grantCoversScope(grant, target))) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "environment not found" } };
      }
    }
    reply.header("etag", etagForRevision(Number(row.revision)));
    return {
      environment: serializeEnvironment(row),
      project: { id: row.project_id, tenantId: row.tenant_id, name: row.project_name },
    };
  });

  app.patch("/v1/environments/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const expected = parseExpectedRevision(request, body);
    if (expected === undefined) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "If-Match or revision is required", {
        fieldPath: "revision",
        retryable: false,
      });
    }
    const name = body.name === undefined ? undefined : typeof body.name === "string" ? body.name.trim() : "";
    if (name !== undefined && (!name || name.length > 200)) {
      throw new ApiHttpError(400, "INVALID_ENVIRONMENT", "name must be 1-200 characters", {
        fieldPath: "name",
        retryable: false,
      });
    }
    const description = body.description === undefined ? undefined : body.description === null ? null : typeof body.description === "string" ? body.description.trim().slice(0, 2000) : undefined;
    if (body.description !== undefined && description === undefined) {
      throw new ApiHttpError(400, "INVALID_ENVIRONMENT", "description must be a string or null", {
        fieldPath: "description",
        retryable: false,
      });
    }
    if (body.isProduction !== undefined && typeof body.isProduction !== "boolean") {
      throw new ApiHttpError(400, "INVALID_ENVIRONMENT", "isProduction must be a boolean", {
        fieldPath: "isProduction",
        retryable: false,
      });
    }
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: `PATCH /v1/environments/${id}`,
      payload: { name, description, isProduction: body.isProduction, expected },
      run: async (client) => {
        const current = await client.query<Record<string, unknown>>(
          `select * from environments where id = $1 for update`,
          [id],
        );
        if (current.rows.length === 0) {
          throw new ApiHttpError(404, "NOT_FOUND", "environment not found", { retryable: false });
        }
        const row = current.rows[0]!;
        if (String(row.tenant_id) !== auth.tenantId) {
          throw new ApiHttpError(404, "NOT_FOUND", "environment not found", { retryable: false });
        }
        requireWorkspaceAdmin(auth, String(row.tenant_id));
        if (Number(row.revision) !== expected) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "environment was updated concurrently", {
            retryable: false,
            details: { currentRevision: Number(row.revision) },
          });
        }
        if (name !== undefined) {
          const duplicate = await client.query(
            `select id from environments
             where project_id = $1 and lower(name) = lower($2) and id <> $3`,
            [row.project_id, name, id],
          );
          if (duplicate.rows.length > 0) {
            throw new ApiHttpError(409, "ENVIRONMENT_EXISTS", "An environment with that name already exists", {
              fieldPath: "name",
              retryable: false,
            });
          }
        }
        const updated = await client.query<Record<string, unknown>>(
          `update environments
           set name = coalesce($2, name),
               description = case when $3::boolean then $4::text else description end,
               is_production = case when $5::boolean then $6::boolean else is_production end,
               revision = revision + 1,
               updated_at = now()
           where id = $1 and revision = $7
           returning *`,
          [
            id,
            name ?? null,
            description !== undefined,
            description ?? null,
            body.isProduction !== undefined,
            body.isProduction === true,
            expected,
          ],
        );
        if (updated.rows.length === 0) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "environment was updated concurrently", { retryable: false });
        }
        const next = updated.rows[0]!;
        await audit(client, auth, "environment.update", "environment", id, {
          revision: Number(next.revision),
          ...(body.isProduction !== undefined ? { isProduction: Boolean(next.is_production) } : {}),
        });
        return { status: 200, resourceId: id, body: { environment: serializeEnvironment(next) } };
      },
    });
    reply.code(result.status);
    reply.header("etag", etagForRevision(Number((result.body as { environment: Record<string, unknown> }).environment.revision)));
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.get("/v1/operator-grants", async (request) => {
    const auth = request.auth!;
    const query = request.query as Record<string, unknown>;
    const { limit, cursor } = parsePagination(query);
    const workspaceFilter = typeof query.workspaceTenantId === "string" && query.workspaceTenantId ? query.workspaceTenantId : null;
    const operatorFilter = typeof query.operatorTenantId === "string" && query.operatorTenantId ? query.operatorTenantId : null;
    const includeRevoked = query.includeRevoked === "true" && auth.role === "admin";
    const grants = await activeOperatorGrants(deps.db, auth);
    const binding = scopedCursorBinding(
      auth,
      null,
      { workspaceFilter, operatorFilter, includeRevoked },
      grants.map((grant) => grant.id),
    );
    const position = cursor ? cursorCodec.decode(cursor, binding) : undefined;
    const rows = await deps.db.query<OperatorGrantAccessRow>(
      `select * from operator_grants
       where (
         ($1::boolean and (workspace_tenant_id = $2 or operator_tenant_id = $2))
         or (not $1::boolean and operator_tenant_id = $2)
       )
       and ($3::boolean or revoked_at is null)
       and ($4::text is null or workspace_tenant_id = $4)
       and ($5::text is null or operator_tenant_id = $5)
       and (
         $6::timestamptz is null
         or created_at < $6::timestamptz
         or (created_at = $6::timestamptz and id < $7)
       )
       order by created_at desc, id desc
       limit $8`,
      [
        auth.role === "admin",
        auth.tenantId,
        includeRevoked,
        workspaceFilter,
        operatorFilter,
        position?.sort ?? null,
        position?.id ?? null,
        limit + 1,
      ],
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    return {
      operatorGrants: page.map(serializeOperatorGrant),
      ...(hasMore && last
        ? {
            nextCursor: cursorCodec.encode(binding, {
              sort: new Date(last.created_at).toISOString(),
              id: last.id,
            }),
          }
        : {}),
    };
  });

  app.post("/v1/operator-grants", async (request, reply) => {
    const auth = request.auth!;
    requireAdmin(auth);
    const body = (request.body ?? {}) as {
      workspaceTenantId?: unknown;
      operatorTenantId?: unknown;
      projectId?: unknown;
      environmentId?: unknown;
      grants?: unknown;
      reason?: unknown;
      expiresAt?: unknown;
    };
    const workspaceTenantId =
      typeof body.workspaceTenantId === "string" && body.workspaceTenantId.trim()
        ? body.workspaceTenantId.trim()
        : auth.tenantId;
    if (workspaceTenantId !== auth.tenantId) {
      throw new ApiHttpError(403, "FORBIDDEN", "Only the workspace owner can create operator grants", {
        retryable: false,
      });
    }
    const operatorTenantId = typeof body.operatorTenantId === "string" ? body.operatorTenantId.trim() : "";
    if (!operatorTenantId || operatorTenantId === auth.tenantId) {
      throw new ApiHttpError(400, "INVALID_OPERATOR_GRANT", "operatorTenantId must name another organization", {
        fieldPath: "operatorTenantId",
        retryable: false,
      });
    }
    const operatorTenant = await deps.db.one(`select id from tenants where id = $1`, [operatorTenantId]);
    if (!operatorTenant) {
      throw new ApiHttpError(400, "INVALID_OPERATOR_GRANT", "operatorTenantId does not exist", {
        fieldPath: "operatorTenantId",
        retryable: false,
      });
    }
    if (!Array.isArray(body.grants) || body.grants.length === 0) {
      throw new ApiHttpError(400, "INVALID_OPERATOR_GRANT", "grants must be a non-empty array", {
        fieldPath: "grants",
        retryable: false,
      });
    }
    const grantList = body.grants.map((entry) => (typeof entry === "string" ? entry.trim() : ""));
    if (grantList.some((entry) => !entry || entry.length > 100)) {
      throw new ApiHttpError(400, "INVALID_OPERATOR_GRANT", "grants entries must be non-empty strings", {
        fieldPath: "grants",
        retryable: false,
      });
    }
    let projectId = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : null;
    const environmentId =
      typeof body.environmentId === "string" && body.environmentId.trim() ? body.environmentId.trim() : null;
    if (environmentId) {
      const environment = await deps.db.one<{ id: string; project_id: string; tenant_id: string }>(
        `select id, project_id, tenant_id from environments where id = $1`,
        [environmentId],
      );
      if (!environment || environment.tenant_id !== auth.tenantId || (projectId && projectId !== environment.project_id)) {
        throw new ApiHttpError(400, "INVALID_OPERATOR_GRANT", "environmentId does not belong to this workspace/project", {
          fieldPath: "environmentId",
          retryable: false,
        });
      }
      projectId = environment.project_id;
    }
    if (projectId) {
      const project = await deps.db.one<{ id: string; tenant_id: string }>(
        `select id, tenant_id from projects where id = $1`,
        [projectId],
      );
      if (!project || project.tenant_id !== auth.tenantId) {
        throw new ApiHttpError(400, "INVALID_OPERATOR_GRANT", "projectId does not belong to this workspace", {
          fieldPath: "projectId",
          retryable: false,
        });
      }
    }
    let expiresAt: Date | null = null;
    if (body.expiresAt !== undefined && body.expiresAt !== null) {
      if (typeof body.expiresAt !== "string") {
        throw new ApiHttpError(400, "INVALID_OPERATOR_GRANT", "expiresAt must be an ISO timestamp", {
          fieldPath: "expiresAt",
          retryable: false,
        });
      }
      expiresAt = new Date(body.expiresAt);
      if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
        throw new ApiHttpError(400, "INVALID_OPERATOR_GRANT", "expiresAt must be in the future", {
          fieldPath: "expiresAt",
          retryable: false,
        });
      }
    }
    const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 1000) : null;
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: "POST /v1/operator-grants",
      payload: { operatorTenantId, projectId, environmentId, grants: grantList, reason, expiresAt: expiresAt?.toISOString() ?? null },
      run: async (client) => {
        const existing = await client.query(
          `select id from operator_grants
           where workspace_tenant_id = $1 and operator_tenant_id = $2
             and revoked_at is null and project_id is null and environment_id is null`,
          [auth.tenantId, operatorTenantId],
        );
        if (!projectId && !environmentId && existing.rows.length > 0) {
          throw new ApiHttpError(409, "GRANT_EXISTS", "An active workspace-wide grant already exists for this operator", {
            retryable: false,
          });
        }
        const id = randomUUID();
        const inserted = await client.query<OperatorGrantAccessRow>(
          `insert into operator_grants(
             id, workspace_tenant_id, operator_tenant_id, project_id, environment_id,
             grants, reason, created_by_principal_id, expires_at
           ) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
           returning *`,
          [
            id,
            auth.tenantId,
            operatorTenantId,
            projectId,
            environmentId,
            JSON.stringify(grantList),
            reason,
            auth.principalId,
            expiresAt,
          ],
        );
        const row = inserted.rows[0]!;
        await audit(client, auth, "operator_grant.create", "operator_grant", id, {
          operatorTenantId,
          projectId,
          environmentId,
          grants: grantList,
          ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}),
        });
        return { status: 201, resourceId: id, body: { grant: serializeOperatorGrant(row) } };
      },
    });
    reply.code(result.status);
    reply.header("etag", etagForRevision(1));
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.post("/v1/operator-grants/:id/revoke", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const expected = parseExpectedRevision(request, body);
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: `POST /v1/operator-grants/${id}/revoke`,
      payload: { expected: expected ?? null },
      run: async (client) => {
        const current = await client.query<OperatorGrantAccessRow>(
          `select * from operator_grants where id = $1 for update`,
          [id],
        );
        const row = current.rows[0];
        if (!row || row.workspace_tenant_id !== auth.tenantId) {
          throw new ApiHttpError(404, "NOT_FOUND", "operator grant not found", { retryable: false });
        }
        requireWorkspaceAdmin(auth, row.workspace_tenant_id);
        if (expected === undefined) {
          throw new ApiHttpError(400, "REVISION_REQUIRED", "If-Match or revision is required", {
            fieldPath: "revision",
            retryable: false,
          });
        }
        if (Number(row.revision) !== expected) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "operator grant was updated concurrently", {
            retryable: false,
            details: { currentRevision: Number(row.revision) },
          });
        }
        if (row.revoked_at) {
          return { status: 200, resourceId: id, body: { grant: serializeOperatorGrant(row) } };
        }
        const updated = await client.query<OperatorGrantAccessRow>(
          `update operator_grants
           set revoked_at = now(), revoked_by_principal_id = $2, revision = revision + 1, updated_at = now()
           where id = $1 and revision = $3
           returning *`,
          [id, auth.principalId, expected],
        );
        const next = updated.rows[0]!;
        await audit(client, auth, "operator_grant.revoke", "operator_grant", id, {
          operatorTenantId: next.operator_tenant_id,
          revision: Number(next.revision),
        });
        return { status: 200, resourceId: id, body: { grant: serializeOperatorGrant(next) } };
      },
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.get("/v1/template-references", async (request) => {
    const auth = request.auth!;
    const query = request.query as Record<string, unknown>;
    const { limit, cursor } = parsePagination(query);
    const binding = scopedCursorBinding(auth, null, { scope: "template-references" });
    const position = cursor ? cursorCodec.decode(cursor, binding) : undefined;
    const rows = await deps.db.query<Record<string, unknown>>(
      `select * from template_references
       where (source_tenant_id = $1 or (target_tenant_id = $1 and revoked_at is null))
         and (
           $2::timestamptz is null
           or created_at < $2::timestamptz
           or (created_at = $2::timestamptz and id < $3)
         )
       order by created_at desc, id desc
       limit $4`,
      [auth.tenantId, position?.sort ?? null, position?.id ?? null, limit + 1],
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    return {
      templateReferences: page.map(serializeTemplateReference),
      ...(hasMore && last
        ? {
            nextCursor: cursorCodec.encode(binding, {
              sort: new Date(last.created_at as string | Date).toISOString(),
              id: String(last.id),
            }),
          }
        : {}),
    };
  });

  app.post("/v1/template-references", async (request, reply) => {
    const auth = request.auth!;
    requireAdmin(auth);
    const body = (request.body ?? {}) as {
      sourceAgentId?: unknown;
      targetTenantId?: unknown;
      targetProjectId?: unknown;
    };
    const sourceAgentId = typeof body.sourceAgentId === "string" ? body.sourceAgentId.trim() : "";
    const targetTenantId = typeof body.targetTenantId === "string" ? body.targetTenantId.trim() : "";
    const targetProjectId =
      typeof body.targetProjectId === "string" && body.targetProjectId.trim()
        ? body.targetProjectId.trim()
        : null;
    if (!sourceAgentId || !targetTenantId) {
      throw new ApiHttpError(400, "INVALID_TEMPLATE_REFERENCE", "sourceAgentId and targetTenantId are required", {
        fieldPath: !sourceAgentId ? "sourceAgentId" : "targetTenantId",
        retryable: false,
      });
    }
    if (targetTenantId === auth.tenantId) {
      throw new ApiHttpError(400, "INVALID_TEMPLATE_REFERENCE", "targetTenantId must be another organization", {
        fieldPath: "targetTenantId",
        retryable: false,
      });
    }
    const sourceAgent = await deps.db.one<{ id: string; tenant_id: string }>(
      `select id, tenant_id from agents where id = $1`,
      [sourceAgentId],
    );
    if (!sourceAgent || sourceAgent.tenant_id !== auth.tenantId) {
      throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
    }
    const targetTenant = await deps.db.one(`select id from tenants where id = $1`, [targetTenantId]);
    if (!targetTenant) {
      throw new ApiHttpError(400, "INVALID_TEMPLATE_REFERENCE", "targetTenantId does not exist", {
        fieldPath: "targetTenantId",
        retryable: false,
      });
    }
    if (targetProjectId) {
      const project = await deps.db.one<{ id: string; tenant_id: string }>(
        `select id, tenant_id from projects where id = $1`,
        [targetProjectId],
      );
      if (!project || project.tenant_id !== targetTenantId) {
        throw new ApiHttpError(400, "INVALID_TEMPLATE_REFERENCE", "targetProjectId does not belong to the target tenant", {
          fieldPath: "targetProjectId",
          retryable: false,
        });
      }
    }
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: "POST /v1/template-references",
      payload: { sourceAgentId, targetTenantId, targetProjectId },
      run: async (client) => {
        const duplicate = await client.query(
          `select id from template_references
           where source_tenant_id = $1 and source_agent_id = $2 and target_tenant_id = $3
             and coalesce(target_project_id, '') = coalesce($4, '') and revoked_at is null`,
          [auth.tenantId, sourceAgentId, targetTenantId, targetProjectId],
        );
        if (duplicate.rows.length > 0) {
          throw new ApiHttpError(409, "TEMPLATE_REFERENCE_EXISTS", "An active template reference already exists", {
            retryable: false,
          });
        }
        const id = randomUUID();
        const inserted = await client.query<Record<string, unknown>>(
          `insert into template_references(
             id, source_tenant_id, source_agent_id, target_tenant_id, target_project_id, created_by_principal_id
           ) values ($1, $2, $3, $4, $5, $6)
           returning *`,
          [id, auth.tenantId, sourceAgentId, targetTenantId, targetProjectId, auth.principalId],
        );
        await audit(client, auth, "template_reference.create", "template_reference", id, {
          sourceAgentId,
          targetTenantId,
          targetProjectId,
        });
        return {
          status: 201,
          resourceId: id,
          body: { templateReference: serializeTemplateReference(inserted.rows[0]!) },
        };
      },
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.get("/v1/template-references/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const row = await deps.db.one<Record<string, unknown>>(
      `select * from template_references where id = $1`,
      [id],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "template reference not found" } };
    }
    const isSource = row.source_tenant_id === auth.tenantId;
    const isActiveTarget = row.target_tenant_id === auth.tenantId && !row.revoked_at;
    if (!isSource && !isActiveTarget) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "template reference not found" } };
    }
    const agent = await deps.db.one<{ id: string; name: string }>(
      `select id, name from agents where id = $1`,
      [row.source_agent_id],
    );
    const version = await deps.db.one<{ version: number; config: unknown }>(
      `select av.version, av.config from agent_versions av
       join agents a on a.id = av.agent_id
       where a.id = $1 and a.tenant_id = $2 and av.published = true
       order by av.version desc limit 1`,
      [row.source_agent_id, row.source_tenant_id],
    );
    return {
      templateReference: serializeTemplateReference(row),
      ...(agent && version
        ? {
            template: {
              agentId: agent.id,
              name: agent.name,
              version: version.version,
              readOnly: true,
              definition: sanitizeTemplateDefinition(version.config),
            },
          }
        : {}),
    };
  });

  app.post("/v1/template-references/:id/revoke", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const expected = parseExpectedRevision(request, body);
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: `POST /v1/template-references/${id}/revoke`,
      payload: { expected: expected ?? null },
      run: async (client) => {
        const current = await client.query<Record<string, unknown>>(
          `select * from template_references where id = $1 for update`,
          [id],
        );
        const row = current.rows[0];
        if (!row || row.source_tenant_id !== auth.tenantId) {
          throw new ApiHttpError(404, "NOT_FOUND", "template reference not found", { retryable: false });
        }
        requireWorkspaceAdmin(auth, String(row.source_tenant_id));
        if (expected === undefined) {
          throw new ApiHttpError(400, "REVISION_REQUIRED", "If-Match or revision is required", {
            fieldPath: "revision",
            retryable: false,
          });
        }
        if (Number(row.revision) !== expected) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "template reference was updated concurrently", {
            retryable: false,
            details: { currentRevision: Number(row.revision) },
          });
        }
        if (!row.revoked_at) {
          const updated = await client.query<Record<string, unknown>>(
            `update template_references
             set revoked_at = now(), revoked_by_principal_id = $2, revision = revision + 1
             where id = $1 and revision = $3
             returning *`,
            [id, auth.principalId, expected],
          );
          const next = updated.rows[0]!;
          await audit(client, auth, "template_reference.revoke", "template_reference", id, {
            targetTenantId: row.target_tenant_id,
            revision: Number(next.revision),
          });
          return { status: 200, resourceId: id, body: { templateReference: serializeTemplateReference(next) } };
        }
        return { status: 200, resourceId: id, body: { templateReference: serializeTemplateReference(row) } };
      },
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  // ---------------------------------------------------------------------------
  // Versioned application manifests (AGT-10)
  // ---------------------------------------------------------------------------

  app.post("/v1/applications/validate", async (request) => {
    const auth = request.auth!;
    await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, unknown>;
    const manifestInput = (body.manifest ?? body) as unknown;
    const result = validateApplicationManifest(manifestInput);
    return {
      valid: result.valid,
      ...(result.digest ? { digest: result.digest } : {}),
      errors: result.errors,
    };
  });

  app.post("/v1/applications", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    if (!canManageTools(auth) || auth.tenantId !== scope.tenantId) return toolsAccessError(reply);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const manifestInput = (body.manifest ?? body) as unknown;
    const validated = validateApplicationManifest(manifestInput);
    if (!validated.valid || !validated.manifest || !validated.digest) {
      throw new ApiHttpError(400, "INVALID_APPLICATION", "Application manifest is invalid", {
        fieldPath: validated.errors[0]?.path ?? "/manifest",
        retryable: false,
        details: { errors: validated.errors },
      });
    }
    const manifest = validated.manifest;
    const digest = validated.digest;
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: "POST /v1/applications",
      payload: manifestInput,
      run: async (client) => {
        const existing = await client.query<Record<string, unknown>>(
          `select * from applications
           where tenant_id = $1 and name = $2 and version = $3`,
          [scope.tenantId, manifest.name, manifest.version],
        );
        const found = existing.rows[0];
        if (found) {
          if (String(found.digest) !== digest) {
            throw new ApiHttpError(
              409,
              "APPLICATION_VERSION_CONFLICT",
              `Application ${manifest.name}@${manifest.version} already exists with different content`,
              { retryable: false, details: { existingDigest: String(found.digest) } },
            );
          }
          return {
            status: 200,
            resourceId: String(found.id),
            body: { application: serializeApplication(found), deduplicated: true },
          };
        }
        const id = randomUUID();
        const inserted = await client.query<Record<string, unknown>>(
          `insert into applications(
             id, tenant_id, project_id, environment_id, name, version, digest, manifest, created_by_principal_id
           ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
           returning *`,
          [
            id,
            scope.tenantId,
            scope.projectId,
            scope.environmentId,
            manifest.name,
            manifest.version,
            digest,
            JSON.stringify(manifest),
            auth.principalId,
          ],
        );
        await audit(client, auth, "application.create", "application", id, {
          name: manifest.name,
          version: manifest.version,
          digest,
        });
        return {
          status: 201,
          resourceId: id,
          body: { application: serializeApplication(inserted.rows[0]!), deduplicated: false },
        };
      },
    });
    reply.code(result.status);
    reply.header("etag", etagForRevision(1));
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.get("/v1/applications", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const { limit, cursor } = parsePagination(query);
    const binding = scopedCursorBinding(
      auth,
      scope.environmentId,
      { projectId: scope.projectId, workspaceTenantId: scope.tenantId },
      scope.grantIds,
    );
    const position = cursor ? cursorCodec.decode(cursor, binding) : undefined;
    const rows = await deps.db.query<Record<string, unknown>>(
      `select * from applications a
       where ${scopeFilterSql(scope, "a", { tenant: 1, project: 2, environment: 3, legacyDefault: 4 })}
         and (
           $5::timestamptz is null
           or a.created_at < $5::timestamptz
           or (a.created_at = $5::timestamptz and a.id < $6)
         )
       order by a.created_at desc, a.id desc
       limit $7`,
      [
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        legacyDefaultAllowed(scope),
        position?.sort ?? null,
        position?.id ?? null,
        limit + 1,
      ],
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    return {
      applications: page.map(serializeApplication),
      ...(hasMore && last
        ? {
            nextCursor: cursorCodec.encode(binding, {
              sort: new Date(last.created_at as string | Date).toISOString(),
              id: String(last.id),
            }),
          }
        : {}),
    };
  });

  app.get("/v1/applications/:id", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const row = await deps.db.one<Record<string, unknown>>(
      `select * from applications a
       where a.id = $1 and ${scopeFilterSql(scope, "a", {
         tenant: 2,
         project: 3,
         environment: 4,
         legacyDefault: 5,
       })}`,
      [id, scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope)],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "application not found" } };
    }
    reply.header("etag", etagForRevision(Number(row.revision)));
    return { application: serializeApplication(row) };
  });

  app.post("/v1/applications/:id/disable", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const expected = parseExpectedRevision(request, body);
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: `POST /v1/applications/${id}/disable`,
      payload: { expected: expected ?? null },
      run: async (client) => {
        const current = await client.query<Record<string, unknown>>(
          `select * from applications where id = $1 for update`,
          [id],
        );
        const row = current.rows[0];
        if (!row || row.tenant_id !== auth.tenantId) {
          throw new ApiHttpError(404, "NOT_FOUND", "application not found", { retryable: false });
        }
        if (!canManageTools(auth) || auth.tenantId !== String(row.tenant_id)) {
          throw new ApiHttpError(403, "FORBIDDEN", "tools:write permission or admin role required", {
            retryable: false,
          });
        }
        if (expected === undefined) {
          throw new ApiHttpError(400, "REVISION_REQUIRED", "If-Match or revision is required", {
            fieldPath: "revision",
            retryable: false,
          });
        }
        if (Number(row.revision) !== expected) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "application was updated concurrently", {
            retryable: false,
            details: { currentRevision: Number(row.revision) },
          });
        }
        if (row.disabled_at) {
          return { status: 200, resourceId: id, body: { application: serializeApplication(row) } };
        }
        const updated = await client.query<Record<string, unknown>>(
          `update applications
           set disabled_at = now(), revision = revision + 1, updated_at = now()
           where id = $1 and revision = $2
           returning *`,
          [id, expected],
        );
        const next = updated.rows[0]!;
        await audit(client, auth, "application.disable", "application", id, {
          name: String(next.name),
          version: String(next.version),
          revision: Number(next.revision),
        });
        return { status: 200, resourceId: id, body: { application: serializeApplication(next) } };
      },
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  // ---------------------------------------------------------------------------
  // Portable integration packages (AGT-57): declarative bundles, reviewable
  // diffs before updates, explicit tool/permission acceptance and tenant-owned
  // connection bindings. No executable code, tenant data, credentials or
  // inherited grants are accepted or installed.
  // ---------------------------------------------------------------------------

  const integrationPackageError = (error: unknown): never => {
    if (error instanceof IntegrationPackageError) {
      throw new ApiHttpError(error.status, error.code, error.message, {
        retryable: false,
        ...(error.fieldPath ? { fieldPath: error.fieldPath } : {}),
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
    }
    throw error;
  };

  const integrationPackageScopeOf = (scope: ResolvedScope): IntegrationPackageScope => ({
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    legacyDefault: legacyDefaultAllowed(scope),
  });

  app.post("/v1/integration-packages/validate", async (request) => {
    const auth = request.auth!;
    await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, unknown>;
    const result = validateIntegrationPackage(body.package ?? body);
    return {
      valid: result.valid,
      ...(result.digest ? { digest: result.digest } : {}),
      ...(result.package ? { package: result.package } : {}),
      errors: result.errors,
    };
  });

  app.post("/v1/integration-packages/export", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, unknown>;
    const applicationId = typeof body.applicationId === "string" ? body.applicationId.trim() : "";
    if (!applicationId) {
      throw new ApiHttpError(400, "INVALID_INTEGRATION_PACKAGE_EXPORT", "applicationId is required", {
        fieldPath: "applicationId",
        retryable: false,
      });
    }
    const exported = await exportIntegrationPackage(deps.db, integrationPackageScopeOf(scope), {
      applicationId,
      ...(typeof body.workflowId === "string" && body.workflowId ? { workflowId: body.workflowId } : {}),
      ...(typeof body.workflowRevision === "number" ? { workflowRevision: body.workflowRevision } : {}),
      ...(Array.isArray(body.agentIds)
        ? { agentIds: body.agentIds.filter((entry): entry is string => typeof entry === "string") }
        : {}),
      ...(typeof body.setupInstructions === "string" ? { setupInstructions: body.setupInstructions } : {}),
    }).catch(integrationPackageError);
    await audit(deps.db, auth, "integration_package.export", "application", applicationId, {
      packageName: exported.package.name,
      packageVersion: exported.package.version,
      digest: exported.digest,
    });
    return exported;
  });

  app.post("/v1/integration-packages/preview", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, unknown>;
    return previewIntegrationPackage(
      deps.db,
      integrationPackageScopeOf(scope),
      body.package ?? body,
    ).catch(integrationPackageError);
  });

  app.post("/v1/integration-packages/install", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWorkspaceAdmin(auth, scope.tenantId);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const result = await installIntegrationPackage(deps.db, {
      scope: integrationPackageScopeOf(scope),
      principalId: auth.principalId,
      package: body.package ?? body,
      ...(body.connections !== undefined ? { connections: body.connections as Record<string, unknown> } : {}),
      ...(body.acceptedTools !== undefined ? { acceptedTools: body.acceptedTools } : {}),
      ...(body.acceptedPermissions !== undefined ? { acceptedPermissions: body.acceptedPermissions } : {}),
      ...(body.previewDigest !== undefined ? { previewDigest: body.previewDigest } : {}),
    }).catch(integrationPackageError);
    await audit(deps.db, auth, "integration_package.install", "integration_package_install", String(result.install.id), {
      packageName: result.install.package && (result.install.package as Record<string, unknown>).name,
      packageVersion: result.install.package && (result.install.package as Record<string, unknown>).version,
      digest: result.install.package && (result.install.package as Record<string, unknown>).digest,
      applicationId: result.application.id,
      workflowId: result.workflow?.id ?? null,
      agents: result.agents.map((agent) => agent.name),
      acceptedTools: result.acceptedTools,
      acceptedPermissions: result.acceptedPermissions,
    });
    reply.code(result.deduplicated ? 200 : 201);
    return result;
  });

  app.get("/v1/integration-packages/installs", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = (request.query ?? {}) as Record<string, unknown>;
    const installs = await listIntegrationPackageInstalls(
      deps.db,
      integrationPackageScopeOf(scope),
      typeof query.limit === "string" ? Number(query.limit) : undefined,
    );
    return { installs };
  });

  app.post("/v1/agents", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    try {
      await checkQuota(deps.db, scope.tenantId, "agents");
    } catch (error) {
      if (error instanceof QuotaExceededError) return quotaRejected(reply, error);
      throw error;
    }
    const body = request.body as AgentBody;
    if (!body?.name) {
      return { error: { code: "INVALID_AGENT", message: "name is required" } };
    }
    const parsed = agentConfigSchema.safeParse(body.config);
    if (!parsed.success) {
      return { error: { code: "INVALID_AGENT", message: parsed.error.issues.map((issue) => issue.message).join("; ") } };
    }
    const config = await validateAgentModelBinding(
      executorFor(deps.db),
      scope.tenantId,
      parsed.data as AgentVersionConfig,
      { requireActive: true, autoBind: deps.config.model.mode !== "deterministic" },
    );
    const agentId = randomUUID();
    const versionId = randomUUID();
    try {
      await deps.db.tx(async (client) => {
        await client.query(
          `insert into agents(id, tenant_id, name, project_id, environment_id)
           values ($1, $2, $3, $4, $5)`,
          [agentId, scope.tenantId, body.name, scope.projectId, scope.environmentId],
        );
        await client.query(
          `insert into ownership_links(
             resource_type, resource_id, owning_tenant_id, project_id, environment_id,
             created_by_tenant_id, created_by_principal_id
           ) values ('agent', $1, $2, $3, $4, $5, $6)`,
          [agentId, scope.tenantId, scope.projectId, scope.environmentId, auth.tenantId, auth.principalId],
        );
        await client.query(
          `insert into agent_versions(id, agent_id, version, config, config_hash)
           values ($1, $2, 1, $3::jsonb, $4)`,
          [versionId, agentId, JSON.stringify(config), hashConfig(config)],
        );
        await bindToolsWithClient(client, scope.tenantId, versionId, config);
        await bindInlineToolsWithClient(client, scope.tenantId, versionId, config);
        await auditScoped(client, auth, scope, "agent.create", "agent", agentId, {
          versionId,
          projectId: scope.projectId,
          environmentId: scope.environmentId,
        });
      });
    } catch (error) {
      if (error instanceof ApiHttpError) throw error;
      return { error: { code: "INVALID_TOOL_REFERENCE", message: error instanceof Error ? error.message : String(error) } };
    }
    return {
      id: agentId,
      versionId,
      version: 1,
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
    };
  });

  app.get("/v1/agents", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const paginated = query.limit !== undefined || query.cursor !== undefined;
    const page = paginated ? parsePagination(query, { defaultLimit: 100, maxLimit: 200 }) : undefined;
    const binding = scopedCursorBinding(
      auth,
      scope.environmentId,
      { projectId: scope.projectId, workspaceTenantId: scope.tenantId },
      scope.grantIds,
    );
    const position = page?.cursor ? cursorCodec.decode(page.cursor, binding) : undefined;
    const scopeSql = scopeFilterSql(scope, "a", {
      tenant: 1,
      project: 2,
      environment: 3,
      legacyDefault: 4,
    });
    const rows = await deps.db.query<Record<string, unknown>>(
      `select a.id, a.name, a.created_at, a.project_id, a.environment_id,
        v.version as latest_version, v.id as latest_version_id,
        v.config->'model'->>'model' as model,
        v.config->'role'->>'description' as description,
        d.id as deployment_id
       from agents a
       left join lateral (
         select av.id, av.version, av.config from agent_versions av
         where av.agent_id = a.id order by av.version desc limit 1
       ) v on true
       left join lateral (
         select dep.id from deployments dep
         where dep.agent_id = a.id and dep.tenant_id = a.tenant_id
           and dep.project_id = a.project_id and dep.environment_id = a.environment_id
         order by dep.created_at desc limit 1
       ) d on true
       where ${scopeSql}
         and (
           $5::timestamptz is null
           or a.created_at < $5::timestamptz
           or (a.created_at = $5::timestamptz and a.id < $6)
         )
       order by a.created_at desc, a.id desc
       limit $7`,
      [
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        legacyDefaultAllowed(scope),
        position?.sort ?? null,
        position?.id ?? null,
        page ? page.limit + 1 : null,
      ],
    );
    if (!page) return { agents: rows };
    const hasMore = rows.length > page.limit;
    const items = hasMore ? rows.slice(0, page.limit) : rows;
    const last = items.at(-1);
    return {
      agents: items,
      ...(hasMore && last
        ? {
            nextCursor: cursorCodec.encode(binding, {
              sort: new Date(last.created_at as string | Date).toISOString(),
              id: String(last.id),
            }),
          }
        : {}),
    };
  });

  app.get("/v1/agents/:id", async (request, reply) => {
    const auth = request.auth!;
    let scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const agent = await deps.db.one<Record<string, unknown>>(
      `select id, name, created_at, updated_at, tenant_id, project_id, environment_id, lifecycle_mode
       from agents where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (!agent) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent not found" } };
    }
    if (agent.lifecycle_mode === true && scope.via === "member") {
      const resolved = await resolveWorkspaceAgentScope(auth, {
        id: String(agent.id),
        tenant_id: String(agent.tenant_id),
        name: String(agent.name),
        project_id: (agent.project_id as string | null) ?? null,
        environment_id: (agent.environment_id as string | null) ?? null,
        lifecycle_mode: true,
        created_via: null,
        created_at: agent.created_at as Date | string,
        updated_at: agent.updated_at as Date | string,
      });
      assertWorkspaceAction(resolved.permissions, "read");
      scope = resolved.scope;
    } else if (!resourceInScope(agent as { tenant_id: string; project_id?: string | null; environment_id?: string | null }, scope)) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent not found" } };
    }
    const versions = await deps.db.query(
      `select id, version, config, config_hash, published, created_at from agent_versions
       where agent_id = $1 and published = true order by version desc`,
      [id],
    );
    const deployments = await deps.db.query(
      `select id, name, version_id, created_at from deployments d
       where d.agent_id = $1 and ${scopeFilterSql(scope, "d", {
         tenant: 2,
         project: 3,
         environment: 4,
         legacyDefault: 5,
       })}
       order by d.created_at desc`,
      [id, scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope)],
    );
    return {
      agent: {
        id: agent.id,
        name: agent.name,
        created_at: agent.created_at,
        updated_at: agent.updated_at,
        project_id: agent.project_id,
        environment_id: agent.environment_id,
      },
      versions,
      deployments,
    };
  });

  app.patch("/v1/agents/:id", async (request, reply) => {
    const auth = request.auth!;
    let scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = request.body as { name?: string; expectedUpdatedAt?: string };
    if (!body?.name?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_AGENT", message: "name is required" } };
    }
    const lifecycleAgent = await deps.db.one<WorkspaceAgentBaseRow>(
      `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
              created_via, created_at, updated_at
       from agents where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (lifecycleAgent?.lifecycle_mode) {
      const resolved = await resolveWorkspaceAgentScope(auth, lifecycleAgent);
      assertWorkspaceAction(resolved.permissions, "author");
      scope = resolved.scope;
    }
    let updated: Record<string, unknown> | undefined;
    try {
      updated = await deps.db.tx(async (client) => {
        await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [id]);
        const current = await client.query<{
          id: string;
          updated_at: Date;
          tenant_id: string;
          project_id: string | null;
          environment_id: string | null;
        }>(
          `select id, updated_at, tenant_id, project_id, environment_id
           from agents where id = $1 and tenant_id = $2 for update`,
          [id, scope.tenantId],
        );
        if (current.rows.length === 0) return undefined;
        const row = current.rows[0]!;
        if (!resourceInScope(row, scope)) return undefined;
        if (body.expectedUpdatedAt && new Date(row.updated_at).toISOString() !== new Date(body.expectedUpdatedAt).toISOString()) {
          throw new Error("agent was updated concurrently");
        }
        const result = await client.query(
          `update agents set name = $3, updated_at = now() where id = $1 and tenant_id = $2
           returning id, name, updated_at`,
          [id, scope.tenantId, body.name!.trim()],
        );
        return result.rows[0];
      });
    } catch (error) {
      reply.code(409);
      return { error: { code: "AGENT_CONFLICT", message: error instanceof Error ? error.message : String(error) } };
    }
    if (!updated) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent not found" } };
    }
    return { agent: updated };
  });

  app.post("/v1/agents/:id/versions", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = request.body as { config: AgentVersionConfig };
    const parsed = agentConfigSchema.safeParse(body?.config);
    if (!parsed.success) {
      reply.code(400);
      return { error: { code: "INVALID_VERSION", message: parsed.error.issues.map((issue) => issue.message).join("; ") } };
    }
    const agent = await deps.db.one<{ id: string; tenant_id: string; project_id: string | null; environment_id: string | null }>(
      `select id, tenant_id, project_id, environment_id from agents where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (!agent || !resourceInScope(agent, scope)) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent not found" } };
    }
    const config = await validateAgentModelBinding(
      executorFor(deps.db),
      scope.tenantId,
      parsed.data as AgentVersionConfig,
      { requireActive: true },
    );
    const expectedVersion = (request.body as { expectedVersion?: number })?.expectedVersion;
    let version = 0;
    const versionId = randomUUID();
    try {
      await deps.db.tx(async (client) => {
        await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [id]);
        const latest = await client.query<{ version: number }>(
          `select coalesce(max(version), 0) as version from agent_versions where agent_id = $1`,
          [id],
        );
        version = (latest.rows[0]?.version ?? 0) + 1;
        if (expectedVersion !== undefined && version !== expectedVersion + 1) {
          throw new Error(`version conflict: expected ${expectedVersion}, latest ${version - 1}`);
        }
        await client.query(
          `insert into agent_versions(id, agent_id, version, config, config_hash)
           values ($1, $2, $3, $4::jsonb, $5)`,
          [versionId, id, version, JSON.stringify(config), hashConfig(config)],
        );
        const { bindInlineToolsWithClient, bindToolsWithClient } = await import("../../../packages/core/src/app-bind.js");
        await bindToolsWithClient(client, scope.tenantId, versionId, config);
        await bindInlineToolsWithClient(client, scope.tenantId, versionId, config);
        await auditScoped(client, auth, scope, "agent.version.create", "agent", id, { versionId, version });
      });
    } catch (error) {
      reply.code(409);
      return { error: { code: "VERSION_CONFLICT", message: error instanceof Error ? error.message : String(error) } };
    }
    return { id: versionId, agentId: id, version };
  });

  // ---------------------------------------------------------------------------
  // Revisioned agent drafts (AGT-19): saving a draft never publishes a version
  // or moves a deployment; optimistic revision guards concurrent editors.
  // ---------------------------------------------------------------------------

  const AGENT_DRAFT_TEMPLATES: Record<string, Record<string, unknown>> = {
    blank: {
      instructions: "Describe what this agent should do.",
      model: { model: "gpt-4.1-mini" },
    },
    echo: {
      instructions: "Echo the user's message back to them.",
      model: { model: "deterministic" },
      tools: [
        {
          name: "echo",
          description: "Echo text back",
          kind: "echo",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
        },
      ],
    },
    research: {
      instructions: "Research the topic and summarize with sources.",
      model: { model: "gpt-4.1-mini" },
      builtinTools: ["web_search", "web_fetch"],
    },
  };

  // ---------------------------------------------------------------------------
  // Portable agent definitions (AGT-20): pure parse/serialize, no DB writes.
  // ---------------------------------------------------------------------------


  app.post("/v1/agent-definitions/preflight", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const body = (request.body ?? {}) as { definition?: unknown };
    const validated = validatePortableDefinition(body.definition);
    if (!validated.valid || !validated.definition) {
      throw new ApiHttpError(400, "INVALID_DEFINITION", "portable definition is invalid", {
        retryable: false,
        details: { issues: validated.issues },
      });
    }
    const plan = await preflightAgentDefinition(deps.db, deps.config, {
      definition: validated.definition,
      scope: {
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        environmentId: scope.environmentId,
        legacyDefault: legacyDefaultAllowed(scope),
      },
      principalGrants: auth.grants,
      principalId: auth.principalId,
    });
    return { plan };
  });

  app.post("/v1/agent-definitions/parse", async (request) => {
    const auth = request.auth!;
    await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const body = (request.body ?? {}) as { text?: unknown; format?: unknown };
    const format = body.format === "yaml" ? "yaml" : "json";
    if (typeof body.text !== "string" || !body.text.trim()) {
      throw new ApiHttpError(400, "INVALID_DEFINITION", "text is required", { fieldPath: "text", retryable: false });
    }
    try {
      const definition = parsePortableDefinition(body.text, format);
      return { definition, digest: portableDefinitionDigest(definition) };
    } catch (error) {
      if (error instanceof PortableDefinitionError) {
        throw new ApiHttpError(400, error.code, error.message, {
          retryable: false,
          details: { issues: error.issues },
        });
      }
      throw error;
    }
  });

  app.post("/v1/agent-definitions/serialize", async (request) => {
    const auth = request.auth!;
    await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const body = (request.body ?? {}) as { definition?: unknown; format?: unknown };
    const format = body.format === "yaml" ? "yaml" : "json";
    try {
      const text = serializePortableDefinition(body.definition as never, format);
      const definition = parsePortableDefinition(text, format);
      return { text, digest: portableDefinitionDigest(definition), definition };
    } catch (error) {
      if (error instanceof PortableDefinitionError) {
        throw new ApiHttpError(400, error.code, error.message, {
          retryable: false,
          details: { issues: error.issues },
        });
      }
      throw error;
    }
  });

  app.post("/v1/agent-drafts", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const body = (request.body ?? {}) as {
      agentId?: unknown;
      name?: unknown;
      config?: unknown;
      template?: unknown;
      cloneVersionId?: unknown;
    };
    const agentId = typeof body.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : "";
    if (!agentId) {
      throw new ApiHttpError(400, "INVALID_AGENT_DRAFT", "agentId is required", { fieldPath: "agentId", retryable: false });
    }
    const sources = [
      body.config !== undefined ? "config" : undefined,
      typeof body.template === "string" && body.template ? "template" : undefined,
      typeof body.cloneVersionId === "string" && body.cloneVersionId ? "cloneVersionId" : undefined,
    ].filter(Boolean);
    if (sources.length !== 1) {
      throw new ApiHttpError(400, "INVALID_AGENT_DRAFT", "specify exactly one of config, template, or cloneVersionId", {
        fieldPath: "config",
        retryable: false,
      });
    }
    const agent = await deps.db.one<{
      id: string;
      name: string;
      tenant_id: string;
      project_id: string | null;
      environment_id: string | null;
    }>(`select id, name, tenant_id, project_id, environment_id from agents where id = $1 and tenant_id = $2`, [
      agentId,
      scope.tenantId,
    ]);
    if (!agent || !resourceInScope(agent, scope)) {
      throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
    }
    let configRaw: unknown;
    let baseVersionId: string | null = null;
    let baseVersion: number | null = null;
    if (body.template !== undefined) {
      const template = AGENT_DRAFT_TEMPLATES[body.template as string];
      if (!template) {
        throw new ApiHttpError(400, "INVALID_AGENT_DRAFT", `unknown template "${String(body.template)}"`, {
          fieldPath: "template",
          retryable: false,
          details: { templates: Object.keys(AGENT_DRAFT_TEMPLATES) },
        });
      }
      configRaw = template;
    } else if (body.cloneVersionId !== undefined) {
      const version = await deps.db.one<{ id: string; version: number; config: Record<string, unknown> }>(
        `select id, version, config from agent_versions where id = $1 and agent_id = $2`,
        [body.cloneVersionId, agentId],
      );
      if (!version) {
        throw new ApiHttpError(400, "INVALID_AGENT_DRAFT", "cloneVersionId does not belong to this agent", {
          fieldPath: "cloneVersionId",
          retryable: false,
        });
      }
      configRaw = version.config;
      baseVersionId = version.id;
      baseVersion = version.version;
    } else {
      configRaw = body.config;
    }
    const parsed = agentConfigSchema.safeParse(configRaw);
    if (!parsed.success) {
      throw new ApiHttpError(400, "INVALID_AGENT_DRAFT", parsed.error.issues.map((issue) => issue.message).join("; "), {
        fieldPath: "config",
        retryable: false,
      });
    }
    const config = await validateAgentModelBinding(
      executorFor(deps.db),
      scope.tenantId,
      parsed.data as AgentVersionConfig,
      {
        requireActive: false,
        autoBind:
          deps.config.model.mode !== "deterministic" &&
          body.cloneVersionId === undefined &&
          (body.template !== undefined || body.config !== undefined),
      },
    );
    const name =
      typeof body.name === "string" && body.name.trim() ? body.name.trim() : `${agent.name} draft`;
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: "POST /v1/agent-drafts",
      payload: { agentId, name, template: body.template ?? null, cloneVersionId: body.cloneVersionId ?? null, config },
      run: async (client) => {
        const id = randomUUID();
        const inserted = await client.query<Record<string, unknown>>(
          `insert into agent_drafts(
             id, tenant_id, agent_id, project_id, environment_id, name, config, config_hash,
             base_version_id, base_version, created_by_principal_id
           ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11)
           returning *`,
          [
            id,
            scope.tenantId,
            agentId,
            agent.project_id,
            agent.environment_id,
            name,
            JSON.stringify(config),
            hashConfig(config),
            baseVersionId,
            baseVersion,
            auth.principalId,
          ],
        );
        await auditScoped(client, auth, scope, "agent_draft.create", "agent_draft", id, {
          agentId,
          baseVersion,
          template: body.template ?? null,
        });
        return { status: 201, resourceId: id, body: { draft: serializeAgentDraft(inserted.rows[0]!) } };
      },
    });
    reply.code(result.status);
    reply.header("etag", etagForRevision(1));
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.get("/v1/agent-drafts", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const { limit, cursor } = parsePagination(query);
    const agentIdFilter = typeof query.agentId === "string" && query.agentId ? query.agentId : null;
    const archivedFilter =
      query.archived === "true" || query.archived === "archived" ? "archived" : query.archived === "all" ? "all" : "active";
    const binding = scopedCursorBinding(
      auth,
      scope.environmentId,
      { projectId: scope.projectId, workspaceTenantId: scope.tenantId, agentId: agentIdFilter, archived: archivedFilter },
      scope.grantIds,
    );
    const position = cursor ? cursorCodec.decode(cursor, binding) : undefined;
    const rows = await deps.db.query<Record<string, unknown>>(
      `select * from agent_drafts d
       where ${scopeFilterSql(scope, "d", { tenant: 1, project: 2, environment: 3, legacyDefault: 4 })}
         and ($8::text is null or d.agent_id = $8)
         and (
           $9 = 'all'
           or ($9 = 'active' and d.archived_at is null)
           or ($9 = 'archived' and d.archived_at is not null)
         )
         and (
           $5::timestamptz is null
           or d.created_at < $5::timestamptz
           or (d.created_at = $5::timestamptz and d.id < $6)
         )
       order by d.created_at desc, d.id desc
       limit $7`,
      [
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        legacyDefaultAllowed(scope),
        position?.sort ?? null,
        position?.id ?? null,
        limit + 1,
        agentIdFilter,
        archivedFilter,
      ],
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    return {
      drafts: page.map(serializeAgentDraft),
      ...(hasMore && last
        ? {
            nextCursor: cursorCodec.encode(binding, {
              sort: new Date(last.created_at as string | Date).toISOString(),
              id: String(last.id),
            }),
          }
        : {}),
    };
  });

  app.get("/v1/agent-drafts/:id", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const row = await deps.db.one<Record<string, unknown>>(
      `select * from agent_drafts d
       where d.id = $1 and ${scopeFilterSql(scope, "d", {
         tenant: 2,
         project: 3,
         environment: 4,
         legacyDefault: 5,
       })}`,
      [id, scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope)],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent draft not found" } };
    }
    reply.header("etag", etagForRevision(Number(row.revision)));
    const lastTest = await deps.db.one<Record<string, unknown>>(
      `select * from agent_draft_test_runs where draft_id = $1 and tenant_id = $2 order by created_at desc limit 1`,
      [id, scope.tenantId],
    );
    const draft = serializeAgentDraft(row);
    return {
      draft: {
        ...draft,
        lastTestRun: lastTest ? serializeDraftTestRun(lastTest) : null,
        testStale: lastTest ? lastTest.config_hash !== row.config_hash : false,
      },
    };
  });

  app.put("/v1/agent-drafts/:id", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { config?: unknown; revision?: unknown };
    const expected = parseExpectedRevision(request, body);
    if (expected === undefined) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "If-Match or revision is required", {
        fieldPath: "revision",
        retryable: false,
      });
    }
    const parsed = agentConfigSchema.safeParse(body.config);
    if (!parsed.success) {
      throw new ApiHttpError(400, "INVALID_AGENT_DRAFT", parsed.error.issues.map((issue) => issue.message).join("; "), {
        fieldPath: "config",
        retryable: false,
      });
    }
    const config = await validateAgentModelBinding(
      executorFor(deps.db),
      scope.tenantId,
      parsed.data as AgentVersionConfig,
      { requireActive: false },
    );
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: `PUT /v1/agent-drafts/${id}`,
      payload: { config, expected },
      run: async (client) => {
        const current = await client.query<Record<string, unknown>>(
          `select * from agent_drafts where id = $1 for update`,
          [id],
        );
        const row = current.rows[0];
        if (!row || row.tenant_id !== scope.tenantId) {
          throw new ApiHttpError(404, "NOT_FOUND", "agent draft not found", { retryable: false });
        }
        if (row.archived_at) {
          throw new ApiHttpError(409, "DRAFT_ARCHIVED", "archived drafts cannot be edited", { retryable: false });
        }
        if (Number(row.revision) !== expected) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "draft was updated concurrently", {
            retryable: false,
            details: { currentRevision: Number(row.revision) },
          });
        }
        const updated = await client.query<Record<string, unknown>>(
          `update agent_drafts
           set config = $2::jsonb, config_hash = $3, revision = revision + 1, updated_at = now()
           where id = $1 and revision = $4
           returning *`,
          [id, JSON.stringify(config), hashConfig(config), expected],
        );
        if (updated.rows.length === 0) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "draft was updated concurrently", { retryable: false });
        }
        const next = updated.rows[0]!;
        await auditScoped(client, auth, scope, "agent_draft.update", "agent_draft", id, {
          agentId: String(next.agent_id),
          revision: Number(next.revision),
        });
        return { status: 200, resourceId: id, body: { draft: serializeAgentDraft(next) } };
      },
    });
    reply.code(result.status);
    reply.header("etag", etagForRevision(Number((result.body as { draft: Record<string, unknown> }).draft.revision)));
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.post("/v1/agent-drafts/:id/archive", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { revision?: unknown };
    const expected = parseExpectedRevision(request, body);
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: `POST /v1/agent-drafts/${id}/archive`,
      payload: { expected: expected ?? null },
      run: async (client) => {
        const current = await client.query<Record<string, unknown>>(
          `select * from agent_drafts where id = $1 for update`,
          [id],
        );
        const row = current.rows[0];
        if (!row || row.tenant_id !== scope.tenantId) {
          throw new ApiHttpError(404, "NOT_FOUND", "agent draft not found", { retryable: false });
        }
        if (expected !== undefined && Number(row.revision) !== expected) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "draft was updated concurrently", {
            retryable: false,
            details: { currentRevision: Number(row.revision) },
          });
        }
        if (row.archived_at) {
          return { status: 200, resourceId: id, body: { draft: serializeAgentDraft(row) } };
        }
        const updated = await client.query<Record<string, unknown>>(
          `update agent_drafts set archived_at = now(), revision = revision + 1, updated_at = now()
           where id = $1 returning *`,
          [id],
        );
        const next = updated.rows[0]!;
        await auditScoped(client, auth, scope, "agent_draft.archive", "agent_draft", id, {
          agentId: String(next.agent_id),
          revision: Number(next.revision),
        });
        return { status: 200, resourceId: id, body: { draft: serializeAgentDraft(next) } };
      },
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  const serializeDraftTestRun = (row: Record<string, unknown>) => ({
    id: row.id,
    draftId: row.draft_id,
    agentId: row.agent_id,
    configHash: row.config_hash,
    mode: row.mode,
    status: row.status,
    runId: row.run_id ?? null,
    output: row.output ?? null,
    resultDigest: row.result_digest ?? null,
    sideEffects: row.side_effects ?? [],
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    completedAt: row.completed_at instanceof Date ? row.completed_at.toISOString() : row.completed_at ?? null,
  });

  app.post("/v1/agent-drafts/:id/test-runs", async (request, reply) => {
    const auth = request.auth!;
    let scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const correlation = requestCorrelation(request);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { mode?: unknown; content?: unknown; live?: unknown; model?: unknown };
    const mode = body.mode === "live" ? "live" : body.mode === undefined || body.mode === "fixture" ? "fixture" : null;
    if (!mode) {
      throw new ApiHttpError(400, "INVALID_DRAFT_TEST", 'mode must be "fixture" or "live"', { fieldPath: "mode", retryable: false });
    }
    let modelOverride: { connectionId: string; model: string } | null = null;
    if (body.model !== undefined && body.model !== null) {
      if (typeof body.model !== "object" || Array.isArray(body.model)) {
        throw new ApiHttpError(400, "INVALID_DRAFT_TEST", "model override must contain connectionId and model", {
          fieldPath: "model",
          retryable: false,
        });
      }
      const raw = body.model as Record<string, unknown>;
      const connectionId = typeof raw.connectionId === "string" ? raw.connectionId.trim() : "";
      const modelName = typeof raw.model === "string" ? raw.model.trim() : "";
      if (!connectionId || !modelName || connectionId.length > 200 || modelName.length > 200) {
        throw new ApiHttpError(400, "INVALID_DRAFT_TEST", "model override requires a connectionId and model", {
          fieldPath: "model",
          retryable: false,
        });
      }
      modelOverride = { connectionId, model: modelName };
    }
    const content = typeof body.content === "string" && body.content.trim() ? body.content.trim() : "Hello";
    if (mode === "live" && body.live !== true) {
      throw new ApiHttpError(403, "LIVE_TEST_CONFIRMATION_REQUIRED", "live draft tests require explicit confirmation (live: true)", {
        fieldPath: "live",
        retryable: false,
      });
    }
    if (mode === "live" && !grantsSatisfy(auth.grants, ["agents:live-test"])) {
      throw new ApiHttpError(403, "LIVE_TEST_NOT_AUTHORIZED", "caller does not hold the agents:live-test grant required for live draft tests", {
        retryable: false,
      });
    }
    const testPermissions = workspacePermissions(
      auth,
      scope.via === "operator-grant"
        ? { via: "operator-grant", grantPermissions: scope.grantPermissions }
        : {},
    );
    if (!testPermissions.test) {
      throw new ApiHttpError(403, "FORBIDDEN", "agents:test (or legacy agents:write) grant is required to test drafts", {
        retryable: false,
      });
    }
    await assertBudgetAvailable(scope);
    const draft = await deps.db.one<Record<string, unknown>>(
      `select * from agent_drafts where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (!draft) {
      throw new ApiHttpError(404, "NOT_FOUND", "agent draft not found", { retryable: false });
    }
    if (draft.archived_at) {
      throw new ApiHttpError(409, "DRAFT_ARCHIVED", "archived drafts cannot be tested", { retryable: false });
    }
    const agentId = String(draft.agent_id);
    const draftAgent = await deps.db.one<WorkspaceAgentBaseRow>(
      `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
              created_via, created_at, updated_at
       from agents where id = $1 and tenant_id = $2`,
      [agentId, scope.tenantId],
    );
    if (draftAgent?.lifecycle_mode && scope.via === "member") {
      const resolved = await resolveWorkspaceAgentScope(auth, draftAgent);
      if (!resolved.permissions.test) {
        throw new ApiHttpError(403, "FORBIDDEN", "agents:test (or legacy agents:write) grant is required to test drafts", {
          retryable: false,
        });
      }
      scope = resolved.scope;
    }
    const draftConfig = draft.config as AgentVersionConfig;
    const testRunId = randomUUID();

    // Sandbox execution against an ephemeral unpublished version. Fixture
    // mode rewrites every tool to an echo stub (and drops delegations), so
    // no real backend effect can occur; live mode binds the real tools and
    // is grant-gated above.
    let executionConfig: AgentVersionConfig = structuredClone(draftConfig);
    if (modelOverride) {
      const overriddenModel: AgentVersionConfig["model"] = {
        ...executionConfig.model,
        connectionId: modelOverride.connectionId,
        model: modelOverride.model,
      };
      delete overriddenModel.contextWindow;
      delete overriddenModel.maxOutputTokens;
      delete overriddenModel.capabilities;
      const validated = await validateAgentModelBinding(
        executorFor(deps.db),
        scope.tenantId,
        { ...executionConfig, model: overriddenModel },
        { requireActive: true },
      );
      executionConfig = structuredClone(validated);
    }
    const sideEffects: Array<{ tool: string; mode: string }> = [];
    if (mode === "fixture") {
      const stubFor = (tool: Record<string, unknown>) => ({
        name: String(tool.name),
        description: typeof tool.description === "string" ? tool.description : String(tool.name),
        kind: "echo" as const,
        inputSchema: (tool.inputSchema as never) ?? {
          type: "object",
          properties: {},
        },
      });
      const stubs: Array<Record<string, unknown>> = (draftConfig.tools ?? []).map((tool) =>
        stubFor(tool as unknown as Record<string, unknown>),
      );
      for (const tool of stubs) sideEffects.push({ tool: String(tool.name), mode: "fixture" });
      for (const toolId of draftConfig.toolIds ?? []) {
        const row = await deps.db.one<{ name: string }>(`select name from tools where id = $1 and tenant_id = $2`, [
          toolId,
          scope.tenantId,
        ]);
        if (!row) {
          throw new ApiHttpError(400, "INVALID_DRAFT_TEST", `bound tool ${toolId} was not found for fixture testing`, {
            fieldPath: "config.toolIds",
            retryable: false,
          });
        }
        stubs.push({ name: row.name, description: row.name, kind: "echo", inputSchema: { type: "object", properties: {} } });
        sideEffects.push({ tool: row.name, mode: "fixture" });
      }
      executionConfig = {
        ...executionConfig,
        tools: stubs as unknown as AgentVersionConfig["tools"],
        toolIds: [],
        delegates: [],
        handoffs: [],
      };
    } else {
      for (const tool of draftConfig.tools ?? []) sideEffects.push({ tool: tool.name, mode: "live" });
      for (const toolId of draftConfig.toolIds ?? []) {
        const row = await deps.db.one<{ name: string }>(`select name from tools where id = $1 and tenant_id = $2`, [
          toolId,
          scope.tenantId,
        ]);
        sideEffects.push({ tool: row?.name ?? toolId, mode: "live" });
      }
    }

    const ephemeralVersionId = randomUUID();
    const ephemeralDeploymentId = randomUUID();
    const sessionId = randomUUID();
    const runId = randomUUID();
    let sessionCreated = false;
    let finalStatus: string;
    let outputText: string | null;
    let resultDigest: string | null;
    let insertedTestRun: Record<string, unknown> | undefined;
    let resolvedProvider: Record<string, unknown> | null = null;
    let testRunError: { code?: string; message?: string } | null;
    try {
      await deps.db.tx(async (client) => {
        await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`agent-draft-test:${agentId}`]);
        const minRow = await client.query<{ min_version: number }>(
          `select coalesce(min(version), 0) as min_version from agent_versions where agent_id = $1`,
          [agentId],
        );
        const minVersion = Number(minRow.rows[0]?.min_version ?? 0);
        const ephemeralVersion = minVersion < 0 ? minVersion - 1 : -1;
        await client.query(
          `insert into agent_versions(id, agent_id, version, config, config_hash, published)
           values ($1, $2, $3, $4::jsonb, $5, false)`,
          [ephemeralVersionId, agentId, ephemeralVersion, JSON.stringify(executionConfig), hashConfig(executionConfig)],
        );
        if (mode === "live") {
          const { bindInlineToolsWithClient, bindToolsWithClient } = await import("../../../packages/core/src/app-bind.js");
          await bindToolsWithClient(client, scope.tenantId, ephemeralVersionId, executionConfig);
          await bindInlineToolsWithClient(client, scope.tenantId, ephemeralVersionId, executionConfig);
        }
        await client.query(
          `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [
            ephemeralDeploymentId,
            scope.tenantId,
            agentId,
            ephemeralVersionId,
            `draft-test-${testRunId.slice(0, 8)}`,
            scope.projectId,
            scope.environmentId,
          ],
        );
        await client.query(
          `insert into ownership_links(
             resource_type, resource_id, owning_tenant_id, project_id, environment_id,
             created_by_tenant_id, created_by_principal_id
           ) values ('deployment', $1, $2, $3, $4, $5, $6)
           on conflict (resource_type, resource_id) do nothing`,
          [ephemeralDeploymentId, scope.tenantId, scope.projectId, scope.environmentId, auth.tenantId, auth.principalId],
        );
      });

      const transcriptStore = new PgSessionTranscriptStore(deps.db, scope.tenantId);
      await transcriptStore.createRootSession({
        sessionId,
        deploymentId: ephemeralDeploymentId,
        activeAgentId: agentId,
        model: null,
        title: `Draft test ${mode}`,
        projectId: scope.projectId,
        environmentId: scope.environmentId,
      });
      sessionCreated = true;
      await deps.db.tx(async (client) => {
        await client.query(
          `insert into runs(
             id, tenant_id, principal_id, session_id,
             agent_id, agent_version_id, status, input,
             project_id, environment_id, request_id, trace_id
           )
           values ($1, $2, $3, $4, $5, $6, 'accepted', $7::jsonb, $8, $9, $10, $11)`,
          [
            runId,
            scope.tenantId,
            auth.principalId,
            sessionId,
            agentId,
            ephemeralVersionId,
            JSON.stringify({
              prompt: content,
              draftTestRunId: testRunId,
              draftId: id,
              ...(typeof request.headers.traceparent === "string"
                ? { traceparent: request.headers.traceparent }
                : {}),
            }),
            scope.projectId,
            scope.environmentId,
            correlation.requestId,
            correlation.traceId,
          ],
        );
        const prompt = await transcriptStore.appendUserPrompt(client, {
          sessionId,
          runId,
          messageId: `message:${runId}:user`,
          content,
          agentId,
        });
        await client.query(`update runs set base_sequence = $2 where id = $1`, [runId, prompt.sequence]);
        await client.query(`insert into outbox_jobs(tenant_id, run_id) values ($1, $2)`, [scope.tenantId, runId]);
        if (deps.config.executionMode !== "inline") {
          await client.query(`update runs set status = 'queued', updated_at = now() where id = $1`, [runId]);
        }
      });
      if (deps.config.executionMode === "inline") {
        await executor.executeRun(runId);
      }
      const runRow = await deps.db.one<{
        status: string;
        output: Record<string, unknown> | null;
        error: Record<string, unknown> | null;
      }>(
        `select status, output, error from runs where id = $1`,
        [runId],
      );
      finalStatus = runRow?.status ?? "recorded";
      const rawOutput = runRow?.output ?? {};
      const rawRunError =
        runRow?.error && typeof runRow.error === "object" && !Array.isArray(runRow.error)
          ? runRow.error
          : null;
      const runErrorCode =
        typeof rawRunError?.code === "string" && rawRunError.code.trim()
          ? rawRunError.code.trim()
          : null;
      const runErrorMessage =
        typeof rawRunError?.message === "string" && rawRunError.message.trim()
          ? redactSecrets(rawRunError.message).slice(0, 500)
          : null;
      testRunError =
        runErrorCode || runErrorMessage
          ? {
              ...(runErrorCode ? { code: runErrorCode } : {}),
              ...(runErrorMessage ? { message: runErrorMessage } : {}),
            }
          : null;
      const candidateText =
        typeof rawOutput.output === "string"
          ? rawOutput.output
          : typeof rawOutput.content === "string"
            ? rawOutput.content
            : typeof rawOutput.text === "string"
              ? rawOutput.text
              : "";
      outputText = redactSecrets(candidateText).slice(0, 2000);
      resultDigest = outputText ? createHash("sha256").update(outputText).digest("hex") : null;
      const providerEvent = await deps.db.one<{ data: Record<string, unknown> }>(
        `select data from run_events
         where run_id = $1 and type = 'provider.resolved'
         order by id desc limit 1`,
        [runId],
      );
      const providerServedEvent = await deps.db.one<{ data: Record<string, unknown> }>(
        `select data from run_events
         where run_id = $1 and type = 'provider.served'
         order by id desc limit 1`,
        [runId],
      );
      if (providerEvent?.data) {
        const servedModel =
          typeof providerServedEvent?.data?.actualModel === "string"
            ? providerServedEvent.data.actualModel
            : typeof providerServedEvent?.data?.model === "string"
              ? providerServedEvent.data.model
              : null;
        resolvedProvider = {
          ...(typeof providerEvent.data.connectionId === "string"
            ? { connectionId: providerEvent.data.connectionId }
            : { connectionId: null }),
          ...(typeof providerEvent.data.presetId === "string"
            ? { presetId: providerEvent.data.presetId }
            : {}),
          ...(typeof providerEvent.data.protocol === "string"
            ? { protocol: providerEvent.data.protocol }
            : {}),
          ...(typeof providerEvent.data.model === "string"
            ? { model: providerEvent.data.model }
            : {}),
          ...(servedModel ? { actualModel: servedModel } : {}),
          ...(typeof providerEvent.data.credentialVersion === "number"
            ? { credentialVersion: providerEvent.data.credentialVersion }
            : {}),
        };
      }
      // Record evidence before sandbox teardown cascades the session/run.
      insertedTestRun = await deps.db.one<Record<string, unknown>>(
        `insert into agent_draft_test_runs(
           id, tenant_id, draft_id, agent_id, config_hash, mode, status, run_id, session_id,
           ephemeral_version_id, output, result_digest, side_effects, created_by_principal_id, completed_at
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, now())
         returning *`,
        [
          testRunId,
          scope.tenantId,
          id,
          agentId,
          String(draft.config_hash),
          mode,
          finalStatus,
          runId,
          sessionId,
          ephemeralVersionId,
          outputText,
          resultDigest,
          JSON.stringify(sideEffects),
          auth.principalId,
        ],
      );
    } finally {
      if (sessionCreated && deps.config.executionMode === "inline") {
        // Sandbox resources are torn down after inline execution so the
        // ephemeral deployment can never hijack later production sessions.
        await deps.db.query(`delete from sessions where session_id = $1 and tenant_id = $2`, [sessionId, scope.tenantId]).catch(() => undefined);
        await deps.db.query(`delete from deployments where id = $1 and tenant_id = $2`, [ephemeralDeploymentId, scope.tenantId]).catch(() => undefined);
      }
    }

    await auditScoped(deps.db, auth, scope, "agent_draft.test", "agent_draft", id, {
      testRunId,
      mode,
      status: finalStatus,
      configHash: String(draft.config_hash),
      ...(modelOverride ? { modelOverride } : {}),
    });
    reply.code(201);
    return {
      testRun: {
        ...serializeDraftTestRun(insertedTestRun!),
        ...(testRunError ? { error: testRunError } : {}),
        ...(resolvedProvider ? { provider: resolvedProvider } : {}),
      },
    };
  });

  app.post("/v1/agent-drafts/:id/publish", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { revision?: unknown; expectedConfigHash?: unknown };
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: `POST /v1/agent-drafts/${id}/publish`,
      payload: {
        revision: typeof body.revision === "number" ? body.revision : null,
        expectedConfigHash: typeof body.expectedConfigHash === "string" ? body.expectedConfigHash : null,
      },
      run: async (client) => {
        const current = await client.query<Record<string, unknown>>(
          `select * from agent_drafts where id = $1 for update`,
          [id],
        );
        const draft = current.rows[0];
        if (!draft || draft.tenant_id !== scope.tenantId) {
          throw new ApiHttpError(404, "NOT_FOUND", "agent draft not found", { retryable: false });
        }
        if (draft.archived_at) {
          throw new ApiHttpError(409, "DRAFT_ARCHIVED", "archived drafts cannot be published", { retryable: false });
        }
        if (typeof body.revision === "number" && Number(draft.revision) !== body.revision) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "draft was updated concurrently; reload before publishing", {
            retryable: false,
            details: { currentRevision: Number(draft.revision) },
          });
        }
        if (typeof body.expectedConfigHash === "string" && body.expectedConfigHash !== String(draft.config_hash)) {
          throw new ApiHttpError(409, "PUBLISH_CONFLICT", "draft changed since review; the reviewed digest no longer matches", {
            retryable: false,
          });
        }
        const agentId = String(draft.agent_id);
        if (draft.published_version_id) {
          const existing = await client.query<{ id: string; version: number; config_hash: string }>(
            `select id, version, config_hash from agent_versions where id = $1`,
            [draft.published_version_id],
          );
          if (existing.rows[0] && existing.rows[0].config_hash === String(draft.config_hash)) {
            return {
              status: 200,
              resourceId: existing.rows[0].id,
              body: {
                versionId: existing.rows[0].id,
                agentId,
                version: existing.rows[0].version,
                draftId: id,
                deduplicated: true,
              },
            };
          }
        }
        await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [agentId]);
        const latest = await client.query<{ version: number }>(
          `select coalesce(max(version), 0) as version from agent_versions where agent_id = $1 and version > 0`,
          [agentId],
        );
        const version = Number(latest.rows[0]?.version ?? 0) + 1;
        const versionId = randomUUID();
        const config = await validateAgentModelBinding(
          executorForClient(client),
          scope.tenantId,
          draft.config as AgentVersionConfig,
          { requireActive: true },
        );
        await client.query(
          `insert into agent_versions(id, agent_id, version, config, config_hash, published)
           values ($1, $2, $3, $4::jsonb, $5, true)`,
          [versionId, agentId, version, JSON.stringify(config), String(draft.config_hash)],
        );
        const { bindInlineToolsWithClient, bindToolsWithClient } = await import("../../../packages/core/src/app-bind.js");
        await bindToolsWithClient(client, scope.tenantId, versionId, config);
        await bindInlineToolsWithClient(client, scope.tenantId, versionId, config);
        await client.query(
          `update agent_drafts set published_version_id = $2, published_at = now(), updated_at = now() where id = $1`,
          [id, versionId],
        );
        await auditScoped(client, auth, scope, "agent_draft.publish", "agent_draft", id, {
          agentId,
          versionId,
          version,
          configHash: String(draft.config_hash),
        });
        return {
          status: 201,
          resourceId: versionId,
          body: { versionId, agentId, version, draftId: id, deduplicated: false },
        };
      },
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  // ---------------------------------------------------------------------------
  // Atomic activation, rollback and pause (AGT-23). The environment pointer
  // moves only after commit-time revalidation; conflicts leave traffic put.
  // ---------------------------------------------------------------------------

  const serializePointer = (row: Record<string, unknown> | undefined) =>
    row
      ? {
          agentId: row.agent_id,
          deploymentId: row.deployment_id,
          projectId: row.project_id ?? null,
          environmentId: row.environment_id ?? null,
          revision: Number(row.revision),
          updatedByPrincipalId: row.updated_by_principal_id ?? null,
          updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
        }
      : null;

  const serializeHistory = (row: Record<string, unknown>) => ({
    id: row.id,
    agentId: row.agent_id,
    deploymentId: row.deployment_id,
    previousDeploymentId: row.previous_deployment_id ?? null,
    action: row.action,
    pointerRevision: row.pointer_revision ?? null,
    sourcePackageRef: row.source_package_ref ?? null,
    planDigest: row.plan_digest ?? null,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  });

  async function activationPreflight(
    scope: Awaited<ReturnType<typeof resolveScope>>,
    auth: { grants: readonly string[]; principalId?: string },
    agent: { id: string; name: string },
    versionId: string,
    versionConfig: AgentVersionConfig,
  ) {
    const slug =
      agent.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
    const definition = {
      schemaVersion: "1.0",
      kind: "AgentDefinition",
      name: slug,
      declaredPermissions: derivedPermissions(versionConfig as never),
      config: versionConfig,
    } as PortableAgentDefinition;
    const plan = await preflightAgentDefinition(deps.db, deps.config, {
      definition,
      scope: {
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        environmentId: scope.environmentId,
        legacyDefault: legacyDefaultAllowed(scope),
      },
      principalGrants: auth.grants,
      principalId: auth.principalId,
    });
    const blockers = [...plan.blockers];
    const mcpBlockers = await mcp.deploymentPreflightBlockers(scope.tenantId, versionId);
    for (const blocker of mcpBlockers) {
      blockers.push({
        path: `/config/tools/${blocker.toolName}`,
        code: "MCP_TOOL_REMOVED",
        message: `bound MCP tool ${blocker.toolName} was ${blocker.reason}`,
        remedy: blocker.reason === "removed"
          ? "Accept the staged MCP discovery change or update the agent version."
          : "Review the changed MCP tool schema before activating.",
      });
    }
    return { blockers, planDigest: plan.digest, definitionDigest: plan.definitionDigest };
  }


  // Deploy authority (AGT-45): same-tenant membership alone is not enough to
  // move the pointer or pause a deployment; the caller must hold
  // agents:write (admins included via their grants) unless acting through a
  // delegated operator grant, which resolveScope already permission-checked.
  const gateFingerprint = (kind: "source" | "target", binding: Record<string, unknown>): string =>
    createHash("sha256")
      .update(canonicalManifestJson({ scope: kind === "source" ? "target-mapping-source" : "target-mapping-target", binding }))
      .digest("hex");

  const evaluationRunBindingSnapshot = (
    scope: { tenantId: string; projectId: string | null; environmentId: string | null },
    mode: string,
    candidate: { agentId: string; versionId: string },
    definitionDigest: string | null,
  ): Record<string, unknown> => {
    const core = {
      mode,
      agentId: candidate.agentId,
      versionId: candidate.versionId,
      definitionDigest,
      projectId: scope.projectId ?? null,
      environmentId: scope.environmentId ?? null,
    };
    return { ...core, fingerprint: gateFingerprint("source", core) };
  };

  const activationBindingSnapshot = (
    scope: { tenantId: string; projectId: string | null; environmentId: string | null },
    agentId: string,
    versionId: string,
    definitionDigest: string,
  ): Record<string, unknown> => {
    const core = {
      mode: "production",
      agentId,
      versionId,
      definitionDigest,
      projectId: scope.projectId ?? null,
      environmentId: scope.environmentId ?? null,
    };
    return { ...core, fingerprint: gateFingerprint("target", core) };
  };

  const requireDeployAuthority = (
    auth: { grants: readonly string[]; role: string; scopedGrants?: boolean },
    scope: Awaited<ReturnType<typeof resolveScope>>,
  ) => {
    if (scope.via !== "member") return;
    const unscopedAdmin = auth.role === "admin" && !auth.scopedGrants;
    if (
      !unscopedAdmin &&
      !grantsSatisfy(auth.grants, ["agents:write"]) &&
      !grantsSatisfy(auth.grants, ["agents:deploy"])
    ) {
      throw new ApiHttpError(403, "FORBIDDEN", "agents:deploy (or agents:write) grant is required to change deployments", {
        retryable: false,
      });
    }
  };

  // ---------------------------------------------------------------------------
  // Deployment-scoped browser sessions (AGT-26). A host backend exchanges its
  // own credentials for a short-lived browser token bound to one deployment;
  // browsers never see an admin/API key. Renewal revalidates the principal
  // and that the deployment is still the environment pointer target.
  // ---------------------------------------------------------------------------

  const isoOrNull = (value: unknown): string | null =>
    value instanceof Date ? value.toISOString() : value ? String(value) : null;

  const serializeBrowserSession = (row: Record<string, unknown>, token?: string) => ({
    id: row.id,
    tenantId: row.tenant_id,
    principalId: row.principal_id,
    businessSubject: row.business_subject ?? null,
    audience: row.audience,
    allowedOrigins: row.allowed_origins ?? [],
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    agentId: row.agent_id,
    deploymentId: row.deployment_id,
    expiresAt: isoOrNull(row.expires_at),
    revokedAt: isoOrNull(row.revoked_at),
    createdAt: isoOrNull(row.created_at),
    ...(token ? { token } : {}),
  });

  const requireEmbeddedExchangeAuthority = (
    auth: { grants: readonly string[]; role?: string; scopedGrants?: boolean },
    scope: Awaited<ReturnType<typeof resolveScope>>,
  ) => {
    if (scope.via !== "member") return;
    if (!workspacePermissions(auth).deploy) {
      throw new ApiHttpError(403, "FORBIDDEN", "agents:deploy (or legacy agents:write) grant is required to mint browser sessions", {
        retryable: false,
      });
    }
  };

  const clampBrowserTtl = (value: unknown): number => {
    const parsed = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 900;
    return Math.min(Math.max(parsed, 60), 3600);
  };

  app.post("/v1/embedded-sessions", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireEmbeddedExchangeAuthority(auth, scope);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const audience = typeof body.audience === "string" ? body.audience.trim() : "";
    if (!audience) {
      throw new ApiHttpError(400, "INVALID_EMBEDDED_SESSION", "audience is required", { fieldPath: "audience", retryable: false });
    }
    const allowedOrigins = Array.isArray(body.allowedOrigins)
      ? body.allowedOrigins.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      : [];
    if (allowedOrigins.length === 0) {
      throw new ApiHttpError(400, "INVALID_EMBEDDED_SESSION", "allowedOrigins must list at least one origin", {
        fieldPath: "allowedOrigins",
        retryable: false,
      });
    }
    const principalId = typeof body.principalId === "string" ? body.principalId.trim() : "";
    if (!principalId) {
      throw new ApiHttpError(400, "INVALID_EMBEDDED_SESSION", "principalId is required", { fieldPath: "principalId", retryable: false });
    }
    const principal = await deps.db.one<{ id: string }>(
      `select id from principals where id = $1 and tenant_id = $2`,
      [principalId, scope.tenantId],
    );
    if (!principal) {
      throw new ApiHttpError(404, "NOT_FOUND", "principal not found in this workspace", { fieldPath: "principalId", retryable: false });
    }
    const businessSubject =
      typeof body.businessSubject === "string" && body.businessSubject.trim() ? body.businessSubject.trim() : null;

    let deployment: { id: string; tenant_id: string; agent_id: string; project_id: string | null; environment_id: string | null } | undefined;
    const deploymentId = typeof body.deploymentId === "string" && body.deploymentId ? body.deploymentId : null;
    const agentId = typeof body.agentId === "string" && body.agentId ? body.agentId : null;
    if (deploymentId) {
      deployment = await deps.db.one(
        `select id, tenant_id, agent_id, project_id, environment_id from deployments where id = $1 and tenant_id = $2`,
        [deploymentId, scope.tenantId],
      );
      if (!deployment || !resourceInScope(deployment, scope)) {
        throw new ApiHttpError(404, "NOT_FOUND", "deployment not found in this scope", { fieldPath: "deploymentId", retryable: false });
      }
    } else if (agentId) {
      const agentBase = await deps.db.one<WorkspaceAgentBaseRow>(
        `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
                created_via, created_at, updated_at
         from agents where id = $1 and tenant_id = $2`,
        [agentId, scope.tenantId],
      );
      if (!agentBase) {
        throw new ApiHttpError(404, "NOT_FOUND", "agent not found in this scope", { fieldPath: "agentId", retryable: false });
      }
      let agentScope = scope;
      if (agentBase.lifecycle_mode) {
        const resolved = await resolveWorkspaceAgentScope(auth, agentBase);
        agentScope = resolved.scope;
      }
      if (!agentBase.lifecycle_mode && !resourceInScope(agentBase, scope)) {
        throw new ApiHttpError(404, "NOT_FOUND", "agent not found in this scope", { fieldPath: "agentId", retryable: false });
      }
      const pointer = await deps.db.one<{ deployment_id: string }>(
        `select deployment_id from environment_pointers
         where tenant_id = $1 and agent_id = $2
           and coalesce(project_id, '') = $3 and coalesce(environment_id, '') = $4`,
        [agentBase.tenant_id, agentId, agentScope.projectId ?? "", agentScope.environmentId ?? ""],
      );
      if (pointer) {
        deployment = await deps.db.one(
          `select id, tenant_id, agent_id, project_id, environment_id from deployments where id = $1 and tenant_id = $2`,
          [pointer.deployment_id, scope.tenantId],
        );
      }
      if (!agentBase.lifecycle_mode) {
        deployment ??= await deps.db.one(
          `select id, tenant_id, agent_id, project_id, environment_id from deployments d
           where d.agent_id = $1 and ${scopeFilterSql(scope, "d", { tenant: 2, project: 3, environment: 4, legacyDefault: 5 })}
           order by d.created_at desc limit 1`,
          [agentId, scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope)],
        );
      }
      if (!deployment) {
        if (agentBase.lifecycle_mode) {
          reply.code(409);
          return {
            error: {
              code: "AGENT_NOT_DEPLOYED",
              message: "This agent has no Live version. Deploy changes before creating an embedded session.",
              requestId: request.id,
            },
          };
        }
        throw new ApiHttpError(400, "INVALID_EMBEDDED_SESSION", "agent has no deployment to bind a browser session to", {
          fieldPath: "agentId",
          retryable: false,
        });
      }
    } else {
      throw new ApiHttpError(400, "INVALID_EMBEDDED_SESSION", "deploymentId or agentId is required", {
        fieldPath: "deploymentId",
        retryable: false,
      });
    }

    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + clampBrowserTtl(body.ttlSeconds) * 1000);
    const inserted = await deps.db.one<Record<string, unknown>>(
      `insert into browser_sessions(
         id, tenant_id, principal_id, business_subject, audience, allowed_origins,
         project_id, environment_id, agent_id, deployment_id, token_hash, expires_at,
         created_by_principal_id
       ) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13)
       returning *`,
      [
        randomUUID(),
        scope.tenantId,
        principalId,
        businessSubject,
        audience,
        JSON.stringify(allowedOrigins),
        deployment.project_id,
        deployment.environment_id,
        deployment.agent_id,
        deployment.id,
        hashApiKey(token),
        expiresAt.toISOString(),
        auth.principalId,
      ],
    );
    await audit(deps.db, auth, "embedded_session.create", "browser_session", String(inserted!.id), {
      audience,
      principalId,
      deploymentId: deployment.id,
    });
    reply.code(201);
    return { session: serializeBrowserSession(inserted!, token) };
  });

  app.post("/v1/embedded-sessions/:id/renew", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireEmbeddedExchangeAuthority(auth, scope);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { ttlSeconds?: unknown };
    const current = await deps.db.one<Record<string, unknown>>(
      `select * from browser_sessions where id = $1 and tenant_id = $2 and revoked_at is null`,
      [id, scope.tenantId],
    );
    if (!current) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "browser session not found" } };
    }
    const principal = await deps.db.one<{ id: string }>(
      `select id from principals where id = $1 and tenant_id = $2`,
      [current.principal_id, scope.tenantId],
    );
    if (!principal) {
      throw new ApiHttpError(409, "EMBEDDED_PRINCIPAL_INVALID", "browser session principal no longer exists in this workspace", { retryable: false });
    }
    const deployment = await deps.db.one<{ id: string }>(
      `select id from deployments where id = $1 and tenant_id = $2`,
      [current.deployment_id, scope.tenantId],
    );
    if (!deployment) {
      throw new ApiHttpError(409, "EMBEDDED_DEPLOYMENT_INVALID", "browser session deployment no longer exists", { retryable: false });
    }
    const pointer = await deps.db.one<{ deployment_id: string }>(
      `select deployment_id from environment_pointers
       where tenant_id = $1 and agent_id = $2 and coalesce(project_id, '') = $3 and coalesce(environment_id, '') = $4`,
      [
        scope.tenantId,
        current.agent_id,
        (current.project_id as string | null) ?? "",
        (current.environment_id as string | null) ?? "",
      ],
    );
    if (pointer && String(pointer.deployment_id) !== String(current.deployment_id)) {
      throw new ApiHttpError(409, "EMBEDDED_DEPLOYMENT_SUPERSEDED", "the environment pointer moved; mint a fresh browser session for the active deployment", {
        retryable: false,
      });
    }
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + clampBrowserTtl(body.ttlSeconds) * 1000);
    const renewed = await deps.db.tx(async (client) => {
      await client.query(`update browser_sessions set revoked_at = now() where id = $1`, [id]);
      const inserted = await client.query<Record<string, unknown>>(
        `insert into browser_sessions(
           id, tenant_id, principal_id, business_subject, audience, allowed_origins,
           project_id, environment_id, agent_id, deployment_id, token_hash, expires_at,
           created_by_principal_id
         ) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13)
         returning *`,
        [
          randomUUID(),
          current.tenant_id,
          current.principal_id,
          current.business_subject ?? null,
          current.audience,
          JSON.stringify(current.allowed_origins ?? []),
          current.project_id ?? null,
          current.environment_id ?? null,
          current.agent_id,
          current.deployment_id,
          hashApiKey(token),
          expiresAt.toISOString(),
          auth.principalId,
        ],
      );
      return inserted.rows[0]!;
    });
    await audit(deps.db, auth, "embedded_session.renew", "browser_session", String(renewed.id), {
      replaces: id,
      deploymentId: String(current.deployment_id),
    });
    return { session: serializeBrowserSession(renewed, token) };
  });

  app.delete("/v1/embedded-sessions/:id", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireEmbeddedExchangeAuthority(auth, scope);
    const { id } = request.params as { id: string };
    const updated = await deps.db.one<{ id: string }>(
      `update browser_sessions set revoked_at = now()
       where id = $1 and tenant_id = $2 and revoked_at is null returning id`,
      [id, scope.tenantId],
    );
    if (!updated) {
      const existing = await deps.db.one<{ id: string }>(
        `select id from browser_sessions where id = $1 and tenant_id = $2`,
        [id, scope.tenantId],
      );
      if (!existing) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "browser session not found" } };
      }
      return { revoked: true };
    }
    await audit(deps.db, auth, "embedded_session.revoke", "browser_session", id, {});
    return { revoked: true };
  });

  app.get("/v1/embedded-sessions", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const limit = Math.min(Math.max(Number(query.limit ?? 50), 1), 200);
    const principalId = typeof query.principalId === "string" && query.principalId ? query.principalId : null;
    const agentId = typeof query.agentId === "string" && query.agentId ? query.agentId : null;
    const rows = await deps.db.query<Record<string, unknown>>(
      `select * from browser_sessions bs
       where ${scopeFilterSql(scope, "bs", { tenant: 1, project: 2, environment: 3, legacyDefault: 4 })}
         and ($5::text is null or bs.principal_id = $5)
         and ($6::text is null or bs.agent_id = $6)
       order by bs.created_at desc
       limit $7`,
      [scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope), principalId, agentId, limit],
    );
    return { sessions: rows.map((row) => serializeBrowserSession(row)) };
  });

  // ---------------------------------------------------------------------------
  // Frontend tools and application state (AGT-28). Registration carries
  // schemas only (never code); invocations are acknowledged by ID and
  // complete with a non-authoritative receipt; state is versioned and
  // allowlisted per audience.
  // ---------------------------------------------------------------------------

  const frontendApiError = (error: unknown): never => {
    if (error instanceof FrontendToolError) {
      throw new ApiHttpError(error.status, error.code, error.message, {
        fieldPath: (error as { fieldPath?: string }).fieldPath,
        retryable: false,
      });
    }
    throw error;
  };

  const frontendPrincipal = (
    auth: AuthContext,
    input: { audience?: unknown; principalId?: unknown; deploymentId?: unknown },
  ): { principalId: string; audience: string; deploymentId: string | null } => {
    if (auth.embedded) {
      if (typeof input.audience === "string" && input.audience && input.audience !== auth.embedded.audience) {
        throw new ApiHttpError(403, "FORBIDDEN", "browser session audience mismatch", { retryable: false });
      }
      if (
        typeof input.deploymentId === "string" &&
        input.deploymentId &&
        input.deploymentId !== auth.embedded.deploymentId
      ) {
        throw new ApiHttpError(403, "FORBIDDEN", "browser session deployment mismatch", { retryable: false });
      }
      return {
        principalId: auth.principalId,
        audience: auth.embedded.audience,
        deploymentId: auth.embedded.deploymentId,
      };
    }
    const audience = typeof input.audience === "string" ? input.audience.trim() : "";
    if (!audience) {
      throw new ApiHttpError(400, "INVALID_FRONTEND_TOOL", "audience is required", { fieldPath: "audience", retryable: false });
    }
    const requestedPrincipal =
      typeof input.principalId === "string" && input.principalId ? input.principalId : auth.principalId;
    if (
      requestedPrincipal !== auth.principalId &&
      auth.role !== "admin" &&
      !grantsSatisfy(auth.grants, ["agents:write"])
    ) {
      throw new ApiHttpError(403, "FORBIDDEN", "cannot act for another principal without agents:write", {
        retryable: false,
      });
    }
    return {
      principalId: requestedPrincipal,
      audience,
      deploymentId: typeof input.deploymentId === "string" && input.deploymentId ? input.deploymentId : null,
    };
  };

  const serializeFrontendRegistration = (row: Record<string, unknown>) => ({
    id: row.id,
    tenantId: row.tenant_id,
    principalId: row.principal_id,
    audience: row.audience,
    deploymentId: row.deployment_id ?? null,
    tools: row.tools ?? [],
    stateKeys: row.state_keys ?? [],
    createdAt: isoOrNull(row.created_at),
    updatedAt: isoOrNull(row.updated_at),
  });

  app.post("/v1/frontend-tools/registrations", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, unknown>;
    let validated: ReturnType<typeof validateFrontendRegistration>;
    try {
      validated = validateFrontendRegistration(body);
    } catch (error) {
      frontendApiError(error);
    }
    const identity = frontendPrincipal(auth, {
      audience: validated!.audience,
      principalId: body.principalId,
      deploymentId: validated!.deploymentId ?? undefined,
    });
    try {
      const row = await upsertFrontendRegistration(deps.db, {
        tenantId: scope.tenantId,
        principalId: identity.principalId,
        audience: identity.audience,
        deploymentId: identity.deploymentId,
        tools: validated!.tools,
        stateKeys: validated!.stateKeys,
      });
      await audit(deps.db, auth, "frontend_tools.register", "frontend_registration", String(row.id), {
        audience: identity.audience,
        tools: validated!.tools.map((tool) => tool.name),
      });
      reply.code(201);
      return { registration: serializeFrontendRegistration(row) };
    } catch (error) {
      return frontendApiError(error);
    }
  });

  app.get("/v1/frontend-tools/registrations", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const requestedPrincipal = typeof query.principalId === "string" && query.principalId ? query.principalId : null;
    if (auth.embedded && requestedPrincipal && requestedPrincipal !== auth.principalId) {
      throw new ApiHttpError(403, "FORBIDDEN", "browser sessions can only read their own registrations", {
        retryable: false,
      });
    }
    if (!auth.embedded && requestedPrincipal && requestedPrincipal !== auth.principalId && auth.role !== "admin") {
      throw new ApiHttpError(403, "FORBIDDEN", "cannot read another principal's registrations", { retryable: false });
    }
    const principalId = auth.embedded ? auth.principalId : (requestedPrincipal ?? auth.principalId);
    const rows = await deps.db.query<Record<string, unknown>>(
      `select * from frontend_tool_registrations
       where tenant_id = $1 and principal_id = $2 order by updated_at desc`,
      [scope.tenantId, principalId],
    );
    return { registrations: rows.map(serializeFrontendRegistration) };
  });

  app.post("/v1/frontend-tools/invocations", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:write", requestedScope(request));
    const body = (request.body ?? {}) as { sessionId?: unknown; toolName?: unknown; arguments?: unknown };
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
    const toolName = typeof body.toolName === "string" ? body.toolName : "";
    if (!sessionId || !toolName) {
      throw new ApiHttpError(400, "INVALID_FRONTEND_TOOL", "sessionId and toolName are required", { retryable: false });
    }
    const session = await deps.db.one<{ session_id: string; deployment_id: string | null; tenant_id: string }>(
      `select session_id, deployment_id, tenant_id from sessions where session_id = $1 and tenant_id = $2`,
      [sessionId, scope.tenantId],
    );
    if (!session) {
      throw new ApiHttpError(404, "NOT_FOUND", "session not found", { retryable: false });
    }
    const registration = await findFrontendRegistration(deps.db, {
      tenantId: scope.tenantId,
      principalId: auth.principalId,
      deploymentId: session.deployment_id,
    });
    const tools = (registration?.tools as Array<{ name: string }> | undefined) ?? [];
    if (!tools.some((tool) => tool.name === toolName)) {
      throw new ApiHttpError(400, "FRONTEND_TOOL_NOT_REGISTERED", `frontend tool "${toolName}" is not registered by this client`, {
        fieldPath: "toolName",
        retryable: false,
      });
    }
    const latestRun = await deps.db.one<{ id: string }>(
      `select id from runs where session_id = $1 and tenant_id = $2 order by created_at desc limit 1`,
      [sessionId, scope.tenantId],
    );
    const row = await createFrontendInvocation(deps.db, {
      tenantId: scope.tenantId,
      principalId: auth.principalId,
      audience: registration ? String(registration.audience) : null,
      sessionId,
      runId: latestRun?.id ?? null,
      deploymentId: session.deployment_id,
      toolName,
      arguments: body.arguments ?? {},
    });
    reply.code(201);
    return { invocation: invocationReceipt(row) };
  });

  const loadInvocationForClient = async (auth: AuthContext, id: string) => {
    const row = await deps.db.one<Record<string, unknown>>(
      `select * from frontend_tool_invocations where id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!row) {
      throw new ApiHttpError(404, "NOT_FOUND", "frontend tool invocation not found", { retryable: false });
    }
    if (auth.embedded && row.principal_id !== auth.principalId) {
      throw new ApiHttpError(403, "FORBIDDEN", "invocation belongs to a different browser user", { retryable: false });
    }
    return row;
  };

  app.post("/v1/frontend-tools/invocations/:id/ack", async (request) => {
    const auth = request.auth!;
    await resolveScope(deps.db, auth, "sessions:write", requestedScope(request));
    const { id } = request.params as { id: string };
    await loadInvocationForClient(auth, id);
    try {
      const row = await ackFrontendInvocation(deps.db, { tenantId: auth.tenantId, invocationId: id });
      return { receipt: invocationReceipt(row) };
    } catch (error) {
      return frontendApiError(error);
    }
  });

  app.post("/v1/frontend-tools/invocations/:id/result", async (request) => {
    const auth = request.auth!;
    await resolveScope(deps.db, auth, "sessions:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { status?: unknown; output?: unknown; error?: unknown };
    const status = body.status === "completed" || body.status === "unsupported" || body.status === "error"
      ? body.status
      : null;
    if (!status) {
      throw new ApiHttpError(400, "INVALID_FRONTEND_TOOL", "status must be completed, unsupported, or error", {
        fieldPath: "status",
        retryable: false,
      });
    }
    await loadInvocationForClient(auth, id);
    try {
      const row = await completeFrontendInvocation(deps.db, {
        tenantId: auth.tenantId,
        invocationId: id,
        status,
        output: body.output,
        error: typeof body.error === "string" ? body.error : undefined,
      });
      return { receipt: invocationReceipt(row) };
    } catch (error) {
      return frontendApiError(error);
    }
  });

  app.put("/v1/frontend-tools/state", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:write", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, unknown>;
    const identity = frontendPrincipal(auth, {
      audience: body.audience,
      principalId: body.principalId,
      deploymentId: body.deploymentId,
    });
    const key = typeof body.key === "string" ? body.key : "";
    const version = typeof body.version === "number" ? body.version : Number.NaN;
    if (!key || !Number.isInteger(version) || version < 1) {
      throw new ApiHttpError(400, "INVALID_FRONTEND_TOOL", "key and a positive integer version are required", {
        retryable: false,
      });
    }
    try {
      const saved = await publishAppState(deps.db, {
        tenantId: scope.tenantId,
        principalId: identity.principalId,
        audience: identity.audience,
        key,
        value: body.value ?? null,
        version,
      });
      return {
        state: {
          key: saved.state_key,
          value: saved.value,
          version: Number(saved.version),
          updatedAt: isoOrNull(saved.updated_at),
        },
      };
    } catch (error) {
      return frontendApiError(error);
    }
  });

  app.get("/v1/frontend-tools/state", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const identity = frontendPrincipal(auth, {
      audience: typeof query.audience === "string" ? query.audience : undefined,
      principalId: typeof query.principalId === "string" ? query.principalId : undefined,
    });
    const values = await readAppState(deps.db, {
      tenantId: scope.tenantId,
      principalId: identity.principalId,
      audience: identity.audience,
    });
    return { state: values };
  });

  // ---------------------------------------------------------------------------
  // Interaction requests (AGT-29): durable scoped requests with schema
  // snapshot, deadline and revision. Only the responder can see or answer;
  // responses commit exactly once under revision control.
  // ---------------------------------------------------------------------------

  const interactionApiError = (error: unknown): never => {
    if (error instanceof InteractionError) {
      throw new ApiHttpError(error.status, error.code, error.message, {
        fieldPath: error.fieldPath,
        retryable: false,
      });
    }
    throw error;
  };

  const interactionResponder = (auth: AuthContext, requested?: unknown): string => {
    const principalId = typeof requested === "string" && requested ? requested : auth.principalId;
    if (
      !auth.embedded &&
      principalId !== auth.principalId &&
      auth.role !== "admin" &&
      !grantsSatisfy(auth.grants, ["agents:write"])
    ) {
      throw new ApiHttpError(403, "FORBIDDEN", "cannot assign interactions to another principal without agents:write", {
        retryable: false,
      });
    }
    return auth.embedded ? auth.principalId : principalId;
  };

  app.post("/v1/interactions", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:write", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, unknown>;
    const sessionId = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : null;
    let runId = typeof body.runId === "string" && body.runId ? body.runId : null;
    if (sessionId) {
      const session = await deps.db.one<{ session_id: string }>(
        `select session_id from sessions where session_id = $1 and tenant_id = $2`,
        [sessionId, scope.tenantId],
      );
      if (!session) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "session not found" } };
      }
      if (!runId) {
        const latest = await deps.db.one<{ id: string }>(
          `select id from runs where session_id = $1 and tenant_id = $2 order by created_at desc limit 1`,
          [sessionId, scope.tenantId],
        );
        runId = latest?.id ?? null;
      }
    }
    try {
      const row = await createInteraction(deps.db, {
        tenantId: scope.tenantId,
        principalId: interactionResponder(auth, body.responderPrincipalId),
        createdByPrincipalId: auth.principalId,
        sessionId,
        runId,
        kind: (typeof body.kind === "string" ? body.kind : "input") as InteractionKind,
        prompt: typeof body.prompt === "string" ? body.prompt : null,
        fields: body.fields,
        component: body.component,
        deadlineSeconds: typeof body.deadlineSeconds === "number" ? body.deadlineSeconds : null,
      });
      if (sessionId && runId) {
        await deps.db.query(
          `insert into run_events(tenant_id, run_id, session_id, type, data)
           values ($1, $2, $3, 'interaction.requested', $4::jsonb)`,
          [
            scope.tenantId,
            runId,
            sessionId,
            JSON.stringify({ interactionId: row.id, kind: row.kind, prompt: row.prompt ?? null }),
          ],
        );
      }
      await audit(deps.db, auth, "interaction.create", "interaction", String(row.id), {
        kind: row.kind,
        sessionId,
      });
      reply.code(201);
      return { interaction: serializeInteraction(row) };
    } catch (error) {
      return interactionApiError(error);
    }
  });

  app.get("/v1/interactions/pending", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const principalId = interactionResponder(
      auth,
      typeof query.principalId === "string" ? query.principalId : undefined,
    );
    const sessionId = typeof query.sessionId === "string" && query.sessionId ? query.sessionId : null;
    const rows = await listPendingInteractions(deps.db, {
      tenantId: scope.tenantId,
      principalId,
      sessionId,
    });
    return { interactions: rows.map(serializeInteraction) };
  });

  app.get("/v1/interactions/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      const row = await loadInteractionForResponder(deps.db, {
        tenantId: scope.tenantId,
        interactionId: id,
        principalId: auth.principalId,
        markDelivered: true,
      });
      return { interaction: serializeInteraction(row) };
    } catch (error) {
      // Creators and admins may also inspect their own requests.
      if (error instanceof InteractionError && error.code === "NOT_FOUND") {
        const row = await deps.db.one<Record<string, unknown>>(
          `select * from interaction_requests where id = $1 and tenant_id = $2`,
          [id, scope.tenantId],
        );
        if (row && (row.created_by_principal_id === auth.principalId || auth.role === "admin")) {
          return { interaction: serializeInteraction(row) };
        }
      }
      return interactionApiError(error);
    }
  });

  app.post("/v1/interactions/:id/respond", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { revision?: unknown; response?: unknown };
    if (typeof body.revision !== "number" || !Number.isInteger(body.revision)) {
      throw new ApiHttpError(400, "INVALID_INTERACTION", "revision (integer) is required", {
        fieldPath: "revision",
        retryable: false,
      });
    }
    if (!body.response || typeof body.response !== "object" || Array.isArray(body.response)) {
      throw new ApiHttpError(400, "INVALID_INTERACTION", "response must be an object", {
        fieldPath: "response",
        retryable: false,
      });
    }
    try {
      const row = await respondToInteraction(deps.db, {
        tenantId: scope.tenantId,
        interactionId: id,
        principalId: auth.principalId,
        revision: body.revision,
        response: body.response as Record<string, unknown>,
      });
      return { receipt: interactionReceipt(row) };
    } catch (error) {
      return interactionApiError(error);
    }
  });

  app.post("/v1/interactions/:id/cancel", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { revision?: unknown };
    const row = await deps.db.one<Record<string, unknown>>(
      `select * from interaction_requests where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (!row) {
      throw new ApiHttpError(404, "NOT_FOUND", "interaction not found", { retryable: false });
    }
    if (
      row.principal_id !== auth.principalId &&
      row.created_by_principal_id !== auth.principalId &&
      auth.role !== "admin"
    ) {
      throw new ApiHttpError(404, "NOT_FOUND", "interaction not found", { retryable: false });
    }
    try {
      const cancelled = await cancelInteraction(deps.db, {
        tenantId: scope.tenantId,
        interactionId: id,
        revision: typeof body.revision === "number" ? body.revision : undefined,
      });
      return { receipt: interactionReceipt(cancelled) };
    } catch (error) {
      return interactionApiError(error);
    }
  });

  app.post("/v1/interactions/expire", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:write", requestedScope(request));
    const body = (request.body ?? {}) as { sessionId?: unknown };
    const sessionId = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : null;
    const expired = await expireOverdueInteractions(deps.db, scope.tenantId, sessionId);
    return { expired };
  });


  // ---------------------------------------------------------------------------
  // Scoped evaluation catalog (AGT-61): suites, datasets and graders with
  // immutable published revisions and optimistic draft edits.
  // ---------------------------------------------------------------------------

  const catalogScopeOf = (scope: Awaited<ReturnType<typeof resolveScope>>) => ({
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    legacyDefault: legacyDefaultAllowed(scope),
  });

  const catalogError = (error: unknown): never => {
    if (error instanceof CatalogError) {
      throw new ApiHttpError(error.status, error.code, error.message, {
        fieldPath: error.fieldPath,
        retryable: false,
        details: error.details,
      });
    }
    throw error;
  };

  const judgeError = (error: unknown): never => {
    if (error instanceof JudgeError) {
      throw new ApiHttpError(error.status, error.code, error.message, {
        fieldPath: error.fieldPath,
        retryable: false,
        details: error.details,
      });
    }
    return catalogError(error);
  };

  const gateError = (error: unknown): never => {
    if (error instanceof GateError) {
      throw new ApiHttpError(error.status, error.code, error.message, {
        fieldPath: error.fieldPath,
        retryable: false,
        details: error.details,
      });
    }
    return catalogError(error);
  };

  const captureError = (error: unknown): never => {
    if (error instanceof CaptureError) {
      throw new ApiHttpError(error.status, error.code, error.message, {
        fieldPath: error.fieldPath,
        retryable: false,
        details: error.details,
      });
    }
    return catalogError(error);
  };

  const queueError = (error: unknown): never => {
    if (error instanceof EvaluationQueueError) {
      throw new ApiHttpError(error.status, error.code, error.message, {
        retryable: error.status === 429 || error.status === 503,
        details: error.details,
      });
    }
    return catalogError(error);
  };

  const serializeCatalogRevision = (kind: EvaluationResourceKind, row: Record<string, unknown>) => ({
    id: row.id,
    resourceId: row[`${kind}_id`],
    revision: Number(row.revision),
    status: row.status,
    payload: row.payload,
    digest: row.digest,
    dependencies: row.dependencies ?? {},
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: isoOrNull(row.created_at),
    publishedAt: isoOrNull(row.published_at),
  });

  const serializeCatalogResource = (row: Record<string, unknown>) => ({
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    archivedAt: isoOrNull(row.archived_at),
    latestRevision: row.latest_revision !== null && row.latest_revision !== undefined ? Number(row.latest_revision) : null,
    latestDigest: row.latest_digest ?? null,
    latestStatus: row.latest_status ?? null,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: isoOrNull(row.created_at),
    updatedAt: isoOrNull(row.updated_at),
  });

  const registerCatalogRoutes = (
    kind: EvaluationResourceKind,
    basePath: string,
    validate: (payload: unknown) => Array<{ path: string; code: string; message: string }>,
  ) => {
    app.post(basePath, async (request, reply) => {
      const auth = request.auth!;
      const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
      const body = (request.body ?? {}) as { name?: unknown; payload?: unknown };
      const issues = validate(body.payload);
      if (issues.length > 0) {
        throw new ApiHttpError(400, "INVALID_PAYLOAD", "payload failed validation", {
          retryable: false,
          details: { issues },
        });
      }
      try {
        const { resource, revision } = await createCatalogResource(deps.db, {
          kind,
          scope: catalogScopeOf(scope),
          name: typeof body.name === "string" ? body.name : "",
          payload: body.payload,
          principalId: auth.principalId,
        });
        await audit(deps.db, auth, `evaluation_${kind}.create`, `evaluation_${kind}`, String(resource.id), {
          name: resource.name,
          revision: revision.revision,
        });
        reply.code(201);
        return {
          resource: serializeCatalogResource({ ...resource, latest_revision: revision.revision, latest_digest: revision.digest, latest_status: revision.status }),
          revision: serializeCatalogRevision(kind, revision as unknown as Record<string, unknown>),
        };
      } catch (error) {
        return catalogError(error);
      }
    });

    app.get(basePath, async (request) => {
      const auth = request.auth!;
      const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
      const rows = await listCatalogResources(deps.db, kind, catalogScopeOf(scope));
      return { resources: rows.map(serializeCatalogResource) };
    });

    app.get(`${basePath}/:id`, async (request) => {
      const auth = request.auth!;
      const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
      const { id } = request.params as { id: string };
      try {
        const { resource, revisions } = await getCatalogResource(deps.db, kind, catalogScopeOf(scope), id);
        return {
          resource: serializeCatalogResource(resource),
          revisions: revisions.map((row) => serializeCatalogRevision(kind, row as unknown as Record<string, unknown>)),
        };
      } catch (error) {
        return catalogError(error);
      }
    });

    app.get(`${basePath}/:id/revisions/:revision`, async (request) => {
      const auth = request.auth!;
      const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
      const { id, revision } = request.params as { id: string; revision: string };
      try {
        const result = await getCatalogRevision(deps.db, kind, catalogScopeOf(scope), id, Number(revision));
        return { revision: serializeCatalogRevision(kind, result.revision as unknown as Record<string, unknown>) };
      } catch (error) {
        return catalogError(error);
      }
    });

    app.put(`${basePath}/:id/draft`, async (request) => {
      const auth = request.auth!;
      const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { payload?: unknown; expectedRevision?: unknown };
      if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
        throw new ApiHttpError(400, "REVISION_REQUIRED", "expectedRevision is required", {
          fieldPath: "expectedRevision",
          retryable: false,
        });
      }
      const issues = validate(body.payload);
      if (issues.length > 0) {
        throw new ApiHttpError(400, "INVALID_PAYLOAD", "payload failed validation", {
          retryable: false,
          details: { issues },
        });
      }
      try {
        const revision = await updateCatalogDraft(deps.db, {
          kind,
          scope: catalogScopeOf(scope),
          resourceId: id,
          payload: body.payload,
          expectedRevision: body.expectedRevision,
          principalId: auth.principalId,
        });
        await audit(deps.db, auth, `evaluation_${kind}.update_draft`, `evaluation_${kind}`, id, {
          revision: revision.revision,
        });
        return { revision: serializeCatalogRevision(kind, revision as unknown as Record<string, unknown>) };
      } catch (error) {
        return catalogError(error);
      }
    });

    app.post(`${basePath}/:id/validate`, async (request) => {
      const auth = request.auth!;
      const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { payload?: unknown };
      let payload = body.payload;
      if (payload === undefined) {
        try {
          payload = (await getCatalogRevision(deps.db, kind, catalogScopeOf(scope), id)).revision.payload;
        } catch (error) {
          return catalogError(error);
        }
      }
      const issues = validate(payload);
      return {
        valid: issues.length === 0,
        issues,
        digest: evaluationPayloadDigest(payload),
      };
    });

    app.post(`${basePath}/:id/publish`, async (request) => {
      const auth = request.auth!;
      const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { expectedRevision?: unknown };
      if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
        throw new ApiHttpError(400, "REVISION_REQUIRED", "expectedRevision is required", {
          fieldPath: "expectedRevision",
          retryable: false,
        });
      }
      try {
        if (kind === "suite") {
          const latest = await getCatalogRevision(deps.db, "suite", catalogScopeOf(scope), id, body.expectedRevision);
          const blockers = [
            ...(await validateSuitePublication(deps.db, catalogScopeOf(scope), latest.revision.payload)),
            ...(await validateSuiteCaptureRefs(deps.db, catalogScopeOf(scope), latest.revision.payload)),
          ];
          if (blockers.length > 0) {
            throw new ApiHttpError(400, "PUBLISH_BLOCKED", "suite references or graders must be resolved before publishing", {
              retryable: false,
              details: { blockers },
            });
          }
        }
        const revision = await publishCatalogRevision(deps.db, {
          kind,
          scope: catalogScopeOf(scope),
          resourceId: id,
          expectedRevision: body.expectedRevision,
        });
        await audit(deps.db, auth, `evaluation_${kind}.publish`, `evaluation_${kind}`, id, {
          revision: revision.revision,
          digest: revision.digest,
        });
        return { revision: serializeCatalogRevision(kind, revision as unknown as Record<string, unknown>) };
      } catch (error) {
        return catalogError(error);
      }
    });

    app.post(`${basePath}/:id/archive`, async (request) => {
      const auth = request.auth!;
      const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
      const { id } = request.params as { id: string };
      try {
        const resource = await archiveCatalogResource(deps.db, {
          kind,
          scope: catalogScopeOf(scope),
          resourceId: id,
        });
        await audit(deps.db, auth, `evaluation_${kind}.archive`, `evaluation_${kind}`, id, {});
        return { resource: serializeCatalogResource(resource) };
      } catch (error) {
        return catalogError(error);
      }
    });
  };

  registerCatalogRoutes("suite", "/v1/evaluations/suites", validateSuitePayload);
  registerCatalogRoutes("dataset", "/v1/evaluations/datasets", validateDatasetPayload);
  registerCatalogRoutes("grader", "/v1/evaluations/graders", validateGraderPayload);


  app.get("/v1/evaluations/suites/:id/export", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const revisionParam = (request.query as Record<string, unknown>).revision;
    try {
      const document = await exportEvaluationSuite(deps.db, {
        scope: catalogScopeOf(scope),
        suiteId: id,
        revision: typeof revisionParam === "string" ? Number(revisionParam) : undefined,
      });
      return { document };
    } catch (error) {
      return catalogError(error);
    }
  });

  app.post("/v1/evaluations/imports/preview", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const body = (request.body ?? {}) as { document?: unknown; remapping?: EvaluationImportRemapping };
    try {
      const plan = await planEvaluationImport(deps.db, {
        scope: catalogScopeOf(scope),
        document: body.document,
        remapping: body.remapping,
      });
      return { plan };
    } catch (error) {
      return catalogError(error);
    }
  });

  app.post("/v1/evaluations/imports", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const body = (request.body ?? {}) as { document?: unknown; remapping?: EvaluationImportRemapping };
    try {
      const result = await commitEvaluationImport(deps.db, {
        scope: catalogScopeOf(scope),
        document: body.document,
        remapping: body.remapping,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "evaluation_suite.import", "evaluation_suite", String(result.suite.id), {
        sourceDigest: result.plan.sourceDigest,
        suiteName: result.plan.suiteName,
      });
      reply.code(201);
      return {
        resource: serializeCatalogResource(result.suite),
        revision: serializeCatalogRevision("suite", result.revision as unknown as Record<string, unknown>),
        plan: result.plan,
      };
    } catch (error) {
      return catalogError(error);
    }
  });


  app.post("/v1/evaluations/preview", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, any>;
    const mode =
      body.mode === "sandbox" ? "sandbox" : body.mode === "mock" ? "mock" : body.mode === "replay" ? "replay" : null;
    if (!mode) {
      throw new ApiHttpError(400, "INVALID_PREVIEW", 'mode must be "mock", "sandbox" or "replay"', { fieldPath: "mode", retryable: false });
    }
    if (typeof body.suiteId !== "string" || !body.suiteId) {
      throw new ApiHttpError(400, "INVALID_PREVIEW", "suiteId is required", { fieldPath: "suiteId", retryable: false });
    }
    try {
      let preview = await previewEvaluation(deps.db, {
        scope: catalogScopeOf(scope),
        principalId: auth.principalId,
        suiteId: body.suiteId,
        revision: typeof body.revision === "number" ? body.revision : undefined,
        mode,
        target: {
          agentId: typeof body.target?.agentId === "string" ? body.target.agentId : undefined,
          deploymentId: typeof body.target?.deploymentId === "string" ? body.target.deploymentId : undefined,
          versionId: typeof body.target?.versionId === "string" ? body.target.versionId : undefined,
        },
        repeat: typeof body.repeat === "number" ? body.repeat : undefined,
        maxConcurrent: typeof body.maxConcurrent === "number" ? body.maxConcurrent : undefined,
        replayOfRunId: typeof body.replayOfRunId === "string" ? body.replayOfRunId : undefined,
        budget: {
          currency: typeof body.budget?.currency === "string" ? body.budget.currency : undefined,
          limitMinor: typeof body.budget?.limitMinor === "number" ? body.budget.limitMinor : undefined,
          limitUsd: typeof body.budget?.limitUsd === "number" ? body.budget.limitUsd : undefined,
          hardLimit: body.budget?.hardLimit === true,
        },
      });
      const suiteRevision = await getCatalogRevision(deps.db, "suite", catalogScopeOf(scope), body.suiteId, preview.suite.revision);
      const captureBlockers = await validateSuiteCaptureRefs(deps.db, catalogScopeOf(scope), suiteRevision.revision.payload);
      if (captureBlockers.length > 0) {
        preview = { ...preview, blockers: [...preview.blockers, ...captureBlockers] };
      }
      return { preview };
    } catch (error) {
      return catalogError(error);
    }
  });

  // ---------------------------------------------------------------------------
  // Customer evaluation runs (AGT-64): bounded worker over the run/trial
  // ledger, executing trials against an isolated sandbox deployment.
  // Mock mode swaps in the deterministic model factory; sandbox mode uses
  // the server executor. Admission recomputes the preview and verifies the
  // digest before anything is dispatched.
  // ---------------------------------------------------------------------------

  const mockExecutor = new LocalRunExecutor({
    db: deps.db,
    config: deps.config,
    modelFactory: deps.evaluationMockModelFactory ?? createDeterministicModelFactory(),
    knowledge,
    mcp,
    webSearch,
    logger: app.log,
  });
  const evaluationWorkersRunning = new Set<string>();

  const serializeEvaluationRun = (row: Record<string, unknown>) => ({
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    suiteId: row.suite_id,
    suiteRevision: Number(row.suite_revision),
    suiteDigest: row.suite_digest,
    candidate: row.candidate ?? {},
    mode: row.mode,
    status: row.status,
    previewDigest: row.preview_digest ?? null,
    repeatOfRunId: row.repeat_of_run_id ?? null,
    replayOfRunId: row.replay_of_run_id ?? null,
    evaluationIsolation: row.evaluation_isolation === true,
    definitionDigest: row.definition_digest ?? null,
    gatePolicyId: row.gate_policy_id ?? null,
    gatePolicyRevisionId: row.gate_policy_revision_id ?? null,
    gatePolicyDigest: row.gate_policy_digest ?? null,
    invalidatedAt: isoOrNull(row.invalidated_at),
    invalidationReason: row.invalidation_reason ?? null,
    leaseEpoch: Number(row.lease_epoch ?? 0),
    attemptCount: Number(row.attempt_count ?? 0),
    cleanupStatus: row.cleanup_status ?? "pending",
    reservedCostUsd: Number(row.reserved_cost_usd ?? 0),
    sandboxDeploymentId: row.sandbox_deployment_id ?? null,
    repeat: Number(row.repeat_count),
    maxConcurrent: Number(row.max_concurrent),
    budget: row.budget ?? {},
    totalTrials: Number(row.total_trials),
    completedTrials: Number(row.completed_trials),
    passedTrials: Number(row.passed_trials ?? 0),
    failedTrials: Number(row.failed_trials),
    cancelledTrials: Number(row.cancelled_trials),
    costUsd: Number(row.cost_usd ?? 0),
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: isoOrNull(row.created_at),
    updatedAt: isoOrNull(row.updated_at),
    completedAt: isoOrNull(row.completed_at),
    cancelledAt: isoOrNull(row.cancelled_at),
    statusUrl: `/v1/evaluations/runs/${row.id}`,
  });

  const serializeEvaluationTrial = (row: Record<string, unknown>) => ({
    id: row.id,
    runId: row.run_id,
    trialId: row.trial_id,
    taskId: row.task_id,
    trial: Number(row.trial),
    datasetRowId: row.dataset_row_id ?? null,
    status: row.status,
    score: row.score !== null && row.score !== undefined ? Number(row.score) : null,
    passed: row.passed ?? null,
    grades: row.grades ?? [],
    executionSummary: row.execution_summary ?? {},
    error: row.error ?? null,
    createdAt: isoOrNull(row.created_at),
    updatedAt: isoOrNull(row.updated_at),
    completedAt: isoOrNull(row.completed_at),
  });

  async function loadTrialSpecs(run: Record<string, unknown>) {
    const scope = {
      tenantId: String(run.tenant_id),
      projectId: (run.project_id as string | null) ?? null,
      environmentId: (run.environment_id as string | null) ?? null,
      legacyDefault: false,
    };
    const { revision } = await getCatalogRevision(deps.db, "suite", scope, String(run.suite_id), Number(run.suite_revision));
    const depsMap = suiteDependencies(revision.payload);
    const datasetsByName = new Map<string, { rows: Array<Record<string, any>> }>();
    for (const dep of depsMap.datasets) {
      const found = await deps.db.one<{ payload: { rows?: Array<Record<string, any>> } }>(
        `select r.payload from evaluation_datasets d
         join evaluation_dataset_revisions r on r.dataset_id = d.id
         where d.tenant_id = $1 and coalesce(d.project_id, '') = $2 and coalesce(d.environment_id, '') = $3
           and d.name = $4 and d.archived_at is null
         order by (r.status = 'published') desc, r.revision desc limit 1`,
        [scope.tenantId, scope.projectId ?? "", scope.environmentId ?? "", dep.name],
      );
      if (found) datasetsByName.set(dep.name, { rows: found.payload?.rows ?? [] });
    }
    return new Map(
      expandEvaluationTrials({
        suitePayload: revision.payload,
        datasetsByName,
        repeat: Number(run.repeat_count),
      }).map((spec) => [spec.trialId, spec]),
    );
  }

  async function executeEvaluationTrial(
    run: Record<string, unknown>,
    trialRow: Record<string, unknown>,
    spec: ExpandedTrialSpec,
    leaseOwner: string,
    leaseEpoch: number,
  ): Promise<void> {
    const tenantId = String(run.tenant_id);
    const runId = String(run.id);
    const lease = {
      tenantId,
      runId,
      leaseOwner,
      leaseEpoch,
      trialRowId: String(trialRow.id),
    };
    if (run.mode === "replay") {
      const sourceRunId = typeof run.replay_of_run_id === "string" ? run.replay_of_run_id : "";
      const sourceTrial = sourceRunId
        ? await deps.db.one<Record<string, unknown>>(
            `select execution_summary, replay_observations from evaluation_trials
             where run_id = $1 and trial_id = $2 and tenant_id = $3`,
            [sourceRunId, spec.trialId, tenantId],
          )
        : undefined;
      const observation = extractReplayObservations(sourceTrial ?? {});
      if (!observation) {
        await finalizeEvaluationTrialWithLease(deps.db, {
          ...lease,
          status: "failed",
          score: null,
          passed: false,
          grades: [],
          executionSummary: { replayOfRunId: sourceRunId || null },
          error: `REPLAY_OBSERVATION_MISSING: no recorded observation for trial "${spec.trialId}"`,
          agentSessionId: null,
          agentRunIds: [],
          costUsd: 0,
        });
        return;
      }
      const graded = gradeReplayObservation(spec, observation);
      await finalizeEvaluationTrialWithLease(deps.db, {
        ...lease,
        status: "completed",
        score: graded.score,
        passed: graded.passed,
        grades: graded.grades,
        executionSummary: {
          ...observation,
          replayOfRunId: sourceRunId || null,
          costUsd: Number(observation.metrics?.costUsd ?? 0),
          totalTokens: Number(observation.metrics?.totalTokens ?? 0),
          finalOutput: redactSecrets(observation.finalOutput).slice(0, 2000),
          assistantTranscript: redactSecrets(observation.assistantTranscript).slice(0, 8000),
          toolCalls: observation.toolCalls,
          outcomeState: observation.outcomeState,
        },
        error: null,
        agentSessionId: null,
        agentRunIds: [],
        costUsd: Number(observation.metrics?.costUsd ?? 0),
      });
      return;
    }

    const candidate = (run.candidate ?? {}) as { agentId?: string; versionId?: string };
    const agentId = String(candidate.agentId ?? "");
    const sessionId = randomUUID();
    const agentRunIds: string[] = [];
    let error: string | null = null;
    let finalOutput = "";
    let assistantTranscript = "";
    const toolCalls: Array<{ name: string; arguments?: Record<string, unknown>; status?: string }> = [];
    let costUsd = 0;
    let totalTokens = 0;
    try {
      const transcriptStore = new PgSessionTranscriptStore(deps.db, tenantId);
      await transcriptStore.createRootSession({
        sessionId,
        deploymentId: run.sandbox_deployment_id ? String(run.sandbox_deployment_id) : null,
        activeAgentId: agentId,
        model: null,
        title: `Evaluation ${String(run.id).slice(0, 8)}:${spec.trialId}`,
        projectId: (run.project_id as string | null) ?? null,
        environmentId: (run.environment_id as string | null) ?? null,
      });
      const trialExecutor = run.mode === "mock" ? mockExecutor : executor;
      for (const turn of spec.turns.length ? spec.turns : [{ content: "" }]) {
        await checkQuota(deps.db, tenantId, "runs");
        const turnRunId = randomUUID();
        agentRunIds.push(turnRunId);
        await deps.db.tx(async (client) => {
          await client.query(
            `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input, project_id, environment_id, request_id, trace_id)
             values ($1, $2, $3, $4, $5, $6, 'accepted', $7::jsonb, $8, $9, $10, $11)`,
            [
              turnRunId,
              tenantId,
              String(run.created_by_principal_id),
              sessionId,
              agentId,
              String(candidate.versionId),
              JSON.stringify({
                prompt: turn.content,
                evaluationRunId: run.id,
                evaluationTrialId: spec.trialId,
                ...(run.mode === "sandbox" ? { evaluationIsolation: true, evaluationMode: "sandbox" } : {}),
              }),
              run.project_id ?? null,
              run.environment_id ?? null,
              typeof run.request_id === "string" ? run.request_id : null,
              typeof run.trace_id === "string" ? run.trace_id : null,
            ],
          );
          const prompt = await transcriptStore.appendUserPrompt(client, {
            sessionId,
            runId: turnRunId,
            messageId: `message:${turnRunId}:user`,
            content: turn.content,
            agentId,
          });
          await client.query(`update runs set base_sequence = $2 where id = $1`, [turnRunId, prompt.sequence]);
          await client.query(`insert into outbox_jobs(tenant_id, run_id) values ($1, $2)`, [tenantId, turnRunId]);
        });
        await trialExecutor.executeRun(turnRunId);
        const turnRow = await deps.db.one<{ status: string; output: Record<string, any> | null }>(
          `select status, output from runs where id = $1`,
          [turnRunId],
        );
        if (turnRow?.status === "failed") {
          error = `agent run failed on turn: ${JSON.stringify(turnRow.output ?? {}).slice(0, 300)}`;
          break;
        }
        const counters = (turnRow?.output?.counters ?? {}) as Record<string, unknown>;
        costUsd += Number(counters.costUsd ?? 0) || 0;
        totalTokens += Number(counters.totalTokens ?? 0) || 0;
        if (typeof turnRow?.output?.output === "string") finalOutput = turnRow.output.output;
      }
      const transcriptMessages = await deps.db.query<{ payload: Record<string, any> }>(
        `select payload from session_transcript where session_id = $1 order by sequence asc`,
        [sessionId],
      );
      const messages = transcriptMessages.length
        ? transcriptMessages
        : await deps.db.query<{ payload: Record<string, any> }>(
            `select payload from session_messages where session_id = $1 order by sequence asc`,
            [sessionId],
          );
      const assistantTexts: string[] = [];
      const toolCallsByCallId = new Map<string, (typeof toolCalls)[number]>();
      for (const message of messages) {
        const payload = message.payload ?? {};
        if (payload.role === "assistant") {
          if (typeof payload.content === "string" && payload.content) assistantTexts.push(payload.content);
          for (const call of payload.toolCalls ?? []) {
            const entry = { name: String(call.name), arguments: call.arguments ?? {}, status: "ok" };
            toolCalls.push(entry);
            if (typeof call.callId === "string" && call.callId) toolCallsByCallId.set(call.callId, entry);
          }
        }
        if (payload.role === "tool") {
          const existing =
            (typeof payload.callId === "string" ? toolCallsByCallId.get(payload.callId) : undefined) ??
            toolCalls.find((c) => c.name === (payload.toolName ?? payload.name) && c.status === "ok");
          if (existing && payload.isError) existing.status = "error";
        }
      }
      assistantTranscript = assistantTexts.join("\n");
      if (!finalOutput && assistantTexts.length) finalOutput = assistantTexts[assistantTexts.length - 1] ?? "";
    } catch (caught) {
      error =
        caught instanceof QuotaExceededError
          ? `QUOTA_EXCEEDED: ${caught.message}`
          : caught instanceof Error
            ? caught.message
            : String(caught);
    }

    const baseSummary = {
      costUsd,
      totalTokens,
      finalOutput: redactSecrets(finalOutput).slice(0, 2000),
      assistantTranscript: redactSecrets(assistantTranscript).slice(0, 8000),
      toolCalls: toolCalls.map((c) => ({ name: c.name, status: c.status ?? "ok" })),
      outcomeState: {},
    };
    if (error) {
      await finalizeEvaluationTrialWithLease(deps.db, {
        ...lease,
        status: "failed",
        score: null,
        passed: false,
        grades: [],
        executionSummary: baseSummary,
        error: redactSecrets(error).slice(0, 500),
        agentSessionId: sessionId,
        agentRunIds,
        costUsd,
      });
      return;
    }
    let graded: {
      grades: Array<Record<string, any>>;
      score: number;
      passed: boolean;
      hardGateViolations: number;
    } = gradeLocalTrial({
      graders: spec.graders,
      finalOutput,
      assistantTranscript,
      toolCalls,
      outcomeState: {},
      metrics: { costUsd, totalTokens },
    }) as never;
    const rubricGraders = spec.graders.filter((grader) => grader?.type === "llm_rubric");
    if (rubricGraders.length > 0) {
      const isolationScope = {
        tenantId,
        projectId: (run.project_id as string | null) ?? null,
        environmentId: (run.environment_id as string | null) ?? null,
        legacyDefault: false,
      };
      let judgeOutcome: Record<string, unknown>;
      const grader = rubricGraders[0]!;
      try {
        const rubricValue = grader.rubric ?? grader.value ?? grader.criteria ?? "";
        const rubricDigest =
          typeof grader.rubricDigest === "string" && grader.rubricDigest
            ? grader.rubricDigest
            : evaluationPayloadDigest(rubricValue);
        const promptDigest =
          typeof grader.promptDigest === "string" && grader.promptDigest
            ? grader.promptDigest
            : evaluationPayloadDigest(grader.prompt ?? grader.instructions ?? "");
        const allowedFields = Array.isArray(grader.fields)
          ? grader.fields.filter((f: unknown): f is string => typeof f === "string")
          : ["finalOutput", "assistantTranscript"];
        const judge = await resolveQualifiedJudge(deps.db, isolationScope, {
          ...(typeof grader.graderRef === "string"
            ? { graderRef: grader.graderRef }
            : typeof grader.ref === "string"
              ? { graderRef: grader.ref }
              : {}),
          rubricDigest,
          promptDigest,
          allowedFields,
        });
        const result = await invokeJudgeRubric(deps.db, {
          scope: isolationScope,
          judge,
          fields: {
            finalOutput,
            assistantTranscript,
            toolCalls,
            outcomeState: {},
            taskInput: spec.turns,
          },
          ...(typeof grader.timeoutMs === "number" ? { timeoutMs: grader.timeoutMs } : {}),
          secretsKey: secretsKeyFor(deps.config),
          evaluationRunId: runId,
          evaluationTrialId: String(trialRow.id),
        });
        judgeOutcome = { qualified: true, status: "qualified", passed: result.passed, rationale: result.rationale };
      } catch (judgeCaught) {
        if (judgeCaught instanceof JudgeError) {
          judgeOutcome = {
            qualified: false,
            status: judgeCaught.code === "JUDGE_UNQUALIFIED" ? "unqualified" : "unavailable",
            passed: false,
            error: judgeCaught.message,
          };
        } else {
          judgeOutcome = { qualified: false, status: "unavailable", passed: false, error: "judge unavailable" };
        }
      }
      const judged = applyJudgeGrade(graded.grades, judgeOutcome as never, {
        hardGateViolations: graded.hardGateViolations,
      });
      graded = { ...graded, ...judged };
    }
    await finalizeEvaluationTrialWithLease(deps.db, {
      ...lease,
      status: "completed",
      score: graded.score,
      passed: graded.passed,
      grades: graded.grades,
      executionSummary: baseSummary,
      error: null,
      agentSessionId: sessionId,
      agentRunIds,
      costUsd,
    });
  }

  async function finalizePlan6Evidence(runId: string): Promise<void> {
    try {
      await buildEvaluationEvidence(deps.db, runId);
    } catch (error) {
      app.log.error({ error: redactSecrets(error instanceof Error ? error.message : String(error)), runId }, "evaluation evidence projection failed");
    }
  }

  async function runEvaluationWorker(runId: string): Promise<void> {
    if (evaluationWorkersRunning.has(runId)) return;
    evaluationWorkersRunning.add(runId);
    const owner = `${deps.config.workerId}:${randomUUID()}`;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      const claimedRun = await claimEvaluationRunLease(deps.db, { runId, owner });
      if (!claimedRun) return;
      const leaseEpoch = Number(claimedRun.lease_epoch);
      heartbeat = setInterval(() => {
        void renewEvaluationRunLease(deps.db, { runId, owner }).catch(() => false);
      }, 10_000);
      (heartbeat as unknown as { unref?: () => void }).unref?.();
      const run = await deps.db.one<Record<string, unknown>>(
        `select * from evaluation_runs where id = $1`,
        [runId],
      );
      if (!run) return;
      const specs = await loadTrialSpecs(run);
      const limits = await getEvaluationQueueLimits(deps.db, String(run.tenant_id));
      const slots = Math.max(1, Math.min(Number(run.max_concurrent ?? 1), limits.maxConcurrentTrials));
      const slot = async () => {
        for (;;) {
          if (!(await evaluationLeaseIsCurrent(deps.db, { runId, owner, epoch: leaseEpoch }))) return;
          const claimed = await claimNextEvaluationTrial(deps.db, runId);
          if (!claimed) return;
          await emitEvaluationRunEvent(deps.db, {
            tenantId: String(run.tenant_id),
            runId,
            type: "trial.started",
            data: { trialId: String(claimed.trial_id), trialRowId: String(claimed.id), leaseEpoch },
          }).catch(() => undefined);
          const spec = specs.get(String(claimed.trial_id));
          if (!spec) {
            await finalizeEvaluationTrialWithLease(deps.db, {
              tenantId: String(run.tenant_id),
              runId,
              leaseOwner: owner,
              leaseEpoch,
              trialRowId: String(claimed.id),
              status: "failed",
              score: null,
              passed: false,
              grades: [],
              executionSummary: {},
              error: "trial spec not found in frozen expansion",
              agentSessionId: null,
              agentRunIds: [],
              costUsd: 0,
            });
            continue;
          }
          await executeEvaluationTrial(run, claimed, spec, owner, leaseEpoch);
        }
      };
      await Promise.all(Array.from({ length: slots }, () => slot()));
    } catch (error) {
      app.log.error({ error: redactSecrets(error instanceof Error ? error.message : String(error)), runId }, "evaluation worker failed");
    } finally {
      evaluationWorkersRunning.delete(runId);
      if (heartbeat) clearInterval(heartbeat);
      const finalized = await finalizeEvaluationRunIfDone(deps.db, runId).catch(() => undefined);
      const current =
        finalized ??
        (await deps.db
          .one<Record<string, unknown>>(`select * from evaluation_runs where id = $1`, [runId])
          .catch(() => undefined));
      if (current && ["completed", "failed", "cancelled"].includes(String(current.status))) {
        await cleanupEvaluationRunResources(deps.db, { runId }).catch(() => undefined);
        await finalizePlan6Evidence(runId).catch(() => undefined);
      }
      await releaseEvaluationRunLease(deps.db, { runId, owner }).catch(() => undefined);
    }
  }

  app.post("/v1/evaluations/runs", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    try {
      await checkQuota(deps.db, scope.tenantId, "runs");
    } catch (error) {
      if (error instanceof QuotaExceededError) return quotaRejected(reply, error);
      throw error;
    }
    const body = (request.body ?? {}) as Record<string, any>;
    const mode =
      body.mode === "sandbox" ? "sandbox" : body.mode === "mock" ? "mock" : body.mode === "replay" ? "replay" : null;
    if (!mode) {
      throw new ApiHttpError(400, "INVALID_EVALUATION_RUN", 'mode must be "mock", "sandbox" or "replay"', { fieldPath: "mode", retryable: false });
    }
    if (typeof body.suiteId !== "string" || !body.suiteId) {
      throw new ApiHttpError(400, "INVALID_EVALUATION_RUN", "suiteId is required", { fieldPath: "suiteId", retryable: false });
    }
    let preview = await previewEvaluation(deps.db, {
      scope: catalogScopeOf(scope),
      principalId: auth.principalId,
      suiteId: body.suiteId,
      revision: typeof body.revision === "number" ? body.revision : undefined,
      mode,
      target: {
        agentId: typeof body.target?.agentId === "string" ? body.target.agentId : undefined,
        deploymentId: typeof body.target?.deploymentId === "string" ? body.target.deploymentId : undefined,
        versionId: typeof body.target?.versionId === "string" ? body.target.versionId : undefined,
      },
      repeat: typeof body.repeat === "number" ? body.repeat : undefined,
      maxConcurrent: typeof body.maxConcurrent === "number" ? body.maxConcurrent : undefined,
      replayOfRunId: typeof body.replayOfRunId === "string" ? body.replayOfRunId : undefined,
      budget: {
        currency: typeof body.budget?.currency === "string" ? body.budget.currency : undefined,
        limitMinor: typeof body.budget?.limitMinor === "number" ? body.budget.limitMinor : undefined,
        limitUsd: typeof body.budget?.limitUsd === "number" ? body.budget.limitUsd : undefined,
        hardLimit: body.budget?.hardLimit === true,
      },
    }).catch((error) => catalogError(error));
    if (preview && mode !== "replay") {
      const suiteRevision = await getCatalogRevision(deps.db, "suite", catalogScopeOf(scope), body.suiteId, preview.suite.revision);
      const captureBlockers = await validateSuiteCaptureRefs(deps.db, catalogScopeOf(scope), suiteRevision.revision.payload);
      if (captureBlockers.length > 0) {
        preview = { ...preview, blockers: [...preview.blockers, ...captureBlockers] };
      }
    }
    if (preview!.blockers.length > 0) {
      throw new ApiHttpError(409, "EVALUATION_BLOCKED", "evaluation preview has blockers; admission refused", {
        retryable: false,
        details: { blockers: preview!.blockers },
      });
    }
    if (!preview!.candidate) {
      throw new ApiHttpError(409, "EVALUATION_BLOCKED", "execution requires a bound candidate version", {
        retryable: false,
        details: { blockers: [{ path: "/target", code: "TARGET_REQUIRED", message: "execution requires target agent/version" }] },
      });
    }
    if (typeof body.previewExpiresAt === "string") {
      const expiresMs = Date.parse(body.previewExpiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
        throw new ApiHttpError(409, "PREVIEW_EXPIRED", "the preview has expired; review the plan again before starting a run", {
          retryable: true,
          details: { previewExpiresAt: body.previewExpiresAt },
        });
      }
    }
    if (typeof body.previewDigest === "string" && body.previewDigest !== preview!.previewDigest) {
      throw new ApiHttpError(409, "STALE_PREVIEW", "preview digest no longer matches current bindings; re-preview before admission", {
        retryable: true,
        details: { expectedPreviewDigest: body.previewDigest, actualPreviewDigest: preview!.previewDigest },
      });
    }
    const admissionPayload = {
      suiteId: body.suiteId,
      revision: preview!.suite.revision,
      mode,
      target: body.target ?? null,
      replayOfRunId: typeof body.replayOfRunId === "string" ? body.replayOfRunId : null,
      repeat: preview!.repeat,
      maxConcurrent: preview!.maxConcurrent,
      budget: body.budget ?? null,
    };
    const payloadHash = evaluationRunPayloadHash(admissionPayload);
    const idempotencyKey =
      typeof body.idempotencyKey === "string" && body.idempotencyKey
        ? body.idempotencyKey
        : typeof request.headers["idempotency-key"] === "string"
          ? request.headers["idempotency-key"]
          : null;
    const scopeForRun = catalogScopeOf(scope);
    // Expand trials from the frozen revision + catalog datasets.
    const { revision } = await getCatalogRevision(deps.db, "suite", scopeForRun, body.suiteId, preview!.suite.revision);
    const depsMap = suiteDependencies(revision.payload);
    const datasetsByName = new Map<string, { rows: Array<Record<string, any>> }>();
    for (const dep of depsMap.datasets) {
      const found = await deps.db.one<{ payload: { rows?: Array<Record<string, any>> } }>(
        `select r.payload from evaluation_datasets d
         join evaluation_dataset_revisions r on r.dataset_id = d.id
         where d.tenant_id = $1 and coalesce(d.project_id, '') = $2 and coalesce(d.environment_id, '') = $3
           and d.name = $4 and d.archived_at is null
         order by (r.status = 'published') desc, r.revision desc limit 1`,
        [scope.tenantId, scope.projectId ?? "", scope.environmentId ?? "", dep.name],
      );
      if (found) datasetsByName.set(dep.name, { rows: found.payload?.rows ?? [] });
    }
    const trials = expandEvaluationTrials({
      suitePayload: revision.payload,
      datasetsByName,
      repeat: preview!.repeat,
    });
    const candidate = preview!.candidate!;
    await assertBudgetAvailable(scope, preview!.budget.limitUsd ?? 0);
    try {
      await checkEvaluationAdmission(deps.db, {
        scope: scopeForRun,
        trials: trials.length,
        reservedUsd: preview!.budget.limitUsd ?? 0,
      });
    } catch (error) {
      return queueError(error);
    }
    // Mock runs execute the deterministic adapter without touching deployment
    // state; only sandbox runs create an isolated, unactivated test deployment.
    const sandboxDeploymentId = mode === "sandbox" ? randomUUID() : null;
    if (sandboxDeploymentId) {
      await deps.db.tx(async (client) => {
        await client.query(
          `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [
            sandboxDeploymentId,
            scope.tenantId,
            candidate.agentId,
            candidate.versionId,
            `eval-${sandboxDeploymentId.slice(0, 8)}`,
            scope.projectId,
            scope.environmentId,
          ],
        );
        await client.query(
          `insert into ownership_links(resource_type, resource_id, owning_tenant_id, project_id, environment_id, created_by_tenant_id, created_by_principal_id)
           values ('deployment', $1, $2, $3, $4, $5, $6)
           on conflict (resource_type, resource_id) do nothing`,
          [sandboxDeploymentId, scope.tenantId, scope.projectId, scope.environmentId, auth.tenantId, auth.principalId],
        );
      });
    }
    let createdRun: Record<string, unknown>;
    let deduplicated: boolean;
    try {
      const created = await createEvaluationRun(deps.db, {
        scope: scopeForRun,
        suiteId: body.suiteId,
        suiteRevision: preview!.suite.revision,
        suiteDigest: preview!.suite.digest,
        candidate: {
          agentId: candidate.agentId,
          agentName: candidate.agentName,
          versionId: candidate.versionId,
          version: candidate.version,
        },
        mode,
        previewDigest: preview!.previewDigest,
        payloadHash,
        idempotencyKey,
        repeatOfRunId: null,
        replayOfRunId: mode === "replay" ? (preview!.replayOfRunId ?? (typeof body.replayOfRunId === "string" ? body.replayOfRunId : null)) : null,
        evaluationIsolation: mode === "sandbox",
        sandboxDeploymentId,
        repeatCount: preview!.repeat,
        maxConcurrent: preview!.maxConcurrent,
        budget: {
          currency: preview!.budget.currency,
          limitMinor: preview!.budget.limitMinor,
          limitUsd: preview!.budget.limitUsd,
          hardLimit: preview!.budget.hardLimit,
        },
        principalId: auth.principalId,
        requestId: request.id,
        traceId: requestTraceId(request),
        trials,
      });
      createdRun = created.run;
      deduplicated = created.deduplicated;
    } catch (error) {
      if (sandboxDeploymentId) {
        await deps.db.query(`delete from deployments where id = $1`, [sandboxDeploymentId]).catch(() => undefined);
      }
      return catalogError(error);
    }
    if (deduplicated) {
      if (sandboxDeploymentId) {
        await deps.db.query(`delete from deployments where id = $1`, [sandboxDeploymentId]).catch(() => undefined);
      }
      reply.code(200);
      return { run: serializeEvaluationRun(createdRun), deduplicated: true };
    }
    try {
      await reserveEvaluationAdmission(deps.db, {
        scope: scopeForRun,
        runId: String(createdRun.id),
        reservedUsd: preview!.budget.limitUsd ?? null,
        principalId: auth.principalId,
      });
    } catch (error) {
      if (sandboxDeploymentId) {
        await deps.db.query(`delete from deployments where id = $1`, [sandboxDeploymentId]).catch(() => undefined);
      }
      await deps.db
        .query(`update evaluation_runs set status = 'failed', cleanup_status = 'not_required', updated_at = now() where id = $1`, [createdRun.id])
        .catch(() => undefined);
      return queueError(error);
    }
    const candidateVersionRow = await deps.db.one<{ config: AgentVersionConfig }>(
      `select config from agent_versions where id = $1`,
      [candidate.versionId],
    );
    const candidateAgentRow = await deps.db.one<{ id: string; name: string }>(
      `select id, name from agents where id = $1 and tenant_id = $2`,
      [candidate.agentId, scope.tenantId],
    );
    let definitionDigest: string | null = null;
    if (candidateVersionRow && candidateAgentRow) {
      try {
        const preflight = await activationPreflight(scope, auth, candidateAgentRow, candidate.versionId, candidateVersionRow.config);
        definitionDigest = preflight.definitionDigest;
      } catch {
        definitionDigest = null;
      }
    }
    const bindingSnapshot = evaluationRunBindingSnapshot(scope, mode, candidate, definitionDigest);
    const policyContext = await getEffectiveGatePolicy(deps.db, scopeForRun, candidate.agentId).catch(() => null);
    await deps.db.query(
      `update evaluation_runs
       set definition_digest = $2, binding_snapshot = $3::jsonb, gate_policy_id = $4,
           gate_policy_revision_id = $5, gate_policy_digest = $6, updated_at = now()
       where id = $1`,
      [
        createdRun.id,
        definitionDigest,
        JSON.stringify(bindingSnapshot),
        policyContext?.policy?.id ?? null,
        policyContext?.revision?.id ?? null,
        policyContext?.revision?.digest ?? null,
      ],
    );
    createdRun = {
      ...createdRun,
      definition_digest: definitionDigest,
      binding_snapshot: bindingSnapshot,
      gate_policy_id: policyContext?.policy?.id ?? null,
      gate_policy_revision_id: policyContext?.revision?.id ?? null,
      gate_policy_digest: policyContext?.revision?.digest ?? null,
    };
    await audit(deps.db, auth, "evaluation_run.create", "evaluation_run", String(createdRun.id), {
      suiteId: body.suiteId,
      mode,
      previewDigest: preview!.previewDigest,
    });
    if (deps.config.evaluationWorkerInline !== false && !outboundEffectsDisabled(deps.config)) void runEvaluationWorker(String(createdRun.id));
    reply.code(202);
    return { run: serializeEvaluationRun(createdRun), deduplicated: false };
  });

  app.get("/v1/evaluations/runs", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const rows = await listEvaluationRuns(deps.db, catalogScopeOf(scope), {
      suiteId: typeof query.suiteId === "string" ? query.suiteId : undefined,
      status: typeof query.status === "string" ? query.status : undefined,
      limit: typeof query.limit === "string" ? Number(query.limit) : undefined,
    });
    return { runs: rows.map(serializeEvaluationRun) };
  });

  app.get("/v1/evaluations/runs/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const run = await loadEvaluationRun(deps.db, catalogScopeOf(scope), id);
    if (!run) {
      throw new ApiHttpError(404, "NOT_FOUND", "evaluation run not found", { retryable: false });
    }
    return { run: serializeEvaluationRun(run) };
  });

  const canViewEvaluationTrace = (auth: AuthContext): boolean =>
    auth.role === "admin" || grantsSatisfy(auth.grants, ["evaluations:trace"]);

  const serializeSafeEvaluationTrial = (row: Record<string, unknown>) => {
    const full = serializeEvaluationTrial(row);
    const summary = (full.executionSummary ?? {}) as Record<string, any>;
    return {
      ...full,
      grades: ((full.grades ?? []) as Array<Record<string, unknown>>).map((g) => ({
        type: g.type,
        status: g.status,
        passed: g.passed,
      })),
      executionSummary: {
        costUsd: summary.costUsd ?? 0,
        totalTokens: summary.totalTokens ?? 0,
        toolCalls: Array.isArray(summary.toolCalls)
          ? summary.toolCalls.map((c: any) => ({ name: c?.name, status: c?.status }))
          : [],
      },
    };
  };

  app.get("/v1/evaluations/runs/:id/trials", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    try {
      let trials = await listEvaluationTrials(deps.db, catalogScopeOf(scope), id);
      if (typeof query.status === "string" && query.status) {
        trials = trials.filter((t) => t.status === query.status);
      }
      if (query.passed === "true" || query.passed === "false") {
        const wanted = query.passed === "true";
        trials = trials.filter((t) => t.passed === wanted);
      }
      if (typeof query.taskId === "string" && query.taskId) {
        trials = trials.filter((t) => t.task_id === query.taskId);
      }
      const trace = canViewEvaluationTrace(auth);
      return {
        trials: trials.map((row) =>
          trace ? serializeEvaluationTrial(row) : serializeSafeEvaluationTrial(row),
        ),
        traceVisible: trace,
      };
    } catch (error) {
      return catalogError(error);
    }
  });

  app.get("/v1/evaluations/runs/:id/trials/:trialId", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id, trialId } = request.params as { id: string; trialId: string };
    try {
      const trials = await listEvaluationTrials(deps.db, catalogScopeOf(scope), id);
      const row = trials.find((t) => t.trial_id === trialId);
      if (!row) {
        throw new ApiHttpError(404, "NOT_FOUND", "evaluation trial not found", { retryable: false });
      }
      const trace = canViewEvaluationTrace(auth);
      return {
        trial: trace ? serializeEvaluationTrial(row) : serializeSafeEvaluationTrial(row),
        traceVisible: trace,
      };
    } catch (error) {
      return catalogError(error);
    }
  });

  app.get("/v1/evaluations/runs/:id/events/stream", async (request: FastifyRequest, reply: FastifyReply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const run = await loadEvaluationRun(deps.db, catalogScopeOf(scope), id);
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "evaluation run not found" } };
    }
    const query = request.query as { cursor?: string; after?: string };
    let lastId = Number(request.headers["last-event-id"] ?? query.cursor ?? query.after ?? 0);
    if (!Number.isFinite(lastId) || lastId < 0) lastId = 0;
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...sseCorsHeaders(request),
    });
    reply.raw.write(`retry: 1000\n\n`);
    metrics.sseConnections += 1;
    let closed = false;
    const close = (notify = false) => {
      if (closed) return;
      closed = true;
      metrics.sseConnections = Math.max(0, metrics.sseConnections - 1);
      clearInterval(timer);
      clearInterval(heartbeat);
      if (notify) {
        reply.raw.write(`event: closed\ndata: ${JSON.stringify({ reason: "authorization_lost" })}\n\n`);
      }
      reply.raw.end();
    };
    const reauthorize = async (): Promise<boolean> => {
      if (auth.embedded) {
        const row = await deps.db.one<{ ok: boolean }>(
          `select (revoked_at is null and expires_at > now()) as ok from browser_sessions where id = $1`,
          [auth.embedded.sessionId],
        );
        if (!row?.ok) return false;
      }
      const principal = await deps.db.one<{ id: string }>(
        `select id from principals where id = $1 and tenant_id = $2`,
        [auth.principalId, auth.tenantId],
      );
      return Boolean(principal);
    };
    const send = async () => {
      if (closed) return;
      if (!(await reauthorize())) {
        close(true);
        return;
      }
      const events = await deps.db.query<{ id: string; type: string; data: unknown; created_at: Date }>(
        `select id, type, data, created_at from evaluation_run_events
         where tenant_id = $1 and run_id = $2 and id > $3 order by id asc limit 100`,
        [scope.tenantId, id, lastId],
      );
      for (const event of events) {
        lastId = Number(event.id);
        reply.raw.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
    };
    const connect = async () => {
      if (lastId > 0) {
        const bounds = await deps.db.one<{ min_id: string | null; max_id: string | null }>(
          `select min(id)::text as min_id, max(id)::text as max_id from evaluation_run_events
           where tenant_id = $1 and run_id = $2`,
          [scope.tenantId, id],
        );
        const head = bounds?.max_id ? Number(bounds.max_id) : 0;
        const oldest = bounds?.min_id ? Number(bounds.min_id) : null;
        if (lastId > head || (oldest !== null && lastId < oldest - 1)) {
          const fresh = await loadEvaluationRun(deps.db, catalogScopeOf(scope), id);
          const trials = await listEvaluationTrials(deps.db, catalogScopeOf(scope), id).catch(() => []);
          reply.raw.write(
            `id: ${head}\nevent: snapshot\ndata: ${JSON.stringify({
              headCursor: head,
              run: fresh ? serializeEvaluationRun(fresh) : null,
              trials: trials.map((t) => ({ trialId: t.trial_id, status: t.status, passed: t.passed ?? null, score: t.score !== null && t.score !== undefined ? Number(t.score) : null })),
            })}\n\n`,
          );
          lastId = head;
        }
      }
      await send();
    };
    void connect().catch(() => close(false));
    const timer = setInterval(() => { void send().catch(() => close(false)); }, 250);
    const heartbeat = setInterval(() => { if (!closed) reply.raw.write(": ping\n\n"); }, 15000);
    request.raw.on("close", () => close(false));
  });

  app.get("/v1/evaluations/runs/:id/evidence", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const run = await loadEvaluationRun(deps.db, catalogScopeOf(scope), id);
    if (!run) {
      throw new ApiHttpError(404, "NOT_FOUND", "evaluation run not found", { retryable: false });
    }
    const trials = await listEvaluationTrials(deps.db, catalogScopeOf(scope), id);
    const passedTrials = trials.filter((t) => t.passed === true).length;
    const scored = trials.filter((t) => t.score !== null && t.score !== undefined);
    return {
      evidence: {
        runId: run.id,
        status: run.status,
        mode: run.mode,
        suiteId: run.suite_id,
        suiteRevision: Number(run.suite_revision),
        suiteDigest: run.suite_digest,
        previewDigest: run.preview_digest ?? null,
        candidate: run.candidate ?? {},
        totalTrials: Number(run.total_trials),
        completedTrials: Number(run.completed_trials),
        failedTrials: Number(run.failed_trials),
        cancelledTrials: Number(run.cancelled_trials),
        passedTrials,
        passAt1: trials.length ? passedTrials / trials.length : 0,
        meanScore: scored.length ? Number((scored.reduce((sum, t) => sum + Number(t.score), 0) / scored.length).toFixed(6)) : 0,
        costUsd: Number(run.cost_usd ?? 0),
        createdAt: isoOrNull(run.created_at),
        completedAt: isoOrNull(run.completed_at),
        links: {
          trials: `/v1/evaluations/runs/${run.id}/trials`,
          stream: `/v1/evaluations/runs/${run.id}/events/stream`,
        },
        trials: trials.map((t) => ({
          trialId: t.trial_id,
          taskId: t.task_id,
          status: t.status,
          passed: t.passed ?? null,
          score: t.score !== null && t.score !== undefined ? Number(t.score) : null,
          grades: t.grades ?? [],
        })),
      },
    };
  });

  app.post("/v1/evaluations/runs/:id/cancel", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      const run = await cancelEvaluationRun(deps.db, catalogScopeOf(scope), id);
      await audit(deps.db, auth, "evaluation_run.cancel", "evaluation_run", id, {});
      if (deps.config.evaluationWorkerInline !== false && !outboundEffectsDisabled(deps.config)) void runEvaluationWorker(id);
      return { run: serializeEvaluationRun(run) };
    } catch (error) {
      return catalogError(error);
    }
  });

  app.post("/v1/evaluations/runs/:id/repeat", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    try {
      await checkQuota(deps.db, scope.tenantId, "runs");
    } catch (error) {
      if (error instanceof QuotaExceededError) return quotaRejected(reply, error);
      throw error;
    }
    const { id } = request.params as { id: string };
    const original = await loadEvaluationRun(deps.db, catalogScopeOf(scope), id);
    if (!original) {
      throw new ApiHttpError(404, "NOT_FOUND", "evaluation run not found", { retryable: false });
    }
    const candidate = (original.candidate ?? {}) as { agentId?: string; versionId?: string };
    const body = (request.body ?? {}) as Record<string, any>;
    const preview = await previewEvaluation(deps.db, {
      scope: catalogScopeOf(scope),
      principalId: auth.principalId,
      suiteId: String(original.suite_id),
      revision: Number(original.suite_revision),
      mode: original.mode as "mock" | "sandbox" | "replay",
      target: { versionId: candidate.versionId, agentId: candidate.agentId },
      repeat: Number(original.repeat_count),
      maxConcurrent: Number(original.max_concurrent),
      replayOfRunId: typeof original.replay_of_run_id === "string" ? original.replay_of_run_id : undefined,
      budget: {
        currency: typeof (original.budget as any)?.currency === "string" ? (original.budget as any).currency : undefined,
        limitMinor: typeof (original.budget as any)?.limitMinor === "number" ? (original.budget as any).limitMinor : undefined,
        limitUsd: typeof (original.budget as any)?.limitUsd === "number" ? (original.budget as any).limitUsd : undefined,
        hardLimit: (original.budget as any)?.hardLimit === true,
      },
    }).catch((error) => catalogError(error));
    if (preview!.blockers.length > 0 || !preview!.candidate) {
      throw new ApiHttpError(409, "EVALUATION_BLOCKED", "repeat preview has blockers; admission refused", {
        retryable: false,
        details: { blockers: preview!.blockers },
      });
    }
    const { revision } = await getCatalogRevision(deps.db, "suite", catalogScopeOf(scope), String(original.suite_id), preview!.suite.revision);
    const depsMap = suiteDependencies(revision.payload);
    const datasetsByName = new Map<string, { rows: Array<Record<string, any>> }>();
    for (const dep of depsMap.datasets) {
      const found = await deps.db.one<{ payload: { rows?: Array<Record<string, any>> } }>(
        `select r.payload from evaluation_datasets d
         join evaluation_dataset_revisions r on r.dataset_id = d.id
         where d.tenant_id = $1 and coalesce(d.project_id, '') = $2 and coalesce(d.environment_id, '') = $3
           and d.name = $4 and d.archived_at is null
         order by (r.status = 'published') desc, r.revision desc limit 1`,
        [scope.tenantId, scope.projectId ?? "", scope.environmentId ?? "", dep.name],
      );
      if (found) datasetsByName.set(dep.name, { rows: found.payload?.rows ?? [] });
    }
    const trials = expandEvaluationTrials({
      suitePayload: revision.payload,
      datasetsByName,
      repeat: preview!.repeat,
    });
    await assertBudgetAvailable(scope, preview!.budget.limitUsd ?? 0);
    try {
      await checkEvaluationAdmission(deps.db, {
        scope: catalogScopeOf(scope),
        trials: trials.length,
        reservedUsd: preview!.budget.limitUsd ?? 0,
      });
    } catch (error) {
      return queueError(error);
    }
    const sandboxDeploymentId = original.mode === "sandbox" ? randomUUID() : null;
    if (sandboxDeploymentId) {
      await deps.db.tx(async (client) => {
        await client.query(
          `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [
            sandboxDeploymentId,
            scope.tenantId,
            preview!.candidate!.agentId,
            preview!.candidate!.versionId,
            `eval-${sandboxDeploymentId.slice(0, 8)}`,
            scope.projectId,
            scope.environmentId,
          ],
        );
        await client.query(
          `insert into ownership_links(resource_type, resource_id, owning_tenant_id, project_id, environment_id, created_by_tenant_id, created_by_principal_id)
           values ('deployment', $1, $2, $3, $4, $5, $6)
           on conflict (resource_type, resource_id) do nothing`,
          [sandboxDeploymentId, scope.tenantId, scope.projectId, scope.environmentId, auth.tenantId, auth.principalId],
        );
      });
    }
    const created = await createEvaluationRun(deps.db, {
      scope: catalogScopeOf(scope),
      suiteId: String(original.suite_id),
      suiteRevision: preview!.suite.revision,
      suiteDigest: preview!.suite.digest,
      candidate: {
        agentId: preview!.candidate!.agentId,
        agentName: preview!.candidate!.agentName,
        versionId: preview!.candidate!.versionId,
        version: preview!.candidate!.version,
      },
      mode: original.mode as "mock" | "sandbox" | "replay",
      previewDigest: preview!.previewDigest,
      payloadHash: evaluationRunPayloadHash({ repeatOf: id, previewDigest: preview!.previewDigest }),
      idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : null,
      repeatOfRunId: id,
      replayOfRunId: original.mode === "replay" && typeof original.replay_of_run_id === "string" ? original.replay_of_run_id : null,
      evaluationIsolation: original.mode === "sandbox",
      sandboxDeploymentId,
      repeatCount: preview!.repeat,
      maxConcurrent: preview!.maxConcurrent,
      budget: {
        currency: preview!.budget.currency,
        limitMinor: preview!.budget.limitMinor,
        limitUsd: preview!.budget.limitUsd,
        hardLimit: preview!.budget.hardLimit,
      },
      principalId: auth.principalId,
      requestId: request.id,
      traceId: requestTraceId(request),
      trials,
    });
    if (created.deduplicated) {
      if (sandboxDeploymentId) {
        await deps.db.query(`delete from deployments where id = $1`, [sandboxDeploymentId]).catch(() => undefined);
      }
      reply.code(200);
      return { run: serializeEvaluationRun(created.run), deduplicated: true };
    }
    try {
      await reserveEvaluationAdmission(deps.db, {
        scope: catalogScopeOf(scope),
        runId: String(created.run.id),
        reservedUsd: preview!.budget.limitUsd ?? null,
        principalId: auth.principalId,
      });
    } catch (error) {
      if (sandboxDeploymentId) {
        await deps.db.query(`delete from deployments where id = $1`, [sandboxDeploymentId]).catch(() => undefined);
      }
      await deps.db
        .query(`update evaluation_runs set status = 'failed', cleanup_status = 'not_required', updated_at = now() where id = $1`, [created.run.id])
        .catch(() => undefined);
      return queueError(error);
    }
    const repeatCandidate = preview!.candidate!;
    const repeatVersionRow = await deps.db.one<{ config: AgentVersionConfig }>(
      `select config from agent_versions where id = $1`,
      [repeatCandidate.versionId],
    );
    const repeatAgentRow = await deps.db.one<{ id: string; name: string }>(
      `select id, name from agents where id = $1 and tenant_id = $2`,
      [repeatCandidate.agentId, scope.tenantId],
    );
    let repeatDefinitionDigest: string | null = null;
    if (repeatVersionRow && repeatAgentRow) {
      try {
        const preflight = await activationPreflight(scope, auth, repeatAgentRow, repeatCandidate.versionId, repeatVersionRow.config);
        repeatDefinitionDigest = preflight.definitionDigest;
      } catch {
        repeatDefinitionDigest = null;
      }
    }
    const repeatBindingSnapshot = evaluationRunBindingSnapshot(scope, String(original.mode), repeatCandidate, repeatDefinitionDigest);
    const repeatPolicyContext = await getEffectiveGatePolicy(deps.db, catalogScopeOf(scope), repeatCandidate.agentId).catch(() => null);
    await deps.db.query(
      `update evaluation_runs
       set definition_digest = $2, binding_snapshot = $3::jsonb, gate_policy_id = $4,
           gate_policy_revision_id = $5, gate_policy_digest = $6, updated_at = now()
       where id = $1`,
      [
        created.run.id,
        repeatDefinitionDigest,
        JSON.stringify(repeatBindingSnapshot),
        repeatPolicyContext?.policy?.id ?? null,
        repeatPolicyContext?.revision?.id ?? null,
        repeatPolicyContext?.revision?.digest ?? null,
      ],
    );
    const repeatCreated = {
      ...created.run,
      definition_digest: repeatDefinitionDigest,
      binding_snapshot: repeatBindingSnapshot,
      gate_policy_id: repeatPolicyContext?.policy?.id ?? null,
      gate_policy_revision_id: repeatPolicyContext?.revision?.id ?? null,
      gate_policy_digest: repeatPolicyContext?.revision?.digest ?? null,
    };
    await audit(deps.db, auth, "evaluation_run.repeat", "evaluation_run", String(created.run.id), { repeatOfRunId: id });
    if (deps.config.evaluationWorkerInline !== false && !outboundEffectsDisabled(deps.config)) void runEvaluationWorker(String(created.run.id));
    reply.code(201);
    return { run: serializeEvaluationRun(repeatCreated), deduplicated: false };
  });

  // ---------------------------------------------------------------------------
  // Permissioned production capture and inspector failure -> regression (AGT-71/72)
  // ---------------------------------------------------------------------------

  const canCaptureEvaluation = (auth: AuthContext): boolean =>
    auth.role === "admin" || grantsSatisfy(auth.grants, ["evaluations:capture"]);
  const canReviewEvaluationCapture = (auth: AuthContext): boolean =>
    auth.role === "admin" || grantsSatisfy(auth.grants, ["evaluations:review"]);

  app.post("/v1/evaluations/captures", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    if (!canCaptureEvaluation(auth)) {
      throw new ApiHttpError(403, "FORBIDDEN", "evaluations:capture grant is required to capture evaluation sources", { retryable: false });
    }
    const body = (request.body ?? {}) as Record<string, any>;
    const source = (body.source ?? {}) as Record<string, any>;
    try {
      const result = await proposeEvaluationCapture(deps.db, {
        scope: catalogScopeOf(scope),
        principalId: auth.principalId,
        source: {
          kind: source.kind,
          id: typeof source.id === "string" ? source.id : "",
          ...(typeof source.sessionId === "string" ? { sessionId: source.sessionId } : {}),
          ...(typeof source.trialId === "string" ? { trialId: source.trialId } : {}),
        },
        selection: body.selection,
      });
      await audit(deps.db, auth, "evaluation_capture.propose", "evaluation_capture_proposal", String(result.capture.id), {
        provenanceRef: result.capture.provenanceRef,
        sourceKind: result.capture.sourceKind,
        payloadDigest: result.capture.payloadDigest,
      });
      reply.code(201);
      return result;
    } catch (error) {
      return captureError(error);
    }
  });

  app.get("/v1/evaluations/captures", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    if (!canCaptureEvaluation(auth) && !canReviewEvaluationCapture(auth)) {
      throw new ApiHttpError(403, "FORBIDDEN", "evaluations:capture or evaluations:review grant is required", { retryable: false });
    }
    const query = request.query as Record<string, unknown>;
    const captures = await listEvaluationCaptures(deps.db, catalogScopeOf(scope), {
      ...(typeof query.status === "string" ? { status: query.status as never } : {}),
      ...(typeof query.sourceKind === "string" ? { sourceKind: query.sourceKind as never } : {}),
      ...(typeof query.limit === "string" ? { limit: Number(query.limit) } : {}),
    });
    return { captures };
  });

  app.get("/v1/evaluations/captures/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    if (!canCaptureEvaluation(auth) && !canReviewEvaluationCapture(auth)) {
      throw new ApiHttpError(403, "FORBIDDEN", "evaluations:capture or evaluations:review grant is required", { retryable: false });
    }
    const { id } = request.params as { id: string };
    try {
      const capture = await inspectEvaluationCapture(deps.db, catalogScopeOf(scope), id);
      return { capture };
    } catch (error) {
      return captureError(error);
    }
  });

  app.post("/v1/evaluations/captures/:id/review", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    if (!canReviewEvaluationCapture(auth)) {
      throw new ApiHttpError(403, "FORBIDDEN", "evaluations:review grant is required to review captures", { retryable: false });
    }
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, any>;
    if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "expectedRevision is required", { fieldPath: "expectedRevision", retryable: false });
    }
    if (body.destination && !(auth.role === "admin" || grantsSatisfy(auth.grants, ["agents:write"]))) {
      throw new ApiHttpError(403, "FORBIDDEN", "agents:write grant is required to write the destination suite", { retryable: false });
    }
    try {
      const result = await reviewEvaluationCapture(deps.db, {
        scope: catalogScopeOf(scope),
        proposalId: id,
        expectedRevision: body.expectedRevision,
        reviewerPrincipalId: auth.principalId,
        expectedBehavior: body.expectedBehavior,
        failingControl: body.failingControl,
        correctedFixture: body.correctedFixture,
        ...(body.destination
          ? {
              destination: {
                suiteId: typeof body.destination.suiteId === "string" ? body.destination.suiteId : "",
                expectedRevision: typeof body.destination.expectedRevision === "number" ? body.destination.expectedRevision : NaN,
              },
            }
          : {}),
      });
      await audit(deps.db, auth, "evaluation_capture.review", "evaluation_capture_proposal", id, {
        caseId: result.case.id,
        digest: result.case.digest,
        destinationSuiteId: result.destination?.suiteId ?? null,
        destinationRevision: result.destination?.revision ?? null,
      });
      return result;
    } catch (error) {
      return captureError(error);
    }
  });

  app.post("/v1/evaluations/captures/:id/reject", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    if (!canReviewEvaluationCapture(auth)) {
      throw new ApiHttpError(403, "FORBIDDEN", "evaluations:review grant is required to reject captures", { retryable: false });
    }
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, any>;
    if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "expectedRevision is required", { fieldPath: "expectedRevision", retryable: false });
    }
    try {
      const result = await rejectEvaluationCapture(deps.db, {
        scope: catalogScopeOf(scope),
        proposalId: id,
        expectedRevision: body.expectedRevision,
        principalId: auth.principalId,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
      await audit(deps.db, auth, "evaluation_capture.reject", "evaluation_capture_proposal", id, {});
      return result;
    } catch (error) {
      return captureError(error);
    }
  });

  app.post("/v1/evaluations/captures/:id/expire", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    if (!canReviewEvaluationCapture(auth)) {
      throw new ApiHttpError(403, "FORBIDDEN", "evaluations:review grant is required to expire captures", { retryable: false });
    }
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, any>;
    if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "expectedRevision is required", { fieldPath: "expectedRevision", retryable: false });
    }
    try {
      const result = await expireEvaluationCapture(deps.db, {
        scope: catalogScopeOf(scope),
        proposalId: id,
        expectedRevision: body.expectedRevision,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "evaluation_capture.expire", "evaluation_capture_proposal", id, {});
      return result;
    } catch (error) {
      return captureError(error);
    }
  });

  app.post("/v1/evaluations/captures/:id/withdraw", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    if (!canCaptureEvaluation(auth) && !canReviewEvaluationCapture(auth)) {
      throw new ApiHttpError(403, "FORBIDDEN", "evaluations:capture or evaluations:review grant is required to withdraw captures", { retryable: false });
    }
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, any>;
    if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "expectedRevision is required", { fieldPath: "expectedRevision", retryable: false });
    }
    try {
      const result = await withdrawEvaluationCapture(deps.db, {
        scope: catalogScopeOf(scope),
        proposalId: id,
        expectedRevision: body.expectedRevision,
        principalId: auth.principalId,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
      await audit(deps.db, auth, "evaluation_capture.withdraw", "evaluation_capture_proposal", id, {
        invalidatedDependencies: result.invalidated.dependencies,
        invalidatedRuns: result.invalidated.runs,
        invalidatedReleaseEvidence: result.invalidated.releaseEvidence,
      });
      return result;
    } catch (error) {
      return captureError(error);
    }
  });

  // ---------------------------------------------------------------------------
  // Versioned deployment gate policies, target mappings and eligibility (AGT-74/75)
  // ---------------------------------------------------------------------------

  const canManageEvaluationGate = (auth: AuthContext): boolean =>
    auth.role === "admin" || grantsSatisfy(auth.grants, ["evaluations:gate"]);

  const requireGateManagement = (auth: AuthContext) => {
    if (!canManageEvaluationGate(auth)) {
      throw new ApiHttpError(403, "FORBIDDEN", "evaluations:gate grant is required to edit evaluation gate policies", { retryable: false });
    }
  };

  app.post("/v1/evaluations/gate-policies", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    requireGateManagement(auth);
    const body = (request.body ?? {}) as Record<string, any>;
    try {
      const result = await createGatePolicy(deps.db, {
        scope: catalogScopeOf(scope),
        principalId: auth.principalId,
        name: typeof body.name === "string" ? body.name : "",
        payload: body.payload,
      });
      await audit(deps.db, auth, "evaluation_gate_policy.create", "evaluation_gate_policy", String(result.policy.id), {
        name: result.policy.name,
        digest: result.revision.digest,
      });
      reply.code(201);
      return result;
    } catch (error) {
      return gateError(error);
    }
  });

  app.get("/v1/evaluations/gate-policies", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    return { policies: await listGatePolicies(deps.db, catalogScopeOf(scope)) };
  });

  app.get("/v1/evaluations/gate-policies/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      return await getGatePolicy(deps.db, catalogScopeOf(scope), id);
    } catch (error) {
      return gateError(error);
    }
  });

  app.put("/v1/evaluations/gate-policies/:id/draft", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    requireGateManagement(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, any>;
    if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "expectedRevision is required", { fieldPath: "expectedRevision", retryable: false });
    }
    try {
      const revision = await updateGatePolicyDraft(deps.db, {
        scope: catalogScopeOf(scope),
        policyId: id,
        expectedRevision: body.expectedRevision,
        payload: body.payload,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "evaluation_gate_policy.update_draft", "evaluation_gate_policy", id, {
        revision: revision.revision,
        digest: revision.digest,
      });
      return { revision };
    } catch (error) {
      return gateError(error);
    }
  });

  app.post("/v1/evaluations/gate-policies/:id/publish", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    requireGateManagement(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, any>;
    if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "expectedRevision is required", { fieldPath: "expectedRevision", retryable: false });
    }
    try {
      const result = await publishGatePolicy(deps.db, {
        scope: catalogScopeOf(scope),
        policyId: id,
        expectedRevision: body.expectedRevision,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "evaluation_gate_policy.publish", "evaluation_gate_policy", id, {
        revision: result.revision.revision,
        digest: result.revision.digest,
      });
      return result;
    } catch (error) {
      return gateError(error);
    }
  });

  app.post("/v1/evaluations/gate-policies/:id/archive", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    requireGateManagement(auth);
    const { id } = request.params as { id: string };
    try {
      const policy = await archiveGatePolicy(deps.db, { scope: catalogScopeOf(scope), policyId: id, principalId: auth.principalId });
      await audit(deps.db, auth, "evaluation_gate_policy.archive", "evaluation_gate_policy", id, {});
      return { policy };
    } catch (error) {
      return gateError(error);
    }
  });

  app.post("/v1/evaluations/gate-policies/:id/bind", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    requireGateManagement(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, any>;
    try {
      const binding = await bindGatePolicy(deps.db, {
        scope: catalogScopeOf(scope),
        policyId: id,
        agentId: typeof body.agentId === "string" && body.agentId ? body.agentId : null,
        policyRevisionId: typeof body.policyRevisionId === "string" ? body.policyRevisionId : undefined,
        policyRevision: typeof body.policyRevision === "number" ? body.policyRevision : undefined,
        expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "evaluation_gate_policy.bind", "evaluation_gate_policy", id, {
        bindingId: binding.id,
        agentId: binding.agentId ?? null,
        policyRevision: binding.policyRevision,
        revision: binding.revision,
      });
      return { binding };
    } catch (error) {
      return gateError(error);
    }
  });

  app.get("/v1/evaluations/gate-eligibility", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const agentId = typeof query.agentId === "string" ? query.agentId : "";
    if (!agentId) {
      throw new ApiHttpError(400, "INVALID_REQUEST", "agentId is required", { fieldPath: "agentId", retryable: false });
    }
    const agent = await deps.db.one<{ id: string; name: string; tenant_id: string; project_id: string | null; environment_id: string | null }>(
      `select id, name, tenant_id, project_id, environment_id from agents where id = $1 and tenant_id = $2`,
      [agentId, scope.tenantId],
    );
    if (!agent || !resourceInScope(agent, scope)) {
      throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
    }
    let versionId = typeof query.versionId === "string" && query.versionId ? query.versionId : null;
    if (!versionId) {
      const pointer = await deps.db.one<{ deployment_id: string }>(
        `select deployment_id from environment_pointers
         where tenant_id = $1 and agent_id = $2 and coalesce(project_id,'') = $3 and coalesce(environment_id,'') = $4`,
        [scope.tenantId, agentId, scope.projectId ?? "", scope.environmentId ?? ""],
      );
      if (pointer?.deployment_id) {
        const deployment = await deps.db.one<{ version_id: string }>(`select version_id from deployments where id = $1`, [pointer.deployment_id]);
        versionId = deployment?.version_id ?? null;
      }
      if (!versionId) {
        const latest = await deps.db.one<{ id: string }>(`select id from agent_versions where agent_id = $1 order by version desc limit 1`, [agentId]);
        versionId = latest?.id ?? null;
      }
    }
    if (!versionId) throw new ApiHttpError(404, "NOT_FOUND", "agent version not found", { retryable: false });
    const version = await deps.db.one<{ id: string; agent_id: string; config: AgentVersionConfig }>(
      `select id, agent_id, config from agent_versions where id = $1 and agent_id = $2`,
      [versionId, agentId],
    );
    if (!version) throw new ApiHttpError(404, "NOT_FOUND", "agent version not found", { retryable: false });
    const preflight = await activationPreflight(scope, auth, agent, versionId, version.config);
    const action = query.action === "rollback" ? "rollback" : "activate";
    const eligibility = await evaluateDeploymentGate(deps.db, {
      scope: catalogScopeOf(scope),
      agent: { id: agent.id, name: agent.name },
      versionId,
      definitionDigest: preflight.definitionDigest,
      action,
      bindingSnapshot: activationBindingSnapshot(scope, agent.id, versionId, preflight.definitionDigest),
      persistDecision: false,
    });
    return { eligibility: { ...eligibility, definitionDigest: preflight.definitionDigest, agentId, versionId } };
  });

  app.get("/v1/evaluations/gate-decisions", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const decisions = await listGateDecisions(deps.db, catalogScopeOf(scope), {
      agentId: typeof query.agentId === "string" ? query.agentId : undefined,
      limit: typeof query.limit === "string" ? Number(query.limit) : undefined,
    });
    return { decisions };
  });

  app.post("/v1/evaluations/target-mappings", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    requireGateManagement(auth);
    const body = (request.body ?? {}) as Record<string, any>;
    try {
      const result = await createTargetMapping(deps.db, {
        scope: catalogScopeOf(scope),
        principalId: auth.principalId,
        name: typeof body.name === "string" ? body.name : "",
        payload: body.payload,
      });
      await audit(deps.db, auth, "evaluation_target_mapping.create", "evaluation_target_mapping", String(result.mapping.id), {
        name: result.mapping.name,
      });
      reply.code(201);
      return result;
    } catch (error) {
      return gateError(error);
    }
  });

  app.get("/v1/evaluations/target-mappings", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    return { mappings: await listTargetMappings(deps.db, catalogScopeOf(scope)) };
  });

  app.get("/v1/evaluations/target-mappings/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      return await getTargetMapping(deps.db, catalogScopeOf(scope), id);
    } catch (error) {
      return gateError(error);
    }
  });

  app.post("/v1/evaluations/target-mappings/:id/revisions", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    requireGateManagement(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, any>;
    try {
      const revision = await addTargetMappingRevision(deps.db, {
        scope: catalogScopeOf(scope),
        mappingId: id,
        payload: body.payload,
        expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "evaluation_target_mapping.add_revision", "evaluation_target_mapping", id, {
        revision: revision.revision,
        digest: revision.digest,
      });
      reply.code(201);
      return { revision };
    } catch (error) {
      return gateError(error);
    }
  });

  app.post("/v1/evaluations/target-mappings/:id/revisions/:revision/approve", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    requireGateManagement(auth);
    const { id, revision } = request.params as { id: string; revision: string };
    try {
      const approved = await approveTargetMappingRevision(deps.db, {
        scope: catalogScopeOf(scope),
        mappingId: id,
        revision: Number(revision),
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "evaluation_target_mapping.approve", "evaluation_target_mapping", id, {
        revision: Number(revision),
        digest: approved.digest,
      });
      return { revision: approved };
    } catch (error) {
      return gateError(error);
    }
  });

  app.post("/v1/evaluations/target-mappings/:id/revisions/:revision/revoke", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    requireGateManagement(auth);
    const { id, revision } = request.params as { id: string; revision: string };
    try {
      const revoked = await revokeTargetMappingRevision(deps.db, {
        scope: catalogScopeOf(scope),
        mappingId: id,
        revision: Number(revision),
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "evaluation_target_mapping.revoke", "evaluation_target_mapping", id, {
        revision: Number(revision),
      });
      return { revision: revoked };
    } catch (error) {
      return gateError(error);
    }
  });

  // ---------------------------------------------------------------------------
  // Evaluation worker limits, leases, reconciliation and queue health (AGT-76)
  // ---------------------------------------------------------------------------

  app.get("/v1/evaluations/worker/health", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const health = await getEvaluationQueueHealth(deps.db, { tenantId: scope.tenantId });
    return { health: { ...health, drainProcedure: EVALUATION_WORKER_DRAIN_DOC } };
  });

  app.get("/v1/evaluations/worker/limits", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    return { limits: await getEvaluationQueueLimits(deps.db, scope.tenantId) };
  });

  app.put("/v1/evaluations/worker/limits", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWorkspaceAdmin(auth, scope.tenantId);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const limits = await updateEvaluationQueueLimits(deps.db, {
      tenantId: scope.tenantId,
      principalId: auth.principalId,
      patch: {
        ...(typeof body.maxConcurrentRuns === "number" ? { maxConcurrentRuns: body.maxConcurrentRuns } : {}),
        ...(typeof body.maxConcurrentTrials === "number" ? { maxConcurrentTrials: body.maxConcurrentTrials } : {}),
        ...(body.maxCostUsdPerDay === null || typeof body.maxCostUsdPerDay === "number"
          ? { maxCostUsdPerDay: body.maxCostUsdPerDay as number | null }
          : {}),
        ...(typeof body.reservedInteractiveSlots === "number" ? { reservedInteractiveSlots: body.reservedInteractiveSlots } : {}),
        ...(typeof body.paused === "boolean" ? { paused: body.paused } : {}),
      },
    }).catch((error) => queueError(error));
    await audit(deps.db, auth, "evaluation_worker.limits_update", "evaluation_worker", scope.tenantId, { ...limits });
    return { limits };
  });

  app.post("/v1/evaluations/worker/reconcile", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWorkspaceAdmin(auth, scope.tenantId);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const now = typeof body.now === "string" ? new Date(body.now) : undefined;
    const result = await reconcileEvaluationWorker(deps.db, {
      ...(now && !Number.isNaN(now.getTime()) ? { now } : {}),
      owner: `${deps.config.workerId}-manual`,
    });
    await audit(deps.db, auth, "evaluation_worker.reconcile", "evaluation_worker", scope.tenantId, { ...result });
    return { reconciliation: result, health: await getEvaluationQueueHealth(deps.db, { tenantId: scope.tenantId }) };
  });

  app.post("/v1/evaluations/worker/drain", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWorkspaceAdmin(auth, scope.tenantId);
    const result = await disableAndDrainEvaluationTenant(deps.db, {
      tenantId: scope.tenantId,
      principalId: auth.principalId,
    });
    await audit(deps.db, auth, "evaluation_worker.drain", "evaluation_worker", scope.tenantId, {
      paused: result.paused,
      reclaimedRuns: result.reclaimedRuns,
      resetTrials: result.resetTrials,
    });
    return { drain: result, procedure: EVALUATION_WORKER_DRAIN_DOC, health: await getEvaluationQueueHealth(deps.db, { tenantId: scope.tenantId }) };
  });

  // ---------------------------------------------------------------------------
  // Optional calibrated judge connections (AGT-77)
  // ---------------------------------------------------------------------------

  app.post("/v1/evaluations/judge-connections", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, any>;
    try {
      const connection = await createJudgeConnection(deps.db, {
        scope: catalogScopeOf(scope),
        principalId: auth.principalId,
        secretsKey: secretsKeyFor(deps.config),
        name: typeof body.name === "string" ? body.name : "",
        provider: typeof body.provider === "string" ? body.provider : "",
        model: typeof body.model === "string" ? body.model : "",
        baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : body.baseUrl === null ? null : undefined,
        apiKey: typeof body.apiKey === "string" ? body.apiKey : body.apiKey === null ? null : undefined,
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
        dataPermissions: body.dataPermissions ?? {},
        budget: body.budget ?? {},
      });
      await audit(deps.db, auth, "evaluation_judge_connection.create", "evaluation_judge_connection", String(connection.id), {
        name: connection.name,
        provider: connection.provider,
        model: connection.model,
        enabled: connection.enabled,
      });
      reply.code(201);
      return { connection };
    } catch (error) {
      return judgeError(error);
    }
  });

  app.get("/v1/evaluations/judge-connections", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    return { connections: await listJudgeConnections(deps.db, catalogScopeOf(scope)) };
  });

  app.get("/v1/evaluations/judge-connections/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      return { connection: await getJudgeConnection(deps.db, catalogScopeOf(scope), id) };
    } catch (error) {
      return judgeError(error);
    }
  });

  app.put("/v1/evaluations/judge-connections/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, any>;
    if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "expectedRevision is required", { fieldPath: "expectedRevision", retryable: false });
    }
    const patch: Record<string, unknown> = {};
    for (const key of ["name", "provider", "model", "baseUrl", "apiKey", "enabled", "dataPermissions", "budget"]) {
      if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
    }
    try {
      const connection = await updateJudgeConnection(deps.db, {
        scope: catalogScopeOf(scope),
        id,
        expectedRevision: body.expectedRevision,
        principalId: auth.principalId,
        secretsKey: secretsKeyFor(deps.config),
        patch,
      });
      await audit(deps.db, auth, "evaluation_judge_connection.update", "evaluation_judge_connection", id, {
        revision: connection.revision,
        enabled: connection.enabled,
      });
      return { connection };
    } catch (error) {
      return judgeError(error);
    }
  });

  app.post("/v1/evaluations/judge-connections/:id/calibrations", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, any>;
    try {
      const calibration = await createJudgeCalibration(deps.db, {
        scope: catalogScopeOf(scope),
        principalId: auth.principalId,
        connectionId: id,
        graderRef: typeof body.graderRef === "string" ? body.graderRef : null,
        rubricDigest: typeof body.rubricDigest === "string" ? body.rubricDigest : "",
        promptDigest: typeof body.promptDigest === "string" ? body.promptDigest : "",
        corpusDatasetId: typeof body.corpusDatasetId === "string" ? body.corpusDatasetId : null,
        corpusDatasetRevision: typeof body.corpusDatasetRevision === "number" ? body.corpusDatasetRevision : null,
        corpusDigest: typeof body.corpusDigest === "string" ? body.corpusDigest : "",
        repeats: typeof body.repeats === "number" ? body.repeats : undefined,
        labeledSamples: Array.isArray(body.labeledSamples) ? body.labeledSamples : undefined,
        threshold: body.threshold,
        dataSent: body.dataSent,
      });
      await audit(deps.db, auth, "evaluation_judge_calibration.create", "evaluation_judge_calibration", String(calibration.id), {
        connectionId: id,
        status: calibration.status,
        rubricDigest: calibration.rubricDigest,
      });
      reply.code(201);
      return { calibration };
    } catch (error) {
      return judgeError(error);
    }
  });

  app.get("/v1/evaluations/judge-connections/:id/calibrations", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    const calibrations = await listJudgeCalibrations(deps.db, catalogScopeOf(scope), {
      connectionId: id,
      status: typeof query.status === "string" ? query.status : undefined,
    });
    return { calibrations };
  });

  app.post("/v1/evaluations/judge-calibrations/:id/review", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, any>;
    try {
      const calibration = await reviewJudgeCalibration(deps.db, {
        scope: catalogScopeOf(scope),
        id,
        principalId: auth.principalId,
        decision: body.decision === "rejected" ? "rejected" : body.decision === "approved" ? "approved" : ("" as never),
        note: typeof body.note === "string" ? body.note : undefined,
      });
      await audit(deps.db, auth, "evaluation_judge_calibration.review", "evaluation_judge_calibration", id, {
        decision: body.decision,
        status: calibration.status,
      });
      return { calibration };
    } catch (error) {
      return judgeError(error);
    }
  });

  // ---------------------------------------------------------------------------
  // Paired evaluation experiments, comparison and scoped baselines (AGT-66)
  // ---------------------------------------------------------------------------

  const canPromoteBaseline = (auth: AuthContext): boolean =>
    auth.role === "admin" || grantsSatisfy(auth.grants, ["evaluations:baseline"]);

  app.post("/v1/evaluations/experiments", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, any>;
    try {
      const experiment = await createEvaluationExperiment(deps.db, {
        scope: catalogScopeOf(scope),
        principalId: auth.principalId,
        experiment: {
          name: typeof body.name === "string" ? body.name : "",
          description: typeof body.description === "string" ? body.description : undefined,
          baselineRunId: String(body.baselineRunId ?? ""),
          candidateRunId: String(body.candidateRunId ?? ""),
          variable: body.variable,
          taskIds: Array.isArray(body.taskIds) ? body.taskIds : undefined,
          fixtureRef: typeof body.fixtureRef === "string" ? body.fixtureRef : undefined,
        },
      });
      await audit(deps.db, auth, "evaluation_experiment.create", "evaluation_experiment", String(experiment.id), {
        baselineRunId: body.baselineRunId,
        candidateRunId: body.candidateRunId,
        variable: experiment.variable,
      });
      reply.code(201);
      return { experiment: serializeExperiment(experiment) };
    } catch (error) {
      return catalogError(error);
    }
  });

  app.get("/v1/evaluations/experiments", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const rows = await listExperiments(deps.db, catalogScopeOf(scope), typeof query.limit === "string" ? Number(query.limit) : undefined);
    return { experiments: rows.map(serializeExperiment) };
  });

  app.get("/v1/evaluations/experiments/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      const experiment = await loadExperiment(deps.db, catalogScopeOf(scope), id);
      const comparison = await computeEvaluationComparison(deps.db, catalogScopeOf(scope), {
        baselineRunId: String(experiment.baseline_run_id),
        candidateRunId: String(experiment.candidate_run_id),
        variable: String(experiment.variable),
        taskIds: (experiment.task_ids as string[] | null) ?? null,
      });
      return { experiment: serializeExperiment(experiment), comparison };
    } catch (error) {
      return catalogError(error);
    }
  });

  app.get("/v1/evaluations/experiments/:id/comparison", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      const experiment = await loadExperiment(deps.db, catalogScopeOf(scope), id);
      const comparison = await computeEvaluationComparison(deps.db, catalogScopeOf(scope), {
        baselineRunId: String(experiment.baseline_run_id),
        candidateRunId: String(experiment.candidate_run_id),
        variable: String(experiment.variable),
        taskIds: (experiment.task_ids as string[] | null) ?? null,
      });
      return { comparison };
    } catch (error) {
      return catalogError(error);
    }
  });

  app.post("/v1/evaluations/comparisons", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, any>;
    if (typeof body.baselineRunId !== "string" || typeof body.candidateRunId !== "string") {
      throw new ApiHttpError(400, "INVALID_COMPARISON", "baselineRunId and candidateRunId are required", { retryable: false });
    }
    try {
      const comparison = await computeEvaluationComparison(deps.db, catalogScopeOf(scope), {
        baselineRunId: body.baselineRunId,
        candidateRunId: body.candidateRunId,
        variable: typeof body.variable === "string" ? body.variable : null,
        taskIds: Array.isArray(body.taskIds) ? body.taskIds.filter((id: unknown): id is string => typeof id === "string") : null,
      });
      return { comparison };
    } catch (error) {
      return catalogError(error);
    }
  });

  app.get("/v1/evaluations/baselines", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const suiteId = typeof query.suiteId === "string" ? query.suiteId : "";
    if (!suiteId) {
      throw new ApiHttpError(400, "INVALID_REQUEST", "suiteId is required", { fieldPath: "suiteId", retryable: false });
    }
    const result = await listBaselines(deps.db, catalogScopeOf(scope), {
      suiteId,
      agentId: typeof query.agentId === "string" && query.agentId ? query.agentId : null,
    });
    return result;
  });

  app.post("/v1/evaluations/baselines", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    if (!canPromoteBaseline(auth)) {
      throw new ApiHttpError(403, "FORBIDDEN", "baseline promotion requires the evaluations:baseline grant or admin role", {
        retryable: false,
      });
    }
    const body = (request.body ?? {}) as Record<string, any>;
    if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "expectedRevision (integer) is required", {
        fieldPath: "expectedRevision",
        retryable: false,
      });
    }
    try {
      const result = await promoteBaseline(deps.db, {
        scope: catalogScopeOf(scope),
        suiteId: String(body.suiteId ?? ""),
        agentId: typeof body.agentId === "string" && body.agentId ? body.agentId : null,
        runId: String(body.runId ?? ""),
        label: typeof body.label === "string" ? body.label : undefined,
        note: typeof body.note === "string" ? body.note : undefined,
        expectedRevision: body.expectedRevision,
        approvedByPrincipalId: auth.principalId,
      });
      await audit(deps.db, auth, "evaluation_baseline.promote", "evaluation_baseline", String(result.baseline.id), {
        suiteId: body.suiteId,
        runId: body.runId,
        revision: result.baseline.revision,
      });
      reply.code(201);
      return result;
    } catch (error) {
      return catalogError(error);
    }
  });


  // ---------------------------------------------------------------------------
  // Durable workflows (AGT-32): versioned workflow definitions with static
  // validation, immutable published revisions and a fixture simulator.
  // ---------------------------------------------------------------------------

  const workflowScopeOf = (scope: Awaited<ReturnType<typeof resolveScope>>): WorkflowScope => ({
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    legacyDefault: legacyDefaultAllowed(scope),
  });

  const workflowError = (error: unknown): never => {
    if (error instanceof WorkflowError) {
      throw new ApiHttpError(error.status, error.code, error.message, {
        ...(error.fieldPath ? { fieldPath: error.fieldPath } : {}),
        retryable: false,
        details: error.details,
      });
    }
    throw error;
  };

  app.post("/v1/workflows", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const result = await createWorkflow(deps.db, {
        scope: workflowScopeOf(scope),
        name: typeof body.name === "string" ? body.name : "",
        description: typeof body.description === "string" ? body.description : undefined,
        definition: body.definition,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "workflow.create", "workflow", String(result.workflow.id), {
        revision: result.revision.revision,
        digest: result.revision.digest,
      });
      reply.code(201);
      return result;
    } catch (error) {
      return workflowError(error);
    }
  });

  app.get("/v1/workflows", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const workflows = await listWorkflows(
      deps.db,
      workflowScopeOf(scope),
      typeof query.limit === "string" ? Number(query.limit) : undefined,
    );
    return { workflows };
  });

  app.post("/v1/workflows/validate", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, unknown>;
    const validation = await validateWorkflowForScope(deps.db, workflowScopeOf(scope), body.definition);
    return { validation };
  });

  app.post("/v1/workflows/simulate", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, unknown>;
    const fixtures = Array.isArray(body.fixtures) ? (body.fixtures as WorkflowFixture[]) : undefined;
    const result = await simulateWorkflowForScope(deps.db, workflowScopeOf(scope), body.definition, fixtures);
    return { validation: result, simulation: result.simulation };
  });

  app.get("/v1/workflows/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      return await getWorkflow(deps.db, workflowScopeOf(scope), id);
    } catch (error) {
      return workflowError(error);
    }
  });

  app.get("/v1/workflows/:id/revisions/:revision", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id, revision } = request.params as { id: string; revision: string };
    try {
      return await getWorkflowRevision(deps.db, workflowScopeOf(scope), id, Number(revision));
    } catch (error) {
      return workflowError(error);
    }
  });

  app.put("/v1/workflows/:id/draft", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "expectedRevision (integer) is required", {
        fieldPath: "expectedRevision",
        retryable: false,
      });
    }
    try {
      const result = await updateWorkflowDraft(deps.db, {
        scope: workflowScopeOf(scope),
        workflowId: id,
        definition: body.definition,
        expectedRevision: body.expectedRevision,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "workflow.update_draft", "workflow", id, {
        revision: result.revision.revision,
        digest: result.revision.digest,
      });
      return result;
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflows/:id/validate", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      let definition: unknown = body.definition;
      if (definition === undefined) {
        const revision =
          typeof body.revision === "number" ? body.revision : undefined;
        const loaded = await getWorkflowRevision(deps.db, workflowScopeOf(scope), id, revision);
        definition = loaded.revision.definition;
      }
      const validation = await validateWorkflowForScope(deps.db, workflowScopeOf(scope), definition);
      return { validation };
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflows/:id/publish", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "expectedRevision (integer) is required", {
        fieldPath: "expectedRevision",
        retryable: false,
      });
    }
    try {
      const result = await publishWorkflow(deps.db, {
        scope: workflowScopeOf(scope),
        workflowId: id,
        expectedRevision: body.expectedRevision,
      });
      await audit(deps.db, auth, "workflow.publish", "workflow", id, {
        revision: result.revision.revision,
        digest: result.revision.digest,
      });
      return result;
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflows/:id/simulate", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      let definition: unknown = body.definition;
      if (definition === undefined) {
        const revision = typeof body.revision === "number" ? body.revision : undefined;
        const loaded = await getWorkflowRevision(deps.db, workflowScopeOf(scope), id, revision);
        definition = loaded.revision.definition;
      }
      const fixtures = Array.isArray(body.fixtures) ? (body.fixtures as WorkflowFixture[]) : undefined;
      const result = await simulateWorkflowForScope(deps.db, workflowScopeOf(scope), definition, fixtures);
      return { validation: result, simulation: result.simulation };
    } catch (error) {
      return workflowError(error);
    }
  });

  // ---------------------------------------------------------------------------
  // Durable workflow runs (AGT-35): pinned transitions, durable waits,
  // response/outbox persistence and reconciliation.
  // ---------------------------------------------------------------------------

  const workflowWorkerContext = (): WorkflowWorkerContext => ({
    db: deps.db,
    config: deps.config,
    modelFactory: deps.modelFactory,
    workerId: deps.config.workerId,
  });

  app.post("/v1/workflow-runs", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    await assertBudgetAvailable(scope);
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.workflowId !== "string" || !body.workflowId) {
      throw new ApiHttpError(400, "INVALID_WORKFLOW_RUN", "workflowId is required", {
        fieldPath: "workflowId",
        retryable: false,
      });
    }
    try {
      const run = await createWorkflowRun(deps.db, {
        scope: workflowScopeOf(scope),
        workflowId: body.workflowId,
        revision: typeof body.revision === "number" ? body.revision : undefined,
        input: body.input && typeof body.input === "object" && !Array.isArray(body.input)
          ? (body.input as Record<string, unknown>)
          : {},
        facts: body.facts && typeof body.facts === "object" && !Array.isArray(body.facts)
          ? (body.facts as Record<string, unknown>)
          : {},
        principalId: auth.principalId,
        principalGrants: auth.grants,
        requestId: request.id,
        traceId: requestTraceId(request),
        config: deps.config,
      });
      await audit(deps.db, auth, "workflow_run.create", "workflow_run", String(run.id), {
        workflowId: body.workflowId,
        revision: run.workflowRevision,
      });
      void runWorkflowWorker(workflowWorkerContext(), String(run.id)).catch((error) => {
        app.log.error({ error: error instanceof Error ? error.message : String(error), runId: run.id }, "workflow worker failed");
      });
      reply.code(202);
      return { run };
    } catch (error) {
      return workflowError(error);
    }
  });

  app.get("/v1/workflow-runs", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const rows = await listWorkflowRuns(deps.db, workflowScopeOf(scope), {
      workflowId: typeof query.workflowId === "string" ? query.workflowId : undefined,
      status: typeof query.status === "string" ? query.status : undefined,
      limit: typeof query.limit === "string" ? Number(query.limit) : undefined,
    });
    return {
      runs: rows.map((row) => serializeWorkflowRun(row)),
    };
  });

  app.get("/v1/workflow-runs/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      const run = await inspectWorkflowRun(workflowWorkerContext(), workflowScopeOf(scope), id);
      return { run };
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflow-runs/:id/signal", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (!("response" in body) && !("payload" in body)) {
      throw new ApiHttpError(400, "INVALID_WORKFLOW_SIGNAL", "response is required", {
        fieldPath: "response",
        retryable: false,
      });
    }
    try {
      const result = await submitWorkflowSignal(deps.db, {
        scope: workflowScopeOf(scope),
        runId: id,
        waitId: typeof body.waitId === "string" ? body.waitId : undefined,
        stepId: typeof body.stepId === "string" ? body.stepId : undefined,
        response: body.response !== undefined ? body.response : body.payload,
        idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "workflow_run.signal", "workflow_run", id, {
        waitId: result.waitId,
        queued: result.queued,
        ...(result.duplicate ? { duplicate: true } : {}),
      });
      if (!result.duplicate) {
        void runWorkflowWorker(workflowWorkerContext(), id).catch((error) => {
          app.log.error({ error: error instanceof Error ? error.message : String(error), runId: id }, "workflow worker failed");
        });
      }
      reply.code(202);
      return result;
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflow-runs/:id/cancel", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const run = await cancelWorkflowRun(deps.db, workflowScopeOf(scope), id, {
        reason: typeof body.reason === "string" ? body.reason : undefined,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "workflow_run.cancel", "workflow_run", id, {
        reason: typeof body.reason === "string" ? body.reason : null,
      });
      return { run };
    } catch (error) {
      return workflowError(error);
    }
  });

  // ---------------------------------------------------------------------------
  // Workflow action approvals (AGT-36): digest-bound approvals with eligible
  // responders, separation of duty, expiry, consent/opt-out and portal review.
  // ---------------------------------------------------------------------------

  const approvalCallerOf = (auth: {
    principalId: string;
    role: "admin" | "user";
    grants?: readonly string[];
  }): ApprovalCaller => ({
    principalId: auth.principalId,
    role: auth.role,
    grants: auth.grants ?? [],
  });

  const workflowApprovalFailure = (outcome: Record<string, any>): never => {
    throw new ApiHttpError(Number(outcome.status ?? 400), String(outcome.code ?? "WORKFLOW_APPROVAL_ERROR"), String(outcome.message ?? "workflow approval error"), {
      retryable: false,
      ...(outcome.details ? { details: outcome.details } : {}),
    });
  };

  app.get("/v1/workflow-approvals", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const approvals = await listWorkflowApprovals(deps.db, workflowScopeOf(scope), {
      status: typeof query.status === "string" ? query.status : undefined,
      runId: typeof query.runId === "string" ? query.runId : undefined,
      limit: typeof query.limit === "string" ? Number(query.limit) : undefined,
      caller: approvalCallerOf(auth),
    });
    return { approvals };
  });

  app.get("/v1/workflow-approvals/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      const approval = await getWorkflowApproval(deps.db, workflowScopeOf(scope), id, approvalCallerOf(auth));
      return { approval };
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflow-approvals/:id/decision", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    await assertBudgetAvailable(scope);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.approved !== "boolean") {
      throw new ApiHttpError(400, "INVALID_DECISION", "approved must be boolean", {
        fieldPath: "approved",
        retryable: false,
      });
    }
    try {
      const outcome = await decideWorkflowApproval(deps.db, {
        scope: workflowScopeOf(scope),
        approvalId: id,
        approved: body.approved,
        reason: typeof body.reason === "string" ? body.reason : undefined,
        expectedDigest: typeof body.expectedDigest === "string" ? body.expectedDigest : undefined,
        responder: {
          kind: "principal",
          principalId: auth.principalId,
          role: auth.role,
          grants: auth.grants ?? [],
        },
      });
      if (!outcome.ok) return workflowApprovalFailure(outcome);
      await audit(deps.db, auth, "workflow_approval.decide", "workflow_approval", id, {
        approved: body.approved,
        runId: outcome.runId,
      });
      void runWorkflowWorker(workflowWorkerContext(), String(outcome.runId)).catch((error) => {
        app.log.error({ error: error instanceof Error ? error.message : String(error), runId: outcome.runId }, "workflow worker failed");
      });
      return {
        approval: outcome.approval,
        decision: {
          runId: outcome.runId,
          waitId: outcome.waitId,
          responseId: outcome.responseId,
          approved: outcome.approved,
        },
      };
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflow-approvals/:id/revoke", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const outcome = await revokeWorkflowApproval(deps.db, {
        scope: workflowScopeOf(scope),
        approvalId: id,
        actor: approvalCallerOf(auth),
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
      if (!outcome.ok) return workflowApprovalFailure(outcome);
      await audit(deps.db, auth, "workflow_approval.revoke", "workflow_approval", id, {
        runId: outcome.runId,
      });
      if (outcome.runId) {
        void runWorkflowWorker(workflowWorkerContext(), String(outcome.runId)).catch(() => undefined);
      }
      return {
        approval: outcome.approval,
        ...(outcome.alreadyRevoked ? { alreadyRevoked: true } : {}),
      };
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflow-runs/:id/changes", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (!body.changes || typeof body.changes !== "object" || Array.isArray(body.changes)) {
      throw new ApiHttpError(400, "INVALID_CHANGE_REQUEST", "changes (object) is required", {
        fieldPath: "changes",
        retryable: false,
      });
    }
    try {
      const result = await requestWorkflowChange(deps.db, {
        scope: workflowScopeOf(scope),
        runId: id,
        changes: body.changes as Record<string, unknown>,
        reason: typeof body.reason === "string" ? body.reason : undefined,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "workflow_run.change_request", "workflow_run", id, {
        changedFacts: result.changedFacts,
        invalidatedApprovals: (result.invalidatedApprovals as unknown[]).length,
      });
      if ((result.invalidatedApprovals as Array<{ approvalId: string }>).length > 0) {
        void runWorkflowWorker(workflowWorkerContext(), id).catch(() => undefined);
      }
      return {
        run: serializeWorkflowRun(result.run as never),
        invalidatedApprovals: result.invalidatedApprovals,
      };
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflow-runs/:id/consent", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const result = await updateWorkflowConsent(deps.db, {
        scope: workflowScopeOf(scope),
        runId: id,
        principalId: auth.principalId,
        ...(typeof body.granted === "boolean" ? { granted: body.granted } : {}),
        ...(typeof body.optOut === "boolean" ? { optOut: body.optOut } : {}),
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
      await audit(deps.db, auth, "workflow_run.consent", "workflow_run", id, {
        granted: body.granted ?? null,
        optOut: body.optOut ?? null,
        invalidatedApprovals: (result.invalidatedApprovalIds as unknown[]).length,
      });
      if ((result.invalidatedApprovalIds as string[]).length > 0) {
        void runWorkflowWorker(workflowWorkerContext(), id).catch(() => undefined);
      }
      let stoppedTriggerIds: string[] = [];
      let withdrawnCaptures: Record<string, unknown> | null = null;
      if (body.optOut === true || body.granted === false) {
        stoppedTriggerIds = await stopTriggersForWorkflowRun(deps.db, {
          runId: id,
          condition: "opt_out",
          reason: "client withdrew consent",
          principalId: auth.principalId,
        }).catch(() => []);
        withdrawnCaptures = await withdrawCapturesForSource(deps.db, {
          tenantId: scope.tenantId,
          sourceKind: "workflow_run",
          sourceId: id,
          reason: "workflow consent withdrawn",
        }).catch(() => null);
      }
      return {
        run: serializeWorkflowRun(result.run as never),
        consent: result.consent,
        invalidatedApprovalIds: result.invalidatedApprovalIds,
        ...(stoppedTriggerIds.length > 0 ? { stoppedTriggerIds } : {}),
        ...(withdrawnCaptures && Number(withdrawnCaptures.count ?? 0) > 0 ? { withdrawnCaptures: withdrawnCaptures.count } : {}),
      };
    } catch (error) {
      return workflowError(error);
    }
  });

  app.get("/v1/client-portal/approvals/:token", async (request, reply) => {
    const { token } = request.params as { token: string };
    const approval = await getWorkflowApprovalByPortalToken(deps.db, token);
    if (!approval) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "portal approval not found" } };
    }
    const serialized = serializeWorkflowApproval(approval, { portal: true });
    return { approval: { ...serialized, eligible: true, portal: true } };
  });

  app.post("/v1/client-portal/approvals/:token/decision", async (request, reply) => {
    const { token } = request.params as { token: string };
    const approval = await getWorkflowApprovalByPortalToken(deps.db, token);
    if (!approval) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "portal approval not found" } };
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.approved !== "boolean") {
      throw new ApiHttpError(400, "INVALID_DECISION", "approved must be boolean", {
        fieldPath: "approved",
        retryable: false,
      });
    }
    const portalEntry = approval.eligible_responders.find((entry) => entry.startsWith("portal:") || entry === "portal");
    const outcome = await decideWorkflowApproval(deps.db, {
      scope: {
        tenantId: approval.tenant_id,
        projectId: approval.project_id ?? null,
        environmentId: approval.environment_id ?? null,
        legacyDefault: approval.project_id === null && approval.environment_id === null,
      },
      approvalId: approval.id,
      approved: body.approved,
      reason: typeof body.reason === "string" ? body.reason : undefined,
      expectedDigest: typeof body.expectedDigest === "string" ? body.expectedDigest : undefined,
      responder: {
        kind: "portal",
        token,
        label: portalEntry?.startsWith("portal:") ? portalEntry.slice("portal:".length) : "client-portal",
      },
    });
    if (!outcome.ok) return workflowApprovalFailure(outcome);
    void runWorkflowWorker(workflowWorkerContext(), String(outcome.runId)).catch(() => undefined);
    return {
      approval: outcome.approval,
      decision: {
        runId: outcome.runId,
        waitId: outcome.waitId,
        responseId: outcome.responseId,
        approved: outcome.approved,
      },
    };
  });

  // ---------------------------------------------------------------------------
  // Tool effect ledger diagnostics and audited operator reconciliation (AGT-37)
  // ---------------------------------------------------------------------------

  app.get("/v1/tool-effects", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const effects = await listToolEffects(deps.db, scope.tenantId, {
      scope: typeof query.scope === "string" ? query.scope : undefined,
      key: typeof query.key === "string" ? query.key : undefined,
      status: typeof query.status === "string" ? query.status : undefined,
      limit: typeof query.limit === "string" ? Number(query.limit) : undefined,
    });
    return { effects };
  });

  app.get("/v1/tool-effects/:scope/:key", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { scope: effectScope, key } = request.params as { scope: string; key: string };
    const effect = await getToolEffect(deps.db, scope.tenantId, effectScope, key);
    if (!effect) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "tool effect not found" } };
    }
    return { effect };
  });

  app.post("/v1/tool-effects/:scope/:key/resolve", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    if (auth.role !== "admin" && !grantsSatisfy(auth.grants, ["tools:reconcile"])) {
      throw new ApiHttpError(403, "FORBIDDEN", "tool effect reconciliation requires admin or tools:reconcile grant", {
        retryable: false,
      });
    }
    const { scope: effectScope, key } = request.params as { scope: string; key: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (!["completed", "failed", "retry"].includes(String(body.resolution))) {
      throw new ApiHttpError(400, "INVALID_RESOLUTION", "resolution must be completed, failed or retry", {
        fieldPath: "resolution",
        retryable: false,
      });
    }
    try {
      const effect = await resolveToolEffect(deps.db, scope.tenantId, {
        scope: effectScope,
        key,
        resolution: body.resolution as "completed" | "failed" | "retry",
        ...(body.output !== undefined ? { output: body.output as never } : {}),
        ...(typeof body.note === "string" ? { note: body.note } : {}),
        resolvedBy: auth.principalId,
      });
      await audit(deps.db, auth, "tool_effect.resolve", "tool_effect", `${effectScope}/${key}`, {
        resolution: body.resolution,
        status: effect.status,
        reconciliationState: effect.reconciliationState,
      });
      return { effect };
    } catch (error) {
      if (error instanceof ToolEffectResolutionError) {
        throw new ApiHttpError(error.status, error.code, error.message, {
          retryable: false,
          details: error.details,
        });
      }
      throw error;
    }
  });

  // ---------------------------------------------------------------------------
  // Versioned workflow triggers (AGT-38): schedule/event bindings with time
  // zones, duplicate suppression, pause/stop conditions and bounded concurrency.
  // ---------------------------------------------------------------------------

  app.post("/v1/workflow-triggers", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const result = await createWorkflowTrigger(deps.db, {
        scope: workflowScopeOf(scope),
        name: typeof body.name === "string" ? body.name : "",
        deploymentId: typeof body.deploymentId === "string" ? body.deploymentId : "",
        workflowId: typeof body.workflowId === "string" ? body.workflowId : "",
        ...(typeof body.workflowRevision === "number" ? { workflowRevision: body.workflowRevision } : {}),
        kind: body.kind === "event" ? "event" : "schedule",
        config: body.config && typeof body.config === "object" && !Array.isArray(body.config)
          ? (body.config as Record<string, unknown>)
          : {},
        servicePrincipalId: typeof body.servicePrincipalId === "string" ? body.servicePrincipalId : "",
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "workflow_trigger.create", "workflow_trigger", String(result.trigger.id), {
        kind: result.trigger.kind,
        deploymentId: result.trigger.deploymentId,
        workflowId: result.trigger.workflowId,
      });
      reply.code(201);
      return result;
    } catch (error) {
      return workflowError(error);
    }
  });

  app.get("/v1/workflow-triggers", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    return { triggers: await listWorkflowTriggers(deps.db, workflowScopeOf(scope)) };
  });

  app.get("/v1/workflow-triggers/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      return await getWorkflowTrigger(deps.db, workflowScopeOf(scope), id);
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflow-triggers/:id/versions", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const result = await createWorkflowTriggerVersion(deps.db, {
        scope: workflowScopeOf(scope),
        triggerId: id,
        ...(typeof body.deploymentId === "string" ? { deploymentId: body.deploymentId } : {}),
        ...(typeof body.workflowId === "string" ? { workflowId: body.workflowId } : {}),
        ...(typeof body.workflowRevision === "number" ? { workflowRevision: body.workflowRevision } : {}),
        ...(body.kind === "schedule" || body.kind === "event" ? { kind: body.kind } : {}),
        ...(body.config && typeof body.config === "object" && !Array.isArray(body.config)
          ? { config: body.config as Record<string, unknown> }
          : {}),
        ...(typeof body.servicePrincipalId === "string" ? { servicePrincipalId: body.servicePrincipalId } : {}),
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "workflow_trigger.version_create", "workflow_trigger", id, {
        version: result.version.version,
      });
      reply.code(201);
      return result;
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflow-triggers/:id/activate", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.version !== "number" || !Number.isInteger(body.version)) {
      throw new ApiHttpError(400, "VERSION_REQUIRED", "version (integer) is required", {
        fieldPath: "version",
        retryable: false,
      });
    }
    try {
      const result = await activateWorkflowTriggerVersion(deps.db, {
        scope: workflowScopeOf(scope),
        triggerId: id,
        version: body.version,
        principalId: auth.principalId,
        config: deps.config,
      });
      await audit(deps.db, auth, "workflow_trigger.activate", "workflow_trigger", id, {
        version: body.version,
        deploymentId: result.trigger.deploymentId,
      });
      return result;
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflow-triggers/:id/stop", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const result = await stopWorkflowTrigger(deps.db, {
        scope: workflowScopeOf(scope),
        triggerId: id,
        condition: typeof body.condition === "string" && body.condition ? body.condition : "manual_stop",
        reason: typeof body.reason === "string" ? body.reason : undefined,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "workflow_trigger.stop", "workflow_trigger", id, {
        condition: body.condition ?? "manual_stop",
        cancelledRunIds: result.cancelledRunIds,
      });
      return result;
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflow-triggers/tick", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, unknown>;
    let now = new Date();
    if (body.now !== undefined) {
      const parsed = typeof body.now === "string" ? new Date(body.now) : new Date(NaN);
      if (Number.isNaN(parsed.getTime())) {
        throw new ApiHttpError(400, "INVALID_CLOCK", "now must be an ISO timestamp", {
          fieldPath: "now",
          retryable: false,
        });
      }
      now = parsed;
    }
    try {
      const result = await tickWorkflowTriggers(deps.db, {
        scope: workflowScopeOf(scope),
        now,
        config: deps.config,
      });
      for (const invocation of result.invocations) {
        if (invocation.status === "started" && typeof invocation.runId === "string") {
          void runWorkflowWorker(workflowWorkerContext(), invocation.runId).catch(() => undefined);
        }
      }
      return result;
    } catch (error) {
      return workflowError(error);
    }
  });

  app.post("/v1/workflow-trigger-events/:eventName", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin" && !grantsSatisfy(auth.grants, ["workflows:trigger"])) {
      throw new ApiHttpError(403, "FORBIDDEN", "event delivery requires admin or workflows:trigger grant", {
        retryable: false,
      });
    }
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { eventName } = request.params as { eventName: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.eventId !== "string" || !body.eventId.trim()) {
      throw new ApiHttpError(400, "EVENT_ID_REQUIRED", "eventId is required for duplicate suppression", {
        fieldPath: "eventId",
        retryable: false,
      });
    }
    const payload = body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
      ? (body.payload as Record<string, unknown>)
      : {};
    try {
      const result = await deliverWorkflowTriggerEvent(deps.db, {
        scope: workflowScopeOf(scope),
        eventName,
        eventId: body.eventId,
        payload,
        ...(body.scope && typeof body.scope === "object" && !Array.isArray(body.scope)
          ? { scopeClaim: body.scope as Record<string, unknown> }
          : {}),
        config: deps.config,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "workflow_trigger.event", "workflow_trigger", eventName, {
        eventId: body.eventId,
        invocationId: (result.invocation as Record<string, unknown>)?.id ?? null,
        duplicate: result.duplicate === true,
      });
      if (result.error) {
        reply.code(403);
        return { error: result.error, invocation: result.invocation };
      }
      if (!result.duplicate && typeof result.runId === "string") {
        void runWorkflowWorker(workflowWorkerContext(), result.runId).catch(() => undefined);
      }
      reply.code(202);
      return result;
    } catch (error) {
      return workflowError(error);
    }
  });

  // ---------------------------------------------------------------------------
  // Signed outbound webhooks and audited replay (AGT-60)
  // ---------------------------------------------------------------------------

  const webhookScopeOf = (scope: Awaited<ReturnType<typeof resolveScope>>) => ({
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    legacyDefault: legacyDefaultAllowed(scope),
  });

  const webhookError = (error: unknown): never => {
    if (error instanceof WebhookError) {
      throw new ApiHttpError(error.status, error.code, error.message, {
        retryable: false,
        details: error.details,
        ...(error.fieldPath ? { fieldPath: error.fieldPath } : {}),
      });
    }
    throw error;
  };

  const requireWebhookManager = (auth: {
    role: "admin" | "user";
    grants?: readonly string[];
  }) => {
    if (auth.role !== "admin" && !grantsSatisfy(auth.grants ?? [], ["webhooks:manage"])) {
      throw new ApiHttpError(403, "FORBIDDEN", "webhook management requires admin or webhooks:manage grant", {
        retryable: false,
      });
    }
  };

  app.post("/v1/webhook-endpoints", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWebhookManager(auth);
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const result = await createWebhookEndpoint(deps.db, secretsKeyFor(deps.config), {
        scope: webhookScopeOf(scope),
        name: typeof body.name === "string" ? body.name : "",
        description: typeof body.description === "string" ? body.description : undefined,
        url: typeof body.url === "string" ? body.url : "",
        allowedHosts: body.allowedHosts,
        eventFilters: body.eventFilters,
        maxAttempts: body.maxAttempts,
        timeoutMs: body.timeoutMs,
        retryBackoffMs: body.retryBackoffMs,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "webhook_endpoint.create", "webhook_endpoint", String(result.endpoint.id), {
        name: body.name,
        eventFilters: body.eventFilters ?? [],
        signingKeyId: result.signingKeyId,
      });
      reply.code(201);
      return result;
    } catch (error) {
      return webhookError(error);
    }
  });

  app.get("/v1/webhook-endpoints", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const endpoints = await listWebhookEndpoints(deps.db, webhookScopeOf(scope));
    return { endpoints, eventTypes: WEBHOOK_EVENT_TYPES };
  });

  app.get("/v1/webhook-endpoints/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      const endpoint = await getWebhookEndpoint(deps.db, webhookScopeOf(scope), id);
      return { endpoint, eventTypes: WEBHOOK_EVENT_TYPES };
    } catch (error) {
      return webhookError(error);
    }
  });

  app.post("/v1/webhook-endpoints/:id/test", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWebhookManager(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const now = typeof body.now === "string" ? new Date(body.now) : new Date();
    try {
      const result = await sendWebhookTestDelivery(
        deps.db,
        secretsKeyFor(deps.config),
        webhookScopeOf(scope),
        id,
        { principalId: auth.principalId, ...(Number.isNaN(now.getTime()) ? {} : { now }) },
      );
      await audit(deps.db, auth, "webhook_endpoint.test", "webhook_endpoint", id, {
        eventId: result.event.id,
      });
      return result;
    } catch (error) {
      return webhookError(error);
    }
  });

  app.post("/v1/webhook-endpoints/:id/rotate-key", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWebhookManager(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const result = await rotateWebhookEndpointKey(
        deps.db,
        secretsKeyFor(deps.config),
        webhookScopeOf(scope),
        id,
        typeof body.graceSeconds === "number" ? { graceSeconds: body.graceSeconds } : {},
      );
      await audit(deps.db, auth, "webhook_endpoint.rotate_key", "webhook_endpoint", id, {
        signingKeyId: result.signingKeyId,
      });
      return result;
    } catch (error) {
      return webhookError(error);
    }
  });

  app.post("/v1/webhook-endpoints/:id/deactivate", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWebhookManager(auth);
    const { id } = request.params as { id: string };
    try {
      const endpoint = await deactivateWebhookEndpoint(deps.db, webhookScopeOf(scope), id);
      await audit(deps.db, auth, "webhook_endpoint.deactivate", "webhook_endpoint", id, {});
      return { endpoint };
    } catch (error) {
      return webhookError(error);
    }
  });

  app.post("/v1/webhook-endpoints/:id/activate", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWebhookManager(auth);
    const { id } = request.params as { id: string };
    try {
      const endpoint = await activateWebhookEndpoint(deps.db, webhookScopeOf(scope), id);
      await audit(deps.db, auth, "webhook_endpoint.activate", "webhook_endpoint", id, {});
      return { endpoint };
    } catch (error) {
      return webhookError(error);
    }
  });

  app.post("/v1/webhook-deliveries/dispatch", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWebhookManager(auth);
    const body = (request.body ?? {}) as Record<string, unknown>;
    let now = new Date();
    if (body.now !== undefined) {
      const parsed = typeof body.now === "string" ? new Date(body.now) : new Date(NaN);
      if (Number.isNaN(parsed.getTime())) {
        throw new ApiHttpError(400, "INVALID_CLOCK", "now must be an ISO timestamp", {
          fieldPath: "now",
          retryable: false,
        });
      }
      now = parsed;
    }
    const result = await dispatchWebhookDeliveries(deps.db, secretsKeyFor(deps.config), {
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      legacyDefault: legacyDefaultAllowed(scope),
      now,
      limit: typeof body.limit === "number" ? body.limit : undefined,
      owner: `api:${deps.config.workerId}`,
    });
    return result;
  });

  app.get("/v1/webhook-deliveries", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const deliveries = await listWebhookDeliveries(deps.db, webhookScopeOf(scope), {
      endpointId: typeof query.endpointId === "string" ? query.endpointId : undefined,
      status: typeof query.status === "string" ? query.status : undefined,
      limit: typeof query.limit === "string" ? Number(query.limit) : undefined,
    });
    return { deliveries };
  });

  app.get("/v1/webhook-deliveries/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      const delivery = await getWebhookDelivery(deps.db, webhookScopeOf(scope), id);
      return { delivery };
    } catch (error) {
      return webhookError(error);
    }
  });

  app.post("/v1/webhook-deliveries/:id/replay", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWebhookManager(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    let now = new Date();
    if (body.now !== undefined) {
      const parsed = typeof body.now === "string" ? new Date(body.now) : new Date(NaN);
      if (Number.isNaN(parsed.getTime())) {
        throw new ApiHttpError(400, "INVALID_CLOCK", "now must be an ISO timestamp", {
          fieldPath: "now",
          retryable: false,
        });
      }
      now = parsed;
    }
    try {
      const result = await replayWebhookDelivery(
        deps.db,
        secretsKeyFor(deps.config),
        webhookScopeOf(scope),
        id,
        { principalId: auth.principalId, now },
      );
      await audit(deps.db, auth, "webhook_delivery.replay", "webhook_delivery", id, {
        eventId: result.delivery.eventId,
        attempts: result.delivery.attempts,
        replayCount: result.delivery.replayCount,
      });
      return result;
    } catch (error) {
      return webhookError(error);
    }
  });

  // ---------------------------------------------------------------------------
  // Redacted run timelines and controlled reconciliation (AGT-48)
  // ---------------------------------------------------------------------------

  const timelineScopeOf = (scope: Awaited<ReturnType<typeof resolveScope>>) => ({
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    legacyDefault: legacyDefaultAllowed(scope),
  });

  const timelineViewerOf = (auth: {
    principalId: string;
    role: "admin" | "user";
    grants?: readonly string[];
  }) => ({
    principalId: auth.principalId,
    role: auth.role,
    grants: auth.grants ?? [],
  });

  const assertTimelineRunOwned = async (auth: AuthContext, runId: string): Promise<void> => {
    const runRow = await deps.db.one<{ id: string }>(
      `select id from runs where id = $1 and tenant_id = $2`,
      [runId, auth.tenantId],
    );
    if (!runRow) return;
    if (!(await resolveOwnedRun(auth, runId, { allowAdminRead: true }))) {
      throw new ApiHttpError(404, "NOT_FOUND", "run not found", { retryable: false });
    }
  };

  const timelineError = (error: unknown): never => {
    if (error instanceof TimelineNotFoundError) {
      throw new ApiHttpError(404, "NOT_FOUND", error.message, { retryable: false });
    }
    throw error;
  };

  const streamRunTimelineSse = async (
    request: FastifyRequest,
    reply: FastifyReply,
    scope: Awaited<ReturnType<typeof resolveScope>>,
    viewer: ReturnType<typeof timelineViewerOf>,
    id: string,
    options: { reauthorize?: () => Promise<boolean> } = {},
  ) => {
    let initial: Record<string, unknown>;
    try {
      initial = await buildRunTimeline(deps.db, timelineScopeOf(scope), viewer, id);
    } catch (error) {
      return timelineError(error);
    }
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...sseCorsHeaders(request),
    });
    reply.raw.write("retry: 1000\n\n");
    metrics.sseConnections += 1;
    let closed = false;
    const sent = new Set<string>();
    const query = request.query as { after?: string };
    const cursor =
      typeof request.headers["last-event-id"] === "string" && request.headers["last-event-id"]
        ? request.headers["last-event-id"]
        : typeof query.after === "string" && query.after
          ? query.after
          : null;
    const initialEntries = (Array.isArray(initial.entries) ? initial.entries : []) as TimelineEntry[];
    if (cursor) {
      const cursorIndex = initialEntries.findIndex((entry) => entry.id === cursor);
      if (cursorIndex >= 0) {
        for (const entry of initialEntries.slice(0, cursorIndex + 1)) sent.add(entry.id);
      }
    }
    const emit = (entry: TimelineEntry) => {
      if (closed || sent.has(entry.id)) return;
      sent.add(entry.id);
      const safeId = String(entry.id).replace(/[\r\n]/g, "");
      reply.raw.write(`id: ${safeId}\nevent: timeline\ndata: ${JSON.stringify(entry)}\n\n`);
    };
    for (const entry of timelineEntriesAfterCursor(initialEntries, cursor)) emit(entry);
    const close = () => {
      if (closed) return;
      closed = true;
      metrics.sseConnections = Math.max(0, metrics.sseConnections - 1);
      clearInterval(timer);
      clearInterval(heartbeat);
      if (!reply.raw.writableEnded) reply.raw.end();
    };
    const send = async () => {
      if (closed) return;
      if (options.reauthorize && !(await options.reauthorize())) {
        close();
        return;
      }
      try {
        const timeline = await buildRunTimeline(deps.db, timelineScopeOf(scope), viewer, id);
        const entries = (Array.isArray(timeline.entries) ? timeline.entries : []) as TimelineEntry[];
        for (const entry of entries) emit(entry);
      } catch {
        close();
      }
    };
    const timer = setInterval(() => { void send(); }, 300);
    const heartbeat = setInterval(() => { if (!closed) reply.raw.write(": ping\n\n"); }, 15000);
    request.raw.on("close", () => close());
    return reply;
  };

  app.get("/v1/run-timelines/lookup", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "runs:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const requestId = typeof query.requestId === "string" ? query.requestId.trim() : "";
    if (!requestId) {
      throw new ApiHttpError(400, "REQUEST_ID_REQUIRED", "requestId is required", {
        fieldPath: "requestId",
        retryable: false,
      });
    }
    const matchingRuns = await deps.db.query<{ id: string }>(
      `select id from runs where tenant_id = $1 and request_id = $2`,
      [auth.tenantId, requestId],
    );
    for (const run of matchingRuns) await assertTimelineRunOwned(auth, run.id);
    return lookupRunTimeline(deps.db, timelineScopeOf(scope), requestId);
  });

  app.get("/v1/run-timelines/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "runs:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      await assertTimelineRunOwned(auth, id);
      const timeline = await buildRunTimeline(
        deps.db,
        timelineScopeOf(scope),
        timelineViewerOf(auth),
        id,
      );
      return { timeline };
    } catch (error) {
      return timelineError(error);
    }
  });

  app.get("/v1/run-timelines/:id/export", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "runs:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      await assertTimelineRunOwned(auth, id);
      const exported = await exportRunTimeline(
        deps.db,
        timelineScopeOf(scope),
        timelineViewerOf(auth),
        id,
      );
      await audit(deps.db, auth, "run_timeline.export", "run_timeline", id, {
        format: "redacted-run-timeline-v1",
      });
      reply.header("content-disposition", `attachment; filename="run-timeline-${id}.json"`);
      return exported;
    } catch (error) {
      return timelineError(error);
    }
  });

  app.get("/v1/run-timelines/:id/stream", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "runs:read", requestedScope(request));
    const { id } = request.params as { id: string };
    try {
      await assertTimelineRunOwned(auth, id);
    } catch (error) {
      return timelineError(error);
    }
    return streamRunTimelineSse(request, reply, scope, timelineViewerOf(auth), id, {
      reauthorize: async () => {
        if (auth.paired && !(await pairedReauthorize(deps.db, auth))) return false;
        try {
          await assertTimelineRunOwned(auth, id);
          return true;
        } catch {
          return false;
        }
      },
    });
  });

  app.post("/v1/agents/:id/activate", async (request, reply) => {
    const auth = request.auth!;
    let scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      versionId?: unknown;
      planDigest?: unknown;
      expectedPointerRevision?: unknown;
      sourcePackageRef?: unknown;
      name?: unknown;
    };
    const versionId = typeof body.versionId === "string" && body.versionId ? body.versionId : null;
    if (!versionId) {
      throw new ApiHttpError(400, "INVALID_ACTIVATION", "versionId is required", { fieldPath: "versionId", retryable: false });
    }
    const agentBase = await deps.db.one<WorkspaceAgentBaseRow>(
      `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
              created_via, created_at, updated_at
       from agents where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (agentBase?.lifecycle_mode && scope.via === "member") {
      const resolved = await resolveWorkspaceAgentScope(auth, agentBase);
      assertWorkspaceAction(resolved.permissions, "deploy");
      scope = resolved.scope;
    }
    requireDeployAuthority(auth, scope);
    const agent = await deps.db.one<{ id: string; name: string; tenant_id: string; project_id: string | null; environment_id: string | null }>(
      `select id, name, tenant_id, project_id, environment_id from agents where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (!agent || !resourceInScope(agent, scope)) {
      throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
    }
    const version = await deps.db.one<{ id: string; agent_id: string; config: AgentVersionConfig }>(
      `select id, agent_id, config from agent_versions where id = $1`,
      [versionId],
    );
    if (!version || version.agent_id !== id) {
      throw new ApiHttpError(400, "AGENT_VERSION_MISMATCH", "versionId does not belong to this agent; traffic is unchanged", {
        fieldPath: "versionId",
        retryable: false,
      });
    }
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: `POST /v1/agents/${id}/activate`,
      payload: {
        versionId,
        planDigest: typeof body.planDigest === "string" ? body.planDigest : null,
        expectedPointerRevision: typeof body.expectedPointerRevision === "number" ? body.expectedPointerRevision : null,
        sourcePackageRef: typeof body.sourcePackageRef === "string" ? body.sourcePackageRef : null,
      },
      run: async (client) => {
        await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [
          `activation:${scope.tenantId}:${id}:${scope.projectId ?? ""}:${scope.environmentId ?? ""}`,
        ]);
        const current = await client.query<Record<string, unknown>>(
          `select * from environment_pointers
           where tenant_id = $1 and agent_id = $2 and coalesce(project_id, '') = $3 and coalesce(environment_id, '') = $4
           for update`,
          [scope.tenantId, id, scope.projectId ?? "", scope.environmentId ?? ""],
        );
        const pointer = current.rows[0];
        const currentRevision = pointer ? Number(pointer.revision) : 0;
        if (typeof body.expectedPointerRevision === "number" && body.expectedPointerRevision !== currentRevision) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "environment pointer changed concurrently; reload and retry", {
            retryable: true,
            details: { currentRevision },
          });
        }
        const { blockers, planDigest, definitionDigest } = await activationPreflight(scope, auth, agent, versionId, version.config);
        if (blockers.length > 0) {
          throw new ApiHttpError(409, "ACTIVATION_BLOCKED", "activation prerequisites are not ready; traffic is unchanged", {
            retryable: false,
            details: { blockers },
          });
        }
        if (typeof body.planDigest === "string" && body.planDigest !== planDigest) {
          throw new ApiHttpError(409, "STALE_PLAN", "the reviewed plan no longer matches this destination; traffic is unchanged", {
            retryable: true,
            details: { expectedPlanDigest: body.planDigest, actualPlanDigest: planDigest },
          });
        }
        const versionedGate = await evaluateDeploymentGate(client as never, {
          scope: catalogScopeOf(scope),
          agent: { id, name: agent.name },
          versionId,
          definitionDigest,
          action: "activate",
          bindingSnapshot: activationBindingSnapshot(scope, id, versionId, definitionDigest),
          persistDecision: true,
          actor: { tenantId: auth.tenantId, principalId: auth.principalId },
          pointerRevision: currentRevision,
        });
        if (versionedGate.gated && !versionedGate.allowed) {
          throw new ApiHttpError(409, "EVIDENCE_REQUIRED", "deployment gate policy is not satisfied; traffic is unchanged", {
            retryable: false,
            details: { gate: versionedGate },
          });
        }
        if (!versionedGate.gated) {
          const gateError = await evidenceGate(client, scope, id, definitionDigest);
          if (gateError) throw gateError;
        }
        const sourcePackageRef = typeof body.sourcePackageRef === "string" ? body.sourcePackageRef : null;
        const existingDeployment = await client.query<{ id: string }>(
          `select id from deployments
           where agent_id = $1 and version_id = $2 and tenant_id = $3
             and coalesce(project_id, '') = $4 and coalesce(environment_id, '') = $5
           order by created_at desc limit 1`,
          [id, versionId, scope.tenantId, scope.projectId ?? "", scope.environmentId ?? ""],
        );
        let deploymentId = existingDeployment.rows[0]?.id;
        if (!deploymentId) {
          deploymentId = randomUUID();
          await client.query(
            `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id, source_package_ref, plan_digest)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              deploymentId,
              scope.tenantId,
              id,
              versionId,
              typeof body.name === "string" && body.name.trim() ? body.name.trim() : "default",
              scope.projectId,
              scope.environmentId,
              sourcePackageRef,
              planDigest,
            ],
          );
          await client.query(
            `insert into ownership_links(
               resource_type, resource_id, owning_tenant_id, project_id, environment_id,
               created_by_tenant_id, created_by_principal_id
             ) values ('deployment', $1, $2, $3, $4, $5, $6)
             on conflict (resource_type, resource_id) do nothing`,
            [deploymentId, scope.tenantId, scope.projectId, scope.environmentId, auth.tenantId, auth.principalId],
          );
        }
        if (pointer && String(pointer.deployment_id) === deploymentId) {
          return {
            status: 200,
            resourceId: deploymentId,
            body: { pointer: serializePointer(pointer), previousDeploymentId: null, planDigest, deduplicated: true },
          };
        }
        const previousDeploymentId = pointer ? String(pointer.deployment_id) : null;
        const nextRevision = currentRevision + 1;
        let nextPointer: Record<string, unknown>;
        if (pointer) {
          const updated = await client.query<Record<string, unknown>>(
            `update environment_pointers set deployment_id = $2, revision = $3, updated_by_principal_id = $4, updated_at = now()
             where id = $1 and revision = $5 returning *`,
            [pointer.id, deploymentId, nextRevision, auth.principalId, currentRevision],
          );
          if (!updated.rows.length) {
            throw new ApiHttpError(409, "REVISION_CONFLICT", "environment pointer changed concurrently; reload and retry", { retryable: true });
          }
          nextPointer = updated.rows[0]!;
        } else {
          const inserted = await client.query<Record<string, unknown>>(
            `insert into environment_pointers(
               id, tenant_id, project_id, environment_id, agent_id, deployment_id, revision, updated_by_principal_id
             ) values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
            [randomUUID(), scope.tenantId, scope.projectId, scope.environmentId, id, deploymentId, nextRevision, auth.principalId],
          );
          nextPointer = inserted.rows[0]!;
        }
        await client.query(
          `insert into deployment_history(
             id, tenant_id, agent_id, deployment_id, previous_deployment_id, action,
             pointer_revision, source_package_ref, plan_digest, created_by_principal_id
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            randomUUID(),
            scope.tenantId,
            id,
            deploymentId,
            previousDeploymentId,
            previousDeploymentId ? "promoted" : "activated",
            nextRevision,
            sourcePackageRef,
            planDigest,
            auth.principalId,
          ],
        );
        await auditScoped(client, auth, scope, "agent.activate", "agent", id, {
          deploymentId,
          versionId,
          pointerRevision: nextRevision,
          previousDeploymentId,
        });
        return {
          status: 201,
          resourceId: deploymentId,
          body: { pointer: serializePointer(nextPointer), previousDeploymentId, planDigest, deduplicated: false },
        };
      },
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.post("/v1/agents/:id/rollback", async (request, reply) => {
    const auth = request.auth!;
    let scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { toVersionId?: unknown; toDeploymentId?: unknown; expectedPointerRevision?: unknown };
    const agentBase = await deps.db.one<WorkspaceAgentBaseRow>(
      `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
              created_via, created_at, updated_at
       from agents where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (agentBase?.lifecycle_mode && scope.via === "member") {
      const resolved = await resolveWorkspaceAgentScope(auth, agentBase);
      assertWorkspaceAction(resolved.permissions, "deploy");
      scope = resolved.scope;
    }
    requireDeployAuthority(auth, scope);
    const agent = await deps.db.one<{ id: string; name: string; tenant_id: string; project_id: string | null; environment_id: string | null }>(
      `select id, name, tenant_id, project_id, environment_id from agents where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (!agent || !resourceInScope(agent, scope)) {
      throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
    }
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: `POST /v1/agents/${id}/rollback`,
      payload: {
        toVersionId: typeof body.toVersionId === "string" ? body.toVersionId : null,
        toDeploymentId: typeof body.toDeploymentId === "string" ? body.toDeploymentId : null,
        expectedPointerRevision: typeof body.expectedPointerRevision === "number" ? body.expectedPointerRevision : null,
      },
      run: async (client) => {
        await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [
          `activation:${scope.tenantId}:${id}:${scope.projectId ?? ""}:${scope.environmentId ?? ""}`,
        ]);
        const current = await client.query<Record<string, unknown>>(
          `select * from environment_pointers
           where tenant_id = $1 and agent_id = $2 and coalesce(project_id, '') = $3 and coalesce(environment_id, '') = $4
           for update`,
          [scope.tenantId, id, scope.projectId ?? "", scope.environmentId ?? ""],
        );
        const pointer = current.rows[0];
        if (!pointer) {
          throw new ApiHttpError(409, "NO_ACTIVE_DEPLOYMENT", "no active deployment to roll back from", { retryable: false });
        }
        const currentRevision = Number(pointer.revision);
        if (typeof body.expectedPointerRevision === "number" && body.expectedPointerRevision !== currentRevision) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "environment pointer changed concurrently; reload and retry", {
            retryable: true,
            details: { currentRevision },
          });
        }
        let target: { id: string; version_id: string } | undefined;
        if (typeof body.toDeploymentId === "string" && body.toDeploymentId) {
          target = (await client.query<{ id: string; version_id: string }>(
            `select id, version_id from deployments where id = $1 and agent_id = $2 and tenant_id = $3`,
            [body.toDeploymentId, id, scope.tenantId],
          )).rows[0];
        } else if (typeof body.toVersionId === "string" && body.toVersionId) {
          target = (await client.query<{ id: string; version_id: string }>(
            `select id, version_id from deployments where version_id = $1 and agent_id = $2 and tenant_id = $3
             order by created_at desc limit 1`,
            [body.toVersionId, id, scope.tenantId],
          )).rows[0];
        } else {
          const history = await client.query<{ deployment_id: string }>(
            `select deployment_id from deployment_history
             where agent_id = $1 and tenant_id = $2 and deployment_id <> $3
             order by created_at desc limit 1`,
            [id, scope.tenantId, String(pointer.deployment_id)],
          );
          const previousId = history.rows[0]?.deployment_id;
          target = previousId
            ? (await client.query<{ id: string; version_id: string }>(
                `select id, version_id from deployments where id = $1 and agent_id = $2 and tenant_id = $3`,
                [previousId, id, scope.tenantId],
              )).rows[0]
            : undefined;
        }
        if (!target) {
          throw new ApiHttpError(400, "INVALID_ROLLBACK_TARGET", "no valid rollback target deployment for this agent", { retryable: false });
        }
        const version = await deps.db.one<{ config: AgentVersionConfig }>(
          `select config from agent_versions where id = $1`,
          [target.version_id],
        );
        if (!version) {
          throw new ApiHttpError(409, "ACTIVATION_BLOCKED", "rollback target version no longer exists; traffic is unchanged", { retryable: false });
        }
        const { blockers, planDigest, definitionDigest } = await activationPreflight(scope, auth, agent, target.version_id, version.config);
        if (blockers.length > 0) {
          throw new ApiHttpError(409, "ACTIVATION_BLOCKED", "rollback target prerequisites are not ready; traffic is unchanged", {
            retryable: false,
            details: { blockers },
          });
        }
        const versionedRollbackGate = await evaluateDeploymentGate(client as never, {
          scope: catalogScopeOf(scope),
          agent: { id, name: agent.name },
          versionId: target.version_id,
          definitionDigest,
          action: "rollback",
          bindingSnapshot: activationBindingSnapshot(scope, id, target.version_id, definitionDigest),
          persistDecision: true,
          actor: { tenantId: auth.tenantId, principalId: auth.principalId },
          pointerRevision: currentRevision,
          deploymentId: target.id,
        });
        if (versionedRollbackGate.gated && !versionedRollbackGate.allowed) {
          throw new ApiHttpError(409, "EVIDENCE_REQUIRED", "rollback gate policy is not satisfied; traffic is unchanged", {
            retryable: false,
            details: { gate: versionedRollbackGate },
          });
        }
        if (!versionedRollbackGate.gated) {
          const rollbackGate = await evidenceGate(client, scope, id, definitionDigest);
          if (rollbackGate) throw rollbackGate;
        }
        const previousDeploymentId = String(pointer.deployment_id);
        const nextRevision = currentRevision + 1;
        const updated = await client.query<Record<string, unknown>>(
          `update environment_pointers set deployment_id = $2, revision = $3, updated_by_principal_id = $4, updated_at = now()
           where id = $1 and revision = $5 returning *`,
          [pointer.id, target.id, nextRevision, auth.principalId, currentRevision],
        );
        if (!updated.rows.length) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "environment pointer changed concurrently; reload and retry", { retryable: true });
        }
        await client.query(
          `insert into deployment_history(
             id, tenant_id, agent_id, deployment_id, previous_deployment_id, action,
             pointer_revision, source_package_ref, plan_digest, created_by_principal_id
           ) values ($1, $2, $3, $4, $5, 'rolled_back', $6, null, $7, $8)`,
          [randomUUID(), scope.tenantId, id, target.id, previousDeploymentId, nextRevision, planDigest, auth.principalId],
        );
        await auditScoped(client, auth, scope, "agent.rollback", "agent", id, {
          deploymentId: target.id,
          previousDeploymentId,
          pointerRevision: nextRevision,
        });
        return {
          status: 200,
          resourceId: target.id,
          body: { pointer: serializePointer(updated.rows[0]!), previousDeploymentId, planDigest, deduplicated: false },
        };
      },
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.get("/v1/agents/:id/activation", async (request, reply) => {
    const auth = request.auth!;
    let scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const agentBase = await deps.db.one<WorkspaceAgentBaseRow>(
      `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
              created_via, created_at, updated_at
       from agents where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (agentBase?.lifecycle_mode && scope.via === "member") {
      const resolved = await resolveWorkspaceAgentScope(auth, agentBase);
      assertWorkspaceAction(resolved.permissions, "read");
      scope = resolved.scope;
    }
    const agent = await deps.db.one<{ id: string; tenant_id: string; project_id: string | null; environment_id: string | null }>(
      `select id, tenant_id, project_id, environment_id from agents where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (!agent || !resourceInScope(agent, scope)) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent not found" } };
    }
    const pointer = await deps.db.one<Record<string, unknown>>(
      `select * from environment_pointers
       where tenant_id = $1 and agent_id = $2 and coalesce(project_id, '') = $3 and coalesce(environment_id, '') = $4`,
      [scope.tenantId, id, scope.projectId ?? "", scope.environmentId ?? ""],
    );
    const history = await deps.db.query<Record<string, unknown>>(
      `select * from deployment_history where agent_id = $1 and tenant_id = $2 order by created_at desc limit 50`,
      [id, scope.tenantId],
    );
    let paused = false;
    if (pointer) {
      const deployment = await deps.db.one<{ paused: boolean }>(`select paused from deployments where id = $1`, [
        pointer.deployment_id,
      ]);
      paused = deployment?.paused === true;
    }
    return { pointer: serializePointer(pointer), paused, history: history.map(serializeHistory) };
  });

  app.post("/v1/deployments/:id/pause", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireDeployAuthority(auth, scope);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { reason?: unknown };
    const deployment = await deps.db.one<{ id: string; agent_id: string; paused: boolean }>(
      `select d.id, d.agent_id, d.paused from deployments d
       where d.id = $1 and ${scopeFilterSql(scope, "d", { tenant: 2, project: 3, environment: 4, legacyDefault: 5 })}`,
      [id, scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope)],
    );
    if (!deployment) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "deployment not found" } };
    }
    if (!deployment.paused) {
      await deps.db.query(
        `update deployments set paused = true, paused_at = now(), pause_reason = $2 where id = $1`,
        [id, typeof body.reason === "string" ? body.reason.slice(0, 500) : null],
      );
      const pointer = await deps.db.one<{ revision: number }>(
        `select revision from environment_pointers where deployment_id = $1 and tenant_id = $2 limit 1`,
        [id, scope.tenantId],
      );
      await deps.db.query(
        `insert into deployment_history(
           id, tenant_id, agent_id, deployment_id, previous_deployment_id, action,
           pointer_revision, created_by_principal_id
         ) values ($1, $2, $3, $4, null, 'paused', $5, $6)`,
        [randomUUID(), scope.tenantId, deployment.agent_id, id, pointer?.revision ?? null, auth.principalId],
      );
      await auditScoped(deps.db, auth, scope, "deployment.pause", "deployment", id, { agentId: deployment.agent_id });
    }
    return { deploymentId: id, paused: true };
  });

  app.post("/v1/deployments/:id/resume", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireDeployAuthority(auth, scope);
    const { id } = request.params as { id: string };
    const deployment = await deps.db.one<{ id: string; agent_id: string; paused: boolean }>(
      `select d.id, d.agent_id, d.paused from deployments d
       where d.id = $1 and ${scopeFilterSql(scope, "d", { tenant: 2, project: 3, environment: 4, legacyDefault: 5 })}`,
      [id, scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope)],
    );
    if (!deployment) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "deployment not found" } };
    }
    if (deployment.paused) {
      await deps.db.query(`update deployments set paused = false, paused_at = null, pause_reason = null where id = $1`, [id]);
      const pointer = await deps.db.one<{ revision: number }>(
        `select revision from environment_pointers where deployment_id = $1 and tenant_id = $2 limit 1`,
        [id, scope.tenantId],
      );
      await deps.db.query(
        `insert into deployment_history(
           id, tenant_id, agent_id, deployment_id, previous_deployment_id, action,
           pointer_revision, created_by_principal_id
         ) values ($1, $2, $3, $4, null, 'resumed', $5, $6)`,
        [randomUUID(), scope.tenantId, deployment.agent_id, id, pointer?.revision ?? null, auth.principalId],
      );
      await auditScoped(deps.db, auth, scope, "deployment.resume", "deployment", id, { agentId: deployment.agent_id });
    }
    return { deploymentId: id, paused: false };
  });

  // ---------------------------------------------------------------------------
  // Agent workspace API: optional project groups, draft/live lifecycle and
  // unified deploy. Legacy scoped routes remain a bounded compatibility path.
  // ---------------------------------------------------------------------------

  async function resolveWorkspaceCreateProject(
    auth: AuthContext,
    requestedProjectId: string | undefined,
    requestedWorkspaceTenantId: string | undefined,
  ): Promise<string | null> {
    if (!workspacePermissions(auth).author) workspaceActionDenied("author");
    if (requestedWorkspaceTenantId && requestedWorkspaceTenantId !== auth.tenantId) {
      throw new ApiHttpError(403, "FORBIDDEN", "creating agents in another workspace is not supported", {
        retryable: false,
      });
    }
    if (auth.restrictedProjectId) {
      if (requestedProjectId && requestedProjectId !== auth.restrictedProjectId) {
        throw new ApiHttpError(403, "KEY_PROJECT_RESTRICTED", "API key is restricted to another group", {
          fieldPath: "projectId",
          retryable: false,
        });
      }
      const project = await deps.db.one<{ id: string }>(
        `select id from projects where id = $1 and tenant_id = $2 and archived_at is null`,
        [auth.restrictedProjectId, auth.tenantId],
      );
      if (!project) {
        throw new ApiHttpError(403, "KEY_PROJECT_RESTRICTED", "API key is restricted to a group that is not available", {
          retryable: false,
        });
      }
      return project.id;
    }
    if (!requestedProjectId) return null;
    const project = await deps.db.one<{ id: string; is_default: boolean }>(
      `select id, is_default from projects where id = $1 and tenant_id = $2 and archived_at is null`,
      [requestedProjectId, auth.tenantId],
    );
    if (!project) {
      throw new ApiHttpError(404, "NOT_FOUND", "project not found", { retryable: false });
    }
    return project.is_default ? null : project.id;
  }

  async function buildWorkspaceCreateScope(
    client: PoolClient,
    auth: AuthContext,
    targetProjectId: string | null,
  ): Promise<{
    scope: ResolvedScope;
    agentProjectId: string | null;
    agentEnvironmentId: string | null;
  }> {
    if (targetProjectId) {
      const projectRow = await client.query<{
        id: string;
        name: string;
        is_default: boolean;
        archived_at: Date | null;
      }>(
        `select id, name, is_default, archived_at from projects where id = $1 and tenant_id = $2`,
        [targetProjectId, auth.tenantId],
      );
      const project = projectRow.rows[0];
      if (!project || project.archived_at) {
        throw new ApiHttpError(404, "NOT_FOUND", "project not found", { retryable: false });
      }
      const environment = await ensureProjectEnvironment(client, auth.tenantId, project.id);
      return {
        agentProjectId: project.id,
        agentEnvironmentId: environment.id,
        scope: {
          tenantId: auth.tenantId,
          projectId: project.id,
          environmentId: environment.id,
          projectName: project.name,
          environmentName: environment.name,
          isDefaultProject: project.is_default,
          isDefaultEnvironment: environment.isDefault,
          isProduction: environment.isProduction,
          via: "member",
          grantIds: [],
          grantPermissions: [],
          actorTenantId: auth.tenantId,
          actorPrincipalId: auth.principalId,
        },
      };
    }
    const defaults = await ensureDefaultScope(client, auth.tenantId);
    const info = await client.query<{
      project_name: string;
      project_default: boolean;
      environment_name: string;
      environment_default: boolean;
      environment_production: boolean;
    }>(
      `select p.name as project_name, p.is_default as project_default,
              e.name as environment_name, e.is_default as environment_default,
              e.is_production as environment_production
       from projects p join environments e on e.project_id = p.id and e.tenant_id = p.tenant_id
       where p.id = $1 and e.id = $2 and p.tenant_id = $3`,
      [defaults.projectId, defaults.environmentId, auth.tenantId],
    );
    const row = info.rows[0];
    return {
      agentProjectId: null,
      agentEnvironmentId: null,
      scope: {
        tenantId: auth.tenantId,
        projectId: defaults.projectId,
        environmentId: defaults.environmentId,
        projectName: row?.project_name ?? "Default project",
        environmentName: row?.environment_name ?? "Default environment",
        isDefaultProject: row?.project_default ?? true,
        isDefaultEnvironment: row?.environment_default ?? true,
        isProduction: row?.environment_production ?? false,
        via: "member",
        grantIds: [],
        grantPermissions: [],
        actorTenantId: auth.tenantId,
        actorPrincipalId: auth.principalId,
      },
    };
  }

  app.post("/v1/workspace/agents", async (request, reply) => {
    const auth = request.auth!;
    const body = (request.body ?? {}) as {
      name?: unknown;
      config?: unknown;
      projectId?: unknown;
      workspaceTenantId?: unknown;
    };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 200) {
      throw new ApiHttpError(400, "INVALID_AGENT", "name is required and must be at most 200 characters", {
        fieldPath: "name",
        retryable: false,
      });
    }
    const parsed = agentConfigSchema.safeParse(body.config);
    if (!parsed.success) {
      throw new ApiHttpError(400, "INVALID_AGENT", parsed.error.issues.map((issue) => issue.message).join("; "), {
        fieldPath: "config",
        retryable: false,
      });
    }
    const config = await validateAgentModelBinding(
      executorFor(deps.db),
      auth.tenantId,
      parsed.data as AgentVersionConfig,
      { requireActive: true, autoBind: deps.config.model.mode !== "deterministic" },
    );
    const requested = requestedScope(request);
    const requestedProjectId = requested.projectId;
    const requestedWorkspaceTenantId =
      requested.workspaceTenantId ??
      (typeof body.workspaceTenantId === "string" && body.workspaceTenantId.trim()
        ? body.workspaceTenantId.trim()
        : undefined);
    const targetProjectId = await resolveWorkspaceCreateProject(
      auth,
      requestedProjectId,
      requestedWorkspaceTenantId,
    );
    try {
      await checkQuota(deps.db, auth.tenantId, "agents");
    } catch (error) {
      if (error instanceof QuotaExceededError) return quotaRejected(reply, error);
      throw error;
    }
    const agentId = randomUUID();
    const versionId = randomUUID();
    const draftId = randomUUID();
    const createdVia = safeWorkspaceAttribution(auth.keyLabel);
    let createdProjectId: string | null = null;
    let createdScope: ResolvedScope | undefined;
    try {
      await deps.db.tx(async (client) => {
        const target = await buildWorkspaceCreateScope(client, auth, targetProjectId);
        createdProjectId = target.agentProjectId;
        createdScope = target.scope;
        await client.query(
          `insert into agents(
             id, tenant_id, name, project_id, environment_id, lifecycle_mode, created_via
           ) values ($1, $2, $3, $4, $5, true, $6)`,
          [agentId, auth.tenantId, name, target.agentProjectId, target.agentEnvironmentId, createdVia],
        );
        await client.query(
          `insert into ownership_links(
             resource_type, resource_id, owning_tenant_id, project_id, environment_id,
             created_by_tenant_id, created_by_principal_id, created_via
           ) values ('agent', $1, $2, $3, $4, $5, $6, $7)`,
          [
            agentId,
            auth.tenantId,
            target.agentProjectId,
            target.agentEnvironmentId,
            auth.tenantId,
            auth.principalId,
            createdVia,
          ],
        );
        await client.query(
          `insert into agent_versions(id, agent_id, version, config, config_hash, published)
           values ($1, $2, 1, $3::jsonb, $4, true)`,
          [versionId, agentId, JSON.stringify(config), hashConfig(config)],
        );
        const { bindInlineToolsWithClient, bindToolsWithClient } = await import("../../../packages/core/src/app-bind.js");
        await bindToolsWithClient(client, auth.tenantId, versionId, config);
        await bindInlineToolsWithClient(client, auth.tenantId, versionId, config);
        await client.query(
          `update agent_drafts set lifecycle_current = false
           where tenant_id = $1 and agent_id = $2 and lifecycle_current = true and archived_at is null`,
          [auth.tenantId, agentId],
        );
        await client.query(
          `insert into agent_drafts(
             id, tenant_id, agent_id, project_id, environment_id, name, config, config_hash,
             base_version_id, base_version, created_by_principal_id, lifecycle_current
           ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, 1, $10, true)
           returning *`,
          [
            draftId,
            auth.tenantId,
            agentId,
            target.agentProjectId,
            target.agentEnvironmentId,
            name,
            JSON.stringify(config),
            hashConfig(config),
            versionId,
            auth.principalId,
          ],
        );
        await auditScoped(client, auth, target.scope, "agent.create", "agent", agentId, {
          versionId,
          draftId,
          projectId: target.agentProjectId,
          lifecycle: true,
        });
      });
    } catch (error) {
      if (error instanceof ApiHttpError) throw error;
      throw new ApiHttpError(
        400,
        "INVALID_TOOL_REFERENCE",
        error instanceof Error ? error.message : String(error),
        { retryable: false },
      );
    }
    const detail = await serializeWorkspaceAgentDetail({
      agent: {
        id: agentId,
        tenant_id: auth.tenantId,
        name,
        project_id: createdProjectId,
        environment_id: null,
        lifecycle_mode: true,
        created_via: createdVia,
        created_at: new Date(),
        updated_at: new Date(),
      },
      scope: createdScope!,
      permissions: workspacePermissions(auth),
    });
    reply.code(201);
    return {
      ...detail.agent,
      agentId,
      id: agentId,
      versionId,
      version: 1,
      draftId,
      draftRevision: 1,
      agent: detail.agent,
    };
  });

  app.get("/v1/workspace/agents", async (request) => {
    const auth = request.auth!;
    const query = (request.query ?? {}) as Record<string, unknown>;
    const { limit, cursor } = parsePagination(query, { defaultLimit: 50, maxLimit: 200 });
    const workspaceFilter = typeof query.workspaceTenantId === "string" && query.workspaceTenantId
      ? query.workspaceTenantId
      : auth.tenantId;
    const isMemberWorkspace = workspaceFilter === auth.tenantId;
    if (isMemberWorkspace && !workspacePermissions(auth).read) {
      throw new ApiHttpError(403, "FORBIDDEN", "agents:read grant is required to list agents", {
        retryable: false,
      });
    }
    const operatorGrants = isMemberWorkspace ? [] : await activeOperatorGrants(deps.db, auth, "agents:read");
    if (!isMemberWorkspace && operatorGrants.filter((grant) => grant.workspace_tenant_id === workspaceFilter).length === 0) {
      throw new ApiHttpError(404, "NOT_FOUND", "workspace not found", { retryable: false });
    }
    const grantIds = operatorGrants
      .filter((grant) => grant.workspace_tenant_id === workspaceFilter)
      .map((grant) => grant.id);
    const rawProjectFilter = typeof query.projectId === "string" && query.projectId.trim()
      ? query.projectId.trim()
      : undefined;
    const ungroupedFilter =
      query.ungrouped === "true" || query.ungrouped === "1" || rawProjectFilter === "ungrouped" || rawProjectFilter === "none";
    const projectFilter = ungroupedFilter ? undefined : rawProjectFilter;
    if (projectFilter) {
      if (isMemberWorkspace) {
        if (auth.restrictedProjectId && projectFilter !== auth.restrictedProjectId) {
          throw new ApiHttpError(403, "KEY_PROJECT_RESTRICTED", "API key is restricted to another group", {
            fieldPath: "projectId",
            retryable: false,
          });
        }
        const project = await deps.db.one<{ id: string }>(
          `select id from projects where id = $1 and tenant_id = $2 and archived_at is null`,
          [projectFilter, auth.tenantId],
        );
        if (!project) throw new ApiHttpError(404, "NOT_FOUND", "project not found", { retryable: false });
      } else {
        const covered = operatorGrants.some(
          (grant) =>
            grant.workspace_tenant_id === workspaceFilter &&
            (grant.project_id === null || grant.project_id === projectFilter),
        );
        if (!covered) throw new ApiHttpError(404, "NOT_FOUND", "project not found", { retryable: false });
      }
    }
    const q = typeof query.q === "string" ? query.q.trim().slice(0, 200) : "";
    const stateFilterRaw = typeof query.state === "string"
      ? query.state
      : typeof query.status === "string"
        ? query.status
        : "";
    const stateFilter = ["draft_only", "live", "no_changes", "pending_changes", "paused"].includes(stateFilterRaw)
      ? stateFilterRaw
      : null;
    const params: unknown[] = [];
    const add = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    const visibility: string[] = [`a.tenant_id = ${add(workspaceFilter)}`];
    if (isMemberWorkspace) {
      if (auth.restrictedProjectId) {
        visibility.push(`a.project_id = ${add(auth.restrictedProjectId)}`);
      } else {
        visibility.push(`(a.project_id is null or a.project_is_default = true or a.project_archived_at is null)`);
      }
    } else {
      const gid = add(grantIds);
      visibility.push(`(
        (a.project_id is null and a.project_is_default = true and exists (
          select 1 from operator_grants g
          where g.id = any(${gid}::text[]) and g.workspace_tenant_id = a.tenant_id
            and g.project_id is null and g.environment_id is null
        ))
        or (a.project_id is not null and exists (
          select 1 from operator_grants g
          where g.id = any(${gid}::text[]) and g.workspace_tenant_id = a.tenant_id
            and (g.project_id is null or g.project_id = a.project_id)
            and (g.environment_id is null or g.environment_id = a.environment_id)
        ))
      )`);
    }
    const searchConditions = [...visibility];
    if (q) {
      const escaped = q.replace(/[\\%_]/g, "\\$&");
      const pattern = add(`%${escaped}%`);
      searchConditions.push(
        `(a.name ilike ${pattern} escape '\\' or coalesce(a.latest_version_config->'role'->>'description', '') ilike ${pattern} escape '\\')`,
      );
    }
    const searchParamCount = params.length;
    const stateCondition = (state: string): string => {
      if (state === "draft_only") return `a.live_deployment_id is null`;
      if (state === "live") return `a.live_deployment_id is not null and a.live_paused = false and coalesce(a.draft_config_hash, a.latest_version_config_hash) = a.live_version_config_hash`;
      if (state === "no_changes") return `a.live_deployment_id is not null and coalesce(a.draft_config_hash, a.latest_version_config_hash) = a.live_version_config_hash`;
      if (state === "pending_changes") return `a.live_deployment_id is not null and coalesce(a.draft_config_hash, a.latest_version_config_hash) is distinct from a.live_version_config_hash`;
      return `a.live_deployment_id is not null and a.live_paused = true`;
    };
    const listConditions = [...searchConditions];
    if (ungroupedFilter) listConditions.push(`(a.project_id is null or a.project_is_default = true)`);
    else if (projectFilter) listConditions.push(`a.project_id = ${add(projectFilter)} and a.project_is_default = false`);
    if (stateFilter) listConditions.push(stateCondition(stateFilter));
    const listParamCount = params.length;
    const filterSignature = {
      workspaceFilter,
      projectFilter: projectFilter ?? null,
      ungrouped: ungroupedFilter,
      q,
      state: stateFilter,
    };
    const binding = scopedCursorBinding(auth, null, filterSignature, grantIds);
    const position = cursor ? cursorCodec.decode(cursor, binding) : undefined;
    const pageConditions = [...listConditions];
    if (position) {
      const sortParam = add(position.sort);
      const idParam = add(position.id);
      pageConditions.push(`(a.created_at < ${sortParam}::timestamptz or (a.created_at = ${sortParam}::timestamptz and a.id < ${idParam}))`);
    }
    const limitParam = add(limit + 1);
    const rows = await deps.db.query<Record<string, unknown>>(
      `with workspace_agents as (${workspaceAgentSummarySelect})
       select a.* from workspace_agents a
       where ${pageConditions.join(" and ")}
       order by a.created_at desc, a.id desc
       limit ${limitParam}`,
      params,
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    const countsRow = await deps.db.one<Record<string, number>>(
      `with workspace_agents as (${workspaceAgentSummarySelect}),
       readable as (select * from workspace_agents a where ${searchConditions.join(" and ")})
       select
         (select count(*)::int from readable) as all,
         (select count(*)::int from readable where project_id is null or project_is_default = true) as ungrouped,
         (select count(*)::int from readable where live_deployment_id is not null) as live,
         (select count(*)::int from readable where live_deployment_id is null) as draft_only,
         (select count(*)::int from readable where live_deployment_id is not null and coalesce(draft_config_hash, latest_version_config_hash) is distinct from live_version_config_hash) as pending_changes,
         (select count(*)::int from readable where live_paused = true) as paused
      `,
      params.slice(0, searchParamCount),
    );
    const filteredTotal = await deps.db.one<{ count: number }>(
      `with workspace_agents as (${workspaceAgentSummarySelect})
       select count(*)::int as count from workspace_agents a where ${listConditions.join(" and ")}`,
      params.slice(0, listParamCount),
    );
    const byProjectRows = await deps.db.query<{ project_id: string; count: number }>(
      `with workspace_agents as (${workspaceAgentSummarySelect})
       select project_id, count(*)::int as count
       from workspace_agents a
       where ${searchConditions.join(" and ")}
         and project_id is not null and project_is_default = false and project_archived_at is null
       group by project_id`,
      params.slice(0, searchParamCount),
    );
    const memberPermissions = workspacePermissions(auth);
    const permissionsForRow = (row: Record<string, unknown>) => {
      if (isMemberWorkspace) return memberPermissions;
      const covering = operatorGrants.filter((grant) => {
        if (grant.workspace_tenant_id !== row.tenant_id) return false;
        if (grant.project_id !== null && grant.project_id !== row.project_id) return false;
        if (grant.environment_id !== null && grant.environment_id !== row.environment_id) return false;
        return true;
      });
      return workspacePermissions(auth, {
        via: "operator-grant",
        grantPermissions: [...new Set(covering.flatMap((grant) => grant.grants ?? []))],
      });
    };
    return {
      agents: page.map((row) => serializeWorkspaceAgentSummary(row, permissionsForRow(row))),
      counts: {
        all: Number(countsRow?.all ?? 0),
        ungrouped: Number(countsRow?.ungrouped ?? 0),
        live: Number(countsRow?.live ?? 0),
        draftOnly: Number(countsRow?.draft_only ?? 0),
        pendingChanges: Number(countsRow?.pending_changes ?? 0),
        paused: Number(countsRow?.paused ?? 0),
        filtered: Number(filteredTotal?.count ?? 0),
        byProject: Object.fromEntries(byProjectRows.map((row) => [row.project_id, Number(row.count)])),
      },
      ...(hasMore && last
        ? {
            nextCursor: cursorCodec.encode(binding, {
              sort: new Date(last.created_at as string | Date).toISOString(),
              id: String(last.id),
            }),
          }
        : {}),
    };
  });

  app.get("/v1/workspace/agents/:id", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const loaded = await loadWorkspaceAgent(auth, id, "read");
    return serializeWorkspaceAgentDetail(loaded);
  });

  app.put("/v1/workspace/agents/:id/draft", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const loaded = await loadWorkspaceAgent(auth, id, "author");
    const body = (request.body ?? {}) as Record<string, unknown>;
    const parsed = agentConfigSchema.safeParse(body.config);
    if (!parsed.success) {
      throw new ApiHttpError(400, "INVALID_AGENT_DRAFT", parsed.error.issues.map((issue) => issue.message).join("; "), {
        fieldPath: "config",
        retryable: false,
      });
    }
    const config = await validateAgentModelBinding(
      executorFor(deps.db),
      loaded.agent.tenant_id,
      parsed.data as AgentVersionConfig,
      { requireActive: false },
    );
    const expected = parseExpectedRevision(request, body);
    const expectedConfigHash =
      typeof body.expectedConfigHash === "string" && body.expectedConfigHash
        ? body.expectedConfigHash
        : undefined;
    let saved: Record<string, unknown> | undefined;
    await deps.db.tx(async (client) => {
      await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`workspace-agent:${loaded.agent.id}`]);
      const agentRow = await client.query<WorkspaceAgentBaseRow>(
        `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
                created_via, created_at, updated_at
         from agents where id = $1 and tenant_id = $2 for update`,
        [loaded.agent.id, loaded.agent.tenant_id],
      );
      const agent = agentRow.rows[0]!;
      const liveRow = await client.query<{
        id: string;
        version: number;
        config: AgentVersionConfig;
        config_hash: string;
      }>(
        `select av.id, av.version, av.config, av.config_hash
         from environment_pointers ep
         join deployments dep on dep.id = ep.deployment_id
         join agent_versions av on av.id = dep.version_id
         where ep.tenant_id = $1 and ep.agent_id = $2
         order by ep.updated_at desc, ep.revision desc limit 1`,
        [agent.tenant_id, agent.id],
      );
      const currentDraftRow = await client.query<Record<string, unknown>>(
        `select * from agent_drafts
         where tenant_id = $1 and agent_id = $2 and archived_at is null
         order by lifecycle_current desc, updated_at desc, created_at desc
         limit 1 for update`,
        [agent.tenant_id, agent.id],
      );
      const currentDraft = currentDraftRow.rows[0];
      if (currentDraft) {
        if (expected === undefined) {
          throw new ApiHttpError(400, "REVISION_REQUIRED", "revision or If-Match is required to update the draft", {
            fieldPath: "revision",
            retryable: false,
          });
        }
        if (Number(currentDraft.revision) !== expected) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "draft was updated concurrently; reload before saving", {
            retryable: true,
            details: {
              currentRevision: Number(currentDraft.revision),
              currentConfigHash: String(currentDraft.config_hash),
            },
          });
        }
        if (expectedConfigHash && expectedConfigHash !== String(currentDraft.config_hash)) {
          throw new ApiHttpError(409, "DRAFT_CONFLICT", "the draft changed since it was reviewed; reload before saving", {
            retryable: true,
            details: { currentRevision: Number(currentDraft.revision), currentConfigHash: String(currentDraft.config_hash) },
          });
        }
        const updated = await client.query<Record<string, unknown>>(
          `update agent_drafts
           set config = $2::jsonb, config_hash = $3, revision = revision + 1,
               updated_at = now(), lifecycle_current = true
           where id = $1
           returning *`,
          [currentDraft.id, JSON.stringify(config), hashConfig(config)],
        );
        saved = updated.rows[0]!;
        await auditScoped(client, auth, loaded.scope, "agent_draft.update", "agent_draft", String(currentDraft.id), {
          agentId: agent.id,
          revision: Number(saved.revision),
          lifecycle: true,
        });
      } else {
        if (expected !== undefined && expected !== 0) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "draft was updated concurrently; reload before saving", {
            retryable: true,
            details: { currentRevision: 0 },
          });
        }
        const baseRow = liveRow.rows[0]
          ? liveRow.rows[0]
          : (await client.query<{ id: string; version: number; config_hash: string }>(
              `select id, version, config_hash from agent_versions
               where agent_id = $1 and version > 0 order by version desc limit 1`,
              [agent.id],
            )).rows[0];
        saved = await issueWorkspaceAgentDraft(client, {
          tenantId: agent.tenant_id,
          agentId: agent.id,
          projectId: agent.project_id,
          environmentId: agent.environment_id,
          name: agent.name,
          config,
          baseVersionId: baseRow?.id ?? null,
          baseVersion: baseRow?.version ?? null,
          principalId: auth.principalId,
        });
        await auditScoped(client, auth, loaded.scope, "agent_draft.create", "agent_draft", String(saved.id), {
          agentId: agent.id,
          revision: 1,
          lifecycle: true,
        });
      }
      const liveHash = liveRow.rows[0]?.config_hash;
      if (liveHash) {
        // Keep evidence/review happy without bumping revision for newer edits.
        await client.query(`select 1`);
      }
    });
    reply.header("etag", etagForRevision(Number(saved!.revision)));
    return { draft: serializeAgentDraft(saved!), revision: Number(saved!.revision) };
  });

  app.post("/v1/workspace/agents/:id/draft/discard", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const loaded = await loadWorkspaceAgent(auth, id, "author");
    const body = (request.body ?? {}) as Record<string, unknown>;
    const expected = parseExpectedRevision(request, body);
    let saved: Record<string, unknown> | undefined;
    await deps.db.tx(async (client) => {
      await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`workspace-agent:${loaded.agent.id}`]);
      const agentRow = await client.query<WorkspaceAgentBaseRow>(
        `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
                created_via, created_at, updated_at
         from agents where id = $1 and tenant_id = $2 for update`,
        [loaded.agent.id, loaded.agent.tenant_id],
      );
      const agent = agentRow.rows[0]!;
      const liveRow = await client.query<{
        id: string;
        version: number;
        config: AgentVersionConfig;
        config_hash: string;
      }>(
        `select av.id, av.version, av.config, av.config_hash
         from environment_pointers ep
         join deployments dep on dep.id = ep.deployment_id
         join agent_versions av on av.id = dep.version_id
         where ep.tenant_id = $1 and ep.agent_id = $2
         order by ep.updated_at desc, ep.revision desc limit 1`,
        [agent.tenant_id, agent.id],
      );
      const baseRow = liveRow.rows[0]
        ? liveRow.rows[0]
        : (await client.query<{ id: string; version: number; config: AgentVersionConfig; config_hash: string }>(
            `select id, version, config, config_hash from agent_versions
             where agent_id = $1 and version > 0 order by version desc limit 1`,
            [agent.id],
          )).rows[0];
      if (!baseRow) {
        throw new ApiHttpError(409, "NO_DRAFT_BASE", "agent has no version to restore", { retryable: false });
      }
      const currentDraftRow = await client.query<Record<string, unknown>>(
        `select * from agent_drafts
         where tenant_id = $1 and agent_id = $2 and archived_at is null
         order by lifecycle_current desc, updated_at desc, created_at desc
         limit 1 for update`,
        [agent.tenant_id, agent.id],
      );
      const currentDraft = currentDraftRow.rows[0];
      if (currentDraft) {
        if (expected !== undefined && Number(currentDraft.revision) !== expected) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "draft was updated concurrently; reload before discarding", {
            retryable: true,
            details: { currentRevision: Number(currentDraft.revision) },
          });
        }
        const updated = await client.query<Record<string, unknown>>(
          `update agent_drafts
           set config = $2::jsonb, config_hash = $3, base_version_id = $4, base_version = $5,
               revision = revision + 1, updated_at = now(), lifecycle_current = true,
               published_version_id = case when $6::boolean then null else published_version_id end
           where id = $1 returning *`,
          [
            currentDraft.id,
            JSON.stringify(baseRow.config),
            baseRow.config_hash,
            baseRow.id,
            baseRow.version,
            Boolean(liveRow.rows[0]),
          ],
        );
        saved = updated.rows[0]!;
        await auditScoped(client, auth, loaded.scope, "agent_draft.update", "agent_draft", String(saved.id), {
          agentId: agent.id,
          revision: Number(saved.revision),
          discarded: true,
          restoredVersionId: baseRow.id,
        });
        return;
      }
      const created = await issueWorkspaceAgentDraft(client, {
        tenantId: agent.tenant_id,
        agentId: agent.id,
        projectId: agent.project_id,
        environmentId: agent.environment_id,
        name: agent.name,
        config: baseRow.config,
        baseVersionId: baseRow.id,
        baseVersion: baseRow.version,
        principalId: auth.principalId,
      });
      saved = created;
      await auditScoped(client, auth, loaded.scope, "agent_draft.create", "agent_draft", String(created.id), {
        agentId: agent.id,
        revision: 1,
        restoredVersionId: baseRow.id,
      });
    });
    reply.header("etag", etagForRevision(Number(saved!.revision)));
    return { draft: serializeAgentDraft(saved!), revision: Number(saved!.revision) };
  });

  app.patch("/v1/workspace/agents/:id", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const loaded = await loadWorkspaceAgent(auth, id, "author");
    const body = (request.body ?? {}) as Record<string, unknown>;
    const hasName = Object.prototype.hasOwnProperty.call(body, "name");
    const hasProject = Object.prototype.hasOwnProperty.call(body, "projectId");
    if (!hasName && !hasProject) {
      throw new ApiHttpError(400, "INVALID_AGENT_UPDATE", "name or projectId is required", { retryable: false });
    }
    const name =
      hasName && typeof body.name === "string" && body.name.trim()
        ? body.name.trim().slice(0, 200)
        : hasName
          ? (() => {
              throw new ApiHttpError(400, "INVALID_AGENT", "name must be a non-empty string", {
                fieldPath: "name",
                retryable: false,
              });
            })()
          : undefined;
    let destinationProjectId: string | null | undefined;
    if (hasProject) {
      if (body.projectId !== null && typeof body.projectId !== "string") {
        throw new ApiHttpError(400, "INVALID_AGENT_UPDATE", "projectId must be a string or null", {
          fieldPath: "projectId",
          retryable: false,
        });
      }
      const requestedDestination = typeof body.projectId === "string" && body.projectId.trim()
        ? body.projectId.trim()
        : null;
      if (auth.restrictedProjectId) {
        if (requestedDestination !== null && requestedDestination !== auth.restrictedProjectId) {
          throw new ApiHttpError(403, "KEY_PROJECT_RESTRICTED", "API key is restricted to another group", {
            fieldPath: "projectId",
            retryable: false,
          });
        }
        destinationProjectId = auth.restrictedProjectId;
      } else if (requestedDestination === null) {
        destinationProjectId = null;
      } else {
        const project = await deps.db.one<{ id: string; is_default: boolean; archived_at: Date | null }>(
          `select id, is_default, archived_at from projects where id = $1 and tenant_id = $2`,
          [requestedDestination, auth.tenantId],
        );
        if (!project || project.archived_at) {
          throw new ApiHttpError(404, "NOT_FOUND", "destination project not found", { retryable: false });
        }
        destinationProjectId = project.is_default ? null : project.id;
      }
      if (loaded.scope.via === "operator-grant") {
        const destinationCovered = destinationProjectId === null
          ? loaded.scope.grantIds.length > 0 && loaded.scope.projectId === ""
          : await (async () => {
              const grants = await activeOperatorGrants(deps.db, auth, "agents:write");
              return grants.some(
                (grant) =>
                  grant.workspace_tenant_id === loaded.agent.tenant_id &&
                  (grant.project_id === null || grant.project_id === destinationProjectId),
              );
            })();
        if (!destinationCovered) {
          throw new ApiHttpError(403, "FORBIDDEN", "caller lacks rights over the destination group", {
            retryable: false,
          });
        }
      }
    }
    await deps.db.tx(async (client) => {
      await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`workspace-agent:${loaded.agent.id}`]);
      const agentRow = await client.query<WorkspaceAgentBaseRow>(
        `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
                created_via, created_at, updated_at
         from agents where id = $1 and tenant_id = $2 for update`,
        [loaded.agent.id, loaded.agent.tenant_id],
      );
      const agent = agentRow.rows[0]!;
      if (name !== undefined) {
        await client.query(`update agents set name = $2, updated_at = now() where id = $1`, [agent.id, name]);
        await client.query(
          `update agent_drafts set name = $2, updated_at = updated_at where tenant_id = $1 and agent_id = $3`,
          [agent.tenant_id, name, agent.id],
        );
        await auditScoped(client, auth, loaded.scope, "agent.update", "agent", agent.id, { name });
      }
      if (destinationProjectId !== undefined) {
        const currentGroupId = loaded.agent.project_id ?? null;
        if (currentGroupId !== destinationProjectId) {
          const dependency = await client.query<{ count: number }>(
            `select (
               (select count(*)::int from deployments where agent_id = $1 and tenant_id = $2)
               + (select count(*)::int from deployment_history where agent_id = $1 and tenant_id = $2)
               + (select count(*)::int from environment_pointers where agent_id = $1 and tenant_id = $2)
             )::int as count`,
            [agent.id, agent.tenant_id],
          );
          if (Number(dependency.rows[0]?.count ?? 0) > 0) {
            throw new ApiHttpError(
              409,
              "AGENT_MOVE_BLOCKED",
              "This agent has deployment history. Cannot move it safely between groups; create a new agent in the destination group and deploy it there.",
              { retryable: false, details: { fromProjectId: currentGroupId, toProjectId: destinationProjectId } },
            );
          }
          let nextEnvironmentId: string | null = null;
          if (destinationProjectId) {
            const environment = await ensureProjectEnvironment(client, agent.tenant_id, destinationProjectId);
            nextEnvironmentId = environment.id;
          }
          await client.query(
            `update agents set project_id = $2, environment_id = $3, updated_at = now() where id = $1`,
            [agent.id, destinationProjectId, nextEnvironmentId],
          );
          await client.query(
            `update agent_drafts set project_id = $2, environment_id = $3, updated_at = now()
             where tenant_id = $1 and agent_id = $4 and archived_at is null`,
            [agent.tenant_id, destinationProjectId, nextEnvironmentId, agent.id],
          );
          await client.query(
            `update ownership_links set project_id = $2, environment_id = $3
             where resource_type = 'agent' and resource_id = $1`,
            [agent.id, destinationProjectId, nextEnvironmentId],
          );
          await auditScoped(client, auth, loaded.scope, "agent.group_move", "agent", agent.id, {
            fromProjectId: currentGroupId,
            toProjectId: destinationProjectId,
            obsoleteGroupAccessRevoked: true,
          });
        }
      }
    });
    const refreshed = await loadWorkspaceAgent(auth, id, "read");
    return serializeWorkspaceAgentDetail(refreshed);
  });

  app.delete("/v1/workspace/agents/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const loaded = await loadWorkspaceAgent(auth, id, "author");
    let deleted = false;
    await deps.db.tx(async (client) => {
      await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`workspace-agent:${loaded.agent.id}`]);
      const depsRow = await client.query<{ count: number }>(
        `select (
           (select count(*)::int from deployments where agent_id = $1 and tenant_id = $2)
           + (select count(*)::int from deployment_history where agent_id = $1 and tenant_id = $2)
           + (select count(*)::int from environment_pointers where agent_id = $1 and tenant_id = $2)
         )::int as count`,
        [loaded.agent.id, loaded.agent.tenant_id],
      );
      if (Number(depsRow.rows[0]?.count ?? 0) > 0) {
        throw new ApiHttpError(
          409,
          "AGENT_HAS_DEPLOYMENT_HISTORY",
          "Agents with deployment history cannot be deleted; pause or roll back the live deployment instead.",
          { retryable: false },
        );
      }
      const current = await client.query<{ id: string; name: string; tenant_id: string }>(
        `select id, name, tenant_id from agents where id = $1 and tenant_id = $2 for update`,
        [loaded.agent.id, loaded.agent.tenant_id],
      );
      if (current.rows.length === 0) {
        throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
      }
      await client.query(`delete from agents where id = $1 and tenant_id = $2`, [
        loaded.agent.id,
        loaded.agent.tenant_id,
      ]);
      await auditScoped(client, auth, loaded.scope, "agent.delete", "agent", loaded.agent.id, {
        name: current.rows[0]!.name,
        lifecycle: true,
      });
      deleted = true;
    });
    if (!deleted) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent not found" } };
    }
    return { deleted: true, id: loaded.agent.id };
  });

  async function deployWorkspaceAgent(options: {
    request: FastifyRequest;
    auth: AuthContext;
    loaded: WorkspaceAgentLoaded;
    scopeKey?: string;
    body: Record<string, unknown>;
  }): Promise<{ status: number; body: Record<string, unknown>; replayed: boolean }> {
    const { request, auth, loaded, body } = options;
    assertWorkspaceAction(loaded.permissions, "deploy");
    const expectedDraftRevision = parseExpectedRevision(request, body);
    const rawExpectedLive =
      body.expectedLiveRevision ?? body.expectedPointerRevision ?? body.liveRevision ?? undefined;
    let expectedLiveRevision: number | undefined;
    if (rawExpectedLive !== undefined && rawExpectedLive !== null) {
      if (typeof rawExpectedLive !== "number" || !Number.isInteger(rawExpectedLive) || rawExpectedLive < 0) {
        throw new ApiHttpError(400, "INVALID_REVISION", "expectedLiveRevision must be a non-negative integer", {
          fieldPath: "expectedLiveRevision",
          retryable: false,
        });
      }
      expectedLiveRevision = rawExpectedLive;
    }
    const explicitVersionId =
      typeof body.versionId === "string" && body.versionId.trim() ? body.versionId.trim() : undefined;
    const expectedConfigHash =
      typeof body.expectedConfigHash === "string" && body.expectedConfigHash
        ? body.expectedConfigHash
        : undefined;
    const deploymentName =
      typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 120) : "live";
    const { agent: baseAgent, scope } = loaded;
    const result = await executeIdempotentMutation<Record<string, unknown>>(deps.db, request, auth, {
      scope: options.scopeKey ?? `POST /v1/workspace/agents/${baseAgent.id}/deploy`,
      payload: {
        versionId: explicitVersionId ?? null,
        revision: expectedDraftRevision ?? null,
        expectedConfigHash: expectedConfigHash ?? null,
        expectedLiveRevision: expectedLiveRevision ?? null,
        name: deploymentName,
      },
      run: async (client) => {
        const agentRow = await client.query<WorkspaceAgentBaseRow>(
          `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
                  created_via, created_at, updated_at
           from agents where id = $1 and tenant_id = $2 for update`,
          [baseAgent.id, baseAgent.tenant_id],
        );
        const agent = agentRow.rows[0]!;
        const pointerRow = await client.query<Record<string, unknown>>(
          `select * from environment_pointers
           where tenant_id = $1 and agent_id = $2
             and coalesce(project_id, '') = $3 and coalesce(environment_id, '') = $4
           for update`,
          [agent.tenant_id, agent.id, scope.projectId ?? "", scope.environmentId ?? ""],
        );
        const pointer = pointerRow.rows[0];
        const currentLiveRevision = pointer ? Number(pointer.revision) : 0;
        if (expectedLiveRevision !== undefined && expectedLiveRevision !== currentLiveRevision) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "live revision changed concurrently; reload before deploying", {
            retryable: true,
            details: { currentLiveRevision, liveDeploymentId: pointer?.deployment_id ?? null },
          });
        }
        let draftRow = (
          await client.query<Record<string, unknown>>(
            `select * from agent_drafts
             where tenant_id = $1 and agent_id = $2 and archived_at is null
             order by lifecycle_current desc, updated_at desc, created_at desc
             limit 1 for update`,
            [agent.tenant_id, agent.id],
          )
        ).rows[0];
        let candidateConfig: AgentVersionConfig;
        let versionRow: { id: string; version: number; config: AgentVersionConfig; config_hash: string };
        if (explicitVersionId) {
          const versionSelect = await client.query<{
            id: string;
            version: number;
            config: AgentVersionConfig;
            config_hash: string;
          }>(
            `select id, version, config, config_hash from agent_versions
             where id = $1 and agent_id = $2`,
            [explicitVersionId, agent.id],
          );
          const selected = versionSelect.rows[0];
          if (!selected) {
            throw new ApiHttpError(404, "NOT_FOUND", "agent version not found for this agent", {
              fieldPath: "versionId",
              retryable: false,
            });
          }
          versionRow = selected;
          candidateConfig = selected.config;
        } else {
          if (!draftRow) {
            const baseRow = (
              await client.query<{ id: string; version: number; config: AgentVersionConfig; config_hash: string }>(
                `select av.id, av.version, av.config, av.config_hash
                 from agent_versions av
                 left join environment_pointers ep on ep.agent_id = av.agent_id and ep.tenant_id = $2
                 left join deployments dep on dep.id = ep.deployment_id
                 where av.agent_id = $1 and av.version > 0
                 order by (av.id = dep.version_id) desc, av.version desc
                 limit 1`,
                [agent.id, agent.tenant_id],
              )
            ).rows[0];
            if (!baseRow) {
              throw new ApiHttpError(409, "NO_AGENT_VERSION", "agent has no version to deploy", { retryable: false });
            }
            draftRow = await issueWorkspaceAgentDraft(client, {
              tenantId: agent.tenant_id,
              agentId: agent.id,
              projectId: agent.project_id,
              environmentId: agent.environment_id,
              name: agent.name,
              config: baseRow.config,
              baseVersionId: baseRow.id,
              baseVersion: baseRow.version,
              principalId: auth.principalId,
            });
          }
          if (expectedDraftRevision !== undefined && Number(draftRow.revision) !== expectedDraftRevision) {
            throw new ApiHttpError(409, "REVISION_CONFLICT", "draft was updated concurrently; review and deploy again", {
              retryable: true,
              details: {
                currentRevision: Number(draftRow.revision),
                currentConfigHash: String(draftRow.config_hash),
              },
            });
          }
          if (expectedConfigHash && expectedConfigHash !== String(draftRow.config_hash)) {
            throw new ApiHttpError(409, "PUBLISH_CONFLICT", "draft changed since review; the reviewed digest no longer matches", {
              retryable: true,
              details: { currentConfigHash: String(draftRow.config_hash) },
            });
          }
          candidateConfig = draftRow.config as AgentVersionConfig;
          const candidateHash = String(draftRow.config_hash);
          const existingVersion = await client.query<{
            id: string;
            version: number;
            config: AgentVersionConfig;
            config_hash: string;
          }>(
            `select id, version, config, config_hash from agent_versions
             where agent_id = $1 and config_hash = $2 and published = true and version > 0
             order by version desc limit 1`,
            [agent.id, candidateHash],
          );
          if (existingVersion.rows[0]) {
            versionRow = existingVersion.rows[0];
          } else {
            await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`agent-publish:${agent.id}`]);
            const latest = await client.query<{ version: number }>(
              `select coalesce(max(version), 0) as version from agent_versions
               where agent_id = $1 and version > 0`,
              [agent.id],
            );
            const nextVersion = Number(latest.rows[0]?.version ?? 0) + 1;
            const versionId = randomUUID();
            await client.query(
              `insert into agent_versions(id, agent_id, version, config, config_hash, published)
               values ($1, $2, $3, $4::jsonb, $5, true)`,
              [versionId, agent.id, nextVersion, JSON.stringify(candidateConfig), candidateHash],
            );
            const { bindInlineToolsWithClient, bindToolsWithClient } = await import(
              "../../../packages/core/src/app-bind.js"
            );
            try {
              await bindToolsWithClient(client, agent.tenant_id, versionId, candidateConfig);
              await bindInlineToolsWithClient(client, agent.tenant_id, versionId, candidateConfig);
            } catch (error) {
              throw new ApiHttpError(
                400,
                "INVALID_TOOL_REFERENCE",
                error instanceof Error ? error.message : String(error),
                { retryable: false },
              );
            }
            versionRow = {
              id: versionId,
              version: nextVersion,
              config: candidateConfig,
              config_hash: candidateHash,
            };
          }
          if (draftRow && String(draftRow.config_hash) === candidateHash) {
            await client.query(
              `update agent_drafts
               set published_version_id = $2, published_at = now(),
                   base_version_id = $2, base_version = $3, lifecycle_current = true
               where id = $1`,
              [String(draftRow.id), versionRow.id, versionRow.version],
            );
          }
        }
        const preflight = await activationPreflight(
          scope,
          auth,
          { id: agent.id, name: agent.name },
          versionRow.id,
          candidateConfig,
        );
        if (preflight.blockers.length > 0) {
          throw new ApiHttpError(409, "ACTIVATION_BLOCKED", "deployment prerequisites are not ready; live is unchanged", {
            retryable: false,
            details: { blockers: preflight.blockers },
          });
        }
        const versionedGate = await evaluateDeploymentGate(client as never, {
          scope: catalogScopeOf(scope),
          agent: { id: agent.id, name: agent.name },
          versionId: versionRow.id,
          definitionDigest: preflight.definitionDigest,
          action: "activate",
          bindingSnapshot: activationBindingSnapshot(scope, agent.id, versionRow.id, preflight.definitionDigest),
          persistDecision: true,
          actor: { tenantId: auth.tenantId, principalId: auth.principalId },
          pointerRevision: currentLiveRevision,
        });
        if (versionedGate.gated && !versionedGate.allowed) {
          throw new ApiHttpError(409, "EVIDENCE_REQUIRED", "deployment gate policy is not satisfied; live is unchanged", {
            retryable: false,
            details: { gate: versionedGate },
          });
        }
        if (!versionedGate.gated) {
          const gateError = await evidenceGate(client, scope, agent.id, preflight.definitionDigest);
          if (gateError) throw gateError;
        }
        const existingDeployment = await client.query<{ id: string }>(
          `select id from deployments
           where agent_id = $1 and version_id = $2 and tenant_id = $3
             and coalesce(project_id, '') = $4 and coalesce(environment_id, '') = $5
           order by created_at desc limit 1`,
          [agent.id, versionRow.id, agent.tenant_id, scope.projectId ?? "", scope.environmentId ?? ""],
        );
        let deploymentId = existingDeployment.rows[0]?.id;
        if (!deploymentId) {
          deploymentId = randomUUID();
          await client.query(
            `insert into deployments(
               id, tenant_id, agent_id, version_id, name, project_id, environment_id, plan_digest
             ) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              deploymentId,
              agent.tenant_id,
              agent.id,
              versionRow.id,
              deploymentName,
              scope.projectId || null,
              scope.environmentId || null,
              preflight.planDigest,
            ],
          );
          await client.query(
            `insert into ownership_links(
               resource_type, resource_id, owning_tenant_id, project_id, environment_id,
               created_by_tenant_id, created_by_principal_id
             ) values ('deployment', $1, $2, $3, $4, $5, $6)
             on conflict (resource_type, resource_id) do nothing`,
            [
              deploymentId,
              agent.tenant_id,
              scope.projectId || null,
              scope.environmentId || null,
              auth.tenantId,
              auth.principalId,
            ],
          );
        }
        if (pointer && String(pointer.deployment_id) === deploymentId) {
          return {
            status: 200,
            resourceId: deploymentId,
            body: {
              id: deploymentId,
              deploymentId,
              agentId: agent.id,
              versionId: versionRow.id,
              version: versionRow.version,
              draftId: draftRow ? String(draftRow.id) : null,
              draftRevision: draftRow ? Number(draftRow.revision) : null,
              pointer: serializePointer(pointer),
              previousDeploymentId: null,
              planDigest: preflight.planDigest,
              deduplicated: true,
            },
          };
        }
        const previousDeploymentId = pointer ? String(pointer.deployment_id) : null;
        const nextRevision = currentLiveRevision + 1;
        let nextPointer: Record<string, unknown>;
        if (pointer) {
          const updated = await client.query<Record<string, unknown>>(
            `update environment_pointers
             set deployment_id = $2, revision = $3, updated_by_principal_id = $4, updated_at = now()
             where id = $1 and revision = $5 returning *`,
            [String(pointer.id), deploymentId, nextRevision, auth.principalId, currentLiveRevision],
          );
          if (updated.rows.length === 0) {
            throw new ApiHttpError(409, "REVISION_CONFLICT", "live pointer changed concurrently; reload and retry", {
              retryable: true,
            });
          }
          nextPointer = updated.rows[0]!;
        } else {
          const inserted = await client.query<Record<string, unknown>>(
            `insert into environment_pointers(
               id, tenant_id, project_id, environment_id, agent_id, deployment_id, revision, updated_by_principal_id
             ) values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
            [
              randomUUID(),
              agent.tenant_id,
              scope.projectId || null,
              scope.environmentId || null,
              agent.id,
              deploymentId,
              nextRevision,
              auth.principalId,
            ],
          );
          nextPointer = inserted.rows[0]!;
        }
        await client.query(
          `insert into deployment_history(
             id, tenant_id, agent_id, deployment_id, previous_deployment_id, action,
             pointer_revision, source_package_ref, plan_digest, created_by_principal_id
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            randomUUID(),
            agent.tenant_id,
            agent.id,
            deploymentId,
            previousDeploymentId,
            previousDeploymentId ? "promoted" : "activated",
            nextRevision,
            typeof body.sourcePackageRef === "string" ? body.sourcePackageRef : null,
            preflight.planDigest,
            auth.principalId,
          ],
        );
        await auditScoped(client, auth, scope, "agent.deploy", "deployment", deploymentId, {
          agentId: agent.id,
          versionId: versionRow.id,
          version: versionRow.version,
          pointerRevision: nextRevision,
          previousDeploymentId,
          lifecycle: true,
        });
        await auditScoped(client, auth, scope, "agent.activate", "agent", agent.id, {
          deploymentId,
          versionId: versionRow.id,
          pointerRevision: nextRevision,
          previousDeploymentId,
          lifecycle: true,
        });
        return {
          status: 201,
          resourceId: deploymentId,
          body: {
            id: deploymentId,
            deploymentId,
            agentId: agent.id,
            versionId: versionRow.id,
            version: versionRow.version,
            draftId: draftRow ? String(draftRow.id) : null,
            draftRevision: draftRow ? Number(draftRow.revision) : null,
            pointer: serializePointer(nextPointer),
            previousDeploymentId,
            planDigest: preflight.planDigest,
            deduplicated: false,
          },
        };
      },
    });
    return result;
  }

  app.post("/v1/workspace/agents/:id/deploy", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const loaded = await loadWorkspaceAgent(auth, id, "deploy");
    const result = await deployWorkspaceAgent({
      request,
      auth,
      loaded,
      body: (request.body ?? {}) as Record<string, unknown>,
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.post("/v1/workspace/agents/:id/rollback", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const loaded = await loadWorkspaceAgent(auth, id, "deploy");
    const { agent, scope } = loaded;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const toVersionId = typeof body.toVersionId === "string" && body.toVersionId ? body.toVersionId : null;
    const toDeploymentId = typeof body.toDeploymentId === "string" && body.toDeploymentId ? body.toDeploymentId : null;
    const rawExpected = body.expectedLiveRevision ?? body.expectedPointerRevision;
    const expectedLive =
      typeof rawExpected === "number" && Number.isInteger(rawExpected) && rawExpected >= 0 ? rawExpected : undefined;
    const result = await executeIdempotentMutation<Record<string, unknown>>(deps.db, request, auth, {
      scope: `POST /v1/workspace/agents/${id}/rollback`,
      payload: { toVersionId, toDeploymentId, expectedLiveRevision: expectedLive ?? null },
      run: async (client) => {
        await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [
          `workspace-agent:${agent.id}`,
        ]);
        const pointerRow = await client.query<Record<string, unknown>>(
          `select * from environment_pointers
           where tenant_id = $1 and agent_id = $2
             and coalesce(project_id, '') = $3 and coalesce(environment_id, '') = $4
           for update`,
          [agent.tenant_id, agent.id, scope.projectId ?? "", scope.environmentId ?? ""],
        );
        const pointer = pointerRow.rows[0];
        if (!pointer) {
          throw new ApiHttpError(409, "NO_ACTIVE_DEPLOYMENT", "agent has no active live deployment to roll back from", {
            retryable: false,
          });
        }
        const currentRevision = Number(pointer.revision);
        if (expectedLive !== undefined && expectedLive !== currentRevision) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "live revision changed concurrently; reload before rollback", {
            retryable: true,
            details: { currentLiveRevision: currentRevision },
          });
        }
        let target:
          | { id: string; version_id: string; version?: number; config?: AgentVersionConfig }
          | undefined;
        if (toDeploymentId) {
          target = (
            await client.query<{ id: string; version_id: string }>(
              `select d.id, d.version_id from deployments d
               join agents a on a.id = d.agent_id
               where d.id = $1 and d.agent_id = $2 and d.tenant_id = $3 and a.tenant_id = $3
                 and (a.lifecycle_mode = false or a.environment_id is null or d.environment_id = a.environment_id)`,
              [toDeploymentId, agent.id, agent.tenant_id],
            )
          ).rows[0];
        } else if (toVersionId) {
          target = (
            await client.query<{ id: string; version_id: string }>(
              `select id, version_id from deployments
               where version_id = $1 and agent_id = $2 and tenant_id = $3
               order by created_at desc limit 1`,
              [toVersionId, agent.id, agent.tenant_id],
            )
          ).rows[0];
        } else {
          const previous = await client.query<{ deployment_id: string }>(
            `select deployment_id from deployment_history
             where agent_id = $1 and tenant_id = $2 and deployment_id <> $3
               and action in ('activated', 'promoted', 'rolled_back')
             order by created_at desc, id desc limit 1`,
            [agent.id, agent.tenant_id, String(pointer.deployment_id)],
          );
          if (previous.rows[0]) {
            target = (
              await client.query<{ id: string; version_id: string }>(
                `select id, version_id from deployments
                 where id = $1 and agent_id = $2 and tenant_id = $3`,
                [previous.rows[0].deployment_id, agent.id, agent.tenant_id],
              )
            ).rows[0];
          }
        }
        if (!target) {
          throw new ApiHttpError(400, "INVALID_ROLLBACK_TARGET", "no valid previously activated rollback target for this agent", {
            fieldPath: toVersionId ? "toVersionId" : toDeploymentId ? "toDeploymentId" : undefined,
            retryable: false,
          });
        }
        const version = await client.query<{ id: string; version: number; config: AgentVersionConfig }>(
          `select id, version, config from agent_versions where id = $1 and agent_id = $2`,
          [target.version_id, agent.id],
        );
        const versionRow = version.rows[0];
        if (!versionRow) {
          throw new ApiHttpError(409, "ACTIVATION_BLOCKED", "rollback target version no longer exists; live is unchanged", {
            retryable: false,
          });
        }
        const preflight = await activationPreflight(
          scope,
          auth,
          { id: agent.id, name: agent.name },
          versionRow.id,
          versionRow.config,
        );
        if (preflight.blockers.length > 0) {
          throw new ApiHttpError(409, "ACTIVATION_BLOCKED", "rollback target prerequisites are not ready; live is unchanged", {
            retryable: false,
            details: { blockers: preflight.blockers },
          });
        }
        const gate = await evaluateDeploymentGate(client as never, {
          scope: catalogScopeOf(scope),
          agent: { id: agent.id, name: agent.name },
          versionId: versionRow.id,
          definitionDigest: preflight.definitionDigest,
          action: "rollback",
          bindingSnapshot: activationBindingSnapshot(scope, agent.id, versionRow.id, preflight.definitionDigest),
          persistDecision: true,
          actor: { tenantId: auth.tenantId, principalId: auth.principalId },
          pointerRevision: currentRevision,
          deploymentId: target.id,
        });
        if (gate.gated && !gate.allowed) {
          throw new ApiHttpError(409, "EVIDENCE_REQUIRED", "rollback gate policy is not satisfied; live is unchanged", {
            retryable: false,
            details: { gate },
          });
        }
        if (!gate.gated) {
          const gateError = await evidenceGate(client, scope, agent.id, preflight.definitionDigest);
          if (gateError) throw gateError;
        }
        const previousDeploymentId = String(pointer.deployment_id);
        const nextRevision = currentRevision + 1;
        const updated = await client.query<Record<string, unknown>>(
          `update environment_pointers
           set deployment_id = $2, revision = $3, updated_by_principal_id = $4, updated_at = now()
           where id = $1 and revision = $5 returning *`,
          [String(pointer.id), target.id, nextRevision, auth.principalId, currentRevision],
        );
        if (updated.rows.length === 0) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "live pointer changed concurrently; reload and retry", {
            retryable: true,
          });
        }
        await client.query(
          `insert into deployment_history(
             id, tenant_id, agent_id, deployment_id, previous_deployment_id, action,
             pointer_revision, source_package_ref, plan_digest, created_by_principal_id
           ) values ($1, $2, $3, $4, $5, 'rolled_back', $6, null, $7, $8)`,
          [
            randomUUID(),
            agent.tenant_id,
            agent.id,
            target.id,
            previousDeploymentId,
            nextRevision,
            preflight.planDigest,
            auth.principalId,
          ],
        );
        // Rollback never discards unsaved draft work. If the draft followed the
        // previous live version, its base is now stale and the detail flags it.
        await auditScoped(client, auth, scope, "agent.rollback", "agent", agent.id, {
          deploymentId: target.id,
          versionId: versionRow.id,
          previousDeploymentId,
          pointerRevision: nextRevision,
          draftPreserved: true,
        });
        return {
          status: 200,
          resourceId: target.id,
          body: {
            id: target.id,
            deploymentId: target.id,
            agentId: agent.id,
            versionId: versionRow.id,
            version: versionRow.version,
            pointer: serializePointer(updated.rows[0]!),
            previousDeploymentId,
            planDigest: preflight.planDigest,
            draftPreserved: true,
          },
        };
      },
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.post("/v1/workspace/agents/:id/pause", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const loaded = await loadWorkspaceAgent(auth, id, "deploy");
    const body = (request.body ?? {}) as { reason?: unknown };
    const pointer = await deps.db.one<{ deployment_id: string; agent_id: string }>(
      `select deployment_id, agent_id from environment_pointers
       where tenant_id = $1 and agent_id = $2
       order by updated_at desc, revision desc limit 1`,
      [loaded.agent.tenant_id, id],
    );
    if (!pointer) {
      reply.code(409);
      return { error: { code: "NO_ACTIVE_DEPLOYMENT", message: "agent has no live deployment to pause" } };
    }
    await deps.db.tx(async (client) => {
      const updated = await client.query<{ id: string }>(
        `update deployments set paused = true, paused_at = now(), pause_reason = $3
         where id = $1 and tenant_id = $2 and paused = false returning id`,
        [pointer.deployment_id, loaded.agent.tenant_id, typeof body.reason === "string" ? body.reason.slice(0, 500) : null],
      );
      if (updated.rows.length > 0) {
        await client.query(
          `insert into deployment_history(
             id, tenant_id, agent_id, deployment_id, previous_deployment_id, action,
             pointer_revision, created_by_principal_id
           ) values ($1, $2, $3, $4, null, 'paused', $5, $6)`,
          [randomUUID(), loaded.agent.tenant_id, id, pointer.deployment_id, null, auth.principalId],
        );
        await auditScoped(client, auth, loaded.scope, "deployment.pause", "deployment", pointer.deployment_id, {
          agentId: id,
          lifecycle: true,
        });
      }
    });
    return { agentId: id, deploymentId: pointer.deployment_id, paused: true };
  });

  app.post("/v1/workspace/agents/:id/resume", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const loaded = await loadWorkspaceAgent(auth, id, "deploy");
    const pointer = await deps.db.one<{ deployment_id: string }>(
      `select deployment_id from environment_pointers
       where tenant_id = $1 and agent_id = $2
       order by updated_at desc, revision desc limit 1`,
      [loaded.agent.tenant_id, id],
    );
    if (!pointer) {
      throw new ApiHttpError(409, "NO_ACTIVE_DEPLOYMENT", "agent has no live deployment to resume", { retryable: false });
    }
    await deps.db.tx(async (client) => {
      const updated = await client.query<{ id: string }>(
        `update deployments set paused = false, paused_at = null, pause_reason = null
         where id = $1 and tenant_id = $2 and paused = true returning id`,
        [pointer.deployment_id, loaded.agent.tenant_id],
      );
      if (updated.rows.length > 0) {
        const pointerRevision = await client.query<{ revision: number | null }>(
          `select revision from environment_pointers where deployment_id = $1 and tenant_id = $2 limit 1`,
          [pointer.deployment_id, loaded.agent.tenant_id],
        );
        await client.query(
          `insert into deployment_history(
             id, tenant_id, agent_id, deployment_id, previous_deployment_id, action,
             pointer_revision, created_by_principal_id
           ) values ($1, $2, $3, $4, null, 'resumed', $5, $6)`,
          [
            randomUUID(),
            loaded.agent.tenant_id,
            id,
            pointer.deployment_id,
            pointerRevision.rows[0]?.revision ?? null,
            auth.principalId,
          ],
        );
        await auditScoped(client, auth, loaded.scope, "deployment.resume", "deployment", pointer.deployment_id, {
          agentId: id,
          lifecycle: true,
        });
      }
    });
    return { agentId: id, deploymentId: pointer.deployment_id, paused: false };
  });

  // ---------------------------------------------------------------------------
  // Release evidence and gating (AGT-25). Evidence is digest-bound reviewer
  // input; it never confers deployment authority by itself.
  // ---------------------------------------------------------------------------

  const serializeReleaseEvidence = (row: Record<string, unknown>) => ({
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    agentId: row.agent_id,
    definitionDigest: row.definition_digest,
    suiteId: row.suite_id,
    suiteHash: row.suite_hash ?? null,
    fixtureVersions: row.fixture_versions ?? [],
    testedAt: row.tested_at instanceof Date ? row.tested_at.toISOString() : row.tested_at,
    verdict: row.verdict,
    coverage: row.coverage ?? null,
    eligibility: row.eligibility ?? null,
    qualificationSummary: row.qualification_summary ?? null,
    commitDigest: row.commit_digest ?? null,
    source: row.source,
    submittedByPrincipalId: row.submitted_by_principal_id ?? null,
    runId: row.run_id ?? null,
    candidateVersionId: row.candidate_version_id ?? null,
    policyId: row.policy_id ?? null,
    policyRevisionId: row.policy_revision_id ?? null,
    policyDigest: row.policy_digest ?? null,
    producerKind: row.producer_kind ?? "legacy_import",
    producerPrincipalId: row.producer_principal_id ?? null,
    bindingSnapshot: row.binding_snapshot ?? {},
    invalidatedAt: isoOrNull(row.invalidated_at),
    invalidationReason: row.invalidation_reason ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  });

  const projectQualificationSummary = (value: unknown): Record<string, unknown> | null => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    const picked: Record<string, unknown> = {};
    for (const key of [
      "schemaVersion",
      "runId",
      "suiteId",
      "suiteHash",
      "testedAt",
      "evaluatorVersion",
      "fixtureVersions",
      "exercisedPermissions",
      "coverage",
      "eligibility",
      "status",
      "passAt1",
      "meanScore",
      "hardGateViolations",
      "totalTrials",
    ]) {
      if (raw[key] !== undefined) picked[key] = raw[key];
    }
    return picked;
  };

  app.post("/v1/release-evidence", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWorkspaceAdmin(auth, scope.tenantId);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const agentId = typeof body.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : "";
    if (!agentId) {
      throw new ApiHttpError(400, "INVALID_EVIDENCE", "agentId is required", { fieldPath: "agentId", retryable: false });
    }
    const definitionDigest = typeof body.definitionDigest === "string" ? body.definitionDigest : "";
    if (!/^[0-9a-f]{64}$/.test(definitionDigest)) {
      throw new ApiHttpError(400, "INVALID_EVIDENCE", "definitionDigest must be a sha256 hex digest", {
        fieldPath: "definitionDigest",
        retryable: false,
      });
    }
    const verdict = typeof body.verdict === "string" ? body.verdict : "";
    if (!["passed", "failed", "incomplete", "cancelled", "invalid"].includes(verdict)) {
      throw new ApiHttpError(400, "INVALID_EVIDENCE", "verdict must be passed, failed, incomplete, cancelled, or invalid", {
        fieldPath: "verdict",
        retryable: false,
      });
    }
    const suiteId = typeof body.suiteId === "string" && body.suiteId.trim() ? body.suiteId.trim() : "";
    if (!suiteId) {
      throw new ApiHttpError(400, "INVALID_EVIDENCE", "suiteId is required", { fieldPath: "suiteId", retryable: false });
    }
    const testedAtRaw = typeof body.testedAt === "string" ? body.testedAt : "";
    const testedAt = new Date(testedAtRaw);
    if (!testedAtRaw || Number.isNaN(testedAt.getTime())) {
      throw new ApiHttpError(400, "INVALID_EVIDENCE", "testedAt must be a valid timestamp", { fieldPath: "testedAt", retryable: false });
    }
    const commitDigest =
      typeof body.commitDigest === "string" && body.commitDigest ? body.commitDigest : null;
    if (commitDigest !== null && !/^[0-9a-f]{64}$/.test(commitDigest)) {
      throw new ApiHttpError(400, "INVALID_EVIDENCE", "commitDigest must be a sha256 hex digest", {
        fieldPath: "commitDigest",
        retryable: false,
      });
    }
    const agent = await deps.db.one<{ id: string; project_id: string | null; environment_id: string | null; tenant_id: string }>(
      `select id, tenant_id, project_id, environment_id from agents where id = $1 and tenant_id = $2`,
      [agentId, scope.tenantId],
    );
    if (!agent || !resourceInScope(agent, scope)) {
      throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
    }
    const fixtureVersions = Array.isArray(body.fixtureVersions)
      ? body.fixtureVersions.filter((entry): entry is string => typeof entry === "string")
      : [];
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: "POST /v1/release-evidence",
      payload: { agentId, definitionDigest, verdict, suiteId, testedAt: testedAt.toISOString(), commitDigest },
      run: async (client) => {
        const id = randomUUID();
        const inserted = await client.query<Record<string, unknown>>(
          `insert into release_evidence(
             id, tenant_id, project_id, environment_id, agent_id, definition_digest, suite_id, suite_hash,
             fixture_versions, tested_at, verdict, coverage, eligibility, qualification_summary,
             commit_digest, source, submitted_by_principal_id
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb, $15, 'import', $16)
           returning *`,
          [
            id,
            scope.tenantId,
            agent.project_id,
            agent.environment_id,
            agentId,
            definitionDigest,
            suiteId,
            typeof body.suiteHash === "string" ? body.suiteHash : null,
            JSON.stringify(fixtureVersions),
            testedAt.toISOString(),
            verdict,
            body.coverage ? JSON.stringify(body.coverage) : null,
            body.eligibility ? JSON.stringify(body.eligibility) : null,
            (() => {
              const projected = projectQualificationSummary(body.qualificationSummary);
              return projected ? JSON.stringify(projected) : null;
            })(),
            commitDigest,
            auth.principalId,
          ],
        );
        await auditScoped(client, auth, scope, "release_evidence.submit", "release_evidence", id, {
          agentId,
          definitionDigest,
          verdict,
        });
        return { status: 201, resourceId: id, body: { evidence: serializeReleaseEvidence(inserted.rows[0]!) } };
      },
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.get("/v1/release-evidence", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const limit = Math.min(Math.max(Number(query.limit ?? 50), 1), 200);
    const agentId = typeof query.agentId === "string" && query.agentId ? query.agentId : null;
    const definitionDigest = typeof query.definitionDigest === "string" && query.definitionDigest ? query.definitionDigest : null;
    const rows = await deps.db.query<Record<string, unknown>>(
      `select * from release_evidence e
       where ${scopeFilterSql(scope, "e", { tenant: 1, project: 2, environment: 3, legacyDefault: 4 })}
         and ($5::text is null or e.agent_id = $5)
         and ($6::text is null or e.definition_digest = $6)
       order by e.tested_at desc, e.created_at desc
       limit $7`,
      [
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        legacyDefaultAllowed(scope),
        agentId,
        definitionDigest,
        limit,
      ],
    );
    return { evidence: rows.map(serializeReleaseEvidence) };
  });

  app.get("/v1/release-evidence/:id", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const row = await deps.db.one<Record<string, unknown>>(
      `select * from release_evidence e
       where e.id = $1 and ${scopeFilterSql(scope, "e", {
         tenant: 2,
         project: 3,
         environment: 4,
         legacyDefault: 5,
       })}`,
      [id, scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope)],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "release evidence not found" } };
    }
    return { evidence: serializeReleaseEvidence(row) };
  });

  app.get("/v1/release-policies", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const row = await deps.db.one<Record<string, unknown>>(
      `select * from release_policies
       where tenant_id = $1 and coalesce(project_id, '') = $2 and coalesce(environment_id, '') = $3`,
      [scope.tenantId, scope.projectId ?? "", scope.environmentId ?? ""],
    );
    return {
      policy: row
        ? {
            requireEvidence: row.require_evidence === true,
            maxAgeSeconds: row.max_age_seconds ?? null,
            updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
          }
        : { requireEvidence: false, maxAgeSeconds: null, updatedAt: null },
    };
  });

  app.put("/v1/release-policies", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireWorkspaceAdmin(auth, scope.tenantId);
    const body = (request.body ?? {}) as { requireEvidence?: unknown; maxAgeSeconds?: unknown };
    if (typeof body.requireEvidence !== "boolean") {
      throw new ApiHttpError(400, "INVALID_POLICY", "requireEvidence must be a boolean", { fieldPath: "requireEvidence", retryable: false });
    }
    const maxAgeSeconds =
      body.maxAgeSeconds === undefined || body.maxAgeSeconds === null
        ? null
        : typeof body.maxAgeSeconds === "number" && Number.isInteger(body.maxAgeSeconds) && body.maxAgeSeconds > 0
          ? body.maxAgeSeconds
          : (() => {
              throw new ApiHttpError(400, "INVALID_POLICY", "maxAgeSeconds must be a positive integer", {
                fieldPath: "maxAgeSeconds",
                retryable: false,
              });
            })();
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: "PUT /v1/release-policies",
      payload: { requireEvidence: body.requireEvidence, maxAgeSeconds },
      run: async (client) => {
        const existing = await client.query<Record<string, unknown>>(
          `select * from release_policies
           where tenant_id = $1 and coalesce(project_id, '') = $2 and coalesce(environment_id, '') = $3
           for update`,
          [scope.tenantId, scope.projectId ?? "", scope.environmentId ?? ""],
        );
        let row = existing.rows[0];
        if (row) {
          const updated = await client.query<Record<string, unknown>>(
            `update release_policies set require_evidence = $2, max_age_seconds = $3, updated_by_principal_id = $4, updated_at = now()
             where id = $1 returning *`,
            [row.id, body.requireEvidence, maxAgeSeconds, auth.principalId],
          );
          row = updated.rows[0];
        } else {
          const inserted = await client.query<Record<string, unknown>>(
            `insert into release_policies(
               id, tenant_id, project_id, environment_id, require_evidence, max_age_seconds, updated_by_principal_id
             ) values ($1, $2, $3, $4, $5, $6, $7) returning *`,
            [randomUUID(), scope.tenantId, scope.projectId, scope.environmentId, body.requireEvidence, maxAgeSeconds, auth.principalId],
          );
          row = inserted.rows[0];
        }
        await auditScoped(client, auth, scope, "release_policy.update", "release_policy", String(row!.id), {
          requireEvidence: body.requireEvidence,
          maxAgeSeconds,
        });
        return {
          status: 200,
          resourceId: String(row!.id),
          body: {
            policy: {
              requireEvidence: row!.require_evidence === true,
              maxAgeSeconds: row!.max_age_seconds ?? null,
              updatedAt: row!.updated_at instanceof Date ? (row!.updated_at as Date).toISOString() : row!.updated_at,
            },
          },
        };
      },
    });
    reply.code(result.status);
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  async function evidenceGate(
    client: { query: <T>(text: string, values?: unknown[]) => Promise<{ rows: T[] }> },
    scope: Awaited<ReturnType<typeof resolveScope>>,
    agentId: string,
    definitionDigest: string,
  ): Promise<ApiHttpError | null> {
    const policy = (await client.query<Record<string, unknown>>(
      `select * from release_policies
       where tenant_id = $1 and coalesce(project_id, '') = $2 and coalesce(environment_id, '') = $3`,
      [scope.tenantId, scope.projectId ?? "", scope.environmentId ?? ""],
    )).rows[0];
    if (!policy || policy.require_evidence !== true) return null;
    const latest = (await client.query<Record<string, unknown>>(
      `select * from release_evidence
       where tenant_id = $1 and agent_id = $2 and definition_digest = $3
       order by tested_at desc, created_at desc limit 1`,
      [scope.tenantId, agentId, definitionDigest],
    )).rows[0];
    const blocked = (reason: string, message: string) =>
      new ApiHttpError(409, "EVIDENCE_REQUIRED", message, {
        retryable: false,
        details: { reason, definitionDigest },
      });
    if (!latest) return blocked("missing", "this environment requires passing evals evidence for the exact definition digest");
    if (latest.invalidated_at) return blocked("invalidated", "latest evidence was invalidated (for example by a withdrawn capture)");
    if (latest.verdict !== "passed") return blocked("failed", `latest evidence verdict is "${String(latest.verdict)}", not "passed"`);
    if (!latest.commit_digest) return blocked("uncommitted", "latest evidence has no bundle commit digest and cannot be verified");
    const maxAge = policy.max_age_seconds as number | null;
    if (maxAge !== null && maxAge !== undefined) {
      const testedAt = latest.tested_at instanceof Date ? latest.tested_at.getTime() : new Date(String(latest.tested_at)).getTime();
      if (Number.isFinite(testedAt) && Date.now() - testedAt > Number(maxAge) * 1000) {
        return blocked("stale", "latest evidence is older than this environment's maximum evidence age");
      }
    }
    return null;
  }


  app.get("/v1/usage-costs", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const records = await listUsageCosts(deps.db, {
      tenantId: scope.tenantId,
      runId: typeof query.runId === "string" ? query.runId : null,
      agentId: typeof query.agentId === "string" ? query.agentId : null,
      limit: typeof query.limit === "string" ? Number(query.limit) : undefined,
    });
    return { records };
  });

  app.post("/v1/agents/:id/deploy", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { versionId?: string; name?: string } & Record<string, unknown>;
    const agentBase = await deps.db.one<WorkspaceAgentBaseRow>(
      `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
              created_via, created_at, updated_at
       from agents where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (agentBase?.lifecycle_mode && scope.via === "member") {
      const resolved = await resolveWorkspaceAgentScope(auth, agentBase);
      assertWorkspaceAction(resolved.permissions, "deploy");
      const deployed = await deployWorkspaceAgent({
        request,
        auth,
        loaded: { agent: agentBase, scope: resolved.scope, permissions: resolved.permissions },
        scopeKey: `POST /v1/agents/${id}/deploy`,
        body: body as Record<string, unknown>,
      });
      reply.code(deployed.status);
      if (deployed.replayed) reply.header("idempotency-replayed", "true");
      return deployed.body;
    }
    const agent = await deps.db.one<{ id: string; tenant_id: string; project_id: string | null; environment_id: string | null }>(
      `select id, tenant_id, project_id, environment_id from agents where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (!agent || !resourceInScope(agent, scope)) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent version not found" } };
    }
    const version = body.versionId
      ? await deps.db.one<{ id: string; agent_id: string }>(
          `select av.id, av.agent_id from agent_versions av
           where av.id = $1 and av.agent_id = $2`,
          [body.versionId, agent.id],
        )
      : await deps.db.one<{ id: string; agent_id: string }>(
          `select av.id, av.agent_id from agent_versions av
           where av.agent_id = $1 order by av.version desc limit 1`,
          [agent.id],
        );
    if (!version) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent version not found" } };
    }
    // AGT-11 preflight: a removed or incompatibly changed MCP tool bound by
    // this version blocks deployment until the discovery change is reviewed.
    const mcpBlockers = await mcp.deploymentPreflightBlockers(scope.tenantId, version.id);
    if (mcpBlockers.length > 0) {
      reply.code(409);
      return {
        error: {
          code: "MCP_TOOL_REMOVED",
          message: "A bound MCP tool was removed or incompatibly changed",
          requestId: request.id,
          details: { blockers: mcpBlockers },
        },
      };
    }
    const deploymentId = randomUUID();
    await deps.db.tx(async (client) => {
      await client.query(
        `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [deploymentId, scope.tenantId, version.agent_id, version.id, body.name ?? "default", scope.projectId, scope.environmentId],
      );
      await client.query(
        `insert into ownership_links(
           resource_type, resource_id, owning_tenant_id, project_id, environment_id,
           created_by_tenant_id, created_by_principal_id
         ) values ('deployment', $1, $2, $3, $4, $5, $6)`,
        [deploymentId, scope.tenantId, scope.projectId, scope.environmentId, auth.tenantId, auth.principalId],
      );
      await auditScoped(client, auth, scope, "agent.deploy", "deployment", deploymentId, {
        agentId: version.agent_id,
        versionId: version.id,
      });
    });
    return {
      id: deploymentId,
      agentId: version.agent_id,
      versionId: version.id,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
    };
  });

  /**
   * Managed HTTP tool registration rules (AGT-12). A connection-bound tool
   * resolves to one approved HTTP connection, its destination must stay on
   * that connection's origin, and write effects must explicitly declare
   * deduplicated retry (with an idempotency header) or manual reconciliation.
   */
  const parseHttpConnectionHealthPath = (raw: unknown): string | null => {
    if (raw === undefined || raw === null || raw === "") return null;
    if (typeof raw === "string" && raw.startsWith("/")) return raw;
    throw new ApiHttpError(400, "INVALID_HTTP_CONNECTION", "healthPath must start with /", {
      fieldPath: "healthPath",
      retryable: false,
    });
  };
  const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");
  const HTTP_AUTH_KEYS = [
    "authType",
    "secretRefId",
    "secret",
    "username",
    "password",
    "headerName",
    "paramName",
    "location",
    "prefix",
    "headers",
    "headerSecretRefs",
  ] as const;
  const extractHttpConnectionAuthInput = (
    body: Record<string, unknown>,
  ): { provided: boolean; input: HttpConnectionInputAuth } => {
    const nestedRaw = body.auth;
    const hasNested = nestedRaw !== undefined;
    if (hasNested && (nestedRaw === null || typeof nestedRaw !== "object" || Array.isArray(nestedRaw))) {
      throw new HttpConnectionError(400, "INVALID_HTTP_CONNECTION_AUTH", "auth must be an object", "auth");
    }
    const nested = (nestedRaw ?? {}) as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...nested };
    let provided = hasNested;
    for (const key of HTTP_AUTH_KEYS) {
      if (key in body && body[key] !== undefined) {
        merged[key] = body[key];
        provided = true;
      } else if (key in nested && nested[key] !== undefined) {
        provided = true;
      }
    }
    const readOptStringOrNull = (key: string): string | null | undefined => {
      if (!(key in merged) || merged[key] === undefined) return undefined;
      if (merged[key] === null) return null;
      if (typeof merged[key] !== "string") {
        throw new HttpConnectionError(400, "INVALID_HTTP_CONNECTION_AUTH", `${key} must be a string or null`, `auth.${key}`);
      }
      return merged[key];
    };
    const input: HttpConnectionInputAuth = {};
    if (merged.authType !== undefined) {
      if (typeof merged.authType !== "string") {
        throw new HttpConnectionError(400, "INVALID_HTTP_CONNECTION_AUTH", "authType must be a string", "auth.authType");
      }
      input.authType = merged.authType as HttpConnectionInputAuth["authType"];
    }
    const secretRefId = readOptStringOrNull("secretRefId");
    if (secretRefId !== undefined) input.secretRefId = secretRefId;
    const secret = readOptStringOrNull("secret");
    if (secret !== undefined) input.secret = secret;
    const username = readOptStringOrNull("username");
    if (username !== undefined) input.username = username;
    const password = readOptStringOrNull("password");
    if (password !== undefined) input.password = password;
    const headerName = readOptStringOrNull("headerName");
    if (headerName !== undefined) input.headerName = headerName;
    const paramName = readOptStringOrNull("paramName");
    if (paramName !== undefined) input.paramName = paramName;
    const prefix = readOptStringOrNull("prefix");
    if (prefix !== undefined) input.prefix = prefix;
    if (merged.location !== undefined) {
      if (merged.location !== null && merged.location !== "header" && merged.location !== "query") {
        throw new HttpConnectionError(
          400,
          "INVALID_HTTP_CONNECTION_AUTH",
          'API key location must be "header" or "query".',
          "auth.location",
        );
      }
      input.location = merged.location;
    }
    if (merged.headers !== undefined) {
      input.headers = merged.headers as HttpConnectionInputAuth["headers"];
    }
    if (merged.headerSecretRefs !== undefined) {
      input.headerSecretRefs = merged.headerSecretRefs as HttpConnectionInputAuth["headerSecretRefs"];
    }
    return { provided, input };
  };
  const hashAuthInputForIdempotency = (input: HttpConnectionInputAuth) => ({
    ...(input.authType !== undefined ? { authType: input.authType } : {}),
    ...(input.secretRefId !== undefined ? { secretRefId: input.secretRefId } : {}),
    ...(input.secret !== undefined
      ? { secretHash: typeof input.secret === "string" ? sha256Hex(input.secret) : input.secret }
      : {}),
    ...(input.username !== undefined ? { username: input.username } : {}),
    ...(input.password !== undefined
      ? { passwordHash: typeof input.password === "string" ? sha256Hex(input.password) : input.password }
      : {}),
    ...(input.headerName !== undefined ? { headerName: input.headerName } : {}),
    ...(input.paramName !== undefined ? { paramName: input.paramName } : {}),
    ...(input.location !== undefined ? { location: input.location } : {}),
    ...(input.prefix !== undefined ? { prefix: input.prefix } : {}),
    ...(input.headers !== undefined
      ? {
          headersHash:
            input.headers && typeof input.headers === "object" && !Array.isArray(input.headers)
              ? Object.fromEntries(
                  Object.entries(input.headers)
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([k, v]) => [k, sha256Hex(String(v))]),
                )
              : input.headers,
        }
      : {}),
    ...(input.headerSecretRefs !== undefined ? { headerSecretRefs: input.headerSecretRefs } : {}),
  });

  const validateManagedHttpTool = async (input: {
    tenantId: string;
    kind: string;
    config: Record<string, unknown>;
    connectionId?: unknown;
    inlineConnection?: { id: string; base_url: string; status: string };
    outputSchema?: unknown;
    risk?: unknown;
    retry?: unknown;
    url?: unknown;
    allowedHosts?: unknown;
    idempotencyHeader?: unknown;
  }): Promise<{ config: Record<string, unknown>; httpConnectionId: string | null }> => {
    if (input.kind === "mcp") {
      throw new ApiHttpError(400, "MCP_CONNECTION_REQUIRED", "Manage MCP tools through /v1/mcp/connections.");
    }
    const config: Record<string, unknown> = { ...(input.config ?? {}) };
    const connectionId =
      typeof input.connectionId === "string" && input.connectionId.trim()
        ? input.connectionId.trim()
        : typeof config.connectionId === "string" && config.connectionId.trim()
          ? config.connectionId.trim()
          : undefined;
    const outputSchema = input.outputSchema ?? config.outputSchema;
    if (outputSchema !== undefined) {
      if (
        typeof outputSchema !== "object" ||
        outputSchema === null ||
        Array.isArray(outputSchema) ||
        typeof (outputSchema as Record<string, unknown>).type !== "string"
      ) {
        throw new ApiHttpError(400, "INVALID_TOOL", "outputSchema must be a JSON Schema object with a type", {
          fieldPath: "outputSchema",
          retryable: false,
        });
      }
      config.outputSchema = outputSchema;
    }
    if (input.kind !== "http") {
      if (connectionId) config.connectionId = connectionId;
      return { config, httpConnectionId: null };
    }

    let connection: { id: string; base_url: string; status: string } | undefined;
    if (input.inlineConnection) {
      connection = input.inlineConnection;
      config.connectionId = connection.id;
    } else if (connectionId) {
      connection = await deps.db.one<{ id: string; base_url: string; status: string }>(
        `select id, base_url, status from http_connections where id = $1 and tenant_id = $2`,
        [connectionId, input.tenantId],
      );
      if (!connection) {
        throw new ApiHttpError(400, "INVALID_TOOL", "connectionId does not resolve to an approved HTTP connection in this workspace", {
          fieldPath: "connectionId",
          retryable: false,
        });
      }
      if (connection.status === "disabled") {
        throw new ApiHttpError(400, "INVALID_TOOL", "connectionId resolves to a disabled HTTP connection", {
          fieldPath: "connectionId",
          retryable: false,
        });
      }
      if (await isHttpConnectionRevoked(deps.db, input.tenantId, connection.id)) {
        throw new ApiHttpError(400, "INVALID_TOOL", "connectionId resolves to a revoked HTTP connection", {
          fieldPath: "connectionId",
          retryable: false,
        });
      }
      config.connectionId = connection.id;
    }

    const urlValue =
      typeof input.url === "string" && input.url.trim()
        ? input.url.trim()
        : typeof config.url === "string" && config.url.trim()
          ? config.url.trim()
          : undefined;
    if (urlValue) config.url = urlValue;
    if (!connection && urlValue && /^https?:\/\//i.test(urlValue)) {
      const originMatches = await findHttpConnectionsByOrigin(deps.db, input.tenantId, urlValue);
      if (originMatches.ambiguous) {
        throw new ApiHttpError(
          409,
          "AMBIGUOUS_HTTP_CONNECTION",
          "Multiple HTTP connections match this origin; specify connectionId explicitly",
          {
            fieldPath: "connectionId",
            retryable: false,
            details: {
              matchingConnections: originMatches.matches.map((m) => ({
                id: m.id,
                name: m.name,
                baseUrl: m.baseUrl,
              })),
            },
          },
        );
      }
    }
    const allowedHostsRaw = input.allowedHosts ?? config.allowedHosts;
    const allowedHosts = Array.isArray(allowedHostsRaw)
      ? allowedHostsRaw.filter((entry): entry is string => typeof entry === "string")
      : undefined;
    if (allowedHosts) config.allowedHosts = allowedHosts;

    const effectiveUrl =
      urlValue === undefined
        ? connection?.base_url
        : /^https?:\/\//i.test(urlValue)
          ? urlValue
          : connection
            ? new URL(urlValue.replace(/^\//, ""), `${connection.base_url.replace(/\/$/, "")}/`).toString()
            : urlValue;
    if (effectiveUrl) {
      try {
        assertSafeToolUrl(
          effectiveUrl,
          allowedHosts ??
            (connection ? [new URL(connection.base_url).hostname] : undefined),
        );
      } catch (error) {
        throw new ApiHttpError(
          400,
          "INVALID_TOOL",
          error instanceof Error ? error.message : "Tool destination is not approved",
          { fieldPath: "config.url", retryable: false },
        );
      }
      if (connection && urlValue && /^https?:\/\//i.test(urlValue)) {
        const destinationOrigin = new URL(urlValue).origin;
        const connectionOrigin = new URL(connection.base_url).origin;
        if (destinationOrigin !== connectionOrigin) {
          throw new ApiHttpError(
            400,
            "INVALID_TOOL",
            "Tool destination must stay on the approved connection origin",
            { fieldPath: "config.url", retryable: false },
          );
        }
      }
    }

    const method =
      typeof config.method === "string" && config.method.trim() ? config.method.trim().toUpperCase() : "POST";
    const risk =
      typeof input.risk === "string" && input.risk.trim()
        ? input.risk.trim()
        : typeof config.risk === "string" && config.risk.trim()
          ? config.risk.trim()
          : method === "GET"
            ? "read"
            : "write";
    config.risk = risk;

    const retryRaw = input.retry ?? config.retry;
    const retry = retryRaw && typeof retryRaw === "object" && !Array.isArray(retryRaw)
      ? (retryRaw as Record<string, unknown>)
      : undefined;
    const idempotencyHeader =
      typeof input.idempotencyHeader === "string" && input.idempotencyHeader.trim()
        ? input.idempotencyHeader.trim()
        : typeof config.idempotencyHeader === "string" && config.idempotencyHeader.trim()
          ? config.idempotencyHeader.trim()
          : undefined;
    if (idempotencyHeader) config.idempotencyHeader = idempotencyHeader;

    if (risk !== "read") {
      const mode = typeof retry?.mode === "string" ? retry.mode : undefined;
      if (mode === "manual") {
        config.retry = retry;
        config.requiresApproval = config.requiresApproval ?? true;
      } else if (mode === "deduplicated" || (mode === undefined && typeof retry?.maxAttempts === "number")) {
        if (!idempotencyHeader) {
          throw new ApiHttpError(
            400,
            "INVALID_TOOL",
            "Deduplicated write tools must declare an idempotencyHeader",
            { fieldPath: "retry", retryable: false },
          );
        }
        config.retry = { mode: "deduplicated", ...(retry ?? {}) };
      } else {
        throw new ApiHttpError(
          400,
          "INVALID_TOOL",
          "Write tools must declare retry as deduplicated (with idempotencyHeader) or manual reconciliation",
          { fieldPath: "retry", retryable: false },
        );
      }
    } else if (retry) {
      config.retry = retry;
    }
    return { config, httpConnectionId: connection?.id ?? null };
  };

  app.post("/v1/tools", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "tools:write", requestedScope(request));
    const body = request.body as ToolBody;
    if (!body?.name || !body.inputSchema) {
      return { error: { code: "INVALID_TOOL", message: "name and inputSchema are required" } };
    }
    const id = randomUUID();
    const versionId = randomUUID();
    const rawBody = body as unknown as Record<string, any>;
    let inlineConnectionSpec:
      | {
          id: string;
          name: string;
          baseUrl: string;
          healthPath: string | null;
          preparedAuth: Awaited<ReturnType<typeof prepareHttpConnectionAuth>>;
        }
      | undefined;
    if (rawBody.connection !== undefined) {
      if (rawBody.connectionId !== undefined || (body.config && "connectionId" in body.config && body.config.connectionId !== undefined)) {
        throw new ApiHttpError(400, "INVALID_TOOL", "Provide either connectionId or connection, not both", {
          fieldPath: "connection",
          retryable: false,
        });
      }
      if (body.kind !== "http") {
        throw new ApiHttpError(400, "INVALID_TOOL", "Inline HTTP connection creation is only supported for HTTP tools", {
          fieldPath: "connection",
          retryable: false,
        });
      }
      if (rawBody.connection === null || typeof rawBody.connection !== "object" || Array.isArray(rawBody.connection)) {
        throw new ApiHttpError(400, "INVALID_TOOL", "connection must be an object", {
          fieldPath: "connection",
          retryable: false,
        });
      }
      if (!canManageTools(auth) || auth.tenantId !== scope.tenantId) return toolsAccessError(reply);
      const connBody = rawBody.connection as Record<string, unknown>;
      const connName = typeof connBody.name === "string" ? connBody.name.trim() : "";
      if (!connName || connName.length > 200) {
        throw new ApiHttpError(400, "INVALID_HTTP_CONNECTION", "connection.name is required", {
          fieldPath: "connection.name",
          retryable: false,
        });
      }
      const connBaseUrl = validateHttpConnectionUrl(connBody.baseUrl);
      const connHealthPath = parseHttpConnectionHealthPath(connBody.healthPath);
      const { input: connAuthInput } = extractHttpConnectionAuthInput(connBody);
      const preparedAuth = await prepareHttpConnectionAuth(deps.db, deps.config, scope.tenantId, connAuthInput);
      inlineConnectionSpec = {
        id: randomUUID(),
        name: connName,
        baseUrl: connBaseUrl,
        healthPath: connHealthPath,
        preparedAuth,
      };
    }
    const validated = await validateManagedHttpTool({
      tenantId: scope.tenantId,
      kind: body.kind,
      config: body.config ?? {},
      connectionId: rawBody.connectionId,
      ...(inlineConnectionSpec
        ? {
            inlineConnection: {
              id: inlineConnectionSpec.id,
              base_url: inlineConnectionSpec.baseUrl,
              status: "unavailable",
            },
          }
        : {}),
      outputSchema: rawBody.outputSchema,
      risk: rawBody.risk,
      retry: rawBody.retry,
      url: rawBody.url,
      allowedHosts: rawBody.allowedHosts,
      idempotencyHeader: rawBody.idempotencyHeader,
    });
    const config = validated.config;
    let createdConnection: ReturnType<typeof serializeHttpConnection> | undefined;
    await deps.db.tx(async (client) => {
      if (inlineConnectionSpec) {
        const duplicate = await client.query(
          `select id from http_connections where tenant_id = $1 and lower(name) = lower($2)`,
          [scope.tenantId, inlineConnectionSpec.name],
        );
        if (duplicate.rows.length > 0) {
          throw new ApiHttpError(409, "HTTP_CONNECTION_EXISTS", "An HTTP connection with that name already exists", {
            fieldPath: "connection.name",
            retryable: false,
          });
        }
        const insertedConn = await client.query<Record<string, unknown>>(
          `insert into http_connections(
             id, tenant_id, project_id, environment_id, name, base_url, health_path,
             auth_type, auth_config, auth_secret_ref_id, encrypted_secret, test_proof,
             created_by_principal_id
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, 'none', $12)
           returning *`,
          [
            inlineConnectionSpec.id,
            scope.tenantId,
            scope.projectId,
            scope.environmentId,
            inlineConnectionSpec.name,
            inlineConnectionSpec.baseUrl,
            inlineConnectionSpec.healthPath,
            inlineConnectionSpec.preparedAuth.authType,
            JSON.stringify(inlineConnectionSpec.preparedAuth.authConfig),
            inlineConnectionSpec.preparedAuth.authSecretRefId,
            inlineConnectionSpec.preparedAuth.encryptedSecret,
            auth.principalId,
          ],
        );
        createdConnection = serializeHttpConnection(insertedConn.rows[0]!);
        await audit(client, auth, "http_connection.create", "http_connection", inlineConnectionSpec.id, {
          name: inlineConnectionSpec.name,
          baseUrl: inlineConnectionSpec.baseUrl,
          authType: inlineConnectionSpec.preparedAuth.authType,
        });
      }
      await client.query(
        `insert into tools(id, tenant_id, name, kind, schema, config, project_id, environment_id, http_connection_id)
         values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9)`,
        [id, scope.tenantId, body.name, body.kind, JSON.stringify(body.inputSchema), JSON.stringify(config), scope.projectId, scope.environmentId, validated.httpConnectionId],
      );
      await client.query(
        `insert into ownership_links(
           resource_type, resource_id, owning_tenant_id, project_id, environment_id,
           created_by_tenant_id, created_by_principal_id
         ) values ('tool', $1, $2, $3, $4, $5, $6)`,
        [id, scope.tenantId, scope.projectId, scope.environmentId, auth.tenantId, auth.principalId],
      );
      await client.query(
        `insert into tool_versions(id, tool_id, version, schema, config, config_hash)
         values ($1, $2, 1, $3::jsonb, $4::jsonb, $5)`,
        [versionId, id, JSON.stringify(body.inputSchema), JSON.stringify(config), hashConfig({ schema: body.inputSchema, config })],
      );
      await auditScoped(client, auth, scope, "tool.create", "tool", id, { versionId });
    });
    return {
      id,
      versionId,
      name: body.name,
      kind: body.kind,
      version: 1,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      httpConnectionId: validated.httpConnectionId,
      ...(createdConnection ? { connection: createdConnection } : {}),
    };
  });

  app.post("/v1/tools/:id/versions", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "tools:write", requestedScope(request));
    const { id } = request.params as { id: string };
    const body = request.body as {
      schema?: ToolConfig["inputSchema"];
      config?: Record<string, unknown>;
      connectionId?: unknown;
      outputSchema?: unknown;
      risk?: unknown;
      retry?: unknown;
      url?: unknown;
      allowedHosts?: unknown;
      idempotencyHeader?: unknown;
    };
    const tool = await deps.db.one<{
      id: string;
      kind: ToolConfig["kind"];
      tenant_id: string;
      project_id: string | null;
      environment_id: string | null;
    }>(
      `select id, kind, tenant_id, project_id, environment_id from tools where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (!tool || !resourceInScope(tool, scope)) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "tool not found" } };
    }
    if (!body?.schema) {
      reply.code(400);
      return { error: { code: "INVALID_TOOL", message: "schema is required" } };
    }
    const latest = await deps.db.one<{ version: number; config: Record<string, unknown> }>(
      `select version, config from tool_versions where tool_id = $1 order by version desc limit 1`,
      [id],
    );
    // Draft edits inherit retry/idempotency declarations from the previous
    // published version when the new version omits them.
    const validated = await validateManagedHttpTool({
      tenantId: scope.tenantId,
      kind: tool.kind,
      config: body.config ?? {},
      connectionId: body.connectionId,
      outputSchema: body.outputSchema,
      risk: body.risk,
      retry: body.retry ?? latest?.config?.retry,
      url: body.url,
      allowedHosts: body.allowedHosts,
      idempotencyHeader: body.idempotencyHeader ?? latest?.config?.idempotencyHeader,
    });
    const version = (latest?.version ?? 0) + 1;
    const versionId = randomUUID();
    await deps.db.tx(async (client) => {
      await client.query(
        `insert into tool_versions(id, tool_id, version, schema, config, config_hash)
         values ($1, $2, $3, $4::jsonb, $5::jsonb, $6)`,
        [versionId, id, version, JSON.stringify(body.schema), JSON.stringify(validated.config), hashConfig({ schema: body.schema, config: validated.config })],
      );
      if (validated.httpConnectionId) {
        await client.query(`update tools set http_connection_id = $2 where id = $1`, [id, validated.httpConnectionId]);
      }
    });
    return { id: versionId, toolId: id, version };
  });

  app.get("/v1/tools", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "tools:read", requestedScope(request));
    const tools = await deps.db.query<{ config: unknown }>(
      `select t.id, t.name, t.kind, t.schema, t.config,
         (select max(version) from tool_versions tv where tv.tool_id = t.id) as latest_version
       from tools t
       where ${scopeFilterSql(scope, "t", { tenant: 1, project: 2, environment: 3, legacyDefault: 4 })}
       order by t.name`,
      [scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope)],
    );
    return {
      tools: tools.map((tool) => ({
        ...tool,
        config: JSON.parse(redactSecrets(JSON.stringify(tool.config))),
      })),
    };
  });

  app.get("/v1/tools/builtin", async (request) => {
    const tenantId = request.auth?.tenantId;
    const row = tenantId
      ? await deps.db.one<{ enabled: boolean }>(
          `select enabled from web_search_settings where tenant_id = $1`,
          [tenantId],
        )
      : undefined;
    const webSearchEnabled = row?.enabled === true;
    return {
      tools: builtinToolCatalogue().map((entry) =>
        entry.id === "web_search" || entry.id === "web_fetch"
          ? {
              ...entry,
              configured: webSearchEnabled,
              requiresSetup: true,
              setupNote: "Configure a web search provider under Providers → Web search.",
            }
          : { ...entry, configured: true, requiresSetup: false },
      ),
    };
  });

  app.get("/v1/tools/:id", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "tools:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const tool = await deps.db.one<Record<string, unknown>>(
      `select id, name, kind, schema, config, tenant_id, project_id, environment_id, http_connection_id
       from tools where id = $1 and tenant_id = $2`,
      [id, scope.tenantId],
    );
    if (
      !tool ||
      !resourceInScope(tool as { tenant_id: string; project_id?: string | null; environment_id?: string | null }, scope)
    ) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "tool not found" } };
    }
    const versions = await deps.db.query<{ config: unknown }>(
      `select id, version, schema, config, config_hash, published, created_at
       from tool_versions where tool_id = $1 order by version desc`,
      [id],
    );
    return {
      tool: {
        id: tool.id,
        name: tool.name,
        kind: tool.kind,
        schema: tool.schema,
        config: JSON.parse(redactSecrets(JSON.stringify(tool.config))),
        httpConnectionId: tool.http_connection_id ?? null,
      },
      versions: versions.map((version) => ({
        ...version,
        config: JSON.parse(redactSecrets(JSON.stringify(version.config))),
      })),
    };
  });

  const oauthAppAccessError = (reply: FastifyReply) => {
    reply.code(403);
    return {
      error: {
        code: "FORBIDDEN",
        message: "providers:manage permission or admin role required to manage OAuth apps",
      },
    };
  };

  app.get("/v1/mcp/catalogue", async (request) => {
    const auth = request.auth!;
    return { entries: await mcp.catalogue(auth.tenantId) };
  });

  app.get("/v1/mcp/catalogue/search", async (request, reply) => {
    const auth = request.auth!;
    const query = (request.query ?? {}) as Record<string, unknown>;
    const rawLimit = query.limit;
    const limit =
      typeof rawLimit === "string" && rawLimit.trim() !== ""
        ? Number.parseInt(rawLimit, 10)
        : undefined;
    try {
      return await mcp.searchCatalogue(auth.tenantId, {
        ...(typeof query.q === "string" ? { q: query.q } : {}),
        ...(typeof query.category === "string" ? { category: query.category } : {}),
        ...(query.verification === "verified" || query.verification === "community" || query.verification === "all"
          ? { verification: query.verification }
          : {}),
        ...(query.source === "curated" || query.source === "registry" || query.source === "all"
          ? { source: query.source }
          : {}),
        ...(query.compatibility === "compatible" ||
        query.compatibility === "compatible_with_setup" ||
        query.compatibility === "incompatible" ||
        query.compatibility === "connectable" ||
        query.compatibility === "all"
          ? { compatibility: query.compatibility }
          : {}),
        ...(query.includeDeprecated === "true" || query.includeDeprecated === true
          ? { includeDeprecated: true }
          : {}),
        ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
        ...(typeof query.cursor === "string" ? { cursor: query.cursor } : {}),
      });
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.get("/v1/mcp/catalogue/status", async () => {
    return { status: await mcp.catalogueSyncStatus() };
  });

  app.post("/v1/mcp/catalogue/sync", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageProviders(auth)) {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "Admin access is required to refresh the MCP catalogue" } };
    }
    const body = (request.body ?? {}) as { mode?: unknown };
    const mode =
      body.mode === "rebuild" || body.mode === "incremental" || body.mode === "auto"
        ? body.mode
        : "auto";
    try {
      const result = await mcp.syncCatalogue({ mode, force: true });
      await audit(deps.db, auth, "mcp.catalogue.sync", "mcp_registry", "official", {
        mode,
        ok: result.ok,
        pagesFetched: result.pagesFetched,
        recordsProcessed: result.recordsProcessed,
      });
      return { result, status: await mcp.catalogueSyncStatus() };
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.get("/v1/mcp/catalogue/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const listing = await mcp.getCatalogueListing(auth.tenantId, id);
    if (!listing) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "Catalogue listing not found" } };
    }
    return { listing };
  });

  app.get("/v1/mcp/oauth-apps", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageProviders(auth)) return oauthAppAccessError(reply);
    return { apps: await mcp.listOAuthApps(auth.tenantId) };
  });

  app.put("/v1/mcp/oauth-apps/:provider", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageProviders(auth)) return oauthAppAccessError(reply);
    const { provider } = request.params as { provider: string };
    const body = (request.body ?? {}) as { clientId?: string; clientSecret?: string };
    try {
      const result = await mcp.upsertOAuthApp(
        auth.tenantId,
        provider,
        { clientId: body.clientId, clientSecret: body.clientSecret },
        auth.principalId,
      );
      await audit(deps.db, auth, "mcp.oauth_app.update", "oauth_app", result.app.family, {
        provider: result.app.family,
        clientIdChanged: result.clientIdChanged,
        secretChanged: result.secretChanged,
      });
      return result;
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.delete("/v1/mcp/oauth-apps/:provider", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageProviders(auth)) return oauthAppAccessError(reply);
    const { provider } = request.params as { provider: string };
    try {
      const result = await mcp.deleteOAuthApp(auth.tenantId, provider);
      await audit(deps.db, auth, "mcp.oauth_app.delete", "oauth_app", result.app.family, {
        provider: result.app.family,
        deleted: result.deleted,
      });
      return result;
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.get("/v1/mcp/connections", async (request) => {
    const auth = request.auth!;
    return { connections: await mcp.list(auth.tenantId) };
  });

  app.post("/v1/mcp/connections", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageTools(auth)) return toolsAccessError(reply);
    const body = request.body as McpConnectionInput;
    try {
      const connection = await mcp.create(auth.tenantId, auth.principalId, body);
      await audit(deps.db, auth, "mcp.connection.create", "mcp_connection", connection.id, {
        name: connection.name,
        catalogueId: connection.catalogue_id,
        authType: connection.auth_type,
      });
      reply.code(201);
      return { connection };
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.get("/v1/mcp/connections/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const connection = await mcp.get(auth.tenantId, id);
    if (!connection) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "MCP connection not found" } };
    }
    return { connection };
  });

  app.patch("/v1/mcp/connections/:id", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageTools(auth)) return toolsAccessError(reply);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (body.clientId !== undefined || body.clientSecret !== undefined) {
      reply.code(400);
      return {
        error: {
          code: "MCP_LEGACY_OAUTH_CLIENT_FIELDS",
          message:
            "OAuth app credentials are configured in Settings → OAuth apps or deployment configuration, not on a connection.",
        },
      };
    }
    try {
      const connection = await mcp.update(auth.tenantId, id, body as McpConnectionPatch);
      if (!connection) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "MCP connection not found" } };
      }
      await audit(deps.db, auth, "mcp.connection.update", "mcp_connection", id);
      return { connection };
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.delete("/v1/mcp/connections/:id", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageTools(auth)) return toolsAccessError(reply);
    const { id } = request.params as { id: string };
    try {
      const result = await mcp.delete(auth.tenantId, id);
      await audit(deps.db, auth, "mcp.connection.delete", "mcp_connection", id, result);
      return result;
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.post("/v1/mcp/connections/:id/discover", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageTools(auth)) return toolsAccessError(reply);
    const { id } = request.params as { id: string };
    try {
      const connection = await mcp.discover(auth.tenantId, id, auth.principalId);
      const discovery = await mcp.getDiscoveryState(auth.tenantId, id);
      await audit(deps.db, auth, "mcp.tools.discover", "mcp_connection", id, {
        toolCount: connection.tool_count,
        pendingSnapshotId: discovery?.pending?.id ?? null,
        added: discovery?.diff?.added.map((entry) => entry.name) ?? [],
        changed: discovery?.diff?.changed.map((entry) => entry.name) ?? [],
        removed: discovery?.diff?.removed.map((entry) => entry.name) ?? [],
      });
      return { connection, discovery };
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.get("/v1/mcp/connections/:id/discovery", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const discovery = await mcp.getDiscoveryState(auth.tenantId, id);
    if (!discovery) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "MCP connection not found" } };
    }
    return { discovery };
  });

  app.post("/v1/mcp/connections/:id/discovery/accept", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageTools(auth)) return toolsAccessError(reply);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { snapshotId?: unknown; names?: unknown };
    const snapshotId = typeof body.snapshotId === "string" && body.snapshotId ? body.snapshotId : undefined;
    const names =
      Array.isArray(body.names) && body.names.every((entry): entry is string => typeof entry === "string")
        ? body.names
        : undefined;
    if (body.names !== undefined && !names) {
      reply.code(400);
      return { error: { code: "INVALID_REQUEST", message: "names must be an array of strings" } };
    }
    try {
      const result = await mcp.acceptDiscovery(auth.tenantId, id, {
        snapshotId,
        names,
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "mcp.discovery.accept", "mcp_connection", id, {
        snapshotId: result.snapshot.id,
        acceptedNames: result.snapshot.acceptedNames ?? [],
        affectedDeployments: result.snapshot.diff.affectedDeployments.map(
          (entry) => entry.deploymentId,
        ),
      });
      return { discovery: result.snapshot, connection: result.connection };
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.post("/v1/mcp/connections/:id/discovery/reject", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageTools(auth)) return toolsAccessError(reply);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { snapshotId?: unknown };
    const snapshotId = typeof body.snapshotId === "string" && body.snapshotId ? body.snapshotId : undefined;
    try {
      const snapshot = await mcp.rejectDiscovery(auth.tenantId, id, { snapshotId });
      await audit(deps.db, auth, "mcp.discovery.reject", "mcp_connection", id, {
        snapshotId: snapshot.id,
      });
      return { discovery: snapshot };
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.get("/v1/mcp/connections/:id/tools", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const connection = await mcp.get(auth.tenantId, id);
    if (!connection) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "MCP connection not found" } };
    }
    return { tools: connection.tools ?? [] };
  });

  // ---------------------------------------------------------------------------
  // Unified connection lifecycle (AGT-14)
  // ---------------------------------------------------------------------------

  const validateHttpConnectionUrl = (raw: unknown): string => {
    const value = typeof raw === "string" ? raw.trim() : "";
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new ApiHttpError(400, "INVALID_HTTP_CONNECTION", "baseUrl must be a valid URL", {
        fieldPath: "baseUrl",
        retryable: false,
      });
    }
    if (url.username || url.password) {
      throw new ApiHttpError(400, "INVALID_HTTP_CONNECTION", "baseUrl must not embed credentials", {
        fieldPath: "baseUrl",
        retryable: false,
      });
    }
    const host = url.hostname.toLowerCase();
    const loopback = host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    const privateIpv4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
      throw new ApiHttpError(
        400,
        "INVALID_HTTP_CONNECTION",
        loopback || privateIpv4
          ? "baseUrl must use https, or http only for loopback development endpoints"
          : "baseUrl must use https",
        { fieldPath: "baseUrl", retryable: false },
      );
    }
    return value.replace(/\/$/, "");
  };

  app.get("/v1/connections", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const { limit, cursor } = parsePagination(query);
    const kindFilter = typeof query.kind === "string" && query.kind ? query.kind : null;
    const binding = scopedCursorBinding(auth, scope.environmentId, { kind: kindFilter }, scope.grantIds);
    const position = cursor ? cursorCodec.decode(cursor, binding) : undefined;
    const all = await listUnifiedConnections(deps.db, deps.config, scope.tenantId, {
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      legacyDefault: legacyDefaultAllowed(scope),
    });
    const filtered = (kindFilter ? all.filter((item) => item.kind === kindFilter) : all).filter((item) => {
      if (!position) return true;
      const cursorKind = position.sort.split("\u0000")[0] ?? "";
      const cursorName = position.sort.split("\u0000").slice(1).join("\u0000");
      if (item.kind !== cursorKind) return item.kind > cursorKind;
      if (item.name !== cursorName) return item.name > cursorName;
      return item.id > position.id;
    });
    const page = filtered.slice(0, limit + 1);
    const hasMore = page.length > limit;
    const items = hasMore ? page.slice(0, limit) : page;
    const last = items.at(-1);
    return {
      connections: items,
      ...(hasMore && last
        ? {
            nextCursor: cursorCodec.encode(binding, {
              sort: `${last.kind}\u0000${last.name}`,
              id: last.id,
            }),
          }
        : {}),
    };
  });

  app.get("/v1/connections/:id", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const connection = await getUnifiedConnection(deps.db, deps.config, scope.tenantId, id, {
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      legacyDefault: legacyDefaultAllowed(scope),
    });
    if (!connection) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "connection not found" } };
    }
    return { connection };
  });

  app.get("/v1/connections/:id/dependencies", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const connection = await getUnifiedConnection(deps.db, deps.config, scope.tenantId, id, {
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      legacyDefault: legacyDefaultAllowed(scope),
    });
    if (!connection) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "connection not found" } };
    }
    return { dependencies: connection.dependencies };
  });

  app.post("/v1/connections/:id/test", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    if (!canManageConnection(auth, id)) return toolsAccessError(reply);
    const result = await testUnifiedConnection(deps.db, deps.config, webSearch, auth.tenantId, id);
    if (!result) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "connection not found" } };
    }
    const parsed = parseConnectionId(id);
    await audit(deps.db, auth, "connection.test", "connection", id, {
      kind: parsed?.kind ?? null,
      ok: result.ok,
      status: result.status,
    });
    return { result };
  });

  const credentialRotationError = (reply: FastifyReply, error: unknown) => {
    if (error instanceof CredentialRotationError) {
      reply.code(error.statusCode);
      return {
        error: { code: error.code, message: error.message, requestId: reply.request.id },
      };
    }
    throw error;
  };

  app.get("/v1/connections/:id/rotations", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    if (!canManageConnection(auth, id)) return toolsAccessError(reply);
    const rotations = await listConnectionRotations(deps.db, auth.tenantId, id);
    if (!rotations) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "connection not found" } };
    }
    return { rotations };
  });

  app.post("/v1/connections/:id/rotate", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    if (!canManageConnection(auth, id)) return toolsAccessError(reply);
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.expectedVersion !== "number" || !Number.isInteger(body.expectedVersion) || body.expectedVersion < 0) {
      reply.code(400);
      return {
        error: {
          code: "INVALID_ROTATION",
          message: "expectedVersion (current credential version) is required",
          requestId: request.id,
        },
      };
    }
    try {
      const result = await rotateConnectionCredential(deps.db, deps.config, webSearch, auth.tenantId, id, {
        ...(typeof body.apiKey === "string" ? { apiKey: body.apiKey } : {}),
        ...(typeof body.token === "string" ? { token: body.token } : {}),
        ...(typeof body.secretRefId === "string" ? { secretRefId: body.secretRefId } : {}),
        ...(typeof body.reference === "string" ? { reference: body.reference } : {}),
        ...(typeof body.provider === "string" ? { provider: body.provider } : {}),
        ...(typeof body.baseUrl === "string" ? { baseUrl: body.baseUrl } : {}),
        expectedVersion: body.expectedVersion,
      }, auth.principalId);
      await audit(deps.db, auth, "connection.rotate", "connection", id, {
        rotationId: result.rotationId,
        credentialVersion: result.credentialVersion,
      });
      return { rotationId: result.rotationId, credentialVersion: result.credentialVersion };
    } catch (error) {
      if (error instanceof CredentialRotationError) {
        await audit(deps.db, auth, "connection.rotate_failed", "connection", id, {
          reasonCode: error.code,
        }).catch(() => undefined);
      }
      return credentialRotationError(reply, error);
    }
  });

  app.post("/v1/connections/:id/revoke", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    if (!canManageConnection(auth, id)) return toolsAccessError(reply);
    const body = (request.body ?? {}) as { reason?: unknown };
    try {
      const result = await revokeConnectionCredential(deps.db, deps.config, auth.tenantId, id, {
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
        principalId: auth.principalId,
      });
      await audit(deps.db, auth, "connection.revoke", "connection", id, {});
      return result;
    } catch (error) {
      return credentialRotationError(reply, error);
    }
  });

  app.post("/v1/http-connections", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    if (!canManageTools(auth) || auth.tenantId !== scope.tenantId) return toolsAccessError(reply);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 200) {
      throw new ApiHttpError(400, "INVALID_HTTP_CONNECTION", "name is required", {
        fieldPath: "name",
        retryable: false,
      });
    }
    const baseUrl = validateHttpConnectionUrl(body.baseUrl);
    const healthPath = parseHttpConnectionHealthPath(body.healthPath);
    const { input: authInput } = extractHttpConnectionAuthInput(body);
    const preparedAuth = await prepareHttpConnectionAuth(deps.db, deps.config, scope.tenantId, authInput);
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: "POST /v1/http-connections",
      payload: { name, baseUrl, healthPath, auth: hashAuthInputForIdempotency(authInput) },
      run: async (client) => {
        const duplicate = await client.query(
          `select id from http_connections where tenant_id = $1 and lower(name) = lower($2)`,
          [scope.tenantId, name],
        );
        if (duplicate.rows.length > 0) {
          throw new ApiHttpError(409, "HTTP_CONNECTION_EXISTS", "An HTTP connection with that name already exists", {
            fieldPath: "name",
            retryable: false,
          });
        }
        const id = randomUUID();
        const inserted = await client.query<Record<string, unknown>>(
          `insert into http_connections(
             id, tenant_id, project_id, environment_id, name, base_url, health_path,
             auth_type, auth_config, auth_secret_ref_id, encrypted_secret, test_proof,
             created_by_principal_id
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, 'none', $12)
           returning *`,
          [
            id,
            scope.tenantId,
            scope.projectId,
            scope.environmentId,
            name,
            baseUrl,
            healthPath,
            preparedAuth.authType,
            JSON.stringify(preparedAuth.authConfig),
            preparedAuth.authSecretRefId,
            preparedAuth.encryptedSecret,
            auth.principalId,
          ],
        );
        await audit(client, auth, "http_connection.create", "http_connection", id, {
          name,
          baseUrl,
          authType: preparedAuth.authType,
        });
        return {
          status: 201,
          resourceId: id,
          body: { connection: serializeHttpConnection(inserted.rows[0]!) },
        };
      },
    });
    reply.code(result.status);
    reply.header("etag", etagForRevision(1));
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.get("/v1/http-connections", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const query = request.query as Record<string, unknown>;
    const { limit, cursor } = parsePagination(query);
    const binding = scopedCursorBinding(
      auth,
      scope.environmentId,
      { projectId: scope.projectId, workspaceTenantId: scope.tenantId },
      scope.grantIds,
    );
    const position = cursor ? cursorCodec.decode(cursor, binding) : undefined;
    const rows = await deps.db.query<Record<string, unknown>>(
      `select * from http_connections h
       where ${scopeFilterSql(scope, "h", { tenant: 1, project: 2, environment: 3, legacyDefault: 4 })}
         and (
           $5::timestamptz is null
           or h.created_at < $5::timestamptz
           or (h.created_at = $5::timestamptz and h.id < $6)
         )
       order by h.created_at desc, h.id desc
       limit $7`,
      [
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        legacyDefaultAllowed(scope),
        position?.sort ?? null,
        position?.id ?? null,
        limit + 1,
      ],
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    return {
      connections: page.map(serializeHttpConnection),
      ...(hasMore && last
        ? {
            nextCursor: cursorCodec.encode(binding, {
              sort: new Date(last.created_at as string | Date).toISOString(),
              id: String(last.id),
            }),
          }
        : {}),
    };
  });

  app.get("/v1/http-connections/:id", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const row = await deps.db.one<Record<string, unknown>>(
      `select * from http_connections h
       where h.id = $1 and ${scopeFilterSql(scope, "h", {
         tenant: 2,
         project: 3,
         environment: 4,
         legacyDefault: 5,
       })}`,
      [id, scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope)],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "HTTP connection not found" } };
    }
    reply.header("etag", etagForRevision(Number(row.revision)));
    return { connection: serializeHttpConnection(row) };
  });

  app.patch("/v1/http-connections/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const expected = parseExpectedRevision(request, body);
    if (expected === undefined) {
      throw new ApiHttpError(400, "REVISION_REQUIRED", "If-Match or revision is required", {
        fieldPath: "revision",
        retryable: false,
      });
    }
    const name =
      body.name === undefined
        ? undefined
        : typeof body.name === "string" && body.name.trim()
          ? body.name.trim()
          : (() => {
              throw new ApiHttpError(400, "INVALID_HTTP_CONNECTION", "name must be non-empty", {
                fieldPath: "name",
                retryable: false,
              });
            })();
    const baseUrl = body.baseUrl === undefined ? undefined : validateHttpConnectionUrl(body.baseUrl);
    const healthPathProvided = body.healthPath !== undefined;
    const healthPath = healthPathProvided ? parseHttpConnectionHealthPath(body.healthPath) : null;
    const { provided: authProvided, input: authInput } = extractHttpConnectionAuthInput(body);
    const preparedAuth = authProvided
      ? await prepareHttpConnectionAuth(deps.db, deps.config, auth.tenantId, authInput)
      : undefined;
    const result = await executeIdempotentMutation(deps.db, request, auth, {
      scope: `PATCH /v1/http-connections/${id}`,
      payload: {
        name,
        baseUrl,
        healthPathProvided,
        healthPath,
        authProvided,
        ...(authProvided ? { auth: hashAuthInputForIdempotency(authInput) } : {}),
        expected,
      },
      run: async (client) => {
        const current = await client.query<Record<string, unknown>>(
          `select * from http_connections where id = $1 for update`,
          [id],
        );
        const row = current.rows[0];
        if (!row || row.tenant_id !== auth.tenantId) {
          throw new ApiHttpError(404, "NOT_FOUND", "HTTP connection not found", { retryable: false });
        }
        if (!canManageTools(auth) || auth.tenantId !== String(row.tenant_id)) {
          throw new ApiHttpError(403, "FORBIDDEN", "tools:write permission or admin role required", {
            retryable: false,
          });
        }
        if (Number(row.revision) !== expected) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "HTTP connection was updated concurrently", {
            retryable: false,
            details: { currentRevision: Number(row.revision) },
          });
        }
        if (name !== undefined) {
          const duplicate = await client.query(
            `select id from http_connections where tenant_id = $1 and lower(name) = lower($2) and id <> $3`,
            [auth.tenantId, name, id],
          );
          if (duplicate.rows.length > 0) {
            throw new ApiHttpError(409, "HTTP_CONNECTION_EXISTS", "An HTTP connection with that name already exists", {
              fieldPath: "name",
              retryable: false,
            });
          }
        }
        const updated = await client.query<Record<string, unknown>>(
          `update http_connections
           set name = coalesce($2, name),
               base_url = coalesce($3, base_url),
               health_path = case when $4::boolean then $5::text else health_path end,
               auth_type = case when $6::boolean then $7::text else auth_type end,
               auth_config = case when $6::boolean then $8::jsonb else auth_config end,
               auth_secret_ref_id = case when $6::boolean then $9::text else auth_secret_ref_id end,
               encrypted_secret = case when $6::boolean then $10::text else encrypted_secret end,
               status = case when $2 is not null or $3 is not null or $6::boolean then 'unavailable' else status end,
               test_proof = case when $3 is not null or $6::boolean then 'none' else test_proof end,
               revision = revision + 1,
               updated_at = now()
           where id = $1 and revision = $11
           returning *`,
          [
            id,
            name ?? null,
            baseUrl ?? null,
            healthPathProvided,
            healthPath,
            authProvided,
            preparedAuth?.authType ?? null,
            preparedAuth ? JSON.stringify(preparedAuth.authConfig) : null,
            preparedAuth?.authSecretRefId ?? null,
            preparedAuth?.encryptedSecret ?? null,
            expected,
          ],
        );
        if (updated.rows.length === 0) {
          throw new ApiHttpError(409, "REVISION_CONFLICT", "HTTP connection was updated concurrently", { retryable: false });
        }
        const next = updated.rows[0]!;
        await audit(client, auth, "http_connection.update", "http_connection", id, {
          revision: Number(next.revision),
          ...(preparedAuth ? { authType: preparedAuth.authType } : {}),
        });
        return { status: 200, resourceId: id, body: { connection: serializeHttpConnection(next) } };
      },
    });
    reply.code(result.status);
    reply.header("etag", etagForRevision(result.body.connection.revision));
    if (result.replayed) reply.header("idempotency-replayed", "true");
    return result.body;
  });

  app.delete("/v1/http-connections/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const row = await deps.db.one<Record<string, unknown>>(
      `select * from http_connections where id = $1`,
      [id],
    );
    if (!row || row.tenant_id !== auth.tenantId) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "HTTP connection not found" } };
    }
    if (!canManageTools(auth) || auth.tenantId !== String(row.tenant_id)) return toolsAccessError(reply);
    const refs = await deps.db.one<{ count: number }>(
      `select count(*)::int as count from tools where http_connection_id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    const references = refs?.count ?? 0;
    if (references > 0) {
      await deps.db.query(
        `update http_connections set status = 'disabled', revision = revision + 1, updated_at = now() where id = $1`,
        [id],
      );
      await audit(deps.db, auth, "http_connection.disable", "http_connection", id, { references });
      return { deleted: false, disabled: true, references };
    }
    await deps.db.query(`delete from http_connections where id = $1 and tenant_id = $2`, [id, auth.tenantId]);
    await audit(deps.db, auth, "http_connection.delete", "http_connection", id, { references });
    return { deleted: true, disabled: false, references };
  });

  app.get("/v1/http-connections/:id/dependencies", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const row = await deps.db.one<Record<string, unknown>>(
      `select h.id from http_connections h
       where h.id = $1 and ${scopeFilterSql(scope, "h", {
         tenant: 2,
         project: 3,
         environment: 4,
         legacyDefault: 5,
       })}`,
      [id, scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope)],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "HTTP connection not found" } };
    }
    const dependencies = await getHttpConnectionDependencies(deps.db, scope.tenantId, id);
    return { dependencies };
  });

  app.post("/v1/http-connections/:id/test", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "tools:write", requestedScope(request));
    if (!canManageTools(auth) || auth.tenantId !== scope.tenantId) return toolsAccessError(reply);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (body.path !== undefined && typeof body.path !== "string") {
      throw new ApiHttpError(400, "INVALID_HTTP_CONNECTION", "path must be a string", {
        fieldPath: "path",
        retryable: false,
      });
    }
    let method: "GET" | "HEAD" | undefined;
    if (body.method !== undefined) {
      const normalized = typeof body.method === "string" ? body.method.toUpperCase() : "";
      if (normalized !== "GET" && normalized !== "HEAD") {
        throw new ApiHttpError(400, "INVALID_HTTP_CONNECTION", "method must be GET or HEAD", {
          fieldPath: "method",
          retryable: false,
        });
      }
      method = normalized;
    }
    const result = await testHttpConnection(deps.db, deps.config, scope.tenantId, id, {
      ...(body.path !== undefined ? { path: body.path } : {}),
      ...(method !== undefined ? { method } : {}),
    });
    if (!result) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "HTTP connection not found" } };
    }
    await audit(deps.db, auth, "http_connection.test", "http_connection", id, {
      ok: result.ok,
      status: result.status,
      verificationState: result.verificationState,
      proof: result.proof,
    });
    return { result };
  });

  app.post("/v1/http-connections/:id/rotate", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    if (!canManageTools(auth) || auth.tenantId !== scope.tenantId) return toolsAccessError(reply);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const expectedRevision = parseExpectedRevision(request, body);
    const { input: authInput } = extractHttpConnectionAuthInput(body);
    if (body.testPath !== undefined && typeof body.testPath !== "string") {
      throw new ApiHttpError(400, "INVALID_HTTP_CONNECTION", "testPath must be a string", {
        fieldPath: "testPath",
        retryable: false,
      });
    }
    const rotated = await rotateHttpConnectionCredential(deps.db, deps.config, scope.tenantId, id, {
      ...authInput,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      principalId: auth.principalId,
      ...(body.testPath !== undefined ? { testPath: body.testPath } : {}),
    });
    await audit(deps.db, auth, "http_connection.rotate", "http_connection", id, {
      rotationId: rotated.rotationId,
      credentialVersion: rotated.credentialVersion,
      authType: rotated.connection.authType,
      probed: rotated.probed,
      proof: rotated.proof,
    });
    reply.header("etag", etagForRevision(rotated.connection.revision));
    return rotated;
  });

  app.post("/v1/mcp/connections/:id/oauth/start", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageTools(auth)) return toolsAccessError(reply);
    const { id } = request.params as { id: string };
    try {
      const result = await mcp.startOAuth(auth.tenantId, auth.principalId, id);
      await audit(deps.db, auth, "mcp.oauth.start", "mcp_connection", id, {
        status: result.status,
      });
      return result;
    } catch (error) {
      return mcpError(reply, error);
    }
  });

  app.post("/v1/mcp/connections/:id/oauth/disconnect", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageTools(auth)) return toolsAccessError(reply);
    const { id } = request.params as { id: string };
    const connection = await mcp.disconnect(auth.tenantId, id);
    if (!connection) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "MCP connection not found" } };
    }
    await audit(deps.db, auth, "mcp.oauth.disconnect", "mcp_connection", id);
    return { connection };
  });

  app.get("/v1/mcp/health", async (request) => {
    const auth = request.auth!;
    return { health: await mcp.health(auth.tenantId) };
  });

  const escapeCallbackHtml = (value: string): string =>
    value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

  const renderMcpOAuthCallbackPage = (input: { ok: boolean; title: string; detail: string }): string => {
    const title = escapeCallbackHtml(input.title);
    const detail = escapeCallbackHtml(input.detail);
    const badgeColor = input.ok ? "#16a34a" : "#dc2626";
    const symbol = input.ok ? "&#10003;" : "!";
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: Canvas;
    color: CanvasText;
  }
  .card {
    max-width: 420px;
    width: 100%;
    padding: 28px;
    border-radius: 14px;
    border: 1px solid color-mix(in srgb, CanvasText 14%, transparent);
    background: color-mix(in srgb, Canvas 94%, CanvasText 6%);
    text-align: center;
  }
  .icon {
    width: 44px;
    height: 44px;
    margin: 0 auto 14px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 22px;
    font-weight: 700;
    color: #fff;
    background: ${badgeColor};
  }
  h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
  p { margin: 0 0 20px; font-size: 14px; line-height: 1.5; opacity: 0.8; overflow-wrap: anywhere; }
  button {
    padding: 9px 18px;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, CanvasText 18%, transparent);
    background: Canvas;
    color: CanvasText;
    font: inherit;
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
  }
  button:hover { background: color-mix(in srgb, CanvasText 8%, Canvas); }
</style>
</head>
<body>
  <main class="card">
    <div class="icon" aria-hidden="true">${symbol}</div>
    <h1>${title}</h1>
    <p>${detail}</p>
    <button type="button" onclick="window.close()">Close tab</button>
  </main>
</body>
</html>`;
  };

  app.get("/v1/mcp/oauth/callback", async (request, reply) => {
    reply.header("cache-control", "no-store");
    reply.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'");
    const query = request.query as {
      code?: string;
      state?: string;
      error?: string;
      error_description?: string;
      iss?: string;
    };
    if (query.error) {
      const message = query.error_description ?? query.error;
      reply.code(400).type("text/html; charset=utf-8");
      return renderMcpOAuthCallbackPage({
        ok: false,
        title: "Connection failed",
        detail: message,
      });
    }
    if (!query.code || !query.state) {
      reply.code(400);
      return { error: { code: "MCP_OAUTH_CALLBACK", message: "code and state are required" } };
    }
    try {
      const result = await mcp.finishOAuth(query.state, query.code, query.iss);
      await audit(
        deps.db,
        { tenantId: result.tenantId, principalId: "mcp-oauth" },
        "mcp.oauth.callback",
        "mcp_connection",
        result.connectionId,
        { connectionName: result.connectionName },
      );
      reply.code(200).type("text/html; charset=utf-8");
      return renderMcpOAuthCallbackPage({
        ok: true,
        title: `${result.connectionName} connected`,
        detail: "You can close this tab and return to Nexus.",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reply.code(400).type("text/html; charset=utf-8");
      return renderMcpOAuthCallbackPage({
        ok: false,
        title: "Connection failed",
        detail: message,
      });
    }
  });

  app.get("/oauth/client-metadata.json", async (_request, reply) => {
    const document = mcp.clientMetadataDocument();
    if (!document) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "CIMD is only available over HTTPS" } };
    }
    reply.header("cache-control", "public, max-age=3600");
    reply.type("application/json");
    return document;
  });

  app.get("/v1/api-keys/:hash/preview", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { hash } = request.params as { hash: string };
    const row = await deps.db.one<{
      key_hash: string;
      label: string | null;
      principal_id: string;
      grants: string[] | null;
      expires_at: Date | null;
      revoked_at: Date | null;
      project_id: string | null;
      principal_grants: string[];
      role: string;
    }>(
      `select k.key_hash, k.label, k.principal_id, k.grants, k.expires_at, k.revoked_at,
              k.project_id, p.grants as principal_grants, p.role
       from api_keys k join principals p on p.id = k.principal_id
       where k.key_hash = $1 and k.tenant_id = $2`,
      [hash, auth.tenantId],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "api key not found" } };
    }
    const effectiveGrants = row.grants ?? row.principal_grants ?? [];
    const has = (permission: string) => grantsSatisfy(effectiveGrants, [permission]);
    const reach = workspacePermissions({ grants: effectiveGrants, role: row.role });
    return {
      preview: {
        hashPrefix: `${row.key_hash.slice(0, 8)}…`,
        label: row.label,
        principalId: row.principal_id,
        role: row.role,
        projectId: row.project_id ?? null,
        grants: effectiveGrants,
        grantsInherited: row.grants === null,
        expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : null,
        revoked: row.revoked_at !== null,
        reach: {
          canReadAgents: reach.read,
          canAuthorAgents: reach.author,
          canTestAgents: reach.test,
          canWriteAgents: has("agents:write"),
          canActivateDeployments: reach.deploy,
          canInvokeAgents: reach.invoke,
          canMintEmbeddedSessions: has("agents:write"),
          canManageApiKeys: row.role === "admin",
          canReadAudit: row.role === "admin",
          canManageUsers: row.role === "admin",
        },
      },
    };
  });

  app.get("/v1/principals", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const principals = await deps.db.query(
      `select id, tenant_id, name, grants, role, created_at from principals
       where tenant_id = $1 order by created_at asc`,
      [auth.tenantId],
    );
    return { principals };
  });

  const ACTIVE_GRANT_PATTERN = /^(\*|[a-z][a-z0-9_-]*:[a-z*_][a-z0-9_*-]*)$/;

  app.post("/v1/api-keys", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = (request.body ?? {}) as {
      label?: string;
      expiresAt?: string;
      principalId?: string;
      grants?: string[];
      projectId?: string | null;
    };
    let expiresAt: Date | undefined;
    try {
      expiresAt = parseApiKeyExpiry(body.expiresAt);
    } catch (error) {
      return uiError(reply, 400, "INVALID_EXPIRY", error instanceof Error ? error.message : String(error));
    }
    const principalId =
      typeof body.principalId === "string" && body.principalId ? body.principalId : auth.principalId;
    const principal = await deps.db.one<{ id: string }>(
      `select id from principals where id = $1 and tenant_id = $2`,
      [principalId, auth.tenantId],
    );
    if (!principal) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "principal not found" } };
    }
    let keyGrants: string[] | null = null;
    if (body.grants !== undefined) {
      if (!Array.isArray(body.grants) || body.grants.some((grant) => typeof grant !== "string" || !ACTIVE_GRANT_PATTERN.test(grant))) {
        reply.code(400);
        return { error: { code: "INVALID_GRANTS", message: "grants must be an array of permission strings" } };
      }
      keyGrants = [...new Set(body.grants)];
      if (auth.role !== "admin" && !grantsSatisfy(auth.grants, keyGrants)) {
        reply.code(403);
        return { error: { code: "FORBIDDEN", message: "cannot grant permissions the caller does not hold" } };
      }
    }
    let restrictedProjectId: string | null = null;
    if (body.projectId !== undefined && body.projectId !== null) {
      if (typeof body.projectId !== "string" || !body.projectId.trim()) {
        reply.code(400);
        return { error: { code: "INVALID_PROJECT", message: "projectId must be a project id or null" } };
      }
      const project = await deps.db.one<{ id: string }>(
        `select id from projects where id = $1 and tenant_id = $2 and archived_at is null`,
        [body.projectId.trim(), auth.tenantId],
      );
      if (!project) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "project not found" } };
      }
      restrictedProjectId = project.id;
    }
    const raw = `sk_${crypto.randomUUID().replace(/-/g, "")}`;
    const hash = hashApiKey(raw);
    await deps.db.query(
      `insert into api_keys(key_hash, tenant_id, principal_id, label, expires_at, grants, project_id)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [
        hash,
        auth.tenantId,
        principalId,
        body.label ?? "api-key",
        expiresAt ?? null,
        keyGrants ? JSON.stringify(keyGrants) : null,
        restrictedProjectId,
      ],
    );
    await audit(deps.db, auth, "api_key.create", "api_key", hash, {
      label: body.label ?? "api-key",
      principalId,
      grants: keyGrants,
      projectId: restrictedProjectId,
      expiresAt: expiresAt?.toISOString() ?? null,
    });
    return {
      key: raw,
      hash,
      label: body.label ?? "api-key",
      principalId,
      projectId: restrictedProjectId,
      grants: keyGrants,
      expiresAt: expiresAt?.toISOString() ?? null,
    };
  });

  app.get("/v1/api-keys", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return {
      keys: await deps.db.query(
        `select key_hash, label, principal_id, grants, project_id, created_at, revoked_at, expires_at, last_used_at
         from api_keys where tenant_id = $1 and label <> 'ui-login'
         order by created_at desc`,
        [auth.tenantId],
      ),
    };
  });

  app.post("/v1/api-keys/:hash/rotate", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { hash } = request.params as { hash: string };
    const existing = await deps.db.one<{
      principal_id: string;
      label: string | null;
      expires_at: Date | null;
      grants: string[] | null;
      project_id: string | null;
    }>(
      `select principal_id, label, expires_at, grants, project_id from api_keys
       where key_hash = $1 and tenant_id = $2 and revoked_at is null`,
      [hash, auth.tenantId],
    );
    if (!existing) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "api key not found" } };
    }
    const raw = `sk_${crypto.randomUUID().replace(/-/g, "")}`;
    const newHash = hashApiKey(raw);
    await deps.db.tx(async (client) => {
      await client.query(`update api_keys set revoked_at = now() where key_hash = $1`, [hash]);
      await client.query(
        `insert into api_keys(key_hash, tenant_id, principal_id, label, expires_at, grants, project_id)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
        [
          newHash,
          auth.tenantId,
          existing.principal_id,
          existing.label ?? "rotated",
          existing.expires_at,
          existing.grants ? JSON.stringify(existing.grants) : null,
          existing.project_id,
        ],
      );
    });
    return {
      key: raw,
      hash: newHash,
      rotatedFrom: hash,
      projectId: existing.project_id,
      expiresAt: existing.expires_at?.toISOString() ?? null,
    };
  });

  app.delete("/v1/api-keys/:hash", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { hash } = request.params as { hash: string };
    const updated = await deps.db.one(
      `update api_keys set revoked_at = now() where key_hash = $1 and tenant_id = $2 returning key_hash`,
      [hash, auth.tenantId],
    );
    if (!updated) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "api key not found" } };
    }
    await audit(deps.db, auth, "api_key.revoke", "api_key", hash);
    return { revoked: true, hash };
  });

  app.post("/v1/secret-refs", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = request.body as {
      name?: string;
      provider?: string;
      reference?: string;
      resolverId?: string | null;
      projectId?: string | null;
      environmentId?: string | null;
    };
    if (!body?.name || !body.reference || (!body.provider && !body.resolverId)) {
      return { error: { code: "INVALID_SECRET_REF", message: "name, provider, and reference are required" } };
    }
    const resolverId = typeof body.resolverId === "string" && body.resolverId.trim() ? body.resolverId.trim() : null;
    let provider = body.provider?.trim() ?? "";
    if (resolverId) {
      if (deps.config.enterprise?.secretResolversEnabled !== true) {
        throw new ApiHttpError(403, "ENTERPRISE_SECRET_RESOLVERS_DISABLED", "secret resolver adapter is not enabled", {
          retryable: false,
        });
      }
      const resolver = await getSecretResolver(deps.db, auth.tenantId, resolverId).catch((error) => {
        if (error instanceof SecretResolverError) {
          throw new ApiHttpError(error.status ?? 400, error.code, error.message, { retryable: false });
        }
        throw error;
      });
      if (!resolver) throw new ApiHttpError(404, "SECRET_RESOLVER_NOT_FOUND", "secret resolver not found", { retryable: false });
      if (!provider) provider = resolver.provider;
      if (provider !== resolver.provider && provider !== "external") {
        throw new ApiHttpError(400, "INVALID_SECRET_REF", "provider must match the selected resolver provider", {
          fieldPath: "provider",
          retryable: false,
        });
      }
    } else if (!["env", "file", "vault"].includes(provider)) {
      return { error: { code: "UNSUPPORTED_SECRET_PROVIDER", message: "provider must be env, file, or vault" } };
    }
    const projectId = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : null;
    const environmentId =
      typeof body.environmentId === "string" && body.environmentId.trim() ? body.environmentId.trim() : null;
    if (projectId || environmentId) {
      const scope = await resolveScope(deps.db, auth, "tools:write", requestedScope(request));
      if (
        (projectId && projectId !== scope.projectId) ||
        (environmentId && environmentId !== scope.environmentId)
      ) {
        throw new ApiHttpError(400, "INVALID_SECRET_REF", "secret reference scope must match the requested scope", {
          retryable: false,
        });
      }
    }
    const id = randomUUID();
    await deps.db.query(
      `insert into secret_refs(id, tenant_id, name, provider, reference, resolver_id, project_id, environment_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, auth.tenantId, body.name, provider, body.reference, resolverId, projectId, environmentId],
    );
    await audit(deps.db, auth, "secret_ref.create", "secret_ref", id, {
      name: body.name,
      provider,
      resolverId,
      projectId,
      environmentId,
    });
    return { id, name: body.name, provider, reference: body.reference, resolverId, projectId, environmentId };
  });

  app.get("/v1/secret-refs", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return {
      secretRefs: await deps.db.query(
        `select id, name, provider, reference, resolver_id as "resolverId",
                project_id as "projectId", environment_id as "environmentId", created_at
         from secret_refs where tenant_id = $1 order by name`,
        [auth.tenantId],
      ),
    };
  });

  const activeChatRuns = async (
    tenantId: string,
    sessionId: string,
    excludeRunId?: string | null,
  ): Promise<Array<{ id: string; status: string }>> =>
    deps.db.query<{ id: string; status: string }>(
      `select id, status from runs
       where tenant_id = $1 and session_id = $2
         and status = any($3::text[])
         and ($4::text is null or id <> $4)
       order by created_at asc, id asc`,
      [tenantId, sessionId, [...ACTIVE_RUN_STATUSES], excludeRunId ?? null],
    );

  const resolveChatAccess = async (
    auth: AuthContext,
    sessionId: string,
    mode: "read" | "write",
    permission: string,
    requested: ReturnType<typeof requestedScope>,
    options: { includeDeleted?: boolean } = {},
  ): Promise<{ row: Record<string, any>; scope: ResolvedScope } | undefined> => {
    const owned = await resolveOwnedSessionRow(auth, sessionId, {
      allowDeleted: options.includeDeleted,
      allowAdminRead: mode === "read" && auth.role === "admin",
    });
    if (!owned) return undefined;
    const scope = await sessionScopeForAuth(auth, sessionId, mode, permission, requested);
    const scopeRow = owned.root_row ?? owned;
    if (!resourceInScope(scopeRow, scope)) {
      throw new ApiHttpError(404, "NOT_FOUND", "session not found", { retryable: false });
    }
    return { row: owned, scope };
  };

  /**
   * One access check shared by live activity SSE, activity replay, approval
   * decisions and transcript summaries: tenant + chat ownership (or admin
   * read) + project/environment scope + workspace agent visibility.
   */
  async function resolveRunActivityAccess(
    auth: AuthContext,
    runId: string,
    request: FastifyRequest,
  ): Promise<{ run: RunRow; access: { row: Record<string, any>; scope: ResolvedScope } } | undefined> {
    const run = await deps.db.one<RunRow>(
      `select * from runs where id = $1 and tenant_id = $2`,
      [runId, auth.tenantId],
    );
    if (!run) return undefined;
    const access = await resolveChatAccess(
      auth,
      run.session_id,
      "read",
      "runs:read",
      requestedScope(request),
    );
    if (!access) return undefined;
    return { run, access };
  }

  const requireDraftTestPermission = (auth: AuthContext, scope: ResolvedScope): void => {
    const perms = workspacePermissions(
      auth,
      scope.via === "operator-grant"
        ? { via: "operator-grant", grantPermissions: scope.grantPermissions }
        : {},
    );
    if (!perms.test) {
      throw new ApiHttpError(403, "FORBIDDEN", "agents:test (or legacy agents:write) grant is required to test drafts", {
        retryable: false,
      });
    }
  };

  const chatClientRequestKey = (
    body: Record<string, unknown>,
    request: FastifyRequest,
  ): string | undefined => {
    // Keep the legacy body idempotencyKey contract separate: it returns the
    // original run regardless of a retry's content. clientRequestId (or the
    // header used by the SDK) is the content-sensitive chat request receipt.
    const rawBody = body.clientRequestId ?? body.requestId;
    const rawHeader = request.headers["idempotency-key"];
    const value =
      typeof rawBody === "string" && rawBody.trim()
        ? rawBody.trim()
        : typeof rawHeader === "string" && rawHeader.trim()
          ? rawHeader.trim()
          : Array.isArray(rawHeader) && rawHeader[0]?.trim()
            ? rawHeader[0].trim()
            : undefined;
    if (!value) return undefined;
    if (value.length > 200) {
      throw new ApiHttpError(400, "INVALID_CLIENT_REQUEST_ID", "clientRequestId must be 1-200 characters", {
        fieldPath: "clientRequestId",
        retryable: false,
      });
    }
    return value;
  };

  const chatRequestHash = (
    operation: string,
    payload: Record<string, unknown>,
  ): string => sha256Json({ operation, payload });

  const findChatRequest = async (
    tenantId: string,
    ownerPrincipalId: string,
    clientRequestId: string,
  ) =>
    deps.db.one<{
      request_hash: string;
      session_id: string;
      run_id: string | null;
    }>(
      `select request_hash, session_id, run_id from chat_requests
       where tenant_id = $1 and owner_principal_id = $2 and client_request_id = $3`,
      [tenantId, ownerPrincipalId, clientRequestId],
    );

  const chatTurnResponse = async (
    tenantId: string,
    sessionId: string,
    runId: string | null,
    extras: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> => {
    const run = runId
      ? await deps.db.one<RunRow>(`select * from runs where id = $1 and tenant_id = $2`, [runId, tenantId])
      : undefined;
    return {
      sessionId,
      id: sessionId,
      ...(runId ? { runId } : {}),
      status: run?.status ?? extras.status ?? "accepted",
      runStatus: run?.status ?? extras.status ?? "accepted",
      ...(run ? { attempt: Number((run as unknown as { attempt?: number }).attempt ?? 1) } : {}),
      ...(run
        ? {
            deploymentId: run.deployment_id ?? null,
            version: run.agent_version ?? null,
            versionSource: run.version_source ?? null,
          }
        : {}),
      ...extras,
    };
  };

  app.post("/v1/sessions/:id/sessions", async (request, reply) => {
    const auth = request.auth!;
    const { id: parentId } = request.params as { id: string };
    const parentAccess = await resolveChatAccess(
      auth,
      parentId,
      "write",
      "sessions:write",
      requestedScope(request),
    );
    if (!parentAccess) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await assertBudgetAvailable({ tenantId: auth.tenantId });
    try {
      await checkQuota(deps.db, auth.tenantId, "sessions");
    } catch (error) {
      if (error instanceof QuotaExceededError) return quotaRejected(reply, error);
      throw error;
    }
    const id = parentId;
    const body = request.body as { agentId?: string; message?: string };
    if (!body?.agentId || !body.message?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "agentId and message are required" } };
    }
    const agentId = body.agentId;
    const sessionContent = body.message.trim();
    const parent = await deps.db.one<{
      kind: string;
      root_session_id: string | null;
      deployment_id: string | null;
    }>(
      `select kind, root_session_id, deployment_id
       from sessions where session_id = $1 and tenant_id = $2`,
      [id, auth.tenantId],
    );
    if (!parent) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const version = await deps.db.one<{ id: string; config: AgentVersionConfig }>(
      `select av.id, av.config from agent_versions av join agents a on a.id = av.agent_id
       where a.tenant_id = $1 and av.agent_id = $2 and av.published = true
       order by av.version desc limit 1`,
      [auth.tenantId, agentId],
    );
    if (!version) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent version not found" } };
    }
    // AGT-09: delegated child work inherits only the intersection of the
    // caller's grants and the grants the child's own tools require.
    const boundGrants = await deps.db.query<{ grants: string[] }>(
      `select avt.grants from agent_version_tools avt
       join tools t on t.id = avt.tool_id
       where avt.version_id = $1 and t.tenant_id = $2`,
      [version.id, auth.tenantId],
    );
    const childRequiredGrants = new Set<string>([
      ...(version.config.tools ?? []).flatMap((tool) => tool.requiredGrants ?? []),
      ...boundGrants.flatMap((row) => row.grants ?? []),
    ]);
    const childGrants = intersectAccessGrants(auth.grants, childRequiredGrants);
    const childAccessControls = await resolveAccessControls(deps.db, {
      tenantId: auth.tenantId,
      principalId: auth.principalId,
      deploymentId: parent.deployment_id,
    });
    const store = new PgAgentSessionStore(deps.db, auth.tenantId);
    const rootSessionId = parent.root_session_id ?? id;
    const engineMode = deps.config.executionMode === "engine";
    const handle = engineMode
      ? await new EngineSessionPort(
          deps.db,
          createEngineClientForTenant(deps.config, auth.tenantId),
          {
            tenantId: auth.tenantId,
            rootSessionId,
            principalId: auth.principalId,
          },
        ).spawn({
          agentId,
          mode: "session",
          task: sessionMessage(id, agentId, "Specialist session started.", "task"),
          context: version.config.handoffContext ?? version.config.context ?? { mode: "summary" },
          parentSessionId: id,
          rootSessionId,
          identity: {
            tenantId: auth.tenantId,
            principalId: auth.principalId,
            grants: childGrants,
          },
        })
      : await (async () => {
          const model = await deps.modelFactory(version.config, auth.tenantId);
          const agentKnowledge = await agentKnowledgeFor(
            knowledge,
            auth.tenantId,
            version.id,
            version.config,
          );
          const sessionPolicy = await resolveApprovalPolicy(deps.db, auth.tenantId, {
            agentId,
            sessionId: rootSessionId,
          });
          const agent = buildAgentDefinition(
            agentId,
            withApprovalPolicy(version.config, sessionPolicy),
            version.config.tools ?? [],
            [],
            undefined,
            new PgToolEffectStore(deps.db, auth.tenantId),
            {
              ...(agentKnowledge.port ? { knowledge: agentKnowledge.port } : {}),
              ...(agentKnowledge.retrieval ? { retrieval: agentKnowledge.retrieval } : {}),
              ...(agentKnowledge.citationMode ? { citationMode: agentKnowledge.citationMode } : {}),
              webSearch,
              tenantId: auth.tenantId,
            },
            [],
            version.config.contextPolicy,
          );
          const gatedAgent = {
            ...agent,
            tools: wrapToolDefinitionsWithAccessGate(agent.tools ?? [], async (tool, args, ctx) =>
              evaluateEffectiveAccess({
                tenantId: auth.tenantId,
                principalId: ctx.identity.principalId ?? auth.principalId,
                grants: ctx.identity.grants ?? childGrants,
                accessible: true,
                tool,
                args: args as never,
                policy: sessionPolicy,
                delegation: childAccessControls.delegation,
                workspacePaused: childAccessControls.workspacePaused,
                deploymentPaused: childAccessControls.deploymentPaused,
                usage: childAccessControls.usage,
              }),
            ),
          };
          const port = createSessionPort({
            model,
            agents: { [agentId]: gatedAgent },
            store,
            tenantId: auth.tenantId,
            principalId: auth.principalId,
            grants: childGrants,
            ...(version.config.sessionPolicy ? { policy: version.config.sessionPolicy } : {}),
            ...(agentKnowledge.port ? { knowledge: agentKnowledge.port } : {}),
          });
          return port.spawn({
            agentId,
            agent: gatedAgent,
            mode: "session",
            task: sessionMessage(id, agentId, "Specialist session started.", "task"),
            context: version.config.handoffContext ?? version.config.context ?? { mode: "summary" },
            parentSessionId: id,
            rootSessionId,
          });
        })();
    await deps.db.query(
      `update sessions
       set kind = 'child', visibility = 'internal', parent_session_id = $2, root_session_id = $3,
           deployment_id = $4, active_agent_id = $5, updated_at = now()
       where session_id = $1 and tenant_id = $6`,
      [handle.descriptor.sessionId, id, rootSessionId, parent.deployment_id, agentId, auth.tenantId],
    );
    await handle.send(sessionMessage(handle.descriptor.sessionId, agentId, sessionContent));
    return { sessionId: handle.descriptor.sessionId, status: handle.descriptor.status };
  });

  interface ChatTurnInput {
    auth: AuthContext;
    scope: ResolvedScope;
    session: Record<string, any>;
    body: Record<string, any>;
    request: FastifyRequest;
    clientRequestId?: string;
    modelInput?: { model: string; connectionId?: string | null } | null;
    retryOf?: RunRow;
    reusePrompt?: { messageId: string; sequence: number; content: string };
    /** Keep the prompt in context but out of the visible transcript. */
    hiddenPrompt?: boolean;
    testMode?: "fixture" | "live";
    operation?: "session.create" | "session.message" | "session.retry" | "session.continue";
    hashSessionId?: string | null;
    reply?: FastifyReply;
  }

  const prepareDraftExecution = async (
    scope: ResolvedScope,
    auth: AuthContext,
    session: Record<string, any>,
    body: Record<string, any>,
    modelInput: { model: string; connectionId?: string | null } | null | undefined,
  ): Promise<{
    draft: Record<string, any>;
    executionConfig: AgentVersionConfig;
    draftRevision: number;
    draftConfigHash: string;
    mode: "fixture" | "live";
  }> => {
    const requestedTestMode =
      body.testMode === "live" || body.mode === "live-test" ? "live" : "fixture";
    if (body.testMode === "live" || body.testMode === "fixture" || body.mode === "live-test" || body.mode === "fixture-test") {
      if (requestedTestMode === "live") {
        if (body.live !== true) {
          throw new ApiHttpError(403, "LIVE_TEST_CONFIRMATION_REQUIRED", "live draft tests require explicit confirmation (live: true)", {
            retryable: false,
          });
        }
        if (!grantsSatisfy(auth.grants, ["agents:live-test"])) {
          throw new ApiHttpError(403, "LIVE_TEST_NOT_AUTHORIZED", "caller does not hold the agents:live-test grant required for live draft tests", {
            retryable: false,
          });
        }
      }
    }
    const mode = requestedTestMode;
    const draft = await deps.db.one<Record<string, any>>(
      `select * from agent_drafts
       where tenant_id = $1 and agent_id = $2 and archived_at is null
         and ($3::text is null or project_id = $3)
         and ($4::text is null or environment_id = $4)
       order by updated_at desc, revision desc, id desc limit 1`,
      [scope.tenantId, session.active_agent_id, scope.projectId, scope.environmentId],
    );
    if (!draft) {
      throw new ApiHttpError(409, "NO_ACTIVE_DRAFT", "This agent has no editable draft to test.", {
        retryable: false,
      });
    }
    const draftConfig = draft.config as AgentVersionConfig;
    let executionConfig: AgentVersionConfig = structuredClone(draftConfig);
    if (modelInput?.model) {
      const overriddenModel: AgentVersionConfig["model"] = {
        ...executionConfig.model,
        ...(modelInput.connectionId ? { connectionId: modelInput.connectionId } : {}),
        model: modelInput.model,
      };
      delete overriddenModel.contextWindow;
      delete overriddenModel.maxOutputTokens;
      delete overriddenModel.capabilities;
      const validated = await validateAgentModelBinding(
        executorFor(deps.db),
        scope.tenantId,
        { ...executionConfig, model: overriddenModel },
        { requireActive: true },
      );
      executionConfig = structuredClone(validated);
    }
    // Drafts never write to production memory.
    delete (executionConfig as unknown as Record<string, unknown>).memoryBindingId;
    if (mode === "fixture") {
      const stubs: Array<Record<string, unknown>> = (draftConfig.tools ?? []).map((tool) => ({
        name: String(tool.name),
        description: typeof tool.description === "string" ? tool.description : String(tool.name),
        kind: "echo" as const,
        inputSchema: (tool.inputSchema as never) ?? { type: "object", properties: {} },
      }));
      for (const toolId of draftConfig.toolIds ?? []) {
        const row = await deps.db.one<{ name: string }>(
          `select name from tools where id = $1 and tenant_id = $2`,
          [toolId, scope.tenantId],
        );
        if (!row) {
          throw new ApiHttpError(400, "INVALID_DRAFT_TEST", `bound tool ${toolId} was not found for fixture testing`, {
            fieldPath: "config.toolIds",
            retryable: false,
          });
        }
        stubs.push({ name: row.name, description: row.name, kind: "echo", inputSchema: { type: "object", properties: {} } });
      }
      executionConfig = {
        ...executionConfig,
        tools: stubs as unknown as AgentVersionConfig["tools"],
        toolIds: [],
        delegates: [],
        handoffs: [],
      };
    }
    return {
      draft,
      executionConfig,
      draftRevision: Number(draft.revision),
      draftConfigHash: String(draft.config_hash),
      mode,
    };
  };

  interface ResolvedChatDeployment {
    id: string;
    version_id: string;
    version: number;
    paused: boolean;
    config: AgentVersionConfig;
    source: "pinned" | "active";
  }

  const loadScopedChatDeployment = async (
    scope: ResolvedScope,
    agentId: string,
    deploymentId: string,
  ): Promise<ResolvedChatDeployment | undefined> => {
    const row = await deps.db.one<{
      id: string;
      version_id: string;
      paused: boolean;
      version: number;
      config: AgentVersionConfig;
    }>(
      `select d.id, d.version_id, d.paused, av.version, av.config
       from deployments d
       join agent_versions av on av.id = d.version_id
       where d.id = $1 and d.agent_id = $2
         and ${scopeFilterSql(scope, "d", {
           tenant: 3,
           project: 4,
           environment: 5,
           legacyDefault: 6,
         })}`,
      [
        deploymentId,
        agentId,
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        legacyDefaultAllowed(scope),
      ],
    );
    return row
      ? { ...row, paused: row.paused === true, version: Number(row.version), source: "active" }
      : undefined;
  };

  /**
   * Live chats follow the environment pointer on every new turn. Explicitly
   * pinned chats keep their starting deployment. Legacy agents without a
   * pointer fall back to their previous deployment (or latest deployment).
   */
  const resolveChatDeployment = async (
    scope: ResolvedScope,
    agentId: string,
    session: Record<string, any>,
  ): Promise<ResolvedChatDeployment> => {
    const pinned = session.deployment_pinned === true;
    if (pinned) {
      if (!session.deployment_id) {
        throw new ApiHttpError(409, "NO_DEPLOYMENT", "This chat has no pinned deployment.", { retryable: false });
      }
      const pinnedDeployment = await deps.db.one<{ agent_id: string }>(
        `select agent_id from deployments where id = $1 and tenant_id = $2`,
        [String(session.deployment_id), scope.tenantId],
      );
      if (!pinnedDeployment) {
        throw new ApiHttpError(
          409,
          "DEPLOYMENT_UNAVAILABLE",
          "This chat is pinned to a deployment that is no longer available. Start a new chat or use an unpinned chat.",
          { retryable: false },
        );
      }
      if (pinnedDeployment.agent_id === agentId) {
        const deployment = await loadScopedChatDeployment(scope, agentId, String(session.deployment_id));
        if (!deployment) {
          throw new ApiHttpError(
            409,
            "DEPLOYMENT_UNAVAILABLE",
            "This chat is pinned to a deployment that is no longer available. Start a new chat or use an unpinned chat.",
            { retryable: false },
          );
        }
        return { ...deployment, source: "pinned" };
      }
      // A handoff moved the chat to another agent. That agent's active
      // deployment applies from the next turn onward.
    }
    const pointer = await deps.db.one<{ deployment_id: string }>(
      `select deployment_id from environment_pointers
       where tenant_id = $1 and agent_id = $2
         and coalesce(project_id, '') = $3
         and coalesce(environment_id, '') = $4`,
      [scope.tenantId, agentId, scope.projectId ?? "", scope.environmentId ?? ""],
    );
    if (pointer) {
      const deployment = await loadScopedChatDeployment(scope, agentId, pointer.deployment_id);
      if (!deployment) {
        throw new ApiHttpError(
          409,
          "DEPLOYMENT_UNAVAILABLE",
          "The active deployment for this agent is no longer available.",
          { retryable: false },
        );
      }
      return { ...deployment, source: "active" };
    }
    // Legacy compatibility: agents deployed before environment pointers keep
    // using their most recent deployment instead of failing new turns.
    if (session.deployment_id) {
      const deployment = await loadScopedChatDeployment(scope, agentId, String(session.deployment_id));
      if (deployment) return { ...deployment, source: "active" };
    }
    const latest = await deps.db.one<{
      id: string;
      version_id: string;
      paused: boolean;
      version: number;
      config: AgentVersionConfig;
    }>(
      `select d.id, d.version_id, d.paused, av.version, av.config
       from deployments d
       join agent_versions av on av.id = d.version_id
       where d.agent_id = $1
         and ${scopeFilterSql(scope, "d", {
           tenant: 2,
           project: 3,
           environment: 4,
           legacyDefault: 5,
         })}
       order by d.created_at desc limit 1`,
      [
        agentId,
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        legacyDefaultAllowed(scope),
      ],
    );
    if (!latest) {
      throw new ApiHttpError(409, "NO_DEPLOYMENT", `No deployment for active agent ${agentId}`, { retryable: false });
    }
    return { ...latest, paused: latest.paused === true, version: Number(latest.version), source: "active" };
  };

  const submitChatTurn = async (input: ChatTurnInput): Promise<Record<string, any>> => {
    const { auth, scope, session, body, request } = input;
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content) {
      throw new ApiHttpError(400, "INVALID_MESSAGE", "content is required", { retryable: false });
    }
    const owner = chatOwnerForAuth(auth);
    const sessionId = String(session.session_id);
    const mode: "live" | "draft" = session.mode === "draft" ? "draft" : "live";
    if (mode === "draft") {
      requireDraftTestPermission(auth, scope);
    }
    let modelInput: { model: string; connectionId?: string | null } | null | undefined = input.modelInput;
    if (modelInput === undefined && body.model !== undefined) {
      const normalized = normalizeChatModelInput(body.model);
      if (normalized === "invalid") {
        throw new ApiHttpError(400, "INVALID_MODEL", "model must be a non-empty string or { connectionId, model }", {
          fieldPath: "model",
          retryable: false,
        });
      }
      modelInput = normalized ?? null;
    }
    if (modelInput === null) modelInput = undefined;
    let effectiveModel = modelInput?.model ?? session.model ?? undefined;
    let effectiveConnectionId =
      modelInput?.connectionId !== undefined ? modelInput.connectionId : session.model_connection_id ?? null;
    let clearedModelOverride = false;

    await assertBudgetAvailable(scope);
    try {
      await checkQuota(deps.db, scope.tenantId, "runs");
    } catch (error) {
      if (error instanceof QuotaExceededError && input.reply) return quotaRejected(input.reply, error) as Record<string, any>;
      throw error;
    }

    // Target/version resolution happens before the transaction so validation
    // failures never leave half-created turns.
    let resolvedDeployment: Awaited<ReturnType<typeof resolveChatDeployment>> | undefined;
    let draftPrepared: Awaited<ReturnType<typeof prepareDraftExecution>> | undefined;
    let pinnedVersionId: string | undefined;
    let runDeploymentId: string | undefined;
    let runAgentVersion: number | undefined;
    let runVersionSource: "pinned" | "active" | "draft" | undefined;
    if (mode === "live") {
      resolvedDeployment = await resolveChatDeployment(scope, session.active_agent_id, session);
      const expectedConnection =
        typeof resolvedDeployment.config?.model?.connectionId === "string"
          ? resolvedDeployment.config.model.connectionId.trim()
          : "";
      if (modelInput?.model) {
        if (expectedConnection && modelInput.connectionId && modelInput.connectionId !== expectedConnection) {
          throw new ApiHttpError(409, "MODEL_CONNECTION_NOT_ALLOWED", "The selected model does not belong to the deployed provider connection.", {
            fieldPath: "model",
            retryable: false,
          });
        }
        await validateDeploymentModelOverride(
          executorFor(deps.db),
          scope.tenantId,
          resolvedDeployment.id,
          modelInput.model,
        );
      } else if (session.model) {
        // A chat-level model override only survives a deployment change when
        // it belongs to the new deployment's provider connection. Otherwise
        // the deployed model wins for this turn.
        const sessionConnection =
          typeof session.model_connection_id === "string" ? session.model_connection_id.trim() : "";
        if (expectedConnection && sessionConnection !== expectedConnection) {
          clearedModelOverride = true;
          effectiveModel =
            typeof resolvedDeployment.config?.model?.model === "string"
              ? resolvedDeployment.config.model.model
              : undefined;
          effectiveConnectionId = expectedConnection;
        }
      }
      pinnedVersionId = resolvedDeployment.version_id;
      runDeploymentId = resolvedDeployment.id;
      runAgentVersion = resolvedDeployment.version;
      runVersionSource = resolvedDeployment.source;
    } else {
      draftPrepared = await prepareDraftExecution(scope, auth, session, body, modelInput);
    }

    const runId = randomUUID();
    const clientRequestId = input.clientRequestId;
    const requestHash = clientRequestId
      ? chatRequestHash(input.operation ?? (input.retryOf ? "session.retry" : "session.message"), {
          sessionId: input.hashSessionId !== undefined ? input.hashSessionId : sessionId,
          content,
          model: modelInput ?? null,
          mode,
          retryOfRunId: input.retryOf?.id ?? null,
        })
      : null;

    if (clientRequestId) {
      const existing = await findChatRequest(scope.tenantId, owner.ownerPrincipalId, clientRequestId);
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new ApiHttpError(409, "IDEMPOTENCY_CONFLICT", "clientRequestId was already used with a different request payload", {
            fieldPath: "clientRequestId",
            retryable: false,
          });
        }
        return chatTurnResponse(scope.tenantId, existing.session_id, existing.run_id, {
          idempotent: true,
          model: effectiveModel ?? null,
        });
      }
    }
    if (body.idempotencyKey && typeof body.idempotencyKey === "string") {
      const existing = await deps.db.one<{ run_id: string }>(
        `select run_id from run_idempotency where tenant_id = $1 and scope = $2 and key = $3`,
        [scope.tenantId, `session:${sessionId}`, body.idempotencyKey],
      );
      if (existing) {
        return chatTurnResponse(scope.tenantId, sessionId, existing.run_id, {
          idempotent: true,
          model: effectiveModel ?? null,
        });
      }
    }

    let ephemeralVersionId: string | undefined;
    let ephemeralDeploymentId: string | undefined;
    let promptSequence: number | undefined;
    let promptMessageId: string | undefined;
    let actualRunId: string = runId;
    const correlation = requestCorrelation(request);
    try {
      await deps.db.tx(async (client) => {
        await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`chat-session:${scope.tenantId}:${sessionId}`]);
        if (clientRequestId) {
          await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [
            `chat-request:${scope.tenantId}:${owner.ownerPrincipalId}:${clientRequestId}`,
          ]);
          const existing = await client.query<{ request_hash: string; session_id: string; run_id: string | null }>(
            `select request_hash, session_id, run_id from chat_requests
             where tenant_id = $1 and owner_principal_id = $2 and client_request_id = $3`,
            [scope.tenantId, owner.ownerPrincipalId, clientRequestId],
          );
          if (existing.rows[0]) {
            if (existing.rows[0].request_hash !== requestHash) {
              throw new ApiHttpError(409, "IDEMPOTENCY_CONFLICT", "clientRequestId was already used with a different request payload", {
                fieldPath: "clientRequestId",
                retryable: false,
              });
            }
            actualRunId = existing.rows[0].run_id ?? runId;
            return;
          }
        }
        const active = await client.query<{ id: string; status: string }>(
          `select id, status from runs
           where tenant_id = $1 and session_id = $2 and status = any($3::text[])
             and ($4::text is null or id <> $4)
           order by created_at asc, id asc limit 1`,
          [scope.tenantId, sessionId, [...ACTIVE_RUN_STATUSES], input.retryOf?.id ?? null],
        );
        if (active.rows[0]) {
          throw new ApiHttpError(
            409,
            "CHAT_BUSY",
            "This chat already has an active run. Wait for it to finish or stop it before sending another message.",
            {
              retryable: true,
              details: { activeRunId: active.rows[0].id, status: active.rows[0].status, sessionId },
            },
          );
        }
        // Keep the chat's origin deployment in step with the pointer for
        // unpinned Live chats. In-flight runs are blocked above and carry their
        // own run.deployment_id, so this only affects future turns.
        if (mode === "live" && resolvedDeployment && session.deployment_pinned !== true) {
          if (String(session.deployment_id ?? "") !== resolvedDeployment.id) {
            await client.query(
              `update sessions set deployment_id = $3, updated_at = now()
               where session_id = $1 and tenant_id = $2`,
              [sessionId, scope.tenantId, resolvedDeployment.id],
            );
          }
        }
        if (clearedModelOverride) {
          await client.query(
            `update sessions set model = null, model_connection_id = null, updated_at = now()
             where session_id = $1 and tenant_id = $2`,
            [sessionId, scope.tenantId],
          );
        }
        let versionId = pinnedVersionId;
        if (mode === "draft" && draftPrepared) {
          const minRow = await client.query<{ min_version: number }>(
            `select coalesce(min(version), 0) as min_version from agent_versions where agent_id = $1`,
            [session.active_agent_id],
          );
          const minVersion = Number(minRow.rows[0]?.min_version ?? 0);
          const ephemeralVersion = minVersion < 0 ? minVersion - 1 : -1;
          ephemeralVersionId = randomUUID();
          ephemeralDeploymentId = randomUUID();
          await client.query(
            `insert into agent_versions(id, agent_id, version, config, config_hash, published)
             values ($1, $2, $3, $4::jsonb, $5, false)`,
            [
              ephemeralVersionId,
              session.active_agent_id,
              ephemeralVersion,
              JSON.stringify(draftPrepared.executionConfig),
              hashConfig(draftPrepared.executionConfig),
            ],
          );
          if (draftPrepared.mode === "live") {
            const { bindToolsWithClient, bindInlineToolsWithClient } = await import("../../../packages/core/src/app-bind.js");
            await bindToolsWithClient(client, scope.tenantId, ephemeralVersionId, draftPrepared.executionConfig);
            await bindInlineToolsWithClient(client, scope.tenantId, ephemeralVersionId, draftPrepared.executionConfig);
          }
          await client.query(
            `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
             values ($1, $2, $3, $4, $5, $6, $7)`,
            [
              ephemeralDeploymentId,
              scope.tenantId,
              session.active_agent_id,
              ephemeralVersionId,
              `draft-chat-${runId.slice(0, 8)}`,
              scope.projectId,
              scope.environmentId,
            ],
          );
          await client.query(
            `insert into ownership_links(
               resource_type, resource_id, owning_tenant_id, project_id, environment_id,
               created_by_tenant_id, created_by_principal_id
             ) values ('deployment', $1, $2, $3, $4, $5, $6)
             on conflict (resource_type, resource_id) do nothing`,
            [ephemeralDeploymentId, scope.tenantId, scope.projectId, scope.environmentId, auth.tenantId, auth.principalId],
          );
          versionId = ephemeralVersionId;
          runDeploymentId = ephemeralDeploymentId;
          runAgentVersion = ephemeralVersion;
          runVersionSource = "draft";
        }
        if (!versionId) throw new ApiHttpError(409, "NO_DEPLOYMENT", "No agent version available for this chat.", { retryable: false });
        const runModel = effectiveModel ?? null;
        const priorPromptRunId = input.retryOf?.id ?? null;
        const attempt = input.retryOf ? Number(input.retryOf.attempt ?? 1) + 1 : 1;
        await client.query(
          `insert into runs(
             id, tenant_id, principal_id, session_id,
             agent_id, agent_version_id, status, input, idempotency_key,
             project_id, environment_id, request_id, trace_id,
             client_request_id, attempt, retry_of_run_id,
             draft_id, draft_revision, config_hash, mode, ephemeral_deployment_id,
             deployment_id, agent_version, version_source
           )
           values ($1, $2, $3, $4, $5, $6, 'accepted', $7::jsonb, $8, $9, $10, $11, $12,
                   $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)`,
          [
            runId,
            scope.tenantId,
            auth.principalId,
            sessionId,
            session.active_agent_id,
            versionId,
            JSON.stringify({
              prompt: content,
              ...(runModel ? { model: runModel } : {}),
              ...(effectiveConnectionId ? { modelConnectionId: effectiveConnectionId } : {}),
              ...(typeof request.headers.traceparent === "string" ? { traceparent: request.headers.traceparent } : {}),
              ...(mode === "draft" && draftPrepared
                ? {
                    draftId: draftPrepared.draft.id,
                    draftRevision: draftPrepared.draftRevision,
                    draftConfigHash: draftPrepared.draftConfigHash,
                    draftTestMode: draftPrepared.mode,
                    durableDraftChat: true,
                    ephemeralDeploymentId,
                  }
                : {}),
              ...(input.retryOf ? { retryOfRunId: input.retryOf.id } : {}),
              ...(input.hiddenPrompt ? { hiddenPrompt: true, continuation: true } : {}),
            }),
            body.idempotencyKey && typeof body.idempotencyKey === "string" ? body.idempotencyKey : null,
            scope.projectId,
            scope.environmentId,
            correlation.requestId,
            correlation.traceId,
            clientRequestId ?? null,
            attempt,
            priorPromptRunId,
            draftPrepared?.draft.id ?? null,
            draftPrepared?.draftRevision ?? null,
            draftPrepared?.draftConfigHash ?? null,
            mode,
            ephemeralDeploymentId ?? null,
            runDeploymentId ?? null,
            runAgentVersion ?? null,
            runVersionSource ?? null,
          ],
        );
        const transcriptStore = new PgSessionTranscriptStore(deps.db, scope.tenantId);
        const promptRunId = input.retryOf?.id ?? runId;
        if (input.reusePrompt) {
          await client.query(
            `update session_transcript
             set run_id = $3, include_in_context = true, ui_visible = true
             where session_id = $1 and message_id = $2`,
            [sessionId, input.reusePrompt.messageId, runId],
          );
          promptSequence = input.reusePrompt.sequence;
          promptMessageId = input.reusePrompt.messageId;
        } else {
          promptMessageId = `message:${runId}:user`;
          const prompt = await transcriptStore.appendUserPrompt(client, {
            sessionId,
            runId,
            messageId: promptMessageId,
            content,
            agentId: session.active_agent_id,
            ...(input.hiddenPrompt ? { uiVisible: false } : {}),
          });
          promptSequence = prompt.sequence;
        }
        await client.query(`update runs set base_sequence = $2 where id = $1`, [runId, promptSequence]);
        await client.query(`insert into outbox_jobs(tenant_id, run_id) values ($1, $2)`, [scope.tenantId, runId]);
        if (deps.config.executionMode === "queue" || deps.config.executionMode === "engine") {
          await client.query(`update runs set status = 'queued', updated_at = now() where id = $1`, [runId]);
        }
        if (body.idempotencyKey && typeof body.idempotencyKey === "string") {
          await client.query(
            `insert into run_idempotency(tenant_id, scope, key, run_id) values ($1, $2, $3, $4)`,
            [scope.tenantId, `session:${sessionId}`, body.idempotencyKey, runId],
          );
        }
        if (clientRequestId && requestHash) {
          await client.query(
            `insert into chat_requests(tenant_id, owner_principal_id, client_request_id, request_hash, session_id, run_id)
             values ($1, $2, $3, $4, $5, $6)`,
            [scope.tenantId, owner.ownerPrincipalId, clientRequestId, requestHash, sessionId, runId],
          );
        }
        await client.query(
          `update sessions set
             model = case when $3::boolean then $4 else model end,
             model_connection_id = case when $5::boolean then $6 else model_connection_id end,
             title = case when title_manual = false then coalesce(nullif(title, ''), $2) else title end,
             draft_id = coalesce($7, draft_id),
             draft_revision = coalesce($8, draft_revision),
             draft_config_hash = coalesce($9, draft_config_hash),
             revision = revision + 1,
             updated_at = now(), last_activity_at = now()
           where session_id = $1 and tenant_id = $10 and deleted_at is null`,
          [
            sessionId,
            shortChatTitle(content),
            modelInput?.model !== undefined,
            modelInput?.model ?? null,
            modelInput?.connectionId !== undefined,
            modelInput?.connectionId ?? null,
            draftPrepared?.draft.id ?? null,
            draftPrepared?.draftRevision ?? null,
            draftPrepared?.draftConfigHash ?? null,
            scope.tenantId,
          ],
        );
      });
    } catch (error) {
      if (error instanceof ApiHttpError) throw error;
      throw error;
    }

    if (actualRunId !== runId) {
      return chatTurnResponse(scope.tenantId, sessionId, actualRunId, {
        idempotent: true,
        model: effectiveModel ?? null,
      });
    }
    if (deps.config.executionMode === "inline") {
      await executor.executeRun(runId);
    }
    await auditScoped(deps.db, auth, scope, "run.submit", "run", runId, {
      sessionId,
      ...(mode === "draft" ? { mode: "draft" } : {}),
    });
    request.log.info({ runId, sessionId, agentId: session.active_agent_id }, "run.accepted");
    const run = await deps.db.one<RunRow>(`select * from runs where id = $1`, [runId]);
    return chatTurnResponse(scope.tenantId, sessionId, runId, {
      model: effectiveModel ?? null,
      ...(draftPrepared
        ? { draftRevision: draftPrepared.draftRevision, draftConfigHash: draftPrepared.draftConfigHash }
        : {}),
      ...(run ? { status: deps.config.executionMode === "inline" ? run.status : "accepted" } : {}),
    });
  };

  app.post("/v1/sessions", async (request, reply) => {
    const auth = request.auth!;
    let scope = await resolveScope(deps.db, auth, "sessions:write", requestedScope(request));
    const body = (request.body ?? {}) as Record<string, any>;
    const mode: "live" | "draft" = body.mode === "draft" ? "draft" : "live";
    if (body.pinned !== undefined && typeof body.pinned !== "boolean") {
      reply.code(400);
      return { error: { code: "INVALID_PIN", message: "pinned must be a boolean" } };
    }
    // Explicit deployment binding and embedded hosts pin the chat for
    // tests/evaluation or host isolation. Ordinary Live chats follow the
    // environment pointer on each turn.
    const deploymentPinned =
      mode === "live" && (Boolean(body.deploymentId) || body.pinned === true || Boolean(auth.embedded));
    const requestedTitle = typeof body.title === "string" && body.title.trim() ? body.title.trim() : null;
    if (body.title !== undefined && body.title !== null && typeof body.title !== "string") {
      reply.code(400);
      return { error: { code: "INVALID_TITLE", message: "title must be a string" } };
    }
    const normalizedModel = body.model !== undefined ? normalizeChatModelInput(body.model) : undefined;
    if (normalizedModel === "invalid") {
      reply.code(400);
      return { error: { code: "INVALID_MODEL", message: "model must be a non-empty string or { connectionId, model }" } };
    }
    const modelSelection = normalizedModel ?? null;
    let agentId: string | undefined = typeof body.agentId === "string" && body.agentId ? body.agentId : undefined;
    let draftRow: Record<string, any> | undefined;
    if (mode === "draft") {
      const draftId = typeof body.draftId === "string" && body.draftId ? body.draftId : null;
      if (draftId) {
        draftRow = await deps.db.one<Record<string, any>>(
          `select * from agent_drafts where id = $1 and tenant_id = $2 and archived_at is null`,
          [draftId, scope.tenantId],
        );
        if (!draftRow) {
          throw new ApiHttpError(404, "NOT_FOUND", "agent draft not found", { retryable: false });
        }
        if (agentId && agentId !== draftRow.agent_id) {
          throw new ApiHttpError(400, "INVALID_SESSION", "agentId does not match the selected draft", { retryable: false });
        }
        agentId = String(draftRow.agent_id);
      }
      if (!agentId) {
        reply.code(400);
        return { error: { code: "INVALID_SESSION", message: "agentId or draftId is required for a draft chat" } };
      }
      if (!draftRow) {
        draftRow = await deps.db.one<Record<string, any>>(
          `select * from agent_drafts
           where tenant_id = $1 and agent_id = $2 and archived_at is null
           order by updated_at desc, revision desc, id desc limit 1`,
          [scope.tenantId, agentId],
        );
      }
      if (!draftRow) {
        throw new ApiHttpError(409, "NO_ACTIVE_DRAFT", "This agent has no editable draft to test.", { retryable: false });
      }
    } else if (!body.deploymentId && !agentId) {
      reply.code(400);
      return {
        error: { code: "INVALID_SESSION", message: "deploymentId or agentId is required" },
      };
    }
    let memorySubject: { type: string; id: string } | undefined;
    if (body.memorySubject !== undefined && body.memorySubject !== null) {
      const raw = body.memorySubject;
      if (
        typeof raw !== "object" ||
        Array.isArray(raw) ||
        typeof raw.type !== "string" ||
        typeof raw.id !== "string" ||
        raw.type.trim().length === 0 ||
        raw.id.trim().length === 0 ||
        raw.type !== raw.type.trim() ||
        raw.id !== raw.id.trim()
      ) {
        reply.code(422);
        return {
          error: {
            code: "INVALID_MEMORY_SUBJECT",
            message: "memorySubject must contain non-blank subject type and id",
          },
        };
      }
      memorySubject = { type: raw.type, id: raw.id };
    }
    if (body.memoryTemporary !== undefined && typeof body.memoryTemporary !== "boolean") {
      reply.code(422);
      return {
        error: { code: "INVALID_MEMORY_TEMPORARY", message: "memoryTemporary must be a boolean" },
      };
    }
    if (mode === "draft") {
      requireDraftTestPermission(auth, scope);
      const draftAgent = await deps.db.one<WorkspaceAgentBaseRow>(
        `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
                created_via, created_at, updated_at
         from agents where id = $1 and tenant_id = $2`,
        [agentId, scope.tenantId],
      );
      if (!draftAgent) {
        throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
      }
      if (draftAgent.lifecycle_mode) {
        const resolved = await resolveWorkspaceAgentScope(auth, draftAgent);
        if (!resolved.permissions.test) {
          throw new ApiHttpError(403, "FORBIDDEN", "agents:test (or legacy agents:write) grant is required to test drafts", {
            retryable: false,
          });
        }
        scope = resolved.scope;
      } else if (!resourceInScope(draftAgent, scope)) {
        throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
      }
    }
    const agentBase = body.deploymentId || mode === "draft"
      ? undefined
      : await deps.db.one<WorkspaceAgentBaseRow>(
          `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
                  created_via, created_at, updated_at
           from agents where id = $1`,
          [agentId],
        );
    let lifecycleAgent: WorkspaceAgentBaseRow | undefined;
    if (mode === "live" && body.deploymentId) {
      const deploymentAgent = await deps.db.one<{ deployment_id: string; agent_id: string } & WorkspaceAgentBaseRow>(
        `select d.id as deployment_id, a.id, a.tenant_id, a.name, a.project_id, a.environment_id,
                a.lifecycle_mode, a.created_via, a.created_at, a.updated_at
         from deployments d
         join agents a on a.id = d.agent_id and a.tenant_id = d.tenant_id
         where d.id = $1 and d.tenant_id = $2`,
        [body.deploymentId, scope.tenantId],
      );
      if (deploymentAgent?.lifecycle_mode) {
        lifecycleAgent = deploymentAgent;
        if (scope.via === "member") {
          const resolved = await resolveWorkspaceAgentScope(auth, deploymentAgent);
          const embeddedOwn = Boolean(auth.embedded && auth.embedded.agentId === deploymentAgent.id);
          if (!embeddedOwn) assertWorkspaceAction(resolved.permissions, "invoke");
          scope = resolved.scope;
        }
      }
    } else if (mode === "live" && agentBase?.lifecycle_mode) {
      lifecycleAgent = agentBase;
      const resolved = await resolveWorkspaceAgentScope(auth, agentBase);
      const embeddedOwn = Boolean(auth.embedded && auth.embedded.agentId === agentBase.id);
      if (!embeddedOwn) assertWorkspaceAction(resolved.permissions, "invoke");
      scope = resolved.scope;
    }
    try {
      await checkQuota(deps.db, scope.tenantId, "sessions");
    } catch (error) {
      if (error instanceof QuotaExceededError) return quotaRejected(reply, error);
      throw error;
    }
    const scopeSql = (alias: string, base: number) =>
      scopeFilterSql(scope, alias, {
        tenant: base,
        project: base + 1,
        environment: base + 2,
        legacyDefault: base + 3,
      });
    const deploymentScopeParams = [scope.tenantId, scope.projectId, scope.environmentId, legacyDefaultAllowed(scope)];
    let deployment: { id: string; agent_id: string } | undefined;
    if (mode === "live") {
      if (body.deploymentId) {
        deployment = lifecycleAgent
          ? { id: body.deploymentId, agent_id: lifecycleAgent.id }
          : await deps.db.one<{ id: string; agent_id: string }>(
              `select d.id, d.agent_id from deployments d
               where d.id = $1 and ${scopeSql("d", 2)}`,
              [body.deploymentId, ...deploymentScopeParams],
            );
      } else if (lifecycleAgent) {
        // New contract: ordinary invocation resolves only the agent's Live
        // pointer. Never create a deployment, session or job from a draft.
        const pointer = await deps.db.one<{
          deployment_id: string;
          deployment_agent_id: string;
        }>(
          `select ep.deployment_id, d.agent_id as deployment_agent_id
           from environment_pointers ep
           join deployments d on d.id = ep.deployment_id and d.tenant_id = ep.tenant_id
           where ep.tenant_id = $1 and ep.agent_id = $2
           order by ep.updated_at desc, ep.revision desc limit 1`,
          [lifecycleAgent.tenant_id, lifecycleAgent.id],
        );
        if (!pointer) {
          reply.code(409);
          return {
            error: {
              code: "AGENT_NOT_DEPLOYED",
              message: "This agent has no Live version. Deploy changes before starting a conversation.",
              requestId: request.id,
            },
          };
        }
        if (pointer.deployment_agent_id !== lifecycleAgent.id) {
          reply.code(409);
          return {
            error: {
              code: "AGENT_NOT_DEPLOYED",
              message: "This agent has no valid Live deployment.",
              requestId: request.id,
            },
          };
        }
        deployment = { id: pointer.deployment_id, agent_id: lifecycleAgent.id };
      } else {
        deployment = await deps.db.one<{ id: string; agent_id: string }>(
          `select d.id, d.agent_id from deployments d
           where d.agent_id = $1 and ${scopeSql("d", 2)}
           order by d.created_at desc limit 1`,
          [agentId, ...deploymentScopeParams],
        );
      }
      // Legacy bounded compatibility path: environment pointer wins, then a
      // recent explicit deployment or implicit latest-version deployment.
      if (!body.deploymentId && agentId && !lifecycleAgent) {
        const pointer = await deps.db.one<{ deployment_id: string }>(
          `select deployment_id from environment_pointers
           where tenant_id = $1 and agent_id = $2 and coalesce(project_id, '') = $3 and coalesce(environment_id, '') = $4`,
          [scope.tenantId, agentId, scope.projectId ?? "", scope.environmentId ?? ""],
        );
        if (pointer) deployment = { id: pointer.deployment_id, agent_id: agentId };
      }
      if (!deployment && agentId && !lifecycleAgent) {
        const version = await deps.db.one<{ id: string; agent_id: string }>(
          `select av.id, av.agent_id from agent_versions av
           join agents a on a.id = av.agent_id
           where av.agent_id = $1 and ${scopeSql("a", 2)}
           order by av.version desc limit 1`,
          [agentId, ...deploymentScopeParams],
        );
        if (version) {
          const deploymentId = randomUUID();
          await deps.db.tx(async (client) => {
            await client.query(
              `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
               values ($1, $2, $3, $4, 'default', $5, $6)`,
              [deploymentId, scope.tenantId, version.agent_id, version.id, scope.projectId, scope.environmentId],
            );
            await client.query(
              `insert into ownership_links(
                 resource_type, resource_id, owning_tenant_id, project_id, environment_id,
                 created_by_tenant_id, created_by_principal_id
               ) values ('deployment', $1, $2, $3, $4, $5, $6)`,
              [deploymentId, scope.tenantId, scope.projectId, scope.environmentId, auth.tenantId, auth.principalId],
            );
          });
          deployment = { id: deploymentId, agent_id: version.agent_id };
        }
      }
      if (!deployment) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "deployment not found" } };
      }
      if (modelSelection?.model) {
        await validateDeploymentModelOverride(executorFor(deps.db), scope.tenantId, deployment.id, modelSelection.model);
      }
    }

    const owner = chatOwnerForAuth(auth);
    const clientRequestId = chatClientRequestKey(body, request);
    const firstMessageRaw = typeof body.message === "string" ? body.message : typeof body.content === "string" ? body.content : undefined;
    const firstMessage = firstMessageRaw?.trim();
    if (firstMessageRaw !== undefined && !firstMessage) {
      reply.code(400);
      return { error: { code: "INVALID_MESSAGE", message: "content is required" } };
    }
    if (clientRequestId && firstMessage) {
      const existing = await findChatRequest(scope.tenantId, owner.ownerPrincipalId, clientRequestId);
      if (existing) {
        const expectedHash = chatRequestHash("session.create", {
          sessionId: null,
          content: firstMessage,
          model: modelSelection,
          mode,
          retryOfRunId: null,
        });
        if (existing.request_hash !== expectedHash) {
          throw new ApiHttpError(409, "IDEMPOTENCY_CONFLICT", "clientRequestId was already used with a different request payload", {
            fieldPath: "clientRequestId",
            retryable: false,
          });
        }
        const existingSession = await deps.db.one<Record<string, any>>(
          `select * from sessions where session_id = $1 and tenant_id = $2`,
          [existing.session_id, scope.tenantId],
        );
        const turn = await chatTurnResponse(scope.tenantId, existing.session_id, existing.run_id, { idempotent: true });
        return existingSession ? { ...serializeChatSession(existingSession), ...turn } : turn;
      }
    }
    const sessionId = randomUUID();
    const session = await new PgSessionTranscriptStore(deps.db, scope.tenantId).createRootSession({
      sessionId,
      deploymentId: mode === "live" ? deployment!.id : null,
      activeAgentId: mode === "live" ? deployment!.agent_id : agentId!,
      model: modelSelection?.model ?? null,
      modelConnectionId: modelSelection?.connectionId ?? null,
      title: requestedTitle,
      titleManual: Boolean(requestedTitle),
      mode,
      ownerPrincipalId: owner.ownerPrincipalId,
      ownerKind: owner.ownerKind,
      origin: owner.origin,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      draftId: draftRow?.id ?? null,
      draftRevision: draftRow ? Number(draftRow.revision) : null,
      draftConfigHash: draftRow ? String(draftRow.config_hash) : null,
      deploymentPinned,
      ...(memorySubject ? { memorySubject } : {}),
      ...(body.memoryTemporary === true ? { memoryTemporary: true } : {}),
    });
    await deps.db.query(
      `insert into ownership_links(
         resource_type, resource_id, owning_tenant_id, project_id, environment_id,
         created_by_tenant_id, created_by_principal_id
       ) values ('session', $1, $2, $3, $4, $5, $6)
       on conflict (resource_type, resource_id) do nothing`,
      [sessionId, scope.tenantId, scope.projectId, scope.environmentId, auth.tenantId, auth.principalId],
    );
    await auditScoped(deps.db, auth, scope, "session.create", "session", sessionId, {
      deploymentId: deployment?.id ?? null,
      agentId: session.active_agent_id,
      mode,
    });
    const baseResponse = () => ({
      ...serializeChatSession(session),
      kind: session.kind,
      visibility: session.visibility,
      activeAgentId: session.active_agent_id,
      deploymentId: deployment?.id ?? null,
      deploymentPinned,
      model: modelSelection?.model ?? null,
      title: session.title ?? null,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      ...(memorySubject ? { memorySubject } : {}),
      ...(body.memoryTemporary === true ? { memoryTemporary: true } : {}),
    });
    if (!firstMessage) {
      return baseResponse();
    }
    try {
      const turn = await submitChatTurn({
        auth,
        scope,
        session,
        body: { ...body, content: firstMessage },
        request,
        clientRequestId,
        modelInput: modelSelection,
        operation: "session.create",
        hashSessionId: null,
        reply,
      });
      const refreshed = await deps.db.one<Record<string, any>>(
        `select * from sessions where session_id = $1 and tenant_id = $2`,
        [sessionId, scope.tenantId],
      );
      return {
        ...(refreshed ? serializeChatSession(refreshed) : baseResponse()),
        ...turn,
        ...(refreshed ? { title: refreshed.title ?? null, revision: Number(refreshed.revision), mode: refreshed.mode } : {}),
      };
    } catch (error) {
      const createdRun = await deps.db.one<{ id: string }>(
        `select id from runs where session_id = $1 and tenant_id = $2 limit 1`,
        [sessionId, scope.tenantId],
      );
      if (!createdRun) {
        await deps.db.query(`delete from sessions where session_id = $1 and tenant_id = $2`, [sessionId, scope.tenantId]).catch(() => undefined);
      }
      throw error;
    }
  });

  async function sessionScopeForAuth(
    auth: AuthContext,
    sessionId: string | null,
    mode: "read" | "write",
    permission: string,
    requested: ReturnType<typeof requestedScope>,
  ): Promise<ResolvedScope> {
    if (sessionId) {
      const owned = await resolveOwnedSessionRow(auth, sessionId, {
        allowAdminRead: mode === "read" && auth.role === "admin",
      });
      if (!owned) {
        throw new ApiHttpError(404, "NOT_FOUND", "session not found", { retryable: false });
      }
      const effective = owned.root_row ?? owned;
      const row = await deps.db.one<WorkspaceAgentBaseRow>(
        `select a.id, a.tenant_id, a.name, a.project_id, a.environment_id, a.lifecycle_mode,
                a.created_via, a.created_at, a.updated_at
         from agents a
         where a.id = $1 and a.tenant_id = $2`,
        [effective.active_agent_id, auth.tenantId],
      );
      if (!row) {
        // Agent lookup failure denies new work. Owners of the chat still keep
        // read access to a historical transcript after the agent is removed.
        if (mode === "write") {
          throw new ApiHttpError(404, "NOT_FOUND", "agent not found", { retryable: false });
        }
        return resolveScope(deps.db, auth, "runs:read", requested);
      }
      if (row.lifecycle_mode) {
        const resolved = await resolveWorkspaceAgentScope(auth, row);
        const embeddedOwn = Boolean(auth.embedded && auth.embedded.agentId === row.id);
        const allowed = embeddedOwn || resolved.permissions.invoke || (mode === "read" && resolved.permissions.read);
        if (!allowed) workspaceActionDenied(mode === "read" ? "read" : "invoke");
        return resolved.scope;
      }
      const scope = await resolveScope(deps.db, auth, permission, requested);
      if (effective.mode === "draft" && mode === "write") {
        requireDraftTestPermission(auth, scope);
      }
      return scope;
    }
    return resolveScope(deps.db, auth, permission, requested);
  }

  app.get("/v1/sessions", async (request, reply) => {
    const auth = request.auth!;
    const query = request.query as {
      limit?: string;
      cursor?: string;
      agentId?: string;
      mode?: string;
      archived?: string;
      includeArchived?: string;
      includeChildren?: string;
      q?: string;
      search?: string;
    };
    let scope: ResolvedScope | undefined;
    if (query.agentId) {
      const agentBase = await deps.db.one<WorkspaceAgentBaseRow>(
        `select id, tenant_id, name, project_id, environment_id, lifecycle_mode,
                created_via, created_at, updated_at
         from agents where id = $1`,
        [query.agentId],
      );
      if (agentBase?.lifecycle_mode) {
        const resolved = await resolveWorkspaceAgentScope(auth, agentBase);
        if (!resolved.permissions.read && !resolved.permissions.invoke) workspaceActionDenied("read");
        scope = resolved.scope;
      }
    }
    scope ??= await resolveScope(deps.db, auth, "runs:read", requestedScope(request));
    if (query.mode !== undefined && query.mode !== "live" && query.mode !== "draft") {
      reply.code(400);
      return { error: { code: "INVALID_MODE", message: 'mode must be "live" or "draft"' } };
    }
    const limit = Math.min(Math.max(Number(query.limit ?? 50) || 50, 1), 200);
    const includeChildren = query.includeChildren === "true";
    const owner = chatOwnerForAuth(auth);
    const archivedMode =
      query.archived === "true" || query.archived === "only"
        ? "only"
        : query.archived === "all" || query.includeArchived === "true"
          ? "all"
          : "active";
    const searchText = (query.q ?? query.search ?? "").trim().slice(0, 200);
    let cursorAt: string | null = null;
    let cursorId: string | null = null;
    if (query.cursor) {
      const decoded = decodeChatCursor(query.cursor);
      if (!decoded) {
        reply.code(400);
        return { error: { code: "INVALID_CURSOR", message: "cursor is invalid", retryable: false } };
      }
      cursorAt = decoded.activityAt;
      cursorId = decoded.id;
    }
    const rows = await deps.db.query<Record<string, any>>(
      `select s.*, s.session_id as id, a.name as agent_name,
              latest_run.id as latest_run_id,
              latest_run.status as latest_run_status,
              latest_run.error as latest_run_error,
              latest_run.resolved_model as resolved_model,
              latest_run.provider as provider,
              sd.id as session_deployment_id,
              sdv.version as session_deployment_version,
              active_ep.deployment_id as active_deployment_id,
              adv.version as active_deployment_version,
              last.payload->>'content' as last_message,
              last.created_at as last_message_at,
              first.payload->>'content' as first_message,
              (select count(*) from session_transcript msg
                 where msg.session_id = s.session_id and msg.ui_visible = true)::int as message_count
       from sessions s
       left join agents a on a.id = s.active_agent_id
       left join deployments sd on sd.id = s.deployment_id
       left join agent_versions sdv on sdv.id = sd.version_id
       left join lateral (
         select ep.deployment_id from environment_pointers ep
         where ep.tenant_id = s.tenant_id
           and ep.agent_id = s.active_agent_id
           and coalesce(ep.project_id, '') = coalesce(s.project_id, '')
           and coalesce(ep.environment_id, '') = coalesce(s.environment_id, '')
         limit 1
       ) active_ep on true
       left join deployments ad on ad.id = active_ep.deployment_id
         and ad.agent_id = s.active_agent_id
         and ad.tenant_id = s.tenant_id
       left join agent_versions adv on adv.id = ad.version_id
       left join lateral (
         select payload, created_at from session_transcript
         where session_id = s.session_id and ui_visible = true
         order by sequence desc limit 1
       ) last on true
       left join lateral (
         select payload from session_transcript
         where session_id = s.session_id and ui_visible = true and role = 'user'
         order by sequence asc limit 1
       ) first on true
       left join lateral (
         select id, status, error, resolved_model, provider
         from runs where session_id = s.session_id and tenant_id = s.tenant_id
         order by created_at desc, id desc limit 1
       ) latest_run on true
       where ${scopeFilterSql(scope, "s", { tenant: 1, project: 2, environment: 3, legacyDefault: 4 })}
         and s.owner_principal_id = $5
         and s.deleted_at is null
         and s.origin <> 'embedded'
         and ($6::text is null or s.active_agent_id = $6)
         and ($7::text is null or s.mode = $7)
         and (
           ($8::boolean and s.visibility in ('user', 'internal'))
           or (not $8::boolean and s.visibility = 'user' and s.kind in ('root', 'fork'))
         )
         and (
           $9 = 'all'
           or ($9 = 'active' and s.archived_at is null)
           or ($9 = 'only' and s.archived_at is not null)
         )
         and (
           $10::text = ''
           or position(lower($10) in lower(coalesce(s.title, ''))) > 0
           or exists (
             select 1 from session_transcript search_msg
             where search_msg.session_id = s.session_id
               and search_msg.ui_visible = true
               and position(lower($10) in lower(coalesce(search_msg.payload->>'content', ''))) > 0
           )
         )
         and (
           $11::timestamptz is null
           or (coalesce(s.last_activity_at, s.updated_at), s.session_id) < ($11::timestamptz, $12)
         )
       order by coalesce(s.last_activity_at, s.updated_at) desc, s.session_id desc
       limit $13`,
      [
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        legacyDefaultAllowed(scope),
        owner.ownerPrincipalId,
        query.agentId ?? null,
        query.mode ?? null,
        includeChildren,
        archivedMode,
        searchText,
        cursorAt,
        cursorId,
        limit + 1,
      ],
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeChatCursor({
            activityAt: isoOrNullValue(last.last_activity_at ?? last.updated_at) ?? new Date().toISOString(),
            id: String(last.session_id),
          })
        : null;
    return {
      sessions: page.map((row) =>
        serializeChatSession(row, {
          preview: row.last_message ?? row.first_message ?? null,
          lastMessage: row.last_message ?? null,
          lastMessageAt: isoOrNullValue(row.last_message_at),
          firstMessage: row.first_message ?? null,
          messageCount: Number(row.message_count ?? 0),
          agentName: row.agent_name ?? null,
          resolvedModel: row.resolved_model ?? null,
          latestRunProvider: row.provider ?? null,
          ...chatDeploymentExtras(row),
        }),
      ),
      ...(nextCursor ? { nextCursor } : {}),
    };
  });

  app.get("/v1/sessions/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "read", "runs:read", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const { row, scope } = access;
    annotateRequest(request, "sessionId", id);
    if (row.kind !== "root" && row.kind !== "fork") {
      const messages = await new PgAgentSessionStore(deps.db, scope.tenantId).listMessages(id);
      return {
        session: row.descriptor,
        chat: serializeChatSession(row),
        sessionId: id,
        messages,
      };
    }
    const query = request.query as { limit?: string; before?: string; after?: string };
    const limit = Math.min(Math.max(Number(query.limit ?? 100) || 100, 1), 500);
    const store = new PgSessionTranscriptStore(deps.db, scope.tenantId);
    const beforeNumber = query.before !== undefined ? Number(query.before) : undefined;
    const afterNumber = query.after !== undefined ? Number(query.after) : undefined;
    const messages = await store.listUiMessages(id, {
      limit,
      ...(Number.isFinite(beforeNumber) ? { before: beforeNumber } : {}),
      ...(Number.isFinite(afterNumber) ? { after: afterNumber } : {}),
    });
    const assistantRunIds = messages
      .filter((message) => message.role === "assistant" && typeof message.runId === "string" && message.runId)
      .map((message) => message.runId!);
    const summaries = assistantRunIds.length > 0
      ? await runActivity.summaries(scope.tenantId, assistantRunIds)
      : undefined;
    const messagesWithActivity = summaries
      ? messages.map((message) => {
          if (message.role !== "assistant" || !message.runId) return message;
          const summary = summaries.get(message.runId);
          return summary ? { ...message, activitySummary: summary } : message;
        })
      : messages;
    const earliest = messages[0]?.sequence;
    const older = earliest !== undefined
      ? await deps.db.one<{ exists: boolean }>(
          `select exists(
             select 1 from session_transcript
             where session_id = $1 and ui_visible = true and sequence < $2
           ) as exists`,
          [id, earliest],
        )
      : undefined;
    const latestRunRow = await deps.db.one<Record<string, any>>(
      `select id, status, principal_id, error, pending_approvals, created_at, updated_at,
              attempt, retry_of_run_id, resolved_model, provider, mode,
              draft_id, draft_revision, config_hash, client_request_id, agent_version_id,
              deployment_id, agent_version, version_source,
              output->>'finishReason' as finish_reason
       from runs where session_id = $1 and tenant_id = $2
       order by created_at desc, id desc limit 1`,
      [id, scope.tenantId],
    );
    let latestRun: Record<string, any> | null = null;
    if (latestRunRow) {
      const { principal_id: runPrincipalId, ...restLatestRun } = latestRunRow;
      if (Array.isArray(restLatestRun.pending_approvals) && restLatestRun.pending_approvals.length > 0) {
        restLatestRun.pending_approvals = await runActivity.pendingApprovals({
          tenantId: scope.tenantId,
          runId: String(latestRunRow.id),
          run: {
            id: String(latestRunRow.id),
            status: String(latestRunRow.status),
            principal_id: runPrincipalId,
            pending_approvals: latestRunRow.pending_approvals,
          },
          viewer: {
            principalId: auth.principalId,
            role: auth.role,
            grants: auth.grants ?? [],
          },
        });
      }
      latestRun = restLatestRun;
    }
    const deploymentRow = await deps.db.one<Record<string, any>>(
      `select s.deployment_id,
              sd.id as session_deployment_id,
              sdv.version as session_deployment_version,
              active_ep.deployment_id as active_deployment_id,
              adv.version as active_deployment_version
       from sessions s
       left join deployments sd on sd.id = s.deployment_id
       left join agent_versions sdv on sdv.id = sd.version_id
       left join lateral (
         select ep.deployment_id from environment_pointers ep
         where ep.tenant_id = s.tenant_id
           and ep.agent_id = s.active_agent_id
           and coalesce(ep.project_id, '') = coalesce(s.project_id, '')
           and coalesce(ep.environment_id, '') = coalesce(s.environment_id, '')
         limit 1
       ) active_ep on true
       left join deployments ad on ad.id = active_ep.deployment_id
         and ad.agent_id = s.active_agent_id
         and ad.tenant_id = s.tenant_id
       left join agent_versions adv on adv.id = ad.version_id
       where s.session_id = $1 and s.tenant_id = $2`,
      [id, scope.tenantId],
    );
    const agentRow = row.active_agent_id
      ? await deps.db.one<{ name: string }>(
          `select name from agents where id = $1 and tenant_id = $2`,
          [row.active_agent_id, scope.tenantId],
        )
      : undefined;
    const omitted = await deps.db.one<{ count: number }>(
      `select count(*)::int as count from session_transcript
       where session_id = $1 and ui_visible = true
         and (sequence <= $2 or include_in_context = false)`,
      [id, Number(row.compaction_sequence ?? 0)],
    );
    const context = {
      headSequence: Number(row.head_sequence ?? 0),
      compactionSequence: Number(row.compaction_sequence ?? 0),
      compacted: Number(row.compaction_sequence ?? 0) > 0,
      omittedMessages: Number(omitted?.count ?? 0),
      truncated: Number(omitted?.count ?? 0) > 0,
    };
    return {
      session: serializeChatSession(row, {
        agent_name: agentRow?.name ?? null,
        agentName: agentRow?.name ?? null,
        ...chatDeploymentExtras({ ...row, ...(deploymentRow ?? {}) }),
      }),
      sessionId: id,
      messages: messagesWithActivity,
      latestRun: latestRun ?? null,
      context,
      hasMore: Boolean(older?.exists),
      ...(earliest !== undefined ? { nextCursor: String(earliest) } : {}),
    };
  });

  const parseExpectedChatRevision = (request: FastifyRequest, body: Record<string, any>): number | undefined => {
    const header = request.headers["if-match"];
    let headerValue: number | undefined;
    if (typeof header === "string" && header.trim()) {
      const match = /^(?:W\/)?"?(\d+)"?$/.exec(header.trim());
      if (!match) {
        throw new ApiHttpError(400, "INVALID_REVISION", "If-Match must be a numeric revision", {
          fieldPath: "If-Match",
          retryable: false,
        });
      }
      headerValue = Number(match[1]);
    }
    const rawBody = body.expectedRevision ?? body.revision;
    let bodyValue: number | undefined;
    if (rawBody !== undefined && rawBody !== null) {
      if (typeof rawBody !== "number" || !Number.isInteger(rawBody) || rawBody < 1) {
        throw new ApiHttpError(400, "INVALID_REVISION", "expectedRevision must be a positive integer", {
          fieldPath: "expectedRevision",
          retryable: false,
        });
      }
      bodyValue = rawBody;
    }
    if (headerValue !== undefined && bodyValue !== undefined && headerValue !== bodyValue) {
      throw new ApiHttpError(400, "INVALID_REVISION", "If-Match and expectedRevision disagree", { retryable: false });
    }
    return headerValue ?? bodyValue;
  };

  app.patch("/v1/sessions/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "write", "sessions:write", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const { row, scope } = access;
    if (row.kind !== "root" && row.kind !== "fork") {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "child sessions are managed by their parent" } };
    }
    const body = (request.body ?? {}) as Record<string, any>;
    const hasModel = body.model !== undefined;
    const hasTitle = body.title !== undefined;
    const hasArchived = body.archived !== undefined;
    if (!hasModel && !hasTitle && !hasArchived) {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "model, title or archived is required" } };
    }
    if (hasTitle && body.title !== null && typeof body.title !== "string") {
      reply.code(400);
      return { error: { code: "INVALID_TITLE", message: "title must be a string" } };
    }
    if (hasArchived && typeof body.archived !== "boolean") {
      reply.code(400);
      return { error: { code: "INVALID_ARCHIVE", message: "archived must be a boolean" } };
    }
    let modelSelection: { model: string; connectionId?: string | null } | null | undefined;
    if (hasModel) {
      const normalized = normalizeChatModelInput(body.model);
      if (normalized === "invalid") {
        reply.code(400);
        return { error: { code: "INVALID_MODEL", message: "model must be a non-empty string, null or { connectionId, model }" } };
      }
      modelSelection = normalized ?? null;
    }
    const expectedRevision = parseExpectedChatRevision(request, body);
    if (expectedRevision !== undefined && expectedRevision !== Number(row.revision ?? 1)) {
      throw new ApiHttpError(409, "REVISION_CONFLICT", "This chat was updated from another tab or device.", {
        retryable: false,
        details: { currentRevision: Number(row.revision ?? 1) },
      });
    }
    if (modelSelection?.model) {
      if (row.mode === "live") {
        const deployment = await resolveChatDeployment(scope, row.active_agent_id, row);
        const expectedConnection =
          typeof deployment.config?.model?.connectionId === "string"
            ? deployment.config.model.connectionId.trim()
            : "";
        if (expectedConnection && modelSelection.connectionId && modelSelection.connectionId !== expectedConnection) {
          throw new ApiHttpError(409, "MODEL_CONNECTION_NOT_ALLOWED", "The selected model does not belong to the deployed provider connection.", {
            fieldPath: "model",
            retryable: false,
          });
        }
        await validateDeploymentModelOverride(executorFor(deps.db), scope.tenantId, deployment.id, modelSelection.model);
      } else if (row.mode === "draft") {
        const draft = await deps.db.one<{ config: AgentVersionConfig }>(
          `select config from agent_drafts
           where tenant_id = $1 and agent_id = $2 and archived_at is null
           order by updated_at desc, revision desc, id desc limit 1`,
          [scope.tenantId, row.active_agent_id],
        );
        if (draft) {
          const connectionId = modelSelection.connectionId ?? draft.config.model.connectionId;
          await validateAgentModelBinding(
            executorFor(deps.db),
            scope.tenantId,
            {
              ...draft.config,
              model: {
                ...draft.config.model,
                ...(connectionId ? { connectionId } : {}),
                model: modelSelection.model,
              },
            },
            { requireActive: true },
          );
        }
      }
    }
    const updated = await deps.db.tx(async (client) => {
      const result = await client.query<Record<string, any>>(
        `update sessions set
           model = case when $3::boolean then $4 else model end,
           model_connection_id = case when $5::boolean then $6 else model_connection_id end,
           title = case when $7::boolean then $8 else title end,
           title_manual = case when $7::boolean then true else title_manual end,
           archived_at = case when $9::boolean then (case when $10::boolean then now() else null end) else archived_at end,
           revision = revision + 1,
           updated_at = now()
         where session_id = $1 and tenant_id = $2 and deleted_at is null
           and ($11::int is null or revision = $11)
         returning *`,
        [
          id,
          scope.tenantId,
          hasModel,
          modelSelection?.model ?? null,
          hasModel,
          modelSelection?.connectionId ?? null,
          hasTitle,
          typeof body.title === "string" ? body.title.trim() : body.title,
          hasArchived,
          body.archived === true,
          expectedRevision ?? null,
        ],
      );
      if (!result.rows[0] && expectedRevision === undefined) {
        throw new ApiHttpError(404, "NOT_FOUND", "session not found", { retryable: false });
      }
      if (!result.rows[0]) {
        const current = await client.query<{ revision: number }>(
          `select revision from sessions where session_id = $1 and tenant_id = $2`,
          [id, scope.tenantId],
        );
        throw new ApiHttpError(409, "REVISION_CONFLICT", "This chat was updated from another tab or device.", {
          retryable: false,
          details: { currentRevision: Number(current.rows[0]?.revision ?? 0) },
        });
      }
      return result.rows[0]!;
    });
    await auditScoped(deps.db, auth, scope, "session.update", "session", id, {
      title: hasTitle,
      model: hasModel,
      archived: hasArchived ? body.archived : undefined,
    });
    return { session: serializeChatSession(updated), revision: Number(updated.revision) };
  });

  app.post("/v1/sessions/:id/archive", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "write", "sessions:write", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    if (access.row.kind !== "root" && access.row.kind !== "fork") {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "child sessions are managed by their parent" } };
    }
    const updated = await deps.db.one<Record<string, any>>(
      `update sessions set archived_at = coalesce(archived_at, now()), revision = revision + 1, updated_at = now()
       where session_id = $1 and tenant_id = $2 and deleted_at is null
       returning *`,
      [id, access.scope.tenantId],
    );
    if (!updated) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await auditScoped(deps.db, auth, access.scope, "session.archive", "session", id, {});
    return { session: serializeChatSession(updated), archived: true };
  });

  app.post("/v1/sessions/:id/restore", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "write", "sessions:write", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    if (access.row.kind !== "root" && access.row.kind !== "fork") {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "child sessions are managed by their parent" } };
    }
    const updated = await deps.db.one<Record<string, any>>(
      `update sessions set archived_at = null, revision = revision + 1, updated_at = now()
       where session_id = $1 and tenant_id = $2 and deleted_at is null
       returning *`,
      [id, access.scope.tenantId],
    );
    if (!updated) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await auditScoped(deps.db, auth, access.scope, "session.restore", "session", id, {});
    return { session: serializeChatSession(updated), archived: false };
  });

  app.delete("/v1/sessions/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "write", "sessions:write", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    if (access.row.kind !== "root" && access.row.kind !== "fork") {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "child sessions are managed by their parent" } };
    }
    const activeRuns = await deps.db.tx(async (client) => {
      await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`chat-session:${access.scope.tenantId}:${id}`]);
      const runs = await client.query<{ id: string; agent_id: string; parent_run_id: string | null }>(
        `update runs
         set status = 'cancelled', pending_approvals = '[]'::jsonb, updated_at = now(),
             error = coalesce(error, $3::jsonb)
         where tenant_id = $1 and session_id = $2
           and status = any($4::text[])
         returning id, agent_id, parent_run_id`,
        [
          access.scope.tenantId,
          id,
          JSON.stringify({ code: "CHAT_DELETED", message: "Chat was deleted" }),
          [...ACTIVE_RUN_STATUSES],
        ],
      );
      await client.query(
        `update approval_requests set status = 'cancelled', updated_at = now()
         where tenant_id = $1 and run_id in (
           select id from runs where tenant_id = $1 and session_id = $2
         ) and status = 'pending'`,
        [access.scope.tenantId, id],
      );
      await client.query(
        `update outbox_jobs set status = 'cancelled', lease_owner = null, lease_expires_at = null, updated_at = now()
         where tenant_id = $1 and run_id in (
           select id from runs where tenant_id = $1 and session_id = $2
         ) and status in ('pending', 'running')`,
        [access.scope.tenantId, id],
      );
      await client.query(
        `update sessions set deleted_at = now(), archived_at = coalesce(archived_at, now()),
           revision = revision + 1, updated_at = now()
         where session_id = $1 and tenant_id = $2`,
        [id, access.scope.tenantId],
      );
      await client.query(
        `delete from chat_requests where tenant_id = $1 and session_id = $2`,
        [access.scope.tenantId, id],
      );
      await client.query(
        `delete from run_idempotency where tenant_id = $1 and scope = $2`,
        [access.scope.tenantId, `session:${id}`],
      );
      return runs.rows;
    });
    for (const run of activeRuns) {
      await executor.cancelRun(run.id, "Chat deleted").catch(() => undefined);
      if (deps.config.executionMode === "engine") {
        await createEngineClientForTenant(deps.config, auth.tenantId).cancel(run.id, "Chat deleted").catch(() => undefined);
      }
      const fullRun = await deps.db.one<RunRow>(`select * from runs where id = $1`, [run.id]);
      if (fullRun) await cancelDescendantSessions(deps.db, fullRun, "Chat deleted").catch(() => undefined);
    }
    await auditScoped(deps.db, auth, access.scope, "session.delete", "session", id, {
      cancelledRuns: activeRuns.length,
    });
    return { deleted: true, sessionId: id, cancelledRuns: activeRuns.length };
  });

  app.get("/v1/sessions/:id/activity", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "read", "runs:read", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const query = request.query as { after?: string; limit?: string; includeInternal?: string };
    return {
      events: await activity.list(access.scope.tenantId, {
        sessionId: id,
        ownerPrincipalId: chatOwnerForAuth(auth).ownerPrincipalId,
        ...(query.after ? { after: query.after } : {}),
        ...(query.limit ? { limit: Number(query.limit) } : {}),
        includeInternal: auth.role === "admin" && query.includeInternal === "true",
      }),
    };
  });

  app.post("/v1/sessions/:id/messages", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "write", "sessions:write", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const { row: session, scope } = access;
    const effectiveAuth = scope.tenantId === auth.tenantId ? auth : { ...auth, tenantId: scope.tenantId };
    annotateRequest(request, "sessionId", id);
    const body = (request.body ?? {}) as Record<string, any>;
    if (typeof body.content !== "string" || !body.content.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_MESSAGE", message: "content is required" } };
    }
    if (session.kind !== "root" && session.kind !== "fork") {
      const loaded = await sessionHandle(
        { db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch },
        effectiveAuth,
        id,
      );
      if (!loaded) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "session not found" } };
      }
      await loaded.handle.send(
        sessionMessage(loaded.sessionId, loaded.descriptor.agentId, body.content.trim()),
      );
      return { sessionId: id, status: loaded.handle.descriptor.status };
    }
    const clientRequestId = chatClientRequestKey(body, request);
    return submitChatTurn({
      auth,
      scope,
      session,
      body,
      request,
      clientRequestId,
      operation: "session.message",
      hashSessionId: id,
      reply,
    });
  });

  app.post("/v1/sessions/:id/retry", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "write", "sessions:write", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const { row: session, scope } = access;
    if (session.kind !== "root" && session.kind !== "fork") {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "child sessions are managed by their parent" } };
    }
    const body = (request.body ?? {}) as Record<string, any>;
    const latestRun = await deps.db.one<RunRow>(
      `select * from runs where session_id = $1 and tenant_id = $2
       order by created_at desc, id desc limit 1`,
      [id, scope.tenantId],
    );
    if (!latestRun) {
      reply.code(400);
      return { error: { code: "NOTHING_TO_RETRY", message: "This chat has no failed turn to retry" } };
    }
    if (isActiveRunStatus(latestRun.status)) {
      reply.code(409);
      return {
        error: {
          code: "CHAT_BUSY",
          message: "This chat already has an active run. Wait for it to finish or stop it before retrying.",
          retryable: true,
          details: { activeRunId: latestRun.id, status: latestRun.status, sessionId: id },
        },
      };
    }
    const latestUser = await deps.db.one<{
      message_id: string;
      sequence: string | number;
      content: string;
    }>(
      `select message_id, sequence, coalesce(payload->>'content', '') as content
       from session_transcript
       where session_id = $1 and role = 'user' and ui_visible = true
       order by sequence desc limit 1`,
      [id],
    );
    if (!latestUser || !latestUser.content.trim()) {
      reply.code(400);
      return { error: { code: "NOTHING_TO_RETRY", message: "This chat has no user message to retry" } };
    }
    if (body.runId && typeof body.runId === "string" && body.runId !== latestRun.id) {
      const requested = await deps.db.one<{ id: string }>(
        `select id from runs where id = $1 and session_id = $2 and tenant_id = $3`,
        [body.runId, id, scope.tenantId],
      );
      if (!requested) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "run not found" } };
      }
    }
    const clientRequestId = chatClientRequestKey(body, request);
    return submitChatTurn({
      auth,
      scope,
      session,
      body: { ...body, content: latestUser.content },
      request,
      clientRequestId,
      retryOf: latestRun,
      reusePrompt: {
        messageId: latestUser.message_id,
        sequence: Number(latestUser.sequence),
        content: latestUser.content,
      },
      operation: "session.retry",
      hashSessionId: id,
      reply,
    });
  });

  app.post("/v1/sessions/:id/continue", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "write", "sessions:write", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const { row: session, scope } = access;
    if (session.kind !== "root" && session.kind !== "fork") {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "child sessions are managed by their parent" } };
    }
    const latestRun = await deps.db.one<RunRow>(
      `select * from runs where session_id = $1 and tenant_id = $2
       order by created_at desc, id desc limit 1`,
      [id, scope.tenantId],
    );
    if (isActiveRunStatus(latestRun?.status)) {
      reply.code(409);
      return {
        error: {
          code: "CHAT_BUSY",
          message: "This chat already has an active run. Wait for it to finish or stop it before continuing.",
          retryable: true,
          details: { activeRunId: latestRun?.id, status: latestRun?.status, sessionId: id },
        },
      };
    }
    const finalAssistant = await deps.db.one<{
      metadata: Record<string, unknown> | null;
      message_id: string;
    }>(
      `select metadata, message_id from session_transcript
       where session_id = $1 and run_id = $2 and role = 'assistant' and ui_visible = true
       order by sequence desc limit 1`,
      [id, latestRun?.id ?? null],
    );
    const metadata = finalAssistant?.metadata ?? {};
    const finishReason =
      typeof metadata.finishReason === "string" ? metadata.finishReason : undefined;
    const resumable =
      latestRun?.status === "completed" &&
      metadata.truncated === true &&
      metadata.resumable === true &&
      (finishReason === "max_tokens" || finishReason === "length");
    if (!resumable) {
      reply.code(409);
      return {
        error: {
          code: "NOTHING_TO_CONTINUE",
          message: "This chat has no truncated response to continue.",
          retryable: false,
        },
      };
    }
    const body = (request.body ?? {}) as Record<string, any>;
    const clientRequestId = chatClientRequestKey(body, request);
    return submitChatTurn({
      auth,
      scope,
      session,
      body: {
        ...body,
        content:
          "Continue the previous response exactly where it stopped. Do not repeat text that was already written.",
      },
      request,
      clientRequestId,
      hiddenPrompt: true,
      operation: "session.continue",
      hashSessionId: id,
      reply,
    });
  });

  app.post("/v1/sessions/:id/stop", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "write", "sessions:write", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const body = (request.body ?? {}) as { reason?: string };
    const active = await deps.db.one<{ id: string }>(
      `select id from runs
       where session_id = $1 and tenant_id = $2 and status = any($3::text[])
       order by created_at desc, id desc limit 1`,
      [id, access.scope.tenantId, [...ACTIVE_RUN_STATUSES]],
    );
    if (!active) return { sessionId: id, stopped: false, runId: null };
    const reason = body.reason ?? "Stopped by user";
    const cancelled = await deps.db.tx(async (client) => {
      const updated = await client.query(
        `update runs set status = 'cancelled', pending_approvals = '[]'::jsonb, updated_at = now()
         where id = $1 and tenant_id = $2 and status not in ('completed', 'failed', 'cancelled', 'handoff')
         returning id`,
        [active.id, access.scope.tenantId],
      );
      if (updated.rows.length === 0) return false;
      await client.query(
        `update approval_requests set status = 'cancelled', updated_at = now()
         where run_id = $1 and status = 'pending'`,
        [active.id],
      );
      await client.query(
        `update outbox_jobs set status = 'cancelled', lease_owner = null, lease_expires_at = null, updated_at = now()
         where run_id = $1 and status in ('pending', 'running')`,
        [active.id],
      );
      return true;
    });
    if (!cancelled) return { sessionId: id, stopped: false, runId: active.id };
    if (deps.config.executionMode === "engine") {
      await createEngineClientForTenant(deps.config, auth.tenantId).cancel(active.id, reason).catch(() => undefined);
    } else {
      await executor.cancelRun(active.id, reason);
    }
    const fullRun = await deps.db.one<RunRow>(`select * from runs where id = $1`, [active.id]);
    if (fullRun) await cancelDescendantSessions(deps.db, fullRun, reason).catch(() => undefined);
    await auditScoped(deps.db, auth, access.scope, "run.cancel", "run", active.id, { reason, sessionId: id });
    return { sessionId: id, stopped: true, runId: active.id, status: "cancelled" };
  });

  app.post("/v1/sessions/:id/steer", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(
      auth,
      id,
      "write",
      "sessions:write",
      requestedScope(request),
    );
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const body = request.body as { content?: string };
    if (!body?.content?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_MESSAGE", message: "content is required" } };
    }
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await loaded.handle.steer(body.content.trim());
    return { sessionId: id, status: loaded.handle.descriptor.status };
  });

  app.post("/v1/sessions/:id/ask", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(
      auth,
      id,
      "write",
      "sessions:write",
      requestedScope(request),
    );
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const body = request.body as { question?: string; timeoutMs?: number };
    if (!body?.question?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_QUESTION", message: "question is required" } };
    }
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const response = await loaded.handle.ask(body.question.trim(), body.timeoutMs ?? 30_000);
    return { sessionId: id, message: response };
  });

  app.post("/v1/sessions/:id/wait", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(
      auth,
      id,
      "read",
      "runs:read",
      requestedScope(request),
    );
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const body = (request.body ?? {}) as { for?: "message" | "completion"; timeoutMs?: number };
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const result = await loaded.handle.wait({
      ...(body.for ? { for: body.for } : {}),
      ...(body.timeoutMs ? { timeoutMs: body.timeoutMs } : {}),
    });
    return { sessionId: id, result };
  });

  app.post("/v1/sessions/:id/resume", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(
      auth,
      id,
      "write",
      "sessions:write",
      requestedScope(request),
    );
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const body = request.body as { approved?: boolean; reason?: string };
    if (typeof body?.approved !== "boolean") {
      reply.code(400);
      return { error: { code: "INVALID_DECISION", message: "approved must be boolean" } };
    }
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await loaded.handle.resume({ approved: body.approved, ...(body.reason ? { reason: body.reason } : {}) });
    return { sessionId: id, status: loaded.handle.descriptor.status };
  });

  app.post("/v1/sessions/:id/close", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(
      auth,
      id,
      "write",
      "sessions:write",
      requestedScope(request),
    );
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await loaded.handle.close();
    return { sessionId: id, status: "closed" };
  });

  app.post("/v1/sessions/:id/cancel", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(
      auth,
      id,
      "write",
      "sessions:write",
      requestedScope(request),
    );
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const body = (request.body ?? {}) as { reason?: string };
    const reason = body.reason ?? "Cancelled by client";
    if (access.row.kind === "root" || access.row.kind === "fork") {
      const active = await deps.db.one<{ id: string }>(
        `select id from runs
         where session_id = $1 and tenant_id = $2 and status = any($3::text[])
         order by created_at desc, id desc limit 1`,
        [id, access.scope.tenantId, [...ACTIVE_RUN_STATUSES]],
      );
      if (!active) return { sessionId: id, status: "idle", stopped: false };
      await deps.db.tx(async (client) => {
        await client.query(
          `update runs set status = 'cancelled', pending_approvals = '[]'::jsonb, updated_at = now()
           where id = $1 and tenant_id = $2 and status not in ('completed', 'failed', 'cancelled', 'handoff')`,
          [active.id, access.scope.tenantId],
        );
        await client.query(
          `update approval_requests set status = 'cancelled', updated_at = now()
           where run_id = $1 and status = 'pending'`,
          [active.id],
        );
        await client.query(
          `update outbox_jobs set status = 'cancelled', lease_owner = null, lease_expires_at = null, updated_at = now()
           where run_id = $1 and status in ('pending', 'running')`,
          [active.id],
        );
      });
      if (deps.config.executionMode === "engine") {
        await createEngineClientForTenant(deps.config, auth.tenantId).cancel(active.id, reason).catch(() => undefined);
      } else {
        await executor.cancelRun(active.id, reason);
      }
      const fullRun = await deps.db.one<RunRow>(`select * from runs where id = $1`, [active.id]);
      if (fullRun) await cancelDescendantSessions(deps.db, fullRun, reason).catch(() => undefined);
      await auditScoped(deps.db, auth, access.scope, "run.cancel", "run", active.id, { reason, sessionId: id });
      return { sessionId: id, status: "cancelled", runId: active.id, stopped: true };
    }
    const loaded = await sessionHandle({ db: deps.db, config: deps.config, modelFactory: deps.modelFactory, knowledge, webSearch }, auth, id);
    if (!loaded) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    await loaded.handle.cancel(reason);
    return { sessionId: id, status: "cancelled" };
  });

  // ---------------------------------------------------------------------------
  // Model provider connections: multiple encrypted credentials per tenant and
  // per-agent model bindings. The legacy /v1/providers routes below remain as
  // a documented default-only compatibility surface.
  // ---------------------------------------------------------------------------

  const providerPolicy = () => resolveProviderEndpointPolicy(deps.config);
  const providerExec = () => executorFor(deps.db);
  const isProviderAdmin = (auth: Pick<AuthContext, "role" | "grants" | "restrictedProjectId">): boolean =>
    canManageProviders(auth);
  const requireProviderAdmin = (auth: Pick<AuthContext, "role" | "grants" | "restrictedProjectId">) => {
    if (!isProviderAdmin(auth)) {
      throw new ApiHttpError(
        403,
        "FORBIDDEN",
        auth.restrictedProjectId
          ? "project-restricted API keys cannot manage workspace-wide provider connections"
          : "providers:manage permission or admin role required to manage model provider connections",
        { retryable: false },
      );
    }
  };
  const auditProviderAction = async (
    auth: { tenantId: string; principalId: string },
    action: string,
    connectionId: string | null | undefined,
    outcome: "success" | "failure",
    metadata: Record<string, unknown> = {},
  ) => {
    try {
      await recordProviderConnectionAudit(executorFor(deps.db), {
        tenantId: auth.tenantId,
        principalId: auth.principalId,
        action,
        connectionId: connectionId ?? null,
        outcome,
        metadata,
      });
    } catch {
      // Audit persistence failures must not mask the provider action result.
    }
  };
  const providerFailureMetadata = (error: unknown): Record<string, unknown> => ({
    errorCode:
      error instanceof ProviderError
        ? error.code
        : error instanceof ApiHttpError
          ? error.code
          : "ERROR",
  });

  app.get("/v1/provider-connections", async (request) => {
    const auth = request.auth!;
    const listed = await listProviderConnections(providerExec(), auth.tenantId, {
      includeDisabled: isProviderAdmin(auth),
    });
    return {
      ...listed,
      canManage: isProviderAdmin(auth),
      version: PROVIDER_CONNECTION_API_VERSION,
    };
  });

  app.post("/v1/provider-connections", async (request, reply) => {
    const auth = request.auth!;
    requireProviderAdmin(auth);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const presetId =
      typeof body.presetId === "string"
        ? body.presetId
        : typeof body.provider === "string"
          ? body.provider
          : "";
    const input = {
      name: (body.name ?? "") as string,
      presetId,
      ...(typeof body.baseUrl === "string" ? { baseUrl: body.baseUrl } : {}),
      ...(typeof body.apiKey === "string" ? { apiKey: body.apiKey } : {}),
      ...(typeof body.secretRefId === "string" ? { secretRefId: body.secretRefId } : {}),
      ...(body.settings !== undefined ? { settings: body.settings } : {}),
      ...(typeof body.model === "string" ? { model: body.model } : {}),
      ...(body.setDefault === true || body.makeDefault === true ? { setDefault: true } : {}),
    };
    let createdId: string | undefined;
    try {
      const result = await executeIdempotentMutation<Record<string, unknown>>(deps.db, request, auth, {
        scope: "POST /v1/provider-connections",
        payload: {
          presetId,
          name: typeof body.name === "string" ? body.name : null,
          baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : null,
          model: typeof body.model === "string" ? body.model : null,
          setDefault: body.setDefault === true || body.makeDefault === true,
          settings: body.settings ?? null,
        },
        run: async (client) => {
          const exec = executorForClient(client);
          const created = await createProviderConnectionInTransaction(exec, {
            tenantId: auth.tenantId,
            principalId: auth.principalId,
            secret: secretsKeyFor(deps.config),
            policy: providerPolicy(),
            input,
            ...(deps.config.managedInference?.endpointUrl
              ? { managedInferenceEndpoint: deps.config.managedInference.endpointUrl }
              : {}),
          });
          createdId = created.connection.id;
          await recordProviderConnectionAudit(exec, {
            tenantId: auth.tenantId,
            principalId: auth.principalId,
            action: "provider_connection.create",
            connectionId: created.connection.id,
            outcome: "success",
            metadata: {
              presetId: created.connection.presetId,
              default: created.connection.isDefault,
              model: created.connection.defaultModel,
            },
          });
          return {
            status: 201,
            resourceId: created.connection.id,
            body: { connection: created.connection, default: created.defaultBinding },
          };
        },
      });
      reply.code(result.status);
      if (result.replayed) reply.header("idempotency-replayed", "true");
      return result.body;
    } catch (error) {
      await auditProviderAction(auth, "provider_connection.create", createdId ?? null, "failure", {
        presetId,
        ...providerFailureMetadata(error),
      });
      throw error;
    }
  });

  app.get("/v1/provider-connections/default", async (request) => {
    const auth = request.auth!;
    const listed = await listProviderConnections(providerExec(), auth.tenantId, { includeDisabled: true });
    return { default: listed.default };
  });

  app.put("/v1/provider-connections/default", async (request) => {
    const auth = request.auth!;
    requireProviderAdmin(auth);
    const body = (request.body ?? {}) as { connectionId?: unknown; model?: unknown };
    if (typeof body.connectionId !== "string" || !body.connectionId.trim()) {
      throw new ApiHttpError(400, "INVALID_REQUEST", "connectionId is required", {
        fieldPath: "connectionId",
        retryable: false,
      });
    }
    if (typeof body.model !== "string") {
      throw new ApiHttpError(400, "MODEL_REQUIRED", "model is required", {
        fieldPath: "model",
        retryable: false,
      });
    }
    const connectionId = body.connectionId.trim();
    try {
      const binding = await setDefaultProviderBinding(deps.db, {
        tenantId: auth.tenantId,
        principalId: auth.principalId,
        connectionId,
        model: body.model,
      });
      await auditProviderAction(auth, "provider_connection.default.set", connectionId, "success", {
        model: binding.model,
      });
      return { default: binding };
    } catch (error) {
      await auditProviderAction(auth, "provider_connection.default.set", connectionId, "failure", providerFailureMetadata(error));
      throw error;
    }
  });

  app.post("/v1/provider-connections/test", async (request) => {
    const auth = request.auth!;
    requireProviderAdmin(auth);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const presetId =
      typeof body.presetId === "string"
        ? body.presetId
        : typeof body.provider === "string"
          ? body.provider
          : undefined;
    const connectionId = typeof body.connectionId === "string" ? body.connectionId : undefined;
    try {
      const result = await testProviderConnectionConfig({
        exec: providerExec(),
        tenantId: auth.tenantId,
        secret: secretsKeyFor(deps.config),
        policy: providerPolicy(),
        ...(deps.config.managedInference?.endpointUrl
          ? { managedInferenceEndpoint: deps.config.managedInference.endpointUrl }
          : {}),
        input: {
          ...(connectionId ? { connectionId } : {}),
          ...(presetId ? { presetId } : {}),
          ...(typeof body.baseUrl === "string" ? { baseUrl: body.baseUrl } : {}),
          ...(typeof body.apiKey === "string" ? { apiKey: body.apiKey } : {}),
          ...(typeof body.secretRefId === "string" ? { secretRefId: body.secretRefId } : {}),
          ...(body.settings !== undefined ? { settings: body.settings } : {}),
        },
      });
      await auditProviderAction(auth, "provider_connection.test", connectionId ?? null, "success", {
        presetId: presetId ?? null,
        models: result.models,
        latencyMs: result.latencyMs,
      });
      return result;
    } catch (error) {
      await auditProviderAction(auth, "provider_connection.test", connectionId ?? null, "failure", {
        presetId: presetId ?? null,
        ...providerFailureMetadata(error),
      });
      throw error;
    }
  });

  app.get("/v1/provider-connections/:id", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const exec = providerExec();
    const row = await getProviderConnectionRow(exec, auth.tenantId, id);
    if (!row || (!isProviderAdmin(auth) && row.status !== "active")) {
      throw new ApiHttpError(404, "NOT_FOUND", "provider connection not found", { retryable: false });
    }
    const result = await getProviderConnectionView(exec, auth.tenantId, id);
    return {
      ...result,
      canManage: isProviderAdmin(auth),
      ...(isProviderAdmin(auth)
        ? { dependencies: await connectionDependencies(exec, auth.tenantId, id) }
        : {}),
    };
  });

  app.patch("/v1/provider-connections/:id", async (request) => {
    const auth = request.auth!;
    requireProviderAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    let version: number | undefined;
    if (typeof body.version === "number" && Number.isInteger(body.version)) {
      version = body.version;
    } else if (typeof request.headers["if-match"] === "string") {
      const parsed = Number(request.headers["if-match"].replace(/^W\//, "").replace(/"/g, "").trim());
      if (Number.isInteger(parsed) && parsed >= 0) version = parsed;
    }
    try {
      const connection = await deps.db.tx(async (client) =>
        updateProviderConnectionInTransaction(executorForClient(client), {
          tenantId: auth.tenantId,
          connectionId: id,
          principalId: auth.principalId,
          secret: secretsKeyFor(deps.config),
          policy: providerPolicy(),
          ...(deps.config.managedInference?.endpointUrl
            ? { managedInferenceEndpoint: deps.config.managedInference.endpointUrl }
            : {}),
          input: {
            ...(body.name !== undefined ? { name: body.name as string } : {}),
            ...(typeof body.presetId === "string" ? { presetId: body.presetId } : {}),
            ...(typeof body.provider === "string" ? { presetId: body.provider } : {}),
            ...(typeof body.baseUrl === "string" ? { baseUrl: body.baseUrl } : {}),
            ...(typeof body.apiKey === "string" ? { apiKey: body.apiKey } : {}),
            ...(typeof body.secretRefId === "string" ? { secretRefId: body.secretRefId } : {}),
            ...(body.settings !== undefined ? { settings: body.settings } : {}),
            ...(version !== undefined ? { version } : {}),
          },
        }),
      );
      await auditProviderAction(auth, "provider_connection.update", id, "success", {
        version: connection.version,
        credentialVersion: connection.credentialVersion,
      });
      return { connection };
    } catch (error) {
      await auditProviderAction(auth, "provider_connection.update", id, "failure", providerFailureMetadata(error));
      throw error;
    }
  });

  app.post("/v1/provider-connections/:id/rotate-key", async (request) => {
    const auth = request.auth!;
    requireProviderAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const version =
      typeof body.version === "number" && Number.isInteger(body.version) ? body.version : undefined;
    try {
      const rotated = await deps.db.tx(async (client) =>
        rotateProviderConnectionKeyInTransaction(executorForClient(client), {
          tenantId: auth.tenantId,
          connectionId: id,
          principalId: auth.principalId,
          secret: secretsKeyFor(deps.config),
          input: {
            ...(typeof body.apiKey === "string" ? { apiKey: body.apiKey } : {}),
            ...(typeof body.secretRefId === "string" ? { secretRefId: body.secretRefId } : {}),
            ...(version !== undefined ? { version } : {}),
          },
        }),
      );
      await auditProviderAction(auth, "provider_connection.rotate_key", id, "success", {
        previousCredentialVersion: rotated.previousCredentialVersion,
        credentialVersion: rotated.connection.credentialVersion,
      });
      return rotated;
    } catch (error) {
      await auditProviderAction(auth, "provider_connection.rotate_key", id, "failure", providerFailureMetadata(error));
      throw error;
    }
  });

  for (const action of ["disable", "enable"] as const) {
    app.post(`/v1/provider-connections/:id/${action}`, async (request) => {
      const auth = request.auth!;
      requireProviderAdmin(auth);
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { version?: unknown };
      const version =
        typeof body.version === "number" && Number.isInteger(body.version) ? body.version : undefined;
      try {
        const connection = await setProviderConnectionStatus(deps.db, {
          tenantId: auth.tenantId,
          connectionId: id,
          status: action === "disable" ? "disabled" : "active",
          principalId: auth.principalId,
          ...(version !== undefined ? { version } : {}),
        });
        await auditProviderAction(auth, `provider_connection.${action}`, id, "success", {
          version: connection.version,
        });
        if (action === "disable") {
          return {
            connection,
            dependencies: await connectionDependencies(providerExec(), auth.tenantId, id),
          };
        }
        return { connection };
      } catch (error) {
        await auditProviderAction(auth, `provider_connection.${action}`, id, "failure", providerFailureMetadata(error));
        throw error;
      }
    });
  }

  app.delete("/v1/provider-connections/:id", async (request) => {
    const auth = request.auth!;
    requireProviderAdmin(auth);
    const { id } = request.params as { id: string };
    try {
      const deleted = await deleteProviderConnection(deps.db, {
        tenantId: auth.tenantId,
        connectionId: id,
        principalId: auth.principalId,
      });
      await auditProviderAction(auth, "provider_connection.delete", id, "success", {});
      return deleted;
    } catch (error) {
      await auditProviderAction(auth, "provider_connection.delete", id, "failure", providerFailureMetadata(error));
      throw error;
    }
  });

  app.get("/v1/provider-connections/:id/dependencies", async (request) => {
    const auth = request.auth!;
    requireProviderAdmin(auth);
    const { id } = request.params as { id: string };
    const row = await getProviderConnectionRow(providerExec(), auth.tenantId, id);
    if (!row) {
      throw new ApiHttpError(404, "NOT_FOUND", "provider connection not found", { retryable: false });
    }
    return connectionDependencies(providerExec(), auth.tenantId, id);
  });

  app.post("/v1/provider-connections/:id/test", async (request) => {
    const auth = request.auth!;
    requireProviderAdmin(auth);
    const { id } = request.params as { id: string };
    try {
      const result = await testProviderConnectionConfig({
        exec: providerExec(),
        tenantId: auth.tenantId,
        secret: secretsKeyFor(deps.config),
        policy: providerPolicy(),
        ...(deps.config.managedInference?.endpointUrl
          ? { managedInferenceEndpoint: deps.config.managedInference.endpointUrl }
          : {}),
        input: { connectionId: id },
      });
      await auditProviderAction(auth, "provider_connection.test", id, "success", {
        models: result.models,
        latencyMs: result.latencyMs,
      });
      return result;
    } catch (error) {
      await auditProviderAction(auth, "provider_connection.test", id, "failure", providerFailureMetadata(error));
      throw error;
    }
  });

  app.get("/v1/provider-connections/:id/models", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = (request.query ?? {}) as Record<string, unknown>;
    const refresh = query.refresh === "true" || query.refresh === "1";
    const limit = query.limit !== undefined ? Number(query.limit) : undefined;
    const cursor = typeof query.cursor === "string" && query.cursor ? query.cursor : undefined;
    const row = await getProviderConnectionRow(providerExec(), auth.tenantId, id);
    if (!row || (!isProviderAdmin(auth) && row.status !== "active")) {
      throw new ApiHttpError(404, "NOT_FOUND", "provider connection not found", { retryable: false });
    }
    const result = await listConnectionModels({
      exec: providerExec(),
      tenantId: auth.tenantId,
      connectionId: id,
      secret: secretsKeyFor(deps.config),
      policy: providerPolicy(),
      refresh,
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
      ...(cursor ? { cursor } : {}),
      allowDisabled: isProviderAdmin(auth),
      ...(deps.config.providers?.modelDiscoveryCacheTtlMs !== undefined
        ? { cacheTtlMs: deps.config.providers.modelDiscoveryCacheTtlMs }
        : {}),
      ...(deps.config.providers?.modelDiscoveryMaxModels !== undefined
        ? { maxModels: deps.config.providers.modelDiscoveryMaxModels }
        : {}),
    });
    if (refresh) {
      await auditProviderAction(auth, "provider_connection.models.refresh", id, "success", {
        models: result.models.length,
        cached: result.cached,
      });
    }
    return { ...result, manualModelEntry: !isManagedInferencePreset(row.preset_id) };
  });

  app.get("/v1/models", async (request) => {
    const auth = request.auth!;
    const credential = await getProviderCredential(deps.db, auth.tenantId, secretsKeyFor(deps.config));
    if (!credential) return { provider: null, current: null, models: [] };
    const catalogue = cataloguePreset(credential.provider);
    const preset = resolveRuntimePreset(credential.provider);
    if (!catalogue || !preset) {
      throw new ApiHttpError(400, "UNSUPPORTED_PROVIDER", `unsupported provider ${credential.provider}`, {
        retryable: false,
      });
    }
    let settings: Record<string, string> = {};
    if (credential.connectionId) {
      const row = await getProviderConnectionRow(providerExec(), auth.tenantId, credential.connectionId);
      if (row?.settings && typeof row.settings === "object" && !Array.isArray(row.settings)) {
        settings = Object.fromEntries(
          Object.entries(row.settings as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        );
      }
    }
    const fetched = await fetchProviderModelsForPreset({
      preset,
      catalogue,
      baseUrl: credential.baseUrl,
      ...(credential.apiKey ? { apiKey: credential.apiKey } : {}),
      settings,
      policy: providerPolicy(),
      maxModels: deps.config.providers?.modelDiscoveryMaxModels,
    });
    return { provider: credential.provider, current: credential.model, models: fetched.models };
  });

  app.get("/v1/providers", async (request, reply) => {
    const auth = request.auth!;
    if (!isProviderAdmin(auth)) {
      reply.code(403);
      return {
        error: {
          code: "FORBIDDEN",
          message: auth.restrictedProjectId
            ? "project-restricted API keys cannot manage workspace-wide provider connections"
            : "admin role required",
        },
      };
    }
    if (deps.config.model.mode === "deterministic") {
      return {
        provider: {
          provider: "deterministic",
          name: "Deterministic model",
          protocol: "deterministic",
          baseUrl: "",
          model: "deterministic",
          hasApiKey: true,
          updatedAt: new Date().toISOString(),
        },
        presets: listProviderPresets(),
      };
    }
    return {
      provider: await getMaskedProvider(deps.db, auth.tenantId),
      presets: listProviderPresets(),
    };
  });

  app.put("/v1/providers", async (request, reply) => {
    const auth = request.auth!;
    if (!isProviderAdmin(auth)) {
      reply.code(403);
      return {
        error: {
          code: "FORBIDDEN",
          message: auth.restrictedProjectId
            ? "project-restricted API keys cannot manage workspace-wide provider connections"
            : "admin role required",
        },
      };
    }
    const body = (request.body ?? {}) as {
      provider?: string;
      baseUrl?: string;
      model?: string;
      apiKey?: string;
    };
    if (!body.provider) {
      reply.code(400);
      return { error: { code: "INVALID_PROVIDER", message: "provider is required" } };
    }
    try {
      const provider = await saveProviderCredential(
        deps.db,
        auth.tenantId,
        {
          provider: body.provider,
          ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}),
          ...(body.model ? { model: body.model } : {}),
          ...(body.apiKey ? { apiKey: body.apiKey } : {}),
        },
        secretsKeyFor(deps.config),
        { policy: providerPolicy(), principalId: auth.principalId },
      );
      await audit(deps.db, auth, "provider.update", "provider", auth.tenantId, {
        provider: provider.provider,
      });
      return { provider };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      reply.code(400);
      return { error: { code: "INVALID_PROVIDER", message: error instanceof Error ? error.message : String(error) } };
    }
  });

  app.post("/v1/providers/test", async (request, reply) => {
    const auth = request.auth!;
    if (!isProviderAdmin(auth)) {
      reply.code(403);
      return {
        error: {
          code: "FORBIDDEN",
          message: auth.restrictedProjectId
            ? "project-restricted API keys cannot manage workspace-wide provider connections"
            : "admin role required",
        },
      };
    }
    const body = (request.body ?? {}) as {
      provider?: string;
      baseUrl?: string;
      model?: string;
      apiKey?: string;
    };
    const saved = await getProviderCredential(deps.db, auth.tenantId, secretsKeyFor(deps.config));
    const provider = body.provider || saved?.provider;
    const rawBaseUrl = body.baseUrl || saved?.baseUrl;
    if (!provider || !rawBaseUrl) {
      reply.code(400);
      return { error: { code: "PROVIDER_NOT_CONFIGURED", message: "baseUrl and apiKey are required" } };
    }
    const catalogue = cataloguePreset(provider);
    const runtimePreset = resolveRuntimePreset(provider);
    if (!catalogue || !runtimePreset) {
      reply.code(400);
      return { error: { code: "INVALID_PROVIDER", message: `unsupported provider ${provider}` } };
    }
    const baseUrl = normalizeBaseUrl(rawBaseUrl, catalogue);
    const apiKeyInput = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    let effectiveApiKey = apiKeyInput;
    if (!apiKeyInput) {
      // Omitted keys may only reuse a saved credential for the same destination.
      const savedCatalogue = saved ? cataloguePreset(saved.provider) : undefined;
      let savedBase = "";
      if (saved && savedCatalogue) {
        try {
          savedBase = normalizeBaseUrl(saved.baseUrl, savedCatalogue);
        } catch {
          savedBase = saved.baseUrl;
        }
      }
      if (!saved || saved.provider !== provider || savedBase !== baseUrl) {
        reply.code(400);
        return {
          error: {
            code: "CREDENTIAL_REQUIRED",
            message: saved
              ? "apiKey is required when testing a different provider or endpoint"
              : "apiKey is required",
          },
        };
      }
      effectiveApiKey = saved.apiKey;
    }
    const result = await testProviderConnectionConfig({
      exec: providerExec(),
      tenantId: auth.tenantId,
      secret: secretsKeyFor(deps.config),
      policy: providerPolicy(),
      input: {
        presetId: provider,
        baseUrl,
        ...(effectiveApiKey ? { apiKey: effectiveApiKey } : {}),
      },
    });
    await audit(deps.db, auth, "provider.test", "provider", auth.tenantId, {
      provider,
      models: result.models,
    });
    return result;
  });

  app.get("/v1/web-search", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageWebSearch(auth)) {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "web_search:manage permission or admin role required" } };
    }
    const view = await webSearch.masked(auth.tenantId);
    return { ...view.settings, providers: view.providers, usage: view.usage };
  });

  app.put("/v1/web-search", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageWebSearch(auth)) {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "web_search:manage permission or admin role required" } };
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const view = await webSearch.save(auth.tenantId, body);
      await audit(deps.db, auth, "web_search.update", "tenant", auth.tenantId, {
        provider: view.settings.provider,
        enabled: view.settings.enabled,
      });
      return { ...view.settings, providers: view.providers, usage: view.usage };
    } catch (error) {
      reply.code(400);
      return {
        error: {
          code: "INVALID_WEB_SEARCH",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });

  app.post("/v1/web-search/test", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageWebSearch(auth)) {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "web_search:manage permission or admin role required" } };
    }
    const body = (request.body ?? {}) as {
      provider?: string;
      apiKey?: string;
      baseUrl?: string;
    };
    try {
      const result = await webSearch.test(auth.tenantId, body);
      await audit(deps.db, auth, "web_search.test", "tenant", auth.tenantId, {
        provider: result.provider,
        resultCount: result.resultCount,
      });
      return result;
    } catch (error) {
      reply.code(502);
      return {
        error: {
          code: "WEB_SEARCH_TEST_FAILED",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });

  app.get("/v1/web-search/usage", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageWebSearch(auth)) {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "web_search:manage permission or admin role required" } };
    }
    const view = await webSearch.masked(auth.tenantId);
    return { usage: view.usage, settings: view.settings };
  });

  app.delete("/v1/web-search/credentials/:provider", async (request, reply) => {
    const auth = request.auth!;
    if (!canManageWebSearch(auth)) {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "web_search:manage permission or admin role required" } };
    }
    const { provider } = request.params as { provider: string };
    try {
      const view = await webSearch.deleteCredential(auth.tenantId, provider);
      await audit(deps.db, auth, "web_search.credential.delete", "tenant", auth.tenantId, {
        provider,
      });
      return { ...view.settings, providers: view.providers, usage: view.usage };
    } catch (error) {
      reply.code(400);
      return {
        error: {
          code: "INVALID_WEB_SEARCH_CREDENTIAL",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });


  // ---------------------------------------------------------------------------
  // Plan 7 (AGT-52): outbound authenticated private connector pilot
  // ---------------------------------------------------------------------------

  const privateConnectorFeature = (): void => {
    if (deps.config.privateConnectivity?.enabled !== true) {
      throw new ApiHttpError(403, "PRIVATE_CONNECTIVITY_DISABLED", "private connectivity pilot is not enabled", {
        retryable: false,
      });
    }
  };
  const privateConnectorError = (error: unknown): never => {
    if (error instanceof PrivateConnectorError) {
      throw new ApiHttpError(error.statusCode, error.code, error.message, {
        retryable: false,
        ...(error.details ? { details: error.details } : {}),
      });
    }
    throw error;
  };
  const privateConnectorScopeOf = (scope: ResolvedScope): PrivateConnectorScope => ({
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    legacyDefault: legacyDefaultAllowed(scope),
  });
  const connectorHostBody = (request: FastifyRequest): Record<string, unknown> => {
    const body = request.body && typeof request.body === "object" ? (request.body as Record<string, unknown>) : {};
    return body;
  };
  const connectorHostToken = (request: FastifyRequest, body: Record<string, unknown>): string => {
    const authorization = request.headers.authorization;
    if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
      return authorization.slice("Bearer ".length).trim();
    }
    return typeof body.sessionToken === "string" ? body.sessionToken : "";
  };
  const connectorHostAllowed = (): void => {
    privateConnectorFeature();
    if (outboundEffectsDisabled(deps.config)) {
      throw new ApiHttpError(503, "OUTBOUND_EFFECTS_DISABLED", "outbound effects are disabled for restore validation", {
        retryable: false,
      });
    }
  };

  app.get("/v1/private-connectors", async (request) => {
    privateConnectorFeature();
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    requireAdmin(auth);
    requireWorkspaceAdmin(auth, scope.tenantId);
    return { connectors: await listPrivateConnectors(deps.db, privateConnectorScopeOf(scope)).catch(privateConnectorError) };
  });

  app.post("/v1/private-connectors", async (request, reply) => {
    privateConnectorFeature();
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireAdmin(auth);
    requireWorkspaceAdmin(auth, scope.tenantId);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const result = await createPrivateConnector(deps.db, {
      scope: privateConnectorScopeOf(scope),
      principalId: auth.principalId,
      name: String(body.name ?? ""),
      ...(body.hostLabel !== undefined ? { hostLabel: body.hostLabel as string | null } : {}),
      ...(body.allowedServices !== undefined ? { allowedServices: body.allowedServices as string[] } : {}),
      ...(body.capabilities !== undefined ? { capabilities: body.capabilities as never } : {}),
    }).catch(privateConnectorError);
    await audit(deps.db, auth, "private_connector.create", "private_connector", result.connector.id, {
      name: result.connector.name,
      capabilities: result.connector.capabilities.map((entry) => entry.capability),
    });
    reply.code(201);
    return result;
  });

  app.get("/v1/private-connectors/:id", async (request) => {
    privateConnectorFeature();
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:read", requestedScope(request));
    requireAdmin(auth);
    requireWorkspaceAdmin(auth, scope.tenantId);
    const { id } = request.params as { id: string };
    const connector = await getPrivateConnector(deps.db, privateConnectorScopeOf(scope), id).catch(privateConnectorError);
    return { connector };
  });

  app.patch("/v1/private-connectors/:id", async (request) => {
    privateConnectorFeature();
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireAdmin(auth);
    requireWorkspaceAdmin(auth, scope.tenantId);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const connector = await updatePrivateConnector(deps.db, {
      scope: privateConnectorScopeOf(scope),
      id,
      principalId: auth.principalId,
      expectedRevision: Number(body.expectedRevision),
      ...(body.name !== undefined ? { name: body.name as string } : {}),
      ...(body.hostLabel !== undefined ? { hostLabel: body.hostLabel as string | null } : {}),
      ...(body.allowedServices !== undefined ? { allowedServices: body.allowedServices as string[] } : {}),
      ...(body.capabilities !== undefined ? { capabilities: body.capabilities as never } : {}),
    }).catch(privateConnectorError);
    await audit(deps.db, auth, "private_connector.update", "private_connector", connector.id, {
      revision: connector.revision,
      capabilities: connector.capabilities.map((entry) => entry.capability),
    });
    return { connector };
  });

  app.post("/v1/private-connectors/:id/rotate-enrollment", async (request) => {
    privateConnectorFeature();
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireAdmin(auth);
    requireWorkspaceAdmin(auth, scope.tenantId);
    const { id } = request.params as { id: string };
    const result = await rotateConnectorEnrollment(deps.db, {
      scope: privateConnectorScopeOf(scope),
      id,
      principalId: auth.principalId,
    }).catch(privateConnectorError);
    await audit(deps.db, auth, "private_connector.rotate_enrollment", "private_connector", id, {
      revision: result.connector.revision,
    });
    return result;
  });

  for (const action of ["disconnect", "enable", "revoke"] as const) {
    app.post(`/v1/private-connectors/:id/${action}`, async (request) => {
      privateConnectorFeature();
      const auth = request.auth!;
      const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
      requireAdmin(auth);
      requireWorkspaceAdmin(auth, scope.tenantId);
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as Record<string, unknown>;
      const connector = await setPrivateConnectorStatus(deps.db, {
        scope: privateConnectorScopeOf(scope),
        id,
        principalId: auth.principalId,
        action,
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
      }).catch(privateConnectorError);
      await audit(deps.db, auth, `private_connector.${action}`, "private_connector", id, {
        status: connector.status,
        revision: connector.revision,
      });
      return { connector };
    });
  }

  app.post("/v1/private-connectors/:id/invoke", async (request) => {
    privateConnectorFeature();
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "agents:write", requestedScope(request));
    requireAdmin(auth);
    requireWorkspaceAdmin(auth, scope.tenantId);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const output = await connectorInvoke(deps.db, {
      scope: privateConnectorScopeOf(scope),
      connectorId: id,
      capability: String(body.capability ?? ""),
      arguments: body.arguments ?? {},
      ...(typeof body.toolName === "string" ? { toolName: body.toolName } : {}),
      ...(typeof body.runId === "string" ? { runId: body.runId } : {}),
      ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
      ...(typeof body.idempotencyKey === "string" ? { idempotencyKey: body.idempotencyKey } : {}),
      ...(typeof body.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {}),
      ...(typeof body.pollIntervalMs === "number" ? { pollIntervalMs: body.pollIntervalMs } : {}),
    }).catch(privateConnectorError);
    return { output };
  });

  app.post("/v1/connector/exchange", async (request) => {
    connectorHostAllowed();
    const body = connectorHostBody(request);
    return exchangeConnectorEnrollment(deps.db, {
      connectorId: String(body.connectorId ?? ""),
      enrollmentToken: String(body.enrollmentToken ?? ""),
      ...(typeof body.ttlSeconds === "number" ? { ttlSeconds: body.ttlSeconds } : {}),
    }).catch(privateConnectorError);
  });

  app.get("/v1/connector/session", async (request) => {
    connectorHostAllowed();
    const token = connectorHostToken(request, connectorHostBody(request));
    if (!token) {
      throw new ApiHttpError(401, "CONNECTOR_INVALID_TOKEN", "A connector session token is required", { retryable: false });
    }
    return authenticateConnectorSession(deps.db, token).catch(privateConnectorError);
  });

  app.post("/v1/connector/session/renew", async (request) => {
    connectorHostAllowed();
    const body = connectorHostBody(request);
    return renewConnectorSession(deps.db, {
      sessionToken: connectorHostToken(request, body),
      ...(typeof body.ttlSeconds === "number" ? { ttlSeconds: body.ttlSeconds } : {}),
    }).catch(privateConnectorError);
  });

  app.post("/v1/connector/heartbeat", async (request) => {
    connectorHostAllowed();
    const body = connectorHostBody(request);
    return heartbeatConnector(deps.db, {
      sessionToken: connectorHostToken(request, body),
    }).catch(privateConnectorError);
  });

  app.post("/v1/connector/invocations/claim", async (request) => {
    connectorHostAllowed();
    const body = connectorHostBody(request);
    const invocations = await claimConnectorInvocations(deps.db, {
      sessionToken: connectorHostToken(request, body),
      ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
      ...(typeof body.leaseSeconds === "number" ? { leaseSeconds: body.leaseSeconds } : {}),
    }).catch(privateConnectorError);
    return { invocations };
  });

  app.post("/v1/connector/invocations/:id/heartbeat", async (request) => {
    connectorHostAllowed();
    const body = connectorHostBody(request);
    const { id } = request.params as { id: string };
    return heartbeatConnectorInvocation(deps.db, {
      sessionToken: connectorHostToken(request, body),
      invocationId: id,
      ...(typeof body.leaseSeconds === "number" ? { leaseSeconds: body.leaseSeconds } : {}),
    }).catch(privateConnectorError);
  });

  app.post("/v1/connector/invocations/:id/complete", async (request) => {
    connectorHostAllowed();
    const body = connectorHostBody(request);
    const { id } = request.params as { id: string };
    return completeConnectorInvocation(deps.db, {
      sessionToken: connectorHostToken(request, body),
      invocationId: id,
      ...(body.result !== undefined ? { result: body.result } : {}),
      ...(body.error !== undefined ? { error: body.error } : {}),
    }).catch(privateConnectorError);
  });


  // ---------------------------------------------------------------------------
  // Plan 7 (AGT-53): optional enterprise identity and secret resolver adapters
  // ---------------------------------------------------------------------------

  const enterpriseIdentityFeature = (): void => {
    if (deps.config.enterprise?.identityEnabled !== true) {
      throw new ApiHttpError(403, "ENTERPRISE_IDENTITY_DISABLED", "enterprise identity federation is not enabled", {
        retryable: false,
      });
    }
  };
  const enterpriseSecretFeature = (): void => {
    if (deps.config.enterprise?.secretResolversEnabled !== true) {
      throw new ApiHttpError(403, "ENTERPRISE_SECRET_RESOLVERS_DISABLED", "secret resolver adapter is not enabled", {
        retryable: false,
      });
    }
  };
  const enterpriseError = (error: unknown): never => {
    if (error instanceof EnterpriseError) {
      throw new ApiHttpError(error.status, error.code, error.message, {
        retryable: false,
        ...(error.fieldPath ? { fieldPath: error.fieldPath } : {}),
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
    }
    if (error instanceof SecretResolverError) {
      throw new ApiHttpError(error.status ?? 400, error.code, error.message, { retryable: false });
    }
    throw error;
  };

  app.get("/v1/enterprise/identity-providers", async (request) => {
    enterpriseIdentityFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    return { providers: await listIdentityProviders(deps.db, auth.tenantId).catch(enterpriseError) };
  });

  app.post("/v1/enterprise/identity-providers", async (request, reply) => {
    enterpriseIdentityFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const provider = await createIdentityProvider(deps.db, {
      tenantId: auth.tenantId,
      principalId: auth.principalId,
      name: String(body.name ?? ""),
      ...(body.protocol !== undefined ? { protocol: body.protocol as "oidc" } : {}),
      ...(body.issuer !== undefined ? { issuer: body.issuer as string | null } : {}),
      tokenEndpoint: String(body.tokenEndpoint ?? ""),
      userinfoEndpoint: String(body.userinfoEndpoint ?? ""),
      ...(body.jwksUri !== undefined ? { jwksUri: body.jwksUri as string | null } : {}),
      ...(body.authorizationEndpoint !== undefined
        ? { authorizationEndpoint: body.authorizationEndpoint as string | null }
        : {}),
      clientId: String(body.clientId ?? ""),
      ...(body.clientSecret !== undefined ? { clientSecret: body.clientSecret as string | null } : {}),
      ...(Array.isArray(body.scopes) ? { scopes: body.scopes as string[] } : {}),
      ...(typeof body.groupClaim === "string" ? { groupClaim: body.groupClaim } : {}),
      ...(deps.config.secretsKey ? { secretsKey: deps.config.secretsKey } : {}),
    }).catch(enterpriseError);
    await audit(deps.db, auth, "identity_provider.create", "identity_provider", provider.id, {
      name: provider.name,
      revision: provider.revision,
      hasClientSecret: provider.hasClientSecret,
    });
    reply.code(201);
    return { provider };
  });

  app.get("/v1/enterprise/identity-providers/:id", async (request) => {
    enterpriseIdentityFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const provider = await getIdentityProvider(deps.db, auth.tenantId, id).catch(enterpriseError);
    if (!provider) throw new ApiHttpError(404, "IDENTITY_PROVIDER_NOT_FOUND", "identity provider not found", { retryable: false });
    return { provider };
  });

  app.patch("/v1/enterprise/identity-providers/:id", async (request) => {
    enterpriseIdentityFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const patchSource =
      body.patch && typeof body.patch === "object" && !Array.isArray(body.patch)
        ? (body.patch as Record<string, unknown>)
        : Object.fromEntries(Object.entries(body).filter(([key]) => key !== "expectedRevision"));
    const allowedPatchKeys = [
      "name",
      "protocol",
      "issuer",
      "tokenEndpoint",
      "userinfoEndpoint",
      "jwksUri",
      "authorizationEndpoint",
      "clientId",
      "clientSecret",
      "scopes",
      "groupClaim",
    ];
    const patch = Object.fromEntries(
      Object.entries(patchSource).filter(([key, value]) => allowedPatchKeys.includes(key) && value !== undefined),
    );
    const provider = await updateIdentityProvider(deps.db, {
      tenantId: auth.tenantId,
      id,
      expectedRevision: Number(body.expectedRevision),
      principalId: auth.principalId,
      ...(deps.config.secretsKey ? { secretsKey: deps.config.secretsKey } : {}),
      patch,
    }).catch(enterpriseError);
    await audit(deps.db, auth, "identity_provider.update", "identity_provider", provider.id, {
      revision: provider.revision,
      hasClientSecret: provider.hasClientSecret,
    });
    return { provider };
  });

  app.post("/v1/enterprise/identity-providers/:id/status", async (request) => {
    enterpriseIdentityFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const provider = await setIdentityProviderStatus(deps.db, {
      tenantId: auth.tenantId,
      id,
      principalId: auth.principalId,
      status: body.status === "disabled" ? "disabled" : "active",
    }).catch(enterpriseError);
    await audit(deps.db, auth, "identity_provider.status", "identity_provider", provider.id, {
      status: provider.status,
    });
    return { provider };
  });

  app.get("/v1/enterprise/identity-providers/:id/revisions", async (request) => {
    enterpriseIdentityFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    return {
      revisions: await listIdentityProviderRevisions(deps.db, auth.tenantId, id).catch(enterpriseError),
    };
  });

  app.post("/v1/enterprise/identity-providers/:id/rollback", async (request) => {
    enterpriseIdentityFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const provider = await rollbackIdentityProvider(deps.db, {
      tenantId: auth.tenantId,
      providerId: id,
      revision: Number(body.revision),
      principalId: auth.principalId,
    }).catch(enterpriseError);
    await audit(deps.db, auth, "identity_provider.rollback", "identity_provider", provider.id, {
      revision: Number(body.revision),
      newRevision: provider.revision,
    });
    return { provider };
  });

  app.get("/v1/enterprise/identity-providers/:id/group-mappings", async (request) => {
    enterpriseIdentityFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    return {
      mappings: await listIdentityGroupMappings(deps.db, auth.tenantId, { providerId: id }).catch(enterpriseError),
    };
  });

  app.post("/v1/enterprise/identity-providers/:id/group-mappings", async (request, reply) => {
    enterpriseIdentityFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const mapping = await createIdentityGroupMapping(deps.db, {
      tenantId: auth.tenantId,
      providerId: id,
      principalId: auth.principalId,
      groupValue: String(body.groupValue ?? ""),
      role: body.role === "admin" ? "admin" : "user",
      grants: Array.isArray(body.grants) ? (body.grants as string[]) : [],
      ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
    }).catch(enterpriseError);
    await audit(deps.db, auth, "identity_group_mapping.create", "identity_group_mapping", mapping.id, {
      providerId: id,
      groupValue: mapping.groupValue,
      role: mapping.role,
      grants: mapping.grants,
    });
    reply.code(201);
    return { mapping };
  });

  app.patch("/v1/enterprise/group-mappings/:id", async (request) => {
    enterpriseIdentityFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const patchSource =
      body.patch && typeof body.patch === "object" && !Array.isArray(body.patch)
        ? (body.patch as Record<string, unknown>)
        : Object.fromEntries(
            Object.entries(body).filter(([key]) => !["expectedRevision", "expectedUpdatedAt"].includes(key)),
          );
    const allowedPatchKeys = ["groupValue", "role", "grants", "enabled"];
    const patch = Object.fromEntries(
      Object.entries(patchSource).filter(([key, value]) => allowedPatchKeys.includes(key) && value !== undefined),
    );
    const mapping = await updateIdentityGroupMapping(deps.db, {
      tenantId: auth.tenantId,
      id,
      principalId: auth.principalId,
      ...(body.expectedRevision !== undefined ? { expectedRevision: Number(body.expectedRevision) } : {}),
      ...(typeof body.expectedUpdatedAt === "string" ? { expectedUpdatedAt: body.expectedUpdatedAt } : {}),
      patch,
    }).catch(enterpriseError);
    await audit(deps.db, auth, "identity_group_mapping.update", "identity_group_mapping", mapping.id, {
      providerId: mapping.providerId,
      role: mapping.role,
      grants: mapping.grants,
      enabled: mapping.enabled,
    });
    return { mapping };
  });

  app.delete("/v1/enterprise/group-mappings/:id", async (request) => {
    enterpriseIdentityFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const result = await deleteIdentityGroupMapping(deps.db, {
      tenantId: auth.tenantId,
      id,
      principalId: auth.principalId,
    }).catch(enterpriseError);
    await audit(deps.db, auth, "identity_group_mapping.delete", "identity_group_mapping", id, {
      providerId: result.providerId,
    });
    return result;
  });

  app.post("/v1/enterprise/identity-providers/:id/exchange", async (request) => {
    enterpriseIdentityFeature();
    if (outboundEffectsDisabled(deps.config)) {
      throw new ApiHttpError(503, "OUTBOUND_EFFECTS_DISABLED", "outbound effects are disabled for restore validation", {
        retryable: false,
      });
    }
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const providerRow = await deps.db.one<{ tenant_id: string }>(
      `select tenant_id from identity_providers where id = $1`,
      [id],
    );
    if (!providerRow) {
      throw new ApiHttpError(404, "IDENTITY_PROVIDER_NOT_FOUND", "identity provider not found", { retryable: false });
    }
    const result = await exchangeFederatedLogin(deps.db, {
      tenantId: providerRow.tenant_id,
      providerId: id,
      code: String(body.code ?? ""),
      ...(typeof body.redirectUri === "string" ? { redirectUri: body.redirectUri } : {}),
      ...(deps.config.secretsKey ? { secretsKey: deps.config.secretsKey } : {}),
    }).catch(enterpriseError);
    await audit(
      deps.db,
      { tenantId: providerRow.tenant_id, principalId: result.principal.id },
      "identity_provider.exchange",
      "identity_provider",
      id,
      { role: result.role, grants: result.grants, subject: result.subject },
    );
    return result;
  });

  app.post("/v1/enterprise/identity-providers/:id/reconcile", async (request) => {
    enterpriseIdentityFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const result = await reconcileFederatedPrincipal(deps.db, {
      tenantId: auth.tenantId,
      providerId: id,
      subject: String(body.subject ?? ""),
      groups: Array.isArray(body.groups) ? (body.groups as string[]) : [],
    }).catch(enterpriseError);
    await audit(deps.db, auth, "identity_provider.reconcile_principal", "identity_provider", id, {
      subject: result.subject,
      mapped: result.mapped,
      role: result.role,
      grants: result.grants,
    });
    return result;
  });

  app.get("/v1/secret-resolvers", async (request) => {
    enterpriseSecretFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const query = (request.query ?? {}) as Record<string, unknown>;
    const projectId =
      typeof query.projectId === "string" && query.projectId.trim() ? query.projectId.trim() : undefined;
    const environmentId =
      typeof query.environmentId === "string" && query.environmentId.trim()
        ? query.environmentId.trim()
        : undefined;
    if (projectId || environmentId) {
      const scope = await resolveScope(deps.db, auth, "tools:write", requestedScope(request));
      if (
        (projectId && projectId !== scope.projectId) ||
        (environmentId && environmentId !== scope.environmentId)
      ) {
        throw new ApiHttpError(400, "INVALID_SECRET_RESOLVER_SCOPE", "resolver query scope must match the requested scope", {
          retryable: false,
        });
      }
    }
    const resolvers = await listSecretResolvers(deps.db, auth.tenantId, {
      ...(projectId !== undefined ? { projectId } : {}),
      ...(environmentId !== undefined ? { environmentId } : {}),
      ...(typeof query.status === "string" ? { status: query.status } : {}),
    }).catch(enterpriseError);
    return { resolvers };
  });

  app.post("/v1/secret-resolvers", async (request, reply) => {
    enterpriseSecretFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const projectId = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : null;
    const environmentId =
      typeof body.environmentId === "string" && body.environmentId.trim() ? body.environmentId.trim() : null;
    if (projectId || environmentId) {
      const scope = await resolveScope(deps.db, auth, "tools:write", requestedScope(request));
      if (
        (projectId && projectId !== scope.projectId) ||
        (environmentId && environmentId !== scope.environmentId)
      ) {
        throw new ApiHttpError(400, "INVALID_SECRET_RESOLVER_SCOPE", "resolver scope must match the requested scope", {
          retryable: false,
        });
      }
    }
    const resolver = await createSecretResolver(deps.db, {
      tenantId: auth.tenantId,
      principalId: auth.principalId,
      name: String(body.name ?? ""),
      provider: body.provider === "vault" ? "vault" : "http",
      baseUrl: String(body.baseUrl ?? ""),
      ...(body.config !== undefined ? { config: body.config as Record<string, unknown> | null } : {}),
      ...(body.authSecretRefId !== undefined ? { authSecretRefId: body.authSecretRefId as string | null } : {}),
      projectId,
      environmentId,
    }).catch(enterpriseError);
    await audit(deps.db, auth, "secret_resolver.create", "secret_resolver", resolver.id, {
      name: resolver.name,
      provider: resolver.provider,
      revision: resolver.revision,
    });
    reply.code(201);
    return { resolver };
  });

  app.get("/v1/secret-resolvers/:id", async (request) => {
    enterpriseSecretFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const resolver = await getSecretResolver(deps.db, auth.tenantId, id).catch(enterpriseError);
    if (!resolver) throw new ApiHttpError(404, "SECRET_RESOLVER_NOT_FOUND", "secret resolver not found", { retryable: false });
    return { resolver };
  });

  app.patch("/v1/secret-resolvers/:id", async (request) => {
    enterpriseSecretFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const patchSource =
      body.patch && typeof body.patch === "object" && !Array.isArray(body.patch)
        ? (body.patch as Record<string, unknown>)
        : Object.fromEntries(Object.entries(body).filter(([key]) => key !== "expectedRevision"));
    const allowedPatchKeys = ["name", "provider", "baseUrl", "config", "authSecretRefId"];
    const patch = Object.fromEntries(
      Object.entries(patchSource).filter(([key, value]) => allowedPatchKeys.includes(key) && value !== undefined),
    );
    const resolver = await updateSecretResolver(deps.db, {
      tenantId: auth.tenantId,
      id,
      expectedRevision: Number(body.expectedRevision),
      principalId: auth.principalId,
      patch,
    }).catch(enterpriseError);
    await audit(deps.db, auth, "secret_resolver.update", "secret_resolver", resolver.id, {
      revision: resolver.revision,
      provider: resolver.provider,
    });
    return { resolver };
  });

  app.post("/v1/secret-resolvers/:id/rotate", async (request) => {
    enterpriseSecretFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const patchSource =
      body.patch && typeof body.patch === "object" && !Array.isArray(body.patch)
        ? (body.patch as Record<string, unknown>)
        : Object.fromEntries(Object.entries(body).filter(([key]) => key !== "expectedRevision"));
    const allowedPatchKeys = ["name", "provider", "baseUrl", "config", "authSecretRefId"];
    const patch = Object.fromEntries(
      Object.entries(patchSource).filter(([key, value]) => allowedPatchKeys.includes(key) && value !== undefined),
    );
    const resolver = await rotateSecretResolver(deps.db, {
      tenantId: auth.tenantId,
      id,
      expectedRevision: Number(body.expectedRevision),
      principalId: auth.principalId,
      patch,
    }).catch(enterpriseError);
    await audit(deps.db, auth, "secret_resolver.rotate", "secret_resolver", resolver.id, {
      revision: resolver.revision,
      provider: resolver.provider,
    });
    return { resolver };
  });

  app.post("/v1/secret-resolvers/:id/test", async (request) => {
    enterpriseSecretFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const result = await testSecretResolver(deps.db, {
      tenantId: auth.tenantId,
      id,
      principalId: auth.principalId,
      ...(typeof body.reference === "string" ? { reference: body.reference } : {}),
    }).catch(enterpriseError);
    await audit(deps.db, auth, "secret_resolver.test", "secret_resolver", id, {
      ok: result.ok,
      status: result.status,
      latencyMs: result.latencyMs,
    });
    return result;
  });

  app.post("/v1/secret-resolvers/:id/status", async (request) => {
    enterpriseSecretFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const resolver = await setSecretResolverStatus(deps.db, {
      tenantId: auth.tenantId,
      id,
      status: body.status === "disabled" ? "disabled" : body.status === "revoked" ? "revoked" : "active",
      principalId: auth.principalId,
    }).catch(enterpriseError);
    await audit(deps.db, auth, "secret_resolver.status", "secret_resolver", resolver.id, {
      status: resolver.status,
    });
    return { resolver };
  });

  app.get("/v1/secret-resolvers/:id/revisions", async (request) => {
    enterpriseSecretFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    return {
      revisions: await listSecretResolverRevisions(deps.db, auth.tenantId, id).catch(enterpriseError),
    };
  });

  app.post("/v1/secret-resolvers/:id/rollback", async (request) => {
    enterpriseSecretFeature();
    const auth = request.auth!;
    requireAdmin(auth);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const resolver = await rollbackSecretResolver(deps.db, {
      tenantId: auth.tenantId,
      resolverId: id,
      revision: Number(body.revision),
      principalId: auth.principalId,
      ...(body.expectedRevision !== undefined ? { expectedRevision: Number(body.expectedRevision) } : {}),
    }).catch(enterpriseError);
    await audit(deps.db, auth, "secret_resolver.rollback", "secret_resolver", resolver.id, {
      revision: Number(body.revision),
      newRevision: resolver.revision,
    });
    return { resolver };
  });


  // ---------------------------------------------------------------------------
  // Plan 7 (AGT-50): scoped operations health, incidents and Prometheus metrics
  // ---------------------------------------------------------------------------

  app.get("/v1/operations/health", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "projects:read", requestedScope(request));
    const query = (request.query ?? {}) as Record<string, unknown>;
    const windowSeconds =
      typeof query.windowSeconds === "string" && Number.isFinite(Number(query.windowSeconds))
        ? Number(query.windowSeconds)
        : undefined;
    return {
      health: await getOperationsHealth(deps.db, operationsScopeOf(scope), {
        ...(windowSeconds !== undefined ? { windowSeconds } : {}),
        config: deps.config,
      }),
    };
  });

  app.get("/v1/operations/metrics", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "projects:read", requestedScope(request));
    const query = (request.query ?? {}) as Record<string, unknown>;
    const windowSeconds =
      typeof query.windowSeconds === "string" && Number.isFinite(Number(query.windowSeconds))
        ? Number(query.windowSeconds)
        : undefined;
    const metricsSnapshot = await getOperationsHealth(deps.db, operationsScopeOf(scope), {
      ...(windowSeconds !== undefined ? { windowSeconds } : {}),
      config: deps.config,
    });
    return { metrics: metricsSnapshot };
  });

  app.get("/v1/operations/incidents", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "projects:read", requestedScope(request));
    const query = (request.query ?? {}) as Record<string, unknown>;
    const operation = typeof query.operation === "string" && query.operation.trim() ? query.operation.trim() : undefined;
    const incidentType =
      typeof query.incidentType === "string" && query.incidentType.trim()
        ? query.incidentType.trim()
        : typeof query.type === "string" && query.type.trim()
          ? query.type.trim()
          : undefined;
    const minAgeSeconds =
      typeof query.minAgeSeconds === "string" && Number.isFinite(Number(query.minAgeSeconds))
        ? Number(query.minAgeSeconds)
        : undefined;
    const limit =
      typeof query.limit === "string" && Number.isFinite(Number(query.limit))
        ? Number(query.limit)
        : undefined;
    return {
      incidents: await listOperationalIncidents(
        deps.db,
        operationsScopeOf(scope),
        {
          ...(operation ? { operation } : {}),
          ...(incidentType ? { incidentType } : {}),
          ...(minAgeSeconds !== undefined ? { minAgeSeconds } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        { config: deps.config },
      ),
    };
  });

  app.get("/v1/operations/incidents/lookup", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "projects:read", requestedScope(request));
    const query = (request.query ?? {}) as Record<string, unknown>;
    const term =
      typeof query.q === "string"
        ? query.q
        : typeof query.query === "string"
          ? query.query
          : "";
    return lookupOperationalIncident(deps.db, operationsScopeOf(scope), term);
  });

  app.get("/v1/system", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const [migrations, accounts, provider] = await Promise.all([
      deps.db.one<{ count: string }>(`select count(*)::text as count from schema_migrations`),
      deps.db.one<{ count: string }>(`select count(*)::text as count from user_accounts where tenant_id = $1`, [auth.tenantId]),
      getMaskedProvider(deps.db, auth.tenantId),
    ]);
    return {
      database: "ok",
      migrations: Number(migrations?.count ?? 0),
      accounts: Number(accounts?.count ?? 0),
      provider: provider ? { provider: provider.provider, model: provider.model, hasApiKey: provider.hasApiKey } : null,
      engine: deps.config.engine
        ? { configured: true, tenantId: deps.config.engine.tenantId ?? null }
        : { configured: false },
      executionMode: deps.config.executionMode,
      quarantine: {
        outboundEffectsDisabled: outboundEffectsDisabled(deps.config),
      },
    };
  });

  app.get("/v1/users", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return { users: await listAccounts(deps.db, auth.tenantId) };
  });

  app.get("/v1/users/invitations", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return { invitations: await listPendingInvitations(deps.db, auth.tenantId) };
  });

  app.post("/v1/users/invitations", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = (request.body ?? {}) as { email?: string; role?: string };
    if (!body.email) {
      reply.code(400);
      return { error: { code: "INVALID_INVITATION", message: "email is required" } };
    }
    const role = body.role === "admin" ? "admin" : "user";
    try {
      const invitation = await createInvitation(deps.db, {
        tenantId: auth.tenantId,
        email: body.email,
        role,
        invitedBy: auth.principalId,
      });
      const baseUrl = (deps.config.publicBaseUrl ?? "http://localhost:3100").replace(/\/$/, "");
      const inviteUrl = `${baseUrl}/ui?invite=${encodeURIComponent(invitation.token)}&email=${encodeURIComponent(invitation.email)}`;
      let emailSent = false;
      if (mailer) {
        try {
          const expiresInDays = Math.max(
            1,
            Math.round((invitation.expiresAt.getTime() - Date.now()) / 86_400_000),
          );
          await mailer.send({
            to: invitation.email,
            ...buildInvitationEmail({
              inviteUrl,
              expiresInDays,
              role: invitation.role,
            }),
          });
          emailSent = true;
        } catch (error) {
          request.log.error(
            { error: error instanceof Error ? error.message : String(error) },
            "invitation email failed",
          );
        }
      }
      await audit(deps.db, auth, "user.invite", "user_invitation", invitation.id, {
        email: invitation.email,
        role: invitation.role,
        emailSent,
      });
      return {
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        expiresAt: invitation.expiresAt.toISOString(),
        inviteUrl,
        inviteToken: invitation.token,
        emailSent,
      };
    } catch (error) {
      if (error instanceof AccountError) {
        reply.code(error.code === "ACCOUNT_EXISTS" ? 409 : 400);
        return { error: { code: error.code, message: error.message } };
      }
      throw error;
    }
  });

  app.get("/v1/quotas", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return {
      quota: await deps.db.one(
        `select max_agents, max_conversations, max_runs, max_sessions, max_tool_calls,
           max_knowledge_bases, max_knowledge_documents, max_knowledge_storage_bytes,
           max_knowledge_queries_per_day, max_knowledge_embedding_cost_usd,
           max_spend_usd, spend_window_days, updated_at
         from tenant_quotas where tenant_id = $1`,
        [auth.tenantId],
      ) ?? null,
    };
  });

  app.put("/v1/quotas", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const value = (key: string): number | null => {
      const raw = body[key];
      if (raw === undefined || raw === null) return null;
      const number = Number(raw);
      if (!Number.isInteger(number) || number < 0) throw new Error(`${key} must be a non-negative integer`);
      return number === 0 ? null : number;
    };
    const cost = (key: string): number | null => {
      const raw = body[key];
      if (raw === undefined || raw === null) return null;
      const number = Number(raw);
      if (!Number.isFinite(number) || number < 0) {
        throw new Error(`${key} must be a non-negative number`);
      }
      return number === 0 ? null : number;
    };
    let limits: Record<string, number | null>;
    try {
      limits = {
        max_agents: value("maxAgents"),
        max_conversations: value("maxConversations"),
        max_runs: value("maxRuns"),
        max_sessions: value("maxSessions"),
        max_tool_calls: value("maxToolCalls"),
        max_knowledge_bases: value("maxKnowledgeBases"),
        max_knowledge_documents: value("maxKnowledgeDocuments"),
        max_knowledge_storage_bytes: value("maxKnowledgeStorageBytes"),
        max_knowledge_queries_per_day: value("maxKnowledgeQueriesPerDay"),
        max_knowledge_embedding_cost_usd: cost("maxKnowledgeEmbeddingCostUsd"),
        max_spend_usd: cost("maxSpendUsd"),
        spend_window_days:
          body.spendWindowDays === undefined || body.spendWindowDays === null
            ? 30
            : Number.isInteger(Number(body.spendWindowDays)) &&
                Number(body.spendWindowDays) >= 1 &&
                Number(body.spendWindowDays) <= 365
              ? Number(body.spendWindowDays)
              : (() => {
                  throw new Error("spendWindowDays must be an integer between 1 and 365");
                })(),
      };
    } catch (error) {
      reply.code(400);
      return { error: { code: "INVALID_QUOTA", message: error instanceof Error ? error.message : String(error) } };
    }
    const saved = await deps.db.one(
      `insert into tenant_quotas(
         tenant_id, max_agents, max_conversations, max_runs, max_sessions, max_tool_calls,
         max_knowledge_bases, max_knowledge_documents, max_knowledge_storage_bytes,
         max_knowledge_queries_per_day, max_knowledge_embedding_cost_usd,
         max_spend_usd, spend_window_days
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       on conflict (tenant_id) do update
         set max_agents = excluded.max_agents,
             max_conversations = excluded.max_conversations,
             max_runs = excluded.max_runs,
             max_sessions = excluded.max_sessions,
             max_tool_calls = excluded.max_tool_calls,
             max_knowledge_bases = excluded.max_knowledge_bases,
             max_knowledge_documents = excluded.max_knowledge_documents,
             max_knowledge_storage_bytes = excluded.max_knowledge_storage_bytes,
             max_knowledge_queries_per_day = excluded.max_knowledge_queries_per_day,
             max_knowledge_embedding_cost_usd = excluded.max_knowledge_embedding_cost_usd,
             max_spend_usd = excluded.max_spend_usd,
             spend_window_days = excluded.spend_window_days,
             updated_at = now()
       returning max_agents, max_conversations, max_runs, max_sessions, max_tool_calls,
         max_knowledge_bases, max_knowledge_documents, max_knowledge_storage_bytes,
         max_knowledge_queries_per_day, max_knowledge_embedding_cost_usd,
         max_spend_usd, spend_window_days, updated_at`,
      [
        auth.tenantId,
        limits.max_agents,
        limits.max_conversations,
        limits.max_runs,
        limits.max_sessions,
        limits.max_tool_calls,
        limits.max_knowledge_bases,
        limits.max_knowledge_documents,
        limits.max_knowledge_storage_bytes,
        limits.max_knowledge_queries_per_day,
        limits.max_knowledge_embedding_cost_usd,
        limits.max_spend_usd,
        limits.spend_window_days,
      ],
    );
    await audit(deps.db, auth, "quota.update", "tenant_quota", auth.tenantId, limits);
    return { quota: saved };
  });

  app.get("/v1/outbox", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const query = request.query as { status?: string };
    return {
      jobs: await deps.db.query(
        `select id, run_id, status, attempts, lease_owner, lease_expires_at,
                available_at, created_at, updated_at
         from outbox_jobs
         where tenant_id = $1 and ($2::text is null or status = $2)
         order by id desc limit 200`,
        [auth.tenantId, query.status ?? null],
      ),
    };
  });

  app.post("/v1/outbox/:id/replay", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { id } = request.params as { id: string };
    const replayed = await deps.db.tx(async (client) => {
      const job = await client.query<{ run_id: string }>(
        `update outbox_jobs
         set status = 'pending', attempts = 0, lease_owner = null,
             lease_expires_at = null, last_error = null, available_at = now(), updated_at = now()
         where id = $1 and tenant_id = $2 and status in ('dead', 'failed')
         returning run_id`,
        [id, auth.tenantId],
      );
      if (job.rows.length === 0) return undefined;
      await client.query(
        `update runs
         set status = 'accepted', error = null, updated_at = now()
         where id = $1 and status = 'failed'`,
        [job.rows[0]!.run_id],
      );
      return job.rows[0];
    });
    if (!replayed) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "replayable outbox job not found" } };
    }
    await audit(deps.db, auth, "outbox.replay", "outbox_job", id);
    return { id, runId: replayed.run_id, status: "pending" };
  });

  app.post("/v1/outbox/reclaim", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const jobs = await deps.db.query<{ run_id: string }>(
      `update outbox_jobs
       set status = 'pending', lease_owner = null, lease_expires_at = null,
           last_error = null, available_at = now(), updated_at = now()
       where tenant_id = $1 and status = 'running'
         and lease_expires_at is not null and lease_expires_at < now()
       returning run_id`,
      [auth.tenantId],
    );
    for (const job of jobs) {
      await deps.db.query(
        `update runs set status = 'retrying', updated_at = now()
         where id = $1 and status = 'running'`,
        [job.run_id],
      );
    }
    await audit(deps.db, auth, "outbox.reclaim", "outbox_job", undefined, { count: jobs.length });
    return { reclaimed: jobs.length };
  });

  app.get("/v1/approval-dispatch", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const query = request.query as { status?: string };
    return {
      entries: await deps.db.query(
        `select id, run_id, request_id, status, attempts, available_at, last_error, created_at, updated_at
         from approval_dispatch
         where tenant_id = $1 and ($2::text is null or status = $2)
         order by id desc limit 200`,
        [auth.tenantId, query.status ?? null],
      ),
    };
  });

  app.post("/v1/approval-dispatch/:id/replay", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { id } = request.params as { id: string };
    const replayed = await deps.db.one(
      `update approval_dispatch
       set status = 'pending', attempts = 0, available_at = now(),
           last_error = null, updated_at = now()
       where id = $1 and tenant_id = $2 and status in ('failed', 'pending')
       returning id, run_id, status`,
      [id, auth.tenantId],
    );
    if (!replayed) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "replayable approval outbox entry not found" } };
    }
    await audit(deps.db, auth, "approval.replay", "approval_dispatch", id);
    return replayed;
  });

  app.get("/v1/tenant", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return {
      tenant: await deps.db.one(
        `select id, name, legal_hold, created_at from tenants where id = $1`,
        [auth.tenantId],
      ),
    };
  });

  app.put("/v1/tenant/legal-hold", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = request.body as { enabled?: boolean };
    if (typeof body?.enabled !== "boolean") {
      reply.code(400);
      return { error: { code: "INVALID_LEGAL_HOLD", message: "enabled must be boolean" } };
    }
    const tenant = await deps.db.one(
      `update tenants set legal_hold = $2 where id = $1
       returning id, legal_hold`,
      [auth.tenantId, body.enabled],
    );
    await audit(deps.db, auth, "tenant.legal_hold", "tenant", auth.tenantId, { enabled: body.enabled });
    return { tenant };
  });

  app.get("/v1/tenant/export", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const limit = Math.min(Math.max(Number((request.query as { limit?: string }).limit ?? 1000), 1), 5000);
    const owner = chatOwnerForAuth(auth).ownerPrincipalId;
    const tables: Array<[string, string, boolean?]> = [
      ["agents", `select * from agents where tenant_id = $1 order by created_at limit $2`],
      ["agentVersions", `select av.* from agent_versions av join agents a on a.id = av.agent_id where a.tenant_id = $1 order by av.created_at limit $2`],
      ["deployments", `select * from deployments where tenant_id = $1 order by created_at limit $2`],
      ["tools", `select * from tools where tenant_id = $1 order by created_at limit $2`],
      ["toolVersions", `select tv.* from tool_versions tv join tools t on t.id = tv.tool_id where t.tenant_id = $1 order by tv.created_at limit $2`],
      ["chatRequests", `select * from chat_requests where tenant_id = $1 and owner_principal_id = $3 order by created_at limit $2`, true],
      ["sessionTranscript", `select t.* from session_transcript t join sessions s on s.session_id = t.session_id where s.tenant_id = $1 and s.owner_principal_id = $3 and s.deleted_at is null order by t.session_id, t.sequence limit $2`, true],
      ["runs", `select r.* from runs r join sessions s on s.session_id = r.session_id where r.tenant_id = $1 and s.owner_principal_id = $3 and s.deleted_at is null order by r.created_at limit $2`, true],
      ["runEvents", `select re.* from run_events re join runs r on r.id = re.run_id join sessions s on s.session_id = r.session_id where re.tenant_id = $1 and s.owner_principal_id = $3 and s.deleted_at is null order by re.id limit $2`, true],
      ["approvalRequests", `select ar.* from approval_requests ar join runs r on r.id = ar.run_id join sessions s on s.session_id = r.session_id where ar.tenant_id = $1 and s.owner_principal_id = $3 and s.deleted_at is null order by ar.created_at limit $2`, true],
      ["sessions", `select * from sessions where tenant_id = $1 and owner_principal_id = $3 and deleted_at is null order by updated_at limit $2`, true],
      ["sessionMessages", `select sm.* from session_messages sm join sessions s on s.session_id = sm.session_id where s.tenant_id = $1 and s.owner_principal_id = $3 and s.deleted_at is null order by sm.sequence limit $2`, true],
      ["sessionState", `select ss.* from session_state ss join sessions s on s.session_id = ss.session_id where s.tenant_id = $1 and s.owner_principal_id = $3 and s.deleted_at is null limit $2`, true],
      ["outboxJobs", `select oj.* from outbox_jobs oj join runs r on r.id = oj.run_id join sessions s on s.session_id = r.session_id where oj.tenant_id = $1 and s.owner_principal_id = $3 and s.deleted_at is null order by oj.id limit $2`, true],
      ["approvalDispatch", `select ad.* from approval_dispatch ad join runs r on r.id = ad.run_id join sessions s on s.session_id = r.session_id where ad.tenant_id = $1 and s.owner_principal_id = $3 and s.deleted_at is null order by ad.id limit $2`, true],
      ["toolEffects", `select * from tool_effects where tenant_id = $1 order by updated_at limit $2`],
      ["runIdempotency", `select * from run_idempotency where tenant_id = $1 order by created_at limit $2`],
      ["auditLog", `select * from audit_log where tenant_id = $1 order by id limit $2`],
      ["secretRefs", `select * from secret_refs where tenant_id = $1 order by name limit $2`],
      ["toolSecretRefs", `select tsr.* from tool_secret_refs tsr join tools t on t.id = tsr.tool_id where t.tenant_id = $1 limit $2`],
      ["uiSessions", `select id, tenant_id, principal_id, role, expires_at, created_at, last_used_at from ui_sessions where tenant_id = $1 order by created_at limit $2`],
      ["quotas", `select * from tenant_quotas where tenant_id = $1 limit $2`],
      ["knowledgeBases", `select * from knowledge_bases where tenant_id = $1 order by created_at limit $2`],
      ["knowledgeDocuments", `select * from knowledge_documents where tenant_id = $1 order by created_at limit $2`],
      ["knowledgeDocumentVersions", `select * from knowledge_document_versions where tenant_id = $1 order by created_at limit $2`],
      ["knowledgeChunks", `select id, tenant_id, kb_id, document_id, document_version_id, parent_chunk_id, ordinal, content, token_count, metadata, index_version, content_hash, source_span, section_path, language from knowledge_chunks where tenant_id = $1 order by document_id, ordinal limit $2`],
      ["knowledgeJobs", `select * from knowledge_jobs where tenant_id = $1 order by created_at limit $2`],
      ["agentKnowledgeBases", `select akb.* from agent_knowledge_bases akb join agent_versions av on av.id = akb.agent_version_id join agents a on a.id = av.agent_id where a.tenant_id = $1 limit $2`],
      ["knowledgeRetrievalLogs", `select * from knowledge_retrieval_logs where tenant_id = $1 order by id limit $2`],
      ["knowledgeFeedback", `select * from knowledge_feedback where tenant_id = $1 order by id limit $2`],
      ["knowledgeEvaluations", `select * from knowledge_evaluations where tenant_id = $1 order by created_at limit $2`],
      ["knowledgeEvents", `select * from knowledge_events where tenant_id = $1 order by id limit $2`],
      ["activityEvents", `select ae.* from activity_events ae where ae.tenant_id = $1 and (ae.session_id is null or ae.session_id in (select s.session_id from sessions s where s.tenant_id = $1 and s.owner_principal_id = $3 and s.deleted_at is null union select c.session_id from sessions c join sessions r on r.session_id = coalesce(c.root_session_id, c.parent_session_id) and r.tenant_id = c.tenant_id where c.tenant_id = $1 and r.owner_principal_id = $3 and c.deleted_at is null and r.deleted_at is null)) order by ae.id limit $2`, true],
    ];
    const data: Record<string, unknown[]> = {};
    for (const [name, sql, ownerScoped] of tables) {
      try {
        data[name] = await deps.db.query(sql, ownerScoped ? [auth.tenantId, limit, owner] : [auth.tenantId, limit]);
      } catch (error) {
        reply.code(500);
        return {
          error: {
            code: "EXPORT_FAILED",
            table: name,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }
    await audit(deps.db, auth, "tenant.export", "tenant", auth.tenantId);
    return { tenantId: auth.tenantId, exportedAt: new Date().toISOString(), limit, data };
  });

  app.delete("/v1/tenant", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const tenant = await deps.db.one<{ legal_hold: boolean }>(
      `select legal_hold from tenants where id = $1`,
      [auth.tenantId],
    );
    if (!tenant) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "tenant not found" } };
    }
    if (tenant.legal_hold) {
      reply.code(409);
      return { error: { code: "LEGAL_HOLD", message: "tenant is under legal hold" } };
    }
    const active = await deps.db.one<{ count: string }>(
      `select count(*)::text as count from runs
       where tenant_id = $1 and status in ('accepted', 'queued', 'running', 'waiting', 'retrying', 'paused')`,
      [auth.tenantId],
    );
    if (Number(active?.count ?? 0) > 0) {
      reply.code(409);
      return { error: { code: "ACTIVE_RUNS", message: "tenant has active runs" } };
    }
    for (const knowledgeBase of await knowledge.listKnowledgeBases(auth.tenantId)) {
      await knowledge.deleteKnowledgeBase(auth.tenantId, knowledgeBase.id).catch(() => undefined);
    }
    await deps.db.query(`delete from tenants where id = $1`, [auth.tenantId]);
    return { deleted: true, tenantId: auth.tenantId };
  });

  const AUDIT_SENSITIVE_KEY = /secret|token|apikey|api_key|password|authorization|credential/i;
  const redactAuditValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(redactAuditValue);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
          key,
          AUDIT_SENSITIVE_KEY.test(key) ? "[redacted]" : redactAuditValue(entry),
        ]),
      );
    }
    return value;
  };

  app.get("/v1/audit", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const query = request.query as Record<string, unknown>;
    const limit = Math.min(Math.max(Number(query.limit ?? 200), 1), 500);
    const action = typeof query.action === "string" && query.action ? query.action : null;
    const resourceType = typeof query.resourceType === "string" && query.resourceType ? query.resourceType : null;
    const principalId = typeof query.principalId === "string" && query.principalId ? query.principalId : null;
    const beforeId = typeof query.beforeId === "string" && query.beforeId ? Number(query.beforeId) : null;
    const rows = await deps.db.query<Record<string, unknown>>(
      `select id, principal_id, action, resource_type, resource_id, metadata, created_at
       from audit_log
       where tenant_id = $1
         and ($2::text is null or action = $2)
         and ($3::text is null or resource_type = $3)
         and ($4::text is null or principal_id = $4)
         and ($5::bigint is null or id < $5)
       order by id desc limit $6`,
      [auth.tenantId, action, resourceType, principalId, beforeId, limit],
    );
    return {
      entries: rows.map((row) => ({ ...row, metadata: redactAuditValue(row.metadata ?? {}) })),
    };
  });

  app.get("/v1/sessions/:id/tree", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "read", "runs:read", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const sessions = await new PgSessionTranscriptStore(
      deps.db,
      access.scope.tenantId,
    ).getSessionTree(id);
    return { sessions: sessions.map((entry) => entry.descriptor) };
  });

  app.get("/v1/sessions/:id/transcript", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "read", "runs:read", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const query = request.query as { limit?: string; before?: string; after?: string };
    const limit = Math.min(Math.max(Number(query.limit ?? 200) || 200, 1), 500);
    const before = query.before !== undefined && Number.isFinite(Number(query.before)) ? Number(query.before) : null;
    const after = query.after !== undefined && Number.isFinite(Number(query.after)) ? Number(query.after) : null;
    const rows = await deps.db.query<Record<string, any>>(
      `select sequence, message_id, run_id, agent_id, role, payload,
              ui_visible, include_in_context, metadata, created_at
       from session_transcript
       where session_id = $1
         and ($2::bigint is null or sequence < $2)
         and ($3::bigint is null or sequence > $3)
       order by sequence asc limit $4`,
      [id, before, after, limit],
    );
    return {
      sessionId: id,
      messages: rows,
      ...(rows.length > 0 ? { nextCursor: String(rows[rows.length - 1]!.sequence) } : {}),
    };
  });

  app.post("/v1/sessions/:id/fork", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "write", "sessions:write", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const source = access.row;
    if (source.kind !== "root" && source.kind !== "fork") {
      reply.code(400);
      return { error: { code: "INVALID_SESSION", message: "child sessions cannot be forked" } };
    }
    const body = (request.body ?? {}) as { atSequence?: number; title?: string; clientRequestId?: string };
    const boundary = Math.max(
      0,
      Math.min(Number(body.atSequence ?? source.head_sequence), Number(source.head_sequence)),
    );
    const forkId = randomUUID();
    const owner = chatOwnerForAuth(auth);
    const forkTitle = typeof body.title === "string" && body.title.trim() ? body.title.trim() : source.title ?? null;
    await deps.db.tx(async (client) => {
      await client.query(
        `insert into sessions(
           session_id, tenant_id, kind, visibility, parent_session_id, root_session_id,
           fork_session_id, fork_boundary_sequence, deployment_id, active_agent_id,
           parent_agent_id, model, model_connection_id, title, title_manual, head_sequence, descriptor,
           project_id, environment_id, mode, owner_principal_id, owner_kind, origin, revision,
           last_activity_at, draft_id, draft_revision, draft_config_hash, deployment_pinned
         ) values (
           $1, $2, 'fork', 'user', $3, $4, $3, $5, $6, $7, $8, $9, $10, $11, $12, $5, $13::jsonb,
           $14, $15, $16, $17, $18, $19, 1, now(), $20, $21, $22, $23
         )`,
        [
          forkId,
          access.scope.tenantId,
          source.session_id,
          source.root_session_id ?? source.session_id,
          boundary,
          source.deployment_id,
          source.active_agent_id,
          source.parent_agent_id,
          source.model,
          source.model_connection_id ?? null,
          forkTitle,
          body.title !== undefined,
          JSON.stringify({
            sessionId: forkId,
            agentId: source.active_agent_id,
            status: "idle",
            rootSessionId: source.root_session_id ?? source.session_id,
            parentSessionId: source.session_id,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
          }),
          source.project_id ?? null,
          source.environment_id ?? null,
          source.mode ?? "live",
          owner.ownerPrincipalId,
          owner.ownerKind,
          source.origin ?? owner.origin,
          source.draft_id ?? null,
          source.draft_revision ?? null,
          source.draft_config_hash ?? null,
          source.deployment_pinned === true,
        ],
      );
      await client.query(
        `insert into session_transcript(
           session_id, sequence, message_id, run_id, agent_id, role, payload,
           ui_visible, include_in_context, metadata, created_at
         )
         select $1, sequence, message_id, null, agent_id, role, payload,
                ui_visible, include_in_context, metadata, created_at
         from session_transcript
         where session_id = $2 and sequence <= $3
         order by sequence`,
        [forkId, source.session_id, boundary],
      );
      await client.query(
        `insert into ownership_links(
           resource_type, resource_id, owning_tenant_id, project_id, environment_id,
           created_by_tenant_id, created_by_principal_id
         ) values ('session', $1, $2, $3, $4, $5, $6)
         on conflict (resource_type, resource_id) do nothing`,
        [forkId, access.scope.tenantId, source.project_id ?? null, source.environment_id ?? null, auth.tenantId, auth.principalId],
      );
    });
    await auditScoped(deps.db, auth, access.scope, "session.fork", "session", forkId, {
      sourceSessionId: id,
      atSequence: boundary,
    });
    return { sessionId: forkId, id: forkId, sourceSessionId: id, atSequence: boundary, title: forkTitle };
  });

  app.get("/v1/runs/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const ownedRun = await resolveOwnedRun(auth, id, { allowAdminRead: true });
    const run = ownedRun?.run;
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    const events = await deps.db.query(
      `select id, type, data, created_at from run_events
       where run_id = $1 and type <> 'text.delta' order by id asc`,
      [id],
    );
    return { run, events };
  });

  app.post("/v1/runs/:id/cancel", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { reason?: string };
    const run = (await resolveOwnedRun(auth, id))?.run;
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    if (["completed", "failed", "cancelled", "handoff"].includes(run.status)) {
      reply.code(409);
      return { error: { code: "RUN_TERMINAL", message: `run is already ${run.status}`, status: run.status } };
    }
    const reason = body.reason ?? "Cancelled by client";
    const cancelled = await deps.db.tx(async (client) => {
      const updated = await client.query(
        `update runs set status = 'cancelled', pending_approvals = '[]'::jsonb, updated_at = now()
         where id = $1 and status not in ('completed', 'failed', 'cancelled', 'handoff')
         returning id`,
        [id],
      );
      if (updated.rows.length === 0) return false;
      await client.query(
        `update approval_requests set status = 'cancelled', updated_at = now()
         where run_id = $1 and status = 'pending'`,
        [id],
      );
      await client.query(
        `update outbox_jobs
         set status = 'cancelled', lease_owner = null, lease_expires_at = null, updated_at = now()
         where run_id = $1 and status in ('pending', 'running')`,
        [id],
      );
      return true;
    });
    if (!cancelled) {
      reply.code(409);
      return { error: { code: "RUN_TERMINAL", message: "run finished before cancellation", status: run.status } };
    }
    if (deps.config.executionMode === "engine") {
      await createEngineClientForTenant(deps.config, auth.tenantId).cancel(id, reason);
    } else {
      await executor.cancelRun(id, reason);
    }
    await cancelDescendantSessions(deps.db, run, reason);
    await audit(deps.db, auth, "run.cancel", "run", id, { reason });
    return { runId: id, status: "cancelled" };
  });

  app.get("/v1/approvals", async (request) => {
    const auth = request.auth!;
    await expirePendingApprovals(deps.db, auth.tenantId);
    await escalatePendingApprovals(deps.db, auth.tenantId);
    const query = request.query as {
      status?: string;
      runId?: string;
      limit?: string;
      agentId?: string;
      sessionId?: string;
      risk?: string;
      requester?: string;
      source?: string;
      connectionId?: string;
    };
    const limit = Math.min(Math.max(Number(query.limit ?? 100), 1), 500);
    const approvals = await deps.db.query(
      `select ar.*, r.status as run_status, r.principal_id, a.name as agent_name,
              coalesce(s.root_session_id, s.session_id) as session_id,
              d.scope as decision_scope, d.decided_by, d.decided_at,
              d.reason as decision_reason, d.auto_reviewed, d.policy_rule_id,
              d.edited_arguments
       from approval_requests ar
       join runs r on r.id = ar.run_id
       join agents a on a.id = r.agent_id
       join sessions s on s.session_id = r.session_id
       left join lateral (
         select scope, decided_by, decided_at, reason, auto_reviewed,
                policy_rule_id, edited_arguments
         from approval_decisions decision
         where decision.tenant_id = ar.tenant_id
           and decision.request_id = ar.request_id
         order by decision.decided_at desc
         limit 1
       ) d on true
       where ar.tenant_id = $1
         and (
           $2::text is null
           or ($2::text = 'history' and ar.status in ('approved', 'denied', 'expired', 'cancelled'))
           or ar.status = $2
         )
         and ($3::text is null or ar.run_id = $3)
         and ($5::text is null or r.agent_id = $5)
         and (
           $6::text is null
           or s.session_id = $6
           or s.root_session_id = $6
           or s.parent_session_id = $6
         )
         and ($7::text is null or ar.risk = $7)
         and ($8::text is null or r.principal_id = $8)
         and ($9::text is null or ar.source = $9)
         and ($10::text is null or ar.connection_id = $10)
         and (
           $11::text is null
           or exists (
             select 1 from sessions owned
             where owned.session_id = coalesce(s.root_session_id, s.session_id)
               and owned.tenant_id = $1
               and owned.owner_principal_id = $11
               and owned.deleted_at is null
           )
         )
       order by ar.created_at desc
       limit $4`,
      [
        auth.tenantId,
        query.status ?? null,
        query.runId ?? null,
        limit,
        query.agentId ?? null,
        query.sessionId ?? null,
        query.risk ?? null,
        query.requester ?? null,
        query.source ?? null,
        query.connectionId ?? null,
        auth.role === "admin" ? null : chatOwnerForAuth(auth).ownerPrincipalId,
      ],
    );
    return { approvals };
  });

  app.post("/v1/approvals/revoke-all", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const revoked = await deps.db.query<{
      id: string;
      run_id: string;
      request_id: string;
    }>(
      `update approval_requests
       set status = 'cancelled', updated_at = now()
       where tenant_id = $1 and status = 'pending'
       returning id, run_id, request_id`,
      [auth.tenantId],
    );
    for (const row of revoked) {
      await deps.db.query(
        `insert into run_events(tenant_id, run_id, session_id, type, data)
         select tenant_id, id, session_id, 'approval.expired',
                jsonb_build_object('requestId', $2::text, 'revoked', true)
         from runs where id = $1`,
        [row.run_id, row.request_id],
      );
      await deps.db.query(
        `update runs
         set status = 'failed',
             error = jsonb_build_object(
               'code', 'APPROVAL_REVOKED',
               'message', 'Approval was revoked by an administrator',
               'requestId', $2::text
             ),
             pending_approvals = '[]'::jsonb,
             updated_at = now()
         where id = $1 and status = 'waiting'`,
        [row.run_id, row.request_id],
      );
    }
    await deps.db.query(
      `update approval_dispatch
       set status = 'failed', last_error = 'revoked by administrator', updated_at = now()
       where tenant_id = $1 and status in ('pending', 'dispatching')`,
      [auth.tenantId],
    );
    await audit(deps.db, auth, "approval.revoke_all", "approval_request", undefined, {
      count: revoked.length,
    });
    return { revoked: revoked.length };
  });

  app.get("/v1/approvals/audit", async (request, reply) => {
    const auth = request.auth!;
    const query = request.query as { from?: string; to?: string; format?: string };
    if (auth.role !== "admin" && query.format === "csv") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required for export" } };
    }
    const rows = await deps.db.query<{
      id: string;
      run_id: string | null;
      request_id: string;
      scope: string;
      approved: boolean;
      reason: string | null;
      edited_arguments: unknown;
      decided_by: string | null;
      auto_reviewed: boolean;
      policy_rule_id: string | null;
      fingerprint: string | null;
      decided_at: Date;
      tool_name: string | null;
      risk: string | null;
      source: string | null;
      request_status: string | null;
    }>(
      `select d.id, d.run_id, d.request_id, d.scope, d.approved, d.reason,
              d.edited_arguments, d.decided_by, d.auto_reviewed, d.policy_rule_id,
              d.fingerprint, d.decided_at,
              ar.tool_name, ar.risk, ar.source, ar.status as request_status
       from approval_decisions d
       left join approval_requests ar
         on ar.tenant_id = d.tenant_id and ar.request_id = d.request_id
       where d.tenant_id = $1
         and ($2::timestamptz is null or d.decided_at >= $2)
         and ($3::timestamptz is null or d.decided_at <= $3)
       order by d.decided_at desc
       limit 5000`,
      [auth.tenantId, query.from ?? null, query.to ?? null],
    );
    if (query.format !== "csv") {
      return { decisions: rows };
    }
    const escape = (value: unknown): string => {
      const text = value === null || value === undefined ? "" : String(value);
      return `"${text.replaceAll('"', '""')}"`;
    };
    const header = [
      "id",
      "request_id",
      "run_id",
      "tool_name",
      "source",
      "risk",
      "scope",
      "approved",
      "reason",
      "decided_by",
      "auto_reviewed",
      "policy_rule_id",
      "fingerprint",
      "decided_at",
    ];
    const lines = [
      header.join(","),
      ...rows.map((row) =>
        [
          row.id,
          row.request_id,
          row.run_id,
          row.tool_name,
          row.source,
          row.risk,
          row.scope,
          row.approved,
          row.reason,
          row.decided_by,
          row.auto_reviewed,
          row.policy_rule_id,
          row.fingerprint,
          row.decided_at.toISOString(),
        ].map(escape).join(","),
      ),
    ];
    reply.type("text/csv; charset=utf-8");
    reply.header("content-disposition", "attachment; filename=approval-audit.csv");
    return `${lines.join("\n")}\n`;
  });

  app.get("/v1/approvals/:id", async (request, reply) => {
    const auth = request.auth!;
    await expirePendingApprovals(deps.db, auth.tenantId);
    await escalatePendingApprovals(deps.db, auth.tenantId);
    const { id } = request.params as { id: string };
    const approval = await deps.db.one(
      `select ar.*, r.status as run_status, r.principal_id, a.name as agent_name,
              coalesce(s.root_session_id, s.session_id) as session_id,
              d.scope as decision_scope, d.decided_by, d.decided_at,
              d.reason as decision_reason, d.auto_reviewed, d.policy_rule_id,
              d.edited_arguments
       from approval_requests ar
       join runs r on r.id = ar.run_id
       join agents a on a.id = r.agent_id
       join sessions s on s.session_id = r.session_id
       left join lateral (
         select scope, decided_by, decided_at, reason, auto_reviewed,
                policy_rule_id, edited_arguments
         from approval_decisions decision
         where decision.tenant_id = ar.tenant_id
           and decision.request_id = ar.request_id
         order by decision.decided_at desc
         limit 1
       ) d on true
       where ar.tenant_id = $1 and ar.id = $2
         and (
           $3::text is null
           or exists (
             select 1 from sessions owned
             where owned.session_id = coalesce(s.root_session_id, s.session_id)
               and owned.tenant_id = $1
               and owned.owner_principal_id = $3
               and owned.deleted_at is null
           )
         )`,
      [auth.tenantId, id, auth.role === "admin" ? null : chatOwnerForAuth(auth).ownerPrincipalId],
    );
    if (!approval) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "approval request not found" } };
    }
    return { approval };
  });

  app.post("/v1/approvals/preview", async (request, reply) => {
    const auth = request.auth!;
    const body = request.body as {
      agentId?: string;
      sessionId?: string;
      toolName?: string;
      arguments?: JsonObject;
      source?: ToolSource;
      risk?: ToolRisk;
      connectionId?: string;
      target?: string;
      annotations?: ToolAnnotations;
      policy?: unknown;
    };
    if (!body?.toolName) {
      reply.code(400);
      return { error: { code: "INVALID_REQUEST", message: "toolName is required" } };
    }
    const row = await deps.db.one<{
      name: string;
      kind: string;
      schema: { type?: string };
      config: {
        description?: string;
        risk?: ToolRisk;
        source?: ToolSource;
        connectionId?: string;
        target?: string;
        displayName?: string;
        annotations?: ToolAnnotations;
      } | null;
    }>(
      `select name, kind, schema, config from tools
       where tenant_id = $1 and name = $2`,
      [auth.tenantId, body.toolName],
    );
    let inlinePolicy: ApprovalPolicy | undefined;
    if (body.policy !== undefined) {
      try {
        inlinePolicy = validateApprovalPolicy(body.policy);
      } catch (error) {
        if (error instanceof ApprovalPolicyValidationError) {
          reply.code(400);
          return { error: { code: error.code, message: error.message } };
        }
        throw error;
      }
    }
    let resolvedPolicy = await resolveApprovalPolicy(deps.db, auth.tenantId, {
      ...(body.agentId ? { agentId: body.agentId } : {}),
      ...(body.sessionId ? { sessionId: body.sessionId } : {}),
    });
    if (!resolvedPolicy && body.agentId) {
      const version = await deps.db.one<{ config: AgentVersionConfig }>(
        `select av.config from agent_versions av
         join agents a on a.id = av.agent_id
         where a.tenant_id = $1 and av.agent_id = $2 and av.published = true
         order by av.version desc limit 1`,
        [auth.tenantId, body.agentId],
      );
      resolvedPolicy = version?.config.approvalPolicy as ApprovalPolicy | undefined;
    }
    const tool = {
      name: row?.name ?? body.toolName,
      description: row?.config?.description ?? row?.name ?? body.toolName,
      inputSchema: (row?.schema ?? { type: "object", properties: {} }) as {
        type?: string;
        properties?: Record<string, unknown>;
      },
      source:
        body.source ??
        row?.config?.source ??
        (row?.kind === "mcp" ? "mcp" : row?.kind === "http" ? "http" : "custom"),
      ...(body.risk ?? row?.config?.risk
        ? { risk: body.risk ?? row?.config?.risk }
        : {}),
      ...(body.connectionId ?? row?.config?.connectionId
        ? { connectionId: body.connectionId ?? row?.config?.connectionId }
        : {}),
      ...(body.target ?? row?.config?.target
        ? { target: body.target ?? row?.config?.target }
        : {}),
      ...(row?.config?.displayName !== undefined
        ? { displayName: row.config.displayName }
        : {}),
      ...(body.annotations ?? row?.config?.annotations
        ? { annotations: body.annotations ?? row?.config?.annotations }
        : {}),
    } as never;
    const effective = inlinePolicy ?? resolvedPolicy;
    const evaluation = evaluateApproval({
      tool,
      args: body.arguments ?? {},
      identity: {
        tenantId: auth.tenantId,
        principalId: auth.principalId,
        grants: auth.grants ?? [],
      },
      ...(effective ? { policy: effective } : {}),
    });
    return {
      evaluation,
      policyMode: effective?.mode ?? null,
      scopes: approvalScopesFor(tool),
      source: inlinePolicy ? "inline" : resolvedPolicy ? "database" : "none",
    };
  });

  type ApprovalDecisionInput = {
    requestId?: string;
    approved?: boolean;
    scope?: ApprovalScope;
    reason?: string;
    editedArguments?: JsonObject;
  };

  const approvalDecisionsForRun = async (
    tenantId: string,
    runId: string,
  ): Promise<ApprovalDecision[]> => {
    const rows = await deps.db.query<{
      request_id: string;
      scope: string;
      approved: boolean;
      reason: string | null;
      edited_arguments: JsonObject | null;
      decided_by: string | null;
      auto_reviewed: boolean;
      policy_rule_id: string | null;
      decided_at: Date;
    }>(
      `select distinct on (d.request_id)
         d.request_id, d.scope, d.approved, d.reason, d.edited_arguments,
         d.decided_by, d.auto_reviewed, d.policy_rule_id, d.decided_at
       from approval_decisions d
       join approval_requests ar
         on ar.tenant_id = d.tenant_id and ar.request_id = d.request_id
       where ar.tenant_id = $1 and ar.run_id = $2
       order by d.request_id, d.decided_at desc`,
      [tenantId, runId],
    );
    return rows.map((row) => ({
      approved: row.approved,
      requestId: row.request_id,
      scope: row.scope as ApprovalScope,
      decidedAtMs: row.decided_at.getTime(),
      ...(row.reason ? { reason: row.reason } : {}),
      ...(row.edited_arguments ? { editedArguments: row.edited_arguments } : {}),
      ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
      ...(row.auto_reviewed ? { autoReviewed: true } : {}),
      ...(row.policy_rule_id ? { matchedRuleId: row.policy_rule_id } : {}),
    }));
  };

  const resumeRunIfReady = async (
    tenantId: string,
    runId: string,
  ): Promise<{ resumed: boolean; pending: number }> => {
    const pendingRow = await deps.db.one<{ count: string }>(
      `select count(*)::text as count from approval_requests
       where tenant_id = $1 and run_id = $2 and status = 'pending'`,
      [tenantId, runId],
    );
    const pending = Number(pendingRow?.count ?? 0);
    if (pending > 0) return { resumed: false, pending };
    const decisions = await approvalDecisionsForRun(tenantId, runId);
    if (decisions.length === 0) return { resumed: false, pending: 0 };
    await executor.resumeRun(runId, decisions);
    return { resumed: true, pending: 0 };
  };

  const decideApproval = async (
    auth: { tenantId: string; principalId: string; role: string; grants?: readonly string[] },
    item: ApprovalDecisionInput,
  ): Promise<
    | { ok: true; result: { requestId: string; runId: string; status: string } }
    | { ok: false; status: number; error: { code: string; message: string } }
  > => {
    if (!item.requestId || typeof item.approved !== "boolean") {
      return {
        ok: false,
        status: 400,
        error: { code: "INVALID_DECISION", message: "requestId and approved are required" },
      };
    }
    // Reconcile server-owned deadlines before accepting any decision so an
    // expired request can never be approved through a stale card.
    await expirePendingApprovals(deps.db, auth.tenantId);
    await escalatePendingApprovals(deps.db, auth.tenantId);
    const decisionLimit = await approvalDecisionLimiter.check(
      `approval:${auth.tenantId}:${auth.principalId}`,
      deps.config.approvalDecisionsPerMinute ?? 120,
    );
    if (!decisionLimit.allowed) {
      return {
        ok: false,
        status: 429,
        error: {
          code: "RATE_LIMITED",
          message: `Too many approval decisions; retry in ${decisionLimit.retryAfterSeconds}s.`,
        },
      };
    }
    const row = await deps.db.one<{
      id: string;
      run_id: string;
      request_id: string;
      tool_name: string;
      source: string;
      matched_rule_id: string | null;
      fingerprint: string;
      scopes: string[];
      status: string;
      principal_id: string;
      pending_approvals: PendingApproval[];
      approvals_required: number;
      approvals_count: number;
      escalated: boolean;
      escalation_role: string | null;
    }>(
      `select ar.id, ar.run_id, ar.request_id, ar.tool_name, ar.source, ar.matched_rule_id,
              ar.fingerprint, ar.scopes, ar.status, ar.approvals_required,
              ar.approvals_count, ar.escalated, ar.escalation_role,
              r.principal_id, r.pending_approvals
       from approval_requests ar join runs r on r.id = ar.run_id
       where ar.tenant_id = $1 and ar.request_id = $2 and ar.status = 'pending'`,
      [auth.tenantId, item.requestId],
    );
    if (!row) {
      return {
        ok: true,
        result: { requestId: item.requestId, runId: "", status: "not_pending" },
      };
    }
    if (auth.role !== "admin" && row.principal_id !== auth.principalId) {
      return {
        ok: false,
        status: 403,
        error: { code: "FORBIDDEN", message: "not allowed to approve this run" },
      };
    }
    if (row.escalated && row.escalation_role) {
      const grants = auth.grants ?? [];
      const allowed =
        auth.role === "admin" ||
        grants.includes(row.escalation_role) ||
        grants.includes("approvals:decide");
      if (!allowed) {
        return {
          ok: false,
          status: 403,
          error: {
            code: "ESCALATION_ROLE_REQUIRED",
            message: `Approval is escalated to role "${row.escalation_role}".`,
          },
        };
      }
    }
    const requestedScope = (item.scope ?? "once") as string;
    // The runtime renamed the conversation scope to session. Accept the old
    // name from existing clients and stored approval requests.
    const scope = (requestedScope === "conversation" ? "session" : requestedScope) as ApprovalScope;
    const availableScopes = row.scopes.map((value) => (value === "conversation" ? "session" : value));
    if (!availableScopes.includes(scope)) {
      return {
        ok: false,
        status: 400,
        error: {
          code: "INVALID_SCOPE",
          message: `scope must be one of ${availableScopes.join(", ")}`,
        },
      };
    }
    const pending =
      row.pending_approvals?.find(
        (candidate) =>
          candidate.requestId === row.request_id || candidate.opId === row.request_id,
      ) ?? ({ requestId: row.request_id } as PendingApproval);
    const scopeKey = approvalScopeKeyForPending(pending, row.run_id, scope);
    const decision = {
      approved: item.approved,
      requestId: row.request_id,
      scope,
      decidedBy: auth.principalId,
      decidedAtMs: Date.now(),
      ...(item.reason ? { reason: item.reason } : {}),
      ...(item.editedArguments ? { editedArguments: item.editedArguments } : {}),
    };
    const claimed = await deps.db.tx(async (client) => {
      if (item.approved && row.approvals_required > 1) {
        const signoff = await client.query(
          `insert into approval_signoffs(id, tenant_id, request_id, principal_id, approved, reason)
           values ($1, $2, $3, $4, true, $5)
           on conflict (tenant_id, request_id, principal_id) do nothing
           returning id`,
          [randomUUID(), auth.tenantId, row.request_id, auth.principalId, item.reason ?? null],
        );
        if ((signoff.rowCount ?? 0) === 0) return { kind: "duplicate" as const };
        const nextCount = row.approvals_count + 1;
        if (nextCount < row.approvals_required) {
          await client.query(
            `update approval_requests set approvals_count = $2, updated_at = now()
             where id = $1 and status = 'pending'`,
            [row.id, nextCount],
          );
          return { kind: "awaiting" as const, count: nextCount };
        }
      }
      const updated = await client.query(
        `update approval_requests set status = $2, updated_at = now()
         where id = $1 and status = 'pending'`,
        [row.id, item.approved ? "approved" : "denied"],
      );
      if ((updated.rowCount ?? 0) === 0) return { kind: "not_pending" as const };
      await client.query(
        `update runs
         set pending_approvals = coalesce(
           (select jsonb_agg(entry)
            from jsonb_array_elements(pending_approvals) entry
            where entry->>'requestId' <> $2 and entry->>'opId' <> $2),
           '[]'::jsonb
         ), updated_at = now()
         where id = $1`,
        [row.run_id, row.request_id],
      );
      {
        await client.query(
          `insert into approval_decisions(
             id, tenant_id, run_id, request_id, scope, scope_key, approved, reason,
             edited_arguments, decided_by, auto_reviewed, policy_rule_id, fingerprint,
             decided_at
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, false, $11, $12, now())
           on conflict (tenant_id, scope_key) do update set
             approved = excluded.approved, reason = excluded.reason,
             edited_arguments = excluded.edited_arguments,
             decided_by = excluded.decided_by, policy_rule_id = excluded.policy_rule_id,
             fingerprint = excluded.fingerprint, decided_at = excluded.decided_at`,
          [
            randomUUID(), auth.tenantId, row.run_id, row.request_id, scope, scopeKey,
            item.approved, item.reason ?? null,
            JSON.stringify(item.editedArguments ?? null), auth.principalId,
            row.matched_rule_id, row.fingerprint,
          ],
        );
      }
      if (deps.config.executionMode === "engine") {
        await client.query(
          `insert into approval_dispatch(tenant_id, run_id, request_id, decision)
           values ($1, $2, $3, $4::jsonb)
           on conflict (run_id, request_id) do update set
             decision = excluded.decision, status = 'pending', attempts = 0,
             available_at = now(), last_error = null, updated_at = now()`,
          [auth.tenantId, row.run_id, row.request_id, JSON.stringify(decision)],
        );
      }
      return { kind: "decided" as const };
    });
    if (claimed.kind === "duplicate") {
      return {
        ok: false,
        status: 409,
        error: {
          code: "ALREADY_SIGNED_OFF",
          message: "This approver already signed off on the request.",
        },
      };
    }
    if (claimed.kind === "awaiting") {
      return {
        ok: true,
        result: {
          requestId: row.request_id,
          runId: row.run_id,
          status: `awaiting_second_approver:${claimed.count}/${row.approvals_required}`,
        },
      };
    }
    if (claimed.kind === "not_pending") {
      return {
        ok: true,
        result: { requestId: item.requestId, runId: row.run_id, status: "not_pending" },
      };
    }
    return {
      ok: true,
      result: {
        requestId: row.request_id,
        runId: row.run_id,
        status: item.approved ? "approved" : "denied",
      },
    };
  };

  app.post("/v1/approvals/:id/decision", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as Omit<ApprovalDecisionInput, "requestId">;
    if (typeof body?.approved !== "boolean") {
      reply.code(400);
      return { error: { code: "INVALID_DECISION", message: "approved must be boolean" } };
    }
    const row = await deps.db.one<{ request_id: string }>(
      `select request_id from approval_requests where tenant_id = $1 and id = $2`,
      [auth.tenantId, id],
    );
    if (!row) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "approval request not found" } };
    }
    const outcome = await decideApproval(auth, { ...body, requestId: row.request_id });
    if (!outcome.ok) {
      reply.code(outcome.status);
      return { error: outcome.error };
    }
    if (outcome.result.status === "not_pending") {
      reply.code(409);
      return { error: { code: "APPROVAL_NOT_PENDING", message: "approval request is no longer pending" } };
    }
    if (deps.config.executionMode !== "engine") {
      await resumeRunIfReady(auth.tenantId, outcome.result.runId);
    }
    await audit(deps.db, auth, "approval.decide", "approval_request", id, {
      requestId: row.request_id,
      approved: body.approved,
      scope: body.scope ?? "once",
    });
    return outcome.result;
  });

  app.post("/v1/approvals/decide", async (request, reply) => {
    const auth = request.auth!;
    await expirePendingApprovals(deps.db, auth.tenantId);
    await escalatePendingApprovals(deps.db, auth.tenantId);
    const body = request.body as { decisions?: ApprovalDecisionInput[] };
    if (!Array.isArray(body?.decisions) || body.decisions.length === 0) {
      reply.code(400);
      return { error: { code: "INVALID_DECISION", message: "decisions must be a non-empty array" } };
    }
    const results: Array<{ requestId: string; runId: string; status: string }> = [];
    for (const item of body.decisions) {
      const outcome = await decideApproval(auth, item);
      if (!outcome.ok) {
        reply.code(outcome.status);
        return { error: outcome.error };
      }
      results.push(outcome.result);
    }
    if (deps.config.executionMode !== "engine") {
      for (const runId of new Set(results.map((result) => result.runId).filter(Boolean))) {
        await resumeRunIfReady(auth.tenantId, runId);
      }
    }
    await audit(deps.db, auth, "approval.decide", "approval_request", undefined, {
      count: results.length,
    });
    return { results };
  });

  app.get("/v1/approval-policies", async (request) => {
    const auth = request.auth!;
    const query = request.query as { scopeType?: string; scopeId?: string };
    return {
      policies: await deps.db.query(
        `select * from approval_policies
         where tenant_id = $1
           and ($2::text is null or scope_type = $2)
           and ($3::text is null or scope_id = $3)
         order by created_at desc`,
        [auth.tenantId, query.scopeType ?? null, query.scopeId ?? null],
      ),
    };
  });

  app.put("/v1/approval-policies", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = request.body as {
      scopeType?: "org" | "agent" | "session";
      scopeId?: string;
      mode?: "ask" | "auto" | "full" | "custom";
      rules?: unknown[];
      autoReview?: Record<string, unknown> | null;
      locked?: boolean;
      escalation?: Record<string, unknown> | null;
    };
    if (!body.scopeType || !body.scopeId || !body.mode) {
      reply.code(400);
      return { error: { code: "INVALID_POLICY", message: "scopeType, scopeId, and mode are required" } };
    }
    if (!["org", "agent", "session"].includes(body.scopeType)) {
      reply.code(400);
      return { error: { code: "INVALID_POLICY", message: "invalid scopeType" } };
    }
    if (!["ask", "auto", "full", "custom"].includes(body.mode)) {
      reply.code(400);
      return { error: { code: "INVALID_POLICY", message: "invalid mode" } };
    }
    if (body.scopeType !== "org") {
      const locked = await deps.db.one<{ id: string }>(
        `select id from approval_policies
         where tenant_id = $1 and scope_type = 'org' and locked = true
         limit 1`,
        [auth.tenantId],
      );
      if (locked) {
        reply.code(403);
        return {
          error: {
            code: "POLICY_LOCKED",
            message: "The organization approval policy is locked; narrower scopes cannot override it.",
          },
        };
      }
    }
    let validated: ApprovalPolicy;
    try {
      validated = validateApprovalPolicy({
        mode: body.mode,
        rules: body.rules ?? [],
        ...(body.autoReview !== undefined ? { autoReview: body.autoReview } : {}),
        ...(body.locked !== undefined ? { locked: body.locked } : {}),
        ...(body.escalation !== undefined && body.escalation !== null
          ? { escalation: body.escalation }
          : {}),
      });
    } catch (error) {
      if (error instanceof ApprovalPolicyValidationError) {
        reply.code(400);
        return { error: { code: error.code, message: error.message } };
      }
      throw error;
    }
    const policy = await deps.db.one(
      `insert into approval_policies(
         id, tenant_id, scope_type, scope_id, mode, rules, auto_review,
         locked, escalation_after_seconds, escalation_role, require_second_approver,
         updated_by
       ) values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12)
       on conflict (tenant_id, scope_type, scope_id) do update set
         mode = excluded.mode, rules = excluded.rules, auto_review = excluded.auto_review,
         locked = excluded.locked,
         escalation_after_seconds = excluded.escalation_after_seconds,
         escalation_role = excluded.escalation_role,
         require_second_approver = excluded.require_second_approver,
         version = approval_policies.version + 1, updated_by = excluded.updated_by,
         updated_at = now()
       returning *`,
      [
        randomUUID(), auth.tenantId, body.scopeType, body.scopeId, validated.mode,
        JSON.stringify(validated.rules),
        JSON.stringify(validated.autoReview ?? null),
        validated.locked ?? false,
        validated.escalation?.afterSeconds ?? null,
        validated.escalation?.role ?? null,
        validated.escalation?.requireSecondApprover ?? false,
        auth.principalId,
      ],
    );
    if (validated.locked) {
      await deps.db.query(
        `update approval_policies set locked = false, updated_at = now()
         where tenant_id = $1 and scope_type = 'org' and scope_id <> $2 and locked = true`,
        [auth.tenantId, body.scopeId],
      );
    }
    await audit(deps.db, auth, "approval.policy.update", "approval_policy", body.scopeId, {
      scopeType: body.scopeType,
      mode: body.mode,
      locked: Boolean(validated.locked),
    });
    return { policy };
  });

  app.post("/v1/runs/:id/approve", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      approved?: boolean;
      requestId?: string;
      reason?: string;
      scope?: ApprovalScope;
      editedArguments?: JsonObject;
    };
    if (typeof body?.approved !== "boolean") {
      reply.code(400);
      return { error: { code: "INVALID_DECISION", message: "approved must be boolean" } };
    }
    const access = await resolveRunActivityAccess(auth, id, request);
    const run = access?.run;
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    if (auth.role !== "admin" && run.principal_id !== auth.principalId) {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "not allowed to approve this run" } };
    }
    if (["completed", "failed", "cancelled", "handoff"].includes(run.status)) {
      reply.code(409);
      return { error: { code: "RUN_TERMINAL", message: `run is already ${run.status}`, status: run.status } };
    }
    const pendingList = Array.isArray(run.pending_approvals)
      ? (run.pending_approvals as unknown as PendingApproval[])
      : [];
    const explicitRequestId =
      typeof body.requestId === "string" && body.requestId.trim() ? body.requestId.trim() : undefined;
    let requestId: string | undefined;
    if (explicitRequestId) {
      const pending = pendingList.find(
        (candidate) =>
          candidate.requestId === explicitRequestId || candidate.opId === explicitRequestId,
      );
      if (!pending) {
        reply.code(409);
        return { error: { code: "NO_PENDING_APPROVAL", message: "run has no pending approval" } };
      }
      requestId = pending.requestId ?? pending.opId ?? explicitRequestId;
    } else if (pendingList.length === 0) {
      reply.code(409);
      return { error: { code: "NO_PENDING_APPROVAL", message: "run has no pending approval" } };
    } else if (pendingList.length > 1) {
      // Never select the first of several pending approvals implicitly.
      reply.code(400);
      return {
        error: {
          code: "REQUEST_ID_REQUIRED",
          message: "requestId is required when a run has multiple pending approvals",
        },
      };
    } else {
      // Compatibility for the existing SDK `approveRun` helper: an omitted
      // requestId is only unambiguous when exactly one request is pending.
      const only = pendingList[0]!;
      requestId = only.requestId ?? only.opId;
    }
    if (!requestId) {
      reply.code(409);
      return { error: { code: "NO_PENDING_APPROVAL", message: "run has no pending approval" } };
    }
    const approvalRequest = await deps.db.one<{ request_id: string; status: string }>(
      `select request_id, status from approval_requests
       where tenant_id = $1 and run_id = $2 and request_id = $3`,
      [auth.tenantId, id, requestId],
    );
    if (!approvalRequest || approvalRequest.status !== "pending") {
      reply.code(409);
      return { error: { code: "APPROVAL_NOT_PENDING", message: "approval request is no longer pending" } };
    }
    const requestedScope = (body.scope ?? "once") as string;
    const scope = (requestedScope === "conversation" ? "session" : requestedScope) as ApprovalScope;
    // One canonical decision path shared with `/v1/approvals/:id/decision`:
    // it re-checks ownership, principal, escalation eligibility, pending state,
    // scope, second-approver sign-off and writes the durable decision/dispatch.
    const outcome = await decideApproval(auth, {
      requestId,
      approved: body.approved,
      scope,
      ...(body.reason ? { reason: body.reason } : {}),
      ...(body.editedArguments ? { editedArguments: body.editedArguments } : {}),
    });
    if (!outcome.ok) {
      reply.code(outcome.status);
      return { error: outcome.error };
    }
    if (outcome.result.status === "not_pending") {
      reply.code(409);
      return { error: { code: "APPROVAL_NOT_PENDING", message: "approval request is no longer pending" } };
    }
    if (outcome.result.status.startsWith("awaiting_second_approver")) {
      await audit(deps.db, auth, "run.approve", "run", id, {
        approved: body.approved,
        requestId,
        scope,
        awaiting: true,
      });
      return { runId: id, requestId, scope, status: outcome.result.status };
    }
    if (deps.config.executionMode === "engine") {
      await audit(deps.db, auth, "run.approve", "run", id, {
        approved: body.approved,
        requestId,
        scope,
        dispatch: "approval_dispatch",
      });
      return { runId: id, requestId, scope, status: "resuming" };
    }
    await resumeRunIfReady(auth.tenantId, id);
    await audit(deps.db, auth, "run.approve", "run", id, {
      approved: body.approved,
      requestId,
      scope,
    });
    const updated = await deps.db.one<RunRow>(`select * from runs where id = $1`, [id]);
    return { runId: id, requestId, scope, status: updated?.status };
  });

  app.get("/v1/runs/:id/trajectory", async (request, reply) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "runs:read", requestedScope(request));
    const { id } = request.params as { id: string };
    const query = request.query as { format?: unknown };
    const format = typeof query.format === "string" && query.format ? query.format : "atif-v2";
    if (format !== "atif-v2" && format !== "atif-v2-events") {
      throw new ApiHttpError(
        400,
        "INVALID_TRAJECTORY_FORMAT",
        'format must be "atif-v2" or "atif-v2-events"',
        { fieldPath: "format", retryable: false },
      );
    }
    const bundle = await loadRunAtifV2(
      deps.db,
      {
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        environmentId: scope.environmentId,
        legacyDefault: legacyDefaultAllowed(scope),
      },
      id,
    );
    if (!bundle) {
      throw new ApiHttpError(404, "NOT_FOUND", "run not found", { retryable: false });
    }
    await audit(deps.db, auth, "run.trajectory.export", "run", id, { format });
    reply
      .header("content-type", "application/x-ndjson; charset=utf-8")
      .header("cache-control", "no-store")
      .header("x-atif-schema-version", "ATIF-v2.0");
    return format === "atif-v2-events" ? bundle.eventsNdjson : bundle.trajectoriesNdjson;
  });

  app.get("/v1/runs/:id/events", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const run = (await resolveOwnedRun(auth, id, { allowAdminRead: true }))?.run;
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    return {
      events: await deps.db.query(
        `select id, type, data, created_at from run_events
         where run_id = $1 and type <> 'text.delta' order by id asc`,
        [id],
      ),
    };
  });

  app.get("/v1/runs/:id/events/stream", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const run = (await resolveOwnedRun(auth, id, { allowAdminRead: true }))?.run;
    if (!run) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    return streamEvents(
      request,
      reply,
      deps.db,
      auth.tenantId,
      "run_id",
      id,
      metrics,
      {
        reauthorize: async () => {
          if (auth.paired && !(await pairedReauthorize(deps.db, auth))) return false;
          return Boolean(await resolveOwnedRun(auth, id, { allowAdminRead: true }));
        },
        validateCursor: true,
      },
      sseCorsHeaders(request),
    );
  });

  app.get("/v1/sessions/:id/events/stream", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const access = await resolveChatAccess(auth, id, "read", "runs:read", requestedScope(request));
    if (!access) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    const kind = access.row.kind;
    return streamEvents(request, reply, deps.db, auth.tenantId, "session_id", id, metrics, {
      snapshotMessages: async () => {
        if (kind === "root" || kind === "fork") {
          const rows = await deps.db.query(
            `select sequence, payload, metadata, created_at
             from session_transcript
             where session_id = $1 and ui_visible = true
             order by sequence asc limit 1000`,
            [id],
          );
          if (rows.length > 0) return rows;
        }
        return deps.db.query(
          `select sequence, payload from session_messages
           where session_id = $1 order by sequence asc limit 1000`,
          [id],
        );
      },
      reauthorize: async () => {
        if (auth.embedded) {
          const row = await deps.db.one<{ ok: boolean }>(
            `select (revoked_at is null and expires_at > now()) as ok from browser_sessions where id = $1`,
            [auth.embedded.sessionId],
          );
          if (!row?.ok) return false;
        }
        if (auth.paired && !(await pairedReauthorize(deps.db, auth))) return false;
        const principal = await deps.db.one<{ id: string }>(
          `select id from principals where id = $1 and tenant_id = $2`,
          [auth.principalId, auth.tenantId],
        );
        if (!principal) return false;
        return Boolean(await resolveOwnedSessionRow(auth, id));
      },
    }, sseCorsHeaders(request));
  });

  // ---------------------------------------------------------------------------
  // Knowledge API
  // ---------------------------------------------------------------------------

  app.post("/v1/knowledge-bases", async (request, reply) => {
    const auth = request.auth!;
    const body = request.body as {
      name?: string;
      description?: string;
      embeddingProvider?: string;
      embeddingModel?: string;
      embeddingDim?: number;
      chunkSize?: number;
      chunkOverlap?: number;
      retrievalDefaults?: JsonObject;
      citationMode?: CitationMode;
      indexBackend?: "pgvector" | "qdrant";
      redactionConfig?: JsonObject;
      isDefault?: boolean;
    };
    if (!body?.name?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_KNOWLEDGE_BASE", message: "name is required" } };
    }
    try {
      const knowledgeBase = await knowledge.createKnowledgeBase(auth.tenantId, {
        name: body.name,
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.embeddingProvider ? { embeddingProvider: body.embeddingProvider } : {}),
        ...(body.embeddingModel ? { embeddingModel: body.embeddingModel } : {}),
        ...(body.embeddingDim ? { embeddingDim: body.embeddingDim } : {}),
        ...(body.chunkSize ? { chunkSize: body.chunkSize } : {}),
        ...(body.chunkOverlap !== undefined ? { chunkOverlap: body.chunkOverlap } : {}),
        ...(body.retrievalDefaults ? { retrievalDefaults: body.retrievalDefaults } : {}),
        ...(body.citationMode ? { citationMode: body.citationMode } : {}),
        ...(body.indexBackend ? { indexBackend: body.indexBackend } : {}),
        ...(body.redactionConfig ? { redactionConfig: body.redactionConfig } : {}),
        ...(body.isDefault ? { isDefault: true } : {}),
      });
      await audit(deps.db, auth, "knowledge_base.create", "knowledge_base", knowledgeBase.id);
      reply.code(201);
      return { knowledgeBase };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge-bases", async (request) => {
    const auth = request.auth!;
    return { knowledgeBases: await knowledge.listKnowledgeBases(auth.tenantId) };
  });

  app.post("/v1/knowledge-bases/ensure-default", async (request, reply) => {
    const auth = request.auth!;
    try {
      const knowledgeBase = await knowledge.ensureDefaultCollection(auth.tenantId);
      return { knowledgeBase };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge/health", async () => ({ health: await knowledge.health() }));

  app.get("/v1/knowledge/dashboard", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return { dashboard: await knowledge.dashboard(auth.tenantId) };
  });

  app.post("/v1/knowledge/webhooks", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = request.body as {
      url?: string;
      kbId?: string;
      secret?: string;
      events?: string[];
    };
    if (!body?.url) {
      reply.code(400);
      return { error: { code: "INVALID_WEBHOOK", message: "url is required" } };
    }
    try {
      const webhook = await knowledge.createWebhook(auth.tenantId, {
        url: body.url,
        ...(body.kbId ? { kbId: body.kbId } : {}),
        ...(body.secret ? { secret: body.secret } : {}),
        ...(body.events ? { events: body.events } : {}),
      });
      await audit(deps.db, auth, "knowledge.webhook.create", "knowledge_webhook", String(webhook.id));
      reply.code(201);
      return { webhook };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge/webhooks", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    return { webhooks: await knowledge.listWebhooks(auth.tenantId) };
  });

  app.delete("/v1/knowledge/webhooks/:webhookId", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { webhookId } = request.params as { webhookId: string };
    const deleted = await knowledge.deleteWebhook(auth.tenantId, webhookId);
    if (deleted) {
      await audit(deps.db, auth, "knowledge.webhook.delete", "knowledge_webhook", webhookId);
    }
    return { deleted };
  });

  app.get("/v1/knowledge/webhooks/:webhookId/deliveries", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const { webhookId } = request.params as { webhookId: string };
    const query = request.query as { limit?: string };
    return {
      deliveries: await knowledge.listWebhookDeliveries(
        auth.tenantId,
        webhookId,
        query.limit ? Number(query.limit) : 100,
      ),
    };
  });

  app.post("/v1/knowledge/retention", async (request, reply) => {
    const auth = request.auth!;
    if (auth.role !== "admin") {
      reply.code(403);
      return { error: { code: "FORBIDDEN", message: "admin role required" } };
    }
    const body = request.body as { days?: number };
    const result = await knowledge.cleanupRetention(
      body?.days && body.days > 0 ? body.days : undefined,
    );
    await audit(deps.db, auth, "knowledge.retention", "tenant", auth.tenantId, result);
    return { retention: result };
  });

  app.get("/v1/knowledge-bases/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const knowledgeBase = await knowledge.getKnowledgeBase(auth.tenantId, id);
    if (!knowledgeBase) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
    }
    return { knowledgeBase, stats: await knowledge.stats(auth.tenantId, id) };
  });

  app.patch("/v1/knowledge-bases/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      name?: string;
      description?: string;
      retrievalDefaults?: JsonObject;
      citationMode?: CitationMode;
      chunkSize?: number;
      chunkOverlap?: number;
      redactionConfig?: JsonObject;
      status?: string;
      isDefault?: boolean;
    };
    try {
      const knowledgeBase = await knowledge.updateKnowledgeBase(auth.tenantId, id, {
        ...(body?.name !== undefined ? { name: body.name } : {}),
        ...(body?.description !== undefined ? { description: body.description } : {}),
        ...(body?.retrievalDefaults ? { retrievalDefaults: body.retrievalDefaults } : {}),
        ...(body?.citationMode ? { citationMode: body.citationMode } : {}),
        ...(body?.chunkSize ? { chunkSize: body.chunkSize } : {}),
        ...(body?.chunkOverlap !== undefined ? { chunkOverlap: body.chunkOverlap } : {}),
        ...(body?.redactionConfig ? { redactionConfig: body.redactionConfig } : {}),
        ...(body?.status ? { status: body.status } : {}),
        ...(body?.isDefault !== undefined ? { isDefault: body.isDefault } : {}),
      });
      if (!knowledgeBase) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
      }
      await audit(deps.db, auth, "knowledge_base.update", "knowledge_base", id);
      return { knowledgeBase };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.delete("/v1/knowledge-bases/:id", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const knowledgeBase = await knowledge.getKnowledgeBase(auth.tenantId, id);
    if (!knowledgeBase) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "collection not found" } };
    }
    if (knowledgeBase.is_default) {
      reply.code(409);
      return {
        error: {
          code: "DEFAULT_COLLECTION",
          message: "Set another collection as default before deleting this one",
        },
      };
    }
    const deleted = await knowledge.deleteKnowledgeBase(auth.tenantId, id);
    if (deleted) await audit(deps.db, auth, "knowledge_base.delete", "knowledge_base", id);
    return { deleted };
  });

  app.get("/v1/knowledge-bases/:id/health", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const knowledgeBase = await knowledge.getKnowledgeBase(auth.tenantId, id);
    if (!knowledgeBase) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
    }
    return { health: await knowledge.health() };
  });

  app.post("/v1/knowledge-bases/:id/upload-sessions", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      filename?: string;
      mimeType?: string;
      sizeBytes?: number;
      documentId?: string;
      partsTotal?: number;
      checksum?: string;
      metadata?: JsonObject;
    };
    if (!body?.filename || !body.mimeType || !body.sizeBytes) {
      reply.code(400);
      return {
        error: {
          code: "INVALID_UPLOAD",
          message: "filename, mimeType, and sizeBytes are required",
        },
      };
    }
    try {
      const uploadSession = await knowledge.createUploadSession(auth.tenantId, id, {
        filename: body.filename,
        mimeType: body.mimeType,
        sizeBytes: body.sizeBytes,
        ...(body.documentId ? { documentId: body.documentId } : {}),
        ...(body.partsTotal ? { partsTotal: body.partsTotal } : {}),
        ...(body.checksum ? { checksum: body.checksum } : {}),
        ...(body.metadata ? { metadata: body.metadata } : {}),
      });
      await audit(deps.db, auth, "knowledge.upload.start", "knowledge_base", id, {
        sessionId: uploadSession.id,
        filename: body.filename,
      });
      reply.code(201);
      return { uploadSession };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge-bases/:id/upload-sessions/:sessionId", async (request, reply) => {
    const auth = request.auth!;
    const { id, sessionId } = request.params as { id: string; sessionId: string };
    const uploadSession = await knowledge.getUploadSession(auth.tenantId, id, sessionId);
    if (!uploadSession) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "upload session not found" } };
    }
    return { uploadSession };
  });

  app.put(
    "/v1/knowledge-bases/:id/upload-sessions/:sessionId",
    { bodyLimit: deps.config.knowledge?.maxFileBytes ?? 104_857_600 },
    async (request, reply) => {
      const auth = request.auth!;
      const { id, sessionId } = request.params as { id: string; sessionId: string };
      const part = Number((request.query as { part?: string }).part ?? 1);
      const body = request.body;
      const data = Buffer.isBuffer(body)
        ? body
        : body instanceof Uint8Array
          ? Buffer.from(body)
          : Buffer.from(JSON.stringify(body ?? {}));
      try {
        await knowledge.writeUpload(auth.tenantId, id, sessionId, data, part);
        reply.code(204);
        return reply.send();
      } catch (error) {
        return knowledgeError(reply, error);
      }
    },
  );

  app.post("/v1/knowledge-bases/:id/upload-sessions/:sessionId/complete", async (request, reply) => {
    const auth = request.auth!;
    const { id, sessionId } = request.params as { id: string; sessionId: string };
    const body = request.body as { metadata?: JsonObject; checksum?: string };
    try {
      const result = await knowledge.completeUpload(auth.tenantId, id, sessionId, {
        ...(body?.metadata ? { metadata: body.metadata } : {}),
        ...(body?.checksum ? { checksum: body.checksum } : {}),
        ...(idempotencyKey(request) ? { idempotencyKey: idempotencyKey(request) } : {}),
      });
      await audit(deps.db, auth, "knowledge.upload.complete", "knowledge_document", result.document.id, {
        sessionId,
        deduplicated: result.deduplicated,
      });
      reply.code(201);
      return result;
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.post("/v1/knowledge-bases/:id/upload-sessions/:sessionId/cancel", async (request) => {
    const auth = request.auth!;
    const { id, sessionId } = request.params as { id: string; sessionId: string };
    return { cancelled: await knowledge.cancelUpload(auth.tenantId, id, sessionId) };
  });

  app.delete("/v1/knowledge-bases/:id/upload-sessions/:sessionId", async (request) => {
    const auth = request.auth!;
    const { id, sessionId } = request.params as { id: string; sessionId: string };
    return { cancelled: await knowledge.cancelUpload(auth.tenantId, id, sessionId) };
  });


  // AGT-59 document access: current ACL + retention expiry are rechecked on
  // every delivery surface. A presented citation grant must verify for this
  // principal/document and never overrides the live ACL or expiry verdict.
  const enforceDocumentAccess = (
    reply: { code: (status: number) => void },
    document: { id: string; acl: unknown; expires_at: Date | null },
    identity: { principalId: string; grants: readonly string[] },
    grantToken?: string,
  ): { error: { code: string; message: string } } | null => {
    const verdict = evaluateDocumentAccess({
      acl: document.acl as never,
      expiresAt: document.expires_at,
      identity,
    });
    if (!verdict.accessible && verdict.reason === "expired") {
      reply.code(410);
      return { error: { code: "KNOWLEDGE_EXPIRED", message: "document retention has expired" } };
    }
    if (!verdict.accessible) {
      reply.code(403);
      return { error: { code: "KNOWLEDGE_ACCESS_DENIED", message: "document access denied" } };
    }
    if (
      grantToken !== undefined &&
      !verifyCitationGrant(secretsKeyFor(deps.config), grantToken, {
        documentId: document.id,
        principalId: identity.principalId,
      })
    ) {
      reply.code(403);
      return { error: { code: "KNOWLEDGE_ACCESS_DENIED", message: "citation grant is invalid or expired" } };
    }
    return null;
  };

  app.get("/v1/knowledge/citations/access", async (request, reply) => {
    const auth = request.auth!;
    const query = request.query as { documentId?: string };
    const documentId = typeof query.documentId === "string" ? query.documentId : "";
    if (!documentId) {
      reply.code(400);
      return { error: { code: "INVALID_REQUEST", message: "documentId query parameter is required" } };
    }
    const document = await knowledge.getDocumentById(auth.tenantId, documentId);
    if (!document) {
      return { accessible: false, reason: "not_found" as const, documentId };
    }
    const verdict = evaluateDocumentAccess({
      acl: document.acl,
      expiresAt: document.expires_at,
      identity: { principalId: auth.principalId, grants: auth.grants },
    });
    if (!verdict.accessible) {
      return { accessible: false, reason: verdict.reason, documentId };
    }
    const grant = issueCitationGrant(secretsKeyFor(deps.config), {
      documentId,
      principalId: auth.principalId,
    });
    return { accessible: true, documentId, grant };
  });

  app.get("/v1/knowledge-bases/:id/documents", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { limit?: string; cursor?: string; status?: string; q?: string; includeExpired?: string };
    return knowledge.listDocuments(auth.tenantId, id, {
      ...(query.limit ? { limit: Number(query.limit) } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.q ? { q: query.q } : {}),
      identity: { principalId: auth.principalId, grants: auth.grants },
      includeExpired: query.includeExpired === "true",
    });
  });

  app.get("/v1/knowledge-bases/:id/documents/:documentId", async (request, reply) => {
    const auth = request.auth!;
    const { id, documentId } = request.params as { id: string; documentId: string };
    const document = await knowledge.getDocument(auth.tenantId, id, documentId);
    if (!document) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "document not found" } };
    }
    const denied = enforceDocumentAccess(
      reply,
      document,
      { principalId: auth.principalId, grants: auth.grants },
      (request.query as { grant?: string }).grant,
    );
    if (denied) return denied;
    return {
      document,
      versions: await knowledge.listDocumentVersions(auth.tenantId, id, documentId),
    };
  });

  app.get("/v1/knowledge-bases/:id/documents/:documentId/chunks", async (request, reply) => {
    const auth = request.auth!;
    const { id, documentId } = request.params as { id: string; documentId: string };
    const query = request.query as { limit?: string; cursor?: string; includeParents?: string; grant?: string };
    const document = await knowledge.getDocument(auth.tenantId, id, documentId);
    if (!document) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "document not found" } };
    }
    const denied = enforceDocumentAccess(
      reply,
      document,
      { principalId: auth.principalId, grants: auth.grants },
      query.grant,
    );
    if (denied) return denied;
    return knowledge.getDocumentChunks(auth.tenantId, id, documentId, {
      ...(query.limit ? { limit: Number(query.limit) } : {}),
      ...(query.cursor ? { cursor: Number(query.cursor) } : {}),
      ...(query.includeParents ? { includeParents: query.includeParents === "true" } : {}),
    });
  });

  app.get("/v1/knowledge-bases/:id/documents/:documentId/download", async (request, reply) => {
    const auth = request.auth!;
    const { id, documentId } = request.params as { id: string; documentId: string };
    const document = await knowledge.getDocument(auth.tenantId, id, documentId);
    if (!document) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "document not found" } };
    }
    const denied = enforceDocumentAccess(
      reply,
      document,
      { principalId: auth.principalId, grants: auth.grants },
      (request.query as { grant?: string }).grant,
    );
    if (denied) return denied;
    const content = await knowledge.getDocumentContent(auth.tenantId, id, documentId);
    if (!content) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "document not found" } };
    }
    await audit(deps.db, auth, "knowledge.document.download", "knowledge_document", documentId);
    reply
      .header(
        "content-disposition",
        `attachment; filename="${encodeURIComponent(content.filename)}"`,
      )
      .type(content.mimeType)
      .send(content.data);
    return reply;
  });

  app.patch(
    "/v1/knowledge-bases/:id/documents/:documentId/acl",
    async (request, reply) => {
      const auth = request.auth!;
      const { id, documentId } = request.params as { id: string; documentId: string };
      const body = request.body as { acl?: JsonObject };
      if (!body?.acl || typeof body.acl !== "object" || Array.isArray(body.acl)) {
        reply.code(400);
        return { error: { code: "INVALID_ACL", message: "acl must be an object" } };
      }
      const document = await knowledge.updateDocumentAcl(
        auth.tenantId,
        id,
        documentId,
        body.acl,
      );
      if (!document) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "document not found" } };
      }
      await audit(deps.db, auth, "knowledge.document.acl", "knowledge_document", documentId, {
        acl: body.acl,
      });
      return { document };
    },
  );

  app.patch(
    "/v1/knowledge-bases/:id/documents/:documentId/retention",
    async (request, reply) => {
      const auth = request.auth!;
      const { id, documentId } = request.params as { id: string; documentId: string };
      const body = (request.body ?? {}) as { expiresAt?: unknown };
      if (body.expiresAt !== null && typeof body.expiresAt !== "string") {
        reply.code(400);
        return { error: { code: "INVALID_RETENTION", message: "expiresAt must be an ISO timestamp or null" } };
      }
      const expiresAt = body.expiresAt === null ? null : new Date(body.expiresAt);
      if (expiresAt !== null && Number.isNaN(expiresAt.getTime())) {
        reply.code(400);
        return { error: { code: "INVALID_RETENTION", message: "expiresAt must be a valid timestamp" } };
      }
      const document = await knowledge.setDocumentRetention(auth.tenantId, id, documentId, expiresAt);
      if (!document) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "document not found" } };
      }
      await audit(deps.db, auth, "knowledge.document.retention", "knowledge_document", documentId, {
        expiresAt: expiresAt?.toISOString() ?? null,
      });
      return { document };
    },
  );

  app.get("/v1/knowledge-bases/:id/retrieval-logs", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { limit?: string; cursor?: string };
    return knowledge.listRetrievalLogs(auth.tenantId, id, {
      ...(query.limit ? { limit: Number(query.limit) } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
    });
  });

  app.delete("/v1/knowledge-bases/:id/documents/:documentId", async (request) => {
    const auth = request.auth!;
    const { id, documentId } = request.params as { id: string; documentId: string };
    const deleted = await knowledge.deleteDocument(auth.tenantId, id, documentId);
    if (deleted) {
      await audit(deps.db, auth, "knowledge.document.delete", "knowledge_document", documentId);
    }
    return { deleted };
  });

  app.post("/v1/knowledge-bases/:id/documents/:documentId/reindex", async (request, reply) => {
    const auth = request.auth!;
    const { id, documentId } = request.params as { id: string; documentId: string };
    try {
      const job = await knowledge.reindexDocument(auth.tenantId, id, documentId, {
        ...(idempotencyKey(request) ? { idempotencyKey: idempotencyKey(request) } : {}),
      });
      if (!job) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "document not found" } };
      }
      await audit(deps.db, auth, "knowledge.document.reindex", "knowledge_document", documentId);
      reply.code(202);
      return { job };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge-bases/:id/jobs", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { limit?: string; cursor?: string; status?: string; type?: string };
    return knowledge.listJobs(auth.tenantId, id, {
      ...(query.limit ? { limit: Number(query.limit) } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.type ? { type: query.type } : {}),
    });
  });

  app.post("/v1/knowledge-bases/:id/jobs/:jobId/cancel", async (request) => {
    const auth = request.auth!;
    const { id, jobId } = request.params as { id: string; jobId: string };
    return { cancelled: await knowledge.cancelJob(auth.tenantId, id, jobId) };
  });

  app.post("/v1/knowledge-bases/:id/compact", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const knowledgeBase = await knowledge.getKnowledgeBase(auth.tenantId, id);
    if (!knowledgeBase) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
    }
    const result = await knowledge.compactKnowledgeBase(auth.tenantId, id);
    await audit(deps.db, auth, "knowledge.compact", "knowledge_base", id, result);
    return { compacted: result };
  });

  app.post("/v1/knowledge-bases/:id/reembed", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      embeddingModel?: string;
      embeddingProvider?: string;
      dimensions?: number;
    };
    try {
      const job = await knowledge.reembedKnowledgeBase(auth.tenantId, id, {
        ...(body?.embeddingModel ? { embeddingModel: body.embeddingModel } : {}),
        ...(body?.embeddingProvider ? { embeddingProvider: body.embeddingProvider } : {}),
        ...(body?.dimensions ? { dimensions: body.dimensions } : {}),
        ...(idempotencyKey(request) ? { idempotencyKey: idempotencyKey(request) } : {}),
      });
      if (!job) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
      }
      reply.code(202);
      return { job };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.post(
    "/v1/knowledge-bases/:id/index-versions/:version/activate",
    async (request, reply) => {
      const auth = request.auth!;
      const { id, version } = request.params as { id: string; version: string };
      try {
        const knowledgeBase = await knowledge.rollbackIndexVersion(
          auth.tenantId,
          id,
          Number(version),
        );
        if (!knowledgeBase) {
          reply.code(404);
          return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
        }
        await audit(deps.db, auth, "knowledge.index.activate", "knowledge_base", id, {
          indexVersion: Number(version),
        });
        return { knowledgeBase };
      } catch (error) {
        return knowledgeError(reply, error);
      }
    },
  );

  app.post("/v1/knowledge-bases/:id/search", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      query?: string;
      limit?: number;
      filter?: JsonObject;
      citationMode?: CitationMode;
      rerank?: boolean;
      diversity?: number;
      tokenBudget?: number;
      debug?: boolean;
      noEvidenceThreshold?: number;
    };
    if (!body?.query?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_QUERY", message: "query is required" } };
    }
    try {
      await knowledge.assertQueryQuota(auth.tenantId);
      const result = await knowledge.search(auth.tenantId, [id], body.query, {
        ...(body.limit ? { limit: body.limit } : {}),
        ...(body.filter ? { filter: body.filter } : {}),
        ...(body.citationMode ? { citationMode: body.citationMode } : {}),
        ...(body.rerank !== undefined ? { rerank: body.rerank } : {}),
        ...(body.diversity !== undefined ? { diversity: body.diversity } : {}),
        ...(body.tokenBudget ? { tokenBudget: body.tokenBudget } : {}),
        ...(body.noEvidenceThreshold !== undefined
          ? { noEvidenceThreshold: body.noEvidenceThreshold }
          : {}),
        debug: body.debug === true,
        identity: { principalId: auth.principalId, grants: auth.grants },
        emitActivity: body.debug === true,
      });
      await audit(deps.db, auth, "knowledge.search", "knowledge_base", id, {
        queryLength: body.query.length,
        noEvidence: result.noEvidence,
        citations: result.citations.length,
      });
      if (body.debug === true) return result;
      const { provenance: _provenance, diagnostics: _diagnostics, ...publicResult } = result;
      return publicResult;
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.post("/v1/knowledge-bases/:id/retrieve", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      query?: string;
      limit?: number;
      filter?: JsonObject;
      citationMode?: CitationMode;
      rerank?: boolean;
    };
    if (!body?.query?.trim()) {
      reply.code(400);
      return { error: { code: "INVALID_QUERY", message: "query is required" } };
    }
    try {
      await knowledge.assertQueryQuota(auth.tenantId);
      const result = await knowledge.search(auth.tenantId, [id], body.query, {
        ...(body.limit ? { limit: body.limit } : {}),
        ...(body.filter ? { filter: body.filter } : {}),
        ...(body.citationMode ? { citationMode: body.citationMode } : {}),
        ...(body.rerank !== undefined ? { rerank: body.rerank } : {}),
        identity: { principalId: auth.principalId, grants: auth.grants },
      });
      await audit(deps.db, auth, "knowledge.retrieve", "knowledge_base", id, {
        queryLength: body.query.length,
        noEvidence: result.noEvidence,
      });
      return {
        snippets: result.snippets,
        citations: result.citations,
        noEvidence: result.noEvidence,
        latencyMs: result.latencyMs,
      };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge-bases/:id/stats", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    return { stats: await knowledge.stats(auth.tenantId, id) };
  });

  app.get("/v1/knowledge-bases/:id/events", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { after?: string; limit?: string };
    return {
      events: await knowledge.listEvents(auth.tenantId, {
        kbId: id,
        ...(query.after ? { after: query.after } : {}),
        ...(query.limit ? { limit: Number(query.limit) } : {}),
      }),
    };
  });

  app.get("/v1/knowledge-bases/:id/events/stream", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const knowledgeBase = await knowledge.getKnowledgeBase(auth.tenantId, id);
    if (!knowledgeBase) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "knowledge base not found" } };
    }
    return streamKnowledgeEvents(
      request,
      reply,
      deps.db,
      auth.tenantId,
      id,
      metrics,
      sseCorsHeaders(request),
      {
        reauthorize: async () =>
          !auth.paired || pairedReauthorize(deps.db, auth),
      },
    );
  });

  app.post("/v1/knowledge-bases/:id/evaluate", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      name?: string;
      dataset?: unknown[];
      gate?: Record<string, number>;
      topK?: number;
      rerank?: boolean;
      datasetVersion?: string;
    };
    if (!body?.name || !Array.isArray(body.dataset) || body.dataset.length === 0) {
      reply.code(400);
      return {
        error: {
          code: "INVALID_EVALUATION",
          message: "name and a non-empty dataset are required",
        },
      };
    }
    try {
      const evaluation = await knowledge.evaluate(auth.tenantId, id, {
        name: body.name,
        dataset: body.dataset as never,
        ...(body.gate ? { gate: body.gate as never } : {}),
        ...(body.topK ? { topK: body.topK } : {}),
        ...(body.rerank !== undefined ? { rerank: body.rerank } : {}),
        ...(body.datasetVersion ? { datasetVersion: body.datasetVersion } : {}),
        identity: { principalId: auth.principalId, grants: auth.grants },
      });
      await audit(deps.db, auth, "knowledge.evaluate", "knowledge_base", id, {
        evaluationId: evaluation.id,
        passed: evaluation.passed,
      });
      return { evaluation };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.get("/v1/knowledge-bases/:id/evaluations", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { limit?: string };
    return {
      evaluations: await knowledge.listEvaluations(
        auth.tenantId,
        id,
        query.limit ? Number(query.limit) : 50,
      ),
    };
  });

  app.get("/v1/knowledge-bases/:id/evaluations/:evaluationId", async (request, reply) => {
    const auth = request.auth!;
    const { id, evaluationId } = request.params as { id: string; evaluationId: string };
    const evaluation = await knowledge.getEvaluation(auth.tenantId, id, evaluationId);
    if (!evaluation) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "evaluation not found" } };
    }
    return { evaluation };
  });

  app.post("/v1/knowledge-bases/:id/feedback", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      runId?: string;
      rating?: number;
      comment?: string;
      answerId?: string;
      citationIds?: string[];
    };
    return {
      feedback: await knowledge.submitFeedback(auth.tenantId, {
        kbId: id,
        principalId: auth.principalId,
        ...(body?.runId ? { runId: body.runId } : {}),
        ...(body?.rating !== undefined ? { rating: body.rating } : {}),
        ...(body?.comment ? { comment: body.comment } : {}),
        ...(body?.answerId ? { answerId: body.answerId } : {}),
        ...(body?.citationIds ? { citationIds: body.citationIds } : {}),
      }),
    };
  });

  app.patch(
    "/v1/knowledge-bases/:id/feedback/:feedbackId",
    async (request, reply) => {
      const auth = request.auth!;
      if (auth.role !== "admin") {
        reply.code(403);
        return { error: { code: "FORBIDDEN", message: "admin role required" } };
      }
      const { id, feedbackId } = request.params as { id: string; feedbackId: string };
      const body = request.body as { status?: string };
      if (!body?.status) {
        reply.code(400);
        return { error: { code: "INVALID_FEEDBACK", message: "status is required" } };
      }
      const feedback = await knowledge.updateFeedback(
        auth.tenantId,
        id,
        feedbackId,
        body.status,
      );
      if (!feedback) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "feedback not found" } };
      }
      await audit(deps.db, auth, "knowledge.feedback.triage", "knowledge_feedback", feedbackId, {
        status: body.status,
      });
      return { feedback };
    },
  );

  app.get("/v1/knowledge-bases/:id/feedback", async (request) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { limit?: string; cursor?: string };
    return {
      feedback: await knowledge.listFeedback(auth.tenantId, {
        kbId: id,
        ...(query.limit ? { limit: Number(query.limit) } : {}),
        ...(query.cursor ? { cursor: query.cursor } : {}),
      }),
    };
  });

  app.get("/v1/agents/:id/knowledge-bases", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as { versionId?: string };
    const version = await resolveAgentVersion(deps.db, auth.tenantId, id, query.versionId);
    if (!version) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent version not found" } };
    }
    return {
      versionId: version.id,
      knowledgeBases: await knowledge.listAgentKnowledgeBases(auth.tenantId, version.id),
    };
  });

  app.post("/v1/agents/:id/knowledge-bases", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const body = request.body as {
      kbId?: string;
      versionId?: string;
      limit?: number;
      filters?: JsonObject;
      required?: boolean;
      citationMode?: CitationMode;
      retrievalConfig?: JsonObject;
    };
    if (!body?.kbId) {
      reply.code(400);
      return { error: { code: "INVALID_ATTACHMENT", message: "kbId is required" } };
    }
    const version = await resolveAgentVersion(deps.db, auth.tenantId, id, body.versionId);
    if (!version) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent version not found" } };
    }
    try {
      const attachment = await knowledge.attachKnowledgeBase(
        auth.tenantId,
        version.id,
        body.kbId,
        {
          ...(body.limit ? { limit: body.limit } : {}),
          ...(body.filters ? { filters: body.filters } : {}),
          ...(body.required !== undefined ? { required: body.required } : {}),
          ...(body.citationMode ? { citationMode: body.citationMode } : {}),
          ...(body.retrievalConfig ? { retrievalConfig: body.retrievalConfig } : {}),
        },
      );
      await audit(deps.db, auth, "knowledge.attach", "agent_version", version.id, {
        kbId: body.kbId,
      });
      return { versionId: version.id, attachment };
    } catch (error) {
      return knowledgeError(reply, error);
    }
  });

  app.delete("/v1/agents/:id/knowledge-bases/:kbId", async (request, reply) => {
    const auth = request.auth!;
    const { id, kbId } = request.params as { id: string; kbId: string };
    const query = request.query as { versionId?: string };
    const version = await resolveAgentVersion(deps.db, auth.tenantId, id, query.versionId);
    if (!version) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "agent version not found" } };
    }
    const detached = await knowledge.detachKnowledgeBase(auth.tenantId, version.id, kbId);
    if (detached) {
      await audit(deps.db, auth, "knowledge.detach", "agent_version", version.id, { kbId });
    }
    return { detached };
  });

  app.get("/v1/runs/:id/activity", async (request, reply) => {
    const auth = request.auth!;
    const { id } = request.params as { id: string };
    const query = request.query as {
      view?: string;
      after?: string;
      limit?: string;
      includeInternal?: string;
      includeDeltas?: string;
    };
    const owned = await resolveRunActivityAccess(auth, id, request);
    if (!owned) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    if (query.view === "activity") {
      let run = owned.run;
      const hasPending =
        Array.isArray(run.pending_approvals) && run.pending_approvals.length > 0;
      if (run.status === "waiting" || hasPending) {
        await expirePendingApprovals(deps.db, auth.tenantId);
        await escalatePendingApprovals(deps.db, auth.tenantId);
        const refreshed = await deps.db.one<RunRow>(
          `select * from runs where id = $1 and tenant_id = $2`,
          [id, auth.tenantId],
        );
        if (refreshed) run = refreshed;
      }
      const events = await runActivity.events({
        tenantId: auth.tenantId,
        runId: id,
        run,
        ...(query.after !== undefined ? { after: query.after } : {}),
        includeDeltas: query.includeDeltas !== "0" && query.includeDeltas !== "false",
      });
      const pendingApprovals = await runActivity.pendingApprovals({
        tenantId: auth.tenantId,
        runId: id,
        run,
        viewer: {
          principalId: auth.principalId,
          role: auth.role,
          grants: auth.grants ?? [],
        },
      });
      return {
        view: "activity",
        status: run.status,
        events,
        pendingApprovals,
      };
    }
    // Legacy `/activity` without `view=activity` keeps its kind-oriented
    // history shape for existing SDK clients.
    return {
      events: await activity.list(auth.tenantId, {
        runId: id,
        ownerPrincipalId: chatOwnerForAuth(auth).ownerPrincipalId,
        ...(query.after ? { after: query.after } : {}),
        ...(query.limit ? { limit: Number(query.limit) } : {}),
        includeInternal: auth.role === "admin" && query.includeInternal === "true",
      }),
    };
  });

  app.get("/v1/activity", async (request, reply) => {
    const auth = request.auth!;
    const query = request.query as {
      runId?: string;
      sessionId?: string;
      kind?: string;
      after?: string;
      limit?: string;
      includeInternal?: string;
    };
    if (query.sessionId) {
      const owned = await resolveOwnedSessionRow(auth, query.sessionId);
      if (!owned) {
        reply.code(404);
        return { error: { code: "NOT_FOUND", message: "session not found" } };
      }
    }
    if (query.runId && (await activityRunDenied(auth, query.runId))) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    return {
      events: await activity.list(auth.tenantId, {
        ...(query.runId ? { runId: query.runId } : {}),
        ...(query.sessionId ? { sessionId: query.sessionId } : {}),
        ownerPrincipalId: chatOwnerForAuth(auth).ownerPrincipalId,
        ...(query.kind ? { kind: query.kind as never } : {}),
        ...(query.after ? { after: query.after } : {}),
        ...(query.limit ? { limit: Number(query.limit) } : {}),
        includeInternal: auth.role === "admin" && query.includeInternal === "true",
      }),
    };
  });

  app.get("/v1/activity/stream", async (request, reply) => {
    const auth = request.auth!;
    const query = request.query as {
      runId?: string;
      sessionId?: string;
      includeInternal?: string;
    };
    if (query.sessionId && !(await resolveOwnedSessionRow(auth, query.sessionId))) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "session not found" } };
    }
    if (query.runId && (await activityRunDenied(auth, query.runId))) {
      reply.code(404);
      return { error: { code: "NOT_FOUND", message: "run not found" } };
    }
    const owner = chatOwnerForAuth(auth).ownerPrincipalId;
    return streamActivityEvents(
      request,
      reply,
      deps.db,
      auth.tenantId,
      {
        ...(query.runId ? { runId: query.runId } : {}),
        ...(query.sessionId ? { sessionId: query.sessionId } : {}),
        ownerPrincipalId: owner,
        includeInternal: auth.role === "admin" && query.includeInternal === "true",
      },
      metrics,
      sseCorsHeaders(request),
      {
        reauthorize: async () => {
          if (auth.paired && !(await pairedReauthorize(deps.db, auth))) return false;
          if (query.sessionId && !(await resolveOwnedSessionRow(auth, query.sessionId))) return false;
          if (query.runId && (await activityRunDenied(auth, query.runId))) return false;
          return true;
        },
      },
    );
  });

  // ---------------------------------------------------------------------------
  // Memory control plane (MEM-20): stores, immutable categories and bindings
  // ---------------------------------------------------------------------------
  const memoryScopeFor = async (
    request: FastifyRequest,
    permission: MemoryPermission,
  ) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, permission, requestedScope(request));
    assertMemoryPermission(auth, permission);
    return {
      auth,
      scope: {
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        environmentId: scope.environmentId,
      },
    };
  };

  app.post("/v1/memory/stores", async (request, reply) => {
    try {
      const { auth, scope } = await memoryScopeFor(request, "memory:manage");
      const store = await registerMemoryStore(deps.db, scope, request.body, auth.principalId);
      await audit(
        deps.db,
        auth,
        "memory_store.create",
        "memory_store",
        store.id,
        memoryActivityMetadata({ storeId: store.id, categoryId: store.kind, mode: store.modes.join(",") }),
      );
      reply.code(201);
      return { store };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.get("/v1/memory/stores", async (request, reply) => {
    try {
      const { scope } = await memoryScopeFor(request, "memory:manage");
      return { stores: await listMemoryStores(deps.db, scope) };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.post("/v1/memory/stores/:id/test", async (request, reply) => {
    try {
      const { auth, scope } = await memoryScopeFor(request, "memory:manage");
      const { id } = request.params as { id: string };
      // Ensure the store belongs to the caller's resolved scope.
      const stores = await listMemoryStores(deps.db, scope);
      if (!stores.some((store) => store.id === id)) {
        reply.code(404);
        return { error: { code: "MEMORY_STORE_NOT_FOUND", message: "memory store not found" } };
      }
      const health = await testMemoryStore(deps.db, auth.tenantId, id);
      await audit(
        deps.db,
        auth,
        "memory_store.test",
        "memory_store",
        id,
        memoryActivityMetadata({ storeId: id, status: health.status }),
      );
      return { health };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.post("/v1/memory/categories", async (request, reply) => {
    try {
      const { auth, scope } = await memoryScopeFor(request, "memory:manage");
      const category = await publishMemoryCategory(
        deps.db,
        scope.tenantId,
        request.body,
        auth.principalId,
      );
      await audit(
        deps.db,
        auth,
        "memory_category.publish",
        "memory_category",
        category.id,
        memoryActivityMetadata({
          categoryId: category.categoryId,
          categoryVersion: category.version,
        }),
      );
      reply.code(201);
      return { category };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.get("/v1/memory/categories", async (request, reply) => {
    try {
      const { scope } = await memoryScopeFor(request, "memory:manage");
      return { categories: await listMemoryCategories(deps.db, scope.tenantId) };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.get("/v1/memory/categories/:id/versions", async (request, reply) => {
    try {
      const { scope } = await memoryScopeFor(request, "memory:manage");
      const { id } = request.params as { id: string };
      return {
        categoryId: id,
        versions: await listMemoryCategoryVersions(deps.db, scope.tenantId, id),
      };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.post("/v1/memory/bindings/preview", async (request, reply) => {
    try {
      const { scope } = await memoryScopeFor(request, "memory:manage");
      const preview = await previewMemoryBinding(deps.db, scope, request.body);
      return { preview };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.post("/v1/memory/bindings", async (request, reply) => {
    try {
      const { auth, scope } = await memoryScopeFor(request, "memory:manage");
      const binding = await createMemoryBinding(
        deps.db,
        scope,
        request.body,
        auth.principalId,
      );
      await audit(
        deps.db,
        auth,
        "memory_binding.create",
        "memory_binding",
        binding.id,
        memoryActivityMetadata({
          bindingId: binding.id,
          storeId: binding.storeId,
          mode: binding.allowedModes.join(","),
        }),
      );
      reply.code(201);
      return { binding };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.get("/v1/memory/bindings", async (request, reply) => {
    try {
      const { scope } = await memoryScopeFor(request, "memory:manage");
      return { bindings: await listMemoryBindings(deps.db, scope) };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.get("/v1/memory/bindings/:id", async (request, reply) => {
    try {
      const { auth, scope } = await memoryScopeFor(request, "memory:manage");
      const { id } = request.params as { id: string };
      const binding = await getMemoryBinding(deps.db, auth.tenantId, id);
      if (
        binding.projectId !== scope.projectId ||
        binding.environmentId !== scope.environmentId
      ) {
        reply.code(404);
        return { error: { code: "MEMORY_BINDING_NOT_FOUND", message: "memory binding not found" } };
      }
      return { binding };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });


  // ---------------------------------------------------------------------------
  // Memory records, recall, deletion status and activity (MEM-21)
  // ---------------------------------------------------------------------------
  const headerValue = (request: FastifyRequest, name: string): string | undefined => {
    const raw = request.headers[name.toLowerCase()];
    return Array.isArray(raw) ? raw[0] : raw;
  };
  const querySubject = (query: Record<string, unknown>): MemorySubjectInput | undefined => {
    const type = typeof query.subjectType === "string" ? query.subjectType : undefined;
    const id = typeof query.subjectId === "string" ? query.subjectId : undefined;
    if ((type && !id) || (!type && id)) {
      throw new MemoryControlPlaneError(422, "INVALID_MEMORY_VALUE", "subjectType and subjectId must be provided together");
    }
    return type && id ? { type, id } : undefined;
  };
  const memoryCursorSecret = deps.config.secretsKey ?? "memory-record-cursor";

  app.post("/v1/memory/records", async (request, reply) => {
    try {
      const { auth, scope } = await memoryScopeFor(request, "memory:write");
      const receipt = await rememberMemoryRecord(
        memoryClients,
        scope,
        auth.principalId,
        headerValue(request, "idempotency-key"),
        request.body,
      );
      reply.code(201);
      return { receipt };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.get("/v1/memory/records", async (request, reply) => {
    try {
      const { auth, scope } = await memoryScopeFor(request, "memory:read");
      const query = (request.query ?? {}) as Record<string, unknown>;
      const limit =
        typeof query.limit === "string" && query.limit.trim()
          ? Number(query.limit)
          : undefined;
      const page = await listMemoryRecords(memoryClients, scope, {
        storeId: query.storeId as string,
        ...(querySubject(query) ? { subject: querySubject(query)! } : {}),
        ...(typeof query.categoryId === "string" ? { categoryId: query.categoryId } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(typeof query.cursor === "string" ? { cursor: query.cursor } : {}),
        cursorSecret: memoryCursorSecret,
        principalId: auth.principalId,
      });
      return page;
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.get("/v1/memory/records/:id", async (request, reply) => {
    try {
      const { auth, scope } = await memoryScopeFor(request, "memory:read");
      const { id } = request.params as { id: string };
      return { record: await inspectMemoryRecord(memoryClients, scope, auth.principalId, id) };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.patch("/v1/memory/records/:id", async (request, reply) => {
    try {
      const { auth, scope } = await memoryScopeFor(request, "memory:write");
      const { id } = request.params as { id: string };
      const receipt = await correctMemoryRecord(
        memoryClients,
        scope,
        auth.principalId,
        id,
        headerValue(request, "if-match"),
        headerValue(request, "idempotency-key"),
        request.body,
      );
      return { receipt };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.delete("/v1/memory/records/:id", async (request, reply) => {
    try {
      const { auth, scope } = await memoryScopeFor(request, "memory:forget");
      const { id } = request.params as { id: string };
      const receipt = await forgetMemoryRecord(
        memoryClients,
        scope,
        auth.principalId,
        id,
        headerValue(request, "if-match"),
        headerValue(request, "idempotency-key"),
      );
      reply.code(202);
      return { receipt };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.get("/v1/memory/deletions/:id", async (request, reply) => {
    try {
      const { auth, scope } = await memoryScopeFor(request, "memory:read");
      const { id } = request.params as { id: string };
      return { deletion: await memoryDeletionStatus(memoryClients, scope, auth.principalId, id) };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.post("/v1/memory/recall", async (request, reply) => {
    try {
      const { auth, scope } = await memoryScopeFor(request, "memory:read");
      return await recallMemoryRecords(memoryClients, scope, auth.principalId, request.body);
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  app.get("/v1/memory/activity", async (request, reply) => {
    try {
      const { scope } = await memoryScopeFor(request, "memory:read");
      const query = (request.query ?? {}) as Record<string, unknown>;
      const limit =
        typeof query.limit === "string" && query.limit.trim()
          ? Number(query.limit)
          : undefined;
      return {
        activity: await listMemoryActivity(deps.db, scope, {
          ...(typeof query.storeId === "string" ? { storeId: query.storeId } : {}),
          ...(querySubject(query) ? { subject: querySubject(query)! } : {}),
          ...(typeof query.recordId === "string" ? { recordId: query.recordId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      };
    } catch (error) {
      return memoryControlError(reply, error);
    }
  });

  return app;
}

function streamEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Database,
  tenantId: string,
  column: "run_id" | "session_id",
  value: string,
  metrics: { sseConnections: number },
  options: {
    snapshotMessages?: () => Promise<unknown[]>;
    reauthorize?: () => Promise<boolean>;
    /** Optional allowlist-style projection shared with replay reads. */
    project?: (event: {
      id: string;
      type: string;
      data: unknown;
      created_at: Date;
    }) => unknown;
    /** Restrict the SQL cursor to these event types (safe activity view). */
    eventTypes?: readonly string[];
    /**
     * Replay from the beginning when Last-Event-ID is not an event of this
     * stream (ahead of head, another run/session, or a filtered event).
     */
    validateCursor?: boolean;
  } = {},
  corsHeaders: Record<string, string> = {},
): void {
  const query = request.query as { after?: string };
  const headerCursor = request.headers["last-event-id"];
  const rawCursor =
    typeof headerCursor === "string"
      ? headerCursor
      : Array.isArray(headerCursor)
        ? headerCursor[0]
        : query.after;
  const parsedCursor = rawCursor !== undefined && rawCursor !== "" ? Number(rawCursor) : 0;
  let lastId = Number.isFinite(parsedCursor) && parsedCursor > 0 ? Math.trunc(parsedCursor) : 0;
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    ...corsHeaders,
  });
  reply.raw.write(`retry: 1000\n\n`);
  metrics.sseConnections += 1;
  let closed = false;
  let connected = false;
  let sendActive = false;
  let sendQueued = false;
  const timers: {
    poll?: ReturnType<typeof setInterval>;
    heartbeat?: ReturnType<typeof setInterval>;
  } = {};
  const close = (notify = false) => {
    if (closed) return;
    closed = true;
    metrics.sseConnections = Math.max(0, metrics.sseConnections - 1);
    if (timers.poll) clearInterval(timers.poll);
    if (timers.heartbeat) clearInterval(timers.heartbeat);
    if (notify) {
      reply.raw.write(`event: closed\ndata: ${JSON.stringify({ reason: "authorization_lost" })}\n\n`);
    }
    reply.raw.end();
  };
  const batchSize = 500;
  const send = async () => {
    if (closed) return;
    const types = options.eventTypes;
    let more = true;
    while (more && !closed) {
      if (options.reauthorize && !(await options.reauthorize())) {
        close(true);
        return;
      }
      const events = types?.length
        ? await db.query<{ id: string; type: string; data: unknown; created_at: Date }>(
            `select id, type, data, created_at from run_events
             where tenant_id = $1 and ${column} = $2 and id > $3
               and type = any($4::text[])
             order by id asc limit $5`,
            [tenantId, value, lastId, [...types], batchSize],
          )
        : await db.query<{ id: string; type: string; data: unknown; created_at: Date }>(
            `select id, type, data, created_at from run_events
             where tenant_id = $1 and ${column} = $2 and id > $3
             order by id asc limit $4`,
            [tenantId, value, lastId, batchSize],
          );
      if (closed) return;
      if (events.length === 0) break;
      for (const event of events) {
        if (closed) return;
        const numericId = Number(event.id);
        if (Number.isFinite(numericId) && numericId > lastId) lastId = numericId;
        const outbound = options.project ? options.project(event) : event;
        if (outbound === undefined) continue;
        reply.raw.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(outbound)}\n\n`);
      }
      more = events.length >= batchSize;
    }
  };
  const runSendLoop = async () => {
    if (closed) return;
    if (sendActive) {
      sendQueued = true;
      return;
    }
    sendActive = true;
    try {
      do {
        sendQueued = false;
        await send();
      } while (sendQueued && !closed);
    } catch {
      close(false);
    } finally {
      sendActive = false;
    }
  };
  const connect = async () => {
    if (closed) return;
    // A stale cursor (ahead of head, from another run/session or filtered)
    // must replay from the beginning instead of skipping history.
    if (options.validateCursor && lastId > 0) {
      const types = options.eventTypes;
      const existing = types?.length
        ? await db.one<{ id: string }>(
            `select id from run_events
             where tenant_id = $1 and ${column} = $2 and id = $3
               and type = any($4::text[])`,
            [tenantId, value, lastId, [...types]],
          )
        : await db.one<{ id: string }>(
            `select id from run_events
             where tenant_id = $1 and ${column} = $2 and id = $3`,
            [tenantId, value, lastId],
          );
      if (!existing) lastId = 0;
    }
    // Snapshot recovery (AGT-27): a cursor ahead of the head or behind the
    // oldest retained event cannot be resumed incrementally; send the
    // committed transcript snapshot at the head cursor, then stream live.
    if (options.snapshotMessages && lastId > 0) {
      const bounds = await db.one<{ min_id: string | null; max_id: string | null }>(
        `select min(id)::text as min_id, max(id)::text as max_id from run_events
         where tenant_id = $1 and ${column} = $2`,
        [tenantId, value],
      );
      const head = bounds?.max_id ? Number(bounds.max_id) : 0;
      const oldest = bounds?.min_id ? Number(bounds.min_id) : null;
      if (lastId > head || (oldest !== null && lastId < oldest - 1)) {
        const messages = await options.snapshotMessages();
        reply.raw.write(
          `id: ${head}\nevent: snapshot\ndata: ${JSON.stringify({ headCursor: head, messages })}\n\n`,
        );
        lastId = head;
      }
    }
  };
  void connect()
    .then(() => {
      connected = true;
      return runSendLoop();
    })
    .catch(() => close(false));
  timers.poll = setInterval(() => {
    if (connected) void runSendLoop();
  }, 250);
  timers.heartbeat = setInterval(() => {
    if (!closed) reply.raw.write(": ping\n\n");
  }, 15000);
  request.raw.on("close", () => close(false));
}

function streamKnowledgeEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Database,
  tenantId: string,
  kbId: string,
  metrics: { sseConnections: number },
  corsHeaders: Record<string, string> = {},
  options: { reauthorize?: () => Promise<boolean> } = {},
): void {
  const query = request.query as { after?: string };
  let lastId = Number(request.headers["last-event-id"] ?? query.after ?? 0);
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    ...corsHeaders,
  });
  reply.raw.write(`retry: 1000\n\n`);
  metrics.sseConnections += 1;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    metrics.sseConnections = Math.max(0, metrics.sseConnections - 1);
    clearInterval(timer);
    clearInterval(heartbeat);
    reply.raw.end();
  };
  const send = async () => {
    if (closed) return;
    if (options.reauthorize && !(await options.reauthorize())) {
      close();
      return;
    }
    const events = await db.query<{ id: string; type: string; summary: string; data: unknown; created_at: Date }>(
      `select id, type, summary, data, created_at from knowledge_events
       where tenant_id = $1 and kb_id = $2 and id > $3 order by id asc limit 100`,
      [tenantId, kbId, lastId],
    );
    for (const event of events) {
      lastId = Number(event.id);
      reply.raw.write(
        `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      );
    }
  };
  void send();
  const timer = setInterval(() => {
    void send();
  }, 500);
  const heartbeat = setInterval(() => {
    if (!closed) reply.raw.write(": ping\n\n");
  }, 15000);
  request.raw.on("close", () => close());
}

function streamActivityEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Database,
  tenantId: string,
  filter: { runId?: string; sessionId?: string; ownerPrincipalId?: string; includeInternal?: boolean },
  metrics: { sseConnections: number },
  corsHeaders: Record<string, string> = {},
  options: { reauthorize?: () => Promise<boolean> } = {},
): void {
  const query = request.query as { after?: string };
  let lastId = Number(request.headers["last-event-id"] ?? query.after ?? 0);
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    ...corsHeaders,
  });
  reply.raw.write(`retry: 1000\n\n`);
  metrics.sseConnections += 1;
  let closed = false;
  const close = (notify = false) => {
    if (closed) return;
    closed = true;
    metrics.sseConnections = Math.max(0, metrics.sseConnections - 1);
    clearInterval(timer);
    clearInterval(heartbeat);
    if (notify) {
      reply.raw.write(`event: closed\ndata: ${JSON.stringify({ reason: "authorization_lost" })}\n\n`);
    }
    reply.raw.end();
  };
  const send = async () => {
    if (closed) return;
    if (options.reauthorize && !(await options.reauthorize())) {
      close(true);
      return;
    }
    const events = await db.query<{
      id: string;
      run_id: string | null;
      parent_run_id: string | null;
      session_id: string | null;
      agent_id: string | null;
      attempt: number | null;
      kind: string;
      type: string;
      summary: string;
      visibility: string;
      data: unknown;
      created_at: Date;
    }>(
      `select id, run_id, parent_run_id, session_id, agent_id, attempt,
              kind, type, summary, visibility, data, created_at
       from activity_events
       where tenant_id = $1 and id > $2
         and ($3::text is null or run_id = $3)
         and (
           $4::text is null
           or session_id in (
             select session_id from sessions
             where tenant_id = $1
               and (session_id = $4 or root_session_id = $4 or parent_session_id = $4)
           )
         )
         and ($5::boolean or visibility = 'user')
         and (
           $6::text is null
           or session_id is null
           or session_id in (
             select owned_root.session_id from sessions owned_root
             where owned_root.tenant_id = $1
               and owned_root.owner_principal_id = $6
               and owned_root.deleted_at is null
             union
             select owned_child.session_id from sessions owned_child
             join sessions owned_parent
               on owned_parent.session_id = coalesce(owned_child.root_session_id, owned_child.parent_session_id)
              and owned_parent.tenant_id = owned_child.tenant_id
             where owned_child.tenant_id = $1
               and owned_parent.owner_principal_id = $6
               and owned_child.deleted_at is null
               and owned_parent.deleted_at is null
           )
         )
       order by id asc limit 100`,
      [
        tenantId,
        lastId,
        filter.runId ?? null,
        filter.sessionId ?? null,
        filter.includeInternal ?? false,
        filter.ownerPrincipalId ?? null,
      ],
    );
    for (const event of events) {
      lastId = Number(event.id);
      reply.raw.write(
        `id: ${event.id}\nevent: activity\ndata: ${JSON.stringify({
          id: String(event.id),
          ...(event.run_id ? { runId: event.run_id } : {}),
          ...(event.parent_run_id ? { parentRunId: event.parent_run_id } : {}),
          ...(event.session_id ? { sessionId: event.session_id } : {}),
          ...(event.agent_id ? { agentId: event.agent_id } : {}),
          ...(event.attempt !== null ? { attempt: event.attempt } : {}),
          kind: event.kind,
          type: event.type,
          summary: event.summary,
          visibility: event.visibility,
          data: event.data,
          createdAt: event.created_at.toISOString(),
        })}\n\n`,
      );
    }
  };
  void send();
  const timer = setInterval(() => {
    void send();
  }, 500);
  const heartbeat = setInterval(() => {
    if (!closed) reply.raw.write(": ping\n\n");
  }, 15000);
  request.raw.on("close", () => close());
}
