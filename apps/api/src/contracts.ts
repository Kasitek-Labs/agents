import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import type { AuthContext } from "../../../packages/core/src/auth.js";
import type { Database } from "../../../packages/db/src/db.js";

export interface ApiErrorOptions {
  fieldPath?: string;
  retryable?: boolean;
  details?: unknown;
  [key: string]: unknown;
}

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    requestId: string;
    fieldPath?: string;
    retryable?: boolean;
    details?: unknown;
    [key: string]: unknown;
  };
}

/** Thrown errors that preserve their public code, status and safe fields. */
export class ApiHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly fieldPath?: string;
  readonly retryable?: boolean;
  readonly details?: unknown;
  readonly extra: Record<string, unknown>;

  constructor(statusCode: number, code: string, message: string, options: ApiErrorOptions = {}) {
    super(message);
    this.name = "ApiHttpError";
    this.statusCode = statusCode;
    this.code = code;
    const { fieldPath, retryable, details, ...extra } = options;
    if (fieldPath !== undefined) this.fieldPath = fieldPath;
    if (retryable !== undefined) this.retryable = retryable;
    if (details !== undefined) this.details = details;
    this.extra = extra;
  }
}

export function errorEnvelope(
  requestId: string,
  code: string,
  message: string,
  options: ApiErrorOptions = {},
): ApiErrorEnvelope {
  const { fieldPath, retryable, details, ...extra } = options;
  return {
    error: {
      code,
      message,
      requestId,
      ...(fieldPath !== undefined ? { fieldPath } : {}),
      ...(retryable !== undefined ? { retryable } : {}),
      ...(details !== undefined ? { details } : {}),
      ...extra,
    },
  };
}

export function sendApiError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
  options: ApiErrorOptions = {},
): ApiErrorEnvelope {
  reply.code(statusCode);
  return errorEnvelope(reply.request.id, code, message, options);
}

export function apiErrorResponse(
  reply: FastifyReply,
  error: ApiHttpError,
): ApiErrorEnvelope {
  reply.code(error.statusCode);
  return errorEnvelope(reply.request.id, error.code, error.message, {
    ...error.extra,
    ...(error.fieldPath !== undefined ? { fieldPath: error.fieldPath } : {}),
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    ...(error.details !== undefined ? { details: error.details } : {}),
  });
}

/** Stable JSON stringify for hashing payloads and signing cursors. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export function sha256Json(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function idempotencyKey(request: FastifyRequest): string | undefined {
  const value = request.headers["idempotency-key"];
  const key = typeof value === "string" ? value : Array.isArray(value) ? value[0] : undefined;
  if (key === undefined) return undefined;
  if (!key.trim() || key.length > 255) {
    throw new ApiHttpError(400, "INVALID_IDEMPOTENCY_KEY", "Idempotency-Key must be 1-255 characters", {
      fieldPath: "Idempotency-Key",
      retryable: false,
    });
  }
  return key;
}

const SECRET_KEY_PATTERN =
  /^(?:key|api_?key|secret|password|token|access_?token|refresh_?token|authorization|cookie|client_?secret|private_?key)$/i;
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk_[A-Za-z0-9_-]{6,}\b/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bgh[pousr]_[A-Za-z0-9_]{10,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[A-Z0-9]{16}\b/g,
];

function redactStringSecrets(value: string): string {
  let result = value;
  for (const pattern of SECRET_VALUE_PATTERNS) result = result.replace(pattern, "[REDACTED]");
  return result;
}

/**
 * Strip or redact credential-shaped values before storing an idempotent
 * response receipt. The live response still returns one-time secrets once;
 * replays never reissue them.
 */
export function redactReceiptValue(value: unknown, key = ""): unknown {
  if (typeof value === "string") return redactStringSecrets(value);
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactReceiptValue(item, key));
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of Object.entries(record)) {
    if (SECRET_KEY_PATTERN.test(entryKey)) {
      out[entryKey] = "[REDACTED]";
      continue;
    }
    out[entryKey] = redactReceiptValue(entryValue, entryKey);
  }
  return out;
}

