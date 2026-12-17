import { createHash, randomUUID } from "node:crypto";
import { getModelProviderPreset } from "@kasitek/runtime";
import type { Database } from "../../../db/src/db.js";
import { canonicalManifestJson } from "../applications.js";
import { redactSecrets } from "../security.js";
import { decryptUiSecret, encryptUiSecret } from "../ui-auth.js";
import type { CatalogScope } from "./catalog.js";
import type { LocalGrade } from "./runs.js";

/**
 * Optional calibrated rubric judge connections (AGT-77).
 *
 * Judge connections are scope-scoped, optional external model connections.
 * Credentials are encrypted at rest and never returned by CRUD helpers.
 * A connection's config digest covers provider, model, base URL, field
 * permissions and budget; rotating only the API key leaves rubric
 * calibrations valid. Any config change or disabling the connection
 * invalidates prior calibrations with reason `connection_changed`.
 *
 * Calibration status is derived solely from a computed report over labeled
 * samples (agreement, false-pass rate, accounting). At runtime a judge is
 * usable only when its connection is enabled, a qualified calibration matches
 * the current config digest and rubric/prompt digests, and every requested
 * field is allowed. Payloads are field-filtered and secret-redacted before
 * being sent, usage is ledgered, budgets are enforced before calls, and any
 * provider failure or timeout surfaces as JUDGE_UNAVAILABLE and never passes.
 */

export class JudgeError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;
  readonly fieldPath?: string;

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
    fieldPath?: string,
  ) {
    super(message);
    this.name = "JudgeError";
    this.status = status;
    this.code = code;
    this.details = details;
    if (fieldPath !== undefined) this.fieldPath = fieldPath;
  }
}

export const ALLOWED_JUDGE_FIELDS = [
  "finalOutput",
  "assistantTranscript",
  "toolCalls",
  "outcomeState",
  "grades",
  "taskInput",
] as const;

export type JudgeField = (typeof ALLOWED_JUDGE_FIELDS)[number];
const ALLOWED_JUDGE_FIELD_SET = new Set<string>(ALLOWED_JUDGE_FIELDS);

export interface JudgeDataPermissions {
  allowedFields: JudgeField[];
  requireRedaction: boolean;
  allowRawTrace: boolean;
  allowToolArguments: boolean;
}

export interface JudgeBudget {
  currency: "USD";
  maxUsdPerRun?: number;
  maxUsdPerDay?: number;
}

export interface JudgeConnectionPatch {
  name?: string;
  provider?: string;
  model?: string;
  baseUrl?: string | null;
  apiKey?: string | null;
  enabled?: boolean;
  dataPermissions?: JudgeDataPermissions | Record<string, unknown>;
  budget?: JudgeBudget | Record<string, unknown>;
}

export interface UpdateJudgeConnectionInput extends JudgeConnectionPatch {
  scope: CatalogScope;
  id: string;
  expectedRevision: number;
  principalId: string;
  secretsKey: string;
  patch?: JudgeConnectionPatch;
}

export interface JudgeLabeledSample {
  expectedPassed: boolean;
  observedPassed: boolean;
  label?: string;
}

export interface JudgeCalibrationThresholdInput {
  minAgreement?: number;
  agreement?: number;
  agreementThreshold?: number;
  maxFalsePassRate?: number;
  falsePassRate?: number;
  falsePassRateThreshold?: number;
}

export interface JudgeCalibrationThreshold {
  minAgreement: number;
  maxFalsePassRate: number;
}

export interface JudgePerLabelDisagreement {
  samples: number;
  total: number;
  agreements: number;
  disagreements: number;
  disagreementRate: number;
}

export interface JudgeCalibrationReport {
  totalSamples: number;
  samples: number;
  counts: {
    total: number;
    accounted: number;
    invalid: number;
    expectedPassed: number;
    expectedFailed: number;
    observedPassed: number;
    observedFailed: number;
    agreements: number;
    disagreements: number;
    falsePasses: number;
    falseFails: number;
  };
  agreement: number;
  falsePassRate: number;
  falseFailRate: number;
  perLabelDisagreement: Record<string, JudgePerLabelDisagreement>;
  threshold: JudgeCalibrationThreshold;
  thresholds: JudgeCalibrationThreshold;
  allSamplesAccounted: boolean;
  qualified: boolean;
  failures: string[];
  evaluated?: boolean;
  dataSent?: JudgeDataSentSummary;
}

export interface JudgeDataSentSummary {
  allowedFields: JudgeField[];
  fieldsSent: JudgeField[];
  redactionCount: number;
  redactions: number;
}

export interface RedactedJudgePayloadResult {
  payload: Record<string, unknown>;
  fieldsSent: string[];
  redactions: number;
  omittedFields: string[];
}

export type JudgeGrade = LocalGrade & { rationale?: string };

export interface JudgeGradeOutcome {
  passed?: boolean;
  rationale?: string;
  message?: string;
  qualified?: boolean;
  available?: boolean;
  status?: string;
  unavailable?: boolean;
  error?: string;
}

export interface ApplyJudgeGradeResult {
  grades: LocalGrade[];
  score: number;
  passed: boolean;
  hardGateViolations: number;
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonRecord(value: unknown): Record<string, any> {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isRecord(value) ? value : {};
}

function resultRows<T extends Record<string, any>>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (isRecord(value) && Array.isArray(value.rows)) return value.rows as T[];
  return [];
}

function isoString(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return null;
}

function readField(record: Record<string, any>, camel: string, snake: string): unknown {
  if (record[camel] !== undefined) return record[camel];
  return record[snake];
}

