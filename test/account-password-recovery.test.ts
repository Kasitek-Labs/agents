import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { runAccountResetCli, parseAccountResetArgs } from "../apps/api/src/account-reset.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { hashApiKey, seedIdentity } from "../packages/core/src/auth.js";
import {
  AccountError,
  changeAccountPassword,
  createAccount,
  findAccountByEmail,
  resetAccountPassword,
  verifyPassword,
} from "../packages/core/src/accounts.js";
import { UiSessionService } from "../packages/core/src/ui-auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createScriptedModelAdapter } from "@kasitek/runtime";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for account password recovery tests");

let db: Database;

const config = (overrides: Partial<ServerConfig> = {}): ServerConfig => ({
  port: 3100,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-accounts",
  principalId: "principal-admin",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "account-recovery-test",
  rateLimitPerMinute: 10_000,
  rateLimitStore: "memory",
  maxConcurrentRequests: 200,
  maxRequestsPerSocket: 1_000,
  requestTimeoutMs: 30_000,
  dbPoolMax: 10,
  registrationMode: "invite",
  publicBaseUrl: "http://localhost:3100",
  ui: {
    enabled: true,
    sessionSecret: "account-recovery-ui-session-secret-32chars",
    sessionTtlSeconds: 28_800,
    secureCookies: false,
  },
  ...overrides,
});

async function appFor(overrides: Partial<ServerConfig> = {}): Promise<FastifyInstance> {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-accounts",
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
  const app = buildApp({
    db,
    config: config(overrides),
    modelFactory: () => createScriptedModelAdapter([]),
  });
  await app.ready();
  return app;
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
): Promise<{ cookie: string; csrfToken: string; status: number; body: Record<string, any> }> {
  const response = await app.inject({
    method: "POST",
    url: "/ui/login",
    payload: { email, password },
  });
  return {
    status: response.statusCode,
    body: response.json() as Record<string, any>,
    cookie: response.statusCode === 200 ? cookieFrom(response) : "",
    csrfToken: response.statusCode === 200 ? String(response.json().csrfToken) : "",
  };
}

async function seedProgrammaticKey(principalId: string, key: string, label: string): Promise<void> {
  await db.query(
    `insert into api_keys(key_hash, tenant_id, principal_id, label)
     values ($1, 'tenant-accounts', $2, $3)`,
    [hashApiKey(key), principalId, label],
  );
}

