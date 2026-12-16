import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import type { ServerConfig } from "../config.js";
import { canonicalManifestJson } from "../applications.js";
import { WorkflowError, type WorkflowScope } from "./store.js";
import { assertWorkflowExecutionMode, cancelWorkflowRun, createWorkflowRun } from "./runtime.js";

/**
 * Versioned workflow trigger bindings (AGT-38).
 *
 * Triggers bind an active deployment + pinned workflow revision to either a
 * timezone-aware daily schedule or an authenticated named event. They execute
 * with a checked service identity, bounded concurrency, explicit missed-run
 * behavior, duplicate suppression by invocation key, deployment pause checks
 * and declared stop conditions (reply/booking/opt-out).
 */

export type TriggerKind = "schedule" | "event";

export interface WorkflowTriggerRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  name: string;
  current_version: number | null;
  latest_version: number;
  status: "draft" | "active" | "stopped" | "disabled";
  deployment_id: string;
  workflow_id: string;
  workflow_revision: number;
  kind: TriggerKind;
  config: Record<string, unknown>;
  service_principal_id: string;
  stop_condition: string | null;
  stopped_at: Date | null;
  next_run_at: Date | null;
  created_by_principal_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface TriggerVersionRow {
  id: string;
  trigger_id: string;
  tenant_id: string;
  version: number;
  status: "draft" | "active" | "superseded";
  deployment_id: string;
  workflow_id: string;
  workflow_revision: number;
  kind: TriggerKind;
  config: Record<string, unknown>;
  service_principal_id: string;
  digest: string;
  created_by_principal_id: string | null;
  created_at: Date;
  activated_at: Date | null;
}

export interface TriggerInvocationRow {
  id: string;
  tenant_id: string;
  trigger_id: string;
  trigger_version: number;
  kind: TriggerKind;
  dedupe_key: string | null;
  status: string;
  run_id: string | null;
  scheduled_for: Date | null;
  detail: Record<string, unknown>;
  created_at: Date;
}

