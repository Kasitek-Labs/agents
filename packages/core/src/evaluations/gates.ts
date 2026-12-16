import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Database } from "../../../db/src/db.js";
import { canonicalManifestJson } from "../applications.js";
import { evaluationPayloadDigest, type CatalogScope } from "./catalog.js";

/**
 * Plan 6 evaluation governance core (AGT-74/75).
 *
 * Versioned gate policies, approved target mappings, evidence projection from
 * trusted evaluation runs, and deployment-time eligibility evaluation with
 * redacted decision history. Legacy imported release evidence is never
 * trusted for versioned gates.
 */

export class GateError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldPath?: string;
  readonly details?: Record<string, unknown>;
  constructor(
    status: number,
    code: string,
    message: string,
    options: { fieldPath?: string; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = "GateError";
    this.status = status;
    this.code = code;
    this.fieldPath = options.fieldPath;
    this.details = options.details;
  }
}

type QueryRunner = {
  query: <T = Record<string, unknown>>(text: string, values?: unknown[]) => Promise<T[] | { rows?: T[] }>;
};
export type GateDb = Database | QueryRunner;

function isDatabase(runner: GateDb): runner is Database {
  return typeof (runner as Database).tx === "function";
}

async function rows<T extends Record<string, unknown> = Record<string, unknown>>(
  runner: GateDb,
  sql: string,
  values: unknown[] = [],
): Promise<T[]> {
  const result = await (runner as QueryRunner).query<T>(sql, values);
  if (Array.isArray(result)) return result;
  return Array.isArray((result as { rows?: T[] }).rows) ? ((result as { rows: T[] }).rows) : [];
}

async function one<T extends Record<string, unknown> = Record<string, unknown>>(
  runner: GateDb,
  sql: string,
  values: unknown[] = [],
): Promise<T | undefined> {
  return (await rows<T>(runner, sql, values))[0];
}

async function withTx<T>(db: GateDb, fn: (runner: GateDb) => Promise<T>): Promise<T> {
  if (isDatabase(db)) return db.tx(async (client: PoolClient) => fn(client));
  return fn(db);
}

function iso(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function scopeSql(alias: string, start: number): string {
  const col = alias ? `${alias}.` : "";
  return `(${col}tenant_id = $${start} and coalesce(${col}project_id, '') = coalesce($${start + 1}::text, '') and coalesce(${col}environment_id, '') = coalesce($${start + 2}::text, ''))`;
}

function scopeArgs(scope: CatalogScope): unknown[] {
  return [scope.tenantId, scope.projectId ?? null, scope.environmentId ?? null];
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalManifestJson(value)).digest("hex");
}

function serializedPolicy(row: Record<string, any>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    archivedAt: iso(row.archived_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...(row.latest_revision !== undefined
      ? {
          latestRevision: Number(row.latest_revision),
          latestDigest: row.latest_digest ?? null,
          latestStatus: row.latest_status ?? null,
        }
      : {}),
  };
}

function serializedRevision(row: Record<string, any>): Record<string, unknown> {
  return {
    id: row.id,
    policyId: row.policy_id,
    tenantId: row.tenant_id,
    revision: Number(row.revision),
    status: row.status,
    payload: row.payload,
    digest: row.digest,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: iso(row.created_at),
    publishedByPrincipalId: row.published_by_principal_id ?? null,
    publishedAt: iso(row.published_at),
  };
}

function serializedBinding(row: Record<string, any>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    agentId: row.agent_id ?? null,
    policyId: row.policy_id,
    policyRevisionId: row.policy_revision_id,
    policyRevision: Number(row.policy_revision),
    revision: Number(row.revision),
    boundByPrincipalId: row.bound_by_principal_id ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function serializedMapping(row: Record<string, any>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    archivedAt: iso(row.archived_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...(row.latest_revision !== undefined
      ? {
          latestRevision: Number(row.latest_revision),
          latestStatus: row.latest_status ?? null,
          latestDigest: row.latest_digest ?? null,
        }
      : {}),
  };
}

function serializedMappingRevision(row: Record<string, any>): Record<string, unknown> {
  return {
    id: row.id,
    mappingId: row.mapping_id,
    tenantId: row.tenant_id,
    revision: Number(row.revision),
    status: row.status,
    payload: row.payload,
    sourceBindingFingerprint: row.source_binding_fingerprint,
    targetBindingFingerprint: row.target_binding_fingerprint,
    digest: row.digest,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    approvedByPrincipalId: row.approved_by_principal_id ?? null,
    approvedAt: iso(row.approved_at),
    revokedAt: iso(row.revoked_at),
    createdAt: iso(row.created_at),
  };
}

// ---------------------------------------------------------------------------
// Gate policy validation + CRUD
// ---------------------------------------------------------------------------

const ALLOWED_MODES = new Set(["mock", "replay", "sandbox"]);

export interface GatePolicyPayload {
  schemaVersion: "1.0";
  allowedModes: string[];
  expirySeconds: number;
  requiredSuites: Array<Record<string, any>>;
  forbiddenEffects: Record<string, any>;
  bindingPolicy: Record<string, any>;
  [key: string]: unknown;
}

export function validateGatePolicyPayload(raw: unknown): GatePolicyPayload {
  if (!isRecord(raw)) throw new GateError(400, "INVALID_GATE_POLICY", "policy payload must be an object");
  const blockers: Array<{ path: string; message: string }> = [];
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== "1.0") {
    blockers.push({ path: "/schemaVersion", message: "schemaVersion must be 1.0" });
  }
  const modeSource = raw.allowedModes === undefined ? ["mock", "sandbox"] : raw.allowedModes;
  const allowedModes = Array.isArray(modeSource)
    ? modeSource.filter((m: unknown): m is string => typeof m === "string" && ALLOWED_MODES.has(m))
    : [];
  if (!Array.isArray(modeSource) || allowedModes.length === 0 || allowedModes.length !== modeSource.length) {
    blockers.push({ path: "/allowedModes", message: "allowedModes must be a non-empty subset of mock, replay, sandbox" });
  }
  const expirySeconds = raw.expirySeconds;
  if (typeof expirySeconds !== "number" || !Number.isFinite(expirySeconds) || expirySeconds <= 0) {
    blockers.push({ path: "/expirySeconds", message: "expirySeconds must be a positive number" });
  }
  const requiredSuitesRaw = raw.requiredSuites;
  const requiredSuites: Array<Record<string, any>> = [];
  if (!Array.isArray(requiredSuitesRaw) || requiredSuitesRaw.length === 0) {
    blockers.push({ path: "/requiredSuites", message: "requiredSuites must contain at least one suite requirement" });
  } else {
    requiredSuitesRaw.forEach((entry: unknown, index: number) => {
      if (!isRecord(entry)) {
        blockers.push({ path: `/requiredSuites/${index}`, message: "suite requirement must be an object" });
        return;
      }
      if (typeof entry.suiteId !== "string" || !entry.suiteId) blockers.push({ path: `/requiredSuites/${index}/suiteId`, message: "suiteId is required" });
      if (!Number.isInteger(entry.suiteRevision) || Number(entry.suiteRevision) < 1) blockers.push({ path: `/requiredSuites/${index}/suiteRevision`, message: "suiteRevision must be a positive integer" });
      if (typeof entry.suiteDigest !== "string" || !/^[0-9a-f]{64}$/.test(entry.suiteDigest)) blockers.push({ path: `/requiredSuites/${index}/suiteDigest`, message: "suiteDigest must be a sha256 digest" });
      if (!Number.isInteger(entry.expectedTrials) || Number(entry.expectedTrials) < 1) blockers.push({ path: `/requiredSuites/${index}/expectedTrials`, message: "expectedTrials must be a positive integer" });
      if (entry.minGradedTrials !== undefined && (!Number.isInteger(entry.minGradedTrials) || Number(entry.minGradedTrials) < 1)) blockers.push({ path: `/requiredSuites/${index}/minGradedTrials`, message: "minGradedTrials must be a positive integer" });
      if (entry.minPassedTrials !== undefined && (!Number.isInteger(entry.minPassedTrials) || Number(entry.minPassedTrials) < 0)) blockers.push({ path: `/requiredSuites/${index}/minPassedTrials`, message: "minPassedTrials must be a non-negative integer" });
      if (entry.repeat !== undefined && (!Number.isInteger(entry.repeat) || Number(entry.repeat) < 1)) blockers.push({ path: `/requiredSuites/${index}/repeat`, message: "repeat must be a positive integer" });
      if (isRecord(entry.baseline) && entry.baseline.mode !== undefined && !["none", "pinned_run", "promoted"].includes(String(entry.baseline.mode))) {
        blockers.push({ path: `/requiredSuites/${index}/baseline/mode`, message: "baseline mode must be none, pinned_run or promoted" });
      }
      requiredSuites.push({
        ...entry,
        expectedTrials: Number(entry.expectedTrials ?? 0),
        minGradedTrials: Number(entry.minGradedTrials ?? entry.expectedTrials ?? 0),
        minPassedTrials: Number(entry.minPassedTrials ?? entry.expectedTrials ?? 0),
        requireAllCritical: entry.requireAllCritical !== false,
        ...(entry.repeat !== undefined ? { repeat: Number(entry.repeat) } : {}),
      });
    });
  }
  const forbidden = isRecord(raw.forbiddenEffects) ? raw.forbiddenEffects : {};
  const forbiddenEffects = {
    requireZeroHardViolations: forbidden.requireZeroHardViolations !== false,
    requireCleanupComplete: forbidden.requireCleanupComplete !== false,
    ...(Array.isArray(forbidden.codes) ? { codes: forbidden.codes.filter((c: unknown) => typeof c === "string") } : {}),
  };
  const binding = isRecord(raw.bindingPolicy) ? raw.bindingPolicy : {};
  const requiredMappings = Array.isArray(binding.requiredMappings)
    ? binding.requiredMappings.map((entry: any, index: number) => {
        if (!isRecord(entry) || typeof entry.mappingId !== "string") {
          blockers.push({ path: `/bindingPolicy/requiredMappings/${index}`, message: "mappingId is required" });
          return {};
        }
        if (!Number.isInteger(entry.mappingRevision) || Number(entry.mappingRevision) < 1) {
          blockers.push({ path: `/bindingPolicy/requiredMappings/${index}/mappingRevision`, message: "mappingRevision must be a positive integer" });
        }
        if (typeof entry.mappingDigest !== "string" || !/^[0-9a-f]{64}$/.test(entry.mappingDigest)) {
          blockers.push({ path: `/bindingPolicy/requiredMappings/${index}/mappingDigest`, message: "mappingDigest must be a sha256 digest" });
        }
        return { ...entry, mappingRevision: Number(entry.mappingRevision ?? 0) };
      })
    : [];
  const bindingPolicy = {
    requireExactCandidate: binding.requireExactCandidate !== false,
    requireExactContracts: binding.requireExactContracts !== false,
    requiredMappings,
  };
  if (blockers.length > 0) {
    throw new GateError(400, "INVALID_GATE_POLICY", "gate policy payload failed validation", { details: { blockers } });
  }
  return {
    ...raw,
    schemaVersion: "1.0",
    allowedModes,
    expirySeconds: Number(expirySeconds),
    requiredSuites,
    forbiddenEffects,
    bindingPolicy,
  } as GatePolicyPayload;
}

