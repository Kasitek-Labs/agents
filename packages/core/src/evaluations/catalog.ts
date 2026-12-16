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

// ---------------------------------------------------------------------------
// Portable import/export (AGT-62)
// ---------------------------------------------------------------------------

export interface EvaluationSuiteExportDocument {
  schemaVersion: "1.0";
  kind: "EvaluationSuiteExport";
  exportedAt: string;
  suite: { name: string; revision: number; digest: string; payload: unknown };
  datasets: Array<{ name: string; revision: number; digest: string; payload: unknown }>;
  graders: Array<{ name: string; revision: number; digest: string; payload: unknown }>;
}

const SECRET_KEY_PATTERN = /secret|token|apikey|api_key|password|authorization|credential/i;
const EXECUTABLE_KEY_PATTERN = /^(code|handler|script|exec|shell|command|eval)$/i;

function scanPortableDocument(value: unknown, path: string, issues: Array<{ path: string; code: string; message: string }>): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => scanPortableDocument(entry, `${path}/${index}`, issues));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (EXECUTABLE_KEY_PATTERN.test(key)) {
        issues.push({ path: `${path}/${key}`, code: "EXECUTABLE_REJECTED", message: `executable key "${key}" is not allowed in portable documents` });
      } else if (SECRET_KEY_PATTERN.test(key) && typeof entry === "string" && entry.length > 0) {
        issues.push({ path: `${path}/${key}`, code: "CREDENTIALS_REJECTED", message: `credential-bearing key "${key}" must not be exported or imported` });
      }
      scanPortableDocument(entry, `${path}/${key}`, issues);
    }
  }
}

function sanitizePortableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizePortableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        SECRET_KEY_PATTERN.test(key) && typeof entry === "string" ? "[redacted]" : sanitizePortableValue(entry),
      ]),
    );
  }
  return value;
}

async function latestPublishedOrDraft(
  db: Database,
  kind: EvaluationResourceKind,
  scope: CatalogScope,
  name: string,
): Promise<{ resource: Record<string, unknown>; revision: CatalogRevisionRow } | undefined> {
  const table = TABLES[kind];
  const resource = await db.one<Record<string, unknown>>(
    `select * from ${table.identity} where tenant_id = $1 and coalesce(project_id, '') = $2 and coalesce(environment_id, '') = $3 and name = $4 and archived_at is null`,
    [scope.tenantId, scope.projectId ?? "", scope.environmentId ?? "", name],
  );
  if (!resource) return undefined;
  const revision = await db.one<CatalogRevisionRow>(
    `select * from ${table.revisions} where ${table.fk} = $1 and tenant_id = $2
     order by (status = 'published') desc, revision desc limit 1`,
    [resource.id, scope.tenantId],
  );
  return revision ? { resource, revision } : undefined;
}

/** Immutable sanitized export snapshot for one suite revision (AGT-62). */
export async function exportEvaluationSuite(
  db: Database,
  input: { scope: CatalogScope; suiteId: string; revision?: number },
): Promise<EvaluationSuiteExportDocument> {
  const { resource, revision } = await getCatalogRevision(db, "suite", input.scope, input.suiteId, input.revision);
  const deps = suiteDependencies(revision.payload);
  const datasets: EvaluationSuiteExportDocument["datasets"] = [];
  for (const dep of deps.datasets) {
    const found = await latestPublishedOrDraft(db, "dataset", input.scope, dep.name);
    if (found) {
      datasets.push({
        name: String(found.resource.name),
        revision: Number(found.revision.revision),
        digest: String(found.revision.digest),
        payload: sanitizePortableValue(found.revision.payload),
      });
    }
  }
  const graders: EvaluationSuiteExportDocument["graders"] = [];
  for (const graderId of deps.graders) {
    const found = await latestPublishedOrDraft(db, "grader", input.scope, graderId);
    if (found) {
      graders.push({
        name: String(found.resource.name),
        revision: Number(found.revision.revision),
        digest: String(found.revision.digest),
        payload: sanitizePortableValue(found.revision.payload),
      });
    }
  }
  return {
    schemaVersion: "1.0",
    kind: "EvaluationSuiteExport",
    exportedAt: new Date().toISOString(),
    suite: {
      name: String(resource.name),
      revision: Number(revision.revision),
      digest: String(revision.digest),
      payload: sanitizePortableValue(revision.payload),
    },
    datasets,
    graders,
  };
}

