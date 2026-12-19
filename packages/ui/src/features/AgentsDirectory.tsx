import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Clock3,
  Plus,
  Search,
  Sparkles,
} from "lucide-react";
import { useAgentsUi } from "../context.js";
import { errorMessage } from "../api.js";
import type { AgentFixture, AgentStatus } from "../types.js";
import { Badge, Button, EmptyState, Field, Modal } from "../primitives.js";

export function agentStatusMeta(agent: AgentFixture, role: string) {
  switch (agent.status) {
    case "live":
      return {
        badge: <Badge tone="success">Live v{agent.liveVersion}</Badge>,
        label: "Live",
      };
    case "live_with_changes":
      return {
        badge: <Badge tone="info">Live v{agent.liveVersion} · draft changes</Badge>,
        label: "Live with draft changes",
      };
    case "blocked":
      return {
        badge: <Badge tone="danger">Blocked</Badge>,
        label: "Blocked",
      };
    case "paused":
      return {
        badge: <Badge tone="warning">Paused</Badge>,
        label: "Paused",
      };
    default:
      return {
        badge: <Badge tone="warning">{role === "member" ? "Draft" : "Draft only"}</Badge>,
        label: "Draft only",
      };
  }
}

export function statusTone(status: AgentStatus) {
  if (status === "live") return "success" as const;
  if (status === "blocked") return "danger" as const;
  if (status === "draft") return "warning" as const;
  return "info" as const;
}

