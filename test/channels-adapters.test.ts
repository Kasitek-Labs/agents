import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  ChannelAdapterError,
  facebookChannelAdapter,
  instagramChannelAdapter,
  isInboundMessageDeliverable,
  messagingChannelAdapter,
  normalizeMetaWebhook,
  normalizeTelegram,
  normalizeWhatsapp,
  parseMessagingRoutingConfig,
  sendMetaMessage,
  sendMetaTyping,
  sendTelegram,
  sendTelegramTyping,
  sendWhatsapp,
  sendWhatsappTyping,
  telegramAdapter,
  whatsappAdapter,
  type ChannelProviderContext,
  type ChannelTypingRequest,
  type ChannelSendRequest,
} from "../packages/core/src/channels/adapters/index.js";

function fixture<T = any>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/channels/${name}.json`, import.meta.url), "utf8"),
  ) as T;
}

function mockFetch(response: Response | (() => Response) = () => Response.json({ ok: true })) {
  return vi.fn<typeof globalThis.fetch>(async () =>
    typeof response === "function" ? response() : response,
  );
}

function whatsappContext(
  fetch: typeof globalThis.fetch,
  overrides: Partial<ChannelProviderContext> = {},
): ChannelProviderContext {
  return {
    credential: "synthetic-whatsapp-token",
    apiVersion: "v24.0",
    fetch,
    ...overrides,
  };
}

function metaContext(
  fetch: typeof globalThis.fetch,
  overrides: Partial<ChannelProviderContext> = {},
): ChannelProviderContext {
  return {
    credential: "private-fixture-credential",
    mode: "meta",
    apiVersion: "v99.0",
    fetch,
    ...overrides,
  };
}

function telegramContext(
  fetch: typeof globalThis.fetch,
  overrides: Partial<ChannelProviderContext> = {},
): ChannelProviderContext {
  return {
    credential: "123:synthetic_secret",
    fetch,
    ...overrides,
  };
}

const waRequest: ChannelSendRequest = {
  assetId: "123",
  recipientId: "27820000000",
  text: "Hello",
  replyToProviderMessageId: "wamid.previous",
};
const metaRequest: ChannelSendRequest = {
  assetId: "asset",
  recipientId: "customer",
  text: "Hello",
};
const tgRequest: ChannelSendRequest = {
  assetId: "123",
  recipientId: "-42",
  text: "Hello",
  replyToProviderMessageId: "22",
};
const waTyping: ChannelTypingRequest = {
  assetId: "123",
  recipientId: "27820000000",
  replyToProviderMessageId: "wamid.in.1",
};
const metaTyping: ChannelTypingRequest = { assetId: "asset", recipientId: "customer" };
const tgTyping: ChannelTypingRequest = { assetId: "123", recipientId: "-42" };

describe("messaging adapter catalogue and routing config", () => {
  it("maps every stateless messaging adapter kind and keeps the old kind order", () => {
    for (const kind of ["whatsapp", "facebook", "instagram", "telegram"] as const) {
      expect(messagingChannelAdapter(kind).kind).toBe(kind);
    }
    expect(messagingChannelAdapter("whatsapp")).toBe(whatsappAdapter);
    expect(messagingChannelAdapter("facebook")).toBe(facebookChannelAdapter);
    expect(messagingChannelAdapter("instagram")).toBe(instagramChannelAdapter);
    expect(messagingChannelAdapter("telegram")).toBe(telegramAdapter);
    expect(() => messagingChannelAdapter("website")).toThrowError("CHANNEL_KIND_UNSUPPORTED");
  });

  it("parses strict provider account routing configs and rejects malformed ones", () => {
    expect(
      parseMessagingRoutingConfig("whatsapp", fixture("whatsapp").routing),
    ).toEqual({ kind: "whatsapp", phoneNumberId: "123", apiVersion: "v24.0" });
    expect(
      parseMessagingRoutingConfig("facebook", fixture("meta-facebook").routing),
    ).toEqual({ kind: "facebook", pageId: "page-1", mode: "meta", apiVersion: "v24.0" });
    expect(
      parseMessagingRoutingConfig("instagram", fixture("meta-instagram").routing),
    ).toEqual({
      kind: "instagram",
      accountId: "ig-1",
      mode: "meta",
      pageId: "page-1",
      apiVersion: "v24.0",
    });
    expect(
      parseMessagingRoutingConfig("instagram", {
        kind: "instagram",
        accountId: "ig-1",
        mode: "instagram_login",
      }),
    ).toEqual({ kind: "instagram", accountId: "ig-1", mode: "instagram_login" });
    expect(
      parseMessagingRoutingConfig("telegram", fixture("telegram").routing),
    ).toEqual({ kind: "telegram", botId: "123" });

    expect(() =>
      parseMessagingRoutingConfig("facebook", { kind: "instagram", accountId: "ig-1" }),
    ).toThrowError(ChannelAdapterError);
    expect(() =>
      parseMessagingRoutingConfig("instagram", { kind: "instagram", accountId: "ig-1" }),
    ).toThrowError("CHANNEL_ROUTING_CONFIG_INVALID");
    expect(() =>
      parseMessagingRoutingConfig("whatsapp", { kind: "whatsapp", phoneNumberId: "12\u0000" }),
    ).toThrowError("CHANNEL_ROUTING_CONFIG_INVALID");
    expect(() =>
      parseMessagingRoutingConfig("whatsapp", { kind: "whatsapp", phoneNumberId: "123", apiVersion: "24" }),
    ).toThrowError("CHANNEL_ROUTING_CONFIG_INVALID");
  });
});

describe("WhatsApp Cloud API adapter", () => {
  it("verifies the raw body signature and subscription challenge", () => {
    const rawBody = Buffer.from('{"entry":[]}');
    const signature = `sha256=${createHmac("sha256", "secret").update(rawBody).digest("hex")}`;
    expect(() =>
      whatsappAdapter.verifyWebhook({
        rawBody,
        headers: { "x-hub-signature-256": signature },
        secrets: { appSecret: "secret" },
      }),
    ).not.toThrow();
    expect(() =>
      whatsappAdapter.verifyWebhook({
        rawBody: Buffer.from("{}"),
        headers: { "x-hub-signature-256": signature },
        secrets: { appSecret: "secret" },
      }),
    ).toThrowError("WHATSAPP_SIGNATURE_INVALID");
    expect(() =>
      whatsappAdapter.verifyWebhook({
        rawBody,
        headers: { "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
        secrets: { appSecret: "secret" },
      }),
    ).toThrowError("WHATSAPP_SIGNATURE_INVALID");
    expect(() =>
      whatsappAdapter.verifyWebhook({
        rawBody,
        headers: { "x-hub-signature-256": signature },
        secrets: {},
      }),
    ).toThrowError("WHATSAPP_SIGNATURE_INVALID");

    expect(
      whatsappAdapter.verifyChallenge!(
        {
          "hub.mode": "subscribe",
          "hub.verify_token": "verify",
          "hub.challenge": "challenge",
        },
        "verify",
      ),
    ).toBe("challenge");
    for (const [query, token] of [
      [{ "hub.mode": "other", "hub.verify_token": "verify", "hub.challenge": "c" }, "verify"],
      [{ "hub.mode": "subscribe", "hub.verify_token": "wrong", "hub.challenge": "c" }, "verify"],
      [{ "hub.mode": "subscribe", "hub.verify_token": "", "hub.challenge": "c" }, ""],
      [{ "hub.mode": "subscribe", "hub.verify_token": "verify", "hub.challenge": "" }, "verify"],
    ] as const) {
      expect(() => whatsappAdapter.verifyChallenge!(query, token)).toThrowError(
        "WHATSAPP_CHALLENGE_INVALID",
      );
    }
  });

  it("normalizes fixture messages, media, receipts and echoes with stable IDs", () => {
    const { webhook, routing } = fixture("whatsapp");
    const events = normalizeWhatsapp(webhook, { routing });
    expect(events).toEqual(normalizeWhatsapp(webhook, { routing }));
    expect(events).toHaveLength(7);
    expect(events[0]).toMatchObject({
      kind: "message",
      assetId: "123",
      eventId: "wamid.in.1",
      externalConversationId: "27820000001",
      senderId: "27820000001",
      senderLabel: "27820000001",
      providerMessageId: "wamid.in.1",
      text: "Hello 🌍",
      replyToProviderMessageId: "wamid.prior",
      privateChat: true,
      echo: false,
      occurredAt: "2024-03-09T16:00:00.000Z",
    });
    expect(events[1]).toMatchObject({
      kind: "message",
      text: "Read this",
      attachments: [
        {
          kind: "document",
          providerMediaId: "media-1",
          mimeType: "application/pdf",
          fileName: "receipt.pdf",
        },
      ],
    });
    expect(events[2]).toMatchObject({ kind: "message", text: "Approve" });
    expect(events[3]).toMatchObject({
      kind: "message",
      eventId: "wamid.echo.1",
      externalConversationId: "27820000001",
      echo: true,
      privateChat: false,
    });
    expect(events[4]!.eventId).not.toBe(events[5]!.eventId);
    expect(events[4]).toMatchObject({
      kind: "receipt",
      status: "delivered",
      providerMessageId: "wamid.out.1",
    });
    expect(events[6]).toMatchObject({
      kind: "receipt",
      status: "failed",
      errorCode: "131047",
    });
    expect(isInboundMessageDeliverable(events[0]!)).toBe(true);
    expect(isInboundMessageDeliverable(events[3]!)).toBe(false);
    expect(isInboundMessageDeliverable(events[4]!)).toBe(false);
  });

  it("enforces provider asset routing and rejects malformed known messages", () => {
    const { webhook } = fixture("whatsapp");
    expect(() =>
      normalizeWhatsapp(webhook, { assetId: "foreign" }),
    ).toThrowError("WHATSAPP_ASSET_MISMATCH");
    expect(() =>
      normalizeWhatsapp(webhook, {
        routing: parseMessagingRoutingConfig("whatsapp", {
          kind: "whatsapp",
          phoneNumberId: "999",
        }),
      }),
    ).toThrowError("WHATSAPP_ASSET_MISMATCH");
    expect(() =>
      normalizeWhatsapp(webhook, {
        routing: parseMessagingRoutingConfig("telegram", { kind: "telegram", botId: "123" }),
      }),
    ).toThrowError("CHANNEL_ROUTING_KIND_MISMATCH");
    expect(() =>
      normalizeWhatsapp({
        object: "whatsapp_business_account",
        entry: [
          {
            changes: [
              {
                value: {
                  metadata: { phone_number_id: "123" },
                  messages: [{ from: "2782", type: "text", text: { body: "No id" } }],
                },
              },
            ],
          },
        ],
      }),
    ).toThrowError(ChannelAdapterError);
    expect(normalizeWhatsapp(null)).toEqual([]);
  });

  it("sends text, media, templates and typing through the injected fetch and signal", async () => {
    const fetch = mockFetch(Response.json({ messages: [{ id: "wamid.sent" }] }));
    const controller = new AbortController();
    await expect(
      sendWhatsapp(waRequest, whatsappContext(fetch, { signal: controller.signal })),
    ).resolves.toEqual({ providerMessageId: "wamid.sent", status: "accepted" });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://graph.facebook.com/v24.0/123/messages");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBe(controller.signal);
    expect(init.headers).toMatchObject({ authorization: "Bearer synthetic-whatsapp-token" });
    expect(JSON.parse(String(init.body))).toMatchObject({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "27820000000",
      context: { message_id: "wamid.previous" },
      type: "text",
      text: { body: "Hello" },
    });

    const mediaFetch = mockFetch(Response.json({ messages: [{ id: "wamid.media" }] }));
    await sendWhatsapp(
      { ...waRequest, text: "Caption", attachments: [{ kind: "image", providerMediaId: "media" }] },
      whatsappContext(mediaFetch),
    );
    expect(JSON.parse(String((mediaFetch.mock.calls[0]! as unknown as [unknown, RequestInit])[1].body))).toMatchObject({
      type: "image",
      image: { id: "media", caption: "Caption" },
    });

    const templateFetch = mockFetch(Response.json({ messages: [{ id: "wamid.template" }] }));
    await sendWhatsapp(
      {
        ...waRequest,
        text: "",
        template: { name: "order_ready", language: "en_US" },
      },
      whatsappContext(templateFetch),
    );
    expect(JSON.parse(String((templateFetch.mock.calls[0]! as unknown as [unknown, RequestInit])[1].body))).toMatchObject({
      type: "template",
      template: { name: "order_ready", language: { code: "en_US" } },
    });

    const typingFetch = mockFetch(Response.json({ success: true }));
    await expect(
      sendWhatsappTyping(waTyping, whatsappContext(typingFetch)),
    ).resolves.toEqual({ status: "accepted" });
    const [typingUrl, typingInit] = typingFetch.mock.calls[0]! as unknown as [string, RequestInit];
    expect(typingUrl).toBe("https://graph.facebook.com/v24.0/123/messages");
    expect(JSON.parse(String(typingInit.body))).toEqual({
      messaging_product: "whatsapp",
      status: "read",
      message_id: "wamid.in.1",
      typing_indicator: { type: "text" },
    });
  });

  it("uses routing config for asset/version and rejects pre-cancelled or unsafe sends", async () => {
    const routing = parseMessagingRoutingConfig("whatsapp", fixture("whatsapp").routing);
    const fetch = mockFetch(Response.json({ messages: [{ id: "wamid.routed" }] }));
    await sendWhatsapp(waRequest, {
      credential: "token",
      fetch,
      routing,
    });
    expect(fetch.mock.calls[0]![0]).toBe("https://graph.facebook.com/v24.0/123/messages");

    const mismatchFetch = mockFetch();
    await expect(
      sendWhatsapp({ ...waRequest, assetId: "999" }, { credential: "token", fetch: mismatchFetch, routing }),
    ).rejects.toMatchObject({ code: "WHATSAPP_ASSET_MISMATCH", outcome: "rejected", status: 403 });
    expect(mismatchFetch).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort();
    const cancelledFetch = mockFetch();
    await expect(
      sendWhatsapp(waRequest, whatsappContext(cancelledFetch, { signal: controller.signal })),
    ).rejects.toMatchObject({ code: "WHATSAPP_CANCELLED", outcome: "rejected", status: 409 });
    await expect(
      sendWhatsappTyping(waTyping, whatsappContext(cancelledFetch, { signal: controller.signal })),
    ).rejects.toMatchObject({ code: "WHATSAPP_CANCELLED", outcome: "rejected", status: 409 });
    expect(cancelledFetch).not.toHaveBeenCalled();

    for (const request of [
      { ...waRequest, text: "x".repeat(4097) },
      { ...waRequest, attachments: [{ kind: "image" as const, providerMediaId: "a" }, { kind: "audio" as const, providerMediaId: "b" }] },
      { ...waRequest, attachments: [{ kind: "audio" as const, providerMediaId: "a" }] },
      { ...waRequest, text: "", attachments: [{ kind: "image" as const }] },
      { ...waRequest, attachments: [{ kind: "image" as const, providerMediaId: "a", url: "https://media.example.test/a.jpg" }] },
    ]) {
      const noCall = mockFetch();
      await expect(sendWhatsapp(request, whatsappContext(noCall))).rejects.toMatchObject({
        outcome: "rejected",
      });
      expect(noCall).not.toHaveBeenCalled();
    }
    const noCall = mockFetch();
    await expect(
      sendWhatsapp(waRequest, whatsappContext(noCall, { apiVersion: undefined })),
    ).rejects.toMatchObject({ code: "WHATSAPP_VERSION_REQUIRED", outcome: "rejected" });
    await expect(
      sendWhatsappTyping({ ...waTyping, replyToProviderMessageId: undefined }, whatsappContext(noCall)),
    ).rejects.toMatchObject({ outcome: "rejected" });
    expect(noCall).not.toHaveBeenCalled();
  });

  it("keeps rejected, uncertain and redirected outcomes distinct without credential leakage", async () => {
    for (const [status, outcome, retryAfterMs] of [
      [401, "rejected", 3000],
      [429, "rejected", 3000],
      [408, "unknown", 3000],
      [500, "unknown", 3000],
    ] as const) {
      const fetch = mockFetch(
        new Response("private provider error", { status, headers: { "retry-after": "3" } }),
      );
      await expect(sendWhatsapp(waRequest, whatsappContext(fetch))).rejects.toMatchObject({
        code: "WHATSAPP_PROVIDER_ERROR",
        outcome,
        status,
        retryAfterMs,
      });
      expect(fetch).toHaveBeenCalledOnce();
    }
    for (const body of [{ messages: [] }, { messages: [{}] }]) {
      const fetch = mockFetch(() => Response.json(body));
      await expect(sendWhatsapp(waRequest, whatsappContext(fetch))).rejects.toMatchObject({
        code: "WHATSAPP_RESPONSE_INVALID",
        outcome: "unknown",
      });
    }
    const redirected = Response.json({ messages: [{ id: "x" }] });
    Object.defineProperty(redirected, "redirected", { value: true });
    const redirectFetch = mockFetch(redirected);
    await expect(sendWhatsapp(waRequest, whatsappContext(redirectFetch))).rejects.toMatchObject({
      code: "WHATSAPP_RESPONSE_INVALID",
      outcome: "unknown",
    });
    expect(redirectFetch).toHaveBeenCalledOnce();

    const broken = vi.fn<typeof globalThis.fetch>(async () => {
      throw Error("https://graph.facebook.com/private-token");
    });
    const error = await sendWhatsapp(waRequest, whatsappContext(broken)).catch((caught) => caught);
    expect(error).toMatchObject({ code: "WHATSAPP_OUTCOME_UNKNOWN", outcome: "unknown" });
    expect(String(error)).not.toContain("private-token");
    expect(broken).toHaveBeenCalledOnce();
  });
});

describe("Meta Messenger and Instagram DM adapters", () => {
  it("verifies signatures and subscription challenge for both Meta webhooks", () => {
    const rawBody = Buffer.from('{ "object": "page", "entry": [] }');
    const secret = "private-signing-fixture";
    const signature = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
    for (const adapter of [facebookChannelAdapter, instagramChannelAdapter]) {
      expect(() =>
        adapter.verifyWebhook({
          rawBody,
          headers: { "X-Hub-Signature-256": signature },
          secrets: { appSecret: secret },
        }),
      ).not.toThrow();
      expect(() =>
        adapter.verifyWebhook({
          rawBody: Buffer.from("{}"),
          headers: { "x-hub-signature-256": signature },
          secrets: { appSecret: secret },
        }),
      ).toThrowError("CHANNEL_WEBHOOK_AUTHENTICATION_FAILED");
      for (const value of [
        undefined,
        "sha1=123",
        "sha256=",
        `sha256=${"g".repeat(64)}`,
        `sha256=${"0".repeat(64)}`,
      ]) {
        expect(() =>
          adapter.verifyWebhook({
            rawBody,
            headers: { "x-hub-signature-256": value },
            secrets: { appSecret: secret },
          }),
        ).toThrowError("CHANNEL_WEBHOOK_AUTHENTICATION_FAILED");
      }
      expect(() =>
        adapter.verifyWebhook({
          rawBody,
          headers: { "x-hub-signature-256": signature },
          secrets: {},
        }),
      ).toThrowError("CHANNEL_WEBHOOK_AUTHENTICATION_FAILED");
    }

    const query = {
      "hub.mode": "subscribe",
      "hub.verify_token": "fixture",
      "hub.challenge": "challenge-value",
    };
    expect(facebookChannelAdapter.verifyChallenge!(query, "fixture")).toBe(
      "challenge-value",
    );
    expect(instagramChannelAdapter.verifyChallenge!(query, "fixture")).toBe(
      "challenge-value",
    );
    for (const invalid of [
      { ...query, "hub.mode": "other" },
      { ...query, "hub.verify_token": "wrong" },
      { ...query, "hub.challenge": "" },
    ]) {
      expect(() =>
        facebookChannelAdapter.verifyChallenge!(invalid, "fixture"),
      ).toThrowError("CHANNEL_WEBHOOK_CHALLENGE_INVALID");
    }
    expect(() =>
      facebookChannelAdapter.verifyChallenge!(
        { ...query, "hub.verify_token": "" },
        "",
      ),
    ).toThrowError("CHANNEL_WEBHOOK_CHALLENGE_INVALID");
  });

  it("normalizes Messenger fixtures with message, media, echo and receipt scope", () => {
    const { webhook, routing } = fixture("meta-facebook");
    const events = facebookChannelAdapter.normalize(webhook, { routing });
    expect(events).toEqual(facebookChannelAdapter.normalize(webhook, { routing }));
    expect(events).toHaveLength(4);
    expect(events[0]).toMatchObject({
      kind: "message",
      assetId: "page-1",
      externalConversationId: "page-1:customer-1",
      senderId: "customer-1",
      providerMessageId: "mid.in.1",
      text: "Hello Messenger",
      replyToProviderMessageId: "mid.prior",
      echo: false,
      occurredAt: "2023-11-14T22:13:20.000Z",
    });
    expect(events[0]!.attachments).toEqual([
      {
        kind: "image",
        providerMediaId: "image-1",
        url: "https://cdn.example.test/photo.jpg",
      },
    ]);
    expect(events[1]).toMatchObject({
      kind: "message",
      providerMessageId: "mid.echo.1",
      senderId: "page-1",
      externalConversationId: "page-1:customer-1",
      echo: true,
    });
    expect(events[2]).toMatchObject({
      kind: "receipt",
      status: "delivered",
      providerMessageId: "mid.out.1",
      receiptWatermark: "1700000002000",
    });
    expect(events[3]).toMatchObject({
      kind: "receipt",
      status: "read",
      providerMessageId: null,
      receiptWatermark: "1700000003000",
    });
    expect(new Set(events.map((event) => event.eventId)).size).toBe(4);
    expect(events.filter(isInboundMessageDeliverable)).toHaveLength(1);
  });

  it("normalizes Instagram fixtures and enforces configured account routing", () => {
    const { webhook, routing } = fixture("meta-instagram");
    const events = instagramChannelAdapter.normalize(webhook, { routing });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: "message",
      assetId: "ig-1",
      externalConversationId: "ig-1:customer-2",
      senderId: "customer-2",
      providerMessageId: "ig.mid.1",
      text: "Hello Instagram",
      echo: false,
    });
    expect(events[0]!.attachments).toEqual([
      {
        kind: "document",
        providerType: "file",
        providerMediaId: "doc-1",
        mimeType: "application/pdf",
        fileName: "invoice.pdf",
      },
    ]);
    expect(events[1]).toMatchObject({
      kind: "receipt",
      status: "read",
      providerMessageId: "ig.out.1",
    });

    expect(() =>
      normalizeMetaWebhook("facebook", fixture("meta-facebook").webhook, {
        routing: parseMessagingRoutingConfig("facebook", {
          kind: "facebook",
          pageId: "other-page",
        }),
      }),
    ).toThrowError("CHANNEL_ASSET_MISMATCH");
    expect(() =>
      instagramChannelAdapter.normalize(webhook, {
        routing: parseMessagingRoutingConfig("facebook", fixture("meta-facebook").routing),
      }),
    ).toThrowError("CHANNEL_ROUTING_KIND_MISMATCH");
    expect(instagramChannelAdapter.normalize({ object: "page", entry: [] })).toEqual([]);
  });

  it("sends and types through explicit Messenger, Page-linked Instagram and direct Instagram routes", async () => {
    const routes: Array<{
      adapter: typeof facebookChannelAdapter;
      request: ChannelSendRequest;
      context: Partial<ChannelProviderContext>;
      expectedUrl: string;
      includesMessagingType: boolean;
    }> = [
      {
        adapter: facebookChannelAdapter,
        request: metaRequest,
        context: { mode: "meta" },
        expectedUrl: "https://graph.facebook.com/v99.0/asset/messages",
        includesMessagingType: true,
      },
      {
        adapter: instagramChannelAdapter,
        request: metaRequest,
        context: { mode: "meta", pageId: "linked-page" },
        expectedUrl: "https://graph.facebook.com/v99.0/linked-page/messages",
        includesMessagingType: true,
      },
      {
        adapter: instagramChannelAdapter,
        request: metaRequest,
        context: { mode: "instagram_login" },
        expectedUrl: "https://graph.instagram.com/v99.0/asset/messages",
        includesMessagingType: false,
      },
    ];
    for (const route of routes) {
      const fetch = mockFetch(() =>
        Response.json({ recipient_id: "customer", message_id: "accepted-message" }),
      );
      const controller = new AbortController();
      await expect(
        route.adapter.send(
          { ...route.request, replyToProviderMessageId: "original" },
          metaContext(fetch, { ...route.context, signal: controller.signal }),
        ),
      ).resolves.toEqual({ status: "accepted", providerMessageId: "accepted-message" });
      expect(fetch).toHaveBeenCalledOnce();
      const [url, init] = fetch.mock.calls[0]! as unknown as [string, RequestInit];
      expect(url).toBe(route.expectedUrl);
      expect(url).not.toContain("private-fixture-credential");
      expect(init.redirect).toBe("error");
      expect(init.signal).toBe(controller.signal);
      expect(init.headers).toMatchObject({
        authorization: "Bearer private-fixture-credential",
      });
      const body = JSON.parse(String(init.body));
      expect(body.recipient).toEqual({ id: "customer" });
      expect(body.message).toMatchObject({
        text: "Hello",
        reply_to: { mid: "original" },
      });
      if (route.includesMessagingType) expect(body.messaging_type).toBe("RESPONSE");
      else expect(body).not.toHaveProperty("messaging_type");
      expect(body).not.toHaveProperty("tag");

      const typingFetch = mockFetch(() => Response.json({ recipient_id: "customer" }));
      await expect(
        route.adapter.sendTyping(
          route.context.mode === "meta" && route.adapter.kind === "instagram"
            ? { assetId: "asset", recipientId: "customer" }
            : metaTyping,
          metaContext(typingFetch, route.context),
        ),
      ).resolves.toEqual({ status: "accepted" });
      const [typingUrl, typingInit] = typingFetch.mock.calls[0]! as unknown as [
        string,
        RequestInit,
      ];
      expect(typingUrl).toBe(route.expectedUrl);
      expect(JSON.parse(String(typingInit.body))).toEqual({
        recipient: { id: "customer" },
        sender_action: "typing_on",
      });
    }
  });

  it("validates routing config, attachment variants and pre-cancelled requests before I/O", async () => {
    const facebookRouting = parseMessagingRoutingConfig(
      "facebook",
      fixture("meta-facebook").routing,
    );
    const facebookFetch = mockFetch(() =>
      Response.json({ recipient_id: "customer-1", message_id: "page-message" }),
    );
    await sendMetaMessage(
      "facebook",
      { assetId: "page-1", recipientId: "customer-1", text: "Hello" },
      { credential: "credential", fetch: facebookFetch, routing: facebookRouting },
    );
    expect(facebookFetch.mock.calls[0]![0]).toBe(
      "https://graph.facebook.com/v24.0/page-1/messages",
    );

    const instagramRouting = parseMessagingRoutingConfig(
      "instagram",
      fixture("meta-instagram").routing,
    );
    const instagramFetch = mockFetch(() =>
      Response.json({ recipient_id: "customer-2", message_id: "ig-message" }),
    );
    await sendMetaMessage(
      "instagram",
      { assetId: "ig-1", recipientId: "customer-2", text: "Hello" },
      { credential: "credential", fetch: instagramFetch, routing: instagramRouting },
    );
    expect(instagramFetch.mock.calls[0]![0]).toBe(
      "https://graph.facebook.com/v24.0/page-1/messages",
    );

    const mismatchFetch = mockFetch();
    await expect(
      sendMetaMessage(
        "facebook",
        { assetId: "other-page", recipientId: "customer", text: "Hello" },
        { credential: "credential", fetch: mismatchFetch, routing: facebookRouting },
      ),
    ).rejects.toMatchObject({ code: "CHANNEL_ASSET_MISMATCH", outcome: "rejected" });
    await expect(
      sendMetaMessage("instagram", metaRequest, {
        credential: "credential",
        mode: "meta",
        apiVersion: "v99.0",
        fetch: mismatchFetch,
        pageId: "page-1",
        routing: instagramRouting,
      }),
    ).rejects.toMatchObject({ code: "CHANNEL_ASSET_MISMATCH", outcome: "rejected" });
    await expect(
      sendMetaMessage("instagram", metaRequest, metaContext(mismatchFetch, { apiVersion: undefined })),
    ).rejects.toMatchObject({ code: "CHANNEL_API_VERSION_REQUIRED", outcome: "rejected" });
    await expect(
      sendMetaMessage("instagram", metaRequest, metaContext(mismatchFetch, { mode: undefined })),
    ).rejects.toMatchObject({ code: "CHANNEL_AUTH_MODE_INVALID", outcome: "rejected" });
    await expect(
      sendMetaMessage(
        "instagram",
        { assetId: "ig-1", recipientId: "customer-2", text: "Hello" },
        {
          ...metaContext(mismatchFetch, { mode: "instagram_login" }),
          credential: "credential",
          pageId: "page-1",
          routing: instagramRouting,
        },
      ),
    ).rejects.toMatchObject({ code: "CHANNEL_ROUTING_CONFIG_INVALID", outcome: "rejected" });
    expect(mismatchFetch).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort();
    const cancelledFetch = mockFetch();
    await expect(
      sendMetaMessage(
        "instagram",
        metaRequest,
        metaContext(cancelledFetch, { pageId: "linked-page", signal: controller.signal }),
      ),
    ).rejects.toMatchObject({ code: "CHANNEL_CANCELLED_BEFORE_DISPATCH", status: 409 });
    await expect(
      sendMetaTyping(
        "instagram",
        metaTyping,
        metaContext(cancelledFetch, { pageId: "linked-page", signal: controller.signal }),
      ),
    ).rejects.toMatchObject({ code: "CHANNEL_CANCELLED_BEFORE_DISPATCH", status: 409 });
    expect(cancelledFetch).not.toHaveBeenCalled();

    const noCall = mockFetch();
    for (const request of [
      { ...metaRequest, text: "", attachments: [{ kind: "image" as const, url: "https://media.example.test/x" }] },
      { ...metaRequest, text: "", attachments: [{ kind: "image" as const, url: "https://media.example.test/x" }, { kind: "video" as const, url: "https://media.example.test/y" }] },
      { ...metaRequest, template: { name: "x", language: "en" } },
    ]) {
      await expect(sendMetaMessage("instagram", request, metaContext(noCall))).rejects.toMatchObject({
        outcome: "rejected",
      });
    }
    await expect(
      sendMetaMessage(
        "instagram",
        { ...metaRequest, text: "", attachments: [{ kind: "document", url: "https://media.example.test/file.pdf" }] },
        metaContext(noCall, { pageId: "linked-page" }),
      ),
    ).rejects.toMatchObject({ code: "CHANNEL_ATTACHMENT_UNSUPPORTED" });
    expect(noCall).not.toHaveBeenCalled();
  });

  it("keeps ambiguous Meta outcomes unknown and classifies provider errors without raw leakage", async () => {
    const response = () =>
      Response.json(
        { error: { message: "private-fixture-credential denied" } },
        { status: 401, headers: { "retry-after": "7" } },
      );
    const denied = mockFetch(response);
    const deniedError = await sendMetaMessage(
      "instagram",
      metaRequest,
      metaContext(denied, { pageId: "linked-page" }),
    ).catch((caught) => caught);
    expect(deniedError).toMatchObject({
      code: "CHANNEL_AUTHENTICATION_FAILED",
      outcome: "rejected",
      status: 401,
      retryAfterMs: 7000,
    });
    expect(String(deniedError)).not.toContain("private-fixture-credential");
    expect(denied).toHaveBeenCalledOnce();

    for (const response of [
      Response.json({ recipient_id: "customer" }),
      Response.json({ recipient_id: "another-customer", message_id: "wrong" }),
      Response.json({ error: { message: "lost" } }, { status: 503 }),
    ]) {
      const fetch = mockFetch(() => response);
      const result = await sendMetaMessage(
        "instagram",
        metaRequest,
        metaContext(fetch, { pageId: "linked-page" }),
      ).catch((caught) => caught);
      expect(
        (result as { status?: string }).status === "unknown" ||
          (result as { outcome?: string }).outcome === "unknown",
      ).toBe(true);
      expect(fetch).toHaveBeenCalledOnce();
    }

    const broken = vi.fn<typeof globalThis.fetch>(async () => {
      throw Error("private-fixture-credential: socket closed");
    });
    await expect(
      sendMetaMessage("instagram", metaRequest, metaContext(broken, { pageId: "linked-page" })),
    ).rejects.toMatchObject({
      code: "CHANNEL_SEND_OUTCOME_UNKNOWN",
      outcome: "unknown",
    });
    expect(broken).toHaveBeenCalledOnce();
  });
});

describe("Telegram Bot API adapter", () => {
  it("verifies the secret token header case-insensitively", () => {
    telegramAdapter.verifyWebhook({
      rawBody: new Uint8Array(),
      headers: { "X-Telegram-Bot-Api-Secret-Token": "secret" },
      secrets: { webhookSecret: "secret" },
    });
    for (const secrets of [{}, { webhookSecret: "other" }]) {
      expect(() =>
        telegramAdapter.verifyWebhook({
          rawBody: new Uint8Array(),
          headers: { "x-telegram-bot-api-secret-token": "secret" },
          secrets,
        }),
      ).toThrowError("TELEGRAM_SIGNATURE_INVALID");
    }
    expect(() =>
      telegramAdapter.verifyWebhook({
        rawBody: new Uint8Array(),
        headers: {},
        secrets: { webhookSecret: "secret" },
      }),
    ).toThrowError("TELEGRAM_SIGNATURE_INVALID");
  });

  it("normalizes fixture message/media/echo and skips callback interactions", () => {
    const { update, photoUpdate, echoUpdate, callbackUpdate, routing } = fixture("telegram");
    const context = { routing };
    expect(normalizeTelegram(update, context)).toEqual(normalizeTelegram(update, context));
    expect(normalizeTelegram(update, context)[0]).toMatchObject({
      kind: "message",
      assetId: "123",
      eventId: "17",
      externalConversationId: "-42",
      senderId: "7",
      providerMessageId: "23",
      text: "Hello Telegram",
      replyToProviderMessageId: "22",
      privateChat: false,
      echo: false,
      occurredAt: "2024-03-09T16:00:00.000Z",
    });
    expect(normalizeTelegram(update, { assetId: "123" })[0]).toMatchObject({
      assetId: "123",
      privateChat: false,
    });
    expect(normalizeTelegram(photoUpdate, context)[0]).toMatchObject({
      externalConversationId: "7",
      senderId: "7",
      text: "Receipt",
      privateChat: true,
      attachments: [
        { kind: "image", providerMediaId: "large" },
      ],
    });
    expect(normalizeTelegram(echoUpdate, context)[0]).toMatchObject({
      echo: true,
      senderId: "123",
      privateChat: false,
    });
    expect(isInboundMessageDeliverable(normalizeTelegram(echoUpdate, context)[0]!)).toBe(false);
    expect(normalizeTelegram(callbackUpdate, context)).toEqual([]);
    expect(normalizeTelegram({ update_id: 21 }, context)).toEqual([]);
    expect(normalizeTelegram(null, context)).toEqual([]);
  });

  it("requires a trusted bot asset and enforces routing config", () => {
    const { update, routing } = fixture("telegram");
    expect(() => normalizeTelegram(update)).toThrowError("TELEGRAM_ASSET_REQUIRED");
    expect(() => normalizeTelegram(update, { assetId: "not-a-bot" })).toThrowError(
      "TELEGRAM_ASSET_REQUIRED",
    );
    expect(
      normalizeTelegram(update, {
        routing: parseMessagingRoutingConfig("telegram", { kind: "telegram", botId: "999" }),
      })[0]!.assetId,
    ).toBe("999");
    expect(() =>
      normalizeTelegram(update, {
        routing: parseMessagingRoutingConfig("whatsapp", fixture("whatsapp").routing),
      }),
    ).toThrowError("CHANNEL_ROUTING_KIND_MISMATCH");
    expect(() =>
      normalizeTelegram(
        { ...update, update_id: Number.MAX_SAFE_INTEGER + 1 },
        { routing },
      ),
    ).toThrowError(ChannelAdapterError);
    const mismatchFetch = mockFetch();
    return expect(
      sendTelegram(
        { ...tgRequest, assetId: "999" },
        { credential: "123:synthetic_secret", fetch: mismatchFetch, routing },
      ),
    ).rejects.toMatchObject({ code: "TELEGRAM_ASSET_MISMATCH", outcome: "rejected", status: 403 });
  });

  it("sends text, media, typing and rejects pre-cancelled or malformed requests", async () => {
    const fetch = mockFetch(() => Response.json({ ok: true, result: { message_id: 55 } }));
    const controller = new AbortController();
    await expect(
      sendTelegram(tgRequest, telegramContext(fetch, { signal: controller.signal })),
    ).resolves.toEqual({ providerMessageId: "55", status: "accepted" });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://api.telegram.org/bot123:synthetic_secret/sendMessage");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBe(controller.signal);
    expect(JSON.parse(String(init.body))).toEqual({
      chat_id: "-42",
      text: "Hello",
      reply_parameters: { message_id: 22, allow_sending_without_reply: false },
    });

    const routing = parseMessagingRoutingConfig("telegram", fixture("telegram").routing);
    const routingFetch = mockFetch(() =>
      Response.json({ ok: true, result: { message_id: 56, chat: { id: -42 } } }),
    );
    await sendTelegram(tgRequest, {
      credential: "123:synthetic_secret",
      fetch: routingFetch,
      routing,
    });
    expect(routingFetch).toHaveBeenCalledOnce();

    for (const [kind, method, field] of [
      ["image", "sendPhoto", "photo"],
      ["audio", "sendAudio", "audio"],
      ["video", "sendVideo", "video"],
      ["document", "sendDocument", "document"],
    ] as const) {
      const mediaFetch = mockFetch(() => Response.json({ ok: true, result: { message_id: 56 } }));
      await sendTelegram(
        { ...tgRequest, text: "", attachments: [{ kind, providerMediaId: "file-id" }] },
        telegramContext(mediaFetch),
      );
      expect(String(mediaFetch.mock.calls[0]![0]).endsWith(`/${method}`)).toBe(true);
      expect(JSON.parse(String((mediaFetch.mock.calls[0]! as unknown as [unknown, RequestInit])[1].body))[field]).toBe("file-id");
    }

    const typingFetch = mockFetch(() => Response.json({ ok: true, result: true }));
    await expect(
      sendTelegramTyping(tgTyping, telegramContext(typingFetch)),
    ).resolves.toEqual({ status: "accepted" });
    expect(String(typingFetch.mock.calls[0]![0]).endsWith("/sendChatAction")).toBe(true);
    expect(JSON.parse(String((typingFetch.mock.calls[0]! as unknown as [unknown, RequestInit])[1].body))).toEqual({
      chat_id: "-42",
      action: "typing",
    });

    const cancelledController = new AbortController();
    cancelledController.abort();
    const cancelledFetch = mockFetch();
    await expect(
      sendTelegram(tgRequest, telegramContext(cancelledFetch, { signal: cancelledController.signal })),
    ).rejects.toMatchObject({ code: "TELEGRAM_CANCELLED", outcome: "rejected", status: 409 });
    await expect(
      sendTelegramTyping(tgTyping, telegramContext(cancelledFetch, { signal: cancelledController.signal })),
    ).rejects.toMatchObject({ code: "TELEGRAM_CANCELLED", outcome: "rejected", status: 409 });
    expect(cancelledFetch).not.toHaveBeenCalled();

    const noCall = mockFetch();
    await expect(
      sendTelegram({ ...tgRequest, assetId: "999" }, telegramContext(noCall)),
    ).rejects.toMatchObject({ code: "TELEGRAM_ASSET_MISMATCH", outcome: "rejected" });
    for (const request of [
      { ...tgRequest, text: "x".repeat(4097) },
      { ...tgRequest, template: { name: "x", language: "en" } },
      { ...tgRequest, replyToProviderMessageId: "99999999999999999999" },
      { ...tgRequest, attachments: [{ kind: "image" as const, providerMediaId: "a" }, { kind: "video" as const, providerMediaId: "b" }] },
    ]) {
      await expect(sendTelegram(request, telegramContext(noCall))).rejects.toMatchObject({
        outcome: "rejected",
      });
    }
    expect(noCall).not.toHaveBeenCalled();
  });

  it("distinguishes rejection, uncertainty and redirects without leaking the bot token", async () => {
    const limited = mockFetch(() =>
      Response.json(
        { ok: false, error_code: 429, parameters: { retry_after: 3 }, description: "private" },
        { status: 429 },
      ),
    );
    await expect(sendTelegram(tgRequest, telegramContext(limited))).rejects.toMatchObject({
      code: "TELEGRAM_PROVIDER_ERROR",
      outcome: "rejected",
      status: 429,
      retryAfterMs: 3000,
    });
    const serverFailure = mockFetch(() =>
      Response.json({ ok: false, error_code: 400 }, { status: 500 }),
    );
    await expect(sendTelegram(tgRequest, telegramContext(serverFailure))).rejects.toMatchObject({
      outcome: "unknown",
      status: 500,
    });
    for (const body of [{ ok: true, result: {} }, { malformed: true }, { ok: true, result: false }]) {
      const fetch = mockFetch(() => Response.json(body));
      await expect(
        body.result === false
          ? sendTelegramTyping(tgTyping, telegramContext(fetch))
          : sendTelegram(tgRequest, telegramContext(fetch)),
      ).rejects.toMatchObject({ outcome: "unknown" });
    }
    const scopeMismatch = mockFetch(() =>
      Response.json({ ok: true, result: { message_id: 55, chat: { id: 99 } } }),
    );
    await expect(
      sendTelegram(tgRequest, telegramContext(scopeMismatch)),
    ).rejects.toMatchObject({ code: "TELEGRAM_RESPONSE_SCOPE_MISMATCH", outcome: "unknown" });

    const redirected = Response.json({ ok: true, result: { message_id: 55 } });
    Object.defineProperty(redirected, "redirected", { value: true });
    const redirectFetch = mockFetch(redirected);
    await expect(
      sendTelegram(tgRequest, telegramContext(redirectFetch)),
    ).rejects.toMatchObject({ code: "TELEGRAM_RESPONSE_INVALID", outcome: "unknown" });

    const broken = vi.fn<typeof globalThis.fetch>(async () => {
      throw Error("https://api.telegram.org/bot123:synthetic_secret/sendMessage");
    });
    const error = await sendTelegram(tgRequest, telegramContext(broken)).catch(
      (caught) => caught,
    );
    expect(error).toMatchObject({ code: "TELEGRAM_OUTCOME_UNKNOWN", outcome: "unknown" });
    expect(String(error)).not.toMatch(/synthetic_secret|https:/);
    expect(error).not.toHaveProperty("cause");
    expect(broken).toHaveBeenCalledOnce();
  });
});
