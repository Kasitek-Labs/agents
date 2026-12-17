import type { Database } from "../../../db/src/db.js";
import {
  deriveRecordId,
  type ImportedMemoryReceipt,
  type ImportedMemoryRecordRequest,
  type MemoryStore,
} from "@kasitek/memory";
import { resolveStoredSecret } from "../secrets.js";
import { memoryScopeForRequest, type MemoryRequestScope } from "./client.js";

export interface LegacyMemoryImportReport {
  storesProcessed: number;
  recordsScanned: number;
  recordsImported: number;
  recordsAlreadyPresent: number;
  refsUpserted: number;
  skippedStaleReceipts: number;
}

interface LegacyStoreRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  kind: "in-memory" | "sqlite" | "postgres" | "pgvector";
  secret_ref_id: string | null;
}

interface LegacyRecordRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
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

interface LegacyReceiptRow extends Record<string, unknown> {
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
  actor_principal_id: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value === value.trim();
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function unmappable(storeId: string, recordId: string, reason: string): never {
  throw new Error(`memory import stopped at store ${storeId} record ${recordId}: ${reason}`);
}

async function openAdapter(
  store: LegacyStoreRow,
  secret: string | undefined,
  digestKey?: string | Uint8Array,
): Promise<MemoryStore & { close?: () => Promise<void> }> {
  const shared = {
    storeId: store.id,
    ...(digestKey !== undefined ? { digestKey } : {}),
  };
  if (store.kind === "sqlite") {
    if (!secret) throw new Error(`memory store ${store.id} has no SQLite path secret`);
    const { createSqliteMemoryStore } = await import("@kasitek/memory/sqlite");
    return createSqliteMemoryStore({ ...shared, databasePath: secret });
  }
  if (store.kind === "postgres") {
    if (!secret) throw new Error(`memory store ${store.id} has no PostgreSQL connection secret`);
    const { createPostgresMemoryStore } = await import("@kasitek/memory/postgres");
    return createPostgresMemoryStore({ ...shared, connectionString: secret });
  }
  if (store.kind === "pgvector") {
    if (!secret) throw new Error(`memory store ${store.id} has no pgvector connection secret`);
    const { createPgVectorMemoryStore } = await import("@kasitek/memory/pgvector");
    return createPgVectorMemoryStore({ ...shared, connectionString: secret });
  }
  throw new Error("in-memory memory stores cannot be migrated offline");
}

function actorFromLegacy(
  storeId: string,
  recordId: string,
  raw: unknown,
  fallbackPrincipalId?: string,
): { kind: "user"; id: string } {
  const principalId = isRecord(raw) && nonBlank(raw.principalId) ? raw.principalId : fallbackPrincipalId;
  if (!principalId) unmappable(storeId, recordId, "actor principal id is missing");
  return { kind: "user", id: principalId };
}

function legacySource(
  storeId: string,
  recordId: string,
  raw: unknown,
): { type: string; id: string; occurredAt?: string } {
  if (!isRecord(raw) || !nonBlank(raw.type) || !nonBlank(raw.id)) {
    unmappable(storeId, recordId, "source reference is malformed");
  }
  if (raw.occurredAt !== undefined) {
    const occurredAt =
      raw.occurredAt instanceof Date ? raw.occurredAt.toISOString() : String(raw.occurredAt);
    if (Number.isNaN(Date.parse(occurredAt))) {
      unmappable(storeId, recordId, "source occurredAt is invalid");
    }
    return { type: raw.type, id: raw.id, occurredAt: new Date(occurredAt).toISOString() };
  }
  return { type: raw.type, id: raw.id };
}

async function upsertRef(
  db: Database,
  scope: MemoryRequestScope,
  input: {
    storeId: string;
    recordId: string;
    subjectType: string;
    subjectId: string;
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
      input.subjectType,
      input.subjectId,
      input.categoryId,
      input.categoryVersion,
      input.key,
    ],
  );
}

