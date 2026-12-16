import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import { canonicalManifestJson } from "../applications.js";

/**
 * Scoped evaluation catalog (AGT-61): suites, datasets and graders with
 * portable payloads stored once per revision. Published revisions are
 * immutable (edits create a new draft revision); drafts are mutable under
 * optimistic revision control so stale edits cannot overwrite newer work.
 * Every revision carries a canonical digest over its payload.
 */

export type EvaluationResourceKind = "suite" | "dataset" | "grader";

export interface CatalogScope {
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  legacyDefault: boolean;
}

export class CatalogError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldPath?: string;
  readonly details?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, options: { fieldPath?: string; details?: Record<string, unknown> } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.fieldPath = options.fieldPath;
    this.details = options.details;
  }
}

const TABLES: Record<EvaluationResourceKind, { identity: string; revisions: string; fk: string; label: string }> = {
  suite: { identity: "evaluation_suites", revisions: "evaluation_suite_revisions", fk: "suite_id", label: "suite" },
  dataset: { identity: "evaluation_datasets", revisions: "evaluation_dataset_revisions", fk: "dataset_id", label: "dataset" },
  grader: { identity: "evaluation_graders", revisions: "evaluation_grader_revisions", fk: "grader_id", label: "grader" },
};

export function evaluationPayloadDigest(payload: unknown): string {
  return createHash("sha256").update(canonicalManifestJson(payload)).digest("hex");
}

