import { randomUUID } from "node:crypto";
import type { JsonValue } from "@kasitek/runtime";
import type { Database } from "../../db/src/db.js";
import { checkQuota } from "./quotas.js";
import { redactSecrets } from "./security.js";

export type ToolEffectClaim =
  | { state: "new" }
  | { state: "completed"; output: JsonValue }
  | { state: "retry" };

export type ToolEffectRecordStatus = "in_progress" | "completed" | "failed" | "unknown";

export interface ToolEffectRecord {
  tenantId: string;
  scope: string;
  key: string;
  status: ToolEffectRecordStatus;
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
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ToolEffectStore {
  begin(
    scope: string,
    key: string,
    input: JsonValue,
    options?: { contract?: "deduplicated" | "manual"; providerKey?: string },
  ): Promise<ToolEffectClaim>;
  renew(scope: string, key: string): Promise<void>;
  complete(scope: string, key: string, output: JsonValue): Promise<void>;
  fail(
    scope: string,
    key: string,
    message: string,
    options?: { uncertain?: boolean },
  ): Promise<"failed" | "reconciliation_required">;
}

export interface ToolEffectOptions {
  owner?: string;
  leaseMs?: number;
  maxWaitMs?: number;
}

export const toolEffectMetrics = {
  claims: 0,
  replays: 0,
  staleReclaims: 0,
  failures: 0,
  reconciliations: 0,
  resolutions: 0,
  latencyMsTotal: 0,
  latencySamples: 0,
};

export class ToolEffectReconciliationRequiredError extends Error {
  readonly code = "EFFECT_RECONCILIATION_REQUIRED";
  readonly scope: string;
  readonly key: string;
  readonly providerKey: string | null;
  readonly reason: string;

  constructor(scope: string, key: string, reason: string, providerKey: string | null = null) {
    super(`tool effect ${scope}/${key} has an uncertain outcome and requires operator reconciliation: ${reason}`);
    this.name = "ToolEffectReconciliationRequiredError";
    this.scope = scope;
    this.key = key;
    this.providerKey = providerKey;
    this.reason = reason;
  }
}

export class ToolEffectResolutionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ToolEffectResolutionError";
  }
}

interface ToolEffectRow {
  tenant_id: string;
  scope: string;
  key: string;
  status: string;
  input: unknown;
  output: unknown;
  error: unknown;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  attempts: number;
  contract?: string | null;
  provider_key?: string | null;
  receipt?: unknown;
  reconciliation_state?: string | null;
  resolution_note?: string | null;
  resolved_by?: string | null;
  resolved_at?: Date | null;
  created_at?: Date | null;
  updated_at?: Date | null;
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return null;
}

function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactDeep(entry)]));
  }
  return value;
}

