import type { Database } from "../../db/src/db.js";
import type { ServerConfig } from "./config.js";
import { getMaskedProvider, getProviderCredential, secretsKeyFor, testProviderConnection } from "./providers.js";
import { resolveStoredSecret } from "./secrets.js";
import type { WebSearchService } from "./web-search/service.js";

export type ConnectionKind = "provider" | "web-search" | "secret-ref" | "mcp" | "http";
export type ConnectionStatus = "available" | "unavailable" | "needs_auth" | "error" | "disabled";

export interface ConnectionSummary {
  id: string;
  kind: ConnectionKind;
  nativeId: string;
  name: string;
  status: ConnectionStatus;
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
  health_path: string;
  auth_secret_ref_id: string | null;
  status: ConnectionStatus;
  last_health_at: Date | null;
  last_error_code: string | null;
  revision: number;
}

export function serializeHttpConnection(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    projectId: (row.project_id as string | null) ?? null,
    environmentId: (row.environment_id as string | null) ?? null,
    name: String(row.name),
    baseUrl: String(row.base_url),
    healthPath: String(row.health_path),
    hasAuth: row.auth_secret_ref_id !== null && row.auth_secret_ref_id !== undefined,
    status: String(row.status),
    lastHealthAt: iso(row.last_health_at),
    lastErrorCode: (row.last_error_code as string | null) ?? null,
    revision: Number(row.revision),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function httpSummary(row: HttpConnectionRow): ConnectionSummary {
  return {
    id: connectionCompositeId("http", row.id),
    kind: "http",
    nativeId: row.id,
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
  let detail: Record<string, unknown> = {};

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
    detail = serializeHttpConnection(row as unknown as Record<string, unknown>);
  }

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
      await testProviderConnection(credential);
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

  const row = await db.one<HttpConnectionRow>(
    `select * from http_connections where id = $1 and tenant_id = $2`,
    [parsed.nativeId, tenantId],
  );
  if (!row) return undefined;
  if (row.status === "disabled") {
    return done(false, "disabled", "HTTP connection is disabled.");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const headers: Record<string, string> = {};
    if (row.auth_secret_ref_id) {
      const value = await resolveStoredSecret(db, tenantId, row.auth_secret_ref_id).catch(() => undefined);
      if (value) headers.authorization = `Bearer ${value}`;
    }
    const url = new URL(row.health_path || "/health", row.base_url).toString();
    const response = await fetch(url, { headers, signal: controller.signal });
    await response.body?.cancel().catch(() => undefined);
    const status: ConnectionStatus =
      response.status >= 200 && response.status < 300
        ? "available"
        : response.status === 401 || response.status === 403
          ? "needs_auth"
          : "error";
    await db.query(
      `update http_connections set status = $3, last_health_at = now(), last_error_code = $4, updated_at = now()
       where id = $1 and tenant_id = $2`,
      [row.id, tenantId, status, response.ok ? null : `HTTP_${response.status}`],
    );
    return done(
      response.ok,
      status,
      response.ok ? "HTTP connection succeeded." : "HTTP connection test failed.",
    );
  } catch {
    await db.query(
      `update http_connections set status = 'error', last_health_at = now(), last_error_code = 'NETWORK_ERROR', updated_at = now()
       where id = $1 and tenant_id = $2`,
      [row.id, tenantId],
    );
    return done(false, "error", "HTTP connection test failed.");
  } finally {
    clearTimeout(timer);
  }
}
