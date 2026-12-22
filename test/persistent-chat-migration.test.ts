import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "../packages/db/src/db.js";
import { loadMigrations, runMigrations } from "../packages/db/src/migrations.js";

const baseUrl = process.env.DATABASE_URL;
if (!baseUrl) throw new Error("DATABASE_URL is required for persistent chat migration tests");

const databaseName = `${decodeURIComponent(new URL(baseUrl).pathname.replace(/^\//, ""))}_chat_migration_${process.pid}`;
const testUrl = (() => {
  const url = new URL(baseUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
})();

let db: Database;
let admin: Client;

beforeAll(async () => {
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = "/postgres";
  admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`drop database if exists "${databaseName}" with (force)`);
  await admin.query(`create database "${databaseName}"`);
  db = createDatabase(testUrl, 2);
  const migrations = await loadMigrations();
  const beforeChat = migrations.filter((migration) => migration.id < "0070_");
  await runMigrations(db, beforeChat);
});

afterAll(async () => {
  if (db) await db.pool.end();
  if (admin) {
    await admin.end().catch(() => undefined);
  }
});

describe("persistent chat migration 0070 on populated data", () => {
  it("backfills only provable Live chats and preserves ambiguous and draft rows", async () => {
    await db.query(`insert into tenants(id, name) values ('t-mig', 'Migration tenant')`);
    await db.query(
      `insert into principals(id, tenant_id, name, grants, role)
       values ('p-one', 't-mig', 'One', '[]', 'user'), ('p-two', 't-mig', 'Two', '[]', 'user')`,
    );
    await db.query(`insert into agents(id, tenant_id, name) values ('a-mig', 't-mig', 'Agent')`);
    await db.query(
      `insert into agent_versions(id, agent_id, version, config, config_hash, published)
       values ('v-mig', 'a-mig', 1, '{"instructions":"x","model":{"model":"scripted"}}', 'hash', true)`,
    );
    await db.query(
      `insert into deployments(id, tenant_id, agent_id, version_id, name)
       values ('d-mig', 't-mig', 'a-mig', 'v-mig', 'default')`,
    );
    await db.query(
      `insert into sessions(
         session_id, tenant_id, kind, visibility, root_session_id, deployment_id,
         active_agent_id, descriptor, created_at, updated_at
       ) values
         ('s-live', 't-mig', 'root', 'user', 's-live', 'd-mig', 'a-mig', '{}', now(), now()),
         ('s-ambiguous', 't-mig', 'root', 'user', 's-ambiguous', 'd-mig', 'a-mig', '{}', now(), now()),
         ('s-draft', 't-mig', 'root', 'user', 's-draft', 'd-mig', 'a-mig', '{}', now(), now())`,
    );
    await db.query(
      `insert into session_transcript(session_id, sequence, message_id, role, payload, ui_visible)
       values
         ('s-live', 1, 'm-live', 'user', '{"id":"m-live","role":"user","content":"hello"}', true),
         ('s-ambiguous', 1, 'm-ambiguous', 'user', '{"id":"m-ambiguous","role":"user","content":"hi"}', true)`,
    );
    await db.query(
      `insert into runs(id, tenant_id, principal_id, agent_id, agent_version_id, status, input, session_id, created_at, updated_at)
       values
         ('r-live', 't-mig', 'p-one', 'a-mig', 'v-mig', 'completed', '{}', 's-live', now(), now()),
         ('r-a1', 't-mig', 'p-one', 'a-mig', 'v-mig', 'completed', '{}', 's-ambiguous', now(), now()),
         ('r-a2', 't-mig', 'p-two', 'a-mig', 'v-mig', 'completed', '{}', 's-ambiguous', now(), now())`,
    );
    await db.query(
      `insert into agent_drafts(id, tenant_id, agent_id, name, config, config_hash)
       values ('draft-mig', 't-mig', 'a-mig', 'Draft', '{"instructions":"x","model":{"model":"scripted"}}', 'draft-hash')`,
    );
    await db.query(
      `insert into agent_draft_test_runs(id, tenant_id, draft_id, agent_id, config_hash, mode, session_id)
       values ('test-mig', 't-mig', 'draft-mig', 'a-mig', 'draft-hash', 'fixture', 's-draft')`,
    );

    const migrations = await loadMigrations();
    await runMigrations(db, migrations);

    const rows = await db.query<{
      session_id: string;
      mode: string;
      owner_principal_id: string | null;
      owner_kind: string | null;
      draft_id: string | null;
      draft_config_hash: string | null;
      last_activity_at: Date | null;
      deployment_pinned: boolean;
    }>(
      `select session_id, mode, owner_principal_id, owner_kind, draft_id, draft_config_hash,
              last_activity_at, deployment_pinned
       from sessions where tenant_id = 't-mig' order by session_id`,
    );
    const byId = Object.fromEntries(rows.map((row) => [row.session_id, row]));
    expect(byId["s-live"]).toMatchObject({
      mode: "live",
      owner_principal_id: "principal:p-one",
      owner_kind: "principal",
      deployment_pinned: true,
    });
    expect(byId["s-live"]?.last_activity_at).toBeTruthy();
    expect(byId["s-ambiguous"]?.owner_principal_id).toBeNull();
    expect(byId["s-ambiguous"]?.mode).toBe("live");
    expect(byId["s-ambiguous"]?.deployment_pinned).toBe(true);
    expect(byId["s-draft"]).toMatchObject({
      mode: "draft",
      owner_principal_id: null,
      draft_id: "draft-mig",
      draft_config_hash: "draft-hash",
      deployment_pinned: false,
    });

    const run = await db.one<{ mode: string; draft_id: string | null }>(
      `select mode, draft_id from runs where id = 'r-live'`,
    );
    expect(run).toMatchObject({ mode: "live", draft_id: null });
    const runProvenance = await db.one<{
      deployment_id: string;
      agent_version: number;
      version_source: string;
    }>(
      `select deployment_id, agent_version, version_source from runs where id = 'r-live'`,
    );
    expect(runProvenance).toMatchObject({
      deployment_id: "d-mig",
      agent_version: 1,
      version_source: "pinned",
    });
    const draftRun = await db.one<{ mode: string; draft_id: string | null }>(
      `select mode, draft_id from runs where id = 'r-a1'`,
    );
    expect(draftRun?.mode).toBe("live");
  });
});
