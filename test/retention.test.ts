import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { purgeDeletedChats, retentionForTenant, runRetention } from "../packages/core/src/retention.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for retention tests");

let db: Database;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  await resetDatabase(db);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

async function seedOldData(): Promise<void> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const sessionId = randomUUID();
  const runId = randomUUID();
  await db.query(`insert into tenants(id, name) values ('tenant-r', 'Retention')`);
  await db.query(`insert into principals(id, tenant_id, name) values ('principal-r', 'tenant-r', 'P')`);
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-r', 'agent')`, [agentId]);
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, 'hash')`,
    [versionId, agentId, JSON.stringify({ instructions: "x", model: { model: "scripted" } })],
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, 'tenant-r', $2, $3, 'default')`,
    [deploymentId, agentId, versionId],
  );
  await db.query(
    `insert into sessions(
       session_id, tenant_id, kind, visibility, root_session_id, deployment_id,
       active_agent_id, descriptor, updated_at
     ) values (
       $1, 'tenant-r', 'root', 'user', $1, $2, $3, $4::jsonb, now() - interval '60 days'
     )`,
    [sessionId, deploymentId, agentId, JSON.stringify({ sessionId, agentId, status: "closed" })],
  );
  await db.query(
    `insert into session_transcript(
       session_id, sequence, message_id, role, payload, ui_visible, created_at
     ) values ($1, 1, $2, 'user', $3::jsonb, true, now() - interval '60 days')`,
    [sessionId, randomUUID(), JSON.stringify({ id: randomUUID(), role: "user", content: "old" })],
  );
  await db.query(
    `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input)
     values ($1, 'tenant-r', 'principal-r', $2, $3, $4, 'completed', '{}'::jsonb)`,
    [runId, sessionId, agentId, versionId],
  );
  await db.query(
    `insert into run_events(tenant_id, run_id, session_id, type, data, created_at)
     values ('tenant-r', $1, $2, 'run.completed', '{}'::jsonb, now() - interval '60 days')`,
    [runId, sessionId],
  );
  await db.query(
    `insert into approval_requests(
       id, tenant_id, run_id, request_id, call_id, tool_name, source, risk,
       fingerprint, reason, policy_mode, status, created_at
     ) values ($1, 'tenant-r', $2, 'req-r', 'call-r', 'echo', 'custom', 'read',
       'fingerprint', 'approved', 'ask', 'approved', now() - interval '60 days')`,
    [randomUUID(), runId],
  );
  await db.query(
    `insert into outbox_jobs(tenant_id, run_id, status, updated_at)
     values ('tenant-r', $1, 'done', now() - interval '60 days')`,
    [runId],
  );
  await db.query(
    `insert into run_idempotency(tenant_id, scope, key, run_id, created_at)
     values ('tenant-r', 'scope', 'old-key', $1, now() - interval '60 days')`,
    [runId],
  );
  await db.query(
    `insert into tool_effects(tenant_id, scope, key, status, updated_at)
     values ('tenant-r', 'tool', 'old', 'completed', now() - interval '60 days')`,
  );
  await db.query(
    `insert into audit_log(tenant_id, principal_id, action, resource_type, created_at)
     values ('tenant-r', 'principal-r', 'old.action', 'test', now() - interval '60 days')`,
  );
}

