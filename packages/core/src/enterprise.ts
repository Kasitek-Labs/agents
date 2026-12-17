import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Database } from "../../db/src/db.js";
import { canonicalManifestJson } from "./applications.js";
import { hashApiKey } from "./auth.js";
import { decryptUiSecret, encryptUiSecret } from "./ui-auth.js";

/**
 * Plan 7 enterprise federated identity adapter core (AGT-53).
 *
 * Identity providers are configured explicitly, group mappings are explicit
 * allow-list rules, and any IdP/network failure fails closed. There is no
 * fallback to local accounts, default roles, or wildcard grants.
 */

export interface EnterpriseErrorOptions {
  fieldPath?: string;
  details?: unknown;
}

export class EnterpriseError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldPath?: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, options: EnterpriseErrorOptions = {}) {
    super(message);
    this.name = "EnterpriseError";
    this.status = status;
    this.code = code;
    if (options.fieldPath !== undefined) this.fieldPath = options.fieldPath;
    if (options.details !== undefined) this.details = options.details;
  }
}

export type IdentityProviderProtocol = "oidc";
export type IdentityProviderStatus = "active" | "disabled";
export type IdentityGroupRole = "admin" | "user";

export interface IdentityProviderView {
  id: string;
  tenantId: string;
  name: string;
  protocol: IdentityProviderProtocol;
  issuer: string | null;
  authorizationEndpoint: string | null;
  tokenEndpoint: string;
  userinfoEndpoint: string;
  jwksUri: string | null;
  clientId: string;
  hasClientSecret: boolean;
  scopes: string[];
  groupClaim: string;
  status: IdentityProviderStatus;
  revision: number;
  createdByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IdentityGroupMappingView {
  id: string;
  tenantId: string;
  providerId: string;
  groupValue: string;
  role: IdentityGroupRole;
  grants: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface IdentityProviderSnapshot {
  provider: IdentityProviderView;
  mappings: IdentityGroupMappingView[];
}

export interface IdentityProviderRevisionView {
  id: string;
  tenantId: string;
  providerId: string;
  revision: number;
  snapshot: IdentityProviderSnapshot;
  digest: string;
  createdByPrincipalId: string | null;
  createdAt: string;
}

export interface FederatedAuthority {
  mapped: boolean;
  role: IdentityGroupRole;
  grants: string[];
  matchedGroups: string[];
}

export interface CreateIdentityProviderInput {
  tenantId: string;
  principalId: string;
  name: string;
  protocol?: IdentityProviderProtocol;
  issuer?: string | null;
  tokenEndpoint: string;
  userinfoEndpoint: string;
  jwksUri?: string | null;
  authorizationEndpoint?: string | null;
  clientId: string;
  clientSecret?: string | null;
  scopes?: string[];
  groupClaim?: string;
  secretsKey?: string;
}

export interface IdentityProviderPatch {
  name?: string;
  protocol?: IdentityProviderProtocol;
  issuer?: string | null;
  tokenEndpoint?: string;
  userinfoEndpoint?: string;
  jwksUri?: string | null;
  authorizationEndpoint?: string | null;
  clientId?: string;
  clientSecret?: string | null;
  scopes?: string[];
  groupClaim?: string;
}

export interface UpdateIdentityProviderInput {
  tenantId: string;
  id: string;
  expectedRevision: number;
  principalId: string;
  secretsKey?: string;
  patch: IdentityProviderPatch;
}

export interface SetIdentityProviderStatusInput {
  tenantId: string;
  id: string;
  status: IdentityProviderStatus;
  principalId?: string;
}

export interface RollbackIdentityProviderInput {
  tenantId: string;
  providerId: string;
  revision: number;
  principalId: string;
}

export interface CreateIdentityGroupMappingInput {
  tenantId: string;
  providerId: string;
  principalId?: string;
  groupValue: string;
  role: IdentityGroupRole;
  grants: string[];
  enabled?: boolean;
}

export interface UpdateIdentityGroupMappingInput {
  tenantId: string;
  id: string;
  providerId?: string;
  principalId?: string;
  expectedRevision?: number;
  expectedUpdatedAt?: string | Date;
  patch: {
    groupValue?: string;
    role?: IdentityGroupRole;
    grants?: string[];
    enabled?: boolean;
  };
}

export interface DeleteIdentityGroupMappingInput {
  tenantId: string;
  id: string;
  providerId?: string;
  principalId?: string;
}

export interface ExchangeFederatedLoginInput {
  tenantId: string;
  providerId: string;
  code: string;
  redirectUri?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /**
   * Key used to decrypt the stored IdP client secret. Required only when the
   * provider has a client secret configured.
   */
  secretsKey?: string;
}

export interface FederatedLoginResult {
  principal: {
    id: string;
    tenantId: string;
    name: string;
    role: IdentityGroupRole;
    grants: string[];
  };
  token: string;
  expiresAt: string;
  role: IdentityGroupRole;
  grants: string[];
  subject: string;
  groups: string[];
  providerId: string;
}

export interface FederatedRecomputeResult {
  updated: number;
  revoked: number;
}

export interface ReconcileFederatedPrincipalInput {
  tenantId: string;
  providerId: string;
  subject: string;
  groups: string[];
}

export interface ReconcileFederatedPrincipalResult extends FederatedAuthority {
  principalId: string;
  subject: string;
  groups: string[];
}

export interface ResolvedFederatedSession {
  federationSessionId: string;
  providerId: string;
  subject: string;
  principalId: string;
  active: boolean;
  reason?: string;
}

interface IdentityProviderRow {
  id: string;
  tenant_id: string;
  name: string;
  protocol: string;
  issuer: string | null;
  authorization_endpoint: string | null;
  token_endpoint: string;
  userinfo_endpoint: string;
  jwks_uri: string | null;
  client_id: string;
  client_secret_encrypted: string | null;
  scopes: unknown;
  group_claim: string;
  status: string;
  revision: number;
  created_by_principal_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface IdentityGroupMappingRow {
  id: string;
  tenant_id: string;
  provider_id: string;
  group_value: string;
  role: string;
  grants: unknown;
  enabled: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

interface IdentityProviderRevisionRow {
  id: string;
  tenant_id: string;
  provider_id: string;
  revision: number;
  snapshot: unknown;
  digest: string;
  created_by_principal_id: string | null;
  created_at: Date | string;
}

interface IdentityPrincipalRow {
  id: string;
  tenant_id: string;
  provider_id: string;
  subject: string;
  principal_id: string;
  groups: unknown;
}

interface FederationSessionInfoRow {
  id: string;
  tenant_id: string;
  provider_id: string;
  principal_id: string;
  subject: string;
  revoked_at: Date | string | null;
  expires_at: Date | string;
  provider_status: string | null;
}

const FEDERATION_SESSION_TTL_SECONDS = 3600;
const FEDERATED_GRANT_PATTERN = /^[a-z][a-z0-9_-]*:[a-z_][a-z0-9_-]*$/;
const DEFAULT_SCOPES = ["openid", "profile", "email"];
const DEFAULT_PROVIDER_TIMEOUT_MS = 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const direct = (error as { code?: unknown }).code;
  if (direct === "23505") return true;
  const cause = (error as { cause?: unknown }).cause;
  return isRecord(cause) && cause.code === "23505";
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" ? value : null;
}

function timeMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") return Date.parse(value);
  if (typeof value === "number") return value;
  return Number.NaN;
}

function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string");
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((entry): entry is string => typeof entry === "string");
      }
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeStringList(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function normalizeIdpGroups(value: unknown): string[] {
  if (typeof value === "string") {
    return normalizeStringList(value.split(","));
  }
  if (Array.isArray(value)) {
    return normalizeStringList(value.filter((entry): entry is string => typeof entry === "string"));
  }
  return [];
}

function invalidProvider(message: string, fieldPath?: string): never {
  throw new EnterpriseError(400, "INVALID_IDENTITY_PROVIDER", message, fieldPath ? { fieldPath } : {});
}

function invalidMapping(message: string, fieldPath?: string): never {
  throw new EnterpriseError(400, "INVALID_IDENTITY_GROUP_MAPPING", message, fieldPath ? { fieldPath } : {});
}

function validateRequiredString(value: unknown, fieldPath: string): string {
  if (typeof value !== "string" || !value.trim()) {
    invalidProvider(`${fieldPath} is required`, fieldPath);
  }
  return value.trim();
}

function validateHttpUrl(value: unknown, fieldPath: string): string {
  if (typeof value !== "string" || !value.trim()) {
    invalidProvider(`${fieldPath} must be an http(s) URL`, fieldPath);
  }
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    invalidProvider(`${fieldPath} must be a valid URL`, fieldPath);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    invalidProvider(`${fieldPath} must use http or https`, fieldPath);
  }
  return trimmed;
}

function validateOptionalHttpUrl(value: unknown, fieldPath: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") invalidProvider(`${fieldPath} must be a URL string`, fieldPath);
  if (!value.trim()) return null;
  return validateHttpUrl(value, fieldPath);
}

function validateProviderProtocol(value: unknown): IdentityProviderProtocol {
  if (value === undefined) return "oidc";
  if (value !== "oidc") invalidProvider("protocol must be oidc", "protocol");
  return "oidc";
}

function validateScopes(value: unknown): string[] {
  if (value === undefined) return [...DEFAULT_SCOPES];
  if (!Array.isArray(value)) invalidProvider("scopes must be an array of strings", "scopes");
  const scopes = normalizeStringList(
    value.map((entry) => {
      if (typeof entry !== "string") invalidProvider("scopes must be an array of strings", "scopes");
      return entry;
    }),
  );
  return scopes;
}

function validateGroupClaim(value: unknown): string {
  if (value === undefined) return "groups";
  if (typeof value !== "string" || !value.trim()) {
    invalidProvider("groupClaim must be a non-empty string", "groupClaim");
  }
  return value.trim();
}

function validateMappingRole(value: unknown): IdentityGroupRole {
  if (value !== "admin" && value !== "user") {
    invalidMapping("role must be admin or user", "role");
  }
  return value;
}

function validateMappingGrants(value: unknown): string[] {
  if (!Array.isArray(value)) {
    invalidMapping("grants must be an array of permission strings", "grants");
  }
  const grants: string[] = [];
  for (const grant of value) {
    if (typeof grant !== "string") {
      invalidMapping("grants must be an array of permission strings", "grants");
    }
    if (grant.includes("*")) {
      invalidMapping("wildcard grants are not allowed in the pilot", "grants");
    }
    if (!FEDERATED_GRANT_PATTERN.test(grant)) {
      invalidMapping("grants must be permission strings like area:action", "grants");
    }
    grants.push(grant);
  }
  return [...new Set(grants)].sort();
}

function sanitizeProvider(row: IdentityProviderRow): IdentityProviderView {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    protocol: "oidc",
    issuer: row.issuer ?? null,
    authorizationEndpoint: row.authorization_endpoint ?? null,
    tokenEndpoint: row.token_endpoint,
    userinfoEndpoint: row.userinfo_endpoint,
    jwksUri: row.jwks_uri ?? null,
    clientId: row.client_id,
    hasClientSecret:
      typeof row.client_secret_encrypted === "string" && row.client_secret_encrypted.length > 0,
    scopes: parseStringArray(row.scopes),
    groupClaim: row.group_claim,
    status: row.status === "disabled" ? "disabled" : "active",
    revision: Number(row.revision),
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: iso(row.created_at) ?? "",
    updatedAt: iso(row.updated_at) ?? "",
  };
}

