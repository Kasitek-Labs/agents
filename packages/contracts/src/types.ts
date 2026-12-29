import type {
  ApprovalPolicy,
  ContextFork,
  ContextPolicy,
  HandoffTarget,
  JsonObject,
  JsonSchema,
  JsonValue,
  ModelCapabilities,
  ModelFallback,
  RetrievalConfig,
  RunIdentity,
  ToolDefinition,
  ToolAnnotations,
  ToolRisk,
  ToolSource,
} from "@kasitek/runtime";
import type { CitationMode } from "../../core/src/knowledge/contracts.js";

/** Context policy as persisted in an agent version. Summarizers are host functions. */
export type StoredContextPolicy = Omit<ContextPolicy, "summarizer">;

export type HttpToolAuthResolved =
  | { type: "none" }
  | { type: "bearer"; token: string; headerName?: string; prefix?: string }
  | { type: "api_key"; location: "header" | "query"; name: string; value: string }
  | { type: "basic"; username: string; password: string }
  | { type: "custom_headers"; headers: Record<string, string> };

export type HttpActionMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type HttpActionFieldType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "array"
  | "object";

export interface HttpActionInputField {
  name: string;
  type: HttpActionFieldType;
  description?: string;
  required?: boolean;
  default?: JsonValue;
  enum?: JsonValue[];
  properties?: HttpActionInputField[];
  items?: Omit<HttpActionInputField, "name" | "required">;
}

export type HttpActionValueSource =
  | { source: "input"; input: string }
  | { source: "fixed"; value: JsonValue }
  | { source: "context"; field: "tenantId" | "runId" | "callId" | "principalId" };

export type HttpActionBodySpec =
  | { mode: "none" }
  | {
      mode: "json";
      template?: JsonObject;
      fields?: Record<string, HttpActionValueSource>;
    }
  | {
      mode: "form";
      fields: Record<string, HttpActionValueSource>;
    };

export interface HttpActionResponseSpec {
  rootPath?: string;
  fields?: Record<string, string>;
  outputSchema?: JsonSchema;
  previewMaxBytes?: number;
}

export interface HttpActionPaginationSpec {
  mode: "cursor";
  cursorParam: string;
  cursorLocation?: "query" | "header";
  nextCursorPath: string;
  itemsPath?: string;
  maxPages?: number;
  maxTotalBytes?: number;
}

export interface HttpActionSourceMeta {
  kind: "manual" | "openapi" | "curl";
  operationId?: string;
  specDigest?: string;
  importedAt?: string;
}

export interface HttpActionSpec {
  method: HttpActionMethod;
  pathTemplate: string;
  inputs: HttpActionInputField[];
  pathParams?: Record<string, HttpActionValueSource>;
  queryParams?: Record<string, HttpActionValueSource>;
  headers?: Record<string, HttpActionValueSource>;
  body?: HttpActionBodySpec;
  response?: HttpActionResponseSpec;
  pagination?: HttpActionPaginationSpec;
  source?: HttpActionSourceMeta;
}

export interface ToolConfig {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  kind: "echo" | "http" | "mcp" | "custom";
  execute?: ToolDefinition["execute"];
  source?: ToolSource;
  risk?: ToolRisk;
  connectionId?: string;
  target?: string;
  displayName?: string;
  mcpServerName?: string;
  mcpToolName?: string;
  annotations?: ToolAnnotations;
  url?: string;
  method?: "POST" | "GET" | "PUT" | "PATCH" | "DELETE";
  allowedHosts?: readonly string[];
  requiredGrants?: readonly string[];
  requiresApproval?: boolean | ((args: JsonObject, identity: RunIdentity) => boolean);
  timeoutMs?: number;
  /** Declared external cost per execution, recorded as usage (AGT-58). */
  costPerCallUsd?: number;
  /** Host-browser execution: invoked in the embedding client, not on the server (AGT-28). */
  frontend?: boolean;
  /** Durable user interaction: executor creates a persisted request and waits for a committed response (AGT-29). */
  interaction?: boolean;
  secretRef?: string;
  authToken?: string;
  signingSecretRef?: string;
  signingSecret?: string;
  outputSchema?: JsonSchema;
  retry?: {
    mode?: "deduplicated" | "manual" | "none";
    maxAttempts?: number;
    backoffMs?: number;
  };
  idempotencyHeader?: string;
  mcp?: JsonObject;
  httpAuth?: HttpToolAuthResolved;
  approvedOrigin?: string;
  maxResponseBytes?: number;
  totalDeadlineMs?: number;
  allowPrivateUrls?: boolean;
  httpAction?: HttpActionSpec;
}

