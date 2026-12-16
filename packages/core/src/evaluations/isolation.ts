import { createHash } from "node:crypto";
import type { ToolConfig } from "../../../contracts/src/types.js";
import {
  expandEvaluationTrials,
  gradeLocalTrial,
  type ExpandedTrialSpec,
  type LocalGrade,
} from "./runs.js";

/**
 * AGT-73: replay and sandbox isolation primitives.
 *
 * Replay regrades sanitized recorded observations without invoking a model or
 * any target tool. A trial whose recording lacks the required observation
 * fields is reported as missing and fails closed at preview/admission.
 *
 * Sandbox capability policy classifies candidate tools against a local-only
 * allowlist (deterministic echo and builtin safe tools). HTTP, MCP, managed,
 * credentialed, frontend, interaction and outbound tools are blocked. The
 * isolated memory capability is unavailable, so any required memory contract
 * blocks sandbox evaluation.
 */

export class IsolationError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "IsolationError";
    this.code = code;
    this.details = details;
  }
}

export interface ReplayObservation {
  finalOutput: string;
  assistantTranscript: string;
  toolCalls: Array<{ name: string; arguments?: Record<string, unknown>; status?: string }>;
  outcomeState: Record<string, unknown>;
  grades?: unknown;
  metrics?: { costUsd?: number; totalTokens?: number };
}

export interface ReplayAvailability {
  observations: Map<string, ReplayObservation>;
  missingTrialIds: string[];
}

export interface ReplayGradeResult {
  grades: LocalGrade[];
  score: number;
  passed: boolean;
  hardGateViolations: number;
}

