import { randomUUID } from "node:crypto";
import type { Database } from "../../db/src/db.js";
import type { HttpToolAuthResolved } from "../../contracts/src/types.js";
import type { ServerConfig } from "./config.js";
import { secretsKeyFor } from "./providers.js";
import { resolveStoredSecret } from "./secrets.js";
import { redactSecrets } from "./security.js";
import { decryptUiSecret, encryptUiSecret } from "./ui-auth.js";
import {
  HttpToolError,
  PROTECTED_HTTP_HEADERS,
  readBoundedBodyBytes,
  validateHttpDestination,
} from "./http-tools.js";

export type HttpConnectionAuthType = "none" | "bearer" | "api_key" | "basic" | "custom_headers";
export type HttpConnectionVerificationState =
  | "saved"
  | "unverified"
  | "verified"
  | "authentication_required"
  | "disabled";
export type HttpConnectionTestProof = "none" | "reachability" | "authenticated";
export type HttpConnectionStatus = "available" | "unavailable" | "needs_auth" | "error" | "disabled";

const VALID_AUTH_TYPES = new Set<string>(["none", "bearer", "api_key", "basic", "custom_headers"]);
const VALID_TEST_PROOFS = new Set<string>(["none", "reachability", "authenticated"]);
const VALID_STATUSES = new Set<string>(["available", "unavailable", "needs_auth", "error", "disabled"]);

const RFC_HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function hasHeaderControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0 || code === 10 || code === 13) return true;
  }
  return false;
}

function hasInvalidQueryParamChar(value: string): boolean {
  return hasHeaderControlChar(value) || /\s/.test(value);
}

function scrubAuthValue(text: string, auth?: HttpToolAuthResolved): string {
  let out = redactSecrets(text);
  if (!auth || auth.type === "none") return out;
  const values: string[] = [];
  if (auth.type === "bearer") values.push(auth.token);
  else if (auth.type === "api_key") values.push(auth.value);
  else if (auth.type === "basic") values.push(auth.password);
  else if (auth.type === "custom_headers") values.push(...Object.values(auth.headers));
  for (const secret of values) {
    if (!secret) continue;
    out = out.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  return out;
}

const ALWAYS_DENIED_HEADERS = new Set<string>([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "x-signature",
  "x-timestamp",
  "x-run-id",
  "x-tenant-id",
  "x-tool-call-id",
  "cookie",
  "proxy-authorization",
]);

const TEST_TIMEOUT_MS = 5_000;
const TEST_MAX_BODY_BYTES = 64 * 1024;

export interface HttpConnectionAuthConfigView {
  headerName?: string;
  prefix?: string;
  location?: "header" | "query";
  paramName?: string;
  username?: string;
  headerNames?: string[];
  headerSecretRefs?: Record<string, string>;
}

export interface HttpConnectionRecord {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  name: string;
  base_url: string;
  health_path: string | null;
  auth_type: HttpConnectionAuthType;
  auth_config: Record<string, unknown> | null;
  auth_secret_ref_id: string | null;
  encrypted_secret: string | null;
  status: HttpConnectionStatus;
  test_proof: HttpConnectionTestProof;
  last_health_at: Date | string | null;
  last_error_code: string | null;
  revision: number;
  created_by_principal_id?: string | null;
  created_at?: Date | string | null;
  updated_at?: Date | string | null;
}

export interface HttpConnectionView {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  name: string;
  baseUrl: string;
  healthPath: string | null;
  authType: HttpConnectionAuthType;
  hasAuth: boolean;
  secretRefId: string | null;
  authConfig: HttpConnectionAuthConfigView;
  status: HttpConnectionStatus;
  verificationState: HttpConnectionVerificationState;
  testProof: HttpConnectionTestProof;
  lastHealthAt: string | null;
  lastErrorCode: string | null;
  revision: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface HttpConnectionInputAuth {
  authType?: HttpConnectionAuthType;
  secretRefId?: string | null;
  secret?: string | null;
  username?: string | null;
  password?: string | null;
  headerName?: string | null;
  paramName?: string | null;
  location?: "header" | "query" | null;
  prefix?: string | null;
  headers?: Record<string, string> | null;
  headerSecretRefs?: Record<string, string> | null;
}

export interface PreparedHttpConnectionAuth {
  authType: HttpConnectionAuthType;
  authConfig: HttpConnectionAuthConfigView;
  authSecretRefId: string | null;
  encryptedSecret: string | null;
}

export interface HttpConnectionTestResult {
  ok: boolean;
  status: HttpConnectionStatus;
  verificationState: HttpConnectionVerificationState;
  proof: HttpConnectionTestProof;
  latencyMs: number;
  message: string;
}

export interface HttpConnectionDependencies {
  tools: Array<{ id: string; name: string }>;
  agents: Array<{ id: string; name: string }>;
  deployments: Array<{ id: string; name: string; agentId: string }>;
}

interface StoredEncryptedHttpSecret {
  secret?: string;
  password?: string;
  headers?: Record<string, string>;
}

export class HttpConnectionError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly fieldPath?: string;

  constructor(statusCode: number, code: string, message: string, fieldPath?: string) {
    super(message);
    this.name = "HttpConnectionError";
    this.statusCode = statusCode;
    this.code = code;
    if (fieldPath !== undefined) {
      this.fieldPath = fieldPath;
    }
  }
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" ? value : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeAuthType(value: unknown, secretRefId: string | null): HttpConnectionAuthType {
  if (typeof value === "string" && VALID_AUTH_TYPES.has(value)) {
    return value as HttpConnectionAuthType;
  }
  return secretRefId ? "bearer" : "none";
}

function normalizeTestProof(value: unknown): HttpConnectionTestProof {
  if (typeof value === "string" && VALID_TEST_PROOFS.has(value)) {
    return value as HttpConnectionTestProof;
  }
  return "none";
}

function normalizeStatus(value: unknown): HttpConnectionStatus {
  if (typeof value === "string" && VALID_STATUSES.has(value)) {
    return value as HttpConnectionStatus;
  }
  return "unavailable";
}

/** Mask stored auth_config so only non-secret metadata can ever leave core. */
function sanitizeAuthConfig(raw: unknown): HttpConnectionAuthConfigView {
  if (!isPlainObject(raw)) return {};
  const result: HttpConnectionAuthConfigView = {};
  if (typeof raw.headerName === "string" && raw.headerName.length > 0) {
    result.headerName = raw.headerName;
  }
  if (typeof raw.prefix === "string") {
    result.prefix = raw.prefix;
  }
  if (raw.location === "header" || raw.location === "query") {
    result.location = raw.location;
  }
  if (typeof raw.paramName === "string" && raw.paramName.length > 0) {
    result.paramName = raw.paramName;
  }
  if (typeof raw.username === "string" && raw.username.length > 0) {
    result.username = raw.username;
  }
  if (Array.isArray(raw.headerNames)) {
    const names = raw.headerNames.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
    if (names.length > 0) {
      result.headerNames = names;
    }
  }
  if (isPlainObject(raw.headerSecretRefs)) {
    const refs: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw.headerSecretRefs)) {
      if (typeof value === "string" && value.length > 0) {
        refs[key] = value;
      }
    }
    if (Object.keys(refs).length > 0) {
      result.headerSecretRefs = refs;
    }
  }
  return result;
}

