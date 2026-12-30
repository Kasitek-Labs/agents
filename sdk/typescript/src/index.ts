import type { paths } from "./schema.js";

export type OpenAPIPaths = paths;
// Browser-safe client lives at the "./browser" subpath so packed consumers
// of this entry point never need browser.js (AGT-26).

export interface Agent {
  id: string;
  name: string;
  latest_version?: number;
  versionId?: string;
  version?: number;
  draftId?: string;
  draftRevision?: number | null;
  projectId?: string | null;
  lifecycleMode?: boolean;
  changeStatus?: "draft_only" | "no_changes" | "pending_changes";
  state?: string;
  [key: string]: unknown;
}

export interface WorkspaceAgentDraft {
  id: string;
  revision: number;
  configHash: string;
  config: Record<string, unknown> | null;
  baseVersionId: string | null;
  baseVersion: number | null;
  publishedVersionId: string | null;
  updatedAt: string | null;
  staleBase: boolean;
  lastTestRun?: AgentDraftTestRun | null;
  testStale?: boolean;
}

export interface WorkspaceAgentLive {
  deploymentId: string;
  versionId: string;
  version: number;
  pointerRevision: number;
  paused: boolean;
  updatedAt: string | null;
  /** Model and connection recorded on the deployed agent version. */
  model?: string | null;
  connectionId?: string | null;
}

export interface WorkspaceAgentSummary {
  id: string;
  tenantId: string;
  name: string;
  lifecycleMode: boolean;
  projectId: string | null;
  project: { id: string; name: string } | null;
  draftRevision: number | null;
  draft: WorkspaceAgentDraft | null;
  live: WorkspaceAgentLive | null;
  liveVersion: number | null;
  pointerRevision: number;
  paused: boolean;
  changeStatus: "draft_only" | "no_changes" | "pending_changes";
  state: string;
  configHash: string | null;
  createdBy: { principalId: string | null; integration: string | null; tenantId: string | null };
  createdAt: string | null;
  updatedAt: string | null;
  can: { read: boolean; author: boolean; test: boolean; deploy: boolean; invoke: boolean };
}

export interface WorkspaceAgentDetail {
  agent: WorkspaceAgentSummary;
  draft: WorkspaceAgentDraft | null;
  live: WorkspaceAgentLive | null;
  versions: Array<{
    id: string;
    version: number;
    configHash: string;
    published: boolean;
    hasDeployment: boolean;
    activated: boolean;
    currentlyLive: boolean;
    model?: string | null;
    connectionId?: string | null;
    createdAt: string | null;
    firstDeploymentAt: string | null;
    lastActivatedAt: string | null;
  }>;
  history: DeploymentHistoryEntry[];
}

export interface WorkspaceAgentInventory {
  agents: WorkspaceAgentSummary[];
  counts: {
    all: number;
    ungrouped: number;
    live: number;
    draftOnly: number;
    pendingChanges: number;
    paused: number;
    filtered: number;
    byProject: Record<string, number>;
  };
  nextCursor?: string;
}

export interface Deployment {
  id: string;
  agentId?: string;
  versionId?: string;
  [key: string]: unknown;
}

export interface EmbeddedSession {
  id: string;
  tenantId: string;
  principalId: string;
  businessSubject: string | null;
  audience: string;
  allowedOrigins: string[];
  projectId: string | null;
  environmentId: string | null;
  agentId: string;
  deploymentId: string;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string | null;
  /** Present only on create/renew responses (single-use disclosure). */
  token?: string;
}

export interface Interaction {
  id: string;
  tenantId: string;
  sessionId: string | null;
  runId: string | null;
  principalId: string;
  createdByPrincipalId: string | null;
  kind: "input" | "selection" | "approval";
  prompt: string | null;
  schemaSnapshot: { fields: Array<{ name: string; type?: string; required?: boolean; options?: string[] }> };
  status: "pending" | "responded" | "cancelled" | "expired";
  response: Record<string, unknown> | null;
  revision: number;
  deadlineAt: string | null;
  deliveredAt: string | null;
  respondedByPrincipalId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  respondedAt: string | null;
}

export interface InteractionReceipt {
  interactionId: string;
  status: string;
  revision: number;
  response: Record<string, unknown> | null;
  respondedByPrincipalId: string | null;
  respondedAt: string | null;
}

