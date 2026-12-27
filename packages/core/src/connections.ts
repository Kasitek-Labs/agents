import { randomUUID } from "node:crypto";
import type { Database } from "../../db/src/db.js";
import type { ServerConfig } from "./config.js";
import { getMaskedProvider, getProviderCredential, secretsKeyFor } from "./providers.js";
import { cataloguePreset, resolveProviderEndpointPolicy } from "./provider-catalog.js";
import {
  executorFor,
  invalidateProviderModelCache,
  testProviderConnectionConfig,
} from "./provider-connections.js";
import { resolveStoredSecret, resolveSecretReference } from "./secrets.js";
import { decryptUiSecret, encryptUiSecret } from "./ui-auth.js";
import { decryptMcpCredentials, encryptMcpCredentials } from "./mcp/crypto.js";
import { McpSdkTransport } from "./mcp/transport.js";
import { resolveMcpConfig } from "./config.js";
import { createGuardedFetch } from "./mcp/url.js";
import type { WebSearchService } from "./web-search/service.js";
import {
  applyHttpAuthToHeadersAndUrl,
  serializeHttpConnectionRecord,
  testHttpConnection,
} from "./http-connections.js";
import { readBoundedBodyBytes, validateHttpDestination } from "./http-tools.js";

export type ConnectionKind = "provider" | "web-search" | "secret-ref" | "mcp" | "http";
export type ConnectionStatus = "available" | "unavailable" | "needs_auth" | "error" | "disabled";

export interface ConnectionSummary {
  id: string;
  kind: ConnectionKind;
  nativeId: string;
  name: string;
  status: ConnectionStatus;
  credentialVersion: number;
  projectId: string | null;
  environmentId: string | null;
  health: { status: ConnectionStatus; checkedAt: string | null; lastErrorCode: string | null };
}

export interface ConnectionDetail extends ConnectionSummary {
  detail: Record<string, unknown>;
  dependencies: ConnectionDependencies;
}

export interface ConnectionDependencies {
  agents: Array<{ id: string; name: string }>;
  deployments: Array<{ id: string; name: string; agentId: string }>;
  tools: Array<{ id: string; name: string }>;
}

export interface ConnectionTestResult {
  ok: boolean;
  status: ConnectionStatus;
  latencyMs: number;
  message: string;
}

export function parseConnectionId(value: string): { kind: ConnectionKind; nativeId: string } | undefined {
  const separator = value.indexOf(":");
  if (separator <= 0) return undefined;
  const kind = value.slice(0, separator);
  const nativeId = value.slice(separator + 1);
  if (!nativeId) return undefined;
  if (kind === "provider" || kind === "web-search" || kind === "secret-ref" || kind === "mcp" || kind === "http") {
    return { kind, nativeId };
  }
  return undefined;
}

export function connectionCompositeId(kind: ConnectionKind, nativeId: string): string {
  return `${kind}:${nativeId}`;
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" ? value : null;
}

interface HttpConnectionRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  name: string;
  base_url: string;
  health_path: string | null;
  auth_secret_ref_id: string | null;
  auth_type?: string;
  auth_config?: Record<string, unknown> | null;
  encrypted_secret?: string | null;
  test_proof?: string;
  status: ConnectionStatus;
  last_health_at: Date | null;
  last_error_code: string | null;
  revision: number;
}

export function serializeHttpConnection(row: Record<string, unknown>) {
  return serializeHttpConnectionRecord(row);
}

function httpSummary(row: HttpConnectionRow): ConnectionSummary {
  return {
    id: connectionCompositeId("http", row.id),
    kind: "http",
    nativeId: row.id,
    credentialVersion: 0,
    name: row.name,
    status: row.status,
    projectId: row.project_id,
    environmentId: row.environment_id,
    health: {
      status: row.status,
      checkedAt: iso(row.last_health_at),
      lastErrorCode: row.last_error_code,
    },
  };
}

async function providerSummary(db: Database, tenantId: string, secret: string): Promise<ConnectionSummary | undefined> {
  const masked = await getMaskedProvider(db, tenantId);
  if (!masked) return undefined;
  const credential = await getProviderCredential(db, tenantId, secret).catch(() => undefined);
  return {
    id: connectionCompositeId("provider", "default"),
    kind: "provider",
    nativeId: "default",
    credentialVersion: 0,
    name: masked.name || masked.provider,
    status: credential ? "available" : "unavailable",
    projectId: null,
    environmentId: null,
    health: { status: credential ? "available" : "unavailable", checkedAt: null, lastErrorCode: null },
  };
}

async function webSearchSummaries(db: Database, tenantId: string): Promise<ConnectionSummary[]> {
  const settings = await db.one<{ provider: string; enabled: boolean }>(
    `select provider, enabled from web_search_settings where tenant_id = $1`,
    [tenantId],
  );
  const credentials = await db.query<{ provider: string }>(
    `select provider from web_search_credentials where tenant_id = $1 order by provider asc`,
    [tenantId],
  );
  return credentials.map((row) => {
    const active = settings?.enabled === true && settings.provider === row.provider;
    const status: ConnectionStatus = active ? "available" : settings ? "unavailable" : "unavailable";
    return {
      id: connectionCompositeId("web-search", row.provider),
      kind: "web-search" as const,
      nativeId: row.provider,
      credentialVersion: 0,
      name: `Web search (${row.provider})`,
      status,
      projectId: null,
      environmentId: null,
      health: { status, checkedAt: null, lastErrorCode: null },
    };
  });
}