function buildImportRequest(
  store: LegacyStoreRow,
  row: LegacyRecordRow,
  receipt: LegacyReceiptRow,
): ImportedMemoryRecordRequest {
  if (row.project_id !== store.project_id || row.environment_id !== store.environment_id) {
    unmappable(store.id, row.id, "record scope does not match its store registration");
  }
  if (row.tenant_id !== store.tenant_id) {
    unmappable(store.id, row.id, "record tenant does not match its store registration");
  }
  if (receipt.record_id !== row.id) {
    unmappable(store.id, row.id, "latest receipt refers to a different record");
  }
  if (
    Number(receipt.generation) !== Number(row.generation) ||
    Number(receipt.revision) !== Number(row.revision)
  ) {
    unmappable(store.id, row.id, "latest receipt version does not match the current head");
  }
  const scope = memoryScopeForRequest(
    {
      tenantId: store.tenant_id,
      projectId: store.project_id,
      environmentId: store.environment_id,
    },
    store.id,
  );
  const subject = { type: row.subject_type, id: row.subject_id };
  const expectedRecordId = deriveRecordId(scope, subject, row.category_id, row.key);
  if (expectedRecordId !== row.id) {
    unmappable(
      store.id,
      row.id,
      `record id cannot be preserved (library derives ${expectedRecordId})`,
    );
  }
  const source = legacySource(store.id, row.id, row.source);
  const actor = actorFromLegacy(store.id, row.id, row.actor, receipt.actor_principal_id);
  if (row.state === "forgotten" && receipt.kind !== "forget") {
    unmappable(store.id, row.id, "forgotten head has no matching forget receipt");
  }
  if (row.state === "active" && receipt.kind === "forget") {
    unmappable(store.id, row.id, "active head has a forget receipt");
  }
  const importedReceipt: ImportedMemoryReceipt = {
    actor: actorFromLegacy(store.id, row.id, row.actor, receipt.actor_principal_id),
    operationId: receipt.operation_id,
    kind: receipt.kind,
    generation: Number(receipt.generation),
    revision: Number(receipt.revision),
    createdAt: iso(receipt.created_at),
    ...(receipt.status !== null ? { status: receipt.status } : {}),
    attempts: Number(receipt.attempts ?? 0),
    ...(receipt.completed_at !== null
      ? { completedAt: iso(receipt.completed_at) }
      : {}),
    ...(receipt.kind === "remember"
      ? { replay: { value: row.value, source } }
      : receipt.kind === "correct"
        ? {
            replay: {
              expected: {
                generation: Number(row.generation),
                revision: Number(row.revision) - 1,
              },
              value: row.value,
              source,
            },
          }
        : {
            replay: {
              expected: {
                generation: Number(receipt.generation),
                revision: Number(receipt.revision),
              },
            },
          }),
  };
  if (importedReceipt.kind === "correct" && Number(row.revision) <= 1) {
    unmappable(store.id, row.id, "correction receipt has no prior revision");
  }
  const current =
    row.state === "active"
      ? {
          value: row.value,
          source,
          actor,
          recordedAt: iso(row.recorded_at),
          validFrom: iso(row.valid_from),
          ...(row.valid_to !== null ? { validTo: iso(row.valid_to) } : {}),
          expiresAt: iso(row.expires_at),
        }
      : undefined;
  return {
    scope,
    subject,
    recordId: row.id,
    categoryId: row.category_id,
    categoryVersion: Number(row.category_version),
    key: row.key,
    generation: Number(row.generation),
    revision: Number(row.revision),
    state: row.state,
    createdAt: iso(row.recorded_at),
    updatedAt: iso(row.recorded_at),
    ...(current ? { current } : {}),
    receipt: importedReceipt,
    ...(row.state === "forgotten" && receipt.kind === "forget"
      ? {
          erasedAt: iso(receipt.created_at),
          ...(receipt.status !== "complete"
            ? {
                pendingCleanup: {
                  kind: "forget" as const,
                  attempts: Number(receipt.attempts ?? 0),
                  createdAt: iso(receipt.created_at),
                },
              }
            : {}),
        }
      : {}),
  };
}

export async function importLegacyMemoryRecords(
  db: Database,
  options: { digestKey?: string | Uint8Array } = {},
): Promise<LegacyMemoryImportReport> {
  const report: LegacyMemoryImportReport = {
    storesProcessed: 0,
    recordsScanned: 0,
    recordsImported: 0,
    recordsAlreadyPresent: 0,
    refsUpserted: 0,
    skippedStaleReceipts: 0,
  };
  const stores = await db.query<LegacyStoreRow>(
    `select id, tenant_id, project_id, environment_id, kind, secret_ref_id
     from memory_stores
     order by tenant_id, id`,
  );
  for (const store of stores) {
    const countRow = await db.one<{ count: string | number }>(
      `select count(*)::int as count from memory_records where tenant_id = $1 and store_id = $2`,
      [store.tenant_id, store.id],
    );
    const recordCount = Number(countRow?.count ?? 0);
    if (recordCount === 0) continue;
    report.storesProcessed += 1;
    if (store.kind === "in-memory") {
      throw new Error(
        `memory import stopped: in-memory store ${store.id} has ${recordCount} non-durable legacy records`,
      );
    }
    if (!store.secret_ref_id) {
      throw new Error(`memory import stopped: store ${store.id} has no secret reference`);
    }
    let secret: string;
    try {
      secret = await resolveStoredSecret(db, store.tenant_id, store.secret_ref_id);
    } catch {
      throw new Error(`memory import stopped: store ${store.id} credentials are unavailable`);
    }
    const adapter = await openAdapter(store, secret, options.digestKey);
    if (typeof adapter.importRecord !== "function") {
      await adapter.close?.();
      throw new Error(`memory import stopped: store ${store.id} adapter has no import support`);
    }
    try {
      const rows = await db.query<LegacyRecordRow>(
        `select * from memory_records
         where tenant_id = $1 and store_id = $2
         order by recorded_at, id`,
        [store.tenant_id, store.id],
      );
      for (const row of rows) {
        report.recordsScanned += 1;
        const receipts = await db.query<LegacyReceiptRow>(
          `select * from memory_receipts
           where tenant_id = $1 and store_id = $2 and record_id = $3
           order by created_at desc, operation_id desc`,
          [store.tenant_id, store.id, row.id],
        );
        const latest = receipts[0];
        if (!latest) {
          unmappable(store.id, row.id, "record has no operation receipt");
        }
        report.skippedStaleReceipts += Math.max(0, receipts.length - 1);
        const request = buildImportRequest(store, row, latest);
        let result;
        try {
          result = await adapter.importRecord(request);
        } catch (error) {
          unmappable(
            store.id,
            row.id,
            error instanceof Error ? error.message : "adapter rejected the snapshot",
          );
        }
        if (result.inserted) report.recordsImported += 1;
        else report.recordsAlreadyPresent += 1;
        await upsertRef(
          db,
          {
            tenantId: store.tenant_id,
            projectId: store.project_id,
            environmentId: store.environment_id,
          },
          {
            storeId: store.id,
            recordId: row.id,
            subjectType: row.subject_type,
            subjectId: row.subject_id,
            categoryId: row.category_id,
            categoryVersion: Number(row.category_version),
            key: row.key,
          },
        );
        report.refsUpserted += 1;
      }
    } finally {
      await adapter.close?.();
    }
  }
  return report;
}
