import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { JsonValue } from "@kasitek/runtime";
import type { PoolClient } from "pg";
import type { Database } from "../../db/src/db.js";
import { redactSecrets } from "./security.js";

/**
 * Outbound authenticated private application connector pilot (AGT-52).
 *
 * Connectors never receive inbound URLs or network callbacks from the
 * control plane. A connector host enrolls once with a one-time-revealed
 * enrollment token, exchanges it for a short-lived session token, and then
 * polls for allowlisted work using that authenticated session. Results are
 * persisted here; the execution path only talks to PostgreSQL and never falls
 * back to direct HTTP or MCP calls.
 */

export type ConnectorCapabilityEffect = "read" | "write";

export interface PilotConnectorCapability {
  service: string;
  capability: string;
  effect: ConnectorCapabilityEffect;
}

/** The complete pilot capability allowlist. Nothing else may be registered. */
export const PILOT_CONNECTOR_CAPABILITIES: PilotConnectorCapability[] = [
  { service: "field-manager", capability: "availability", effect: "read" },
  { service: "field-manager", capability: "create_job", effect: "write" },
];

export const PRIVATE_CONNECTOR_PREFIX = "pcs_";
export const ENROLLMENT_PREFIX = "pce_";

const PILOT_ALLOWED_SERVICES = new Set(PILOT_CONNECTOR_CAPABILITIES.map((entry) => entry.service));
const ENROLLMENT_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_SESSION_TTL_SECONDS = 600;
const MIN_SESSION_TTL_SECONDS = 60;
const MAX_SESSION_TTL_SECONDS = 3600;
const DEFAULT_LEASE_SECONDS = 30;
const MIN_LEASE_SECONDS = 1;
const MAX_LEASE_SECONDS = 3600;
const DEFAULT_INVOCATION_TIMEOUT_MS = 30_000;
const MIN_INVOCATION_TIMEOUT_MS = 100;
const MAX_INVOCATION_TIMEOUT_MS = 300_000;
const DEFAULT_POLL_INTERVAL_MS = 25;
const MAX_POLL_INTERVAL_MS = 10_000;
const MAX_JSON_PAYLOAD_BYTES = 256 * 1024;
const DEFAULT_CLAIM_LIMIT = 10;
const MAX_CLAIM_LIMIT = 100;

export class PrivateConnectorError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(statusCode: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "PrivateConnectorError";
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export interface PrivateConnectorScope {
  tenantId: string;
  projectId?: string | null;
  environmentId?: string | null;
  legacyDefault?: boolean;
}

interface NormalizedScope {
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  legacyDefault: boolean;
}

export interface ConnectorCapabilityInput {
  service?: string;
  capability: string;
  effect?: string;
}

export type ConnectorCapabilitySelection = ConnectorCapabilityInput | string;

export interface PrivateConnectorView {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  name: string;
  hostLabel: string | null;
  allowedServices: string[];
  capabilities: PilotConnectorCapability[];
  status: "active" | "disabled" | "revoked";
  revision: number;
  lastSeenAt: string | null;
  lastHeartbeatAt: string | null;
  createdByPrincipalId: string | null;
  disabledAt: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  enrollmentExpiresAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ConnectorSessionView {
  id: string;
  tenantId: string;
  connectorId: string;
  expiresAt: string | null;
  revokedAt: string | null;
  replacedBySessionId: string | null;
  lastHeartbeatAt: string | null;
  lastPollAt: string | null;
  createdAt: string | null;
}

export interface ConnectorInvocationReceipt {
  invocationId: string;
  connectorId: string;
  capability: string;
  status: "completed" | "failed";
  result: JsonValue | null;
  error: unknown;
  resultReceivedAt: string | null;
  attempts: number;
}

export interface ConnectorClaimedInvocation {
  id: string;
  tenantId: string;
  connectorId: string;
  capability: string;
  service: string;
  effect: ConnectorCapabilityEffect;
  toolName: string | null;
  runId: string | null;
  sessionId: string | null;
  idempotencyKey: string;
  arguments: unknown;
  status: "claimed";
  attempts: number;
  claimedBySessionId: string;
  leaseExpiresAt: string | null;
  requestExpiresAt: string | null;
  createdAt: string | null;
}

interface ConnectorRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  name: string;
  host_label: string | null;
  allowed_services: unknown;
  status: "active" | "disabled" | "revoked";
  enrollment_token_hash: string;
  enrollment_expires_at: Date | string;
  revision: number | string;
  last_seen_at: Date | string | null;
  last_heartbeat_at: Date | string | null;
  created_by_principal_id: string | null;
  disabled_at: Date | string | null;
  revoked_at: Date | string | null;
  revoke_reason: string | null;
  created_at: Date | string | null;
  updated_at: Date | string | null;
}

interface ConnectorCapabilityRow {
  connector_id: string;
  tenant_id: string;
  service: string;
  capability: string;
  effect: ConnectorCapabilityEffect;
}

interface ConnectorSessionRow {
  id: string;
  tenant_id: string;
  connector_id: string;
  token_hash: string;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  replaced_by_session_id: string | null;
  last_heartbeat_at: Date | string | null;
  last_poll_at: Date | string | null;
  created_at: Date | string | null;
}

interface ConnectorInvocationRow {
  id: string;
  tenant_id: string;
  connector_id: string;
  capability: string;
  tool_name: string | null;
  run_id: string | null;
  session_id: string | null;
  idempotency_key: string;
  arguments: unknown;
  status: "pending" | "claimed" | "completed" | "failed" | "expired" | "cancelled";
  attempts: number | string;
  claimed_by_session_id: string | null;
  lease_expires_at: Date | string | null;
  request_expires_at: Date | string;
  result: unknown;
  error: unknown;
  result_received_at: Date | string | null;
  created_at: Date | string | null;
  updated_at: Date | string | null;
}

type QueryRunner = Database | PoolClient;

function isDatabase(runner: QueryRunner): runner is Database {
  return typeof (runner as Database).tx === "function";
}

async function sqlRows<T extends object = Record<string, unknown>>(
  runner: QueryRunner,
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  if (isDatabase(runner)) return runner.query<T>(text, values);
  const result = await runner.query(text, values);
  return result.rows as T[];
}

async function sqlOne<T extends object = Record<string, unknown>>(
  runner: QueryRunner,
  text: string,
  values: unknown[] = [],
): Promise<T | undefined> {
  return (await sqlRows<T>(runner, text, values))[0];
}

async function withTx<T>(db: Database, fn: (runner: QueryRunner) => Promise<T>): Promise<T> {
  return db.tx(async (client) => fn(client));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }
  return null;
}

function toTime(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") {
    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === "23505",
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rejectUnknownProperties(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new PrivateConnectorError(
        400,
        "INVALID_CONNECTOR_INPUT",
        `${label} contains unsupported property "${key}".`,
        { field: key },
      );
    }
  }
}

function inputObject(
  input: unknown,
  allowed: readonly string[],
  label: string,
): Record<string, unknown> {
  if (!isRecord(input)) {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", `${label} must be an object.`);
  }
  rejectUnknownProperties(input, allowed, label);
  return input;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", `${field} is required.`, {
      field,
    });
  }
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", `${field} must be a string.`, {
      field,
    });
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeHostLabel(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "hostLabel must be a string or null.", {
      field: "hostLabel",
    });
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function validateScope(raw: unknown): NormalizedScope {
  if (!isRecord(raw)) {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "scope must be an object.");
  }
  const tenantId = typeof raw.tenantId === "string" ? raw.tenantId.trim() : "";
  if (!tenantId) {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "scope.tenantId is required.");
  }
  const parseOptional = (value: unknown, field: string): string | null => {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") {
      throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", `scope.${field} must be a string or null.`);
    }
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  };
  const projectId = parseOptional(raw.projectId, "projectId");
  const environmentId = parseOptional(raw.environmentId, "environmentId");
  if (raw.legacyDefault !== undefined && typeof raw.legacyDefault !== "boolean") {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "scope.legacyDefault must be a boolean.");
  }
  return {
    tenantId,
    projectId,
    environmentId,
    legacyDefault: raw.legacyDefault === true,
  };
}