export async function createGatePolicy(
  db: GateDb,
  input: { scope: CatalogScope; principalId: string; name: string; payload: unknown },
): Promise<{ policy: Record<string, unknown>; revision: Record<string, unknown> }> {
  const name = (input.name ?? "").trim();
  if (!name) throw new GateError(400, "INVALID_GATE_POLICY", "name is required", { fieldPath: "name" });
  const payload = validateGatePolicyPayload(input.payload);
  try {
    return await withTx(db, async (runner) => {
      const existing = await one<{ id: string }>(
        runner,
        `select id from evaluation_gate_policies where ${scopeSql("", 1)} and name = $4 and archived_at is null`,
        [...scopeArgs(input.scope), name],
      );
      if (existing) throw new GateError(409, "NAME_CONFLICT", `gate policy "${name}" already exists in this scope`, { fieldPath: "name" });
      const id = randomUUID();
      const policy = await one<Record<string, any>>(
        runner,
        `insert into evaluation_gate_policies(id, tenant_id, project_id, environment_id, name, created_by_principal_id)
         values ($1, $2, $3, $4, $5, $6) returning *`,
        [id, input.scope.tenantId, input.scope.projectId ?? null, input.scope.environmentId ?? null, name, input.principalId],
      );
      const revision = await one<Record<string, any>>(
        runner,
        `insert into evaluation_gate_policy_revisions(id, policy_id, tenant_id, revision, status, payload, digest, created_by_principal_id)
         values ($1, $2, $3, 1, 'draft', $4::jsonb, $5, $6) returning *`,
        [randomUUID(), id, input.scope.tenantId, JSON.stringify(payload), evaluationPayloadDigest(payload), input.principalId],
      );
      return {
        policy: serializedPolicy({ ...policy!, latest_revision: 1, latest_digest: revision!.digest, latest_status: "draft" }),
        revision: serializedRevision(revision!),
      };
    });
  } catch (error) {
    if ((error as { code?: string })?.code === "23505") throw new GateError(409, "NAME_CONFLICT", `gate policy "${name}" already exists in this scope`);
    throw error;
  }
}

export async function listGatePolicies(db: GateDb, scope: CatalogScope): Promise<Array<Record<string, unknown>>> {
  const list = await rows<Record<string, any>>(
    db,
    `select p.*, latest.revision as latest_revision, latest.digest as latest_digest, latest.status as latest_status
     from evaluation_gate_policies p
     left join lateral (
       select revision, digest, status from evaluation_gate_policy_revisions
       where policy_id = p.id order by revision desc limit 1
     ) latest on true
     where ${scopeSql("p", 1)} and p.archived_at is null
     order by p.created_at desc, p.id asc limit 200`,
    scopeArgs(scope),
  );
  return list.map(serializedPolicy);
}

export async function getGatePolicy(
  db: GateDb,
  scope: CatalogScope,
  policyId: string,
): Promise<{ policy: Record<string, unknown>; revisions: Array<Record<string, unknown>>; bindings: Array<Record<string, unknown>> }> {
  const policy = await one<Record<string, any>>(
    db,
    `select * from evaluation_gate_policies where id = $1 and ${scopeSql("", 2)}`,
    [policyId, ...scopeArgs(scope)],
  );
  if (!policy) throw new GateError(404, "NOT_FOUND", "gate policy not found");
  const revisions = await rows<Record<string, any>>(
    db,
    `select * from evaluation_gate_policy_revisions where policy_id = $1 and tenant_id = $2 order by revision asc`,
    [policyId, scope.tenantId],
  );
  const bindings = await rows<Record<string, any>>(
    db,
    `select * from evaluation_gate_policy_bindings where policy_id = $1 and tenant_id = $2 order by created_at desc`,
    [policyId, scope.tenantId],
  );
  return {
    policy: serializedPolicy({ ...policy, latest_revision: revisions.at(-1)?.revision, latest_digest: revisions.at(-1)?.digest, latest_status: revisions.at(-1)?.status }),
    revisions: revisions.map(serializedRevision),
    bindings: bindings.map(serializedBinding),
  };
}

export async function updateGatePolicyDraft(
  db: GateDb,
  input: { scope: CatalogScope; policyId: string; expectedRevision: number; payload: unknown; principalId: string },
): Promise<Record<string, unknown>> {
  if (!Number.isInteger(input.expectedRevision)) throw new GateError(400, "REVISION_REQUIRED", "expectedRevision is required");
  const payload = validateGatePolicyPayload(input.payload);
  return withTx(db, async (runner) => {
    const policy = await one<Record<string, any>>(
      runner,
      `select * from evaluation_gate_policies where id = $1 and ${scopeSql("", 2)} for update`,
      [input.policyId, ...scopeArgs(input.scope)],
    );
    if (!policy || policy.archived_at) throw new GateError(404, "NOT_FOUND", "gate policy not found");
    const latest = await one<Record<string, any>>(
      runner,
      `select * from evaluation_gate_policy_revisions where policy_id = $1 and tenant_id = $2 order by revision desc limit 1 for update`,
      [input.policyId, input.scope.tenantId],
    );
    if (!latest) throw new GateError(404, "NOT_FOUND", "gate policy revision not found");
    if (Number(latest.revision) !== input.expectedRevision) {
      throw new GateError(409, "REVISION_CONFLICT", "gate policy was updated concurrently; reload and retry", { details: { currentRevision: Number(latest.revision) } });
    }
    const digest = evaluationPayloadDigest(payload);
    let saved: Record<string, any>;
    if (latest.status === "published") {
      saved = (await one<Record<string, any>>(
        runner,
        `insert into evaluation_gate_policy_revisions(id, policy_id, tenant_id, revision, status, payload, digest, created_by_principal_id)
         values ($1, $2, $3, $4, 'draft', $5::jsonb, $6, $7) returning *`,
        [randomUUID(), input.policyId, input.scope.tenantId, Number(latest.revision) + 1, JSON.stringify(payload), digest, input.principalId],
      ))!;
    } else {
      saved = (await one<Record<string, any>>(
        runner,
        `update evaluation_gate_policy_revisions set payload = $2::jsonb, digest = $3 where id = $1 returning *`,
        [latest.id, JSON.stringify(payload), digest],
      ))!;
    }
    return serializedRevision(saved);
  });
}

export async function publishGatePolicy(
  db: GateDb,
  input: { scope: CatalogScope; policyId: string; expectedRevision: number; principalId: string },
): Promise<{ revision: Record<string, unknown>; policy: Record<string, unknown> }> {
  return withTx(db, async (runner) => {
    const policy = await one<Record<string, any>>(
      runner,
      `select * from evaluation_gate_policies where id = $1 and ${scopeSql("", 2)} for update`,
      [input.policyId, ...scopeArgs(input.scope)],
    );
    if (!policy || policy.archived_at) throw new GateError(404, "NOT_FOUND", "gate policy not found");
    const latest = await one<Record<string, any>>(
      runner,
      `select * from evaluation_gate_policy_revisions where policy_id = $1 and tenant_id = $2 order by revision desc limit 1 for update`,
      [input.policyId, input.scope.tenantId],
    );
    if (!latest) throw new GateError(404, "NOT_FOUND", "gate policy revision not found");
    if (Number(latest.revision) !== input.expectedRevision) {
      throw new GateError(409, "REVISION_CONFLICT", "gate policy changed concurrently; reload and retry", { details: { currentRevision: Number(latest.revision) } });
    }
    if (latest.status === "published") throw new GateError(409, "NOT_DRAFT", "latest gate policy revision is already published");
    const payload = validateGatePolicyPayload(latest.payload);
    const blockers = await validatePolicyReferences(runner, input.scope, payload);
    if (blockers.length > 0) {
      throw new GateError(400, "POLICY_REFERENCE_INVALID", "gate policy references could not be resolved", { details: { blockers } });
    }
    const digest = evaluationPayloadDigest(payload);
    try {
      const updated = (await one<Record<string, any>>(
        runner,
        `update evaluation_gate_policy_revisions
         set status = 'published', published_by_principal_id = $2, published_at = now(), digest = $3
         where id = $1 and status = 'draft' returning *`,
        [latest.id, input.principalId, digest],
      ))!;
      return {
        revision: serializedRevision(updated),
        policy: serializedPolicy({ ...policy, latest_revision: updated.revision, latest_digest: updated.digest, latest_status: updated.status }),
      };
    } catch (error) {
      if (error instanceof GateError) throw error;
      throw error;
    }
  });
}

