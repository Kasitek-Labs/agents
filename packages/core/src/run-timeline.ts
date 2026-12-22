import type { Database } from "../../db/src/db.js";
import { grantsSatisfy } from "./access.js";
import { redactSecrets } from "./security.js";
import { serializeToolEffect } from "./tool-effects.js";
import type { WorkflowDefinition, WorkflowStep } from "./workflows/contract.js";

/**
 * Redacted run timelines and controlled reconciliation (AGT-48).
 *
 * Joins agent runs/session trees (or a workflow run) with session messages,
 * run events, workflow waits/approvals, granted tools, tool-effect provider
 * receipts, failures, cost and timing. Tool outputs hidden from the console
 * (raw tool.completed results and ui_visible=false transcript rows) are
 * omitted from both the timeline API and redacted exports. Recovery actions
 * are computed from the caller's role/grants and are never offered as blind
 * retries for uncertain effects.
 */

export interface TimelineScope {
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  legacyDefault: boolean;
}

export interface TimelineViewer {
  principalId: string;
  role: "admin" | "user";
  grants: readonly string[];
}

const SCOPE_SQL = (alias: string, start: number): string => {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("tenant_id")} = $${start} and ((${col("project_id")} = $${start + 1} and ${col("environment_id")} = $${start + 2}) or ($${start + 3}::boolean and ${col("project_id")} is null and ${col("environment_id")} is null)))`;
};

const SENSITIVE_KEY =
  /(secret|password|passwd|api[_-]?key|authorization|cookie|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)/i;

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function redactTimelineValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return redactSecrets(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((entry) => redactTimelineValue(entry));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? "[REDACTED]" : redactTimelineValue(entry);
    }
    return out;
  }
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? (redactTimelineValue(value) as Record<string, unknown>) : {};
}

export interface TimelineEntry {
  id: string;
  group: string;
  kind: string;
  title: string;
  timestamp: string;
  summary?: string;
  data?: Record<string, unknown>;
}

function makeEntry(entry: Omit<TimelineEntry, "timestamp"> & { timestamp: string | null }): TimelineEntry {
  return {
    ...entry,
    timestamp: entry.timestamp ?? new Date(0).toISOString(),
  };
}

function safeEventData(type: string, raw: unknown): Record<string, unknown> {
  const data = asRecord(raw);
  if (type.startsWith("tool.")) {
    // Raw tool output is hidden from the console timeline; keep only safe
    // metadata such as error flags and tool identity.
    if ("result" in data) delete data.result;
    if ("output" in data) delete data.output;
    if (type === "tool.completed") data.toolOutputOmitted = true;
  }
  return data;
}

function sortedEntries(entries: TimelineEntry[]): TimelineEntry[] {
  return [...entries].sort((a, b) => {
    const ta = Date.parse(a.timestamp) || 0;
    const tb = Date.parse(b.timestamp) || 0;
    if (ta !== tb) return ta - tb;
    return a.id.localeCompare(b.id);
  });
}

function countersOf(output: unknown): {
  turns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
} {
  const rec = isRecord(output) ? output : {};
  const counters = isRecord(rec.counters) ? rec.counters : isRecord(rec.metrics) ? rec.metrics : {};
  const n = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  return {
    turns: n(counters.turns),
    toolCalls: n(counters.toolCalls),
    inputTokens: n(counters.inputTokens),
    outputTokens: n(counters.outputTokens),
    totalTokens: n(counters.totalTokens),
    costUsd: n(counters.costUsd),
  };
}

function recoveryPermissions(viewer: TimelineViewer): {
  canReconcile: boolean;
  canCancel: boolean;
} {
  const canReconcile = viewer.role === "admin" || grantsSatisfy(viewer.grants, ["tools:reconcile"]);
  const canCancel =
    viewer.role === "admin" ||
    grantsSatisfy(viewer.grants, ["runs:write"]) ||
    grantsSatisfy(viewer.grants, ["agents:write"]);
  return { canReconcile, canCancel };
}

function effectRecovery(status: string, reconciliationState: string | null, canReconcile: boolean) {
  const active = ["unknown", "failed"].includes(status);
  return {
    reconcile: canReconcile && active,
    confirmCompleted: canReconcile && status === "unknown",
    markFailed: canReconcile && status === "unknown",
    retry: canReconcile && status === "failed",
    note:
      status === "unknown"
        ? "Provider outcome is uncertain; reconcile the receipt before any retry."
        : status === "failed"
          ? reconciliationState === "resolved_retry"
            ? "Marked retryable by an operator; the next execution may retry with the same provider key."
            : "A definitive failure may be retried with the same provider key."
          : null,
  };
}

async function fetchToolEffectsForPrefixes(
  db: Database,
  tenantId: string,
  runIds: string[],
  viewer: TimelineViewer,
): Promise<{ effects: Array<Record<string, unknown>>; entries: TimelineEntry[]; failures: Array<Record<string, unknown>> }> {
  const effects: Array<Record<string, unknown>> = [];
  const entries: TimelineEntry[] = [];
  const failures: Array<Record<string, unknown>> = [];
  if (runIds.length === 0) return { effects, entries, failures };
  const params: unknown[] = [tenantId];
  const clauses = runIds.map((runId, index) => {
    params.push(`${runId}:%`);
    return `key like $${index + 2}`;
  });
  const rows = await db.query<Record<string, unknown>>(
    `select * from tool_effects
     where tenant_id = $1 and (${clauses.join(" or ")})
     order by updated_at asc limit 500`,
    params,
  );
  const perms = recoveryPermissions(viewer);
  for (const row of rows) {
    const serialized = serializeToolEffect(row as never) as unknown as Record<string, unknown>;
    const effect = redactTimelineValue(serialized) as Record<string, unknown>;
    const status = String(effect.status ?? row.status ?? "unknown");
    const reconciliationState =
      typeof effect.reconciliationState === "string" ? effect.reconciliationState : null;
    const recovery = effectRecovery(status, reconciliationState, perms.canReconcile);
    const withRecovery = { ...effect, recovery };
    effects.push(withRecovery);
    const group = `effect:${String(effect.scope ?? "")}:${String(effect.key ?? "")}`;
    const version = `${status}:${String(effect.attempts ?? 0)}:${String(effect.updatedAt ?? "")}`;
    entries.push(
      makeEntry({
        id: `${group}:${version}`,
        group,
        kind: "effect",
        title: `Tool effect ${String(effect.scope ?? "tool")} · ${status}`,
        timestamp: (effect.updatedAt as string) ?? (effect.createdAt as string) ?? null,
        summary:
          status === "unknown"
            ? "Uncertain provider outcome — reconciliation required before retry"
            : status === "failed"
              ? `Provider call failed after ${String(effect.attempts ?? 0)} attempt(s)`
              : `Provider effect ${status}`,
        data: withRecovery,
      }),
    );
    if (status === "unknown" || status === "failed") {
      const err = isRecord(effect.error) ? effect.error : {};
      failures.push({
        source: "tool_effect",
        code:
          status === "unknown"
            ? "EFFECT_RECONCILIATION_REQUIRED"
            : typeof err.code === "string"
              ? err.code
              : "TOOL_EFFECT_FAILED",
        message:
          typeof err.message === "string"
            ? err.message
            : status === "unknown"
              ? "tool effect outcome is unknown and requires reconciliation"
              : "tool effect failed",
        at: (effect.updatedAt as string) ?? null,
        effectKey: effect.key ?? null,
        scope: effect.scope ?? null,
        status,
      });
    }
  }
  return { effects, entries, failures };
}

async function fetchToolGrants(
  db: Database,
  scope: TimelineScope,
  names: string[],
): Promise<Array<Record<string, unknown>>> {
  if (names.length === 0) return [];
  const rows = await db.query<{ name: string; kind: string; config: Record<string, unknown> | null }>(
    `select distinct on (name) name, kind, config from tools
     where ${SCOPE_SQL("", 1)} and name = any($5::text[])
     order by name, created_at desc`,
    [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault, names],
  );
  return rows.map((row) => {
    const config = isRecord(row.config) ? row.config : {};
    return {
      name: row.name,
      kind: row.kind,
      source: typeof config.source === "string" ? config.source : row.kind,
      risk: typeof config.risk === "string" ? config.risk : null,
      requiredGrants: Array.isArray(config.requiredGrants) ? config.requiredGrants : [],
      requiresApproval:
        typeof config.requiresApproval === "boolean" ? config.requiresApproval : null,
      timeoutMs: typeof config.timeoutMs === "number" ? config.timeoutMs : null,
      retry: isRecord(config.retry) ? config.retry : null,
    };
  });
}

function withToolUsage(
  tools: Array<Record<string, unknown>>,
  effects: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const counts = new Map<string, number>();
  for (const effect of effects) {
    const scope = String(effect.scope ?? "");
    if (!scope) continue;
    counts.set(scope, (counts.get(scope) ?? 0) + 1);
  }
  const seen = new Set<string>();
  const result: Array<Record<string, unknown>> = [];
  for (const tool of tools) {
    const name = String(tool.name ?? "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    result.push({ ...tool, invoked: counts.has(name), effectCount: counts.get(name) ?? 0 });
  }
  for (const [name, count] of counts) {
    if (seen.has(name)) continue;
    result.push({ name, kind: "invoked", invoked: true, effectCount: count });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Agent run / session timelines
// ---------------------------------------------------------------------------

async function buildAgentTimeline(
  db: Database,
  scope: TimelineScope,
  viewer: TimelineViewer,
  target: { runId?: string; sessionId?: string },
): Promise<Record<string, unknown>> {
  let seedRun: Record<string, unknown> | undefined;
  let seedSessionId = target.sessionId ?? null;
  if (target.runId) {
    seedRun = await db.one<Record<string, unknown>>(
      `select * from runs where id = $1 and ${SCOPE_SQL("", 2)}`,
      [target.runId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
    );
    if (!seedRun) throw new TimelineNotFoundError("run not found");
    seedSessionId = typeof seedRun.session_id === "string" ? seedRun.session_id : null;
  }
  if (!seedSessionId) throw new TimelineNotFoundError("run has no session");
  const seedSession = await db.one<Record<string, unknown>>(
    `select * from sessions where session_id = $1 and ${SCOPE_SQL("", 2)}`,
    [seedSessionId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!seedSession) throw new TimelineNotFoundError("session not found");
  const rootSessionId =
    typeof seedSession.root_session_id === "string" && seedSession.root_session_id
      ? seedSession.root_session_id
      : seedSessionId;
  const sessions = await db.query<Record<string, unknown>>(
    `select * from sessions
     where ${SCOPE_SQL("", 1)}
       and (session_id = $5 or root_session_id = $5)
     order by created_at asc`,
    [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault, rootSessionId],
  );
  const sessionIds = [...new Set([rootSessionId, ...sessions.map((row) => String(row.session_id))])];
  const runs = await db.query<Record<string, unknown>>(
    `select * from runs
     where ${SCOPE_SQL("", 1)} and session_id = any($5::text[])
     order by created_at asc`,
    [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault, sessionIds],
  );
  if (seedRun && !runs.some((row) => row.id === seedRun!.id)) runs.push(seedRun);
  const runIds = [...new Set(runs.map((row) => String(row.id)))];
  const sessionSummary = sessions.map((row) => {
    const descriptor = isRecord(row.descriptor) ? row.descriptor : {};
    return {
      sessionId: row.session_id,
      kind: row.kind,
      visibility: row.visibility,
      parentSessionId: row.parent_session_id ?? null,
      rootSessionId: row.root_session_id ?? null,
      activeAgentId: row.active_agent_id ?? null,
      parentAgentId: row.parent_agent_id ?? null,
      model: row.model ?? null,
      title: row.title ?? null,
      status: typeof descriptor.status === "string" ? descriptor.status : null,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    };
  });

  const entries: TimelineEntry[] = [];
  const failures: Array<Record<string, unknown>> = [];
  const runsSummary: Array<Record<string, unknown>> = [];
  const totalCounters = {
    turns: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
  const toolNamesFromConfig = new Map<string, Record<string, unknown>>();
  for (const run of runs) {
    const output = isRecord(run.output) ? run.output : {};
    const counters = countersOf(output);
    totalCounters.turns += counters.turns;
    totalCounters.toolCalls += counters.toolCalls;
    totalCounters.inputTokens += counters.inputTokens;
    totalCounters.outputTokens += counters.outputTokens;
    totalCounters.totalTokens += counters.totalTokens;
    totalCounters.costUsd += counters.costUsd;
    const createdAt = iso(run.created_at);
    const updatedAt = iso(run.updated_at);
    const error = asRecord(run.error);
    const summary = {
      runId: run.id,
      parentRunId: run.parent_run_id ?? null,
      rootRunId: run.root_run_id ?? null,
      depth: Number(run.depth ?? 0),
      sessionId: run.session_id ?? null,
      agentId: run.agent_id ?? null,
      agentVersionId: run.agent_version_id ?? null,
      agentVersion: run.agent_version ?? null,
      deploymentId: run.deployment_id ?? null,
      versionSource: run.version_source ?? null,
      principalId: run.principal_id ?? null,
      status: run.status ?? null,
      finalOutput: typeof output.output === "string" ? redactSecrets(output.output) : null,
      finishReason: typeof output.finishReason === "string" ? output.finishReason : null,
      error: Object.keys(error).length > 0 ? error : null,
      costUsd: Number(counters.costUsd.toFixed(6)),
      counters,
      timing: {
        createdAt,
        updatedAt,
        durationMs:
          createdAt && updatedAt
            ? Math.max(0, Date.parse(updatedAt) - Date.parse(createdAt))
            : null,
      },
      pendingApprovalCount: Array.isArray(output.pendingApprovals)
        ? output.pendingApprovals.length
        : 0,
    };
    runsSummary.push(summary);
    entries.push(
      makeEntry({
        id: `run:${String(run.id)}:${String(run.status)}:${updatedAt ?? ""}`,
        group: `run:${String(run.id)}`,
        kind: "run",
        title: `Run ${String(run.status)} · ${String(run.agent_id ?? run.id)}`,
        timestamp: updatedAt ?? createdAt,
        summary:
          error && typeof error.message === "string"
            ? redactSecrets(error.message)
            : `cost $${Number(counters.costUsd).toFixed(4)} · ${counters.turns} turn(s) · ${counters.totalTokens} token(s)`,
        data: summary,
      }),
    );
    if (Object.keys(error).length > 0) {
      failures.push({
        source: "run",
        code: String(error.code ?? "RUN_FAILED"),
        message: typeof error.message === "string" ? redactSecrets(error.message) : "run failed",
        at: updatedAt,
        runId: run.id,
      });
    }
    // Agent version configuration grants (safe metadata only).
    const versionRow = await db.one<{ config: Record<string, unknown> | null }>(
      `select config from agent_versions where id = $1`,
      [run.agent_version_id],
    );
    if (versionRow && isRecord(versionRow.config)) {
      const configTools = Array.isArray(versionRow.config.tools) ? versionRow.config.tools : [];
      for (const rawTool of configTools) {
        if (!isRecord(rawTool) || typeof rawTool.name !== "string") continue;
        const config = rawTool;
        toolNamesFromConfig.set(rawTool.name, {
          name: rawTool.name,
          kind: typeof config.kind === "string" ? config.kind : "custom",
          source: typeof config.source === "string" ? config.source : config.kind ?? "custom",
          risk: typeof config.risk === "string" ? config.risk : null,
          requiredGrants: Array.isArray(config.requiredGrants) ? config.requiredGrants : [],
          requiresApproval:
            typeof config.requiresApproval === "boolean" ? config.requiresApproval : null,
          timeoutMs: typeof config.timeoutMs === "number" ? config.timeoutMs : null,
          retry: isRecord(config.retry) ? config.retry : null,
        });
      }
    }
  }

  // Loaded tools from sessions (safe names only).
  for (const session of sessions) {
    const loaded = Array.isArray(session.loaded_tools) ? session.loaded_tools : [];
    for (const name of loaded) {
      if (typeof name === "string" && !toolNamesFromConfig.has(name)) {
        toolNamesFromConfig.set(name, {
          name,
          kind: "catalog",
          source: "catalog",
          risk: null,
          requiredGrants: [],
          requiresApproval: null,
          timeoutMs: null,
          retry: null,
        });
      }
    }
  }

  // Run events (redacted; hidden tool output stripped).
  if (runIds.length > 0) {
    const events = await db.query<{
      id: string;
      run_id: string;
      session_id: string | null;
      type: string;
      data: unknown;
      created_at: Date;
    }>(
      `select id, run_id, session_id, type, data, created_at from run_events
       where tenant_id = $1 and run_id = any($2::text[]) and type <> 'text.delta'
       order by id asc limit 1000`,
      [scope.tenantId, runIds],
    );
    for (const event of events) {
      const data = safeEventData(event.type, event.data);
      const group = `run-event:${String(event.run_id)}:${String(event.id)}`;
      entries.push(
        makeEntry({
          id: group,
          group,
          kind: "run.event",
          title: event.type,
          timestamp: iso(event.created_at),
          summary:
            event.type === "tool.completed"
              ? `${String(data.toolName ?? "tool")} ${data.isError ? "failed" : "completed"} (output hidden)`
              : event.type === "run.failed"
                ? `${String(data.code ?? "RUN_FAILED")}: ${String(data.message ?? "")}`.trim()
                : event.type === "run.completed"
                  ? `Run completed (${String(data.finishReason ?? "stop")}); output redacted`
                  : event.type,
          data: { ...data, runId: event.run_id, sessionId: event.session_id ?? null },
        }),
      );
      if (
        event.type === "run.failed" ||
        event.type === "access.denied" ||
        event.type === "tool.denied" ||
        event.type === "tool.timed_out" ||
        (event.type === "tool.completed" && data.isError === true)
      ) {
        failures.push({
          source: "run_event",
          code: String(data.code ?? data.reasonCode ?? (data.isError ? "TOOL_FAILED" : event.type)),
          message:
            typeof data.message === "string"
              ? redactSecrets(data.message)
              : typeof data.reason === "string"
                ? redactSecrets(data.reason)
                : typeof data.reasonCode === "string"
                  ? data.reasonCode
                  : event.type,
          at: iso(event.created_at),
          runId: event.run_id,
          toolName: typeof data.toolName === "string" ? data.toolName : null,
        });
      }
    }

    // Visible transcript messages only. Hidden rows (tool output, internal
    // assistant turns) are never selected into the timeline/export.
    const messages = await db.query<{
      session_id: string;
      sequence: string | number;
      run_id: string | null;
      agent_id: string | null;
      role: string;
      payload: Record<string, unknown> | null;
      created_at: Date;
    }>(
      `select session_id, sequence, run_id, agent_id, role, payload, created_at
       from session_transcript
       where session_id = any($1::text[]) and ui_visible = true
       order by created_at asc, sequence asc limit 1000`,
      [sessionIds],
    );
    for (const message of messages) {
      const payload = isRecord(message.payload) ? message.payload : {};
      const content = redactTimelineValue(payload.content ?? null);
      const group = `message:${String(message.session_id)}:${String(message.sequence)}`;
      entries.push(
        makeEntry({
          id: group,
          group,
          kind: "message",
          title: `${message.role === "assistant" ? "Assistant" : "User"} message`,
          timestamp: iso(message.created_at),
          summary:
            typeof content === "string"
              ? content.slice(0, 180)
              : content === null
                ? ""
                : JSON.stringify(content).slice(0, 180),
          data: {
            sessionId: message.session_id,
            sequence: Number(message.sequence),
            runId: message.run_id,
            agentId: message.agent_id,
            role: message.role,
            content,
          },
        }),
      );
    }
  }

  const hiddenRows = await db.query<{ count: number }>(
    `select count(*)::int as count from session_transcript
     where session_id = any($1::text[]) and ui_visible = false`,
    [sessionIds],
  );
  const hiddenTranscriptEntries = Number(hiddenRows[0]?.count ?? 0);

  // Tool approvals for the runs in this session tree.
  const approvals: Array<Record<string, unknown>> = [];
  if (runIds.length > 0) {
    const approvalRows = await db.query<Record<string, unknown>>(
      `select ar.*,
              coalesce((
                select jsonb_agg(jsonb_build_object(
                  'approved', ad.approved,
                  'scope', ad.scope,
                  'reason', ad.reason,
                  'decidedBy', ad.decided_by,
                  'autoReviewed', ad.auto_reviewed,
                  'decidedAt', ad.decided_at
                ) order by ad.decided_at asc)
                from approval_decisions ad
                where ad.tenant_id = ar.tenant_id and ad.request_id = ar.request_id
              ), '[]'::jsonb) as decisions
       from approval_requests ar
       where ar.tenant_id = $1 and ar.run_id = any($2::text[])
       order by ar.created_at asc limit 200`,
      [scope.tenantId, runIds],
    );
    for (const row of approvalRows) {
      const serialized = {
        id: row.id,
        runId: row.run_id,
        requestId: row.request_id,
        callId: row.call_id,
        toolName: row.tool_name,
        displayName: row.display_name ?? null,
        source: row.source,
        risk: row.risk,
        status: row.status,
        reason: row.reason ? redactSecrets(String(row.reason)) : null,
        policyMode: row.policy_mode,
        arguments: asRecord(row.arguments),
        scopes: row.scopes ?? [],
        expiresAt: iso(row.expires_at),
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        decisions: Array.isArray(row.decisions)
          ? (redactTimelineValue(row.decisions) as unknown[])
          : [],
      };
      approvals.push(serialized);
      const group = `tool-approval:${String(row.id)}`;
      entries.push(
        makeEntry({
          id: `${group}:${String(row.status)}:${String(iso(row.updated_at) ?? "")}`,
          group,
          kind: "approval",
          title: `Tool approval ${String(row.tool_name)} · ${String(row.status)}`,
          timestamp: iso(row.created_at),
          summary: serialized.reason ?? undefined,
          data: serialized,
        }),
      );
    }
  }

  const effectData = await fetchToolEffectsForPrefixes(db, scope.tenantId, runIds, viewer);
  entries.push(...effectData.entries);
  failures.push(...effectData.failures);
  const grantedTools = withToolUsage(
    [...toolNamesFromConfig.values()],
    effectData.effects,
  );

  const primaryRun = seedRun
    ? runsSummary.find((entry) => entry.runId === seedRun!.id) ?? null
    : runsSummary[runsSummary.length - 1] ?? null;
  const createdAt = iso(runs[0]?.created_at ?? seedSession.created_at);
  const updatedAt = iso(
    runs.reduce<Date | null>((latest, row) => {
      const parsed = row.updated_at instanceof Date ? row.updated_at : new Date(String(row.updated_at));
      return !latest || parsed.getTime() > latest.getTime() ? parsed : latest;
    }, null) ?? seedSession.updated_at,
  );
  const perms = recoveryPermissions(viewer);
  const activeStatuses = ["queued", "running", "retrying", "waiting", "accepted"];
  const activeRun = seedRun && activeStatuses.includes(String(seedRun.status));
  return {
    kind: runs.length > 0 ? "agent" : "session",
    id: seedRun ? String(seedRun.id) : String(rootSessionId),
    requestId: seedRun ? String(seedRun.id) : String(rootSessionId),
    generatedAt: new Date().toISOString(),
    run: primaryRun,
    sessions: sessionSummary,
    runs: runsSummary,
    waits: [],
    approvals,
    effects: effectData.effects,
    grantedTools,
    failures,
    cost: {
      currency: "USD",
      totalUsd: Number(totalCounters.costUsd.toFixed(6)),
      tokens: {
        input: totalCounters.inputTokens,
        output: totalCounters.outputTokens,
        total: totalCounters.totalTokens,
      },
      turns: totalCounters.turns,
      toolCalls: totalCounters.toolCalls,
    },
    timing: {
      createdAt,
      updatedAt,
      completedAt: activeRun ? null : updatedAt,
      durationMs:
        createdAt && updatedAt
          ? Math.max(0, Date.parse(updatedAt) - Date.parse(createdAt))
          : null,
    },
    entries: sortedEntries(entries),
    permissions: {
      canReconcile: perms.canReconcile,
      canCancel: perms.canCancel && Boolean(activeRun),
      reconcileEffects: effectData.effects.filter(
        (effect) => Boolean(isRecord(effect.recovery) && effect.recovery.reconcile),
      ).length,
    },
    redactions: {
      secretsRedacted: true,
      hiddenToolOutputOmitted: true,
      hiddenTranscriptEntries,
      exportFormat: "redacted-run-timeline-v1",
    },
  };
}

// ---------------------------------------------------------------------------
// Workflow run timeline
// ---------------------------------------------------------------------------

async function buildWorkflowTimeline(
  db: Database,
  scope: TimelineScope,
  viewer: TimelineViewer,
  workflowRunId: string,
): Promise<Record<string, unknown>> {
  const runRow = await db.one<Record<string, unknown>>(
    `select * from workflow_runs where id = $1 and ${SCOPE_SQL("", 2)}`,
    [workflowRunId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!runRow) throw new TimelineNotFoundError("workflow run not found");
  const definition = isRecord(runRow.definition) ? (runRow.definition as unknown as WorkflowDefinition) : ({ steps: [] } as unknown as WorkflowDefinition);
  const state = isRecord(runRow.state) ? runRow.state : {};
  const completedOps = isRecord(state.completedOps) ? state.completedOps : {};
  const stepsState = isRecord(state.steps) ? state.steps : {};
  const entries: TimelineEntry[] = [];
  const failures: Array<Record<string, unknown>> = [];
  const waitsRows = await db.query<Record<string, unknown>>(
    `select * from workflow_run_waits where run_id = $1 order by created_at asc`,
    [workflowRunId],
  );
  const approvalRows = await db.query<Record<string, unknown>>(
    `select * from workflow_action_approvals where run_id = $1 order by created_at asc`,
    [workflowRunId],
  );
  const waits = waitsRows.map((row) => ({
    id: row.id,
    stepId: row.step_id,
    opKey: row.op_key,
    kind: row.kind,
    status: row.status,
    prompt: row.prompt ?? null,
    schema: asRecord(row.schema),
    timeoutAt: iso(row.timeout_at),
    resolution: row.resolution === null || row.resolution === undefined ? null : redactTimelineValue(row.resolution),
    resolvedBy: row.resolved_by ?? null,
    resolvedAt: iso(row.resolved_at),
    createdAt: iso(row.created_at),
  }));
  for (const wait of waits as Array<Record<string, unknown>>) {
    const group = `wait:${String(wait.id)}`;
    entries.push(
      makeEntry({
        id: `${group}:${String(wait.status)}:${String(wait.resolvedAt ?? wait.timeoutAt ?? "")}`,
        group,
        kind: "wait",
        title: `Wait ${String(wait.kind)} at ${String(wait.stepId)} · ${String(wait.status)}`,
        timestamp: (wait.createdAt as string) ?? null,
        summary: wait.prompt ? String(wait.prompt) : `waiting until ${String(wait.timeoutAt ?? "deadline")}`,
        data: wait,
      }),
    );
  }
  const approvals = approvalRows.map((row) => ({
    id: row.id,
    waitId: row.wait_id ?? null,
    stepId: row.step_id,
    operation: row.operation,
    actionFields: row.action_fields ?? [],
    actionSummary: redactTimelineValue(row.action_summary),
    actionDigest: row.action_digest,
    eligibleResponders: row.eligible_responders ?? [],
    separationOfDuty: Boolean(row.separation_of_duty),
    status: row.status,
    requestedByPrincipalId: row.requested_by_principal_id ?? null,
    decidedByPrincipalId: row.decided_by_principal_id ?? null,
    decisionReason: row.decision_reason ?? null,
    expiresAt: iso(row.expires_at),
    decidedAt: iso(row.decided_at),
    invalidatedAt: iso(row.invalidated_at),
    invalidationReason: row.invalidation_reason ?? null,
    createdAt: iso(row.created_at),
  }));
  for (const approval of approvals as Array<Record<string, unknown>>) {
    const group = `workflow-approval:${String(approval.id)}`;
    entries.push(
      makeEntry({
        id: `${group}:${String(approval.status)}:${String(approval.decidedAt ?? approval.invalidatedAt ?? approval.expiresAt ?? "")}`,
        group,
        kind: "approval",
        title: `Approval ${String(approval.operation)} · ${String(approval.status)}`,
        timestamp: (approval.createdAt as string) ?? null,
        summary:
          approval.status === "pending"
            ? `requested by ${String(approval.requestedByPrincipalId ?? "workflow")} · expires ${String(approval.expiresAt ?? "—")}`
            : `decided/updated · ${String(approval.decisionReason ?? approval.invalidationReason ?? approval.status)}`,
        data: approval,
      }),
    );
    if (["denied", "expired", "invalidated", "revoked"].includes(String(approval.status))) {
      failures.push({
        source: "workflow_approval",
        code: `APPROVAL_${String(approval.status).toUpperCase()}`,
        message: `approval ${String(approval.operation)} is ${String(approval.status)}`,
        at: (approval.decidedAt as string) ?? (approval.invalidatedAt as string) ?? (approval.createdAt as string) ?? null,
        approvalId: approval.id,
      });
    }
  }

  const effectData = await fetchToolEffectsForPrefixes(db, scope.tenantId, [workflowRunId], viewer);
  entries.push(...effectData.entries);
  failures.push(...effectData.failures);

  const steps = (Array.isArray(definition.steps) ? definition.steps : []).map((step: WorkflowStep) => {
    const output = stepsState[step.id];
    const completedKey = Object.keys(completedOps).find((key) => key.startsWith(`${step.id}#`));
    const status =
      output !== undefined
        ? "completed"
        : runRow.current_step === step.id
          ? String(runRow.status)
          : completedKey
            ? "completed"
            : "pending";
    return {
      id: step.id,
      kind: step.kind,
      title: step.title ?? null,
      operation: typeof step.operation === "string" ? step.operation : null,
      tool: typeof step.tool === "string" ? step.tool : null,
      agent: typeof step.agent === "string" ? step.agent : null,
      status,
      output: output === undefined ? null : redactTimelineValue(output),
    };
  });

  const toolStepNames = steps
    .filter((step) => step.kind === "tool" && typeof step.tool === "string")
    .map((step) => String(step.tool));
  const effectScopes = effectData.effects
    .map((effect) => String(effect.scope ?? ""))
    .filter(Boolean);
  const grantRows = await fetchToolGrants(db, scope, [
    ...new Set([...toolStepNames, ...effectScopes]),
  ]);
  const grantMap = new Map(grantRows.map((row) => [String(row.name), row]));
  const baseTools: Array<Record<string, unknown>> = [];
  for (const step of steps) {
    if (step.kind !== "tool" || !step.tool) continue;
    const grant = grantMap.get(String(step.tool)) ?? {
      name: String(step.tool),
      kind: "tool",
      source: "tool",
      risk: null,
      requiredGrants: [],
      requiresApproval: null,
      timeoutMs: null,
      retry: null,
    };
    baseTools.push({ ...grant, operation: step.operation });
  }
  for (const grant of grantRows) {
    if (!baseTools.some((tool) => tool.name === grant.name)) baseTools.push(grant);
  }
  const grantedTools = withToolUsage(baseTools, effectData.effects);

  // Cost derived from provider receipts/effect outputs when present.
  let costUsd = 0;
  let totalTokens = 0;
  for (const effect of effectData.effects) {
    const output = isRecord(effect.output) ? effect.output : {};
    const receipt = isRecord(effect.receipt) ? effect.receipt : {};
    const source = Object.keys(output).length > 0 ? output : receipt;
    const counters = isRecord(source.counters) ? source.counters : source;
    if (typeof counters.costUsd === "number") costUsd += counters.costUsd;
    else if (typeof counters.cost === "number") costUsd += counters.cost;
    if (typeof counters.totalTokens === "number") totalTokens += counters.totalTokens;
  }
  const createdAt = iso(runRow.created_at);
  const completedAt = iso(runRow.completed_at) ?? iso(runRow.cancelled_at);
  const updatedAt = iso(runRow.updated_at) ?? completedAt ?? createdAt;
  const error = isRecord(runRow.error) ? redactTimelineValue(runRow.error) : null;
  if (error && typeof error === "object" && Object.keys(error as object).length > 0) {
    const err = error as Record<string, unknown>;
    failures.push({
      source: "workflow_run",
      code: String(err.code ?? "WORKFLOW_FAILED"),
      message: typeof err.message === "string" ? err.message : "workflow run failed",
      at: updatedAt,
    });
  }
  const workflowRunSummary = {
    id: runRow.id,
    workflowId: runRow.workflow_id,
    workflowRevision: Number(runRow.workflow_revision),
    workflowDigest: runRow.workflow_digest,
    status: runRow.status,
    input: asRecord(runRow.input),
    facts: asRecord(state.facts),
    result: runRow.result === null || runRow.result === undefined ? null : redactTimelineValue(runRow.result),
    error,
    currentStep: runRow.current_step ?? null,
    currentWaitId: runRow.current_wait_id ?? null,
    approvedIdentity: {
      principalId:
        (isRecord(runRow.approved_identity) && runRow.approved_identity.principalId) ||
        runRow.created_by_principal_id ||
        null,
      grants:
        isRecord(runRow.approved_identity) && Array.isArray(runRow.approved_identity.grants)
          ? runRow.approved_identity.grants
          : [],
    },
    consent: isRecord(runRow.consent) ? redactTimelineValue(runRow.consent) : null,
    optOutAt: iso(runRow.opt_out_at),
    orchestrationMode: runRow.orchestration_mode,
    engineExecutionId: runRow.engine_execution_id ?? null,
    steps,
    createdAt,
    updatedAt,
    completedAt,
    cancelledAt: iso(runRow.cancelled_at),
  };
  entries.push(
    makeEntry({
      id: `workflow-run:${String(runRow.id)}:${String(runRow.status)}:${updatedAt ?? ""}`,
      group: `workflow-run:${String(runRow.id)}`,
      kind: "workflow.run",
      title: `Workflow run ${String(runRow.status)} · ${String(runRow.workflow_id)} r${String(runRow.workflow_revision)}`,
      timestamp: updatedAt ?? createdAt,
      summary:
        error && typeof error === "object" && typeof (error as Record<string, unknown>).message === "string"
          ? String((error as Record<string, unknown>).message)
          : `step ${String(runRow.current_step ?? "—")} · mode ${String(runRow.orchestration_mode ?? "inline")}`,
      data: workflowRunSummary,
    }),
  );

  const perms = recoveryPermissions(viewer);
  const active = ["queued", "running", "waiting"].includes(String(runRow.status));
  return {
    kind: "workflow",
    id: String(runRow.id),
    requestId: String(runRow.id),
    generatedAt: new Date().toISOString(),
    workflowRun: workflowRunSummary,
    sessions: [],
    runs: [],
    waits,
    approvals,
    effects: effectData.effects,
    grantedTools,
    failures,
    cost: {
      currency: "USD",
      totalUsd: Number(costUsd.toFixed(6)),
      tokens: { input: 0, output: 0, total: totalTokens },
      turns: 0,
      toolCalls: effectData.effects.length,
    },
    timing: {
      createdAt,
      updatedAt,
      completedAt,
      durationMs:
        createdAt && updatedAt
          ? Math.max(0, Date.parse(updatedAt) - Date.parse(createdAt))
          : null,
    },
    entries: sortedEntries(entries),
    permissions: {
      canReconcile: perms.canReconcile,
      canCancel: perms.canCancel && active,
      reconcileEffects: effectData.effects.filter(
        (effect) => Boolean(isRecord(effect.recovery) && effect.recovery.reconcile),
      ).length,
    },
    redactions: {
      secretsRedacted: true,
      hiddenToolOutputOmitted: true,
      hiddenTranscriptEntries: 0,
      exportFormat: "redacted-run-timeline-v1",
    },
  };
}

