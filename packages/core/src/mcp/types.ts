import type { JsonObject, JsonSchema, ToolRisk } from "@kasitek/runtime";

import type { McpSdkTransport } from "./transport.js";

export type McpAuthType = "none" | "bearer" | "oauth";
export type McpConnectionStatus = "pending" | "connected" | "needs_auth" | "error" | "disabled";
export type McpTransportType = "streamable_http" | "sse";

export interface McpConnectionRow {
  id: string;
  tenant_id: string;
  catalogue_id: string | null;
  name: string;
  description: string | null;
  icon_data: string | null;
  server_url: string;
  transport: McpTransportType;
  auth_type: McpAuthType;
  auth_config: JsonObject;
  encrypted_credentials: string | null;
  status: McpConnectionStatus;
  last_error: string | null;
  account_identity: string | null;
  account_label: string | null;
  account_email: string | null;
  catalogue_review_required?: boolean;
  catalogue_review_reason?: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface McpConnectionToolRow {
  connection_id: string;
  name: string;
  title: string | null;
  description: string | null;
  input_schema: JsonSchema;
  output_schema: JsonSchema | null;
  annotations: JsonObject;
  security_schemes: JsonObject[];
  digest?: string | null;
  effect?: string | null;
  discovered_at: Date;
}

export type McpDiscoverySnapshotStatus = "staged" | "accepted" | "rejected" | "superseded";

export interface McpToolExecution {
  taskSupport?: "optional" | "required" | "forbidden";
}

export type McpToolRetryMode = "manual" | "deduplicated" | "read_only";

export interface McpRetryPolicy {
  /** Default trusted retry mode for tools on this connection. Defaults to "manual" (fail-safe). */
  defaultMode?: McpToolRetryMode;
  /** Explicit per-MCP-tool-name trusted retry modes (keyed by original MCP tool name). */
  tools?: Record<string, McpToolRetryMode>;
  /** Documented evidence establishing provider deduplication or read-only safety. */
  evidence?: string;
}

export interface McpResolvedToolConfig {
  transport?: McpSdkTransport;
  connectionName?: string;
  acceptedTools?: readonly McpToolDescriptor[];
  connectionRisk?: ToolRisk;
  retryPolicy?: McpRetryPolicy;
  close: () => Promise<void>;
}

export interface McpDiscoveredTool {
  name: string;
  title: string | null;
  description: string | null;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema | null;
  annotations: JsonObject;
  securitySchemes: JsonObject[];
  execution?: McpToolExecution | null;
  digest: string;
  effect: string;
}

export interface McpCapabilityDiffEntry {
  name: string;
  digest: string;
  previousDigest?: string;
  effect: string;
  incompatible?: boolean;
}

export interface McpDiscoveryDiff {
  added: McpCapabilityDiffEntry[];
  changed: McpCapabilityDiffEntry[];
  removed: McpCapabilityDiffEntry[];
  unchanged: string[];
  affectedDeployments: Array<{
    deploymentId: string;
    deploymentName: string;
    agentId: string;
    agentName: string;
  }>;
}

export interface McpDiscoverySnapshotView {
  id: string;
  connectionId: string;
  digest: string;
  status: McpDiscoverySnapshotStatus;
  tools: McpDiscoveredTool[];
  diff: McpDiscoveryDiff;
  createdBy: string | null;
  acceptedBy: string | null;
  acceptedAt: string | null;
  acceptedNames: string[] | null;
  createdAt: string;
}

export interface McpDiscoveryState {
  accepted: McpDiscoverySnapshotView | null;
  pending: McpDiscoverySnapshotView | null;
  diff: McpDiscoveryDiff | null;
  affectedDeployments: McpDiscoveryDiff["affectedDeployments"];
}

export interface McpPreflightBlocker {
  connectionId: string;
  toolName: string;
  reason: "removed" | "incompatible";
}

export interface McpConnectionView {
  id: string;
  catalogue_id: string | null;
  name: string;
  description: string | null;
  icon_data: string | null;
  server_url: string;
  transport: McpTransportType;
  auth_type: McpAuthType;
  auth_config: JsonObject;
  status: McpConnectionStatus;
  last_error: string | null;
  account_label: string | null;
  account_email: string | null;
  catalogue_review_required?: boolean;
  catalogue_review_reason?: string | null;
  /** Exact redirect URI to register with an OAuth provider. */
  oauth_callback_url?: string;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  tool_count: number;
  tools?: McpConnectionToolView[];
}

export interface McpConnectionToolView {
  name: string;
  title: string | null;
  description: string | null;
  input_schema: JsonSchema;
  output_schema: JsonSchema | null;
  annotations: JsonObject;
  security_schemes: JsonObject[];
  digest?: string | null;
  effect?: string | null;
}

export interface McpCatalogueIcon {
  text: string;
  color: string;
}

export interface McpCatalogueEntry {
  id: string;
  name: string;
  description: string;
  category: string;
  serverUrl: string;
  auth: "oauth" | "none";
  registration: "auto" | "pre_registered";
  scopes?: string[];
  docsUrl?: string;
  risk: "low" | "medium" | "high";
  requiresSetup: boolean;
  setupNote?: string;
  hosting?: "hosted" | "self_hosted";
  prerequisites?: readonly string[];
  icon: McpCatalogueIcon;
}

export interface McpConnectionInput {
  name: string;
  description?: string;
  iconData?: string;
  serverUrl: string;
  transport?: McpTransportType;
  authType: McpAuthType;
  catalogueId?: string;
  /** Expected metadata digest from catalogue preview to guard against TOCTOU listing changes. */
  expectedListingDigest?: string;
  /** Optional non-secret scope hint for custom MCP DCR/CIMD connections only. */
  scope?: string;
  headers?: Record<string, string>;
  token?: string;
  includeTools?: string[];
  /** Default risk class for every discovered tool on this connection. */
  risk?: ToolRisk;
  /** Trusted retry policy for tools on this connection. */
  retryPolicy?: McpRetryPolicy;
}

export type McpOAuthClientSource = "workspace" | "deployment";
export type McpOAuthTokenEndpointAuthMethod = "client_secret_basic" | "client_secret_post";

export interface McpOAuthAppConfig {
  clientId: string;
  clientSecret: string;
  embeddedSignupConfigId?: string;
  webhookVerifyToken?: string;
}

export interface McpResolvedOAuthApp {
  family: string;
  source: McpOAuthClientSource;
  clientId: string;
  clientSecret: string;
  tokenEndpointAuthMethod: McpOAuthTokenEndpointAuthMethod;
}

export interface ResolvedMetaOAuthApp {
  source: McpOAuthClientSource;
  appId: string;
  appSecret: string;
  embeddedSignupConfigId: string | null;
  webhookSecretHash: string | null;
  webhookUrl: string | null;
}

export interface McpOAuthAppStatus {
  family: string;
  name: string;
  category: "tools" | "channels";
  description: string;
  setupNote: string;
  docsUrl: string;
  scopes: string[];
  providers: Array<{ id: string; name: string }>;
  configured: boolean;
  source: "workspace" | "deployment" | "none";
  workspaceConfigured: boolean;
  deploymentConfigured: boolean;
  callbackUrl: string;
  supportsEmbeddedSignup?: boolean;
  supportsWebhook?: boolean;
  embeddedSignupConfigId?: string | null;
  webhookUrl?: string | null;
  workspaceWebhookUrl?: string | null;
  webhookSecretConfigured?: boolean;
}

export interface McpOAuthAppAdminView extends McpOAuthAppStatus {
  clientId: string | null;
}

export interface McpConnectionPatch {
  name?: string;
  description?: string;
  iconData?: string | null;
  includeTools?: string[];
  /** Default risk class for every discovered tool on this connection. */
  risk?: ToolRisk;
  /** Trusted retry policy for tools on this connection. */
  retryPolicy?: McpRetryPolicy;
}

export interface McpOAuthStartResult {
  connection: McpConnectionView;
  authorizationUrl?: string;
  status: "connected" | "authorization_required";
}

export interface McpOAuthCallbackResult {
  tenantId: string;
  connectionId: string;
  connectionName: string;
}

export interface McpCredentials {
  tokens?: {
    access_token: string;
    token_type?: string;
    expires_in?: number;
    expires_at?: number;
    refresh_token?: string;
    scope?: string;
    issuer?: string;
    id_token?: string;
    /** Non-secret OAuth client ID that issued these tokens. */
    oauth_client_id?: string;
    oauth_client_source?: "workspace" | "deployment";
  };
  client?: {
    client_id: string;
    client_secret?: string;
    issuer?: string;
    [key: string]: unknown;
  };
  headers?: Record<string, string>;
}

export interface McpToolDescriptor {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: JsonObject;
  securitySchemes?: JsonObject[];
  execution?: McpToolExecution;
}