function sanitizeMapping(row: IdentityGroupMappingRow): IdentityGroupMappingView {
  const grants = parseStringArray(row.grants);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    providerId: row.provider_id,
    groupValue: row.group_value,
    role: row.role === "admin" ? "admin" : "user",
    grants,
    enabled: row.enabled === true,
    createdAt: iso(row.created_at) ?? "",
    updatedAt: iso(row.updated_at) ?? "",
  };
}

function sanitizeRevision(row: IdentityProviderRevisionRow): IdentityProviderRevisionView {
  const snapshot = (typeof row.snapshot === "string"
    ? JSON.parse(row.snapshot)
    : row.snapshot) as IdentityProviderSnapshot;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    providerId: row.provider_id,
    revision: Number(row.revision),
    snapshot,
    digest: row.digest,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: iso(row.created_at) ?? "",
  };
}

function snapshotDigest(snapshot: unknown): string {
  return createHash("sha256").update(canonicalManifestJson(snapshot)).digest("hex");
}

async function insertProviderRevision(
  client: PoolClient,
  input: {
    tenantId: string;
    providerId: string;
    revision: number;
    snapshot: IdentityProviderSnapshot;
    principalId?: string | null;
  },
): Promise<void> {
  await client.query(
    `insert into identity_provider_revisions(
       id, tenant_id, provider_id, revision, snapshot, digest, created_by_principal_id
     ) values ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [
      randomUUID(),
      input.tenantId,
      input.providerId,
      input.revision,
      JSON.stringify(input.snapshot),
      snapshotDigest(input.snapshot),
      input.principalId ?? null,
    ],
  );
}

async function mappingsForProvider(
  client: PoolClient,
  tenantId: string,
  providerId: string,
): Promise<IdentityGroupMappingView[]> {
  const result = await client.query<IdentityGroupMappingRow>(
    `select * from identity_group_mappings
     where provider_id = $1 and tenant_id = $2
     order by group_value asc, id asc`,
    [providerId, tenantId],
  );
  return result.rows.map(sanitizeMapping);
}

async function requireProvider(
  db: Database,
  tenantId: string,
  id: string,
): Promise<IdentityProviderRow> {
  const row = await db.one<IdentityProviderRow>(
    `select * from identity_providers where id = $1 and tenant_id = $2`,
    [id, tenantId],
  );
  if (!row) throw new EnterpriseError(404, "IDENTITY_PROVIDER_NOT_FOUND", "identity provider not found");
  return row;
}

function encodeClientSecret(
  secret: string | null | undefined,
  secretsKey: string | undefined,
): string | null | undefined {
  if (secret === undefined) return undefined;
  if (secret === null || secret === "") return null;
  if (typeof secret !== "string") invalidProvider("clientSecret must be a string", "clientSecret");
  if (!secretsKey) {
    throw new EnterpriseError(
      500,
      "SECRETS_KEY_REQUIRED",
      "secretsKey is required to encrypt the identity provider client secret",
    );
  }
  return encryptUiSecret(secretsKey, secret);
}

export async function createIdentityProvider(
  db: Database,
  input: CreateIdentityProviderInput,
): Promise<IdentityProviderView> {
  const tenantId = validateRequiredString(input.tenantId, "tenantId");
  const principalId = validateRequiredString(input.principalId, "principalId");
  const name = validateRequiredString(input.name, "name");
  const protocol = validateProviderProtocol(input.protocol);
  const issuer = validateOptionalHttpUrl(input.issuer, "issuer");
  const authorizationEndpoint = validateOptionalHttpUrl(
    input.authorizationEndpoint,
    "authorizationEndpoint",
  );
  const tokenEndpoint = validateHttpUrl(input.tokenEndpoint, "tokenEndpoint");
  const userinfoEndpoint = validateHttpUrl(input.userinfoEndpoint, "userinfoEndpoint");
  const jwksUri = validateOptionalHttpUrl(input.jwksUri, "jwksUri");
  const clientId = validateRequiredString(input.clientId, "clientId");
  const scopes = validateScopes(input.scopes);
  const groupClaim = validateGroupClaim(input.groupClaim);
  const encryptedSecret = encodeClientSecret(input.clientSecret, input.secretsKey) ?? null;

  try {
    return await db.tx(async (client) => {
      const id = randomUUID();
      const inserted = await client.query<IdentityProviderRow>(
        `insert into identity_providers(
           id, tenant_id, name, protocol, issuer, authorization_endpoint, token_endpoint,
           userinfo_endpoint, jwks_uri, client_id, client_secret_encrypted, scopes,
           group_claim, status, revision, created_by_principal_id
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, 'active', 1, $14)
         returning *`,
        [
          id,
          tenantId,
          name,
          protocol,
          issuer,
          authorizationEndpoint,
          tokenEndpoint,
          userinfoEndpoint,
          jwksUri,
          clientId,
          encryptedSecret,
          JSON.stringify(scopes),
          groupClaim,
          principalId,
        ],
      );
      const row = inserted.rows[0];
      if (!row) throw new EnterpriseError(500, "IDENTITY_PROVIDER_CREATE_FAILED", "identity provider was not created");
      const view = sanitizeProvider(row);
      const snapshot: IdentityProviderSnapshot = { provider: view, mappings: [] };
      await insertProviderRevision(client, {
        tenantId,
        providerId: id,
        revision: view.revision,
        snapshot,
        principalId,
      });
      return view;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new EnterpriseError(
        409,
        "IDENTITY_PROVIDER_NAME_CONFLICT",
        `identity provider "${name}" already exists in this workspace`,
      );
    }
    throw error;
  }
}

export async function listIdentityProviders(
  db: Database,
  tenantId: string,
): Promise<IdentityProviderView[]> {
  const rows = await db.query<IdentityProviderRow>(
    `select * from identity_providers where tenant_id = $1 order by name asc, id asc`,
    [tenantId],
  );
  return rows.map(sanitizeProvider);
}

export async function getIdentityProvider(
  db: Database,
  tenantId: string,
  id: string,
): Promise<IdentityProviderView | undefined> {
  const row = await db.one<IdentityProviderRow>(
    `select * from identity_providers where id = $1 and tenant_id = $2`,
    [id, tenantId],
  );
  return row ? sanitizeProvider(row) : undefined;
}

export async function updateIdentityProvider(
  db: Database,
  input: UpdateIdentityProviderInput,
): Promise<IdentityProviderView> {
  const tenantId = validateRequiredString(input.tenantId, "tenantId");
  const id = validateRequiredString(input.id, "id");
  const principalId = validateRequiredString(input.principalId, "principalId");
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    invalidProvider("expectedRevision must be a positive integer", "expectedRevision");
  }
  const patch = input.patch;
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    invalidProvider("patch is required", "patch");
  }

  const updates: Record<string, unknown> = {};
  if (patch.name !== undefined) updates.name = validateRequiredString(patch.name, "name");
  if (patch.protocol !== undefined) updates.protocol = validateProviderProtocol(patch.protocol);
  if (patch.issuer !== undefined) updates.issuer = validateOptionalHttpUrl(patch.issuer, "issuer");
  if (patch.authorizationEndpoint !== undefined) {
    updates.authorization_endpoint = validateOptionalHttpUrl(
      patch.authorizationEndpoint,
      "authorizationEndpoint",
    );
  }
  if (patch.tokenEndpoint !== undefined) {
    updates.token_endpoint = validateHttpUrl(patch.tokenEndpoint, "tokenEndpoint");
  }
  if (patch.userinfoEndpoint !== undefined) {
    updates.userinfo_endpoint = validateHttpUrl(patch.userinfoEndpoint, "userinfoEndpoint");
  }
  if (patch.jwksUri !== undefined) updates.jwks_uri = validateOptionalHttpUrl(patch.jwksUri, "jwksUri");
  if (patch.clientId !== undefined) updates.client_id = validateRequiredString(patch.clientId, "clientId");
  if (patch.scopes !== undefined) updates.scopes = validateScopes(patch.scopes);
  if (patch.groupClaim !== undefined) updates.group_claim = validateGroupClaim(patch.groupClaim);
  if (patch.clientSecret !== undefined) {
    updates.client_secret_encrypted = encodeClientSecret(patch.clientSecret, input.secretsKey) ?? null;
  }

  try {
    return await db.tx(async (client) => {
      const existingRes = await client.query<IdentityProviderRow>(
        `select * from identity_providers where id = $1 and tenant_id = $2 for update`,
        [id, tenantId],
      );
      const current = existingRes.rows[0];
      if (!current) throw new EnterpriseError(404, "IDENTITY_PROVIDER_NOT_FOUND", "identity provider not found");
      if (Number(current.revision) !== input.expectedRevision) {
        throw new EnterpriseError(
          409,
          "IDENTITY_PROVIDER_REVISION_CONFLICT",
          "identity provider revision changed; reload and retry",
        );
      }
      const next = { ...current, ...updates };
      const updatedRes = await client.query<IdentityProviderRow>(
        `update identity_providers
         set name = $3, protocol = $4, issuer = $5, authorization_endpoint = $6,
             token_endpoint = $7, userinfo_endpoint = $8, jwks_uri = $9, client_id = $10,
             client_secret_encrypted = $11, scopes = $12::jsonb, group_claim = $13,
             revision = revision + 1, updated_at = now()
         where id = $1 and tenant_id = $2 and revision = $14
         returning *`,
        [
          id,
          tenantId,
          next.name,
          next.protocol,
          next.issuer,
          next.authorization_endpoint,
          next.token_endpoint,
          next.userinfo_endpoint,
          next.jwks_uri,
          next.client_id,
          next.client_secret_encrypted,
          JSON.stringify(parseStringArray(next.scopes)),
          next.group_claim,
          input.expectedRevision,
        ],
      );
      const updated = updatedRes.rows[0];
      if (!updated) {
        throw new EnterpriseError(
          409,
          "IDENTITY_PROVIDER_REVISION_CONFLICT",
          "identity provider revision changed; reload and retry",
        );
      }
      const view = sanitizeProvider(updated);
      const mappings = await mappingsForProvider(client, tenantId, id);
      await insertProviderRevision(client, {
        tenantId,
        providerId: id,
        revision: view.revision,
        snapshot: { provider: view, mappings },
        principalId,
      });
      return view;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new EnterpriseError(
        409,
        "IDENTITY_PROVIDER_NAME_CONFLICT",
        "identity provider name already exists in this workspace",
      );
    }
    throw error;
  }
}

export async function setIdentityProviderStatus(
  db: Database,
  input: SetIdentityProviderStatusInput,
): Promise<IdentityProviderView> {
  const tenantId = validateRequiredString(input.tenantId, "tenantId");
  const id = validateRequiredString(input.id, "id");
  if (input.status !== "active" && input.status !== "disabled") {
    invalidProvider("status must be active or disabled", "status");
  }
  return db.tx(async (client) => {
    const updatedRes = await client.query<IdentityProviderRow>(
      `update identity_providers
       set status = $3, updated_at = now()
       where id = $1 and tenant_id = $2
       returning *`,
      [id, tenantId, input.status],
    );
    const updated = updatedRes.rows[0];
    if (!updated) throw new EnterpriseError(404, "IDENTITY_PROVIDER_NOT_FOUND", "identity provider not found");
    if (input.status === "disabled") {
      const sessionRows = await client.query<{ api_key_hash: string }>(
        `select api_key_hash from federation_sessions where tenant_id = $1 and provider_id = $2`,
        [tenantId, id],
      );
      const keys = sessionRows.rows.map((row) => row.api_key_hash).filter((key) => typeof key === "string" && key.length > 0);
      await client.query(
        `update federation_sessions
         set revoked_at = coalesce(revoked_at, now())
         where tenant_id = $1 and provider_id = $2`,
        [tenantId, id],
      );
      if (keys.length > 0) {
        await client.query(
          `update api_keys
           set revoked_at = coalesce(revoked_at, now())
           where key_hash = any($1::text[])`,
          [keys],
        );
      }
    }
    return sanitizeProvider(updated);
  });
}

export async function listIdentityProviderRevisions(
  db: Database,
  tenantId: string,
  providerId: string,
): Promise<IdentityProviderRevisionView[]> {
  const rows = await db.query<IdentityProviderRevisionRow>(
    `select * from identity_provider_revisions
     where tenant_id = $1 and provider_id = $2
     order by revision asc`,
    [tenantId, providerId],
  );
  return rows.map(sanitizeRevision);
}

export async function rollbackIdentityProvider(
  db: Database,
  input: RollbackIdentityProviderInput,
): Promise<IdentityProviderView> {
  const tenantId = validateRequiredString(input.tenantId, "tenantId");
  const providerId = validateRequiredString(input.providerId, "providerId");
  const principalId = validateRequiredString(input.principalId, "principalId");
  if (!Number.isInteger(input.revision) || input.revision < 1) {
    invalidProvider("revision must be a positive integer", "revision");
  }

  let restored: IdentityProviderView;
  try {
    restored = await db.tx(async (client) => {
      const existingRes = await client.query<IdentityProviderRow>(
        `select * from identity_providers where id = $1 and tenant_id = $2 for update`,
        [providerId, tenantId],
      );
      const current = existingRes.rows[0];
      if (!current) throw new EnterpriseError(404, "IDENTITY_PROVIDER_NOT_FOUND", "identity provider not found");

      const revisionRes = await client.query<IdentityProviderRevisionRow>(
        `select * from identity_provider_revisions
         where provider_id = $1 and tenant_id = $2 and revision = $3`,
        [providerId, tenantId, input.revision],
      );
      const revisionRow = revisionRes.rows[0];
      if (!revisionRow) {
        throw new EnterpriseError(404, "IDENTITY_PROVIDER_REVISION_NOT_FOUND", "identity provider revision not found");
      }
      let snapshot: unknown = revisionRow.snapshot;
      if (typeof snapshot === "string") {
        try {
          snapshot = JSON.parse(snapshot) as unknown;
        } catch {
          snapshot = undefined;
        }
      }
      if (!isRecord(snapshot) || !isRecord(snapshot.provider)) {
        throw new EnterpriseError(400, "IDENTITY_PROVIDER_REVISION_INVALID", "identity provider revision snapshot is invalid");
      }
      const snapProvider = snapshot.provider;
      const currentView = sanitizeProvider(current);
      const name =
        typeof snapProvider.name === "string" && snapProvider.name.trim()
          ? snapProvider.name.trim()
          : currentView.name;
      const protocol: IdentityProviderProtocol =
        snapProvider.protocol === "oidc" ? "oidc" : "oidc";
      const issuer =
        snapProvider.issuer === null || typeof snapProvider.issuer === "string"
          ? validateOptionalHttpUrl(snapProvider.issuer, "issuer")
          : currentView.issuer;
      const authorizationEndpoint =
        snapProvider.authorizationEndpoint === null || typeof snapProvider.authorizationEndpoint === "string"
          ? validateOptionalHttpUrl(snapProvider.authorizationEndpoint, "authorizationEndpoint")
          : currentView.authorizationEndpoint;
      const tokenEndpoint =
        typeof snapProvider.tokenEndpoint === "string"
          ? validateHttpUrl(snapProvider.tokenEndpoint, "tokenEndpoint")
          : currentView.tokenEndpoint;
      const userinfoEndpoint =
        typeof snapProvider.userinfoEndpoint === "string"
          ? validateHttpUrl(snapProvider.userinfoEndpoint, "userinfoEndpoint")
          : currentView.userinfoEndpoint;
      const jwksUri =
        snapProvider.jwksUri === null || typeof snapProvider.jwksUri === "string"
          ? validateOptionalHttpUrl(snapProvider.jwksUri, "jwksUri")
          : currentView.jwksUri;
      const clientId =
        typeof snapProvider.clientId === "string" && snapProvider.clientId.trim()
          ? snapProvider.clientId.trim()
          : currentView.clientId;
      const scopes =
        snapProvider.scopes !== undefined
          ? validateScopes(snapProvider.scopes)
          : currentView.scopes;
      const groupClaim =
        typeof snapProvider.groupClaim === "string" && snapProvider.groupClaim.trim()
          ? snapProvider.groupClaim.trim()
          : currentView.groupClaim;
      const status: IdentityProviderStatus =
        snapProvider.status === "disabled" ? "disabled" : "active";

      const updatedRes = await client.query<IdentityProviderRow>(
        `update identity_providers
         set name = $3, protocol = $4, issuer = $5, authorization_endpoint = $6,
             token_endpoint = $7, userinfo_endpoint = $8, jwks_uri = $9, client_id = $10,
             scopes = $11::jsonb, group_claim = $12, status = $13,
             revision = revision + 1, updated_at = now()
         where id = $1 and tenant_id = $2 and revision = $14
         returning *`,
        [
          providerId,
          tenantId,
          name,
          protocol,
          issuer,
          authorizationEndpoint,
          tokenEndpoint,
          userinfoEndpoint,
          jwksUri,
          clientId,
          JSON.stringify(scopes),
          groupClaim,
          status,
          Number(current.revision),
        ],
      );
      const updated = updatedRes.rows[0];
      if (!updated) {
        throw new EnterpriseError(
          409,
          "IDENTITY_PROVIDER_REVISION_CONFLICT",
          "identity provider revision changed; reload and retry",
        );
      }

      const rawMappings = Array.isArray(snapshot.mappings) ? snapshot.mappings : [];
      await client.query(
        `delete from identity_group_mappings where provider_id = $1 and tenant_id = $2`,
        [providerId, tenantId],
      );
      for (const rawMapping of rawMappings) {
        if (!isRecord(rawMapping)) continue;
        const groupValue =
          typeof rawMapping.groupValue === "string"
            ? rawMapping.groupValue.trim()
            : typeof rawMapping.group_value === "string"
              ? rawMapping.group_value.trim()
              : "";
        if (!groupValue) {
          throw new EnterpriseError(
            400,
            "IDENTITY_PROVIDER_REVISION_INVALID",
            "identity provider revision snapshot contains an invalid group mapping",
          );
        }
        const role = validateMappingRole(rawMapping.role);
        const grants = validateMappingGrants(rawMapping.grants ?? []);
        const enabled = rawMapping.enabled === undefined ? true : rawMapping.enabled === true;
        const mappingId =
          typeof rawMapping.id === "string" && rawMapping.id.trim() ? rawMapping.id : randomUUID();
        await client.query(
          `insert into identity_group_mappings(
             id, tenant_id, provider_id, group_value, role, grants, enabled
           ) values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
          [mappingId, tenantId, providerId, groupValue, role, JSON.stringify(grants), enabled],
        );
      }

      const view = sanitizeProvider(updated);
      const mappings = await mappingsForProvider(client, tenantId, providerId);
      await insertProviderRevision(client, {
        tenantId,
        providerId,
        revision: view.revision,
        snapshot: { provider: view, mappings },
        principalId,
      });
      return view;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new EnterpriseError(
        409,
        "IDENTITY_PROVIDER_NAME_CONFLICT",
        "identity provider name already exists in this workspace",
      );
    }
    throw error;
  }

  await recomputeFederatedPrincipals(db, tenantId, providerId);
  return restored;
}

