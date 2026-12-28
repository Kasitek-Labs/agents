import { randomBytes } from "node:crypto";
import type { Database } from "../../db/src/db.js";
import type { ServerConfig } from "./config.js";
import {
  NEXUS_PAIRING_PERMISSIONS,
  PairingError,
  enrollWithCloud,
  type EnrollmentClaimResult,
  type EnrollmentInspectResult,
} from "./nexus-pairing.js";

const APPROVAL_TRANSACTION_TTL_MS = 5 * 60_000;
const MAX_APPROVAL_TRANSACTIONS = 500;
const ALLOWED_PERMISSIONS = new Set<string>(NEXUS_PAIRING_PERMISSIONS);

export interface BrowserApprovalAdminSession {
  id: string;
  tenantId: string;
  principalId: string;
  role: "admin" | "user";
}

export interface BrowserApprovalInspection {
  transactionId: string;
  expiresAt: string;
  enrollment: EnrollmentInspectResult;
}

type TransactionState = "pending" | "approving" | "consumed" | "denied" | "failed";

interface ApprovalTransaction {
  id: string;
  sessionId: string;
  tenantId: string;
  principalId: string;
  cloudIssuer: string;
  token: string;
  serverOrigin: string;
  enrollment: EnrollmentInspectResult;
  state: TransactionState;
  expiresAtMs: number;
}

/**
 * Short-lived, session-bound browser approval transactions for Nexus
 * cloud-initiated enrollment. Plaintext enrollment tokens stay only in this
 * in-memory transaction record between inspect and approve; they are never
 * returned to the browser, placed in URLs, or written to logs or storage.
 */
export class NexusBrowserApprovalService {
  private readonly transactions = new Map<string, ApprovalTransaction>();
  private readonly now: () => number;

  constructor(
    private readonly db: Database,
    private readonly config: ServerConfig,
    private readonly deps: { fetchImpl?: typeof fetch; now?: () => number } = {},
  ) {
    this.now = deps.now ?? Date.now;
  }

  private prune(nowMs = this.now()): void {
    for (const [id, transaction] of this.transactions) {
      if (transaction.expiresAtMs <= nowMs) this.transactions.delete(id);
    }
  }

  private requireAdmin(session: BrowserApprovalAdminSession): void {
    if (session.role !== "admin") {
      throw new PairingError(403, "FORBIDDEN", "A local administrator session is required");
    }
  }

  async inspect(
    session: BrowserApprovalAdminSession,
    input: { cloudIssuer: unknown; token: unknown; serverOrigin: string },
  ): Promise<BrowserApprovalInspection> {
    this.requireAdmin(session);
    this.prune();
    if (this.transactions.size >= MAX_APPROVAL_TRANSACTIONS) {
      throw new PairingError(429, "TOO_MANY_APPROVALS", "Too many pending approval transactions");
    }
    const result = (await enrollWithCloud(
      this.db,
      this.config,
      { tenantId: session.tenantId, principalId: session.principalId },
      {
        cloudIssuer: input.cloudIssuer,
        token: input.token,
        inspectOnly: true,
        serverOrigin: input.serverOrigin,
      },
      this.deps,
    )) as EnrollmentInspectResult;
    if (result.status !== "inspected" || result.serverOrigin === null) {
      throw new PairingError(502, "CLOUD_ENROLLMENT_INVALID", "Cloud enrollment could not be inspected");
    }
    const expiryMs = Date.parse(result.expiresAt);
    const nowMs = this.now();
    if (!Number.isFinite(expiryMs) || expiryMs <= nowMs) {
      throw new PairingError(410, "ENROLLMENT_EXPIRED", "Enrollment token has expired");
    }
    const expiresAtMs = Math.min(nowMs + APPROVAL_TRANSACTION_TTL_MS, expiryMs);
    const transactionId = `nxc_${randomBytes(32).toString("base64url")}`;
    const token = typeof input.token === "string" ? input.token.trim() : "";
    const enrollment: EnrollmentInspectResult = {
      enrollmentId: result.enrollmentId,
      product: result.product,
      issuer: result.issuer,
      workspaceId: result.workspaceId,
      workspaceName: result.workspaceName,
      name: result.name,
      routingMode: result.routingMode,
      expectedServerUrl: result.expectedServerUrl,
      requestedPermissions: [...result.requestedPermissions],
      expiresAt: result.expiresAt,
      approvalUrl: result.approvalUrl,
      status: "inspected",
      serverId: result.serverId,
      serverOrigin: result.serverOrigin,
      keyThumbprint: result.keyThumbprint,
    };
    this.transactions.set(transactionId, {
      id: transactionId,
      sessionId: session.id,
      tenantId: session.tenantId,
      principalId: session.principalId,
      cloudIssuer: result.issuer,
      token,
      serverOrigin: result.serverOrigin,
      enrollment,
      state: "pending",
      expiresAtMs,
    });
    return {
      transactionId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      enrollment,
    };
  }

