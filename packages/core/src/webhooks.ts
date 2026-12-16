import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Database } from "../../db/src/db.js";
import { assertSafeToolUrl, redactSecrets } from "./security.js";
import { decryptUiSecret, encryptUiSecret } from "./ui-auth.js";

/**
 * Signed outbound webhook delivery and replay (AGT-60).
 *
 * Endpoints are administrator-controlled scoped resources with event filters,
 * an active/previous HMAC signing key, a bounded retry budget and a timeout.
 * Domain events are persisted with a stable event ID and fanned out into
 * durable delivery rows in the same transaction as the committed change.
 * Delivery attempts sign the exact transmitted JSON bytes; retries reuse the
 * same event ID and body. Replays only resend the stored event and never
 * invoke the underlying business tool.
 */

export const WEBHOOK_SCHEMA_VERSION = "1.0";
export const WEBHOOK_EVENT_TYPES = [
  "workflow.run.completed",
  "workflow.run.failed",
  "workflow.run.cancelled",
  "workflow.approval.decided",
  "workflow.approval.invalidated",
  "tool_effect.resolved",
  "webhook.test",
] as const;

export interface WebhookScope {
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  legacyDefault: boolean;
}

export class WebhookError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
    readonly fieldPath?: string,
  ) {
    super(message);
    this.name = "WebhookError";
  }
}

type QueryRunner = {
  query(text: string, values?: unknown[]): Promise<unknown>;
};

export interface WebhookEndpointRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  name: string;
  description: string | null;
  url: string;
  allowed_hosts: string[];
  status: "active" | "inactive";
  event_filters: string[];
  max_attempts: number;
  timeout_ms: number;
  retry_backoff_ms: number;
  active_key_id: string;
  active_secret_encrypted: string;
  previous_key_id: string | null;
  previous_secret_encrypted: string | null;
  previous_key_expires_at: Date | null;
  created_by_principal_id: string | null;
  created_at: Date;
  updated_at: Date;
  deactivated_at: Date | null;
  last_tested_at: Date | null;
}

interface WebhookEventRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  type: string;
  schema_version: string;
  occurred_at: Date;
  deployment_id: string | null;
  payload: Record<string, unknown>;
  created_at: Date;
}

