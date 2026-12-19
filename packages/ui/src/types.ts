export type AgentStatus = "live" | "live_with_changes" | "draft" | "blocked" | "paused";

export interface AgentVersionFixture {
  version: number;
  status: "live" | "superseded" | "candidate";
  createdAt: string;
  createdBy: string;
  summary: string;
  evidence: string;
}

export interface AgentFixture {
  id: string;
  name: string;
  project: string | null;
  source: "Console" | "Growth" | "API";
  status: AgentStatus;
  liveVersion: number | null;
  draftVersion: number;
  draftChanges: string[];
  updatedAt: string;
  model: string;
  instructions: string;
  tools: string[];
  knowledge: string[];
  capabilities: string[];
  liveDeployedAt: string | null;
  blocker?: string;
  lastRun?: { status: string; at: string; duration: string };
  versions: AgentVersionFixture[];
  // Live workspace lifecycle metadata (optional; absent in fixture-only mode)
  projectId?: string | null;
  draftId?: string | null;
  draftRevision?: number;
  configHash?: string | null;
  versionIds?: Record<number, string>;
  pointerRevision?: number;
  paused?: boolean;
  can?: {
    read: boolean;
    author: boolean;
    test: boolean;
    deploy: boolean;
    invoke: boolean;
  };
  rawConfig?: Record<string, unknown>;
  memoryBindingId?: string | null;
  history?: Array<Record<string, unknown>>;
  staleBase?: boolean;
  testStale?: boolean;
  lastTestRun?: { id: string; status: string; output?: string; createdAt?: string } | null;
}

export interface ApplicationFixture {
  id: string;
  name: string;
  description: string;
  auth: string;
  credentialStatus: "connected" | "expired" | "needs_setup";
  lastChecked: string;
  permissions: string[];
  usedBy: string[];
  kind: "Field service" | "Productivity" | "CRM";
  connectionId?: string | null;
}

export interface ApiKeyFixture {
  id: string;
  label: string;
  prefix: string;
  scope: string;
  created: string;
  lastUsed: string;
  hash?: string;
  grants?: string[];
  projectId?: string | null;
}

export interface WebhookEndpointFixture {
  id: string;
  name: string;
  url: string;
  events: string[];
  status: "active" | "paused";
  signingKey: string;
  createdAt: string;
  activeKeyId?: string;
}

export interface DeliveryFixture {
  id: string;
  endpointId: string;
  event: string;
  status: "delivered" | "failed" | "replayed";
  attempts: number;
  at: string;
  detail: string;
  lastError?: string | null;
  replayCount?: number;
  eventId?: string;
  eventType?: string;
  eventPayload?: unknown;
}

export interface ApprovalFixture {
  id: string;
  kind: "workflow" | "interaction";
  title: string;
  agentId: string;
  agentName: string;
  requester: string;
  requestedAt: string;
  summary: string;
  impact: string;
  status: "pending" | "approved" | "rejected";
  digest?: string;
  eligible?: boolean;
  selfApprovalBlocked?: boolean;
  interactionRevision?: number;
  fields?: Array<{ name: string; type?: string; required?: boolean; options?: string[] }>;
}

export interface RunStepFixture {
  id: string;
  label: string;
  kind: "model" | "tool" | "approval" | "wait" | "error";
  status: "completed" | "failed" | "waiting" | "skipped";
  timing: string;
  detail: string;
  redacted?: string;
}

export interface RunFixture {
  id: string;
  agentId: string;
  status: "failed" | "completed";
  startedAt: string;
  duration: string;
  title: string;
  summary: string;
  steps: RunStepFixture[];
}

export interface MemberFixture {
  id: string;
  name: string;
  email: string;
  role: "Owner" | "Admin" | "Builder" | "Operator";
  lastActive: string;
}

export interface ProjectFixture {
  id: string;
  name: string;
  description: string;
}