export function AgentsDirectory({ autoOpenCreate = false }: { autoOpenCreate?: boolean }) {
  const {
    agents,
    projects,
    navigate,
    role,
    createAgent,
    pushToast,
    fixtureMode,
    runtimeMode,
    permissions,
    dataLoading,
  } = useAgentsUi();
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [dialogOpen, setDialogOpen] = useState(autoOpenCreate);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [project, setProject] = useState<string>("");
  const [instructions, setInstructions] = useState("");
  const [model, setModel] = useState("openai/gpt-4.1-mini");
  const [formError, setFormError] = useState("");

  const projectNames = useMemo(() => {
    const set = new Set<string>(projects.map((item) => item.name));
    for (const agent of agents) if (agent.project) set.add(agent.project);
    return [...set];
  }, [agents, projects]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return agents.filter((agent) => {
      if (projectFilter === "ungrouped" && agent.project !== null) return false;
      if (projectFilter !== "all" && projectFilter !== "ungrouped" && agent.project !== projectFilter) return false;
      if (!q) return true;
      return (
        agent.name.toLowerCase().includes(q) ||
        agent.instructions.toLowerCase().includes(q) ||
        agent.tools.some((tool) => tool.toLowerCase().includes(q)) ||
        (agent.project ?? "").toLowerCase().includes(q)
      );
    });
  }, [agents, projectFilter, query]);

  const canCreate = runtimeMode === "fixture" ? role !== "member" : permissions.author;

  const openNewAgent = () => {
    if (!canCreate) {
      pushToast("Builder or owner access is required to create agents.", "info");
      return;
    }
    setName("");
    setProject("");
    setInstructions("");
    setModel("openai/gpt-4.1-mini");
    setFormError("");
    setDialogOpen(true);
  };

  useEffect(() => {
    if (!autoOpenCreate) return;
    setName("");
    setProject("");
    setInstructions("");
    setModel("openai/gpt-4.1-mini");
    setFormError("");
    setDialogOpen(true);
  }, [autoOpenCreate]);

  const closeNewAgent = () => {
    setDialogOpen(false);
    if (autoOpenCreate) navigate("/agents");
  };

  const submitNewAgent = async () => {
    if (creating) return;
    if (!name.trim()) {
      setFormError("Give the agent a name.");
      return;
    }
    setCreating(true);
    try {
      const agent = await createAgent({
        name,
        project: project || null,
        instructions:
          instructions.trim() ||
          "You are a helpful assistant. Ground answers in approved tools and ask before taking external actions.",
        model,
      });
      setDialogOpen(false);
      pushToast(`${agent.name} created as a draft. Test it before deploying.`);
      navigate(`/agents/${agent.id}/playground`);
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  };

  if (dataLoading && runtimeMode === "live" && agents.length === 0) {
    return (
      <div className="empty-state" role="status">
        <h3>Loading agents…</h3>
        <p>Fetching the workspace inventory from the server.</p>
      </div>
    );
  }

  if (agents.length === 0 && (fixtureMode === "empty" || runtimeMode === "live")) {
    return (
      <>
        <div className="page-head">
          <div className="page-title-block">
            <h1 className="page-title">Agents</h1>
            <p className="page-subtitle">
              Create, test and deploy agents without setting up environments or entering technical identifiers.
            </p>
          </div>
        </div>
        <div className="card card-pad">
          <div className="row" style={{ gap: 10 }}>
            <div className="empty-icon" style={{ margin: 0 }}>
              <Sparkles size={20} />
            </div>
            <div>
              <h2 className="card-title">Get your first agent live</h2>
              <p className="card-subtitle">Three short steps. You can test everything before it serves real traffic.</p>
            </div>
          </div>
          <div className="onboarding-steps">
            <div className="onboarding-step">
              <div className="step-num">1</div>
              <h4>Connect a model provider</h4>
              <p>Add an OpenAI, OpenRouter or compatible key in Settings → Providers.</p>
              <div style={{ marginTop: 10 }}>
                <Button size="sm" variant="secondary" onClick={() => navigate("/settings/providers")}>
                  Open providers
                </Button>
              </div>
            </div>
            <div className="onboarding-step">
              <div className="step-num">2</div>
              <h4>Create an agent</h4>
              <p>Give it a name and instructions. A project group is optional.</p>
              <div style={{ marginTop: 10 }}>
                <Button size="sm" variant="primary" onClick={openNewAgent}>
                  <Plus size={14} /> New agent
                </Button>
              </div>
            </div>
            <div className="onboarding-step">
              <div className="step-num">3</div>
              <h4>Test, then deploy</h4>
              <p>Try a conversation in the Playground, review changes and deploy when ready.</p>
            </div>
          </div>
        </div>
        <NewAgentDialog
          open={dialogOpen}
          onClose={closeNewAgent}
          name={name}
          setName={setName}
          project={project}
          setProject={setProject}
          projectNames={projectNames}
          instructions={instructions}
          setInstructions={setInstructions}
          model={model}
          setModel={setModel}
          formError={formError}
          onSubmit={() => void submitNewAgent()}
          submitting={creating}
        />
      </>
    );
  }

  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Agents</h1>
          <p className="page-subtitle">
            One inventory for agents created in the console, through the SDK or by a connected product such as Growth.
          </p>
        </div>
        <div className="page-actions">
          <Button
            variant="primary"
            onClick={openNewAgent}
            disabled={!canCreate}
            title={!canCreate ? "Builder access is required to create agents" : undefined}
          >
            <Plus size={15} /> New agent
          </Button>
        </div>
      </div>

      <div className="filters-bar">
        <div className="search-field">
          <Search size={15} />
          <input
            className="search-input"
            placeholder="Search agents, instructions or tools"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label="Search agents"
          />
        </div>
        <div className="subtabs" style={{ marginBottom: 0 }}>
          <button
            type="button"
            className={`pill-filter ${projectFilter === "all" ? "active" : ""}`}
            onClick={() => setProjectFilter("all")}
          >
            All agents <span className="faint">{agents.length}</span>
          </button>
          {projectNames.map((projectName) => {
            const count = agents.filter((agent) => agent.project === projectName).length;
            return (
              <button
                key={projectName}
                type="button"
                className={`pill-filter ${projectFilter === projectName ? "active" : ""}`}
                onClick={() => setProjectFilter(projectName)}
              >
                {projectName} <span className="faint">{count}</span>
              </button>
            );
          })}
          <button
            type="button"
            className={`pill-filter ${projectFilter === "ungrouped" ? "active" : ""}`}
            onClick={() => setProjectFilter("ungrouped")}
          >
            Ungrouped <span className="faint">{agents.filter((agent) => agent.project === null).length}</span>
          </button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          icon={<Search size={20} />}
          title="No agents match this view"
          description="Try a different search, clear the project filter, or create a new agent."
          action={
            <Button
              variant="secondary"
              onClick={() => {
                setQuery("");
                setProjectFilter("all");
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
                <th>Agent</th>
                <th className="hide-mobile">Project</th>
                <th>State</th>
                <th className="hide-mobile">Live version</th>
                <th className="hide-mobile">Updated</th>
                <th className="hide-mobile" aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {filtered.map((agent) => {
                const meta = agentStatusMeta(agent, role);
                const initials = agent.name
                  .split(" ")
                  .map((part) => part[0])
                  .join("")
                  .slice(0, 2);
                return (
                  <tr
                    key={agent.id}
                    className="clickable"
                    onClick={() => navigate(`/agents/${agent.id}/playground`)}
                  >
                    <td>
                      <div className="agent-name-cell">
                        <span className="agent-icon" aria-hidden="true">{initials}</span>
                        <div>
                          <div className="cell-title">{agent.name}</div>
                          <div className="cell-sub">
                            {agent.source === "Growth" ? "Created by Growth" : `Created via ${agent.source}`} · {agent.model}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="hide-mobile">
                      {agent.project ? <Badge tone="neutral">{agent.project}</Badge> : <span className="faint">Ungrouped</span>}
                    </td>
                    <td>
                      <div className="row wrap" style={{ gap: 6 }}>
                        {meta.badge}
                        {agent.status === "live_with_changes" ? (
                          <span className="faint" style={{ fontSize: 11.5 }}>
                            {agent.draftChanges.length} pending changes
                          </span>
                        ) : null}
                        {agent.status === "blocked" ? <AlertTriangle size={14} color="var(--danger)" /> : null}
                      </div>
                    </td>
                    <td className="hide-mobile">
                      {agent.liveVersion ? (
                        <span className="mono">v{agent.liveVersion}</span>
                      ) : (
                        <span className="faint">Not deployed</span>
                      )}
                    </td>
                    <td className="hide-mobile">
                      <span className="row" style={{ gap: 5, color: "var(--muted)", fontSize: 12 }}>
                        <Clock3 size={13} /> {agent.updatedAt}
                      </span>
                    </td>
                    <td className="hide-mobile" style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={(event) => {
                          event.stopPropagation();
                          navigate(`/agents/${agent.id}/playground`);
                        }}
                      >
                        Open Playground
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="callout callout-info" style={{ marginTop: 18 }}>
        <Bot size={16} />
        <div>
          <strong>All agents are the same inventory.</strong> Projects only filter and group agents. An ungrouped agent
          and an agent created by Growth or the SDK appear here with the same IDs and actions.
        </div>
      </div>

      <NewAgentDialog
        open={dialogOpen}
        onClose={closeNewAgent}
        name={name}
        setName={setName}
        project={project}
        setProject={setProject}
        projectNames={projectNames}
        instructions={instructions}
        setInstructions={setInstructions}
        model={model}
        setModel={setModel}
        formError={formError}
        onSubmit={() => void submitNewAgent()}
        submitting={creating}
      />
    </>
  );
}

function NewAgentDialog({
  open,
  onClose,
  name,
  setName,
  project,
  setProject,
  projectNames,
  instructions,
  setInstructions,
  model,
  setModel,
  formError,
  onSubmit,
  submitting = false,
}: {
  open: boolean;
  onClose: () => void;
  name: string;
  setName: (value: string) => void;
  project: string;
  setProject: (value: string) => void;
  projectNames: string[];
  instructions: string;
  setInstructions: (value: string) => void;
  model: string;
  setModel: (value: string) => void;
  formError: string;
  onSubmit: () => void;
  submitting?: boolean;
}) {
  return (
    <Modal
      open={open}
      title="New agent"
      description="Start with the basics. Model, tools and knowledge can be refined in Configure."
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={onSubmit} disabled={submitting}>
            {submitting ? "Creating…" : "Create draft"}
          </Button>
        </>
      }
    >
      <Field label="Name" error={formError}>
        <input
          className="text-input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="e.g. Renewal Specialist"
          autoFocus
        />
      </Field>
      <Field label="Project" optional hint="Projects group agents for filtering. You can leave this ungrouped or move it later.">
        <select className="select-input" value={project} onChange={(event) => setProject(event.target.value)} style={{ width: "100%" }}>
          <option value="">No project (ungrouped)</option>
          {projectNames.map((item) => (
            <option key={item} value={item}>{item}</option>
          ))}
        </select>
      </Field>
      <Field label="Instructions" optional hint="What should this agent do, and what should it never do without review?">
        <textarea
          className="textarea-input"
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
          placeholder="You are a careful assistant for..."
          rows={4}
        />
      </Field>
      <Field label="Model" hint="The provider must be connected in Settings → Providers before a live test.">
        <input
          className="text-input"
          value={model}
          onChange={(event) => setModel(event.target.value)}
          placeholder="openai/gpt-4.1-mini"
        />
      </Field>
    </Modal>
  );
}
