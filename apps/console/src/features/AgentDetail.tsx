import { useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  ExternalLink,
  History,
  MessageSquare,
  Play,
  RotateCcw,
  Send,
  Settings2,
  ShieldCheck,
  Sparkles,
  UploadCloud,
  Wrench,
} from "lucide-react";
import { useConsole } from "../app/store";
import type { AgentFixture } from "../data/fixtures";
import { Badge, Button, Field, Modal } from "../components/ui";
import { agentStatusMeta, statusTone } from "./AgentsDirectory";

type AgentTab = "overview" | "playground" | "configure" | "activity" | "versions";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  trace?: string;
}

export function AgentDetail({ agentId, tab }: { agentId: string; tab: AgentTab }) {
  const {
    allAgents,
    allApplications,
    runs,
    navigate,
    updateAgent,
    deployAgent,
    rollbackAgent,
    role,
    pushToast,
  } = useConsole();
  const agent = allAgents.find((item) => item.id === agentId);
  const [deployOpen, setDeployOpen] = useState(false);
  const [rollbackVersion, setRollbackVersion] = useState<number | null>(null);
  const [configDraft, setConfigDraft] = useState<{
    instructions: string;
    model: string;
    tools: string[];
    knowledge: string[];
  } | null>(null);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const saveTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!agent) return;
    setConfigDraft({
      instructions: agent.instructions,
      model: agent.model,
      tools: [...agent.tools],
      knowledge: [...agent.knowledge],
    });
    setSaveState("idle");
  }, [agentId]);

  useEffect(() => {
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
  }, []);

  if (!agent) {
    return (
      <div className="empty-state">
        <h3>Agent not found</h3>
        <p>The agent may have been removed or you may not have access to it.</p>
        <div className="empty-actions">
          <Button variant="secondary" onClick={() => navigate("/agents")}>
            <ArrowLeft size={15} /> Back to agents
          </Button>
        </div>
      </div>
    );
  }

  const meta = agentStatusMeta(agent, role);
  const relatedApps = allApplications.filter((app) => app.usedBy.includes(agent.name));
  const relatedRuns = runs.filter((run) => run.agentId === agent.id);
  const hasPendingChanges = agent.status === "live_with_changes" || agent.status === "blocked";
  const canEdit = role !== "member";
  const tabs: Array<{ id: AgentTab; label: string; icon: typeof Activity }> = [
    { id: "overview", label: "Overview", icon: Activity },
    { id: "playground", label: "Playground", icon: Play },
    { id: "configure", label: "Configure", icon: Settings2 },
    { id: "activity", label: "Activity", icon: MessageSquare },
    { id: "versions", label: "Versions", icon: History },
  ];

  const updateConfig = (next: Partial<NonNullable<typeof configDraft>>) => {
    if (!configDraft || !canEdit) return;
    const merged = { ...configDraft, ...next };
    setConfigDraft(merged);
    setSaveState("saving");
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      const changes: string[] = [];
      if (merged.instructions !== agent.instructions) changes.push("Instructions updated");
      if (merged.model !== agent.model) changes.push(`Model changed to ${merged.model}`);
      if (JSON.stringify(merged.tools) !== JSON.stringify(agent.tools)) changes.push("Tools updated");
      if (JSON.stringify(merged.knowledge) !== JSON.stringify(agent.knowledge)) changes.push("Knowledge updated");
      updateAgent(agent.id, {
        instructions: merged.instructions,
        model: merged.model,
        tools: merged.tools,
        knowledge: merged.knowledge,
        status: agent.liveVersion === null ? "draft" : "live_with_changes",
        draftChanges: changes.length > 0 ? changes : agent.draftChanges,
        updatedAt: "Just now",
      });
      setSaveState("saved");
    }, 650);
  };

  const toggleTool = (tool: string) => {
    if (!configDraft) return;
    updateConfig({
      tools: configDraft.tools.includes(tool)
        ? configDraft.tools.filter((item) => item !== tool)
        : [...configDraft.tools, tool],
    });
  };

  return (
    <>
      <div className="breadcrumbs">
        <button type="button" onClick={() => navigate("/agents")}>Agents</button>
        <ChevronRight size={13} />
        <span>{agent.name}</span>
      </div>
      <div className="page-head" style={{ marginBottom: 14 }}>
        <div className="page-title-block">
          <h1 className="page-title">{agent.name}</h1>
          <div className="agent-summary-bar">
            {meta.badge}
            {agent.project ? <Badge tone="neutral">{agent.project}</Badge> : <Badge tone="neutral">Ungrouped</Badge>}
            <span className="muted" style={{ fontSize: 12.5 }}>
              {agent.source === "Growth"
                ? "Created by Growth"
                : agent.source === "API"
                  ? "Created by API key"
                  : "Created in console"}{" "}
              · Updated {agent.updatedAt}
            </span>
          </div>
        </div>
        <div className="page-actions">
          {hasPendingChanges || agent.liveVersion === null ? (
            <Button
              variant="primary"
              onClick={() => setDeployOpen(true)}
              disabled={!canEdit}
              title={!canEdit ? "Writer access is required to deploy" : undefined}
            >
              <UploadCloud size={15} /> Deploy changes
            </Button>
          ) : (
            <Badge tone="success"><Check size={12} /> Live is up to date</Badge>
          )}
          <Button variant="secondary" onClick={() => navigate("/agents")}>
            Back to agents
          </Button>
        </div>
      </div>

      {agent.blocker ? (
        <div className="callout callout-danger" style={{ marginBottom: 16 }}>
          <AlertTriangle size={16} />
          <div>
            <strong>Deploy blocked:</strong> {agent.blocker}{" "}
            <button
              type="button"
              className="chip-btn"
              style={{ marginLeft: 7 }}
              onClick={() => navigate("/applications/app_field_manager")}
            >
              Review connection
            </button>
          </div>
        </div>
      ) : null}

      <div className="tabs" role="tablist" aria-label="Agent sections">
        {tabs.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={`tab ${tab === item.id ? "active" : ""}`}
              onClick={() => navigate(`/agents/${agent.id}/${item.id}`)}
            >
              <Icon size={14} style={{ verticalAlign: -2, marginRight: 6 }} />
              {item.label}
            </button>
          );
        })}
      </div>

      {tab === "overview" && (
        <AgentOverview
          agent={agent}
          relatedApps={relatedApps}
          relatedRuns={relatedRuns}
          onDeploy={() => setDeployOpen(true)}
          onPlayground={() => navigate(`/agents/${agent.id}/playground`)}
          onConfigure={() => navigate(`/agents/${agent.id}/configure`)}
          canEdit={canEdit}
        />
      )}
      {tab === "playground" && <AgentPlayground agent={agent} />}
      {tab === "configure" && configDraft && (
        <AgentConfigure
          agent={agent}
          draft={configDraft}
          saveState={saveState}
          canEdit={canEdit}
          onChange={updateConfig}
          onToggleTool={toggleTool}
        />
      )}
      {tab === "activity" && (
        <AgentActivity
          runs={relatedRuns}
          onOpenRun={(runId) => navigate(`/activity/${runId}`)}
          onOpenActivity={() => navigate("/activity")}
        />
      )}
      {tab === "versions" && (
        <AgentVersions
          agent={agent}
          canEdit={canEdit}
          onRollback={(version) => {
            if (!canEdit) {
              pushToast("Writer access is required to roll back an agent.", "info");
              return;
            }
            setRollbackVersion(version);
          }}
        />
      )}

      <DeployDialog
        agent={agent}
        open={deployOpen}
        canDeploy={canEdit && !agent.blocker}
        onClose={() => setDeployOpen(false)}
        onConfirm={() => {
          if (!canEdit) return;
          const deployedVersion = agent.draftVersion;
          deployAgent(agent.id);
          setDeployOpen(false);
          pushToast(`${agent.name} Live is now v${deployedVersion}. Previous conversations stay pinned.`);
        }}
      />

      <Modal
        open={rollbackVersion !== null}
        title={`Roll back Live to v${rollbackVersion ?? ""}?`}
        description="Only this agent's Live version changes. Draft work, other agents and history are preserved."
        onClose={() => setRollbackVersion(null)}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRollbackVersion(null)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => {
                if (rollbackVersion !== null) {
                  rollbackAgent(agent.id, rollbackVersion);
                  pushToast(`${agent.name} Live is now v${rollbackVersion}. Existing conversations stay pinned.`);
                }
                setRollbackVersion(null);
              }}
            >
              Roll back Live
            </Button>
          </>
        }
      >
        <p className="muted" style={{ fontSize: 13 }}>
          New sessions will use v{rollbackVersion ?? ""} after activation. Existing sessions remain pinned to their
          original deployment.
        </p>
      </Modal>
    </>
  );
}

