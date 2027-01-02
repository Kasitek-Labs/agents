import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  SignJWT,
  calculateJwkThumbprint,
  compactVerify,
  decodeJwt,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  importJWK,
  jwtVerify,
  type JWK,
  type JWTPayload,
} from "jose";

type KeyLike = Awaited<ReturnType<typeof importJWK>>;
import type { Database } from "../../db/src/db.js";
import { ensureDefaultScope } from "../../db/src/scopes.js";
import type { AuthContext } from "./auth.js";
import type { ServerConfig } from "./config.js";
import { decryptUiSecret, encryptUiSecret } from "./ui-auth.js";
import { secretsKeyFor } from "./providers.js";

function permissionAllowed(grants: readonly string[], required: string): boolean {
  if (!required) return true;
  const area = required.includes(":") ? required.split(":")[0]! : required;
  return grants.some((grant) => {
    if (grant === "*" || grant === required || grant === `${area}:*`) return true;
    if (required.endsWith(":read") && grant === `${area}:write`) return true;
    return false;
  });
}

export const PAIRING_CODE_TTL_SECONDS = 300;
export const PAIRING_TOKEN_MAX_TTL_SECONDS = 300;
export const PAIRING_GRANT_TTL_SECONDS = 300;
export const ENROLLMENT_TOKEN_TTL_SECONDS = 300;
export const ENROLLMENT_PROTOCOL_VERSION = "1.0";
export const ENROLLMENT_CLAIM_TYPE = "nexus-enrollment-claim";
export const ENROLLMENT_CLAIM_JWT_TYP = "nexus-enrollment-claim+jwt";
export const DPOP_PROOF_MAX_AGE_SECONDS = 60;
export const NEXUS_PRODUCT = "nexus";

/** Local permission names a Cloud pairing may be granted, subject to the local ceiling. */
export const NEXUS_PAIRING_PERMISSIONS = [
  "agents:read",
  "agents:write",
  "agents:author",
  "agents:test",
  "agents:deploy",
  "agents:live-test",
  "agents:invoke",
  "sessions:read",
  "sessions:write",
  "runs:read",
  "runs:write",
  "tools:read",
  "tools:write",
  "knowledge:read",
  "knowledge:write",
  "memory:read",
  "memory:write",
  "approvals:write",
  "projects:read",
  "web:search",
  "agents:delegate",
  "providers:manage",
  "web_search:manage",
] as const;

export const PAIRING_PERMISSION_PRESETS = {
  readonly: [
    "agents:read",
    "sessions:read",
    "runs:read",
    "tools:read",
    "knowledge:read",
    "memory:read",
    "projects:read",
  ],
  operator: [
    "agents:read",
    "agents:write",
    "agents:author",
    "agents:test",
    "agents:deploy",
    "agents:live-test",
    "agents:invoke",
    "sessions:read",
    "sessions:write",
    "runs:read",
    "runs:write",
    "tools:read",
    "tools:write",
    "knowledge:read",
    "knowledge:write",
    "memory:read",
    "memory:write",
    "approvals:write",
    "projects:read",
    "web:search",
    "agents:delegate",
  ],
  full: [...NEXUS_PAIRING_PERMISSIONS],
} as const satisfies Record<string, readonly (typeof NEXUS_PAIRING_PERMISSIONS)[number][]>;

const ALLOWED_PERMISSION_SET = new Set<string>(NEXUS_PAIRING_PERMISSIONS);

const INFO_TYPE = "nexus-pairing-info";
const RECEIPT_TYPE = "nexus-pairing-receipt";
const GRANT_TYPE = "nexus-pairing-grant";
const ACCESS_TYPE = "nexus-delegated-access";
const REVOKE_TYPE = "nexus-pairing-revoke";

export class PairingError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "PairingError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface PairingRow {
  id: string;
  tenant_id: string;
  server_id: string;
  cloud_issuer: string;
  cloud_workspace_id: string;
  product: string;
  server_origin: string;
  permission_ceiling: string[];
  status: "pending" | "active" | "revoked";
  code_hash: string | null;
  code_expires_at: Date | string | null;
  code_used_at: Date | string | null;
  cloud_jwks: unknown;
  cloud_jwks_fetched_at: Date | string | null;
  approved_by_principal_id: string | null;
  created_at: Date | string;
  activated_at: Date | string | null;
  revoked_at: Date | string | null;
  revoked_reason: string | null;
  enrollment_id: string | null;
  enrollment_token_hash: string | null;
}

interface ServerIdentityRow {
  id: string;
  server_id: string;
  kid: string;
  public_jwk: JWK;
  private_jwk_encrypted: string;
  previous_public_jwks: JWK[];
  created_at: Date | string;
  rotated_at: Date | string | null;
}

export interface ServerIdentity {
  serverId: string;
  kid: string;
  publicJwk: JWK;
  privateKey: KeyLike;
  previousPublicJwks: JWK[];
}

type FetchImpl = typeof fetch;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function base64urlSha256(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function asIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function asTimeMs(value: Date | string | null): number | null {
  if (value === null) return null;
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return false;
}

/** Return true when a browser Origin header identifies a loopback origin. */
export function isLoopbackOrigin(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.pathname !== "/" && url.pathname !== "") return false;
  return url.origin === raw && isLoopbackHostname(url.hostname);
}

function sanitizeSecretMessage(message: string, secret: string): string {
  const cleaned = secret ? message.split(secret).join("[REDACTED]") : message;
  return cleaned.slice(0, 240);
}

