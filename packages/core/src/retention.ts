import type { PoolClient } from "pg";
import type { Database } from "../../db/src/db.js";

export interface ChatPurgeCounts {
  chats: number;
  childSessions: number;
  ownershipLinks: number;
  transcripts: number;
  checkpoints: number;
  sessionMessages: number;
  sessionStates: number;
  chatRequests: number;
  draftTestRuns: number;
  runs: number;
  runEvents: number;
  engineRunEvents: number;
  activityEvents: number;
  approvalRequests: number;
  approvalDecisions: number;
  approvalSignoffs: number;
  approvalDispatch: number;
  outboxJobs: number;
  runIdempotency: number;
  frontendToolInvocations: number;
  interactionRequests: number;
  privateConnectorInvocations: number;
  knowledgeRetrievalLogs: number;
  knowledgeFeedback: number;
}

class ChatPurgeDryRun extends Error {
  constructor(readonly counts: ChatPurgeCounts) {
    super("chat purge dry run");
  }
}

/**
 * Hard-purge chats soft-deleted longer than the purge window.
 *
 * Runs in one transaction. Tenants under legal hold are skipped, as are chats
 * that still have an active run, pending outbox job or pending approval
 * anywhere in their session tree. Deletes dependent transcript/message/event,
 * tool, interaction, connector, knowledge-log, approval and run rows before
 * the session rows; usage/cost records, evaluation evidence and audit logs are
 * intentionally retained under their separate retention policies.
 */