function AgentOverview({
  agent,
  relatedApps,
  relatedRuns,
  onDeploy,
  onPlayground,
  onConfigure,
  canEdit,
}: {
  agent: AgentFixture;
  relatedApps: Array<{ id: string; name: string; credentialStatus: string }>;
  relatedRuns: Array<{ id: string; status: string; title: string; startedAt: string }>;
  onDeploy: () => void;
  onPlayground: () => void;
  onConfigure: () => void;
  canEdit: boolean;
}) {
  const { navigate } = useConsole();
  const pendingChanges = agent.draftChanges.filter((change) => change !== "Draft created");
  const expandedCredentialIssue = relatedApps.some((app) => app.credentialStatus !== "connected");
  return (
    <div className="stack">
      {agent.blocker ? (
        <div className="callout callout-warning">
          <AlertTriangle size={16} />
          <div>
            <strong>One blocker before deployment.</strong> {agent.blocker}
          </div>
        </div>
      ) : agent.status === "draft" ? (
        <div className="callout callout-info">
          <Sparkles size={16} />
          <div>
            <strong>This agent is still a draft.</strong> It is not serving traffic. Try it in the Playground, then
            review and deploy changes.
          </div>
        </div>
      ) : null}

      <div className="section-grid">
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Current state</h2>
              <p className="card-subtitle">What is serving traffic now, and what is waiting for review.</p>
            </div>
            {agent.liveVersion ? <Badge tone="success">Live v{agent.liveVersion}</Badge> : <Badge tone="warning">Draft only</Badge>}
          </div>
          <div className="kv-list">
            <div className="kv-row">
              <span className="kv-key">Live version</span>
              <span className="kv-val">{agent.liveVersion ? `v${agent.liveVersion} · ${agent.liveDeployedAt}` : "Not deployed"}</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">Draft candidate</span>
              <span className="kv-val">v{agent.draftVersion}{pendingChanges.length > 0 ? ` · ${pendingChanges.length} pending changes` : " · no pending changes"}</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">Last meaningful run</span>
              <span className="kv-val">{agent.lastRun ? `${agent.lastRun.status} · ${agent.lastRun.at}` : "No runs yet"}</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">Model</span>
              <span className="kv-val mono">{agent.model}</span>
            </div>
          </div>
          {pendingChanges.length > 0 ? (
            <div style={{ marginTop: 14 }}>
              <div className="row-between" style={{ marginBottom: 8 }}>
                <strong style={{ fontSize: 12.5 }}>Pending draft changes</strong>
                <button type="button" className="chip-btn" onClick={onConfigure} disabled={!canEdit}>
                  Review in Configure
                </button>
              </div>
              <ul className="diff-list">
                {pendingChanges.map((change) => (
                  <li key={change} className="changed">{change}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="row wrap" style={{ marginTop: 16 }}>
            {pendingChanges.length > 0 || agent.liveVersion === null ? (
              <Button variant="primary" onClick={onDeploy} disabled={!canEdit || Boolean(agent.blocker)}>
                <UploadCloud size={15} /> Review & deploy
              </Button>
            ) : null}
            <Button variant="secondary" onClick={onPlayground}>
              <Play size={15} /> Open Playground
            </Button>
            <Button variant="ghost" onClick={onConfigure}>
              <Settings2 size={15} /> Configure
            </Button>
          </div>
        </section>

        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Recent activity</h2>
              <p className="card-subtitle">Real calls and conversations for this agent.</p>
            </div>
            <Button variant="ghost" size="sm" onClick={() => navigate("/activity")}>View all</Button>
          </div>
          {relatedRuns.length === 0 ? (
            <div className="muted-box">
              <p className="muted" style={{ fontSize: 12.5 }}>No activity yet. Test this agent in the Playground to see a trace.</p>
            </div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {relatedRuns.map((run) => (
                <button
                  key={run.id}
                  type="button"
                  className="list-row"
                  style={{ border: "1px solid var(--line)", borderRadius: 8 }}
                  onClick={() => navigate(`/activity/${run.id}`)}
                >
                  <div className="list-row-title">
                    {run.title}
                    <Badge tone={run.status === "failed" ? "danger" : "success"}>{run.status}</Badge>
                  </div>
                  <div className="list-row-meta">{run.startedAt} · {run.id}</div>
                </button>
              ))}
            </div>
          )}
          <div className="stat-row" style={{ marginTop: 14 }}>
            <div className="stat-card">
              <div className="stat-label">Calls · last 7 days</div>
              <div className="stat-value">{agent.source === "Growth" ? "184" : "—"}</div>
              <div className="stat-sub">Live conversations</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Median latency</div>
              <div className="stat-value">{agent.source === "Growth" ? "1.2s" : "—"}</div>
              <div className="stat-sub">Live v{agent.liveVersion ?? "—"}</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Open blockers</div>
              <div className="stat-value">{expandedCredentialIssue || agent.blocker ? "1" : "0"}</div>
              <div className="stat-sub">Connection or review</div>
            </div>
          </div>
        </section>
      </div>

      <section className="card card-pad">
        <div className="card-head">
          <div>
            <h2 className="card-title">Connected applications</h2>
            <p className="card-subtitle">Tools and connections this agent can use. Permissions are checked at execution time.</p>
          </div>
        </div>
        {relatedApps.length === 0 ? (
          <div className="muted-box">
            <p className="muted" style={{ fontSize: 12.5 }}>No connected application is mapped to this agent yet.</p>
          </div>
        ) : (
          <div className="section-grid">
            {relatedApps.map((app) => (
              <div key={app.id} className="muted-box row-between">
                <div>
                  <div className="cell-title">{app.name}</div>
                  <div className="cell-sub">{app.credentialStatus === "connected" ? "Credential healthy" : "Credential expired"}</div>
                </div>
                <Button size="sm" variant="secondary" onClick={() => navigate(`/applications/${app.id}`)}>
                  View application
                </Button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function AgentPlayground({ agent }: { agent: AgentFixture }) {
  const { pushToast } = useConsole();
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "m1",
      role: "user",
      content: "Draft a weekly plan for our returning-visitor campaign. Keep spend capped at the current level.",
    },
    {
      id: "m2",
      role: "assistant",
      content:
        "Here's a 7-day plan for returning visitors. It keeps the current $160/week cap and asks for approval before any budget change.\n\n1. Reconnect the highest-intent segment with a short reminder.\n2. Refresh the pricing page highlight.\n3. Prepare one follow-up for visitors who didn't convert.",
      trace: "analytics.read · simulated · 420ms · 2 records",
    },
  ]);
  const [input, setInput] = useState("");
  const [running, setRunning] = useState(false);
  const [mode, setMode] = useState<"draft" | "live">("draft");

  const send = () => {
    const text = input.trim();
    if (!text || running) return;
    const userMessage: ChatMessage = { id: `u${Date.now()}`, role: "user", content: text };
    setMessages((current) => [...current, userMessage]);
    setInput("");
    setRunning(true);
    window.setTimeout(() => {
      setMessages((current) => [
        ...current,
        {
          id: `a${Date.now()}`,
          role: "assistant",
          content:
            "I can prepare that against the current draft. Any write action is simulated in this test conversation and will ask for approval first.",
          trace: "Draft v" + agent.draftVersion + " · sandboxed · 610ms",
        },
      ]);
      setRunning(false);
    }, 550);
  };

  return (
    <div className="stack">
      <div className="callout callout-warning">
        <ShieldCheck size={16} />
        <div>
          <strong>Playground defaults to Draft v{agent.draftVersion} in safe test mode.</strong> Writes and external
          actions are simulated. Nothing here changes Live traffic.
          {agent.blocker ? ` ${agent.blocker}` : ""}
        </div>
      </div>

      <div className="playground-layout">
        <aside className="stack">
          <section className="card card-pad">
            <div className="card-head">
              <div>
                <h2 className="card-title">Test target</h2>
                <p className="card-subtitle">The exact version and tools used by this conversation.</p>
              </div>
            </div>
            <div className="segmented" role="group" aria-label="Test mode">
              <button type="button" className={mode === "draft" ? "active" : ""} onClick={() => setMode("draft")}>
                Draft v{agent.draftVersion}
              </button>
              <button type="button" className={mode === "live" ? "active" : ""} onClick={() => setMode("live")} disabled={!agent.liveVersion}>
                Live v{agent.liveVersion ?? "—"}
              </button>
            </div>
            {mode === "live" ? (
              <div className="callout callout-info" style={{ marginTop: 10, padding: 10 }}>
                <div style={{ fontSize: 12.5 }}>
                  You are inspecting Live v{agent.liveVersion}. New edits still target the Draft candidate.
                </div>
              </div>
            ) : null}
            <div className="kv-list" style={{ marginTop: 12 }}>
              <div className="kv-row"><span className="kv-key">Model</span><span className="kv-val mono">{agent.model}</span></div>
              <div className="kv-row"><span className="kv-key">Tools</span><span className="kv-val">{agent.tools.length} attached</span></div>
              <div className="kv-row"><span className="kv-key">Knowledge</span><span className="kv-val">{agent.knowledge.length} collections</span></div>
              <div className="kv-row"><span className="kv-key">Side effects</span><span className="kv-val">Simulated · approval required</span></div>
            </div>
          </section>
          <section className="card card-pad">
            <h2 className="card-title" style={{ marginBottom: 8 }}>Attached tools</h2>
            <ul className="plain-list">
              {agent.tools.map((tool) => (
                <li key={tool} className="row" style={{ fontSize: 12.5 }}>
                  <Wrench size={13} color="var(--muted)" />
                  <span className="mono">{tool}</span>
                </li>
              ))}
            </ul>
          </section>
        </aside>

        <section className="chat-panel">
          <div className="chat-head">
            <div>
              <div className="cell-title">Test conversation</div>
              <div className="cell-sub">Draft v{agent.draftVersion} · test session · not visible to customers</div>
            </div>
            <Badge tone="accent"><CircleDashed size={11} /> Sandboxed</Badge>
          </div>
          <div className="chat-log" aria-live="polite">
            {messages.map((message) => (
              <div key={message.id} className={`chat-msg ${message.role}`}>
                <div className="chat-bubble">{message.content}</div>
                {message.trace ? (
                  <div className="tool-trace">
                    <Wrench size={13} />
                    <span>{message.trace}</span>
                  </div>
                ) : null}
                <div className="chat-meta">{message.role === "user" ? "You · test conversation" : `${agent.name} · Draft v${agent.draftVersion}`}</div>
              </div>
            ))}
            {running ? (
              <div className="chat-msg">
                <div className="chat-bubble muted">Running against Draft v{agent.draftVersion}…</div>
              </div>
            ) : null}
          </div>
          <div className="chat-suggestions">
            <button type="button" className="chip-btn" onClick={() => setInput("Show me the evidence behind the plan.")}>
              Ask for evidence
            </button>
            <button type="button" className="chip-btn" onClick={() => setInput("What will require approval before it can run?")}>
              Check approvals
            </button>
            <button type="button" className="chip-btn" onClick={() => pushToast("Saved a checkpoint of this test conversation.")}>
              Save checkpoint
            </button>
          </div>
          <div className="chat-composer">
            <textarea
              aria-label="Test message"
              placeholder="Test a prompt against this draft…"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  send();
                }
              }}
            />
            <Button variant="primary" onClick={send} disabled={!input.trim() || running}>
              <Send size={15} /> Send
            </Button>
          </div>
        </section>
      </div>
    </div>
  );
}

function AgentConfigure({
  agent,
  draft,
  saveState,
  canEdit,
  onChange,
  onToggleTool,
}: {
  agent: AgentFixture;
  draft: { instructions: string; model: string; tools: string[]; knowledge: string[] };
  saveState: "idle" | "saving" | "saved";
  canEdit: boolean;
  onChange: (next: Partial<{ instructions: string; model: string; tools: string[]; knowledge: string[] }>) => void;
  onToggleTool: (tool: string) => void;
}) {
  const availableTools = [
    "crm.search_campaigns",
    "analytics.read",
    "analytics.search_queries",
    "approval.request",
    "content.draft",
    "helpdesk.search",
    "helpdesk.apply_macro",
  ];
  const collections = ["Growth playbooks", "Brand voice", "Support macros", "Appointment policy"];
  return (
    <div className="stack">
      <div className="row-between">
        <div>
          <h2 className="card-title">Configuration</h2>
          <p className="card-subtitle">Edits autosave to Draft v{agent.draftVersion}. They do not change Live until deployed.</p>
        </div>
        <div className="row">
          {saveState === "saving" ? (
            <Badge tone="neutral"><CircleDashed size={11} /> Saving…</Badge>
          ) : saveState === "saved" ? (
            <Badge tone="success"><Check size={11} /> Saved to draft</Badge>
          ) : (
            <Badge tone="neutral">Revision {agent.draftVersion}</Badge>
          )}
        </div>
      </div>
      {!canEdit ? (
        <div className="callout callout-info">
          <ShieldCheck size={16} />
          <div>Your current role can view configuration but cannot edit this agent.</div>
        </div>
      ) : null}
      <div className="section-grid" style={{ gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 0.85fr)" }}>
        <section className="card card-pad">
          <h3 className="card-title" style={{ marginBottom: 12 }}>Role and model</h3>
          <Field label="Instructions" hint="The role prompt. Write what the agent should do and what requires approval.">
            <textarea
              className="textarea-input"
              value={draft.instructions}
              onChange={(event) => onChange({ instructions: event.target.value })}
              disabled={!canEdit}
              rows={7}
            />
          </Field>
          <Field label="Model" hint="Provider models available in this workspace.">
            <select
              className="select-input"
              value={draft.model}
              onChange={(event) => onChange({ model: event.target.value })}
              disabled={!canEdit}
              style={{ width: "100%" }}
            >
              <option value="openai/gpt-4.1-mini">openai/gpt-4.1-mini</option>
              <option value="openai/gpt-4.1">openai/gpt-4.1</option>
              <option value="anthropic/claude-sonnet">anthropic/claude-sonnet</option>
            </select>
          </Field>
          <div className="muted-box">
            <div className="row" style={{ fontSize: 12.5 }}>
              <Sparkles size={15} color="var(--accent)" />
              <span>Playground tests use Draft v{agent.draftVersion} and simulated writes by default.</span>
            </div>
          </div>
        </section>
        <div className="stack">
          <section className="card card-pad">
            <h3 className="card-title" style={{ marginBottom: 10 }}>Tools</h3>
            <p className="card-subtitle" style={{ marginBottom: 8 }}>Selected tools can be used during a run. Permission checks still apply.</p>
            {availableTools.map((tool) => (
              <label key={tool} className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.tools.includes(tool)}
                  onChange={() => onToggleTool(tool)}
                  disabled={!canEdit}
                />
                <span className="mono">{tool}</span>
              </label>
            ))}
          </section>
          <section className="card card-pad">
            <h3 className="card-title" style={{ marginBottom: 10 }}>Knowledge</h3>
            <p className="card-subtitle" style={{ marginBottom: 8 }}>Collections are searched before the model answers.</p>
            {collections.map((collection) => (
              <label key={collection} className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.knowledge.includes(collection)}
                  onChange={() => {
                    if (!canEdit) return;
                    onChange({
                      knowledge: draft.knowledge.includes(collection)
                        ? draft.knowledge.filter((item) => item !== collection)
                        : [...draft.knowledge, collection],
                    });
                  }}
                  disabled={!canEdit}
                />
                <span>{collection}</span>
              </label>
            ))}
          </section>
        </div>
      </div>
    </div>
  );
}

function AgentActivity({
  runs,
  onOpenRun,
  onOpenActivity,
}: {
  runs: Array<{ id: string; status: string; title: string; startedAt: string; duration: string; summary: string }>;
  onOpenRun: (id: string) => void;
  onOpenActivity: () => void;
}) {
  return (
    <section className="card card-pad">
      <div className="card-head">
        <div>
          <h2 className="card-title">Agent activity</h2>
          <p className="card-subtitle">Recent conversations and runs for this agent.</p>
        </div>
        <Button variant="secondary" size="sm" onClick={onOpenActivity}>Open activity inspector</Button>
      </div>
      {runs.length === 0 ? (
        <div className="muted-box muted" style={{ fontSize: 12.5 }}>No runs recorded for this agent yet.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Run</th><th>Status</th><th>Started</th><th>Duration</th><th /></tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id} className="clickable" onClick={() => onOpenRun(run.id)}>
                  <td>
                    <div className="cell-title">{run.title}</div>
                    <div className="cell-sub mono">{run.id}</div>
                  </td>
                  <td><Badge tone={run.status === "failed" ? "danger" : "success"}>{run.status}</Badge></td>
                  <td>{run.startedAt}</td>
                  <td>{run.duration}</td>
                  <td style={{ textAlign: "right" }}><ExternalLink size={14} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function AgentVersions({
  agent,
  canEdit,
  onRollback,
}: {
  agent: AgentFixture;
  canEdit: boolean;
  onRollback: (version: number) => void;
}) {
  return (
    <div className="stack">
      <div className="callout callout-info">
        <History size={16} />
        <div>
          Versions are immutable once deployed. Rolling back changes only this agent&apos;s Live target; existing
          conversations stay pinned.
        </div>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Version</th><th>State</th><th>Created</th><th>Summary</th><th>Evidence</th><th /></tr>
          </thead>
          <tbody>
            {agent.versions.map((version) => (
              <tr key={version.version}>
                <td><span className="mono">v{version.version}</span></td>
                <td>
                  {version.status === "live" ? (
                    <Badge tone="success">Live</Badge>
                  ) : version.status === "candidate" ? (
                    <Badge tone="warning">Candidate</Badge>
                  ) : (
                    <Badge tone="neutral">Superseded</Badge>
                  )}
                </td>
                <td>
                  <div>{version.createdAt}</div>
                  <div className="cell-sub">{version.createdBy}</div>
                </td>
                <td>{version.summary}</td>
                <td><Badge tone={version.evidence.includes("passed") && !version.evidence.includes("stale") ? "success" : "neutral"}>{version.evidence}</Badge></td>
                <td style={{ textAlign: "right" }}>
                  {version.status !== "live" && agent.liveVersion !== null ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!canEdit}
                      onClick={() => onRollback(version.version)}
                    >
                      <RotateCcw size={13} /> Roll back
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DeployDialog({
  agent,
  open,
  canDeploy,
  onClose,
  onConfirm,
}: {
  agent: AgentFixture;
  open: boolean;
  canDeploy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const changes = agent.draftChanges.filter((change) => change !== "Draft created");
  const isDraftOnly = agent.liveVersion === null;
  return (
    <Modal
      open={open}
      title={isDraftOnly ? `Deploy ${agent.name}` : `Review & deploy v${agent.draftVersion}`}
      description={
        isDraftOnly
          ? "This creates the first Live version for this agent. It does not affect any other agent."
          : `This activates v${agent.draftVersion} for ${agent.name}. Live v${agent.liveVersion} remains available for rollback.`
      }
      onClose={onClose}
      size="lg"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={onConfirm} disabled={!canDeploy}>
            <UploadCloud size={15} /> {isDraftOnly ? "Publish Live v1" : `Deploy v${agent.draftVersion}`}
          </Button>
        </>
      }
    >
      {agent.blocker ? (
        <div className="callout callout-danger" style={{ marginBottom: 12 }}>
          <AlertTriangle size={16} />
          <div><strong>Blocked:</strong> {agent.blocker}</div>
        </div>
      ) : null}
      <div className="section-grid" style={{ marginBottom: 12 }}>
        <div className="muted-box">
          <div className="field-label">Candidate</div>
          <div style={{ marginTop: 6, fontWeight: 650 }}>Draft v{agent.draftVersion} → Live v{agent.draftVersion}</div>
          <div className="cell-sub">Model: {agent.model}</div>
        </div>
        <div className="muted-box">
          <div className="field-label">Evaluation evidence</div>
          <div style={{ marginTop: 6 }}>
            <Badge tone="success"><CheckCircle2 size={12} /> 6 / 6 smoke tests passed</Badge>
          </div>
          <div className="cell-sub">Reviewed 12 min ago · deterministic suite</div>
        </div>
      </div>
      <div style={{ marginBottom: 12 }}>
        <div className="field-label" style={{ marginBottom: 7 }}>What changes</div>
        <ul className="diff-list">
          {changes.length > 0 ? (
            changes.map((change) => <li key={change} className="changed">{change}</li>)
          ) : (
            <li className="changed">Initial draft published as the first Live version</li>
          )}
          <li className="added">Tools: {agent.tools.length} attached · unchanged permissions</li>
          <li className="added">Knowledge: {agent.knowledge.length} collections · unchanged</li>
        </ul>
      </div>
      <div className="callout callout-info">
        <ShieldCheck size={16} />
        <div>
          <strong>Impact is limited to {agent.name}.</strong> Other agents and their Live versions are untouched.
          Existing conversations remain pinned to the version they started on.
        </div>
      </div>
    </Modal>
  );
}

export function agentStatusTone(agent: AgentFixture) {
  return statusTone(agent.status);
}