function parseStringArray(value: unknown): string[] {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function rowInScope(row: ConnectorRow, scope: NormalizedScope): boolean {
  if (row.tenant_id !== scope.tenantId) return false;
  const rowProject = row.project_id ?? null;
  const rowEnvironment = row.environment_id ?? null;
  if (rowProject === scope.projectId && rowEnvironment === scope.environmentId) return true;
  return scope.legacyDefault && rowProject === null && rowEnvironment === null;
}

function serializeCapability(row: ConnectorCapabilityRow): PilotConnectorCapability {
  return { service: row.service, capability: row.capability, effect: row.effect };
}

function serializeConnector(
  row: ConnectorRow,
  capabilities: ConnectorCapabilityRow[],
): PrivateConnectorView {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    hostLabel: row.host_label ?? null,
    allowedServices: parseStringArray(row.allowed_services),
    capabilities: capabilities.map(serializeCapability),
    status: row.status,
    revision: Number(row.revision),
    lastSeenAt: iso(row.last_seen_at),
    lastHeartbeatAt: iso(row.last_heartbeat_at),
    createdByPrincipalId: row.created_by_principal_id ?? null,
    disabledAt: iso(row.disabled_at),
    revokedAt: iso(row.revoked_at),
    revokeReason: row.revoke_reason ?? null,
    enrollmentExpiresAt: iso(row.enrollment_expires_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

async function capabilitiesForConnector(
  runner: QueryRunner,
  tenantId: string,
  connectorId: string,
): Promise<ConnectorCapabilityRow[]> {
  return sqlRows<ConnectorCapabilityRow>(
    runner,
    `select connector_id, tenant_id, service, capability, effect
     from private_connector_capabilities
     where tenant_id = $1 and connector_id = $2
     order by service asc, capability asc`,
    [tenantId, connectorId],
  );
}

async function serializeConnectorWithCapabilities(
  runner: QueryRunner,
  row: ConnectorRow,
): Promise<PrivateConnectorView> {
  return serializeConnector(row, await capabilitiesForConnector(runner, row.tenant_id, row.id));
}

function serializeSession(row: ConnectorSessionRow): ConnectorSessionView {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    connectorId: row.connector_id,
    expiresAt: iso(row.expires_at),
    revokedAt: iso(row.revoked_at),
    replacedBySessionId: row.replaced_by_session_id ?? null,
    lastHeartbeatAt: iso(row.last_heartbeat_at),
    lastPollAt: iso(row.last_poll_at),
    createdAt: iso(row.created_at),
  };
}

function assertConnectorActive(row: ConnectorRow): void {
  if (row.status === "revoked") {
    throw new PrivateConnectorError(403, "CONNECTOR_REVOKED", "Private connector has been revoked.");
  }
  if (row.status === "disabled") {
    throw new PrivateConnectorError(403, "CONNECTOR_DISABLED", "Private connector is disabled.");
  }
  if (row.status !== "active") {
    throw new PrivateConnectorError(403, "CONNECTOR_DISABLED", "Private connector is not active.");
  }
}

async function requireConnectorInScope(
  runner: QueryRunner,
  scope: NormalizedScope,
  connectorId: string,
  options: { forUpdate?: boolean } = {},
): Promise<ConnectorRow> {
  const row = await sqlOne<ConnectorRow>(
    runner,
    `select * from private_connectors where id = $1${options.forUpdate ? " for update" : ""}`,
    [connectorId],
  );
  if (!row) {
    throw new PrivateConnectorError(404, "NOT_FOUND", "Private connector not found.");
  }
  if (row.tenant_id !== scope.tenantId) {
    throw new PrivateConnectorError(
      403,
      "CONNECTOR_TENANT_MISMATCH",
      "Private connector belongs to a different tenant.",
    );
  }
  if (!rowInScope(row, scope)) {
    throw new PrivateConnectorError(404, "NOT_FOUND", "Private connector not found.");
  }
  return row;
}

function findPilotCapability(
  capability: string,
  service?: string,
): PilotConnectorCapability | undefined {
  const entry = PILOT_CONNECTOR_CAPABILITIES.find((candidate) => candidate.capability === capability);
  if (!entry) return undefined;
  if (service !== undefined && service !== entry.service) return undefined;
  return entry;
}

function resolveCapabilityEntry(
  service: string | undefined,
  capabilityValue: string,
  effect: string | undefined,
  statusCode: number,
): PilotConnectorCapability {
  const capability = capabilityValue.trim();
  if (!capability) {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "capability is required.", {
      field: "capabilities",
    });
  }
  const serviceValue = service?.trim();
  if (serviceValue && !PILOT_ALLOWED_SERVICES.has(serviceValue)) {
    throw new PrivateConnectorError(
      statusCode,
      "CONNECTOR_DESTINATION_UNREGISTERED",
      `Service "${serviceValue}" is not a registered connector destination.`,
      { field: "capabilities" },
    );
  }
  const entry = PILOT_CONNECTOR_CAPABILITIES.find((candidate) => candidate.capability === capability);
  if (!entry) {
    throw new PrivateConnectorError(
      statusCode,
      "CONNECTOR_CAPABILITY_NOT_ALLOWED",
      `Capability "${capability}" is not allowlisted for the private connector pilot.`,
      { field: "capabilities" },
    );
  }
  if (serviceValue && serviceValue !== entry.service) {
    throw new PrivateConnectorError(
      statusCode,
      "CONNECTOR_CAPABILITY_NOT_ALLOWED",
      `Capability "${capability}" is not allowlisted for service "${serviceValue}".`,
      { field: "capabilities" },
    );
  }
  if (effect !== undefined && effect !== entry.effect) {
    throw new PrivateConnectorError(
      statusCode,
      "CONNECTOR_CAPABILITY_NOT_ALLOWED",
      `Capability "${capability}" must keep its allowlisted "${entry.effect}" effect.`,
      { field: "capabilities" },
    );
  }
  return { service: entry.service, capability: entry.capability, effect: entry.effect };
}

function parseCapabilitiesInput(
  raw: unknown,
  statusCode = 400,
): PilotConnectorCapability[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new PrivateConnectorError(
      statusCode,
      "CONNECTOR_CAPABILITY_NOT_ALLOWED",
      "At least one allowlisted connector capability is required.",
      { field: "capabilities" },
    );
  }
  const capabilities: PilotConnectorCapability[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    let service: string | undefined;
    let capability: string;
    let effect: string | undefined;
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (!trimmed) {
        throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "capability entries must be non-empty.", {
          field: "capabilities",
        });
      }
      const separator = trimmed.indexOf(":");
      if (separator > 0) {
        service = trimmed.slice(0, separator);
        capability = trimmed.slice(separator + 1);
      } else {
        capability = trimmed;
      }
    } else if (isRecord(entry)) {
      rejectUnknownProperties(entry, ["service", "capability", "effect"], "capability");
      if (typeof entry.capability !== "string" || !entry.capability.trim()) {
        throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "capability is required.", {
          field: "capabilities",
        });
      }
      capability = entry.capability;
      if (entry.service !== undefined) {
        if (typeof entry.service !== "string") {
          throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "capability.service must be a string.", {
            field: "capabilities",
          });
        }
        service = entry.service;
      }
      if (entry.effect !== undefined) {
        if (typeof entry.effect !== "string") {
          throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "capability.effect must be a string.", {
            field: "capabilities",
          });
        }
        effect = entry.effect;
      }
    } else {
      throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "capabilities entries are invalid.", {
        field: "capabilities",
      });
    }
    const canonical = resolveCapabilityEntry(service, capability, effect, statusCode);
    if (seen.has(canonical.capability)) {
      throw new PrivateConnectorError(
        400,
        "INVALID_CONNECTOR_INPUT",
        `Duplicate connector capability "${canonical.capability}".`,
        { field: "capabilities" },
      );
    }
    seen.add(canonical.capability);
    capabilities.push(canonical);
  }
  return capabilities;
}

function parseAllowedServicesInput(raw: unknown, statusCode = 400): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new PrivateConnectorError(
      statusCode,
      "CONNECTOR_DESTINATION_UNREGISTERED",
      "At least one allowlisted connector service is required.",
      { field: "allowedServices" },
    );
  }
  const services: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new PrivateConnectorError(
        400,
        "INVALID_CONNECTOR_INPUT",
        "allowedServices entries must be non-empty strings.",
        { field: "allowedServices" },
      );
    }
    const service = entry.trim();
    if (!PILOT_ALLOWED_SERVICES.has(service)) {
      throw new PrivateConnectorError(
        statusCode,
        "CONNECTOR_DESTINATION_UNREGISTERED",
        `Service "${service}" is not a registered connector destination.`,
        { field: "allowedServices" },
      );
    }
    if (!services.includes(service)) services.push(service);
  }
  return services;
}

function normalizeSessionTtl(ttlSeconds: unknown): number {
  if (typeof ttlSeconds !== "number" || !Number.isFinite(ttlSeconds)) {
    return DEFAULT_SESSION_TTL_SECONDS;
  }
  return Math.min(
    MAX_SESSION_TTL_SECONDS,
    Math.max(MIN_SESSION_TTL_SECONDS, Math.trunc(ttlSeconds)),
  );
}

function normalizeLeaseSeconds(leaseSeconds: unknown): number {
  if (typeof leaseSeconds !== "number" || !Number.isFinite(leaseSeconds)) {
    return DEFAULT_LEASE_SECONDS;
  }
  return Math.min(MAX_LEASE_SECONDS, Math.max(MIN_LEASE_SECONDS, Math.trunc(leaseSeconds)));
}

function normalizeTimeoutMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_INVOCATION_TIMEOUT_MS;
  }
  return Math.min(
    MAX_INVOCATION_TIMEOUT_MS,
    Math.max(MIN_INVOCATION_TIMEOUT_MS, Math.trunc(value)),
  );
}

function normalizePollIntervalMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_POLL_INTERVAL_MS;
  }
  return Math.min(MAX_POLL_INTERVAL_MS, Math.max(1, Math.trunc(value)));
}

function normalizeClaimLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_CLAIM_LIMIT;
  return Math.min(MAX_CLAIM_LIMIT, Math.max(1, Math.trunc(value)));
}

