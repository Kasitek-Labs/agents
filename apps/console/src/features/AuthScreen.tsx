import { useEffect, useState, type FormEvent } from "react";
import { AlertTriangle, CheckCircle2, KeyRound, LogIn, Mail, UserPlus } from "lucide-react";
import { useAgentsUi } from "@kasitek/agents-ui/context";
import { errorMessage } from "@kasitek/agents-ui/api";
import { Button, Field, KasiTekMark, PasswordField } from "@kasitek/agents-ui";

type AuthMode = "sign-in" | "api-key" | "register" | "forgot";

export function AuthScreen() {
  const {
    authConfig,
    authNotice,
    inviteTokenFromUrl,
    inviteEmailFromUrl,
    login,
    loginWithApiKey,
    register,
    requestPasswordReset,
  } = useAgentsUi();
  const canRegister =
    Boolean(inviteTokenFromUrl) ||
    Boolean(authConfig?.registrationOpen) ||
    Boolean(authConfig?.setupRequired);
  const passwordResetEnabled = authConfig?.passwordResetEnabled !== false;
  const [mode, setMode] = useState<AuthMode>(inviteTokenFromUrl || authConfig?.setupRequired ? "register" : "sign-in");
  const [email, setEmail] = useState(inviteEmailFromUrl);
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [forgotSent, setForgotSent] = useState(false);
  const [debugResetUrl, setDebugResetUrl] = useState("");

  useEffect(() => {
    if (!canRegister && mode === "register") setMode("sign-in");
  }, [canRegister, mode]);

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setError("");
    setForgotSent(false);
    setDebugResetUrl("");
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setError("");
    if (mode === "api-key") {
      if (!apiKey.trim()) {
        setError("Enter your API key.");
        return;
      }
      setBusy(true);
      try {
        await loginWithApiKey(apiKey.trim());
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (mode === "forgot") {
      if (!email.trim()) {
        setError("Enter your email address.");
        return;
      }
      setForgotSent(false);
      setDebugResetUrl("");
      setBusy(true);
      try {
        const result = await requestPasswordReset({ email: email.trim() });
        setForgotSent(Boolean(result.sent));
        setDebugResetUrl(result.debugResetUrl ?? "");
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!email.trim() || !password) {
      setError("Enter your email and password.");
      return;
    }
    if (mode === "register") {
      if (password.length < 10) {
        setError("Password must be at least 10 characters.");
        return;
      }
      if (!inviteTokenFromUrl && authConfig?.registrationMode === "invite") {
        setError("Registration requires an invitation link.");
        return;
      }
    }
    setBusy(true);
    try {
      if (mode === "sign-in") {
        await login({ email: email.trim(), password });
      } else {
        await register({
          email: email.trim(),
          password,
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(inviteTokenFromUrl ? { inviteToken: inviteTokenFromUrl } : {}),
        });
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const showForm = !(mode === "forgot" && !passwordResetEnabled);

  return (
    <div className="auth-shell">
      <div className="auth-card">
        <div className="row" style={{ gap: 10 }}>
          <span className="brand-mark" aria-hidden="true"><KasiTekMark size={14} /></span>
          <div>
            <div className="brand" style={{ fontSize: 16 }}>KasiTek Agents</div>
            <div className="cell-sub">Operator console</div>
          </div>
        </div>

        <div className="auth-heading">
          <h1>
            {mode === "sign-in"
              ? "Sign in"
              : mode === "api-key"
                ? "Sign in with an API key"
                : mode === "forgot"
                  ? "Reset your password"
                  : authConfig?.setupRequired && !inviteTokenFromUrl
                    ? "Create the first owner account"
                    : "Create your account"}
          </h1>
          <p className="muted">
            {mode === "api-key"
              ? "Use a scoped API key for automation or bootstrap access. It is exchanged for a secure session cookie."
              : mode === "forgot"
                ? "Enter your email and we'll send a reset link."
                : mode === "register"
                  ? inviteTokenFromUrl
                    ? "You were invited to this workspace. Create your account to accept the invitation."
                    : "Passwords must be at least 10 characters. You can change this later in Account & security."
                  : "Open the workspace with your account."}
          </p>
        </div>

        {authNotice ? (
          <div className="callout callout-warning" role="status" style={{ marginBottom: 14 }}>
            <AlertTriangle size={16} />
            <div>{authNotice}</div>
          </div>
        ) : null}
        {error ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 14 }}>
            <AlertTriangle size={16} />
            <div>{error}</div>
          </div>
        ) : null}
        {mode === "forgot" && !passwordResetEnabled ? (
          <div className="callout callout-warning" role="status" style={{ marginBottom: 14 }}>
            <AlertTriangle size={16} />
            <div>Password reset is not configured on this server. Contact your workspace admin.</div>
          </div>
        ) : null}
        {mode === "forgot" && forgotSent ? (
          <div className="callout callout-success" role="status" style={{ marginBottom: 14 }}>
            <CheckCircle2 size={16} />
            <div>
              <div>If an account exists for that email, a reset link is on its way.</div>
              {debugResetUrl ? (
                <div style={{ marginTop: 6 }}>
                  <a href={debugResetUrl}>Open reset link</a>{" "}
                  <span className="field-hint">Development only</span>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {showForm ? (
          <form onSubmit={submit} noValidate>
            {mode !== "api-key" ? (
              <>
                {mode === "register" ? (
                  <Field label="Name" optional>
                    <input
                      className="text-input"
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      autoComplete="name"
                      placeholder="Your name"
                    />
                  </Field>
                ) : null}
                <Field label="Email">
                  <input
                    className="text-input"
                    type="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    autoComplete="username"
                    placeholder="you@company.com"
                    readOnly={Boolean(inviteTokenFromUrl && inviteEmailFromUrl)}
                  />
                </Field>
                {mode !== "forgot" ? (
                  <PasswordField
                    id="auth-password"
                    label="Password"
                    value={password}
                    onChange={setPassword}
                    autoComplete={mode === "register" ? "new-password" : "current-password"}
                    placeholder={mode === "register" ? "At least 10 characters" : "Enter your password"}
                    hint={mode === "register" ? "At least 10 characters." : undefined}
                    optional={mode === "sign-in"}
                  />
                ) : null}
              </>
            ) : (
              <PasswordField
                id="auth-api-key"
                label="API key"
                value={apiKey}
                onChange={setApiKey}
                autoComplete="off"
                placeholder="sk_..."
                hint="Keys are exchanged for an HttpOnly session cookie and never stored in the browser."
              />
            )}

            <Button type="submit" variant="primary" disabled={busy} style={{ width: "100%" }}>
              {mode === "sign-in" ? (
                <LogIn size={15} />
              ) : mode === "api-key" ? (
                <KeyRound size={15} />
              ) : mode === "forgot" ? (
                <Mail size={15} />
              ) : (
                <UserPlus size={15} />
              )}
              {busy
                ? mode === "register"
                  ? "Creating account…"
                  : mode === "forgot"
                    ? "Sending…"
                    : "Signing in…"
                : mode === "sign-in"
                  ? "Sign in"
                  : mode === "api-key"
                    ? "Sign in with key"
                    : mode === "forgot"
                      ? "Send reset link"
                      : "Create account"}
            </Button>
          </form>
        ) : null}

        <div className="auth-switchers">
          {mode !== "sign-in" ? (
            <button type="button" className="chip-btn" onClick={() => switchMode("sign-in")}>
              Back to sign in
            </button>
          ) : null}
          {mode === "sign-in" ? (
            <button type="button" className="chip-btn" onClick={() => switchMode("forgot")}>
              Forgot password?
            </button>
          ) : null}
          {mode === "sign-in" ? (
            <button type="button" className="chip-btn" onClick={() => switchMode("api-key")}>
              <KeyRound size={12} /> Use an API key
            </button>
          ) : null}
          {mode === "sign-in" && canRegister ? (
            <button type="button" className="chip-btn" onClick={() => switchMode("register")}>
              <UserPlus size={12} /> Create account
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function AuthBrand() {
  return (
    <div className="row" style={{ gap: 10 }}>
      <span className="brand-mark" aria-hidden="true"><KasiTekMark size={14} /></span>
      <div>
        <div className="brand" style={{ fontSize: 16 }}>KasiTek Agents</div>
        <div className="cell-sub">Operator console</div>
      </div>
    </div>
  );
}

export function ResetPasswordScreen() {
  const { navigate, resetPassword } = useAgentsUi();
  const [token] = useState(() => new URLSearchParams(window.location.search).get("token")?.trim() ?? "");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setError("");
    if (newPassword.length < 10) {
      setError("Password must be at least 10 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      await resetPassword({ token, newPassword });
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  };

  if (!token) {
    return (
      <div className="auth-shell">
        <div className="auth-card">
          <AuthBrand />
          <div className="auth-heading">
            <h1>Reset link invalid</h1>
            <p className="muted">This password reset link is missing a token.</p>
          </div>
          <Button variant="primary" style={{ width: "100%" }} onClick={() => navigate("/")}>
            Back to sign in
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="auth-shell">
      <div className="auth-card">
        <AuthBrand />
        <div className="auth-heading">
          <h1>Choose a new password</h1>
          <p className="muted">Use at least 10 characters. Resetting signs out other sessions.</p>
        </div>
        {error ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 14 }}>
            <AlertTriangle size={16} />
            <div>{error}</div>
          </div>
        ) : null}
        <form onSubmit={submit} noValidate>
          <PasswordField
            id="reset-password"
            label="New password"
            value={newPassword}
            onChange={setNewPassword}
            autoComplete="new-password"
            placeholder="At least 10 characters"
            hint="At least 10 characters."
          />
          <PasswordField
            id="reset-password-confirm"
            label="Confirm new password"
            value={confirmPassword}
            onChange={setConfirmPassword}
            autoComplete="new-password"
            placeholder="Enter the new password again"
          />
          <Button type="submit" variant="primary" disabled={busy} style={{ width: "100%" }}>
            <KeyRound size={15} />
            {busy ? "Updating password…" : "Set new password"}
          </Button>
        </form>
        <div className="auth-switchers">
          <button type="button" className="chip-btn" onClick={() => navigate("/")}>
            Back to sign in
          </button>
        </div>
      </div>
    </div>
  );
}

export function OfflineScreen({ message, onRetry }: { message: string | null; onRetry: () => void }) {
  return (
    <div className="auth-shell">
      <div className="auth-card">
        <div className="row" style={{ gap: 10 }}>
          <span className="brand-mark" aria-hidden="true"><KasiTekMark size={14} /></span>
          <div className="brand" style={{ fontSize: 16 }}>KasiTek Agents</div>
        </div>
        <div style={{ marginTop: 18 }}>
          <h1 className="page-title">Backend unavailable</h1>
          <p className="page-subtitle">
            {message ?? "The console could not reach the KasiTek Agents server. The API remains available."}
          </p>
          <div className="row wrap" style={{ marginTop: 16 }}>
            <Button variant="primary" onClick={onRetry}>Retry connection</Button>
            <Button variant="secondary" onClick={() => window.location.reload()}>Reload</Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function LoadingScreen() {
  return (
    <div className="auth-shell">
      <div className="auth-card" role="status" aria-live="polite">
        <div className="row" style={{ gap: 10 }}>
          <span className="brand-mark" aria-hidden="true"><KasiTekMark size={14} /></span>
          <div className="brand" style={{ fontSize: 16 }}>KasiTek Agents</div>
        </div>
        <p className="muted" style={{ marginTop: 16 }}>Loading your workspace…</p>
      </div>
    </div>
  );
}