describe("retention", () => {
  it("deletes terminal data older than the retention window", async () => {
    await seedOldData();
    const counts = await runRetention(db, 30);
    expect(counts.messages).toBe(1);
    expect(counts.runEvents).toBe(1);
    expect(counts.approvals).toBe(1);
    expect(counts.outboxJobs).toBe(1);
    expect(counts.toolEffects).toBe(1);
    // The recent run keeps its session alive even though the chat is closed.
    expect(counts.sessions).toBe(0);
    expect(counts.auditLog).toBe(1);
    expect(counts.idempotency).toBe(1);
    expect(counts.runs).toBe(0);
    const run = await db.one(`select 1 from runs where tenant_id = 'tenant-r'`);
    expect(run).toBeDefined();
  });

  it("supports dry-run without deleting", async () => {
    await seedOldData();
    const counts = await runRetention(db, 30, { dryRun: true });
    expect(counts.messages).toBe(1);
    expect(counts.idempotency).toBe(1);
    const transcript = await db.one(`select 1 from session_transcript`);
    expect(transcript).toBeDefined();
    const idempotency = await db.one(`select 1 from run_idempotency`);
    expect(idempotency).toBeDefined();
  });

  it("deletes terminal runs past the cutoff", async () => {
    await seedOldData();
    await db.query(
      `update runs set updated_at = now() - interval '60 days' where tenant_id = 'tenant-r'`,
    );
    const counts = await runRetention(db, 30);
    expect(counts.runs).toBe(1);
    expect(counts.sessions).toBe(1);
    const run = await db.one(`select 1 from runs where tenant_id = 'tenant-r'`);
    expect(run).toBeUndefined();
  });

  it("skips tenants under legal hold", async () => {
    await seedOldData();
    await db.query(`update tenants set legal_hold = true where id = 'tenant-r'`);
    const counts = await runRetention(db, 30);
    expect(counts.messages).toBe(0);
    expect(counts.runEvents).toBe(0);
    expect(counts.sessions).toBe(0);
    expect(counts.auditLog).toBe(0);
    const transcript = await db.one(`select 1 from session_transcript`);
    expect(transcript).toBeDefined();
  });
});

describe("retentionForTenant", () => {
  it("deletes terminal runs and related rows before the cutoff", async () => {
    await seedOldData();
    const result = await retentionForTenant(db, "tenant-r", new Date());
    expect(result.runs).toBe(1);
    const run = await db.one(`select 1 from runs where tenant_id = 'tenant-r'`);
    expect(run).toBeUndefined();
    const events = await db.query(`select 1 from run_events where tenant_id = 'tenant-r'`);
    expect(events).toHaveLength(0);
  });
});

interface ChatTenantSeed {
  tenantId: string;
  principalId: string;
  agentId: string;
  versionId: string;
  deploymentId: string;
}

async function seedChatTenant(tenantId: string, legalHold = false): Promise<ChatTenantSeed> {
  const principalId = `principal-${tenantId}`;
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  await db.query(`insert into tenants(id, name, legal_hold) values ($1, $2, $3)`, [tenantId, tenantId, legalHold]);
  await db.query(`insert into principals(id, tenant_id, name) values ($1, $2, 'P')`, [principalId, tenantId]);
  await db.query(`insert into agents(id, tenant_id, name) values ($1, $2, 'agent')`, [agentId, tenantId]);
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, 'hash')`,
    [versionId, agentId, JSON.stringify({ instructions: "x", model: { model: "scripted" } })],
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, $2, $3, $4, 'default')`,
    [deploymentId, tenantId, agentId, versionId],
  );
  return { tenantId, principalId, agentId, versionId, deploymentId };
}

async function insertChatSession(
  seed: ChatTenantSeed,
  input: {
    id?: string;
    kind?: "root" | "fork" | "child";
    parentSessionId?: string | null;
    rootSessionId?: string | null;
    deletedDaysAgo?: number | null;
    ageDays?: number;
  } = {},
): Promise<string> {
  const id = input.id ?? randomUUID();
  const kind = input.kind ?? "root";
  const visibility = kind === "child" ? "internal" : "user";
  const ageDays = input.ageDays ?? 60;
  const deletedDaysAgo = input.deletedDaysAgo ?? null;
  await db.query(
    `insert into sessions(
       session_id, tenant_id, kind, visibility, parent_session_id, root_session_id,
       deployment_id, active_agent_id, descriptor, mode, owner_principal_id, owner_kind,
       created_at, updated_at, deleted_at
     ) values (
       $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'live', $10, 'principal',
       now() - make_interval(days => $11::int), now() - make_interval(days => $11::int),
       case when $12::int is null then null else now() - make_interval(days => $12::int) end
     )`,
    [
      id,
      seed.tenantId,
      kind,
      visibility,
      input.parentSessionId ?? null,
      input.rootSessionId ?? (kind === "child" ? input.parentSessionId ?? null : id),
      seed.deploymentId,
      seed.agentId,
      JSON.stringify({ sessionId: id, agentId: seed.agentId, status: "idle" }),
      seed.principalId,
      ageDays,
      deletedDaysAgo,
    ],
  );
  return id;
}

