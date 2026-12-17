import { useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Info,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { useConsole } from "../app/store";
import type { ApprovalFixture } from "../data/fixtures";
import { Badge, Button, EmptyState, Modal, cx } from "../components/ui";

type ApprovalFilter = "pending" | "all" | "resolved";

function InteractionFields({
  fields,
  values,
  onChange,
}: {
  fields: NonNullable<ApprovalFixture["fields"]>;
  values: Record<string, string>;
  onChange: (name: string, value: string) => void;
}) {
  return (
    <>
      {fields.map((field) => (
        <label key={field.name} className="field">
          <span className="field-label">
            {field.name}
            {field.required ? <span className="field-optional">Required</span> : null}
          </span>
          {field.options && field.options.length > 0 ? (
            <select
              className="select-input"
              style={{ width: "100%" }}
              value={values[field.name] ?? ""}
              onChange={(event) => onChange(field.name, event.target.value)}
            >
              <option value="">Choose…</option>
              {field.options.map((option) => (
                <option key={option} value={option}>{option}</option>
              ))}
            </select>
          ) : (
            <input
              className="text-input"
              value={values[field.name] ?? ""}
              onChange={(event) => onChange(field.name, event.target.value)}
              placeholder={`Enter ${field.name}`}
            />
          )}
        </label>
      ))}
    </>
  );
}

function approvalStatusBadge(status: ApprovalFixture["status"]) {
  if (status === "approved") return <Badge tone="success">Approved</Badge>;
  if (status === "rejected") return <Badge tone="danger">Rejected</Badge>;
  return <Badge tone="warning">Pending</Badge>;
}

export function ApprovalsScreen() {
  const {
    approvals,
    allAgents,
    role,
    decideApproval,
    navigate,
    pushToast,
    fixtureMode,
    runtimeMode,
    permissions,
    refresh,
  } = useConsole();
  const [filter, setFilter] = useState<ApprovalFilter>("pending");
  const [decisionTarget, setDecisionTarget] = useState<{
    approval: ApprovalFixture;
    decision: "approved" | "rejected";
  } | null>(null);
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [interactionValues, setInteractionValues] = useState<Record<string, string>>({});
  const canDecide = runtimeMode === "fixture" ? role !== "member" : permissions.approve;

  const pending = useMemo(() => approvals.filter((approval) => approval.status === "pending"), [approvals]);
  const resolved = useMemo(() => approvals.filter((approval) => approval.status !== "pending"), [approvals]);
  const filtered = useMemo(() => {
    if (filter === "pending") return pending;
    if (filter === "resolved") return resolved;
    return approvals;
  }, [approvals, filter, pending, resolved]);

  const agentFor = (approval: ApprovalFixture) => allAgents.find((agent) => agent.id === approval.agentId);

  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Approvals</h1>
          <p className="page-subtitle">
            Pending human decisions stay in one visible queue. Review the requested action and its impact before
            approving; every decision is final and recorded.
          </p>
        </div>
        {pending.length > 0 ? (
          <div className="page-actions">
            <Badge tone="warning">
              <Clock3 size={12} /> {pending.length} pending
            </Badge>
          </div>
        ) : null}
      </div>

      {!canDecide ? (
        <div className="callout callout-info" style={{ marginBottom: 14 }}>
          <ShieldCheck size={16} />
          <div>Your current role can inspect approvals but cannot approve or reject them.</div>
        </div>
      ) : null}

      <div className="filters-bar">
        <div className="subtabs" style={{ marginBottom: 0 }} aria-label="Filter approvals">
          <button
            type="button"
            className={cx("pill-filter", filter === "pending" && "active")}
            onClick={() => setFilter("pending")}
          >
            Pending <span className="faint">{pending.length}</span>
          </button>
          <button
            type="button"
            className={cx("pill-filter", filter === "resolved" && "active")}
            onClick={() => setFilter("resolved")}
          >
            Resolved <span className="faint">{resolved.length}</span>
          </button>
          <button
            type="button"
            className={cx("pill-filter", filter === "all" && "active")}
            onClick={() => setFilter("all")}
          >
            All <span className="faint">{approvals.length}</span>
          </button>
        </div>
      </div>

      {fixtureMode === "empty" || approvals.length === 0 ? (
        <EmptyState
          icon={<ShieldCheck size={20} />}
          title="No pending approvals"
          description="When an agent requests a human input or waits at an approval-gated step, the request appears here with its initiator, agent and impact."
          action={
            <Button variant="primary" onClick={() => navigate("/agents")}>
              Open Agents
            </Button>
          }
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<CheckCircle2 size={20} />}
          title={filter === "pending" ? "Nothing waiting for you" : "No resolved approvals yet"}
          description={
            filter === "pending"
              ? "Every pending human input has been decided. You can review earlier decisions at any time."
              : "Decisions you make will stay available here with who requested them and what they affected."
          }
          action={
            <Button variant="secondary" onClick={() => setFilter("all")}>
              View all approvals
            </Button>
          }
        />
      ) : (
        <div className="stack">
          {filtered.map((approval) => {
            const agent = agentFor(approval);
            const isPending = approval.status === "pending";
            return (
              <article key={approval.id} className="card card-pad">
                <div className="row-between wrap" style={{ alignItems: "flex-start", gap: 10 }}>
                  <div style={{ minWidth: 0 }}>
                    <div className="row wrap" style={{ gap: 6 }}>
                      <Badge tone="neutral">
                        {approval.kind === "workflow" ? "Workflow step" : "Human input"}
                      </Badge>
                      {approvalStatusBadge(approval.status)}
                    </div>
                    <h2 className="card-title" style={{ marginTop: 8, fontSize: 15 }}>
                      {approval.title}
                    </h2>
                  </div>
                  {agent ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => navigate(`/agents/${agent.id}/overview`)}
                    >
                      Open {agent.name}
                    </Button>
                  ) : null}
                </div>

                <p style={{ fontSize: 13, color: "var(--ink-2)", marginTop: 9 }}>{approval.summary}</p>

                <div className="muted-box" style={{ marginTop: 12 }}>
                  <div className="field-label" style={{ marginBottom: 4 }}>Impact</div>
                  <p style={{ fontSize: 12.5, color: "var(--ink-2)" }}>{approval.impact}</p>
                </div>

                <dl className="meta-grid" style={{ margin: "12px 0 0" }}>
                  <div className="meta-item">
                    <dt>Agent</dt>
                    <dd>{approval.agentName}</dd>
                  </div>
                  <div className="meta-item">
                    <dt>Requested by</dt>
                    <dd>{approval.requester}</dd>
                  </div>
                  <div className="meta-item">
                    <dt>Requested</dt>
                    <dd>{approval.requestedAt}</dd>
                  </div>
                </dl>

                {isPending ? (
                  (() => {
                    const eligible =
                      canDecide &&
                      approval.eligible !== false &&
                      !approval.selfApprovalBlocked &&
                      (approval.kind !== "interaction" || (approval.fields?.length ?? 0) >= 0);
                    const reason = !canDecide
                      ? "View-only role: ask an operator or owner to decide."
                      : approval.selfApprovalBlocked
                        ? "You requested this action; another eligible approver must decide."
                        : approval.eligible === false
                          ? "Your principal is not an eligible responder for this request."
                          : approval.kind === "interaction"
                            ? "You will review and submit the response once; repeat submissions are ignored."
                            : "You will review the impact once more before confirming.";
                    return (
                      <div className="row wrap" style={{ marginTop: 14, alignItems: "center" }}>
                        <Button
                          variant="primary"
                          disabled={!eligible}
                          title={!eligible ? reason : undefined}
                          onClick={() => {
                            setDecisionError(null);
                            setDecisionTarget({ approval, decision: "approved" });
                            const defaults: Record<string, string> = {};
                            for (const field of approval.fields ?? []) {
                              defaults[field.name] = field.options?.[0] ?? "";
                            }
                            setInteractionValues(defaults);
                          }}
                        >
                          {approval.kind === "interaction" ? (
                            <>
                              <CheckCircle2 size={15} /> Respond
                            </>
                          ) : (
                            <>
                              <CheckCircle2 size={15} /> Approve
                            </>
                          )}
                        </Button>
                        {approval.kind === "workflow" ? (
                          <Button
                            variant="secondary"
                            disabled={!eligible}
                            title={!eligible ? reason : undefined}
                            onClick={() => {
                              setDecisionError(null);
                              setDecisionTarget({ approval, decision: "rejected" });
                            }}
                          >
                            <XCircle size={15} /> Reject
                          </Button>
                        ) : null}
                        <span className="field-hint">{reason}</span>
                      </div>
                    );
                  })()
                ) : (
                  <div className="callout callout-info" style={{ marginTop: 14 }}>
                    <Info size={16} />
                    <div>
                      {approval.status === "approved"
                        ? "Approved. This request can continue, and duplicate decisions are ignored."
                        : "Rejected. The waiting step stops and no external action runs."}
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      <Modal
        open={decisionTarget !== null}
        title={
          decisionTarget
            ? decisionTarget.approval.kind === "interaction"
              ? "Submit human input?"
              : decisionTarget.decision === "approved"
                ? "Approve this request?"
                : "Reject this request?"
            : "Decision"
        }
        description="This decision is final and recorded in the audit log."
        onClose={() => {
          if (decisionBusy) return;
          setDecisionTarget(null);
          setDecisionError(null);
        }}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDecisionTarget(null)} disabled={decisionBusy}>
              Cancel
            </Button>
            <Button
              variant={decisionTarget?.decision === "approved" ? "primary" : "danger"}
              disabled={decisionBusy}
              onClick={() => {
                if (!decisionTarget || decisionBusy) return;
                const { approval, decision } = decisionTarget;
                if (approval.kind === "interaction") {
                  const missing = (approval.fields ?? []).filter(
                    (field) => field.required && !(interactionValues[field.name] ?? "").trim(),
                  );
                  if (missing.length > 0) {
                    setDecisionError(`Fill required field${missing.length === 1 ? "" : "s"}: ${missing.map((field) => field.name).join(", ")}`);
                    return;
                  }
                }
                const response =
                  approval.kind === "interaction"
                    ? Object.fromEntries(
                        Object.entries(interactionValues).filter(([, value]) => value.trim() !== ""),
                      )
                    : undefined;
                setDecisionBusy(true);
                setDecisionError(null);
                void decideApproval(approval.id, decision, response).then(async (result) => {
                  setDecisionBusy(false);
                  if (result.ok) {
                    setDecisionTarget(null);
                    pushToast(
                      approval.kind === "interaction"
                        ? `Response committed for “${approval.title}”.`
                        : decision === "approved"
                          ? `“${approval.title}” approved. The waiting step can continue.`
                          : `“${approval.title}” rejected. No external action will run.`,
                    );
                    return;
                  }
                  if (result.code && /STALE|CONFLICT|GONE|EXPIRED|ALREADY|NOT_FOUND/.test(result.code)) {
                    setDecisionTarget(null);
                    pushToast(result.message, "danger");
                    await refresh();
                    return;
                  }
                  setDecisionError(result.message);
                });
              }}
            >
              {decisionBusy
                ? "Submitting…"
                : decisionTarget?.approval.kind === "interaction"
                  ? "Submit response"
                  : decisionTarget?.decision === "approved"
                    ? "Approve request"
                    : "Reject request"}
            </Button>
          </>
        }
      >
        {decisionTarget ? (
          <>
            {decisionError ? (
              <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
                <AlertTriangle size={16} />
                <div>{decisionError}</div>
              </div>
            ) : null}
            {decisionTarget.approval.kind === "interaction" && (decisionTarget.approval.fields?.length ?? 0) > 0 ? (
              <p className="field-hint" style={{ marginBottom: 10 }}>
                The run is waiting for these fields. Submission commits this response once.
              </p>
            ) : null}
            {decisionTarget.approval.kind === "interaction" && (decisionTarget.approval.fields?.length ?? 0) > 0 ? (
              <InteractionFields
                fields={decisionTarget.approval.fields ?? []}
                values={interactionValues}
                onChange={(name, value) => setInteractionValues((current) => ({ ...current, [name]: value }))}
              />
            ) : null}
            <div className="muted-box" style={{ marginBottom: 12 }}>
              <div className="cell-title">{decisionTarget.approval.title}</div>
              <div className="cell-sub">
                {decisionTarget.approval.agentName} · requested by {decisionTarget.approval.requester}
              </div>
            </div>
            <p style={{ fontSize: 13, color: "var(--ink-2)", marginBottom: 10 }}>
              {decisionTarget.approval.impact}
            </p>
            <div
              className={
                decisionTarget.decision === "rejected"
                  ? "callout callout-danger"
                  : "callout callout-warning"
              }
            >
              {decisionTarget.decision === "rejected" ? (
                <AlertTriangle size={16} />
              ) : (
                <ShieldCheck size={16} />
              )}
              <div>
                {decisionTarget.approval.kind === "interaction"
                  ? "Submitting commits this human input once. Duplicate submissions from another device are ignored or rejected as stale."
                  : decisionTarget.decision === "approved"
                    ? "Approval lets the waiting workflow step continue with the impact above. It does not approve any other step."
                    : "Rejection stops this request. The agent may continue with a safe fallback, but the external action will not run."}
              </div>
            </div>
          </>
        ) : null}
      </Modal>
    </>
  );
}
