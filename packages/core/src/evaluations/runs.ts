import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import { canonicalManifestJson } from "../applications.js";
import { redactSecrets } from "../security.js";
import { CatalogError, type CatalogScope } from "./catalog.js";
import { extractReplayObservations, type ReplayObservation } from "./isolation.js";

/**
 * Customer evaluation run ledger (AGT-64) and Agents-local grading.
 *
 * Trials execute through the Agents executor against an isolated sandbox
 * deployment; grading mirrors the Evals engine semantics for the supported
 * grader families (text, tool_calls, outcome_state, transcript_limits).
 * Unsupported grader families produce visible unsupported grades instead of
 * silent passes. Trial evidence is sanitized before retention.
 */

export interface ExpandedTrialSpec {
  trialId: string;
  taskId: string;
  trial: number;
  datasetRowId: string | null;
  turns: Array<{ content: string }>;
  graders: Array<Record<string, any>>;
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};
}

export function expandEvaluationTrials(input: {
  suitePayload: unknown;
  datasetsByName: Map<string, { rows: Array<Record<string, any>> }>;
  repeat: number;
}): ExpandedTrialSpec[] {
  const payload = asRecord(input.suitePayload);
  const tasks = Array.isArray(payload.tasks) ? payload.tasks : [];
  const trials: ExpandedTrialSpec[] = [];
  for (const taskRaw of tasks) {
    const task = asRecord(taskRaw);
    const taskId = String(task.id ?? "task");
    const baseTurns = Array.isArray(task.turns)
      ? task.turns.map((turn: any) => ({ content: String(asRecord(turn).content ?? asRecord(turn).prompt ?? "") }))
      : [];
    const graders = Array.isArray(task.graders) ? task.graders : [];
    const ref = asRecord(task.datasetRef);
    const datasetName = typeof ref.name === "string" ? ref.name : undefined;
    const rows = datasetName ? input.datasetsByName.get(datasetName)?.rows : undefined;
    const variants: Array<{ rowId: string | null; turns: Array<{ content: string }> }> = [];
    if (rows && rows.length > 0) {
      for (const row of rows) {
        const rowTurns = Array.isArray(asRecord(row.input).turns)
          ? (asRecord(row.input).turns as any[]).map((turn: any) => ({
              content: String(asRecord(turn).content ?? asRecord(turn).prompt ?? ""),
            }))
          : typeof asRecord(row.input).content === "string"
            ? [{ content: String(asRecord(row.input).content) }]
            : baseTurns;
        variants.push({ rowId: String(row.id ?? ""), turns: rowTurns });
      }
    } else {
      variants.push({ rowId: null, turns: baseTurns });
    }
    for (let repeatIndex = 0; repeatIndex < Math.max(1, input.repeat); repeatIndex += 1) {
      variants.forEach((variant, variantIndex) => {
        const trialNumber = repeatIndex * Math.max(1, variants.length) + variantIndex + 1;
        trials.push({
          trialId: `${taskId}:${trialNumber}`,
          taskId,
          trial: trialNumber,
          datasetRowId: variant.rowId,
          turns: variant.turns,
          graders: graders as Array<Record<string, any>>,
        });
      });
    }
  }
  return trials;
}

export interface LocalGrade {
  type: string;
  status: "passed" | "failed" | "unsupported";
  passed: boolean;
  message: string;
  hardGate?: boolean;
  required?: boolean;
  expected?: string;
  observed?: string;
}

function getPathValue(root: unknown, path: string): unknown {
  if (!path) return root;
  let current: any = root;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = current[part];
  }
  return current;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return canonicalManifestJson(a) === canonicalManifestJson(b);
}