async function applyDeletedChatPurge(client: PoolClient, days: number): Promise<ChatPurgeCounts> {
  await client.query(
    `create temporary table purge_chat_sessions on commit drop as
     with recursive candidates as (
       select s.session_id, s.tenant_id, s.kind, s.session_id as purge_root_id
       from sessions s
       join tenants t on t.id = s.tenant_id
       where s.deleted_at is not null
         and s.deleted_at < now() - make_interval(days => $1)
         and s.kind in ('root', 'fork')
         and t.legal_hold = false
       union
       select child.session_id, child.tenant_id, child.kind, c.purge_root_id
       from sessions child
       join candidates c
         on c.session_id = child.parent_session_id
        and c.tenant_id = child.tenant_id
       where child.kind = 'child'
     ),
     blocked as (
       select distinct c.purge_root_id
       from candidates c
       join runs r
         on r.session_id = c.session_id
        and r.tenant_id = c.tenant_id
       where r.status in ('accepted', 'queued', 'running', 'waiting', 'retrying', 'paused')
          or exists (
            select 1 from outbox_jobs oj
            where oj.tenant_id = r.tenant_id
              and oj.run_id = r.id
              and oj.status in ('pending', 'running')
          )
          or exists (
            select 1 from approval_requests ar
            where ar.tenant_id = r.tenant_id
              and ar.run_id = r.id
              and ar.status = 'pending'
          )
     )
     select c.session_id, c.tenant_id, c.kind
     from candidates c
     where not exists (select 1 from blocked b where b.purge_root_id = c.purge_root_id)`,
    [days],
  );
  const selected = await client.query<{ chats: number; child_sessions: number }>(
    `select count(*) filter (where kind in ('root', 'fork'))::int as chats,
            count(*) filter (where kind = 'child')::int as child_sessions
     from purge_chat_sessions`,
  );
  const chats = Number(selected.rows[0]?.chats ?? 0);
  const childSessions = Number(selected.rows[0]?.child_sessions ?? 0);
  if (chats === 0 && childSessions === 0) {
    return {
      chats: 0,
      childSessions: 0,
      ownershipLinks: 0,
      transcripts: 0,
      checkpoints: 0,
      sessionMessages: 0,
      sessionStates: 0,
      chatRequests: 0,
      draftTestRuns: 0,
      runs: 0,
      runEvents: 0,
      engineRunEvents: 0,
      activityEvents: 0,
      approvalRequests: 0,
      approvalDecisions: 0,
      approvalSignoffs: 0,
      approvalDispatch: 0,
      outboxJobs: 0,
      runIdempotency: 0,
      frontendToolInvocations: 0,
      interactionRequests: 0,
      privateConnectorInvocations: 0,
      knowledgeRetrievalLogs: 0,
      knowledgeFeedback: 0,
    };
  }
  await client.query(
    `create temporary table purge_chat_runs on commit drop as
     select r.id, r.tenant_id
     from runs r
     join purge_chat_sessions ps
       on ps.session_id = r.session_id
      and ps.tenant_id = r.tenant_id`,
  );
  const del = async (sql: string): Promise<number> => {
    const result = await client.query(sql);
    return result.rowCount ?? 0;
  };
  const ownershipLinks = await del(
    `delete from ownership_links
     where resource_type = 'session'
       and resource_id in (select session_id from purge_chat_sessions)`,
  );
  const approvalSignoffs = await del(
    `delete from approval_signoffs x
     where exists (
       select 1
       from approval_requests ar
       join purge_chat_runs pr on pr.id = ar.run_id and pr.tenant_id = ar.tenant_id
       where ar.tenant_id = x.tenant_id and ar.id = x.request_id
     )`,
  );
  const approvalDecisions = await del(
    `delete from approval_decisions x
     where exists (
       select 1 from purge_chat_runs pr
       where pr.id = x.run_id and pr.tenant_id = x.tenant_id
     )`,
  );
  const approvalDispatch = await del(
    `delete from approval_dispatch x
     where exists (
       select 1 from purge_chat_runs pr
       where pr.id = x.run_id and pr.tenant_id = x.tenant_id
     )`,
  );
  const approvalRequests = await del(
    `delete from approval_requests x
     where x.session_id in (select session_id from purge_chat_sessions)
        or exists (
          select 1 from purge_chat_runs pr
          where pr.id = x.run_id and pr.tenant_id = x.tenant_id
        )`,
  );
  const outboxJobs = await del(
    `delete from outbox_jobs x
     where exists (
       select 1 from purge_chat_runs pr
       where pr.id = x.run_id and pr.tenant_id = x.tenant_id
     )`,
  );
  const runIdempotency = await del(
    `delete from run_idempotency x
     where exists (
       select 1 from purge_chat_runs pr
       where pr.id = x.run_id and pr.tenant_id = x.tenant_id
     )`,
  );
  const frontendToolInvocations = await del(
    `delete from frontend_tool_invocations x
     where x.session_id in (select session_id from purge_chat_sessions)
        or exists (
          select 1 from purge_chat_runs pr
          where pr.id = x.run_id and pr.tenant_id = x.tenant_id
        )`,
  );
  const interactionRequests = await del(
    `delete from interaction_requests x
     where x.session_id in (select session_id from purge_chat_sessions)
        or exists (
          select 1 from purge_chat_runs pr
          where pr.id = x.run_id and pr.tenant_id = x.tenant_id
        )`,
  );
  const privateConnectorInvocations = await del(
    `delete from private_connector_invocations x
     where x.session_id in (select session_id from purge_chat_sessions)
        or x.claimed_by_session_id in (select session_id from purge_chat_sessions)
        or exists (
          select 1 from purge_chat_runs pr
          where pr.id = x.run_id and pr.tenant_id = x.tenant_id
        )`,
  );
  const activityEvents = await del(
    `delete from activity_events x
     where x.session_id in (select session_id from purge_chat_sessions)
        or exists (
          select 1 from purge_chat_runs pr
          where (pr.id = x.run_id or pr.id = x.parent_run_id) and pr.tenant_id = x.tenant_id
        )`,
  );
  const knowledgeRetrievalLogs = await del(
    `delete from knowledge_retrieval_logs x
     where exists (
       select 1 from purge_chat_runs pr
       where pr.id = x.run_id and pr.tenant_id = x.tenant_id
     )`,
  );
  const knowledgeFeedback = await del(
    `delete from knowledge_feedback x
     where exists (
       select 1 from purge_chat_runs pr
       where pr.id = x.run_id and pr.tenant_id = x.tenant_id
     )`,
  );
  const runEvents = await del(
    `delete from run_events x
     where x.session_id in (select session_id from purge_chat_sessions)
        or exists (
          select 1 from purge_chat_runs pr
          where pr.id = x.run_id and pr.tenant_id = x.tenant_id
        )`,
  );
  const engineRunEvents = await del(
    `delete from engine_run_events x
     where exists (
       select 1 from purge_chat_runs pr
       where pr.id = x.run_id and pr.tenant_id = x.tenant_id
     )`,
  );
  const draftTestRuns = await del(
    `delete from agent_draft_test_runs x
     where x.session_id in (select session_id from purge_chat_sessions)
        or exists (
          select 1 from purge_chat_runs pr
          where pr.id = x.run_id and pr.tenant_id = x.tenant_id
        )`,
  );
  const chatRequests = await del(
    `delete from chat_requests where session_id in (select session_id from purge_chat_sessions)`,
  );
  const transcripts = await del(
    `delete from session_transcript where session_id in (select session_id from purge_chat_sessions)`,
  );
  const checkpoints = await del(
    `delete from session_checkpoints x
     where x.session_id in (select session_id from purge_chat_sessions)
        or exists (
          select 1 from purge_chat_runs pr
          where pr.id = x.run_id and pr.tenant_id = x.tenant_id
        )`,
  );
  const sessionMessages = await del(
    `delete from session_messages where session_id in (select session_id from purge_chat_sessions)`,
  );
  const sessionStates = await del(
    `delete from session_state where session_id in (select session_id from purge_chat_sessions)`,
  );
  const runs = await del(
    `delete from runs x
     where exists (
       select 1 from purge_chat_runs pr
       where pr.id = x.id and pr.tenant_id = x.tenant_id
     )`,
  );
  const deletedSessions = await del(
    `delete from sessions x
     where exists (
       select 1 from purge_chat_sessions ps
       where ps.session_id = x.session_id and ps.tenant_id = x.tenant_id
     )`,
  );
  if (deletedSessions !== chats + childSessions) {
    throw new Error(
      `chat purge deleted ${deletedSessions} sessions but expected ${chats + childSessions}`,
    );
  }
  return {
    chats,
    childSessions,
    ownershipLinks,
    transcripts,
    checkpoints,
    sessionMessages,
    sessionStates,
    chatRequests,
    draftTestRuns,
    runs,
    runEvents,
    engineRunEvents,
    activityEvents,
    approvalRequests,
    approvalDecisions,
    approvalSignoffs,
    approvalDispatch,
    outboxJobs,
    runIdempotency,
    frontendToolInvocations,
    interactionRequests,
    privateConnectorInvocations,
    knowledgeRetrievalLogs,
    knowledgeFeedback,
  };
}