async function secretRefSummaries(db: Database, tenantId: string): Promise<ConnectionSummary[]> {
  const rows = await db.query<{ id: string; name: string }>(
    `select id, name from secret_refs where tenant_id = $1 order by name asc`,
    [tenantId],
  );
  return rows.map((row) => ({
    id: connectionCompositeId("secret-ref", row.id),
    kind: "secret-ref" as const,
    nativeId: row.id,
    credentialVersion: 0,
    name: row.name,
    status: "available" as const,
    projectId: null,
    environmentId: null,
    health: { status: "available" as const, checkedAt: null, lastErrorCode: null },
  }));
}

function mcpStatus(status: string): ConnectionStatus {
  if (status === "connected") return "available";
  if (status === "needs_auth") return "needs_auth";
  if (status === "disabled") return "disabled";
  if (status === "error") return "error";
  return "unavailable";
}

async function mcpSummaries(db: Database, tenantId: string): Promise<ConnectionSummary[]> {
  const rows = await db.query<{ id: string; name: string; status: string }>(
    `select id, name, status from mcp_connections where tenant_id = $1 order by name asc`,
    [tenantId],
  );
  return rows.map((row) => ({
    id: connectionCompositeId("mcp", row.id),
    kind: "mcp" as const,
    nativeId: row.id,
    credentialVersion: 0,
    name: row.name,
    status: mcpStatus(row.status),
    projectId: null,
    environmentId: null,
    health: { status: mcpStatus(row.status), checkedAt: null, lastErrorCode: null },
  }));
}

export async function listUnifiedConnections(
  db: Database,
  config: ServerConfig,
  tenantId: string,
  httpScope?: { projectId: string; environmentId: string; legacyDefault: boolean },
): Promise<ConnectionSummary[]> {
  const secret = secretsKeyFor(config);
  const items: ConnectionSummary[] = [];
  const provider = await providerSummary(db, tenantId, secret);
  if (provider) items.push(provider);
  items.push(...(await webSearchSummaries(db, tenantId)));
  items.push(...(await secretRefSummaries(db, tenantId)));
  items.push(...(await mcpSummaries(db, tenantId)));

  const httpParams: unknown[] = [tenantId];
  let httpWhere = `tenant_id = $1`;
  if (httpScope) {
    httpParams.push(httpScope.projectId, httpScope.environmentId, httpScope.legacyDefault);
    httpWhere += ` and (
      (project_id = $2 and environment_id = $3)
      or ($4::boolean and project_id is null and environment_id is null)
    )`;
  }
  const httpRows = await db.query<HttpConnectionRow>(
    `select * from http_connections where ${httpWhere} order by name asc`,
    httpParams,
  );
  items.push(...httpRows.map(httpSummary));

  items.sort((a, b) =>
    a.kind === b.kind ? a.name.localeCompare(b.name) || a.id.localeCompare(b.id) : a.kind.localeCompare(b.kind),
  );
  const versions = await credentialVersions(db, tenantId);
  for (const item of items) {
    item.credentialVersion = versions.get(item.id) ?? 0;
  }
  return items;
}

async function agentList(db: Database, tenantId: string, where: string, values: unknown[]) {
  return db.query<{ id: string; name: string }>(
    `select distinct a.id, a.name from agents a ${where} order by a.name asc limit 50`,
    [tenantId, ...values],
  );
}

async function deploymentList(db: Database, where: string, values: unknown[]) {
  return db.query<{ id: string; name: string; agent_id: string }>(
    `select distinct d.id, d.name, d.agent_id from deployments d ${where} order by d.name asc limit 50`,
    values,
  );
}

