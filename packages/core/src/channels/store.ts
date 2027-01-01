import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Database } from "../../../db/src/db.js";
import {
  ChannelError,
  type ChannelConversationStatus,
  type ChannelKind,
  type ChannelStatus,
} from "./contracts.js";

export interface ChannelQueryExecutor {
  query<T extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
  one<T extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T | undefined>;
}

export function executorForDatabase(db: Database): ChannelQueryExecutor {
  return {
    query: (text, values) => db.query(text, values),
    one: (text, values) => db.one(text, values),
  };
}

export function executorForClient(client: PoolClient): ChannelQueryExecutor {
  return {
    query: async (text, values) => (await client.query(text, values)).rows as never,
    one: async (text, values) => (await client.query(text, values)).rows[0] as never,
  };
}

export interface AgentChannelRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  agent_id: string;
  kind: ChannelKind;
  name: string;
  status: ChannelStatus;
  public_key: string;
  revision: number;
  config_json: unknown;
  credentials_encrypted: string | null;
  webhook_secret_hash: string | null;
  oauth_app_source: "deployment" | "workspace" | null;
  last_event_at: Date | string | null;
  created_at: Date | string | null;
  updated_at: Date | string | null;
}

export interface ChannelConversationRow {
  id: string;
  tenant_id: string;
  channel_id: string;
  external_peer_id: string;
  session_id: string;
  visitor_token_hash: string | null;
  visitor_token_expires_at: Date | string | null;
  status: ChannelConversationStatus;
  last_message_at: Date | string | null;
  flagged: boolean;
  flagged_at: Date | string | null;
  flagged_by: string | null;
  reviewed_at: Date | string | null;
  reviewed_by: string | null;
  reviewed_through_message_id: string | null;
  reviewed_through_sequence: string | number | null;
  archived_at: Date | string | null;
  archived_by: string | null;
  created_at: Date | string | null;
  updated_at: Date | string | null;
}

export function generateChannelId(): string {
  return `chan_${randomUUID().replace(/-/g, "")}`;
}

/** Opaque public widget/channel identifier (`wk_...`). Never a credential. */
export function generateChannelPublicKey(): string {
  return `wk_${randomBytes(18).toString("base64url")}`;
}

/** Fresh opaque peer identifier for a new anonymous website conversation. */
export function generateChannelPeerId(): string {
  return `peer_${randomBytes(18).toString("base64url")}`;
}

export function generateChannelConversationId(): string {
  return `cc_${randomUUID().replace(/-/g, "")}`;
}

export async function listAgentChannelRows(
  exec: ChannelQueryExecutor,
  tenantId: string,
  agentId: string,
): Promise<AgentChannelRow[]> {
  return exec.query<AgentChannelRow>(
    `select * from agent_channels
     where tenant_id = $1 and agent_id = $2
     order by created_at asc, id asc`,
    [tenantId, agentId],
  );
}

