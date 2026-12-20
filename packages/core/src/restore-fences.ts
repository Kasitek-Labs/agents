import type { PoolClient } from "pg";
import type { Database } from "../../db/src/db.js";

/**
 * Restore/upgrade fences (AGT-51).
 *
 * A backup/restore can roll the business database back to an earlier point in
 * time. Revocation tombstones, terminal tool effects, idempotency receipts,
 * run idempotency keys and workflow wait responses must never move backwards:
 * restoring them naively would resurrect revoked credentials, redeliver an
 * already-applied side effect, or replay a completed mutation.
 *
 * `exportRestoreFences` produces a portable JSON bundle. A restored target
 * starts empty for these tables; `applyRestoreFences` merges the bundle in a
 * single transaction without ever downgrading a stronger terminal state that
 * the target already has. `verifyRestoreFences` checks that every fence in
 * the bundle is present afterwards.
 *
 * SECURITY NOTE: the bundle intentionally contains business data needed to
 * enforce fences before redelivery, including tool effect inputs/outputs,
 * receipts, errors, idempotency response bodies and workflow wait response
 * payloads. Treat exported bundles as sensitive and store/transport them with
 * the same protections as a database backup. Logs, violations and validation
 * issues produced by this module contain only identifiers, never payloads.
 */

export const RESTORE_FENCE_SCHEMA_VERSION = "1.0" as const;

export interface RestoreRevocationFence {
  id: string;
  tenantId: string;
  connectionKind: string;
  nativeId: string;
  reason: string | null;
  revokedBy: string | null;
  createdAt: string;
}

export interface RestoreToolEffectFence {
  tenantId: string;
  scope: string;
  key: string;
  status: string;
  input: unknown;
  output: unknown;
  error: unknown;
  attempts: number;
  contract: string | null;
  providerKey: string | null;
  receipt: unknown;
  reconciliationState: string | null;
  resolutionNote: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RestoreIdempotencyReceiptFence {
  tenantId: string;
  principalId: string;
  scope: string;
  key: string;
  requestHash: string;
  responseStatus: number;
  responseBody: unknown;
  resourceId: string | null;
  createdAt: string;
}

export interface RestoreRunIdempotencyFence {
  tenantId: string;
  scope: string;
  key: string;
  runId: string;
  createdAt: string;
}

export interface RestoreWorkflowWaitResponseFence {
  id: string;
  tenantId: string;
  runId: string;
  waitId: string | null;
  stepId: string;
  response: unknown;
  status: string;
  idempotencyKey: string | null;
  outboxId: string;
  createdByPrincipalId: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  deliveredAt: string | null;
}

export interface RestoreFenceBundle {
  schemaVersion: "1.0";
  exportedAt: string;
  revocations: RestoreRevocationFence[];
  toolEffects: RestoreToolEffectFence[];
  idempotencyReceipts: RestoreIdempotencyReceiptFence[];
  runIdempotency: RestoreRunIdempotencyFence[];
  workflowWaitResponses?: RestoreWorkflowWaitResponseFence[];
}

export interface RestoreFenceViolation {
  kind: string;
  id: string;
  message: string;
}

export interface RestoreFenceVerifyResult {
  ok: boolean;
  violations: RestoreFenceViolation[];
}

export interface RestoreFenceApplyCounts {
  inserted: number;
  updated: number;
  skipped: number;
  revocations: number;
  toolEffects: number;
  idempotencyReceipts: number;
  runIdempotency: number;
  workflowWaitResponses: number;
}

export interface RestoreFenceApplyResult {
  ok: boolean;
  dryRun: boolean;
  violations: RestoreFenceViolation[];
  counts: RestoreFenceApplyCounts;
  // Mirrored at the top level for callers that treat the result as counts.
  inserted: number;
  updated: number;
  skipped: number;
  revocations: number;
  toolEffects: number;
  idempotencyReceipts: number;
  runIdempotency: number;
  workflowWaitResponses: number;
}

export interface RestoreValidationReport {
  ok: boolean;
  tenantId: string | null;
  generatedAt: string;
  issues: RestoreFenceViolation[];
  scopeBackfill: {
    ok: boolean;
    missingDefaultProjects: string[];
    missingDefaultEnvironments: Array<{ tenantId: string; projectId: string }>;
    unscoped: {
      agents: number;
      deployments: number;
      tools: number;
      knowledge_bases: number;
      mcp_connections: number;
      sessions: number;
      runs: number;
    };
    unresolvedMismatches: number;
    checkpoints: Array<{
      name: string;
      completed: boolean;
      processed: number;
      resourcesUpdated: number;
      defaultsCreated: number;
      mismatches: number;
      updatedAt: string | null;
    }>;
    issues: RestoreFenceViolation[];
  };
  bindingSnapshots: {
    ok: boolean;
    releaseEvidence: {
      total: number;
      withSnapshot: number;
      missingSnapshot: number;
      missingFingerprint: number;
      invalidIds: string[];
    };
    evaluationRuns: {
      total: number;
      withSnapshot: number;
      missingSnapshot: number;
      missingFingerprint: number;
      invalidIds: string[];
    };
    environmentPointers: {
      missingDeployment: number;
      deploymentMismatch: number;
      invalidIds: string[];
    };
    deploymentHistoryOrphans: number;
    workflowDigestMismatches: number;
    issues: RestoreFenceViolation[];
  };
  outstandingWaits: {
    ok: boolean;
    pending: {
      workflowRunWaits: number;
      workflowActionApprovals: number;
      approvalRequests: number;
      interactionRequests: number;
    };
    orphans: {
      workflowRunWaits: number;
      workflowActionApprovals: number;
      approvalRequests: number;
      interactionRequests: number;
    };
    workflowRunsWaitingMissingCurrentWait: number;
    pendingWaitResponses: number;
    inconsistentWaitResponses: number;
    issues: RestoreFenceViolation[];
  };
  effectReceipts: {
    ok: boolean;
    completed: number;
    unknown: number;
    staleInProgress: number;
    issues: RestoreFenceViolation[];
  };
  revocations: {
    ok: boolean;
    activeCredentialMatches: number;
    byConnectionKind: Record<string, number>;
    issues: RestoreFenceViolation[];
  };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

type RawRecord = Record<string, unknown>;
type SchemaMap = Map<string, Set<string>>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pick(record: RawRecord, ...keys: string[]): unknown {
  for (const key of keys) {
    if (record[key] !== undefined) return record[key];
  }
  return undefined;
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : value === undefined || value === null ? fallback : String(value);
}

function asNullableString(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : String(value);
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return fallback;
}

function asJson(value: unknown): unknown {
  return value === undefined ? null : value;
}

function jsonParam(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return JSON.stringify(value);
}

function jsonNonNullParam(value: unknown): string {
  return JSON.stringify(value === undefined ? null : value);
}

function canonicalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      output[key] = canonicalize(value[key]);
    }
    return output;
  }
  return value;
}

function jsonEqual(left: unknown, right: unknown): boolean {
  const a = canonicalize(left === undefined ? null : left);
  const b = canonicalize(right === undefined ? null : right);
  return JSON.stringify(a) === JSON.stringify(b);
}

async function loadSchema(db: Database): Promise<SchemaMap> {
  const rows = await db.query<{ table_name: string; column_name: string }>(
    `select table_name, column_name
     from information_schema.columns
     where table_schema = current_schema()`,
  );
  const map: SchemaMap = new Map();
  for (const row of rows) {
    let columns = map.get(row.table_name);
    if (!columns) {
      columns = new Set<string>();
      map.set(row.table_name, columns);
    }
    columns.add(row.column_name);
  }
  return map;
}

function hasColumns(schema: SchemaMap, table: string, columns: readonly string[]): boolean {
  const existing = schema.get(table);
  if (!existing) return false;
  return columns.every((column) => existing.has(column));
}