export async function connectionDependencies(
  db: Database,
  tenantId: string,
  kind: ConnectionKind,
  nativeId: string,
): Promise<ConnectionDependencies> {
  if (kind === "provider" || kind === "web-search") {
    const agents = kind === "provider"
      ? await agentList(db, tenantId, `where a.tenant_id = $1`, [])
      : await db.query<{ id: string; name: string }>(
          `select distinct a.id, a.name from agents a
           join agent_versions av on av.agent_id = a.id
           where a.tenant_id = $1
             and (
               av.config->'builtinTools' @> '["web_search"]'::jsonb
               or av.config->'builtinTools' @> '["web_fetch"]'::jsonb
               or av.config->>'webSearchProvider' = $2
             )
           order by a.name asc limit 50`,
          [tenantId, nativeId],
        );
    const deployments = await deploymentList(
      db,
      `join agents a on a.id = d.agent_id where a.tenant_id = $1`,
      [tenantId],
    );
    return {
      agents: agents.map((row) => ({ id: row.id, name: row.name })),
      deployments: deployments.map((row) => ({ id: row.id, name: row.name, agentId: row.agent_id })),
      tools: [],
    };
  }
  if (kind === "secret-ref") {
    const ref = await db.one<{ name: string }>(`select name from secret_refs where id = $1 and tenant_id = $2`, [
      nativeId,
      tenantId,
    ]);
    if (!ref) return { agents: [], deployments: [], tools: [] };
    const tools = await db.query<{ id: string; name: string }>(
      `select distinct t.id, t.name from tools t
       left join tool_secret_refs tsr on tsr.tool_id = t.id and tsr.secret_ref_id = $2
       where t.tenant_id = $1 and (t.config->>'secretRef' = $3 or tsr.tool_id is not null)
       order by t.name asc limit 50`,
      [tenantId, nativeId, ref.name],
    );
    const deployments = await db.query<{ id: string; name: string; agent_id: string }>(
      `select distinct d.id, d.name, d.agent_id from deployments d
       join agent_version_tools avt on avt.version_id = d.version_id
       join tools t on t.id = avt.tool_id
       left join tool_secret_refs tsr on tsr.tool_id = t.id and tsr.secret_ref_id = $2
       where d.tenant_id = $1 and (t.config->>'secretRef' = $3 or tsr.tool_id is not null)
       order by d.name asc limit 50`,
      [tenantId, nativeId, ref.name],
    );
    const agents = await db.query<{ id: string; name: string }>(
      `select distinct a.id, a.name from agents a
       join agent_versions av on av.agent_id = a.id
       join agent_version_tools avt on avt.version_id = av.id
       join tools t on t.id = avt.tool_id
       left join tool_secret_refs tsr on tsr.tool_id = t.id and tsr.secret_ref_id = $2
       where a.tenant_id = $1 and (t.config->>'secretRef' = $3 or tsr.tool_id is not null)
       order by a.name asc limit 50`,
      [tenantId, nativeId, ref.name],
    );
    return {
      agents: agents.map((row) => ({ id: row.id, name: row.name })),
      deployments: deployments.map((row) => ({ id: row.id, name: row.name, agentId: row.agent_id })),
      tools: tools.map((row) => ({ id: row.id, name: row.name })),
    };
  }
  if (kind === "mcp") {
    const tools = await db.query<{ id: string; name: string }>(
      `select id, name from tools where tenant_id = $1 and connection_id = $2 order by name asc`,
      [tenantId, nativeId],
    );
    const deployments = await db.query<{ id: string; name: string; agent_id: string }>(
      `select distinct d.id, d.name, d.agent_id from deployments d
       join agents a on a.id = d.agent_id
       join agent_version_tools avt on avt.version_id = d.version_id
       join tools t on t.id = avt.tool_id
       where t.connection_id = $1 and d.tenant_id = $2`,
      [nativeId, tenantId],
    );
    const agents = await db.query<{ id: string; name: string }>(
      `select distinct a.id, a.name from agents a
       join agent_versions av on av.agent_id = a.id
       join agent_version_tools avt on avt.version_id = av.id
       join tools t on t.id = avt.tool_id
       where t.connection_id = $1 and a.tenant_id = $2`,
      [nativeId, tenantId],
    );
    return {
      agents: agents.map((row) => ({ id: row.id, name: row.name })),
      deployments: deployments.map((row) => ({ id: row.id, name: row.name, agentId: row.agent_id })),
      tools: tools.map((row) => ({ id: row.id, name: row.name })),
    };
  }
  const tools = await db.query<{ id: string; name: string }>(
    `select id, name from tools where tenant_id = $1 and http_connection_id = $2 order by name asc`,
    [tenantId, nativeId],
  );
  const deployments = await db.query<{ id: string; name: string; agent_id: string }>(
    `select distinct d.id, d.name, d.agent_id from deployments d
     join agent_version_tools avt on avt.version_id = d.version_id
     join tools t on t.id = avt.tool_id
     where t.http_connection_id = $1 and d.tenant_id = $2`,
    [nativeId, tenantId],
  );
  const agents = await db.query<{ id: string; name: string }>(
    `select distinct a.id, a.name from agents a
     join agent_versions av on av.agent_id = a.id
     join agent_version_tools avt on avt.version_id = av.id
     join tools t on t.id = avt.tool_id
     where t.http_connection_id = $1 and a.tenant_id = $2`,
    [nativeId, tenantId],
  );
  return {
    agents: agents.map((row) => ({ id: row.id, name: row.name })),
    deployments: deployments.map((row) => ({ id: row.id, name: row.name, agentId: row.agent_id })),
    tools: tools.map((row) => ({ id: row.id, name: row.name })),
  };
}

