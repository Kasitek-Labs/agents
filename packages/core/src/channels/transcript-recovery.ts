import type { Message, RunOutcome } from "@kasitek/runtime";
import type { Database } from "../../../db/src/db.js";
import type { RunRow } from "../../../contracts/src/types.js";
import {
  CHANNEL_EXECUTION_PRINCIPAL_PREFIX,
  isChannelExecutionPrincipalId,
} from "../chat.js";
import { PgSessionTranscriptStore } from "../session-transcript.js";

function collectWebSources(messages: readonly Message[]): Array<{ title?: string; url: string }> {
  const byUrl = new Map<string, { title?: string; url: string }>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    if (message.toolName !== "web_search" && message.toolName !== "web_fetch") continue;
    const content = message.content;
    if (!content || typeof content !== "object" || Array.isArray(content)) continue;
    const record = content as Record<string, unknown>;
    const sources = Array.isArray(record.sources) ? record.sources : [];
    for (const source of sources) {
      if (!source || typeof source !== "object" || Array.isArray(source)) continue;
      const row = source as Record<string, unknown>;
      const url = typeof row.url === "string" ? row.url : "";
      if (!url) continue;
      const title = typeof row.title === "string" ? row.title : undefined;
      if (!byUrl.has(url)) byUrl.set(url, { ...(title ? { title } : {}), url });
    }
    const results = Array.isArray(record.results) ? record.results : [];
    for (const result of results) {
      if (!result || typeof result !== "object" || Array.isArray(result)) continue;
      const row = result as Record<string, unknown>;
      const url = typeof row.url === "string" ? row.url : "";
      if (!url) continue;
      const title = typeof row.title === "string" ? row.title : undefined;
      if (!byUrl.has(url)) byUrl.set(url, { ...(title ? { title } : {}), url });
    }
  }
  return [...byUrl.values()].slice(0, 20);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Rehydrate the terminal runtime outcome from the public output and durable
 * state written by commitOutcome. Nothing here calls a model or a tool.
 */
export function reconstructPersistedRunOutcome(run: RunRow): RunOutcome | undefined {
  if (run.status !== "completed" && run.status !== "handoff") return undefined;
  const state = asRecord(run.state);
  if (!state || !Array.isArray(state.messages)) return undefined;
  const publicOutcome = asRecord(run.output) ?? {};
  const status = run.status === "completed" ? "Completed" : "Handoff";
  const outcome: Record<string, unknown> = {
    ...publicOutcome,
    status,
    runId:
      typeof publicOutcome.runId === "string" && publicOutcome.runId
        ? publicOutcome.runId
        : run.id,
    state,
  };
  if (status === "Completed") {
    if (typeof outcome.output !== "string") {
      outcome.output = typeof state.finalOutput === "string" ? state.finalOutput : "";
    }
    if (typeof outcome.finishReason !== "string") {
      outcome.finishReason =
        typeof state.finishReason === "string" ? state.finishReason : "stop";
    }
    if (!asRecord(outcome.counters)) {
      outcome.counters = asRecord(state.counters) ?? {};
    }
  }
  return outcome as unknown as RunOutcome;
}

export function channelRunNeedsTranscriptRecovery(run: RunRow): boolean {
  return (
    isChannelExecutionPrincipalId(run.principal_id) &&
    run.status === "completed" &&
    (run.committed_sequence === null || run.committed_sequence === undefined) &&
    Boolean(run.session_id) &&
    Boolean(run.output) &&
    Boolean(run.state)
  );
}

/**
 * Commit transcript messages and the committed_sequence marker atomically.
 * Shared by normal execution and crash recovery so both paths enforce the
 * same cancellation, deletion, claim-independent row-lock and idempotency
 * rules.
 */
