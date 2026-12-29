import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import {
  COMPACTION_SUMMARY_VERSION,
  type CompactionRecord,
  type JsonValue,
  type Message,
  type ToolApprovalDecision,
} from "@kasitek/runtime";
import type { Database } from "../../db/src/db.js";
import type { RunActivitySummary } from "./run-activity.js";

export interface SessionRow {
  session_id: string;
  tenant_id: string;
  kind: "root" | "child" | "fork";
  visibility: "user" | "internal";
  parent_session_id: string | null;
  root_session_id: string | null;
  fork_session_id: string | null;
  fork_boundary_sequence: string | number | null;
  deployment_id: string | null;
  active_agent_id: string | null;
  parent_agent_id: string | null;
  model: string | null;
  reasoning_effort: string | null;
  title: string | null;
  head_sequence: string | number;
  compaction_sequence: string | number;
  compaction: CompactionRecord | null;
  loaded_tools: string[] | null;
  approval_decisions: Record<string, ToolApprovalDecision> | null;
  descriptor: Record<string, unknown>;
  memory_subject_type: string | null;
  memory_subject_id: string | null;
  memory_temporary: boolean;
  project_id: string | null;
  environment_id: string | null;
  mode: "live" | "draft";
  owner_principal_id: string | null;
  owner_kind: string | null;
  origin: string;
  title_manual: boolean;
  auto_title_at: Date | null;
  archived_at: Date | null;
  deleted_at: Date | null;
  revision: number;
  last_activity_at: Date | null;
  draft_id: string | null;
  draft_revision: number | null;
  draft_config_hash: string | null;
  model_connection_id: string | null;
  deployment_pinned: boolean;
  deployment_pinned_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ContextCheckpointRow {
  id: string;
  session_id: string;
  run_id: string | null;
  version: number;
  summary: string;
  summary_version: number;
  strategy: string;
  source_hash: string;
  covers_from_message_id: string | null;
  covers_through_message_id: string | null;
  keep_from_message_id: string | null;
  summary_tokens: number | null;
  created_at: Date;
}

export interface SessionMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  sequence: number;
  createdAt: string;
  metadata?: Record<string, unknown>;
  runId?: string | null;
  deploymentId?: string | null;
  version?: number | null;
  versionSource?: "pinned" | "active" | "draft" | null;
  /** Compact per-run summary batched with the chat transcript page. */
  activitySummary?: RunActivitySummary;
}

export interface SessionRunContext {
  messages: Message[];
  compaction?: CompactionRecord;
  loadedTools: string[];
  approvalDecisions: Record<string, ToolApprovalDecision>;
  headSequence: number;
  omittedBeforeSequence?: number;
  omittedMessages?: number;
  session: SessionRow;
}

export interface CreateRootSessionInput {
  sessionId?: string;
  deploymentId: string | null;
  activeAgentId: string;
  parentAgentId?: string;
  model?: string | null;
  modelConnectionId?: string | null;
  reasoningEffort?: string | null;
  title?: string | null;
  titleManual?: boolean;
  projectId?: string | null;
  environmentId?: string | null;
  memorySubject?: { type: string; id: string } | null;
  memoryTemporary?: boolean;
  mode?: "live" | "draft";
  ownerPrincipalId?: string | null;
  ownerKind?: string | null;
  origin?: string;
  draftId?: string | null;
  draftRevision?: number | null;
  draftConfigHash?: string | null;
  deploymentPinned?: boolean;
}

const TOOL_OUTPUT_CAP_BYTES = 32 * 1024;

function numberValue(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  return typeof value === "number" ? value : Number(value);
}

function isFinalAssistant(message: Message): boolean {
  return message.role === "assistant" && !(message.toolCalls?.length);
}

function cappedContent(content: JsonValue): JsonValue {
  const text = typeof content === "string" ? content : JSON.stringify(content);
  if (
    content &&
    typeof content === "object" &&
    !Array.isArray(content) &&
    (content as { truncated?: unknown }).truncated === true
  ) {
    const object = content as Record<string, JsonValue>;
    if (typeof object.sha256 === "string") return content;
    return {
      ...object,
      sha256: createHash("sha256").update(text).digest("hex"),
    };
  }
  if (Buffer.byteLength(text, "utf8") <= TOOL_OUTPUT_CAP_BYTES) return content;
  const preview = text.slice(0, TOOL_OUTPUT_CAP_BYTES);
  return {
    truncated: true,
    preview,
    originalLength: text.length,
    sha256: createHash("sha256").update(text).digest("hex"),
    note: "Tool output exceeded 32 KB and was truncated for the session transcript.",
  };
}

