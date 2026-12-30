import {
  ChannelAdapterError,
  channelAttachmentSchema,
  channelButtonsSchema,
  containsControlCharacter,
  type ChannelProviderContext,
  type ChannelSendRequest,
  type ChannelSendResult,
  type ChannelTypingRequest,
  type ChannelTypingResult,
  type InstagramRoutingConfig,
} from "../contracts.js";

const field = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 512 &&
  !containsControlCharacter(value);

function rejected(code: string): never {
  throw new ChannelAdapterError(code, "rejected", 400);
}

function retryAfter(response: Response): number | undefined {
  const value = response.headers.get("retry-after");
  if (!value || !/^\d+$/.test(value)) return undefined;
  const milliseconds = Number(value) * 1000;
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

function resolveMetaRequest(
  kind: "facebook" | "instagram",
  request: { assetId: string; recipientId: string },
  context: ChannelProviderContext,
): { apiVersion: string; direct: boolean; senderAsset: string } {
  if (!context.credential?.trim() || /[\r\n]/.test(context.credential) || !context.fetch) {
    rejected("CHANNEL_CREDENTIAL_REQUIRED");
  }
  const routing = context.routing;
  if (routing && routing.kind !== kind) {
    throw new ChannelAdapterError("CHANNEL_ROUTING_KIND_MISMATCH", "rejected", 403);
  }
  if (routing?.kind === "facebook" && routing.pageId !== request.assetId) {
    throw new ChannelAdapterError("CHANNEL_ASSET_MISMATCH", "rejected", 403);
  }
  if (routing?.kind === "instagram" && routing.accountId !== request.assetId) {
    throw new ChannelAdapterError("CHANNEL_ASSET_MISMATCH", "rejected", 403);
  }
  const apiVersion = context.apiVersion ?? routing?.apiVersion;
  if (!apiVersion || !/^v\d+\.\d+$/.test(apiVersion)) {
    rejected("CHANNEL_API_VERSION_REQUIRED");
  }
  if (!field(request.assetId) || !field(request.recipientId)) {
    rejected("CHANNEL_SEND_INVALID");
  }
  const routingMode =
    routing?.kind === "instagram" || routing?.kind === "facebook" ? routing.mode : undefined;
  if (routingMode && context.mode && context.mode !== routingMode) {
    throw new ChannelAdapterError("CHANNEL_ROUTING_CONFIG_INVALID", "rejected", 400);
  }
  const mode = context.mode ?? routingMode;
  if (
    (mode !== "meta" && mode !== "instagram_login") ||
    (kind === "facebook" && mode !== "meta")
  ) {
    rejected("CHANNEL_AUTH_MODE_INVALID");
  }
  const direct = mode === "instagram_login";
  const routingPageId =
    routing?.kind === "instagram" ? (routing as InstagramRoutingConfig).pageId : undefined;
  if (
    routing?.kind === "instagram" &&
    routing.mode === "meta" &&
    context.pageId &&
    context.pageId !== routing.pageId
  ) {
    throw new ChannelAdapterError("CHANNEL_ROUTING_CONFIG_INVALID", "rejected", 400);
  }
  const pageId = routingPageId ?? context.pageId;
  const senderAsset = kind === "instagram" && !direct ? pageId : request.assetId;
  if (!field(senderAsset)) rejected("CHANNEL_PAGE_BINDING_REQUIRED");
  return { apiVersion, direct, senderAsset: senderAsset! };
}

function classifyMetaError(response: Response, error: Record<string, unknown>): never {
  const code =
    response.status === 401 || error.code === 190
      ? "CHANNEL_AUTHENTICATION_FAILED"
      : response.status === 403 || error.code === 10 || error.code === 200
        ? "CHANNEL_PERMISSION_DENIED"
        : response.status === 429 || [4, 17, 32, 613].includes(Number(error.code))
          ? "CHANNEL_RATE_LIMITED"
          : response.status === 404
            ? "CHANNEL_ASSET_UNAVAILABLE"
            : "CHANNEL_PROVIDER_REJECTED";
  throw new ChannelAdapterError(
    code,
    response.status >= 500 || response.status === 408 || response.status < 400
      ? "unknown"
      : "rejected",
    response.status,
    retryAfter(response),
  );
}

async function decodeMetaResponse(response: Response): Promise<Record<string, unknown>> {
  if (response.redirected) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancellation failures on an already redirected response.
    }
    throw new ChannelAdapterError("CHANNEL_RESPONSE_INVALID", "unknown");
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    if (response.ok) {
      throw new ChannelAdapterError("CHANNEL_RESPONSE_INVALID", "unknown", response.status);
    }
    payload = {};
  }
  const data =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  if (!response.ok || data.error) {
    const error =
      data.error && typeof data.error === "object"
        ? (data.error as Record<string, unknown>)
        : {};
    classifyMetaError(response, error);
  }
  return data;
}

