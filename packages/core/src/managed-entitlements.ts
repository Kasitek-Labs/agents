import type { Database } from "../../db/src/db.js";
import type { ServerConfig } from "./config.js";
import {
  PairingError,
  createNexusEntitlementAssertion,
} from "./nexus-pairing.js";

export type ManagedEntitlementDatabase = Pick<Database, "query" | "one">;
export type ManagedEntitlementConfig = Pick<
  ServerConfig,
  "managedEntitlements" | "secretsKey" | "ui"
>;

export type ManagedEntitlementAccess =
  | "active"
  | "trialing"
  | "grace"
  | "read_only"
  | "none";

export interface ManagedEntitlementSnapshot {
  version: 1;
  accountId: string;
  product: string;
  tenantId: string;
  revision: string;
  access: ManagedEntitlementAccess;
  plan: { key: string; name: string; version: number } | null;
  subscription: Record<string, unknown> | null;
  features: Record<string, boolean>;
  limits: Record<string, string | number | null>;
  meters: Record<string, { used: string; limit: string | null }>;
  credits: {
    balance: string;
    reserved: string;
    available: string;
    currency: string;
    expiringAvailable?: string;
    purchasedAvailable?: string;
    totalAvailable?: string;
  };
  issuedAt: string;
  expiresAt: string;
}

export class EntitlementError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  readonly retryable = false;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "EntitlementError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