async function safeQuery<T extends object>(
  db: Database,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  try {
    return await db.query<T>(sql, params);
  } catch (error) {
    const code = (error as { code?: string }).code;
    // Optional tables/columns can be absent on partially upgraded schemas.
    if (code === "42P01" || code === "42703") return [];
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Row -> bundle serializers
// ---------------------------------------------------------------------------

function rowToRevocation(row: RawRecord): RestoreRevocationFence {
  return {
    id: asString(pick(row, "id", "ID")),
    tenantId: asString(pick(row, "tenantId", "tenant_id")),
    connectionKind: asString(pick(row, "connectionKind", "connection_kind")),
    nativeId: asString(pick(row, "nativeId", "native_id")),
    reason: asNullableString(pick(row, "reason")),
    revokedBy: asNullableString(pick(row, "revokedBy", "revoked_by")),
    createdAt: iso(pick(row, "createdAt", "created_at")) ?? nowIso(),
  };
}

function rowToToolEffect(row: RawRecord): RestoreToolEffectFence {
  return {
    tenantId: asString(pick(row, "tenantId", "tenant_id")),
    scope: asString(pick(row, "scope")),
    key: asString(pick(row, "key")),
    status: asString(pick(row, "status")),
    input: asJson(pick(row, "input")),
    output: asJson(pick(row, "output")),
    error: asJson(pick(row, "error")),
    attempts: asNumber(pick(row, "attempts")),
    contract: asNullableString(pick(row, "contract")),
    providerKey: asNullableString(pick(row, "providerKey", "provider_key")),
    receipt: asJson(pick(row, "receipt")),
    reconciliationState: asNullableString(pick(row, "reconciliationState", "reconciliation_state")),
    resolutionNote: asNullableString(pick(row, "resolutionNote", "resolution_note")),
    resolvedBy: asNullableString(pick(row, "resolvedBy", "resolved_by")),
    resolvedAt: iso(pick(row, "resolvedAt", "resolved_at")),
    leaseOwner: asNullableString(pick(row, "leaseOwner", "lease_owner")),
    leaseExpiresAt: iso(pick(row, "leaseExpiresAt", "lease_expires_at")),
    createdAt: iso(pick(row, "createdAt", "created_at")) ?? nowIso(),
    updatedAt: iso(pick(row, "updatedAt", "updated_at")) ?? nowIso(),
  };
}

function rowToIdempotencyReceipt(row: RawRecord): RestoreIdempotencyReceiptFence {
  return {
    tenantId: asString(pick(row, "tenantId", "tenant_id")),
    principalId: asString(pick(row, "principalId", "principal_id")),
    scope: asString(pick(row, "scope")),
    key: asString(pick(row, "key")),
    requestHash: asString(pick(row, "requestHash", "request_hash")),
    responseStatus: asNumber(pick(row, "responseStatus", "response_status"), 200),
    responseBody: asJson(pick(row, "responseBody", "response_body", "body")),
    resourceId: asNullableString(pick(row, "resourceId", "resource_id")),
    createdAt: iso(pick(row, "createdAt", "created_at")) ?? nowIso(),
  };
}

function rowToRunIdempotency(row: RawRecord): RestoreRunIdempotencyFence {
  return {
    tenantId: asString(pick(row, "tenantId", "tenant_id")),
    scope: asString(pick(row, "scope")),
    key: asString(pick(row, "key")),
    runId: asString(pick(row, "runId", "run_id")),
    createdAt: iso(pick(row, "createdAt", "created_at")) ?? nowIso(),
  };
}

function rowToWaitResponse(row: RawRecord): RestoreWorkflowWaitResponseFence {
  return {
    id: asString(pick(row, "id")),
    tenantId: asString(pick(row, "tenantId", "tenant_id")),
    runId: asString(pick(row, "runId", "run_id")),
    waitId: asNullableString(pick(row, "waitId", "wait_id")),
    stepId: asString(pick(row, "stepId", "step_id")),
    response: asJson(pick(row, "response")),
    status: asString(pick(row, "status")),
    idempotencyKey: asNullableString(pick(row, "idempotencyKey", "idempotency_key")),
    outboxId: asString(pick(row, "outboxId", "outbox_id")),
    createdByPrincipalId: asNullableString(pick(row, "createdByPrincipalId", "created_by_principal_id")),
    attempts: asNumber(pick(row, "attempts")),
    lastError: asNullableString(pick(row, "lastError", "last_error")),
    createdAt: iso(pick(row, "createdAt", "created_at")) ?? nowIso(),
    updatedAt: iso(pick(row, "updatedAt", "updated_at")) ?? nowIso(),
    deliveredAt: iso(pick(row, "deliveredAt", "delivered_at")),
  };
}

// ---------------------------------------------------------------------------
// Bundle validation / normalization
// ---------------------------------------------------------------------------

interface NormalizedBundle {
  schemaVersion: "1.0";
  exportedAt: string;
  revocations: RestoreRevocationFence[];
  toolEffects: RestoreToolEffectFence[];
  idempotencyReceipts: RestoreIdempotencyReceiptFence[];
  runIdempotency: RestoreRunIdempotencyFence[];
  workflowWaitResponses: RestoreWorkflowWaitResponseFence[];
}

function emptyNormalizedBundle(exportedAt = nowIso()): NormalizedBundle {
  return {
    schemaVersion: RESTORE_FENCE_SCHEMA_VERSION,
    exportedAt,
    revocations: [],
    toolEffects: [],
    idempotencyReceipts: [],
    runIdempotency: [],
    workflowWaitResponses: [],
  };
}

function normalizeBundle(input: unknown): {
  ok: boolean;
  violations: RestoreFenceViolation[];
  bundle: NormalizedBundle;
} {
  const violations: RestoreFenceViolation[] = [];
  const normalized = emptyNormalizedBundle();
  const add = (kind: string, id: string, message: string) => {
    violations.push({ kind, id, message });
  };

  if (!isRecord(input)) {
    add("invalid_bundle", "bundle", "bundle must be a JSON object");
    return { ok: false, violations, bundle: normalized };
  }

  if (input.schemaVersion !== RESTORE_FENCE_SCHEMA_VERSION) {
    add(
      "invalid_schema_version",
      typeof input.schemaVersion === "string" ? input.schemaVersion : "missing",
      `schemaVersion must be "${RESTORE_FENCE_SCHEMA_VERSION}"`,
    );
  }

  const exportedAtRaw = pick(input, "exportedAt", "exported_at");
  if (exportedAtRaw === undefined) {
    normalized.exportedAt = nowIso();
  } else if (typeof exportedAtRaw === "string" && !Number.isNaN(Date.parse(exportedAtRaw))) {
    normalized.exportedAt = new Date(exportedAtRaw).toISOString();
  } else {
    add("invalid_bundle_field", "exportedAt", "exportedAt must be an ISO timestamp string");
  }

  const readArray = (key: string, required: boolean): unknown[] => {
    const value = input[key];
    if (value === undefined) {
      if (required) add("invalid_bundle_field", key, `bundle.${key} must be an array`);
      return [];
    }
    if (!Array.isArray(value)) {
      add("invalid_bundle_field", key, `bundle.${key} must be an array`);
      return [];
    }
    return value;
  };

  const revocations = readArray("revocations", true);
  const toolEffects = readArray("toolEffects", true);
  const idempotencyReceipts = readArray("idempotencyReceipts", true);
  const runIdempotency = readArray("runIdempotency", true);
  const workflowWaitResponses = readArray("workflowWaitResponses", false);

  revocations.forEach((raw, index) => {
    if (!isRecord(raw)) {
      add("invalid_bundle_entry", `revocations[${index}]`, "revocation entry must be an object");
      return;
    }
    const id = pick(raw, "id");
    const tenantId = pick(raw, "tenantId", "tenant_id");
    const connectionKind = pick(raw, "connectionKind", "connection_kind");
    const nativeId = pick(raw, "nativeId", "native_id");
    const entryId = typeof id === "string" ? id : `revocations[${index}]`;
    const missing: string[] = [];
    if (typeof id !== "string" || id === "") missing.push("id");
    if (typeof tenantId !== "string" || tenantId === "") missing.push("tenantId");
    if (typeof connectionKind !== "string" || connectionKind === "") missing.push("connectionKind");
    if (typeof nativeId !== "string" || nativeId === "") missing.push("nativeId");
    if (missing.length > 0) {
      add("invalid_bundle_entry", entryId, `revocation entry is missing ${missing.join(", ")}`);
      return;
    }
    normalized.revocations.push({
      id: id as string,
      tenantId: tenantId as string,
      connectionKind: connectionKind as string,
      nativeId: nativeId as string,
      reason: asNullableString(pick(raw, "reason")),
      revokedBy: asNullableString(pick(raw, "revokedBy", "revoked_by")),
      createdAt: iso(pick(raw, "createdAt", "created_at")) ?? nowIso(),
    });
  });

  toolEffects.forEach((raw, index) => {
    if (!isRecord(raw)) {
      add("invalid_bundle_entry", `toolEffects[${index}]`, "tool effect entry must be an object");
      return;
    }
    const tenantId = pick(raw, "tenantId", "tenant_id");
    const scope = pick(raw, "scope");
    const key = pick(raw, "key");
    const status = pick(raw, "status");
    const entryId =
      typeof tenantId === "string" && typeof scope === "string" && typeof key === "string"
        ? `${tenantId}:${scope}:${key}`
        : `toolEffects[${index}]`;
    const missing: string[] = [];
    if (typeof tenantId !== "string" || tenantId === "") missing.push("tenantId");
    if (typeof scope !== "string" || scope === "") missing.push("scope");
    if (typeof key !== "string" || key === "") missing.push("key");
    if (typeof status !== "string" || status === "") missing.push("status");
    if (missing.length > 0) {
      add("invalid_bundle_entry", entryId, `tool effect entry is missing ${missing.join(", ")}`);
      return;
    }
    if (status !== "completed" && status !== "unknown") {
      add(
        "invalid_bundle_entry",
        entryId,
        "tool effect fence status must be completed or unknown",
      );
      return;
    }
    const input = pick(raw, "input");
    normalized.toolEffects.push({
      tenantId: tenantId as string,
      scope: scope as string,
      key: key as string,
      status: status as string,
      input: input === undefined ? {} : input,
      output: asJson(pick(raw, "output")),
      error: asJson(pick(raw, "error")),
      attempts: asNumber(pick(raw, "attempts")),
      contract: asNullableString(pick(raw, "contract")),
      providerKey: asNullableString(pick(raw, "providerKey", "provider_key")),
      receipt: asJson(pick(raw, "receipt")),
      reconciliationState: asNullableString(pick(raw, "reconciliationState", "reconciliation_state")),
      resolutionNote: asNullableString(pick(raw, "resolutionNote", "resolution_note")),
      resolvedBy: asNullableString(pick(raw, "resolvedBy", "resolved_by")),
      resolvedAt: iso(pick(raw, "resolvedAt", "resolved_at")),
      leaseOwner: asNullableString(pick(raw, "leaseOwner", "lease_owner")),
      leaseExpiresAt: iso(pick(raw, "leaseExpiresAt", "lease_expires_at")),
      createdAt: iso(pick(raw, "createdAt", "created_at")) ?? nowIso(),
      updatedAt: iso(pick(raw, "updatedAt", "updated_at")) ?? nowIso(),
    });
  });

  idempotencyReceipts.forEach((raw, index) => {
    if (!isRecord(raw)) {
      add(
        "invalid_bundle_entry",
        `idempotencyReceipts[${index}]`,
        "idempotency receipt entry must be an object",
      );
      return;
    }
    const tenantId = pick(raw, "tenantId", "tenant_id");
    const principalId = pick(raw, "principalId", "principal_id");
    const scope = pick(raw, "scope");
    const key = pick(raw, "key");
    const requestHash = pick(raw, "requestHash", "request_hash");
    const entryId =
      typeof tenantId === "string" && typeof principalId === "string" && typeof scope === "string" && typeof key === "string"
        ? `${tenantId}:${principalId}:${scope}:${key}`
        : `idempotencyReceipts[${index}]`;
    const missing: string[] = [];
    if (typeof tenantId !== "string" || tenantId === "") missing.push("tenantId");
    if (typeof principalId !== "string" || principalId === "") missing.push("principalId");
    if (typeof scope !== "string" || scope === "") missing.push("scope");
    if (typeof key !== "string" || key === "") missing.push("key");
    if (typeof requestHash !== "string" || requestHash === "") missing.push("requestHash");
    if (missing.length > 0) {
      add(
        "invalid_bundle_entry",
        entryId,
        `idempotency receipt entry is missing ${missing.join(", ")}`,
      );
      return;
    }
    const responseBody = pick(raw, "responseBody", "response_body", "body");
    const responseStatus = pick(raw, "responseStatus", "response_status");
    normalized.idempotencyReceipts.push({
      tenantId: tenantId as string,
      principalId: principalId as string,
      scope: scope as string,
      key: key as string,
      requestHash: requestHash as string,
      responseStatus: asNumber(responseStatus, 200),
      responseBody: responseBody === undefined ? {} : responseBody,
      resourceId: asNullableString(pick(raw, "resourceId", "resource_id")),
      createdAt: iso(pick(raw, "createdAt", "created_at")) ?? nowIso(),
    });
  });

  runIdempotency.forEach((raw, index) => {
    if (!isRecord(raw)) {
      add("invalid_bundle_entry", `runIdempotency[${index}]`, "run idempotency entry must be an object");
      return;
    }
    const tenantId = pick(raw, "tenantId", "tenant_id");
    const scope = pick(raw, "scope");
    const key = pick(raw, "key");
    const runId = pick(raw, "runId", "run_id");
    const entryId =
      typeof tenantId === "string" && typeof scope === "string" && typeof key === "string"
        ? `${tenantId}:${scope}:${key}`
        : `runIdempotency[${index}]`;
    const missing: string[] = [];
    if (typeof tenantId !== "string" || tenantId === "") missing.push("tenantId");
    if (typeof scope !== "string" || scope === "") missing.push("scope");
    if (typeof key !== "string" || key === "") missing.push("key");
    if (typeof runId !== "string" || runId === "") missing.push("runId");
    if (missing.length > 0) {
      add("invalid_bundle_entry", entryId, `run idempotency entry is missing ${missing.join(", ")}`);
      return;
    }
    normalized.runIdempotency.push({
      tenantId: tenantId as string,
      scope: scope as string,
      key: key as string,
      runId: runId as string,
      createdAt: iso(pick(raw, "createdAt", "created_at")) ?? nowIso(),
    });
  });

  workflowWaitResponses.forEach((raw, index) => {
    if (!isRecord(raw)) {
      add(
        "invalid_bundle_entry",
        `workflowWaitResponses[${index}]`,
        "workflow wait response entry must be an object",
      );
      return;
    }
    const id = pick(raw, "id");
    const tenantId = pick(raw, "tenantId", "tenant_id");
    const runId = pick(raw, "runId", "run_id");
    const stepId = pick(raw, "stepId", "step_id");
    const status = pick(raw, "status");
    const outboxId = pick(raw, "outboxId", "outbox_id");
    const response = pick(raw, "response");
    const entryId = typeof id === "string" && id !== "" ? id : `workflowWaitResponses[${index}]`;
    const missing: string[] = [];
    if (typeof id !== "string" || id === "") missing.push("id");
    if (typeof tenantId !== "string" || tenantId === "") missing.push("tenantId");
    if (typeof runId !== "string" || runId === "") missing.push("runId");
    if (typeof stepId !== "string" || stepId === "") missing.push("stepId");
    if (typeof status !== "string" || status === "") missing.push("status");
    if (typeof outboxId !== "string" || outboxId === "") missing.push("outboxId");
    if (response === undefined) missing.push("response");
    if (missing.length > 0) {
      add(
        "invalid_bundle_entry",
        entryId,
        `workflow wait response entry is missing ${missing.join(", ")}`,
      );
      return;
    }
    normalized.workflowWaitResponses.push({
      id: id as string,
      tenantId: tenantId as string,
      runId: runId as string,
      waitId: asNullableString(pick(raw, "waitId", "wait_id")),
      stepId: stepId as string,
      response,
      status: status as string,
      idempotencyKey: asNullableString(pick(raw, "idempotencyKey", "idempotency_key")),
      outboxId: outboxId as string,
      createdByPrincipalId: asNullableString(pick(raw, "createdByPrincipalId", "created_by_principal_id")),
      attempts: asNumber(pick(raw, "attempts")),
      lastError: asNullableString(pick(raw, "lastError", "last_error")),
      createdAt: iso(pick(raw, "createdAt", "created_at")) ?? nowIso(),
      updatedAt: iso(pick(raw, "updatedAt", "updated_at")) ?? nowIso(),
      deliveredAt: iso(pick(raw, "deliveredAt", "delivered_at")),
    });
  });

  return { ok: violations.length === 0, violations, bundle: normalized };
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export interface ExportRestoreFencesOptions {
  tenantIds?: string[];
}

/**
 * Read the restore fence tables into a portable bundle. When `tenantIds` is
 * provided only those tenants are included (an empty array exports nothing).
 * Business payloads are included so restored workers can replay cached
 * terminal results without running side effects again: the bundle is
 * sensitive and must be handled like a backup.
 */
export async function exportRestoreFences(
  db: Database,
  options: ExportRestoreFencesOptions = {},
): Promise<RestoreFenceBundle> {
  const exportedAt = nowIso();
  const bundle: RestoreFenceBundle = {
    schemaVersion: RESTORE_FENCE_SCHEMA_VERSION,
    exportedAt,
    revocations: [],
    toolEffects: [],
    idempotencyReceipts: [],
    runIdempotency: [],
  };
  const tenantIds = options.tenantIds;
  if (tenantIds && tenantIds.length === 0) {
    bundle.workflowWaitResponses = [];
    return bundle;
  }
  const filtered = tenantIds !== undefined;
  const filterSql = filtered ? `where tenant_id = any($1::text[])` : "";
  const params: unknown[] = filtered ? [tenantIds] : [];

  const revocations = await db.query<RawRecord>(
    `select id, tenant_id, connection_kind, native_id, reason, revoked_by, created_at
     from connection_revocations
     ${filterSql}
     order by tenant_id asc, created_at asc, id asc`,
    params,
  );
  bundle.revocations = revocations.map(rowToRevocation);

  const toolEffects = await db.query<RawRecord>(
    `select *
     from tool_effects
     ${filtered ? `${filterSql} and` : "where"} status in ('completed', 'unknown')
     order by tenant_id asc, scope asc, key asc`,
    params,
  );
  bundle.toolEffects = toolEffects.map(rowToToolEffect);

  const idempotencyReceipts = await db.query<RawRecord>(
    `select tenant_id, principal_id, scope, key, request_hash, response_status,
            response_body, resource_id, created_at
     from idempotency_receipts
     ${filterSql}
     order by tenant_id asc, principal_id asc, scope asc, key asc`,
    params,
  );
  bundle.idempotencyReceipts = idempotencyReceipts.map(rowToIdempotencyReceipt);

  const runIdempotency = await db.query<RawRecord>(
    `select tenant_id, scope, key, run_id, created_at
     from run_idempotency
     ${filterSql}
     order by tenant_id asc, scope asc, key asc`,
    params,
  );
  bundle.runIdempotency = runIdempotency.map(rowToRunIdempotency);

  // workflow_wait_responses is optional on older/partial schemas and response
  // payloads are business data. Export only columns available on this schema.
  const schema = await loadSchema(db);
  const waitColumns = schema.get("workflow_wait_responses");
  if (
    waitColumns &&
    hasColumns(schema, "workflow_wait_responses", [
      "id",
      "tenant_id",
      "run_id",
      "step_id",
      "response",
      "status",
    ])
  ) {
    const wanted = [
      "id",
      "tenant_id",
      "run_id",
      "wait_id",
      "step_id",
      "response",
      "status",
      "idempotency_key",
      "outbox_id",
      "created_by_principal_id",
      "attempts",
      "last_error",
      "created_at",
      "updated_at",
      "delivered_at",
    ];
    const available = wanted.filter((column) => waitColumns.has(column));
    const selectList = available.join(", ");
    const orderBy = waitColumns.has("created_at")
      ? "order by tenant_id asc, created_at asc, id asc"
      : "order by id asc";
    const waitRows = await db.query<RawRecord>(
      `select ${selectList}
       from workflow_wait_responses
       ${filterSql}
       ${orderBy}`,
      params,
    );
    bundle.workflowWaitResponses = waitRows.map(rowToWaitResponse);
  }

  return bundle;
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

function zeroCounts(): RestoreFenceApplyCounts {
  return {
    inserted: 0,
    updated: 0,
    skipped: 0,
    revocations: 0,
    toolEffects: 0,
    idempotencyReceipts: 0,
    runIdempotency: 0,
    workflowWaitResponses: 0,
  };
}

function applyResult(
  ok: boolean,
  dryRun: boolean,
  violations: RestoreFenceViolation[],
  counts: RestoreFenceApplyCounts,
): RestoreFenceApplyResult {
  return {
    ok,
    dryRun,
    violations,
    counts,
    inserted: counts.inserted,
    updated: counts.updated,
    skipped: counts.skipped,
    revocations: counts.revocations,
    toolEffects: counts.toolEffects,
    idempotencyReceipts: counts.idempotencyReceipts,
    runIdempotency: counts.runIdempotency,
    workflowWaitResponses: counts.workflowWaitResponses,
  };
}

class DryRunRollback extends Error {
  constructor() {
    super("restore fence dry run rollback");
  }
}

const TERMINAL_TOOL_EFFECT_STATUSES = new Set(["completed", "unknown"]);
const TERMINAL_WAIT_RESPONSE_STATUSES = new Set(["delivered", "stale", "failed"]);

async function applyFences(
  client: PoolClient,
  bundle: NormalizedBundle,
  counts: RestoreFenceApplyCounts,
): Promise<void> {
  counts.revocations = bundle.revocations.length;
  counts.toolEffects = bundle.toolEffects.length;
  counts.idempotencyReceipts = bundle.idempotencyReceipts.length;
  counts.runIdempotency = bundle.runIdempotency.length;
  counts.workflowWaitResponses = bundle.workflowWaitResponses.length;

  // 1. Revocation tombstones are immutable: insert missing, keep target.
  for (const revocation of bundle.revocations) {
    const result = await client.query(
      `insert into connection_revocations(
         id, tenant_id, connection_kind, native_id, reason, revoked_by, created_at
       ) values ($1, $2, $3, $4, $5, $6, $7::timestamptz)
       on conflict (id) do nothing`,
      [
        revocation.id,
        revocation.tenantId,
        revocation.connectionKind,
        revocation.nativeId,
        revocation.reason,
        revocation.revokedBy,
        revocation.createdAt,
      ],
    );
    if ((result.rowCount ?? 0) > 0) counts.inserted += 1;
    else counts.skipped += 1;
  }

  // 2. Tool effect terminal fences. Never downgrade an existing
  //    completed/unknown effect; upgrade missing/failed/in_progress targets.
  for (const effect of bundle.toolEffects) {
    if (!TERMINAL_TOOL_EFFECT_STATUSES.has(effect.status)) {
      counts.skipped += 1;
      continue;
    }
    const existing = await client.query<{
      status: string;
      input: unknown;
    }>(
      `select status, input from tool_effects
       where tenant_id = $1 and scope = $2 and key = $3
       for update`,
      [effect.tenantId, effect.scope, effect.key],
    );
    const target = existing.rows[0];
    if (!target) {
      await client.query(
        `insert into tool_effects(
           tenant_id, scope, key, status, input, output, error, lease_owner,
           lease_expires_at, attempts, created_at, updated_at, contract,
           provider_key, receipt, reconciliation_state, resolution_note,
           resolved_by, resolved_at
         ) values (
           $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8,
           $9::timestamptz, $10, $11::timestamptz, $12::timestamptz, $13,
           $14, $15::jsonb, $16, $17, $18, $19::timestamptz
         )`,
        [
          effect.tenantId,
          effect.scope,
          effect.key,
          effect.status,
          jsonNonNullParam(effect.input),
          jsonParam(effect.output),
          jsonParam(effect.error),
          effect.leaseOwner,
          effect.leaseExpiresAt,
          effect.attempts,
          effect.createdAt,
          effect.updatedAt,
          effect.contract,
          effect.providerKey,
          jsonParam(effect.receipt),
          effect.reconciliationState,
          effect.resolutionNote,
          effect.resolvedBy,
          effect.resolvedAt,
        ],
      );
      counts.inserted += 1;
      continue;
    }
    if (TERMINAL_TOOL_EFFECT_STATUSES.has(target.status)) {
      counts.skipped += 1;
      continue;
    }
    await client.query(
      `update tool_effects
       set status = $4,
           input = $5::jsonb,
           output = $6::jsonb,
           error = $7::jsonb,
           lease_owner = $8,
           lease_expires_at = $9::timestamptz,
           attempts = $10,
           created_at = $11::timestamptz,
           updated_at = $12::timestamptz,
           contract = $13,
           provider_key = $14,
           receipt = $15::jsonb,
           reconciliation_state = $16,
           resolution_note = $17,
           resolved_by = $18,
           resolved_at = $19::timestamptz
       where tenant_id = $1 and scope = $2 and key = $3`,
      [
        effect.tenantId,
        effect.scope,
        effect.key,
        effect.status,
        jsonNonNullParam(effect.input),
        jsonParam(effect.output),
        jsonParam(effect.error),
        effect.leaseOwner,
        effect.leaseExpiresAt,
        effect.attempts,
        effect.createdAt,
        effect.updatedAt,
        effect.contract,
        effect.providerKey,
        jsonParam(effect.receipt),
        effect.reconciliationState,
        effect.resolutionNote,
        effect.resolvedBy,
        effect.resolvedAt,
      ],
    );
    counts.updated += 1;
  }

  // 3. Public API idempotency receipts: preserve target on conflict.
  for (const receipt of bundle.idempotencyReceipts) {
    const result = await client.query(
      `insert into idempotency_receipts(
         tenant_id, principal_id, scope, key, request_hash, response_status,
         response_body, resource_id, created_at
       ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::timestamptz)
       on conflict (tenant_id, principal_id, scope, key) do nothing`,
      [
        receipt.tenantId,
        receipt.principalId,
        receipt.scope,
        receipt.key,
        receipt.requestHash,
        receipt.responseStatus,
        jsonNonNullParam(receipt.responseBody),
        receipt.resourceId,
        receipt.createdAt,
      ],
    );
    if ((result.rowCount ?? 0) > 0) counts.inserted += 1;
    else counts.skipped += 1;
  }

  // 4. Run admission idempotency: preserve target on conflict.
  for (const entry of bundle.runIdempotency) {
    const result = await client.query(
      `insert into run_idempotency(tenant_id, scope, key, run_id, created_at)
       values ($1, $2, $3, $4, $5::timestamptz)
       on conflict (tenant_id, scope, key) do nothing`,
      [entry.tenantId, entry.scope, entry.key, entry.runId, entry.createdAt],
    );
    if ((result.rowCount ?? 0) > 0) counts.inserted += 1;
    else counts.skipped += 1;
  }

  // 5. Workflow wait response fences: terminal responses cannot be downgraded
  //    back to pending, and missing fences are inserted.
  for (const response of bundle.workflowWaitResponses) {
    const byId = await client.query<{
      id: string;
      status: string;
    }>(
      `select id, status from workflow_wait_responses where id = $1 for update`,
      [response.id],
    );
    let target = byId.rows[0];
    if (!target && response.idempotencyKey) {
      const byKey = await client.query<{ id: string; status: string }>(
        `select id, status from workflow_wait_responses
         where tenant_id = $1 and run_id = $2 and idempotency_key = $3
         for update`,
        [response.tenantId, response.runId, response.idempotencyKey],
      );
      target = byKey.rows[0];
    }
    if (!target) {
      const inserted = await client.query(
        `insert into workflow_wait_responses(
           id, tenant_id, run_id, wait_id, step_id, response, status,
           idempotency_key, outbox_id, created_by_principal_id, attempts,
           last_error, created_at, updated_at, delivered_at
         ) values (
           $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12,
           $13::timestamptz, $14::timestamptz, $15::timestamptz
         ) on conflict (id) do nothing`,
        [
          response.id,
          response.tenantId,
          response.runId,
          response.waitId,
          response.stepId,
          jsonNonNullParam(response.response),
          response.status,
          response.idempotencyKey,
          response.outboxId,
          response.createdByPrincipalId,
          response.attempts,
          response.lastError,
          response.createdAt,
          response.updatedAt,
          response.deliveredAt,
        ],
      );
      if ((inserted.rowCount ?? 0) > 0) counts.inserted += 1;
      else counts.skipped += 1;
      continue;
    }
    if (
      target.status === "pending" &&
      TERMINAL_WAIT_RESPONSE_STATUSES.has(response.status)
    ) {
      await client.query(
        `update workflow_wait_responses
         set wait_id = $2,
             step_id = $3,
             response = $4::jsonb,
             status = $5,
             idempotency_key = $6,
             outbox_id = $7,
             created_by_principal_id = $8,
             attempts = $9,
             last_error = $10,
             created_at = $11::timestamptz,
             updated_at = $12::timestamptz,
             delivered_at = $13::timestamptz
         where id = $1`,
        [
          target.id,
          response.waitId,
          response.stepId,
          jsonNonNullParam(response.response),
          response.status,
          response.idempotencyKey,
          response.outboxId,
          response.createdByPrincipalId,
          response.attempts,
          response.lastError,
          response.createdAt,
          response.updatedAt,
          response.deliveredAt,
        ],
      );
      counts.updated += 1;
    } else {
      counts.skipped += 1;
    }
  }
}

/**
 * Merge a restore fence bundle into the target database transactionally.
 *
 * All schema and tenant validation happens before the first write. Unknown
 * tenants or malformed bundles fail with violations and apply nothing. With
 * `dryRun: true` the merge executes inside a transaction that is rolled back,
 * returning the counts that would have been applied.
 */
export async function applyRestoreFences(
  db: Database,
  input: RestoreFenceBundle,
  options: { dryRun?: boolean } = {},
): Promise<RestoreFenceApplyResult> {
  const dryRun = options.dryRun === true;
  const validation = normalizeBundle(input);
  if (!validation.ok) {
    return applyResult(false, dryRun, validation.violations, zeroCounts());
  }
  const bundle = validation.bundle;

  const tenantIds = new Set<string>();
  for (const entry of bundle.revocations) tenantIds.add(entry.tenantId);
  for (const entry of bundle.toolEffects) tenantIds.add(entry.tenantId);
  for (const entry of bundle.idempotencyReceipts) tenantIds.add(entry.tenantId);
  for (const entry of bundle.runIdempotency) tenantIds.add(entry.tenantId);
  for (const entry of bundle.workflowWaitResponses) tenantIds.add(entry.tenantId);

  if (tenantIds.size > 0) {
    const ids = [...tenantIds].sort();
    const rows = await db.query<{ id: string }>(
      `select id from tenants where id = any($1::text[])`,
      [ids],
    );
    const existing = new Set(rows.map((row) => row.id));
    const missing = ids.filter((id) => !existing.has(id));
    if (missing.length > 0) {
      return applyResult(
        false,
        dryRun,
        missing.map((id) => ({
          kind: "unknown_tenant",
          id,
          message: "bundle references a tenant that does not exist in the target database",
        })),
        zeroCounts(),
      );
    }
  }

  const counts = zeroCounts();
  let rollback = false;
  try {
    await db.tx(async (client) => {
      await applyFences(client, bundle, counts);
      if (dryRun) {
        rollback = true;
        throw new DryRunRollback();
      }
    });
  } catch (error) {
    if (dryRun && rollback && error instanceof DryRunRollback) {
      return applyResult(true, true, [], counts);
    }
    throw error;
  }
  return applyResult(true, dryRun, [], counts);
}

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

/**
 * Verify that every fence in the bundle is present on the target with the
 * expected terminal state. Violations contain safe identifiers and field-level
 * messages only; payloads are never echoed into violations.
 */
export async function verifyRestoreFences(
  db: Database,
  input: RestoreFenceBundle,
): Promise<RestoreFenceVerifyResult> {
  const validation = normalizeBundle(input);
  if (!validation.ok) {
    return { ok: false, violations: validation.violations };
  }
  const bundle = validation.bundle;
  const violations: RestoreFenceViolation[] = [];
  const add = (kind: string, id: string, message: string) => {
    violations.push({ kind, id, message });
  };

  for (const revocation of bundle.revocations) {
    const row = await db.one<{
      id: string;
      tenant_id: string;
      connection_kind: string;
      native_id: string;
    }>(
      `select id, tenant_id, connection_kind, native_id
       from connection_revocations where id = $1`,
      [revocation.id],
    );
    if (!row) {
      add(
        "missing_revocation",
        revocation.id,
        "revocation tombstone is missing from the restored target",
      );
      continue;
    }
    if (
      row.tenant_id !== revocation.tenantId ||
      row.connection_kind !== revocation.connectionKind ||
      row.native_id !== revocation.nativeId
    ) {
      add(
        "revocation_mismatch",
        revocation.id,
        "revocation tombstone identity does not match the bundle",
      );
    }
  }

  for (const effect of bundle.toolEffects) {
    const id = `${effect.tenantId}:${effect.scope}:${effect.key}`;
    const row = await db.one<{
      status: string;
      provider_key: string | null;
      receipt: unknown;
      output: unknown;
    }>(
      `select status, provider_key, receipt, output
       from tool_effects
       where tenant_id = $1 and scope = $2 and key = $3`,
      [effect.tenantId, effect.scope, effect.key],
    );
    if (!row) {
      add("missing_tool_effect", id, "terminal tool effect is missing from the restored target");
      continue;
    }
    if (row.status !== effect.status) {
      add("tool_effect_status_mismatch", id, "tool effect status does not match the bundle");
    }
    if ((row.provider_key ?? null) !== (effect.providerKey ?? null)) {
      add("tool_effect_provider_key_mismatch", id, "tool effect provider key does not match the bundle");
    }
    if (!jsonEqual(row.receipt ?? null, effect.receipt ?? null)) {
      add("tool_effect_receipt_mismatch", id, "tool effect receipt does not match the bundle");
    }
    if (!jsonEqual(row.output ?? null, effect.output ?? null)) {
      add("tool_effect_output_mismatch", id, "tool effect output does not match the bundle");
    }
  }

  for (const receipt of bundle.idempotencyReceipts) {
    const id = `${receipt.tenantId}:${receipt.principalId}:${receipt.scope}:${receipt.key}`;
    const row = await db.one<{
      request_hash: string;
      resource_id: string | null;
      response_body: unknown;
    }>(
      `select request_hash, resource_id, response_body
       from idempotency_receipts
       where tenant_id = $1 and principal_id = $2 and scope = $3 and key = $4`,
      [receipt.tenantId, receipt.principalId, receipt.scope, receipt.key],
    );
    if (!row) {
      add("missing_idempotency_receipt", id, "idempotency receipt is missing from the restored target");
      continue;
    }
    if (row.request_hash !== receipt.requestHash) {
      add("idempotency_receipt_hash_mismatch", id, "idempotency receipt request hash does not match the bundle");
    }
    if ((row.resource_id ?? null) !== (receipt.resourceId ?? null)) {
      add("idempotency_receipt_resource_mismatch", id, "idempotency receipt resource does not match the bundle");
    }
    if (!jsonEqual(row.response_body ?? null, receipt.responseBody ?? null)) {
      add("idempotency_receipt_body_mismatch", id, "idempotency receipt response body does not match the bundle");
    }
  }

  for (const entry of bundle.runIdempotency) {
    const id = `${entry.tenantId}:${entry.scope}:${entry.key}`;
    const row = await db.one<{ run_id: string }>(
      `select run_id from run_idempotency
       where tenant_id = $1 and scope = $2 and key = $3`,
      [entry.tenantId, entry.scope, entry.key],
    );
    if (!row) {
      add("missing_run_idempotency", id, "run idempotency key is missing from the restored target");
      continue;
    }
    if (row.run_id !== entry.runId) {
      add("run_idempotency_mismatch", id, "run idempotency target run does not match the bundle");
    }
  }

  const schema = await loadSchema(db);
  const waitTableAvailable = hasColumns(schema, "workflow_wait_responses", [
    "id",
    "tenant_id",
    "run_id",
    "step_id",
    "response",
    "status",
    "idempotency_key",
  ]);
  for (const response of bundle.workflowWaitResponses) {
    if (!waitTableAvailable) {
      add(
        "missing_workflow_wait_responses_table",
        response.id,
        "workflow_wait_responses table is missing from the restored target",
      );
      continue;
    }
    const byId = await db.one<{
      id: string;
      tenant_id: string;
      run_id: string;
      response: unknown;
      status: string;
      idempotency_key: string | null;
    }>(
      `select id, tenant_id, run_id, response, status, idempotency_key
       from workflow_wait_responses where id = $1`,
      [response.id],
    );
    let row = byId;
    if (!row && response.idempotencyKey) {
      row = await db.one(
        `select id, tenant_id, run_id, response, status, idempotency_key
         from workflow_wait_responses
         where tenant_id = $1 and run_id = $2 and idempotency_key = $3`,
        [response.tenantId, response.runId, response.idempotencyKey],
      );
    }
    if (!row) {
      add(
        "missing_wait_response",
        response.id,
        "workflow wait response fence is missing from the restored target",
      );
      continue;
    }
    if (row.tenant_id !== response.tenantId || row.run_id !== response.runId) {
      add("wait_response_mismatch", response.id, "workflow wait response run does not match the bundle");
    }
    if (!jsonEqual(row.response ?? null, response.response ?? null)) {
      add("wait_response_payload_mismatch", response.id, "workflow wait response payload does not match the bundle");
    }
    if (row.status !== response.status) {
      add("wait_response_status_mismatch", response.id, "workflow wait response status does not match the bundle");
    }
    if ((row.idempotency_key ?? null) !== (response.idempotencyKey ?? null)) {
      add(
        "wait_response_idempotency_key_mismatch",
        response.id,
        "workflow wait response idempotency key does not match the bundle",
      );
    }
  }

  return { ok: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// Revocation checks
// ---------------------------------------------------------------------------

/**
 * Check whether a connection identity has a revocation tombstone.
 *
 * When `credentialUpdatedAt` is supplied, a credential saved at or after the
 * tombstone is considered explicitly re-authorised (allowed); a credential
 * older than the newest tombstone that matches it is revoked. Equal
 * timestamps count as revoked so a tombstone always wins a tie. Without a
 * timestamp any tombstone revokes the identity.
 */
export async function isConnectionRevoked(
  db: Database,
  input: {
    tenantId: string;
    connectionKind: string;
    nativeId: string;
    credentialUpdatedAt?: string | Date | null;
  },
): Promise<boolean> {
  const rows = await db.query<{ created_at: Date | string }>(
    `select created_at from connection_revocations
     where tenant_id = $1 and connection_kind = $2 and native_id = $3
     order by created_at desc`,
    [input.tenantId, input.connectionKind, input.nativeId],
  );
  if (rows.length === 0) return false;
  if (input.credentialUpdatedAt === undefined || input.credentialUpdatedAt === null) return true;
  const updatedAt =
    input.credentialUpdatedAt instanceof Date
      ? input.credentialUpdatedAt.getTime()
      : Date.parse(input.credentialUpdatedAt);
  if (Number.isNaN(updatedAt)) return true;
  return rows.some((row) => {
    const createdAt = row.created_at instanceof Date ? row.created_at.getTime() : Date.parse(row.created_at);
    if (Number.isNaN(createdAt)) return true;
    return createdAt >= updatedAt;
  });
}

// ---------------------------------------------------------------------------
// Restored state validation
// ---------------------------------------------------------------------------

const SCOPED_RESOURCE_TABLES = [
  "agents",
  "deployments",
  "tools",
  "knowledge_bases",
  "mcp_connections",
  "sessions",
  "runs",
] as const;

type ScopedResourceTable = (typeof SCOPED_RESOURCE_TABLES)[number];

/**
 * Inspect a restored target for unsafe or inconsistent state. Optional tables
 * and columns are checked via schema introspection so older or partially
 * migrated databases do not break validation.
 */
export async function validateRestoredState(
  db: Database,
  options: { tenantId?: string } = {},
): Promise<RestoreValidationReport> {
  const tenantId = options.tenantId ?? null;
  const params = [tenantId];
  const schema = await loadSchema(db);

  // -------------------------------------------------------------------------
  // Scope backfill
  // -------------------------------------------------------------------------
  const scopeIssues: RestoreFenceViolation[] = [];
  const missingDefaultProjects = await safeQuery<{ id: string }>(
    db,
    `select t.id
     from tenants t
     where ($1::text is null or t.id = $1)
       and not exists (
         select 1 from projects p where p.tenant_id = t.id and p.is_default
       )
     order by t.id`,
    params,
  );
  for (const row of missingDefaultProjects) {
    scopeIssues.push({
      kind: "missing_default_project",
      id: row.id,
      message: "tenant has no default project",
    });
  }

  const missingDefaultEnvironments = await safeQuery<{ tenant_id: string; project_id: string }>(
    db,
    `select t.id as tenant_id, p.id as project_id
     from tenants t
     join projects p on p.tenant_id = t.id and p.is_default
     left join environments e on e.project_id = p.id and e.is_default
     where ($1::text is null or t.id = $1) and e.id is null
     order by t.id`,
    params,
  );
  for (const row of missingDefaultEnvironments) {
    scopeIssues.push({
      kind: "missing_default_environment",
      id: row.tenant_id,
      message: "tenant default project has no default environment",
    });
  }

  const unscoped = {
    agents: 0,
    deployments: 0,
    tools: 0,
    knowledge_bases: 0,
    mcp_connections: 0,
    sessions: 0,
    runs: 0,
  } satisfies Record<ScopedResourceTable, number>;
  for (const table of SCOPED_RESOURCE_TABLES) {
    if (!hasColumns(schema, table, ["project_id", "environment_id", "tenant_id"])) continue;
    const rows = await safeQuery<{ count: number }>(
      db,
      `select count(*)::int as count
       from ${table}
       where (project_id is null or environment_id is null)
         and ($1::text is null or tenant_id = $1)`,
      params,
    );
    const count = Number(rows[0]?.count ?? 0);
    unscoped[table] = count;
    if (count > 0) {
      scopeIssues.push({
        kind: "unscoped_resources",
        id: table,
        message: `${count} ${table} row(s) are missing project or environment scope`,
      });
    }
  }

  const mismatchRows = await safeQuery<{
    id: number | string;
    resource_type: string;
    resource_id: string;
    reason: string;
  }>(
    db,
    `select id, resource_type, resource_id, reason
     from scope_backfill_mismatches
     where ($1::text is null or tenant_id = $1)
     order by id asc`,
    params,
  );
  for (const row of mismatchRows) {
    scopeIssues.push({
      kind: "scope_backfill_mismatch",
      id: String(row.resource_id),
      message: `unresolved scope backfill mismatch for ${row.resource_type}: ${row.reason}`,
    });
  }

  const checkpointRows = await safeQuery<{
    name: string;
    processed: number;
    defaults_created: number;
    resources_updated: number;
    mismatches: unknown;
    completed_at: Date | string | null;
    updated_at: Date | string | null;
  }>(
    db,
    `select name, processed, defaults_created, resources_updated, mismatches,
            completed_at, updated_at
     from scope_backfill_checkpoints
     order by name asc`,
  );
  const checkpoints = checkpointRows.map((row) => {
    const completed = row.completed_at !== null && row.completed_at !== undefined;
    const mismatches = Array.isArray(row.mismatches) ? row.mismatches.length : 0;
    if (!completed) {
      scopeIssues.push({
        kind: "scope_backfill_incomplete",
        id: row.name,
        message: "scope backfill checkpoint has not completed",
      });
    }
    return {
      name: row.name,
      completed,
      processed: Number(row.processed ?? 0),
      resourcesUpdated: Number(row.resources_updated ?? 0),
      defaultsCreated: Number(row.defaults_created ?? 0),
      mismatches,
      updatedAt: iso(row.updated_at),
    };
  });

  // -------------------------------------------------------------------------
  // Binding snapshots / deployment pointers / workflow digests
  // -------------------------------------------------------------------------
  const bindingIssues: RestoreFenceViolation[] = [];

  const inspectBindingTable = async (
    table: "release_evidence" | "evaluation_runs",
  ): Promise<{
    total: number;
    withSnapshot: number;
    missingSnapshot: number;
    missingFingerprint: number;
    invalidIds: string[];
  }> => {
    const summary = {
      total: 0,
      withSnapshot: 0,
      missingSnapshot: 0,
      missingFingerprint: 0,
      invalidIds: [] as string[],
    };
    if (!hasColumns(schema, table, ["id", "tenant_id", "binding_snapshot"])) return summary;
    const rows = await safeQuery<{ id: string; binding_snapshot: unknown }>(
      db,
      `select id, binding_snapshot
       from ${table}
       where ($1::text is null or tenant_id = $1)
       order by id asc`,
      params,
    );
    for (const row of rows) {
      summary.total += 1;
      const snapshot = isRecord(row.binding_snapshot) ? row.binding_snapshot : undefined;
      const hasSnapshot = snapshot !== undefined && Object.keys(snapshot).length > 0;
      const fingerprint =
        snapshot && typeof snapshot.fingerprint === "string" ? snapshot.fingerprint.trim() : "";
      let invalid = false;
      if (!hasSnapshot) {
        summary.missingSnapshot += 1;
        invalid = true;
      } else {
        summary.withSnapshot += 1;
      }
      if (fingerprint === "") {
        summary.missingFingerprint += 1;
        invalid = true;
      }
      if (invalid) {
        summary.invalidIds.push(row.id);
        bindingIssues.push({
          kind: "invalid_binding_snapshot",
          id: row.id,
          message: `${table} row is missing a non-empty binding_snapshot fingerprint`,
        });
      }
    }
    return summary;
  };

  const releaseEvidence = await inspectBindingTable("release_evidence");
  const evaluationRuns = await inspectBindingTable("evaluation_runs");

  const environmentPointers = {
    missingDeployment: 0,
    deploymentMismatch: 0,
    invalidIds: [] as string[],
  };
  if (
    hasColumns(schema, "environment_pointers", ["id", "tenant_id", "agent_id", "deployment_id"]) &&
    hasColumns(schema, "deployments", ["id", "tenant_id", "agent_id"])
  ) {
    const rows = await safeQuery<{
      id: string;
      missing_deployment: boolean;
      deployment_mismatch: boolean;
    }>(
      db,
      `select p.id,
              (d.id is null) as missing_deployment,
              (d.id is not null and d.agent_id <> p.agent_id) as deployment_mismatch
       from environment_pointers p
       left join deployments d
         on d.id = p.deployment_id and d.tenant_id = p.tenant_id
       where ($1::text is null or p.tenant_id = $1)
         and (d.id is null or d.agent_id <> p.agent_id)
       order by p.id asc`,
      params,
    );
    for (const row of rows) {
      environmentPointers.invalidIds.push(row.id);
      if (row.missing_deployment) {
        environmentPointers.missingDeployment += 1;
        bindingIssues.push({
          kind: "environment_pointer_missing_deployment",
          id: row.id,
          message: "environment pointer references a missing deployment",
        });
      }
      if (row.deployment_mismatch) {
        environmentPointers.deploymentMismatch += 1;
        bindingIssues.push({
          kind: "environment_pointer_deployment_mismatch",
          id: row.id,
          message: "environment pointer deployment belongs to a different agent",
        });
      }
    }
  }

  let deploymentHistoryOrphans = 0;
  if (
    hasColumns(schema, "deployment_history", ["id", "tenant_id", "agent_id", "deployment_id"]) &&
    hasColumns(schema, "deployments", ["id", "tenant_id"]) &&
    hasColumns(schema, "agents", ["id", "tenant_id"])
  ) {
    const hasPrevious = hasColumns(schema, "deployment_history", ["previous_deployment_id"]);
    const previousSelect = hasPrevious
      ? `(h.previous_deployment_id is not null and pd.id is null)`
      : `false`;
    const previousJoin = hasPrevious
      ? `left join deployments pd
           on pd.id = h.previous_deployment_id and pd.tenant_id = h.tenant_id`
      : "";
    const rows = await safeQuery<{ id: string }>(
      db,
      `select h.id
       from deployment_history h
       left join deployments d on d.id = h.deployment_id and d.tenant_id = h.tenant_id
       left join agents a on a.id = h.agent_id and a.tenant_id = h.tenant_id
       ${previousJoin}
       where ($1::text is null or h.tenant_id = $1)
         and (d.id is null or a.id is null or ${previousSelect})
       order by h.id asc`,
      params,
    );
    deploymentHistoryOrphans = rows.length;
    for (const row of rows) {
      bindingIssues.push({
        kind: "deployment_history_orphan",
        id: row.id,
        message: "deployment history row references a missing agent or deployment",
      });
    }
  }

  let workflowDigestMismatches = 0;
  if (
    hasColumns(schema, "workflow_runs", [
      "id",
      "tenant_id",
      "workflow_id",
      "workflow_revision",
      "workflow_digest",
    ]) &&
    hasColumns(schema, "workflow_revisions", ["id", "tenant_id", "workflow_id", "revision", "digest"])
  ) {
    const rows = await safeQuery<{
      id: string;
      revision_missing: boolean;
    }>(
      db,
      `select r.id, (w.id is null) as revision_missing
       from workflow_runs r
       left join workflow_revisions w
         on w.workflow_id = r.workflow_id
        and w.revision = r.workflow_revision
        and w.tenant_id = r.tenant_id
       where ($1::text is null or r.tenant_id = $1)
         and (w.id is null or w.digest <> r.workflow_digest)
       order by r.id asc`,
      params,
    );
    workflowDigestMismatches = rows.length;
    for (const row of rows) {
      bindingIssues.push({
        kind: "workflow_digest_mismatch",
        id: row.id,
        message: row.revision_missing
          ? "workflow run pins a missing workflow revision"
          : "workflow run digest does not match its pinned workflow revision",
      });
    }
  }

  // -------------------------------------------------------------------------
  // Outstanding waits / approvals / wait responses
  // -------------------------------------------------------------------------
  const waitIssues: RestoreFenceViolation[] = [];
  const pending = {
    workflowRunWaits: 0,
    workflowActionApprovals: 0,
    approvalRequests: 0,
    interactionRequests: 0,
  };
  const orphans = {
    workflowRunWaits: 0,
    workflowActionApprovals: 0,
    approvalRequests: 0,
    interactionRequests: 0,
  };

  if (hasColumns(schema, "workflow_run_waits", ["id", "tenant_id", "run_id", "status"])) {
    const rows = await safeQuery<{ count: number }>(
      db,
      `select count(*)::int as count from workflow_run_waits
       where status = 'pending' and ($1::text is null or tenant_id = $1)`,
      params,
    );
    pending.workflowRunWaits = Number(rows[0]?.count ?? 0);
    if (hasColumns(schema, "workflow_runs", ["id", "tenant_id"])) {
      const orphanRows = await safeQuery<{ id: string; tenant_id: string }>(
        db,
        `select w.id, w.tenant_id
         from workflow_run_waits w
         left join workflow_runs r on r.id = w.run_id and r.tenant_id = w.tenant_id
         where w.status = 'pending'
           and ($1::text is null or w.tenant_id = $1)
           and r.id is null
         order by w.id asc`,
        params,
      );
      orphans.workflowRunWaits = orphanRows.length;
      for (const row of orphanRows) {
        waitIssues.push({
          kind: "orphan_workflow_run_wait",
          id: row.id,
          message: "pending workflow wait references a missing workflow run",
        });
      }
    }
  }

  if (
    hasColumns(schema, "workflow_action_approvals", [
      "id",
      "tenant_id",
      "run_id",
      "status",
    ])
  ) {
    const rows = await safeQuery<{ count: number }>(
      db,
      `select count(*)::int as count from workflow_action_approvals
       where status = 'pending' and ($1::text is null or tenant_id = $1)`,
      params,
    );
    pending.workflowActionApprovals = Number(rows[0]?.count ?? 0);
    if (
      hasColumns(schema, "workflow_runs", ["id", "tenant_id"]) &&
      hasColumns(schema, "workflow_run_waits", ["id", "tenant_id", "run_id"])
    ) {
      const hasWaitId = hasColumns(schema, "workflow_action_approvals", ["wait_id"]);
      const waitJoin = hasWaitId
        ? `left join workflow_run_waits w
             on w.id = a.wait_id and w.tenant_id = a.tenant_id and w.run_id = a.run_id`
        : "";
      const waitOrphan = hasWaitId
        ? `(a.wait_id is not null and w.id is null)`
        : `false`;
      const orphanRows = await safeQuery<{ id: string }>(
        db,
        `select a.id
         from workflow_action_approvals a
         left join workflow_runs r on r.id = a.run_id and r.tenant_id = a.tenant_id
         ${waitJoin}
         where a.status = 'pending'
           and ($1::text is null or a.tenant_id = $1)
           and (r.id is null or ${waitOrphan})
         order by a.id asc`,
        params,
      );
      orphans.workflowActionApprovals = orphanRows.length;
      for (const row of orphanRows) {
        waitIssues.push({
          kind: "orphan_workflow_action_approval",
          id: row.id,
          message: "pending workflow action approval references a missing run or wait",
        });
      }
    }
  }

  if (hasColumns(schema, "approval_requests", ["id", "tenant_id", "run_id", "status"])) {
    const rows = await safeQuery<{ count: number }>(
      db,
      `select count(*)::int as count from approval_requests
       where status = 'pending' and ($1::text is null or tenant_id = $1)`,
      params,
    );
    pending.approvalRequests = Number(rows[0]?.count ?? 0);
    if (hasColumns(schema, "runs", ["id", "tenant_id"])) {
      const orphanRows = await safeQuery<{ id: string }>(
        db,
        `select ar.id
         from approval_requests ar
         left join runs r on r.id = ar.run_id and r.tenant_id = ar.tenant_id
         where ar.status = 'pending'
           and ($1::text is null or ar.tenant_id = $1)
           and r.id is null
         order by ar.id asc`,
        params,
      );
      orphans.approvalRequests = orphanRows.length;
      for (const row of orphanRows) {
        waitIssues.push({
          kind: "orphan_approval_request",
          id: row.id,
          message: "pending approval request references a missing run",
        });
      }
    }
  }

  if (hasColumns(schema, "interaction_requests", ["id", "tenant_id", "status"])) {
    const rows = await safeQuery<{ count: number }>(
      db,
      `select count(*)::int as count from interaction_requests
       where status = 'pending' and ($1::text is null or tenant_id = $1)`,
      params,
    );
    pending.interactionRequests = Number(rows[0]?.count ?? 0);
    if (hasColumns(schema, "runs", ["id", "tenant_id"])) {
      const hasRunId = hasColumns(schema, "interaction_requests", ["run_id"]);
      const hasSessionId = hasColumns(schema, "interaction_requests", ["session_id"]);
      const sessionJoin =
        hasSessionId && hasColumns(schema, "sessions", ["session_id", "tenant_id"])
          ? `left join sessions s on s.session_id = ir.session_id and s.tenant_id = ir.tenant_id`
          : "";
      const orphanClauses: string[] = [];
      if (hasRunId) orphanClauses.push(`(ir.run_id is not null and r.id is null)`);
      if (hasSessionId && sessionJoin) orphanClauses.push(`(ir.session_id is not null and s.session_id is null)`);
      if (orphanClauses.length > 0) {
        const orphanRows = await safeQuery<{ id: string }>(
          db,
          `select ir.id
           from interaction_requests ir
           left join runs r on r.id = ir.run_id and r.tenant_id = ir.tenant_id
           ${sessionJoin}
           where ir.status = 'pending'
             and ($1::text is null or ir.tenant_id = $1)
             and (${orphanClauses.join(" or ")})
           order by ir.id asc`,
          params,
        );
        orphans.interactionRequests = orphanRows.length;
        for (const row of orphanRows) {
          waitIssues.push({
            kind: "orphan_interaction_request",
            id: row.id,
            message: "pending interaction request references a missing run or session",
          });
        }
      }
    }
  }

  let workflowRunsWaitingMissingCurrentWait = 0;
  if (
    hasColumns(schema, "workflow_runs", ["id", "tenant_id", "status", "current_wait_id"]) &&
    hasColumns(schema, "workflow_run_waits", ["id", "tenant_id", "run_id"])
  ) {
    const rows = await safeQuery<{ id: string }>(
      db,
      `select r.id
       from workflow_runs r
       left join workflow_run_waits w
         on w.id = r.current_wait_id and w.run_id = r.id and w.tenant_id = r.tenant_id
       where r.status = 'waiting'
         and ($1::text is null or r.tenant_id = $1)
         and (r.current_wait_id is null or w.id is null)
       order by r.id asc`,
      params,
    );
    workflowRunsWaitingMissingCurrentWait = rows.length;
    for (const row of rows) {
      waitIssues.push({
        kind: "workflow_run_waiting_missing_current_wait",
        id: row.id,
        message: "waiting workflow run has no matching current wait",
      });
    }
  }

  let pendingWaitResponses = 0;
  let inconsistentWaitResponses = 0;
  if (
    hasColumns(schema, "workflow_wait_responses", [
      "id",
      "tenant_id",
      "run_id",
      "step_id",
      "status",
      "outbox_id",
    ]) &&
    hasColumns(schema, "workflow_runs", ["id", "tenant_id", "status"]) &&
    hasColumns(schema, "workflow_outbox", ["id", "tenant_id", "status"]) &&
    hasColumns(schema, "workflow_run_waits", ["id", "tenant_id", "run_id", "step_id", "status"])
  ) {
    const hasWaitId = hasColumns(schema, "workflow_wait_responses", ["wait_id"]);
    const rows = await safeQuery<{
      id: string;
      tenant_id: string;
      run_id: string;
      wait_id: string | null;
      step_id: string;
      outbox_id: string;
      run_found: string | null;
      run_status: string | null;
      outbox_found: string | null;
      outbox_status: string | null;
      wait_found: string | null;
      wait_run_id: string | null;
      wait_step_id: string | null;
      wait_status: string | null;
    }>(
      db,
      `select resp.id, resp.tenant_id, resp.run_id,
              ${hasWaitId ? "resp.wait_id" : "null::text as wait_id"},
              resp.step_id, resp.outbox_id,
              r.id as run_found, r.status as run_status,
              o.id as outbox_found, o.status as outbox_status,
              w.id as wait_found, w.run_id as wait_run_id,
              w.step_id as wait_step_id, w.status as wait_status
       from workflow_wait_responses resp
       left join workflow_runs r on r.id = resp.run_id and r.tenant_id = resp.tenant_id
       left join workflow_outbox o on o.id = resp.outbox_id and o.tenant_id = resp.tenant_id
       ${hasWaitId ? `left join workflow_run_waits w on w.id = resp.wait_id and w.tenant_id = resp.tenant_id` : ""}
       where resp.status = 'pending'
         and ($1::text is null or resp.tenant_id = $1)
       order by resp.id asc`,
      params,
    );
    pendingWaitResponses = rows.length;
    for (const row of rows) {
      const reasons: string[] = [];
      if (row.run_found === null) reasons.push("run_missing");
      if (row.run_status === "completed" || row.run_status === "failed" || row.run_status === "cancelled") {
        reasons.push("run_terminal");
      }
      if (row.outbox_found === null) reasons.push("outbox_missing");
      if (row.outbox_status === "done" || row.outbox_status === "dead") reasons.push("outbox_terminal");
      if (hasWaitId && row.wait_id !== null) {
        if (row.wait_found === null) reasons.push("wait_missing");
        else if (row.wait_run_id !== row.run_id || row.wait_step_id !== row.step_id) {
          reasons.push("wait_mismatch");
        } else if (row.wait_status !== "pending") {
          reasons.push("wait_not_pending");
        }
      }
      if (reasons.length > 0) {
        inconsistentWaitResponses += 1;
        waitIssues.push({
          kind: "inconsistent_workflow_wait_response",
          id: row.id,
          message: `pending workflow wait response is inconsistent (${reasons.join(", ")})`,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Tool effect receipts
  // -------------------------------------------------------------------------
  const effectIssues: RestoreFenceViolation[] = [];
  let completedEffects = 0;
  let unknownEffects = 0;
  let staleInProgress = 0;
  if (hasColumns(schema, "tool_effects", ["tenant_id", "scope", "key", "status"])) {
    const statusRows = await safeQuery<{ status: string; count: number }>(
      db,
      `select status, count(*)::int as count
       from tool_effects
       where ($1::text is null or tenant_id = $1)
       group by status`,
      params,
    );
    for (const row of statusRows) {
      if (row.status === "completed") completedEffects = Number(row.count ?? 0);
      if (row.status === "unknown") unknownEffects = Number(row.count ?? 0);
    }
    if (hasColumns(schema, "tool_effects", ["lease_expires_at", "updated_at"])) {
      const staleRows = await safeQuery<{ tenant_id: string; scope: string; key: string }>(
        db,
        `select tenant_id, scope, key
         from tool_effects
         where status = 'in_progress'
           and (lease_expires_at is null or lease_expires_at <= now())
           and ($1::text is null or tenant_id = $1)
         order by tenant_id asc, scope asc, key asc`,
        params,
      );
      staleInProgress = staleRows.length;
      for (const row of staleRows) {
        effectIssues.push({
          kind: "stale_tool_effect_in_progress",
          id: `${row.tenant_id}:${row.scope}:${row.key}`,
          message: "tool effect is still in_progress with an expired lease after restore",
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Active credentials matching revocation tombstones
  // -------------------------------------------------------------------------
  const revocationIssues: RestoreFenceViolation[] = [];
  let activeCredentialMatches = 0;
  const byConnectionKind: Record<string, number> = {
    provider: 0,
    "web-search": 0,
    "secret-ref": 0,
    http: 0,
    mcp: 0,
  };
  if (hasColumns(schema, "connection_revocations", ["tenant_id", "connection_kind", "native_id"])) {
    const tombstones = await safeQuery<{
      tenant_id: string;
      connection_kind: string;
      native_id: string;
    }>(
      db,
      `select tenant_id, connection_kind, native_id
       from connection_revocations
       where ($1::text is null or tenant_id = $1)`,
      params,
    );
    const byTenantKind = new Map<string, Set<string>>();
    for (const tombstone of tombstones) {
      const key = `${tombstone.tenant_id}\u0000${tombstone.connection_kind}`;
      let set = byTenantKind.get(key);
      if (!set) {
        set = new Set<string>();
        byTenantKind.set(key, set);
      }
      set.add(tombstone.native_id);
    }
    const matchesTombstone = (tenant: string, kind: string, nativeIds: string[]): boolean => {
      const set = byTenantKind.get(`${tenant}\u0000${kind}`);
      if (!set) return false;
      return nativeIds.some((id) => set.has(id));
    };
    const flagMatch = (tenantIdValue: string, kind: string, nativeId: string) => {
      activeCredentialMatches += 1;
      byConnectionKind[kind] = (byConnectionKind[kind] ?? 0) + 1;
      revocationIssues.push({
        kind: "active_credential_matches_revocation",
        id: `${tenantIdValue}:${kind}:${nativeId}`,
        message: `active ${kind} credential matches a revocation tombstone`,
      });
    };

    if (hasColumns(schema, "provider_credentials", ["tenant_id", "provider", "encrypted_api_key"])) {
      const rows = await safeQuery<{ tenant_id: string; provider: string }>(
        db,
        `select tenant_id, provider
         from provider_credentials
         where encrypted_api_key is not null
           and ($1::text is null or tenant_id = $1)`,
        params,
      );
      for (const row of rows) {
        if (matchesTombstone(row.tenant_id, "provider", ["default", row.provider])) {
          flagMatch(row.tenant_id, "provider", "default");
        }
      }
    }

    if (
      hasColumns(schema, "provider_connections", [
        "id",
        "tenant_id",
        "preset_id",
        "encrypted_api_key",
      ])
    ) {
      const rows = await safeQuery<{ id: string; tenant_id: string; preset_id: string }>(
        db,
        `select id, tenant_id, preset_id
         from provider_connections
         where (encrypted_api_key is not null or secret_ref_id is not null)
           and ($1::text is null or tenant_id = $1)`,
        params,
      );
      for (const row of rows) {
        if (matchesTombstone(row.tenant_id, "provider", ["default", row.preset_id, row.id])) {
          flagMatch(row.tenant_id, "provider", row.id === "default" ? "default" : "default");
        }
      }
    }

    if (hasColumns(schema, "web_search_credentials", ["tenant_id", "provider", "encrypted_api_key"])) {
      const rows = await safeQuery<{ tenant_id: string; provider: string }>(
        db,
        `select tenant_id, provider
         from web_search_credentials
         where encrypted_api_key is not null
           and ($1::text is null or tenant_id = $1)`,
        params,
      );
      for (const row of rows) {
        if (matchesTombstone(row.tenant_id, "web-search", [row.provider])) {
          flagMatch(row.tenant_id, "web-search", row.provider);
        }
      }
    }

    if (hasColumns(schema, "secret_refs", ["id", "tenant_id"])) {
      const rows = await safeQuery<{ id: string; tenant_id: string }>(
        db,
        `select id, tenant_id
         from secret_refs
         where ($1::text is null or tenant_id = $1)`,
        params,
      );
      for (const row of rows) {
        if (matchesTombstone(row.tenant_id, "secret-ref", [row.id])) {
          flagMatch(row.tenant_id, "secret-ref", row.id);
        }
      }
    }

    if (hasColumns(schema, "http_connections", ["id", "tenant_id"])) {
      const hasStatus = hasColumns(schema, "http_connections", ["status"]);
      const hasAuthRef = hasColumns(schema, "http_connections", ["auth_secret_ref_id"]);
      if (hasStatus || hasAuthRef) {
        const activeClause =
          hasStatus && hasAuthRef
            ? `(auth_secret_ref_id is not null or status <> 'disabled')`
            : hasAuthRef
              ? `auth_secret_ref_id is not null`
              : `status <> 'disabled'`;
        const rows = await safeQuery<{ id: string; tenant_id: string }>(
          db,
          `select id, tenant_id
           from http_connections
           where ${activeClause}
             and ($1::text is null or tenant_id = $1)`,
          params,
        );
        for (const row of rows) {
          if (matchesTombstone(row.tenant_id, "http", [row.id])) {
            flagMatch(row.tenant_id, "http", row.id);
          }
        }
      }
    }

    if (hasColumns(schema, "mcp_connections", ["id", "tenant_id"])) {
      const hasCredentials = hasColumns(schema, "mcp_connections", ["encrypted_credentials"]);
      const hasStatus = hasColumns(schema, "mcp_connections", ["status"]);
      if (hasCredentials || hasStatus) {
        const activeClause =
          hasCredentials && hasStatus
            ? `(encrypted_credentials is not null or status = 'connected')`
            : hasCredentials
              ? `encrypted_credentials is not null`
              : `status = 'connected'`;
        const rows = await safeQuery<{ id: string; tenant_id: string }>(
          db,
          `select id, tenant_id
           from mcp_connections
           where ${activeClause}
             and ($1::text is null or tenant_id = $1)`,
          params,
        );
        for (const row of rows) {
          if (matchesTombstone(row.tenant_id, "mcp", [row.id])) {
            flagMatch(row.tenant_id, "mcp", row.id);
          }
        }
      }
    }
  }

  const allIssues = [
    ...scopeIssues,
    ...bindingIssues,
    ...waitIssues,
    ...effectIssues,
    ...revocationIssues,
  ];

  return {
    ok: allIssues.length === 0,
    tenantId,
    generatedAt: nowIso(),
    issues: allIssues,
    scopeBackfill: {
      ok: scopeIssues.length === 0,
      missingDefaultProjects: missingDefaultProjects.map((row) => row.id),
      missingDefaultEnvironments: missingDefaultEnvironments.map((row) => ({
        tenantId: row.tenant_id,
        projectId: row.project_id,
      })),
      unscoped,
      unresolvedMismatches: mismatchRows.length,
      checkpoints,
      issues: scopeIssues,
    },
    bindingSnapshots: {
      ok: bindingIssues.length === 0,
      releaseEvidence,
      evaluationRuns,
      environmentPointers,
      deploymentHistoryOrphans,
      workflowDigestMismatches,
      issues: bindingIssues,
    },
    outstandingWaits: {
      ok: waitIssues.length === 0,
      pending,
      orphans,
      workflowRunsWaitingMissingCurrentWait,
      pendingWaitResponses,
      inconsistentWaitResponses,
      issues: waitIssues,
    },
    effectReceipts: {
      ok: effectIssues.length === 0,
      completed: completedEffects,
      unknown: unknownEffects,
      staleInProgress,
      issues: effectIssues,
    },
    revocations: {
      ok: revocationIssues.length === 0,
      activeCredentialMatches,
      byConnectionKind,
      issues: revocationIssues,
    },
  };
}