const SCOPE_SQL = (alias: string, start: number): string => {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("tenant_id")} = $${start} and ((${col("project_id")} = $${start + 1} and ${col("environment_id")} = $${start + 2}) or ($${start + 3}::boolean and ${col("project_id")} is null and ${col("environment_id")} is null)))`;
};

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function serializeWorkflowTrigger(row: WorkflowTriggerRow): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    currentVersion: row.current_version === null ? null : Number(row.current_version),
    latestVersion: Number(row.latest_version),
    status: row.status,
    deploymentId: row.deployment_id,
    workflowId: row.workflow_id,
    workflowRevision: Number(row.workflow_revision),
    kind: row.kind,
    config: row.config ?? {},
    servicePrincipalId: row.service_principal_id,
    stopCondition: row.stop_condition ?? null,
    stoppedAt: iso(row.stopped_at),
    nextRunAt: iso(row.next_run_at),
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function serializeTriggerVersion(row: TriggerVersionRow): Record<string, unknown> {
  return {
    id: row.id,
    triggerId: row.trigger_id,
    version: Number(row.version),
    status: row.status,
    deploymentId: row.deployment_id,
    workflowId: row.workflow_id,
    workflowRevision: Number(row.workflow_revision),
    kind: row.kind,
    config: row.config ?? {},
    servicePrincipalId: row.service_principal_id,
    digest: row.digest,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: iso(row.created_at),
    activatedAt: iso(row.activated_at),
  };
}

export function serializeTriggerInvocation(row: TriggerInvocationRow): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    triggerId: row.trigger_id,
    triggerVersion: Number(row.trigger_version),
    kind: row.kind,
    dedupeKey: row.dedupe_key,
    status: row.status,
    runId: row.run_id ?? null,
    scheduledFor: iso(row.scheduled_for),
    detail: row.detail ?? {},
    createdAt: iso(row.created_at),
  };
}

// ---------------------------------------------------------------------------
// Schedule calculation (controlled clock, timezone aware)
// ---------------------------------------------------------------------------

function timezoneParts(date: Date, timezone: string) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = formatter.formatToParts(date);
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") map[part.type] = Number(part.value);
  }
  return {
    year: map.year ?? 1970,
    month: map.month ?? 1,
    day: map.day ?? 1,
    hour: map.hour ?? 0,
    minute: map.minute ?? 0,
    second: map.second ?? 0,
  };
}

function timezoneOffsetMs(date: Date, timezone: string): number {
  const parts = timezoneParts(date, timezone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const floored = Math.floor(date.getTime() / 1000) * 1000;
  return asUtc - floored;
}

function zonedTimeToUtc(timezone: string, year: number, month: number, day: number, hour: number, minute: number): Date {
  const targetLocalAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = targetLocalAsUtc;
  for (let index = 0; index < 3; index += 1) {
    const offset = timezoneOffsetMs(new Date(guess), timezone);
    guess = targetLocalAsUtc - offset;
  }
  return new Date(guess);
}

export interface ScheduleConfig {
  timezone: string;
  at: string;
  daysOfWeek?: number[];
  missedRunBehavior?: "skip" | "catch_up_once";
  graceMs?: number;
  maxConcurrentRuns?: number;
  stopConditions?: string[];
  requiredGrants?: string[];
}

export interface EventConfig {
  eventName: string;
  maxConcurrentRuns?: number;
  stopConditions?: string[];
  requiredGrants?: string[];
}

function validateCommonConfig(kind: TriggerKind, config: unknown): string[] {
  const issues: string[] = [];
  if (!isRecord(config)) return ["config must be an object"];
  if (config.maxConcurrentRuns !== undefined && (!Number.isInteger(config.maxConcurrentRuns) || Number(config.maxConcurrentRuns) < 1)) {
    issues.push("maxConcurrentRuns must be a positive integer");
  }
  if (
    config.stopConditions !== undefined &&
    (!Array.isArray(config.stopConditions) || config.stopConditions.some((entry) => typeof entry !== "string" || !entry.trim()))
  ) {
    issues.push("stopConditions must be an array of non-empty strings");
  }
  if (
    config.requiredGrants !== undefined &&
    (!Array.isArray(config.requiredGrants) || config.requiredGrants.some((entry) => typeof entry !== "string" || !entry.trim()))
  ) {
    issues.push("requiredGrants must be an array of non-empty strings");
  }
  if (kind === "schedule") {
    if (typeof config.timezone !== "string" || !config.timezone.trim()) {
      issues.push("schedule timezone is required");
    } else {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: config.timezone }).format(new Date());
      } catch {
        issues.push(`unknown timezone "${config.timezone}"`);
      }
    }
    if (typeof config.at !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(config.at)) {
      issues.push("schedule at must be HH:MM (24h)");
    }
    if (
      config.daysOfWeek !== undefined &&
      (!Array.isArray(config.daysOfWeek) ||
        config.daysOfWeek.some((day) => !Number.isInteger(day) || Number(day) < 0 || Number(day) > 6))
    ) {
      issues.push("daysOfWeek must be an array of integers 0-6 (Sunday=0)");
    }
    if (
      config.missedRunBehavior !== undefined &&
      config.missedRunBehavior !== "skip" &&
      config.missedRunBehavior !== "catch_up_once"
    ) {
      issues.push('missedRunBehavior must be "skip" or "catch_up_once"');
    }
    if (config.graceMs !== undefined && (!Number.isInteger(config.graceMs) || Number(config.graceMs) < 0)) {
      issues.push("graceMs must be a non-negative integer");
    }
  } else {
    if (
      typeof config.eventName !== "string" ||
      !/^[A-Za-z0-9._:-]{1,120}$/.test(config.eventName)
    ) {
      issues.push("eventName must be a non-empty event identifier");
    }
  }
  return issues;
}

export function validateTriggerConfig(kind: TriggerKind, config: unknown): void {
  const issues = validateCommonConfig(kind, config);
  if (issues.length > 0) {
    throw new WorkflowError(400, "INVALID_TRIGGER", "trigger configuration is invalid", { issues });
  }
}

export function triggerConfigDigest(kind: TriggerKind, config: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalManifestJson({ kind, config })).digest("hex");
}

export function nextScheduledOccurrence(config: ScheduleConfig, after: Date): Date {
  const timezone = config.timezone || "UTC";
  const [hour, minute] = config.at.split(":").map(Number) as [number, number];
  const allowedDays = Array.isArray(config.daysOfWeek) && config.daysOfWeek.length > 0
    ? new Set(config.daysOfWeek.map(Number))
    : null;
  const local = timezoneParts(after, timezone);
  for (let offset = 0; offset < 370; offset += 1) {
    const civil = new Date(Date.UTC(local.year, local.month - 1, local.day + offset, 0, 0, 0));
    const dayOfWeek = civil.getUTCDay();
    if (allowedDays && !allowedDays.has(dayOfWeek)) continue;
    const candidate = zonedTimeToUtc(
      timezone,
      civil.getUTCFullYear(),
      civil.getUTCMonth() + 1,
      civil.getUTCDate(),
      hour,
      minute,
    );
    if (candidate.getTime() > after.getTime()) return candidate;
  }
  throw new WorkflowError(500, "SCHEDULE_UNRESOLVABLE", "could not compute the next schedule occurrence");
}

// ---------------------------------------------------------------------------
// Trigger identity and deployment checks
// ---------------------------------------------------------------------------

function scopeFromTrigger(row: WorkflowTriggerRow): WorkflowScope {
  return {
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    legacyDefault: row.project_id === null && row.environment_id === null,
  };
}

async function requiredServiceIdentity(
  db: Database,
  trigger: Pick<WorkflowTriggerRow, "tenant_id" | "service_principal_id" | "config">,
): Promise<{ ok: true; grants: string[] } | { ok: false; message: string }> {
  const principal = await db.one<{ id: string; grants: string[] | null }>(
    `select id, grants from principals where id = $1 and tenant_id = $2`,
    [trigger.service_principal_id, trigger.tenant_id],
  );
  if (!principal) {
    return { ok: false, message: "service principal no longer exists" };
  }
  const required = Array.isArray(trigger.config.requiredGrants) && trigger.config.requiredGrants.length > 0
    ? trigger.config.requiredGrants.map(String)
    : ["workflows:run"];
  const grants = Array.isArray(principal.grants) ? principal.grants : [];
  if (!grants.includes("*") && !required.every((grant) => grants.includes(grant))) {
    return { ok: false, message: `service principal is missing required grants: ${required.join(", ")}` };
  }
  return { ok: true, grants };
}

async function deploymentState(
  db: Database,
  scope: WorkflowScope,
  deploymentId: string,
): Promise<{ active: boolean; paused: boolean; reason: string | null }> {
  const row = await db.one<{
    id: string;
    paused: boolean;
    pointer_deployment_id: string | null;
  }>(
    `select d.id, d.paused, p.deployment_id as pointer_deployment_id
     from deployments d
     left join environment_pointers p
       on p.tenant_id = d.tenant_id and p.agent_id = d.agent_id
      and coalesce(p.project_id, '') = coalesce(d.project_id, '')
      and coalesce(p.environment_id, '') = coalesce(d.environment_id, '')
     where d.id = $1
       and d.tenant_id = $2
       and (
         (d.project_id = $3 and d.environment_id = $4)
         or ($5::boolean and d.project_id is null and d.environment_id is null)
       )
     limit 1`,
    [deploymentId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!row) return { active: false, paused: false, reason: "DEPLOYMENT_NOT_FOUND" };
  if (row.paused) return { active: true, paused: true, reason: "DEPLOYMENT_PAUSED" };
  if (row.pointer_deployment_id !== row.id) {
    return { active: false, paused: false, reason: "DEPLOYMENT_NOT_ACTIVE" };
  }
  return { active: true, paused: false, reason: null };
}

async function activeTriggerRuns(db: Database, triggerId: string): Promise<number> {
  const row = await db.one<{ count: number }>(
    `select count(*)::int as count
     from workflow_trigger_invocations i
     join workflow_runs r on r.id = i.run_id
     where i.trigger_id = $1 and r.status in ('queued', 'running', 'waiting')`,
    [triggerId],
  );
  return Number(row?.count ?? 0);
}

async function loadPublishedWorkflowRevision(
  db: Database,
  scope: WorkflowScope,
  workflowId: string,
  revision?: number,
): Promise<{ revision: number; digest: string }> {
  const workflow = await db.one<{ id: string }>(
    `select id from workflows where id = $1 and ${SCOPE_SQL("", 2)} and archived_at is null`,
    [workflowId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!workflow) throw new WorkflowError(404, "NOT_FOUND", "workflow not found");
  if (revision !== undefined) {
    const row = await db.one<{ revision: number; digest: string; status: string }>(
      `select revision, digest, status from workflow_revisions
       where workflow_id = $1 and tenant_id = $2 and revision = $3`,
      [workflowId, scope.tenantId, revision],
    );
    if (!row) throw new WorkflowError(404, "NOT_FOUND", "workflow revision not found");
    if (row.status !== "published") {
      throw new WorkflowError(409, "WORKFLOW_NOT_PUBLISHED", "trigger must bind a published workflow revision");
    }
    return { revision: Number(row.revision), digest: row.digest };
  }
  const row = await db.one<{ revision: number; digest: string }>(
    `select revision, digest from workflow_revisions
     where workflow_id = $1 and tenant_id = $2 and status = 'published'
     order by revision desc limit 1`,
    [workflowId, scope.tenantId],
  );
  if (!row) throw new WorkflowError(409, "WORKFLOW_NOT_PUBLISHED", "workflow has no published revision");
  return { revision: Number(row.revision), digest: row.digest };
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new WorkflowError(400, "INVALID_TRIGGER", `${field} is required`, {}, field);
  }
  return value.trim();
}

export async function createWorkflowTrigger(
  db: Database,
  input: {
    scope: WorkflowScope;
    name: string;
    deploymentId: string;
    workflowId: string;
    workflowRevision?: number;
    kind: TriggerKind;
    config: Record<string, unknown>;
    servicePrincipalId: string;
    principalId?: string;
  },
): Promise<{ trigger: Record<string, unknown>; version: Record<string, unknown> }> {
  const name = input.name?.trim();
  if (!name) throw new WorkflowError(400, "INVALID_TRIGGER", "name is required", {}, "name");
  if (input.kind !== "schedule" && input.kind !== "event") {
    throw new WorkflowError(400, "INVALID_TRIGGER", 'kind must be "schedule" or "event"', {}, "kind");
  }
  validateTriggerConfig(input.kind, input.config);
  const deploymentId = requireString(input.deploymentId, "deploymentId");
  const workflowId = requireString(input.workflowId, "workflowId");
  const servicePrincipalId = requireString(input.servicePrincipalId, "servicePrincipalId");
  const deployment = await db.one<{ id: string }>(
    `select id from deployments where id = $1 and tenant_id = $2
       and ((project_id = $3 and environment_id = $4) or ($5::boolean and project_id is null and environment_id is null))`,
    [deploymentId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
  );
  if (!deployment) throw new WorkflowError(404, "DEPLOYMENT_NOT_FOUND", "deployment not found in this scope");
  const revision = await loadPublishedWorkflowRevision(db, input.scope, workflowId, input.workflowRevision);
  const principal = await db.one<{ id: string }>(
    `select id from principals where id = $1 and tenant_id = $2`,
    [servicePrincipalId, input.scope.tenantId],
  );
  if (!principal) {
    throw new WorkflowError(400, "SERVICE_PRINCIPAL_NOT_FOUND", "service principal was not found", {}, "servicePrincipalId");
  }
  const id = randomUUID();
  const versionId = randomUUID();
  try {
    await db.tx(async (client) => {
      await client.query(
        `insert into workflow_triggers(
           id, tenant_id, project_id, environment_id, name, current_version, latest_version, status,
           deployment_id, workflow_id, workflow_revision, kind, config, service_principal_id, created_by_principal_id
         ) values ($1, $2, $3, $4, $5, null, 1, 'draft', $6, $7, $8, $9, $10::jsonb, $11, $12)`,
        [
          id,
          input.scope.tenantId,
          input.scope.projectId,
          input.scope.environmentId,
          name,
          deploymentId,
          workflowId,
          revision.revision,
          input.kind,
          JSON.stringify(input.config),
          servicePrincipalId,
          input.principalId ?? null,
        ],
      );
      await client.query(
        `insert into workflow_trigger_versions(
           id, trigger_id, tenant_id, version, status, deployment_id, workflow_id, workflow_revision,
           kind, config, service_principal_id, digest, created_by_principal_id
         ) values ($1, $2, $3, 1, 'draft', $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
        [
          versionId,
          id,
          input.scope.tenantId,
          deploymentId,
          workflowId,
          revision.revision,
          input.kind,
          JSON.stringify(input.config),
          servicePrincipalId,
          triggerConfigDigest(input.kind, input.config),
          input.principalId ?? null,
        ],
      );
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new WorkflowError(409, "TRIGGER_EXISTS", `trigger "${name}" already exists in this scope`);
    }
    throw error;
  }
  const trigger = await db.one<WorkflowTriggerRow>(`select * from workflow_triggers where id = $1`, [id]);
  const version = await db.one<TriggerVersionRow>(`select * from workflow_trigger_versions where id = $1`, [versionId]);
  return { trigger: serializeWorkflowTrigger(trigger!), version: serializeTriggerVersion(version!) };
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "23505");
}