function scopeSql(alias: string, start: number): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("tenant_id")} = $${start} and ((${col("project_id")} = $${start + 1} and ${col("environment_id")} = $${start + 2}) or ($${start + 3}::boolean and ${col("project_id")} is null and ${col("environment_id")} is null)))`;
}

export interface CatalogValidationIssue {
  path: string;
  code: string;
  message: string;
}

const GRADER_TYPES = new Set([
  "text",
  "tool_calls",
  "json_schema",
  "outcome_state",
  "effect_receipts",
  "llm_rubric",
  "approval_behavior",
  "transcript_limits",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural suite validation (AGT-61 validate op; deep compile is AGT-63). */
export function validateSuitePayload(payload: unknown): CatalogValidationIssue[] {
  const issues: CatalogValidationIssue[] = [];
  if (!isRecord(payload)) {
    return [{ path: "/", code: "INVALID_TYPE", message: "suite payload must be an object" }];
  }
  if (payload.schemaVersion !== "1.0") {
    issues.push({ path: "/schemaVersion", code: "UNSUPPORTED_SCHEMA_VERSION", message: 'schemaVersion must be "1.0"' });
  }
  if (typeof payload.id !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(payload.id)) {
    issues.push({ path: "/id", code: "INVALID_ID", message: "suite id must be a logical slug" });
  }
  const tasks = payload.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) {
    issues.push({ path: "/tasks", code: "EMPTY_TASKS", message: "suite must declare at least one task" });
    return issues;
  }
  const seen = new Set<string>();
  tasks.forEach((task, index) => {
    if (!isRecord(task)) {
      issues.push({ path: `/tasks/${index}`, code: "INVALID_TYPE", message: "task must be an object" });
      return;
    }
    if (typeof task.id !== "string" || !task.id.trim()) {
      issues.push({ path: `/tasks/${index}/id`, code: "MISSING_ID", message: "task id is required" });
    } else if (seen.has(task.id)) {
      issues.push({ path: `/tasks/${index}/id`, code: "DUPLICATE_ID", message: `duplicate task id "${task.id}"` });
    } else {
      seen.add(task.id);
    }
    if (!Array.isArray(task.turns) || task.turns.length === 0) {
      issues.push({ path: `/tasks/${index}/turns`, code: "EMPTY_TURNS", message: "task must declare at least one turn" });
    }
    for (const grader of Array.isArray(task.graders) ? task.graders : []) {
      if (isRecord(grader) && typeof grader.type === "string" && !GRADER_TYPES.has(grader.type)) {
        issues.push({ path: `/tasks/${index}/graders`, code: "UNKNOWN_GRADER", message: `unknown grader type "${grader.type}"` });
      }
    }
  });
  return issues;
}

export function validateDatasetPayload(payload: unknown): CatalogValidationIssue[] {
  const issues: CatalogValidationIssue[] = [];
  if (!isRecord(payload)) {
    return [{ path: "/", code: "INVALID_TYPE", message: "dataset payload must be an object" }];
  }
  const rows = payload.rows;
  if (!Array.isArray(rows) || rows.length === 0) {
    issues.push({ path: "/rows", code: "EMPTY_ROWS", message: "dataset must declare at least one row (case)" });
    return issues;
  }
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    if (!isRecord(row)) {
      issues.push({ path: `/rows/${index}`, code: "INVALID_TYPE", message: "row must be an object" });
      return;
    }
    if (typeof row.id !== "string" || !row.id.trim()) {
      issues.push({ path: `/rows/${index}/id`, code: "MISSING_ID", message: "row id is required" });
    } else if (seen.has(row.id)) {
      issues.push({ path: `/rows/${index}/id`, code: "DUPLICATE_ID", message: `duplicate row id "${row.id}"` });
    } else {
      seen.add(row.id);
    }
    if (!("input" in row)) {
      issues.push({ path: `/rows/${index}/input`, code: "MISSING_INPUT", message: "row input is required" });
    }
  });
  return issues;
}

export function validateGraderPayload(payload: unknown): CatalogValidationIssue[] {
  if (!isRecord(payload)) {
    return [{ path: "/", code: "INVALID_TYPE", message: "grader payload must be an object" }];
  }
  if (typeof payload.type !== "string" || !GRADER_TYPES.has(payload.type)) {
    return [{ path: "/type", code: "UNKNOWN_GRADER", message: `unknown grader type ${JSON.stringify(payload.type ?? null)}` }];
  }
  return [];
}

export function suiteDependencies(payload: unknown): { datasets: Array<{ name: string; version?: string }>; graders: string[] } {
  const datasets: Array<{ name: string; version?: string }> = [];
  const graders = new Set<string>();
  if (!isRecord(payload) || !Array.isArray(payload.tasks)) return { datasets, graders: [] };
  for (const task of payload.tasks) {
    if (!isRecord(task)) continue;
    const refs = [
      ...(isRecord(task.datasetRef) ? [task.datasetRef] : []),
      ...(Array.isArray(task.datasets) ? task.datasets.filter(isRecord) : []),
    ];
    for (const ref of refs) {
      if (typeof ref.name === "string") {
        datasets.push({ name: ref.name, ...(typeof ref.version === "string" ? { version: ref.version } : {}) });
      }
    }
    if (Array.isArray(task.graderRefs)) {
      for (const ref of task.graderRefs) {
        if (isRecord(ref) && typeof ref.id === "string") graders.add(ref.id);
      }
    }
  }
  return { datasets, graders: [...graders].sort() };
}

export interface CatalogRevisionRow extends Record<string, unknown> {
  id: string;
  revision: number;
  status: string;
  payload: unknown;
  digest: string;
  dependencies: unknown;
}

async function latestRevision(
  db: Database,
  kind: EvaluationResourceKind,
  tenantId: string,
  resourceId: string,
): Promise<CatalogRevisionRow | undefined> {
  const table = TABLES[kind];
  return db.one<CatalogRevisionRow>(
    `select * from ${table.revisions} where ${table.fk} = $1 and tenant_id = $2 order by revision desc limit 1`,
    [resourceId, tenantId],
  );
}

async function requireResource(
  db: Database,
  kind: EvaluationResourceKind,
  scope: CatalogScope,
  resourceId: string,
): Promise<Record<string, unknown>> {
  const table = TABLES[kind];
  const row = await db.one<Record<string, unknown>>(
    `select * from ${table.identity} where id = $1 and ${scopeSql("", 2)}`,
    [resourceId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!row) throw new CatalogError(404, "NOT_FOUND", `${table.label} not found`);
  return row;
}

export async function createCatalogResource(
  db: Database,
  input: {
    kind: EvaluationResourceKind;
    scope: CatalogScope;
    name: string;
    payload: unknown;
    principalId: string;
  },
): Promise<{ resource: Record<string, unknown>; revision: CatalogRevisionRow }> {
  const table = TABLES[input.kind];
  if (!input.name.trim()) {
    throw new CatalogError(400, "INVALID_NAME", "name is required", { fieldPath: "name" });
  }
  const existing = await db.one<{ id: string }>(
    `select id from ${table.identity}
     where tenant_id = $1 and coalesce(project_id, '') = $2 and coalesce(environment_id, '') = $3
       and name = $4 and archived_at is null`,
    [input.scope.tenantId, input.scope.projectId ?? "", input.scope.environmentId ?? "", input.name],
  );
  if (existing) {
    throw new CatalogError(409, "NAME_CONFLICT", `${table.label} "${input.name}" already exists in this scope`, { fieldPath: "name" });
  }
  const dependencies = input.kind === "suite" ? suiteDependencies(input.payload) : {};
  return db.tx(async (client) => {
    const resourceId = randomUUID();
    const inserted = await client.query<Record<string, unknown>>(
      `insert into ${table.identity}(id, tenant_id, project_id, environment_id, name, created_by_principal_id)
       values ($1, $2, $3, $4, $5, $6) returning *`,
      [resourceId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.name, input.principalId],
    );
    const revisionId = randomUUID();
    const revision = await client.query<CatalogRevisionRow>(
      `insert into ${table.revisions}(id, ${table.fk}, tenant_id, revision, status, payload, digest, dependencies, created_by_principal_id)
       values ($1, $2, $3, 1, 'draft', $4::jsonb, $5, $6::jsonb, $7) returning *`,
      [
        revisionId,
        resourceId,
        input.scope.tenantId,
        JSON.stringify(input.payload),
        evaluationPayloadDigest(input.payload),
        JSON.stringify(dependencies),
        input.principalId,
      ],
    );
    return { resource: inserted.rows[0]!, revision: revision.rows[0]! };
  });
}

export async function listCatalogResources(
  db: Database,
  kind: EvaluationResourceKind,
  scope: CatalogScope,
): Promise<Array<Record<string, unknown>>> {
  const table = TABLES[kind];
  return db.query<Record<string, unknown>>(
    `select r.*, latest.revision as latest_revision, latest.digest as latest_digest, latest.status as latest_status
     from ${table.identity} r
     left join lateral (
       select revision, digest, status from ${table.revisions}
       where ${table.fk} = r.id order by revision desc limit 1
     ) latest on true
     where ${scopeSql("r", 1)} and r.archived_at is null
     order by r.created_at desc`,
    [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
}

export async function getCatalogResource(
  db: Database,
  kind: EvaluationResourceKind,
  scope: CatalogScope,
  resourceId: string,
): Promise<{ resource: Record<string, unknown>; revisions: CatalogRevisionRow[] }> {
  const table = TABLES[kind];
  const resource = await requireResource(db, kind, scope, resourceId);
  const revisions = await db.query<CatalogRevisionRow>(
    `select * from ${table.revisions} where ${table.fk} = $1 and tenant_id = $2 order by revision asc`,
    [resourceId, scope.tenantId],
  );
  return { resource, revisions };
}

export async function getCatalogRevision(
  db: Database,
  kind: EvaluationResourceKind,
  scope: CatalogScope,
  resourceId: string,
  revision?: number,
): Promise<{ resource: Record<string, unknown>; revision: CatalogRevisionRow }> {
  const table = TABLES[kind];
  const resource = await requireResource(db, kind, scope, resourceId);
  const row = revision
    ? await db.one<CatalogRevisionRow>(
        `select * from ${table.revisions} where ${table.fk} = $1 and tenant_id = $2 and revision = $3`,
        [resourceId, scope.tenantId, revision],
      )
    : await latestRevision(db, kind, scope.tenantId, resourceId);
  if (!row) throw new CatalogError(404, "NOT_FOUND", `${table.label} revision not found`);
  return { resource, revision: row };
}

/**
 * Update the draft under optimistic revision control. When the latest
 * revision is published, the edit starts a NEW draft revision (published
 * revisions stay immutable); when it is a draft, the payload updates in
 * place. Stale expected revisions conflict with the current revision.
 */
export async function updateCatalogDraft(
  db: Database,
  input: {
    kind: EvaluationResourceKind;
    scope: CatalogScope;
    resourceId: string;
    payload: unknown;
    expectedRevision: number;
    principalId: string;
  },
): Promise<CatalogRevisionRow> {
  const table = TABLES[input.kind];
  await requireResource(db, input.kind, input.scope, input.resourceId);
  return db.tx(async (client) => {
    const locked = await client.query<CatalogRevisionRow>(
      `select * from ${table.revisions} where ${table.fk} = $1 and tenant_id = $2 order by revision desc limit 1 for update`,
      [input.resourceId, input.scope.tenantId],
    );
    const latest = locked.rows[0];
    if (!latest) throw new CatalogError(404, "NOT_FOUND", `${table.label} revision not found`);
    if (Number(latest.revision) !== input.expectedRevision) {
      throw new CatalogError(409, "REVISION_CONFLICT", `${table.label} was updated concurrently; reload and retry`, {
        details: { currentRevision: Number(latest.revision) },
      });
    }
    const dependencies = input.kind === "suite" ? suiteDependencies(input.payload) : {};
    const digest = evaluationPayloadDigest(input.payload);
    if (latest.status === "published") {
      const inserted = await client.query<CatalogRevisionRow>(
        `insert into ${table.revisions}(id, ${table.fk}, tenant_id, revision, status, payload, digest, dependencies, created_by_principal_id)
         values ($1, $2, $3, $4, 'draft', $5::jsonb, $6, $7::jsonb, $8) returning *`,
        [
          randomUUID(),
          input.resourceId,
          input.scope.tenantId,
          Number(latest.revision) + 1,
          JSON.stringify(input.payload),
          digest,
          JSON.stringify(dependencies),
          input.principalId,
        ],
      );
      return inserted.rows[0]!;
    }
    const updated = await client.query<CatalogRevisionRow>(
      `update ${table.revisions} set payload = $2::jsonb, digest = $3, dependencies = $4::jsonb
       where id = $1 returning *`,
      [latest.id, JSON.stringify(input.payload), digest, JSON.stringify(dependencies)],
    );
    return updated.rows[0]!;
  });
}

export async function publishCatalogRevision(
  db: Database,
  input: {
    kind: EvaluationResourceKind;
    scope: CatalogScope;
    resourceId: string;
    expectedRevision: number;
  },
): Promise<CatalogRevisionRow> {
  const table = TABLES[input.kind];
  await requireResource(db, input.kind, input.scope, input.resourceId);
  return db.tx(async (client) => {
    const locked = await client.query<CatalogRevisionRow>(
      `select * from ${table.revisions} where ${table.fk} = $1 and tenant_id = $2 order by revision desc limit 1 for update`,
      [input.resourceId, input.scope.tenantId],
    );
    const latest = locked.rows[0];
    if (!latest) throw new CatalogError(404, "NOT_FOUND", `${table.label} revision not found`);
    if (latest.status === "published") {
      throw new CatalogError(409, "NOT_DRAFT", "latest revision is already published; edit the draft to create a new revision");
    }
    if (Number(latest.revision) !== input.expectedRevision) {
      throw new CatalogError(409, "REVISION_CONFLICT", `${table.label} changed concurrently; reload and retry`, {
        details: { currentRevision: Number(latest.revision) },
      });
    }
    const updated = await client.query<CatalogRevisionRow>(
      `update ${table.revisions} set status = 'published', published_at = now() where id = $1 returning *`,
      [latest.id],
    );
    return updated.rows[0]!;
  });
}

export async function archiveCatalogResource(
  db: Database,
  input: { kind: EvaluationResourceKind; scope: CatalogScope; resourceId: string },
): Promise<Record<string, unknown>> {
  const table = TABLES[input.kind];
  const updated = await db.one<Record<string, unknown>>(
    `update ${table.identity} set archived_at = now(), updated_at = now()
     where id = $1 and ${scopeSql("", 2)} returning *`,
    [input.resourceId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
  );
  if (!updated) throw new CatalogError(404, "NOT_FOUND", `${table.label} not found`);
  return updated;
}
