import { randomBytes } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import type { ServerConfig } from "../config.js";
import { workspacePermissions } from "../access.js";
import { decryptUiSecret, encryptUiSecret } from "../ui-auth.js";
import {
  assertManagedFeature,
  assertManagedLimit,
  createManagedEntitlements,
  type ManagedEntitlementSnapshot,
  type ManagedEntitlements,
} from "../managed-entitlements.js";
import {
  ChannelAdapterError,
  messagingRoutingConfigSchema,
  type MessagingChannelKind,
  type MessagingRoutingConfig,
} from "./adapters/contracts.js";
import { messagingChannelAdapter } from "./adapters/registry.js";
import {
  CHANNEL_KINDS,
  MESSAGING_CREDENTIAL_FIELDS,
  MESSAGING_REQUIRED_CREDENTIALS,
  MAX_CHANNEL_CREDENTIAL_LENGTH,
  MAX_CHANNEL_CREDENTIALS,
  ChannelError,
  channelCatalogue,
  channelRequiresCredentials,
  channelRequiresOrigins,
  channelRequiresRouting,
  channelSupportsAppearance,
  channelUsageLimitsPatchSchema,
  channelUsageLimitsSchema,
  defaultChannelUsageLimits,
  generateChannelVerifyToken,
  hasControlCharacter,
  hashChannelVerifyToken,
  isChannelKind,
  isChannelStatus,
  isImplementedChannelKind,
  isMessagingChannelKind,
  maskChannelCredentialHint,
  normalizeChannelPublicBaseUrl,
  validateAllowedOriginsInput,
  validateMessagingCredentialValue,
  verifyChannelVerifyTokenHash,
  websiteAppearancePatchSchema,
  websiteAppearanceSchema,
  zodFieldErrors,
  type ChannelCatalogue,
  type ChannelConfigView,
  type ChannelCreateInput,
  type ChannelFieldError,
  type ChannelKind,
  type ChannelMetaOAuthStatus,
  type ChannelReadiness,
  type ChannelReadinessReason,
  type ChannelStatus,
  type ChannelUpdateInput,
  type ChannelUsageLimits,
  type ChannelView,
  type MetaChannelOAuthAsset,
  type MetaChannelOAuthSessionView,
  type WebsiteAppearance,
} from "./contracts.js";
import {
  deleteAgentChannelRow,
  executorForClient,
  findMetaOAuthChannels,
  generateChannelId,
  generateChannelPublicKey,
  getAgentChannelRow,
  getMetaOAuthSessionByState,
  getTenantMetaOAuthSession,
  insertAgentChannelRow,
  insertMetaOAuthSessionRow,
  listAgentChannelRows,
  listTenantChannelRows,
  updateAgentChannelRow,
  updateMetaOAuthSessionRow,
  type AgentChannelRow,
  type ChannelQueryExecutor,
} from "./store.js";

export interface ResolvedMetaOAuthAppContext {
  source: "workspace" | "deployment";
  appId: string;
  appSecret: string;
  embeddedSignupConfigId: string | null;
  webhookSecretHash: string | null;
  webhookUrl: string | null;
}

export interface MetaOAuthAppResolver {
  resolveMetaOAuthApp(tenantId: string): Promise<ResolvedMetaOAuthAppContext | null>;
  resolveMetaOAuthAppBySource(
    source: "deployment" | "workspace",
    tenantId?: string,
  ): Promise<ResolvedMetaOAuthAppContext | null>;
}

export type ChannelServiceConfig = Partial<
  Pick<ServerConfig, "secretsKey" | "ui" | "managedEntitlements">
> & {
  publicBaseUrl?: string | null;
};

export interface ChannelServiceOptions {
  /** Overrides the configured public base URL (null explicitly disables URLs). */
  publicBaseUrl?: string | null;
  /** Overrides the connection/secrets encryption key. */
  secretsKey?: string;
  /** Optional resolver for deployment/workspace Meta OAuth apps. */
  metaOAuthAppResolver?: MetaOAuthAppResolver;
  /** Optional injectable fetch for Meta Graph API calls (tests). */
  metaFetch?: typeof fetch;
  /** Optional managed entitlement client (built from config when omitted). */
  managedEntitlements?: ManagedEntitlements;
}

export interface ChannelCaller {
  tenantId: string;
  principalId?: string;
  grants?: readonly string[];
  role: "admin" | "user";
  scopedGrants?: boolean;
  restrictedProjectId?: string | null;
}

interface AgentRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  name: string;
}

interface LiveDeploymentRow {
  deployment_id: string;
  paused: boolean;
  published: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return null;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "23505";
}

function defaultChannelName(kind: ChannelKind): string {
  switch (kind) {
    case "website":
      return "Website";
    case "whatsapp":
      return "WhatsApp";
    case "facebook":
      return "Facebook Messenger";
    case "instagram":
      return "Instagram DM";
    case "telegram":
      return "Telegram";
  }
}

type ValidationCategory =
  | "request"
  | "kind"
  | "name"
  | "status"
  | "config"
  | "appearance"
  | "origins"
  | "limits"
  | "credentials";

const CATEGORY_CODES: Record<ValidationCategory, string> = {
  request: "INVALID_CHANNEL_REQUEST",
  kind: "INVALID_CHANNEL_KIND",
  name: "INVALID_CHANNEL_NAME",
  status: "INVALID_CHANNEL_STATUS",
  config: "INVALID_CHANNEL_CONFIG",
  appearance: "INVALID_CHANNEL_APPEARANCE",
  origins: "INVALID_CHANNEL_ORIGINS",
  limits: "INVALID_CHANNEL_LIMITS",
  credentials: "INVALID_CHANNEL_CREDENTIALS",
};

const CATEGORY_MESSAGES: Record<ValidationCategory, string> = {
  request: "Channel request is invalid.",
  kind: "Channel kind is invalid.",
  name: "Channel name is invalid.",
  status: "Channel status is invalid.",
  config: "Channel config is invalid.",
  appearance: "Channel appearance is invalid.",
  origins: "Allowed origins are invalid.",
  limits: "Channel usage limits are invalid.",
  credentials: "Channel credentials are invalid.",
};

class ValidationCollector {
  private readonly entries: Array<{
    category: ValidationCategory;
    fieldPath: string;
    message: string;
  }> = [];

  add(category: ValidationCategory, fieldPath: string, message: string): void {
    this.entries.push({ category, fieldPath, message });
  }

  addFieldErrors(category: ValidationCategory, errors: ChannelFieldError[]): void {
    for (const entry of errors) {
      this.add(category, entry.fieldPath, entry.message);
    }
  }

  get hasErrors(): boolean {
    return this.entries.length > 0;
  }

  throwIfAny(): void {
    if (this.entries.length === 0) return;
    const categories = new Set(this.entries.map((entry) => entry.category));
    const only = categories.size === 1 ? this.entries[0]!.category : undefined;
    const code = only ? CATEGORY_CODES[only] : "INVALID_CHANNEL_REQUEST";
    const message = only ? CATEGORY_MESSAGES[only] : "Channel request contains invalid fields.";
    const fieldErrors = this.entries.map((entry) => ({
      fieldPath: entry.fieldPath,
      message: entry.message,
    }));
    throw new ChannelError(400, code, message, {
      fieldErrors,
      fieldPath: fieldErrors[0]?.fieldPath,
    });
  }
}

const CREATE_FIELDS = new Set([
  "kind",
  "name",
  "status",
  "config",
  "appearance",
  "allowedOrigins",
  "limits",
  "routing",
  "credentials",
]);

const UPDATE_FIELDS = new Set([
  "name",
  "status",
  "config",
  "appearance",
  "allowedOrigins",
  "limits",
  "routing",
  "credentials",
  "rotateWebhookSecret",
  "expectedRevision",
  "revision",
]);

const CONFIG_FIELDS = new Set(["appearance", "allowedOrigins", "limits", "routing"]);

function readRequestBody(
  input: unknown,
  allowed: ReadonlySet<string>,
  collector: ValidationCollector,
): Record<string, unknown> | undefined {
  if (!isPlainObject(input)) {
    collector.add("request", "body", "Request body must be an object.");
    return undefined;
  }
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      collector.add("request", key, `Unknown field "${key}".`);
    }
  }
  return input;
}

function parseName(
  value: unknown,
  collector: ValidationCollector,
  fieldPath = "name",
): string | undefined {
  if (typeof value !== "string") {
    collector.add("name", fieldPath, "name must be a non-empty string.");
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120 || hasControlCharacter(trimmed)) {
    collector.add("name", fieldPath, "name must be 1-120 characters without control characters.");
    return undefined;
  }
  return trimmed;
}

function parseStatus(
  value: unknown,
  collector: ValidationCollector,
  fieldPath = "status",
): ChannelStatus | undefined {
  if (!isChannelStatus(value)) {
    collector.add("status", fieldPath, 'status must be "active" or "paused".');
    return undefined;
  }
  return value;
}

interface ConfigSections {
  appearance?: { provided: boolean; value: unknown };
  allowedOrigins?: { provided: boolean; value: unknown };
  limits?: { provided: boolean; value: unknown };
  routing?: { provided: boolean; value: unknown };
}

function extractConfigSections(
  body: Record<string, unknown>,
  collector: ValidationCollector,
): ConfigSections {
  let nested: Record<string, unknown> | undefined;
  if (hasOwn(body, "config") && body.config !== undefined) {
    if (!isPlainObject(body.config)) {
      collector.add("config", "config", "config must be an object.");
    } else {
      nested = body.config;
      for (const key of Object.keys(nested)) {
        if (!CONFIG_FIELDS.has(key)) {
          collector.add("config", `config.${key}`, `Unknown field "${key}".`);
        }
      }
    }
  }
  const pick = (
    key: "appearance" | "allowedOrigins" | "limits" | "routing",
    category: ValidationCategory,
  ): { provided: boolean; value: unknown } => {
    const topProvided = hasOwn(body, key) && body[key] !== undefined;
    const nestedProvided = nested !== undefined && hasOwn(nested, key) && nested[key] !== undefined;
    if (topProvided && nestedProvided) {
      collector.add(category, key, `${key} must be provided either at the top level or under config, not both.`);
      return { provided: false, value: undefined };
    }
    if (topProvided) return { provided: true, value: body[key] };
    if (nestedProvided) return { provided: true, value: nested![key] };
    return { provided: false, value: undefined };
  };
  return {
    appearance: pick("appearance", "appearance"),
    allowedOrigins: pick("allowedOrigins", "origins"),
    limits: pick("limits", "limits"),
    routing: pick("routing", "config"),
  };
}

function parseAppearanceCreate(
  value: unknown,
  collector: ValidationCollector,
  fieldPath = "appearance",
): WebsiteAppearance | undefined {
  if (value === undefined) return websiteAppearanceSchema.parse({});
  if (!isPlainObject(value)) {
    collector.add("appearance", fieldPath, "appearance must be an object.");
    return undefined;
  }
  const parsed = websiteAppearanceSchema.safeParse(value);
  if (!parsed.success) {
    collector.addFieldErrors("appearance", zodFieldErrors(parsed.error, fieldPath));
    return undefined;
  }
  return parsed.data;
}