export async function purgeDeletedChats(
  db: Database,
  days: number,
  options: { dryRun?: boolean } = {},
): Promise<ChatPurgeCounts> {
  if (!Number.isInteger(days) || days <= 0) {
    throw new Error("chat purge retention days must be a positive integer");
  }
  if (!options.dryRun) return db.tx((client) => applyDeletedChatPurge(client, days));
  let counts: ChatPurgeCounts | undefined;
  try {
    await db.tx(async (client) => {
      counts = await applyDeletedChatPurge(client, days);
      throw new ChatPurgeDryRun(counts);
    });
  } catch (error) {
    if (error instanceof ChatPurgeDryRun) return error.counts;
    throw error;
  }
  return counts!;
}

export interface RetentionCounts {
  messages: number;
  runEvents: number;
  approvals: number;
  outboxJobs: number;
  toolEffects: number;
  sessions: number;
  auditLog: number;
  rateLimits: number;
  runs: number;
  idempotency: number;
  webSearchCache: number;
  webFetchCache: number;
  webSearchUsage: number;
}

interface Queryable {
  query<T extends object>(text: string, values?: unknown[]): Promise<T[]>;
}

class RetentionDryRun extends Error {
  constructor(readonly counts: RetentionCounts) {
    super("retention dry run");
  }
}

/**
 * Tenant-scoped retention. Tenants with legal_hold are skipped for all
 * application-data deletions. Run/outbox deletion only targets terminal rows.
 * Runs are deleted last so dependent rows are counted before cascade.
 */