export function generateEnrollmentToken(): string {
  return `${ENROLLMENT_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function generateSessionToken(): string {
  return `${PRIVATE_CONNECTOR_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function hashConnectorSecret(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function hashesEqual(storedHash: string, providedHash: string): boolean {
  const stored = Buffer.from(storedHash, "hex");
  const provided = Buffer.from(providedHash, "hex");
  if (stored.length === 0 || stored.length !== provided.length) return false;
  return timingSafeEqual(stored, provided);
}

async function requireActiveScopedConnector(
  runner: QueryRunner,
  scope: NormalizedScope,
  connectorId: string,
  lock = false,
): Promise<ConnectorRow> {
  const row = await requireConnectorInScope(runner, scope, connectorId, { forUpdate: lock });
  assertConnectorActive(row);
  return row;
}

async function requireConnectorCapability(
  runner: QueryRunner,
  connector: ConnectorRow,
  capabilityValue: string,
  statusCode = 403,
): Promise<PilotConnectorCapability> {
  const capability = capabilityValue.trim();
  const allowlisted = PILOT_CONNECTOR_CAPABILITIES.find((entry) => entry.capability === capability);
  if (!allowlisted) {
    throw new PrivateConnectorError(
      statusCode,
      "CONNECTOR_CAPABILITY_NOT_ALLOWED",
      `Capability "${capability}" is not allowlisted for the private connector pilot.`,
    );
  }
  const allowedServices = parseStringArray(connector.allowed_services);
  if (!allowedServices.includes(allowlisted.service)) {
    throw new PrivateConnectorError(
      statusCode,
      "CONNECTOR_DESTINATION_UNREGISTERED",
      `Service "${allowlisted.service}" is not an allowed destination for this connector.`,
    );
  }
  const row = await sqlOne<ConnectorCapabilityRow>(
    runner,
    `select connector_id, tenant_id, service, capability, effect
     from private_connector_capabilities
     where connector_id = $1 and tenant_id = $2 and capability = $3`,
    [connector.id, connector.tenant_id, allowlisted.capability],
  );
  if (!row || row.service !== allowlisted.service || row.effect !== allowlisted.effect) {
    throw new PrivateConnectorError(
      statusCode,
      "CONNECTOR_CAPABILITY_NOT_ALLOWED",
      `Capability "${allowlisted.capability}" is not granted to this connector.`,
    );
  }
  return { service: allowlisted.service, capability: allowlisted.capability, effect: allowlisted.effect };
}

async function authenticateSessionRow(
  runner: QueryRunner,
  sessionToken: unknown,
  options: { lockSession?: boolean; lockConnector?: boolean } = {},
): Promise<{ session: ConnectorSessionRow; connector: ConnectorRow; capabilities: ConnectorCapabilityRow[] }> {
  if (typeof sessionToken !== "string" || !sessionToken.trim()) {
    throw new PrivateConnectorError(401, "CONNECTOR_INVALID_TOKEN", "Invalid connector session token.");
  }
  const tokenHash = hashConnectorSecret(sessionToken);
  const session = await sqlOne<ConnectorSessionRow>(
    runner,
    `select * from private_connector_sessions where token_hash = $1${options.lockSession ? " for update" : ""}`,
    [tokenHash],
  );
  if (!session) {
    throw new PrivateConnectorError(401, "CONNECTOR_INVALID_TOKEN", "Invalid connector session token.");
  }
  const connector = await sqlOne<ConnectorRow>(
    runner,
    `select * from private_connectors where id = $1 and tenant_id = $2${options.lockConnector ? " for update" : ""}`,
    [session.connector_id, session.tenant_id],
  );
  if (!connector) {
    throw new PrivateConnectorError(401, "CONNECTOR_INVALID_TOKEN", "Invalid connector session token.");
  }
  if (connector.status === "revoked") {
    throw new PrivateConnectorError(403, "CONNECTOR_REVOKED", "Private connector has been revoked.");
  }
  if (connector.status === "disabled") {
    throw new PrivateConnectorError(403, "CONNECTOR_DISABLED", "Private connector is disabled.");
  }
  if (connector.status !== "active") {
    throw new PrivateConnectorError(403, "CONNECTOR_DISABLED", "Private connector is not active.");
  }
  if (session.revoked_at !== null && session.revoked_at !== undefined) {
    throw new PrivateConnectorError(401, "CONNECTOR_INVALID_TOKEN", "Invalid connector session token.");
  }
  if (toTime(session.expires_at) <= Date.now()) {
    throw new PrivateConnectorError(401, "CONNECTOR_SESSION_EXPIRED", "Connector session has expired.");
  }
  const capabilities = await capabilitiesForConnector(runner, connector.tenant_id, connector.id);
  return { session, connector, capabilities };
}

export interface CreatePrivateConnectorInput {
  scope: PrivateConnectorScope;
  principalId: string;
  name: string;
  hostLabel?: string | null;
  allowedServices?: ReadonlyArray<string>;
  capabilities?: ReadonlyArray<ConnectorCapabilitySelection>;
}

export interface PrivateConnectorCreateResult {
  connector: PrivateConnectorView;
  enrollmentToken: string;
  enrollmentExpiresAt: string;
}

export async function createPrivateConnector(
  db: Database,
  input: CreatePrivateConnectorInput,
): Promise<PrivateConnectorCreateResult> {
  const record = inputObject(
    input,
    ["scope", "principalId", "name", "hostLabel", "allowedServices", "capabilities"],
    "private connector",
  );
  const scope = validateScope(record.scope);
  const name = requireNonEmptyString(record.name, "name");
  const hostLabel = normalizeHostLabel(record.hostLabel);
  const capabilities =
    record.capabilities === undefined
      ? PILOT_CONNECTOR_CAPABILITIES.map((entry) => ({ ...entry }))
      : parseCapabilitiesInput(record.capabilities, 400);
  if (capabilities.length === 0) {
    throw new PrivateConnectorError(
      400,
      "CONNECTOR_CAPABILITY_NOT_ALLOWED",
      "At least one allowlisted connector capability is required.",
      { field: "capabilities" },
    );
  }
  const allowedServices =
    record.allowedServices === undefined
      ? Array.from(new Set(capabilities.map((entry) => entry.service)))
      : parseAllowedServicesInput(record.allowedServices, 400);
  for (const capability of capabilities) {
    if (!allowedServices.includes(capability.service)) {
      throw new PrivateConnectorError(
        400,
        "CONNECTOR_DESTINATION_UNREGISTERED",
        `Service "${capability.service}" is not included in allowedServices.`,
        { field: "allowedServices" },
      );
    }
  }
  const principalId =
    typeof record.principalId === "string" && record.principalId.trim()
      ? record.principalId.trim()
      : null;
  const id = randomUUID();
  const enrollmentToken = generateEnrollmentToken();
  const enrollmentHash = hashConnectorSecret(enrollmentToken);
  try {
    const connector = await withTx(db, async (runner) => {
      const row = await sqlOne<ConnectorRow>(
        runner,
        `insert into private_connectors(
           id, tenant_id, project_id, environment_id, name, host_label, allowed_services,
           status, enrollment_token_hash, enrollment_expires_at, created_by_principal_id,
           revision, created_at, updated_at
         ) values (
           $1, $2, $3, $4, $5, $6, $7::jsonb,
           'active', $8, now() + ($9::text || ' seconds')::interval, $10,
           1, now(), now()
         )
         returning *`,
        [
          id,
          scope.tenantId,
          scope.projectId,
          scope.environmentId,
          name,
          hostLabel,
          JSON.stringify(allowedServices),
          enrollmentHash,
          String(ENROLLMENT_TTL_SECONDS),
          principalId,
        ],
      );
      if (!row) throw new Error("private connector insert failed");
      for (const capability of capabilities) {
        await sqlRows(
          runner,
          `insert into private_connector_capabilities(connector_id, tenant_id, service, capability, effect)
           values ($1, $2, $3, $4, $5)`,
          [id, scope.tenantId, capability.service, capability.capability, capability.effect],
        );
      }
      return serializeConnectorWithCapabilities(runner, row);
    });
    return {
      connector,
      enrollmentToken,
      enrollmentExpiresAt: connector.enrollmentExpiresAt ?? new Date().toISOString(),
    };
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new PrivateConnectorError(
        409,
        "CONNECTOR_NAME_CONFLICT",
        `Private connector "${name}" already exists in this scope.`,
      );
    }
    throw error;
  }
}

export async function listPrivateConnectors(
  db: Database,
  scopeInput: PrivateConnectorScope,
): Promise<PrivateConnectorView[]> {
  const scope = validateScope(scopeInput);
  const rows = await sqlRows<ConnectorRow>(
    db,
    `select * from private_connectors
     where tenant_id = $1
       and (
         (project_id is not distinct from $2::text and environment_id is not distinct from $3::text)
         or ($4::boolean and project_id is null and environment_id is null)
       )
     order by name asc, id asc`,
    [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const capabilities = await sqlRows<ConnectorCapabilityRow>(
    db,
    `select connector_id, tenant_id, service, capability, effect
     from private_connector_capabilities
     where tenant_id = $1 and connector_id = any($2::text[])
     order by connector_id asc, service asc, capability asc`,
    [scope.tenantId, ids],
  );
  const byConnector = new Map<string, ConnectorCapabilityRow[]>();
  for (const capability of capabilities) {
    const existing = byConnector.get(capability.connector_id);
    if (existing) existing.push(capability);
    else byConnector.set(capability.connector_id, [capability]);
  }
  return rows.map((row) => serializeConnector(row, byConnector.get(row.id) ?? []));
}

export async function getPrivateConnector(
  db: Database,
  scopeInput: PrivateConnectorScope,
  connectorId: string,
): Promise<PrivateConnectorView> {
  const scope = validateScope(scopeInput);
  const id = requireNonEmptyString(connectorId, "id");
  const row = await requireConnectorInScope(db, scope, id);
  return serializeConnectorWithCapabilities(db, row);
}

export interface UpdatePrivateConnectorInput {
  scope: PrivateConnectorScope;
  id: string;
  expectedRevision: number;
  name?: string;
  hostLabel?: string | null;
  allowedServices?: ReadonlyArray<string>;
  capabilities?: ReadonlyArray<ConnectorCapabilitySelection>;
  principalId: string;
}

export async function updatePrivateConnector(
  db: Database,
  input: UpdatePrivateConnectorInput,
): Promise<PrivateConnectorView> {
  const record = inputObject(
    input,
    [
      "scope",
      "id",
      "expectedRevision",
      "name",
      "hostLabel",
      "allowedServices",
      "capabilities",
      "principalId",
    ],
    "private connector update",
  );
  const scope = validateScope(record.scope);
  const id = requireNonEmptyString(record.id, "id");
  if (
    typeof record.expectedRevision !== "number" ||
    !Number.isInteger(record.expectedRevision) ||
    record.expectedRevision < 1
  ) {
    throw new PrivateConnectorError(
      400,
      "INVALID_CONNECTOR_INPUT",
      "expectedRevision must be a positive integer.",
      { field: "expectedRevision" },
    );
  }
  const expectedRevision = record.expectedRevision;
  const name =
    record.name === undefined ? undefined : requireNonEmptyString(record.name, "name");
  const hostLabelProvided = record.hostLabel !== undefined;
  const hostLabel = hostLabelProvided ? normalizeHostLabel(record.hostLabel) : undefined;
  if (record.principalId !== undefined && typeof record.principalId !== "string") {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "principalId must be a string.", {
      field: "principalId",
    });
  }
  const allowedServicesInput =
    record.allowedServices === undefined
      ? undefined
      : parseAllowedServicesInput(record.allowedServices, 400);
  const capabilitiesInput =
    record.capabilities === undefined
      ? undefined
      : parseCapabilitiesInput(record.capabilities, 400);
  try {
    return await withTx(db, async (runner) => {
      const existing = await requireConnectorInScope(runner, scope, id, { forUpdate: true });
      if (existing.status === "revoked") {
        throw new PrivateConnectorError(403, "CONNECTOR_REVOKED", "Private connector has been revoked.");
      }
      if (Number(existing.revision) !== expectedRevision) {
        throw new PrivateConnectorError(
          409,
          "CONNECTOR_REVISION_CONFLICT",
          "Private connector changed concurrently; reload and retry.",
          { currentRevision: Number(existing.revision) },
        );
      }
      const existingCapabilities = await capabilitiesForConnector(runner, existing.tenant_id, existing.id);
      const currentAllowed = parseStringArray(existing.allowed_services);
      const effectiveAllowed = allowedServicesInput ?? currentAllowed;
      if (effectiveAllowed.length === 0) {
        throw new PrivateConnectorError(
          400,
          "CONNECTOR_DESTINATION_UNREGISTERED",
          "At least one allowlisted connector service is required.",
          { field: "allowedServices" },
        );
      }
      for (const service of effectiveAllowed) {
        if (!PILOT_ALLOWED_SERVICES.has(service)) {
          throw new PrivateConnectorError(
            400,
            "CONNECTOR_DESTINATION_UNREGISTERED",
            `Service "${service}" is not a registered connector destination.`,
            { field: "allowedServices" },
          );
        }
      }
      const effectiveCapabilities: PilotConnectorCapability[] =
        capabilitiesInput ??
        existingCapabilities.map((row) => ({
          service: row.service,
          capability: row.capability,
          effect: row.effect,
        }));
      for (const capability of effectiveCapabilities) {
        if (!effectiveAllowed.includes(capability.service)) {
          throw new PrivateConnectorError(
            400,
            "CONNECTOR_DESTINATION_UNREGISTERED",
            `Service "${capability.service}" is not included in allowedServices.`,
            { field: "allowedServices" },
          );
        }
      }
      const updated = await sqlOne<ConnectorRow>(
        runner,
        `update private_connectors
         set name = $3,
             host_label = $4,
             allowed_services = $5::jsonb,
             revision = revision + 1,
             updated_at = now()
         where id = $1 and tenant_id = $2
         returning *`,
        [
          existing.id,
          existing.tenant_id,
          name ?? existing.name,
          hostLabelProvided ? hostLabel : existing.host_label,
          JSON.stringify(effectiveAllowed),
        ],
      );
      if (!updated) throw new Error("private connector update failed");
      if (capabilitiesInput !== undefined) {
        await sqlRows(
          runner,
          `delete from private_connector_capabilities where connector_id = $1 and tenant_id = $2`,
          [existing.id, existing.tenant_id],
        );
        for (const capability of capabilitiesInput) {
          await sqlRows(
            runner,
            `insert into private_connector_capabilities(connector_id, tenant_id, service, capability, effect)
             values ($1, $2, $3, $4, $5)`,
            [existing.id, existing.tenant_id, capability.service, capability.capability, capability.effect],
          );
        }
      }
      return serializeConnectorWithCapabilities(runner, updated);
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new PrivateConnectorError(
        409,
        "CONNECTOR_NAME_CONFLICT",
        "A private connector with that name already exists in this scope.",
      );
    }
    throw error;
  }
}

export interface RotateConnectorEnrollmentInput {
  scope: PrivateConnectorScope;
  id: string;
  principalId: string;
}

export async function rotateConnectorEnrollment(
  db: Database,
  input: RotateConnectorEnrollmentInput,
): Promise<PrivateConnectorCreateResult> {
  const record = inputObject(input, ["scope", "id", "principalId"], "connector enrollment rotation");
  const scope = validateScope(record.scope);
  const id = requireNonEmptyString(record.id, "id");
  if (record.principalId !== undefined && typeof record.principalId !== "string") {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "principalId must be a string.", {
      field: "principalId",
    });
  }
  const enrollmentToken = generateEnrollmentToken();
  const enrollmentHash = hashConnectorSecret(enrollmentToken);
  const connector = await withTx(db, async (runner) => {
    const existing = await requireConnectorInScope(runner, scope, id, { forUpdate: true });
    if (existing.status === "revoked") {
      throw new PrivateConnectorError(403, "CONNECTOR_REVOKED", "Private connector has been revoked.");
    }
    const updated = await sqlOne<ConnectorRow>(
      runner,
      `update private_connectors
       set enrollment_token_hash = $3,
           enrollment_expires_at = now() + ($4::text || ' seconds')::interval,
           revision = revision + 1,
           updated_at = now()
       where id = $1 and tenant_id = $2
       returning *`,
      [existing.id, existing.tenant_id, enrollmentHash, String(ENROLLMENT_TTL_SECONDS)],
    );
    if (!updated) throw new Error("private connector enrollment rotation failed");
    await sqlRows(
      runner,
      `update private_connector_sessions
       set revoked_at = now()
       where connector_id = $1 and tenant_id = $2 and revoked_at is null`,
      [existing.id, existing.tenant_id],
    );
    return serializeConnectorWithCapabilities(runner, updated);
  });
  return {
    connector,
    enrollmentToken,
    enrollmentExpiresAt: connector.enrollmentExpiresAt ?? new Date().toISOString(),
  };
}

export type PrivateConnectorStatusAction = "disconnect" | "enable" | "revoke";

export interface SetPrivateConnectorStatusInput {
  scope: PrivateConnectorScope;
  id: string;
  principalId: string;
  action: PrivateConnectorStatusAction;
  reason?: string;
}

export async function setPrivateConnectorStatus(
  db: Database,
  input: SetPrivateConnectorStatusInput,
): Promise<PrivateConnectorView> {
  const record = inputObject(
    input,
    ["scope", "id", "principalId", "action", "reason"],
    "private connector status update",
  );
  const scope = validateScope(record.scope);
  const id = requireNonEmptyString(record.id, "id");
  const action = record.action;
  if (action !== "disconnect" && action !== "enable" && action !== "revoke") {
    throw new PrivateConnectorError(
      400,
      "INVALID_CONNECTOR_INPUT",
      'action must be "disconnect", "enable", or "revoke".',
      { field: "action" },
    );
  }
  let reason: string | null = null;
  if (record.reason !== undefined && record.reason !== null) {
    if (typeof record.reason !== "string") {
      throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "reason must be a string.", {
        field: "reason",
      });
    }
    const trimmed = record.reason.trim();
    reason = trimmed ? trimmed.slice(0, 500) : null;
  }
  const principalId =
    typeof record.principalId === "string" && record.principalId.trim()
      ? record.principalId.trim()
      : null;
  return withTx(db, async (runner) => {
    const existing = await requireConnectorInScope(runner, scope, id, { forUpdate: true });
    if (action === "disconnect") {
      if (existing.status === "revoked") {
        throw new PrivateConnectorError(403, "CONNECTOR_REVOKED", "Private connector has been revoked.");
      }
      if (existing.status === "disabled") {
        return serializeConnectorWithCapabilities(runner, existing);
      }
      const updated = await sqlOne<ConnectorRow>(
        runner,
        `update private_connectors
         set status = 'disabled', disabled_at = now(), revision = revision + 1, updated_at = now()
         where id = $1 and tenant_id = $2
         returning *`,
        [existing.id, existing.tenant_id],
      );
      if (!updated) throw new Error("private connector disconnect failed");
      return serializeConnectorWithCapabilities(runner, updated);
    }
    if (action === "enable") {
      if (existing.status === "revoked") {
        throw new PrivateConnectorError(403, "CONNECTOR_REVOKED", "Private connector has been revoked.");
      }
      if (existing.status === "active") {
        throw new PrivateConnectorError(409, "CONNECTOR_INVALID_STATE", "Private connector is already active.");
      }
      const updated = await sqlOne<ConnectorRow>(
        runner,
        `update private_connectors
         set status = 'active', disabled_at = null, revision = revision + 1, updated_at = now()
         where id = $1 and tenant_id = $2
         returning *`,
        [existing.id, existing.tenant_id],
      );
      if (!updated) throw new Error("private connector enable failed");
      return serializeConnectorWithCapabilities(runner, updated);
    }
    if (existing.status === "revoked") {
      return serializeConnectorWithCapabilities(runner, existing);
    }
    const updated = await sqlOne<ConnectorRow>(
      runner,
      `update private_connectors
       set status = 'revoked', revoked_at = now(), revoke_reason = $3,
           revision = revision + 1, updated_at = now()
       where id = $1 and tenant_id = $2
       returning *`,
      [existing.id, existing.tenant_id, reason],
    );
    if (!updated) throw new Error("private connector revoke failed");
    await sqlRows(
      runner,
      `update private_connector_sessions
       set revoked_at = now()
       where connector_id = $1 and tenant_id = $2 and revoked_at is null`,
      [existing.id, existing.tenant_id],
    );
    await sqlRows(
      runner,
      `update private_connector_invocations
       set status = 'expired',
           error = $3::jsonb,
           updated_at = now()
       where tenant_id = $1 and connector_id = $2 and status = 'pending'`,
      [
        existing.tenant_id,
        existing.id,
        JSON.stringify({
          code: "CONNECTOR_REVOKED",
          message: "Private connector was revoked before delivery.",
          outcomeUnknown: false,
        }),
      ],
    );
    await sqlRows(
      runner,
      `update private_connector_invocations
       set status = 'expired',
           error = $3::jsonb,
           updated_at = now()
       where tenant_id = $1 and connector_id = $2 and status = 'claimed'`,
      [
        existing.tenant_id,
        existing.id,
        JSON.stringify({
          code: "CONNECTOR_REVOKED",
          message: "Private connector was revoked while the invocation was claimed.",
          outcomeUnknown: true,
        }),
      ],
    );
    const revocationTable = await sqlOne<{ table_name: string | null }>(
      runner,
      `select to_regclass('connection_revocations')::text as table_name`,
    );
    if (revocationTable?.table_name) {
      await sqlRows(
        runner,
        `insert into connection_revocations(
           id, tenant_id, connection_kind, native_id, reason, revoked_by
         ) values ($1, $2, 'connector', $3, $4, $5)`,
        [randomUUID(), existing.tenant_id, existing.id, reason, principalId],
      );
    }
    return serializeConnectorWithCapabilities(runner, updated);
  });
}

export interface ExchangeConnectorEnrollmentInput {
  connectorId: string;
  enrollmentToken: string;
  ttlSeconds?: number;
}

export interface ConnectorEnrollmentExchangeResult {
  sessionToken: string;
  session: ConnectorSessionView;
  connector: PrivateConnectorView;
}

export async function exchangeConnectorEnrollment(
  db: Database,
  input: ExchangeConnectorEnrollmentInput,
): Promise<ConnectorEnrollmentExchangeResult> {
  const record = inputObject(
    input,
    ["connectorId", "enrollmentToken", "ttlSeconds"],
    "connector enrollment exchange",
  );
  const connectorId = requireNonEmptyString(record.connectorId, "connectorId");
  if (typeof record.enrollmentToken !== "string" || !record.enrollmentToken.trim()) {
    throw new PrivateConnectorError(401, "CONNECTOR_INVALID_TOKEN", "Invalid connector enrollment token.");
  }
  const enrollmentToken = record.enrollmentToken;
  const ttlSeconds = normalizeSessionTtl(record.ttlSeconds);
  const sessionToken = generateSessionToken();
  const sessionHash = hashConnectorSecret(sessionToken);
  const sessionId = randomUUID();
  return withTx(db, async (runner) => {
    const connector = await sqlOne<ConnectorRow>(
      runner,
      `select * from private_connectors where id = $1 for update`,
      [connectorId],
    );
    if (!connector) {
      throw new PrivateConnectorError(401, "CONNECTOR_INVALID_TOKEN", "Invalid connector enrollment token.");
    }
    if (!hashesEqual(connector.enrollment_token_hash, hashConnectorSecret(enrollmentToken))) {
      throw new PrivateConnectorError(401, "CONNECTOR_INVALID_TOKEN", "Invalid connector enrollment token.");
    }
    assertConnectorActive(connector);
    if (toTime(connector.enrollment_expires_at) <= Date.now()) {
      throw new PrivateConnectorError(
        401,
        "CONNECTOR_ENROLLMENT_EXPIRED",
        "Connector enrollment token has expired.",
      );
    }
    const session = await sqlOne<ConnectorSessionRow>(
      runner,
      `insert into private_connector_sessions(id, tenant_id, connector_id, token_hash, expires_at)
       values ($1, $2, $3, $4, now() + ($5::text || ' seconds')::interval)
       returning *`,
      [sessionId, connector.tenant_id, connector.id, sessionHash, String(ttlSeconds)],
    );
    if (!session) throw new Error("private connector session insert failed");
    const updatedConnector = await sqlOne<ConnectorRow>(
      runner,
      `update private_connectors set last_seen_at = now() where id = $1 returning *`,
      [connector.id],
    );
    return {
      sessionToken,
      session: serializeSession(session),
      connector: await serializeConnectorWithCapabilities(runner, updatedConnector ?? connector),
    };
  });
}

export interface AuthenticatedConnectorSession {
  session: ConnectorSessionView;
  connector: PrivateConnectorView;
}

export async function authenticateConnectorSession(
  db: Database,
  sessionToken: string,
): Promise<AuthenticatedConnectorSession> {
  const auth = await authenticateSessionRow(db, sessionToken);
  return {
    session: serializeSession(auth.session),
    connector: serializeConnector(auth.connector, auth.capabilities),
  };
}

export interface RenewConnectorSessionInput {
  sessionToken: string;
  ttlSeconds?: number;
}

export async function renewConnectorSession(
  db: Database,
  input: RenewConnectorSessionInput,
): Promise<ConnectorEnrollmentExchangeResult> {
  const record = inputObject(input, ["sessionToken", "ttlSeconds"], "connector session renewal");
  const ttlSeconds = normalizeSessionTtl(record.ttlSeconds);
  const newToken = generateSessionToken();
  const newHash = hashConnectorSecret(newToken);
  return withTx(db, async (runner) => {
    const auth = await authenticateSessionRow(runner, record.sessionToken, {
      lockSession: true,
      lockConnector: true,
    });
    const updated = await sqlOne<ConnectorSessionRow>(
      runner,
      `update private_connector_sessions
       set token_hash = $2,
           expires_at = now() + ($3::text || ' seconds')::interval
       where id = $1 and tenant_id = $4
       returning *`,
      [auth.session.id, newHash, String(ttlSeconds), auth.session.tenant_id],
    );
    if (!updated) throw new Error("private connector session renewal failed");
    return {
      sessionToken: newToken,
      session: serializeSession(updated),
      connector: await serializeConnectorWithCapabilities(runner, auth.connector),
    };
  });
}

export interface SendConnectorHeartbeatInput {
  sessionToken: string;
}

export async function heartbeatConnector(
  db: Database,
  input: SendConnectorHeartbeatInput,
): Promise<{
  sessionId: string;
  connectorId: string;
  capabilities: PilotConnectorCapability[];
  expiresAt: string | null;
}> {
  const record = inputObject(input, ["sessionToken"], "connector heartbeat");
  return withTx(db, async (runner) => {
    const auth = await authenticateSessionRow(runner, record.sessionToken, {
      lockSession: true,
      lockConnector: true,
    });
    await sqlRows(
      runner,
      `update private_connector_sessions set last_heartbeat_at = now() where id = $1 and tenant_id = $2`,
      [auth.session.id, auth.session.tenant_id],
    );
    await sqlRows(
      runner,
      `update private_connectors
       set last_seen_at = now(), last_heartbeat_at = now()
       where id = $1 and tenant_id = $2`,
      [auth.connector.id, auth.connector.tenant_id],
    );
    const allowedServices = parseStringArray(auth.connector.allowed_services);
    return {
      sessionId: auth.session.id,
      connectorId: auth.connector.id,
      capabilities: auth.capabilities
        .filter(
          (row) =>
            allowedServices.includes(row.service) &&
            PILOT_CONNECTOR_CAPABILITIES.some(
              (entry) =>
                entry.service === row.service &&
                entry.capability === row.capability &&
                entry.effect === row.effect,
            ),
        )
        .map(serializeCapability),
      expiresAt: iso(auth.session.expires_at),
    };
  });
}

export interface ClaimConnectorInvocationsInput {
  sessionToken: string;
  limit?: number;
  leaseSeconds?: number;
}

export async function claimConnectorInvocations(
  db: Database,
  input: ClaimConnectorInvocationsInput,
): Promise<ConnectorClaimedInvocation[]> {
  const record = inputObject(input, ["sessionToken", "limit", "leaseSeconds"], "connector invocation claim");
  const limit = normalizeClaimLimit(record.limit);
  const leaseSeconds = normalizeLeaseSeconds(record.leaseSeconds);
  return withTx(db, async (runner) => {
    const auth = await authenticateSessionRow(runner, record.sessionToken, {
      lockSession: true,
      lockConnector: true,
    });
    const tenantId = auth.connector.tenant_id;
    const connectorId = auth.connector.id;
    await sqlRows(
      runner,
      `update private_connector_invocations
       set status = 'expired',
           error = $3::jsonb,
           updated_at = now()
       where tenant_id = $1 and connector_id = $2 and status = 'pending'
         and request_expires_at <= now()`,
      [
        tenantId,
        connectorId,
        JSON.stringify({
          code: "CONNECTOR_INVOCATION_TIMEOUT",
          message: "Connector invocation timed out before delivery.",
          outcomeUnknown: false,
        }),
      ],
    );
    await sqlRows(
      runner,
      `update private_connector_invocations
       set status = 'expired',
           error = $3::jsonb,
           updated_at = now()
       where tenant_id = $1 and connector_id = $2 and status = 'claimed'
         and (
           (lease_expires_at is not null and lease_expires_at <= now())
           or request_expires_at <= now()
         )`,
      [
        tenantId,
        connectorId,
        JSON.stringify({
          code: "CONNECTOR_INVOCATION_TIMEOUT",
          message: "Connector invocation expired while claimed.",
          outcomeUnknown: true,
          reason: "lease_expired",
        }),
      ],
    );

    const capabilityRows = await capabilitiesForConnector(runner, tenantId, connectorId);
    const allowedServices = parseStringArray(auth.connector.allowed_services);
    const granted = new Map<string, PilotConnectorCapability>();
    for (const row of capabilityRows) {
      const allowlisted = PILOT_CONNECTOR_CAPABILITIES.find(
        (entry) =>
          entry.service === row.service &&
          entry.capability === row.capability &&
          entry.effect === row.effect,
      );
      if (!allowlisted) continue;
      if (!allowedServices.includes(allowlisted.service)) continue;
      granted.set(allowlisted.capability, { ...allowlisted });
    }
    const grantedNames = Array.from(granted.keys());
    if (grantedNames.length === 0) {
      await sqlRows(
        runner,
        `update private_connector_invocations
         set status = 'expired',
             error = $3::jsonb,
             updated_at = now()
         where tenant_id = $1 and connector_id = $2 and status = 'pending'`,
        [
          tenantId,
          connectorId,
          JSON.stringify({
            code: "CONNECTOR_CAPABILITY_NOT_ALLOWED",
            message: "Connector capability is no longer granted.",
            outcomeUnknown: false,
          }),
        ],
      );
    } else {
      await sqlRows(
        runner,
        `update private_connector_invocations
         set status = 'expired',
             error = $4::jsonb,
             updated_at = now()
         where tenant_id = $1 and connector_id = $2 and status = 'pending'
           and not (capability = any($3::text[]))`,
        [
          tenantId,
          connectorId,
          grantedNames,
          JSON.stringify({
            code: "CONNECTOR_CAPABILITY_NOT_ALLOWED",
            message: "Connector capability is no longer granted.",
            outcomeUnknown: false,
          }),
        ],
      );
    }

    await sqlRows(
      runner,
      `update private_connector_sessions set last_poll_at = now() where id = $1 and tenant_id = $2`,
      [auth.session.id, auth.session.tenant_id],
    );
    await sqlRows(
      runner,
      `update private_connectors set last_seen_at = now() where id = $1 and tenant_id = $2`,
      [connectorId, tenantId],
    );

    const candidates = await sqlRows<ConnectorInvocationRow>(
      runner,
      `select * from private_connector_invocations
       where tenant_id = $1
         and connector_id = $2
         and status = 'pending'
         and request_expires_at > now()
         and capability = any($3::text[])
       order by created_at asc, id asc
       limit $4
       for update skip locked`,
      [tenantId, connectorId, grantedNames, limit],
    );
    const claimed: ConnectorClaimedInvocation[] = [];
    for (const candidate of candidates) {
      const meta = granted.get(candidate.capability);
      if (!meta) continue;
      const updated = await sqlOne<ConnectorInvocationRow>(
        runner,
        `update private_connector_invocations
         set status = 'claimed',
             attempts = attempts + 1,
             claimed_by_session_id = $3,
             lease_expires_at = now() + ($4::text || ' seconds')::interval,
             updated_at = now()
         where id = $1 and tenant_id = $2 and connector_id = $5 and status = 'pending'
         returning *`,
        [candidate.id, tenantId, auth.session.id, String(leaseSeconds), connectorId],
      );
      if (!updated) continue;
      claimed.push({
        id: updated.id,
        tenantId: updated.tenant_id,
        connectorId: updated.connector_id,
        capability: updated.capability,
        service: meta.service,
        effect: meta.effect,
        toolName: updated.tool_name ?? null,
        runId: updated.run_id ?? null,
        sessionId: updated.session_id ?? null,
        idempotencyKey: updated.idempotency_key,
        arguments: updated.arguments,
        status: "claimed",
        attempts: Number(updated.attempts ?? 0),
        claimedBySessionId: updated.claimed_by_session_id ?? auth.session.id,
        leaseExpiresAt: iso(updated.lease_expires_at),
        requestExpiresAt: iso(updated.request_expires_at),
        createdAt: iso(updated.created_at),
      });
    }
    return claimed;
  });
}

export interface HeartbeatConnectorInvocationInput {
  sessionToken: string;
  invocationId: string;
  leaseSeconds?: number;
}

export async function heartbeatConnectorInvocation(
  db: Database,
  input: HeartbeatConnectorInvocationInput,
): Promise<{ invocationId: string; leaseExpiresAt: string | null }> {
  const record = inputObject(
    input,
    ["sessionToken", "invocationId", "leaseSeconds"],
    "connector invocation heartbeat",
  );
  const invocationId = requireNonEmptyString(record.invocationId, "invocationId");
  const leaseSeconds = normalizeLeaseSeconds(record.leaseSeconds);
  return withTx(db, async (runner) => {
    const auth = await authenticateSessionRow(runner, record.sessionToken, {
      lockSession: true,
      lockConnector: true,
    });
    const invocation = await sqlOne<ConnectorInvocationRow>(
      runner,
      `select * from private_connector_invocations where id = $1 for update`,
      [invocationId],
    );
    if (!invocation) {
      throw new PrivateConnectorError(404, "NOT_FOUND", "Connector invocation not found.");
    }
    if (invocation.tenant_id !== auth.session.tenant_id) {
      throw new PrivateConnectorError(
        403,
        "CONNECTOR_TENANT_MISMATCH",
        "Connector invocation belongs to a different tenant.",
      );
    }
    if (invocation.connector_id !== auth.connector.id) {
      throw new PrivateConnectorError(
        409,
        "CONNECTOR_LEASE_LOST",
        "Connector invocation does not belong to this connector.",
      );
    }
    if (invocation.status !== "claimed" || invocation.claimed_by_session_id !== auth.session.id) {
      throw new PrivateConnectorError(
        409,
        "CONNECTOR_LEASE_LOST",
        "Connector invocation lease is not held by this session.",
        { invocationId, status: invocation.status },
      );
    }
    const now = Date.now();
    const leaseExpired =
      invocation.lease_expires_at !== null && toTime(invocation.lease_expires_at) <= now;
    if (toTime(invocation.request_expires_at) <= now || leaseExpired) {
      const expired = await sqlOne<ConnectorInvocationRow>(
        runner,
        `update private_connector_invocations
         set status = 'expired',
             error = $2::jsonb,
             updated_at = now()
         where id = $1 and status = 'claimed'
         returning *`,
        [
          invocation.id,
          JSON.stringify({
            code: "CONNECTOR_INVOCATION_TIMEOUT",
            message: "Connector invocation lease expired before heartbeat.",
            outcomeUnknown: true,
            reason: "lease_expired",
          }),
        ],
      );
      throw new PrivateConnectorError(
        409,
        "CONNECTOR_LEASE_LOST",
        "Connector invocation lease has expired.",
        {
          invocationId,
          outcomeUnknown: true,
          status: expired?.status ?? "expired",
        },
      );
    }
    const updated = await sqlOne<ConnectorInvocationRow>(
      runner,
      `update private_connector_invocations
       set lease_expires_at = now() + ($2::text || ' seconds')::interval,
           updated_at = now()
       where id = $1 and status = 'claimed' and claimed_by_session_id = $3
       returning *`,
      [invocation.id, String(leaseSeconds), auth.session.id],
    );
    if (!updated) {
      throw new PrivateConnectorError(
        409,
        "CONNECTOR_LEASE_LOST",
        "Connector invocation lease is not held by this session.",
        { invocationId },
      );
    }
    return { invocationId: updated.id, leaseExpiresAt: iso(updated.lease_expires_at) };
  });
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function normalizeJsonPayload(
  value: unknown,
  field: string,
  options: { maxBytes?: number; sizeErrorCode?: string; statusCode?: number } = {},
): { value: unknown; serialized: string } {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", `${field} must be JSON-serializable.`, {
      field,
    });
  }
  if (serialized === undefined) {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", `${field} must be JSON-serializable.`, {
      field,
    });
  }
  if (options.maxBytes !== undefined && Buffer.byteLength(serialized, "utf8") > options.maxBytes) {
    throw new PrivateConnectorError(
      options.statusCode ?? 400,
      options.sizeErrorCode ?? "INVALID_CONNECTOR_INPUT",
      `${field} exceeds the maximum allowed JSON size.`,
      { field, maxBytes: options.maxBytes },
    );
  }
  try {
    return { value: JSON.parse(serialized), serialized };
  } catch {
    throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", `${field} must be valid JSON.`, {
      field,
    });
  }
}

function sanitizeErrorValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") return redactSecrets(value).slice(0, 4000);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((entry) => sanitizeErrorValue(entry, depth + 1));
  }
  if (isRecord(value)) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value).slice(0, 100)) {
      const sanitized = sanitizeErrorValue(entry, depth + 1);
      if (sanitized !== undefined) output[key] = sanitized;
    }
    return output;
  }
  return undefined;
}

function normalizeErrorPayload(
  error: unknown,
  effect: ConnectorCapabilityEffect | undefined,
): Record<string, unknown> {
  if (typeof error === "string") {
    const message = redactSecrets(error).trim().slice(0, 2000);
    return {
      code: "CONNECTOR_INVOCATION_FAILED",
      message: message || "Connector invocation failed.",
      outcomeUnknown: effect === "write",
    };
  }
  if (!isRecord(error)) {
    throw new PrivateConnectorError(
      400,
      "INVALID_CONNECTOR_INPUT",
      "error must be a string or an object.",
      { field: "error" },
    );
  }
  const sanitized = sanitizeErrorValue(error);
  const safe = isRecord(sanitized) ? { ...sanitized } : {};
  const code =
    typeof error.code === "string" && error.code.trim()
      ? redactSecrets(error.code.trim()).slice(0, 120)
      : "CONNECTOR_INVOCATION_FAILED";
  const message =
    typeof error.message === "string" && error.message.trim()
      ? redactSecrets(error.message.trim()).slice(0, 2000)
      : "Connector invocation failed.";
  const outcomeUnknown =
    typeof error.outcomeUnknown === "boolean" ? error.outcomeUnknown : effect === "write";
  return { ...safe, code, message, outcomeUnknown };
}