async function postMeta(
  destination: string,
  body: unknown,
  context: ChannelProviderContext,
): Promise<Record<string, unknown>> {
  if (context.signal?.aborted) {
    throw new ChannelAdapterError("CHANNEL_CANCELLED_BEFORE_DISPATCH", "rejected", 409);
  }
  let response: Response;
  try {
    response = await context.fetch(destination, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${context.credential}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: context.signal,
    });
  } catch (error) {
    if (error instanceof ChannelAdapterError) throw error;
    throw new ChannelAdapterError("CHANNEL_SEND_OUTCOME_UNKNOWN", "unknown");
  }
  return decodeMetaResponse(response);
}

/** One call is one provider message; durable splitting and reconciliation belong to delivery. */
export async function sendMetaMessage(
  kind: "facebook" | "instagram",
  request: ChannelSendRequest,
  context: ChannelProviderContext,
): Promise<ChannelSendResult> {
  const { apiVersion, direct, senderAsset } = resolveMetaRequest(kind, request, context);
  if (
    request.replyToProviderMessageId !== undefined &&
    !field(request.replyToProviderMessageId)
  ) {
    rejected("CHANNEL_SEND_INVALID");
  }
  if (context.messageTag && (kind !== "instagram" || !direct || context.messageTag !== "HUMAN_AGENT")) {
    rejected("CHANNEL_MESSAGE_TAG_UNSUPPORTED");
  }
  if (context.messageTag && (request.attachments?.length || request.buttons || request.template)) {
    rejected("CHANNEL_HUMAN_SUPPORT_TEXT_ONLY");
  }
  if (request.template) rejected("CHANNEL_TEMPLATE_UNSUPPORTED");
  const attachments = request.attachments ?? [];
  const text = request.text;
  if (
    typeof text !== "string" ||
    attachments.length > 1 ||
    (attachments.length && text.length) ||
    (!attachments.length && !text.trim())
  ) {
    rejected("CHANNEL_SEND_COMBINATION_UNSUPPORTED");
  }
  const message: Record<string, unknown> = {};
  if (request.buttons) {
    const parsed = channelButtonsSchema.safeParse(request.buttons);
    if (!parsed.success || attachments.length) rejected("CHANNEL_BUTTONS_INVALID");
    message.quick_replies = parsed.data.map((button) => ({
      content_type: "text",
      title: button.title,
      payload: button.payload,
    }));
  }
  if (attachments.length) {
    const parsed = channelAttachmentSchema.safeParse(attachments[0]);
    if (!parsed.success) rejected("CHANNEL_ATTACHMENT_INVALID");
    const attachment = parsed.data;
    if (kind === "instagram" && attachment.kind === "document") {
      rejected("CHANNEL_ATTACHMENT_UNSUPPORTED");
    }
    if (Boolean(attachment.url) === Boolean(attachment.providerMediaId)) {
      rejected("CHANNEL_ATTACHMENT_SOURCE_INVALID");
    }
    if (attachment.url) {
      let url: URL;
      try {
        url = new URL(attachment.url);
      } catch {
        rejected("CHANNEL_ATTACHMENT_URL_INVALID");
      }
      if (url!.protocol !== "https:" || url!.username || url!.password || url!.hash) {
        rejected("CHANNEL_ATTACHMENT_URL_INVALID");
      }
    }
    if (direct && attachment.providerMediaId) {
      rejected("CHANNEL_ATTACHMENT_REUSE_UNSUPPORTED");
    }
    message.attachment = {
      type: attachment.kind === "document" ? "file" : attachment.kind,
      payload: attachment.url
        ? { url: attachment.url }
        : { attachment_id: attachment.providerMediaId },
    };
  } else {
    message.text = text;
  }
  if (request.replyToProviderMessageId) {
    message.reply_to = { mid: request.replyToProviderMessageId };
  }
  const body = {
    recipient: { id: request.recipientId },
    ...(!direct ? { messaging_type: "RESPONSE" } : {}),
    message,
    ...(context.messageTag ? { tag: context.messageTag } : {}),
  };
  const destination = `https://${direct ? "graph.instagram.com" : "graph.facebook.com"}/${apiVersion}/${encodeURIComponent(senderAsset)}/messages`;
  const data = await postMeta(destination, body, context);
  if (data.recipient_id !== undefined && data.recipient_id !== request.recipientId) {
    throw new ChannelAdapterError("CHANNEL_RESPONSE_SCOPE_MISMATCH", "unknown");
  }
  return field(data.message_id)
    ? { providerMessageId: data.message_id, status: "accepted" }
    : { providerMessageId: null, status: "unknown" };
}

/** Meta typing indicators use the sender_action message edge. */
export async function sendMetaTyping(
  kind: "facebook" | "instagram",
  request: ChannelTypingRequest,
  context: ChannelProviderContext,
): Promise<ChannelTypingResult> {
  const { apiVersion, direct, senderAsset } = resolveMetaRequest(kind, request, context);
  const body = {
    recipient: { id: request.recipientId },
    sender_action: "typing_on",
  };
  const destination = `https://${direct ? "graph.instagram.com" : "graph.facebook.com"}/${apiVersion}/${encodeURIComponent(senderAsset)}/messages`;
  const data = await postMeta(destination, body, context);
  if (data.recipient_id !== undefined && data.recipient_id !== request.recipientId) {
    throw new ChannelAdapterError("CHANNEL_RESPONSE_SCOPE_MISMATCH", "unknown");
  }
  return { status: "accepted" };
}
