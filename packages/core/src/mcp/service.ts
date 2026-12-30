import { createHash, randomUUID } from "node:crypto";
import { auth as oauthAuth } from "@modelcontextprotocol/sdk/client/auth.js";
import type { JsonObject, JsonSchema, ToolRisk } from "@kasitek/runtime";
import type { Database } from "../../../db/src/db.js";
import type { ToolConfig } from "../../../contracts/src/types.js";
import type { ServerConfig } from "../config.js";
import type { ServerTracer } from "../telemetry.js";
import { resolveMcpConfig } from "../config.js";
import {
  generateChannelVerifyToken,
  hashChannelVerifyToken,
  normalizeChannelPublicBaseUrl,
} from "../channels/contracts.js";
import { secretsKeyFor } from "../providers.js";
import { decryptUiSecret, encryptUiSecret } from "../ui-auth.js";
import { catalogueEntry, CURATED_REGISTRY_MAPPINGS, MCP_CATALOGUE } from "./catalogue.js";
import { decryptMcpCredentials, encryptMcpCredentials } from "./crypto.js";
import { normalizeRemoteUrlForMatch } from "./registry-parser.js";
import {
  DEFAULT_REGISTRY_INDEX_ID,
  getCombinedCatalogueListing,
  getRegistrySyncStatus,
  isRegistryLeaseHeld,
  searchCombinedCatalogue,
} from "./registry-store.js";
import {
  DEFAULT_MCP_REGISTRY_SYNC_CONFIG,
  McpRegistrySyncWorker,
  type McpRegistrySyncOnceOptions,
} from "./registry-sync.js";
import type {
  McpCatalogueListingDetail,
  McpCatalogueListingSummary,
  McpCatalogueSearchParams,
  McpCatalogueSearchResult,
  McpCatalogueSyncTriggerResult,
  McpRegistrySyncConfig,
  McpRegistrySyncResult,
  McpRegistrySyncStatus,
} from "./registry-types.js";
import {
  MCP_OAUTH_FAMILIES,
  oauthFamilyForCatalogueId,
  oauthFamilyForProviderId,
  oauthTokenEndpointAuthMethod,
} from "./oauth-apps.js";
import {
  McpAuthRequired,
  McpClientRegistrationRequired,
  McpConnectionDisabled,
  McpConnectionLimit,
  McpDiscoveryError,
  McpDiscoveryRequired,
  McpError,
} from "./errors.js";
import { McpOAuthProvider, mcpClientMetadataUrl, mcpOAuthCallbackUrl } from "./oauth-provider.js";
import { McpSdkTransport } from "./transport.js";
import { canonicalManifestJson } from "../applications.js";
import type {
  McpAuthType,
  McpCapabilityDiffEntry,
  McpCatalogueEntry,
  McpConnectionInput,
  McpConnectionPatch,
  McpConnectionRow,
  McpConnectionStatus,
  McpConnectionToolRow,
  McpConnectionToolView,
  McpConnectionView,
  McpCredentials,
  McpDiscoveredTool,
  McpDiscoveryDiff,
  McpDiscoverySnapshotView,
  McpDiscoveryState,
  McpOAuthAppAdminView,
  McpOAuthAppStatus,
  McpOAuthCallbackResult,
  McpOAuthStartResult,
  McpPreflightBlocker,
  McpResolvedOAuthApp,
  McpResolvedToolConfig,
  McpRetryPolicy,
  McpToolDescriptor,
  McpToolExecution,
  McpToolRetryMode,
  McpTransportType,
  ResolvedMetaOAuthApp,
} from "./types.js";
import { assertMcpUrlAllowed, createGuardedFetch } from "./url.js";

export interface McpConnectionServiceOptions {
  fetch?: typeof fetch;
  tracer?: ServerTracer;
}

interface McpCatalogueView extends McpCatalogueEntry {
  connection: McpConnectionView | null;
  oauthApp?: McpOAuthAppStatus;
}

export interface McpCatalogueListingSummaryView extends McpCatalogueListingSummary {
  connection: McpConnectionView | null;
  connectionCount: number;
  oauthApp?: McpOAuthAppStatus;
}

export interface McpCatalogueListingDetailView extends McpCatalogueListingDetail {
  connection: McpConnectionView | null;
  connectionCount: number;
  oauthApp?: McpOAuthAppStatus;
}

export interface McpCatalogueSearchResultView extends Omit<McpCatalogueSearchResult, "entries"> {
  entries: McpCatalogueListingSummaryView[];
}

function resolveRegistrySyncConfig(config: ServerConfig): McpRegistrySyncConfig {
  const raw = (config.mcp as { registrySync?: Partial<McpRegistrySyncConfig> } | undefined)
    ?.registrySync;
  if (!raw) return { ...DEFAULT_MCP_REGISTRY_SYNC_CONFIG };
  return {
    enabled: raw.enabled ?? DEFAULT_MCP_REGISTRY_SYNC_CONFIG.enabled,
    baseUrl: raw.baseUrl ?? DEFAULT_MCP_REGISTRY_SYNC_CONFIG.baseUrl,
    overlapMs: raw.overlapMs ?? DEFAULT_MCP_REGISTRY_SYNC_CONFIG.overlapMs,
    pageLimit: raw.pageLimit ?? DEFAULT_MCP_REGISTRY_SYNC_CONFIG.pageLimit,
    maxPages: raw.maxPages ?? DEFAULT_MCP_REGISTRY_SYNC_CONFIG.maxPages,
    requestTimeoutMs: raw.requestTimeoutMs ?? DEFAULT_MCP_REGISTRY_SYNC_CONFIG.requestTimeoutMs,
    maxPageBytes: raw.maxPageBytes ?? DEFAULT_MCP_REGISTRY_SYNC_CONFIG.maxPageBytes,
    maxRetries: raw.maxRetries ?? DEFAULT_MCP_REGISTRY_SYNC_CONFIG.maxRetries,
    allowPrivateUrls: raw.allowPrivateUrls ?? DEFAULT_MCP_REGISTRY_SYNC_CONFIG.allowPrivateUrls,
  };
}

function safeNormalizeRemoteUrl(raw: string): string | null {
  try {
    return normalizeRemoteUrlForMatch(raw) || null;
  } catch {
    return null;
  }
}

interface WorkspaceOAuthAppRow {
  tenant_id: string;
  provider: string;
  client_id: string;
  client_secret_encrypted: string;
  config_json: Record<string, unknown> | null;
  webhook_secret_hash: string | null;
}

const OAUTH_META_ID_PATTERN = /^[A-Za-z0-9_.-]{1,256}$/;

function readEmbeddedSignupConfigId(configJson: unknown): string | null {
  if (!configJson || typeof configJson !== "object" || Array.isArray(configJson)) return null;
  const raw = (configJson as Record<string, unknown>).embeddedSignupConfigId;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

type ResolvedOAuthClient =
  | { kind: "app"; app: McpResolvedOAuthApp }
  | { kind: "sdk"; registration: "auto" | "custom" };

const TOKEN_PROVENANCE_MISMATCH_MESSAGE =
  "Reconnect this connection: the saved tokens were issued by a different OAuth app than the currently configured app.";

interface McpHealth {
  status: "ok" | "degraded";
  connections: Record<string, number>;
  failing: number;
}

const EMPTY_SCHEMA: JsonSchema = { type: "object", properties: {} };

const VALID_RETRY_MODES = new Set<McpToolRetryMode>(["manual", "deduplicated", "read_only"]);
const ALLOWED_RETRY_POLICY_KEYS = new Set(["defaultMode", "tools", "evidence"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateRetryPolicy(raw: unknown): McpRetryPolicy | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new McpError("MCP_INVALID_RETRY_POLICY", "retryPolicy must be a plain object", 400);
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_RETRY_POLICY_KEYS.has(key)) {
      throw new McpError("MCP_INVALID_RETRY_POLICY", `Unknown retryPolicy field: ${key}`, 400);
    }
  }
  const policy: McpRetryPolicy = {};
  if (raw.defaultMode !== undefined) {
    if (typeof raw.defaultMode !== "string" || !VALID_RETRY_MODES.has(raw.defaultMode as McpToolRetryMode)) {
      throw new McpError(
        "MCP_INVALID_RETRY_POLICY",
        `Invalid retryPolicy.defaultMode: ${String(raw.defaultMode)}`,
        400,
      );
    }
    policy.defaultMode = raw.defaultMode as McpToolRetryMode;
  }
  if (raw.tools !== undefined) {
    if (!isPlainObject(raw.tools)) {
      throw new McpError(
        "MCP_INVALID_RETRY_POLICY",
        "retryPolicy.tools must be a plain object mapping tool names to retry modes",
        400,
      );
    }
    const tools: Record<string, McpToolRetryMode> = {};
    for (const [toolName, mode] of Object.entries(raw.tools)) {
      if (typeof mode !== "string" || !VALID_RETRY_MODES.has(mode as McpToolRetryMode)) {
        throw new McpError(
          "MCP_INVALID_RETRY_POLICY",
          `Invalid retryPolicy.tools["${toolName}"]: ${String(mode)}`,
          400,
        );
      }
      tools[toolName] = mode as McpToolRetryMode;
    }
    policy.tools = tools;
  }
  if (raw.evidence !== undefined) {
    if (typeof raw.evidence !== "string" || raw.evidence.length > 500) {
      throw new McpError(
        "MCP_INVALID_RETRY_POLICY",
        "retryPolicy.evidence must be a string of at most 500 characters",
        400,
      );
    }
    policy.evidence = raw.evidence;
  }
  return policy;
}

function extractRetryPolicy(value: unknown): McpRetryPolicy | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    return validateRetryPolicy(value);
  } catch {
    return undefined;
  }
}

function connectionSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return slug || "mcp";
}

function hashToolConfig(schema: JsonSchema, config: JsonObject): string {
  return createHash("sha256").update(JSON.stringify({ schema, config })).digest("hex");
}

function sanitizeHeaderValue(value: string): string {
  if (/[\r\n]/.test(value)) throw new McpError("MCP_INVALID_HEADER", "Header values may not contain newlines");
  return value;
}

function validateHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) {
      throw new McpError("MCP_INVALID_HEADER", `Invalid request header name: ${name}`);
    }
    result[name] = sanitizeHeaderValue(String(value));
  }
  return result;
}

function validateIcon(iconData: string | undefined | null): string | null {
  if (!iconData) return null;
  if (!/^data:image\/(png|jpeg|webp);base64,/.test(iconData)) {
    throw new McpError("MCP_INVALID_ICON", "Icons must be PNG, JPEG, or WebP data URLs");
  }
  if (iconData.length > 20_000) {
    throw new McpError("MCP_INVALID_ICON", "Icons must be 10 KB or smaller");
  }
  return iconData;
}

function decodeJwtClaims(token: unknown): Record<string, unknown> | undefined {
  if (typeof token !== "string") return undefined;
  const encoded = token.split(".")[1];
  if (!encoded) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function normalizedEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const email = value.trim().toLowerCase();
  return email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined;
}

interface OAuthAccountIdentity {
  accountIdentity: string;
  accountLabel: string;
  accountEmail: string | null;
}

function identityFromClaims(
  claims: Record<string, unknown>,
  fallbackIssuer?: string,
): OAuthAccountIdentity | undefined {
  const email =
    normalizedEmail(claims.email) ??
    normalizedEmail(claims.preferred_username) ??
    normalizedEmail(claims.upn);
  const name = typeof claims.name === "string" && claims.name.trim() ? claims.name.trim() : undefined;
  const username =
    typeof claims.preferred_username === "string" && claims.preferred_username.trim()
      ? claims.preferred_username.trim()
      : undefined;
  const subject = typeof claims.sub === "string" && claims.sub.trim() ? claims.sub.trim() : undefined;
  const issuer =
    typeof claims.iss === "string" && claims.iss.trim()
      ? claims.iss.trim()
      : fallbackIssuer?.trim();
  if (email) {
    return { accountIdentity: `email:${email}`, accountLabel: email, accountEmail: email };
  }
  if (subject && issuer) {
    return {
      accountIdentity: `subject:${issuer.toLowerCase()}|${subject}`,
      accountLabel: name ?? username ?? subject,
      accountEmail: null,
    };
  }
  return undefined;
}

