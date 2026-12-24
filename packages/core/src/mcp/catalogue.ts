import { oauthFamilyForCatalogueId } from "./oauth-apps.js";
import type { McpCatalogueEntry } from "./types.js";

export const MCP_CATALOGUE: readonly McpCatalogueEntry[] = [
  {
    id: "linear",
    name: "Linear",
    description: "Search and manage issues, projects, and cycles.",
    category: "Productivity",
    serverUrl: "https://mcp.linear.app/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://linear.app/docs/mcp",
    risk: "medium",
    requiresSetup: false,
    icon: { text: "L", color: "#5e6ad2" },
  },
  {
    id: "notion",
    name: "Notion",
    description: "Search pages and databases, and create or update content.",
    category: "Productivity",
    serverUrl: "https://mcp.notion.com/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://developers.notion.com/guides/mcp/get-started-with-mcp",
    risk: "medium",
    requiresSetup: false,
    icon: { text: "N", color: "#111111" },
  },
  {
    id: "sentry",
    name: "Sentry",
    description: "Inspect issues, events, traces, and project health.",
    category: "Developer",
    serverUrl: "https://mcp.sentry.dev/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://docs.sentry.io/product/sentry-mcp/",
    risk: "medium",
    requiresSetup: false,
    icon: { text: "S", color: "#362d59" },
  },
  {
    id: "atlassian",
    name: "Atlassian",
    description: "Work with Jira, Confluence, and Compass.",
    category: "Developer",
    serverUrl: "https://mcp.atlassian.com/v2/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl:
      "https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server",
    risk: "medium",
    requiresSetup: false,
    icon: { text: "A", color: "#0052cc" },
  },
  {
    id: "stripe",
    name: "Stripe",
    description: "Query payments, customers, invoices, and products.",
    category: "Data & payments",
    serverUrl: "https://mcp.stripe.com",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://docs.stripe.com/mcp",
    risk: "high",
    requiresSetup: false,
    icon: { text: "S", color: "#635bff" },
  },
  {
    id: "github",
    name: "GitHub",
    description: "Triage issues, pull requests, CI, and repositories.",
    category: "Developer",
    serverUrl: "https://api.githubcopilot.com/mcp/",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl:
      "https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/customize-copilot/extend-copilot-with-tools-and-context/set-up-the-github-mcp-server",
    risk: "high",
    requiresSetup: true,
    setupNote: "Requires GitHub Copilot access. Configure a GitHub OAuth app in Settings → OAuth apps or use a bearer connection with a personal access token.",
    icon: { text: "G", color: "#24292f" },
  },
  {
    id: "slack",
    name: "Slack",
    description: "Search conversations, read channels, and send messages.",
    category: "Communication",
    serverUrl: "https://mcp.slack.com/mcp",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl: "https://docs.slack.dev/ai/slack-mcp-server",
    risk: "high",
    requiresSetup: true,
    setupNote: "Configure a Slack OAuth app with the MCP feature enabled in Settings → OAuth apps.",
    icon: { text: "S", color: "#4a154b" },
  },
  {
    id: "google-drive",
    name: "Google Drive",
    description: "Find, read, and manage Drive files.",
    category: "Productivity",
    serverUrl: "https://drivemcp.googleapis.com/mcp/v1",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    risk: "high",
    requiresSetup: true,
    setupNote: "Requires a Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled. Register the callback URL shown in Settings → OAuth apps.",
    icon: { text: "D", color: "#4285f4" },
  },
  {
    id: "gmail",
    name: "Gmail",
    description: "Search, read, and compose email.",
    category: "Communication",
    serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    risk: "high",
    requiresSetup: true,
    setupNote: "Requires a Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled. Register the callback URL shown in Settings → OAuth apps.",
    icon: { text: "M", color: "#ea4335" },
  },
  {
    id: "google-calendar",
    name: "Google Calendar",
    description: "Read calendars and manage events.",
    category: "Productivity",
    serverUrl: "https://calendarmcp.googleapis.com/mcp/v1",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    risk: "high",
    requiresSetup: true,
    setupNote: "Requires a Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled. Register the callback URL shown in Settings → OAuth apps.",
    icon: { text: "C", color: "#4285f4" },
  },
  {
    id: "asana",
    name: "Asana",
    description: "Manage projects, tasks, and team work.",
    category: "Productivity",
    serverUrl: "https://mcp.asana.com/v2/mcp",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl: "https://developers.asana.com/docs/using-asanas-mcp-server",
    risk: "high",
    requiresSetup: true,
    setupNote: "Configure an Asana OAuth app in Settings → OAuth apps.",
    icon: { text: "A", color: "#f06a6a" },
  },
  {
    id: "vercel",
    name: "Vercel",
    description: "Inspect projects, deployments, logs, and analytics.",
    category: "Developer",
    serverUrl: "https://mcp.vercel.com",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://vercel.com/docs/mcp/vercel-mcp",
    risk: "medium",
    requiresSetup: false,
    icon: { text: "V", color: "#000000" },
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    description: "Manage Workers, KV, R2, D1, and DNS resources.",
    category: "Developer",
    serverUrl: "https://mcp.cloudflare.com/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://developers.cloudflare.com/agents/model-context-protocol/",
    risk: "high",
    requiresSetup: false,
    icon: { text: "C", color: "#f38020" },
  },
  {
    id: "neon",
    name: "Neon",
    description: "Manage Postgres projects, branches, and databases.",
    category: "Developer",
    serverUrl: "https://mcp.neon.tech/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://neon.com/docs/ai/neon-mcp-server",
    risk: "high",
    requiresSetup: false,
    icon: { text: "N", color: "#00e599" },
  },
  {
    id: "posthog",
    name: "PostHog",
    description: "Query product analytics, flags, and experiments.",
    category: "Developer",
    serverUrl: "https://mcp.posthog.com/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://posthog.com/docs/model-context-protocol",
    risk: "medium",
    requiresSetup: false,
    icon: { text: "P", color: "#1d4aff" },
  },
  {
    id: "gitlab",
    name: "GitLab",
    description: "Work with projects, merge requests, issues, and pipelines.",
    category: "Developer",
    serverUrl: "https://gitlab.com/api/v4/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://docs.gitlab.com/user/model_context_protocol/",
    risk: "high",
    requiresSetup: false,
    icon: { text: "G", color: "#fc6d26" },
  },
  {
    id: "datadog",
    name: "Datadog",
    description: "Search logs, metrics, monitors, and incidents.",
    category: "Developer",
    serverUrl: "https://mcp.datadoghq.com/v1/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://docs.datadoghq.com/mcp_server/",
    risk: "high",
    requiresSetup: false,
    icon: { text: "D", color: "#632ca6" },
  },
  {
    id: "hubspot",
    name: "HubSpot",
    description: "Search and manage CRM contacts, companies, deals, and tickets.",
    category: "CRM & Support",
    serverUrl: "https://mcp.hubspot.com",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://developers.hubspot.com/docs/guides/apps/mcp/overview",
    risk: "high",
    requiresSetup: false,
    icon: { text: "H", color: "#ff7a59" },
  },
  {
    id: "paypal",
    name: "PayPal",
    description: "Query payments, invoices, subscriptions, and disputes.",
    category: "Data & payments",
    serverUrl: "https://mcp.paypal.com/mcp",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl: "https://developer.paypal.com/community/blog/paypal-mcp-server/",
    risk: "high",
    requiresSetup: true,
    setupNote: "Configure a PayPal OAuth app with MCP features enabled in Settings → OAuth apps.",
    icon: { text: "P", color: "#003087" },
  },
  {
    id: "clickup",
    name: "ClickUp",
    description: "Manage tasks, docs, spaces, and time tracking.",
    category: "Productivity",
    serverUrl: "https://mcp.clickup.com/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://help.clickup.com/hc/en-us/articles/42911096375831-ClickUp-MCP",
    risk: "high",
    requiresSetup: false,
    icon: { text: "C", color: "#7b68ee" },
  },
  {
    id: "monday",
    name: "monday.com",
    description: "Manage boards, items, workspaces, and updates.",
    category: "Productivity",
    serverUrl: "https://mcp.monday.com/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://developer.monday.com/apps/docs/mondaycom-mcp",
    risk: "high",
    requiresSetup: false,
    icon: { text: "M", color: "#ff3d57" },
  },
  {
    id: "airtable",
    name: "Airtable",
    description: "Search, read, and update bases, tables, and records.",
    category: "Productivity",
    serverUrl: "https://mcp.airtable.com/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://support.airtable.com/docs/airtable-mcp-server",
    risk: "high",
    requiresSetup: false,
    icon: { text: "A", color: "#18bfff" },
  },
  {
    id: "box",
    name: "Box",
    description: "Search and manage files, folders, and Box AI content.",
    category: "Productivity",
    serverUrl: "https://mcp.box.com",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl: "https://developer.box.com/guides/box-mcp/remote/",
    risk: "high",
    requiresSetup: true,
    setupNote: "Configure a Box OAuth app for the remote MCP server in Settings → OAuth apps and register the callback URL shown there.",
    icon: { text: "B", color: "#0061d5" },
  },
  {
    id: "zapier",
    name: "Zapier",
    description: "Connect to thousands of apps through Zapier automations.",
    category: "Automation",
    serverUrl: "https://mcp.zapier.com/api/mcp/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://docs.zapier.com/mcp/home",
    risk: "high",
    requiresSetup: false,
    icon: { text: "Z", color: "#ff4f00" },
  },
];

