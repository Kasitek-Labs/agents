import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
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
  members,
  projects,
  runs as initialRuns,
  webhookEndpoints as initialWebhooks,
  type AgentFixture,
  type ApiKeyFixture,
  type ApplicationFixture,
  type ApprovalFixture,
  type DeliveryFixture,
  type RunFixture,
  type WebhookEndpointFixture,
} from "../data/fixtures";

export type FixtureMode = "populated" | "empty" | "large";
export type ViewRole = "owner" | "member";
export type ThemeMode = "light" | "dark";

interface ToastState {
  id: number;
  message: string;
  tone?: "success" | "info" | "danger";
}

interface ConsoleStore {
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
  deliveries: DeliveryFixture[];
  projects: typeof projects;
  members: typeof members;
  updateAgent: (id: string, patch: Partial<AgentFixture>) => void;
  deployAgent: (id: string) => void;
  rollbackAgent: (id: string, version: number) => void;
  createAgent: (input: { name: string; project: string | null; instructions: string; model: string }) => AgentFixture;
  decideApproval: (id: string, decision: "approved" | "rejected") => void;
  reconnectApplication: (id: string) => void;
  connectApplication: (input: {
    name: string;
    description: string;
    auth: string;
    kind: ApplicationFixture["kind"];
    permissions: string[];
  }) => ApplicationFixture;
  addApiKey: (label: string, scope: string) => { key: ApiKeyFixture; secret: string };
  revokeApiKey: (id: string) => void;
  addWebhook: (input: { name: string; url: string; events: string[] }) => {
    endpoint: WebhookEndpointFixture;
    signingSecret: string;
  };
  toggleWebhookStatus: (id: string) => void;
  replayDelivery: (id: string) => void;
}

const ConsoleContext = createContext<ConsoleStore | null>(null);