export interface EvaluationImportRemapping {
  suiteName?: string;
  datasets?: Record<string, string>;
  graders?: Record<string, string>;
}

export interface EvaluationImportPlan {
  suiteName: string;
  sourceDigest: string;
  actions: Array<{ kind: string; source: string; destination: string; action: "create" | "reuse" | "conflict" }>;
  blockers: Array<{ path: string; code: string; message: string }>;
}

function parseExportDocument(raw: unknown): EvaluationSuiteExportDocument {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CatalogError(400, "INVALID_IMPORT", "import document must be an object", { fieldPath: "/" });
  }
  const doc = raw as Record<string, unknown>;
  if (doc.schemaVersion !== "1.0" || doc.kind !== "EvaluationSuiteExport") {
    throw new CatalogError(400, "UNSUPPORTED_IMPORT_SCHEMA", 'expected schemaVersion "1.0" EvaluationSuiteExport', { fieldPath: "/" });
  }
  const suite = doc.suite as Record<string, unknown> | undefined;
  if (!suite || typeof suite.name !== "string" || !suite.name || !("payload" in suite)) {
    throw new CatalogError(400, "INVALID_IMPORT", "document.suite {name,payload} is required", { fieldPath: "/suite" });
  }
  const issues: Array<{ path: string; code: string; message: string }> = [];
  scanPortableDocument(doc, "", issues);
  if (issues.length > 0) {
    const first = issues[0]!;
    throw new CatalogError(400, first.code, first.message, { fieldPath: first.path, details: { issues } });
  }
  return doc as unknown as EvaluationSuiteExportDocument;
}

function remapSuitePayload(
  payload: unknown,
  remapping: EvaluationImportRemapping,
): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const clone = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  if (Array.isArray(clone.tasks)) {
    for (const task of clone.tasks as Array<Record<string, unknown>>) {
      if (task && typeof task === "object") {
        if (task.datasetRef && typeof task.datasetRef === "object") {
          const ref = task.datasetRef as Record<string, unknown>;
          if (typeof ref.name === "string" && remapping.datasets?.[ref.name]) ref.name = remapping.datasets[ref.name];
        }
        if (Array.isArray(task.datasets)) {
          for (const ref of task.datasets) {
            if (ref && typeof ref === "object" && typeof (ref as any).name === "string") {
              const name = (ref as any).name as string;
              if (remapping.datasets?.[name]) (ref as any).name = remapping.datasets[name];
            }
          }
        }
        if (Array.isArray(task.graderRefs)) {
          for (const ref of task.graderRefs) {
            if (ref && typeof ref === "object" && typeof (ref as any).id === "string") {
              const id = (ref as any).id as string;
              if (remapping.graders?.[id]) (ref as any).id = remapping.graders[id];
            }
          }
        }
      }
    }
  }
  return clone;
}

