import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import {
  type MemoryBindingCategoryRef,
  type MemoryBindingLimits,
  type MemoryDurability,
  type MemoryEmbeddingConfig,
  type MemoryMode,
  type MemoryStoreKind,
} from "../../../contracts/src/types.js";
import { canonicalManifestJson } from "../applications.js";

export const MEMORY_MODES: readonly MemoryMode[] = ["exact", "lexical", "semantic", "hybrid"];
export const MEMORY_STORE_KINDS: readonly MemoryStoreKind[] = [
  "in-memory",
  "sqlite",
  "postgres",
  "pgvector",
];
export const MEMORY_DURABILITIES: readonly MemoryDurability[] = ["none", "file", "database"];

export interface MemoryScopeInput {
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
}

export interface RegisterMemoryStoreInput {
  name: string;
  kind: MemoryStoreKind;
  modes?: readonly MemoryMode[];
  durability?: MemoryDurability;
  embedding?: MemoryEmbeddingConfig;
  secretRef?: string;
}

export interface MemoryStoreView {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  name: string;
  kind: MemoryStoreKind;
  modes: MemoryMode[];
  durability: MemoryDurability;
  embedding: MemoryEmbeddingConfig | null;
  secretRef: string | null;
  status: "active" | "disabled";
  revision: number;
  createdByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublishMemoryCategoryInput {
  categoryId: string;
  version: number;
  schema: Record<string, unknown>;
  subjects: readonly string[];
  keys: Record<string, unknown>;
  retentionDays: number;
  recall: { maxEntries: number; maxTokens: number };
  searchableFields?: Record<string, unknown>;
}

export interface MemoryCategoryVersionView extends PublishMemoryCategoryInput {
  id: string;
  tenantId: string;
  digest: string;
  status: "published" | "archived";
  createdByPrincipalId: string | null;
  createdAt: string;
}

export interface MemoryBindingInput {
  name: string;
  storeId: string;
  categories: readonly MemoryBindingCategoryRef[];
  allowedModes?: readonly MemoryMode[];
  defaultMode?: MemoryMode;
  outage?: "fail" | "omit";
  required?: boolean;
  allowRemoteQueryText?: boolean;
  limits?: MemoryBindingLimits;
}

export interface MemoryBindingView extends MemoryBindingInput {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  allowedModes: MemoryMode[];
  defaultMode: MemoryMode;
  outage: "fail" | "omit";
  required: boolean;
  allowRemoteQueryText: boolean;
  limits: MemoryBindingLimits;
  status: "active" | "archived";
  revision: number;
  createdByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryCheck {
  name: string;
  status: "ok" | "failed";
  code?: string;
}

export interface MemoryStoreHealth {
  storeId: string;
  name: string;
  kind: MemoryStoreKind;
  durability: MemoryDurability;
  modes: MemoryMode[];
  indexReady: boolean;
  status: "ready" | "misconfigured" | "disabled";
  secretReference: { configured: boolean; available: boolean; resolverStatus?: string };
  embedding: {
    configured: boolean;
    provider?: string;
    model?: string;
    modelVersion?: string;
    dimensions?: number;
    remote?: boolean;
    secretReferenceConfigured: boolean;
  };
  checks: MemoryCheck[];
  blockers: Array<{ code: string; message: string }>;
}

export interface MemoryBindingBlocker {
  path: string;
  code: string;
  message: string;
  remedy: string;
}

export interface MemoryBindingPreview {
  ready: boolean;
  blockers: MemoryBindingBlocker[];
  warnings: MemoryBindingBlocker[];
  store?: MemoryStoreHealth & { id: string };
  categories: Array<{
    categoryId: string;
    version: number;
    digest: string;
    subjects: string[];
  }>;
  effective: {
    modes: MemoryMode[];
    defaultMode: MemoryMode;
    outage: "fail" | "omit";
    required: boolean;
    limits: MemoryBindingLimits;
    remoteQueryTextAllowed: boolean;
  };
}

export class MemoryControlPlaneError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "MemoryControlPlaneError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value === value.trim();
}

function invalid(message: string, fieldPath?: string, details?: Record<string, unknown>): never {
  throw new MemoryControlPlaneError(400, "MEMORY_VALIDATION_ERROR", message, {
    ...(fieldPath ? { fieldPath } : {}),
    ...(details ?? {}),
  });
}

function rejectRawCredentialFields(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectRawCredentialFields(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (/^(apiKey|api_key|password|token|secret|connectionString|credentials)$/i.test(key)) {
      invalid("raw credentials are not allowed; use a logical secretRef", `${path}.${key}`);
    }
    rejectRawCredentialFields(child, `${path}.${key}`);
  }
}

function normalizeModes(value: unknown, path: string): MemoryMode[] {
  if (value === undefined) return ["exact", "lexical"];
  if (!Array.isArray(value) || value.length === 0) {
    invalid("modes must be a non-empty array", path);
  }
  const out: MemoryMode[] = [];
  for (const [index, mode] of value.entries()) {
    if (!MEMORY_MODES.includes(mode as MemoryMode)) {
      invalid(`unsupported memory mode "${String(mode)}"`, `${path}[${index}]`);
    }
    if (!out.includes(mode as MemoryMode)) out.push(mode as MemoryMode);
  }
  return out;
}

function defaultDurability(kind: MemoryStoreKind): MemoryDurability {
  if (kind === "in-memory") return "none";
  if (kind === "sqlite") return "file";
  return "database";
}

function normalizeEmbedding(value: unknown): MemoryEmbeddingConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) invalid("embedding must be an object", "embedding");
  if (value.enabled === false) return undefined;
  if (!nonBlank(value.provider)) invalid("embedding.provider is required", "embedding.provider");
  if (!nonBlank(value.model)) invalid("embedding.model is required", "embedding.model");
  if (!nonBlank(value.modelVersion)) {
    invalid("embedding.modelVersion is required", "embedding.modelVersion");
  }
  if (
    typeof value.dimensions !== "number" ||
    !Number.isSafeInteger(value.dimensions) ||
    value.dimensions < 1
  ) {
    invalid("embedding.dimensions must be a positive integer", "embedding.dimensions");
  }
  if (typeof value.remote !== "boolean") {
    invalid("embedding.remote must be a boolean", "embedding.remote");
  }
  if (value.secretRef !== undefined && !nonBlank(value.secretRef)) {
    invalid("embedding.secretRef must be a non-blank string", "embedding.secretRef");
  }
  return {
    provider: value.provider,
    model: value.model,
    modelVersion: value.modelVersion,
    dimensions: value.dimensions,
    remote: value.remote,
    ...(value.secretRef !== undefined ? { secretRef: value.secretRef as string } : {}),
  };
}