export function serializeToolEffect(row: ToolEffectRow): ToolEffectRecord {
  return {
    tenantId: row.tenant_id,
    scope: row.scope,
    key: row.key,
    status: row.status as ToolEffectRecordStatus,
    input: redactDeep(row.input ?? {}),
    output: redactDeep(row.output ?? null),
    error: redactDeep(row.error ?? null),
    attempts: Number(row.attempts ?? 0),
    contract: row.contract ?? null,
    providerKey: row.provider_key ?? null,
    receipt: redactDeep(row.receipt ?? null),
    reconciliationState: row.reconciliation_state ?? null,
    resolutionNote: row.resolution_note ? redactSecrets(row.resolution_note) : null,
    resolvedBy: row.resolved_by ?? null,
    resolvedAt: iso(row.resolved_at),
    leaseOwner: row.lease_owner ?? null,
    leaseExpiresAt: iso(row.lease_expires_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

/**
 * Durable tool-effect ledger.
 *
 * A successful tool call owns a `(tenant, tool, idempotency key)` row. A
 * duplicate call with the same key returns the stored result instead of
 * invoking the external tool again. In-flight claims carry a lease; after
 * expiry, `deduplicated` (or uncontracted) claims are reclaimed instead of
 * stranding the key forever, while `manual` and `none` claims transition
 * atomically to `unknown` (`reconciliation_state = 'required'`) rather than
 * being blindly reclaimed.
 *
 * Providers with an explicit `manual` reconciliation contract that fail after
 * dispatch are recorded as `unknown` and cannot be replayed until an operator
 * resolves them through the status/resolve API. Effects resolved as failed
 * also require an explicit `retry` resolution before another attempt.
 */
export class PgToolEffectStore implements ToolEffectStore {
  private readonly owner: string;
  private readonly leaseMs: number;
  private readonly maxWaitMs: number;
  private readonly startedAt = new Map<string, number>();

  constructor(
    private readonly db: Database,
    private readonly tenantId: string,
    options: ToolEffectOptions = {},
  ) {
    this.owner = options.owner ?? randomUUID();
    this.leaseMs = options.leaseMs ?? 120_000;
    this.maxWaitMs = options.maxWaitMs ?? 5_000;
  }

  private leaseSeconds(): string {
    return String(Math.max(1, Math.ceil(this.leaseMs / 1000)));
  }

  private effectKey(scope: string, key: string): string {
    return `${scope}\u0000${key}`;
  }

  private markStart(scope: string, key: string): void {
    this.startedAt.set(this.effectKey(scope, key), Date.now());
  }

  private recordLatency(scope: string, key: string): void {
    const started = this.startedAt.get(this.effectKey(scope, key));
    if (started === undefined) return;
    toolEffectMetrics.latencyMsTotal += Date.now() - started;
    toolEffectMetrics.latencySamples += 1;
    this.startedAt.delete(this.effectKey(scope, key));
  }

  async begin(
    scope: string,
    key: string,
    input: JsonValue,
    options: { contract?: "deduplicated" | "manual"; providerKey?: string } = {},
  ): Promise<ToolEffectClaim> {
    const existing = await this.db.one<ToolEffectRow>(
      `select * from tool_effects where tenant_id = $1 and scope = $2 and key = $3`,
      [this.tenantId, scope, key],
    );
    if (!existing) {
      await checkQuota(this.db, this.tenantId, "toolCalls");
    }
    if (existing?.status === "unknown") {
      throw new ToolEffectReconciliationRequiredError(
        scope,
        key,
        "provider outcome is unknown",
        existing.provider_key ?? null,
      );
    }
    if (existing?.status === "failed" && existing.reconciliation_state === "resolved_failed") {
      throw new ToolEffectReconciliationRequiredError(
        scope,
        key,
        "effect was resolved as failed and requires an explicit retry resolution before another attempt",
        existing.provider_key ?? null,
      );
    }
    const contract = options.contract ?? (existing?.contract === "manual" ? "manual" : existing?.contract ?? null);
    const providerKey = options.providerKey ?? existing?.provider_key ?? null;
    const inserted = existing
      ? undefined
      : await this.db.one<{ status: string }>(
          `insert into tool_effects(
             tenant_id, scope, key, status, input, lease_owner, lease_expires_at, attempts,
             contract, provider_key
           ) values ($1, $2, $3, 'in_progress', $4::jsonb, $5, now() + ($6::text || ' seconds')::interval, 1, $7, $8)
           on conflict (tenant_id, scope, key) do nothing
           returning status`,
          [
            this.tenantId,
            scope,
            key,
            JSON.stringify(input),
            this.owner,
            this.leaseSeconds(),
            contract,
            providerKey,
          ],
        );
    if (inserted || !existing) {
      // `inserted` undefined when a concurrent request inserted first; fall through to wait/reclaim.
      if (inserted) {
        toolEffectMetrics.claims += 1;
        this.markStart(scope, key);
        return { state: "new" };
      }
    }

    const deadline = Date.now() + this.maxWaitMs;
    while (Date.now() <= deadline) {
      const row = await this.db.one<ToolEffectRow>(
        `select * from tool_effects
         where tenant_id = $1 and scope = $2 and key = $3`,
        [this.tenantId, scope, key],
      );
      if (row?.status === "unknown") {
        throw new ToolEffectReconciliationRequiredError(
          scope,
          key,
          "provider outcome is unknown",
          row.provider_key ?? null,
        );
      }
      if (row?.status === "failed" && row.reconciliation_state === "resolved_failed") {
        throw new ToolEffectReconciliationRequiredError(
          scope,
          key,
          "effect was resolved as failed and requires an explicit retry resolution before another attempt",
          row.provider_key ?? null,
        );
      }
      if (row?.status === "completed") {
        toolEffectMetrics.replays += 1;
        return { state: "completed", output: row.output as JsonValue };
      }
      if (row?.status === "failed") {
        const claimed = await this.db.one<{ status: string }>(
          `update tool_effects
           set status = 'in_progress', error = null, lease_owner = $4,
               lease_expires_at = now() + ($5::text || ' seconds')::interval,
               attempts = attempts + 1, updated_at = now(),
               contract = coalesce($6, contract), provider_key = coalesce($7, provider_key)
           where tenant_id = $1 and scope = $2 and key = $3
             and status = 'failed'
             and coalesce(reconciliation_state, '') <> 'resolved_failed'
           returning status`,
          [this.tenantId, scope, key, this.owner, this.leaseSeconds(), contract, providerKey],
        );
        if (claimed) {
          toolEffectMetrics.claims += 1;
          this.markStart(scope, key);
          return { state: "new" };
        }
      }
      if (
        row?.status === "in_progress" &&
        (!row.lease_expires_at || row.lease_expires_at.getTime() <= Date.now())
      ) {
        const effectiveContract = row.contract ?? contract;
        if (effectiveContract === "manual" || effectiveContract === "none") {
          const transitioned = await this.db.one<{ status: string; provider_key: string | null }>(
            `update tool_effects
             set status = 'unknown',
                 error = $4::jsonb,
                 reconciliation_state = 'required',
                 resolution_note = null,
                 lease_owner = null,
                 lease_expires_at = null,
                 updated_at = now()
             where tenant_id = $1 and scope = $2 and key = $3
               and status = 'in_progress'
               and (lease_expires_at is null or lease_expires_at <= now())
             returning status, provider_key`,
            [
              this.tenantId,
              scope,
              key,
              JSON.stringify({
                message: "in-progress lease expired before provider receipt was recorded",
                uncertain: true,
              }),
            ],
          );
          if (transitioned) {
            toolEffectMetrics.reconciliations += 1;
            throw new ToolEffectReconciliationRequiredError(
              scope,
              key,
              "in-progress lease expired before provider receipt was recorded",
              transitioned.provider_key ?? providerKey,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
          continue;
        }
        const claimed = await this.db.one<{ status: string }>(
          `update tool_effects
           set status = 'in_progress', error = null, lease_owner = $4,
               lease_expires_at = now() + ($5::text || ' seconds')::interval,
               attempts = attempts + 1, updated_at = now(),
               contract = coalesce($6, contract), provider_key = coalesce($7, provider_key)
           where tenant_id = $1 and scope = $2 and key = $3
             and status = 'in_progress'
             and (lease_expires_at is null or lease_expires_at <= now())
           returning status`,
          [this.tenantId, scope, key, this.owner, this.leaseSeconds(), contract, providerKey],
        );
        if (claimed) {
          toolEffectMetrics.staleReclaims += 1;
          toolEffectMetrics.claims += 1;
          this.markStart(scope, key);
          return { state: "new" };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`tool effect ${scope}/${key} is still in progress`);
  }

  async renew(scope: string, key: string): Promise<void> {
    await this.db.query(
      `update tool_effects
       set lease_expires_at = now() + ($4::text || ' seconds')::interval, updated_at = now()
       where tenant_id = $1 and scope = $2 and key = $3
         and status = 'in_progress' and lease_owner = $5`,
      [this.tenantId, scope, key, this.leaseSeconds(), this.owner],
    );
  }

  async complete(scope: string, key: string, output: JsonValue): Promise<void> {
    this.recordLatency(scope, key);
    await this.db.query(
      `update tool_effects
       set status = 'completed', output = $4::jsonb, receipt = $4::jsonb, error = null,
           lease_owner = null, lease_expires_at = null,
           reconciliation_state = case when reconciliation_state = 'resolved_retry' then 'completed' else coalesce(reconciliation_state, 'completed') end,
           updated_at = now()
       where tenant_id = $1 and scope = $2 and key = $3
         and status = 'in_progress' and lease_owner = $5`,
      [this.tenantId, scope, key, JSON.stringify(output), this.owner],
    );
  }

  async fail(
    scope: string,
    key: string,
    message: string,
    options: { uncertain?: boolean } = {},
  ): Promise<"failed" | "reconciliation_required"> {
    const safeMessage = redactSecrets(message);
    toolEffectMetrics.failures += 1;
    this.recordLatency(scope, key);
    const row = await this.db.one<ToolEffectRow>(
      `select * from tool_effects where tenant_id = $1 and scope = $2 and key = $3`,
      [this.tenantId, scope, key],
    );
    if (!row) return "failed";
    const uncertain =
      options.uncertain === true ||
      ((row.contract === "manual" || row.contract === "none") && options.uncertain !== false);
    if (uncertain) {
      const updated = await this.db.one<{ status: string }>(
        `update tool_effects
         set status = 'unknown', error = $4::jsonb,
             reconciliation_state = 'required', resolution_note = null,
             lease_owner = null, lease_expires_at = null, updated_at = now()
         where tenant_id = $1 and scope = $2 and key = $3
           and status = 'in_progress' and lease_owner = $5
         returning status`,
        [this.tenantId, scope, key, JSON.stringify({ message: safeMessage, uncertain: true }), this.owner],
      );
      if (updated) {
        toolEffectMetrics.reconciliations += 1;
      }
      return "reconciliation_required";
    }
    await this.db.query(
      `update tool_effects
       set status = 'failed', error = $4::jsonb,
           lease_owner = null, lease_expires_at = null, updated_at = now()
       where tenant_id = $1 and scope = $2 and key = $3
         and status in ('in_progress', 'unknown') and lease_owner is not distinct from $5`,
      [this.tenantId, scope, key, JSON.stringify({ message: safeMessage }), row.status === "unknown" ? null : this.owner],
    ).catch(async () => {
      await this.db.query(
        `update tool_effects
         set status = 'failed', error = $4::jsonb,
             lease_owner = null, lease_expires_at = null, updated_at = now()
         where tenant_id = $1 and scope = $2 and key = $3 and status = 'in_progress'`,
        [this.tenantId, scope, key, JSON.stringify({ message: safeMessage })],
      );
    });
    return "failed";
  }

  async lookup(scope: string, key: string): Promise<ToolEffectRecord | undefined> {
    const row = await this.db.one<ToolEffectRow>(
      `select * from tool_effects where tenant_id = $1 and scope = $2 and key = $3`,
      [this.tenantId, scope, key],
    );
    return row ? serializeToolEffect(row) : undefined;
  }
}

export async function listToolEffects(
  db: Database,
  tenantId: string,
  filters: { scope?: string; key?: string; status?: string; limit?: number } = {},
): Promise<ToolEffectRecord[]> {
  const rows = await db.query<ToolEffectRow>(
    `select * from tool_effects
     where tenant_id = $1
       and ($2::text is null or scope = $2)
       and ($3::text is null or key = $3)
       and ($4::text is null or status = $4)
     order by updated_at desc limit $5`,
    [
      tenantId,
      filters.scope ?? null,
      filters.key ?? null,
      filters.status ?? null,
      Math.min(Math.max(filters.limit ?? 100, 1), 200),
    ],
  );
  return rows.map(serializeToolEffect);
}

export async function getToolEffect(
  db: Database,
  tenantId: string,
  scope: string,
  key: string,
): Promise<ToolEffectRecord | undefined> {
  const row = await db.one<ToolEffectRow>(
    `select * from tool_effects where tenant_id = $1 and scope = $2 and key = $3`,
    [tenantId, scope, key],
  );
  return row ? serializeToolEffect(row) : undefined;
}

export async function resolveToolEffect(
  db: Database,
  tenantId: string,
  input: {
    scope: string;
    key: string;
    resolution: "completed" | "failed" | "retry";
    output?: JsonValue;
    note?: string;
    resolvedBy: string;
  },
): Promise<ToolEffectRecord> {
  return db.tx(async (client) => {
    const result = await client.query<ToolEffectRow>(
      `select * from tool_effects where tenant_id = $1 and scope = $2 and key = $3 for update`,
      [tenantId, input.scope, input.key],
    );
    const row = result.rows[0];
    if (!row) {
      throw new ToolEffectResolutionError(404, "NOT_FOUND", "tool effect not found");
    }
    if (row.status === "completed" && input.resolution !== "completed") {
      throw new ToolEffectResolutionError(409, "EFFECT_ALREADY_COMPLETED", "completed effect cannot be changed");
    }
    let updated: ToolEffectRow;
    if (input.resolution === "completed") {
      if (input.output === undefined) {
        throw new ToolEffectResolutionError(400, "OUTPUT_REQUIRED", "completed resolution requires an output receipt", {
          fieldPath: "output",
        });
      }
      const outputJson = JSON.stringify(input.output);
      const res = await client.query<ToolEffectRow>(
        `update tool_effects
         set status = 'completed', output = $4::jsonb, receipt = $4::jsonb, error = null,
             reconciliation_state = 'resolved_completed', resolution_note = $5,
             resolved_by = $6, resolved_at = now(), updated_at = now(),
             lease_owner = null, lease_expires_at = null
         where tenant_id = $1 and scope = $2 and key = $3 returning *`,
        [tenantId, input.scope, input.key, outputJson, input.note !== undefined ? redactSecrets(input.note) : null, input.resolvedBy],
      );
      updated = res.rows[0]!;
    } else {
      const state = input.resolution === "retry" ? "resolved_retry" : "resolved_failed";
      const res = await client.query<ToolEffectRow>(
        `update tool_effects
         set status = 'failed',
             reconciliation_state = $4, resolution_note = $5,
             resolved_by = $6, resolved_at = now(), updated_at = now(),
             lease_owner = null, lease_expires_at = null
         where tenant_id = $1 and scope = $2 and key = $3 returning *`,
        [tenantId, input.scope, input.key, state, input.note !== undefined ? redactSecrets(input.note) : null, input.resolvedBy],
      );
      updated = res.rows[0]!;
    }
    toolEffectMetrics.resolutions += 1;
    return serializeToolEffect(updated);
  });
}

export async function cleanupToolEffects(db: Database, olderThanDays: number): Promise<number> {
  const rows = await db.query<{ tenant_id: string; scope: string; key: string }>(
    `delete from tool_effects
     where status in ('completed', 'failed')
       and updated_at < now() - ($1::text || ' days')::interval
     returning tenant_id, scope, key`,
    [olderThanDays],
  );
  return rows.length;
}
