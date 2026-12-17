import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import type { PoolClient } from "pg";
import type { Database } from "../../db/src/db.js";
import { hashApiKey, type AuthContext } from "./auth.js";

export type RegistrationMode = "invite" | "open" | "closed";
export type AccountRole = "admin" | "user";

export interface UserAccount {
  id: string;
  tenant_id: string;
  principal_id: string;
  email: string;
  display_name: string | null;
  role: AccountRole;
  status: string;
  last_login_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AccountWithPassword extends UserAccount {
  password_hash: string;
}

export interface PasswordChangeResult {
  accountId: string;
  tenantId: string;
  principalId: string;
  email: string;
  status: string;
  revokedSessions: number;
  revokedLoginKeys: number;
}

export class AccountError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AccountError";
  }
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN = 10;
const PASSWORD_MAX = 200;
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function validateEmail(email: string): string {
  const normalized = normalizeEmail(email);
  if (!EMAIL_PATTERN.test(normalized)) {
    throw new AccountError("INVALID_EMAIL", "Enter a valid email address");
  }
  return normalized;
}

function validatePassword(password: string): void {
  if (password.length < PASSWORD_MIN) {
    throw new AccountError(
      "WEAK_PASSWORD",
      `Password must be at least ${PASSWORD_MIN} characters`,
    );
  }
  if (password.length > PASSWORD_MAX) {
    throw new AccountError("WEAK_PASSWORD", "Password is too long");
  }
}

function scryptAsync(password: string, salt: Buffer, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(
      password,
      salt,
      keylen,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 64 * 1024 * 1024 },
      (error, derived) => {
        if (error) reject(error);
        else resolve(derived as Buffer);
      },
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  validatePassword(password);
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN);
  return [
    "scrypt",
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString("base64url"),
    derived.toString("base64url"),
  ].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, expected] = stored.split("$");
  if (scheme !== "scrypt" || !n || !r || !p || !salt || !expected) return false;
  try {
    const derived = await new Promise<Buffer>((resolve, reject) => {
      scryptCallback(
        password,
        Buffer.from(salt, "base64url"),
        Buffer.from(expected, "base64url").length,
        { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 },
        (error, value) => {
          if (error) reject(error);
          else resolve(value as Buffer);
        },
      );
    });
    const expectedBuffer = Buffer.from(expected, "base64url");
    return derived.length === expectedBuffer.length && timingSafeEqual(derived, expectedBuffer);
  } catch {
    return false;
  }
}

export function accountAuth(account: UserAccount): AuthContext {
  return {
    tenantId: account.tenant_id,
    principalId: account.principal_id,
    grants: [],
    role: account.role,
  };
}

export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function insertAccount(
  client: PoolClient,
  input: {
    tenantId: string;
    email: string;
    displayName?: string;
    passwordHash: string;
    role: AccountRole;
  },
): Promise<UserAccount> {
  const id = randomUUID();
  const principalId = randomUUID();
  const email = validateEmail(input.email);
  const displayName = input.displayName?.trim() || email;
  await client.query(
    `insert into principals(id, tenant_id, name, grants, role)
     values ($1, $2, $3, '[]'::jsonb, $4)`,
    [principalId, input.tenantId, displayName, input.role],
  );
  const row = await client.query<UserAccount>(
    `insert into user_accounts(
       id, tenant_id, principal_id, email, display_name, password_hash, role
     ) values ($1, $2, $3, $4, $5, $6, $7)
     returning id, tenant_id, principal_id, email, display_name, role, status,
               last_login_at, created_at, updated_at`,
    [id, input.tenantId, principalId, email, displayName, input.passwordHash, input.role],
  );
  return row.rows[0]!;
}

export async function createAccount(
  db: Database,
  input: {
    tenantId: string;
    email: string;
    password: string;
    displayName?: string;
    role?: AccountRole;
  },
): Promise<UserAccount> {
  const passwordHash = await hashPassword(input.password);
  try {
    return await db.tx((client) =>
      insertAccount(client, {
        tenantId: input.tenantId,
        email: input.email,
        displayName: input.displayName,
        passwordHash,
        role: input.role ?? "user",
      }),
    );
  } catch (error) {
    if ((error as { code?: string }).code === "23505") {
      throw new AccountError("ACCOUNT_EXISTS", "An account with that email already exists");
    }
    throw error;
  }
}

