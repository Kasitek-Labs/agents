import { randomUUID } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import { CatalogError, type CatalogScope } from "./catalog.js";

/**
 * Paired evaluation experiments and scoped baseline history (AGT-66).
 *
 * An experiment pins a baseline run and a candidate run (target revisions,
 * intended difference variable, trial selection, fixture reference) and can
 * be compared deterministically against the immutable trial records.
 * A baseline is a reviewer-promoted, scope-scoped decision with append-only
 * revision history; promotion uses a revision CAS so concurrent promotions
 * cannot overwrite a newer decision, and promoting never deploys the target.
 */

export interface ExperimentInput {
  name: string;
  description?: string;
  baselineRunId: string;
  candidateRunId: string;
  variable?: "model" | "prompt" | "target" | "dataset" | "grader" | "unspecified";
  taskIds?: string[];
  fixtureRef?: string;
}

const VARIABLES = new Set(["model", "prompt", "target", "dataset", "grader", "unspecified"]);

function scopeSql(alias: string, start: number): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("tenant_id")} = $${start} and ((${col("project_id")} = $${start + 1} and ${col("environment_id")} = $${start + 2}) or ($${start + 3}::boolean and ${col("project_id")} is null and ${col("environment_id")} is null)))`;
}

async function loadScopedRun(db: Database, scope: CatalogScope, runId: string): Promise<Record<string, any>> {
  const row = await db.one<Record<string, any>>(
    `select * from evaluation_runs where id = $1 and ${scopeSql("", 2)}`,
    [runId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!row) throw new CatalogError(404, "NOT_FOUND", `evaluation run ${runId} not found in this scope`);
  return row;
}

export async function createEvaluationExperiment(
  db: Database,
  input: { scope: CatalogScope; principalId: string; experiment: ExperimentInput },
): Promise<Record<string, unknown>> {
  const exp = input.experiment;
  const name = exp.name?.trim();
  if (!name) throw new CatalogError(400, "INVALID_EXPERIMENT", "name is required", { fieldPath: "name" });
  if (exp.baselineRunId === exp.candidateRunId) {
    throw new CatalogError(400, "INVALID_EXPERIMENT", "baseline and candidate must be different runs", {
      fieldPath: "candidateRunId",
    });
  }
  const variable = exp.variable ?? "unspecified";
  if (!VARIABLES.has(variable)) {
    throw new CatalogError(400, "INVALID_EXPERIMENT", "variable must be model, prompt, target, dataset, grader, or unspecified", {
      fieldPath: "variable",
    });
  }
  const baseline = await loadScopedRun(db, input.scope, exp.baselineRunId);
  const candidate = await loadScopedRun(db, input.scope, exp.candidateRunId);
  if (baseline.status !== "completed" && baseline.status !== "failed") {
    throw new CatalogError(409, "RUN_NOT_TERMINAL", "baseline run must be terminal before creating an experiment", { fieldPath: "baselineRunId" });
  }
  if (candidate.status !== "completed" && candidate.status !== "failed") {
    throw new CatalogError(409, "RUN_NOT_TERMINAL", "candidate run must be terminal before creating an experiment", { fieldPath: "candidateRunId" });
  }
  if (baseline.suite_id !== candidate.suite_id) {
    throw new CatalogError(400, "SUITE_MISMATCH", "experiment arms must run the same suite", { fieldPath: "candidateRunId" });
  }
  const taskIds = Array.isArray(exp.taskIds) && exp.taskIds.length ? exp.taskIds.filter((id): id is string => typeof id === "string") : null;
  const id = randomUUID();
  const row = await db.one<Record<string, unknown>>(
    `insert into evaluation_experiments(
       id, tenant_id, project_id, environment_id, name, description, suite_id,
       baseline_run_id, candidate_run_id, variable, task_ids, fixture_ref, created_by_principal_id
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
     returning *`,
    [
      id,
      input.scope.tenantId,
      input.scope.projectId,
      input.scope.environmentId,
      name,
      exp.description ?? null,
      baseline.suite_id,
      exp.baselineRunId,
      exp.candidateRunId,
      variable,
      taskIds ? JSON.stringify(taskIds) : null,
      exp.fixtureRef ?? null,
      input.principalId,
    ],
  );
  return row!;
}

export function serializeExperiment(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    description: row.description ?? null,
    suiteId: row.suite_id,
    baselineRunId: row.baseline_run_id,
    candidateRunId: row.candidate_run_id,
    variable: row.variable,
    taskIds: row.task_ids ?? null,
    fixtureRef: row.fixture_ref ?? null,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

export async function loadExperiment(
  db: Database,
  scope: CatalogScope,
  experimentId: string,
): Promise<Record<string, unknown>> {
  const row = await db.one<Record<string, unknown>>(
    `select * from evaluation_experiments where id = $1 and ${scopeSql("", 2)}`,
    [experimentId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!row) throw new CatalogError(404, "NOT_FOUND", "experiment not found");
  return row;
}

export async function listExperiments(db: Database, scope: CatalogScope, limit = 50): Promise<Array<Record<string, unknown>>> {
  return db.query<Record<string, unknown>>(
    `select * from evaluation_experiments where ${scopeSql("", 1)} order by created_at desc limit $5`,
    [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault, Math.min(Math.max(limit, 1), 200)],
  );
}

export interface ComparisonTaskDelta {
  taskId: string;
  baselinePassed: number;
  baselineTotal: number;
  candidatePassed: number;
  candidateTotal: number;
  baselineMeanScore: number;
  candidateMeanScore: number;
  scoreDelta: number;
  passDelta: number;
  regression: boolean;
  improvement: boolean;
  baselineCostUsd: number;
  candidateCostUsd: number;
  baselineCoverage: number;
  candidateCoverage: number;
  baselineAvgDurationMs: number;
  candidateAvgDurationMs: number;
  durationDeltaMs: number;
}

export interface EvaluationComparison {
  baselineRunId: string;
  candidateRunId: string;
  comparable: boolean;
  blockers: Array<{ path: string; code: string; message: string }>;
  releaseReady: boolean;
  suite: {
    baselineSuiteId: string;
    candidateSuiteId: string;
    baselineSuiteDigest: string;
    candidateSuiteDigest: string;
    suiteChanged: boolean;
  };
  changedInputs: {
    variable: string | null;
    targetChanged: boolean;
    baselineTarget: Record<string, unknown>;
    candidateTarget: Record<string, unknown>;
    modeChanged: boolean;
    baselineMode: string;
    candidateMode: string;
  };
  missing: {
    missingInCandidate: string[];
    missingInBaseline: string[];
    trialCountDelta: number;
  };
  totals: {
    baselinePassAt1: number;
    candidatePassAt1: number;
    passAt1Delta: number;
    baselineMeanScore: number;
    candidateMeanScore: number;
    meanScoreDelta: number;
    baselineCostUsd: number;
    candidateCostUsd: number;
    costDeltaUsd: number;
    baselineTrials: number;
    candidateTrials: number;
    baselineCoverage: number;
    candidateCoverage: number;
    baselineAvgDurationMs: number;
    candidateAvgDurationMs: number;
    durationDeltaMs: number;
  };
  tasks: ComparisonTaskDelta[];
  regressions: ComparisonTaskDelta[];
  improvements: ComparisonTaskDelta[];
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function trialDurationMs(trial: Record<string, any>): number {
  const start = trial.created_at ? Date.parse(String(trial.created_at)) : NaN;
  const end = trial.completed_at ? Date.parse(String(trial.completed_at)) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.max(0, end - start);
}

function meanDurationMs(trials: Array<Record<string, any>>): number {
  if (trials.length === 0) return 0;
  return Number((trials.reduce((sum, trial) => sum + trialDurationMs(trial), 0) / trials.length).toFixed(2));
}

function summarizeTrials(
  trials: Array<Record<string, any>>,
): Map<string, { passed: number; total: number; scores: number[]; costUsd: number; durationMs: number }> {
  const byTask = new Map<string, { passed: number; total: number; scores: number[]; costUsd: number; durationMs: number }>();
  for (const trial of trials) {
    const taskId = String(trial.task_id);
    const entry = byTask.get(taskId) ?? { passed: 0, total: 0, scores: [], costUsd: 0, durationMs: 0 };
    entry.total += 1;
    if (trial.passed === true) entry.passed += 1;
    if (trial.score !== null && trial.score !== undefined) entry.scores.push(Number(trial.score));
    const summary = (trial.execution_summary ?? {}) as Record<string, any>;
    entry.costUsd += Number(summary.costUsd ?? 0) || 0;
    entry.durationMs += trialDurationMs(trial);
    byTask.set(taskId, entry);
  }
  return byTask;
}

export async function computeEvaluationComparison(
  db: Database,
  scope: CatalogScope,
  input: { baselineRunId: string; candidateRunId: string; variable?: string | null; taskIds?: string[] | null },
): Promise<EvaluationComparison> {
  const baselineRun = await loadScopedRun(db, scope, input.baselineRunId);
  const candidateRun = await loadScopedRun(db, scope, input.candidateRunId);
  const [baselineTrials, candidateTrials] = await Promise.all([
    db.query<Record<string, any>>(`select * from evaluation_trials where run_id = $1 order by trial_id asc`, [input.baselineRunId]),
    db.query<Record<string, any>>(`select * from evaluation_trials where run_id = $1 order by trial_id asc`, [input.candidateRunId]),
  ]);
  const filter = input.taskIds && input.taskIds.length ? new Set(input.taskIds) : null;
  const filterTrials = (trials: Array<Record<string, any>>) =>
    filter ? trials.filter((trial) => filter.has(String(trial.task_id))) : trials;
  const baseTrials = filterTrials(baselineTrials);
  const candTrials = filterTrials(candidateTrials);

  const blockers: ComparisonEvaluationBlocker[] = [];
  const suiteChanged =
    baselineRun.suite_id !== candidateRun.suite_id || baselineRun.suite_digest !== candidateRun.suite_digest;
  if (baselineRun.suite_id !== candidateRun.suite_id) {
    blockers.push({ path: "/suite", code: "SUITE_MISMATCH", message: "arms ran different suites" });
  } else if (suiteChanged) {
    blockers.push({
      path: "/suite",
      code: "INCOMPARABLE_SUITE",
      message: "suite revision changed between arms; controlled comparison is not comparable",
    });
  }
  if (baselineRun.status === "cancelled" || candidateRun.status === "cancelled") {
    blockers.push({ path: "/runs", code: "INCOMPLETE_RUN", message: "a cancelled arm cannot be compared for release readiness" });
  }
  if (baselineRun.status === "failed" || candidateRun.status === "failed") {
    blockers.push({ path: "/runs", code: "INVALID_EVIDENCE", message: "a failed arm cannot be compared as release-ready evidence" });
  }
  for (const [arm, trials] of [
    ["baseline", baseTrials],
    ["candidate", candTrials],
  ] as const) {
    for (const trial of trials) {
      const grades = Array.isArray(trial.grades) ? trial.grades : [];
      const unsupported = grades.some((grade: any) => grade?.status === "unsupported");
      if (trial.status !== "completed" || unsupported) {
        blockers.push({
          path: `/${arm}/trials/${String(trial.trial_id)}`,
          code: "INVALID_EVIDENCE",
          message: `${arm} trial ${String(trial.trial_id)} is not complete valid evidence (${String(trial.status)}${unsupported ? ", unsupported grader" : ""})`,
        });
      }
    }
  }

  const baseIds = new Set(baseTrials.map((trial) => String(trial.trial_id)));
  const candIds = new Set(candTrials.map((trial) => String(trial.trial_id)));
  const missingInCandidate = [...baseIds].filter((id) => !candIds.has(id)).sort();
  const missingInBaseline = [...candIds].filter((id) => !baseIds.has(id)).sort();
  if (missingInCandidate.length > 0 || missingInBaseline.length > 0) {
    blockers.push({
      path: "/trials",
      code: "MISSING_CASES",
      message: `arms have mismatched trial sets (${missingInCandidate.length} missing in candidate, ${missingInBaseline.length} missing in baseline)`,
    });
  }

  const baselineByTask = summarizeTrials(baseTrials);
  const candidateByTask = summarizeTrials(candTrials);
  const taskIds = [...new Set([...baselineByTask.keys(), ...candidateByTask.keys()])].sort();
  const tasks: ComparisonTaskDelta[] = taskIds.map((taskId) => {
    const base = baselineByTask.get(taskId) ?? { passed: 0, total: 0, scores: [], costUsd: 0, durationMs: 0 };
    const cand = candidateByTask.get(taskId) ?? { passed: 0, total: 0, scores: [], costUsd: 0, durationMs: 0 };
    const baselineMeanScore = mean(base.scores);
    const candidateMeanScore = mean(cand.scores);
    const passDelta = cand.passed - base.passed;
    const scoreDelta = Number((candidateMeanScore - baselineMeanScore).toFixed(6));
    const regression = cand.total > 0 && base.total > 0 && (passDelta < 0 || scoreDelta < 0);
    const improvement = cand.total > 0 && base.total > 0 && (passDelta > 0 || scoreDelta > 0);
    const baselineAvgDurationMs = base.total ? Number((base.durationMs / base.total).toFixed(2)) : 0;
    const candidateAvgDurationMs = cand.total ? Number((cand.durationMs / cand.total).toFixed(2)) : 0;
    return {
      taskId,
      baselinePassed: base.passed,
      baselineTotal: base.total,
      candidatePassed: cand.passed,
      candidateTotal: cand.total,
      baselineMeanScore: Number(baselineMeanScore.toFixed(6)),
      candidateMeanScore: Number(candidateMeanScore.toFixed(6)),
      scoreDelta,
      passDelta,
      regression,
      improvement,
      baselineCostUsd: Number(base.costUsd.toFixed(6)),
      candidateCostUsd: Number(cand.costUsd.toFixed(6)),
      baselineCoverage: base.total ? Number((base.scores.length / base.total).toFixed(6)) : 0,
      candidateCoverage: cand.total ? Number((cand.scores.length / cand.total).toFixed(6)) : 0,
      baselineAvgDurationMs,
      candidateAvgDurationMs,
      durationDeltaMs: Number((candidateAvgDurationMs - baselineAvgDurationMs).toFixed(2)),
    };
  });

  const basePassed = baseTrials.filter((trial) => trial.passed === true).length;
  const candPassed = candTrials.filter((trial) => trial.passed === true).length;
  const baseScores = baseTrials.map((t) => t.score).filter((s) => s !== null && s !== undefined).map(Number);
  const candScores = candTrials.map((t) => t.score).filter((s) => s !== null && s !== undefined).map(Number);
  const baselinePassAt1 = baseTrials.length ? Number((basePassed / baseTrials.length).toFixed(6)) : 0;
  const candidatePassAt1 = candTrials.length ? Number((candPassed / candTrials.length).toFixed(6)) : 0;
  const baselineMeanScore = Number(mean(baseScores).toFixed(6));
  const candidateMeanScore = Number(mean(candScores).toFixed(6));
  const baselineCostUsd = Number(baseTrials.reduce((sum, t) => sum + Number((t.execution_summary as any)?.costUsd ?? 0), 0).toFixed(6));
  const candidateCostUsd = Number(candTrials.reduce((sum, t) => sum + Number((t.execution_summary as any)?.costUsd ?? 0), 0).toFixed(6));

  const baseTarget = (baselineRun.candidate ?? {}) as Record<string, unknown>;
  const candTarget = (candidateRun.candidate ?? {}) as Record<string, unknown>;
  const targetChanged = JSON.stringify(baseTarget) !== JSON.stringify(candTarget);

  const comparable = blockers.length === 0;
  return {
    baselineRunId: input.baselineRunId,
    candidateRunId: input.candidateRunId,
    comparable,
    blockers,
    releaseReady: comparable && tasks.every((task) => !task.regression),
    suite: {
      baselineSuiteId: String(baselineRun.suite_id),
      candidateSuiteId: String(candidateRun.suite_id),
      baselineSuiteDigest: String(baselineRun.suite_digest),
      candidateSuiteDigest: String(candidateRun.suite_digest),
      suiteChanged,
    },
    changedInputs: {
      variable: input.variable ?? null,
      targetChanged,
      baselineTarget: baseTarget,
      candidateTarget: candTarget,
      modeChanged: baselineRun.mode !== candidateRun.mode,
      baselineMode: String(baselineRun.mode),
      candidateMode: String(candidateRun.mode),
    },
    missing: {
      missingInCandidate,
      missingInBaseline,
      trialCountDelta: candTrials.length - baseTrials.length,
    },
    totals: {
      baselinePassAt1,
      candidatePassAt1,
      passAt1Delta: Number((candidatePassAt1 - baselinePassAt1).toFixed(6)),
      baselineMeanScore,
      candidateMeanScore,
      meanScoreDelta: Number((candidateMeanScore - baselineMeanScore).toFixed(6)),
      baselineCostUsd,
      candidateCostUsd,
      costDeltaUsd: Number((candidateCostUsd - baselineCostUsd).toFixed(6)),
      baselineTrials: baseTrials.length,
      candidateTrials: candTrials.length,
      baselineCoverage: baseTrials.length ? Number((baseScores.length / baseTrials.length).toFixed(6)) : 0,
      candidateCoverage: candTrials.length ? Number((candScores.length / candTrials.length).toFixed(6)) : 0,
      baselineAvgDurationMs: meanDurationMs(baseTrials),
      candidateAvgDurationMs: meanDurationMs(candTrials),
      durationDeltaMs: Number((meanDurationMs(candTrials) - meanDurationMs(baseTrials)).toFixed(2)),
    },
    tasks,
    regressions: tasks.filter((task) => task.regression),
    improvements: tasks.filter((task) => task.improvement),
  };
}

type ComparisonEvaluationBlocker = { path: string; code: string; message: string };

// ---------------------------------------------------------------------------
// Scoped baselines (append-only history with revision CAS)
// ---------------------------------------------------------------------------

export function baselineScopeKey(input: { suiteId: string; agentId?: string | null }): string {
  return `suite:${input.suiteId}::agent:${input.agentId ?? "*"}`;
}

export function serializeBaseline(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    scopeKey: row.scope_key,
    revision: Number(row.revision),
    runId: row.run_id,
    suiteId: row.suite_id,
    suiteDigest: row.suite_digest,
    label: row.label,
    note: row.note ?? null,
    approvedByPrincipalId: row.approved_by_principal_id ?? null,
    isActive: row.is_active === true,
    supersededAt: row.superseded_at instanceof Date ? row.superseded_at.toISOString() : (row.superseded_at ?? null),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

export async function listBaselines(
  db: Database,
  scope: CatalogScope,
  input: { suiteId: string; agentId?: string | null },
): Promise<{ active: Record<string, unknown> | null; history: Array<Record<string, unknown>>; scopeKey: string }> {
  const scopeKey = baselineScopeKey(input);
  const rows = await db.query<Record<string, unknown>>(
    `select * from evaluation_baselines
     where ${scopeSql("", 1)} and scope_key = $5
     order by revision desc limit 100`,
    [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault, scopeKey],
  );
  const serialized = rows.map(serializeBaseline);
  return {
    active: serialized.find((row) => row.isActive === true) ?? null,
    history: serialized,
    scopeKey,
  };
}

/**
 * Promote a completed run as the active baseline for a scope. Requires an
 * expectedRevision matching the current active revision (0 when none);
 * concurrent promotions race on a per-scope advisory lock and the loser
 * gets REVISION_CONFLICT. Previous baselines are retained (superseded),
 * never deleted, and no deployment is touched.
 */
export async function promoteBaseline(
  db: Database,
  input: {
    scope: CatalogScope;
    suiteId: string;
    agentId?: string | null;
    runId: string;
    label?: string;
    note?: string;
    expectedRevision: number;
    approvedByPrincipalId: string;
  },
): Promise<{ baseline: Record<string, unknown>; replacedRevision: number | null }> {
  const run = await loadScopedRun(db, input.scope, input.runId);
  if (run.suite_id !== input.suiteId) {
    throw new CatalogError(400, "SUITE_MISMATCH", "run does not belong to this baseline scope's suite", { fieldPath: "runId" });
  }
  if (run.status !== "completed") {
    throw new CatalogError(409, "RUN_NOT_COMPLETED", `run status is "${String(run.status)}"; only completed runs can become baselines`, { fieldPath: "runId" });
  }
  const scopeKey = baselineScopeKey(input);
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new CatalogError(400, "REVISION_REQUIRED", "expectedRevision (non-negative integer) is required", { fieldPath: "expectedRevision" });
  }
  return db.tx(async (client) => {
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [
      `evaluation-baseline:${input.scope.tenantId}:${input.scope.projectId ?? ""}:${input.scope.environmentId ?? ""}:${scopeKey}`,
    ]);
    const current = await client.query<Record<string, unknown>>(
      `select * from evaluation_baselines
       where ${scopeSql("", 1)} and scope_key = $5
       order by revision desc limit 1
       for update`,
      [input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault, scopeKey],
    );
    const latest = current.rows[0];
    const currentRevision = latest ? Number(latest.revision) : 0;
    if (input.expectedRevision !== currentRevision) {
      throw new CatalogError(409, "REVISION_CONFLICT", "baseline changed concurrently; reload history and retry", {
        fieldPath: "expectedRevision",
        details: { currentRevision },
      });
    }
    if (latest) {
      await client.query(
        `update evaluation_baselines set is_active = false, superseded_at = now() where id = $1`,
        [latest.id],
      );
    }
    const revision = currentRevision + 1;
    const inserted = await client.query<Record<string, unknown>>(
      `insert into evaluation_baselines(
         id, tenant_id, project_id, environment_id, scope_key, revision, run_id, suite_id, suite_digest,
         label, note, approved_by_principal_id, is_active
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, true)
       returning *`,
      [
        randomUUID(),
        input.scope.tenantId,
        input.scope.projectId,
        input.scope.environmentId,
        scopeKey,
        revision,
        input.runId,
        input.suiteId,
        String(run.suite_digest),
        input.label ?? `baseline r${revision}`,
        input.note ?? null,
        input.approvedByPrincipalId,
      ],
    );
    return {
      baseline: serializeBaseline(inserted.rows[0]!),
      replacedRevision: latest ? currentRevision : null,
    };
  });
}
