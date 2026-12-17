import { createHash } from "node:crypto";
import {
  MemoryAuthorizationError,
  MemoryConflictError,
  MemoryNotFoundError,
  MemoryRetrievalError,
  MemoryStoreUnavailableError,
  MemoryValidationError,
  createCategoryRegistry,
  createInMemoryMemoryStore,
  createMemoryClient,
  type ActorRef,
  type AuthorizationRequest,
  type AuthorizedCategoryGrant,
  type AuthorizedScope,
  type BoundMemory,
  type CategoryKeyDefinition,
  type MemoryCategoryDefinition,
  type MemoryCategoryRegistry,
  type MemoryOperation,
  type MemoryStore,
  type Scope,
  type SubjectRef,
  type VerifiedMemoryIdentity,
} from "@kasitek/memory";
import type { Database } from "../../../db/src/db.js";
import { resolveStoredSecret } from "../secrets.js";
import { MemoryControlPlaneError } from "./control-plane.js";

/**
 * Memory operations are addressed by the Agents scope plus an authorized
 * subject. Null project/environment columns use stable sentinels because the
 * standalone Memory library requires non-empty scope fields.
 */
export interface MemoryRequestScope {
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
}

export interface MemorySubjectInput {
  type: string;
  id: string;
}

export interface MemoryCategoryPin {
  categoryId: string;
  version: number;
}

export interface AgentsMemoryStoreMetadata {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  name: string;
  kind: "in-memory" | "sqlite" | "postgres" | "pgvector";
  modes: string[];
  durability: "none" | "file" | "database";
  secretRef: string | null;
  status: "active" | "disabled";
}

export interface MemoryClientLimitsInput {
  maxEntries?: number;
  maxTokens?: number;
  candidateWindow?: number;
}

export interface CreateSubjectBoundMemoryClientInput {
  scope: MemoryRequestScope;
  storeId: string;
  principalId: string;
  subject: MemorySubjectInput;
  actor?: ActorRef;
  agentId?: string;
  /**
   * Grant exactly these category versions. When omitted all currently
   * published category versions for the tenant are granted.
   */
  categories?: readonly MemoryCategoryPin[];
  /** Operations the current caller is allowed to perform on subsequent calls. */
  operations?: readonly MemoryOperation[];
  /** Optional shorter retention cap applied to write grants. */
  retentionDays?: number;
  /** Optional fresh authorization hook for managed runtime callers. */
  authorize?: (request: AuthorizationRequest) => boolean | Promise<boolean>;
  limits?: MemoryClientLimitsInput;
}

export interface SubjectBoundMemoryClient {
  readonly client: BoundMemory;
  readonly store: AgentsMemoryStoreMetadata;
  readonly namespace: string;
  readonly subject: SubjectRef;
  readonly categories: readonly MemoryCategoryPin[];
}

export interface AgentsMemoryClientFactory {
  readonly db: Database;
  loadStore(scope: MemoryRequestScope, storeId: string): Promise<AgentsMemoryStoreMetadata>;
  loadCategoryPins(
    tenantId: string,
    categoryId: string,
  ): Promise<readonly MemoryCategoryPin[]>;
  createClient(input: CreateSubjectBoundMemoryClientInput): Promise<SubjectBoundMemoryClient>;
  close(): Promise<void>;
}

export interface AgentsMemoryClientFactoryOptions {
  /** Stable key for standalone/in-memory adapters when supplied by the host. */
  digestKey?: string | Uint8Array;
}

const UNSPECIFIED_PROJECT = "__agents_unscoped_project__";
const UNSPECIFIED_ENVIRONMENT = "__agents_unscoped_environment__";
export const ALL_MEMORY_OPERATIONS: readonly MemoryOperation[] = [
  "remember",
  "correct",
  "forget",
  "recall",
  "inspect",
  "list",
  "inspect-deletion",
];

interface StoreRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  name: string;
  kind: AgentsMemoryStoreMetadata["kind"];
  modes: string[];
  durability: AgentsMemoryStoreMetadata["durability"];
  secret_ref_id: string | null;
  status: AgentsMemoryStoreMetadata["status"];
}

export interface AgentsMemoryCategoryRow extends Record<string, unknown> {
  category_id: string;
  version: number;
  schema: Record<string, unknown>;
  subjects: string[];
  keys: Record<string, unknown>;
  retention_days: number;
  recall: { maxEntries: number; maxTokens: number };
  searchable_fields: Record<string, unknown>;
}