export function deriveVerificationState(row: {
  status?: unknown;
  test_proof?: unknown;
  last_health_at?: unknown;
}): HttpConnectionVerificationState {
  const status = normalizeStatus(row.status);
  if (status === "disabled") return "disabled";
  if (status === "needs_auth") return "authentication_required";
  const testProof = normalizeTestProof(row.test_proof);
  if (status === "available" && (testProof === "reachability" || testProof === "authenticated")) {
    return "verified";
  }
  if (row.last_health_at !== null && row.last_health_at !== undefined) {
    return "unverified";
  }
  return "saved";
}

export function validateHeaderName(
  name: string,
  options: { allowAuthorization?: boolean; fieldPath?: string } = {},
): string {
  const fieldPath = options.fieldPath ?? "headerName";
  if (typeof name !== "string" || name.length === 0 || name.trim() !== name) {
    throw new HttpConnectionError(400, "INVALID_HEADER_NAME", "Header name must be a non-empty RFC token.", fieldPath);
  }
  if (hasHeaderControlChar(name) || !RFC_HEADER_TOKEN_RE.test(name)) {
    throw new HttpConnectionError(400, "INVALID_HEADER_NAME", "Header name contains invalid characters.", fieldPath);
  }
  const lower = name.toLowerCase();
  if (lower === "authorization") {
    if (!options.allowAuthorization) {
      throw new HttpConnectionError(
        400,
        "PROTECTED_HEADER",
        "Authorization must be configured via bearer or basic auth instead of custom headers.",
        fieldPath,
      );
    }
    return name;
  }
  if (ALWAYS_DENIED_HEADERS.has(lower) || PROTECTED_HTTP_HEADERS.has(lower)) {
    throw new HttpConnectionError(
      400,
      "PROTECTED_HEADER",
      `Header "${name}" is protected and cannot be configured.`,
      fieldPath,
    );
  }
  return name;
}

function validateHeaderValue(value: unknown, fieldPath: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || hasHeaderControlChar(value)) {
    throw new HttpConnectionError(
      400,
      "INVALID_HTTP_CONNECTION_AUTH",
      "Header value must be a non-empty string without control characters.",
      fieldPath,
    );
  }
  return value;
}

function validateQueryParamName(name: unknown, fieldPath: string): string {
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    name.length > 128 ||
    name.trim() !== name ||
    hasInvalidQueryParamChar(name)
  ) {
    throw new HttpConnectionError(
      400,
      "INVALID_HTTP_CONNECTION_AUTH",
      "Query parameter name must be a non-empty string without whitespace or control characters.",
      fieldPath,
    );
  }
  return name;
}

function validateSecretString(value: unknown, fieldPath: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || hasHeaderControlChar(value)) {
    throw new HttpConnectionError(
      400,
      "INVALID_HTTP_CONNECTION_AUTH",
      "Secret value must be a non-empty string without control characters.",
      fieldPath,
    );
  }
  return value;
}

async function verifySecretRefExists(
  db: Database,
  tenantId: string,
  secretRefId: string,
  fieldPath: string,
): Promise<string> {
  const ref = await db.one<{ id: string }>(
    `select id from secret_refs where id = $1 and tenant_id = $2`,
    [secretRefId, tenantId],
  );
  if (!ref) {
    throw new HttpConnectionError(
      400,
      "INVALID_HTTP_CONNECTION_AUTH",
      "secretRefId does not exist in this workspace.",
      fieldPath,
    );
  }
  return ref.id;
}

function encryptSecretPayload(config: ServerConfig, payload: StoredEncryptedHttpSecret): string {
  return encryptUiSecret(secretsKeyFor(config), JSON.stringify(payload));
}