function normalizeStoreInput(raw: unknown): RegisterMemoryStoreInput {
  if (!isRecord(raw)) invalid("store body must be an object");
  rejectRawCredentialFields(raw, "store");
  for (const key of Object.keys(raw)) {
    if (!["name", "kind", "modes", "durability", "embedding", "secretRef"].includes(key)) {
      invalid(`unknown store field "${key}"`, key);
    }
  }
  if (!nonBlank(raw.name)) invalid("name is required", "name");
  if (!MEMORY_STORE_KINDS.includes(raw.kind as MemoryStoreKind)) {
    invalid("kind must be in-memory, sqlite, postgres or pgvector", "kind");
  }
  const kind = raw.kind as MemoryStoreKind;
  const modes = normalizeModes(raw.modes, "modes");
  if (kind !== "pgvector" && modes.some((mode) => mode === "semantic" || mode === "hybrid")) {
    invalid("semantic and hybrid modes require a pgvector store", "modes");
  }
  const durability = raw.durability ?? defaultDurability(kind);
  if (!MEMORY_DURABILITIES.includes(durability as MemoryDurability)) {
    invalid("durability must be none, file or database", "durability");
  }
  if (raw.secretRef !== undefined && !nonBlank(raw.secretRef)) {
    invalid("secretRef must be a non-blank logical secret reference id", "secretRef");
  }
  const embedding = normalizeEmbedding(raw.embedding);
  return {
    name: raw.name,
    kind,
    modes,
    durability: durability as MemoryDurability,
    ...(embedding ? { embedding } : {}),
    ...(raw.secretRef !== undefined ? { secretRef: raw.secretRef as string } : {}),
  };
}

