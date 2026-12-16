import { createHash } from "node:crypto";
import { canonicalManifestJson } from "../applications.js";

/**
 * Durable workflow definition contract (AGT-32).
 *
 * A workflow is a declarative directed graph of typed steps. The definition
 * is validated statically (no side effects): cycles, unbounded loops, unknown
 * edges/steps and missing approval/timeout branches produce precise field
 * diagnostics. A fixture simulator walks the graph with synthetic outcomes to
 * produce branch evidence without calling tools or models.
 */
export const WORKFLOW_SCHEMA_VERSION = "1.0";

export type WorkflowStepKind = "agent" | "tool" | "branch" | "approval" | "wait" | "timer" | "complete";

export type WorkflowEdgeOn = "success" | "default" | "approved" | "denied" | "expired" | "timeout";

export type WorkflowPredicate =
  | {
      field: string;
      op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "in" | "contains" | "exists";
      value?: unknown;
    }
  | { all: WorkflowPredicate[] }
  | { any: WorkflowPredicate[] }
  | { not: WorkflowPredicate };

export interface WorkflowStep {
  id: string;
  kind: WorkflowStepKind;
  title?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  agent?: string;
  tool?: string;
  operation?: string;
  waitFor?: "input" | "signal";
  prompt?: string;
  timeoutMs?: number;
  delayMs?: number;
  maxTurns?: number;
  approvers?: string[];
  separationOfDuty?: boolean;
  actionFields?: string[];
  result?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface WorkflowEdge {
  from: string;
  to: string;
  on?: WorkflowEdgeOn;
  when?: WorkflowPredicate;
  label?: string;
  loop?: boolean;
  maxIterations?: number;
}

export interface WorkflowFixture {
  name: string;
  description?: string;
  input?: Record<string, unknown>;
  facts?: Record<string, unknown>;
  stepInputs?: Record<string, Record<string, unknown>>;
  outputs?: Record<string, Record<string, unknown>>;
  outcomes?: Record<string, string>;
  expect?: { terminalStep?: string; path?: string[] };
}

export interface WorkflowDefinition {
  schemaVersion: string;
  id: string;
  title?: string;
  description?: string;
  entry: string;
  inputSchema?: Record<string, unknown>;
  steps: WorkflowStep[];
  edges: WorkflowEdge[];
  fixtures?: WorkflowFixture[];
}

export interface WorkflowDiagnostic {
  path: string;
  code: string;
  message: string;
  stepId?: string;
  details?: Record<string, unknown>;
}

export interface WorkflowValidationResult {
  valid: boolean;
  diagnostics: WorkflowDiagnostic[];
  topologicalOrder: string[];
  digest: string;
  toolRefs: string[];
  agentRefs: string[];
}

export interface WorkflowBranchDecision {
  stepId: string;
  edgeIndex: number;
  from: string;
  to: string;
  on: string | null;
  label: string | null;
  matched: boolean;
  loop?: { iteration: number; maxIterations: number };
  predicate?: WorkflowPredicate;
}

export interface WorkflowSimulationFixtureResult {
  fixture: string;
  description: string | null;
  passed: boolean;
  path: string[];
  branchEvidence: WorkflowBranchDecision[];
  terminalStep: string | null;
  output: Record<string, unknown> | null;
  errors: Array<{ path: string; code: string; message: string }>;
  effects: [];
}

export interface WorkflowSimulationResult {
  simulated: true;
  fixtures: WorkflowSimulationFixtureResult[];
  passed: boolean;
}

const STEP_KINDS = new Set<WorkflowStepKind>([
  "agent",
  "tool",
  "branch",
  "approval",
  "wait",
  "timer",
  "complete",
]);

const EDGE_OUTCOMES = new Set<WorkflowEdgeOn>([
  "success",
  "default",
  "approved",
  "denied",
  "expired",
  "timeout",
]);

const PREDICATE_OPS = new Set([
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "contains",
  "exists",
]);

const SLUG = /^[a-z][a-z0-9_-]{0,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFinitePositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

export function workflowDefinitionDigest(definition: unknown): string {
  return createHash("sha256").update(canonicalManifestJson(definition)).digest("hex");
}

/** Minimal JSON schema value validation for typed workflow/step inputs. */
export function validateSchemaValue(
  value: unknown,
  schema: unknown,
  path = "/",
): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  if (schema === undefined) return issues;
  if (!isRecord(schema)) {
    issues.push({ path, message: "schema must be an object" });
    return issues;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => canonicalManifestJson(entry) === canonicalManifestJson(value))) {
    issues.push({ path, message: `must be one of ${JSON.stringify(schema.enum)}` });
  }
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.some((branch) => validateSchemaValue(value, branch, path).length === 0);
    if (!matches) issues.push({ path, message: "must match at least one allowed schema" });
  }
  const expectedType = typeof schema.type === "string" ? schema.type : Array.isArray(schema.type) ? null : undefined;
  if (expectedType === "object") {
    if (!isRecord(value)) {
      issues.push({ path, message: "must be an object" });
      return issues;
    }
    const required = Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === "string") : [];
    for (const key of required) {
      if (!(key in value) || value[key] === undefined) issues.push({ path: `${path}${key}`, message: "is required" });
    }
    const properties = isRecord(schema.properties) ? schema.properties : {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in properties)) issues.push({ path: `${path}${key}`, message: "is not allowed" });
      }
    }
    for (const [key, propSchema] of Object.entries(properties)) {
      if (key in value && value[key] !== undefined) {
        issues.push(...validateSchemaValue(value[key], propSchema, `${path}${key}.`));
      }
    }
    return issues;
  }
  if (expectedType === "array") {
    if (!Array.isArray(value)) {
      issues.push({ path, message: "must be an array" });
      return issues;
    }
    if (schema.items !== undefined) {
      value.forEach((entry, index) => {
        issues.push(...validateSchemaValue(entry, schema.items, `${path}${index}.`));
      });
    }
    return issues;
  }
  if (expectedType === "string") {
    if (typeof value !== "string") {
      issues.push({ path, message: "must be a string" });
      return issues;
    }
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      issues.push({ path, message: `must be at least ${schema.minLength} characters` });
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      issues.push({ path, message: `must be at most ${schema.maxLength} characters` });
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(value)) issues.push({ path, message: `must match ${schema.pattern}` });
      } catch {
        issues.push({ path, message: "schema pattern is invalid" });
      }
    }
    return issues;
  }
  if (expectedType === "number" || expectedType === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      issues.push({ path, message: "must be a number" });
      return issues;
    }
    if (expectedType === "integer" && !Number.isInteger(value)) {
      issues.push({ path, message: "must be an integer" });
    }
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      issues.push({ path, message: `must be >= ${schema.minimum}` });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      issues.push({ path, message: `must be <= ${schema.maximum}` });
    }
    return issues;
  }
  if (expectedType === "boolean" && typeof value !== "boolean") {
    issues.push({ path, message: "must be a boolean" });
    return issues;
  }
  if (expectedType === "null" && value !== null) {
    issues.push({ path, message: "must be null" });
  }
  return issues;
}

