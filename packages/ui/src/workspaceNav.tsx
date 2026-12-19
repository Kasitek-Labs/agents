import {
  Activity,
  BarChart3,
  Blocks,
  BookOpen,
  Brain,
  CodeXml,
  House,
  ListChecks,
  Settings,
  ShieldCheck,
  Workflow,
  Bot,
} from "lucide-react";
import type { ShellIcon, ShellNavGroup } from "./shell.js";

export interface WorkspaceNavItemDef {
  id: string;
  label: string;
  path: string;
  icon: ShellIcon;
  match: (path: string) => boolean;
}

export interface WorkspaceNavGroupDef {
  label: string;
  items: WorkspaceNavItemDef[];
}

/** Canonical Agent Server workspace navigation, shared by the Console and KasiTek Nexus. */
export const WORKSPACE_NAV_GROUPS: WorkspaceNavGroupDef[] = [
  {
    label: "",
    items: [
      {
        id: "overview",
        label: "Overview",
        path: "/overview",
        icon: House,
        match: (path) => path === "/overview" || path === "/",
      },
      {
        id: "agents",
        label: "Agents",
        path: "/agents",
        icon: Bot,
        match: (path) => path === "/agents" || path.startsWith("/agents/"),
      },
    ],
  },
  {
    label: "Workspace",
    items: [
      {
        id: "applications",
        label: "Applications",
        path: "/applications",
        icon: Blocks,
        match: (path) => path === "/applications" || path.startsWith("/applications/"),
      },
      { id: "knowledge", label: "Knowledge", path: "/knowledge", icon: BookOpen, match: (path) => path.startsWith("/knowledge") },
      {
        id: "memory",
        label: "Memory",
        path: "/memory/records",
        icon: Brain,
        match: (path) => path === "/memory" || path.startsWith("/memory/"),
      },
      { id: "workflows", label: "Workflows", path: "/workflows", icon: Workflow, match: (path) => path.startsWith("/workflows") },
      {
        id: "approvals",
        label: "Approvals",
        path: "/approvals",
        icon: ShieldCheck,
        match: (path) => path === "/approvals" || path.startsWith("/approvals/"),
      },
    ],
  },
  {
    label: "Monitor",
    items: [
      {
        id: "activity",
        label: "Activity",
        path: "/activity",
        icon: Activity,
        match: (path) =>
          path === "/activity" || path.startsWith("/activity/") || path.startsWith("/operations"),
      },
      { id: "evaluations", label: "Evaluations", path: "/evaluations", icon: ListChecks, match: (path) => path.startsWith("/evaluations") },
      { id: "usage", label: "Usage", path: "/usage", icon: BarChart3, match: (path) => path.startsWith("/usage") },
    ],
  },
  {
    label: "Manage",
    items: [
      {
        id: "developers",
        label: "Developers",
        path: "/developers/quickstart",
        icon: CodeXml,
        match: (path) => path === "/developers" || path.startsWith("/developers/"),
      },
      {
        id: "settings",
        label: "Settings",
        path: "/settings/account",
        icon: Settings,
        match: (path) => path.startsWith("/settings"),
      },
    ],
  },
];

export function buildWorkspaceNavGroups(
  path: string,
  navigate: (path: string) => void,
  options: { pendingApprovals?: number } = {},
): ShellNavGroup[] {
  return WORKSPACE_NAV_GROUPS.map((group, index) => ({
    id: `workspace-${index}`,
    label: group.label,
    collapsible: false,
    items: group.items.map((item) => ({
      id: item.id,
      label: item.label,
      icon: item.icon,
      active: item.match(path),
      count: item.id === "approvals" ? options.pendingApprovals : undefined,
      onSelect: () => navigate(item.path),
    })),
  }));
}

export function workspaceRouteTitle(route: string): string {
  const [rawPath] = route.split("?");
  const path = (rawPath ?? "/overview").replace(/\/+$/, "") || "/overview";
  const segments = path.split("/").filter(Boolean);
  const head = segments[0] ?? "overview";
  switch (head) {
    case "overview":
      return "Overview";
    case "agents":
      return segments[1] ? "Agent" : "Agents";
    case "approvals":
      return "Approvals";
    case "applications":
      return segments[1] ? "Application" : "Applications";
    case "knowledge":
      return "Knowledge";
    case "workflows":
      return "Workflows";
    case "memory":
      return "Memory";
    case "activity":
      return segments[1] ? "Run" : "Activity";
    case "operations":
      return "Operations";
    case "evaluations":
      return "Evaluations";
    case "usage":
      return "Usage";
    case "developers":
      return "Developers";
    case "settings":
      return "Settings";
    default:
      return "Console";
  }
}
