import { BookOpen, BarChart3, CheckCircle2, Clock3, FlaskConical, Info, Workflow } from "lucide-react";
import { useConsole } from "../app/store";
import { Badge, Button, EmptyState } from "../components/ui";

const collections = [
  {
    id: "kb_growth_playbooks",
    name: "Growth playbooks",
    docs: 12,
    size: "84 pages",
    status: "Ready" as const,
    updated: "Today, 09:20",
    usedBy: ["Campaign Strategist", "Content Writer", "Proposal Drafter"],
  },
  {
    id: "kb_brand_voice",
    name: "Brand voice",
    docs: 4,
    size: "18 pages",
    status: "Ready" as const,
    updated: "15 Dec, 14:10",
    usedBy: ["Campaign Strategist", "Content Writer"],
  },
  {
    id: "kb_support_macros",
    name: "Support macros",
    docs: 26,
    size: "64 pages",
    status: "Ready" as const,
    updated: "Today, 08:05",
    usedBy: ["Support Triage"],
  },
  {
    id: "kb_appointment_policy",
    name: "Appointment policy",
    docs: 6,
    size: "22 pages",
    status: "Indexing" as const,
    updated: "Just now",
    usedBy: ["Appointment Recovery"],
  },
];

export function KnowledgeScreen() {
  const { fixtureMode, navigate } = useConsole();
  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Knowledge</h1>
          <p className="page-subtitle">
            Shared collections of documents that agents can search before answering. One collection can be attached to
            any number of agents.
          </p>
        </div>
      </div>

      {fixtureMode === "empty" ? (
        <EmptyState
          icon={<BookOpen size={20} />}
          title="No knowledge collections"
          description="Collections group documents agents can search. Create a collection, upload documents, then attach it from an agent’s Configure tab."
          action={
            <Button variant="primary" onClick={() => navigate("/agents")}>
              Open Agents
            </Button>
          }
        />
      ) : (
        <div className="stack">
          <div className="callout callout-info">
            <Info size={16} />
            <div>
              <strong>Prototype preview.</strong> Collection creation, upload and ingestion retry belong to the
              Knowledge vertical slice. Attachment to an agent is previewed in each agent’s Configure tab.
            </div>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Collection</th>
                  <th className="hide-mobile">Documents</th>
                  <th>Status</th>
                  <th className="hide-mobile">Attached to</th>
                  <th className="hide-mobile">Last updated</th>
                  <th className="hide-mobile" aria-label="Attached agents" />
                </tr>
              </thead>
              <tbody>
                {collections.map((collection) => (
                  <tr key={collection.id}>
                    <td>
                      <div className="agent-name-cell">
                        <span className="agent-icon" aria-hidden="true">
                          <BookOpen size={14} />
                        </span>
                        <div>
                          <div className="cell-title">{collection.name}</div>
                          <div className="cell-sub">{collection.size}</div>
                        </div>
                      </div>
                    </td>
                    <td className="hide-mobile">{collection.docs} documents</td>
                    <td>
                      {collection.status === "Ready" ? (
                        <Badge tone="success">
                          <CheckCircle2 size={11} /> Ready
                        </Badge>
                      ) : (
                        <Badge tone="warning">
                          <Clock3 size={11} /> Indexing 60%
                        </Badge>
                      )}
                    </td>
                    <td className="hide-mobile">
                      {collection.usedBy.length} agent{collection.usedBy.length === 1 ? "" : "s"}
                    </td>
                    <td className="hide-mobile">{collection.updated}</td>
                    <td className="hide-mobile" style={{ textAlign: "right" }}>
                      {collection.usedBy[0] ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => navigate("/agents")}
                        >
                          View in Agents
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}

const workflows = [
  {
    id: "wf_weekly_report",
    name: "Weekly campaign report",
    trigger: "Schedule · Monday 08:00",
    status: "Published" as const,
    runs: 14,
    updated: "Today, 10:43",
    note: "Paused at email draft when Google Workspace expired; see run_8492.",
    runId: "run_8492",
  },
  {
    id: "wf_billing_escalation",
    name: "Billing escalation routing",
    trigger: "Webhook · support.ticket.created",
    status: "Published" as const,
    runs: 132,
    updated: "Today, 09:18",
    note: "Routes billing disputes to a human queue; no external writes.",
    runId: "run_8488",
  },
  {
    id: "wf_renewal_outreach",
    name: "Renewal outreach sequence",
    trigger: "Manual",
    status: "Draft" as const,
    runs: 0,
    updated: "15 Dec, 16:02",
    note: "Needs a pending approval step before publishing.",
    runId: null,
  },
];

export function WorkflowsScreen() {
  const { fixtureMode, navigate } = useConsole();
  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Workflows</h1>
          <p className="page-subtitle">
            Multi-step processes that coordinate agents, approvals and human inputs. Pending inputs stay visible in
            Approvals.
          </p>
        </div>
        <div className="page-actions">
          <Button variant="secondary" onClick={() => navigate("/approvals")}>
            Open Approvals
          </Button>
        </div>
      </div>

      {fixtureMode === "empty" ? (
        <EmptyState
          icon={<Workflow size={20} />}
          title="No workflows yet"
          description="Create a workflow to connect an agent to a trigger, approval step and outcome. Raw definitions stay in an advanced editor."
          action={
            <Button variant="secondary" onClick={() => navigate("/agents")}>
              Start from an agent
            </Button>
          }
        />
      ) : (
        <div className="stack">
          <div className="callout callout-info">
            <Info size={16} />
            <div>
              <strong>Prototype preview.</strong> Definition editing, trigger setup, waits and reconciliation belong to
              the Workflows vertical slice. Pending decisions already live in Approvals.
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Workflow</th>
                  <th className="hide-mobile">Trigger</th>
                  <th>Status</th>
                  <th className="hide-mobile">Runs</th>
                  <th className="hide-mobile">Updated</th>
                  <th className="hide-mobile" aria-label="Latest run" />
                </tr>
              </thead>
              <tbody>
                {workflows.map((workflow) => (
                  <tr key={workflow.id}>
                    <td>
                      <div className="cell-title">{workflow.name}</div>
                      <div className="cell-sub">{workflow.note}</div>
                    </td>
                    <td className="hide-mobile">{workflow.trigger}</td>
                    <td>
                      <Badge tone={workflow.status === "Published" ? "success" : "warning"}>
                        {workflow.status}
                      </Badge>
                    </td>
                    <td className="hide-mobile">{workflow.runs}</td>
                    <td className="hide-mobile">{workflow.updated}</td>
                    <td className="hide-mobile" style={{ textAlign: "right" }}>
                      {workflow.runId ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => navigate(`/activity/${workflow.runId}`)}
                        >
                          View run
                        </Button>
                      ) : (
                        <span className="faint">No runs</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}

const suites = [
  {
    id: "suite_campaign_smoke",
    name: "Campaign planning smoke",
    tests: 6,
    result: "6 / 6 passed",
    passed: true,
    age: "12 min ago",
    target: "Campaign Strategist · Live v4",
    agentId: "ag_campaign_strategist",
  },
  {
    id: "suite_support_routing",
    name: "Support triage routing",
    tests: 8,
    result: "8 / 8 passed",
    passed: true,
    age: "2 hrs ago",
    target: "Support Triage · Live v7",
    agentId: "ag_support_triage",
  },
  {
    id: "suite_proposal_quality",
    name: "Proposal copy quality",
    tests: 5,
    result: "2 / 5 passed · stale",
    passed: false,
    age: "3 days ago",
    target: "Proposal Drafter · Draft v2",
    agentId: "ag_proposal_drafter",
  },
];

export function EvaluationsScreen() {
  const { fixtureMode, navigate, role } = useConsole();
  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Evaluations</h1>
          <p className="page-subtitle">
            Suites and evidence that qualify an agent version before it is deployed. Evidence stays linked to the exact
            version it tested.
          </p>
        </div>
      </div>

      {fixtureMode === "empty" ? (
        <EmptyState
          icon={<FlaskConical size={20} />}
          title="No evaluation suites yet"
          description="Suites define test cases and graders for an agent. Results appear as release evidence before deployment."
          action={
            <Button variant="secondary" onClick={() => navigate("/agents")}>
              Open Agents
            </Button>
          }
        />
      ) : (
        <div className="stack">
          <div className="callout callout-info">
            <Info size={16} />
            <div>
              <strong>Prototype preview.</strong> Suite editing, datasets, graders and comparisons belong to the
              Evaluations vertical slice. Review and deployment evidence is previewed on each agent’s Versions tab.
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Suite</th>
                  <th>Latest result</th>
                  <th className="hide-mobile">Qualifies</th>
                  <th className="hide-mobile">Last run</th>
                  <th className="hide-mobile" aria-label="Open agent" />
                </tr>
              </thead>
              <tbody>
                {suites.map((suite) => (
                  <tr key={suite.id}>
                    <td>
                      <div className="cell-title">{suite.name}</div>
                      <div className="cell-sub">{suite.tests} test cases</div>
                    </td>
                    <td>
                      <Badge tone={suite.passed ? "success" : "warning"}>{suite.result}</Badge>
                    </td>
                    <td className="hide-mobile">{suite.target}</td>
                    <td className="hide-mobile">{suite.age}</td>
                    <td className="hide-mobile" style={{ textAlign: "right" }}>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => navigate(`/agents/${suite.agentId}/versions`)}
                      >
                        Open versions
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {role === "member" ? (
            <p className="field-hint">Members can view evidence; running evaluations and editing suites require builder access.</p>
          ) : null}
        </div>
      )}
    </>
  );
}

export function UsageScreen() {
  const { fixtureMode, navigate } = useConsole();
  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Usage</h1>
          <p className="page-subtitle">
            Period totals, budgets and available cost data for this workspace. Units, time window and missing data are
            always labelled.
          </p>
        </div>
      </div>

      {fixtureMode === "empty" ? (
        <EmptyState
          icon={<BarChart3 size={20} />}
          title="No usage yet"
          description="Usage appears after agents handle their first live conversations. Missing cost data shows as unavailable, never as zero."
          action={
            <Button variant="secondary" onClick={() => navigate("/agents")}>
              Open Agents
            </Button>
          }
        />
      ) : (
        <div className="stack">
          <div className="callout callout-warning">
            <Info size={16} />
            <div>
              <strong>Prototype fixture.</strong> Numbers below are illustrative for layout review. Production usage
              labels period, unit, source and missing data explicitly.
            </div>
          </div>

          <div className="stat-row">
            <div className="stat-card">
              <div className="stat-label">Conversations · last 7 days</div>
              <div className="stat-value">1,284</div>
              <div className="stat-sub">Source: run records · UTC</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Median run latency</div>
              <div className="stat-value">1.2s</div>
              <div className="stat-sub">Live versions only · 7-day window</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Estimated model cost</div>
              <div className="stat-value">$18.40</div>
              <div className="stat-sub">4 of 5 agents report cost data · 2 agents show no cost source</div>
            </div>
          </div>

          <section className="card card-pad">
            <div className="card-head">
              <div>
                <h2 className="card-title">Budgets</h2>
                <p className="card-subtitle">Monthly limits by project. Spend alert thresholds notify owners only.</p>
              </div>
              <Badge tone="neutral">December 2026</Badge>
            </div>
            <div className="stack" style={{ gap: 14 }}>
              {[
                { name: "Growth", limit: 240, used: 86, period: "Monthly model budget" },
                { name: "Support", limit: 100, used: 12, period: "Monthly model budget" },
                { name: "Ungrouped", limit: 0, used: 0, period: "No budget set" },
              ].map((budget) => {
                const pct = budget.limit > 0 ? Math.round((budget.used / budget.limit) * 100) : 0;
                return (
                  <div key={budget.name} className="muted-box">
                    <div className="row-between" style={{ marginBottom: 7 }}>
                      <span className="cell-title">{budget.name}</span>
                      <span className="mono" style={{ fontSize: 12, color: "var(--muted)" }}>
                        {budget.limit > 0 ? `$${budget.used} / $${budget.limit} · ${pct}%` : "Not set"}
                      </span>
                    </div>
                    <div
                      style={{
                        height: 8,
                        borderRadius: 999,
                        background: "var(--surface-3)",
                        overflow: "hidden",
                      }}
                      role="img"
                      aria-label={
                        budget.limit > 0
                          ? `${budget.name} budget ${pct}% used`
                          : `${budget.name} budget not set`
                      }
                    >
                      {budget.limit > 0 ? (
                        <div
                          style={{
                            width: `${Math.min(pct, 100)}%`,
                            height: "100%",
                            background: pct >= 90 ? "var(--danger)" : "var(--accent)",
                          }}
                        />
                      ) : null}
                    </div>
                    <div className="cell-sub" style={{ marginTop: 6 }}>{budget.period}</div>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}
    </>
  );
}
