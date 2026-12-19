import { createContext, useContext, type ReactNode } from "react";
import type {
  AgentFixture,
  ApiKeyFixture,
  ApplicationFixture,
  ApprovalFixture,
  DeliveryFixture,
  MemberFixture,
  ProjectFixture,
  RunFixture,
  WebhookEndpointFixture,
} from "./types.js";

export type FixtureMode = "populated" | "empty" | "large";
export type ViewRole = "owner" | "member";
export type ThemeMode = "light" | "dark";
export type RuntimeMode = "fixture" | "live";
export type ConnectionState = "loading" | "authenticated" | "unauthenticated" | "offline";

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

export interface AgentsUiPermissions {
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

export interface ToastState {
  id: number;
  message: string;
  tone?: "success" | "info" | "danger";
}

export interface AgentsUiStore {
  runtimeMode: RuntimeMode;
  connectionState: ConnectionState;
  authConfig: AuthConfig | null;
  session: SessionInfo | null;
  authNotice: string;
  dataLoading: boolean;
  loadError: string | null;
  permissions: AgentsUiPermissions;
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

const AgentsUiContext = createContext<AgentsUiStore | null>(null);

export function AgentsUiProvider({ value, children }: { value: AgentsUiStore; children: ReactNode }) {
  return <AgentsUiContext.Provider value={value}>{children}</AgentsUiContext.Provider>;
}

export function useAgentsUi(): AgentsUiStore {
  const value = useContext(AgentsUiContext);
  if (!value) throw new Error("useAgentsUi must be used inside AgentsUiProvider");
  return value;
}