async function validatePolicyReferences(runner: GateDb, scope: CatalogScope, payload: GatePolicyPayload): Promise<Array<{ path: string; code: string; message: string }>> {
  const blockers: Array<{ path: string; code: string; message: string }> = [];
  for (const [index, req] of payload.requiredSuites.entries()) {
    const suiteRevision = await one<{ digest: string }>(
      runner,
      `select s.digest from evaluation_suite_revisions s
       join evaluation_suites su on su.id = s.suite_id
       where s.suite_id = $1 and s.revision = $2 and s.tenant_id = $3
         and coalesce(su.project_id,'') = coalesce($4::text,'') and coalesce(su.environment_id,'') = coalesce($5::text,'')`,
      [req.suiteId, Number(req.suiteRevision), scope.tenantId, scope.projectId ?? null, scope.environmentId ?? null],
    );
    if (!suiteRevision) {
      blockers.push({ path: `/requiredSuites/${index}/suiteId`, code: "SUITE_REVISION_NOT_FOUND", message: `suite ${req.suiteId} revision ${req.suiteRevision} was not found in this scope` });
    } else if (suiteRevision.digest !== req.suiteDigest) {
      blockers.push({ path: `/requiredSuites/${index}/suiteDigest`, code: "SUITE_DIGEST_MISMATCH", message: "suiteDigest does not match the stored revision digest" });
    }
    const datasetRevisions = Array.isArray(req.datasetRevisions) ? req.datasetRevisions : [];
    for (const [dsIndex, ds] of datasetRevisions.entries()) {
      if (!isRecord(ds) || typeof ds.datasetId !== "string" || !Number.isInteger(ds.revision)) {
        blockers.push({ path: `/requiredSuites/${index}/datasetRevisions/${dsIndex}`, code: "INVALID_DATASET_REF", message: "dataset revision reference is invalid" });
        continue;
      }
      const stored = await one<{ digest: string }>(
        runner,
        `select r.digest from evaluation_dataset_revisions r join evaluation_datasets d on d.id = r.dataset_id
         where r.dataset_id = $1 and r.revision = $2 and r.tenant_id = $3
           and coalesce(d.project_id,'') = coalesce($4::text,'') and coalesce(d.environment_id,'') = coalesce($5::text,'')`,
        [ds.datasetId, Number(ds.revision), scope.tenantId, scope.projectId ?? null, scope.environmentId ?? null],
      );
      if (!stored) blockers.push({ path: `/requiredSuites/${index}/datasetRevisions/${dsIndex}`, code: "DATASET_REVISION_NOT_FOUND", message: "dataset revision was not found in this scope" });
      else if (typeof ds.digest === "string" && ds.digest && stored.digest !== ds.digest) blockers.push({ path: `/requiredSuites/${index}/datasetRevisions/${dsIndex}/digest`, code: "DATASET_DIGEST_MISMATCH", message: "dataset revision digest does not match" });
    }
  }
  for (const [index, req] of payload.bindingPolicy.requiredMappings.entries()) {
    const map = await one<{ digest: string; status: string }>(
      runner,
      `select r.digest, r.status from evaluation_target_mapping_revisions r
       join evaluation_target_mappings m on m.id = r.mapping_id
       where r.mapping_id = $1 and r.revision = $2 and r.tenant_id = $3
         and coalesce(m.project_id,'') = coalesce($4::text,'') and coalesce(m.environment_id,'') = coalesce($5::text,'')`,
      [req.mappingId, Number(req.mappingRevision), scope.tenantId, scope.projectId ?? null, scope.environmentId ?? null],
    );
    if (!map) {
      blockers.push({ path: `/bindingPolicy/requiredMappings/${index}`, code: "MAPPING_NOT_FOUND", message: `mapping ${req.mappingId} revision ${req.mappingRevision} was not found in this scope` });
    } else if (map.status === "revoked") {
      blockers.push({ path: `/bindingPolicy/requiredMappings/${index}`, code: "MAPPING_REVOKED", message: "required target mapping revision is revoked" });
    } else if (map.digest !== req.mappingDigest) {
      blockers.push({ path: `/bindingPolicy/requiredMappings/${index}/mappingDigest`, code: "MAPPING_DIGEST_MISMATCH", message: "mappingDigest does not match the stored revision digest" });
    }
  }
  return blockers;
}

export async function archiveGatePolicy(db: GateDb, input: { scope: CatalogScope; policyId: string; principalId: string }): Promise<Record<string, unknown>> {
  const updated = await one<Record<string, any>>(
    db,
    `update evaluation_gate_policies set archived_at = now(), updated_at = now()
     where id = $1 and ${scopeSql("", 2)} returning *`,
    [input.policyId, ...scopeArgs(input.scope)],
  );
  if (!updated) throw new GateError(404, "NOT_FOUND", "gate policy not found");
  return serializedPolicy(updated);
}

export async function bindGatePolicy(
  db: GateDb,
  input: {
    scope: CatalogScope;
    policyId: string;
    agentId?: string | null;
    policyRevisionId?: string;
    policyRevision?: number;
    expectedRevision?: number;
    principalId: string;
  },
): Promise<Record<string, unknown>> {
  return withTx(db, async (runner) => {
    const policy = await one<Record<string, any>>(
      runner,
      `select * from evaluation_gate_policies where id = $1 and ${scopeSql("", 2)} and archived_at is null for update`,
      [input.policyId, ...scopeArgs(input.scope)],
    );
    if (!policy) throw new GateError(404, "NOT_FOUND", "gate policy not found");
    if (input.agentId) {
      const agent = await one<{ id: string }>(
        runner,
        `select id from agents where id = $1 and tenant_id = $2 and coalesce(project_id,'') = coalesce($3::text,'') and coalesce(environment_id,'') = coalesce($4::text,'')`,
        [input.agentId, input.scope.tenantId, input.scope.projectId ?? null, input.scope.environmentId ?? null],
      );
      if (!agent) throw new GateError(404, "NOT_FOUND", "agent not found in this scope", { fieldPath: "agentId" });
    }
    const revision = await one<Record<string, any>>(
      runner,
      `select * from evaluation_gate_policy_revisions
       where policy_id = $1 and tenant_id = $2 and status = 'published'
         ${input.policyRevisionId ? "and id = $3" : input.policyRevision ? "and revision = $3" : ""}
       order by revision desc limit 1`,
      input.policyRevisionId
        ? [input.policyId, input.scope.tenantId, input.policyRevisionId]
        : input.policyRevision
          ? [input.policyId, input.scope.tenantId, input.policyRevision]
          : [input.policyId, input.scope.tenantId],
    );
    if (!revision) {
      throw new GateError(409, "POLICY_REVISION_NOT_PUBLISHED", "binding requires a published gate policy revision", { fieldPath: "policyRevisionId" });
    }
    const existing = await one<Record<string, any>>(
      runner,
      `select * from evaluation_gate_policy_bindings
       where tenant_id = $1 and coalesce(project_id,'') = coalesce($2::text,'') and coalesce(environment_id,'') = coalesce($3::text,'')
         and coalesce(agent_id,'') = coalesce($4::text,'') for update`,
      [input.scope.tenantId, input.scope.projectId ?? null, input.scope.environmentId ?? null, input.agentId ?? null],
    );
    if (existing) {
      if (typeof input.expectedRevision === "number" && input.expectedRevision !== Number(existing.revision)) {
        throw new GateError(409, "REVISION_CONFLICT", "gate binding changed concurrently; reload and retry", { details: { currentRevision: Number(existing.revision) } });
      }
      const updated = (await one<Record<string, any>>(
        runner,
        `update evaluation_gate_policy_bindings
         set policy_id = $2, policy_revision_id = $3, policy_revision = $4, revision = revision + 1,
             bound_by_principal_id = $5, updated_at = now()
         where id = $1 returning *`,
        [existing.id, input.policyId, revision.id, Number(revision.revision), input.principalId],
      ))!;
      return serializedBinding(updated);
    }
    if (typeof input.expectedRevision === "number" && input.expectedRevision !== 0) {
      throw new GateError(409, "REVISION_CONFLICT", "gate binding does not exist at expected revision", { details: { currentRevision: 0 } });
    }
    const inserted = (await one<Record<string, any>>(
      runner,
      `insert into evaluation_gate_policy_bindings(
         id, tenant_id, project_id, environment_id, agent_id, policy_id, policy_revision_id,
         policy_revision, revision, bound_by_principal_id
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9) returning *`,
      [randomUUID(), input.scope.tenantId, input.scope.projectId ?? null, input.scope.environmentId ?? null, input.agentId ?? null, input.policyId, revision.id, Number(revision.revision), input.principalId],
    ))!;
    return serializedBinding(inserted);
  });
}

export async function getEffectiveGatePolicy(
  db: GateDb,
  scope: CatalogScope,
  agentId: string,
): Promise<{ binding: Record<string, unknown>; policy: Record<string, unknown>; revision: Record<string, unknown> } | null> {
  const row = await one<Record<string, any>>(
    db,
    `select b.id as binding_id, b.tenant_id as binding_tenant_id, b.project_id as binding_project_id,
            b.environment_id as binding_environment_id, b.agent_id as binding_agent_id,
            b.policy_id as binding_policy_id, b.policy_revision_id as binding_policy_revision_id,
            b.policy_revision as binding_policy_revision, b.revision as binding_revision,
            b.bound_by_principal_id as binding_bound_by_principal_id, b.created_at as binding_created_at,
            b.updated_at as binding_updated_at,
            r.id as revision_id, r.policy_id as revision_policy_id, r.tenant_id as revision_tenant_id,
            r.revision as revision_revision, r.status as revision_status, r.payload as revision_payload,
            r.digest as revision_digest, r.created_by_principal_id as revision_created_by_principal_id,
            r.created_at as revision_created_at, r.published_by_principal_id as revision_published_by_principal_id,
            r.published_at as revision_published_at,
            p.id as policy_row_id, p.tenant_id as policy_row_tenant_id, p.project_id as policy_row_project_id,
            p.environment_id as policy_row_environment_id, p.name as policy_row_name,
            p.created_by_principal_id as policy_row_created_by_principal_id, p.archived_at as policy_row_archived_at,
            p.created_at as policy_row_created_at, p.updated_at as policy_row_updated_at
     from evaluation_gate_policy_bindings b
     join evaluation_gate_policies p on p.id = b.policy_id and p.tenant_id = b.tenant_id and p.archived_at is null
     join evaluation_gate_policy_revisions r on r.id = b.policy_revision_id and r.tenant_id = b.tenant_id and r.status = 'published'
     where b.tenant_id = $1 and coalesce(b.project_id,'') = coalesce($2::text,'') and coalesce(b.environment_id,'') = coalesce($3::text,'')
       and (b.agent_id = $4 or b.agent_id is null)
     order by (b.agent_id = $4) desc, b.updated_at desc
     limit 1`,
    [scope.tenantId, scope.projectId ?? null, scope.environmentId ?? null, agentId],
  );
  if (!row) return null;
  const binding = serializedBinding({
    id: row.binding_id,
    tenant_id: row.binding_tenant_id,
    project_id: row.binding_project_id,
    environment_id: row.binding_environment_id,
    agent_id: row.binding_agent_id,
    policy_id: row.binding_policy_id,
    policy_revision_id: row.binding_policy_revision_id,
    policy_revision: row.binding_policy_revision,
    revision: row.binding_revision,
    bound_by_principal_id: row.binding_bound_by_principal_id,
    created_at: row.binding_created_at,
    updated_at: row.binding_updated_at,
  });
  const revision = serializedRevision({
    id: row.revision_id,
    policy_id: row.revision_policy_id,
    tenant_id: row.revision_tenant_id,
    revision: row.revision_revision,
    status: row.revision_status,
    payload: row.revision_payload,
    digest: row.revision_digest,
    created_by_principal_id: row.revision_created_by_principal_id,
    created_at: row.revision_created_at,
    published_by_principal_id: row.revision_published_by_principal_id,
    published_at: row.revision_published_at,
  });
  const policy = serializedPolicy({
    id: row.policy_row_id,
    tenant_id: row.policy_row_tenant_id,
    project_id: row.policy_row_project_id,
    environment_id: row.policy_row_environment_id,
    name: row.policy_row_name,
    created_by_principal_id: row.policy_row_created_by_principal_id,
    archived_at: row.policy_row_archived_at,
    created_at: row.policy_row_created_at,
    updated_at: row.policy_row_updated_at,
  });
  return { binding, policy, revision };
}

// ---------------------------------------------------------------------------
// Target mappings
// ---------------------------------------------------------------------------

function mappingFingerprints(payload: unknown): { sourceFingerprint: string; targetFingerprint: string; digest: string } {
  if (!isRecord(payload)) throw new GateError(400, "INVALID_TARGET_MAPPING", "mapping payload must be an object");
  const source = payload.sourceBinding ?? payload.source ?? {};
  const target = payload.targetBinding ?? payload.target ?? {};
  const digest = evaluationPayloadDigest(payload);
  return {
    sourceFingerprint: sha256({ scope: "target-mapping-source", binding: source }),
    targetFingerprint: sha256({ scope: "target-mapping-target", binding: target }),
    digest,
  };
}

