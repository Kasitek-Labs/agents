import { createHash, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import type { ModelProviderPreset } from "@kasitek/runtime";
import type { Database } from "../../db/src/db.js";
import {
  ProviderError,
  MANAGED_INFERENCE_MODEL,
  assertProviderEndpoint,
  cataloguePreset,
  classifyProviderHttpStatus,
  isManagedInferenceModelAllowed,
  isManagedInferencePreset,
  managedInferenceModelAllowlist,
  modelDiscoveryUrl,
  normalizeBaseUrl,
  normalizeConnectionName,
  providerAuthHeaders,
  providerFetch,
  providerFailureFromError,
  rememberManagedInferenceModels,
  resolveRuntimePreset,
  validateProviderSettings,
  type ProviderCataloguePreset,
  type ProviderEndpointPolicy,
  type ProviderFailureCategory,
  type ProviderModel,
} from "./provider-catalog.js";
import { resolveStoredSecret } from "./secrets.js";
import { decryptUiSecret, encryptUiSecret } from "./ui-auth.js";

export type { ProviderModel } from "./provider-catalog.js";

export interface Executor {
  query<T extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
  one<T extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T | undefined>;
}

export function executorFor(db: Database): Executor {
  return {
    query: (text, values) => db.query(text, values),
    one: (text, values) => db.one(text, values),
  };
}

export function executorForClient(client: PoolClient): Executor {
  return {
    query: async (text, values) => (await client.query(text, values)).rows as never,
    one: async (text, values) => (await client.query(text, values)).rows[0] as never,
  };
}

export interface ProviderConnectionRow {
  id: string;
  tenant_id: string;
  name: string;
  preset_id: string;
  protocol: string;
  base_url: string;
  settings: unknown;
  encrypted_api_key: string | null;
  secret_ref_id: string | null;
  credential_version: number;
  status: "active" | "disabled";
  legacy_managed: boolean;
  review_reason: string | null;
  version: number;
  created_by_principal_id: string | null;
  updated_by_principal_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ProviderDefaultBindingRow {
  tenant_id: string;
  connection_id: string;
  model: string;
  updated_by_principal_id: string | null;
  updated_at: Date | string;
}

export interface ProviderDefaultBindingView {
  connectionId: string;
  connectionName: string;
  presetId: string;
  model: string;
  updatedAt: string;
}

export interface ProviderConnectionView {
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

function iso(value: Date | string | null | undefined): string {
  if (!value) return new Date(0).toISOString();
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function parseSettings(value: unknown): Record<string, string> {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "23505";
}

export function serializeProviderConnection(
  row: ProviderConnectionRow,
  defaultBinding?: ProviderDefaultBindingRow | null,
): ProviderConnectionView {
  const catalogue = cataloguePreset(row.preset_id);
  const settings = parseSettings(row.settings);
  return {
    id: row.id,
    name: row.name,
    presetId: row.preset_id,
    brandId: catalogue?.brandId ?? row.preset_id,
    brandName: catalogue?.brandName ?? row.preset_id,
    variantName: catalogue?.variantName ?? "",
    displayName: catalogue?.displayName ?? row.preset_id,
    protocol: catalogue?.protocol ?? row.protocol,
    baseUrl: row.base_url || catalogue?.defaultBaseUrl || "",
    settings,
    status: row.status,
    hasApiKey: Boolean(row.encrypted_api_key || row.secret_ref_id),
    hasSecretReference: Boolean(row.secret_ref_id),
    credentialVersion: Number(row.credential_version),
    version: Number(row.version),
    legacyManaged: Boolean(row.legacy_managed),
    isDefault: defaultBinding?.connection_id === row.id,
    defaultModel: defaultBinding?.connection_id === row.id ? defaultBinding.model : null,
    isCustom: Boolean(catalogue?.isCustom),
    reviewReason:
      row.review_reason ??
      (!catalogue || !resolveRuntimePreset(row.preset_id) ? "unknown_provider_preset" : null),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export async function listProviderConnectionRows(
  exec: Executor,
  tenantId: string,
  options: { includeDisabled?: boolean } = {},
): Promise<ProviderConnectionRow[]> {
  if (options.includeDisabled === false) {
    return exec.query<ProviderConnectionRow>(
      `select * from provider_connections
       where tenant_id = $1 and status = 'active'
       order by lower(name) asc`,
      [tenantId],
    );
  }
  return exec.query<ProviderConnectionRow>(
    `select * from provider_connections
     where tenant_id = $1
     order by lower(name) asc`,
    [tenantId],
  );
}

export async function listProviderConnections(
  exec: Executor,
  tenantId: string,
  options: { includeDisabled?: boolean } = {},
): Promise<{ connections: ProviderConnectionView[]; default: ProviderDefaultBindingView | null }> {
  const rows = await listProviderConnectionRows(exec, tenantId, options);
  const binding = await getDefaultBindingRow(exec, tenantId);
  const views = rows.map((row) => serializeProviderConnection(row, binding));
  views.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const defaultConnection = binding
    ? rows.find((row) => row.id === binding.connection_id) ??
      (await getProviderConnectionRow(exec, tenantId, binding.connection_id))
    : undefined;
  return {
    connections: views,
    default: binding && defaultConnection
      ? {
          connectionId: binding.connection_id,
          connectionName: defaultConnection.name,
          presetId: defaultConnection.preset_id,
          model: binding.model,
          updatedAt: iso(binding.updated_at),
        }
      : null,
  };
}

export async function getProviderConnectionRow(
  exec: Executor,
  tenantId: string,
  connectionId: string,
): Promise<ProviderConnectionRow | undefined> {
  return exec.one<ProviderConnectionRow>(
    `select * from provider_connections where id = $1 and tenant_id = $2`,
    [connectionId, tenantId],
  );
}

export async function getProviderConnectionView(
  exec: Executor,
  tenantId: string,
  connectionId: string,
): Promise<{ connection: ProviderConnectionView; defaultBinding: ProviderDefaultBindingView | null }> {
  const row = await getProviderConnectionRow(exec, tenantId, connectionId);
  if (!row) {
    throw new ProviderError("CONNECTION_NOT_FOUND", "provider connection not found", {
      details: { connectionId },
    });
  }
  const binding = await getDefaultBindingRow(exec, tenantId);
  const list = await listProviderConnections(exec, tenantId, { includeDisabled: true });
  return {
    connection: serializeProviderConnection(row, binding),
    defaultBinding: list.default,
  };
}

export async function getDefaultBindingRow(
  exec: Executor,
  tenantId: string,
): Promise<ProviderDefaultBindingRow | undefined> {
  return exec.one<ProviderDefaultBindingRow>(
    `select * from provider_default_bindings where tenant_id = $1`,
    [tenantId],
  );
}

export interface CreateProviderConnectionInput {
  name: string;
  presetId: string;
  baseUrl?: string;
  apiKey?: string;
  secretRefId?: string;
  settings?: unknown;
  model?: string;
  setDefault?: boolean;
}

export interface CreateProviderConnectionParams {
  tenantId: string;
  principalId?: string;
  secret: string;
  policy: ProviderEndpointPolicy;
  input: CreateProviderConnectionInput;
  managedInferenceEndpoint?: string;
}

function prepareProviderBaseUrl(
  presetId: string,
  requestedBaseUrl: string | undefined,
  catalogue: ProviderCataloguePreset,
  managedInferenceEndpoint?: string,
): string {
  if (!isManagedInferencePreset(presetId)) {
    return normalizeBaseUrl(requestedBaseUrl, catalogue);
  }
  if (!managedInferenceEndpoint) {
    throw new ProviderError(
      "MANAGED_INFERENCE_NOT_CONFIGURED",
      "Nexus Default is not enabled on this Agent Server. Set KASITEK_INFERENCE_URL before opting in.",
      { details: { fieldPath: "baseUrl", presetId } },
    );
  }
  const configured = normalizeBaseUrl(managedInferenceEndpoint, catalogue);
  const requested =
    typeof requestedBaseUrl === "string" && requestedBaseUrl.trim()
      ? normalizeBaseUrl(requestedBaseUrl, catalogue)
      : configured;
  if (requested !== configured) {
    throw new ProviderError(
      "ENDPOINT_NOT_ALLOWED",
      "Nexus Default uses the endpoint fixed by the Agent Server operator configuration",
      { details: { fieldPath: "baseUrl", reason: "managed_endpoint_fixed" } },
    );
  }
  return configured;
}

async function assertAllowedModelForPreset(
  presetId: string,
  model: string,
  options: {
    baseUrl?: string | null;
    apiKey?: string | null;
    fetchModels?: boolean;
  } = {},
): Promise<void> {
  if (isManagedInferenceModelAllowed(presetId, model, managedInferenceModelAllowlist(options.baseUrl)))
    return;
  if (isManagedInferencePreset(presetId) && options.fetchModels && options.baseUrl) {
    await fetchManagedInferenceModels({
      baseUrl: options.baseUrl,
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      refresh: true,
    });
    if (isManagedInferenceModelAllowed(presetId, model, managedInferenceModelAllowlist(options.baseUrl)))
      return;
  }
  throw new ProviderError(
    "MODEL_NOT_ALLOWED",
    "This model is not offered by Nexus Default for this workspace",
    { details: { fieldPath: "model", allowedModel: MANAGED_INFERENCE_MODEL } },
  );
}

async function assertSecretRefOwned(
  exec: Executor,
  tenantId: string,
  secretRefId: string,
): Promise<void> {
  const row = await exec.one(
    `select id from secret_refs where id = $1 and tenant_id = $2`,
    [secretRefId, tenantId],
  );
  if (!row) {
    throw new ProviderError("INVALID_SECRET_REFERENCE", "secret reference was not found in this workspace", {
      details: { fieldPath: "secretRefId" },
    });
  }
}

function normalizeCredentialInput(input: {
  apiKey?: string;
  secretRefId?: string;
}): { mode: "apiKey"; apiKey: string } | { mode: "secretRef"; secretRefId: string } | { mode: "none" } {
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const secretRefId = typeof input.secretRefId === "string" ? input.secretRefId.trim() : "";
  if (apiKey && secretRefId) {
    throw new ProviderError("INVALID_FIELD", "provide either apiKey or secretRefId, not both", {
      details: { fieldPath: "apiKey" },
    });
  }
  if (apiKey) {
    if (apiKey.length > 4096) {
      throw new ProviderError("INVALID_FIELD", "apiKey is too long", { details: { fieldPath: "apiKey" } });
    }
    return { mode: "apiKey", apiKey };
  }
  if (secretRefId) return { mode: "secretRef", secretRefId };
  return { mode: "none" };
}

export async function createProviderConnectionInTransaction(
  exec: Executor,
  params: CreateProviderConnectionParams,
): Promise<{ connection: ProviderConnectionView; defaultBinding: ProviderDefaultBindingView | null; created: boolean }> {
  const { tenantId, input, secret, policy } = params;
  const presetId = input.presetId.trim();
  const catalogue = cataloguePreset(presetId);
  const runtimePreset = resolveRuntimePreset(presetId);
  if (!catalogue || !runtimePreset) {
    throw new ProviderError("UNSUPPORTED_PROVIDER", `unsupported provider preset "${presetId}"`, {
      details: { fieldPath: "presetId", presetId },
    });
  }
  const name = normalizeConnectionName(input.name);
  const baseUrl = prepareProviderBaseUrl(
    presetId,
    input.baseUrl,
    catalogue,
    params.managedInferenceEndpoint,
  );
  const settings = validateProviderSettings(catalogue, input.settings);
  const credential = normalizeCredentialInput(input);
  if (credential.mode === "none" && !catalogue.apiKeyOptional) {
    throw new ProviderError("CREDENTIAL_REQUIRED", "an API key or secret reference is required for this provider", {
      details: { fieldPath: "apiKey" },
    });
  }
  if (credential.mode === "secretRef") {
    await assertSecretRefOwned(exec, tenantId, credential.secretRefId);
  }
  await assertProviderEndpoint(
    baseUrl,
    isManagedInferencePreset(presetId) ? { allowLocalEndpoints: true } : policy,
  );
  const modelInput = typeof input.model === "string" ? input.model.trim() : "";
  if (input.setDefault === true && !modelInput) {
    throw new ProviderError("MODEL_REQUIRED", "model is required to set the connection as the workspace default", {
      details: { fieldPath: "model" },
    });
  }
  if (modelInput.length > 256) {
    throw new ProviderError("INVALID_FIELD", "model identifier is too long", {
      details: { fieldPath: "model" },
    });
  }
  if (modelInput)
    await assertAllowedModelForPreset(catalogue.id, modelInput, {
      baseUrl,
      apiKey: credential.mode === "apiKey" ? credential.apiKey : null,
      fetchModels: credential.mode === "apiKey",
    });
  if (isManagedInferencePreset(catalogue.id) && input.setDefault === true) {
    const existingBinding = await getDefaultBindingRow(exec, tenantId);
    const existingAgent = await exec.one(`select 1 as ok from agents where tenant_id = $1 limit 1`, [tenantId]);
    const legacyCredential = await exec.one(
      `select 1 as ok from provider_credentials where tenant_id = $1 limit 1`,
      [tenantId],
    );
    if (existingBinding || existingAgent || legacyCredential) {
      throw new ProviderError(
        "DEFAULT_CHANGED",
        "existing agents, credentials or a workspace default are present; enable Nexus Default without changing the workspace default",
        { details: { fieldPath: "setDefault", reason: "existing_configuration" } },
      );
    }
  }
  const conflict = await exec.one(
    `select id from provider_connections
     where tenant_id = $1 and lower(name) = lower($2)`,
    [tenantId, name],
  );
  if (conflict) {
    throw new ProviderError("CONNECTION_NAME_CONFLICT", `a provider connection named "${name}" already exists`, {
      details: { fieldPath: "name" },
    });
  }
  const id = `pc_${randomBytes(12).toString("hex")}`;
  const encryptedApiKey =
    credential.mode === "apiKey" ? encryptUiSecret(secret, credential.apiKey) : null;
  const secretRefId = credential.mode === "secretRef" ? credential.secretRefId : null;
  let row: ProviderConnectionRow | undefined;
  try {
    row = await exec.one<ProviderConnectionRow>(
      `insert into provider_connections(
         id, tenant_id, name, preset_id, protocol, base_url, settings,
         encrypted_api_key, secret_ref_id, credential_version, status,
         legacy_managed, version, created_by_principal_id, updated_by_principal_id
       ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, 1, 'active', false, 1, $10, $10)
       returning *`,
      [
        id,
        tenantId,
        name,
        catalogue.id,
        catalogue.protocol,
        baseUrl,
        JSON.stringify(settings),
        encryptedApiKey,
        secretRefId,
        params.principalId ?? null,
      ],
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ProviderError("CONNECTION_NAME_CONFLICT", `a provider connection named "${name}" already exists`, {
        details: { fieldPath: "name" },
      });
    }
    throw error;
  }
  if (!row) throw new ProviderError("INVALID_PROVIDER_CONNECTION", "could not save provider connection");

  let binding = await getDefaultBindingRow(exec, tenantId);
  if (
    modelInput &&
    (input.setDefault === true || (!binding && !isManagedInferencePreset(catalogue.id)))
  ) {
    const updated = await exec.one<ProviderDefaultBindingRow>(
      `insert into provider_default_bindings(tenant_id, connection_id, model, updated_by_principal_id)
       values ($1, $2, $3, $4)
       on conflict (tenant_id) do update
         set connection_id = excluded.connection_id,
             model = excluded.model,
             updated_by_principal_id = excluded.updated_by_principal_id,
             updated_at = now()
       returning *`,
      [tenantId, id, modelInput, params.principalId ?? null],
    );
    if (updated) binding = updated;
  }
  const view = serializeProviderConnection(row, binding);
  let defaultConnectionName = row.name;
  let defaultPresetId = row.preset_id;
  if (binding && binding.connection_id !== row.id) {
    const defaultRow = await getProviderConnectionRow(exec, tenantId, binding.connection_id);
    defaultConnectionName = defaultRow?.name ?? defaultConnectionName;
    defaultPresetId = defaultRow?.preset_id ?? defaultPresetId;
  }
  return {
    connection: view,
    defaultBinding: binding
      ? {
          connectionId: binding.connection_id,
          connectionName: defaultConnectionName,
          presetId: defaultPresetId,
          model: binding.model,
          updatedAt: iso(binding.updated_at),
        }
      : null,
    created: true,
  };
}

export async function createProviderConnection(
  db: Database,
  params: CreateProviderConnectionParams,
): Promise<{ connection: ProviderConnectionView; defaultBinding: ProviderDefaultBindingView | null }> {
  return db.tx(async (client) =>
    createProviderConnectionInTransaction(executorForClient(client), params),
  );
}

export async function connectionDependencies(
  exec: Executor,
  tenantId: string,
  connectionId: string,
): Promise<{
  connectionId: string;
  inUse: boolean;
  defaultBinding: boolean;
  drafts: Array<{ id: string; agentId: string; agentName: string; updatedAt: string }>;
  versions: Array<{ id: string; version: number; agentId: string; agentName: string; published: boolean }>;
  deployments: Array<{ id: string; name: string; agentId: string }>;
  queuedRuns: number;
}> {
  const drafts = await exec.query<{
    id: string;
    agent_id: string;
    agent_name: string;
    updated_at: Date | string;
  }>(
    `select d.id, d.agent_id, a.name as agent_name, d.updated_at
     from agent_drafts d
     join agents a on a.id = d.agent_id
     where d.tenant_id = $1
       and d.archived_at is null
       and d.config->'model'->>'connectionId' = $2
     order by d.updated_at desc
     limit 100`,
    [tenantId, connectionId],
  );
  const versions = await exec.query<{
    id: string;
    version: number;
    agent_id: string;
    agent_name: string;
    published: boolean;
  }>(
    `select av.id, av.version, a.id as agent_id, a.name as agent_name, av.published
     from agent_versions av
     join agents a on a.id = av.agent_id
     where a.tenant_id = $1
       and av.config->'model'->>'connectionId' = $2
     order by a.name asc, av.version desc
     limit 100`,
    [tenantId, connectionId],
  );
  const deployments = await exec.query<{ id: string; name: string; agent_id: string }>(
    `select d.id, d.name, d.agent_id
     from deployments d
     join agent_versions av on av.id = d.version_id
     where d.tenant_id = $1
       and av.config->'model'->>'connectionId' = $2
     group by d.id, d.name, d.agent_id
     order by max(d.created_at) desc
     limit 100`,
    [tenantId, connectionId],
  );
  const runRow = await exec.one<{ count: number }>(
    `select count(*)::int as count
     from runs r
     join agent_versions av on av.id = r.agent_version_id
     where r.tenant_id = $1
       and av.config->'model'->>'connectionId' = $2
       and r.status not in ('completed', 'failed', 'cancelled', 'handoff')`,
    [tenantId, connectionId],
  );
  const binding = await exec.one(
    `select 1 as ok from provider_default_bindings
     where tenant_id = $1 and connection_id = $2`,
    [tenantId, connectionId],
  );
  const draftList = drafts.map((row) => ({
    id: row.id,
    agentId: row.agent_id,
    agentName: row.agent_name,
    updatedAt: iso(row.updated_at),
  }));
  const versionList = versions.map((row) => ({
    id: row.id,
    version: Number(row.version),
    agentId: row.agent_id,
    agentName: row.agent_name,
    published: Boolean(row.published),
  }));
  const deploymentList = deployments.map((row) => ({
    id: row.id,
    name: row.name,
    agentId: row.agent_id,
  }));
  const queuedRuns = Number(runRow?.count ?? 0);
  return {
    connectionId,
    inUse: draftList.length > 0 || versionList.length > 0 || queuedRuns > 0 || Boolean(binding),
    defaultBinding: Boolean(binding),
    drafts: draftList,
    versions: versionList,
    deployments: deploymentList,
    queuedRuns,
  };
}

export interface UpdateProviderConnectionInput {
  name?: string;
  presetId?: string;
  baseUrl?: string;
  apiKey?: string;
  secretRefId?: string;
  settings?: unknown;
  version?: number;
}

export interface UpdateProviderConnectionParams {
  tenantId: string;
  connectionId: string;
  principalId?: string;
  secret: string;
  policy: ProviderEndpointPolicy;
  input: UpdateProviderConnectionInput;
  managedInferenceEndpoint?: string;
}

async function syncLegacyMirror(
  exec: Executor,
  tenantId: string,
  row: Pick<ProviderConnectionRow, "legacy_managed" | "preset_id" | "base_url" | "encrypted_api_key">,
  options: { encryptedApiKey?: string | null; model?: string | null } = {},
): Promise<void> {
  if (!row.legacy_managed) return;
  if (options.encryptedApiKey === null) return;
  const encrypted = options.encryptedApiKey ?? row.encrypted_api_key;
  if (!encrypted) return;
  const existing = await exec.one<{ model: string | null }>(
    `select model from provider_credentials where tenant_id = $1`,
    [tenantId],
  );
  const model =
    options.model !== undefined
      ? options.model
      : existing
        ? existing.model
        : null;
  await exec.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ($1, $2, $3, $4, $5)
     on conflict (tenant_id) do update
       set provider = excluded.provider,
           base_url = excluded.base_url,
           model = excluded.model,
           encrypted_api_key = excluded.encrypted_api_key,
           updated_at = now()`,
    [tenantId, row.preset_id, row.base_url, model, encrypted],
  );
}

export async function updateProviderConnectionInTransaction(
  exec: Executor,
  params: UpdateProviderConnectionParams,
): Promise<ProviderConnectionView> {
  const { tenantId, connectionId, input, secret, policy } = params;
  const row = await getProviderConnectionRow(exec, tenantId, connectionId);
  if (!row) {
    throw new ProviderError("CONNECTION_NOT_FOUND", "provider connection not found", {
      details: { connectionId },
    });
  }
  if (input.version !== undefined && Number(input.version) !== Number(row.version)) {
    throw new ProviderError("STALE_CONNECTION", "provider connection was updated concurrently; reload before saving", {
      details: { connectionId, currentVersion: Number(row.version) },
    });
  }
  const oldCatalogue = cataloguePreset(row.preset_id);
  const oldBaseUrl = oldCatalogue
    ? row.base_url || oldCatalogue.defaultBaseUrl
    : row.base_url;
  const nextPresetId = typeof input.presetId === "string" && input.presetId.trim() ? input.presetId.trim() : row.preset_id;
  const nextCatalogue = cataloguePreset(nextPresetId);
  const nextRuntime = resolveRuntimePreset(nextPresetId);
  if (!nextCatalogue || !nextRuntime) {
    throw new ProviderError("UNSUPPORTED_PROVIDER", `unsupported provider preset "${nextPresetId}"`, {
      details: { fieldPath: "presetId", presetId: nextPresetId },
    });
  }
  const nextName = input.name !== undefined ? normalizeConnectionName(input.name) : row.name;
  const nextBaseUrl = prepareProviderBaseUrl(
    nextPresetId,
    input.baseUrl !== undefined || nextPresetId !== row.preset_id
      ? (input.baseUrl ?? (nextPresetId === row.preset_id ? row.base_url : ""))
      : row.base_url,
    nextCatalogue,
    params.managedInferenceEndpoint,
  );
  const destinationChanged =
    nextPresetId !== row.preset_id || nextBaseUrl !== oldBaseUrl;
  const nextSettings =
    input.settings !== undefined
      ? validateProviderSettings(nextCatalogue, input.settings)
      : nextPresetId !== row.preset_id
        ? {}
        : validateProviderSettings(nextCatalogue, row.settings);
  const credentialInput = normalizeCredentialInput(input);
  if (destinationChanged) {
    const dependencies = await connectionDependencies(exec, tenantId, connectionId);
    const used =
      dependencies.drafts.length > 0 ||
      dependencies.versions.length > 0 ||
      dependencies.queuedRuns > 0;
    if (used) {
      throw new ProviderError(
        "CONNECTION_IN_USE_DESTINATION_CHANGE",
        "this connection is used by agents and cannot change provider or endpoint in place. Create a new connection and rebind affected agents, or rotate only the credential here.",
        {
          details: {
            connectionId,
            dependencies,
            remedy: "Create a new provider connection for the new destination, then update the affected agent drafts and republish.",
          },
        },
      );
    }
  }
  let encryptedApiKey = row.encrypted_api_key;
  let secretRefId = row.secret_ref_id;
  let credentialChanged = false;
  if (credentialInput.mode === "apiKey") {
    encryptedApiKey = encryptUiSecret(secret, credentialInput.apiKey);
    secretRefId = null;
    credentialChanged = true;
  } else if (credentialInput.mode === "secretRef") {
    await assertSecretRefOwned(exec, tenantId, credentialInput.secretRefId);
    encryptedApiKey = null;
    secretRefId = credentialInput.secretRefId;
    credentialChanged = true;
  } else if (destinationChanged) {
    if (!nextCatalogue.apiKeyOptional) {
      throw new ProviderError(
        "CREDENTIAL_REQUIRED_FOR_DESTINATION_CHANGE",
        "a fresh API key or secret reference is required when changing the provider or endpoint",
        { details: { fieldPath: "apiKey", destinationChanged: true } },
      );
    }
    if (row.encrypted_api_key || row.secret_ref_id) {
      // Switching to a keyless destination must not forward a saved key to it.
      encryptedApiKey = null;
      secretRefId = null;
      credentialChanged = true;
    }
  } else if (
    !oldCatalogue?.apiKeyOptional &&
    !encryptedApiKey &&
    !secretRefId &&
    !nextCatalogue.apiKeyOptional
  ) {
    throw new ProviderError("CREDENTIAL_REQUIRED", "an API key or secret reference is required for this provider", {
      details: { fieldPath: "apiKey" },
    });
  }
  if (!nextCatalogue.apiKeyOptional && !encryptedApiKey && !secretRefId) {
    throw new ProviderError("CREDENTIAL_REQUIRED", "an API key or secret reference is required for this provider", {
      details: { fieldPath: "apiKey" },
    });
  }
  if (destinationChanged || credentialChanged || nextSettings !== row.settings) {
    await assertProviderEndpoint(
      nextBaseUrl,
      isManagedInferencePreset(nextPresetId) ? { allowLocalEndpoints: true } : policy,
    );
  }
  const nameConflict = await exec.one(
    `select id from provider_connections
     where tenant_id = $1 and lower(name) = lower($2) and id <> $3`,
    [tenantId, nextName, connectionId],
  );
  if (nameConflict) {
    throw new ProviderError("CONNECTION_NAME_CONFLICT", `a provider connection named "${nextName}" already exists`, {
      details: { fieldPath: "name" },
    });
  }
  const unchanged =
    !destinationChanged &&
    !credentialChanged &&
    nextName === row.name &&
    JSON.stringify(nextSettings) === JSON.stringify(parseSettings(row.settings));
  if (unchanged) {
    const binding = await getDefaultBindingRow(exec, tenantId);
    return serializeProviderConnection(row, binding);
  }
  const updated = await exec.one<ProviderConnectionRow>(
    `update provider_connections
     set name = $3,
         preset_id = $4,
         protocol = $5,
         base_url = $6,
         settings = $7::jsonb,
         encrypted_api_key = $8,
         secret_ref_id = $9,
         credential_version = credential_version + $10,
         version = version + 1,
         updated_by_principal_id = $11,
         updated_at = now()
     where id = $1 and tenant_id = $2 and version = $12
     returning *`,
    [
      connectionId,
      tenantId,
      nextName,
      nextCatalogue.id,
      nextCatalogue.protocol,
      nextBaseUrl,
      JSON.stringify(nextSettings),
      encryptedApiKey,
      secretRefId,
      credentialChanged ? 1 : 0,
      params.principalId ?? null,
      Number(row.version),
    ],
  );
  if (!updated) {
    throw new ProviderError("STALE_CONNECTION", "provider connection was updated concurrently; reload before saving", {
      details: { connectionId },
    });
  }
  if (row.legacy_managed) {
    // Keep the compatibility mirror's encrypted key, endpoint and provider in sync.
    if (updated.encrypted_api_key) {
      await syncLegacyMirror(exec, tenantId, updated);
    } else {
      // A legacy-managed connection switched to a keyless/secret-ref shape
      // cannot remain in the NOT NULL legacy table; remove the stale mirror so
      // legacy reads follow the connection and fail closed.
      await exec.query(`delete from provider_credentials where tenant_id = $1`, [tenantId]);
    }
  }
  if (credentialChanged || destinationChanged) {
    invalidateProviderModelCache(tenantId, connectionId);
  }
  const binding = await getDefaultBindingRow(exec, tenantId);
  return serializeProviderConnection(updated, binding);
}

export async function updateProviderConnection(
  db: Database,
  params: UpdateProviderConnectionParams,
): Promise<ProviderConnectionView> {
  return db.tx(async (client) =>
    updateProviderConnectionInTransaction(executorForClient(client), params),
  );
}

export interface RotateProviderConnectionKeyParams {
  tenantId: string;
  connectionId: string;
  principalId?: string;
  secret: string;
  input: {
    apiKey?: string;
    secretRefId?: string;
    version?: number;
  };
}

export async function rotateProviderConnectionKeyInTransaction(
  exec: Executor,
  params: RotateProviderConnectionKeyParams,
): Promise<{ connection: ProviderConnectionView; previousCredentialVersion: number }> {
  const { tenantId, connectionId, input, secret } = params;
  const row = await getProviderConnectionRow(exec, tenantId, connectionId);
  if (!row) {
    throw new ProviderError("CONNECTION_NOT_FOUND", "provider connection not found", {
      details: { connectionId },
    });
  }
  if (input.version !== undefined && Number(input.version) !== Number(row.version)) {
    throw new ProviderError("STALE_CONNECTION", "provider connection was updated concurrently; reload before rotating", {
      details: { connectionId, currentVersion: Number(row.version) },
    });
  }
  const credentialInput = normalizeCredentialInput(input);
  if (credentialInput.mode === "none") {
    throw new ProviderError("CREDENTIAL_REQUIRED", "apiKey or secretRefId is required to rotate the credential", {
      details: { fieldPath: "apiKey" },
    });
  }
  let encryptedApiKey: string | null = null;
  let secretRefId: string | null = null;
  if (credentialInput.mode === "apiKey") {
    encryptedApiKey = encryptUiSecret(secret, credentialInput.apiKey);
  } else {
    await assertSecretRefOwned(exec, tenantId, credentialInput.secretRefId);
    secretRefId = credentialInput.secretRefId;
  }
  const updated = await exec.one<ProviderConnectionRow>(
    `update provider_connections
     set encrypted_api_key = $3,
         secret_ref_id = $4,
         credential_version = credential_version + 1,
         version = version + 1,
         updated_by_principal_id = $5,
         updated_at = now()
     where id = $1 and tenant_id = $2 and version = $6
     returning *`,
    [connectionId, tenantId, encryptedApiKey, secretRefId, params.principalId ?? null, Number(row.version)],
  );
  if (!updated) {
    throw new ProviderError("STALE_CONNECTION", "provider connection was updated concurrently; reload before rotating", {
      details: { connectionId },
    });
  }
  if (updated.legacy_managed && updated.encrypted_api_key) {
    await syncLegacyMirror(exec, tenantId, updated);
  }
  invalidateProviderModelCache(tenantId, connectionId);
  const binding = await getDefaultBindingRow(exec, tenantId);
  return {
    connection: serializeProviderConnection(updated, binding),
    previousCredentialVersion: Number(row.credential_version),
  };
}

export async function rotateProviderConnectionKey(
  db: Database,
  params: RotateProviderConnectionKeyParams,
): Promise<{ connection: ProviderConnectionView; previousCredentialVersion: number }> {
  return db.tx(async (client) =>
    rotateProviderConnectionKeyInTransaction(executorForClient(client), params),
  );
}

export async function setProviderConnectionStatus(
  db: Database,
  params: {
    tenantId: string;
    connectionId: string;
    status: "active" | "disabled";
    principalId?: string;
    version?: number;
  },
): Promise<ProviderConnectionView> {
  return db.tx(async (client) => {
    const exec = executorForClient(client);
    const row = await getProviderConnectionRow(exec, params.tenantId, params.connectionId);
    if (!row) {
      throw new ProviderError("CONNECTION_NOT_FOUND", "provider connection not found", {
        details: { connectionId: params.connectionId },
      });
    }
    if (params.version !== undefined && Number(params.version) !== Number(row.version)) {
      throw new ProviderError("STALE_CONNECTION", "provider connection was updated concurrently; reload first", {
        details: { connectionId: params.connectionId, currentVersion: Number(row.version) },
      });
    }
    if (row.status === params.status) {
      const binding = await getDefaultBindingRow(exec, params.tenantId);
      return serializeProviderConnection(row, binding);
    }
    const updated = await exec.one<ProviderConnectionRow>(
      `update provider_connections
       set status = $3, version = version + 1, updated_by_principal_id = $4, updated_at = now()
       where id = $1 and tenant_id = $2 and version = $5
       returning *`,
      [params.connectionId, params.tenantId, params.status, params.principalId ?? null, Number(row.version)],
    );
    if (!updated) {
      throw new ProviderError("STALE_CONNECTION", "provider connection was updated concurrently; reload first", {
        details: { connectionId: params.connectionId },
      });
    }
    invalidateProviderModelCache(params.tenantId, params.connectionId);
    const binding = await getDefaultBindingRow(exec, params.tenantId);
    return serializeProviderConnection(updated, binding);
  });
}

export async function deleteProviderConnection(
  db: Database,
  params: { tenantId: string; connectionId: string; principalId?: string },
): Promise<{ deleted: true; id: string }> {
  return db.tx(async (client) => {
    const exec = executorForClient(client);
    const row = await getProviderConnectionRow(exec, params.tenantId, params.connectionId);
    if (!row) {
      throw new ProviderError("CONNECTION_NOT_FOUND", "provider connection not found", {
        details: { connectionId: params.connectionId },
      });
    }
    const dependencies = await connectionDependencies(exec, params.tenantId, params.connectionId);
    if (dependencies.defaultBinding) {
      throw new ProviderError(
        "CONNECTION_IN_USE",
        "this connection is the workspace default. Select a different default connection/model before deleting it.",
        {
          details: {
            connectionId: params.connectionId,
            dependencies,
            remedy: "Set another connection and model as the workspace default, then delete this connection.",
          },
        },
      );
    }
    const used =
      dependencies.drafts.length > 0 ||
      dependencies.versions.length > 0 ||
      dependencies.queuedRuns > 0;
    if (used) {
      throw new ProviderError(
        "CONNECTION_IN_USE",
        "this connection is referenced by agents or queued work. Reassign those agents to another connection before deleting it.",
        {
          details: {
            connectionId: params.connectionId,
            dependencies,
            remedy: "Update affected drafts/versions to a different connection ID (or unbind them) and republish before deleting.",
          },
        },
      );
    }
    await exec.query(
      `delete from provider_connections where id = $1 and tenant_id = $2`,
      [params.connectionId, params.tenantId],
    );
    if (row.legacy_managed) {
      await exec.query(`delete from provider_credentials where tenant_id = $1`, [params.tenantId]);
    }
    invalidateProviderModelCache(params.tenantId, params.connectionId);
    return { deleted: true as const, id: params.connectionId };
  });
}

export async function setDefaultProviderBinding(
  db: Database,
  params: {
    tenantId: string;
    principalId?: string;
    connectionId: string;
    model: string;
  },
): Promise<ProviderDefaultBindingView> {
  return db.tx(async (client) => {
    const exec = executorForClient(client);
    const model = typeof params.model === "string" ? params.model.trim() : "";
    if (!model) {
      throw new ProviderError("MODEL_REQUIRED", "model is required for the default connection binding", {
        details: { fieldPath: "model" },
      });
    }
    if (model.length > 256) {
      throw new ProviderError("INVALID_FIELD", "model identifier is too long", {
        details: { fieldPath: "model" },
      });
    }
    const row = await getProviderConnectionRow(exec, params.tenantId, params.connectionId);
    if (!row) {
      throw new ProviderError("CONNECTION_NOT_FOUND", "provider connection not found", {
        details: { connectionId: params.connectionId },
      });
    }
    if (row.status !== "active") {
      throw new ProviderError("CONNECTION_DISABLED", "enable the connection before making it the workspace default", {
        details: { connectionId: params.connectionId },
      });
    }
    await assertAllowedModelForPreset(row.preset_id, model, { baseUrl: row.base_url });
    const binding = await exec.one<ProviderDefaultBindingRow>(
      `insert into provider_default_bindings(tenant_id, connection_id, model, updated_by_principal_id)
       values ($1, $2, $3, $4)
       on conflict (tenant_id) do update
         set connection_id = excluded.connection_id,
             model = excluded.model,
             updated_by_principal_id = excluded.updated_by_principal_id,
             updated_at = now()
       returning *`,
      [params.tenantId, params.connectionId, model, params.principalId ?? null],
    );
    if (!binding) {
      throw new ProviderError("INVALID_PROVIDER_CONNECTION", "could not set the default provider binding");
    }
    if (row.legacy_managed) {
      await exec.query(
        `update provider_credentials set model = $2, updated_at = now() where tenant_id = $1`,
        [params.tenantId, model],
      );
    }
    return {
      connectionId: binding.connection_id,
      connectionName: row.name,
      presetId: row.preset_id,
      model: binding.model,
      updatedAt: iso(binding.updated_at),
    };
  });
}

export async function recordProviderConnectionAudit(
  exec: Executor,
  params: {
    tenantId: string;
    principalId: string;
    action: string;
    connectionId?: string | null;
    outcome: "success" | "failure";
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await exec.query(
    `insert into audit_log(tenant_id, principal_id, action, resource_type, resource_id, metadata)
     values ($1, $2, $3, 'provider_connection', $4, $5::jsonb)`,
    [
      params.tenantId,
      params.principalId,
      params.action,
      params.connectionId ?? null,
      JSON.stringify({
        ...(params.metadata ?? {}),
        outcome: params.outcome,
        ...(params.connectionId ? { connectionId: params.connectionId } : {}),
      }),
    ],
  );
}

// ---------------------------------------------------------------------------
// Credential resolution and model discovery
// ---------------------------------------------------------------------------

export interface ResolvedProviderConnection {
  row: ProviderConnectionRow;
  catalogue: ProviderCataloguePreset;
  preset: ModelProviderPreset;
  baseUrl: string;
  apiKey?: string;
  settings: Record<string, string>;
}

export async function resolveConnectionCredentialMaterial(
  exec: Executor,
  row: ProviderConnectionRow,
  secret: string,
): Promise<{ apiKey?: string; encryptedApiKey?: string | null }> {
  if (row.secret_ref_id) {
    try {
      const apiKey = await resolveStoredSecret(exec as never, row.tenant_id, row.secret_ref_id);
      return { apiKey };
    } catch {
      throw new ProviderError(
        "CREDENTIAL_RESOLUTION_FAILED",
        "provider connection credential reference could not be resolved. Check the secret resolver or rotate the credential.",
        { details: { connectionId: row.id } },
      );
    }
  }
  if (row.encrypted_api_key) {
    try {
      return { apiKey: decryptUiSecret(secret, row.encrypted_api_key), encryptedApiKey: row.encrypted_api_key };
    } catch {
      throw new ProviderError(
        "CREDENTIAL_UNAVAILABLE",
        "stored provider credential could not be decrypted. Rotate the API key for this connection.",
        { details: { connectionId: row.id } },
      );
    }
  }
  return {};
}

export async function resolveProviderConnectionForRuntime(
  exec: Executor,
  tenantId: string,
  connectionId: string,
  secret: string,
  options: { allowDisabled?: boolean } = {},
): Promise<ResolvedProviderConnection> {
  const row = await getProviderConnectionRow(exec, tenantId, connectionId);
  if (!row) {
    throw new ProviderError(
      "CONNECTION_NOT_FOUND",
      `provider connection "${connectionId}" was not found for this workspace. Select an available connection in the agent configuration.`,
      { details: { connectionId } },
    );
  }
  if (row.status !== "active" && !options.allowDisabled) {
    throw new ProviderError(
      "CONNECTION_DISABLED",
      `provider connection "${row.name}" is disabled. Re-enable it or select another connection in the agent configuration.`,
      { details: { connectionId, connectionName: row.name } },
    );
  }
  const catalogue = cataloguePreset(row.preset_id);
  const preset = resolveRuntimePreset(row.preset_id);
  if (!catalogue || !preset) {
    throw new ProviderError(
      "UNSUPPORTED_PROVIDER",
      `provider connection "${row.name}" uses an unsupported preset "${row.preset_id}"`,
      { details: { connectionId, presetId: row.preset_id } },
    );
  }
  const baseUrl = row.base_url || catalogue.defaultBaseUrl;
  if (!baseUrl) {
    throw new ProviderError("MISSING_ENDPOINT", `provider connection "${row.name}" has no endpoint URL`, {
      details: { connectionId },
    });
  }
  const { apiKey } = await resolveConnectionCredentialMaterial(exec, row, secret);
  if (!catalogue.apiKeyOptional && !apiKey) {
    throw new ProviderError(
      "CREDENTIAL_UNAVAILABLE",
      `provider connection "${row.name}" has no usable credential. Rotate or set its API key.`,
      { details: { connectionId } },
    );
  }
  return {
    row,
    catalogue,
    preset,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    settings: parseSettings(row.settings),
  };
}

export interface ProviderModelsPage {
  connectionId: string;
  models: ProviderModel[];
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
}

interface ProviderModelCacheEntry {
  models: ProviderModel[];
  truncated: boolean;
  fetchedAt: string;
  expiresAt: number;
  credentialVersion: number;
  fingerprint: string;
}

const modelCache = new Map<string, ProviderModelCacheEntry>();
const MODEL_CACHE_MAX_ENTRIES = 200;

function cacheKey(tenantId: string, connectionId: string): string {
  return `${tenantId}\u0000${connectionId}`;
}

export function invalidateProviderModelCache(tenantId: string, connectionId?: string): void {
  if (connectionId) {
    modelCache.delete(cacheKey(tenantId, connectionId));
    return;
  }
  for (const key of [...modelCache.keys()]) {
    if (key.startsWith(`${tenantId}\u0000`)) modelCache.delete(key);
  }
}

export function invalidateProviderModelCacheForCredential(
  tenantId: string,
  connectionId: string,
  credentialVersion: number,
): void {
  const key = cacheKey(tenantId, connectionId);
  const entry = modelCache.get(key);
  if (entry && entry.credentialVersion < credentialVersion) modelCache.delete(key);
}

function settingsFingerprint(presetId: string, baseUrl: string, settings: Record<string, string>): string {
  return createHash("sha256")
    .update(JSON.stringify({ presetId, baseUrl, settings }))
    .digest("hex");
}

export interface FetchProviderModelsParams {
  preset: ModelProviderPreset;
  catalogue: ProviderCataloguePreset;
  baseUrl: string;
  apiKey?: string;
  settings: Record<string, string>;
  policy: ProviderEndpointPolicy;
  fetchImpl?: typeof fetch;
  maxModels?: number;
  timeoutMs?: number;
  context?: "test" | "discovery";
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Normalize explicitly advertised effort levels. Never adds defaults or
 * provider families: only values present in provider metadata are returned.
 */
function advertisedReasoningEfforts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const effort = entry.trim();
    if (!effort || effort.length > 64 || seen.has(effort)) continue;
    seen.add(effort);
    out.push(effort);
    if (out.length >= 16) break;
  }
  return out.length > 0 ? out : undefined;
}

function openRouterReasoningEfforts(model: Record<string, unknown>): string[] | undefined {
  const reasoning = isPlainRecord(model.reasoning) ? model.reasoning : undefined;
  if (!reasoning) return undefined;
  const efforts = advertisedReasoningEfforts(reasoning.supported_efforts);
  if (!efforts) return undefined;
  // OpenRouter documents mandatory models as rejecting effort "none".
  return reasoning.mandatory === true ? efforts.filter((effort) => effort !== "none") : efforts;
}

function deepSeekReasoningEfforts(model: Record<string, unknown>): string[] | undefined {
  const effort = isPlainRecord(model.effort) ? model.effort : undefined;
  return effort ? advertisedReasoningEfforts(effort.supported_levels) : undefined;
}

function anthropicReasoningEfforts(row: Record<string, unknown>): string[] | undefined {
  const capabilities = isPlainRecord(row.capabilities) ? row.capabilities : undefined;
  const effort = capabilities && isPlainRecord(capabilities.effort) ? capabilities.effort : undefined;
  if (!effort || effort.supported !== true) return undefined;
  const levels = ["low", "medium", "high", "xhigh", "max"].filter((level) => {
    const support = effort[level];
    return isPlainRecord(support) && support.supported === true;
  });
  return levels.length > 0 ? levels : undefined;
}

function mapOpenAiModelRow(
  model: Record<string, unknown>,
  catalogue: ProviderCataloguePreset,
): ProviderModel {
  const reasoningEfforts =
    catalogue.brandId === "openrouter"
      ? openRouterReasoningEfforts(model)
      : catalogue.brandId === "deepseek"
        ? deepSeekReasoningEfforts(model)
        : undefined;
  return {
    id: String(model.id ?? ""),
    ...(typeof model.name === "string" ? { name: model.name } : {}),
    ...(typeof model.display_name === "string" ? { name: model.display_name } : {}),
    ...(asNumber(model.context_length) !== undefined ? { contextLength: asNumber(model.context_length) } : {}),
    ...(asNumber(model.max_output_tokens) !== undefined
      ? { maxOutputTokens: asNumber(model.max_output_tokens) }
      : {}),
    ...(asNumber(model.maxOutputTokens) !== undefined
      ? { maxOutputTokens: asNumber(model.maxOutputTokens) }
      : {}),
    ...(reasoningEfforts ? { reasoningEfforts } : {}),
    ...(catalogue.brandId === "openrouter" && model.pricing && typeof model.pricing === "object"
      ? (() => {
          const pricing = model.pricing as Record<string, unknown>;
          return String(pricing.prompt) === "0" && String(pricing.completion) === "0" ? { free: true } : {};
        })()
      : {}),
  };
}

function managedModelPricing(value: unknown): ProviderModel["pricing"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const input =
    typeof record.inputMicroUsdPerMillion === "number" &&
    Number.isFinite(record.inputMicroUsdPerMillion) &&
    record.inputMicroUsdPerMillion >= 0
      ? Math.trunc(record.inputMicroUsdPerMillion)
      : undefined;
  const output =
    typeof record.outputMicroUsdPerMillion === "number" &&
    Number.isFinite(record.outputMicroUsdPerMillion) &&
    record.outputMicroUsdPerMillion >= 0
      ? Math.trunc(record.outputMicroUsdPerMillion)
      : undefined;
  if (input === undefined && output === undefined) return undefined;
  return {
    ...(input !== undefined ? { inputMicroUsdPerMillion: input } : {}),
    ...(output !== undefined ? { outputMicroUsdPerMillion: output } : {}),
  };
}

function managedModelTier(value: unknown): ProviderModel["tier"] | undefined {
  return value === "free" || value === "free_credit" || value === "paid" ? value : undefined;
}

export async function fetchManagedInferenceModels(params: {
  baseUrl: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  refresh?: boolean;
}): Promise<{ models: ProviderModel[]; truncated: boolean; available: boolean; constraints?: unknown }> {
  const defaultModel = (): ProviderModel => ({
    id: MANAGED_INFERENCE_MODEL,
    name: "Nexus Default",
    free: true,
  });
  const fallback = (): { models: ProviderModel[]; truncated: boolean; available: boolean } => ({
    models: [defaultModel()],
    truncated: false,
    available: false,
  });
  const url = `${params.baseUrl.replace(/\/+$/, "")}/models${params.refresh ? "?refresh=true" : ""}`;
  let response: Response;
  try {
    response = await providerFetch(url, {
      headers: {
        accept: "application/json",
        ...(params.apiKey ? { authorization: `Bearer ${params.apiKey}` } : {}),
      },
      timeoutMs: params.timeoutMs ?? 10_000,
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      policy: { allowLocalEndpoints: true },
      context: "discovery",
    });
  } catch {
    return fallback();
  }
  if (!response.ok) return fallback();
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return fallback();
  }
  const rows =
    payload && typeof payload === "object" && Array.isArray((payload as { models?: unknown }).models)
      ? ((payload as { models: unknown[] }).models)
      : null;
  if (!rows) return fallback();
  const models: ProviderModel[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    const rawName = typeof record.name === "string" ? record.name.trim() : "";
    const name = rawName ? rawName.slice(0, 160) : id;
    const contextLength =
      typeof record.contextLength === "number" &&
      Number.isFinite(record.contextLength) &&
      record.contextLength > 0
        ? Math.trunc(record.contextLength)
        : undefined;
    const tier = managedModelTier(record.tier);
    const available = typeof record.available === "boolean" ? record.available : undefined;
    const requiresCredits =
      typeof record.requiresCredits === "boolean" ? record.requiresCredits : undefined;
    const requiresUpgrade =
      typeof record.requiresUpgrade === "boolean" ? record.requiresUpgrade : undefined;
    const pricing = managedModelPricing(record.pricing);
    const reasoningEfforts = advertisedReasoningEfforts(record.reasoningEfforts);
    models.push({
      id,
      name,
      free: typeof record.free === "boolean" ? record.free : true,
      ...(tier ? { tier } : {}),
      ...(available !== undefined ? { available } : {}),
      ...(requiresCredits !== undefined ? { requiresCredits } : {}),
      ...(requiresUpgrade !== undefined ? { requiresUpgrade } : {}),
      ...(pricing ? { pricing } : {}),
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
      ...(contextLength !== undefined ? { contextLength } : {}),
    });
  }
  if (!seen.has(MANAGED_INFERENCE_MODEL)) {
    models.unshift(defaultModel());
  }
  if (rows.length > 0) {
    rememberManagedInferenceModels(
      params.baseUrl,
      models.map((model) => model.id),
    );
  }
  return { models, truncated: false, available: true, constraints: (payload as { constraints?: unknown }).constraints };
}

export async function fetchProviderModelsForPreset(
  params: FetchProviderModelsParams,
): Promise<{ models: ProviderModel[]; truncated: boolean }> {
  const { preset, catalogue, baseUrl, apiKey, settings, policy } = params;
  const maxModels = Math.max(1, params.maxModels ?? 2_000);
  const context = params.context ?? "discovery";
  if (!catalogue.discovery.supported) {
    throw new ProviderError("UNSUPPORTED_MODEL_LISTING", "this provider does not support model listing; enter a model ID manually", {
      details: { category: "unsupported_model_listing" satisfies ProviderFailureCategory },
    });
  }
  const fetchImpl = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? 10_000;
  const rawModels: ProviderModel[] = [];

  const request = async (url: string, headers: Record<string, string>): Promise<unknown> => {
    let response: Response;
    try {
      response = await providerFetch(url, {
        headers,
        timeoutMs,
        fetchImpl,
        policy,
        context: context === "test" ? "test" : "discovery",
      });
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      const failure = providerFailureFromError(error);
      throw failure;
    }
    if (!response.ok) {
      const failure = classifyProviderHttpStatus(response.status, context);
      throw new ProviderError(failure.code, failure.message, {
        details: { category: failure.category, status: response.status },
        retryable: failure.retryable,
      });
    }
    try {
      return await response.json();
    } catch {
      throw new ProviderError("PROVIDER_RESPONSE_INVALID", "provider returned a response that was not valid JSON", {
        details: { category: "invalid_response" },
      });
    }
  };

  if (catalogue.discovery.method === "anthropic-models") {
    const base = modelDiscoveryUrl(preset, baseUrl);
    const headers = providerAuthHeaders(preset, apiKey);
    let afterId: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const url = new URL(base);
      url.searchParams.set("limit", "1000");
      if (afterId) url.searchParams.set("after_id", afterId);
      const payload = (await request(url.toString(), headers)) as {
        data?: Array<Record<string, unknown>>;
        has_more?: boolean;
        last_id?: string;
      };
      if (!Array.isArray(payload.data)) {
        throw new ProviderError("PROVIDER_RESPONSE_INVALID", "provider returned an unexpected model list response", {
          details: { category: "invalid_response" },
        });
      }
      for (const row of payload.data) {
        const id = String(row.id ?? "");
        if (!id) continue;
        const reasoningEfforts = anthropicReasoningEfforts(row);
        rawModels.push({
          id,
          ...(typeof row.display_name === "string" ? { name: row.display_name } : {}),
          ...(asNumber(row.context_window) !== undefined ? { contextLength: asNumber(row.context_window) } : {}),
          ...(asNumber(row.max_output_tokens) !== undefined
            ? { maxOutputTokens: asNumber(row.max_output_tokens) }
            : {}),
          ...(reasoningEfforts ? { reasoningEfforts } : {}),
        });
      }
      if (!payload.has_more || !payload.last_id || rawModels.length >= maxModels) break;
      afterId = payload.last_id;
    }
  } else if (catalogue.discovery.method === "google-models") {
    const base = modelDiscoveryUrl(preset, baseUrl);
    const headers = providerAuthHeaders(preset, apiKey);
    let pageToken: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const url = new URL(base);
      url.searchParams.set("pageSize", "1000");
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const payload = (await request(url.toString(), headers)) as {
        models?: Array<Record<string, unknown>>;
        nextPageToken?: string;
      };
      if (!Array.isArray(payload.models)) {
        throw new ProviderError("PROVIDER_RESPONSE_INVALID", "provider returned an unexpected model list response", {
          details: { category: "invalid_response" },
        });
      }
      for (const row of payload.models) {
        const methods = row.supportedGenerationMethods;
        if (Array.isArray(methods) && !methods.includes("generateContent")) continue;
        const id = String(row.name ?? "").replace(/^models\//, "");
        if (!id) continue;
        rawModels.push({
          id,
          ...(typeof row.displayName === "string" ? { name: row.displayName } : {}),
          ...(asNumber(row.inputTokenLimit) !== undefined ? { contextLength: asNumber(row.inputTokenLimit) } : {}),
          ...(asNumber(row.outputTokenLimit) !== undefined
            ? { maxOutputTokens: asNumber(row.outputTokenLimit) }
            : {}),
        });
      }
      if (!payload.nextPageToken || rawModels.length >= maxModels) break;
      pageToken = payload.nextPageToken;
    }
  } else {
    const base = modelDiscoveryUrl(preset, baseUrl);
    const headers = providerAuthHeaders(preset, apiKey);
    const url = new URL(base);
    if (settings.apiVersion) url.searchParams.set("api-version", settings.apiVersion);
    const payload = (await request(url.toString(), headers)) as {
      data?: Array<Record<string, unknown>>;
    };
    if (!Array.isArray(payload.data)) {
      throw new ProviderError("PROVIDER_RESPONSE_INVALID", "provider returned an unexpected model list response", {
        details: { category: "invalid_response" },
      });
    }
    let rows = payload.data;
    if (catalogue.brandId === "openai") {
      rows = rows.filter(
        (model) =>
          !/embedding|tts|whisper|dall-e|moderation|audio|realtime|transcribe/i.test(String(model.id ?? "")),
      );
    }
    if (catalogue.brandId === "openrouter") {
      rows = rows.filter((model) => {
        const supported = model.supported_parameters;
        return !Array.isArray(supported) || supported.includes("tools");
      });
      for (const model of rows) {
        const pricing = (model.pricing ?? {}) as Record<string, unknown>;
        if (String(pricing.prompt) === "0" && String(pricing.completion) === "0" && !model.name) {
          model.name = String(model.id ?? "");
        }
      }
    }
    for (const row of rows) {
      const mapped = mapOpenAiModelRow(row, catalogue);
      if (mapped.id) rawModels.push(mapped);
    }
  }

  const seen = new Set<string>();
  const deduped: ProviderModel[] = [];
  for (const model of rawModels) {
    if (!model.id || seen.has(model.id)) continue;
    seen.add(model.id);
    deduped.push(model);
  }
  const truncated = deduped.length > maxModels;
  return { models: truncated ? deduped.slice(0, maxModels) : deduped, truncated };
}

function decodeCursor(cursor: string | undefined, total: number): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { o?: unknown };
    const offset = Number(parsed.o);
    if (!Number.isInteger(offset) || offset < 0 || offset > total) throw new Error("invalid offset");
    return offset;
  } catch {
    throw new ProviderError("INVALID_CURSOR", "model list cursor is invalid", {
      details: { fieldPath: "cursor" },
    });
  }
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), "utf8").toString("base64url");
}

/**
 * Find a single model's discovered descriptor for a provider connection.
 * Uses the normal cached model listing so validation and the picker agree on
 * the same advertised metadata. Returns undefined when the model is not
 * present in the discovered catalogue.
 */
export async function findConnectionModelDescriptor(params: {
  exec: Executor;
  tenantId: string;
  connectionId: string;
  modelId: string;
  secret: string;
  policy: ProviderEndpointPolicy;
  fetchImpl?: typeof fetch;
}): Promise<ProviderModel | undefined> {
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
    const page = await listConnectionModels({
      exec: params.exec,
      tenantId: params.tenantId,
      connectionId: params.connectionId,
      secret: params.secret,
      policy: params.policy,
      limit: 500,
      ...(cursor ? { cursor } : {}),
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    });
    const match = page.models.find((model) => model.id === params.modelId);
    if (match) return match;
    if (!page.pagination.nextCursor) return undefined;
    cursor = page.pagination.nextCursor;
  }
  return undefined;
}

export interface ListConnectionModelsParams {
  exec: Executor;
  tenantId: string;
  connectionId: string;
  secret: string;
  policy: ProviderEndpointPolicy;
  cacheTtlMs?: number;
  maxModels?: number;
  refresh?: boolean;
  limit?: number;
  cursor?: string;
  allowDisabled?: boolean;
  fetchImpl?: typeof fetch;
}

export async function listConnectionModels(
  params: ListConnectionModelsParams,
): Promise<ProviderModelsPage> {
  const resolved = await resolveProviderConnectionForRuntime(
    params.exec,
    params.tenantId,
    params.connectionId,
    params.secret,
    { allowDisabled: params.allowDisabled },
  );
  const managed = isManagedInferencePreset(resolved.row.preset_id);
  const key = cacheKey(params.tenantId, params.connectionId);
  const fingerprint = settingsFingerprint(
    resolved.row.preset_id,
    resolved.baseUrl,
    resolved.settings,
  );
  const ttl = params.cacheTtlMs ?? 300_000;
  const credentialVersion = Number(resolved.row.credential_version);
  let entry = modelCache.get(key);
  let cached = false;
  const validEntry =
    entry &&
    ttl > 0 &&
    entry.expiresAt > Date.now() &&
    entry.credentialVersion === credentialVersion &&
    entry.fingerprint === fingerprint;
  if (!params.refresh && validEntry && entry) {
    cached = true;
  } else {
    const fetched = managed
      ? await fetchManagedInferenceModels({
          baseUrl: resolved.baseUrl,
          ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
          ...(params.refresh ? { refresh: true } : {}),
        })
      : await fetchProviderModelsForPreset({
          preset: resolved.preset,
          catalogue: resolved.catalogue,
          baseUrl: resolved.baseUrl,
          ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
          settings: resolved.settings,
          policy: params.policy,
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
          ...(params.maxModels !== undefined ? { maxModels: params.maxModels } : {}),
        });
    entry = {
      models: fetched.models,
      truncated: fetched.truncated,
      fetchedAt: new Date().toISOString(),
      expiresAt: Date.now() + ttl,
      credentialVersion,
      fingerprint,
    };
    const cacheable = !managed || ("available" in fetched ? fetched.available : true);
    if (ttl > 0 && cacheable) {
      modelCache.delete(key);
      modelCache.set(key, entry);
      while (modelCache.size > MODEL_CACHE_MAX_ENTRIES) {
        const oldest = modelCache.keys().next().value as string | undefined;
        if (!oldest) break;
        modelCache.delete(oldest);
      }
    }
  }
  const models = entry?.models ?? [];
  const limitRaw = params.limit ?? 100;
  const limit = Math.max(1, Math.min(500, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 100));
  const offset = decodeCursor(params.cursor, models.length);
  const pageModels = models.slice(offset, offset + limit);
  const nextOffset = offset + pageModels.length;
  return {
    connectionId: params.connectionId,
    models: pageModels,
    pagination: {
      total: models.length,
      limit,
      hasMore: nextOffset < models.length,
      nextCursor: nextOffset < models.length ? encodeCursor(nextOffset) : null,
    },
    fetchedAt: entry?.fetchedAt ?? new Date().toISOString(),
    cached,
    credentialVersion,
    truncated: entry?.truncated ?? false,
  };
}

export interface TestProviderConnectionParams {
  exec: Executor;
  tenantId: string;
  secret: string;
  policy: ProviderEndpointPolicy;
  input: {
    connectionId?: string;
    presetId?: string;
    baseUrl?: string;
    apiKey?: string;
    secretRefId?: string;
    settings?: unknown;
  };
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxModels?: number;
  managedInferenceEndpoint?: string;
}

export async function testProviderConnectionConfig(
  params: TestProviderConnectionParams,
): Promise<{ ok: true; models: number; truncated: boolean; latencyMs: number; discoverySupported: boolean; inferenceProbe: "not_run" }> {
  const { exec, tenantId, secret, policy, input } = params;
  const saved = input.connectionId
    ? await getProviderConnectionRow(exec, tenantId, input.connectionId)
    : undefined;
  if (input.connectionId && !saved) {
    throw new ProviderError("CONNECTION_NOT_FOUND", "provider connection not found", {
      details: { connectionId: input.connectionId },
    });
  }
  const presetId = (input.presetId ?? saved?.preset_id ?? "").trim();
  const catalogue = cataloguePreset(presetId);
  const preset = resolveRuntimePreset(presetId);
  if (!catalogue || !preset) {
    throw new ProviderError("UNSUPPORTED_PROVIDER", `unsupported provider preset "${presetId}"`, {
      details: { fieldPath: "presetId", presetId },
    });
  }
  const savedCatalogue = saved ? cataloguePreset(saved.preset_id) : undefined;
  const savedBase = saved
    ? saved.base_url || savedCatalogue?.defaultBaseUrl || ""
    : "";
  const baseUrl = prepareProviderBaseUrl(
    presetId,
    input.baseUrl !== undefined ? input.baseUrl : saved ? saved.base_url : "",
    catalogue,
    params.managedInferenceEndpoint,
  );
  const destinationChanged = Boolean(saved) && (presetId !== saved!.preset_id || baseUrl !== savedBase);
  const settings =
    input.settings !== undefined
      ? validateProviderSettings(catalogue, input.settings)
      : saved && presetId === saved.preset_id
        ? validateProviderSettings(catalogue, saved.settings)
        : {};
  const credentialInput = normalizeCredentialInput(input);
  let apiKey: string | undefined;
  if (credentialInput.mode === "apiKey") {
    apiKey = credentialInput.apiKey;
  } else if (credentialInput.mode === "secretRef") {
    await assertSecretRefOwned(exec, tenantId, credentialInput.secretRefId);
    try {
      apiKey = await resolveStoredSecret(exec as never, tenantId, credentialInput.secretRefId);
    } catch {
      throw new ProviderError("CREDENTIAL_RESOLUTION_FAILED", "provider connection credential reference could not be resolved", {
        details: { fieldPath: "secretRefId" },
      });
    }
  } else if (saved) {
    if (destinationChanged) {
      throw new ProviderError(
        "CREDENTIAL_REQUIRED_FOR_DESTINATION_CHANGE",
        "a fresh API key or secret reference is required when testing a different provider or endpoint",
        { details: { fieldPath: "apiKey", destinationChanged: true } },
      );
    }
    const material = await resolveConnectionCredentialMaterial(exec, saved, secret);
    apiKey = material.apiKey;
  }
  if (!catalogue.apiKeyOptional && !apiKey) {
    throw new ProviderError("CREDENTIAL_REQUIRED", "an API key or secret reference is required to test this provider", {
      details: { fieldPath: "apiKey" },
    });
  }
  const startedAt = Date.now();
  if (!catalogue.discovery.supported) {
    await assertProviderEndpoint(
      baseUrl,
      isManagedInferencePreset(presetId) ? { allowLocalEndpoints: true } : policy,
    );
    let models = 0;
    if (isManagedInferencePreset(catalogue.id)) {
      const discovered = await fetchManagedInferenceModels({
        baseUrl,
        ...(apiKey ? { apiKey } : {}),
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      });
      models = discovered.models.length;
    }
    return {
      ok: true,
      models,
      truncated: false,
      latencyMs: Date.now() - startedAt,
      discoverySupported: false,
      inferenceProbe: "not_run",
    };
  }
  const result = await fetchProviderModelsForPreset({
    preset,
    catalogue,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    settings,
    policy,
    context: "test",
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.maxModels !== undefined ? { maxModels: params.maxModels } : {}),
  });
  return {
    ok: true,
    models: result.models.length,
    truncated: result.truncated,
    latencyMs: Date.now() - startedAt,
    discoverySupported: true,
    inferenceProbe: "not_run",
  };
}

export interface ResolvedLegacyCredential {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  connectionId?: string;
  credentialVersion?: number;
}

/**
 * Resolve the workspace default credential for unbound/legacy agents and
 * compatibility views. Order:
 *  1. default binding -> active connection (explicit default pair)
 *  2. legacy-managed connection without a default binding (credential present, no model)
 *  3. legacy provider_credentials row (pre-upgrade/direct inserts)
 */
export async function resolveDefaultCredential(
  exec: Executor,
  tenantId: string,
  secret: string,
): Promise<ResolvedLegacyCredential | undefined> {
  const binding = await getDefaultBindingRow(exec, tenantId);
  if (binding) {
    const row = await getProviderConnectionRow(exec, tenantId, binding.connection_id);
    if (!row || row.status !== "active") return undefined;
    const resolved = await resolveProviderConnectionForRuntime(
      exec,
      tenantId,
      row.id,
      secret,
      { allowDisabled: false },
    );
    return {
      provider: resolved.row.preset_id,
      baseUrl: resolved.baseUrl,
      model: binding.model,
      apiKey: resolved.apiKey ?? "",
      connectionId: resolved.row.id,
      credentialVersion: Number(resolved.row.credential_version),
    };
  }
  const legacyConnection = await exec.one<ProviderConnectionRow>(
    `select * from provider_connections
     where tenant_id = $1 and legacy_managed = true
     order by created_at asc
     limit 1`,
    [tenantId],
  );
  if (legacyConnection) {
    if (legacyConnection.status !== "active") return undefined;
    const resolved = await resolveProviderConnectionForRuntime(
      exec,
      tenantId,
      legacyConnection.id,
      secret,
      { allowDisabled: false },
    );
    const legacyRow = await exec.one<{ model: string | null }>(
      `select model from provider_credentials where tenant_id = $1`,
      [tenantId],
    );
    return {
      provider: resolved.row.preset_id,
      baseUrl: resolved.baseUrl,
      model: legacyRow?.model?.trim() ?? "",
      apiKey: resolved.apiKey ?? "",
      connectionId: resolved.row.id,
      credentialVersion: Number(resolved.row.credential_version),
    };
  }
  const anyConnection = await exec.one(
    `select 1 as ok from provider_connections where tenant_id = $1 limit 1`,
    [tenantId],
  );
  if (anyConnection) return undefined;
  const legacy = await exec.one<{
    provider: string;
    base_url: string | null;
    model: string | null;
    encrypted_api_key: string;
  }>(
    `select provider, base_url, model, encrypted_api_key
     from provider_credentials where tenant_id = $1`,
    [tenantId],
  );
  if (!legacy) return undefined;
  const catalogue = cataloguePreset(legacy.provider);
  const preset = resolveRuntimePreset(legacy.provider);
  if (!catalogue || !preset) return undefined;
  let apiKey: string;
  try {
    apiKey = decryptUiSecret(secret, legacy.encrypted_api_key);
  } catch {
    return undefined;
  }
  if (!catalogue.apiKeyOptional && !apiKey) return undefined;
  return {
    provider: catalogue.id,
    baseUrl: legacy.base_url || catalogue.defaultBaseUrl,
    model: legacy.model?.trim() ?? "",
    apiKey,
  };
}

export interface LegacyProviderSaveInput {
  provider: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

/**
 * Legacy PUT /v1/providers implementation. Updates only the legacy-managed
 * connection (never another connection) and rejects ambiguous writes when the
 * workspace default is managed through the new provider-connections API.
 */
export async function saveLegacyProviderCredential(
  db: Database,
  params: {
    tenantId: string;
    principalId?: string;
    secret: string;
    policy: ProviderEndpointPolicy;
    input: LegacyProviderSaveInput;
  },
): Promise<{
  provider: string;
  name: string;
  protocol: string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  updatedAt: Date;
}> {
  const { tenantId, input, secret, policy } = params;
  const presetId = input.provider.trim();
  const catalogue = cataloguePreset(presetId);
  const runtime = resolveRuntimePreset(presetId);
  if (!catalogue || !runtime) {
    throw new ProviderError("UNSUPPORTED_PROVIDER", `unsupported provider ${input.provider}`, {
      details: { fieldPath: "provider" },
    });
  }
  const baseUrl = normalizeBaseUrl(input.baseUrl, catalogue);
  const apiKeyInput = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const modelInput = typeof input.model === "string" ? input.model.trim() : "";
  return db.tx(async (client) => {
    const exec = executorForClient(client);
    const connections = await listProviderConnectionRows(exec, tenantId, { includeDisabled: true });
    const legacyConnection = connections.find((row) => row.legacy_managed);
    const binding = await getDefaultBindingRow(exec, tenantId);
    if (connections.length > 0 && !legacyConnection) {
      throw new ProviderError(
        "AMBIGUOUS_LEGACY_WRITE",
        "provider connections are managed through /v1/provider-connections on this server. Update provider settings from the new console instead of the legacy endpoint.",
        { details: { connections: connections.map((row) => ({ id: row.id, name: row.name })) } },
      );
    }
    if (legacyConnection && binding && binding.connection_id !== legacyConnection.id) {
      throw new ProviderError(
        "AMBIGUOUS_LEGACY_WRITE",
        "the workspace default is managed through /v1/provider-connections; the legacy endpoint will not overwrite it. Update the default in Settings → Model providers.",
        { details: { defaultConnectionId: binding.connection_id } },
      );
    }
    const existingLegacyRow = await exec.one<{ model: string | null; encrypted_api_key: string }>(
      `select model, encrypted_api_key from provider_credentials where tenant_id = $1`,
      [tenantId],
    );
    const nextModel =
      modelInput ||
      (binding?.connection_id === legacyConnection?.id ? binding?.model ?? "" : "") ||
      existingLegacyRow?.model?.trim() ||
      "";

    if (!legacyConnection) {
      // First legacy write on a workspace with no connections at all.
      const credential =
        apiKeyInput
          ? { mode: "apiKey" as const, apiKey: apiKeyInput }
          : { mode: "none" as const };
      if (credential.mode === "none" && !catalogue.apiKeyOptional) {
        throw new ProviderError("CREDENTIAL_REQUIRED", "apiKey is required");
      }
      await assertProviderEndpoint(baseUrl, policy);
      const name = normalizeConnectionName(
        catalogue.brandName.length <= 100 ? catalogue.brandName : "Default provider",
      );
      const conflict = await exec.one(
        `select id from provider_connections where tenant_id = $1 and lower(name) = lower($2)`,
        [tenantId, name],
      );
      if (conflict) {
        throw new ProviderError("AMBIGUOUS_LEGACY_WRITE", "a provider connection with that name already exists; use /v1/provider-connections");
      }
      const id = `pc_legacy_${randomBytes(8).toString("hex")}`;
      const encrypted =
        apiKeyInput ? encryptUiSecret(secret, apiKeyInput) : null;
      const row = await exec.one<ProviderConnectionRow>(
        `insert into provider_connections(
           id, tenant_id, name, preset_id, protocol, base_url, settings,
           encrypted_api_key, credential_version, status, legacy_managed,
           version, created_by_principal_id, updated_by_principal_id
         ) values ($1, $2, $3, $4, $5, $6, '{}'::jsonb, $7, 1, 'active', true, 1, $8, $8)
         returning *`,
        [id, tenantId, name, catalogue.id, catalogue.protocol, baseUrl, encrypted, params.principalId ?? null],
      );
      if (!row) throw new ProviderError("INVALID_PROVIDER_CONNECTION", "could not save provider");
      if (nextModel) {
        await exec.one(
          `insert into provider_default_bindings(tenant_id, connection_id, model, updated_by_principal_id)
           values ($1, $2, $3, $4)
           on conflict (tenant_id) do update
             set connection_id = excluded.connection_id, model = excluded.model, updated_at = now()
           returning *`,
          [tenantId, id, nextModel, params.principalId ?? null],
        );
      }
      if (encrypted) {
        await syncLegacyMirror(exec, tenantId, row, { encryptedApiKey: encrypted, model: nextModel || null });
      }
      return {
        provider: catalogue.id,
        name: catalogue.brandName,
        protocol: catalogue.protocol,
        baseUrl,
        model: nextModel,
        hasApiKey: Boolean(encrypted),
        updatedAt: new Date(row.updated_at),
      };
    }

    const currentBase = legacyConnection.base_url || cataloguePreset(legacyConnection.preset_id)?.defaultBaseUrl || "";
    const destinationChanged =
      legacyConnection.preset_id !== catalogue.id || currentBase !== baseUrl;
    const existingCatalogue = cataloguePreset(legacyConnection.preset_id);
    if (apiKeyInput) {
      // fresh credential
    } else if (destinationChanged) {
      if (!catalogue.apiKeyOptional) {
        throw new ProviderError(
          "CREDENTIAL_REQUIRED_FOR_DESTINATION_CHANGE",
          "apiKey is required when changing provider or endpoint",
          { details: { fieldPath: "apiKey" } },
        );
      }
    } else if (!existingCatalogue?.apiKeyOptional && !legacyConnection.encrypted_api_key) {
      throw new ProviderError("CREDENTIAL_REQUIRED", "apiKey is required");
    }
    if (!apiKeyInput && !legacyConnection.encrypted_api_key && !catalogue.apiKeyOptional) {
      throw new ProviderError("CREDENTIAL_REQUIRED", "apiKey is required");
    }
    await assertProviderEndpoint(baseUrl, policy);
    const encryptedApiKey = apiKeyInput
      ? encryptUiSecret(secret, apiKeyInput)
      : destinationChanged
        ? null
        : legacyConnection.encrypted_api_key;
    const credentialChanged = Boolean(apiKeyInput);
    const updated = await exec.one<ProviderConnectionRow>(
      `update provider_connections
       set name = $3,
           preset_id = $4,
           protocol = $5,
           base_url = $6,
           settings = '{}'::jsonb,
           encrypted_api_key = $7,
           secret_ref_id = null,
           credential_version = credential_version + $8,
           version = version + 1,
           updated_by_principal_id = $9,
           updated_at = now()
       where id = $1 and tenant_id = $2
       returning *`,
      [
        legacyConnection.id,
        tenantId,
        legacyConnection.name,
        catalogue.id,
        catalogue.protocol,
        baseUrl,
        encryptedApiKey,
        credentialChanged ? 1 : 0,
        params.principalId ?? null,
      ],
    );
    if (!updated) throw new ProviderError("INVALID_PROVIDER_CONNECTION", "could not save provider");
    if (nextModel) {
      await exec.one(
        `insert into provider_default_bindings(tenant_id, connection_id, model, updated_by_principal_id)
         values ($1, $2, $3, $4)
         on conflict (tenant_id) do update
           set connection_id = excluded.connection_id,
               model = excluded.model,
               updated_by_principal_id = excluded.updated_by_principal_id,
               updated_at = now()
         returning *`,
        [tenantId, updated.id, nextModel, params.principalId ?? null],
      );
    }
    if (encryptedApiKey) {
      await syncLegacyMirror(exec, tenantId, updated, { encryptedApiKey, model: nextModel || null });
    } else {
      await exec.query(`delete from provider_credentials where tenant_id = $1`, [tenantId]);
    }
    invalidateProviderModelCache(tenantId, updated.id);
    return {
      provider: catalogue.id,
      name: catalogue.brandName,
      protocol: catalogue.protocol,
      baseUrl,
      model: nextModel,
      hasApiKey: Boolean(encryptedApiKey),
      updatedAt: new Date(updated.updated_at),
    };
  });
}

export async function legacyMaskedProviderView(
  exec: Executor,
  tenantId: string,
): Promise<{
  provider: string;
  name: string;
  protocol: string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  updatedAt: Date;
} | null> {
  const binding = await getDefaultBindingRow(exec, tenantId);
  const connection = binding
    ? await getProviderConnectionRow(exec, tenantId, binding.connection_id)
    : await exec.one<ProviderConnectionRow>(
        `select * from provider_connections
         where tenant_id = $1 and legacy_managed = true
         order by created_at asc limit 1`,
        [tenantId],
      );
  if (connection) {
    const catalogue = cataloguePreset(connection.preset_id);
    const model = binding?.connection_id === connection.id ? binding.model : "";
    return {
      provider: connection.preset_id,
      name: catalogue?.brandName ?? connection.preset_id,
      protocol: catalogue?.protocol ?? connection.protocol,
      baseUrl: connection.base_url || catalogue?.defaultBaseUrl || "",
      model,
      hasApiKey: Boolean(connection.encrypted_api_key || connection.secret_ref_id),
      updatedAt: new Date(connection.updated_at),
    };
  }
  const anyConnection = await exec.one(
    `select 1 as ok from provider_connections where tenant_id = $1 limit 1`,
    [tenantId],
  );
  if (anyConnection) return null;
  const legacy = await exec.one<{
    provider: string;
    base_url: string | null;
    model: string | null;
    updated_at: Date;
  }>(
    `select provider, base_url, model, updated_at
     from provider_credentials where tenant_id = $1`,
    [tenantId],
  );
  if (!legacy) return null;
  const catalogue = cataloguePreset(legacy.provider);
  return {
    provider: legacy.provider,
    name: catalogue?.brandName ?? legacy.provider,
    protocol: catalogue?.protocol ?? "openai-chat",
    baseUrl: legacy.base_url || catalogue?.defaultBaseUrl || "",
    model: legacy.model || "",
    hasApiKey: true,
    updatedAt: legacy.updated_at,
  };
}
