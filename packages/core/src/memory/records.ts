import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import type { Database } from "../../../db/src/db.js";
import { canonicalManifestJson, findEmbeddedSecrets } from "../applications.js";
import { MemoryControlPlaneError } from "./control-plane.js";
import { memoryActivityMetadata } from "./auth.js";

export interface MemoryRequestScope {
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
}

export interface MemorySubjectInput {
  type: string;
  id: string;
}

interface StoreRow {
  id: string;
  status: string;
}

interface CategoryRow {
  category_id: string;
  version: number;
  schema: Record<string, unknown>;
  keys: Record<string, unknown>;
  retention_days: number;
  recall: { maxEntries?: number; maxTokens?: number };
  searchable_fields: Record<string, unknown>;
}

interface RecordRow {
  id: string;
  tenant_id: string;
  store_id: string;
  subject_type: string;
  subject_id: string;
  category_id: string;
  category_version: number;
  key: string;
  generation: number;
  revision: number;
  state: "active" | "forgotten";
  value: unknown;
  source: Record<string, unknown>;
  actor: Record<string, unknown>;
  recorded_at: Date | string;
  valid_from: Date | string;
  valid_to: Date | string | null;
  expires_at: Date | string;
}

interface ReceiptRow {
  operation_id: string;
  kind: "remember" | "correct" | "forget";
  digest: string;
  record_id: string;
  generation: number;
  revision: number;
  status: "pending" | "complete" | "failed-retryable" | null;
  attempts: number;
  completed_at: Date | string | null;
  created_at: Date | string;
}

const ISO = (v: unknown): string =>
  v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString();
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonBlank = (v: unknown): v is string =>
  typeof v === "string" && v.trim().length > 0 && v === v.trim();

function fail(status: number, code: string, message: string, details?: Record<string, unknown>): never {
  throw new MemoryControlPlaneError(status, code, message, details);
}

type Queryable = Database | PoolClient;

async function queryRows<T extends object>(
  db: Queryable,
  sql: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  const result = await (db as { query: (text: string, values?: unknown[]) => Promise<unknown> }).query(
    sql,
    [...params],
  );
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: T[] }).rows ?? []) as T[];
}

function requireString(value: unknown, field: string): string {
  if (!nonBlank(value)) fail(422, "INVALID_MEMORY_VALUE", `${field} must be a non-blank string`, { field });
  return value;
}

function subjectOf(raw: unknown): MemorySubjectInput {
  if (!isRecord(raw)) fail(422, "INVALID_MEMORY_VALUE", "subject must be an object", { field: "subject" });
  return {
    type: requireString(raw.type, "subject.type"),
    id: requireString(raw.id, "subject.id"),
  };
}

function sourceOf(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) fail(422, "INVALID_MEMORY_VALUE", "source must be an object", { field: "source" });
  const out: Record<string, unknown> = {
    type: requireString(raw.type, "source.type"),
    id: requireString(raw.id, "source.id"),
  };
  if (raw.occurredAt !== undefined) {
    const instant = requireString(raw.occurredAt, "source.occurredAt");
    if (Number.isNaN(Date.parse(instant))) {
      fail(422, "INVALID_MEMORY_VALUE", "source.occurredAt must be an ISO timestamp", {
        field: "source.occurredAt",
      });
    }
    out.occurredAt = new Date(instant).toISOString();
  }
  return out;
}