export async function listIdentityGroupMappings(
  db: Database,
  tenantId: string,
  options: { providerId?: string } = {},
): Promise<IdentityGroupMappingView[]> {
  const params: unknown[] = [tenantId];
  let where = `tenant_id = $1`;
  if (options.providerId) {
    params.push(options.providerId);
    where += ` and provider_id = $${params.length}`;
  }
  const rows = await db.query<IdentityGroupMappingRow>(
    `select * from identity_group_mappings where ${where} order by provider_id asc, group_value asc, id asc`,
    params,
  );
  return rows.map(sanitizeMapping);
}

export async function createIdentityGroupMapping(
  db: Database,
  input: CreateIdentityGroupMappingInput,
): Promise<IdentityGroupMappingView> {
  const tenantId = validateRequiredString(input.tenantId, "tenantId");
  const providerId = validateRequiredString(input.providerId, "providerId");
  if (typeof input.groupValue !== "string" || !input.groupValue.trim()) {
    invalidMapping("groupValue is required", "groupValue");
  }
  const groupValue = input.groupValue.trim();
  const role = validateMappingRole(input.role);
  const grants = validateMappingGrants(input.grants);
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    invalidMapping("enabled must be a boolean", "enabled");
  }
  const enabled = input.enabled ?? true;
  await requireProvider(db, tenantId, providerId);

  let mapping: IdentityGroupMappingView;
  try {
    const inserted = await db.one<IdentityGroupMappingRow>(
      `insert into identity_group_mappings(
         id, tenant_id, provider_id, group_value, role, grants, enabled
       ) values ($1, $2, $3, $4, $5, $6::jsonb, $7)
       returning *`,
      [randomUUID(), tenantId, providerId, groupValue, role, JSON.stringify(grants), enabled],
    );
    if (!inserted) throw new EnterpriseError(500, "IDENTITY_GROUP_MAPPING_CREATE_FAILED", "group mapping was not created");
    mapping = sanitizeMapping(inserted);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new EnterpriseError(
        409,
        "IDENTITY_GROUP_MAPPING_CONFLICT",
        `group "${groupValue}" is already mapped for this identity provider`,
      );
    }
    throw error;
  }
  await recomputeFederatedPrincipals(db, tenantId, providerId);
  return mapping;
}