function serializeInvocationReceipt(row: ConnectorInvocationRow): ConnectorInvocationReceipt {
  return {
    invocationId: row.id,
    connectorId: row.connector_id,
    capability: row.capability,
    status: row.status as "completed" | "failed",
    result: (row.result ?? null) as JsonValue | null,
    error: row.error ?? null,
    resultReceivedAt: iso(row.result_received_at),
    attempts: Number(row.attempts ?? 0),
  };
}

function invocationErrorFromRow(row: ConnectorInvocationRow): PrivateConnectorError {
  const stored = isRecord(row.error) ? row.error : {};
  const storedCode =
    typeof stored.code === "string" && stored.code
      ? stored.code
      : row.status === "expired"
        ? "CONNECTOR_INVOCATION_EXPIRED"
        : "CONNECTOR_INVOCATION_FAILED";
  const storedMessage =
    typeof stored.message === "string" && stored.message
      ? redactSecrets(stored.message)
      : row.status === "expired"
        ? "Connector invocation expired before a result was recorded."
        : "Connector invocation failed.";
  const outcomeUnknown = stored.outcomeUnknown === true;
  const statusCode =
    storedCode === "CONNECTOR_INVOCATION_TIMEOUT"
      ? 504
      : storedCode === "CONNECTOR_INVOCATION_EXPIRED" || storedCode === "CONNECTOR_LEASE_LOST"
        ? 409
        : storedCode === "CONNECTOR_REVOKED" ||
            storedCode === "CONNECTOR_CAPABILITY_NOT_ALLOWED" ||
            storedCode === "CONNECTOR_DISABLED"
          ? 403
          : storedCode === "CONNECTOR_DESTINATION_UNREGISTERED"
            ? 400
            : 502;
  return new PrivateConnectorError(statusCode, storedCode, storedMessage, {
    invocationId: row.id,
    connectorId: row.connector_id,
    capability: row.capability,
    status: row.status,
    outcomeUnknown,
  });
}