function scopeSql(alias: string, start: number): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("tenant_id")} = $${start} and ((${col("project_id")} = $${start + 1} and ${col("environment_id")} = $${start + 2}) or ($${start + 3}::boolean and ${col("project_id")} is null and ${col("environment_id")} is null)))`;
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      ((error as { code?: unknown }).code === "23505" ||
        (isRecord((error as { cause?: unknown }).cause) && (error as { cause: { code?: unknown } }).cause.code === "23505")),
  );
}

function requireString(value: unknown, fieldPath: string, code = "JUDGE_INVALID_REQUEST"): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new JudgeError(400, code, `${fieldPath} is required`, { fieldPath }, fieldPath);
  }
  return value.trim();
}

function optionalString(value: unknown, fieldPath: string, code = "JUDGE_INVALID_REQUEST"): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new JudgeError(400, code, `${fieldPath} must be a string`, { fieldPath }, fieldPath);
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

// ---------------------------------------------------------------------------
// Permissions, budget and config digest
// ---------------------------------------------------------------------------

function validateDataPermissions(raw: unknown): JudgeDataPermissions {
  if (!isRecord(raw)) {
    throw new JudgeError(400, "JUDGE_INVALID_DATA_PERMISSIONS", "dataPermissions must be an object", {}, "dataPermissions");
  }
  const allowedInputKeys = new Set([
    "allowedFields",
    "allowed_fields",
    "requireRedaction",
    "require_redaction",
    "allowRawTrace",
    "allow_raw_trace",
    "allowToolArguments",
    "allow_tool_arguments",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedInputKeys.has(key)) {
      throw new JudgeError(
        400,
        "JUDGE_INVALID_DATA_PERMISSIONS",
        `unknown data permission "${key}" is not allowed`,
        { key },
        `dataPermissions.${key}`,
      );
    }
  }

  const fieldsRaw = raw.allowedFields !== undefined ? raw.allowedFields : raw.allowed_fields;
  if (fieldsRaw !== undefined && !Array.isArray(fieldsRaw)) {
    throw new JudgeError(400, "JUDGE_INVALID_DATA_PERMISSIONS", "dataPermissions.allowedFields must be an array", {}, "dataPermissions.allowedFields");
  }
  const allowedFields: JudgeField[] = [];
  const disallowedFields: string[] = [];
  for (const field of (fieldsRaw ?? []) as unknown[]) {
    if (typeof field !== "string" || !ALLOWED_JUDGE_FIELD_SET.has(field)) {
      disallowedFields.push(String(field));
      continue;
    }
    if (!allowedFields.includes(field as JudgeField)) allowedFields.push(field as JudgeField);
  }
  if (disallowedFields.length > 0) {
    throw new JudgeError(
      400,
      "JUDGE_FIELD_NOT_ALLOWED",
      `field(s) are not permitted for judge connections: ${disallowedFields.join(", ")}`,
      { disallowedFields, allowedFields: [...ALLOWED_JUDGE_FIELDS] },
      "dataPermissions.allowedFields",
    );
  }

  const requireRedactionRaw = raw.requireRedaction !== undefined ? raw.requireRedaction : raw.require_redaction;
  if (requireRedactionRaw === false) {
    throw new JudgeError(
      400,
      "JUDGE_REDACTION_REQUIRED",
      "judge connections require redaction; requireRedaction cannot be false",
      {},
      "dataPermissions.requireRedaction",
    );
  }
  if (requireRedactionRaw !== undefined && requireRedactionRaw !== true) {
    throw new JudgeError(400, "JUDGE_INVALID_DATA_PERMISSIONS", "requireRedaction must be true when provided", {}, "dataPermissions.requireRedaction");
  }

  const allowRawTraceRaw = raw.allowRawTrace !== undefined ? raw.allowRawTrace : raw.allow_raw_trace;
  if (allowRawTraceRaw === true) {
    throw new JudgeError(
      400,
      "JUDGE_RAW_TRACE_FORBIDDEN",
      "judge connections cannot enable allowRawTrace",
      {},
      "dataPermissions.allowRawTrace",
    );
  }
  if (allowRawTraceRaw !== undefined && allowRawTraceRaw !== false) {
    throw new JudgeError(400, "JUDGE_INVALID_DATA_PERMISSIONS", "allowRawTrace must be false when provided", {}, "dataPermissions.allowRawTrace");
  }

  const allowToolArgumentsRaw = raw.allowToolArguments !== undefined ? raw.allowToolArguments : raw.allow_tool_arguments;
  if (allowToolArgumentsRaw !== undefined && typeof allowToolArgumentsRaw !== "boolean") {
    throw new JudgeError(400, "JUDGE_INVALID_DATA_PERMISSIONS", "allowToolArguments must be a boolean when provided", {}, "dataPermissions.allowToolArguments");
  }

  return {
    allowedFields,
    requireRedaction: true,
    allowRawTrace: false,
    allowToolArguments: allowToolArgumentsRaw === true,
  };
}

function readStoredDataPermissions(value: unknown): JudgeDataPermissions {
  const raw = jsonRecord(value);
  const fieldsRaw = raw.allowedFields !== undefined ? raw.allowedFields : raw.allowed_fields;
  const allowedFields: JudgeField[] = [];
  if (Array.isArray(fieldsRaw)) {
    for (const field of fieldsRaw) {
      if (typeof field === "string" && ALLOWED_JUDGE_FIELD_SET.has(field) && !allowedFields.includes(field as JudgeField)) {
        allowedFields.push(field as JudgeField);
      }
    }
  }
  const requireRedaction = (raw.requireRedaction !== undefined ? raw.requireRedaction : raw.require_redaction) !== false;
  const allowToolArguments = (raw.allowToolArguments !== undefined ? raw.allowToolArguments : raw.allow_tool_arguments) === true;
  return {
    allowedFields,
    requireRedaction,
    allowRawTrace: false,
    allowToolArguments,
  };
}

function validateBudget(raw: unknown): JudgeBudget {
  if (!isRecord(raw)) {
    throw new JudgeError(400, "JUDGE_INVALID_BUDGET", "budget must be an object", {}, "budget");
  }
  const allowedKeys = new Set([
    "currency",
    "maxUsdPerRun",
    "maxUsdPerDay",
    "max_usd_per_run",
    "max_usd_per_day",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      throw new JudgeError(400, "JUDGE_INVALID_BUDGET", `unknown budget field "${key}"`, { key }, `budget.${key}`);
    }
  }
  const currencyRaw = raw.currency ?? "USD";
  if (currencyRaw !== "USD") {
    throw new JudgeError(400, "JUDGE_INVALID_BUDGET", 'budget.currency must be "USD"', { currency: currencyRaw }, "budget.currency");
  }
  const budget: JudgeBudget = { currency: "USD" };
  const maxUsdPerRun = raw.maxUsdPerRun !== undefined ? raw.maxUsdPerRun : raw.max_usd_per_run;
  if (maxUsdPerRun !== undefined) {
    if (typeof maxUsdPerRun !== "number" || !Number.isFinite(maxUsdPerRun) || maxUsdPerRun < 0) {
      throw new JudgeError(400, "JUDGE_INVALID_BUDGET", "budget.maxUsdPerRun must be a non-negative number", {}, "budget.maxUsdPerRun");
    }
    budget.maxUsdPerRun = maxUsdPerRun === 0 ? 0 : maxUsdPerRun;
  }
  const maxUsdPerDay = raw.maxUsdPerDay !== undefined ? raw.maxUsdPerDay : raw.max_usd_per_day;
  if (maxUsdPerDay !== undefined) {
    if (typeof maxUsdPerDay !== "number" || !Number.isFinite(maxUsdPerDay) || maxUsdPerDay < 0) {
      throw new JudgeError(400, "JUDGE_INVALID_BUDGET", "budget.maxUsdPerDay must be a non-negative number", {}, "budget.maxUsdPerDay");
    }
    budget.maxUsdPerDay = maxUsdPerDay === 0 ? 0 : maxUsdPerDay;
  }
  return budget;
}

function readStoredBudget(value: unknown): JudgeBudget {
  const raw = jsonRecord(value);
  const budget: JudgeBudget = { currency: "USD" };
  const maxUsdPerRun = raw.maxUsdPerRun !== undefined ? raw.maxUsdPerRun : raw.max_usd_per_run;
  if (typeof maxUsdPerRun === "number" && Number.isFinite(maxUsdPerRun) && maxUsdPerRun >= 0) {
    budget.maxUsdPerRun = maxUsdPerRun;
  }
  const maxUsdPerDay = raw.maxUsdPerDay !== undefined ? raw.maxUsdPerDay : raw.max_usd_per_day;
  if (typeof maxUsdPerDay === "number" && Number.isFinite(maxUsdPerDay) && maxUsdPerDay >= 0) {
    budget.maxUsdPerDay = maxUsdPerDay;
  }
  return budget;
}

function normalizeBaseUrl(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new JudgeError(400, "JUDGE_INVALID_CONNECTION", "baseUrl must be a string", {}, "baseUrl");
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new JudgeError(400, "JUDGE_INVALID_CONNECTION", "baseUrl must be a valid http(s) URL", {}, "baseUrl");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new JudgeError(400, "JUDGE_INVALID_CONNECTION", "baseUrl must use http or https", {}, "baseUrl");
  }
  return trimmed;
}

export function judgeConfigDigest(input: {
  provider: string;
  model: string;
  baseUrl?: string | null;
  dataPermissions: unknown;
  budget: unknown;
}): string {
  return createHash("sha256")
    .update(
      canonicalManifestJson({
        provider: input.provider,
        model: input.model,
        baseUrl: input.baseUrl ?? null,
        dataPermissions: input.dataPermissions,
        budget: input.budget,
      }),
    )
    .digest("hex");
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

function serializeJudgeConnection(row: Record<string, any>): Record<string, unknown> {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id ?? ""),
    projectId: (row.project_id as string | null) ?? null,
    environmentId: (row.environment_id as string | null) ?? null,
    name: String(row.name),
    provider: String(row.provider),
    model: String(row.model),
    baseUrl: (row.base_url as string | null) ?? null,
    enabled: Boolean(row.enabled),
    revision: Number(row.revision),
    configDigest: String(row.config_digest ?? row.configDigest ?? ""),
    dataPermissions: readStoredDataPermissions(row.data_permissions ?? row.dataPermissions ?? {}),
    budget: readStoredBudget(row.budget ?? {}),
    hasApiKey: Boolean(row.encrypted_api_key ?? row.encryptedApiKey ?? null),
    createdByPrincipalId: (row.created_by_principal_id as string | null) ?? null,
    updatedByPrincipalId: (row.updated_by_principal_id as string | null) ?? null,
    createdAt: isoString(row.created_at),
    updatedAt: isoString(row.updated_at),
  };
}

function serializeJudgeCalibration(row: Record<string, any>): Record<string, unknown> {
  const allowedRaw = readField(row, "allowedFields", "allowed_fields");
  const allowedFields = Array.isArray(allowedRaw) ? allowedRaw.filter((f): f is string => typeof f === "string") : [];
  const corpusRevisionRaw = readField(row, "corpusDatasetRevision", "corpus_dataset_revision");
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id ?? ""),
    projectId: (row.project_id as string | null) ?? null,
    environmentId: (row.environment_id as string | null) ?? null,
    judgeConnectionId: String(row.judge_connection_id ?? row.judgeConnectionId ?? ""),
    connectionRevision: Number(row.connection_revision ?? row.connectionRevision ?? 0),
    connectionConfigDigest: String(row.connection_config_digest ?? row.connectionConfigDigest ?? ""),
    graderRef: (row.grader_ref as string | null) ?? null,
    rubricDigest: String(row.rubric_digest ?? row.rubricDigest ?? ""),
    promptDigest: String(row.prompt_digest ?? row.promptDigest ?? ""),
    allowedFields,
    provider: String(row.provider),
    model: String(row.model),
    corpusDatasetId: (row.corpus_dataset_id as string | null) ?? null,
    corpusDatasetRevision:
      corpusRevisionRaw === null || corpusRevisionRaw === undefined ? null : Number(corpusRevisionRaw),
    corpusDigest: String(row.corpus_digest ?? row.corpusDigest ?? ""),
    repeats: Number(row.repeats ?? 1),
    status: String(row.status),
    report: jsonRecord(row.report),
    reviewedByPrincipalId: (row.reviewed_by_principal_id as string | null) ?? null,
    reviewedAt: isoString(row.reviewed_at),
    reviewNote: (row.review_note as string | null) ?? null,
    createdByPrincipalId: (row.created_by_principal_id as string | null) ?? null,
    createdAt: isoString(row.created_at),
    invalidatedAt: isoString(row.invalidated_at),
    invalidationReason: (row.invalidation_reason as string | null) ?? null,
  };
}

// ---------------------------------------------------------------------------
// Connection CRUD
// ---------------------------------------------------------------------------

export async function createJudgeConnection(
  db: Database,
  input: {
    scope: CatalogScope;
    principalId: string;
    secretsKey: string;
    name: string;
    provider: string;
    model: string;
    baseUrl?: string | null;
    apiKey?: string | null;
    enabled?: boolean;
    dataPermissions: JudgeDataPermissions | Record<string, unknown>;
    budget: JudgeBudget | Record<string, unknown>;
  },
): Promise<Record<string, unknown>> {
  const name = requireString(input.name, "name", "JUDGE_INVALID_CONNECTION");
  const provider = requireString(input.provider, "provider", "JUDGE_INVALID_CONNECTION");
  const model = requireString(input.model, "model", "JUDGE_INVALID_CONNECTION");
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const dataPermissions = validateDataPermissions(input.dataPermissions);
  const budget = validateBudget(input.budget);
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw new JudgeError(400, "JUDGE_INVALID_CONNECTION", "enabled must be a boolean", {}, "enabled");
  }
  const enabled = input.enabled ?? false;
  let encryptedApiKey: string | null = null;
  if (input.apiKey !== undefined && input.apiKey !== null) {
    if (typeof input.apiKey !== "string") {
      throw new JudgeError(400, "JUDGE_INVALID_CONNECTION", "apiKey must be a string", {}, "apiKey");
    }
    const trimmedKey = input.apiKey.trim();
    if (trimmedKey) {
      if (typeof input.secretsKey !== "string" || !input.secretsKey) {
        throw new JudgeError(400, "JUDGE_INVALID_CONNECTION", "secretsKey is required to encrypt an API key", {}, "secretsKey");
      }
      encryptedApiKey = encryptUiSecret(input.secretsKey, trimmedKey);
    }
  }
  const configDigest = judgeConfigDigest({ provider, model, baseUrl, dataPermissions, budget });
  const id = randomUUID();
  try {
    const row = await db.one<Record<string, any>>(
      `insert into evaluation_judge_connections(
         id, tenant_id, project_id, environment_id, name, provider, model, base_url,
         encrypted_api_key, enabled, revision, config_digest, data_permissions, budget,
         created_by_principal_id, updated_by_principal_id
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11, $12::jsonb, $13::jsonb, $14, $14)
       returning *`,
      [
        id,
        input.scope.tenantId,
        input.scope.projectId,
        input.scope.environmentId,
        name,
        provider,
        model,
        baseUrl,
        encryptedApiKey,
        enabled,
        configDigest,
        JSON.stringify(dataPermissions),
        JSON.stringify(budget),
        input.principalId,
      ],
    );
    if (!row) throw new Error("judge connection insert returned no row");
    return serializeJudgeConnection(row);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new JudgeError(409, "NAME_CONFLICT", `judge connection "${name}" already exists in this scope`, { name });
    }
    throw error;
  }
}

export async function listJudgeConnections(
  db: Database,
  scope: CatalogScope,
): Promise<Array<Record<string, unknown>>> {
  const rows = resultRows<Record<string, any>>(
    await db.query<Record<string, any>>(
      `select * from evaluation_judge_connections where ${scopeSql("", 1)} order by created_at desc, id asc limit 200`,
      [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
    ),
  );
  return rows.map(serializeJudgeConnection);
}

export async function getJudgeConnection(
  db: Database,
  scope: CatalogScope,
  id: string,
): Promise<Record<string, unknown>> {
  const row = await db.one<Record<string, any>>(
    `select * from evaluation_judge_connections where id = $1 and ${scopeSql("", 2)}`,
    [id, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!row) throw new JudgeError(404, "NOT_FOUND", "judge connection not found");
  return serializeJudgeConnection(row);
}

const CONNECTION_PATCH_KEYS = new Set([
  "name",
  "provider",
  "model",
  "baseUrl",
  "apiKey",
  "enabled",
  "dataPermissions",
  "budget",
]);

export async function updateJudgeConnection(
  db: Database,
  input: UpdateJudgeConnectionInput,
): Promise<Record<string, unknown>> {
  const patch: Record<string, unknown> = {};
  const inputRecord = input as unknown as Record<string, unknown>;
  for (const key of CONNECTION_PATCH_KEYS) {
    if (Object.prototype.hasOwnProperty.call(input, key) && inputRecord[key] !== undefined) {
      patch[key] = inputRecord[key];
    }
  }
  if (input.patch !== undefined) {
    if (!isRecord(input.patch)) {
      throw new JudgeError(400, "JUDGE_INVALID_CONNECTION", "patch must be an object", {}, "patch");
    }
    for (const [key, value] of Object.entries(input.patch)) {
      if (!CONNECTION_PATCH_KEYS.has(key)) {
        throw new JudgeError(400, "JUDGE_INVALID_CONNECTION", `unknown connection patch field "${key}"`, { key }, `patch.${key}`);
      }
      if (value !== undefined) patch[key] = value;
    }
  }
  const hasPatch = (key: string): boolean => Object.prototype.hasOwnProperty.call(patch, key);

  return db.tx(async (client) => {
    const existingRows = resultRows<Record<string, any>>(
      await client.query(
        `select * from evaluation_judge_connections where id = $1 and ${scopeSql("", 2)} for update`,
        [input.id, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
      ),
    );
    const existing = existingRows[0];
    if (!existing) throw new JudgeError(404, "NOT_FOUND", "judge connection not found");
    if (Number(existing.revision) !== input.expectedRevision) {
      throw new JudgeError(409, "REVISION_CONFLICT", "judge connection was updated concurrently; reload and retry", {
        currentRevision: Number(existing.revision),
        expectedRevision: input.expectedRevision,
      });
    }

    const nextName = hasPatch("name")
      ? requireString(patch.name, "name", "JUDGE_INVALID_CONNECTION")
      : String(existing.name);
    const nextProvider = hasPatch("provider")
      ? requireString(patch.provider, "provider", "JUDGE_INVALID_CONNECTION")
      : String(existing.provider);
    const nextModel = hasPatch("model")
      ? requireString(patch.model, "model", "JUDGE_INVALID_CONNECTION")
      : String(existing.model);
    const nextBaseUrl = hasPatch("baseUrl")
      ? normalizeBaseUrl(patch.baseUrl)
      : ((existing.base_url as string | null) ?? null);
    if (hasPatch("enabled") && typeof patch.enabled !== "boolean") {
      throw new JudgeError(400, "JUDGE_INVALID_CONNECTION", "enabled must be a boolean", {}, "enabled");
    }
    const nextEnabled = hasPatch("enabled") ? Boolean(patch.enabled) : Boolean(existing.enabled);
    const nextPermissions = hasPatch("dataPermissions")
      ? validateDataPermissions(patch.dataPermissions)
      : readStoredDataPermissions(existing.data_permissions);
    const nextBudget = hasPatch("budget")
      ? validateBudget(patch.budget)
      : readStoredBudget(existing.budget);

    let nextEncryptedApiKey = (existing.encrypted_api_key as string | null) ?? null;
    if (hasPatch("apiKey")) {
      const rawKey = patch.apiKey;
      if (rawKey === null) {
        nextEncryptedApiKey = null;
      } else if (typeof rawKey === "string") {
        const trimmedKey = rawKey.trim();
        if (trimmedKey) {
          if (typeof input.secretsKey !== "string" || !input.secretsKey) {
            throw new JudgeError(400, "JUDGE_INVALID_CONNECTION", "secretsKey is required to encrypt an API key", {}, "secretsKey");
          }
          nextEncryptedApiKey = encryptUiSecret(input.secretsKey, trimmedKey);
        }
      } else {
        throw new JudgeError(400, "JUDGE_INVALID_CONNECTION", "apiKey must be a string or null", {}, "apiKey");
      }
    }

    const configTouched = ["provider", "model", "baseUrl", "dataPermissions", "budget"].some(hasPatch);
    const nextDigest = configTouched
      ? judgeConfigDigest({
          provider: nextProvider,
          model: nextModel,
          baseUrl: nextBaseUrl,
          dataPermissions: nextPermissions,
          budget: nextBudget,
        })
      : String(existing.config_digest);
    const digestChanged = nextDigest !== String(existing.config_digest);

    const updatedRows = resultRows<Record<string, any>>(
      await client.query(
        `update evaluation_judge_connections
         set name = $2, provider = $3, model = $4, base_url = $5, encrypted_api_key = $6,
             enabled = $7, revision = revision + 1, config_digest = $8,
             data_permissions = $9::jsonb, budget = $10::jsonb,
             updated_by_principal_id = $11, updated_at = now()
         where id = $1
         returning *`,
        [
          input.id,
          nextName,
          nextProvider,
          nextModel,
          nextBaseUrl,
          nextEncryptedApiKey,
          nextEnabled,
          nextDigest,
          JSON.stringify(nextPermissions),
          JSON.stringify(nextBudget),
          input.principalId,
        ],
      ),
    );
    if (digestChanged || nextEnabled === false) {
      await client.query(
        `update evaluation_judge_calibrations
         set status = 'invalidated', invalidated_at = now(), invalidation_reason = 'connection_changed'
         where judge_connection_id = $1 and status <> 'invalidated'`,
        [input.id],
      );
    }
    const updated = updatedRows[0];
    if (!updated) throw new Error("judge connection update returned no row");
    return serializeJudgeConnection(updated);
  });
}

// ---------------------------------------------------------------------------
// Calibration
// ---------------------------------------------------------------------------

function normalizeThreshold(raw: unknown): JudgeCalibrationThreshold {
  if (raw === undefined || raw === null) return { minAgreement: 0.8, maxFalsePassRate: 0.1 };
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0 || raw > 1) {
      throw new JudgeError(400, "JUDGE_INVALID_THRESHOLD", "agreement threshold must be between 0 and 1");
    }
    return { minAgreement: raw, maxFalsePassRate: 0.1 };
  }
  if (!isRecord(raw)) {
    throw new JudgeError(400, "JUDGE_INVALID_THRESHOLD", "threshold must be an object");
  }
  let minAgreement = 0.8;
  let maxFalsePassRate = 0.1;
  const minRaw = raw.minAgreement !== undefined ? raw.minAgreement : raw.agreement !== undefined ? raw.agreement : raw.agreementThreshold;
  if (minRaw !== undefined) {
    if (typeof minRaw !== "number" || !Number.isFinite(minRaw) || minRaw < 0 || minRaw > 1) {
      throw new JudgeError(400, "JUDGE_INVALID_THRESHOLD", "threshold.minAgreement must be between 0 and 1");
    }
    minAgreement = minRaw;
  }
  const maxRaw =
    raw.maxFalsePassRate !== undefined
      ? raw.maxFalsePassRate
      : raw.falsePassRate !== undefined
        ? raw.falsePassRate
        : raw.falsePassRateThreshold;
  if (maxRaw !== undefined) {
    if (typeof maxRaw !== "number" || !Number.isFinite(maxRaw) || maxRaw < 0 || maxRaw > 1) {
      throw new JudgeError(400, "JUDGE_INVALID_THRESHOLD", "threshold.maxFalsePassRate must be between 0 and 1");
    }
    maxFalsePassRate = maxRaw;
  }
  return { minAgreement, maxFalsePassRate };
}

export function qualifyJudgeCalibrationFromSamples(input: {
  samples: ReadonlyArray<JudgeLabeledSample | Record<string, unknown>>;
  threshold?: JudgeCalibrationThresholdInput | number;
}): JudgeCalibrationReport {
  const threshold = normalizeThreshold(input.threshold);
  const rawSamples = Array.isArray(input.samples) ? input.samples : [];

  let accounted = 0;
  let invalid = 0;
  let expectedPassed = 0;
  let expectedFailed = 0;
  let observedPassed = 0;
  let observedFailed = 0;
  let agreements = 0;
  let disagreements = 0;
  let falsePasses = 0;
  let falseFails = 0;
  const labels = new Map<string, { total: number; agreements: number; disagreements: number }>();

  for (const rawSample of rawSamples) {
    const sample = isRecord(rawSample) ? rawSample : {};
    const expectedValue = sample.expectedPassed !== undefined ? sample.expectedPassed : sample.expected_passed;
    const observedValue = sample.observedPassed !== undefined ? sample.observedPassed : sample.observed_passed;
    if (typeof expectedValue !== "boolean" || typeof observedValue !== "boolean") {
      invalid += 1;
      continue;
    }
    const expected = expectedValue;
    const observed = observedValue;
    accounted += 1;
    if (expected) expectedPassed += 1;
    else expectedFailed += 1;
    if (observed) observedPassed += 1;
    else observedFailed += 1;
    const agreed = expected === observed;
    if (agreed) {
      agreements += 1;
    } else {
      disagreements += 1;
      if (!expected && observed) falsePasses += 1;
      if (expected && !observed) falseFails += 1;
    }
    const rawLabel = sample.label;
    const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim() : "unlabeled";
    const bucket = labels.get(label) ?? { total: 0, agreements: 0, disagreements: 0 };
    bucket.total += 1;
    if (agreed) bucket.agreements += 1;
    else bucket.disagreements += 1;
    labels.set(label, bucket);
  }

  const totalSamples = rawSamples.length;
  const agreementRate = accounted > 0 ? agreements / accounted : 0;
  const falsePassRate = expectedFailed > 0 ? falsePasses / expectedFailed : 0;
  const falseFailRate = expectedPassed > 0 ? falseFails / expectedPassed : 0;
  const perLabelDisagreement: Record<string, JudgePerLabelDisagreement> = {};
  for (const [label, bucket] of labels) {
    perLabelDisagreement[label] = {
      samples: bucket.total,
      total: bucket.total,
      agreements: bucket.agreements,
      disagreements: bucket.disagreements,
      disagreementRate: bucket.total > 0 ? bucket.disagreements / bucket.total : 0,
    };
  }
  const allSamplesAccounted = totalSamples > 0 && invalid === 0 && accounted === totalSamples;
  const failures: string[] = [];
  if (totalSamples === 0) failures.push("no_samples");
  if (invalid > 0) failures.push("unaccounted_samples");
  if (accounted > 0 && agreementRate < threshold.minAgreement) failures.push("agreement_below_threshold");
  if (expectedFailed > 0 && falsePassRate > threshold.maxFalsePassRate) failures.push("false_pass_rate_above_threshold");
  const qualified =
    allSamplesAccounted && agreementRate >= threshold.minAgreement && falsePassRate <= threshold.maxFalsePassRate;

  return {
    totalSamples,
    samples: totalSamples,
    counts: {
      total: totalSamples,
      accounted,
      invalid,
      expectedPassed,
      expectedFailed,
      observedPassed,
      observedFailed,
      agreements,
      disagreements,
      falsePasses,
      falseFails,
    },
    agreement: agreementRate,
    falsePassRate,
    falseFailRate,
    perLabelDisagreement,
    threshold,
    thresholds: threshold,
    allSamplesAccounted,
    qualified,
    failures,
  };
}

function normalizeDataSentSummary(raw: unknown): JudgeDataSentSummary | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new JudgeError(400, "JUDGE_INVALID_CALIBRATION", "dataSent must be an object", {}, "dataSent");
  }
  let candidates: string[] = [];
  if (Array.isArray(raw.allowedFields)) {
    candidates = raw.allowedFields.filter((entry): entry is string => typeof entry === "string");
  } else if (Array.isArray(raw.fieldsSent)) {
    candidates = raw.fieldsSent.filter((entry): entry is string => typeof entry === "string");
  } else if (Array.isArray(raw.fields)) {
    candidates = raw.fields.filter((entry): entry is string => typeof entry === "string");
  } else if (isRecord(raw.fields)) {
    candidates = Object.keys(raw.fields);
  }
  const allowedFields: JudgeField[] = [];
  for (const name of candidates) {
    if (ALLOWED_JUDGE_FIELD_SET.has(name) && !allowedFields.includes(name as JudgeField)) {
      allowedFields.push(name as JudgeField);
    }
  }
  const countRaw = raw.redactionCount ?? raw.redactions ?? raw.redaction_count ?? 0;
  if (typeof countRaw !== "number" || !Number.isFinite(countRaw) || countRaw < 0) {
    throw new JudgeError(400, "JUDGE_INVALID_CALIBRATION", "dataSent.redactionCount must be a non-negative number", {}, "dataSent.redactionCount");
  }
  const redactionCount = Math.trunc(countRaw);
  return {
    allowedFields,
    fieldsSent: [...allowedFields],
    redactionCount,
    redactions: redactionCount,
  };
}

export async function createJudgeCalibration(
  db: Database,
  input: {
    scope: CatalogScope;
    principalId: string;
    connectionId: string;
    graderRef?: string | null;
    rubricDigest: string;
    promptDigest: string;
    corpusDatasetId?: string | null;
    corpusDatasetRevision?: number | null;
    corpusDigest: string;
    repeats?: number;
    labeledSamples?: ReadonlyArray<JudgeLabeledSample>;
    threshold?: JudgeCalibrationThresholdInput | number;
    dataSent?: unknown;
  },
): Promise<Record<string, unknown>> {
  const connectionId = requireString(input.connectionId, "connectionId", "JUDGE_INVALID_CALIBRATION");
  const rubricDigest = requireString(input.rubricDigest, "rubricDigest", "JUDGE_INVALID_CALIBRATION");
  const promptDigest = requireString(input.promptDigest, "promptDigest", "JUDGE_INVALID_CALIBRATION");
  const corpusDigest = requireString(input.corpusDigest, "corpusDigest", "JUDGE_INVALID_CALIBRATION");
  const graderRef = optionalString(input.graderRef, "graderRef", "JUDGE_INVALID_CALIBRATION");
  const corpusDatasetId = optionalString(input.corpusDatasetId, "corpusDatasetId", "JUDGE_INVALID_CALIBRATION");
  let corpusDatasetRevision: number | null = null;
  if (input.corpusDatasetRevision !== undefined && input.corpusDatasetRevision !== null) {
    if (!Number.isInteger(input.corpusDatasetRevision) || input.corpusDatasetRevision < 0) {
      throw new JudgeError(400, "JUDGE_INVALID_CALIBRATION", "corpusDatasetRevision must be a non-negative integer", {}, "corpusDatasetRevision");
    }
    corpusDatasetRevision = input.corpusDatasetRevision;
  }
  const repeats = input.repeats === undefined ? 1 : input.repeats;
  if (!Number.isInteger(repeats) || repeats < 1) {
    throw new JudgeError(400, "JUDGE_INVALID_CALIBRATION", "repeats must be a positive integer", {}, "repeats");
  }
  if (input.labeledSamples !== undefined && !Array.isArray(input.labeledSamples)) {
    throw new JudgeError(400, "JUDGE_INVALID_CALIBRATION", "labeledSamples must be an array", {}, "labeledSamples");
  }
  const dataSent = normalizeDataSentSummary(input.dataSent);

  const connection = await db.one<Record<string, any>>(
    `select * from evaluation_judge_connections where id = $1 and ${scopeSql("", 2)}`,
    [connectionId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
  );
  if (!connection) throw new JudgeError(404, "NOT_FOUND", "judge connection not found");

  const permissions = readStoredDataPermissions(connection.data_permissions);
  const baseReport = qualifyJudgeCalibrationFromSamples({
    samples: input.labeledSamples ?? [],
    threshold: input.threshold,
  });
  const report: Record<string, unknown> = {
    ...baseReport,
    evaluated: input.labeledSamples !== undefined,
  };
  if (dataSent) report.dataSent = dataSent;
  const status = input.labeledSamples === undefined ? "pending" : baseReport.qualified ? "qualified" : "rejected";

  const id = randomUUID();
  return db.tx(async (client) => {
    await client.query(
      `insert into evaluation_judge_calibrations(
         id, tenant_id, project_id, environment_id, judge_connection_id, connection_revision,
         connection_config_digest, grader_ref, rubric_digest, prompt_digest, allowed_fields,
         provider, model, corpus_dataset_id, corpus_dataset_revision, corpus_digest, repeats,
         status, report, created_by_principal_id
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16, $17, 'pending', '{}'::jsonb, $18)`,
      [
        id,
        input.scope.tenantId,
        input.scope.projectId,
        input.scope.environmentId,
        connectionId,
        Number(connection.revision),
        String(connection.config_digest),
        graderRef,
        rubricDigest,
        promptDigest,
        JSON.stringify(permissions.allowedFields),
        String(connection.provider),
        String(connection.model),
        corpusDatasetId,
        corpusDatasetRevision,
        corpusDigest,
        repeats,
        input.principalId,
      ],
    );
    const updatedRows = resultRows<Record<string, any>>(
      await client.query(
        `update evaluation_judge_calibrations set status = $2, report = $3::jsonb where id = $1 returning *`,
        [id, status, JSON.stringify(report)],
      ),
    );
    const updated = updatedRows[0];
    if (!updated) throw new Error("judge calibration update returned no row");
    return serializeJudgeCalibration(updated);
  });
}

export async function reviewJudgeCalibration(
  db: Database,
  input: {
    scope: CatalogScope;
    id: string;
    principalId: string;
    decision: "approved" | "rejected";
    note?: string;
  },
): Promise<Record<string, unknown>> {
  const id = requireString(input.id, "id", "JUDGE_INVALID_CALIBRATION");
  if (input.decision !== "approved" && input.decision !== "rejected") {
    throw new JudgeError(400, "JUDGE_INVALID_CALIBRATION", 'decision must be "approved" or "rejected"', {}, "decision");
  }
  return db.tx(async (client) => {
    const existingRows = resultRows<Record<string, any>>(
      await client.query(
        `select * from evaluation_judge_calibrations where id = $1 and ${scopeSql("", 2)} for update`,
        [id, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
      ),
    );
    const existing = existingRows[0];
    if (!existing) throw new JudgeError(404, "NOT_FOUND", "judge calibration not found");
    if (String(existing.status) === "invalidated") {
      throw new JudgeError(409, "JUDGE_CALIBRATION_INVALIDATED", "invalidated judge calibration cannot be reviewed");
    }
    let nextStatus = String(existing.status);
    if (input.decision === "rejected") {
      nextStatus = "rejected";
    } else {
      const report = jsonRecord(existing.report);
      if (report.qualified !== true || nextStatus !== "qualified") {
        throw new JudgeError(409, "JUDGE_UNQUALIFIED", "only a calibration whose computed report qualifies can be approved");
      }
      nextStatus = "qualified";
    }
    const updatedRows = resultRows<Record<string, any>>(
      await client.query(
        `update evaluation_judge_calibrations
         set status = $2, reviewed_by_principal_id = $3, reviewed_at = now(), review_note = $4
         where id = $1 returning *`,
        [id, nextStatus, input.principalId, input.note ?? null],
      ),
    );
    const updated = updatedRows[0];
    if (!updated) throw new Error("judge calibration review returned no row");
    return serializeJudgeCalibration(updated);
  });
}

export async function listJudgeCalibrations(
  db: Database,
  scope: CatalogScope,
  filters: { connectionId?: string; status?: string } = {},
): Promise<Array<Record<string, unknown>>> {
  const rows = resultRows<Record<string, any>>(
    await db.query<Record<string, any>>(
      `select * from evaluation_judge_calibrations
       where ${scopeSql("", 1)}
         and ($5::text is null or judge_connection_id = $5)
         and ($6::text is null or status = $6)
       order by created_at desc, id asc limit 200`,
      [
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        scope.legacyDefault,
        filters.connectionId ?? null,
        filters.status ?? null,
      ],
    ),
  );
  return rows.map(serializeJudgeCalibration);
}

// ---------------------------------------------------------------------------
// Runtime helpers
// ---------------------------------------------------------------------------

export function validateAllowedFields(
  dataPermissions: JudgeDataPermissions | Record<string, unknown> | unknown,
  requestedFields: readonly string[] | unknown,
): void {
  const permissions = readStoredDataPermissions(dataPermissions);
  if (!Array.isArray(requestedFields)) {
    throw new JudgeError(400, "JUDGE_INVALID_FIELDS", "requestedFields must be an array", {}, "requestedFields");
  }
  const requested: string[] = [];
  for (const field of requestedFields) {
    if (typeof field !== "string") {
      throw new JudgeError(400, "JUDGE_INVALID_FIELDS", "requestedFields must contain only strings", {}, "requestedFields");
    }
    if (!requested.includes(field)) requested.push(field);
  }
  const allowed = new Set<string>(permissions.allowedFields);
  const disallowed = requested.filter((field) => !allowed.has(field) || !ALLOWED_JUDGE_FIELD_SET.has(field));
  if (disallowed.length > 0) {
    throw new JudgeError(
      403,
      "JUDGE_FIELD_NOT_ALLOWED",
      `judge connection is not permitted to send field(s): ${disallowed.join(", ")}`,
      { disallowedFields: disallowed, allowedFields: permissions.allowedFields },
      "allowedFields",
    );
  }
}

const SECRET_KEY_PATTERN = /secret|token|apikey|api_key|password|authorization|credential|private_key|access_key/i;

function redactJudgeString(input: string, custom?: (value: string) => string): { value: string; redactions: number } {
  let text = input;
  let redactions = 0;
  if (custom) {
    const replaced = custom(text);
    if (replaced !== text) {
      text = replaced;
      redactions += 1;
    }
  }
  const apply = (pattern: RegExp, replacer: (...args: any[]) => string): void => {
    text = text.replace(pattern, (...args: any[]) => {
      const match = String(args[0]);
      const replacement = replacer(...args);
      if (replacement !== match) redactions += 1;
      return replacement;
    });
  };
  apply(
    /("(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|token|secret|password|authorization|credential)"\s*:\s*")[^"]*(")/gi,
    (_match, prefix: string, suffix: string) => `${prefix}[REDACTED]${suffix}`,
  );
  apply(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, (_match, prefix: string) => `${prefix}[REDACTED]`);
  apply(/\bsk-[A-Za-z0-9_-]{8,}\b/g, () => "sk-[REDACTED]");
  apply(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, () => "[REDACTED]");
  apply(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, () => "[REDACTED]");
  apply(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, () => "[REDACTED]");
  apply(/\bAKIA[0-9A-Z]{16}\b/g, () => "[REDACTED]");
  apply(/\bAIza[0-9A-Za-z_-]{20,}\b/g, () => "[REDACTED]");
  apply(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, () => "[REDACTED]");
  apply(/\b(?:api[_-]?key|token|secret|password)=([^\s&]+)/gi, () => "secret=[REDACTED]");
  apply(
    /\b(api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|credential)\s*:\s*([^\s,;}"']+)/gi,
    (match: string, key: string, value: string) => {
      if (value.includes("[REDACTED]") || /^Bearer$/i.test(value)) return match;
      return `${key}: [REDACTED]`;
    },
  );
  return { value: text, redactions };
}

function redactJudgeValue(
  value: unknown,
  custom?: (value: string) => string,
): { value: unknown; redactions: number } {
  if (typeof value === "string") return redactJudgeString(value, custom);
  if (Array.isArray(value)) {
    let redactions = 0;
    const output = value.map((entry) => {
      const result = redactJudgeValue(entry, custom);
      redactions += result.redactions;
      return result.value;
    });
    return { value: output, redactions };
  }
  if (isRecord(value)) {
    let redactions = 0;
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SECRET_KEY_PATTERN.test(key) && entry !== null && entry !== undefined && entry !== "") {
        output[key] = "[REDACTED]";
        redactions += 1;
        continue;
      }
      const result = redactJudgeValue(entry, custom);
      output[key] = result.value;
      redactions += result.redactions;
    }
    return { value: output, redactions };
  }
  if (typeof value === "number" && !Number.isFinite(value)) return { value: null, redactions: 0 };
  return { value, redactions: 0 };
}

export function buildRedactedJudgePayload(input: {
  allowedFields: readonly string[] | JudgeDataPermissions | Record<string, unknown>;
  fields: Record<string, unknown>;
  redact?: boolean | ((value: string) => string);
}): RedactedJudgePayloadResult {
  const rawAllowed = Array.isArray(input.allowedFields)
    ? input.allowedFields
    : isRecord(input.allowedFields)
      ? readStoredDataPermissions(input.allowedFields).allowedFields
      : [];
  const allowed: string[] = [];
  for (const field of rawAllowed) {
    if (
      typeof field === "string" &&
      ALLOWED_JUDGE_FIELD_SET.has(field) &&
      !allowed.includes(field)
    ) {
      allowed.push(field);
    }
  }
  const allowedSet = new Set<string>(allowed);
  const fields = isRecord(input.fields) ? input.fields : {};
  const custom = typeof input.redact === "function" ? input.redact : undefined;
  const payload: Record<string, unknown> = {};
  const fieldsSent: string[] = [];
  const omittedFields: string[] = [];
  let redactions = 0;
  for (const key of Object.keys(fields)) {
    if (!allowedSet.has(key)) {
      omittedFields.push(key);
      continue;
    }
    const value = fields[key];
    if (value === undefined) continue;
    const result = redactJudgeValue(value, custom);
    payload[key] = result.value;
    fieldsSent.push(key);
    redactions += result.redactions;
  }
  return { payload, fieldsSent, redactions, omittedFields };
}

export async function resolveQualifiedJudge(
  db: Database,
  scope: CatalogScope,
  input: {
    graderRef?: string;
    rubricDigest: string;
    promptDigest: string;
    allowedFields: readonly string[];
  },
): Promise<{ connection: Record<string, unknown>; calibration: Record<string, unknown> }> {
  const rubricDigest = requireString(input.rubricDigest, "rubricDigest");
  const promptDigest = requireString(input.promptDigest, "promptDigest");
  if (!Array.isArray(input.allowedFields)) {
    throw new JudgeError(400, "JUDGE_INVALID_FIELDS", "allowedFields must be an array", {}, "allowedFields");
  }
  const graderRef = input.graderRef === undefined ? undefined : optionalString(input.graderRef, "graderRef");

  const connections = resultRows<Record<string, any>>(
    await db.query<Record<string, any>>(
      `select * from evaluation_judge_connections where ${scopeSql("", 1)} order by created_at desc, id asc`,
      [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
    ),
  );
  const calibrations = resultRows<Record<string, any>>(
    await db.query<Record<string, any>>(
      `select * from evaluation_judge_calibrations
       where ${scopeSql("", 1)} and status = 'qualified' and invalidated_at is null
       order by created_at desc, id asc`,
      [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
    ),
  );
  const connectionById = new Map<string, Record<string, any>>();
  for (const connection of connections) connectionById.set(String(connection.id), connection);

  const matches: Array<{ connection: Record<string, any>; calibration: Record<string, any> }> = [];
  for (const calibration of calibrations) {
    if (String(calibration.status) !== "qualified" || calibration.invalidated_at) continue;
    const connection = connectionById.get(String(calibration.judge_connection_id ?? calibration.judgeConnectionId ?? ""));
    if (!connection) continue;
    if (!connection.enabled) continue;
    const calibrationDigest = String(calibration.connection_config_digest ?? calibration.connectionConfigDigest ?? "");
    const connectionDigest = String(connection.config_digest ?? connection.configDigest ?? "");
    if (!calibrationDigest || calibrationDigest !== connectionDigest) continue;
    if (calibration.provider !== undefined && String(calibration.provider) !== String(connection.provider)) continue;
    if (calibration.model !== undefined && String(calibration.model) !== String(connection.model)) continue;
    const calibrationRubric = String(calibration.rubric_digest ?? calibration.rubricDigest ?? "");
    const calibrationPrompt = String(calibration.prompt_digest ?? calibration.promptDigest ?? "");
    if (calibrationRubric !== rubricDigest || calibrationPrompt !== promptDigest) continue;
    if (graderRef !== null && graderRef !== undefined) {
      const calibrationGraderRef = String(calibration.grader_ref ?? calibration.graderRef ?? "");
      if (calibrationGraderRef !== graderRef) continue;
    }
    matches.push({ connection, calibration });
  }

  if (matches.length === 0) {
    const anyEnabled = connections.some((connection) => Boolean(connection.enabled));
    if (!anyEnabled) {
      throw new JudgeError(
        409,
        "JUDGE_UNAVAILABLE",
        connections.length > 0
          ? "judge connection is disabled or unavailable in this scope"
          : "no judge connection is configured for this scope",
        { reason: connections.length > 0 ? "disabled" : "not_configured" },
      );
    }
    throw new JudgeError(
      409,
      "JUDGE_UNQUALIFIED",
      "no qualified judge calibration matches this rubric, prompt and connection configuration",
      { reason: "unqualified_or_changed" },
    );
  }

  let lastFieldError: unknown;
  for (const match of matches) {
    try {
      validateAllowedFields(match.connection.data_permissions ?? match.connection.dataPermissions ?? {}, input.allowedFields);
      return {
        connection: serializeJudgeConnection(match.connection),
        calibration: serializeJudgeCalibration(match.calibration),
      };
    } catch (error) {
      if (error instanceof JudgeError && matches.length > 1) {
        lastFieldError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastFieldError instanceof JudgeError
    ? lastFieldError
    : new JudgeError(403, "JUDGE_FIELD_NOT_ALLOWED", "requested judge fields are not permitted");
}

async function recordJudgeUsage(
  db: Database,
  input: {
    scope: CatalogScope;
    connectionId: string | null;
    calibrationId: string | null;
    evaluationRunId: string | null;
    evaluationTrialId: string | null;
    status: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    durationMs: number;
  },
): Promise<void> {
  await db.query(
    `insert into evaluation_judge_usage(
       id, tenant_id, project_id, environment_id, evaluation_run_id, evaluation_trial_id,
       judge_connection_id, calibration_id, status, input_tokens, output_tokens, cost_usd, duration_ms
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      randomUUID(),
      input.scope.tenantId,
      input.scope.projectId,
      input.scope.environmentId,
      input.evaluationRunId,
      input.evaluationTrialId,
      input.connectionId,
      input.calibrationId,
      input.status,
      Math.max(0, Math.trunc(input.inputTokens)) || 0,
      Math.max(0, Math.trunc(input.outputTokens)) || 0,
      Number.isFinite(input.costUsd) && input.costUsd >= 0 ? input.costUsd : 0,
      Math.max(0, Math.round(input.durationMs)) || 0,
    ],
  );
}

