import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Database } from "../../../db/src/db.js";
import { redactSecrets } from "../security.js";
import { McpError } from "./errors.js";
import {
  computeListingMetadataDigest,
  normalizeRemoteUrlForMatch,
} from "./registry-parser.js";
import type {
  McpCatalogueListingDetail,
  McpCatalogueListingSummary,
  McpCatalogueSearchParams,
  McpCatalogueSearchResult,
  McpCuratedRegistryMapping,
  McpRegistryCompatibility,
  McpRegistryPackageInfo,
  McpRegistryRemoteEndpoint,
  McpRegistryServerRecord,
  McpRegistrySetupRequirements,
  McpRegistrySyncConfig,
  McpRegistrySyncStatus,
  McpRegistryUpstreamStatus,
} from "./registry-types.js";
import type { McpCatalogueEntry } from "./types.js";

export const DEFAULT_REGISTRY_INDEX_ID = "official";

const CURSOR_TTL_MS = 15 * 60 * 1000;
const DEFAULT_PAGE_LIMIT = 24;
const MAX_PAGE_LIMIT = 100;
const MAX_ERROR_LENGTH = 500;
/** Successful catalogue snapshots are considered stale after 24 hours. */
export const REGISTRY_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

interface SyncStateRow {
  index_id: string;
  syncing: boolean;
  active_generation: string | null;
  checkpoint: Date | string | null;
  last_started_at: Date | string | null;
  last_succeeded_at: Date | string | null;
  last_duration_ms: number | null;
  last_error: string | null;
  last_error_at: Date | string | null;
  server_count: number;
  compatible_count: number;
  curated_matched_count: number;
}

interface RegistryServerRow {
  index_id: string;
  generation: string;
  stable_id: string;
  registry_name: string;
  version: string;
  is_latest: boolean;
  upstream_status: McpRegistryUpstreamStatus;
  curated_id: string | null;
  publisher_namespace: string;
  display_name: string;
  description: string;
  website_url: string | null;
  repository_url: string | null;
  icon_url: string | null;
  compatibility: McpRegistryCompatibility;
  compatibility_reason: string | null;
  remotes: McpRegistryRemoteEndpoint[];
  packages: McpRegistryPackageInfo[];
  setup_requirements: McpRegistrySetupRequirements;
  aliases: string[];
  published_at: Date | string | null;
  upstream_updated_at: Date | string | null;
  metadata_digest: string;
  synced_at: Date | string;
}

interface RegistryCounts {
  total: number;
  compatible: number;
  curatedMatched: number;
}

interface ConnectionReviewCandidateRow {
  id: string;
  catalogue_id: string | null;
  server_url: string;
}

function toIsoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function clampTtlMs(ttlMs: number): number {
  return Math.max(1000, Math.floor(Number.isFinite(ttlMs) ? ttlMs : 60_000));
}