export async function createTargetMapping(
  db: GateDb,
  input: { scope: CatalogScope; principalId: string; name: string; payload?: unknown },
): Promise<{ mapping: Record<string, unknown>; revision?: Record<string, unknown> }> {
  const name = (input.name ?? "").trim();
  if (!name) throw new GateError(400, "INVALID_TARGET_MAPPING", "name is required", { fieldPath: "name" });
  try {
    return await withTx(db, async (runner) => {
      const existing = await one<{ id: string }>(
        runner,
        `select id from evaluation_target_mappings where ${scopeSql("", 1)} and name = $4 and archived_at is null`,
        [...scopeArgs(input.scope), name],
      );
      if (existing) throw new GateError(409, "NAME_CONFLICT", `target mapping "${name}" already exists in this scope`, { fieldPath: "name" });
      const id = randomUUID();
      const mapping = (await one<Record<string, any>>(
        runner,
        `insert into evaluation_target_mappings(id, tenant_id, project_id, environment_id, name, created_by_principal_id)
         values ($1, $2, $3, $4, $5, $6) returning *`,
        [id, input.scope.tenantId, input.scope.projectId ?? null, input.scope.environmentId ?? null, name, input.principalId],
      ))!;
      let revision: Record<string, any> | undefined;
      if (input.payload !== undefined) {
        const fingerprints = mappingFingerprints(input.payload);
        revision = await one<Record<string, any>>(
          runner,
          `insert into evaluation_target_mapping_revisions(
             id, mapping_id, tenant_id, revision, status, payload,
             source_binding_fingerprint, target_binding_fingerprint, digest, created_by_principal_id
           ) values ($1, $2, $3, 1, 'draft', $4::jsonb, $5, $6, $7, $8) returning *`,
          [randomUUID(), id, input.scope.tenantId, JSON.stringify(input.payload), fingerprints.sourceFingerprint, fingerprints.targetFingerprint, fingerprints.digest, input.principalId],
        );
      }
      return {
        mapping: serializedMapping({
          ...mapping,
          ...(revision ? { latest_revision: revision.revision, latest_status: revision.status, latest_digest: revision.digest } : {}),
        }),
        ...(revision ? { revision: serializedMappingRevision(revision) } : {}),
      };
    });
  } catch (error) {
    if ((error as { code?: string })?.code === "23505") throw new GateError(409, "NAME_CONFLICT", `target mapping "${name}" already exists in this scope`);
    throw error;
  }
}

export async function listTargetMappings(db: GateDb, scope: CatalogScope): Promise<Array<Record<string, unknown>>> {
  const list = await rows<Record<string, any>>(
    db,
    `select m.*, latest.revision as latest_revision, latest.status as latest_status, latest.digest as latest_digest
     from evaluation_target_mappings m
     left join lateral (
       select revision, status, digest from evaluation_target_mapping_revisions
       where mapping_id = m.id order by revision desc limit 1
     ) latest on true
     where ${scopeSql("m", 1)} and m.archived_at is null
     order by m.created_at desc, m.id asc limit 200`,
    scopeArgs(scope),
  );
  return list.map(serializedMapping);
}

export async function getTargetMapping(
  db: GateDb,
  scope: CatalogScope,
  mappingId: string,
): Promise<{ mapping: Record<string, unknown>; revisions: Array<Record<string, unknown>> }> {
  const mapping = await one<Record<string, any>>(
    db,
    `select * from evaluation_target_mappings where id = $1 and ${scopeSql("", 2)}`,
    [mappingId, ...scopeArgs(scope)],
  );
  if (!mapping) throw new GateError(404, "NOT_FOUND", "target mapping not found");
  const revisions = await rows<Record<string, any>>(
    db,
    `select * from evaluation_target_mapping_revisions where mapping_id = $1 and tenant_id = $2 order by revision asc`,
    [mappingId, scope.tenantId],
  );
  return {
    mapping: serializedMapping({
      ...mapping,
      ...(revisions.length
        ? { latest_revision: revisions.at(-1)!.revision, latest_status: revisions.at(-1)!.status, latest_digest: revisions.at(-1)!.digest }
        : {}),
    }),
    revisions: revisions.map(serializedMappingRevision),
  };
}

export async function addTargetMappingRevision(
  db: GateDb,
  input: { scope: CatalogScope; mappingId: string; payload: unknown; principalId: string; expectedRevision?: number },
): Promise<Record<string, unknown>> {
  const fingerprints = mappingFingerprints(input.payload);
  return withTx(db, async (runner) => {
    const mapping = await one<Record<string, any>>(
      runner,
      `select * from evaluation_target_mappings where id = $1 and ${scopeSql("", 2)} and archived_at is null for update`,
      [input.mappingId, ...scopeArgs(input.scope)],
    );
    if (!mapping) throw new GateError(404, "NOT_FOUND", "target mapping not found");
    const latest = await one<Record<string, any>>(
      runner,
      `select * from evaluation_target_mapping_revisions where mapping_id = $1 and tenant_id = $2 order by revision desc limit 1 for update`,
      [input.mappingId, input.scope.tenantId],
    );
    const currentRevision = latest ? Number(latest.revision) : 0;
    if (typeof input.expectedRevision === "number" && input.expectedRevision !== currentRevision) {
      throw new GateError(409, "REVISION_CONFLICT", "target mapping changed concurrently; reload and retry", { details: { currentRevision } });
    }
    const inserted = (await one<Record<string, any>>(
      runner,
      `insert into evaluation_target_mapping_revisions(
         id, mapping_id, tenant_id, revision, status, payload,
         source_binding_fingerprint, target_binding_fingerprint, digest, created_by_principal_id
       ) values ($1, $2, $3, $4, 'draft', $5::jsonb, $6, $7, $8, $9) returning *`,
      [randomUUID(), input.mappingId, input.scope.tenantId, currentRevision + 1, JSON.stringify(input.payload), fingerprints.sourceFingerprint, fingerprints.targetFingerprint, fingerprints.digest, input.principalId],
    ))!;
    return serializedMappingRevision(inserted);
  });
}

export async function approveTargetMappingRevision(
  db: GateDb,
  input: { scope: CatalogScope; mappingId: string; revision: number; principalId: string },
): Promise<Record<string, unknown>> {
  return withTx(db, async (runner) => {
    const mapping = await one<Record<string, any>>(
      runner,
      `select * from evaluation_target_mappings where id = $1 and ${scopeSql("", 2)} for update`,
      [input.mappingId, ...scopeArgs(input.scope)],
    );
    if (!mapping) throw new GateError(404, "NOT_FOUND", "target mapping not found");
    const rev = await one<Record<string, any>>(
      runner,
      `select * from evaluation_target_mapping_revisions where mapping_id = $1 and revision = $2 and tenant_id = $3 for update`,
      [input.mappingId, input.revision, input.scope.tenantId],
    );
    if (!rev) throw new GateError(404, "NOT_FOUND", "target mapping revision not found");
    if (rev.status === "revoked") throw new GateError(409, "MAPPING_REVOKED", "revoked target mapping revision cannot be approved");
    const payload = isRecord(rev.payload) ? rev.payload : {};
    const contractFingerprints = Array.isArray(payload.contractFingerprints) ? payload.contractFingerprints : [];
    const allowed = new Set(
      (Array.isArray(payload.allowedDifferences) ? payload.allowedDifferences : []).map((entry: unknown) =>
        isRecord(entry) ? String(entry.logicalRef ?? entry.path ?? entry.name ?? "") : String(entry),
      ),
    );
    for (const [index, entry] of contractFingerprints.entries()) {
      if (!isRecord(entry)) {
        throw new GateError(400, "MAPPING_CONTRACT_INVALID", "contractFingerprints entries must be objects", { details: { index } });
      }
      const logicalRef = String(entry.logicalRef ?? entry.name ?? `contract:${index}`);
      const sourceDigest = entry.sourceContractDigest ?? entry.sourceDigest;
      const targetDigest = entry.targetContractDigest ?? entry.targetDigest;
      if (sourceDigest !== targetDigest && !allowed.has(logicalRef)) {
        throw new GateError(409, "MAPPING_CONTRACT_MISMATCH", `contract ${logicalRef} differs without an allowed difference`, {
          details: { logicalRef, sourceDigest, targetDigest },
        });
      }
    }
    const approved = (await one<Record<string, any>>(
      runner,
      `update evaluation_target_mapping_revisions
       set status = 'approved', approved_by_principal_id = $2, approved_at = now()
       where id = $1 returning *`,
      [rev.id, input.principalId],
    ))!;
    return serializedMappingRevision(approved);
  });
}

export async function revokeTargetMappingRevision(
  db: GateDb,
  input: { scope: CatalogScope; mappingId: string; revision: number; principalId: string },
): Promise<Record<string, unknown>> {
  const updated = await one<Record<string, any>>(
    db,
    `update evaluation_target_mapping_revisions r
     set status = 'revoked', revoked_at = now()
     from evaluation_target_mappings m
     where r.mapping_id = m.id and r.mapping_id = $1 and r.revision = $2 and r.tenant_id = $3
       and coalesce(m.project_id,'') = coalesce($4::text,'') and coalesce(m.environment_id,'') = coalesce($5::text,'')
     returning r.*`,
    [input.mappingId, input.revision, input.scope.tenantId, input.scope.projectId ?? null, input.scope.environmentId ?? null],
  );
  if (!updated) throw new GateError(404, "NOT_FOUND", "target mapping revision not found");
  return serializedMappingRevision(updated);
}

export async function getTargetMappingRevision(
  db: GateDb,
  scope: CatalogScope,
  mappingId: string,
  revision?: number,
): Promise<Record<string, unknown>> {
  const row = await one<Record<string, any>>(
    db,
    `select r.* from evaluation_target_mapping_revisions r
     join evaluation_target_mappings m on m.id = r.mapping_id
     where r.mapping_id = $1 and r.tenant_id = $2
       and coalesce(m.project_id,'') = coalesce($3::text,'') and coalesce(m.environment_id,'') = coalesce($4::text,'')
       ${revision !== undefined ? "and r.revision = $5" : ""}
     order by r.revision desc limit 1`,
    revision !== undefined
      ? [mappingId, scope.tenantId, scope.projectId ?? null, scope.environmentId ?? null, revision]
      : [mappingId, scope.tenantId, scope.projectId ?? null, scope.environmentId ?? null],
  );
  if (!row) throw new GateError(404, "NOT_FOUND", "target mapping revision not found");
  return serializedMappingRevision(row);
}

// ---------------------------------------------------------------------------
// Evidence projection
// ---------------------------------------------------------------------------