export class PgSessionTranscriptStore {
  constructor(
    private readonly db: Database,
    private readonly tenantId: string,
  ) {}

  async createRootSession(input: CreateRootSessionInput): Promise<SessionRow> {
    const sessionId = input.sessionId ?? randomUUID();
    const row = await this.db.one<SessionRow>(
      `insert into sessions(
         session_id, tenant_id, kind, visibility, root_session_id, deployment_id,
         active_agent_id, parent_agent_id, model, reasoning_effort, title, descriptor, created_at, updated_at,
         project_id, environment_id, memory_subject_type, memory_subject_id, memory_temporary,
         mode, owner_principal_id, owner_kind, origin, title_manual, archived_at, revision,
         last_activity_at, draft_id, draft_revision, draft_config_hash, model_connection_id,
         deployment_pinned, deployment_pinned_at
       ) values (
         $1, $2, 'root', 'user', $1, $3, $4, $5, $6, $7, $8,
         jsonb_build_object(
           'sessionId', $1::text,
           'agentId', $4::text,
           'status', 'idle',
           'createdAtMs', (extract(epoch from now()) * 1000)::bigint,
           'updatedAtMs', (extract(epoch from now()) * 1000)::bigint
         ),
         now(), now(), $9, $10, $11, $12, $13,
         $14, $15, $16, $17, $18, null, 1,
         now(), $19, $20, $21, $22,
         $23, case when $23 then now() else null end
       )
       on conflict (session_id) do update set
         kind = 'root', visibility = 'user', root_session_id = excluded.root_session_id,
         deployment_id = excluded.deployment_id, active_agent_id = excluded.active_agent_id,
         parent_agent_id = excluded.parent_agent_id,
         model = coalesce(excluded.model, sessions.model),
         reasoning_effort = coalesce(excluded.reasoning_effort, sessions.reasoning_effort),
         title = coalesce(excluded.title, sessions.title),
         project_id = coalesce(excluded.project_id, sessions.project_id),
         environment_id = coalesce(excluded.environment_id, sessions.environment_id),
         memory_subject_type = coalesce(excluded.memory_subject_type, sessions.memory_subject_type),
         memory_subject_id = coalesce(excluded.memory_subject_id, sessions.memory_subject_id),
         memory_temporary = excluded.memory_temporary,
         mode = excluded.mode,
         owner_principal_id = coalesce(excluded.owner_principal_id, sessions.owner_principal_id),
         owner_kind = coalesce(excluded.owner_kind, sessions.owner_kind),
         origin = excluded.origin,
         title_manual = excluded.title_manual,
         draft_id = coalesce(excluded.draft_id, sessions.draft_id),
         draft_revision = coalesce(excluded.draft_revision, sessions.draft_revision),
         draft_config_hash = coalesce(excluded.draft_config_hash, sessions.draft_config_hash),
         model_connection_id = coalesce(excluded.model_connection_id, sessions.model_connection_id),
         deleted_at = null,
         archived_at = null,
         last_activity_at = now(),
         updated_at = now()
       returning *`,
      [
        sessionId,
        this.tenantId,
        input.deploymentId ?? null,
        input.activeAgentId,
        input.parentAgentId ?? null,
        input.model ?? null,
        input.reasoningEffort ?? null,
        input.title ?? null,
        input.projectId ?? null,
        input.environmentId ?? null,
        input.memorySubject?.type ?? null,
        input.memorySubject?.id ?? null,
        input.memoryTemporary === true,
        input.mode ?? "live",
        input.ownerPrincipalId ?? null,
        input.ownerKind ?? null,
        input.origin ?? "api",
        input.titleManual === true,
        input.draftId ?? null,
        input.draftRevision ?? null,
        input.draftConfigHash ?? null,
        input.modelConnectionId ?? null,
        input.deploymentPinned === true,
      ],
    );
    return row!;
  }

  async getSession(sessionId: string): Promise<SessionRow | undefined> {
    return this.db.one<SessionRow>(
      `select * from sessions where session_id = $1 and tenant_id = $2`,
      [sessionId, this.tenantId],
    );
  }

  async listRootSessions(limit = 100): Promise<SessionRow[]> {
    return this.db.query<SessionRow>(
      `select * from sessions
       where tenant_id = $1 and visibility = 'user' and kind = 'root'
       order by updated_at desc limit $2`,
      [this.tenantId, limit],
    );
  }