function normalizeCategoryInput(raw: unknown): PublishMemoryCategoryInput {
  if (!isRecord(raw)) invalid("category body must be an object");
  rejectRawCredentialFields(raw, "category");
  if (!nonBlank(raw.categoryId)) invalid("categoryId is required", "categoryId");
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(raw.categoryId)) {
    invalid("categoryId contains unsupported characters", "categoryId");
  }
  if (typeof raw.version !== "number" || !Number.isSafeInteger(raw.version) || raw.version < 1) {
    invalid("version must be a positive integer", "version");
  }
  if (!isRecord(raw.schema) || Object.keys(raw.schema).length === 0) {
    invalid("schema must be a non-empty object", "schema");
  }
  if (
    !Array.isArray(raw.subjects) ||
    raw.subjects.length === 0 ||
    raw.subjects.some((subject) => !nonBlank(subject))
  ) {
    invalid("subjects must be non-empty strings", "subjects");
  }
  if (!isRecord(raw.keys) || Object.keys(raw.keys).length === 0) {
    invalid("keys must be a non-empty object", "keys");
  }
  if (
    typeof raw.retentionDays !== "number" ||
    !Number.isFinite(raw.retentionDays) ||
    raw.retentionDays <= 0
  ) {
    invalid("retentionDays must be a positive finite number", "retentionDays");
  }
  if (!isRecord(raw.recall)) invalid("recall must be an object", "recall");
  if (
    typeof raw.recall.maxEntries !== "number" ||
    !Number.isSafeInteger(raw.recall.maxEntries) ||
    raw.recall.maxEntries < 1
  ) {
    invalid("recall.maxEntries must be a positive integer", "recall.maxEntries");
  }
  if (
    typeof raw.recall.maxTokens !== "number" ||
    !Number.isSafeInteger(raw.recall.maxTokens) ||
    raw.recall.maxTokens < 0
  ) {
    invalid("recall.maxTokens must be a non-negative integer", "recall.maxTokens");
  }
  const searchableFields = raw.searchableFields ?? {};
  if (!isRecord(searchableFields)) {
    invalid("searchableFields must be an object", "searchableFields");
  }
  return {
    categoryId: raw.categoryId,
    version: raw.version,
    schema: raw.schema,
    subjects: [...(raw.subjects as string[])],
    keys: raw.keys,
    retentionDays: raw.retentionDays,
    recall: {
      maxEntries: raw.recall.maxEntries,
      maxTokens: raw.recall.maxTokens,
    },
    searchableFields,
  };
}