type CategoryRow = AgentsMemoryCategoryRow;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value === value.trim();
}

function toStoreMetadata(row: StoreRow): AgentsMemoryStoreMetadata {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    environmentId: row.environment_id,
    name: row.name,
    kind: row.kind,
    modes: [...row.modes],
    durability: row.durability,
    secretRef: row.secret_ref_id,
    status: row.status,
  };
}

/**
 * The Memory namespace is the registered store id. Together with the Agents
 * project/environment scope this matches the record-id derivation used by the
 * MEM-21 API, so the library transition preserves existing record ids.
 */
export function memoryNamespaceForStore(storeId: string): string {
  return storeId;
}

export function memoryScopeForRequest(scope: MemoryRequestScope, storeId: string): Scope {
  return {
    tenantId: scope.tenantId,
    projectId: scope.projectId ?? UNSPECIFIED_PROJECT,
    environment: scope.environmentId ?? UNSPECIFIED_ENVIRONMENT,
    namespace: memoryNamespaceForStore(storeId),
  };
}

function categoryRowToDefinition(row: CategoryRow): {
  schema: Record<string, unknown>;
  category: MemoryCategoryDefinition;
} {
  if (!isRecord(row.schema)) {
    throw new MemoryControlPlaneError(
      422,
      "MEMORY_CATEGORY_INVALID",
      "published memory category schema is invalid",
    );
  }
  const rawSchema = isRecord(row.schema.schema) ? row.schema.schema : row.schema;
  if (!isRecord(rawSchema.fields)) {
    throw new MemoryControlPlaneError(
      422,
      "MEMORY_CATEGORY_INVALID",
      "published memory category schema must define object fields",
    );
  }
  const firstKeyDef = Object.values(row.keys).find(isRecord);
  const schemaId = nonBlank(rawSchema.id)
    ? rawSchema.id
    : firstKeyDef && nonBlank(firstKeyDef.schema)
      ? firstKeyDef.schema
      : `${row.category_id}@v${row.version}`;
  const schema = {
    id: schemaId,
    type: "object",
    fields: rawSchema.fields,
  };
  const searchableRoot = isRecord(row.searchable_fields) ? row.searchable_fields : {};
  const keys: Record<string, CategoryKeyDefinition> = {};
  for (const [key, rawDef] of Object.entries(row.keys)) {
    if (!isRecord(rawDef)) {
      throw new MemoryControlPlaneError(
        422,
        "MEMORY_CATEGORY_INVALID",
        `published memory category key "${key}" is invalid`,
      );
    }
    const direct = searchableRoot[key];
    const nested = searchableRoot[row.category_id];
    const searchable = Array.isArray(direct)
      ? direct.filter((field): field is string => typeof field === "string")
      : isRecord(nested) && Array.isArray(nested[key])
        ? nested[key].filter((field): field is string => typeof field === "string")
        : Array.isArray(rawDef.searchableFields)
          ? rawDef.searchableFields.filter((field): field is string => typeof field === "string")
          : undefined;
    keys[key] = {
      schema: nonBlank(rawDef.schema) ? rawDef.schema : schemaId,
      cardinality: "single",
      ...(typeof rawDef.retentionDays === "number" &&
      Number.isFinite(rawDef.retentionDays) &&
      rawDef.retentionDays > 0
        ? { retentionDays: rawDef.retentionDays }
        : {}),
      ...(searchable !== undefined ? { searchableFields: searchable } : {}),
    };
  }
  const category = {
    id: row.category_id,
    version: Number(row.version),
    subjects: [...row.subjects],
    mode: "explicit" as const,
    keys,
    retentionDays: Number(row.retention_days),
    recall: {
      maxEntries: Number(row.recall?.maxEntries),
      maxTokens: Number(row.recall?.maxTokens),
    },
  };
  return { schema, category };
}

function buildCategoryRegistry(rows: readonly CategoryRow[]): MemoryCategoryRegistry {
  const registry = createCategoryRegistry();
  const registeredSchemas = new Map<string, string>();
  try {
    for (const row of rows) {
      const { schema, category } = categoryRowToDefinition(row);
      const schemaId = String(schema.id);
      const serialized = JSON.stringify(schema);
      const existing = registeredSchemas.get(schemaId);
      if (existing !== undefined && existing !== serialized) {
        throw new MemoryControlPlaneError(
          422,
          "MEMORY_CATEGORY_INVALID",
          `schema "${schemaId}" changed between published category versions`,
        );
      }
      if (existing === undefined) {
        registry.registerSchema(schema);
        registeredSchemas.set(schemaId, serialized);
      }
      registry.registerCategory(category);
    }
  } catch (error) {
    if (error instanceof MemoryControlPlaneError) throw error;
    if (error instanceof MemoryValidationError) {
      throw new MemoryControlPlaneError(
        422,
        "MEMORY_CATEGORY_INVALID",
        "published memory category failed library validation",
      );
    }
    throw error;
  }
  return registry;
}