  async getSessionTree(sessionId: string): Promise<SessionRow[]> {
    return this.db.query<SessionRow>(
      `select * from sessions
       where tenant_id = $1
         and (session_id = $2 or root_session_id = $2 or parent_session_id = $2)
       order by created_at asc`,
      [this.tenantId, sessionId],
    );
  }

  async updateSession(
    sessionId: string,
    patch: {
      model?: string | null;
      modelConnectionId?: string | null;
      reasoningEffort?: string | null;
      title?: string | null;
      titleManual?: boolean;
      activeAgentId?: string | null;
      archivedAt?: Date | null;
      draftId?: string | null;
      draftRevision?: number | null;
      draftConfigHash?: string | null;
    },
  ): Promise<SessionRow | undefined> {
    return this.db.one<SessionRow>(
      `update sessions set
         model = case when $3::boolean then $4 else model end,
         model_connection_id = case when $5::boolean then $6 else model_connection_id end,
         reasoning_effort = case when $21::boolean then $22 else reasoning_effort end,
         title = case when $7::boolean then $8 else title end,
         title_manual = case when $9::boolean then $10 else title_manual end,
         active_agent_id = coalesce($11, active_agent_id),
         archived_at = case when $12::boolean then $13 else archived_at end,
         draft_id = case when $14::boolean then $15 else draft_id end,
         draft_revision = case when $16::boolean then $17 else draft_revision end,
         draft_config_hash = case when $18::boolean then $19 else draft_config_hash end,
         revision = revision + 1,
         updated_at = now()
       where session_id = $1 and tenant_id = $2 and deleted_at is null
       returning *`,
      [
        sessionId,
        this.tenantId,
        patch.model !== undefined,
        patch.model ?? null,
        patch.modelConnectionId !== undefined,
        patch.modelConnectionId ?? null,
        patch.title !== undefined,
        patch.title ?? null,
        patch.titleManual !== undefined,
        patch.titleManual ?? false,
        patch.activeAgentId ?? null,
        patch.archivedAt !== undefined,
        patch.archivedAt ?? null,
        patch.draftId !== undefined,
        patch.draftId ?? null,
        patch.draftRevision !== undefined,
        patch.draftRevision ?? null,
        patch.draftConfigHash !== undefined,
        patch.draftConfigHash ?? null,
        patch.reasoningEffort !== undefined,
        patch.reasoningEffort ?? null,
      ],
    );
  }

  async appendUserPrompt(
    client: PoolClient,
    params: {
      sessionId: string;
      runId: string;
      messageId: string;
      content: string;
      agentId?: string;
      /** Hidden prompts stay in context but are not part of the visible transcript. */
      uiVisible?: boolean;
    },
  ): Promise<{ sequence: number }> {
    const head = await client.query<{ head_sequence: string }>(
      `update sessions set head_sequence = head_sequence + 1, updated_at = now(),
         last_activity_at = now()
       where session_id = $1 and tenant_id = $2 and deleted_at is null
       returning head_sequence`,
      [params.sessionId, this.tenantId],
    );
    if (!head.rows[0]) throw new Error(`Unknown session ${params.sessionId}`);
    const sequence = numberValue(head.rows[0].head_sequence);
    await client.query(
      `insert into session_transcript(
         session_id, sequence, message_id, run_id, agent_id, role, payload,
         ui_visible, include_in_context
       ) values ($1, $2, $3, $4, $5, 'user', $6::jsonb, $7, true)
       on conflict (session_id, message_id) do nothing`,
      [
        params.sessionId,
        sequence,
        params.messageId,
        params.runId,
        params.agentId ?? null,
        JSON.stringify({ id: params.messageId, role: "user", content: params.content }),
        params.uiVisible !== false,
      ],
    );
    return { sequence };
  }

  async latestCheckpoint(sessionId: string): Promise<ContextCheckpointRow | undefined> {
    return this.db.one<ContextCheckpointRow>(
      `select * from session_checkpoints
       where tenant_id = $1 and session_id = $2
       order by created_at desc limit 1`,
      [this.tenantId, sessionId],
    );
  }