function validatePredicate(predicate: unknown, path: string, diagnostics: WorkflowDiagnostic[]): void {
  if (!isRecord(predicate)) {
    diagnostics.push({ path, code: "INVALID_PREDICATE", message: "predicate must be an object" });
    return;
  }
  if (Array.isArray(predicate.all)) {
    if (predicate.all.length === 0) {
      diagnostics.push({ path, code: "INVALID_PREDICATE", message: "all predicate requires at least one child" });
    }
    predicate.all.forEach((child, index) => validatePredicate(child, `${path}/all/${index}`, diagnostics));
    return;
  }
  if (Array.isArray(predicate.any)) {
    if (predicate.any.length === 0) {
      diagnostics.push({ path, code: "INVALID_PREDICATE", message: "any predicate requires at least one child" });
    }
    predicate.any.forEach((child, index) => validatePredicate(child, `${path}/any/${index}`, diagnostics));
    return;
  }
  if ("not" in predicate) {
    validatePredicate(predicate.not, `${path}/not`, diagnostics);
    return;
  }
  if (typeof predicate.field !== "string" || !predicate.field.trim()) {
    diagnostics.push({ path: `${path}/field`, code: "INVALID_PREDICATE", message: "predicate field is required" });
  }
  if (typeof predicate.op !== "string" || !PREDICATE_OPS.has(predicate.op)) {
    diagnostics.push({
      path: `${path}/op`,
      code: "INVALID_PREDICATE",
      message: `predicate op must be one of ${[...PREDICATE_OPS].join(", ")}`,
    });
  } else if (predicate.op !== "exists" && !("value" in predicate)) {
    diagnostics.push({
      path: `${path}/value`,
      code: "INVALID_PREDICATE",
      message: `predicate op "${predicate.op}" requires a value`,
    });
  }
}