  private takePending(
    session: BrowserApprovalAdminSession,
    transactionId: unknown,
  ): ApprovalTransaction {
    this.requireAdmin(session);
    if (typeof transactionId !== "string" || !transactionId.trim()) {
      throw new PairingError(400, "INVALID_TRANSACTION", "transactionId is required");
    }
    const transaction = this.transactions.get(transactionId.trim());
    if (!transaction) {
      this.prune();
      throw new PairingError(404, "TRANSACTION_NOT_FOUND", "Approval transaction was not found or has expired");
    }
    if (transaction.sessionId !== session.id || transaction.tenantId !== session.tenantId) {
      throw new PairingError(403, "TRANSACTION_FORBIDDEN", "Approval transaction belongs to another session");
    }
    if (transaction.expiresAtMs <= this.now()) {
      this.transactions.delete(transaction.id);
      throw new PairingError(410, "TRANSACTION_EXPIRED", "Approval transaction has expired");
    }
    this.prune();
    if (transaction.state !== "pending") {
      throw new PairingError(409, "TRANSACTION_USED", "Approval transaction has already been used");
    }
    return transaction;
  }

  async approve(
    session: BrowserApprovalAdminSession,
    input: { transactionId: unknown; permissions: unknown },
  ): Promise<EnrollmentClaimResult> {
    const transaction = this.takePending(session, input.transactionId);
    if (!Array.isArray(input.permissions) || input.permissions.length === 0) {
      throw new PairingError(400, "INVALID_PERMISSIONS", "Select at least one permission to approve");
    }
    const selected: string[] = [];
    const requested = new Set(transaction.enrollment.requestedPermissions);
    for (const entry of input.permissions) {
      if (typeof entry !== "string" || !ALLOWED_PERMISSIONS.has(entry) || !requested.has(entry)) {
        throw new PairingError(
          400,
          "INVALID_PERMISSIONS",
          "Approved permissions must be a subset of the verified enrollment request",
        );
      }
      if (!selected.includes(entry)) selected.push(entry);
    }
    // Mark before awaiting so concurrent approve/deny requests cannot reuse the
    // transaction. Restore only for transient Cloud/network failures.
    transaction.state = "approving";
    try {
      const claimed = (await enrollWithCloud(
        this.db,
        this.config,
        { tenantId: transaction.tenantId, principalId: transaction.principalId },
        {
          cloudIssuer: transaction.cloudIssuer,
          token: transaction.token,
          serverOrigin: transaction.serverOrigin,
          permissions: selected,
        },
        this.deps,
      )) as EnrollmentClaimResult;
      transaction.state = "consumed";
      transaction.token = "";
      return claimed;
    } catch (error) {
      if (error instanceof PairingError && error.statusCode >= 500) {
        transaction.state = "pending";
      } else if (error instanceof PairingError && error.statusCode === 429) {
        transaction.state = "pending";
      } else {
        transaction.state = "failed";
        transaction.token = "";
      }
      throw error;
    }
  }

  deny(
    session: BrowserApprovalAdminSession,
    input: { transactionId: unknown },
  ): { status: "denied" } {
    const transaction = this.takePending(session, input.transactionId);
    transaction.state = "denied";
    transaction.token = "";
    return { status: "denied" };
  }
}