async function judgeUsageTotal(
  db: Database,
  sql: string,
  params: unknown[],
): Promise<number> {
  const row = await db.one<{ total?: string | number | null }>(sql, params);
  return Number(row?.total ?? 0) || 0;
}

function parseJudgeContent(content: string): unknown {
  const trimmed = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    }
    throw new Error("judge response content was not valid JSON");
  }
}

function parseJudgeProviderResponse(raw: unknown): {
  passed: boolean;
  rationale?: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
} {
  if (!isRecord(raw)) throw new Error("judge provider returned an invalid response");
  let candidate: unknown = raw;
  if (Array.isArray(raw.choices) && raw.choices.length > 0) {
    const first = raw.choices[0];
    if (isRecord(first)) {
      const message = isRecord(first.message) ? first.message : first;
      let content = message.content;
      if (Array.isArray(content)) {
        content = content
          .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : typeof part === "string" ? part : ""))
          .join("");
      }
      if (typeof content === "string") candidate = parseJudgeContent(content);
      else if (isRecord(content)) candidate = content;
    }
  }
  if (!isRecord(candidate) || typeof candidate.passed !== "boolean") {
    throw new Error("judge response did not include a boolean passed field");
  }
  const rationale = typeof candidate.rationale === "string" ? candidate.rationale : undefined;
  const usage = isRecord(raw.usage) ? raw.usage : {};
  const numberValue = (...values: unknown[]): number => {
    for (const value of values) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
      if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
        const parsed = Number(value);
        if (parsed >= 0) return parsed;
      }
    }
    return 0;
  };
  const inputTokens = numberValue(usage.prompt_tokens, usage.input_tokens, usage.promptTokens, usage.inputTokens);
  const outputTokens = numberValue(usage.completion_tokens, usage.output_tokens, usage.completionTokens, usage.outputTokens);
  const costUsd = numberValue(
    usage.costUsd,
    usage.cost_usd,
    usage.cost,
    raw.costUsd,
    (raw as Record<string, unknown>).cost_usd,
  );
  return {
    passed: candidate.passed,
    ...(rationale !== undefined ? { rationale } : {}),
    inputTokens,
    outputTokens,
    costUsd,
  };
}