function normalizeBindingInput(raw: unknown, options: { nameRequired: boolean }): MemoryBindingInput {
  if (!isRecord(raw)) invalid("binding body must be an object");
  rejectRawCredentialFields(raw, "binding");
  for (const key of Object.keys(raw)) {
    if (
      ![
        "name",
        "storeId",
        "categories",
        "allowedModes",
        "defaultMode",
        "outage",
        "required",
        "allowRemoteQueryText",
        "limits",
      ].includes(key)
    ) {
      invalid(`unknown binding field "${key}"`, key);
    }
  }
  if (options.nameRequired && !nonBlank(raw.name)) invalid("name is required", "name");
  if (options.nameRequired === false && raw.name !== undefined && !nonBlank(raw.name)) {
    invalid("name must be a non-blank string", "name");
  }
  if (!nonBlank(raw.storeId)) invalid("storeId is required", "storeId");
  if (!Array.isArray(raw.categories) || raw.categories.length === 0) {
    invalid("categories must be a non-empty array", "categories");
  }
  const seenCategories = new Set<string>();
  const categories: MemoryBindingCategoryRef[] = [];
  for (const [index, entry] of raw.categories.entries()) {
    if (!isRecord(entry)) invalid("category reference must be an object", `categories[${index}]`);
    if (!nonBlank(entry.categoryId)) {
      invalid("categoryId is required", `categories[${index}].categoryId`);
    }
    if (
      typeof entry.version !== "number" ||
      !Number.isSafeInteger(entry.version) ||
      entry.version < 1
    ) {
      invalid("category version must be a positive integer", `categories[${index}].version`);
    }
    const key = `${entry.categoryId}@${entry.version}`;
    if (seenCategories.has(key)) invalid(`duplicate category reference ${key}`, `categories[${index}]`);
    seenCategories.add(key);
    categories.push({ categoryId: entry.categoryId, version: entry.version });
  }
  const allowedModes = normalizeModes(raw.allowedModes, "allowedModes");
  const defaultMode = (raw.defaultMode ?? "lexical") as MemoryMode;
  if (!MEMORY_MODES.includes(defaultMode)) invalid("unsupported defaultMode", "defaultMode");
  if (!allowedModes.includes(defaultMode)) {
    invalid("defaultMode must be included in allowedModes", "defaultMode");
  }
  const outage = raw.outage ?? "fail";
  if (outage !== "fail" && outage !== "omit") invalid("outage must be fail or omit", "outage");
  if (raw.required !== undefined && typeof raw.required !== "boolean") {
    invalid("required must be a boolean", "required");
  }
  if (
    raw.allowRemoteQueryText !== undefined &&
    typeof raw.allowRemoteQueryText !== "boolean"
  ) {
    invalid("allowRemoteQueryText must be a boolean", "allowRemoteQueryText");
  }
  const limits: MemoryBindingLimits = {};
  if (raw.limits !== undefined) {
    if (!isRecord(raw.limits)) invalid("limits must be an object", "limits");
    for (const key of Object.keys(raw.limits)) {
      if (!["maxEntries", "maxTokens", "minSimilarity"].includes(key)) {
        invalid(`unknown limits field "${key}"`, `limits.${key}`);
      }
    }
    if (raw.limits.maxEntries !== undefined) {
      if (
        typeof raw.limits.maxEntries !== "number" ||
        !Number.isSafeInteger(raw.limits.maxEntries) ||
        raw.limits.maxEntries < 1
      ) {
        invalid("limits.maxEntries must be a positive integer", "limits.maxEntries");
      }
      limits.maxEntries = raw.limits.maxEntries;
    }
    if (raw.limits.maxTokens !== undefined) {
      if (
        typeof raw.limits.maxTokens !== "number" ||
        !Number.isSafeInteger(raw.limits.maxTokens) ||
        raw.limits.maxTokens < 0
      ) {
        invalid("limits.maxTokens must be a non-negative integer", "limits.maxTokens");
      }
      limits.maxTokens = raw.limits.maxTokens;
    }
    if (raw.limits.minSimilarity !== undefined) {
      if (
        typeof raw.limits.minSimilarity !== "number" ||
        !Number.isFinite(raw.limits.minSimilarity) ||
        raw.limits.minSimilarity < -1 ||
        raw.limits.minSimilarity > 1
      ) {
        invalid("limits.minSimilarity must be between -1 and 1", "limits.minSimilarity");
      }
      limits.minSimilarity = raw.limits.minSimilarity;
    }
  }
  return {
    ...(nonBlank(raw.name) ? { name: raw.name } : { name: "" }),
    storeId: raw.storeId,
    categories,
    allowedModes,
    defaultMode,
    outage,
    required: raw.required !== false,
    allowRemoteQueryText: raw.allowRemoteQueryText === true,
    limits,
  };
}

const ISO = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();

function serializeStore(row: Record<string, unknown>): MemoryStoreView {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    projectId: row.project_id ? String(row.project_id) : null,
    environmentId: row.environment_id ? String(row.environment_id) : null,
    name: String(row.name),
    kind: row.kind as MemoryStoreKind,
    modes: [...((row.modes as string[] | null) ?? [])] as MemoryMode[],
    durability: row.durability as MemoryDurability,
    embedding: (row.embedding as MemoryEmbeddingConfig | null) ?? null,
    secretRef: row.secret_ref_id ? String(row.secret_ref_id) : null,
    status: row.status as "active" | "disabled",
    revision: Number(row.revision),
    createdByPrincipalId: row.created_by_principal_id
      ? String(row.created_by_principal_id)
      : null,
    createdAt: ISO(row.created_at),
    updatedAt: ISO(row.updated_at),
  };
}

function serializeCategory(row: Record<string, unknown>): MemoryCategoryVersionView {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    categoryId: String(row.category_id),
    version: Number(row.version),
    schema: row.schema as Record<string, unknown>,
    subjects: [...((row.subjects as string[] | null) ?? [])],
    keys: row.keys as Record<string, unknown>,
    retentionDays: Number(row.retention_days),
    recall: row.recall as { maxEntries: number; maxTokens: number },
    searchableFields: (row.searchable_fields as Record<string, unknown>) ?? {},
    digest: String(row.digest),
    status: row.status as "published" | "archived",
    createdByPrincipalId: row.created_by_principal_id
      ? String(row.created_by_principal_id)
      : null,
    createdAt: ISO(row.created_at),
  };
}