export interface CompleteConnectorInvocationInput {
  sessionToken: string;
  invocationId: string;
  result?: unknown;
  error?: unknown;
}

export async function completeConnectorInvocation(
  db: Database,
  input: CompleteConnectorInvocationInput,
): Promise<ConnectorInvocationReceipt> {
  const record = inputObject(
    input,
    ["sessionToken", "invocationId", "result", "error"],
    "connector invocation completion",
  );
  const invocationId = requireNonEmptyString(record.invocationId, "invocationId");
  const hasResult = record.result !== undefined;
  const hasError = record.error !== undefined;
  if (hasResult === hasError) {
    throw new PrivateConnectorError(
      400,
      "INVALID_CONNECTOR_INPUT",
      "Provide exactly one of result or error.",
    );
  }
  return withTx(db, async (runner) => {
    const auth = await authenticateSessionRow(runner, record.sessionToken, {
      lockSession: true,
      lockConnector: true,
    });
    const invocation = await sqlOne<ConnectorInvocationRow>(
      runner,
      `select * from private_connector_invocations where id = $1 for update`,
      [invocationId],
    );
    if (!invocation) {
      throw new PrivateConnectorError(404, "NOT_FOUND", "Connector invocation not found.");
    }
    if (invocation.tenant_id !== auth.session.tenant_id) {
      throw new PrivateConnectorError(
        403,
        "CONNECTOR_TENANT_MISMATCH",
        "Connector invocation belongs to a different tenant.",
      );
    }
    if (invocation.connector_id !== auth.connector.id) {
      throw new PrivateConnectorError(
        409,
        "CONNECTOR_LEASE_LOST",
        "Connector invocation does not belong to this connector.",
        { invocationId },
      );
    }
    const capabilityEffect = PILOT_CONNECTOR_CAPABILITIES.find(
      (entry) => entry.capability === invocation.capability,
    )?.effect;
    const resultPayload = hasResult
      ? normalizeJsonPayload(record.result, "result", {
          maxBytes: MAX_JSON_PAYLOAD_BYTES,
          sizeErrorCode: "CONNECTOR_RESULT_TOO_LARGE",
          statusCode: 413,
        })
      : undefined;
    const errorPayload = hasError ? normalizeErrorPayload(record.error, capabilityEffect) : undefined;
    if (errorPayload) {
      const serializedError = JSON.stringify(errorPayload);
      if (Buffer.byteLength(serializedError, "utf8") > MAX_JSON_PAYLOAD_BYTES) {
        throw new PrivateConnectorError(
          413,
          "CONNECTOR_RESULT_TOO_LARGE",
          "error exceeds the maximum allowed JSON size.",
          { field: "error", maxBytes: MAX_JSON_PAYLOAD_BYTES },
        );
      }
    }
    if (invocation.status === "completed") {
      if (
        !hasResult ||
        canonicalJson(resultPayload?.value ?? null) !== canonicalJson(invocation.result ?? null)
      ) {
        throw new PrivateConnectorError(
          409,
          "CONNECTOR_RESULT_CONFLICT",
          "Connector invocation already completed with a different result.",
          { invocationId },
        );
      }
      return serializeInvocationReceipt(invocation);
    }
    if (invocation.status === "failed") {
      if (!hasError || canonicalJson(errorPayload) !== canonicalJson(invocation.error ?? null)) {
        throw new PrivateConnectorError(
          409,
          "CONNECTOR_RESULT_CONFLICT",
          "Connector invocation already failed with a different error.",
          { invocationId },
        );
      }
      return serializeInvocationReceipt(invocation);
    }
    if (invocation.status === "expired" || invocation.status === "cancelled") {
      const storedOutcomeUnknown = isRecord(invocation.error) && invocation.error.outcomeUnknown === true;
      throw new PrivateConnectorError(
        409,
        "CONNECTOR_INVOCATION_EXPIRED",
        "Connector invocation has expired.",
        {
          invocationId,
          status: invocation.status,
          outcomeUnknown: storedOutcomeUnknown,
        },
      );
    }
    if (invocation.status === "claimed" && invocation.claimed_by_session_id !== auth.session.id) {
      throw new PrivateConnectorError(
        409,
        "CONNECTOR_LEASE_LOST",
        "Connector invocation lease is not held by this session.",
        { invocationId },
      );
    }
    const now = Date.now();
    if (toTime(invocation.request_expires_at) <= now) {
      const outcomeUnknown = invocation.status === "claimed";
      await sqlOne<ConnectorInvocationRow>(
        runner,
        `update private_connector_invocations
         set status = 'expired',
             error = $2::jsonb,
             updated_at = now()
         where id = $1 and status in ('pending', 'claimed')
         returning *`,
        [
          invocation.id,
          JSON.stringify({
            code: "CONNECTOR_INVOCATION_TIMEOUT",
            message: "Connector invocation expired before completion.",
            outcomeUnknown,
          }),
        ],
      );
      throw new PrivateConnectorError(
        409,
        "CONNECTOR_INVOCATION_EXPIRED",
        "Connector invocation has expired.",
        { invocationId, status: "expired", outcomeUnknown },
      );
    }
    if (invocation.status === "claimed" && toTime(invocation.lease_expires_at) <= now) {
      await sqlOne<ConnectorInvocationRow>(
        runner,
        `update private_connector_invocations
         set status = 'expired',
             error = $2::jsonb,
             updated_at = now()
         where id = $1 and status = 'claimed'
         returning *`,
        [
          invocation.id,
          JSON.stringify({
            code: "CONNECTOR_INVOCATION_TIMEOUT",
            message: "Connector invocation lease expired before completion.",
            outcomeUnknown: true,
            reason: "lease_expired",
          }),
        ],
      );
      throw new PrivateConnectorError(
        409,
        "CONNECTOR_INVOCATION_EXPIRED",
        "Connector invocation lease has expired.",
        { invocationId, status: "expired", outcomeUnknown: true },
      );
    }
    const nextStatus = hasError ? "failed" : "completed";
    const updated = await sqlOne<ConnectorInvocationRow>(
      runner,
      `update private_connector_invocations
       set status = $2,
           result = $3::jsonb,
           error = $4::jsonb,
           result_received_at = now(),
           lease_expires_at = null,
           updated_at = now()
       where id = $1 and status in ('pending', 'claimed')
       returning *`,
      [
        invocation.id,
        nextStatus,
        hasResult ? resultPayload!.serialized : JSON.stringify(null),
        hasError ? JSON.stringify(errorPayload) : JSON.stringify(null),
      ],
    );
    if (!updated) {
      throw new PrivateConnectorError(
        409,
        "CONNECTOR_RESULT_CONFLICT",
        "Connector invocation state changed while recording the result.",
        { invocationId },
      );
    }
    return serializeInvocationReceipt(updated);
  });
}

