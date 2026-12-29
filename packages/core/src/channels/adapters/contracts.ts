import { z } from "zod";

export const MESSAGING_CHANNEL_KINDS = [
  "whatsapp",
  "facebook",
  "instagram",
  "telegram",
] as const;
export type MessagingChannelKind = (typeof MESSAGING_CHANNEL_KINDS)[number];
export const messagingChannelKindSchema = z.enum(MESSAGING_CHANNEL_KINDS);

export function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const externalId = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !containsControlCharacter(value), "Must not contain control characters");

export const channelAttachmentSchema = z.strictObject({
  kind: z.enum(["image", "audio", "video", "document"]),
  providerType: z.string().max(64).optional(),
  providerMediaId: externalId.optional(),
  url: z.url().optional(),
  mimeType: z.string().max(128).optional(),
  fileName: z.string().max(256).optional(),
});
export type ChannelAttachment = z.infer<typeof channelAttachmentSchema>;

/**
 * Normalized inbound boundary shared by all messaging providers. Durable
 * delivery owns deduplication, conversation resolution and echo skipping; this
 * contract keeps provider facts intact without any legacy task/intake state.
 */
export const channelInboundEventSchema = z.strictObject({
  kind: z.enum(["message", "receipt"]),
  assetId: externalId,
  eventId: externalId,
  externalConversationId: externalId,
  senderId: externalId,
  privateChat: z.boolean().optional(),
  senderLabel: externalId.optional(),
  occurredAt: z.iso.datetime().nullable(),
  providerMessageId: externalId.nullable(),
  text: z.string().max(32768).optional(),
  attachments: z.array(channelAttachmentSchema).max(16).default([]),
  replyToProviderMessageId: externalId.optional(),
  echo: z.boolean().default(false),
  status: z.enum(["accepted", "sent", "delivered", "read", "failed"]).optional(),
  receiptWatermark: z.string().max(128).optional(),
  errorCode: z.string().max(128).optional(),
});
export type ChannelInboundEvent = z.infer<typeof channelInboundEventSchema>;

/** True only for inbound customer messages that should enter delivery. */
export function isInboundMessageDeliverable(
  event: Pick<ChannelInboundEvent, "kind" | "echo">,
): boolean {
  return event.kind === "message" && !event.echo;
}

const apiVersion = z.string().regex(/^v\d{1,3}\.\d{1,2}$/, "Expected a Graph API version such as v24.0");
const numericId = externalId.refine((value) => /^\d{1,32}$/.test(value), "Expected a numeric provider id");

/**
 * Provider account routing configuration for a channel. It keeps the provider
 * asset identity (and Meta auth mode / linked Page) in one validated object so
 * inbound events and outbound calls can be bound to the configured account.
 */
export const whatsappRoutingConfigSchema = z.strictObject({
  kind: z.literal("whatsapp"),
  phoneNumberId: numericId,
  apiVersion: apiVersion.optional(),
});
export const facebookRoutingConfigSchema = z.strictObject({
  kind: z.literal("facebook"),
  pageId: externalId,
  mode: z.literal("meta").default("meta"),
  apiVersion: apiVersion.optional(),
});
export const instagramRoutingConfigSchema = z.strictObject({
  kind: z.literal("instagram"),
  accountId: externalId,
  mode: z.enum(["meta", "instagram_login"]).default("meta"),
  pageId: externalId.optional(),
  apiVersion: apiVersion.optional(),
});
export const telegramRoutingConfigSchema = z.strictObject({
  kind: z.literal("telegram"),
  botId: numericId,
});
export const messagingRoutingConfigSchema = z
  .discriminatedUnion("kind", [
    whatsappRoutingConfigSchema,
    facebookRoutingConfigSchema,
    instagramRoutingConfigSchema,
    telegramRoutingConfigSchema,
  ])
  .superRefine((value, context) => {
    if (value.kind === "instagram" && value.mode === "meta" && !value.pageId) {
      context.addIssue({
        code: "custom",
        path: ["pageId"],
        message: "pageId is required for Instagram Page-linked Messenger mode.",
      });
    }
  });
