import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PoolClient } from "pg";
import type { Database } from "../../db/src/db.js";
import { canonicalManifestJson } from "./applications.js";

export interface SecretReference {
  provider: string;
  reference: string;
}

export interface SecretResolverScope {
  projectId?: string | null;
  environmentId?: string | null;
}

export interface SecretResolverOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  scope?: SecretResolverScope;
}

export interface SecretProvider {
  resolve(reference: string, options: SecretResolverOptions): Promise<string>;
}

export type SecretResolverProvider = "vault" | "http";
export type SecretResolverStatus = "active" | "needs_test" | "disabled" | "revoked" | "unavailable";

export class SecretResolverError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(status: number, code: string, message: string);
  constructor(code: string, message: string, status?: number);
  constructor(arg1: number | string, arg2: string, arg3?: string | number) {
    let code: string;
    let message: string;
    let status: number | undefined;
    if (typeof arg1 === "number") {
      status = arg1;
      code = arg2;
      message = typeof arg3 === "string" ? arg3 : "";
    } else {
      code = arg1;
      message = arg2;
      status = typeof arg3 === "number" ? arg3 : undefined;
    }
    super(message);
    this.name = "SecretResolverError";
    this.code = code;
    this.status = status;
  }
}

export interface SecretResolverView {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  name: string;
  provider: SecretResolverProvider;
  baseUrl: string;
  config: Record<string, unknown>;
  authSecretRefId: string | null;
  hasAuthSecretRef: boolean;
  status: SecretResolverStatus;
  revision: number;
  lastTestedAt: string | null;
  lastErrorCode: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SecretResolverRevisionView {
  id: string;
  resolverId: string;
  tenantId: string;
  revision: number;
  provider: SecretResolverProvider;
  baseUrl: string;
  config: Record<string, unknown>;
  digest: string;
  createdByPrincipalId: string | null;
  createdAt: string;
}

export interface CreateSecretResolverInput {
  tenantId: string;
  principalId: string;
  name: string;
  provider: SecretResolverProvider;
  baseUrl: string;
  config?: Record<string, unknown> | null;
  authSecretRefId?: string | null;
  projectId?: string | null;
  environmentId?: string | null;
}

export interface SecretResolverPatch {
  name?: string;
  provider?: SecretResolverProvider;
  baseUrl?: string;
  config?: Record<string, unknown> | null;
  authSecretRefId?: string | null;
}

export interface UpdateSecretResolverInput {
  tenantId: string;
  id: string;
  expectedRevision: number;
  principalId: string;
  patch: SecretResolverPatch;
}

export interface RotateSecretResolverInput {
  tenantId: string;
  id: string;
  expectedRevision: number;
  principalId: string;
  patch: SecretResolverPatch;
}

export interface SetSecretResolverStatusInput {
  tenantId: string;
  id: string;
  status: "active" | "disabled" | "revoked";
  principalId?: string;
}

export interface TestSecretResolverInput {
  tenantId: string;
  id: string;
  reference?: string;
  principalId: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface TestSecretResolverResult {
  ok: boolean;
  status: SecretResolverStatus;
  latencyMs: number;
  expiresAt?: string;
}

export interface RollbackSecretResolverInput {
  tenantId: string;
  resolverId?: string;
  id?: string;
  revision: number;
  principalId: string;
  expectedRevision?: number;
}

const envProvider: SecretProvider = {
  async resolve(reference, options) {
    const value = (options.env ?? process.env)[reference];
    if (!value) throw new Error(`env secret ${reference} is not set`);
    return value;
  },
};

const fileProvider: SecretProvider = {
  async resolve(reference) {
    const value = (await readFile(reference, "utf8")).trim();
    if (!value) throw new Error(`file secret ${reference} is empty`);
    return value;
  },
};

const vaultProvider: SecretProvider = {
  async resolve(reference, options) {
    const env = options.env ?? process.env;
    const address = env.VAULT_ADDR;
    const token = env.VAULT_TOKEN;
    if (!address || !token) {
      throw new Error("VAULT_ADDR and VAULT_TOKEN are required for vault secrets");
    }
    const mount = env.VAULT_MOUNT ?? "secret";
    const version = env.VAULT_KV_VERSION ?? "2";
    const field = env.VAULT_FIELD ?? "value";
    const path = version === "2" ? `${mount}/data/${reference}` : `${mount}/${reference}`;
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchImpl(`${address.replace(/\/$/, "")}/v1/${path}`, {
      headers: { "x-vault-token": token },
    });
    if (!response.ok) {
      throw new Error(`vault secret ${reference} returned HTTP ${response.status}`);
    }
    const payload = (await response.json()) as {
      data?: { data?: Record<string, unknown>; [key: string]: unknown };
    };
    const values = (payload.data?.data ?? payload.data ?? {}) as Record<string, unknown>;
    const value = values[field];
    if (typeof value !== "string" || !value) {
      throw new Error(`vault secret ${reference} has no ${field} field`);
    }
    return value;
  },
};

/** Provider registry. Add a provider here to support a new secret backend. */
export const secretProviders: Record<string, SecretProvider> = {
  env: envProvider,
  file: fileProvider,
  vault: vaultProvider,
};

export async function resolveSecretReference(
  ref: SecretReference,
  options: SecretResolverOptions = {},
): Promise<string> {
  const provider = secretProviders[ref.provider];
  if (!provider) throw new Error(`unsupported secret provider ${ref.provider}`);
  return provider.resolve(ref.reference, options);
}

interface StoredSecretRefRow {
  id: string;
  tenant_id: string;
  provider: string;
  reference: string;
  resolver_id: string | null;
  project_id: string | null;
  environment_id: string | null;
}

interface SecretResolverRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  name: string;
  provider: string;
  base_url: string;
  config: unknown;
  auth_secret_ref_id: string | null;
  status: string;
  revision: number;
  last_tested_at: Date | string | null;
  last_error_code: string | null;
  created_by_principal_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SecretResolverRevisionRow {
  id: string;
  resolver_id: string;
  tenant_id: string;
  revision: number;
  provider: string;
  base_url: string;
  config: unknown;
  digest: string;
  created_by_principal_id: string | null;
  created_at: Date | string;
}

interface ExternalSecretResolution {
  value: string;
  expiresAt?: string;
}

type OneQueryDb = {
  one<T extends object>(text: string, values?: unknown[]): Promise<T | undefined>;
};

const DEFAULT_RESOLVER_TIMEOUT_MS = 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const direct = (error as { code?: unknown }).code;
  if (direct === "23505") return true;
  const cause = (error as { cause?: unknown }).cause;
  return isRecord(cause) && cause.code === "23505";
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" ? value : null;
}

function asConfigRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (isRecord(parsed)) return { ...parsed };
    } catch {
      return {};
    }
    return {};
  }
  return isRecord(value) ? { ...value } : {};
}

