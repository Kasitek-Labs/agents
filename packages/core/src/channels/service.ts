import type { Database } from "../../../db/src/db.js";
import type { ServerConfig } from "../config.js";
import { workspacePermissions } from "../access.js";
import { decryptUiSecret, encryptUiSecret } from "../ui-auth.js";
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
  type ChannelReadiness,
  type ChannelReadinessReason,
  type ChannelStatus,
  type ChannelUpdateInput,
  type ChannelUsageLimits,
  type ChannelView,
  type WebsiteAppearance,
} from "./contracts.js";
import {
  deleteAgentChannelRow,
  executorForClient,
  generateChannelId,
  generateChannelPublicKey,
  getAgentChannelRow,
  insertAgentChannelRow,
  listAgentChannelRows,
  updateAgentChannelRow,
  type AgentChannelRow,
  type ChannelQueryExecutor,
} from "./store.js";

export type ChannelServiceConfig = Partial<Pick<ServerConfig, "secretsKey" | "ui">> & {
  publicBaseUrl?: string | null;
};

export interface ChannelServiceOptions {
  /** Overrides the configured public base URL (null explicitly disables URLs). */
  publicBaseUrl?: string | null;
  /** Overrides the connection/secrets encryption key. */
  secretsKey?: string;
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
  if (!trimmed || trimmed.length > 120 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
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
      /[\u0000-\u001f\u007f]/.test(entry)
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
  }

  catalogue(): ChannelCatalogue {
    return channelCatalogue();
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
    return {
      webhookUrl: `${this.publicBaseUrl}/v1/webhooks/channels/${encodeURIComponent(row.id)}`,
    };
  }

  private async serializeChannel(
    row: AgentChannelRow,
    exec: ChannelQueryExecutor = this.db,
    oneTime?: { webhookVerifyToken?: string },
  ): Promise<ChannelView> {
    const config = parseStoredConfig(row.kind, row.config_json);
    const live = await this.hasLiveDeployment(exec, row);
    const storedCredentials =
      row.credentials_encrypted !== null && row.credentials_encrypted !== undefined
        ? this.decryptCredentialsRow(row.credentials_encrypted)
        : {};
    const credentialsConfigured = isMessagingChannelKind(row.kind)
      ? MESSAGING_REQUIRED_CREDENTIALS[row.kind].every(
          (key) => typeof storedCredentials[key] === "string" && storedCredentials[key]!.length > 0,
        ) && Boolean(row.webhook_secret_hash)
      : Boolean(row.credentials_encrypted);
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
    return {
      id: row.id,
      tenantId: row.tenant_id,
      projectId: row.project_id ?? null,
      environmentId: row.environment_id ?? null,
      agentId: row.agent_id,
      kind: row.kind,
      name: row.name,
      status: row.status,
      publicKey: row.public_key,
      revision: Number(row.revision),
      config,
      credentialsConfigured,
      webhookSecretConfigured: Boolean(row.webhook_secret_hash),
      credentialHints,
      lastEventAt,
      readiness,
      ...urls,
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
        const row = await insertAgentChannelRow(this.db, {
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
        });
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

    const updatedResult = await this.db.tx(async (client) => {
      const exec = executorForClient(client);
      const row = await getAgentChannelRow(exec, caller.tenantId, channelId, { forUpdate: true });
      if (!row) {
        throw new ChannelError(404, "NOT_FOUND", "channel not found");
      }
      this.assertChannelScope(caller, row, "author");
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

      collector.throwIfAny();
      if (!name || !status || !limits || !allowedOrigins) {
        throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", "Channel request is invalid.");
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