const ACCESS_VALUES = new Set<ManagedEntitlementAccess>([
  "active",
  "trialing",
  "grace",
  "read_only",
  "none",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseSnapshot(value: unknown): ManagedEntitlementSnapshot {
  if (!isRecord(value)) {
    throw new EntitlementError(
      503,
      "ENTITLEMENTS_INVALID",
      "Managed entitlement snapshot is invalid",
    );
  }
  const access = value.access;
  if (
    value.version !== 1 ||
    typeof value.accountId !== "string" ||
    typeof value.product !== "string" ||
    typeof value.tenantId !== "string" ||
    typeof value.revision !== "string" ||
    typeof access !== "string" ||
    !ACCESS_VALUES.has(access as ManagedEntitlementAccess) ||
    !isRecord(value.features) ||
    !isRecord(value.limits) ||
    !isRecord(value.meters) ||
    !isRecord(value.credits) ||
    typeof value.issuedAt !== "string" ||
    typeof value.expiresAt !== "string"
  ) {
    throw new EntitlementError(
      503,
      "ENTITLEMENTS_INVALID",
      "Managed entitlement snapshot is invalid",
    );
  }
  return value as unknown as ManagedEntitlementSnapshot;
}

function accessAllowsPaidFeatures(snapshot: ManagedEntitlementSnapshot): boolean {
  // The approved seven-day grace policy keeps paid features available while
  // wallet funds, spend caps, seats and resource/count limits stay enforced.
  return (
    snapshot.access === "active" ||
    snapshot.access === "trialing" ||
    snapshot.access === "grace"
  );
}

export function assertManagedAccess(snapshot: ManagedEntitlementSnapshot): void {
  if (snapshot.access === "none") {
    throw new EntitlementError(
      403,
      "BILLING_REQUIRED",
      "An active Nexus plan is required",
    );
  }
  if (snapshot.access === "read_only") {
    throw new EntitlementError(
      403,
      "BILLING_READ_ONLY",
      "Nexus is read-only while billing is past due",
    );
  }
}

export function assertManagedFeature(
  snapshot: ManagedEntitlementSnapshot,
  key: string,
  label: string,
): void {
  assertManagedAccess(snapshot);
  if (snapshot.features[key] !== true) {
    throw new EntitlementError(
      403,
      "BILLING_PLAN_REQUIRED",
      `${label} is not included in the current plan`,
      { feature: key },
    );
  }
}

export function hasManagedFeature(
  snapshot: ManagedEntitlementSnapshot,
  key: string,
): boolean {
  return accessAllowsPaidFeatures(snapshot) && snapshot.features[key] === true;
}

export function managedLimit(
  snapshot: ManagedEntitlementSnapshot,
  key: string,
): number | null {
  const raw = snapshot.limits[key];
  if (raw === null || raw === undefined) return null;
  const parsed =
    typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.trunc(parsed);
}

export function assertManagedLimit(
  snapshot: ManagedEntitlementSnapshot,
  key: string,
  current: number,
  increment = 1,
  label?: string,
): void {
  const limit = managedLimit(snapshot, key);
  if (limit === null) return;
  if (current + increment > limit) {
    const subject = label ?? key.replace(/^limit\./, "").replaceAll("_", " ");
    throw new EntitlementError(
      403,
      "BILLING_LIMIT_REACHED",
      `This plan allows ${limit} ${subject}`,
      { limitKey: key, limit, current, increment },
    );
  }
}

export class ManagedEntitlements {
  private readonly endpointUrl: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly db: ManagedEntitlementDatabase,
    private readonly config: ManagedEntitlementConfig,
    options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
  ) {
    this.endpointUrl = config.managedEntitlements?.endpointUrl ?? null;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  get enabled(): boolean {
    return Boolean(this.endpointUrl);
  }

  async snapshotFor(tenantId: string): Promise<ManagedEntitlementSnapshot | null> {
    if (!this.endpointUrl) return null;
    let assertion: { assertion: string; workspaceId: string; pairingId: string };
    try {
      assertion = await createNexusEntitlementAssertion(this.db, this.config, {
        tenantId,
        endpointOrigin: this.endpointUrl,
      });
    } catch (error) {
      if (error instanceof PairingError) {
        throw new EntitlementError(503, error.code, error.message);
      }
      throw error;
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.endpointUrl}/v1/entitlements/snapshot`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `NexusServer ${assertion.assertion}`,
        },
        body: "{}",
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new EntitlementError(
        503,
        "BILLING_UNAVAILABLE",
        error instanceof Error && /timeout|abort/i.test(error.message)
          ? "Managed entitlement service timed out"
          : "Managed entitlement service is unavailable",
      );
    }
    const payload = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) {
      const record = isRecord(payload) ? payload : {};
      const nested = isRecord(record.error) ? record.error : record;
      const code =
        typeof nested.code === "string" && nested.code
          ? nested.code
          : "ENTITLEMENTS_UNAVAILABLE";
      const message =
        typeof nested.message === "string" && nested.message
          ? nested.message
          : `Managed entitlement request failed (HTTP ${response.status})`;
      throw new EntitlementError(
        response.status >= 500 ? 503 : response.status === 409 ? 403 : 503,
        code,
        message,
      );
    }
    if (!isRecord(payload)) {
      throw new EntitlementError(
        503,
        "ENTITLEMENTS_INVALID",
        "Managed entitlement response is invalid",
      );
    }
    if (payload.configured === false) return null;
    if (payload.configured !== true) {
      throw new EntitlementError(
        503,
        "ENTITLEMENTS_INVALID",
        "Managed entitlement response is invalid",
      );
    }
    return parseSnapshot(payload.snapshot);
  }

  async requireFeatures(
    tenantId: string,
    features: readonly { key: string; label: string }[],
  ): Promise<ManagedEntitlementSnapshot | null> {
    const snapshot = await this.snapshotFor(tenantId);
    if (!snapshot) return null;
    assertManagedAccess(snapshot);
    for (const feature of features) {
      assertManagedFeature(snapshot, feature.key, feature.label);
    }
    return snapshot;
  }

  async requireFeature(
    tenantId: string,
    key: string,
    label: string,
  ): Promise<ManagedEntitlementSnapshot | null> {
    return this.requireFeatures(tenantId, [{ key, label }]);
  }

  async requireExecution(tenantId: string): Promise<ManagedEntitlementSnapshot | null> {
    return this.requireFeatures(tenantId, [
      { key: "agents.feature.manage", label: "Nexus agents" },
    ]);
  }
}

export function createManagedEntitlements(
  db: ManagedEntitlementDatabase,
  config: ManagedEntitlementConfig,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): ManagedEntitlements {
  return new ManagedEntitlements(db, config, options);
}
