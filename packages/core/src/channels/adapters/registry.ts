import {
  ChannelAdapterError,
  type ChannelProviderAdapter,
  type MessagingChannelKind,
} from "./contracts.js";
import { facebookChannelAdapter, instagramChannelAdapter } from "./meta/index.js";
import { telegramAdapter } from "./telegram.js";
import { whatsappAdapter } from "./whatsapp.js";

const messagingAdapters: Readonly<Record<MessagingChannelKind, ChannelProviderAdapter>> =
  Object.freeze({
    whatsapp: whatsappAdapter,
    facebook: facebookChannelAdapter,
    instagram: instagramChannelAdapter,
    telegram: telegramAdapter,
  });

export function messagingChannelAdapter(
  kind: MessagingChannelKind | "website",
): ChannelProviderAdapter {
  const adapter = messagingAdapters[kind as MessagingChannelKind];
  if (!adapter) {
    throw new ChannelAdapterError("CHANNEL_KIND_UNSUPPORTED", "rejected", 400);
  }
  return adapter;
}
