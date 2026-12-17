import type { FastifyRequest } from "fastify";
import type { AuthContext } from "../../../packages/core/src/auth.js";
import type { Database } from "../../../packages/db/src/db.js";
import { ensureDefaultScope } from "../../../packages/db/src/scopes.js";
import { ensureProjectEnvironment } from "../../../packages/core/src/workspace-agents.js";
import { ApiHttpError } from "./contracts.js";

export interface RequestedScope {
  projectId?: string;
  environmentId?: string;
  workspaceTenantId?: string;
}

export interface ResolvedScope {
  tenantId: string;
  projectId: string;
  environmentId: string;
  projectName: string;
  environmentName: string;
  isDefaultProject: boolean;
  isDefaultEnvironment: boolean;
  isProduction: boolean;
  via: "member" | "operator-grant";
  grantIds: string[];
  grantPermissions: string[];
  actorTenantId: string;
  actorPrincipalId: string;
}

export interface OperatorGrantAccessRow {
  id: string;
  workspace_tenant_id: string;
  operator_tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  grants: string[];
  reason: string | null;
  created_by_principal_id: string | null;
  created_at: Date;
  updated_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  revoked_by_principal_id: string | null;
  revision: number;
}

export interface OperatorGrantView {
  id: string;
  workspaceTenantId: string;
  operatorTenantId: string;
  projectId: string | null;
  environmentId: string | null;
  grants: string[];
  reason: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  revokedByPrincipalId: string | null;
  revision: number;
  active: boolean;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Explicit scope can arrive in headers, query, or a JSON body (first wins). */
export function requestedScope(request: FastifyRequest): RequestedScope {
  const headerValue = (name: string) => {
    const raw = request.headers[name];
    return nonEmptyString(typeof raw === "string" ? raw : Array.isArray(raw) ? raw[0] : undefined);
  };
  const query = (request.query ?? {}) as Record<string, unknown>;
  const body =
    request.body && typeof request.body === "object" && !Buffer.isBuffer(request.body)
      ? (request.body as Record<string, unknown>)
      : {};
  return {
    projectId: headerValue("x-project-id") ?? nonEmptyString(query.projectId) ?? nonEmptyString(body.projectId),
    environmentId:
      headerValue("x-environment-id") ??
      nonEmptyString(query.environmentId) ??
      nonEmptyString(body.environmentId),
    workspaceTenantId:
      headerValue("x-workspace-tenant-id") ??
      nonEmptyString(query.workspaceTenantId) ??
      nonEmptyString(body.workspaceTenantId),
  };
}

export function permissionAllowed(grants: readonly string[], required: string): boolean {
  if (!required) return true;
  const area = required.includes(":") ? required.split(":")[0]! : required;
  return grants.some((grant) => {
    if (grant === "*" || grant === required || grant === `${area}:*`) return true;
    if (required.endsWith(":read") && grant === `${area}:write`) return true;
    return false;
  });
}

export function serializeOperatorGrant(row: OperatorGrantAccessRow): OperatorGrantView {
  const active =
    row.revoked_at === null && (row.expires_at === null || new Date(row.expires_at).getTime() > Date.now());
  return {
    id: row.id,
    workspaceTenantId: row.workspace_tenant_id,
    operatorTenantId: row.operator_tenant_id,
    projectId: row.project_id,
    environmentId: row.environment_id,
    grants: row.grants ?? [],
    reason: row.reason,
    createdByPrincipalId: row.created_by_principal_id,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    revokedByPrincipalId: row.revoked_by_principal_id,
    revision: row.revision,
    active,
  };
}

export function serializeProject(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    description: row.description ?? null,
    isDefault: Boolean(row.is_default),
    revision: Number(row.revision),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    ...(row.access ? { access: row.access } : {}),
  };
}

export function serializeEnvironment(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    name: row.name,
    description: row.description ?? null,
    isDefault: Boolean(row.is_default),
    isProduction: Boolean(row.is_production),
    revision: Number(row.revision),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    ...(row.access ? { access: row.access } : {}),
  };
}

/**
 * Active delegated operator grants for the caller's tenant. When a
 * permission is supplied, only grants containing that permission are
 * returned. Expiry is evaluated in the database clock.
 */
