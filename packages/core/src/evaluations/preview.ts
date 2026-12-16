import { createHash } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import { canonicalManifestJson } from "../applications.js";
import {
  getCatalogRevision,
} from "./catalog.js";
import type { CatalogScope } from "./catalog.js";
import {
  sandboxCapabilityPolicy,
  sandboxMemoryRequirementPaths,
  validateReplayAvailability,
  type ReplayObservation,
  type SandboxCapabilityPolicy,
} from "./isolation.js";

/**
 * Budgeted evaluation preview (AGT-63): a read-only compiler adapter and
 * binding resolver. Preview produces no model calls, deployments,
 * credentials or production sessions; it returns trial counts, isolation
 * mode, the approved identity, budget/pricing coverage, capability gaps
 * with precise per-field blockers, an expiry, and a digest that admission
 * (AGT-64) recomputes to detect staleness.
 *
 * AGT-73 extends preview with replay (sanitized recorded observations, pure
 * regrade) and sandbox isolation policy (local safe tools only, no isolated
 * memory capability).
 */

export type EvaluationMode = "mock" | "sandbox" | "replay";
export type EvaluationIsolationMode = "mock" | "sandbox-test-deployment" | "replay-recorded";

export interface EvaluationPreviewBlocker {
  path: string;
  code: string;
  message: string;
  remedy?: string;
}

export interface EvaluationPreview {
  previewDigest: string;
  exploratory: boolean;
  suite: { id: string; name: string; revision: number; digest: string; status: string };
  candidate: {
    agentId: string;
    agentName: string;
    deploymentId: string | null;
    versionId: string;
    version: number;
    pointerActive: boolean;
  } | null;
  mode: EvaluationMode;
  isolationMode: EvaluationIsolationMode;
  replayOfRunId: string | null;
  isolation: {
    mode: EvaluationIsolationMode;
    memory: boolean;
    replayOfRunId: string | null;
    sourceRunDigest: string | null;
    allowTools?: string[];
    blockedTools?: string[];
  };
  approvedIdentity: string;
  trialCount: number;
  taskCount: number;
  repeat: number;
  maxConcurrent: number;
  budget: {
    currency: string;
    limitMinor: number | null;
    limitUsd: number | null;
    hardLimit: boolean;
    estimatedUsd: number | null;
    pricingCovered: boolean;
  };
  capabilities: {
    required: string[];
    gaps: Array<{ capability: string; taskId: string; graderIndex: number }>;
    memory: boolean;
  };
  blockers: EvaluationPreviewBlocker[];
  warnings: Array<{ path: string; code: string; message: string }>;
  expiresAt: string;
  scope: { tenantId: string; projectId: string | null; environmentId: string | null };
}

const GRADER_CAPABILITIES: Record<string, string[]> = {
  tool_calls: ["toolCalls"],
  approval_behavior: ["approvals"],
  outcome_state: ["outcomeState"],
  effect_receipts: ["outcomeState"],
  llm_rubric: ["judge"],
};

function blocker(path: string, code: string, message: string, remedy?: string): EvaluationPreviewBlocker {
  return { path, code, message, ...(remedy ? { remedy } : {}) };
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};
}

function replaySourceRunDigest(
  sourceRun: Record<string, unknown>,
  observations: Map<string, ReplayObservation>,
): string {
  const trialDigests = [...observations.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([trialId, observation]) => ({
      trialId,
      finalOutput: observation.finalOutput,
      assistantTranscript: observation.assistantTranscript,
      toolCalls: observation.toolCalls,
      outcomeState: observation.outcomeState,
      ...(observation.metrics ? { metrics: observation.metrics } : {}),
    }));
  return createHash("sha256")
    .update(
      canonicalManifestJson({
        id: sourceRun.id ?? null,
        tenantId: sourceRun.tenant_id ?? null,
        projectId: sourceRun.project_id ?? null,
        environmentId: sourceRun.environment_id ?? null,
        suiteId: sourceRun.suite_id ?? null,
        suiteRevision: sourceRun.suite_revision ?? null,
        suiteDigest: sourceRun.suite_digest ?? null,
        definitionDigest: sourceRun.definition_digest ?? null,
        previewDigest: sourceRun.preview_digest ?? null,
        payloadHash: sourceRun.payload_hash ?? null,
        mode: sourceRun.mode ?? null,
        candidate: sourceRun.candidate ?? {},
        completedAt:
          sourceRun.completed_at instanceof Date
            ? sourceRun.completed_at.toISOString()
            : sourceRun.completed_at ?? null,
        trials: trialDigests,
      }),
    )
    .digest("hex");
}

