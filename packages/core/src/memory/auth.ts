import { MemoryControlPlaneError } from "./control-plane.js";

/** Separate memory capabilities (MEM-08): configuration/health, record read, record write and forget. */
export type MemoryPermission = "memory:manage" | "memory:read" | "memory:write" | "memory:forget";

export const MEMORY_PERMISSIONS: readonly MemoryPermission[] = [
  "memory:manage",
  "memory:read",
  "memory:write",
  "memory:forget",
];

export interface MemoryAuthContext {
  readonly role?: "admin" | "user";
  readonly grants?: readonly string[];
  readonly principalId?: string;
  readonly tenantId?: string;
}

export function hasMemoryPermission(
  auth: MemoryAuthContext,
  permission: MemoryPermission,
): boolean {
  if (auth.role === "admin") return true;
  const grants = auth.grants ?? [];
  return grants.some(
    (grant) => grant === "*" || grant === "memory:*" || grant === permission,
  );
}

export function assertMemoryPermission(
  auth: MemoryAuthContext,
  permission: MemoryPermission,
): void {
  if (!hasMemoryPermission(auth, permission)) {
    throw new MemoryControlPlaneError(
      403,
      "FORBIDDEN",
      `Missing memory permission "${permission}"`,
      { permission },
    );
  }
}

const SAFE_ACTIVITY_FIELDS = new Set([
  "categoryId",
  "categoryVersion",
  "key",
  "storeId",
  "bindingId",
  "operationId",
  "recordId",
  "generation",
  "revision",
  "outcome",
  "mode",
  "referenceCount",
  "status",
  "deletionStatus",
  "attempts",
  "reasonCode",
  "policyVersion",
  "grantEpoch",
  "resultCount",
  "truncated",
]);

const FORBIDDEN_VALUE_KEYS = [
  "value",
  "values",
  "content",
  "text",
  "query",
  "queryText",
  "prompt",
  "secret",
  "credential",
  "token",
  "providerError",
  "errorMessage",
  "vector",
  "embedding",
  "source",
];

/**
 * Allow-list audit/activity metadata for memory operations. Values, lookup text,
 * vectors, credentials and raw provider errors never reach durable activity.
 */
export function memoryActivityMetadata(
  input: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    const lowered = key.toLowerCase();
    if (FORBIDDEN_VALUE_KEYS.some((forbidden) => lowered.includes(forbidden.toLowerCase()))) {
      continue;
    }
    if (!SAFE_ACTIVITY_FIELDS.has(key)) continue;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      out[key] = typeof value === "string" && value.length > 200 ? `${value.slice(0, 197)}...` : value;
    }
  }
  return out;
}

export function memoryAuditActor(auth: MemoryAuthContext): {
  principalId?: string;
  tenantId?: string;
} {
  return {
    ...(auth.principalId ? { principalId: auth.principalId } : {}),
    ...(auth.tenantId ? { tenantId: auth.tenantId } : {}),
  };
}
