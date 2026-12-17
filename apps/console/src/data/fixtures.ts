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

export const projects: ProjectFixture[] = [
  { id: "growth", name: "Growth", description: "Demand capture and campaign operations" },
  { id: "support", name: "Support", description: "Customer help desk triage" },
];

export const agents: AgentFixture[] = [
  {
    id: "ag_campaign_strategist",
    name: "Campaign Strategist",
    project: "Growth",
    source: "Growth",
    status: "live_with_changes",
    liveVersion: 4,
    draftVersion: 5,
    draftChanges: ["Tighten budget guardrail wording", "Add analytics.search_queries tool"],
    updatedAt: "4 min ago",
    model: "openai/gpt-4.1-mini",
    instructions:
      "You plan weekly campaigns for the signed-in Growth workspace. Ground every recommendation in approved analytics and CRM records. Never launch spend or change a budget without explicit approval. If a required connection is unavailable, explain the blocker and stop.",
    tools: ["crm.search_campaigns", "analytics.read", "approval.request"],
    knowledge: ["Growth playbooks", "Brand voice"],
    capabilities: ["Read campaigns", "Draft campaign plans", "Request spend approval"],
    liveDeployedAt: "Yesterday, 16:40",
    lastRun: { status: "Live version healthy", at: "4 min ago", duration: "1.2s median" },
    versions: [
      { version: 4, status: "live", createdAt: "Yesterday, 16:40", createdBy: "Mina Patel", summary: "Budget guardrail and approval request", evidence: "6/6 tests passed" },
      { version: 3, status: "superseded", createdAt: "15 Dec, 09:12", createdBy: "Growth SDK", summary: "Initial campaign planner", evidence: "4/4 tests passed" },
      { version: 2, status: "superseded", createdAt: "12 Dec, 14:05", createdBy: "Mina Patel", summary: "Add CRM search", evidence: "3/3 tests passed" },
    ],
  },
  {
    id: "ag_content_writer",
    name: "Content Writer",
    project: "Growth",
    source: "Growth",
    status: "draft",
    liveVersion: null,
    draftVersion: 1,
    draftChanges: ["Draft created from Growth SDK"],
    updatedAt: "1 hr ago",
    model: "openai/gpt-4.1-mini",
    instructions:
      "Draft campaign copy for the approved brief. Keep claims grounded in supplied product facts and leave every publish decision to a reviewer.",
    tools: ["crm.read_brief", "content.draft"],
    knowledge: ["Growth playbooks", "Brand voice"],
    capabilities: ["Draft content"],
    liveDeployedAt: null,
    versions: [
      { version: 1, status: "candidate", createdAt: "Today, 09:58", createdBy: "Growth SDK", summary: "Initial draft", evidence: "Not tested yet" },
    ],
  },
  {
    id: "ag_appointment_recovery",
    name: "Appointment Recovery",
    project: null,
    source: "Console",
    status: "blocked",
    liveVersion: 2,
    draftVersion: 3,
    draftChanges: ["Reconnect the expired Field Manager credential", "Clarify reschedule policy"],
    updatedAt: "12 min ago",
    model: "openai/gpt-4.1-mini",
    instructions:
      "Identify missed appointments and propose a recovery message. Check availability before offering a slot and require approval before requesting a booking.",
    tools: ["field.availability", "field.request_booking"],
    knowledge: ["Appointment policy"],
    capabilities: ["Read availability", "Request booking (needs approval)"],
    liveDeployedAt: "14 Dec, 11:20",
    blocker: "Field Manager credential expired. Reconnect the application before deploying this draft.",
    lastRun: { status: "Needs attention", at: "12 min ago", duration: "0.8s" },
    versions: [
      { version: 2, status: "live", createdAt: "14 Dec, 11:20", createdBy: "Mina Patel", summary: "Availability check and booking request", evidence: "5/5 tests passed" },
      { version: 1, status: "superseded", createdAt: "11 Dec, 15:20", createdBy: "Mina Patel", summary: "Initial recovery flow", evidence: "3/3 tests passed" },
    ],
  },
  {
    id: "ag_support_triage",
    name: "Support Triage",
    project: "Support",
    source: "API",
    status: "live",
    liveVersion: 7,
    draftVersion: 7,
    draftChanges: [],
    updatedAt: "2 hrs ago",
    model: "openai/gpt-4.1-mini",
    instructions:
      "Classify inbound support conversations, attach the right macro and escalate billing disputes to a person. Never promise a refund.",
    tools: ["helpdesk.search", "helpdesk.apply_macro"],
    knowledge: ["Support macros"],
    capabilities: ["Read tickets", "Apply macros"],
    liveDeployedAt: "Today, 08:12",
    lastRun: { status: "Live version healthy", at: "2 hrs ago", duration: "0.9s median" },
    versions: [
      { version: 7, status: "live", createdAt: "Today, 08:12", createdBy: "API integration", summary: "Improved billing escalation routing", evidence: "8/8 tests passed" },
      { version: 6, status: "superseded", createdAt: "15 Dec, 17:04", createdBy: "API integration", summary: "Add macro suggestions", evidence: "7/7 tests passed" },
    ],
  },
  {
    id: "ag_proposal_drafter",
    name: "Proposal Drafter",
    project: "Growth",
    source: "Console",
    status: "draft",
    liveVersion: null,
    draftVersion: 2,
    draftChanges: ["Draft v2 — not yet tested"],
    updatedAt: "3 days ago",
    model: "openai/gpt-4.1-mini",
    instructions:
      "Prepare a concise proposal from discovery notes. Leave pricing decisions to the account owner and cite only supplied case studies.",
    tools: ["crm.read_notes", "content.draft"],
    knowledge: ["Growth playbooks"],
    capabilities: ["Draft proposals"],
    liveDeployedAt: null,
    versions: [
      { version: 2, status: "candidate", createdAt: "14 Dec, 16:22", createdBy: "Mina Patel", summary: "Editable pricing section", evidence: "2/3 tests passed — stale" },
      { version: 1, status: "candidate", createdAt: "13 Dec, 10:04", createdBy: "Mina Patel", summary: "First draft", evidence: "2/2 tests passed" },
    ],
  },
];

