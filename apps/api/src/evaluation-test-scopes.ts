import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import type { Database } from "../../../packages/db/src/db.js";
import type { ServerConfig } from "../../../packages/core/src/config.js";

/**
 * Versioned, test-only persistent evaluation scope capability.
 *
 * A persistent Nexus server registered for evaluations can expose:
 *   GET  /v1/eval/v1/capabilities
 *   GET  /v1/eval/v1/scopes/:scopeId/state
 *   POST /v1/eval/v1/scopes/:scopeId/seed
 *   POST /v1/eval/v1/scopes/:scopeId/reset
 *
 * Disabled unless NEXUS_EVALUATION_TEST_CAPABILITIES=true. Reset only removes
 * tenant-scoped trial state and preserves tenant identity, principals, API
 * keys, ui sessions, audit logs, default project/environment rows and the
 * migration ledger. Any leftover row or active run fails reset closed.
 */

const PROTECTED_TABLES = new Set([
  "tenants",
  "principals",
  "api_keys",
  "ui_sessions",
  "audit_log",
  "projects",
  "environments",
  "ownership_links",
  "scope_backfill_checkpoints",
  "scope_backfill_mismatches",
  "schema_migrations",
  "evaluation_scope_state",
  "password_reset_tokens",
]);

const ACTIVE_RUN_STATUSES = ["accepted", "queued", "running", "waiting", "retrying", "paused"];
const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

export interface TenantTable {
  name: string;
  references: string[];
}

export function quoteIdentifier(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`unsafe identifier ${name}`);
  return `"${name}"`;
}

/**
 * Order tenant tables for deletion: every child table appears before any
 * table it references. Cycles fail closed instead of guessing an order.
 */
export function orderDeletionTables(tables: TenantTable[]): string[] {
  const names = new Set(tables.map((entry) => entry.name));
  const byName = new Map(tables.map((entry) => [entry.name, entry]));
  const indegree = new Map<string, number>();
  for (const name of names) indegree.set(name, 0);
  for (const table of tables) {
    for (const parent of table.references) {
      if (!names.has(parent) || parent === table.name) continue;
      // Edge direction child -> parent: a parent is only safe to delete after
      // every child table referencing it has been removed.
      indegree.set(parent, (indegree.get(parent) ?? 0) + 1);
    }
  }
  const ready = [...names].filter((name) => (indegree.get(name) ?? 0) === 0).sort();
  const ordered: string[] = [];
  while (ready.length > 0) {
    const name = ready.shift()!;
    ordered.push(name);
    for (const parent of byName.get(name)?.references ?? []) {
      if (!names.has(parent) || parent === name) continue;
      const next = (indegree.get(parent) ?? 0) - 1;
      indegree.set(parent, next);
      if (next === 0) {
        ready.push(parent);
        ready.sort();
      }
    }
  }
  if (ordered.length !== names.size) {
    throw new Error("tenant table foreign-key cycle prevents verified reset ordering");
  }
  return ordered;
}

function normalizePgReferences(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (!trimmed || trimmed === "{}") return [];
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return [];
  return trimmed.slice(1, -1).split(",").map((entry) => entry.trim().replace(/^"|"$/g, "")).filter(Boolean);
}

async function tenantTables(client: PoolClient): Promise<TenantTable[]> {
  const result = await client.query<{ name: string; references: unknown }>(
    `select c.relname as name,
            -- ON DELETE SET NULL edges never block deleting the parent first;
            -- excluding them avoids false cycles such as secret_refs <-> secret_resolvers.
            coalesce(array_agg(distinct rc.relname) filter (where rc.relname is not null and con.confdeltype <> 'n'), '{}')::text[] as references
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace and n.nspname = current_schema()
     left join pg_constraint con on con.contype = 'f' and con.conrelid = c.oid
     left join pg_class rc on rc.oid = con.confrelid
     where c.relkind = 'r'
       and exists (
         select 1 from pg_attribute a
         where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
       )
     group by c.relname
     order by c.relname`,
  );
  return result.rows
    .filter((row) => !PROTECTED_TABLES.has(row.name))
    .map((row) => ({ name: row.name, references: normalizePgReferences(row.references) }));
}

async function resourceCounts(client: PoolClient, tenantId: string, tables: TenantTable[]): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const result = await client.query<{ count: number }>(
      `select count(*)::int as count from ${quoteIdentifier(table.name)} where tenant_id = $1`,
      [tenantId],
    );
    counts[table.name] = Number(result.rows[0]?.count ?? 0);
  }
  return counts;
}