function invalidResolver(message: string, status = 400, code = "INVALID_SECRET_RESOLVER"): never {
  throw new SecretResolverError(status, code, message);
}

function validateResolverName(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) invalidResolver("name is required");
  return value.trim();
}

function validateResolverProvider(value: unknown): SecretResolverProvider {
  if (value !== "vault" && value !== "http") {
    invalidResolver("provider must be vault or http");
  }
  return value;
}

function validateResolverBaseUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    invalidResolver("baseUrl is required");
  }
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    invalidResolver("baseUrl must be a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    invalidResolver("baseUrl must use http or https");
  }
  return trimmed;
}

function validateResolverConfig(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) invalidResolver("config must be an object");
  return { ...value };
}

function validateOptionalScopeValue(value: unknown, fieldPath: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") invalidResolver(`${fieldPath} must be a string`);
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function sanitizeResolverStatus(value: unknown): SecretResolverStatus {
  switch (value) {
    case "active":
    case "needs_test":
    case "disabled":
    case "revoked":
    case "unavailable":
      return value;
    default:
      return "unavailable";
  }
}

function serializeResolver(row: SecretResolverRow): SecretResolverView {
  const provider: SecretResolverProvider = row.provider === "vault" ? "vault" : "http";
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    provider,
    baseUrl: row.base_url,
    config: asConfigRecord(row.config),
    authSecretRefId: row.auth_secret_ref_id ?? null,
    hasAuthSecretRef:
      typeof row.auth_secret_ref_id === "string" && row.auth_secret_ref_id.length > 0,
    status: sanitizeResolverStatus(row.status),
    revision: Number(row.revision),
    lastTestedAt: iso(row.last_tested_at),
    lastErrorCode: row.last_error_code ?? null,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: iso(row.created_at) ?? "",
    updatedAt: iso(row.updated_at) ?? "",
  };
}

