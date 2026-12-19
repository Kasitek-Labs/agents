/// <reference types="vite/client" />
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  agents as initialAgents,
  apiKeys as initialApiKeys,
  applications as initialApplications,
  approvals as initialApprovals,
  deliveries as initialDeliveries,
  largeAgents,
  members as initialMembers,
  projects as initialProjects,
  runs as initialRuns,
  webhookEndpoints as initialWebhooks,
  type AgentFixture,
  type AgentStatus,
  type ApiKeyFixture,
  type ApplicationFixture,
  type ApprovalFixture,
  type DeliveryFixture,
  type MemberFixture,
  type ProjectFixture,
  type RunFixture,
  type WebhookEndpointFixture,
} from "../data/fixtures";
import {
  ApiError,
  apiV1,
  errorMessage,
  setCsrfToken,
  setUnauthorizedHandler,
  uiEndpoint,
} from "./api";

export type FixtureMode = "populated" | "empty" | "large";
export type ViewRole = "owner" | "member";
export type ThemeMode = "light" | "dark";
export type RuntimeMode = "fixture" | "live";
export type ConnectionState = "loading" | "authenticated" | "unauthenticated" | "offline";

const FIXTURE_BUILD = import.meta.env.VITE_CONSOLE_FIXTURES === "1";

export interface SessionInfo {
  authenticated: true;
  tenantId: string;
  principalId: string;
  role: "admin" | "user";
  grants: string[];
  hasPasswordAccount: boolean;
  email?: string;
  displayName?: string;
  csrfToken: string;
  expiresAt: string;
}

export interface AuthConfig {
  registrationMode: string;
  registrationOpen: boolean;
  setupRequired: boolean;
  bootstrapAvailable?: boolean;
  passwordResetEnabled: boolean;
}

export interface ConsolePermissions {
  author: boolean;
  test: boolean;
  deploy: boolean;
  invoke: boolean;
  manageWorkspace: boolean;
  approve: boolean;
}

export interface SaveDraftInput {
  instructions: string;
  model: string;
  tools: string[];
  knowledge: string[];
  memoryBindingId?: string | null;
}

export type SaveDraftResult =
  | { ok: true; revision: number; configHash: string | null }
  | {
      ok: false;
      code: string;
      message: string;
      requestId?: string;
      conflict?: { currentRevision?: number; currentConfigHash?: string };
    };

export type DeployResult =
  | { ok: true; version: number }
  | {
      ok: false;
      code: string;
      message: string;
      requestId?: string;
      details?: Record<string, unknown>;
    };

export type RollbackResult =
  | { ok: true; version: number }
  | { ok: false; code: string; message: string; requestId?: string };

export type ActionResult =
  | { ok: true }
  | { ok: false; code?: string; message: string; requestId?: string };

export interface PlaygroundRunResult {
  output: string;
  status: string;
  runId?: string;
  testRunId?: string;
}

export interface KnowledgeBaseView {
  id: string;
  name: string;
  documents: number;
  status: "Ready" | "Indexing";
  updatedAt: string;
}

interface ToastState {
  id: number;
  message: string;
  tone?: "success" | "info" | "danger";
}

interface ConsoleStore {
  runtimeMode: RuntimeMode;
  connectionState: ConnectionState;
  authConfig: AuthConfig | null;
  session: SessionInfo | null;
  authNotice: string;
  dataLoading: boolean;
  loadError: string | null;
  permissions: ConsolePermissions;
  isAdmin: boolean;
  bootstrap: () => Promise<void>;
  refresh: () => Promise<void>;
  login: (input: { email: string; password: string }) => Promise<void>;
  loginWithApiKey: (apiKey: string) => Promise<void>;
  register: (input: { email: string; password: string; name?: string; inviteToken?: string }) => Promise<void>;
  logout: () => Promise<void>;
  changePassword: (input: { currentPassword: string; newPassword: string }) => Promise<{
    revokedSessions: number;
    revokedLoginKeys: number;
  }>;
  requestPasswordReset: (input: { email: string }) => Promise<{ sent: boolean; debugResetUrl?: string }>;
  resetPassword: (input: { token: string; newPassword: string }) => Promise<void>;
  inviteTokenFromUrl: string;
  inviteEmailFromUrl: string;
  fixtureMode: FixtureMode;
  setFixtureMode: (mode: FixtureMode) => void;
  role: ViewRole;
  setRole: (role: ViewRole) => void;
  theme: ThemeMode;
  setTheme: (theme: ThemeMode) => void;
  toast: ToastState | null;
  pushToast: (message: string, tone?: ToastState["tone"]) => void;
  dismissToast: () => void;
  route: string;
  navigate: (path: string) => void;
  agents: AgentFixture[];
  allAgents: AgentFixture[];
  applications: ApplicationFixture[];
  allApplications: ApplicationFixture[];
  approvals: ApprovalFixture[];
  allApprovals: ApprovalFixture[];
  runs: RunFixture[];
  apiKeys: ApiKeyFixture[];
  webhooks: WebhookEndpointFixture[];
  webhookEventTypes: string[];
  deliveries: DeliveryFixture[];
  projects: ProjectFixture[];
  members: MemberFixture[];
  knowledgeBases: KnowledgeBaseView[];
  updateAgent: (id: string, patch: Partial<AgentFixture>) => void;
  loadAgentDetail: (id: string) => Promise<AgentFixture>;
  saveAgentDraft: (
    agentId: string,
    draft: SaveDraftInput,
    options?: { revision?: number; expectedConfigHash?: string | null; config?: Record<string, unknown> },
  ) => Promise<SaveDraftResult>;
  deployAgent: (id: string) => Promise<DeployResult>;
  rollbackAgent: (id: string, version: number) => Promise<RollbackResult>;
  pauseAgent: (id: string) => Promise<ActionResult>;
  resumeAgent: (id: string) => Promise<ActionResult>;
  discardDraft: (id: string) => Promise<ActionResult>;
  deleteAgent: (id: string) => Promise<ActionResult>;
  moveAgent: (id: string, projectId: string | null) => Promise<ActionResult>;
  createAgent: (input: { name: string; project: string | null; instructions: string; model: string }) => Promise<AgentFixture>;
  runDraftTest: (agentId: string, draftId: string | null, content: string) => Promise<PlaygroundRunResult>;
  decideApproval: (id: string, decision: "approved" | "rejected", response?: Record<string, unknown>) => Promise<ActionResult>;
  reconnectApplication: (id: string) => Promise<ActionResult>;
  connectApplication: (input: {
    name: string;
    description: string;
    auth: string;
    kind: ApplicationFixture["kind"];
    permissions: string[];
  }) => Promise<ApplicationFixture>;
  addApiKey: (input: { label: string; grants: string[]; projectId?: string | null }) => Promise<{ key: ApiKeyFixture; secret: string }>;
  revokeApiKey: (id: string) => Promise<ActionResult>;
  addWebhook: (input: { name: string; url: string; events: string[] }) => Promise<{
    endpoint: WebhookEndpointFixture;
    signingSecret: string;
  }>;
  toggleWebhookStatus: (id: string) => Promise<ActionResult>;
  replayDelivery: (id: string, options?: { now?: string }) => Promise<ActionResult>;
}

const ConsoleContext = createContext<ConsoleStore | null>(null);

const CONSOLE_BASE = "/ui";

function legacyRouteFromQuery(): string | null {
  const params = new URLSearchParams(window.location.search);
  if ([...params.keys()].length === 0) return null;
  const agent = params.get("agent");
  if (agent) return `/agents/${encodeURIComponent(agent)}/overview`;
  if (params.get("session") || params.get("conversation")) return "/activity";
  const view = params.get("view");
  if (!view) return null;
  if (view === "evaluations") return "/evaluations";
  if (view === "workflows") return params.get("runId") ? `/activity/${encodeURIComponent(params.get("runId")!)}` : "/workflows";
  if (view === "inboxes") return "/approvals";
  if (view === "applications") {
    const application = params.get("application");
    return application ? `/applications/${encodeURIComponent(application)}` : "/applications";
  }
  if (view === "operations") {
    const query = new URLSearchParams();
    for (const key of ["opsOperation", "opsType", "opsQ"]) {
      const value = params.get(key);
      if (value) query.set(key, value);
    }
    return `/operations${query.size ? `?${query}` : ""}`;
  }
  if (view === "developers") return "/developers/quickstart";
  if (view === "settings") {
    const tab = params.get("tab") ?? "account";
    if (tab === "provider" || tab === "web-search") return "/settings/providers";
    if (tab === "api-keys") return "/developers/api-keys";
    if (tab === "team") return "/settings/team";
    if (tab === "governance") return "/settings/governance";
    if (tab === "system" || tab === "advanced") return "/settings/system";
    if (tab === "tools" || tab === "connections") return "/applications";
    if (tab === "knowledge") return "/knowledge";
    return "/settings/account";
  }
  return null;
}

function readRoute(): string {
  if (window.location.hash.startsWith("#/")) return window.location.hash.slice(1);
  const legacy = legacyRouteFromQuery();
  if (legacy) return legacy;
  const pathname = window.location.pathname.replace(/\/+$/, "");
  if (pathname === CONSOLE_BASE || pathname === "" || pathname === "/") return "/agents";
  if (pathname.startsWith(`${CONSOLE_BASE}/`)) return pathname.slice(CONSOLE_BASE.length);
  return "/agents";
}

