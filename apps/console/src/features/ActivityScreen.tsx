import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  Clock3,
  Copy,
  ExternalLink,
  Info,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  Wrench,
  X,
} from "lucide-react";
import { useConsole } from "../app/store";
import { apiV1, errorMessage, notifyUnauthorized } from "../app/api";
import { openConsoleStream } from "../app/stream";
import type { RunFixture, RunStepFixture } from "../data/fixtures";
import { Badge, Button, EmptyState, cx } from "../components/ui";

function readSessionFilter(key: string, fallback: string): string {
  try {
    return window.sessionStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function saveSessionFilter(key: string, value: string) {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // Session storage is an enhancement only.
  }
}

function ActivityOperationsTabs({ active }: { active: "runs" | "operations" }) {
  const { navigate } = useConsole();
  return (
    <div className="subtabs" role="navigation" aria-label="Activity sections">
      <button
        type="button"
        className={cx("pill-filter", active === "runs" && "active")}
        aria-current={active === "runs" ? "page" : undefined}
        onClick={() => navigate("/activity")}
      >
        Runs
      </button>
      <button
        type="button"
        className={cx("pill-filter", active === "operations" && "active")}
        aria-current={active === "operations" ? "page" : undefined}
        onClick={() => navigate("/operations")}
      >
        Operations
      </button>
    </div>
  );
}

export function ActivityScreen() {
  const { runs, allAgents, navigate, fixtureMode } = useConsole();
  const [statusFilter, setStatusFilter] = useState<"all" | "failed" | "completed">(
    () => readSessionFilter("kasitek-activity-status", "all") as "all" | "failed" | "completed",
  );
  const [agentFilter, setAgentFilter] = useState(() => readSessionFilter("kasitek-activity-agent", "all"));

  const updateStatusFilter = (value: "all" | "failed" | "completed") => {
    setStatusFilter(value);
    saveSessionFilter("kasitek-activity-status", value);
  };
  const updateAgentFilter = (value: string) => {
    setAgentFilter(value);
    saveSessionFilter("kasitek-activity-agent", value);
  };

  const agentsWithRuns = useMemo(
    () =>
      allAgents.filter((agent) => runs.some((run) => run.agentId === agent.id)),
    [allAgents, runs],
  );

  const filtered = useMemo(
    () =>
      runs.filter((run) => {
        if (statusFilter !== "all" && run.status !== statusFilter) return false;
        if (agentFilter !== "all" && run.agentId !== agentFilter) return false;
        return true;
      }),
    [agentFilter, runs, statusFilter],
  );

  const failedCount = runs.filter((run) => run.status === "failed").length;
  const completedCount = runs.filter((run) => run.status === "completed").length;

  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Activity</h1>
          <p className="page-subtitle">
            Follow conversations and runs from start to finish. Inspect steps, approval waits, retries and redacted tool
            calls in context.
          </p>
        </div>
      </div>

      <ActivityOperationsTabs active="runs" />

      {fixtureMode === "empty" || runs.length === 0 ? (
        <EmptyState
          icon={<Activity size={20} />}
          title="No runs yet"
          description="When an agent handles a conversation or you test a draft in the Playground, its trace appears here with steps, approvals and tool calls."
          action={
            <Button variant="primary" onClick={() => navigate("/agents")}>
              Open Agents
            </Button>
          }
        />
      ) : (
        <>
          <div className="filters-bar">
            <div className="subtabs" style={{ marginBottom: 0 }} aria-label="Filter runs by status">
              <button
                type="button"
                className={cx("pill-filter", statusFilter === "all" && "active")}
                onClick={() => updateStatusFilter("all")}
              >
                All <span className="faint">{runs.length}</span>
              </button>
              <button
                type="button"
                className={cx("pill-filter", statusFilter === "failed" && "active")}
                onClick={() => updateStatusFilter("failed")}
              >
                Failed <span className="faint">{failedCount}</span>
              </button>
              <button
                type="button"
                className={cx("pill-filter", statusFilter === "completed" && "active")}
                onClick={() => updateStatusFilter("completed")}
              >
                Completed <span className="faint">{completedCount}</span>
              </button>
            </div>
            <select
              className="select-input"
              aria-label="Filter runs by agent"
              value={agentFilter}
              onChange={(event) => updateAgentFilter(event.target.value)}
            >
              <option value="all">All agents</option>
              {agentsWithRuns.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </div>

          {failedCount > 0 ? (
            <div className="callout callout-warning" style={{ marginBottom: 14 }}>
              <AlertTriangle size={16} />
              <div>
                <strong>
                  {failedCount} failed run{failedCount === 1 ? "" : "s"} need attention.
                </strong>{" "}
                Filter to Failed to identify the failing step and the safe recovery path.
              </div>
            </div>
          ) : null}

          {filtered.length === 0 ? (
            <EmptyState
              icon={<Activity size={20} />}
              title="No runs match these filters"
              description="Try another status or agent, or clear the filters to see every run."
              action={
                <Button
                  variant="secondary"
                  onClick={() => {
                    updateStatusFilter("all");
                    updateAgentFilter("all");
                  }}
                >
                  Clear filters
                </Button>
              }
            />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Run</th>
                    <th className="hide-mobile">Agent</th>
                    <th>Status</th>
                    <th className="hide-mobile">Started</th>
                    <th className="hide-mobile">Duration</th>
                    <th className="hide-mobile" aria-label="Inspect" />
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((run) => {
                    const agent = allAgents.find((item) => item.id === run.agentId);
                    return (
                      <tr key={run.id} className="clickable" onClick={() => navigate(`/activity/${run.id}`)}>
                        <td>
                          <div className="cell-title">{run.title}</div>
                          <div className="cell-sub mono">{run.id}</div>
                        </td>
                        <td className="hide-mobile">
                          <div>{agent?.name ?? "Unknown agent"}</div>
                          <div className="cell-sub">{agent?.project ?? "Ungrouped"}</div>
                        </td>
                        <td>
                          <Badge tone={run.status === "failed" ? "danger" : "success"}>
                            {run.status === "failed" ? "Failed" : "Completed"}
                          </Badge>
                        </td>
                        <td className="hide-mobile">{run.startedAt}</td>
                        <td className="hide-mobile mono">{run.duration}</td>
                        <td className="hide-mobile" style={{ textAlign: "right" }}>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={(event) => {
                              event.stopPropagation();
                              navigate(`/activity/${run.id}`);
                            }}
                          >
                            Inspect <ChevronRight size={14} />
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </>
  );
}

function stepBadge(step: RunStepFixture) {
  if (step.status === "failed") return <Badge tone="danger">Failed</Badge>;
  if (step.status === "completed" && step.kind === "approval") return <Badge tone="warning">Approved</Badge>;
  if (step.status === "completed") return <Badge tone="success">Completed</Badge>;
  if (step.status === "waiting") return <Badge tone="warning">Waiting</Badge>;
  return <Badge tone="neutral">Skipped</Badge>;
}

function stepIcon(step: RunStepFixture) {
  if (step.status === "failed") return <X size={13} />;
  if (step.status === "completed" && step.kind === "approval") return <ShieldCheck size={13} />;
  if (step.status === "completed") return <Check size={13} />;
  if (step.kind === "wait") return <Clock3 size={13} />;
  return <CircleDashed size={13} />;
}

export function RunInspector({ runId }: { runId: string }) {
  const { runs, allAgents, allApplications, navigate, pushToast, runtimeMode, refresh } = useConsole();
  const [retryQueued, setRetryQueued] = useState(false);
  const [streamState, setStreamState] = useState<"idle" | "connecting" | "open" | "reconnecting" | "closed">("idle");

  useEffect(() => {
    if (runtimeMode !== "live") return;
    const controller = new AbortController();
    let refreshTimer: number | null = null;
    const handle = openConsoleStream({
      url: `/ui/api/v1/run-timelines/${encodeURIComponent(runId)}/stream`,
      signal: controller.signal,
      maxRetries: 3,
      baseDelayMs: 800,
      onStateChange: (state) => setStreamState(state),
      onUnauthorized: () => notifyUnauthorized(),
      onEvent: (event) => {
        const type = event.event ?? (event.parsed && typeof event.parsed === "object" ? String((event.parsed as { type?: string }).type ?? "") : "");
        if (/completed|failed|cancelled|terminal/i.test(type)) {
          if (refreshTimer) window.clearTimeout(refreshTimer);
          refreshTimer = window.setTimeout(() => void refresh(), 150);
        }
      },
    });
    return () => {
      controller.abort();
      handle.close();
      if (refreshTimer) window.clearTimeout(refreshTimer);
    };
  }, [refresh, runId, runtimeMode]);

  const run = runs.find((item) => item.id === runId);

  if (!run) {
    return (
      <EmptyState
        icon={<Activity size={20} />}
        title="Run not found"
        description="The run may have been removed, or fixture data may be switched to Empty."
        action={
          <Button variant="secondary" onClick={() => navigate("/activity")}>
            <ArrowLeft size={15} /> Back to Activity
          </Button>
        }
      />
    );
  }

  const agent = allAgents.find((item) => item.id === run.agentId);
  const blockingApp = allApplications.find(
    (application) =>
      application.credentialStatus !== "connected" && application.usedBy.includes(agent?.name ?? ""),
  );
  const approvalStep = run.steps.find((step) => step.kind === "approval");
  const failedStep = run.steps.find((step) => step.status === "failed");

  const copyDetails = async () => {
    const payload = {
      runId: run.id,
      agent: agent?.name ?? "Unknown agent",
      status: run.status,
      startedAt: run.startedAt,
      duration: run.duration,
      steps: run.steps.map((step) => ({
        label: step.label,
        kind: step.kind,
        status: step.status,
        timing: step.timing,
        detail: step.detail,
        ...(step.redacted ? { redactedToolCall: step.redacted } : {}),
      })),
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      pushToast("Redacted run details copied.");
    } catch {
      pushToast("Clipboard is unavailable in this browser context.", "danger");
    }
  };

  return (
    <>
      <div className="breadcrumbs">
        <button type="button" onClick={() => navigate("/activity")}>
          Activity
        </button>
        <ChevronRight size={13} />
        <span className="mono">{run.id}</span>
      </div>
      <div className="page-head">
        <div className="page-title-block">
          <div className="row wrap" style={{ gap: 9 }}>
            <h1 className="page-title">{run.title}</h1>
            <Badge tone={run.status === "failed" ? "danger" : "success"}>
              {run.status === "failed" ? "Failed" : "Completed"}
            </Badge>
          </div>
          <p className="page-subtitle">
            {run.id} · started {run.startedAt} · {run.duration}
            {agent ? (
              <>
                {" "}·{" "}
                <button
                  type="button"
                  className="chip-btn"
                  onClick={() => navigate(`/agents/${agent.id}/overview`)}
                >
                  {agent.name}
                </button>
              </>
            ) : null}
          </p>
        </div>
        <div className="page-actions">
          {runtimeMode === "live" ? (
            <Badge tone={streamState === "open" ? "success" : streamState === "reconnecting" ? "warning" : "neutral"}>
              Stream: {streamState === "idle" || streamState === "connecting" ? "connecting" : streamState}
            </Badge>
          ) : null}
          <Button variant="secondary" onClick={copyDetails}>
            <Copy size={14} /> Copy details
          </Button>
          <Button variant="secondary" onClick={() => navigate("/activity")}>
            <ArrowLeft size={14} /> Back to Activity
          </Button>
        </div>
      </div>

      {run.status === "failed" ? (
        <div className="callout callout-warning" style={{ marginBottom: 16 }}>
          <AlertTriangle size={16} />
          <div>
            <strong>
              Failed at “{failedStep?.label ?? "a step"}”.
            </strong>{" "}
            {run.summary}
            {blockingApp ? (
              <>
                {" "}
                <button
                  type="button"
                  className="chip-btn"
                  style={{ marginLeft: 6 }}
                  onClick={() => navigate(`/applications/${blockingApp.id}`)}
                >
                  Review {blockingApp.name}
                </button>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="split-view">
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Run timeline</h2>
              <p className="card-subtitle">Steps, approvals, waits and retries in order.</p>
            </div>
            <Badge tone="neutral">{run.steps.length} steps</Badge>
          </div>
          <ol className="timeline">
            {run.steps.map((step) => {
              const markerClass =
                step.status === "failed"
                  ? "failed"
                  : step.status === "completed" && step.kind === "approval"
                    ? "approval"
                    : step.status === "completed"
                      ? "completed"
                      : "";
              return (
                <li key={step.id} className="timeline-item">
                  <span className={cx("timeline-marker", markerClass)} aria-hidden="true">
                    {stepIcon(step)}
                  </span>
                  <div className="timeline-card">
                    <h4>
                      {step.label}
                      {stepBadge(step)}
                      <span className="muted mono" style={{ marginLeft: "auto", fontWeight: 500 }}>
                        {step.timing}
                      </span>
                    </h4>
                    <p>{step.detail}</p>
                    {step.redacted ? (
                      <div>
                        <div className="cell-sub" style={{ marginTop: 8 }}>
                          Redacted tool call — arguments hidden before storage
                        </div>
                        <pre className="code-block" aria-label="Redacted tool call payload">
                          {step.redacted}
                        </pre>
                      </div>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ol>
        </section>

        <div className="stack">
          <section className="card card-pad">
            <div className="card-head">
              <div>
                <h2 className="card-title">What happened</h2>
                <p className="card-subtitle">Readable summary before raw details.</p>
              </div>
              <Badge tone={run.status === "failed" ? "danger" : "success"}>
                {run.status === "failed" ? "Failed" : "Completed"}
              </Badge>
            </div>
            <p style={{ fontSize: 13, color: "var(--ink-2)" }}>{run.summary}</p>
            <div className="kv-list" style={{ marginTop: 14 }}>
              <div className="kv-row">
                <span className="kv-key">Agent</span>
                <span className="kv-val">
                  {agent ? (
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={() => navigate(`/agents/${agent.id}/overview`)}
                    >
                      {agent.name}
                    </button>
                  ) : (
                    "Unknown agent"
                  )}
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-key">Version</span>
                <span className="kv-val">
                  {agent?.liveVersion ? `Live v${agent.liveVersion}` : "Draft"}
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-key">Run ID</span>
                <span className="kv-val mono">{run.id}</span>
              </div>
              <div className="kv-row">
                <span className="kv-key">Started</span>
                <span className="kv-val">{run.startedAt}</span>
              </div>
              <div className="kv-row">
                <span className="kv-key">Duration</span>
                <span className="kv-val mono">{run.duration}</span>
              </div>
            </div>
          </section>

          {approvalStep ? (
            <section className="card card-pad">
              <div className="card-head" style={{ marginBottom: 8 }}>
                <div>
                  <h2 className="card-title">Approval wait</h2>
                  <p className="card-subtitle">Human decision inside this run.</p>
                </div>
                <Badge tone="warning">
                  <Clock3 size={11} /> {approvalStep.timing}
                </Badge>
              </div>
              <p style={{ fontSize: 12.5, color: "var(--ink-2)" }}>{approvalStep.detail}</p>
              <div style={{ marginTop: 10 }}>
                <Button size="sm" variant="secondary" onClick={() => navigate("/approvals")}>
                  <ShieldCheck size={14} /> Open Approvals
                </Button>
              </div>
            </section>
          ) : null}

          {run.status === "failed" && runtimeMode === "live" ? (
            <section className="card card-pad">
              <h2 className="card-title" style={{ marginBottom: 4 }}>Recovery</h2>
              <p className="card-subtitle" style={{ marginBottom: 10 }}>
                Review the redacted event timeline and resolve pending approvals or inputs in context.
              </p>
              <div className="callout callout-info" style={{ marginBottom: 12 }}>
                <Info size={16} />
                <div>
                  The server exposes recovery actions only when your role and the effect state allow them. Resolve
                  pending approvals or workflow signals first; do not blindly replay uncertain tool effects.
                </div>
              </div>
              <div className="row wrap">
                <Button variant="secondary" onClick={() => navigate("/approvals")}>
                  <ShieldCheck size={14} /> Open Approvals
                </Button>
                <Button variant="secondary" onClick={() => navigate(`/agents/${run.agentId}/playground`)}>
                  <Play size={14} /> Test in Playground
                </Button>
                <Button variant="ghost" onClick={() => navigate("/operations")}>
                  Operations
                </Button>
              </div>
            </section>
          ) : run.status === "failed" ? (
            <section className="card card-pad">
              <h2 className="card-title" style={{ marginBottom: 4 }}>Recovery</h2>
              <p className="card-subtitle" style={{ marginBottom: 10 }}>
                Resolve the blocker, then retry without duplicating the completed steps.
              </p>
              {blockingApp ? (
                <div className="callout callout-danger" style={{ marginBottom: 12 }}>
                  <AlertTriangle size={16} />
                  <div>
                    <strong>{blockingApp.name} credential expired.</strong> Reconnect it before retrying this run.
                  </div>
                </div>
              ) : (
                <div className="callout callout-success" style={{ marginBottom: 12 }}>
                  <CheckCircle2 size={16} />
                  <div>
                    <strong>Connection ready.</strong> The expired credential has been reconnected.
                  </div>
                </div>
              )}
              <div className="row wrap">
                {blockingApp ? (
                  <Button variant="primary" onClick={() => navigate(`/applications/${blockingApp.id}`)}>
                    <Wrench size={14} /> Review {blockingApp.name}
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    disabled={retryQueued}
                    onClick={() => {
                      setRetryQueued(true);
                      pushToast(
                        `${run.id} queued for retry. Completed steps are reused; no duplicate email will be sent.`,
                      );
                    }}
                  >
                    <RotateCcw size={14} /> {retryQueued ? "Retry queued" : "Retry run"}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  onClick={() => navigate(`/agents/${run.agentId}/playground`)}
                >
                  <Play size={14} /> Test in Playground
                </Button>
              </div>
            </section>
          ) : (
            <section className="card card-pad">
              <h2 className="card-title" style={{ marginBottom: 4 }}>Next steps</h2>
              <p className="card-subtitle" style={{ marginBottom: 10 }}>
                Completed runs are read-only. Re-run in the Playground without touching Live traffic.
              </p>
              <div className="row wrap">
                <Button
                  variant="secondary"
                  onClick={() => navigate(`/agents/${run.agentId}/playground`)}
                >
                  <Play size={14} /> Open Playground
                </Button>
                <Button variant="ghost" onClick={() => navigate(`/agents/${run.agentId}/activity`)}>
                  Agent activity <ExternalLink size={13} />
                </Button>
              </div>
            </section>
          )}

          <div className="callout callout-info">
            <ShieldCheck size={16} />
            <div>
              <strong>Tool arguments are redacted in Activity.</strong> Recipient addresses, secrets and raw payloads
              never appear in readable traces. Owners can review redaction policy in Settings → Governance.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

interface DeadJobFixture {
  id: string;
  kind: string;
  attempts: number;
  lastError: string;
  runId: string;
}

const initialDeadJobs: DeadJobFixture[] = [
  {
    id: "job_5521",
    kind: "run.followup_email",
    attempts: 3,
    lastError: "Google Workspace credential expired",
    runId: "run_8492",
  },
];

export function OperationsScreen() {
  const { runtimeMode } = useConsole();
  return runtimeMode === "live" ? <LiveOperationsScreen /> : <FixtureOperationsScreen />;
}

function LiveOperationsScreen() {
  const { navigate, pushToast } = useConsole();
  const [health, setHealth] = useState<Record<string, unknown> | null>(null);
  const [incidents, setIncidents] = useState<Array<Record<string, unknown>>>([]);
  const [deadJobs, setDeadJobs] = useState<Array<Record<string, unknown>>>([]);
  const [error, setError] = useState<string | null>(null);
  const [correlation, setCorrelation] = useState("");
  const [lookupResult, setLookupResult] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);

  const load = () => {
    setLoading(true);
    void Promise.allSettled([
      apiV1<{ health?: Record<string, unknown> }>("GET", "/v1/operations/health"),
      apiV1<{ incidents?: Array<Record<string, unknown>> }>("GET", "/v1/operations/incidents"),
      apiV1<{ jobs?: Array<Record<string, unknown>> }>("GET", "/v1/outbox?status=dead"),
    ]).then(([healthResult, incidentsResult, jobsResult]) => {
      if (healthResult.status === "fulfilled") setHealth(healthResult.value.health ?? null);
      if (incidentsResult.status === "fulfilled") setIncidents(incidentsResult.value.incidents ?? []);
      if (jobsResult.status === "fulfilled") setDeadJobs(jobsResult.value.jobs ?? []);
      const failed = [healthResult, incidentsResult, jobsResult].find((entry) => entry.status === "rejected");
      setError(failed && failed.status === "rejected" ? errorMessage(failed.reason) : null);
      setLoading(false);
    });
  };

  useEffect(() => {
    load();
  }, []);

  const lookup = async () => {
    const query = correlation.trim();
    if (!query) {
      pushToast("Enter a run ID, session ID or correlation ID to look up.", "info");
      return;
    }
    try {
      const result = await apiV1<unknown>("GET", `/v1/operations/incidents/lookup?q=${encodeURIComponent(query)}`);
      setLookupResult(result);
      const first = Array.isArray((result as { incidents?: unknown[] })?.incidents)
        ? ((result as { incidents?: Array<Record<string, unknown>> }).incidents ?? [])[0]
        : undefined;
      if (first && typeof first.runId === "string") {
        navigate(`/activity/${first.runId}`);
      }
    } catch (cause) {
      pushToast(errorMessage(cause), "danger");
    }
  };

  const queues = (health?.queues ?? {}) as Record<string, Record<string, unknown>>;
  const agentRuns = queues.agentRuns ?? {};
  const outbox = queues.outbox ?? {};

  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Activity</h1>
          <p className="page-subtitle">
            Runs, conversations and operational recovery. Operations health, queues, dead jobs, incidents and
            correlation lookup live here; detailed diagnostics stay under Settings → System.
          </p>
        </div>
        <div className="page-actions">
          <Button variant="secondary" onClick={() => navigate("/activity")}>Open runs</Button>
          <Button variant="secondary" onClick={load}>Refresh</Button>
        </div>
      </div>
      <ActivityOperationsTabs active="operations" />
      {error ? (
        <div className="callout callout-warning" style={{ marginBottom: 14 }}>
          <AlertTriangle size={16} />
          <div>Operations data could not be fully loaded: {error}</div>
        </div>
      ) : null}
      {loading && !health ? (
        <div className="empty-state" role="status"><h3>Loading operations…</h3></div>
      ) : (
        <div className="stack">
          <div className="stat-row">
            <div className="stat-card">
              <div className="stat-label">Agent runs</div>
              <div className="stat-value">{String(agentRuns.total ?? 0)}</div>
              <div className="stat-sub">
                {String(agentRuns.running ?? 0)} running · {String(agentRuns.failed ?? 0)} failed
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Outbox queue</div>
              <div className="stat-value">{String(outbox.pending ?? 0)}</div>
              <div className="stat-sub">{String(outbox.dead ?? 0)} dead · {String(outbox.running ?? 0)} running</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Dead jobs</div>
              <div className="stat-value">{deadJobs.length}</div>
              <div className="stat-sub">Requires explicit recovery</div>
            </div>
          </div>

          <section className="card card-pad">
            <div className="card-head">
              <div>
                <h2 className="card-title">Dead jobs</h2>
                <p className="card-subtitle">Replay/requeue is explicit, audited and never repeats completed business writes.</p>
              </div>
              <Badge tone={deadJobs.length > 0 ? "warning" : "success"}>
                {deadJobs.length > 0 ? `${deadJobs.length} waiting` : "Queue clear"}
              </Badge>
            </div>
            {deadJobs.length === 0 ? (
              <div className="muted-box"><p className="muted" style={{ fontSize: 12.5 }}>No dead jobs need attention.</p></div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr><th>Job</th><th>Attempts</th><th>Last error</th><th aria-label="Retry" /></tr>
                  </thead>
                  <tbody>
                    {deadJobs.map((job) => {
                      const id = String(job.id ?? "");
                      return (
                        <tr key={id}>
                          <td><div className="cell-title mono">{id}</div><div className="cell-sub mono">{String(job.kind ?? job.job_type ?? "job")}</div></td>
                          <td>{String(job.attempts ?? 0)}</td>
                          <td>{String(job.last_error ?? job.lastError ?? "—")}</td>
                          <td style={{ textAlign: "right" }}>
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => {
                                void apiV1("POST", `/v1/outbox/${encodeURIComponent(id)}/replay`, {})
                                  .then(() => {
                                    pushToast(`${id} queued for replay. Audit entry recorded.`);
                                    load();
                                  })
                                  .catch((cause) => pushToast(errorMessage(cause), "danger"));
                              }}
                            >
                              <RefreshCw size={13} /> Replay job
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="section-grid">
            <section className="card card-pad">
              <div className="card-head">
                <div>
                  <h2 className="card-title">Correlation lookup</h2>
                  <p className="card-subtitle">Trace a run, session or correlation ID across the timeline.</p>
                </div>
              </div>
              <form
                className="row wrap"
                onSubmit={(event) => {
                  event.preventDefault();
                  void lookup();
                }}
              >
                <div className="search-field" style={{ maxWidth: "none", flex: "1 1 220px" }}>
                  <input
                    className="search-input"
                    aria-label="Correlation ID"
                    placeholder="Run, session or request ID"
                    value={correlation}
                    onChange={(event) => setCorrelation(event.target.value)}
                  />
                </div>
                <Button type="submit" variant="secondary">Look up</Button>
              </form>
              {lookupResult ? (
                <div className="muted-box" style={{ marginTop: 10 }}>
                  <div className="field-label" style={{ marginBottom: 4 }}>Lookup result</div>
                  <pre className="code-block" style={{ marginTop: 0 }}>{JSON.stringify(lookupResult, null, 2)}</pre>
                </div>
              ) : null}
            </section>

            <section className="card card-pad">
              <div className="card-head">
                <div>
                  <h2 className="card-title">Incidents</h2>
                  <p className="card-subtitle">Active or recently resolved interruptions.</p>
                </div>
              </div>
              {incidents.length === 0 ? (
                <div className="muted-box"><p className="muted" style={{ fontSize: 12.5 }}>No open incidents.</p></div>
              ) : (
                <div className="stack" style={{ gap: 8 }}>
                  {incidents.slice(0, 5).map((incident, index) => (
                    <div key={String(incident.id ?? index)} className="muted-box">
                      <div className="cell-title">
                        {String(incident.summary ?? incident.title ?? incident.kind ?? "Incident")}
                      </div>
                      <div className="cell-sub">
                        {String(incident.status ?? "open")}
                        {typeof incident.runId === "string" ? (
                          <>
                            {" "}·{" "}
                            <button
                              type="button"
                              className="chip-btn"
                              onClick={() => navigate(`/activity/${incident.runId as string}`)}
                            >
                              Open run
                            </button>
                          </>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      )}
    </>
  );
}

function FixtureOperationsScreen() {
  const { fixtureMode, allApplications, runs, navigate, pushToast } = useConsole();
  const [deadJobs, setDeadJobs] = useState<DeadJobFixture[]>(initialDeadJobs);
  const [correlation, setCorrelation] = useState("");
  const googleWorkspace = allApplications.find((application) => application.id === "app_google_workspace");
  const incidentOpen = (googleWorkspace?.credentialStatus ?? "connected") !== "connected";

  const lookupCorrelation = () => {
    const value = correlation.trim();
    if (!value) {
      pushToast("Enter a run ID, session ID or correlation ID to look up.", "info");
      return;
    }
    const match = runs.find((run: RunFixture) => run.id === value);
    if (match) {
      navigate(`/activity/${match.id}`);
    } else {
      pushToast(`No run matches “${value}” in this fixture data.`, "info");
    }
  };

  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Activity</h1>
          <p className="page-subtitle">
            Runs, conversations and operational recovery. Operations health, queues, dead jobs, incidents and
            correlation lookup live here; detailed diagnostics stay under Settings → System.
          </p>
        </div>
      </div>

      <ActivityOperationsTabs active="operations" />

      {fixtureMode === "empty" ? (
        <EmptyState
          icon={<Server size={20} />}
          title="No operations data"
          description="Worker health, queue depth and dead jobs appear once the backend is connected."
          action={
            <Button variant="secondary" onClick={() => navigate("/activity")}>
              Open runs
            </Button>
          }
        />
      ) : (
        <div className="stack">
          <div className="stat-row">
            <div className="stat-card">
              <div className="stat-label">API</div>
              <div className="stat-value" style={{ fontSize: 16 }}>
                <StatusPill label="Healthy" tone="success" />
              </div>
              <div className="stat-sub">Responding · fixture preview</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Worker queue</div>
              <div className="stat-value" style={{ fontSize: 16 }}>
                <StatusPill label="2 online" tone="success" />
              </div>
              <div className="stat-sub">Last heartbeat 8s ago · 3 queued</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Dead jobs</div>
              <div className="stat-value">{deadJobs.length}</div>
              <div className="stat-sub">Requires manual retry</div>
            </div>
          </div>

          <section className="card card-pad">
            <div className="card-head">
              <div>
                <h2 className="card-title">Dead jobs</h2>
                <p className="card-subtitle">Retry is explicit and idempotent. Completed steps are not repeated.</p>
              </div>
              <Badge tone={deadJobs.length > 0 ? "warning" : "success"}>
                {deadJobs.length > 0 ? `${deadJobs.length} waiting` : "Queue clear"}
              </Badge>
            </div>
            {deadJobs.length === 0 ? (
              <div className="muted-box">
                <p className="muted" style={{ fontSize: 12.5 }}>No dead jobs need attention.</p>
              </div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Job</th>
                      <th>Attempts</th>
                      <th>Last error</th>
                      <th>Related run</th>
                      <th aria-label="Retry" />
                    </tr>
                  </thead>
                  <tbody>
                    {deadJobs.map((job) => (
                      <tr key={job.id}>
                        <td>
                          <div className="cell-title mono">{job.id}</div>
                          <div className="cell-sub mono">{job.kind}</div>
                        </td>
                        <td>{job.attempts}</td>
                        <td>{job.lastError}</td>
                        <td>
                          <button
                            type="button"
                            className="chip-btn mono"
                            onClick={() => navigate(`/activity/${job.runId}`)}
                          >
                            {job.runId}
                          </button>
                        </td>
                        <td style={{ textAlign: "right" }}>
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              setDeadJobs((current) => current.filter((item) => item.id !== job.id));
                              pushToast(`${job.id} requeued. An audit entry recorded the manual retry.`);
                            }}
                          >
                            <RefreshCw size={13} /> Retry job
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="section-grid">
            <section className="card card-pad">
              <div className="card-head">
                <div>
                  <h2 className="card-title">Correlation lookup</h2>
                  <p className="card-subtitle">Trace a run, session or correlation ID across the timeline.</p>
                </div>
              </div>
              <form
                className="row wrap"
                onSubmit={(event) => {
                  event.preventDefault();
                  lookupCorrelation();
                }}
              >
                <div className="search-field" style={{ maxWidth: "none", flex: "1 1 220px" }}>
                  <input
                    className="search-input"
                    aria-label="Correlation ID"
                    placeholder="run_8492"
                    value={correlation}
                    onChange={(event) => setCorrelation(event.target.value)}
                  />
                </div>
                <Button type="submit" variant="secondary">
                  Find run
                </Button>
              </form>
              <p className="field-hint" style={{ marginTop: 8 }}>
                Example: <span className="mono">run_8492</span>. Correlation results link back to the run inspector.
              </p>
            </section>

            <section className="card card-pad">
              <div className="card-head">
                <div>
                  <h2 className="card-title">Incidents</h2>
                  <p className="card-subtitle">One row per active or recently resolved interruption.</p>
                </div>
              </div>
              <div className="muted-box row-between" style={{ alignItems: "flex-start" }}>
                <div>
                  <div className="cell-title">Google Workspace credential interrupted run_8492</div>
                  <div className="cell-sub">
                    {incidentOpen
                      ? "Open · reconnect the application credential, then retry the run."
                      : "Resolved · credential reconnected. Retry the run from Activity."}
                  </div>
                </div>
                <Badge tone={incidentOpen ? "warning" : "success"}>
                  {incidentOpen ? "Open" : "Resolved"}
                </Badge>
              </div>
              <div className="row wrap" style={{ marginTop: 12 }}>
                <Button size="sm" variant="secondary" onClick={() => navigate("/activity/run_8492")}>
                  View failing run
                </Button>
                {incidentOpen ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => navigate("/applications/app_google_workspace")}
                  >
                    Review Google Workspace
                  </Button>
                ) : null}
              </div>
            </section>
          </div>

          <div className="callout callout-info">
            <Info size={16} />
            <div>
              <strong>Manual dispatch and clock overrides stay out of normal flows.</strong> Test events and retry
              controls live in Developer diagnostics and Operations, never in everyday workspace screens.
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function StatusPill({ label, tone }: { label: string; tone: "success" | "warning" | "danger" }) {
  return (
    <span className="row" style={{ gap: 7 }}>
      <span className={cx("status-dot", `status-dot-${tone}`)} aria-hidden="true" />
      {label}
    </span>
  );
}