export interface ConnectorInvokeInput {
  scope: PrivateConnectorScope;
  connectorId: string;
  capability: string;
  toolName?: string | null;
  runId?: string | null;
  sessionId?: string | null;
  arguments: unknown;
  idempotencyKey?: string | null;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

async function expireInvocationForStatus(
  db: Database,
  row: ConnectorInvocationRow,
  expectedStatus: "pending" | "claimed",
): Promise<ConnectorInvocationRow> {
  const error = expectedStatus === "pending"
    ? {
        code: "CONNECTOR_INVOCATION_TIMEOUT",
        message: "Connector invocation timed out before delivery.",
        outcomeUnknown: false,
      }
    : {
        code: "CONNECTOR_INVOCATION_TIMEOUT",
        message: "Connector invocation expired while claimed.",
        outcomeUnknown: true,
        reason: "lease_expired",
      };
  const updated = await db.one<ConnectorInvocationRow>(
    `update private_connector_invocations
     set status = 'expired',
         error = $4::jsonb,
         updated_at = now()
     where id = $1 and tenant_id = $2 and connector_id = $3 and status = $5
     returning *`,
    [row.id, row.tenant_id, row.connector_id, JSON.stringify(error), expectedStatus],
  );
  if (updated) return updated;
  const current = await db.one<ConnectorInvocationRow>(
    `select * from private_connector_invocations
     where id = $1 and tenant_id = $2 and connector_id = $3`,
    [row.id, row.tenant_id, row.connector_id],
  );
  if (!current) {
    throw new PrivateConnectorError(404, "NOT_FOUND", "Connector invocation not found.");
  }
  return current;
}

async function waitForConnectorInvocation(
  db: Database,
  params: {
    tenantId: string;
    connectorId: string;
    invocationId: string;
    deadline: number;
    pollIntervalMs: number;
  },
): Promise<JsonValue> {
  let row: ConnectorInvocationRow | undefined;
  while (true) {
    if (!row) {
      row = await db.one<ConnectorInvocationRow>(
        `select * from private_connector_invocations
         where id = $1 and tenant_id = $2 and connector_id = $3`,
        [params.invocationId, params.tenantId, params.connectorId],
      );
      if (!row) {
        throw new PrivateConnectorError(404, "NOT_FOUND", "Connector invocation not found.");
      }
    }
    if (row.status === "completed") {
      return (row.result ?? null) as JsonValue;
    }
    if (row.status === "failed" || row.status === "expired" || row.status === "cancelled") {
      throw invocationErrorFromRow(row);
    }
    const now = Date.now();
    const requestExpiresAt = toTime(row.request_expires_at);
    const leaseExpiresAt = toTime(row.lease_expires_at);
    if (row.status === "pending" && requestExpiresAt <= now) {
      row = await expireInvocationForStatus(db, row, "pending");
      continue;
    }
    if (
      row.status === "claimed" &&
      ((row.lease_expires_at !== null && leaseExpiresAt <= now) || requestExpiresAt <= now)
    ) {
      row = await expireInvocationForStatus(db, row, "claimed");
      continue;
    }
    if (now >= params.deadline) {
      if (row.status === "pending" || row.status === "claimed") {
        row = await expireInvocationForStatus(db, row, row.status);
        continue;
      }
    }
    const remaining = Math.max(1, params.deadline - Date.now());
    await sleep(Math.min(params.pollIntervalMs, remaining));
    row = undefined;
  }
}

export async function connectorInvoke(
  db: Database,
  input: ConnectorInvokeInput,
): Promise<JsonValue> {
  const record = inputObject(
    input,
    [
      "scope",
      "connectorId",
      "capability",
      "toolName",
      "runId",
      "sessionId",
      "arguments",
      "idempotencyKey",
      "timeoutMs",
      "pollIntervalMs",
    ],
    "connector invocation",
  );
  const scope = validateScope(record.scope);
  const connectorId = requireNonEmptyString(record.connectorId, "connectorId");
  const capability = requireNonEmptyString(record.capability, "capability");
  const toolName = optionalString(record.toolName, "toolName") ?? null;
  const runId = optionalString(record.runId, "runId") ?? null;
  const sessionId = optionalString(record.sessionId, "sessionId") ?? null;
  const argumentsInput = record.arguments === undefined ? {} : record.arguments;
  const argumentsPayload = normalizeJsonPayload(argumentsInput, "arguments", {
    maxBytes: MAX_JSON_PAYLOAD_BYTES,
    sizeErrorCode: "INVALID_CONNECTOR_INPUT",
    statusCode: 400,
  });
  const providedKey = optionalString(record.idempotencyKey, "idempotencyKey");
  const idempotencyKey =
    providedKey && providedKey.length > 0
      ? providedKey
      : runId
        ? `${runId}:${capability}`
        : randomUUID();
  const timeoutMs = normalizeTimeoutMs(record.timeoutMs);
  const pollIntervalMs = normalizePollIntervalMs(record.pollIntervalMs);
  const prepared = await withTx(db, async (runner) => {
    const connector = await requireActiveScopedConnector(runner, scope, connectorId, true);
    const meta = await requireConnectorCapability(runner, connector, capability, 403);
    const existing = await sqlOne<ConnectorInvocationRow>(
      runner,
      `select * from private_connector_invocations
       where tenant_id = $1 and connector_id = $2 and idempotency_key = $3
       for update`,
      [connector.tenant_id, connector.id, idempotencyKey],
    );
    if (existing) return { row: existing, meta };
    const inserted = await sqlOne<ConnectorInvocationRow>(
      runner,
      `insert into private_connector_invocations(
         id, tenant_id, connector_id, capability, tool_name, run_id, session_id,
         idempotency_key, arguments, status, attempts, request_expires_at,
         created_at, updated_at
       ) values (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9::jsonb, 'pending', 0, now() + ($10::text || ' milliseconds')::interval,
         now(), now()
       )
       returning *`,
      [
        randomUUID(),
        connector.tenant_id,
        connector.id,
        meta.capability,
        toolName,
        runId,
        sessionId,
        idempotencyKey,
        argumentsPayload.serialized,
        String(timeoutMs),
      ],
    );
    if (!inserted) throw new Error("connector invocation insert failed");
    return { row: inserted, meta };
  });
  if (prepared.row.status === "completed") {
    return (prepared.row.result ?? null) as JsonValue;
  }
  if (
    prepared.row.status === "failed" ||
    prepared.row.status === "expired" ||
    prepared.row.status === "cancelled"
  ) {
    throw invocationErrorFromRow(prepared.row);
  }
  return waitForConnectorInvocation(db, {
    tenantId: prepared.row.tenant_id,
    connectorId: prepared.row.connector_id,
    invocationId: prepared.row.id,
    deadline: Date.now() + timeoutMs,
    pollIntervalMs,
  });
}

export async function cleanupExpiredConnectorInvocations(
  db: Database,
  options: { tenantId?: string; connectorId?: string } | string = {},
): Promise<number> {
  const normalized =
    typeof options === "string" ? { tenantId: options } : isRecord(options) ? options : {};
  const tenantId = normalized.tenantId ?? null;
  const connectorId = normalized.connectorId ?? null;
  return withTx(db, async (runner) => {
    const expiredPending = await sqlRows<{ id: string }>(
      runner,
      `update private_connector_invocations
       set status = 'expired',
           error = $3::jsonb,
           updated_at = now()
       where status = 'pending'
         and request_expires_at <= now()
         and ($1::text is null or tenant_id = $1)
         and ($2::text is null or connector_id = $2)
       returning id`,
      [
        tenantId,
        connectorId,
        JSON.stringify({
          code: "CONNECTOR_INVOCATION_TIMEOUT",
          message: "Connector invocation timed out before delivery.",
          outcomeUnknown: false,
        }),
      ],
    );
    const expiredClaimed = await sqlRows<{ id: string }>(
      runner,
      `update private_connector_invocations
       set status = 'expired',
           error = $3::jsonb,
           updated_at = now()
       where status = 'claimed'
         and (
           (lease_expires_at is not null and lease_expires_at <= now())
           or request_expires_at <= now()
         )
         and ($1::text is null or tenant_id = $1)
         and ($2::text is null or connector_id = $2)
       returning id`,
      [
        tenantId,
        connectorId,
        JSON.stringify({
          code: "CONNECTOR_INVOCATION_TIMEOUT",
          message: "Connector invocation expired while claimed.",
          outcomeUnknown: true,
          reason: "lease_expired",
        }),
      ],
    );
    return expiredPending.length + expiredClaimed.length;
  });
}

export async function validateConnectorToolBinding(
  db: Database,
  scopeInput: PrivateConnectorScope,
  input: { connectorId: string; capability: string; service?: string },
): Promise<PilotConnectorCapability> {
  const scope = validateScope(scopeInput);
  const record = inputObject(input, ["connectorId", "capability", "service"], "connector tool binding");
  const connectorId = requireNonEmptyString(record.connectorId, "connectorId");
  const capability = requireNonEmptyString(record.capability, "capability");
  let service: string | undefined;
  if (record.service !== undefined && record.service !== null) {
    if (typeof record.service !== "string") {
      throw new PrivateConnectorError(400, "INVALID_CONNECTOR_INPUT", "service must be a string.", {
        field: "service",
      });
    }
    service = record.service.trim();
  }
  const connector = await requireConnectorInScope(db, scope, connectorId);
  assertConnectorActive(connector);
  const allowlisted = findPilotCapability(capability, service);
  if (!allowlisted) {
    if (service !== undefined && !PILOT_ALLOWED_SERVICES.has(service)) {
      throw new PrivateConnectorError(
        403,
        "CONNECTOR_DESTINATION_UNREGISTERED",
        `Service "${service}" is not a registered connector destination.`,
      );
    }
    throw new PrivateConnectorError(
      403,
      "CONNECTOR_CAPABILITY_NOT_ALLOWED",
      `Capability "${capability}" is not allowlisted for the private connector pilot.`,
    );
  }
  const meta = await requireConnectorCapability(db, connector, capability, 403);
  if (service !== undefined && service !== meta.service) {
    throw new PrivateConnectorError(
      403,
      "CONNECTOR_DESTINATION_UNREGISTERED",
      `Service "${service}" is not a registered connector destination.`,
    );
  }
  return { ...meta };
}