export const applications: ApplicationFixture[] = [
  {
    id: "app_field_manager",
    name: "Field Manager",
    description: "Scheduling, technician availability and field-service job requests.",
    auth: "API token · managed connection",
    credentialStatus: "expired",
    lastChecked: "12 min ago",
    permissions: ["Read availability", "Request booking (approval required)", "Read service locations"],
    usedBy: ["Appointment Recovery"],
    kind: "Field service",
  },
  {
    id: "app_growth_crm",
    name: "Growth CRM",
    description: "Campaign records, briefs and contact lists for the Growth workspace.",
    auth: "OAuth · managed connection",
    credentialStatus: "connected",
    lastChecked: "4 min ago",
    permissions: ["Read campaigns", "Read contacts", "Draft campaign note"],
    usedBy: ["Campaign Strategist", "Content Writer", "Proposal Drafter"],
    kind: "CRM",
  },
  {
    id: "app_google_workspace",
    name: "Google Workspace",
    description: "Draft emails and calendar events for approved reports and follow-ups.",
    auth: "OAuth · managed connection",
    credentialStatus: "expired",
    lastChecked: "26 min ago",
    permissions: ["Read calendar", "Draft email"],
    usedBy: ["Campaign Strategist"],
    kind: "Productivity",
  },
  {
    id: "app_helpdesk",
    name: "Helpdesk",
    description: "Support conversations, macros and ticket classification.",
    auth: "API token · managed connection",
    credentialStatus: "connected",
    lastChecked: "2 hrs ago",
    permissions: ["Read tickets", "Apply macro"],
    usedBy: ["Support Triage"],
    kind: "CRM",
  },
];

export const apiKeys: ApiKeyFixture[] = [
  { id: "key_growth_backend", label: "Growth backend", prefix: "sk_live_8f3a…c91d", scope: "Growth project · create, test, deploy, invoke", created: "16 Dec 2026", lastUsed: "4 min ago" },
  { id: "key_ci_smoke", label: "CI smoke tests", prefix: "sk_live_1d90…4be2", scope: "Smoke project · read, run evaluations", created: "12 Dec 2026", lastUsed: "Today, 09:40" },
];