function parseAppearanceUpdate(
  value: unknown,
  existing: WebsiteAppearance,
  collector: ValidationCollector,
  fieldPath = "appearance",
): WebsiteAppearance | undefined {
  if (!isPlainObject(value)) {
    collector.add("appearance", fieldPath, "appearance must be an object.");
    return undefined;
  }
  const patch = websiteAppearancePatchSchema.safeParse(value);
  if (!patch.success) {
    collector.addFieldErrors("appearance", zodFieldErrors(patch.error, fieldPath));
    return undefined;
  }
  const cleanPatch = Object.fromEntries(
    Object.entries(patch.data).filter(([, entry]) => entry !== undefined),
  );
  const parsed = websiteAppearanceSchema.safeParse({ ...existing, ...cleanPatch });
  if (!parsed.success) {
    collector.addFieldErrors("appearance", zodFieldErrors(parsed.error, fieldPath));
    return undefined;
  }
  return parsed.data;
}

function parseLimits(
  value: unknown,
  mode: "create" | "update",
  existing: ChannelUsageLimits,
  collector: ValidationCollector,
  fieldPath = "limits",
): ChannelUsageLimits | undefined {
  if (!isPlainObject(value)) {
    collector.add("limits", fieldPath, "limits must be an object.");
    return undefined;
  }
  if (mode === "create") {
    const parsed = channelUsageLimitsSchema.safeParse(value);
    if (!parsed.success) {
      collector.addFieldErrors("limits", zodFieldErrors(parsed.error, fieldPath));
      return undefined;
    }
    return parsed.data;
  }
  const patch = channelUsageLimitsPatchSchema.safeParse(value);
  if (!patch.success) {
    collector.addFieldErrors("limits", zodFieldErrors(patch.error, fieldPath));
    return undefined;
  }
  const cleanPatch = Object.fromEntries(
    Object.entries(patch.data).filter(([, entry]) => entry !== undefined),
  );
  const parsed = channelUsageLimitsSchema.safeParse({ ...existing, ...cleanPatch });
  if (!parsed.success) {
    collector.addFieldErrors("limits", zodFieldErrors(parsed.error, fieldPath));
    return undefined;
  }
  return parsed.data;
}

function parseOrigins(
  value: unknown,
  collector: ValidationCollector,
  fieldPath = "allowedOrigins",
): string[] | undefined {
  const result = validateAllowedOriginsInput(value, fieldPath);
  if (result.errors.length > 0) {
    collector.addFieldErrors("origins", result.errors);
    return undefined;
  }
  return result.origins;
}

function parseCredentialsObject(
  value: unknown,
  options: { allowNullValues: boolean },
  collector: ValidationCollector,
): Record<string, string | null> | undefined {
  if (!isPlainObject(value)) {
    collector.add("credentials", "credentials", "credentials must be an object.");
    return undefined;
  }
  const keys = Object.keys(value);
  if (keys.length > MAX_CHANNEL_CREDENTIALS) {
    collector.add(
      "credentials",
      "credentials",
      `credentials supports at most ${MAX_CHANNEL_CREDENTIALS} entries.`,
    );
  }
  const result: Record<string, string | null> = {};
  for (const key of keys) {
    const fieldPath = `credentials.${key}`;
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key)) {
      collector.add(
        "credentials",
        fieldPath,
        "Credential names must start with a letter and contain only letters, numbers and underscores.",
      );
      continue;
    }
    const entry = value[key];
    if (entry === null) {
      if (!options.allowNullValues) {
        collector.add("credentials", fieldPath, "Credential values must be non-empty strings.");
      } else {
        result[key] = null;
      }
      continue;
    }
    if (
      typeof entry !== "string" ||
      !entry.trim() ||
      entry.length > MAX_CHANNEL_CREDENTIAL_LENGTH ||
      hasControlCharacter(entry)
    ) {
      collector.add(
        "credentials",
        fieldPath,
        `Credential values must be non-empty strings up to ${MAX_CHANNEL_CREDENTIAL_LENGTH} characters without control characters.`,
      );
      continue;
    }
    result[key] = entry;
  }
  return result;
}

function parseStoredConfig(kind: ChannelKind, raw: unknown): ChannelConfigView {
  const invalid = () => new ChannelError(
    500, "CHANNEL_CONFIG_INVALID", "Stored channel configuration is invalid.",
  );
  if (!isPlainObject(raw)) throw invalid();
  const limits = channelUsageLimitsSchema.safeParse(raw.limits);
  const origins = validateAllowedOriginsInput(raw.allowedOrigins ?? [], "allowedOrigins");
  if (!limits.success || origins.errors.length > 0) throw invalid();
  if (kind === "website") {
    const appearance = websiteAppearanceSchema.safeParse(raw.appearance);
    if (!appearance.success) throw invalid();
    return { appearance: appearance.data, allowedOrigins: origins.origins, limits: limits.data };
  }
  if (origins.origins.length > 0) throw invalid();
  const routing = parseStoredRoutingConfig(kind, raw.routing);
  if (!routing) throw invalid();
  return { allowedOrigins: [], limits: limits.data, routing };
}

export function parseStoredRoutingConfig(
  kind: MessagingChannelKind,
  raw: unknown,
): MessagingRoutingConfig | undefined {
  const parsed = messagingRoutingConfigSchema.safeParse(raw);
  if (!parsed.success || parsed.data.kind !== kind) return undefined;
  return parsed.data;
}

function parseRoutingInput(
  kind: MessagingChannelKind,
  value: unknown,
  collector: ValidationCollector,
  fieldPath = "routing",
): MessagingRoutingConfig | undefined {
  const parsed = messagingRoutingConfigSchema.safeParse(value);
  if (!parsed.success) {
    collector.addFieldErrors("config", zodFieldErrors(parsed.error, fieldPath));
    return undefined;
  }
  if (parsed.data.kind !== kind) {
    collector.add(
      "config",
      `${fieldPath}.kind`,
      `routing.kind must be "${kind}" for ${kind} channels.`,
    );
    return undefined;
  }
  return parsed.data;
}

interface ParsedMessagingCredentials {
  /** Encrypted-at-rest provider secrets (null clears an existing entry). */
  secrets: Record<string, string | null>;
  /** Verify token presented by the caller; null explicitly clears it. */
  verifyToken?: string | null;
}

function messagingCredentialAliases(kind: MessagingChannelKind): Map<string, string> {
  const allowed = new Set<string>(MESSAGING_REQUIRED_CREDENTIALS[kind]);
  allowed.add("verifyToken");
  for (const field of MESSAGING_CREDENTIAL_FIELDS[kind]) {
    for (const alias of field.aliases ?? []) {
      allowed.add(alias);
    }
  }
  const map = new Map<string, string>();
  for (const key of allowed) {
    if (key === "verifyToken") map.set(key, "verifyToken");
    else if (key === "webhookSecret") map.set(key, "verifyToken");
    else map.set(key, key);
  }
  return map;
}

function classifyMessagingCredentials(
  kind: MessagingChannelKind,
  value: Record<string, string | null>,
  allowNullValues: boolean,
  collector: ValidationCollector,
): ParsedMessagingCredentials {
  const aliases = messagingCredentialAliases(kind);
  const secrets: Record<string, string | null> = {};
  let verifyToken: string | null | undefined;
  let verifyTokenFieldPath: string | undefined;
  for (const [key, entry] of Object.entries(value)) {
    const fieldPath = `credentials.${key}`;
    const canonical = aliases.get(key);
    if (!canonical) {
      collector.add(
        "credentials",
        fieldPath,
        `Unknown credential field "${key}" for ${kind} channels.`,
      );
      continue;
    }
    if (entry === null) {
      if (!allowNullValues) {
        collector.add("credentials", fieldPath, "Credential values must be non-empty strings.");
      } else if (canonical === "verifyToken") {
        verifyToken = null;
        verifyTokenFieldPath = fieldPath;
      } else {
        secrets[canonical] = null;
      }
      continue;
    }
    const invalidMessage = validateMessagingCredentialValue(kind, key, entry);
    if (invalidMessage) {
      collector.add("credentials", fieldPath, invalidMessage);
      continue;
    }
    if (canonical === "verifyToken") {
      if (
        verifyToken !== undefined &&
        verifyToken !== null &&
        verifyToken !== entry
      ) {
        collector.add(
          "credentials",
          fieldPath,
          "webhookSecret and verifyToken must match when both are provided.",
        );
        continue;
      }
      verifyToken = entry;
      verifyTokenFieldPath = fieldPath;
      continue;
    }
    secrets[canonical] = entry;
  }
  void verifyTokenFieldPath;
  return {
    secrets,
    ...(verifyToken !== undefined ? { verifyToken } : {}),
  };
}

function assertTelegramBotTokenMatchesRouting(
  routing: MessagingRoutingConfig | undefined,
  botToken: string | null | undefined,
  collector: ValidationCollector,
  fieldPath = "credentials.botToken",
): void {
  if (routing?.kind !== "telegram" || typeof botToken !== "string") return;
  const match = /^(\d{1,32}):/.exec(botToken);
  if (match && match[1] !== routing.botId) {
    collector.add(
      "credentials",
      fieldPath,
      "Telegram bot token id does not match the configured routing botId.",
    );
  }
}

function parseExpectedRevision(input: unknown): number {
  if (!isPlainObject(input)) {
    throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", "Request body must be an object.");
  }
  const hasExpected = hasOwn(input, "expectedRevision") && input.expectedRevision !== undefined;
  const hasRevision = hasOwn(input, "revision") && input.revision !== undefined;
  if (!hasExpected && !hasRevision) {
    throw new ChannelError(400, "REVISION_REQUIRED", "If-Match or revision is required", {
      fieldPath: "revision",
    });
  }
  const raw = hasExpected ? input.expectedRevision : input.revision;
  if (hasExpected && hasRevision && input.expectedRevision !== input.revision) {
    throw new ChannelError(400, "INVALID_REVISION", "expectedRevision and revision disagree", {
      fieldPath: "revision",
    });
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new ChannelError(400, "INVALID_REVISION", "revision must be a positive integer", {
      fieldPath: "revision",
    });
  }
  return raw;
}

export class ChannelService {
  private readonly db: ChannelServiceDatabase;
  private readonly secretsKey: string;
  private readonly publicBaseUrl: string | undefined;
  private readonly metaOAuthAppResolver: MetaOAuthAppResolver | undefined;
  private readonly metaFetch: typeof fetch;
  private readonly managedEntitlements: ManagedEntitlements | undefined;

  constructor(
    db: ChannelServiceDatabase,
    config: ChannelServiceConfig = {},
    options: ChannelServiceOptions = {},
  ) {
    this.db = db;
    this.secretsKey =
      options.secretsKey ??
      config.secretsKey ??
      config.ui?.sessionSecret ??
      "dev-secrets-key-change-me";
    const rawPublicBaseUrl =
      options.publicBaseUrl !== undefined ? options.publicBaseUrl : config.publicBaseUrl;
    this.publicBaseUrl = normalizeChannelPublicBaseUrl(rawPublicBaseUrl);
    this.metaOAuthAppResolver = options.metaOAuthAppResolver;
    this.metaFetch = options.metaFetch ?? fetch;
    this.managedEntitlements =
      options.managedEntitlements ??
      (config.managedEntitlements
        ? createManagedEntitlements(db, {
            managedEntitlements: config.managedEntitlements,
            ...(config.secretsKey !== undefined ? { secretsKey: config.secretsKey } : {}),
            ...(config.ui !== undefined ? { ui: config.ui } : {}),
          })
        : undefined);
  }