async function resolveStoreRow(
  db: Database,
  scope: MemoryRequestScope,
  storeId: string,
): Promise<StoreRow> {
  if (!nonBlank(storeId)) {
    throw new MemoryControlPlaneError(
      422,
      "INVALID_MEMORY_VALUE",
      "storeId must be a non-blank string",
      { field: "storeId" },
    );
  }
  const row = await db.one<StoreRow>(
    `select id, tenant_id, project_id, environment_id, name, kind, modes, durability,
            secret_ref_id, status
     from memory_stores
     where tenant_id = $1 and id = $2 and project_id is not distinct from $3
       and environment_id is not distinct from $4`,
    [scope.tenantId, storeId, scope.projectId, scope.environmentId],
  );
  if (!row) {
    throw new MemoryControlPlaneError(404, "MEMORY_STORE_NOT_FOUND", "memory store not found");
  }
  if (row.status !== "active") {
    throw new MemoryControlPlaneError(503, "MEMORY_STORE_UNAVAILABLE", "memory store is disabled");
  }
  return row;
}

async function loadPublishedCategoryRows(
  db: Database,
  tenantId: string,
  pins?: readonly MemoryCategoryPin[],
): Promise<CategoryRow[]> {
  if (pins === undefined) {
    return db.query<CategoryRow>(
      `select category_id, version, schema, subjects, keys, retention_days, recall, searchable_fields
       from memory_categories
       where tenant_id = $1 and status = 'published'
       order by category_id, version`,
      [tenantId],
    );
  }
  const rows: CategoryRow[] = [];
  for (const pin of pins) {
    const row = await db.one<CategoryRow>(
      `select category_id, version, schema, subjects, keys, retention_days, recall, searchable_fields
       from memory_categories
       where tenant_id = $1 and category_id = $2 and version = $3 and status = 'published'`,
      [tenantId, pin.categoryId, pin.version],
    );
    if (!row) {
      throw new MemoryControlPlaneError(
        422,
        "MEMORY_CATEGORY_VERSION_MISSING",
        "published memory category version not found",
        { categoryId: pin.categoryId, version: pin.version },
      );
    }
    rows.push(row);
  }
  return rows;
}

export async function loadMemoryCategoryVersionRows(
  db: Database,
  tenantId: string,
  categoryId: string,
): Promise<CategoryRow[]> {
  return db.query<CategoryRow>(
    `select category_id, version, schema, subjects, keys, retention_days, recall, searchable_fields
     from memory_categories
     where tenant_id = $1 and category_id = $2 and status = 'published'
     order by version`,
    [tenantId, categoryId],
  );
}

export async function loadPublishedMemoryCategory(
  db: Database,
  tenantId: string,
  categoryId: string,
  version?: number,
): Promise<CategoryRow | undefined> {
  if (version !== undefined) {
    return db.one<CategoryRow>(
      `select category_id, version, schema, subjects, keys, retention_days, recall, searchable_fields
       from memory_categories
       where tenant_id = $1 and category_id = $2 and version = $3 and status = 'published'`,
      [tenantId, categoryId, version],
    );
  }
  return db.one<CategoryRow>(
    `select category_id, version, schema, subjects, keys, retention_days, recall, searchable_fields
     from memory_categories
     where tenant_id = $1 and category_id = $2 and status = 'published'
     order by version desc limit 1`,
    [tenantId, categoryId],
  );
}

export function categoryRetentionBase(
  row: Pick<AgentsMemoryCategoryRow, "category_id" | "keys" | "retention_days" | "recall">,
  key: string,
): number | undefined {
  const keyDef = isRecord(row.keys[key]) ? (row.keys[key] as Record<string, unknown>) : undefined;
  if (keyDef && typeof keyDef.retentionDays === "number" && Number.isFinite(keyDef.retentionDays)) {
    return keyDef.retentionDays;
  }
  return typeof row.retention_days === "number" && Number.isFinite(row.retention_days)
    ? row.retention_days
    : undefined;
}