function serializeBinding(row: Record<string, unknown>): MemoryBindingView {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    projectId: row.project_id ? String(row.project_id) : null,
    environmentId: row.environment_id ? String(row.environment_id) : null,
    name: String(row.name),
    storeId: String(row.store_id),
    categories: ((row.categories as MemoryBindingCategoryRef[] | null) ?? []).map((entry) => ({
      categoryId: entry.categoryId,
      version: Number(entry.version),
    })),
    allowedModes: [...(((row.allowed_modes as string[] | null) ?? []) as MemoryMode[])],
    defaultMode: row.default_mode as MemoryMode,
    outage: row.outage as "fail" | "omit",
    required: row.required !== false,
    allowRemoteQueryText: row.allow_remote_query_text === true,
    limits: (row.limits as MemoryBindingLimits) ?? {},
    status: row.status as "active" | "archived",
    revision: Number(row.revision),
    createdByPrincipalId: row.created_by_principal_id
      ? String(row.created_by_principal_id)
      : null,
    createdAt: ISO(row.created_at),
    updatedAt: ISO(row.updated_at),
  };
}

async function assertSecretRef(db: Database, tenantId: string, secretRef: string): Promise<void> {
  const row = await db.one<{ id: string }>(
    `select id from secret_refs where id = $1 and tenant_id = $2`,
    [secretRef, tenantId],
  );
  if (!row) {
    throw new MemoryControlPlaneError(
      400,
      "UNKNOWN_SECRET_REF",
      `secret reference "${secretRef}" does not exist in this tenant`,
    );
  }
}