function validateValue(schema: Record<string, unknown>, key: string, value: unknown): void {
  const keys = isRecord(schema.keys) ? schema.keys : {};
  if (!(key in keys)) fail(422, "INVALID_MEMORY_VALUE", `unknown memory key "${key}"`, { field: "key" });
  const keyDef = keys[key];
  const schemaId = isRecord(keyDef) && typeof keyDef.schema === "string" ? keyDef.schema : undefined;
  const fieldSchema =
    schemaId && schema.id === schemaId ? schema : schema.schema && isRecord(schema.schema) ? schema.schema : schema;
  const fields = isRecord(fieldSchema.fields) ? fieldSchema.fields : undefined;
  if (!fields) return;
  if (!isRecord(value)) {
    fail(422, "INVALID_MEMORY_VALUE", "value must be an object", { field: "value" });
  }
  const embedded = findEmbeddedSecrets(value);
  if (embedded.length > 0) {
    fail(422, "INVALID_MEMORY_VALUE", "value must not embed credentials", { field: "value" });
  }
  for (const [field, rawDef] of Object.entries(fields)) {
    if (!isRecord(rawDef)) continue;
    const fieldValue = value[field];
    if (fieldValue === undefined) {
      fail(422, "INVALID_MEMORY_VALUE", `value.${field} is required`, { field: `value.${field}` });
    }
    const type = rawDef.type;
    if (type === "enum" && (!Array.isArray(rawDef.values) || !rawDef.values.includes(fieldValue))) {
      fail(422, "INVALID_MEMORY_VALUE", `value.${field} is not an allowed value`, { field: `value.${field}` });
    }
    if (type === "timeZone" && (typeof fieldValue !== "string" || fieldValue.length === 0 || fieldValue.length > 64)) {
      fail(422, "INVALID_MEMORY_VALUE", `value.${field} must be a time zone string`, { field: `value.${field}` });
    }
    if (type === "string" && typeof fieldValue !== "string") {
      fail(422, "INVALID_MEMORY_VALUE", `value.${field} must be a string`, { field: `value.${field}` });
    }
    if (type === "boolean" && typeof fieldValue !== "boolean") {
      fail(422, "INVALID_MEMORY_VALUE", `value.${field} must be a boolean`, { field: `value.${field}` });
    }
    if (type === "number" && (typeof fieldValue !== "number" || !Number.isFinite(fieldValue))) {
      fail(422, "INVALID_MEMORY_VALUE", `value.${field} must be a finite number`, { field: `value.${field}` });
    }
    if (type === "integer" && (typeof fieldValue !== "number" || !Number.isSafeInteger(fieldValue))) {
      fail(422, "INVALID_MEMORY_VALUE", `value.${field} must be an integer`, { field: `value.${field}` });
    }
  }
}

function recordView(row: RecordRow, includeSource = true): Record<string, unknown> {
  return {
    id: row.id,
    storeId: row.store_id,
    subject: { type: row.subject_type, id: row.subject_id },
    categoryId: row.category_id,
    categoryVersion: Number(row.category_version),
    key: row.key,
    generation: Number(row.generation),
    revision: Number(row.revision),
    value: row.value,
    ...(includeSource ? { source: row.source } : {}),
    recordedAt: ISO(row.recorded_at),
    validFrom: ISO(row.valid_from),
    ...(row.valid_to !== null ? { validTo: ISO(row.valid_to) } : {}),
    expiresAt: ISO(row.expires_at),
  };
}

function receiptView(row: ReceiptRow): Record<string, unknown> {
  if (row.kind === "forget") {
    return {
      id: row.record_id,
      operationId: row.operation_id,
      generation: Number(row.generation),
      revision: Number(row.revision),
      status: row.status ?? "pending",
      attempts: Number(row.attempts),
      ...(row.completed_at !== null ? { completedAt: ISO(row.completed_at) } : {}),
    };
  }
  return {
    id: row.record_id,
    operationId: row.operation_id,
    generation: Number(row.generation),
    revision: Number(row.revision),
  };
}

async function requireStore(db: Queryable, scope: MemoryRequestScope, storeId: unknown): Promise<StoreRow> {
  const id = requireString(storeId, "storeId");
  const rows = await queryRows<StoreRow>(
    db,
    `select id, status from memory_stores
     where tenant_id = $1 and id = $2 and project_id is not distinct from $3
       and environment_id is not distinct from $4`,
    [scope.tenantId, id, scope.projectId, scope.environmentId],
  );
  const row = rows[0];
  if (!row) fail(404, "MEMORY_STORE_NOT_FOUND", "memory store not found");
  if (row.status !== "active") fail(503, "MEMORY_STORE_UNAVAILABLE", "memory store is disabled");
  return row;
}

async function categoryFor(
  db: Queryable,
  tenantId: string,
  categoryId: unknown,
  version: unknown,
): Promise<CategoryRow> {
  const category = requireString(categoryId, "categoryId");
  const rows =
    version !== undefined && version !== null
      ? await queryRows<CategoryRow>(
          db,
          `select category_id, version, schema, keys, retention_days, recall, searchable_fields
           from memory_categories where tenant_id = $1 and category_id = $2 and version = $3 and status = 'published'`,
          [tenantId, category, version],
        )
      : await queryRows<CategoryRow>(
          db,
          `select category_id, version, schema, keys, retention_days, recall, searchable_fields
           from memory_categories where tenant_id = $1 and category_id = $2 and status = 'published'
           order by version desc limit 1`,
          [tenantId, category],
        );
  const row = rows[0];
  if (!row) fail(422, "MEMORY_CATEGORY_VERSION_MISSING", "published memory category version not found");
  if (isRecord(row.schema) && Array.isArray((row.schema as Record<string, unknown>).subjects)) {
    // subject compatibility is enforced at publish time and by the category contract.
  }
  return row;
}