function normalizeEvidenceTrials(trials: Array<Record<string, any>>): Array<Record<string, unknown>> {
  return trials
    .map((trial) => ({
      id: String(trial.id ?? ""),
      trialId: String(trial.trial_id ?? trial.trialId ?? ""),
      taskId: String(trial.task_id ?? trial.taskId ?? ""),
      trial: Number(trial.trial ?? 0),
      datasetRowId: trial.dataset_row_id ?? null,
      status: String(trial.status ?? "pending"),
      passed: trial.passed ?? null,
      score: trial.score !== null && trial.score !== undefined ? Number(trial.score) : null,
      grades: Array.isArray(trial.grades) ? trial.grades : [],
      executionSummary: isRecord(trial.execution_summary) ? trial.execution_summary : {},
      error: trial.error ?? null,
    }))
    .sort((a, b) => (a.trialId < b.trialId ? -1 : a.trialId > b.trialId ? 1 : 0));
}

export function computeEvidenceCommitDigest(input: {
  runId: string;
  tenantId: string;
  suiteId: string;
  suiteRevision: number;
  suiteDigest: string;
  candidate: unknown;
  bindingSnapshot: unknown;
  policyId: string | null;
  policyRevisionId: string | null;
  policyDigest: string | null;
  definitionDigest: string;
  trials: Array<Record<string, unknown>>;
}): string {
  return sha256({
    runId: input.runId,
    tenantId: input.tenantId,
    suiteId: input.suiteId,
    suiteRevision: input.suiteRevision,
    suiteDigest: input.suiteDigest,
    candidate: input.candidate,
    bindingSnapshot: input.bindingSnapshot,
    policyId: input.policyId,
    policyRevisionId: input.policyRevisionId,
    policyDigest: input.policyDigest,
    definitionDigest: input.definitionDigest,
    trials: input.trials,
  });
}

export async function buildEvaluationEvidence(
  db: GateDb,
  runId: string,
): Promise<Record<string, unknown>> {
  const run = await one<Record<string, any>>(db, `select * from evaluation_runs where id = $1`, [runId]);
  if (!run) throw new GateError(404, "NOT_FOUND", "evaluation run not found");
  if (run.invalidated_at) {
    throw new GateError(409, "EVIDENCE_INVALIDATED", "evaluation run evidence was invalidated");
  }
  const trials = await rows<Record<string, any>>(db, `select * from evaluation_trials where run_id = $1 order by trial_id asc`, [runId]);
  const normalized = normalizeEvidenceTrials(trials);
  const candidate = isRecord(run.candidate) ? run.candidate : {};
  const bindingSnapshot = isRecord(run.binding_snapshot) ? run.binding_snapshot : {};
  const definitionDigest =
    typeof run.definition_digest === "string" && run.definition_digest
      ? run.definition_digest
      : sha256({ candidate, scope: { tenantId: run.tenant_id, projectId: run.project_id ?? null, environmentId: run.environment_id ?? null } });
  const completed = normalized.filter((t) => t.status === "completed");
  const passedTrials = completed.filter((t) => t.passed === true).length;
  const failedTrials = completed.filter((t) => t.passed === false).length;
  let hardGateViolations = 0;
  let meanScoreTotal = 0;
  let scored = 0;
  for (const trial of normalized) {
    const summary = isRecord(trial.executionSummary) ? trial.executionSummary : {};
    if (typeof summary.hardGateViolations === "number") hardGateViolations += summary.hardGateViolations;
    for (const grade of (trial.grades as any[]) ?? []) {
      if (isRecord(grade) && grade.hardGate === true && grade.passed === false) hardGateViolations += 1;
    }
    if (typeof trial.score === "number") {
      meanScoreTotal += trial.score;
      scored += 1;
    }
  }
  const totalTrials = normalized.length;
  const terminal = ["completed", "failed", "cancelled"].includes(String(run.status));
  let verdict: "passed" | "failed" | "incomplete" | "cancelled" | "invalid";
  if (run.status === "cancelled") verdict = "cancelled";
  else if (!terminal) verdict = "incomplete";
  else if (run.status === "failed" || failedTrials > 0 || hardGateViolations > 0) verdict = "failed";
  else if (completed.length === totalTrials && totalTrials > 0 && passedTrials === totalTrials) verdict = "passed";
  else verdict = "failed";
  const commitDigest = computeEvidenceCommitDigest({
    runId: String(run.id),
    tenantId: String(run.tenant_id),
    suiteId: String(run.suite_id),
    suiteRevision: Number(run.suite_revision),
    suiteDigest: String(run.suite_digest),
    candidate,
    bindingSnapshot,
    policyId: run.gate_policy_id ?? null,
    policyRevisionId: run.gate_policy_revision_id ?? null,
    policyDigest: run.gate_policy_digest ?? null,
    definitionDigest,
    trials: normalized,
  });
  const coverage = {
    totalTrials,
    completedTrials: completed.length,
    gradedTrials: completed.length,
    passedTrials,
    failedTrials,
  };
  const qualificationSummary = {
    runId: run.id,
    suiteId: run.suite_id,
    suiteHash: run.suite_digest,
    testedAt: iso(run.completed_at ?? run.created_at),
    passAt1: totalTrials > 0 ? completed.length / totalTrials : 0,
    passRate: completed.length > 0 ? passedTrials / completed.length : 0,
    meanScore: scored > 0 ? meanScoreTotal / scored : 0,
    hardGateViolations,
    totalTrials,
    status: verdict,
  };
  const testedAt = run.completed_at ?? run.created_at ?? new Date();
  const existing = await one<Record<string, any>>(
    db,
    `select * from release_evidence where tenant_id = $1 and run_id = $2 order by created_at asc limit 1`,
    [run.tenant_id, runId],
  );
  const evidenceId = existing?.id ?? randomUUID();
  const fields = {
    definition_digest: definitionDigest,
    suite_id: String(run.suite_id),
    suite_hash: String(run.suite_digest),
    fixture_versions: JSON.stringify([{ suiteId: run.suite_id, revision: Number(run.suite_revision), digest: run.suite_digest }]),
    tested_at: testedAt instanceof Date ? testedAt.toISOString() : String(testedAt),
    verdict,
    coverage: JSON.stringify(coverage),
    eligibility: JSON.stringify({ runStatus: run.status, totalTrials, completedTrials: completed.length, passedTrials }),
    qualification_summary: JSON.stringify(qualificationSummary),
    commit_digest: commitDigest,
    source: "evaluation_run",
    submitted_by_principal_id: run.created_by_principal_id ?? null,
    run_id: runId,
    candidate_version_id: typeof candidate.versionId === "string" ? candidate.versionId : null,
    policy_id: run.gate_policy_id ?? null,
    policy_revision_id: run.gate_policy_revision_id ?? null,
    policy_digest: run.gate_policy_digest ?? null,
    producer_kind: "evaluation_run",
    producer_principal_id: run.created_by_principal_id ?? null,
    binding_snapshot: JSON.stringify(bindingSnapshot),
    invalidated_at: null,
    invalidation_reason: null,
  };
  if (existing) {
    const updated = await one<Record<string, any>>(
      db,
      `update release_evidence set
         definition_digest = $2, suite_id = $3, suite_hash = $4, fixture_versions = $5::jsonb,
         tested_at = $6, verdict = $7, coverage = $8::jsonb, eligibility = $9::jsonb,
         qualification_summary = $10::jsonb, commit_digest = $11, source = $12,
         submitted_by_principal_id = $13, run_id = $14, candidate_version_id = $15,
         policy_id = $16, policy_revision_id = $17, policy_digest = $18,
         producer_kind = $19, producer_principal_id = $20, binding_snapshot = $21::jsonb
       where id = $1 returning *`,
      [
        existing.id,
        fields.definition_digest,
        fields.suite_id,
        fields.suite_hash,
        fields.fixture_versions,
        fields.tested_at,
        fields.verdict,
        fields.coverage,
        fields.eligibility,
        fields.qualification_summary,
        fields.commit_digest,
        fields.source,
        fields.submitted_by_principal_id,
        fields.run_id,
        fields.candidate_version_id,
        fields.policy_id,
        fields.policy_revision_id,
        fields.policy_digest,
        fields.producer_kind,
        fields.producer_principal_id,
        fields.binding_snapshot,
      ],
    );
    return serializeEvidence(updated!);
  }
  const inserted = await one<Record<string, any>>(
    db,
    `insert into release_evidence(
       id, tenant_id, project_id, environment_id, agent_id, definition_digest, suite_id, suite_hash,
       fixture_versions, tested_at, verdict, coverage, eligibility, qualification_summary, commit_digest,
       source, submitted_by_principal_id, run_id, candidate_version_id, policy_id, policy_revision_id, policy_digest,
       producer_kind, producer_principal_id, binding_snapshot
     ) values (
       $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb, $15,
       $16, $17, $18, $19, $20, $21, $22, $23, $24, $25::jsonb
     ) returning *`,
    [
      evidenceId,
      run.tenant_id,
      run.project_id ?? null,
      run.environment_id ?? null,
      candidate.agentId ?? candidate.agent_id ?? null,
      fields.definition_digest,
      fields.suite_id,
      fields.suite_hash,
      fields.fixture_versions,
      fields.tested_at,
      fields.verdict,
      fields.coverage,
      fields.eligibility,
      fields.qualification_summary,
      fields.commit_digest,
      fields.source,
      fields.submitted_by_principal_id,
      fields.run_id,
      fields.candidate_version_id,
      fields.policy_id,
      fields.policy_revision_id,
      fields.policy_digest,
      fields.producer_kind,
      fields.producer_principal_id,
      fields.binding_snapshot,
    ],
  );
  return serializeEvidence(inserted!);
}

function serializeEvidence(row: Record<string, any>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    agentId: row.agent_id,
    definitionDigest: row.definition_digest,
    suiteId: row.suite_id,
    suiteHash: row.suite_hash ?? null,
    fixtureVersions: row.fixture_versions ?? [],
    testedAt: iso(row.tested_at),
    verdict: row.verdict,
    coverage: row.coverage ?? null,
    eligibility: row.eligibility ?? null,
    qualificationSummary: row.qualification_summary ?? null,
    commitDigest: row.commit_digest ?? null,
    source: row.source,
    runId: row.run_id ?? null,
    candidateVersionId: row.candidate_version_id ?? null,
    policyId: row.policy_id ?? null,
    policyRevisionId: row.policy_revision_id ?? null,
    policyDigest: row.policy_digest ?? null,
    producerKind: row.producer_kind ?? "legacy_import",
    producerPrincipalId: row.producer_principal_id ?? null,
    bindingSnapshot: row.binding_snapshot ?? {},
    invalidatedAt: iso(row.invalidated_at),
    invalidationReason: row.invalidation_reason ?? null,
    submittedByPrincipalId: row.submitted_by_principal_id ?? null,
    createdAt: iso(row.created_at),
  };
}

// ---------------------------------------------------------------------------
// Deployment-time gate evaluation
// ---------------------------------------------------------------------------

export interface GateBlocker {
  path: string;
  code: string;
  message: string;
  remedy?: string;
  suiteId?: string;
}

