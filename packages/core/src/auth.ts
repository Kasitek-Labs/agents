import { createHash } from "node:crypto";
import type { Database } from "../../db/src/db.js";

export interface AuthContext {
  tenantId: string;
  principalId: string;
  grants: readonly string[];
  role: "admin" | "user";
  /** Trusted attribution from the authenticating API key, when available. */
  keyLabel?: string | null;
  /** Server-side group restriction bound to the authenticating API key. */
  restrictedProjectId?: string | null;
  /** True when this API key carries its own explicit grant set (not inherited). */
  scopedGrants?: boolean;
  /**
   * Set when the caller authenticated with a deployment-scoped browser
   * session token (AGT-26) instead of an API key. Route enforcement in the
   * API layer restricts these tokens to interaction routes bound to one
   * deployment.
   */
  embedded?: {
    sessionId: string;
    audience: string;
    allowedOrigins: readonly string[];
    agentId: string;
    deploymentId: string;
    businessSubject: string | null;
    expiresAt: string;
  };
  /**
   * Set when the caller authenticated with a short-lived Cloud-issued paired
   * access token constrained by DPoP (RFC 9449). The local principal is an
   * individual non-admin identity limited to the local pairing ceiling.
   */
  paired?: {
    pairingId: string;
    cloudIssuer: string;
    cloudSubject: string;
    cloudWorkspaceId: string;
    product: string;
    dpopJkt: string;
    tokenJti: string;
    tokenExpiresAt: string;
    permissions: readonly string[];
    serverId: string;
  };
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export async function seedIdentity(
  db: Database,
  input: {
    tenantId: string;
    tenantName?: string;
    principalId: string;
    principalName?: string;
    grants?: readonly string[];
    role?: "admin" | "user";
    apiKey: string;
  },
): Promise<void> {
  await db.query(
    `insert into tenants(id, name) values ($1, $2)
     on conflict (id) do update set name = excluded.name`,
    [input.tenantId, input.tenantName ?? input.tenantId],
  );
  await db.query(
    `insert into principals(id, tenant_id, name, grants, role) values ($1, $2, $3, $4::jsonb, $5)
     on conflict (id) do update set tenant_id = excluded.tenant_id, name = excluded.name, grants = excluded.grants, role = excluded.role`,
    [input.principalId, input.tenantId, input.principalName ?? input.principalId, JSON.stringify(input.grants ?? []), input.role ?? "user"],
  );
  await db.query(
    `insert into api_keys(key_hash, tenant_id, principal_id, label)
     values ($1, $2, $3, $4)
     on conflict (key_hash) do update set revoked_at = null, expires_at = null`,
    [hashApiKey(input.apiKey), input.tenantId, input.principalId, "seed"],
  );
}

export async function authenticate(db: Database, header: string | undefined): Promise<AuthContext | undefined> {
  if (!header?.startsWith("Bearer ")) return undefined;
  const key = header.slice("Bearer ".length).trim();
  if (!key) return undefined;
  const keyHash = hashApiKey(key);
  const row = await db.one<{
    tenant_id: string;
    principal_id: string;
    grants: string[];
    key_grants: string[] | null;
    role: string;
    expires_at: Date | null;
    label: string | null;
    project_id: string | null;
  }>(
    `select k.tenant_id, k.principal_id, p.grants, k.grants as key_grants, p.role, k.expires_at,
            k.label, k.project_id
     from api_keys k
     join principals p on p.id = k.principal_id
     where k.key_hash = $1 and k.revoked_at is null`,
    [keyHash],
  );
  if (!row) {
    // Deployment-scoped browser session tokens (AGT-26): lookup by hash,
    // honoring expiry and revocation on every request.
    const embedded = await db.one<{
      id: string;
      tenant_id: string;
      principal_id: string;
      business_subject: string | null;
      audience: string;
      allowed_origins: string[];
      agent_id: string;
      deployment_id: string;
      expires_at: Date;
      role: string;
    }>(
      `select bs.id, bs.tenant_id, bs.principal_id, bs.business_subject, bs.audience,
              bs.allowed_origins, bs.agent_id, bs.deployment_id, bs.expires_at, p.role
       from browser_sessions bs
       join principals p on p.id = bs.principal_id and p.tenant_id = bs.tenant_id
       where bs.token_hash = $1 and bs.revoked_at is null and bs.expires_at > now()`,
      [keyHash],
    );
    if (!embedded) return undefined;
    return {
      tenantId: embedded.tenant_id,
      principalId: embedded.principal_id,
      grants: [],
      role: embedded.role === "admin" ? "admin" : "user",
      embedded: {
        sessionId: embedded.id,
        audience: embedded.audience,
        allowedOrigins: embedded.allowed_origins ?? [],
        agentId: embedded.agent_id,
        deploymentId: embedded.deployment_id,
        businessSubject: embedded.business_subject,
        expiresAt: embedded.expires_at instanceof Date ? embedded.expires_at.toISOString() : String(embedded.expires_at),
      },
    };
  }
  if (row.expires_at && row.expires_at.getTime() <= Date.now()) return undefined;
  await db.query(
    `update api_keys set last_used_at = now()
     where key_hash = $1
       and (last_used_at is null or last_used_at < now() - interval '1 minute')`,
    [keyHash],
  ).catch(() => undefined);
  return {
    tenantId: row.tenant_id,
    principalId: row.principal_id,
    // Scoped developer keys carry their own grant set (AGT-49); null inherits.
    grants: row.key_grants ?? row.grants ?? [],
    role: row.role === "admin" ? "admin" : "user",
    keyLabel: row.label ?? null,
    restrictedProjectId: row.project_id ?? null,
    scopedGrants: row.key_grants !== null,
  };
}