  async saveCheckpointRecord(
    client: PoolClient,
    params: {
      sessionId: string;
      runId: string;
      compaction: CompactionRecord;
      boundarySequence: number;
      keepFromMessageId?: string;
    },
  ): Promise<ContextCheckpointRow> {
    const row = await client.query<ContextCheckpointRow>(
      `insert into session_checkpoints(
         id, tenant_id, session_id, run_id, version, summary, summary_version,
         strategy, source_hash, covers_from_message_id, covers_through_message_id,
         keep_from_message_id, summary_tokens
       ) values ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, $10, $11, $12)
       on conflict (session_id, source_hash) do update set
         summary = excluded.summary,
         summary_version = excluded.summary_version,
         strategy = excluded.strategy,
         covers_from_message_id = excluded.covers_from_message_id,
         covers_through_message_id = excluded.covers_through_message_id,
         keep_from_message_id = excluded.keep_from_message_id,
         summary_tokens = excluded.summary_tokens
       returning *`,
      [
        randomUUID(),
        this.tenantId,
        params.sessionId,
        params.runId,
        params.compaction.summary,
        params.compaction.summaryVersion ?? COMPACTION_SUMMARY_VERSION,
        params.compaction.strategy === "custom" ? "llm" : "deterministic",
        params.compaction.sourceHash,
        params.compaction.fromMessageId,
        params.compaction.toMessageId,
        params.keepFromMessageId ?? null,
        params.compaction.tokens,
      ],
    );
    return row.rows[0]!;
  }

  private checkpointRecord(row: ContextCheckpointRow): CompactionRecord | undefined {
    if (row.summary_version < COMPACTION_SUMMARY_VERSION) return undefined;
    return {
      summary: row.summary,
      fromMessageId: row.covers_from_message_id ?? "unknown",
      toMessageId: row.covers_through_message_id ?? "unknown",
      sourceHash: row.source_hash,
      tokens: row.summary_tokens ?? 0,
      strategy: row.strategy === "llm" ? "custom" : "deterministic",
      createdAtTurn: 0,
      summaryVersion: row.summary_version,
    };
  }

