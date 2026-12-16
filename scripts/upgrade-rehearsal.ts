import { createDatabase, migrate, type Database } from "../packages/db/src/db.js";
import { loadMigrations, runMigrations } from "../packages/db/src/migrations.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { validateRestoredState } from "../packages/core/src/restore-fences.js";

const command = process.argv[2];
const urlIndex = process.argv.indexOf("--database-url");
const databaseUrl =
  (urlIndex >= 0 ? process.argv[urlIndex + 1] : undefined) ?? process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL or --database-url is required");

const TENANT_ID = "tenant-upgrade";
const PRINCIPAL_ID = "principal-upgrade";
const AGENT_ID = "legacy-agent";
const VERSION_ID = "legacy-agent-v1";
const DEPLOYMENT_ID = "legacy-deployment";
const TOOL_ID = "legacy-tool";
const SESSION_ID = "legacy-session";
const RUN_ID = "legacy-run";

async function seedLegacyRows(db: Database): Promise<void> {
  await seedIdentity(db, {
    tenantId: TENANT_ID,
    tenantName: "Legacy upgrade tenant",
    principalId: PRINCIPAL_ID,
    principalName: "Legacy operator",
    role: "admin",
    grants: ["*"],
    apiKey: "upgrade-legacy-key",
  });
  await db.query(
    `insert into agents(id, tenant_id, name) values ($1, $2, $3) on conflict (id) do nothing`,
    [AGENT_ID, TENANT_ID, "Legacy agent"],
  );
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, 'legacy-config-hash') on conflict (id) do nothing`,
    [VERSION_ID, AGENT_ID, JSON.stringify({ instructions: "Legacy", model: { model: "deterministic" } })],
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, $2, $3, $4, 'Legacy deployment') on conflict (id) do nothing`,
    [DEPLOYMENT_ID, TENANT_ID, AGENT_ID, VERSION_ID],
  );
  await db.query(
    `insert into tools(id, tenant_id, name, kind, schema, config)
     values ($1, $2, 'legacy-tool', 'echo', '{"type":"object"}'::jsonb, '{}'::jsonb)
     on conflict (id) do nothing`,
    [TOOL_ID, TENANT_ID],
  );
  await db.query(
    `insert into sessions(session_id, tenant_id, descriptor)
     values ($1, $2, $3::jsonb) on conflict (session_id) do nothing`,
    [SESSION_ID, TENANT_ID, JSON.stringify({ agentId: AGENT_ID, model: "deterministic" })],
  );
  await db.query(
    `insert into runs(id, tenant_id, principal_id, agent_id, agent_version_id, status, input, session_id)
     values ($1, $2, $3, $4, $5, 'completed', '{"content":"legacy"}'::jsonb, $6)
     on conflict (id) do nothing`,
    [RUN_ID, TENANT_ID, PRINCIPAL_ID, AGENT_ID, VERSION_ID, SESSION_ID],
  );
}

const db = createDatabase(databaseUrl);
try {
  if (command === "pre-scope") {
    const all = await loadMigrations();
    const prefix = all.filter((migration) => {
      const number = Number(migration.id.slice(0, 4));
      return Number.isFinite(number) && number <= 29;
    });
    if (prefix.length !== 29) {
      throw new Error(`expected 29 pre-scope migrations, loaded ${prefix.length}`);
    }
    await runMigrations(db, prefix);
    await seedLegacyRows(db);
    const applied = await db.one<{ count: string }>(`select count(*)::text as count from schema_migrations`);
    console.log(
      JSON.stringify({
        ok: true,
        command: "pre-scope",
        migrations: Number(applied?.count ?? 0),
        seeded: {
          tenantId: TENANT_ID,
          agents: 1,
          deployments: 1,
          tools: 1,
          sessions: 1,
          runs: 1,
        },
      }),
    );
  } else if (command === "upgrade") {
    const before = await db.one<{ count: string }>(`select count(*)::text as count from schema_migrations`);
    const started = Date.now();
    await migrate(db);
    const elapsedMs = Date.now() - started;
    const after = await db.one<{ count: string }>(`select count(*)::text as count from schema_migrations`);
    const validation = await validateRestoredState(db, { tenantId: TENANT_ID });
    const agent = await db.one<{ project_id: string | null; environment_id: string | null }>(
      `select project_id, environment_id from agents where id = $1 and tenant_id = $2`,
      [AGENT_ID, TENANT_ID],
    );
    const defaults = await db.one<{ project_id: string; environment_id: string }>(
      `select p.id as project_id, e.id as environment_id
       from projects p join environments e on e.project_id = p.id and e.is_default
       where p.tenant_id = $1 and p.is_default`,
      [TENANT_ID],
    );
    const ownership = await db.one<{ count: string }>(
      `select count(*)::text as count from ownership_links where owning_tenant_id = $1`,
      [TENANT_ID],
    );
    const ok =
      validation.ok &&
      Boolean(agent?.project_id) &&
      Boolean(agent?.environment_id) &&
      Boolean(defaults?.project_id) &&
      Number(ownership?.count ?? 0) >= 5;
    console.log(
      JSON.stringify({
        ok,
        command: "upgrade",
        migrationsBefore: Number(before?.count ?? 0),
        migrationsAfter: Number(after?.count ?? 0),
        upgradeSeconds: Math.round(elapsedMs) / 1000,
        validation: {
          ok: validation.ok,
          issues: validation.issues,
          scopeBackfillOk: validation.scopeBackfill.ok,
          unresolvedMismatches: validation.scopeBackfill.unresolvedMismatches,
          unscoped: validation.scopeBackfill.unscoped,
          checkpoints: validation.scopeBackfill.checkpoints.map((entry) => ({
            name: entry.name,
            completed: entry.completed,
            processed: entry.processed,
          })),
        },
        defaults,
        legacyAgent: agent ?? null,
        ownershipLinks: Number(ownership?.count ?? 0),
      }),
    );
    if (!ok) process.exitCode = 1;
  } else {
    throw new Error("usage: upgrade-rehearsal.ts <pre-scope|upgrade> --database-url URL");
  }
} finally {
  await db.pool.end();
}
