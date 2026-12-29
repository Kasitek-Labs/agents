import type { Database } from "../../../db/src/db.js";
import type { ServerConfig } from "../config.js";
import { workspacePermissions } from "../access.js";
import { decryptUiSecret, encryptUiSecret } from "../ui-auth.js";
import {
  CHANNEL_KINDS,
  MAX_CHANNEL_CREDENTIAL_LENGTH,
  MAX_CHANNEL_CREDENTIALS,
  ChannelError,
  channelCatalogue,
  channelRequiresCredentials,
  channelRequiresOrigins,
  channelSupportsAppearance,
  channelUsageLimitsPatchSchema,
  channelUsageLimitsSchema,
  defaultChannelUsageLimits,
  isChannelKind,
  isChannelStatus,
  isImplementedChannelKind,
  normalizeAllowedOrigin,
  normalizeChannelPublicBaseUrl,
  validateAllowedOriginsInput,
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
  "credentials",
]);

const UPDATE_FIELDS = new Set([
  "name",
  "status",
  "config",
  "appearance",
  "allowedOrigins",
  "limits",
  "credentials",
  "expectedRevision",
  "revision",
]);

const CONFIG_FIELDS = new Set(["appearance", "allowedOrigins", "limits"]);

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
    key: "appearance" | "allowedOrigins" | "limits",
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
  const object = isPlainObject(raw) ? raw : {};
  const limitsParsed = channelUsageLimitsSchema.safeParse(object.limits);
  const limits = limitsParsed.success
    ? limitsParsed.data
    : channelUsageLimitsSchema.parse({});
  const allowedOrigins: string[] = [];
  if (Array.isArray(object.allowedOrigins)) {
    const seen = new Set<string>();
    for (const candidate of object.allowedOrigins) {
      try {
        const normalized = normalizeAllowedOrigin(candidate);
        if (!seen.has(normalized)) {
          seen.add(normalized);
          allowedOrigins.push(normalized);
        }
      } catch {
        // Ignore malformed legacy entries on read; writes always validate.
      }
    }
  }
  if (kind === "website") {
    const appearanceParsed = websiteAppearanceSchema.safeParse(object.appearance);
    const appearance = appearanceParsed.success
      ? appearanceParsed.data
      : websiteAppearanceSchema.parse({});
    return { appearance, allowedOrigins, limits };
  }
  return { allowedOrigins, limits };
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
  ): Promise<ChannelView> {
    const config = parseStoredConfig(row.kind, row.config_json);
    const live = await this.hasLiveDeployment(exec, row);
    const credentialsConfigured = Boolean(row.credentials_encrypted);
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
      lastEventAt,
      readiness,
      ...urls,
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
    if (kind === "website") {
      if (sections.appearance?.provided) {
        appearance = parseAppearanceCreate(sections.appearance.value, collector);
      } else {
        appearance = websiteAppearanceSchema.parse({});
      }
    } else if (sections.appearance?.provided) {
      collector.add(
        "appearance",
        "appearance",
        "appearance is only supported for website channels.",
      );
    }

    let allowedOrigins: string[] | undefined = [];
    if (sections.allowedOrigins?.provided) {
      allowedOrigins = parseOrigins(sections.allowedOrigins.value, collector);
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
    if (body.credentials !== undefined && body.credentials !== null) {
      const parsedCredentials = parseCredentialsObject(
        body.credentials,
        { allowNullValues: false },
        collector,
      );
      if (parsedCredentials) {
        const strings = Object.fromEntries(
          Object.entries(parsedCredentials).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        );
        if (Object.keys(strings).length > 0) credentials = strings;
      }
    }

    collector.throwIfAny();
    if (!kind || !name || !status || !limits || !allowedOrigins) {
      throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", "Channel request is invalid.");
    }
    const config: ChannelConfigView = {
      ...(appearance ? { appearance } : {}),
      allowedOrigins,
      limits,
    };
    const credentialsEncrypted = credentials ? this.encryptCredentials(credentials) : null;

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
        });
        return await this.serializeChannel(row);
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

    const updatedRow = await this.db.tx(async (client) => {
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
      if (row.kind === "website") {
        const existingAppearance =
          existingConfig.appearance ?? websiteAppearanceSchema.parse({});
        appearance = sections.appearance?.provided
          ? parseAppearanceUpdate(sections.appearance.value, existingAppearance, collector)
          : existingAppearance;
      } else if (sections.appearance?.provided && !channelSupportsAppearance(row.kind)) {
        collector.add(
          "appearance",
          "appearance",
          "appearance is only supported for website channels.",
        );
      }

      let allowedOrigins: string[] | undefined = existingConfig.allowedOrigins;
      if (sections.allowedOrigins?.provided) {
        allowedOrigins = parseOrigins(sections.allowedOrigins.value, collector);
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
      let clearCredentials = false;
      if (body.credentials === null) {
        clearCredentials = true;
      } else if (body.credentials !== undefined) {
        credentialPatch = parseCredentialsObject(
          body.credentials,
          { allowNullValues: true },
          collector,
        );
      }

      collector.throwIfAny();
      if (!name || !status || !limits || !allowedOrigins) {
        throw new ChannelError(400, "INVALID_CHANNEL_REQUEST", "Channel request is invalid.");
      }

      const config: ChannelConfigView = {
        ...(row.kind === "website" && appearance ? { appearance } : {}),
        allowedOrigins,
        limits,
      };
      let credentialsEncrypted = row.credentials_encrypted;
      if (clearCredentials) {
        credentialsEncrypted = null;
      } else if (credentialPatch && body.credentials !== undefined) {
        credentialsEncrypted = this.mergeCredentials(row.credentials_encrypted, credentialPatch);
      }

      const updated = await updateAgentChannelRow(exec, {
        id: row.id,
        tenantId: row.tenant_id,
        expectedRevision,
        name,
        status,
        config,
        credentialsEncrypted,
      });
      if (!updated) {
        const current = await getAgentChannelRow(exec, row.tenant_id, row.id);
        throw new ChannelError(409, "REVISION_CONFLICT", "channel was updated concurrently", {
          retryable: false,
          details: { currentRevision: Number(current?.revision ?? row.revision) },
        });
      }
      return updated;
    });

    return this.serializeChannel(updatedRow);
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
}

type ChannelServiceDatabase = Pick<Database, "query" | "one" | "tx">;

export function createChannelService(
  db: ChannelServiceDatabase,
  config: ChannelServiceConfig = {},
  options: ChannelServiceOptions = {},
): ChannelService {
  return new ChannelService(db, config, options);
}
