import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  ChannelAdapterError,
  channelAttachmentSchema,
  channelButtonsSchema,
  channelInboundEventSchema,
  containsControlCharacter,
  resolveExpectedInboundAssetId,
  type ChannelAttachment,
  type ChannelInboundContext,
  type ChannelInboundEvent,
  type ChannelProviderAdapter,
  type ChannelProviderContext,
  type ChannelSendRequest,
  type ChannelSendResult,
  type ChannelTypingRequest,
  type ChannelTypingResult,
  type ChannelWebhookRequest,
} from "./contracts.js";

const object = (value: unknown): Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const string = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;
const invalid = () => new ChannelAdapterError("WHATSAPP_REQUEST_INVALID", "rejected", 400);

function timestamp(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{1,13}$/.test(value)) return null;
  const date = new Date(Number(value) * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizeMessage(
  raw: unknown,
  assetId: string,
  echo: boolean,
): ChannelInboundEvent | undefined {
  const message = object(raw);
  const senderId = string(message.from);
  const recipient = echo ? string(message.to) : senderId;
  const providerMessageId = string(message.id);
  if (!senderId || !recipient || !providerMessageId) throw invalid();
  let text = string(object(message.text).body);
  const attachments: ChannelAttachment[] = [];
  for (const [field, kind] of [
    ["image", "image"],
    ["sticker", "image"],
    ["audio", "audio"],
    ["video", "video"],
    ["document", "document"],
  ] as const) {
    if (message.type !== field) continue;
    const media = object(message[field]);
    const mediaId = string(media.id);
    if (!mediaId) throw invalid();
    attachments.push({
      kind,
      providerMediaId: mediaId,
      ...(string(media.mime_type) ? { mimeType: media.mime_type } : {}),
      ...(string(media.filename) ? { fileName: media.filename } : {}),
    });
    text = string(media.caption);
  }
  if (message.type === "interactive") {
    const button = object(
      object(message.interactive).button_reply ?? object(message.interactive).list_reply,
    );
    const id = string(button.id);
    if (!id) throw invalid();
    text = string(button.title) ?? id;
  } else if (message.type === "button") {
    text = string(object(message.button).text) ?? string(object(message.button).payload);
  }
  if (!text && !attachments.length) return undefined;
  return {
    kind: "message",
    assetId,
    eventId: providerMessageId,
    externalConversationId: recipient,
    privateChat: !echo && /^\d{1,32}$/.test(senderId),
    senderLabel: senderId,
    senderId,
    providerMessageId,
    occurredAt: timestamp(message.timestamp),
    ...(text ? { text } : {}),
    attachments,
    echo,
    ...(string(object(message.context).id)
      ? { replyToProviderMessageId: message.context.id }
      : {}),
  };
}

export function normalizeWhatsapp(
  payload: unknown,
  context?: ChannelInboundContext,
): ChannelInboundEvent[] {
  if (context?.routing && context.routing.kind !== "whatsapp") {
    throw new ChannelAdapterError("CHANNEL_ROUTING_KIND_MISMATCH", "rejected", 403);
  }
  const expectedAssetId = resolveExpectedInboundAssetId(context);
  const events: ChannelInboundEvent[] = [];
  if (object(payload).object !== "whatsapp_business_account") return events;
  for (const entry of array(object(payload).entry)) {
    for (const change of array(object(entry).changes)) {
      const value = object(object(change).value);
      const assetId = string(object(value.metadata).phone_number_id);
      if (!assetId) {
        if (array(value.messages).length || array(value.statuses).length) throw invalid();
        continue;
      }
      if (expectedAssetId !== undefined && expectedAssetId !== assetId) {
        throw new ChannelAdapterError("WHATSAPP_ASSET_MISMATCH", "rejected", 403);
      }
      for (const rawMessage of array(value.messages)) {
        const event = normalizeMessage(
          rawMessage,
          assetId,
          object(change).field === "smb_message_echoes" ||
            object(rawMessage).echo === true ||
            object(rawMessage).is_echo === true,
        );
        if (event) events.push(event);
      }
      for (const rawMessage of array(value.message_echoes)) {
        const event = normalizeMessage(rawMessage, assetId, true);
        if (event) events.push(event);
      }
      for (const rawStatus of array(value.statuses)) {
        const status = object(rawStatus);
        const providerMessageId = string(status.id);
        const recipient = string(status.recipient_id);
        if (!["sent", "delivered", "read", "failed"].includes(status.status)) continue;
        if (!providerMessageId || !recipient) throw invalid();
        events.push({
          kind: "receipt",
          assetId,
          eventId: `receipt:${createHash("sha256")
            .update(
              JSON.stringify([
                assetId,
                providerMessageId,
                status.status,
                status.timestamp ?? null,
              ]),
            )
            .digest("hex")}`,
          externalConversationId: recipient,
          senderId: recipient,
          providerMessageId,
          occurredAt: timestamp(status.timestamp),
          attachments: [],
          echo: false,
          status: status.status,
          ...(object(array(status.errors)[0]).code !== undefined
            ? { errorCode: String(object(array(status.errors)[0]).code) }
            : {}),
        });
      }
    }
  }
  return events.map((event) => {
    const parsed = channelInboundEventSchema.safeParse(event);
    if (!parsed.success) throw invalid();
    return parsed.data;
  });
}

function checkWhatsappRouting(
  request: { assetId: string },
  context: ChannelProviderContext,
): string {
  if (context.routing && context.routing.kind !== "whatsapp") {
    throw new ChannelAdapterError("CHANNEL_ROUTING_KIND_MISMATCH", "rejected", 403);
  }
  if (
    context.routing?.kind === "whatsapp" &&
    context.routing.phoneNumberId !== request.assetId
  ) {
    throw new ChannelAdapterError("WHATSAPP_ASSET_MISMATCH", "rejected", 403);
  }
  const apiVersion = context.apiVersion ?? context.routing?.apiVersion;
  if (!/^v\d{1,3}\.\d{1,2}$/.test(apiVersion ?? "") || context.mode === "instagram_login") {
    throw new ChannelAdapterError("WHATSAPP_VERSION_REQUIRED", "rejected", 400);
  }
  return apiVersion!;
}

function mediaPayload(attachment: ChannelAttachment): Record<string, string> {
  if (Boolean(attachment.providerMediaId) === Boolean(attachment.url)) throw invalid();
  let value: Record<string, string>;
  if (attachment.providerMediaId && !containsControlCharacter(attachment.providerMediaId)) {
    value = { id: attachment.providerMediaId };
  } else {
    try {
      const url = new URL(attachment.url!);
      if (url.protocol !== "https:" || url.username || url.password || url.hash) throw invalid();
      value = { link: url.href };
    } catch {
      throw invalid();
    }
  }
  if (attachment.kind === "document" && attachment.fileName) value.filename = attachment.fileName;
  return value;
}

async function postWhatsapp(
  assetId: string,
  apiVersion: string,
  body: unknown,
  context: ChannelProviderContext,
): Promise<unknown> {
  let serialized: string;
  try {
    serialized = JSON.stringify(body);
  } catch {
    throw invalid();
  }
  if (context.signal?.aborted) {
    throw new ChannelAdapterError("WHATSAPP_CANCELLED", "rejected", 409);
  }
  let response: Response;
  try {
    response = await context.fetch(
      `https://graph.facebook.com/${apiVersion}/${assetId}/messages`,
      {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${context.credential}`,
          "content-type": "application/json",
        },
        body: serialized,
        signal: context.signal,
      },
    );
  } catch {
    throw new ChannelAdapterError("WHATSAPP_OUTCOME_UNKNOWN", "unknown");
  }
  if (response.redirected) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancellation failures on an already redirected response.
    }
    throw new ChannelAdapterError("WHATSAPP_RESPONSE_INVALID", "unknown");
  }
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancellation failures on an error response.
    }
    const retry = response.headers.get("retry-after");
    const retryMs = retry && /^\d{1,5}$/.test(retry) ? Number(retry) * 1000 : undefined;
    throw new ChannelAdapterError(
      "WHATSAPP_PROVIDER_ERROR",
      response.status >= 400 && response.status < 500 && response.status !== 408
        ? "rejected"
        : "unknown",
      response.status,
      retryMs,
    );
  }
  try {
    return await response.json();
  } catch {
    throw new ChannelAdapterError("WHATSAPP_RESPONSE_INVALID", "unknown");
  }
}

export async function sendWhatsapp(
  request: ChannelSendRequest,
  context: ChannelProviderContext,
): Promise<ChannelSendResult> {
  const apiVersion = checkWhatsappRouting(request, context);
  if (
    !/^\d{1,32}$/.test(request.assetId) ||
    !/^\+?\d{1,32}$/.test(request.recipientId) ||
    !context.credential ||
    /[\r\n]/.test(context.credential) ||
    typeof context.fetch !== "function" ||
    typeof request.text !== "string" ||
    (request.attachments !== undefined && !Array.isArray(request.attachments)) ||
    (request.attachments?.length ?? 0) > 1
  ) {
    throw invalid();
  }
  const body: Record<string, unknown> = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: request.recipientId,
  };
  if (request.replyToProviderMessageId) {
    if (containsControlCharacter(request.replyToProviderMessageId)) throw invalid();
    body.context = { message_id: request.replyToProviderMessageId };
  }
  const attachment = request.attachments?.[0];
  if (request.buttons) {
    const parsed = channelButtonsSchema.safeParse(request.buttons);
    if (
      !parsed.success ||
      request.template ||
      attachment ||
      !request.text.trim() ||
      [...request.text].length > 1024
    ) {
      throw invalid();
    }
    body.type = "interactive";
    body.interactive = {
      type: "button",
      body: { text: request.text },
      action: {
        buttons: parsed.data.map((button) => ({
          type: "reply",
          reply: { id: button.payload, title: button.title },
        })),
      },
    };
  } else if (request.template) {
    if (
      attachment ||
      request.text ||
      !/^[a-z0-9_]{1,512}$/.test(request.template.name) ||
      !/^[A-Za-z0-9_-]{1,32}$/.test(request.template.language) ||
      (request.template.components?.length ?? 0) > 16
    ) {
      throw invalid();
    }
    body.type = "template";
    body.template = {
      name: request.template.name,
      language: { code: request.template.language },
      ...(request.template.components ? { components: request.template.components } : {}),
    };
  } else if (attachment) {
    if (!channelAttachmentSchema.safeParse(attachment).success) throw invalid();
    if (
      !["image", "audio", "video", "document"].includes(attachment.kind) ||
      [...request.text].length > 1024 ||
      (attachment.kind === "audio" && request.text)
    ) {
      throw invalid();
    }
    const media = mediaPayload(attachment);
    if (request.text) media.caption = request.text;
    body.type = attachment.kind;
    body[attachment.kind] = media;
  } else {
    if (!request.text.trim() || [...request.text].length > 4096) throw invalid();
    body.type = "text";
    body.text = { body: request.text };
  }
  const decoded = object(await postWhatsapp(request.assetId, apiVersion, body, context));
  const messages = decoded.messages;
  const messageId =
    Array.isArray(messages) && messages.length === 1
      ? string(object(messages[0]).id)
      : undefined;
  if (!messageId || containsControlCharacter(messageId)) {
    throw new ChannelAdapterError("WHATSAPP_RESPONSE_INVALID", "unknown");
  }
  return { providerMessageId: messageId, status: "accepted" };
}

/** Mark the inbound message read and show a typing indicator. */
export async function sendWhatsappTyping(
  request: ChannelTypingRequest,
  context: ChannelProviderContext,
): Promise<ChannelTypingResult> {
  const apiVersion = checkWhatsappRouting(request, context);
  if (
    !/^\d{1,32}$/.test(request.assetId) ||
    !/^\+?\d{1,32}$/.test(request.recipientId) ||
    !context.credential ||
    /[\r\n]/.test(context.credential) ||
    typeof context.fetch !== "function" ||
    !request.replyToProviderMessageId ||
    request.replyToProviderMessageId.length > 512 ||
    containsControlCharacter(request.replyToProviderMessageId)
  ) {
    throw invalid();
  }
  const body = {
    messaging_product: "whatsapp",
    status: "read",
    message_id: request.replyToProviderMessageId,
    typing_indicator: { type: "text" },
  };
  await postWhatsapp(request.assetId, apiVersion, body, context);
  return { status: "accepted" };
}

export const whatsappAdapter: ChannelProviderAdapter = Object.freeze({
  kind: "whatsapp",
  normalize: normalizeWhatsapp,
  send: sendWhatsapp,
  sendTyping: sendWhatsappTyping,
  verifyWebhook(request: ChannelWebhookRequest) {
    const secret = request.secrets.appSecret;
    const signature = Object.entries(request.headers).find(
      ([key]) => key.toLowerCase() === "x-hub-signature-256",
    )?.[1];
    if (
      !secret ||
      !signature ||
      !/^sha256=[a-fA-F0-9]{64}$/.test(signature) ||
      !timingSafeEqual(
        createHmac("sha256", secret).update(request.rawBody).digest(),
        Buffer.from(signature.slice(7), "hex"),
      )
    ) {
      throw new ChannelAdapterError("WHATSAPP_SIGNATURE_INVALID", "rejected", 403);
    }
  },
  verifyChallenge(
    query: Readonly<Record<string, string | undefined>>,
    verifyToken: string,
  ) {
    if (
      !verifyToken ||
      !query["hub.verify_token"] ||
      query["hub.mode"] !== "subscribe" ||
      !query["hub.challenge"] ||
      !timingSafeEqual(
        createHash("sha256").update(verifyToken).digest(),
        createHash("sha256").update(query["hub.verify_token"]).digest(),
      )
    ) {
      throw new ChannelAdapterError("WHATSAPP_CHALLENGE_INVALID", "rejected", 403);
    }
    return query["hub.challenge"]!;
  },
});