export async function registerMemoryStore(
  db: Database,
  scope: MemoryScopeInput,
  raw: unknown,
  principalId: string,
): Promise<MemoryStoreView> {
  const input = normalizeStoreInput(raw);
  if ((input.kind === "postgres" || input.kind === "pgvector") && !input.secretRef) {
    invalid("postgres and pgvector stores require a logical secretRef", "secretRef");
  }
  if (input.secretRef) await assertSecretRef(db, scope.tenantId, input.secretRef);
  if (input.embedding?.secretRef) {
    await assertSecretRef(db, scope.tenantId, input.embedding.secretRef);
  }
  const id = `memstore_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  try {
    const row = await db.one<Record<string, unknown>>(
      `insert into memory_stores(
         id, tenant_id, project_id, environment_id, name, kind, modes, durability,
         embedding, secret_ref_id, created_by_principal_id
       )
       values ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9::jsonb, $10, $11)
       returning *`,
      [
        id,
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        input.name,
        input.kind,
        input.modes,
        input.durability,
        input.embedding ? JSON.stringify(input.embedding) : null,
        input.secretRef ?? null,
        principalId,
      ],
    );
    return serializeStore(row!);
  } catch (error) {
    if ((error as { code?: string }).code === "23505") {
      throw new MemoryControlPlaneError(
        409,
        "MEMORY_STORE_EXISTS",
        `memory store "${input.name}" already exists in this scope`,
      );
    }
    throw error;
  }
}

export async function listMemoryStores(
  db: Database,
  scope: MemoryScopeInput,
): Promise<MemoryStoreView[]> {
  const rows = await db.query<Record<string, unknown>>(
    `select * from memory_stores
     where tenant_id = $1 and project_id is not distinct from $2 and environment_id is not distinct from $3
     order by created_at, id`,
    [scope.tenantId, scope.projectId, scope.environmentId],
  );
  return rows.map(serializeStore);
}

export async function getMemoryStore(
  db: Database,
  tenantId: string,
  id: string,
): Promise<MemoryStoreView> {
  const row = await db.one<Record<string, unknown>>(
    `select * from memory_stores where tenant_id = $1 and id = $2`,
    [tenantId, id],
  );
  if (!row) throw new MemoryControlPlaneError(404, "MEMORY_STORE_NOT_FOUND", "memory store not found");
  return serializeStore(row);
}

export async function testMemoryStore(
  db: Database,
  tenantId: string,
  id: string,
): Promise<MemoryStoreHealth> {
  const store = await getMemoryStore(db, tenantId, id);
  const checks: MemoryCheck[] = [];
  const blockers: Array<{ code: string; message: string }> = [];
  let secretAvailable = !store.secretRef;
  let resolverStatus: string | undefined;
  if (store.secretRef) {
    const row = await db.one<{ id: string; resolver_id: string | null; resolver_status: string | null }>(
      `select sr.id, sr.resolver_id, res.status as resolver_status
       from secret_refs sr
       left join secret_resolvers res on res.id = sr.resolver_id and res.tenant_id = sr.tenant_id
       where sr.id = $1 and sr.tenant_id = $2`,
      [store.secretRef, tenantId],
    );
    if (!row) {
      checks.push({ name: "secret_reference", status: "failed", code: "SECRET_REF_MISSING" });
      blockers.push({ code: "SECRET_REF_MISSING", message: "store secret reference is missing" });
    } else {
      resolverStatus = row.resolver_status ?? undefined;
      if (row.resolver_id && row.resolver_status !== "active") {
        checks.push({ name: "secret_resolver", status: "failed", code: "SECRET_RESOLVER_UNAVAILABLE" });
        blockers.push({
          code: "SECRET_RESOLVER_UNAVAILABLE",
          message: "secret resolver is not active",
        });
      } else {
        secretAvailable = true;
        checks.push({ name: "secret_reference", status: "ok" });
      }
    }
  } else {
    checks.push({ name: "secret_reference", status: "ok" });
  }
  const semantic = store.modes.some((mode) => mode === "semantic" || mode === "hybrid");
  let embeddingConfigured = !semantic;
  let embeddingSecretConfigured = !store.embedding?.secretRef;
  if (semantic) {
    if (!store.embedding) {
      checks.push({ name: "embedding_provider", status: "failed", code: "EMBEDDING_PROVIDER_MISSING" });
      blockers.push({
        code: "EMBEDDING_PROVIDER_MISSING",
        message: "semantic/hybrid modes require registered embedding provider metadata",
      });
      embeddingConfigured = false;
      embeddingSecretConfigured = false;
    } else {
      embeddingConfigured = true;
      if (store.embedding.secretRef) {
        const secret = await db.one<{ id: string }>(
          `select id from secret_refs where id = $1 and tenant_id = $2`,
          [store.embedding.secretRef, tenantId],
        );
        embeddingSecretConfigured = Boolean(secret);
        if (!secret) {
          checks.push({
            name: "embedding_secret_reference",
            status: "failed",
            code: "EMBEDDING_SECRET_REF_MISSING",
          });
          blockers.push({
            code: "EMBEDDING_SECRET_REF_MISSING",
            message: "embedding provider secret reference is missing",
          });
        }
      }
      checks.push({ name: "embedding_provider", status: "ok" });
    }
  }
  const status: MemoryStoreHealth["status"] =
    store.status === "disabled"
      ? "disabled"
      : blockers.length === 0
        ? "ready"
        : "misconfigured";
  return {
    storeId: store.id,
    name: store.name,
    kind: store.kind,
    durability: store.durability,
    modes: store.modes,
    indexReady: semantic ? embeddingConfigured : true,
    status,
    secretReference: {
      configured: Boolean(store.secretRef),
      available: secretAvailable,
      ...(resolverStatus !== undefined ? { resolverStatus } : {}),
    },
    embedding: {
      configured: embeddingConfigured,
      ...(store.embedding
        ? {
            provider: store.embedding.provider,
            model: store.embedding.model,
            modelVersion: store.embedding.modelVersion,
            dimensions: store.embedding.dimensions,
            remote: store.embedding.remote,
          }
        : {}),
      secretReferenceConfigured: embeddingSecretConfigured,
    },
    checks,
    blockers,
  };
}

export async function publishMemoryCategory(
  db: Database,
  tenantId: string,
  raw: unknown,
  principalId: string,
): Promise<MemoryCategoryVersionView> {
  const input = normalizeCategoryInput(raw);
  const digest = createHash("sha256")
    .update(
      canonicalManifestJson({
        categoryId: input.categoryId,
        version: input.version,
        schema: input.schema,
        subjects: input.subjects,
        keys: input.keys,
        retentionDays: input.retentionDays,
        recall: input.recall,
        searchableFields: input.searchableFields ?? {},
      }),
    )
    .digest("hex");
  try {
    return await db.tx(async (client) => {
      const existing = await client.query<{ version: number; max: number }>(
        `select coalesce(max(version), 0) as max,
                max(version) filter (where version = $3) as version
         from memory_categories where tenant_id = $1 and category_id = $2`,
        [tenantId, input.categoryId, input.version],
      );
      const max = Number(existing.rows[0]?.max ?? 0);
      if (input.version <= max) {
        throw new MemoryControlPlaneError(
          409,
          "MEMORY_CATEGORY_VERSION_EXISTS",
          `category "${input.categoryId}" version ${input.version} is already published and immutable`,
        );
      }
      if (input.version !== max + 1) {
        throw new MemoryControlPlaneError(
          409,
          "MEMORY_CATEGORY_VERSION_OUT_OF_ORDER",
          `category "${input.categoryId}" next version must be ${max + 1}`,
        );
      }
      const id = `memcat_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
      const inserted = await client.query<Record<string, unknown>>(
        `insert into memory_categories(
           id, tenant_id, category_id, version, schema, subjects, keys,
           retention_days, recall, searchable_fields, digest, created_by_principal_id
         )
         values ($1, $2, $3, $4, $5::jsonb, $6::text[], $7::jsonb, $8, $9::jsonb, $10::jsonb, $11, $12)
         returning *`,
        [
          id,
          tenantId,
          input.categoryId,
          input.version,
          JSON.stringify(input.schema),
          input.subjects,
          JSON.stringify(input.keys),
          input.retentionDays,
          JSON.stringify(input.recall),
          JSON.stringify(input.searchableFields ?? {}),
          digest,
          principalId,
        ],
      );
      return serializeCategory(inserted.rows[0]!);
    });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") {
      throw new MemoryControlPlaneError(
        409,
        "MEMORY_CATEGORY_VERSION_EXISTS",
        `category "${input.categoryId}" version ${input.version} is already published and immutable`,
      );
    }
    throw error;
  }
}

