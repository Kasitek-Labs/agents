import type { Database } from "../../../db/src/db.js";
import type { ServerConfig } from "../config.js";
import { resolveMcpConfig } from "../config.js";
import { secretsKeyFor } from "../providers.js";
import { decryptUiSecret } from "../ui-auth.js";
import { catalogueEntry } from "./catalogue.js";
import { decryptMcpCredentials, encryptMcpCredentials } from "./crypto.js";
import { mcpClientMetadataUrl } from "./oauth-provider.js";
import { oauthFamilyForCatalogueId } from "./oauth-apps.js";
import type { McpCredentials } from "./types.js";

export interface ScrubLegacyMcpOAuthClientsResult {
  dryRun: boolean;
  connectionsScanned: number;
  unchanged: number;
  sdkRegistrationsPreserved: number;
  manualLegacyScrubbed: number;
  ambiguousScrubbed: number;
  needsAuthMarked: number;
  tokensPreserved: number;
}

interface ConnectionRow {
  id: string;
  tenant_id: string;
  catalogue_id: string | null;
  status: string;
  auth_config: Record<string, unknown> | null;
  encrypted_credentials: string | null;
}

const MANUAL_CLIENT_KEYS = new Set(["client_id", "client_secret", "issuer"]);

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function classifyStoredClient(input: {
  preRegistered: boolean;
  credentials: McpCredentials;
  authConfig: Record<string, unknown>;
  metadataUrl?: string;
}): "sdk_dcr" | "sdk_cimd" | "manual_legacy" | "ambiguous" | "none" {
  const { preRegistered, credentials, authConfig, metadataUrl } = input;
  const client = credentials.client;
  const clientSource = typeof authConfig.clientSource === "string" ? authConfig.clientSource : undefined;
  const hasLegacyMeta = authConfig.clientId !== undefined || clientSource !== undefined;
  if (!client) {
    return hasLegacyMeta ? "manual_legacy" : "none";
  }
  if (preRegistered) return "manual_legacy";
  if (clientSource === "sdk_dcr" || clientSource === "sdk_cimd") return clientSource;
  if (clientSource && clientSource !== "manual_legacy") return "ambiguous";
  if (metadataUrl && client.client_id === metadataUrl && !client.client_secret) return "sdk_cimd";
  const extraKeys = Object.keys(client).filter((key) => !MANUAL_CLIENT_KEYS.has(key));
  if (extraKeys.length > 0) return "sdk_dcr";
  if (clientSource === "manual_legacy") return "manual_legacy";
  return "manual_legacy";
}

async function hasUsablePreRegisteredApp(
  client: { query: Database["query"] },
  config: ServerConfig,
  tenantId: string,
  familyId: string,
  expectedClientId: string | undefined,
): Promise<boolean> {
  if (!expectedClientId) return false;
  const workspace = (
    await client.query<{ client_id: string; client_secret_encrypted: string }>(
      `select client_id, client_secret_encrypted
       from mcp_oauth_apps where tenant_id = $1 and provider = $2`,
      [tenantId, familyId],
    )
  )[0];
  if (workspace) {
    if (workspace.client_id !== expectedClientId) return false;
    try {
      return hasText(decryptUiSecret(secretsKeyFor(config), workspace.client_secret_encrypted));
    } catch {
      return false;
    }
  }
  const deployment = resolveMcpConfig(config).oauthApps?.[familyId];
  return (
    hasText(deployment?.clientId) &&
    hasText(deployment?.clientSecret) &&
    deployment?.clientId?.trim() === expectedClientId
  );
}