function parseVersionHeader(header: string | undefined): { generation: number; revision: number } {
  if (!header) fail(428, "PRECONDITION_REQUIRED", "If-Match is required", { header: "If-Match" });
  const match = /^(?:W\/)?"?g(\d+)\.r(\d+)"?$/.exec(header.trim());
  if (!match) fail(400, "INVALID_PRECONDITION", 'If-Match must be formatted as "g<generation>.r<revision>"');
  return { generation: Number(match[1]), revision: Number(match[2]) };
}

function requireOperationId(value: string | undefined): string {
  if (!nonBlank(value)) {
    fail(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header is required", {
      header: "Idempotency-Key",
    });
  }
  return value;
}

function recordIdFor(
  scope: MemoryRequestScope,
  storeId: string,
  subject: MemorySubjectInput,
  categoryId: string,
  key: string,
): string {
  const digest = createHash("sha256")
    .update(
      canonicalManifestJson([
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        storeId,
        subject.type,
        subject.id,
        categoryId,
        key,
      ]),
    )
    .digest("hex");
  return `mem_${digest.slice(0, 32)}`;
}

async function existingReceipt(
  client: PoolClient,
  scope: MemoryRequestScope,
  storeId: string,
  principalId: string,
  operationId: string,
  kind: ReceiptRow["kind"],
  digest: string,
): Promise<ReceiptRow | undefined> {
  const result = await client.query<ReceiptRow>(
    `select * from memory_receipts
     where tenant_id = $1 and store_id = $2 and actor_principal_id = $3 and operation_id = $4`,
    [scope.tenantId, storeId, principalId, operationId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  if (row.kind !== kind || row.digest !== digest) {
    fail(409, "IDEMPOTENCY_KEY_REUSED", "idempotency key was used with different input or operation");
  }
  return row;
}

async function insertReceipt(
  client: PoolClient,
  input: {
    scope: MemoryRequestScope;
    storeId: string;
    principalId: string;
    operationId: string;
    kind: ReceiptRow["kind"];
    digest: string;
    recordId: string;
    generation: number;
    revision: number;
    status?: "pending";
  },
): Promise<void> {
  await client.query(
    `insert into memory_receipts(
       tenant_id, store_id, actor_principal_id, operation_id, kind, digest,
       record_id, generation, revision, status, attempts, completed_at
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, null)`,
    [
      input.scope.tenantId,
      input.storeId,
      input.principalId,
      input.operationId,
      input.kind,
      input.digest,
      input.recordId,
      input.generation,
      input.revision,
      input.status ?? null,
    ],
  );
}

async function insertActivity(
  client: PoolClient | Database,
  scope: MemoryRequestScope,
  input: {
    storeId: string;
    subjectType?: string;
    subjectId?: string;
    recordId?: string;
    categoryId?: string;
    categoryVersion?: number;
    key?: string;
    operation: string;
    outcome: string;
    principalId?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  const metadata = memoryActivityMetadata(input.metadata ?? {});
  await (client as { query: (text: string, values?: unknown[]) => Promise<unknown> }).query(
    `insert into memory_activity(
       tenant_id, project_id, environment_id, store_id, subject_type, subject_id,
       record_id, category_id, category_version, key, operation, outcome, metadata, principal_id
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14)`,
    [
      scope.tenantId,
      scope.projectId,
      scope.environmentId,
      input.storeId,
      input.subjectType ?? null,
      input.subjectId ?? null,
      input.recordId ?? null,
      input.categoryId ?? null,
      input.categoryVersion ?? null,
      input.key ?? null,
      input.operation,
      input.outcome,
      JSON.stringify(metadata),
      input.principalId ?? null,
    ],
  );
}

export async function rememberMemoryRecord(
  db: Database,
  scope: MemoryRequestScope,
  principalId: string,
  operationIdHeader: string | undefined,
  raw: unknown,
): Promise<Record<string, unknown>> {
  if (!isRecord(raw)) fail(422, "INVALID_MEMORY_VALUE", "body must be an object");
  const store = await requireStore(db, scope, raw.storeId);
  const subject = subjectOf(raw.subject);
  const category = await categoryFor(db, scope.tenantId, raw.categoryId, raw.categoryVersion);
  const key = requireString(raw.key, "key");
  validateValue({ ...category.schema, keys: category.keys }, key, raw.value);
  const source = sourceOf(raw.source);
  const retentionDays =
    raw.retentionDays === undefined ? Number(category.retention_days) : Number(raw.retentionDays);
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    fail(422, "INVALID_MEMORY_VALUE", "retentionDays must be a positive number", { field: "retentionDays" });
  }
  const operationId = requireOperationId(operationIdHeader);
  const digest = createHash("sha256")
    .update(
      canonicalManifestJson([
        "remember",
        scope,
        store.id,
        subject,
        category.category_id,
        category.version,
        key,
        raw.value,
        source,
        retentionDays,
      ]),
    )
    .digest("hex");
  const recordId = recordIdFor(scope, store.id, subject, category.category_id, key);
  return db.tx(async (client) => {
    const replay = await existingReceipt(client, scope, store.id, principalId, operationId, "remember", digest);
    if (replay) return receiptView(replay);
    const now = new Date();
    const existing = await client.query<RecordRow>(
      `select * from memory_records
       where tenant_id = $1 and store_id = $2 and subject_type = $3 and subject_id = $4
         and category_id = $5 and key = $6 for update`,
      [scope.tenantId, store.id, subject.type, subject.id, category.category_id, key],
    );
    const current = existing.rows[0];
    if (current?.state === "active" && new Date(current.expires_at).getTime() > now.getTime()) {
      fail(409, "MEMORY_RECORD_EXISTS", "an active memory record already exists for this key");
    }
    const generation = current ? Number(current.generation) + 1 : 1;
    const revision = current ? Number(current.revision) + 1 : 1;
    const expires = new Date(now.getTime() + retentionDays * 86_400_000);
    const actor = { principalId };
    if (current) {
      await client.query(
        `update memory_records
         set id = $1, category_version = $2, generation = $3, revision = $4, state = 'active',
             value = $5::jsonb, source = $6::jsonb, actor = $7::jsonb, recorded_at = $8,
             valid_from = $8, valid_to = null, expires_at = $9
         where tenant_id = $10 and store_id = $11 and subject_type = $12 and subject_id = $13
           and category_id = $14 and key = $15`,
        [
          recordId, category.version, generation, revision, JSON.stringify(raw.value),
          JSON.stringify(source), JSON.stringify(actor), now, expires,
          scope.tenantId, store.id, subject.type, subject.id, category.category_id, key,
        ],
      );
    } else {
      await client.query(
        `insert into memory_records(
           id, tenant_id, project_id, environment_id, store_id, subject_type, subject_id,
           category_id, category_version, key, generation, revision, state, value, source,
           actor, recorded_at, valid_from, valid_to, expires_at
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'active',$13::jsonb,$14::jsonb,$15::jsonb,$16,$16,null,$17)`,
        [
          recordId, scope.tenantId, scope.projectId, scope.environmentId, store.id,
          subject.type, subject.id, category.category_id, category.version, key,
          generation, revision, JSON.stringify(raw.value), JSON.stringify(source),
          JSON.stringify(actor), now, expires,
        ],
      );
    }
    await insertReceipt(client, {
      scope, storeId: store.id, principalId, operationId, kind: "remember", digest,
      recordId, generation, revision,
    });
    await insertActivity(client, scope, {
      storeId: store.id, subjectType: subject.type, subjectId: subject.id, recordId,
      categoryId: category.category_id, categoryVersion: category.version, key,
      operation: "remember", outcome: "committed", principalId,
    });
    return { id: recordId, operationId, generation, revision };
  });
}

export async function inspectMemoryRecord(
  db: Database,
  scope: MemoryRequestScope,
  recordId: string,
): Promise<Record<string, unknown>> {
  const rows = await queryRows<RecordRow>(
    db,
    `select * from memory_records
     where tenant_id = $1 and id = $2 and project_id is not distinct from $3
       and environment_id is not distinct from $4 and state = 'active' and expires_at > now()`,
    [scope.tenantId, recordId, scope.projectId, scope.environmentId],
  );
  const row = rows[0];
  if (!row) fail(404, "MEMORY_RECORD_NOT_FOUND", "memory record not found");
  await insertActivity(db, scope, {
    storeId: row.store_id,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    recordId: row.id,
    categoryId: row.category_id,
    categoryVersion: Number(row.category_version),
    key: row.key,
    operation: "inspect",
    outcome: "visible",
  });
  return recordView(row);
}

export async function correctMemoryRecord(
  db: Database,
  scope: MemoryRequestScope,
  principalId: string,
  recordId: string,
  ifMatch: string | undefined,
  operationIdHeader: string | undefined,
  raw: unknown,
): Promise<Record<string, unknown>> {
  if (!isRecord(raw)) fail(422, "INVALID_MEMORY_VALUE", "body must be an object");
  const expected = parseVersionHeader(ifMatch);
  const operationId = requireOperationId(operationIdHeader);
  const rawSource = sourceOf(raw.source);
  return db.tx(async (client) => {
    const found = await client.query<RecordRow>(
      `select * from memory_records
       where tenant_id = $1 and id = $2 and project_id is not distinct from $3
         and environment_id is not distinct from $4 for update`,
      [scope.tenantId, recordId, scope.projectId, scope.environmentId],
    );
    const row = found.rows[0];
    if (!row || row.state !== "active" || new Date(row.expires_at).getTime() <= Date.now()) {
      fail(404, "MEMORY_RECORD_NOT_FOUND", "memory record not found");
    }
    const category = await categoryFor(client, scope.tenantId, row.category_id, row.category_version);
    validateValue({ ...category.schema, keys: category.keys }, row.key, raw.value);
    const digest = createHash("sha256")
      .update(
        canonicalManifestJson([
          "correct", scope, row.store_id, recordId, expected, raw.value, rawSource,
          raw.retentionDays ?? null,
        ]),
      )
      .digest("hex");
    const replay = await existingReceipt(client, scope, row.store_id, principalId, operationId, "correct", digest);
    if (replay) return receiptView(replay);
    if (Number(row.generation) !== expected.generation || Number(row.revision) !== expected.revision) {
      fail(412, "MEMORY_VERSION_CONFLICT", "record version does not match If-Match", {
        expected: { generation: Number(row.generation), revision: Number(row.revision) },
      });
    }
    const retentionDays =
      raw.retentionDays === undefined ? Number(category.retention_days) : Number(raw.retentionDays);
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
      fail(422, "INVALID_MEMORY_VALUE", "retentionDays must be a positive number", { field: "retentionDays" });
    }
    const now = new Date();
    const revision = Number(row.revision) + 1;
    const expires = new Date(now.getTime() + retentionDays * 86_400_000);
    await client.query(
      `update memory_records
       set revision = $1, value = $2::jsonb, source = $3::jsonb, actor = $4::jsonb,
           valid_to = $5, recorded_at = $5, valid_from = $5, expires_at = $6
       where tenant_id = $7 and id = $8`,
      [
        revision, JSON.stringify(raw.value), JSON.stringify(rawSource),
        JSON.stringify({ principalId }), now, expires, scope.tenantId, recordId,
      ],
    );
    await insertReceipt(client, {
      scope, storeId: row.store_id, principalId, operationId, kind: "correct", digest,
      recordId, generation: Number(row.generation), revision,
    });
    await insertActivity(client, scope, {
      storeId: row.store_id, subjectType: row.subject_type, subjectId: row.subject_id,
      recordId, categoryId: row.category_id, categoryVersion: Number(row.category_version),
      key: row.key, operation: "correct", outcome: "committed", principalId,
    });
    return { id: recordId, operationId, generation: Number(row.generation), revision };
  });
}

export async function forgetMemoryRecord(
  db: Database,
  scope: MemoryRequestScope,
  principalId: string,
  recordId: string,
  ifMatch: string | undefined,
  operationIdHeader: string | undefined,
): Promise<Record<string, unknown>> {
  const expected = parseVersionHeader(ifMatch);
  const operationId = requireOperationId(operationIdHeader);
  return db.tx(async (client) => {
    const found = await client.query<RecordRow>(
      `select * from memory_records
       where tenant_id = $1 and id = $2 and project_id is not distinct from $3
         and environment_id is not distinct from $4 for update`,
      [scope.tenantId, recordId, scope.projectId, scope.environmentId],
    );
    const row = found.rows[0];
    if (!row) {
      fail(404, "MEMORY_RECORD_NOT_FOUND", "memory record not found");
    }
    const digest = createHash("sha256")
      .update(canonicalManifestJson(["forget", scope, row.store_id, recordId, expected]))
      .digest("hex");
    const replay = await existingReceipt(client, scope, row.store_id, principalId, operationId, "forget", digest);
    if (replay) return receiptView(replay);
    if (row.state !== "active" || new Date(row.expires_at).getTime() <= Date.now()) {
      fail(404, "MEMORY_RECORD_NOT_FOUND", "memory record not found");
    }
    if (Number(row.generation) !== expected.generation || Number(row.revision) !== expected.revision) {
      fail(412, "MEMORY_VERSION_CONFLICT", "record version does not match If-Match", {
        expected: { generation: Number(row.generation), revision: Number(row.revision) },
      });
    }
    await client.query(
      `update memory_records set state = 'forgotten', value = null where tenant_id = $1 and id = $2`,
      [scope.tenantId, recordId],
    );
    await insertReceipt(client, {
      scope, storeId: row.store_id, principalId, operationId, kind: "forget", digest,
      recordId, generation: Number(row.generation), revision: Number(row.revision),
      status: "pending",
    });
    await insertActivity(client, scope, {
      storeId: row.store_id, subjectType: row.subject_type, subjectId: row.subject_id,
      recordId, categoryId: row.category_id, categoryVersion: Number(row.category_version),
      key: row.key, operation: "forget", outcome: "pending-cleanup", principalId,
    });
    return {
      id: recordId,
      operationId,
      generation: Number(row.generation),
      revision: Number(row.revision),
      status: "pending",
      attempts: 0,
    };
  });
}

export async function memoryDeletionStatus(
  db: Database,
  scope: MemoryRequestScope,
  id: string,
): Promise<Record<string, unknown>> {
  const rows = await queryRows<ReceiptRow>(
    db,
    `select * from memory_receipts
     where tenant_id = $1 and kind = 'forget' and (record_id = $2 or operation_id = $2)
       and exists (
         select 1 from memory_stores ms
         where ms.tenant_id = memory_receipts.tenant_id and ms.id = memory_receipts.store_id
           and ms.project_id is not distinct from $3 and ms.environment_id is not distinct from $4
       )
     order by created_at desc limit 1`,
    [scope.tenantId, id, scope.projectId, scope.environmentId],
  );
  const row = rows[0];
  if (!row) fail(404, "MEMORY_DELETION_NOT_FOUND", "memory deletion not found");
  return receiptView(row);
}

function cursorSecret(secret: string): string {
  return secret;
}

export function encodeMemoryCursor(
  payload: Record<string, unknown>,
  secret: string,
): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", cursorSecret(secret)).update(body).digest("base64url");
  return `${body}.${signature}`;
}