function asAuthConfig(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function mapTool(row: McpConnectionToolRow): McpConnectionToolView {
  return {
    name: row.name,
    title: row.title,
    description: row.description,
    input_schema: row.input_schema,
    output_schema: row.output_schema,
    annotations: row.annotations,
    security_schemes: row.security_schemes,
    digest: row.digest ?? null,
    effect: row.effect ?? null,
  };
}

function toolDigest(tool: {
  name: string;
  title?: string | null;
  description?: string | null;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
  securitySchemes?: unknown;
  execution?: McpToolExecution | null;
}): string {
  return createHash("sha256")
    .update(
      canonicalManifestJson({
        name: tool.name,
        title: tool.title ?? null,
        description: tool.description ?? null,
        inputSchema: tool.inputSchema ?? EMPTY_SCHEMA,
        outputSchema: tool.outputSchema ?? null,
        annotations: tool.annotations ?? {},
        securitySchemes: tool.securitySchemes ?? [],
        ...(tool.execution ? { execution: tool.execution } : {}),
      }),
    )
    .digest("hex");
}

function toolEffect(tool: McpToolDescriptor): string {
  const annotations = (tool.annotations ?? {}) as Record<string, unknown>;
  if (annotations.readOnlyHint === true) return "read";
  if (annotations.destructiveHint === true) return "destructive";
  return "write";
}

function discoveredTool(tool: McpToolDescriptor): McpDiscoveredTool {
  const descriptor = {
    name: tool.name,
    title: tool.title ?? null,
    description: tool.description ?? null,
    inputSchema: tool.inputSchema ?? EMPTY_SCHEMA,
    outputSchema: tool.outputSchema ?? null,
    annotations: tool.annotations ?? {},
    securitySchemes: tool.securitySchemes ?? [],
    ...(tool.execution ? { execution: tool.execution } : {}),
  };
  return { ...descriptor, digest: toolDigest(descriptor), effect: toolEffect(tool) };
}

export class McpConnectionService {
  private readonly cfg;
  private readonly registrySyncConfig: McpRegistrySyncConfig;
  private readonly secret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly tracer?: ServerTracer;
  private readonly refreshLocks = new Map<string, Promise<void>>();
  private backgroundSyncInFlight: Promise<void> | null = null;
  private backgroundTriggerStarting = false;

  constructor(
    private readonly db: Database,
    private readonly config: ServerConfig,
    private readonly options: McpConnectionServiceOptions = {},
  ) {
    this.cfg = resolveMcpConfig(config);
    this.registrySyncConfig = resolveRegistrySyncConfig(config);
    this.secret = secretsKeyFor(config);
    this.fetchImpl = options.fetch ?? fetch;
    this.tracer = options.tracer;
  }

  private createRegistryWorker(): McpRegistrySyncWorker {
    return new McpRegistrySyncWorker(this.db, this.registrySyncConfig, {
      fetch: this.fetchImpl,
      // Each run gets a distinct lease owner so concurrent in-process calls cannot
      // re-enter the same DB lease; the lease still dedupes across processes.
      workerId: `${this.config.workerId}:registry:${randomUUID().slice(0, 8)}`,
      indexId: DEFAULT_REGISTRY_INDEX_ID,
      mappings: CURATED_REGISTRY_MAPPINGS,
    });
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  get catalogueEnabled(): boolean {
    return this.cfg.catalogueEnabled;
  }

  async catalogue(tenantId: string): Promise<McpCatalogueView[]> {
    if (!this.cfg.catalogueEnabled) return [];
    const connections = await this.list(tenantId);
    const statuses = await this.listOAuthAppStatus(tenantId);
    const statusByFamily = new Map(statuses.map((status) => [status.family, status]));
    return MCP_CATALOGUE.map((entry) => {
      const family = entry.registration === "pre_registered" ? oauthFamilyForCatalogueId(entry.id) : undefined;
      const oauthApp = family ? statusByFamily.get(family.id) : undefined;
      return {
        ...entry,
        connection: connections.find((connection) => connection.catalogue_id === entry.id) ?? null,
        ...(oauthApp ? { oauthApp } : {}),
      };
    });
  }

  async searchCatalogue(
    tenantId: string,
    params: McpCatalogueSearchParams = {},
  ): Promise<McpCatalogueSearchResultView> {
    if (!this.cfg.catalogueEnabled) {
      const status = await this.catalogueSyncStatus();
      return {
        entries: [],
        nextCursor: null,
        total: 0,
        freshness: status.freshness,
        lastSyncedAt: status.lastSucceededAt,
        stale: status.freshness === "stale",
      };
    }
    const [result, connections, statuses] = await Promise.all([
      searchCombinedCatalogue(
        this.db,
        DEFAULT_REGISTRY_INDEX_ID,
        MCP_CATALOGUE,
        CURATED_REGISTRY_MAPPINGS,
        params,
        this.registrySyncConfig,
      ),
      this.list(tenantId),
      this.listOAuthAppStatus(tenantId),
    ]);
    const connectionsByCatalogueId = new Map<string, McpConnectionView[]>();
    for (const connection of connections) {
      if (!connection.catalogue_id) continue;
      const list = connectionsByCatalogueId.get(connection.catalogue_id);
      if (list) list.push(connection);
      else connectionsByCatalogueId.set(connection.catalogue_id, [connection]);
    }
    const statusByFamily = new Map(statuses.map((status) => [status.family, status]));
    const entries: McpCatalogueListingSummaryView[] = result.entries.map((entry) => {
      const matched = connectionsByCatalogueId.get(entry.id) ?? [];
      const family =
        entry.source === "curated" && entry.registration === "pre_registered"
          ? oauthFamilyForCatalogueId(entry.id)
          : undefined;
      const oauthApp = family ? statusByFamily.get(family.id) : undefined;
      return {
        ...entry,
        connection: matched[0] ?? null,
        connectionCount: matched.length,
        ...(oauthApp ? { oauthApp } : {}),
      };
    });
    return { ...result, entries };
  }

  async getCatalogueListing(
    tenantId: string,
    stableId: string,
  ): Promise<McpCatalogueListingDetailView | undefined> {
    if (!this.cfg.catalogueEnabled) return undefined;
    const listing = await getCombinedCatalogueListing(
      this.db,
      DEFAULT_REGISTRY_INDEX_ID,
      MCP_CATALOGUE,
      CURATED_REGISTRY_MAPPINGS,
      stableId,
      this.registrySyncConfig,
    );
    if (!listing) return undefined;
    const [connections, statuses] = await Promise.all([
      this.list(tenantId),
      this.listOAuthAppStatus(tenantId),
    ]);
    const matched = connections.filter((connection) => connection.catalogue_id === listing.id);
    const family =
      listing.source === "curated" && listing.registration === "pre_registered"
        ? oauthFamilyForCatalogueId(listing.id)
        : undefined;
    const oauthApp = family ? statuses.find((status) => status.family === family.id) : undefined;
    return {
      ...listing,
      connection: matched[0] ?? null,
      connectionCount: matched.length,
      ...(oauthApp ? { oauthApp } : {}),
    };
  }

  async catalogueSyncStatus(): Promise<McpRegistrySyncStatus> {
    const status = await getRegistrySyncStatus(
      this.db,
      DEFAULT_REGISTRY_INDEX_ID,
      this.registrySyncConfig,
    );
    return {
      ...status,
      syncing:
        status.syncing || this.backgroundSyncInFlight !== null || this.backgroundTriggerStarting,
    };
  }

  async syncCatalogue(options: McpRegistrySyncOnceOptions = {}): Promise<McpRegistrySyncResult> {
    return this.createRegistryWorker().syncOnce(options);
  }

  async triggerCatalogueSync(): Promise<McpCatalogueSyncTriggerResult> {
    if (!this.registrySyncConfig.enabled) {
      return { accepted: false, reason: "disabled", status: await this.catalogueSyncStatus() };
    }
    if (this.backgroundSyncInFlight || this.backgroundTriggerStarting) {
      return { accepted: false, reason: "in_progress", status: await this.catalogueSyncStatus() };
    }
    this.backgroundTriggerStarting = true;
    try {
      const status = await this.catalogueSyncStatus();
      if (await isRegistryLeaseHeld(this.db, DEFAULT_REGISTRY_INDEX_ID)) {
        return { accepted: false, reason: "in_progress", status };
      }
      const runPromise = this.createRegistryWorker()
        .syncOnce({ mode: "auto" })
        .then(() => undefined)
        .catch(() => undefined);
      const tracked = runPromise.finally(() => {
        if (this.backgroundSyncInFlight === tracked) {
          this.backgroundSyncInFlight = null;
        }
      });
      this.backgroundSyncInFlight = tracked;
      return { accepted: true, reason: "started", status: { ...status, syncing: true } };
    } finally {
      this.backgroundTriggerStarting = false;
    }
  }

  private deploymentOAuthApp(familyId: string): {
    clientId: string;
    clientSecret: string;
    embeddedSignupConfigId?: string;
    webhookVerifyToken?: string;
  } | undefined {
    const configured = this.cfg.oauthApps?.[familyId];
    if (!configured) return undefined;
    const clientId = typeof configured.clientId === "string" ? configured.clientId.trim() : "";
    const clientSecret = typeof configured.clientSecret === "string" ? configured.clientSecret : "";
    if (!clientId || !clientSecret.trim()) {
      throw new McpError(
        "MCP_OAUTH_APP_CONFIG_INVALID",
        `Deployment OAuth app configuration for ${familyId} requires both clientId and clientSecret`,
        500,
      );
    }
    const embeddedSignupConfigId =
      typeof configured.embeddedSignupConfigId === "string" &&
      configured.embeddedSignupConfigId.trim().length > 0
        ? configured.embeddedSignupConfigId.trim()
        : undefined;
    const webhookVerifyToken =
      typeof configured.webhookVerifyToken === "string" &&
      configured.webhookVerifyToken.trim().length > 0
        ? configured.webhookVerifyToken.trim()
        : undefined;
    return {
      clientId,
      clientSecret,
      ...(embeddedSignupConfigId ? { embeddedSignupConfigId } : {}),
      ...(webhookVerifyToken ? { webhookVerifyToken } : {}),
    };
  }

  private metaWebhookUrlFor(source: "deployment" | "workspace", tenantId?: string): string | null {
    const base = normalizeChannelPublicBaseUrl(this.config.publicBaseUrl);
    if (!base) return null;
    if (source === "deployment") return `${base}/v1/webhooks/meta`;
    if (!tenantId) return null;
    return `${base}/v1/webhooks/meta/workspaces/${encodeURIComponent(tenantId)}`;
  }

  private async oauthAppViews(
    tenantId: string,
    includeClientId: boolean,
  ): Promise<Array<McpOAuthAppStatus | McpOAuthAppAdminView>> {
    const rows = await this.db.query<WorkspaceOAuthAppRow>(
      `select tenant_id, provider, client_id, client_secret_encrypted, config_json, webhook_secret_hash
       from mcp_oauth_apps where tenant_id = $1`,
      [tenantId],
    );
    const workspaceByFamily = new Map(rows.map((row) => [row.provider, row]));
    const deployment = this.cfg.oauthApps ?? {};
    return MCP_OAUTH_FAMILIES.map((family) => {
      const workspace = workspaceByFamily.get(family.id);
      const deployed = deployment[family.id];
      const deploymentConfigured =
        Boolean(deployed) &&
        typeof deployed?.clientId === "string" &&
        deployed.clientId.trim().length > 0 &&
        typeof deployed?.clientSecret === "string" &&
        deployed.clientSecret.trim().length > 0;
      const source: McpOAuthAppStatus["source"] = workspace
        ? "workspace"
        : deploymentConfigured
          ? "deployment"
          : "none";
      const workspaceWebhookUrl = family.supportsWebhook
        ? this.metaWebhookUrlFor("workspace", tenantId)
        : undefined;
      const webhookUrl = family.supportsWebhook
        ? source === "deployment"
          ? this.metaWebhookUrlFor("deployment")
          : workspaceWebhookUrl ?? null
        : undefined;
      const embeddedSignupConfigId = family.supportsEmbeddedSignup
        ? workspace
          ? readEmbeddedSignupConfigId(workspace.config_json)
          : deploymentConfigured
            ? deployed?.embeddedSignupConfigId?.trim() || null
            : null
        : undefined;
      const webhookSecretConfigured = family.supportsWebhook
        ? workspace
          ? Boolean(workspace.webhook_secret_hash)
          : deploymentConfigured
            ? Boolean(deployed?.webhookVerifyToken?.trim())
            : false
        : undefined;
      const status: McpOAuthAppStatus = {
        family: family.id,
        name: family.name,
        category: family.category ?? "tools",
        description: family.description,
        setupNote: family.setupNote,
        docsUrl: family.docsUrl,
        scopes: [...family.scopes],
        providers: family.providers.map((provider) => ({ ...provider })),
        configured: source !== "none",
        source,
        workspaceConfigured: Boolean(workspace),
        deploymentConfigured,
        callbackUrl:
          family.id === "meta"
            ? normalizeChannelPublicBaseUrl(this.config.publicBaseUrl)
              ? `${normalizeChannelPublicBaseUrl(this.config.publicBaseUrl)}/v1/channels/meta/oauth/callback`
              : mcpOAuthCallbackUrl(this.config)
            : mcpOAuthCallbackUrl(this.config),
        ...(family.supportsEmbeddedSignup
          ? {
              supportsEmbeddedSignup: true,
              embeddedSignupConfigId: embeddedSignupConfigId ?? null,
            }
          : {}),
        ...(family.supportsWebhook
          ? {
              supportsWebhook: true,
              webhookUrl: webhookUrl ?? null,
              workspaceWebhookUrl: workspaceWebhookUrl ?? null,
              webhookSecretConfigured: Boolean(webhookSecretConfigured),
            }
          : {}),
      };
      if (!includeClientId) return status;
      return {
        ...status,
        clientId: workspace?.client_id ?? (deploymentConfigured ? deployed!.clientId : null),
      };
    });
  }

  async listOAuthAppStatus(tenantId: string): Promise<McpOAuthAppStatus[]> {
    return (await this.oauthAppViews(tenantId, false)) as McpOAuthAppStatus[];
  }

  async listOAuthApps(tenantId: string): Promise<McpOAuthAppAdminView[]> {
    return (await this.oauthAppViews(tenantId, true)) as McpOAuthAppAdminView[];
  }

  async resolveMetaOAuthAppBySource(
    source: "deployment" | "workspace",
    tenantId?: string,
  ): Promise<ResolvedMetaOAuthApp | null> {
    if (source === "workspace") {
      if (!tenantId) return null;
      const row = await this.db.one<WorkspaceOAuthAppRow>(
        `select tenant_id, provider, client_id, client_secret_encrypted, config_json, webhook_secret_hash
         from mcp_oauth_apps where tenant_id = $1 and provider = 'meta'`,
        [tenantId],
      );
      if (!row) return null;
      let appSecret: string;
      try {
        appSecret = decryptUiSecret(this.secret, row.client_secret_encrypted);
      } catch {
        return null;
      }
      if (!row.client_id.trim() || !appSecret.trim()) return null;
      return {
        source: "workspace",
        appId: row.client_id.trim(),
        appSecret,
        embeddedSignupConfigId: readEmbeddedSignupConfigId(row.config_json),
        webhookSecretHash: row.webhook_secret_hash ?? null,
        webhookUrl: this.metaWebhookUrlFor("workspace", tenantId),
      };
    }
    let deployed: ReturnType<McpConnectionService["deploymentOAuthApp"]>;
    try {
      deployed = this.deploymentOAuthApp("meta");
    } catch {
      return null;
    }
    if (!deployed) return null;
    return {
      source: "deployment",
      appId: deployed.clientId,
      appSecret: deployed.clientSecret,
      embeddedSignupConfigId: deployed.embeddedSignupConfigId ?? null,
      webhookSecretHash: deployed.webhookVerifyToken
        ? hashChannelVerifyToken(deployed.webhookVerifyToken)
        : null,
      webhookUrl: this.metaWebhookUrlFor("deployment"),
    };
  }

  async resolveMetaOAuthApp(tenantId: string): Promise<ResolvedMetaOAuthApp | null> {
    const workspace = await this.db.one<{ provider: string }>(
      `select provider from mcp_oauth_apps where tenant_id = $1 and provider = 'meta'`,
      [tenantId],
    );
    if (workspace) return this.resolveMetaOAuthAppBySource("workspace", tenantId);
    return this.resolveMetaOAuthAppBySource("deployment");
  }

  async upsertOAuthApp(
    tenantId: string,
    provider: string,
    input: {
      clientId?: string;
      clientSecret?: string;
      embeddedSignupConfigId?: string | null;
      webhookVerifyToken?: string;
    },
    actor?: string,
  ): Promise<{
    app: McpOAuthAppAdminView;
    clientIdChanged: boolean;
    secretChanged: boolean;
    webhookVerifyToken?: string;
  }> {
    const family = oauthFamilyForProviderId(provider);
    if (!family) {
      throw new McpError("MCP_OAUTH_FAMILY_NOT_FOUND", "OAuth app provider family not found", 404);
    }
    if (
      !family.supportsEmbeddedSignup &&
      input.embeddedSignupConfigId !== undefined
    ) {
      throw new McpError(
        "MCP_INVALID_OAUTH_APP",
        `embeddedSignupConfigId is not supported for ${family.name}`,
        400,
      );
    }
    if (!family.supportsWebhook && input.webhookVerifyToken !== undefined) {
      throw new McpError(
        "MCP_INVALID_OAUTH_APP",
        `webhookVerifyToken is not supported for ${family.name}`,
        400,
      );
    }
    const rawClientId = input.clientId;
    const clientIdProvided = typeof rawClientId === "string" && rawClientId.trim().length > 0;
    if (rawClientId !== undefined && !clientIdProvided) {
      throw new McpError("MCP_INVALID_OAUTH_APP", "clientId must be a non-empty string", 400);
    }
    const rawClientSecret = input.clientSecret;
    const secretProvided = typeof rawClientSecret === "string" && rawClientSecret.trim().length > 0;
    if (rawClientSecret !== undefined && !secretProvided) {
      throw new McpError("MCP_INVALID_OAUTH_APP", "clientSecret must be a non-empty string", 400);
    }

    let embeddedSignupPatch: string | null | undefined;
    if (input.embeddedSignupConfigId !== undefined) {
      if (input.embeddedSignupConfigId === null) {
        embeddedSignupPatch = null;
      } else if (typeof input.embeddedSignupConfigId !== "string") {
        throw new McpError(
          "MCP_INVALID_OAUTH_APP",
          "embeddedSignupConfigId must be a string or null",
          400,
        );
      } else {
        const trimmed = input.embeddedSignupConfigId.trim();
        if (!trimmed) {
          embeddedSignupPatch = null;
        } else if (!OAUTH_META_ID_PATTERN.test(trimmed)) {
          throw new McpError(
            "MCP_INVALID_OAUTH_APP",
            "embeddedSignupConfigId must be 1-256 characters using letters, numbers, dot, underscore or hyphen",
            400,
          );
        } else {
          embeddedSignupPatch = trimmed;
        }
      }
    }

    let webhookVerifyTokenPatch: string | undefined;
    if (input.webhookVerifyToken !== undefined) {
      if (typeof input.webhookVerifyToken !== "string") {
        throw new McpError(
          "MCP_INVALID_OAUTH_APP",
          "webhookVerifyToken must be a non-empty string",
          400,
        );
      }
      const trimmed = input.webhookVerifyToken.trim();
      if (!OAUTH_META_ID_PATTERN.test(trimmed)) {
        throw new McpError(
          "MCP_INVALID_OAUTH_APP",
          "webhookVerifyToken must be 1-256 characters using letters, numbers, dot, underscore or hyphen",
          400,
        );
      }
      webhookVerifyTokenPatch = trimmed;
    }

    const existing = await this.db.one<WorkspaceOAuthAppRow>(
      `select tenant_id, provider, client_id, client_secret_encrypted, config_json, webhook_secret_hash
       from mcp_oauth_apps where tenant_id = $1 and provider = $2`,
      [tenantId, family.id],
    );
    if (!existing) {
      if (!clientIdProvided || !secretProvided) {
        throw new McpError(
          "MCP_INVALID_OAUTH_APP",
          "clientId and clientSecret are required when creating an OAuth app",
          400,
        );
      }
      const clientId = rawClientId!.trim();
      const encrypted = encryptUiSecret(this.secret, rawClientSecret!);
      const configJson: Record<string, unknown> = {};
      if (family.supportsEmbeddedSignup && embeddedSignupPatch) {
        configJson.embeddedSignupConfigId = embeddedSignupPatch;
      }
      let webhookSecretHash: string | null = null;
      let generatedVerifyToken: string | undefined;
      if (family.supportsWebhook) {
        if (webhookVerifyTokenPatch !== undefined) {
          webhookSecretHash = hashChannelVerifyToken(webhookVerifyTokenPatch);
        } else {
          generatedVerifyToken = generateChannelVerifyToken();
          webhookSecretHash = hashChannelVerifyToken(generatedVerifyToken);
        }
      }
      await this.db.query(
        `insert into mcp_oauth_apps(
           tenant_id, provider, client_id, client_secret_encrypted,
           config_json, webhook_secret_hash, created_by, updated_by
         ) values ($1, $2, $3, $4, $5::jsonb, $6, $7, $7)`,
        [
          tenantId,
          family.id,
          clientId,
          encrypted,
          JSON.stringify(configJson),
          webhookSecretHash,
          actor ?? null,
        ],
      );
      const app = (await this.listOAuthApps(tenantId)).find((entry) => entry.family === family.id)!;
      return {
        app,
        clientIdChanged: true,
        secretChanged: true,
        ...(generatedVerifyToken !== undefined ? { webhookVerifyToken: generatedVerifyToken } : {}),
      };
    }
    const nextClientId = clientIdProvided ? rawClientId!.trim() : existing.client_id;
    const clientIdChanged = nextClientId !== existing.client_id;
    if (clientIdChanged && !secretProvided) {
      throw new McpError(
        "MCP_INVALID_OAUTH_APP",
        "A new clientSecret is required when changing clientId",
        400,
      );
    }
    let encryptedSecret = existing.client_secret_encrypted;
    let secretChanged = false;
    if (secretProvided) {
      encryptedSecret = encryptUiSecret(this.secret, rawClientSecret!);
      secretChanged = true;
    }
    const existingConfig =
      existing.config_json && typeof existing.config_json === "object" && !Array.isArray(existing.config_json)
        ? { ...existing.config_json }
        : {};
    let configChanged = false;
    if (family.supportsEmbeddedSignup && embeddedSignupPatch !== undefined) {
      const prevConfigId = readEmbeddedSignupConfigId(existingConfig);
      if (embeddedSignupPatch !== prevConfigId) {
        if (embeddedSignupPatch === null) {
          delete existingConfig.embeddedSignupConfigId;
        } else {
          existingConfig.embeddedSignupConfigId = embeddedSignupPatch;
        }
        configChanged = true;
      }
    }
    let nextWebhookSecretHash = existing.webhook_secret_hash ?? null;
    let webhookSecretChanged = false;
    if (family.supportsWebhook && webhookVerifyTokenPatch !== undefined) {
      const nextHash = hashChannelVerifyToken(webhookVerifyTokenPatch);
      if (nextHash !== nextWebhookSecretHash) {
        nextWebhookSecretHash = nextHash;
        webhookSecretChanged = true;
      }
    }
    if (clientIdChanged || secretChanged || configChanged || webhookSecretChanged) {
      await this.db.query(
        `update mcp_oauth_apps
         set client_id = $3,
             client_secret_encrypted = $4,
             config_json = $5::jsonb,
             webhook_secret_hash = $6,
             updated_by = $7,
             updated_at = now()
         where tenant_id = $1 and provider = $2`,
        [
          tenantId,
          family.id,
          nextClientId,
          encryptedSecret,
          JSON.stringify(existingConfig),
          nextWebhookSecretHash,
          actor ?? null,
        ],
      );
    }
    const app = (await this.listOAuthApps(tenantId)).find((entry) => entry.family === family.id)!;
    return { app, clientIdChanged, secretChanged };
  }

  async rotateOAuthAppWebhookSecret(
    tenantId: string,
    provider: string,
    actor?: string,
  ): Promise<{ app: McpOAuthAppAdminView; webhookVerifyToken: string }> {
    const family = oauthFamilyForProviderId(provider);
    if (!family) {
      throw new McpError("MCP_OAUTH_FAMILY_NOT_FOUND", "OAuth app provider family not found", 404);
    }
    if (!family.supportsWebhook) {
      throw new McpError(
        "MCP_INVALID_OAUTH_APP",
        `Webhook secret rotation is not supported for ${family.name}`,
        400,
      );
    }
    const generatedVerifyToken = generateChannelVerifyToken();
    const updated = await this.db.one<{ provider: string }>(
      `update mcp_oauth_apps
       set webhook_secret_hash = $3, updated_by = $4, updated_at = now()
       where tenant_id = $1 and provider = $2
       returning provider`,
      [tenantId, family.id, hashChannelVerifyToken(generatedVerifyToken), actor ?? null],
    );
    if (!updated) {
      throw new McpError(
        "MCP_OAUTH_APP_NOT_FOUND",
        `Configure a workspace ${family.name} OAuth app before rotating its webhook verify token.`,
        404,
      );
    }
    const app = (await this.listOAuthApps(tenantId)).find((entry) => entry.family === family.id)!;
    return { app, webhookVerifyToken: generatedVerifyToken };
  }

  async deleteOAuthApp(
    tenantId: string,
    provider: string,
  ): Promise<{ deleted: boolean; app: McpOAuthAppAdminView }> {
    const family = oauthFamilyForProviderId(provider);
    if (!family) {
      throw new McpError("MCP_OAUTH_FAMILY_NOT_FOUND", "OAuth app provider family not found", 404);
    }
    const deleted = await this.db.one<{ provider: string }>(
      `delete from mcp_oauth_apps where tenant_id = $1 and provider = $2 returning provider`,
      [tenantId, family.id],
    );
    const app = (await this.listOAuthApps(tenantId)).find((entry) => entry.family === family.id)!;
    return { deleted: Boolean(deleted), app };
  }

  private async resolveOAuthClient(row: McpConnectionRow): Promise<ResolvedOAuthClient> {
    const entry = row.catalogue_id ? catalogueEntry(row.catalogue_id) : undefined;
    if (entry && entry.registration === "auto") {
      return { kind: "sdk", registration: "auto" };
    }
    if (!entry) {
      return { kind: "sdk", registration: "custom" };
    }
    const family = oauthFamilyForCatalogueId(entry.id);
    if (!family) {
      throw new McpClientRegistrationRequired(
        `${entry.name} does not map to an officially supported OAuth app family.`,
        { serverUrl: row.server_url, callbackUrl: mcpOAuthCallbackUrl(this.config) },
      );
    }
    const workspace = await this.db.one<WorkspaceOAuthAppRow>(
      `select tenant_id, provider, client_id, client_secret_encrypted, config_json, webhook_secret_hash
       from mcp_oauth_apps where tenant_id = $1 and provider = $2`,
      [row.tenant_id, family.id],
    );
    if (workspace) {
      let clientSecret: string;
      try {
        clientSecret = decryptUiSecret(this.secret, workspace.client_secret_encrypted);
      } catch {
        throw new McpError(
          "MCP_OAUTH_APP_UNAVAILABLE",
          `The workspace ${family.name} OAuth app could not be read. Update it in Connections → OAuth apps.`,
          409,
        );
      }
      if (!workspace.client_id.trim() || !clientSecret.trim()) {
        throw new McpError(
          "MCP_OAUTH_APP_UNAVAILABLE",
          `The workspace ${family.name} OAuth app is incomplete. Update it in Connections → OAuth apps.`,
          409,
        );
      }
      return {
        kind: "app",
        app: {
          family: family.id,
          source: "workspace",
          clientId: workspace.client_id,
          clientSecret,
          tokenEndpointAuthMethod: oauthTokenEndpointAuthMethod(family),
        },
      };
    }
    const deployment = this.deploymentOAuthApp(family.id);
    if (deployment) {
      return {
        kind: "app",
        app: {
          family: family.id,
          source: "deployment",
          clientId: deployment.clientId,
          clientSecret: deployment.clientSecret,
          tokenEndpointAuthMethod: oauthTokenEndpointAuthMethod(family),
        },
      };
    }
    throw new McpClientRegistrationRequired(
      `${family.name} OAuth isn’t configured. Add a ${family.name} OAuth app in Connections → OAuth apps or configure deployment credentials.`,
      {
        provider: family.id,
        family: family.id,
        callbackUrl: mcpOAuthCallbackUrl(this.config),
        docsUrl: family.docsUrl,
        setupNote: family.setupNote,
      },
    );
  }

  async list(tenantId: string): Promise<McpConnectionView[]> {
    const rows = await this.db.query<McpConnectionRow & { tool_count: number }>(
      `select c.*,
         (select count(*)::int from mcp_connection_tools t where t.connection_id = c.id) as tool_count
       from mcp_connections c
       where c.tenant_id = $1
       order by c.name asc`,
      [tenantId],
    );
    return rows.map((row) => this.toView(row, row.tool_count));
  }

  async get(tenantId: string, id: string): Promise<McpConnectionView | undefined> {
    const row = await this.getRow(tenantId, id);
    if (!row) return undefined;
    const tools = await this.db.query<McpConnectionToolRow>(
      `select * from mcp_connection_tools where connection_id = $1 order by name asc`,
      [id],
    );
    return this.toView(row, tools.length, tools.map(mapTool));
  }

  async create(
    tenantId: string,
    principalId: string,
    input: McpConnectionInput,
  ): Promise<McpConnectionView> {
    if (!this.cfg.enabled) throw new McpError("MCP_DISABLED", "MCP connections are disabled on this server", 404);
    const rawInput = input as McpConnectionInput & Record<string, unknown>;
    if (rawInput.clientId !== undefined || rawInput.clientSecret !== undefined) {
      throw new McpError(
        "MCP_LEGACY_OAUTH_CLIENT_FIELDS",
        "OAuth app credentials are configured in Connections → OAuth apps or deployment configuration, not on a connection.",
        400,
      );
    }
    const count = await this.db.one<{ count: string }>(
      `select count(*)::text as count from mcp_connections where tenant_id = $1`,
      [tenantId],
    );
    if (Number(count?.count ?? 0) >= this.cfg.maxConnectionsPerTenant) {
      throw new McpConnectionLimit(this.cfg.maxConnectionsPerTenant);
    }
    const entry = input.catalogueId ? catalogueEntry(input.catalogueId) : undefined;
    let listing: McpCatalogueListingDetail | undefined;
    if (input.catalogueId && (!entry || input.expectedListingDigest !== undefined)) {
      listing = await getCombinedCatalogueListing(
        this.db,
        DEFAULT_REGISTRY_INDEX_ID,
        MCP_CATALOGUE,
        CURATED_REGISTRY_MAPPINGS,
        input.catalogueId,
        this.registrySyncConfig,
      );
    }
    if (input.catalogueId && !entry && !listing) {
      throw new McpError("MCP_CATALOGUE_NOT_FOUND", "Catalogue entry not found", 404);
    }
    if (listing) {
      if (listing.upstreamStatus === "deleted") {
        throw new McpError(
          "MCP_CATALOGUE_LISTING_DELETED",
          "This registry listing was deleted upstream and cannot accept new connections",
          409,
        );
      }
      if (listing.compatibility === "incompatible") {
        throw new McpError(
          "MCP_CATALOGUE_INCOMPATIBLE",
          listing.compatibilityReason ?? "This registry listing has no connectable remote endpoint",
          400,
        );
      }
      if (
        input.expectedListingDigest !== undefined &&
        input.expectedListingDigest !== listing.metadataDigest
      ) {
        throw new McpError(
          "MCP_CATALOGUE_LISTING_CHANGED",
          "Catalogue listing changed since preview; refresh and review before connecting",
          409,
        );
      }
    }
    const name = input.name?.trim();
    if (!name) throw new McpError("MCP_INVALID_CONNECTION", "Name is required");
    const rawServerUrl = input.serverUrl?.trim() || "";
    if (!entry && listing && rawServerUrl) {
      const normalizedRequested = safeNormalizeRemoteUrl(rawServerUrl);
      const allowedUrls = new Set<string>();
      for (const remote of listing.remotes) {
        const normalizedRemote = safeNormalizeRemoteUrl(remote.url);
        if (normalizedRemote) allowedUrls.add(normalizedRemote);
      }
      if (listing.serverUrl) {
        const normalizedPrimary = safeNormalizeRemoteUrl(listing.serverUrl);
        if (normalizedPrimary) allowedUrls.add(normalizedPrimary);
      }
      if (!normalizedRequested || !allowedUrls.has(normalizedRequested)) {
        throw new McpError(
          "MCP_CATALOGUE_LISTING_CHANGED",
          "Selected server URL does not match the current catalogue listing; refresh and review before connecting",
          409,
        );
      }
    }
    const serverUrl = (rawServerUrl || entry?.serverUrl || listing?.serverUrl || "").trim();
    if (!serverUrl) throw new McpError("MCP_INVALID_CONNECTION", "Server URL is required");
    await assertMcpUrlAllowed(serverUrl, { allowPrivateUrls: this.cfg.allowPrivateUrls });
    const existing = await this.db.one(
      `select 1 from mcp_connections where tenant_id = $1 and lower(name) = lower($2)`,
      [tenantId, name],
    );
    if (existing) throw new McpError("MCP_NAME_TAKEN", "A connection with that name already exists", 409);
    const listingAuth: McpAuthType | undefined =
      listing && listing.auth !== "unknown" ? listing.auth : undefined;
    const authType: McpAuthType = input.authType ?? entry?.auth ?? listingAuth ?? "none";
    if (authType === "oauth") {
      const pending = await this.db.one<{ name: string }>(
        `select name from mcp_connections
         where tenant_id = $1 and auth_type = 'oauth' and status = 'pending'
           and coalesce(catalogue_id, server_url) = coalesce($2, $3)
         limit 1`,
        [tenantId, input.catalogueId ?? null, serverUrl],
      );
      if (pending) {
        throw new McpError(
          "MCP_OAUTH_PENDING",
          `A ${entry?.name ?? listing?.name ?? "connection"} authorization is already pending as “${pending.name}”. Complete or remove it before adding another.`,
          409,
        );
      }
    }
    const headers = validateHeaders(input.headers);
    if (input.token) headers.Authorization = `Bearer ${input.token}`;
    if (authType === "oauth" && Object.keys(headers).some((key) => key.toLowerCase() === "authorization")) {
      throw new McpError("MCP_INVALID_HEADER", "OAuth connections manage the Authorization header automatically");
    }
    const transport: McpTransportType =
      input.transport ??
      listing?.transport ??
      (serverUrl.toLowerCase().endsWith("/sse") ? "sse" : "streamable_http");
    const iconData = validateIcon(input.iconData);
    const retryPolicy = validateRetryPolicy(input.retryPolicy);
    const requestedScope = input.scope?.trim();
    if (entry && requestedScope) {
      throw new McpError(
        "MCP_INVALID_CONNECTION",
        "Scopes for catalogue providers are defined by the catalogue entry and cannot be overridden per connection",
        400,
      );
    }
    const scope = requestedScope || entry?.scopes?.join(" ") || undefined;
    const credentials: McpCredentials = {
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    };
    const authConfig: JsonObject = {
      ...(scope ? { scope } : {}),
      ...(entry ? { registration: entry.registration } : {}),
      ...(input.includeTools !== undefined ? { includeTools: [...input.includeTools] } : {}),
      ...(input.risk ? { risk: input.risk } : {}),
      ...(retryPolicy ? { retryPolicy: retryPolicy as unknown as JsonObject } : {}),
      ...(Object.keys(headers).length > 0 ? { headerNames: Object.keys(headers) } : {}),
    };
    const id = randomUUID();
    await this.db.query(
      `insert into mcp_connections(
         id, tenant_id, catalogue_id, name, description, icon_data, server_url,
         transport, auth_type, auth_config, encrypted_credentials, status, created_by
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, 'pending', $12)`,
      [
        id,
        tenantId,
        input.catalogueId ?? null,
        name,
        input.description?.trim() || null,
        iconData,
        serverUrl,
        transport,
        authType,
        JSON.stringify(authConfig),
        Object.keys(credentials).length > 0 ? encryptMcpCredentials(this.secret, credentials) : null,
        principalId,
      ],
    );
    if (authType !== "oauth") {
      await this.discover(tenantId, id, principalId).catch(async (error) => {
        await this.setStatus(tenantId, id, "error", error instanceof Error ? error.message : String(error));
      });
    }
    return (await this.get(tenantId, id))!;
  }

  async update(tenantId: string, id: string, patch: McpConnectionPatch): Promise<McpConnectionView | undefined> {
    const row = await this.getRow(tenantId, id);
    if (!row) return undefined;
    const name = patch.name?.trim() || row.name;
    if (name !== row.name) {
      const existing = await this.db.one(
        `select 1 from mcp_connections where tenant_id = $1 and lower(name) = lower($2) and id <> $3`,
        [tenantId, name, id],
      );
      if (existing) throw new McpError("MCP_NAME_TAKEN", "A connection with that name already exists", 409);
    }
    const authConfig = asAuthConfig(row.auth_config);
    if (patch.includeTools !== undefined) {
      authConfig.includeTools = [...patch.includeTools];
    }
    if (patch.risk !== undefined) {
      if (patch.risk) authConfig.risk = patch.risk;
      else delete authConfig.risk;
    }
    if (patch.retryPolicy !== undefined) {
      const retryPolicy = validateRetryPolicy(patch.retryPolicy);
      if (retryPolicy) authConfig.retryPolicy = retryPolicy as unknown as JsonObject;
    }
    await this.db.query(
      `update mcp_connections
       set name = $3, description = $4, icon_data = $5, auth_config = $6::jsonb, updated_at = now()
       where id = $1 and tenant_id = $2`,
      [
        id,
        tenantId,
        name,
        patch.description !== undefined ? patch.description.trim() || null : row.description,
        patch.iconData !== undefined ? validateIcon(patch.iconData) : row.icon_data,
        JSON.stringify(authConfig),
      ],
    );
    const updated = await this.getRow(tenantId, id);
    if (updated) await this.materializeTool(tenantId, updated);
    return this.get(tenantId, id);
  }

  async delete(tenantId: string, id: string): Promise<{ deleted: boolean; disabled: boolean; references: number }> {
    const row = await this.getRow(tenantId, id);
    if (!row) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    const refs = await this.db.one<{ count: string }>(
      `select count(*)::text as count
       from agent_version_tools avt
       join tools t on t.id = avt.tool_id
       where t.connection_id = $1 and t.tenant_id = $2`,
      [id, tenantId],
    );
    const references = Number(refs?.count ?? 0);
    if (references > 0) {
      await this.setStatus(tenantId, id, "disabled", "Connection disabled while it is still attached to an agent");
      return { deleted: false, disabled: true, references };
    }
    await this.db.query(`delete from mcp_connections where id = $1 and tenant_id = $2`, [id, tenantId]);
    return { deleted: true, disabled: false, references: 0 };
  }

  async discover(
    tenantId: string,
    id: string,
    principalId?: string,
  ): Promise<McpConnectionView> {
    const row = await this.getRow(tenantId, id);
    if (!row) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    if (row.status === "disabled") throw new McpConnectionDisabled();
    const transport = await this.transportFor(row);
    try {
      const tools = await transport.listTools();
      // AGT-11: stage a versioned snapshot. Only the first snapshot for a
      // connection is auto-accepted (preserving legacy create flows); later
      // discoveries stay pending until an admin accepts selected changes,
      // so newly discovered tools remain unavailable and failed expansion
      // cannot silently widen existing grants.
      const staged = await this.stageSnapshot(row, tools, principalId);
      const accepted = await this.acceptedSnapshot(row.tenant_id, row.id);
      const acceptedTools = await this.db.query<McpConnectionToolRow>(
        `select * from mcp_connection_tools where connection_id = $1`,
        [row.id],
      );
      if (!accepted && acceptedTools.length === 0) {
        const initialAuthConfig = asAuthConfig(row.auth_config);
        const initialInclude = Array.isArray(initialAuthConfig.includeTools)
          ? initialAuthConfig.includeTools.filter((item): item is string => typeof item === "string")
          : undefined;
        await this.applySnapshot(row, String(staged.id), initialInclude, principalId);
      }
      await this.setStatus(tenantId, id, "connected", null);
      return (await this.get(tenantId, id))!;
    } catch (error) {
      const auth = error instanceof McpAuthRequired;
      await this.setStatus(
        tenantId,
        id,
        auth ? "needs_auth" : "error",
        error instanceof Error ? error.message : String(error),
      );
      if (auth) throw error;
      throw error instanceof McpDiscoveryError
        ? error
        : new McpDiscoveryError(error instanceof Error ? error.message : String(error));
    } finally {
      await transport.close();
    }
  }

  async getDiscoveryState(tenantId: string, id: string): Promise<McpDiscoveryState | undefined> {
    const row = await this.getRow(tenantId, id);
    if (!row) return undefined;
    const accepted = await this.acceptedSnapshot(tenantId, id);
    const pending = await this.stagedSnapshot(tenantId, id);
    return {
      accepted: accepted ? this.snapshotView(accepted) : null,
      pending: pending ? this.snapshotView(pending) : null,
      diff: pending ? this.snapshotView(pending).diff : null,
      affectedDeployments: pending ? this.snapshotView(pending).diff.affectedDeployments : [],
    };
  }

  async acceptDiscovery(
    tenantId: string,
    id: string,
    input: { snapshotId?: string; names?: string[]; principalId?: string },
  ): Promise<{ snapshot: McpDiscoverySnapshotView; connection: McpConnectionView }> {
    const row = await this.getRow(tenantId, id);
    if (!row) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    if (row.status === "disabled") throw new McpConnectionDisabled();
    const staged =
      (input.snapshotId
        ? await this.db.one<Record<string, unknown>>(
            `select * from mcp_discovery_snapshots where id = $1 and tenant_id = $2 and connection_id = $3`,
            [input.snapshotId, tenantId, id],
          )
        : await this.stagedSnapshot(tenantId, id)) ?? undefined;
    if (!staged || staged.status !== "staged") {
      throw new McpError("MCP_DISCOVERY_NOT_PENDING", "No staged discovery snapshot is pending acceptance", 409);
    }
    const snapshot = await this.applySnapshot(row, String(staged.id), input.names, input.principalId);
    return {
      snapshot: this.snapshotView(snapshot),
      connection: (await this.get(tenantId, id))!,
    };
  }

  async rejectDiscovery(
    tenantId: string,
    id: string,
    input: { snapshotId?: string } = {},
  ): Promise<McpDiscoverySnapshotView> {
    const connection = await this.getRow(tenantId, id);
    if (!connection) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    const staged =
      (input.snapshotId
        ? await this.db.one<Record<string, unknown>>(
            `select * from mcp_discovery_snapshots where id = $1 and tenant_id = $2 and connection_id = $3`,
            [input.snapshotId, tenantId, id],
          )
        : await this.stagedSnapshot(tenantId, id)) ?? undefined;
    if (!staged || staged.status !== "staged") {
      throw new McpError("MCP_DISCOVERY_NOT_PENDING", "No staged discovery snapshot is pending review", 409);
    }
    await this.db.query(
      `update mcp_discovery_snapshots set status = 'rejected' where id = $1`,
      [staged.id],
    );
    return this.snapshotView({ ...staged, status: "rejected" });
  }

  /**
   * Deploy preflight (AGT-11): a version binding explicit MCP tool names
   * cannot deploy when an accepted snapshot no longer contains them, or a
   * staged snapshot removes/changes them incompatibly.
   */
  async deploymentPreflightBlockers(
    tenantId: string,
    versionId: string,
  ): Promise<McpPreflightBlocker[]> {
    const bound = await this.db.query<{ name: string; config: Record<string, unknown>; connection_id: string }>(
      `select t.name, tv.config, t.connection_id
       from agent_version_tools avt
       join tools t on t.id = avt.tool_id
       join tool_versions tv on tv.id = avt.tool_version_id
       where avt.version_id = $1 and t.tenant_id = $2 and t.connection_id is not null`,
      [versionId, tenantId],
    );
    const blockers: McpPreflightBlocker[] = [];
    for (const tool of bound) {
      const mcp = (tool.config?.mcp ?? {}) as { includeTools?: unknown };
      const explicitNames = Array.isArray(mcp.includeTools)
        ? mcp.includeTools.filter(
            (entry): entry is string => typeof entry === "string" && !entry.includes("*"),
          )
        : [];
      if (explicitNames.length === 0) continue;
      const acceptedRows = await this.db.query<{ name: string }>(
        `select name from mcp_connection_tools where connection_id = $1`,
        [tool.connection_id],
      );
      const acceptedNames = new Set(acceptedRows.map((entry) => entry.name));
      const hasAcceptedSnapshot = (await this.acceptedSnapshot(tenantId, tool.connection_id)) !== undefined;
      if (hasAcceptedSnapshot) {
        for (const name of explicitNames) {
          if (!acceptedNames.has(name)) {
            blockers.push({ connectionId: tool.connection_id, toolName: name, reason: "removed" });
          }
        }
      }
      const staged = await this.stagedSnapshot(tenantId, tool.connection_id);
      if (staged) {
        const view = this.snapshotView(staged);
        for (const entry of view.diff.removed) {
          if (explicitNames.includes(entry.name)) {
            blockers.push({ connectionId: tool.connection_id, toolName: entry.name, reason: "removed" });
          }
        }
        for (const entry of view.diff.changed) {
          if (entry.incompatible && explicitNames.includes(entry.name)) {
            blockers.push({ connectionId: tool.connection_id, toolName: entry.name, reason: "incompatible" });
          }
        }
      }
    }
    return blockers;
  }

  private snapshotView(row: Record<string, unknown>): McpDiscoverySnapshotView {
    const tools = (Array.isArray(row.tools) ? row.tools : []) as McpDiscoveredTool[];
    const diff = (row.diff ?? {
      added: [],
      changed: [],
      removed: [],
      unchanged: [],
      affectedDeployments: [],
    }) as McpDiscoveryDiff;
    return {
      id: String(row.id),
      connectionId: String(row.connection_id),
      digest: String(row.digest),
      status: row.status as McpDiscoverySnapshotView["status"],
      tools,
      diff,
      createdBy: (row.created_by as string | null) ?? null,
      acceptedBy: (row.accepted_by as string | null) ?? null,
      acceptedAt:
        row.accepted_at instanceof Date
          ? row.accepted_at.toISOString()
          : ((row.accepted_at as string | null) ?? null),
      acceptedNames: Array.isArray(row.accepted_names)
        ? (row.accepted_names as string[])
        : null,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at),
    };
  }

  private async acceptedSnapshot(
    tenantId: string,
    connectionId: string,
  ): Promise<Record<string, unknown> | undefined> {
    return this.db.one(
      `select * from mcp_discovery_snapshots where tenant_id = $1 and connection_id = $2 and status = 'accepted'`,
      [tenantId, connectionId],
    );
  }

  private async stagedSnapshot(
    tenantId: string,
    connectionId: string,
  ): Promise<Record<string, unknown> | undefined> {
    return this.db.one(
      `select * from mcp_discovery_snapshots where tenant_id = $1 and connection_id = $2 and status = 'staged'
       order by created_at desc limit 1`,
      [tenantId, connectionId],
    );
  }

  private async affectedDeploymentsFor(
    tenantId: string,
    connectionId: string,
  ): Promise<McpDiscoveryDiff["affectedDeployments"]> {
    const rows = await this.db.query<{
      deployment_id: string;
      deployment_name: string;
      agent_id: string;
      agent_name: string;
    }>(
      `select distinct d.id as deployment_id, d.name as deployment_name, a.id as agent_id, a.name as agent_name
       from deployments d
       join agents a on a.id = d.agent_id
       join agent_version_tools avt on avt.version_id = d.version_id
       join tools t on t.id = avt.tool_id
       where t.connection_id = $1 and t.tenant_id = $2`,
      [connectionId, tenantId],
    );
    return rows.map((row) => ({
      deploymentId: row.deployment_id,
      deploymentName: row.deployment_name,
      agentId: row.agent_id,
      agentName: row.agent_name,
    }));
  }

  private async stageSnapshot(
    row: McpConnectionRow,
    tools: readonly McpToolDescriptor[],
    principalId?: string,
  ): Promise<Record<string, unknown>> {
    const discovered = tools.map(discoveredTool);
    const byName = new Map<string, McpDiscoveredTool>();
    for (const tool of discovered) byName.set(tool.name, tool);
    const acceptedRows = await this.db.query<McpConnectionToolRow>(
      `select * from mcp_connection_tools where connection_id = $1 order by name asc`,
      [row.id],
    );
    const acceptedSnapshot = await this.acceptedSnapshot(row.tenant_id, row.id);
    const acceptedExecutionByName = new Map<string, McpToolExecution>();
    if (acceptedSnapshot && Array.isArray(acceptedSnapshot.tools)) {
      for (const entry of acceptedSnapshot.tools as McpDiscoveredTool[]) {
        if (entry && typeof entry.name === "string" && entry.execution) {
          acceptedExecutionByName.set(entry.name, entry.execution);
        }
      }
    }
    const previous = new Map<string, McpDiscoveredTool>();
    for (const accepted of acceptedRows) {
      const execution = acceptedExecutionByName.get(accepted.name);
      const descriptor: McpDiscoveredTool = {
        name: accepted.name,
        title: accepted.title,
        description: accepted.description,
        inputSchema: accepted.input_schema,
        outputSchema: accepted.output_schema,
        annotations: accepted.annotations,
        securitySchemes: accepted.security_schemes,
        ...(execution ? { execution } : {}),
        digest:
          accepted.digest ??
          toolDigest({
            name: accepted.name,
            title: accepted.title,
            description: accepted.description,
            inputSchema: accepted.input_schema,
            outputSchema: accepted.output_schema,
            annotations: accepted.annotations,
            securitySchemes: accepted.security_schemes,
            ...(execution ? { execution } : {}),
          }),
        effect: accepted.effect ?? toolEffect({
          name: accepted.name,
          inputSchema: accepted.input_schema,
          annotations: accepted.annotations,
        } as McpToolDescriptor),
      };
      previous.set(accepted.name, descriptor);
    }

    const added: McpCapabilityDiffEntry[] = [];
    const changed: McpCapabilityDiffEntry[] = [];
    const removed: McpCapabilityDiffEntry[] = [];
    const unchanged: string[] = [];
    for (const tool of byName.values()) {
      const before = previous.get(tool.name);
      if (!before) {
        added.push({ name: tool.name, digest: tool.digest, effect: tool.effect });
      } else if (before.digest !== tool.digest) {
        const incompatible =
          canonicalManifestJson(before.inputSchema) !== canonicalManifestJson(tool.inputSchema);
        changed.push({
          name: tool.name,
          digest: tool.digest,
          previousDigest: before.digest,
          effect: tool.effect,
          incompatible,
        });
      } else {
        unchanged.push(tool.name);
      }
    }
    for (const before of previous.values()) {
      if (!byName.has(before.name)) {
        removed.push({ name: before.name, digest: before.digest, effect: before.effect });
      }
    }
    const needsAffected =
      removed.length > 0 || changed.some((entry) => entry.incompatible);
    const diff: McpDiscoveryDiff = {
      added,
      changed,
      removed,
      unchanged: unchanged.sort(),
      affectedDeployments: needsAffected
        ? await this.affectedDeploymentsFor(row.tenant_id, row.id)
        : [],
    };
    const digest = createHash("sha256")
      .update(
        canonicalManifestJson(
          [...byName.values()]
            .map((tool) => ({ name: tool.name, digest: tool.digest }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        ),
      )
      .digest("hex");
    const id = randomUUID();
    return this.db.tx(async (client) => {
      await client.query(
        `update mcp_discovery_snapshots set status = 'superseded'
         where tenant_id = $1 and connection_id = $2 and status = 'staged'`,
        [row.tenant_id, row.id],
      );
      const inserted = await client.query<Record<string, unknown>>(
        `insert into mcp_discovery_snapshots(
           id, tenant_id, connection_id, digest, status, tools, diff, created_by
         ) values ($1, $2, $3, $4, 'staged', $5::jsonb, $6::jsonb, $7)
         returning *`,
        [
          id,
          row.tenant_id,
          row.id,
          digest,
          JSON.stringify([...byName.values()]),
          JSON.stringify(diff),
          principalId ?? null,
        ],
      );
      return inserted.rows[0]!;
    });
  }

  private async applySnapshot(
    row: McpConnectionRow,
    snapshotId: string,
    names: string[] | undefined,
    principalId?: string,
  ): Promise<Record<string, unknown>> {
    const updatedRow = await this.db.tx(async (client) => {
      const locked = await client.query<Record<string, unknown>>(
        `select * from mcp_discovery_snapshots
         where id = $1 and tenant_id = $2 and connection_id = $3 and status = 'staged'
         for update`,
        [snapshotId, row.tenant_id, row.id],
      );
      const snapshot = locked.rows[0];
      if (!snapshot) {
        throw new McpError("MCP_DISCOVERY_NOT_PENDING", "No staged discovery snapshot is pending acceptance", 409);
      }
      const stagedTools = (Array.isArray(snapshot.tools) ? snapshot.tools : []) as McpDiscoveredTool[];
      const stagedNames = new Set(stagedTools.map((tool) => tool.name));
      const selected = names !== undefined ? new Set(names) : new Set(stagedNames);

      const executionByName = new Map<string, McpToolExecution>();
      const prevAccepted = await client.query<{ tools: unknown }>(
        `select tools from mcp_discovery_snapshots
         where tenant_id = $1 and connection_id = $2 and status = 'accepted'
         for update`,
        [row.tenant_id, row.id],
      );
      for (const prev of prevAccepted.rows) {
        if (Array.isArray(prev.tools)) {
          for (const entry of prev.tools as McpDiscoveredTool[]) {
            if (entry && typeof entry.name === "string" && entry.execution) {
              executionByName.set(entry.name, entry.execution);
            }
          }
        }
      }
      for (const tool of stagedTools) {
        if (selected.has(tool.name)) {
          if (tool.execution) {
            executionByName.set(tool.name, tool.execution);
          } else {
            executionByName.delete(tool.name);
          }
        }
      }

      await client.query(
        `update mcp_discovery_snapshots set status = 'superseded'
         where tenant_id = $1 and connection_id = $2 and status = 'accepted'`,
        [row.tenant_id, row.id],
      );
      // Removals always apply: the server no longer offers those tools.
      if (stagedNames.size === 0) {
        await client.query(
          `delete from mcp_connection_tools where connection_id = $1`,
          [row.id],
        );
      } else {
        await client.query(
          `delete from mcp_connection_tools where connection_id = $1 and name <> all($2::text[])`,
          [row.id, [...stagedNames]],
        );
      }
      for (const tool of stagedTools) {
        if (!selected.has(tool.name)) continue;
        await client.query(
          `insert into mcp_connection_tools(
             connection_id, name, title, description, input_schema, output_schema,
             annotations, security_schemes, digest, effect
           ) values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10)
           on conflict (connection_id, name) do update set
             title = excluded.title,
             description = excluded.description,
             input_schema = excluded.input_schema,
             output_schema = excluded.output_schema,
             annotations = excluded.annotations,
             security_schemes = excluded.security_schemes,
             digest = excluded.digest,
             effect = excluded.effect,
             discovered_at = now()`,
          [
            row.id,
            tool.name,
            tool.title,
            tool.description,
            JSON.stringify(tool.inputSchema ?? EMPTY_SCHEMA),
            tool.outputSchema ? JSON.stringify(tool.outputSchema) : null,
            JSON.stringify(tool.annotations ?? {}),
            JSON.stringify(tool.securitySchemes ?? []),
            tool.digest,
            tool.effect,
          ],
        );
      }
      const acceptedNow = await client.query<{ name: string }>(
        `select name from mcp_connection_tools where connection_id = $1 order by name asc`,
        [row.id],
      );
      const acceptedNames = acceptedNow.rows.map((entry) => entry.name);
      const effectiveTools = (
        await client.query<McpConnectionToolRow>(
          `select * from mcp_connection_tools where connection_id = $1 order by name asc`,
          [row.id],
        )
      ).rows.map((entry) => {
        const execution = executionByName.get(entry.name);
        return {
          name: entry.name,
          title: entry.title,
          description: entry.description,
          inputSchema: entry.input_schema,
          outputSchema: entry.output_schema,
          annotations: entry.annotations,
          securitySchemes: entry.security_schemes,
          ...(execution ? { execution } : {}),
          digest: entry.digest,
          effect: entry.effect,
        };
      });
      const updated = await client.query<Record<string, unknown>>(
        `update mcp_discovery_snapshots
         set status = 'accepted', accepted_by = $2, accepted_at = now(), accepted_names = $3::jsonb,
             tools = $4::jsonb
         where id = $1
         returning *`,
        [snapshotId, principalId ?? null, JSON.stringify(acceptedNames), JSON.stringify(effectiveTools)],
      );
      // Materialize with explicit accepted names only: discovery can never
      // widen an existing grant through a glob or an implicit expansion.
      const authConfig = asAuthConfig(row.auth_config);
      authConfig.includeTools = acceptedNames;
      await client.query(
        `update mcp_connections set auth_config = $3::jsonb, updated_at = now()
         where id = $1 and tenant_id = $2`,
        [row.id, row.tenant_id, JSON.stringify(authConfig)],
      );
      return updated.rows[0]!;
    });
    const fresh = await this.getRow(row.tenant_id, row.id);
    if (fresh) await this.materializeTool(row.tenant_id, fresh);
    return updatedRow;
  }

  async startOAuth(
    tenantId: string,
    principalId: string,
    id: string,
  ): Promise<McpOAuthStartResult> {
    const row = await this.getRow(tenantId, id);
    if (!row) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    if (row.auth_type !== "oauth") throw new McpError("MCP_NOT_OAUTH", "This connection does not use OAuth");
    if (row.status === "disabled") throw new McpConnectionDisabled();
    const entry = row.catalogue_id ? catalogueEntry(row.catalogue_id) : undefined;
    const preRegistered = entry?.registration === "pre_registered";
    const resolved = await this.resolveOAuthClient(row);
    const provider = new McpOAuthProvider(this.db, this.config, row, {
      mode: "interactive",
      principalId,
      preRegistered,
      ...(resolved.kind === "app" ? { resolvedClient: resolved.app } : {}),
    });
    const guardedFetch = createGuardedFetch(
      { allowPrivateUrls: this.cfg.allowPrivateUrls },
      this.fetchImpl,
    );
    try {
      const result = await oauthAuth(provider, {
        serverUrl: row.server_url,
        fetchFn: guardedFetch,
      });
      if (result === "AUTHORIZED") {
        const connection = await this.discover(tenantId, id);
        return { connection, status: "connected" };
      }
      if (!provider.authorizationUrl) {
        throw new McpError("MCP_OAUTH_REDIRECT_FAILED", "The MCP server did not return an authorization URL", 502);
      }
      return {
        connection: (await this.get(tenantId, id))!,
        authorizationUrl: provider.authorizationUrl,
        status: "authorization_required",
      };
    } catch (error) {
      if (error instanceof McpAuthRequired || error instanceof McpClientRegistrationRequired) throw error;
      const message = error instanceof Error ? error.message : String(error);
      await this.setStatus(tenantId, id, "error", message);
      if (/registration|client information/i.test(message) && resolved.kind === "sdk") {
        throw new McpClientRegistrationRequired(
          entry?.registration === "auto"
            ? "This provider did not allow automatic OAuth client registration (DCR/CIMD)."
            : "This custom MCP server requires a pre-registered OAuth client or does not support automatic registration (DCR/CIMD). Use bearer/no auth or a server that supports DCR/CIMD.",
          { serverUrl: row.server_url, callbackUrl: mcpOAuthCallbackUrl(this.config) },
        );
      }
      throw new McpError("MCP_OAUTH_START_FAILED", message, 502);
    }
  }

  async finishOAuth(state: string, code: string, iss?: string): Promise<McpOAuthCallbackResult> {
    const row = await this.db.one<{
      tenant_id: string;
      connection_id: string;
      code_verifier: string;
      redirect_uri: string;
      expires_at: Date;
      expected_issuer: string | null;
      issuer_required: boolean;
      oauth_client_id: string | null;
      oauth_client_source: string | null;
    }>(
      `select tenant_id, connection_id, code_verifier, redirect_uri, expires_at,
              expected_issuer, issuer_required, oauth_client_id, oauth_client_source
       from mcp_oauth_states where state = $1`,
      [state],
    );
    if (!row) throw new McpError("MCP_OAUTH_STATE_NOT_FOUND", "OAuth state was not found or was already used", 400);
    if (row.expires_at.getTime() <= Date.now()) {
      await this.db.query(`delete from mcp_oauth_states where state = $1`, [state]);
      throw new McpError("MCP_OAUTH_STATE_EXPIRED", "OAuth state has expired; start the connection again", 400);
    }
    if (row.issuer_required && !iss) {
      throw new McpError("MCP_OAUTH_ISSUER_REQUIRED", "The authorization response is missing the issuer", 400);
    }
    if (iss && row.expected_issuer && iss !== row.expected_issuer) {
      throw new McpError("MCP_OAUTH_ISSUER_MISMATCH", "The authorization response issuer does not match", 400);
    }
    if (!row.oauth_client_id) {
      await this.db.query(`delete from mcp_oauth_states where state = $1`, [state]);
      throw new McpError(
        "MCP_OAUTH_APP_CHANGED",
        "OAuth authorization was started by an older server version or without client binding; restart connection",
        409,
      );
    }
    if (row.redirect_uri !== mcpOAuthCallbackUrl(this.config)) {
      await this.db.query(`delete from mcp_oauth_states where state = $1`, [state]);
      throw new McpError(
        "MCP_OAUTH_REDIRECT_CHANGED",
        "The callback URL changed while authorization was pending; restart connection",
        409,
      );
    }
    await this.db.query(`delete from mcp_oauth_states where state = $1`, [state]);
    const connection = await this.getRow(row.tenant_id, row.connection_id);
    if (!connection) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    const entry = connection.catalogue_id ? catalogueEntry(connection.catalogue_id) : undefined;
    const preRegistered = entry?.registration === "pre_registered";
    const guardedFetch = createGuardedFetch(
      { allowPrivateUrls: this.cfg.allowPrivateUrls },
      this.fetchImpl,
    );
    try {
      let resolved: ResolvedOAuthClient;
      try {
        resolved = await this.resolveOAuthClient(connection);
      } catch (error) {
        if (preRegistered) {
          throw new McpError(
            "MCP_OAUTH_APP_CHANGED",
            "OAuth app changed while authorization was pending; restart connection",
            409,
          );
        }
        throw error;
      }
      let resolvedClient: McpResolvedOAuthApp | undefined;
      if (resolved.kind === "app") {
        if (
          row.oauth_client_source !== resolved.app.source ||
          row.oauth_client_id !== resolved.app.clientId
        ) {
          throw new McpError(
            "MCP_OAUTH_APP_CHANGED",
            "OAuth app changed while authorization was pending; restart connection",
            409,
          );
        }
        resolvedClient = resolved.app;
      } else {
        if (row.oauth_client_source !== null) {
          throw new McpError(
            "MCP_OAUTH_APP_CHANGED",
            "OAuth app source changed while authorization was pending; restart connection",
            409,
          );
        }
        const credentials = decryptMcpCredentials(this.secret, connection.encrypted_credentials);
        if (!credentials.client?.client_id || credentials.client.client_id !== row.oauth_client_id) {
          throw new McpError(
            "MCP_OAUTH_APP_CHANGED",
            "OAuth client changed while authorization was pending; restart connection",
            409,
          );
        }
      }
      const provider = new McpOAuthProvider(this.db, this.config, connection, {
        mode: "interactive",
        state,
        codeVerifierOverride: row.code_verifier,
        authorizationCodeFlow: true,
        preRegistered,
        ...(resolvedClient ? { resolvedClient } : {}),
      });
      await oauthAuth(provider, {
        serverUrl: connection.server_url,
        authorizationCode: code,
        fetchFn: guardedFetch,
      });
      const authorized = await this.getRow(row.tenant_id, row.connection_id);
      if (authorized) {
        const identity = await this.resolveOAuthIdentity(authorized, guardedFetch);
        if (identity) {
          const duplicate = await this.db.one<{ name: string }>(
            `select name from mcp_connections
             where tenant_id = $1
               and coalesce(catalogue_id, server_url) = coalesce($2, $3)
               and account_identity = $4
               and id <> $5
             limit 1`,
            [
              row.tenant_id,
              authorized.catalogue_id,
              authorized.server_url,
              identity.accountIdentity,
              authorized.id,
            ],
          );
          if (duplicate) {
            throw new McpError(
              "MCP_ACCOUNT_ALREADY_CONNECTED",
              `This account (${identity.accountLabel}) is already connected as “${duplicate.name}”. Remove the duplicate or reconnect the existing connection.`,
              409,
            );
          }
          try {
            await this.db.query(
              `update mcp_connections
               set account_identity = $3, account_label = $4, account_email = $5, updated_at = now()
               where id = $1 and tenant_id = $2`,
              [
                row.connection_id,
                row.tenant_id,
                identity.accountIdentity,
                identity.accountLabel,
                identity.accountEmail,
              ],
            );
          } catch (error) {
            if (
              error &&
              typeof error === "object" &&
              "code" in error &&
              (error as { code?: string }).code === "23505"
            ) {
              throw new McpError(
                "MCP_ACCOUNT_ALREADY_CONNECTED",
                `This account (${identity.accountLabel}) is already connected to this tool.`,
                409,
              );
            }
            throw error;
          }
        }
      }
      await this.discover(row.tenant_id, row.connection_id);
      return {
        tenantId: row.tenant_id,
        connectionId: row.connection_id,
        connectionName: connection.name,
      };
    } catch (error) {
      await this.setStatus(
        row.tenant_id,
        row.connection_id,
        "needs_auth",
        error instanceof Error ? error.message : String(error),
      );
      throw error instanceof McpError
        ? error
        : new McpError("MCP_OAUTH_CALLBACK_FAILED", error instanceof Error ? error.message : String(error), 502);
    }
  }

  async disconnect(tenantId: string, id: string): Promise<McpConnectionView | undefined> {
    const row = await this.getRow(tenantId, id);
    if (!row) return undefined;
    const credentials = decryptMcpCredentials(this.secret, row.encrypted_credentials);
    const authConfig = asAuthConfig(row.auth_config);
    if (row.auth_type === "oauth") {
      delete credentials.tokens;
      delete credentials.client;
      delete authConfig.discovery;
      delete authConfig.clientSource;
      delete authConfig.clientId;
    } else if (row.auth_type === "bearer") {
      delete credentials.headers;
    }
    const encrypted =
      Object.keys(credentials).length > 0 ? encryptMcpCredentials(this.secret, credentials) : null;
    await this.db.query(
      `update mcp_connections
       set encrypted_credentials = $3, auth_config = $4::jsonb, status = 'needs_auth',
           last_error = null, updated_at = now()
       where id = $1 and tenant_id = $2`,
      [id, tenantId, encrypted, JSON.stringify(authConfig)],
    );
    await this.db.query(`delete from mcp_oauth_states where connection_id = $1 and tenant_id = $2`, [id, tenantId]);
    return this.get(tenantId, id);
  }

  async health(tenantId: string): Promise<McpHealth> {
    const rows = await this.db.query<{ status: string; count: string }>(
      `select status, count(*)::text as count from mcp_connections where tenant_id = $1 group by status`,
      [tenantId],
    );
    const connections: Record<string, number> = {};
    for (const row of rows) connections[row.status] = Number(row.count);
    const failing = (connections.error ?? 0) + (connections.needs_auth ?? 0);
    return { status: failing > 0 ? "degraded" : "ok", connections, failing };
  }

  private async loadAcceptedToolDescriptors(
    tenantId: string,
    row: McpConnectionRow,
  ): Promise<McpToolDescriptor[]> {
    const accepted = await this.acceptedSnapshot(tenantId, row.id);
    if (!accepted) {
      if (row.status === "needs_auth") {
        throw new McpAuthRequired(
          "This MCP connection needs to be authorized before it can be used",
          row.id,
        );
      }
      throw new McpDiscoveryRequired(undefined, row.id);
    }
    const rows = await this.db.query<McpConnectionToolRow>(
      `select * from mcp_connection_tools where connection_id = $1 order by name asc`,
      [row.id],
    );
    const executionByName = new Map<string, McpToolExecution>();
    if (Array.isArray(accepted.tools)) {
      for (const entry of accepted.tools as McpDiscoveredTool[]) {
        if (entry && typeof entry.name === "string" && entry.execution) {
          executionByName.set(entry.name, entry.execution);
        }
      }
    }
    const authConfig = asAuthConfig(row.auth_config);
    const allowSet = Array.isArray(authConfig.includeTools)
      ? new Set(authConfig.includeTools.filter((item): item is string => typeof item === "string"))
      : undefined;
    return rows
      .filter((entry) => !allowSet || allowSet.has(entry.name))
      .map((entry) => {
        const execution = executionByName.get(entry.name);
        return {
          name: entry.name,
          ...(entry.title != null ? { title: entry.title } : {}),
          ...(entry.description != null ? { description: entry.description } : {}),
          inputSchema: entry.input_schema,
          ...(entry.output_schema != null ? { outputSchema: entry.output_schema } : {}),
          ...(entry.annotations ? { annotations: entry.annotations } : {}),
          ...(entry.security_schemes ? { securitySchemes: entry.security_schemes } : {}),
          ...(execution ? { execution } : {}),
        };
      });
  }

  async resolveToolTransport(
    tenantId: string,
    connectionId: string,
  ): Promise<{ transport: McpSdkTransport; connectionName: string; close: () => Promise<void> }> {
    const row = await this.getRow(tenantId, connectionId);
    if (!row) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    if (row.status === "disabled") throw new McpConnectionDisabled();
    let knownTools: McpToolDescriptor[] | undefined;
    try {
      knownTools = await this.loadAcceptedToolDescriptors(tenantId, row);
    } catch (error) {
      if (!(error instanceof McpDiscoveryRequired) && !(error instanceof McpAuthRequired)) {
        throw error;
      }
    }
    const transport = await this.transportFor(row, {
      mode: "run",
      ...(knownTools ? { knownTools } : {}),
    });
    return { transport, connectionName: row.name, close: () => transport.close() };
  }

  clientMetadataDocument(): JsonObject | undefined {
    const clientId = mcpClientMetadataUrl(this.config);
    if (!clientId) return undefined;
    const baseUrl = (this.config.publicBaseUrl ?? "").replace(/\/$/, "");
    return {
      client_id: clientId,
      client_name: "KasiTek Agent Server",
      client_uri: baseUrl,
      redirect_uris: [mcpOAuthCallbackUrl(this.config)],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  async resolveToolConfig(
    tenantId: string,
    tool: ToolConfig,
  ): Promise<McpResolvedToolConfig> {
    if (tool.kind !== "mcp") return { close: async () => undefined };
    const mcp = tool.mcp as { connectionId?: string } | undefined;
    if (!mcp?.connectionId) return { close: async () => undefined };
    const row = await this.getRow(tenantId, mcp.connectionId);
    if (!row) throw new McpError("MCP_NOT_FOUND", "MCP connection not found", 404);
    if (row.status === "disabled") throw new McpConnectionDisabled();
    const acceptedTools = await this.loadAcceptedToolDescriptors(tenantId, row);
    const transport = await this.transportFor(row, { mode: "run", knownTools: acceptedTools });
    const authConfig = asAuthConfig(row.auth_config);
    const connectionRisk =
      typeof authConfig.risk === "string" ? (authConfig.risk as ToolRisk) : undefined;
    const retryPolicy = extractRetryPolicy(authConfig.retryPolicy);
    return {
      transport,
      connectionName: row.name,
      acceptedTools,
      ...(connectionRisk ? { connectionRisk } : {}),
      ...(retryPolicy ? { retryPolicy } : {}),
      close: () => transport.close(),
    };
  }

  private async getRow(tenantId: string, id: string): Promise<McpConnectionRow | undefined> {
    return this.db.one<McpConnectionRow>(
      `select * from mcp_connections where id = $1 and tenant_id = $2`,
      [id, tenantId],
    );
  }

  private async resolveOAuthIdentity(
    row: McpConnectionRow,
    guardedFetch: typeof fetch,
  ): Promise<OAuthAccountIdentity | undefined> {
    const credentials = decryptMcpCredentials(this.secret, row.encrypted_credentials);
    const tokens = credentials.tokens;
    if (!tokens) return undefined;
    const authConfig = asAuthConfig(row.auth_config);
    const discovery = authConfig.discovery as
      | {
          authorizationServerMetadata?: {
            userinfo_endpoint?: unknown;
            issuer?: unknown;
          };
        }
      | undefined;
    const metadata = discovery?.authorizationServerMetadata;
    let claims = decodeJwtClaims(tokens.id_token);
    const userinfoEndpoint =
      typeof metadata?.userinfo_endpoint === "string" ? metadata.userinfo_endpoint : undefined;
    if (userinfoEndpoint && tokens.access_token) {
      try {
        const response = await guardedFetch(userinfoEndpoint, {
          headers: { accept: "application/json", authorization: `Bearer ${tokens.access_token}` },
        });
        if (response.ok) {
          const body = (await response.json().catch(() => null)) as unknown;
          if (body && typeof body === "object" && !Array.isArray(body)) {
            claims = { ...(claims ?? {}), ...(body as Record<string, unknown>) };
          }
        }
      } catch {
        // Identity enrichment is best-effort; authorization itself succeeded.
      }
    }
    const metadataIssuer = typeof metadata?.issuer === "string" ? metadata.issuer : undefined;
    const resolved = claims ? identityFromClaims(claims, metadataIssuer ?? row.server_url) : undefined;
    if (resolved?.accountEmail) return resolved;
    // Linear's MCP OAuth tokens may not include an id_token or userinfo
    // endpoint, so resolve the viewer email from the Linear API directly.
    if (row.catalogue_id === "linear" && tokens.access_token) {
      try {
        const response = await guardedFetch("https://api.linear.app/graphql", {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            authorization: `Bearer ${tokens.access_token}`,
          },
          body: JSON.stringify({ query: "query Viewer { viewer { id email name } }" }),
          signal: AbortSignal.timeout(5_000),
        });
        if (response.ok) {
          const payload = (await response.json().catch(() => null)) as
            | { data?: { viewer?: { id?: unknown; email?: unknown; name?: unknown } } }
            | null;
          const viewer = payload?.data?.viewer;
          const linearClaims = {
            sub: viewer?.id,
            email: viewer?.email,
            name: viewer?.name,
            iss: "https://linear.app",
          };
          const linearIdentity = identityFromClaims(linearClaims);
          if (linearIdentity) return linearIdentity;
        }
      } catch {
        // Fall back to any generic claims when the provider probe fails.
      }
    }
    return resolved;
  }

  private toView(row: McpConnectionRow, toolCount: number, tools?: McpConnectionToolView[]): McpConnectionView {
    return {
      id: row.id,
      catalogue_id: row.catalogue_id,
      name: row.name,
      description: row.description,
      icon_data: row.icon_data,
      server_url: row.server_url,
      transport: row.transport,
      auth_type: row.auth_type,
      auth_config: asAuthConfig(row.auth_config),
      status: row.status,
      last_error: row.last_error,
      account_label: row.account_label ?? null,
      account_email: row.account_email ?? null,
      ...(row.catalogue_review_required !== undefined
        ? { catalogue_review_required: row.catalogue_review_required }
        : {}),
      ...(row.catalogue_review_reason !== undefined
        ? { catalogue_review_reason: row.catalogue_review_reason }
        : {}),
      ...(row.auth_type === "oauth"
        ? { oauth_callback_url: mcpOAuthCallbackUrl(this.config) }
        : {}),
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
      tool_count: toolCount,
      ...(tools ? { tools } : {}),
    };
  }

  private async transportFor(
    row: McpConnectionRow,
    options: {
      mode?: "interactive" | "run";
      state?: string;
      principalId?: string;
      knownTools?: readonly McpToolDescriptor[];
    } = {},
  ): Promise<McpSdkTransport> {
    const current = await this.refreshIfNeeded(row);
    const credentials = decryptMcpCredentials(this.secret, current.encrypted_credentials);
    const headers = credentials.headers ?? {};
    const entry = current.catalogue_id ? catalogueEntry(current.catalogue_id) : undefined;
    const preRegistered = entry?.registration === "pre_registered";
    let resolved: ResolvedOAuthClient | undefined;
    let resolutionError: unknown;
    if (current.auth_type === "oauth") {
      try {
        resolved = await this.resolveOAuthClient(current);
      } catch (error) {
        resolutionError = error;
        if (!preRegistered || !credentials.tokens?.access_token) throw error;
      }
    }
    const authProvider =
      current.auth_type === "oauth"
        ? new McpOAuthProvider(this.db, this.config, current, {
            mode: options.mode ?? "run",
            preRegistered,
            ...(options.state ? { state: options.state } : {}),
            ...(options.principalId ? { principalId: options.principalId } : {}),
            ...(resolved?.kind === "app" ? { resolvedClient: resolved.app } : {}),
            ...(resolutionError instanceof Error ? { resolutionError } : {}),
          })
        : undefined;
    return new McpSdkTransport({
      connectionId: current.id,
      serverUrl: current.server_url,
      transport: current.transport,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(authProvider ? { authProvider } : {}),
      fetch: createGuardedFetch({ allowPrivateUrls: this.cfg.allowPrivateUrls }, this.fetchImpl),
      timeoutMs: this.cfg.requestTimeoutMs,
      cacheTtlMs: this.cfg.discoveryCacheTtlMs,
      ...(this.tracer ? { tracer: this.tracer } : {}),
      ...(options.knownTools ? { knownTools: options.knownTools } : {}),
    });
  }

  private async refreshIfNeeded(row: McpConnectionRow): Promise<McpConnectionRow> {
    if (row.auth_type !== "oauth") return row;
    const credentials = decryptMcpCredentials(this.secret, row.encrypted_credentials);
    const tokens = credentials.tokens;
    if (
      !tokens?.expires_at ||
      !tokens.refresh_token ||
      tokens.expires_at > Date.now() + 5 * 60 * 1000
    ) {
      return row;
    }
    const key = `${row.tenant_id}:${row.id}`;
    let lock = this.refreshLocks.get(key);
    if (!lock) {
      lock = (async () => {
        const current = (await this.getRow(row.tenant_id, row.id)) ?? row;
        const currentCredentials = decryptMcpCredentials(this.secret, current.encrypted_credentials);
        const currentTokens = currentCredentials.tokens;
        if (
          !currentTokens?.refresh_token ||
          !currentTokens.expires_at ||
          currentTokens.expires_at > Date.now() + 5 * 60 * 1000
        ) {
          return;
        }
        const entry = current.catalogue_id ? catalogueEntry(current.catalogue_id) : undefined;
        const preRegistered = entry?.registration === "pre_registered";
        const resolved = await this.resolveOAuthClient(current);
        const expectedClientId =
          resolved.kind === "app" ? resolved.app.clientId : currentCredentials.client?.client_id;
        if (
          !expectedClientId ||
          !currentTokens.oauth_client_id ||
          currentTokens.oauth_client_id !== expectedClientId
        ) {
          const message = expectedClientId
            ? TOKEN_PROVENANCE_MISMATCH_MESSAGE
            : "Reconnect this connection: no OAuth client registration is available for the saved tokens.";
          await this.setStatus(row.tenant_id, row.id, "needs_auth", message);
          throw new McpAuthRequired(message, row.id);
        }
        const provider = new McpOAuthProvider(this.db, this.config, current, {
          mode: "run",
          preRegistered,
          ...(resolved.kind === "app" ? { resolvedClient: resolved.app } : {}),
        });
        const guardedFetch = createGuardedFetch(
          { allowPrivateUrls: this.cfg.allowPrivateUrls },
          this.fetchImpl,
        );
        await oauthAuth(provider, { serverUrl: current.server_url, fetchFn: guardedFetch });
      })().finally(() => this.refreshLocks.delete(key));
      this.refreshLocks.set(key, lock);
    }
    try {
      await lock;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.setStatus(row.tenant_id, row.id, "needs_auth", message);
      throw error instanceof McpAuthRequired
        ? error
        : new McpAuthRequired(`MCP authorization expired: ${message}`, row.id);
    }
    return (await this.getRow(row.tenant_id, row.id)) ?? row;
  }

  private async replaceTools(row: McpConnectionRow, tools: readonly McpToolDescriptor[]): Promise<void> {
    const byName = new Map<string, McpToolDescriptor>();
    for (const tool of tools) byName.set(tool.name, tool);
    await this.db.tx(async (client) => {
      await client.query(`delete from mcp_connection_tools where connection_id = $1`, [row.id]);
      for (const tool of byName.values()) {
        await client.query(
          `insert into mcp_connection_tools(
             connection_id, name, title, description, input_schema, output_schema,
             annotations, security_schemes
           ) values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb)`,
          [
            row.id,
            tool.name,
            tool.title ?? null,
            tool.description ?? null,
            JSON.stringify(tool.inputSchema ?? EMPTY_SCHEMA),
            tool.outputSchema ? JSON.stringify(tool.outputSchema) : null,
            JSON.stringify(tool.annotations ?? {}),
            JSON.stringify(tool.securitySchemes ?? []),
          ],
        );
      }
    });
  }

  private async uniqueToolName(tenantId: string, base: string, connectionId: string): Promise<string> {
    let candidate = base;
    let suffix = 2;
    for (;;) {
      const existing = await this.db.one<{ id: string }>(
        `select id from tools where tenant_id = $1 and name = $2 and connection_id <> $3`,
        [tenantId, candidate, connectionId],
      );
      if (!existing) return candidate;
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
  }

  private async materializeTool(tenantId: string, connection: McpConnectionRow): Promise<string> {
    const authConfig = asAuthConfig(connection.auth_config);
    const includeTools = Array.isArray(authConfig.includeTools)
      ? authConfig.includeTools.filter((item): item is string => typeof item === "string")
      : undefined;
    const risk = typeof authConfig.risk === "string" ? authConfig.risk : undefined;
    const retryPolicy = extractRetryPolicy(authConfig.retryPolicy);
    const slug = connectionSlug(connection.name);
    const toolName = await this.uniqueToolName(tenantId, `mcp_${slug}`, connection.id);
    const prefix = `${toolName}__`;
    const toolConfig: JsonObject = {
      description: connection.description ?? connection.name,
      displayName: connection.name,
      ...(risk ? { risk } : {}),
      mcp: {
        connectionId: connection.id,
        transport: connection.transport,
        prefix,
        ...(includeTools !== undefined ? { includeTools } : {}),
        ...(retryPolicy ? { retryPolicy: retryPolicy as unknown as JsonObject } : {}),
      },
    };
    const configHash = hashToolConfig(EMPTY_SCHEMA, toolConfig);
    const existing = await this.db.one<{ id: string }>(
      `select id from tools where connection_id = $1 and tenant_id = $2`,
      [connection.id, tenantId],
    );
    if (!existing) {
      const toolId = randomUUID();
      const versionId = randomUUID();
      await this.db.tx(async (client) => {
        await client.query(
          `insert into tools(id, tenant_id, name, kind, schema, config, connection_id)
           values ($1, $2, $3, 'mcp', $4::jsonb, $5::jsonb, $6)`,
          [toolId, tenantId, toolName, JSON.stringify(EMPTY_SCHEMA), JSON.stringify(toolConfig), connection.id],
        );
        await client.query(
          `insert into tool_versions(id, tool_id, version, schema, config, config_hash)
           values ($1, $2, 1, $3::jsonb, $4::jsonb, $5)`,
          [versionId, toolId, JSON.stringify(EMPTY_SCHEMA), JSON.stringify(toolConfig), configHash],
        );
      });
      return toolId;
    }
    await this.db.query(
      `update tools set name = $2, config = $3::jsonb where id = $1`,
      [existing.id, toolName, JSON.stringify(toolConfig)],
    );
    const latest = await this.db.one<{ version: number; config_hash: string }>(
      `select version, config_hash from tool_versions where tool_id = $1 order by version desc limit 1`,
      [existing.id],
    );
    if (!latest || latest.config_hash !== configHash) {
      await this.db.query(
        `insert into tool_versions(id, tool_id, version, schema, config, config_hash)
         values ($1, $2, $3, $4::jsonb, $5::jsonb, $6)`,
        [randomUUID(), existing.id, (latest?.version ?? 0) + 1, JSON.stringify(EMPTY_SCHEMA), JSON.stringify(toolConfig), configHash],
      );
    }
    return existing.id;
  }

  private async setStatus(
    tenantId: string,
    id: string,
    status: McpConnectionStatus,
    lastError: string | null,
  ): Promise<void> {
    await this.db.query(
      `update mcp_connections set status = $3, last_error = $4, updated_at = now()
       where id = $1 and tenant_id = $2`,
      [id, tenantId, status, lastError],
    );
  }
}

export function createMcpConnectionService(
  db: Database,
  config: ServerConfig,
  options: McpConnectionServiceOptions = {},
): McpConnectionService {
  return new McpConnectionService(db, config, options);
}