export async function scrubLegacyMcpOAuthClients(
  db: Database,
  config: ServerConfig,
  options: { dryRun?: boolean } = {},
): Promise<ScrubLegacyMcpOAuthClientsResult> {
  const dryRun = options.dryRun === true;
  const secret = secretsKeyFor(config);
  const result: ScrubLegacyMcpOAuthClientsResult = {
    dryRun,
    connectionsScanned: 0,
    unchanged: 0,
    sdkRegistrationsPreserved: 0,
    manualLegacyScrubbed: 0,
    ambiguousScrubbed: 0,
    needsAuthMarked: 0,
    tokensPreserved: 0,
  };
  const rows = await db.query<{ id: string; tenant_id: string }>(
    `select id, tenant_id from mcp_connections
     where auth_type = 'oauth'
     order by tenant_id asc, id asc`,
  );
  for (const row of rows) {
    await db.tx(async (client) => {
      const locked = (
        await client.query<ConnectionRow>(
          `select id, tenant_id, catalogue_id, status, auth_config, encrypted_credentials
           from mcp_connections where id = $1 and tenant_id = $2 for update`,
          [row.id, row.tenant_id],
        )
      ).rows[0];
      if (!locked) return;
      result.connectionsScanned += 1;
      const credentials = decryptMcpCredentials(secret, locked.encrypted_credentials);
      const authConfig = { ...asRecord(locked.auth_config) };
      const entry = locked.catalogue_id ? catalogueEntry(locked.catalogue_id) : undefined;
      const preRegistered = entry?.registration === "pre_registered";
      const classification = classifyStoredClient({
        preRegistered,
        credentials,
        authConfig,
        metadataUrl: mcpClientMetadataUrl(config),
      });
      if (classification === "none") {
        result.unchanged += 1;
        return;
      }
      if (credentials.tokens) result.tokensPreserved += 1;
      const tokens = credentials.tokens;
      let needsAuth = false;
      let needsAuthMessage: string | null = null;

      if (classification === "sdk_dcr" || classification === "sdk_cimd") {
        const clientId = credentials.client?.client_id;
        if (!hasText(clientId)) {
          // A marker without a usable registration is not provable SDK state.
          result.ambiguousScrubbed += 1;
          if (tokens && !tokens.oauth_client_id) {
            const oldClientId =
              hasText(authConfig.clientId) && authConfig.clientId ? authConfig.clientId : undefined;
            if (oldClientId) tokens.oauth_client_id = oldClientId;
          }
          delete credentials.client;
          delete authConfig.clientId;
          delete authConfig.clientSource;
          if (credentials.tokens) {
            needsAuth = true;
            needsAuthMessage = "Reconnect this connection: an ambiguous OAuth client registration was removed.";
          }
        } else {
          result.sdkRegistrationsPreserved += 1;
          authConfig.clientSource = classification;
          delete authConfig.clientId;
          if (tokens) {
            if (!tokens.oauth_client_id) {
              tokens.oauth_client_id = clientId;
            } else if (tokens.oauth_client_id !== clientId) {
              needsAuth = true;
              needsAuthMessage =
                "Reconnect this connection: the saved tokens were issued by a different OAuth client than the stored registration.";
            }
          }
        }
      } else {
        const oldClientId = hasText(credentials.client?.client_id)
          ? credentials.client!.client_id
          : hasText(authConfig.clientId)
            ? (authConfig.clientId as string).trim()
            : undefined;
        if (tokens && !tokens.oauth_client_id && oldClientId) {
          tokens.oauth_client_id = oldClientId;
        }
        delete credentials.client;
        delete authConfig.clientId;
        delete authConfig.clientSource;
        if (tokens || locked.status === "connected") {
          if (preRegistered && entry) {
            const family = oauthFamilyForCatalogueId(entry.id);
            const usable =
              family && tokens?.oauth_client_id
                ? await hasUsablePreRegisteredApp(
                    { query: client.query.bind(client) as Database["query"] },
                    config,
                    locked.tenant_id,
                    family.id,
                    tokens.oauth_client_id,
                  )
                : false;
            if (!usable) {
              needsAuth = true;
              needsAuthMessage =
                "Reconnect this connection: its legacy OAuth client was removed and no matching workspace or deployment OAuth app is configured.";
            }
          } else {
            needsAuth = true;
            needsAuthMessage =
              "Reconnect this connection: its legacy manually configured OAuth client was removed. Reconnect to use DCR/CIMD or configure provider authentication.";
          }
        }
        if (classification === "ambiguous") result.ambiguousScrubbed += 1;
        else result.manualLegacyScrubbed += 1;
      }

      if (needsAuth) result.needsAuthMarked += 1;
      if (dryRun) return;
      const encrypted =
        Object.keys(credentials).length > 0 ? encryptMcpCredentials(secret, credentials) : null;
      if (needsAuth) {
        await client.query(
          `update mcp_connections
           set encrypted_credentials = $3, auth_config = $4::jsonb, status = 'needs_auth',
               last_error = $5, updated_at = now()
           where id = $1 and tenant_id = $2`,
          [locked.id, locked.tenant_id, encrypted, JSON.stringify(authConfig), needsAuthMessage],
        );
      } else {
        await client.query(
          `update mcp_connections
           set encrypted_credentials = $3, auth_config = $4::jsonb, updated_at = now()
           where id = $1 and tenant_id = $2`,
          [locked.id, locked.tenant_id, encrypted, JSON.stringify(authConfig)],
        );
      }
    });
  }
  return result;
}