function decodeMemoryCursor(
  cursor: string,
  expected: Record<string, unknown>,
  secret: string,
): number {
  const [body, signature] = cursor.split(".");
  if (!body || !signature) fail(400, "INVALID_CURSOR", "cursor is invalid");
  const actual = createHmac("sha256", secret).update(body).digest("base64url");
  const left = Buffer.from(actual);
  const right = Buffer.from(signature);
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    fail(400, "INVALID_CURSOR", "cursor signature is invalid");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    fail(400, "INVALID_CURSOR", "cursor is malformed");
  }
  if (!isRecord(parsed) || parsed.binding !== canonicalManifestJson(expected) || typeof parsed.offset !== "number") {
    fail(400, "INVALID_CURSOR", "cursor does not match this query or authorization scope");
  }
  return Math.max(0, Math.trunc(parsed.offset));
}

export async function listMemoryRecords(
  db: Database,
  scope: MemoryRequestScope,
  input: {
    storeId: string;
    subject?: MemorySubjectInput;
    categoryId?: string;
    limit?: number;
    cursor?: string;
    cursorSecret: string;
    principalId: string;
  },
): Promise<{ records: Record<string, unknown>[]; nextCursor: string | null; truncated: boolean }> {
  const store = await requireStore(db, scope, input.storeId);
  const limit = input.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    fail(422, "INVALID_MEMORY_VALUE", "limit must be an integer between 1 and 100", { field: "limit" });
  }
  const binding = {
    tenantId: scope.tenantId,
    principalId: input.principalId,
    storeId: store.id,
    subjectType: input.subject?.type ?? null,
    subjectId: input.subject?.id ?? null,
    categoryId: input.categoryId ?? null,
  };
  const offset = input.cursor
    ? decodeMemoryCursor(input.cursor, binding, input.cursorSecret)
    : 0;
  const conditions = [
    "tenant_id = $1",
    "project_id is not distinct from $2",
    "environment_id is not distinct from $3",
    "store_id = $4",
    "state = 'active'",
    "expires_at > now()",
  ];
  const params: unknown[] = [scope.tenantId, scope.projectId, scope.environmentId, store.id];
  if (input.subject) {
    params.push(input.subject.type, input.subject.id);
    conditions.push(`subject_type = $${params.length - 1}`, `subject_id = $${params.length}`);
  }
  if (input.categoryId) {
    params.push(input.categoryId);
    conditions.push(`category_id = $${params.length}`);
  }
  params.push(limit + 1, offset);
  const rowsAll = await queryRows<RecordRow>(
    db,
    `select * from memory_records
     where ${conditions.join(" and ")}
     order by recorded_at desc, id asc
     limit $${params.length - 1} offset $${params.length}`,
    params,
  );
  const rows = rowsAll.slice(0, limit);
  const truncated = rowsAll.length > limit;
  await insertActivity(db, scope, {
    storeId: store.id,
    subjectType: input.subject?.type,
    subjectId: input.subject?.id,
    operation: "list",
    outcome: "visible",
    principalId: input.principalId,
    metadata: { resultCount: rows.length, truncated },
  });
  return {
    records: rows.map((row) => recordView(row)),
    nextCursor: truncated ? encodeMemoryCursor({ ...binding, binding: canonicalManifestJson(binding), offset: offset + limit }, input.cursorSecret) : null,
    truncated,
  };
}

