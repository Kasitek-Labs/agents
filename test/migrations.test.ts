import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { runMigrations, type Migration } from "../packages/db/src/migrations.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for migration tests");

let db: Database;

function migration(id: string, sql: string): Migration {
  return { id, sql, checksum: createHash("sha256").update(sql).digest("hex") };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await db.query(`drop table if exists migration_test_ok, migration_test_bad`);
  await db.query(`delete from schema_migrations where id like 'test_%'`);
});

afterAll(async () => {
  await db.query(`drop table if exists migration_test_ok, migration_test_bad`);
  await db.query(`delete from schema_migrations where id like 'test_%'`);
  await db.pool.end();
});

describe("versioned migrations", () => {
  it("applies files once and records checksums", async () => {
    const rows = await db.query<{ id: string; checksum: string }>(
      `select id, checksum from schema_migrations order by id`,
    );
    expect(rows.map((row) => row.id)).toEqual([
      "0001_schema",
      "0002_compat_columns",
      "0003_indexes",
      "0004_rate_limits_quotas",
      "0005_outbox_last_error",
      "0006_tenant_legal_hold",
      "0007_session_runs",
      "0008_clear_terminal_approvals",
      "0009_user_accounts",
      "0010_provider_credentials",
      "0011_knowledge",
      "0012_knowledge_hardening",
      "0013_knowledge_webhooks",
      "0014_knowledge_cost_quota",
      "0015_knowledge_chunk_partitions",
      "0016_knowledge_child_vector_index",
      "0017_knowledge_default_collection",
      "0018_mcp_connections",
      "0019_mcp_oauth_issuer",
      "0020_activity_parent_run",
      "0021_conversation_model",
      "0022_approvals",
      "0023_session_tree_and_transcript",
      "0024_drop_legacy_conversations",
      "0025_web_search",
      "0026_context_checkpoints",
      "0027_context_trigger_retry",
      "0028_completed_transcript_context",
      "0029_idempotency_receipts",
      "0030_projects_environments",
      "0031_template_references",
      "0032_access_controls",
      "0033_applications",
      "0034_mcp_discovery",
      "0035_http_connections",
      "0036_credential_rotation",
      "0037_agent_drafts",
      "0038_agent_draft_test_runs",
      "0039_deployment_activation",
      "0040_release_evidence",
      "0041_usage_cost_records",
      "0042_knowledge_document_retention",
      "0043_browser_sessions",
      "0044_frontend_tools",
      "0045_interactions",
      "0046_api_key_grants",
      "0047_evaluation_catalog",
      "0048_evaluation_runs",
      "0049_evaluation_run_events",
      "0050_evaluation_experiments",
      "0051_workflows",
      "0052_workflow_runs",
      "0053_workflow_approvals",
      "0054_tool_effect_reconciliation",
      "0055_workflow_triggers",
      "0056_outbound_webhooks",
      "0057_workflow_run_leases",
      "0058_plan6_governance_capture",
      "0059_plan7_qualify_pilot",
      "0060_plan8_ecosystem",
      "0061_memory_control_plane",
      "0062_agent_workspace_lifecycle",
      "0063_memory_records",
      "0064_memory_record_refs",
      "0065_memory_session_subjects",
      "0066_password_reset_tokens",
      "0067_provider_connections",
      "0068_evaluation_scope_state",
      "0069_nexus_pairing",
      "0070_persistent_chat",
      "0071_persistent_chat_purge",
      "0072_chat_deployment_follow",
      "0073_mcp_connection_identity",
      "0074_mcp_oauth_apps",
      "0075_nexus_enrollment",
      "0076_mcp_registry_catalogue",
      "0077_http_connection_auth",
      "0078_session_reasoning_effort",
      "0079_agent_channels",
      "0080_channel_spend_reservations",
      "0081_channel_delivery",
      "0082_oauth_apps_meta",
      "0083_channel_meta_oauth_sessions",
      "0084_conversation_management",
    ]);
    expect(rows.every((row) => row.checksum.length === 64)).toBe(true);
    await migrate(db);
    const second = await db.query(`select id from schema_migrations`);
    expect(second).toHaveLength(84);
    const tables = await db.query<{ table_name: string }>(
      `select table_name from information_schema.tables
       where table_schema = 'public' and table_name in ('runs', 'outbox_jobs', 'engine_run_events')`,
    );
    expect(tables.map((row) => row.table_name).sort()).toEqual([
      "engine_run_events",
      "outbox_jobs",
      "runs",
    ]);
  });

  it("rejects a checksum mismatch", async () => {
    const first = migration("test_checksum", `create table if not exists migration_test_ok (id text);`);
    await runMigrations(db, [first]);
    await expect(
      runMigrations(db, [migration("test_checksum", `create table if not exists other_table (id text);`)]),
    ).rejects.toThrow(/checksum mismatch/);
  });

  it("rolls back a failing migration and later statements", async () => {
    const ok = migration("test_ok", `create table if not exists migration_test_ok (id text);`);
    await runMigrations(db, [ok]);
    const bad = migration(
      "test_bad",
      `create table if not exists migration_test_bad (id text); this is not sql;`,
    );
    await expect(runMigrations(db, [ok, bad])).rejects.toThrow();
    const table = await db.one(
      `select 1 from information_schema.tables where table_name = 'migration_test_bad'`,
    );
    expect(table).toBeUndefined();
    const applied = await db.one(`select 1 from schema_migrations where id = 'test_bad'`);
    expect(applied).toBeUndefined();
  });

  it("serializes concurrent migration runs", async () => {
    await resetDatabase(db);
    await Promise.all([migrate(db), migrate(db), migrate(db)]);
    const rows = await db.query(`select id from schema_migrations where id not like 'test_%'`);
    expect(rows).toHaveLength(84);
  });
});