export type MessagingRoutingConfig = z.infer<typeof messagingRoutingConfigSchema>;
export type WhatsappRoutingConfig = z.infer<typeof whatsappRoutingConfigSchema>;
export type FacebookRoutingConfig = z.infer<typeof facebookRoutingConfigSchema>;
export type InstagramRoutingConfig = z.infer<typeof instagramRoutingConfigSchema>;
export type TelegramRoutingConfig = z.infer<typeof telegramRoutingConfigSchema>;

export class ChannelAdapterError extends Error {
  constructor(
    readonly code: string,
    readonly outcome: "rejected" | "unknown",
    readonly status = 502,
    readonly retryAfterMs?: number,
  ) {
    super(code);
    this.name = "ChannelAdapterError";
  }
}

export function parseMessagingRoutingConfig(
  kind: MessagingChannelKind,
  raw: unknown,
): MessagingRoutingConfig {
  const parsed = messagingRoutingConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ChannelAdapterError("CHANNEL_ROUTING_CONFIG_INVALID", "rejected", 400);
  }
  if (parsed.data.kind !== kind) {
    throw new ChannelAdapterError("CHANNEL_ROUTING_KIND_MISMATCH", "rejected", 403);
  }
  return parsed.data;
}

export function routingInboundAssetId(routing: MessagingRoutingConfig): string {
  switch (routing.kind) {
    case "whatsapp":
      return routing.phoneNumberId;
    case "facebook":
      return routing.pageId;
    case "instagram":
      return routing.accountId;
    case "telegram":
      return routing.botId;
  }
}

export function resolveExpectedInboundAssetId(
  context?: ChannelInboundContext,
): string | undefined {
  if (!context) return undefined;
  if (context.routing) return routingInboundAssetId(context.routing);
  return context.assetId;
}

export const channelButtonsSchema = z
  .array(
    z.strictObject({
      title: z
        .string()
        .min(1)
        .max(20)
        .refine((value) => !containsControlCharacter(value)),
      payload: z
        .string()
        .min(1)
        .max(64)
        .refine(
          (value) => Buffer.byteLength(value) <= 64 && !containsControlCharacter(value),
        ),
    }),
  )
  .min(1)
  .max(2);

export interface ChannelWebhookRequest {
  rawBody: Uint8Array;
  headers: Readonly<Record<string, string | undefined>>;
  secrets: { appSecret?: string; webhookSecret?: string; verifyToken?: string };
}

export interface ChannelSendRequest {
  assetId: string;
  recipientId: string;
  text: string;
  attachments?: ChannelAttachment[];
  replyToProviderMessageId?: string;
  template?: { name: string; language: string; components?: unknown[] };
  buttons?: { title: string; payload: string }[];
}

export interface ChannelTypingRequest {
  assetId: string;
  recipientId: string;
  /** Provider inbound message id when the provider requires one for typing. */
  replyToProviderMessageId?: string;
}

export interface ChannelInboundContext {
  /** Expected provider asset id derived from the configured channel route. */
  assetId?: string;
  /** Validated provider account routing config, when available. */
  routing?: MessagingRoutingConfig;
}

/** Private invocation data. Callers inject credentials, a bounded fetch and cancellation signal. */
export interface ChannelProviderContext {
  credential: string;
  fetch: typeof globalThis.fetch;
  signal?: AbortSignal;
  mode?: "meta" | "instagram_login";
  apiVersion?: string;
  pageId?: string;
  /** Server-authorized provider policy effect; never accepted from untrusted input. */
  messageTag?: "HUMAN_AGENT";
  routing?: MessagingRoutingConfig;
}

export interface ChannelSendResult {
  providerMessageId: string | null;
  status: "accepted" | "unknown";
}

export interface ChannelTypingResult {
  status: "accepted" | "unknown";
}

export interface ChannelProviderAdapter {
  readonly kind: MessagingChannelKind;
  verifyWebhook(request: ChannelWebhookRequest): void;
  verifyChallenge?(query: Readonly<Record<string, string | undefined>>, verifyToken: string): string;
  normalize(payload: unknown, context?: ChannelInboundContext): ChannelInboundEvent[];
  send(request: ChannelSendRequest, context: ChannelProviderContext): Promise<ChannelSendResult>;
  sendTyping(
    request: ChannelTypingRequest,
    context: ChannelProviderContext,
  ): Promise<ChannelTypingResult>;
}

export { messagingChannelAdapter } from "./registry.js";
