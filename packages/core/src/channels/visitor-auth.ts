import { createHash, randomBytes } from "node:crypto";
import {
  ChannelError,
  channelUsageLimitsSchema,
  normalizeAllowedOrigin,
  validateAllowedOriginsInput,
  websiteAppearanceSchema,
  type ChannelConfigView,
} from "./contracts.js";
import {
  getAgentChannelRow,
  getChannelConversationByTokenHash,
  type AgentChannelRow,
  type ChannelConversationRow,
  type ChannelQueryExecutor,
} from "./store.js";

/** Opaque website visitor token prefix. Tokens are never stored in plaintext. */
export const VISITOR_TOKEN_PREFIX = "wvt_";
export const VISITOR_TOKEN_BYTES = 32;
export const DEFAULT_VISITOR_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MIN_VISITOR_TOKEN_TTL_SECONDS = 1;
export const MAX_VISITOR_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

const VISITOR_TOKEN_PATTERN = /^wvt_[A-Za-z0-9_-]{32,128}$/;
const SAFE_PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

export interface MintedVisitorToken {
  /** Plaintext token returned once to the visitor. Never persist this value. */
  token: string;
  /** SHA-256 hex digest stored in `channel_conversations.visitor_token_hash`. */
  tokenHash: string;
  expiresAt: Date;
  expiresAtIso: string;
}

export interface MintVisitorTokenOptions {
  ttlSeconds?: number;
  now?: Date;
}

export interface VerifiedVisitorSession {
  tenantId: string;
  channelId: string;
  conversationId: string;
  sessionId: string;
  tokenHash: string;
  expiresAt: Date;
  expiresAtIso: string;
  channel: AgentChannelRow;
  conversation: ChannelConversationRow;
  config: ChannelConfigView;
}

export interface VerifyVisitorTokenInput {
  token: string;
  /** When supplied (public route), the conversation must belong to this public key. */
  publicKey?: string;
  /** Optional explicit channel/session scope checks for defense in depth. */
  channelId?: string;
  sessionId?: string;
  now?: Date;
}

export interface IssueVisitorTokenInput {
  tenantId: string;
  conversationId: string;
  ttlSeconds?: number;
  now?: Date;
}

export interface IssuedVisitorToken extends MintedVisitorToken {
  conversation: ChannelConversationRow;
}

export interface PublicWebsiteChannel {
  channel: AgentChannelRow;
  config: ChannelConfigView;
}

export function isVisitorToken(value: unknown): value is string {
  return typeof value === "string" && VISITOR_TOKEN_PATTERN.test(value);
}

function invalidVisitorToken(): ChannelError {
  return new ChannelError(401, "INVALID_VISITOR_TOKEN", "A valid visitor session token is required.");
}

