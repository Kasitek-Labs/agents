import {
  evaluateApproval,
  matchesGlob,
  type ApprovalPolicy,
  type ApprovalReviewer,
  type JsonObject,
  type RunIdentity,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolRisk,
} from "@kasitek/runtime";
import type { Database } from "../../db/src/db.js";

export type DelegationMode = "assistant" | "supervised" | "autonomous";
export type AccessDecisionKind = "allow" | "ask" | "deny";

export interface DelegationConstraints {
  mode?: DelegationMode;
  expiresAt?: string | Date | null;
  maxSpendUsd?: number | null;
  maxActions?: number | null;
  stopConditions?: readonly string[];
  startedAt?: string | Date | null;
}

export interface AccessUsage {
  actionsUsed: number;
  spendUsd: number;
}

export interface AccessToolRef {
  name: string;
  description?: string;
  inputSchema?: ToolDefinition["inputSchema"];
  source?: ToolDefinition["source"];
  risk?: ToolRisk;
  connectionId?: string;
  target?: string;
  displayName?: string;
  annotations?: ToolDefinition["annotations"];
  requiredGrants?: readonly string[];
  requiresApproval?: ToolDefinition["requiresApproval"];
}

export interface EffectiveAccessInput {
  tenantId: string;
  principalId?: string | null;
  grants?: readonly string[];
  /** False when the caller could not resolve the resource inside its scope. Callers must not disclose resource names in this case. */
  accessible?: boolean;
  tool: AccessToolRef;
  args?: JsonObject;
  policy?: ApprovalPolicy;
  delegation?: DelegationConstraints;
  workspacePaused?: boolean;
  deploymentPaused?: boolean;
  activeStopConditions?: readonly string[];
  usage?: AccessUsage;
  now?: Date;
}

export interface EffectiveAccessDecision {
  decision: AccessDecisionKind;
  reasonCode: string;
  reason: string;
  risk: ToolRisk;
  matchedRuleId?: string;
  hardDeny: boolean;
  delegationMode?: DelegationMode;
  forcedAsk?: boolean;
}

function grantSatisfied(grants: readonly string[], required: string): boolean {
  const area = required.includes(":") ? required.split(":")[0]! : required;
  return grants.some(
    (grant) =>
      grant === "*" ||
      grant === required ||
      grant === `${area}:*` ||
      matchesGlob(required, grant),
  );
}

export function grantsSatisfy(grants: readonly string[] | undefined, required: readonly string[] | undefined): boolean {
  if (!required?.length) return true;
  const held = grants ?? [];
  return required.every((entry) => grantSatisfied(held, entry));
}

export type WorkspaceAction = "read" | "author" | "test" | "live_test" | "deploy" | "invoke";

const WORKSPACE_ACTION_GRANTS: Record<WorkspaceAction, readonly string[]> = {
  read: ["agents:read", "agents:write", "agents:author", "agents:test", "agents:deploy", "runs:read"],
  author: ["agents:write", "agents:author"],
  test: ["agents:write", "agents:test"],
  live_test: ["agents:live-test"],
  // Legacy agents:write keys retain deploy authority for the compatibility
  // path. New least-privilege keys can be minted with agents:author alone,
  // which cannot deploy until agents:deploy (or agents:write) is also held.
  deploy: ["agents:write", "agents:deploy"],
  invoke: ["sessions:write", "agents:invoke"],
};

/**
 * Per-agent workspace permissions. Admins keep operator authority for the
 * self-hosted workspace; scoped developer keys use the least-privilege grants
 * above. A creation-only key (agents:author) never gains deploy or test-via-
 * live authority implicitly.
 */
export function workspacePermissions(
  auth: { grants?: readonly string[]; role?: string; scopedGrants?: boolean },
  options: { via?: "member" | "operator-grant"; grantPermissions?: readonly string[] } = {},
): Record<WorkspaceAction, boolean> {
  const grants =
    options.via === "operator-grant"
      ? options.grantPermissions ?? []
      : auth.grants ?? [];
  const admin =
    options.via !== "operator-grant" &&
    !auth.scopedGrants &&
    (auth.role === "admin" || grants.includes("*"));
  const has = (action: WorkspaceAction) =>
    WORKSPACE_ACTION_GRANTS[action].some((grant) => grantsSatisfy(grants, [grant]));
  return {
    read: admin || has("read"),
    author: admin || has("author"),
    test: admin || has("test"),
    live_test: admin || has("live_test"),
    deploy: admin || has("deploy"),
    invoke: admin || has("invoke"),
  };
}