function validateHttpsOrLoopbackUrl(raw: unknown, code: string, label: string): URL {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new PairingError(400, code, `${label} must be a valid URL`);
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new PairingError(400, code, `${label} must be a valid URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHostname(url.hostname))) {
    throw new PairingError(400, code, `${label} must use https, or http on loopback`);
  }
  if (url.username || url.password) {
    throw new PairingError(400, code, `${label} must not include credentials`);
  }
  return url;
}

function validateEnrollmentToken(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new PairingError(400, "INVALID_ENROLLMENT_TOKEN", "Enrollment token is required");
  }
  const token = raw.trim();
  if (!token.startsWith("nxe_") || token.length < 8 || token.length > 512 || /\s/.test(token)) {
    throw new PairingError(400, "INVALID_ENROLLMENT_TOKEN", "Enrollment token must be a valid nxe_ token");
  }
  return token;
}

/** Validate an exact Cloud issuer origin. HTTPS, or loopback HTTP for local development. */
export function validateCloudIssuer(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new PairingError(400, "INVALID_CLOUD_ISSUER", "Cloud issuer must be a valid URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHostname(url.hostname))) {
    throw new PairingError(400, "INVALID_CLOUD_ISSUER", "Cloud issuer must use https, or http on loopback");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new PairingError(400, "INVALID_CLOUD_ISSUER", "Cloud issuer must not include credentials, query or fragment");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new PairingError(400, "INVALID_CLOUD_ISSUER", "Cloud issuer must be an origin without a path");
  }
  return url.origin;
}

/** Validate the exact public origin of this Agent Server. */
export function normalizeServerOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new PairingError(400, "INVALID_SERVER_URL", "Server URL must be a valid URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHostname(url.hostname))) {
    throw new PairingError(400, "INVALID_SERVER_URL", "Server URL must use https, or http on loopback");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new PairingError(400, "INVALID_SERVER_URL", "Server URL must not include credentials, query or fragment");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new PairingError(400, "INVALID_SERVER_URL", "Server URL must be an origin without a path");
  }
  return url.origin;
}

function validatePermissionList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new PairingError(400, "INVALID_PERMISSIONS", "At least one permission is required");
  }
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !ALLOWED_PERMISSION_SET.has(entry)) {
      throw new PairingError(400, "INVALID_PERMISSIONS", `Unsupported permission: ${String(entry)}`);
    }
    if (!result.includes(entry)) result.push(entry);
  }
  return result;
}

function parseStoredPermissions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function intersectPermissions(a: readonly string[], b: readonly string[]): string[] {
  const allowed = new Set(b);
  return [...new Set(a)].filter((entry) => allowed.has(entry));
}

function encodeJwkForHeader(jwk: JWK): JWK {
  const { d: _d, ...publicOnly } = jwk;
  void _d;
  return publicOnly;
}

function validatePublicEcJwk(jwk: unknown): JWK {
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) {
    throw new PairingError(401, "INVALID_JWK", "A public EC P-256 JWK is required");
  }
  const candidate = jwk as JWK & { d?: unknown };
  if (candidate.kty !== "EC" || candidate.crv !== "P-256" || typeof candidate.x !== "string" || typeof candidate.y !== "string") {
    throw new PairingError(401, "INVALID_JWK", "Only public EC P-256 keys are accepted");
  }
  if (candidate.d !== undefined) {
    throw new PairingError(401, "INVALID_JWK", "Private key material is not accepted");
  }
  return candidate;
}

function validateCloudIssuerUrlForFetch(issuer: string): URL {
  const normalized = validateCloudIssuer(issuer);
  return new URL(normalized);
}

async function fetchCloudJwksFromUri(jwksUri: string, fetchImpl: FetchImpl = fetch): Promise<JWK[]> {
  const url = validateHttpsOrLoopbackUrl(jwksUri, "CLOUD_KEYS_UNAVAILABLE", "Cloud JWKS URL");
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new PairingError(503, "CLOUD_KEYS_UNAVAILABLE", "Could not load Cloud signing keys");
  }
  if (!response.ok) {
    throw new PairingError(503, "CLOUD_KEYS_UNAVAILABLE", "Cloud signing keys are unavailable");
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new PairingError(503, "CLOUD_KEYS_UNAVAILABLE", "Cloud signing keys response is invalid");
  }
  const keys = payload && typeof payload === "object" && Array.isArray((payload as { keys?: unknown }).keys)
    ? (payload as { keys: unknown[] }).keys
    : null;
  if (!keys || keys.length === 0) {
    throw new PairingError(503, "CLOUD_KEYS_UNAVAILABLE", "Cloud signing keys response is empty");
  }
  return keys
    .filter((entry): entry is JWK => Boolean(entry) && typeof entry === "object" && (entry as { kty?: unknown }).kty === "EC")
    .map((entry) => entry as JWK);
}

export async function fetchCloudJwks(issuer: string, fetchImpl: FetchImpl = fetch): Promise<JWK[]> {
  const url = validateCloudIssuerUrlForFetch(issuer);
  return fetchCloudJwksFromUri(`${url.origin}/.well-known/nexus/jwks.json`, fetchImpl);
}

export interface CloudDiscoveryConfiguration {
  issuer: string;
  jwks_uri: string;
  product: "nexus";
  pairing_token_ttl_seconds: number;
  enrollment_protocol_version: "1.0";
  enrollment_inspect_url: string;
  enrollment_claim_url: string;
  enrollment_token_ttl_seconds: number;
}

export async function fetchCloudConfiguration(
  cloudIssuer: string,
  fetchImpl: FetchImpl = fetch,
): Promise<CloudDiscoveryConfiguration> {
  const normalizedIssuer = validateCloudIssuer(cloudIssuer);
  let response: Response;
  try {
    response = await fetchImpl(`${normalizedIssuer}/.well-known/nexus/configuration`, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new PairingError(503, "CLOUD_DISCOVERY_UNAVAILABLE", "Could not load Cloud discovery configuration");
  }
  if (!response.ok) {
    throw new PairingError(503, "CLOUD_DISCOVERY_UNAVAILABLE", "Cloud discovery configuration is unavailable");
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new PairingError(503, "CLOUD_DISCOVERY_UNAVAILABLE", "Cloud discovery configuration is invalid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PairingError(400, "INVALID_CLOUD_CONFIGURATION", "Cloud discovery configuration must be an object");
  }
  const data = raw as Record<string, unknown>;
  if (data.product !== NEXUS_PRODUCT) {
    throw new PairingError(400, "INVALID_PRODUCT", "Cloud discovery product must be nexus");
  }
  if (typeof data.issuer !== "string" || validateCloudIssuer(data.issuer) !== normalizedIssuer) {
    throw new PairingError(400, "ISSUER_MISMATCH", "Cloud discovery issuer does not match the requested issuer");
  }
  const jwksUrl = validateHttpsOrLoopbackUrl(data.jwks_uri, "INVALID_CLOUD_CONFIGURATION", "jwks_uri");
  if (jwksUrl.origin !== normalizedIssuer) {
    throw new PairingError(400, "INVALID_CLOUD_CONFIGURATION", "jwks_uri must share the Cloud issuer origin");
  }
  if (data.enrollment_protocol_version !== ENROLLMENT_PROTOCOL_VERSION) {
    throw new PairingError(
      400,
      "UNSUPPORTED_ENROLLMENT_PROTOCOL",
      `Unsupported enrollment protocol version: ${String(data.enrollment_protocol_version)}`,
    );
  }
  const inspectUrl = validateHttpsOrLoopbackUrl(
    data.enrollment_inspect_url,
    "INVALID_CLOUD_CONFIGURATION",
    "enrollment_inspect_url",
  );
  if (inspectUrl.origin !== normalizedIssuer || inspectUrl.search || inspectUrl.hash) {
    throw new PairingError(
      400,
      "INVALID_CLOUD_CONFIGURATION",
      "enrollment_inspect_url must share the Cloud issuer origin without query or fragment",
    );
  }
  const claimUrl = validateHttpsOrLoopbackUrl(
    data.enrollment_claim_url,
    "INVALID_CLOUD_CONFIGURATION",
    "enrollment_claim_url",
  );
  if (claimUrl.origin !== normalizedIssuer || claimUrl.search || claimUrl.hash) {
    throw new PairingError(
      400,
      "INVALID_CLOUD_CONFIGURATION",
      "enrollment_claim_url must share the Cloud issuer origin without query or fragment",
    );
  }
  const pairingTtl =
    typeof data.pairing_token_ttl_seconds === "number" &&
    Number.isFinite(data.pairing_token_ttl_seconds) &&
    data.pairing_token_ttl_seconds > 0 &&
    data.pairing_token_ttl_seconds <= PAIRING_TOKEN_MAX_TTL_SECONDS
      ? data.pairing_token_ttl_seconds
      : null;
  if (pairingTtl === null) {
    throw new PairingError(400, "INVALID_CLOUD_CONFIGURATION", "pairing_token_ttl_seconds is invalid");
  }
  const enrollmentTtl =
    typeof data.enrollment_token_ttl_seconds === "number" &&
    Number.isFinite(data.enrollment_token_ttl_seconds) &&
    data.enrollment_token_ttl_seconds > 0 &&
    data.enrollment_token_ttl_seconds <= ENROLLMENT_TOKEN_TTL_SECONDS
      ? data.enrollment_token_ttl_seconds
      : null;
  if (enrollmentTtl === null) {
    throw new PairingError(400, "INVALID_CLOUD_CONFIGURATION", "enrollment_token_ttl_seconds is invalid");
  }
  return {
    issuer: normalizedIssuer,
    jwks_uri: jwksUrl.toString(),
    product: NEXUS_PRODUCT,
    pairing_token_ttl_seconds: pairingTtl,
    enrollment_protocol_version: ENROLLMENT_PROTOCOL_VERSION,
    enrollment_inspect_url: inspectUrl.toString(),
    enrollment_claim_url: claimUrl.toString(),
    enrollment_token_ttl_seconds: enrollmentTtl,
  };
}

function parsePinnedJwks(value: unknown): JWK[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is JWK => Boolean(entry) && typeof entry === "object" && (entry as { kty?: unknown }).kty === "EC");
  }
  if (value && typeof value === "object" && Array.isArray((value as { keys?: unknown }).keys)) {
    return (value as { keys: unknown[] }).keys.filter(
      (entry): entry is JWK => Boolean(entry) && typeof entry === "object" && (entry as { kty?: unknown }).kty === "EC",
    );
  }
  return [];
}

function pairingSecretFor(
  config: Pick<ServerConfig, "secretsKey" | "ui">,
  db: Pick<Database, "query" | "one">,
): string {
  void db;
  return secretsKeyFor(config);
}

async function loadServerIdentity(
  db: Pick<Database, "query" | "one">,
  config: Pick<ServerConfig, "secretsKey" | "ui">,
): Promise<ServerIdentity> {
  const existing = await db.one<ServerIdentityRow>(
    `select id, server_id, kid, public_jwk, private_jwk_encrypted, previous_public_jwks, created_at, rotated_at
     from nexus_server_identity where id = 'default'`,
  );
  if (existing) {
    const privateJwk = JSON.parse(
      decryptUiSecret(pairingSecretFor(config, db), existing.private_jwk_encrypted),
    ) as JWK;
    const privateKey = (await importJWK(privateJwk, "ES256")) as KeyLike;
    return {
      serverId: existing.server_id,
      kid: existing.kid,
      publicJwk: existing.public_jwk,
      privateKey,
      previousPublicJwks: Array.isArray(existing.previous_public_jwks) ? existing.previous_public_jwks : [],
    };
  }
  const { publicKey, privateKey: generatedPrivate } = await generateKeyPair("ES256", { extractable: true });
  const publicJwk = encodeJwkForHeader(await exportJWK(publicKey));
  const kid = await calculateJwkThumbprint(publicJwk, "sha256");
  const privateJwk = await exportJWK(generatedPrivate);
  const serverId = `nxs_${randomUUID().replace(/-/g, "")}`;
  const encrypted = encryptUiSecret(pairingSecretFor(config, db), JSON.stringify(privateJwk));
  await db.query(
    `insert into nexus_server_identity(id, server_id, kid, public_jwk, private_jwk_encrypted, previous_public_jwks)
     values ('default', $1, $2, $3::jsonb, $4, '[]'::jsonb)
     on conflict (id) do nothing`,
    [serverId, kid, JSON.stringify(publicJwk), encrypted],
  );
  const stored = await db.one<ServerIdentityRow>(
    `select id, server_id, kid, public_jwk, private_jwk_encrypted, previous_public_jwks, created_at, rotated_at
     from nexus_server_identity where id = 'default'`,
  );
  if (!stored) throw new PairingError(500, "SERVER_IDENTITY_UNAVAILABLE", "Server identity could not be stored");
  const privateKey = (await importJWK(
    JSON.parse(decryptUiSecret(pairingSecretFor(config, db), stored.private_jwk_encrypted)) as JWK,
    "ES256",
  )) as KeyLike;
  return {
    serverId: stored.server_id,
    kid: stored.kid,
    publicJwk: stored.public_jwk,
    privateKey,
    previousPublicJwks: Array.isArray(stored.previous_public_jwks) ? stored.previous_public_jwks : [],
  };
}

async function signServerJwt(
  identity: ServerIdentity,
  claims: JWTPayload,
  typ: string,
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({
      alg: "ES256",
      kid: identity.kid,
      typ,
      jwk: encodeJwkForHeader(identity.publicJwk),
    })
    .sign(identity.privateKey);
}

async function verifyServerJwt(token: string): Promise<{ payload: JWTPayload; header: Record<string, unknown>; jwk: JWK }> {
  let header: Record<string, unknown>;
  try {
    header = decodeProtectedHeader(token) as Record<string, unknown>;
  } catch {
    throw new PairingError(401, "INVALID_SERVER_SIGNATURE", "Server assertion is malformed");
  }
  if (header.alg !== "ES256") {
    throw new PairingError(401, "INVALID_SERVER_SIGNATURE", "Server assertion algorithm is not supported");
  }
  const jwk = validatePublicEcJwk(header.jwk);
  let publicKey: KeyLike;
  try {
    publicKey = (await importJWK(jwk, "ES256")) as KeyLike;
  } catch {
    throw new PairingError(401, "INVALID_SERVER_SIGNATURE", "Server public key is invalid");
  }
  let payload: JWTPayload;
  try {
    const verified = await compactVerify(token, publicKey, { algorithms: ["ES256"] });
    payload = JSON.parse(new TextDecoder().decode(verified.payload)) as JWTPayload;
  } catch {
    throw new PairingError(401, "INVALID_SERVER_SIGNATURE", "Server assertion signature is invalid");
  }
  return { payload, header, jwk };
}

async function rotateServerIdentityKeyInternal(db: Database, config: ServerConfig): Promise<{ kid: string; serverId: string }> {
  const current = await loadServerIdentity(db, config);
  const previous = [
    { ...encodeJwkForHeader(current.publicJwk), kid: current.kid },
    ...current.previousPublicJwks,
  ].slice(0, 5);
  const { publicKey, privateKey: generatedPrivate } = await generateKeyPair("ES256", { extractable: true });
  const publicJwk = encodeJwkForHeader(await exportJWK(publicKey));
  const kid = await calculateJwkThumbprint(publicJwk, "sha256");
  const privateJwk = await exportJWK(generatedPrivate);
  const encrypted = encryptUiSecret(pairingSecretFor(config, db), JSON.stringify(privateJwk));
  await db.query(
    `update nexus_server_identity
     set kid = $1, public_jwk = $2::jsonb, private_jwk_encrypted = $3,
         previous_public_jwks = $4::jsonb, rotated_at = now()
     where id = 'default'`,
    [kid, JSON.stringify(publicJwk), encrypted, JSON.stringify(previous)],
  );
  return { kid, serverId: current.serverId };
}

export interface PairingView {
  id: string;
  serverId: string;
  cloudIssuer: string;
  cloudWorkspaceId: string;
  product: string;
  serverOrigin: string;
  permissionCeiling: string[];
  status: "pending" | "active" | "revoked";
  enrollmentId: string | null;
  codeExpiresAt: string | null;
  createdAt: string;
  activatedAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
}

function pairingView(row: PairingRow): PairingView {
  return {
    id: row.id,
    serverId: row.server_id,
    cloudIssuer: row.cloud_issuer,
    cloudWorkspaceId: row.cloud_workspace_id,
    product: row.product,
    serverOrigin: row.server_origin,
    permissionCeiling: parseStoredPermissions(row.permission_ceiling),
    status: row.status,
    enrollmentId: row.enrollment_id,
    codeExpiresAt: asIso(row.code_expires_at),
    createdAt: asIso(row.created_at)!,
    activatedAt: asIso(row.activated_at),
    revokedAt: asIso(row.revoked_at),
    revokedReason: row.revoked_reason,
  };
}

export interface PairingCapabilitiesResponse {
  product: "nexus";
  protocolVersion: "1.0";
  modes: ["enrollment", "code"];
  enrollmentSupported: true;
  interactiveApprovalSupported: true;
  interactiveApprovalPath: string;
  serverId: string;
  serverOrigin: string | null;
  keyThumbprint: string;
  permissionPresets: ["readonly", "operator", "full"];
}

export async function getPairingCapabilities(
  db: Database,
  config: ServerConfig,
): Promise<PairingCapabilitiesResponse> {
  const identity = await loadServerIdentity(db, config);
  const keyThumbprint = await calculateJwkThumbprint(encodeJwkForHeader(identity.publicJwk), "sha256");
  const serverOrigin = config.publicBaseUrl ? normalizeServerOrigin(config.publicBaseUrl) : null;
  return {
    product: NEXUS_PRODUCT,
    protocolVersion: ENROLLMENT_PROTOCOL_VERSION,
    modes: ["enrollment", "code"],
    enrollmentSupported: true,
    interactiveApprovalSupported: true,
    interactiveApprovalPath: "/ui/nexus/connect",
    serverId: identity.serverId,
    serverOrigin,
    keyThumbprint,
    permissionPresets: ["readonly", "operator", "full"],
  };
}

async function auditPairing(
  db: Database,
  actor: { tenantId: string; principalId: string },
  action: string,
  resourceId: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await db.query(
    `insert into audit_log(tenant_id, principal_id, action, resource_type, resource_id, metadata)
     values ($1, $2, $3, 'nexus_pairing', $4, $5::jsonb)`,
    [actor.tenantId, actor.principalId, action, resourceId, JSON.stringify(metadata)],
  );
}

export async function createPairingRequest(
  db: Database,
  config: ServerConfig,
  input: {
    cloudIssuer: unknown;
    cloudWorkspaceId: unknown;
    serverUrl: unknown;
    product?: unknown;
    permissions: unknown;
    ttlSeconds?: unknown;
  },
  actor: { tenantId: string; principalId: string },
): Promise<{ pairing: PairingView; code: string; expiresAt: string; serverId: string }> {
  if (typeof input.cloudIssuer !== "string") {
    throw new PairingError(400, "INVALID_CLOUD_ISSUER", "cloudIssuer is required");
  }
  const cloudIssuer = validateCloudIssuer(input.cloudIssuer);
  if (typeof input.cloudWorkspaceId !== "string" || !input.cloudWorkspaceId.trim() || input.cloudWorkspaceId.length > 200) {
    throw new PairingError(400, "INVALID_WORKSPACE", "cloudWorkspaceId is required");
  }
  const cloudWorkspaceId = input.cloudWorkspaceId.trim();
  if (input.product !== undefined && input.product !== NEXUS_PRODUCT) {
    throw new PairingError(400, "INVALID_PRODUCT", "Only the nexus product can pair");
  }
  if (typeof input.serverUrl !== "string") {
    throw new PairingError(400, "INVALID_SERVER_URL", "serverUrl is required");
  }
  const serverOrigin = normalizeServerOrigin(input.serverUrl);
  if (config.publicBaseUrl) {
    const configured = normalizeServerOrigin(config.publicBaseUrl);
    if (configured !== serverOrigin) {
      throw new PairingError(
        400,
        "SERVER_URL_MISMATCH",
        "serverUrl must match the configured PUBLIC_BASE_URL origin",
      );
    }
  }
  const permissionCeiling = validatePermissionList(input.permissions);
  let ttlSeconds = PAIRING_CODE_TTL_SECONDS;
  if (input.ttlSeconds !== undefined) {
    if (typeof input.ttlSeconds !== "number" || !Number.isFinite(input.ttlSeconds)) {
      throw new PairingError(400, "INVALID_TTL", "ttlSeconds must be a number");
    }
    ttlSeconds = Math.max(1, Math.min(PAIRING_CODE_TTL_SECONDS, Math.floor(input.ttlSeconds)));
  }
  const identity = await loadServerIdentity(db, config);
  const code = `nxp_${randomBytes(32).toString("base64url")}`;
  const codeHash = sha256Hex(code);
  const pairingId = `pair_${randomUUID()}`;
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
  const inserted = await db.one<PairingRow>(
    `insert into nexus_pairings(
       id, tenant_id, server_id, cloud_issuer, cloud_workspace_id, product, server_origin,
       permission_ceiling, status, code_hash, code_expires_at, approved_by_principal_id
     ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'pending', $9, $10, $11)
     returning *`,
    [
      pairingId,
      actor.tenantId,
      identity.serverId,
      cloudIssuer,
      cloudWorkspaceId,
      NEXUS_PRODUCT,
      serverOrigin,
      JSON.stringify(permissionCeiling),
      codeHash,
      expiresAt,
      actor.principalId,
    ],
  );
  if (!inserted) throw new PairingError(500, "PAIRING_CREATE_FAILED", "Pairing request could not be stored");
  await auditPairing(db, actor, "nexus.pairing.created", pairingId, {
    cloudIssuer,
    cloudWorkspaceId,
    permissionCeiling,
    expiresAt: expiresAt.toISOString(),
  });
  return {
    pairing: pairingView(inserted),
    code,
    expiresAt: expiresAt.toISOString(),
    serverId: identity.serverId,
  };
}

async function findPendingPairingByCode(db: Database, code: string): Promise<PairingRow | null> {
  if (typeof code !== "string" || code.length < 16 || code.length > 256) return null;
  const row = await db.one<PairingRow>(
    `select * from nexus_pairings where code_hash = $1 and status = 'pending' limit 1`,
    [sha256Hex(code)],
  );
  return row ?? null;
}

function assertCodeOpen(row: PairingRow): void {
  if (row.status !== "pending" || row.code_used_at !== null) {
    throw new PairingError(409, "PAIRING_CODE_USED", "Pairing code has already been used");
  }
  const expires = asTimeMs(row.code_expires_at);
  if (expires === null || expires <= Date.now()) {
    throw new PairingError(410, "PAIRING_CODE_EXPIRED", "Pairing code has expired");
  }
}

export async function inspectPairingCode(
  db: Database,
  config: ServerConfig,
  code: unknown,
): Promise<{ serverInfo: string }> {
  if (typeof code !== "string") throw new PairingError(400, "PAIRING_CODE_REQUIRED", "A pairing code is required");
  const row = await findPendingPairingByCode(db, code);
  if (!row) throw new PairingError(404, "PAIRING_CODE_INVALID", "Pairing code is invalid");
  assertCodeOpen(row);
  const identity = await loadServerIdentity(db, config);
  if (identity.serverId !== row.server_id) {
    throw new PairingError(409, "PAIRING_SERVER_MISMATCH", "Pairing request was created for another server identity");
  }
  const expiresAt = asTimeMs(row.code_expires_at)!;
  const exp = Math.min(Math.floor(expiresAt / 1000), nowSeconds() + PAIRING_CODE_TTL_SECONDS);
  const serverInfo = await signServerJwt(
    identity,
    {
      iss: identity.serverId,
      aud: row.cloud_issuer,
      type: INFO_TYPE,
      pairingId: row.id,
      serverId: identity.serverId,
      serverOrigin: row.server_origin,
      cloudIssuer: row.cloud_issuer,
      cloudWorkspaceId: row.cloud_workspace_id,
      product: NEXUS_PRODUCT,
      permissionCeiling: parseStoredPermissions(row.permission_ceiling),
      codeExpiresAt: asIso(row.code_expires_at)!,
      serverVersion: config.serverVersion ?? process.env.npm_package_version ?? "0.0.0",
      resourceKinds: [
        "project",
        "environment",
        "agent",
        "deployment",
        "tool",
        "knowledge_base",
        "mcp_connection",
        "session",
        "run",
      ],
      iat: nowSeconds(),
      exp,
      jti: randomUUID(),
    },
    "JWT",
  );
  return { serverInfo };
}

interface CloudTokenClaims extends JWTPayload {
  type?: unknown;
  pairingId?: unknown;
  pairing?: unknown;
  serverId?: unknown;
  serverOrigin?: unknown;
  cloudIssuer?: unknown;
  cloudWorkspaceId?: unknown;
  workspace?: unknown;
  product?: unknown;
  permissionCeiling?: unknown;
  permissions?: unknown;
  cnf?: { jkt?: unknown };
  token_use?: unknown;
  grantJti?: unknown;
  subject?: unknown;
}

async function resolveCloudVerificationKey(
  db: Database,
  row: PairingRow,
  token: string,
  fetchImpl: FetchImpl,
): Promise<KeyLike> {
  let header: Record<string, unknown>;
  try {
    header = decodeProtectedHeader(token) as Record<string, unknown>;
  } catch {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud token is malformed");
  }
  if (header.alg !== "ES256") {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud token algorithm is not supported");
  }
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  let keys = parsePinnedJwks(row.cloud_jwks);
  const findKey = () => {
    if (kid) return keys.find((entry) => entry.kid === kid);
    return keys.length === 1 ? keys[0] : undefined;
  };
  let key = findKey();
  if (!key) {
    try {
      keys = await fetchCloudJwks(row.cloud_issuer, fetchImpl);
      await db.query(
        `update nexus_pairings set cloud_jwks = $1::jsonb, cloud_jwks_fetched_at = now() where id = $2`,
        [JSON.stringify(keys), row.id],
      );
      row.cloud_jwks = keys;
      key = findKey();
    } catch (error) {
      if (!key) {
        throw error instanceof PairingError
          ? error
          : new PairingError(503, "CLOUD_KEYS_UNAVAILABLE", "Could not load Cloud signing keys");
      }
    }
  }
  if (!key) {
    throw new PairingError(401, "PAIRING_KEY_UNKNOWN", "Cloud signing key is not recognised");
  }
  try {
    return (await importJWK(key, "ES256")) as KeyLike;
  } catch {
    throw new PairingError(401, "PAIRING_KEY_UNKNOWN", "Cloud signing key is invalid");
  }
}

interface VerifiedCloudToken {
  payload: CloudTokenClaims;
}

async function verifyCloudToken(
  db: Database,
  row: PairingRow,
  token: string,
  expected: {
    type: string;
    tokenUse: string;
    audience: string;
    requireWorkspace?: boolean;
  },
  fetchImpl: FetchImpl,
): Promise<VerifiedCloudToken> {
  const key = await resolveCloudVerificationKey(db, row, token, fetchImpl);
  let payload: CloudTokenClaims;
  try {
    const result = await jwtVerify(token, key, {
      algorithms: ["ES256"],
      issuer: row.cloud_issuer,
      audience: expected.audience,
      clockTolerance: 2,
    });
    payload = result.payload as CloudTokenClaims;
  } catch {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud token signature or claims are invalid");
  }
  if (payload.type !== expected.type || payload.token_use !== expected.tokenUse) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud token is not valid for this operation");
  }
  if (payload.product !== NEXUS_PRODUCT) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud token product mismatch");
  }
  const iat = typeof payload.iat === "number" ? payload.iat : null;
  const exp = typeof payload.exp === "number" ? payload.exp : null;
  const now = nowSeconds();
  if (iat === null || exp === null || iat > now + 5 || exp <= now || exp - iat > PAIRING_TOKEN_MAX_TTL_SECONDS) {
    throw new PairingError(401, "PAIRING_TOKEN_EXPIRED", "Cloud token lifetime is invalid or expired");
  }
  if (typeof payload.jti !== "string" || !payload.jti) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud token jti is missing");
  }
  const pairingClaim = typeof payload.pairing === "string" ? payload.pairing : payload.pairingId;
  if (pairingClaim !== row.id) {
    throw new PairingError(403, "PAIRING_MISMATCH", "Cloud token is bound to another pairing");
  }
  if (expected.requireWorkspace !== false) {
    if (payload.workspace !== row.cloud_workspace_id) {
      throw new PairingError(403, "WORKSPACE_MISMATCH", "Cloud token is bound to another workspace");
    }
  }
  if (typeof payload.sub !== "string" || !payload.sub || payload.sub.length > 200) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud token subject is missing");
  }
  return { payload };
}

interface DpopVerifyResult {
  jkt: string;
  jwk: JWK;
  payload: JWTPayload;
}

function proofRejects(message: string): never {
  throw new PairingError(401, "DPOP_PROOF_INVALID", message);
}

async function verifyDpopProof(input: {
  db: Database;
  proof: string | undefined;
  method: string;
  htu: string;
  accessToken: string;
  expectedJkt?: string;
}): Promise<DpopVerifyResult> {
  const proof = input.proof?.trim();
  if (!proof) proofRejects("A DPoP proof is required");
  let header: Record<string, unknown>;
  try {
    header = decodeProtectedHeader(proof) as Record<string, unknown>;
  } catch {
    proofRejects("DPoP proof is malformed");
  }
  if (header.typ !== "dpop+jwt") proofRejects("DPoP proof type is invalid");
  if (header.alg !== "ES256") proofRejects("DPoP proof algorithm is not supported");
  const jwk = validatePublicEcJwk(header.jwk);
  let publicKey: KeyLike;
  try {
    publicKey = (await importJWK(jwk, "ES256")) as KeyLike;
  } catch {
    proofRejects("DPoP public key is invalid");
  }
  let payload: JWTPayload;
  try {
    const verified = await compactVerify(proof, publicKey, { algorithms: ["ES256"] });
    payload = JSON.parse(new TextDecoder().decode(verified.payload)) as JWTPayload;
  } catch {
    proofRejects("DPoP proof signature is invalid");
  }
  const htm = typeof payload.htm === "string" ? payload.htm.toUpperCase() : "";
  if (htm !== input.method.toUpperCase()) proofRejects("DPoP proof method mismatch");
  if (payload.htu !== input.htu) proofRejects("DPoP proof URI mismatch");
  const iat = typeof payload.iat === "number" ? payload.iat : null;
  if (iat === null || Math.abs(nowSeconds() - iat) > DPOP_PROOF_MAX_AGE_SECONDS) {
    proofRejects("DPoP proof is expired or not yet valid");
  }
  const jti = typeof payload.jti === "string" ? payload.jti : "";
  if (jti.length < 8 || jti.length > 200) proofRejects("DPoP proof jti is invalid");
  const expectedAth = base64urlSha256(input.accessToken);
  if (typeof payload.ath !== "string" || payload.ath.length !== expectedAth.length) {
    proofRejects("DPoP proof access token hash is missing");
  }
  if (!timingSafeEqual(Buffer.from(payload.ath), Buffer.from(expectedAth))) {
    proofRejects("DPoP proof access token hash mismatch");
  }
  const jkt = await calculateJwkThumbprint(jwk, "sha256");
  if (input.expectedJkt) {
    const expected = Buffer.from(input.expectedJkt);
    const actual = Buffer.from(jkt);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      proofRejects("DPoP key does not match the token binding");
    }
  }
  const expiresAt = new Date((nowSeconds() + PAIRING_TOKEN_MAX_TTL_SECONDS) * 1000);
  const inserted = await input.db.one<{ jti: string }>(
    `insert into nexus_dpop_replays(jti, jkt, expires_at) values ($1, $2, $3)
     on conflict (jti) do nothing
     returning jti`,
    [jti, jkt, expiresAt],
  );
  if (!inserted) {
    throw new PairingError(401, "DPOP_REPLAY", "DPoP proof has already been used");
  }
  await input.db
    .query(`delete from nexus_dpop_replays where expires_at < now() - interval '1 minute'`)
    .catch(() => undefined);
  return { jkt, jwk, payload };
}

function requireJkt(payload: CloudTokenClaims): string {
  const jkt = payload.cnf && typeof payload.cnf === "object" ? payload.cnf.jkt : undefined;
  if (typeof jkt !== "string" || !jkt) {
    throw new PairingError(401, "DPOP_BINDING_MISSING", "Cloud token is not sender-constrained");
  }
  return jkt;
}

async function ensureTenantDefaultScope(db: Database, tenantId: string): Promise<void> {
  const existing = await db.one<{ id: string }>(
    `select id from projects where tenant_id = $1 and is_default limit 1`,
    [tenantId],
  );
  if (existing) return;
  await db.tx((client) => ensureDefaultScope(client, tenantId));
}

async function provisionPairingIdentity(
  db: Database,
  row: PairingRow,
  subject: string,
  permissions: string[],
  options: { email?: string; name?: string } = {},
): Promise<{ principalId: string; grants: string[] }> {
  const grants = intersectPermissions(permissions, parseStoredPermissions(row.permission_ceiling));
  if (grants.length === 0) {
    throw new PairingError(403, "PAIRING_NO_PERMISSIONS", "Cloud token has no permissions within the local ceiling");
  }
  const existing = await db.one<{
    cloud_subject: string;
    local_principal_id: string;
    status: "active" | "revoked";
  }>(
    `select cloud_subject, local_principal_id, status
     from nexus_pairing_identities
     where pairing_id = $1 and cloud_subject = $2`,
    [row.id, subject],
  );
  if (existing?.status === "revoked") {
    throw new PairingError(403, "PAIRING_IDENTITY_REVOKED", "This paired identity has been revoked");
  }
  const principalId =
    existing?.local_principal_id ??
    `nxp_${row.id.replace(/[^a-zA-Z0-9]/g, "").slice(-12)}_${sha256Hex(subject).slice(0, 24)}`;
  const displayName =
    (options.name && options.name.trim().slice(0, 120)) ||
    (options.email && options.email.trim().slice(0, 200)) ||
    subject.slice(0, 120);
  await db.query(
    `insert into principals(id, tenant_id, name, grants, role)
     values ($1, $2, $3, $4::jsonb, 'user')
     on conflict (id) do update
       set tenant_id = excluded.tenant_id,
           name = excluded.name,
           grants = excluded.grants,
           role = 'user'`,
    [principalId, row.tenant_id, displayName, JSON.stringify(grants)],
  );
  await db.query(
    `insert into nexus_pairing_identities(
       pairing_id, cloud_subject, local_principal_id, display_name, email, grants, status, last_seen_at
     ) values ($1, $2, $3, $4, $5, $6::jsonb, 'active', now())
     on conflict (pairing_id, cloud_subject) do update
       set local_principal_id = excluded.local_principal_id,
           display_name = excluded.display_name,
           email = excluded.email,
           grants = excluded.grants,
           last_seen_at = now()
     where nexus_pairing_identities.status = 'active'`,
    [
      row.id,
      subject,
      principalId,
      displayName,
      options.email ?? null,
      JSON.stringify(grants),
    ],
  );
  await ensureTenantDefaultScope(db, row.tenant_id);
  return { principalId, grants };
}

async function loadActivePairingRow(db: Database, pairingId: string): Promise<PairingRow> {
  const row = await db.one<PairingRow>(`select * from nexus_pairings where id = $1`, [pairingId]);
  if (!row) throw new PairingError(401, "PAIRING_INVALID", "Pairing does not exist");
  if (row.status !== "active") {
    throw new PairingError(403, "PAIRING_REVOKED", "Pairing is not active");
  }
  return row;
}

export async function completePairing(
  db: Database,
  config: ServerConfig,
  input: {
    code: unknown;
    authorization: string | undefined;
    dpop: string | undefined;
    method: string;
    path: string;
    fetchImpl?: FetchImpl;
  },
): Promise<{ receipt: string; pairingId: string }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  if (typeof input.code !== "string") {
    throw new PairingError(400, "PAIRING_CODE_REQUIRED", "A pairing code is required");
  }
  const code = input.code;
  const authorization = input.authorization?.trim() ?? "";
  if (!authorization.startsWith("DPoP ")) {
    throw new PairingError(401, "DPOP_REQUIRED", "A DPoP-bound pairing grant is required");
  }
  const grant = authorization.slice("DPoP ".length).trim();
  if (!grant) throw new PairingError(401, "DPOP_REQUIRED", "A pairing grant is required");
  const row = await findPendingPairingByCode(db, input.code);
  if (!row) {
    // Distinguish a used/expired code without leaking code hashes.
    const any = await db.one<PairingRow>(
      `select * from nexus_pairings where code_hash = $1 limit 1`,
      [sha256Hex(input.code)],
    );
    if (any && any.status !== "pending") {
      throw new PairingError(409, "PAIRING_CODE_USED", "Pairing code has already been used");
    }
    throw new PairingError(404, "PAIRING_CODE_INVALID", "Pairing code is invalid");
  }
  assertCodeOpen(row);
  const identity = await loadServerIdentity(db, config);
  if (identity.serverId !== row.server_id) {
    throw new PairingError(409, "PAIRING_SERVER_MISMATCH", "Pairing request was created for another server identity");
  }
  const fetchAndPin = async (): Promise<JWK[]> => {
    const keys = await fetchCloudJwks(row.cloud_issuer, fetchImpl);
    await db.query(
      `update nexus_pairings set cloud_jwks = $1::jsonb, cloud_jwks_fetched_at = now() where id = $2`,
      [JSON.stringify(keys), row.id],
    );
    row.cloud_jwks = keys;
    return keys;
  };
  if (parsePinnedJwks(row.cloud_jwks).length === 0) {
    await fetchAndPin();
  }
  const verified = await verifyCloudToken(
    db,
    row,
    grant,
    {
      type: GRANT_TYPE,
      tokenUse: "nexus-pairing-grant",
      audience: identity.serverId,
    },
    fetchImpl,
  );
  const grantPayload = verified.payload;
  const jkt = requireJkt(grantPayload);
  const htu = `${row.server_origin}${input.path}`;
  const proof = await verifyDpopProof({
    db,
    proof: input.dpop,
    method: input.method,
    htu,
    accessToken: grant,
    expectedJkt: jkt,
  });
  void proof;
  const permissions = validatePermissionList(grantPayload.permissions);
  const ceiling = parseStoredPermissions(row.permission_ceiling);
  if (permissions.some((entry) => !ceiling.includes(entry))) {
    throw new PairingError(403, "PERMISSION_CEILING_EXCEEDED", "Cloud pairing grant exceeds the local permission ceiling");
  }
  const email = typeof grantPayload.email === "string" ? grantPayload.email.slice(0, 200) : undefined;
  const name = typeof grantPayload.name === "string" ? grantPayload.name.slice(0, 120) : undefined;
  const consumed = await db.tx(async (client) => {
    const previous = await client.query<{ id: string }>(
      `select id from nexus_pairings
       where tenant_id = $1 and cloud_issuer = $2 and cloud_workspace_id = $3
         and status = 'active' and id <> $4
       for update`,
      [row.tenant_id, row.cloud_issuer, row.cloud_workspace_id, row.id],
    );
    for (const prior of previous.rows) {
      await client.query(
        `update nexus_pairings
         set status = 'revoked', revoked_at = coalesce(revoked_at, now()),
             revoked_reason = coalesce(revoked_reason, 'rotated')
         where id = $1`,
        [prior.id],
      );
      await client.query(
        `update nexus_pairing_identities
         set status = 'revoked', revoked_at = coalesce(revoked_at, now())
         where pairing_id = $1`,
        [prior.id],
      );
    }
    const updated = await client.query<PairingRow>(
      `update nexus_pairings
       set status = 'active', code_used_at = now(), activated_at = now()
       where id = $1 and code_hash = $2 and status = 'pending'
         and code_used_at is null and code_expires_at > now()
       returning *`,
      [row.id, sha256Hex(code)],
    );
    return updated.rows[0] ?? null;
  });
  if (!consumed) {
    throw new PairingError(409, "PAIRING_CODE_USED", "Pairing code has already been used or expired");
  }
  const subject = String(grantPayload.sub);
  await provisionPairingIdentity(db, consumed, subject, permissions, { email, name });
  const completedAt = new Date().toISOString();
  const receipt = await signServerJwt(
    identity,
    {
      iss: identity.serverId,
      aud: row.cloud_issuer,
      type: RECEIPT_TYPE,
      pairingId: row.id,
      serverId: identity.serverId,
      serverOrigin: row.server_origin,
      cloudIssuer: row.cloud_issuer,
      cloudWorkspaceId: row.cloud_workspace_id,
      product: NEXUS_PRODUCT,
      permissionCeiling: ceiling,
      permissions,
      grantJti: grantPayload.jti,
      completedAt,
      serverVersion: config.serverVersion ?? process.env.npm_package_version ?? "0.0.0",
      resourceKinds: [
        "project",
        "environment",
        "agent",
        "deployment",
        "tool",
        "knowledge_base",
        "mcp_connection",
        "session",
        "run",
      ],
      iat: nowSeconds(),
      exp: nowSeconds() + 600,
      jti: randomUUID(),
    },
    "JWT",
  );
  await auditPairing(
    db,
    { tenantId: consumed.tenant_id, principalId: `cloud:${subject}` },
    "nexus.pairing.completed",
    consumed.id,
    { cloudIssuer: row.cloud_issuer, cloudWorkspaceId: row.cloud_workspace_id, subject },
  );
  return { receipt, pairingId: consumed.id };
}

export interface InspectedCloudEnrollment {
  enrollmentId: string;
  product: "nexus";
  issuer: string;
  workspaceId: string;
  workspaceName: string;
  name: string;
  routingMode: "proxy" | "direct";
  expectedServerUrl: string | null;
  requestedPermissions: string[];
  expiresAt: string;
  approvalUrl: string;
}

async function readCloudError(
  response: Response,
  secret: string,
  fallbackCode: string,
  fallbackMessage: string,
): Promise<PairingError> {
  let payload: unknown;
  try {
    const text = await response.text();
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  const err =
    payload && typeof payload === "object"
      ? (payload as { error?: { code?: unknown; message?: unknown } }).error
      : undefined;
  const status = [400, 401, 403, 404, 409, 410, 429].includes(response.status) ? response.status : 502;
  const code =
    typeof err?.code === "string" && /^[A-Z0-9_]{2,64}$/.test(err.code) ? err.code : fallbackCode;
  const rawMessage = typeof err?.message === "string" && err.message.trim() ? err.message : fallbackMessage;
  return new PairingError(status, code, sanitizeSecretMessage(rawMessage, secret));
}

async function inspectEnrollmentWithDiscovery(input: {
  cloudIssuer: string;
  token: string;
  fetchImpl: FetchImpl;
}): Promise<{ discovery: CloudDiscoveryConfiguration; enrollment: InspectedCloudEnrollment }> {
  const discovery = await fetchCloudConfiguration(input.cloudIssuer, input.fetchImpl);
  let response: Response;
  try {
    response = await input.fetchImpl(discovery.enrollment_inspect_url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ token: input.token }),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new PairingError(503, "CLOUD_ENROLLMENT_UNAVAILABLE", "Could not reach Cloud enrollment inspect endpoint");
  }
  if (!response.ok) {
    throw await readCloudError(
      response,
      input.token,
      "CLOUD_ENROLLMENT_REJECTED",
      "Cloud enrollment inspect request failed",
    );
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment inspect response is invalid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment inspect response must be an object");
  }
  const data = raw as Record<string, unknown>;
  if (data.product !== NEXUS_PRODUCT) {
    throw new PairingError(400, "INVALID_PRODUCT", "Cloud enrollment product must be nexus");
  }
  if (typeof data.issuer !== "string" || validateCloudIssuer(data.issuer) !== discovery.issuer) {
    throw new PairingError(400, "ISSUER_MISMATCH", "Cloud enrollment issuer does not match discovery issuer");
  }
  if (typeof data.enrollmentId !== "string" || !data.enrollmentId.trim() || data.enrollmentId.length > 200) {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment response is missing enrollmentId");
  }
  if (typeof data.workspaceId !== "string" || !data.workspaceId.trim() || data.workspaceId.length > 200) {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment response is missing workspaceId");
  }
  if (typeof data.workspaceName !== "string") {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment response is missing workspaceName");
  }
  if (typeof data.name !== "string") {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment response is missing name");
  }
  if (data.routingMode !== "proxy" && data.routingMode !== "direct") {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment routingMode is invalid");
  }
  let expectedServerUrl: string | null = null;
  if (data.expectedServerUrl !== null && data.expectedServerUrl !== undefined) {
    if (typeof data.expectedServerUrl !== "string") {
      throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment expectedServerUrl is invalid");
    }
    expectedServerUrl = normalizeServerOrigin(data.expectedServerUrl);
  }
  const requestedPermissions = validatePermissionList(data.requestedPermissions);
  if (typeof data.expiresAt !== "string" || !Number.isFinite(Date.parse(data.expiresAt))) {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment expiresAt is invalid");
  }
  if (Date.parse(data.expiresAt) <= Date.now()) {
    throw new PairingError(410, "ENROLLMENT_EXPIRED", "Enrollment token has expired");
  }
  const approvalUrl = validateHttpsOrLoopbackUrl(
    data.approvalUrl,
    "CLOUD_ENROLLMENT_INVALID",
    "approvalUrl",
  ).toString();
  return {
    discovery,
    enrollment: {
      enrollmentId: data.enrollmentId.trim(),
      product: NEXUS_PRODUCT,
      issuer: discovery.issuer,
      workspaceId: data.workspaceId.trim(),
      workspaceName: data.workspaceName,
      name: data.name,
      routingMode: data.routingMode,
      expectedServerUrl,
      requestedPermissions,
      expiresAt: new Date(data.expiresAt).toISOString(),
      approvalUrl,
    },
  };
}

export async function inspectCloudEnrollment(input: {
  cloudIssuer: string;
  token: string;
  fetchImpl?: FetchImpl;
}): Promise<InspectedCloudEnrollment> {
  const token = validateEnrollmentToken(input.token);
  const { enrollment } = await inspectEnrollmentWithDiscovery({
    cloudIssuer: input.cloudIssuer,
    token,
    fetchImpl: input.fetchImpl ?? fetch,
  });
  return enrollment;
}

export interface EnrollWithCloudInput {
  cloudIssuer: unknown;
  token: unknown;
  inspectOnly?: unknown;
  serverOrigin?: unknown;
  preset?: unknown;
  permissions?: unknown;
}

export interface EnrollmentInspectResult extends InspectedCloudEnrollment {
  status: "inspected";
  serverId: string;
  serverOrigin: string | null;
  keyThumbprint: string;
}

export interface EnrollmentClaimResult {
  enrollmentId: string;
  status: "awaiting_confirmation";
  pairingId: string;
  serverId: string;
  serverOrigin: string;
  cloudIssuer: string;
  workspaceId: string;
  workspaceName: string;
  name: string;
  approvedPermissions: string[];
  approvalUrl: string;
  expiresAt: string;
  reused: boolean;
}

function resolveApprovedPermissions(
  requestedPermissions: readonly string[],
  input: { preset?: unknown; permissions?: unknown },
): string[] {
  if (input.preset !== undefined && input.preset !== null && input.permissions !== undefined && input.permissions !== null) {
    throw new PairingError(400, "INVALID_PERMISSIONS", "Specify either preset or permissions, not both");
  }
  let selected: string[];
  if (input.permissions !== undefined && input.permissions !== null) {
    selected = validatePermissionList(input.permissions);
  } else if (input.preset !== undefined && input.preset !== null) {
    if (
      typeof input.preset !== "string" ||
      !Object.prototype.hasOwnProperty.call(PAIRING_PERMISSION_PRESETS, input.preset)
    ) {
      throw new PairingError(
        400,
        "INVALID_PRESET",
        `Preset must be one of: ${Object.keys(PAIRING_PERMISSION_PRESETS).join(", ")}`,
      );
    }
    selected = [...PAIRING_PERMISSION_PRESETS[input.preset as keyof typeof PAIRING_PERMISSION_PRESETS]];
  } else {
    selected = [...requestedPermissions];
  }
  const approved = intersectPermissions(selected, requestedPermissions);
  if (approved.length === 0) {
    throw new PairingError(
      400,
      "INVALID_PERMISSIONS",
      "Approved permissions have no overlap with requested enrollment permissions",
    );
  }
  return approved;
}

function isTerminalClaimStatus(statusCode: number): boolean {
  return statusCode === 400 || statusCode === 401 || statusCode === 403 || statusCode === 404 || statusCode === 409 || statusCode === 410;
}

export async function enrollWithCloud(
  db: Database,
  config: ServerConfig,
  auth: { tenantId: string; principalId: string },
  input: EnrollWithCloudInput,
  deps: { fetchImpl?: FetchImpl } = {},
): Promise<EnrollmentInspectResult | EnrollmentClaimResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  if (typeof input.cloudIssuer !== "string") {
    throw new PairingError(400, "INVALID_CLOUD_ISSUER", "cloudIssuer is required");
  }
  const normalizedIssuer = validateCloudIssuer(input.cloudIssuer);
  const token = validateEnrollmentToken(input.token);
  const tokenHash = sha256Hex(token);
  const { discovery, enrollment } = await inspectEnrollmentWithDiscovery({
    cloudIssuer: normalizedIssuer,
    token,
    fetchImpl,
  });
  const identity = await loadServerIdentity(db, config);
  const keyThumbprint = await calculateJwkThumbprint(encodeJwkForHeader(identity.publicJwk), "sha256");

  const hasExplicitServerOrigin =
    input.serverOrigin !== undefined && input.serverOrigin !== null && input.serverOrigin !== "";
  if (hasExplicitServerOrigin && typeof input.serverOrigin !== "string") {
    throw new PairingError(400, "INVALID_SERVER_URL", "serverOrigin must be a valid URL");
  }
  const rawServerOrigin = hasExplicitServerOrigin ? (input.serverOrigin as string) : config.publicBaseUrl;

  if (input.inspectOnly === true) {
    const resolvedInspectOrigin = rawServerOrigin ? normalizeServerOrigin(rawServerOrigin) : null;
    return {
      ...enrollment,
      status: "inspected",
      serverId: identity.serverId,
      serverOrigin: resolvedInspectOrigin,
      keyThumbprint,
    };
  }

  if (!rawServerOrigin) {
    throw new PairingError(
      400,
      "SERVER_URL_REQUIRED",
      "A server URL is required (provide serverOrigin or configure PUBLIC_BASE_URL)",
    );
  }
  const serverOrigin = normalizeServerOrigin(rawServerOrigin);
  if (config.publicBaseUrl) {
    const configured = normalizeServerOrigin(config.publicBaseUrl);
    if (configured !== serverOrigin) {
      throw new PairingError(
        400,
        "SERVER_URL_MISMATCH",
        "serverOrigin must match the configured PUBLIC_BASE_URL origin",
      );
    }
  }
  if (enrollment.expectedServerUrl !== null && enrollment.expectedServerUrl !== serverOrigin) {
    throw new PairingError(
      400,
      "SERVER_URL_MISMATCH",
      "serverOrigin must match the Cloud enrollment expectedServerUrl",
    );
  }

  const approvedPermissions = resolveApprovedPermissions(enrollment.requestedPermissions, input);
  const cloudJwks = await fetchCloudJwksFromUri(discovery.jwks_uri, fetchImpl);

  const existingBeforeInsert = await db.one<PairingRow>(
    `select * from nexus_pairings where enrollment_id = $1`,
    [enrollment.enrollmentId],
  );
  let row: PairingRow;
  let createdNewRow = false;

  const assertReusablePending = (candidate: PairingRow): void => {
    if (candidate.status === "active") {
      throw new PairingError(409, "ENROLLMENT_ALREADY_ACTIVE", "This enrollment is already active");
    }
    if (candidate.status === "revoked") {
      throw new PairingError(409, "ENROLLMENT_REVOKED", "This enrollment has been revoked");
    }
    if (
      candidate.tenant_id !== auth.tenantId ||
      candidate.cloud_issuer !== discovery.issuer ||
      candidate.cloud_workspace_id !== enrollment.workspaceId ||
      candidate.server_id !== identity.serverId ||
      candidate.server_origin !== serverOrigin ||
      candidate.product !== NEXUS_PRODUCT
    ) {
      throw new PairingError(409, "ENROLLMENT_MISMATCH", "Existing enrollment row does not match this request");
    }
    if (candidate.enrollment_token_hash !== tokenHash) {
      throw new PairingError(409, "ENROLLMENT_TOKEN_MISMATCH", "Enrollment token does not match the pending enrollment");
    }
  };

  if (existingBeforeInsert) {
    assertReusablePending(existingBeforeInsert);
    const updated = await db.one<PairingRow>(
      `update nexus_pairings
       set permission_ceiling = $2::jsonb,
           code_expires_at = $3,
           cloud_jwks = $4::jsonb,
           cloud_jwks_fetched_at = now()
       where id = $1 and status = 'pending'
       returning *`,
      [
        existingBeforeInsert.id,
        JSON.stringify(approvedPermissions),
        new Date(enrollment.expiresAt),
        JSON.stringify(cloudJwks),
      ],
    );
    if (!updated) {
      throw new PairingError(409, "ENROLLMENT_CONFLICT", "Enrollment state changed during claim");
    }
    row = updated;
  } else {
    const pairingId = `pair_${randomUUID()}`;
    const inserted = await db.one<PairingRow>(
      `insert into nexus_pairings(
         id, tenant_id, server_id, cloud_issuer, cloud_workspace_id, product, server_origin,
         permission_ceiling, status, code_hash, code_expires_at, cloud_jwks, cloud_jwks_fetched_at,
         approved_by_principal_id, enrollment_id, enrollment_token_hash
       ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'pending', null, $9, $10::jsonb, now(), $11, $12, $13)
       on conflict (enrollment_id) where enrollment_id is not null do nothing
       returning *`,
      [
        pairingId,
        auth.tenantId,
        identity.serverId,
        discovery.issuer,
        enrollment.workspaceId,
        NEXUS_PRODUCT,
        serverOrigin,
        JSON.stringify(approvedPermissions),
        new Date(enrollment.expiresAt),
        JSON.stringify(cloudJwks),
        auth.principalId,
        enrollment.enrollmentId,
        tokenHash,
      ],
    );
    if (inserted) {
      row = inserted;
      createdNewRow = true;
    } else {
      const raced = await db.one<PairingRow>(
        `select * from nexus_pairings where enrollment_id = $1`,
        [enrollment.enrollmentId],
      );
      if (!raced) {
        throw new PairingError(409, "ENROLLMENT_CONFLICT", "Enrollment row could not be created or loaded");
      }
      assertReusablePending(raced);
      row = raced;
    }
  }

  const iat = nowSeconds();
  const serverVersion = config.serverVersion ?? process.env.npm_package_version ?? "0.0.0";
  const claimJwt = await signServerJwt(
    identity,
    {
      type: ENROLLMENT_CLAIM_TYPE,
      product: NEXUS_PRODUCT,
      iss: identity.serverId,
      sub: enrollment.enrollmentId,
      aud: discovery.issuer,
      server_id: identity.serverId,
      server_origin: serverOrigin,
      key_thumbprint: keyThumbprint,
      pairing_id: row.id,
      approved_permissions: approvedPermissions,
      server_version: serverVersion,
      capabilities: {
        protocolVersion: ENROLLMENT_PROTOCOL_VERSION,
        modes: ["enrollment", "code"],
      },
      iat,
      exp: iat + ENROLLMENT_TOKEN_TTL_SECONDS,
      jti: randomUUID(),
    },
    ENROLLMENT_CLAIM_JWT_TYP,
  );

  const cleanupCreatedPending = async (): Promise<void> => {
    if (!createdNewRow) return;
    await db
      .query(`delete from nexus_pairings where id = $1 and status = 'pending'`, [row.id])
      .catch(() => undefined);
  };

  let response: Response;
  try {
    response = await fetchImpl(discovery.enrollment_claim_url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ token, claimJwt }),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new PairingError(503, "CLOUD_ENROLLMENT_UNAVAILABLE", "Could not reach Cloud enrollment claim endpoint");
  }
  if (!response.ok) {
    const error = await readCloudError(
      response,
      token,
      "CLOUD_ENROLLMENT_CLAIM_REJECTED",
      "Cloud enrollment claim request failed",
    );
    if (isTerminalClaimStatus(error.statusCode)) {
      await cleanupCreatedPending();
    }
    throw error;
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment claim response is invalid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment claim response must be an object");
  }
  const data = raw as Record<string, unknown>;
  if (data.product !== undefined && data.product !== NEXUS_PRODUCT) {
    await cleanupCreatedPending();
    throw new PairingError(400, "INVALID_PRODUCT", "Cloud enrollment claim product must be nexus");
  }
  if (data.enrollmentId !== enrollment.enrollmentId) {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment claim enrollmentId mismatch");
  }
  if (data.status !== "awaiting_confirmation") {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment claim status is invalid");
  }
  if (data.pairingId !== row.id) {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment claim pairingId mismatch");
  }
  const approvalUrl = validateHttpsOrLoopbackUrl(
    data.approvalUrl,
    "CLOUD_ENROLLMENT_INVALID",
    "approvalUrl",
  ).toString();
  if (typeof data.expiresAt !== "string" || !Number.isFinite(Date.parse(data.expiresAt))) {
    throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment claim expiresAt is invalid");
  }
  const expiresAt = new Date(data.expiresAt).toISOString();

  await auditPairing(db, auth, "nexus.enrollment.claimed", row.id, {
    enrollmentId: enrollment.enrollmentId,
    cloudIssuer: discovery.issuer,
    cloudWorkspaceId: enrollment.workspaceId,
    approvedPermissions,
    expiresAt,
    reused: !createdNewRow,
  });

  return {
    enrollmentId: enrollment.enrollmentId,
    status: "awaiting_confirmation",
    pairingId: row.id,
    serverId: identity.serverId,
    serverOrigin,
    cloudIssuer: discovery.issuer,
    workspaceId: enrollment.workspaceId,
    workspaceName: enrollment.workspaceName,
    name: enrollment.name,
    approvedPermissions,
    approvalUrl,
    expiresAt,
    reused: !createdNewRow,
  };
}

export async function activateEnrollmentPairing(
  db: Database,
  config: ServerConfig,
  input: {
    enrollmentId: unknown;
    pairingId: unknown;
    authorization: string | undefined;
    dpop: string | undefined;
    method: string;
    path: string;
    fetchImpl?: FetchImpl;
  },
): Promise<{
  receipt: string;
  pairing: {
    id: string;
    serverId: string;
    serverOrigin: string;
    permissions: string[];
    permissionCeiling: string[];
    status: "active";
  };
}> {
  const fetchImpl = input.fetchImpl ?? fetch;
  if (typeof input.enrollmentId !== "string" || !input.enrollmentId.trim()) {
    throw new PairingError(400, "INVALID_ENROLLMENT", "enrollmentId is required");
  }
  if (typeof input.pairingId !== "string" || !input.pairingId.trim()) {
    throw new PairingError(400, "INVALID_ENROLLMENT", "pairingId is required");
  }
  const enrollmentId = input.enrollmentId.trim();
  const pairingId = input.pairingId.trim();

  const authorization = input.authorization?.trim() ?? "";
  if (!authorization.startsWith("DPoP ")) {
    throw new PairingError(401, "DPOP_REQUIRED", "A DPoP-bound pairing grant is required");
  }
  const grant = authorization.slice("DPoP ".length).trim();
  if (!grant) {
    throw new PairingError(401, "DPOP_REQUIRED", "A pairing grant is required");
  }

  const row = await db.one<PairingRow>(
    `select * from nexus_pairings where id = $1 and enrollment_id = $2`,
    [pairingId, enrollmentId],
  );
  if (!row) {
    throw new PairingError(404, "ENROLLMENT_NOT_FOUND", "Enrollment pairing was not found");
  }
  if (row.product !== NEXUS_PRODUCT) {
    throw new PairingError(403, "INVALID_PRODUCT", "Enrollment pairing product must be nexus");
  }
  if (row.status === "revoked") {
    throw new PairingError(403, "PAIRING_REVOKED", "Enrollment pairing has been revoked");
  }

  const identity = await loadServerIdentity(db, config);
  if (identity.serverId !== row.server_id) {
    throw new PairingError(409, "PAIRING_SERVER_MISMATCH", "Enrollment pairing belongs to another server identity");
  }

  const key = await resolveCloudVerificationKey(db, row, grant, fetchImpl);
  let payload: CloudTokenClaims;
  try {
    const result = await jwtVerify(grant, key, {
      algorithms: ["ES256"],
      issuer: row.cloud_issuer,
      audience: row.server_origin,
      clockTolerance: 2,
    });
    payload = result.payload as CloudTokenClaims;
  } catch {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud pairing grant signature or claims are invalid");
  }
  if (payload.type !== GRANT_TYPE) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud pairing grant type is invalid");
  }
  if (payload.product !== NEXUS_PRODUCT) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud pairing grant product mismatch");
  }
  const iat = typeof payload.iat === "number" ? payload.iat : null;
  const exp = typeof payload.exp === "number" ? payload.exp : null;
  const now = nowSeconds();
  if (iat === null || exp === null || iat > now + 5 || exp <= now || exp - iat > PAIRING_GRANT_TTL_SECONDS) {
    throw new PairingError(401, "PAIRING_TOKEN_EXPIRED", "Cloud pairing grant lifetime is invalid or expired");
  }
  if (typeof payload.jti !== "string" || !payload.jti) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud pairing grant jti is missing");
  }
  if (payload.sub !== identity.serverId) {
    throw new PairingError(403, "PAIRING_SERVER_MISMATCH", "Cloud pairing grant subject does not match serverId");
  }
  if (payload.workspace_id !== row.cloud_workspace_id) {
    throw new PairingError(403, "WORKSPACE_MISMATCH", "Cloud pairing grant is bound to another workspace");
  }
  if (payload.pairing_id !== row.id) {
    throw new PairingError(403, "PAIRING_MISMATCH", "Cloud pairing grant is bound to another pairing");
  }
  if (payload.enrollment_id !== enrollmentId) {
    throw new PairingError(403, "ENROLLMENT_MISMATCH", "Cloud pairing grant is bound to another enrollment");
  }

  const jkt = requireJkt(payload);
  await verifyDpopProof({
    db,
    proof: input.dpop,
    method: input.method,
    htu: `${row.server_origin}${input.path}`,
    accessToken: grant,
    expectedJkt: jkt,
  });

  const permissions = validatePermissionList(payload.permissions);
  const ceiling = parseStoredPermissions(row.permission_ceiling);
  if (permissions.some((entry) => !ceiling.includes(entry))) {
    throw new PairingError(403, "PERMISSION_CEILING_EXCEEDED", "Cloud pairing grant exceeds the local permission ceiling");
  }

  let activeRow: PairingRow = row;
  let activatedNow = false;
  if (row.status === "pending") {
    const result = await db.tx(async (client) => {
      const previous = await client.query<{ id: string }>(
        `select id from nexus_pairings
         where tenant_id = $1 and cloud_issuer = $2 and cloud_workspace_id = $3
           and status = 'active' and id <> $4
         for update`,
        [row.tenant_id, row.cloud_issuer, row.cloud_workspace_id, row.id],
      );
      for (const prior of previous.rows) {
        await client.query(
          `update nexus_pairings
           set status = 'revoked', revoked_at = coalesce(revoked_at, now()),
               revoked_reason = coalesce(revoked_reason, 'rotated')
           where id = $1`,
          [prior.id],
        );
        await client.query(
          `update nexus_pairing_identities
           set status = 'revoked', revoked_at = coalesce(revoked_at, now())
           where pairing_id = $1`,
          [prior.id],
        );
      }
      const updated = await client.query<PairingRow>(
        `update nexus_pairings
         set status = 'active', activated_at = coalesce(activated_at, now())
         where id = $1 and enrollment_id = $2 and status = 'pending'
         returning *`,
        [row.id, enrollmentId],
      );
      return updated.rows[0] ?? null;
    });
    if (result) {
      activeRow = result;
      activatedNow = true;
    } else {
      const reloaded = await db.one<PairingRow>(
        `select * from nexus_pairings where id = $1 and enrollment_id = $2`,
        [pairingId, enrollmentId],
      );
      if (
        !reloaded ||
        reloaded.status !== "active" ||
        reloaded.cloud_issuer !== row.cloud_issuer ||
        reloaded.cloud_workspace_id !== row.cloud_workspace_id
      ) {
        throw new PairingError(409, "ENROLLMENT_CONFLICT", "Enrollment pairing could not be activated");
      }
      activeRow = reloaded;
    }
  }

  await ensureTenantDefaultScope(db, activeRow.tenant_id);
  const completedAt = asIso(activeRow.activated_at) ?? new Date().toISOString();
  const receipt = await signServerJwt(
    identity,
    {
      iss: identity.serverId,
      aud: activeRow.cloud_issuer,
      type: RECEIPT_TYPE,
      product: NEXUS_PRODUCT,
      enrollment_id: enrollmentId,
      pairing_id: activeRow.id,
      workspace_id: activeRow.cloud_workspace_id,
      server_id: identity.serverId,
      server_origin: activeRow.server_origin,
      cloud_issuer: activeRow.cloud_issuer,
      permission_ceiling: ceiling,
      grant_jti: payload.jti,
      pairingId: activeRow.id,
      serverId: identity.serverId,
      serverOrigin: activeRow.server_origin,
      cloudIssuer: activeRow.cloud_issuer,
      cloudWorkspaceId: activeRow.cloud_workspace_id,
      permissionCeiling: ceiling,
      permissions,
      grantJti: payload.jti,
      completedAt,
      serverVersion: config.serverVersion ?? process.env.npm_package_version ?? "0.0.0",
      resourceKinds: [
        "project",
        "environment",
        "agent",
        "deployment",
        "tool",
        "knowledge_base",
        "mcp_connection",
        "session",
        "run",
      ],
      iat: nowSeconds(),
      exp: nowSeconds() + 600,
      jti: randomUUID(),
    },
    "JWT",
  );

  if (activatedNow) {
    await auditPairing(
      db,
      { tenantId: activeRow.tenant_id, principalId: `cloud:${String(payload.sub)}` },
      "nexus.enrollment.activated",
      activeRow.id,
      {
        enrollmentId,
        cloudIssuer: activeRow.cloud_issuer,
        cloudWorkspaceId: activeRow.cloud_workspace_id,
        permissions,
      },
    );
  }

  return {
    receipt,
    pairing: {
      id: activeRow.id,
      serverId: identity.serverId,
      serverOrigin: activeRow.server_origin,
      permissions,
      permissionCeiling: ceiling,
      status: "active",
    },
  };
}

export async function runStartupEnrollment(
  db: Database,
  config: ServerConfig,
  deps: { fetchImpl?: FetchImpl } = {},
): Promise<
  | { status: "skipped"; reason: "not_configured" }
  | { status: "skipped"; reason: "already_enrolled"; pairingId: string; enrollmentId: string | null; pairingStatus: "pending" | "active" }
  | { status: "claimed"; result: EnrollmentClaimResult }
> {
  const enrollment = config.enrollment;
  if (!enrollment?.token || !enrollment?.issuer) {
    return { status: "skipped", reason: "not_configured" };
  }
  const tokenHash = sha256Hex(enrollment.token.trim());
  const existing = await db.one<{ id: string; enrollment_id: string | null; status: "pending" | "active" }>(
    `select id, enrollment_id, status
     from nexus_pairings
     where enrollment_token_hash = $1 and status in ('pending', 'active')
     limit 1`,
    [tokenHash],
  );
  if (existing) {
    return {
      status: "skipped",
      reason: "already_enrolled",
      pairingId: existing.id,
      enrollmentId: existing.enrollment_id,
      pairingStatus: existing.status,
    };
  }
  const result = (await enrollWithCloud(
    db,
    config,
    { tenantId: config.tenantId, principalId: config.principalId },
    {
      cloudIssuer: enrollment.issuer,
      token: enrollment.token,
      ...(enrollment.preset ? { preset: enrollment.preset } : {}),
      ...(enrollment.permissions ? { permissions: enrollment.permissions } : {}),
    },
    deps,
  )) as EnrollmentClaimResult;
  return { status: "claimed", result };
}

export async function listPairings(db: Database, tenantId: string): Promise<PairingView[]> {
  const rows = await db.query<PairingRow>(
    `select * from nexus_pairings where tenant_id = $1 order by created_at desc`,
    [tenantId],
  );
  return rows.map(pairingView);
}

export async function revokePairingByAdmin(
  db: Database,
  pairingId: string,
  actor: { tenantId: string; principalId: string },
  reason = "revoked_by_admin",
): Promise<{ ok: true; pairingId: string }> {
  const row = await db.one<PairingRow>(
    `select * from nexus_pairings where id = $1 and tenant_id = $2`,
    [pairingId, actor.tenantId],
  );
  if (!row) throw new PairingError(404, "PAIRING_NOT_FOUND", "Pairing was not found");
  await db.query(
    `update nexus_pairings
     set status = 'revoked', revoked_at = coalesce(revoked_at, now()), revoked_reason = coalesce(revoked_reason, $2)
     where id = $1`,
    [pairingId, reason.slice(0, 120)],
  );
  await db.query(
    `update nexus_pairing_identities
     set status = 'revoked', revoked_at = coalesce(revoked_at, now())
     where pairing_id = $1`,
    [pairingId],
  );
  await auditPairing(db, actor, "nexus.pairing.revoked", pairingId, { reason: reason.slice(0, 120) });
  return { ok: true, pairingId };
}

export async function revokePairingWithCloudGrant(
  db: Database,
  config: ServerConfig,
  input: {
    authorization: string | undefined;
    dpop: string | undefined;
    method: string;
    path: string;
    fetchImpl?: FetchImpl;
  },
): Promise<{ ok: true; pairingId: string }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const authorization = input.authorization?.trim() ?? "";
  if (!authorization.startsWith("DPoP ")) {
    throw new PairingError(401, "DPOP_REQUIRED", "A DPoP-bound Cloud revocation token is required");
  }
  const token = authorization.slice("DPoP ".length).trim();
  if (!token) throw new PairingError(401, "DPOP_REQUIRED", "A Cloud revocation token is required");
  let unverified: JWTPayload;
  try {
    unverified = decodeJwt(token);
  } catch {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud revocation token is malformed");
  }
  const pairingClaim = typeof unverified.pairing === "string" ? unverified.pairing : undefined;
  if (!pairingClaim) throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Cloud revocation token has no pairing");
  const row = await loadActivePairingRow(db, pairingClaim);
  const identity = await loadServerIdentity(db, config);
  if (row.server_id !== identity.serverId) {
    throw new PairingError(403, "PAIRING_MISMATCH", "Cloud revocation token is bound to another server");
  }
  const verified = await verifyCloudToken(
    db,
    row,
    token,
    {
      type: REVOKE_TYPE,
      tokenUse: "nexus-pairing-revoke",
      audience: identity.serverId,
    },
    fetchImpl,
  );
  const jkt = requireJkt(verified.payload);
  await verifyDpopProof({
    db,
    proof: input.dpop,
    method: input.method,
    htu: `${row.server_origin}${input.path}`,
    accessToken: token,
    expectedJkt: jkt,
  });
  await db.query(
    `update nexus_pairings
     set status = 'revoked', revoked_at = coalesce(revoked_at, now()), revoked_reason = coalesce(revoked_reason, 'cloud_disconnect')
     where id = $1`,
    [row.id],
  );
  await db.query(
    `update nexus_pairing_identities
     set status = 'revoked', revoked_at = coalesce(revoked_at, now())
     where pairing_id = $1`,
    [row.id],
  );
  await auditPairing(
    db,
    { tenantId: row.tenant_id, principalId: `cloud:${String(verified.payload.sub ?? "unknown")}` },
    "nexus.pairing.revoked",
    row.id,
    { reason: "cloud_disconnect" },
  );
  return { ok: true, pairingId: row.id };
}

export async function rotateServerIdentityKey(
  db: Database,
  config: ServerConfig,
  actor: { tenantId: string; principalId: string },
): Promise<{ kid: string; serverId: string }> {
  const rotated = await rotateServerIdentityKeyInternal(db, config);
  await auditPairing(db, actor, "nexus.server_key.rotated", rotated.serverId, { kid: rotated.kid });
  return rotated;
}

export function pairedTokenFromHeader(authorization: string | undefined): string | null {
  const value = authorization?.trim();
  if (!value?.startsWith("DPoP ")) return null;
  const token = value.slice("DPoP ".length).trim();
  return token || null;
}

async function verifyPairedAccessToken(
  db: Database,
  config: ServerConfig,
  input: {
    token: string;
    dpop: string | undefined;
    method: string;
    path: string;
    fetchImpl?: FetchImpl;
  },
): Promise<AuthContext> {
  const fetchImpl = input.fetchImpl ?? fetch;
  let unverified: JWTPayload;
  try {
    unverified = decodeJwt(input.token);
  } catch {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Paired access token is malformed");
  }
  const pairingClaim = typeof unverified.pairing === "string" ? unverified.pairing : undefined;
  if (!pairingClaim) throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Paired access token has no pairing");
  const row = await loadActivePairingRow(db, pairingClaim);
  const identity = await loadServerIdentity(db, config);
  if (row.server_id !== identity.serverId) {
    throw new PairingError(403, "AUDIENCE_MISMATCH", "Paired access token is bound to another server");
  }
  const verified = await verifyCloudToken(
    db,
    row,
    input.token,
    {
      type: ACCESS_TYPE,
      tokenUse: "nexus-delegated-access",
      audience: identity.serverId,
    },
    fetchImpl,
  );
  const payload = verified.payload;
  const jkt = requireJkt(payload);
  await verifyDpopProof({
    db,
    proof: input.dpop,
    method: input.method,
    htu: `${row.server_origin}${input.path}`,
    accessToken: input.token,
    expectedJkt: jkt,
  });
  const permissions = validatePermissionList(payload.permissions);
  const ceiling = parseStoredPermissions(row.permission_ceiling);
  if (permissions.some((entry) => !ceiling.includes(entry))) {
    throw new PairingError(403, "PERMISSION_CEILING_EXCEEDED", "Paired access token exceeds the local permission ceiling");
  }
  const subject = String(payload.sub);
  const email = typeof payload.email === "string" ? payload.email.slice(0, 200) : undefined;
  const name = typeof payload.name === "string" ? payload.name.slice(0, 120) : undefined;
  const provisioned = await provisionPairingIdentity(db, row, subject, permissions, { email, name });
  return {
    tenantId: row.tenant_id,
    principalId: provisioned.principalId,
    grants: provisioned.grants,
    role: "user",
    keyLabel: `nexus:${row.id}`,
    restrictedProjectId: null,
    scopedGrants: true,
    paired: {
      pairingId: row.id,
      cloudIssuer: row.cloud_issuer,
      cloudSubject: subject,
      cloudWorkspaceId: row.cloud_workspace_id,
      product: NEXUS_PRODUCT,
      dpopJkt: jkt,
      tokenJti: String(payload.jti),
      tokenExpiresAt: new Date(Number(payload.exp) * 1000).toISOString(),
      permissions: provisioned.grants,
      serverId: identity.serverId,
    },
  };
}

/**
 * Authenticate a paired Cloud request when the Authorization header uses the
 * DPoP scheme. Existing standalone Bearer API keys, login keys and embedded
 * browser sessions are untouched and continue through `authenticate()`.
 * Returns null when the request is not using DPoP.
 */
export async function authenticatePairedRequest(
  db: Database,
  config: ServerConfig,
  input: {
    authorization: string | undefined;
    dpop: string | undefined;
    method: string;
    path: string;
    fetchImpl?: FetchImpl;
  },
): Promise<AuthContext | null> {
  const token = pairedTokenFromHeader(input.authorization);
  if (!token) {
    if (input.authorization?.trim().startsWith("DPoP")) {
      throw new PairingError(401, "PAIRED_TOKEN_MISSING", "A paired access token is required");
    }
    return null;
  }
  return verifyPairedAccessToken(db, config, { ...input, token });
}

export async function pairedReauthorize(db: Database, auth: AuthContext): Promise<boolean> {
  if (!auth.paired) return true;
  const expires = new Date(auth.paired.tokenExpiresAt).getTime();
  if (!Number.isFinite(expires) || expires <= Date.now()) return false;
  const row = await db.one<{ status: string }>(
    `select status from nexus_pairings where id = $1`,
    [auth.paired.pairingId],
  );
  if (!row || row.status !== "active") return false;
  const identity = await db.one<{ status: string }>(
    `select status from nexus_pairing_identities where pairing_id = $1 and cloud_subject = $2`,
    [auth.paired.pairingId, auth.paired.cloudSubject],
  );
  return identity?.status === "active";
}

export async function createNexusEntitlementAssertion(
  db: Pick<Database, "query" | "one">,
  config: Pick<ServerConfig, "secretsKey" | "ui">,
  input: { tenantId: string; endpointOrigin?: string },
): Promise<{ assertion: string; workspaceId: string; pairingId: string }> {
  const rows = await db.query<PairingRow>(
    `select * from nexus_pairings
      where tenant_id = $1 and status = 'active'
      order by coalesce(activated_at, created_at) desc, created_at desc`,
    [input.tenantId],
  );
  if (rows.length === 0) {
    throw new PairingError(
      409,
      "PAIRING_REQUIRED",
      "An active Nexus Cloud pairing is required for managed entitlements",
    );
  }
  const expected = input.endpointOrigin?.replace(/\/+$/, "");
  const row = expected
    ? rows.find(
        (entry) => entry.cloud_issuer.replace(/\/+$/, "") === expected,
      )
    : rows[0];
  if (!row) {
    throw new PairingError(
      409,
      "PAIRING_REQUIRED",
      "No active Nexus Cloud pairing matches the configured entitlement origin",
    );
  }
  const identity = await loadServerIdentity(db, config);
  if (identity.serverId !== row.server_id) {
    throw new PairingError(
      409,
      "PAIRING_SERVER_MISMATCH",
      "Active pairing belongs to another Agent Server identity",
    );
  }
  const iat = nowSeconds();
  const assertion = await signServerJwt(
    identity,
    {
      iss: identity.serverId,
      aud: row.cloud_issuer,
      type: "nexus-entitlement-request",
      pairingId: row.id,
      serverId: identity.serverId,
      cloudIssuer: row.cloud_issuer,
      cloudWorkspaceId: row.cloud_workspace_id,
      product: NEXUS_PRODUCT,
      iat,
      exp: iat + 60,
      jti: randomUUID(),
    },
    "JWT",
  );
  return {
    assertion,
    workspaceId: row.cloud_workspace_id,
    pairingId: row.id,
  };
}

export {
  signServerJwt as signNexusServerAssertion,
  verifyServerJwt as verifyNexusServerAssertion,
  signServerJwt,
  verifyServerJwt,
  fetchCloudJwks as fetchNexusCloudJwks,
  verifyDpopProof as verifyNexusDpopProof,
  INFO_TYPE as NEXUS_PAIRING_INFO_TYPE,
  RECEIPT_TYPE as NEXUS_PAIRING_RECEIPT_TYPE,
  GRANT_TYPE as NEXUS_PAIRING_GRANT_TYPE,
  ACCESS_TYPE as NEXUS_DELEGATED_ACCESS_TYPE,
  REVOKE_TYPE as NEXUS_PAIRING_REVOKE_TYPE,
};

function pairedPermissionCandidates(method: string, pathname: string): readonly string[] | null {
  const read = method === "GET" || method === "HEAD" || method === "OPTIONS";
  // Delegation is opt-in. Unknown route families never inherit a generic read/write grant.
  if (read && (pathname === "/v1/auth/me" || pathname === "/v1/capabilities")) return null;
  if (read && /^\/ui\/(activity\/stream|run-events\/stream|run-timelines\/|evaluations\/runs\/)/.test(pathname)) {
    return ["runs:read"];
  }
  if (!pathname.startsWith("/v1/")) return [];
  const resource = pathname.split("/")[2];
  switch (resource) {
    case "models":
      return read ? ["agents:read", "agents:author", "providers:manage"] : [];
    case "provider-connections":
      if (read && /^\/v1\/provider-connections(?:\/default|\/[^/]+\/models)?$/.test(pathname)) {
        return ["agents:read", "agents:author", "providers:manage"];
      }
      return ["providers:manage"];
    case "providers":
      return ["providers:manage"];
    case "web-search":
      return ["web_search:manage"];
    case "workspace":
      if (!/^\/v1\/workspace\/agents(?:\/|$)/.test(pathname)) return [];
      return agentRoutePermissions(read, pathname);
    case "agents":
    case "agent-definitions":
    case "agent-drafts":
    case "workflows":
    case "workflow-triggers":
      return agentRoutePermissions(read, pathname);
    case "channels":
      if (read && (
        pathname === "/v1/channels" ||
        pathname === "/v1/channels/catalogue" ||
        pathname === "/v1/channels/preview/widget.js" ||
        /^\/v1\/channels\/[^/]+$/.test(pathname)
      )) return ["agents:read"];
      if (
        read &&
        /^\/v1\/channels\/meta\/oauth\/sessions\/[^/]+$/.test(pathname)
      ) return ["agents:author", "agents:write"];
      if (
        method === "POST" &&
        /^\/v1\/channels\/meta\/oauth\/sessions\/[^/]+\/select$/.test(pathname)
      ) return ["agents:author", "agents:write"];
      if (
        (method === "PATCH" || method === "DELETE") &&
        /^\/v1\/channels\/[^/]+$/.test(pathname)
      ) return ["agents:author", "agents:write"];
      if (
        method === "POST" &&
        /^\/v1\/channels\/[^/]+\/rotate-webhook-secret$/.test(pathname)
      ) return ["agents:author", "agents:write"];
      return [];
    case "conversations":
      if (read) return ["sessions:read", "sessions:write"];
      if (
        (method === "PATCH" || method === "POST") &&
        /^\/v1\/conversations\/[^/]+\/(review|archive|restore)$/.test(pathname)
      ) return ["sessions:write"];
      return [];
    case "deployments":
      return read ? ["agents:read"] : ["agents:deploy", "agents:write"];
    case "activity":
    case "run-timelines":
    case "usage-costs":
    case "operations":
      return read ? ["runs:read"] : [];
    case "runs":
    case "workflow-runs":
      return read ? ["runs:read"] : ["runs:write"];
    case "sessions":
      return read ? ["sessions:read"] : ["sessions:write"];
    case "interactions":
    case "workflow-approvals":
    case "approvals":
      return read ? ["agents:read", "approvals:write"] : ["approvals:write"];
    case "approval-policies":
      return read ? ["agents:read", "approvals:write"] : [];
    case "knowledge-bases":
    case "knowledge":
      return read ? ["knowledge:read"] : ["knowledge:write"];
    case "memory":
      return read ? ["memory:read"] : ["memory:write"];
    case "mcp":
      if (pathname.startsWith("/v1/mcp/oauth-apps")) return ["providers:manage"];
      if (pathname.startsWith("/v1/mcp/oauth")) return [];
      if (pathname === "/v1/mcp/catalogue/sync" && !read) {
        return ["tools:read", "tools:write", "providers:manage"];
      }
      return read ? ["tools:read"] : ["tools:write"];
    case "tools":
    case "http-connections":
    case "connections":
    case "applications":
      return read ? ["tools:read"] : ["tools:write"];
    case "projects":
    case "environments":
      if (pathname.startsWith("/v1/projects/ownership")) return [];
      return read ? ["projects:read"] : ["agents:write"];
    case "evaluations":
      return read ? ["agents:read"] : ["agents:write"];
    default:
      return [];
  }
}

function agentRoutePermissions(read: boolean, pathname: string): readonly string[] {
  if (read) return ["agents:read"];
  if (/\/(deploy|activate|pause|resume|rollback|publish|stop)\/?$/.test(pathname)) {
    return ["agents:deploy", "agents:write"];
  }
  if (/\/(test-runs|simulate)\/?$/.test(pathname)) return ["agents:test", "agents:write"];
  return ["agents:author", "agents:write"];
}

export function assertPairedRoutePermission(auth: AuthContext, method: string, pathname: string): void {
  if (!auth.paired) return;
  const candidates = pairedPermissionCandidates(method.toUpperCase(), pathname.split("?")[0] ?? pathname);
  if (candidates === null) return;
  if (candidates.length === 0) {
    throw new PairingError(403, "PAIRED_ROUTE_FORBIDDEN", "This route is not available to paired Cloud users");
  }
  if (!candidates.some((permission) => permissionAllowed(auth.grants, permission))) {
    throw new PairingError(403, "MISSING_PERMISSION", `Paired access token is missing permission for ${pathname}`);
  }
}
