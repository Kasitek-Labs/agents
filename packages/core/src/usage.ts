import { randomUUID } from "node:crypto";
import type { Database } from "../../db/src/db.js";

/** Shared usage cost record (AGT-58): one row per cost-bearing event. */
export interface UsageCostRecord {
  id: string;
  tenantId: string;
  runId: string | null;
  agentId: string | null;
  deploymentId: string | null;
  sourcePackageRef: string | null;
  kind: "model" | "execution" | "external";
  model: string | null;
  provider: string | null;
  channel: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number;
  durationMs: number | null;
  createdAt: string;
}

export interface UsageCostRecordInput {
  tenantId: string;
  runId?: string | null;
  agentId?: string | null;
  deploymentId?: string | null;
  sourcePackageRef?: string | null;
  kind: "model" | "execution" | "external";
  model?: string | null;
  provider?: string | null;
  channel?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  costUsd: number;
  durationMs?: number | null;
}

type Queryable = {
  query<T>(text: string, values?: unknown[]): Promise<T[] | { rows: T[] }>;
};

async function insertRecord(runner: Queryable, record: UsageCostRecordInput): Promise<void> {
  await runner.query(
    `insert into usage_cost_records(
       id, tenant_id, run_id, agent_id, deployment_id, source_package_ref,
       kind, model, provider, channel, input_tokens, output_tokens, cost_usd, duration_ms
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      randomUUID(),
      record.tenantId,
      record.runId ?? null,
      record.agentId ?? null,
      record.deploymentId ?? null,
      record.sourcePackageRef ?? null,
      record.kind,
      record.model ?? null,
      record.provider ?? null,
      record.channel ?? null,
      record.inputTokens ?? null,
      record.outputTokens ?? null,
      record.costUsd,
      record.durationMs ?? null,
    ],
  );
}

export async function recordUsageCosts(runner: Queryable, records: readonly UsageCostRecordInput[]): Promise<void> {
  for (const record of records) await insertRecord(runner, record);
}

export async function workspaceSpendUsd(
  db: Database,
  tenantId: string,
  sinceDays = 30,
): Promise<number> {
  const row = await db.one<{ total: string | number | null }>(
    `select coalesce(sum(cost_usd), 0) as total from usage_cost_records
     where tenant_id = $1 and created_at >= now() - ($2::int * interval '1 day')`,
    [tenantId, sinceDays],
  );
  return Number(row?.total ?? 0) || 0;
}

export function serializeUsageCostRecord(row: Record<string, unknown>): UsageCostRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    runId: (row.run_id as string | null) ?? null,
    agentId: (row.agent_id as string | null) ?? null,
    deploymentId: (row.deployment_id as string | null) ?? null,
    sourcePackageRef: (row.source_package_ref as string | null) ?? null,
    kind: row.kind as UsageCostRecord["kind"],
    model: (row.model as string | null) ?? null,
    provider: (row.provider as string | null) ?? null,
    channel: (row.channel as string | null) ?? null,
    inputTokens: row.input_tokens != null ? Number(row.input_tokens) : null,
    outputTokens: row.output_tokens != null ? Number(row.output_tokens) : null,
    costUsd: Number(row.cost_usd ?? 0),
    durationMs: row.duration_ms != null ? Number(row.duration_ms) : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export async function listUsageCosts(
  db: Database,
  input: { tenantId: string; runId?: string | null; agentId?: string | null; limit?: number },
): Promise<UsageCostRecord[]> {
  const rows = await db.query<Record<string, unknown>>(
    `select * from usage_cost_records
     where tenant_id = $1 and ($2::text is null or run_id = $2) and ($3::text is null or agent_id = $3)
     order by created_at desc, id desc
     limit $4`,
    [input.tenantId, input.runId ?? null, input.agentId ?? null, Math.min(Math.max(input.limit ?? 100, 1), 500)],
  );
  return rows.map(serializeUsageCostRecord);
}