async function applyRetention(q: Queryable, days: number): Promise<RetentionCounts> {
  const interval = `${days} days`;
  const notHeld = `not exists (select 1 from tenants t where t.id = x.tenant_id and t.legal_hold)`;

  const messages = await q.query<{ message_id: string }>(
    `delete from session_transcript x
     where x.created_at < now() - $1::interval
       and not exists (
         select 1 from sessions s
         join tenants t on t.id = s.tenant_id
         where s.session_id = x.session_id and t.legal_hold
       )
     returning message_id`,
    [interval],
  );
  const runEvents = await q.query<{ id: string }>(
    `delete from run_events x
     where created_at < now() - $1::interval and ${notHeld}
     returning id`,
    [interval],
  );
  const approvals = await q.query<{ id: string }>(
    `delete from approval_requests x
     where created_at < now() - $1::interval
       and status in ('approved', 'denied', 'cancelled', 'expired')
       and ${notHeld}
     returning id`,
    [interval],
  );
  const outboxJobs = await q.query<{ id: string }>(
    `delete from outbox_jobs x
     where updated_at < now() - $1::interval
       and status in ('done', 'dead', 'failed', 'cancelled')
       and ${notHeld}
     returning id`,
    [interval],
  );
  const toolEffects = await q.query<{ tenant_id: string }>(
    `delete from tool_effects x
     where updated_at < now() - $1::interval
       and status in ('completed', 'failed')
       and ${notHeld}
     returning tenant_id`,
    [interval],
  );
  const webSearchCache = await q.query<{ cache_key: string }>(
    `delete from web_search_cache x
     where x.expires_at < now() and ${notHeld}
     returning cache_key`,
  );
  const webFetchCache = await q.query<{ url_hash: string }>(
    `delete from web_fetch_cache x
     where x.expires_at < now() and ${notHeld}
     returning url_hash`,
  );
  const webSearchUsage = await q.query<{ tenant_id: string }>(
    `delete from web_search_usage x
     where x.day < (now() - interval '90 days')::date and ${notHeld}
     returning tenant_id`,
  );
  const auditLog = await q.query<{ id: string }>(
    `delete from audit_log x
     where created_at < now() - $1::interval and ${notHeld}
     returning id`,
    [interval],
  );
  const rateLimits = await q.query<{ key: string }>(
    `delete from rate_limit_windows where window_start < now() - interval '1 hour' returning key`,
  );
  const idempotency = await q.query<{ run_id: string }>(
    `delete from run_idempotency x
     where created_at < now() - $1::interval and ${notHeld}
     returning run_id`,
    [interval],
  );
  const runs = await q.query<{ id: string }>(
    `delete from runs x
     where updated_at < now() - $1::interval
       and status in ('completed', 'failed', 'cancelled')
       and ${notHeld}
     returning id`,
    [interval],
  );
  // Runs cascade from sessions, so only purge sessions that no longer own any
  // run. Otherwise an old closed chat could delete a run inside its window.
  const sessions = await q.query<{ session_id: string }>(
    `delete from sessions x
     where x.updated_at < now() - $1::interval
       and x.descriptor->>'status' in ('closed', 'completed', 'failed', 'cancelled')
       and not exists (select 1 from runs r where r.session_id = x.session_id)
       and ${notHeld}
     returning session_id`,
    [interval],
  );
  return {
    messages: messages.length,
    runEvents: runEvents.length,
    approvals: approvals.length,
    outboxJobs: outboxJobs.length,
    toolEffects: toolEffects.length,
    sessions: sessions.length,
    auditLog: auditLog.length,
    rateLimits: rateLimits.length,
    runs: runs.length,
    idempotency: idempotency.length,
    webSearchCache: webSearchCache.length,
    webFetchCache: webFetchCache.length,
    webSearchUsage: webSearchUsage.length,
  };
}

export async function runRetention(
  db: Database,
  days = 30,
  options: { dryRun?: boolean } = {},
): Promise<RetentionCounts> {
  if (!options.dryRun) return applyRetention(db, days);
  let counts: RetentionCounts | undefined;
  try {
    await db.tx(async (client) => {
      counts = await applyRetention(
        {
          query: async <T extends object>(text: string, values?: unknown[]) =>
            (await client.query(text, values)).rows as T[],
        },
        days,
      );
      throw new RetentionDryRun(counts);
    });
  } catch (error) {
    if (error instanceof RetentionDryRun) return error.counts;
    throw error;
  }
  return counts!;
}

export async function retentionForTenant(
  db: Database,
  tenantId: string,
  before: Date,
): Promise<{ runs: number }> {
  return db.tx(async (tx) => {
    const rows = await tx.query<{ id: string }>(
      `select id from runs
       where tenant_id = $1
         and status in ('completed', 'failed', 'cancelled')
         and updated_at < $2`,
      [tenantId, before],
    );
    const ids = rows.rows.map((row) => row.id);
    if (ids.length === 0) return { runs: 0 };

    await tx.query(
      `delete from outbox_jobs where tenant_id = $1 and run_id = any($2::text[])`,
      [tenantId, ids],
    );
    await tx.query(
      `delete from approval_requests where tenant_id = $1 and run_id = any($2::text[])`,
      [tenantId, ids],
    );
    await tx.query(
      `delete from approval_decisions where tenant_id = $1 and run_id = any($2::text[])`,
      [tenantId, ids],
    );
    await tx.query(
      `delete from approval_dispatch where tenant_id = $1 and run_id = any($2::text[])`,
      [tenantId, ids],
    );
    await tx.query(
      `delete from engine_run_events where tenant_id = $1 and run_id = any($2::text[])`,
      [tenantId, ids],
    );
    await tx.query(
      `delete from run_events where tenant_id = $1 and run_id = any($2::text[])`,
      [tenantId, ids],
    );
    await tx.query(
      `delete from runs where tenant_id = $1 and id = any($2::text[])`,
      [tenantId, ids],
    );
    return { runs: ids.length };
  });
}