export function catalogueVerification(entry: McpCatalogueEntry): string[] {
  return [
    ...(entry.requiresSetup
      ? ["Create the provider OAuth app and register the callback URL."]
      : []),
    "Connect with OAuth and complete the provider consent screen.",
    "Confirm tools/list returns the expected tools.",
    "Call one read-only tool and verify the result.",
    "Disconnect and reconnect to confirm credentials refresh.",
  ];
}

export function catalogueEntry(id: string): McpCatalogueEntry | undefined {
  return MCP_CATALOGUE.find((entry) => entry.id === id);
}

export function validateCatalogue(entries: readonly McpCatalogueEntry[] = MCP_CATALOGUE): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id)) problems.push(`duplicate catalogue id: ${entry.id}`);
    ids.add(entry.id);
    if (!entry.name.trim()) problems.push(`${entry.id}: name is required`);
    if (!entry.description.trim()) problems.push(`${entry.id}: description is required`);
    if (!entry.category.trim()) problems.push(`${entry.id}: category is required`);
    if (!entry.icon.text.trim()) problems.push(`${entry.id}: icon text is required`);
    try {
      const url = new URL(entry.serverUrl);
      if (url.protocol !== "https:") problems.push(`${entry.id}: serverUrl must be https`);
      if (!url.pathname || url.pathname === "/") {
        // A root MCP URL is valid, but the endpoint should still be explicit.
      }
    } catch {
      problems.push(`${entry.id}: serverUrl is not a valid URL`);
    }
    if (entry.auth === "oauth" && entry.registration === "pre_registered") {
      if (!entry.setupNote) {
        problems.push(`${entry.id}: pre-registered OAuth entries need setupNote`);
      }
      if (!oauthFamilyForCatalogueId(entry.id)) {
        problems.push(`${entry.id}: pre-registered OAuth entries must map to an official OAuth app family`);
      }
    }
    if (entry.requiresSetup && !entry.setupNote) {
      problems.push(`${entry.id}: requiresSetup entries need setupNote`);
    }
  }
  return problems;
}
