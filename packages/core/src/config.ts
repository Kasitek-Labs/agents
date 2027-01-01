import type { RunSource } from "@kasitek/runtime";
import { z } from "zod";
import type { CitationMode } from "./knowledge/contracts.js";
import { MCP_OAUTH_FAMILIES, oauthEnvNames } from "./mcp/oauth-apps.js";
import type { McpOAuthAppConfig } from "./mcp/types.js";
import type { McpRegistrySyncConfig } from "./mcp/registry-types.js";

export interface EngineConnectionConfig {
  baseUrl: string;
  token: string;
  tenantId?: string;
  workerSecret?: string;
}

export interface UiConfig {
  sessionSecret: string;
  sessionTtlSeconds: number;
  secureCookies: boolean;
}

export interface KnowledgeConfig {
  storage: {
    backend: "local" | "s3";
    dir: string;
    s3?: {
      endpoint?: string;
      bucket: string;
      region: string;
      accessKeyId: string;
      secretAccessKey: string;
      forcePathStyle: boolean;
      signedUrlTtlSeconds: number;
    };
  };
  embedding: {
    provider: "openai" | "deterministic" | "gemini" | "cohere" | "local";
    baseUrl?: string;
    apiKey?: string;
    model: string;
    dimensions: number;
    batchSize: number;
    concurrency: number;
    maxRetries: number;
    maxInputTokens: number;
  };
  chunkSize: number;
  chunkOverlap: number;
  maxFileBytes: number;
  allowedMimeTypes: string[];
  ocr?: { endpoint: string; apiKey?: string; timeoutMs: number };
  malwareScan?: { endpoint: string; apiKey?: string; timeoutMs: number };
  queryRewrite?: { endpoint: string; apiKey?: string; timeoutMs: number };
  reranker?: {
    provider: "lexical" | "http";
    endpoint?: string;
    apiKey?: string;
    model?: string;
    timeoutMs: number;
  };
  cache: { ttlMs: number; maxEntries: number };
  redaction: { enabled: boolean; pii: boolean; secrets: boolean };
  citationMode: CitationMode;
  maxSearchLimit: number;
  retentionDays: number;
  exactSearchThreshold: number;
  indexBackend: "pgvector" | "qdrant";
  qdrant?: { url: string; apiKey?: string; collectionPrefix: string };
}

export interface McpConfig {
  enabled: boolean;
  catalogueEnabled: boolean;
  allowPrivateUrls: boolean;
  requestTimeoutMs: number;
  maxConnectionsPerTenant: number;
  discoveryCacheTtlMs: number;
  /** Deployment-level OAuth apps keyed by official provider family. */
  oauthApps?: Record<string, McpOAuthAppConfig>;
  /** Optional Official MCP Registry on-demand sync configuration (enabled by default). */
  registrySync?: Partial<McpRegistrySyncConfig>;
}

export interface ServerConfig {
  port: number;
  databaseUrl: string;
  apiKey: string;
  tenantId: string;
  principalId: string;
  tenantName?: string;
  principalName?: string;
  role?: "admin" | "user";
  executionMode: "inline" | "queue" | "engine";
  model: {
    mode?: "provider" | "deterministic";
    apiKey: string;
    baseUrl?: string;
    model: string;
    timeoutMs?: number;
    maxRetries?: number;
    fallbackModel?: string;
    circuitFailureThreshold?: number;
    allowedDataLocations?: string[];
    workspaceBudgetUsd?: number;
    circuitCooldownMs?: number;
  };
  workerId: string;
  rateLimitPerMinute: number;
  rateLimitStore: "memory" | "postgres";
  maxConcurrentRequests: number;
  maxRequestsPerSocket: number;
  requestTimeoutMs: number;
  dbPoolMax: number;
  engine?: EngineConnectionConfig;
  /** Per-tenant engine deployments; falls back to `engine` when absent. */
  engines?: Record<string, EngineConnectionConfig>;
  ui?: UiConfig;
  /** Explicit operator-approved browser origins allowed to call the API directly. */
  corsAllowedOrigins: string[];
  registrationMode: "setup" | "invite" | "open" | "closed";
  secretsKey?: string;
  /** Optional memory subsystem (capability discovery only; absent = disabled). */
  memory?: { enabled?: boolean };
  knowledge?: KnowledgeConfig;
  mcp?: McpConfig;
  publicBaseUrl?: string;
  smtpUrl?: string;
  resendApiKey?: string;
  mailFrom?: string;
  passwordResetTtlSeconds?: number;
  passwordResetDebugReturnLink?: boolean;
  bootstrapAdminEmail?: string;
  bootstrapAdminPassword?: string;
  bootstrapAdminName?: string;
  /** Optional embedded/versioned build identity reported by readiness; omitted when unavailable. */
  buildId?: string;
  /** Immutable image/build digest configured by the deployment, never invented. */
  buildDigest?: string;
  /** Optional server version override; defaults to the package version. */
  serverVersion?: string;
  /** Versioned test-only scope state/seed/reset capability for persistent evaluation servers. */
  evaluationTestCapabilities?: boolean;
  approvalWebhookUrl?: string;
  approvalWebhookSecret?: string;
  maxPendingApprovalsPerTenant?: number;
  approvalDecisionsPerMinute?: number;
  /** Optional deterministic source for run/message IDs and timestamps. */
  runSource?: RunSource;
  /** Plan 7: restore/rehearsal quarantine flag (fail closed outbound effects). */
  outboundEffectsDisabled?: boolean;
  /** Plan 7: optional private connectivity connector pilot. */
  privateConnectivity?: { enabled: boolean };
  /** Plan 7: optional enterprise identity/secret-resolver adapters. */
  enterprise?: { identityEnabled?: boolean; secretResolversEnabled?: boolean };
  /** Plan 7: whether the API runs evaluation work inline (default true). */
  evaluationWorkerInline?: boolean;
  /** Model provider connection policy and discovery cache tuning. */
  providers?: {
    /** Operator approval for local/private inference endpoints on the server network. */
    allowLocalEndpoints: boolean;
    modelDiscoveryCacheTtlMs?: number;
    modelDiscoveryMaxModels?: number;
  };
  /**
   * Explicit self-hosted opt-in for KasiTek-hosted free inference. Absent means
   * the managed provider preset is unavailable and standalone operation is
   * unchanged. The upstream provider key is never configured on this server.
   */
  managedInference?: {
    endpointUrl: string;
  };
  /**
   * Explicit self-hosted opt-in for KasiTek-hosted managed web search. Absent
   * means the managed remote search provider is unavailable and standalone
   * BYOK operation is unchanged. Only a scoped workspace grant is stored.
   */
  managedSearch?: {
    endpointUrl: string;
  };
  /**
   * Explicit self-hosted opt-in for Nexus Cloud product entitlement
   * enforcement. When configured, paired tenants fetch the signed product
   * snapshot from the paired Cloud API and enforce agent/channel/feature
   * limits at API and execution boundaries. Absent means standalone operation
   * is unchanged.
   */
  managedEntitlements?: {
    endpointUrl: string;
  };
  /** Optional one-time startup cloud enrollment configuration. */
  enrollment?: {
    token: string;
    issuer: string;
    preset?: "readonly" | "operator" | "full";
    permissions?: string[];
  };
}