export interface DelegateConfig {
  agentId: string;
  name?: string;
  description?: string;
  mode?: "task" | "session";
  context?: ContextFork;
}

export type MemoryMode = "exact" | "lexical" | "semantic" | "hybrid";
export type MemoryStoreKind = "in-memory" | "sqlite" | "postgres" | "pgvector";
export type MemoryDurability = "none" | "file" | "database";

export interface MemoryEmbeddingConfig {
  provider: string;
  model: string;
  modelVersion: string;
  dimensions: number;
  remote: boolean;
  /** Logical secret_ref id, never a credential value. */
  secretRef?: string;
}

export interface MemoryBindingCategoryRef {
  categoryId: string;
  version: number;
}

export interface MemoryBindingLimits {
  maxEntries?: number;
  maxTokens?: number;
  minSimilarity?: number;
}

export interface AgentVersionConfig {
  instructions: string;
  /** Default user tuning. Lower authority than the agent role. */
  tuning?: string;
  /** Built-in tools enabled for this agent, e.g. "system_health". */
  builtinTools?: readonly string[];
  /** Per-agent web search provider override. Falls back to the workspace default. */
  webSearchProvider?: "tavily" | "brave" | "exa";
  model: {
    model: string;
    /** Legacy provider preset hint. New bindings use connectionId. */
    provider?: string;
    /** Opaque Agent Server provider connection ID selected for this agent revision. */
    connectionId?: string;
    maxOutputTokens?: number;
    temperature?: number;
    /** Provider reasoning effort level resolved from a chat selection or draft override. */
    reasoningEffort?: string;
    /** Ordered fallback models tried once each after the primary fails (AGT-58). */
    fallbacks?: readonly ModelFallback[];
    /** Require structured-output support from the served model. */
    structuredOutput?: boolean;
    /** Require tool-calling support from the served model. */
    toolSupport?: boolean;
    /** Data-residency constraint for the served model (e.g. "eu"). */
    dataLocation?: string;
    /** Resolved model context window. Persisted when the model is selected. */
    contextWindow?: number;
    /** Resolved model capability metadata. */
    capabilities?: ModelCapabilities;
  };
  tools?: readonly ToolConfig[];
  toolIds?: readonly string[];
  /** How MCP tool catalogs are exposed. Defaults to auto. */
  toolMode?: "auto" | "direct" | "search";
  /** Approval policy for every tool call. */
  approvalPolicy?: ApprovalPolicy;
  /** Maximum catalog tools that can be loaded in one run. Defaults to 20. */
  maxLoadedTools?: number;
  /** Tool names or globs that should always be loaded directly. */
  alwaysLoadTools?: readonly string[];
  handoffs?: readonly HandoffTarget[];
  delegates?: readonly DelegateConfig[];
  limits?: JsonObject;
  sessionPolicy?: {
    maxDepth?: number;
    maxFanOut?: number;
    maxConcurrentSessions?: number;
    maxHandoffs?: number;
    maxMessageBytes?: number;
    maxMailbox?: number;
    reserveRatio?: number;
    reserveCapTokens?: number;
    delivery?: "next-turn" | "interrupt" | "manual";
    allowedAgentIds?: string[];
  };
  /** Preferred name for the child-session context fork. */
  handoffContext?: ContextFork;
  /** @deprecated Use handoffContext. Kept as a one-release compatibility alias. */
  context?: ContextFork;
  /** Runtime context budget, compaction, and summarization policy. */
  contextPolicy?: StoredContextPolicy;
  metadata?: JsonObject;
  /** Knowledge bases attached directly on the agent version config. */
  knowledgeBaseIds?: readonly string[];
  /** Runtime retrieval configuration (limit, filters, required evidence). */
  retrieval?: RetrievalConfig;
  /** Citation visibility for this agent. */
  citationMode?: CitationMode;
  /** Logical reference to a registered memory binding (no credentials). */
  memoryBindingId?: string;
  /**
   * Opt a version out of the default conversational answer instruction (#159).
   * The default applies only to user-facing Live/Draft chat turns and is on
   * unless explicitly set to `false`; strict-JSON pipelines and evaluators
   * should opt out.
   */
  communicationRule?: boolean;
}