export async function updateIdentityGroupMapping(
  db: Database,
  input: UpdateIdentityGroupMappingInput,
): Promise<IdentityGroupMappingView> {
  const tenantId = validateRequiredString(input.tenantId, "tenantId");
  const id = validateRequiredString(input.id, "id");
  const patch = input.patch;
  if (!isRecord(patch)) invalidMapping("patch is required", "patch");
  const updates: Record<string, unknown> = {};
  if (patch.groupValue !== undefined) {
    if (typeof patch.groupValue !== "string" || !patch.groupValue.trim()) {
      invalidMapping("groupValue is required", "groupValue");
    }
    updates.group_value = patch.groupValue.trim();
  }
  if (patch.role !== undefined) updates.role = validateMappingRole(patch.role);
  if (patch.grants !== undefined) updates.grants = validateMappingGrants(patch.grants);
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") invalidMapping("enabled must be a boolean", "enabled");
    updates.enabled = patch.enabled;
  }

  const existing = await db.one<IdentityGroupMappingRow>(
    `select * from identity_group_mappings where id = $1 and tenant_id = $2`,
    [id, tenantId],
  );
  if (!existing) throw new EnterpriseError(404, "IDENTITY_GROUP_MAPPING_NOT_FOUND", "group mapping not found");
  if (input.expectedUpdatedAt !== undefined) {
    const expected =
      input.expectedUpdatedAt instanceof Date
        ? input.expectedUpdatedAt.getTime()
        : Date.parse(input.expectedUpdatedAt);
    if (!Number.isFinite(expected) || timeMs(existing.updated_at) !== expected) {
      throw new EnterpriseError(
        409,
        "IDENTITY_GROUP_MAPPING_CONFLICT",
        "group mapping changed since it was read; reload and retry",
      );
    }
  }
  if (input.expectedRevision !== undefined) {
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
      invalidMapping("expectedRevision must be a positive integer", "expectedRevision");
    }
    const provider = await db.one<{ revision: number }>(
      `select revision from identity_providers where id = $1 and tenant_id = $2`,
      [existing.provider_id, tenantId],
    );
    if (!provider || Number(provider.revision) !== input.expectedRevision) {
      throw new EnterpriseError(
        409,
        "IDENTITY_GROUP_MAPPING_CONFLICT",
        "identity provider revision changed; reload and retry",
      );
    }
  }

  const next = { ...existing, ...updates };
  let updated: IdentityGroupMappingRow | undefined;
  try {
    updated = await db.one<IdentityGroupMappingRow>(
      `update identity_group_mappings
       set group_value = $3, role = $4, grants = $5::jsonb, enabled = $6, updated_at = now()
       where id = $1 and tenant_id = $2
       returning *`,
      [
        id,
        tenantId,
        next.group_value,
        next.role,
        JSON.stringify(parseStringArray(next.grants)),
        next.enabled,
      ],
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new EnterpriseError(
        409,
        "IDENTITY_GROUP_MAPPING_CONFLICT",
        "group is already mapped for this identity provider",
      );
    }
    throw error;
  }
  if (!updated) throw new EnterpriseError(404, "IDENTITY_GROUP_MAPPING_NOT_FOUND", "group mapping not found");
  await recomputeFederatedPrincipals(db, tenantId, existing.provider_id);
  return sanitizeMapping(updated);
}