/** Dry-run import resolution: creates nothing; blockers are precise (AGT-62). */
export async function planEvaluationImport(
  db: Database,
  input: { scope: CatalogScope; document: unknown; remapping?: EvaluationImportRemapping },
): Promise<EvaluationImportPlan> {
  const doc = parseExportDocument(input.document);
  const remapping = input.remapping ?? {};
  const blockers: Array<{ path: string; code: string; message: string }> = [];
  for (const issue of validateSuitePayload(doc.suite.payload)) {
    blockers.push({ path: `/suite/payload${issue.path}`, code: issue.code, message: issue.message });
  }
  const suiteName = remapping.suiteName ?? doc.suite.name;
  const actions: EvaluationImportPlan["actions"] = [];
  const existingSuite = await latestPublishedOrDraft(db, "suite", input.scope, suiteName);
  if (existingSuite) {
    const deps = (existingSuite.revision.dependencies as Record<string, any> | undefined) ?? {};
    if (deps?.import?.sourceDigest === doc.suite.digest && !remapping.suiteName) {
      blockers.push({
        path: "/suite/name",
        code: "IMPORT_ALREADY_APPLIED",
        message: `suite "${suiteName}" was already imported from this exact export`,
      });
    } else {
      blockers.push({
        path: "/suite/name",
        code: "NAME_COLLISION",
        message: `suite "${suiteName}" already exists in this scope; provide remapping.suiteName`,
      });
    }
    actions.push({ kind: "suite", source: doc.suite.name, destination: suiteName, action: "conflict" });
  } else {
    actions.push({ kind: "suite", source: doc.suite.name, destination: suiteName, action: "create" });
  }

  const deps = suiteDependencies(doc.suite.payload);
  const bundledDatasets = new Map((doc.datasets ?? []).map((entry) => [entry.name, entry]));
  for (const dep of deps.datasets) {
    const destination = remapping.datasets?.[dep.name] ?? dep.name;
    const existing = await latestPublishedOrDraft(db, "dataset", input.scope, destination);
    if (existing) {
      actions.push({ kind: "dataset", source: dep.name, destination, action: "reuse" });
    } else if (bundledDatasets.has(dep.name)) {
      actions.push({ kind: "dataset", source: dep.name, destination, action: "create" });
    } else {
      blockers.push({
        path: "/suite/payload",
        code: "UNRESOLVED_DEPENDENCY",
        message: `dataset "${dep.name}" is neither in the workspace nor bundled in the export`,
      });
      actions.push({ kind: "dataset", source: dep.name, destination, action: "conflict" });
    }
  }
  const bundledGraders = new Map((doc.graders ?? []).map((entry) => [entry.name, entry]));
  for (const graderId of deps.graders) {
    const destination = remapping.graders?.[graderId] ?? graderId;
    const existing = await latestPublishedOrDraft(db, "grader", input.scope, destination);
    if (existing) {
      actions.push({ kind: "grader", source: graderId, destination, action: "reuse" });
    } else if (bundledGraders.has(graderId)) {
      actions.push({ kind: "grader", source: graderId, destination, action: "create" });
    } else {
      blockers.push({
        path: "/suite/payload",
        code: "UNRESOLVED_DEPENDENCY",
        message: `grader "${graderId}" is neither in the workspace nor bundled in the export`,
      });
      actions.push({ kind: "grader", source: graderId, destination, action: "conflict" });
    }
  }
  return { suiteName, sourceDigest: doc.suite.digest, actions, blockers };
}

/** Commit a planned import: creates suite + missing dependencies atomically-ish (AGT-62). */
export async function commitEvaluationImport(
  db: Database,
  input: {
    scope: CatalogScope;
    document: unknown;
    remapping?: EvaluationImportRemapping;
    principalId: string;
  },
): Promise<{ suite: Record<string, unknown>; revision: CatalogRevisionRow; plan: EvaluationImportPlan }> {
  const plan = await planEvaluationImport(db, input);
  if (plan.blockers.length > 0) {
    const first = plan.blockers[0]!;
    throw new CatalogError(first.code === "IMPORT_ALREADY_APPLIED" ? 409 : 400, first.code, first.message, {
      fieldPath: first.path,
      details: { blockers: plan.blockers },
    });
  }
  const doc = parseExportDocument(input.document);
  const remapping = input.remapping ?? {};
  const bundledDatasets = new Map((doc.datasets ?? []).map((entry) => [entry.name, entry]));
  const bundledGraders = new Map((doc.graders ?? []).map((entry) => [entry.name, entry]));
  for (const action of plan.actions) {
    if (action.action !== "create") continue;
    if (action.kind === "dataset") {
      const bundled = bundledDatasets.get(action.source)!;
      const issues = validateDatasetPayload(bundled.payload);
      if (issues.length > 0) {
        throw new CatalogError(400, "INVALID_PAYLOAD", `bundled dataset "${action.source}" is invalid`, { details: { issues } });
      }
      await createCatalogResource(db, {
        kind: "dataset",
        scope: input.scope,
        name: action.destination,
        payload: bundled.payload,
        principalId: input.principalId,
      });
    }
    if (action.kind === "grader") {
      const bundled = bundledGraders.get(action.source)!;
      const issues = validateGraderPayload(bundled.payload);
      if (issues.length > 0) {
        throw new CatalogError(400, "INVALID_PAYLOAD", `bundled grader "${action.source}" is invalid`, { details: { issues } });
      }
      await createCatalogResource(db, {
        kind: "grader",
        scope: input.scope,
        name: action.destination,
        payload: bundled.payload,
        principalId: input.principalId,
      });
    }
  }
  const remappedPayload = remapSuitePayload(doc.suite.payload, remapping);
  const created = await createCatalogResource(db, {
    kind: "suite",
    scope: input.scope,
    name: plan.suiteName,
    payload: remappedPayload,
    principalId: input.principalId,
  });
  // Record provenance (source digest) on the created revision dependencies.
  const table = TABLES.suite;
  const updated = await db.one<CatalogRevisionRow>(
    `update ${table.revisions}
     set dependencies = dependencies || $2::jsonb
     where id = $1 returning *`,
    [
      created.revision.id,
      JSON.stringify({ import: { sourceDigest: doc.suite.digest, sourceSuite: doc.suite.name, sourceRevision: doc.suite.revision } }),
    ],
  );
  return { suite: created.resource, revision: updated!, plan };
}