export async function getUnifiedConnection(
  db: Database,
  config: ServerConfig,
  tenantId: string,
  compositeId: string,
  httpScope?: { projectId: string; environmentId: string; legacyDefault: boolean },
): Promise<ConnectionDetail | undefined> {
  const parsed = parseConnectionId(compositeId);
  if (!parsed) return undefined;
  const secret = secretsKeyFor(config);
  let summary: ConnectionSummary | undefined;
  let detail: Record<string, unknown>;

  if (parsed.kind === "provider") {
    summary = await providerSummary(db, tenantId, secret);
    if (!summary) return undefined;
    const masked = await getMaskedProvider(db, tenantId);
    detail = masked
      ? { provider: masked.provider, name: masked.name, model: masked.model, baseUrl: masked.baseUrl, hasApiKey: masked.hasApiKey }
      : {};
  } else if (parsed.kind === "web-search") {
    summary = (await webSearchSummaries(db, tenantId)).find((entry) => entry.nativeId === parsed.nativeId);
    if (!summary) return undefined;
    const settings = await db.one<{ enabled: boolean; provider: string }>(
      `select enabled, provider from web_search_settings where tenant_id = $1`,
      [tenantId],
    );
    detail = { provider: parsed.nativeId, enabled: settings?.enabled === true, active: settings?.provider === parsed.nativeId };
  } else if (parsed.kind === "secret-ref") {
    summary = (await secretRefSummaries(db, tenantId)).find((entry) => entry.nativeId === parsed.nativeId);
    if (!summary) return undefined;
    const ref = await db.one<{ provider: string }>(
      `select provider from secret_refs where id = $1 and tenant_id = $2`,
      [parsed.nativeId, tenantId],
    );
    detail = { provider: ref?.provider ?? null, hasReference: true };
  } else if (parsed.kind === "mcp") {
    summary = (await mcpSummaries(db, tenantId)).find((entry) => entry.nativeId === parsed.nativeId);
    if (!summary) return undefined;
    const row = await db.one<{ server_url: string; transport: string; auth_type: string }>(
      `select server_url, transport, auth_type from mcp_connections where id = $1 and tenant_id = $2`,
      [parsed.nativeId, tenantId],
    );
    detail = row
      ? { serverUrl: row.server_url, transport: row.transport, authType: row.auth_type }
      : {};
  } else {
    const params: unknown[] = [parsed.nativeId, tenantId];
    let where = `id = $1 and tenant_id = $2`;
    if (httpScope) {
      params.push(httpScope.projectId, httpScope.environmentId, httpScope.legacyDefault);
      where += ` and ((project_id = $3 and environment_id = $4) or ($5::boolean and project_id is null and environment_id is null))`;
    }
    const row = await db.one<HttpConnectionRow>(`select * from http_connections where ${where}`, params);
    if (!row) return undefined;
    summary = httpSummary(row);
    detail = { ...serializeHttpConnection(row as unknown as Record<string, unknown>) };
  }

  summary.credentialVersion = await credentialVersion(db, tenantId, parsed.kind, parsed.nativeId);
  return {
    ...summary,
    detail,
    dependencies: await connectionDependencies(db, tenantId, parsed.kind, parsed.nativeId),
  };
}

export async function testUnifiedConnection(
  db: Database,
  config: ServerConfig,
  webSearch: WebSearchService,
  tenantId: string,
  compositeId: string,
): Promise<ConnectionTestResult | undefined> {
  const parsed = parseConnectionId(compositeId);
  if (!parsed) return undefined;
  const secret = secretsKeyFor(config);
  const started = Date.now();
  const done = (ok: boolean, status: ConnectionStatus, message: string): ConnectionTestResult => ({
    ok,
    status,
    latencyMs: Math.max(0, Date.now() - started),
    message,
  });

  if (parsed.kind === "provider") {
    const credential = await getProviderCredential(db, tenantId, secret).catch(() => undefined);
    if (!credential) return done(false, "unavailable", "No provider credential is configured.");
    try {
      await testProviderConnectionConfig({
        exec: executorFor(db),
        tenantId,
        secret,
        policy: resolveProviderEndpointPolicy(config),
        input: {
          presetId: credential.provider,
          baseUrl: credential.baseUrl,
          ...(credential.apiKey ? { apiKey: credential.apiKey } : {}),
        },
      });
      return done(true, "available", "Provider connection succeeded.");
    } catch {
      return done(false, "error", "Provider connection test failed.");
    }
  }
  if (parsed.kind === "web-search") {
    const credential = await db.one(
      `select provider from web_search_credentials where tenant_id = $1 and provider = $2`,
      [tenantId, parsed.nativeId],
    );
    if (!credential) return undefined;
    try {
      await webSearch.test(tenantId, { provider: parsed.nativeId as never });
      return done(true, "available", "Web search connection succeeded.");
    } catch {
      return done(false, "error", "Web search connection test failed.");
    }
  }
  if (parsed.kind === "secret-ref") {
    const ref = await db.one(`select id from secret_refs where id = $1 and tenant_id = $2`, [
      parsed.nativeId,
      tenantId,
    ]);
    if (!ref) return undefined;
    return done(true, "available", "Secret reference exists; its value was not read.");
  }
  if (parsed.kind === "mcp") {
    const row = await db.one<{ status: string }>(
      `select status from mcp_connections where id = $1 and tenant_id = $2`,
      [parsed.nativeId, tenantId],
    );
    if (!row) return undefined;
    const status = mcpStatus(row.status);
    return done(
      status === "available",
      status,
      status === "available"
        ? "MCP connection is connected."
        : status === "needs_auth"
          ? "MCP connection needs authorization."
          : "MCP connection is not available.",
    );
  }

  const result = await testHttpConnection(db, config, tenantId, parsed.nativeId);
  if (!result) return undefined;
  return {
    ok: result.ok,
    status: result.status,
    latencyMs: result.latencyMs,
    message: result.message,
  };
}

export class CredentialRotationError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "CredentialRotationError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface CredentialRotationView {
  id: string;
  kind: ConnectionKind;
  nativeId: string;
  status: "staged" | "succeeded" | "failed" | "superseded";
  credentialVersion: number;
  createdAt: string;
  completedAt: string | null;
}

export async function credentialVersion(
  db: Database,
  tenantId: string,
  kind: ConnectionKind,
  nativeId: string,
): Promise<number> {
  const row = await db.one<{ count: number }>(
    `select count(*)::int as count from credential_rotations
     where tenant_id = $1 and connection_kind = $2 and native_id = $3 and status = 'succeeded'`,
    [tenantId, kind, nativeId],
  );
  return row?.count ?? 0;
}

async function credentialVersions(db: Database, tenantId: string): Promise<Map<string, number>> {
  const rows = await db.query<{ connection_kind: string; native_id: string; count: number }>(
    `select connection_kind, native_id, count(*)::int as count from credential_rotations
     where tenant_id = $1 and status = 'succeeded'
     group by connection_kind, native_id`,
    [tenantId],
  );
  return new Map(rows.map((row) => [`${row.connection_kind}:${row.native_id}`, row.count]));
}