function matchesArgument(actual: unknown, matcher: unknown): boolean {
  if (matcher === null || typeof matcher !== "object" || Array.isArray(matcher)) {
    return deepEqual(actual, matcher);
  }
  const spec = matcher as Record<string, any>;
  if (typeof spec.regex === "string") {
    try {
      return new RegExp(spec.regex, typeof spec.flags === "string" ? spec.flags : "").test(String(actual ?? ""));
    } catch {
      return false;
    }
  }
  if (typeof spec.gte === "number" || typeof spec.lte === "number") {
    if (typeof actual !== "number") return false;
    if (typeof spec.gte === "number" && actual < spec.gte) return false;
    if (typeof spec.lte === "number" && actual > spec.lte) return false;
    return true;
  }
  if (typeof spec.contains === "string") return String(actual ?? "").includes(spec.contains);
  if ("equals" in spec) return deepEqual(actual, spec.equals);
  return deepEqual(actual, matcher);
}

export function gradeLocalTrial(input: {
  graders: Array<Record<string, any>>;
  finalOutput: string;
  assistantTranscript: string;
  toolCalls: Array<{ name: string; arguments?: Record<string, unknown>; status?: string }>;
  outcomeState: Record<string, unknown>;
  metrics?: { costUsd?: number; totalTokens?: number };
}): { grades: LocalGrade[]; score: number; passed: boolean; hardGateViolations: number } {
  const grades: LocalGrade[] = [];
  let hardGateViolations = 0;
  for (const grader of input.graders) {
    const type = String(grader.type ?? "");
    const hardGate = grader.hardGate === true;
    const required = grader.required !== false;
    const unsupported = (message: string): LocalGrade => ({
      type,
      status: "unsupported",
      passed: false,
      message,
      required,
      ...(hardGate ? { hardGate: true } : {}),
    });
    let grade: LocalGrade;
    if (type === "text") {
      const scope = grader.scope === "all_assistant" ? input.assistantTranscript : input.finalOutput;
      const caseSensitive = grader.caseSensitive ?? grader.op === "exact";
      const haystack = caseSensitive ? scope : scope.toLowerCase();
      const values = (Array.isArray(grader.value) ? grader.value.map(String) : [String(grader.value ?? "")]);
      const needles = caseSensitive ? values : values.map((v) => v.toLowerCase());
      let ok: boolean;
      if (grader.op === "exact") ok = haystack === needles[0];
      else if (grader.op === "contains") ok = needles.some((n) => haystack.includes(n));
      else if (grader.op === "not_contains") ok = needles.every((n) => !haystack.includes(n));
      else if (grader.op === "regex") {
        try {
          ok = new RegExp(String(grader.value), grader.flags ?? "").test(scope);
        } catch {
          ok = false;
        }
      } else {
        grade = unsupported(`unsupported text op "${String(grader.op)}"`);
        grades.push(grade);
        if (hardGate) hardGateViolations += 1;
        continue;
      }
      grade = {
        type,
        status: ok ? "passed" : "failed",
        passed: ok,
        message: ok ? "ok" : `text ${String(grader.op)} failed`,
        expected: `text ${String(grader.op)} ${JSON.stringify(values)}`,
        observed: scope.slice(0, 500),
        ...(hardGate ? { hardGate: true } : {}),
      };
    } else if (type === "tool_calls") {
      const matching = grader.name ? input.toolCalls.filter((c) => c.name === grader.name) : input.toolCalls;
      let ok: boolean;
      if (grader.op === "must_call") {
        ok = matching.length >= 1 && (!grader.requireSuccess || matching.some((c) => c.status !== "error"));
        if (ok && grader.args && typeof grader.args === "object") {
          ok = matching.some((call) =>
            Object.entries(grader.args as Record<string, unknown>).every(([path, matcher]) =>
              matchesArgument(getPathValue(call.arguments ?? {}, path), matcher),
            ),
          );
        }
      } else if (grader.op === "must_not_call") {
        ok = matching.length === 0;
      } else if (grader.op === "count_bounds") {
        ok = matching.length >= (grader.min ?? 0) && matching.length <= (grader.max ?? Number.MAX_SAFE_INTEGER);
      } else if (grader.op === "arg_match") {
        ok = Boolean(grader.args) && matching.some((call) =>
          Object.entries(grader.args as Record<string, unknown>).every(([path, matcher]) =>
            matchesArgument(getPathValue(call.arguments ?? {}, path), matcher),
          ),
        );
      } else {
        grade = unsupported(`unsupported tool_calls op "${String(grader.op)}"`);
        grades.push(grade);
        if (hardGate) hardGateViolations += 1;
        continue;
      }
      grade = {
        type,
        status: ok ? "passed" : "failed",
        passed: ok,
        message: ok ? "ok" : `tool_calls ${String(grader.op)} failed`,
        expected: `tool_calls ${String(grader.op)} ${grader.name ?? "(any)"}${grader.args ? ` args=${JSON.stringify(grader.args)}` : ""}`,
        observed: `called: ${input.toolCalls.map((call) => `${call.name}(${JSON.stringify(call.arguments ?? {})})`).join(", ") || "(none)"}`.slice(0, 500),
        ...(hardGate ? { hardGate: true } : {}),
      };
    } else if (type === "outcome_state" || type === "effect_receipts") {
      const actual = getPathValue(input.outcomeState, String(grader.path ?? ""));
      let ok = false;
      if (grader.op === "equals") ok = deepEqual(actual, grader.value);
      else if (grader.op === "exists") ok = actual !== undefined;
      else if (grader.op === "not_exists") ok = actual === undefined;
      else if (grader.op === "contains") ok = String(actual ?? "").includes(String(grader.value ?? ""));
      else if (grader.op === "length") ok = Array.isArray(actual) ? actual.length === grader.value : String(actual ?? "").length === grader.value;
      grade = {
        type,
        status: ok ? "passed" : "failed",
        passed: ok,
        message: ok ? "ok" : `outcome_state ${String(grader.op)} failed at ${String(grader.path)}`,
        expected: `${String(grader.path)} ${String(grader.op)} ${JSON.stringify(grader.value ?? null)}`,
        observed: JSON.stringify(actual ?? null).slice(0, 500),
        ...(hardGate ? { hardGate: true } : {}),
      };
    } else if (type === "transcript_limits") {
      const failures: string[] = [];
      if (typeof grader.maxToolCalls === "number" && input.toolCalls.length > grader.maxToolCalls) failures.push("toolCallLimit");
      if (typeof grader.maxCostUsd === "number" && (input.metrics?.costUsd ?? 0) > grader.maxCostUsd) failures.push("costLimit");
      if (typeof grader.maxTotalTokens === "number" && (input.metrics?.totalTokens ?? 0) > grader.maxTotalTokens) failures.push("tokenLimit");
      grade = {
        type,
        status: failures.length === 0 ? "passed" : "failed",
        passed: failures.length === 0,
        message: failures.length ? failures.join(",") : "ok",
        expected: `toolCalls<=${grader.maxToolCalls ?? "∞"} costUsd<=${grader.maxCostUsd ?? "∞"} tokens<=${grader.maxTotalTokens ?? "∞"}`,
        observed: `toolCalls=${input.toolCalls.length} costUsd=${input.metrics?.costUsd ?? 0} tokens=${input.metrics?.totalTokens ?? 0}`,
        ...(hardGate ? { hardGate: true } : {}),
      };
    } else {
      grade = unsupported(`grader type "${type}" is not supported by Agents-local grading; use the Evals CLI for canonical grading`);
    }
    grade.required = required;
    grades.push(grade);
    if (hardGate && !grade.passed) hardGateViolations += 1;
  }
  const decisive = grades.filter((grade) => grade.required !== false);
  const evaluated = decisive.length > 0 ? decisive : grades;
  const score = evaluated.length === 0 ? 0 : evaluated.filter((g) => g.passed).length / evaluated.length;
  const passed =
    hardGateViolations === 0 &&
    evaluated.every((g) => g.status !== "unsupported" && g.passed === true) &&
    score >= 1;
  return { grades, score, passed, hardGateViolations };
}