interface WebhookDeliveryRow {
  id: string;
  tenant_id: string;
  endpoint_id: string;
  event_id: string;
  status: string;
  attempts: number;
  max_attempts: number;
  replay_count: number;
  next_attempt_at: Date;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  last_status_code: number | null;
  last_error: string | null;
  last_duration_ms: number | null;
  last_attempt_at: Date | null;
  delivered_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const SCOPE_SQL = (alias: string, start: number): string => {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("tenant_id")} = $${start} and ((${col("project_id")} = $${start + 1} and ${col("environment_id")} = $${start + 2}) or ($${start + 3}::boolean and ${col("project_id")} is null and ${col("environment_id")} is null)))`;
};

function rowsOf(value: unknown): Array<Record<string, any>> {
  if (Array.isArray(value)) return value as Array<Record<string, any>>;
  if (value && typeof value === "object" && "rows" in value) {
    return ((value as { rows?: Array<Record<string, any>> }).rows ?? []) as Array<Record<string, any>>;
  }
  return [];
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry));
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactValue(entry)]));
  }
  return value;
}

export function webhookSignature(secret: string, rawBody: string | Uint8Array): string {
  const hmac = createHmac("sha256", secret);
  hmac.update(rawBody);
  return `sha256=${hmac.digest("hex")}`;
}

export function endpointMatchesEvent(filters: unknown, eventType: string): boolean {
  if (!Array.isArray(filters)) return false;
  return filters.some((entry) => {
    if (typeof entry !== "string" || !entry) return false;
    if (entry === "*" || entry === eventType) return true;
    if (entry.endsWith(".*")) return eventType.startsWith(`${entry.slice(0, -1)}`);
    return false;
  });
}

export function serializeWebhookEndpoint(row: WebhookEndpointRow): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    description: row.description ?? null,
    url: row.url,
    allowedHosts: Array.isArray(row.allowed_hosts) ? row.allowed_hosts : [],
    status: row.status,
    eventFilters: Array.isArray(row.event_filters) ? row.event_filters : [],
    maxAttempts: Number(row.max_attempts),
    timeoutMs: Number(row.timeout_ms),
    retryBackoffMs: Number(row.retry_backoff_ms),
    activeKeyId: row.active_key_id,
    previousKeyId: row.previous_key_id ?? null,
    previousKeyExpiresAt: iso(row.previous_key_expires_at),
    secretConfigured: Boolean(row.active_secret_encrypted),
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    deactivatedAt: iso(row.deactivated_at),
    lastTestedAt: iso(row.last_tested_at),
  };
}

export function serializeWebhookEvent(row: WebhookEventRow): Record<string, unknown> {
  return {
    id: row.id,
    type: row.type,
    schemaVersion: row.schema_version,
    occurredAt: iso(row.occurred_at),
    deploymentId: row.deployment_id ?? null,
    payload: redactValue(row.payload ?? {}),
    createdAt: iso(row.created_at),
  };
}

export function serializeWebhookDelivery(row: Record<string, any>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    endpointId: row.endpoint_id,
    endpointName: row.endpoint_name ?? null,
    endpointStatus: row.endpoint_status ?? null,
    endpointUrl: row.endpoint_url ?? null,
    eventId: row.event_id,
    eventType: row.event_type ?? null,
    eventOccurredAt: iso(row.event_occurred_at),
    eventPayload: row.event_payload === undefined ? null : redactValue(row.event_payload),
    status: row.status,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    replayCount: Number(row.replay_count ?? 0),
    nextAttemptAt: iso(row.next_attempt_at),
    lastStatusCode: row.last_status_code === null ? null : Number(row.last_status_code),
    lastError: row.last_error ? redactSecrets(String(row.last_error)) : null,
    lastDurationMs: row.last_duration_ms === null ? null : Number(row.last_duration_ms),
    lastAttemptAt: iso(row.last_attempt_at),
    deliveredAt: iso(row.delivered_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    attemptLog: Array.isArray(row.attempts_log) ? row.attempts_log : [],
  };
}

function validateEndpointInput(input: {
  name: string;
  url: string;
  allowedHosts?: unknown;
  eventFilters?: unknown;
  maxAttempts?: unknown;
  timeoutMs?: unknown;
  retryBackoffMs?: unknown;
}): {
  name: string;
  url: string;
  allowedHosts: string[];
  eventFilters: string[];
  maxAttempts: number;
  timeoutMs: number;
  retryBackoffMs: number;
} {
  const name = input.name.trim();
  if (!name) throw new WebhookError(400, "INVALID_WEBHOOK_ENDPOINT", "name is required", {}, "name");
  const rawUrl = input.url.trim();
  if (!rawUrl) throw new WebhookError(400, "INVALID_WEBHOOK_ENDPOINT", "url is required", {}, "url");
  const allowedHosts =
    input.allowedHosts === undefined
      ? []
      : Array.isArray(input.allowedHosts) &&
          input.allowedHosts.every((entry): entry is string => typeof entry === "string")
        ? input.allowedHosts.map((entry) => entry.trim().toLowerCase()).filter(Boolean)
        : (() => {
            throw new WebhookError(
              400,
              "INVALID_WEBHOOK_ENDPOINT",
              "allowedHosts must be an array of hostnames",
              {},
              "allowedHosts",
            );
          })();
  let url: string;
  try {
    url = assertSafeToolUrl(rawUrl, allowedHosts.length > 0 ? allowedHosts : undefined).toString();
  } catch (error) {
    throw new WebhookError(
      400,
      "INVALID_WEBHOOK_URL",
      error instanceof Error ? error.message : "webhook url is not allowed",
      {},
      "url",
    );
  }
  const eventFilters =
    input.eventFilters === undefined ? [] : input.eventFilters;
  if (
    !Array.isArray(eventFilters) ||
    eventFilters.some((entry) => typeof entry !== "string" || !/^[a-z0-9_.*-]+$/i.test(entry))
  ) {
    throw new WebhookError(
      400,
      "INVALID_WEBHOOK_ENDPOINT",
      "eventFilters must be an array of event names or wildcards like workflow.*",
      {},
      "eventFilters",
    );
  }
  const intField = (value: unknown, fallback: number, min: number, max: number, field: string): number => {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new WebhookError(
        400,
        "INVALID_WEBHOOK_ENDPOINT",
        `${field} must be an integer between ${min} and ${max}`,
        {},
        field,
      );
    }
    return value;
  };
  return {
    name,
    url,
    allowedHosts,
    eventFilters: eventFilters as string[],
    maxAttempts: intField(input.maxAttempts, 3, 1, 10, "maxAttempts"),
    timeoutMs: intField(input.timeoutMs, 5000, 100, 30_000, "timeoutMs"),
    retryBackoffMs: intField(input.retryBackoffMs, 1000, 10, 3_600_000, "retryBackoffMs"),
  };
}

function generateKey(): { keyId: string; secret: string } {
  return {
    keyId: `whk_${randomBytes(8).toString("hex")}`,
    secret: `whsec_${randomBytes(24).toString("hex")}`,
  };
}

async function requireEndpoint(
  db: Database,
  scope: WebhookScope,
  endpointId: string,
): Promise<WebhookEndpointRow> {
  const row = await db.one<WebhookEndpointRow>(
    `select * from webhook_endpoints where id = $1 and ${SCOPE_SQL("", 2)}`,
    [endpointId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!row) throw new WebhookError(404, "NOT_FOUND", "webhook endpoint not found");
  return row;
}

export async function createWebhookEndpoint(
  db: Database,
  secretsKey: string,
  input: {
    scope: WebhookScope;
    name: string;
    description?: string;
    url: string;
    allowedHosts?: unknown;
    eventFilters?: unknown;
    maxAttempts?: unknown;
    timeoutMs?: unknown;
    retryBackoffMs?: unknown;
    principalId?: string;
  },
): Promise<{ endpoint: Record<string, unknown>; signingSecret: string; signingKeyId: string }> {
  const validated = validateEndpointInput(input);
  const key = generateKey();
  const id = randomUUID();
  try {
    const row = await db.one<WebhookEndpointRow>(
      `insert into webhook_endpoints(
         id, tenant_id, project_id, environment_id, name, description, url, allowed_hosts,
         status, event_filters, max_attempts, timeout_ms, retry_backoff_ms,
         active_key_id, active_secret_encrypted, created_by_principal_id
       ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'active', $9::jsonb, $10, $11, $12, $13, $14, $15)
       returning *`,
      [
        id,
        input.scope.tenantId,
        input.scope.projectId,
        input.scope.environmentId,
        validated.name,
        input.description ?? null,
        validated.url,
        JSON.stringify(validated.allowedHosts),
        JSON.stringify(validated.eventFilters),
        validated.maxAttempts,
        validated.timeoutMs,
        validated.retryBackoffMs,
        key.keyId,
        encryptUiSecret(secretsKey, key.secret),
        input.principalId ?? null,
      ],
    );
    return {
      endpoint: serializeWebhookEndpoint(row!),
      signingSecret: key.secret,
      signingKeyId: key.keyId,
    };
  } catch (error) {
    if (error && typeof error === "object" && (error as { code?: unknown }).code === "23505") {
      throw new WebhookError(409, "WEBHOOK_EXISTS", `webhook endpoint "${validated.name}" already exists in this scope`);
    }
    throw error;
  }
}

export async function listWebhookEndpoints(
  db: Database,
  scope: WebhookScope,
): Promise<Array<Record<string, unknown>>> {
  const rows = await db.query<WebhookEndpointRow>(
    `select * from webhook_endpoints where ${SCOPE_SQL("", 1)} order by created_at desc limit 200`,
    [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  return rows.map(serializeWebhookEndpoint);
}

export async function getWebhookEndpoint(
  db: Database,
  scope: WebhookScope,
  endpointId: string,
): Promise<Record<string, unknown>> {
  const endpoint = await requireEndpoint(db, scope, endpointId);
  return serializeWebhookEndpoint(endpoint);
}

export async function rotateWebhookEndpointKey(
  db: Database,
  secretsKey: string,
  scope: WebhookScope,
  endpointId: string,
  input: { graceSeconds?: number } = {},
): Promise<{ endpoint: Record<string, unknown>; signingSecret: string; signingKeyId: string }> {
  const graceSeconds = Math.max(0, Math.min(30 * 24 * 3600, Math.trunc(input.graceSeconds ?? 3600)));
  const key = generateKey();
  const row = await db.tx(async (client) => {
    const existing = rowsOf(
      await client.query(
        `select * from webhook_endpoints where id = $1 and ${SCOPE_SQL("", 2)} for update`,
        [endpointId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
      ),
    )[0] as WebhookEndpointRow | undefined;
    if (!existing) throw new WebhookError(404, "NOT_FOUND", "webhook endpoint not found");
    const updated = rowsOf(
      await client.query(
        `update webhook_endpoints
         set previous_key_id = active_key_id,
             previous_secret_encrypted = active_secret_encrypted,
             previous_key_expires_at = now() + ($2::text || ' seconds')::interval,
             active_key_id = $3,
             active_secret_encrypted = $4,
             updated_at = now()
         where id = $1 returning *`,
        [endpointId, String(graceSeconds), key.keyId, encryptUiSecret(secretsKey, key.secret)],
      ),
    )[0] as WebhookEndpointRow;
    return updated;
  });
  return {
    endpoint: serializeWebhookEndpoint(row),
    signingSecret: key.secret,
    signingKeyId: key.keyId,
  };
}

export async function deactivateWebhookEndpoint(
  db: Database,
  scope: WebhookScope,
  endpointId: string,
): Promise<Record<string, unknown>> {
  await requireEndpoint(db, scope, endpointId);
  return db.tx(async (client) => {
    const updated = rowsOf(
      await client.query(
        `update webhook_endpoints
         set status = 'inactive', deactivated_at = coalesce(deactivated_at, now()), updated_at = now()
         where id = $1 returning *`,
        [endpointId],
      ),
    )[0] as WebhookEndpointRow;
    await client.query(
      `update webhook_deliveries
       set status = 'cancelled', last_error = 'endpoint_inactive', lease_owner = null,
           lease_expires_at = null, updated_at = now()
       where endpoint_id = $1 and status in ('pending', 'retrying')`,
      [endpointId],
    );
    return serializeWebhookEndpoint(updated);
  });
}

export async function activateWebhookEndpoint(
  db: Database,
  scope: WebhookScope,
  endpointId: string,
): Promise<Record<string, unknown>> {
  await requireEndpoint(db, scope, endpointId);
  const row = await db.one<WebhookEndpointRow>(
    `update webhook_endpoints
     set status = 'active', deactivated_at = null, updated_at = now()
     where id = $1 and ${SCOPE_SQL("", 2)} returning *`,
    [endpointId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  return serializeWebhookEndpoint(row!);
}

/**
 * Persist an event and fan it out to matching active endpoints in the same
 * scope. Safe to call inside the transaction committing the domain change.
 */
export async function emitWebhookEvent(
  runner: QueryRunner,
  input: {
    scope: WebhookScope;
    type: string;
    payload: Record<string, unknown>;
    deploymentId?: string | null;
    occurredAt?: Date;
  },
): Promise<{ event: Record<string, unknown>; deliveryIds: string[] }> {
  const eventId = `evt_${randomUUID()}`;
  const occurredAt = input.occurredAt ?? new Date();
  const payload = redactValue(input.payload) as Record<string, unknown>;
  await runner.query(
    `insert into webhook_events(
       id, tenant_id, project_id, environment_id, type, schema_version, occurred_at, deployment_id, payload
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [
      eventId,
      input.scope.tenantId,
      input.scope.projectId,
      input.scope.environmentId,
      input.type,
      WEBHOOK_SCHEMA_VERSION,
      occurredAt,
      input.deploymentId ?? null,
      JSON.stringify(payload),
    ],
  );
  const endpoints = rowsOf(
    await runner.query(
      `select * from webhook_endpoints where ${SCOPE_SQL("", 1)} and status = 'active'`,
      [input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
    ),
  ) as WebhookEndpointRow[];
  const deliveryIds: string[] = [];
  for (const endpoint of endpoints) {
    if (!endpointMatchesEvent(endpoint.event_filters, input.type)) continue;
    const deliveryId = randomUUID();
    await runner.query(
      `insert into webhook_deliveries(
         id, tenant_id, endpoint_id, event_id, status, attempts, max_attempts, next_attempt_at
       ) values ($1, $2, $3, $4, 'pending', 0, $5, $6)
       on conflict (endpoint_id, event_id) do nothing`,
      [deliveryId, input.scope.tenantId, endpoint.id, eventId, Number(endpoint.max_attempts), occurredAt],
    );
    deliveryIds.push(deliveryId);
  }
  return {
    event: {
      id: eventId,
      type: input.type,
      schemaVersion: WEBHOOK_SCHEMA_VERSION,
      occurredAt: occurredAt.toISOString(),
      deploymentId: input.deploymentId ?? null,
      payload,
    },
    deliveryIds,
  };
}