export async function listConnectionRotations(
  db: Database,
  tenantId: string,
  compositeId: string,
): Promise<CredentialRotationView[] | undefined> {
  const parsed = parseConnectionId(compositeId);
  if (!parsed) return undefined;
  const exists = await getUnifiedConnectionExists(db, tenantId, parsed.kind, parsed.nativeId);
  if (!exists) return undefined;
  const rows = await db.query<Record<string, unknown>>(
    `select * from credential_rotations
     where tenant_id = $1 and connection_kind = $2 and native_id = $3
     order by created_at desc limit 50`,
    [tenantId, parsed.kind, parsed.nativeId],
  );
  let version = await credentialVersion(db, tenantId, parsed.kind, parsed.nativeId);
  return rows.map((row) => {
    const status = String(row.status) as CredentialRotationView["status"];
    const viewVersion = status === "succeeded" ? version-- : version;
    return {
      id: String(row.id),
      kind: parsed.kind,
      nativeId: parsed.nativeId,
      status,
      credentialVersion: Math.max(0, viewVersion),
      createdAt: iso(row.created_at) ?? "",
      completedAt: iso(row.completed_at),
    };
  });
}

async function getUnifiedConnectionExists(
  db: Database,
  tenantId: string,
  kind: ConnectionKind,
  nativeId: string,
): Promise<boolean> {
  if (kind === "provider") {
    return (await db.one(`select 1 from provider_credentials where tenant_id = $1`, [tenantId])) !== undefined
      || (await db.one(`select 1 from provider_connections where tenant_id = $1 limit 1`, [tenantId])) !== undefined
      || (await db.one(`select 1 from credential_rotations where tenant_id = $1 and connection_kind = 'provider'`, [tenantId])) !== undefined;
  }
  if (kind === "web-search") {
    return (await db.one(
      `select 1 from web_search_credentials where tenant_id = $1 and provider = $2`,
      [tenantId, nativeId],
    )) !== undefined;
  }
  if (kind === "secret-ref") {
    return (await db.one(`select 1 from secret_refs where id = $1 and tenant_id = $2`, [nativeId, tenantId])) !== undefined;
  }
  if (kind === "http") {
    return (await db.one(`select 1 from http_connections where id = $1 and tenant_id = $2`, [nativeId, tenantId])) !== undefined;
  }
  return (await db.one(`select 1 from mcp_connections where id = $1 and tenant_id = $2`, [nativeId, tenantId])) !== undefined;
}

export interface RotateConnectionInput {
  apiKey?: string;
  token?: string;
  secretRefId?: string;
  reference?: string;
  provider?: string;
  baseUrl?: string;
  expectedVersion: number;
}

/**
 * Stage, test, then atomically switch a credential (AGT-15). The switch is
 * serialized per connection and CAS-checked against the credential version
 * observed at staging time, so two refreshes cannot overwrite a newer token.
 * A failed staged test leaves the current credential usable and untouched.
 */