const emptyToUndefined = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  PORT: z.coerce.number().int().positive().max(65535).default(3100),
  SERVER_API_KEY: z.string().min(1).default("dev-key"),
  SERVER_TENANT_ID: z.string().min(1).default("tenant-dev"),
  SERVER_PRINCIPAL_ID: z.string().min(1).default("principal-dev"),
  SERVER_TENANT_NAME: z.string().min(1).default("Development tenant"),
  SERVER_PRINCIPAL_NAME: z.string().min(1).default("Development principal"),
  SERVER_PRINCIPAL_ROLE: z.enum(["admin", "user"]).default("user"),
  EXECUTION_MODE: z.enum(["inline", "queue", "engine"]).default("inline"),
  MODEL_MODE: z.enum(["provider", "deterministic"]).default("provider"),
  OPENAI_API_KEY: z.string().optional(),
  OPENROUTER_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional(),
  ),
  OPENAI_MODEL: z.string().min(1).optional(),
  MODEL_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  MODEL_MAX_RETRIES: z.coerce.number().int().nonnegative().default(1),
  MODEL_FALLBACK: z.string().min(1).optional(),
  ALLOWED_DATA_LOCATIONS: z.string().optional(),
  WORKSPACE_BUDGET_USD: z.coerce.number().positive().optional(),
  OUTBOUND_EFFECTS_DISABLED: z.enum(["true", "false"]).optional(),
  PRIVATE_CONNECTIVITY_ENABLED: z.enum(["true", "false"]).optional(),
  ENTERPRISE_IDENTITY_ENABLED: z.enum(["true", "false"]).optional(),
  ENTERPRISE_SECRET_RESOLVERS_ENABLED: z.enum(["true", "false"]).optional(),
  EVALUATION_WORKER_INLINE: z.enum(["true", "false"]).optional(),
  MODEL_CIRCUIT_FAILURES: z.coerce.number().int().positive().default(5),
  MODEL_CIRCUIT_COOLDOWN_MS: z.coerce.number().int().positive().default(30_000),
  KASIAI_MODEL: z.string().min(1).optional(),
  WORKER_ID: z.string().min(1).optional(),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().nonnegative().default(600),
  RATE_LIMIT_STORE: z.enum(["memory", "postgres"]).default("memory"),
  APPROVAL_WEBHOOK_URL: z.string().url().optional(),
  APPROVAL_WEBHOOK_SECRET: z.string().optional(),
  MAX_PENDING_APPROVALS_PER_TENANT: z.coerce.number().int().positive().default(100),
  APPROVAL_DECISIONS_PER_MINUTE: z.coerce.number().int().positive().default(120),
  MAX_CONCURRENT_REQUESTS: z.coerce.number().int().positive().default(200),
  MAX_REQUESTS_PER_SOCKET: z.coerce.number().int().positive().default(1000),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  ENGINE_URL: z.string().url().optional(),
  ENGINE_TOKEN: z.string().optional(),
  ENGINE_TENANT_ID: z.string().min(1).optional(),
  ENGINE_WORKER_SECRET: z.string().optional(),
  ENGINE_TENANTS_JSON: z.string().optional(),
  CORS_ALLOWED_ORIGINS: z.string().optional(),
  UI_SESSION_SECRET: z.string().min(32).optional(),
  UI_SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(28_800),
  UI_SECURE_COOKIES: z.enum(["true", "false"]).optional(),
  REGISTRATION_MODE: z.enum(["setup", "invite", "open", "closed"]).default("setup"),
  SECRETS_KEY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(32).optional(),
  ),
  KNOWLEDGE_STORAGE_BACKEND: z.enum(["local", "s3"]).default("local"),
  KNOWLEDGE_STORAGE_DIR: z.string().min(1).default("./data/knowledge"),
  KNOWLEDGE_S3_ENDPOINT: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional(),
  ),
  KNOWLEDGE_S3_BUCKET: z.string().optional(),
  KNOWLEDGE_S3_REGION: z.string().default("us-east-1"),
  KNOWLEDGE_S3_ACCESS_KEY_ID: z.string().optional(),
  KNOWLEDGE_S3_SECRET_ACCESS_KEY: z.string().optional(),
  KNOWLEDGE_S3_FORCE_PATH_STYLE: z.enum(["true", "false"]).default("true"),
  KNOWLEDGE_S3_SIGNED_URL_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  KNOWLEDGE_EMBEDDING_PROVIDER: z
    .enum(["openai", "deterministic", "gemini", "cohere", "local"])
    .default("openai"),
  KNOWLEDGE_EMBEDDING_BASE_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional(),
  ),
  KNOWLEDGE_EMBEDDING_API_KEY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().optional(),
  ),
  KNOWLEDGE_EMBEDDING_MODEL: z.string().min(1).default("text-embedding-3-small"),
  KNOWLEDGE_EMBEDDING_DIM: z.coerce.number().int().positive().default(1536),
  KNOWLEDGE_EMBEDDING_BATCH_SIZE: z.coerce.number().int().positive().default(64),
  KNOWLEDGE_EMBEDDING_CONCURRENCY: z.coerce.number().int().positive().default(4),
  KNOWLEDGE_EMBEDDING_MAX_RETRIES: z.coerce.number().int().nonnegative().default(3),
  KNOWLEDGE_EMBEDDING_MAX_INPUT_TOKENS: z.coerce.number().int().positive().default(8191),
  KNOWLEDGE_CHUNK_SIZE: z.coerce.number().int().positive().default(700),
  KNOWLEDGE_CHUNK_OVERLAP: z.coerce.number().int().nonnegative().default(100),
  KNOWLEDGE_MAX_FILE_BYTES: z.coerce.number().int().positive().default(104_857_600),
  KNOWLEDGE_ALLOWED_MIME_TYPES: z
    .string()
    .default(
      "application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.presentationml.presentation,text/plain,text/markdown,text/html,text/csv,application/json,message/rfc822,text/x-markdown,application/xml,text/xml,image/png,image/jpeg,image/tiff,image/webp",
    ),
  KNOWLEDGE_OCR_ENDPOINT: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional(),
  ),
  KNOWLEDGE_OCR_API_KEY: z.string().optional(),
  KNOWLEDGE_OCR_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  KNOWLEDGE_MALWARE_SCAN_ENDPOINT: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional(),
  ),
  KNOWLEDGE_MALWARE_SCAN_API_KEY: z.string().optional(),
  KNOWLEDGE_MALWARE_SCAN_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  KNOWLEDGE_QUERY_REWRITE_ENDPOINT: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional(),
  ),
  KNOWLEDGE_QUERY_REWRITE_API_KEY: z.string().optional(),
  KNOWLEDGE_QUERY_REWRITE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  KNOWLEDGE_RERANKER_PROVIDER: z.enum(["lexical", "http"]).default("lexical"),
  KNOWLEDGE_RERANKER_ENDPOINT: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional(),
  ),
  KNOWLEDGE_RERANKER_API_KEY: z.string().optional(),
  KNOWLEDGE_RERANKER_MODEL: z.string().optional(),
  KNOWLEDGE_RERANKER_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  KNOWLEDGE_CACHE_TTL_MS: z.coerce.number().int().nonnegative().default(30_000),
  KNOWLEDGE_CACHE_MAX_ENTRIES: z.coerce.number().int().positive().default(1000),
  KNOWLEDGE_REDACTION_ENABLED: z.enum(["true", "false"]).default("true"),
  KNOWLEDGE_REDACTION_PII: z.enum(["true", "false"]).default("true"),
  KNOWLEDGE_REDACTION_SECRETS: z.enum(["true", "false"]).default("true"),
  KNOWLEDGE_CITATION_MODE: z.enum(["none", "document", "link", "detailed"]).default("document"),
  KNOWLEDGE_MAX_SEARCH_LIMIT: z.coerce.number().int().positive().max(100).default(20),
  KNOWLEDGE_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  KNOWLEDGE_EXACT_SEARCH_THRESHOLD: z.coerce.number().int().nonnegative().default(5000),
  KNOWLEDGE_INDEX_BACKEND: z.enum(["pgvector", "qdrant"]).default("pgvector"),
  KNOWLEDGE_QDRANT_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional(),
  ),
  KNOWLEDGE_QDRANT_API_KEY: z.string().optional(),
  KNOWLEDGE_QDRANT_COLLECTION_PREFIX: z.string().default("kasitek"),
  PUBLIC_BASE_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional(),
  ),
  MCP_CONNECTIONS_ENABLED: z.enum(["true", "false"]).default("true"),
  MCP_CATALOGUE_ENABLED: z.enum(["true", "false"]).default("true"),
  MCP_ALLOW_PRIVATE_URLS: z.enum(["true", "false"]).default("false"),
  MCP_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  MCP_MAX_CONNECTIONS_PER_TENANT: z.coerce.number().int().positive().default(50),
  MCP_DISCOVERY_CACHE_TTL_MS: z.coerce.number().int().positive().default(300_000),
  MCP_REGISTRY_SYNC_ENABLED: z.enum(["true", "false"]).default("true"),
  MCP_REGISTRY_BASE_URL: z.preprocess(
    emptyToUndefined,
    z.string().url().default("https://registry.modelcontextprotocol.io"),
  ),
  GOOGLE_OAUTH_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  GOOGLE_OAUTH_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  SLACK_OAUTH_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  SLACK_OAUTH_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  GITHUB_OAUTH_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  GITHUB_OAUTH_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  ASANA_OAUTH_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  ASANA_OAUTH_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  PAYPAL_OAUTH_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  PAYPAL_OAUTH_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  BOX_OAUTH_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  BOX_OAUTH_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  META_OAUTH_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  META_OAUTH_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  META_WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  META_WEBHOOK_VERIFY_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  PROVIDER_ALLOW_LOCAL_ENDPOINTS: z.enum(["true", "false"]).default("false"),
  KASITEK_INFERENCE_URL: z.preprocess(
    emptyToUndefined,
    z.string().url().optional(),
  ),
  KASITEK_SEARCH_URL: z.preprocess(
    emptyToUndefined,
    z.string().url().optional(),
  ),
  KASITEK_ENTITLEMENTS_URL: z.preprocess(
    emptyToUndefined,
    z.string().url().optional(),
  ),
  PROVIDER_MODEL_DISCOVERY_CACHE_TTL_MS: z.coerce.number().int().nonnegative().default(300_000),
  PROVIDER_MODEL_DISCOVERY_MAX_MODELS: z.coerce.number().int().positive().max(10_000).default(2_000),
  NEXUS_BUILD_ID: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  NEXUS_BUILD_DIGEST: z.preprocess(
    emptyToUndefined,
    z.string().regex(/^sha256:[a-f0-9]{64}$/i, "NEXUS_BUILD_DIGEST must be an immutable sha256:<64 hex> digest").optional(),
  ),
  NEXUS_SERVER_VERSION: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  NEXUS_EVALUATION_TEST_CAPABILITIES: z.enum(["true", "false"]).default("false"),
  NEXUS_ENROLL_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  NEXUS_ENROLL_ISSUER: z.preprocess(emptyToUndefined, z.string().optional()),
  NEXUS_ENROLL_PRESET: z.preprocess(emptyToUndefined, z.enum(["readonly", "operator", "full"]).optional()),
  NEXUS_ENROLL_PERMISSIONS: z.preprocess(emptyToUndefined, z.string().optional()),
  SMTP_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
  RESEND_API_KEY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
  MAIL_FROM: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(3).optional(),
  ),
  PASSWORD_RESET_TTL_SECONDS: z.coerce.number().int().positive().max(86_400).default(1_800),
  PASSWORD_RESET_DEBUG_RETURN_LINK: z.enum(["true", "false"]).default("false"),
  BOOTSTRAP_ADMIN_EMAIL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().email().optional(),
  ),
  BOOTSTRAP_ADMIN_PASSWORD: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(10).optional(),
  ),
  BOOTSTRAP_ADMIN_NAME: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
});