async function resolveJudgeApiKey(
  db: Database,
  scope: CatalogScope,
  connection: Record<string, any>,
  connectionId: string,
  secretsKeyOverride?: string,
): Promise<string | undefined> {
  const directKey = readField(connection, "apiKey", "api_key");
  if (typeof directKey === "string" && directKey.trim()) return directKey.trim();
  let encrypted: string | null = null;
  const directEncrypted = readField(connection, "encryptedApiKey", "encrypted_api_key");
  if (typeof directEncrypted === "string" && directEncrypted) encrypted = directEncrypted;
  const secretsKey =
    secretsKeyOverride ??
    (typeof connection.secretsKey === "string" ? connection.secretsKey : undefined) ??
    process.env.JUDGE_SECRETS_KEY ??
    process.env.SECRETS_KEY ??
    process.env.KASITEK_SECRETS_KEY;
  if (!encrypted && secretsKey) {
    const row = await db.one<{ encrypted_api_key?: string | null }>(
      `select encrypted_api_key from evaluation_judge_connections where id = $1 and ${scopeSql("", 2)}`,
      [connectionId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
    );
    if (row && typeof row.encrypted_api_key === "string" && row.encrypted_api_key) {
      encrypted = row.encrypted_api_key;
    }
  }
  if (!encrypted) return undefined;
  if (!secretsKey) throw new Error("judge credential cannot be decrypted without a secrets key");
  return decryptUiSecret(secretsKey, encrypted);
}

export async function invokeJudgeRubric(
  db: Database,
  input: {
    scope: CatalogScope;
    judge: { connection: Record<string, any>; calibration: Record<string, any> };
    fields: Record<string, unknown>;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    secretsKey?: string;
    evaluationRunId?: string | null;
    evaluationTrialId?: string | null;
  },
): Promise<{ passed: boolean; rationale?: string }> {
  const { scope } = input;
  const connection = isRecord(input.judge?.connection) ? input.judge.connection : {};
  const calibration = isRecord(input.judge?.calibration) ? input.judge.calibration : {};
  const connectionId = connection.id === undefined || connection.id === null ? "" : String(connection.id);
  const calibrationId = calibration.id === undefined || calibration.id === null ? null : String(calibration.id);
  if (!connectionId) throw new JudgeError(409, "JUDGE_UNAVAILABLE", "judge connection is missing an id");
  if (connection.enabled === false) {
    throw new JudgeError(409, "JUDGE_UNAVAILABLE", "judge connection is disabled");
  }
  if (calibration.status !== undefined && String(calibration.status) !== "qualified") {
    throw new JudgeError(409, "JUDGE_UNQUALIFIED", "judge calibration is not qualified");
  }
  if (calibration.invalidated_at || calibration.invalidatedAt) {
    throw new JudgeError(409, "JUDGE_UNQUALIFIED", "judge calibration has been invalidated");
  }
  const calibrationDigest = readField(calibration, "connectionConfigDigest", "connection_config_digest");
  const connectionDigest = readField(connection, "configDigest", "config_digest");
  if (
    calibrationDigest !== undefined &&
    connectionDigest !== undefined &&
    String(calibrationDigest) !== String(connectionDigest)
  ) {
    throw new JudgeError(409, "JUDGE_UNQUALIFIED", "judge calibration does not match the current connection configuration");
  }

  const timeoutMs = input.timeoutMs === undefined ? 15_000 : input.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new JudgeError(400, "JUDGE_INVALID_TIMEOUT", "timeoutMs must be a positive number", {}, "timeoutMs");
  }

  const permissions = readStoredDataPermissions(
    connection.dataPermissions ?? connection.data_permissions ?? {},
  );
  let allowedFields: readonly string[] = permissions.allowedFields;
  if (
    allowedFields.length === 0 &&
    connection.dataPermissions === undefined &&
    connection.data_permissions === undefined
  ) {
    const calibrationAllowed = readField(calibration, "allowedFields", "allowed_fields");
    if (Array.isArray(calibrationAllowed)) {
      allowedFields = calibrationAllowed.filter((field): field is string => typeof field === "string");
    }
  }

  const rawFields = isRecord(input.fields) ? input.fields : {};
  const preparedFields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawFields)) {
    if (key === "toolCalls" && Array.isArray(value) && permissions.allowToolArguments !== true) {
      preparedFields[key] = value.map((call) => {
        if (!isRecord(call)) return call;
        const stripped: Record<string, unknown> = {};
        for (const [callKey, callValue] of Object.entries(call)) {
          if (callKey !== "arguments" && callKey !== "args" && callKey !== "argumentsJson") {
            stripped[callKey] = callValue;
          }
        }
        return stripped;
      });
    } else {
      preparedFields[key] = value;
    }
  }
  const redacted = buildRedactedJudgePayload({
    allowedFields,
    fields: preparedFields,
    redact: permissions.requireRedaction !== false,
  });

  const budget = readStoredBudget(connection.budget ?? {});
  const evaluationRunId = input.evaluationRunId ?? null;
  const evaluationTrialId = input.evaluationTrialId ?? null;

  const recordUsage = async (
    status: string,
    usage: { inputTokens: number; outputTokens: number; costUsd: number; durationMs: number },
  ): Promise<void> => {
    await recordJudgeUsage(db, {
      scope,
      connectionId: connectionId || null,
      calibrationId,
      evaluationRunId,
      evaluationTrialId,
      status,
      ...usage,
    });
  };
  const recordBlocked = async (): Promise<void> => {
    try {
      await recordUsage("budget_exceeded", { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 });
    } catch {
      // A ledger failure must not mask the budget decision.
    }
  };

  if (budget.maxUsdPerRun !== undefined) {
    if (budget.maxUsdPerRun <= 0) {
      await recordBlocked();
      throw new JudgeError(409, "JUDGE_BUDGET_EXCEEDED", "judge per-run budget is exhausted", {
        budget: "maxUsdPerRun",
        maxUsdPerRun: budget.maxUsdPerRun,
        spentUsd: 0,
      });
    }
    let spentUsd: number;
    if (evaluationRunId) {
      spentUsd = await judgeUsageTotal(
        db,
        `select coalesce(sum(cost_usd), 0) as total from evaluation_judge_usage
         where tenant_id = $1 and evaluation_run_id = $2 and judge_connection_id = $3`,
        [scope.tenantId, evaluationRunId, connectionId],
      );
    } else if (evaluationTrialId) {
      spentUsd = await judgeUsageTotal(
        db,
        `select coalesce(sum(cost_usd), 0) as total from evaluation_judge_usage
         where tenant_id = $1 and evaluation_trial_id = $2 and judge_connection_id = $3`,
        [scope.tenantId, evaluationTrialId, connectionId],
      );
    } else {
      spentUsd = await judgeUsageTotal(
        db,
        `select coalesce(sum(cost_usd), 0) as total from evaluation_judge_usage
         where tenant_id = $1 and judge_connection_id = $2
           and created_at >= date_trunc('day', now())`,
        [scope.tenantId, connectionId],
      );
    }
    if (spentUsd >= budget.maxUsdPerRun) {
      await recordBlocked();
      throw new JudgeError(409, "JUDGE_BUDGET_EXCEEDED", "judge per-run budget is exhausted", {
        budget: "maxUsdPerRun",
        maxUsdPerRun: budget.maxUsdPerRun,
        spentUsd,
      });
    }
  }
  if (budget.maxUsdPerDay !== undefined) {
    if (budget.maxUsdPerDay <= 0) {
      await recordBlocked();
      throw new JudgeError(409, "JUDGE_BUDGET_EXCEEDED", "judge daily budget is exhausted", {
        budget: "maxUsdPerDay",
        maxUsdPerDay: budget.maxUsdPerDay,
        spentUsd: 0,
      });
    }
    const spentUsd = await judgeUsageTotal(
      db,
      `select coalesce(sum(cost_usd), 0) as total from evaluation_judge_usage
       where tenant_id = $1 and judge_connection_id = $2
         and created_at >= date_trunc('day', now())`,
      [scope.tenantId, connectionId],
    );
    if (spentUsd >= budget.maxUsdPerDay) {
      await recordBlocked();
      throw new JudgeError(409, "JUDGE_BUDGET_EXCEEDED", "judge daily budget is exhausted", {
        budget: "maxUsdPerDay",
        maxUsdPerDay: budget.maxUsdPerDay,
        spentUsd,
      });
    }
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const controller = new AbortController();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const runProviderCall = async (): Promise<{
    passed: boolean;
    rationale?: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  }> => {
    const provider = String(connection.provider ?? "");
    const baseUrlRaw = readField(connection, "baseUrl", "base_url");
    let baseUrl = typeof baseUrlRaw === "string" ? baseUrlRaw.trim() : "";
    if (!baseUrl) {
      const preset = getModelProviderPreset(provider);
      baseUrl = preset?.defaultBaseUrl ?? "";
    }
    if (!baseUrl) throw new Error(`judge provider "${provider}" has no base URL configured`);
    const endpoint = /\/chat\/completions$/i.test(baseUrl)
      ? baseUrl
      : `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const apiKey = await resolveJudgeApiKey(db, scope, connection, connectionId, input.secretsKey);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const rubricDigest = readField(calibration, "rubricDigest", "rubric_digest") ?? null;
    const promptDigest = readField(calibration, "promptDigest", "prompt_digest") ?? null;
    const graderRef = readField(calibration, "graderRef", "grader_ref") ?? null;
    const body = {
      model: String(connection.model ?? ""),
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            'You are an evaluation rubric judge. Grade the provided redacted fields against the rubric and reply with strict JSON only: {"passed": boolean, "rationale": string}.',
        },
        {
          role: "user",
          content: JSON.stringify({
            rubricDigest,
            promptDigest,
            graderRef,
            fields: redacted.payload,
          }),
        },
      ],
    };
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response || typeof response !== "object") {
      throw new Error("judge provider returned no response");
    }
    const responseRecord = response as unknown as Record<string, unknown>;
    const statusCode = typeof responseRecord.status === "number" ? responseRecord.status : 0;
    const ok =
      typeof responseRecord.ok === "boolean" ? responseRecord.ok : statusCode > 0 ? statusCode < 400 : true;
    if (!ok) throw new Error(`judge provider returned HTTP ${statusCode}`);
    const raw = await (response as { json(): Promise<unknown> }).json();
    return parseJudgeProviderResponse(raw);
  };

  try {
    const operation = runProviderCall();
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        try {
          controller.abort();
        } catch {
          // ignore abort errors
        }
        reject(new Error(`judge request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const parsed = await Promise.race([operation, timeoutPromise]);
    const durationMs = Math.max(0, Math.round(Date.now() - startedAt));
    await recordUsage("recorded", {
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
      costUsd: parsed.costUsd,
      durationMs,
    });
    return {
      passed: parsed.passed,
      ...(parsed.rationale !== undefined ? { rationale: parsed.rationale } : {}),
    };
  } catch (error) {
    const durationMs = Math.max(0, Math.round(Date.now() - startedAt));
    try {
      await recordUsage("failed", { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs });
    } catch {
      // Preserve the JUDGE_UNAVAILABLE outcome even if the ledger write fails.
    }
    const rawMessage = error instanceof Error ? error.message : String(error);
    const isTimeout = timedOut || controller.signal.aborted || /timed?\s*out|abort/i.test(rawMessage);
    const message = isTimeout
      ? `judge request timed out after ${timeoutMs}ms`
      : `judge provider unavailable: ${redactSecrets(rawMessage).slice(0, 300)}`;
    if (error instanceof JudgeError && error.status === 503) throw error;
    throw new JudgeError(503, "JUDGE_UNAVAILABLE", message, {
      reason: isTimeout ? "timeout" : "provider_error",
    });
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  }
}