function getPathValue(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function canonicalEqual(a: unknown, b: unknown): boolean {
  return canonicalManifestJson(a) === canonicalManifestJson(b);
}

export function evaluateWorkflowPredicate(predicate: WorkflowPredicate, context: Record<string, unknown>): boolean {
  if (!isRecord(predicate)) return false;
  const record = predicate as unknown as Record<string, unknown>;
  if (Array.isArray(record.all)) {
    return (record.all as WorkflowPredicate[]).every((child) => evaluateWorkflowPredicate(child, context));
  }
  if (Array.isArray(record.any)) {
    return (record.any as WorkflowPredicate[]).some((child) => evaluateWorkflowPredicate(child, context));
  }
  if ("not" in record) {
    return !evaluateWorkflowPredicate(record.not as WorkflowPredicate, context);
  }
  const leaf = record as unknown as { field: string; op: string; value?: unknown };
  const actual = getPathValue(context, leaf.field);
  switch (leaf.op) {
    case "eq":
      return canonicalEqual(actual, leaf.value);
    case "ne":
      return !canonicalEqual(actual, leaf.value);
    case "gt":
      return typeof actual === "number" && typeof leaf.value === "number" && actual > leaf.value;
    case "gte":
      return typeof actual === "number" && typeof leaf.value === "number" && actual >= leaf.value;
    case "lt":
      return typeof actual === "number" && typeof leaf.value === "number" && actual < leaf.value;
    case "lte":
      return typeof actual === "number" && typeof leaf.value === "number" && actual <= leaf.value;
    case "in":
      return Array.isArray(leaf.value) && leaf.value.some((entry) => canonicalEqual(actual, entry));
    case "contains":
      if (typeof actual === "string") return actual.includes(String(leaf.value ?? ""));
      if (Array.isArray(actual)) return actual.some((entry) => canonicalEqual(entry, leaf.value));
      return false;
    case "exists":
      return actual !== undefined && actual !== null;
    default:
      return false;
  }
}

function findCycle(steps: WorkflowStep[], adjacency: Map<string, string[]>): string[] | null {
  const color = new Map<string, number>();
  const stack: string[] = [];
  const order = steps.map((step) => step.id);
  const visit = (id: string): string[] | null => {
    color.set(id, 1);
    stack.push(id);
    for (const next of adjacency.get(id) ?? []) {
      const state = color.get(next) ?? 0;
      if (state === 1) {
        const index = stack.indexOf(next);
        return [...stack.slice(index), next];
      }
      if (state === 0) {
        const cycle = visit(next);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    color.set(id, 2);
    return null;
  };
  for (const id of order) {
    if ((color.get(id) ?? 0) === 0) {
      const cycle = visit(id);
      if (cycle) return cycle;
    }
  }
  return null;
}

/**
 * Validate a workflow definition statically. When `knownTools` is provided,
 * tool steps are checked against the workspace's tool names (unresolved tool
 * references produce diagnostics).
 */
export function validateWorkflowDefinition(
  definition: unknown,
  options: { knownTools?: ReadonlySet<string> } = {},
): WorkflowValidationResult {
  const diagnostics: WorkflowDiagnostic[] = [];
  const digest = workflowDefinitionDigest(definition);
  if (!isRecord(definition)) {
    diagnostics.push({ path: "/", code: "INVALID_TYPE", message: "workflow definition must be an object" });
    return { valid: false, diagnostics, topologicalOrder: [], digest, toolRefs: [], agentRefs: [] };
  }
  if (definition.schemaVersion !== WORKFLOW_SCHEMA_VERSION) {
    diagnostics.push({
      path: "/schemaVersion",
      code: "UNSUPPORTED_SCHEMA_VERSION",
      message: `schemaVersion must be "${WORKFLOW_SCHEMA_VERSION}"`,
    });
  }
  if (typeof definition.id !== "string" || !SLUG.test(definition.id)) {
    diagnostics.push({ path: "/id", code: "INVALID_ID", message: "workflow id must be a logical slug" });
  }
  if (definition.inputSchema !== undefined && !isRecord(definition.inputSchema)) {
    diagnostics.push({ path: "/inputSchema", code: "INVALID_SCHEMA", message: "inputSchema must be an object" });
  }
  const rawSteps = definition.steps;
  const steps: WorkflowStep[] = [];
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    diagnostics.push({ path: "/steps", code: "EMPTY_STEPS", message: "workflow must declare at least one step" });
  } else {
    const seen = new Set<string>();
    rawSteps.forEach((rawStep, index) => {
      if (!isRecord(rawStep)) {
        diagnostics.push({ path: `/steps/${index}`, code: "STEP_INVALID_TYPE", message: "step must be an object" });
        return;
      }
      const step = rawStep as WorkflowStep;
      const stepId = typeof step.id === "string" ? step.id : "";
      const stepPath = `/steps/${index}`;
      if (!stepId || !SLUG.test(stepId)) {
        diagnostics.push({ path: `${stepPath}/id`, code: "MISSING_STEP_ID", message: "step id must be a logical slug" });
      } else if (seen.has(stepId)) {
        diagnostics.push({
          path: `${stepPath}/id`,
          code: "DUPLICATE_STEP_ID",
          message: `duplicate step id "${stepId}"`,
          stepId,
        });
      } else {
        seen.add(stepId);
      }
      if (typeof step.kind !== "string" || !STEP_KINDS.has(step.kind as WorkflowStepKind)) {
        diagnostics.push({
          path: `${stepPath}/kind`,
          code: "UNKNOWN_STEP_KIND",
          message: `step kind must be one of ${[...STEP_KINDS].join(", ")}`,
          ...(stepId ? { stepId } : {}),
        });
        steps.push({ ...step, id: stepId, kind: "tool" });
        return;
      }
      const stepBase = stepId ? `/steps/${stepId}` : stepPath;
      if (step.inputSchema !== undefined && !isRecord(step.inputSchema)) {
        diagnostics.push({ path: `${stepBase}/inputSchema`, code: "INVALID_SCHEMA", message: "inputSchema must be an object", ...(stepId ? { stepId } : {}) });
      }
      if (step.outputSchema !== undefined && !isRecord(step.outputSchema)) {
        diagnostics.push({ path: `${stepBase}/outputSchema`, code: "INVALID_SCHEMA", message: "outputSchema must be an object", ...(stepId ? { stepId } : {}) });
      }
      const diagnoseStep = (code: string, field: string, message: string) =>
        diagnostics.push({
          path: `${stepBase}/${field}`,
          code,
          message,
          ...(stepId ? { stepId } : {}),
        });
      if (step.kind === "agent") {
        if (typeof step.agent !== "string" || !step.agent.trim()) {
          diagnoseStep("STEP_FIELD_MISSING", "agent", "agent step requires a logical agent name");
        }
        if (step.maxTurns !== undefined && !isFinitePositiveInt(step.maxTurns)) {
          diagnoseStep("INVALID_BOUND", "maxTurns", "maxTurns must be a positive integer");
        }
      } else if (step.kind === "tool") {
        if (typeof step.tool !== "string" || !step.tool.trim()) {
          diagnoseStep("STEP_FIELD_MISSING", "tool", "tool step requires a tool name");
        } else if (options.knownTools && !options.knownTools.has(step.tool)) {
          diagnoseStep("UNRESOLVED_TOOL_REF", "tool", `tool "${step.tool}" was not found in this workspace`);
        }
      } else if (step.kind === "wait") {
        if (!isFinitePositiveInt(step.timeoutMs)) {
          diagnoseStep("STEP_FIELD_MISSING", "timeoutMs", "wait step requires a finite positive timeoutMs");
        }
      } else if (step.kind === "approval") {
        if (!isFinitePositiveInt(step.timeoutMs)) {
          diagnoseStep("STEP_FIELD_MISSING", "timeoutMs", "approval step requires a finite positive timeoutMs");
        }
        if (step.approvers !== undefined && (!Array.isArray(step.approvers) || step.approvers.some((entry) => typeof entry !== "string" || !entry.trim()))) {
          diagnoseStep("INVALID_FIELD", "approvers", "approvers must be an array of non-empty strings");
        }
        if (step.actionFields !== undefined && (!Array.isArray(step.actionFields) || step.actionFields.some((entry) => typeof entry !== "string"))) {
          diagnoseStep("INVALID_FIELD", "actionFields", "actionFields must be an array of field paths");
        }
      } else if (step.kind === "timer") {
        if (!isFinitePositiveInt(step.delayMs)) {
          diagnoseStep("STEP_FIELD_MISSING", "delayMs", "timer step requires a finite positive delayMs");
        }
      }
      steps.push({ ...step, id: stepId || `step-${index}` });
    });
  }

  const stepById = new Map(steps.map((step) => [step.id, step]));
  if (typeof definition.entry !== "string" || !stepById.has(definition.entry)) {
    diagnostics.push({
      path: "/entry",
      code: "ENTRY_NOT_FOUND",
      message: `entry step "${String(definition.entry ?? "")}" is not defined`,
    });
  }

  const rawEdges = definition.edges;
  const edges: Array<WorkflowEdge & { __index: number }> = [];
  if (!Array.isArray(rawEdges)) {
    diagnostics.push({ path: "/edges", code: "INVALID_TYPE", message: "edges must be an array" });
  } else {
    rawEdges.forEach((rawEdge, index) => {
      const path = `/edges/${index}`;
      if (!isRecord(rawEdge)) {
        diagnostics.push({ path, code: "EDGE_INVALID_TYPE", message: "edge must be an object" });
        return;
      }
      const edge = rawEdge as unknown as WorkflowEdge;
      const fromValid = typeof edge.from === "string" && stepById.has(edge.from);
      const toValid = typeof edge.to === "string" && stepById.has(edge.to);
      if (!fromValid) {
        diagnostics.push({
          path: `${path}/from`,
          code: "UNKNOWN_STEP_REF",
          message: `edge source step "${String(edge.from ?? "")}" is not defined`,
          details: { field: "from", value: edge.from ?? null },
        });
      }
      if (!toValid) {
        diagnostics.push({
          path: `${path}/to`,
          code: "UNKNOWN_STEP_REF",
          message: `edge target step "${String(edge.to ?? "")}" is not defined`,
          details: { field: "to", value: edge.to ?? null },
        });
      }
      if (edge.on !== undefined && (typeof edge.on !== "string" || !EDGE_OUTCOMES.has(edge.on))) {
        diagnostics.push({
          path: `${path}/on`,
          code: "UNKNOWN_OUTCOME",
          message: `edge on must be one of ${[...EDGE_OUTCOMES].join(", ")}`,
        });
      }
      if (edge.when !== undefined) validatePredicate(edge.when, `${path}/when`, diagnostics);
      if (edge.loop === true) {
        if (!isFinitePositiveInt(edge.maxIterations)) {
          diagnostics.push({
            path: `${path}/maxIterations`,
            code: "UNLIMITED_LOOP",
            message: "loop edge requires a finite positive integer maxIterations bound",
            details: { from: edge.from, to: edge.to },
          });
        }
      } else if (edge.maxIterations !== undefined && !isFinitePositiveInt(edge.maxIterations)) {
        diagnostics.push({
          path: `${path}/maxIterations`,
          code: "INVALID_BOUND",
          message: "maxIterations must be a positive integer",
        });
      }
      edges.push({ ...edge, __index: index });
    });
  }

  // Per-step outgoing branch/outcome checks.
  for (const step of steps) {
    const outgoing = edges.filter((edge) => edge.from === step.id);
    if (step.kind === "complete") {
      if (outgoing.length > 0) {
        diagnostics.push({
          path: `/steps/${step.id}`,
          code: "TERMINAL_HAS_OUTGOING",
          message: `terminal step "${step.id}" cannot have outgoing edges`,
          stepId: step.id,
        });
      }
      continue;
    }
    if (step.kind === "branch") {
      const conditional = outgoing.filter((edge) => edge.when !== undefined);
      const defaults = outgoing.filter((edge) => edge.when === undefined && (edge.on === "default" || edge.on === undefined));
      if (conditional.length === 0) {
        diagnostics.push({
          path: `/steps/${step.id}`,
          code: "BRANCH_WITHOUT_PREDICATES",
          message: `branch step "${step.id}" requires at least one conditional edge`,
          stepId: step.id,
        });
      }
      if (defaults.length > 1) {
        diagnostics.push({
          path: `/steps/${step.id}`,
          code: "MULTIPLE_DEFAULT_BRANCHES",
          message: `branch step "${step.id}" has ${defaults.length} default edges`,
          stepId: step.id,
        });
      }
      continue;
    }
    if (outgoing.length === 0) {
      diagnostics.push({
        path: `/steps/${step.id}`,
        code: "MISSING_NEXT_STEP",
        message: `step "${step.id}" has no outgoing edge`,
        stepId: step.id,
      });
      continue;
    }
    const ons = new Set(outgoing.map((edge) => edge.on ?? (step.kind === "agent" || step.kind === "tool" || step.kind === "timer" ? "success" : "default")));
    if (step.kind === "wait") {
      if (!ons.has("success") && !ons.has("default")) {
        diagnostics.push({
          path: `/steps/${step.id}`,
          code: "MISSING_NEXT_STEP",
          message: `wait step "${step.id}" requires a success/default edge`,
          stepId: step.id,
        });
      }
      if (!ons.has("timeout")) {
        diagnostics.push({
          path: `/steps/${step.id}`,
          code: "MISSING_TIMEOUT_BRANCH",
          message: `wait step "${step.id}" must route its timeout to an explicit edge`,
          stepId: step.id,
        });
      }
    } else if (step.kind === "approval") {
      if (!ons.has("approved") && !ons.has("success") && !ons.has("default")) {
        diagnostics.push({
          path: `/steps/${step.id}`,
          code: "MISSING_APPROVAL_BRANCH",
          message: `approval step "${step.id}" requires an approved edge`,
          stepId: step.id,
        });
      }
      if (!ons.has("denied")) {
        diagnostics.push({
          path: `/steps/${step.id}`,
          code: "MISSING_DENIED_BRANCH",
          message: `approval step "${step.id}" must route denied decisions to an explicit edge`,
          stepId: step.id,
        });
      }
      if (!ons.has("expired") && !ons.has("timeout")) {
        diagnostics.push({
          path: `/steps/${step.id}`,
          code: "MISSING_TIMEOUT_BRANCH",
          message: `approval step "${step.id}" must route expiry/timeout to an explicit edge`,
          stepId: step.id,
        });
      }
    }
  }

  // Deterministic topological order over non-loop edges (ties broken by step declaration order).
  const indexOf = new Map<string, number>(steps.map((step, index) => [step.id, index]));
  const adjacency = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const step of steps) {
    adjacency.set(step.id, []);
    indegree.set(step.id, 0);
  }
  for (const edge of edges) {
    if (!stepById.has(edge.from) || !stepById.has(edge.to)) continue;
    if (edge.loop === true) continue;
    adjacency.get(edge.from)!.push(edge.to);
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  }
  for (const list of adjacency.values()) {
    list.sort((a, b) => (indexOf.get(a) ?? 0) - (indexOf.get(b) ?? 0));
  }
  const ready = steps.filter((step) => (indegree.get(step.id) ?? 0) === 0).map((step) => step.id);
  const topologicalOrder: string[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => (indexOf.get(a) ?? 0) - (indexOf.get(b) ?? 0));
    const current = ready.shift()!;
    topologicalOrder.push(current);
    for (const next of adjacency.get(current) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) ready.push(next);
    }
  }
  if (topologicalOrder.length < steps.length) {
    const cycle = findCycle(steps, adjacency) ?? [];
    diagnostics.push({
      path: "/edges",
      code: "CYCLE",
      message: `workflow graph contains a cycle: ${cycle.join(" → ")}`,
      ...(cycle[0] ? { stepId: cycle[0] } : {}),
      details: { cycle },
    });
  }

  const toolRefs = [
    ...new Set(
      steps
        .filter((step) => step.kind === "tool" && typeof step.tool === "string")
        .map((step) => String(step.tool)),
    ),
  ].sort();
  const agentRefs = [
    ...new Set(
      steps
        .filter((step) => step.kind === "agent" && typeof step.agent === "string")
        .map((step) => String(step.agent)),
    ),
  ].sort();
  return {
    valid: diagnostics.length === 0,
    diagnostics,
    topologicalOrder: topologicalOrder.length === steps.length ? topologicalOrder : [],
    digest,
    toolRefs,
    agentRefs,
  };
}

