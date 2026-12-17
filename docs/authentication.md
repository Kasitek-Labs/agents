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
after seven days and can be accepted once. Email delivery can be wired to your
provider; the current implementation shows the invite link for the admin to
share.

## Sessions

Passwords are hashed with scrypt and a per-account salt. The browser never
stores the password or API key. Login creates an HttpOnly, SameSite=Strict
session and a short-lived per-login API key used by the BFF to call the server.

## Change your password

Any signed-in account linked to an email/password login can change its
password from **Settings → Account → Account & security**. Enter the current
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

## Deferred: email password reset

A public “Forgot password?” flow, SMTP delivery and reset-token emails are
intentionally deferred until a real mail transport exists. Do not deploy a
dead reset link. Any future email flow must use single-use hashed tokens,
short expiry, rate limits and responses that do not enumerate accounts.

## API key fallback

The sign-in page has **Use an API key** for bootstrap and automation access.
Programmatic clients should continue to use API keys, not passwords.
