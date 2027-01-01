import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Database } from "../../../packages/db/src/db.js";
import type { AuthContext } from "../../../packages/core/src/auth.js";
import {
  ChannelError,
  getConversationAnalytics,
  getConversationDetail,
  listConversationMessages,
  listConversations,
  normalizeConversationFilters,
  setConversationArchive,
  updateConversationReview,
  type ConversationFilterInput,
  type ConversationPermissions,
  type ConversationScope,
} from "../../../packages/core/src/channels/index.js";
import {
  legacyDefaultAllowed,
  permissionAllowed,
  requestedScope,
  resolveScope,
  type ResolvedScope,
} from "./scope-access.js";
import { ApiHttpError } from "./contracts.js";

type AuditScoped = (
  executor: { query: (text: string, values?: unknown[]) => Promise<unknown> },
  auth: { tenantId: string; principalId: string },
  scope: ResolvedScope,
  action: string,
  resourceType: string,
  resourceId?: string,
  metadata?: Record<string, unknown>,
) => Promise<void>;

function singleQueryValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

function parseBooleanQuery(value: unknown, field: string): boolean | undefined {
  const text = singleQueryValue(value);
  if (text === undefined || text === "") return undefined;
  if (text === "true" || text === "1") return true;
  if (text === "false" || text === "0") return false;
  throw new ApiHttpError(400, "INVALID_QUERY", `${field} must be true or false.`, {
    fieldPath: field,
    retryable: false,
  });
}

function parsePositiveIntQuery(value: unknown, field: string): number | undefined {
  const text = singleQueryValue(value);
  if (text === undefined || text === "") return undefined;
  if (!/^\d+$/.test(text)) {
    throw new ApiHttpError(400, "INVALID_PAGINATION_LIMIT", `${field} must be a positive integer.`, {
      fieldPath: field,
      retryable: false,
    });
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new ApiHttpError(400, "INVALID_PAGINATION_LIMIT", `${field} must be a positive integer.`, {
      fieldPath: field,
      retryable: false,
    });
  }
  return parsed;
}

function queryFilters(request: FastifyRequest): ConversationFilterInput {
  const query = (request.query ?? {}) as Record<string, unknown>;
  const flaggedRaw = parseBooleanQuery(query.flagged, "flagged");
  return {
    agentId: singleQueryValue(query.agentId) ?? null,
    channelKind: (singleQueryValue(query.channelKind) ?? null) as ConversationFilterInput["channelKind"],
    channelId: singleQueryValue(query.channelId) ?? null,
    from: singleQueryValue(query.from) ?? null,
    to: singleQueryValue(query.to) ?? null,
    automationStatus: (singleQueryValue(query.status) ?? null) as ConversationFilterInput["automationStatus"],
    deliveryFailed: parseBooleanQuery(query.deliveryFailed, "deliveryFailed") === true,
    awaitingResponse:
      parseBooleanQuery(query.awaitingResponse, "awaitingResponse") === true ||
      parseBooleanQuery(query.awaiting, "awaiting") === true,
    unanswered: parseBooleanQuery(query.unanswered, "unanswered") === true,
    flagged: flaggedRaw ?? null,
    review: (singleQueryValue(query.review) ?? null) as ConversationFilterInput["review"],
    archived: (singleQueryValue(query.archived) ?? null) as ConversationFilterInput["archived"],
    search: singleQueryValue(query.q) ?? singleQueryValue(query.search) ?? null,
    attention: parseBooleanQuery(query.attention, "attention") === true,
  };
}

function scopeInput(scope: ResolvedScope): ConversationScope {
  return {
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    legacyDefault: legacyDefaultAllowed(scope),
  };
}

function permissionsFor(auth: AuthContext, scope: ResolvedScope): ConversationPermissions {
  const grants = scope.via === "operator-grant" ? scope.grantPermissions : auth.grants ?? [];
  const admin =
    scope.via !== "operator-grant" &&
    !auth.scopedGrants &&
    (auth.role === "admin" || grants.includes("*"));
  const can = (permission: string) => admin || permissionAllowed(grants, permission);
  return {
    read: can("sessions:read"),
    manage: can("sessions:write"),
    inspectRuns: can("runs:read"),
  };
}