function fieldStrings(value: unknown, fields: readonly string[]): string[] {
  const out: string[] = [];
  for (const field of fields) {
    let current: unknown = value;
    for (const part of field.split(".")) {
      if (!isRecord(current)) {
        current = undefined;
        break;
      }
      current = current[part];
    }
    if (typeof current === "string") out.push(current);
  }
  return out;
}

function tokens(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function fieldsForCategory(category: CategoryRow, key: string): string[] {
  const sf = category.searchable_fields;
  const direct = sf[key];
  if (Array.isArray(direct)) return direct.filter((v): v is string => typeof v === "string");
  const nested = sf[category.category_id];
  if (isRecord(nested) && Array.isArray(nested[key])) {
    return nested[key].filter((v): v is string => typeof v === "string");
  }
  // Fall back to all textual schema fields for the key.
  const schema = category.schema as Record<string, unknown>;
  const fields = isRecord(schema.fields) ? Object.keys(schema.fields) : [];
  if (fields.length > 0) return fields;
  return [];
}

function formatRecord(row: RecordRow, value: unknown, estimatedTokens?: number, reasonCode?: string): Record<string, unknown> {
  const canonical = JSON.stringify(value);
  const formatted = `memory ${row.category_id}@${row.category_version} ${row.key} [g${row.generation}.r${row.revision}]: ${canonical}`;
  const tokensEstimate = Math.ceil(formatted.length / 4);
  return {
    ...recordView(row),
    value,
    reasonCode: reasonCode ?? "lexical-match",
    estimatedTokens: estimatedTokens ?? tokensEstimate,
    formatted,
  };
}

export async function recallMemoryRecords(
  db: Database,
  scope: MemoryRequestScope,
  principalId: string,
  raw: unknown,
): Promise<{ items: Record<string, unknown>[]; formatted: string; estimatedTokens: number; truncated: boolean }> {
  if (!isRecord(raw)) fail(422, "INVALID_MEMORY_VALUE", "body must be an object");
  const store = await requireStore(db, scope, raw.storeId);
  const subject = subjectOf(raw.subject);
  const text = raw.text === undefined ? "" : raw.text;
  if (typeof text !== "string") fail(422, "INVALID_MEMORY_VALUE", "text must be a string", { field: "text" });
  const explicit: Array<{ categoryId: string; key: string }> = [];
  if (raw.keys !== undefined) {
    if (!Array.isArray(raw.keys)) fail(422, "INVALID_MEMORY_VALUE", "keys must be an array", { field: "keys" });
    for (const [index, entry] of raw.keys.entries()) {
      if (!isRecord(entry)) fail(422, "INVALID_MEMORY_VALUE", "keys entries must be objects", { field: `keys[${index}]` });
      explicit.push({
        categoryId: requireString(entry.categoryId, `keys[${index}].categoryId`),
        key: requireString(entry.key, `keys[${index}].key`),
      });
    }
  }
  const categories = Array.isArray(raw.categories)
    ? raw.categories.map((c) => requireString(c, "categories"))
    : undefined;
  const terms = [...new Set(tokens(text))].sort();
  if (explicit.length === 0 && terms.length === 0) {
    return { items: [], formatted: "", estimatedTokens: 0, truncated: false };
  }
  const rows = await queryRows<RecordRow>(
    db,
    `select * from memory_records
     where tenant_id = $1 and project_id is not distinct from $2 and environment_id is not distinct from $3
       and store_id = $4 and subject_type = $5 and subject_id = $6
       and state = 'active' and expires_at > now()`,
    [scope.tenantId, scope.projectId, scope.environmentId, store.id, subject.type, subject.id],
  );
  const categoryCache = new Map<string, CategoryRow>();
  const explicitSet = new Set(explicit.map((e) => `${e.categoryId}\0${e.key}`));
  const candidates: Array<{ row: RecordRow; explicit: boolean; matched: number; recordedMs: number }> = [];
  for (const row of rows) {
    if (categories && !categories.includes(row.category_id)) continue;
    const categoryKey = `${row.category_id}@${row.category_version}`;
    let category = categoryCache.get(categoryKey);
    if (!category) {
      const c = await queryRows<CategoryRow>(
        db,
        `select category_id, version, schema, keys, retention_days, recall, searchable_fields
         from memory_categories where tenant_id = $1 and category_id = $2 and version = $3`,
        [scope.tenantId, row.category_id, row.category_version],
      );
      if (!c[0]) continue;
      category = c[0];
      categoryCache.set(categoryKey, category);
    }
    const isExplicit = explicitSet.has(`${row.category_id}\0${row.key}`);
    let matched = 0;
    if (terms.length > 0) {
      const fields = fieldsForCategory(category, row.key);
      const hay = new Set<string>();
      for (const textValue of fieldStrings(row.value, fields)) {
        for (const token of tokens(textValue)) hay.add(token);
      }
      for (const term of terms) if (hay.has(term)) matched += 1;
    }
    if (!isExplicit && matched === 0) continue;
    candidates.push({
      row,
      explicit: isExplicit,
      matched,
      recordedMs: new Date(row.recorded_at).getTime(),
    });
  }
  candidates.sort((a, b) => {
    if (a.explicit !== b.explicit) return a.explicit ? -1 : 1;
    if (a.matched !== b.matched) return b.matched - a.matched;
    if (a.recordedMs !== b.recordedMs) return b.recordedMs - a.recordedMs;
    return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
  });
  const limit = raw.limit === undefined ? 10 : Number(raw.limit);
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 100) {
    fail(422, "INVALID_MEMORY_VALUE", "limit must be an integer between 0 and 100", { field: "limit" });
  }
  const maxTokens = raw.maxTokens === undefined ? 2048 : Number(raw.maxTokens);
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) {
    fail(422, "INVALID_MEMORY_VALUE", "maxTokens must be a non-negative integer", { field: "maxTokens" });
  }
  const items: Record<string, unknown>[] = [];
  const formattedLines: string[] = [];
  let usedTokens = 0;
  let truncated = candidates.length > limit;
  for (const candidate of candidates) {
    if (items.length >= limit) break;
    const value = candidate.row.value;
    const reason =
      candidate.explicit && candidate.matched > 0
        ? "explicit-key+lexical"
        : candidate.explicit
          ? "explicit-key"
          : "lexical-match";
    const item = formatRecord(candidate.row, value, undefined, reason);
    const line = String(item.formatted);
    const nextFormatted = formattedLines.length === 0 ? line : `${formattedLines.join("\n")}\n${line}`;
    const nextTokens = Math.ceil(nextFormatted.length / 4);
    if (nextTokens > maxTokens) {
      truncated = true;
      continue;
    }
    usedTokens = nextTokens;
    formattedLines.push(line);
    items.push({ ...item, estimatedTokens: Math.ceil(line.length / 4) });
  }
  await insertActivity(db, scope, {
    storeId: store.id,
    subjectType: subject.type,
    subjectId: subject.id,
    operation: "recall",
    outcome: "visible",
    principalId,
    metadata: { resultCount: items.length, truncated },
  });
  return {
    items,
    formatted: formattedLines.join("\n"),
    estimatedTokens: usedTokens,
    truncated,
  };
}

