> **Headless server:** The bundled management console has been retired and its screens now live in the hosted Nexus frontend. The `/ui` cookie-session, password and OAuth protocol endpoints documented here remain for existing local browser clients and the OAuth bridge; hosted Nexus connects through secure pairing and short-lived DPoP-bound delegated tokens, not a static API key. See [Secure server pairing](operations/secure-pairing.md) and [UI retirement](verification/ui-retirement.md).

## Hosted Nexus pairing

Hosted Nexus does not receive a permanent Agent Server API key. An administrator creates a
single-use pairing code with `pnpm pairing create` bound to the exact Cloud issuer,
workspace, server origin and local permission ceiling. Direct local/private connections
use browser-held non-extractable DPoP keys and per-request proofs; remote HTTPS connections
use Cloud gateway per-user delegated tokens. Each Cloud user maps to an individual
non-admin local principal with grants capped by the pairing ceiling. Standalone SDK
`Authorization: Bearer <api-key>` authentication and local `/ui` sessions are unchanged.
See [Secure server pairing](operations/secure-pairing.md) for configuration and verification.

# Accounts and registration

The workspace supports email/password accounts and keeps API keys for SDK,
CLI, and bootstrap access.

## Registration modes

Set `REGISTRATION_MODE`:

| Mode | Behavior |
|---|---|
| `setup` | Default for new installs. The first visitor creates the owner account, then registration locks. |
| `invite` | Registration requires an admin-created invite link. |
| `open` | Anyone can create an account. The first account becomes the owner/admin; later accounts are members. |
| `closed` | Registration is disabled. Only bootstrapped or admin-created accounts can sign in. |

## Bootstrap owner

For a new deployment, set:

```bash
BOOTSTRAP_ADMIN_EMAIL=admin@your-company.com
BOOTSTRAP_ADMIN_PASSWORD=a-long-random-password
BOOTSTRAP_ADMIN_NAME="Workspace Owner"
```

The API creates this owner once if the email does not already exist. It never
overwrites an existing password. Change the Compose dev defaults before
exposing the server.

## AI provider setup

After the owner signs in, open **Settings → AI provider**. Choose OpenAI,
OpenRouter, or a custom OpenAI-compatible endpoint, enter the API key and
default model, save, and run **Test connection**.

Provider keys are encrypted with `SECRETS_KEY` and are never returned by the
API. The model factory uses the tenant’s saved provider, falling back to the
deployment-level model credentials.

## Invites

An admin can create an invite from **Settings → Team**. The API returns a link
like:

```text
https://your-host/ui?invite=<token>&email=teammate@company.com
```

The invitee opens the link, sets a password, and is signed in. Invites expire
after seven days and can be accepted once. When mail delivery is configured
(`SMTP_URL` or `RESEND_API_KEY`), creating an invitation also emails the link
to the teammate. The API and console still show the link for manual sharing;
if email sending fails, the invitation remains valid, the response reports
`emailSent: false`, and the admin can share the link directly.

## Sessions

Passwords are hashed with scrypt and a per-account salt. The browser never
stores the password or API key. Login creates an HttpOnly, SameSite=Strict
session and a short-lived per-login API key used by the BFF to call the server.

## Change your password

Any signed-in account linked to an email/password login can change its
password through the account security client (hosted Nexus or a local protocol client). Enter the current
password and the new password twice (at least 10 characters). The current
browser session stays signed in; every other browser session and `ui-login`
key for the account is revoked. Programmatic API keys and OAuth keys are not
revoked. API-key-only sessions do not have a password account and therefore
see an explanatory note instead of the form.

The API route is `POST /ui/account/password` with a cookie session and the
`x-csrf-token` header. It verifies the current password, rejects weak or
unchanged passwords, locks the account row in a transaction and records a
redacted `user.password.change` audit event. Attempts are rate limited.

## Locked-out account recovery

For a local or self-hosted deployment, an operator with database access can
reset an account without editing hashes by hand:

```bash
pnpm account:reset-password --email admin@your-company.com
# or scripted (one password line on stdin):
pnpm account:reset-password --email admin@your-company.com --password-stdin < /secure/password.txt
```

The command connects using `DATABASE_URL` and resets the account in
`SERVER_TENANT_ID`; pass `--tenant <id>` to target another tenant. On a TTY it
prompts twice with hidden input. Passwords are never accepted as command-line
arguments, echoed, logged, returned by the API or stored in audit metadata.

Recovery applies the existing scrypt password policy, leaves the account
status unchanged, and revokes every browser session and `ui-login` key for that
account in the same locked transaction. Programmatic and OAuth API keys remain
valid unless an operator separately revokes them. The command prints one
redacted JSON result containing the tenant, email, principal ID, status and
revoked counts.

Exit codes: `0` success; `1` unexpected or database error; `2` invalid
arguments, input or weak password; `3` account not found/ambiguous.

## Reset a forgotten password by email

The local sign-in protocol supports a password reset request. It sends a single-use
reset link by email when mail delivery is configured; the user chooses a new
password through the reset protocol client.

Configure delivery on the API server:

```bash
SMTP_URL=smtps://user:password@smtp.example.com:465
MAIL_FROM="Nexus <no-reply@your-company.com>"
PUBLIC_BASE_URL=https://agents.your-company.com
PASSWORD_RESET_TTL_SECONDS=1800   # optional; default 1800 (30 minutes)
```

`SMTP_URL` is a Nodemailer SMTP connection URL. Alternatively, set
`RESEND_API_KEY` to send through Resend's HTTP API when `SMTP_URL` is empty.
Resend also works through `SMTP_URL` directly with
`smtps://resend:<RESEND_API_KEY>@smtp.resend.com:465`. `PUBLIC_BASE_URL` is used
to build links in account emails so Host headers cannot redirect them. Without
either mail setting, the sign-in reset action reports that password reset is
not configured on the server; the operator CLI below still works. For local
development without an SMTP server, set
`PASSWORD_RESET_DEBUG_RETURN_LINK=true` to return the reset link from
`POST /ui/account/forgot-password` and return it to the client. That flag is
rejected when `NODE_ENV=production`.

The same mailer sends team invitation emails from
`POST /v1/users/invitations`. Password reset and invitation messages are
rendered by `apps/api/src/emails.ts` and delivered by `apps/api/src/mailer.ts`.
The reset flow is `POST /ui/account/forgot-password` followed by
`POST /ui/account/reset-password`:

- Both routes are rate limited. The request route records a
  `user.password.reset_requested` audit event for active accounts.
- The forgot-password response is generic (`{ "sent": true }`) whether or not
  the email matches an active account, preventing account enumeration.
- Reset tokens are 32 random bytes, stored only as SHA-256 hashes in
  `password_reset_tokens`, expire after `PASSWORD_RESET_TTL_SECONDS`, and are
  single-use. Requesting a new link invalidates earlier unused links.
- Completing a reset applies the scrypt password policy, rejects an unchanged
  password, revokes every browser session and `ui-login` key for the account,
  and records a `user.password.reset` audit event with `source: "email_link"`.
  Programmatic and OAuth API keys are not revoked.
- Reset links, tokens and passwords are never logged or stored in audit
  metadata.

## API key fallback

The sign-in page has **Use an API key** for bootstrap and automation access.
Programmatic clients should continue to use API keys, not passwords.
