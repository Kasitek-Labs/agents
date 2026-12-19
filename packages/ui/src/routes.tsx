import { lazy, Suspense } from "react";
import { useAgentsUi } from "./context.js";
import { AgentsDirectory } from "./features/AgentsDirectory.js";
import { AgentDetail } from "./features/AgentDetail.js";
import { OverviewScreen } from "./features/OverviewScreen.js";
import type { MemoryTab } from "./features/MemoryScreen.js";
import type { DeveloperTab } from "./features/DevelopersScreen.js";
import type { SettingsTab } from "./features/SettingsScreen.js";

const ApprovalsScreen = lazy(() => import("./features/ApprovalsScreen.js").then((module) => ({ default: module.ApprovalsScreen })));
const ApplicationsScreen = lazy(() => import("./features/ApplicationsScreen.js").then((module) => ({ default: module.ApplicationsScreen })));
const ApplicationDetail = lazy(() => import("./features/ApplicationsScreen.js").then((module) => ({ default: module.ApplicationDetail })));
const ActivityScreen = lazy(() => import("./features/ActivityScreen.js").then((module) => ({ default: module.ActivityScreen })));
const OperationsScreen = lazy(() => import("./features/ActivityScreen.js").then((module) => ({ default: module.OperationsScreen })));
const RunInspector = lazy(() => import("./features/ActivityScreen.js").then((module) => ({ default: module.RunInspector })));
const DevelopersScreen = lazy(() => import("./features/DevelopersScreen.js").then((module) => ({ default: module.DevelopersScreen })));
const SettingsScreen = lazy(() => import("./features/SettingsScreen.js").then((module) => ({ default: module.SettingsScreen })));
const KnowledgeScreen = lazy(() => import("./features/ResourceScreens.js").then((module) => ({ default: module.KnowledgeScreen })));
const WorkflowsScreen = lazy(() => import("./features/ResourceScreens.js").then((module) => ({ default: module.WorkflowsScreen })));
const EvaluationsScreen = lazy(() => import("./features/ResourceScreens.js").then((module) => ({ default: module.EvaluationsScreen })));
const UsageScreen = lazy(() => import("./features/ResourceScreens.js").then((module) => ({ default: module.UsageScreen })));
const MemoryScreen = lazy(() => import("./features/MemoryScreen.js").then((module) => ({ default: module.MemoryScreen })));

type AgentTab = "overview" | "playground" | "configure" | "activity" | "versions";
const agentTabs: AgentTab[] = ["overview", "playground", "configure", "activity", "versions"];
const developerTabs: DeveloperTab[] = ["quickstart", "api-keys", "webhooks", "documentation"];
const settingsTabs: SettingsTab[] = ["account", "team", "providers", "governance", "system"];

function normalizePath(route: string): string {
  const [path, query] = route.split("?");
  const value = (path ?? "/overview").replace(/\/+$/, "") || "/overview";
  return query ? `${value}?${query}` : value;
}

export function AgentsRouteView({ route }: { route: string }) {
  const { navigate } = useAgentsUi();
  const path = normalizePath(route);
  const [pathname, queryString = ""] = path.split("?");
  const search = new URLSearchParams(queryString);
  const segments = (pathname ?? "/overview").split("/").filter(Boolean);
  const head = segments[0] ?? "overview";

  const screen = (() => {
    switch (head) {
      case "overview":
        return <OverviewScreen />;
      case "agents": {
        const agentId = segments[1];
        if (!agentId) return <AgentsDirectory autoOpenCreate={search.get("new") === "1"} />;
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
            <p>This workspace route does not exist.</p>
            <div className="empty-actions">
              <button type="button" className="btn btn-primary" onClick={() => navigate("/agents")}>
                Back to Agents
              </button>
            </div>
          </div>
        );
    }
  })();

  return (
    <Suspense fallback={<div className="empty-state" role="status"><h3>Loading view…</h3></div>}>
      {screen}
    </Suspense>
  );
}