function clampDurationMs(durationMs: number): number {
  return Math.max(0, Math.floor(Number.isFinite(durationMs) ? durationMs : 0));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dedupeAliases(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function mapServerRow(row: RegistryServerRow): McpRegistryServerRecord {
  return {
    indexId: row.index_id,
    generation: row.generation,
    stableId: row.stable_id,
    registryName: row.registry_name,
    version: row.version,
    isLatest: row.is_latest,
    upstreamStatus: row.upstream_status,
    curatedId: row.curated_id,
    publisherNamespace: row.publisher_namespace,
    displayName: row.display_name,
    description: row.description,
    websiteUrl: row.website_url,
    repositoryUrl: row.repository_url,
    iconUrl: row.icon_url,
    compatibility: row.compatibility,
    compatibilityReason: row.compatibility_reason,
    remotes: Array.isArray(row.remotes) ? row.remotes : [],
    packages: Array.isArray(row.packages) ? row.packages : [],
    setupRequirements: isPlainObject(row.setup_requirements) ? row.setup_requirements : {},
    aliases: Array.isArray(row.aliases) ? row.aliases : [],
    publishedAt: toIsoString(row.published_at),
    upstreamUpdatedAt: toIsoString(row.upstream_updated_at),
    metadataDigest: row.metadata_digest,
    syncedAt: toIsoString(row.synced_at) ?? new Date(0).toISOString(),
  };
}

function deduplicateBatchRecords(records: readonly McpRegistryServerRecord[]): McpRegistryServerRecord[] {
  const byKey = new Map<string, McpRegistryServerRecord>();
  for (const record of records) {
    byKey.set(`${record.registryName}\0${record.version}`, record);
  }

  const latestByName = new Map<string, string>();
  for (const record of byKey.values()) {
    if (record.isLatest) {
      latestByName.set(record.registryName, record.version);
    }
  }

  const result: McpRegistryServerRecord[] = [];
  for (const record of byKey.values()) {
    const winningLatestVersion = latestByName.get(record.registryName);
    if (record.isLatest && winningLatestVersion !== undefined && winningLatestVersion !== record.version) {
      result.push({ ...record, isLatest: false });
    } else {
      result.push(record);
    }
  }
  return result;
}

async function ensureSyncStateRow(
  runner: { query: (text: string, values?: unknown[]) => Promise<unknown> },
  indexId: string,
): Promise<void> {
  await runner.query(
    `insert into mcp_registry_sync_state (index_id) values ($1) on conflict (index_id) do nothing`,
    [indexId],
  );
}

export async function tryAcquireRegistryLease(
  db: Database,
  indexId: string,
  owner: string,
  ttlMs: number,
): Promise<boolean> {
  await ensureSyncStateRow(db, indexId);
  const safeTtlMs = clampTtlMs(ttlMs);
  const row = await db.one<{ index_id: string }>(
    `
      update mcp_registry_sync_state
      set lease_owner = $2,
          lease_expires_at = now() + ($3::bigint * interval '1 millisecond'),
          last_started_at = now(),
          updated_at = now()
      where index_id = $1
        and (
          lease_owner is null
          or lease_expires_at is null
          or lease_expires_at <= now()
          or lease_owner = $2
        )
      returning index_id
    `,
    [indexId, owner, safeTtlMs],
  );
  return row !== undefined;
}

export async function renewRegistryLease(
  db: Database,
  indexId: string,
  owner: string,
  ttlMs: number,
): Promise<boolean> {
  const safeTtlMs = clampTtlMs(ttlMs);
  const row = await db.one<{ index_id: string }>(
    `
      update mcp_registry_sync_state
      set lease_expires_at = now() + ($3::bigint * interval '1 millisecond'),
          updated_at = now()
      where index_id = $1
        and lease_owner = $2
        and (lease_expires_at is null or lease_expires_at > now())
      returning index_id
    `,
    [indexId, owner, safeTtlMs],
  );
  return row !== undefined;
}

export async function isRegistryLeaseHeld(db: Database, indexId: string): Promise<boolean> {
  const row = await db.one<{ held: boolean }>(
    `
      select (
        lease_owner is not null
        and lease_expires_at is not null
        and lease_expires_at > now()
      ) as held
      from mcp_registry_sync_state
      where index_id = $1
    `,
    [indexId],
  );
  return row?.held === true;
}

export async function releaseRegistryLease(
  db: Database,
  indexId: string,
  owner: string,
): Promise<void> {
  await db.query(
    `
      update mcp_registry_sync_state
      set lease_owner = null,
          lease_expires_at = null,
          updated_at = now()
      where index_id = $1
        and lease_owner = $2
    `,
    [indexId, owner],
  );
}

export async function getRegistryCheckpoint(
  db: Database,
  indexId: string,
): Promise<{ activeGeneration: string | null; checkpoint: Date | null }> {
  const row = await db.one<{ active_generation: string | null; checkpoint: Date | string | null }>(
    `select active_generation, checkpoint from mcp_registry_sync_state where index_id = $1`,
    [indexId],
  );
  return {
    activeGeneration: row?.active_generation ?? null,
    checkpoint: row?.checkpoint ? new Date(row.checkpoint) : null,
  };
}

async function flagDeletedConnections(
  client: PoolClient,
  deletedRecords: readonly McpRegistryServerRecord[],
): Promise<void> {
  const relevant = deletedRecords.filter((record) => record.upstreamStatus === "deleted");
  if (relevant.length === 0) return;

  const reasonByStableId = new Map<string, string>();
  const reasonByNormalizedUrl = new Map<string, string>();

  for (const record of relevant) {
    const reason = `Registry listing "${record.registryName}" (${record.version}) was deleted upstream.`;
    reasonByStableId.set(record.stableId, reason);
    if (record.curatedId === null) {
      for (const remote of record.remotes) {
        if (remote.hasVariables) continue;
        const normalizedUrl = normalizeRemoteUrlForMatch(remote.url);
        if (normalizedUrl && !reasonByNormalizedUrl.has(normalizedUrl)) {
          reasonByNormalizedUrl.set(normalizedUrl, reason);
        }
      }
    }
  }

  const candidateResult =
    reasonByNormalizedUrl.size > 0
      ? await client.query<ConnectionReviewCandidateRow>(
          `select id, catalogue_id, server_url from mcp_connections where catalogue_review_required = false`,
        )
      : await client.query<ConnectionReviewCandidateRow>(
          `
            select id, catalogue_id, server_url
            from mcp_connections
            where catalogue_review_required = false
              and catalogue_id = any($1::text[])
          `,
          [Array.from(reasonByStableId.keys())],
        );

  const idsByReason = new Map<string, string[]>();
  for (const candidate of candidateResult.rows) {
    let reason =
      candidate.catalogue_id !== null ? reasonByStableId.get(candidate.catalogue_id) : undefined;
    if (!reason && reasonByNormalizedUrl.size > 0) {
      const normalized = normalizeRemoteUrlForMatch(candidate.server_url);
      if (normalized) {
        reason = reasonByNormalizedUrl.get(normalized);
      }
    }
    if (!reason) continue;
    const bucket = idsByReason.get(reason);
    if (bucket) {
      bucket.push(candidate.id);
    } else {
      idsByReason.set(reason, [candidate.id]);
    }
  }

  for (const [reason, ids] of idsByReason) {
    await client.query(
      `
        update mcp_connections
        set catalogue_review_required = true,
            catalogue_review_reason = $2,
            updated_at = now()
        where id = any($1::text[])
          and catalogue_review_required = false
      `,
      [ids, reason],
    );
  }
}

async function upsertServerRecord(
  client: PoolClient,
  indexId: string,
  generation: string,
  record: McpRegistryServerRecord,
): Promise<void> {
  await client.query(
    `
      insert into mcp_registry_servers (
        index_id,
        generation,
        stable_id,
        registry_name,
        version,
        is_latest,
        upstream_status,
        curated_id,
        publisher_namespace,
        display_name,
        description,
        website_url,
        repository_url,
        icon_url,
        compatibility,
        compatibility_reason,
        remotes,
        packages,
        setup_requirements,
        aliases,
        published_at,
        upstream_updated_at,
        metadata_digest,
        synced_at
      ) values (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
        $13, $14, $15, $16, $17::jsonb, $18::jsonb, $19::jsonb, $20::jsonb,
        $21, $22, $23, now()
      )
      on conflict (index_id, generation, registry_name, version) do update set
        stable_id = excluded.stable_id,
        is_latest = excluded.is_latest,
        upstream_status = excluded.upstream_status,
        curated_id = excluded.curated_id,
        publisher_namespace = excluded.publisher_namespace,
        display_name = excluded.display_name,
        description = excluded.description,
        website_url = excluded.website_url,
        repository_url = excluded.repository_url,
        icon_url = excluded.icon_url,
        compatibility = excluded.compatibility,
        compatibility_reason = excluded.compatibility_reason,
        remotes = excluded.remotes,
        packages = excluded.packages,
        setup_requirements = excluded.setup_requirements,
        aliases = excluded.aliases,
        published_at = excluded.published_at,
        upstream_updated_at = excluded.upstream_updated_at,
        metadata_digest = excluded.metadata_digest,
        synced_at = now()
    `,
    [
      indexId,
      generation,
      record.stableId,
      record.registryName,
      record.version,
      record.isLatest,
      record.upstreamStatus,
      record.curatedId,
      record.publisherNamespace,
      record.displayName,
      record.description,
      record.websiteUrl,
      record.repositoryUrl,
      record.iconUrl,
      record.compatibility,
      record.compatibilityReason,
      JSON.stringify(record.remotes),
      JSON.stringify(record.packages),
      JSON.stringify(record.setupRequirements),
      JSON.stringify(record.aliases),
      record.publishedAt,
      record.upstreamUpdatedAt,
      record.metadataDigest,
    ],
  );
}

async function computeGenerationCounts(
  client: PoolClient,
  indexId: string,
  generation: string,
): Promise<RegistryCounts> {
  const result = await client.query<{
    total: number;
    compatible: number;
    curated_matched: number;
  }>(
    `
      select
        count(*) filter (where is_latest = true and upstream_status <> 'deleted')::int as total,
        count(*) filter (
          where is_latest = true
            and upstream_status <> 'deleted'
            and compatibility in ('compatible', 'compatible_with_setup')
        )::int as compatible,
        count(*) filter (
          where is_latest = true
            and upstream_status <> 'deleted'
            and curated_id is not null
        )::int as curated_matched
      from mcp_registry_servers
      where index_id = $1
        and generation = $2
    `,
    [indexId, generation],
  );
  const row = result.rows[0];
  return {
    total: row?.total ?? 0,
    compatible: row?.compatible ?? 0,
    curatedMatched: row?.curated_matched ?? 0,
  };
}

export async function applyIncrementalRegistrySync(
  db: Database,
  indexId: string,
  records: readonly McpRegistryServerRecord[],
  checkpoint: Date,
  durationMs: number,
): Promise<{ generation: string; counts: RegistryCounts }> {
  const deduped = deduplicateBatchRecords(records);
  const safeDurationMs = clampDurationMs(durationMs);

  return db.tx(async (client) => {
    await ensureSyncStateRow(client, indexId);
    const stateResult = await client.query<{ active_generation: string | null }>(
      `select active_generation from mcp_registry_sync_state where index_id = $1 for update`,
      [indexId],
    );
    const generation = stateResult.rows[0]?.active_generation ?? `gen_${randomUUID().slice(0, 12)}`;

    for (const record of deduped) {
      if (record.isLatest) {
        await client.query(
          `
            update mcp_registry_servers
            set is_latest = false
            where index_id = $1
              and generation = $2
              and registry_name = $3
              and version <> $4
              and is_latest = true
          `,
          [indexId, generation, record.registryName, record.version],
        );
      }
      await upsertServerRecord(client, indexId, generation, record);
    }

    await flagDeletedConnections(
      client,
      deduped.filter((record) => record.upstreamStatus === "deleted"),
    );

    const counts = await computeGenerationCounts(client, indexId, generation);

    await client.query(
      `
        update mcp_registry_sync_state
        set active_generation = $2,
            checkpoint = $3,
            last_succeeded_at = now(),
            last_duration_ms = $4,
            last_error = null,
            last_error_at = null,
            server_count = $5,
            compatible_count = $6,
            curated_matched_count = $7,
            updated_at = now()
        where index_id = $1
      `,
      [
        indexId,
        generation,
        checkpoint.toISOString(),
        safeDurationMs,
        counts.total,
        counts.compatible,
        counts.curatedMatched,
      ],
    );

    return { generation, counts };
  });
}

export function createRegistryStagingGeneration(): string {
  return `gen_${randomUUID().slice(0, 12)}`;
}

export async function discardInactiveRegistryGenerations(db: Database, indexId: string): Promise<void> {
  await db.query(
    `
      delete from mcp_registry_servers
      where index_id = $1
        and generation <> coalesce(
          (select active_generation from mcp_registry_sync_state where index_id = $1),
          ''
        )
    `,
    [indexId],
  );
}

export async function stageRegistryRecordBatch(
  db: Database,
  indexId: string,
  generation: string,
  records: readonly McpRegistryServerRecord[],
): Promise<void> {
  const deduped = deduplicateBatchRecords(records);
  if (deduped.length === 0) return;

  await db.tx(async (client) => {
    const latestRecords = deduped.filter((record) => record.isLatest);
    if (latestRecords.length > 0) {
      await client.query(
        `
          update mcp_registry_servers s
          set is_latest = false
          from unnest($3::text[], $4::text[]) as incoming(registry_name, version)
          where s.index_id = $1
            and s.generation = $2
            and s.registry_name = incoming.registry_name
            and s.version <> incoming.version
            and s.is_latest = true
        `,
        [
          indexId,
          generation,
          latestRecords.map((record) => record.registryName),
          latestRecords.map((record) => record.version),
        ],
      );
    }
    for (const record of deduped) {
      await upsertServerRecord(client, indexId, generation, record);
    }
  });
}

export async function discardRegistryStagingGeneration(
  db: Database,
  indexId: string,
  generation: string,
): Promise<void> {
  await db.query(
    `
      delete from mcp_registry_servers
      where index_id = $1
        and generation = $2
        and generation <> coalesce(
          (select active_generation from mcp_registry_sync_state where index_id = $1),
          ''
        )
    `,
    [indexId, generation],
  );
}

export async function publishStagedRegistryRebuild(
  db: Database,
  indexId: string,
  generation: string,
  checkpoint: Date,
  durationMs: number,
): Promise<{ generation: string; counts: RegistryCounts; recordsProcessed: number }> {
  const safeDurationMs = clampDurationMs(durationMs);

  return db.tx(async (client) => {
    await ensureSyncStateRow(client, indexId);
    await client.query(
      `select index_id from mcp_registry_sync_state where index_id = $1 for update`,
      [indexId],
    );

    const stagedCountResult = await client.query<{ count: number }>(
      `select count(*)::int as count from mcp_registry_servers where index_id = $1 and generation = $2`,
      [indexId, generation],
    );
    const stagedCount = stagedCountResult.rows[0]?.count ?? 0;

    const deletedRows = await client.query<RegistryServerRow>(
      `
        select *
        from mcp_registry_servers
        where index_id = $1
          and generation = $2
          and upstream_status = 'deleted'
      `,
      [indexId, generation],
    );
    await flagDeletedConnections(client, deletedRows.rows.map(mapServerRow));

    const counts = await computeGenerationCounts(client, indexId, generation);

    await client.query(
      `
        update mcp_registry_sync_state
        set active_generation = $2,
            checkpoint = $3,
            last_succeeded_at = now(),
            last_duration_ms = $4,
            last_error = null,
            last_error_at = null,
            server_count = $5,
            compatible_count = $6,
            curated_matched_count = $7,
            updated_at = now()
        where index_id = $1
      `,
      [
        indexId,
        generation,
        checkpoint.toISOString(),
        safeDurationMs,
        counts.total,
        counts.compatible,
        counts.curatedMatched,
      ],
    );

    await client.query(
      `delete from mcp_registry_servers where index_id = $1 and generation <> $2`,
      [indexId, generation],
    );

    return { generation, counts, recordsProcessed: stagedCount };
  });
}

export async function applyFullRegistryRebuild(
  db: Database,
  indexId: string,
  records: readonly McpRegistryServerRecord[],
  checkpoint: Date,
  durationMs: number,
): Promise<{ generation: string; counts: RegistryCounts }> {
  const deduped = deduplicateBatchRecords(records);
  const safeDurationMs = clampDurationMs(durationMs);

  return db.tx(async (client) => {
    await ensureSyncStateRow(client, indexId);
    await client.query(
      `select index_id from mcp_registry_sync_state where index_id = $1 for update`,
      [indexId],
    );
    const generation = `gen_${randomUUID().slice(0, 12)}`;

    for (const record of deduped) {
      await upsertServerRecord(client, indexId, generation, record);
    }

    await flagDeletedConnections(
      client,
      deduped.filter((record) => record.upstreamStatus === "deleted"),
    );

    const counts = await computeGenerationCounts(client, indexId, generation);

    await client.query(
      `
        update mcp_registry_sync_state
        set active_generation = $2,
            checkpoint = $3,
            last_succeeded_at = now(),
            last_duration_ms = $4,
            last_error = null,
            last_error_at = null,
            server_count = $5,
            compatible_count = $6,
            curated_matched_count = $7,
            updated_at = now()
        where index_id = $1
      `,
      [
        indexId,
        generation,
        checkpoint.toISOString(),
        safeDurationMs,
        counts.total,
        counts.compatible,
        counts.curatedMatched,
      ],
    );

    await client.query(
      `delete from mcp_registry_servers where index_id = $1 and generation <> $2`,
      [indexId, generation],
    );

    return { generation, counts };
  });
}

export async function recordRegistrySyncFailure(
  db: Database,
  indexId: string,
  durationMs: number,
  errorMessage: string,
): Promise<void> {
  await ensureSyncStateRow(db, indexId);
  const redacted = redactSecrets(errorMessage).trim().slice(0, MAX_ERROR_LENGTH) || "Registry sync failed";
  const safeDurationMs = clampDurationMs(durationMs);

  await db.query(
    `
      update mcp_registry_sync_state
      set last_error = $2,
          last_error_at = now(),
          last_duration_ms = $3,
          updated_at = now()
      where index_id = $1
    `,
    [indexId, redacted, safeDurationMs],
  );
}

export async function getRegistrySyncStatus(
  db: Database,
  indexId: string,
  config: Pick<McpRegistrySyncConfig, "enabled">,
): Promise<McpRegistrySyncStatus> {
  const row = await db.one<SyncStateRow>(
    `
      select
        index_id,
        (
          lease_owner is not null
          and lease_expires_at is not null
          and lease_expires_at > now()
        ) as syncing,
        active_generation,
        checkpoint,
        last_started_at,
        last_succeeded_at,
        last_duration_ms,
        last_error,
        last_error_at,
        server_count,
        compatible_count,
        curated_matched_count
      from mcp_registry_sync_state
      where index_id = $1
    `,
    [indexId],
  );

  const lastSucceededAt = toIsoString(row?.last_succeeded_at);
  let freshness: McpRegistrySyncStatus["freshness"];
  if (!config.enabled) {
    freshness = "disabled";
  } else if (!lastSucceededAt) {
    freshness = "never_synced";
  } else {
    const ageMs = Date.now() - Date.parse(lastSucceededAt);
    freshness = ageMs <= REGISTRY_STALE_AFTER_MS ? "fresh" : "stale";
  }

  return {
    indexId,
    enabled: config.enabled,
    syncing: row?.syncing === true,
    freshness,
    activeGeneration: row?.active_generation ?? null,
    checkpoint: toIsoString(row?.checkpoint),
    lastStartedAt: toIsoString(row?.last_started_at),
    lastSucceededAt,
    lastDurationMs: row?.last_duration_ms ?? null,
    lastError: row?.last_error ?? null,
    lastErrorAt: toIsoString(row?.last_error_at),
    counts: {
      total: row?.server_count ?? 0,
      compatible: row?.compatible_count ?? 0,
      curatedMatched: row?.curated_matched_count ?? 0,
    },
  };
}

function statusPriority(status: McpRegistryUpstreamStatus): number {
  if (status === "active") return 0;
  if (status === "deprecated") return 1;
  return 2;
}

function compatibilityPriority(compatibility: McpRegistryCompatibility): number {
  if (compatibility === "compatible") return 0;
  if (compatibility === "compatible_with_setup") return 1;
  return 2;
}

function buildCuratedSetupSteps(entry: McpCatalogueEntry): string[] {
  const steps: string[] = [];
  if (entry.requiresSetup) {
    steps.push(
      entry.setupNote ??
        "Complete provider setup and register the OAuth callback URL before connecting.",
    );
  }
  if (entry.auth === "oauth") {
    steps.push("Connect with OAuth and complete the provider consent screen.");
  } else {
    steps.push("Add the server connection directly without OAuth authorization.");
  }
  steps.push("Discover and accept the server's tool catalogue before running an agent.");
  return steps;
}

function buildRegistrySetupSteps(
  record: McpRegistryServerRecord,
  primaryRemote: McpRegistryRemoteEndpoint | null,
): string[] {
  if (record.compatibility === "incompatible" || !primaryRemote) {
    return [
      "This upstream entry has no connectable remote HTTP or SSE endpoint.",
      "Host a remote MCP gateway if you need to use this server from cloud agents.",
    ];
  }
  const steps: string[] = [];
  if (record.setupRequirements.hasUrlVariables) {
    steps.push("Replace the placeholder variables in the server URL with your workspace endpoint.");
  }
  if ((record.setupRequirements.requiredHeaderNames?.length ?? 0) > 0) {
    steps.push(
      `Provide the required request headers: ${record.setupRequirements.requiredHeaderNames!.join(", ")}.`,
    );
  }
  steps.push("Create the custom MCP connection and complete authentication if requested by the server.");
  steps.push("Discover and accept the server's tool catalogue before running an agent.");
  return steps;
}

function toListingSummary(detail: McpCatalogueListingDetail): McpCatalogueListingSummary {
  return {
    id: detail.id,
    source: detail.source,
    verification: detail.verification,
    name: detail.name,
    registryName: detail.registryName,
    publisherNamespace: detail.publisherNamespace,
    description: detail.description,
    category: detail.category,
    serverUrl: detail.serverUrl,
    transport: detail.transport,
    auth: detail.auth,
    registration: detail.registration,
    risk: detail.risk,
    requiresSetup: detail.requiresSetup,
    setupNote: detail.setupNote,
    docsUrl: detail.docsUrl,
    websiteUrl: detail.websiteUrl,
    repositoryUrl: detail.repositoryUrl,
    icon: detail.icon,
    iconUrl: detail.iconUrl,
    compatibility: detail.compatibility,
    compatibilityReason: detail.compatibilityReason,
    upstreamStatus: detail.upstreamStatus,
    latestUpstreamVersion: detail.latestUpstreamVersion,
    lastReviewedVersion: detail.lastReviewedVersion,
    metadataDigest: detail.metadataDigest,
    aliases: detail.aliases,
    toolCount: detail.toolCount,
    lastSyncedAt: detail.lastSyncedAt,
  };
}

export async function buildCombinedListings(
  db: Database,
  indexId: string,
  curatedEntries: readonly McpCatalogueEntry[],
  mappings: readonly McpCuratedRegistryMapping[],
): Promise<McpCatalogueListingDetail[]> {
  const stateRow = await db.one<{
    active_generation: string | null;
    last_succeeded_at: Date | string | null;
  }>(
    `select active_generation, last_succeeded_at from mcp_registry_sync_state where index_id = $1`,
    [indexId],
  );
  const lastSyncedAt = toIsoString(stateRow?.last_succeeded_at);

  const serverRows = stateRow?.active_generation
    ? await db.query<RegistryServerRow>(
        `
          select *
          from mcp_registry_servers
          where index_id = $1
            and generation = $2
            and is_latest = true
        `,
        [indexId, stateRow.active_generation],
      )
    : [];

  const records = serverRows.map(mapServerRow);
  const mappingByCuratedId = new Map<string, McpCuratedRegistryMapping>();
  const curatedIdByRegistryName = new Map<string, string>();
  const curatedIdByRemoteUrl = new Map<string, string>();

  for (const mapping of mappings) {
    mappingByCuratedId.set(mapping.curatedId, mapping);
    for (const name of mapping.registryNames) {
      const normalized = name.trim().toLowerCase();
      if (normalized && !curatedIdByRegistryName.has(normalized)) {
        curatedIdByRegistryName.set(normalized, mapping.curatedId);
      }
    }
    for (const remoteUrl of mapping.remoteUrls ?? []) {
      const normalized = normalizeRemoteUrlForMatch(remoteUrl);
      if (normalized && !curatedIdByRemoteUrl.has(normalized)) {
        curatedIdByRemoteUrl.set(normalized, mapping.curatedId);
      }
    }
  }

  const curatedIdSet = new Set(curatedEntries.map((entry) => entry.id));
  const matchedByCuratedId = new Map<string, McpRegistryServerRecord[]>();
  const unmatchedRecords: McpRegistryServerRecord[] = [];

  for (const record of records) {
    let matchedCuratedId =
      record.curatedId && curatedIdSet.has(record.curatedId) ? record.curatedId : undefined;
    if (!matchedCuratedId) {
      const byName = curatedIdByRegistryName.get(record.registryName.toLowerCase());
      if (byName && curatedIdSet.has(byName)) {
        matchedCuratedId = byName;
      }
    }
    if (!matchedCuratedId) {
      for (const remote of record.remotes) {
        if (remote.hasVariables) continue;
        const normalizedUrl = normalizeRemoteUrlForMatch(remote.url);
        if (!normalizedUrl) continue;
        const byUrl = curatedIdByRemoteUrl.get(normalizedUrl);
        if (byUrl && curatedIdSet.has(byUrl)) {
          matchedCuratedId = byUrl;
          break;
        }
      }
    }

    if (matchedCuratedId) {
      const list = matchedByCuratedId.get(matchedCuratedId);
      if (list) {
        list.push(record);
      } else {
        matchedByCuratedId.set(matchedCuratedId, [record]);
      }
    } else {
      unmatchedRecords.push(record);
    }
  }

  const listings: McpCatalogueListingDetail[] = [];

  for (const entry of curatedEntries) {
    const mapping = mappingByCuratedId.get(entry.id);
    const matchedList = matchedByCuratedId.get(entry.id) ?? [];
    matchedList.sort((a, b) => statusPriority(a.upstreamStatus) - statusPriority(b.upstreamStatus));
    const matched = matchedList[0] ?? null;

    const registryName = matched?.registryName ?? mapping?.registryNames[0] ?? null;
    const publisherNamespace =
      matched?.publisherNamespace ??
      (registryName && registryName.includes("/")
        ? registryName.slice(0, registryName.indexOf("/"))
        : null);
    const upstreamStatus: McpRegistryUpstreamStatus =
      matched?.upstreamStatus === "deprecated" ? "deprecated" : "active";
    const aliases = dedupeAliases([
      ...(mapping?.aliases ?? []),
      ...matchedList.flatMap((item) => item.aliases),
    ]);

    listings.push({
      id: entry.id,
      source: "curated",
      verification: "verified",
      name: entry.name,
      registryName,
      publisherNamespace,
      description: entry.description,
      category: entry.category,
      serverUrl: entry.serverUrl,
      transport: "streamable_http",
      auth: entry.auth,
      registration: entry.registration,
      risk: entry.risk,
      requiresSetup: entry.requiresSetup,
      setupNote: entry.setupNote ?? null,
      docsUrl: entry.docsUrl ?? null,
      websiteUrl: matched?.websiteUrl ?? null,
      repositoryUrl: matched?.repositoryUrl ?? null,
      icon: entry.icon,
      iconUrl: matched?.iconUrl ?? null,
      compatibility: "compatible",
      compatibilityReason: null,
      upstreamStatus,
      latestUpstreamVersion: matched?.version ?? null,
      lastReviewedVersion: mapping?.lastReviewedVersion ?? null,
      metadataDigest: computeListingMetadataDigest({
        serverUrl: entry.serverUrl,
        transport: "streamable_http",
        auth: entry.auth,
        upstreamStatus,
        compatibility: "compatible",
      }),
      aliases,
      toolCount: null,
      lastSyncedAt: matched?.syncedAt ?? lastSyncedAt,
      remotes: matched?.remotes ?? [],
      packages: matched?.packages ?? [],
      setupRequirements: matched?.setupRequirements ?? {},
      provenance: {
        source: "curated",
        curatedId: entry.id,
        registryName,
        version: matched?.version ?? null,
        upstreamUpdatedAt: matched?.upstreamUpdatedAt ?? null,
        publishedAt: matched?.publishedAt ?? null,
      },
      authHints: {
        type: entry.auth,
        requiredHeaders: matched?.setupRequirements.requiredHeaderNames ?? [],
        notes: entry.setupNote ? [entry.setupNote] : [],
      },
      setupSteps: buildCuratedSetupSteps(entry),
    });
  }

  for (const record of unmatchedRecords) {
    const primaryRemote =
      record.remotes.find((remote) => remote.type === "streamable-http") ?? record.remotes[0] ?? null;
    const transport = primaryRemote
      ? primaryRemote.type === "streamable-http"
        ? "streamable_http"
        : "sse"
      : null;

    listings.push({
      id: record.stableId,
      source: "registry",
      verification: "community",
      name: record.displayName,
      registryName: record.registryName,
      publisherNamespace: record.publisherNamespace,
      description: record.description,
      category: "Community",
      serverUrl: primaryRemote?.url ?? null,
      transport,
      auth: "unknown",
      registration: null,
      risk: null,
      requiresSetup: record.compatibility === "compatible_with_setup",
      setupNote:
        record.compatibility === "compatible_with_setup" ? record.compatibilityReason : null,
      docsUrl: record.websiteUrl ?? record.repositoryUrl ?? null,
      websiteUrl: record.websiteUrl,
      repositoryUrl: record.repositoryUrl,
      icon: null,
      iconUrl: record.iconUrl,
      compatibility: record.compatibility,
      compatibilityReason: record.compatibilityReason,
      upstreamStatus: record.upstreamStatus,
      latestUpstreamVersion: record.version,
      lastReviewedVersion: null,
      metadataDigest: computeListingMetadataDigest({
        serverUrl: primaryRemote?.url ?? null,
        transport,
        auth: "unknown",
        upstreamStatus: record.upstreamStatus,
        compatibility: record.compatibility,
      }),
      aliases: record.aliases,
      toolCount: null,
      lastSyncedAt: record.syncedAt,
      remotes: record.remotes,
      packages: record.packages,
      setupRequirements: record.setupRequirements,
      provenance: {
        source: "registry",
        curatedId: null,
        registryName: record.registryName,
        version: record.version,
        upstreamUpdatedAt: record.upstreamUpdatedAt,
        publishedAt: record.publishedAt,
      },
      authHints: {
        type: "unknown",
        requiredHeaders: record.setupRequirements.requiredHeaderNames ?? [],
        notes: record.setupRequirements.notes ?? [],
      },
      setupSteps: buildRegistrySetupSteps(record, primaryRemote),
    });
  }

  return listings;
}

function encodeCursor(offset: number, filterHash: string): string {
  const payload = JSON.stringify({
    offset,
    filterHash,
    exp: Date.now() + CURSOR_TTL_MS,
  });
  return Buffer.from(payload, "utf8").toString("base64url");
}

function decodeCursor(cursor: string, expectedFilterHash: string): number {
  let decoded: unknown;
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    decoded = JSON.parse(raw);
  } catch {
    throw new McpError("MCP_INVALID_CURSOR", "Invalid catalogue pagination cursor", 400);
  }
  if (!isPlainObject(decoded)) {
    throw new McpError("MCP_INVALID_CURSOR", "Invalid catalogue pagination cursor", 400);
  }
  const { offset, filterHash, exp } = decoded;
  if (
    typeof offset !== "number" ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    typeof filterHash !== "string" ||
    filterHash !== expectedFilterHash ||
    typeof exp !== "number" ||
    !Number.isFinite(exp) ||
    exp <= Date.now()
  ) {
    throw new McpError(
      "MCP_INVALID_CURSOR",
      "Catalogue pagination cursor is expired or does not match the current filters",
      400,
    );
  }
  return offset;
}

function queryRelevanceScore(listing: McpCatalogueListingSummary, q: string): number {
  const name = listing.name.toLowerCase();
  const registryName = listing.registryName?.toLowerCase() ?? "";
  const aliases = listing.aliases.map((alias) => alias.toLowerCase());
  const publisherNamespace = listing.publisherNamespace?.toLowerCase() ?? "";
  const category = listing.category.toLowerCase();
  const description = listing.description.toLowerCase();

  if (name === q || registryName === q || aliases.includes(q)) return 100;
  if (
    name.startsWith(q) ||
    registryName.startsWith(q) ||
    aliases.some((alias) => alias.startsWith(q))
  ) {
    return 80;
  }
  if (
    name.includes(q) ||
    registryName.includes(q) ||
    aliases.some((alias) => alias.includes(q))
  ) {
    return 60;
  }
  if (publisherNamespace.includes(q) || category.includes(q)) return 40;
  if (description.includes(q)) return 20;
  return 0;
}

export async function searchCombinedCatalogue(
  db: Database,
  indexId: string,
  curatedEntries: readonly McpCatalogueEntry[],
  mappings: readonly McpCuratedRegistryMapping[],
  params: McpCatalogueSearchParams,
  syncConfig: Pick<McpRegistrySyncConfig, "enabled">,
): Promise<McpCatalogueSearchResult> {
  const normalizedQ = params.q?.trim().toLowerCase() ?? "";
  const normalizedCategory = params.category?.trim().toLowerCase() ?? "";
  const verification = params.verification ?? "all";
  const source = params.source ?? "all";
  const compatibility = params.compatibility ?? "connectable";
  const includeDeprecated = params.includeDeprecated === true;

  const filterHash = createHash("sha256")
    .update(
      JSON.stringify({
        q: normalizedQ,
        category: normalizedCategory,
        verification,
        source,
        compatibility,
        includeDeprecated,
      }),
    )
    .digest("hex")
    .slice(0, 16);

  const offset = params.cursor ? decodeCursor(params.cursor, filterHash) : 0;
  const rawLimit = params.limit ?? DEFAULT_PAGE_LIMIT;
  const limit = Math.max(
    1,
    Math.min(MAX_PAGE_LIMIT, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : DEFAULT_PAGE_LIMIT),
  );

  const [listings, syncStatus] = await Promise.all([
    buildCombinedListings(db, indexId, curatedEntries, mappings),
    getRegistrySyncStatus(db, indexId, syncConfig),
  ]);

  const scored: Array<{ listing: McpCatalogueListingDetail; score: number }> = [];
  for (const listing of listings) {
    if (listing.upstreamStatus === "deleted") continue;
    if (!includeDeprecated && listing.upstreamStatus === "deprecated") continue;
    if (verification !== "all" && listing.verification !== verification) continue;
    if (source !== "all" && listing.source !== source) continue;
    if (normalizedCategory && listing.category.toLowerCase() !== normalizedCategory) continue;

    if (compatibility === "connectable") {
      if (listing.compatibility === "incompatible") continue;
    } else if (compatibility !== "all" && listing.compatibility !== compatibility) {
      continue;
    }

    let score = 0;
    if (normalizedQ) {
      score = queryRelevanceScore(listing, normalizedQ);
      if (score === 0) continue;
    }

    scored.push({ listing, score });
  }

  scored.sort((a, b) => {
    const aVerified = a.listing.verification === "verified" ? 0 : 1;
    const bVerified = b.listing.verification === "verified" ? 0 : 1;
    if (aVerified !== bVerified) return aVerified - bVerified;
    if (a.score !== b.score) return b.score - a.score;
    const compatDiff =
      compatibilityPriority(a.listing.compatibility) -
      compatibilityPriority(b.listing.compatibility);
    if (compatDiff !== 0) return compatDiff;
    const nameDiff = a.listing.name.localeCompare(b.listing.name);
    if (nameDiff !== 0) return nameDiff;
    return a.listing.id.localeCompare(b.listing.id);
  });

  const total = scored.length;
  const pageEntries = scored
    .slice(offset, offset + limit)
    .map((item) => toListingSummary(item.listing));
  const nextCursor = offset + limit < total ? encodeCursor(offset + limit, filterHash) : null;

  return {
    entries: pageEntries,
    nextCursor,
    total,
    freshness: syncStatus.freshness,
    lastSyncedAt: syncStatus.lastSucceededAt,
    stale: syncStatus.freshness === "stale",
  };
}

export async function getCombinedCatalogueListing(
  db: Database,
  indexId: string,
  curatedEntries: readonly McpCatalogueEntry[],
  mappings: readonly McpCuratedRegistryMapping[],
  stableId: string,
  _syncConfig: Pick<McpRegistrySyncConfig, "enabled">,
): Promise<McpCatalogueListingDetail | undefined> {
  const listings = await buildCombinedListings(db, indexId, curatedEntries, mappings);
  return listings.find((entry) => entry.id === stableId);
}