function normalizeManagedSearchEndpoint(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("KASITEK_SEARCH_URL must be a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("KASITEK_SEARCH_URL must use https or http");
  }
  if (url.username || url.password) {
    throw new Error("KASITEK_SEARCH_URL must not include credentials");
  }
  if (url.search || url.hash) {
    throw new Error("KASITEK_SEARCH_URL must not include a query or fragment");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const loopback =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (url.protocol === "http:" && !loopback) {
    throw new Error("KASITEK_SEARCH_URL must use https, or http on loopback");
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  url.pathname = pathname || "/";
  return url.toString().replace(/\/+$/, "");
}

function normalizeManagedEntitlementsEndpoint(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("KASITEK_ENTITLEMENTS_URL must be a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("KASITEK_ENTITLEMENTS_URL must use https or http");
  }
  if (url.username || url.password) {
    throw new Error("KASITEK_ENTITLEMENTS_URL must not include credentials");
  }
  if (url.search || url.hash) {
    throw new Error("KASITEK_ENTITLEMENTS_URL must not include a query or fragment");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const loopback =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (url.protocol === "http:" && !loopback) {
    throw new Error("KASITEK_ENTITLEMENTS_URL must use https, or http on loopback");
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  url.pathname = pathname || "/";
  return url.toString().replace(/\/+$/, "");
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = envSchema.parse(env);
  // Fail closed in production: never silently run on development defaults.
  if (env.NODE_ENV === "production") {
    if (parsed.SERVER_API_KEY === "dev-key") {
      throw new Error(
        "SERVER_API_KEY is required in production (refusing the development default)",
      );
    }
    if (!parsed.UI_SESSION_SECRET) {
      throw new Error("UI_SESSION_SECRET (32+ characters) is required in production");
    }
    if (parsed.PASSWORD_RESET_DEBUG_RETURN_LINK === "true") {
      throw new Error("PASSWORD_RESET_DEBUG_RETURN_LINK is not allowed in production");
    }
  }
  const enrollToken = parsed.NEXUS_ENROLL_TOKEN?.trim() || undefined;
  const enrollIssuer = parsed.NEXUS_ENROLL_ISSUER?.trim() || undefined;
  if ((enrollToken && !enrollIssuer) || (!enrollToken && enrollIssuer)) {
    throw new Error("NEXUS_ENROLL_TOKEN and NEXUS_ENROLL_ISSUER must be configured together");
  }
  if (enrollToken && (!enrollToken.startsWith("nxe_") || /\s/.test(enrollToken))) {
    throw new Error("NEXUS_ENROLL_TOKEN must be a valid nxe_ enrollment token");
  }
  if (parsed.NEXUS_ENROLL_PRESET && parsed.NEXUS_ENROLL_PERMISSIONS) {
    throw new Error("NEXUS_ENROLL_PRESET and NEXUS_ENROLL_PERMISSIONS cannot both be set");
  }
  const enrollPermissions = parsed.NEXUS_ENROLL_PERMISSIONS
    ?.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (parsed.NEXUS_ENROLL_PERMISSIONS && (!enrollPermissions || enrollPermissions.length === 0)) {
    throw new Error("NEXUS_ENROLL_PERMISSIONS must include at least one permission");
  }
  if (
    (parsed.KASITEK_INFERENCE_URL || parsed.KASITEK_SEARCH_URL || enrollToken) &&
    !parsed.KASITEK_ENTITLEMENTS_URL
  ) {
    throw new Error(
      "KASITEK_ENTITLEMENTS_URL is required when managed inference, managed search or Nexus enrollment is configured",
    );
  }
  const baseUrl =
    parsed.OPENAI_BASE_URL ??
    (parsed.OPENROUTER_API_KEY ? "https://openrouter.ai/api/v1" : undefined);
  const engineSchema = z.object({
    baseUrl: z.string().url(),
    token: z.string().default(""),
    tenantId: z.string().optional(),
    workerSecret: z.string().optional(),
  });
  let engines: Record<string, z.infer<typeof engineSchema>> | undefined;
  if (parsed.ENGINE_TENANTS_JSON) {
    let rawEngines: unknown;
    try {
      rawEngines = JSON.parse(parsed.ENGINE_TENANTS_JSON);
    } catch (cause) {
      throw new Error(
        `ENGINE_TENANTS_JSON is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
    engines = z.record(z.string(), engineSchema).parse(rawEngines);
  }
  const production = env.NODE_ENV === "production";
  const parsedEnv = parsed as unknown as Record<string, string | undefined>;
  const oauthApps: Record<string, McpOAuthAppConfig> = {};
  for (const family of MCP_OAUTH_FAMILIES) {
    const names = oauthEnvNames(family);
    const rawClientId = parsedEnv[names.clientId];
    const rawClientSecret = parsedEnv[names.clientSecret];
    const clientId = typeof rawClientId === "string" ? rawClientId.trim() : "";
    const clientSecret = typeof rawClientSecret === "string" ? rawClientSecret.trim() : "";
    if ((clientId && !clientSecret) || (!clientId && clientSecret)) {
      throw new Error(`${names.clientId} and ${names.clientSecret} must be configured together`);
    }
    if (clientId && clientSecret) {
      const appConfig: McpOAuthAppConfig = { clientId, clientSecret };
      if (family.id === "meta") {
        const embeddedSignupConfigId = parsed.META_WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID?.trim();
        const webhookVerifyToken = parsed.META_WEBHOOK_VERIFY_TOKEN?.trim();
        if (embeddedSignupConfigId) appConfig.embeddedSignupConfigId = embeddedSignupConfigId;
        if (webhookVerifyToken) appConfig.webhookVerifyToken = webhookVerifyToken;
      }
      oauthApps[family.id] = appConfig;
    }
  }
  const mcpEnabled = parsed.MCP_CONNECTIONS_ENABLED === "true";
  if (production && (mcpEnabled || Object.keys(oauthApps).length > 0)) {
    const baseUrl = parsed.PUBLIC_BASE_URL;
    let validHttps = false;
    if (baseUrl) {
      try {
        validHttps = new URL(baseUrl).protocol === "https:";
      } catch {
        validHttps = false;
      }
    }
    if (!validHttps) {
      throw new Error(
        "PUBLIC_BASE_URL must be a configured HTTPS URL in production when MCP connections or deployment OAuth apps are enabled",
      );
    }
  }
  return {
    port: parsed.PORT,
    databaseUrl: parsed.DATABASE_URL,
    apiKey: parsed.SERVER_API_KEY,
    tenantId: parsed.SERVER_TENANT_ID,
    principalId: parsed.SERVER_PRINCIPAL_ID,
    tenantName: parsed.SERVER_TENANT_NAME,
    principalName: parsed.SERVER_PRINCIPAL_NAME,
    role: parsed.SERVER_PRINCIPAL_ROLE,
    ...(parsed.NEXUS_BUILD_ID ? { buildId: parsed.NEXUS_BUILD_ID } : {}),
    ...(parsed.NEXUS_BUILD_DIGEST ? { buildDigest: parsed.NEXUS_BUILD_DIGEST } : {}),
    ...(parsed.NEXUS_SERVER_VERSION ? { serverVersion: parsed.NEXUS_SERVER_VERSION } : {}),
    ...(parsed.NEXUS_EVALUATION_TEST_CAPABILITIES === "true" ? { evaluationTestCapabilities: true } : {}),
    executionMode: parsed.EXECUTION_MODE,
    model: {
      mode: parsed.MODEL_MODE,
      apiKey: parsed.OPENAI_API_KEY ?? parsed.OPENROUTER_API_KEY ?? "",
      ...(baseUrl ? { baseUrl } : {}),
      model: parsed.OPENAI_MODEL ?? parsed.KASIAI_MODEL ?? "gpt-4.1-mini",
      timeoutMs: parsed.MODEL_TIMEOUT_MS,
      maxRetries: parsed.MODEL_MAX_RETRIES,
      ...(parsed.MODEL_FALLBACK ? { fallbackModel: parsed.MODEL_FALLBACK } : {}),
      ...(parsed.ALLOWED_DATA_LOCATIONS
        ? { allowedDataLocations: parsed.ALLOWED_DATA_LOCATIONS.split(",").map((v) => v.trim()).filter(Boolean) }
        : {}),
      ...(parsed.WORKSPACE_BUDGET_USD !== undefined ? { workspaceBudgetUsd: parsed.WORKSPACE_BUDGET_USD } : {}),
      circuitFailureThreshold: parsed.MODEL_CIRCUIT_FAILURES,
      circuitCooldownMs: parsed.MODEL_CIRCUIT_COOLDOWN_MS,
    },
    workerId: parsed.WORKER_ID ?? `worker-${process.pid}`,
    rateLimitPerMinute: parsed.RATE_LIMIT_PER_MINUTE,
    rateLimitStore: parsed.RATE_LIMIT_STORE,
    ...(parsed.APPROVAL_WEBHOOK_URL ? { approvalWebhookUrl: parsed.APPROVAL_WEBHOOK_URL } : {}),
    ...(parsed.APPROVAL_WEBHOOK_SECRET
      ? { approvalWebhookSecret: parsed.APPROVAL_WEBHOOK_SECRET }
      : {}),
    maxPendingApprovalsPerTenant: parsed.MAX_PENDING_APPROVALS_PER_TENANT,
    approvalDecisionsPerMinute: parsed.APPROVAL_DECISIONS_PER_MINUTE,
    maxConcurrentRequests: parsed.MAX_CONCURRENT_REQUESTS,
    maxRequestsPerSocket: parsed.MAX_REQUESTS_PER_SOCKET,
    requestTimeoutMs: parsed.REQUEST_TIMEOUT_MS,
    dbPoolMax: parsed.DB_POOL_MAX,
    ...(parsed.ENGINE_URL
      ? {
          engine: {
            baseUrl: parsed.ENGINE_URL,
            token: parsed.ENGINE_TOKEN ?? "",
            ...(parsed.ENGINE_TENANT_ID ? { tenantId: parsed.ENGINE_TENANT_ID } : {}),
            ...(parsed.ENGINE_WORKER_SECRET ? { workerSecret: parsed.ENGINE_WORKER_SECRET } : {}),
          },
        }
      : {}),
    ...(engines ? { engines } : {}),
    ui: {
      sessionSecret: parsed.UI_SESSION_SECRET ?? "dev-ui-session-secret-change-me",
      sessionTtlSeconds: parsed.UI_SESSION_TTL_SECONDS,
      secureCookies: parsed.UI_SECURE_COOKIES
        ? parsed.UI_SECURE_COOKIES === "true"
        : production,
    },
    corsAllowedOrigins: (parsed.CORS_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((value) => value.trim().replace(/\/+$/, ""))
      .filter(Boolean),
    registrationMode: parsed.REGISTRATION_MODE,
    ...(parsed.SECRETS_KEY ? { secretsKey: parsed.SECRETS_KEY } : {}),
    outboundEffectsDisabled: parsed.OUTBOUND_EFFECTS_DISABLED === "true",
    privateConnectivity: { enabled: parsed.PRIVATE_CONNECTIVITY_ENABLED === "true" },
    enterprise: {
      identityEnabled: parsed.ENTERPRISE_IDENTITY_ENABLED === "true",
      secretResolversEnabled: parsed.ENTERPRISE_SECRET_RESOLVERS_ENABLED === "true",
    },
    ...(parsed.EVALUATION_WORKER_INLINE !== undefined
      ? { evaluationWorkerInline: parsed.EVALUATION_WORKER_INLINE === "true" }
      : {}),
    knowledge: {
      storage: {
        backend: parsed.KNOWLEDGE_STORAGE_BACKEND,
        dir: parsed.KNOWLEDGE_STORAGE_DIR,
        ...(parsed.KNOWLEDGE_STORAGE_BACKEND === "s3"
          ? {
              s3: {
                ...(parsed.KNOWLEDGE_S3_ENDPOINT ? { endpoint: parsed.KNOWLEDGE_S3_ENDPOINT } : {}),
                bucket: parsed.KNOWLEDGE_S3_BUCKET ?? "",
                region: parsed.KNOWLEDGE_S3_REGION,
                accessKeyId: parsed.KNOWLEDGE_S3_ACCESS_KEY_ID ?? "",
                secretAccessKey: parsed.KNOWLEDGE_S3_SECRET_ACCESS_KEY ?? "",
                forcePathStyle: parsed.KNOWLEDGE_S3_FORCE_PATH_STYLE === "true",
                signedUrlTtlSeconds: parsed.KNOWLEDGE_S3_SIGNED_URL_TTL_SECONDS,
              },
            }
          : {}),
      },
      embedding: {
        provider: parsed.KNOWLEDGE_EMBEDDING_PROVIDER,
        ...(parsed.KNOWLEDGE_EMBEDDING_BASE_URL
          ? { baseUrl: parsed.KNOWLEDGE_EMBEDDING_BASE_URL }
          : {}),
        ...(parsed.KNOWLEDGE_EMBEDDING_API_KEY
          ? { apiKey: parsed.KNOWLEDGE_EMBEDDING_API_KEY }
          : {}),
        model: parsed.KNOWLEDGE_EMBEDDING_MODEL,
        dimensions: parsed.KNOWLEDGE_EMBEDDING_DIM,
        batchSize: parsed.KNOWLEDGE_EMBEDDING_BATCH_SIZE,
        concurrency: parsed.KNOWLEDGE_EMBEDDING_CONCURRENCY,
        maxRetries: parsed.KNOWLEDGE_EMBEDDING_MAX_RETRIES,
        maxInputTokens: parsed.KNOWLEDGE_EMBEDDING_MAX_INPUT_TOKENS,
      },
      chunkSize: parsed.KNOWLEDGE_CHUNK_SIZE,
      chunkOverlap: parsed.KNOWLEDGE_CHUNK_OVERLAP,
      maxFileBytes: parsed.KNOWLEDGE_MAX_FILE_BYTES,
      allowedMimeTypes: parsed.KNOWLEDGE_ALLOWED_MIME_TYPES.split(",")
        .map((value) => value.trim())
        .filter(Boolean),
      ...(parsed.KNOWLEDGE_OCR_ENDPOINT
        ? {
            ocr: {
              endpoint: parsed.KNOWLEDGE_OCR_ENDPOINT,
              ...(parsed.KNOWLEDGE_OCR_API_KEY ? { apiKey: parsed.KNOWLEDGE_OCR_API_KEY } : {}),
              timeoutMs: parsed.KNOWLEDGE_OCR_TIMEOUT_MS,
            },
          }
        : {}),
      ...(parsed.KNOWLEDGE_MALWARE_SCAN_ENDPOINT
        ? {
            malwareScan: {
              endpoint: parsed.KNOWLEDGE_MALWARE_SCAN_ENDPOINT,
              ...(parsed.KNOWLEDGE_MALWARE_SCAN_API_KEY
                ? { apiKey: parsed.KNOWLEDGE_MALWARE_SCAN_API_KEY }
                : {}),
              timeoutMs: parsed.KNOWLEDGE_MALWARE_SCAN_TIMEOUT_MS,
            },
          }
        : {}),
      ...(parsed.KNOWLEDGE_QUERY_REWRITE_ENDPOINT
        ? {
            queryRewrite: {
              endpoint: parsed.KNOWLEDGE_QUERY_REWRITE_ENDPOINT,
              ...(parsed.KNOWLEDGE_QUERY_REWRITE_API_KEY
                ? { apiKey: parsed.KNOWLEDGE_QUERY_REWRITE_API_KEY }
                : {}),
              timeoutMs: parsed.KNOWLEDGE_QUERY_REWRITE_TIMEOUT_MS,
            },
          }
        : {}),
      reranker: {
        provider: parsed.KNOWLEDGE_RERANKER_PROVIDER,
        ...(parsed.KNOWLEDGE_RERANKER_ENDPOINT
          ? { endpoint: parsed.KNOWLEDGE_RERANKER_ENDPOINT }
          : {}),
        ...(parsed.KNOWLEDGE_RERANKER_API_KEY
          ? { apiKey: parsed.KNOWLEDGE_RERANKER_API_KEY }
          : {}),
        ...(parsed.KNOWLEDGE_RERANKER_MODEL
          ? { model: parsed.KNOWLEDGE_RERANKER_MODEL }
          : {}),
        timeoutMs: parsed.KNOWLEDGE_RERANKER_TIMEOUT_MS,
      },
      cache: {
        ttlMs: parsed.KNOWLEDGE_CACHE_TTL_MS,
        maxEntries: parsed.KNOWLEDGE_CACHE_MAX_ENTRIES,
      },
      redaction: {
        enabled: parsed.KNOWLEDGE_REDACTION_ENABLED === "true",
        pii: parsed.KNOWLEDGE_REDACTION_PII === "true",
        secrets: parsed.KNOWLEDGE_REDACTION_SECRETS === "true",
      },
      citationMode: parsed.KNOWLEDGE_CITATION_MODE,
      maxSearchLimit: parsed.KNOWLEDGE_MAX_SEARCH_LIMIT,
      retentionDays: parsed.KNOWLEDGE_RETENTION_DAYS,
      exactSearchThreshold: parsed.KNOWLEDGE_EXACT_SEARCH_THRESHOLD,
      indexBackend: parsed.KNOWLEDGE_INDEX_BACKEND,
      ...(parsed.KNOWLEDGE_QDRANT_URL
        ? {
            qdrant: {
              url: parsed.KNOWLEDGE_QDRANT_URL,
              ...(parsed.KNOWLEDGE_QDRANT_API_KEY
                ? { apiKey: parsed.KNOWLEDGE_QDRANT_API_KEY }
                : {}),
              collectionPrefix: parsed.KNOWLEDGE_QDRANT_COLLECTION_PREFIX,
            },
          }
        : {}),
    },
    providers: {
      allowLocalEndpoints: parsed.PROVIDER_ALLOW_LOCAL_ENDPOINTS === "true",
      modelDiscoveryCacheTtlMs: parsed.PROVIDER_MODEL_DISCOVERY_CACHE_TTL_MS,
      modelDiscoveryMaxModels: parsed.PROVIDER_MODEL_DISCOVERY_MAX_MODELS,
    },
    ...(parsed.KASITEK_INFERENCE_URL
      ? { managedInference: { endpointUrl: parsed.KASITEK_INFERENCE_URL.replace(/\/+$/, "") } }
      : {}),
    ...(parsed.KASITEK_SEARCH_URL
      ? { managedSearch: { endpointUrl: normalizeManagedSearchEndpoint(parsed.KASITEK_SEARCH_URL) } }
      : {}),
    ...(parsed.KASITEK_ENTITLEMENTS_URL
      ? {
          managedEntitlements: {
            endpointUrl: normalizeManagedEntitlementsEndpoint(parsed.KASITEK_ENTITLEMENTS_URL),
          },
        }
      : {}),
    mcp: {
      enabled: parsed.MCP_CONNECTIONS_ENABLED === "true",
      catalogueEnabled: parsed.MCP_CATALOGUE_ENABLED === "true",
      allowPrivateUrls: parsed.MCP_ALLOW_PRIVATE_URLS === "true",
      requestTimeoutMs: parsed.MCP_REQUEST_TIMEOUT_MS,
      maxConnectionsPerTenant: parsed.MCP_MAX_CONNECTIONS_PER_TENANT,
      discoveryCacheTtlMs: parsed.MCP_DISCOVERY_CACHE_TTL_MS,
      ...(Object.keys(oauthApps).length > 0 ? { oauthApps } : {}),
      registrySync: {
        enabled: parsed.MCP_REGISTRY_SYNC_ENABLED === "true",
        baseUrl: parsed.MCP_REGISTRY_BASE_URL.replace(/\/+$/, ""),
        allowPrivateUrls: parsed.MCP_ALLOW_PRIVATE_URLS === "true",
      },
    },
    publicBaseUrl: parsed.PUBLIC_BASE_URL ?? `http://localhost:${parsed.PORT}`,
    ...(parsed.SMTP_URL ? { smtpUrl: parsed.SMTP_URL } : {}),
    ...(parsed.RESEND_API_KEY ? { resendApiKey: parsed.RESEND_API_KEY } : {}),
    ...(parsed.MAIL_FROM ? { mailFrom: parsed.MAIL_FROM } : {}),
    passwordResetTtlSeconds: parsed.PASSWORD_RESET_TTL_SECONDS,
    ...(parsed.PASSWORD_RESET_DEBUG_RETURN_LINK === "true" ? { passwordResetDebugReturnLink: true } : {}),
    ...(parsed.BOOTSTRAP_ADMIN_EMAIL
      ? { bootstrapAdminEmail: parsed.BOOTSTRAP_ADMIN_EMAIL }
      : {}),
    ...(parsed.BOOTSTRAP_ADMIN_PASSWORD
      ? { bootstrapAdminPassword: parsed.BOOTSTRAP_ADMIN_PASSWORD }
      : {}),
    ...(parsed.BOOTSTRAP_ADMIN_NAME
      ? { bootstrapAdminName: parsed.BOOTSTRAP_ADMIN_NAME }
      : {}),
    ...(enrollToken && enrollIssuer
      ? {
          enrollment: {
            token: enrollToken,
            issuer: enrollIssuer,
            ...(parsed.NEXUS_ENROLL_PRESET ? { preset: parsed.NEXUS_ENROLL_PRESET } : {}),
            ...(enrollPermissions && enrollPermissions.length > 0 ? { permissions: enrollPermissions } : {}),
          },
        }
      : {}),
  };
}

export const DEFAULT_MCP_CONFIG: McpConfig = {
  enabled: true,
  catalogueEnabled: true,
  allowPrivateUrls: false,
  requestTimeoutMs: 30_000,
  maxConnectionsPerTenant: 50,
  discoveryCacheTtlMs: 300_000,
};

export function resolveMcpConfig(config: ServerConfig): McpConfig {
  return config.mcp ?? DEFAULT_MCP_CONFIG;
}

export function engineConnectionFor(
  config: ServerConfig,
  tenantId: string,
): EngineConnectionConfig | undefined {
  return config.engines?.[tenantId] ?? config.engine;
}