const ACCOUNT_COLUMNS = `id, tenant_id, principal_id, email, display_name, password_hash, role, status,
  last_login_at, created_at, updated_at`;

function passwordResult(row: UserAccount, revokedSessions: number, revokedLoginKeys: number): PasswordChangeResult {
  return {
    accountId: row.id,
    tenantId: row.tenant_id,
    principalId: row.principal_id,
    email: row.email,
    status: row.status,
    revokedSessions,
    revokedLoginKeys,
  };
}

/**
 * Operator recovery path: replace an account password, revoke every browser
 * session and ui-login key for the account, and leave programmatic/OAuth keys
 * and the account status untouched. The password value never leaves this
 * function.
 */
export async function resetAccountPassword(
  db: Database,
  input: { tenantId: string; email: string; newPassword: string },
): Promise<PasswordChangeResult> {
  const newPasswordHash = await hashPassword(input.newPassword);
  return db.tx(async (client) => {
    const accounts = await client.query<AccountWithPassword>(
      `select ${ACCOUNT_COLUMNS}
       from user_accounts
       where tenant_id = $1 and lower(email) = lower($2)
       for update`,
      [input.tenantId, normalizeEmail(input.email)],
    );
    if (accounts.rows.length === 0) {
      throw new AccountError("ACCOUNT_NOT_FOUND", "No account matches that email in this tenant");
    }
    if (accounts.rows.length > 1) {
      throw new AccountError("ACCOUNT_AMBIGUOUS", "Multiple accounts match that email in this tenant");
    }
    const account = accounts.rows[0]!;
    await client.query(
      `update user_accounts
       set password_hash = $1, updated_at = now()
       where id = $2 and tenant_id = $3`,
      [newPasswordHash, account.id, account.tenant_id],
    );
    const sessions = await client.query<{ id: string }>(
      `delete from ui_sessions
       where tenant_id = $1 and principal_id = $2
       returning id`,
      [account.tenant_id, account.principal_id],
    );
    const loginKeys = await client.query<{ key_hash: string }>(
      `update api_keys
       set revoked_at = now()
       where tenant_id = $1 and principal_id = $2 and label = 'ui-login' and revoked_at is null
       returning key_hash`,
      [account.tenant_id, account.principal_id],
    );
    await client.query(
      `insert into audit_log(tenant_id, principal_id, action, resource_type, resource_id, metadata)
       values ($1, $2, 'user.password.reset', 'user_account', $3, $4::jsonb)`,
      [
        account.tenant_id,
        account.principal_id,
        account.id,
        JSON.stringify({
          source: "operator_cli",
          revokedSessions: sessions.rows.length,
          revokedLoginKeys: loginKeys.rows.length,
        }),
      ],
    );
    return passwordResult(account, sessions.rows.length, loginKeys.rows.length);
  });
}

/**
 * Self-service password change: verify the current password, update the hash,
 * preserve the current browser session, and revoke every other browser
 * session and ui-login key for the account in one locked transaction.
 */
