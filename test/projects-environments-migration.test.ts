import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { ensureDefaultScope, runScopeBackfill } from "../packages/db/src/scopes.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for scope migration tests");

let db: Database;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const row = await db.one<{ count: number }>(`select count(*)::int as count from (${sql}) q`, values);
  return row?.count ?? 0;
}

describe("AGT-06 project and environment boundaries", () => {
  it("handles an empty upgrade without creating defaults", async () => {
    await resetDatabase(db);
    const report = await runScopeBackfill(db, { checkpoint: "empty-upgrade" });
    expect(report.completed).toBe(true);
    expect(report.processed).toBe(0);
    expect(report.defaultsCreated).toBe(0);
    expect(report.resourcesUpdated).toBe(0);
    expect(report.mismatches).toEqual([]);
    expect(await count(`select 1 from projects`)).toBe(0);
    expect(await count(`select 1 from environments`)).toBe(0);
  });

  it("resumes interrupted upgrades, scopes legacy resources exactly once and reports mismatches", async () => {
    await resetDatabase(db);
    for (const id of ["tenant-a", "tenant-b", "tenant-c"]) {
      await seedIdentity(db, {
        tenantId: id,
        principalId: `principal-${id}`,
        apiKey: `key-${id}`,
      });
    }
    await db.query(
      `insert into agents(id, tenant_id, name) values
         ('agent-a1', 'tenant-a', 'A1'),
         ('agent-b1', 'tenant-b', 'B1'),
         ('agent-b2', 'tenant-b', 'B2'),
         ('agent-c1', 'tenant-c', 'C1')`,
    );
    await db.query(
      `insert into tools(id, tenant_id, name, kind, schema, config)
       values ('tool-a1', 'tenant-a', 'Tool A1', 'echo', '{}'::jsonb, '{}'::jsonb)`,
    );

    // Interrupted upgrade: one tenant per batch.
    const first = await runScopeBackfill(db, {
      checkpoint: "populated-upgrade",
      batchSize: 1,
      maxBatches: 1,
    });
    expect(first.completed).toBe(false);
    expect(first.processed).toBe(1);
    expect(first.cursor).toBe("tenant-a");
    expect(first.defaultsCreated).toBe(2);
    expect(first.resourcesUpdated).toBe(2);
    expect(await count(`select 1 from projects where tenant_id = 'tenant-a'`)).toBe(1);
    expect(await count(`select 1 from projects where tenant_id = 'tenant-b'`)).toBe(0);
    expect(await count(`select 1 from environments where tenant_id = 'tenant-a'`)).toBe(1);
    expect(
      (await db.one<{ project_id: string | null }>(`select project_id from agents where id = 'agent-a1'`))
        ?.project_id,
    ).toBeTruthy();
    expect(
      (await db.one<{ project_id: string | null }>(`select project_id from agents where id = 'agent-b1'`))
        ?.project_id,
    ).toBeNull();
    const checkpoint = await db.one<{ cursor: string; completed_at: Date | null }>(
      `select cursor, completed_at from scope_backfill_checkpoints where name = 'populated-upgrade'`,
    );
    expect(checkpoint?.cursor).toBe("tenant-a");
    expect(checkpoint?.completed_at).toBeNull();

    const second = await runScopeBackfill(db, {
      checkpoint: "populated-upgrade",
      batchSize: 1,
      maxBatches: 1,
    });
    expect(second.completed).toBe(false);
    expect(second.processed).toBe(2);
    expect(second.cursor).toBe("tenant-b");
    expect(
      (await db.one<{ project_id: string | null }>(`select project_id from agents where id = 'agent-c1'`))
        ?.project_id,
    ).toBeNull();

    const third = await runScopeBackfill(db, {
      checkpoint: "populated-upgrade",
      batchSize: 1,
      maxBatches: 1,
    });
    expect(third.completed).toBe(true);
    expect(third.processed).toBe(3);
    expect(await count(`select 1 from projects`)).toBe(3);
    expect(await count(`select 1 from environments`)).toBe(3);
    expect(
      await count(`select 1 from projects where is_default`),
    ).toBe(3);
    expect(
      await count(
        `select a.id
         from agents a
         join projects p on p.id = a.project_id and p.tenant_id = a.tenant_id and p.is_default
         join environments e on e.id = a.environment_id and e.project_id = p.id
           and e.tenant_id = a.tenant_id and e.is_default`,
      ),
    ).toBe(4);
    // Each legacy agent resolves exactly once through its default pair.
    const resolved = await db.query(
      `select a.id, e.id as environment_id
       from agents a
       join environments e on e.project_id = a.project_id and e.tenant_id = a.tenant_id
       where a.id = 'agent-a1'`,
    );
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.environment_id).toBeTruthy();
    expect(
      await count(
        `select 1 from ownership_links where resource_type = 'agent' and owning_tenant_id = 'tenant-a'`,
      ),
    ).toBe(1);
    expect(
      await count(
        `select 1 from ownership_links where resource_type = 'tool' and resource_id = 'tool-a1' and owning_tenant_id = 'tenant-a'`,
      ),
    ).toBe(1);

    // A repeated backfill/migration creates no extra defaults or links.
    const repeated = await runScopeBackfill(db, { checkpoint: "populated-upgrade" });
    expect(repeated.completed).toBe(true);
    expect(repeated.processed).toBe(3);
    expect(repeated.defaultsCreated).toBe(6);
    await migrate(db);
    expect(await count(`select 1 from projects`)).toBe(3);
    expect(await count(`select 1 from environments`)).toBe(3);
    expect(await count(`select 1 from ownership_links where resource_type = 'agent'`)).toBe(4);

    // Ambiguous partial scopes are reported, not guessed.
    const projectC = await db.one<{ id: string }>(
      `select id from projects where tenant_id = 'tenant-c' and is_default`,
    );
    await db.query(`insert into agents(id, tenant_id, name, project_id) values ('agent-c-ambiguous', 'tenant-c', 'Ambiguous', $1)`, [
      projectC!.id,
    ]);
    // Freeze the current state into the next run by using a fresh checkpoint.
    const mismatchRun = await runScopeBackfill(db, { checkpoint: "mismatch-upgrade" });
    expect(mismatchRun.completed).toBe(true);
    expect(mismatchRun.mismatches).toContainEqual(
      expect.objectContaining({
        resourceType: "agent",
        resourceId: "agent-c-ambiguous",
        reason: "incomplete_scope",
      }),
    );
    expect(mismatchRun.mismatches).toContainEqual(
      expect.objectContaining({ resourceType: "agent", resourceId: "*", reason: "unscoped_resources" }),
    );
    const ambiguous = await db.one<{ environment_id: string | null }>(
      `select environment_id from agents where id = 'agent-c-ambiguous'`,
    );
    expect(ambiguous?.environment_id).toBeNull();
    const storedMismatch = await db.one(
      `select 1 from scope_backfill_mismatches
       where checkpoint_name = 'mismatch-upgrade' and resource_id = 'agent-c-ambiguous' and reason = 'incomplete_scope'`,
    );
    expect(storedMismatch).toBeTruthy();
  });

  it("rejects cross-tenant parents and preserves records when an operator grant is revoked", async () => {
    await resetDatabase(db);
    await seedIdentity(db, { tenantId: "tenant-owner", principalId: "principal-owner", apiKey: "key-owner" });
    await seedIdentity(db, { tenantId: "tenant-operator", principalId: "principal-operator", apiKey: "key-operator" });
    const ownerScope = await db.tx((client) => ensureDefaultScope(client, "tenant-owner"));
    const operatorScope = await db.tx((client) => ensureDefaultScope(client, "tenant-operator"));
    await db.query(`insert into agents(id, tenant_id, name, project_id, environment_id) values ('owned-agent', 'tenant-owner', 'Owned', $1, $2)`, [
      ownerScope.projectId,
      ownerScope.environmentId,
    ]);
    await runScopeBackfill(db, { checkpoint: "operator-revoke" });

    // Environment whose tenant does not own its project.
    await expect(
      db.query(
        `insert into environments(id, tenant_id, project_id, name) values ('cross-env', 'tenant-operator', $1, 'Cross')`,
        [ownerScope.projectId],
      ),
    ).rejects.toThrow();

    // Agent pointing at another tenant's project/environment.
    await expect(
      db.query(
        `insert into agents(id, tenant_id, name, project_id, environment_id)
         values ('cross-agent', 'tenant-operator', 'Cross', $1, $2)`,
        [ownerScope.projectId, ownerScope.environmentId],
      ),
    ).rejects.toThrow();

    // Ownership link and operator grant parents must match workspace tenant.
    await expect(
      db.query(
        `insert into ownership_links(resource_type, resource_id, owning_tenant_id, project_id, environment_id, created_by_tenant_id)
         values ('agent', 'cross-link', 'tenant-operator', $1, $2, 'tenant-owner')`,
        [ownerScope.projectId, ownerScope.environmentId],
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        `insert into operator_grants(id, workspace_tenant_id, operator_tenant_id, project_id)
         values ('cross-grant', 'tenant-owner', 'tenant-operator', $1)`,
        [operatorScope.projectId],
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        `insert into operator_grants(id, workspace_tenant_id, operator_tenant_id, environment_id)
         values ('env-without-project', 'tenant-owner', 'tenant-operator', $1)`,
        [ownerScope.environmentId],
      ),
    ).rejects.toThrow();

    await db.query(
      `insert into operator_grants(id, workspace_tenant_id, operator_tenant_id, grants, reason)
       values ('grant-1', 'tenant-owner', 'tenant-operator', '["agents:read","runs:read"]'::jsonb, 'delegated support')`,
    );
    expect(
      await count(
        `select 1 from operator_grants
         where workspace_tenant_id = 'tenant-owner' and operator_tenant_id = 'tenant-operator' and revoked_at is null`,
      ),
    ).toBe(1);

    await db.query(
      `update operator_grants
       set revoked_at = now(), revoked_by_principal_id = 'principal-owner', updated_at = now(), revision = revision + 1
       where id = 'grant-1'`,
    );
    expect(
      await count(
        `select 1 from operator_grants
         where workspace_tenant_id = 'tenant-owner' and operator_tenant_id = 'tenant-operator' and revoked_at is null`,
      ),
    ).toBe(0);
    // Workspace records and credentials remain intact after revocation.
    expect(await count(`select 1 from agents where id = 'owned-agent' and tenant_id = 'tenant-owner'`)).toBe(1);
    expect(await count(`select 1 from projects where tenant_id = 'tenant-owner'`)).toBe(1);
    expect(await count(`select 1 from environments where tenant_id = 'tenant-owner'`)).toBe(1);
    expect(await count(`select 1 from api_keys where tenant_id = 'tenant-owner'`)).toBe(1);
    expect(await count(`select 1 from ownership_links where resource_id = 'owned-agent'`)).toBe(1);
  });
});