function expiredVisitorToken(): ChannelError {
  return new ChannelError(401, "VISITOR_TOKEN_EXPIRED", "The visitor session token has expired.");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeTtl(ttlSeconds: number | undefined): number {
  const ttl = ttlSeconds ?? DEFAULT_VISITOR_TOKEN_TTL_SECONDS;
  if (
    !Number.isInteger(ttl) ||
    ttl < MIN_VISITOR_TOKEN_TTL_SECONDS ||
    ttl > MAX_VISITOR_TOKEN_TTL_SECONDS
  ) {
    throw new ChannelError(500, "INVALID_VISITOR_TOKEN_TTL", "Visitor token TTL is invalid.");
  }
  return ttl;
}

function normalizeNow(now: Date | undefined): Date {
  const value = now ?? new Date();
  if (Number.isNaN(value.getTime())) {
    throw new ChannelError(500, "INVALID_VISITOR_TOKEN_TIME", "Visitor token time is invalid.");
  }
  return value;
}

/** Mint a fresh opaque visitor token. Only the returned hash should be persisted. */
export function mintVisitorToken(options: MintVisitorTokenOptions = {}): MintedVisitorToken {
  const ttlSeconds = normalizeTtl(options.ttlSeconds);
  const now = normalizeNow(options.now);
  const token = `${VISITOR_TOKEN_PREFIX}${randomBytes(VISITOR_TOKEN_BYTES).toString("base64url")}`;
  const tokenHash = hashVisitorToken(token);
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  return {
    token,
    tokenHash,
    expiresAt,
    expiresAtIso: expiresAt.toISOString(),
  };
}

/** SHA-256 digest used for lookup/storage. Rejects malformed token values. */
export function hashVisitorToken(token: string): string {
  if (!isVisitorToken(token)) throw invalidVisitorToken();
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Parse a strict `Authorization: Bearer wvt_...` header value. */
export function parseVisitorBearerToken(headerValue: unknown): string | undefined {
  if (typeof headerValue !== "string") return undefined;
  const trimmed = headerValue.trim();
  const match = /^Bearer[ \t]+([^\s,]+)$/i.exec(trimmed);
  if (!match) return undefined;
  const token = match[1];
  return isVisitorToken(token) ? token : undefined;
}

/**
 * Validate and strictly parse a stored website channel configuration. Corrupt
 * stored configuration fails closed instead of silently applying defaults.
 */
export function parseStoredWebsiteChannelConfig(raw: unknown): ChannelConfigView {
  const invalid = () =>
    new ChannelError(500, "CHANNEL_CONFIG_INVALID", "Stored channel configuration is invalid.");
  if (!isPlainObject(raw)) throw invalid();
  const limits = channelUsageLimitsSchema.safeParse(raw.limits);
  const origins = validateAllowedOriginsInput(raw.allowedOrigins, "allowedOrigins");
  const appearance = websiteAppearanceSchema.safeParse(raw.appearance);
  if (!limits.success || origins.errors.length > 0 || !appearance.success) throw invalid();
  return {
    appearance: appearance.data,
    allowedOrigins: origins.origins,
    limits: limits.data,
  };
}

/**
 * Resolve a public website channel by its public key (`wk_...`). The public key
 * is a public asset, not a credential. Paused channels remain readable here so
 * callers can render availability; writes must still check channel.status.
 */
export async function loadPublicWebsiteChannel(
  exec: ChannelQueryExecutor,
  publicKey: string,
): Promise<PublicWebsiteChannel> {
  if (
    typeof publicKey !== "string" ||
    !SAFE_PUBLIC_KEY_PATTERN.test(publicKey) ||
    !publicKey.startsWith("wk_")
  ) {
    throw new ChannelError(404, "CHANNEL_NOT_FOUND", "Channel not found.");
  }
  const channel = await exec.one<AgentChannelRow>(
    `select * from agent_channels where public_key = $1`,
    [publicKey],
  );
  if (!channel || channel.kind !== "website") {
    throw new ChannelError(404, "CHANNEL_NOT_FOUND", "Channel not found.");
  }
  const config = parseStoredWebsiteChannelConfig(channel.config_json);
  return { channel, config };
}

/**
 * Verify a visitor token against `channel_conversations` scoped to its channel
 * and session. Missing/mismatched/revoked tokens all fail as invalid; expired
 * tokens fail with `VISITOR_TOKEN_EXPIRED` so clients can clear local state.
 * Channel/conversation/session IDs are checked against server rows, never
 * trusted from the request alone.
 */
export async function verifyVisitorToken(
  exec: ChannelQueryExecutor,
  input: VerifyVisitorTokenInput,
): Promise<VerifiedVisitorSession> {
  if (!isVisitorToken(input.token)) throw invalidVisitorToken();
  const now = normalizeNow(input.now);
  const tokenHash = hashVisitorToken(input.token);

  const conversation = await getChannelConversationByTokenHash(exec, tokenHash);
  if (
    !conversation ||
    conversation.visitor_token_hash === null ||
    conversation.visitor_token_hash !== tokenHash
  ) {
    throw invalidVisitorToken();
  }

  // A stored hash without a valid expiry fails closed rather than granting
  // indefinite access.
  if (conversation.visitor_token_expires_at === null || conversation.visitor_token_expires_at === undefined) {
    throw invalidVisitorToken();
  }
  const expiresAt = new Date(conversation.visitor_token_expires_at);
  if (Number.isNaN(expiresAt.getTime())) throw invalidVisitorToken();
  if (expiresAt.getTime() <= now.getTime()) throw expiredVisitorToken();

  const channel = await getAgentChannelRow(exec, conversation.tenant_id, conversation.channel_id);
  if (!channel || channel.kind !== "website") throw invalidVisitorToken();
  if (input.publicKey !== undefined && channel.public_key !== input.publicKey) {
    throw invalidVisitorToken();
  }
  if (input.channelId !== undefined && channel.id !== input.channelId) {
    throw invalidVisitorToken();
  }
  if (input.sessionId !== undefined && conversation.session_id !== input.sessionId) {
    throw invalidVisitorToken();
  }

  const config = parseStoredWebsiteChannelConfig(channel.config_json);
  return {
    tenantId: conversation.tenant_id,
    channelId: channel.id,
    conversationId: conversation.id,
    sessionId: conversation.session_id,
    tokenHash,
    expiresAt,
    expiresAtIso: expiresAt.toISOString(),
    channel,
    conversation,
    config,
  };
}

/**
 * Rotate/issue a visitor token for an existing conversation. Only the hash and
 * expiry are written to the row; the plaintext token is returned once.
 */
export async function issueVisitorToken(
  exec: ChannelQueryExecutor,
  input: IssueVisitorTokenInput,
): Promise<IssuedVisitorToken> {
  const minted = mintVisitorToken({ ttlSeconds: input.ttlSeconds, now: input.now });
  const conversation = await exec.one<ChannelConversationRow>(
    `update channel_conversations
     set visitor_token_hash = $3,
         visitor_token_expires_at = $4,
         updated_at = now()
     where id = $1 and tenant_id = $2
     returning *`,
    [input.conversationId, input.tenantId, minted.tokenHash, minted.expiresAt],
  );
  if (!conversation) {
    throw new ChannelError(404, "NOT_FOUND", "Conversation not found.");
  }
  return { ...minted, conversation };
}

/** Revoke a conversation token (for expiry/logout) without deleting history. */
export async function revokeVisitorToken(
  exec: ChannelQueryExecutor,
  tenantId: string,
  conversationId: string,
): Promise<ChannelConversationRow> {
  const conversation = await exec.one<ChannelConversationRow>(
    `update channel_conversations
     set visitor_token_hash = null,
         visitor_token_expires_at = null,
         updated_at = now()
     where id = $1 and tenant_id = $2
     returning *`,
    [conversationId, tenantId],
  );
  if (!conversation) {
    throw new ChannelError(404, "NOT_FOUND", "Conversation not found.");
  }
  return conversation;
}

/**
 * Normalize a request `Origin` header to its exact canonical HTTP(S) origin.
 * Returns undefined for missing, wildcard, opaque, non-HTTP(S), non-canonical,
 * credentialed, path/query/fragment, or non-loopback HTTP origins.
 */
export function normalizeRequestOrigin(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw || raw !== raw.trim()) return undefined;
  if (raw === "null" || raw.includes(",")) return undefined;
  try {
    const normalized = normalizeAllowedOrigin(raw, "origin");
    // Require an exact canonical origin (no trailing slash, uppercase host,
    // default port spelling, query, fragment or credentials).
    return raw === normalized ? normalized : undefined;
  } catch {
    return undefined;
  }
}

export function isAllowedChannelOrigin(
  allowedOrigins: readonly string[],
  rawOrigin: unknown,
): boolean {
  const origin = normalizeRequestOrigin(rawOrigin);
  if (!origin) return false;
  return allowedOrigins.includes(origin);
}

/**
 * Enforce exact per-channel origin matching. By default an Origin header is
 * required (browser API access); callers can explicitly opt into allowing a
 * missing header for non-browser clients. Never accepts `*` or subdomains.
 */
export function assertAllowedChannelOrigin(
  allowedOrigins: readonly string[],
  rawOrigin: unknown,
  options: { allowMissing?: boolean } = {},
): string | null {
  const missing =
    rawOrigin === undefined ||
    rawOrigin === null ||
    (typeof rawOrigin === "string" && rawOrigin.trim() === "");
  if (missing) {
    if (options.allowMissing === true) return null;
    throw new ChannelError(403, "ORIGIN_REQUIRED", "An allowed Origin header is required.");
  }
  const origin = normalizeRequestOrigin(rawOrigin);
  if (!origin || !allowedOrigins.includes(origin)) {
    throw new ChannelError(403, "ORIGIN_NOT_ALLOWED", "Request origin is not allowed.");
  }
  return origin;
}