/**
 * Child/delegated work receives only the intersection of the caller's grants
 * and the grants the child's own tools actually require. A child can never
 * inherit unrelated caller authority.
 */
export function intersectGrants(
  callerGrants: readonly string[],
  childRequiredGrants: Iterable<string>,
): string[] {
  const required = new Set(childRequiredGrants);
  return callerGrants.filter((grant) => required.has(grant));
}

function toTime(value: string | Date | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(time) ? undefined : time;
}

function toolDefinitionFor(tool: AccessToolRef): ToolDefinition {
  return {
    name: tool.name,
    description: tool.description ?? tool.name,
    inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
    ...(tool.source ? { source: tool.source } : {}),
    ...(tool.risk ? { risk: tool.risk } : {}),
    ...(tool.connectionId ? { connectionId: tool.connectionId } : {}),
    ...(tool.target ? { target: tool.target } : {}),
    ...(tool.displayName ? { displayName: tool.displayName } : {}),
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
    ...(tool.requiredGrants ? { requiredGrants: tool.requiredGrants } : {}),
    ...(tool.requiresApproval !== undefined ? { requiresApproval: tool.requiresApproval } : {}),
    async execute() {
      throw new Error("access preview must not execute tools");
    },
  };
}

/**
 * Single decision function shared by the read-only preview endpoint and by
 * execution-time reauthorization. Hard denies (identity, pause, inaccessible
 * resource, missing grant, expired/exhausted delegation, stop conditions,
 * policy deny) are evaluated first and cannot be overridden by an approval.
 * Delegation then narrows the policy result: assistant is draft-only,
 * supervised forces a human decision for non-read work, and autonomous
 * follows policy within its bounds.
 */
export function evaluateEffectiveAccess(input: EffectiveAccessInput): EffectiveAccessDecision {
  const now = input.now ?? new Date();
  const identity: RunIdentity = {
    tenantId: input.tenantId,
    principalId: input.principalId ?? "",
    grants: input.grants ?? [],
  };
  const tool = toolDefinitionFor(input.tool);
  const evaluation = evaluateApproval({
    tool,
    args: input.args ?? {},
    identity,
    policy: input.policy,
  });
  const delegation = input.delegation;
  const base = {
    risk: evaluation.risk,
    ...(evaluation.matchedRuleId ? { matchedRuleId: evaluation.matchedRuleId } : {}),
    hardDeny: evaluation.hardDenied === true,
    ...(delegation?.mode ? { delegationMode: delegation.mode } : {}),
  } satisfies Partial<EffectiveAccessDecision>;

  const deny = (reasonCode: string, reason: string): EffectiveAccessDecision => ({
    ...base,
    decision: "deny",
    reasonCode,
    reason,
    hardDeny: true,
  });

  if (!input.principalId?.trim()) {
    return deny("MISSING_IDENTITY", "A verified caller identity is required.");
  }
  if (input.workspacePaused) {
    return deny("WORKSPACE_PAUSED", "The workspace is paused.");
  }
  if (input.deploymentPaused) {
    return deny("DEPLOYMENT_PAUSED", "The deployment is paused.");
  }
  if (input.accessible === false) {
    return deny("RESOURCE_NOT_ACCESSIBLE", "The requested resource is not available.");
  }
  if (!grantsSatisfy(input.grants, input.tool.requiredGrants)) {
    return deny("MISSING_GRANT", "The caller does not hold the required grant.");
  }
  const expiresAt = toTime(delegation?.expiresAt);
  if (expiresAt !== undefined && expiresAt <= now.getTime()) {
    return deny("DELEGATION_EXPIRED", "The delegation window has expired.");
  }
  const stopConditions = new Set(delegation?.stopConditions ?? []);
  const activeStops = (input.activeStopConditions ?? []).filter((entry) => stopConditions.has(entry));
  if (activeStops.length > 0) {
    return deny("STOP_CONDITION_ACTIVE", "A delegation stop condition is active.");
  }
  const usage = input.usage ?? { actionsUsed: 0, spendUsd: 0 };
  if (
    delegation?.maxSpendUsd !== undefined &&
    delegation.maxSpendUsd !== null &&
    usage.spendUsd >= delegation.maxSpendUsd
  ) {
    return deny("SPEND_CAP_EXHAUSTED", "The delegation spend cap is exhausted.");
  }
  if (
    delegation?.maxActions !== undefined &&
    delegation.maxActions !== null &&
    usage.actionsUsed >= delegation.maxActions
  ) {
    return deny("ACTION_CAP_EXHAUSTED", "The delegation action cap is exhausted.");
  }
  if (evaluation.action === "deny") {
    return deny(
      evaluation.hardDenied ? "HARD_DENY" : "POLICY_DENY",
      evaluation.reason,
    );
  }

  const risk = evaluation.risk;
  if (delegation?.mode === "assistant" && risk !== "read") {
    return deny("DELEGATION_DRAFT_ONLY", "Assistant delegation is draft-only and cannot execute this action.");
  }
  if (delegation?.mode === "supervised" && risk !== "read") {
    return {
      ...base,
      decision: "ask",
      reasonCode: "SUPERVISED_APPROVAL_REQUIRED",
      reason: "Supervised delegation requires approval for this action.",
      hardDeny: false,
      forcedAsk: true,
    };
  }
  if (evaluation.action === "ask") {
    return {
      ...base,
      decision: "ask",
      reasonCode: "APPROVAL_REQUIRED",
      reason: evaluation.reason,
      hardDeny: false,
    };
  }
  return {
    ...base,
    decision: "allow",
    reasonCode: "ALLOWED",
    reason: evaluation.reason,
    hardDeny: evaluation.hardDenied === true ? true : base.hardDeny,
  };
}