export async function createWorkflowTriggerVersion(
  db: Database,
  input: {
    scope: WorkflowScope;
    triggerId: string;
    deploymentId?: string;
    workflowId?: string;
    workflowRevision?: number;
    kind?: TriggerKind;
    config?: Record<string, unknown>;
    servicePrincipalId?: string;
    principalId?: string;
  },
): Promise<{ version: Record<string, unknown> }> {
  return db.tx(async (client) => {
    const triggerResult = await client.query<WorkflowTriggerRow>(
      `select * from workflow_triggers where id = $1 and ${SCOPE_SQL("", 2)} for update`,
      [input.triggerId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
    );
    const trigger = triggerResult.rows[0];
    if (!trigger) throw new WorkflowError(404, "NOT_FOUND", "workflow trigger not found");
    const latestResult = await client.query<TriggerVersionRow>(
      `select * from workflow_trigger_versions where trigger_id = $1 order by version desc limit 1`,
      [trigger.id],
    );
    const latest = latestResult.rows[0]!;
    const kind = input.kind ?? latest.kind;
    const config = input.config ?? latest.config;
    validateTriggerConfig(kind, config);
    const deploymentId = input.deploymentId ?? latest.deployment_id;
    const workflowId = input.workflowId ?? latest.workflow_id;
    const servicePrincipalId = input.servicePrincipalId ?? latest.service_principal_id;
    const deployment = await client.query(
      `select id from deployments where id = $1 and tenant_id = $2
         and ((project_id = $3 and environment_id = $4) or ($5::boolean and project_id is null and environment_id is null))`,
      [deploymentId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
    );
    if (!deployment.rows[0]) throw new WorkflowError(404, "DEPLOYMENT_NOT_FOUND", "deployment not found in this scope");
    const revision = await loadPublishedWorkflowRevision(db, input.scope, workflowId, input.workflowRevision);
    const principal = await client.query(`select id from principals where id = $1 and tenant_id = $2`, [
      servicePrincipalId,
      input.scope.tenantId,
    ]);
    if (!principal.rows[0]) {
      throw new WorkflowError(400, "SERVICE_PRINCIPAL_NOT_FOUND", "service principal was not found", {}, "servicePrincipalId");
    }
    const version = Number(latest.version) + 1;
    const inserted = await client.query<TriggerVersionRow>(
      `insert into workflow_trigger_versions(
         id, trigger_id, tenant_id, version, status, deployment_id, workflow_id, workflow_revision,
         kind, config, service_principal_id, digest, created_by_principal_id
       ) values ($1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9::jsonb, $10, $11, $12) returning *`,
      [
        randomUUID(),
        trigger.id,
        trigger.tenant_id,
        version,
        deploymentId,
        workflowId,
        revision.revision,
        kind,
        JSON.stringify(config),
        servicePrincipalId,
        triggerConfigDigest(kind, config),
        input.principalId ?? null,
      ],
    );
    await client.query(`update workflow_triggers set latest_version = $2, updated_at = now() where id = $1`, [
      trigger.id,
      version,
    ]);
    return { version: serializeTriggerVersion(inserted.rows[0]!) };
  });
}

export async function activateWorkflowTriggerVersion(
  db: Database,
  input: { scope: WorkflowScope; triggerId: string; version: number; principalId?: string; config: ServerConfig },
): Promise<{ trigger: Record<string, unknown>; version: Record<string, unknown> }> {
  return db.tx(async (client) => {
    const triggerResult = await client.query<WorkflowTriggerRow>(
      `select * from workflow_triggers where id = $1 and ${SCOPE_SQL("", 2)} for update`,
      [input.triggerId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
    );
    const trigger = triggerResult.rows[0];
    if (!trigger) throw new WorkflowError(404, "NOT_FOUND", "workflow trigger not found");
    const versionResult = await client.query<TriggerVersionRow>(
      `select * from workflow_trigger_versions where trigger_id = $1 and version = $2 for update`,
      [trigger.id, input.version],
    );
    const version = versionResult.rows[0];
    if (!version) throw new WorkflowError(404, "NOT_FOUND", "trigger version not found");
    const scope = scopeFromTrigger(trigger);
    const deployment = await deploymentState(db, scope, version.deployment_id);
    if (!deployment.active) {
      throw new WorkflowError(409, "DEPLOYMENT_NOT_ACTIVE", "trigger binding requires an active deployment");
    }
    const revision = await loadPublishedWorkflowRevision(db, scope, version.workflow_id, version.workflow_revision);
    const definitionRow = await client.query<{ definition: unknown }>(
      `select definition from workflow_revisions where workflow_id = $1 and tenant_id = $2 and revision = $3`,
      [version.workflow_id, trigger.tenant_id, version.workflow_revision],
    );
    // Preflight the execution mode before activating a trigger binding.
    assertWorkflowExecutionMode(input.config, definitionRow.rows[0]?.definition);
    const service = await requiredServiceIdentity(db, {
      tenant_id: trigger.tenant_id,
      service_principal_id: version.service_principal_id,
      config: version.config,
    });
    if (!service.ok) {
      throw new WorkflowError(403, "SERVICE_IDENTITY_NOT_APPROVED", service.message);
    }
    await client.query(
      `update workflow_trigger_versions set status = 'superseded'
       where trigger_id = $1 and status = 'active' and version <> $2`,
      [trigger.id, version.version],
    );
    const activated = await client.query<TriggerVersionRow>(
      `update workflow_trigger_versions set status = 'active', activated_at = now()
       where id = $1 returning *`,
      [version.id],
    );
    const nextRunAt =
      version.kind === "schedule"
        ? nextScheduledOccurrence(version.config as unknown as ScheduleConfig, new Date())
        : null;
    const updated = await client.query<WorkflowTriggerRow>(
      `update workflow_triggers
       set current_version = $2, status = 'active', deployment_id = $3, workflow_id = $4,
           workflow_revision = $5, kind = $6, config = $7::jsonb, service_principal_id = $8,
           stop_condition = null, stopped_at = null, next_run_at = $9, updated_at = now()
       where id = $1 returning *`,
      [
        trigger.id,
        version.version,
        version.deployment_id,
        version.workflow_id,
        revision.revision,
        version.kind,
        JSON.stringify(version.config),
        version.service_principal_id,
        nextRunAt,
      ],
    );
    return {
      trigger: serializeWorkflowTrigger(updated.rows[0]!),
      version: serializeTriggerVersion(activated.rows[0]!),
    };
  });
}

export async function getWorkflowTrigger(
  db: Database,
  scope: WorkflowScope,
  triggerId: string,
): Promise<Record<string, unknown>> {
  const trigger = await db.one<WorkflowTriggerRow>(
    `select * from workflow_triggers where id = $1 and ${SCOPE_SQL("", 2)}`,
    [triggerId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!trigger) throw new WorkflowError(404, "NOT_FOUND", "workflow trigger not found");
  const versions = await db.query<TriggerVersionRow>(
    `select * from workflow_trigger_versions where trigger_id = $1 order by version asc`,
    [triggerId],
  );
  const invocations = await db.query<TriggerInvocationRow>(
    `select * from workflow_trigger_invocations where trigger_id = $1 order by created_at desc limit 50`,
    [triggerId],
  );
  return {
    trigger: serializeWorkflowTrigger(trigger),
    versions: versions.map(serializeTriggerVersion),
    invocations: invocations.map(serializeTriggerInvocation),
  };
}

export async function listWorkflowTriggers(
  db: Database,
  scope: WorkflowScope,
): Promise<Array<Record<string, unknown>>> {
  const rows = await db.query<WorkflowTriggerRow>(
    `select * from workflow_triggers where ${SCOPE_SQL("", 1)} order by created_at desc limit 100`,
    [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  return rows.map(serializeWorkflowTrigger);
}

export async function stopWorkflowTrigger(
  db: Database,
  input: {
    scope: WorkflowScope;
    triggerId: string;
    condition: string;
    reason?: string;
    principalId?: string;
    recordInvocation?: boolean;
  },
): Promise<Record<string, unknown>> {
  const result = await db.tx(async (client) => {
    const triggerResult = await client.query<WorkflowTriggerRow>(
      `select * from workflow_triggers where id = $1 and ${SCOPE_SQL("", 2)} for update`,
      [input.triggerId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
    );
    const trigger = triggerResult.rows[0];
    if (!trigger) throw new WorkflowError(404, "NOT_FOUND", "workflow trigger not found");
    const updated =
      trigger.status === "stopped"
        ? triggerResult
        : await client.query<WorkflowTriggerRow>(
            `update workflow_triggers
             set status = 'stopped', stop_condition = $2, stopped_at = now(), updated_at = now()
             where id = $1 returning *`,
            [trigger.id, input.condition],
          );
    const activeRuns = await client.query<{ run_id: string }>(
      `select distinct i.run_id
       from workflow_trigger_invocations i
       join workflow_runs r on r.id = i.run_id
       where i.trigger_id = $1 and i.run_id is not null and r.status in ('queued', 'running', 'waiting')`,
      [trigger.id],
    );
    return {
      trigger: updated.rows[0]!,
      activeRunIds: activeRuns.rows.map((row) => row.run_id),
    };
  });
  const cancelledRunIds: string[] = [];
  for (const runId of result.activeRunIds) {
    try {
      await cancelWorkflowRun(db, scopeFromTrigger(result.trigger), runId, {
        reason: `trigger stop condition: ${input.condition}`,
        principalId: input.principalId,
      });
      cancelledRunIds.push(runId);
    } catch {
      // run became terminal concurrently
    }
  }
  const invocation =
    input.recordInvocation === false
      ? null
      : await insertTriggerInvocation(db, {
          tenantId: result.trigger.tenant_id,
          triggerId: result.trigger.id,
          triggerVersion: Number(result.trigger.current_version ?? result.trigger.latest_version),
          kind: result.trigger.kind,
          dedupeKey: null,
          status: "stopped",
          runId: null,
          scheduledFor: null,
          detail: {
            condition: input.condition,
            ...(input.reason ? { reason: input.reason } : {}),
            cancelledRunIds,
          },
        });
  return {
    trigger: serializeWorkflowTrigger(result.trigger),
    cancelledRunIds,
    ...(invocation ? { invocation: serializeTriggerInvocation(invocation) } : {}),
  };
}

async function insertTriggerInvocation(
  db: Database,
  input: {
    tenantId: string;
    triggerId: string;
    triggerVersion: number;
    kind: TriggerKind;
    dedupeKey: string | null;
    status: string;
    runId: string | null;
    scheduledFor: Date | null;
    detail: Record<string, unknown>;
  },
): Promise<TriggerInvocationRow> {
  const id = randomUUID();
  const inserted = await db.one<TriggerInvocationRow>(
    `insert into workflow_trigger_invocations(
       id, tenant_id, trigger_id, trigger_version, kind, dedupe_key, status, run_id, scheduled_for, detail
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
     on conflict (trigger_id, dedupe_key) where dedupe_key is not null do nothing
     returning *`,
    [
      id,
      input.tenantId,
      input.triggerId,
      input.triggerVersion,
      input.kind,
      input.dedupeKey,
      input.status,
      input.runId,
      input.scheduledFor,
      JSON.stringify(input.detail),
    ],
  );
  if (inserted) return inserted;
  const existing = await db.one<TriggerInvocationRow>(
    `select * from workflow_trigger_invocations where trigger_id = $1 and dedupe_key = $2`,
    [input.triggerId, input.dedupeKey],
  );
  return existing!;
}

async function findInvocationByDedupe(
  db: Database,
  triggerId: string,
  dedupeKey: string,
): Promise<TriggerInvocationRow | undefined> {
  return db.one<TriggerInvocationRow>(
    `select * from workflow_trigger_invocations where trigger_id = $1 and dedupe_key = $2`,
    [triggerId, dedupeKey],
  );
}

async function attemptTriggerInvocation(
  db: Database,
  input: {
    trigger: WorkflowTriggerRow;
    config: ServerConfig;
    dedupeKey: string | null;
    scheduledFor: Date | null;
    runInput: Record<string, unknown>;
    facts: Record<string, unknown>;
    detail: Record<string, unknown>;
    missed: boolean;
  },
): Promise<{ invocation: TriggerInvocationRow; runId: string | null; duplicate: boolean }> {
  const { trigger } = input;
  const base = {
    tenantId: trigger.tenant_id,
    triggerId: trigger.id,
    triggerVersion: Number(trigger.current_version ?? trigger.latest_version),
    kind: trigger.kind,
    dedupeKey: input.dedupeKey,
    scheduledFor: input.scheduledFor,
  };
  if (input.dedupeKey) {
    const existing = await findInvocationByDedupe(db, trigger.id, input.dedupeKey);
    if (existing) return { invocation: existing, runId: existing.run_id, duplicate: true };
  }
  if (trigger.status !== "active" || trigger.stopped_at) {
    const invocation = await insertTriggerInvocation(db, {
      ...base,
      status: "skipped_stop",
      runId: null,
      detail: { ...input.detail, stopCondition: trigger.stop_condition ?? null },
    });
    return { invocation, runId: null, duplicate: false };
  }
  const scope = scopeFromTrigger(trigger);
  const deployment = await deploymentState(db, scope, trigger.deployment_id);
  if (deployment.paused || !deployment.active) {
    const invocation = await insertTriggerInvocation(db, {
      ...base,
      status: "skipped_paused",
      runId: null,
      detail: { ...input.detail, reason: deployment.reason },
    });
    return { invocation, runId: null, duplicate: false };
  }
  const service = await requiredServiceIdentity(db, trigger);
  if (!service.ok) {
    const invocation = await insertTriggerInvocation(db, {
      ...base,
      status: "blocked",
      runId: null,
      detail: { ...input.detail, code: "SERVICE_IDENTITY_REVOKED", message: service.message },
    });
    return { invocation, runId: null, duplicate: false };
  }
  if (input.missed) {
    const behavior = String(trigger.config.missedRunBehavior ?? "skip");
    if (behavior !== "catch_up_once") {
      const invocation = await insertTriggerInvocation(db, {
        ...base,
        status: "missed",
        runId: null,
        detail: { ...input.detail, missedRunBehavior: behavior },
      });
      return { invocation, runId: null, duplicate: false };
    }
  }
  const maxConcurrentRuns =
    Number.isInteger(trigger.config.maxConcurrentRuns) && Number(trigger.config.maxConcurrentRuns) > 0
      ? Number(trigger.config.maxConcurrentRuns)
      : 1;
  const active = await activeTriggerRuns(db, trigger.id);
  if (active >= maxConcurrentRuns) {
    const invocation = await insertTriggerInvocation(db, {
      ...base,
      status: "skipped_concurrency",
      runId: null,
      detail: { ...input.detail, activeRuns: active, maxConcurrentRuns },
    });
    return { invocation, runId: null, duplicate: false };
  }
  let runId: string | null;
  try {
    const run = await createWorkflowRun(db, {
      scope,
      workflowId: trigger.workflow_id,
      revision: trigger.workflow_revision,
      input: input.runInput,
      facts: input.facts,
      principalId: trigger.service_principal_id,
      principalGrants: service.grants,
      config: input.config,
    });
    runId = String(run.id);
  } catch (error) {
    const code = error instanceof WorkflowError ? error.code : "TRIGGER_RUN_BLOCKED";
    const message = error instanceof Error ? error.message : String(error);
    const invocation = await insertTriggerInvocation(db, {
      ...base,
      status: "blocked",
      runId: null,
      detail: { ...input.detail, code, message },
    });
    return { invocation, runId: null, duplicate: false };
  }
  const invocation = await insertTriggerInvocation(db, {
    ...base,
    status: "started",
    runId,
    detail: { ...input.detail, ...(input.missed ? { missed: true } : {}) },
  });
  return { invocation, runId: invocation.run_id, duplicate: false };
}

export async function deliverWorkflowTriggerEvent(
  db: Database,
  input: {
    scope: WorkflowScope;
    eventName: string;
    eventId: string;
    payload: Record<string, unknown>;
    scopeClaim?: Record<string, unknown>;
    config: ServerConfig;
    principalId?: string;
  },
): Promise<Record<string, unknown>> {
  const trigger = await db.one<WorkflowTriggerRow>(
    `select * from workflow_triggers
     where ${SCOPE_SQL("", 1)}
       and kind = 'event'
       and config->>'eventName' = $5
       and status in ('active', 'stopped')
     order by created_at asc limit 1`,
    [
      input.scope.tenantId,
      input.scope.projectId,
      input.scope.environmentId,
      input.scope.legacyDefault,
      input.eventName,
    ],
  );
  if (!trigger) throw new WorkflowError(404, "TRIGGER_NOT_FOUND", `no event trigger bound to "${input.eventName}"`);
  const dedupeKey = `event:${input.eventId}`;
  const claim = isRecord(input.scopeClaim) ? input.scopeClaim : {};
  const untrusted =
    (typeof claim.tenantId === "string" && claim.tenantId !== trigger.tenant_id) ||
    (typeof claim.projectId === "string" && (claim.projectId || null) !== (trigger.project_id ?? null)) ||
    (typeof claim.environmentId === "string" && (claim.environmentId || null) !== (trigger.environment_id ?? null));
  if (untrusted) {
    const invocation = await insertTriggerInvocation(db, {
      tenantId: trigger.tenant_id,
      triggerId: trigger.id,
      triggerVersion: Number(trigger.current_version ?? trigger.latest_version),
      kind: "event",
      dedupeKey,
      status: "blocked",
      runId: null,
      scheduledFor: null,
      detail: { eventId: input.eventId, code: "UNTRUSTED_EVENT_SCOPE", claim },
    });
    return {
      invocation: serializeTriggerInvocation(invocation),
      runId: null,
      duplicate: false,
      blocked: true,
      error: { code: "UNTRUSTED_EVENT_SCOPE", message: "event scope does not match the trigger binding" },
    };
  }
  const existing = await findInvocationByDedupe(db, trigger.id, dedupeKey);
  if (existing) {
    return {
      invocation: serializeTriggerInvocation(existing),
      runId: existing.run_id,
      duplicate: true,
      blocked: existing.status === "blocked",
    };
  }
  if (trigger.status === "active") {
    const stopConditions = Array.isArray(trigger.config.stopConditions)
      ? trigger.config.stopConditions.map(String)
      : [];
    const payloadCondition =
      typeof input.payload.stopCondition === "string"
        ? input.payload.stopCondition
        : typeof input.payload.action === "string"
          ? input.payload.action
          : typeof input.payload.type === "string"
            ? input.payload.type
            : null;
    const matchedCondition =
      (payloadCondition && stopConditions.includes(payloadCondition) ? payloadCondition : null) ??
      (stopConditions.includes(input.eventName) ? input.eventName : null);
    if (matchedCondition) {
      const stopped = await stopWorkflowTrigger(db, {
        scope: scopeFromTrigger(trigger),
        triggerId: trigger.id,
        condition: matchedCondition,
        reason: `event ${input.eventName}`,
        principalId: input.principalId,
        recordInvocation: false,
      });
      const invocation = await insertTriggerInvocation(db, {
        tenantId: trigger.tenant_id,
        triggerId: trigger.id,
        triggerVersion: Number(trigger.current_version ?? trigger.latest_version),
        kind: "event",
        dedupeKey,
        status: "stopped",
        runId: null,
        scheduledFor: null,
        detail: {
          eventId: input.eventId,
          condition: matchedCondition,
          cancelledRunIds: stopped.cancelledRunIds,
        },
      });
      return {
        invocation: serializeTriggerInvocation(invocation),
        runId: null,
        duplicate: false,
        stopped: true,
        cancelledRunIds: stopped.cancelledRunIds,
        trigger: stopped.trigger,
      };
    }
  }
  const runInput = isRecord(input.payload.input)
    ? input.payload.input
    : input.payload;
  const facts = isRecord(input.payload.facts) ? input.payload.facts : {};
  const outcome = await attemptTriggerInvocation(db, {
    trigger,
    config: input.config,
    dedupeKey,
    scheduledFor: null,
    runInput,
    facts,
    detail: { eventId: input.eventId, eventName: input.eventName },
    missed: false,
  });
  return {
    invocation: serializeTriggerInvocation(outcome.invocation),
    runId: outcome.runId,
    duplicate: outcome.duplicate,
    blocked: outcome.invocation.status === "blocked",
  };
}

export async function tickWorkflowTriggers(
  db: Database,
  input: { scope: WorkflowScope; now?: Date; config: ServerConfig },
): Promise<{ now: string; invocations: Array<Record<string, unknown>> }> {
  const now = input.now ?? new Date();
  const triggers = await db.query<WorkflowTriggerRow>(
    `select * from workflow_triggers
     where ${SCOPE_SQL("", 1)} and kind = 'schedule' and status in ('active', 'stopped')
     order by created_at asc`,
    [input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
  );
  const results: Array<Record<string, unknown>> = [];
  for (const trigger of triggers) {
    if (!trigger.next_run_at) continue;
    const config = trigger.config as unknown as ScheduleConfig;
    const graceMs = typeof config.graceMs === "number" ? config.graceMs : 60_000;
    let cursor = new Date(trigger.next_run_at);
    let startedOnce = false;
    let processed = 0;
    while (cursor.getTime() <= now.getTime() && processed < 200) {
      processed += 1;
      const scheduledFor = new Date(cursor);
      const dedupeKey = `schedule:${scheduledFor.toISOString()}`;
      const existing = await findInvocationByDedupe(db, trigger.id, dedupeKey);
      if (existing) {
        cursor = nextScheduledOccurrence(config, scheduledFor);
        continue;
      }
      const late = now.getTime() - scheduledFor.getTime() > graceMs;
      const behavior = config.missedRunBehavior ?? "skip";
      if (late && behavior === "catch_up_once" && startedOnce && trigger.status === "active" && !trigger.stopped_at) {
        const skipped = await insertTriggerInvocation(db, {
          tenantId: trigger.tenant_id,
          triggerId: trigger.id,
          triggerVersion: Number(trigger.current_version ?? trigger.latest_version),
          kind: trigger.kind,
          dedupeKey,
          status: "missed",
          runId: null,
          scheduledFor,
          detail: { occurrence: scheduledFor.toISOString(), missedRunBehavior: behavior },
        });
        results.push(serializeTriggerInvocation(skipped));
        cursor = nextScheduledOccurrence(config, scheduledFor);
        continue;
      }
      const outcome = await attemptTriggerInvocation(db, {
        trigger,
        config: input.config,
        dedupeKey,
        scheduledFor,
        runInput: {},
        facts: {},
        detail: { occurrence: scheduledFor.toISOString() },
        missed: late,
      });
      if (!outcome.duplicate) {
        const invocation = outcome.invocation;
        if (invocation.status === "started") startedOnce = true;
        results.push(serializeTriggerInvocation(invocation));
      }
      cursor = nextScheduledOccurrence(config, scheduledFor);
    }
    if (processed > 0) {
      await db.query(
        `update workflow_triggers set next_run_at = $2, updated_at = now() where id = $1`,
        [trigger.id, cursor],
      );
    }
    void startedOnce;
  }
  return { now: now.toISOString(), invocations: results };
}

export async function stopTriggersForWorkflowRun(
  db: Database,
  input: { runId: string; condition: string; reason?: string; principalId?: string },
): Promise<string[]> {
  const rows = await db.query<{ trigger_id: string }>(
    `select distinct trigger_id from workflow_trigger_invocations where run_id = $1`,
    [input.runId],
  );
  const stopped: string[] = [];
  for (const row of rows) {
    const trigger = await db.one<WorkflowTriggerRow>(
      `select * from workflow_triggers where id = $1`,
      [row.trigger_id],
    );
    if (!trigger || trigger.status === "stopped") continue;
    await stopWorkflowTrigger(db, {
      scope: scopeFromTrigger(trigger),
      triggerId: trigger.id,
      condition: input.condition,
      reason: input.reason,
      principalId: input.principalId,
      recordInvocation: false,
    }).catch(() => undefined);
    stopped.push(trigger.id);
  }
  return stopped;
}
