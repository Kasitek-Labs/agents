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
import { ApiError, apiV1, errorMessage, notifyUnauthorized } from "../app/api";
import { openConsoleStream, type ConsoleStreamHandle } from "../app/stream";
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

const playgroundCache = new Map<string, ChatMessage[]>();
const playgroundSessions = new Map<string, string>();
if (typeof window !== "undefined") {
  window.addEventListener("kasitek:logout", () => {
    playgroundCache.clear();
    playgroundSessions.clear();
  });
}

export function AgentDetail({ agentId, tab }: { agentId: string; tab: AgentTab }) {
  const {
    allAgents,
    allApplications,
    runs,
    knowledgeBases,
    navigate,
    loadAgentDetail,
    saveAgentDraft,
    deployAgent,
    rollbackAgent,
    pauseAgent,
    resumeAgent,
    discardDraft,
    deleteAgent,
    moveAgent,
    projects,
    runDraftTest,
    role,
    runtimeMode,
    permissions,
    pushToast,
  } = useConsole();
  const agent = allAgents.find((item) => item.id === agentId);
  const [detailLoading, setDetailLoading] = useState(true);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [deployOpen, setDeployOpen] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [rollbackVersion, setRollbackVersion] = useState<number | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const [destructiveAction, setDestructiveAction] = useState<"discard" | "delete" | null>(null);
  const [destructiveBusy, setDestructiveBusy] = useState(false);
  const [destructiveError, setDestructiveError] = useState<string | null>(null);
  const [configDraft, setConfigDraft] = useState<{
    instructions: string;
    model: string;
    tools: string[];
    knowledge: string[];
    memoryBindingId: string;
  } | null>(null);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{
    message: string;
    currentRevision?: number;
    currentConfigHash?: string;
  } | null>(null);
  const saveTimer = useRef<number | null>(null);
  const initializedFor = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setDetailError(null);
    setDetailLoading(true);
    void loadAgentDetail(agentId)
      .then((mapped) => {
        if (cancelled) return;
        initializedFor.current = agentId;
        setConfigDraft({
          instructions: mapped.instructions,
          model: mapped.model,
          tools: [...mapped.tools],
          knowledge: [...mapped.knowledge],
          memoryBindingId: mapped.memoryBindingId ?? "",
        });
        setSaveState("idle");
        setSaveError(null);
        setConflict(null);
      })
      .catch((error) => {
        if (!cancelled) setDetailError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
  }, [agentId, loadAgentDetail]);

  useEffect(() => {
    if (!agent || initializedFor.current === agentId) return;
    initializedFor.current = agentId;
    setConfigDraft({
      instructions: agent.instructions,
      model: agent.model,
      tools: [...agent.tools],
      knowledge: [...agent.knowledge],
      memoryBindingId: agent.memoryBindingId ?? "",
    });
  }, [agent, agentId]);

  useEffect(() => {
    if (saveState !== "saving") return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [saveState]);

  if (!agent) {
    if (detailLoading) {
      return (
        <div className="empty-state" role="status">
          <h3>Loading agent…</h3>
          <p>Fetching agent configuration and versions.</p>
        </div>
      );
    }
    return (
      <div className="empty-state">
        <h3>{detailError ? "Agent unavailable" : "Agent not found"}</h3>
        <p>{detailError ?? "The agent may have been removed or you may not have access to it."}</p>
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
  const canEdit =
    runtimeMode === "fixture" ? role !== "member" : permissions.author && (agent.can?.author ?? true);
  const canDeploy =
    runtimeMode === "fixture" ? canEdit : permissions.deploy && (agent.can?.deploy ?? true);
  const canTest = runtimeMode === "fixture" ? canEdit : permissions.test && (agent.can?.test ?? true);
  const canInvoke = runtimeMode === "fixture" ? canEdit : permissions.invoke && (agent.can?.invoke ?? true);
  const tabs: Array<{ id: AgentTab; label: string; icon: typeof Activity }> = [
    { id: "overview", label: "Overview", icon: Activity },
    { id: "playground", label: "Playground", icon: Play },
    { id: "configure", label: "Configure", icon: Settings2 },
    { id: "activity", label: "Activity", icon: MessageSquare },
    { id: "versions", label: "Versions", icon: History },
  ];

  const applySaveResult = (result: Awaited<ReturnType<typeof saveAgentDraft>>) => {
    if (result.ok) {
      setSaveState("saved");
      setSaveError(null);
      setConflict(null);
      return;
    }
    setSaveState("error");
    setSaveError(result.message);
    if (result.conflict) {
      setConflict({
        message: result.message,
        ...(result.conflict.currentRevision !== undefined
          ? { currentRevision: result.conflict.currentRevision }
          : {}),
        ...(result.conflict.currentConfigHash !== undefined
          ? { currentConfigHash: result.conflict.currentConfigHash }
          : {}),
      });
    }
  };

  const runSave = async (
    merged: NonNullable<typeof configDraft>,
    options?: { revision?: number; expectedConfigHash?: string | null; config?: Record<string, unknown> },
  ) => {
    setSaveState("saving");
    try {
      const result = await saveAgentDraft(agent.id, merged, options);
      applySaveResult(result);
    } catch (error) {
      setSaveState("error");
      setSaveError(errorMessage(error));
    }
  };

  const updateConfig = (next: Partial<NonNullable<typeof configDraft>>) => {
    if (!configDraft || !canEdit) return;
    const merged = { ...configDraft, ...next };
    setConfigDraft(merged);
    setSaveState("saving");
    setSaveError(null);
    setConflict(null);
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      void runSave(merged);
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

  const reloadLatestDraft = async () => {
    setSaveState("saving");
    setSaveError(null);
    try {
      const mapped = await loadAgentDetail(agentId);
      setConfigDraft({
        instructions: mapped.instructions,
        model: mapped.model,
        tools: [...mapped.tools],
        knowledge: [...mapped.knowledge],
        memoryBindingId: mapped.memoryBindingId ?? "",
      });
      setConflict(null);
      setSaveState("idle");
      pushToast("Reloaded the latest saved draft.");
    } catch (error) {
      setSaveState("error");
      setSaveError(errorMessage(error));
    }
  };

  const overwriteWithLocalEdits = async () => {
    if (!configDraft || !conflict) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    await runSave(configDraft, {
      ...(conflict.currentRevision !== undefined ? { revision: conflict.currentRevision } : {}),
      ...(conflict.currentConfigHash !== undefined ? { expectedConfigHash: conflict.currentConfigHash } : {}),
    });
  };

  const saveAdvancedDefinition = async (text: string): Promise<string | null> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return "Definition must be valid JSON.";
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return "Definition must be a JSON object.";
    }
    const config = parsed as Record<string, unknown>;
    const nextFields = mapRawConfigFields(config);
    setConfigDraft(nextFields);
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    const result = await saveAgentDraft(agent.id, nextFields, { config });
    applySaveResult(result);
    if (result.ok) {
      pushToast("Advanced definition saved to draft.");
      return null;
    }
    return result.message;
  };

  const knowledgeOptions =
    runtimeMode === "fixture"
      ? [
          { id: "Growth playbooks", label: "Growth playbooks" },
          { id: "Brand voice", label: "Brand voice" },
          { id: "Support macros", label: "Support macros" },
          { id: "Appointment policy", label: "Appointment policy" },
        ]
      : knowledgeBases.map((kb) => ({ id: kb.id, label: kb.name }));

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
          {agent.liveVersion !== null && runtimeMode === "live" ? (
            <Button
              variant="secondary"
              disabled={!canDeploy}
              title={!canDeploy ? "Deploy access is required to pause or resume Live" : undefined}
              onClick={() => {
                const action = agent.paused ? resumeAgent(agent.id) : pauseAgent(agent.id);
                void action.then((result) => {
                  if (result.ok) {
                    pushToast(agent.paused ? "Live resumed for new sessions." : "Live paused. New dispatches wait until resumed.");
                  } else {
                    pushToast(result.message, "danger");
                  }
                });
              }}
            >
              {agent.paused ? "Resume Live" : "Pause Live"}
            </Button>
          ) : null}
          {hasPendingChanges || agent.liveVersion === null ? (
            <Button
              variant="primary"
              onClick={() => {
                setDeployError(null);
                setDeployOpen(true);
              }}
              disabled={!canDeploy || Boolean(agent.blocker)}
              title={!canDeploy ? "Deploy access is required to deploy changes" : undefined}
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

      {detailError ? (
        <div className="callout callout-warning" style={{ marginBottom: 16 }}>
          <AlertTriangle size={16} />
          <div>
            <strong>Could not refresh agent detail.</strong> {detailError}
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
          onDeploy={() => {
            if (!canDeploy) {
              pushToast("Deploy access is required to deploy changes.", "info");
              return;
            }
            setDeployError(null);
            setDeployOpen(true);
          }}
          onPlayground={() => navigate(`/agents/${agent.id}/playground`)}
          onConfigure={() => navigate(`/agents/${agent.id}/configure`)}
          canEdit={canEdit}
        />
      )}
      {tab === "playground" && (
        <AgentPlayground
          agent={agent}
          canTest={canTest}
          canInvoke={canInvoke}
          runtimeMode={runtimeMode}
          runDraftTest={runDraftTest}
        />
      )}
      {tab === "configure" && configDraft && (
        <>
          {conflict ? (
            <div className="callout callout-warning" role="alert" style={{ marginBottom: 14 }}>
              <AlertTriangle size={16} />
              <div>
                <strong>Draft conflict:</strong> {conflict.message}
                <div className="row wrap" style={{ marginTop: 9 }}>
                  <Button size="sm" variant="secondary" onClick={() => void reloadLatestDraft()}>
                    Reload latest draft
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => void overwriteWithLocalEdits()}>
                    Overwrite with my edits
                  </Button>
                </div>
              </div>
            </div>
          ) : saveState === "error" && saveError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 14 }}>
              <AlertTriangle size={16} />
              <div>
                <strong>Draft not saved.</strong> {saveError}
              </div>
            </div>
          ) : null}
          <AgentConfigure
            agent={agent}
            draft={configDraft}
            saveState={saveState}
            canEdit={canEdit}
            runtimeMode={runtimeMode}
            knowledgeOptions={knowledgeOptions}
            onChange={updateConfig}
            onToggleTool={toggleTool}
            onDiscard={() => {
              setDestructiveError(null);
              setDestructiveAction("discard");
            }}
            onDelete={() => {
              setDestructiveError(null);
              setDestructiveAction("delete");
            }}
            onSaveAdvanced={saveAdvancedDefinition}
            projects={projects}
            onMoveProject={async (projectId) => {
              const result = await moveAgent(agent.id, projectId);
              if (result.ok) {
                pushToast(projectId ? "Agent moved to the selected project group." : "Agent ungrouped.");
                return null;
              }
              return `${result.message}${result.code ? ` (${result.code})` : ""}`;
            }}
          />
        </>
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
          canEdit={canDeploy}
          runtimeMode={runtimeMode}
          onRollback={(version) => {
            if (!canDeploy) {
              pushToast("Deploy access is required to roll back an agent.", "info");
              return;
            }
            setRollbackError(null);
            setRollbackVersion(version);
          }}
        />
      )}

      <DeployDialog
        agent={agent}
        open={deployOpen}
        canDeploy={
          runtimeMode === "fixture" ? canEdit && !agent.blocker : canDeploy && !deploying
        }
        submitting={deploying}
        error={deployError}
        runtimeMode={runtimeMode}
        onClose={() => {
          if (deploying) return;
          setDeployOpen(false);
          setDeployError(null);
        }}
        onConfirm={() => {
          if (!canDeploy || deploying) return;
          setDeploying(true);
          setDeployError(null);
          setDeployOpen(true);
          void deployAgent(agent.id).then((result) => {
            setDeploying(false);
            if (result.ok) {
              setDeployOpen(false);
              pushToast(`${agent.name} Live is now v${result.version}. Previous conversations stay pinned.`);
            } else {
              setDeployError(
                `${result.message}${result.code ? ` (${result.code})` : ""}${result.requestId ? ` · request ${result.requestId}` : ""}`,
              );
            }
          });
        }}
      />

      <Modal
        open={rollbackVersion !== null}
        title={`Roll back Live to v${rollbackVersion ?? ""}?`}
        description="Only this agent's Live version changes. Draft work, other agents and history are preserved."
        onClose={() => {
          if (rollbackBusy) return;
          setRollbackVersion(null);
          setRollbackError(null);
        }}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRollbackVersion(null)} disabled={rollbackBusy}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={rollbackBusy || rollbackVersion === null}
              onClick={() => {
                if (rollbackVersion === null) return;
                setRollbackBusy(true);
                setRollbackError(null);
                void rollbackAgent(agent.id, rollbackVersion).then((result) => {
                  setRollbackBusy(false);
                  if (result.ok) {
                    setRollbackVersion(null);
                    pushToast(`${agent.name} Live is now v${result.version}. Existing conversations stay pinned.`);
                  } else {
                    setRollbackError(
                      `${result.message}${result.code ? ` (${result.code})` : ""}${result.requestId ? ` · request ${result.requestId}` : ""}`,
                    );
                  }
                });
              }}
            >
              {rollbackBusy ? "Rolling back…" : "Roll back Live"}
            </Button>
          </>
        }
      >
        <p className="muted" style={{ fontSize: 13 }}>
          New sessions will use v{rollbackVersion ?? ""} after activation. Existing sessions remain pinned to their
          original deployment.
        </p>
        {rollbackError ? (
          <div className="callout callout-danger" role="alert" style={{ marginTop: 12 }}>
            <AlertTriangle size={16} />
            <div>{rollbackError}</div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={destructiveAction !== null}
        title={destructiveAction === "delete" ? `Delete ${agent.name}?` : `Discard draft for ${agent.name}?`}
        description={
          destructiveAction === "delete"
            ? "This permanently removes this draft-only agent. Agents with deployment history cannot be deleted."
            : "Draft edits are discarded and restored from the current Live version (or the initial version for a never-deployed agent). Live is unchanged."
        }
        onClose={() => {
          if (destructiveBusy) return;
          setDestructiveAction(null);
          setDestructiveError(null);
        }}
        size="sm"
        footer={
          <>
            <Button
              variant="secondary"
              disabled={destructiveBusy}
              onClick={() => {
                setDestructiveAction(null);
                setDestructiveError(null);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={destructiveBusy}
              onClick={() => {
                if (!destructiveAction || destructiveBusy) return;
                const action = destructiveAction;
                setDestructiveBusy(true);
                setDestructiveError(null);
                void (action === "delete" ? deleteAgent(agent.id) : discardDraft(agent.id)).then(async (result) => {
                  setDestructiveBusy(false);
                  if (!result.ok) {
                    setDestructiveError(result.message);
                    return;
                  }
                  setDestructiveAction(null);
                  if (action === "delete") {
                    pushToast(`${agent.name} deleted.`);
                    navigate("/agents");
                    return;
                  }
                  try {
                    const mapped = await loadAgentDetail(agentId);
                    setConfigDraft({
                      instructions: mapped.instructions,
                      model: mapped.model,
                      tools: [...mapped.tools],
                      knowledge: [...mapped.knowledge],
                      memoryBindingId: mapped.memoryBindingId ?? "",
                    });
                  } catch {
                    // Store already refreshed from discard response.
                  }
                  setSaveState("idle");
                  setSaveError(null);
                  setConflict(null);
                  pushToast("Draft discarded. Live is unchanged.");
                });
              }}
            >
              {destructiveBusy
                ? "Working…"
                : destructiveAction === "delete"
                  ? "Delete agent"
                  : "Discard draft"}
            </Button>
          </>
        }
      >
        {destructiveError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{destructiveError}</div>
          </div>
        ) : null}
        <p className="muted" style={{ fontSize: 13 }}>
          {destructiveAction === "delete"
            ? "Only draft-only agents can be deleted. This cannot be undone."
            : `Draft v${agent.draftVersion} will be replaced. Existing sessions and other agents are unaffected.`}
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

function AgentPlayground({
  agent,
  canTest,
  canInvoke,
  runtimeMode,
  runDraftTest,
}: {
  agent: AgentFixture;
  canTest: boolean;
  canInvoke: boolean;
  runtimeMode: "fixture" | "live";
  runDraftTest: (agentId: string, draftId: string | null, content: string) => Promise<{
    output: string;
    status: string;
    runId?: string;
    testRunId?: string;
  }>;
}) {
  const { pushToast } = useConsole();
  const cacheKey = `${agent.id}:${runtimeMode === "fixture" ? "fixture" : "live"}`;
  const defaultMessages: ChatMessage[] =
    runtimeMode === "fixture"
      ? [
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
        ]
      : [];
  const [messages, setMessages] = useState<ChatMessage[]>(() => playgroundCache.get(cacheKey) ?? defaultMessages);
  const loadedKey = useRef(cacheKey);
  useEffect(() => {
    if (loadedKey.current !== cacheKey) {
      loadedKey.current = cacheKey;
      setMessages(playgroundCache.get(cacheKey) ?? defaultMessages);
    }
  }, [cacheKey, runtimeMode]);
  useEffect(() => {
    playgroundCache.set(cacheKey, messages);
  }, [cacheKey, messages]);
  const [input, setInput] = useState("");
  const [running, setRunning] = useState(false);
  const [mode, setMode] = useState<"draft" | "live">("draft");
  const [chatError, setChatError] = useState<string | null>(null);
  const [lastLivePrompt, setLastLivePrompt] = useState<string | null>(null);
  const [memorySubjectType, setMemorySubjectType] = useState("");
  const [memorySubjectId, setMemorySubjectId] = useState("");
  const [memoryTemporary, setMemoryTemporary] = useState(false);
  const [liveSessionActive, setLiveSessionActive] = useState(() => Boolean(playgroundSessions.get(agent.id)));
  const streamRef = useRef<ConsoleStreamHandle | null>(null);
  const activeRunRef = useRef<string | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      streamRef.current?.close();
      streamAbortRef.current?.abort();
    };
  }, []);

  const stopLiveRun = () => {
    const runId = activeRunRef.current;
    streamRef.current?.close();
    streamRef.current = null;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    activeRunRef.current = null;
    setRunning(false);
    if (runId) {
      void apiV1("POST", `/v1/runs/${encodeURIComponent(runId)}/cancel`, {}).catch(() => undefined);
    }
    setMessages((current) =>
      current.map((message) =>
        message.id === `live-${runId}` ? { ...message, trace: `${message.trace ?? "Live stream"} · stopped` } : message,
      ),
    );
  };

  const sendLive = async (text: string) => {
    setChatError(null);
    setLastLivePrompt(text);
    let assistantId = "";
    try {
      let sessionId = playgroundSessions.get(agent.id);
      if (!sessionId) {
        const trimmedType = memorySubjectType.trim();
        const trimmedId = memorySubjectId.trim();
        if ((trimmedType && !trimmedId) || (!trimmedType && trimmedId)) {
          throw new Error("Enter both memory subject type and subject ID, or leave both empty.");
        }
        const session = await apiV1<{ sessionId?: string; id?: string; session?: { sessionId?: string } }>(
          "POST",
          "/v1/sessions",
          {
            agentId: agent.id,
            title: "Playground Live conversation",
            ...(trimmedType && trimmedId
              ? { memorySubject: { type: trimmedType, id: trimmedId } }
              : {}),
            ...(memoryTemporary ? { memoryTemporary: true } : {}),
          },
        );
        sessionId = session.sessionId ?? session.session?.sessionId ?? session.id;
        if (sessionId) {
          playgroundSessions.set(agent.id, sessionId);
          setLiveSessionActive(true);
        }
      }
      if (!sessionId) throw new Error("The server did not return a session ID.");
      const sent = await apiV1<{ runId?: string }>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
        { content: text },
      );
      const runId = sent.runId;
      if (!runId) throw new Error("The server did not return a run ID for this message.");
      activeRunRef.current = runId;
      assistantId = `live-${runId}`;
      setMessages((current) => [
        ...current,
        {
          id: assistantId,
          role: "assistant",
          content: "",
          trace: `Live v${agent.liveVersion ?? "—"} · streaming · run ${runId.slice(0, 8)}`,
        },
      ]);
      const abortController = new AbortController();
      streamAbortRef.current = abortController;
      streamRef.current = openConsoleStream({
        url: `/ui/run-events/stream?runId=${encodeURIComponent(runId)}`,
        signal: abortController.signal,
        maxRetries: 2,
        baseDelayMs: 500,
        onUnauthorized: () => notifyUnauthorized(),
        onEvent: (event) => {
          const frame = (event.parsed ?? {}) as Record<string, unknown>;
          const frameData = frame && typeof frame.data === "object" && frame.data !== null ? (frame.data as Record<string, unknown>) : frame;
          const type = event.event ?? String(frame.type ?? frameData.type ?? "");
          if (frameData.runId && String(frameData.runId) !== runId) return;
          if (type === "text.delta" && typeof frameData.delta === "string") {
            setMessages((current) =>
              current.map((message) =>
                message.id === assistantId ? { ...message, content: message.content + (frameData.delta as string) } : message,
              ),
            );
          } else if (type.startsWith("tool.")) {
            const toolName =
              (typeof frameData.toolName === "string" && frameData.toolName) ||
              (typeof frameData.tool === "string" && frameData.tool) ||
              "tool";
            const toolState = type.split(".")[1] ?? "event";
            setMessages((current) =>
              current.map((message) =>
                message.id === assistantId
                  ? { ...message, trace: `Live v${agent.liveVersion ?? "—"} · ${toolName} ${toolState}` }
                  : message,
              ),
            );
          } else if (type.includes("approval") || type.includes("interaction")) {
            setMessages((current) =>
              current.map((message) =>
                message.id === assistantId
                  ? { ...message, trace: `${message.trace ?? ""} · waiting for human input (open Approvals)` }
                  : message,
              ),
            );
          } else if (type === "run.completed") {
            setRunning(false);
            activeRunRef.current = null;
            setMessages((current) =>
              current.map((message) =>
                message.id === assistantId
                  ? { ...message, trace: `Live v${agent.liveVersion ?? "—"} · completed · run ${runId.slice(0, 8)}` }
                  : message,
              ),
            );
            streamRef.current?.close();
          } else if (type === "run.failed" || type === "run.cancelled") {
            setRunning(false);
            activeRunRef.current = null;
            setChatError(`Live run ${type === "run.failed" ? "failed" : "was cancelled"}.`);
            setMessages((current) =>
              current.map((message) =>
                message.id === assistantId
                  ? { ...message, trace: `Live v${agent.liveVersion ?? "—"} · ${type.replace("run.", "")} · run ${runId.slice(0, 8)}` }
                  : message,
              ),
            );
            streamRef.current?.close();
          }
        },
      });
    } catch (error) {
      setRunning(false);
      setChatError(errorMessage(error));
      pushToast(errorMessage(error), "danger");
      if (assistantId) {
        setMessages((current) => current.filter((message) => message.id !== assistantId));
      }
    }
  };

  const send = async () => {
    const text = input.trim();
    if (!text || running) return;
    if (mode === "live") {
      if (!canInvoke || runtimeMode === "fixture") return;
      const userMessage: ChatMessage = { id: `u${Date.now()}`, role: "user", content: text };
      setMessages((current) => [...current, userMessage]);
      setInput("");
      setChatError(null);
      setRunning(true);
      await sendLive(text);
      return;
    }
    if (!canTest) return;
    const userMessage: ChatMessage = { id: `u${Date.now()}`, role: "user", content: text };
    setMessages((current) => [...current, userMessage]);
    setInput("");
    setChatError(null);
    setRunning(true);
    try {
      if (runtimeMode === "fixture") {
        await new Promise((resolve) => window.setTimeout(resolve, 550));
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
      } else {
        const result = await runDraftTest(agent.id, agent.draftId ?? null, text);
        setMessages((current) => [
          ...current,
          {
            id: `a${Date.now()}`,
            role: "assistant",
            content: result.output,
            trace: `Fixture sandbox · Draft v${agent.draftVersion}${result.runId ? ` · run ${result.runId.slice(0, 8)}` : ""} · ${result.status}`,
          },
        ]);
      }
    } catch (error) {
      setChatError(errorMessage(error));
      pushToast(errorMessage(error), "danger");
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="stack">
      {mode === "live" ? (
        <div className="callout callout-danger">
          <AlertTriangle size={16} />
          <div>
            <strong>Live v{agent.liveVersion} streamed session.</strong> Messages use the real Live deployment and its
            approvals/policies. Writes still require approval; this conversation is pinned to Live v{agent.liveVersion}.
          </div>
        </div>
      ) : (
        <div className="callout callout-warning">
          <ShieldCheck size={16} />
          <div>
            <strong>Playground defaults to Draft v{agent.draftVersion} in safe test mode.</strong> Writes and external
            actions are simulated. Nothing here changes Live traffic.
            {agent.blocker ? ` ${agent.blocker}` : ""}
          </div>
        </div>
      )}

      {!canTest ? (
        <div className="callout callout-info">
          <ShieldCheck size={16} />
          <div>Your role can inspect this Playground but needs test access to run prompts against the draft.</div>
        </div>
      ) : null}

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
              <button
                type="button"
                className={mode === "live" ? "active" : ""}
                onClick={() => setMode("live")}
                disabled={!agent.liveVersion || (runtimeMode === "live" && !canInvoke)}
                title={
                  !agent.liveVersion
                    ? "Deploy this agent before starting a Live conversation"
                    : runtimeMode === "live" && !canInvoke
                      ? "Invoke access is required for Live Playground sessions"
                      : undefined
                }
              >
                Live v{agent.liveVersion ?? "—"}
              </button>
            </div>
            {mode === "live" ? (
              <div className="callout callout-info" style={{ marginTop: 10, padding: 10 }}>
                <div style={{ fontSize: 12.5 }}>
                  {runtimeMode === "live"
                    ? `Live v${agent.liveVersion} uses the real deployment. Switch to Draft for safe simulated tests.`
                    : `You are inspecting Live v${agent.liveVersion}. New edits still target the Draft candidate.`}
                </div>
              </div>
            ) : null}
            {mode === "live" && runtimeMode === "live" ? (
              <div className="muted-box" style={{ marginTop: 10 }}>
                <div className="field-label" style={{ marginBottom: 6 }}>Managed memory session</div>
                <div className="section-grid" style={{ gridTemplateColumns: "1fr 1fr" }}>
                  <Field label="Subject type" optional>
                    <input
                      className="text-input"
                      aria-label="Memory subject type"
                      value={memorySubjectType}
                      onChange={(event) => setMemorySubjectType(event.target.value)}
                      placeholder="customer"
                      disabled={liveSessionActive || running}
                    />
                  </Field>
                  <Field label="Subject ID" optional>
                    <input
                      className="text-input"
                      aria-label="Memory subject ID"
                      value={memorySubjectId}
                      onChange={(event) => setMemorySubjectId(event.target.value)}
                      placeholder="c42"
                      disabled={liveSessionActive || running}
                    />
                  </Field>
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={memoryTemporary}
                    onChange={(event) => setMemoryTemporary(event.target.checked)}
                    disabled={liveSessionActive || running}
                  />
                  <span>Temporary session · no memory reads or writes</span>
                </label>
                {liveSessionActive ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    style={{ marginTop: 8 }}
                    disabled={running}
                    onClick={() => {
                      playgroundSessions.delete(agent.id);
                      setLiveSessionActive(false);
                      setMessages([]);
                    }}
                  >
                    Start new Live conversation
                  </Button>
                ) : null}
                <div className="field-hint" style={{ marginTop: 6 }}>
                  The subject identifies whose permitted memory this Live conversation may recall. Leave both fields
                  empty for agents without managed memory. Temporary sessions perform no memory operations.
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
            {agent.tools.length === 0 ? (
              <p className="muted" style={{ fontSize: 12.5 }}>No tools attached to this draft yet.</p>
            ) : (
              <ul className="plain-list">
                {agent.tools.map((tool) => (
                  <li key={tool} className="row" style={{ fontSize: 12.5 }}>
                    <Wrench size={13} color="var(--muted)" />
                    <span className="mono">{tool}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>

        <section className="chat-panel">
          <div className="chat-head">
            <div>
              <div className="cell-title">Test conversation</div>
              <div className="cell-sub">
                {mode === "live"
                  ? `Live v${agent.liveVersion} · streamed session · pinned to this deployment`
                  : `Draft v${agent.draftVersion} · test session · not visible to customers`}
              </div>
            </div>
            {mode === "live" ? (
              <Badge tone="danger">Live conversation</Badge>
            ) : (
              <Badge tone="accent"><CircleDashed size={11} /> Sandboxed</Badge>
            )}
          </div>
          <div className="chat-log" aria-live="polite">
            {messages.length === 0 && !running ? (
              <div className="muted-box">
                <p className="muted" style={{ fontSize: 12.5 }}>
                  Send a prompt to test Draft v{agent.draftVersion}. Responses run in the server sandbox and never
                  touch Live traffic or real external tools.
                </p>
              </div>
            ) : null}
            {messages.map((message) => (
              <div key={message.id} className={`chat-msg ${message.role}`}>
                <div className="chat-bubble">{message.content}</div>
                {message.content === "" && message.role === "assistant" && running ? (
                  <div className="chat-meta">Streaming response…</div>
                ) : null}
                {message.trace ? (
                  <div className="tool-trace">
                    <Wrench size={13} />
                    <span>{message.trace}</span>
                  </div>
                ) : null}
                <div className="chat-meta">
                  {message.role === "user"
                    ? `You · ${mode === "live" ? "Live conversation" : "test conversation"}`
                    : `${agent.name} · ${mode === "live" ? `Live v${agent.liveVersion}` : `Draft v${agent.draftVersion}`}`}
                </div>
              </div>
            ))}
            {running && !(mode === "live" && messages.some((message) => message.id.startsWith("live-") && message.content === "")) ? (
              <div className="chat-msg">
                <div className="chat-bubble muted">
                  {mode === "live" ? `Streaming Live v${agent.liveVersion}…` : `Running against Draft v${agent.draftVersion}…`}
                </div>
              </div>
            ) : null}
            {chatError ? (
              <div className="callout callout-danger" role="alert">
                <AlertTriangle size={16} />
                <div>
                  <strong>Test run failed.</strong> {chatError}
                </div>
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
            {mode === "live" && lastLivePrompt && !running ? (
              <button
                type="button"
                className="chip-btn"
                onClick={() => {
                  void (async () => {
                    if (!canInvoke) return;
                    setRunning(true);
                    setChatError(null);
                    setMessages((current) => [
                      ...current,
                      { id: `u${Date.now()}`, role: "user", content: lastLivePrompt },
                    ]);
                    await sendLive(lastLivePrompt);
                  })();
                }}
              >
                Retry last message
              </button>
            ) : null}
            {runtimeMode === "fixture" ? (
              <button type="button" className="chip-btn" onClick={() => pushToast("Saved a checkpoint of this test conversation.")}>
                Save checkpoint
              </button>
            ) : null}
          </div>
          <div className="chat-composer">
            <textarea
              aria-label="Test message"
              placeholder={
                mode === "live"
                  ? !canInvoke
                    ? "Invoke access is required for Live conversations"
                    : runtimeMode === "fixture"
                      ? "Switch to Draft for fixture Playground tests"
                      : `Message Live v${agent.liveVersion}…`
                  : !canTest
                    ? "Test access is required to run prompts"
                    : `Test a prompt against Draft v${agent.draftVersion}…`
              }
              value={input}
              disabled={(mode === "live" ? !canInvoke || runtimeMode === "fixture" : !canTest) || running}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
            {running && mode === "live" ? (
              <Button variant="secondary" onClick={stopLiveRun}>
                Stop
              </Button>
            ) : (
              <Button
                variant="primary"
                onClick={() => void send()}
                disabled={
                  !input.trim() ||
                  running ||
                  (mode === "live" ? !canInvoke || runtimeMode === "fixture" : !canTest)
                }
              >
                <Send size={15} /> Send
              </Button>
            )}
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
  runtimeMode,
  knowledgeOptions,
  onChange,
  onToggleTool,
  onDiscard,
  onDelete,
  onSaveAdvanced,
  projects,
  onMoveProject,
}: {
  agent: AgentFixture;
  draft: { instructions: string; model: string; tools: string[]; knowledge: string[]; memoryBindingId: string };
  saveState: "idle" | "saving" | "saved" | "error";
  canEdit: boolean;
  runtimeMode: "fixture" | "live";
  knowledgeOptions: Array<{ id: string; label: string }>;
  onChange: (
    next: Partial<{ instructions: string; model: string; tools: string[]; knowledge: string[]; memoryBindingId: string }>,
  ) => void;
  onToggleTool: (tool: string) => void;
  onDiscard: () => void;
  onDelete: () => void;
  onSaveAdvanced: (text: string) => Promise<string | null>;
  projects: Array<{ id: string; name: string; description: string }>;
  onMoveProject: (projectId: string | null) => Promise<string | null>;
}) {
  const [advancedText, setAdvancedText] = useState(() => JSON.stringify(agent.rawConfig ?? {}, null, 2));
  const [advancedError, setAdvancedError] = useState<string | null>(null);
  const [advancedBusy, setAdvancedBusy] = useState(false);
  const [delegationText, setDelegationText] = useState(() => JSON.stringify({ delegates: agent.rawConfig?.delegates ?? [], handoffs: agent.rawConfig?.handoffs ?? [] }, null, 2));
  const [delegationError, setDelegationError] = useState<string | null>(null);
  const [delegationBusy, setDelegationBusy] = useState(false);
  const [projectChoice, setProjectChoice] = useState(agent.projectId ?? "");
  const [moveError, setMoveError] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const [memoryBindings, setMemoryBindings] = useState<Array<{ id: string; name: string }>>([]);
  const [memoryBindingsError, setMemoryBindingsError] = useState<string | null>(null);
  useEffect(() => {
    setProjectChoice(agent.projectId ?? "");
  }, [agent.projectId]);
  useEffect(() => {
    if (runtimeMode === "fixture") {
      setMemoryBindings([
        { id: "membind_dispatch", name: "Dispatch memory" },
        { id: "membind_support", name: "Support memory (optional)" },
      ]);
      setMemoryBindingsError(null);
      return;
    }
    let cancelled = false;
    void apiV1<{ bindings?: Array<Record<string, unknown>> }>("GET", "/v1/memory/bindings")
      .then((response) => {
        if (cancelled) return;
        setMemoryBindings(
          (response.bindings ?? [])
            .map((entry) => ({
              id: String(entry.id ?? ""),
              name: String(entry.name ?? "Memory binding"),
            }))
            .filter((entry) => entry.id),
        );
        setMemoryBindingsError(null);
      })
      .catch((error) => {
        if (cancelled) return;
        setMemoryBindings([]);
        setMemoryBindingsError(
          error instanceof ApiError && error.status === 403
            ? "Memory bindings are managed by a role with memory:manage permission."
            : errorMessage(error),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [runtimeMode]);
  useEffect(() => {
    setAdvancedText(JSON.stringify(agent.rawConfig ?? {}, null, 2));
    setDelegationText(JSON.stringify({ delegates: agent.rawConfig?.delegates ?? [], handoffs: agent.rawConfig?.handoffs ?? [] }, null, 2));
  }, [agent.rawConfig, agent.draftVersion]);
  const fixtureTools = [
    "crm.search_campaigns",
    "analytics.read",
    "analytics.search_queries",
    "approval.request",
    "content.draft",
    "helpdesk.search",
    "helpdesk.apply_macro",
  ];
  const availableTools =
    runtimeMode === "fixture"
      ? fixtureTools
      : Array.from(new Set([...agent.tools, ...draft.tools]));
  const modelOptions = Array.from(
    new Set(
      [draft.model, agent.model, "openai/gpt-4.1-mini", "openai/gpt-4.1", "anthropic/claude-sonnet", "deterministic"].filter(
        Boolean,
      ),
    ),
  );
  return (
    <div className="stack">
      <div className="row-between">
        <div>
          <h2 className="card-title">Configuration</h2>
          <p className="card-subtitle">Edits autosave to Draft v{agent.draftVersion}. They do not change Live until deployed.</p>
        </div>
        <div className="row wrap">
          {canEdit && (agent.status === "live_with_changes" || agent.liveVersion === null) ? (
            <Button size="sm" variant="secondary" onClick={onDiscard}>
              Discard draft
            </Button>
          ) : null}
          {canEdit && agent.liveVersion === null ? (
            <Button size="sm" variant="danger" onClick={onDelete}>
              Delete agent
            </Button>
          ) : null}
          {saveState === "saving" ? (
            <Badge tone="neutral"><CircleDashed size={11} /> Saving…</Badge>
          ) : saveState === "saved" ? (
            <Badge tone="success"><Check size={11} /> Saved to draft</Badge>
          ) : saveState === "error" ? (
            <Badge tone="danger">Not saved</Badge>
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
          <Field
            label="Instructions"
            hint="The role prompt. Write what the agent should do and what requires approval."
            error={!draft.instructions.trim() ? "Instructions cannot be empty." : undefined}
          >
            <textarea
              className="textarea-input"
              aria-label="Instructions"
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
              {modelOptions.map((model) => (
                <option key={model} value={model}>{model}</option>
              ))}
            </select>
          </Field>
          <Field
            label="Project group"
            optional
            hint="Projects are optional filters. Agents with deployment history cannot be moved; ungrouping is always safe for draft-only agents."
            error={moveError ?? undefined}
          >
            <div className="row wrap">
              <select
                className="select-input"
                style={{ flex: "1 1 180px" }}
                value={projectChoice}
                onChange={(event) => {
                  setProjectChoice(event.target.value);
                  if (moveError) setMoveError(null);
                }}
                disabled={!canEdit || moving}
              >
                <option value="">No project (ungrouped)</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>{project.name}</option>
                ))}
              </select>
              <Button
                size="sm"
                variant="secondary"
                disabled={!canEdit || moving || projectChoice === (agent.projectId ?? "")}
                onClick={() => {
                  setMoving(true);
                  setMoveError(null);
                  void onMoveProject(projectChoice || null)
                    .then((error) => {
                      if (error) setMoveError(error);
                    })
                    .finally(() => setMoving(false));
                }}
              >
                {moving ? "Moving…" : "Move agent"}
              </Button>
            </div>
          </Field>
          <Field
            label="Memory binding"
            optional
            hint={
              memoryBindingsError ??
              "Approved store, category versions and retrieval policy from Memory settings. Leave empty to keep this agent without managed memory."
            }
          >
            <div className="row wrap">
              <select
                className="select-input"
                aria-label="Memory binding"
                style={{ flex: "1 1 220px" }}
                value={draft.memoryBindingId}
                onChange={(event) => onChange({ memoryBindingId: event.target.value })}
                disabled={!canEdit}
              >
                <option value="">No managed memory</option>
                {draft.memoryBindingId && !memoryBindings.some((binding) => binding.id === draft.memoryBindingId) ? (
                  <option value={draft.memoryBindingId}>{draft.memoryBindingId} (current)</option>
                ) : null}
                {memoryBindings.map((binding) => (
                  <option key={binding.id} value={binding.id}>
                    {binding.name}
                  </option>
                ))}
              </select>
            </div>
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
            {availableTools.length === 0 ? (
              <p className="muted" style={{ fontSize: 12.5 }}>No tools are attached to this draft.</p>
            ) : (
              availableTools.map((tool) => (
                <label key={tool} className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={draft.tools.includes(tool)}
                    onChange={() => onToggleTool(tool)}
                    disabled={!canEdit}
                  />
                  <span className="mono">{tool}</span>
                </label>
              ))
            )}
          </section>
          <section className="card card-pad">
            <h3 className="card-title" style={{ marginBottom: 10 }}>Knowledge</h3>
            <p className="card-subtitle" style={{ marginBottom: 8 }}>Collections are searched before the model answers.</p>
            {knowledgeOptions.length === 0 ? (
              <p className="muted" style={{ fontSize: 12.5 }}>
                No knowledge collections in this workspace yet. Create collections under Knowledge first.
              </p>
            ) : (
              knowledgeOptions.map((collection) => (
                <label key={collection.id} className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={draft.knowledge.includes(collection.id)}
                    onChange={() => {
                      if (!canEdit) return;
                      onChange({
                        knowledge: draft.knowledge.includes(collection.id)
                          ? draft.knowledge.filter((item) => item !== collection.id)
                          : [...draft.knowledge, collection.id],
                      });
                    }}
                    disabled={!canEdit}
                  />
                  <span>{collection.label}</span>
                </label>
              ))
            )}
          </section>
        </div>
      </div>
      <details className="muted-box">
        <summary style={{ cursor: "pointer", fontWeight: 600, fontSize: 13 }}>
          Advanced definition (JSON)
        </summary>
        <p className="field-hint" style={{ margin: "8px 0" }}>
          Edit the full agent definition. Unsupported fields are preserved on round-trip; saving still targets the Draft
          and never changes Live until deployed.
        </p>
        <textarea
          className="textarea-input"
          aria-label="Advanced agent definition JSON"
          style={{ fontFamily: "var(--font-mono)", fontSize: 12, minHeight: 220 }}
          value={advancedText}
          onChange={(event) => {
            setAdvancedText(event.target.value);
            if (advancedError) setAdvancedError(null);
          }}
          disabled={!canEdit || advancedBusy}
          spellCheck={false}
        />
        {advancedError ? (
          <div className="callout callout-danger" role="alert" style={{ marginTop: 8 }}>
            <AlertTriangle size={16} />
            <div>{advancedError}</div>
          </div>
        ) : null}
        <div className="row wrap" style={{ marginTop: 10 }}>
          <Button
            size="sm"
            variant="secondary"
            disabled={!canEdit || advancedBusy}
            onClick={() => {
              setAdvancedBusy(true);
              setAdvancedError(null);
              void onSaveAdvanced(advancedText)
                .then((error) => {
                  if (error) setAdvancedError(error);
                })
                .finally(() => setAdvancedBusy(false));
            }}
          >
            {advancedBusy ? "Saving…" : "Save advanced definition"}
          </Button>
        </div>
      </details>
      <details className="muted-box">
        <summary style={{ cursor: "pointer", fontWeight: 600, fontSize: 13 }}>
          Delegation (delegates &amp; handoffs)
        </summary>
        <p className="field-hint" style={{ margin: "8px 0" }}>
          Delegates are subagent targets this agent may call; handoffs declare transfer targets. Saving updates the Draft
          only (revision-checked) and preserves all other configuration fields.
        </p>
        <textarea
          className="textarea-input"
          aria-label="Delegation JSON"
          style={{ fontFamily: "var(--font-mono)", fontSize: 12, minHeight: 150 }}
          value={delegationText}
          onChange={(event) => {
            setDelegationText(event.target.value);
            if (delegationError) setDelegationError(null);
          }}
          disabled={!canEdit || delegationBusy}
          spellCheck={false}
        />
        {delegationError ? (
          <div className="callout callout-danger" role="alert" style={{ marginTop: 8 }}>
            <AlertTriangle size={16} />
            <div>{delegationError}</div>
          </div>
        ) : null}
        <div className="row wrap" style={{ marginTop: 10 }}>
          <Button
            size="sm"
            variant="secondary"
            disabled={!canEdit || delegationBusy}
            onClick={() => {
              let parsed: unknown;
              try {
                parsed = JSON.parse(delegationText);
              } catch {
                setDelegationError("Delegation JSON must be valid JSON.");
                return;
              }
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                setDelegationError("Delegation JSON must be an object with delegates and/or handoffs arrays.");
                return;
              }
              const object = parsed as Record<string, unknown>;
              if (object.delegates !== undefined && !Array.isArray(object.delegates)) {
                setDelegationError("delegates must be an array.");
                return;
              }
              if (object.handoffs !== undefined && !Array.isArray(object.handoffs)) {
                setDelegationError("handoffs must be an array.");
                return;
              }
              const nextConfig: Record<string, unknown> = { ...(agent.rawConfig ?? {}) };
              if (Array.isArray(object.delegates)) nextConfig.delegates = object.delegates;
              else delete nextConfig.delegates;
              if (Array.isArray(object.handoffs)) nextConfig.handoffs = object.handoffs;
              else delete nextConfig.handoffs;
              setDelegationBusy(true);
              setDelegationError(null);
              void onSaveAdvanced(JSON.stringify(nextConfig, null, 2))
                .then((error) => {
                  if (error) setDelegationError(error);
                })
                .finally(() => setDelegationBusy(false));
            }}
          >
            {delegationBusy ? "Saving…" : "Save delegation"}
          </Button>
        </div>
      </details>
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
  runtimeMode,
  onRollback,
}: {
  agent: AgentFixture;
  canEdit: boolean;
  runtimeMode: "fixture" | "live";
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
            {agent.versions.length === 0 ? (
              <tr>
                <td colSpan={6}>
                  <span className="muted" style={{ fontSize: 12.5 }}>No versions recorded for this agent yet.</span>
                </td>
              </tr>
            ) : null}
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
                  {version.status !== "live" &&
                  (runtimeMode === "fixture" || version.status === "superseded") &&
                  agent.liveVersion !== null ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!canEdit}
                      title={!canEdit ? "Deploy access is required to roll back" : undefined}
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
  submitting,
  error,
  runtimeMode,
  onClose,
  onConfirm,
}: {
  agent: AgentFixture;
  open: boolean;
  canDeploy: boolean;
  submitting: boolean;
  error: string | null;
  runtimeMode: "fixture" | "live";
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
          <Button variant="secondary" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button variant="primary" onClick={onConfirm} disabled={!canDeploy || submitting}>
            <UploadCloud size={15} />{" "}
            {submitting ? "Deploying…" : isDraftOnly ? "Publish Live v1" : `Deploy v${agent.draftVersion}`}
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
      {error ? (
        <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
          <AlertTriangle size={16} />
          <div>
            <strong>Deploy rejected. Live is unchanged.</strong> {error}
          </div>
        </div>
      ) : null}
      <div className="section-grid" style={{ marginBottom: 12 }}>
        <div className="muted-box">
          <div className="field-label">Candidate</div>
          <div style={{ marginTop: 6, fontWeight: 650 }}>
            Draft v{agent.draftVersion} → {isDraftOnly ? "Live v1" : `Live v${agent.draftVersion}`}
          </div>
          <div className="cell-sub">Model: {agent.model}</div>
        </div>
        <div className="muted-box">
          <div className="field-label">Evaluation evidence</div>
          <div style={{ marginTop: 6 }}>
            {runtimeMode === "fixture" ? (
              <Badge tone="success"><CheckCircle2 size={12} /> 6 / 6 smoke tests passed</Badge>
            ) : agent.lastTestRun ? (
              <Badge tone={agent.lastTestRun.status === "completed" ? "success" : "warning"}>
                <CheckCircle2 size={12} /> Last draft test: {agent.lastTestRun.status}
              </Badge>
            ) : (
              <Badge tone="neutral">No draft test recorded yet</Badge>
            )}
          </div>
          <div className="cell-sub">
            {runtimeMode === "fixture"
              ? "Reviewed 12 min ago · deterministic suite"
              : agent.testStale
                ? "Draft changed since the last test · server rechecks gates at deploy"
                : "Server re-validates preflight, MCP and release gates at deploy"}
          </div>
        </div>
      </div>
      <div style={{ marginBottom: 12 }}>
        <div className="field-label" style={{ marginBottom: 7 }}>What changes</div>
        <ul className="diff-list">
          {changes.length > 0 ? (
            changes.map((change) => <li key={change} className="changed">{change}</li>)
          ) : (
            <li className="changed">
              {isDraftOnly ? "Initial draft published as the first Live version" : `Draft v${agent.draftVersion} becomes Live`}
            </li>
          )}
          <li className="added">Tools: {agent.tools.length} attached · permissions unchanged</li>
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

function mapRawConfigFields(config: Record<string, unknown>): {
  instructions: string;
  model: string;
  tools: string[];
  knowledge: string[];
  memoryBindingId: string;
} {
  const modelValue = config.model;
  const model =
    typeof modelValue === "string"
      ? modelValue
      : modelValue && typeof modelValue === "object" && typeof (modelValue as Record<string, unknown>).model === "string"
        ? String((modelValue as Record<string, unknown>).model)
        : "";
  const toolsRaw = Array.isArray(config.toolIds) ? config.toolIds : Array.isArray(config.tools) ? config.tools : [];
  const tools = toolsRaw
    .map((entry) => {
      if (typeof entry === "string") return entry;
      if (entry && typeof entry === "object") {
        const object = entry as Record<string, unknown>;
        return typeof object.name === "string" ? object.name : typeof object.id === "string" ? object.id : "";
      }
      return "";
    })
    .filter(Boolean);
  const knowledge = Array.isArray(config.knowledgeBaseIds)
    ? config.knowledgeBaseIds.filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    instructions: typeof config.instructions === "string" ? config.instructions : "",
    model,
    tools,
    knowledge,
    memoryBindingId: typeof config.memoryBindingId === "string" ? config.memoryBindingId : "",
  };
}

export function agentStatusTone(agent: AgentFixture) {
  return statusTone(agent.status);
}