// ---------------------------------------------------------------------------
// Publish-time suite validation (AGT-68): references must resolve in scope
// and required rubric graders are unqualified for Agents-local execution.
// ---------------------------------------------------------------------------
export interface SuitePublishBlocker {
  path: string;
  code: string;
  message: string;
}

export async function validateSuitePublication(
  db: Database,
  scope: CatalogScope,
  payload: unknown,
): Promise<SuitePublishBlocker[]> {
  const blockers: SuitePublishBlocker[] = [];
  const deps = suiteDependencies(payload);
  for (const dataset of deps.datasets) {
    const row = await db.one<{ id: string }>(
      `select id from evaluation_datasets
       where tenant_id = $1 and coalesce(project_id, '') = $2 and coalesce(environment_id, '') = $3
         and name = $4 and archived_at is null`,
      [scope.tenantId, scope.projectId ?? "", scope.environmentId ?? "", dataset.name],
    );
    if (!row) {
      blockers.push({
        path: `/dependencies/datasets/${dataset.name}`,
        code: "DANGLING_DATASET_REF",
        message: `dataset "${dataset.name}" does not exist in this scope`,
      });
    }
  }
  const graderCache = new Map<string, string | null>();
  for (const graderId of deps.graders) {
    const row = await db.one<{ payload: Record<string, unknown> }>(
      `select r.payload from evaluation_graders g
       join lateral (
         select payload from evaluation_grader_revisions where grader_id = g.id order by revision desc limit 1
       ) r on true
       where g.tenant_id = $1 and coalesce(g.project_id, '') = $2 and coalesce(g.environment_id, '') = $3
         and g.name = $4 and g.archived_at is null`,
      [scope.tenantId, scope.projectId ?? "", scope.environmentId ?? "", graderId],
    );
    if (!row) {
      blockers.push({
        path: `/dependencies/graders/${graderId}`,
        code: "DANGLING_GRADER_REF",
        message: `grader "${graderId}" does not exist in this scope`,
      });
      graderCache.set(graderId, null);
    } else {
      graderCache.set(graderId, typeof row.payload?.type === "string" ? row.payload.type : null);
    }
  }
  const payloadRecord = isRecord(payload) ? payload : {};
  const tasks = Array.isArray(payloadRecord.tasks) ? payloadRecord.tasks : [];
  tasks.forEach((taskRaw, taskIndex) => {
    if (!isRecord(taskRaw)) return;
    const task = taskRaw;
    const taskId = typeof task.id === "string" ? task.id : String(taskIndex);
    const inline = Array.isArray(task.graders) ? task.graders : [];
    inline.forEach((graderRaw, graderIndex) => {
      if (!isRecord(graderRaw)) return;
      const required = graderRaw.required !== false;
      if (graderRaw.type === "llm_rubric" && required) {
        blockers.push({
          path: `/tasks/${taskId}/graders/${graderIndex}`,
          code: "UNQUALIFIED_GRADER",
          message: "required llm_rubric graders need a qualified rubric judge and are not runnable in Agents",
        });
      }
    });
    const refs = Array.isArray(task.graderRefs) ? task.graderRefs : [];
    refs.forEach((refRaw, refIndex) => {
      if (!isRecord(refRaw) || typeof refRaw.id !== "string") return;
      const refRequired = refRaw.required !== false;
      const type = graderCache.get(refRaw.id);
      if (type === "llm_rubric" && refRequired) {
        blockers.push({
          path: `/tasks/${taskId}/graderRefs/${refIndex}`,
          code: "UNQUALIFIED_GRADER",
          message: `grader "${refRaw.id}" is a rubric grader that requires a qualified rubric judge and cannot be published as required`,
        });
      }
    });
  });
  return blockers;
}
