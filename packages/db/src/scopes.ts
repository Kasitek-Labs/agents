import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { Database } from "./db.js";

const SCOPED_TABLES = [
  { table: "agents", resourceType: "agent", idColumn: "id" },
  { table: "deployments", resourceType: "deployment", idColumn: "id" },
  { table: "tools", resourceType: "tool", idColumn: "id" },
  { table: "knowledge_bases", resourceType: "knowledge_base", idColumn: "id" },
  { table: "mcp_connections", resourceType: "mcp_connection", idColumn: "id" },
  { table: "sessions", resourceType: "session", idColumn: "session_id" },
  { table: "runs", resourceType: "run", idColumn: "id" },
] as const;

export interface DefaultScope {
  projectId: string;
  environmentId: string;
  createdProject: boolean;
  createdEnvironment: boolean;
}

export interface ScopeMismatch {
  tenantId?: string;
  resourceType: string;
  resourceId: string;
  reason: string;
  details?: Record<string, unknown>;
}

export interface ScopeBackfillReport {
  checkpoint: string;
  completed: boolean;
  processed: number;
  defaultsCreated: number;
  resourcesUpdated: number;
  cursor: string | null;
  mismatches: ScopeMismatch[];
}

/** Deterministic ids make an interrupted or repeated backfill idempotent. */
export function defaultScopeIds(tenantId: string): { projectId: string; environmentId: string } {
  const digest = createHash("sha256")
    .update(`kasitek-default-scope:${tenantId}`)
    .digest("hex")
    .slice(0, 24);
  return {
    projectId: `prj_default_${digest}`,
    environmentId: `env_default_${digest}`,
  };
}

/**
 * Ensure the tenant has exactly one default project and one default
 * environment. Uses the partial unique indexes so concurrent calls converge.
 */
export async function ensureDefaultScope(client: PoolClient, tenantId: string): Promise<DefaultScope> {
  const ids = defaultScopeIds(tenantId);
  const projectInsert = await client.query(
    `insert into projects(id, tenant_id, name, description, is_default)
     values ($1, $2, 'Default project', 'Created automatically for existing and simple installations', true)
     on conflict (tenant_id) where is_default do nothing`,
    [ids.projectId, tenantId],
  );
  const project = await client.query<{ id: string }>(
    `select id from projects where tenant_id = $1 and is_default limit 1`,
    [tenantId],
  );
  const projectId = project.rows[0]?.id;
  if (!projectId) throw new Error(`default project missing for tenant ${tenantId}`);
  const envInsert = await client.query(
    `insert into environments(id, tenant_id, project_id, name, description, is_default)
     values ($1, $2, $3, 'Default environment', 'Created automatically for existing and simple installations', true)
     on conflict (project_id) where is_default do nothing`,
    [ids.environmentId, tenantId, projectId],
  );
  const environment = await client.query<{ id: string }>(
    `select id from environments where project_id = $1 and is_default limit 1`,
    [projectId],
  );
  const environmentId = environment.rows[0]?.id;
  if (!environmentId) throw new Error(`default environment missing for tenant ${tenantId}`);
  return {
    projectId,
    environmentId,
    createdProject: (projectInsert.rowCount ?? 0) > 0,
    createdEnvironment: (envInsert.rowCount ?? 0) > 0,
  };
}

async function backfillOwnershipLinks(
  client: PoolClient,
  tenantId: string,
  table: string,
  resourceType: string,
  idColumn: string,
): Promise<void> {
  await client.query(
    `insert into ownership_links(
       resource_type, resource_id, owning_tenant_id, project_id, environment_id, created_by_tenant_id
     )
     select $2, ${idColumn}, tenant_id, project_id, environment_id, tenant_id
     from ${table}
     where tenant_id = $1
     on conflict (resource_type, resource_id) do nothing`,
    [tenantId, resourceType],
  );
}