export async function listMemoryCategories(
  db: Database,
  tenantId: string,
): Promise<MemoryCategoryVersionView[]> {
  const result = await db.query<Record<string, unknown>>(
    `select distinct on (category_id) *
     from memory_categories
     where tenant_id = $1
     order by category_id, version desc`,
    [tenantId],
  );
  return result.map(serializeCategory);
}

export async function listMemoryCategoryVersions(
  db: Database,
  tenantId: string,
  categoryId: string,
): Promise<MemoryCategoryVersionView[]> {
  const result = await db.query<Record<string, unknown>>(
    `select * from memory_categories
     where tenant_id = $1 and category_id = $2
     order by version desc`,
    [tenantId, categoryId],
  );
  return result.map(serializeCategory);
}

export async function previewMemoryBinding(
  db: Database,
  scope: MemoryScopeInput,
  raw: unknown,
  options: { nameRequired?: boolean } = {},
): Promise<MemoryBindingPreview> {
  const input = normalizeBindingInput(raw, { nameRequired: options.nameRequired ?? false });
  const allowedModes = input.allowedModes ?? ["exact", "lexical"];
  const blockers: MemoryBindingBlocker[] = [];
  const warnings: MemoryBindingBlocker[] = [];
  const storeRow = await db.one<Record<string, unknown>>(
    `select * from memory_stores
     where tenant_id = $1 and id = $2 and project_id is not distinct from $3
       and environment_id is not distinct from $4`,
    [scope.tenantId, input.storeId, scope.projectId, scope.environmentId],
  );
  if (!storeRow) {
    blockers.push({
      path: "/storeId",
      code: "MEMORY_STORE_NOT_FOUND",
      message: "referenced memory store does not exist in this scope",
      remedy: "Register the store in this project/environment or choose an existing store.",
    });
  }
  const store = storeRow ? serializeStore(storeRow) : undefined;
  const health = store ? await testMemoryStore(db, scope.tenantId, store.id) : undefined;
  if (store && health) {
    if (health.status !== "ready") {
      const target = input.required || input.outage === "fail" ? blockers : warnings;
      target.push({
        path: "/storeId",
        code: "MEMORY_STORE_UNAVAILABLE",
        message: `memory store is ${health.status}`,
        remedy: "Resolve store health blockers or set outage to omit with required=false.",
      });
    }
    for (const [index, mode] of allowedModes.entries()) {
      if (!store.modes.includes(mode)) {
        blockers.push({
          path: `/allowedModes/${index}`,
          code: "MEMORY_MODE_UNSUPPORTED",
          message: `store does not support mode "${mode}"`,
          remedy: `Use only registered store modes: ${store.modes.join(", ")}.`,
        });
      }
    }
  }
  const categories: MemoryBindingPreview["categories"] = [];
  for (const [index, ref] of input.categories.entries()) {
    const row = await db.one<Record<string, unknown>>(
      `select * from memory_categories
       where tenant_id = $1 and category_id = $2 and version = $3 and status = 'published'`,
      [scope.tenantId, ref.categoryId, ref.version],
    );
    if (!row) {
      blockers.push({
        path: `/categories/${index}`,
        code: "MEMORY_CATEGORY_VERSION_MISSING",
        message: `category "${ref.categoryId}" version ${ref.version} is not published`,
        remedy: "Publish the requested immutable category version or update the binding reference.",
      });
      continue;
    }
    const category = serializeCategory(row);
    categories.push({
      categoryId: category.categoryId,
      version: category.version,
      digest: category.digest,
      subjects: [...category.subjects],
    });
  }
  return {
    ready: blockers.length === 0,
    blockers,
    warnings,
    ...(store && health ? { store: { ...health, id: store.id } } : {}),
    categories,
    effective: {
      modes: [...allowedModes],
      defaultMode: input.defaultMode ?? "lexical",
      outage: input.outage ?? "fail",
      required: input.required !== false,
      limits: input.limits ?? {},
      remoteQueryTextAllowed: input.allowRemoteQueryText === true,
    },
  };
}

