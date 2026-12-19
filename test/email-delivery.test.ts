import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { buildInvitationEmail } from "../apps/api/src/emails.js";
import { createResendMailer, type Mailer, type MailMessage } from "../apps/api/src/mailer.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createScriptedModelAdapter } from "@kasitek/runtime";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for email delivery tests");

let db: Database;

const TENANT = "tenant-email";

function config(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 3100,
    databaseUrl,
    apiKey: "test-key",
    tenantId: TENANT,
    principalId: "principal-admin",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "email-delivery-test",
    rateLimitPerMinute: 10_000,
    rateLimitStore: "memory",
    maxConcurrentRequests: 200,
    maxRequestsPerSocket: 1_000,
    requestTimeoutMs: 30_000,
    dbPoolMax: 10,
    registrationMode: "invite",
    publicBaseUrl: "https://agents.example.com",
    ...overrides,
  };
}

async function appFor(options: { mailer?: Mailer | null } = {}): Promise<FastifyInstance> {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: TENANT,
    tenantName: "Email",
    principalId: "principal-admin",
    apiKey: "test-key",
    role: "admin",
  });
  const app = buildApp({
    db,
    config: config(),
    modelFactory: () => createScriptedModelAdapter([]),
    ...(options.mailer ? { mailer: options.mailer } : {}),
  });
  await app.ready();
  return app;
}

function captureMailer(sent: MailMessage[]): Mailer {
  return {
    async send(message) {
      sent.push({ ...message });
    },
  };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

describe("invitation email template", () => {
  it("builds role-aware text and HTML with an escaped link", () => {
    const email = buildInvitationEmail({
      inviteUrl: "https://agents.example.com/ui?invite=secret-token&email=a%40example.com",
      expiresInDays: 7,
      role: "admin",
    });
    expect(email.subject).toBe("You're invited to KasiTek Agents");
    expect(email.text).toContain("workspace admin");
    expect(email.text).toContain("expires in 7 days");
    expect(email.text).toContain("invite=secret-token&email=a%40example.com");
    expect(email.html).toContain("workspace admin");
    expect(email.html).toContain("invite=secret-token&amp;email=a%40example.com");
    expect(email.html).toContain("Accept invitation");
  });
});

describe("POST /v1/users/invitations email delivery", () => {
  it("emails the invitation when a mailer is configured and keeps the shareable link", async () => {
    const sent: MailMessage[] = [];
    const app = await appFor({ mailer: captureMailer(sent) });
    try {
      const userInvite = await app.inject({
        method: "POST",
        url: "/v1/users/invitations",
        headers: { authorization: "Bearer test-key" },
        payload: { email: "newbie@example.com", role: "user" },
      });
      expect(userInvite.statusCode, userInvite.body).toBe(200);
      const userBody = userInvite.json();
      expect(userBody.emailSent).toBe(true);
      expect(userBody.inviteUrl).toBe(
        `https://agents.example.com/ui?invite=${encodeURIComponent(userBody.inviteToken)}&email=newbie%40example.com`,
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]!.to).toBe("newbie@example.com");
      expect(sent[0]!.subject).toBe("You're invited to KasiTek Agents");
      expect(sent[0]!.text).toContain(userBody.inviteUrl);
      expect(sent[0]!.text).toContain("workspace member");
      expect(sent[0]!.text).toContain("expires in 7 days");
      expect(sent[0]!.html).toContain("Accept invitation");

      const adminInvite = await app.inject({
        method: "POST",
        url: "/v1/users/invitations",
        headers: { authorization: "Bearer test-key" },
        payload: { email: "boss@example.com", role: "admin" },
      });
      expect(adminInvite.statusCode).toBe(200);
      expect(adminInvite.json().emailSent).toBe(true);
      expect(sent).toHaveLength(2);
      expect(sent[1]!.to).toBe("boss@example.com");
      expect(sent[1]!.text).toContain("workspace admin");

      const audits = await db.query<{ metadata: Record<string, unknown> }>(
        `select metadata from audit_log where action = 'user.invite' order by created_at asc`,
      );
      expect(audits).toHaveLength(2);
      expect(audits[0]!.metadata).toMatchObject({
        email: "newbie@example.com",
        role: "user",
        emailSent: true,
      });
    } finally {
      await app.close();
    }
  });

  it("returns the invite link without sending when no mailer is configured", async () => {
    const app = await appFor({ mailer: null });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/users/invitations",
        headers: { authorization: "Bearer test-key" },
        payload: { email: "manual@example.com", role: "user" },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.emailSent).toBe(false);
      expect(body.inviteUrl).toContain("https://agents.example.com/ui?invite=");
      expect(body.inviteToken).toBeTruthy();

      const audits = await db.query<{ metadata: Record<string, unknown> }>(
        `select metadata from audit_log where action = 'user.invite'`,
      );
      expect(audits[0]!.metadata).toMatchObject({ emailSent: false });
    } finally {
      await app.close();
    }
  });

  it("keeps the invitation and link when email delivery fails", async () => {
    const app = await appFor({
      mailer: {
        async send() {
          throw new Error("smtp offline");
        },
      },
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/users/invitations",
        headers: { authorization: "Bearer test-key" },
        payload: { email: "fallback@example.com", role: "user" },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.emailSent).toBe(false);
      expect(body.inviteUrl).toContain("/ui?invite=");
      const row = await db.one<{ id: string }>(
        `select id from user_invitations where lower(email) = 'fallback@example.com'`,
      );
      expect(row?.id).toBeTruthy();
    } finally {
      await app.close();
    }
  });
});

describe("Resend HTTP mailer", () => {
  it("posts the message to Resend with bearer auth", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response(JSON.stringify({ id: "email_1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const mailer = createResendMailer({
      apiKey: "re_test_key",
      from: "KasiTek Agents <no-reply@example.com>",
      fetchImpl: fakeFetch,
    });
    await mailer.send({
      to: "team@example.com",
      subject: "Hello",
      text: "Plain body",
      html: "<p>HTML body</p>",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    expect(calls[0]!.init?.method).toBe("POST");
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer re_test_key");
    expect(headers["content-type"]).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      from: "KasiTek Agents <no-reply@example.com>",
      to: ["team@example.com"],
      subject: "Hello",
      text: "Plain body",
      html: "<p>HTML body</p>",
    });
  });

  it("throws a status error when Resend rejects the request", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ message: "invalid key" }), { status: 401 })) as typeof fetch;
    const mailer = createResendMailer({ apiKey: "re_bad", fetchImpl: fakeFetch });
    await expect(
      mailer.send({ to: "team@example.com", subject: "Hello", text: "Hi", html: "<p>Hi</p>" }),
    ).rejects.toThrow(/HTTP 401/);
  });
});