async function insertChatRun(seed: ChatTenantSeed, sessionId: string, status = "completed"): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input)
     values ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb)`,
    [id, seed.tenantId, seed.principalId, sessionId, seed.agentId, seed.versionId, status],
  );
  return id;
}

describe("purgeDeletedChats", () => {
  it("dry-runs and hard-purges deleted chat trees while preserving recent, active, blocked and legal-hold chats", async () => {
    const seed = await seedChatTenant("tenant-p");
    const legal = await seedChatTenant("tenant-legal", true);

    const oldChat = await insertChatSession(seed, { deletedDaysAgo: 60 });
    const oldChild = await insertChatSession(seed, {
      kind: "child",
      parentSessionId: oldChat,
      rootSessionId: oldChat,
      deletedDaysAgo: null,
      ageDays: 60,
    });
    const recentDeleted = await insertChatSession(seed, { deletedDaysAgo: 5 });
    const activeDeleted = await insertChatSession(seed, { deletedDaysAgo: 60 });
    const pendingOutbox = await insertChatSession(seed, { deletedDaysAgo: 60 });
    const pendingApproval = await insertChatSession(seed, { deletedDaysAgo: 60 });
    const liveOld = await insertChatSession(seed, { deletedDaysAgo: null });
    const legalDeleted = await insertChatSession(legal, { deletedDaysAgo: 60 });

    const oldRootRun = await insertChatRun(seed, oldChat);
    const oldChildRun = await insertChatRun(seed, oldChild);
    const activeRun = await insertChatRun(seed, activeDeleted, "running");
    const outboxRun = await insertChatRun(seed, pendingOutbox);
    const approvalRun = await insertChatRun(seed, pendingApproval);
    const recentRun = await insertChatRun(seed, recentDeleted);
    const liveRun = await insertChatRun(seed, liveOld);
    const legalRun = await insertChatRun(legal, legalDeleted);

    await db.query(
      `insert into outbox_jobs(tenant_id, run_id, status) values ($1, $2, 'done'), ($1, $3, 'pending')`,
      [seed.tenantId, oldRootRun, outboxRun],
    );
    await db.query(
      `insert into approval_requests(
         id, tenant_id, run_id, request_id, call_id, tool_name, source, risk,
         fingerprint, reason, policy_mode, status, session_id
       ) values
         ($1, $2, $3, 'req-old', 'call-old', 'echo', 'custom', 'read', 'fp-old', 'old', 'ask', 'approved', $4),
         ($5, $2, $6, 'req-pending', 'call-pending', 'echo', 'custom', 'read', 'fp-pending', 'pending', 'ask', 'pending', $7)`,
      [
        randomUUID(), seed.tenantId, oldRootRun, oldChat,
        randomUUID(), approvalRun, pendingApproval,
      ],
    );
    const oldRequest = await db.one<{ id: string }>(
      `select id from approval_requests where tenant_id = $1 and run_id = $2`,
      [seed.tenantId, oldRootRun],
    );
    await db.query(
      `insert into approval_decisions(
         id, tenant_id, run_id, request_id, scope, scope_key, approved, decided_by
       ) values ($1, $2, $3, $4, 'tool', 'scope-old', true, $5)`,
      [randomUUID(), seed.tenantId, oldRootRun, oldRequest!.id, seed.principalId],
    );
    await db.query(
      `insert into approval_signoffs(id, tenant_id, request_id, principal_id, approved)
       values ($1, $2, $3, $4, true)`,
      [randomUUID(), seed.tenantId, oldRequest!.id, seed.principalId],
    );
    await db.query(
      `insert into approval_dispatch(tenant_id, run_id, request_id, decision, status)
       values ($1, $2, $3, '{"approved":true}'::jsonb, 'delivered')`,
      [seed.tenantId, oldRootRun, oldRequest!.id],
    );
    await db.query(
      `insert into run_idempotency(tenant_id, scope, key, run_id)
       values ($1, 'run', 'old-key', $2)`,
      [seed.tenantId, oldRootRun],
    );
    for (const sessionId of [oldChat, oldChild, recentDeleted, liveOld, legalDeleted]) {
      await db.query(
        `insert into session_transcript(session_id, sequence, message_id, role, payload, ui_visible)
         values ($1, 1, $2, 'user', '{"content":"private"}'::jsonb, true)`,
        [sessionId, randomUUID()],
      );
    }
    await db.query(
      `insert into session_checkpoints(id, tenant_id, session_id, run_id, summary, strategy, source_hash)
       values ($1, $2, $3, $4, 'summary', 'sliding', 'hash')`,
      [randomUUID(), seed.tenantId, oldChat, oldRootRun],
    );
    await db.query(
      `insert into session_messages(session_id, message_id, sequence, payload)
       values ($1, $2, 1, '{}'::jsonb)`,
      [oldChild, randomUUID()],
    );
    await db.query(
      `insert into session_state(session_id, state) values ($1, '{}'::jsonb)`,
      [oldChat],
    );
    await db.query(
      `insert into chat_requests(
         tenant_id, owner_principal_id, client_request_id, request_hash, session_id
       ) values ($1, $2, 'client-old', 'hash', $3)`,
      [seed.tenantId, seed.principalId, oldChat],
    );
    await db.query(
      `insert into ownership_links(
         resource_type, resource_id, owning_tenant_id, created_by_tenant_id, created_by_principal_id
       ) values
         ('session', $1, $2, $2, $3),
         ('session', $4, $2, $2, $3)`,
      [oldChat, seed.tenantId, seed.principalId, oldChild],
    );
    for (const [runId, sessionId] of [[oldRootRun, oldChat], [oldChildRun, oldChild]] as const) {
      await db.query(
        `insert into run_events(tenant_id, run_id, session_id, type, data)
         values ($1, $2, $3, 'run.completed', '{}'::jsonb)`,
        [seed.tenantId, runId, sessionId],
      );
    }
    await db.query(
      `insert into engine_run_events(run_id, sequence, tenant_id, type, data)
       values ($1, 1, $2, 'run.completed', '{}'::jsonb)`,
      [oldRootRun, seed.tenantId],
    );
    await db.query(
      `insert into activity_events(tenant_id, run_id, session_id, kind, type, summary)
       values
         ($1, $2, $3, 'run', 'run.completed', 'old chat activity'),
         ($1, $4, $5, 'run', 'run.completed', 'old child activity')`,
      [seed.tenantId, oldRootRun, oldChat, oldChildRun, oldChild],
    );
    await db.query(
      `insert into frontend_tool_invocations(id, tenant_id, principal_id, session_id, run_id, tool_name)
       values ($1, $2, $3, $4, $5, 'ui_tool')`,
      [randomUUID(), seed.tenantId, seed.principalId, oldChat, oldRootRun],
    );
    await db.query(
      `insert into interaction_requests(id, tenant_id, session_id, run_id, principal_id, prompt)
       values ($1, $2, $3, $4, $5, 'old prompt')`,
      [randomUUID(), seed.tenantId, oldChat, oldRootRun, seed.principalId],
    );
    const connectorId = randomUUID();
    await db.query(
      `insert into private_connectors(id, tenant_id, name, enrollment_token_hash, enrollment_expires_at)
       values ($1, $2, 'connector', 'hash', now() + interval '1 day')`,
      [connectorId, seed.tenantId],
    );
    await db.query(
      `insert into private_connector_invocations(
         id, tenant_id, connector_id, capability, idempotency_key, request_expires_at, session_id, run_id
       ) values ($1, $2, $3, 'cap', 'key', now() + interval '1 hour', $4, $5)`,
      [randomUUID(), seed.tenantId, connectorId, oldChild, oldChildRun],
    );
    await db.query(
      `insert into knowledge_retrieval_logs(tenant_id, run_id, query) values ($1, $2, 'old query')`,
      [seed.tenantId, oldRootRun],
    );
    await db.query(
      `insert into knowledge_feedback(tenant_id, run_id, rating, comment) values ($1, $2, 1, 'old comment')`,
      [seed.tenantId, oldRootRun],
    );
    const draftId = randomUUID();
    await db.query(
      `insert into agent_drafts(id, tenant_id, agent_id, name, config, config_hash)
       values ($1, $2, $3, 'draft', '{}'::jsonb, 'hash')`,
      [draftId, seed.tenantId, seed.agentId],
    );
    await db.query(
      `insert into agent_draft_test_runs(
         id, tenant_id, draft_id, agent_id, config_hash, mode, run_id, session_id
       ) values ($1, $2, $3, $4, 'hash', 'fixture', $5, $6)`,
      [randomUUID(), seed.tenantId, draftId, seed.agentId, oldRootRun, oldChat],
    );

    const expected = {
      chats: 1,
      childSessions: 1,
      ownershipLinks: 2,
      transcripts: 2,
      checkpoints: 1,
      sessionMessages: 1,
      sessionStates: 1,
      chatRequests: 1,
      draftTestRuns: 1,
      runs: 2,
      runEvents: 2,
      engineRunEvents: 1,
      activityEvents: 2,
      approvalRequests: 1,
      approvalDecisions: 1,
      approvalSignoffs: 1,
      approvalDispatch: 1,
      outboxJobs: 1,
      runIdempotency: 1,
      frontendToolInvocations: 1,
      interactionRequests: 1,
      privateConnectorInvocations: 1,
      knowledgeRetrievalLogs: 1,
      knowledgeFeedback: 1,
    };

    const dryRun = await purgeDeletedChats(db, 30, { dryRun: true });
    expect(dryRun).toEqual(expected);
    expect(await db.one(`select 1 from sessions where session_id = $1`, [oldChat])).toBeDefined();
    expect(await db.one(`select 1 from run_events where run_id = $1`, [oldRootRun])).toBeDefined();

    const counts = await purgeDeletedChats(db, 30);
    expect(counts).toEqual(expected);

    for (const sessionId of [oldChat, oldChild]) {
      expect(await db.one(`select 1 from sessions where session_id = $1`, [sessionId])).toBeUndefined();
      expect(await db.one(`select 1 from session_transcript where session_id = $1`, [sessionId])).toBeUndefined();
    }
    for (const runId of [oldRootRun, oldChildRun]) {
      expect(await db.one(`select 1 from runs where id = $1`, [runId])).toBeUndefined();
      expect(await db.one(`select 1 from run_events where run_id = $1`, [runId])).toBeUndefined();
      expect(await db.one(`select 1 from activity_events where run_id = $1`, [runId])).toBeUndefined();
    }
    expect(await db.one(`select 1 from engine_run_events where run_id = $1`, [oldRootRun])).toBeUndefined();
    expect(await db.one(`select 1 from knowledge_retrieval_logs where run_id = $1`, [oldRootRun])).toBeUndefined();
    expect(await db.one(`select 1 from knowledge_feedback where run_id = $1`, [oldRootRun])).toBeUndefined();
    expect(await db.one(`select 1 from agent_draft_test_runs where session_id = $1`, [oldChat])).toBeUndefined();
    expect(await db.query(`select 1 from ownership_links where resource_id = any($1::text[])`, [[oldChat, oldChild]])).toHaveLength(0);
    expect(await db.one(`select 1 from approval_requests where run_id = $1`, [oldRootRun])).toBeUndefined();
    expect(await db.one(`select 1 from private_connector_invocations where session_id = $1`, [oldChild])).toBeUndefined();

    for (const sessionId of [recentDeleted, activeDeleted, pendingOutbox, pendingApproval, liveOld, legalDeleted]) {
      expect(await db.one(`select 1 from sessions where session_id = $1`, [sessionId])).toBeDefined();
    }
    for (const runId of [activeRun, outboxRun, approvalRun, recentRun, liveRun, legalRun]) {
      expect(await db.one(`select 1 from runs where id = $1`, [runId])).toBeDefined();
    }
    expect(await db.one(`select 1 from outbox_jobs where run_id = $1 and status = 'pending'`, [outboxRun])).toBeDefined();
    expect(await db.one(`select 1 from approval_requests where run_id = $1 and status = 'pending'`, [approvalRun])).toBeDefined();
    expect(await db.query(`select 1 from session_transcript where session_id = any($1::text[])`, [[recentDeleted, liveOld, legalDeleted]])).toHaveLength(3);
  });

  it("rejects non-positive retention windows", async () => {
    await expect(purgeDeletedChats(db, 0)).rejects.toThrow(/positive integer/);
    await expect(purgeDeletedChats(db, 1.5)).rejects.toThrow(/positive integer/);
  });
});