async function activeRunCount(db: Database, tenantId: string): Promise<number> {
  const result = await db.one<{ count: number }>(
    `select count(*)::int as count from runs where tenant_id = $1 and status = any($2::text[])`,
    [tenantId, ACTIVE_RUN_STATUSES],
  );
  return Number(result?.count ?? 0);
}

function parseScopeId(request: FastifyRequest, reply: FastifyReply): string | undefined {
  const params = request.params as { scopeId?: string };
  const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
  if (!SCOPE_PATTERN.test(scopeId)) {
    reply.code(400).send({ error: { code: "INVALID_SCOPE_ID", message: "scopeId is required and must be a safe identifier" } });
    return undefined;
  }
  return scopeId;
}

export function registerEvaluationTestScopeRoutes(
  app: FastifyInstance,
  db: Database,
  config: ServerConfig,
): void {
  const requireEnabled = async (request: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
    if (config.evaluationTestCapabilities !== true) {
      reply.code(403).send({
        error: {
          code: "EVALUATION_TEST_CAPABILITY_DISABLED",
          message: "evaluation test scope capability is disabled on this server",
        },
      });
      return false;
    }
    const auth = request.auth;
    if (!auth || auth.role !== "admin") {
      reply.code(403).send({ error: { code: "FORBIDDEN", message: "admin role required" } });
      return false;
    }
    return true;
  };

  app.get("/v1/eval/v1/capabilities", async (request, reply) => {
    if (!(await requireEnabled(request, reply))) return;
    return {
      version: 1,
      operations: ["state", "seed", "reset"],
      verifiedReset: true,
      serverVersion: config.serverVersion ?? process.env.npm_package_version ?? "0.0.0",
      ...(config.buildId ? { buildId: config.buildId } : {}),
      ...(config.buildDigest ? { buildDigest: config.buildDigest } : {}),
    };
  });

  app.get("/v1/eval/v1/scopes/:scopeId/state", async (request, reply) => {
    if (!(await requireEnabled(request, reply))) return;
    const scopeId = parseScopeId(request, reply);
    if (!scopeId) return;
    const auth = request.auth!;
    const result = await db.tx(async (client) => {
      const tables = await tenantTables(client);
      const counts = await resourceCounts(client, auth.tenantId, tables);
      const scopeRows = await client.query<{ scope_id: string; seed: unknown; generation: number }>(
        `select scope_id, seed, generation from evaluation_scope_state where tenant_id = $1 order by scope_id`,
        [auth.tenantId],
      );
      const scopeRow = scopeRows.rows.find((row) => row.scope_id === scopeId);
      const seededScopes = scopeRows.rows.filter((row) => row.seed !== null && row.seed !== undefined).map((row) => row.scope_id);
      return { counts, scopeRow, seededScopes };
    });
    const activeRuns = await activeRunCount(db, auth.tenantId);
    const nonzero = Object.entries(result.counts).filter(([, count]) => count > 0);
    const empty = nonzero.length === 0 && result.seededScopes.length === 0 && activeRuns === 0;
    return {
      capabilityVersion: 1,
      scopeId,
      empty,
      counts: result.counts,
      nonzero: nonzero.map(([table, count]) => ({ table, count })),
      activeRuns,
      seededScopes: result.seededScopes,
      generation: Number(result.scopeRow?.generation ?? 0),
      seed: result.scopeRow?.seed ?? null,
      serverVersion: config.serverVersion ?? process.env.npm_package_version ?? "0.0.0",
      ...(config.buildId ? { buildId: config.buildId } : {}),
      ...(config.buildDigest ? { buildDigest: config.buildDigest } : {}),
    };
  });

  app.post("/v1/eval/v1/scopes/:scopeId/seed", async (request, reply) => {
    if (!(await requireEnabled(request, reply))) return;
    const scopeId = parseScopeId(request, reply);
    if (!scopeId) return;
    const auth = request.auth!;
    const body = (request.body ?? {}) as { data?: unknown };
    if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
      reply.code(400).send({ error: { code: "INVALID_SEED", message: "data must be a JSON object" } });
      return;
    }
    const activeRuns = await activeRunCount(db, auth.tenantId);
    if (activeRuns > 0) {
      reply.code(409).send({ error: { code: "ACTIVE_RUNS", message: "cannot seed while runs are active" } });
      return;
    }
    try {
      const outcome = await db.tx(async (client) => {
        await client.query("select pg_advisory_xact_lock(hashtext($1))", [`nexus:evalscope:${auth.tenantId}`]);
        const tables = await tenantTables(client);
        const counts = await resourceCounts(client, auth.tenantId, tables);
        const dirty = Object.entries(counts).filter(([, count]) => count > 0);
        if (dirty.length > 0) return { ok: false as const, reason: `scope is not empty: ${dirty.map(([table, count]) => `${table}=${count}`).join(", ")}` };
        const seeded = await client.query<{ scope_id: string }>(
          `select scope_id from evaluation_scope_state where tenant_id = $1 and seed is not null`,
          [auth.tenantId],
        );
        if (seeded.rows.length > 0) return { ok: false as const, reason: `scope already seeded: ${seeded.rows.map((row) => row.scope_id).join(", ")}` };
        const upsert = await client.query<{ generation: number }>(
          `insert into evaluation_scope_state(tenant_id, scope_id, seed, generation, updated_at)
           values ($1, $2, $3::jsonb, 1, now())
           on conflict (tenant_id, scope_id) do update
             set seed = excluded.seed,
                 generation = evaluation_scope_state.generation + 1,
                 updated_at = now()
           returning generation`,
          [auth.tenantId, scopeId, JSON.stringify(body.data)],
        );
        return { ok: true as const, generation: Number(upsert.rows[0]?.generation ?? 0) };
      });
      if (!outcome.ok) {
        reply.code(409).send({ error: { code: "SCOPE_NOT_EMPTY", message: outcome.reason } });
        return;
      }
      return {
        ok: true,
        scopeId,
        generation: outcome.generation,
        serverVersion: config.serverVersion ?? process.env.npm_package_version ?? "0.0.0",
        ...(config.buildId ? { buildId: config.buildId } : {}),
        ...(config.buildDigest ? { buildDigest: config.buildDigest } : {}),
      };
    } catch (error) {
      reply.code(409).send({
        error: {
          code: "SEED_FAILED",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  });

  app.post("/v1/eval/v1/scopes/:scopeId/reset", async (request, reply) => {
    if (!(await requireEnabled(request, reply))) return;
    const scopeId = parseScopeId(request, reply);
    if (!scopeId) return;
    const auth = request.auth!;
    const activeRuns = await activeRunCount(db, auth.tenantId);
    if (activeRuns > 0) {
      reply.code(409).send({
        error: {
          code: "ACTIVE_RUNS",
          message: `cannot reset persistent scope while ${activeRuns} run(s) are active`,
        },
      });
      return;
    }
    try {
      const outcome = await db.tx(async (client) => {
        await client.query("select pg_advisory_xact_lock(hashtext($1))", [`nexus:evalscope:${auth.tenantId}`]);
        const tables = await tenantTables(client);
        const ordered = orderDeletionTables(tables);
        const deleted: Record<string, number> = {};
        for (const table of ordered) {
          const result = await client.query(
            `delete from ${quoteIdentifier(table)} where tenant_id = $1`,
            [auth.tenantId],
          );
          deleted[table] = result.rowCount ?? 0;
        }
        const state = await client.query<{ generation: number }>(
          `insert into evaluation_scope_state(tenant_id, scope_id, seed, generation, updated_at)
           values ($1, $2, null, 1, now())
           on conflict (tenant_id, scope_id) do update
             set seed = null,
                 generation = evaluation_scope_state.generation + 1,
                 updated_at = now()
           returning generation`,
          [auth.tenantId, scopeId],
        );
        const counts = await resourceCounts(client, auth.tenantId, tables);
        const remaining = Object.entries(counts).filter(([, count]) => count > 0);
        const seeded = await client.query<{ count: number }>(
          `select count(*)::int as count from evaluation_scope_state where tenant_id = $1 and seed is not null`,
          [auth.tenantId],
        );
        if (remaining.length > 0 || Number(seeded.rows[0]?.count ?? 0) > 0) {
          throw new Error(`reset did not prove empty state: ${remaining.map(([table, count]) => `${table}=${count}`).join(", ") || "seeded scope state remains"}`);
        }
        return {
          ok: true as const,
          deleted,
          generation: Number(state.rows[0]?.generation ?? 1),
        };
      });
      return {
        ok: true,
        scopeId,
        deleted: outcome.deleted,
        empty: true,
        generation: outcome.generation,
        serverVersion: config.serverVersion ?? process.env.npm_package_version ?? "0.0.0",
        ...(config.buildId ? { buildId: config.buildId } : {}),
        ...(config.buildDigest ? { buildDigest: config.buildDigest } : {}),
      };
    } catch (error) {
      reply.code(409).send({
        error: {
          code: "RESET_FAILED",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  });
}