export async function deleteIdentityGroupMapping(
  db: Database,
  input: DeleteIdentityGroupMappingInput,
): Promise<{ deleted: true; id: string; providerId: string }> {
  const tenantId = validateRequiredString(input.tenantId, "tenantId");
  const id = validateRequiredString(input.id, "id");
  const deleted = await db.one<{ id: string; provider_id: string }>(
    `delete from identity_group_mappings where id = $1 and tenant_id = $2
     returning id, provider_id`,
    [id, tenantId],
  );
  if (!deleted) throw new EnterpriseError(404, "IDENTITY_GROUP_MAPPING_NOT_FOUND", "group mapping not found");
  await recomputeFederatedPrincipals(db, tenantId, deleted.provider_id);
  return { deleted: true, id: deleted.id, providerId: deleted.provider_id };
}

interface AuthorityMappingRow {
  group_value: string;
  role: string;
  grants: unknown;
}

function computeAuthorityFromMappings(
  mappings: readonly AuthorityMappingRow[],
  groups: readonly string[],
): FederatedAuthority {
  const groupSet = new Set(groups);
  const matchedGroups: string[] = [];
  const grantSet = new Set<string>();
  let adminMatched = false;
  for (const mapping of mappings) {
    if (!groupSet.has(mapping.group_value)) continue;
    matchedGroups.push(mapping.group_value);
    if (mapping.role === "admin") adminMatched = true;
    for (const grant of parseStringArray(mapping.grants)) grantSet.add(grant);
  }
  return {
    mapped: matchedGroups.length > 0,
    role: adminMatched ? "admin" : "user",
    grants: [...grantSet].sort(),
    matchedGroups: [...new Set(matchedGroups)].sort(),
  };
}

