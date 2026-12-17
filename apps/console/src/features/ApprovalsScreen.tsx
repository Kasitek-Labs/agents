import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Info,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { useConsole } from "../app/store";
import { apiV1, errorMessage } from "../app/api";
import type { ApprovalFixture } from "../data/fixtures";
import { Badge, Button, EmptyState, Field, Modal, cx } from "../components/ui";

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

      {runtimeMode === "live" ? <ApprovalPolicyCard /> : null}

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


function ApprovalPolicyCard() {
  const { session, isAdmin, pushToast, allAgents } = useConsole();
  const [policies, setPolicies] = useState<Array<Record<string, unknown>>>([]);
  const [mode, setMode] = useState("ask");
  const [rulesText, setRulesText] = useState("[]");
  const [locked, setLocked] = useState(false);
  const [agentScopeId, setAgentScopeId] = useState("");
  const [agentMode, setAgentMode] = useState("ask");
  const [agentRulesText, setAgentRulesText] = useState("[]");
  const [agentLocked, setAgentLocked] = useState(false);
  const [agentSaving, setAgentSaving] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const applyPolicy = (policy: Record<string, unknown> | undefined) => {
    setMode(typeof policy?.mode === "string" ? policy.mode : "ask");
    setRulesText(JSON.stringify(Array.isArray(policy?.rules) ? policy.rules : [], null, 2));
    setLocked(Boolean(policy?.locked));
  };

  const load = async () => {
    setLoading(true);
    try {
      const payload = await apiV1<{ policies?: Array<Record<string, unknown>> }>("GET", "/v1/approval-policies");
      const rows = payload.policies ?? [];
      setPolicies(rows);
      const org = rows.find((row) => row.scope_type === "org" || row.scopeType === "org");
      applyPolicy(org);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const save = async () => {
    if (saving || !session) return;
    let parsedRules: unknown;
    try {
      parsedRules = JSON.parse(rulesText || "[]");
    } catch {
      setError("Rules must be valid JSON.");
      return;
    }
    if (!Array.isArray(parsedRules)) {
      setError("Rules must be a JSON array.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await apiV1("PUT", "/v1/approval-policies", {
        scopeType: "org",
        scopeId: session.tenantId,
        mode,
        rules: parsedRules,
        locked,
        autoReview: null,
        escalation: null,
      });
      await load();
      pushToast(`Organization approval policy saved (${mode}).`);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const selectAgentScope = (agentId: string) => {
    setAgentScopeId(agentId);
    setAgentError(null);
    const row = policies.find(
      (policy) => (policy.scope_type ?? policy.scopeType) === "agent" && String(policy.scope_id ?? policy.scopeId ?? "") === agentId,
    );
    setAgentMode(typeof row?.mode === "string" ? row.mode : "ask");
    setAgentRulesText(JSON.stringify(Array.isArray(row?.rules) ? row.rules : [], null, 2));
    setAgentLocked(Boolean(row?.locked));
  };

  const saveAgentPolicy = async () => {
    if (agentSaving || !session) return;
    if (!agentScopeId) {
      setAgentError("Choose an agent first.");
      return;
    }
    let parsedRules: unknown;
    try {
      parsedRules = JSON.parse(agentRulesText || "[]");
    } catch {
      setAgentError("Rules must be valid JSON.");
      return;
    }
    if (!Array.isArray(parsedRules)) {
      setAgentError("Rules must be a JSON array.");
      return;
    }
    setAgentSaving(true);
    setAgentError(null);
    try {
      await apiV1("PUT", "/v1/approval-policies", {
        scopeType: "agent",
        scopeId: agentScopeId,
        mode: agentMode,
        rules: parsedRules,
        locked: agentLocked,
        autoReview: null,
        escalation: null,
      });
      await load();
      pushToast(`Agent approval policy saved (${agentMode}) for the selected agent.`);
    } catch (cause) {
      setAgentError(errorMessage(cause));
    } finally {
      setAgentSaving(false);
    }
  };

  const orgPolicy = policies.find((row) => row.scope_type === "org" || row.scopeType === "org");
  const agentPolicies = policies.filter((row) => (row.scope_type ?? row.scopeType) === "agent");
  const modeLabel: Record<string, string> = {
    ask: "Ask before every tool call",
    auto: "Auto-approve low-risk reads; ask for writes",
    full: "Auto-approve all tool calls",
    custom: "Custom rules",
  };

  return (
    <section className="card card-pad" style={{ marginBottom: 16 }}>
      <div className="row-between wrap" style={{ alignItems: "flex-start" }}>
        <div>
          <div className="row wrap" style={{ gap: 8 }}>
            <h2 className="card-title">Approval policy</h2>
            <Badge tone={orgPolicy ? "success" : "neutral"}>{orgPolicy ? modeLabel[String(orgPolicy.mode)] ?? String(orgPolicy.mode) : "Server default"}</Badge>
            {orgPolicy?.locked === true ? <Badge tone="warning">Locked for agents</Badge> : null}
          </div>
          <p className="card-subtitle">
            Organization-wide default used by the server when evaluating tool and workflow approval requirements.
          </p>
        </div>
        <div className="row wrap">
          <Button size="sm" variant="ghost" onClick={() => setExpanded((value) => !value)}>
            {expanded ? "Hide policy editor" : "Edit org policy"}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void load()} disabled={loading}>
            Refresh
          </Button>
        </div>
      </div>
      {error ? (
        <div className="callout callout-warning" style={{ marginTop: 10 }}>
          <AlertTriangle size={16} />
          <div>{error}</div>
        </div>
      ) : null}
      {expanded ? (
        <>
          {!isAdmin ? (
            <div className="callout callout-info" style={{ marginTop: 10 }}>
              <ShieldCheck size={16} />
              <div>Only workspace admins can change the organization approval policy.</div>
            </div>
          ) : null}
          <div className="section-grid" style={{ marginTop: 12 }}>
            <Field label="Mode" hint="Policy precedence: session → agent → organization → server default.">
              <select
                className="select-input"
                style={{ width: "100%" }}
                value={mode}
                disabled={!isAdmin || saving}
                onChange={(event) => setMode(event.target.value)}
              >
                <option value="ask">ask · ask before every tool call</option>
                <option value="auto">auto · auto-approve low-risk reads, ask for writes</option>
                <option value="full">full · auto-approve all tool calls</option>
                <option value="custom">custom · evaluate rules below</option>
              </select>
            </Field>
            <div className="field">
              <span className="field-label">Lock organization policy</span>
              <label className="row" style={{ gap: 8, paddingTop: 8, fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={locked}
                  disabled={!isAdmin || saving}
                  onChange={(event) => setLocked(event.target.checked)}
                />
                Prevent agent/session policies from weakening this organization policy
              </label>
              <span className="field-hint">Locked organization policy wins over agent and session overrides.</span>
            </div>
          </div>
          <Field
            label="Rules (JSON array)"
            hint='Each rule needs id, match and action (ask/deny/auto). Example: [{"id":"deny-destructive","match":{"risk":"destructive"},"action":"deny"}]'
          >
            <textarea
              className="textarea-input"
              style={{ minHeight: 150, fontFamily: "var(--font-mono)", fontSize: 12 }}
              value={rulesText}
              disabled={!isAdmin || saving}
              onChange={(event) => setRulesText(event.target.value)}
              spellCheck={false}
            />
          </Field>
          <div className="row wrap" style={{ marginTop: 10 }}>
            <Button variant="primary" onClick={() => void save()} disabled={!isAdmin || saving}>
              {saving ? "Saving…" : "Save organization policy"}
            </Button>
            <Button
              variant="ghost"
              disabled={!isAdmin || saving}
              onClick={() => applyPolicy(orgPolicy)}
            >
              Reset to saved
            </Button>
          </div>
          <div className="muted-box" style={{ marginTop: 14 }}>
            <div className="cell-title" style={{ marginBottom: 8 }}>Agent-scoped policy override</div>
            <p className="field-hint" style={{ marginBottom: 10 }}>
              Precedence: session → agent → organization → server default. A locked organization policy still wins over
              agent overrides.
            </p>
            {agentError ? (
              <div className="callout callout-danger" role="alert" style={{ marginBottom: 10 }}>
                <AlertTriangle size={16} />
                <div>{agentError}</div>
              </div>
            ) : null}
            <div className="section-grid">
              <Field label="Agent">
                <select
                  className="select-input"
                  style={{ width: "100%" }}
                  value={agentScopeId}
                  disabled={!isAdmin || agentSaving}
                  onChange={(event) => selectAgentScope(event.target.value)}
                >
                  <option value="">Choose agent…</option>
                  {allAgents.map((agent) => (
                    <option key={agent.id} value={agent.id}>{agent.name}</option>
                  ))}
                </select>
              </Field>
              <Field label="Mode">
                <select
                  className="select-input"
                  style={{ width: "100%" }}
                  value={agentMode}
                  disabled={!isAdmin || agentSaving}
                  onChange={(event) => setAgentMode(event.target.value)}
                >
                  <option value="ask">ask</option>
                  <option value="auto">auto</option>
                  <option value="full">full</option>
                  <option value="custom">custom</option>
                </select>
              </Field>
            </div>
            <label className="checkbox-row">
              <input type="checkbox" checked={agentLocked} disabled={!isAdmin || agentSaving} onChange={(event) => setAgentLocked(event.target.checked)} />
              <span>Lock this agent policy against session overrides</span>
            </label>
            <Field label="Agent rules (JSON array)">
              <textarea
                className="textarea-input"
                style={{ minHeight: 100, fontFamily: "var(--font-mono)", fontSize: 12 }}
                value={agentRulesText}
                disabled={!isAdmin || agentSaving}
                onChange={(event) => setAgentRulesText(event.target.value)}
                spellCheck={false}
              />
            </Field>
            <div className="row wrap">
              <Button variant="secondary" onClick={() => void saveAgentPolicy()} disabled={!isAdmin || agentSaving || !agentScopeId}>
                {agentSaving ? "Saving…" : "Save agent policy"}
              </Button>
            </div>
          </div>
        </>
      ) : (
        <div className="row wrap" style={{ marginTop: 10 }}>
          <span className="field-hint">
            {orgPolicy
              ? `${Array.isArray(orgPolicy.rules) ? orgPolicy.rules.length : 0} custom rule(s) · ${agentPolicies.length} agent-scoped override(s).`
              : "No organization policy row exists yet; the server default applies."}
          </span>
        </div>
      )}
      {agentPolicies.length > 0 && expanded ? (
        <div className="muted-box" style={{ marginTop: 12 }}>
          <div className="field-label" style={{ marginBottom: 6 }}>Agent-scoped overrides</div>
          <ul className="plain-list">
            {agentPolicies.slice(0, 8).map((policy) => (
              <li key={String(policy.id)} style={{ fontSize: 12.5 }}>
                <span className="mono">{String(policy.scope_id ?? policy.scopeId ?? "")}</span> · {String(policy.mode ?? "ask")}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
