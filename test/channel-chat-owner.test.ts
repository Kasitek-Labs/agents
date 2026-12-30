import { describe, expect, it } from "vitest";
import { channelChatOwner } from "../packages/core/src/chat.js";

describe("channel chat ownership", () => {
  const ids = { tenantId: "tenant", channelId: "widget", conversationId: "visitor" };
  it("keeps the same conversation owner across token rotation", () => {
    expect(channelChatOwner(ids)).toEqual({
      ownerPrincipalId: 'channel:["tenant","widget","visitor"]',
      ownerKind: "channel-visitor",
      origin: "channel",
    });
    expect(channelChatOwner({ ...ids })).toEqual(channelChatOwner(ids));
  });
  it("isolates tenants, channels and conversations", () => {
    const owners = [
      ids,
      { ...ids, tenantId: "other" },
      { ...ids, channelId: "other" },
      { ...ids, conversationId: "other" },
      { tenantId: "tenant|widget", channelId: "visitor", conversationId: "end" },
      { tenantId: "tenant", channelId: "widget|visitor", conversationId: "end" },
    ].map((value) => channelChatOwner(value).ownerPrincipalId);
    expect(new Set(owners).size).toBe(owners.length);
  });
  it("rejects incomplete ownership", () => {
    expect(() => channelChatOwner({ ...ids, channelId: "" })).toThrow();
    expect(() => channelChatOwner({ ...ids, conversationId: " " })).toThrow();
  });
});