export async function emitWebhookEventWithDb(
  db: Database,
  input: Parameters<typeof emitWebhookEvent>[1],
): Promise<{ event: Record<string, unknown>; deliveryIds: string[] }> {
  return db.tx(async (client) => emitWebhookEvent(client, input));
}

export function webhookRequestBody(event: {
  id: string;
  type: string;
  schema_version?: string;
  schemaVersion?: string;
  occurred_at?: Date | string;
  occurredAt?: string;
  deployment_id?: string | null;
  deploymentId?: string | null;
  payload: unknown;
}): string {
  return JSON.stringify({
    id: event.id,
    type: event.type,
    schemaVersion: event.schemaVersion ?? event.schema_version ?? WEBHOOK_SCHEMA_VERSION,
    occurredAt: iso(event.occurredAt ?? event.occurred_at) ?? new Date(0).toISOString(),
    deploymentId: event.deploymentId ?? event.deployment_id ?? null,
    data: event.payload ?? {},
  });
}

export interface DispatchWebhookDeliveriesInput {
  tenantId: string;
  projectId?: string | null;
  environmentId?: string | null;
  legacyDefault?: boolean;
  now?: Date;
  limit?: number;
  deliveryId?: string;
  endpointId?: string;
  fetchImpl?: typeof fetch;
  owner?: string;
}