export async function rotateConnectionCredential(
  db: Database,
  config: ServerConfig,
  webSearch: WebSearchService,
  tenantId: string,
  compositeId: string,
  input: RotateConnectionInput,
  principalId: string,
): Promise<{ rotationId: string; credentialVersion: number }> {
  const parsed = parseConnectionId(compositeId);
  if (!parsed) {
    throw new CredentialRotationError(404, "NOT_FOUND", "connection not found");
  }
  const secret = secretsKeyFor(config);
  const { kind, nativeId } = parsed;

  const exists = await getUnifiedConnectionExists(db, tenantId, kind, nativeId);
  const isInitialProvider = kind === "provider" && !exists;
  if (!exists && !isInitialProvider) {
    throw new CredentialRotationError(404, "NOT_FOUND", "connection not found");
  }

  let stagedEncrypted: string | null = null;
  let stagedReference: string | null = null;
  let stagedSecretRefId: string | null = null;

  const finishFailed = async (rotationId: string | undefined) => {
    if (rotationId) {
      await db.query(
        `update credential_rotations
         set status = 'failed', staged_encrypted = null, staged_reference = null,
             staged_secret_ref_id = null, completed_at = now()
         where id = $1`,
        [rotationId],
      );
    }
  };

  if (kind === "provider") {
    const apiKey = input.apiKey?.trim();
    if (!apiKey) throw new CredentialRotationError(400, "INVALID_ROTATION", "apiKey is required");
    stagedEncrypted = encryptUiSecret(secret, apiKey);
  } else if (kind === "web-search") {
    const apiKey = input.apiKey?.trim();
    if (!apiKey) throw new CredentialRotationError(400, "INVALID_ROTATION", "apiKey is required");
    stagedEncrypted = encryptUiSecret(secret, apiKey);
  } else if (kind === "mcp") {
    const connection = await db.one<{ auth_type: string }>(
      `select auth_type from mcp_connections where id = $1 and tenant_id = $2`,
      [nativeId, tenantId],
    );
    if (!connection) throw new CredentialRotationError(404, "NOT_FOUND", "connection not found");
    if (connection.auth_type === "oauth") {
      throw new CredentialRotationError(
        400,
        "OAUTH_REAUTHORIZATION_REQUIRED",
        "OAuth credentials rotate through reauthorization, not token replacement.",
      );
    }
    const token = input.token?.trim() || input.apiKey?.trim();
    if (!token) throw new CredentialRotationError(400, "INVALID_ROTATION", "token is required");
    stagedEncrypted = encryptUiSecret(secret, token);
  } else if (kind === "http") {
    const refId = input.secretRefId?.trim();
    if (!refId) throw new CredentialRotationError(400, "INVALID_ROTATION", "secretRefId is required");
    const ref = await db.one(`select id from secret_refs where id = $1 and tenant_id = $2`, [refId, tenantId]);
    if (!ref) throw new CredentialRotationError(400, "INVALID_ROTATION", "secretRefId does not exist in this workspace");
    stagedSecretRefId = refId;
  } else {
    const reference = input.reference?.trim();
    if (!reference) throw new CredentialRotationError(400, "INVALID_ROTATION", "reference is required");
    stagedReference = reference;
  }

  const rotationId = randomUUID();
  await db.query(
    `insert into credential_rotations(
       id, tenant_id, connection_kind, native_id, status, staged_encrypted,
       staged_reference, staged_secret_ref_id, expected_version, created_by
     ) values ($1, $2, $3, $4, 'staged', $5, $6, $7, $8, $9)`,
    [rotationId, tenantId, kind, nativeId, stagedEncrypted, stagedReference, stagedSecretRefId, input.expectedVersion, principalId],
  );

  const failStaged = async (message: string): Promise<never> => {
    await finishFailed(rotationId);
    throw new CredentialRotationError(400, "ROTATION_TEST_FAILED", message);
  };

  try {
    if (kind === "provider") {
      const existing = await getProviderCredential(db, tenantId, secret).catch(() => undefined);
      const stagedKey = decryptUiSecret(secret, stagedEncrypted!);
      await testProviderConnectionConfig({
        exec: executorFor(db),
        tenantId,
        secret,
        policy: resolveProviderEndpointPolicy(config),
        input: {
          presetId: input.provider ?? existing?.provider ?? "openai",
          baseUrl: input.baseUrl ?? existing?.baseUrl ?? "https://api.openai.com",
          apiKey: stagedKey,
        },
      });
    } else if (kind === "web-search") {
      await webSearch.test(tenantId, {
        provider: nativeId as never,
        apiKey: decryptUiSecret(secret, stagedEncrypted!),
      });
    } else if (kind === "mcp") {
      const connection = await db.one<{
        id: string;
        server_url: string;
        transport: "streamable_http" | "sse";
        auth_type: string;
      }>(`select id, server_url, transport, auth_type from mcp_connections where id = $1 and tenant_id = $2`, [
        nativeId,
        tenantId,
      ]);
      if (!connection) throw new Error("connection missing");
      const transport = new McpSdkTransport({
        connectionId: connection.id,
        serverUrl: connection.server_url,
        transport: connection.transport,
        headers: { authorization: `Bearer ${decryptUiSecret(secret, stagedEncrypted!)}` },
        fetch: createGuardedFetch(
          { allowPrivateUrls: resolveMcpConfig(config).allowPrivateUrls },
          fetch,
        ),
        timeoutMs: resolveMcpConfig(config).requestTimeoutMs,
        cacheTtlMs: 0,
      });
      try {
        await transport.listTools();
      } finally {
        await transport.close().catch(() => undefined);
      }
    } else if (kind === "http") {
      const row = await db.one<{
        base_url: string;
        health_path: string | null;
        auth_type?: string;
        auth_config?: Record<string, unknown> | null;
      }>(
        `select base_url, health_path, auth_type, auth_config from http_connections where id = $1 and tenant_id = $2`,
        [nativeId, tenantId],
      );
      if (!row) throw new Error("connection missing");
      const value = await resolveStoredSecret(db, tenantId, stagedSecretRefId!);
      if (row.health_path && row.health_path.trim().length > 0) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5_000);
        try {
          const baseUrl = new URL(row.base_url);
          const candidate = /^https?:\/\//i.test(row.health_path)
            ? new URL(row.health_path)
            : new URL(row.health_path, baseUrl);
          if (row.health_path.startsWith("//") || candidate.origin !== baseUrl.origin) {
            throw new Error("health check destination origin mismatch");
          }
          const targetUrl = await validateHttpDestination(candidate.toString(), {
            approvedOrigin: baseUrl.origin,
            allowedHosts: [baseUrl.hostname],
          });
          const headers: Record<string, string> = {};
          const authConfig = row.auth_config ?? {};
          const authType = row.auth_type ?? "bearer";
          if (authType === "api_key" && value) {
            const location = authConfig.location === "query" ? "query" : "header";
            const name = location === "query"
              ? (typeof authConfig.paramName === "string" ? authConfig.paramName : "")
              : (typeof authConfig.headerName === "string" ? authConfig.headerName : "");
            if (name) {
              applyHttpAuthToHeadersAndUrl(targetUrl, headers, { type: "api_key", location, name, value });
            }
          } else if (authType === "basic" && value && typeof authConfig.username === "string" && authConfig.username) {
            applyHttpAuthToHeadersAndUrl(targetUrl, headers, {
              type: "basic",
              username: authConfig.username,
              password: value,
            });
          } else if (value) {
            applyHttpAuthToHeadersAndUrl(targetUrl, headers, {
              type: "bearer",
              token: value,
              ...(typeof authConfig.headerName === "string" && authConfig.headerName
                ? { headerName: authConfig.headerName }
                : {}),
              ...(typeof authConfig.prefix === "string" ? { prefix: authConfig.prefix } : {}),
            });
          }
          const response = await fetch(targetUrl.toString(), {
            method: "GET",
            headers,
            redirect: "manual",
            signal: controller.signal,
          });
          await readBoundedBodyBytes(response, 64 * 1024);
          if (!response.ok) throw new Error("health check failed");
        } finally {
          clearTimeout(timer);
        }
      }
    } else {
      const ref = await db.one<{ provider: string; reference: string }>(
        `select provider, reference from secret_refs where id = $1 and tenant_id = $2`,
        [nativeId, tenantId],
      );
      if (!ref) throw new Error("connection missing");
      const value = await resolveSecretReference({ provider: ref.provider, reference: stagedReference! });
      if (!value) throw new Error("empty secret value");
    }
  } catch (error) {
    if (error instanceof CredentialRotationError) throw error;
    return failStaged("Staged credential failed validation; the current credential is unchanged.");
  }

  try {
    return await db.tx(async (client) => {
      await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [
        `credential-rotation:${tenantId}:${kind}:${nativeId}`,
      ]);
      const currentVersion = (
        await client.query<{ count: number }>(
          `select count(*)::int as count from credential_rotations
           where tenant_id = $1 and connection_kind = $2 and native_id = $3 and status = 'succeeded'`,
          [tenantId, kind, nativeId],
        )
      ).rows[0]?.count ?? 0;
      if (currentVersion !== input.expectedVersion) {
        throw new CredentialRotationError(
          409,
          "ROTATION_SUPERSEDED",
          "The credential changed since this rotation was staged; restage against the current version.",
        );
      }
      if (kind === "provider") {
        const existing = await client.query<{ provider: string; base_url: string; model: string | null }>(
          `select provider, base_url, model from provider_credentials where tenant_id = $1 for update`,
          [tenantId],
        );
        const binding = await client.query<{ connection_id: string }>(
          `select connection_id from provider_default_bindings where tenant_id = $1`,
          [tenantId],
        );
        const connection = binding.rows[0]
          ? (
              await client.query<{
                id: string;
                preset_id: string;
                base_url: string;
                protocol: string;
              }>(
                `select id, preset_id, base_url, protocol from provider_connections
                 where id = $1 and tenant_id = $2 for update`,
                [binding.rows[0].connection_id, tenantId],
              )
            ).rows[0]
          : (
              await client.query<{
                id: string;
                preset_id: string;
                base_url: string;
                protocol: string;
              }>(
                `select id, preset_id, base_url, protocol from provider_connections
                 where tenant_id = $1 and legacy_managed = true
                 order by created_at asc limit 1 for update`,
                [tenantId],
              )
            ).rows[0];
        const providerId = input.provider ?? existing.rows[0]?.provider ?? connection?.preset_id ?? "openai";
        const catalogue = cataloguePreset(providerId);
        const baseUrl =
          input.baseUrl ??
          (connection?.preset_id === providerId && connection?.base_url
            ? connection.base_url
            : undefined) ??
          existing.rows[0]?.base_url ??
          catalogue?.defaultBaseUrl ??
          "https://api.openai.com";
        const model = existing.rows[0]?.model ?? null;
        if (connection) {
          // Rotate the default/legacy connection and its compatibility mirror
          // atomically; other tenant connections stay untouched.
          await client.query(
            `update provider_connections
             set preset_id = $3, protocol = $4, base_url = $5,
                 encrypted_api_key = $6, secret_ref_id = null,
                 credential_version = credential_version + 1,
                 version = version + 1, updated_at = now()
             where id = $1 and tenant_id = $2`,
            [
              connection.id,
              tenantId,
              providerId,
              catalogue?.protocol ?? connection.protocol,
              baseUrl,
              stagedEncrypted,
            ],
          );
          invalidateProviderModelCache(tenantId, connection.id);
        }
        await client.query(
          `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
           values ($1, $2, $3, $4, $5)
           on conflict (tenant_id) do update
             set provider = excluded.provider, base_url = excluded.base_url, model = excluded.model,
                 encrypted_api_key = excluded.encrypted_api_key, updated_at = now()`,
          [tenantId, providerId, baseUrl, model, stagedEncrypted],
        );
      } else if (kind === "web-search") {
        await client.query(
          `update web_search_credentials set encrypted_api_key = $3, updated_at = now()
           where tenant_id = $1 and provider = $2`,
          [tenantId, nativeId, stagedEncrypted],
        );
      } else if (kind === "mcp") {
        const row = (
          await client.query<{ encrypted_credentials: string | null; auth_config: Record<string, unknown> }>(
            `select encrypted_credentials, auth_config from mcp_connections where id = $1 and tenant_id = $2 for update`,
            [nativeId, tenantId],
          )
        ).rows[0];
        if (!row) throw new CredentialRotationError(404, "NOT_FOUND", "connection not found");
        const credentials = decryptMcpCredentials(secret, row.encrypted_credentials);
        const headers: Record<string, string> = { ...(credentials.headers ?? {}) };
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === "authorization") delete headers[key];
        }
        headers.Authorization = `Bearer ${decryptUiSecret(secret, stagedEncrypted!)}`;
        credentials.headers = headers;
        await client.query(
          `update mcp_connections set encrypted_credentials = $3, status = 'connected', last_error = null, updated_at = now()
           where id = $1 and tenant_id = $2`,
          [nativeId, tenantId, encryptMcpCredentials(secret, credentials)],
        );
      } else if (kind === "http") {
        const updated = await client.query(
          `update http_connections
           set auth_secret_ref_id = $3,
               encrypted_secret = null,
               auth_type = case when auth_type = 'none' then 'bearer' else auth_type end,
               test_proof = 'none',
               status = 'unavailable',
               last_error_code = null,
               revision = revision + 1,
               updated_at = now()
           where id = $1 and tenant_id = $2`,
          [nativeId, tenantId, stagedSecretRefId],
        );
        if ((updated.rowCount ?? 0) === 0) throw new CredentialRotationError(404, "NOT_FOUND", "connection not found");
      } else {
        const updated = await client.query(
          `update secret_refs set reference = $3 where id = $1 and tenant_id = $2`,
          [nativeId, tenantId, stagedReference],
        );
        if ((updated.rowCount ?? 0) === 0) throw new CredentialRotationError(404, "NOT_FOUND", "connection not found");
      }
      await client.query(
        `update credential_rotations
         set status = 'succeeded', staged_encrypted = null, staged_reference = null,
             staged_secret_ref_id = null, completed_at = now()
         where id = $1`,
        [rotationId],
      );
      return { rotationId, credentialVersion: currentVersion + 1 };
    });
  } catch (error) {
    if (error instanceof CredentialRotationError && error.code === "ROTATION_SUPERSEDED") {
      await db.query(
        `update credential_rotations
         set status = 'superseded', staged_encrypted = null, staged_reference = null,
             staged_secret_ref_id = null, completed_at = now()
         where id = $1`,
        [rotationId],
      );
    } else {
      await finishFailed(rotationId);
    }
    throw error;
  }
}