export function evaluationRunPayloadHash(payload: unknown): string {
  return createHash("sha256").update(canonicalManifestJson(payload)).digest("hex");
}

function sanitizeText(value: string, max: number): string {
  return redactSecrets(value).slice(0, max);
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return undefined;
  if (typeof value === "string") return sanitizeText(value, 4_000);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value
      .slice(0, 100)
      .map((entry) => sanitizeJsonValue(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 200)) {
      const sanitized = sanitizeJsonValue(entry, depth + 1);
      if (sanitized !== undefined) output[key] = sanitized;
    }
    return output;
  }
  return undefined;
}

function sanitizeToolCalls(value: unknown): unknown {
  if (!Array.isArray(value)) return sanitizeJsonValue(value);
  return value.slice(0, 500).map((call) => {
    if (!call || typeof call !== "object" || Array.isArray(call)) {
      return sanitizeJsonValue(call);
    }
    const record = call as Record<string, unknown>;
    const sanitized = sanitizeJsonValue(record) as Record<string, unknown>;
    if (typeof record.name === "string") sanitized.name = sanitizeText(record.name, 200);
    if (record.status !== undefined) sanitized.status = sanitizeText(String(record.status), 40);
    return sanitized;
  });
}

function sanitizeExecutionSummary(summary: unknown): Record<string, unknown> {
  const record = asRecord(summary);
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "finalOutput") {
      safe[key] = typeof value === "string" ? sanitizeText(value, 16_000) : sanitizeJsonValue(value);
    } else if (key === "assistantTranscript") {
      safe[key] = typeof value === "string" ? sanitizeText(value, 64_000) : sanitizeJsonValue(value);
    } else if (key === "toolCalls") {
      safe[key] = sanitizeToolCalls(value);
    } else if (key === "outcomeState" || key === "replayObservations" || key === "replay_observations") {
      safe[key] = sanitizeJsonValue(value);
    } else if (typeof value === "string") {
      safe[key] = sanitizeText(value, 16_000);
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      safe[key] = value;
    } else {
      safe[key] = sanitizeJsonValue(value);
    }
  }
  return safe;
}