function conversationError(error: unknown): never {
  if (error instanceof ChannelError) {
    const details =
      error.details && Object.keys(error.details).length > 0 ? error.details : undefined;
    throw new ApiHttpError(error.statusCode, error.code, error.message, {
      retryable: error.retryable,
      ...(error.fieldPath !== undefined ? { fieldPath: error.fieldPath } : {}),
      ...(details !== undefined ? { details } : {}),
    });
  }
  throw error;
}

function requireConversationRead(permissions: ConversationPermissions): void {
  if (!permissions.read) {
    throw new ApiHttpError(
      403,
      "FORBIDDEN",
      "sessions:read grant is required to view customer conversations.",
      { retryable: false },
    );
  }
}

function requireConversationManage(permissions: ConversationPermissions): void {
  if (!permissions.manage) {
    throw new ApiHttpError(
      403,
      "FORBIDDEN",
      "sessions:write grant is required to manage customer conversations.",
      { retryable: false },
    );
  }
}

export function registerConversationRoutes(
  app: FastifyInstance,
  deps: { db: Database; auditScoped: AuditScoped },
): void {
  app.get("/v1/conversations", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:read", requestedScope(request));
    const permissions = permissionsFor(auth, scope);
    requireConversationRead(permissions);
    try {
      const evaluatedAt = new Date();
      const filters = normalizeConversationFilters(queryFilters(request), evaluatedAt);
      const query = (request.query ?? {}) as Record<string, unknown>;
      const limit = parsePositiveIntQuery(query.limit, "limit");
      const cursor = singleQueryValue(query.cursor) ?? null;
      return await listConversations(deps.db, {
        scope: scopeInput(scope),
        filters,
        permissions,
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
        evaluatedAt,
      });
    } catch (error) {
      return conversationError(error);
    }
  });

  app.get("/v1/conversations/analytics", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:read", requestedScope(request));
    const permissions = permissionsFor(auth, scope);
    requireConversationRead(permissions);
    try {
      const evaluatedAt = new Date();
      const filters = normalizeConversationFilters(queryFilters(request), evaluatedAt);
      const query = (request.query ?? {}) as Record<string, unknown>;
      const groupByRaw = singleQueryValue(query.groupBy);
      const groupBy =
        groupByRaw === "hour" ? "hour" : groupByRaw === "day" || groupByRaw === undefined ? "day" : null;
      if (groupBy === null) {
        throw new ApiHttpError(400, "INVALID_GROUP_BY", "groupBy must be day or hour.", {
          fieldPath: "groupBy",
          retryable: false,
        });
      }
      return await getConversationAnalytics(deps.db, {
        scope: scopeInput(scope),
        filters,
        permissions,
        evaluatedAt,
        groupBy,
      });
    } catch (error) {
      return conversationError(error);
    }
  });

  app.get("/v1/conversations/:id", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:read", requestedScope(request));
    const permissions = permissionsFor(auth, scope);
    requireConversationRead(permissions);
    const { id } = request.params as { id: string };
    try {
      const conversation = await getConversationDetail(deps.db, {
        scope: scopeInput(scope),
        conversationId: id,
        permissions,
      });
      if (!conversation) {
        throw new ApiHttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.", {
          retryable: false,
        });
      }
      return { conversation, capabilities: conversation.capabilities };
    } catch (error) {
      return conversationError(error);
    }
  });

  app.get("/v1/conversations/:id/messages", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:read", requestedScope(request));
    const permissions = permissionsFor(auth, scope);
    requireConversationRead(permissions);
    const { id } = request.params as { id: string };
    const query = (request.query ?? {}) as Record<string, unknown>;
    try {
      const limit = parsePositiveIntQuery(query.limit, "limit");
      const before = singleQueryValue(query.before) ?? singleQueryValue(query.cursor) ?? null;
      const after = singleQueryValue(query.after) ?? null;
      const result = await listConversationMessages(deps.db, {
        scope: scopeInput(scope),
        conversationId: id,
        permissions,
        ...(limit !== undefined ? { limit } : {}),
        ...(before !== null ? { before } : {}),
        ...(after !== null ? { after } : {}),
      });
      if (!result) {
        throw new ApiHttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.", {
          retryable: false,
        });
      }
      return result;
    } catch (error) {
      return conversationError(error);
    }
  });

  app.patch("/v1/conversations/:id/review", async (request) => {
    const auth = request.auth!;
    const scope = await resolveScope(deps.db, auth, "sessions:write", requestedScope(request));
    const permissions = permissionsFor(auth, scope);
    requireConversationManage(permissions);
    const { id } = request.params as { id: string };
    const rawBody = request.body;
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      throw new ApiHttpError(400, "INVALID_REQUEST", "Request body must be an object.", {
        fieldPath: "body",
        retryable: false,
      });
    }
    const body = rawBody as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (key !== "flagged" && key !== "reviewed") {
        throw new ApiHttpError(400, "INVALID_REQUEST", `Unknown field "${key}".`, {
          fieldPath: key,
          retryable: false,
        });
      }
    }
    if (body.flagged !== undefined && typeof body.flagged !== "boolean") {
      throw new ApiHttpError(400, "INVALID_REQUEST", "flagged must be a boolean.", {
        fieldPath: "flagged",
        retryable: false,
      });
    }
    if (body.reviewed !== undefined && typeof body.reviewed !== "boolean") {
      throw new ApiHttpError(400, "INVALID_REQUEST", "reviewed must be a boolean.", {
        fieldPath: "reviewed",
        retryable: false,
      });
    }
    if (body.flagged === undefined && body.reviewed === undefined) {
      throw new ApiHttpError(400, "INVALID_REQUEST", "Provide flagged and/or reviewed.", {
        fieldPath: "flagged",
        retryable: false,
      });
    }
    try {
      const mutation = await updateConversationReview(deps.db, {
        scope: scopeInput(scope),
        conversationId: id,
        principalId: auth.principalId,
        ...(body.flagged !== undefined ? { flagged: body.flagged as boolean } : {}),
        ...(body.reviewed !== undefined ? { reviewed: body.reviewed as boolean } : {}),
      });
      if (body.flagged !== undefined) {
        await deps.auditScoped(
          deps.db,
          auth,
          scope,
          "conversation.flag",
          "channel_conversation",
          id,
          {
            flagged: mutation.flagged,
          },
        );
      }
      if (body.reviewed !== undefined) {
        await deps.auditScoped(
          deps.db,
          auth,
          scope,
          "conversation.review",
          "channel_conversation",
          id,
          {
            reviewed: mutation.reviewed,
            reviewedThroughSequence: mutation.reviewedThroughSequence,
          },
        );
      }
      const conversation = await getConversationDetail(deps.db, {
        scope: scopeInput(scope),
        conversationId: id,
        permissions,
      });
      if (!conversation) {
        throw new ApiHttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.", {
          retryable: false,
        });
      }
      return { conversation, capabilities: conversation.capabilities };
    } catch (error) {
      return conversationError(error);
    }
  });

  for (const [path, archived, action] of [
    ["/v1/conversations/:id/archive", true, "conversation.archive"],
    ["/v1/conversations/:id/restore", false, "conversation.restore"],
  ] as const) {
    app.post(path, async (request) => {
      const auth = request.auth!;
      const scope = await resolveScope(deps.db, auth, "sessions:write", requestedScope(request));
      const permissions = permissionsFor(auth, scope);
      requireConversationManage(permissions);
      const { id } = request.params as { id: string };
      try {
        const mutation = await setConversationArchive(deps.db, {
          scope: scopeInput(scope),
          conversationId: id,
          principalId: auth.principalId,
          archived,
        });
        await deps.auditScoped(deps.db, auth, scope, action, "channel_conversation", id, {
          archived: mutation.archived,
        });
        const conversation = await getConversationDetail(deps.db, {
          scope: scopeInput(scope),
          conversationId: id,
          permissions,
        });
        if (!conversation) {
          throw new ApiHttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.", {
            retryable: false,
          });
        }
        return { conversation, capabilities: conversation.capabilities };
      } catch (error) {
        return conversationError(error);
      }
    });
  }
}
