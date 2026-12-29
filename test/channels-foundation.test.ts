import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ChannelError,
  channelCatalogue,
  createChannelService,
  defaultWebsiteAppearance,
  websiteAppearanceSchema,
  type ChannelCaller,
  type ChannelService,
  insertChannelConversationRow,
  listAgentChannelRows,
  getChannelConversationRow,
} from "../packages/core/src/channels/index.js";
import { decryptUiSecret } from "../packages/core/src/ui-auth.js";
import { createDatabase, resetDatabase, type Database } from "../packages/db/src/db.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for channel foundation tests");

const SECRETS_KEY = "channel-foundation-test-secrets-key";
const PUBLIC_BASE_URL = "https://agents.example.test";

let db: Database;
let service: ChannelService;

const adminCaller: ChannelCaller = {
  tenantId: "tenant-a",
  principalId: "principal-admin",
  role: "admin",
  grants: ["*"],
};

const readerCaller: ChannelCaller = {
  tenantId: "tenant-a",
  principalId: "principal-reader",
  role: "user",
  grants: ["agents:read"],
  scopedGrants: true,
};

async function seedWorkspace(options: { deploy?: boolean } = {}) {
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A'), ('tenant-b', 'Tenant B')`);
  await db.query(
    `insert into projects(id, tenant_id, name) values
       ('project-a', 'tenant-a', 'Project A'),
       ('project-b', 'tenant-a', 'Project B'),
       ('project-other', 'tenant-b', 'Other tenant project')`,
  );
  await db.query(
    `insert into environments(id, tenant_id, project_id, name) values
       ('env-a', 'tenant-a', 'project-a', 'Live'),
       ('env-b', 'tenant-a', 'project-b', 'Live'),
       ('env-other', 'tenant-b', 'project-other', 'Live')`,
  );
  await db.query(
    `insert into agents(id, tenant_id, name, project_id, environment_id) values
       ('agent-a', 'tenant-a', 'Support agent', 'project-a', 'env-a'),
       ('agent-b', 'tenant-a', 'Other project agent', 'project-b', 'env-b'),
       ('agent-other', 'tenant-b', 'Other tenant agent', 'project-other', 'env-other')`,
  );
  if (options.deploy) {
    await db.query(
      `insert into agent_versions(id, agent_id, version, config, config_hash, published)
       values ('version-a', 'agent-a', 1, '{"instructions":"help"}', 'hash-a', true)`,
    );
    await db.query(
      `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
       values ('deployment-a', 'tenant-a', 'agent-a', 'version-a', 'Live', 'project-a', 'env-a')`,
    );
    await db.query(
      `insert into environment_pointers(
         id, tenant_id, project_id, environment_id, agent_id, deployment_id, revision
       ) values ('pointer-a', 'tenant-a', 'project-a', 'env-a', 'agent-a', 'deployment-a', 1)`,
    );
  }
}

async function seedDeployment(projectId = "project-a", environmentId = "env-a") {
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash, published)
     values ('version-a', 'agent-a', 1, '{"instructions":"help"}', 'hash-a', true)
     on conflict (id) do nothing`,
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
     values ('deployment-a', 'tenant-a', 'agent-a', 'version-a', 'Live', $1, $2)
     on conflict (id) do nothing`,
    [projectId, environmentId],
  );
  await db.query(
    `insert into environment_pointers(
       id, tenant_id, project_id, environment_id, agent_id, deployment_id, revision
     ) values ('pointer-a', 'tenant-a', $1, $2, 'agent-a', 'deployment-a', 1)
     on conflict (id) do nothing`,
    [projectId, environmentId],
  );
}

async function createSession(sessionId: string, tenantId = "tenant-a") {
  await db.query(
    `insert into sessions(
       session_id, tenant_id, kind, visibility, root_session_id, active_agent_id,
       origin, descriptor
     ) values ($1, $2, 'root', 'user', $1, 'agent-a', 'channel', '{}')`,
    [sessionId, tenantId],
  );
}

async function expectChannelError(promise: Promise<unknown>, expected: {
  statusCode: number;
  code: string;
}) {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ChannelError);
  expect(caught).toMatchObject(expected);
  return caught as ChannelError;
}

beforeAll(() => {
  db = createDatabase(databaseUrl, 4);
});