export async function changeAccountPassword(
  db: Database,
  input: {
    tenantId: string;
    principalId: string;
    currentPassword: string;
    newPassword: string;
    currentSessionId: string;
    currentApiKey: string;
  },
): Promise<PasswordChangeResult> {
  return db.tx(async (client) => {
    const accounts = await client.query<AccountWithPassword>(
      `select ${ACCOUNT_COLUMNS}
       from user_accounts
       where tenant_id = $1 and principal_id = $2
       for update`,
      [input.tenantId, input.principalId],
    );
    const account = accounts.rows[0];
    if (!account) {
      throw new AccountError("NO_PASSWORD_ACCOUNT", "This session is not linked to an email and password account");
    }
    if (account.status !== "active") {
      throw new AccountError("ACCOUNT_INACTIVE", "This account is not active");
    }
    if (!(await verifyPassword(input.currentPassword, account.password_hash))) {
      throw new AccountError("INVALID_CURRENT_PASSWORD", "Current password is incorrect");
    }
    if (await verifyPassword(input.newPassword, account.password_hash)) {
      throw new AccountError("PASSWORD_UNCHANGED", "Choose a new password that differs from the current password");
    }
    const newPasswordHash = await hashPassword(input.newPassword);
    await client.query(
      `update user_accounts
       set password_hash = $1, updated_at = now()
       where id = $2 and tenant_id = $3`,
      [newPasswordHash, account.id, account.tenant_id],
    );
    const sessions = await client.query<{ id: string }>(
      `delete from ui_sessions
       where tenant_id = $1 and principal_id = $2 and id <> $3
       returning id`,
      [account.tenant_id, account.principal_id, input.currentSessionId],
    );
    const loginKeys = await client.query<{ key_hash: string }>(
      `update api_keys
       set revoked_at = now()
       where tenant_id = $1 and principal_id = $2 and label = 'ui-login'
         and key_hash <> $3 and revoked_at is null
       returning key_hash`,
      [account.tenant_id, account.principal_id, hashApiKey(input.currentApiKey)],
    );
    return passwordResult(account, sessions.rows.length, loginKeys.rows.length);
  });
}

export interface PasswordResetRequestResult {
  account: UserAccount;
  token: string;
  expiresAt: Date;
}

function hashPasswordResetToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Create a single-use password reset token for an active email/password
 * account. Returns null for unknown/inactive/invalid emails so callers can
 * respond generically without account enumeration.
 */
export async function createPasswordResetRequest(
  db: Database,
  input: { tenantId: string; email: string; ttlSeconds: number; now?: Date },
): Promise<PasswordResetRequestResult | null> {
  const email = normalizeEmail(input.email);
  if (!EMAIL_PATTERN.test(email)) return null;
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + input.ttlSeconds * 1000);
  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashPasswordResetToken(token);
  return db.tx(async (client) => {
    const accounts = await client.query<UserAccount>(
      `select id, tenant_id, principal_id, email, display_name, role, status,
              last_login_at, created_at, updated_at
       from user_accounts
       where tenant_id = $1 and lower(email) = lower($2) and status = 'active'
       for update`,
      [input.tenantId, email],
    );
    const account = accounts.rows[0];
    if (!account) return null;
    // Invalidate outstanding reset links for this account when a new one is requested.
    await client.query(
      `update password_reset_tokens
       set used_at = now()
       where tenant_id = $1 and account_id = $2 and used_at is null`,
      [account.tenant_id, account.id],
    );
    await client.query(
      `delete from password_reset_tokens
       where tenant_id = $1 and (expires_at < now() - interval '1 day' or used_at < now() - interval '1 day')`,
      [account.tenant_id],
    );
    await client.query(
      `insert into password_reset_tokens(id, tenant_id, account_id, token_hash, expires_at)
       values ($1, $2, $3, $4, $5)`,
      [randomUUID(), account.tenant_id, account.id, tokenHash, expiresAt],
    );
    return { account, token, expiresAt };
  });
}

/**
 * Complete a password reset from a single-use token. Replaces the password,
 * revokes every browser session and ui-login key, and records an audit event
 * without password material. Programmatic/OAuth API keys are not revoked.
 */
