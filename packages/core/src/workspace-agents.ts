import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Database } from "../../db/src/db.js";

export interface ProjectEnvironment {
  id: string;
  tenantId: string;
  projectId: string;
  name: string;
  isDefault: boolean;
  isProduction: boolean;
}

/**
 * Internal extension point for optional agent groups. Projects do not ask a
 * user to name or configure an environment: the lifecycle uses the project's
 * existing default environment when one exists, or creates one hidden behind
 * the agent API. Legacy explicitly scoped environment routes are unchanged.
 */
export async function ensureProjectEnvironment(
  client: Pick<PoolClient, "query">,
  tenantId: string,
  projectId: string,
): Promise<ProjectEnvironment> {
  const existing = await client.query<{
    id: string;
    tenant_id: string;
    project_id: string;
    name: string;
    is_default: boolean;
    is_production: boolean;
  }>(
    `select id, tenant_id, project_id, name, is_default, is_production
     from environments
     where tenant_id = $1 and project_id = $2
     order by is_default desc, created_at asc, id asc
     limit 1`,
    [tenantId, projectId],
  );
  const row = existing.rows[0];
  if (row) {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      projectId: row.project_id,
      name: row.name,
      isDefault: row.is_default,
      isProduction: row.is_production,
    };
  }
  const id = `env_group_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const inserted = await client.query<{
    id: string;
    tenant_id: string;
    project_id: string;
    name: string;
    is_default: boolean;
    is_production: boolean;
  }>(
    `insert into environments(id, tenant_id, project_id, name, description, is_default, is_production)
     values ($1, $2, $3, 'Default', 'Internal default for agent lifecycle; no environment setup is required', true, false)
     returning id, tenant_id, project_id, name, is_default, is_production`,
    [id, tenantId, projectId],
  );
  const created = inserted.rows[0]!;
  return {
    id: created.id,
    tenantId: created.tenant_id,
    projectId: created.project_id,
    name: created.name,
    isDefault: created.is_default,
    isProduction: created.is_production,
  };
}

export interface LifecycleInventoryReport {
  generatedAt: string;
  counts: {
    tenants: number;
    agents: number;
    lifecycleAgents: number;
    legacyAgents: number;
    projects: number;
    archivedProjects: number;
    defaults: number;
    nullScopeAgents: number;
    partialScopeAgents: number;
    agentsWithMultipleActiveDrafts: number;
    scopedPointers: number;
    agentsWithMultiplePointers: number;
    legacyDeploymentsWithoutPointer: number;
    pausedLiveAgents: number;
    conflictingBindings: number;
  };
  affectedIds: {
    defaultProjectIds: string[];
    defaultEnvironmentIds: string[];
    nullScopeAgentIds: string[];
    partialScopeAgentIds: string[];
    agentsWithMultipleActiveDrafts: string[];
    scopedPointerIds: string[];
    agentsWithMultiplePointers: string[];
    legacyDeploymentIdsWithoutPointer: string[];
    pausedLiveAgentIds: string[];
    conflictingBindingAgentIds: string[];
  };
}

/**
 * Read-only, secret-free upgrade inventory for the agent lifecycle cutover.
 * Never mutates data or guesses a live target.
 */
export async function lifecycleInventory(db: Database): Promise<LifecycleInventoryReport> {
  const rows = await db.query<Record<string, unknown>>(
    `select
       (select count(*)::int from tenants) as tenants,
       (select count(*)::int from agents) as agents,
       (select count(*)::int from agents where lifecycle_mode) as lifecycle_agents,
       (select count(*)::int from agents where not lifecycle_mode) as legacy_agents,
       (select count(*)::int from projects) as projects,
       (select count(*)::int from projects where archived_at is not null) as archived_projects,
       (select count(*)::int from projects where is_default) + (select count(*)::int from environments where is_default) as defaults,
       (select count(*)::int from agents where project_id is null and environment_id is null) as null_scope_agents,
       (select count(*)::int from agents where project_id is not null and environment_id is null) as partial_scope_agents,
       (select count(*)::int from environment_pointers where project_id is not null or environment_id is not null) as scoped_pointers,
       (select count(*)::int from deployments d where not exists (select 1 from environment_pointers p where p.deployment_id = d.id)) as legacy_deployments_without_pointer
    `,
  );
  const base = rows[0] ?? {};
  const grouped = async (sql: string): Promise<string[]> =>
    (await db.query<{ id: string }>(sql)).map((row) => row.id);
  const defaultProjectIds = await grouped(
    `select id from projects where is_default order by id`,
  );
  const defaultEnvironmentIds = await grouped(
    `select id from environments where is_default order by id`,
  );
  const nullScopeAgentIds = await grouped(
    `select id from agents where project_id is null and environment_id is null order by id`,
  );
  const partialScopeAgentIds = await grouped(
    `select id from agents where project_id is not null and environment_id is null order by id`,
  );
  const agentsWithMultipleActiveDrafts = await grouped(
    `select agent_id as id from agent_drafts
     where archived_at is null
     group by agent_id
     having count(*) > 1
     order by agent_id`,
  );
  const scopedPointerIds = await grouped(
    `select id from environment_pointers
     where project_id is not null or environment_id is not null
     order by id`,
  );
  const agentsWithMultiplePointers = await grouped(
    `select agent_id as id from environment_pointers
     group by agent_id
     having count(*) > 1
     order by agent_id`,
  );
  const legacyDeploymentIdsWithoutPointer = await grouped(
    `select d.id as id from deployments d
     where not exists (select 1 from environment_pointers p where p.deployment_id = d.id)
     order by d.id`,
  );
  const pausedLiveAgentIds = await grouped(
    `select distinct p.agent_id as id
     from environment_pointers p
     join deployments d on d.id = p.deployment_id
     where d.paused = true
     order by p.agent_id`,
  );
  const conflictingBindingAgentIds = await grouped(
    `select distinct a.id as id
     from agents a
     left join environments e on e.id = a.environment_id
     left join environment_pointers p on p.agent_id = a.id
     left join deployments d on d.id = p.deployment_id
     where
       (a.environment_id is not null and (e.id is null or e.project_id is distinct from a.project_id))
       or (a.project_id is not null and a.environment_id is null)
       or (p.id is not null and (d.id is null or d.agent_id <> a.id))
       or (a.lifecycle_mode and a.project_id is null and a.environment_id is not null)
       or exists (
         select 1 from agent_drafts dr
         where dr.agent_id = a.id and dr.archived_at is null and dr.lifecycle_current
         group by dr.agent_id having count(*) > 1
       )
     order by a.id`,
  );
  return {
    generatedAt: new Date().toISOString(),
    counts: {
      tenants: Number(base.tenants ?? 0),
      agents: Number(base.agents ?? 0),
      lifecycleAgents: Number(base.lifecycle_agents ?? 0),
      legacyAgents: Number(base.legacy_agents ?? 0),
      projects: Number(base.projects ?? 0),
      archivedProjects: Number(base.archived_projects ?? 0),
      defaults: Number(base.defaults ?? 0),
      nullScopeAgents: nullScopeAgentIds.length,
      partialScopeAgents: partialScopeAgentIds.length,
      agentsWithMultipleActiveDrafts: agentsWithMultipleActiveDrafts.length,
      scopedPointers: scopedPointerIds.length,
      agentsWithMultiplePointers: agentsWithMultiplePointers.length,
      legacyDeploymentsWithoutPointer: legacyDeploymentIdsWithoutPointer.length,
      pausedLiveAgents: pausedLiveAgentIds.length,
      conflictingBindings: conflictingBindingAgentIds.length,
    },
    affectedIds: {
      defaultProjectIds,
      defaultEnvironmentIds,
      nullScopeAgentIds,
      partialScopeAgentIds,
      agentsWithMultipleActiveDrafts,
      scopedPointerIds,
      agentsWithMultiplePointers,
      legacyDeploymentIdsWithoutPointer,
      pausedLiveAgentIds,
      conflictingBindingAgentIds,
    },
  };
}