async function backfillTenant(
  client: PoolClient,
  tenantId: string,
): Promise<{ createdDefaults: number; resourcesUpdated: number; mismatches: ScopeMismatch[] }> {
  const scope = await ensureDefaultScope(client, tenantId);
  const mismatches: ScopeMismatch[] = [];
  let resourcesUpdated = 0;

  for (const { table, resourceType, idColumn } of SCOPED_TABLES) {
    const updated = await client.query(
      `update ${table}
       set project_id = $2, environment_id = $3
       where tenant_id = $1 and project_id is null and environment_id is null`,
      [tenantId, scope.projectId, scope.environmentId],
    );
    resourcesUpdated += updated.rowCount ?? 0;

    // Ambiguous rows (a project without an environment) are reported instead
    // of guessed. Rows with an environment always carry a project by check.
    const ambiguous = await client.query<{ id: string; project_id: string | null; environment_id: string | null }>(
      `select ${idColumn} as id, project_id, environment_id from ${table}
       where tenant_id = $1 and project_id is not null and environment_id is null`,
      [tenantId],
    );
    for (const row of ambiguous.rows) {
      mismatches.push({
        tenantId,
        resourceType,
        resourceId: row.id,
        reason: "incomplete_scope",
        details: { projectId: row.project_id, environmentId: row.environment_id },
      });
    }
    await backfillOwnershipLinks(client, tenantId, table, resourceType, idColumn);
  }

  return {
    createdDefaults: (scope.createdProject ? 1 : 0) + (scope.createdEnvironment ? 1 : 0),
    resourcesUpdated,
    mismatches,
  };
}

async function reconcileMismatches(client: PoolClient): Promise<ScopeMismatch[]> {
  const mismatches: ScopeMismatch[] = [];
  const missingProject = await client.query<{ id: string }>(
    `select t.id
     from tenants t
     left join projects p on p.tenant_id = t.id and p.is_default
     where p.id is null
     order by t.id`,
  );
  for (const row of missingProject.rows) {
    mismatches.push({
      tenantId: row.id,
      resourceType: "tenant",
      resourceId: row.id,
      reason: "missing_default_project",
    });
  }
  const missingEnvironment = await client.query<{ id: string; project_id: string }>(
    `select t.id, p.id as project_id
     from tenants t
     join projects p on p.tenant_id = t.id and p.is_default
     left join environments e on e.project_id = p.id and e.is_default
     where e.id is null
     order by t.id`,
  );
  for (const row of missingEnvironment.rows) {
    mismatches.push({
      tenantId: row.id,
      resourceType: "tenant",
      resourceId: row.id,
      reason: "missing_default_environment",
      details: { projectId: row.project_id },
    });
  }
  for (const { table, resourceType, idColumn } of SCOPED_TABLES) {
    const unscoped = await client.query<{ count: number }>(
      `select count(*)::int as count from ${table}
       where project_id is null or environment_id is null`,
    );
    const count = unscoped.rows[0]?.count ?? 0;
    if (count > 0) {
      mismatches.push({
        resourceType,
        resourceId: "*",
        reason: "unscoped_resources",
        details: { table, count },
      });
    }
    const missingOwnership = await client.query<{ count: number }>(
      `select count(*)::int as count
       from ${table} x
       left join ownership_links ol
         on ol.resource_type = $1 and ol.resource_id = x.${idColumn}
       where x.tenant_id is not null and ol.resource_id is null`,
      [resourceType],
    );
    const missingOwnershipCount = missingOwnership.rows[0]?.count ?? 0;
    if (missingOwnershipCount > 0) {
      mismatches.push({
        resourceType: "ownership_link",
        resourceId: `${table}:*`,
        reason: "missing_ownership_links",
        details: { table, count: missingOwnershipCount },
      });
    }
  }
  return mismatches;
}

export interface RunScopeBackfillOptions {
  batchSize?: number;
  maxBatches?: number;
  checkpoint?: string;
}

/**
 * Backfill default project/environment pairs and resource scopes in bounded
 * batches. Checkpoints persist after every batch, so an interrupted run
 * resumes from the next tenant without creating extra defaults. Ambiguous
 * rows and reconciliation counts are recorded as mismatches for review.
 */
