import { randomUUID } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import {
  simulateWorkflowDefinition,
  validateWorkflowDefinition,
  workflowDefinitionDigest,
  type WorkflowDefinition,
  type WorkflowFixture,
  type WorkflowSimulationResult,
  type WorkflowValidationResult,
} from "./contract.js";

export interface WorkflowScope {
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  legacyDefault: boolean;
}

export class WorkflowError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
    readonly fieldPath?: string,
  ) {
    super(message);
    this.name = "WorkflowError";
  }
}

const SCOPE_SQL = (alias: string, start: number): string => {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("tenant_id")} = $${start} and ((${col("project_id")} = $${start + 1} and ${col("environment_id")} = $${start + 2}) or ($${start + 3}::boolean and ${col("project_id")} is null and ${col("environment_id")} is null)))`;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function serializeWorkflow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    description: row.description ?? null,
    publishedRevision:
      row.published_revision === null || row.published_revision === undefined
        ? null
        : Number(row.published_revision),
    latestRevision: Number(row.latest_revision),
    archivedAt: row.archived_at instanceof Date ? row.archived_at.toISOString() : (row.archived_at ?? null),
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

export function serializeWorkflowRevision(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    revision: Number(row.revision),
    status: row.status,
    definition: row.definition,
    digest: row.digest,
    diagnostics: Array.isArray(row.diagnostics) ? row.diagnostics : [],
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    publishedAt: row.published_at instanceof Date ? row.published_at.toISOString() : (row.published_at ?? null),
  };
}

export async function workflowToolNames(db: Database, scope: WorkflowScope): Promise<Set<string>> {
  const rows = await db.query<{ name: string }>(
    `select distinct name from tools where ${SCOPE_SQL("", 1)}`,
    [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  return new Set(rows.map((row) => row.name));
}

export async function validateWorkflowForScope(
  db: Database,
  scope: WorkflowScope,
  definition: unknown,
): Promise<WorkflowValidationResult> {
  const knownTools = await workflowToolNames(db, scope);
  return validateWorkflowDefinition(definition, { knownTools });
}

function requireDefinitionObject(definition: unknown): WorkflowDefinition {
  if (!isRecord(definition)) {
    throw new WorkflowError(400, "INVALID_WORKFLOW", "definition must be an object", { issues: [
      { path: "/", code: "INVALID_TYPE", message: "workflow definition must be an object" },
    ] });
  }
  return definition as unknown as WorkflowDefinition;
}

export async function createWorkflow(
  db: Database,
  input: {
    scope: WorkflowScope;
    name: string;
    description?: string;
    definition: unknown;
    principalId?: string;
  },
): Promise<{ workflow: Record<string, unknown>; revision: Record<string, unknown> }> {
  const name = input.name?.trim();
  if (!name) {
    throw new WorkflowError(400, "INVALID_WORKFLOW", "name is required", {}, "name");
  }
  const definition = requireDefinitionObject(input.definition);
  const validation = await validateWorkflowForScope(db, input.scope, definition);
  const id = randomUUID();
  const revisionId = randomUUID();
  try {
    await db.tx(async (client) => {
      await client.query(
        `insert into workflows(
           id, tenant_id, project_id, environment_id, name, description,
           latest_revision, created_by_principal_id
         ) values ($1, $2, $3, $4, $5, $6, 1, $7)`,
        [
          id,
          input.scope.tenantId,
          input.scope.projectId,
          input.scope.environmentId,
          name,
          input.description ?? null,
          input.principalId ?? null,
        ],
      );
      await client.query(
        `insert into workflow_revisions(
           id, workflow_id, tenant_id, revision, status, definition, digest, diagnostics, created_by_principal_id
         ) values ($1, $2, $3, 1, 'draft', $4::jsonb, $5, $6::jsonb, $7)`,
        [
          revisionId,
          id,
          input.scope.tenantId,
          JSON.stringify(definition),
          workflowDefinitionDigest(definition),
          JSON.stringify(validation.diagnostics),
          input.principalId ?? null,
        ],
      );
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new WorkflowError(409, "WORKFLOW_EXISTS", `workflow "${name}" already exists in this scope`);
    }
    throw error;
  }
  const workflow = await db.one<Record<string, unknown>>(`select * from workflows where id = $1`, [id]);
  const revision = await db.one<Record<string, unknown>>(`select * from workflow_revisions where id = $1`, [revisionId]);
  return {
    workflow: serializeWorkflow(workflow!),
    revision: serializeWorkflowRevision(revision!),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === "23505",
  );
}

export async function listWorkflows(
  db: Database,
  scope: WorkflowScope,
  limit = 100,
): Promise<Array<Record<string, unknown>>> {
  const rows = await db.query<Record<string, unknown>>(
    `select * from workflows
     where ${SCOPE_SQL("", 1)} and archived_at is null
     order by updated_at desc limit $5`,
    [
      scope.tenantId,
      scope.projectId,
      scope.environmentId,
      scope.legacyDefault,
      Math.min(Math.max(limit, 1), 200),
    ],
  );
  return rows.map(serializeWorkflow);
}

export async function getWorkflow(
  db: Database,
  scope: WorkflowScope,
  workflowId: string,
): Promise<{ workflow: Record<string, unknown>; revisions: Array<Record<string, unknown>> }> {
  const row = await db.one<Record<string, unknown>>(
    `select * from workflows where id = $1 and ${SCOPE_SQL("", 2)} and archived_at is null`,
    [workflowId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!row) throw new WorkflowError(404, "NOT_FOUND", "workflow not found");
  const revisions = await db.query<Record<string, unknown>>(
    `select * from workflow_revisions where workflow_id = $1 and tenant_id = $2 order by revision asc`,
    [workflowId, scope.tenantId],
  );
  return {
    workflow: serializeWorkflow(row),
    revisions: revisions.map(serializeWorkflowRevision),
  };
}

export async function getWorkflowRevision(
  db: Database,
  scope: WorkflowScope,
  workflowId: string,
  revision?: number,
): Promise<{ workflow: Record<string, unknown>; revision: Record<string, unknown> }> {
  const row = await db.one<Record<string, unknown>>(
    `select * from workflows where id = $1 and ${SCOPE_SQL("", 2)} and archived_at is null`,
    [workflowId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!row) throw new WorkflowError(404, "NOT_FOUND", "workflow not found");
  const rev = await db.one<Record<string, unknown>>(
    revision
      ? `select * from workflow_revisions where workflow_id = $1 and tenant_id = $2 and revision = $3`
      : `select * from workflow_revisions where workflow_id = $1 and tenant_id = $2 order by revision desc limit 1`,
    revision ? [workflowId, scope.tenantId, revision] : [workflowId, scope.tenantId],
  );
  if (!rev) throw new WorkflowError(404, "NOT_FOUND", "workflow revision not found");
  return { workflow: serializeWorkflow(row), revision: serializeWorkflowRevision(rev) };
}

export async function updateWorkflowDraft(
  db: Database,
  input: {
    scope: WorkflowScope;
    workflowId: string;
    definition: unknown;
    expectedRevision: number;
    principalId?: string;
  },
): Promise<{ revision: Record<string, unknown> }> {
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new WorkflowError(400, "REVISION_REQUIRED", "expectedRevision (positive integer) is required", {}, "expectedRevision");
  }
  const definition = requireDefinitionObject(input.definition);
  const validation = await validateWorkflowForScope(db, input.scope, definition);
  const digest = workflowDefinitionDigest(definition);
  return db.tx(async (client) => {
    const workflow = await client.query<Record<string, unknown>>(
      `select * from workflows where id = $1 and ${SCOPE_SQL("", 2)} and archived_at is null for update`,
      [input.workflowId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
    );
    if (!workflow.rows[0]) throw new WorkflowError(404, "NOT_FOUND", "workflow not found");
    const latest = await client.query<Record<string, unknown>>(
      `select * from workflow_revisions
       where workflow_id = $1 and tenant_id = $2 order by revision desc limit 1 for update`,
      [input.workflowId, input.scope.tenantId],
    );
    const current = latest.rows[0];
    if (!current) throw new WorkflowError(404, "NOT_FOUND", "workflow revision not found");
    if (Number(current.revision) !== input.expectedRevision) {
      throw new WorkflowError(
        409,
        "REVISION_CONFLICT",
        "workflow was updated concurrently; reload and retry",
        { currentRevision: Number(current.revision) },
        "expectedRevision",
      );
    }
    if (current.status === "published") {
      const revision = Number(current.revision) + 1;
      const inserted = await client.query<Record<string, unknown>>(
        `insert into workflow_revisions(
           id, workflow_id, tenant_id, revision, status, definition, digest, diagnostics, created_by_principal_id
         ) values ($1, $2, $3, $4, 'draft', $5::jsonb, $6, $7::jsonb, $8) returning *`,
        [
          randomUUID(),
          input.workflowId,
          input.scope.tenantId,
          revision,
          JSON.stringify(definition),
          digest,
          JSON.stringify(validation.diagnostics),
          input.principalId ?? null,
        ],
      );
      await client.query(
        `update workflows set latest_revision = $2, updated_at = now() where id = $1`,
        [input.workflowId, revision],
      );
      return { revision: serializeWorkflowRevision(inserted.rows[0]!) };
    }
    const updated = await client.query<Record<string, unknown>>(
      `update workflow_revisions set definition = $2::jsonb, digest = $3, diagnostics = $4::jsonb
       where id = $1 returning *`,
      [current.id, JSON.stringify(definition), digest, JSON.stringify(validation.diagnostics)],
    );
    await client.query(`update workflows set updated_at = now() where id = $1`, [input.workflowId]);
    return { revision: serializeWorkflowRevision(updated.rows[0]!) };
  });
}

export async function publishWorkflow(
  db: Database,
  input: {
    scope: WorkflowScope;
    workflowId: string;
    expectedRevision: number;
  },
): Promise<{ revision: Record<string, unknown> }> {
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new WorkflowError(400, "REVISION_REQUIRED", "expectedRevision (positive integer) is required", {}, "expectedRevision");
  }
  const knownTools = await workflowToolNames(db, input.scope);
  return db.tx(async (client) => {
    const workflow = await client.query<Record<string, unknown>>(
      `select * from workflows where id = $1 and ${SCOPE_SQL("", 2)} and archived_at is null for update`,
      [input.workflowId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
    );
    if (!workflow.rows[0]) throw new WorkflowError(404, "NOT_FOUND", "workflow not found");
    const latest = await client.query<Record<string, unknown>>(
      `select * from workflow_revisions
       where workflow_id = $1 and tenant_id = $2 order by revision desc limit 1 for update`,
      [input.workflowId, input.scope.tenantId],
    );
    const current = latest.rows[0];
    if (!current) throw new WorkflowError(404, "NOT_FOUND", "workflow revision not found");
    if (current.status === "published") {
      throw new WorkflowError(409, "NOT_DRAFT", "latest revision is already published; edit the draft to create a new revision");
    }
    if (Number(current.revision) !== input.expectedRevision) {
      throw new WorkflowError(
        409,
        "REVISION_CONFLICT",
        "workflow changed concurrently; reload and retry",
        { currentRevision: Number(current.revision) },
        "expectedRevision",
      );
    }
    const validation = validateWorkflowDefinition(current.definition, { knownTools });
    if (!validation.valid) {
      await client.query(`update workflow_revisions set diagnostics = $2::jsonb where id = $1`, [
        current.id,
        JSON.stringify(validation.diagnostics),
      ]);
      throw new WorkflowError(
        400,
        "WORKFLOW_INVALID",
        `workflow definition is invalid: ${validation.diagnostics.map((entry) => entry.code).join(", ")}`,
        { diagnostics: validation.diagnostics },
      );
    }
    const updated = await client.query<Record<string, unknown>>(
      `update workflow_revisions
       set status = 'published', published_at = now(), diagnostics = '[]'::jsonb
       where id = $1 returning *`,
      [current.id],
    );
    await client.query(
      `update workflows set published_revision = $2, updated_at = now() where id = $1`,
      [input.workflowId, Number(current.revision)],
    );
    return { revision: serializeWorkflowRevision(updated.rows[0]!) };
  });
}

export async function simulateWorkflowForScope(
  db: Database,
  scope: WorkflowScope,
  definition: unknown,
  fixtures?: WorkflowFixture[],
): Promise<WorkflowValidationResult & { simulation: WorkflowSimulationResult }> {
  const validation = await validateWorkflowForScope(db, scope, definition);
  const simulation = simulateWorkflowDefinition(definition as WorkflowDefinition, {
    fixtures: fixtures ?? (Array.isArray((definition as WorkflowDefinition)?.fixtures) ? (definition as WorkflowDefinition).fixtures : []),
  });
  return { ...validation, simulation };
}

export interface ResolvedWorkflowReference {
  workflowId: string;
  name: string;
  revision: number;
  digest: string;
  definition: WorkflowDefinition;
}

export async function resolveWorkflowReference(
  db: Database,
  scope: WorkflowScope,
  reference: { name?: string; id?: string; version?: number },
):
  Promise<
    | { ok: true; resolved: ResolvedWorkflowReference }
    | { ok: false; code: "WORKFLOW_NOT_FOUND" | "WORKFLOW_NOT_PUBLISHED" | "WORKFLOW_VERSION_NOT_FOUND"; message: string }
  > {
  const lookupValue = reference.id ?? reference.name ?? "";
  const column = reference.id ? "id" : "name";
  const resolvedWorkflow = await db.one<Record<string, unknown>>(
    `select * from workflows
     where ${SCOPE_SQL("", 1)} and archived_at is null and ${column} = $5
     order by created_at asc limit 1`,
    [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault, lookupValue],
  );
  if (!resolvedWorkflow) {
    return {
      ok: false,
      code: "WORKFLOW_NOT_FOUND",
      message: `workflow "${lookupValue || "(empty)"}" was not found in this workspace`,
    };
  }
  if (reference.version !== undefined) {
    const rev = await db.one<Record<string, unknown>>(
      `select * from workflow_revisions where workflow_id = $1 and tenant_id = $2 and revision = $3`,
      [resolvedWorkflow.id, scope.tenantId, reference.version],
    );
    if (!rev) {
      return {
        ok: false,
        code: "WORKFLOW_VERSION_NOT_FOUND",
        message: `workflow "${resolvedWorkflow.name}" revision ${reference.version} was not found`,
      };
    }
    if (rev.status !== "published") {
      return {
        ok: false,
        code: "WORKFLOW_NOT_PUBLISHED",
        message: `workflow "${resolvedWorkflow.name}" revision ${reference.version} is not published`,
      };
    }
    return {
      ok: true,
      resolved: {
        workflowId: String(resolvedWorkflow.id),
        name: String(resolvedWorkflow.name),
        revision: Number(rev.revision),
        digest: String(rev.digest),
        definition: rev.definition as WorkflowDefinition,
      },
    };
  }
  const rev = await db.one<Record<string, unknown>>(
    `select * from workflow_revisions
     where workflow_id = $1 and tenant_id = $2 and status = 'published'
     order by revision desc limit 1`,
    [resolvedWorkflow.id, scope.tenantId],
  );
  if (!rev) {
    return {
      ok: false,
      code: "WORKFLOW_NOT_PUBLISHED",
      message: `workflow "${resolvedWorkflow.name}" has no published revision`,
    };
  }
  return {
    ok: true,
    resolved: {
      workflowId: String(resolvedWorkflow.id),
      name: String(resolvedWorkflow.name),
      revision: Number(rev.revision),
      digest: String(rev.digest),
      definition: rev.definition as WorkflowDefinition,
    },
  };
}