async function authStatus(app: FastifyInstance, key: string): Promise<number> {
  const response = await app.inject({
    method: "GET",
    url: "/v1/auth/me",
    headers: { authorization: `Bearer ${key}` },
  });
  return response.statusCode;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  await resetDatabase(db);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

describe("account password reset core", () => {
  it("resets the hash in a locked transaction and revokes only UI sessions and ui-login keys", async () => {
    const app = await appFor();
    try {
      const account = await createAccount(db, {
        tenantId: "tenant-accounts",
        email: "reset@example.com",
        password: "old-password-123",
        displayName: "Reset User",
      });
      await seedProgrammaticKey(account.principal_id, "programmatic-key", "dev-laptop");
      await seedProgrammaticKey(account.principal_id, "oauth-key", "oauth:evals");
      const first = await login(app, "reset@example.com", "old-password-123");
      const second = await login(app, "reset@example.com", "old-password-123");
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(await authStatus(app, "programmatic-key")).toBe(200);
      expect(await authStatus(app, "oauth-key")).toBe(200);

      const result = await resetAccountPassword(db, {
        tenantId: "tenant-accounts",
        email: "RESET@example.com",
        newPassword: "brand-new-password-456",
      });
      expect(result).toMatchObject({
        tenantId: "tenant-accounts",
        principalId: account.principal_id,
        email: "reset@example.com",
        status: "active",
        revokedSessions: 2,
        revokedLoginKeys: 2,
      });
      expect(JSON.stringify(result)).not.toContain("brand-new-password-456");
      expect(JSON.stringify(result)).not.toContain("old-password-123");

      const updated = await findAccountByEmail(db, "tenant-accounts", "reset@example.com");
      expect(await verifyPassword("old-password-123", updated!.password_hash)).toBe(false);
      expect(await verifyPassword("brand-new-password-456", updated!.password_hash)).toBe(true);

      for (const session of [first, second]) {
        const check = await app.inject({
          method: "GET",
          url: "/ui/session",
          headers: { cookie: session.cookie },
        });
        expect(check.statusCode).toBe(401);
      }
      const loginKeys = await db.query<{ revoked_at: Date | null; label: string }>(
        `select revoked_at, label from api_keys where principal_id = $1 order by label`,
        [account.principal_id],
      );
      const uiLoginKeys = loginKeys.filter((row) => row.label === "ui-login");
      expect(uiLoginKeys).toHaveLength(2);
      expect(uiLoginKeys.every((row) => row.revoked_at !== null)).toBe(true);
      expect(loginKeys.filter((row) => row.label !== "ui-login").every((row) => row.revoked_at === null)).toBe(true);

      expect((await login(app, "reset@example.com", "old-password-123")).status).toBe(401);
      expect((await login(app, "reset@example.com", "brand-new-password-456")).status).toBe(200);
      expect(await authStatus(app, "programmatic-key")).toBe(200);
      expect(await authStatus(app, "oauth-key")).toBe(200);

      const audits = await db.query<{ action: string; metadata: Record<string, unknown> }>(
        `select action, metadata from audit_log where action = 'user.password.reset'`,
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]!.metadata).toMatchObject({ source: "operator_cli", revokedSessions: 2, revokedLoginKeys: 2 });
      expect(JSON.stringify(audits[0])).not.toContain("password-456");
      expect(JSON.stringify(audits[0])).not.toContain("password-123");
    } finally {
      await app.close();
    }
  });

  it("keeps account status, enforces tenant isolation and reports missing accounts", async () => {
    await seedIdentity(db, {
      tenantId: "tenant-accounts",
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
    const account = await createAccount(db, {
      tenantId: "tenant-accounts",
      email: "disabled@example.com",
      password: "old-password-123",
    });
    await db.query(`update user_accounts set status = 'disabled' where id = $1`, [account.id]);
    await createAccount(db, {
      tenantId: "tenant-other",
      email: "other@example.com",
      password: "old-password-123",
    });
    const result = await resetAccountPassword(db, {
      tenantId: "tenant-accounts",
      email: "disabled@example.com",
      newPassword: "replacement-password-789",
    });
    expect(result.status).toBe("disabled");
    const row = await findAccountByEmail(db, "tenant-accounts", "disabled@example.com");
    expect(row?.status).toBe("disabled");
    expect(await verifyPassword("replacement-password-789", row!.password_hash)).toBe(true);
    await expect(
      resetAccountPassword(db, {
        tenantId: "tenant-accounts",
        email: "other@example.com",
        newPassword: "replacement-password-789",
      }),
    ).rejects.toMatchObject({ code: "ACCOUNT_NOT_FOUND" });
    const other = await findAccountByEmail(db, "tenant-other", "other@example.com");
    expect(await verifyPassword("old-password-123", other!.password_hash)).toBe(true);
    expect(await verifyPassword("replacement-password-789", other!.password_hash)).toBe(false);
    await expect(
      resetAccountPassword(db, {
        tenantId: "tenant-accounts",
        email: "disabled@example.com",
        newPassword: "short",
      }),
    ).rejects.toBeInstanceOf(AccountError);
  });
});

describe("account reset CLI", () => {
  async function seedAccount(): Promise<{ principalId: string; email: string }> {
    await seedIdentity(db, {
      tenantId: "tenant-accounts",
      tenantName: "Accounts",
      principalId: "principal-cli",
      apiKey: "test-key",
      role: "admin",
    });
    const account = await createAccount(db, {
      tenantId: "tenant-accounts",
      email: "cli@example.com",
      password: "old-password-123",
    });
    return { principalId: account.principal_id, email: account.email };
  }

  function capture() {
    let stdout = "";
    let stderr = "";
    return {
      stdout: { write: (value: string) => { stdout += value; return true; } },
      stderr: { write: (value: string) => { stderr += value; return true; } },
      get stdoutText() { return stdout; },
      get stderrText() { return stderr; },
    };
  }

  it("parses arguments without accepting passwords in argv", () => {
    expect(parseAccountResetArgs(["--email", "a@example.com", "--tenant", "t1", "--password-stdin"])).toEqual({
      help: false,
      email: "a@example.com",
      tenantId: "t1",
      passwordStdin: true,
    });
    expect(parseAccountResetArgs(["--help"])).toEqual({ help: true });
    expect(() => parseAccountResetArgs(["--email", "a@example.com", "--password", "secret-value"])).toThrow(
      /not accepted on the command line/,
    );
    try {
      parseAccountResetArgs(["--email", "a@example.com", "--password=secret-value"]);
    } catch (error) {
      expect(String(error)).not.toContain("secret-value");
    }
    expect(() => parseAccountResetArgs(["--password-stdin"])).toThrow(/--email is required/);
  });

  it("reads one password line from stdin, emits redacted JSON and reports clear exit codes", async () => {
    const account = await seedAccount();
    const output = capture();
    const stdin = Readable.from(["scripted-password-789\nsecond-line-ignored\n"]) as Readable & { isTTY?: boolean };
    stdin.isTTY = false;
    const code = await runAccountResetCli({
      argv: ["--email", "cli@example.com", "--password-stdin"],
      getDatabase: () => ({ db, tenantId: "tenant-accounts" }),
      stdin,
      stdout: output.stdout,
      stderr: output.stderr,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(output.stdoutText);
    expect(parsed).toMatchObject({
      ok: true,
      tenantId: "tenant-accounts",
      email: "cli@example.com",
      principalId: account.principalId,
      status: "active",
      revokedUiSessions: 0,
      revokedUiLoginKeys: 0,
    });
    expect(output.stdoutText).not.toContain("scripted-password-789");
    expect(output.stderrText).toBe("");
    const row = await findAccountByEmail(db, "tenant-accounts", "cli@example.com");
    expect(await verifyPassword("scripted-password-789", row!.password_hash)).toBe(true);

    const missing = capture();
    const missingCode = await runAccountResetCli({
      argv: ["--email", "missing@example.com", "--password-stdin"],
      getDatabase: () => ({ db, tenantId: "tenant-accounts" }),
      stdin: Object.assign(Readable.from(["another-password-123\n"]), { isTTY: false }),
      stdout: missing.stdout,
      stderr: missing.stderr,
    });
    expect(missingCode).toBe(3);
    expect(JSON.parse(missing.stderrText).error.code).toBe("ACCOUNT_NOT_FOUND");
    expect(missing.stderrText).not.toContain("another-password-123");

    const weak = capture();
    const weakCode = await runAccountResetCli({
      argv: ["--email", "cli@example.com", "--password-stdin"],
      getDatabase: () => ({ db, tenantId: "tenant-accounts" }),
      stdin: Object.assign(Readable.from(["short\n"]), { isTTY: false }),
      stdout: weak.stdout,
      stderr: weak.stderr,
    });
    expect(weakCode).toBe(2);
    expect(JSON.parse(weak.stderrText).error.code).toBe("WEAK_PASSWORD");
    expect(weak.stderrText).not.toContain("short");

    const noTty = capture();
    const noTtyCode = await runAccountResetCli({
      argv: ["--email", "cli@example.com"],
      getDatabase: () => ({ db, tenantId: "tenant-accounts" }),
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      stdout: noTty.stdout,
      stderr: noTty.stderr,
    });
    expect(noTtyCode).toBe(2);
    expect(JSON.parse(noTty.stderrText).error.code).toBe("PASSWORD_REQUIRED");
  });

  it("prompts twice on a TTY, rejects mismatch and supports help without connecting", async () => {
    await seedAccount();
    const prompts: string[] = [];
    const mismatchOutput = capture();
    let answers = ["first-password-123", "second-password-456"];
    const mismatchCode = await runAccountResetCli({
      argv: ["--email", "cli@example.com"],
      getDatabase: () => ({ db, tenantId: "tenant-accounts" }),
      stdin: { isTTY: true } as unknown as NodeJS.ReadStream,
      stdout: mismatchOutput.stdout,
      stderr: mismatchOutput.stderr,
      readSecret: async (prompt) => {
        prompts.push(prompt);
        return answers.shift()!;
      },
    });
    expect(mismatchCode).toBe(2);
    expect(prompts).toEqual(["New password: ", "Confirm new password: "]);
    expect(JSON.parse(mismatchOutput.stderrText).error.code).toBe("PASSWORD_MISMATCH");

    const successOutput = capture();
    answers = ["tty-password-789", "tty-password-789"];
    const successCode = await runAccountResetCli({
      argv: ["--email", "cli@example.com"],
      getDatabase: () => ({ db, tenantId: "tenant-accounts" }),
      stdin: { isTTY: true } as unknown as NodeJS.ReadStream,
      stdout: successOutput.stdout,
      stderr: successOutput.stderr,
      readSecret: async () => answers.shift()!,
    });
    expect(successCode).toBe(0);
    expect(successOutput.stdoutText).not.toContain("tty-password-789");

    const helpOutput = capture();
    let connected = false;
    const helpCode = await runAccountResetCli({
      argv: ["--help"],
      getDatabase: () => {
        connected = true;
        return { db, tenantId: "tenant-accounts" };
      },
      stdout: helpOutput.stdout,
      stderr: helpOutput.stderr,
    });
    expect(helpCode).toBe(0);
    expect(connected).toBe(false);
    expect(helpOutput.stdoutText).toContain("Usage: pnpm account:reset-password");
  });
});

describe("POST /ui/account/password", () => {
  async function seedUserAndSessions(app: FastifyInstance) {
    const account = await createAccount(db, {
      tenantId: "tenant-accounts",
      email: "self@example.com",
      password: "old-password-123",
      role: "admin",
    });
    await seedProgrammaticKey(account.principal_id, "programmatic-key", "dev-laptop");
    await seedProgrammaticKey(account.principal_id, "oauth-key", "oauth:evals");
    const first = await login(app, "self@example.com", "old-password-123");
    const second = await login(app, "self@example.com", "old-password-123");
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    return { account, first, second };
  }

  it("fails closed for unauthenticated, missing CSRF, API-key-only and invalid password cases", async () => {
    const app = await appFor();
    try {
      const unauthenticated = await app.inject({
        method: "POST",
        url: "/ui/account/password",
        payload: { currentPassword: "old-password-123", newPassword: "new-password-456" },
      });
      expect(unauthenticated.statusCode).toBe(401);
      expect(unauthenticated.json().error.code).toBe("UNAUTHORIZED");

      const { first } = await seedUserAndSessions(app);
      const noCsrf = await app.inject({
        method: "POST",
        url: "/ui/account/password",
        headers: { cookie: first.cookie },
        payload: { currentPassword: "old-password-123", newPassword: "new-password-456" },
      });
      expect(noCsrf.statusCode).toBe(403);
      expect(noCsrf.json().error.code).toBe("CSRF_FAILED");

      const apiKeySession = await app.inject({
        method: "POST",
        url: "/ui/session",
        payload: { apiKey: "test-key" },
      });
      expect(apiKeySession.statusCode).toBe(200);
      expect(apiKeySession.json().hasPasswordAccount).toBe(false);
      const apiKeyOnly = await app.inject({
        method: "POST",
        url: "/ui/account/password",
        headers: {
          cookie: cookieFrom(apiKeySession),
          "x-csrf-token": String(apiKeySession.json().csrfToken),
        },
        payload: { currentPassword: "anything-password", newPassword: "new-password-456" },
      });
      expect(apiKeyOnly.statusCode).toBe(400);
      expect(apiKeyOnly.json().error.code).toBe("NO_PASSWORD_ACCOUNT");

      const wrong = await app.inject({
        method: "POST",
        url: "/ui/account/password",
        headers: { cookie: first.cookie, "x-csrf-token": first.csrfToken },
        payload: { currentPassword: "not-the-current-password", newPassword: "new-password-456" },
      });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json().error.code).toBe("INVALID_CURRENT_PASSWORD");
      expect(JSON.stringify(wrong.json())).not.toContain("new-password-456");

      const weak = await app.inject({
        method: "POST",
        url: "/ui/account/password",
        headers: { cookie: first.cookie, "x-csrf-token": first.csrfToken },
        payload: { currentPassword: "old-password-123", newPassword: "short" },
      });
      expect(weak.statusCode).toBe(400);
      expect(weak.json().error.code).toBe("WEAK_PASSWORD");

      const same = await app.inject({
        method: "POST",
        url: "/ui/account/password",
        headers: { cookie: first.cookie, "x-csrf-token": first.csrfToken },
        payload: { currentPassword: "old-password-123", newPassword: "old-password-123" },
      });
      expect(same.statusCode).toBe(400);
      expect(same.json().error.code).toBe("PASSWORD_UNCHANGED");

      const missing = await app.inject({
        method: "POST",
        url: "/ui/account/password",
        headers: { cookie: first.cookie, "x-csrf-token": first.csrfToken },
        payload: { currentPassword: "old-password-123" },
      });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().error.code).toBe("INVALID_PASSWORD_CHANGE");

      expect((await login(app, "self@example.com", "old-password-123")).status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("changes the password, preserves the current session, revokes the rest and audits without password material", async () => {
    const app = await appFor();
    try {
      const { account, first, second } = await seedUserAndSessions(app);
      const changed = await app.inject({
        method: "POST",
        url: "/ui/account/password",
        headers: { cookie: first.cookie, "x-csrf-token": first.csrfToken },
        payload: { currentPassword: "old-password-123", newPassword: "new-password-456" },
      });
      expect(changed.statusCode).toBe(200);
      expect(changed.json()).toEqual({ changed: true, revokedSessions: 1, revokedLoginKeys: 1 });
      expect(JSON.stringify(changed.json())).not.toContain("new-password-456");
      expect(JSON.stringify(changed.json())).not.toContain("old-password-123");

      const currentSession = await app.inject({
        method: "GET",
        url: "/ui/session",
        headers: { cookie: first.cookie },
      });
      expect(currentSession.statusCode).toBe(200);
      expect(currentSession.json().email).toBe("self@example.com");
      const currentApi = await app.inject({
        method: "GET",
        url: "/ui/api/v1/auth/me",
        headers: { cookie: first.cookie },
      });
      expect(currentApi.statusCode).toBe(200);
      const otherSession = await app.inject({
        method: "GET",
        url: "/ui/session",
        headers: { cookie: second.cookie },
      });
      expect(otherSession.statusCode).toBe(401);

      expect((await login(app, "self@example.com", "old-password-123")).status).toBe(401);
      expect((await login(app, "self@example.com", "new-password-456")).status).toBe(200);
      expect(await authStatus(app, "programmatic-key")).toBe(200);
      expect(await authStatus(app, "oauth-key")).toBe(200);

      const audits = await db.query<{ action: string; resource_type: string; resource_id: string; metadata: Record<string, unknown> }>(
        `select action, resource_type, resource_id, metadata from audit_log where action = 'user.password.change'`,
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        resource_type: "user_account",
        resource_id: account.id,
        metadata: { revokedSessions: 1, revokedLoginKeys: 1 },
      });
      expect(JSON.stringify(audits)).not.toContain("new-password-456");
      expect(JSON.stringify(audits)).not.toContain("old-password-123");
    } finally {
      await app.close();
    }
  });

  it("rate limits repeated password change attempts and returns Retry-After", async () => {
    const app = await appFor();
    try {
      const { first } = await seedUserAndSessions(app);
      let lastStatus = 0;
      let lastRetryAfter: unknown;
      let lastCode = "";
      for (let attempt = 0; attempt < 11; attempt += 1) {
        const response = await app.inject({
          method: "POST",
          url: "/ui/account/password",
          headers: { cookie: first.cookie, "x-csrf-token": first.csrfToken },
          payload: { currentPassword: "wrong-current-password", newPassword: "new-password-456" },
        });
        lastStatus = response.statusCode;
        lastCode = response.json().error.code;
        lastRetryAfter = response.headers["retry-after"];
      }
      expect(lastStatus).toBe(429);
      expect(lastCode).toBe("RATE_LIMITED");
      expect(Number(lastRetryAfter)).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });

  it("lets only one of two racing password changes win with the same current password", async () => {
    const app = await appFor();
    try {
      const { account } = await seedUserAndSessions(app);
      const service = new UiSessionService(db, {
        secret: config().ui!.sessionSecret,
        ttlSeconds: 28_800,
      });
      // Two independent sessions for the same account; only the row lock winner commits.
      const otherLogin = await login(app, "self@example.com", "old-password-123");
      const session = await service.verify(otherLogin.cookie.split("=")[1]!);
      expect(session).toBeTruthy();
      const results = await Promise.allSettled([
        changeAccountPassword(db, {
          tenantId: "tenant-accounts",
          principalId: account.principal_id,
          currentPassword: "old-password-123",
          newPassword: "first-winner-password-111",
          currentSessionId: session!.id,
          currentApiKey: session!.apiKey,
        }),
        changeAccountPassword(db, {
          tenantId: "tenant-accounts",
          principalId: account.principal_id,
          currentPassword: "old-password-123",
          newPassword: "second-winner-password-222",
          currentSessionId: "not-the-current-session",
          currentApiKey: "not-the-current-key",
        }),
      ]);
      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter((result) => result.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: "INVALID_CURRENT_PASSWORD" });
      const updated = await findAccountByEmail(db, "tenant-accounts", "self@example.com");
      const firstMatches = await verifyPassword("first-winner-password-111", updated!.password_hash);
      const secondMatches = await verifyPassword("second-winner-password-222", updated!.password_hash);
      expect(firstMatches !== secondMatches).toBe(true);
    } finally {
      await app.close();
    }
  });
});
