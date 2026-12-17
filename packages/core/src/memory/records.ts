import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  MemoryReceipt,
  RecallItem,
  SourceRef,
  VisibleRecord,
} from "@kasitek/memory";
import { canonicalManifestJson } from "../applications.js";
import { memoryActivityMetadata } from "./auth.js";
import {
  categoryRetentionBase,
  createAgentsMemoryClientFactory,
  loadPublishedMemoryCategory,
  mapMemoryLibraryError,
  type AgentsMemoryCategoryRow,
  type AgentsMemoryClientFactory,
  type CreateSubjectBoundMemoryClientInput,
  type MemoryRequestScope,
  type MemorySubjectInput,
  type SubjectBoundMemoryClient,
} from "./client.js";
import { MemoryControlPlaneError } from "./control-plane.js";

export type { MemoryRequestScope, MemorySubjectInput } from "./client.js";

export { createAgentsMemoryClientFactory };

const LIST_SCAN_LIMIT = 10_000;
const DEFAULT_RECALL_LIMIT = 10;
const DEFAULT_RECALL_MAX_TOKENS = 2048;

const ISO = (v: unknown): string =>
  v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString();
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonBlank = (v: unknown): v is string =>
  typeof v === "string" && v.trim().length > 0 && v === v.trim();

function fail(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new MemoryControlPlaneError(status, code, message, details);
}

function requireString(value: unknown, field: string): string {
  if (!nonBlank(value)) {
    fail(422, "INVALID_MEMORY_VALUE", `${field} must be a non-blank string`, { field });
  }
  return value;
}

function subjectOf(raw: unknown): MemorySubjectInput {
  if (!isRecord(raw)) {
    fail(422, "INVALID_MEMORY_VALUE", "subject must be an object", { field: "subject" });
  }
  return {
    type: requireString(raw.type, "subject.type"),
    id: requireString(raw.id, "subject.id"),
  };
}

function sourceOf(raw: unknown): SourceRef {
  if (!isRecord(raw)) {
    fail(422, "INVALID_MEMORY_VALUE", "source must be an object", { field: "source" });
  }
  const type = requireString(raw.type, "source.type");
  const id = requireString(raw.id, "source.id");
  if (raw.occurredAt !== undefined) {
    const instant = requireString(raw.occurredAt, "source.occurredAt");
    if (Number.isNaN(Date.parse(instant))) {
      fail(422, "INVALID_MEMORY_VALUE", "source.occurredAt must be an ISO timestamp", {
        field: "source.occurredAt",
      });
    }
    return { type, id, occurredAt: new Date(instant).toISOString() };
  }
  return { type, id };
}