function decryptSecretPayload(config: ServerConfig, encryptedSecret: string): StoredEncryptedHttpSecret {
  try {
    const raw = decryptUiSecret(secretsKeyFor(config), encryptedSecret);
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed)) {
      throw new Error("invalid secret payload");
    }
    return parsed as StoredEncryptedHttpSecret;
  } catch {
    throw new HttpConnectionError(
      401,
      "CREDENTIAL_UNAVAILABLE",
      "HTTP connection credential could not be resolved.",
    );
  }
}

export async function prepareHttpConnectionAuth(
  db: Database,
  config: ServerConfig,
  tenantId: string,
  input: HttpConnectionInputAuth,
): Promise<PreparedHttpConnectionAuth> {
  const secretRefId =
    input.secretRefId !== undefined && input.secretRefId !== null && input.secretRefId.trim().length > 0
      ? input.secretRefId.trim()
      : null;

  const authType: HttpConnectionAuthType =
    input.authType !== undefined
      ? input.authType
      : secretRefId
        ? "bearer"
        : "none";

  if (!VALID_AUTH_TYPES.has(authType)) {
    throw new HttpConnectionError(
      400,
      "INVALID_HTTP_CONNECTION_AUTH",
      `Unsupported authType "${String(authType)}".`,
      "auth.authType",
    );
  }

  if (authType === "none") {
    return {
      authType: "none",
      authConfig: {},
      authSecretRefId: null,
      encryptedSecret: null,
    };
  }

  if (authType === "bearer") {
    const hasInline = input.secret !== undefined && input.secret !== null;
    if (secretRefId && hasInline) {
      throw new HttpConnectionError(
        400,
        "INVALID_HTTP_CONNECTION_AUTH",
        "Provide either secretRefId or secret for bearer auth, not both.",
        "auth",
      );
    }
    if (!secretRefId && !hasInline) {
      throw new HttpConnectionError(
        400,
        "INVALID_HTTP_CONNECTION_AUTH",
        "Bearer auth requires either secretRefId or secret.",
        "auth",
      );
    }
    const authConfig: HttpConnectionAuthConfigView = {};
    if (input.headerName !== undefined && input.headerName !== null && input.headerName.length > 0) {
      authConfig.headerName = validateHeaderName(input.headerName, {
        allowAuthorization: true,
        fieldPath: "auth.headerName",
      });
    }
    if (input.prefix !== undefined && input.prefix !== null) {
      if (hasHeaderControlChar(input.prefix)) {
        throw new HttpConnectionError(
          400,
          "INVALID_HTTP_CONNECTION_AUTH",
          "Auth prefix contains invalid characters.",
          "auth.prefix",
        );
      }
      const trimmedPrefix = input.prefix.trim();
      authConfig.prefix = trimmedPrefix === "" ? "" : `${trimmedPrefix} `;
    }
    if (secretRefId) {
      await verifySecretRefExists(db, tenantId, secretRefId, "auth.secretRefId");
      return {
        authType: "bearer",
        authConfig,
        authSecretRefId: secretRefId,
        encryptedSecret: null,
      };
    }
    const secret = validateSecretString(input.secret, "auth.secret");
    return {
      authType: "bearer",
      authConfig,
      authSecretRefId: null,
      encryptedSecret: encryptSecretPayload(config, { secret }),
    };
  }

  if (authType === "api_key") {
    const location = input.location ?? "header";
    if (location !== "header" && location !== "query") {
      throw new HttpConnectionError(
        400,
        "INVALID_HTTP_CONNECTION_AUTH",
        'API key location must be "header" or "query".',
        "auth.location",
      );
    }
    const authConfig: HttpConnectionAuthConfigView = { location };
    if (location === "header") {
      authConfig.headerName = validateHeaderName(input.headerName ?? "", {
        allowAuthorization: true,
        fieldPath: "auth.headerName",
      });
    } else {
      authConfig.paramName = validateQueryParamName(input.paramName ?? "", "auth.paramName");
    }
    const hasInline = input.secret !== undefined && input.secret !== null;
    if (secretRefId && hasInline) {
      throw new HttpConnectionError(
        400,
        "INVALID_HTTP_CONNECTION_AUTH",
        "Provide either secretRefId or secret for API key auth, not both.",
        "auth",
      );
    }
    if (!secretRefId && !hasInline) {
      throw new HttpConnectionError(
        400,
        "INVALID_HTTP_CONNECTION_AUTH",
        "API key auth requires either secretRefId or secret.",
        "auth",
      );
    }
    if (secretRefId) {
      await verifySecretRefExists(db, tenantId, secretRefId, "auth.secretRefId");
      return {
        authType: "api_key",
        authConfig,
        authSecretRefId: secretRefId,
        encryptedSecret: null,
      };
    }
    const secret = validateSecretString(input.secret, "auth.secret");
    return {
      authType: "api_key",
      authConfig,
      authSecretRefId: null,
      encryptedSecret: encryptSecretPayload(config, { secret }),
    };
  }

  if (authType === "basic") {
    const username = input.username;
    if (
      typeof username !== "string" ||
      username.length === 0 ||
      hasHeaderControlChar(username) ||
      username.includes(":")
    ) {
      throw new HttpConnectionError(
        400,
        "INVALID_HTTP_CONNECTION_AUTH",
        'Basic auth requires a non-empty username without ":" or control characters.',
        "auth.username",
      );
    }
    const hasPassword = input.password !== undefined && input.password !== null;
    const hasSecret = input.secret !== undefined && input.secret !== null;
    const hasInline = hasPassword || hasSecret;
    if (secretRefId && hasInline) {
      throw new HttpConnectionError(
        400,
        "INVALID_HTTP_CONNECTION_AUTH",
        "Provide either secretRefId or password for basic auth, not both.",
        "auth",
      );
    }
    if (hasPassword && hasSecret) {
      throw new HttpConnectionError(
        400,
        "INVALID_HTTP_CONNECTION_AUTH",
        "Provide password or secret for basic auth, not both.",
        "auth",
      );
    }
    if (!secretRefId && !hasInline) {
      throw new HttpConnectionError(
        400,
        "INVALID_HTTP_CONNECTION_AUTH",
        "Basic auth requires either secretRefId or password.",
        "auth",
      );
    }
    const authConfig: HttpConnectionAuthConfigView = { username };
    if (secretRefId) {
      await verifySecretRefExists(db, tenantId, secretRefId, "auth.secretRefId");
      return {
        authType: "basic",
        authConfig,
        authSecretRefId: secretRefId,
        encryptedSecret: null,
      };
    }
    const password = validateSecretString(hasPassword ? input.password : input.secret, "auth.password");
    return {
      authType: "basic",
      authConfig,
      authSecretRefId: null,
      encryptedSecret: encryptSecretPayload(config, { password }),
    };
  }

  // custom_headers
  if (secretRefId) {
    throw new HttpConnectionError(
      400,
      "INVALID_HTTP_CONNECTION_AUTH",
      "custom_headers auth uses headerSecretRefs instead of secretRefId.",
      "auth.secretRefId",
    );
  }
  const rawHeaders = input.headers ?? {};
  const rawHeaderRefs = input.headerSecretRefs ?? {};
  if (!isPlainObject(rawHeaders)) {
    throw new HttpConnectionError(400, "INVALID_HTTP_CONNECTION_AUTH", "headers must be an object.", "auth.headers");
  }
  if (!isPlainObject(rawHeaderRefs)) {
    throw new HttpConnectionError(
      400,
      "INVALID_HTTP_CONNECTION_AUTH",
      "headerSecretRefs must be an object.",
      "auth.headerSecretRefs",
    );
  }
  const seenLower = new Set<string>();
  const cleanHeaders: Record<string, string> = {};
  const cleanRefs: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(rawHeaders)) {
    const name = validateHeaderName(rawName, {
      allowAuthorization: false,
      fieldPath: `auth.headers.${rawName}`,
    });
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) {
      throw new HttpConnectionError(
        400,
        "INVALID_HTTP_CONNECTION_AUTH",
        `Duplicate header "${name}" configured.`,
        `auth.headers.${rawName}`,
      );
    }
    seenLower.add(lower);
    cleanHeaders[name] = validateHeaderValue(rawValue, `auth.headers.${rawName}`);
  }
  for (const [rawName, rawRefId] of Object.entries(rawHeaderRefs)) {
    const name = validateHeaderName(rawName, {
      allowAuthorization: false,
      fieldPath: `auth.headerSecretRefs.${rawName}`,
    });
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) {
      throw new HttpConnectionError(
        400,
        "INVALID_HTTP_CONNECTION_AUTH",
        `Duplicate header "${name}" configured.`,
        `auth.headerSecretRefs.${rawName}`,
      );
    }
    if (typeof rawRefId !== "string" || rawRefId.trim().length === 0) {
      throw new HttpConnectionError(
        400,
        "INVALID_HTTP_CONNECTION_AUTH",
        `Header secret reference for "${name}" must be a non-empty string.`,
        `auth.headerSecretRefs.${rawName}`,
      );
    }
    const refId = rawRefId.trim();
    await verifySecretRefExists(db, tenantId, refId, `auth.headerSecretRefs.${rawName}`);
    seenLower.add(lower);
    cleanRefs[name] = refId;
  }
  const headerNames = [...Object.keys(cleanHeaders), ...Object.keys(cleanRefs)].sort((a, b) => a.localeCompare(b));
  if (headerNames.length === 0) {
    throw new HttpConnectionError(
      400,
      "INVALID_HTTP_CONNECTION_AUTH",
      "custom_headers auth requires at least one entry in headers or headerSecretRefs.",
      "auth",
    );
  }
  const authConfig: HttpConnectionAuthConfigView = {
    headerNames,
    ...(Object.keys(cleanRefs).length > 0 ? { headerSecretRefs: cleanRefs } : {}),
  };
  const encryptedSecret =
    Object.keys(cleanHeaders).length > 0 ? encryptSecretPayload(config, { headers: cleanHeaders }) : null;
  return {
    authType: "custom_headers",
    authConfig,
    authSecretRefId: null,
    encryptedSecret,
  };
}