export const webhookEndpoints: WebhookEndpointFixture[] = [
  {
    id: "wh_growth_prod",
    name: "Growth production events",
    url: "https://growth.kasitek.example/hooks/agents",
    events: ["run.completed", "run.failed", "approval.requested"],
    status: "active",
    signingKey: "whsec_••••••••••4d2a",
    createdAt: "16 Dec 2026",
  },
  {
    id: "wh_staging",
    name: "Staging diagnostics",
    url: "https://staging.kasitek.example/hooks/agents",
    events: ["run.failed"],
    status: "paused",
    signingKey: "whsec_••••••••••92b7",
    createdAt: "10 Dec 2026",
  },
];

export const deliveries: DeliveryFixture[] = [
  { id: "del_9f2a", endpointId: "wh_growth_prod", event: "run.failed · run_8492", status: "failed", attempts: 3, at: "Today, 10:43", detail: "HTTP 502 from receiver · last attempt timed out after 8s" },
  { id: "del_91c4", endpointId: "wh_growth_prod", event: "approval.requested · appr_2231", status: "delivered", attempts: 1, at: "Today, 10:42", detail: "HTTP 200 · signed event acknowledged in 180ms" },
  { id: "del_8c77", endpointId: "wh_growth_prod", event: "run.completed · run_8488", status: "delivered", attempts: 1, at: "Today, 09:18", detail: "HTTP 200 · signed event acknowledged in 140ms" },
];

export const approvals: ApprovalFixture[] = [
  {
    id: "appr_2231",
    kind: "workflow",
    title: "Approve weekly campaign budget change",
    agentId: "ag_campaign_strategist",
    agentName: "Campaign Strategist",
    requester: "Growth backend",
    requestedAt: "6 min ago",
    summary: "Increase Q1 retargeting budget from $160 to $240 per week for 14 days. Audience: returning visitors who viewed pricing.",
    impact: "Affects Live v4 after deployment. No spend occurs until the workflow step is approved.",
    status: "pending",
  },
  {
    id: "appr_2228",
    kind: "interaction",
    title: "Choose follow-up channel for 14 stale enquiries",
    agentId: "ag_support_triage",
    agentName: "Support Triage",
    requester: "Support inbox",
    requestedAt: "18 min ago",
    summary: "The agent prepared 14 follow-up drafts. Select email or WhatsApp before any message is queued.",
    impact: "Response is committed once. Selecting a channel does not approve any message.",
    status: "pending",
  },
];

export const runs: RunFixture[] = [
  {
    id: "run_8492",
    agentId: "ag_campaign_strategist",
    status: "failed",
    startedAt: "Today, 10:42",
    duration: "12.4s",
    title: "Weekly performance report",
    summary: "The report was prepared and approved, then failed when drafting an email because the Google Workspace credential expired. No email was sent.",
    steps: [
      { id: "s1", label: "Run started", kind: "model", status: "completed", timing: "0ms", detail: "Growth backend · Campaign Strategist · Live v4" },
      { id: "s2", label: "Read campaign metrics", kind: "tool", status: "completed", timing: "620ms", detail: "analytics.read returned 4 campaigns and 7 days of results." },
      { id: "s3", label: "Draft weekly summary", kind: "model", status: "completed", timing: "2.1s", detail: "Summary cites 3 campaigns; no unsupported claims." },
      { id: "s4", label: "Approval requested", kind: "approval", status: "completed", timing: "4m 12s", detail: "Approved by Mina Patel at 10:42." },
      { id: "s5", label: "Draft report email", kind: "tool", status: "failed", timing: "340ms", detail: "Google Workspace rejected the draft request because the connection credential expired. Payload is redacted; no recipient addresses are shown.", redacted: "{\n  \"tool\": \"google_workspace.draft_email\",\n  \"connection\": \"Google Workspace\",\n  \"status\": 401,\n  \"error\": \"credential_expired\",\n  \"arguments\": \"[redacted]\"\n}" },
      { id: "s6", label: "Retry skipped", kind: "wait", status: "skipped", timing: "—", detail: "The safe path is to reconnect Google Workspace, then retry. No live write occurred." },
    ],
  },
  {
    id: "run_8491",
    agentId: "ag_content_writer",
    status: "completed",
    startedAt: "Today, 10:18",
    duration: "3.1s",
    title: "Draft launch announcement",
    summary: "Completed in playground against Draft v1 with simulated tools.",
    steps: [
      { id: "s1", label: "Run started", kind: "model", status: "completed", timing: "0ms", detail: "Playground draft test" },
      { id: "s2", label: "Read brief", kind: "tool", status: "completed", timing: "180ms", detail: "Simulated response." },
      { id: "s3", label: "Draft content", kind: "model", status: "completed", timing: "2.4s", detail: "Returned two subject lines and one body draft." },
    ],
  },
  {
    id: "run_8488",
    agentId: "ag_support_triage",
    status: "completed",
    startedAt: "Today, 09:18",
    duration: "2.2s",
    title: "Classify billing conversation",
    summary: "Classified as billing dispute and escalated to a human queue.",
    steps: [
      { id: "s1", label: "Run started", kind: "model", status: "completed", timing: "0ms", detail: "API integration · Support Triage · Live v7" },
      { id: "s2", label: "Search support macros", kind: "tool", status: "completed", timing: "220ms", detail: "Matched macro billing-escalation.md" },
      { id: "s3", label: "Apply macro", kind: "tool", status: "completed", timing: "180ms", detail: "Tagged conversation and assigned billing queue." },
    ],
  },
];