export async function activeOperatorGrants(
  db: Database,
  auth: Pick<AuthContext, "tenantId">,
  permission?: string,
): Promise<OperatorGrantAccessRow[]> {
  const rows = await db.query<OperatorGrantAccessRow>(
    `select id, workspace_tenant_id, operator_tenant_id, project_id, environment_id,
            grants, reason, created_by_principal_id, created_at, updated_at,
            expires_at, revoked_at, revoked_by_principal_id, revision
     from operator_grants
     where operator_tenant_id = $1
       and revoked_at is null
       and (expires_at is null or expires_at > now())
     order by created_at asc, id asc`,
    [auth.tenantId],
  );
  return permission
    ? rows.filter((row) => permissionAllowed(row.grants ?? [], permission))
    : rows;
}

export function grantCoversScope(
  grant: Pick<OperatorGrantAccessRow, "workspace_tenant_id" | "project_id" | "environment_id">,
  target: { tenantId: string; projectId: string; environmentId: string },
): boolean {
  if (grant.workspace_tenant_id !== target.tenantId) return false;
  if (grant.project_id !== null && grant.project_id !== target.projectId) return false;
  if (grant.environment_id !== null && grant.environment_id !== target.environmentId) return false;
  return true;
}

async function authorizeTarget(
  db: Database,
  auth: AuthContext,
  target: {
    tenantId: string;
    projectId: string;
    environmentId: string;
    projectName: string;
    environmentName: string;
    isDefaultProject: boolean;
    isDefaultEnvironment: boolean;
    isProduction: boolean;
  },
  permission: string,
  missingMessage: string,
): Promise<ResolvedScope> {
  if (target.tenantId === auth.tenantId) {
    return {
      ...target,
      via: "member",
      grantIds: [],
      grantPermissions: [],
      actorTenantId: auth.tenantId,
      actorPrincipalId: auth.principalId,
    };
  }
  const grants = (await activeOperatorGrants(db, auth)).filter((grant) => grantCoversScope(grant, target));
  if (grants.length === 0) {
    throw new ApiHttpError(404, "NOT_FOUND", missingMessage, { retryable: false });
  }
  const grantIds = grants.map((grant) => grant.id);
  const permissions = [...new Set(grants.flatMap((grant) => grant.grants ?? []))];
  if (!permissionAllowed(permissions, permission)) {
    throw new ApiHttpError(
      403,
      "FORBIDDEN",
      `Delegated operator grant does not include ${permission}`,
      { retryable: false },
    );
  }
  return {
    ...target,
    via: "operator-grant",
    grantIds,
    grantPermissions: permissions,
    actorTenantId: auth.tenantId,
    actorPrincipalId: auth.principalId,
  };
}

/**
 * Resolve the effective project/environment for a request. Explicit targets
 * require tenant membership or an active delegated operator grant covering
 * the scope and permission. Missing targets resolve to the caller's own
 * default pair; legacy keys can never jump to another environment implicitly.
 */