  async loadContext(
    sessionId: string,
    upToSequence: number,
    options: { activeAgentId?: string; contextMode?: "filtered" | "full" } = {},
  ): Promise<SessionRunContext> {
    const session = await this.getSession(sessionId);
    if (!session) throw new Error(`Unknown session ${sessionId}`);
    const storedCompactionSequence = numberValue(session.compaction_sequence);
    const checkpoint = await this.latestCheckpoint(sessionId).catch(() => undefined);
    const checkpointCompaction = checkpoint
      ? this.checkpointRecord(checkpoint)
      : undefined;
    const compaction =
      checkpointCompaction ??
      (session.compaction &&
      session.compaction.summaryVersion === COMPACTION_SUMMARY_VERSION
        ? session.compaction
        : undefined);

    // Resolve the compaction boundary from its durable message id. The stored
    // sequence is a cache and must never be trusted on its own: a bad value
    // silently drops transcript rows without putting them in a summary.
    let after = 0;
    if (compaction) {
      const boundary = await this.db.one<{ sequence: string | number }>(
        `select sequence from session_transcript
         where session_id = $1 and message_id = $2 limit 1`,
        [sessionId, compaction.toMessageId],
      );
      if (boundary) {
        const boundarySequence = numberValue(boundary.sequence);
        if (boundarySequence <= upToSequence) after = boundarySequence;
      }
    }
    if (after > numberValue(session.head_sequence)) after = 0;

    // A legacy summary may end in the middle of an unpaired user request.
    // Refuse to replay it; keep the full transcript and let the runtime build a
    // new, safely framed summary.
    if (session.compaction && !compaction) {
      await this.db.query(
        `update sessions set compaction = null, compaction_sequence = 0
         where session_id = $1 and tenant_id = $2`,
        [sessionId, this.tenantId],
      );
    } else if (after !== storedCompactionSequence) {
      await this.db.query(
        `update sessions set compaction_sequence = $2
         where session_id = $1 and tenant_id = $3`,
        [sessionId, after, this.tenantId],
      );
    }

    const rows = await this.db.query<{
      sequence: string;
      agent_id: string | null;
      payload: Message;
    }>(
      `select sequence, agent_id, payload from session_transcript
       where session_id = $1 and include_in_context = true
         and sequence > $2 and sequence <= $3
       order by sequence asc`,
      [sessionId, after, upToSequence],
    );
    const omitted = await this.db.one<{ count: number }>(
      `select count(*)::int as count from session_transcript
       where session_id = $1 and ui_visible = true
         and (sequence <= $2 or include_in_context = false)`,
      [sessionId, after],
    );
    let messages = rows.map((row) => structuredClone(row.payload));
    if (
      options.activeAgentId &&
      options.contextMode !== "full" &&
      rows.some((row) => row.agent_id && row.agent_id !== options.activeAgentId)
    ) {
      const filtered: Message[] = [];
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index]!;
        const message = messages[index]!;
        if (row.agent_id && row.agent_id !== options.activeAgentId) {
          if (message.role === "tool") continue;
          if (message.role === "assistant") {
            if (!isFinalAssistant(message)) continue;
          }
        }
        filtered.push(message);
      }
      filtered.push({
        role: "system",
        content: `[Session handed off to ${options.activeAgentId}]`,
      });
      messages = filtered;
    }
    return {
      session,
      messages,
      ...(after > 0 ? { omittedBeforeSequence: after } : {}),
      ...(Number(omitted?.count ?? 0) > 0 ? { omittedMessages: Number(omitted!.count) } : {}),
      ...(compaction ? { compaction } : {}),
      loadedTools: Array.isArray(session.loaded_tools) ? session.loaded_tools : [],
      approvalDecisions:
        session.approval_decisions && typeof session.approval_decisions === "object"
          ? session.approval_decisions
          : {},
      headSequence: numberValue(session.head_sequence),
    };
  }

  async listUiMessages(
    sessionId: string,
    options: { limit?: number; before?: number; after?: number } = {},
  ): Promise<SessionMessage[]> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const rows = await this.db.query<{
      sequence: string | number;
      payload: Message;
      created_at: Date;
      metadata: Record<string, unknown>;
      run_id: string | null;
      run_deployment_id: string | null;
      run_agent_version: number | null;
      run_version_source: "pinned" | "active" | "draft" | null;
    }>(
      `select t.sequence, t.payload, t.created_at, t.metadata, t.run_id,
              r.deployment_id as run_deployment_id,
              r.agent_version as run_agent_version,
              r.version_source as run_version_source
       from session_transcript t
       left join runs r on r.id = t.run_id
       where t.session_id = $1 and t.ui_visible = true
         and ($2::bigint is null or t.sequence < $2)
         and ($4::bigint is null or t.sequence > $4)
       order by t.sequence desc limit $3`,
      [sessionId, options.before ?? null, limit, options.after ?? null],
    );
    return rows
      .reverse()
      .map((row) => ({
        id: row.payload.id ?? "",
        role: row.payload.role === "assistant" ? "assistant" : "user",
        content:
          typeof row.payload.content === "string"
            ? row.payload.content
            : JSON.stringify(row.payload.content),
        sequence: numberValue(row.sequence),
        createdAt: row.created_at.toISOString(),
        metadata: row.metadata,
        runId: row.run_id ?? null,
        deploymentId: row.run_deployment_id ?? null,
        version: row.run_agent_version === null || row.run_agent_version === undefined
          ? null
          : Number(row.run_agent_version),
        versionSource: row.run_version_source ?? null,
      }));
  }

  async commitMessages(
    client: PoolClient,
    params: {
      sessionId: string;
      runId: string;
      agentId: string;
      messages: readonly Message[];
      existingMessageIds?: ReadonlySet<string>;
      finalAssistantMetadata?: Record<string, unknown>;
    },
  ): Promise<{ headSequence: number; finalAssistantSequence?: number }> {
    const head = await client.query<{ head_sequence: string }>(
      `select head_sequence from sessions where session_id = $1 and tenant_id = $2 for update`,
      [params.sessionId, this.tenantId],
    );
    if (!head.rows[0]) throw new Error(`Unknown session ${params.sessionId}`);
    let sequence = numberValue(head.rows[0].head_sequence);
    let finalAssistantSequence: number | undefined;
    let finalAssistantIndex = -1;
    for (let index = 0; index < params.messages.length; index += 1) {
      const message = params.messages[index]!;
      if (message.role === "assistant" && !message.toolCalls?.length && String(message.content ?? "").trim()) {
        finalAssistantIndex = index;
      }
    }

    for (const [index, message] of params.messages.entries()) {
      const messageId = message.id ?? randomUUID();
      if (params.existingMessageIds?.has(messageId)) continue;
      const existing = await client.query<{ sequence: string }>(
        `select sequence from session_transcript
         where session_id = $1 and message_id = $2 limit 1`,
        [params.sessionId, messageId],
      );
      if (existing.rows[0]) continue;
      sequence += 1;
      const payload =
        message.role === "tool"
          ? { ...message, content: cappedContent(message.content) }
          : message;
      const uiVisible = message.role === "user" || isFinalAssistant(message);
      await client.query(
        `insert into session_transcript(
           session_id, sequence, message_id, run_id, agent_id, role, payload,
           ui_visible, include_in_context, metadata
         ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, true, $9::jsonb)
         on conflict (session_id, message_id) do nothing`,
        [
          params.sessionId,
          sequence,
          messageId,
          params.runId,
          params.agentId,
          message.role,
          JSON.stringify(payload),
          uiVisible,
          JSON.stringify(index === finalAssistantIndex ? params.finalAssistantMetadata ?? {} : {}),
        ],
      );
      if (uiVisible && message.role === "assistant") finalAssistantSequence = sequence;
    }

    await client.query(
      `update sessions set head_sequence = $2, updated_at = now(),
         last_activity_at = now()
       where session_id = $1 and tenant_id = $3`,
      [params.sessionId, sequence, this.tenantId],
    );
    return {
      headSequence: sequence,
      ...(finalAssistantSequence !== undefined ? { finalAssistantSequence } : {}),
    };
  }

  /**
   * Translate a runtime compaction boundary into a durable transcript
   * sequence. The runtime may name a synthetic message (a summary or an
   * enrichment) that never reached the transcript, so walk backwards to the
   * last durable message that the new summary actually covers.
   */
  async resolveCompactionBoundary(
    client: PoolClient,
    sessionId: string,
    params: {
      toMessageId: string;
      messages: readonly Message[];
      previous?: CompactionRecord;
    },
  ): Promise<number | undefined> {
    const ids = new Set<string>();
    for (const message of params.messages) {
      if (message.id) ids.add(message.id);
    }
    if (params.toMessageId) ids.add(params.toMessageId);
    if (params.previous?.toMessageId) ids.add(params.previous.toMessageId);
    if (ids.size === 0) return undefined;

    const rows = await client.query<{ message_id: string; sequence: string }>(
      `select message_id, sequence from session_transcript
       where session_id = $1 and message_id = any($2::text[])`,
      [sessionId, [...ids]],
    );
    const sequences = new Map(
      rows.rows.map((row) => [row.message_id, numberValue(row.sequence)]),
    );
    const previousBoundary = params.previous?.toMessageId
      ? sequences.get(params.previous.toMessageId)
      : undefined;
    const floor = previousBoundary ?? 0;

    const exact = sequences.get(params.toMessageId);
    if (exact !== undefined) {
      return exact >= floor ? exact : undefined;
    }

    const boundaryIndex = params.messages.findIndex(
      (message) => message.id === params.toMessageId,
    );
    if (boundaryIndex >= 0) {
      for (let index = boundaryIndex; index >= 0; index -= 1) {
        const id = params.messages[index]?.id;
        const sequence = id ? sequences.get(id) : undefined;
        if (sequence !== undefined) {
          return sequence >= floor ? sequence : undefined;
        }
      }
    }

    // The boundary was a synthetic summary with no newer durable message.
    // Keeping the previous boundary is correct because nothing new was evicted.
    return previousBoundary;
  }

  async saveCheckpoint(
    client: PoolClient,
    sessionId: string,
    checkpoint: {
      compaction?: CompactionRecord;
      compactionSequence?: number;
      loadedTools?: readonly string[];
      approvalDecisions?: Readonly<Record<string, ToolApprovalDecision>>;
      activeAgentId?: string | null;
    },
  ): Promise<void> {
    await client.query(
      `update sessions set
         compaction = coalesce($3::jsonb, compaction),
         compaction_sequence = coalesce($4, compaction_sequence),
         loaded_tools = coalesce($5::jsonb, loaded_tools),
         approval_decisions = coalesce($6::jsonb, approval_decisions),
         active_agent_id = coalesce($7, active_agent_id),
         updated_at = now()
       where session_id = $1 and tenant_id = $2`,
      [
        sessionId,
        this.tenantId,
        checkpoint.compaction ? JSON.stringify(checkpoint.compaction) : null,
        checkpoint.compactionSequence ?? null,
        checkpoint.loadedTools ? JSON.stringify([...checkpoint.loadedTools]) : null,
        checkpoint.approvalDecisions
          ? JSON.stringify(checkpoint.approvalDecisions)
          : null,
        checkpoint.activeAgentId ?? null,
      ],
    );
  }

  async excludeFailedTurn(
    client: PoolClient,
    sessionId: string,
    runId: string,
  ): Promise<void> {
    await client.query(
      `update session_transcript set include_in_context = false
       where session_id = $1 and run_id = $2`,
      [sessionId, runId],
    );
  }
}
