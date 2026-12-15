import { createHmac, timingSafeEqual } from "node:crypto";
import type { JsonObject } from "@kasitek/runtime";

/**
 * Document-level access rules (AGT-59), shared by retrieval, artifact
 * delivery and preflight visibility counts. `documentAclAllows` mirrors the
 * SQL ACL clause in the pgvector/sparse backends exactly: an empty ACL is
 * public, `public: true` is public, listed principals match, and any listed
 * grant held by the identity matches.
 */
export interface KnowledgeIdentity {
  principalId: string;
  grants: readonly string[];
}

export function documentAclAllows(
  acl: JsonObject | undefined | null,
  identity: KnowledgeIdentity,
): boolean {
  const value = acl ?? {};
  if (Object.keys(value).length === 0 || value.public === true) return true;
  const principals = Array.isArray(value.principals) ? value.principals : [];
  if (principals.includes(identity.principalId)) return true;
  const grants = Array.isArray(value.grants) ? value.grants : [];
  return grants.some((grant) => identity.grants.includes(String(grant)));
}

export function isDocumentExpired(
  expiresAt: Date | string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (expiresAt === null || expiresAt === undefined) return false;
  const time = expiresAt instanceof Date ? expiresAt.getTime() : new Date(expiresAt).getTime();
  return Number.isFinite(time) && time <= now.getTime();
}

export type DocumentAccessVerdict =
  | { accessible: true }
  | { accessible: false; reason: "denied" | "expired" };

/**
 * Evaluate current access for delivery surfaces. Expiry is evaluated first
 * and always wins: an expired document is never delivered, regardless of
 * ACL or citation grants.
 */
export function evaluateDocumentAccess(input: {
  acl: JsonObject | undefined | null;
  expiresAt?: Date | string | null;
  identity: KnowledgeIdentity;
  now?: Date;
}): DocumentAccessVerdict {
  if (isDocumentExpired(input.expiresAt, input.now)) {
    return { accessible: false, reason: "expired" };
  }
  if (!documentAclAllows(input.acl, input.identity)) {
    return { accessible: false, reason: "denied" };
  }
  return { accessible: true };
}

// ---------------------------------------------------------------------------
// Bounded citation grants (AGT-59). A grant is an HMAC-signed, short-lived
// token binding one document to one principal. Delivery always rechecks the
// document's current ACL and expiry; a grant never overrides either.
// ---------------------------------------------------------------------------

export const CITATION_GRANT_DEFAULT_TTL_SECONDS = 900;
const CITATION_GRANT_MAX_TTL_SECONDS = 3600;

interface CitationGrantPayload {
  doc: string;
  principal: string;
  exp: number;
}

function signGrant(secret: string, payloadPart: string): string {
  return createHmac("sha256", secret).update(payloadPart).digest("base64url");
}

export function issueCitationGrant(
  secret: string,
  input: { documentId: string; principalId: string },
  ttlSeconds: number = CITATION_GRANT_DEFAULT_TTL_SECONDS,
  now: Date = new Date(),
): string {
  const ttl = Math.min(
    Math.max(Math.trunc(ttlSeconds) || CITATION_GRANT_DEFAULT_TTL_SECONDS, 1),
    CITATION_GRANT_MAX_TTL_SECONDS,
  );
  const payload: CitationGrantPayload = {
    doc: input.documentId,
    principal: input.principalId,
    exp: Math.floor(now.getTime() / 1000) + ttl,
  };
  const payloadPart = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${payloadPart}.${signGrant(secret, payloadPart)}`;
}

export function verifyCitationGrant(
  secret: string,
  token: string | undefined | null,
  input: { documentId: string; principalId: string },
  now: Date = new Date(),
): boolean {
  if (!token) return false;
  const [payloadPart, signature] = token.split(".");
  if (!payloadPart || !signature) return false;
  const expected = signGrant(secret, payloadPart);
  const presented = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (presented.length !== wanted.length || !timingSafeEqual(presented, wanted)) return false;
  let payload: CitationGrantPayload;
  try {
    payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as CitationGrantPayload;
  } catch {
    return false;
  }
  if (payload.doc !== input.documentId || payload.principal !== input.principalId) return false;
  return payload.exp > Math.floor(now.getTime() / 1000);
}
