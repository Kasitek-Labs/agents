import { oauthFamilyForCatalogueId } from "./oauth-apps.js";
import type { McpCuratedRegistryMapping } from "./registry-types.js";
import type { McpCatalogueEntry } from "./types.js";

export type McpCatalogueHosting = "hosted" | "self_hosted";

export interface McpCatalogueEntryWithMetadata extends McpCatalogueEntry {
  hosting: McpCatalogueHosting;
  prerequisites: readonly string[];
}

export const MCP_CATALOGUE: readonly McpCatalogueEntryWithMetadata[] = [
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
    hosting: "hosted",
    prerequisites: ["Linear account with OAuth consent access."],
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
    hosting: "hosted",
    prerequisites: ["Notion workspace account with OAuth consent access."],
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
    hosting: "hosted",
    prerequisites: ["Sentry account with OAuth consent access."],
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
    hosting: "hosted",
    prerequisites: ["Atlassian account with access to Jira, Confluence, or Compass."],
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
    hosting: "hosted",
    prerequisites: ["Stripe account with OAuth consent access."],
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
    setupNote: "Requires GitHub Copilot access. Configure a GitHub OAuth app in Connections → OAuth apps or use a bearer connection with a personal access token.",
    hosting: "hosted",
    prerequisites: [
      "GitHub Copilot access.",
      "GitHub OAuth app configured in Connections → OAuth apps, or a bearer connection with a personal access token.",
    ],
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
    setupNote: "Configure a Slack OAuth app with the MCP feature enabled in Connections → OAuth apps.",
    hosting: "hosted",
    prerequisites: [
      "Slack OAuth app with the MCP feature enabled, configured in Connections → OAuth apps.",
      "Slack workspace authorization during OAuth consent.",
    ],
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
    setupNote: "Requires a Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled. Register the callback URL shown in Connections → OAuth apps.",
    hosting: "hosted",
    prerequisites: [
      "Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled.",
      "Register the OAuth callback URL shown in Connections → OAuth apps.",
    ],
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
    setupNote: "Requires a Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled. Register the callback URL shown in Connections → OAuth apps.",
    hosting: "hosted",
    prerequisites: [
      "Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled.",
      "Register the OAuth callback URL shown in Connections → OAuth apps.",
    ],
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
    setupNote: "Requires a Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled. Register the callback URL shown in Connections → OAuth apps.",
    hosting: "hosted",
    prerequisites: [
      "Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled.",
      "Register the OAuth callback URL shown in Connections → OAuth apps.",
    ],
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
    setupNote: "Configure an Asana OAuth app in Connections → OAuth apps.",
    hosting: "hosted",
    prerequisites: [
      "Asana OAuth app configured in Connections → OAuth apps.",
      "Asana account with OAuth consent access.",
    ],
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
    hosting: "hosted",
    prerequisites: ["Vercel account with OAuth consent access."],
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
    hosting: "hosted",
    prerequisites: ["Cloudflare account with OAuth consent access."],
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
    hosting: "hosted",
    prerequisites: ["Neon account with OAuth consent access."],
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
    hosting: "hosted",
    prerequisites: ["PostHog account with OAuth consent access."],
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
    hosting: "hosted",
    prerequisites: ["GitLab account with OAuth consent access."],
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
    hosting: "hosted",
    prerequisites: ["Datadog account with OAuth consent access."],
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
    hosting: "hosted",
    prerequisites: ["HubSpot account with OAuth consent access."],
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
    setupNote: "Configure a PayPal OAuth app with MCP features enabled in Connections → OAuth apps.",
    hosting: "hosted",
    prerequisites: [
      "PayPal OAuth app with MCP features enabled, configured in Connections → OAuth apps.",
      "PayPal account with OAuth consent access.",
    ],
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
    hosting: "hosted",
    prerequisites: ["ClickUp workspace account with OAuth consent access."],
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
    hosting: "hosted",
    prerequisites: ["monday.com account with OAuth consent access."],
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
    hosting: "hosted",
    prerequisites: ["Airtable account with OAuth consent access."],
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
    setupNote: "Configure a Box OAuth app for the remote MCP server in Connections → OAuth apps and register the callback URL shown there.",
    hosting: "hosted",
    prerequisites: [
      "Box OAuth app for the remote MCP server configured in Connections → OAuth apps.",
      "Register the OAuth callback URL shown in Connections → OAuth apps.",
    ],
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
    hosting: "hosted",
    prerequisites: ["Zapier account with MCP access enabled."],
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

export function catalogueEntry(id: string): McpCatalogueEntryWithMetadata | undefined {
  return MCP_CATALOGUE.find((entry) => entry.id === id);
}

function normalizeCatalogueRemoteUrl(raw: string): string {
  const url = new URL(raw.trim());
  url.hash = "";
  url.search = "";
  const origin = url.origin.toLowerCase();
  const pathname = url.pathname.replace(/\/+$/, "").toLowerCase();
  return `${origin}${pathname}`;
}

function curatedRemoteUrls(curatedId: string): string[] {
  const entry = catalogueEntry(curatedId);
  return entry ? [normalizeCatalogueRemoteUrl(entry.serverUrl)] : [];
}

/**
 * Explicit registry-to-curated connector mappings.
 * Matches use verified vendor reverse-DNS registry names or normalized remote URLs — never display names alone.
 */
export const CURATED_REGISTRY_MAPPINGS: readonly McpCuratedRegistryMapping[] = [
  {
    curatedId: "linear",
    registryNames: ["app.linear/mcp"],
    remoteUrls: curatedRemoteUrls("linear"),
    aliases: ["linear", "issues", "cycles", "projects"],
  },
  {
    curatedId: "notion",
    registryNames: ["com.notion/mcp"],
    remoteUrls: curatedRemoteUrls("notion"),
    aliases: ["notion", "wiki", "docs", "databases"],
  },
  {
    curatedId: "sentry",
    registryNames: ["dev.sentry/mcp"],
    remoteUrls: curatedRemoteUrls("sentry"),
    aliases: ["sentry", "errors", "traces", "observability"],
  },
  {
    curatedId: "atlassian",
    registryNames: ["com.atlassian/atlassian-mcp-server", "com.atlassian/mcp"],
    remoteUrls: curatedRemoteUrls("atlassian"),
    aliases: ["atlassian", "jira", "confluence", "compass"],
  },
  {
    curatedId: "stripe",
    registryNames: ["com.stripe/mcp"],
    remoteUrls: curatedRemoteUrls("stripe"),
    aliases: ["stripe", "payments", "billing", "invoices"],
  },
  {
    curatedId: "github",
    registryNames: ["io.github.github/github-mcp-server"],
    remoteUrls: curatedRemoteUrls("github"),
    aliases: ["github", "gh", "pull requests", "repositories", "copilot"],
  },
  {
    curatedId: "slack",
    registryNames: ["com.slack/mcp"],
    remoteUrls: curatedRemoteUrls("slack"),
    aliases: ["slack", "chat", "channels", "messages"],
  },
  {
    curatedId: "google-drive",
    registryNames: ["com.googleapis.drivemcp/mcp"],
    remoteUrls: curatedRemoteUrls("google-drive"),
    aliases: ["google drive", "gdrive", "drive", "google workspace", "files"],
  },
  {
    curatedId: "gmail",
    registryNames: ["com.googleapis.gmailmcp/mcp"],
    remoteUrls: curatedRemoteUrls("gmail"),
    aliases: ["gmail", "google mail", "email", "google workspace"],
  },
  {
    curatedId: "google-calendar",
    registryNames: ["com.googleapis.calendarmcp/mcp"],
    remoteUrls: curatedRemoteUrls("google-calendar"),
    aliases: ["google calendar", "gcal", "calendar", "events", "google workspace"],
  },
  {
    curatedId: "asana",
    registryNames: ["com.asana/mcp"],
    remoteUrls: curatedRemoteUrls("asana"),
    aliases: ["asana", "tasks", "projects"],
  },
  {
    curatedId: "vercel",
    registryNames: ["com.vercel/vercel-mcp", "com.vercel/mcp"],
    remoteUrls: curatedRemoteUrls("vercel"),
    aliases: ["vercel", "deployments", "hosting", "analytics"],
  },
  {
    curatedId: "cloudflare",
    registryNames: ["com.cloudflare.mcp/mcp", "com.cloudflare/mcp"],
    remoteUrls: curatedRemoteUrls("cloudflare"),
    aliases: ["cloudflare", "workers", "r2", "d1", "kv", "dns"],
  },
  {
    curatedId: "neon",
    registryNames: ["tech.neon/mcp"],
    remoteUrls: curatedRemoteUrls("neon"),
    aliases: ["neon", "postgres", "postgresql", "database"],
  },
  {
    curatedId: "posthog",
    registryNames: ["com.posthog/mcp"],
    remoteUrls: curatedRemoteUrls("posthog"),
    aliases: ["posthog", "product analytics", "feature flags", "experiments"],
  },
  {
    curatedId: "gitlab",
    registryNames: ["com.gitlab/mcp"],
    remoteUrls: curatedRemoteUrls("gitlab"),
    aliases: ["gitlab", "merge requests", "pipelines", "repositories"],
  },
  {
    curatedId: "datadog",
    registryNames: ["com.datadoghq/mcp"],
    remoteUrls: curatedRemoteUrls("datadog"),
    aliases: ["datadog", "logs", "metrics", "monitors", "incidents"],
  },
  {
    curatedId: "hubspot",
    registryNames: ["com.hubspot/mcp"],
    remoteUrls: curatedRemoteUrls("hubspot"),
    aliases: ["hubspot", "crm", "contacts", "deals", "tickets"],
  },
  {
    curatedId: "paypal",
    registryNames: ["com.paypal/mcp"],
    remoteUrls: curatedRemoteUrls("paypal"),
    aliases: ["paypal", "payments", "invoices", "subscriptions"],
  },
  {
    curatedId: "clickup",
    registryNames: ["com.clickup/mcp"],
    remoteUrls: curatedRemoteUrls("clickup"),
    aliases: ["clickup", "tasks", "docs", "spaces"],
  },
  {
    curatedId: "monday",
    registryNames: ["com.monday/mcp"],
    remoteUrls: curatedRemoteUrls("monday"),
    aliases: ["monday", "monday.com", "boards", "items"],
  },
  {
    curatedId: "airtable",
    registryNames: ["com.airtable/mcp"],
    remoteUrls: curatedRemoteUrls("airtable"),
    aliases: ["airtable", "bases", "tables", "records"],
  },
  {
    curatedId: "box",
    registryNames: ["com.box/mcp"],
    remoteUrls: curatedRemoteUrls("box"),
    aliases: ["box", "files", "folders", "box ai"],
  },
  {
    curatedId: "zapier",
    registryNames: ["com.zapier/mcp"],
    remoteUrls: curatedRemoteUrls("zapier"),
    aliases: ["zapier", "automation", "zaps", "workflows"],
  },
];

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