async function attemptDelivery(
  db: Database,
  secretsKey: string,
  delivery: WebhookDeliveryRow & {
    endpoint: WebhookEndpointRow;
    event: WebhookEventRow;
  },
  now: Date,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  const endpoint = delivery.endpoint;
  const event = delivery.event;
  const attemptNumber = Number(delivery.attempts);
  const startedMs = Date.now();
  const attemptId = randomUUID();
  const body = webhookRequestBody(event as unknown as { id: string; type: string; payload: unknown });
  let responseStatus: number | null = null;
  let errorMessage: string | null = null;
  let success = false;
  try {
    const secret = decryptUiSecret(secretsKey, endpoint.active_secret_encrypted);
    const signature = webhookSignature(secret, body);
    let previousSignature: string | null = null;
    if (
      endpoint.previous_secret_encrypted &&
      endpoint.previous_key_id &&
      endpoint.previous_key_expires_at &&
      new Date(endpoint.previous_key_expires_at).getTime() > now.getTime()
    ) {
      try {
        previousSignature = webhookSignature(
          decryptUiSecret(secretsKey, endpoint.previous_secret_encrypted),
          body,
        );
      } catch {
        previousSignature = null;
      }
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("webhook delivery timeout")), Number(endpoint.timeout_ms));
    try {
      const response = await fetchImpl(endpoint.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Kasitek-Agents-Webhook/1.0",
          "x-kasitek-event-id": event.id,
          "x-kasitek-event-type": event.type,
          "x-kasitek-delivery-id": delivery.id,
          "x-kasitek-attempt": String(attemptNumber),
          "x-kasitek-replay": String(delivery.replay_count ?? 0),
          "x-kasitek-timestamp": iso(event.occurred_at) ?? "",
          "x-kasitek-signature-key": endpoint.active_key_id,
          "x-kasitek-signature": signature,
          ...(previousSignature
            ? {
                "x-kasitek-signature-key-previous": endpoint.previous_key_id ?? "",
                "x-kasitek-signature-previous": previousSignature,
              }
            : {}),
        },
        body,
        redirect: "error",
        signal: controller.signal,
      });
      responseStatus = response.status;
      // Drain the body so sockets are reusable and cleanup runs.
      await response.text().catch(() => undefined);
      if (response.ok) success = true;
      else errorMessage = `receiver returned HTTP ${response.status}`;
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    errorMessage = redactSecrets(error instanceof Error ? error.message : String(error));
  }
  const durationMs = Math.max(0, Date.now() - startedMs);
  const finishedAt = new Date();

  await db.tx(async (client) => {
    await client.query(
      `insert into webhook_delivery_attempts(
         id, delivery_id, attempt, replay_round, event_id, signature_key_id,
         status_code, error, duration_ms, started_at, finished_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        attemptId,
        delivery.id,
        attemptNumber,
        Number(delivery.replay_count ?? 0),
        event.id,
        endpoint.active_key_id,
        responseStatus,
        errorMessage,
        durationMs,
        now,
        finishedAt,
      ],
    );
    if (success) {
      await client.query(
        `update webhook_deliveries
         set status = 'delivered', delivered_at = $2, last_status_code = $3, last_error = null,
             last_duration_ms = $4, lease_owner = null, lease_expires_at = null,
             next_attempt_at = $2, updated_at = $2
         where id = $1`,
        [delivery.id, now, responseStatus, durationMs],
      );
    } else if (attemptNumber >= Number(delivery.max_attempts)) {
      await client.query(
        `update webhook_deliveries
         set status = 'dead', last_status_code = $2, last_error = $3, last_duration_ms = $4,
             lease_owner = null, lease_expires_at = null, updated_at = $5
         where id = $1`,
        [delivery.id, responseStatus, errorMessage, durationMs, now],
      );
    } else {
      const backoff = Math.min(
        Number(endpoint.retry_backoff_ms) * 2 ** Math.max(0, attemptNumber - 1),
        3_600_000,
      );
      await client.query(
        `update webhook_deliveries
         set status = 'retrying', next_attempt_at = $2, last_status_code = $3, last_error = $4,
             last_duration_ms = $5, lease_owner = null, lease_expires_at = null, updated_at = $6
         where id = $1`,
        [delivery.id, new Date(now.getTime() + backoff), responseStatus, errorMessage, durationMs, now],
      );
    }
  });
  const updated = await loadDeliveryWithContext(db, delivery.id);
  return serializeWebhookDelivery(updated as never);
}

async function loadDeliveryWithContext(
  db: Database,
  deliveryId: string,
): Promise<Record<string, any> | undefined> {
  const row = await db.one<Record<string, any>>(
    `select d.*, e.name as endpoint_name, e.status as endpoint_status, e.url as endpoint_url,
            ev.type as event_type, ev.occurred_at as event_occurred_at, ev.payload as event_payload
     from webhook_deliveries d
     join webhook_endpoints e on e.id = d.endpoint_id
     join webhook_events ev on ev.id = d.event_id
     where d.id = $1`,
    [deliveryId],
  );
  if (!row) return undefined;
  const attempts = await db.query<Record<string, unknown>>(
    `select id, attempt, replay_round, event_id, signature_key_id, status_code, error,
            duration_ms, started_at, finished_at
     from webhook_delivery_attempts where delivery_id = $1 order by started_at asc, attempt asc`,
    [deliveryId],
  );
  return {
    ...row,
    attempts_log: attempts.map((entry) => ({
      id: entry.id,
      attempt: Number(entry.attempt),
      replayRound: Number(entry.replay_round ?? 0),
      eventId: entry.event_id,
      signatureKeyId: entry.signature_key_id ?? null,
      statusCode: entry.status_code === null ? null : Number(entry.status_code),
      error: entry.error ? redactSecrets(String(entry.error)) : null,
      durationMs: entry.duration_ms === null ? null : Number(entry.duration_ms),
      startedAt: iso(entry.started_at),
      finishedAt: iso(entry.finished_at),
    })),
  };
}

export async function dispatchWebhookDeliveries(
  db: Database,
  secretsKey: string,
  input: DispatchWebhookDeliveriesInput,
): Promise<{ now: string; processed: Array<Record<string, unknown>> }> {
  const now = input.now ?? new Date();
  const owner = input.owner ?? `webhook-dispatcher-${randomUUID().slice(0, 8)}`;
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
  const projectId = input.projectId ?? null;
  const environmentId = input.environmentId ?? null;
  const legacyDefault = input.legacyDefault === true;
  // Reclaim expired delivery leases (outbox pattern).
  await db.query(
    `update webhook_deliveries
     set status = 'retrying', lease_owner = null, lease_expires_at = null, updated_at = $1
     where tenant_id = $2 and status = 'delivering'
       and lease_expires_at is not null and lease_expires_at < $1`,
    [now, input.tenantId],
  );
  const due = await db.query<WebhookDeliveryRow & Record<string, any>>(
    `select d.*,
            e.id as e_id, e.tenant_id as e_tenant_id, e.project_id as e_project_id,
            e.environment_id as e_environment_id, e.name as e_name, e.url as e_url,
            e.allowed_hosts as e_allowed_hosts, e.status as e_status, e.event_filters as e_event_filters,
            e.max_attempts as e_max_attempts, e.timeout_ms as e_timeout_ms,
            e.retry_backoff_ms as e_retry_backoff_ms, e.active_key_id as e_active_key_id,
            e.active_secret_encrypted as e_active_secret_encrypted, e.previous_key_id as e_previous_key_id,
            e.previous_secret_encrypted as e_previous_secret_encrypted,
            e.previous_key_expires_at as e_previous_key_expires_at, e.created_by_principal_id as e_created_by_principal_id,
            e.created_at as e_created_at, e.updated_at as e_updated_at, e.deactivated_at as e_deactivated_at,
            e.last_tested_at as e_last_tested_at,
            ev.id as ev_id, ev.tenant_id as ev_tenant_id, ev.project_id as ev_project_id,
            ev.environment_id as ev_environment_id, ev.type as ev_type, ev.schema_version as ev_schema_version,
            ev.occurred_at as ev_occurred_at, ev.deployment_id as ev_deployment_id,
            ev.payload as ev_payload, ev.created_at as ev_created_at
     from webhook_deliveries d
     join webhook_endpoints e on e.id = d.endpoint_id
     join webhook_events ev on ev.id = d.event_id
     where d.tenant_id = $1
       and (($2::text is null and $3::text is null) or (e.project_id = $2 and e.environment_id = $3) or ($4::boolean and e.project_id is null and e.environment_id is null))
       and d.status in ('pending', 'retrying')
       and d.next_attempt_at <= $5
       and d.attempts < d.max_attempts
       and ($6::text is null or d.id = $6)
       and ($7::text is null or d.endpoint_id = $7)
     order by d.next_attempt_at asc, d.id asc
     limit $8`,
    [input.tenantId, projectId, environmentId, legacyDefault, now, input.deliveryId ?? null, input.endpointId ?? null, limit],
  );
  const processed: Array<Record<string, unknown>> = [];
  for (const row of due) {
    const endpoint: WebhookEndpointRow = {
      id: row.e_id,
      tenant_id: row.e_tenant_id,
      project_id: row.e_project_id,
      environment_id: row.e_environment_id,
      name: row.e_name,
      description: null,
      url: row.e_url,
      allowed_hosts: row.e_allowed_hosts,
      status: row.e_status,
      event_filters: row.e_event_filters,
      max_attempts: Number(row.e_max_attempts),
      timeout_ms: Number(row.e_timeout_ms),
      retry_backoff_ms: Number(row.e_retry_backoff_ms),
      active_key_id: row.e_active_key_id,
      active_secret_encrypted: row.e_active_secret_encrypted,
      previous_key_id: row.e_previous_key_id,
      previous_secret_encrypted: row.e_previous_secret_encrypted,
      previous_key_expires_at: row.e_previous_key_expires_at,
      created_by_principal_id: row.e_created_by_principal_id,
      created_at: row.e_created_at,
      updated_at: row.e_updated_at,
      deactivated_at: row.e_deactivated_at,
      last_tested_at: row.e_last_tested_at,
    };
    const event: WebhookEventRow = {
      id: row.ev_id,
      tenant_id: row.ev_tenant_id,
      project_id: row.ev_project_id,
      environment_id: row.ev_environment_id,
      type: row.ev_type,
      schema_version: row.ev_schema_version,
      occurred_at: row.ev_occurred_at,
      deployment_id: row.ev_deployment_id,
      payload: row.ev_payload,
      created_at: row.ev_created_at,
    };
    if (endpoint.status !== "active") {
      await db.query(
        `update webhook_deliveries
         set status = 'cancelled', last_error = 'endpoint_inactive', lease_owner = null,
             lease_expires_at = null, updated_at = $2
         where id = $1`,
        [row.id, now],
      );
      const cancelled = await loadDeliveryWithContext(db, row.id);
      if (cancelled) processed.push(serializeWebhookDelivery(cancelled as never));
      continue;
    }
    // Claim with a conditional update so concurrent dispatchers cannot double-send.
    const claimed = await db.query<WebhookDeliveryRow>(
      `update webhook_deliveries
       set status = 'delivering', attempts = attempts + 1, last_attempt_at = $2,
           lease_owner = $3, lease_expires_at = $4, updated_at = $2
       where id = $1 and status in ('pending', 'retrying')
       returning *`,
      [
        row.id,
        now,
        owner,
        new Date(now.getTime() + Math.max(30_000, Number(endpoint.timeout_ms) + 10_000)),
      ],
    );
    const claimedRow = claimed[0];
    if (!claimedRow) continue;
    const delivery: WebhookDeliveryRow = {
      ...row,
      ...claimedRow,
    };
    const result = await attemptDelivery(
      db,
      secretsKey,
      { ...delivery, endpoint, event },
      now,
      input.fetchImpl ?? fetch,
    );
    processed.push(result);
  }
  return { now: now.toISOString(), processed };
}

export async function listWebhookDeliveries(
  db: Database,
  scope: WebhookScope,
  filters: { endpointId?: string; status?: string; limit?: number } = {},
): Promise<Array<Record<string, unknown>>> {
  const rows = await db.query<Record<string, any>>(
    `select d.*, e.name as endpoint_name, e.status as endpoint_status, e.url as endpoint_url,
            ev.type as event_type, ev.occurred_at as event_occurred_at, ev.payload as event_payload
     from webhook_deliveries d
     join webhook_endpoints e on e.id = d.endpoint_id
     join webhook_events ev on ev.id = d.event_id
     where d.tenant_id = $1
       and (($2::text is null and $3::text is null) or (e.project_id = $2 and e.environment_id = $3) or ($4::boolean and e.project_id is null and e.environment_id is null))
       and ($5::text is null or d.endpoint_id = $5)
       and ($6::text is null or d.status = $6)
     order by d.created_at desc, d.id desc
     limit $7`,
    [
      scope.tenantId,
      scope.projectId,
      scope.environmentId,
      scope.legacyDefault,
      filters.endpointId ?? null,
      filters.status ?? null,
      Math.min(Math.max(filters.limit ?? 50, 1), 200),
    ],
  );
  if (rows.length === 0) return [];
  const ids = rows.map((row) => String(row.id));
  const attempts = await db.query<Record<string, any>>(
    `select id, delivery_id, attempt, replay_round, event_id, signature_key_id, status_code, error,
            duration_ms, started_at, finished_at
     from webhook_delivery_attempts where delivery_id = any($1::text[])
     order by started_at asc, attempt asc`,
    [ids],
  );
  const grouped = new Map<string, Array<Record<string, unknown>>>();
  for (const entry of attempts) {
    const list = grouped.get(String(entry.delivery_id)) ?? [];
    list.push({
      id: entry.id,
      attempt: Number(entry.attempt),
      replayRound: Number(entry.replay_round ?? 0),
      eventId: entry.event_id,
      signatureKeyId: entry.signature_key_id ?? null,
      statusCode: entry.status_code === null ? null : Number(entry.status_code),
      error: entry.error ? redactSecrets(String(entry.error)) : null,
      durationMs: entry.duration_ms === null ? null : Number(entry.duration_ms),
      startedAt: iso(entry.started_at),
      finishedAt: iso(entry.finished_at),
    });
    grouped.set(String(entry.delivery_id), list);
  }
  return rows.map((row) =>
    serializeWebhookDelivery({
      ...(row as unknown as Record<string, any>),
      attempts_log: grouped.get(String(row.id)) ?? [],
    }),
  );
}

export async function getWebhookDelivery(
  db: Database,
  scope: WebhookScope,
  deliveryId: string,
): Promise<Record<string, unknown>> {
  const row = await db.one<Record<string, any>>(
    `select d.*, e.name as endpoint_name, e.status as endpoint_status, e.url as endpoint_url,
            ev.type as event_type, ev.occurred_at as event_occurred_at, ev.payload as event_payload
     from webhook_deliveries d
     join webhook_endpoints e on e.id = d.endpoint_id
     join webhook_events ev on ev.id = d.event_id
     where d.id = $1 and d.tenant_id = $2
       and (($3::text is null and $4::text is null) or (e.project_id = $3 and e.environment_id = $4) or ($5::boolean and e.project_id is null and e.environment_id is null))`,
    [deliveryId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!row) throw new WebhookError(404, "NOT_FOUND", "webhook delivery not found");
  const attempts = await db.query<Record<string, unknown>>(
    `select id, attempt, replay_round, event_id, signature_key_id, status_code, error,
            duration_ms, started_at, finished_at
     from webhook_delivery_attempts where delivery_id = $1 order by started_at asc, attempt asc`,
    [deliveryId],
  );
  return serializeWebhookDelivery({
    ...(row as unknown as Record<string, any>),
    attempts_log: attempts.map((entry) => ({
      id: entry.id,
      attempt: Number(entry.attempt),
      replayRound: Number(entry.replay_round ?? 0),
      eventId: entry.event_id,
      signatureKeyId: entry.signature_key_id ?? null,
      statusCode: entry.status_code === null ? null : Number(entry.status_code),
      error: entry.error ? redactSecrets(String(entry.error)) : null,
      durationMs: entry.duration_ms === null ? null : Number(entry.duration_ms),
      startedAt: iso(entry.started_at),
      finishedAt: iso(entry.finished_at),
    })),
  });
}

export async function sendWebhookTestDelivery(
  db: Database,
  secretsKey: string,
  scope: WebhookScope,
  endpointId: string,
  input: { principalId?: string; now?: Date } = {},
): Promise<{ event: Record<string, unknown>; delivery: Record<string, unknown> }> {
  const endpoint = await requireEndpoint(db, scope, endpointId);
  if (endpoint.status !== "active") {
    throw new WebhookError(409, "ENDPOINT_INACTIVE", "inactive webhook endpoint cannot send deliveries");
  }
  const now = input.now ?? new Date();
  const eventId = `evt_${randomUUID()}`;
  const payload = {
    endpointId: endpoint.id,
    message: "Test delivery from Kasitek Agents",
    requestedBy: input.principalId ?? null,
  };
  const deliveryId = randomUUID();
  await db.tx(async (client) => {
    await client.query(
      `insert into webhook_events(
         id, tenant_id, project_id, environment_id, type, schema_version, occurred_at, deployment_id, payload
       ) values ($1, $2, $3, $4, 'webhook.test', $5, $6, null, $7::jsonb)`,
      [
        eventId,
        endpoint.tenant_id,
        endpoint.project_id,
        endpoint.environment_id,
        WEBHOOK_SCHEMA_VERSION,
        now,
        JSON.stringify(payload),
      ],
    );
    await client.query(
      `insert into webhook_deliveries(
         id, tenant_id, endpoint_id, event_id, status, attempts, max_attempts, next_attempt_at
       ) values ($1, $2, $3, $4, 'pending', 0, $5, $6)`,
      [deliveryId, endpoint.tenant_id, endpoint.id, eventId, Number(endpoint.max_attempts), now],
    );
    await client.query(`update webhook_endpoints set last_tested_at = $2, updated_at = $2 where id = $1`, [
      endpoint.id,
      now,
    ]);
  });
  await dispatchWebhookDeliveries(db, secretsKey, {
    tenantId: endpoint.tenant_id,
    projectId: endpoint.project_id,
    environmentId: endpoint.environment_id,
    legacyDefault: endpoint.project_id === null && endpoint.environment_id === null,
    now,
    deliveryId,
    limit: 1,
  });
  const delivery = await getWebhookDelivery(db, scope, deliveryId);
  return {
    event: {
      id: eventId,
      type: "webhook.test",
      schemaVersion: WEBHOOK_SCHEMA_VERSION,
      occurredAt: now.toISOString(),
      deploymentId: null,
      payload,
    },
    delivery,
  };
}

export async function replayWebhookDelivery(
  db: Database,
  secretsKey: string,
  scope: WebhookScope,
  deliveryId: string,
  input: { principalId?: string; now?: Date } = {},
): Promise<{ delivery: Record<string, unknown>; replayed: true }> {
  const now = input.now ?? new Date();
  const row = await db.one<WebhookDeliveryRow & { endpoint_status: string; endpoint_project_id: string | null; endpoint_environment_id: string | null }>(
    `select d.*, e.status as endpoint_status, e.project_id as endpoint_project_id,
            e.environment_id as endpoint_environment_id
     from webhook_deliveries d join webhook_endpoints e on e.id = d.endpoint_id
     where d.id = $1 and d.tenant_id = $2
       and (($3::text is null and $4::text is null) or (e.project_id = $3 and e.environment_id = $4) or ($5::boolean and e.project_id is null and e.environment_id is null))`,
    [deliveryId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!row) throw new WebhookError(404, "NOT_FOUND", "webhook delivery not found");
  if (row.endpoint_status !== "active") {
    throw new WebhookError(409, "ENDPOINT_INACTIVE", "inactive webhook endpoint cannot replay deliveries");
  }
  if (row.status === "delivering") {
    throw new WebhookError(409, "DELIVERY_IN_FLIGHT", "delivery attempt is in flight; retry replay later");
  }
  await db.query(
    `update webhook_deliveries
     set status = 'pending', attempts = 0, replay_count = replay_count + 1,
         next_attempt_at = $2, delivered_at = null, last_error = null, last_status_code = null,
         last_duration_ms = null, lease_owner = null, lease_expires_at = null, updated_at = $2
     where id = $1`,
    [deliveryId, now],
  );
  await dispatchWebhookDeliveries(db, secretsKey, {
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    legacyDefault: scope.legacyDefault,
    now,
    deliveryId,
    limit: 1,
  });
  const delivery = await getWebhookDelivery(db, scope, deliveryId);
  return { delivery, replayed: true };
}


/**
 * Process due deliveries across every tenant/scope (worker dispatcher loop).
 */
export async function dispatchAllWebhookDeliveries(
  db: Database,
  secretsKey: string,
  options: {
    now?: Date;
    limit?: number;
    fetchImpl?: typeof fetch;
    owner?: string;
  } = {},
): Promise<{ now: string; processed: Array<Record<string, unknown>> }> {
  const now = options.now ?? new Date();
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const owner = options.owner ?? `webhook-dispatcher-${randomUUID().slice(0, 8)}`;
  await db.query(
    `update webhook_deliveries
     set status = 'retrying', lease_owner = null, lease_expires_at = null, updated_at = $1
     where status = 'delivering'
       and lease_expires_at is not null and lease_expires_at < $1`,
    [now],
  );
  const scopes = await db.query<{
    tenant_id: string;
    project_id: string | null;
    environment_id: string | null;
  }>(
    `select distinct d.tenant_id, e.project_id, e.environment_id
     from webhook_deliveries d
     join webhook_endpoints e on e.id = d.endpoint_id
     where d.status in ('pending', 'retrying')
       and d.next_attempt_at <= $1
       and d.attempts < d.max_attempts
     order by d.tenant_id, e.project_id, e.environment_id
     limit 100`,
    [now],
  );
  const processed: Array<Record<string, unknown>> = [];
  let remaining = limit;
  for (const scope of scopes) {
    if (remaining <= 0) break;
    const result = await dispatchWebhookDeliveries(db, secretsKey, {
      tenantId: scope.tenant_id,
      projectId: scope.project_id,
      environmentId: scope.environment_id,
      legacyDefault: scope.project_id === null && scope.environment_id === null,
      now,
      limit: remaining,
      fetchImpl: options.fetchImpl,
      owner,
    });
    processed.push(...result.processed);
    remaining -= result.processed.length;
  }
  return { now: now.toISOString(), processed };
}

export class WebhookDispatcher {
  constructor(
    private readonly db: Database,
    private readonly secretsKey: string,
    private readonly owner = "webhook-dispatcher",
  ) {}

  async runOnce(now?: Date): Promise<{ now: string; processed: Array<Record<string, unknown>> }> {
    return dispatchAllWebhookDeliveries(this.db, this.secretsKey, {
      ...(now ? { now } : {}),
      owner: this.owner,
    });
  }

  async start(signal: AbortSignal, intervalMs = 1_000): Promise<void> {
    while (!signal.aborted) {
      await this.runOnce().catch(() => undefined);
      if (signal.aborted) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMs);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}
