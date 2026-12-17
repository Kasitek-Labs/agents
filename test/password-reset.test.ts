import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { buildPasswordResetEmail } from "../apps/api/src/emails.js";
import type { Mailer } from "../apps/api/src/mailer.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { hashApiKey, seedIdentity } from "../packages/core/src/auth.js";
import { createAccount, verifyPassword } from "../packages/core/src/accounts.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createScriptedModelAdapter } from "@kasitek/runtime";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for password reset tests");

let db: Database;

const TENANT = "tenant-accounts";

interface SentMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

function captureMailer(sent: SentMail[]): Mailer {
  return {
    async send(message) {
      sent.push({ ...message });
    },
  };
}

const config = (overrides: Partial<ServerConfig> = {}): ServerConfig => ({
  port: 3100,
  databaseUrl,
  apiKey: "test-key",
  tenantId: TENANT,
  principalId: "principal-admin",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "password-reset-test",
  rateLimitPerMinute: 10_000,
  rateLimitStore: "memory",
  maxConcurrentRequests: 200,
  maxRequestsPerSocket: 1_000,
  requestTimeoutMs: 30_000,
  dbPoolMax: 10,
  registrationMode: "invite",
  publicBaseUrl: "https://agents.example.com",
  passwordResetTtlSeconds: 1_800,
  ui: {
    enabled: true,
    sessionSecret: "password-reset-ui-session-secret-32chars",
    sessionTtlSeconds: 28_800,
    secureCookies: false,
  },
  ...overrides,
});

async function appFor(options: {
  config?: Partial<ServerConfig>;
  mailer?: Mailer | null;
} = {}): Promise<{ app: FastifyInstance; sent: SentMail[] }> {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: TENANT,
    tenantName: "Accounts",
    principalId: "principal-admin",
    apiKey: "test-key",
    role: "admin",
  });
  await seedIdentity(db, {
    tenantId: "tenant-other",
    tenantName: "Other",
    principalId: "principal-other",
    apiKey: "other-key",
    role: "admin",
  });
  const sent: SentMail[] = [];
  const mailer = options.mailer === null ? undefined : (options.mailer ?? captureMailer(sent));
  const app = buildApp({
    db,
    config: config(options.config),
    modelFactory: () => createScriptedModelAdapter([]),
    ...(mailer ? { mailer } : {}),
  });
  await app.ready();
  return { app, sent };
}

function cookieFrom(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return String(value).split(";")[0]!;
}

async function login(
  app: FastifyInstance,
  email: string,
  password: string,
): Promise<{ status: number; cookie: string }> {
  const response = await app.inject({
    method: "POST",
    url: "/ui/login",
    payload: { email, password },
  });
  return {
    status: response.statusCode,
    cookie: response.statusCode === 200 ? cookieFrom(response) : "",
  };
}

async function seedProgrammaticKey(principalId: string, key: string, label: string): Promise<void> {
  await db.query(
    `insert into api_keys(key_hash, tenant_id, principal_id, label)
     values ($1, $2, $3, $4)`,
    [hashApiKey(key), TENANT, principalId, label],
  );
}

function resetUrlFromMail(mail: SentMail): string {
  const match = mail.text.match(/https?:\/\/\S+\/ui\/reset-password\?token=[^\s]+/);
  expect(match?.[0]).toBeTruthy();
  return match![0];
}