function readRoute(): string {
  const hash = window.location.hash.replace(/^#/, "");
  return hash || "/agents";
}

export function ConsoleProvider({ children }: { children: ReactNode }) {
  const [fixtureMode, setFixtureMode] = useState<FixtureMode>("populated");
  const [role, setRole] = useState<ViewRole>("owner");
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const stored = window.localStorage.getItem("kasitek-console-theme");
    if (stored === "light" || stored === "dark") return stored;
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  const [toast, setToast] = useState<ToastState | null>(null);
  const [route, setRoute] = useState(readRoute);
  const [allAgents, setAllAgents] = useState<AgentFixture[]>(initialAgents);
  const [allApplications, setAllApplications] = useState<ApplicationFixture[]>(initialApplications);
  const [allApprovals, setAllApprovals] = useState<ApprovalFixture[]>(initialApprovals);
  const [runs] = useState<RunFixture[]>(initialRuns);
  const [apiKeys, setApiKeys] = useState<ApiKeyFixture[]>(initialApiKeys);
  const [webhooks, setWebhooks] = useState<WebhookEndpointFixture[]>(initialWebhooks);
  const [deliveries, setDeliveries] = useState<DeliveryFixture[]>(initialDeliveries);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem("kasitek-console-theme", theme);
  }, [theme]);

  useEffect(() => {
    const onHashChange = () => setRoute(readRoute());
    window.addEventListener("hashchange", onHashChange);
    if (!window.location.hash) window.history.replaceState(null, "", "#/agents");
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const navigate = useCallback((path: string) => {
    const next = path.startsWith("/") ? path : `/${path}`;
    if (window.location.hash === `#${next}`) {
      setRoute(next);
    } else {
      window.location.hash = next;
    }
  }, []);

  const pushToast = useCallback((message: string, tone: ToastState["tone"] = "success") => {
    setToast({ id: Date.now(), message, tone });
  }, []);

  const updateAgent = useCallback((id: string, patch: Partial<AgentFixture>) => {
    setAllAgents((current) => current.map((agent) => (agent.id === id ? { ...agent, ...patch } : agent)));
  }, []);

  const deployAgent = useCallback((id: string) => {
    setAllAgents((current) =>
      current.map((agent) => {
        if (agent.id !== id) return agent;
        const candidateExists = agent.versions.some((version) => version.version === agent.draftVersion);
        const superseded = agent.versions.map((version) =>
          version.version === agent.draftVersion
            ? { ...version, status: "live" as const, evidence: "6/6 tests passed · deployed just now" }
            : version.status === "live"
              ? { ...version, status: "superseded" as const }
              : version,
        );
        const versions = candidateExists
          ? superseded
          : [
              {
                version: agent.draftVersion,
                status: "live" as const,
                createdAt: "Just now",
                createdBy: "Mina Patel",
                summary: agent.draftChanges[0] ?? "Deployed draft candidate",
                evidence: "6/6 tests passed · deployed just now",
              },
              ...agent.versions.map((version) =>
                version.status === "live" ? { ...version, status: "superseded" as const } : version,
              ),
            ];
        return {
          ...agent,
          status: "live" as const,
          liveVersion: agent.draftVersion,
          draftChanges: [],
          blocker: undefined,
          liveDeployedAt: "Just now",
          updatedAt: "Just now",
          versions,
        };
      }),
    );
  }, []);

  const rollbackAgent = useCallback((id: string, version: number) => {
    setAllAgents((current) =>
      current.map((agent) => {
        if (agent.id !== id) return agent;
        const hasPendingDraft = agent.draftChanges.filter((change) => change !== "Draft created").length > 0;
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
  }, []);

  const createAgent = useCallback(
    (input: { name: string; project: string | null; instructions: string; model: string }) => {
      const id = `ag_${input.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "")}_${Date.now().toString().slice(-4)}`;
      const agent: AgentFixture = {
        id,
        name: input.name.trim() || "Untitled agent",
        project: input.project,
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
      };
      setAllAgents((current) => [agent, ...current]);
      return agent;
    },
    [],
  );

  const decideApproval = useCallback((id: string, decision: "approved" | "rejected") => {
    setAllApprovals((current) =>
      current.map((approval) => (approval.id === id ? { ...approval, status: decision } : approval)),
    );
  }, []);

  const reconnectApplication = useCallback((id: string) => {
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
          return {
            ...agent,
            status: "live_with_changes",
            blocker: undefined,
            updatedAt: "Just now",
          };
        }
        if (id === "app_google_workspace" && agent.blocker?.includes("Google Workspace")) {
          return { ...agent, blocker: undefined };
        }
        return agent;
      }),
    );
  }, []);

  const connectApplication = useCallback(
    (input: {
      name: string;
      description: string;
      auth: string;
      kind: ApplicationFixture["kind"];
      permissions: string[];
    }) => {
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
      };
      setAllApplications((current) => [...current, application]);
      return application;
    },
    [],
  );

  const addApiKey = useCallback((label: string, scope: string) => {
    const suffix = Math.random().toString(36).slice(2, 10);
    const key: ApiKeyFixture = {
      id: `key_${suffix}`,
      label: label.trim() || "Untitled key",
      prefix: `sk_live_${suffix.slice(0, 4)}…${suffix.slice(-4)}`,
      scope,
      created: "Just now",
      lastUsed: "Never",
    };
    setApiKeys((current) => [key, ...current]);
    return { key, secret: `sk_live_${suffix}${Math.random().toString(36).slice(2, 20)}` };
  }, []);

  const revokeApiKey = useCallback((id: string) => {
    setApiKeys((current) => current.filter((key) => key.id !== id));
  }, []);

  const addWebhook = useCallback((input: { name: string; url: string; events: string[] }) => {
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
  }, []);

  const toggleWebhookStatus = useCallback((id: string) => {
    setWebhooks((current) =>
      current.map((webhook) =>
        webhook.id === id
          ? { ...webhook, status: webhook.status === "active" ? "paused" : "active" }
          : webhook,
      ),
    );
  }, []);

  const replayDelivery = useCallback((id: string) => {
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
  }, []);

  const visibleAgents = useMemo(
    () =>
      fixtureMode === "empty" ? [] : fixtureMode === "large" ? largeAgents : allAgents,
    [fixtureMode, allAgents],
  );

  const value = useMemo<ConsoleStore>(
    () => ({
      fixtureMode,
      setFixtureMode,
      role,
      setRole,
      theme,
      setTheme,
      toast,
      pushToast,
      dismissToast: () => setToast(null),
      route,
      navigate,
      agents: visibleAgents,
      allAgents: visibleAgents,
      applications: fixtureMode === "empty" ? [] : allApplications,
      allApplications,
      approvals: fixtureMode === "empty" ? [] : allApprovals,
      allApprovals,
      runs: fixtureMode === "empty" ? [] : runs,
      apiKeys: fixtureMode === "empty" ? [] : apiKeys,
      webhooks: fixtureMode === "empty" ? [] : webhooks,
      deliveries: fixtureMode === "empty" ? [] : deliveries,
      projects,
      members,
      updateAgent,
      deployAgent,
      rollbackAgent,
      createAgent,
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
      fixtureMode,
      role,
      theme,
      toast,
      route,
      navigate,
      pushToast,
      visibleAgents,
      allApplications,
      allApprovals,
      runs,
      apiKeys,
      webhooks,
      deliveries,
      updateAgent,
      deployAgent,
      rollbackAgent,
      createAgent,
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

export function useConsole(): ConsoleStore {
  const value = useContext(ConsoleContext);
  if (!value) throw new Error("useConsole must be used inside ConsoleProvider");
  return value;
}