export interface ResolvedAccessControls {
  workspacePaused: boolean;
  delegation?: DelegationConstraints;
  deploymentPaused: boolean;
  usage: AccessUsage;
}

interface AccessControlRow {
  workspace_paused: boolean;
  delegation_mode: DelegationMode | null;
  delegation_expires_at: Date | null;
  delegation_started_at: Date | null;
  delegation_max_spend_usd: string | null;
  delegation_max_actions: number | null;
  delegation_stop_conditions: string[];
}

/**
 * Load the same controls preview and execution enforce: tenant access row,
 * deployment pause, and delegation usage counters (completed tool effects and
 * recorded run spend since the delegation window started).
 */
export async function resolveAccessControls(
  db: Database,
  input: {
    tenantId: string;
    principalId?: string | null;
    deploymentId?: string | null;
  },
): Promise<ResolvedAccessControls> {
  const row = await db.one<AccessControlRow>(
    `select workspace_paused, delegation_mode, delegation_expires_at, delegation_started_at,
            delegation_max_spend_usd, delegation_max_actions, delegation_stop_conditions
     from access_controls where tenant_id = $1`,
    [input.tenantId],
  );
  let deploymentPaused = false;
  if (input.deploymentId) {
    const deployment = await db.one<{ paused: boolean }>(
      `select paused from deployments where id = $1 and tenant_id = $2`,
      [input.deploymentId, input.tenantId],
    );
    deploymentPaused = deployment?.paused === true;
  }
  const delegation: DelegationConstraints | undefined = row
    ? {
        ...(row.delegation_mode ? { mode: row.delegation_mode } : {}),
        ...(row.delegation_expires_at ? { expiresAt: row.delegation_expires_at } : {}),
        ...(row.delegation_started_at ? { startedAt: row.delegation_started_at } : {}),
        ...(row.delegation_max_spend_usd !== null && row.delegation_max_spend_usd !== undefined
          ? { maxSpendUsd: Number(row.delegation_max_spend_usd) }
          : {}),
        ...(row.delegation_max_actions !== null && row.delegation_max_actions !== undefined
          ? { maxActions: Number(row.delegation_max_actions) }
          : {}),
        ...(Array.isArray(row.delegation_stop_conditions) && row.delegation_stop_conditions.length > 0
          ? { stopConditions: row.delegation_stop_conditions }
          : {}),
      }
    : undefined;
  const hasDelegation =
    delegation !== undefined &&
    (delegation.mode !== undefined ||
      delegation.expiresAt !== undefined ||
      delegation.maxSpendUsd !== undefined ||
      delegation.maxActions !== undefined ||
      (delegation.stopConditions?.length ?? 0) > 0);

  let usage: AccessUsage = { actionsUsed: 0, spendUsd: 0 };
  if (input.principalId?.trim()) {
    const startedAt = row?.delegation_started_at ?? null;
    const actions = await db.one<{ count: number }>(
      `select count(*)::int as count from tool_effects
       where tenant_id = $1 and status = 'completed'
         and ($2::timestamptz is null or created_at >= $2::timestamptz)`,
      [input.tenantId, startedAt],
    );
    const spend = await db.one<{ total: string | number | null }>(
      `select coalesce(sum(
         case
           when output->'counters'->>'costUsd' ~ '^-?[0-9]+(\\.[0-9]+)?$'
             then (output->'counters'->>'costUsd')::numeric
           when state->'counters'->>'costUsd' ~ '^-?[0-9]+(\\.[0-9]+)?$'
             then (state->'counters'->>'costUsd')::numeric
           else 0
         end
       ), 0) as total
       from runs
       where tenant_id = $1 and principal_id = $2
         and ($3::timestamptz is null or created_at >= $3::timestamptz)`,
      [input.tenantId, input.principalId, startedAt],
    );
    usage = {
      actionsUsed: actions?.count ?? 0,
      spendUsd: Number(spend?.total ?? 0) || 0,
    };
  }

  return {
    workspacePaused: row?.workspace_paused === true,
    ...(hasDelegation ? { delegation } : {}),
    deploymentPaused,
    usage,
  };
}