beforeEach(async () => {
  await resetDatabase(db);
  await seedWorkspace();
  service = createChannelService(
    db,
    { publicBaseUrl: PUBLIC_BASE_URL, secretsKey: SECRETS_KEY },
  );
});

afterAll(async () => {
  await db?.pool.end();
});

describe("website appearance contract", () => {
  it("keeps recovered defaults and bounds", () => {
    expect(websiteAppearanceSchema.parse({})).toEqual(defaultWebsiteAppearance);
    expect(defaultWebsiteAppearance).toMatchObject({
      accent: "#3730a3",
      title: "Assistant",
      subtitle: "",
      theme: "light",
      greeting: "How can we help?",
      launcherLabel: "Chat",
      position: "bottom-right",
      quickReplies: [],
      avatarUrl: "",
      launcherSize: 56,
      windowWidth: 390,
      windowHeight: 620,
      borderRadius: 16,
      launcherOffset: 16,
      showBranding: true,
    });

    for (const [field, min, max] of [
      ["launcherSize", 44, 96],
      ["windowWidth", 300, 600],
      ["windowHeight", 360, 800],
      ["borderRadius", 0, 28],
      ["launcherOffset", 8, 48],
    ] as const) {
      expect(websiteAppearanceSchema.safeParse({ [field]: min }).success).toBe(true);
      expect(websiteAppearanceSchema.safeParse({ [field]: max }).success).toBe(true);
      expect(websiteAppearanceSchema.safeParse({ [field]: min - 1 }).success).toBe(false);
      expect(websiteAppearanceSchema.safeParse({ [field]: max + 1 }).success).toBe(false);
      expect(websiteAppearanceSchema.safeParse({ [field]: "50" }).success).toBe(false);
    }

    expect(websiteAppearanceSchema.safeParse({ quickReplies: ["a", "b", "c", "d", "e"] }).success).toBe(true);
    expect(websiteAppearanceSchema.safeParse({ quickReplies: ["a", "b", "c", "d", "e", "f"] }).success).toBe(false);
    expect(websiteAppearanceSchema.safeParse({ accent: "red" }).success).toBe(false);
    expect(websiteAppearanceSchema.safeParse({ theme: "system" }).success).toBe(false);
    expect(websiteAppearanceSchema.safeParse({ unknownField: true }).success).toBe(false);
  });

  it("accepts only safe avatar URLs", () => {
    for (const avatarUrl of [
      "",
      "https://images.example/avatar.png",
      "http://localhost:3007/avatar.png",
    ]) {
      expect(websiteAppearanceSchema.safeParse({ avatarUrl }).success).toBe(true);
    }
    for (const avatarUrl of [
      "javascript:alert(1)",
      "data:image/svg+xml,<svg/>",
      "http://images.example/avatar.png",
      "https://user:password@images.example/avatar.png",
      "/avatar.png",
    ]) {
      expect(websiteAppearanceSchema.safeParse({ avatarUrl }).success).toBe(false);
    }
  });

  it("publishes a self-contained catalogue for UI consumers", () => {
    const catalogue = channelCatalogue();
    expect(catalogue.kinds.map((entry) => entry.kind)).toEqual([
      "website",
      "whatsapp",
      "facebook",
      "instagram",
      "telegram",
    ]);
    expect(catalogue.kinds[0]).toMatchObject({
      kind: "website",
      implemented: true,
      requiresCredentials: false,
      requiresOrigins: true,
      supportsAppearance: true,
      requiresRouting: false,
      credentialFields: [],
    });
    expect(catalogue.kinds.find((entry) => entry.kind === "whatsapp")).toMatchObject({
      implemented: true,
      requiresCredentials: true,
      requiresOrigins: false,
      supportsAppearance: false,
      requiresRouting: true,
      capabilities: {
        templates: true,
        receipts: ["accepted", "sent", "delivered", "read", "failed"],
      },
    });
    expect(
      catalogue.kinds
        .find((entry) => entry.kind === "telegram")
        ?.credentialFields.map((field) => field.key),
    ).toEqual(["botToken", "verifyToken"]);
    expect(catalogue.defaultWebsiteAppearance).toEqual(defaultWebsiteAppearance);
    expect(catalogue.defaultLimits).toEqual(catalogue.limits.defaults);
    expect(catalogue.limits.bounds.maxMessageChars).toEqual({
      min: 1,
      max: 32768,
      default: 4000,
    });
  });
});