// ---------------------------------------------------------------------------
// Grade application
// ---------------------------------------------------------------------------

function judgeOutcomeIsQualified(outcome: JudgeGradeOutcome | null | undefined): boolean {
  if (!outcome || typeof outcome !== "object") return false;
  if (outcome.qualified === false || outcome.unavailable === true || outcome.available === false || outcome.error) return false;
  if (typeof outcome.passed !== "boolean") return false;
  const status = typeof outcome.status === "string" ? outcome.status.toLowerCase() : undefined;
  if (
    status &&
    ["unavailable", "failed", "rejected", "unqualified", "invalidated", "timeout", "error", "blocked", "budget_exceeded"].includes(status)
  ) {
    return false;
  }
  if (outcome.qualified === true) return true;
  if (status && ["qualified", "recorded", "succeeded", "success", "completed", "passed", "ok"].includes(status)) {
    return true;
  }
  return status === undefined;
}

export function applyJudgeGrade(
  grades: ReadonlyArray<LocalGrade | JudgeGrade | Record<string, unknown>>,
  judgeOutcome: JudgeGradeOutcome | null | undefined,
  options: { hardGateViolations?: number } = {},
): ApplyJudgeGradeResult {
  const qualified = judgeOutcomeIsQualified(judgeOutcome);
  const judgePassed = qualified && judgeOutcome?.passed === true;
  const judgeMessage =
    typeof judgeOutcome?.rationale === "string" && judgeOutcome.rationale
      ? judgeOutcome.rationale
      : typeof judgeOutcome?.message === "string" && judgeOutcome.message
        ? judgeOutcome.message
        : typeof judgeOutcome?.error === "string" && judgeOutcome.error
          ? judgeOutcome.error
          : undefined;

  const updated: Array<Record<string, any>> = grades.map((rawGrade) => {
    const grade = { ...(rawGrade as unknown as Record<string, any>) } as Record<string, any>;
    if (grade.required === undefined) grade.required = true;
    const type = String(grade.type ?? "");
    const status = String(grade.status ?? "");
    const replaceable = type === "llm_rubric" && (status === "unsupported" || status === "pending");
    if (!replaceable) return grade;
    if (qualified) {
      return {
        ...grade,
        type: "llm_rubric",
        status: judgePassed ? "passed" : "failed",
        passed: judgePassed,
        message: judgeMessage ?? (judgePassed ? "ok" : "judge rubric failed"),
        ...(judgeOutcome?.rationale !== undefined ? { rationale: judgeOutcome.rationale } : {}),
      };
    }
    return {
      ...grade,
      type: "llm_rubric",
      status: "unsupported",
      passed: false,
      message: judgeMessage ?? "judge unavailable",
    };
  });

  let deterministicFailure = false;
  let allPassed = true;
  for (const grade of updated) {
    if (grade.required === false && grade.type === "llm_rubric") continue;
    const gradePassed = grade.passed === true && grade.status === "passed";
    if (!gradePassed) {
      allPassed = false;
      if (grade.type !== "llm_rubric") deterministicFailure = true;
    }
  }
  const hardGateViolationsRaw = options?.hardGateViolations ?? 0;
  const hardGateViolations =
    typeof hardGateViolationsRaw === "number" && Number.isFinite(hardGateViolationsRaw)
      ? Math.max(0, Math.trunc(hardGateViolationsRaw))
      : 0;
  const passed = hardGateViolations === 0 && !deterministicFailure && allPassed;
  const requiredGrades = updated.filter((grade) => grade.required !== false);
  const scoredGrades = requiredGrades.length > 0 ? requiredGrades : updated;
  const passedCount = scoredGrades.filter((grade) => grade.passed === true && grade.status === "passed").length;
  const score = scoredGrades.length === 0 ? 0 : passedCount / scoredGrades.length;
  return { grades: updated as unknown as LocalGrade[], score, passed, hardGateViolations };
}