export function serializeHttpConnectionRecord(row: Record<string, unknown>): HttpConnectionView {
  const secretRefId = typeof row.auth_secret_ref_id === "string" && row.auth_secret_ref_id.length > 0
    ? row.auth_secret_ref_id
    : null;
  const authType = normalizeAuthType(row.auth_type, secretRefId);
  const authConfig = sanitizeAuthConfig(row.auth_config);
  const hasEncrypted = typeof row.encrypted_secret === "string" && row.encrypted_secret.length > 0;
  const hasHeaderRefs =
    authConfig.headerSecretRefs !== undefined && Object.keys(authConfig.headerSecretRefs).length > 0;
  const hasAuth = authType !== "none" && (secretRefId !== null || hasEncrypted || hasHeaderRefs);
  const status = normalizeStatus(row.status);
  const testProof = normalizeTestProof(row.test_proof);
  const healthPath = typeof row.health_path === "string" && row.health_path.length > 0 ? row.health_path : null;
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    projectId: (row.project_id as string | null) ?? null,
    environmentId: (row.environment_id as string | null) ?? null,
    name: String(row.name),
    baseUrl: String(row.base_url),
    healthPath,
    authType,
    hasAuth,
    secretRefId,
    authConfig,
    status,
    verificationState: deriveVerificationState({
      status,
      test_proof: testProof,
      last_health_at: row.last_health_at,
    }),
    testProof,
    lastHealthAt: iso(row.last_health_at),
    lastErrorCode: (row.last_error_code as string | null) ?? null,
    revision: Number(row.revision),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export async function isHttpConnectionRevoked(
  db: Database,
  tenantId: string,
  connectionId: string,
): Promise<boolean> {
  const row = await db.one<{ revoked: boolean }>(
    `select case
       when r.last_revoked_at is null then false
       when rot.last_rotated_at is null then true
       else r.last_revoked_at >= rot.last_rotated_at
     end as revoked
     from (
       select max(created_at) as last_revoked_at
       from connection_revocations
       where tenant_id = $1 and connection_kind = 'http' and native_id = $2
     ) r
     cross join (
       select max(coalesce(completed_at, created_at)) as last_rotated_at
       from credential_rotations
       where tenant_id = $1 and connection_kind = 'http' and native_id = $2 and status = 'succeeded'
     ) rot`,
    [tenantId, connectionId],
  );
  return row?.revoked === true;
}

async function resolveSecretValueFromRef(
  db: Database,
  tenantId: string,
  secretRefId: string,
): Promise<string> {
  try {
    const value = await resolveStoredSecret(db, tenantId, secretRefId);
    if (!value) throw new Error("empty secret");
    return value;
  } catch {
    throw new HttpConnectionError(
      401,
      "CREDENTIAL_UNAVAILABLE",
      "HTTP connection credential could not be resolved.",
    );
  }
}

async function resolveAuthFields(
  db: Database,
  config: ServerConfig,
  tenantId: string,
  row: {
    auth_type?: unknown;
    auth_config?: unknown;
    auth_secret_ref_id?: string | null;
    encrypted_secret?: string | null;
  },
): Promise<HttpToolAuthResolved> {
  const secretRefId = typeof row.auth_secret_ref_id === "string" && row.auth_secret_ref_id.length > 0
    ? row.auth_secret_ref_id
    : null;
  const authType = normalizeAuthType(row.auth_type, secretRefId);
  const authConfig = sanitizeAuthConfig(row.auth_config);

  if (authType === "none") {
    return { type: "none" };
  }

  if (authType === "bearer") {
    const token = secretRefId
      ? await resolveSecretValueFromRef(db, tenantId, secretRefId)
      : row.encrypted_secret
        ? decryptSecretPayload(config, row.encrypted_secret).secret
        : undefined;
    if (!token) {
      throw new HttpConnectionError(401, "CREDENTIAL_UNAVAILABLE", "HTTP connection credential is missing.");
    }
    const rawPrefix = authConfig.prefix;
    const prefix =
      rawPrefix === undefined
        ? undefined
        : rawPrefix.trim() === ""
          ? ""
          : `${rawPrefix.trim()} `;
    return {
      type: "bearer",
      token,
      ...(authConfig.headerName ? { headerName: authConfig.headerName } : {}),
      ...(prefix !== undefined ? { prefix } : {}),
    };
  }

  if (authType === "api_key") {
    const location = authConfig.location ?? "header";
    const name = location === "query" ? authConfig.paramName : authConfig.headerName;
    if (!name) {
      throw new HttpConnectionError(401, "CREDENTIAL_UNAVAILABLE", "HTTP connection API key config is incomplete.");
    }
    const value = secretRefId
      ? await resolveSecretValueFromRef(db, tenantId, secretRefId)
      : row.encrypted_secret
        ? decryptSecretPayload(config, row.encrypted_secret).secret
        : undefined;
    if (!value) {
      throw new HttpConnectionError(401, "CREDENTIAL_UNAVAILABLE", "HTTP connection credential is missing.");
    }
    return { type: "api_key", location, name, value };
  }

  if (authType === "basic") {
    if (!authConfig.username) {
      throw new HttpConnectionError(401, "CREDENTIAL_UNAVAILABLE", "HTTP connection basic auth username is missing.");
    }
    const payload = !secretRefId && row.encrypted_secret ? decryptSecretPayload(config, row.encrypted_secret) : undefined;
    const password = secretRefId
      ? await resolveSecretValueFromRef(db, tenantId, secretRefId)
      : payload?.password ?? payload?.secret;
    if (!password) {
      throw new HttpConnectionError(401, "CREDENTIAL_UNAVAILABLE", "HTTP connection credential is missing.");
    }
    return { type: "basic", username: authConfig.username, password };
  }

  // custom_headers
  const headers: Record<string, string> = {};
  if (row.encrypted_secret) {
    const payload = decryptSecretPayload(config, row.encrypted_secret);
    if (payload.headers && isPlainObject(payload.headers)) {
      for (const [name, value] of Object.entries(payload.headers)) {
        validateHeaderName(name, { allowAuthorization: false });
        if (typeof value !== "string" || hasHeaderControlChar(value)) {
          throw new HttpConnectionError(401, "CREDENTIAL_UNAVAILABLE", "HTTP connection header value is invalid.");
        }
        headers[name] = value;
      }
    }
  }
  if (authConfig.headerSecretRefs) {
    for (const [name, refId] of Object.entries(authConfig.headerSecretRefs)) {
      validateHeaderName(name, { allowAuthorization: false });
      headers[name] = await resolveSecretValueFromRef(db, tenantId, refId);
    }
  }
  if (Object.keys(headers).length === 0) {
    throw new HttpConnectionError(401, "CREDENTIAL_UNAVAILABLE", "HTTP connection custom headers are missing.");
  }
  return { type: "custom_headers", headers };
}

export async function resolveHttpConnectionRuntimeAuth(
  db: Database,
  config: ServerConfig,
  tenantId: string,
  row: {
    id: string;
    status: string;
    auth_type?: unknown;
    auth_config?: unknown;
    auth_secret_ref_id?: string | null;
    encrypted_secret?: string | null;
  },
): Promise<HttpToolAuthResolved> {
  if (row.status === "disabled") {
    throw new HttpConnectionError(403, "HTTP_CONNECTION_DISABLED", "HTTP connection is disabled.");
  }
  if (await isHttpConnectionRevoked(db, tenantId, row.id)) {
    throw new HttpConnectionError(403, "HTTP_CONNECTION_REVOKED", "HTTP connection has been revoked.");
  }
  return resolveAuthFields(db, config, tenantId, row);
}

function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      delete headers[key];
    }
  }
  headers[name] = value;
}