export async function commitRunTranscript(
  db: Database,
  run: RunRow,
  store: PgSessionTranscriptStore,
  outcome: RunOutcome,
): Promise<boolean> {
  if (!run.session_id) return false;
  const session = await store.getSession(run.session_id);
  if (!session || session.deleted_at) return false;
  return db.tx(async (client) => {
    // Lock the run row and re-read its terminal status. A client cancel can
    // land between the outcome commit and this transaction; in that case the
    // completed transcript must never be written over the cancellation.
    const current = await client.query<{
      status: string;
      committed_sequence: string | number | null;
    }>(
      `select status, committed_sequence from runs where id = $1 for update`,
      [run.id],
    );
    const row = current.rows[0];
    if (!row) return false;
    const liveSession = await client.query<{ deleted_at: Date | null }>(
      `select deleted_at from sessions
       where session_id = $1 and tenant_id = $2 for update`,
      [run.session_id, run.tenant_id],
    );
    if (!liveSession.rows[0] || liveSession.rows[0].deleted_at) return false;
    const status = row.status;
    if (status === "cancelled" || status === "failed") {
      await store.excludeFailedTurn(client, run.session_id!, run.id);
      return false;
    }
    if (status !== "completed" && status !== "handoff") return false;
    if (outcome.status !== "Completed" && outcome.status !== "Handoff") return false;
    if (row.committed_sequence !== null && row.committed_sequence !== undefined) {
      return false;
    }

    const sources = collectWebSources(outcome.state.messages);
    const finishReason = outcome.status === "Completed" ? outcome.finishReason : undefined;
    // A provider length stop is persisted on the final assistant message so
    // clients can offer a manual continuation after reload. The metadata is
    // only consumed when that message has visible text and no pending tool
    // calls (see commitMessages), which keeps it to genuine resumable text.
    const finalAssistantMetadata = {
      ...(sources.length > 0 ? { sources } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(finishReason === "max_tokens" ? { truncated: true, resumable: true } : {}),
    };
    const committed = await store.commitMessages(client, {
      sessionId: run.session_id!,
      runId: run.id,
      agentId: run.agent_id,
      messages: outcome.state.messages,
      ...(Object.keys(finalAssistantMetadata).length > 0 ? { finalAssistantMetadata } : {}),
    });

    const previousCompaction = session.compaction ?? undefined;
    const nextCompaction = outcome.state.compaction;
    let compaction: typeof nextCompaction;
    let compactionSequence: number | undefined;
    if (nextCompaction && nextCompaction.sourceHash !== previousCompaction?.sourceHash) {
      const boundary = await store.resolveCompactionBoundary(
        client,
        run.session_id!,
        {
          toMessageId: nextCompaction.toMessageId,
          messages: outcome.state.messages,
          ...(previousCompaction ? { previous: previousCompaction } : {}),
        },
      );
      // A summary with no durable boundary cannot be replayed safely.
      if (boundary !== undefined && (boundary > 0 || previousCompaction)) {
        compaction = nextCompaction;
        compactionSequence = boundary;
      }
    } else if (previousCompaction) {
      // Repair a corrupt sequence cache even when the summary is unchanged.
      const boundary = await store.resolveCompactionBoundary(
        client,
        run.session_id!,
        {
          toMessageId: previousCompaction.toMessageId,
          messages: outcome.state.messages,
          previous: previousCompaction,
        },
      );
      if (
        boundary !== undefined &&
        boundary !== Number(session.compaction_sequence)
      ) {
        compactionSequence = boundary;
      }
    }

    await store.saveCheckpoint(client, run.session_id!, {
      ...(compaction ? { compaction, compactionSequence } : {}),
      ...(!compaction && compactionSequence !== undefined
        ? { compactionSequence }
        : {}),
      loadedTools: outcome.state.loadedTools ?? [],
      approvalDecisions: outcome.state.approvalDecisions ?? {},
      activeAgentId:
        outcome.status === "Handoff" ? outcome.toAgentId : run.agent_id,
    });
    if (compaction && compactionSequence !== undefined) {
      const keep = await client.query<{ message_id: string }>(
        `select message_id from session_transcript
         where session_id = $1 and sequence > $2
         order by sequence asc limit 1`,
        [run.session_id!, compactionSequence],
      );
      await store.saveCheckpointRecord(client, {
        sessionId: run.session_id!,
        runId: run.id,
        compaction,
        boundarySequence: compactionSequence,
        ...(keep.rows[0]?.message_id
          ? { keepFromMessageId: keep.rows[0].message_id }
          : {}),
      });
    }
    await client.query(
      `update runs set committed_sequence = $2 where id = $1`,
      [run.id, committed.headSequence],
    );
    return true;
  });
}

/** Recover one crashed channel run from its durable output and state. */
export async function recoverChannelRunTranscript(
  db: Database,
  run: RunRow,
): Promise<boolean> {
  if (!channelRunNeedsTranscriptRecovery(run)) return false;
  const outcome = reconstructPersistedRunOutcome(run);
  if (!outcome) return false;
  const store = new PgSessionTranscriptStore(db, run.tenant_id);
  return commitRunTranscript(db, run, store, outcome);
}

export async function recoverChannelRunTranscriptById(
  db: Database,
  runId: string,
): Promise<boolean> {
  const run = await db.one<RunRow>(`select * from runs where id = $1`, [runId]);
  if (!run) return false;
  return recoverChannelRunTranscript(db, run);
}

export interface RecoverPendingChannelTranscriptsOptions {
  limit?: number;
  onRecovered?: (run: RunRow) => Promise<void> | void;
}

/**
 * Periodic sweep for completed channel runs left without a transcript marker
 * by a crash between commitOutcome and commitTranscript. Idempotent and
 * strictly excludes cancelled/failed runs and deleted sessions.
 */
export async function recoverPendingChannelTranscripts(
  db: Database,
  options: RecoverPendingChannelTranscriptsOptions = {},
): Promise<number> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const rows = await db.query<RunRow>(
    `select r.*
     from runs r
     join sessions s
       on s.session_id = r.session_id and s.tenant_id = r.tenant_id
     where r.principal_id like $1
       and r.status = 'completed'
       and r.committed_sequence is null
       and r.output is not null
       and r.state is not null
       and s.deleted_at is null
     order by r.updated_at asc, r.id asc
     limit $2`,
    [`${CHANNEL_EXECUTION_PRINCIPAL_PREFIX}%`, limit],
  );
  let recovered = 0;
  for (const run of rows) {
    try {
      if (await recoverChannelRunTranscript(db, run)) {
        recovered += 1;
        try {
          await options.onRecovered?.(run);
        } catch {
          // Reply materialization is retried by the channel delivery tick.
        }
      }
    } catch {
      // A later retry or periodic pass can recover runs that failed transiently.
    }
  }
  return recovered;
}
