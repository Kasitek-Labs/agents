import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import { canonicalManifestJson } from "../applications.js";
import { redactSecrets } from "../security.js";
import { emitWebhookEvent } from "../webhooks.js";
import { WorkflowError, type WorkflowScope } from "./store.js";
import type { WorkflowDefinition, WorkflowStep } from "./contract.js";

/**
 * Workflow action approvals (AGT-36).
 *
 * Approval requests bind an eligible responder (supervisor principal or
 * external client-portal token), separation-of-duty, expiry and a canonical
 * action digest over tenant/scope/workflow/step/operation/normalized action
 * values/expiry. Any change to a normalized action field invalidates prior
 * approval. Execution rechecks current consent, principal grants and digest
 * before running the gated write.
 */

export interface WorkflowActionApprovalRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  run_id: string;
  wait_id: string | null;
  workflow_id: string;
  workflow_revision: number;
  step_id: string;
  operation: string;
  action_fields: string[];
  action_summary: Record<string, unknown>;
  action_digest: string;
  eligible_responders: string[];
  separation_of_duty: boolean;
  portal_token: string | null;
  portal_token_hash: string | null;
  status: "pending" | "approved" | "denied" | "expired" | "invalidated" | "revoked" | "cancelled";
  requested_by_principal_id: string | null;
  decided_by_principal_id: string | null;
  decided_by_label: string | null;
  responder_kind: string | null;
  decision_reason: string | null;
  decision_digest: string | null;
  decision_response_id: string | null;
  expires_at: Date;
  decided_at: Date | null;
  invalidated_at: Date | null;
  invalidation_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

interface ApprovalRunRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  workflow_id: string;
  workflow_revision: number;
  workflow_digest: string;
  definition: WorkflowDefinition;
  status: string;
  input: Record<string, unknown>;
  state: unknown;
  approved_identity: { tenantId?: string; principalId?: string; grants?: string[] };
  created_by_principal_id: string | null;
  opt_out_at: Date | null;
  opt_out_reason: string | null;
  consent: Record<string, unknown> | null;
  cancelled_at: Date | null;
}

interface ApprovalWaitRow {
  id: string;
  run_id: string;
  step_id: string;
  kind: string;
  status: string;
}