export class TimelineNotFoundError extends Error {
  constructor(message = "run timeline not found") {
    super(message);
    this.name = "TimelineNotFoundError";
  }
}

export async function buildRunTimeline(
  db: Database,
  scope: TimelineScope,
  viewer: TimelineViewer,
  id: string,
): Promise<Record<string, unknown>> {
  const workflowRow = await db.one<{ id: string }>(
    `select id from workflow_runs where id = $1 and ${SCOPE_SQL("", 2)}`,
    [id, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (workflowRow) return buildWorkflowTimeline(db, scope, viewer, id);
  const runRow = await db.one<{ id: string; session_id: string | null }>(
    `select id, session_id from runs where id = $1 and ${SCOPE_SQL("", 2)}`,
    [id, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (runRow) {
    if (!runRow.session_id) throw new TimelineNotFoundError("run has no session");
    return buildAgentTimeline(db, scope, viewer, { runId: id });
  }
  const sessionRow = await db.one<{ session_id: string }>(
    `select session_id from sessions where session_id = $1 and ${SCOPE_SQL("", 2)}`,
    [id, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (sessionRow) return buildAgentTimeline(db, scope, viewer, { sessionId: sessionRow.session_id });
  throw new TimelineNotFoundError("run timeline not found");
}

export async function exportRunTimeline(
  db: Database,
  scope: TimelineScope,
  viewer: TimelineViewer,
  id: string,
): Promise<Record<string, unknown>> {
  const timeline = await buildRunTimeline(db, scope, viewer, id);
  return {
    export: {
      schemaVersion: "1.0",
      exportedAt: new Date().toISOString(),
      ...timeline,
      redactions: {
        ...(isRecord(timeline.redactions) ? timeline.redactions : {}),
        secretsRedacted: true,
        hiddenToolOutputOmitted: true,
      },
    },
  };
}

export async function lookupRunTimeline(
  db: Database,
  scope: TimelineScope,
  requestId: string,
): Promise<Record<string, unknown>> {
  const matches: Array<Record<string, unknown>> = [];
  const workflowRun = await db.one<Record<string, unknown>>(
    `select id, workflow_id, workflow_revision, status, created_at from workflow_runs
     where id = $1 and ${SCOPE_SQL("", 2)}`,
    [requestId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (workflowRun) {
    matches.push({
      type: "workflow_run",
      id: workflowRun.id,
      timelineId: workflowRun.id,
      lookup: { kind: "workflow_run", runId: workflowRun.id },
      status: workflowRun.status,
      workflowId: workflowRun.workflow_id,
      workflowRevision: Number(workflowRun.workflow_revision),
      createdAt: iso(workflowRun.created_at),
    });
  }
  const run = await db.one<Record<string, unknown>>(
    `select id, session_id, agent_id, status, created_at from runs
     where id = $1 and ${SCOPE_SQL("", 2)}`,
    [requestId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (run) {
    matches.push({
      type: "agent_run",
      id: run.id,
      timelineId: run.id,
      lookup: { kind: "agent_run", runId: run.id },
      status: run.status,
      sessionId: run.session_id ?? null,
      agentId: run.agent_id ?? null,
      createdAt: iso(run.created_at),
    });
  }
  const session = await db.one<Record<string, unknown>>(
    `select session_id, kind, active_agent_id, created_at from sessions
     where session_id = $1 and ${SCOPE_SQL("", 2)}`,
    [requestId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (session) {
    matches.push({
      type: "session",
      id: session.session_id,
      timelineId: session.session_id,
      lookup: { kind: "session", sessionId: session.session_id },
      sessionKind: session.kind,
      activeAgentId: session.active_agent_id ?? null,
      createdAt: iso(session.created_at),
    });
  }
  // Tool effect lookup by key, provider key, scope/key or substring. Results
  // are only returned when the owning run is in the caller's scope.
  const effectRows = await db.query<Record<string, unknown>>(
    `select scope, key, status, tenant_id, reconciliation_state, updated_at
     from tool_effects
     where tenant_id = $1
       and (
         key = $2
         or provider_key = $2
         or key like '%' || $2 || '%'
         or (scope || '/' || key) = $2
         or strpos(coalesce(input::text, ''), $2) > 0
         or strpos(coalesce(output::text, ''), $2) > 0
         or strpos(coalesce(receipt::text, ''), $2) > 0
         or strpos(coalesce(error::text, ''), $2) > 0
       )
     order by updated_at desc limit 20`,
    [scope.tenantId, requestId],
  );
  for (const effect of effectRows) {
    const key = String(effect.key ?? "");
    const ownerRunId = key.split(":")[0] ?? "";
    if (!ownerRunId) continue;
    const ownerWorkflow = await db.one<{ id: string }>(
      `select id from workflow_runs where id = $1 and ${SCOPE_SQL("", 2)}`,
      [ownerRunId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
    );
    let timelineId: string | null = ownerWorkflow ? String(ownerWorkflow.id) : null;
    let ownerType: string | null = ownerWorkflow ? "workflow_run" : null;
    if (!timelineId) {
      const ownerAgent = await db.one<{ id: string }>(
        `select id from runs where id = $1 and ${SCOPE_SQL("", 2)}`,
        [ownerRunId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
      );
      if (ownerAgent) {
        timelineId = String(ownerAgent.id);
        ownerType = "agent_run";
      }
    }
    if (!timelineId) continue;
    matches.push({
      type: "tool_effect",
      id: `${String(effect.scope)}/${key}`,
      timelineId,
      ownerType,
      lookup: { kind: "tool_effect", scope: effect.scope, key },
      effect: {
        scope: effect.scope,
        key,
        status: effect.status,
        reconciliationState: effect.reconciliation_state ?? null,
        updatedAt: iso(effect.updated_at),
      },
    });
  }
  return {
    requestId,
    matches,
    resolved: matches.length > 0 ? String(matches[0]!.timelineId) : null,
  };
}

/**
 * Entries that have not yet been emitted for a stream cursor. When the cursor
 * still exists, entries up to and including it are skipped. When a mutable
 * entry changed, the cursor may not exist; the client merges by stable group
 * so replaying entries cannot duplicate the visible timeline.
 */
export function timelineEntriesAfterCursor(entries: TimelineEntry[], cursor: string | null): TimelineEntry[] {
  if (!cursor) return entries;
  const index = entries.findIndex((entry) => entry.id === cursor);
  if (index >= 0) return entries.slice(index + 1);
  return entries;
}