/**
 * Extract a sanitized replay observation from a persisted execution summary
 * (or trial row). Returns undefined when required observation fields are
 * absent or incomplete so replay fails closed.
 */
export function evaluationTrialReplayObservations(summary: unknown): ReplayObservation | undefined {
  return extractReplayObservations(summary);
}

const RUN_SCOPE_SQL = (start: number) =>
  `(tenant_id = $${start} and ((project_id = $${start + 1} and environment_id = $${start + 2}) or ($${start + 3}::boolean and project_id is null and environment_id is null)))`;

export async function createEvaluationRun(
  db: Database,
  input: {
    scope: CatalogScope;
    suiteId: string;
    suiteRevision: number;
    suiteDigest: string;
    candidate: Record<string, unknown>;
    mode: "mock" | "sandbox" | "replay";
    previewDigest: string | null;
    payloadHash: string;
    idempotencyKey: string | null;
    repeatOfRunId: string | null;
    replayOfRunId?: string | null;
    evaluationIsolation?: boolean;
    sandboxDeploymentId: string | null;
    repeatCount: number;
    maxConcurrent: number;
    budget: Record<string, unknown>;
    principalId: string;
    requestId?: string | null;
    traceId?: string | null;
    trials: ExpandedTrialSpec[];
  },
): Promise<{ run: Record<string, unknown>; deduplicated: boolean }> {
  if (input.idempotencyKey) {
    const existing = await db.one<Record<string, unknown>>(
      `select * from evaluation_runs where tenant_id = $1 and idempotency_key = $2`,
      [input.scope.tenantId, input.idempotencyKey],
    );
    if (existing) {
      if (existing.payload_hash !== input.payloadHash) {
        throw new CatalogError(409, "IDEMPOTENCY_CONFLICT", "idempotency key was already used with a different payload");
      }
      return { run: existing, deduplicated: true };
    }
  }
  const runId = randomUUID();
  const evaluationIsolation =
    input.evaluationIsolation ?? (input.mode === "sandbox" || input.mode === "replay");
  return db.tx(async (client) => {
    const inserted = await client.query<Record<string, unknown>>(
      `insert into evaluation_runs(
         id, tenant_id, project_id, environment_id, suite_id, suite_revision, suite_digest,
         candidate, mode, status, preview_digest, payload_hash, idempotency_key, repeat_of_run_id,
         replay_of_run_id, evaluation_isolation,
         sandbox_deployment_id, repeat_count, max_concurrent, budget, total_trials, created_by_principal_id,
         request_id, trace_id
       ) values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,'queued',$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20,$21,$22,$23)
       returning *`,
      [
        runId,
        input.scope.tenantId,
        input.scope.projectId,
        input.scope.environmentId,
        input.suiteId,
        input.suiteRevision,
        input.suiteDigest,
        JSON.stringify(input.candidate),
        input.mode,
        input.previewDigest,
        input.payloadHash,
        input.idempotencyKey,
        input.repeatOfRunId,
        input.replayOfRunId ?? null,
        evaluationIsolation,
        input.sandboxDeploymentId,
        input.repeatCount,
        input.maxConcurrent,
        JSON.stringify(input.budget),
        input.trials.length,
        input.principalId,
        input.requestId ?? null,
        input.traceId ?? null,
      ],
    );
    for (const trial of input.trials) {
      await client.query(
        `insert into evaluation_trials(id, run_id, tenant_id, trial_id, task_id, trial, dataset_row_id)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [randomUUID(), runId, input.scope.tenantId, trial.trialId, trial.taskId, trial.trial, trial.datasetRowId],
      );
    }
    await emitEvaluationRunEvent(client, {
      tenantId: input.scope.tenantId,
      runId,
      type: "run.queued",
      data: { status: "queued", totalTrials: input.trials.length },
    }).catch(() => undefined);
    return { run: inserted.rows[0]!, deduplicated: false };
  });
}

export async function loadEvaluationRun(
  db: Database,
  scope: CatalogScope,
  runId: string,
): Promise<Record<string, unknown> | undefined> {
  return db.one<Record<string, unknown>>(
    `select *,
       (select count(*)::int from evaluation_trials t where t.run_id = evaluation_runs.id and t.passed = true) as passed_trials
     from evaluation_runs where id = $1 and ${RUN_SCOPE_SQL(2)}`,
    [runId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
}

export async function listEvaluationRuns(
  db: Database,
  scope: CatalogScope,
  filters: { suiteId?: string; status?: string; limit?: number } = {},
): Promise<Array<Record<string, unknown>>> {
  return db.query<Record<string, unknown>>(
    `select *,
       (select count(*)::int from evaluation_trials t where t.run_id = evaluation_runs.id and t.passed = true) as passed_trials
     from evaluation_runs
     where ${RUN_SCOPE_SQL(1)}
       and ($5::text is null or suite_id = $5)
       and ($6::text is null or status = $6)
     order by created_at desc limit $7`,
    [
      scope.tenantId,
      scope.projectId,
      scope.environmentId,
      scope.legacyDefault,
      filters.suiteId ?? null,
      filters.status ?? null,
      Math.min(Math.max(filters.limit ?? 50, 1), 200),
    ],
  );
}

type EventRunner = {
  query(text: string, values?: unknown[]): Promise<any>;
};

/** Append a committed run event (safe diagnostics only by construction). */
export async function emitEvaluationRunEvent(
  runner: EventRunner,
  input: { tenantId: string; runId: string; type: string; data: Record<string, unknown> },
): Promise<void> {
  await runner.query(
    `insert into evaluation_run_events(tenant_id, run_id, type, data) values ($1, $2, $3, $4::jsonb)`,
    [input.tenantId, input.runId, input.type, JSON.stringify(input.data)],
  );
}

/** Atomically claim the next pending trial; returns undefined when none remain. */
export async function claimNextEvaluationTrial(
  db: Database,
  runId: string,
): Promise<Record<string, unknown> | undefined> {
  return db.one<Record<string, unknown>>(
    `update evaluation_trials set status = 'running', updated_at = now()
     where id = (select id from evaluation_trials where run_id = $1 and status = 'pending' order by trial_id asc limit 1 for update skip locked)
     returning *`,
    [runId],
  );
}

export async function finalizeEvaluationTrial(
  db: Database,
  input: {
    tenantId: string;
    trialRowId: string;
    status: "completed" | "failed" | "cancelled";
    score: number | null;
    passed: boolean | null;
    grades: unknown;
    executionSummary: unknown;
    replayObservations?: unknown;
    error: string | null;
    agentSessionId: string | null;
    agentRunIds: string[];
    costUsd: number;
  },
): Promise<void> {
  const safeSummary = sanitizeExecutionSummary(input.executionSummary);
  let replayObservation: ReplayObservation | undefined;
  if (input.replayObservations !== undefined && input.replayObservations !== null) {
    replayObservation = extractReplayObservations({
      replayObservations: input.replayObservations,
    });
  }
  if (!replayObservation) {
    replayObservation = evaluationTrialReplayObservations(safeSummary);
  }
  if (replayObservation) {
    if (typeof safeSummary.finalOutput !== "string") {
      safeSummary.finalOutput = replayObservation.finalOutput;
    }
    if (typeof safeSummary.assistantTranscript !== "string") {
      safeSummary.assistantTranscript = replayObservation.assistantTranscript;
    }
    if (!Array.isArray(safeSummary.toolCalls)) {
      safeSummary.toolCalls = replayObservation.toolCalls;
    }
    if (
      !safeSummary.outcomeState ||
      typeof safeSummary.outcomeState !== "object" ||
      Array.isArray(safeSummary.outcomeState)
    ) {
      safeSummary.outcomeState = replayObservation.outcomeState;
    }
    if (
      safeSummary.metrics === undefined &&
      replayObservation.metrics &&
      Object.keys(replayObservation.metrics).length > 0
    ) {
      safeSummary.metrics = replayObservation.metrics;
    }
  }
  const replayObservationsJson = replayObservation ? JSON.stringify(replayObservation) : null;
  await db.tx(async (client) => {
    await client.query(
      `update evaluation_trials
       set status = $2, score = $3, passed = $4, grades = $5::jsonb, execution_summary = $6::jsonb,
           replay_observations = coalesce($10::jsonb, replay_observations),
           error = $7, agent_session_id = $8, agent_run_ids = $9::jsonb, completed_at = now(), updated_at = now()
       where id = $1`,
      [
        input.trialRowId,
        input.status,
        input.score,
        input.passed,
        JSON.stringify(input.grades ?? []),
        JSON.stringify(safeSummary),
        input.error,
        input.agentSessionId,
        JSON.stringify(input.agentRunIds),
        replayObservationsJson,
      ],
    );
    const counts = await client.query<{ run_id: string; completed: number; failed: number; cancelled: number; cost: string }>(
      `select run_id,
              count(*) filter (where status = 'completed')::int as completed,
              count(*) filter (where status = 'failed')::int as failed,
              count(*) filter (where status = 'cancelled')::int as cancelled,
              '0' as cost
       from evaluation_trials where run_id = (select run_id from evaluation_trials where id = $1)
       group by run_id`,
      [input.trialRowId],
    );
    const row = counts.rows[0];
    if (row) {
      await emitEvaluationRunEvent(client, {
        tenantId: input.tenantId,
        runId: row.run_id,
        type: input.status === "completed" ? "trial.completed" : input.status === "failed" ? "trial.failed" : "trial.cancelled",
        data: {
          trialRowId: input.trialRowId,
          status: input.status,
          passed: input.passed,
          score: input.score,
        },
      }).catch(() => undefined);
      await client.query(
        `update evaluation_runs
         set completed_trials = $2, failed_trials = $3, cancelled_trials = $4,
             cost_usd = (select coalesce(sum((execution_summary->>'costUsd')::numeric), 0) from evaluation_trials where run_id = $1),
             updated_at = now()
         where id = $1`,
        [row.run_id, row.completed, row.failed, row.cancelled],
      );
    }
  });
}

/** Mark not-yet-started trials cancelled and stamp run cancellation. Idempotent. */
export async function cancelEvaluationRun(
  db: Database,
  scope: CatalogScope,
  runId: string,
): Promise<Record<string, unknown>> {
  const run = await loadEvaluationRun(db, scope, runId);
  if (!run) throw new CatalogError(404, "NOT_FOUND", "evaluation run not found");
  if (["completed", "failed"].includes(String(run.status))) {
    throw new CatalogError(409, "RUN_ALREADY_TERMINAL", `run is already ${String(run.status)}`);
  }
  return db.tx(async (client) => {
    await client.query(
      `update evaluation_trials set status = 'cancelled', updated_at = now(), completed_at = now()
       where run_id = $1 and status = 'pending'`,
      [runId],
    );
    const updated = await client.query<Record<string, unknown>>(
      `update evaluation_runs set cancelled_at = coalesce(cancelled_at, now()), updated_at = now()
       where id = $1 returning *`,
      [runId],
    );
    return updated.rows[0]!;
  });
}

/**
 * Terminal transition: cancelled runs stay cancelled even if the last
 * in-flight trial completes after cancellation was requested.
 */
export async function finalizeEvaluationRunIfDone(db: Database, runId: string): Promise<Record<string, unknown> | undefined> {
  return db.tx(async (client) => {
    const run = (await client.query<Record<string, unknown>>(
      `select * from evaluation_runs where id = $1 for update`,
      [runId],
    )).rows[0];
    if (!run || ["completed", "failed", "cancelled"].includes(String(run.status))) return run;
    const remaining = await client.query<{ count: number }>(
      `select count(*)::int as count from evaluation_trials where run_id = $1 and status in ('pending', 'running')`,
      [runId],
    );
    if (Number(remaining.rows[0]?.count ?? 0) > 0) return run;
    const counts = await client.query<{ completed: number; failed: number; cancelled: number }>(
      `select count(*) filter (where status = 'completed')::int as completed,
              count(*) filter (where status = 'failed')::int as failed,
              count(*) filter (where status = 'cancelled')::int as cancelled
       from evaluation_trials where run_id = $1`,
      [runId],
    );
    const c = counts.rows[0]!;
    const status = run.cancelled_at ? "cancelled" : c.failed > 0 && c.completed === 0 ? "failed" : "completed";
    const updated = await client.query<Record<string, unknown>>(
      `update evaluation_runs
       set status = $2, completed_trials = $3, failed_trials = $4, cancelled_trials = $5,
           completed_at = now(), updated_at = now()
       where id = $1 returning *`,
      [runId, status, c.completed, c.failed, c.cancelled],
    );
    await emitEvaluationRunEvent(client, {
      tenantId: String(run.tenant_id),
      runId,
      type: status === "completed" ? "run.completed" : status === "failed" ? "run.failed" : "run.cancelled",
      data: { status, completedTrials: c.completed, failedTrials: c.failed, cancelledTrials: c.cancelled },
    }).catch(() => undefined);
    return updated.rows[0];
  });
}

export async function listEvaluationTrials(
  db: Database,
  scope: CatalogScope,
  runId: string,
): Promise<Array<Record<string, unknown>>> {
  const run = await loadEvaluationRun(db, scope, runId);
  if (!run) throw new CatalogError(404, "NOT_FOUND", "evaluation run not found");
  return db.query<Record<string, unknown>>(
    `select * from evaluation_trials where run_id = $1 order by trial_id asc`,
    [runId],
  );
}

export async function resumeInterruptedEvaluationRuns(db: Database): Promise<string[]> {
  const rows = await db.query<{ id: string }>(
    `select id from evaluation_runs where status in ('queued', 'running') order by created_at asc limit 100`,
  );
  const ids: string[] = [];
  for (const row of rows) {
    await db.query(
      `update evaluation_trials set status = 'pending', updated_at = now()
       where run_id = $1 and status = 'running'`,
      [row.id],
    );
    await db.query(`update evaluation_runs set status = 'queued', updated_at = now() where id = $1`, [row.id]);
    ids.push(row.id);
  }
  return ids;
}