export interface AgentRow {
  id: string;
  tenant_id: string;
  name: string;
  created_at: Date;
  updated_at: Date;
}

export interface AgentVersionRow {
  id: string;
  agent_id: string;
  version: number;
  config: AgentVersionConfig;
  config_hash: string;
  published: boolean;
  created_at: Date;
}

export interface RunRow {
  id: string;
  tenant_id: string;
  principal_id: string;
  session_id: string;
  agent_id: string;
  agent_version_id: string;
  status: string;
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
  state: Record<string, unknown> | null;
  pending_approvals: Record<string, unknown>[];
  base_sequence?: string | number | null;
  committed_sequence?: string | number | null;
  idempotency_key: string | null;
  client_request_id?: string | null;
  attempt?: number;
  retry_of_run_id?: string | null;
  resolved_model?: string | null;
  provider?: Record<string, unknown> | null;
  draft_id?: string | null;
  draft_revision?: number | null;
  config_hash?: string | null;
  mode?: "live" | "draft" | null;
  ephemeral_deployment_id?: string | null;
  deployment_id?: string | null;
  agent_version?: number | null;
  version_source?: "pinned" | "active" | "draft" | null;
  parent_run_id?: string | null;
  root_run_id?: string | null;
  depth?: number;
  session_turn?: number | null;
  created_at: Date;
  updated_at: Date;
}

/** A named JSON Schema definition bundled with an application manifest. */
export type ApplicationSchemaDefinition = JsonObject;

export interface ApplicationToolManifest {
  name: string;
  transport: "mcp" | "http";
  input: string;
  output: string;
  effect: "read" | "write" | "destructive" | "external" | "financial" | "admin";
  retry?: "deduplicated" | "manual" | "none" | JsonObject;
  connectionId?: string;
  risk?: ToolRisk;
}

export interface ApplicationClientToolManifest {
  name: string;
  input: string;
  output?: string;
}

export interface ApplicationComponentManifest {
  name: string;
  props: string;
  response: string;
}

/**
 * Versioned application manifest (AGT-10). A manifest is pure data: schema
 * references, transports and effects. It never carries endpoint secrets or
 * executable payloads, and it grants no access by itself.
 */
export interface ApplicationManifest {
  kind: "Application";
  name: string;
  version: string;
  title?: string;
  description?: string;
  identityModes?: readonly ("delegated-user" | "service")[];
  connection?: string;
  tools?: readonly ApplicationToolManifest[];
  clientTools?: readonly ApplicationClientToolManifest[];
  components?: readonly ApplicationComponentManifest[];
  events?: readonly string[];
  schemas?: Readonly<Record<string, ApplicationSchemaDefinition>>;
}

export interface ApplicationError {
  path: string;
  code: string;
  message: string;
}

export interface DeploymentRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  version_id: string;
  name: string;
  created_at: Date;
}
