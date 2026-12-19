import { useEffect, useMemo, useState } from "react";
import { Activity, Bell, Bot, Plug, Plus, Server } from "lucide-react";
import { useAgentsUi, type FixtureMode, type ViewRole } from "@kasitek/agents-ui/context";
import {
  AppShell,
  Button,
  CommandPalette,
  ShellOptionRow,
  ShellSegmented,
  buildWorkspaceNavGroups,
  workspaceRouteTitle,
  type ShellCommandEntry,
  type ShellIcon,
} from "@kasitek/agents-ui";
import { AgentsRouteView } from "@kasitek/agents-ui/routes";
import { AuthScreen, LoadingScreen, OfflineScreen, ResetPasswordScreen } from "../features/AuthScreen";

function normalizePath(route: string): string {
  const [path] = route.split("?");
  const value = (path ?? "/overview").replace(/\/+$/, "");
  return value === "" ? "/overview" : value;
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
    logout,
    isAdmin,
    permissions,
  } = useAgentsUi();
  const [commandOpen, setCommandOpen] = useState(false);

  const path = normalizePath(route);
  const pendingApprovals = approvals.filter((approval) => approval.status === "pending").length;
  const canCreate = runtimeMode === "fixture" ? role !== "member" : permissions.author;

  useEffect(() => {
    const title = workspaceRouteTitle(route);
    document.title = `${title} — KasiTek Agents`;
  }, [route]);

  const navGroups = useMemo(
    () => buildWorkspaceNavGroups(path, navigate, { pendingApprovals }),
    [navigate, path, pendingApprovals],
  );

  const commandEntries = useMemo<ShellCommandEntry[]>(() => {
    const pages: ShellCommandEntry[] = [
      ...navGroups.flatMap((group) =>
        group.items.map((item) => ({
          id: `nav-${item.id}`,
          label: item.label,
          hint: group.label,
          kind: "Page",
          icon: item.icon as ShellIcon,
          onSelect: item.onSelect,
        })),
      ),
    ];
    const agentEntries: ShellCommandEntry[] = allAgents.map((agent) => ({
      id: `agent-${agent.id}`,
      label: agent.name,
      hint: agent.project ? `${agent.project} · agent` : "Ungrouped · agent",
      kind: "Agent",
      icon: Bot,
      onSelect: () => navigate(`/agents/${agent.id}/overview`),
    }));
    const applicationEntries: ShellCommandEntry[] = allApplications.map((application) => ({
      id: `app-${application.id}`,
      label: application.name,
      hint: "Application",
      kind: "Resource",
      icon: Plug,
      onSelect: () => navigate(`/applications/${application.id}`),
    }));
    const runEntries: ShellCommandEntry[] = runs.map((run) => ({
      id: `run-${run.id}`,
      label: `${run.title} · ${run.id}`,
      hint: run.status === "failed" ? "Failed run" : "Completed run",
      kind: "Activity",
      icon: Activity,
      onSelect: () => navigate(`/activity/${run.id}`),
    }));
    return [...pages, ...agentEntries, ...applicationEntries, ...runEntries];
  }, [allAgents, allApplications, navGroups, navigate, runs]);

  if (runtimeMode === "live" && connectionState === "loading") {
    return <LoadingScreen />;
  }
  if (runtimeMode === "live" && connectionState === "offline") {
    return <OfflineScreen message={loadError} onRetry={() => void bootstrap()} />;
  }
  if (runtimeMode === "live" && path === "/reset-password") {
    return <ResetPasswordScreen />;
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

  const serverContext =
    runtimeMode === "fixture"
      ? {
          icon: <Server size={15} aria-hidden="true" />,
          label: "KasiTek Labs",
          meta: "Fixture workspace",
          tone: "success" as const,
          children: (
            <>
              <div className="shell-popover-label">Preview data</div>
              <ShellOptionRow label="Fixtures">
                <ShellSegmented<FixtureMode>
                  value={fixtureMode}
                  onChange={setFixtureMode}
                  ariaLabel="Fixture data"
                  options={[
                    { value: "populated", label: "Populated" },
                    { value: "empty", label: "Empty" },
                    { value: "large", label: "Large · 250" },
                  ]}
                />
              </ShellOptionRow>
              <ShellOptionRow label="Role">
                <ShellSegmented<ViewRole>
                  value={role}
                  onChange={setRole}
                  ariaLabel="View role"
                  options={[
                    { value: "owner", label: "Owner" },
                    { value: "member", label: "Member" },
                  ]}
                />
              </ShellOptionRow>
            </>
          ),
        }
      : {
          icon: <Server size={15} aria-hidden="true" />,
          label: "KasiTek Labs",
          meta: "Self-hosted",
          tone: "success" as const,
          children: (
            <>
              <div className="shell-popover-label">Workspace</div>
              <p className="shell-option-note">
                <strong>KasiTek Labs</strong>
                <br />
                Self-hosted Agent Server{session?.tenantId ? ` · ${session.tenantId}` : ""}
              </p>
              <p className="shell-option-note">
                Signed in as {sessionName} · {sessionRoleLabel}
              </p>
            </>
          ),
        };

  return (
    <AppShell
      brand={{ name: "KasiTek Agents", product: "Operator console", onSelect: () => navigate("/overview") }}
      navLabel="Console navigation"
      navGroups={navGroups}
      server={serverContext}
      account={{
        name: sessionName,
        detail: sessionRoleLabel,
        title: sessionEmail ? `Account and security · ${sessionEmail}` : "Account and security",
        onSelect: () => navigate("/settings/account"),
      }}
      theme={theme}
      onToggleTheme={() => setTheme(theme === "dark" ? "light" : "dark")}
      onSearch={() => setCommandOpen(true)}
      searchLabel="Search agents, runs and pages"
      searchShortcut="⌘K"
      onSignOut={runtimeMode === "live" ? () => void logout() : undefined}
      headerActions={
        <>
          <button
            type="button"
            className="icon-btn"
            onClick={() => navigate("/approvals")}
            aria-label={pendingApprovals > 0 ? `Approvals · ${pendingApprovals} pending` : "Approvals"}
            title={pendingApprovals > 0 ? `${pendingApprovals} approval${pendingApprovals === 1 ? "" : "s"} pending` : "Approvals"}
          >
            <Bell size={15} />
          </button>
          {canCreate ? (
            <Button variant="primary" onClick={() => navigate("/agents?new=1")}>
              <Plus size={15} />
              New agent
            </Button>
          ) : null}
        </>
      }
      overlay={
        commandOpen ? (
          <CommandPalette
            entries={commandEntries}
            onClose={() => setCommandOpen(false)}
            placeholder="Jump to an agent, run or page…"
          />
        ) : null
      }
      toast={toast}
      onDismissToast={dismissToast}
    >
      <AgentsRouteView route={route} />
    </AppShell>
  );
}
