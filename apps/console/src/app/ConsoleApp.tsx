import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  BookOpen,
  BookText,
  Bot,
  CheckCircle2,
  ChevronRight,
  CornerDownLeft,
  Database,
  FlaskConical,
  Info,
  KeyRound,
  LogOut,
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Rocket,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  Webhook,
  Workflow,
  X,
  type LucideIcon,
} from "lucide-react";
import { useAgentsUi, type FixtureMode, type ViewRole } from "@kasitek/agents-ui/context";
import { Avatar, cx } from "@kasitek/agents-ui";
import { AgentsDirectory } from "@kasitek/agents-ui/features/AgentsDirectory";
import { AgentDetail } from "@kasitek/agents-ui/features/AgentDetail";
import { AuthScreen, LoadingScreen, OfflineScreen } from "../features/AuthScreen";
import type { DeveloperTab } from "@kasitek/agents-ui/features/DevelopersScreen";
import type { SettingsTab } from "@kasitek/agents-ui/features/SettingsScreen";
import type { MemoryTab } from "@kasitek/agents-ui/features/MemoryScreen";

// Core agent journey stays eager; rarely visited operational slices are lazy-loaded.
const ApprovalsScreen = lazy(() => import("@kasitek/agents-ui/features/ApprovalsScreen").then((module) => ({ default: module.ApprovalsScreen })));
const ApplicationsScreen = lazy(() => import("@kasitek/agents-ui/features/ApplicationsScreen").then((module) => ({ default: module.ApplicationsScreen })));
const ApplicationDetail = lazy(() => import("@kasitek/agents-ui/features/ApplicationsScreen").then((module) => ({ default: module.ApplicationDetail })));
const ActivityScreen = lazy(() => import("@kasitek/agents-ui/features/ActivityScreen").then((module) => ({ default: module.ActivityScreen })));
const OperationsScreen = lazy(() => import("@kasitek/agents-ui/features/ActivityScreen").then((module) => ({ default: module.OperationsScreen })));
const RunInspector = lazy(() => import("@kasitek/agents-ui/features/ActivityScreen").then((module) => ({ default: module.RunInspector })));
const DevelopersScreen = lazy(() => import("@kasitek/agents-ui/features/DevelopersScreen").then((module) => ({ default: module.DevelopersScreen })));
const SettingsScreen = lazy(() => import("@kasitek/agents-ui/features/SettingsScreen").then((module) => ({ default: module.SettingsScreen })));
const KnowledgeScreen = lazy(() => import("@kasitek/agents-ui/features/ResourceScreens").then((module) => ({ default: module.KnowledgeScreen })));
const WorkflowsScreen = lazy(() => import("@kasitek/agents-ui/features/ResourceScreens").then((module) => ({ default: module.WorkflowsScreen })));
const EvaluationsScreen = lazy(() => import("@kasitek/agents-ui/features/ResourceScreens").then((module) => ({ default: module.EvaluationsScreen })));
const UsageScreen = lazy(() => import("@kasitek/agents-ui/features/ResourceScreens").then((module) => ({ default: module.UsageScreen })));
const MemoryScreen = lazy(() => import("@kasitek/agents-ui/features/MemoryScreen").then((module) => ({ default: module.MemoryScreen })));

interface NavItemDef {
  id: string;
  label: string;
  path: string;
  icon: LucideIcon;
  match: (route: string) => boolean;
  count?: number;
}

interface NavGroup {
  label: string;
  items: NavItemDef[];
}

interface CommandEntry {
  id: string;
  label: string;
  hint: string;
  kind: string;
  icon: LucideIcon;
  path: string;
}

type AgentTab = "overview" | "playground" | "configure" | "activity" | "versions";
const agentTabs: AgentTab[] = ["overview", "playground", "configure", "activity", "versions"];

const developerTabs: DeveloperTab[] = ["quickstart", "api-keys", "webhooks", "documentation"];
const settingsTabs: SettingsTab[] = ["account", "team", "providers", "governance", "system"];

function normalizePath(route: string): string {
  const [path] = route.split("?");
  const value = (path ?? "/agents").replace(/\/+$/, "");
  return value === "" ? "/agents" : value;
}