export function applyHttpAuthToHeadersAndUrl(
  url: URL,
  headers: Record<string, string>,
  auth: HttpToolAuthResolved,
): void {
  if (auth.type === "none") return;
  if (auth.type === "bearer") {
    const headerName = auth.headerName ?? "Authorization";
    const prefix = auth.prefix ?? "Bearer";
    const value = prefix === "" ? auth.token : `${prefix.trimEnd()} ${auth.token}`;
    setHeaderCaseInsensitive(headers, headerName, value);
    return;
  }
  if (auth.type === "api_key") {
    if (auth.location === "header") {
      setHeaderCaseInsensitive(headers, auth.name, auth.value);
    } else {
      url.searchParams.set(auth.name, auth.value);
    }
    return;
  }
  if (auth.type === "basic") {
    const encoded = Buffer.from(`${auth.username}:${auth.password}`, "utf8").toString("base64");
    setHeaderCaseInsensitive(headers, "Authorization", `Basic ${encoded}`);
    return;
  }
  for (const [name, value] of Object.entries(auth.headers)) {
    setHeaderCaseInsensitive(headers, name, value);
  }
}

function buildSameOriginUrl(baseUrl: URL, rawPath: string): URL {
  if (rawPath.startsWith("//")) {
    throw new HttpConnectionError(400, "INVALID_DESTINATION", "Test path must stay on the connection origin.");
  }
  const candidate = /^https?:\/\//i.test(rawPath) ? new URL(rawPath) : new URL(rawPath, baseUrl);
  if (candidate.origin !== baseUrl.origin) {
    throw new HttpConnectionError(400, "INVALID_DESTINATION", "Test path must match the connection origin.");
  }
  return candidate;
}