export async function listMemoryActivity(
  db: Database,
  scope: MemoryRequestScope,
  input: { storeId?: string; subject?: MemorySubjectInput; recordId?: string; limit?: number },
): Promise<Record<string, unknown>[]> {
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    fail(422, "INVALID_MEMORY_VALUE", "limit must be an integer between 1 and 200", { field: "limit" });
  }
  const conditions = [
    "tenant_id = $1",
    "project_id is not distinct from $2",
    "environment_id is not distinct from $3",
  ];
  const params: unknown[] = [scope.tenantId, scope.projectId, scope.environmentId];
  if (input.storeId) {
    params.push(input.storeId);
    conditions.push(`store_id = $${params.length}`);
  }
  if (input.subject) {
    params.push(input.subject.type, input.subject.id);
    conditions.push(`subject_type = $${params.length - 1}`, `subject_id = $${params.length}`);
  }
  if (input.recordId) {
    params.push(input.recordId);
    conditions.push(`record_id = $${params.length}`);
  }
  params.push(limit);
  const rows = await queryRows<{
    id: string;
    store_id: string;
    subject_type: string | null;
    subject_id: string | null;
    record_id: string | null;
    category_id: string | null;
    category_version: number | null;
    key: string | null;
    operation: string;
    outcome: string;
    metadata: Record<string, unknown>;
    principal_id: string | null;
    created_at: Date | string;
  }>(
    db,
    `select id, store_id, subject_type, subject_id, record_id, category_id, category_version,
            key, operation, outcome, metadata, principal_id, created_at
     from memory_activity where ${conditions.join(" and ")}
     order by id desc limit $${params.length}`,
    params,
  );
  return rows.map((row) => ({
    id: String(row.id),
    storeId: row.store_id,
    ...(row.subject_type ? { subject: { type: row.subject_type, id: row.subject_id } } : {}),
    ...(row.record_id ? { recordId: row.record_id } : {}),
    ...(row.category_id ? { categoryId: row.category_id, categoryVersion: row.category_version } : {}),
    ...(row.key ? { key: row.key } : {}),
    operation: row.operation,
    outcome: row.outcome,
    metadata: memoryActivityMetadata(row.metadata ?? {}),
    ...(row.principal_id ? { principalId: row.principal_id } : {}),
    createdAt: ISO(row.created_at),
  }));
}