const RUN_SCOPE_SQL = (alias: string, start: number): string => {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("tenant_id")} = $${start} and ((${col("project_id")} = $${start + 1} and ${col("environment_id")} = $${start + 2}) or ($${start + 3}::boolean and ${col("project_id")} is null and ${col("environment_id")} is null)))`;
};

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactJson(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactJson(entry)]));
  }
  return value;
}

function getPathValue(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function stateOf(run: ApprovalRunRow): {
  facts: Record<string, unknown>;
  steps: Record<string, unknown>;
} {
  const state = isRecord(run.state) ? run.state : {};
  return {
    facts: isRecord(state.facts) ? state.facts : {},
    steps: isRecord(state.steps) ? state.steps : {},
  };
}

function actionContext(run: ApprovalRunRow): Record<string, unknown> {
  const { facts, steps } = stateOf(run);
  return { ...facts, facts, input: run.input ?? {}, steps };
}

export function computeWorkflowActionDigest(input: {
  run: Pick<
    ApprovalRunRow,
    | "id"
    | "tenant_id"
    | "project_id"
    | "environment_id"
    | "workflow_id"
    | "workflow_revision"
  >;
  stepId: string;
  operation: string;
  actionSummary: Record<string, unknown>;
  expiresAt: Date | string;
}): string {
  return createHash("sha256")
    .update(
      canonicalManifestJson({
        tenantId: input.run.tenant_id,
        projectId: input.run.project_id ?? null,
        environmentId: input.run.environment_id ?? null,
        workflowId: input.run.workflow_id,
        workflowRevision: Number(input.run.workflow_revision),
        runId: input.run.id,
        stepId: input.stepId,
        operation: input.operation,
        actionSummary: input.actionSummary,
        expiresAt: iso(input.expiresAt),
      }),
    )
    .digest("hex");
}

export function computeWorkflowActionSummary(
  run: ApprovalRunRow,
  stepId: string,
  operation: string,
  actionFields: string[],
): Record<string, unknown> {
  const context = actionContext(run);
  const fields: Record<string, unknown> = {};
  for (const field of actionFields) {
    fields[field] = redactJson(getPathValue(context, field) ?? null);
  }
  return redactJson({
    operation,
    stepId,
    fields,
  }) as Record<string, unknown>;
}

export function buildWorkflowActionApprovalRecord(input: {
  run: ApprovalRunRow;
  step: WorkflowStep;
  waitId: string;
  expiresAt: Date;
}): Record<string, unknown> {
  const { run, step, waitId, expiresAt } = input;
  const actionFields = Array.isArray(step.actionFields)
    ? step.actionFields.filter((entry): entry is string => typeof entry === "string")
    : ["slot", "price", "destination", "clientId"];
  const operation =
    typeof step.operation === "string" && step.operation
      ? step.operation
      : typeof step.tool === "string" && step.tool
        ? step.tool
        : step.id;
  const eligibleResponders = Array.isArray(step.approvers) && step.approvers.length
    ? step.approvers.filter((entry): entry is string => typeof entry === "string")
    : ["supervisor"];
  const actionSummary = computeWorkflowActionSummary(run, step.id, operation, actionFields);
  const actionDigest = computeWorkflowActionDigest({
    run,
    stepId: step.id,
    operation,
    actionSummary,
    expiresAt,
  });
  const portalEligible = eligibleResponders.some((entry) => entry === "portal" || entry.startsWith("portal:"));
  const portalToken = portalEligible ? randomBytes(24).toString("hex") : null;
  return {
    id: randomUUID(),
    tenant_id: run.tenant_id,
    project_id: run.project_id,
    environment_id: run.environment_id,
    run_id: run.id,
    wait_id: waitId,
    workflow_id: run.workflow_id,
    workflow_revision: Number(run.workflow_revision),
    step_id: step.id,
    operation,
    action_fields: actionFields,
    action_summary: actionSummary,
    action_digest: actionDigest,
    eligible_responders: eligibleResponders,
    separation_of_duty: step.separationOfDuty === true,
    portal_token: portalToken,
    portal_token_hash: portalToken ? createHash("sha256").update(portalToken).digest("hex") : null,
    requested_by_principal_id: run.approved_identity?.principalId ?? run.created_by_principal_id ?? null,
    expires_at: expiresAt,
  };
}

export async function insertWorkflowActionApproval(
  client: { query: (text: string, values?: unknown[]) => Promise<unknown> },
  record: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `insert into workflow_action_approvals(
       id, tenant_id, project_id, environment_id, run_id, wait_id, workflow_id, workflow_revision,
       step_id, operation, action_fields, action_summary, action_digest, eligible_responders,
       separation_of_duty, portal_token, portal_token_hash, requested_by_principal_id, expires_at
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13, $14::jsonb, $15, $16, $17, $18, $19)`,
    [
      record.id,
      record.tenant_id,
      record.project_id,
      record.environment_id,
      record.run_id,
      record.wait_id,
      record.workflow_id,
      record.workflow_revision,
      record.step_id,
      record.operation,
      JSON.stringify(record.action_fields),
      JSON.stringify(record.action_summary),
      record.action_digest,
      JSON.stringify(record.eligible_responders),
      record.separation_of_duty,
      record.portal_token,
      record.portal_token_hash,
      record.requested_by_principal_id,
      record.expires_at,
    ],
  );
}

export interface ApprovalCaller {
  principalId: string;
  role: "admin" | "user";
  grants: readonly string[];
}

export function principalEligibleForApproval(
  row: Pick<WorkflowActionApprovalRow, "eligible_responders">,
  caller: ApprovalCaller,
): boolean {
  if (caller.role === "admin") return true;
  const entries = Array.isArray(row.eligible_responders) ? row.eligible_responders : [];
  return entries.some((entry) => {
    if (typeof entry !== "string" || !entry) return false;
    if (entry.startsWith("portal")) return false;
    if (entry === "*" || entry === caller.principalId || entry === caller.role) return true;
    if (entry.startsWith("grant:")) return caller.grants.includes(entry.slice("grant:".length));
    return caller.grants.includes(entry);
  });
}

export function selfApprovalBlocked(
  row: Pick<WorkflowActionApprovalRow, "separation_of_duty" | "requested_by_principal_id">,
  principalId: string,
): boolean {
  return row.separation_of_duty === true && row.requested_by_principal_id === principalId;
}

export function serializeWorkflowApproval(
  row: WorkflowActionApprovalRow,
  options: { caller?: ApprovalCaller; includePortal?: boolean; portal?: boolean } = {},
): Record<string, unknown> {
  const eligible = options.caller ? principalEligibleForApproval(row, options.caller) : undefined;
  // Denied (ineligible) callers never receive proposed action values or the
  // confidential action payload; they see only coordination metadata.
  const withholdPayload = options.caller !== undefined && eligible === false;
  const base: Record<string, unknown> = {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    runId: row.run_id,
    waitId: row.wait_id,
    workflowId: row.workflow_id,
    workflowRevision: Number(row.workflow_revision),
    stepId: row.step_id,
    operation: row.operation,
    actionFields: withholdPayload ? [] : row.action_fields,
    actionSummary: withholdPayload ? null : row.action_summary,
    confidentialWithheld: withholdPayload,
    actionDigest: row.action_digest,
    eligibleResponders: row.eligible_responders,
    separationOfDuty: row.separation_of_duty,
    status: row.status,
    requestedByPrincipalId: row.requested_by_principal_id,
    decidedByPrincipalId: row.decided_by_principal_id ?? null,
    decidedBy: row.decided_by_label ?? row.decided_by_principal_id ?? null,
    responderKind: row.responder_kind ?? null,
    decisionReason: row.decision_reason ?? null,
    decisionDigest: row.decision_digest ?? null,
    expiresAt: iso(row.expires_at),
    decidedAt: iso(row.decided_at),
    invalidatedAt: iso(row.invalidated_at),
    invalidationReason: row.invalidation_reason ?? null,
    createdAt: iso(row.created_at),
    portalEligible: Boolean(row.portal_token_hash),
  };
  if (options.caller) {
    base.eligible = eligible;
    base.selfApprovalBlocked = selfApprovalBlocked(row, options.caller.principalId);
  }
  // The client-portal URL embeds a bearer capability. Only the portal caller
  // itself (already holding the token), an admin, or the original requester
  // may receive it; unrelated or ineligible readers never get the capability.
  const mayRevealPortal =
    options.portal === true ||
    (options.caller !== undefined &&
      (options.caller.role === "admin" || options.caller.principalId === row.requested_by_principal_id));
  if ((options.includePortal || options.portal) && mayRevealPortal && row.portal_token_hash && row.portal_token) {
    base.portalUrl = `/v1/client-portal/approvals/${row.portal_token}`;
  }
  return base;
}

function approvalError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return { ok: false, status, code, message, ...(details ? { details } : {}), ...extra };
}

export async function expireWorkflowApprovals(
  db: Database,
  input: { tenantId: string; runId?: string; now?: Date } = { tenantId: "" },
): Promise<{ expiredIds: string[]; runIds: string[] }> {
  const now = input.now ?? new Date();
  const rows = await db.query<{ id: string; run_id: string; wait_id: string | null }>(
    `update workflow_action_approvals
     set status = 'expired', invalidation_reason = 'expired', invalidated_at = now(), updated_at = now()
     where tenant_id = $1
       and status = 'pending'
       and expires_at <= $2
       ${input.runId ? "and run_id = $3" : ""}
     returning id, run_id, wait_id`,
    input.runId ? [input.tenantId, now, input.runId] : [input.tenantId, now],
  );
  const expiredIds: string[] = [];
  const runIds = new Set<string>();
  for (const row of rows) {
    expiredIds.push(row.id);
    runIds.add(row.run_id);
    if (row.wait_id) {
      await db.query(
        `update workflow_run_waits
         set status = 'expired', resolution = '{"expired":true}'::jsonb, resolved_at = now()
         where id = $1 and status = 'pending'`,
        [row.wait_id],
      );
      await db.query(
        `update workflow_wait_responses set status = 'stale', updated_at = now()
         where run_id = $1 and status = 'pending'`,
        [row.run_id],
      );
      await db.query(
        `update workflow_outbox set status = 'done', completed_at = now(), updated_at = now(), last_error = 'approval_expired'
         where run_id = $1 and status = 'pending'`,
        [row.run_id],
      );
    }
  }
  return { expiredIds, runIds: [...runIds] };
}

async function loadApproval(
  db: Database,
  approvalId: string,
  scope?: WorkflowScope,
): Promise<WorkflowActionApprovalRow | undefined> {
  if (scope) {
    return db.one<WorkflowActionApprovalRow>(
      `select * from workflow_action_approvals where id = $1 and ${RUN_SCOPE_SQL("", 2)}`,
      [approvalId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
    );
  }
  return db.one<WorkflowActionApprovalRow>(`select * from workflow_action_approvals where id = $1`, [approvalId]);
}

export async function getWorkflowApproval(
  db: Database,
  scope: WorkflowScope,
  approvalId: string,
  caller?: ApprovalCaller,
): Promise<Record<string, unknown>> {
  await expireWorkflowApprovals(db, { tenantId: scope.tenantId, runId: undefined });
  const row = await loadApproval(db, approvalId, scope);
  if (!row) throw new WorkflowError(404, "NOT_FOUND", "workflow approval not found");
  return serializeWorkflowApproval(row, { caller, includePortal: true });
}

export async function listWorkflowApprovals(
  db: Database,
  scope: WorkflowScope,
  options: { status?: string; runId?: string; limit?: number; caller?: ApprovalCaller } = {},
): Promise<Array<Record<string, unknown>>> {
  await expireWorkflowApprovals(db, { tenantId: scope.tenantId, ...(options.runId ? { runId: options.runId } : {}) });
  const rows = await db.query<WorkflowActionApprovalRow>(
    `select * from workflow_action_approvals
     where ${RUN_SCOPE_SQL("", 1)}
       and ($5::text is null or status = $5)
       and ($6::text is null or run_id = $6)
     order by created_at desc limit $7`,
    [
      scope.tenantId,
      scope.projectId,
      scope.environmentId,
      scope.legacyDefault,
      options.status ?? null,
      options.runId ?? null,
      Math.min(Math.max(options.limit ?? 100, 1), 200),
    ],
  );
  return rows.map((row) => serializeWorkflowApproval(row, { caller: options.caller }));
}

function recomputeApprovalDigest(run: ApprovalRunRow, approval: WorkflowActionApprovalRow): string {
  const summary = computeWorkflowActionSummary(run, approval.step_id, approval.operation, approval.action_fields);
  return computeWorkflowActionDigest({
    run,
    stepId: approval.step_id,
    operation: approval.operation,
    actionSummary: summary,
    expiresAt: approval.expires_at,
  });
}

async function invalidateWaitForApproval(
  client: { query: (text: string, values?: unknown[]) => Promise<unknown> },
  runId: string,
  waitId: string | null,
  code: string,
): Promise<void> {
  if (!waitId) return;
  await client.query(
    `update workflow_run_waits
     set status = 'expired', resolution = $2::jsonb, resolved_at = now()
     where id = $1 and status = 'pending'`,
    [waitId, JSON.stringify({ expired: true, reason: code })],
  );
  await client.query(
    `update workflow_wait_responses set status = 'stale', updated_at = now()
     where run_id = $1 and status = 'pending'`,
    [runId],
  );
  await client.query(
    `update workflow_outbox set status = 'done', completed_at = now(), updated_at = now(), last_error = $2
     where run_id = $1 and status = 'pending'`,
    [runId, `approval_${code}`],
  );
}

export interface DecideWorkflowApprovalInput {
  scope: WorkflowScope;
  approvalId: string;
  approved: boolean;
  reason?: string;
  expectedDigest?: string;
  responder:
    | { kind: "principal"; principalId: string; role: "admin" | "user"; grants: readonly string[] }
    | { kind: "portal"; token: string; label?: string };
}

export async function decideWorkflowApproval(
  db: Database,
  input: DecideWorkflowApprovalInput,
): Promise<Record<string, unknown>> {
  return db.tx(async (client) => {
    const approvalResult = await client.query<WorkflowActionApprovalRow>(
      `select * from workflow_action_approvals where id = $1 and ${RUN_SCOPE_SQL("", 2)} for update`,
      [input.approvalId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
    );
    const approval = approvalResult.rows[0];
    if (!approval) return approvalError(404, "NOT_FOUND", "workflow approval not found");
    const now = new Date();
    if (approval.status === "pending" && approval.expires_at.getTime() <= now.getTime()) {
      await client.query(
        `update workflow_action_approvals
         set status = 'expired', invalidation_reason = 'expired', invalidated_at = now(), updated_at = now()
         where id = $1`,
        [approval.id],
      );
      await invalidateWaitForApproval(client, approval.run_id, approval.wait_id, "expired");
      return approvalError(409, "APPROVAL_EXPIRED", "approval request has expired", { approvalId: approval.id }, { runId: approval.run_id });
    }
    if (approval.status !== "pending") {
      const codeMap: Record<string, string> = {
        approved: "APPROVAL_ALREADY_DECIDED",
        denied: "APPROVAL_ALREADY_DECIDED",
        expired: "APPROVAL_EXPIRED",
        invalidated: "APPROVAL_INVALIDATED",
        revoked: "APPROVAL_REVOKED",
        cancelled: "APPROVAL_CANCELLED",
      };
      return approvalError(
        409,
        codeMap[approval.status] ?? "APPROVAL_NOT_PENDING",
        `approval is ${approval.status}; a decision can no longer be applied`,
        { approvalId: approval.id, status: approval.status },
        { runId: approval.run_id },
      );
    }
    const waitResult = await client.query<ApprovalWaitRow>(
      `select * from workflow_run_waits where id = $1 for update`,
      [approval.wait_id],
    );
    const wait = waitResult.rows[0];
    if (!wait || wait.status !== "pending" || wait.kind !== "approval") {
      return approvalError(
        409,
        "APPROVAL_WAIT_NOT_PENDING",
        "approval wait is no longer pending",
        { approvalId: approval.id },
        { runId: approval.run_id },
      );
    }
    const runResult = await client.query<ApprovalRunRow>(
      `select * from workflow_runs where id = $1 for update`,
      [approval.run_id],
    );
    const run = runResult.rows[0];
    if (!run) return approvalError(404, "NOT_FOUND", "workflow run not found");
    if (run.status === "cancelled" || run.cancelled_at) {
      return approvalError(409, "WORKFLOW_CANCELLED", "workflow run was cancelled", {}, { runId: run.id });
    }
    if (["completed", "failed"].includes(run.status)) {
      return approvalError(409, "RUN_TERMINAL", `workflow run is ${run.status}`, {}, { runId: run.id });
    }
    if (run.opt_out_at || (isRecord(run.consent) && run.consent.granted === false)) {
      await client.query(
        `update workflow_action_approvals
         set status = 'invalidated', invalidation_reason = 'opted_out', invalidated_at = now(), updated_at = now()
         where id = $1`,
        [approval.id],
      );
      await invalidateWaitForApproval(client, approval.run_id, approval.wait_id, "opted_out");
      return approvalError(409, "OPTED_OUT", "client opted out; approval cannot proceed", {}, { runId: run.id });
    }
    if (input.responder.kind === "portal") {
      const tokenHash = createHash("sha256").update(input.responder.token).digest("hex");
      const portalEligible = approval.eligible_responders.some((entry) => entry === "portal" || entry.startsWith("portal:"));
      if (!approval.portal_token_hash || approval.portal_token_hash !== tokenHash || !portalEligible) {
        return approvalError(403, "NOT_ELIGIBLE", "portal token is not an eligible approver for this action");
      }
    } else {
      const eligible = principalEligibleForApproval(approval, input.responder);
      if (!eligible) {
        return approvalError(403, "NOT_ELIGIBLE", "approver is not eligible for this action", {
          eligibleResponders: approval.eligible_responders,
        });
      }
      if (selfApprovalBlocked(approval, input.responder.principalId)) {
        return approvalError(403, "SELF_APPROVAL_FORBIDDEN", "separation of duty forbids approving your own request");
      }
    }
    if (input.expectedDigest && input.expectedDigest !== approval.action_digest) {
      return approvalError(409, "APPROVAL_STALE", "action digest does not match the approval", {
        approvalId: approval.id,
        expectedDigest: approval.action_digest,
        actualDigest: input.expectedDigest,
      });
    }
    const currentDigest = recomputeApprovalDigest(run, approval);
    if (currentDigest !== approval.action_digest) {
      await client.query(
        `update workflow_action_approvals
         set status = 'invalidated', invalidation_reason = 'action_changed', invalidated_at = now(), updated_at = now()
         where id = $1`,
        [approval.id],
      );
      await invalidateWaitForApproval(client, approval.run_id, approval.wait_id, "action_changed");
      return approvalError(
        409,
        "APPROVAL_STALE",
        "action details changed; prior approval is no longer valid",
        { approvalId: approval.id, expectedDigest: approval.action_digest, actualDigest: currentDigest },
        { runId: run.id },
      );
    }
    const responseId = randomUUID();
    const outboxId = randomUUID();
    const decidedByPrincipalId = input.responder.kind === "principal" ? input.responder.principalId : null;
    const decidedByLabel =
      input.responder.kind === "portal"
        ? input.responder.label ?? "client-portal"
        : input.responder.principalId;
    const response = {
      approved: input.approved,
      reason: input.reason ?? null,
      decidedBy: decidedByLabel,
      responderKind: input.responder.kind,
      actionDigest: approval.action_digest,
    };
    await client.query(
      `insert into workflow_outbox(id, tenant_id, run_id, kind, payload, status)
       values ($1, $2, $3, 'approval.decision', $4::jsonb, 'pending')`,
      [outboxId, approval.tenant_id, approval.run_id, JSON.stringify({ responseId, stepId: approval.step_id, waitId: approval.wait_id })],
    );
    await client.query(
      `insert into workflow_wait_responses(
         id, tenant_id, run_id, wait_id, step_id, response, status, outbox_id, created_by_principal_id
       ) values ($1, $2, $3, $4, $5, $6::jsonb, 'pending', $7, $8)`,
      [
        responseId,
        approval.tenant_id,
        approval.run_id,
        approval.wait_id,
        approval.step_id,
        JSON.stringify(response),
        outboxId,
        decidedByPrincipalId,
      ],
    );
    const updated = await client.query<WorkflowActionApprovalRow>(
      `update workflow_action_approvals
       set status = $2, decided_by_principal_id = $3, decided_by_label = $4, responder_kind = $5,
           decision_reason = $6, decision_digest = $7, decision_response_id = $8, decided_at = now(), updated_at = now()
       where id = $1 returning *`,
      [
        approval.id,
        input.approved ? "approved" : "denied",
        decidedByPrincipalId,
        decidedByLabel,
        input.responder.kind,
        input.reason ?? null,
        approval.action_digest,
        responseId,
      ],
    );
    const row = updated.rows[0]!;
    await emitWebhookEvent(client, {
      scope: {
        tenantId: approval.tenant_id,
        projectId: approval.project_id,
        environmentId: approval.environment_id,
        legacyDefault: approval.project_id === null && approval.environment_id === null,
      },
      type: "workflow.approval.decided",
      payload: {
        approvalId: approval.id,
        runId: approval.run_id,
        workflowId: approval.workflow_id,
        workflowRevision: Number(approval.workflow_revision),
        stepId: approval.step_id,
        operation: approval.operation,
        approved: input.approved,
        responderKind: input.responder.kind,
        actionDigest: approval.action_digest,
      },
    });
    return {
      ok: true,
      approval: serializeWorkflowApproval(row, { includePortal: false }),
      runId: approval.run_id,
      responseId,
      waitId: approval.wait_id,
      approved: input.approved,
    };
  });
}

export async function revokeWorkflowApproval(
  db: Database,
  input: { scope: WorkflowScope; approvalId: string; actor: ApprovalCaller; reason?: string },
): Promise<Record<string, unknown>> {
  const outcome = await db.tx(async (client) => {
    const result = await client.query<WorkflowActionApprovalRow>(
      `select * from workflow_action_approvals where id = $1 and ${RUN_SCOPE_SQL("", 2)} for update`,
      [input.approvalId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
    );
    const approval = result.rows[0];
    if (!approval) return approvalError(404, "NOT_FOUND", "workflow approval not found");
    if (input.actor.role !== "admin" && approval.requested_by_principal_id !== input.actor.principalId) {
      return approvalError(403, "FORBIDDEN", "only an admin or the requester can revoke this approval");
    }
    if (approval.status === "revoked") {
      return { ok: true, approval: serializeWorkflowApproval(approval), runId: approval.run_id, alreadyRevoked: true };
    }
    if (!["pending", "approved"].includes(approval.status)) {
      return approvalError(409, "APPROVAL_NOT_ACTIVE", `approval is ${approval.status} and cannot be revoked`);
    }
    const updated = await client.query<WorkflowActionApprovalRow>(
      `update workflow_action_approvals
       set status = 'revoked', invalidation_reason = $2, invalidated_at = now(), updated_at = now()
       where id = $1 returning *`,
      [approval.id, input.reason ?? "revoked"],
    );
    await invalidateWaitForApproval(client, approval.run_id, approval.wait_id, "revoked");
    return {
      ok: true,
      approval: serializeWorkflowApproval(updated.rows[0]!),
      runId: approval.run_id,
    };
  });
  return outcome;
}

export async function requestWorkflowChange(
  db: Database,
  input: {
    scope: WorkflowScope;
    runId: string;
    changes: Record<string, unknown>;
    reason?: string;
    principalId?: string;
  },
): Promise<Record<string, unknown>> {
  return db.tx(async (client) => {
    const runResult = await client.query<ApprovalRunRow>(
      `select * from workflow_runs where id = $1 and ${RUN_SCOPE_SQL("", 2)} for update`,
      [input.runId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
    );
    const run = runResult.rows[0];
    if (!run) throw new WorkflowError(404, "NOT_FOUND", "workflow run not found");
    if (run.status === "cancelled" || run.cancelled_at) {
      throw new WorkflowError(409, "WORKFLOW_CANCELLED", "workflow run was cancelled");
    }
    if (["completed", "failed"].includes(run.status)) {
      throw new WorkflowError(409, "RUN_TERMINAL", `workflow run is ${run.status}`);
    }
    const previousState = isRecord(run.state) ? run.state : {};
    const facts = isRecord(previousState.facts) ? previousState.facts : {};
    const nextState = {
      ...previousState,
      facts: { ...facts, ...input.changes },
      changeRequests: [
        ...(Array.isArray(previousState.changeRequests) ? previousState.changeRequests : []),
        {
          changes: input.changes,
          reason: input.reason ?? null,
          principalId: input.principalId ?? null,
          at: new Date().toISOString(),
        },
      ],
    };
    const updatedRun: ApprovalRunRow = { ...run, state: nextState };
    const approvals = await client.query<WorkflowActionApprovalRow>(
      `select * from workflow_action_approvals
       where run_id = $1 and status in ('pending', 'approved')
       order by created_at desc for update`,
      [run.id],
    );
    const invalidated: Array<Record<string, unknown>> = [];
    for (const approval of approvals.rows) {
      const currentDigest = recomputeApprovalDigest(updatedRun, approval);
      if (currentDigest === approval.action_digest) continue;
      await client.query(
        `update workflow_action_approvals
         set status = 'invalidated', invalidation_reason = 'action_changed', invalidated_at = now(), updated_at = now()
         where id = $1`,
        [approval.id],
      );
      if (approval.status === "pending") {
        await invalidateWaitForApproval(client, run.id, approval.wait_id, "action_changed");
      }
      invalidated.push({
        approvalId: approval.id,
        stepId: approval.step_id,
        previousDigest: approval.action_digest,
        currentDigest,
      });
      await emitWebhookEvent(client, {
        scope: {
          tenantId: run.tenant_id,
          projectId: run.project_id,
          environmentId: run.environment_id,
          legacyDefault: run.project_id === null && run.environment_id === null,
        },
        type: "workflow.approval.invalidated",
        payload: {
          approvalId: approval.id,
          runId: run.id,
          workflowId: approval.workflow_id,
          stepId: approval.step_id,
          operation: approval.operation,
          reason: "action_changed",
        },
      });
    }
    const updated = await client.query<ApprovalRunRow>(
      `update workflow_runs set state = $2::jsonb, updated_at = now() where id = $1 returning *`,
      [run.id, JSON.stringify(nextState)],
    );
    return {
      run: updated.rows[0]!,
      invalidatedApprovals: invalidated,
      changedFacts: Object.keys(input.changes),
    };
  });
}

export async function updateWorkflowConsent(
  db: Database,
  input: {
    scope: WorkflowScope;
    runId: string;
    principalId?: string;
    granted?: boolean;
    optOut?: boolean;
    reason?: string;
  },
): Promise<Record<string, unknown>> {
  return db.tx(async (client) => {
    const runResult = await client.query<ApprovalRunRow>(
      `select * from workflow_runs where id = $1 and ${RUN_SCOPE_SQL("", 2)} for update`,
      [input.runId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
    );
    const run = runResult.rows[0];
    if (!run) throw new WorkflowError(404, "NOT_FOUND", "workflow run not found");
    if (["completed", "failed", "cancelled"].includes(run.status)) {
      throw new WorkflowError(409, "RUN_TERMINAL", `workflow run is ${run.status}`);
    }
    const withdraw = input.optOut === true || input.granted === false;
    const consent = {
      ...(isRecord(run.consent) ? run.consent : {}),
      granted: withdraw ? false : input.granted === true ? true : (isRecord(run.consent) ? run.consent.granted !== false : true),
      ...(input.reason ? { reason: input.reason } : {}),
      updatedAt: new Date().toISOString(),
    };
    const updated = await client.query<ApprovalRunRow>(
      withdraw
        ? `update workflow_runs
           set consent = $2::jsonb, opt_out_at = coalesce(opt_out_at, now()), opt_out_reason = $3, updated_at = now()
           where id = $1 returning *`
        : `update workflow_runs set consent = $2::jsonb, updated_at = now() where id = $1 returning *`,
      withdraw
        ? [run.id, JSON.stringify(consent), input.reason ?? "opted_out"]
        : [run.id, JSON.stringify(consent)],
    );
    const invalidated: string[] = [];
    if (withdraw) {
      const approvals = await client.query<WorkflowActionApprovalRow>(
        `select * from workflow_action_approvals
         where run_id = $1 and status in ('pending', 'approved')
         order by created_at desc for update`,
        [run.id],
      );
      for (const approval of approvals.rows) {
        await client.query(
          `update workflow_action_approvals
           set status = 'invalidated', invalidation_reason = 'opted_out', invalidated_at = now(), updated_at = now()
           where id = $1`,
          [approval.id],
        );
        if (approval.status === "pending") {
          await invalidateWaitForApproval(client, run.id, approval.wait_id, "opted_out");
        }
        invalidated.push(approval.id);
        await emitWebhookEvent(client, {
          scope: {
            tenantId: run.tenant_id,
            projectId: run.project_id,
            environmentId: run.environment_id,
            legacyDefault: run.project_id === null && run.environment_id === null,
          },
          type: "workflow.approval.invalidated",
          payload: {
            approvalId: approval.id,
            runId: run.id,
            workflowId: approval.workflow_id,
            stepId: approval.step_id,
            operation: approval.operation,
            reason: "opted_out",
          },
        });
      }
    }
    return {
      run: updated.rows[0]!,
      invalidatedApprovalIds: invalidated,
      consent,
    };
  });
}

export async function getWorkflowApprovalByPortalToken(
  db: Database,
  token: string,
): Promise<WorkflowActionApprovalRow | undefined> {
  const hash = createHash("sha256").update(token).digest("hex");
  const row = await db.one<WorkflowActionApprovalRow>(
    `select * from workflow_action_approvals where portal_token_hash = $1 limit 1`,
    [hash],
  );
  if (!row) return undefined;
  await expireWorkflowApprovals(db, { tenantId: row.tenant_id, runId: row.run_id });
  return db.one<WorkflowActionApprovalRow>(`select * from workflow_action_approvals where id = $1`, [row.id]);
}

export async function currentPrincipalGrants(
  db: Database,
  tenantId: string,
  principalId: string,
): Promise<string[] | undefined> {
  const row = await db.one<{ grants: string[] | null }>(
    `select grants from principals where id = $1 and tenant_id = $2`,
    [principalId, tenantId],
  );
  if (!row) return undefined;
  return Array.isArray(row.grants) ? row.grants : [];
}

export function grantsSatisfyList(held: readonly string[], required: readonly string[] | undefined): boolean {
  if (!required || required.length === 0) return true;
  if (held.includes("*")) return true;
  return required.every((grant) => held.includes(grant));
}

export async function recheckWorkflowApprovalAtExecution(
  db: Database,
  input: {
    run: ApprovalRunRow;
    definition: WorkflowDefinition;
    stepId: string;
    requiredGrants?: readonly string[];
  },
): Promise<WorkflowActionApprovalRow[]> {
  const edges = Array.isArray(input.definition.edges) ? input.definition.edges : [];
  const steps = Array.isArray(input.definition.steps) ? input.definition.steps : [];
  // Collect every upstream approval step that gates this write step.
  const visited = new Set<string>();
  const queue = [input.stepId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of edges) {
      if (edge.to === current && !visited.has(edge.from)) {
        visited.add(edge.from);
        queue.push(edge.from);
      }
    }
  }
  const gateStepIds = [...visited].filter((id) =>
    steps.some((step) => step.id === id && step.kind === "approval"),
  );
  if (gateStepIds.length === 0) return [];
  const gateApprovals: WorkflowActionApprovalRow[] = [];
  for (const gateStepId of gateStepIds) {
    const approval = await db.one<WorkflowActionApprovalRow>(
      `select * from workflow_action_approvals
       where run_id = $1 and step_id = $2
       order by created_at desc limit 1`,
      [input.run.id, gateStepId],
    );
    if (!approval) {
      throw new WorkflowError(409, "APPROVAL_REQUIRED", "approval gate has no approval record", {
        stepId: gateStepId,
      });
    }
    if (approval.status !== "approved") {
      const code =
        approval.status === "pending"
          ? "APPROVAL_PENDING"
          : approval.status === "denied"
            ? "APPROVAL_DENIED"
            : approval.status === "expired"
              ? "APPROVAL_EXPIRED"
              : approval.status === "revoked"
                ? "APPROVAL_REVOKED"
                : "APPROVAL_INVALIDATED";
      throw new WorkflowError(409, code, `approval gate is ${approval.status}`, {
        approvalId: approval.id,
        status: approval.status,
      });
    }
    if (approval.expires_at.getTime() <= Date.now()) {
      await db.query(
        `update workflow_action_approvals set status = 'expired', invalidation_reason = 'expired',
           invalidated_at = now(), updated_at = now() where id = $1 and status = 'approved'`,
        [approval.id],
      );
      throw new WorkflowError(409, "APPROVAL_EXPIRED", "approval expired before execution", {
        approvalId: approval.id,
      });
    }
    const currentDigest = recomputeApprovalDigest(input.run, approval);
    if (currentDigest !== approval.action_digest || approval.decision_digest !== approval.action_digest) {
      await db.query(
        `update workflow_action_approvals
         set status = 'invalidated', invalidation_reason = 'action_changed', invalidated_at = now(), updated_at = now()
         where id = $1`,
        [approval.id],
      );
      throw new WorkflowError(409, "APPROVAL_STALE", "action details changed after approval; execution blocked", {
        approvalId: approval.id,
        expectedDigest: approval.action_digest,
        actualDigest: currentDigest,
      });
    }
    gateApprovals.push(approval);
  }
  if (input.requiredGrants && input.requiredGrants.length > 0) {
    const principalId = input.run.approved_identity?.principalId ?? input.run.created_by_principal_id ?? "";
    const grants = await currentPrincipalGrants(db, input.run.tenant_id, principalId);
    if (!grants || !grantsSatisfyList(grants, input.requiredGrants)) {
      throw new WorkflowError(403, "GRANTS_REVOKED", "requester no longer holds the grants required for this action", {
        requiredGrants: input.requiredGrants,
      });
    }
  }
  return gateApprovals;
}