export async function getAgentChannelRow(
  exec: ChannelQueryExecutor,
  tenantId: string,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<AgentChannelRow | undefined> {
  return exec.one<AgentChannelRow>(
    `select * from agent_channels
     where id = $1 and tenant_id = $2
     ${options.forUpdate ? "for update" : ""}`,
    [id, tenantId],
  );
}

export interface AgentChannelWithAgentRow extends AgentChannelRow {
  agent_name: string;
}

export async function listTenantChannelRows(
  exec: ChannelQueryExecutor,
  tenantId: string,
  options: { restrictedProjectId?: string | null } = {},
): Promise<AgentChannelWithAgentRow[]> {
  return exec.query<AgentChannelWithAgentRow>(
    `select c.*, a.name as agent_name
     from agent_channels c
     join agents a
       on a.id = c.agent_id
      and a.tenant_id = c.tenant_id
     where c.tenant_id = $1
       and ($2::text is null or c.project_id = $2)
     order by c.created_at asc, c.id asc`,
    [tenantId, options.restrictedProjectId ?? null],
  );
}

export async function findMetaOAuthChannels(
  exec: ChannelQueryExecutor,
  options: {
    source: "deployment" | "workspace";
    tenantId?: string;
    kind: "whatsapp" | "facebook" | "instagram";
    assetIds: string[];
  },
): Promise<AgentChannelRow[]> {
  if (options.assetIds.length === 0) return [];
  const routingKey =
    options.kind === "whatsapp"
      ? "phoneNumberId"
      : options.kind === "facebook"
        ? "pageId"
        : "accountId";
  if (options.source === "workspace") {
    if (!options.tenantId) return [];
    return exec.query<AgentChannelRow>(
      `select * from agent_channels
       where tenant_id = $1
         and kind = $2
         and oauth_app_source = 'workspace'
         and (config_json->'routing'->>$3) = any($4::text[])`,
      [options.tenantId, options.kind, routingKey, options.assetIds],
    );
  }
  return exec.query<AgentChannelRow>(
    `select * from agent_channels
     where kind = $1
       and oauth_app_source = 'deployment'
       and (config_json->'routing'->>$2) = any($3::text[])`,
    [options.kind, routingKey, options.assetIds],
  );
}

export interface InsertAgentChannelInput {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  agentId: string;
  kind: ChannelKind;
  name: string;
  status: ChannelStatus;
  publicKey: string;
  config: unknown;
  credentialsEncrypted: string | null;
  webhookSecretHash?: string | null;
  oauthAppSource?: "deployment" | "workspace" | null;
}

export async function insertAgentChannelRow(
  exec: ChannelQueryExecutor,
  input: InsertAgentChannelInput,
): Promise<AgentChannelRow> {
  const row = await exec.one<AgentChannelRow>(
    `insert into agent_channels(
       id, tenant_id, project_id, environment_id, agent_id, kind, name, status,
       public_key, revision, config_json, credentials_encrypted, webhook_secret_hash,
       oauth_app_source
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, $10::jsonb, $11, $12, $13)
     returning *`,
    [
      input.id,
      input.tenantId,
      input.projectId,
      input.environmentId,
      input.agentId,
      input.kind,
      input.name,
      input.status,
      input.publicKey,
      JSON.stringify(input.config ?? {}),
      input.credentialsEncrypted,
      input.webhookSecretHash ?? null,
      input.oauthAppSource ?? null,
    ],
  );
  return row!;
}

export interface UpdateAgentChannelInput {
  id: string;
  tenantId: string;
  expectedRevision: number;
  name: string;
  status: ChannelStatus;
  config: unknown;
  credentialsEncrypted: string | null;
  webhookSecretHash?: string | null;
  oauthAppSource?: "deployment" | "workspace" | null;
}

export async function updateAgentChannelRow(
  exec: ChannelQueryExecutor,
  input: UpdateAgentChannelInput,
): Promise<AgentChannelRow | undefined> {
  return exec.one<AgentChannelRow>(
    `update agent_channels
     set name = $3,
         status = $4,
         config_json = $5::jsonb,
         credentials_encrypted = $6,
         webhook_secret_hash = $8,
         oauth_app_source = $9,
         revision = revision + 1,
         updated_at = now()
     where id = $1 and tenant_id = $2 and revision = $7
     returning *`,
    [
      input.id,
      input.tenantId,
      input.name,
      input.status,
      JSON.stringify(input.config ?? {}),
      input.credentialsEncrypted,
      input.expectedRevision,
      input.webhookSecretHash ?? null,
      input.oauthAppSource ?? null,
    ],
  );
}

export async function deleteAgentChannelRow(
  exec: ChannelQueryExecutor,
  tenantId: string,
  id: string,
): Promise<AgentChannelRow | undefined> {
  return exec.one<AgentChannelRow>(
    `delete from agent_channels
     where id = $1 and tenant_id = $2
     returning *`,
    [id, tenantId],
  );
}

export interface InsertChannelConversationInput {
  id?: string;
  tenantId: string;
  channelId: string;
  sessionId: string;
  /** Omit for a new anonymous website conversation to get a fresh opaque peer id. */
  externalPeerId?: string | null;
  visitorTokenHash?: string | null;
  visitorTokenExpiresAt?: Date | string | null;
  status?: ChannelConversationStatus;
  lastMessageAt?: Date | string | null;
}

export async function insertChannelConversationRow(
  exec: ChannelQueryExecutor,
  input: InsertChannelConversationInput,
): Promise<ChannelConversationRow> {
  const externalPeerId =
    input.externalPeerId === undefined || input.externalPeerId === null
      ? generateChannelPeerId()
      : input.externalPeerId.trim();
  if (!externalPeerId) {
    throw new ChannelError(
      400,
      "INVALID_CHANNEL_CONVERSATION",
      "externalPeerId must be a non-empty string when provided.",
      { fieldPath: "externalPeerId" },
    );
  }
  const row = await exec.one<ChannelConversationRow>(
    `insert into channel_conversations(
       id, tenant_id, channel_id, external_peer_id, session_id,
       visitor_token_hash, visitor_token_expires_at, status, last_message_at
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9::timestamptz, now()))
     returning *`,
    [
      input.id ?? generateChannelConversationId(),
      input.tenantId,
      input.channelId,
      externalPeerId,
      input.sessionId,
      input.visitorTokenHash ?? null,
      input.visitorTokenExpiresAt ?? null,
      input.status ?? "active",
      input.lastMessageAt ?? null,
    ],
  );
  return row!;
}

export async function getChannelConversationRow(
  exec: ChannelQueryExecutor,
  tenantId: string,
  id: string,
): Promise<ChannelConversationRow | undefined> {
  return exec.one<ChannelConversationRow>(
    `select * from channel_conversations where id = $1 and tenant_id = $2`,
    [id, tenantId],
  );
}

export async function getChannelConversationByTokenHash(
  exec: ChannelQueryExecutor,
  visitorTokenHash: string,
): Promise<ChannelConversationRow | undefined> {
  return exec.one<ChannelConversationRow>(
    `select * from channel_conversations where visitor_token_hash = $1`,
    [visitorTokenHash],
  );
}

export async function getChannelConversationByPeer(
  exec: ChannelQueryExecutor,
  tenantId: string,
  channelId: string,
  externalPeerId: string,
): Promise<ChannelConversationRow | undefined> {
  return exec.one<ChannelConversationRow>(
    `select * from channel_conversations
     where tenant_id = $1 and channel_id = $2 and external_peer_id = $3`,
    [tenantId, channelId, externalPeerId],
  );
}

export async function touchChannelConversationRow(
  exec: ChannelQueryExecutor,
  tenantId: string,
  id: string,
  patch: {
    status?: ChannelConversationStatus;
    lastMessageAt?: Date | string | null;
  } = {},
): Promise<ChannelConversationRow | undefined> {
  return exec.one<ChannelConversationRow>(
    `update channel_conversations
     set status = coalesce($3, status),
         last_message_at = coalesce($4::timestamptz, last_message_at),
         updated_at = now()
     where id = $1 and tenant_id = $2
     returning *`,
    [id, tenantId, patch.status ?? null, patch.lastMessageAt ?? null],
  );
}

export interface ChannelMetaOAuthSessionRow {
  state: string;
  tenant_id: string;
  agent_id: string;
  kind: "facebook" | "instagram";
  oauth_app_source: "deployment" | "workspace";
  oauth_app_id: string;
  status: "pending" | "ready" | "completed" | "failed";
  assets_encrypted: string | null;
  error_message: string | null;
  created_by: string | null;
  expires_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

export async function insertMetaOAuthSessionRow(
  exec: ChannelQueryExecutor,
  input: {
    state: string;
    tenantId: string;
    agentId: string;
    kind: "facebook" | "instagram";
    oauthAppSource: "deployment" | "workspace";
    oauthAppId: string;
    createdBy?: string | null;
    expiresAt: Date;
  },
): Promise<ChannelMetaOAuthSessionRow> {
  const row = await exec.one<ChannelMetaOAuthSessionRow>(
    `insert into channel_meta_oauth_sessions(
       state, tenant_id, agent_id, kind, oauth_app_source, oauth_app_id,
       status, created_by, expires_at
     ) values ($1, $2, $3, $4, $5, $6, 'pending', $7, $8)
     returning *`,
    [
      input.state,
      input.tenantId,
      input.agentId,
      input.kind,
      input.oauthAppSource,
      input.oauthAppId,
      input.createdBy ?? null,
      input.expiresAt.toISOString(),
    ],
  );
  return row!;
}

export async function getMetaOAuthSessionByState(
  exec: ChannelQueryExecutor,
  state: string,
): Promise<ChannelMetaOAuthSessionRow | undefined> {
  return exec.one<ChannelMetaOAuthSessionRow>(
    `select * from channel_meta_oauth_sessions where state = $1`,
    [state],
  );
}

export async function getTenantMetaOAuthSession(
  exec: ChannelQueryExecutor,
  tenantId: string,
  state: string,
): Promise<ChannelMetaOAuthSessionRow | undefined> {
  return exec.one<ChannelMetaOAuthSessionRow>(
    `select * from channel_meta_oauth_sessions where state = $1 and tenant_id = $2`,
    [state, tenantId],
  );
}

export async function updateMetaOAuthSessionRow(
  exec: ChannelQueryExecutor,
  input: {
    state: string;
    status: "pending" | "ready" | "completed" | "failed";
    assetsEncrypted?: string | null;
    errorMessage?: string | null;
  },
): Promise<ChannelMetaOAuthSessionRow | undefined> {
  return exec.one<ChannelMetaOAuthSessionRow>(
    `update channel_meta_oauth_sessions
     set status = $2,
         assets_encrypted = $3,
         error_message = $4,
         updated_at = now()
     where state = $1
     returning *`,
    [
      input.state,
      input.status,
      input.assetsEncrypted ?? null,
      input.errorMessage ?? null,
    ],
  );
}