export const members: MemberFixture[] = [
  { id: "mem_mina", name: "Mina Patel", email: "mina@kasitek.example", role: "Owner", lastActive: "Now" },
  { id: "mem_daniel", name: "Daniel Okafor", email: "daniel@kasitek.example", role: "Builder", lastActive: "12 min ago" },
  { id: "mem_ada", name: "Ada Lovelace", email: "ada@kasitek.example", role: "Operator", lastActive: "Yesterday" },
];

/**
 * Deterministic 250-agent fixture used for large-list and search measurements.
 * Same schema as the populated agents; no randomness or timestamps from the clock.
 */
export const largeAgents: AgentFixture[] = Array.from({ length: 250 }, (_, index) => {
  const base = agents[index % agents.length]!;
  const projectCycle: Array<string | null> = [null, "Growth", "Support", "Growth", "Support"];
  const project = projectCycle[index % projectCycle.length] ?? null;
  const statusCycle: AgentStatus[] = ["live", "draft", "live_with_changes", "blocked", "live"];
  const status = statusCycle[index % statusCycle.length] ?? "live";
  const number = String(index + 1).padStart(2, "0");
  const liveVersion = status === "draft" ? null : (index % 7) + 1;
  const draftVersion = liveVersion === null ? 1 : liveVersion + (status === "live_with_changes" ? 1 : 0);
  const sourceCycle: AgentFixture["source"][] = ["Console", "Growth", "API"];
  return {
    ...base,
    id: `${base.id}_${String(index + 1).padStart(3, "0")}`,
    name: `${base.name} ${number}`,
    project,
    source: sourceCycle[index % sourceCycle.length] ?? "Console",
    status,
    liveVersion,
    draftVersion,
    draftChanges:
      status === "live_with_changes"
        ? ["Tighten budget guardrail wording", "Add analytics.search_queries tool"]
        : status === "draft"
          ? ["Draft created from fixture"]
          : [],
    updatedAt: `${(index % 47) + 1} min ago`,
    liveDeployedAt: liveVersion === null ? null : "Today, 09:00",
    blocker:
      status === "blocked"
        ? "Field Manager credential expired. Reconnect the application before deploying this draft."
        : undefined,
    lastRun: liveVersion === null ? undefined : { status: "Live version healthy", at: `${(index % 47) + 1} min ago`, duration: "1.1s median" },
    versions:
      liveVersion === null
        ? [
            {
              version: draftVersion,
              status: "candidate",
              createdAt: "Today, 09:00",
              createdBy: "Fixture",
              summary: "Initial draft",
              evidence: "Not tested yet",
            },
          ]
        : [
            {
              version: liveVersion,
              status: "live",
              createdAt: "Today, 09:00",
              createdBy: "Fixture",
              summary: "Stable baseline",
              evidence: "6/6 tests passed",
            },
          ],
  };
});