export async function resetPasswordWithToken(
  db: Database,
  input: { tenantId: string; token: string; newPassword: string; now?: Date },
): Promise<PasswordChangeResult> {
  const token = input.token.trim();
  if (!token) {
    throw new AccountError("INVALID_RESET_TOKEN", "This password reset link is invalid or has expired");
  }
  const newPasswordHash = await hashPassword(input.newPassword);
  const tokenHash = hashPasswordResetToken(token);
  const now = input.now ?? new Date();
  return db.tx(async (client) => {
    const tokens = await client.query<{
      id: string;
      tenant_id: string;
      account_id: string;
      expires_at: Date;
      used_at: Date | null;
    }>(
      `select id, tenant_id, account_id, expires_at, used_at
       from password_reset_tokens
       where token_hash = $1 and tenant_id = $2
       for update`,
      [tokenHash, input.tenantId],
    );
    const resetToken = tokens.rows[0];
    if (
      !resetToken ||
      resetToken.used_at !== null ||
      new Date(resetToken.expires_at).getTime() <= now.getTime()
    ) {
      throw new AccountError("INVALID_RESET_TOKEN", "This password reset link is invalid or has expired");
    }
    const accounts = await client.query<AccountWithPassword>(
      `select ${ACCOUNT_COLUMNS}
       from user_accounts
       where id = $1 and tenant_id = $2
       for update`,
      [resetToken.account_id, input.tenantId],
    );
    const account = accounts.rows[0];
    if (!account) {
      throw new AccountError("INVALID_RESET_TOKEN", "This password reset link is invalid or has expired");
    }
    if (account.status !== "active") {
      throw new AccountError("ACCOUNT_INACTIVE", "This account is not active");
    }
    if (await verifyPassword(input.newPassword, account.password_hash)) {
      throw new AccountError("PASSWORD_UNCHANGED", "Choose a new password that differs from the current password");
    }
    await client.query(
      `update user_accounts
       set password_hash = $1, updated_at = now()
       where id = $2 and tenant_id = $3`,
      [newPasswordHash, account.id, account.tenant_id],
    );
    await client.query(`update password_reset_tokens set used_at = now() where id = $1`, [resetToken.id]);
    await client.query(
      `delete from password_reset_tokens
       where tenant_id = $1 and account_id = $2 and id <> $3 and used_at is null`,
      [account.tenant_id, account.id, resetToken.id],
    );
    const sessions = await client.query<{ id: string }>(
      `delete from ui_sessions
       where tenant_id = $1 and principal_id = $2
       returning id`,
      [account.tenant_id, account.principal_id],
    );
    const loginKeys = await client.query<{ key_hash: string }>(
      `update api_keys
       set revoked_at = now()
       where tenant_id = $1 and principal_id = $2 and label = 'ui-login' and revoked_at is null
       returning key_hash`,
      [account.tenant_id, account.principal_id],
    );
    await client.query(
      `insert into audit_log(tenant_id, principal_id, action, resource_type, resource_id, metadata)
       values ($1, $2, 'user.password.reset', 'user_account', $3, $4::jsonb)`,
      [
        account.tenant_id,
        account.principal_id,
        account.id,
        JSON.stringify({
          source: "email_link",
          revokedSessions: sessions.rows.length,
          revokedLoginKeys: loginKeys.rows.length,
        }),
      ],
    );
    return passwordResult(account, sessions.rows.length, loginKeys.rows.length);
  });
}

export async function findAccountByEmail(
  db: Database,
  tenantId: string,
  email: string,
): Promise<AccountWithPassword | undefined> {
  return db.one<AccountWithPassword>(
    `select id, tenant_id, principal_id, email, display_name, password_hash, role, status,
            last_login_at, created_at, updated_at
     from user_accounts
     where tenant_id = $1 and lower(email) = lower($2)`,
    [tenantId, email],
  );
}

export async function findAccountByPrincipal(
  db: Database,
  tenantId: string,
  principalId: string,
): Promise<UserAccount | undefined> {
  return db.one<UserAccount>(
    `select id, tenant_id, principal_id, email, display_name, role, status,
            last_login_at, created_at, updated_at
     from user_accounts where tenant_id = $1 and principal_id = $2`,
    [tenantId, principalId],
  );
}

export async function countAccounts(db: Database, tenantId: string): Promise<number> {
  const row = await db.one<{ count: string }>(
    `select count(*)::text as count from user_accounts where tenant_id = $1`,
    [tenantId],
  );
  return Number(row?.count ?? 0);
}

