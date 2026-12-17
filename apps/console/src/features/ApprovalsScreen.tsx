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

function approvalStatusBadge(status: ApprovalFixture["status"]) {
  if (status === "approved") return <Badge tone="success">Approved</Badge>;
  if (status === "rejected") return <Badge tone="danger">Rejected</Badge>;
  return <Badge tone="warning">Pending</Badge>;
}

export function ApprovalsScreen() {
  const { approvals, allAgents, role, decideApproval, navigate, pushToast, fixtureMode } = useConsole();
  const [filter, setFilter] = useState<ApprovalFilter>("pending");
  const [decisionTarget, setDecisionTarget] = useState<{
    approval: ApprovalFixture;
    decision: "approved" | "rejected";
  } | null>(null);
  const canDecide = role !== "member";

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
                  <div className="row wrap" style={{ marginTop: 14, alignItems: "center" }}>
                    <Button
                      variant="primary"
                      disabled={!canDecide}
                      title={!canDecide ? "Operator access is required to decide approvals" : undefined}
                      onClick={() => setDecisionTarget({ approval, decision: "approved" })}
                    >
                      <CheckCircle2 size={15} /> Approve
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={!canDecide}
                      title={!canDecide ? "Operator access is required to decide approvals" : undefined}
                      onClick={() => setDecisionTarget({ approval, decision: "rejected" })}
                    >
                      <XCircle size={15} /> Reject
                    </Button>
                    <span className="field-hint">
                      {canDecide
                        ? "You will review the impact once more before confirming."
                        : "View-only role: ask an operator or owner to decide."}
                    </span>
                  </div>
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
        title={decisionTarget?.decision === "approved" ? "Approve this request?" : "Reject this request?"}
        description="This decision is final and recorded in the audit log."
        onClose={() => setDecisionTarget(null)}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDecisionTarget(null)}>
              Cancel
            </Button>
            <Button
              variant={decisionTarget?.decision === "approved" ? "primary" : "danger"}
              onClick={() => {
                if (!decisionTarget) return;
                const { approval, decision } = decisionTarget;
                decideApproval(approval.id, decision);
                setDecisionTarget(null);
                pushToast(
                  decision === "approved"
                    ? `“${approval.title}” approved. The waiting step can continue.`
                    : `“${approval.title}” rejected. No external action will run.`,
                );
              }}
            >
              {decisionTarget?.decision === "approved" ? "Approve request" : "Reject request"}
            </Button>
          </>
        }
      >
        {decisionTarget ? (
          <>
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
                {decisionTarget.decision === "approved"
                  ? decisionTarget.approval.kind === "workflow"
                    ? "Approval lets the waiting workflow step continue with the impact above. It does not approve any other step."
                    : "Approval commits this human input once. Repeat submissions from another device are ignored."
                  : "Rejection stops this request. The agent may continue with a safe fallback, but the external action will not run."}
              </div>
            </div>
          </>
        ) : null}
      </Modal>
    </>
  );
}