  private async requireManagedWrite(
    tenantId: string,
    appearance?: WebsiteAppearance,
  ): Promise<ManagedEntitlementSnapshot | null> {
    const snapshot = (await this.managedEntitlements?.requireExecution(tenantId)) ?? null;
    if (snapshot && appearance?.showBranding === false) {
      assertManagedFeature(snapshot, "agents.feature.branding", "Custom branding");
    }
    return snapshot;
  }

  private async preflightChannelCapacity(
    tenantId: string,
    snapshot: ManagedEntitlementSnapshot | null,
  ): Promise<void> {
    if (!snapshot) return;
    const row = await this.db.one<{ count: string }>(
      `select count(*)::text as count from agent_channels where tenant_id = $1`,
      [tenantId],
    );
    assertManagedLimit(
      snapshot,
      "limit.agent_channels",
      Number(row?.count ?? 0),
      1,
      "connected channels",
    );
  }

  private async insertManagedChannelRow(
    input: Parameters<typeof insertAgentChannelRow>[1],
    snapshot: ManagedEntitlementSnapshot | null,
  ): Promise<AgentChannelRow> {
    if (!snapshot) return insertAgentChannelRow(this.db, input);
    return this.db.tx(async (client) => {
      await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [
        `nexus:agent_channels:${input.tenantId}`,
      ]);
      const row = await client.query<{ count: string }>(
        `select count(*)::text as count from agent_channels where tenant_id = $1`,
        [input.tenantId],
      );
      assertManagedLimit(
        snapshot,
        "limit.agent_channels",
        Number(row.rows[0]?.count ?? 0),
        1,
        "connected channels",
      );
      return insertAgentChannelRow(executorForClient(client), input);
    });
  }

  catalogue(): ChannelCatalogue {
    return channelCatalogue();
  }

  async catalogueForTenant(tenantId: string): Promise<ChannelCatalogue> {
    const base = channelCatalogue();
    const resolved = await this.metaOAuthAppResolver?.resolveMetaOAuthApp(tenantId) ?? null;
    const webhookUrl = resolved
      ? resolved.webhookUrl ?? this.metaWebhookUrl(resolved.source, tenantId)
      : this.metaWebhookUrl("workspace", tenantId);
    const oauthCallbackUrl = this.publicBaseUrl
      ? `${this.publicBaseUrl}/v1/channels/meta/oauth/callback`
      : null;
    const meta: ChannelMetaOAuthStatus = resolved
      ? {
          configured: true,
          source: resolved.source,
          appId: resolved.appId,
          embeddedSignupConfigId: resolved.embeddedSignupConfigId,
          embeddedSignupReady: Boolean(resolved.appId && resolved.embeddedSignupConfigId),
          oauthReady: Boolean(resolved.appId && oauthCallbackUrl),
          oauthCallbackUrl,
          webhookUrl: webhookUrl ?? null,
        }
      : {
          configured: false,
          source: "none",
          appId: null,
          embeddedSignupConfigId: null,
          embeddedSignupReady: false,
          oauthReady: false,
          oauthCallbackUrl,
          webhookUrl: webhookUrl ?? null,
        };
    return {
      ...base,
      oauthApps: { meta },
    };
  }

  private metaWebhookUrl(
    source: "deployment" | "workspace",
    tenantId?: string,
  ): string | undefined {
    if (!this.publicBaseUrl) return undefined;
    if (source === "deployment") return `${this.publicBaseUrl}/v1/webhooks/meta`;
    if (!tenantId) return undefined;
    return `${this.publicBaseUrl}/v1/webhooks/meta/workspaces/${encodeURIComponent(tenantId)}`;
  }

  private permissionsFor(caller: ChannelCaller) {
    return workspacePermissions({
      grants: caller.grants ?? [],
      role: caller.role,
      scopedGrants: caller.scopedGrants,
    });
  }

  private assertAction(caller: ChannelCaller, action: "read" | "author"): void {
    if (!this.permissionsFor(caller)[action]) {
      throw new ChannelError(
        403,
        "FORBIDDEN",
        `Caller lacks the grant required to ${action} this agent`,
      );
    }
  }

  private assertChannelScope(caller: ChannelCaller, row: AgentChannelRow, action: "read" | "author"): void {
    if (row.tenant_id !== caller.tenantId) {
      throw new ChannelError(404, "NOT_FOUND", "channel not found");
    }
    if (caller.restrictedProjectId && row.project_id !== caller.restrictedProjectId) {
      throw new ChannelError(404, "NOT_FOUND", "channel not found");
    }
    this.assertAction(caller, action);
  }

  private async loadAuthorizedAgent(
    caller: ChannelCaller,
    agentId: string,
    action: "read" | "author",
  ): Promise<AgentRow> {
    const row = await this.db.one<AgentRow>(
      `select id, tenant_id, project_id, environment_id, name from agents where id = $1`,
      [agentId],
    );
    if (
      !row ||
      row.tenant_id !== caller.tenantId ||
      (caller.restrictedProjectId && row.project_id !== caller.restrictedProjectId)
    ) {
      throw new ChannelError(404, "NOT_FOUND", "agent not found");
    }
    this.assertAction(caller, action);
    return row;
  }

  private async hasLiveDeployment(
    exec: ChannelQueryExecutor,
    row: AgentChannelRow,
  ): Promise<boolean> {
    const live = await exec.one<LiveDeploymentRow>(
      `select ep.deployment_id, d.paused, av.published
       from environment_pointers ep
       join deployments d
         on d.id = ep.deployment_id
        and d.tenant_id = ep.tenant_id
        and d.agent_id = ep.agent_id
       join agent_versions av on av.id = d.version_id
       where ep.tenant_id = $1
         and ep.agent_id = $2
         and (
           $3::text is null
           or (ep.project_id = $3 and ep.environment_id is not distinct from $4)
         )
       order by ep.updated_at desc, ep.revision desc, ep.created_at desc
       limit 1`,
      [row.tenant_id, row.agent_id, row.project_id, row.environment_id],
    );
    return Boolean(live && live.paused !== true && live.published !== false);
  }

  private channelUrls(row: AgentChannelRow): {
    scriptUrl?: string;
    embedSnippet?: string;
    webhookUrl?: string;
  } {
    if (!this.publicBaseUrl) return {};
    if (row.kind === "website") {
      const scriptUrl = `${this.publicBaseUrl}/v1/public/widgets/${encodeURIComponent(row.public_key)}/widget.js`;
      return {
        scriptUrl,
        embedSnippet: `<script async src="${scriptUrl}"></script>`,
      };
    }
    if (row.oauth_app_source === "deployment" || row.oauth_app_source === "workspace") {
      const webhookUrl = this.metaWebhookUrl(row.oauth_app_source, row.tenant_id);
      return webhookUrl ? { webhookUrl } : {};
    }
    return {
      webhookUrl: `${this.publicBaseUrl}/v1/webhooks/channels/${encodeURIComponent(row.id)}`,
    };
  }

  private async serializeChannel(
    row: AgentChannelRow,
    exec: ChannelQueryExecutor = this.db,
    oneTime?: { webhookVerifyToken?: string; agentName?: string },
  ): Promise<ChannelView> {
    const config = parseStoredConfig(row.kind, row.config_json);
    const live = await this.hasLiveDeployment(exec, row);
    const storedCredentials =
      row.credentials_encrypted !== null && row.credentials_encrypted !== undefined
        ? this.decryptCredentialsRow(row.credentials_encrypted)
        : {};
    const oauthSource =
      row.oauth_app_source === "deployment" || row.oauth_app_source === "workspace"
        ? row.oauth_app_source
        : null;
    const boundMetaApp =
      oauthSource !== null
        ? await this.metaOAuthAppResolver?.resolveMetaOAuthAppBySource(oauthSource, row.tenant_id) ?? null
        : null;
    const credentialsConfigured = isMessagingChannelKind(row.kind)
      ? oauthSource !== null
        ? typeof storedCredentials.accessToken === "string" &&
          storedCredentials.accessToken.length > 0 &&
          Boolean(boundMetaApp)
        : MESSAGING_REQUIRED_CREDENTIALS[row.kind].every(
            (key) => typeof storedCredentials[key] === "string" && storedCredentials[key]!.length > 0,
          ) && Boolean(row.webhook_secret_hash)
      : Boolean(row.credentials_encrypted);
    const webhookSecretConfigured =
      oauthSource !== null
        ? Boolean(boundMetaApp?.webhookSecretHash)
        : Boolean(row.webhook_secret_hash);
    const credentialHints: Record<string, string> = {};
    for (const key of Object.keys(storedCredentials).sort()) {
      credentialHints[key] = maskChannelCredentialHint(storedCredentials[key]!);
    }
    const lastEventAt = iso(row.last_event_at);
    let reason: ChannelReadinessReason | null = null;
    if (row.status === "paused") {
      reason = "CHANNEL_PAUSED";
    } else if (!live) {
      reason = "AGENT_NOT_DEPLOYED";
    } else if (channelRequiresCredentials(row.kind) && !credentialsConfigured) {
      reason = "MISSING_CREDENTIALS";
    } else if (channelRequiresOrigins(row.kind) && config.allowedOrigins.length === 0) {
      reason = "MISSING_ORIGINS";
    } else if (!this.publicBaseUrl) {
      reason = "PUBLIC_URL_UNSET";
    }
    const readiness: ChannelReadiness = {
      ready: reason === null,
      reason,
      credentialsConfigured,
      lastEventAt,
    };
    const urls = this.channelUrls(row);
    const resolvedWebhookUrl =
      oauthSource !== null ? boundMetaApp?.webhookUrl ?? urls.webhookUrl : urls.webhookUrl;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      projectId: row.project_id ?? null,
      environmentId: row.environment_id ?? null,
      agentId: row.agent_id,
      ...(oneTime?.agentName !== undefined ? { agentName: oneTime.agentName } : {}),
      kind: row.kind,
      name: row.name,
      status: row.status,
      publicKey: row.public_key,
      revision: Number(row.revision),
      config,
      oauthAppSource: oauthSource,
      credentialsConfigured,
      webhookSecretConfigured,
      credentialHints,
      lastEventAt,
      readiness,
      ...urls,
      ...(resolvedWebhookUrl ? { webhookUrl: resolvedWebhookUrl } : {}),
      ...(oneTime?.webhookVerifyToken !== undefined
        ? { webhookVerifyToken: oneTime.webhookVerifyToken }
        : {}),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    };
  }

  private encryptCredentials(entries: Record<string, string>): string {
    const ordered: Record<string, string> = {};
    for (const key of Object.keys(entries).sort()) {
      ordered[key] = entries[key]!;
    }
    return encryptUiSecret(this.secretsKey, JSON.stringify(ordered));
  }

  private decryptCredentials(encrypted: string): Record<string, string> {
    try {
      const raw = decryptUiSecret(this.secretsKey, encrypted);
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainObject(parsed)) throw new Error("invalid credential payload");
      const result: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value !== "string" || !value) throw new Error("invalid credential entry");
        result[key] = value;
      }
      return result;
    } catch {
      throw new ChannelError(
        500,
        "CHANNEL_CREDENTIAL_UNAVAILABLE",
        "Channel credentials could not be resolved.",
      );
    }
  }

  /** Decrypt stored credentials for an already-authorized webhook target. */
  private decryptCredentialsRow(encrypted: string): Record<string, string> {
    return this.decryptCredentials(encrypted);
  }

  private mergeCredentials(
    currentEncrypted: string | null,
    patch: Record<string, string | null>,
  ): string | null {
    const current = currentEncrypted ? this.decryptCredentials(currentEncrypted) : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        delete current[key];
      } else {
        current[key] = value;
      }
    }
    if (Object.keys(current).length === 0) return null;
    return this.encryptCredentials(current);
  }

  async listWorkspaceChannels(caller: ChannelCaller): Promise<ChannelView[]> {
    this.assertAction(caller, "read");
    const rows = await listTenantChannelRows(this.db, caller.tenantId, {
      restrictedProjectId: caller.restrictedProjectId ?? null,
    });
    const views: ChannelView[] = [];
    for (const row of rows) {
      views.push(await this.serializeChannel(row, this.db, { agentName: row.agent_name }));
    }
    return views;
  }

  async listChannels(caller: ChannelCaller, agentId: string): Promise<ChannelView[]> {
    const agent = await this.loadAuthorizedAgent(caller, agentId, "read");
    const rows = await listAgentChannelRows(this.db, agent.tenant_id, agent.id);
    const views: ChannelView[] = [];
    for (const row of rows) {
      this.assertChannelScope(caller, row, "read");
      views.push(await this.serializeChannel(row));
    }
    return views;
  }

  async createChannel(
    caller: ChannelCaller,
    agentId: string,
    input: ChannelCreateInput | unknown,
  ): Promise<ChannelView> {
    const agent = await this.loadAuthorizedAgent(caller, agentId, "author");
    const collector = new ValidationCollector();
    const body = readRequestBody(input, CREATE_FIELDS, collector);
    if (!body) {
      collector.throwIfAny();
      throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", "Request body must be an object.");
    }

    let kind: ChannelKind | undefined;
    if (typeof body.kind !== "string" || !isChannelKind(body.kind)) {
      collector.add("kind", "kind", `kind must be one of: ${CHANNEL_KINDS.join(", ")}.`);
    } else if (!isImplementedChannelKind(body.kind)) {
      throw new ChannelError(
        400,
        "CHANNEL_KIND_UNSUPPORTED",
        `Channel kind "${body.kind}" is not implemented yet.`,
        { fieldPath: "kind" },
      );
    } else {
      kind = body.kind;
    }

    const name =
      body.name === undefined
        ? kind
          ? defaultChannelName(kind)
          : undefined
        : parseName(body.name, collector);
    const status =
      body.status === undefined ? ("active" as const) : parseStatus(body.status, collector);
    const sections = extractConfigSections(body, collector);

    let appearance: WebsiteAppearance | undefined;
    let allowedOrigins: string[] | undefined = [];
    let routing: MessagingRoutingConfig | undefined;
    if (kind === "website") {
      if (sections.appearance?.provided) {
        appearance = parseAppearanceCreate(sections.appearance.value, collector);
      } else {
        appearance = websiteAppearanceSchema.parse({});
      }
      if (sections.routing?.provided) {
        collector.add("config", "routing", "routing is only supported for messaging channels.");
      }
      if (sections.allowedOrigins?.provided) {
        allowedOrigins = parseOrigins(sections.allowedOrigins.value, collector);
      }
    } else {
      if (sections.appearance?.provided) {
        collector.add(
          "appearance",
          "appearance",
          "appearance is only supported for website channels.",
        );
      }
      if (sections.allowedOrigins?.provided) {
        collector.add(
          "origins",
          "allowedOrigins",
          "allowedOrigins is only supported for website channels.",
        );
      }
      if (kind && isMessagingChannelKind(kind)) {
        if (!sections.routing?.provided) {
          collector.add(
            "config",
            "routing",
            `routing is required for ${kind} channels.`,
          );
        } else {
          routing = parseRoutingInput(kind, sections.routing.value, collector, "routing");
        }
      }
    }

    let limits: ChannelUsageLimits | undefined = channelUsageLimitsSchema.parse({});
    if (sections.limits?.provided) {
      limits = parseLimits(
        sections.limits.value,
        "create",
        defaultChannelUsageLimits,
        collector,
      );
    }

    let credentials: Record<string, string> | undefined;
    let verifyTokenInput: string | undefined;
    if (body.credentials !== undefined && body.credentials !== null) {
      const parsedCredentials = parseCredentialsObject(
        body.credentials,
        { allowNullValues: false },
        collector,
      );
      if (parsedCredentials) {
        if (kind && isMessagingChannelKind(kind)) {
          const classified = classifyMessagingCredentials(
            kind,
            parsedCredentials,
            false,
            collector,
          );
          const strings = Object.fromEntries(
            Object.entries(classified.secrets).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          );
          if (Object.keys(strings).length > 0) credentials = strings;
          if (typeof classified.verifyToken === "string") {
            verifyTokenInput = classified.verifyToken;
          }
          assertTelegramBotTokenMatchesRouting(
            routing,
            strings.botToken,
            collector,
          );
        } else {
          const strings = Object.fromEntries(
            Object.entries(parsedCredentials).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          );
          if (Object.keys(strings).length > 0) credentials = strings;
        }
      }
    }

    collector.throwIfAny();
    if (!kind || !name || !status || !limits || !allowedOrigins) {
      throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", "Channel request is invalid.");
    }
    const managedSnapshot = await this.requireManagedWrite(agent.tenant_id, appearance);
    if (isMessagingChannelKind(kind) && !routing) {
      throw new ChannelError(400, "INVALID_CHANNEL_CONFIG", "Channel config is invalid.", {
        fieldPath: "routing",
      });
    }
    const config: ChannelConfigView = {
      ...(appearance ? { appearance } : {}),
      allowedOrigins: kind === "website" ? allowedOrigins : [],
      limits,
      ...(routing ? { routing } : {}),
    };
    const credentialsEncrypted = credentials ? this.encryptCredentials(credentials) : null;
    let generatedVerifyToken: string | undefined;
    let webhookSecretHash: string | null = null;
    if (isMessagingChannelKind(kind)) {
      if (verifyTokenInput !== undefined) {
        webhookSecretHash = hashChannelVerifyToken(verifyTokenInput);
      } else {
        generatedVerifyToken = generateChannelVerifyToken();
        webhookSecretHash = hashChannelVerifyToken(generatedVerifyToken);
      }
    }

    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const row = await this.insertManagedChannelRow({
          id: generateChannelId(),
          tenantId: agent.tenant_id,
          projectId: agent.project_id ?? null,
          environmentId: agent.environment_id ?? null,
          agentId: agent.id,
          kind,
          name,
          status,
          publicKey: generateChannelPublicKey(),
          config,
          credentialsEncrypted,
          webhookSecretHash,
        }, managedSnapshot);
        return await this.serializeChannel(
          row,
          this.db,
          generatedVerifyToken !== undefined
            ? { webhookVerifyToken: generatedVerifyToken }
            : undefined,
        );
      } catch (error) {
        if (isUniqueViolation(error) && attempt < 3) continue;
        throw error;
      }
    }
    throw new ChannelError(409, "CHANNEL_KEY_CONFLICT", "Could not allocate a unique channel key.");
  }

  async getChannel(caller: ChannelCaller, channelId: string): Promise<ChannelView> {
    const row = await getAgentChannelRow(this.db, caller.tenantId, channelId);
    if (!row) {
      throw new ChannelError(404, "NOT_FOUND", "channel not found");
    }
    this.assertChannelScope(caller, row, "read");
    return this.serializeChannel(row);
  }

  async updateChannel(
    caller: ChannelCaller,
    channelId: string,
    input: ChannelUpdateInput | unknown,
  ): Promise<ChannelView> {
    const expectedRevision = parseExpectedRevision(input);
    const collector = new ValidationCollector();
    const body = readRequestBody(input, UPDATE_FIELDS, collector);
    if (!body) {
      collector.throwIfAny();
      throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", "Request body must be an object.");
    }

    const managedSnapshot = (await this.managedEntitlements?.requireExecution(caller.tenantId)) ?? null;
    const updatedResult = await this.db.tx(async (client) => {
      const exec = executorForClient(client);
      const row = await getAgentChannelRow(exec, caller.tenantId, channelId, { forUpdate: true });
      if (!row) {
        throw new ChannelError(404, "NOT_FOUND", "channel not found");
      }
      this.assertChannelScope(caller, row, "author");
      if (row.oauth_app_source === "deployment" || row.oauth_app_source === "workspace") {
        throw new ChannelError(
          400,
          "WEBHOOK_SECRET_MANAGED_BY_OAUTH_APP",
          "Webhook verify token is managed on the Meta OAuth app in Connections → OAuth apps.",
          { fieldPath: "channelId" },
        );
      }
      if (Number(row.revision) !== expectedRevision) {
        throw new ChannelError(
          409,
          "REVISION_CONFLICT",
          "channel was updated concurrently",
          {
            retryable: false,
            details: { currentRevision: Number(row.revision) },
          },
        );
      }

      const existingConfig = parseStoredConfig(row.kind, row.config_json);
      const name = body.name === undefined ? row.name : parseName(body.name, collector);
      const status =
        body.status === undefined ? row.status : parseStatus(body.status, collector);
      const sections = extractConfigSections(body, collector);

      let appearance: WebsiteAppearance | undefined;
      let routing: MessagingRoutingConfig | undefined = existingConfig.routing;
      let allowedOrigins: string[] | undefined = existingConfig.allowedOrigins;
      if (row.kind === "website") {
        const existingAppearance =
          existingConfig.appearance ?? websiteAppearanceSchema.parse({});
        appearance = sections.appearance?.provided
          ? parseAppearanceUpdate(sections.appearance.value, existingAppearance, collector)
          : existingAppearance;
        if (sections.routing?.provided) {
          collector.add(
            "config",
            "routing",
            "routing is only supported for messaging channels.",
          );
        }
        if (sections.allowedOrigins?.provided) {
          allowedOrigins = parseOrigins(sections.allowedOrigins.value, collector);
        }
      } else {
        if (sections.allowedOrigins?.provided) {
          collector.add(
            "origins",
            "allowedOrigins",
            "allowedOrigins is only supported for website channels.",
          );
        }
        if (sections.routing?.provided) {
          if (isMessagingChannelKind(row.kind)) {
            routing = parseRoutingInput(
              row.kind,
              sections.routing.value,
              collector,
              "routing",
            );
          }
        }
        if (sections.appearance?.provided && !channelSupportsAppearance(row.kind)) {
          collector.add(
            "appearance",
            "appearance",
            "appearance is only supported for website channels.",
          );
        }
      }

      let limits: ChannelUsageLimits | undefined = existingConfig.limits;
      if (sections.limits?.provided) {
        limits = parseLimits(
          sections.limits.value,
          "update",
          existingConfig.limits,
          collector,
        );
      }

      let credentialPatch: Record<string, string | null> | undefined;
      let verifyTokenPatch: string | null | undefined;
      let verifyTokenProvided = false;
      let clearCredentials = false;
      if (body.credentials === null) {
        clearCredentials = true;
      } else if (body.credentials !== undefined) {
        const parsedPatch = parseCredentialsObject(
          body.credentials,
          { allowNullValues: true },
          collector,
        );
        if (parsedPatch) {
          if (isMessagingChannelKind(row.kind)) {
            const classified = classifyMessagingCredentials(
              row.kind,
              parsedPatch,
              true,
              collector,
            );
            credentialPatch = classified.secrets;
            if (classified.verifyToken !== undefined) {
              verifyTokenPatch = classified.verifyToken;
              verifyTokenProvided = true;
            }
            if (typeof credentialPatch?.botToken === "string") {
              assertTelegramBotTokenMatchesRouting(
                routing,
                credentialPatch.botToken,
                collector,
              );
            }
          } else {
            credentialPatch = parsedPatch;
          }
        }
      }

      let rotateVerifyToken = false;
      if (body.rotateWebhookSecret !== undefined) {
        if (typeof body.rotateWebhookSecret !== "boolean") {
          collector.add(
            "request",
            "rotateWebhookSecret",
            "rotateWebhookSecret must be a boolean.",
          );
        } else if (body.rotateWebhookSecret) {
          if (!isMessagingChannelKind(row.kind)) {
            collector.add(
              "request",
              "rotateWebhookSecret",
              "rotateWebhookSecret is only supported for messaging channels.",
            );
          } else {
            rotateVerifyToken = true;
          }
        }
      }
      if (rotateVerifyToken && verifyTokenProvided) {
        collector.add(
          "request",
          "rotateWebhookSecret",
          "rotateWebhookSecret cannot be combined with credentials.verifyToken.",
        );
      }
      const switchingToManual =
        (row.oauth_app_source === "deployment" || row.oauth_app_source === "workspace") &&
        typeof credentialPatch?.appSecret === "string";
      if (
        (rotateVerifyToken || verifyTokenProvided) &&
        (row.oauth_app_source === "deployment" || row.oauth_app_source === "workspace") &&
        !switchingToManual
      ) {
        collector.add(
          "request",
          "rotateWebhookSecret",
          "Webhook verify token is managed on the Meta OAuth app in Connections → OAuth apps.",
        );
      }

      collector.throwIfAny();
      if (!name || !status || !limits || !allowedOrigins) {
        throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", "Channel request is invalid.");
      }
      if (managedSnapshot && appearance?.showBranding === false) {
        assertManagedFeature(managedSnapshot, "agents.feature.branding", "Custom branding");
      }

      const config: ChannelConfigView = {
        ...(row.kind === "website" && appearance ? { appearance } : {}),
        allowedOrigins: row.kind === "website" ? allowedOrigins : [],
        limits,
        ...(row.kind !== "website" && routing ? { routing } : {}),
      };
      let credentialsEncrypted = row.credentials_encrypted;
      if (clearCredentials) {
        credentialsEncrypted = null;
      } else if (credentialPatch && body.credentials !== undefined) {
        credentialsEncrypted = this.mergeCredentials(row.credentials_encrypted, credentialPatch);
      }
      const nextOAuthAppSource =
        switchingToManual || clearCredentials ? null : (row.oauth_app_source ?? null);
      let webhookSecretHash = row.webhook_secret_hash;
      let generatedVerifyToken: string | undefined;
      if (rotateVerifyToken) {
        generatedVerifyToken = generateChannelVerifyToken();
        webhookSecretHash = hashChannelVerifyToken(generatedVerifyToken);
      } else if (verifyTokenProvided) {
        webhookSecretHash =
          verifyTokenPatch === null
            ? null
            : verifyTokenPatch !== undefined
              ? hashChannelVerifyToken(verifyTokenPatch)
              : row.webhook_secret_hash;
      } else if (switchingToManual && !webhookSecretHash) {
        generatedVerifyToken = generateChannelVerifyToken();
        webhookSecretHash = hashChannelVerifyToken(generatedVerifyToken);
      }

      const updated = await updateAgentChannelRow(exec, {
        id: row.id,
        tenantId: row.tenant_id,
        expectedRevision,
        name,
        status,
        config,
        credentialsEncrypted,
        webhookSecretHash,
        oauthAppSource: nextOAuthAppSource,
      });
      if (!updated) {
        const current = await getAgentChannelRow(exec, row.tenant_id, row.id);
        throw new ChannelError(409, "REVISION_CONFLICT", "channel was updated concurrently", {
          retryable: false,
          details: { currentRevision: Number(current?.revision ?? row.revision) },
        });
      }
      return { row: updated, webhookVerifyToken: generatedVerifyToken };
    });

    return this.serializeChannel(
      updatedResult.row,
      this.db,
      updatedResult.webhookVerifyToken !== undefined
        ? { webhookVerifyToken: updatedResult.webhookVerifyToken }
        : undefined,
    );
  }

  async deleteChannel(
    caller: ChannelCaller,
    channelId: string,
  ): Promise<{ id: string; deleted: true }> {
    await this.managedEntitlements?.requireExecution(caller.tenantId);
    return this.db.tx(async (client) => {
      const exec = executorForClient(client);
      const row = await getAgentChannelRow(exec, caller.tenantId, channelId, { forUpdate: true });
      if (!row) {
        throw new ChannelError(404, "NOT_FOUND", "channel not found");
      }
      this.assertChannelScope(caller, row, "author");
      await deleteAgentChannelRow(exec, row.tenant_id, row.id);
      return { id: row.id, deleted: true as const };
    });
  }

  async rotateWebhookSecret(
    caller: ChannelCaller,
    channelId: string,
    input: unknown,
  ): Promise<{ channel: ChannelView; webhookVerifyToken: string }> {
    const expectedRevision = parseExpectedRevision(input);
    const collector = new ValidationCollector();
    const body = readRequestBody(
      input,
      new Set(["expectedRevision", "revision"]),
      collector,
    );
    if (!body) {
      collector.throwIfAny();
      throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", "Request body must be an object.");
    }
    collector.throwIfAny();
    await this.managedEntitlements?.requireExecution(caller.tenantId);
    const generatedVerifyToken = generateChannelVerifyToken();
    const updated = await this.db.tx(async (client) => {
      const exec = executorForClient(client);
      const row = await getAgentChannelRow(exec, caller.tenantId, channelId, { forUpdate: true });
      if (!row) {
        throw new ChannelError(404, "NOT_FOUND", "channel not found");
      }
      this.assertChannelScope(caller, row, "author");
      if (!isMessagingChannelKind(row.kind)) {
        throw new ChannelError(
          400,
          "WEBHOOK_SECRET_UNSUPPORTED",
          "Webhook secret rotation is only supported for messaging channels.",
          { fieldPath: "channelId" },
        );
      }
      if (row.oauth_app_source === "deployment" || row.oauth_app_source === "workspace") {
        throw new ChannelError(
          400,
          "WEBHOOK_SECRET_MANAGED_BY_OAUTH_APP",
          "Webhook verify token is managed on the Meta OAuth app in Connections → OAuth apps.",
          { fieldPath: "channelId" },
        );
      }
      if (Number(row.revision) !== expectedRevision) {
        throw new ChannelError(
          409,
          "REVISION_CONFLICT",
          "channel was updated concurrently",
          { retryable: false, details: { currentRevision: Number(row.revision) } },
        );
      }
      const config = parseStoredConfig(row.kind, row.config_json);
      const next = await updateAgentChannelRow(exec, {
        id: row.id,
        tenantId: row.tenant_id,
        expectedRevision,
        name: row.name,
        status: row.status,
        config,
        credentialsEncrypted: row.credentials_encrypted,
        webhookSecretHash: hashChannelVerifyToken(generatedVerifyToken),
      });
      if (!next) {
        const current = await getAgentChannelRow(exec, row.tenant_id, row.id);
        throw new ChannelError(409, "REVISION_CONFLICT", "channel was updated concurrently", {
          retryable: false,
          details: { currentRevision: Number(current?.revision ?? row.revision) },
        });
      }
      return next;
    });
    return {
      channel: await this.serializeChannel(updated),
      webhookVerifyToken: generatedVerifyToken,
    };
  }

  /**
   * Internal-only webhook verification context. Never expose to management
   * reads: it includes decrypted BYO provider credentials for signature
   * verification and outbound dispatch.
   */
  async loadMessagingChannelForWebhook(channelId: string): Promise<MessagingWebhookTarget> {
    if (typeof channelId !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(channelId)) {
      throw new ChannelError(404, "CHANNEL_NOT_FOUND", "Channel not found.");
    }
    const row = await this.db.one<AgentChannelRow>(
      `select * from agent_channels where id = $1`,
      [channelId],
    );
    if (!row || !isMessagingChannelKind(row.kind)) {
      throw new ChannelError(404, "CHANNEL_NOT_FOUND", "Channel not found.");
    }
    const config = parseStoredConfig(row.kind, row.config_json);
    if (!config.routing) {
      throw new ChannelError(
        500,
        "CHANNEL_CONFIG_INVALID",
        "Stored channel configuration is invalid.",
      );
    }
    const credentials =
      row.credentials_encrypted !== null && row.credentials_encrypted !== undefined
        ? this.decryptCredentials(row.credentials_encrypted)
        : {};
    return {
      channel: row as AgentChannelRow & { kind: MessagingChannelKind },
      config: { ...config, routing: config.routing },
      routing: config.routing,
      credentials,
      webhookSecretHash: row.webhook_secret_hash,
    };
  }

  async verifyMessagingWebhookChallenge(
    channelId: string,
    query: Readonly<Record<string, unknown>>,
  ): Promise<string> {
    const target = await this.loadMessagingChannelForWebhook(channelId);
    if (target.channel.kind === "telegram") {
      throw new ChannelError(
        404,
        "CHANNEL_WEBHOOK_NOT_SUPPORTED",
        "This channel does not expose a webhook challenge endpoint.",
      );
    }
    const mode = typeof query["hub.mode"] === "string" ? query["hub.mode"] : undefined;
    const verifyToken =
      typeof query["hub.verify_token"] === "string" ? query["hub.verify_token"] : undefined;
    const challenge =
      typeof query["hub.challenge"] === "string" ? query["hub.challenge"] : undefined;
    if (
      mode !== "subscribe" ||
      !verifyToken ||
      !challenge ||
      challenge.length > 4096 ||
      !verifyChannelVerifyTokenHash(verifyToken, target.webhookSecretHash)
    ) {
      throw new ChannelError(
        403,
        "CHANNEL_WEBHOOK_CHALLENGE_INVALID",
        "Channel webhook verification failed.",
      );
    }
    return challenge;
  }

  async verifyMessagingWebhookSignature(
    channelId: string,
    rawBody: Uint8Array,
    headers: Readonly<Record<string, string | string[] | undefined>>,
  ): Promise<MessagingWebhookTarget> {
    const target = await this.loadMessagingChannelForWebhook(channelId);
    const normalizedHeaders: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(headers)) {
      normalizedHeaders[key] = Array.isArray(value) ? value[0] : value;
    }
    if (target.channel.kind === "telegram") {
      const provided = Object.entries(normalizedHeaders).find(
        ([key]) => key.toLowerCase() === "x-telegram-bot-api-secret-token",
      )?.[1];
      if (
        !provided ||
        !verifyChannelVerifyTokenHash(provided, target.webhookSecretHash)
      ) {
        throw new ChannelError(
          403,
          "CHANNEL_WEBHOOK_AUTHENTICATION_FAILED",
          "Channel webhook verification failed.",
        );
      }
      return target;
    }
    const appSecret = target.credentials.appSecret;
    if (!appSecret) {
      throw new ChannelError(
        503,
        "CHANNEL_WEBHOOK_UNAVAILABLE",
        "Channel webhook credentials are not configured.",
        { retryable: true },
      );
    }
    try {
      messagingChannelAdapter(target.channel.kind).verifyWebhook({
        rawBody,
        headers: normalizedHeaders,
        secrets: { appSecret },
      });
    } catch (error) {
      if (error instanceof ChannelAdapterError) {
        throw new ChannelError(
          error.status >= 400 && error.status < 600 ? error.status : 403,
          error.code,
          "Channel webhook verification failed.",
        );
      }
      throw error;
    }
    return target;
  }

  private async fetchMetaGraphJson(
    url: string,
    init: RequestInit,
    secretsToScrub: string[],
  ): Promise<Record<string, unknown>> {
    const scrub = (text: string): string => {
      let cleaned = text;
      for (const secret of secretsToScrub) {
        if (secret) cleaned = cleaned.split(secret).join("[REDACTED]");
      }
      return cleaned.slice(0, 240);
    };
    let response: Response;
    try {
      response = await this.metaFetch(url, {
        ...init,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new ChannelError(
        502,
        "META_EMBEDDED_SIGNUP_FAILED",
        scrub(
          `Meta Graph API request failed: ${error instanceof Error ? error.message : "network error"}`,
        ),
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ChannelError(
        502,
        "META_EMBEDDED_SIGNUP_FAILED",
        `Meta Graph API returned an unreadable response (HTTP ${response.status}).`,
      );
    }
    if (!response.ok) {
      const message =
        body &&
        typeof body === "object" &&
        (body as { error?: { message?: unknown } }).error &&
        typeof (body as { error?: { message?: unknown } }).error?.message === "string"
          ? (body as { error: { message: string } }).error.message
          : `HTTP ${response.status}`;
      throw new ChannelError(
        502,
        "META_EMBEDDED_SIGNUP_FAILED",
        scrub(`Meta Graph API error: ${message}`),
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ChannelError(
        502,
        "META_EMBEDDED_SIGNUP_FAILED",
        "Meta Graph API returned an unexpected payload.",
      );
    }
    return body as Record<string, unknown>;
  }

  async completeWhatsappEmbeddedSignup(
    caller: ChannelCaller,
    agentId: string,
    input: unknown,
  ): Promise<ChannelView> {
    const agent = await this.loadAuthorizedAgent(caller, agentId, "author");
    if (!isPlainObject(input)) {
      throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", "Request body must be an object.");
    }
    const allowedKeys = new Set(["code", "wabaId", "phoneNumberId", "name", "apiVersion"]);
    for (const key of Object.keys(input)) {
      if (!allowedKeys.has(key)) {
        throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", `Unknown field "${key}".`, {
          fieldPath: key,
        });
      }
    }
    const code = typeof input.code === "string" ? input.code.trim() : "";
    if (!code) {
      throw new ChannelError(
        400,
        "INVALID_CHANNEL_REQUEST",
        "Embedded signup authorization code is required.",
        { fieldPath: "code" },
      );
    }
    const apiVersion =
      typeof input.apiVersion === "string" && input.apiVersion.trim().length > 0
        ? input.apiVersion.trim()
        : "v24.0";
    if (!/^v\d+\.\d+$/.test(apiVersion)) {
      throw new ChannelError(
        400,
        "INVALID_CHANNEL_CONFIG",
        "apiVersion must match the Graph API version format (example v24.0).",
        { fieldPath: "apiVersion" },
      );
    }
    const optionalId = (raw: unknown, fieldPath: string): string | undefined => {
      if (raw === undefined || raw === null || raw === "") return undefined;
      if (typeof raw !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(raw.trim())) {
        throw new ChannelError(400, "INVALID_CHANNEL_CONFIG", `${fieldPath} is invalid.`, {
          fieldPath,
        });
      }
      return raw.trim();
    };
    const requestedWabaId = optionalId(input.wabaId, "wabaId");
    const requestedPhoneNumberId = optionalId(input.phoneNumberId, "phoneNumberId");
    const customName =
      typeof input.name === "string" && input.name.trim().length > 0
        ? input.name.trim().slice(0, 120)
        : undefined;
    const managedSnapshot = (await this.managedEntitlements?.requireExecution(agent.tenant_id)) ?? null;
    await this.preflightChannelCapacity(agent.tenant_id, managedSnapshot);

    const metaApp =
      (await this.metaOAuthAppResolver?.resolveMetaOAuthApp(agent.tenant_id)) ?? null;
    if (!metaApp) {
      throw new ChannelError(
        409,
        "META_OAUTH_APP_NOT_CONFIGURED",
        "Meta OAuth app is not configured. Add it in Connections → OAuth apps.",
      );
    }

    const graphBase = `https://graph.facebook.com/${apiVersion}`;
    const scrubSecrets = [metaApp.appSecret, code];
    const oauthQuery = `client_id=${encodeURIComponent(metaApp.appId)}&client_secret=${encodeURIComponent(metaApp.appSecret)}`;

    const exchanged = await this.fetchMetaGraphJson(
      `${graphBase}/oauth/access_token?${oauthQuery}&code=${encodeURIComponent(code)}`,
      { method: "GET" },
      scrubSecrets,
    );
    const shortToken =
      typeof exchanged.access_token === "string" ? exchanged.access_token.trim() : "";
    if (!shortToken) {
      throw new ChannelError(
        502,
        "META_EMBEDDED_SIGNUP_FAILED",
        "Meta OAuth exchange did not return an access token.",
      );
    }
    scrubSecrets.push(shortToken);
    let accessToken = shortToken;
    try {
      const upgraded = await this.fetchMetaGraphJson(
        `${graphBase}/oauth/access_token?grant_type=fb_exchange_token&${oauthQuery}&fb_exchange_token=${encodeURIComponent(shortToken)}`,
        { method: "GET" },
        scrubSecrets,
      );
      if (typeof upgraded.access_token === "string" && upgraded.access_token.trim()) {
        accessToken = upgraded.access_token.trim();
        scrubSecrets.push(accessToken);
      }
    } catch {
      // System/business tokens returned by Embedded Signup may not support fb_exchange_token.
    }

    let wabaId = requestedWabaId;
    if (!wabaId) {
      const debugPayload = await this.fetchMetaGraphJson(
        `${graphBase}/debug_token?input_token=${encodeURIComponent(accessToken)}&access_token=${encodeURIComponent(`${metaApp.appId}|${metaApp.appSecret}`)}`,
        { method: "GET" },
        scrubSecrets,
      );
      const data = isPlainObject(debugPayload.data) ? debugPayload.data : {};
      const granularScopes = Array.isArray(data.granular_scopes) ? data.granular_scopes : [];
      for (const entry of granularScopes) {
        if (!isPlainObject(entry)) continue;
        const scopeName = entry.scope;
        if (
          scopeName !== "whatsapp_business_management" &&
          scopeName !== "whatsapp_business_messaging"
        ) {
          continue;
        }
        const targetIds = Array.isArray(entry.target_ids) ? entry.target_ids : [];
        const first = targetIds.find((id): id is string => typeof id === "string" && id.trim().length > 0);
        if (first) {
          wabaId = first.trim();
          break;
        }
      }
    }
    if (!wabaId) {
      throw new ChannelError(
        400,
        "META_EMBEDDED_SIGNUP_FAILED",
        "No WhatsApp Business Account found for this Meta login.",
      );
    }

    let phoneNumberId = requestedPhoneNumberId;
    let displayPhoneNumber: string | undefined;
    let verifiedName: string | undefined;
    if (!phoneNumberId) {
      const phonesPayload = await this.fetchMetaGraphJson(
        `${graphBase}/${encodeURIComponent(wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name&access_token=${encodeURIComponent(accessToken)}`,
        { method: "GET" },
        scrubSecrets,
      );
      const list = Array.isArray(phonesPayload.data) ? phonesPayload.data : [];
      const first = list.find((item): item is Record<string, unknown> => isPlainObject(item) && typeof item.id === "string" && item.id.trim().length > 0);
      if (!first) {
        throw new ChannelError(
          400,
          "META_EMBEDDED_SIGNUP_FAILED",
          "No phone numbers found under the selected WhatsApp Business Account.",
        );
      }
      phoneNumberId = (first.id as string).trim();
    }

    const phone = await this.fetchMetaGraphJson(
      `${graphBase}/${encodeURIComponent(phoneNumberId)}?fields=id,display_phone_number,verified_name&access_token=${encodeURIComponent(accessToken)}`,
      { method: "GET" },
      scrubSecrets,
    );
    if (typeof phone.display_phone_number === "string" && phone.display_phone_number.trim()) {
      displayPhoneNumber = phone.display_phone_number.trim();
    }
    if (typeof phone.verified_name === "string" && phone.verified_name.trim()) {
      verifiedName = phone.verified_name.trim();
    }

    await this.fetchMetaGraphJson(
      `${graphBase}/${encodeURIComponent(wabaId)}/subscribed_apps`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscribed_fields: ["messages"],
          access_token: accessToken,
        }),
      },
      scrubSecrets,
    );

    const name = customName ?? verifiedName ?? displayPhoneNumber ?? defaultChannelName("whatsapp");
    const routing: MessagingRoutingConfig = {
      kind: "whatsapp",
      phoneNumberId,
      apiVersion,
    };
    const config: ChannelConfigView = {
      allowedOrigins: [],
      limits: channelUsageLimitsSchema.parse({}),
      routing,
    };
    const credentialsEncrypted = this.encryptCredentials({ accessToken });

    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const row = await this.insertManagedChannelRow({
          id: generateChannelId(),
          tenantId: agent.tenant_id,
          projectId: agent.project_id ?? null,
          environmentId: agent.environment_id ?? null,
          agentId: agent.id,
          kind: "whatsapp",
          name,
          status: "active",
          publicKey: generateChannelPublicKey(),
          config,
          credentialsEncrypted,
          webhookSecretHash: null,
          oauthAppSource: metaApp.source,
        }, managedSnapshot);
        return await this.serializeChannel(row);
      } catch (error) {
        if (isUniqueViolation(error)) {
          const constraint = String((error as { constraint?: unknown }).constraint ?? "");
          if (
            constraint.includes("meta_deployment_whatsapp_unique") ||
            constraint.includes("meta_workspace_whatsapp_unique")
          ) {
            throw new ChannelError(
              409,
              "CHANNEL_ROUTING_CONFLICT",
              "This WhatsApp phone number is already connected to another channel on this Meta app.",
              { fieldPath: "phoneNumberId" },
            );
          }
          if (attempt < 3) continue;
        }
        throw error;
      }
    }
    throw new ChannelError(409, "CHANNEL_KEY_CONFLICT", "Could not allocate a unique channel key.");
  }

  async startMetaChannelOAuth(
    caller: ChannelCaller,
    agentId: string,
    input: unknown,
  ): Promise<{
    state: string;
    authorizationUrl: string;
    kind: "facebook" | "instagram";
    expiresAt: string;
  }> {
    const agent = await this.loadAuthorizedAgent(caller, agentId, "author");
    if (!isPlainObject(input) || (input.kind !== "facebook" && input.kind !== "instagram")) {
      throw new ChannelError(
        400,
        "INVALID_CHANNEL_REQUEST",
        'kind must be "facebook" or "instagram".',
        { fieldPath: "kind" },
      );
    }
    const kind = input.kind;
    const metaApp =
      (await this.metaOAuthAppResolver?.resolveMetaOAuthApp(agent.tenant_id)) ?? null;
    if (!metaApp) {
      throw new ChannelError(
        409,
        "META_OAUTH_APP_NOT_CONFIGURED",
        "Meta OAuth app is not configured. Add it in Connections → OAuth apps.",
      );
    }
    if (!this.publicBaseUrl) {
      throw new ChannelError(
        409,
        "PUBLIC_URL_UNSET",
        "PUBLIC_BASE_URL must be set on the server for Facebook login.",
      );
    }
    const redirectUri = `${this.publicBaseUrl}/v1/channels/meta/oauth/callback`;
    const state = `meta_${randomBytes(24).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + 10 * 60_000);
    await insertMetaOAuthSessionRow(this.db, {
      state,
      tenantId: agent.tenant_id,
      agentId: agent.id,
      kind,
      oauthAppSource: metaApp.source,
      oauthAppId: metaApp.appId,
      createdBy: caller.principalId ?? null,
      expiresAt,
    });
    const scopes =
      kind === "facebook"
        ? "pages_show_list,pages_messaging,pages_manage_metadata"
        : "pages_show_list,pages_manage_metadata,instagram_basic,instagram_manage_messages";
    const authUrl = new URL("https://www.facebook.com/v24.0/dialog/oauth");
    authUrl.searchParams.set("client_id", metaApp.appId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", scopes);
    return {
      state,
      authorizationUrl: authUrl.toString(),
      kind,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async completeMetaChannelOAuthCallback(
    query: Readonly<Record<string, unknown>>,
  ): Promise<{
    tenantId: string;
    agentId: string;
    kind: "facebook" | "instagram";
    assetCount: number;
  }> {
    const state = typeof query.state === "string" ? query.state.trim() : "";
    if (!state) {
      throw new ChannelError(400, "META_OAUTH_STATE_INVALID", "OAuth state is required.");
    }
    const session = await getMetaOAuthSessionByState(this.db, state);
    const expiresMs = session ? new Date(session.expires_at).getTime() : 0;
    if (!session || session.status !== "pending" || !Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      throw new ChannelError(
        400,
        "META_OAUTH_STATE_INVALID",
        "Facebook login session expired or was already used. Start again from Nexus.",
      );
    }
    if (typeof query.error === "string" && query.error.trim()) {
      const detail =
        typeof query.error_description === "string" && query.error_description.trim()
          ? query.error_description.trim().slice(0, 200)
          : query.error.trim().slice(0, 120);
      await updateMetaOAuthSessionRow(this.db, {
        state,
        status: "failed",
        assetsEncrypted: null,
        errorMessage: detail,
      });
      throw new ChannelError(400, "META_OAUTH_DENIED", detail);
    }
    const code = typeof query.code === "string" ? query.code.trim() : "";
    if (!code) {
      await updateMetaOAuthSessionRow(this.db, {
        state,
        status: "failed",
        assetsEncrypted: null,
        errorMessage: "Authorization code missing.",
      });
      throw new ChannelError(400, "META_OAUTH_STATE_INVALID", "Authorization code missing.");
    }
    const metaApp =
      (await this.metaOAuthAppResolver?.resolveMetaOAuthAppBySource(
        session.oauth_app_source,
        session.tenant_id,
      )) ?? null;
    if (!metaApp || metaApp.appId !== session.oauth_app_id) {
      await updateMetaOAuthSessionRow(this.db, {
        state,
        status: "failed",
        assetsEncrypted: null,
        errorMessage: "Meta OAuth app changed or was removed. Start again from Nexus.",
      });
      throw new ChannelError(
        409,
        "META_OAUTH_APP_NOT_CONFIGURED",
        "Meta OAuth app changed or was removed. Start again from Nexus.",
      );
    }
    if (!this.publicBaseUrl) {
      throw new ChannelError(
        409,
        "PUBLIC_URL_UNSET",
        "PUBLIC_BASE_URL must be set on the server for Facebook login.",
      );
    }
    const redirectUri = `${this.publicBaseUrl}/v1/channels/meta/oauth/callback`;
    const graphBase = "https://graph.facebook.com/v24.0";
    const scrubSecrets = [metaApp.appSecret, code];
    try {
      const oauthQuery = `client_id=${encodeURIComponent(metaApp.appId)}&client_secret=${encodeURIComponent(metaApp.appSecret)}`;
      const exchanged = await this.fetchMetaGraphJson(
        `${graphBase}/oauth/access_token?${oauthQuery}&redirect_uri=${encodeURIComponent(redirectUri)}&code=${encodeURIComponent(code)}`,
        { method: "GET" },
        scrubSecrets,
      );
      const shortToken =
        typeof exchanged.access_token === "string" ? exchanged.access_token.trim() : "";
      if (!shortToken) {
        throw new ChannelError(
          502,
          "META_OAUTH_FAILED",
          "Meta OAuth exchange did not return an access token.",
        );
      }
      scrubSecrets.push(shortToken);
      let userToken = shortToken;
      try {
        const upgraded = await this.fetchMetaGraphJson(
          `${graphBase}/oauth/access_token?grant_type=fb_exchange_token&${oauthQuery}&fb_exchange_token=${encodeURIComponent(shortToken)}`,
          { method: "GET" },
          scrubSecrets,
        );
        if (typeof upgraded.access_token === "string" && upgraded.access_token.trim()) {
          userToken = upgraded.access_token.trim();
          scrubSecrets.push(userToken);
        }
      } catch {
        // Keep short-lived token when long-lived exchange is unavailable.
      }
      const accountsPayload = await this.fetchMetaGraphJson(
        `${graphBase}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username,name}&limit=100&access_token=${encodeURIComponent(userToken)}`,
        { method: "GET" },
        scrubSecrets,
      );
      const rawPages = Array.isArray(accountsPayload.data) ? accountsPayload.data : [];
      const candidates: StoredMetaOAuthAsset[] = [];
      for (const rawPage of rawPages) {
        if (!isPlainObject(rawPage)) continue;
        const pageId = typeof rawPage.id === "string" ? rawPage.id.trim() : "";
        const pageToken =
          typeof rawPage.access_token === "string" ? rawPage.access_token.trim() : "";
        const pageName =
          typeof rawPage.name === "string" && rawPage.name.trim() ? rawPage.name.trim() : pageId;
        if (!pageId || !pageToken) continue;
        if (session.kind === "facebook") {
          candidates.push({
            assetId: pageId,
            pageId,
            name: pageName,
            subtitle: null,
            accessToken: pageToken,
          });
        } else {
          const ig = isPlainObject(rawPage.instagram_business_account)
            ? rawPage.instagram_business_account
            : null;
          const igId = ig && typeof ig.id === "string" ? ig.id.trim() : "";
          if (!igId) continue;
          const igUsername =
            ig && typeof ig.username === "string" && ig.username.trim()
              ? `@${ig.username.trim()}`
              : null;
          const igName =
            igUsername ??
            (ig && typeof ig.name === "string" && ig.name.trim() ? ig.name.trim() : igId);
          candidates.push({
            assetId: igId,
            pageId,
            name: igName,
            subtitle: pageName,
            accessToken: pageToken,
          });
        }
      }
      await updateMetaOAuthSessionRow(this.db, {
        state,
        status: "ready",
        assetsEncrypted: encryptUiSecret(this.secretsKey, JSON.stringify(candidates)),
        errorMessage: null,
      });
      return {
        tenantId: session.tenant_id,
        agentId: session.agent_id,
        kind: session.kind,
        assetCount: candidates.length,
      };
    } catch (error) {
      let message =
        error instanceof Error ? error.message : "Failed to complete Facebook login.";
      for (const secret of scrubSecrets) {
        if (secret) message = message.split(secret).join("[REDACTED]");
      }
      await updateMetaOAuthSessionRow(this.db, {
        state,
        status: "failed",
        assetsEncrypted: null,
        errorMessage: message.slice(0, 240),
      });
      throw error;
    }
  }

  private decryptMetaOAuthAssets(encrypted: string | null): StoredMetaOAuthAsset[] {
    if (!encrypted) return [];
    try {
      const parsed = JSON.parse(decryptUiSecret(this.secretsKey, encrypted)) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (entry): entry is StoredMetaOAuthAsset =>
          isPlainObject(entry) &&
          typeof entry.assetId === "string" &&
          typeof entry.pageId === "string" &&
          typeof entry.name === "string" &&
          typeof entry.accessToken === "string",
      );
    } catch {
      throw new ChannelError(
        500,
        "META_OAUTH_SESSION_INVALID",
        "Facebook login session data could not be read.",
      );
    }
  }

  async getMetaChannelOAuthSession(
    caller: ChannelCaller,
    state: string,
  ): Promise<MetaChannelOAuthSessionView> {
    this.assertAction(caller, "author");
    const session = await getTenantMetaOAuthSession(this.db, caller.tenantId, state);
    if (!session) {
      throw new ChannelError(404, "NOT_FOUND", "OAuth session not found.");
    }
    await this.loadAuthorizedAgent(caller, session.agent_id, "author");
    const expiresIso = iso(session.expires_at) ?? new Date(0).toISOString();
    const expired = new Date(expiresIso).getTime() <= Date.now();
    if (expired && (session.status === "pending" || session.status === "ready")) {
      return {
        state: session.state,
        kind: session.kind,
        agentId: session.agent_id,
        status: "failed",
        assets: [],
        errorMessage: "Facebook login session expired. Try again.",
        expiresAt: expiresIso,
      };
    }
    let assets: MetaChannelOAuthAsset[] = [];
    if (session.status === "ready") {
      const stored = this.decryptMetaOAuthAssets(session.assets_encrypted);
      const existing = await findMetaOAuthChannels(this.db, {
        source: session.oauth_app_source,
        tenantId: session.tenant_id,
        kind: session.kind,
        assetIds: stored.map((item) => item.assetId),
      });
      const connectedIds = new Set<string>();
      for (const row of existing) {
        const cfg = parseStoredConfig(row.kind, row.config_json);
        if (session.kind === "facebook" && cfg.routing?.kind === "facebook") {
          connectedIds.add(cfg.routing.pageId);
        } else if (session.kind === "instagram" && cfg.routing?.kind === "instagram") {
          connectedIds.add(cfg.routing.accountId);
        }
      }
      assets = stored.map((item) => ({
        assetId: item.assetId,
        pageId: item.pageId,
        name: item.name,
        subtitle: item.subtitle ?? null,
        alreadyConnected: connectedIds.has(item.assetId),
      }));
    }
    return {
      state: session.state,
      kind: session.kind,
      agentId: session.agent_id,
      status: session.status,
      assets,
      errorMessage: session.error_message ?? null,
      expiresAt: expiresIso,
    };
  }

  async selectMetaChannelOAuthAsset(
    caller: ChannelCaller,
    state: string,
    input: unknown,
  ): Promise<ChannelView> {
    this.assertAction(caller, "author");
    if (!isPlainObject(input)) {
      throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", "Request body must be an object.");
    }
    const assetId = typeof input.assetId === "string" ? input.assetId.trim() : "";
    if (!assetId) {
      throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", "assetId is required.", {
        fieldPath: "assetId",
      });
    }
    const customName =
      typeof input.name === "string" && input.name.trim().length > 0
        ? input.name.trim().slice(0, 120)
        : undefined;
    const session = await getTenantMetaOAuthSession(this.db, caller.tenantId, state);
    if (!session) {
      throw new ChannelError(404, "NOT_FOUND", "OAuth session not found.");
    }
    const agent = await this.loadAuthorizedAgent(caller, session.agent_id, "author");
    const expiresMs = new Date(session.expires_at).getTime();
    if (session.status !== "ready" || !Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      throw new ChannelError(
        409,
        "META_OAUTH_STATE_INVALID",
        "Facebook login session is not ready or has expired. Try again.",
      );
    }
    const candidates = this.decryptMetaOAuthAssets(session.assets_encrypted);
    const candidate = candidates.find((entry) => entry.assetId === assetId);
    if (!candidate) {
      throw new ChannelError(404, "NOT_FOUND", "Selected account was not found in this login session.");
    }
    const managedSnapshot = (await this.managedEntitlements?.requireExecution(agent.tenant_id)) ?? null;
    await this.preflightChannelCapacity(agent.tenant_id, managedSnapshot);

    const subscribedFields =
      session.kind === "facebook"
        ? ["messages", "messaging_postbacks", "message_deliveries", "message_reads"]
        : ["messages", "messaging_postbacks"];
    await this.fetchMetaGraphJson(
      `https://graph.facebook.com/v24.0/${encodeURIComponent(candidate.pageId)}/subscribed_apps`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscribed_fields: subscribedFields,
          access_token: candidate.accessToken,
        }),
      },
      [candidate.accessToken],
    );

    const routing: MessagingRoutingConfig =
      session.kind === "facebook"
        ? { kind: "facebook", pageId: candidate.pageId, mode: "meta", apiVersion: "v24.0" }
        : {
            kind: "instagram",
            accountId: candidate.assetId,
            pageId: candidate.pageId,
            mode: "meta",
            apiVersion: "v24.0",
          };
    const config: ChannelConfigView = {
      allowedOrigins: [],
      limits: channelUsageLimitsSchema.parse({}),
      routing,
    };
    const credentialsEncrypted = this.encryptCredentials({ accessToken: candidate.accessToken });
    const name = customName ?? candidate.name ?? defaultChannelName(session.kind);

    let createdRow: AgentChannelRow | undefined;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        createdRow = await this.insertManagedChannelRow({
          id: generateChannelId(),
          tenantId: agent.tenant_id,
          projectId: agent.project_id ?? null,
          environmentId: agent.environment_id ?? null,
          agentId: agent.id,
          kind: session.kind,
          name,
          status: "active",
          publicKey: generateChannelPublicKey(),
          config,
          credentialsEncrypted,
          webhookSecretHash: null,
          oauthAppSource: session.oauth_app_source,
        }, managedSnapshot);
        break;
      } catch (error) {
        if (isUniqueViolation(error)) {
          const constraint = String((error as { constraint?: unknown }).constraint ?? "");
          if (
            constraint.includes("meta_deployment_facebook_unique") ||
            constraint.includes("meta_workspace_facebook_unique") ||
            constraint.includes("meta_deployment_instagram_unique") ||
            constraint.includes("meta_workspace_instagram_unique")
          ) {
            throw new ChannelError(
              409,
              "CHANNEL_ROUTING_CONFLICT",
              "This account is already connected to another channel on this Meta app.",
              { fieldPath: "assetId" },
            );
          }
          if (attempt < 3) continue;
        }
        throw error;
      }
    }
    if (!createdRow) {
      throw new ChannelError(409, "CHANNEL_KEY_CONFLICT", "Could not allocate a unique channel key.");
    }
    await updateMetaOAuthSessionRow(this.db, {
      state,
      status: "completed",
      assetsEncrypted: null,
      errorMessage: null,
    });
    return this.serializeChannel(createdRow);
  }

  async verifyMetaAppWebhookChallenge(
    source: "deployment" | "workspace",
    query: Readonly<Record<string, unknown>>,
    tenantId?: string,
  ): Promise<string> {
    const app =
      (await this.metaOAuthAppResolver?.resolveMetaOAuthAppBySource(source, tenantId)) ?? null;
    const mode = typeof query["hub.mode"] === "string" ? query["hub.mode"] : undefined;
    const verifyToken =
      typeof query["hub.verify_token"] === "string" ? query["hub.verify_token"] : undefined;
    const challenge =
      typeof query["hub.challenge"] === "string" ? query["hub.challenge"] : undefined;
    if (
      !app ||
      !app.webhookSecretHash ||
      mode !== "subscribe" ||
      !verifyToken ||
      !challenge ||
      challenge.length > 4096 ||
      !verifyChannelVerifyTokenHash(verifyToken, app.webhookSecretHash)
    ) {
      throw new ChannelError(
        403,
        "CHANNEL_WEBHOOK_CHALLENGE_INVALID",
        "Channel webhook verification failed.",
      );
    }
    return challenge;
  }

  async verifyAndNormalizeMetaAppWebhook(
    source: "deployment" | "workspace",
    rawBody: Uint8Array,
    headers: Readonly<Record<string, string | string[] | undefined>>,
    tenantId?: string,
  ): Promise<
    Array<{
      channel: AgentChannelRow;
      events: ReturnType<ReturnType<typeof messagingChannelAdapter>["normalize"]>;
    }>
  > {
    const app =
      (await this.metaOAuthAppResolver?.resolveMetaOAuthAppBySource(source, tenantId)) ?? null;
    if (!app) {
      throw new ChannelError(
        source === "deployment" ? 503 : 404,
        source === "deployment" ? "CHANNEL_WEBHOOK_UNAVAILABLE" : "CHANNEL_WEBHOOK_NOT_FOUND",
        source === "deployment"
          ? "Meta OAuth app webhook is not configured."
          : "Meta OAuth app webhook not found.",
      );
    }
    const normalizedHeaders: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(headers)) {
      normalizedHeaders[key] = Array.isArray(value) ? value[0] : value;
    }
    try {
      messagingChannelAdapter("whatsapp").verifyWebhook({
        rawBody,
        headers: normalizedHeaders,
        secrets: { appSecret: app.appSecret },
      });
    } catch (error) {
      if (error instanceof ChannelAdapterError) {
        throw new ChannelError(
          error.status >= 400 && error.status < 600 ? error.status : 403,
          error.code,
          "Channel webhook verification failed.",
        );
      }
      throw error;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(rawBody).toString("utf8"));
    } catch {
      throw new ChannelError(400, "CHANNEL_WEBHOOK_INVALID", "Invalid webhook content.");
    }
    if (!isPlainObject(payload)) return [];
    const objectType = payload.object;
    const rawEntries = Array.isArray(payload.entry) ? payload.entry : [];
    const results: Array<{
      channel: AgentChannelRow;
      events: ReturnType<ReturnType<typeof messagingChannelAdapter>["normalize"]>;
    }> = [];

    if (objectType === "whatsapp_business_account") {
      const assetIds = new Set<string>();
      for (const rawEntry of rawEntries) {
        if (!isPlainObject(rawEntry)) continue;
        const changes = Array.isArray(rawEntry.changes) ? rawEntry.changes : [];
        for (const rawChange of changes) {
          if (!isPlainObject(rawChange)) continue;
          const value = isPlainObject(rawChange.value) ? rawChange.value : {};
          const metadata = isPlainObject(value.metadata) ? value.metadata : {};
          if (typeof metadata.phone_number_id === "string" && metadata.phone_number_id.trim()) {
            assetIds.add(metadata.phone_number_id.trim());
          }
        }
      }
      if (assetIds.size === 0) return [];
      const matched = await findMetaOAuthChannels(this.db, {
        source,
        tenantId,
        kind: "whatsapp",
        assetIds: [...assetIds],
      });
      for (const channel of matched) {
        const config = parseStoredConfig(channel.kind, channel.config_json);
        if (config.routing?.kind !== "whatsapp") continue;
        const targetPhone = config.routing.phoneNumberId;
        const filteredEntries = rawEntries
          .filter(isPlainObject)
          .map((entry) => ({
            ...entry,
            changes: (Array.isArray(entry.changes) ? entry.changes : []).filter((change) => {
              if (!isPlainObject(change)) return false;
              const value = isPlainObject(change.value) ? change.value : {};
              const metadata = isPlainObject(value.metadata) ? value.metadata : {};
              return metadata.phone_number_id === targetPhone;
            }),
          }))
          .filter((entry) => entry.changes.length > 0);
        if (filteredEntries.length === 0) continue;
        const events = messagingChannelAdapter("whatsapp").normalize(
          { ...payload, entry: filteredEntries },
          { routing: config.routing },
        );
        if (events.length > 0) results.push({ channel, events });
      }
      return results;
    }

    if (objectType === "page" || objectType === "instagram") {
      const kind = objectType === "page" ? "facebook" : "instagram";
      const assetIds = [
        ...new Set(
          rawEntries
            .filter(isPlainObject)
            .map((entry) => (typeof entry.id === "string" ? entry.id.trim() : ""))
            .filter(Boolean),
        ),
      ];
      if (assetIds.length === 0) return [];
      const matched = await findMetaOAuthChannels(this.db, {
        source,
        tenantId,
        kind,
        assetIds,
      });
      for (const channel of matched) {
        const config = parseStoredConfig(channel.kind, channel.config_json);
        const routing = config.routing;
        const targetAsset =
          kind === "facebook"
            ? routing?.kind === "facebook"
              ? routing.pageId
              : undefined
            : routing?.kind === "instagram"
              ? routing.accountId
              : undefined;
        if (!targetAsset || !routing) continue;
        const filteredEntries = rawEntries.filter(
          (entry) => isPlainObject(entry) && entry.id === targetAsset,
        );
        if (filteredEntries.length === 0) continue;
        const events = messagingChannelAdapter(kind).normalize(
          { ...payload, entry: filteredEntries },
          { routing },
        );
        if (events.length > 0) results.push({ channel, events });
      }
      return results;
    }

    return [];
  }

  normalizeMessagingWebhookPayload(
    target: MessagingWebhookTarget,
    rawBody: Uint8Array,
  ): ReturnType<ReturnType<typeof messagingChannelAdapter>["normalize"]> {
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(rawBody).toString("utf8"));
    } catch {
      throw new ChannelError(400, "CHANNEL_WEBHOOK_INVALID", "Invalid webhook content.");
    }
    try {
      return messagingChannelAdapter(target.channel.kind).normalize(payload, {
        routing: target.routing,
      });
    } catch (error) {
      if (error instanceof ChannelAdapterError) {
        throw new ChannelError(
          error.status >= 400 && error.status < 600 ? error.status : 400,
          error.code,
          "Unsupported webhook content.",
        );
      }
      throw error;
    }
  }
}

interface StoredMetaOAuthAsset {
  assetId: string;
  pageId: string;
  name: string;
  subtitle?: string | null;
  accessToken: string;
}

export interface MessagingWebhookTarget {
  channel: AgentChannelRow & { kind: MessagingChannelKind };
  config: ChannelConfigView & { routing: MessagingRoutingConfig };
  routing: MessagingRoutingConfig;
  credentials: Record<string, string>;
  webhookSecretHash: string | null;
}

type ChannelServiceDatabase = Pick<Database, "query" | "one" | "tx">;

export function createChannelService(
  db: ChannelServiceDatabase,
  config: ChannelServiceConfig = {},
  options: ChannelServiceOptions = {},
): ChannelService {
  return new ChannelService(db, config, options);
}