export interface SandboxCapabilityPolicy {
  blockedMemoryReason?: string;
  allowTools?: string[];
  blockedTools?: string[];
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

function parseJsonRecord(value: unknown): Record<string, any> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, any>;
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, any>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function normalizeObservation(
  candidate: Record<string, any>,
  outer: Record<string, any>,
): ReplayObservation | undefined {
  const { finalOutput, assistantTranscript, toolCalls: rawToolCalls, outcomeState } = candidate;
  if (typeof finalOutput !== "string") return undefined;
  if (typeof assistantTranscript !== "string") return undefined;
  if (!Array.isArray(rawToolCalls)) return undefined;
  if (!outcomeState || typeof outcomeState !== "object" || Array.isArray(outcomeState)) {
    return undefined;
  }
  const toolCalls: ReplayObservation["toolCalls"] = [];
  for (const call of rawToolCalls) {
    if (!call || typeof call !== "object" || Array.isArray(call)) return undefined;
    const record = call as Record<string, any>;
    if (typeof record.name !== "string" || !record.name) return undefined;
    const args =
      record.arguments && typeof record.arguments === "object" && !Array.isArray(record.arguments)
        ? (record.arguments as Record<string, unknown>)
        : undefined;
    toolCalls.push({
      name: record.name,
      ...(args !== undefined ? { arguments: args } : {}),
      ...(typeof record.status === "string" ? { status: record.status } : {}),
    });
  }
  const metricsRecord = asRecord(candidate.metrics ?? outer.metrics);
  const costUsd =
    typeof metricsRecord.costUsd === "number"
      ? metricsRecord.costUsd
      : typeof outer.costUsd === "number"
        ? outer.costUsd
        : typeof candidate.costUsd === "number"
          ? candidate.costUsd
          : undefined;
  const totalTokens =
    typeof metricsRecord.totalTokens === "number"
      ? metricsRecord.totalTokens
      : typeof outer.totalTokens === "number"
        ? outer.totalTokens
        : typeof candidate.totalTokens === "number"
          ? candidate.totalTokens
          : undefined;
  const metrics: ReplayObservation["metrics"] = {
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
  const grades = candidate.grades ?? outer.grades;
  return {
    finalOutput,
    assistantTranscript,
    toolCalls,
    outcomeState: outcomeState as Record<string, unknown>,
    ...(grades !== undefined ? { grades } : {}),
    ...(Object.keys(metrics).length > 0 ? { metrics } : {}),
  };
}

/**
 * Extract a complete replay observation from a trial row or execution summary.
 * Accepts either direct fields (finalOutput/assistantTranscript/toolCalls/
 * outcomeState) or a structured `replayObservations` / `replay_observations`
 * object. Returns undefined when any required observation field is missing so
 * callers fail closed instead of inferring an observation.
 */
export function extractReplayObservations(input: unknown): ReplayObservation | undefined {
  const record = parseJsonRecord(input);
  if (!record) return undefined;
  const rawSummary =
    record.execution_summary !== undefined
      ? record.execution_summary
      : record.executionSummary !== undefined
        ? record.executionSummary
        : undefined;
  const summary = rawSummary !== undefined ? parseJsonRecord(rawSummary) ?? {} : record;

  const nestedCandidates: Array<Record<string, any>> = [];
  for (const value of [
    record.replay_observations,
    record.replayObservations,
    summary.replayObservations,
    summary.replay_observations,
  ]) {
    const parsed = parseJsonRecord(value);
    if (parsed) nestedCandidates.push(parsed);
  }
  for (const candidate of nestedCandidates) {
    const normalized = normalizeObservation(candidate, summary);
    if (normalized) return normalized;
  }
  const direct = normalizeObservation(summary, summary);
  if (direct) return direct;
  if (summary !== record) {
    return normalizeObservation(record, summary);
  }
  return undefined;
}

export function buildReplayObservationMap(
  trials: ReadonlyArray<Record<string, unknown>>,
): Map<string, ReplayObservation> {
  const observations = new Map<string, ReplayObservation>();
  for (const trial of trials) {
    const row = asRecord(trial);
    const trialId =
      typeof row.trial_id === "string" && row.trial_id.trim()
        ? row.trial_id.trim()
        : typeof row.trialId === "string" && row.trialId.trim()
          ? row.trialId.trim()
          : undefined;
    if (!trialId) continue;
    const observation = extractReplayObservations(row);
    if (observation) observations.set(trialId, observation);
  }
  return observations;
}

/**
 * Expand the suite exactly as a run would and check that every expected trial
 * has a complete recorded observation in the source run's trials.
 */
export function validateReplayAvailability(input: {
  suitePayload: unknown;
  datasetsByName: Map<string, { rows: Array<Record<string, any>> }>;
  repeat: number;
  sourceTrials: ReadonlyArray<Record<string, unknown>>;
}): ReplayAvailability {
  const repeat = Number.isInteger(input.repeat) && input.repeat > 0 ? input.repeat : 1;
  const specs = expandEvaluationTrials({
    suitePayload: input.suitePayload,
    datasetsByName: input.datasetsByName,
    repeat,
  });
  const sourceObservations = buildReplayObservationMap(input.sourceTrials ?? []);
  const observations = new Map<string, ReplayObservation>();
  const missingTrialIds: string[] = [];
  for (const spec of specs) {
    const observation = sourceObservations.get(spec.trialId);
    if (observation) observations.set(spec.trialId, observation);
    else missingTrialIds.push(spec.trialId);
  }
  return { observations, missingTrialIds };
}

/**
 * Pure replay grading over a recorded observation. Never invokes a target,
 * tool or model; uses the same local grader semantics as live trials.
 */
export function gradeReplayObservation(
  spec: Pick<ExpandedTrialSpec, "graders"> | ReadonlyArray<Record<string, any>>,
  observation: ReplayObservation,
): ReplayGradeResult {
  const graders = Array.isArray(spec)
    ? spec
    : Array.isArray((spec as { graders?: unknown }).graders)
      ? ((spec as { graders: Array<Record<string, any>> }).graders)
      : [];
  return gradeLocalTrial({
    graders: graders as Array<Record<string, any>>,
    finalOutput: observation.finalOutput,
    assistantTranscript: observation.assistantTranscript,
    toolCalls: observation.toolCalls,
    outcomeState: observation.outcomeState,
    ...(observation.metrics ? { metrics: observation.metrics } : {}),
  });
}

function memoryContractPresent(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value === true) return true;
  if (typeof value === "object" && !Array.isArray(value)) {
    return (value as Record<string, unknown>).enabled !== false;
  }
  return false;
}

/**
 * List the precise suite/config paths that require memory. Empty means no
 * memory requirement is detected and sandbox isolation can proceed.
 */
export function sandboxMemoryRequirementPaths(config: unknown, suitePayload: unknown): string[] {
  const cfg = asRecord(config);
  const paths: string[] = [];
  if (memoryContractPresent(cfg.memory)) paths.push("/target/memory");
  if (cfg.memoryEnabled === true) paths.push("/target/memoryEnabled");
  const metadata = asRecord(cfg.metadata);
  if (memoryContractPresent(metadata.memory)) paths.push("/target/metadata/memory");
  if (metadata.memoryEnabled === true) paths.push("/target/metadata/memoryEnabled");
  const context = asRecord(cfg.context);
  if (memoryContractPresent(context.memory)) paths.push("/target/context/memory");

  const retrieval = asRecord(cfg.retrieval);
  const retrievalMemory = asRecord(retrieval.memory);
  if (Object.keys(retrievalMemory).length > 0 && retrievalMemory.enabled !== false) {
    paths.push("/target/retrieval/memory");
  }

  const suite = asRecord(suitePayload);
  const tasks = Array.isArray(suite.tasks) ? suite.tasks : [];
  tasks.forEach((taskRaw: unknown, taskIndex: number) => {
    const task = asRecord(taskRaw);
    const taskId = String(task.id ?? taskIndex);
    if (task.requiresMemory === true) paths.push(`/tasks/${taskId}/requiresMemory`);
    if (memoryContractPresent(task.memory)) paths.push(`/tasks/${taskId}/memory`);
    const graders = Array.isArray(task.graders) ? task.graders : [];
    graders.forEach((graderRaw: unknown, graderIndex: number) => {
      const grader = asRecord(graderRaw);
      const type = String(grader.type ?? "");
      if (type !== "memory_recall" && type !== "memory") return;
      const required = grader.hardGate === true || task.critical === true || grader.required !== false;
      if (required) paths.push(`/tasks/${taskId}/graders/${graderIndex}`);
    });
  });
  return [...new Set(paths)];
}

/**
 * Return true only for local deterministic echo/builtin safe tools. Any tool
 * that may perform outbound I/O, resolve credentials, connect to an MCP
 * server, run a managed HTTP connection, or invoke a frontend/interaction
 * handler is refused.
 */
export function isToolSandboxSafe(tool: ToolConfig | null | undefined): boolean {
  if (!tool || typeof tool !== "object") return false;
  if (
    tool.kind === "http" ||
    tool.kind === "mcp" ||
    tool.source === "http" ||
    tool.source === "mcp" ||
    tool.source === "delegation" ||
    tool.source === "handoff"
  ) {
    return false;
  }
  if (
    tool.connectionId ||
    tool.target ||
    tool.url ||
    tool.mcp ||
    tool.secretRef ||
    tool.authToken ||
    tool.signingSecretRef ||
    tool.signingSecret ||
    tool.frontend === true ||
    tool.interaction === true
  ) {
    return false;
  }
  if (tool.risk && tool.risk !== "read") return false;
  if (tool.annotations?.openWorldHint === true || tool.annotations?.destructiveHint === true) {
    return false;
  }
  if (typeof tool.costPerCallUsd === "number" && tool.costPerCallUsd > 0) return false;
  if (typeof tool.name === "string" && /(^|[_\-.])memory([_\-.]|$)/i.test(tool.name)) return false;
  if (tool.kind === "echo") return true;
  if (tool.kind === "custom" && tool.source === "builtin") return true;
  return false;
}

/**
 * Classify candidate tools and required memory contracts for sandbox runs.
 * Managed/credentialed tools referenced only by ID are conservatively blocked
 * because their transport contract cannot be proven local from config alone.
 */
export function sandboxCapabilityPolicy(
  config: unknown,
  suitePayload: unknown,
): SandboxCapabilityPolicy {
  const cfg = asRecord(config);
  const result: SandboxCapabilityPolicy = {};
  const memoryPaths = sandboxMemoryRequirementPaths(cfg, suitePayload);
  if (memoryPaths.length > 0) {
    result.blockedMemoryReason =
      "isolated memory capability is unavailable; sandbox runs cannot satisfy required memory contracts";
  }

  const allow = new Set<string>();
  const block = new Set<string>();
  const configTools = Array.isArray(cfg.tools) ? cfg.tools : [];
  for (const rawTool of configTools) {
    if (!rawTool || typeof rawTool !== "object" || Array.isArray(rawTool)) continue;
    const tool = rawTool as ToolConfig;
    if (typeof tool.name !== "string" || !tool.name) continue;
    if (isToolSandboxSafe(tool)) allow.add(tool.name);
    else block.add(tool.name);
  }
  if (Array.isArray(cfg.toolIds)) {
    for (const id of cfg.toolIds) {
      if (typeof id === "string" && id && !allow.has(id)) block.add(id);
    }
  }
  if (Array.isArray(cfg.toolRefs)) {
    for (const ref of cfg.toolRefs) {
      const record = asRecord(ref);
      const name = typeof record.name === "string" ? record.name : typeof record.id === "string" ? record.id : "";
      if (name && !allow.has(name)) block.add(name);
    }
  }
  if (allow.size > 0 || block.size > 0) {
    result.allowTools = [...allow].sort();
    result.blockedTools = [...block].sort();
  }
  return result;
}

/**
 * Deterministic isolation marker for a run/trial namespace. Separate repeats
 * use distinct trial IDs and therefore distinct markers/namespaces.
 */
export function buildSandboxIsolationMarker(runId: string, trialId: string): string {
  const digest = createHash("sha256").update(`${runId}\u0000${trialId}`).digest("hex").slice(0, 24);
  return `sandbox-isolation:${digest}`;
}