export async function revokeConnectionCredential(
  db: Database,
  config: ServerConfig,
  tenantId: string,
  compositeId: string,
  input: { reason?: string; principalId: string },
): Promise<{ revoked: true }> {
  const parsed = parseConnectionId(compositeId);
  if (!parsed) throw new CredentialRotationError(404, "NOT_FOUND", "connection not found");
  const { kind, nativeId } = parsed;
  const exists = await getUnifiedConnectionExists(db, tenantId, kind, nativeId);
  if (!exists) throw new CredentialRotationError(404, "NOT_FOUND", "connection not found");
  const secret = secretsKeyFor(config);

  await db.tx(async (client) => {
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [
      `credential-rotation:${tenantId}:${kind}:${nativeId}`,
    ]);
    if (kind === "provider") {
      await client.query(`delete from provider_default_bindings where tenant_id = $1`, [tenantId]);
      await client.query(`delete from provider_connections where tenant_id = $1`, [tenantId]);
      await client.query(`delete from provider_credentials where tenant_id = $1`, [tenantId]);
      invalidateProviderModelCache(tenantId);
    } else if (kind === "web-search") {
      await client.query(`delete from web_search_credentials where tenant_id = $1 and provider = $2`, [
        tenantId,
        nativeId,
      ]);
    } else if (kind === "mcp") {
      const row = (
        await client.query<{ encrypted_credentials: string | null; auth_type: string; auth_config: Record<string, unknown> }>(
          `select encrypted_credentials, auth_type, auth_config from mcp_connections where id = $1 and tenant_id = $2 for update`,
          [nativeId, tenantId],
        )
      ).rows[0];
      if (!row) throw new CredentialRotationError(404, "NOT_FOUND", "connection not found");
      const credentials = decryptMcpCredentials(secret, row.encrypted_credentials);
      const authConfig = { ...(row.auth_config ?? {}) } as Record<string, unknown>;
      if (row.auth_type === "oauth") {
        delete credentials.tokens;
        delete credentials.client;
        delete authConfig.discovery;
      } else if (row.auth_type === "bearer") {
        delete credentials.headers;
      }
      const encrypted =
        Object.keys(credentials).length > 0 ? encryptMcpCredentials(secret, credentials) : null;
      await client.query(
        `update mcp_connections set encrypted_credentials = $3, auth_config = $4::jsonb, status = 'needs_auth', updated_at = now()
         where id = $1 and tenant_id = $2`,
        [nativeId, tenantId, encrypted, JSON.stringify(authConfig)],
      );
      await client.query(`delete from mcp_oauth_states where connection_id = $1 and tenant_id = $2`, [
        nativeId,
        tenantId,
      ]);
    } else if (kind === "http") {
      await client.query(
        `update http_connections
         set status = 'disabled',
             auth_secret_ref_id = null,
             encrypted_secret = null,
             auth_config = '{}'::jsonb,
             test_proof = 'none',
             last_error_code = 'REVOKED',
             revision = revision + 1,
             updated_at = now()
         where id = $1 and tenant_id = $2`,
        [nativeId, tenantId],
      );
    } else {
      await client.query(`delete from secret_refs where id = $1 and tenant_id = $2`, [nativeId, tenantId]);
    }
    await client.query(
      `insert into connection_revocations(id, tenant_id, connection_kind, native_id, reason, revoked_by)
       values ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), tenantId, kind, nativeId, input.reason?.trim().slice(0, 500) ?? null, input.principalId],
    );
    // Any still-staged rotations for the revoked identity are dead.
    await client.query(
      `update credential_rotations
       set status = 'superseded', staged_encrypted = null, staged_reference = null,
           staged_secret_ref_id = null, completed_at = now()
       where tenant_id = $1 and connection_kind = $2 and native_id = $3 and status = 'staged'`,
      [tenantId, kind, nativeId],
    );
  });
  return { revoked: true };
}