async function loadAuthorityMappings(db: Database, providerId: string): Promise<AuthorityMappingRow[]> {
  return db.query<AuthorityMappingRow>(
    `select group_value, role, grants
     from identity_group_mappings
     where provider_id = $1 and enabled = true
     order by group_value asc`,
    [providerId],
  );
}

export async function computeFederatedAuthority(
  db: Database,
  providerId: string,
  groups: string[],
): Promise<FederatedAuthority> {
  const normalizedGroups = Array.isArray(groups) ? normalizeStringList(groups) : [];
  const mappings = await loadAuthorityMappings(db, providerId);
  return computeAuthorityFromMappings(mappings, normalizedGroups);
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const effectiveTimeout =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PROVIDER_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function federatedPrincipalId(providerId: string, subject: string): string {
  const digest = createHash("sha256")
    .update(`${providerId}\u0000${subject}`)
    .digest("hex")
    .slice(0, 40);
  return `fed-${digest}`;
}

export async function exchangeFederatedLogin(
  db: Database,
  input: ExchangeFederatedLoginInput,
): Promise<FederatedLoginResult> {
  const tenantId = validateRequiredString(input.tenantId, "tenantId");
  const providerId = validateRequiredString(input.providerId, "providerId");
  const provider = await db.one<IdentityProviderRow>(
    `select * from identity_providers where id = $1 and tenant_id = $2`,
    [providerId, tenantId],
  );
  if (!provider) throw new EnterpriseError(404, "IDENTITY_PROVIDER_NOT_FOUND", "identity provider not found");
  if (provider.status !== "active") {
    throw new EnterpriseError(403, "ENTERPRISE_PROVIDER_DISABLED", "identity provider is disabled");
  }
  if (typeof input.code !== "string" || !input.code.trim()) {
    throw new EnterpriseError(400, "INVALID_FEDERATED_CODE", "code is required", { fieldPath: "code" });
  }
  const code = input.code.trim();

  let clientSecret: string | undefined;
  if (provider.client_secret_encrypted) {
    if (!input.secretsKey) {
      throw new EnterpriseError(
        500,
        "SECRETS_KEY_REQUIRED",
        "secretsKey is required to decrypt the identity provider client secret",
      );
    }
    try {
      clientSecret = decryptUiSecret(input.secretsKey, provider.client_secret_encrypted);
    } catch {
      throw new EnterpriseError(
        503,
        "IDENTITY_PROVIDER_UNAVAILABLE",
        "identity provider credentials could not be decrypted",
      );
    }
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: provider.client_id,
  });
  if (clientSecret !== undefined) body.set("client_secret", clientSecret);
  if (typeof input.redirectUri === "string" && input.redirectUri) {
    body.set("redirect_uri", input.redirectUri);
  }

  let tokenResponse: Response;
  try {
    tokenResponse = await fetchWithTimeout(
      fetchImpl,
      provider.token_endpoint,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: body.toString(),
      },
      timeoutMs,
    );
  } catch {
    throw new EnterpriseError(
      503,
      "IDENTITY_PROVIDER_UNAVAILABLE",
      "identity provider token endpoint is unavailable",
    );
  }
  if (!tokenResponse.ok) {
    await tokenResponse.body?.cancel().catch(() => undefined);
    throw new EnterpriseError(
      503,
      "IDENTITY_PROVIDER_UNAVAILABLE",
      `identity provider token endpoint returned HTTP ${tokenResponse.status}`,
    );
  }
  let tokenPayload: unknown;
  try {
    tokenPayload = (await tokenResponse.json()) as unknown;
  } catch {
    throw new EnterpriseError(
      503,
      "IDENTITY_PROVIDER_UNAVAILABLE",
      "identity provider token response was invalid",
    );
  }
  const accessToken =
    isRecord(tokenPayload) && typeof tokenPayload.access_token === "string"
      ? tokenPayload.access_token.trim()
      : "";
  if (!accessToken) {
    throw new EnterpriseError(
      503,
      "IDENTITY_PROVIDER_UNAVAILABLE",
      "identity provider token response did not include an access_token",
    );
  }

  const userinfoHeaders = {
    authorization: `Bearer ${accessToken}`,
    accept: "application/json",
  };
  let userinfoResponse: Response;
  try {
    userinfoResponse = await fetchWithTimeout(
      fetchImpl,
      provider.userinfo_endpoint,
      { method: "GET", headers: userinfoHeaders },
      timeoutMs,
    );
    if (userinfoResponse.status === 404 || userinfoResponse.status === 405) {
      await userinfoResponse.body?.cancel().catch(() => undefined);
      userinfoResponse = await fetchWithTimeout(
        fetchImpl,
        provider.userinfo_endpoint,
        { method: "POST", headers: userinfoHeaders },
        timeoutMs,
      );
    }
  } catch {
    throw new EnterpriseError(
      503,
      "IDENTITY_PROVIDER_UNAVAILABLE",
      "identity provider userinfo endpoint is unavailable",
    );
  }
  if (!userinfoResponse.ok) {
    await userinfoResponse.body?.cancel().catch(() => undefined);
    throw new EnterpriseError(
      503,
      "IDENTITY_PROVIDER_UNAVAILABLE",
      `identity provider userinfo endpoint returned HTTP ${userinfoResponse.status}`,
    );
  }
  let userinfoPayload: unknown;
  try {
    userinfoPayload = (await userinfoResponse.json()) as unknown;
  } catch {
    throw new EnterpriseError(
      503,
      "IDENTITY_PROVIDER_UNAVAILABLE",
      "identity provider userinfo response was invalid",
    );
  }
  if (!isRecord(userinfoPayload)) {
    throw new EnterpriseError(
      503,
      "IDENTITY_PROVIDER_UNAVAILABLE",
      "identity provider userinfo response was invalid",
    );
  }

  const rawSubject = userinfoPayload.sub ?? userinfoPayload.id;
  const subject =
    typeof rawSubject === "string"
      ? rawSubject.trim()
      : typeof rawSubject === "number" && Number.isFinite(rawSubject)
        ? String(rawSubject)
        : "";
  if (!subject) {
    throw new EnterpriseError(
      503,
      "IDENTITY_PROVIDER_UNAVAILABLE",
      "identity provider userinfo response did not include a subject",
    );
  }
  const claimName = provider.group_claim || "groups";
  const groups = normalizeIdpGroups(userinfoPayload[claimName]);
  const email =
    typeof userinfoPayload.email === "string" && userinfoPayload.email.trim()
      ? userinfoPayload.email.trim()
      : null;
  const name =
    typeof userinfoPayload.name === "string" && userinfoPayload.name.trim()
      ? userinfoPayload.name.trim()
      : null;
  const displayName = name ?? email ?? subject;

  const authority = await computeFederatedAuthority(db, providerId, groups);
  if (!authority.mapped) {
    throw new EnterpriseError(
      403,
      "IDENTITY_NOT_MAPPED",
      "the federated identity is not mapped to any allowed group",
    );
  }

  return db.tx(async (client) => {
    const existingRes = await client.query<{ id: string; principal_id: string }>(
      `select id, principal_id from identity_principals
       where tenant_id = $1 and provider_id = $2 and subject = $3
       for update`,
      [tenantId, providerId, subject],
    );
    const existing = existingRes.rows[0];
    const principalId = existing?.principal_id ?? federatedPrincipalId(providerId, subject);
    const identityPrincipalId = existing?.id ?? randomUUID();

    await client.query(
      `insert into principals(id, tenant_id, name, grants, role)
       values ($1, $2, $3, $4::jsonb, $5)
       on conflict (id) do update
         set name = excluded.name, grants = excluded.grants, role = excluded.role`,
      [principalId, tenantId, displayName, JSON.stringify(authority.grants), authority.role],
    );
    await client.query(
      `insert into identity_principals(
         id, tenant_id, provider_id, subject, principal_id, email, display_name,
         groups, last_verified_at, mapping_revision
       ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, now(), $9)
       on conflict (provider_id, subject) do update
         set email = excluded.email,
             display_name = excluded.display_name,
             groups = excluded.groups,
             last_verified_at = now(),
             mapping_revision = excluded.mapping_revision,
             updated_at = now()`,
      [
        identityPrincipalId,
        tenantId,
        providerId,
        subject,
        principalId,
        email,
        displayName,
        JSON.stringify(groups),
        Number(provider.revision),
      ],
    );

    const token = `fed_${randomBytes(32).toString("base64url")}`;
    const keyHash = hashApiKey(token);
    const expiresAt = new Date(Date.now() + FEDERATION_SESSION_TTL_SECONDS * 1000);
    await client.query(
      `insert into api_keys(key_hash, tenant_id, principal_id, label, expires_at)
       values ($1, $2, $3, $4, $5)`,
      [keyHash, tenantId, principalId, `federated-${providerId}`, expiresAt],
    );
    await client.query(
      `insert into federation_sessions(
         id, tenant_id, provider_id, principal_id, subject, api_key_hash,
         groups, last_verified_at, expires_at
       ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, now(), $8)`,
      [
        randomUUID(),
        tenantId,
        providerId,
        principalId,
        subject,
        keyHash,
        JSON.stringify(groups),
        expiresAt,
      ],
    );

    return {
      principal: {
        id: principalId,
        tenantId,
        name: displayName,
        role: authority.role,
        grants: authority.grants,
      },
      token,
      expiresAt: expiresAt.toISOString(),
      role: authority.role,
      grants: authority.grants,
      subject,
      groups,
      providerId,
    };
  });
}

