import type { AuthContext } from "./auth.js";

export interface ChatOwner {
  /** Stable, verified owner key stored on the session. Never a token or pairing id. */
  ownerPrincipalId: string;
  ownerKind: "principal" | "paired-user" | "end-user" | "service-principal" | "channel-visitor";
  origin: "api" | "paired" | "embedded" | "channel";
}

/**
 * Build a conversation owner after verifying channel and conversation membership.
 * These identifiers come from server records, never from an unverified request.
 * The owner is independent of visitor token rotation and execution credentials.
 */
export function channelChatOwner(input: {
  tenantId: string;
  channelId: string;
  conversationId: string;
}): ChatOwner {
  const ids = [input.tenantId, input.channelId, input.conversationId];
  if (ids.some((id) => !id || id.trim() !== id)) {
    throw new Error("Channel ownership requires non-empty canonical identifiers");
  }
  return {
    ownerPrincipalId: `channel:${JSON.stringify(ids)}`,
    ownerKind: "channel-visitor",
    origin: "channel",
  };
}

/**
 * Derive the stable chat owner from verified authentication material.
 *
 * - Ordinary API keys and UI logins map to the verified principal.
 * - Paired Cloud users map to the verified Cloud issuer/workspace/subject,
 *   never to the rotating access token or the local pairing record.
 * - Embedded browser sessions map to the host-verified business subject when
 *   present; shared service principals without an end-user subject remain
 *   isolated under the service principal itself.
 */
export function chatOwnerForAuth(
  auth: Pick<AuthContext, "tenantId" | "principalId" | "embedded" | "paired">,
): ChatOwner {
  if (auth.embedded) {
    const subject = auth.embedded.businessSubject?.trim();
    if (subject) {
      return {
        ownerPrincipalId: `end-user:${subject}`,
        ownerKind: "end-user",
        origin: "embedded",
      };
    }
    return {
      ownerPrincipalId: `principal:${auth.principalId}`,
      ownerKind: "service-principal",
      origin: "embedded",
    };
  }
  if (auth.paired) {
    const subject = auth.paired.cloudSubject.trim();
    const workspace = auth.paired.cloudWorkspaceId.trim();
    const issuer = auth.paired.cloudIssuer.trim().replace(/\/+$/, "");
    return {
      ownerPrincipalId: `paired:${issuer}|${workspace}|${subject}`,
      ownerKind: "paired-user",
      origin: "paired",
    };
  }
  return {
    ownerPrincipalId: `principal:${auth.principalId}`,
    ownerKind: "principal",
    origin: "api",
  };
}

/** Synthetic server-side principal for channel-origin execution (never a human/API identity). */
export const CHANNEL_EXECUTION_PRINCIPAL_PREFIX = "channel-execution:";

export function channelExecutionPrincipalId(channelId: string): string {
  if (typeof channelId !== "string" || !channelId || channelId.trim() !== channelId) {
    throw new Error("Channel execution identity requires a canonical channel id");
  }
  return `${CHANNEL_EXECUTION_PRINCIPAL_PREFIX}${channelId}`;
}

export function isChannelExecutionPrincipalId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith(CHANNEL_EXECUTION_PRINCIPAL_PREFIX) &&
    value.length > CHANNEL_EXECUTION_PRINCIPAL_PREFIX.length
  );
}

export function shortChatTitle(content: string, maxLength = 48): string {
  const cleaned = content
    .split(/\r?\n/)
    .find((line) => line.trim())
    ?.replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~|]+/g, " ")
    .replace(/^\s*(?:[-+*]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "New chat";
  if (cleaned.length <= maxLength) return cleaned;
  const clipped = cleaned.slice(0, maxLength - 1);
  const lastSpace = clipped.lastIndexOf(" ");
  return `${(lastSpace > maxLength * 0.55 ? clipped.slice(0, lastSpace) : clipped).trimEnd()}…`;
}

export const ACTIVE_RUN_STATUSES = [
  "accepted",
  "queued",
  "running",
  "waiting",
  "retrying",
  "paused",
] as const;

export function isActiveRunStatus(status: string | null | undefined): boolean {
  return Boolean(status && (ACTIVE_RUN_STATUSES as readonly string[]).includes(status));
}

export interface ChatCursor {
  activityAt: string;
  id: string;
}

export function encodeChatCursor(cursor: ChatCursor): string {
  return Buffer.from(JSON.stringify({ u: cursor.activityAt, i: cursor.id }), "utf8").toString("base64url");
}

export function decodeChatCursor(value: string): ChatCursor | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as {
      u?: unknown;
      i?: unknown;
    };
    if (typeof parsed.u !== "string" || typeof parsed.i !== "string" || !parsed.u || !parsed.i) {
      return undefined;
    }
    if (Number.isNaN(Date.parse(parsed.u))) return undefined;
    return { activityAt: parsed.u, id: parsed.i };
  } catch {
    return undefined;
  }
}

export interface ChatModelInput {
  model: string;
  connectionId?: string | null;
  /** Omitted means automatic: use the provider/model default. */
  reasoningEffort?: string;
}

export function normalizeChatModelInput(
  value: unknown,
): ChatModelInput | undefined | "invalid" {
  if (value === null) return undefined;
  if (typeof value === "string") {
    const model = value.trim();
    if (!model || model.length > 200) return "invalid";
    return { model };
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as { model?: unknown; connectionId?: unknown; reasoningEffort?: unknown };
    if (typeof record.model !== "string") return "invalid";
    const model = record.model.trim();
    if (!model || model.length > 200) return "invalid";
    if (record.connectionId !== undefined && record.connectionId !== null && typeof record.connectionId !== "string") {
      return "invalid";
    }
    if (
      record.reasoningEffort !== undefined &&
      record.reasoningEffort !== null &&
      typeof record.reasoningEffort !== "string"
    ) {
      return "invalid";
    }
    let reasoningEffort: string | undefined;
    if (typeof record.reasoningEffort === "string") {
      const effort = record.reasoningEffort.trim();
      if (!effort || effort.length > 64) return "invalid";
      reasoningEffort = effort;
    }
    const connectionId =
      typeof record.connectionId === "string" && record.connectionId.trim()
        ? record.connectionId.trim().slice(0, 200)
        : null;
    return {
      model,
      ...(connectionId ? { connectionId } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }
  return "invalid";
}