export function createAgentsMemoryClientFactory(
  db: Database,
  options: AgentsMemoryClientFactoryOptions = {},
): AgentsMemoryClientFactory {
  const adapters = new Map<string, MemoryStore & { close?: () => Promise<void> }>();
  const digestKey = options.digestKey;

  const getAdapter = async (row: StoreRow): Promise<MemoryStore> => {
    if (row.kind === "in-memory") {
      const cacheKey = `${row.tenant_id}:${row.id}:in-memory`;
      const existing = adapters.get(cacheKey);
      if (existing) return existing;
      const store = createInMemoryMemoryStore({
        ...(digestKey !== undefined ? { digestKey } : {}),
      });
      adapters.set(cacheKey, store);
      return store;
    }
    if (!row.secret_ref_id) {
      throw new MemoryControlPlaneError(
        503,
        "MEMORY_STORE_UNAVAILABLE",
        "memory store credentials are not configured",
      );
    }
    let secret: string;
    try {
      secret = await resolveStoredSecret(db, row.tenant_id, row.secret_ref_id);
    } catch {
      throw new MemoryControlPlaneError(
        503,
        "MEMORY_STORE_UNAVAILABLE",
        "memory store credentials are unavailable",
      );
    }
    if (!nonBlank(secret)) {
      throw new MemoryControlPlaneError(
        503,
        "MEMORY_STORE_UNAVAILABLE",
        "memory store credentials are empty",
      );
    }
    const fingerprint = createHash("sha256").update(secret).digest("hex");
    const cacheKey = `${row.tenant_id}:${row.id}:${row.kind}:${row.secret_ref_id}:${fingerprint}`;
    const existing = adapters.get(cacheKey);
    if (existing) return existing;
    try {
      let store: MemoryStore & { close?: () => Promise<void> };
      const shared = {
        storeId: row.id,
        ...(digestKey !== undefined ? { digestKey } : {}),
      };
      if (row.kind === "sqlite") {
        const { createSqliteMemoryStore } = await import("@kasitek/memory/sqlite");
        store = createSqliteMemoryStore({ ...shared, databasePath: secret });
      } else if (row.kind === "postgres") {
        const { createPostgresMemoryStore } = await import("@kasitek/memory/postgres");
        store = createPostgresMemoryStore({ ...shared, connectionString: secret });
      } else if (row.kind === "pgvector") {
        const { createPgVectorMemoryStore } = await import("@kasitek/memory/pgvector");
        store = createPgVectorMemoryStore({ ...shared, connectionString: secret });
      } else {
        throw new MemoryControlPlaneError(
          503,
          "MEMORY_STORE_UNAVAILABLE",
          "memory store adapter is unavailable",
        );
      }
      adapters.set(cacheKey, store);
      return store;
    } catch (error) {
      if (error instanceof MemoryControlPlaneError) throw error;
      throw new MemoryControlPlaneError(
        503,
        "MEMORY_STORE_UNAVAILABLE",
        "memory store adapter is unavailable",
      );
    }
  };

  const factory: AgentsMemoryClientFactory = {
    db,
    async loadStore(scope, storeId) {
      return toStoreMetadata(await resolveStoreRow(db, scope, storeId));
    },
    async loadCategoryPins(tenantId, categoryId) {
      const rows = await loadMemoryCategoryVersionRows(db, tenantId, categoryId);
      return rows.map((row) => ({
        categoryId: row.category_id,
        version: Number(row.version),
      }));
    },
    async createClient(input) {
      const storeRow = await resolveStoreRow(db, input.scope, input.storeId);
      const store = toStoreMetadata(storeRow);
      const adapter = await getAdapter(storeRow);
      const categoryRows = await loadPublishedCategoryRows(
        db,
        input.scope.tenantId,
        input.categories,
      );
      const registry = buildCategoryRegistry(categoryRows);
      const memoryScope = memoryScopeForRequest(input.scope, storeRow.id);
      const subject: SubjectRef = {
        type: input.subject.type,
        id: input.subject.id,
      };
      let actor: ActorRef;
      if (input.actor) {
        actor = { ...input.actor };
      } else {
        actor = { kind: "user", id: input.principalId };
      }
      const identity: VerifiedMemoryIdentity = {
        scope: memoryScope,
        actor,
        subject,
        ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
      };
      const allowedOperations = new Set<MemoryOperation>(
        input.operations ?? ALL_MEMORY_OPERATIONS,
      );
      const grants: AuthorizedCategoryGrant[] = categoryRows.map((row) => ({
        categoryId: row.category_id,
        version: Number(row.version),
        sourceVisible: true,
        ...(input.retentionDays !== undefined ? { retentionDays: input.retentionDays } : {}),
      }));
      const authorizer = {
        async authorize(request: AuthorizationRequest): Promise<AuthorizedScope> {
          if (!allowedOperations.has(request.operation)) {
            throw new MemoryAuthorizationError("denied");
          }
          if (input.authorize && !(await input.authorize(request))) {
            throw new MemoryAuthorizationError("denied");
          }
          const relevantGrants =
            request.categoryId === undefined
              ? grants
              : grants.filter(
                  (grant) =>
                    grant.categoryId === request.categoryId &&
                    (request.categoryVersion === undefined ||
                      grant.version === request.categoryVersion),
                );
          return {
            operation: request.operation,
            scope: memoryScope,
            actor,
            subject,
            ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
            categories: relevantGrants,
          };
        },
      };
      let client: BoundMemory;
      try {
        client = createMemoryClient({
          store: adapter,
          clock: { now: () => new Date() },
          categories: registry,
          authorizer,
          identity,
          ...(input.limits !== undefined ? { limits: input.limits } : {}),
        });
      } catch (error) {
        if (
          error instanceof MemoryValidationError ||
          error instanceof MemoryAuthorizationError ||
          error instanceof MemoryStoreUnavailableError
        ) {
          throw new MemoryControlPlaneError(
            error instanceof MemoryAuthorizationError ? 403 : error instanceof MemoryStoreUnavailableError ? 503 : 422,
            error instanceof MemoryAuthorizationError
              ? "FORBIDDEN"
              : error instanceof MemoryStoreUnavailableError
                ? "MEMORY_STORE_UNAVAILABLE"
                : "INVALID_MEMORY_VALUE",
            "memory client could not be created",
          );
        }
        throw error;
      }
      return {
        client,
        store,
        namespace: memoryScope.namespace,
        subject,
        categories: categoryRows.map((row) => ({
          categoryId: row.category_id,
          version: Number(row.version),
        })),
      };
    },
    async close() {
      const stores = [...adapters.values()];
      adapters.clear();
      await Promise.allSettled(stores.map((store) => store.close?.()));
    },
  };
  return factory;
}