function serializeResolverRevision(row: SecretResolverRevisionRow): SecretResolverRevisionView {
  const provider: SecretResolverProvider = row.provider === "vault" ? "vault" : "http";
  return {
    id: row.id,
    resolverId: row.resolver_id,
    tenantId: row.tenant_id,
    revision: Number(row.revision),
    provider,
    baseUrl: row.base_url,
    config: asConfigRecord(row.config),
    digest: row.digest,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: iso(row.created_at) ?? "",
  };
}

function resolverRevisionDigest(
  provider: string,
  baseUrl: string,
  config: Record<string, unknown>,
): string {
  return createHash("sha256")
    .update(canonicalManifestJson({ provider, baseUrl, config }))
    .digest("hex");
}

async function insertResolverRevision(
  client: PoolClient,
  input: {
    resolverId: string;
    tenantId: string;
    revision: number;
    provider: string;
    baseUrl: string;
    config: Record<string, unknown>;
    principalId: string;
  },
): Promise<void> {
  await client.query(
    `insert into secret_resolver_revisions(
       id, resolver_id, tenant_id, revision, provider, base_url, config, digest,
       created_by_principal_id
     ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
    [
      randomUUID(),
      input.resolverId,
      input.tenantId,
      input.revision,
      input.provider,
      input.baseUrl,
      JSON.stringify(input.config),
      resolverRevisionDigest(input.provider, input.baseUrl, input.config),
      input.principalId,
    ],
  );
}

async function validateAuthSecretRef(
  db: OneQueryDb,
  tenantId: string,
  authSecretRefId: string,
): Promise<void> {
  const ref = await db.one<{ provider: string; resolver_id: string | null }>(
    `select provider, resolver_id from secret_refs where id = $1 and tenant_id = $2`,
    [authSecretRefId, tenantId],
  );
  if (!ref) {
    invalidResolver("authSecretRefId does not reference a secret ref in this tenant");
  }
  if (ref.resolver_id || (ref.provider !== "env" && ref.provider !== "file")) {
    invalidResolver("authSecretRefId must reference an env or file secret ref (no recursion)");
  }
}

function parseTimestamp(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isNaN(time) ? undefined : time;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const time = Date.parse(trimmed);
    return Number.isNaN(time) ? undefined : time;
  }
  return undefined;
}

function checkExpiry(candidates: readonly unknown[]): { expiresAt?: string } {
  let expiresAt: number | undefined;
  for (const candidate of candidates) {
    const parsed = parseTimestamp(candidate);
    if (parsed !== undefined) {
      expiresAt = parsed;
      break;
    }
  }
  if (expiresAt === undefined) return {};
  if (expiresAt <= Date.now()) {
    throw new SecretResolverError(410, "SECRET_EXPIRED", "resolved secret has expired");
  }
  return { expiresAt: new Date(expiresAt).toISOString() };
}

async function fetchExternal(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number | undefined,
): Promise<Response> {
  const controller = new AbortController();
  const effective =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_RESOLVER_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), effective);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveAuthSecretValue(
  db: OneQueryDb,
  tenantId: string,
  authSecretRefId: string,
  options: SecretResolverOptions,
): Promise<string> {
  const authRef = await db.one<{
    provider: string;
    reference: string;
    resolver_id: string | null;
  }>(
    `select provider, reference, resolver_id from secret_refs where id = $1 and tenant_id = $2`,
    [authSecretRefId, tenantId],
  );
  if (!authRef) {
    throw new SecretResolverError(
      503,
      "SECRET_RESOLVER_UNAVAILABLE",
      "secret resolver auth secret ref is missing",
    );
  }
  if (authRef.resolver_id || (authRef.provider !== "env" && authRef.provider !== "file")) {
    throw new SecretResolverError(
      503,
      "SECRET_RESOLVER_UNAVAILABLE",
      "secret resolver auth secret ref must use env or file",
    );
  }
  try {
    return await resolveSecretReference(
      { provider: authRef.provider, reference: authRef.reference },
      { env: options.env, fetchImpl: options.fetchImpl },
    );
  } catch {
    throw new SecretResolverError(
      503,
      "SECRET_RESOLVER_UNAVAILABLE",
      "secret resolver auth secret could not be resolved",
    );
  }
}

async function resolveExternalSecret(
  db: OneQueryDb,
  tenantId: string,
  resolver: SecretResolverRow,
  reference: string,
  options: SecretResolverOptions,
): Promise<ExternalSecretResolution> {
  const provider = resolver.provider;
  if (provider !== "http" && provider !== "vault") {
    throw new SecretResolverError(
      503,
      "SECRET_RESOLVER_UNAVAILABLE",
      "secret resolver provider is not supported",
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = resolver.base_url.replace(/\/+$/, "");
  const authValue = resolver.auth_secret_ref_id
    ? await resolveAuthSecretValue(db, tenantId, resolver.auth_secret_ref_id, options)
    : undefined;
  const config = asConfigRecord(resolver.config);

  if (provider === "http") {
    const url = `${baseUrl}/${encodeURIComponent(reference)}`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (authValue) headers.authorization = `Bearer ${authValue}`;
    let response: Response;
    try {
      response = await fetchExternal(fetchImpl, url, { method: "GET", headers }, options.timeoutMs);
    } catch {
      throw new SecretResolverError(
        503,
        "SECRET_RESOLVER_UNAVAILABLE",
        "external HTTP secret resolver is unavailable",
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new SecretResolverError(
        503,
        "SECRET_RESOLVER_UNAVAILABLE",
        `external HTTP secret resolver returned HTTP ${response.status}`,
      );
    }
    let payload: unknown;
    try {
      payload = (await response.json()) as unknown;
    } catch {
      throw new SecretResolverError(
        503,
        "SECRET_RESOLVER_UNAVAILABLE",
        "external HTTP secret resolver returned invalid JSON",
      );
    }
    if (!isRecord(payload) || typeof payload.value !== "string" || !payload.value) {
      throw new SecretResolverError(
        503,
        "SECRET_RESOLVER_UNAVAILABLE",
        "external HTTP secret resolver returned no value",
      );
    }
    const expiry = checkExpiry([payload.expiresAt]);
    return { value: payload.value, ...expiry };
  }

  const mount =
    typeof config.mount === "string" && config.mount.trim()
      ? config.mount.trim().replace(/^\/+|\/+$/g, "")
      : "secret";
  const versionValue = config.kvVersion ?? config.kv_version ?? config.version ?? "2";
  const version = String(versionValue);
  const field =
    typeof config.field === "string" && config.field.trim() ? config.field.trim() : "value";
  const cleanReference = reference.replace(/^\/+/, "");
  const path =
    version === "2" ? `${mount}/data/${cleanReference}` : `${mount}/${cleanReference}`;
  const url = `${baseUrl}/v1/${path}`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (authValue) headers["x-vault-token"] = authValue;
  let response: Response;
  try {
    response = await fetchExternal(fetchImpl, url, { method: "GET", headers }, options.timeoutMs);
  } catch {
    throw new SecretResolverError(
      503,
      "SECRET_RESOLVER_UNAVAILABLE",
      "external Vault secret resolver is unavailable",
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new SecretResolverError(
      503,
      "SECRET_RESOLVER_UNAVAILABLE",
      `external Vault secret resolver returned HTTP ${response.status}`,
    );
  }
  let payload: unknown;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    throw new SecretResolverError(
      503,
      "SECRET_RESOLVER_UNAVAILABLE",
      "external Vault secret resolver returned invalid JSON",
    );
  }
  if (!isRecord(payload)) {
    throw new SecretResolverError(
      503,
      "SECRET_RESOLVER_UNAVAILABLE",
      "external Vault secret resolver returned invalid JSON",
    );
  }
  const data = isRecord(payload.data) ? payload.data : undefined;
  const values = data && isRecord(data.data) ? data.data : data;
  if (!values) {
    throw new SecretResolverError(
      503,
      "SECRET_RESOLVER_UNAVAILABLE",
      "external Vault secret resolver returned no data",
    );
  }
  const value = values[field];
  if (typeof value !== "string" || !value) {
    throw new SecretResolverError(
      503,
      "SECRET_RESOLVER_UNAVAILABLE",
      `external Vault secret resolver has no ${field} field`,
    );
  }
  const metadata = isRecord(payload.metadata) ? payload.metadata : undefined;
  const dataMetadata = data && isRecord(data.metadata) ? data.metadata : undefined;
  const expiry = checkExpiry([
    metadata?.expiresAt,
    dataMetadata?.expiresAt,
    payload.expiresAt,
  ]);
  return { value, ...expiry };
}

/**
 * Resolve a stored `secret_refs` row in the caller's tenant scope.
 * Values are only read here, at execution time; CRUD responses return the
 * provider/reference pair, never the value.
 */
export async function resolveStoredSecret(
  db: OneQueryDb,
  tenantId: string,
  secretRef: string,
  options: SecretResolverOptions = {},
): Promise<string> {
  const ref = await db.one<StoredSecretRefRow>(
    `select id, tenant_id, provider, reference, resolver_id, project_id, environment_id
     from secret_refs where id = $1 and tenant_id = $2`,
    [secretRef, tenantId],
  );
  if (!ref) throw new Error(`Unknown secret ref ${secretRef}`);
  if (!ref.resolver_id) {
    return resolveSecretReference({ provider: ref.provider, reference: ref.reference }, options);
  }

  const resolver = await db.one<SecretResolverRow>(
    `select * from secret_resolvers where id = $1 and tenant_id = $2`,
    [ref.resolver_id, tenantId],
  );
  if (!resolver) {
    throw new SecretResolverError(
      503,
      "SECRET_RESOLVER_UNAVAILABLE",
      "secret resolver was not found",
    );
  }
  if (resolver.status === "revoked") {
    throw new SecretResolverError(
      409,
      "SECRET_RESOLVER_REVOKED",
      "secret resolver has been revoked",
    );
  }
  if (resolver.status === "disabled") {
    throw new SecretResolverError(
      409,
      "SECRET_RESOLVER_DISABLED",
      "secret resolver is disabled",
    );
  }
  if (resolver.status !== "active") {
    throw new SecretResolverError(
      503,
      "SECRET_RESOLVER_UNAVAILABLE",
      `secret resolver is not active (${resolver.status})`,
    );
  }

  if (options.scope) {
    const scopeProject = options.scope.projectId ?? null;
    const scopeEnvironment = options.scope.environmentId ?? null;
    if (
      (resolver.project_id ?? null) !== scopeProject ||
      (resolver.environment_id ?? null) !== scopeEnvironment
    ) {
      throw new SecretResolverError(
        403,
        "SECRET_SCOPE_DENIED",
        "secret resolver scope does not match the requested scope",
      );
    }
    if (ref.project_id && ref.project_id !== scopeProject) {
      throw new SecretResolverError(
        403,
        "SECRET_SCOPE_DENIED",
        "secret ref project scope does not match the requested scope",
      );
    }
    if (ref.environment_id && ref.environment_id !== scopeEnvironment) {
      throw new SecretResolverError(
        403,
        "SECRET_SCOPE_DENIED",
        "secret ref environment scope does not match the requested scope",
      );
    }
  }

  const resolved = await resolveExternalSecret(db, tenantId, resolver, ref.reference, options);
  return resolved.value;
}

export async function createSecretResolver(
  db: Database,
  input: CreateSecretResolverInput,
): Promise<SecretResolverView> {
  const tenantId = validateResolverName(input.tenantId);
  const principalId = validateResolverName(input.principalId);
  const name = validateResolverName(input.name);
  const provider = validateResolverProvider(input.provider);
  const baseUrl = validateResolverBaseUrl(input.baseUrl);
  const config = validateResolverConfig(input.config);
  const projectId = validateOptionalScopeValue(input.projectId, "projectId");
  const environmentId = validateOptionalScopeValue(input.environmentId, "environmentId");
  let authSecretRefId: string | null = null;
  if (input.authSecretRefId !== undefined && input.authSecretRefId !== null) {
    if (typeof input.authSecretRefId !== "string" || !input.authSecretRefId.trim()) {
      invalidResolver("authSecretRefId must be a non-empty string");
    }
    authSecretRefId = input.authSecretRefId.trim();
    await validateAuthSecretRef(db, tenantId, authSecretRefId);
  }

  try {
    return await db.tx(async (client) => {
      const id = randomUUID();
      const inserted = await client.query<SecretResolverRow>(
        `insert into secret_resolvers(
           id, tenant_id, project_id, environment_id, name, provider, base_url,
           config, auth_secret_ref_id, status, revision, created_by_principal_id
         ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'active', 1, $10)
         returning *`,
        [
          id,
          tenantId,
          projectId,
          environmentId,
          name,
          provider,
          baseUrl,
          JSON.stringify(config),
          authSecretRefId,
          principalId,
        ],
      );
      const row = inserted.rows[0];
      if (!row) {
        throw new SecretResolverError(500, "SECRET_RESOLVER_CREATE_FAILED", "secret resolver was not created");
      }
      await insertResolverRevision(client, {
        resolverId: id,
        tenantId,
        revision: 1,
        provider,
        baseUrl,
        config,
        principalId,
      });
      return serializeResolver(row);
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SecretResolverError(
        409,
        "SECRET_RESOLVER_NAME_CONFLICT",
        `secret resolver "${name}" already exists in this workspace`,
      );
    }
    throw error;
  }
}

export async function listSecretResolvers(
  db: Database,
  tenantId: string,
  options: {
    projectId?: string | null;
    environmentId?: string | null;
    status?: string;
  } = {},
): Promise<SecretResolverView[]> {
  const params: unknown[] = [tenantId];
  const conditions = [`tenant_id = $1`];
  if (options.projectId !== undefined) {
    params.push(options.projectId);
    conditions.push(`project_id is not distinct from $${params.length}`);
  }
  if (options.environmentId !== undefined) {
    params.push(options.environmentId);
    conditions.push(`environment_id is not distinct from $${params.length}`);
  }
  if (options.status !== undefined) {
    params.push(options.status);
    conditions.push(`status = $${params.length}`);
  }
  const rows = await db.query<SecretResolverRow>(
    `select * from secret_resolvers where ${conditions.join(" and ")} order by name asc, id asc`,
    params,
  );
  return rows.map(serializeResolver);
}

export async function getSecretResolver(
  db: Database,
  tenantId: string,
  id: string,
): Promise<SecretResolverView | undefined> {
  const row = await db.one<SecretResolverRow>(
    `select * from secret_resolvers where id = $1 and tenant_id = $2`,
    [id, tenantId],
  );
  return row ? serializeResolver(row) : undefined;
}

async function updateSecretResolverRecord(
  db: Database,
  input: UpdateSecretResolverInput | RotateSecretResolverInput,
): Promise<SecretResolverView> {
  const tenantId = validateResolverName(input.tenantId);
  const id = validateResolverName(input.id);
  const principalId = validateResolverName(input.principalId);
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    invalidResolver("expectedRevision must be a positive integer");
  }
  if (!isRecord(input.patch)) invalidResolver("patch is required");
  const patch = input.patch;

  const validated: {
    name?: string;
    provider?: SecretResolverProvider;
    baseUrl?: string;
    config?: Record<string, unknown>;
    authSecretRefId?: string | null;
  } = {};
  if (patch.name !== undefined) validated.name = validateResolverName(patch.name);
  if (patch.provider !== undefined) validated.provider = validateResolverProvider(patch.provider);
  if (patch.baseUrl !== undefined) validated.baseUrl = validateResolverBaseUrl(patch.baseUrl);
  if (patch.config !== undefined) validated.config = validateResolverConfig(patch.config);
  if (patch.authSecretRefId !== undefined) {
    if (patch.authSecretRefId === null) {
      validated.authSecretRefId = null;
    } else {
      if (typeof patch.authSecretRefId !== "string" || !patch.authSecretRefId.trim()) {
        invalidResolver("authSecretRefId must be a non-empty string");
      }
      const trimmed = patch.authSecretRefId.trim();
      await validateAuthSecretRef(db, tenantId, trimmed);
      validated.authSecretRefId = trimmed;
    }
  }

  try {
    return await db.tx(async (client) => {
      const existingRes = await client.query<SecretResolverRow>(
        `select * from secret_resolvers where id = $1 and tenant_id = $2 for update`,
        [id, tenantId],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new SecretResolverError(404, "SECRET_RESOLVER_NOT_FOUND", "secret resolver not found");
      }
      if (existing.status === "revoked") {
        throw new SecretResolverError(
          409,
          "SECRET_RESOLVER_REVOKED",
          "revoked secret resolver is terminal and cannot be changed",
        );
      }
      if (Number(existing.revision) !== input.expectedRevision) {
        throw new SecretResolverError(
          409,
          "SECRET_RESOLVER_REVISION_CONFLICT",
          "secret resolver revision changed; reload and retry",
        );
      }
      const name = validated.name ?? existing.name;
      const provider = validated.provider ?? (existing.provider === "vault" ? "vault" : "http");
      const baseUrl = validated.baseUrl ?? existing.base_url;
      const config = validated.config ?? asConfigRecord(existing.config);
      const authSecretRefId =
        validated.authSecretRefId !== undefined
          ? validated.authSecretRefId
          : existing.auth_secret_ref_id;
      const updatedRes = await client.query<SecretResolverRow>(
        `update secret_resolvers
         set name = $3, provider = $4, base_url = $5, config = $6::jsonb,
             auth_secret_ref_id = $7, revision = revision + 1, updated_at = now()
         where id = $1 and tenant_id = $2 and revision = $8
         returning *`,
        [
          id,
          tenantId,
          name,
          provider,
          baseUrl,
          JSON.stringify(config),
          authSecretRefId,
          input.expectedRevision,
        ],
      );
      const updated = updatedRes.rows[0];
      if (!updated) {
        throw new SecretResolverError(
          409,
          "SECRET_RESOLVER_REVISION_CONFLICT",
          "secret resolver revision changed; reload and retry",
        );
      }
      await insertResolverRevision(client, {
        resolverId: id,
        tenantId,
        revision: Number(updated.revision),
        provider,
        baseUrl,
        config,
        principalId,
      });
      return serializeResolver(updated);
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SecretResolverError(
        409,
        "SECRET_RESOLVER_NAME_CONFLICT",
        "secret resolver name already exists in this workspace",
      );
    }
    throw error;
  }
}

export async function updateSecretResolver(
  db: Database,
  input: UpdateSecretResolverInput,
): Promise<SecretResolverView> {
  return updateSecretResolverRecord(db, input);
}

export async function rotateSecretResolver(
  db: Database,
  input: RotateSecretResolverInput,
): Promise<SecretResolverView> {
  return updateSecretResolverRecord(db, input);
}

export async function testSecretResolver(
  db: Database,
  input: TestSecretResolverInput,
): Promise<TestSecretResolverResult> {
  const tenantId = validateResolverName(input.tenantId);
  const id = validateResolverName(input.id);
  const resolver = await db.one<SecretResolverRow>(
    `select * from secret_resolvers where id = $1 and tenant_id = $2`,
    [id, tenantId],
  );
  if (!resolver) {
    throw new SecretResolverError(404, "SECRET_RESOLVER_NOT_FOUND", "secret resolver not found");
  }
  if (resolver.status === "revoked") {
    throw new SecretResolverError(409, "SECRET_RESOLVER_REVOKED", "secret resolver has been revoked");
  }
  if (resolver.status === "disabled") {
    throw new SecretResolverError(409, "SECRET_RESOLVER_DISABLED", "secret resolver is disabled");
  }
  const config = asConfigRecord(resolver.config);
  const configuredReference =
    typeof config.testReference === "string" && config.testReference.trim()
      ? config.testReference.trim()
      : undefined;
  const reference =
    typeof input.reference === "string" && input.reference.trim()
      ? input.reference.trim()
      : configuredReference;
  if (!reference) {
    throw new SecretResolverError(
      400,
      "INVALID_SECRET_RESOLVER",
      "reference or config.testReference is required to test a secret resolver",
    );
  }

  const started = Date.now();
  try {
    const resolved = await resolveExternalSecret(db, tenantId, resolver, reference, {
      fetchImpl: input.fetchImpl,
      timeoutMs: input.timeoutMs,
      env: input.env,
    });
    await db.query(
      `update secret_resolvers
       set status = 'active', last_tested_at = now(), last_error_code = null, updated_at = now()
       where id = $1 and tenant_id = $2 and status in ('active', 'needs_test', 'unavailable')`,
      [id, tenantId],
    );
    const latencyMs = Math.max(0, Date.now() - started);
    return {
      ok: true,
      status: "active",
      latencyMs,
      ...(resolved.expiresAt ? { expiresAt: resolved.expiresAt } : {}),
    };
  } catch (error) {
    const resolverError =
      error instanceof SecretResolverError
        ? error
        : new SecretResolverError(
            503,
            "SECRET_RESOLVER_UNAVAILABLE",
            "secret resolver test failed",
          );
    const failureStatus: SecretResolverStatus =
      resolverError.code === "SECRET_EXPIRED" ? "needs_test" : "unavailable";
    await db.query(
      `update secret_resolvers
       set status = $3, last_tested_at = now(), last_error_code = $4, updated_at = now()
       where id = $1 and tenant_id = $2 and status in ('active', 'needs_test', 'unavailable')`,
      [id, tenantId, failureStatus, resolverError.code],
    );
    return {
      ok: false,
      status: failureStatus,
      latencyMs: Math.max(0, Date.now() - started),
    };
  }
}

export async function setSecretResolverStatus(
  db: Database,
  input: SetSecretResolverStatusInput,
): Promise<SecretResolverView> {
  const tenantId = validateResolverName(input.tenantId);
  const id = validateResolverName(input.id);
  if (input.status !== "active" && input.status !== "disabled" && input.status !== "revoked") {
    invalidResolver("status must be active, disabled, or revoked");
  }
  const existing = await db.one<SecretResolverRow>(
    `select * from secret_resolvers where id = $1 and tenant_id = $2`,
    [id, tenantId],
  );
  if (!existing) {
    throw new SecretResolverError(404, "SECRET_RESOLVER_NOT_FOUND", "secret resolver not found");
  }
  if (existing.status === "revoked") {
    if (input.status === "revoked") return serializeResolver(existing);
    throw new SecretResolverError(
      409,
      "SECRET_RESOLVER_REVOKED",
      "revoked secret resolver is terminal and cannot be reactivated",
    );
  }
  const updated = await db.one<SecretResolverRow>(
    `update secret_resolvers
     set status = $3, updated_at = now()
     where id = $1 and tenant_id = $2 and status <> 'revoked'
     returning *`,
    [id, tenantId, input.status],
  );
  if (!updated) {
    throw new SecretResolverError(
      409,
      "SECRET_RESOLVER_REVOKED",
      "revoked secret resolver is terminal and cannot be reactivated",
    );
  }
  return serializeResolver(updated);
}

export async function listSecretResolverRevisions(
  db: Database,
  tenantId: string,
  resolverId: string,
): Promise<SecretResolverRevisionView[]> {
  const rows = await db.query<SecretResolverRevisionRow>(
    `select * from secret_resolver_revisions
     where tenant_id = $1 and resolver_id = $2
     order by revision asc`,
    [tenantId, resolverId],
  );
  return rows.map(serializeResolverRevision);
}

export async function rollbackSecretResolver(
  db: Database,
  input: RollbackSecretResolverInput,
): Promise<SecretResolverView> {
  const tenantId = validateResolverName(input.tenantId);
  const principalId = validateResolverName(input.principalId);
  const resolverId = validateResolverName(input.resolverId ?? input.id);
  if (!Number.isInteger(input.revision) || input.revision < 1) {
    invalidResolver("revision must be a positive integer");
  }
  if (
    input.expectedRevision !== undefined &&
    (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1)
  ) {
    invalidResolver("expectedRevision must be a positive integer");
  }

  return db.tx(async (client) => {
    const existingRes = await client.query<SecretResolverRow>(
      `select * from secret_resolvers where id = $1 and tenant_id = $2 for update`,
      [resolverId, tenantId],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new SecretResolverError(404, "SECRET_RESOLVER_NOT_FOUND", "secret resolver not found");
    }
    if (existing.status === "revoked") {
      throw new SecretResolverError(
        409,
        "SECRET_RESOLVER_REVOKED",
        "revoked secret resolver is terminal and cannot be rolled back",
      );
    }
    if (
      input.expectedRevision !== undefined &&
      Number(existing.revision) !== input.expectedRevision
    ) {
      throw new SecretResolverError(
        409,
        "SECRET_RESOLVER_REVISION_CONFLICT",
        "secret resolver revision changed; reload and retry",
      );
    }
    const revisionRes = await client.query<SecretResolverRevisionRow>(
      `select * from secret_resolver_revisions
       where resolver_id = $1 and tenant_id = $2 and revision = $3`,
      [resolverId, tenantId, input.revision],
    );
    const revisionRow = revisionRes.rows[0];
    if (!revisionRow) {
      throw new SecretResolverError(
        404,
        "SECRET_RESOLVER_REVISION_NOT_FOUND",
        "secret resolver revision not found",
      );
    }
    const provider = validateResolverProvider(revisionRow.provider);
    const baseUrl = validateResolverBaseUrl(revisionRow.base_url);
    const config = validateResolverConfig(revisionRow.config);
    const updatedRes = await client.query<SecretResolverRow>(
      `update secret_resolvers
       set provider = $3, base_url = $4, config = $5::jsonb,
           revision = revision + 1, updated_at = now()
       where id = $1 and tenant_id = $2 and revision = $6
       returning *`,
      [
        resolverId,
        tenantId,
        provider,
        baseUrl,
        JSON.stringify(config),
        Number(existing.revision),
      ],
    );
    const updated = updatedRes.rows[0];
    if (!updated) {
      throw new SecretResolverError(
        409,
        "SECRET_RESOLVER_REVISION_CONFLICT",
        "secret resolver revision changed; reload and retry",
      );
    }
    await insertResolverRevision(client, {
      resolverId,
      tenantId,
      revision: Number(updated.revision),
      provider,
      baseUrl,
      config,
      principalId,
    });
    return serializeResolver(updated);
  });
}