function tokenFromResetUrl(resetUrl: string): string {
  const url = new URL(resetUrl);
  expect(url.pathname).toBe("/ui/reset-password");
  const token = url.searchParams.get("token");
  expect(token).toBeTruthy();
  return token!;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

describe("password reset email content", () => {
  it("renders link, expiry and escaped display name", () => {
    const email = buildPasswordResetEmail({
      resetUrl: "https://agents.example.com/ui/reset-password?token=abc",
      expiresInMinutes: 30,
      displayName: "Ada <Admin>",
    });
    expect(email.subject).toContain("Reset your KasiTek Agents password");
    expect(email.text).toContain("https://agents.example.com/ui/reset-password?token=abc");
    expect(email.text).toContain("expires in 30 minutes");
    expect(email.html).toContain("Hi Ada &lt;Admin&gt;,");
    expect(email.html).toContain('href="https://agents.example.com/ui/reset-password?token=abc"');
  });

  it("uses singular minute wording for a one-minute expiry", () => {
    const email = buildPasswordResetEmail({
      resetUrl: "https://agents.example.com/ui/reset-password?token=abc",
      expiresInMinutes: 1,
    });
    expect(email.text).toContain("expires in 1 minute and can be used once");
    expect(email.html).toContain("expires in 1 minute and can be used once");
  });
});

describe("POST /ui/account/forgot-password and reset-password", () => {
  it("mails a hashed single-use link for active accounts and keeps responses generic", async () => {
    const { app, sent } = await appFor();
    try {
      const account = await createAccount(db, {
        tenantId: TENANT,
        email: "ada@example.com",
        password: "old-password-123",
        displayName: "Ada Lovelace",
        role: "admin",
      });
      const disabled = await createAccount(db, {
        tenantId: TENANT,
        email: "disabled@example.com",
        password: "old-password-123",
      });
      await db.query(`update user_accounts set status = 'disabled' where id = $1`, [disabled.id]);
      await createAccount(db, {
        tenantId: "tenant-other",
        email: "other@example.com",
        password: "old-password-123",
      });

      const authConfig = await app.inject({ method: "GET", url: "/ui/auth/config" });
      expect(authConfig.statusCode).toBe(200);
      expect(authConfig.json().passwordResetEnabled).toBe(true);

      const before = Date.now();
      const requested = await app.inject({
        method: "POST",
        url: "/ui/account/forgot-password",
        payload: { email: "  ADA@Example.com " },
      });
      expect(requested.statusCode).toBe(200);
      expect(requested.json()).toEqual({ sent: true });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.to).toBe("ada@example.com");
      expect(sent[0]!.subject).toBe("Reset your KasiTek Agents password");
      expect(sent[0]!.text).toContain("Hi Ada Lovelace,");
      expect(sent[0]!.text).toContain("expires in 30 minutes");
      expect(sent[0]!.html).toContain("Reset password");
      const resetUrl = resetUrlFromMail(sent[0]!);
      expect(resetUrl.startsWith("https://agents.example.com/ui/reset-password?token=")).toBe(true);
      const token = tokenFromResetUrl(resetUrl);

      const rows = await db.query<{ token_hash: string; expires_at: Date; used_at: Date | null }>(
        `select token_hash, expires_at, used_at from password_reset_tokens where account_id = $1`,
        [account.id],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.token_hash).toMatch(/^[a-f0-9]{64}$/);
      expect(rows[0]!.token_hash).not.toBe(token);
      expect(rows[0]!.token_hash).not.toContain(token);
      expect(rows[0]!.used_at).toBeNull();
      expect(new Date(rows[0]!.expires_at).getTime()).toBeGreaterThan(before + 29 * 60_000);
      expect(new Date(rows[0]!.expires_at).getTime()).toBeLessThanOrEqual(before + 31 * 60_000);

      const audits = await db.query<{ action: string; metadata: Record<string, unknown> }>(
        `select action, metadata from audit_log where action = 'user.password.reset_requested'`,
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]!.metadata).toEqual({ source: "email_link" });
      expect(JSON.stringify(audits[0])).not.toContain(token);
      expect(JSON.stringify(audits[0])).not.toContain("ada@example.com");

      for (const email of ["missing@example.com", "disabled@example.com", "other@example.com", "not-an-email"]) {
        const generic = await app.inject({
          method: "POST",
          url: "/ui/account/forgot-password",
          payload: { email },
        });
        expect(generic.statusCode, email).toBe(200);
        expect(generic.json(), email).toEqual({ sent: true });
      }
      expect(sent).toHaveLength(1);

      const missing = await app.inject({
        method: "POST",
        url: "/ui/account/forgot-password",
        payload: {},
      });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().error.code).toBe("INVALID_EMAIL");
    } finally {
      await app.close();
    }
  });

  it("resets the password once, revokes UI sessions/login keys and keeps programmatic keys", async () => {
    const { app, sent } = await appFor();
    try {
      const account = await createAccount(db, {
        tenantId: TENANT,
        email: "reset@example.com",
        password: "old-password-123",
        role: "admin",
      });
      await seedProgrammaticKey(account.principal_id, "programmatic-key", "dev-laptop");
      await seedProgrammaticKey(account.principal_id, "oauth-key", "oauth:evals");
      const first = await login(app, "reset@example.com", "old-password-123");
      const second = await login(app, "reset@example.com", "old-password-123");
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);

      const requested = await app.inject({
        method: "POST",
        url: "/ui/account/forgot-password",
        payload: { email: "reset@example.com" },
      });
      expect(requested.statusCode).toBe(200);
      const token = tokenFromResetUrl(resetUrlFromMail(sent[0]!));

      const reset = await app.inject({
        method: "POST",
        url: "/ui/account/reset-password",
        payload: { token, newPassword: "new-password-456" },
      });
      expect(reset.statusCode, reset.body).toBe(200);
      expect(reset.json()).toEqual({ reset: true });

      const updated = await db.query<{ password_hash: string }>(
        `select password_hash from user_accounts where id = $1`,
        [account.id],
      );
      expect(await verifyPassword("old-password-123", updated[0]!.password_hash)).toBe(false);
      expect(await verifyPassword("new-password-456", updated[0]!.password_hash)).toBe(true);

      for (const session of [first, second]) {
        const check = await app.inject({
          method: "GET",
          url: "/ui/session",
          headers: { cookie: session.cookie },
        });
        expect(check.statusCode).toBe(401);
      }
      const keys = await db.query<{ revoked_at: Date | null; label: string }>(
        `select revoked_at, label from api_keys where principal_id = $1 order by label`,
        [account.principal_id],
      );
      const uiLoginKeys = keys.filter((row) => row.label === "ui-login");
      expect(uiLoginKeys).toHaveLength(2);
      expect(uiLoginKeys.every((row) => row.revoked_at !== null)).toBe(true);
      expect(keys.filter((row) => row.label !== "ui-login").every((row) => row.revoked_at === null)).toBe(true);
      const authMe = await app.inject({
        method: "GET",
        url: "/v1/auth/me",
        headers: { authorization: "Bearer programmatic-key" },
      });
      expect(authMe.statusCode).toBe(200);

      expect((await login(app, "reset@example.com", "old-password-123")).status).toBe(401);
      expect((await login(app, "reset@example.com", "new-password-456")).status).toBe(200);

      const reused = await app.inject({
        method: "POST",
        url: "/ui/account/reset-password",
        payload: { token, newPassword: "another-password-789" },
      });
      expect(reused.statusCode).toBe(400);
      expect(reused.json().error.code).toBe("INVALID_RESET_TOKEN");

      const audits = await db.query<{ action: string; metadata: Record<string, unknown> }>(
        `select action, metadata from audit_log where action = 'user.password.reset'`,
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]!.metadata).toMatchObject({
        source: "email_link",
        revokedSessions: 2,
        revokedLoginKeys: 2,
      });
      const auditText = JSON.stringify(audits[0]);
      expect(auditText).not.toContain(token);
      expect(auditText).not.toContain("new-password-456");
      expect(auditText).not.toContain("old-password-123");
    } finally {
      await app.close();
    }
  });

  it("invalidates older links, expires tokens and keeps tokens on validation errors", async () => {
    const { app, sent } = await appFor();
    try {
      await createAccount(db, {
        tenantId: TENANT,
        email: "expiry@example.com",
        password: "old-password-123",
      });

      const requestLink = async () => {
        const response = await app.inject({
          method: "POST",
          url: "/ui/account/forgot-password",
          payload: { email: "expiry@example.com" },
        });
        expect(response.statusCode).toBe(200);
        return tokenFromResetUrl(resetUrlFromMail(sent[sent.length - 1]!));
      };

      const firstToken = await requestLink();
      const secondToken = await requestLink();
      expect(firstToken).not.toBe(secondToken);

      const stale = await app.inject({
        method: "POST",
        url: "/ui/account/reset-password",
        payload: { token: firstToken, newPassword: "new-password-456" },
      });
      expect(stale.statusCode).toBe(400);
      expect(stale.json().error.code).toBe("INVALID_RESET_TOKEN");

      const weak = await app.inject({
        method: "POST",
        url: "/ui/account/reset-password",
        payload: { token: secondToken, newPassword: "short" },
      });
      expect(weak.statusCode).toBe(400);
      expect(weak.json().error.code).toBe("WEAK_PASSWORD");

      const unchanged = await app.inject({
        method: "POST",
        url: "/ui/account/reset-password",
        payload: { token: secondToken, newPassword: "old-password-123" },
      });
      expect(unchanged.statusCode).toBe(400);
      expect(unchanged.json().error.code).toBe("PASSWORD_UNCHANGED");

      await db.query(
        `update password_reset_tokens
         set expires_at = now() - interval '1 minute'
         where used_at is null`,
      );
      const expired = await app.inject({
        method: "POST",
        url: "/ui/account/reset-password",
        payload: { token: secondToken, newPassword: "new-password-456" },
      });
      expect(expired.statusCode).toBe(400);
      expect(expired.json().error.code).toBe("INVALID_RESET_TOKEN");

      const thirdToken = await requestLink();
      const ok = await app.inject({
        method: "POST",
        url: "/ui/account/reset-password",
        payload: { token: thirdToken, newPassword: "new-password-456" },
      });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json()).toEqual({ reset: true });

      const missing = await app.inject({
        method: "POST",
        url: "/ui/account/reset-password",
        payload: { token: "", newPassword: "" },
      });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().error.code).toBe("INVALID_PASSWORD_RESET");

      const unknown = await app.inject({
        method: "POST",
        url: "/ui/account/reset-password",
        payload: { token: "not-a-real-token", newPassword: "new-password-456" },
      });
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json().error.code).toBe("INVALID_RESET_TOKEN");
    } finally {
      await app.close();
    }
  });

  it("supports the development debug link, keeps unknown emails generic and can fail closed", async () => {
    const { app, sent } = await appFor({
      mailer: null,
      config: { passwordResetDebugReturnLink: true },
    });
    try {
      await createAccount(db, {
        tenantId: TENANT,
        email: "debug@example.com",
        password: "old-password-123",
      });
      expect(sent).toHaveLength(0);
      const requested = await app.inject({
        method: "POST",
        url: "/ui/account/forgot-password",
        payload: { email: "debug@example.com" },
      });
      expect(requested.statusCode).toBe(200);
      expect(requested.json().sent).toBe(true);
      const debugUrl = requested.json().debugResetUrl as string;
      expect(debugUrl.startsWith("https://agents.example.com/ui/reset-password?token=")).toBe(true);
      expect(sent).toHaveLength(0);

      const unknown = await app.inject({
        method: "POST",
        url: "/ui/account/forgot-password",
        payload: { email: "unknown@example.com" },
      });
      expect(unknown.statusCode).toBe(200);
      expect(unknown.json()).toEqual({ sent: true });

      const reset = await app.inject({
        method: "POST",
        url: "/ui/account/reset-password",
        payload: { token: tokenFromResetUrl(debugUrl), newPassword: "new-password-456" },
      });
      expect(reset.statusCode).toBe(200);
      expect(reset.json()).toEqual({ reset: true });
    } finally {
      await app.close();
    }

    const disabled = await appFor({ mailer: null, config: {} });
    try {
      const authConfig = await disabled.app.inject({ method: "GET", url: "/ui/auth/config" });
      expect(authConfig.json().passwordResetEnabled).toBe(false);
      const requested = await disabled.app.inject({
        method: "POST",
        url: "/ui/account/forgot-password",
        payload: { email: "anyone@example.com" },
      });
      expect(requested.statusCode).toBe(503);
      expect(requested.json().error.code).toBe("PASSWORD_RESET_UNAVAILABLE");
      const reset = await disabled.app.inject({
        method: "POST",
        url: "/ui/account/reset-password",
        payload: { token: "anything", newPassword: "new-password-456" },
      });
      expect(reset.statusCode).toBe(503);
      expect(reset.json().error.code).toBe("PASSWORD_RESET_UNAVAILABLE");
    } finally {
      await disabled.app.close();
    }

    const failing = await appFor({
      mailer: {
        async send() {
          throw new Error("smtp offline");
        },
      },
    });
    try {
      await createAccount(db, {
        tenantId: TENANT,
        email: "mailfail@example.com",
        password: "old-password-123",
      });
      const requested = await failing.app.inject({
        method: "POST",
        url: "/ui/account/forgot-password",
        payload: { email: "mailfail@example.com" },
      });
      expect(requested.statusCode).toBe(200);
      expect(requested.json()).toEqual({ sent: true });
    } finally {
      await failing.app.close();
    }
  });

  it("rate limits reset requests per email and completion attempts per IP", async () => {
    const { app } = await appFor();
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await app.inject({
          method: "POST",
          url: "/ui/account/forgot-password",
          payload: { email: "same@example.com" },
        });
        expect(response.statusCode).toBe(200);
      }
      const limitedRequest = await app.inject({
        method: "POST",
        url: "/ui/account/forgot-password",
        payload: { email: "same@example.com" },
      });
      expect(limitedRequest.statusCode).toBe(429);
      expect(limitedRequest.json().error.code).toBe("RATE_LIMITED");
      expect(Number(limitedRequest.headers["retry-after"])).toBeGreaterThan(0);

      for (let attempt = 0; attempt < 10; attempt += 1) {
        const response = await app.inject({
          method: "POST",
          url: "/ui/account/reset-password",
          payload: { token: "bad-token", newPassword: "new-password-456" },
        });
        expect(response.statusCode).toBe(400);
      }
      const limitedReset = await app.inject({
        method: "POST",
        url: "/ui/account/reset-password",
        payload: { token: "bad-token", newPassword: "new-password-456" },
      });
      expect(limitedReset.statusCode).toBe(429);
      expect(limitedReset.json().error.code).toBe("RATE_LIMITED");
    } finally {
      await app.close();
    }
  });
});
