import { createHash } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import { canonicalManifestJson } from "../applications.js";
import {
  getCatalogRevision,
} from "./catalog.js";
import type { CatalogScope } from "./catalog.js";

/**
 * Budgeted evaluation preview (AGT-63): a read-only compiler adapter and
 * binding resolver. Preview produces no model calls, deployments,
 * credentials or production sessions; it returns trial counts, isolation
 * mode, the approved identity, budget/pricing coverage, capability gaps
 * with precise per-field blockers, an expiry, and a digest that admission
 * (AGT-64) recomputes to detect staleness.
 */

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
  mode: "mock" | "sandbox";
  isolationMode: "mock" | "sandbox-test-deployment";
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

export async function previewEvaluation(
  db: Database,
  input: {
    scope: CatalogScope;
    principalId: string;
    suiteId: string;
    revision?: number;
    mode: "mock" | "sandbox";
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
  let expandedTasks = 0;
  for (const [index, taskRaw] of tasks.entries()) {
    const task = asRecord(taskRaw);
    const ref = asRecord(task.datasetRef);
    const datasetName = typeof ref.name === "string" ? ref.name : undefined;
    if (datasetName) {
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
        expandedTasks += Array.isArray(foundLoose.payload.rows) ? Math.max(1, foundLoose.payload.rows.length) : 1;
        continue;
      }
      const dsRevision = await db.one<{ payload: { rows?: unknown[] } }>(
        `select payload from evaluation_dataset_revisions
         where dataset_id = $1 and tenant_id = $2 order by (status = 'published') desc, revision desc limit 1`,
        [found.id, input.scope.tenantId],
      );
      expandedTasks += Array.isArray(dsRevision?.payload?.rows) ? Math.max(1, dsRevision.payload.rows.length) : 1;
    } else {
      expandedTasks += 1;
    }
  }
  const trialCount = expandedTasks * Math.max(1, repeat);

  // --- candidate resolution (sandbox binds a version; mock binds nothing) ---
  let candidate: EvaluationPreview["candidate"] = null;
  const isolationMode: EvaluationPreview["isolationMode"] = input.mode === "mock" ? "mock" : "sandbox-test-deployment";
  const target = input.target ?? {};
  if (input.mode === "mock" && (target.deploymentId || target.versionId)) {
    blockers.push(blocker("/target", "TARGET_MODE_CONFLICT", "mock mode does not bind a deployment candidate; remove deploymentId/versionId or use sandbox mode"));
  }
  if (input.mode === "sandbox" && !target.agentId && !target.deploymentId && !target.versionId) {
    blockers.push(blocker("/target", "TARGET_REQUIRED", "sandbox mode requires an agent, deployment or version to bind", "Provide target.agentId, target.deploymentId or target.versionId"));
  }
  let candidateConfig: Record<string, any> = {};
  let candidateModel = "";
  if (input.mode === "sandbox" && (target.agentId || target.deploymentId || target.versionId)) {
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

  // --- capability gaps ---
  const requiredCaps = new Set<string>();
  const gaps: EvaluationPreview["capabilities"]["gaps"] = [];
  const targetCaps: Record<string, boolean> = {
    transcript: true,
    toolCalls: Boolean(candidateConfig.tools?.length || candidateConfig.toolIds?.length || candidateConfig.toolRefs?.length),
    multiTurn: true,
    mcpEndpoint: false,
    approvals: Boolean(candidateConfig.approvalPolicy),
    cost: Boolean(candidateConfig.limits?.maxCostUsd),
    judge: false,
    outcomeState: input.mode === "mock",
  };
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
  const pricingCovered = input.mode === "mock" || pricedModels.has(candidateModel.toLowerCase()) || candidateModel.includes("mock") || candidateModel.includes("fixture");
  if (hardLimit && !pricingCovered) {
    blockers.push(blocker("/budget", "UNKNOWN_BILLING", `model "${candidateModel || "candidate"}" has no known pricing under a hard budget`, "Use a priced model, remove the hard limit, or run in mock mode"));
  } else if (!pricingCovered && candidate) {
    warnings.push({ path: "/budget", code: "PRICING_UNCOVERED", message: `model "${candidateModel}" pricing is not covered; cost will be metered after execution` });
  }
  const estimatedUsd = pricingCovered ? 0 : null;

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
    capabilities: { required: [...requiredCaps].sort(), gaps },
    blockers,
    warnings,
    expiresAt,
    scope: { tenantId: input.scope.tenantId, projectId: input.scope.projectId, environmentId: input.scope.environmentId },
  };
}