export async function createLoginKey(
  db: Database,
  account: UserAccount,
  ttlSeconds: number,
): Promise<{ apiKey: string; auth: AuthContext }> {
  const apiKey = `sk_ui_${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
  await db.query(
    `delete from api_keys
     where tenant_id = $1 and principal_id = $2 and label = 'ui-login'
       and expires_at is not null and expires_at <= now()`,
    [account.tenant_id, account.principal_id],
  );
  await db.query(
    `insert into api_keys(key_hash, tenant_id, principal_id, label, expires_at)
     values ($1, $2, $3, 'ui-login', $4)`,
    [hashApiKey(apiKey), account.tenant_id, account.principal_id, expiresAt],
  );
  await db.query(
    `update user_accounts set last_login_at = now(), updated_at = now() where id = $1`,
    [account.id],
  );
  return { apiKey, auth: accountAuth(account) };
}

export async function createInvitation(
  db: Database,
  input: {
    tenantId: string;
    email: string;
    role: AccountRole;
    invitedBy: string;
    ttlSeconds?: number;
  },
): Promise<{ id: string; email: string; role: AccountRole; token: string; expiresAt: Date }> {
  const email = validateEmail(input.email);
  const existing = await findAccountByEmail(db, input.tenantId, email);
  if (existing) throw new AccountError("ACCOUNT_EXISTS", "That email already has an account");
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + (input.ttlSeconds ?? 7 * 24 * 3600) * 1000);
  const id = randomUUID();
  await db.query(
    `delete from user_invitations
     where tenant_id = $1 and lower(email) = lower($2) and accepted_at is null`,
    [input.tenantId, email],
  );
  await db.query(
    `insert into user_invitations(
       id, tenant_id, email, role, token_hash, invited_by, expires_at
     ) values ($1, $2, $3, $4, $5, $6, $7)`,
    [id, input.tenantId, email, input.role, hashInviteToken(token), input.invitedBy, expiresAt],
  );
  return { id, email, role: input.role, token, expiresAt };
}

export async function acceptInvitation(
  db: Database,
  input: { token: string; email: string; password: string; displayName?: string },
): Promise<UserAccount> {
  const email = validateEmail(input.email);
  const passwordHash = await hashPassword(input.password);
  return db.tx(async (client) => {
    const invitation = await client.query<{
      id: string;
      tenant_id: string;
      role: AccountRole;
    }>(
      `select id, tenant_id, role from user_invitations
       where token_hash = $1 and lower(email) = lower($2)
         and accepted_at is null and expires_at > now()
       for update`,
      [hashInviteToken(input.token), email],
    );
    const row = invitation.rows[0];
    if (!row) {
      throw new AccountError(
        "INVALID_INVITATION",
        "This invitation is invalid or has expired",
      );
    }
    const account = await insertAccount(client, {
      tenantId: row.tenant_id,
      email,
      displayName: input.displayName,
      passwordHash,
      role: row.role === "admin" ? "admin" : "user",
    });
    await client.query(`update user_invitations set accepted_at = now() where id = $1`, [row.id]);
    return account;
  });
}

export async function ensureBootstrapAdmin(
  db: Database,
  input: {
    tenantId: string;
    email?: string;
    password?: string;
    displayName?: string;
  },
): Promise<void> {
  if (!input.email || !input.password) return;
  const email = normalizeEmail(input.email);
  const existing = await findAccountByEmail(db, input.tenantId, email);
  if (existing) return;
  try {
    await createAccount(db, {
      tenantId: input.tenantId,
      email,
      password: input.password,
      displayName: input.displayName,
      role: "admin",
    });
  } catch (error) {
    if (error instanceof AccountError && error.code === "ACCOUNT_EXISTS") return;
    throw error;
  }
}

export async function listAccounts(
  db: Database,
  tenantId: string,
): Promise<UserAccount[]> {
  return db.query<UserAccount>(
    `select id, tenant_id, principal_id, email, display_name, role, status,
            last_login_at, created_at, updated_at
     from user_accounts where tenant_id = $1 order by created_at asc`,
    [tenantId],
  );
}

export async function listPendingInvitations(
  db: Database,
  tenantId: string,
): Promise<Array<{ id: string; email: string; role: AccountRole; invited_by: string | null; expires_at: Date; created_at: Date }>> {
  return db.query(
    `select id, email, role, invited_by, expires_at, created_at
     from user_invitations
     where tenant_id = $1 and accepted_at is null and expires_at > now()
     order by created_at desc`,
    [tenantId],
  );
}