export function ConsoleApp() {
  const {
    route,
    navigate,
    theme,
    setTheme,
    role,
    setRole,
    fixtureMode,
    setFixtureMode,
    allAgents,
    allApplications,
    approvals,
    runs,
    toast,
    dismissToast,
    runtimeMode,
    connectionState,
    session,
    loadError,
    bootstrap,
    refresh,
    logout,
    isAdmin,
    permissions,
  } = useAgentsUi();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);

  const path = normalizePath(route);
  const segments = path.split("/").filter(Boolean);
  const head = segments[0] ?? "agents";
  const pendingApprovals = approvals.filter((approval) => approval.status === "pending").length;

  useEffect(() => {
    setMobileNavOpen(false);
  }, [route]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandOpen((current) => !current);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const navGroups: NavGroup[] = useMemo(
    () => [
      {
        label: "Workspace",
        items: [
          {
            id: "agents",
            label: "Agents",
            path: "/agents",
            icon: Bot,
            match: (current) => current === "/agents" || current.startsWith("/agents/"),
          },
          {
            id: "approvals",
            label: "Approvals",
            path: "/approvals",
            icon: ShieldCheck,
            match: (current) => current === "/approvals" || current.startsWith("/approvals/"),
            count: pendingApprovals,
          },
        ],
      },
      {
        label: "Resources",
        items: [
          {
            id: "applications",
            label: "Applications",
            path: "/applications",
            icon: Plug,
            match: (current) => current === "/applications" || current.startsWith("/applications/"),
          },
          {
            id: "knowledge",
            label: "Knowledge",
            path: "/knowledge",
            icon: BookOpen,
            match: (current) => current.startsWith("/knowledge"),
          },
          {
            id: "workflows",
            label: "Workflows",
            path: "/workflows",
            icon: Workflow,
            match: (current) => current.startsWith("/workflows"),
          },
          {
            id: "memory",
            label: "Memory",
            path: "/memory/records",
            icon: Database,
            match: (current) => current === "/memory" || current.startsWith("/memory/"),
          },
        ],
      },
      {
        label: "Observability",
        items: [
          {
            id: "activity",
            label: "Activity",
            path: "/activity",
            icon: Activity,
            match: (current) =>
              current === "/activity" ||
              current.startsWith("/activity/") ||
              current.startsWith("/operations"),
          },
          {
            id: "evaluations",
            label: "Evaluations",
            path: "/evaluations",
            icon: FlaskConical,
            match: (current) => current.startsWith("/evaluations"),
          },
          {
            id: "usage",
            label: "Usage",
            path: "/usage",
            icon: BarChart3,
            match: (current) => current.startsWith("/usage"),
          },
        ],
      },
      {
        label: "Developers",
        items: [
          {
            id: "quickstart",
            label: "Quickstart",
            path: "/developers/quickstart",
            icon: Rocket,
            match: (current) => current === "/developers" || current === "/developers/quickstart",
          },
          {
            id: "api-keys",
            label: "API keys",
            path: "/developers/api-keys",
            icon: KeyRound,
            match: (current) => current.startsWith("/developers/api-keys"),
          },
          {
            id: "webhooks",
            label: "Webhooks",
            path: "/developers/webhooks",
            icon: Webhook,
            match: (current) => current.startsWith("/developers/webhooks"),
          },
          {
            id: "documentation",
            label: "Documentation",
            path: "/developers/documentation",
            icon: BookText,
            match: (current) => current.startsWith("/developers/documentation"),
          },
        ],
      },
    ],
    [pendingApprovals],
  );

  const settingsItem: NavItemDef = {
    id: "settings",
    label: "Settings",
    path: "/settings/account",
    icon: Settings,
    match: (current) => current.startsWith("/settings"),
  };

  useEffect(() => {
    const titleByHead: Record<string, string> = {
      agents: "Agents",
      approvals: "Approvals",
      applications: "Applications",
      knowledge: "Knowledge",
      workflows: "Workflows",
      memory: "Memory",
      activity: "Activity",
      operations: "Operations",
      evaluations: "Evaluations",
      usage: "Usage",
      developers: "Developers",
      settings: "Settings",
    };
    const title = titleByHead[head] ?? "Console";
    document.title = `${title} — KasiTek Agents`;
  }, [head]);

  const commandEntries = useMemo<CommandEntry[]>(() => {
    const pages: CommandEntry[] = [
      ...navGroups.flatMap((group) =>
        group.items.map((item) => ({
          id: `nav-${item.id}`,
          label: item.label,
          hint: group.label,
          kind: "Page",
          icon: item.icon,
          path: item.path,
        })),
      ),
      {
        id: "nav-settings",
        label: "Settings",
        hint: "Workspace",
        kind: "Page",
        icon: Settings,
        path: "/settings/account",
      },
    ];
    const agentEntries: CommandEntry[] = allAgents.map((agent) => ({
      id: `agent-${agent.id}`,
      label: agent.name,
      hint: agent.project ? `${agent.project} · agent` : "Ungrouped · agent",
      kind: "Agent",
      icon: Bot,
      path: `/agents/${agent.id}/overview`,
    }));
    const applicationEntries: CommandEntry[] = allApplications.map((application) => ({
      id: `app-${application.id}`,
      label: application.name,
      hint: "Application",
      kind: "Resource",
      icon: Plug,
      path: `/applications/${application.id}`,
    }));
    const runEntries: CommandEntry[] = runs.map((run) => ({
      id: `run-${run.id}`,
      label: `${run.title} · ${run.id}`,
      hint: run.status === "failed" ? "Failed run" : "Completed run",
      kind: "Activity",
      icon: Activity,
      path: `/activity/${run.id}`,
    }));
    return [...pages, ...agentEntries, ...applicationEntries, ...runEntries];
  }, [allAgents, allApplications, navGroups, runs]);

  const renderScreen = () => {
    switch (head) {
      case "agents": {
        const agentId = segments[1];
        if (!agentId) return <AgentsDirectory />;
        const rawTab = segments[2] as AgentTab | undefined;
        const tab: AgentTab = rawTab && agentTabs.includes(rawTab) ? rawTab : "overview";
        return <AgentDetail agentId={decodeURIComponent(agentId)} tab={tab} />;
      }
      case "approvals":
        return <ApprovalsScreen />;
      case "applications": {
        const applicationId = segments[1];
        if (!applicationId) return <ApplicationsScreen />;
        return <ApplicationDetail applicationId={decodeURIComponent(applicationId)} />;
      }
      case "knowledge":
        return <KnowledgeScreen />;
      case "workflows":
        return <WorkflowsScreen />;
      case "memory": {
        const rawTab = segments[1];
        const tab: MemoryTab =
          rawTab === "categories" || rawTab === "bindings" || rawTab === "stores" || rawTab === "records"
            ? rawTab
            : "records";
        return <MemoryScreen tab={tab} />;
      }
      case "activity": {
        const runId = segments[1];
        if (!runId) return <ActivityScreen />;
        return <RunInspector runId={decodeURIComponent(runId)} />;
      }
      case "operations":
        return <OperationsScreen />;
      case "evaluations":
        return <EvaluationsScreen />;
      case "usage":
        return <UsageScreen />;
      case "developers": {
        const rawTab = segments[1];
        const tab: DeveloperTab =
          rawTab && developerTabs.includes(rawTab as DeveloperTab) ? (rawTab as DeveloperTab) : "quickstart";
        return <DevelopersScreen tab={tab} />;
      }
      case "settings": {
        const rawTab = segments[1];
        const tab: SettingsTab =
          rawTab && settingsTabs.includes(rawTab as SettingsTab) ? (rawTab as SettingsTab) : "account";
        return <SettingsScreen tab={tab} />;
      }
      default:
        return (
          <div className="empty-state">
            <h3>Page not found</h3>
            <p>This console route does not exist in the prototype.</p>
            <div className="empty-actions">
              <button type="button" className="btn btn-primary" onClick={() => navigate("/agents")}>
                Back to Agents
              </button>
            </div>
          </div>
        );
    }
  };

  const toggleTheme = () => setTheme(theme === "dark" ? "light" : "dark");

  const renderNavItem = (item: NavItemDef, activeOverride?: boolean) => {
    const Icon = item.icon;
    const active = activeOverride ?? item.match(path);
    return (
      <button
        key={item.id}
        type="button"
        className={cx("nav-item", active && "active")}
        aria-current={active ? "page" : undefined}
        title={sidebarCollapsed ? item.label : undefined}
        onClick={() => navigate(item.path)}
      >
        <Icon size={16} aria-hidden="true" />
        <span>{item.label}</span>
        {typeof item.count === "number" && item.count > 0 ? (
          <span className="nav-count" aria-label={`${item.count} pending`}>
            {item.count}
          </span>
        ) : null}
      </button>
    );
  };

  if (runtimeMode === "live" && connectionState === "loading") {
    return <LoadingScreen />;
  }
  if (runtimeMode === "live" && connectionState === "offline") {
    return <OfflineScreen message={loadError} onRetry={() => void bootstrap()} />;
  }
  if (runtimeMode === "live" && connectionState === "unauthenticated") {
    return <AuthScreen />;
  }

  const sessionName =
    session?.displayName?.trim() || session?.email?.split("@")[0] || (isAdmin ? "Workspace owner" : "Workspace member");
  const sessionEmail = session?.email ?? (runtimeMode === "fixture" ? "mina@kasitek.example" : session?.principalId ?? "");
  const sessionRoleLabel =
    runtimeMode === "fixture"
      ? role === "owner"
        ? "Owner"
        : "Member · view only"
      : isAdmin
        ? "Owner / admin"
        : permissions.author
          ? "Builder"
          : "Member · view only";

  return (
    <div className={cx("console-shell", sidebarCollapsed && "sidebar-collapsed")}>
      {mobileNavOpen ? (
        <div
          className="sidebar-backdrop"
          role="presentation"
          onClick={() => setMobileNavOpen(false)}
        />
      ) : null}
      <aside className={cx("sidebar", mobileNavOpen && "mobile-open")} aria-label="Console navigation">
        <div className="sidebar-head">
          <div className="brand-row">
            <div className="brand">
              <span className="brand-mark" aria-hidden="true">K</span>
              <span className="brand-text">KasiTek Agents</span>
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setSidebarCollapsed((current) => !current)}
              aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
              title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            >
              {sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
            </button>
          </div>
          <div className="workspace-switcher" title={session ? `Workspace ${session.tenantId}` : "Workspace"}>
            <span className="workspace-avatar" aria-hidden="true">KL</span>
            <span className="ws-copy">
              <span className="ws-label">KasiTek Labs</span>
              <span className="ws-sub">Self-hosted workspace</span>
            </span>
          </div>
        </div>
        <nav className="sidebar-scroll" aria-label="Primary">
          {navGroups.map((group) => (
            <div key={group.label} className="nav-section">
              <span className="nav-label">{group.label}</span>
              {group.items.map((item) => renderNavItem(item))}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          {renderNavItem(settingsItem)}
          <button
            type="button"
            className="account-chip"
            style={{ border: 0, background: "transparent", width: "100%", textAlign: "left" }}
            title={sessionEmail ? `Account and security · ${sessionEmail}` : "Account and security"}
            onClick={() => navigate("/settings/account")}
          >
            <Avatar name={sessionName} />
            <span className="account-copy" style={{ minWidth: 0 }}>
              <span className="account-name">{sessionName}</span>
              <span className="account-role">{sessionRoleLabel}</span>
            </span>
          </button>
          {runtimeMode === "live" ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm signout-button"
              onClick={() => void logout()}
              title="Sign out"
            >
              <LogOut size={14} />
              <span>Sign out</span>
            </button>
          ) : null}
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <button
            type="button"
            className="icon-btn mobile-menu-btn"
            onClick={() => setMobileNavOpen(true)}
            aria-label="Open navigation"
          >
            <Menu size={19} />
          </button>
          <button
            type="button"
            className="topbar-search"
            onClick={() => setCommandOpen(true)}
            aria-label="Search agents, runs and pages"
          >
            <Search size={15} />
            <span>Search agents, runs and pages</span>
            <kbd>⌘K</kbd>
          </button>
          <div className="topbar-spacer" />
          <div className="topbar-actions">
            {runtimeMode === "fixture" ? (
              <div className="prototype-controls" aria-label="Prototype fixture controls">
                <label htmlFor="fixture-mode">Fixtures</label>
                <select
                  id="fixture-mode"
                  value={fixtureMode}
                  onChange={(event) => setFixtureMode(event.target.value as FixtureMode)}
                >
                  <option value="populated">Populated</option>
                  <option value="empty">Empty</option>
                  <option value="large">Large · 250</option>
                </select>
                <label htmlFor="view-role">Role</label>
                <select
                  id="view-role"
                  value={role}
                  onChange={(event) => setRole(event.target.value as ViewRole)}
                >
                  <option value="owner">Owner</option>
                  <option value="member">Member</option>
                </select>
              </div>
            ) : (
              <button
                type="button"
                className="icon-btn"
                onClick={() => void refresh()}
                aria-label="Refresh workspace data"
                title="Refresh workspace data"
              >
                <RefreshCw size={16} />
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              onClick={toggleTheme}
              aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
              title={theme === "dark" ? "Light theme" : "Dark theme"}
            >
              {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
            </button>
          </div>
        </header>
        <main className="page">
          <Suspense
            fallback={
              <div className="empty-state" role="status">
                <h3>Loading console view…</h3>
              </div>
            }
          >
            {renderScreen()}
          </Suspense>
        </main>
      </div>

      {commandOpen ? (
        <CommandPalette
          entries={commandEntries}
          onClose={() => setCommandOpen(false)}
          onSelect={(entry) => {
            setCommandOpen(false);
            navigate(entry.path);
          }}
        />
      ) : null}

      {toast ? (
        <div className="toast-region" role="status" aria-live="polite">
          <div className={cx("toast", toast.tone === "danger" ? "toast-danger" : "toast-success")}>
            {toast.tone === "danger" ? (
              <AlertTriangle size={16} aria-hidden="true" />
            ) : toast.tone === "info" ? (
              <Info size={16} aria-hidden="true" />
            ) : (
              <CheckCircle2 size={16} aria-hidden="true" />
            )}
            <span>{toast.message}</span>
            <button type="button" onClick={dismissToast} aria-label="Dismiss notification">
              <X size={15} />
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function CommandPalette({
  entries,
  onClose,
  onSelect,
}: {
  entries: CommandEntry[];
  onClose: () => void;
  onSelect: (entry: CommandEntry) => void;
}) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries.slice(0, 14);
    return entries
      .filter(
        (entry) =>
          entry.label.toLowerCase().includes(q) ||
          entry.hint.toLowerCase().includes(q) ||
          entry.kind.toLowerCase().includes(q),
      )
      .slice(0, 18);
  }, [entries, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const activeIndex = filtered.length === 0 ? -1 : Math.min(selectedIndex, filtered.length - 1);

  return (
    <div className="command-layer" role="presentation" onMouseDown={onClose}>
      <div
        className="command-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="command-input-wrap">
          <Search size={16} color="var(--muted)" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Jump to an agent, run or page…"
            aria-label="Search commands"
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setSelectedIndex((current) => Math.min(current + 1, Math.max(filtered.length - 1, 0)));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setSelectedIndex((current) => Math.max(current - 1, 0));
              } else if (event.key === "Enter" && activeIndex >= 0) {
                event.preventDefault();
                const entry = filtered[activeIndex];
                if (entry) onSelect(entry);
              }
            }}
          />
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close command palette">
            <X size={16} />
          </button>
        </div>
        <div className="command-results">
          {filtered.length === 0 ? (
            <div className="command-empty">
              <p>No matches for “{query}”. Try an agent name, run ID or page.</p>
            </div>
          ) : (
            filtered.map((entry, index) => {
              const Icon = entry.icon;
              return (
                <button
                  key={entry.id}
                  type="button"
                  className={cx("command-item", index === activeIndex && "selected")}
                  onMouseEnter={() => setSelectedIndex(index)}
                  onClick={() => onSelect(entry)}
                >
                  <Icon size={15} aria-hidden="true" />
                  <span>{entry.label}</span>
                  <span className="cmd-kind">{entry.hint}</span>
                </button>
              );
            })
          )}
        </div>
        <div
          className="row-between"
          style={{ padding: "9px 14px", borderTop: "1px solid var(--line)", fontSize: 11.5, color: "var(--muted)" }}
        >
          <span className="row" style={{ gap: 5 }}>
            <ChevronRight size={12} /> {filtered.length} result{filtered.length === 1 ? "" : "s"}
          </span>
          <span className="row" style={{ gap: 5 }}>
            <CornerDownLeft size={12} /> Open · Esc to close
          </span>
        </div>
      </div>
    </div>
  );
}