export async function recomputeFederatedPrincipals(
  db: Database,
  tenantId: string,
  providerId: string,
): Promise<FederatedRecomputeResult> {
  const provider = await db.one<{ id: string }>(
    `select id from identity_providers where id = $1 and tenant_id = $2`,
    [providerId, tenantId],
  );
  if (!provider) throw new EnterpriseError(404, "IDENTITY_PROVIDER_NOT_FOUND", "identity provider not found");

  const mappings = await loadAuthorityMappings(db, providerId);
  const principals = await db.query<IdentityPrincipalRow>(
    `select id, tenant_id, provider_id, subject, principal_id, groups
     from identity_principals
     where tenant_id = $1 and provider_id = $2`,
    [tenantId, providerId],
  );
  let updated = 0;
  let revoked = 0;
  for (const principal of principals) {
    const groups = normalizeStringList(parseStringArray(principal.groups));
    const authority = computeAuthorityFromMappings(mappings, groups);
    await db.query(
      `update principals set role = $3, grants = $4::jsonb where id = $1 and tenant_id = $2`,
      [principal.principal_id, tenantId, authority.role, JSON.stringify(authority.grants)],
    );
    updated += 1;
    if (!authority.mapped) {
      const sessions = await db.query<{ api_key_hash: string }>(
        `select api_key_hash from federation_sessions
         where tenant_id = $1 and provider_id = $2 and principal_id = $3`,
        [tenantId, providerId, principal.principal_id],
      );
      const keys = sessions
        .map((session) => session.api_key_hash)
        .filter((key) => typeof key === "string" && key.length > 0);
      const newlyRevoked = await db.query<{ id: string }>(
        `update federation_sessions
         set revoked_at = now()
         where tenant_id = $1 and provider_id = $2 and principal_id = $3 and revoked_at is null
         returning id`,
        [tenantId, providerId, principal.principal_id],
      );
      revoked += newlyRevoked.length;
      if (keys.length > 0) {
        await db.query(
          `update api_keys
           set revoked_at = now()
           where tenant_id = $1 and key_hash = any($2::text[]) and revoked_at is null`,
          [tenantId, keys],
        );
      }
    }
  }
  return { updated, revoked };
}