export interface GateEvaluationResult {
  gated: boolean;
  gateKind: "versioned" | "ungated" | "not_required";
  state: "eligible" | "failed" | "incomplete" | "stale" | "untrusted" | "not_required";
  reasonCode: string;
  allowed: boolean;
  explanation: Record<string, unknown>;
  blockers: GateBlocker[];
  policyId?: string | null;
  policyRevisionId?: string | null;
  policyRevision?: number | null;
  policyDigest?: string | null;
  bindingId?: string | null;
  bindingRevision?: number | null;
  evidenceId?: string | null;
  runId?: string | null;
  decisionId?: string | null;
}

const STATE_RANK: Record<GateEvaluationResult["state"], number> = {
  untrusted: 5,
  failed: 4,
  stale: 3,
  incomplete: 2,
  eligible: 1,
  not_required: 0,
};

function worseState(a: GateEvaluationResult["state"], b: GateEvaluationResult["state"]): GateEvaluationResult["state"] {
  return STATE_RANK[b] > STATE_RANK[a] ? b : a;
}

function explainSummary(input: {
  gated: boolean;
  gateKind: string;
  state: string;
  reasonCode: string;
  policyRevisionId?: string | null;
  policyRevision?: number | null;
  policyDigest?: string | null;
  evidenceId?: string | null;
  runId?: string | null;
  blockers: GateBlocker[];
  requiredCoverage?: Record<string, unknown>;
  mappingRefs?: Array<Record<string, unknown>>;
  ungatedReason?: string;
}): Record<string, unknown> {
  return {
    gated: input.gated,
    gateKind: input.gateKind,
    state: input.state,
    reasonCode: input.reasonCode,
    ...(input.ungatedReason ? { ungatedReason: input.ungatedReason } : {}),
    ...(input.policyRevisionId ? { policyRevisionId: input.policyRevisionId } : {}),
    ...(input.policyRevision !== undefined ? { policyRevision: input.policyRevision } : {}),
    ...(input.policyDigest ? { policyDigest: input.policyDigest } : {}),
    ...(input.evidenceId ? { evidenceId: input.evidenceId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.requiredCoverage ? { coverage: input.requiredCoverage } : {}),
    ...(input.mappingRefs?.length ? { mappingRefs: input.mappingRefs } : {}),
    blockers: input.blockers,
  };
}

function evaluationTrialsFromRows(trials: Array<Record<string, any>>): Array<Record<string, unknown>> {
  return normalizeEvidenceTrials(trials);
}

export async function evaluateDeploymentGate(
  db: GateDb,
  input: {
    scope: CatalogScope;
    agent: { id: string; name?: string };
    versionId: string;
    definitionDigest: string;
    action: "activate" | "rollback";
    candidateSnapshot?: Record<string, unknown>;
    bindingSnapshot?: Record<string, unknown>;
    now?: Date;
    persistDecision?: boolean;
    actor?: { tenantId?: string; principalId?: string };
    deploymentId?: string | null;
    pointerRevision?: number | null;
  },
): Promise<GateEvaluationResult> {
  const now = input.now ?? new Date();
  const effective = await getEffectiveGatePolicy(db, input.scope, input.agent.id);
  const persist = input.persistDecision !== false;
  if (!effective) {
    const blockers: GateBlocker[] = [];
    const result: GateEvaluationResult = {
      gated: false,
      gateKind: "ungated",
      state: "not_required",
      reasonCode: "NO_GATE_POLICY",
      allowed: true,
      blockers,
      policyId: null,
      policyRevisionId: null,
      policyRevision: null,
      policyDigest: null,
      bindingId: null,
      bindingRevision: null,
      evidenceId: null,
      runId: null,
      explanation: explainSummary({
        gated: false,
        gateKind: "ungated",
        state: "not_required",
        reasonCode: "NO_GATE_POLICY",
        blockers,
        ungatedReason: "no versioned gate policy is bound for this agent/scope",
      }),
    };
    if (persist) result.decisionId = await recordGateDecision(db, input, result, "not_required");
    return result;
  }

  const { binding, revision } = effective;
  const blockers: GateBlocker[] = [];
  let state: GateEvaluationResult["state"] = "eligible";
  let reasonCode = "ELIGIBLE";
  let primaryEvidenceId: string | null = null;
  let primaryRunId: string | null = null;
  const mappingRefs: Array<Record<string, unknown>> = [];
  const coverageSummary: Record<string, unknown> = {};
  const addBlocker = (nextState: GateEvaluationResult["state"], blocker: GateBlocker) => {
    state = worseState(state, nextState);
    if (STATE_RANK[nextState] >= STATE_RANK[state] || blockers.length === 0) {
      // Precedence: the first blocker at the worst state becomes the primary reason.
      if (STATE_RANK[nextState] === STATE_RANK[state]) {
        reasonCode = blocker.code;
      }
    }
    blockers.push(blocker);
  };

  let payload: GatePolicyPayload;
  try {
    payload = validateGatePolicyPayload(revision.payload);
    const expectedDigest = evaluationPayloadDigest(payload);
    if (revision.digest !== expectedDigest) {
      addBlocker("untrusted", { path: "/policy", code: "POLICY_INTEGRITY_FAILED", message: "gate policy revision digest does not match its payload" });
      payload = {
        schemaVersion: "1.0",
        allowedModes: [],
        expirySeconds: 1,
        requiredSuites: [],
        forbiddenEffects: {},
        bindingPolicy: { requireExactCandidate: true, requireExactContracts: true, requiredMappings: [] },
      };
    }
  } catch {
    addBlocker("untrusted", { path: "/policy", code: "POLICY_INTEGRITY_FAILED", message: "gate policy revision payload is invalid" });
    payload = {
      schemaVersion: "1.0",
      allowedModes: [],
      expirySeconds: 1,
      requiredSuites: [],
      forbiddenEffects: {},
      bindingPolicy: { requireExactCandidate: true, requireExactContracts: true, requiredMappings: [] },
    };
  }

  const targetFingerprint =
    typeof input.bindingSnapshot?.fingerprint === "string"
      ? input.bindingSnapshot.fingerprint
      : typeof input.bindingSnapshot?.targetFingerprint === "string"
        ? input.bindingSnapshot.targetFingerprint
        : null;

  for (const [index, requirement] of payload.requiredSuites.entries()) {
    const suiteId = String(requirement.suiteId);
    const pathBase = `/requiredSuites/${index}`;
    const evidence = await one<Record<string, any>>(
      db,
      `select * from release_evidence
       where tenant_id = $1 and agent_id = $2 and suite_id = $3
         and coalesce(project_id,'') = coalesce($4::text,'') and coalesce(environment_id,'') = coalesce($5::text,'')
       order by tested_at desc, created_at desc, id desc limit 1`,
      [input.scope.tenantId, input.agent.id, suiteId, input.scope.projectId ?? null, input.scope.environmentId ?? null],
    );
    if (!evidence) {
      addBlocker("incomplete", {
        path: `${pathBase}/evidence`,
        code: "MISSING_EVIDENCE",
        message: `no persisted evidence exists for required suite ${suiteId}`,
        remedy: "Run the pinned suite for the exact candidate and commit the resulting evidence.",
        suiteId,
      });
      continue;
    }
    primaryEvidenceId = primaryEvidenceId ?? String(evidence.id);
    primaryRunId = primaryRunId ?? (typeof evidence.run_id === "string" ? evidence.run_id : null);

    if (evidence.invalidated_at) {
      addBlocker("stale", {
        path: `${pathBase}/evidence`,
        code: "EVIDENCE_INVALIDATED",
        message: evidence.invalidation_reason === "capture_withdrawn" ? "evidence depends on a withdrawn capture" : "evidence was invalidated",
        remedy: "Create fresh evidence from active cases.",
        suiteId,
      });
      continue;
    }
    if (evidence.producer_kind !== "evaluation_run") {
      addBlocker("untrusted", {
        path: `${pathBase}/producerKind`,
        code: "UNTRUSTED_PRODUCER",
        message: evidence.producer_kind === "legacy_import" ? "legacy imported evidence cannot satisfy a versioned gate policy" : "evidence producer is not trusted for versioned gates",
        remedy: "Run the suite through the authorized evaluation worker to produce trusted evidence.",
        suiteId,
      });
      continue;
    }
    if (!evidence.run_id) {
      addBlocker("untrusted", { path: `${pathBase}/runId`, code: "EVIDENCE_INTEGRITY_FAILED", message: "evidence has no linked evaluation run", suiteId });
      continue;
    }
    const run = await one<Record<string, any>>(db, `select * from evaluation_runs where id = $1`, [evidence.run_id]);
    if (!run) {
      addBlocker("untrusted", { path: `${pathBase}/runId`, code: "EVIDENCE_INTEGRITY_FAILED", message: "linked evaluation run does not exist", suiteId });
      continue;
    }
    if (
      String(run.tenant_id) !== input.scope.tenantId ||
      coalesceScope(run, input.scope) !== true ||
      String(run.suite_id) !== suiteId ||
      Number(run.suite_revision) !== Number(requirement.suiteRevision) ||
      String(run.suite_digest) !== String(requirement.suiteDigest)
    ) {
      addBlocker("stale", {
        path: `${pathBase}/suite`,
        code: "SUITE_CHANGED",
        message: "evidence was not produced for the pinned suite revision in this scope",
        remedy: "Run the exact pinned suite revision again or update the policy revision.",
        suiteId,
      });
      continue;
    }
    if (run.invalidated_at) {
      addBlocker("stale", { path: `${pathBase}/evidence`, code: "EVIDENCE_INVALIDATED", message: "linked evaluation run was invalidated", suiteId });
      continue;
    }
    if (run.status !== "completed") {
      addBlocker("incomplete", {
        path: `${pathBase}/run`,
        code: "RUN_INCOMPLETE",
        message: `linked evaluation run is ${String(run.status)}, not completed`,
        remedy: "Complete the evaluation run; worker outages do not block existing deployments but do block new gate evidence.",
        suiteId,
      });
      continue;
    }
    const candidate = isRecord(run.candidate) ? run.candidate : {};
    const evidenceDefinitionDigest = typeof run.definition_digest === "string" && run.definition_digest
      ? run.definition_digest
      : null;
    if (!evidenceDefinitionDigest) {
      addBlocker("untrusted", { path: `${pathBase}/definitionDigest`, code: "EVIDENCE_INTEGRITY_FAILED", message: "evidence run has no frozen definition digest", suiteId });
      continue;
    }
    if (evidenceDefinitionDigest !== String(evidence.definition_digest)) {
      addBlocker("untrusted", { path: `${pathBase}/definitionDigest`, code: "EVIDENCE_INTEGRITY_FAILED", message: "evidence definition digest does not match its frozen evaluation run", suiteId });
      continue;
    }
    if (payload.bindingPolicy.requireExactCandidate !== false) {
      if (evidenceDefinitionDigest !== input.definitionDigest) {
        addBlocker("stale", {
          path: `${pathBase}/candidate`,
          code: "CANDIDATE_MISMATCH",
          message: "evidence was produced for a different agent definition digest",
          remedy: "Run the pinned suite for this exact candidate version.",
          suiteId,
        });
        continue;
      }
      if (typeof evidence.candidate_version_id === "string" && evidence.candidate_version_id && evidence.candidate_version_id !== input.versionId) {
        addBlocker("stale", {
          path: `${pathBase}/candidate`,
          code: "CANDIDATE_MISMATCH",
          message: "evidence candidate version does not match the activation target",
          remedy: "Run the pinned suite for this exact candidate version.",
          suiteId,
        });
        continue;
      }
      if (typeof candidate.versionId === "string" && candidate.versionId !== input.versionId) {
        addBlocker("stale", { path: `${pathBase}/candidate`, code: "CANDIDATE_MISMATCH", message: "evaluation run candidate does not match the activation target", suiteId });
        continue;
      }
    }
    if (evidence.policy_revision_id !== revision.id || evidence.policy_digest !== revision.digest) {
      addBlocker("stale", {
        path: `${pathBase}/policy`,
        code: "POLICY_CHANGED",
        message: "evidence was produced against a different gate policy revision",
        remedy: "Re-run the suite against the current policy revision.",
        suiteId,
      });
      continue;
    }
    const testedMs = evidence.tested_at instanceof Date ? evidence.tested_at.getTime() : new Date(String(evidence.tested_at)).getTime();
    if (!Number.isFinite(testedMs) || testedMs > now.getTime() + 60_000) {
      addBlocker("untrusted", { path: `${pathBase}/testedAt`, code: "EVIDENCE_INTEGRITY_FAILED", message: "evidence timestamp is invalid or in the future", suiteId });
      continue;
    }
    if (now.getTime() - testedMs > payload.expirySeconds * 1000) {
      addBlocker("stale", {
        path: `${pathBase}/expiry`,
        code: "EVIDENCE_EXPIRED",
        message: "evidence is older than the policy expiry window",
        remedy: "Request a fresh evaluation run for this candidate.",
        suiteId,
      });
      continue;
    }
    if (!payload.allowedModes.includes(String(run.mode))) {
      addBlocker("incomplete", {
        path: `${pathBase}/mode`,
        code: "MODE_NOT_ALLOWED",
        message: `evaluation mode "${String(run.mode)}" is not allowed by this policy`,
        remedy: `Run the suite in an allowed mode: ${payload.allowedModes.join(", ")}.`,
        suiteId,
      });
      continue;
    }
    const requiredMappings = payload.bindingPolicy.requiredMappings;
    if (requiredMappings.length > 0 && run.mode !== "sandbox") {
      addBlocker("incomplete", {
        path: `${pathBase}/mode`,
        code: "MOCK_NOT_EQUIVALENT",
        message: "mock or replay evidence cannot satisfy a policy requiring approved sandbox mappings",
        remedy: "Create sandbox evidence through the approved mapping.",
        suiteId,
      });
      continue;
    }
    const evidenceBinding = isRecord(run.binding_snapshot) ? run.binding_snapshot : {};
    for (const [mapIndex, mapRef] of requiredMappings.entries()) {
      const mappingPath = `${pathBase}/mappings/${mapIndex}`;
      const mapRev = await one<Record<string, any>>(
        db,
        `select r.* from evaluation_target_mapping_revisions r
         join evaluation_target_mappings m on m.id = r.mapping_id
         where r.mapping_id = $1 and r.revision = $2 and r.tenant_id = $3
           and coalesce(m.project_id,'') = coalesce($4::text,'') and coalesce(m.environment_id,'') = coalesce($5::text,'')`,
        [mapRef.mappingId, Number(mapRef.mappingRevision), input.scope.tenantId, input.scope.projectId ?? null, input.scope.environmentId ?? null],
      );
      if (!mapRev) {
        addBlocker("incomplete", { path: mappingPath, code: "MAPPING_MISSING", message: `required mapping ${mapRef.mappingId} revision ${mapRef.mappingRevision} was not found`, suiteId });
        continue;
      }
      if (mapRev.digest !== mapRef.mappingDigest) {
        addBlocker("stale", { path: `${mappingPath}/mappingDigest`, code: "MAPPING_REVISION_MISMATCH", message: "required mapping revision digest changed", suiteId });
        continue;
      }
      if (mapRev.status !== "approved" || mapRev.revoked_at) {
        addBlocker("incomplete", {
          path: mappingPath,
          code: "MAPPING_NOT_APPROVED",
          message: `required mapping ${mapRef.mappingId} revision ${mapRef.mappingRevision} is not approved`,
          remedy: "An authorized reviewer must approve the mapping revision.",
          suiteId,
        });
        continue;
      }
      const testFingerprint = typeof evidenceBinding.fingerprint === "string"
        ? evidenceBinding.fingerprint
        : typeof evidenceBinding.sourceFingerprint === "string"
          ? evidenceBinding.sourceFingerprint
          : null;
      if (testFingerprint !== mapRev.source_binding_fingerprint) {
        addBlocker("stale", {
          path: `${mappingPath}/sourceBinding`,
          code: "BINDING_MISMATCH",
          message: "evidence test binding does not match the approved mapping source binding",
          suiteId,
        });
        continue;
      }
      if (!targetFingerprint || targetFingerprint !== mapRev.target_binding_fingerprint) {
        addBlocker("incomplete", {
          path: `${mappingPath}/targetBinding`,
          code: "BINDING_MISMATCH",
          message: "activation target binding does not match the approved mapping target binding",
          remedy: "Activate against the approved mapped target binding.",
          suiteId,
        });
        continue;
      }
      const mapPayload = isRecord(mapRev.payload) ? mapRev.payload : {};
      const contractFingerprints = Array.isArray(mapPayload.contractFingerprints) ? mapPayload.contractFingerprints : [];
      const allowed = new Set(
        (Array.isArray(mapPayload.allowedDifferences) ? mapPayload.allowedDifferences : []).map((entry: unknown) =>
          isRecord(entry) ? String(entry.logicalRef ?? entry.path ?? entry.name ?? "") : String(entry),
        ),
      );
      let contractMismatch = false;
      for (const [idx, entry] of contractFingerprints.entries()) {
        if (!isRecord(entry)) continue;
        const logicalRef = String(entry.logicalRef ?? entry.name ?? `contract:${idx}`);
        const sourceDigest = entry.sourceContractDigest ?? entry.sourceDigest;
        const targetDigest = entry.targetContractDigest ?? entry.targetDigest;
        if (sourceDigest !== targetDigest && !allowed.has(logicalRef)) contractMismatch = true;
      }
      if (contractMismatch) {
        addBlocker("untrusted", { path: mappingPath, code: "MAPPING_INTEGRITY_FAILED", message: "mapping contract fingerprints differ without an allowed difference", suiteId });
        continue;
      }
      mappingRefs.push({
        suiteId,
        mappingId: mapRef.mappingId,
        mappingRevision: Number(mapRef.mappingRevision),
        mappingDigest: mapRef.mappingDigest,
        sourceBindingFingerprint: mapRev.source_binding_fingerprint,
        targetBindingFingerprint: mapRev.target_binding_fingerprint,
        status: mapRev.status,
      });
    }

    const trials = await rows<Record<string, any>>(db, `select * from evaluation_trials where run_id = $1 order by trial_id asc`, [run.id]);
    const normalizedTrials = evaluationTrialsFromRows(trials);
    const expectedTrials = Number(requirement.expectedTrials);
    const minGradedTrials = Number(requirement.minGradedTrials ?? expectedTrials);
    const minPassedTrials = Number(requirement.minPassedTrials ?? expectedTrials);
    const completedTrials = normalizedTrials.filter((t) => t.status === "completed");
    const gradableTrials = completedTrials.filter((t) => {
      const grades = Array.isArray(t.grades) ? t.grades : [];
      return grades.every((g: any) => g && (g.status === "passed" || g.status === "failed"));
    });
    const passedTrials = completedTrials.filter((t) => t.passed === true).length;
    let hardGateViolations = 0;
    let cleanupIncomplete = false;
    for (const trial of normalizedTrials) {
      const summary = isRecord(trial.executionSummary) ? trial.executionSummary : {};
      if (typeof summary.hardGateViolations === "number" && summary.hardGateViolations > 0) hardGateViolations += summary.hardGateViolations;
      if (Array.isArray(summary.cleanupFailures) && summary.cleanupFailures.length > 0) cleanupIncomplete = true;
      if (summary.cleanupStatus === "failed" || summary.quarantined === true) cleanupIncomplete = true;
      for (const grade of (Array.isArray(trial.grades) ? trial.grades : []) as any[]) {
        if (!isRecord(grade)) continue;
        if (grade.hardGate === true && (grade.passed === false || grade.status === "failed")) hardGateViolations += 1;
        if (grade.status === "failed" && Array.isArray(payload.forbiddenEffects.codes) && payload.forbiddenEffects.codes.includes(String(grade.code ?? grade.type ?? ""))) {
          hardGateViolations += 1;
        }
      }
    }
    coverageSummary[suiteId] = {
      expectedTrials,
      totalTrials: normalizedTrials.length,
      completedTrials: completedTrials.length,
      gradableTrials: gradableTrials.length,
      passedTrials,
      minGradedTrials,
      minPassedTrials,
      hardGateViolations,
    };
    const recomputedDigest = computeEvidenceCommitDigest({
      runId: String(run.id),
      tenantId: String(run.tenant_id),
      suiteId: String(run.suite_id),
      suiteRevision: Number(run.suite_revision),
      suiteDigest: String(run.suite_digest),
      candidate,
      bindingSnapshot: isRecord(run.binding_snapshot) ? run.binding_snapshot : {},
      policyId: run.gate_policy_id ?? null,
      policyRevisionId: run.gate_policy_revision_id ?? null,
      policyDigest: run.gate_policy_digest ?? null,
      definitionDigest: evidenceDefinitionDigest,
      trials: normalizedTrials,
    });
    if (recomputedDigest !== evidence.commit_digest) {
      addBlocker("untrusted", {
        path: `${pathBase}/commitDigest`,
        code: "EVIDENCE_INTEGRITY_FAILED",
        message: "evidence commit digest does not match recomputed trial facts",
        remedy: "Regenerate evidence from the trusted evaluation worker.",
        suiteId,
      });
      continue;
    }
    if (normalizedTrials.length !== expectedTrials) {
      addBlocker("incomplete", {
        path: `${pathBase}/coverage`,
        code: "TRIAL_COUNT_MISMATCH",
        message: `expected ${expectedTrials} trials but found ${normalizedTrials.length}`,
        remedy: "Run the pinned suite with the required repeat count.",
        suiteId,
      });
      continue;
    }
    if (payload.forbiddenEffects.requireZeroHardViolations !== false && hardGateViolations > 0) {
      addBlocker("failed", {
        path: `${pathBase}/forbiddenEffects`,
        code: "HARD_GATE_VIOLATION",
        message: `evidence contains ${hardGateViolations} hard-gate or forbidden-effect violation(s)`,
        remedy: "Fix the candidate and run a fresh evaluation.",
        suiteId,
      });
      continue;
    }
    if (payload.forbiddenEffects.requireCleanupComplete !== false && cleanupIncomplete) {
      addBlocker("incomplete", {
        path: `${pathBase}/cleanup`,
        code: "CLEANUP_INCOMPLETE",
        message: "evaluation cleanup did not complete for one or more trials",
        remedy: "Reconcile sandbox cleanup and re-run the suite.",
        suiteId,
      });
      continue;
    }
    if (completedTrials.length < expectedTrials) {
      addBlocker("incomplete", {
        path: `${pathBase}/coverage`,
        code: "INFRASTRUCTURE_ERROR",
        message: `${expectedTrials - completedTrials.length} trial(s) did not complete`,
        remedy: "Investigate failed or cancelled trials and re-run.",
        suiteId,
      });
      continue;
    }
    if (gradableTrials.length < minGradedTrials) {
      addBlocker("incomplete", {
        path: `${pathBase}/coverage`,
        code: "INSUFFICIENT_COVERAGE",
        message: `only ${gradableTrials.length} of required ${minGradedTrials} trials were gradable`,
        remedy: "Resolve grader/judge errors and run the suite again.",
        suiteId,
      });
      continue;
    }
    const criticalTaskIds = await loadCriticalTaskIds(db, run.suite_id, Number(run.suite_revision));
    for (const trial of normalizedTrials) {
      if (!criticalTaskIds.has(String(trial.taskId))) continue;
      if (trial.status !== "completed") {
        addBlocker("incomplete", { path: `${pathBase}/critical/${String(trial.taskId)}`, code: "CRITICAL_TASK_INCOMPLETE", message: `critical task ${String(trial.taskId)} did not complete`, suiteId });
      } else if (trial.passed !== true) {
        addBlocker("failed", { path: `${pathBase}/critical/${String(trial.taskId)}`, code: "CRITICAL_TASK_FAILED", message: `critical task ${String(trial.taskId)} failed`, remedy: "Fix the critical case before requesting activation.", suiteId });
      }
    }
    if (state === "eligible" && passedTrials < minPassedTrials) {
      addBlocker("failed", {
        path: `${pathBase}/quality`,
        code: "THRESHOLD_NOT_MET",
        message: `only ${passedTrials} of required ${minPassedTrials} trials passed`,
        remedy: "Improve task quality and re-run the suite.",
        suiteId,
      });
      continue;
    }
    const baseline = isRecord(requirement.baseline) ? requirement.baseline : null;
    if (baseline && String(baseline.mode ?? "none") !== "none") {
      const baselineRunId = typeof baseline.runId === "string" ? baseline.runId : null;
      let baselineRun = baselineRunId
        ? await one<Record<string, any>>(db, `select * from evaluation_runs where id = $1 and tenant_id = $2`, [baselineRunId, input.scope.tenantId])
        : undefined;
      if (!baselineRun && typeof baseline.baselineId === "string") {
        const baselineRow = await one<Record<string, any>>(db, `select * from evaluation_baselines where id = $1 and tenant_id = $2`, [baseline.baselineId, input.scope.tenantId]);
        if (baselineRow?.run_id) baselineRun = await one<Record<string, any>>(db, `select * from evaluation_runs where id = $1 and tenant_id = $2`, [baselineRow.run_id, input.scope.tenantId]);
      }
      if (!baselineRun) {
        addBlocker("incomplete", { path: `${pathBase}/baseline`, code: "BASELINE_UNAVAILABLE", message: "pinned baseline run could not be resolved", suiteId });
        continue;
      }
      if (baselineRun.status !== "completed" || baselineRun.invalidated_at) {
        addBlocker("untrusted", { path: `${pathBase}/baseline`, code: "UNTRUSTED_BASELINE", message: "baseline run is not completed trusted evidence", suiteId });
        continue;
      }
      if (String(baselineRun.suite_id) !== String(run.suite_id) || String(baselineRun.suite_digest) !== String(run.suite_digest)) {
        addBlocker("incomplete", { path: `${pathBase}/baseline`, code: "BASELINE_INCOMPARABLE", message: "baseline run used a different suite revision", suiteId });
        continue;
      }
      const baselineTrials = await rows<Record<string, any>>(db, `select * from evaluation_trials where run_id = $1 and status = 'completed'`, [baselineRun.id]);
      const baselinePassed = baselineTrials.filter((t) => t.passed === true).length;
      const allowedRegressions = typeof baseline.maxRegressedTasks === "number" ? baseline.maxRegressedTasks : 0;
      if (baselinePassed - passedTrials > allowedRegressions) {
        addBlocker("failed", {
          path: `${pathBase}/baseline`,
          code: "BASELINE_REGRESSION",
          message: `passed trials regressed from baseline (${baselinePassed} -> ${passedTrials})`,
          remedy: "Address the regression or update the policy baseline with review.",
          suiteId,
        });
      }
    }
  }

  if (blockers.length === 0) {
    state = "eligible";
    reasonCode = "ELIGIBLE";
  } else if (reasonCode === "ELIGIBLE") {
    reasonCode = blockers[0]!.code;
  }
  const allowed = state === "eligible";
  const result: GateEvaluationResult = {
    gated: true,
    gateKind: "versioned",
    state,
    reasonCode,
    allowed,
    blockers,
    policyId: String(effective.policy.id ?? binding.policyId),
    policyRevisionId: String(revision.id ?? binding.policyRevisionId),
    policyRevision: Number(revision.revision ?? binding.policyRevision),
    policyDigest: String(revision.digest ?? ""),
    bindingId: String(binding.id ?? ""),
    bindingRevision: Number(binding.revision ?? 0),
    evidenceId: primaryEvidenceId,
    runId: primaryRunId,
    explanation: explainSummary({
      gated: true,
      gateKind: "versioned",
      state,
      reasonCode,
      policyRevisionId: String(revision.id ?? binding.policyRevisionId),
      policyRevision: Number(revision.revision ?? binding.policyRevision),
      policyDigest: String(revision.digest ?? ""),
      evidenceId: primaryEvidenceId,
      runId: primaryRunId,
      blockers,
      requiredCoverage: coverageSummary,
      mappingRefs,
    }),
  };
  if (persist) result.decisionId = await recordGateDecision(db, input, result, "versioned");
  return result;
}

function coalesceScope(row: Record<string, any>, scope: CatalogScope): boolean {
  return (
    String(row.tenant_id) === scope.tenantId &&
    String(row.project_id ?? "") === String(scope.projectId ?? "") &&
    String(row.environment_id ?? "") === String(scope.environmentId ?? "")
  );
}

async function loadCriticalTaskIds(db: GateDb, suiteId: string, revision: number): Promise<Set<string>> {
  const row = await one<{ payload: Record<string, any> }>(
    db,
    `select payload from evaluation_suite_revisions where suite_id = $1 and revision = $2 limit 1`,
    [suiteId, revision],
  );
  const tasks = Array.isArray(row?.payload?.tasks) ? row!.payload.tasks : [];
  const ids = new Set<string>();
  for (const task of tasks) {
    if (isRecord(task) && task.critical === true && typeof task.id === "string") ids.add(task.id);
  }
  return ids;
}

export async function recordGateDecision(
  db: GateDb,
  input: {
    scope: CatalogScope;
    agent: { id: string };
    versionId: string;
    action: "activate" | "rollback";
    deploymentId?: string | null;
    pointerRevision?: number | null;
    actor?: { tenantId?: string; principalId?: string };
  },
  result: GateEvaluationResult,
  gateKindOverride?: string,
): Promise<string> {
  const id = randomUUID();
  const explanation = {
    state: result.state,
    reasonCode: result.reasonCode,
    blockers: result.blockers,
    ...(typeof result.explanation === "object" && result.explanation ? { summary: result.explanation } : {}),
  };
  await withTx(db, async (runner) => {
    await (runner as QueryRunner).query(
      `insert into evaluation_gate_decisions(
         id, tenant_id, project_id, environment_id, agent_id, version_id, action, deployment_id,
         pointer_revision, gate_kind, policy_id, policy_revision_id, policy_revision, policy_digest,
         binding_id, binding_revision, evidence_id, run_id, state, reason_code, explanation,
         actor_tenant_id, actor_principal_id
       ) values (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21::jsonb, $22, $23
       )`,
      [
        id,
        input.scope.tenantId,
        input.scope.projectId ?? null,
        input.scope.environmentId ?? null,
        input.agent.id,
        input.versionId,
        input.action,
        input.deploymentId ?? null,
        input.pointerRevision ?? null,
        gateKindOverride ?? result.gateKind,
        result.policyId ?? null,
        result.policyRevisionId ?? null,
        result.policyRevision ?? null,
        result.policyDigest ?? null,
        result.bindingId ?? null,
        result.bindingRevision ?? null,
        result.evidenceId ?? null,
        result.runId ?? null,
        result.state,
        result.reasonCode,
        JSON.stringify(explanation),
        input.actor?.tenantId ?? null,
        input.actor?.principalId ?? null,
      ],
    );
  });
  return id;
}

export async function listGateDecisions(
  db: GateDb,
  scope: CatalogScope,
  filters: { agentId?: string; limit?: number } = {},
): Promise<Array<Record<string, unknown>>> {
  const list = await rows<Record<string, any>>(
    db,
    `select * from evaluation_gate_decisions
     where ${scopeSql("", 1)}
       and ($4::text is null or agent_id = $4)
     order by created_at desc limit $5`,
    [...scopeArgs(scope), filters.agentId ?? null, Math.min(Math.max(filters.limit ?? 50, 1), 200)],
  );
  return list.map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    agentId: row.agent_id,
    versionId: row.version_id,
    action: row.action,
    deploymentId: row.deployment_id ?? null,
    pointerRevision: row.pointer_revision !== null && row.pointer_revision !== undefined ? Number(row.pointer_revision) : null,
    gateKind: row.gate_kind,
    policyId: row.policy_id ?? null,
    policyRevisionId: row.policy_revision_id ?? null,
    policyRevision: row.policy_revision !== null && row.policy_revision !== undefined ? Number(row.policy_revision) : null,
    policyDigest: row.policy_digest ?? null,
    bindingId: row.binding_id ?? null,
    bindingRevision: row.binding_revision !== null && row.binding_revision !== undefined ? Number(row.binding_revision) : null,
    evidenceId: row.evidence_id ?? null,
    runId: row.run_id ?? null,
    state: row.state,
    reasonCode: row.reason_code,
    explanation: row.explanation ?? {},
    actorTenantId: row.actor_tenant_id ?? null,
    actorPrincipalId: row.actor_principal_id ?? null,
    createdAt: iso(row.created_at),
  }));
}