function resolveEdge(step: WorkflowStep, edges: Array<WorkflowEdge & { __index: number }>, outcome: string) {
  const outgoing = edges.filter((edge) => edge.from === step.id);
  return (
    outgoing.find((edge) => edge.on === outcome) ??
    (outcome === "success" ? outgoing.find((edge) => edge.on === "default") : undefined) ??
    (step.kind === "approval" && outcome === "approved"
      ? outgoing.find((edge) => edge.on === "success" || edge.on === "default")
      : undefined)
  );
}

/**
 * Fixture simulator: walks a valid workflow definition with synthetic outcomes
 * and records branch evidence. Performs no tool, model, or database writes.
 */
export function simulateWorkflowDefinition(
  definition: WorkflowDefinition,
  input: { fixtures?: WorkflowFixture[] } = {},
): WorkflowSimulationResult {
  const validation = validateWorkflowDefinition(definition);
  const stepsById = new Map<string, WorkflowStep>();
  for (const step of Array.isArray(definition?.steps) ? definition.steps : []) {
    if (step && typeof step.id === "string") stepsById.set(step.id, step);
  }
  const edges = (Array.isArray(definition?.edges) ? definition.edges : []).map((edge, index) => ({
    ...edge,
    __index: index,
  })) as Array<WorkflowEdge & { __index: number }>;
  const fixtures = input.fixtures ?? definition.fixtures ?? [];
  const results: WorkflowSimulationFixtureResult[] = [];
  for (const fixture of fixtures) {
    const fixtureName = typeof fixture?.name === "string" ? fixture.name : `fixture-${results.length + 1}`;
    const errors: Array<{ path: string; code: string; message: string }> = [];
    const path: string[] = [];
    const branchEvidence: WorkflowBranchDecision[] = [];
    let terminalStep: string | null = null;
    let output: Record<string, unknown> | null = null;
    if (!validation.valid) {
      errors.push({
        path: "/definition",
        code: "INVALID_WORKFLOW",
        message: `workflow definition is invalid: ${validation.diagnostics.map((d) => d.code).join(", ")}`,
      });
    }
    if (definition?.inputSchema !== undefined) {
      for (const issue of validateSchemaValue(fixture?.input ?? {}, definition.inputSchema, "input.")) {
        errors.push({ path: `/fixtures/${fixtureName}${issue.path}`, code: "INVALID_INPUT", message: issue.message });
      }
    }
    const fixtureInput = isRecord(fixture?.input) ? fixture.input : {};
    const fixtureFacts = isRecord(fixture?.facts) ? fixture.facts : {};
    const outcomes = isRecord(fixture?.outcomes) ? fixture.outcomes : {};
    const outputs = isRecord(fixture?.outputs) ? fixture.outputs : {};
    const stepInputs = isRecord(fixture?.stepInputs) ? fixture.stepInputs : {};
    const stepOutputs: Record<string, Record<string, unknown>> = {};
    if (errors.length === 0) {
      let currentId = typeof definition.entry === "string" ? definition.entry : "";
      const loopCounts = new Map<number, number>();
      for (let hops = 0; hops < 500; hops += 1) {
        const step = stepsById.get(currentId);
        if (!step) {
          errors.push({ path: "/steps", code: "UNKNOWN_STEP_REF", message: `step "${currentId}" is not defined` });
          break;
        }
        path.push(step.id);
        const providedInput = stepInputs[step.id];
        const stepInput = isRecord(providedInput) ? providedInput : fixtureInput;
        if (step.inputSchema !== undefined) {
          for (const issue of validateSchemaValue(stepInput, step.inputSchema, `steps.${step.id}.input.`)) {
            errors.push({ path: `/fixtures/${fixtureName}${issue.path}`, code: "INVALID_STEP_INPUT", message: issue.message });
          }
        }
        if (step.kind === "complete") {
          terminalStep = step.id;
          output = isRecord(step.result) ? step.result : stepInput;
          stepOutputs[step.id] = output;
          break;
        }
        const context: Record<string, unknown> = {
          ...fixtureFacts,
          facts: fixtureFacts,
          input: fixtureInput,
          steps: { ...stepOutputs },
        };
        if (step.kind === "branch") {
          const outgoing = edges.filter((edge) => edge.from === step.id);
          let chosen: (WorkflowEdge & { __index: number }) | undefined;
          for (const edge of outgoing) {
            if (edge.when === undefined) continue;
            const matched = evaluateWorkflowPredicate(edge.when, context);
            branchEvidence.push({
              stepId: step.id,
              edgeIndex: edge.__index,
              from: edge.from,
              to: edge.to,
              on: edge.on ?? null,
              label: edge.label ?? null,
              matched,
              predicate: edge.when,
            });
            if (matched && !chosen) chosen = edge;
          }
          if (!chosen) {
            chosen = outgoing.find((edge) => edge.when === undefined && (edge.on === "default" || edge.on === undefined));
            if (chosen) {
              branchEvidence.push({
                stepId: step.id,
                edgeIndex: chosen.__index,
                from: chosen.from,
                to: chosen.to,
                on: chosen.on ?? "default",
                label: chosen.label ?? null,
                matched: true,
              });
            }
          }
          if (!chosen) {
            errors.push({
              path: `/fixtures/${fixtureName}/steps/${step.id}`,
              code: "NO_MATCHING_BRANCH",
              message: `no branch predicate matched at step "${step.id}"`,
            });
            break;
          }
          if (chosen.loop) {
            const iteration = (loopCounts.get(chosen.__index) ?? 0) + 1;
            loopCounts.set(chosen.__index, iteration);
            const max = chosen.maxIterations ?? 0;
            branchEvidence[branchEvidence.length - 1]!.loop = { iteration, maxIterations: max };
            if (iteration > max) {
              errors.push({
                path: `/fixtures/${fixtureName}/steps/${step.id}`,
                code: "LOOP_LIMIT_EXCEEDED",
                message: `loop edge ${chosen.__index} exceeded maxIterations ${max}`,
              });
              break;
            }
          }
          currentId = chosen.to;
          continue;
        }
        if (step.kind === "approval") {
          const outcome = String(outcomes[step.id] ?? "approved");
          const edge = resolveEdge(step, edges, outcome);
          if (!edge) {
            errors.push({
              path: `/fixtures/${fixtureName}/steps/${step.id}`,
              code: "NO_APPROVAL_BRANCH",
              message: `approval outcome "${outcome}" has no edge at step "${step.id}"`,
            });
            break;
          }
          branchEvidence.push({
            stepId: step.id,
            edgeIndex: edge.__index,
            from: edge.from,
            to: edge.to,
            on: edge.on ?? outcome,
            label: edge.label ?? null,
            matched: true,
          });
          stepOutputs[step.id] = { outcome };
          currentId = edge.to;
          continue;
        }
        if (step.kind === "wait") {
          const outcome = String(outcomes[step.id] ?? "success");
          const edge = resolveEdge(step, edges, outcome);
          if (!edge) {
            errors.push({
              path: `/fixtures/${fixtureName}/steps/${step.id}`,
              code: "NO_WAIT_BRANCH",
              message: `wait outcome "${outcome}" has no edge at step "${step.id}"`,
            });
            break;
          }
          branchEvidence.push({
            stepId: step.id,
            edgeIndex: edge.__index,
            from: edge.from,
            to: edge.to,
            on: edge.on ?? outcome,
            label: edge.label ?? null,
            matched: true,
          });
          const rawWaitOutput = outputs[step.id];
          const waitOutput = isRecord(rawWaitOutput) ? rawWaitOutput : {};
          stepOutputs[step.id] = waitOutput;
          currentId = edge.to;
          continue;
        }
        // agent / tool / timer: deterministic synthetic outcome.
        const outcome = String(outcomes[step.id] ?? "success");
        const edge = resolveEdge(step, edges, outcome);
        if (!edge) {
          errors.push({
            path: `/fixtures/${fixtureName}/steps/${step.id}`,
            code: "NO_OUTCOME_BRANCH",
            message: `step "${step.id}" outcome "${outcome}" has no edge`,
          });
          break;
        }
        const rawStepOutput = outputs[step.id];
        const stepOutput = isRecord(rawStepOutput) ? rawStepOutput : {};
        if (step.outputSchema !== undefined) {
          for (const issue of validateSchemaValue(stepOutput, step.outputSchema, `steps.${step.id}.output.`)) {
            errors.push({ path: `/fixtures/${fixtureName}${issue.path}`, code: "INVALID_STEP_OUTPUT", message: issue.message });
          }
        }
        branchEvidence.push({
          stepId: step.id,
          edgeIndex: edge.__index,
          from: edge.from,
          to: edge.to,
          on: edge.on ?? outcome,
          label: edge.label ?? null,
          matched: true,
        });
        stepOutputs[step.id] = stepOutput;
        if (edge.loop) {
          const iteration = (loopCounts.get(edge.__index) ?? 0) + 1;
          loopCounts.set(edge.__index, iteration);
          const max = edge.maxIterations ?? 0;
          branchEvidence[branchEvidence.length - 1]!.loop = { iteration, maxIterations: max };
          if (iteration > max) {
            errors.push({
              path: `/fixtures/${fixtureName}/steps/${step.id}`,
              code: "LOOP_LIMIT_EXCEEDED",
              message: `loop edge ${edge.__index} exceeded maxIterations ${max}`,
            });
            break;
          }
        }
        currentId = edge.to;
      }
      if (terminalStep === null && errors.length === 0) {
        errors.push({
          path: `/fixtures/${fixtureName}`,
          code: "SIMULATION_STEP_LIMIT",
          message: "simulation did not reach a terminal complete step within 500 hops",
        });
      }
    }
    if (fixture.expect?.terminalStep && terminalStep !== fixture.expect.terminalStep) {
      errors.push({
        path: `/fixtures/${fixtureName}/expect/terminalStep`,
        code: "EXPECTATION_FAILED",
        message: `expected terminal step "${fixture.expect.terminalStep}", reached "${terminalStep ?? "(none)"}"`,
      });
    }
    if (Array.isArray(fixture.expect?.path) && canonicalManifestJson(path) !== canonicalManifestJson(fixture.expect.path)) {
      errors.push({
        path: `/fixtures/${fixtureName}/expect/path`,
        code: "EXPECTATION_FAILED",
        message: `expected path ${JSON.stringify(fixture.expect.path)}, visited ${JSON.stringify(path)}`,
      });
    }
    results.push({
      fixture: fixtureName,
      description: typeof fixture.description === "string" ? fixture.description : null,
      passed: errors.length === 0,
      path,
      branchEvidence,
      terminalStep,
      output,
      errors,
      effects: [],
    });
  }
  return { simulated: true, fixtures: results, passed: results.every((entry) => entry.passed) };
}