function parseVersionHeader(
  header: string | undefined,
): { generation: number; revision: number } {
  if (!header) fail(428, "PRECONDITION_REQUIRED", "If-Match is required", { header: "If-Match" });
  const match = /^(?:W\/)?"?g(\d+)\.r(\d+)"?$/.exec(header.trim());
  if (!match) {
    fail(
      400,
      "INVALID_PRECONDITION",
      'If-Match must be formatted as "g<generation>.r<revision>"',
    );
  }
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

interface RecordRefRow extends Record<string, unknown> {
  record_id: string;
  store_id: string;
  subject_type: string;
  subject_id: string;
  category_id: string;
  category_version: number;
  key: string;
}

interface ActivityInsert {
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
}

async function insertActivity(
  db: AgentsMemoryClientFactory["db"],
  scope: MemoryRequestScope,
  input: ActivityInsert,
): Promise<void> {
  const metadata = memoryActivityMetadata(input.metadata ?? {});
  await db.query(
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

async function insertOperationActivityOnce(
  db: AgentsMemoryClientFactory["db"],
  scope: MemoryRequestScope,
  operationId: string,
  input: ActivityInsert,
): Promise<void> {
  const existing = await db.one<{ id: string }>(
    `select id from memory_activity
     where tenant_id = $1 and project_id is not distinct from $2
       and environment_id is not distinct from $3 and store_id = $4
       and operation = $5 and metadata->>'operationId' = $6
     limit 1`,
    [scope.tenantId, scope.projectId, scope.environmentId, input.storeId, input.operation, operationId],
  );
  if (existing) return;
  await insertActivity(db, scope, {
    ...input,
    metadata: { ...(input.metadata ?? {}), operationId },
  });
}

async function findRecordRef(
  db: AgentsMemoryClientFactory["db"],
  scope: MemoryRequestScope,
  recordId: string,
): Promise<RecordRefRow | undefined> {
  return db.one<RecordRefRow>(
    `select record_id, store_id, subject_type, subject_id, category_id, category_version, key
     from memory_record_refs
     where tenant_id = $1 and record_id = $2
       and project_id is not distinct from $3 and environment_id is not distinct from $4
     limit 1`,
    [scope.tenantId, recordId, scope.projectId, scope.environmentId],
  );
}

async function findRecordRefByOperationId(
  db: AgentsMemoryClientFactory["db"],
  scope: MemoryRequestScope,
  operationId: string,
): Promise<RecordRefRow | undefined> {
  return db.one<RecordRefRow>(
    `select r.record_id, r.store_id, r.subject_type, r.subject_id,
            r.category_id, r.category_version, r.key
     from memory_activity a
     join memory_record_refs r
       on r.tenant_id = a.tenant_id and r.record_id = a.record_id
     where a.tenant_id = $1 and a.project_id is not distinct from $2
       and a.environment_id is not distinct from $3
       and a.operation = 'forget' and a.metadata->>'operationId' = $4
     order by a.id desc limit 1`,
    [scope.tenantId, scope.projectId, scope.environmentId, operationId],
  );
}

async function upsertRecordRef(
  db: AgentsMemoryClientFactory["db"],
  scope: MemoryRequestScope,
  input: {
    storeId: string;
    recordId: string;
    subject: MemorySubjectInput;
    categoryId: string;
    categoryVersion: number;
    key: string;
  },
): Promise<void> {
  await db.query(
    `insert into memory_record_refs(
       tenant_id, project_id, environment_id, store_id, record_id,
       subject_type, subject_id, category_id, category_version, key
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     on conflict (tenant_id, record_id) do update set
       project_id = excluded.project_id,
       environment_id = excluded.environment_id,
       store_id = excluded.store_id,
       subject_type = excluded.subject_type,
       subject_id = excluded.subject_id,
       category_id = excluded.category_id,
       category_version = excluded.category_version,
       key = excluded.key,
       updated_at = now()`,
    [
      scope.tenantId,
      scope.projectId,
      scope.environmentId,
      input.storeId,
      input.recordId,
      input.subject.type,
      input.subject.id,
      input.categoryId,
      input.categoryVersion,
      input.key,
    ],
  );
}

async function openClient(
  memory: AgentsMemoryClientFactory,
  input: CreateSubjectBoundMemoryClientInput,
): Promise<SubjectBoundMemoryClient> {
  try {
    return await memory.createClient(input);
  } catch (error) {
    mapMemoryLibraryError(error);
  }
}

function refForClient(ref: RecordRefRow): {
  storeId: string;
  subject: MemorySubjectInput;
  categories: { categoryId: string; version: number }[];
} {
  return {
    storeId: ref.store_id,
    subject: { type: ref.subject_type, id: ref.subject_id },
    categories: [{ categoryId: ref.category_id, version: Number(ref.category_version) }],
  };
}

function legacyRecordView(
  record: Pick<
    VisibleRecord,
    | "id"
    | "subject"
    | "category"
    | "categoryVersion"
    | "key"
    | "generation"
    | "revision"
    | "value"
    | "source"
    | "recordedAt"
    | "validFrom"
    | "validTo"
    | "expiresAt"
  >,
  storeId: string,
): Record<string, unknown> {
  return {
    id: record.id,
    storeId,
    subject: { type: record.subject.type, id: record.subject.id },
    categoryId: record.category,
    categoryVersion: Number(record.categoryVersion),
    key: record.key,
    generation: Number(record.generation),
    revision: Number(record.revision),
    value: record.value,
    ...(record.source !== undefined ? { source: record.source } : {}),
    recordedAt: ISO(record.recordedAt),
    validFrom: ISO(record.validFrom),
    ...(record.validTo !== undefined ? { validTo: ISO(record.validTo) } : {}),
    expiresAt: ISO(record.expiresAt),
  };
}

function legacyRecallItem(item: RecallItem, storeId: string): Record<string, unknown> {
  return {
    id: item.id,
    storeId,
    subject: undefined, // filled by caller from the bound client
    categoryId: item.category,
    categoryVersion: Number(item.categoryVersion),
    key: item.key,
    generation: Number(item.generation),
    revision: Number(item.revision),
    value: item.value,
    ...(item.source !== undefined ? { source: item.source } : {}),
    recordedAt: ISO(item.recordedAt),
    validFrom: ISO(item.validFrom),
    ...(item.validTo !== undefined ? { validTo: ISO(item.validTo) } : {}),
    expiresAt: ISO(item.expiresAt),
    reasonCode: item.reasonCode,
    estimatedTokens: item.estimatedTokens,
    formatted: item.formatted,
  };
}

function receiptView(receipt: MemoryReceipt): Record<string, unknown> {
  return {
    id: receipt.id,
    operationId: receipt.operationId,
    generation: receipt.generation,
    revision: receipt.revision,
  };
}

function validateRequestedRetention(
  category: AgentsMemoryCategoryRow,
  key: string,
  raw: unknown,
): number | undefined {
  if (raw === undefined) return undefined;
  const requested = Number(raw);
  if (!Number.isFinite(requested) || requested <= 0) {
    fail(422, "INVALID_MEMORY_VALUE", "retentionDays must be a positive number", {
      field: "retentionDays",
    });
  }
  const base = categoryRetentionBase(category, key);
  if (base !== undefined && requested > base) {
    fail(422, "INVALID_MEMORY_VALUE", "retentionDays cannot exceed the category retention", {
      field: "retentionDays",
      maxRetentionDays: base,
    });
  }
  return requested;
}

export async function rememberMemoryRecord(
  memory: AgentsMemoryClientFactory,
  scope: MemoryRequestScope,
  principalId: string,
  operationIdHeader: string | undefined,
  raw: unknown,
): Promise<Record<string, unknown>> {
  if (!isRecord(raw)) fail(422, "INVALID_MEMORY_VALUE", "body must be an object");
  const storeId = requireString(raw.storeId, "storeId");
  const subject = subjectOf(raw.subject);
  const categoryId = requireString(raw.categoryId, "categoryId");
  if (
    raw.categoryVersion !== undefined &&
    (typeof raw.categoryVersion !== "number" ||
      !Number.isSafeInteger(raw.categoryVersion) ||
      raw.categoryVersion < 1)
  ) {
    fail(422, "INVALID_MEMORY_VALUE", "categoryVersion must be a positive integer", {
      field: "categoryVersion",
    });
  }
  const key = requireString(raw.key, "key");
  const source = sourceOf(raw.source);
  const operationId = requireOperationId(operationIdHeader);
  const category = await loadPublishedMemoryCategory(
    memory.db,
    scope.tenantId,
    categoryId,
    raw.categoryVersion as number | undefined,
  );
  if (!category) {
    fail(422, "MEMORY_CATEGORY_VERSION_MISSING", "published memory category version not found");
  }
  const retentionDays = validateRequestedRetention(category, key, raw.retentionDays);
  const bound = await openClient(memory, {
    scope,
    storeId,
    principalId,
    subject,
    categories: [{ categoryId: category.category_id, version: Number(category.version) }],
    operations: ["remember"],
    ...(retentionDays !== undefined ? { retentionDays } : {}),
  });
  let receipt: MemoryReceipt;
  try {
    receipt = await bound.client.remember(
      { category: categoryId, key },
      raw.value,
      source,
      operationId,
    );
  } catch (error) {
    mapMemoryLibraryError(error);
  }
  await upsertRecordRef(memory.db, scope, {
    storeId,
    recordId: receipt.id,
    subject,
    categoryId: category.category_id,
    categoryVersion: Number(category.version),
    key,
  });
  await insertOperationActivityOnce(memory.db, scope, operationId, {
    storeId,
    subjectType: subject.type,
    subjectId: subject.id,
    recordId: receipt.id,
    categoryId: category.category_id,
    categoryVersion: Number(category.version),
    key,
    operation: "remember",
    outcome: "committed",
    principalId,
    metadata: {
      generation: receipt.generation,
      revision: receipt.revision,
      categoryVersion: Number(category.version),
      key,
    },
  });
  return receiptView(receipt);
}

export async function inspectMemoryRecord(
  memory: AgentsMemoryClientFactory,
  scope: MemoryRequestScope,
  principalId: string,
  recordId: string,
): Promise<Record<string, unknown>> {
  const ref = await findRecordRef(memory.db, scope, recordId);
  if (!ref) fail(404, "MEMORY_RECORD_NOT_FOUND", "memory record not found");
  const { storeId, subject, categories } = refForClient(ref);
  const bound = await openClient(memory, {
    scope,
    storeId,
    principalId,
    subject,
    categories,
    operations: ["inspect"],
  });
  let record: VisibleRecord;
  try {
    record = await bound.client.inspect(recordId);
  } catch (error) {
    mapMemoryLibraryError(error);
  }
  await insertActivity(memory.db, scope, {
    storeId,
    subjectType: ref.subject_type,
    subjectId: ref.subject_id,
    recordId,
    categoryId: ref.category_id,
    categoryVersion: Number(ref.category_version),
    key: ref.key,
    operation: "inspect",
    outcome: "visible",
    principalId,
  });
  return legacyRecordView(record, storeId);
}

export async function correctMemoryRecord(
  memory: AgentsMemoryClientFactory,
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
  const source = sourceOf(raw.source);
  const ref = await findRecordRef(memory.db, scope, recordId);
  if (!ref) fail(404, "MEMORY_RECORD_NOT_FOUND", "memory record not found");
  const category = await loadPublishedMemoryCategory(
    memory.db,
    scope.tenantId,
    ref.category_id,
    Number(ref.category_version),
  );
  if (!category) {
    fail(422, "MEMORY_CATEGORY_VERSION_MISSING", "published memory category version not found");
  }
  const retentionDays = validateRequestedRetention(category, ref.key, raw.retentionDays);
  const { storeId, subject, categories } = refForClient(ref);
  const bound = await openClient(memory, {
    scope,
    storeId,
    principalId,
    subject,
    categories,
    operations: ["correct"],
    ...(retentionDays !== undefined ? { retentionDays } : {}),
  });
  let receipt: MemoryReceipt;
  try {
    receipt = await bound.client.correct(
      recordId,
      { generation: expected.generation, revision: expected.revision },
      raw.value,
      source,
      operationId,
    );
  } catch (error) {
    mapMemoryLibraryError(error);
  }
  await insertOperationActivityOnce(memory.db, scope, operationId, {
    storeId,
    subjectType: ref.subject_type,
    subjectId: ref.subject_id,
    recordId,
    categoryId: ref.category_id,
    categoryVersion: Number(ref.category_version),
    key: ref.key,
    operation: "correct",
    outcome: "committed",
    principalId,
    metadata: {
      generation: receipt.generation,
      revision: receipt.revision,
      categoryVersion: Number(ref.category_version),
      key: ref.key,
    },
  });
  return receiptView(receipt);
}

export async function forgetMemoryRecord(
  memory: AgentsMemoryClientFactory,
  scope: MemoryRequestScope,
  principalId: string,
  recordId: string,
  ifMatch: string | undefined,
  operationIdHeader: string | undefined,
): Promise<Record<string, unknown>> {
  const expected = parseVersionHeader(ifMatch);
  const operationId = requireOperationId(operationIdHeader);
  const ref = await findRecordRef(memory.db, scope, recordId);
  if (!ref) fail(404, "MEMORY_RECORD_NOT_FOUND", "memory record not found");
  const { storeId, subject, categories } = refForClient(ref);
  const bound = await openClient(memory, {
    scope,
    storeId,
    principalId,
    subject,
    categories,
    operations: ["forget"],
  });
  let receipt;
  try {
    receipt = await bound.client.forget(
      recordId,
      { generation: expected.generation, revision: expected.revision },
      operationId,
    );
  } catch (error) {
    mapMemoryLibraryError(error);
  }
  await insertOperationActivityOnce(memory.db, scope, operationId, {
    storeId,
    subjectType: ref.subject_type,
    subjectId: ref.subject_id,
    recordId,
    categoryId: ref.category_id,
    categoryVersion: Number(ref.category_version),
    key: ref.key,
    operation: "forget",
    outcome: "pending-cleanup",
    principalId,
    metadata: {
      generation: receipt.generation,
      revision: receipt.revision,
      status: receipt.status,
      attempts: receipt.attempts,
    },
  });
  return { ...receipt };
}

export async function memoryDeletionStatus(
  memory: AgentsMemoryClientFactory,
  scope: MemoryRequestScope,
  principalId: string,
  id: string,
): Promise<Record<string, unknown>> {
  let ref = await findRecordRef(memory.db, scope, id);
  if (!ref) ref = await findRecordRefByOperationId(memory.db, scope, id);
  if (!ref) fail(404, "MEMORY_DELETION_NOT_FOUND", "memory deletion not found");
  const { storeId, subject, categories } = refForClient(ref);
  const bound = await openClient(memory, {
    scope,
    storeId,
    principalId,
    subject,
    categories,
    operations: ["inspect-deletion"],
  });
  try {
    const receipt = await bound.client.deletionStatus(ref.record_id);
    return { ...receipt };
  } catch (error) {
    mapMemoryLibraryError(error, "deletion");
  }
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
  if (
    !isRecord(parsed) ||
    parsed.binding !== canonicalManifestJson(expected) ||
    typeof parsed.offset !== "number"
  ) {
    fail(400, "INVALID_CURSOR", "cursor does not match this query or authorization scope");
  }
  return Math.max(0, Math.trunc(parsed.offset));
}

function compareRecordedDesc(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): number {
  const leftTime = Date.parse(String(left.recordedAt));
  const rightTime = Date.parse(String(right.recordedAt));
  if (leftTime !== rightTime) return rightTime - leftTime;
  const leftId = String(left.id);
  const rightId = String(right.id);
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

export async function listMemoryRecords(
  memory: AgentsMemoryClientFactory,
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
  const store = await memory.loadStore(scope, input.storeId);
  const limit = input.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    fail(422, "INVALID_MEMORY_VALUE", "limit must be an integer between 1 and 100", {
      field: "limit",
    });
  }
  const binding = {
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    principalId: input.principalId,
    storeId: store.id,
    subjectType: input.subject?.type ?? null,
    subjectId: input.subject?.id ?? null,
    categoryId: input.categoryId ?? null,
  };
  const offset = input.cursor
    ? decodeMemoryCursor(input.cursor, binding, input.cursorSecret)
    : 0;
  let subjects: MemorySubjectInput[];
  if (input.subject) {
    subjects = [input.subject];
  } else {
    const rows = await memory.db.query<{ subject_type: string; subject_id: string }>(
      `select distinct subject_type, subject_id
       from memory_record_refs
       where tenant_id = $1 and project_id is not distinct from $2
         and environment_id is not distinct from $3 and store_id = $4
         ${input.categoryId ? "and category_id = $5" : ""}
       order by subject_type, subject_id`,
      input.categoryId
        ? [scope.tenantId, scope.projectId, scope.environmentId, store.id, input.categoryId]
        : [scope.tenantId, scope.projectId, scope.environmentId, store.id],
    );
    subjects = rows.map((row) => ({ type: row.subject_type, id: row.subject_id }));
  }
  const all: Record<string, unknown>[] = [];
  for (const subject of subjects) {
    const bound = await openClient(memory, {
      scope,
      storeId: store.id,
      principalId: input.principalId,
      subject,
      operations: ["list"],
      limits: {
        maxEntries: LIST_SCAN_LIMIT,
        maxTokens: 1,
        candidateWindow: LIST_SCAN_LIMIT,
      },
    });
    let page;
    try {
      page = await bound.client.list({
        ...(input.categoryId ? { categories: [input.categoryId] } : {}),
        limit: LIST_SCAN_LIMIT,
      });
    } catch (error) {
      mapMemoryLibraryError(error);
    }
    for (const record of page.records) {
      all.push(legacyRecordView(record, store.id));
    }
  }
  all.sort(compareRecordedDesc);
  const pageRecords = all.slice(offset, offset + limit);
  const truncated = all.length > offset + limit;
  await insertActivity(memory.db, scope, {
    storeId: store.id,
    ...(input.subject
      ? { subjectType: input.subject.type, subjectId: input.subject.id }
      : {}),
    operation: "list",
    outcome: "visible",
    principalId: input.principalId,
    metadata: { resultCount: pageRecords.length, truncated },
  });
  return {
    records: pageRecords,
    nextCursor: truncated
      ? encodeMemoryCursor(
          {
            ...binding,
            binding: canonicalManifestJson(binding),
            offset: offset + limit,
          },
          input.cursorSecret,
        )
      : null,
    truncated,
  };
}

export async function recallMemoryRecords(
  memory: AgentsMemoryClientFactory,
  scope: MemoryRequestScope,
  principalId: string,
  raw: unknown,
): Promise<{
  items: Record<string, unknown>[];
  formatted: string;
  estimatedTokens: number;
  truncated: boolean;
}> {
  if (!isRecord(raw)) fail(422, "INVALID_MEMORY_VALUE", "body must be an object");
  const storeId = requireString(raw.storeId, "storeId");
  const subject = subjectOf(raw.subject);
  const text = raw.text === undefined ? "" : raw.text;
  if (typeof text !== "string") {
    fail(422, "INVALID_MEMORY_VALUE", "text must be a string", { field: "text" });
  }
  let keys: Array<{ categoryId: string; key: string }> | undefined;
  if (raw.keys !== undefined) {
    if (!Array.isArray(raw.keys)) {
      fail(422, "INVALID_MEMORY_VALUE", "keys must be an array", { field: "keys" });
    }
    keys = raw.keys.map((entry, index) => {
      if (!isRecord(entry)) {
        fail(422, "INVALID_MEMORY_VALUE", "keys entries must be objects", {
          field: `keys[${index}]`,
        });
      }
      return {
        categoryId: requireString(entry.categoryId, `keys[${index}].categoryId`),
        key: requireString(entry.key, `keys[${index}].key`),
      };
    });
  }
  let categories: string[] | undefined;
  if (raw.categories !== undefined) {
    if (!Array.isArray(raw.categories)) {
      fail(422, "INVALID_MEMORY_VALUE", "categories must be an array", { field: "categories" });
    }
    categories = raw.categories.map((entry) => requireString(entry, "categories"));
  }
  const limit = raw.limit === undefined ? DEFAULT_RECALL_LIMIT : Number(raw.limit);
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 100) {
    fail(422, "INVALID_MEMORY_VALUE", "limit must be an integer between 0 and 100", {
      field: "limit",
    });
  }
  const maxTokens =
    raw.maxTokens === undefined ? DEFAULT_RECALL_MAX_TOKENS : Number(raw.maxTokens);
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) {
    fail(422, "INVALID_MEMORY_VALUE", "maxTokens must be a non-negative integer", {
      field: "maxTokens",
    });
  }
  const bound = await openClient(memory, {
    scope,
    storeId,
    principalId,
    subject,
    operations: ["recall"],
    limits: {
      maxEntries: Math.max(1, limit),
      maxTokens,
      candidateWindow: 200,
    },
  });
  let page;
  try {
    page = await bound.client.recall({
      ...(keys !== undefined ? { keys } : {}),
      ...(text.length > 0 ? { text } : {}),
      ...(categories !== undefined ? { categories } : {}),
      limit,
      maxTokens,
    });
  } catch (error) {
    mapMemoryLibraryError(error);
  }
  const items = page.items.map((item) => ({
    ...legacyRecallItem(item, storeId),
    subject: { type: subject.type, id: subject.id },
  }));
  await insertActivity(memory.db, scope, {
    storeId,
    subjectType: subject.type,
    subjectId: subject.id,
    operation: "recall",
    outcome: "visible",
    principalId,
    metadata: { resultCount: items.length, truncated: page.truncated },
  });
  return {
    items,
    formatted: page.formatted,
    estimatedTokens: page.estimatedTokens,
    truncated: page.truncated,
  };
}

export async function listMemoryActivity(
  db: AgentsMemoryClientFactory["db"],
  scope: MemoryRequestScope,
  input: { storeId?: string; subject?: MemorySubjectInput; recordId?: string; limit?: number },
): Promise<Record<string, unknown>[]> {
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    fail(422, "INVALID_MEMORY_VALUE", "limit must be an integer between 1 and 200", {
      field: "limit",
    });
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
  const rows = await db.query<{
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
    `select id, store_id, subject_type, subject_id, record_id, category_id, category_version,
            key, operation, outcome, metadata, principal_id, created_at
     from memory_activity where ${conditions.join(" and ")}
     order by id desc limit $${params.length}`,
    params,
  );
  return rows.map((row) => ({
    id: String(row.id),
    storeId: row.store_id,
    ...(row.subject_type
      ? { subject: { type: row.subject_type, id: row.subject_id } }
      : {}),
    ...(row.record_id ? { recordId: row.record_id } : {}),
    ...(row.category_id
      ? { categoryId: row.category_id, categoryVersion: row.category_version }
      : {}),
    ...(row.key ? { key: row.key } : {}),
    operation: row.operation,
    outcome: row.outcome,
    metadata: memoryActivityMetadata(row.metadata ?? {}),
    ...(row.principal_id ? { principalId: row.principal_id } : {}),
    createdAt: ISO(row.created_at),
  }));
}