export interface EvaluationCatalogResource {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  name: string;
  archivedAt: string | null;
  latestRevision: number | null;
  latestDigest: string | null;
  latestStatus: string | null;
  createdByPrincipalId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface EvaluationCatalogRevision {
  id: string;
  resourceId: string;
  revision: number;
  status: string;
  payload: unknown;
  digest: string;
  dependencies: Record<string, unknown>;
  createdByPrincipalId: string | null;
  createdAt: string | null;
  publishedAt: string | null;
}

export interface EvaluationSuiteExportDocument {
  schemaVersion: "1.0";
  kind: "EvaluationSuiteExport";
  exportedAt: string;
  suite: { name: string; revision: number; digest: string; payload: unknown };
  datasets: Array<{ name: string; revision: number; digest: string; payload: unknown }>;
  graders: Array<{ name: string; revision: number; digest: string; payload: unknown }>;
}

export interface EvaluationImportRemapping {
  suiteName?: string;
  datasets?: Record<string, string>;
  graders?: Record<string, string>;
}

export interface EvaluationImportPlan {
  suiteName: string;
  sourceDigest: string;
  actions: Array<{ kind: string; source: string; destination: string; action: "create" | "reuse" | "conflict" }>;
  blockers: Array<{ path: string; code: string; message: string }>;
}

export interface EvaluationPreview {
  previewDigest: string;
  exploratory: boolean;
  suite: { id: string; name: string; revision: number; digest: string; status: string };
  candidate: {
    agentId: string;
    agentName: string;
    deploymentId: string | null;
    versionId: string;
    version: number;
    pointerActive: boolean;
  } | null;
  mode: "mock" | "sandbox";
  isolationMode: "mock" | "sandbox-test-deployment";
  approvedIdentity: string;
  trialCount: number;
  taskCount: number;
  repeat: number;
  maxConcurrent: number;
  budget: {
    currency: string;
    limitMinor: number | null;
    limitUsd: number | null;
    hardLimit: boolean;
    estimatedUsd: number | null;
    pricingCovered: boolean;
  };
  capabilities: {
    required: string[];
    gaps: Array<{ capability: string; taskId: string; graderIndex: number }>;
  };
  blockers: Array<{ path: string; code: string; message: string; remedy?: string }>;
  warnings: Array<{ path: string; code: string; message: string }>;
  expiresAt: string;
  scope: { tenantId: string; projectId: string | null; environmentId: string | null };
}

export interface EvaluationRun {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  suiteId: string;
  suiteRevision: number;
  suiteDigest: string;
  candidate: Record<string, unknown>;
  mode: string;
  status: string;
  previewDigest: string | null;
  repeatOfRunId: string | null;
  sandboxDeploymentId: string | null;
  repeat: number;
  maxConcurrent: number;
  budget: Record<string, unknown>;
  totalTrials: number;
  completedTrials: number;
  passedTrials?: number;
  failedTrials: number;
  cancelledTrials: number;
  costUsd: number;
  createdByPrincipalId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  statusUrl: string;
}

export interface EvaluationTrial {
  id: string;
  runId: string;
  trialId: string;
  taskId: string;
  trial: number;
  datasetRowId: string | null;
  status: string;
  score: number | null;
  passed: boolean | null;
  grades: Array<Record<string, unknown>>;
  executionSummary: Record<string, unknown>;
  error: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
}

export interface EvaluationExperiment {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  name: string;
  description: string | null;
  suiteId: string;
  baselineRunId: string;
  candidateRunId: string;
  variable: string;
  taskIds: string[] | null;
  fixtureRef: string | null;
  createdByPrincipalId: string | null;
  createdAt: string | null;
}

export interface EvaluationComparisonTaskDelta {
  taskId: string;
  baselinePassed: number;
  baselineTotal: number;
  candidatePassed: number;
  candidateTotal: number;
  baselineMeanScore: number;
  candidateMeanScore: number;
  scoreDelta: number;
  passDelta: number;
  regression: boolean;
  improvement: boolean;
  baselineCostUsd: number;
  candidateCostUsd: number;
  baselineCoverage?: number;
  candidateCoverage?: number;
  baselineAvgDurationMs?: number;
  candidateAvgDurationMs?: number;
  durationDeltaMs?: number;
}

export interface EvaluationComparison {
  baselineRunId: string;
  candidateRunId: string;
  comparable: boolean;
  blockers: Array<{ path: string; code: string; message: string }>;
  releaseReady: boolean;
  suite: {
    baselineSuiteId: string;
    candidateSuiteId: string;
    baselineSuiteDigest: string;
    candidateSuiteDigest: string;
    suiteChanged: boolean;
  };
  changedInputs: {
    variable: string | null;
    targetChanged: boolean;
    baselineTarget: Record<string, unknown>;
    candidateTarget: Record<string, unknown>;
    modeChanged: boolean;
    baselineMode: string;
    candidateMode: string;
  };
  missing: { missingInCandidate: string[]; missingInBaseline: string[]; trialCountDelta: number };
  totals: Record<string, number>;
  tasks: EvaluationComparisonTaskDelta[];
  regressions: EvaluationComparisonTaskDelta[];
  improvements: EvaluationComparisonTaskDelta[];
}

export interface EvaluationBaseline {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  scopeKey: string;
  revision: number;
  runId: string;
  suiteId: string;
  suiteDigest: string;
  label: string;
  note: string | null;
  approvedByPrincipalId: string | null;
  isActive: boolean;
  supersededAt: string | null;
  createdAt: string | null;
}

export interface Session {
  id: string;
  sessionId?: string;
  activeAgentId?: string;
  deploymentId?: string | null;
  mode?: "live" | "draft";
  model?: string | null;
  modelConnectionId?: string | null;
  reasoningEffort?: string | null;
  title?: string | null;
  titleManual?: boolean;
  archivedAt?: string | null;
  deletedAt?: string | null;
  revision?: number;
  draftId?: string | null;
  draftRevision?: number | null;
  draftConfigHash?: string | null;
  lastActivityAt?: string | null;
  runState?: string | null;
  latestRunStatus?: string | null;
  preview?: string | null;
  messageCount?: number;
  [key: string]: unknown;
}

export interface ChatModelSelection {
  connectionId?: string | null;
  model: string;
  /** Omit or null for the provider/model default. */
  reasoningEffort?: string | null;
}

export interface ChatTurn {
  id?: string;
  sessionId: string;
  runId?: string;
  status: string;
  runStatus?: string;
  attempt?: number;
  idempotent?: boolean;
  model?: string | null;
  reasoningEffort?: string | null;
  draftRevision?: number | null;
  draftConfigHash?: string | null;
  [key: string]: unknown;
}

export interface ChatDetail {
  session: Session;
  sessionId?: string;
  messages: Message[];
  latestRun?: Record<string, unknown> | null;
  context?: Record<string, unknown>;
  hasMore?: boolean;
  nextCursor?: string;
}

export interface Message {
  id: string;
  role: string;
  content: string;
  sequence?: number;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface Run {
  id: string;
  status: string;
  output?: { output?: string; counters?: Record<string, unknown>; [key: string]: unknown } | null;
  error?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface RunEvent {
  id: string;
  type: string;
  data: unknown;
  created_at?: string;
}

export type AtifV2Format = "atif-v2" | "atif-v2-events";

export interface AtifV2Record {
  type: "meta" | "event" | "session" | "trajectory" | "step" | "extension" | string;
  session_id?: string;
  trajectory_id?: string;
  event?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  session?: Record<string, unknown>;
  trajectory?: Record<string, unknown>;
  step?: Record<string, unknown>;
  extension?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AtifV2Trajectory {
  format: AtifV2Format;
  schemaVersion: "ATIF-v2.0";
  ndjson: string;
  records: AtifV2Record[];
}

export interface AgentServerClientOptions {
  baseUrl: string;
  apiKey?: string;
  tokenProvider?: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  allowInsecureHttp?: boolean;
  allowBrowser?: boolean;
}

export interface AgentServerError extends Error {
  status: number;
  body: unknown;
  code?: string;
  requestId?: string;
  fieldPath?: string;
  fieldErrors?: ChannelFieldError[];
  details?: unknown;
  retryable?: boolean;
}

export interface RequestOptions {
  idempotencyKey?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface ProviderConnection {
  id: string;
  name: string;
  presetId: string;
  brandId: string;
  brandName: string;
  variantName: string;
  displayName: string;
  protocol: string;
  baseUrl: string;
  settings: Record<string, string>;
  status: "active" | "disabled";
  hasApiKey: boolean;
  hasSecretReference: boolean;
  credentialVersion: number;
  version: number;
  legacyManaged: boolean;
  isDefault: boolean;
  defaultModel: string | null;
  isCustom: boolean;
  reviewReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderDefaultBinding {
  connectionId: string;
  connectionName: string;
  presetId: string;
  model: string;
  updatedAt: string;
}

export interface ProviderConnectionModel {
  id: string;
  name?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  free?: boolean;
}

export interface ProviderConnectionModelsPage {
  connectionId: string;
  models: ProviderConnectionModel[];
  pagination: {
    total: number;
    limit: number;
    hasMore: boolean;
    nextCursor: string | null;
  };
  fetchedAt: string;
  cached: boolean;
  credentialVersion: number;
  truncated: boolean;
  manualModelEntry?: boolean;
}

export interface ProviderConnectionDependencies {
  connectionId: string;
  inUse: boolean;
  defaultBinding: boolean;
  drafts: Array<{ id: string; agentId: string; agentName: string; updatedAt: string }>;
  versions: Array<{ id: string; version: number; agentId: string; agentName: string; published: boolean }>;
  deployments: Array<{ id: string; name: string; agentId: string }>;
  queuedRuns: number;
}

export interface ProviderConnectionTestResult {
  ok: true;
  models: number;
  truncated: boolean;
  latencyMs: number;
  discoverySupported: boolean;
  inferenceProbe: "not_run";
}

export interface ScopeOptions {
  projectId?: string;
  environmentId?: string;
  workspaceTenantId?: string;
}

export interface Project {
  id: string;
  tenantId: string;
  name: string;
  description?: string | null;
  isDefault: boolean;
  revision: number;
  access?: "owner" | "delegated";
  createdAt: string;
  updatedAt: string;
}

export interface Environment {
  id: string;
  tenantId: string;
  projectId: string;
  name: string;
  description?: string | null;
  isDefault: boolean;
  isProduction: boolean;
  revision: number;
  access?: "owner" | "delegated";
  createdAt: string;
  updatedAt: string;
}

export interface OperatorGrant {
  id: string;
  workspaceTenantId: string;
  operatorTenantId: string;
  projectId: string | null;
  environmentId: string | null;
  grants: string[];
  reason: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  revokedByPrincipalId: string | null;
  revision: number;
  active: boolean;
}

export interface TemplateReference {
  id: string;
  sourceTenantId: string;
  sourceAgentId: string;
  targetTenantId: string;
  targetProjectId: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
  revokedAt: string | null;
  revokedByPrincipalId: string | null;
  revision: number;
  readOnly: boolean;
}

export interface Application {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  name: string;
  version: string;
  digest: string;
  manifest: Record<string, unknown>;
  enabled: boolean;
  disabledAt: string | null;
  revision: number;
  createdByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IntegrationPackageIssue {
  path: string;
  code: string;
  message: string;
  severity?: "error" | "warning";
}

export interface IntegrationPackagePreview {
  package: { name: string; version: string; digest: string };
  current: { installId: string; version: string; digest: string; revision: number } | null;
  upToDate: boolean;
  diff: {
    entries: Array<Record<string, unknown>>;
    breaking: boolean;
    newTools: string[];
    removedTools: string[];
    schemaIssues: Array<Record<string, unknown>>;
    blockers: IntegrationPackageIssue[];
    addedPermissions: string[];
    requiredPermissions: string[];
  };
  requiresAcceptance: { tools: string[]; permissions: string[]; connections: string[] };
  blockers: IntegrationPackageIssue[];
  previewDigest: string;
}

export interface ExportedIntegrationPackage {
  package: Record<string, unknown>;
  digest: string;
  source: { applicationId: string; workflowId?: string; agentIds: string[] };
}

export interface IntegrationPackageInstall {
  install: Record<string, unknown>;
  application: Application;
  workflow: Record<string, unknown> | null;
  tools: Array<{ name: string; id: string; versionId: string; version: number; created: boolean }>;
  agents: Array<{ name: string; id: string; versionId: string; version: number; created: boolean }>;
  acceptedTools: string[];
  acceptedPermissions: string[];
  connections: Record<string, string>;
  diff: Array<Record<string, unknown>>;
  deduplicated?: boolean;
}

export interface CapabilityDiscovery {
  tenantId: string;
  principalId: string;
  role: "admin" | "user";
  memory: { enabled: boolean };
  execution: {
    mode: string;
    enabledModes: string[];
    engineConfigured: boolean;
    queueConfigured: boolean;
  };
  resourceKinds: string[];
  operations: Record<string, Record<string, boolean>>;
  defaultScope: { projectId: string; environmentId: string };
  providerCatalogue?: {
    version: number;
    presets: Array<Record<string, unknown>>;
    brands: Array<Record<string, unknown>>;
  };
  providerConnections?: {
    version: number;
    supported: boolean;
    canManage: boolean;
    localEndpointsApproved?: boolean;
  };
}

export interface StreamOptions {
  lastEventId?: string;
  signal?: AbortSignal;
}

export interface KnowledgeBase {
  id: string;
  name: string;
  description?: string | null;
  embedding_model?: string;
  embedding_dim?: number;
  citation_mode?: "none" | "document" | "link" | "detailed";
  status?: string;
  document_count?: number;
  chunk_count?: number;
  [key: string]: unknown;
}

export interface McpConnection {
  id: string;
  name: string;
  description?: string | null;
  server_url: string;
  transport: "streamable_http" | "sse";
  auth_type: "none" | "bearer" | "oauth";
  status: "pending" | "connected" | "needs_auth" | "error" | "disabled";
  tool_count: number;
  last_error?: string | null;
  tools?: McpTool[];
  [key: string]: unknown;
}

export interface McpTool {
  name: string;
  title?: string | null;
  description?: string | null;
  input_schema: Record<string, unknown>;
  output_schema?: Record<string, unknown> | null;
  annotations?: Record<string, unknown>;
  security_schemes?: Record<string, unknown>[];
  [key: string]: unknown;
}

export interface PortableAgentDefinition {
  schemaVersion: "1.0";
  kind: "AgentDefinition";
  name: string;
  title?: string;
  declaredPermissions: string[];
  sourcePackageRef?: string;
  config: Record<string, unknown>;
}

export interface PreflightPlan {
  digest: string;
  definitionDigest: string;
  ready: boolean;
  blockers: Array<{ path: string; code: string; message: string; remedy: string }>;
  warnings: Array<{ path: string; code: string; message: string; remedy: string }>;
  requiredCapabilities: string[];
  bindings: {
    tools: Array<{ ref: string; kind: string | null; toolId: string; name: string }>;
    connections: Array<{ ref: string; kind: "http" | "mcp"; connectionId: string; status: string }>;
    knowledgeBases: Array<{ id: string; name: string; status: string }>;
    delegates: Array<{ logical: string; agentId: string; name: string }>;
    providerConfigured: boolean;
    webSearchEnabled: boolean;
  };
  expectedRevisions: {
    tools: Record<string, { toolId: string; version: number }>;
    httpConnections: Record<string, { status: string; revision: number }>;
    mcpConnections: Record<string, { status: string }>;
  };
  scope: { tenantId: string; projectId: string | null; environmentId: string | null };
}

export interface AgentDraftTestRun {
  id: string;
  draftId: string;
  agentId: string;
  configHash: string;
  mode: "fixture" | "live";
  status: string;
  runId: string | null;
  output: string | null;
  resultDigest: string | null;
  sideEffects: Array<{ tool: string; mode: string }>;
  createdByPrincipalId: string | null;
  createdAt: string;
  completedAt: string | null;
  /** Safe resolved provider metadata for the draft test run. */
  provider?: {
    model?: string;
    connectionId?: string | null;
    presetId?: string;
    credentialVersion?: number | null;
  };
}

export interface AgentDraft {
  id: string;
  tenantId: string;
  agentId: string;
  projectId: string | null;
  environmentId: string | null;
  name: string;
  config: Record<string, unknown>;
  configHash: string;
  baseVersionId: string | null;
  baseVersion: number | null;
  revision: number;
  archivedAt: string | null;
  publishedVersionId?: string | null;
  publishedAt?: string | null;
  lastTestRun?: AgentDraftTestRun | null;
  testStale?: boolean;
  createdByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentPointer {
  agentId: string;
  deploymentId: string;
  projectId: string | null;
  environmentId: string | null;
  revision: number;
  updatedByPrincipalId: string | null;
  updatedAt: string;
}

export interface DeploymentHistoryEntry {
  id: string;
  agentId: string;
  deploymentId: string;
  previousDeploymentId: string | null;
  action: "activated" | "promoted" | "rolled_back" | "paused" | "resumed";
  pointerRevision: number | null;
  sourcePackageRef: string | null;
  planDigest: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
}

export interface ReleaseEvidence {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  agentId: string;
  definitionDigest: string;
  suiteId: string;
  suiteHash: string | null;
  fixtureVersions: string[];
  testedAt: string;
  verdict: "passed" | "failed" | "incomplete" | "cancelled" | "invalid";
  coverage: Record<string, unknown> | null;
  eligibility: Record<string, unknown> | null;
  qualificationSummary: Record<string, unknown> | null;
  commitDigest: string | null;
  source: string;
  submittedByPrincipalId: string | null;
  createdAt: string;
}

export interface ReleasePolicy {
  requireEvidence: boolean;
  maxAgeSeconds: number | null;
  updatedAt: string | null;
}

export interface UsageCostRecord {
  id: string;
  tenantId: string;
  runId: string | null;
  agentId: string | null;
  deploymentId: string | null;
  sourcePackageRef: string | null;
  kind: "model" | "execution" | "external";
  model: string | null;
  provider: string | null;
  channel: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number;
  durationMs: number | null;
  createdAt: string;
}

export interface ConnectionSummary {
  id: string;
  kind: "provider" | "web-search" | "secret-ref" | "mcp" | "http";
  nativeId: string;
  name: string;
  status: "available" | "unavailable" | "needs_auth" | "error" | "disabled";
  credentialVersion: number;
  projectId: string | null;
  environmentId: string | null;
  health: { status: string; checkedAt: string | null; lastErrorCode: string | null };
}

export interface ConnectionDependencies {
  agents: Array<{ id: string; name: string }>;
  deployments: Array<{ id: string; name: string; agentId: string }>;
  tools: Array<{ id: string; name: string }>;
}

export interface ConnectionDetail extends ConnectionSummary {
  detail: Record<string, unknown>;
  dependencies: ConnectionDependencies;
}

export interface HttpConnection {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  name: string;
  baseUrl: string;
  healthPath: string;
  hasAuth: boolean;
  status: string;
  lastHealthAt: string | null;
  lastErrorCode: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface McpDiscoverySnapshot {
  id: string;
  connectionId: string;
  digest: string;
  status: "staged" | "accepted" | "rejected" | "superseded";
  tools: Array<Record<string, unknown>>;
  diff: {
    added: Array<{ name: string; digest: string; effect: string }>;
    changed: Array<{ name: string; digest: string; previousDigest?: string; effect: string; incompatible?: boolean }>;
    removed: Array<{ name: string; digest: string; effect: string }>;
    unchanged: string[];
    affectedDeployments: Array<{ deploymentId: string; deploymentName: string; agentId: string; agentName: string }>;
  };
  createdBy: string | null;
  acceptedBy: string | null;
  acceptedAt: string | null;
  acceptedNames: string[] | null;
  createdAt: string;
}

export interface McpDiscoveryState {
  accepted: McpDiscoverySnapshot | null;
  pending: McpDiscoverySnapshot | null;
  diff: McpDiscoverySnapshot["diff"] | null;
  affectedDeployments: McpDiscoverySnapshot["diff"]["affectedDeployments"];
}

export interface McpCatalogueEntry {
  id: string;
  name: string;
  description: string;
  category: string;
  serverUrl: string;
  auth: "oauth" | "none";
  registration: "auto" | "pre_registered";
  scopes?: string[];
  docsUrl?: string;
  risk: "low" | "medium" | "high";
  requiresSetup: boolean;
  setupNote?: string;
  icon: { text: string; color: string };
  oauthApp?: McpOAuthAppStatus | null;
  connection?: McpConnection | null;
  [key: string]: unknown;
}

export interface McpConnectionInput {
  name: string;
  serverUrl: string;
  authType: "none" | "bearer" | "oauth";
  description?: string;
  iconData?: string;
  transport?: "streamable_http" | "sse";
  catalogueId?: string;
  scope?: string;
  headers?: Record<string, string>;
  token?: string;
  requiresApproval?: boolean;
  includeTools?: string[];
}

export interface McpOAuthAppStatus {
  family: string;
  name: string;
  description: string;
  setupNote: string;
  docsUrl: string;
  scopes: string[];
  providers: Array<{ id: string; name: string }>;
  configured: boolean;
  source: "workspace" | "deployment" | "none";
  workspaceConfigured: boolean;
  deploymentConfigured: boolean;
  callbackUrl: string;
}

export interface McpOAuthAppAdmin extends McpOAuthAppStatus {
  clientId: string | null;
}

export interface KnowledgeDocument {
  id: string;
  kb_id: string;
  filename: string;
  mime_type: string;
  current_version: number;
  status: string;
  expires_at?: string | null;
  [key: string]: unknown;
}

export interface KnowledgeJob {
  id: string;
  type: string;
  status: string;
  progress?: number;
  stage?: string | null;
  error?: string | null;
  [key: string]: unknown;
}

export interface KnowledgeCitation {
  id: string;
  source: string;
  title?: string;
  uri?: string;
  page?: number;
  section?: string;
  score?: number;
}

export interface KnowledgeSearchResult {
  snippets: Array<{
    id: string;
    source: string;
    title?: string;
    uri?: string;
    content: string;
    score?: number;
    metadata?: Record<string, unknown>;
  }>;
  citations: KnowledgeCitation[];
  provenance?: Array<Record<string, unknown>>;
  noEvidence: boolean;
  latencyMs: number;
  cacheHit: boolean;
  candidates: number;
  diagnostics?: Record<string, unknown>;
}

export interface ActivityEvent {
  id: string;
  kind: string;
  type: string;
  summary: string;
  visibility: "user" | "internal";
  runId?: string;
  parentRunId?: string;
  sessionId?: string;
  agentId?: string;
  attempt?: number;
  data?: Record<string, unknown>;
  createdAt: string;
}

export type ChannelKind = "website" | "whatsapp" | "facebook" | "instagram" | "telegram";

export type ImplementedChannelKind = "website" | "whatsapp" | "facebook" | "instagram" | "telegram";

export type MessagingChannelKind = "whatsapp" | "facebook" | "instagram" | "telegram";

export type ChannelMessagingRouting =
  | { kind: "whatsapp"; phoneNumberId: string; apiVersion?: string }
  | { kind: "facebook"; pageId: string; mode?: "meta"; apiVersion?: string }
  | {
      kind: "instagram";
      accountId: string;
      mode?: "meta" | "instagram_login";
      pageId?: string;
      apiVersion?: string;
    }
  | { kind: "telegram"; botId: string };

export interface MessagingCredentialField {
  key: string;
  label: string;
  required: boolean;
  secret: boolean;
  aliases?: string[];
}

export type ChannelStatus = "active" | "paused";

export type ChannelReadinessReason =
  | "AGENT_NOT_DEPLOYED"
  | "CHANNEL_PAUSED"
  | "MISSING_CREDENTIALS"
  | "MISSING_ORIGINS"
  | "PUBLIC_URL_UNSET";

export interface ChannelFieldError {
  fieldPath: string;
  message: string;
}

export interface WebsiteAppearance {
  accent: string;
  title: string;
  subtitle: string;
  theme: "light" | "dark";
  greeting: string;
  launcherLabel: string;
  position: "bottom-right" | "bottom-left";
  quickReplies: string[];
  avatarUrl: string;
  launcherSize: number;
  windowWidth: number;
  windowHeight: number;
  borderRadius: number;
  launcherOffset: number;
  showBranding: boolean;
}

export type WebsiteAppearancePatch = Partial<WebsiteAppearance>;

export interface ChannelUsageLimits {
  requestsPerMinutePerIp: number;
  requestsPerMinutePerKey: number;
  maxVisitorMessagesPerConversation: number;
  maxMessageChars: number;
  maxConcurrentRuns: number;
  monthlySpendCapUsd: number | null;
}

export type ChannelUsageLimitsPatch = Partial<ChannelUsageLimits>;

export interface ChannelUsageLimitBound {
  min: number;
  max: number;
  default: number | null;
  nullable?: boolean;
}

export interface ChannelReadiness {
  ready: boolean;
  reason: ChannelReadinessReason | null;
  credentialsConfigured: boolean;
  lastEventAt: string | null;
}

export interface ChannelConfig {
  appearance?: WebsiteAppearance;
  allowedOrigins: string[];
  limits: ChannelUsageLimits;
  routing?: ChannelMessagingRouting;
}

export interface ChannelCapabilities {
  inboundText: boolean;
  inboundAttachments: string[];
  outboundText: boolean;
  outboundAttachments: string[];
  receipts: string[];
  templates: boolean;
  callbacks: boolean;
}

export interface ChannelCatalogueEntry {
  kind: ImplementedChannelKind;
  name: string;
  label: string;
  description: string;
  implemented: true;
  setup: string;
  assetLabel: string;
  requiresCredentials: boolean;
  requiresOrigins: boolean;
  supportsAppearance: boolean;
  capabilities: ChannelCapabilities;
  restrictions: string[];
  configurableLimits: Record<keyof ChannelUsageLimits, ChannelUsageLimitBound>;
  credentialFields: MessagingCredentialField[];
  requiresRouting: boolean;
}

export interface ChannelCatalogue {
  kinds: ChannelCatalogueEntry[];
  defaultWebsiteAppearance: WebsiteAppearance;
  defaultAppearance: WebsiteAppearance;
  defaultLimits: ChannelUsageLimits;
  limits: {
    defaults: ChannelUsageLimits;
    bounds: Record<keyof ChannelUsageLimits, ChannelUsageLimitBound>;
  };
  allowedOrigins: {
    max: number;
    exactOnly: true;
    schemes: string[];
  };
}

export interface AgentChannel {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  agentId: string;
  kind: ChannelKind;
  name: string;
  status: ChannelStatus;
  publicKey: string;
  revision: number;
  config: ChannelConfig;
  credentialsConfigured: boolean;
  webhookSecretConfigured: boolean;
  credentialHints: Record<string, string>;
  lastEventAt: string | null;
  readiness: ChannelReadiness;
  scriptUrl?: string;
  embedSnippet?: string;
  webhookUrl?: string;
  webhookVerifyToken?: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ChannelConfigInput {
  appearance?: WebsiteAppearancePatch;
  allowedOrigins?: string[];
  limits?: ChannelUsageLimitsPatch;
  routing?: ChannelMessagingRouting;
}

export interface CreateAgentChannelInput {
  kind: ChannelKind;
  name?: string;
  status?: ChannelStatus;
  config?: ChannelConfigInput;
  appearance?: WebsiteAppearancePatch;
  allowedOrigins?: string[];
  limits?: ChannelUsageLimitsPatch;
  routing?: ChannelMessagingRouting;
  credentials?: Record<string, string>;
}

export interface UpdateChannelInput {
  name?: string;
  status?: ChannelStatus;
  config?: ChannelConfigInput;
  appearance?: WebsiteAppearancePatch;
  allowedOrigins?: string[];
  limits?: ChannelUsageLimitsPatch;
  routing?: ChannelMessagingRouting;
  credentials?: Record<string, string | null> | null;
  rotateWebhookSecret?: boolean;
  revision?: number;
  expectedRevision?: number;
}

export interface RotateChannelWebhookSecretResponse {
  channel: AgentChannel;
  webhookVerifyToken: string;
}

export interface CreateAgentChannelResponse {
  channel: AgentChannel;
  webhookVerifyToken?: string;
}

export interface DeleteChannelResponse {
  id: string;
  deleted: true;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function agentServerError(status: number, payload: unknown, message = `agent server ${status}`): AgentServerError {
  const error = new Error(message) as AgentServerError;
  error.status = status;
  error.body = payload;
  if (typeof payload === "object" && payload && "error" in payload) {
    const detail = (payload as { error?: Record<string, unknown> }).error;
    if (typeof detail?.code === "string") error.code = detail.code;
    if (typeof detail?.requestId === "string") error.requestId = detail.requestId;
    if (typeof detail?.fieldPath === "string") error.fieldPath = detail.fieldPath;
    if (detail && "details" in detail) error.details = detail.details;
    if (typeof detail?.retryable === "boolean") error.retryable = detail.retryable;
    const fieldErrors = detail?.fieldErrors ??
      (typeof detail?.details === "object" && detail.details && "fieldErrors" in detail.details
        ? (detail.details as { fieldErrors?: unknown }).fieldErrors
        : undefined);
    if (Array.isArray(fieldErrors)) {
      error.fieldErrors = fieldErrors
        .filter(
          (entry): entry is { fieldPath: string; message: string } =>
            typeof entry === "object" &&
            entry !== null &&
            typeof (entry as { fieldPath?: unknown }).fieldPath === "string" &&
            typeof (entry as { message?: unknown }).message === "string",
        )
        .map((entry) => ({ fieldPath: entry.fieldPath, message: entry.message }));
      if (!error.fieldPath && error.fieldErrors?.[0]) {
        error.fieldPath = error.fieldErrors[0].fieldPath;
      }
    }
  }
  return error;
}

export class AgentServerClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly tokenProvider?: () => string | Promise<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(options: AgentServerClientOptions) {
    if (typeof window !== "undefined" && !options.allowBrowser) {
      throw new Error("AgentServerClient is server-only; use the UI/BFF for browser access");
    }
    if (!options.apiKey && !options.tokenProvider) {
      throw new Error("AgentServerClient requires apiKey or tokenProvider");
    }
    const parsed = new URL(options.baseUrl);
    if (
      parsed.protocol !== "https:" &&
      !LOCAL_HOSTS.has(parsed.hostname) &&
      !options.allowInsecureHttp
    ) {
      throw new Error("AgentServerClient requires HTTPS outside localhost");
    }
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.apiKey = options.apiKey;
    this.tokenProvider = options.tokenProvider;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 0;
  }

  private async authorization(): Promise<string> {
    const token = this.tokenProvider ? await this.tokenProvider() : this.apiKey!;
    if (!token) throw new Error("AgentServerClient token provider returned an empty token");
    return `Bearer ${token}`;
  }

  private scopeHeaders(scope: ScopeOptions = {}): Record<string, string> | undefined {
    const headers: Record<string, string> = {};
    if (scope.projectId) headers["x-project-id"] = scope.projectId;
    if (scope.environmentId) headers["x-environment-id"] = scope.environmentId;
    if (scope.workspaceTenantId) headers["x-workspace-tenant-id"] = scope.workspaceTenantId;
    return Object.keys(headers).length ? headers : undefined;
  }

  private async requestNdjson(
    path: string,
    options: RequestOptions = {},
  ): Promise<{ ndjson: string; records: AtifV2Record[] }> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error("request timeout")),
      options.timeoutMs ?? this.timeoutMs,
    );
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "GET",
        headers: {
          authorization: await this.authorization(),
          accept: "application/x-ndjson",
          ...(options.headers ?? {}),
        },
        signal,
      });
      const text = await response.text();
      if (!response.ok) {
        let payload: unknown = null;
        try {
          payload = JSON.parse(text);
        } catch {
          payload = null;
        }
        throw agentServerError(response.status, payload);
      }
      const records = text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as AtifV2Record);
      return { ndjson: text, records };
    } finally {
      clearTimeout(timeout);
    }
  }

  private async request<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
    const attempts = Math.max(0, options.maxRetries ?? this.maxRetries);
    let lastError: unknown;
    for (let attempt = 0; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(new Error("request timeout")),
        options.timeoutMs ?? this.timeoutMs,
      );
      const signal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
      try {
        const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers: {
            authorization: await this.authorization(),
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
            ...(options.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : {}),
            ...(options.headers ?? {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal,
        });
        const payload = await response.json().catch(() => null);
        if (response.ok) return payload as T;
        const error = agentServerError(response.status, payload);
        lastError = error;
        const retryable =
          (method === "GET" || method === "HEAD") &&
          (response.status === 429 || response.status >= 500);
        if (!retryable || attempt === attempts) throw error;
        const retryAfter = Number(response.headers.get("retry-after") ?? 0);
        await new Promise((resolve) => setTimeout(resolve, retryAfter > 0 ? retryAfter * 1000 : 250 * (attempt + 1)));
      } catch (error) {
        lastError = error;
        if (options.signal?.aborted || attempt === attempts) throw error;
      } finally {
        clearTimeout(timeout);
      }
    }
    throw lastError instanceof Error ? lastError : new Error("agent server request failed");
  }

  listAgents(options: ScopeOptions & { limit?: number; cursor?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    return this.request<{ agents: Agent[]; nextCursor?: string }>(
      "GET",
      `/v1/agents${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getAuthMe() {
    return this.request<{
      tenantId: string;
      principalId: string;
      role: "admin" | "user";
      grants: string[];
      serverVersion: string;
      defaultScope?: {
        projectId: string;
        environmentId: string;
        projectName: string;
        environmentName: string;
        isProduction: boolean;
      };
    }>("GET", "/v1/auth/me");
  }

  getCapabilities() {
    return this.request<CapabilityDiscovery>("GET", "/v1/capabilities");
  }

  previewAccess(
    input: {
      toolName: string;
      tool?: Record<string, unknown>;
      arguments?: Record<string, unknown>;
      agentId?: string;
      sessionId?: string;
      deploymentId?: string;
      delegation?: {
        mode?: "assistant" | "supervised" | "autonomous";
        expiresAt?: string;
        maxSpendUsd?: number;
        maxActions?: number;
        stopConditions?: string[];
      };
      activeStopConditions?: string[];
    } & ScopeOptions,
  ) {
    return this.request<{
      decision: "allow" | "ask" | "deny";
      reasonCode: string;
      reason: string;
      risk: string;
      hardDeny: boolean;
      matchedRuleId?: string;
      delegationMode?: string;
    }>("POST", "/v1/access/preview", input, { headers: this.scopeHeaders(input) });
  }

  validateApplication(manifest: Record<string, unknown>, scope: ScopeOptions = {}) {
    return this.request<{
      valid: boolean;
      digest?: string;
      errors: Array<{ path: string; code: string; message: string }>;
    }>("POST", "/v1/applications/validate", { manifest }, { headers: this.scopeHeaders(scope) });
  }

  registerApplication(
    manifest: Record<string, unknown>,
    options: RequestOptions & ScopeOptions = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ...requestOptions } = options;
    return this.request<{ application: Application; deduplicated?: boolean }>(
      "POST",
      "/v1/applications",
      { manifest },
      {
        ...requestOptions,
        headers: {
          ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
          ...(requestOptions.headers ?? {}),
        },
      },
    );
  }

  listApplications(options: ScopeOptions & { limit?: number; cursor?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ applications: Application[]; nextCursor?: string }>(
      "GET",
      `/v1/applications${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getApplication(id: string, scope: ScopeOptions = {}) {
    return this.request<{ application: Application }>(
      "GET",
      `/v1/applications/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  disableApplication(id: string, options: RequestOptions & { revision?: number } = {}) {
    const { revision, ...requestOptions } = options;
    return this.request<{ application: Application }>(
      "POST",
      `/v1/applications/${encodeURIComponent(id)}/disable`,
      revision !== undefined ? { revision } : {},
      requestOptions,
    );
  }

  validateIntegrationPackage(pkg: Record<string, unknown>) {
    return this.request<{
      valid: boolean;
      digest?: string;
      package?: Record<string, unknown>;
      errors: IntegrationPackageIssue[];
    }>("POST", "/v1/integration-packages/validate", { package: pkg });
  }

  exportIntegrationPackage(
    input: {
      applicationId: string;
      workflowId?: string;
      workflowRevision?: number;
      agentIds?: string[];
      setupInstructions?: string;
    },
    scope: ScopeOptions = {},
  ) {
    return this.request<ExportedIntegrationPackage>("POST", "/v1/integration-packages/export", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  previewIntegrationPackage(pkg: Record<string, unknown>, scope: ScopeOptions = {}) {
    return this.request<IntegrationPackagePreview>("POST", "/v1/integration-packages/preview", { package: pkg }, {
      headers: this.scopeHeaders(scope),
    });
  }

  installIntegrationPackage(
    input: {
      package: Record<string, unknown>;
      connections?: Record<string, string | { connectionId: string }>;
      acceptedTools?: string[];
      acceptedPermissions?: string[];
      previewDigest?: string;
    },
    scope: ScopeOptions = {},
  ) {
    return this.request<IntegrationPackageInstall>("POST", "/v1/integration-packages/install", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  listIntegrationPackageInstalls(options: ScopeOptions & { limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    return this.request<{ installs: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/integration-packages/installs${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  listProviderConnections() {
    return this.request<{
      connections: ProviderConnection[];
      default: ProviderDefaultBinding | null;
      canManage: boolean;
      version: number;
    }>("GET", "/v1/provider-connections");
  }

  createProviderConnection(
    input: {
      name: string;
      presetId: string;
      baseUrl?: string;
      apiKey?: string;
      secretRefId?: string;
      settings?: Record<string, string>;
      model?: string;
      setDefault?: boolean;
    },
    options: RequestOptions = {},
  ) {
    return this.request<{ connection: ProviderConnection; default: ProviderDefaultBinding | null }>(
      "POST",
      "/v1/provider-connections",
      input,
      options,
    );
  }

  getProviderConnection(id: string) {
    return this.request<{
      connection: ProviderConnection;
      defaultBinding: ProviderDefaultBinding | null;
      canManage: boolean;
      dependencies?: ProviderConnectionDependencies;
    }>("GET", `/v1/provider-connections/${encodeURIComponent(id)}`);
  }

  updateProviderConnection(
    id: string,
    input: {
      name?: string;
      presetId?: string;
      baseUrl?: string;
      apiKey?: string;
      secretRefId?: string;
      settings?: Record<string, string>;
      version?: number;
    },
  ) {
    return this.request<{ connection: ProviderConnection }>(
      "PATCH",
      `/v1/provider-connections/${encodeURIComponent(id)}`,
      input,
    );
  }

  rotateProviderConnectionKey(
    id: string,
    input: { apiKey?: string; secretRefId?: string; version?: number },
  ) {
    return this.request<{ connection: ProviderConnection; previousCredentialVersion: number }>(
      "POST",
      `/v1/provider-connections/${encodeURIComponent(id)}/rotate-key`,
      input,
    );
  }

  disableProviderConnection(id: string, options: { version?: number } = {}) {
    return this.request<{ connection: ProviderConnection; dependencies: ProviderConnectionDependencies }>(
      "POST",
      `/v1/provider-connections/${encodeURIComponent(id)}/disable`,
      options.version !== undefined ? { version: options.version } : {},
    );
  }

  enableProviderConnection(id: string, options: { version?: number } = {}) {
    return this.request<{ connection: ProviderConnection }>(
      "POST",
      `/v1/provider-connections/${encodeURIComponent(id)}/enable`,
      options.version !== undefined ? { version: options.version } : {},
    );
  }

  deleteProviderConnection(id: string) {
    return this.request<{ deleted: true; id: string }>(
      "DELETE",
      `/v1/provider-connections/${encodeURIComponent(id)}`,
    );
  }

  getProviderConnectionDependencies(id: string) {
    return this.request<ProviderConnectionDependencies>(
      "GET",
      `/v1/provider-connections/${encodeURIComponent(id)}/dependencies`,
    );
  }

  testProviderConnection(
    input: {
      connectionId?: string;
      presetId?: string;
      baseUrl?: string;
      apiKey?: string;
      secretRefId?: string;
      settings?: Record<string, string>;
    },
    options: RequestOptions = {},
  ) {
    return this.request<ProviderConnectionTestResult>(
      "POST",
      "/v1/provider-connections/test",
      input,
      options,
    );
  }

  retestProviderConnection(id: string) {
    return this.request<ProviderConnectionTestResult>(
      "POST",
      `/v1/provider-connections/${encodeURIComponent(id)}/test`,
      {},
    );
  }

  listProviderConnectionModels(
    id: string,
    options: { refresh?: boolean; limit?: number; cursor?: string } = {},
  ) {
    const query = new URLSearchParams();
    if (options.refresh) query.set("refresh", "true");
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    return this.request<ProviderConnectionModelsPage>(
      "GET",
      `/v1/provider-connections/${encodeURIComponent(id)}/models${query.size ? `?${query}` : ""}`,
    );
  }

  getDefaultProviderBinding() {
    return this.request<{ default: ProviderDefaultBinding | null }>(
      "GET",
      "/v1/provider-connections/default",
    );
  }

  setDefaultProviderBinding(connectionId: string, model: string) {
    return this.request<{ default: ProviderDefaultBinding }>(
      "PUT",
      "/v1/provider-connections/default",
      { connectionId, model },
    );
  }

  listConnections(options: ScopeOptions & { kind?: string; limit?: number; cursor?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.kind) query.set("kind", options.kind);
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ connections: ConnectionSummary[]; nextCursor?: string }>(
      "GET",
      `/v1/connections${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getConnection(id: string, scope: ScopeOptions = {}) {
    return this.request<{ connection: ConnectionDetail }>(
      "GET",
      `/v1/connections/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getConnectionDependencies(id: string, scope: ScopeOptions = {}) {
    return this.request<{ dependencies: ConnectionDependencies }>(
      "GET",
      `/v1/connections/${encodeURIComponent(id)}/dependencies`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  rotateConnection(
    id: string,
    input: {
      expectedVersion: number;
      apiKey?: string;
      token?: string;
      secretRefId?: string;
      reference?: string;
      provider?: string;
      baseUrl?: string;
    },
  ) {
    return this.request<{ rotationId: string; credentialVersion: number }>(
      "POST",
      `/v1/connections/${encodeURIComponent(id)}/rotate`,
      input,
    );
  }

  revokeConnection(id: string, input: { reason?: string } = {}) {
    return this.request<{ revoked: true }>("POST", `/v1/connections/${encodeURIComponent(id)}/revoke`, input);
  }

  listConnectionRotations(id: string) {
    return this.request<{
      rotations: Array<{
        id: string;
        kind: string;
        nativeId: string;
        status: "staged" | "succeeded" | "failed" | "superseded";
        credentialVersion: number;
        createdAt: string;
        completedAt: string | null;
      }>;
    }>("GET", `/v1/connections/${encodeURIComponent(id)}/rotations`);
  }

  testConnection(id: string) {
    return this.request<{ result: { ok: boolean; status: string; latencyMs: number; message: string } }>(
      "POST",
      `/v1/connections/${encodeURIComponent(id)}/test`,
      {},
    );
  }

  createHttpConnection(
    input: { name: string; baseUrl: string; healthPath?: string; secretRefId?: string },
    options: RequestOptions & ScopeOptions = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ...requestOptions } = options;
    return this.request<{ connection: HttpConnection }>("POST", "/v1/http-connections", input, {
      ...requestOptions,
      headers: {
        ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
        ...(requestOptions.headers ?? {}),
      },
    });
  }

  listHttpConnections(options: ScopeOptions & { limit?: number; cursor?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ connections: HttpConnection[]; nextCursor?: string }>(
      "GET",
      `/v1/http-connections${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getHttpConnection(id: string, scope: ScopeOptions = {}) {
    return this.request<{ connection: HttpConnection }>(
      "GET",
      `/v1/http-connections/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  updateHttpConnection(
    id: string,
    input: { name?: string; baseUrl?: string; healthPath?: string; secretRefId?: string | null; revision?: number },
    options: RequestOptions & { ifMatch?: number | string } = {},
  ) {
    const { ifMatch, ...requestOptions } = options;
    return this.request<{ connection: HttpConnection }>(
      "PATCH",
      `/v1/http-connections/${encodeURIComponent(id)}`,
      input,
      {
        ...requestOptions,
        ...(ifMatch !== undefined
          ? { headers: { "if-match": String(ifMatch), ...(requestOptions.headers ?? {}) } }
          : {}),
      },
    );
  }

  deleteHttpConnection(id: string) {
    return this.request<{ deleted: boolean; disabled: boolean; references: number }>(
      "DELETE",
      `/v1/http-connections/${encodeURIComponent(id)}`,
    );
  }

  getChannelCatalogue(scope: ScopeOptions = {}) {
    return this.request<ChannelCatalogue>(
      "GET",
      "/v1/channels/catalogue",
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  listAgentChannels(agentId: string, scope: ScopeOptions = {}) {
    return this.request<{ channels: AgentChannel[] }>(
      "GET",
      `/v1/agents/${encodeURIComponent(agentId)}/channels`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  createAgentChannel(
    agentId: string,
    input: CreateAgentChannelInput,
    options: RequestOptions & ScopeOptions = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ...requestOptions } = options;
    const headers = {
      ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
      ...(requestOptions.headers ?? {}),
    };
    return this.request<CreateAgentChannelResponse>(
      "POST",
      `/v1/agents/${encodeURIComponent(agentId)}/channels`,
      input,
      {
        ...requestOptions,
        ...(Object.keys(headers).length ? { headers } : {}),
      },
    );
  }

  getChannel(channelId: string, scope: ScopeOptions = {}) {
    return this.request<{ channel: AgentChannel }>(
      "GET",
      `/v1/channels/${encodeURIComponent(channelId)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  updateChannel(
    channelId: string,
    input: UpdateChannelInput,
    options: RequestOptions & ScopeOptions & { ifMatch?: number | string } = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ifMatch, ...requestOptions } = options;
    const headers = {
      ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
      ...(ifMatch !== undefined ? { "if-match": String(ifMatch) } : {}),
      ...(requestOptions.headers ?? {}),
    };
    return this.request<{ channel: AgentChannel }>(
      "PATCH",
      `/v1/channels/${encodeURIComponent(channelId)}`,
      input,
      {
        ...requestOptions,
        ...(Object.keys(headers).length ? { headers } : {}),
      },
    );
  }

  deleteChannel(
    channelId: string,
    options: RequestOptions & ScopeOptions = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ...requestOptions } = options;
    const headers = {
      ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
      ...(requestOptions.headers ?? {}),
    };
    return this.request<DeleteChannelResponse>(
      "DELETE",
      `/v1/channels/${encodeURIComponent(channelId)}`,
      undefined,
      {
        ...requestOptions,
        ...(Object.keys(headers).length ? { headers } : {}),
      },
    );
  }

  rotateChannelWebhookSecret(
    channelId: string,
    input: { revision?: number; expectedRevision?: number } = {},
    options: RequestOptions & ScopeOptions & { ifMatch?: number | string } = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ifMatch, ...requestOptions } = options;
    const headers = {
      ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
      ...(ifMatch !== undefined ? { "if-match": String(ifMatch) } : {}),
      ...(requestOptions.headers ?? {}),
    };
    return this.request<RotateChannelWebhookSecretResponse>(
      "POST",
      `/v1/channels/${encodeURIComponent(channelId)}/rotate-webhook-secret`,
      input,
      {
        ...requestOptions,
        ...(Object.keys(headers).length ? { headers } : {}),
      },
    );
  }

  getReadiness(scope: ScopeOptions = {}) {
    return this.request<{
      ready: boolean;
      scope: {
        tenantId: string;
        projectId: string;
        projectName: string;
        environmentId: string;
        environmentName: string;
        isDefaultProject: boolean;
        isDefaultEnvironment: boolean;
        isProduction: boolean;
        access: "member" | "operator-grant";
      };
      identity: { tenantId: string; principalId: string; role: "admin" | "user"; canManage: boolean };
      execution: {
        mode: string;
        enabledModes: string[];
        engineConfigured: boolean;
        queueConfigured: boolean;
      };
      counts: { agents: number; deployedAgents: number; tools: number; sessions: number };
      setup: { complete: boolean; items: Array<{ id: string; label: string; done: boolean }> };
      capabilities: { resourceKinds: string[] };
    }>("GET", "/v1/readiness", undefined, { headers: this.scopeHeaders(scope) });
  }

  listProjects(options: { limit?: number; cursor?: string; workspaceTenantId?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ projects: Project[]; nextCursor?: string }>(
      "GET",
      `/v1/projects${query.size ? `?${query}` : ""}`,
    );
  }

  createProject(input: { name: string; description?: string }, options: RequestOptions = {}) {
    return this.request<{ project: Project }>("POST", "/v1/projects", input, options);
  }

  getProject(id: string) {
    return this.request<{ project: Project }>("GET", `/v1/projects/${encodeURIComponent(id)}`);
  }

  deleteProject(
    id: string,
    input: { reassignTo?: string; ungroup?: boolean } = {},
    options: RequestOptions = {},
  ) {
    return this.request<{
      deleted: boolean;
      archived: boolean;
      projectId: string;
      reassignedAgents: number;
      reassignTo: string | null;
      ungrouped: boolean;
    }>("DELETE", `/v1/projects/${encodeURIComponent(id)}`, input, options);
  }

  updateProject(
    id: string,
    input: { name?: string; description?: string | null; revision?: number },
    options: RequestOptions & { ifMatch?: number | string } = {},
  ) {
    const { ifMatch, ...requestOptions } = options;
    return this.request<{ project: Project }>(
      "PATCH",
      `/v1/projects/${encodeURIComponent(id)}`,
      input,
      {
        ...requestOptions,
        ...(ifMatch !== undefined ? { headers: { "if-match": String(ifMatch), ...(requestOptions.headers ?? {}) } } : {}),
      },
    );
  }

  listEnvironments(options: { limit?: number; cursor?: string; projectId?: string; workspaceTenantId?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ environments: Environment[]; nextCursor?: string }>(
      "GET",
      `/v1/environments${query.size ? `?${query}` : ""}`,
    );
  }

  createEnvironment(
    input: { name: string; projectId?: string; description?: string; isProduction?: boolean },
    options: RequestOptions = {},
  ) {
    return this.request<{ environment: Environment }>("POST", "/v1/environments", input, options);
  }

  getEnvironment(id: string) {
    return this.request<{ environment: Environment; project?: Record<string, unknown> }>(
      "GET",
      `/v1/environments/${encodeURIComponent(id)}`,
    );
  }

  updateEnvironment(
    id: string,
    input: { name?: string; description?: string | null; isProduction?: boolean; revision?: number },
    options: RequestOptions & { ifMatch?: number | string } = {},
  ) {
    const { ifMatch, ...requestOptions } = options;
    return this.request<{ environment: Environment }>(
      "PATCH",
      `/v1/environments/${encodeURIComponent(id)}`,
      input,
      {
        ...requestOptions,
        ...(ifMatch !== undefined ? { headers: { "if-match": String(ifMatch), ...(requestOptions.headers ?? {}) } } : {}),
      },
    );
  }

  listOperatorGrants(options: {
    limit?: number;
    cursor?: string;
    workspaceTenantId?: string;
    operatorTenantId?: string;
    includeRevoked?: boolean;
  } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    if (options.operatorTenantId) query.set("operatorTenantId", options.operatorTenantId);
    if (options.includeRevoked) query.set("includeRevoked", "true");
    return this.request<{ operatorGrants: OperatorGrant[]; nextCursor?: string }>(
      "GET",
      `/v1/operator-grants${query.size ? `?${query}` : ""}`,
    );
  }

  createOperatorGrant(
    input: {
      operatorTenantId: string;
      projectId?: string;
      environmentId?: string;
      grants: string[];
      reason?: string;
      expiresAt?: string;
    },
    options: RequestOptions = {},
  ) {
    return this.request<{ grant: OperatorGrant }>("POST", "/v1/operator-grants", input, options);
  }

  revokeOperatorGrant(
    id: string,
    options: RequestOptions & { revision?: number } = {},
  ) {
    const { revision, ...requestOptions } = options;
    return this.request<{ grant: OperatorGrant }>(
      "POST",
      `/v1/operator-grants/${encodeURIComponent(id)}/revoke`,
      revision !== undefined ? { revision } : {},
      requestOptions,
    );
  }

  listTemplateReferences(options: { limit?: number; cursor?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    return this.request<{ templateReferences: TemplateReference[]; nextCursor?: string }>(
      "GET",
      `/v1/template-references${query.size ? `?${query}` : ""}`,
    );
  }

  createTemplateReference(
    input: { sourceAgentId: string; targetTenantId: string; targetProjectId?: string },
    options: RequestOptions = {},
  ) {
    return this.request<{ templateReference: TemplateReference }>(
      "POST",
      "/v1/template-references",
      input,
      options,
    );
  }

  getTemplateReference(id: string) {
    return this.request<{ templateReference: TemplateReference; template?: Record<string, unknown> }>(
      "GET",
      `/v1/template-references/${encodeURIComponent(id)}`,
    );
  }

  revokeTemplateReference(
    id: string,
    options: RequestOptions & { revision?: number } = {},
  ) {
    const { revision, ...requestOptions } = options;
    return this.request<{ templateReference: TemplateReference }>(
      "POST",
      `/v1/template-references/${encodeURIComponent(id)}/revoke`,
      revision !== undefined ? { revision } : {},
      requestOptions,
    );
  }

  getTool(id: string) {
    return this.request<{ tool: Record<string, unknown>; versions: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/tools/${encodeURIComponent(id)}`,
    );
  }

  createTool(input: {
    name: string;
    kind: string;
    inputSchema: Record<string, unknown>;
    config?: Record<string, unknown>;
    connectionId?: string;
    outputSchema?: Record<string, unknown>;
    risk?: string;
    retry?: Record<string, unknown>;
    url?: string;
    allowedHosts?: string[];
    idempotencyHeader?: string;
  }) {
    return this.request<{
      id: string;
      versionId: string;
      name: string;
      kind: string;
      version: number;
      httpConnectionId: string | null;
      projectId?: string;
      environmentId?: string;
    }>("POST", "/v1/tools", input);
  }

  createToolVersion(
    id: string,
    input: {
      schema: Record<string, unknown>;
      config?: Record<string, unknown>;
      connectionId?: string;
      outputSchema?: Record<string, unknown>;
      risk?: string;
      retry?: Record<string, unknown>;
      url?: string;
      allowedHosts?: string[];
      idempotencyHeader?: string;
    },
  ) {
    return this.request<{ id: string; toolId: string; version: number }>(
      "POST",
      `/v1/tools/${encodeURIComponent(id)}/versions`,
      input,
    );
  }

  listApiKeys() {
    return this.request<{ keys: Array<Record<string, unknown>> }>("GET", "/v1/api-keys");
  }

  createApiKey(input: { label?: string; expiresAt?: string; principalId?: string; grants?: string[]; projectId?: string | null } = {}) {
    return this.request<{
      key: string;
      hash: string;
      label: string;
      principalId: string;
      projectId: string | null;
      grants: string[] | null;
      expiresAt: string | null;
    }>("POST", "/v1/api-keys", input);
  }

  previewApiKey(hash: string) {
    return this.request<{
      preview: {
        hashPrefix: string;
        label: string | null;
        principalId: string;
        role: string;
        grants: string[];
        grantsInherited: boolean;
        expiresAt: string | null;
        revoked: boolean;
        reach: {
          canReadAgents: boolean;
          canWriteAgents: boolean;
          canActivateDeployments: boolean;
          canMintEmbeddedSessions: boolean;
          canManageApiKeys: boolean;
          canReadAudit: boolean;
          canManageUsers: boolean;
        };
      };
    }>("GET", `/v1/api-keys/${encodeURIComponent(hash)}/preview`);
  }

  listPrincipals() {
    return this.request<{
      principals: Array<{ id: string; tenant_id: string; name: string; grants: string[]; role: string; created_at: string }>;
    }>("GET", "/v1/principals");
  }

  rotateApiKey(hash: string) {
    return this.request<{ key: string; hash: string; rotatedFrom: string; projectId: string | null; expiresAt: string | null }>(
      "POST",
      `/v1/api-keys/${encodeURIComponent(hash)}/rotate`,
      {},
    );
  }

  revokeApiKey(hash: string) {
    return this.request<{ revoked: boolean; hash: string }>(
      "DELETE",
      `/v1/api-keys/${encodeURIComponent(hash)}`,
    );
  }

  listSecretRefs() {
    return this.request<{ secretRefs: Array<Record<string, unknown>> }>("GET", "/v1/secret-refs");
  }

  createSecretRef(input: { name: string; provider: "env" | "file" | "vault"; reference: string }) {
    return this.request<{ id: string; name: string; provider: string }>("POST", "/v1/secret-refs", input);
  }

  listAudit(filters: { action?: string; resourceType?: string; principalId?: string; limit?: number; beforeId?: number } = {}) {
    const query = new URLSearchParams();
    if (filters.action) query.set("action", filters.action);
    if (filters.resourceType) query.set("resourceType", filters.resourceType);
    if (filters.principalId) query.set("principalId", filters.principalId);
    if (filters.limit) query.set("limit", String(filters.limit));
    if (filters.beforeId) query.set("beforeId", String(filters.beforeId));
    return this.request<{ entries: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/audit${query.size ? `?${query}` : ""}`,
    );
  }

  createKnowledgeBase(name: string, options: {
    description?: string;
    embeddingProvider?: string;
    embeddingModel?: string;
    embeddingDim?: number;
    chunkSize?: number;
    chunkOverlap?: number;
    retrievalDefaults?: Record<string, unknown>;
    citationMode?: "none" | "document" | "link" | "detailed";
    indexBackend?: "pgvector" | "qdrant";
    redactionConfig?: Record<string, unknown>;
  } = {}) {
    return this.request<{ knowledgeBase: KnowledgeBase }>("POST", "/v1/knowledge-bases", { name, ...options });
  }
  listKnowledgeBases() { return this.request<{ knowledgeBases: KnowledgeBase[] }>("GET", "/v1/knowledge-bases"); }
  ensureDefaultKnowledgeBase() { return this.request<{ knowledgeBase: KnowledgeBase }>("POST", "/v1/knowledge-bases/ensure-default", {}); }
  getKnowledgeBase(id: string) { return this.request<{ knowledgeBase: KnowledgeBase; stats: Record<string, unknown> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(id)}`); }
  updateKnowledgeBase(id: string, patch: Record<string, unknown>) { return this.request<{ knowledgeBase: KnowledgeBase }>("PATCH", `/v1/knowledge-bases/${encodeURIComponent(id)}`, patch); }
  deleteKnowledgeBase(id: string) { return this.request<{ deleted: boolean }>("DELETE", `/v1/knowledge-bases/${encodeURIComponent(id)}`); }

  listMcpCatalogue() { return this.request<{ entries: McpCatalogueEntry[] }>("GET", "/v1/mcp/catalogue"); }
  listMcpConnections() { return this.request<{ connections: McpConnection[] }>("GET", "/v1/mcp/connections"); }
  listMcpOAuthApps() { return this.request<{ apps: McpOAuthAppAdmin[] }>("GET", "/v1/mcp/oauth-apps"); }
  upsertMcpOAuthApp(provider: string, input: { clientId?: string; clientSecret?: string }) {
    return this.request<{ app: McpOAuthAppAdmin; clientIdChanged: boolean; secretChanged: boolean }>(
      "PUT",
      `/v1/mcp/oauth-apps/${encodeURIComponent(provider)}`,
      input,
    );
  }
  deleteMcpOAuthApp(provider: string) {
    return this.request<{ deleted: boolean; app: McpOAuthAppAdmin }>(
      "DELETE",
      `/v1/mcp/oauth-apps/${encodeURIComponent(provider)}`,
    );
  }
  createMcpConnection(input: McpConnectionInput) { return this.request<{ connection: McpConnection }>("POST", "/v1/mcp/connections", input); }
  getMcpConnection(id: string) { return this.request<{ connection: McpConnection }>("GET", `/v1/mcp/connections/${encodeURIComponent(id)}`); }
  updateMcpConnection(id: string, patch: Record<string, unknown>) { return this.request<{ connection: McpConnection }>("PATCH", `/v1/mcp/connections/${encodeURIComponent(id)}`, patch); }
  deleteMcpConnection(id: string) { return this.request<{ deleted: boolean; disabled: boolean; references: number }>("DELETE", `/v1/mcp/connections/${encodeURIComponent(id)}`); }
  discoverMcpConnection(id: string) { return this.request<{ connection: McpConnection; discovery?: McpDiscoveryState }>("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/discover`, {}); }
  getMcpDiscovery(id: string) { return this.request<{ discovery: McpDiscoveryState }>("GET", `/v1/mcp/connections/${encodeURIComponent(id)}/discovery`); }
  acceptMcpDiscovery(id: string, input: { snapshotId?: string; names?: string[] } = {}) {
    return this.request<{ discovery: McpDiscoverySnapshot; connection: McpConnection }>(
      "POST",
      `/v1/mcp/connections/${encodeURIComponent(id)}/discovery/accept`,
      input,
    );
  }
  rejectMcpDiscovery(id: string, input: { snapshotId?: string } = {}) {
    return this.request<{ discovery: McpDiscoverySnapshot }>(
      "POST",
      `/v1/mcp/connections/${encodeURIComponent(id)}/discovery/reject`,
      input,
    );
  }
  listMcpConnectionTools(id: string) { return this.request<{ tools: McpTool[] }>("GET", `/v1/mcp/connections/${encodeURIComponent(id)}/tools`); }
  startMcpOAuth(id: string) { return this.request<{ status: string; authorizationUrl?: string; connection: McpConnection }>("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/oauth/start`, {}); }
  disconnectMcpOAuth(id: string) { return this.request<{ connection: McpConnection }>("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/oauth/disconnect`, {}); }
  getMcpHealth() { return this.request<{ health: Record<string, unknown> }>("GET", "/v1/mcp/health"); }

  createKnowledgeUploadSession(kbId: string, input: {
    filename: string;
    mimeType: string;
    sizeBytes: number;
    documentId?: string;
    partsTotal?: number;
    checksum?: string;
    metadata?: Record<string, unknown>;
  }) {
    return this.request<{
      uploadSession: {
        id: string;
        uploadUrl?: string;
        parts: Array<{ partNumber: number; uploadUrl?: string }>;
        expiresAt: string;
      };
    }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions`, input);
  }
  async uploadKnowledgeBytes(kbId: string, sessionId: string, data: Uint8Array, partNumber = 1, options: RequestOptions = {}) {
    const path = `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(sessionId)}?part=${partNumber}`;
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "PUT",
      headers: {
        authorization: await this.authorization(),
        "content-type": "application/octet-stream",
        ...(options.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : {}),
      },
      body: new Uint8Array(data),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) throw new Error(`knowledge upload failed: HTTP ${response.status}`);
  }
  completeKnowledgeUpload(kbId: string, sessionId: string, body: { metadata?: Record<string, unknown>; checksum?: string } = {}, idempotencyKey?: string) {
    return this.request<{ document: KnowledgeDocument; job: KnowledgeJob; deduplicated: boolean }>(
      "POST",
      `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(sessionId)}/complete`,
      body,
      { ...(idempotencyKey ? { idempotencyKey } : {}) },
    );
  }
  cancelKnowledgeUpload(kbId: string, sessionId: string) { return this.request<{ cancelled: boolean }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(sessionId)}/cancel`, {}); }
  listKnowledgeDocuments(kbId: string, options: { limit?: number; cursor?: string; status?: string; q?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.status) query.set("status", options.status);
    if (options.q) query.set("q", options.q);
    return this.request<{ documents: KnowledgeDocument[]; nextCursor?: string }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents${query.size ? `?${query}` : ""}`);
  }
  getKnowledgeDocument(kbId: string, documentId: string) { return this.request<{ document: KnowledgeDocument; versions: Array<Record<string, unknown>> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(documentId)}`); }
  getKnowledgeDocumentChunks(kbId: string, documentId: string, options: { limit?: number; cursor?: number; includeParents?: boolean } = {}) {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor !== undefined) query.set("cursor", String(options.cursor));
    if (options.includeParents) query.set("includeParents", "true");
    return this.request<{ chunks: Array<Record<string, unknown>>; nextCursor?: number }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(documentId)}/chunks${query.size ? `?${query}` : ""}`);
  }
  deleteKnowledgeDocument(kbId: string, documentId: string) { return this.request<{ deleted: boolean }>("DELETE", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(documentId)}`); }
  updateKnowledgeDocumentAcl(kbId: string, documentId: string, acl: Record<string, unknown>) { return this.request<{ document: KnowledgeDocument }>("PATCH", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(documentId)}/acl`, { acl }); }
  setKnowledgeDocumentRetention(kbId: string, documentId: string, expiresAt: string | null) { return this.request<{ document: KnowledgeDocument }>("PATCH", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(documentId)}/retention`, { expiresAt }); }
  getKnowledgeCitationAccess(documentId: string) { return this.request<{ accessible: boolean; reason?: string; documentId: string; grant?: string }>("GET", `/v1/knowledge/citations/access?documentId=${encodeURIComponent(documentId)}`); }
  getKnowledgeUploadSession(kbId: string, sessionId: string) { return this.request<{ uploadSession: Record<string, unknown> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(sessionId)}`); }
  listKnowledgeRetrievalLogs(kbId: string, options: { limit?: number; cursor?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    return this.request<{ logs: Array<Record<string, unknown>>; nextCursor?: string }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/retrieval-logs${query.size ? `?${query}` : ""}`);
  }
  reindexKnowledgeDocument(kbId: string, documentId: string, idempotencyKey?: string) { return this.request<{ job: KnowledgeJob }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(documentId)}/reindex`, {}, { ...(idempotencyKey ? { idempotencyKey } : {}) }); }
  listKnowledgeJobs(kbId: string, options: { limit?: number; cursor?: string; status?: string; type?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.status) query.set("status", options.status);
    if (options.type) query.set("type", options.type);
    return this.request<{ jobs: KnowledgeJob[]; nextCursor?: string }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/jobs${query.size ? `?${query}` : ""}`);
  }
  cancelKnowledgeJob(kbId: string, jobId: string) { return this.request<{ cancelled: boolean }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/jobs/${encodeURIComponent(jobId)}/cancel`, {}); }
  compactKnowledgeBase(kbId: string) { return this.request<{ compacted: { staleChunks: number; orphanParents: number } }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/compact`, {}); }
  reembedKnowledgeBase(kbId: string, body: { embeddingModel?: string; embeddingProvider?: string; dimensions?: number } = {}, idempotencyKey?: string) { return this.request<{ job: KnowledgeJob }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/reembed`, body, { ...(idempotencyKey ? { idempotencyKey } : {}) }); }
  activateKnowledgeIndexVersion(kbId: string, version: number) { return this.request<{ knowledgeBase: KnowledgeBase }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/index-versions/${version}/activate`, {}); }
  searchKnowledge(kbId: string, query: string, options: Omit<Record<string, unknown>, "query"> = {}) { return this.request<KnowledgeSearchResult>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/search`, { query, ...options }); }
  retrieveKnowledge(kbId: string, query: string, options: Omit<Record<string, unknown>, "query"> = {}) { return this.request<{ snippets: KnowledgeSearchResult["snippets"]; citations: KnowledgeCitation[]; noEvidence: boolean; latencyMs: number }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/retrieve`, { query, ...options }); }
  getKnowledgeStats(kbId: string) { return this.request<{ stats: Record<string, unknown> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/stats`); }
  listKnowledgeEvents(kbId: string, options: { after?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.after) query.set("after", options.after);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    return this.request<{ events: Array<Record<string, unknown>> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/events${query.size ? `?${query}` : ""}`);
  }
  evaluateKnowledge(kbId: string, body: { name: string; dataset: Array<Record<string, unknown>>; gate?: Record<string, number>; topK?: number; rerank?: boolean; datasetVersion?: string }) { return this.request<{ evaluation: Record<string, unknown> }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/evaluate`, body); }
  listKnowledgeEvaluations(kbId: string) { return this.request<{ evaluations: Array<Record<string, unknown>> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/evaluations`); }
  getKnowledgeEvaluation(kbId: string, evaluationId: string) { return this.request<{ evaluation: Record<string, unknown> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/evaluations/${encodeURIComponent(evaluationId)}`); }
  getKnowledgeDashboard() { return this.request<{ dashboard: Record<string, unknown> }>("GET", "/v1/knowledge/dashboard"); }
  updateKnowledgeFeedback(kbId: string, feedbackId: string, status: string) { return this.request<{ feedback: Record<string, unknown> }>("PATCH", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/feedback/${encodeURIComponent(feedbackId)}`, { status }); }
  submitKnowledgeFeedback(kbId: string, body: { runId?: string; rating?: number; comment?: string; answerId?: string; citationIds?: string[] }) { return this.request<{ feedback: Record<string, unknown> }>("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/feedback`, body); }
  listKnowledgeFeedback(kbId: string) { return this.request<{ feedback: Array<Record<string, unknown>> }>("GET", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/feedback`); }
  listAgentKnowledgeBases(agentId: string, versionId?: string) { return this.request<{ versionId: string; knowledgeBases: Array<Record<string, unknown>> }>("GET", `/v1/agents/${encodeURIComponent(agentId)}/knowledge-bases${versionId ? `?versionId=${encodeURIComponent(versionId)}` : ""}`); }
  attachKnowledgeBase(agentId: string, body: { kbId: string; versionId?: string; limit?: number; filters?: Record<string, unknown>; required?: boolean; citationMode?: "none" | "document" | "link" | "detailed"; retrievalConfig?: Record<string, unknown> }) { return this.request<{ versionId: string; attachment: Record<string, unknown> }>("POST", `/v1/agents/${encodeURIComponent(agentId)}/knowledge-bases`, body); }
  detachKnowledgeBase(agentId: string, kbId: string, versionId?: string) { return this.request<{ detached: boolean }>("DELETE", `/v1/agents/${encodeURIComponent(agentId)}/knowledge-bases/${encodeURIComponent(kbId)}${versionId ? `?versionId=${encodeURIComponent(versionId)}` : ""}`); }

  createKnowledgeWebhook(input: { url: string; kbId?: string; secret?: string; events?: string[] }) { return this.request<{ webhook: Record<string, unknown> }>("POST", "/v1/knowledge/webhooks", input); }
  listKnowledgeWebhooks() { return this.request<{ webhooks: Array<Record<string, unknown>> }>("GET", "/v1/knowledge/webhooks"); }
  deleteKnowledgeWebhook(webhookId: string) { return this.request<{ deleted: boolean }>("DELETE", `/v1/knowledge/webhooks/${encodeURIComponent(webhookId)}`); }
  listKnowledgeWebhookDeliveries(webhookId: string, limit = 100) { return this.request<{ deliveries: Array<Record<string, unknown>> }>("GET", `/v1/knowledge/webhooks/${encodeURIComponent(webhookId)}/deliveries?limit=${limit}`); }
  runKnowledgeRetention(days?: number) { return this.request<{ retention: Record<string, unknown> }>("POST", "/v1/knowledge/retention", days ? { days } : {}); }

  getRunActivity(runId: string, options: { after?: string; limit?: number; includeInternal?: boolean } = {}) {
    const query = new URLSearchParams();
    if (options.after) query.set("after", options.after);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.includeInternal) query.set("includeInternal", "true");
    return this.request<{ events: ActivityEvent[] }>("GET", `/v1/runs/${encodeURIComponent(runId)}/activity${query.size ? `?${query}` : ""}`);
  }
  getSessionActivity(sessionId: string, options: { after?: string; limit?: number; includeInternal?: boolean } = {}) {
    const query = new URLSearchParams();
    if (options.after) query.set("after", options.after);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.includeInternal) query.set("includeInternal", "true");
    return this.request<{ events: ActivityEvent[] }>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/activity${query.size ? `?${query}` : ""}`);
  }
  listActivity(options: { runId?: string; sessionId?: string; kind?: string; after?: string; limit?: number; includeInternal?: boolean } = {}) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined && value !== false) query.set(key, String(value));
    }
    return this.request<{ events: ActivityEvent[] }>("GET", `/v1/activity${query.size ? `?${query}` : ""}`);
  }
  async *streamActivity(options: { runId?: string; sessionId?: string; includeInternal?: boolean; lastEventId?: string; signal?: AbortSignal } = {}): AsyncGenerator<ActivityEvent> {
    const query = new URLSearchParams();
    if (options.runId) query.set("runId", options.runId);
    if (options.sessionId) query.set("sessionId", options.sessionId);
    if (options.includeInternal) query.set("includeInternal", "true");
    const response = await this.fetchImpl(`${this.baseUrl}/v1/activity/stream${query.size ? `?${query}` : ""}`, {
      headers: {
        authorization: await this.authorization(),
        accept: "text/event-stream",
        ...(options.lastEventId ? { "last-event-id": options.lastEventId } : {}),
      },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok || !response.body) throw new Error(`activity stream failed: HTTP ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        let data: unknown;
        let type: string | undefined;
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) type = line.slice(7);
          else if (line.startsWith("data: ")) {
            try { data = JSON.parse(line.slice(6)); } catch { data = line.slice(6); }
          }
        }
        if (type === "activity" && data && typeof data === "object") {
          yield data as ActivityEvent;
        }
        index = buffer.indexOf("\n\n");
      }
    }
  }
  async *streamEvaluationRunEvents(
    runId: string,
    options: { lastEventId?: string; signal?: AbortSignal } = {},
  ): AsyncGenerator<{ id: string; type: string; data: any }> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/v1/evaluations/runs/${encodeURIComponent(runId)}/events/stream`,
      {
        headers: {
          authorization: await this.authorization(),
          accept: "text/event-stream",
          ...(options.lastEventId ? { "last-event-id": options.lastEventId } : {}),
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    if (!response.ok || !response.body) {
      throw new Error(`evaluation run stream failed: HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        let id = "";
        let type = "message";
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("id:")) id = line.slice(3).trim();
          else if (line.startsWith("event:")) type = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length === 0) {
          index = buffer.indexOf("\n\n");
          continue;
        }
        let data: any;
        try {
          data = JSON.parse(dataLines.join("\n"));
        } catch {
          data = dataLines.join("\n");
        }
        yield { id, type, data };
        index = buffer.indexOf("\n\n");
      }
    }
  }

  getAgent(id: string, scope: ScopeOptions = {}) {
    return this.request<{ agent: Agent; versions: unknown[]; deployments: Deployment[] }>(
      "GET",
      `/v1/agents/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }
  createAgent(name: string, config: Record<string, unknown>, scope: ScopeOptions = {}) {
    // New unscoped callers use the agent-centric Draft/Live contract. Callers
    // that still pass an explicit environment keep the bounded legacy route.
    if (!scope.environmentId) {
      return this.request<Agent>(
        "POST",
        "/v1/workspace/agents",
        {
          name,
          config,
          ...(scope.projectId ? { projectId: scope.projectId } : {}),
          ...(scope.workspaceTenantId ? { workspaceTenantId: scope.workspaceTenantId } : {}),
        },
      );
    }
    return this.request<Agent>("POST", "/v1/agents", { name, config }, { headers: this.scopeHeaders(scope) });
  }

  listWorkspaceAgents(
    options: {
      projectId?: string;
      ungrouped?: boolean;
      q?: string;
      state?: "draft_only" | "live" | "no_changes" | "pending_changes" | "paused";
      limit?: number;
      cursor?: string;
      workspaceTenantId?: string;
    } = {},
  ) {
    const query = new URLSearchParams();
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.ungrouped) query.set("ungrouped", "true");
    if (options.q) query.set("q", options.q);
    if (options.state) query.set("state", options.state);
    if (options.limit) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<WorkspaceAgentInventory>(
      "GET",
      `/v1/workspace/agents${query.size ? `?${query}` : ""}`,
    );
  }

  getWorkspaceAgent(id: string) {
    return this.request<WorkspaceAgentDetail>(
      "GET",
      `/v1/workspace/agents/${encodeURIComponent(id)}`,
    );
  }

  updateWorkspaceAgent(
    id: string,
    input: { name?: string; projectId?: string | null },
    options: RequestOptions & ScopeOptions = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ...requestOptions } = options;
    return this.request<WorkspaceAgentDetail>(
      "PATCH",
      `/v1/workspace/agents/${encodeURIComponent(id)}`,
      input,
      {
        ...requestOptions,
        headers: {
          ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
          ...(requestOptions.headers ?? {}),
        },
      },
    );
  }

  updateWorkspaceAgentDraft(
    id: string,
    input: {
      config: Record<string, unknown>;
      revision?: number;
      expectedRevision?: number;
      expectedConfigHash?: string;
    },
    options: RequestOptions & { ifMatch?: number | string } = {},
  ) {
    const { ifMatch, ...requestOptions } = options;
    return this.request<{ draft: AgentDraft; revision: number }>(
      "PUT",
      `/v1/workspace/agents/${encodeURIComponent(id)}/draft`,
      input,
      {
        ...requestOptions,
        ...(ifMatch !== undefined
          ? { headers: { "if-match": String(ifMatch), ...(requestOptions.headers ?? {}) } }
          : {}),
      },
    );
  }

  discardWorkspaceAgentDraft(
    id: string,
    input: { revision?: number } = {},
    options: RequestOptions & { ifMatch?: number | string } = {},
  ) {
    const { ifMatch, ...requestOptions } = options;
    return this.request<{ draft: AgentDraft; revision: number }>(
      "POST",
      `/v1/workspace/agents/${encodeURIComponent(id)}/draft/discard`,
      input,
      {
        ...requestOptions,
        ...(ifMatch !== undefined
          ? { headers: { "if-match": String(ifMatch), ...(requestOptions.headers ?? {}) } }
          : {}),
      },
    );
  }

  deleteWorkspaceAgent(id: string, options: RequestOptions = {}) {
    return this.request<{ deleted: boolean; id: string }>(
      "DELETE",
      `/v1/workspace/agents/${encodeURIComponent(id)}`,
      undefined,
      options,
    );
  }

  previewAgentDeployment(
    id: string,
    input: { versionId?: string } = {},
  ) {
    // Review endpoint is intentionally read-only: fetch the agent summary and
    // current draft/live digests without moving any pointer.
    return this.getWorkspaceAgent(id).then((detail) => ({
      agent: detail.agent,
      draft: detail.draft,
      live: detail.live,
      candidateVersionId: input.versionId ?? null,
      candidateConfigHash: detail.draft?.configHash ?? detail.agent.configHash,
      versionCount: detail.versions.length,
      historyCount: detail.history.length,
    }));
  }

  deployWorkspaceAgent(
    id: string,
    input: {
      versionId?: string;
      revision?: number;
      expectedRevision?: number;
      expectedConfigHash?: string;
      expectedLiveRevision?: number;
      expectedPointerRevision?: number;
      name?: string;
    } = {},
    options: RequestOptions = {},
  ) {
    return this.request<{
      id: string;
      deploymentId: string;
      agentId: string;
      versionId: string;
      version: number;
      draftId: string | null;
      draftRevision: number | null;
      pointer: EnvironmentPointer;
      previousDeploymentId: string | null;
      planDigest: string;
      deduplicated?: boolean;
    }>(
      "POST",
      `/v1/workspace/agents/${encodeURIComponent(id)}/deploy`,
      input,
      options,
    );
  }

  rollbackWorkspaceAgent(
    id: string,
    input: {
      toVersionId?: string;
      toDeploymentId?: string;
      expectedLiveRevision?: number;
      expectedPointerRevision?: number;
    } = {},
    options: RequestOptions = {},
  ) {
    return this.request<{
      id: string;
      deploymentId: string;
      agentId: string;
      versionId: string;
      version: number;
      pointer: EnvironmentPointer;
      previousDeploymentId: string | null;
      planDigest: string;
      draftPreserved: boolean;
    }>(
      "POST",
      `/v1/workspace/agents/${encodeURIComponent(id)}/rollback`,
      input,
      options,
    );
  }

  pauseWorkspaceAgent(id: string, input: { reason?: string } = {}) {
    return this.request<{ agentId: string; deploymentId: string; paused: boolean }>(
      "POST",
      `/v1/workspace/agents/${encodeURIComponent(id)}/pause`,
      input,
    );
  }

  resumeWorkspaceAgent(id: string) {
    return this.request<{ agentId: string; deploymentId: string; paused: boolean }>(
      "POST",
      `/v1/workspace/agents/${encodeURIComponent(id)}/resume`,
      {},
    );
  }
  listUsageCosts(options: ScopeOptions & { runId?: string; agentId?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.runId) query.set("runId", options.runId);
    if (options.agentId) query.set("agentId", options.agentId);
    if (options.limit) query.set("limit", String(options.limit));
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ records: UsageCostRecord[] }>(
      "GET",
      `/v1/usage-costs${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  preflightAgentDefinition(definition: PortableAgentDefinition, scope: ScopeOptions = {}) {
    return this.request<{ plan: PreflightPlan }>("POST", "/v1/agent-definitions/preflight", { definition }, {
      headers: this.scopeHeaders(scope),
    });
  }

  parseAgentDefinition(input: { text: string; format?: "json" | "yaml" }) {
    return this.request<{ definition: PortableAgentDefinition; digest: string }>(
      "POST",
      "/v1/agent-definitions/parse",
      input,
    );
  }

  serializeAgentDefinition(input: { definition: PortableAgentDefinition; format?: "json" | "yaml" }) {
    return this.request<{ text: string; digest: string; definition: PortableAgentDefinition }>(
      "POST",
      "/v1/agent-definitions/serialize",
      input,
    );
  }

  createAgentDraft(
    input: {
      agentId: string;
      name?: string;
      config?: Record<string, unknown>;
      template?: string;
      cloneVersionId?: string;
    },
    options: RequestOptions & ScopeOptions = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ...requestOptions } = options;
    return this.request<{ draft: AgentDraft }>("POST", "/v1/agent-drafts", input, {
      ...requestOptions,
      headers: {
        ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
        ...(requestOptions.headers ?? {}),
      },
    });
  }

  listAgentDrafts(options: ScopeOptions & { agentId?: string; archived?: string; limit?: number; cursor?: string } = {}) {
    const query = new URLSearchParams();
    if (options.agentId) query.set("agentId", options.agentId);
    if (options.archived) query.set("archived", options.archived);
    if (options.limit) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ drafts: AgentDraft[]; nextCursor?: string }>(
      "GET",
      `/v1/agent-drafts${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getAgentDraft(id: string, scope: ScopeOptions = {}) {
    return this.request<{ draft: AgentDraft }>(
      "GET",
      `/v1/agent-drafts/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  updateAgentDraft(
    id: string,
    input: { config: Record<string, unknown>; revision?: number },
    options: RequestOptions & { ifMatch?: number | string } = {},
  ) {
    const { ifMatch, ...requestOptions } = options;
    return this.request<{ draft: AgentDraft }>("PUT", `/v1/agent-drafts/${encodeURIComponent(id)}`, input, {
      ...requestOptions,
      ...(ifMatch !== undefined
        ? { headers: { "if-match": String(ifMatch), ...(requestOptions.headers ?? {}) } }
        : {}),
    });
  }

  archiveAgentDraft(
    id: string,
    input: { revision?: number } = {},
    options: RequestOptions & { ifMatch?: number | string } = {},
  ) {
    const { ifMatch, ...requestOptions } = options;
    return this.request<{ draft: AgentDraft }>(
      "POST",
      `/v1/agent-drafts/${encodeURIComponent(id)}/archive`,
      input,
      {
        ...requestOptions,
        ...(ifMatch !== undefined
          ? { headers: { "if-match": String(ifMatch), ...(requestOptions.headers ?? {}) } }
          : {}),
      },
    );
  }

  testAgentDraft(
    id: string,
    input: {
      mode?: "fixture" | "live";
      content?: string;
      live?: boolean;
      model?: { connectionId: string; model: string; reasoningEffort?: string | null };
    } = {},
  ) {
    return this.request<{ testRun: AgentDraftTestRun }>(
      "POST",
      `/v1/agent-drafts/${encodeURIComponent(id)}/test-runs`,
      input,
    );
  }

  publishAgentDraft(
    id: string,
    input: { revision?: number; expectedConfigHash?: string } = {},
    options: RequestOptions = {},
  ) {
    return this.request<{ versionId: string; agentId: string; version: number; draftId: string; deduplicated?: boolean }>(
      "POST",
      `/v1/agent-drafts/${encodeURIComponent(id)}/publish`,
      input,
      options,
    );
  }

  createVersion(id: string, config: Record<string, unknown>, scope: ScopeOptions = {}) {
    return this.request<{ id: string; version: number }>(
      "POST",
      `/v1/agents/${encodeURIComponent(id)}/versions`,
      { config },
      { headers: this.scopeHeaders(scope) },
    );
  }
  submitReleaseEvidence(
    input: {
      agentId: string;
      definitionDigest: string;
      suiteId: string;
      suiteHash?: string;
      fixtureVersions?: string[];
      testedAt: string;
      verdict: "passed" | "failed" | "incomplete" | "cancelled" | "invalid";
      coverage?: Record<string, unknown>;
      eligibility?: Record<string, unknown>;
      qualificationSummary?: Record<string, unknown>;
      commitDigest?: string;
    },
    options: RequestOptions & ScopeOptions = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ...requestOptions } = options;
    return this.request<{ evidence: ReleaseEvidence }>("POST", "/v1/release-evidence", input, {
      ...requestOptions,
      headers: {
        ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
        ...(requestOptions.headers ?? {}),
      },
    });
  }

  listReleaseEvidence(options: ScopeOptions & { agentId?: string; definitionDigest?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.agentId) query.set("agentId", options.agentId);
    if (options.definitionDigest) query.set("definitionDigest", options.definitionDigest);
    if (options.limit) query.set("limit", String(options.limit));
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ evidence: ReleaseEvidence[] }>(
      "GET",
      `/v1/release-evidence${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getReleaseEvidence(id: string, scope: ScopeOptions = {}) {
    return this.request<{ evidence: ReleaseEvidence }>(
      "GET",
      `/v1/release-evidence/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getReleasePolicy(scope: ScopeOptions = {}) {
    return this.request<{ policy: ReleasePolicy }>("GET", "/v1/release-policies", undefined, {
      headers: this.scopeHeaders(scope),
    });
  }

  updateReleasePolicy(
    input: { requireEvidence: boolean; maxAgeSeconds?: number | null },
    options: RequestOptions & ScopeOptions = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ...requestOptions } = options;
    return this.request<{ policy: ReleasePolicy }>("PUT", "/v1/release-policies", input, {
      ...requestOptions,
      headers: {
        ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
        ...(requestOptions.headers ?? {}),
      },
    });
  }

  activateAgent(
    id: string,
    input: {
      versionId: string;
      planDigest?: string;
      expectedPointerRevision?: number;
      sourcePackageRef?: string;
      name?: string;
    },
    options: RequestOptions & ScopeOptions = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ...requestOptions } = options;
    return this.request<{
      pointer: EnvironmentPointer;
      previousDeploymentId: string | null;
      planDigest: string;
      deduplicated?: boolean;
    }>("POST", `/v1/agents/${encodeURIComponent(id)}/activate`, input, {
      ...requestOptions,
      headers: {
        ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
        ...(requestOptions.headers ?? {}),
      },
    });
  }

  rollbackAgent(
    id: string,
    input: { toVersionId?: string; toDeploymentId?: string; expectedPointerRevision?: number } = {},
    options: RequestOptions & ScopeOptions = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ...requestOptions } = options;
    return this.request<{
      pointer: EnvironmentPointer;
      previousDeploymentId: string | null;
      planDigest: string;
      deduplicated?: boolean;
    }>("POST", `/v1/agents/${encodeURIComponent(id)}/rollback`, input, {
      ...requestOptions,
      headers: {
        ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
        ...(requestOptions.headers ?? {}),
      },
    });
  }

  getAgentActivation(id: string, scope: ScopeOptions = {}) {
    return this.request<{ pointer: EnvironmentPointer | null; paused: boolean; history: DeploymentHistoryEntry[] }>(
      "GET",
      `/v1/agents/${encodeURIComponent(id)}/activation`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  pauseDeployment(id: string, input: { reason?: string } = {}) {
    return this.request<{ deploymentId: string; paused: boolean }>(
      "POST",
      `/v1/deployments/${encodeURIComponent(id)}/pause`,
      input,
    );
  }

  resumeDeployment(id: string) {
    return this.request<{ deploymentId: string; paused: boolean }>(
      "POST",
      `/v1/deployments/${encodeURIComponent(id)}/resume`,
      {},
    );
  }

  deploy(
    id: string,
    body: {
      versionId?: string;
      name?: string;
      revision?: number;
      expectedRevision?: number;
      expectedConfigHash?: string;
      expectedLiveRevision?: number;
      expectedPointerRevision?: number;
    } = {},
    options: ScopeOptions & RequestOptions = {},
  ) {
    const { projectId, environmentId, workspaceTenantId, ...requestOptions } = options;
    return this.request<Deployment>(
      "POST",
      `/v1/agents/${encodeURIComponent(id)}/deploy`,
      body,
      {
        ...requestOptions,
        headers: {
          ...(this.scopeHeaders({ projectId, environmentId, workspaceTenantId }) ?? {}),
          ...(requestOptions.headers ?? {}),
        },
      },
    );
  }
  createInteraction(
    input: {
      sessionId?: string;
      runId?: string;
      kind?: "input" | "selection" | "approval";
      prompt?: string;
      fields?: Array<{ name: string; type?: string; required?: boolean; options?: string[] }>;
      deadlineSeconds?: number | null;
      responderPrincipalId?: string;
    },
    scope: ScopeOptions = {},
  ) {
    return this.request<{ interaction: Interaction }>("POST", "/v1/interactions", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  getInteraction(id: string, scope: ScopeOptions = {}) {
    return this.request<{ interaction: Interaction }>(
      "GET",
      `/v1/interactions/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  listPendingInteractions(options: ScopeOptions & { sessionId?: string; principalId?: string } = {}) {
    const query = new URLSearchParams();
    if (options.sessionId) query.set("sessionId", options.sessionId);
    if (options.principalId) query.set("principalId", options.principalId);
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ interactions: Interaction[] }>(
      "GET",
      `/v1/interactions/pending${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  respondToInteraction(id: string, input: { revision: number; response: Record<string, unknown> }, scope: ScopeOptions = {}) {
    return this.request<{ receipt: InteractionReceipt }>(
      "POST",
      `/v1/interactions/${encodeURIComponent(id)}/respond`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  cancelInteraction(id: string, input: { revision?: number } = {}, scope: ScopeOptions = {}) {
    return this.request<{ receipt: InteractionReceipt }>(
      "POST",
      `/v1/interactions/${encodeURIComponent(id)}/cancel`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  expireInteractions(input: { sessionId?: string } = {}, scope: ScopeOptions = {}) {
    return this.request<{ expired: number }>("POST", "/v1/interactions/expire", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  createEvaluationSuite(input: { name: string; payload: unknown }, scope: ScopeOptions = {}) {
    return this.request<{ resource: EvaluationCatalogResource; revision: EvaluationCatalogRevision }>(
      "POST",
      "/v1/evaluations/suites",
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  listEvaluationSuites(scope: ScopeOptions = {}) {
    return this.request<{ resources: EvaluationCatalogResource[] }>(
      "GET",
      "/v1/evaluations/suites",
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationSuite(id: string, scope: ScopeOptions = {}) {
    return this.request<{ resource: EvaluationCatalogResource; revisions: EvaluationCatalogRevision[] }>(
      "GET",
      `/v1/evaluations/suites/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationSuiteRevision(id: string, revision: number, scope: ScopeOptions = {}) {
    return this.request<{ revision: EvaluationCatalogRevision }>(
      "GET",
      `/v1/evaluations/suites/${encodeURIComponent(id)}/revisions/${revision}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  updateEvaluationSuiteDraft(id: string, input: { payload: unknown; expectedRevision: number }, scope: ScopeOptions = {}) {
    return this.request<{ revision: EvaluationCatalogRevision }>(
      "PUT",
      `/v1/evaluations/suites/${encodeURIComponent(id)}/draft`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  validateEvaluationSuite(id: string, input: { payload?: unknown } = {}, scope: ScopeOptions = {}) {
    return this.request<{ valid: boolean; issues: Array<{ path: string; code: string; message: string }>; digest: string }>(
      "POST",
      `/v1/evaluations/suites/${encodeURIComponent(id)}/validate`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  publishEvaluationSuite(id: string, input: { expectedRevision: number }, scope: ScopeOptions = {}) {
    return this.request<{ revision: EvaluationCatalogRevision }>(
      "POST",
      `/v1/evaluations/suites/${encodeURIComponent(id)}/publish`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  archiveEvaluationSuite(id: string, scope: ScopeOptions = {}) {
    return this.request<{ resource: EvaluationCatalogResource }>(
      "POST",
      `/v1/evaluations/suites/${encodeURIComponent(id)}/archive`,
      {},
      { headers: this.scopeHeaders(scope) },
    );
  }

  createEvaluationDataset(input: { name: string; payload: unknown }, scope: ScopeOptions = {}) {
    return this.request<{ resource: EvaluationCatalogResource; revision: EvaluationCatalogRevision }>(
      "POST",
      "/v1/evaluations/datasets",
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  listEvaluationDatasets(scope: ScopeOptions = {}) {
    return this.request<{ resources: EvaluationCatalogResource[] }>(
      "GET",
      "/v1/evaluations/datasets",
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationDataset(id: string, scope: ScopeOptions = {}) {
    return this.request<{ resource: EvaluationCatalogResource; revisions: EvaluationCatalogRevision[] }>(
      "GET",
      `/v1/evaluations/datasets/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationDatasetRevision(id: string, revision: number, scope: ScopeOptions = {}) {
    return this.request<{ revision: EvaluationCatalogRevision }>(
      "GET",
      `/v1/evaluations/datasets/${encodeURIComponent(id)}/revisions/${revision}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  updateEvaluationDatasetDraft(id: string, input: { payload: unknown; expectedRevision: number }, scope: ScopeOptions = {}) {
    return this.request<{ revision: EvaluationCatalogRevision }>(
      "PUT",
      `/v1/evaluations/datasets/${encodeURIComponent(id)}/draft`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  validateEvaluationDataset(id: string, input: { payload?: unknown } = {}, scope: ScopeOptions = {}) {
    return this.request<{ valid: boolean; issues: Array<{ path: string; code: string; message: string }>; digest: string }>(
      "POST",
      `/v1/evaluations/datasets/${encodeURIComponent(id)}/validate`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  publishEvaluationDataset(id: string, input: { expectedRevision: number }, scope: ScopeOptions = {}) {
    return this.request<{ revision: EvaluationCatalogRevision }>(
      "POST",
      `/v1/evaluations/datasets/${encodeURIComponent(id)}/publish`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  archiveEvaluationDataset(id: string, scope: ScopeOptions = {}) {
    return this.request<{ resource: EvaluationCatalogResource }>(
      "POST",
      `/v1/evaluations/datasets/${encodeURIComponent(id)}/archive`,
      {},
      { headers: this.scopeHeaders(scope) },
    );
  }

  createEvaluationGrader(input: { name: string; payload: unknown }, scope: ScopeOptions = {}) {
    return this.request<{ resource: EvaluationCatalogResource; revision: EvaluationCatalogRevision }>(
      "POST",
      "/v1/evaluations/graders",
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  listEvaluationGraders(scope: ScopeOptions = {}) {
    return this.request<{ resources: EvaluationCatalogResource[] }>(
      "GET",
      "/v1/evaluations/graders",
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationGrader(id: string, scope: ScopeOptions = {}) {
    return this.request<{ resource: EvaluationCatalogResource; revisions: EvaluationCatalogRevision[] }>(
      "GET",
      `/v1/evaluations/graders/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationGraderRevision(id: string, revision: number, scope: ScopeOptions = {}) {
    return this.request<{ revision: EvaluationCatalogRevision }>(
      "GET",
      `/v1/evaluations/graders/${encodeURIComponent(id)}/revisions/${revision}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  updateEvaluationGraderDraft(id: string, input: { payload: unknown; expectedRevision: number }, scope: ScopeOptions = {}) {
    return this.request<{ revision: EvaluationCatalogRevision }>(
      "PUT",
      `/v1/evaluations/graders/${encodeURIComponent(id)}/draft`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  validateEvaluationGrader(id: string, input: { payload?: unknown } = {}, scope: ScopeOptions = {}) {
    return this.request<{ valid: boolean; issues: Array<{ path: string; code: string; message: string }>; digest: string }>(
      "POST",
      `/v1/evaluations/graders/${encodeURIComponent(id)}/validate`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  publishEvaluationGrader(id: string, input: { expectedRevision: number }, scope: ScopeOptions = {}) {
    return this.request<{ revision: EvaluationCatalogRevision }>(
      "POST",
      `/v1/evaluations/graders/${encodeURIComponent(id)}/publish`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  archiveEvaluationGrader(id: string, scope: ScopeOptions = {}) {
    return this.request<{ resource: EvaluationCatalogResource }>(
      "POST",
      `/v1/evaluations/graders/${encodeURIComponent(id)}/archive`,
      {},
      { headers: this.scopeHeaders(scope) },
    );
  }

  createEvaluationExperiment(input: {
    name: string;
    description?: string;
    baselineRunId: string;
    candidateRunId: string;
    variable?: "model" | "prompt" | "target" | "dataset" | "grader" | "unspecified";
    taskIds?: string[];
    fixtureRef?: string;
  }, scope: ScopeOptions = {}) {
    return this.request<{ experiment: EvaluationExperiment }>("POST", "/v1/evaluations/experiments", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  listEvaluationExperiments(options: ScopeOptions & { limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ experiments: EvaluationExperiment[] }>(
      "GET",
      `/v1/evaluations/experiments${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getEvaluationExperiment(id: string, scope: ScopeOptions = {}) {
    return this.request<{ experiment: EvaluationExperiment; comparison: EvaluationComparison }>(
      "GET",
      `/v1/evaluations/experiments/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationExperimentComparison(id: string, scope: ScopeOptions = {}) {
    return this.request<{ comparison: EvaluationComparison }>(
      "GET",
      `/v1/evaluations/experiments/${encodeURIComponent(id)}/comparison`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  compareEvaluationRuns(input: { baselineRunId: string; candidateRunId: string; variable?: string; taskIds?: string[] }, scope: ScopeOptions = {}) {
    return this.request<{ comparison: EvaluationComparison }>("POST", "/v1/evaluations/comparisons", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  getEvaluationBaseline(options: ScopeOptions & { suiteId: string; agentId?: string }) {
    const query = new URLSearchParams();
    query.set("suiteId", options.suiteId);
    if (options.agentId) query.set("agentId", options.agentId);
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ active: EvaluationBaseline | null; history: EvaluationBaseline[]; scopeKey: string }>(
      "GET",
      `/v1/evaluations/baselines?${query}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  promoteEvaluationBaseline(input: {
    suiteId: string;
    runId: string;
    expectedRevision: number;
    label?: string;
    note?: string;
    agentId?: string;
  }, scope: ScopeOptions = {}) {
    return this.request<{ baseline: EvaluationBaseline; replacedRevision: number | null }>(
      "POST",
      "/v1/evaluations/baselines",
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  createWorkflow(input: { name: string; description?: string; definition: Record<string, unknown> }, scope: ScopeOptions = {}) {
    return this.request<{ workflow: Record<string, unknown>; revision: Record<string, unknown> }>("POST", "/v1/workflows", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  listWorkflows(options: ScopeOptions & { limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ workflows: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/workflows${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  validateWorkflow(definition: Record<string, unknown>, scope: ScopeOptions = {}) {
    return this.request<{ validation: Record<string, unknown> }>(
      "POST",
      "/v1/workflows/validate",
      { definition },
      { headers: this.scopeHeaders(scope) },
    );
  }

  simulateWorkflowInline(
    input: { definition: Record<string, unknown>; fixtures?: unknown[] },
    scope: ScopeOptions = {},
  ) {
    return this.request<{ validation: Record<string, unknown>; simulation: Record<string, unknown> }>(
      "POST",
      "/v1/workflows/simulate",
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getWorkflow(id: string, scope: ScopeOptions = {}) {
    return this.request<{ workflow: Record<string, unknown>; revisions: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/workflows/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getWorkflowRevision(id: string, revision: number, scope: ScopeOptions = {}) {
    return this.request<{ workflow: Record<string, unknown>; revision: Record<string, unknown> }>(
      "GET",
      `/v1/workflows/${encodeURIComponent(id)}/revisions/${revision}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  updateWorkflowDraft(
    id: string,
    input: { definition: Record<string, unknown>; expectedRevision: number },
    scope: ScopeOptions = {},
  ) {
    return this.request<{ revision: Record<string, unknown> }>(
      "PUT",
      `/v1/workflows/${encodeURIComponent(id)}/draft`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  validateWorkflowById(id: string, input: { definition?: Record<string, unknown>; revision?: number } = {}, scope: ScopeOptions = {}) {
    return this.request<{ validation: Record<string, unknown> }>(
      "POST",
      `/v1/workflows/${encodeURIComponent(id)}/validate`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  publishWorkflow(id: string, input: { expectedRevision: number }, scope: ScopeOptions = {}) {
    return this.request<{ revision: Record<string, unknown> }>(
      "POST",
      `/v1/workflows/${encodeURIComponent(id)}/publish`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  simulateWorkflow(
    id: string,
    input: { definition?: Record<string, unknown>; revision?: number; fixtures?: unknown[] } = {},
    scope: ScopeOptions = {},
  ) {
    return this.request<{ validation: Record<string, unknown>; simulation: Record<string, unknown> }>(
      "POST",
      `/v1/workflows/${encodeURIComponent(id)}/simulate`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  startWorkflowRun(input: { workflowId: string; revision?: number; input?: Record<string, unknown>; facts?: Record<string, unknown> }, scope: ScopeOptions = {}) {
    return this.request<{ run: Record<string, unknown> }>("POST", "/v1/workflow-runs", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  listWorkflowRuns(options: ScopeOptions & { workflowId?: string; status?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.workflowId) query.set("workflowId", options.workflowId);
    if (options.status) query.set("status", options.status);
    if (options.limit) query.set("limit", String(options.limit));
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ runs: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/workflow-runs${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getWorkflowRun(id: string, scope: ScopeOptions = {}) {
    return this.request<{ run: Record<string, unknown> }>(
      "GET",
      `/v1/workflow-runs/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  signalWorkflowRun(
    id: string,
    input: { waitId?: string; stepId?: string; response?: unknown; payload?: unknown; idempotencyKey?: string },
    scope: ScopeOptions = {},
  ) {
    return this.request<Record<string, unknown>>(
      "POST",
      `/v1/workflow-runs/${encodeURIComponent(id)}/signal`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  cancelWorkflowRun(id: string, input: { reason?: string } = {}, scope: ScopeOptions = {}) {
    return this.request<{ run: Record<string, unknown> }>(
      "POST",
      `/v1/workflow-runs/${encodeURIComponent(id)}/cancel`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  listWorkflowApprovals(options: ScopeOptions & { status?: string; runId?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.status) query.set("status", options.status);
    if (options.runId) query.set("runId", options.runId);
    if (options.limit) query.set("limit", String(options.limit));
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ approvals: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/workflow-approvals${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getWorkflowApproval(id: string, scope: ScopeOptions = {}) {
    return this.request<{ approval: Record<string, unknown> }>(
      "GET",
      `/v1/workflow-approvals/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  decideWorkflowApproval(
    id: string,
    input: { approved: boolean; reason?: string; expectedDigest?: string },
    scope: ScopeOptions = {},
  ) {
    return this.request<{ approval: Record<string, unknown>; decision: Record<string, unknown> }>(
      "POST",
      `/v1/workflow-approvals/${encodeURIComponent(id)}/decision`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  revokeWorkflowApproval(id: string, input: { reason?: string } = {}, scope: ScopeOptions = {}) {
    return this.request<{ approval: Record<string, unknown>; alreadyRevoked?: boolean }>(
      "POST",
      `/v1/workflow-approvals/${encodeURIComponent(id)}/revoke`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  requestWorkflowChange(
    id: string,
    input: { changes: Record<string, unknown>; reason?: string },
    scope: ScopeOptions = {},
  ) {
    return this.request<{ run: Record<string, unknown>; invalidatedApprovals: Array<Record<string, unknown>> }>(
      "POST",
      `/v1/workflow-runs/${encodeURIComponent(id)}/changes`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  updateWorkflowConsent(
    id: string,
    input: { granted?: boolean; optOut?: boolean; reason?: string },
    scope: ScopeOptions = {},
  ) {
    return this.request<{ run: Record<string, unknown>; consent: Record<string, unknown>; invalidatedApprovalIds: string[] }>(
      "POST",
      `/v1/workflow-runs/${encodeURIComponent(id)}/consent`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getPortalApproval(token: string) {
    return this.request<{ approval: Record<string, unknown> }>(
      "GET",
      `/v1/client-portal/approvals/${encodeURIComponent(token)}`,
    );
  }

  decidePortalApproval(token: string, input: { approved: boolean; reason?: string; expectedDigest?: string }) {
    return this.request<{ approval: Record<string, unknown>; decision: Record<string, unknown> }>(
      "POST",
      `/v1/client-portal/approvals/${encodeURIComponent(token)}/decision`,
      input,
    );
  }

  listToolEffects(options: ScopeOptions & { scope?: string; key?: string; status?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.scope) query.set("scope", options.scope);
    if (options.key) query.set("key", options.key);
    if (options.status) query.set("status", options.status);
    if (options.limit) query.set("limit", String(options.limit));
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ effects: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/tool-effects${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getToolEffect(scope: string, key: string, options: ScopeOptions = {}) {
    return this.request<{ effect: Record<string, unknown> }>(
      "GET",
      `/v1/tool-effects/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  resolveToolEffect(
    scope: string,
    key: string,
    input: { resolution: "completed" | "failed" | "retry"; output?: unknown; note?: string },
    options: ScopeOptions = {},
  ) {
    return this.request<{ effect: Record<string, unknown> }>(
      "POST",
      `/v1/tool-effects/${encodeURIComponent(scope)}/${encodeURIComponent(key)}/resolve`,
      input,
      { headers: this.scopeHeaders(options) },
    );
  }

  createWorkflowTrigger(input: {
    name: string;
    deploymentId: string;
    workflowId: string;
    workflowRevision?: number;
    kind: "schedule" | "event";
    config: Record<string, unknown>;
    servicePrincipalId: string;
  }, scope: ScopeOptions = {}) {
    return this.request<{ trigger: Record<string, unknown>; version: Record<string, unknown> }>(
      "POST",
      "/v1/workflow-triggers",
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  listWorkflowTriggers(scope: ScopeOptions = {}) {
    return this.request<{ triggers: Array<Record<string, unknown>> }>(
      "GET",
      "/v1/workflow-triggers",
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getWorkflowTrigger(id: string, scope: ScopeOptions = {}) {
    return this.request<{
      trigger: Record<string, unknown>;
      versions: Array<Record<string, unknown>>;
      invocations: Array<Record<string, unknown>>;
    }>("GET", `/v1/workflow-triggers/${encodeURIComponent(id)}`, undefined, {
      headers: this.scopeHeaders(scope),
    });
  }

  createWorkflowTriggerVersion(
    id: string,
    input: {
      deploymentId?: string;
      workflowId?: string;
      workflowRevision?: number;
      kind?: "schedule" | "event";
      config?: Record<string, unknown>;
      servicePrincipalId?: string;
    },
    scope: ScopeOptions = {},
  ) {
    return this.request<{ version: Record<string, unknown> }>(
      "POST",
      `/v1/workflow-triggers/${encodeURIComponent(id)}/versions`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  activateWorkflowTriggerVersion(id: string, input: { version: number }, scope: ScopeOptions = {}) {
    return this.request<{ trigger: Record<string, unknown>; version: Record<string, unknown> }>(
      "POST",
      `/v1/workflow-triggers/${encodeURIComponent(id)}/activate`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  stopWorkflowTrigger(id: string, input: { condition: string; reason?: string }, scope: ScopeOptions = {}) {
    return this.request<{
      trigger: Record<string, unknown>;
      cancelledRunIds: string[];
      invocation?: Record<string, unknown>;
    }>("POST", `/v1/workflow-triggers/${encodeURIComponent(id)}/stop`, input, {
      headers: this.scopeHeaders(scope),
    });
  }

  tickWorkflowTriggers(input: { now?: string } = {}, scope: ScopeOptions = {}) {
    return this.request<{ now: string; invocations: Array<Record<string, unknown>> }>(
      "POST",
      "/v1/workflow-triggers/tick",
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  deliverWorkflowTriggerEvent(
    eventName: string,
    input: { eventId: string; payload?: Record<string, unknown>; scope?: Record<string, unknown> },
    scope: ScopeOptions = {},
  ) {
    return this.request<Record<string, unknown>>(
      "POST",
      `/v1/workflow-trigger-events/${encodeURIComponent(eventName)}`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  lookupRunTimeline(requestId: string, options: ScopeOptions = {}) {
    const query = new URLSearchParams({ requestId });
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{
      requestId: string;
      matches: Array<Record<string, unknown>>;
      resolved: string | null;
    }>("GET", `/v1/run-timelines/lookup?${query}`, undefined, {
      headers: this.scopeHeaders(options),
    });
  }

  getRunTimeline(id: string, scope: ScopeOptions = {}) {
    return this.request<{ timeline: Record<string, unknown> }>(
      "GET",
      `/v1/run-timelines/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  exportRunTimeline(id: string, scope: ScopeOptions = {}) {
    return this.request<{ export: Record<string, unknown> }>(
      "GET",
      `/v1/run-timelines/${encodeURIComponent(id)}/export`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  async *streamRunTimeline(
    id: string,
    options: { lastEventId?: string; after?: string; signal?: AbortSignal } = {},
  ): AsyncGenerator<{ id: string; type: string; data: Record<string, unknown> }> {
    const query = options.after ? `?after=${encodeURIComponent(options.after)}` : "";
    const response = await this.fetchImpl(
      `${this.baseUrl}/v1/run-timelines/${encodeURIComponent(id)}/stream${query}`,
      {
        headers: {
          authorization: await this.authorization(),
          accept: "text/event-stream",
          ...(options.lastEventId ? { "last-event-id": options.lastEventId } : {}),
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    if (!response.ok || !response.body) {
      throw new Error(`run timeline stream failed: HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        let id = "";
        let type = "message";
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("id:")) id = line.slice(3).trim();
          else if (line.startsWith("event:")) type = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length > 0) {
          let data: Record<string, unknown>;
          try {
            data = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
          } catch {
            data = { raw: dataLines.join("\n") };
          }
          if (type === "timeline") yield { id, type, data };
        }
        index = buffer.indexOf("\n\n");
      }
    }
  }

  createWebhookEndpoint(input: {
    name: string;
    url: string;
    description?: string;
    allowedHosts?: string[];
    eventFilters?: string[];
    maxAttempts?: number;
    timeoutMs?: number;
    retryBackoffMs?: number;
  }, scope: ScopeOptions = {}) {
    return this.request<{
      endpoint: Record<string, unknown>;
      signingSecret: string;
      signingKeyId: string;
    }>("POST", "/v1/webhook-endpoints", input, { headers: this.scopeHeaders(scope) });
  }

  listWebhookEndpoints(scope: ScopeOptions = {}) {
    return this.request<{ endpoints: Array<Record<string, unknown>>; eventTypes: string[] }>(
      "GET",
      "/v1/webhook-endpoints",
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getWebhookEndpoint(id: string, scope: ScopeOptions = {}) {
    return this.request<{ endpoint: Record<string, unknown>; eventTypes: string[] }>(
      "GET",
      `/v1/webhook-endpoints/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  testWebhookEndpoint(id: string, input: { now?: string } = {}, scope: ScopeOptions = {}) {
    return this.request<{ event: Record<string, unknown>; delivery: Record<string, unknown> }>(
      "POST",
      `/v1/webhook-endpoints/${encodeURIComponent(id)}/test`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  rotateWebhookEndpointKey(id: string, input: { graceSeconds?: number } = {}, scope: ScopeOptions = {}) {
    return this.request<{
      endpoint: Record<string, unknown>;
      signingSecret: string;
      signingKeyId: string;
    }>("POST", `/v1/webhook-endpoints/${encodeURIComponent(id)}/rotate-key`, input, {
      headers: this.scopeHeaders(scope),
    });
  }

  deactivateWebhookEndpoint(id: string, scope: ScopeOptions = {}) {
    return this.request<{ endpoint: Record<string, unknown> }>(
      "POST",
      `/v1/webhook-endpoints/${encodeURIComponent(id)}/deactivate`,
      {},
      { headers: this.scopeHeaders(scope) },
    );
  }

  activateWebhookEndpoint(id: string, scope: ScopeOptions = {}) {
    return this.request<{ endpoint: Record<string, unknown> }>(
      "POST",
      `/v1/webhook-endpoints/${encodeURIComponent(id)}/activate`,
      {},
      { headers: this.scopeHeaders(scope) },
    );
  }

  listWebhookDeliveries(
    options: ScopeOptions & { endpointId?: string; status?: string; limit?: number } = {},
  ) {
    const query = new URLSearchParams();
    if (options.endpointId) query.set("endpointId", options.endpointId);
    if (options.status) query.set("status", options.status);
    if (options.limit) query.set("limit", String(options.limit));
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ deliveries: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/webhook-deliveries${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getWebhookDelivery(id: string, scope: ScopeOptions = {}) {
    return this.request<{ delivery: Record<string, unknown> }>(
      "GET",
      `/v1/webhook-deliveries/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  dispatchWebhookDeliveries(input: { now?: string; limit?: number } = {}, scope: ScopeOptions = {}) {
    return this.request<{ now: string; processed: Array<Record<string, unknown>> }>(
      "POST",
      "/v1/webhook-deliveries/dispatch",
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  replayWebhookDelivery(id: string, input: { now?: string } = {}, scope: ScopeOptions = {}) {
    return this.request<{ delivery: Record<string, unknown>; replayed: boolean }>(
      "POST",
      `/v1/webhook-deliveries/${encodeURIComponent(id)}/replay`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  previewEvaluation(
    input: {
      suiteId: string;
      revision?: number;
      mode: "mock" | "sandbox" | "replay";
      replayOfRunId?: string;
      target?: { agentId?: string; deploymentId?: string; versionId?: string };
      repeat?: number;
      maxConcurrent?: number;
      budget?: { currency?: string; limitMinor?: number; limitUsd?: number; hardLimit?: boolean };
    },
    scope: ScopeOptions = {},
  ) {
    return this.request<{ preview: EvaluationPreview }>("POST", "/v1/evaluations/preview", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  startEvaluationRun(
    input: {
      suiteId: string;
      revision?: number;
      mode: "mock" | "sandbox" | "replay";
      replayOfRunId?: string;
      target?: { agentId?: string; deploymentId?: string; versionId?: string };
      repeat?: number;
      maxConcurrent?: number;
      budget?: { currency?: string; limitMinor?: number; limitUsd?: number; hardLimit?: boolean };
      previewDigest?: string;
      idempotencyKey?: string;
    },
    scope: ScopeOptions = {},
  ) {
    return this.request<{ run: EvaluationRun; deduplicated?: boolean }>("POST", "/v1/evaluations/runs", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  listEvaluationRuns(options: ScopeOptions & { suiteId?: string; status?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.suiteId) query.set("suiteId", options.suiteId);
    if (options.status) query.set("status", options.status);
    if (options.limit) query.set("limit", String(options.limit));
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ runs: EvaluationRun[] }>("GET", `/v1/evaluations/runs${query.size ? `?${query}` : ""}`, undefined, {
      headers: this.scopeHeaders(options),
    });
  }

  getEvaluationRun(id: string, scope: ScopeOptions = {}) {
    return this.request<{ run: EvaluationRun }>("GET", `/v1/evaluations/runs/${encodeURIComponent(id)}`, undefined, {
      headers: this.scopeHeaders(scope),
    });
  }

  listEvaluationTrials(id: string, scope: ScopeOptions = {}) {
    return this.request<{ trials: EvaluationTrial[] }>(
      "GET",
      `/v1/evaluations/runs/${encodeURIComponent(id)}/trials`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationEvidence(id: string, scope: ScopeOptions = {}) {
    return this.request<{ evidence: Record<string, unknown> }>(
      "GET",
      `/v1/evaluations/runs/${encodeURIComponent(id)}/evidence`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  cancelEvaluationRun(id: string, scope: ScopeOptions = {}) {
    return this.request<{ run: EvaluationRun }>("POST", `/v1/evaluations/runs/${encodeURIComponent(id)}/cancel`, {}, {
      headers: this.scopeHeaders(scope),
    });
  }

  repeatEvaluationRun(id: string, input: { idempotencyKey?: string } = {}, scope: ScopeOptions = {}) {
    return this.request<{ run: EvaluationRun; deduplicated?: boolean }>(
      "POST",
      `/v1/evaluations/runs/${encodeURIComponent(id)}/repeat`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  exportEvaluationSuite(id: string, revision?: number, scope: ScopeOptions = {}) {
    const query = revision !== undefined ? `?revision=${revision}` : "";
    return this.request<{ document: EvaluationSuiteExportDocument }>(
      "GET",
      `/v1/evaluations/suites/${encodeURIComponent(id)}/export${query}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  previewEvaluationImport(
    document: EvaluationSuiteExportDocument,
    remapping?: EvaluationImportRemapping,
    scope: ScopeOptions = {},
  ) {
    return this.request<{ plan: EvaluationImportPlan }>("POST", "/v1/evaluations/imports/preview", { document, remapping }, {
      headers: this.scopeHeaders(scope),
    });
  }

  importEvaluationSuite(
    document: EvaluationSuiteExportDocument,
    remapping?: EvaluationImportRemapping,
    scope: ScopeOptions = {},
  ) {
    return this.request<{
      resource: EvaluationCatalogResource;
      revision: EvaluationCatalogRevision;
      plan: EvaluationImportPlan;
    }>("POST", "/v1/evaluations/imports", { document, remapping }, { headers: this.scopeHeaders(scope) });
  }

  // -------------------------------------------------------------------------
  // Plan 6: evaluation capture, governance gates, judges and worker controls
  // -------------------------------------------------------------------------

  proposeEvaluationCapture(input: {
    source: { kind: string; id: string; sessionId?: string; trialId?: string };
    selection?: unknown;
  }, scope: ScopeOptions = {}) {
    return this.request<{ capture: Record<string, unknown> }>("POST", "/v1/evaluations/captures", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  listEvaluationCaptures(options: ScopeOptions & { status?: string; sourceKind?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.status) query.set("status", options.status);
    if (options.sourceKind) query.set("sourceKind", options.sourceKind);
    if (options.limit) query.set("limit", String(options.limit));
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ captures: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/evaluations/captures${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getEvaluationCapture(id: string, scope: ScopeOptions = {}) {
    return this.request<{ capture: Record<string, unknown> }>(
      "GET",
      `/v1/evaluations/captures/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  reviewEvaluationCapture(id: string, input: {
    expectedRevision: number;
    expectedBehavior: { summary: string; graders?: Array<Record<string, unknown>>; [key: string]: unknown };
    failingControl: Record<string, unknown>;
    correctedFixture: Record<string, unknown>;
    destination?: { suiteId: string; expectedRevision: number };
  }, scope: ScopeOptions = {}) {
    return this.request<{ capture: Record<string, unknown>; case: Record<string, unknown>; destination?: Record<string, unknown> }>(
      "POST",
      `/v1/evaluations/captures/${encodeURIComponent(id)}/review`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  rejectEvaluationCapture(id: string, input: { expectedRevision: number; reason?: string }, scope: ScopeOptions = {}) {
    return this.request<{ capture: Record<string, unknown> }>(
      "POST",
      `/v1/evaluations/captures/${encodeURIComponent(id)}/reject`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  expireEvaluationCapture(id: string, input: { expectedRevision: number }, scope: ScopeOptions = {}) {
    return this.request<{ capture: Record<string, unknown> }>(
      "POST",
      `/v1/evaluations/captures/${encodeURIComponent(id)}/expire`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  withdrawEvaluationCapture(id: string, input: { expectedRevision: number; reason?: string }, scope: ScopeOptions = {}) {
    return this.request<{ capture: Record<string, unknown>; invalidated: Record<string, number> }>(
      "POST",
      `/v1/evaluations/captures/${encodeURIComponent(id)}/withdraw`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  createEvaluationGatePolicy(input: { name: string; payload: Record<string, unknown> }, scope: ScopeOptions = {}) {
    return this.request<{ policy: Record<string, unknown>; revision: Record<string, unknown> }>(
      "POST",
      "/v1/evaluations/gate-policies",
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  listEvaluationGatePolicies(scope: ScopeOptions = {}) {
    return this.request<{ policies: Array<Record<string, unknown>> }>(
      "GET",
      "/v1/evaluations/gate-policies",
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationGatePolicy(id: string, scope: ScopeOptions = {}) {
    return this.request<{ policy: Record<string, unknown>; revisions: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/evaluations/gate-policies/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  updateEvaluationGatePolicyDraft(id: string, input: { expectedRevision: number; payload: Record<string, unknown> }, scope: ScopeOptions = {}) {
    return this.request<{ revision: Record<string, unknown> }>(
      "PUT",
      `/v1/evaluations/gate-policies/${encodeURIComponent(id)}/draft`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  publishEvaluationGatePolicy(id: string, input: { expectedRevision: number }, scope: ScopeOptions = {}) {
    return this.request<{ revision: Record<string, unknown>; policy?: Record<string, unknown> }>(
      "POST",
      `/v1/evaluations/gate-policies/${encodeURIComponent(id)}/publish`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  archiveEvaluationGatePolicy(id: string, scope: ScopeOptions = {}) {
    return this.request<{ policy: Record<string, unknown> }>(
      "POST",
      `/v1/evaluations/gate-policies/${encodeURIComponent(id)}/archive`,
      {},
      { headers: this.scopeHeaders(scope) },
    );
  }

  bindEvaluationGatePolicy(id: string, input: { agentId?: string | null; policyRevisionId?: string; policyRevision?: number; expectedRevision?: number }, scope: ScopeOptions = {}) {
    return this.request<{ binding: Record<string, unknown> }>(
      "POST",
      `/v1/evaluations/gate-policies/${encodeURIComponent(id)}/bind`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationGateEligibility(options: ScopeOptions & { agentId: string; versionId?: string }, scope: ScopeOptions = {}) {
    const query = new URLSearchParams();
    query.set("agentId", options.agentId);
    if (options.versionId) query.set("versionId", options.versionId);
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ eligibility: Record<string, unknown> }>(
      "GET",
      `/v1/evaluations/gate-eligibility?${query}`,
      undefined,
      { headers: this.scopeHeaders({ ...options, ...scope }) },
    );
  }

  listEvaluationGateDecisions(options: ScopeOptions & { agentId?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.agentId) query.set("agentId", options.agentId);
    if (options.limit) query.set("limit", String(options.limit));
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ decisions: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/evaluations/gate-decisions${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  createEvaluationTargetMapping(input: { name: string; payload?: Record<string, unknown> }, scope: ScopeOptions = {}) {
    return this.request<{ mapping: Record<string, unknown> }>("POST", "/v1/evaluations/target-mappings", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  listEvaluationTargetMappings(scope: ScopeOptions = {}) {
    return this.request<{ mappings: Array<Record<string, unknown>> }>(
      "GET",
      "/v1/evaluations/target-mappings",
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationTargetMapping(id: string, scope: ScopeOptions = {}) {
    return this.request<{ mapping: Record<string, unknown>; revisions: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/evaluations/target-mappings/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  addEvaluationTargetMappingRevision(id: string, input: { expectedRevision?: number; payload: Record<string, unknown> }, scope: ScopeOptions = {}) {
    return this.request<{ revision: Record<string, unknown> }>(
      "POST",
      `/v1/evaluations/target-mappings/${encodeURIComponent(id)}/revisions`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  approveEvaluationTargetMappingRevision(id: string, revision: number, input: { expectedRevision?: number } = {}, scope: ScopeOptions = {}) {
    return this.request<{ revision: Record<string, unknown> }>(
      "POST",
      `/v1/evaluations/target-mappings/${encodeURIComponent(id)}/revisions/${revision}/approve`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  revokeEvaluationTargetMappingRevision(id: string, revision: number, input: { expectedRevision?: number } = {}, scope: ScopeOptions = {}) {
    return this.request<{ revision: Record<string, unknown> }>(
      "POST",
      `/v1/evaluations/target-mappings/${encodeURIComponent(id)}/revisions/${revision}/revoke`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  createEvaluationJudgeConnection(input: Record<string, unknown>, scope: ScopeOptions = {}) {
    return this.request<{ connection: Record<string, unknown> }>("POST", "/v1/evaluations/judge-connections", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  listEvaluationJudgeConnections(scope: ScopeOptions = {}) {
    return this.request<{ connections: Array<Record<string, unknown>> }>(
      "GET",
      "/v1/evaluations/judge-connections",
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationJudgeConnection(id: string, scope: ScopeOptions = {}) {
    return this.request<{ connection: Record<string, unknown> }>(
      "GET",
      `/v1/evaluations/judge-connections/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  updateEvaluationJudgeConnection(id: string, input: Record<string, unknown>, scope: ScopeOptions = {}) {
    return this.request<{ connection: Record<string, unknown> }>(
      "PUT",
      `/v1/evaluations/judge-connections/${encodeURIComponent(id)}`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  createEvaluationJudgeCalibration(connectionId: string, input: Record<string, unknown>, scope: ScopeOptions = {}) {
    return this.request<{ calibration: Record<string, unknown> }>(
      "POST",
      `/v1/evaluations/judge-connections/${encodeURIComponent(connectionId)}/calibrations`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  listEvaluationJudgeCalibrations(connectionId: string, options: ScopeOptions & { status?: string } = {}) {
    const query = new URLSearchParams();
    if (options.status) query.set("status", options.status);
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ calibrations: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/evaluations/judge-connections/${encodeURIComponent(connectionId)}/calibrations${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  reviewEvaluationJudgeCalibration(id: string, input: { decision: "approved" | "rejected"; note?: string }, scope: ScopeOptions = {}) {
    return this.request<{ calibration: Record<string, unknown> }>(
      "POST",
      `/v1/evaluations/judge-calibrations/${encodeURIComponent(id)}/review`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  getEvaluationWorkerHealth(scope: ScopeOptions = {}) {
    return this.request<{ health: Record<string, unknown> }>("GET", "/v1/evaluations/worker/health", undefined, {
      headers: this.scopeHeaders(scope),
    });
  }

  getEvaluationWorkerLimits(scope: ScopeOptions = {}) {
    return this.request<{ limits: Record<string, unknown> }>("GET", "/v1/evaluations/worker/limits", undefined, {
      headers: this.scopeHeaders(scope),
    });
  }

  updateEvaluationWorkerLimits(input: Record<string, unknown>, scope: ScopeOptions = {}) {
    return this.request<{ limits: Record<string, unknown> }>("PUT", "/v1/evaluations/worker/limits", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  reconcileEvaluationWorker(input: { now?: string } = {}, scope: ScopeOptions = {}) {
    return this.request<{ reconciliation: Record<string, unknown>; health: Record<string, unknown> }>(
      "POST",
      "/v1/evaluations/worker/reconcile",
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  drainEvaluationWorker(input: Record<string, unknown> = {}, scope: ScopeOptions = {}) {
    return this.request<{ drain: Record<string, unknown>; procedure: string; health: Record<string, unknown> }>(
      "POST",
      "/v1/evaluations/worker/drain",
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  createEmbeddedSession(
    input: {
      audience: string;
      allowedOrigins: string[];
      principalId: string;
      businessSubject?: string;
      deploymentId?: string;
      agentId?: string;
      ttlSeconds?: number;
    },
    scope: ScopeOptions = {},
  ) {
    return this.request<{ session: EmbeddedSession }>("POST", "/v1/embedded-sessions", input, {
      headers: this.scopeHeaders(scope),
    });
  }

  renewEmbeddedSession(id: string, input: { ttlSeconds?: number } = {}, scope: ScopeOptions = {}) {
    return this.request<{ session: EmbeddedSession }>(
      "POST",
      `/v1/embedded-sessions/${encodeURIComponent(id)}/renew`,
      input,
      { headers: this.scopeHeaders(scope) },
    );
  }

  revokeEmbeddedSession(id: string, scope: ScopeOptions = {}) {
    return this.request<{ revoked: boolean }>(
      "DELETE",
      `/v1/embedded-sessions/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(scope) },
    );
  }

  listEmbeddedSessions(options: ScopeOptions & { principalId?: string; agentId?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.principalId) query.set("principalId", options.principalId);
    if (options.agentId) query.set("agentId", options.agentId);
    if (options.limit) query.set("limit", String(options.limit));
    if (options.projectId) query.set("projectId", options.projectId);
    if (options.environmentId) query.set("environmentId", options.environmentId);
    if (options.workspaceTenantId) query.set("workspaceTenantId", options.workspaceTenantId);
    return this.request<{ sessions: EmbeddedSession[] }>(
      "GET",
      `/v1/embedded-sessions${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  async createSession(
    deploymentId: string,
    options: {
      model?: string | ChatModelSelection;
      title?: string;
      message?: string;
      content?: string;
      clientRequestId?: string;
      memorySubject?: { type: string; id: string };
      memoryTemporary?: boolean;
    } & ScopeOptions = {},
  ) {
    return this.request<Session & ChatTurn & { sessionId: string }>(
      "POST",
      "/v1/sessions",
      {
        deploymentId,
        ...(options.model ? { model: options.model } : {}),
        ...(options.title ? { title: options.title } : {}),
        ...(options.message !== undefined ? { message: options.message } : {}),
        ...(options.content !== undefined ? { content: options.content } : {}),
        ...(options.clientRequestId ? { clientRequestId: options.clientRequestId } : {}),
        ...(options.memorySubject ? { memorySubject: options.memorySubject } : {}),
        ...(options.memoryTemporary ? { memoryTemporary: true } : {}),
      },
      {
        headers: this.scopeHeaders(options),
        ...(options.clientRequestId ? { idempotencyKey: options.clientRequestId } : {}),
      },
    );
  }

  async createAgentSession(
    agentId: string,
    options: {
      model?: string | ChatModelSelection;
      title?: string;
      pinned?: boolean;
      message?: string;
      content?: string;
      clientRequestId?: string;
      mode?: "live" | "draft";
      draftId?: string;
      testMode?: "fixture" | "live";
      live?: boolean;
      memorySubject?: { type: string; id: string };
      memoryTemporary?: boolean;
    } & ScopeOptions = {},
  ) {
    return this.request<Session & ChatTurn & { sessionId: string }>(
      "POST",
      "/v1/sessions",
      {
        agentId,
        ...(options.pinned !== undefined ? { pinned: options.pinned } : {}),
        ...(options.mode ? { mode: options.mode } : {}),
        ...(options.draftId ? { draftId: options.draftId } : {}),
        ...(options.testMode ? { testMode: options.testMode } : {}),
        ...(options.live ? { live: true } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.title ? { title: options.title } : {}),
        ...(options.message !== undefined ? { message: options.message } : {}),
        ...(options.content !== undefined ? { content: options.content } : {}),
        ...(options.clientRequestId ? { clientRequestId: options.clientRequestId } : {}),
        ...(options.memorySubject ? { memorySubject: options.memorySubject } : {}),
        ...(options.memoryTemporary ? { memoryTemporary: true } : {}),
      },
      {
        headers: this.scopeHeaders(options),
        ...(options.clientRequestId ? { idempotencyKey: options.clientRequestId } : {}),
      },
    );
  }

  /** Create a Live or Draft chat, optionally sending the first turn atomically. */
  async createChat(input: {
    agentId?: string;
    deploymentId?: string;
    draftId?: string;
    mode?: "live" | "draft";
    title?: string | null;
    model?: string | ChatModelSelection | null;
    message?: string;
    content?: string;
    clientRequestId?: string;
    memorySubject?: { type: string; id: string };
    memoryTemporary?: boolean;
    testMode?: "fixture" | "live";
    live?: boolean;
  } & ScopeOptions = {}) {
    const { projectId, environmentId, workspaceTenantId, ...rest } = input;
    return this.request<Session & ChatTurn>(
      "POST",
      "/v1/sessions",
      {
        ...(rest.agentId ? { agentId: rest.agentId } : {}),
        ...(rest.deploymentId ? { deploymentId: rest.deploymentId } : {}),
        ...(rest.draftId ? { draftId: rest.draftId } : {}),
        ...(rest.mode ? { mode: rest.mode } : {}),
        ...(rest.title !== undefined ? { title: rest.title } : {}),
        ...(rest.model !== undefined ? { model: rest.model } : {}),
        ...(rest.message !== undefined ? { message: rest.message } : {}),
        ...(rest.content !== undefined ? { content: rest.content } : {}),
        ...(rest.clientRequestId ? { clientRequestId: rest.clientRequestId } : {}),
        ...(rest.testMode ? { testMode: rest.testMode } : {}),
        ...(rest.live ? { live: true } : {}),
        ...(rest.memorySubject ? { memorySubject: rest.memorySubject } : {}),
        ...(rest.memoryTemporary ? { memoryTemporary: true } : {}),
      },
      {
        headers: this.scopeHeaders({ projectId, environmentId, workspaceTenantId }),
        ...(rest.clientRequestId ? { idempotencyKey: rest.clientRequestId } : {}),
      },
    );
  }

  async listSessions(
    options: {
      limit?: number;
      cursor?: string;
      agentId?: string;
      mode?: "live" | "draft";
      archived?: "false" | "true" | "only" | "all";
      includeArchived?: boolean;
      includeChildren?: boolean;
      q?: string;
      search?: string;
    } & ScopeOptions = {},
  ) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) {
      if (key === "projectId" || key === "environmentId" || key === "workspaceTenantId") continue;
      if (value !== undefined && value !== false && value !== "") query.set(key, String(value));
    }
    const suffix = query.size ? `?${query}` : "";
    const payload = await this.request<{ sessions: Session[]; nextCursor?: string | null }>(
      "GET",
      `/v1/sessions${suffix}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
    return { sessions: payload.sessions, ...(payload.nextCursor ? { nextCursor: payload.nextCursor } : {}) };
  }

  listChats(options: {
    limit?: number;
    cursor?: string;
    agentId?: string;
    mode?: "live" | "draft";
    archived?: "false" | "true" | "only" | "all";
    q?: string;
    search?: string;
  } & ScopeOptions = {}) {
    return this.listSessions(options);
  }

  searchChats(q: string, options: { limit?: number; cursor?: string; agentId?: string; mode?: "live" | "draft" } & ScopeOptions = {}) {
    return this.listSessions({ ...options, q });
  }

  getSession(id: string, options: { limit?: number; before?: string; after?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.before) query.set("before", options.before);
    if (options.after) query.set("after", options.after);
    const suffix = query.size ? `?${query}` : "";
    return this.request<ChatDetail>(
      "GET",
      `/v1/sessions/${encodeURIComponent(id)}${suffix}`,
    );
  }

  getChat(id: string, options: { limit?: number; before?: string; after?: string } = {}) {
    return this.getSession(id, options);
  }

  updateSession(
    id: string,
    patch: {
      model?: string | ChatModelSelection | null;
      title?: string | null;
      archived?: boolean;
      expectedRevision?: number;
    },
    options: { ifMatch?: number } = {},
  ) {
    return this.request<{ session: Session; revision?: number }>(
      "PATCH",
      `/v1/sessions/${encodeURIComponent(id)}`,
      patch,
      options.ifMatch !== undefined
        ? { headers: { "if-match": String(options.ifMatch) } }
        : {},
    );
  }

  updateChat(
    id: string,
    patch: {
      model?: string | ChatModelSelection | null;
      title?: string | null;
      archived?: boolean;
      expectedRevision?: number;
    },
    options: { ifMatch?: number } = {},
  ) {
    return this.updateSession(id, patch, options);
  }

  archiveChat(id: string) {
    return this.request<{ session: Session; archived: boolean }>(
      "POST",
      `/v1/sessions/${encodeURIComponent(id)}/archive`,
      {},
    );
  }

  restoreChat(id: string) {
    return this.request<{ session: Session; archived: boolean }>(
      "POST",
      `/v1/sessions/${encodeURIComponent(id)}/restore`,
      {},
    );
  }

  deleteChat(id: string) {
    return this.request<{ deleted: boolean; sessionId: string; cancelledRuns?: number }>(
      "DELETE",
      `/v1/sessions/${encodeURIComponent(id)}`,
    );
  }

  sendSessionMessage(
    id: string,
    content: string,
    options: {
      idempotencyKey?: string;
      clientRequestId?: string;
      model?: string | ChatModelSelection;
    } = {},
  ) {
    return this.request<ChatTurn>(
      "POST",
      `/v1/sessions/${encodeURIComponent(id)}/messages`,
      {
        content,
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        ...(options.clientRequestId ? { clientRequestId: options.clientRequestId } : {}),
        ...(options.model ? { model: options.model } : {}),
      },
      {
        ...(options.clientRequestId ? { idempotencyKey: options.clientRequestId } : {}),
      },
    );
  }

  sendChatMessage(
    id: string,
    content: string,
    options: {
      idempotencyKey?: string;
      clientRequestId?: string;
      model?: string | ChatModelSelection;
    } = {},
  ) {
    return this.sendSessionMessage(id, content, options);
  }

  retryChat(
    id: string,
    options: { runId?: string; clientRequestId?: string; model?: string | ChatModelSelection } = {},
  ) {
    return this.request<ChatTurn>(
      "POST",
      `/v1/sessions/${encodeURIComponent(id)}/retry`,
      {
        ...(options.runId ? { runId: options.runId } : {}),
        ...(options.clientRequestId ? { clientRequestId: options.clientRequestId } : {}),
        ...(options.model ? { model: options.model } : {}),
      },
    );
  }

  continueChat(id: string, options: { clientRequestId?: string } = {}) {
    return this.request<ChatTurn>(
      "POST",
      `/v1/sessions/${encodeURIComponent(id)}/continue`,
      {
        ...(options.clientRequestId ? { clientRequestId: options.clientRequestId } : {}),
      },
    );
  }

  stopChat(id: string, reason?: string) {
    return this.request<{ sessionId: string; stopped: boolean; runId: string | null; status?: string }>(
      "POST",
      `/v1/sessions/${encodeURIComponent(id)}/stop`,
      { ...(reason ? { reason } : {}) },
    );
  }

  getSessionTranscript(id: string, options: { limit?: number; before?: string; after?: string } = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.before) query.set("before", options.before);
    if (options.after) query.set("after", options.after);
    const suffix = query.size ? `?${query}` : "";
    return this.request<{ sessionId: string; messages: Array<Record<string, unknown>>; nextCursor?: string }>(
      "GET",
      `/v1/sessions/${encodeURIComponent(id)}/transcript${suffix}`,
    );
  }

  getSessionTree(id: string) {
    return this.request<{ sessions: Array<Record<string, unknown>> }>(
      "GET",
      `/v1/sessions/${encodeURIComponent(id)}/tree`,
    );
  }

  forkSession(id: string, atSequence?: number, title?: string) {
    return this.request<{ sessionId: string; sourceSessionId: string; atSequence: number; title?: string | null }>(
      "POST",
      `/v1/sessions/${encodeURIComponent(id)}/fork`,
      { ...(atSequence !== undefined ? { atSequence } : {}), ...(title ? { title } : {}) },
    );
  }

  async *streamChatEvents(id: string, options: StreamOptions = {}): AsyncGenerator<RunEvent> {
    yield* this.streamSessionEvents(id, options);
  }

  rememberMemoryRecord(input: Record<string, unknown>, options: ScopeOptions & RequestOptions = {}) {
    const headers = { ...this.scopeHeaders(options), ...(options.headers ?? {}) };
    return this.request<{ receipt: Record<string, unknown> }>("POST", "/v1/memory/records", input, {
      ...options,
      ...(Object.keys(headers).length ? { headers } : {}),
    });
  }

  listMemoryRecords(options: ScopeOptions & {
    storeId: string;
    subjectType?: string;
    subjectId?: string;
    categoryId?: string;
    limit?: number;
    cursor?: string;
  }) {
    const query = new URLSearchParams({ storeId: options.storeId });
    if (options.subjectType) query.set("subjectType", options.subjectType);
    if (options.subjectId) query.set("subjectId", options.subjectId);
    if (options.categoryId) query.set("categoryId", options.categoryId);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    return this.request<{ records: Record<string, unknown>[]; nextCursor: string | null; truncated: boolean }>(
      "GET",
      `/v1/memory/records?${query}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  inspectMemoryRecord(id: string, options: ScopeOptions = {}) {
    return this.request<{ record: Record<string, unknown> }>(
      "GET",
      `/v1/memory/records/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  correctMemoryRecord(
    id: string,
    input: Record<string, unknown>,
    options: ScopeOptions & RequestOptions & { ifMatch: string },
  ) {
    const headers = {
      ...this.scopeHeaders(options),
      ...(options.headers ?? {}),
      "if-match": options.ifMatch,
    };
    return this.request<{ receipt: Record<string, unknown> }>(
      "PATCH",
      `/v1/memory/records/${encodeURIComponent(id)}`,
      input,
      { ...options, headers },
    );
  }

  forgetMemoryRecord(
    id: string,
    options: ScopeOptions & RequestOptions & { ifMatch: string },
  ) {
    const headers = {
      ...this.scopeHeaders(options),
      ...(options.headers ?? {}),
      "if-match": options.ifMatch,
    };
    return this.request<{ receipt: Record<string, unknown> }>(
      "DELETE",
      `/v1/memory/records/${encodeURIComponent(id)}`,
      undefined,
      { ...options, headers },
    );
  }

  getMemoryDeletionStatus(id: string, options: ScopeOptions = {}) {
    return this.request<{ deletion: Record<string, unknown> }>(
      "GET",
      `/v1/memory/deletions/${encodeURIComponent(id)}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  recallMemory(input: Record<string, unknown>, options: ScopeOptions = {}) {
    return this.request<{
      items: Record<string, unknown>[];
      formatted: string;
      estimatedTokens: number;
      truncated: boolean;
    }>("POST", "/v1/memory/recall", input, { headers: this.scopeHeaders(options) });
  }

  listMemoryActivity(
    options: ScopeOptions & {
      storeId?: string;
      subjectType?: string;
      subjectId?: string;
      recordId?: string;
      limit?: number;
    } = {},
  ) {
    const query = new URLSearchParams();
    if (options.storeId) query.set("storeId", options.storeId);
    if (options.subjectType) query.set("subjectType", options.subjectType);
    if (options.subjectId) query.set("subjectId", options.subjectId);
    if (options.recordId) query.set("recordId", options.recordId);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    return this.request<{ activity: Record<string, unknown>[] }>(
      "GET",
      `/v1/memory/activity${query.size ? `?${query}` : ""}`,
      undefined,
      { headers: this.scopeHeaders(options) },
    );
  }

  getWebSearch() { return this.request<Record<string, unknown>>("GET", "/v1/web-search"); }
  updateWebSearch(input: Record<string, unknown>) { return this.request<Record<string, unknown>>("PUT", "/v1/web-search", input); }
  testWebSearch(input: Record<string, unknown> = {}) { return this.request<{ ok: boolean; provider: string; resultCount: number; latencyMs: number }>("POST", "/v1/web-search/test", input); }
  getWebSearchUsage() { return this.request<{ usage: Record<string, number>; settings: Record<string, unknown> }>("GET", "/v1/web-search/usage"); }
  deleteWebSearchCredential(provider: string) { return this.request<Record<string, unknown>>("DELETE", `/v1/web-search/credentials/${encodeURIComponent(provider)}`); }

  getRun(id: string) { return this.request<{ run: Run; events: RunEvent[] }>("GET", `/v1/runs/${encodeURIComponent(id)}`); }
  getRunEvents(id: string) { return this.request<{ events: RunEvent[] }>("GET", `/v1/runs/${encodeURIComponent(id)}/events`); }

  async getRunTrajectory(
    id: string,
    options: ScopeOptions & RequestOptions & { format?: AtifV2Format } = {},
  ): Promise<AtifV2Trajectory> {
    const format: AtifV2Format = options.format ?? "atif-v2";
    const query = new URLSearchParams({ format });
    const path = `/v1/runs/${encodeURIComponent(id)}/trajectory?${query.size ? query.toString() : ""}`;
    const { ndjson, records } = await this.requestNdjson(path, {
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
      headers: this.scopeHeaders(options) ?? {},
    });
    return { format, schemaVersion: "ATIF-v2.0", ndjson, records };
  }

  cancelRun(id: string, reason?: string) { return this.request<{ runId: string; status: string }>("POST", `/v1/runs/${encodeURIComponent(id)}/cancel`, { ...(reason ? { reason } : {}) }); }
  approveRun(id: string, approved: boolean, reason?: string) { return this.request<{ runId: string; status: string }>("POST", `/v1/runs/${encodeURIComponent(id)}/approve`, { approved, ...(reason ? { reason } : {}) }); }

  async *streamRunEvents(id: string, options: StreamOptions = {}): AsyncGenerator<RunEvent> {
    yield* this.streamEvents(`/v1/runs/${encodeURIComponent(id)}/events/stream`, options);
  }

  async *streamSessionEvents(id: string, options: StreamOptions = {}): AsyncGenerator<RunEvent> {
    yield* this.streamEvents(`/v1/sessions/${encodeURIComponent(id)}/events/stream`, options);
  }

  private async *streamEvents(path: string, options: StreamOptions): AsyncGenerator<RunEvent> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      headers: {
        authorization: await this.authorization(),
        accept: "text/event-stream",
        ...(options.lastEventId ? { "last-event-id": options.lastEventId } : {}),
      },
      signal: options.signal,
    });
    if (!response.ok || !response.body) {
      const payload = await response.json().catch(() => null);
      throw agentServerError(response.status, payload, `agent server stream failed: HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const event: Partial<RunEvent> = {};
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) event.id = line.slice(4);
          else if (line.startsWith("event: ")) event.type = line.slice(7);
          else if (line.startsWith("data: ")) {
            try { event.data = JSON.parse(line.slice(6)); } catch { event.data = line.slice(6); }
          }
        }
        if (event.type) yield event as RunEvent;
        index = buffer.indexOf("\n\n");
      }
    }
  }
}

export * from "./typed.js";