export async function resolveScope(
  db: Database,
  auth: AuthContext,
  permission: string,
  requested: RequestedScope = {},
): Promise<ResolvedScope> {
  // A server-bound group restriction on an API key is authoritative: body,
  // query and header scope selectors can never override or escape it.
  if (auth.restrictedProjectId) {
    if (requested.workspaceTenantId && requested.workspaceTenantId !== auth.tenantId) {
      throw new ApiHttpError(403, "KEY_PROJECT_RESTRICTED", "API key is restricted to one group", { retryable: false });
    }
    if (requested.projectId && requested.projectId !== auth.restrictedProjectId) {
      throw new ApiHttpError(403, "KEY_PROJECT_RESTRICTED", "API key is restricted to another group", {
        fieldPath: "projectId",
        retryable: false,
      });
    }
    const project = await db.one<{
      id: string;
      tenant_id: string;
      name: string;
      is_default: boolean;
    }>(
      `select id, tenant_id, name, is_default from projects
       where id = $1 and tenant_id = $2 and archived_at is null`,
      [auth.restrictedProjectId, auth.tenantId],
    );
    if (!project) {
      throw new ApiHttpError(403, "KEY_PROJECT_RESTRICTED", "API key is restricted to a group that is not available", {
        retryable: false,
      });
    }
    if (requested.environmentId) {
      const row = await db.one<{
        id: string;
        tenant_id: string;
        project_id: string;
        environment_name: string;
        environment_default: boolean;
        environment_production: boolean;
        project_name: string;
        project_default: boolean;
      }>(
        `select e.id, e.tenant_id, e.project_id, e.name as environment_name,
                e.is_default as environment_default, e.is_production as environment_production,
                p.name as project_name, p.is_default as project_default
         from environments e
         join projects p on p.id = e.project_id and p.tenant_id = e.tenant_id
         where e.id = $1`,
        [requested.environmentId],
      );
      if (!row || row.tenant_id !== auth.tenantId || row.project_id !== project.id) {
        throw new ApiHttpError(404, "NOT_FOUND", "environment not found", { retryable: false });
      }
      return authorizeTarget(
        db,
        auth,
        {
          tenantId: row.tenant_id,
          projectId: row.project_id,
          environmentId: row.id,
          projectName: row.project_name,
          environmentName: row.environment_name,
          isDefaultProject: row.project_default,
          isDefaultEnvironment: row.environment_default,
          isProduction: row.environment_production,
        },
        permission,
        "environment not found",
      );
    }
    const environment = await db.tx((client) => ensureProjectEnvironment(client, auth.tenantId, project.id));
    return authorizeTarget(
      db,
      auth,
      {
        tenantId: auth.tenantId,
        projectId: project.id,
        environmentId: environment.id,
        projectName: project.name,
        environmentName: environment.name,
        isDefaultProject: project.is_default,
        isDefaultEnvironment: environment.isDefault,
        isProduction: environment.isProduction,
      },
      permission,
      "project not found",
    );
  }
  if (requested.environmentId) {
    const row = await db.one<{
      id: string;
      tenant_id: string;
      project_id: string;
      environment_name: string;
      environment_default: boolean;
      environment_production: boolean;
      project_name: string;
      project_default: boolean;
    }>(
      `select e.id, e.tenant_id, e.project_id, e.name as environment_name,
              e.is_default as environment_default, e.is_production as environment_production,
              p.name as project_name, p.is_default as project_default
       from environments e
       join projects p on p.id = e.project_id and p.tenant_id = e.tenant_id
       where e.id = $1`,
      [requested.environmentId],
    );
    if (
      !row ||
      (requested.workspaceTenantId && row.tenant_id !== requested.workspaceTenantId) ||
      (requested.projectId && row.project_id !== requested.projectId)
    ) {
      throw new ApiHttpError(404, "NOT_FOUND", "environment not found", { retryable: false });
    }
    return authorizeTarget(
      db,
      auth,
      {
        tenantId: row.tenant_id,
        projectId: row.project_id,
        environmentId: row.id,
        projectName: row.project_name,
        environmentName: row.environment_name,
        isDefaultProject: row.project_default,
        isDefaultEnvironment: row.environment_default,
        isProduction: row.environment_production,
      },
      permission,
      "environment not found",
    );
  }
  if (requested.projectId) {
    const project = await db.one<{
      id: string;
      tenant_id: string;
      name: string;
      is_default: boolean;
    }>(`select id, tenant_id, name, is_default from projects where id = $1`, [requested.projectId]);
    if (!project || (requested.workspaceTenantId && project.tenant_id !== requested.workspaceTenantId)) {
      throw new ApiHttpError(404, "NOT_FOUND", "project not found", { retryable: false });
    }
    if (project.tenant_id === auth.tenantId && project.is_default) {
      await db.tx((client) => ensureDefaultScope(client, auth.tenantId));
    }
    const environment = await db.one<{
      id: string;
      name: string;
      is_default: boolean;
      is_production: boolean;
    }>(
      `select id, name, is_default, is_production
       from environments where project_id = $1 and tenant_id = $2
       order by is_default desc, created_at asc limit 1`,
      [project.id, project.tenant_id],
    );
    if (!environment) {
      throw new ApiHttpError(
        400,
        "ENVIRONMENT_REQUIRED",
        "Project has no default environment; provide environmentId",
        { fieldPath: "environmentId", retryable: false },
      );
    }
    return authorizeTarget(
      db,
      auth,
      {
        tenantId: project.tenant_id,
        projectId: project.id,
        environmentId: environment.id,
        projectName: project.name,
        environmentName: environment.name,
        isDefaultProject: project.is_default,
        isDefaultEnvironment: environment.is_default,
        isProduction: environment.is_production,
      },
      permission,
      "project not found",
    );
  }
  if (requested.workspaceTenantId && requested.workspaceTenantId !== auth.tenantId) {
    throw new ApiHttpError(
      400,
      "ENVIRONMENT_REQUIRED",
      "An explicit environmentId or projectId is required for another workspace",
      { fieldPath: "environmentId", retryable: false },
    );
  }
  const scope = await db.tx((client) => ensureDefaultScope(client, auth.tenantId));
  const row = await db.one<{
    project_name: string;
    project_default: boolean;
    environment_name: string;
    environment_default: boolean;
    environment_production: boolean;
  }>(
    `select p.name as project_name, p.is_default as project_default,
            e.name as environment_name, e.is_default as environment_default,
            e.is_production as environment_production
     from projects p join environments e on e.project_id = p.id and e.tenant_id = p.tenant_id
     where p.id = $1 and e.id = $2 and p.tenant_id = $3`,
    [scope.projectId, scope.environmentId, auth.tenantId],
  );
  return {
    tenantId: auth.tenantId,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    projectName: row?.project_name ?? "Default project",
    environmentName: row?.environment_name ?? "Default environment",
    isDefaultProject: row?.project_default ?? true,
    isDefaultEnvironment: row?.environment_default ?? true,
    isProduction: row?.environment_production ?? false,
    via: "member",
    grantIds: [],
    grantPermissions: [],
    actorTenantId: auth.tenantId,
    actorPrincipalId: auth.principalId,
  };
}

