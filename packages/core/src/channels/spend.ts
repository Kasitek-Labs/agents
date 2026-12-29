import { ACTIVE_RUN_STATUSES } from "../chat.js";

type QueryRunner = {
  query<T extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[] | { rows: T[] }>;
};

async function rows<T extends object>(
  runner: QueryRunner,
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  const result = await runner.query<T>(text, values);
  return Array.isArray(result) ? result : result.rows;
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

export interface ChannelSpendCapacityInput {
  tenantId: string;
  channelId: string;
  capUsd: number;
  perRunLimitUsd?: number;
}

export type ChannelSpendCapacityResult =
  | {
      allowed: true;
      reservedUsd: number;
      spentUsd: number;
      reservedExistingUsd: number;
      committedUsd: number;
      capUsd: number;
    }
  | {
      allowed: false;
      spentUsd: number;
      reservedExistingUsd: number;
      committedUsd: number;
      capUsd: number;
    };

/**
 * Compute the channel's current-month spend plus active run reservations and
 * atomically derive the amount a newly accepted run may reserve. Callers must
 * run this inside the same transaction that locks the channel row and inserts
 * the run/reservation so concurrent submissions cannot both slip under the cap.
 */
export async function checkChannelSpendCapacity(
  runner: QueryRunner,
  input: ChannelSpendCapacityInput,
): Promise<ChannelSpendCapacityResult> {
  const usage = await rows<{ total: string | number | null }>(
    runner,
    `select coalesce(sum(u.cost_usd), 0) as total
     from usage_cost_records u
     join runs r on r.id = u.run_id and r.tenant_id = u.tenant_id
     join sessions s on s.session_id = r.session_id and s.tenant_id = r.tenant_id
     join channel_conversations cc
       on cc.tenant_id = r.tenant_id
      and cc.session_id = coalesce(s.root_session_id, s.session_id)
     where u.tenant_id = $1
       and cc.channel_id = $2
       and u.created_at >= date_trunc('month', now())`,
    [input.tenantId, input.channelId],
  );
  const spentUsd = roundUsd(Number(usage[0]?.total ?? 0) || 0);

  const reserved = await rows<{ total: string | number | null }>(
    runner,
    `select coalesce(sum(res.reserved_usd), 0) as total
     from channel_spend_reservations res
     join runs r on r.id = res.run_id and r.tenant_id = res.tenant_id
     where res.tenant_id = $1
       and res.channel_id = $2
       and res.status = 'reserved'
       and r.status = any($3::text[])`,
    [input.tenantId, input.channelId, [...ACTIVE_RUN_STATUSES]],
  );
  const reservedExistingUsd = roundUsd(Number(reserved[0]?.total ?? 0) || 0);
  const committedUsd = roundUsd(spentUsd + reservedExistingUsd);
  const capUsd = roundUsd(input.capUsd);
  if (committedUsd >= capUsd) {
    return {
      allowed: false,
      spentUsd,
      reservedExistingUsd,
      committedUsd,
      capUsd,
    };
  }
  const availableUsd = roundUsd(capUsd - committedUsd);
  const perRunLimitUsd =
    typeof input.perRunLimitUsd === "number" &&
    Number.isFinite(input.perRunLimitUsd) &&
    input.perRunLimitUsd > 0
      ? roundUsd(input.perRunLimitUsd)
      : undefined;
  const reservedUsd = roundUsd(
    perRunLimitUsd !== undefined ? Math.min(availableUsd, perRunLimitUsd) : availableUsd,
  );
  if (reservedUsd <= 0) {
    return {
      allowed: false,
      spentUsd,
      reservedExistingUsd,
      committedUsd,
      capUsd,
    };
  }
  return {
    allowed: true,
    reservedUsd,
    spentUsd,
    reservedExistingUsd,
    committedUsd,
    capUsd,
  };
}

export async function insertChannelSpendReservation(
  runner: QueryRunner,
  input: {
    tenantId: string;
    channelId: string;
    runId: string;
    reservedUsd: number;
  },
): Promise<void> {
  await runner.query(
    `insert into channel_spend_reservations(
       id, tenant_id, channel_id, run_id, period_start, reserved_usd, status
     ) values ($1, $2, $3, $4, date_trunc('month', now())::date, $5, 'reserved')
     on conflict (run_id) do nothing`,
    [
      `csr:${input.runId}`,
      input.tenantId,
      input.channelId,
      input.runId,
      roundUsd(input.reservedUsd),
    ],
  );
}

/**
 * Reconcile or release a run's reservation exactly once. `settled` is used for
 * completed runs (actual usage is already in usage_cost_records); `released`
 * covers terminal failure/cancellation. Replays are no-ops.
 */
export async function settleChannelSpendReservation(
  runner: QueryRunner,
  input: {
    runId: string;
    status: "settled" | "released";
    actualUsd?: number;
  },
): Promise<void> {
  await runner.query(
    `update channel_spend_reservations res
     set status = $2,
         actual_usd = coalesce(
           $3::numeric,
           (select coalesce(sum(u.cost_usd), 0)
            from usage_cost_records u
            where u.tenant_id = res.tenant_id and u.run_id = res.run_id)
         ),
         settled_at = now(),
         updated_at = now()
     where res.run_id = $1 and res.status = 'reserved'`,
    [input.runId, input.status, input.actualUsd !== undefined ? roundUsd(input.actualUsd) : null],
  );
}

export async function releaseChannelSpendReservation(
  runner: QueryRunner,
  runId: string,
): Promise<void> {
  await settleChannelSpendReservation(runner, { runId, status: "released" });
}

export async function releaseChannelSpendReservationsForRuns(
  runner: QueryRunner,
  runIds: readonly string[],
): Promise<void> {
  if (runIds.length === 0) return;
  await runner.query(
    `update channel_spend_reservations res
     set status = 'released',
         actual_usd = (select coalesce(sum(u.cost_usd), 0)
          from usage_cost_records u
          where u.tenant_id = res.tenant_id and u.run_id = res.run_id),
         settled_at = now(),
         updated_at = now()
     where res.run_id = any($1::text[]) and res.status = 'reserved'`,
    [runIds],
  );
}

/** Extract an agent version's configured per-run spend limit when present. */
export function configuredPerRunSpendLimit(config: unknown): number | undefined {
  if (!config || typeof config !== "object") return undefined;
  const limits = (config as { limits?: unknown }).limits;
  if (!limits || typeof limits !== "object") return undefined;
  const maxCostUsd = (limits as { maxCostUsd?: unknown }).maxCostUsd;
  if (typeof maxCostUsd !== "number" || !Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
    return undefined;
  }
  return maxCostUsd;
}
