import type {
  McpOAuthClientSource,
  McpOAuthTokenEndpointAuthMethod,
} from "./types.js";

export type { McpOAuthClientSource, McpOAuthTokenEndpointAuthMethod };

export interface McpOAuthFamilyProvider {
  id: string;
  name: string;
}

export type McpOAuthFamilyCategory = "tools" | "channels";

export interface McpOAuthFamilyDefinition {
  id: string;
  name: string;
  category?: McpOAuthFamilyCategory;
  description: string;
  setupNote: string;
  docsUrl: string;
  scopes: string[];
  providers: McpOAuthFamilyProvider[];
  tokenEndpointAuthMethod: McpOAuthTokenEndpointAuthMethod;
  envPrefix: string;
  supportsEmbeddedSignup?: boolean;
  supportsWebhook?: boolean;
}

export const MCP_OAUTH_FAMILIES: readonly McpOAuthFamilyDefinition[] = [
  {
    id: "meta",
    name: "Meta",
    category: "channels",
    description: "WhatsApp Cloud API, Facebook Messenger and Instagram DM.",
    setupNote:
      "Configure a Meta app in Connections → OAuth apps (or set META_OAUTH_CLIENT_ID / META_OAUTH_CLIENT_SECRET on the server) and add the Embedded Signup Config ID for 1-click WhatsApp onboarding.",
    docsUrl: "https://developers.facebook.com/docs/whatsapp/embedded-signup",
    scopes: [],
    providers: [
      { id: "whatsapp", name: "WhatsApp" },
      { id: "facebook", name: "Messenger" },
      { id: "instagram", name: "Instagram" },
    ],
    tokenEndpointAuthMethod: "client_secret_post",
    envPrefix: "META",
    supportsEmbeddedSignup: true,
    supportsWebhook: true,
  },
  {
    id: "google",
    name: "Google",
    description: "Gmail, Google Calendar and Google Drive.",
    setupNote:
      "Create a Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled. Register the callback URL shown in Connections → OAuth apps.",
    docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    scopes: [],
    providers: [
      { id: "google-drive", name: "Google Drive" },
      { id: "gmail", name: "Gmail" },
      { id: "google-calendar", name: "Google Calendar" },
    ],
    tokenEndpointAuthMethod: "client_secret_post",
    envPrefix: "GOOGLE",
  },
  {
    id: "slack",
    name: "Slack",
    description: "Slack messages and channels.",
    setupNote: "Configure a Slack OAuth app with the MCP feature enabled in Connections → OAuth apps.",
    docsUrl: "https://docs.slack.dev/ai/slack-mcp-server",
    scopes: [],
    providers: [{ id: "slack", name: "Slack" }],
    tokenEndpointAuthMethod: "client_secret_post",
    envPrefix: "SLACK",
  },
  {
    id: "github",
    name: "GitHub",
    description: "GitHub issues, pull requests, CI and repositories.",
    setupNote:
      "Requires GitHub Copilot access. Configure a GitHub OAuth app in Connections → OAuth apps or use a bearer connection with a personal access token.",
    docsUrl:
      "https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/customize-copilot/extend-copilot-with-tools-and-context/set-up-the-github-mcp-server",
    scopes: [],
    providers: [{ id: "github", name: "GitHub" }],
    tokenEndpointAuthMethod: "client_secret_post",
    envPrefix: "GITHUB",
  },
  {
    id: "asana",
    name: "Asana",
    description: "Asana projects and tasks.",
    setupNote: "Configure an Asana OAuth app in Connections → OAuth apps.",
    docsUrl: "https://developers.asana.com/docs/using-asanas-mcp-server",
    scopes: [],
    providers: [{ id: "asana", name: "Asana" }],
    tokenEndpointAuthMethod: "client_secret_post",
    envPrefix: "ASANA",
  },
  {
    id: "paypal",
    name: "PayPal",
    description: "PayPal payments, invoices, subscriptions and disputes.",
    setupNote: "Configure a PayPal OAuth app with MCP features enabled in Connections → OAuth apps.",
    docsUrl: "https://developer.paypal.com/community/blog/paypal-mcp-server/",
    scopes: [],
    providers: [{ id: "paypal", name: "PayPal" }],
    tokenEndpointAuthMethod: "client_secret_basic",
    envPrefix: "PAYPAL",
  },
  {
    id: "box",
    name: "Box",
    description: "Box files, folders and Box AI content.",
    setupNote:
      "Configure a Box OAuth app for the remote MCP server in Connections → OAuth apps and register the callback URL shown there.",
    docsUrl: "https://developer.box.com/guides/box-mcp/remote/",
    scopes: [],
    providers: [{ id: "box", name: "Box" }],
    tokenEndpointAuthMethod: "client_secret_post",
    envPrefix: "BOX",
  },
];

const familiesById = new Map(MCP_OAUTH_FAMILIES.map((family) => [family.id, family]));
const familiesByProvider = new Map(
  MCP_OAUTH_FAMILIES.flatMap((family) =>
    family.providers.map((provider) => [provider.id, family] as const),
  ),
);

export function oauthFamilyById(id: string): McpOAuthFamilyDefinition | undefined {
  return familiesById.get(id);
}

export function oauthFamilyForCatalogueId(id: string): McpOAuthFamilyDefinition | undefined {
  return familiesByProvider.get(id);
}

export function oauthFamilyForProviderId(provider: string): McpOAuthFamilyDefinition | undefined {
  return familiesById.get(provider) ?? familiesByProvider.get(provider);
}

export function oauthEnvNames(family: McpOAuthFamilyDefinition): {
  clientId: string;
  clientSecret: string;
} {
  return {
    clientId: `${family.envPrefix}_OAUTH_CLIENT_ID`,
    clientSecret: `${family.envPrefix}_OAUTH_CLIENT_SECRET`,
  };
}

export function oauthTokenEndpointAuthMethod(
  family: McpOAuthFamilyDefinition,
): McpOAuthTokenEndpointAuthMethod {
  return family.tokenEndpointAuthMethod;
}