/** True when a resource row is visible inside the resolved scope. */
export function resourceInScope(
  row: { tenant_id: string; project_id?: string | null; environment_id?: string | null },
  scope: ResolvedScope,
): boolean {
  if (row.tenant_id !== scope.tenantId) return false;
  if (row.project_id === scope.projectId && row.environment_id === scope.environmentId) return true;
  // Unmigrated legacy rows are logically in the tenant's default environment.
  return (
    scope.via === "member" &&
    scope.isDefaultProject &&
    scope.isDefaultEnvironment &&
    (row.project_id ?? null) === null &&
    (row.environment_id ?? null) === null
  );
}

export function scopeFilterSql(
  scope: ResolvedScope,
  alias: string,
  params: { tenant: number; project: number; environment: number; legacyDefault: number },
): string {
  return `${alias}.tenant_id = $${params.tenant} and (
    (${alias}.project_id = $${params.project} and ${alias}.environment_id = $${params.environment})
    or ($${params.legacyDefault}::boolean and ${alias}.project_id is null and ${alias}.environment_id is null)
  )`;
}

export function legacyDefaultAllowed(scope: ResolvedScope): boolean {
  return scope.via === "member" && scope.isDefaultProject && scope.isDefaultEnvironment;
}

export function requireAdmin(auth: Pick<AuthContext, "role">): void {
  if (auth.role !== "admin") {
    throw new ApiHttpError(403, "FORBIDDEN", "admin role required", { retryable: false });
  }
}

export function requireWorkspaceAdmin(
  auth: Pick<AuthContext, "tenantId" | "role">,
  workspaceTenantId: string,
): void {
  if (auth.tenantId !== workspaceTenantId || auth.role !== "admin") {
    throw new ApiHttpError(403, "FORBIDDEN", "admin role required for this workspace", {
      retryable: false,
    });
  }
}

const TEMPLATE_SECRET_KEYS = /secret|credential|token|password|authorization|cookie|api_?key|private_?key|headers/i;

/** Sanitize a neighbor's agent definition for read-only template sharing. */
export function sanitizeTemplateDefinition(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replace(/\bsk_[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]")
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  }
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeTemplateDefinition(item));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (TEMPLATE_SECRET_KEYS.test(key)) continue;
    out[key] = sanitizeTemplateDefinition(entry);
  }
  return out;
}