export async function runScopeBackfill(
  db: Database,
  options: RunScopeBackfillOptions = {},
): Promise<ScopeBackfillReport> {
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 100));
  const maxBatches = options.maxBatches === undefined
    ? Number.POSITIVE_INFINITY
    : Math.max(1, Math.floor(options.maxBatches));
  const checkpoint = options.checkpoint ?? "default";
  await db.query(
    `insert into scope_backfill_checkpoints(name)
     values ($1)
     on conflict (name) do nothing`,
    [checkpoint],
  );

  let batches = 0;
  let lastReport: ScopeBackfillReport | undefined;
  while (batches < maxBatches) {
    const report = await db.tx(async (client) => {
      await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [
        `scope_backfill:${checkpoint}`,
      ]);
      const currentResult = await client.query<{
        cursor: string | null;
        processed: number;
        defaults_created: number;
        resources_updated: number;
        mismatches: ScopeMismatch[];
        completed_at: Date | null;
      }>(
        `select cursor, processed, defaults_created, resources_updated, mismatches, completed_at
         from scope_backfill_checkpoints where name = $1 for update`,
        [checkpoint],
      );
      const current = currentResult.rows[0]!;
      if (current.completed_at) {
        return {
          checkpoint,
          completed: true,
          processed: current.processed,
          defaultsCreated: current.defaults_created,
          resourcesUpdated: current.resources_updated,
          cursor: current.cursor,
          mismatches: current.mismatches ?? [],
        } satisfies ScopeBackfillReport;
      }

      const tenants = await client.query<{ id: string }>(
        `select id from tenants
         where ($1::text is null or id > $1)
         order by id asc
         limit $2`,
        [current.cursor, batchSize],
      );
      let createdDefaults = current.defaults_created;
      let resourcesUpdated = current.resources_updated;
      let processed = current.processed;
      let cursor = current.cursor;
      const allMismatches = new Map<string, ScopeMismatch>();
      for (const mismatch of current.mismatches ?? []) {
        allMismatches.set(
          `${mismatch.resourceType}:${mismatch.resourceId}:${mismatch.reason}`,
          mismatch,
        );
      }
      const newMismatches: ScopeMismatch[] = [];

      for (const tenant of tenants.rows) {
        const result = await backfillTenant(client, tenant.id);
        createdDefaults += result.createdDefaults;
        resourcesUpdated += result.resourcesUpdated;
        processed += 1;
        cursor = tenant.id;
        for (const mismatch of result.mismatches) {
          const key = `${mismatch.resourceType}:${mismatch.resourceId}:${mismatch.reason}`;
          if (!allMismatches.has(key)) {
            allMismatches.set(key, mismatch);
            newMismatches.push(mismatch);
          }
        }
      }

      const hasMore = cursor === null
        ? false
        : (await client.query<{ more: boolean }>(
            `select exists(select 1 from tenants where id > $1) as more`,
            [cursor],
          )).rows[0]?.more ?? false;
      const completed = tenants.rows.length < batchSize || !hasMore;
      if (completed) {
        const reconciled = await reconcileMismatches(client);
        for (const mismatch of reconciled) {
          const key = `${mismatch.resourceType}:${mismatch.resourceId}:${mismatch.reason}`;
          if (!allMismatches.has(key)) {
            allMismatches.set(key, mismatch);
            newMismatches.push(mismatch);
          }
        }
      }

      const mismatches = [...allMismatches.values()];
      if (newMismatches.length > 0) {
        for (const mismatch of newMismatches) {
          await client.query(
            `insert into scope_backfill_mismatches(
               checkpoint_name, resource_type, resource_id, tenant_id, reason, details
             ) values ($1, $2, $3, $4, $5, $6::jsonb)
             on conflict (checkpoint_name, resource_type, resource_id, reason) do nothing`,
            [
              checkpoint,
              mismatch.resourceType,
              mismatch.resourceId,
              mismatch.tenantId ?? null,
              mismatch.reason,
              JSON.stringify(mismatch.details ?? {}),
            ],
          );
        }
      }
      await client.query(
        `update scope_backfill_checkpoints
         set cursor = $2, processed = $3, defaults_created = $4, resources_updated = $5,
             mismatches = $6::jsonb,
             completed_at = case when $7 then now() else completed_at end,
             updated_at = now()
         where name = $1`,
        [
          checkpoint,
          cursor,
          processed,
          createdDefaults,
          resourcesUpdated,
          JSON.stringify(mismatches),
          completed,
        ],
      );
      return {
        checkpoint,
        completed,
        processed,
        defaultsCreated: createdDefaults,
        resourcesUpdated,
        cursor,
        mismatches,
      } satisfies ScopeBackfillReport;
    });
    lastReport = report;
    batches += 1;
    if (report.completed) break;
  }
  return lastReport!;
}