/** Shared error mapping used by agents record routes and future runtime callers. */
export function mapMemoryLibraryError(
  error: unknown,
  context: "record" | "deletion" = "record",
): never {
  if (error instanceof MemoryControlPlaneError) throw error;
  if (error instanceof MemoryConflictError) {
    if (error.reason === "operation_reused") {
      throw new MemoryControlPlaneError(
        409,
        "IDEMPOTENCY_KEY_REUSED",
        "idempotency key was used with different input or operation",
      );
    }
    if (error.reason === "active_record_exists") {
      throw new MemoryControlPlaneError(
        409,
        "MEMORY_RECORD_EXISTS",
        "an active memory record already exists for this key",
      );
    }
    if (error.reason === "stale_version") {
      throw new MemoryControlPlaneError(
        412,
        "MEMORY_VERSION_CONFLICT",
        "record version does not match If-Match",
      );
    }
    throw new MemoryControlPlaneError(
      409,
      "MEMORY_CONFLICT",
      "memory operation conflicted with current state",
      { reason: error.reason },
    );
  }
  if (error instanceof MemoryNotFoundError) {
    throw new MemoryControlPlaneError(
      404,
      context === "deletion" ? "MEMORY_DELETION_NOT_FOUND" : "MEMORY_RECORD_NOT_FOUND",
      context === "deletion" ? "memory deletion not found" : "memory record not found",
    );
  }
  if (error instanceof MemoryAuthorizationError) {
    throw new MemoryControlPlaneError(403, "FORBIDDEN", "memory operation is not authorized");
  }
  if (error instanceof MemoryValidationError) {
    throw new MemoryControlPlaneError(
      422,
      "INVALID_MEMORY_VALUE",
      "memory request did not pass validation",
    );
  }
  if (error instanceof MemoryRetrievalError) {
    throw new MemoryControlPlaneError(
      503,
      error.reason === "unsupported_mode" ? "MEMORY_MODE_UNSUPPORTED" : "MEMORY_STORE_UNAVAILABLE",
      "memory retrieval is unavailable",
    );
  }
  if (error instanceof MemoryStoreUnavailableError) {
    throw new MemoryControlPlaneError(
      503,
      "MEMORY_STORE_UNAVAILABLE",
      "memory store is unavailable",
      { retryable: error.retryable },
    );
  }
  throw error;
}