function formatRelative(iso: string | null | undefined): string {
  if (!iso) return "Just now";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Just now";
  const diff = Date.now() - date.getTime();
  if (diff < 45_000) return "Just now";
  if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))} min ago`;
  if (diff < 86_400_000) return `${Math.max(1, Math.round(diff / 3_600_000))} hr ago`;
  if (diff < 7 * 86_400_000) return `${Math.max(1, Math.round(diff / 86_400_000))} days ago`;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function mapAgentConfig(config: Record<string, unknown>): {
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
      : typeof asObject(modelValue).model === "string"
        ? String(asObject(modelValue).model)
        : "";
  const toolsRaw = Array.isArray(config.toolIds)
    ? config.toolIds
    : Array.isArray(config.tools)
      ? config.tools
      : [];
  const tools = toolsRaw
    .map((entry) => {
      if (typeof entry === "string") return entry;
      const object = asObject(entry);
      return typeof object.name === "string" ? object.name : typeof object.id === "string" ? object.id : "";
    })
    .filter(Boolean);
  const knowledgeRaw = Array.isArray(config.knowledgeBaseIds) ? config.knowledgeBaseIds : [];
  const knowledge = knowledgeRaw.filter((entry): entry is string => typeof entry === "string");
  return {
    instructions: typeof config.instructions === "string" ? config.instructions : "",
    model,
    tools,
    knowledge,
    memoryBindingId: typeof config.memoryBindingId === "string" ? config.memoryBindingId : "",
  };
}

function mapWorkspaceAgent(raw: Record<string, unknown>, detail?: Record<string, unknown>): AgentFixture {
  const agent = detail && "agent" in detail ? asObject(detail.agent) : raw;
  const draft = detail?.draft !== undefined ? detail.draft : agent.draft;
  const draftObject = asObject(draft);
  const live = detail?.live !== undefined ? detail.live : agent.live;
  const liveObject = asObject(live);
  const rawConfig = asObject(draftObject.config);
  const config = mapAgentConfig(rawConfig);
  const changeStatus = String(agent.changeStatus ?? "draft_only");
  const paused = Boolean(agent.paused ?? liveObject.paused);
  const status: AgentStatus =
    paused
      ? "paused"
      : changeStatus === "draft_only"
        ? "draft"
        : changeStatus === "pending_changes"
          ? "live_with_changes"
          : "live";
  const liveVersion =
    typeof agent.liveVersion === "number"
      ? agent.liveVersion
      : typeof liveObject.version === "number"
        ? liveObject.version
        : null;
  const draftRevision =
    typeof draftObject.revision === "number"
      ? draftObject.revision
      : typeof agent.draftRevision === "number"
        ? agent.draftRevision
        : 1;
  const versionsRaw = Array.isArray(detail?.versions)
    ? detail.versions
    : Array.isArray(agent.versions)
      ? agent.versions
      : [];
  const versions = versionsRaw.map((entry) => {
    const version = asObject(entry);
    const number = Number(version.version ?? 0);
    const currentlyLive = Boolean(version.currentlyLive) || (status !== "draft" && number === liveVersion);
    return {
      version: number,
      status: currentlyLive ? ("live" as const) : version.activated ? ("superseded" as const) : ("candidate" as const),
      createdAt: formatDateTime(typeof version.createdAt === "string" ? version.createdAt : null),
      createdBy: "Workspace",
      summary: currentlyLive ? "Currently Live" : version.activated ? "Previously Live" : "Published candidate",
      evidence: currentlyLive ? "Live" : version.published ? "Published" : "Not deployed",
    };
  });
  const versionIds: Record<number, string> = {};
  for (const entry of versionsRaw) {
    const version = asObject(entry);
    if (typeof version.version === "number" && typeof version.id === "string") {
      versionIds[version.version] = version.id;
    }
  }
  const projectObject = asObject(agent.project);
  const createdBy = asObject(agent.createdBy);
  const integration = typeof createdBy.integration === "string" ? createdBy.integration : "";
  const source: AgentFixture["source"] =
    integration.toLowerCase().includes("growth")
      ? "Growth"
      : integration && integration !== "seed"
        ? "API"
        : "Console";
  const pendingChanges =
    status === "live_with_changes"
      ? ["Draft changes pending"]
      : status === "draft"
        ? ["Draft created"]
        : [];
  const lastTestRaw = asObject(draftObject.lastTestRun);
  return {
    id: String(agent.id ?? raw.id ?? ""),
    name: String(agent.name ?? "Untitled agent"),
    project: typeof projectObject.name === "string" ? projectObject.name : typeof agent.project === "string" ? agent.project : null,
    projectId: typeof agent.projectId === "string" ? agent.projectId : typeof projectObject.id === "string" ? projectObject.id : null,
    source,
    status,
    liveVersion,
    draftVersion: draftRevision,
    draftChanges: pendingChanges,
    updatedAt: formatRelative(typeof agent.updatedAt === "string" ? agent.updatedAt : null),
    model: config.model || "—",
    instructions: config.instructions,
    tools: config.tools,
    knowledge: config.knowledge,
    capabilities: config.tools.slice(0, 3),
    liveDeployedAt: typeof liveObject.updatedAt === "string" ? formatDateTime(liveObject.updatedAt) : null,
    versions,
    ...(agent.blocker ? { blocker: String(agent.blocker) } : {}),
    ...(status === "draft"
      ? {}
      : {
          lastRun: {
            status: status === "paused" ? "Paused" : "Live version healthy",
            at: formatRelative(typeof agent.updatedAt === "string" ? agent.updatedAt : null),
            duration: "—",
          },
        }),
    draftId: typeof draftObject.id === "string" ? draftObject.id : null,
    draftRevision,
    configHash: typeof draftObject.configHash === "string" ? draftObject.configHash : typeof agent.configHash === "string" ? agent.configHash : null,
    versionIds,
    pointerRevision: typeof agent.pointerRevision === "number" ? agent.pointerRevision : 0,
    paused,
    can: asObject(agent.can) as AgentFixture["can"],
    rawConfig,
    memoryBindingId: config.memoryBindingId,
    history: Array.isArray(detail?.history) ? (detail.history as Array<Record<string, unknown>>) : [],
    staleBase: Boolean(draftObject.staleBase),
    testStale: Boolean(draftObject.testStale),
    lastTestRun:
      typeof lastTestRaw.id === "string"
        ? {
            id: lastTestRaw.id,
            status: String(lastTestRaw.status ?? "completed"),
            ...(typeof lastTestRaw.output === "string" ? { output: lastTestRaw.output } : {}),
            ...(typeof lastTestRaw.createdAt === "string" ? { createdAt: lastTestRaw.createdAt } : {}),
          }
        : null,
  };
}

function mapProject(raw: Record<string, unknown>): ProjectFixture {
  return {
    id: String(raw.id ?? ""),
    name: String(raw.name ?? "Project"),
    description: typeof raw.description === "string" ? raw.description : "",
  };
}

function mapApplication(raw: Record<string, unknown>): ApplicationFixture {
  const statusRaw = String(raw.credentialStatus ?? raw.status ?? raw.health ?? "needs_setup").toLowerCase();
  const credentialStatus: ApplicationFixture["credentialStatus"] =
    statusRaw === "connected" || statusRaw === "active" || statusRaw === "healthy" || statusRaw === "ready" || statusRaw === "available"
      ? "connected"
      : statusRaw === "expired" || statusRaw === "needs_auth" || statusRaw === "invalid"
        ? "expired"
        : "needs_setup";
  const permissionsRaw = Array.isArray(raw.permissions) ? raw.permissions : Array.isArray(raw.scopes) ? raw.scopes : [];
  const permissions = permissionsRaw
    .map((entry) => (typeof entry === "string" ? entry : String(asObject(entry).name ?? asObject(entry).id ?? "")))
    .filter(Boolean);
  const usedByRaw = Array.isArray(raw.usedBy) ? raw.usedBy : [];
  const usedBy = usedByRaw.map((entry) => String(entry));
  const kindRaw = String(raw.kind ?? "Productivity").toLowerCase();
  const kind: ApplicationFixture["kind"] = kindRaw.includes("field")
    ? "Field service"
    : kindRaw.includes("crm")
      ? "CRM"
      : "Productivity";
  return {
    id: String(raw.id ?? raw.applicationId ?? ""),
    name: String(raw.name ?? raw.displayName ?? "Application"),
    description: String(raw.description ?? raw.summary ?? "Connected workspace resource."),
    auth: String(raw.auth ?? raw.authType ?? (raw.connectionId ? "Managed connection" : "Managed credential")),
    credentialStatus,
    lastChecked: formatRelative(typeof raw.updatedAt === "string" ? raw.updatedAt : typeof raw.lastCheckedAt === "string" ? raw.lastCheckedAt : null),
    permissions: permissions.length > 0 ? permissions : ["Workspace default permissions"],
    usedBy,
    kind,
    connectionId: typeof raw.id === "string" ? raw.id : null,
  };
}

function mapApiKey(raw: Record<string, unknown>): ApiKeyFixture {
  const hash = String(raw.key_hash ?? raw.hash ?? raw.id ?? "");
  const grants = Array.isArray(raw.grants) ? raw.grants.filter((entry): entry is string => typeof entry === "string") : [];
  return {
    id: hash,
    hash,
    label: String(raw.label ?? "api-key"),
    prefix: `key_${hash.slice(0, 8)}…`,
    scope: grants.length > 0 ? grants.join(", ") : "Workspace default",
    created: formatRelative(typeof raw.created_at === "string" ? raw.created_at : null),
    lastUsed: raw.last_used_at ? formatRelative(String(raw.last_used_at)) : "Never",
    grants,
    projectId: typeof raw.project_id === "string" ? raw.project_id : null,
  };
}

function mapWebhookEndpoint(raw: Record<string, unknown>): WebhookEndpointFixture {
  const filters = Array.isArray(raw.eventFilters)
    ? raw.eventFilters.filter((entry): entry is string => typeof entry === "string")
    : [];
  const keyId = typeof raw.activeKeyId === "string" ? raw.activeKeyId : "";
  return {
    id: String(raw.id ?? ""),
    name: String(raw.name ?? "Webhook endpoint"),
    url: String(raw.url ?? ""),
    events: filters,
    status: String(raw.status ?? "active") === "active" ? "active" : "paused",
    signingKey: keyId ? `whsec_••••••••••${keyId.slice(-4)}` : "whsec_••••••••",
    createdAt: formatRelative(typeof raw.createdAt === "string" ? raw.createdAt : null),
    activeKeyId: keyId || undefined,
  };
}

function mapDelivery(raw: Record<string, unknown>): DeliveryFixture {
  const statusRaw = String(raw.status ?? "failed").toLowerCase();
  const replayCount = Number(raw.replayCount ?? 0);
  const status: DeliveryFixture["status"] =
    replayCount > 0 ? "replayed" : statusRaw === "delivered" ? "delivered" : "failed";
  const lastError = typeof raw.lastError === "string" ? raw.lastError : raw.lastStatusCode ? `HTTP ${raw.lastStatusCode}` : null;
  return {
    id: String(raw.id ?? ""),
    endpointId: String(raw.endpointId ?? ""),
    event: `${String(raw.eventType ?? "event")} · ${String(raw.eventId ?? "").slice(0, 12)}`,
    status,
    attempts: Number(raw.attempts ?? 0),
    at: formatRelative(typeof raw.lastAttemptAt === "string" ? raw.lastAttemptAt : typeof raw.createdAt === "string" ? raw.createdAt : null),
    detail: lastError ?? String(raw.status ?? "Delivered"),
    lastError,
    replayCount,
    eventId: typeof raw.eventId === "string" ? raw.eventId : undefined,
    eventType: typeof raw.eventType === "string" ? raw.eventType : undefined,
    eventPayload: raw.eventPayload,
  };
}

function mapApproval(raw: Record<string, unknown>): ApprovalFixture {
  const statusRaw = String(raw.status ?? "pending");
  const status: ApprovalFixture["status"] =
    statusRaw === "pending"
      ? "pending"
      : statusRaw === "approved"
        ? "approved"
        : statusRaw === "rejected" || statusRaw === "denied"
          ? "rejected"
          : "pending";
  return {
    id: String(raw.id ?? ""),
    kind: "workflow",
    title:
      typeof raw.actionSummary === "string" && raw.actionSummary
        ? raw.actionSummary
        : `Approve ${String(raw.operation ?? "workflow step")}`,
    agentId: "",
    agentName: raw.workflowId ? `Workflow ${String(raw.workflowId).slice(0, 8)}` : "Workflow",
    requester: String(raw.requestedByPrincipalId ?? "Workflow"),
    requestedAt: formatRelative(typeof raw.createdAt === "string" ? raw.createdAt : null),
    summary: raw.confidentialWithheld
      ? "Confidential action details are withheld for your role."
      : typeof raw.actionSummary === "string" && raw.actionSummary
        ? raw.actionSummary
        : `Requested operation: ${String(raw.operation ?? "step")}`,
    impact: `Run ${String(raw.runId ?? "").slice(0, 8)} · step ${String(raw.stepId ?? "approval")}${raw.selfApprovalBlocked ? " · self-approval is blocked" : ""}`,
    status,
    digest: typeof raw.actionDigest === "string" ? raw.actionDigest : undefined,
    eligible: typeof raw.eligible === "boolean" ? raw.eligible : undefined,
    selfApprovalBlocked: Boolean(raw.selfApprovalBlocked),
  };
}

function mapInteraction(raw: Record<string, unknown>): ApprovalFixture {
  const schema = asObject(raw.schemaSnapshot);
  const fields = Array.isArray(schema.fields)
    ? schema.fields.map((entry) => {
        const field = asObject(entry);
        return {
          name: String(field.name ?? ""),
          ...(typeof field.type === "string" ? { type: field.type } : {}),
          ...(field.required === true ? { required: true } : {}),
          ...(Array.isArray(field.options)
            ? { options: field.options.filter((option): option is string => typeof option === "string") }
            : {}),
        };
      })
    : [];
  return {
    id: String(raw.id ?? ""),
    kind: "interaction",
    title: String(raw.prompt ?? "Human input requested"),
    agentId: "",
    agentName: raw.sessionId ? `Session ${String(raw.sessionId).slice(0, 8)}` : "Agent",
    requester: String(raw.createdByPrincipalId ?? "Application"),
    requestedAt: formatRelative(typeof raw.createdAt === "string" ? raw.createdAt : null),
    summary: String(raw.prompt ?? "The run is waiting for a human response."),
    impact: `Deadline ${formatRelative(typeof raw.deadlineAt === "string" ? raw.deadlineAt : null)} · responding commits once.`,
    status: "pending",
    interactionRevision: Number(raw.revision ?? 1),
    fields,
  };
}

function mapActivityRuns(events: Array<Record<string, unknown>>, agents: AgentFixture[]): RunFixture[] {
  const grouped = new Map<string, Array<Record<string, unknown>>>();
  for (const event of events) {
    const runId = typeof event.runId === "string" ? event.runId : "";
    if (!runId) continue;
    const list = grouped.get(runId) ?? [];
    list.push(event);
    grouped.set(runId, list);
  }
  const runs: RunFixture[] = [];
  for (const [runId, items] of grouped) {
    const first = items[0] ?? {};
    const agentId = typeof first.agentId === "string" ? first.agentId : "";
    const agent = agents.find((entry) => entry.id === agentId);
    const failed = items.some((item) => /failed|error/i.test(`${String(item.type ?? "")} ${String(item.summary ?? "")}`));
    const steps = items.map((item, index) => {
      const type = String(item.type ?? "step");
      const summary = String(item.summary ?? type);
      const data = asObject(item.data);
      const kind = type.includes("approval")
        ? "approval"
        : type.includes("tool") || item.kind === "tool"
          ? "tool"
          : type.startsWith("run.")
            ? "model"
            : "wait";
      const stepFailed = /failed|error/i.test(`${type} ${summary}`);
      const redactedPayload =
        kind === "tool"
          ? JSON.stringify(
              {
                event: type,
                runId,
                agentId,
                summary,
                tool: typeof data.tool === "string" ? data.tool : data.toolName,
                arguments: "[redacted]",
              },
              null,
              2,
            )
          : undefined;
      return {
        id: String(item.id ?? `${runId}-${index}`),
        label: summary,
        kind: kind as "model" | "tool" | "approval" | "wait" | "error",
        status: (stepFailed ? "failed" : "completed") as "completed" | "failed" | "waiting" | "skipped",
        timing: "",
        detail: typeof item.sessionId === "string" ? `Session ${String(item.sessionId).slice(0, 8)}` : "Recorded event",
        ...(redactedPayload ? { redacted: redactedPayload } : {}),
      };
    });
    runs.push({
      id: runId,
      agentId,
      status: failed ? "failed" : "completed",
      startedAt: formatDateTime(typeof first.createdAt === "string" ? first.createdAt : null),
      duration: "—",
      title: agent ? `${agent.name} run` : `Run ${runId.slice(0, 8)}`,
      summary: failed
        ? "The run reported a failure. Review the events and recovery options in context."
        : "Run events recorded for this conversation.",
      steps,
    });
  }
  return runs;
}

export function ConsoleProvider({ children }: { children: ReactNode }) {
  const runtimeMode: RuntimeMode = FIXTURE_BUILD ? "fixture" : "live";
  const [connectionState, setConnectionState] = useState<ConnectionState>(
    runtimeMode === "fixture" ? "authenticated" : "loading",
  );
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [session, setSession] = useState<SessionInfo | null>(
    runtimeMode === "fixture"
      ? {
          authenticated: true,
          tenantId: "fixture",
          principalId: "fixture-mina",
          role: "admin",
          grants: [],
          hasPasswordAccount: true,
          email: "mina@kasitek.example",
          displayName: "Mina Patel",
          csrfToken: "",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        }
      : null,
  );
  const [authNotice, setAuthNotice] = useState("");
  const [dataLoading, setDataLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fixtureMode, setFixtureMode] = useState<FixtureMode>("populated");
  const [viewRole, setViewRole] = useState<ViewRole>("owner");
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const stored = window.localStorage.getItem("kasitek-console-theme");
    if (stored === "light" || stored === "dark") return stored;
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  const [toast, setToast] = useState<ToastState | null>(null);
  const [route, setRoute] = useState(readRoute);
  const [allAgents, setAllAgents] = useState<AgentFixture[]>(runtimeMode === "fixture" ? initialAgents : []);
  const [allApplications, setAllApplications] = useState<ApplicationFixture[]>(
    runtimeMode === "fixture" ? initialApplications : [],
  );
  const [allApprovals, setAllApprovals] = useState<ApprovalFixture[]>(
    runtimeMode === "fixture" ? initialApprovals : [],
  );
  const [runs, setRuns] = useState<RunFixture[]>(runtimeMode === "fixture" ? initialRuns : []);
  const [apiKeys, setApiKeys] = useState<ApiKeyFixture[]>(runtimeMode === "fixture" ? initialApiKeys : []);
  const [webhooks, setWebhooks] = useState<WebhookEndpointFixture[]>(
    runtimeMode === "fixture" ? initialWebhooks : [],
  );
  const [webhookEventTypes, setWebhookEventTypes] = useState<string[]>(
    runtimeMode === "fixture" ? ["run.completed", "run.failed", "approval.requested", "approval.resolved"] : [],
  );
  const [deliveries, setDeliveries] = useState<DeliveryFixture[]>(
    runtimeMode === "fixture" ? initialDeliveries : [],
  );
  const [projects, setProjects] = useState<ProjectFixture[]>(runtimeMode === "fixture" ? initialProjects : []);
  const [members, setMembers] = useState<MemberFixture[]>(runtimeMode === "fixture" ? initialMembers : []);
  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBaseView[]>([]);
  const liveAgentsRef = useRef<AgentFixture[]>([]);
  liveAgentsRef.current = allAgents;

  const inviteTokenFromUrl = useMemo(() => new URLSearchParams(window.location.search).get("invite") ?? "", []);
  const inviteEmailFromUrl = useMemo(() => new URLSearchParams(window.location.search).get("email") ?? "", []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem("kasitek-console-theme", theme);
  }, [theme]);

  useEffect(() => {
    const initialLegacy = legacyRouteFromQuery();
    if (initialLegacy) {
      const params = new URLSearchParams(window.location.search);
      const invite = params.get("invite");
      const email = params.get("email");
      const preserved = invite
        ? `?invite=${encodeURIComponent(invite)}${email ? `&email=${encodeURIComponent(email)}` : ""}`
        : "";
      window.history.replaceState({ scrollY: 0 }, "", `${CONSOLE_BASE}${initialLegacy}${preserved}`);
      setRoute(initialLegacy);
    } else if (window.location.hash.startsWith("#/")) {
      const routeFromHash = window.location.hash.slice(1);
      window.history.replaceState({ scrollY: 0 }, "", `${CONSOLE_BASE}${routeFromHash}`);
      setRoute(routeFromHash);
    }
    const onPopState = () => {
      setRoute(readRoute());
      const scrollY = (window.history.state as { scrollY?: number } | null)?.scrollY;
      window.requestAnimationFrame(() => window.scrollTo(0, typeof scrollY === "number" ? scrollY : 0));
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onPopState);
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const navigate = useCallback((path: string) => {
    const next = path.startsWith("/") ? path : `/${path}`;
    if (readRoute() === next) {
      setRoute(next);
      return;
    }
    window.history.replaceState(
      { ...(window.history.state as Record<string, unknown> | null), scrollY: window.scrollY },
      "",
    );
    window.history.pushState({ scrollY: 0 }, "", `${CONSOLE_BASE}${next}`);
    setRoute(next);
    window.scrollTo(0, 0);
  }, []);

  const pushToast = useCallback((message: string, tone: ToastState["tone"] = "success") => {
    setToast({ id: Date.now(), message, tone });
  }, []);

  const clearLiveData = useCallback(() => {
    setAllAgents([]);
    setAllApplications([]);
    setAllApprovals([]);
    setRuns([]);
    setApiKeys([]);
    setWebhooks([]);
    setDeliveries([]);
    setProjects([]);
    setMembers([]);
    setKnowledgeBases([]);
    setLoadError(null);
  }, []);

  const logoutLocal = useCallback(
    (notice = "") => {
      window.dispatchEvent(new Event("kasitek:logout"));
      setCsrfToken("");
      setSession(null);
      clearLiveData();
      setConnectionState("unauthenticated");
      setAuthNotice(notice);
    },
    [clearLiveData],
  );

  useEffect(() => {
    if (runtimeMode !== "live") return;
    setUnauthorizedHandler(() => {
      if (connectionState === "authenticated") {
        logoutLocal("Your session expired or was revoked. Sign in again.");
      }
    });
    return () => setUnauthorizedHandler(null);
  }, [connectionState, logoutLocal, runtimeMode]);

  const loadLiveData = useCallback(async (signal?: AbortSignal) => {
    if (runtimeMode !== "live") return;
    setDataLoading(true);
    setLoadError(null);
    try {
      // Ensures default workspace scope rows exist for fresh accounts (same bootstrap as legacy UI).
      await apiV1("GET", "/v1/auth/me", undefined, { signal });
    } catch {
      // Restricted keys may not have scope bootstrap access; workspace inventory still reports what is readable.
    }
    const settled = await Promise.allSettled([
      apiV1<{ projects?: Array<Record<string, unknown>> }>("GET", "/v1/projects?limit=200", undefined, { signal }),
      apiV1<{ agents?: Array<Record<string, unknown>> }>("GET", "/v1/workspace/agents?limit=200", undefined, { signal }),
      apiV1<{ connections?: Array<Record<string, unknown>>; applications?: Array<Record<string, unknown>> }>(
        "GET",
        "/v1/connections?limit=200",
        undefined,
        { signal },
      ),
      apiV1<{ approvals?: Array<Record<string, unknown>> }>(
        "GET",
        "/v1/workflow-approvals?limit=100",
        undefined,
        { signal },
      ),
      apiV1<{ interactions?: Array<Record<string, unknown>> }>("GET", "/v1/interactions/pending", undefined, {
        signal,
      }),
      apiV1<{ events?: Array<Record<string, unknown>> }>("GET", "/v1/activity?limit=100", undefined, { signal }),
      apiV1<{ keys?: Array<Record<string, unknown>> }>("GET", "/v1/api-keys", undefined, { signal }),
      apiV1<{ endpoints?: Array<Record<string, unknown>>; eventTypes?: string[] }>(
        "GET",
        "/v1/webhook-endpoints",
        undefined,
        { signal },
      ),
      apiV1<{ deliveries?: Array<Record<string, unknown>> }>(
        "GET",
        "/v1/webhook-deliveries?limit=50",
        undefined,
        { signal },
      ),
      apiV1<{ knowledgeBases?: Array<Record<string, unknown>> }>("GET", "/v1/knowledge-bases", undefined, { signal }),
      apiV1<{ users?: Array<Record<string, unknown>> }>("GET", "/v1/users", undefined, { signal }),
    ]);
    if (signal?.aborted) return;
    const fulfilled = (index: number): Record<string, unknown> => {
      const entry = settled[index];
      return entry && entry.status === "fulfilled" ? asObject(entry.value) : {};
    };
    const projectsPayload = fulfilled(0) as { projects?: Array<Record<string, unknown>> };
    const mappedProjects = (projectsPayload.projects ?? [])
      .map((project) => mapProject(project))
      .filter((project) => {
        const raw = (projectsPayload.projects ?? []).find((entry) => entry.id === project.id);
        return !raw?.isDefault;
      });
    setProjects(mappedProjects);
    const agentsPayload = fulfilled(1) as { agents?: Array<Record<string, unknown>> };
    const mappedAgents = (agentsPayload.agents ?? []).map((agent) => mapWorkspaceAgent(agent));
    setAllAgents(mappedAgents);
    const connectionsPayload = fulfilled(2) as {
      connections?: Array<Record<string, unknown>>;
      applications?: Array<Record<string, unknown>>;
    };
    const connectionRows = connectionsPayload.connections ?? [];
    setAllApplications(connectionRows.map((connection) => mapApplication(connection)));
    const approvalsPayload = fulfilled(3) as { approvals?: Array<Record<string, unknown>> };
    const interactionsPayload = fulfilled(4) as { interactions?: Array<Record<string, unknown>> };
    setAllApprovals([
      ...(approvalsPayload.approvals ?? []).map(mapApproval),
      ...(interactionsPayload.interactions ?? []).map(mapInteraction),
    ]);
    const activityPayload = fulfilled(5) as { events?: Array<Record<string, unknown>> };
    setRuns(mapActivityRuns(activityPayload.events ?? [], mappedAgents));
    const keysPayload = fulfilled(6) as { keys?: Array<Record<string, unknown>> };
    setApiKeys((keysPayload.keys ?? []).filter((key) => !key.revoked_at).map(mapApiKey));
    const endpointsPayload = fulfilled(7) as {
      endpoints?: Array<Record<string, unknown>>;
      eventTypes?: string[];
    };
    setWebhooks((endpointsPayload.endpoints ?? []).map(mapWebhookEndpoint));
    if (endpointsPayload.eventTypes && endpointsPayload.eventTypes.length > 0) {
      setWebhookEventTypes(endpointsPayload.eventTypes);
    }
    const deliveriesPayload = fulfilled(8) as { deliveries?: Array<Record<string, unknown>> };
    setDeliveries((deliveriesPayload.deliveries ?? []).map(mapDelivery));
    const kbPayload = fulfilled(9) as { knowledgeBases?: Array<Record<string, unknown>> };
    setKnowledgeBases(
      (kbPayload.knowledgeBases ?? []).map((kb) => {
        const object = asObject(kb);
        return {
          id: String(object.id ?? ""),
          name: String(object.name ?? "Knowledge base"),
          documents: Number(object.documentCount ?? object.documents ?? 0),
          status: String(object.status ?? "").toLowerCase().includes("index") ? "Indexing" : "Ready",
          updatedAt: formatRelative(typeof object.updatedAt === "string" ? object.updatedAt : null),
        };
      }),
    );
    const usersPayload = fulfilled(10) as { users?: Array<Record<string, unknown>> };
    setMembers(
      (usersPayload.users ?? []).map((user) => {
        const object = asObject(user);
        return {
          id: String(object.principalId ?? object.principal_id ?? object.id ?? ""),
          name: String(object.displayName ?? object.name ?? object.email ?? "Member"),
          email: String(object.email ?? ""),
          role: String(object.role ?? "Member") === "admin" ? "Admin" : "Builder",
          lastActive: formatRelative(typeof object.updatedAt === "string" ? object.updatedAt : null),
        };
      }),
    );
    const coreFailed = settled[1]?.status === "rejected";
    if (coreFailed) {
      const reason = (settled[1] as PromiseRejectedResult).reason;
      if (reason instanceof ApiError && reason.status === 401) {
        setDataLoading(false);
        return;
      }
      setLoadError(errorMessage(reason));
    }
    setDataLoading(false);
  }, [runtimeMode]);

  const refresh = useCallback(async () => {
    if (runtimeMode !== "live" || !session) return;
    await loadLiveData();
  }, [loadLiveData, runtimeMode, session]);

  const bootstrap = useCallback(async () => {
    if (runtimeMode !== "live") return;
    setConnectionState("loading");
    setAuthNotice("");
    try {
      const [configResult, sessionResult] = await Promise.allSettled([
        uiEndpoint<AuthConfig>("GET", "/ui/auth/config", undefined, { skipUnauthorizedHandler: true }),
        uiEndpoint<SessionInfo>("GET", "/ui/session", undefined, { skipUnauthorizedHandler: true }),
      ]);
      if (configResult.status === "fulfilled") setAuthConfig(configResult.value);
      if (sessionResult.status === "fulfilled" && sessionResult.value?.authenticated) {
        setCsrfToken(sessionResult.value.csrfToken);
        setSession(sessionResult.value);
        setConnectionState("authenticated");
        await loadLiveData();
        return;
      }
      const sessionReason = sessionResult.status === "rejected" ? sessionResult.reason : null;
      if (sessionReason instanceof ApiError && sessionReason.status === 401) {
        setCsrfToken("");
        setSession(null);
        setConnectionState("unauthenticated");
        return;
      }
      if (sessionReason instanceof ApiError && sessionReason.status === 0) {
        setConnectionState("offline");
        setLoadError(sessionReason.message);
        return;
      }
      if (configResult.status === "rejected") {
        const reason = configResult.reason;
        if (reason instanceof ApiError && reason.status === 0) {
          setConnectionState("offline");
          setLoadError(reason.message);
          return;
        }
      }
      setSession(null);
      setConnectionState("unauthenticated");
    } catch (error) {
      if (error instanceof ApiError && error.status === 0) {
        setConnectionState("offline");
        setLoadError(error.message);
        return;
      }
      setConnectionState("offline");
      setLoadError(errorMessage(error));
    }
  }, [loadLiveData, runtimeMode]);

  useEffect(() => {
    if (runtimeMode === "live") void bootstrap();
  }, []);

  const acceptSession = useCallback(
    async (nextSession: SessionInfo) => {
      setCsrfToken(nextSession.csrfToken);
      setSession(nextSession);
      setAuthNotice("");
      setConnectionState("authenticated");
      const params = new URLSearchParams(window.location.search);
      if (params.has("invite") || params.has("email")) {
        window.history.replaceState(window.history.state, "", `${CONSOLE_BASE}${readRoute()}`);
      }
      await loadLiveData();
    },
    [loadLiveData],
  );

  const login = useCallback(
    async (input: { email: string; password: string }) => {
      const next = await uiEndpoint<SessionInfo>(
        "POST",
        "/ui/login",
        { email: input.email, password: input.password },
        { skipUnauthorizedHandler: true },
      );
      await acceptSession(next);
    },
    [acceptSession],
  );

  const loginWithApiKey = useCallback(
    async (apiKey: string) => {
      const next = await uiEndpoint<SessionInfo>(
        "POST",
        "/ui/session",
        { apiKey },
        { skipUnauthorizedHandler: true },
      );
      await acceptSession(next);
    },
    [acceptSession],
  );

  const register = useCallback(
    async (input: { email: string; password: string; name?: string; inviteToken?: string }) => {
      const next = await uiEndpoint<SessionInfo>(
        "POST",
        "/ui/register",
        {
          email: input.email,
          password: input.password,
          ...(input.name ? { name: input.name } : {}),
          ...(input.inviteToken ? { inviteToken: input.inviteToken } : {}),
        },
        { skipUnauthorizedHandler: true },
      );
      await acceptSession(next);
    },
    [acceptSession],
  );

  const logout = useCallback(async () => {
    if (runtimeMode === "fixture") {
      navigate("/agents");
      return;
    }
    try {
      await uiEndpoint<void>("DELETE", "/ui/session", undefined, { skipUnauthorizedHandler: true });
    } catch {
      // Local session is cleared even if the network request fails.
    }
    logoutLocal();
    navigate("/agents");
  }, [logoutLocal, navigate, runtimeMode]);

  const changePassword = useCallback(
    async (input: { currentPassword: string; newPassword: string }) => {
      const result = await uiEndpoint<{
        changed: boolean;
        revokedSessions: number;
        revokedLoginKeys: number;
      }>("POST", "/ui/account/password", input, { skipUnauthorizedHandler: true });
      return {
        revokedSessions: Number(result.revokedSessions ?? 0),
        revokedLoginKeys: Number(result.revokedLoginKeys ?? 0),
      };
    },
    [],
  );

  const requestPasswordReset = useCallback(async (input: { email: string }) => {
    const result = await uiEndpoint<{ sent: boolean; debugResetUrl?: string }>(
      "POST",
      "/ui/account/forgot-password",
      { email: input.email },
      { skipUnauthorizedHandler: true },
    );
    return {
      sent: Boolean(result.sent),
      ...(typeof result.debugResetUrl === "string" && result.debugResetUrl
        ? { debugResetUrl: result.debugResetUrl }
        : {}),
    };
  }, []);

  const resetPassword = useCallback(
    async (input: { token: string; newPassword: string }) => {
      await uiEndpoint<{ reset: boolean }>(
        "POST",
        "/ui/account/reset-password",
        { token: input.token, newPassword: input.newPassword },
        { skipUnauthorizedHandler: true },
      );
      logoutLocal("Password updated. Sign in with your new password.");
      navigate("/");
    },
    [logoutLocal, navigate],
  );

  // ---- Fixture actions (also used as fallback implementations) ----

  const updateAgent = useCallback((id: string, patch: Partial<AgentFixture>) => {
    setAllAgents((current) => current.map((agent) => (agent.id === id ? { ...agent, ...patch } : agent)));
  }, []);

  const loadAgentDetail = useCallback(
    async (id: string): Promise<AgentFixture> => {
      if (runtimeMode === "fixture") {
        const found = liveAgentsRef.current.find((agent) => agent.id === id);
        if (!found) throw new ApiError(404, "NOT_FOUND", "Agent not found");
        return found;
      }
      const detail = await apiV1<Record<string, unknown>>("GET", `/v1/workspace/agents/${encodeURIComponent(id)}`);
      const mapped = mapWorkspaceAgent({}, detail);
      setAllAgents((current) => {
        const exists = current.some((agent) => agent.id === mapped.id);
        return exists ? current.map((agent) => (agent.id === mapped.id ? mapped : agent)) : [mapped, ...current];
      });
      return mapped;
    },
    [runtimeMode],
  );

  const saveAgentDraft = useCallback(
    async (
      agentId: string,
      draft: SaveDraftInput,
      options?: { revision?: number; expectedConfigHash?: string | null; config?: Record<string, unknown> },
    ): Promise<SaveDraftResult> => {
      if (runtimeMode === "fixture") {
        const agent = liveAgentsRef.current.find((item) => item.id === agentId);
        if (!agent) return { ok: false, code: "NOT_FOUND", message: "Agent not found" };
        const changes: string[] = [];
        if (draft.instructions !== agent.instructions) changes.push("Instructions updated");
        if (draft.model !== agent.model) changes.push(`Model changed to ${draft.model}`);
        if (JSON.stringify(draft.tools) !== JSON.stringify(agent.tools)) changes.push("Tools updated");
        if (JSON.stringify(draft.knowledge) !== JSON.stringify(agent.knowledge)) changes.push("Knowledge updated");
        if ((draft.memoryBindingId ?? "") !== (agent.memoryBindingId ?? "")) changes.push("Memory binding updated");
        const nextStatus = agent.liveVersion === null ? "draft" : "live_with_changes";
        setAllAgents((current) =>
          current.map((item) =>
            item.id === agentId
              ? {
                  ...item,
                  instructions: draft.instructions,
                  model: draft.model,
                  tools: draft.tools,
                  knowledge: draft.knowledge,
                  memoryBindingId: draft.memoryBindingId ?? null,
                  status: nextStatus,
                  draftChanges: changes.length > 0 ? changes : item.draftChanges,
                  updatedAt: "Just now",
                }
              : item,
          ),
        );
        return { ok: true, revision: agent.draftRevision ?? agent.draftVersion, configHash: agent.configHash ?? "fixture" };
      }
      const agent = liveAgentsRef.current.find((item) => item.id === agentId);
      if (!agent) return { ok: false, code: "NOT_FOUND", message: "Agent not found" };
      const baseConfig = options?.config ?? agent.rawConfig ?? {};
      const existingModel = asObject(baseConfig.model);
      const nextConfig: Record<string, unknown> = {
        ...baseConfig,
        instructions: draft.instructions,
        model: { ...existingModel, model: draft.model },
      };
      if (draft.tools.length > 0) nextConfig.toolIds = draft.tools;
      else delete nextConfig.toolIds;
      if (draft.knowledge.length > 0) nextConfig.knowledgeBaseIds = draft.knowledge;
      else delete nextConfig.knowledgeBaseIds;
      if (draft.memoryBindingId) nextConfig.memoryBindingId = draft.memoryBindingId;
      else delete nextConfig.memoryBindingId;
      try {
        const response = await apiV1<{ draft?: Record<string, unknown>; revision?: number }>(
          "PUT",
          `/v1/workspace/agents/${encodeURIComponent(agentId)}/draft`,
          {
            config: nextConfig,
            revision: options?.revision ?? agent.draftRevision ?? 1,
            ...(options?.expectedConfigHash !== undefined
              ? options.expectedConfigHash
                ? { expectedConfigHash: options.expectedConfigHash }
                : {}
              : agent.configHash
                ? { expectedConfigHash: agent.configHash }
                : {}),
          },
        );
        const draftObject = asObject(response.draft);
        const revision =
          typeof response.revision === "number"
            ? response.revision
            : typeof draftObject.revision === "number"
              ? draftObject.revision
              : (agent.draftRevision ?? 1) + 1;
        const configHash =
          typeof draftObject.configHash === "string" ? draftObject.configHash : agent.configHash ?? null;
        const changes: string[] = [];
        if (draft.instructions !== agent.instructions) changes.push("Instructions updated");
        if (draft.model !== agent.model) changes.push(`Model changed to ${draft.model}`);
        if (JSON.stringify(draft.tools) !== JSON.stringify(agent.tools)) changes.push("Tools updated");
        if (JSON.stringify(draft.knowledge) !== JSON.stringify(agent.knowledge)) changes.push("Knowledge updated");
        if ((draft.memoryBindingId ?? "") !== (agent.memoryBindingId ?? "")) changes.push("Memory binding updated");
        setAllAgents((current) =>
          current.map((item) =>
            item.id === agentId
              ? {
                  ...item,
                  instructions: draft.instructions,
                  model: draft.model,
                  tools: draft.tools,
                  knowledge: draft.knowledge,
                  memoryBindingId: draft.memoryBindingId ?? null,
                  rawConfig: nextConfig,
                  draftRevision: revision,
                  draftVersion: revision,
                  configHash,
                  status: item.liveVersion === null ? "draft" : "live_with_changes",
                  draftChanges: changes.length > 0 ? changes : item.draftChanges,
                  testStale: true,
                  updatedAt: "Just now",
                }
              : item,
          ),
        );
        return { ok: true, revision, configHash };
      } catch (error) {
        if (error instanceof ApiError) {
          const details = asObject(error.details);
          if (error.status === 409) {
            return {
              ok: false,
              code: error.code,
              message: error.message,
              ...(error.requestId ? { requestId: error.requestId } : {}),
              conflict: {
                ...(typeof details.currentRevision === "number" ? { currentRevision: details.currentRevision } : {}),
                ...(typeof details.currentConfigHash === "string"
                  ? { currentConfigHash: details.currentConfigHash }
                  : {}),
              },
            };
          }
          return {
            ok: false,
            code: error.code,
            message: error.message,
            ...(error.requestId ? { requestId: error.requestId } : {}),
          };
        }
        return { ok: false, code: "ERROR", message: errorMessage(error) };
      }
    },
    [runtimeMode],
  );

  const deployAgent = useCallback(
    async (id: string): Promise<DeployResult> => {
      if (runtimeMode === "fixture") {
        const agent = liveAgentsRef.current.find((item) => item.id === id);
        if (!agent) return { ok: false, code: "NOT_FOUND", message: "Agent not found" };
        const deployedVersion = agent.draftVersion;
        setAllAgents((current) =>
          current.map((item) => {
            if (item.id !== id) return item;
            const candidateExists = item.versions.some((version) => version.version === item.draftVersion);
            const superseded = item.versions.map((version) =>
              version.version === item.draftVersion
                ? { ...version, status: "live" as const, evidence: "6/6 tests passed · deployed just now" }
                : version.status === "live"
                  ? { ...version, status: "superseded" as const }
                  : version,
            );
            const versions = candidateExists
              ? superseded
              : [
                  {
                    version: item.draftVersion,
                    status: "live" as const,
                    createdAt: "Just now",
                    createdBy: "Mina Patel",
                    summary: item.draftChanges[0] ?? "Deployed draft candidate",
                    evidence: "6/6 tests passed · deployed just now",
                  },
                  ...item.versions.map((version) =>
                    version.status === "live" ? { ...version, status: "superseded" as const } : version,
                  ),
                ];
            return {
              ...item,
              status: "live" as const,
              liveVersion: item.draftVersion,
              draftChanges: [],
              blocker: undefined,
              liveDeployedAt: "Just now",
              updatedAt: "Just now",
              versions,
            };
          }),
        );
        return { ok: true, version: deployedVersion };
      }
      const agent = liveAgentsRef.current.find((item) => item.id === id);
      if (!agent) return { ok: false, code: "NOT_FOUND", message: "Agent not found" };
      try {
        const response = await apiV1<{ version?: number; pointer?: { revision?: number } }>(
          "POST",
          `/v1/workspace/agents/${encodeURIComponent(id)}/deploy`,
          {
            ...(agent.draftRevision ? { revision: agent.draftRevision } : {}),
            ...(agent.configHash ? { expectedConfigHash: agent.configHash } : {}),
            expectedLiveRevision: agent.pointerRevision ?? 0,
          },
          { skipUnauthorizedHandler: false },
        );
        const version = typeof response.version === "number" ? response.version : agent.draftRevision ?? 1;
        try {
          await loadAgentDetail(id);
        } catch {
          setAllAgents((current) =>
            current.map((item) =>
              item.id === id
                ? {
                    ...item,
                    status: liveStatus(item),
                    liveVersion: version,
                    draftChanges: [],
                    liveDeployedAt: "Just now",
                  }
                : item,
            ),
          );
        }
        return { ok: true, version };
      } catch (error) {
        if (error instanceof ApiError) {
          return {
            ok: false,
            code: error.code,
            message: error.message,
            ...(error.requestId ? { requestId: error.requestId } : {}),
            ...(error.details ? { details: error.details } : {}),
          };
        }
        return { ok: false, code: "ERROR", message: errorMessage(error) };
      }
    },
    [loadAgentDetail, runtimeMode],
  );

  const rollbackAgent = useCallback(
    async (id: string, version: number): Promise<RollbackResult> => {
      if (runtimeMode === "fixture") {
        setAllAgents((current) =>
          current.map((agent) => {
            if (agent.id !== id) return agent;
            const hasPendingDraft =
              agent.draftChanges.filter((change) => change !== "Draft created").length > 0;
            return {
              ...agent,
              liveVersion: version,
              status: hasPendingDraft ? ("live_with_changes" as const) : ("live" as const),
              draftVersion: hasPendingDraft ? agent.draftVersion : version,
              liveDeployedAt: "Just now",
              updatedAt: "Just now",
              versions: agent.versions.map((entry) =>
                entry.version === version
                  ? { ...entry, status: "live" as const }
                  : entry.status === "candidate"
                    ? entry
                    : { ...entry, status: "superseded" as const },
              ),
            };
          }),
        );
        return { ok: true, version };
      }
      const agent = liveAgentsRef.current.find((item) => item.id === id);
      if (!agent) return { ok: false, code: "NOT_FOUND", message: "Agent not found" };
      const versionId = agent.versionIds?.[version];
      if (!versionId) {
        return { ok: false, code: "VERSION_NOT_FOUND", message: `Version ${version} is not available for rollback.` };
      }
      try {
        await apiV1(
          "POST",
          `/v1/workspace/agents/${encodeURIComponent(id)}/rollback`,
          {
            toVersionId: versionId,
            expectedLiveRevision: agent.pointerRevision ?? 0,
          },
        );
        try {
          await loadAgentDetail(id);
        } catch {
          // Keep the successful server response; refresh will reconcile detail.
        }
        return { ok: true, version };
      } catch (error) {
        if (error instanceof ApiError) {
          return {
            ok: false,
            code: error.code,
            message: error.message,
            ...(error.requestId ? { requestId: error.requestId } : {}),
          };
        }
        return { ok: false, code: "ERROR", message: errorMessage(error) };
      }
    },
    [loadAgentDetail, runtimeMode],
  );

  const pauseAgent = useCallback(
    async (id: string): Promise<ActionResult> => {
      if (runtimeMode === "fixture") {
        setAllAgents((current) =>
          current.map((item) => (item.id === id ? { ...item, status: "paused", paused: true } : item)),
        );
        return { ok: true };
      }
      try {
        await apiV1("POST", `/v1/workspace/agents/${encodeURIComponent(id)}/pause`, { reason: "console" });
        await loadAgentDetail(id);
        return { ok: true };
      } catch (error) {
        if (error instanceof ApiError) {
          return { ok: false, code: error.code, message: error.message, ...(error.requestId ? { requestId: error.requestId } : {}) };
        }
        return { ok: false, code: "ERROR", message: errorMessage(error) };
      }
    },
    [loadAgentDetail, runtimeMode],
  );

  const resumeAgent = useCallback(
    async (id: string): Promise<ActionResult> => {
      if (runtimeMode === "fixture") {
        setAllAgents((current) =>
          current.map((item) => (item.id === id ? { ...item, status: "live", paused: false } : item)),
        );
        return { ok: true };
      }
      try {
        await apiV1("POST", `/v1/workspace/agents/${encodeURIComponent(id)}/resume`, {});
        await loadAgentDetail(id);
        return { ok: true };
      } catch (error) {
        if (error instanceof ApiError) {
          return { ok: false, code: error.code, message: error.message, ...(error.requestId ? { requestId: error.requestId } : {}) };
        }
        return { ok: false, code: "ERROR", message: errorMessage(error) };
      }
    },
    [loadAgentDetail, runtimeMode],
  );

  const discardDraft = useCallback(
    async (id: string): Promise<ActionResult> => {
      if (runtimeMode === "fixture") {
        setAllAgents((current) =>
          current.map((item) =>
            item.id === id
              ? {
                  ...item,
                  status: item.liveVersion === null ? "draft" : "live",
                  draftChanges: [],
                  updatedAt: "Just now",
                }
              : item,
          ),
        );
        return { ok: true };
      }
      const agent = liveAgentsRef.current.find((item) => item.id === id);
      if (!agent) return { ok: false, code: "NOT_FOUND", message: "Agent not found" };
      try {
        await apiV1("POST", `/v1/workspace/agents/${encodeURIComponent(id)}/draft/discard`, {
          revision: agent.draftRevision ?? 1,
        });
        await loadAgentDetail(id);
        return { ok: true };
      } catch (error) {
        if (error instanceof ApiError) {
          return { ok: false, code: error.code, message: error.message, ...(error.requestId ? { requestId: error.requestId } : {}) };
        }
        return { ok: false, code: "ERROR", message: errorMessage(error) };
      }
    },
    [loadAgentDetail, runtimeMode],
  );

  const deleteAgent = useCallback(
    async (id: string): Promise<ActionResult> => {
      if (runtimeMode === "fixture") {
        setAllAgents((current) => current.filter((item) => item.id !== id));
        return { ok: true };
      }
      try {
        await apiV1("DELETE", `/v1/workspace/agents/${encodeURIComponent(id)}`);
        setAllAgents((current) => current.filter((item) => item.id !== id));
        return { ok: true };
      } catch (error) {
        if (error instanceof ApiError) {
          return { ok: false, code: error.code, message: error.message, ...(error.requestId ? { requestId: error.requestId } : {}) };
        }
        return { ok: false, code: "ERROR", message: errorMessage(error) };
      }
    },
    [runtimeMode],
  );

  const moveAgent = useCallback(
    async (id: string, projectId: string | null): Promise<ActionResult> => {
      if (runtimeMode === "fixture") {
        const projectName = projectId ? projects.find((project) => project.id === projectId)?.name ?? null : null;
        setAllAgents((current) =>
          current.map((item) => (item.id === id ? { ...item, projectId, project: projectName } : item)),
        );
        return { ok: true };
      }
      try {
        await apiV1("PATCH", `/v1/workspace/agents/${encodeURIComponent(id)}`, { projectId });
        await loadAgentDetail(id);
        return { ok: true };
      } catch (error) {
        if (error instanceof ApiError) {
          return { ok: false, code: error.code, message: error.message, ...(error.requestId ? { requestId: error.requestId } : {}) };
        }
        return { ok: false, code: "ERROR", message: errorMessage(error) };
      }
    },
    [loadAgentDetail, projects, runtimeMode],
  );

  const createAgent = useCallback(
    async (input: { name: string; project: string | null; instructions: string; model: string }): Promise<AgentFixture> => {
      if (runtimeMode === "fixture") {
        const id = `ag_${input.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "")}_${Date.now().toString().slice(-4)}`;
        const agent: AgentFixture = {
          id,
          name: input.name.trim() || "Untitled agent",
          project: input.project,
          projectId: null,
          source: "Console",
          status: "draft",
          liveVersion: null,
          draftVersion: 1,
          draftChanges: ["Draft created"],
          updatedAt: "Just now",
          model: input.model,
          instructions: input.instructions.trim(),
          tools: [],
          knowledge: [],
          capabilities: ["Not configured yet"],
          liveDeployedAt: null,
          versions: [
            { version: 1, status: "candidate", createdAt: "Just now", createdBy: "Mina Patel", summary: "Initial draft", evidence: "Not tested yet" },
          ],
          draftRevision: 1,
          configHash: "fixture",
        };
        setAllAgents((current) => [agent, ...current]);
        return agent;
      }
      const project = input.project ? projects.find((entry) => entry.name === input.project) : undefined;
      const config: Record<string, unknown> = {
        instructions: input.instructions.trim() || "You are a helpful assistant.",
        model: { model: input.model.trim() || "openai/gpt-4.1-mini" },
        tools: [],
      };
      const created = await apiV1<Record<string, unknown>>("POST", "/v1/workspace/agents", {
        name: input.name.trim(),
        config,
        ...(project ? { projectId: project.id } : {}),
      });
      const source = created.agent && typeof created.agent === "object" ? created.agent : created;
      let mapped = mapWorkspaceAgent(asObject(source));
      if (mapped.id) {
        try {
          mapped = await loadAgentDetail(mapped.id);
        } catch {
          // Summary is sufficient if detail fetch is temporarily unavailable.
        }
      }
      setAllAgents((current) => [mapped, ...current.filter((agent) => agent.id !== mapped.id)]);
      return mapped;
    },
    [loadAgentDetail, projects, runtimeMode],
  );

  const runDraftTest = useCallback(
    async (agentId: string, draftId: string | null, content: string): Promise<PlaygroundRunResult> => {
      if (runtimeMode === "fixture") {
        return {
          output: "Draft fixture test completed. Writes and external actions are simulated.",
          status: "completed",
        };
      }
      let effectiveDraftId = draftId;
      if (!effectiveDraftId) {
        const detail = await loadAgentDetail(agentId);
        effectiveDraftId = detail.draftId ?? null;
      }
      if (!effectiveDraftId) {
        throw new ApiError(409, "NO_ACTIVE_DRAFT", "This agent has no editable draft to test. Reload the agent and retry.");
      }
      const response = await apiV1<{ testRun?: Record<string, unknown> }>(
        "POST",
        `/v1/agent-drafts/${encodeURIComponent(effectiveDraftId)}/test-runs`,
        { mode: "fixture", content },
      );
      const testRun = asObject(response.testRun);
      return {
        output: typeof testRun.output === "string" ? testRun.output : "(no output returned)",
        status: String(testRun.status ?? "completed"),
        ...(typeof testRun.runId === "string" ? { runId: testRun.runId } : {}),
        ...(typeof testRun.id === "string" ? { testRunId: testRun.id } : {}),
      };
    },
    [loadAgentDetail, runtimeMode],
  );

  const decideApproval = useCallback(
    async (
      id: string,
      decision: "approved" | "rejected",
      response?: Record<string, unknown>,
    ): Promise<ActionResult> => {
      if (runtimeMode === "fixture") {
        setAllApprovals((current) =>
          current.map((approval) => (approval.id === id ? { ...approval, status: decision } : approval)),
        );
        return { ok: true };
      }
      const approval = allApprovals.find((item) => item.id === id);
      if (!approval) return { ok: false, code: "NOT_FOUND", message: "Approval not found" };
      try {
        if (approval.kind === "workflow") {
          await apiV1("POST", `/v1/workflow-approvals/${encodeURIComponent(id)}/decision`, {
            approved: decision === "approved",
            ...(approval.digest ? { expectedDigest: approval.digest } : {}),
          });
        } else {
          await apiV1("POST", `/v1/interactions/${encodeURIComponent(id)}/respond`, {
            revision: approval.interactionRevision ?? 1,
            response: response ?? {},
          });
        }
        await loadLiveData();
        return { ok: true };
      } catch (error) {
        if (error instanceof ApiError) {
          return {
            ok: false,
            code: error.code,
            message: error.message,
            ...(error.requestId ? { requestId: error.requestId } : {}),
          };
        }
        return { ok: false, code: "ERROR", message: errorMessage(error) };
      }
    },
    [allApprovals, loadLiveData, runtimeMode],
  );

  const reconnectApplication = useCallback(
    async (id: string): Promise<ActionResult> => {
      if (runtimeMode === "fixture") {
        setAllApplications((current) =>
          current.map((application) =>
            application.id === id
              ? { ...application, credentialStatus: "connected", lastChecked: "Just now" }
              : application,
          ),
        );
        setAllAgents((current) =>
          current.map((agent) => {
            if (id === "app_field_manager" && agent.id === "ag_appointment_recovery") {
              return { ...agent, status: "live_with_changes", blocker: undefined, updatedAt: "Just now" };
            }
            if (id === "app_google_workspace" && agent.blocker?.includes("Google Workspace")) {
              return { ...agent, blocker: undefined };
            }
            return agent;
          }),
        );
        return { ok: true };
      }
      return {
        ok: false,
        code: "NOT_AVAILABLE",
        message: "Credential reconnection from the console is not wired for this connection type yet.",
      };
    },
    [runtimeMode],
  );

  const connectApplication = useCallback(
    async (input: {
      name: string;
      description: string;
      auth: string;
      kind: ApplicationFixture["kind"];
      permissions: string[];
    }): Promise<ApplicationFixture> => {
      if (runtimeMode === "fixture") {
        const slug = input.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
        const application: ApplicationFixture = {
          id: `app_${slug}_${Date.now().toString(36).slice(-4)}`,
          name: input.name,
          description: input.description,
          auth: input.auth,
          credentialStatus: "connected",
          lastChecked: "Just now",
          permissions: input.permissions,
          usedBy: [],
          kind: input.kind,
          connectionId: null,
        };
        setAllApplications((current) => [...current, application]);
        return application;
      }
      throw new ApiError(501, "NOT_AVAILABLE", "Connecting applications from the console is not available for this connection type yet.");
    },
    [runtimeMode],
  );

  const addApiKey = useCallback(
    async (input: { label: string; grants: string[]; projectId?: string | null }): Promise<{ key: ApiKeyFixture; secret: string }> => {
      if (runtimeMode === "fixture") {
        const suffix = Math.random().toString(36).slice(2, 10);
        const projectName = input.projectId ? projects.find((project) => project.id === input.projectId)?.name ?? "Project" : "All projects";
        const scope = `${projectName} · ${input.grants.join(", ")}`;
        const key: ApiKeyFixture = {
          id: `key_${suffix}`,
          label: input.label.trim() || "Untitled key",
          prefix: `sk_live_${suffix.slice(0, 4)}…${suffix.slice(-4)}`,
          scope,
          created: "Just now",
          lastUsed: "Never",
        };
        setApiKeys((current) => [key, ...current]);
        return { key, secret: `sk_live_${suffix}${Math.random().toString(36).slice(2, 20)}` };
      }
      const response = await apiV1<{
        key?: string;
        hash?: string;
        label?: string;
        grants?: string[];
        projectId?: string | null;
      }>("POST", "/v1/api-keys", {
        label: input.label.trim() || "api-key",
        ...(input.grants.length > 0 ? { grants: input.grants } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
      });
      const secret = String(response.key ?? "");
      const key: ApiKeyFixture = {
        id: String(response.hash ?? response.key ?? secret),
        hash: typeof response.hash === "string" ? response.hash : undefined,
        label: String(response.label ?? input.label),
        prefix: `sk_…${secret.slice(-4)}`,
        scope: input.grants.length > 0 ? input.grants.join(", ") : "Workspace default",
        created: "Just now",
        lastUsed: "Never",
        grants: input.grants,
        projectId: response.projectId ?? input.projectId ?? null,
      };
      setApiKeys((current) => [key, ...current]);
      return { key, secret };
    },
    [projects, runtimeMode],
  );

  const revokeApiKey = useCallback(
    async (id: string): Promise<ActionResult> => {
      if (runtimeMode === "fixture") {
        setApiKeys((current) => current.filter((key) => key.id !== id));
        return { ok: true };
      }
      const key = apiKeys.find((item) => item.id === id);
      if (!key?.hash) return { ok: false, code: "NOT_FOUND", message: "API key not found" };
      try {
        await apiV1("DELETE", `/v1/api-keys/${encodeURIComponent(key.hash)}`);
        setApiKeys((current) => current.filter((item) => item.id !== id));
        return { ok: true };
      } catch (error) {
        if (error instanceof ApiError) {
          return { ok: false, code: error.code, message: error.message, ...(error.requestId ? { requestId: error.requestId } : {}) };
        }
        return { ok: false, code: "ERROR", message: errorMessage(error) };
      }
    },
    [apiKeys, runtimeMode],
  );

  const addWebhook = useCallback(
    async (input: { name: string; url: string; events: string[] }): Promise<{ endpoint: WebhookEndpointFixture; signingSecret: string }> => {
      if (runtimeMode === "fixture") {
        const suffix = Math.random().toString(36).slice(2, 10);
        const signingSecret = `whsec_${suffix}${Math.random().toString(36).slice(2, 22)}`;
        const endpoint: WebhookEndpointFixture = {
          id: `wh_${Date.now().toString(36)}`,
          name: input.name.trim() || "New webhook endpoint",
          url: input.url.trim(),
          events: input.events,
          status: "active",
          signingKey: `whsec_••••••••••${suffix.slice(-4)}`,
          createdAt: "Just now",
        };
        setWebhooks((current) => [endpoint, ...current]);
        return { endpoint, signingSecret };
      }
      const response = await apiV1<{
        endpoint?: Record<string, unknown>;
        signingSecret?: string;
      }>("POST", "/v1/webhook-endpoints", {
        name: input.name.trim() || new URL(input.url).hostname,
        url: input.url.trim(),
        eventFilters: input.events,
      });
      const endpoint = mapWebhookEndpoint(asObject(response.endpoint));
      setWebhooks((current) => [endpoint, ...current]);
      return { endpoint, signingSecret: String(response.signingSecret ?? "") };
    },
    [runtimeMode],
  );

  const toggleWebhookStatus = useCallback(
    async (id: string): Promise<ActionResult> => {
      if (runtimeMode === "fixture") {
        setWebhooks((current) =>
          current.map((webhook) =>
            webhook.id === id
              ? { ...webhook, status: webhook.status === "active" ? "paused" : "active" }
              : webhook,
          ),
        );
        return { ok: true };
      }
      const endpoint = webhooks.find((item) => item.id === id);
      if (!endpoint) return { ok: false, code: "NOT_FOUND", message: "Webhook endpoint not found" };
      try {
        if (endpoint.status === "active") {
          await apiV1("POST", `/v1/webhook-endpoints/${encodeURIComponent(id)}/deactivate`, {});
        } else {
          await apiV1("POST", `/v1/webhook-endpoints/${encodeURIComponent(id)}/activate`, {});
        }
        await loadLiveData();
        return { ok: true };
      } catch (error) {
        if (error instanceof ApiError) {
          return { ok: false, code: error.code, message: error.message, ...(error.requestId ? { requestId: error.requestId } : {}) };
        }
        return { ok: false, code: "ERROR", message: errorMessage(error) };
      }
    },
    [loadLiveData, runtimeMode, webhooks],
  );

  const replayDelivery = useCallback(
    async (id: string, options?: { now?: string }): Promise<ActionResult> => {
      if (runtimeMode === "fixture") {
        setDeliveries((current) =>
          current.map((delivery) =>
            delivery.id === id
              ? {
                  ...delivery,
                  status: "replayed",
                  detail: `${delivery.detail} · Replayed manually just now · HTTP 200`,
                }
              : delivery,
          ),
        );
        return { ok: true };
      }
      try {
        await apiV1("POST", `/v1/webhook-deliveries/${encodeURIComponent(id)}/replay`, {
          ...(options?.now?.trim() ? { now: options.now.trim() } : {}),
        });
        await loadLiveData();
        return { ok: true };
      } catch (error) {
        if (error instanceof ApiError) {
          return { ok: false, code: error.code, message: error.message, ...(error.requestId ? { requestId: error.requestId } : {}) };
        }
        return { ok: false, code: "ERROR", message: errorMessage(error) };
      }
    },
    [loadLiveData, runtimeMode],
  );

  const visibleAgents = useMemo(() => {
    if (runtimeMode === "live") return allAgents;
    return fixtureMode === "empty" ? [] : fixtureMode === "large" ? largeAgents : allAgents;
  }, [allAgents, fixtureMode, runtimeMode]);

  const isAdmin = runtimeMode === "live" ? session?.role === "admin" : viewRole === "owner";
  const permissions = useMemo<ConsolePermissions>(() => {
    if (runtimeMode === "fixture") {
      const owner = viewRole === "owner";
      return {
        author: owner,
        test: owner,
        deploy: owner,
        invoke: owner,
        manageWorkspace: owner,
        approve: owner,
      };
    }
    const grants = new Set(session?.grants ?? []);
    const admin = session?.role === "admin";
    return {
      author: admin || grants.has("agents:author") || grants.has("agents:write"),
      test: admin || grants.has("agents:test") || grants.has("agents:write"),
      deploy: admin || grants.has("agents:deploy") || grants.has("agents:write"),
      invoke: admin || grants.has("agents:invoke") || grants.has("sessions:write"),
      manageWorkspace: admin,
      approve: admin || grants.has("agents:write"),
    };
  }, [runtimeMode, session, viewRole]);

  const value = useMemo<ConsoleStore>(
    () => ({
      runtimeMode,
      connectionState,
      authConfig,
      session,
      authNotice,
      dataLoading,
      loadError,
      permissions,
      isAdmin,
      bootstrap,
      refresh,
      login,
      loginWithApiKey,
      register,
      logout,
      changePassword,
      requestPasswordReset,
      resetPassword,
      inviteTokenFromUrl,
      inviteEmailFromUrl,
      fixtureMode,
      setFixtureMode,
      role: runtimeMode === "live" ? (session?.role === "admin" ? "owner" : "member") : viewRole,
      setRole: (next) => {
        if (runtimeMode === "fixture") setViewRole(next);
      },
      theme,
      setTheme,
      toast,
      pushToast,
      dismissToast: () => setToast(null),
      route,
      navigate,
      agents: visibleAgents,
      allAgents: visibleAgents,
      applications: runtimeMode === "fixture" && fixtureMode === "empty" ? [] : allApplications,
      allApplications,
      approvals: runtimeMode === "fixture" && fixtureMode === "empty" ? [] : allApprovals,
      allApprovals,
      runs: runtimeMode === "fixture" && fixtureMode === "empty" ? [] : runs,
      apiKeys: runtimeMode === "fixture" && fixtureMode === "empty" ? [] : apiKeys,
      webhooks: runtimeMode === "fixture" && fixtureMode === "empty" ? [] : webhooks,
      webhookEventTypes,
      deliveries: runtimeMode === "fixture" && fixtureMode === "empty" ? [] : deliveries,
      projects,
      members,
      knowledgeBases,
      updateAgent,
      loadAgentDetail,
      saveAgentDraft,
      deployAgent,
      rollbackAgent,
      pauseAgent,
      resumeAgent,
      discardDraft,
      deleteAgent,
      moveAgent,
      createAgent,
      runDraftTest,
      decideApproval,
      reconnectApplication,
      connectApplication,
      addApiKey,
      revokeApiKey,
      addWebhook,
      toggleWebhookStatus,
      replayDelivery,
    }),
    [
      runtimeMode,
      connectionState,
      authConfig,
      session,
      authNotice,
      dataLoading,
      loadError,
      permissions,
      isAdmin,
      bootstrap,
      refresh,
      login,
      loginWithApiKey,
      register,
      logout,
      changePassword,
      requestPasswordReset,
      resetPassword,
      inviteTokenFromUrl,
      inviteEmailFromUrl,
      fixtureMode,
      viewRole,
      theme,
      toast,
      pushToast,
      route,
      navigate,
      visibleAgents,
      allApplications,
      allApprovals,
      runs,
      apiKeys,
      webhooks,
      webhookEventTypes,
      deliveries,
      projects,
      members,
      knowledgeBases,
      updateAgent,
      loadAgentDetail,
      saveAgentDraft,
      deployAgent,
      rollbackAgent,
      pauseAgent,
      resumeAgent,
      discardDraft,
      deleteAgent,
      moveAgent,
      createAgent,
      runDraftTest,
      decideApproval,
      reconnectApplication,
      connectApplication,
      addApiKey,
      revokeApiKey,
      addWebhook,
      toggleWebhookStatus,
      replayDelivery,
    ],
  );

  return <ConsoleContext.Provider value={value}>{children}</ConsoleContext.Provider>;
}

function liveStatus(agent: AgentFixture): AgentStatus {
  if (agent.liveVersion === null) return "draft";
  return "live";
}

export function useConsole(): ConsoleStore {
  const value = useContext(ConsoleContext);
  if (!value) throw new Error("useConsole must be used inside ConsoleProvider");
  return value;
}