/**
 * Wrap the auto-review layer with the same decision used by preview.
 * Hard denies surface as `ask` here only because the reviewer contract cannot
 * deny; the dispatch-time tool gate still blocks execution, so an approval
 * can never override a hard deny. Supervised (forced-ask) decisions skip
 * auto-allow entirely.
 */
export function withAccessReviewer(
  base: ApprovalReviewer,
  decide: (request: ToolApprovalRequest) => Promise<EffectiveAccessDecision>,
): ApprovalReviewer {
  return {
    async review(request) {
      const decision = await decide(request);
      if (decision.decision === "deny") {
        return { action: "ask", reason: `${decision.reasonCode}: ${decision.reason}` };
      }
      if (decision.forcedAsk) {
        return { action: "ask", reason: decision.reason };
      }
      // Allow/ask from policy evaluation keep the existing auto-review
      // semantics (rules/classifier) and their recorded reasons.
      return base.review(request);
    },
  };
}

export type AccessGate = (
  tool: ToolDefinition,
  args: JsonObject,
  ctx: ToolExecutionContext,
) => Promise<EffectiveAccessDecision>;

/**
 * Dispatch-time reauthorization: every tool execution re-evaluates the live
 * decision (identity/grants come from the execution context, which the
 * executor rebuilds from the database at pickup and at resume) immediately
 * before the underlying tool runs. A deny throws before any backend effect.
 */
export function wrapToolDefinitionsWithAccessGate(
  definitions: readonly ToolDefinition[],
  gate: AccessGate,
  onDeny?: (tool: ToolDefinition, decision: EffectiveAccessDecision) => Promise<void> | void,
): ToolDefinition[] {
  return definitions.map((definition) => ({
    ...definition,
    async execute(args: JsonObject, ctx: ToolExecutionContext) {
      const decision = await gate(definition, args, ctx);
      if (decision.decision === "deny") {
        await onDeny?.(definition, decision);
        throw new AccessDeniedError(decision);
      }
      return definition.execute(args, ctx);
    },
  }));
}

export function intersectAccessGrants(
  callerGrants: readonly string[],
  childRequiredGrants: Iterable<string>,
): string[] {
  return intersectGrants(callerGrants, childRequiredGrants);
}

export class AccessDeniedError extends Error {
  readonly code = "ACCESS_DENIED";
  readonly reasonCode: string;

  constructor(decision: EffectiveAccessDecision) {
    super(`${decision.reasonCode}: ${decision.reason}`);
    this.name = "AccessDeniedError";
    this.reasonCode = decision.reasonCode;
  }
}