export async function reconcileFederatedPrincipal(
  db: Database,
  input: ReconcileFederatedPrincipalInput,
): Promise<ReconcileFederatedPrincipalResult> {
  const tenantId = validateRequiredString(input.tenantId, "tenantId");
  const providerId = validateRequiredString(input.providerId, "providerId");
  if (typeof input.subject !== "string" || !input.subject.trim()) {
    throw new EnterpriseError(400, "INVALID_FEDERATED_PRINCIPAL", "subject is required", {
      fieldPath: "subject",
    });
  }
  const subject = input.subject.trim();
  if (!Array.isArray(input.groups)) {
    throw new EnterpriseError(400, "INVALID_FEDERATED_PRINCIPAL", "groups must be an array of strings", {
      fieldPath: "groups",
    });
  }
  const groups = normalizeStringList(
    input.groups.map((entry) => {
      if (typeof entry !== "string") {
        throw new EnterpriseError(400, "INVALID_FEDERATED_PRINCIPAL", "groups must be an array of strings", {
          fieldPath: "groups",
        });
      }
      return entry;
    }),
  );
  const identityPrincipal = await db.one<{ id: string; principal_id: string }>(
    `select id, principal_id from identity_principals
     where tenant_id = $1 and provider_id = $2 and subject = $3`,
    [tenantId, providerId, subject],
  );
  if (!identityPrincipal) {
    throw new EnterpriseError(404, "FEDERATED_PRINCIPAL_NOT_FOUND", "federated principal not found");
  }
  await db.query(
    `update identity_principals
     set groups = $4::jsonb, updated_at = now()
     where id = $1 and tenant_id = $2 and provider_id = $3`,
    [identityPrincipal.id, tenantId, providerId, JSON.stringify(groups)],
  );
  await recomputeFederatedPrincipals(db, tenantId, providerId);
  const authority = await computeFederatedAuthority(db, providerId, groups);
  return {
    principalId: identityPrincipal.principal_id,
    subject,
    groups,
    ...authority,
  };
}

export async function resolveFederatedSession(
  db: Database,
  keyHash: string,
): Promise<ResolvedFederatedSession | null> {
  if (typeof keyHash !== "string" || !keyHash) return null;
  const row = await db.one<FederationSessionInfoRow>(
    `select fs.id, fs.tenant_id, fs.provider_id, fs.principal_id, fs.subject,
            fs.revoked_at, fs.expires_at, ip.status as provider_status
     from federation_sessions fs
     left join identity_providers ip
       on ip.id = fs.provider_id and ip.tenant_id = fs.tenant_id
     where fs.api_key_hash = $1`,
    [keyHash],
  );
  if (!row) return null;
  let active = true;
  let reason: string | undefined;
  const expires = timeMs(row.expires_at);
  if (row.provider_status !== "active") {
    active = false;
    reason = row.provider_status === "disabled" ? "provider_disabled" : "provider_missing";
  } else if (row.revoked_at) {
    active = false;
    reason = "revoked";
  } else if (!Number.isFinite(expires) || expires <= Date.now()) {
    active = false;
    reason = "expired";
  }
  return {
    federationSessionId: row.id,
    providerId: row.provider_id,
    subject: row.subject,
    principalId: row.principal_id,
    active,
    ...(reason ? { reason } : {}),
  };
}