export interface MutationOutcome<T = unknown> {
  status?: number;
  body: T;
  resourceId?: string;
}

export interface IdempotentMutationResult<T = unknown> {
  status: number;
  body: T;
  replayed: boolean;
}

/**
 * Run one mutation in a transaction. When the request carries an
 * Idempotency-Key, an existing receipt for the same tenant/principal/scope/key
 * is replayed if the payload hash matches, or rejected with
 * IDEMPOTENCY_CONFLICT when the payload changed. Concurrent callers serialize
 * on a transaction-scoped advisory lock so exactly one mutation runs.
 */
export async function executeIdempotentMutation<T>(
  db: Pick<Database, "tx">,
  request: FastifyRequest,
  auth: Pick<AuthContext, "tenantId" | "principalId">,
  options: {
    scope: string;
    payload: unknown;
    run: (client: PoolClient) => Promise<MutationOutcome<T>>;
  },
): Promise<IdempotentMutationResult<T>> {
  const key = idempotencyKey(request);
  const requestHash = sha256Json({ scope: options.scope, payload: options.payload ?? null });
  if (!key) {
    const result = await db.tx((client) => options.run(client));
    return { status: result.status ?? 200, body: result.body, replayed: false };
  }
  return db.tx(async (client) => {
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [
      `idempotency:${auth.tenantId}:${auth.principalId}:${options.scope}:${key}`,
    ]);
    const existing = await client.query<{
      request_hash: string;
      response_status: number;
      response_body: T;
    }>(
      `select request_hash, response_status, response_body
       from idempotency_receipts
       where tenant_id = $1 and principal_id = $2 and scope = $3 and key = $4`,
      [auth.tenantId, auth.principalId, options.scope, key],
    );
    if (existing.rows.length > 0) {
      const receipt = existing.rows[0]!;
      if (receipt.request_hash !== requestHash) {
        throw new ApiHttpError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request payload",
          { fieldPath: "Idempotency-Key", retryable: false },
        );
      }
      return {
        status: receipt.response_status,
        body: receipt.response_body,
        replayed: true,
      };
    }
    const result = await options.run(client);
    const status = result.status ?? 200;
    const safeBody = redactReceiptValue(result.body);
    await client.query(
      `insert into idempotency_receipts(
         tenant_id, principal_id, scope, key, request_hash, response_status, response_body, resource_id
       ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
      [
        auth.tenantId,
        auth.principalId,
        options.scope,
        key,
        requestHash,
        status,
        JSON.stringify(safeBody ?? {}),
        result.resourceId ?? null,
      ],
    );
    return { status, body: result.body, replayed: false };
  });
}

export interface CursorBinding {
  tenantId: string;
  principalId: string;
  environmentId?: string | null;
  filterHash: string;
}

export interface CursorPosition {
  sort: string;
  id: string;
}

/** Opaque, integrity-protected keyset cursor bound to identity and filters. */
export class CursorCodec {
  constructor(private readonly secret: string) {}

  encode(binding: CursorBinding, position: CursorPosition): string {
    const body = Buffer.from(
      canonicalJson({
        v: 1,
        t: binding.tenantId,
        p: binding.principalId,
        e: binding.environmentId ?? null,
        f: binding.filterHash,
        s: position.sort,
        i: position.id,
      }),
      "utf8",
    ).toString("base64url");
    const signature = createHmac("sha256", this.secret).update(body).digest("base64url");
    return `${body}.${signature}`;
  }

  decode(cursor: string, binding: CursorBinding): CursorPosition {
    const invalid = () =>
      new ApiHttpError(400, "INVALID_CURSOR", "Cursor is invalid or does not match this request", {
        fieldPath: "cursor",
        retryable: false,
      });
    const parts = cursor.split(".");
    if (parts.length !== 2) throw invalid();
    const [body, signature] = parts as [string, string];
    const expected = createHmac("sha256", this.secret).update(body).digest("base64url");
    const left = Buffer.from(signature);
    const right = Buffer.from(expected);
    if (left.length !== right.length || !timingSafeEqual(left, right)) throw invalid();
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
    } catch {
      throw invalid();
    }
    if (
      payload.v !== 1 ||
      payload.t !== binding.tenantId ||
      payload.p !== binding.principalId ||
      (payload.e ?? null) !== (binding.environmentId ?? null) ||
      payload.f !== binding.filterHash ||
      typeof payload.s !== "string" ||
      typeof payload.i !== "string"
    ) {
      throw invalid();
    }
    return { sort: payload.s, id: payload.i };
  }
}

export function parsePagination(
  query: Record<string, unknown>,
  options: { defaultLimit?: number; maxLimit?: number } = {},
): { limit: number; cursor?: string } {
  const defaultLimit = options.defaultLimit ?? 50;
  const maxLimit = options.maxLimit ?? 200;
  const rawLimit = query.limit;
  let limit = defaultLimit;
  if (rawLimit !== undefined && rawLimit !== null && rawLimit !== "") {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > maxLimit) {
      throw new ApiHttpError(
        400,
        "INVALID_PAGINATION",
        `limit must be an integer between 1 and ${maxLimit}`,
        { fieldPath: "limit", retryable: false },
      );
    }
    limit = parsed;
  }
  const rawCursor = query.cursor;
  if (rawCursor !== undefined && rawCursor !== null && rawCursor !== "") {
    if (typeof rawCursor !== "string") {
      throw new ApiHttpError(400, "INVALID_CURSOR", "cursor must be a string", {
        fieldPath: "cursor",
        retryable: false,
      });
    }
    return { limit, cursor: rawCursor };
  }
  return { limit };
}

export function parseExpectedRevision(
  request: FastifyRequest,
  body: Record<string, unknown> = {},
): number | undefined {
  const header = request.headers["if-match"];
  const rawHeader = typeof header === "string" ? header.trim() : Array.isArray(header) ? String(header[0]).trim() : undefined;
  let headerRevision: number | undefined;
  if (rawHeader !== undefined && rawHeader !== "") {
    const normalized = rawHeader.replace(/^W\//, "").replace(/^"|"$/g, "");
    if (!/^\d+$/.test(normalized) || Number(normalized) < 1 || !Number.isSafeInteger(Number(normalized))) {
      throw new ApiHttpError(400, "INVALID_REVISION", "If-Match must contain a numeric resource revision", {
        fieldPath: "If-Match",
        retryable: false,
      });
    }
    headerRevision = Number(normalized);
  }
  const rawBody = body.expectedRevision ?? body.revision;
  let bodyRevision: number | undefined;
  if (rawBody !== undefined && rawBody !== null) {
    if (typeof rawBody !== "number" || !Number.isInteger(rawBody) || rawBody < 1) {
      throw new ApiHttpError(400, "INVALID_REVISION", "revision must be a positive integer", {
        fieldPath: "revision",
        retryable: false,
      });
    }
    bodyRevision = rawBody;
  }
  if (headerRevision !== undefined && bodyRevision !== undefined && headerRevision !== bodyRevision) {
    throw new ApiHttpError(400, "INVALID_REVISION", "If-Match and body revision disagree", {
      fieldPath: "If-Match",
      retryable: false,
    });
  }
  return headerRevision ?? bodyRevision;
}

export function assertRevision(current: number, expected: number | undefined, resource = "resource"): void {
  if (expected !== undefined && current !== expected) {
    throw new ApiHttpError(409, "REVISION_CONFLICT", `${resource} was updated concurrently`, {
      retryable: false,
      details: { currentRevision: current },
    });
  }
}

export function revisionConflict(current: number, resource = "resource"): ApiHttpError {
  return new ApiHttpError(409, "REVISION_CONFLICT", `${resource} was updated concurrently`, {
    retryable: false,
    details: { currentRevision: current },
  });
}

export function etagForRevision(revision: number): string {
  return `"${revision}"`;
}