export async function createMemoryBinding(
  db: Database,
  scope: MemoryScopeInput,
  raw: unknown,
  principalId: string,
): Promise<MemoryBindingView> {
  const input = normalizeBindingInput(raw, { nameRequired: true });
  const preview = await previewMemoryBinding(db, scope, raw, { nameRequired: true });
  if (!preview.ready) {
    throw new MemoryControlPlaneError(
      409,
      "MEMORY_BINDING_INVALID",
      "memory binding failed validation",
      { blockers: preview.blockers },
    );
  }
  const id = `membind_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  try {
    const row = await db.one<Record<string, unknown>>(
      `insert into memory_bindings(
         id, tenant_id, project_id, environment_id, name, store_id, categories,
         allowed_modes, default_mode, outage, required, allow_remote_query_text, limits, created_by_principal_id
       )
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::text[], $9, $10, $11, $12, $13::jsonb, $14)
       returning *`,
      [
        id,
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        input.name,
        input.storeId,
        JSON.stringify(input.categories),
        input.allowedModes ?? ["exact", "lexical"],
        input.defaultMode ?? "lexical",
        input.outage ?? "fail",
        input.required !== false,
        input.allowRemoteQueryText === true,
        JSON.stringify(input.limits ?? {}),
        principalId,
      ],
    );
    return serializeBinding(row!);
  } catch (error) {
    if ((error as { code?: string }).code === "23505") {
      throw new MemoryControlPlaneError(
        409,
        "MEMORY_BINDING_EXISTS",
        `memory binding "${input.name}" already exists in this scope`,
      );
    }
    throw error;
  }
}

export async function listMemoryBindings(
  db: Database,
  scope: MemoryScopeInput,
): Promise<MemoryBindingView[]> {
  const result = await db.query<Record<string, unknown>>(
    `select * from memory_bindings
     where tenant_id = $1 and project_id is not distinct from $2 and environment_id is not distinct from $3
     order by created_at, id`,
    [scope.tenantId, scope.projectId, scope.environmentId],
  );
  return result.map(serializeBinding);
}

export async function getMemoryBinding(
  db: Database,
  tenantId: string,
  id: string,
): Promise<MemoryBindingView> {
  const row = await db.one<Record<string, unknown>>(
    `select * from memory_bindings where tenant_id = $1 and id = $2`,
    [tenantId, id],
  );
  if (!row) throw new MemoryControlPlaneError(404, "MEMORY_BINDING_NOT_FOUND", "memory binding not found");
  return serializeBinding(row);
}
