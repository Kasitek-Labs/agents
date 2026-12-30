import type {
  ChannelInboundContext,
  ChannelProviderAdapter,
  ChannelProviderContext,
  ChannelSendRequest,
  ChannelTypingRequest,
} from "../contracts.js";
import { normalizeMetaWebhook } from "./normalize.js";
import { sendMetaMessage, sendMetaTyping } from "./send.js";
import { verifyMetaChallenge, verifyMetaWebhook } from "./security.js";

function adapter(kind: "facebook" | "instagram"): ChannelProviderAdapter {
  return Object.freeze({
    kind,
    verifyWebhook: verifyMetaWebhook,
    verifyChallenge: verifyMetaChallenge,
    normalize: (payload: unknown, context?: ChannelInboundContext) =>
      normalizeMetaWebhook(kind, payload, context),
    send: (request: ChannelSendRequest, context: ChannelProviderContext) =>
      sendMetaMessage(kind, request, context),
    sendTyping: (request: ChannelTypingRequest, context: ChannelProviderContext) =>
      sendMetaTyping(kind, request, context),
  });
}

export const facebookChannelAdapter = adapter("facebook");
export const instagramChannelAdapter = adapter("instagram");

export { normalizeMetaWebhook } from "./normalize.js";
export { sendMetaMessage, sendMetaTyping } from "./send.js";
export { verifyMetaChallenge, verifyMetaWebhook } from "./security.js";