describe("channel management service", () => {
  it("creates before deployment with validated config, URLs, readiness and revision", async () => {
    const created = await service.createChannel(adminCaller, "agent-a", {
      kind: "website",
      name: "  Support site  ",
      config: {
        appearance: { title: "Support", accent: "#065f46", launcherSize: 72 },
        allowedOrigins: ["https://Example.com/", "http://localhost:3000", "https://example.com"],
        limits: { maxMessageChars: 2000 },
      },
    });

    expect(created).toMatchObject({
      tenantId: "tenant-a",
      projectId: "project-a",
      environmentId: "env-a",
      agentId: "agent-a",
      kind: "website",
      name: "Support site",
      status: "active",
      revision: 1,
      credentialsConfigured: false,
      readiness: {
        ready: false,
        reason: "AGENT_NOT_DEPLOYED",
        credentialsConfigured: false,
        lastEventAt: null,
      },
    });
    expect(created.publicKey).toMatch(/^wk_/);
    expect(created.config.appearance).toMatchObject({
      title: "Support",
      accent: "#065f46",
      launcherSize: 72,
      launcherLabel: "Chat",
      showBranding: true,
    });
    expect(created.config.allowedOrigins).toEqual([
      "https://example.com",
      "http://localhost:3000",
    ]);
    expect(created.config.limits).toMatchObject({
      maxMessageChars: 2000,
      requestsPerMinutePerIp: 60,
      maxConcurrentRuns: 2,
      monthlySpendCapUsd: null,
    });
    expect(created.scriptUrl).toBe(
      `${PUBLIC_BASE_URL}/v1/public/widgets/${created.publicKey}/widget.js`,
    );
    expect(created.embedSnippet).toBe(
      `<script async src="${created.scriptUrl}"></script>`,
    );
    expect(created.webhookUrl).toBeUndefined();

    const listed = await service.listChannels(adminCaller, "agent-a");
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: created.id, revision: 1 });

    const fetched = await service.getChannel(adminCaller, created.id);
    expect(fetched).toEqual(created);

    // Deploying makes the configured website channel ready without changing config.
    await seedDeployment();
    const ready = await service.getChannel(adminCaller, created.id);
    expect(ready.readiness).toEqual({
      ready: true,
      reason: null,
      credentialsConfigured: false,
      lastEventAt: null,
    });
  });

  it("returns structured field errors for invalid appearance, origins and limits", async () => {
    const appearanceError = await expectChannelError(
      service.createChannel(adminCaller, "agent-a", {
        kind: "website",
        appearance: { accent: "red", launcherSize: 10, quickReplies: ["1", "2", "3", "4", "5", "6"] },
      }),
      { statusCode: 400, code: "INVALID_CHANNEL_APPEARANCE" },
    );
    expect(appearanceError.fieldErrors.map((entry) => entry.fieldPath)).toEqual(
      expect.arrayContaining([
        "appearance.accent",
        "appearance.launcherSize",
        "appearance.quickReplies",
      ]),
    );

    const originError = await expectChannelError(
      service.createChannel(adminCaller, "agent-a", {
        kind: "website",
        allowedOrigins: [
          "https://user:password@example.com",
          "http://example.com",
          "https://example.com/path",
          "*",
        ],
      }),
      { statusCode: 400, code: "INVALID_CHANNEL_ORIGINS" },
    );
    expect(originError.fieldErrors.map((entry) => entry.fieldPath)).toEqual([
      "allowedOrigins[0]",
      "allowedOrigins[1]",
      "allowedOrigins[2]",
      "allowedOrigins[3]",
    ]);
    expect(originError.message).not.toContain("password");

    const limitsError = await expectChannelError(
      service.createChannel(adminCaller, "agent-a", {
        kind: "website",
        limits: { maxVisitorMessagesPerConversation: 0, unknownLimit: 1 },
      }),
      { statusCode: 400, code: "INVALID_CHANNEL_LIMITS" },
    );
    expect(limitsError.fieldErrors.map((entry) => entry.fieldPath)).toEqual(
      expect.arrayContaining([
        "limits.maxVisitorMessagesPerConversation",
        "limits.unknownLimit",
      ]),
    );

    await expectChannelError(
      service.createChannel(adminCaller, "agent-a", { kind: "telegram" }),
      { statusCode: 400, code: "INVALID_CHANNEL_CONFIG" },
    );
    const unknownKind = await expectChannelError(
      service.createChannel(adminCaller, "agent-a", { kind: "sms" }),
      { statusCode: 400, code: "INVALID_CHANNEL_KIND" },
    );
    expect(unknownKind.fieldPath).toBe("kind");
  });

  it("keeps credentials write-only, encrypted at rest and redacted from reads and errors", async () => {
    const secret = "channel_secret_token_123456789";
    const secondSecret = "channel_bot_token_987654321";
    const created = await service.createChannel(adminCaller, "agent-a", {
      kind: "website",
      allowedOrigins: ["https://example.com"],
      credentials: { accessToken: secret },
    });
    expect(created.credentialsConfigured).toBe(true);
    const serialized = JSON.stringify(created);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("credentials_encrypted");
    expect(serialized).not.toContain("credentialsEncrypted");

    const stored = await db.one<{ credentials_encrypted: string | null }>(
      `select credentials_encrypted from agent_channels where id = $1`,
      [created.id],
    );
    expect(stored?.credentials_encrypted).toBeTruthy();
    expect(stored?.credentials_encrypted).not.toContain(secret);
    expect(
      JSON.parse(decryptUiSecret(SECRETS_KEY, stored!.credentials_encrypted!)) as Record<string, string>,
    ).toEqual({ accessToken: secret });

    const updated = await service.updateChannel(adminCaller, created.id, {
      expectedRevision: 1,
      credentials: { accessToken: null, botToken: secondSecret },
    });
    expect(updated.revision).toBe(2);
    expect(JSON.stringify(updated)).not.toContain(secret);
    expect(JSON.stringify(updated)).not.toContain(secondSecret);
    const storedUpdated = await db.one<{ credentials_encrypted: string | null }>(
      `select credentials_encrypted from agent_channels where id = $1`,
      [created.id],
    );
    expect(
      JSON.parse(decryptUiSecret(SECRETS_KEY, storedUpdated!.credentials_encrypted!)) as Record<string, string>,
    ).toEqual({ botToken: secondSecret });

    const cleared = await service.updateChannel(adminCaller, created.id, {
      expectedRevision: 2,
      credentials: null,
    });
    expect(cleared.credentialsConfigured).toBe(false);

    const rejectedSecret = "credential_value_should_never_echo";
    const credentialError = await expectChannelError(
      service.createChannel(adminCaller, "agent-a", {
        kind: "website",
        credentials: { "bad key": rejectedSecret, token: "" },
      }),
      { statusCode: 400, code: "INVALID_CHANNEL_CREDENTIALS" },
    );
    expect(credentialError.fieldErrors.map((entry) => entry.fieldPath)).toEqual([
      "credentials.bad key",
      "credentials.token",
    ]);
    expect(JSON.stringify(credentialError)).not.toContain(rejectedSecret);
  });

  it("validates messaging routing and BYO credentials per provider with encrypted write-only storage", async () => {
    const appSecret = "private-app-secret-value";
    const accessToken = "private-access-token-value";
    const created = await service.createChannel(adminCaller, "agent-a", {
      kind: "whatsapp",
      config: {
        routing: {
          kind: "whatsapp",
          phoneNumberId: "123",
          apiVersion: "v24.0",
        },
      },
      credentials: { appSecret, accessToken },
    });
    expect(created).toMatchObject({
      kind: "whatsapp",
      credentialsConfigured: true,
      webhookSecretConfigured: true,
      readiness: {
        ready: false,
        reason: "AGENT_NOT_DEPLOYED",
        credentialsConfigured: true,
      },
      config: {
        allowedOrigins: [],
        routing: { kind: "whatsapp", phoneNumberId: "123", apiVersion: "v24.0" },
      },
    });
    expect(created.appearance).toBeUndefined();
    expect(created.webhookUrl).toBe(`${PUBLIC_BASE_URL}/v1/webhooks/channels/${created.id}`);
    expect(created.webhookVerifyToken).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(created.credentialHints).toEqual({
      accessToken: "••••alue",
      appSecret: "••••alue",
    });
    expect(JSON.stringify(created)).not.toContain(appSecret);
    expect(JSON.stringify(created)).not.toContain(accessToken);

    const stored = await db.one<{
      credentials_encrypted: string | null;
      webhook_secret_hash: string | null;
    }>(
      `select credentials_encrypted, webhook_secret_hash from agent_channels where id = $1`,
      [created.id],
    );
    expect(stored?.credentials_encrypted).toBeTruthy();
    expect(stored?.credentials_encrypted).not.toContain(appSecret);
    expect(stored?.webhook_secret_hash).toBe(
      createHash("sha256").update(created.webhookVerifyToken!).digest("hex"),
    );

    const fetched = await service.getChannel(adminCaller, created.id);
    expect(fetched.webhookVerifyToken).toBeUndefined();
    expect(JSON.stringify(fetched)).not.toContain(appSecret);
    expect(fetched.credentialHints).toEqual(created.credentialHints);

    await seedDeployment();
    const ready = await service.getChannel(adminCaller, created.id);
    expect(ready.readiness).toEqual({
      ready: true,
      reason: null,
      credentialsConfigured: true,
      lastEventAt: null,
    });

    const rotated = await service.updateChannel(adminCaller, created.id, {
      expectedRevision: 1,
      rotateWebhookSecret: true,
    });
    expect(rotated.revision).toBe(2);
    expect(rotated.webhookVerifyToken).toBeTruthy();
    expect(rotated.webhookVerifyToken).not.toBe(created.webhookVerifyToken);
    await expect(
      service.verifyMessagingWebhookChallenge(created.id, {
        "hub.mode": "subscribe",
        "hub.verify_token": created.webhookVerifyToken,
        "hub.challenge": "old",
      }),
    ).rejects.toMatchObject({ code: "CHANNEL_WEBHOOK_CHALLENGE_INVALID" });
    expect(
      await service.verifyMessagingWebhookChallenge(created.id, {
        "hub.mode": "subscribe",
        "hub.verify_token": rotated.webhookVerifyToken,
        "hub.challenge": "new-challenge",
      }),
    ).toBe("new-challenge");

    // Provider routing validation: wrong kind, malformed ids and website-only fields.
    const wrongKind = await expectChannelError(
      service.createChannel(adminCaller, "agent-a", {
        kind: "facebook",
        routing: { kind: "whatsapp", phoneNumberId: "123" },
      }),
      { statusCode: 400, code: "INVALID_CHANNEL_CONFIG" },
    );
    expect(wrongKind.fieldErrors[0]).toMatchObject({ fieldPath: "routing.kind" });
    await expectChannelError(
      service.createChannel(adminCaller, "agent-a", {
        kind: "instagram",
        routing: { kind: "instagram", accountId: "ig-1", mode: "meta" },
      }),
      { statusCode: 400, code: "INVALID_CHANNEL_CONFIG" },
    );
    await expectChannelError(
      service.createChannel(adminCaller, "agent-a", {
        kind: "website",
        routing: { kind: "telegram", botId: "123" },
      }),
      { statusCode: 400, code: "INVALID_CHANNEL_CONFIG" },
    );
    await expectChannelError(
      service.createChannel(adminCaller, "agent-a", {
        kind: "whatsapp",
        routing: { kind: "whatsapp", phoneNumberId: "123" },
        allowedOrigins: ["https://example.com"],
      }),
      { statusCode: 400, code: "INVALID_CHANNEL_ORIGINS" },
    );

    // Telegram validates the token shape and matches its bot id to routing.botId.
    const telegram = await service.createChannel(adminCaller, "agent-a", {
      kind: "telegram",
      routing: { kind: "telegram", botId: "777" },
      credentials: { botToken: "777:fixture-token" },
    });
    expect(telegram.credentialsConfigured).toBe(true);
    expect(telegram.webhookSecretConfigured).toBe(true);
    const mismatch = await expectChannelError(
      service.createChannel(adminCaller, "agent-a", {
        kind: "telegram",
        routing: { kind: "telegram", botId: "777" },
        credentials: { botToken: "888:fixture-token" },
      }),
      { statusCode: 400, code: "INVALID_CHANNEL_CREDENTIALS" },
    );
    expect(mismatch.fieldErrors[0]).toMatchObject({ fieldPath: "credentials.botToken" });

    const rejectedSecret = "super-private-value-never-echo";
    const invalid = await expectChannelError(
      service.createChannel(adminCaller, "agent-a", {
        kind: "whatsapp",
        routing: { kind: "whatsapp", phoneNumberId: "123" },
        credentials: {
          appSecret: rejectedSecret,
          unknownKey: rejectedSecret,
          accessToken: "bad\nvalue",
        },
      }),
      { statusCode: 400, code: "INVALID_CHANNEL_CREDENTIALS" },
    );
    expect(invalid.fieldErrors.map((entry) => entry.fieldPath)).toEqual(
      expect.arrayContaining([
        "credentials.unknownKey",
        "credentials.accessToken",
      ]),
    );
    expect(JSON.stringify(invalid)).not.toContain(rejectedSecret);
  });

  it("verifies raw messaging signatures, provider routing and normalized fixtures", async () => {
    const fixture = JSON.parse(
      readFileSync(new URL("./fixtures/channels/whatsapp.json", import.meta.url), "utf8"),
    ) as { webhook: unknown; routing: Record<string, unknown> };
    const appSecret = "fixture-app-secret";
    const created = await service.createChannel(adminCaller, "agent-a", {
      kind: "whatsapp",
      routing: fixture.routing,
      credentials: { appSecret, accessToken: "fixture-access-token" },
    });
    const rawBody = Buffer.from(JSON.stringify(fixture.webhook));
    const signature = `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;

    const verified = await service.verifyMessagingWebhookSignature(
      created.id,
      rawBody,
      { "x-hub-signature-256": signature },
    );
    expect(verified.routing).toEqual(fixture.routing);

    await expect(
      service.verifyMessagingWebhookSignature(created.id, Buffer.from("{}"), {
        "x-hub-signature-256": signature,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    const events = service.normalizeMessagingWebhookPayload(verified, rawBody);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.assetId === "123")).toBe(true);

    // Routing mismatch in a correctly signed payload is rejected before delivery.
    const wrongRouting = JSON.parse(
      JSON.stringify(fixture.webhook).replaceAll('"123"', '"999"'),
    ) as unknown;
    const wrongRaw = Buffer.from(JSON.stringify(wrongRouting));
    const wrongSignature = `sha256=${createHmac("sha256", appSecret).update(wrongRaw).digest("hex")}`;
    const target = await service.verifyMessagingWebhookSignature(created.id, wrongRaw, {
      "x-hub-signature-256": wrongSignature,
    });
    expect(() => service.normalizeMessagingWebhookPayload(target, wrongRaw)).toThrowError(
      /webhook/i,
    );

    // Telegram webhook verification uses the generated secret token hash.
    const telegram = await service.createChannel(adminCaller, "agent-a", {
      kind: "telegram",
      routing: { kind: "telegram", botId: "123" },
      credentials: { botToken: "123:fixture-bot-token" },
    });
    const telegramRaw = Buffer.from(
      JSON.stringify({
        update_id: 1,
        message: {
          message_id: 10,
          date: 1700000000,
          chat: { id: 42, type: "private" },
          from: { id: 42, is_bot: false },
          text: "hello",
        },
      }),
    );
    const verifiedTelegram = await service.verifyMessagingWebhookSignature(
      telegram.id,
      telegramRaw,
      { "x-telegram-bot-api-secret-token": telegram.webhookVerifyToken! },
    );
    expect(verifiedTelegram.routing).toEqual({ kind: "telegram", botId: "123" });
    expect(service.normalizeMessagingWebhookPayload(verifiedTelegram, telegramRaw)).toHaveLength(1);
    await expect(
      service.verifyMessagingWebhookSignature(telegram.id, telegramRaw, {
        "x-telegram-bot-api-secret-token": "wrong-secret",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      service.verifyMessagingWebhookChallenge(telegram.id, {}),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("enforces pause, origins, public URL and optimistic revision", async () => {
    await seedDeployment();
    const created = await service.createChannel(adminCaller, "agent-a", {
      kind: "website",
      allowedOrigins: ["https://example.com"],
    });
    expect(created.readiness.ready).toBe(true);

    await expectChannelError(
      service.updateChannel(adminCaller, created.id, { status: "paused" }),
      { statusCode: 400, code: "REVISION_REQUIRED" },
    );
    const paused = await service.updateChannel(adminCaller, created.id, {
      expectedRevision: 1,
      status: "paused",
    });
    expect(paused.revision).toBe(2);
    expect(paused.readiness).toMatchObject({
      ready: false,
      reason: "CHANNEL_PAUSED",
      credentialsConfigured: false,
    });

    const conflict = await expectChannelError(
      service.updateChannel(adminCaller, created.id, {
        expectedRevision: 1,
        status: "active",
      }),
      { statusCode: 409, code: "REVISION_CONFLICT" },
    );
    expect(conflict.details).toEqual({ currentRevision: 2 });

    const noOrigins = await service.updateChannel(adminCaller, created.id, {
      expectedRevision: 2,
      status: "active",
      allowedOrigins: [],
    });
    expect(noOrigins.revision).toBe(3);
    expect(noOrigins.readiness).toMatchObject({
      ready: false,
      reason: "MISSING_ORIGINS",
    });

    const unconfiguredUrlService = createChannelService(db, {
      publicBaseUrl: null,
      secretsKey: SECRETS_KEY,
    });
    const withOrigins = await service.updateChannel(adminCaller, created.id, {
      expectedRevision: 3,
      allowedOrigins: ["https://example.com"],
      appearance: { title: "Updated" },
    });
    expect(withOrigins.config.appearance?.title).toBe("Updated");
    expect(withOrigins.config.appearance?.greeting).toBe("How can we help?");
    const unconfigured = await unconfiguredUrlService.getChannel(adminCaller, created.id);
    expect(unconfigured.readiness).toMatchObject({
      ready: false,
      reason: "PUBLIC_URL_UNSET",
    });
    expect(unconfigured.scriptUrl).toBeUndefined();
    expect(unconfigured.embedSnippet).toBeUndefined();

    // Removing the live pointer makes the channel not deployed again.
    await db.query(`delete from environment_pointers where id = 'pointer-a'`);
    const undeployed = await service.getChannel(adminCaller, created.id);
    expect(undeployed.readiness).toMatchObject({
      ready: false,
      reason: "AGENT_NOT_DEPLOYED",
    });
  });

  it("scopes reads and mutations to tenant, project, agent and permissions", async () => {
    const created = await service.createChannel(adminCaller, "agent-a", {
      kind: "website",
      allowedOrigins: ["https://example.com"],
    });

    expect(await service.listChannels(readerCaller, "agent-a")).toHaveLength(1);
    expect(await service.getChannel(readerCaller, created.id)).toMatchObject({ id: created.id });
    await expectChannelError(
      service.createChannel(readerCaller, "agent-a", { kind: "website" }),
      { statusCode: 403, code: "FORBIDDEN" },
    );
    await expectChannelError(
      service.updateChannel(readerCaller, created.id, { expectedRevision: 1, name: "Nope" }),
      { statusCode: 403, code: "FORBIDDEN" },
    );
    await expectChannelError(service.deleteChannel(readerCaller, created.id), {
      statusCode: 403,
      code: "FORBIDDEN",
    });

    const restrictedCaller: ChannelCaller = {
      tenantId: "tenant-a",
      principalId: "principal-restricted",
      role: "admin",
      grants: ["*"],
      restrictedProjectId: "project-b",
    };
    await expectChannelError(service.getChannel(restrictedCaller, created.id), {
      statusCode: 404,
      code: "NOT_FOUND",
    });
    await expectChannelError(service.listChannels(restrictedCaller, "agent-a"), {
      statusCode: 404,
      code: "NOT_FOUND",
    });
    await expectChannelError(
      service.createChannel(restrictedCaller, "agent-a", { kind: "website" }),
      { statusCode: 404, code: "NOT_FOUND" },
    );

    const otherTenantCaller: ChannelCaller = {
      tenantId: "tenant-b",
      principalId: "principal-other",
      role: "admin",
      grants: ["*"],
    };
    await expectChannelError(service.getChannel(otherTenantCaller, created.id), {
      statusCode: 404,
      code: "NOT_FOUND",
    });
    await expectChannelError(service.listChannels(otherTenantCaller, "agent-a"), {
      statusCode: 404,
      code: "NOT_FOUND",
    });
    await expectChannelError(
      service.updateChannel(otherTenantCaller, created.id, {
        expectedRevision: 1,
        name: "Hijacked",
      }),
      { statusCode: 404, code: "NOT_FOUND" },
    );
    await expectChannelError(service.deleteChannel(otherTenantCaller, created.id), {
      statusCode: 404,
      code: "NOT_FOUND",
    });

    const scopedAuthor: ChannelCaller = {
      tenantId: "tenant-a",
      principalId: "principal-author",
      role: "user",
      grants: ["agents:write"],
      scopedGrants: true,
    };
    const second = await service.createChannel(scopedAuthor, "agent-a", {
      kind: "website",
    });
    expect(second.name).toBe("Website");

    const unknownField = await expectChannelError(
      service.updateChannel(adminCaller, created.id, {
        expectedRevision: 1,
        agentId: "agent-b",
      }),
      { statusCode: 400, code: "INVALID_CHANNEL_REQUEST" },
    );
    expect(unknownField.fieldErrors).toEqual([
      { fieldPath: "agentId", message: 'Unknown field "agentId".' },
    ]);
  });

  it("persists scoped conversations, generates opaque peers and cascades on channel delete", async () => {
    const created = await service.createChannel(adminCaller, "agent-a", {
      kind: "website",
      allowedOrigins: ["https://example.com"],
    });
    const other = await service.createChannel(adminCaller, "agent-a", {
      kind: "website",
      allowedOrigins: ["https://example.com"],
    });
    await createSession("session-one");
    await createSession("session-two");
    await createSession("session-other", "tenant-b");

    const first = await insertChannelConversationRow(db, {
      tenantId: "tenant-a",
      channelId: created.id,
      sessionId: "session-one",
      visitorTokenHash: "hash-one",
      visitorTokenExpiresAt: new Date(Date.now() + 60_000),
    });
    expect(first.id).toMatch(/^cc_/);
    expect(first.external_peer_id).toMatch(/^peer_/);
    expect(first.status).toBe("active");

    const second = await insertChannelConversationRow(db, {
      tenantId: "tenant-a",
      channelId: created.id,
      sessionId: "session-two",
    });
    expect(second.external_peer_id).not.toBe(first.external_peer_id);

    // Duplicate visitor token hash across conversations is rejected.
    await expect(
      insertChannelConversationRow(db, {
        tenantId: "tenant-a",
        channelId: other.id,
        sessionId: "session-two",
        visitorTokenHash: "hash-one",
      }),
    ).rejects.toMatchObject({ code: "23505" });

    // Same external peer is allowed per channel but not twice on one channel.
    await insertChannelConversationRow(db, {
      tenantId: "tenant-a",
      channelId: other.id,
      sessionId: "session-two",
      externalPeerId: first.external_peer_id,
    });
    await expect(
      insertChannelConversationRow(db, {
        tenantId: "tenant-a",
        channelId: created.id,
        sessionId: "session-two",
        externalPeerId: first.external_peer_id,
      }),
    ).rejects.toMatchObject({ code: "23505" });

    // Cross-tenant session references and channel references fail the composite FKs.
    await expect(
      insertChannelConversationRow(db, {
        tenantId: "tenant-a",
        channelId: created.id,
        sessionId: "session-other",
      }),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      insertChannelConversationRow(db, {
        tenantId: "tenant-a",
        channelId: "missing-channel",
        sessionId: "session-two",
      }),
    ).rejects.toMatchObject({ code: "23503" });

    const deleted = await service.deleteChannel(adminCaller, created.id);
    expect(deleted).toEqual({ id: created.id, deleted: true });
    expect(await getChannelConversationRow(db, "tenant-a", first.id)).toBeUndefined();
    expect(await getChannelConversationRow(db, "tenant-a", second.id)).toBeUndefined();
    expect((await listAgentChannelRows(db, "tenant-a", "agent-a")).map((row) => row.id)).toEqual([
      other.id,
    ]);
  });

  it("rejects corrupted stored configuration without substituting defaults", async () => {
    const channel = await service.createChannel(adminCaller, "agent-a", { kind: "website" });
    await db.query(
      "update agent_channels set config_json = jsonb_set(config_json, '{limits}', 'false'::jsonb) where id = $1",
      [channel.id],
    );
    await expect(service.getChannel(adminCaller, channel.id)).rejects.toMatchObject({
      statusCode: 500,
      code: "CHANNEL_CONFIG_INVALID",
    });
  });

  it("enforces tenant consistency on direct channel inserts", async () => {
    await expect(
      db.query(
        `insert into agent_channels(
           id, tenant_id, project_id, environment_id, agent_id, kind, name, public_key, config_json
         ) values (
           'bad-channel', 'tenant-a', 'project-a', 'env-a', 'agent-other', 'website',
           'Bad', 'wk_bad', '{}'::jsonb
         )`,
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });
});