export async function previewEvaluation(
  db: Database,
  input: {
    scope: CatalogScope;
    principalId: string;
    suiteId: string;
    revision?: number;
    mode: EvaluationMode;
    replayOfRunId?: string;
    target?: { agentId?: string; deploymentId?: string; versionId?: string };
    repeat?: number;
    maxConcurrent?: number;
    budget?: { currency?: string; limitMinor?: number; limitUsd?: number; hardLimit?: boolean };
    now?: Date;
  },
): Promise<EvaluationPreview> {
  const blockers: EvaluationPreviewBlocker[] = [];
  const warnings: Array<{ path: string; code: string; message: string }> = [];
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
  const repeat = input.repeat ?? 1;
  const maxConcurrent = input.maxConcurrent ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) {
    blockers.push(blocker("/repeat", "INVALID_REPEAT", "repeat must be an integer between 1 and 100"));
  }
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 50) {
    blockers.push(blocker("/maxConcurrent", "INVALID_CONCURRENCY", "maxConcurrent must be an integer between 1 and 50"));
  }

  const { resource, revision } = await getCatalogRevision(db, "suite", input.scope, input.suiteId, input.revision);
  const payload = asRecord(revision.payload);
  const tasks = Array.isArray(payload.tasks) ? payload.tasks : [];

  // --- trial count expansion (dataset rows multiply tasks) ---
  const datasetsByName = new Map<string, { rows: Array<Record<string, any>> }>();
  let expandedTasks = 0;
  for (const [index, taskRaw] of tasks.entries()) {
    const task = asRecord(taskRaw);
    const ref = asRecord(task.datasetRef);
    const datasetName = typeof ref.name === "string" ? ref.name : undefined;
    if (datasetName) {
      if (!datasetsByName.has(datasetName)) {
        const found = await db.one<{ id: string }>(
          `select d.id from evaluation_datasets d
           join evaluation_dataset_revisions r on r.dataset_id = d.id
           where d.tenant_id = $1 and coalesce(d.project_id, '') = $2 and coalesce(d.environment_id, '') = $3
             and d.name = $4 and d.archived_at is null
           order by (r.status = 'published') desc, r.revision desc limit 1`,
          [input.scope.tenantId, input.scope.projectId ?? "", input.scope.environmentId ?? "", datasetName],
        ).catch(() => undefined);
        if (!found) {
          const foundLoose = await db.one<{ payload: { rows?: unknown[] } }>(
            `select r.payload from evaluation_datasets d
             join evaluation_dataset_revisions r on r.dataset_id = d.id
             where d.tenant_id = $1 and d.name = $2 and d.archived_at is null
             order by (r.status = 'published') desc, r.revision desc limit 1`,
            [input.scope.tenantId, datasetName],
          ).catch(() => undefined);
          if (!foundLoose) {
            blockers.push(blocker(`/tasks/${index}/datasetRef`, "DANGLING_DATASET_REF", `dataset "${datasetName}" was not found in this scope`, "Attach the dataset to this project/environment or remove the reference."));
            expandedTasks += 1;
            continue;
          }
          const rows = Array.isArray(foundLoose.payload?.rows)
            ? (foundLoose.payload.rows as Array<Record<string, any>>)
            : [];
          datasetsByName.set(datasetName, { rows });
          expandedTasks += Math.max(1, rows.length);
          continue;
        }
        const dsRevision = await db.one<{ payload: { rows?: unknown[] } }>(
          `select payload from evaluation_dataset_revisions
           where dataset_id = $1 and tenant_id = $2 order by (status = 'published') desc, revision desc limit 1`,
          [found.id, input.scope.tenantId],
        );
        const rows = Array.isArray(dsRevision?.payload?.rows)
          ? (dsRevision.payload.rows as Array<Record<string, any>>)
          : [];
        datasetsByName.set(datasetName, { rows });
        expandedTasks += Math.max(1, rows.length);
        continue;
      }
      const rows = datasetsByName.get(datasetName)?.rows ?? [];
      expandedTasks += Math.max(1, rows.length);
    } else {
      expandedTasks += 1;
    }
  }
  const trialCount = expandedTasks * Math.max(1, repeat);

  // --- replay source validation (AGT-73): sanitized recorded observations ---
  let replaySourceRun: Record<string, any> | undefined;
  let sourceRunDigest: string | null = null;
  let replayOfRunId: string | null = null;
  if (input.mode === "replay") {
    replayOfRunId =
      typeof input.replayOfRunId === "string" && input.replayOfRunId.trim()
        ? input.replayOfRunId.trim()
        : null;
    if (!replayOfRunId) {
      blockers.push(
        blocker(
          "/replayOfRunId",
          "REPLAY_TARGET_REQUIRED",
          "replay mode requires replayOfRunId referencing a completed evaluation run",
          "Provide replayOfRunId from a completed evaluation run in this scope",
        ),
      );
    } else {
      const sourceRun = await db
        .one<Record<string, any>>(
          `select * from evaluation_runs
           where id = $1 and tenant_id = $2
             and coalesce(project_id, '') = $3 and coalesce(environment_id, '') = $4
           limit 1`,
          [
            replayOfRunId,
            input.scope.tenantId,
            input.scope.projectId ?? "",
            input.scope.environmentId ?? "",
          ],
        )
        .catch(() => undefined);
      if (!sourceRun) {
        blockers.push(
          blocker(
            "/replayOfRunId",
            "REPLAY_TARGET_NOT_FOUND",
            `replay source run "${replayOfRunId}" was not found in this scope`,
            "Provide a completed evaluation run ID from the same project and environment",
          ),
        );
      } else {
        const status = String(sourceRun.status ?? "");
        const invalidated =
          Boolean(sourceRun.invalidated_at) ||
          sourceRun.invalidated === true ||
          status === "invalidated";
        if (status !== "completed" || invalidated) {
          blockers.push(
            blocker(
              "/replayOfRunId",
              "REPLAY_TARGET_NOT_COMPLETED",
              `replay source run "${replayOfRunId}" must be completed and not invalidated (status "${status || "unknown"}")`,
              "Wait for the source run to complete or select a completed, non-invalidated run",
            ),
          );
        } else {
          replaySourceRun = sourceRun;
          const sourceTrials = await db
            .query<Record<string, any>>(
              `select id, trial_id, task_id, trial, status, execution_summary, replay_observations
               from evaluation_trials
               where run_id = $1 and tenant_id = $2
               order by trial_id asc`,
              [String(sourceRun.id), input.scope.tenantId],
            )
            .catch(() => []);
          const availability = validateReplayAvailability({
            suitePayload: payload,
            datasetsByName,
            repeat,
            sourceTrials,
          });
          for (const trialId of availability.missingTrialIds) {
            blockers.push(
              blocker(
                `/replay/${trialId}`,
                "REPLAY_OBSERVATION_MISSING",
                `replay observation for trial "${trialId}" is missing from source run ${replayOfRunId}`,
                "Re-run the source evaluation with finalOutput, assistantTranscript, toolCalls and outcomeState captured for every trial, or provide structured replayObservations",
              ),
            );
          }
          sourceRunDigest = replaySourceRunDigest(sourceRun, availability.observations);
        }
      }
    }
  }

  // --- candidate resolution (sandbox binds a version; mock binds nothing) ---
  let candidate: EvaluationPreview["candidate"] = null;
  const isolationMode: EvaluationIsolationMode =
    input.mode === "mock"
      ? "mock"
      : input.mode === "replay"
        ? "replay-recorded"
        : "sandbox-test-deployment";
  const target: { agentId?: string; deploymentId?: string; versionId?: string } = {
    ...(input.target ?? {}),
  };
  if (
    input.mode === "replay" &&
    replaySourceRun &&
    !target.agentId &&
    !target.deploymentId &&
    !target.versionId
  ) {
    const sourceCandidate = asRecord(replaySourceRun.candidate);
    if (typeof sourceCandidate.agentId === "string" && sourceCandidate.agentId) {
      target.agentId = sourceCandidate.agentId;
    }
    if (typeof sourceCandidate.versionId === "string" && sourceCandidate.versionId) {
      target.versionId = sourceCandidate.versionId;
    }
    if (!target.agentId && !target.versionId) {
      blockers.push(
        blocker(
          "/target",
          "TARGET_REQUIRED",
          "replay source run has no bound candidate and no target was provided",
          "Provide target.agentId/versionId or replay a run with a bound candidate",
        ),
      );
    }
  }
  if (input.mode === "mock" && target.deploymentId) {
    blockers.push(blocker("/target", "TARGET_MODE_CONFLICT", "mock mode binds a version, not an existing deployment; remove deploymentId or use sandbox mode"));
  }
  if (input.mode === "sandbox" && !target.agentId && !target.deploymentId && !target.versionId) {
    blockers.push(blocker("/target", "TARGET_REQUIRED", "sandbox mode requires an agent, deployment or version to bind", "Provide target.agentId, target.deploymentId or target.versionId"));
  }
  let candidateConfig: Record<string, any> = {};
  let candidateModel = "";
  if (target.agentId || target.deploymentId || target.versionId) {
    let deploymentRow: { id: string; agent_id: string; version_id: string; tenant_id: string; project_id: string | null; environment_id: string | null } | undefined;
    let agentId = target.agentId;
    if (target.deploymentId) {
      deploymentRow = await db.one(
        `select id, agent_id, version_id, tenant_id, project_id, environment_id from deployments where id = $1 and tenant_id = $2`,
        [target.deploymentId, input.scope.tenantId],
      );
      if (!deploymentRow) {
        blockers.push(blocker("/target/deploymentId", "DEPLOYMENT_NOT_FOUND", "deployment was not found in this workspace"));
      } else {
        agentId = deploymentRow.agent_id;
      }
    }
    if (!agentId && target.versionId) {
      const versionRow = await db.one<{ agent_id: string }>(
        `select agent_id from agent_versions where id = $1`,
        [target.versionId],
      );
      agentId = versionRow?.agent_id;
      if (!agentId) {
        blockers.push(blocker("/target/versionId", "VERSION_NOT_FOUND", "agent version was not found"));
      }
    }
    if (agentId && !deploymentRow && !target.versionId) {
      const pointer = await db.one<{ deployment_id: string }>(
        `select deployment_id from environment_pointers
         where tenant_id = $1 and agent_id = $2 and coalesce(project_id, '') = $3 and coalesce(environment_id, '') = $4`,
        [input.scope.tenantId, agentId, input.scope.projectId ?? "", input.scope.environmentId ?? ""],
      );
      if (pointer) {
        deploymentRow = await db.one(
          `select id, agent_id, version_id, tenant_id, project_id, environment_id from deployments where id = $1 and tenant_id = $2`,
          [pointer.deployment_id, input.scope.tenantId],
        );
      }
    }
    if (agentId && !deploymentRow && !target.versionId) {
      deploymentRow = await db.one(
        `select id, agent_id, version_id, tenant_id, project_id, environment_id from deployments
         where agent_id = $1 and tenant_id = $2
           and ((project_id = $3 and environment_id = $4) or ($5::boolean and project_id is null and environment_id is null))
         order by created_at desc limit 1`,
        [agentId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
      );
    }
    let versionId = target.versionId ?? deploymentRow?.version_id;
    if (agentId && !versionId) {
      const latest = await db.one<{ id: string }>(
        `select id from agent_versions where agent_id = $1 order by version desc limit 1`,
        [agentId],
      );
      versionId = latest?.id;
    }
    if (agentId && versionId) {
      const versionRow = await db.one<{ id: string; agent_id: string; version: number; config: Record<string, any> }>(
        `select id, agent_id, version, config from agent_versions where id = $1 and agent_id = $2`,
        [versionId, agentId],
      );
      const agentRow = await db.one<{ id: string; name: string }>(
        `select id, name from agents where id = $1 and tenant_id = $2`,
        [agentId, input.scope.tenantId],
      );
      if (!versionRow || !agentRow) {
        blockers.push(blocker("/target", "TARGET_NOT_FOUND", "candidate agent/version was not found in this workspace"));
      } else {
        candidateConfig = versionRow.config ?? {};
        candidateModel = String(asRecord(candidateConfig.model).model ?? "");
        const pointerRow = await db.one<{ deployment_id: string }>(
          `select deployment_id from environment_pointers
           where tenant_id = $1 and agent_id = $2 and coalesce(project_id, '') = $3 and coalesce(environment_id, '') = $4`,
          [input.scope.tenantId, agentId, input.scope.projectId ?? "", input.scope.environmentId ?? ""],
        );
        const pointerActive = Boolean(deploymentRow && pointerRow && String(pointerRow.deployment_id) === String(deploymentRow.id));
        if (pointerActive) {
          blockers.push(blocker("/target/deploymentId", "PRODUCTION_TARGET_FORBIDDEN", "sandbox previews cannot bind the pointer-active production deployment", "Bind a version and let admission create an isolated test deployment"));
        }
        candidate = {
          agentId,
          agentName: agentRow.name,
          deploymentId: deploymentRow && !pointerActive ? deploymentRow.id : null,
          versionId: versionRow.id,
          version: Number(versionRow.version),
          pointerActive,
        };
      }
    } else if (agentId) {
      blockers.push(blocker("/target", "TARGET_NOT_FOUND", "candidate agent has no resolvable version"));
    }
  }

  // --- sandbox isolation policy (AGT-73) ---
  const sandboxPolicy: SandboxCapabilityPolicy | undefined =
    input.mode === "sandbox" ? sandboxCapabilityPolicy(candidateConfig, payload) : undefined;
  if (sandboxPolicy?.blockedMemoryReason) {
    const memoryPaths = sandboxMemoryRequirementPaths(candidateConfig, payload);
    const effectivePaths = memoryPaths.length > 0 ? memoryPaths : ["/target/memory"];
    for (const path of effectivePaths) {
      blockers.push(
        blocker(
          path,
          "MEMORY_ISOLATION_UNAVAILABLE",
          sandboxPolicy.blockedMemoryReason,
          "Remove the memory requirement or wait for isolated per-trial memory support before running in sandbox mode",
        ),
      );
    }
  }
  if (sandboxPolicy) {
    for (const toolName of sandboxPolicy.blockedTools ?? []) {
      warnings.push({
        path: `/target/tools/${toolName}`,
        code: "SANDBOX_TOOL_BLOCKED",
        message: `tool "${toolName}" is blocked during sandbox evaluation isolation; only local deterministic echo/builtin safe tools are permitted`,
      });
    }
  }

  // --- capability gaps ---
  let judgeAvailable: boolean;
  try {
    const judgeRow = await db.one<{ id: string }>(
      `select c.id from evaluation_judge_connections c
       where c.tenant_id = $1 and coalesce(c.project_id,'') = coalesce($2::text,'')
         and coalesce(c.environment_id,'') = coalesce($3::text,'')
         and c.enabled = true
         and exists (
           select 1 from evaluation_judge_calibrations cal
           where cal.judge_connection_id = c.id
             and cal.status = 'qualified'
             and cal.invalidated_at is null
             and cal.connection_config_digest = c.config_digest
         )
       limit 1`,
      [input.scope.tenantId, input.scope.projectId ?? null, input.scope.environmentId ?? null],
    );
    judgeAvailable = Boolean(judgeRow);
  } catch {
    judgeAvailable = false;
  }
  const requiredCaps = new Set<string>();
  if (sandboxPolicy?.blockedMemoryReason) requiredCaps.add("memory");
  const gaps: EvaluationPreview["capabilities"]["gaps"] = [];
  const targetCaps: Record<string, boolean> = {
    transcript: true,
    toolCalls: Boolean(candidateConfig.tools?.length || candidateConfig.toolIds?.length || candidateConfig.toolRefs?.length),
    multiTurn: true,
    mcpEndpoint: false,
    approvals: Boolean(candidateConfig.approvalPolicy),
    cost: Boolean(candidateConfig.limits?.maxCostUsd),
    judge: judgeAvailable,
    outcomeState: input.mode === "mock" || input.mode === "replay",
  };
  if (input.mode === "replay") {
    targetCaps.transcript = true;
    targetCaps.toolCalls = true;
    targetCaps.multiTurn = true;
    targetCaps.outcomeState = true;
  }
  if (!candidate && input.mode === "mock") {
    targetCaps.toolCalls = true;
    targetCaps.approvals = true;
  }
  tasks.forEach((taskRaw: any, taskIndex: number) => {
    const task = asRecord(taskRaw);
    const graders = Array.isArray(task.graders) ? task.graders : [];
    graders.forEach((graderRaw: any, graderIndex: number) => {
      const grader = asRecord(graderRaw);
      const caps = GRADER_CAPABILITIES[String(grader.type)] ?? [];
      if (grader.type === "transcript_limits") {
        if (grader.maxCostUsd !== undefined) caps.push("cost");
        if (grader.maxToolCalls !== undefined) caps.push("toolCalls");
      }
      if (grader.type === "text" && grader.scope === "all_assistant") caps.push("transcript");
      for (const capability of caps) {
        requiredCaps.add(capability);
        if (!targetCaps[capability]) {
          const required = grader.hardGate === true || task.critical === true || grader.required !== false;
          gaps.push({ capability, taskId: String(task.id ?? taskIndex), graderIndex });
          if (required) {
            blockers.push(blocker(
              `/tasks/${task.id ?? taskIndex}/graders/${graderIndex}`,
              "UNSUPPORTED_CAPABILITY",
              `${String(grader.type)} grader requires the "${capability}" capability, which the resolved candidate does not expose`,
              "Use a capable candidate or mark the grader optional",
            ));
          } else {
            warnings.push({ path: `/tasks/${task.id ?? taskIndex}/graders/${graderIndex}`, code: "UNSUPPORTED_OPTIONAL_GRADER", message: `${String(grader.type)} grader requires the "${capability}" capability; skipping optional grader` });
          }
        }
      }
    });
  });

  // --- budget + pricing coverage ---
  const budgetInput = input.budget ?? {};
  const limitMinor = typeof budgetInput.limitMinor === "number" ? Math.trunc(budgetInput.limitMinor) : null;
  const limitUsd = limitMinor !== null ? limitMinor / 100 : typeof budgetInput.limitUsd === "number" ? budgetInput.limitUsd : null;
  const hardLimit = budgetInput.hardLimit === true || limitUsd !== null;
  const pricedModels = new Set(["deterministic", "mock", "fixture"]);
  const pricingCovered =
    input.mode === "mock" ||
    input.mode === "replay" ||
    pricedModels.has(candidateModel.toLowerCase()) ||
    candidateModel.includes("mock") ||
    candidateModel.includes("fixture");
  if (hardLimit && !pricingCovered) {
    blockers.push(blocker("/budget", "UNKNOWN_BILLING", `model "${candidateModel || "candidate"}" has no known pricing under a hard budget`, "Use a priced model, remove the hard limit, or run in mock mode"));
  } else if (!pricingCovered && candidate) {
    warnings.push({ path: "/budget", code: "PRICING_UNCOVERED", message: `model "${candidateModel}" pricing is not covered; cost will be metered after execution` });
  }
  const estimatedUsd = pricingCovered ? 0 : null;

  const isolation: EvaluationPreview["isolation"] = {
    mode: isolationMode,
    memory: false,
    replayOfRunId: input.mode === "replay" ? replayOfRunId : null,
    sourceRunDigest: input.mode === "replay" ? sourceRunDigest : null,
    ...(sandboxPolicy
      ? {
          allowTools: sandboxPolicy.allowTools ?? [],
          blockedTools: sandboxPolicy.blockedTools ?? [],
        }
      : {}),
  };
  const digestPayload = {
    suiteDigest: revision.digest,
    candidate: candidate
      ? { agentId: candidate.agentId, deploymentId: candidate.deploymentId, versionId: candidate.versionId }
      : null,
    mode: input.mode,
    repeat,
    maxConcurrent,
    budget: { limitMinor, limitUsd, hardLimit },
    scope: { tenantId: input.scope.tenantId, projectId: input.scope.projectId, environmentId: input.scope.environmentId },
    trialCount,
    ...(input.mode === "replay" ? { replayOfRunId, sourceRunDigest } : {}),
  };
  const previewDigest = createHash("sha256").update(canonicalManifestJson(digestPayload)).digest("hex");

  return {
    previewDigest,
    exploratory: revision.status !== "published",
    suite: {
      id: String(resource.id),
      name: String(resource.name),
      revision: Number(revision.revision),
      digest: String(revision.digest),
      status: String(revision.status),
    },
    candidate,
    mode: input.mode,
    isolationMode,
    replayOfRunId,
    isolation,
    approvedIdentity: input.principalId,
    trialCount,
    taskCount: tasks.length,
    repeat,
    maxConcurrent,
    budget: {
      currency: budgetInput.currency ?? "USD",
      limitMinor,
      limitUsd,
      hardLimit,
      estimatedUsd,
      pricingCovered,
    },
    capabilities: { required: [...requiredCaps].sort(), gaps, memory: false },
    blockers,
    warnings,
    expiresAt,
    scope: { tenantId: input.scope.tenantId, projectId: input.scope.projectId, environmentId: input.scope.environmentId },
  };
}