export async function testHttpConnection(
  db: Database,
  config: ServerConfig,
  tenantId: string,
  id: string,
  options: { path?: string; method?: "GET" | "HEAD"; fetchImpl?: typeof fetch } = {},
): Promise<HttpConnectionTestResult | undefined> {
  const row = await db.one<HttpConnectionRecord>(
    `select * from http_connections where id = $1 and tenant_id = $2`,
    [id, tenantId],
  );
  if (!row) return undefined;
  if (row.status === "disabled") {
    return {
      ok: false,
      status: "disabled",
      verificationState: "disabled",
      proof: "none",
      latencyMs: 0,
      message: "HTTP connection is disabled.",
    };
  }
  const rawPath = options.path !== undefined ? options.path.trim() : (row.health_path?.trim() ?? "");
  if (!rawPath) {
    return {
      ok: true,
      status: normalizeStatus(row.status),
      verificationState: deriveVerificationState(row),
      proof: "none",
      latencyMs: 0,
      message: "Connection saved without a test path; provide a read-only path to verify.",
    };
  }

  const started = Date.now();
  const elapsed = () => Math.max(0, Date.now() - started);

  let validatedUrl: URL;
  try {
    const baseUrl = new URL(row.base_url);
    const candidate = buildSameOriginUrl(baseUrl, rawPath);
    validatedUrl = await validateHttpDestination(candidate.toString(), {
      approvedOrigin: baseUrl.origin,
      allowedHosts: [baseUrl.hostname],
    });
  } catch (error) {
    const errorCode =
      error instanceof HttpConnectionError || error instanceof HttpToolError
        ? redactSecrets(error.code).slice(0, 64)
        : "INVALID_DESTINATION";
    const message =
      error instanceof HttpConnectionError || error instanceof HttpToolError
        ? redactSecrets(error.message)
        : "HTTP connection test destination is invalid.";
    await db.query(
      `update http_connections
       set status = 'error', test_proof = 'none', last_health_at = now(), last_error_code = $3, updated_at = now()
       where id = $1 and tenant_id = $2`,
      [row.id, tenantId, errorCode],
    );
    return {
      ok: false,
      status: "error",
      verificationState: "unverified",
      proof: "none",
      latencyMs: elapsed(),
      message,
    };
  }

  let auth: HttpToolAuthResolved;
  try {
    auth = await resolveHttpConnectionRuntimeAuth(db, config, tenantId, row);
  } catch (error) {
    if (error instanceof HttpConnectionError && error.code === "HTTP_CONNECTION_DISABLED") {
      return {
        ok: false,
        status: "disabled",
        verificationState: "disabled",
        proof: "none",
        latencyMs: elapsed(),
        message: "HTTP connection is disabled.",
      };
    }
    await db.query(
      `update http_connections
       set status = 'needs_auth', test_proof = 'none', last_health_at = now(),
           last_error_code = 'CREDENTIAL_UNAVAILABLE', updated_at = now()
       where id = $1 and tenant_id = $2`,
      [row.id, tenantId],
    );
    return {
      ok: false,
      status: "needs_auth",
      verificationState: "authentication_required",
      proof: "none",
      latencyMs: elapsed(),
      message: redactSecrets("HTTP connection credential could not be resolved."),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
  try {
    const method = options.method === "HEAD" ? "HEAD" : "GET";
    const headers: Record<string, string> = {};
    applyHttpAuthToHeadersAndUrl(validatedUrl, headers, auth);
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchImpl(validatedUrl.toString(), {
      method,
      headers,
      redirect: "manual",
      signal: controller.signal,
    });
    if (method !== "HEAD" || response.body) {
      await readBoundedBodyBytes(response, TEST_MAX_BODY_BYTES);
    }
    let status: HttpConnectionStatus;
    let proof: HttpConnectionTestProof;
    let errorCode: string | null;
    let ok: boolean;
    let message: string;
    if (response.status >= 200 && response.status < 300) {
      ok = true;
      status = "available";
      proof = auth.type === "none" ? "reachability" : "authenticated";
      errorCode = null;
      message =
        proof === "authenticated"
          ? "HTTP connection authenticated successfully."
          : "HTTP connection is reachable (unauthenticated).";
    } else if (response.status === 401 || response.status === 403) {
      ok = false;
      status = "needs_auth";
      proof = "none";
      errorCode = `HTTP_${response.status}`;
      message = `HTTP connection returned ${response.status}; authentication is required.`;
    } else {
      ok = false;
      status = "error";
      proof = "none";
      errorCode = `HTTP_${response.status}`;
      message = `HTTP connection test failed with HTTP ${response.status}.`;
    }
    await db.query(
      `update http_connections
       set status = $3, test_proof = $4, last_health_at = now(), last_error_code = $5, updated_at = now()
       where id = $1 and tenant_id = $2`,
      [row.id, tenantId, status, proof, errorCode ? redactSecrets(errorCode) : null],
    );
    return {
      ok,
      status,
      verificationState: deriveVerificationState({
        status,
        test_proof: proof,
        last_health_at: new Date(),
      }),
      proof,
      latencyMs: elapsed(),
      message: scrubAuthValue(message, auth),
    };
  } catch (error) {
    const errorCode =
      error instanceof HttpToolError ? redactSecrets(error.code).slice(0, 64) : "NETWORK_ERROR";
    const message =
      error instanceof HttpToolError
        ? scrubAuthValue(error.message, auth)
        : "HTTP connection test failed.";
    await db.query(
      `update http_connections
       set status = 'error', test_proof = 'none', last_health_at = now(), last_error_code = $3, updated_at = now()
       where id = $1 and tenant_id = $2`,
      [row.id, tenantId, errorCode],
    );
    return {
      ok: false,
      status: "error",
      verificationState: "unverified",
      proof: "none",
      latencyMs: elapsed(),
      message,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function getHttpConnectionDependencies(
  db: Database,
  tenantId: string,
  id: string,
): Promise<HttpConnectionDependencies> {
  const tools = await db.query<{ id: string; name: string }>(
    `select id, name from tools where tenant_id = $1 and http_connection_id = $2 order by name asc`,
    [tenantId, id],
  );
  const deployments = await db.query<{ id: string; name: string; agent_id: string }>(
    `select distinct d.id, d.name, d.agent_id from deployments d
     join agent_version_tools avt on avt.version_id = d.version_id
     join tools t on t.id = avt.tool_id
     where t.http_connection_id = $1 and d.tenant_id = $2`,
    [id, tenantId],
  );
  const agents = await db.query<{ id: string; name: string }>(
    `select distinct a.id, a.name from agents a
     join agent_versions av on av.agent_id = a.id
     join agent_version_tools avt on avt.version_id = av.id
     join tools t on t.id = avt.tool_id
     where t.http_connection_id = $1 and a.tenant_id = $2`,
    [id, tenantId],
  );
  return {
    tools: tools.map((row) => ({ id: row.id, name: row.name })),
    agents: agents.map((row) => ({ id: row.id, name: row.name })),
    deployments: deployments.map((row) => ({ id: row.id, name: row.name, agentId: row.agent_id })),
  };
}

export async function findHttpConnectionsByOrigin(
  db: Database,
  tenantId: string,
  baseUrl: string,
  options: { includeDisabled?: boolean } = {},
): Promise<{ matches: HttpConnectionView[]; ambiguous: boolean }> {
  let targetOrigin: string;
  try {
    targetOrigin = new URL(baseUrl).origin;
  } catch {
    throw new HttpConnectionError(400, "INVALID_BASE_URL", "Invalid base URL.", "baseUrl");
  }
  const where = options.includeDisabled ? `tenant_id = $1` : `tenant_id = $1 and status <> 'disabled'`;
  const rows = await db.query<Record<string, unknown>>(
    `select * from http_connections where ${where} order by name asc, id asc`,
    [tenantId],
  );
  const matches: HttpConnectionView[] = [];
  for (const row of rows) {
    try {
      if (new URL(String(row.base_url)).origin === targetOrigin) {
        matches.push(serializeHttpConnectionRecord(row));
      }
    } catch {
      // Ignore malformed stored URLs during origin matching.
    }
  }
  return { matches, ambiguous: matches.length > 1 };
}

export async function rotateHttpConnectionCredential(
  db: Database,
  config: ServerConfig,
  tenantId: string,
  id: string,
  input: HttpConnectionInputAuth & {
    expectedRevision?: number;
    principalId: string;
    testPath?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<{
  connection: HttpConnectionView;
  rotationId: string;
  credentialVersion: number;
  probed: boolean;
  proof: HttpConnectionTestProof;
}> {
  const existing = await db.one<HttpConnectionRecord>(
    `select * from http_connections where id = $1 and tenant_id = $2`,
    [id, tenantId],
  );
  if (!existing) {
    throw new HttpConnectionError(404, "NOT_FOUND", "HTTP connection not found.");
  }
  if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
    throw new HttpConnectionError(
      409,
      "REVISION_CONFLICT",
      "HTTP connection changed since it was loaded; retry with the current revision.",
    );
  }

  const prepared = await prepareHttpConnectionAuth(db, config, tenantId, input);
  const probePath = input.testPath !== undefined ? input.testPath.trim() : (existing.health_path?.trim() ?? "");

  let probed = false;
  let proof: HttpConnectionTestProof = "none";

  if (probePath) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
    let stagedAuth: HttpToolAuthResolved | undefined;
    try {
      const baseUrl = new URL(existing.base_url);
      const candidate = buildSameOriginUrl(baseUrl, probePath);
      const validatedUrl = await validateHttpDestination(candidate.toString(), {
        approvedOrigin: baseUrl.origin,
        allowedHosts: [baseUrl.hostname],
      });
      stagedAuth = await resolveAuthFields(db, config, tenantId, {
        auth_type: prepared.authType,
        auth_config: prepared.authConfig,
        auth_secret_ref_id: prepared.authSecretRefId,
        encrypted_secret: prepared.encryptedSecret,
      });
      const headers: Record<string, string> = {};
      applyHttpAuthToHeadersAndUrl(validatedUrl, headers, stagedAuth);
      const fetchImpl = input.fetchImpl ?? fetch;
      const response = await fetchImpl(validatedUrl.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      await readBoundedBodyBytes(response, TEST_MAX_BODY_BYTES);
      if (response.status < 200 || response.status >= 300) {
        throw new HttpConnectionError(
          400,
          "ROTATION_TEST_FAILED",
          `Staged credential failed validation with HTTP ${response.status}; the current credential is unchanged.`,
        );
      }
      probed = true;
      proof = stagedAuth.type === "none" ? "reachability" : "authenticated";
    } catch (error) {
      if (error instanceof HttpConnectionError) {
        throw new HttpConnectionError(
          error.statusCode,
          error.code,
          scrubAuthValue(error.message, stagedAuth),
          error.fieldPath,
        );
      }
      throw new HttpConnectionError(
        400,
        "ROTATION_TEST_FAILED",
        scrubAuthValue("Staged credential failed validation; the current credential is unchanged.", stagedAuth),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return db.tx(async (client) => {
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [
      `credential-rotation:${tenantId}:http:${id}`,
    ]);
    const current = (
      await client.query<HttpConnectionRecord>(
        `select * from http_connections where id = $1 and tenant_id = $2 for update`,
        [id, tenantId],
      )
    ).rows[0];
    if (!current) {
      throw new HttpConnectionError(404, "NOT_FOUND", "HTTP connection not found.");
    }
    if (input.expectedRevision !== undefined && current.revision !== input.expectedRevision) {
      throw new HttpConnectionError(
        409,
        "REVISION_CONFLICT",
        "HTTP connection changed since it was loaded; retry with the current revision.",
      );
    }
    const updated = await client.query<Record<string, unknown>>(
      `update http_connections
       set auth_type = $3,
           auth_config = $4::jsonb,
           auth_secret_ref_id = $5,
           encrypted_secret = $6,
           status = $7,
           test_proof = $8,
           last_health_at = case when $9::boolean then now() else last_health_at end,
           last_error_code = null,
           revision = revision + 1,
           updated_at = now()
       where id = $1 and tenant_id = $2
       returning *`,
      [
        id,
        tenantId,
        prepared.authType,
        JSON.stringify(prepared.authConfig),
        prepared.authSecretRefId,
        prepared.encryptedSecret,
        probed ? "available" : "unavailable",
        probed ? proof : "none",
        probed,
      ],
    );
    const currentVersion = (
      await client.query<{ count: number }>(
        `select count(*)::int as count from credential_rotations
         where tenant_id = $1 and connection_kind = 'http' and native_id = $2 and status = 'succeeded'`,
        [tenantId, id],
      )
    ).rows[0]?.count ?? 0;
    const rotationId = randomUUID();
    await client.query(
      `insert into credential_rotations(
         id, tenant_id, connection_kind, native_id, status,
         staged_encrypted, staged_reference, staged_secret_ref_id,
         expected_version, created_by, completed_at
       ) values ($1, $2, 'http', $3, 'succeeded', null, null, null, $4, $5, now())`,
      [rotationId, tenantId, id, currentVersion, input.principalId],
    );
    return {
      connection: serializeHttpConnectionRecord(updated.rows[0]!),
      rotationId,
      credentialVersion: currentVersion + 1,
      probed,
      proof,
    };
  });
}
