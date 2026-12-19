import { useEffect, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Info,
  KeyRound,
  Plus,
  Server,
  ShieldCheck,
  UserPlus,
} from "lucide-react";
import { useAgentsUi } from "../context.js";
import { apiV1, errorMessage } from "../api.js";
import { Badge, Button, Field, Modal, PasswordField, cx } from "../primitives.js";

export type SettingsTab = "account" | "team" | "providers" | "governance" | "system";

const settingsTabs: Array<{ id: SettingsTab; label: string }> = [
  { id: "account", label: "Account & security" },
  { id: "team", label: "Team" },
  { id: "providers", label: "Providers" },
  { id: "governance", label: "Governance" },
  { id: "system", label: "System" },
];

export function SettingsScreen({ tab }: { tab: SettingsTab }) {
  const { navigate } = useAgentsUi();
  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Settings</h1>
          <p className="page-subtitle">
            Manage your account, workspace access, model providers and governance. Common settings come first;
            diagnostics stay on demand.
          </p>
        </div>
      </div>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          {settingsTabs.map((item) => (
            <button
              key={item.id}
              type="button"
              className={cx(tab === item.id && "active")}
              aria-current={tab === item.id ? "page" : undefined}
              onClick={() => navigate(`/settings/${item.id}`)}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <div className="stack" style={{ minWidth: 0 }}>
          {tab === "account" && <AccountPanel />}
          {tab === "team" && <TeamPanel />}
          {tab === "providers" && <ProvidersPanel />}
          {tab === "governance" && <GovernancePanel />}
          {tab === "system" && <SystemPanel />}
        </div>
      </div>
    </>
  );
}

type PasswordState =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "error"; message: string }
  | { kind: "success"; message: string };

interface SessionFixture {
  id: string;
  label: string;
  detail: string;
  current: boolean;
}

function validatePasswordChange(input: {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}): string | null {
  if (!input.currentPassword || !input.newPassword || !input.confirmPassword) {
    return "Enter your current password and the new password twice.";
  }
  if (input.newPassword.length < 10) {
    return "New password must be at least 10 characters.";
  }
  if (input.newPassword === input.currentPassword) {
    return "Choose a new password that differs from the current password.";
  }
  if (input.newPassword !== input.confirmPassword) {
    return "New passwords do not match.";
  }
  return null;
}

function AccountPanel() {
  const {
    role,
    pushToast,
    navigate,
    runtimeMode,
    session,
    permissions,
    changePassword,
    refresh,
  } = useAgentsUi();
  const [previewSessionMode, setPreviewSessionMode] = useState<"password" | "api-key">("password");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [formKey, setFormKey] = useState(0);
  const [passwordState, setPasswordState] = useState<PasswordState>({ kind: "idle" });
  const [sessions, setSessions] = useState<SessionFixture[]>([
    { id: "session_current", label: "Chrome on Linux", detail: "This device · signed in now", current: true },
    { id: "session_tablet", label: "Safari on iPad", detail: "Last active yesterday", current: false },
  ]);
  const sessionMode =
    runtimeMode === "fixture" ? previewSessionMode : session?.hasPasswordAccount ? "password" : "api-key";
  const canOpenApiKeys = runtimeMode === "fixture" ? true : permissions.manageWorkspace;
  const displayName =
    runtimeMode === "fixture"
      ? "Mina Patel"
      : session?.displayName?.trim() || session?.email?.split("@")[0] || session?.principalId || "Workspace member";
  const displayEmail =
    runtimeMode === "fixture" ? "mina@kasitek.example" : session?.email ?? session?.principalId ?? "";
  const roleLabel =
    runtimeMode === "fixture"
      ? role === "owner"
        ? "Owner"
        : "Member · view only"
      : session?.role === "admin"
        ? "Owner / admin"
        : permissions.author
          ? "Builder"
          : "Member";

  const submitPassword = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const validation = validatePasswordChange({ currentPassword, newPassword, confirmPassword });
    if (validation) {
      setPasswordState({ kind: "error", message: validation });
      return;
    }
    setPasswordState({ kind: "saving" });
    if (runtimeMode === "fixture") {
      window.setTimeout(() => {
        const otherSessions = sessions.filter((sessionItem) => !sessionItem.current).length;
        const revocation =
          otherSessions === 0
            ? "No other sessions were open; 1 login key was signed out."
            : `${otherSessions} other session${otherSessions === 1 ? "" : "s"} and 1 login key were signed out.`;
        setPasswordState({ kind: "success", message: `Password changed. ${revocation}` });
        setCurrentPassword("");
        setNewPassword("");
        setConfirmPassword("");
        setFormKey((current) => current + 1);
        setSessions((current) => current.filter((sessionItem) => sessionItem.current));
        pushToast("Password changed. Other sessions were signed out.");
      }, 650);
      return;
    }
    void changePassword({ currentPassword, newPassword })
      .then((result) => {
        const parts: string[] = [];
        parts.push(
          result.revokedSessions === 0
            ? "No other sessions were open"
            : `${result.revokedSessions} other session${result.revokedSessions === 1 ? "" : "s"} signed out`,
        );
        parts.push(
          result.revokedLoginKeys === 0
            ? "no login keys revoked"
            : `${result.revokedLoginKeys} login key${result.revokedLoginKeys === 1 ? "" : "s"} signed out`,
        );
        setPasswordState({ kind: "success", message: `Password changed. ${parts.join("; ")}.` });
        setCurrentPassword("");
        setNewPassword("");
        setConfirmPassword("");
        setFormKey((current) => current + 1);
        setSessions((current) => current.filter((sessionItem) => sessionItem.current));
        pushToast("Password changed. Other sessions were signed out.");
      })
      .catch((error) => {
        const message =
          error && typeof error === "object" && "status" in error && (error as { status?: number }).status === 401
            ? "Your session expired. Sign in again to change your password."
            : errorMessage(error);
        setPasswordState({ kind: "error", message });
        if (message.includes("expired")) void refresh();
      });
  };

  return (
    <>
      <section className="card card-pad">
        <div className="row-between wrap" style={{ alignItems: "flex-start" }}>
          <div className="row" style={{ alignItems: "flex-start", gap: 12 }}>
            <span className="workspace-avatar" style={{ width: 38, height: 38, fontSize: 14 }} aria-hidden="true">
              {displayName.slice(0, 2).toUpperCase()}
            </span>
            <div>
              <div className="card-title">{displayName}</div>
              <div className="cell-sub">
                {displayEmail}
                {session?.tenantId && runtimeMode === "live" ? ` · tenant ${session.tenantId}` : " · KasiTek Labs"}
              </div>
            </div>
          </div>
          <Badge tone={isAdminLike(role, runtimeMode, session) ? "accent" : "neutral"}>{roleLabel}</Badge>
        </div>
        {runtimeMode === "fixture" ? (
          <div className="row wrap" style={{ marginTop: 16 }}>
            <span className="field-label">Preview session</span>
            <div className="segmented" role="group" aria-label="Preview session type">
              <button
                type="button"
                className={cx(previewSessionMode === "password" && "active")}
                aria-pressed={previewSessionMode === "password"}
                onClick={() => setPreviewSessionMode("password")}
              >
                Password session
              </button>
              <button
                type="button"
                className={cx(previewSessionMode === "api-key" && "active")}
                aria-pressed={previewSessionMode === "api-key"}
                onClick={() => setPreviewSessionMode("api-key")}
              >
                API-key-only session
              </button>
            </div>
          </div>
        ) : session ? (
          <div className="row wrap" style={{ marginTop: 14 }}>
            <span className="field-hint">
              Session expires {new Date(session.expiresAt).toLocaleString()}. Changing your password signs out other
              browser sessions and API-key login keys.
            </span>
            <Button size="sm" variant="secondary" onClick={() => void refresh()}>
              Refresh account
            </Button>
          </div>
        ) : null}
      </section>

      {sessionMode === "api-key" ? (
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Change password</h2>
              <p className="card-subtitle">Password controls depend on how this session signed in.</p>
            </div>
            <KeyRound size={18} color="var(--muted)" />
          </div>
          <div className="callout callout-info" style={{ marginBottom: 12 }}>
            <KeyRound size={16} />
            <div>
              <strong>This session is authenticated with an API key.</strong> Password changes are unavailable here
              because there is no email-and-password session to verify your current password against.
            </div>
          </div>
          <p style={{ fontSize: 13, color: "var(--ink-2)", marginBottom: 12 }}>
            Sign out and sign in with your email and password to change it. To rotate or revoke the key used by this
            integration, manage keys in Developers.
          </p>
          <div className="row wrap">
            {canOpenApiKeys ? (
              <Button variant="secondary" onClick={() => navigate("/developers/api-keys")}>
                <KeyRound size={14} /> Open API keys
              </Button>
            ) : (
              <span className="field-hint">Ask a workspace owner to help rotate or revoke keys.</span>
            )}
          </div>
        </section>
      ) : (
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Change password</h2>
              <p className="card-subtitle">
                Changing your password signs out other browser sessions and API-key login sessions for this account.
              </p>
            </div>
            <KeyRound size={18} color="var(--muted)" />
          </div>

          {passwordState.kind === "error" ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 14 }}>
              <AlertTriangle size={16} />
              <div>{passwordState.message}</div>
            </div>
          ) : null}
          {passwordState.kind === "success" ? (
            <div className="callout callout-success" role="status" style={{ marginBottom: 14 }}>
              <CheckCircle2 size={16} />
              <div>
                <strong>Password updated.</strong> {passwordState.message.replace(/^Password changed\.\s*/, "")}
              </div>
            </div>
          ) : null}

          <form onSubmit={submitPassword} noValidate style={{ maxWidth: 480 }}>
            <PasswordField
              key={`${formKey}-current`}
              id="account-current-password"
              label="Current password"
              value={currentPassword}
              onChange={setCurrentPassword}
              autoComplete="current-password"
              placeholder="Enter your current password"
            />
            <PasswordField
              key={`${formKey}-new`}
              id="account-new-password"
              label="New password"
              value={newPassword}
              onChange={setNewPassword}
              autoComplete="new-password"
              placeholder="At least 10 characters"
              hint="At least 10 characters. It must differ from your current password."
            />
            <PasswordField
              key={`${formKey}-confirm`}
              id="account-confirm-password"
              label="Confirm new password"
              value={confirmPassword}
              onChange={setConfirmPassword}
              autoComplete="new-password"
              placeholder="Enter the new password again"
            />
            <div className="row wrap" style={{ marginTop: 4 }}>
              <Button type="submit" variant="primary" disabled={passwordState.kind === "saving"}>
                {passwordState.kind === "saving" ? "Changing password…" : "Change password"}
              </Button>
            </div>
          </form>
        </section>
      )}

      <section className="card card-pad">
        <div className="card-head">
          <div>
            <h2 className="card-title">Active sessions</h2>
            <p className="card-subtitle">Devices currently signed in to this account.</p>
          </div>
          <ShieldCheck size={18} color="var(--muted)" />
        </div>
        {runtimeMode === "live" && session ? (
          <div className="muted-box row-between" style={{ flexWrap: "wrap" }}>
            <div>
              <div className="row wrap" style={{ gap: 7 }}>
                <span className="cell-title">{session.displayName ?? session.email ?? "Current session"}</span>
                <Badge tone="success">Current session</Badge>
              </div>
              <div className="cell-sub">
                {session.email ?? session.principalId} · expires {new Date(session.expiresAt).toLocaleString()}
              </div>
            </div>
            <span className="faint" style={{ fontSize: 12 }}>Active now</span>
          </div>
        ) : (
          <div className="stack" style={{ gap: 8 }}>
            {sessions.map((sessionItem) => (
              <div key={sessionItem.id} className="muted-box row-between" style={{ flexWrap: "wrap" }}>
                <div>
                  <div className="row wrap" style={{ gap: 7 }}>
                    <span className="cell-title">{sessionItem.label}</span>
                    {sessionItem.current ? <Badge tone="success">Current session</Badge> : null}
                  </div>
                  <div className="cell-sub">{sessionItem.detail}</div>
                </div>
                {sessionItem.current ? (
                  <span className="faint" style={{ fontSize: 12 }}>Active now</span>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setSessions((current) => current.filter((item) => item.id !== sessionItem.id));
                      pushToast("Session revoked. That device must sign in again.");
                    }}
                  >
                    Sign out
                  </Button>
                )}
              </div>
            ))}
            {sessions.length === 1 ? (
              <p className="field-hint">Only this device is signed in.</p>
            ) : null}
          </div>
        )}
      </section>
    </>
  );
}

function isAdminLike(role: "owner" | "member", runtimeMode: "fixture" | "live", session: { role: "admin" | "user" } | null) {
  return runtimeMode === "fixture" ? role === "owner" : session?.role === "admin";
}

interface TeamRow {
  id: string;
  name: string;
  email: string;
  role: string;
  lastActive: string;
  invited?: boolean;
}

function TeamPanel() {
  const { members, role, pushToast, runtimeMode, isAdmin } = useAgentsUi();
  const [rows, setRows] = useState<TeamRow[]>(() =>
    members.map((member) => ({
      id: member.id,
      name: member.name,
      email: member.email,
      role: member.role,
      lastActive: member.lastActive,
    })),
  );
  const [liveInvites, setLiveInvites] = useState<TeamRow[]>([]);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [inviteEmailSent, setInviteEmailSent] = useState(false);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState("");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("Builder");
  const [emailError, setEmailError] = useState("");
  const canManage = runtimeMode === "fixture" ? role !== "member" : isAdmin;

  const displayedRows: TeamRow[] =
    runtimeMode === "fixture"
      ? rows
      : [
          ...members.map((member) => ({
            id: member.id,
            name: member.name,
            email: member.email,
            role: member.role,
            lastActive: member.lastActive,
          })),
          ...liveInvites,
        ];

  const submitInvite = async () => {
    if (inviteBusy) return;
    const trimmed = email.trim().toLowerCase();
    setInviteError("");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setEmailError("Enter a valid email address.");
      return;
    }
    if (displayedRows.some((row) => row.email.toLowerCase() === trimmed)) {
      setEmailError("That email is already a member or has a pending invitation.");
      return;
    }
    if (runtimeMode === "fixture") {
      setRows((current) => [
        ...current,
        {
          id: `invite_${Date.now()}`,
          name: trimmed.split("@")[0] ?? "Invited teammate",
          email: trimmed,
          role: inviteRole,
          lastActive: "Invitation pending",
          invited: true,
        },
      ]);
      setInviteOpen(false);
      setEmail("");
      setInviteRole("Builder");
      setEmailError("");
      pushToast(`Invitation sent to ${trimmed} as ${inviteRole}.`);
      return;
    }
    setInviteBusy(true);
    try {
      const payload = await apiV1<{
        inviteUrl?: string;
        email?: string;
        role?: string;
        emailSent?: boolean;
      }>(
        "POST",
        "/v1/users/invitations",
        { email: trimmed, role: inviteRole === "Admin" ? "admin" : "user" },
      );
      const emailSent = Boolean(payload.emailSent);
      setInviteLink(payload.inviteUrl ?? null);
      setInviteEmailSent(emailSent);
      setLiveInvites((current) => [
        ...current,
        {
          id: `invite_${Date.now()}`,
          name: trimmed.split("@")[0] ?? "Invited teammate",
          email: trimmed,
          role: inviteRole,
          lastActive: "Invitation pending",
          invited: true,
        },
      ]);
      setInviteOpen(false);
      setEmail("");
      setInviteRole("Builder");
      pushToast(
        emailSent
          ? `Invitation email sent to ${trimmed}.`
          : `Invitation created for ${trimmed}. Copy the invite link and share it securely.`,
      );
    } catch (error) {
      setInviteError(errorMessage(error));
    } finally {
      setInviteBusy(false);
    }
  };

  return (
    <>
      <section className="card card-pad">
        <div className="row-between wrap" style={{ alignItems: "flex-start", marginBottom: 14 }}>
          <div>
            <h2 className="card-title">Team</h2>
            <p className="card-subtitle">People with access to this workspace. Roles determine who can change keys, connections and governance.</p>
          </div>
          <Button
            variant="primary"
            disabled={!canManage}
            title={!canManage ? "Only owners and admins can invite teammates" : undefined}
            onClick={() => {
              setEmail("");
              setInviteRole("Builder");
              setEmailError("");
              setInviteError("");
              setInviteOpen(true);
            }}
          >
            <UserPlus size={15} /> Invite member
          </Button>
        </div>

        {!canManage ? (
          <div className="callout callout-info" style={{ marginBottom: 14 }}>
            <ShieldCheck size={16} />
            <div>Your current role can view the team list but cannot invite teammates or change roles.</div>
          </div>
        ) : null}

        {inviteLink ? (
          <div className="secret-reveal" style={{ marginBottom: 14 }} role="status">
            <div className="row-between wrap" style={{ alignItems: "flex-start" }}>
              <div>
                <strong>{inviteEmailSent ? "Invitation email sent" : "Invitation link created"}</strong>
                <div className="cell-sub">
                  {inviteEmailSent
                    ? "The invitee received this link by email. You can also copy it below."
                    : "Share this link with the invited teammate. It is shown until you dismiss it."}
                </div>
              </div>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  void navigator.clipboard?.writeText(inviteLink).then(() => pushToast("Invite link copied."));
                }}
              >
                Copy link
              </Button>
            </div>
            <code>{inviteLink}</code>
            <div className="row wrap">
              <Button size="sm" variant="secondary" onClick={() => setInviteLink(null)}>
                {inviteEmailSent ? "Dismiss" : "I've shared this link"}
              </Button>
            </div>
          </div>
        ) : null}

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Member</th>
                <th>Role</th>
                <th className="hide-mobile">Last active</th>
                <th className="hide-mobile">Status</th>
              </tr>
            </thead>
            <tbody>
              {displayedRows.length === 0 ? (
                <tr>
                  <td colSpan={4}>
                    <span className="muted" style={{ fontSize: 12.5 }}>No team members found.</span>
                  </td>
                </tr>
              ) : null}
              {displayedRows.map((row) => (
                <tr key={row.id}>
                  <td>
                    <div className="cell-title">{row.name}</div>
                    <div className="cell-sub">{row.email}</div>
                  </td>
                  <td>
                    <Badge tone={row.role === "Owner" ? "accent" : row.role === "Admin" ? "info" : "neutral"}>
                      {row.role}
                    </Badge>
                  </td>
                  <td className="hide-mobile">{row.lastActive}</td>
                  <td className="hide-mobile">
                    {row.invited ? (
                      <Badge tone="warning">Invited · pending</Badge>
                    ) : (
                      <Badge tone="success">Active</Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="muted-box" style={{ marginTop: 14 }}>
          <div className="field-label" style={{ marginBottom: 6 }}>Role summary</div>
          <ul className="diff-list">
            <li className="added">Admins manage workspace access, providers, governance, keys and connections.</li>
            <li className="changed">Workspace members can author and test agents when they hold the matching grants.</li>
            <li className="warning">Restricted keys and roles can inspect only the resources they are authorized to read.</li>
          </ul>
        </div>
      </section>

      {runtimeMode === "live" ? <IdentityProvidersCard /> : null}

      <Modal
        open={inviteOpen}
        title="Invite a teammate"
        description="Access starts only after they accept and sign in."
        onClose={() => setInviteOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setInviteOpen(false)} disabled={inviteBusy}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void submitInvite()} disabled={inviteBusy}>
              {inviteBusy ? "Sending…" : "Send invitation"}
            </Button>
          </>
        }
      >
        {inviteError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{inviteError}</div>
          </div>
        ) : null}
        <Field label="Email" error={emailError}>
          <input
            className="text-input"
            type="email"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              if (emailError) setEmailError("");
            }}
            placeholder="teammate@kasitek.example"
            autoFocus
          />
        </Field>
        <Field label="Role" hint="Email invitations create a workspace user; admin grants workspace management.">
          <select
            className="select-input"
            style={{ width: "100%" }}
            value={inviteRole}
            onChange={(event) => setInviteRole(event.target.value)}
          >
            <option value="Builder">Builder · create and edit agents</option>
            <option value="Operator">Operator · run and inspect agents</option>
            <option value="Admin">Admin · manage workspace resources</option>
          </select>
        </Field>
      </Modal>
    </>
  );
}

interface ProviderRow {
  id: string;
  name: string;
  description: string;
  connected: boolean;
  keyHint?: string;
  models?: string;
}

interface ProviderPreset {
  id: string;
  name: string;
  defaultBaseUrl?: string;
}

function ProvidersPanel() {
  const { role, pushToast, runtimeMode, isAdmin } = useAgentsUi();
  const [providers, setProviders] = useState<ProviderRow[]>([
    {
      id: "openai",
      name: "OpenAI",
      description: "GPT models for planning, drafting and tool use.",
      connected: true,
      keyHint: "••••7Qm2",
      models: "gpt-4.1-mini · gpt-4.1 · o4-mini",
    },
    {
      id: "openrouter",
      name: "OpenRouter",
      description: "Route requests across compatible hosted models with one key.",
      connected: false,
    },
  ]);
  const [presets, setPresets] = useState<ProviderPreset[]>([
    { id: "openai", name: "OpenAI", defaultBaseUrl: "https://api.openai.com/v1" },
    { id: "openrouter", name: "OpenRouter", defaultBaseUrl: "https://openrouter.ai/api/v1" },
  ]);
  const [liveConnected, setLiveConnected] = useState<{
    provider: string;
    name?: string;
    baseUrl?: string;
    model?: string;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [providerId, setProviderId] = useState("openrouter");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [keyError, setKeyError] = useState("");
  const [saving, setSaving] = useState(false);
  const [webSearch, setWebSearch] = useState<{
    provider: string;
    enabled: boolean;
    providers: Array<{ id: string; name: string; hasApiKey?: boolean }>;
  } | null>(null);
  const [webProvider, setWebProvider] = useState("tavily");
  const [webEnabled, setWebEnabled] = useState(false);
  const [webApiKey, setWebApiKey] = useState("");
  const [webBusy, setWebBusy] = useState(false);
  const [webStatus, setWebStatus] = useState("");
  const [webError, setWebError] = useState<string | null>(null);
  const canManage = runtimeMode === "fixture" ? role !== "member" : isAdmin;

  useEffect(() => {
    if (runtimeMode !== "live") return;
    let cancelled = false;
    void apiV1<{ provider?: Record<string, unknown> | null; presets?: ProviderPreset[] }>("GET", "/v1/providers")
      .then((payload) => {
        if (cancelled) return;
        if (Array.isArray(payload.presets) && payload.presets.length > 0) {
          const relevant = payload.presets.filter((preset) => preset.id === "openai" || preset.id === "openrouter");
          setPresets(relevant.length > 0 ? relevant : payload.presets.slice(0, 2));
        }
        if (payload.provider && typeof payload.provider === "object") {
          const object = payload.provider as Record<string, unknown>;
          setLiveConnected({
            provider: String(object.provider ?? object.id ?? "openai"),
            ...(typeof object.name === "string" ? { name: object.name } : {}),
            ...(typeof object.baseUrl === "string" ? { baseUrl: object.baseUrl } : {}),
            ...(typeof object.model === "string" ? { model: object.model } : {}),
          });
        } else {
          setLiveConnected(null);
        }
        setLoadError(null);
      })
      .catch((error) => {
        if (!cancelled) setLoadError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [runtimeMode]);

  useEffect(() => {
    if (runtimeMode !== "live" || !isAdmin) return;
    let cancelled = false;
    void apiV1<{
      provider?: string;
      enabled?: boolean;
      providers?: Array<{ id: string; name: string; hasApiKey?: boolean }>;
    }>("GET", "/v1/web-search")
      .then((payload) => {
        if (cancelled) return;
        setWebSearch({
          provider: payload.provider ?? "tavily",
          enabled: Boolean(payload.enabled),
          providers: payload.providers ?? [],
        });
        setWebProvider(payload.provider ?? "tavily");
        setWebEnabled(Boolean(payload.enabled));
        setWebError(null);
      })
      .catch((error) => {
        if (!cancelled) setWebError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin, runtimeMode]);

  const saveWebSearch = async () => {
    if (webBusy) return;
    setWebBusy(true);
    setWebError(null);
    setWebStatus("");
    try {
      const payload = await apiV1<{
        provider?: string;
        enabled?: boolean;
        providers?: Array<{ id: string; name: string; hasApiKey?: boolean }>;
      }>("PUT", "/v1/web-search", {
        provider: webProvider,
        enabled: webEnabled,
        ...(webApiKey.trim() ? { apiKey: webApiKey.trim() } : {}),
      });
      setWebSearch({
        provider: payload.provider ?? webProvider,
        enabled: Boolean(payload.enabled),
        providers: payload.providers ?? webSearch?.providers ?? [],
      });
      setWebApiKey("");
      pushToast("Web search settings saved.");
    } catch (error) {
      setWebError(errorMessage(error));
    } finally {
      setWebBusy(false);
    }
  };

  const testWebSearch = async () => {
    if (webBusy) return;
    setWebBusy(true);
    setWebError(null);
    setWebStatus("Testing web search provider…");
    try {
      const result = await apiV1<{ resultCount?: number }>("POST", "/v1/web-search/test", {
        provider: webProvider,
        ...(webApiKey.trim() ? { apiKey: webApiKey.trim() } : {}),
      });
      setWebStatus(`Connection succeeded · ${Number(result.resultCount ?? 0)} sample results returned.`);
    } catch (error) {
      setWebStatus("");
      setWebError(errorMessage(error));
    } finally {
      setWebBusy(false);
    }
  };

  const displayProviders: ProviderRow[] =
    runtimeMode === "live"
      ? presets.slice(0, 2).map((preset) => {
          const connected = liveConnected?.provider === preset.id;
          return {
            id: preset.id,
            name: preset.name,
            description:
              preset.id === "openai"
                ? "GPT models for planning, drafting and tool use."
                : "Route requests across compatible hosted models with one key.",
            connected,
            ...(connected
              ? {
                  keyHint: "Stored on server",
                  models: liveConnected?.model || liveConnected?.baseUrl || "Connected provider",
                }
              : {}),
          };
        })
      : providers;

  const openProvider = (id: string) => {
    if (!canManage) {
      pushToast("Only workspace admins can add or replace provider keys.", "info");
      return;
    }
    setProviderId(id);
    setApiKey("");
    setBaseUrl("");
    setKeyError("");
    setDialogOpen(true);
  };

  const submitProvider = async () => {
    if (saving) return;
    const trimmed = apiKey.trim();
    if (trimmed.length < 8) {
      setKeyError("Paste the provider API key (at least 8 characters).");
      return;
    }
    setSaving(true);
    setKeyError("");
    if (runtimeMode === "fixture") {
      const suffix = trimmed.slice(-4);
      setProviders((current) =>
        current.map((provider) =>
          provider.id === providerId
            ? {
                ...provider,
                connected: true,
                keyHint: `••••${suffix}`,
                models: provider.models ?? "Model list loads from the provider",
              }
            : provider,
        ),
      );
      const selected = providers.find((provider) => provider.id === providerId);
      setDialogOpen(false);
      setApiKey("");
      setBaseUrl("");
      setSaving(false);
      pushToast(`${selected?.name ?? "Provider"} saved. Model pickers now include its models.`);
      return;
    }
    try {
      const preset = presets.find((item) => item.id === providerId);
      const response = await apiV1<{ provider?: Record<string, unknown> }>("PUT", "/v1/providers", {
        provider: providerId,
        baseUrl: baseUrl.trim() || preset?.defaultBaseUrl || "",
        apiKey: trimmed,
      });
      const saved = (response.provider ?? {}) as Record<string, unknown>;
      setLiveConnected({
        provider: String(saved.provider ?? providerId),
        ...(typeof saved.name === "string" ? { name: saved.name } : {}),
        ...(typeof saved.baseUrl === "string" ? { baseUrl: saved.baseUrl } : {}),
        ...(typeof saved.model === "string" ? { model: saved.model } : {}),
      });
      setDialogOpen(false);
      setApiKey("");
      setBaseUrl("");
      pushToast(`${preset?.name ?? providerId} saved. Agents can now reference its models.`);
    } catch (error) {
      setKeyError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <section className="card card-pad">
        <div className="row-between wrap" style={{ alignItems: "flex-start", marginBottom: 14 }}>
          <div>
            <h2 className="card-title">Model providers</h2>
            <p className="card-subtitle">Keys stay server-side. Agents only see the model identifiers available to this workspace.</p>
          </div>
        </div>
        {!canManage ? (
          <div className="callout callout-info" style={{ marginBottom: 14 }}>
            <ShieldCheck size={16} />
            <div>Your current role can see which providers are connected but cannot add or replace keys.</div>
          </div>
        ) : null}
        {loadError ? (
          <div className="callout callout-warning" style={{ marginBottom: 14 }}>
            <AlertTriangle size={16} />
            <div>Provider settings could not be loaded: {loadError}</div>
          </div>
        ) : null}
        <div className="section-grid">
          {displayProviders.map((provider) => (
            <div key={provider.id} className="muted-box stack" style={{ gap: 10 }}>
              <div className="row-between" style={{ alignItems: "flex-start", flexWrap: "wrap" }}>
                <div>
                  <div className="cell-title">{provider.name}</div>
                  <div className="cell-sub">{provider.description}</div>
                </div>
                <Badge tone={provider.connected ? "success" : "warning"}>
                  {provider.connected ? "Connected" : "Not connected"}
                </Badge>
              </div>
              {provider.connected ? (
                <div className="kv-list" style={{ gap: 6 }}>
                  <div className="kv-row" style={{ paddingBottom: 4 }}>
                    <span className="kv-key">API key</span>
                    <span className="kv-val">{provider.keyHint}</span>
                  </div>
                  <div className="kv-row" style={{ borderBottom: 0, paddingBottom: 0 }}>
                    <span className="kv-key">Models</span>
                    <span className="kv-val" style={{ fontWeight: 500 }}>{provider.models}</span>
                  </div>
                </div>
              ) : (
                <p className="muted" style={{ fontSize: 12.5 }}>
                  Connect a key before selecting this provider’s models for an agent.
                </p>
              )}
              <div className="row wrap">
                <Button
                  size="sm"
                  variant={provider.connected ? "secondary" : "primary"}
                  disabled={!canManage}
                  onClick={() => openProvider(provider.id)}
                >
                  {provider.connected ? <KeyRound size={13} /> : <Plus size={13} />}
                  {provider.connected ? "Replace key" : "Connect provider"}
                </Button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {runtimeMode === "live" ? (
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Web search provider</h2>
              <p className="card-subtitle">
                Optional built-in web_search / web_fetch tools. Keys stay server-side; free-text search still follows
                agent governance and approval policies.
              </p>
            </div>
            <ShieldCheck size={18} color="var(--muted)" />
          </div>
          {!canManage ? (
            <div className="callout callout-info">
              <ShieldCheck size={16} />
              <div>Workspace admins manage web search provider credentials.</div>
            </div>
          ) : !webSearch ? (
            <p className="muted" style={{ fontSize: 12.5 }}>{webError ? `Web search settings unavailable: ${webError}` : "Loading web search settings…"}</p>
          ) : (
            <>
              {webError ? (
                <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
                  <AlertTriangle size={16} />
                  <div>{webError}</div>
                </div>
              ) : null}
              {webStatus ? <p className="field-hint" role="status" style={{ marginBottom: 10 }}>{webStatus}</p> : null}
              <div className="section-grid">
                <Field label="Provider">
                  <select
                    className="select-input"
                    style={{ width: "100%" }}
                    value={webProvider}
                    onChange={(event) => setWebProvider(event.target.value)}
                    disabled={webBusy}
                  >
                    {webSearch.providers.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {provider.name}{provider.hasApiKey ? " · key saved" : " · key required"}
                      </option>
                    ))}
                  </select>
                </Field>
                <div className="field">
                  <span className="field-label">Status</span>
                  <label className="row" style={{ gap: 8, paddingTop: 8, fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={webEnabled}
                      onChange={(event) => setWebEnabled(event.target.checked)}
                      disabled={webBusy}
                    />
                    Enable web search for agents that select it
                  </label>
                </div>
              </div>
              <PasswordField
                key={webProvider}
                id="web-search-api-key"
                label="Provider API key"
                value={webApiKey}
                onChange={(value) => {
                  setWebApiKey(value);
                  if (webError) setWebError(null);
                }}
                autoComplete="off"
                placeholder={
                  webSearch.providers.find((provider) => provider.id === webProvider)?.hasApiKey
                    ? "Key saved — enter a new key to replace it"
                    : "Paste the web search provider key"
                }
                hint="Leave blank to keep an existing saved key. Raw keys are never returned to the browser."
              />
              <div className="row wrap">
                <Button variant="primary" onClick={() => void saveWebSearch()} disabled={webBusy}>
                  {webBusy ? "Working…" : "Save web search"}
                </Button>
                <Button variant="secondary" onClick={() => void testWebSearch()} disabled={webBusy}>
                  Test connection
                </Button>
              </div>
            </>
          )}
        </section>
      ) : null}

      <Modal
        open={dialogOpen}
        title={
          displayProviders.find((provider) => provider.id === providerId)?.connected
            ? "Replace provider key"
            : "Connect provider"
        }
        description="The key is stored encrypted on the server and never returned to the browser."
        onClose={() => setDialogOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDialogOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void submitProvider()} disabled={saving}>
              {saving ? "Saving…" : "Save provider"}
            </Button>
          </>
        }
      >
        <Field label="Provider">
          <select
            className="select-input"
            style={{ width: "100%" }}
            value={providerId}
            onChange={(event) => setProviderId(event.target.value)}
          >
            {displayProviders.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name}
              </option>
            ))}
          </select>
        </Field>
        <PasswordField
          key={providerId}
          id="provider-api-key"
          label="API key"
          value={apiKey}
          onChange={(value) => {
            setApiKey(value);
            if (keyError) setKeyError("");
          }}
          autoComplete="off"
          placeholder="Paste the provider API key"
          error={keyError}
          hint="Shown only while you paste. After saving, the raw key is never returned to the browser."
        />
        <Field label="Base URL" optional hint="Only needed for a self-hosted or compatible provider endpoint.">
          <input
            className="text-input"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder={presets.find((preset) => preset.id === providerId)?.defaultBaseUrl ?? "https://api.openai.com/v1"}
          />
        </Field>
      </Modal>
    </>
  );
}

function GovernancePanel() {
  const { role, pushToast, navigate, runtimeMode, isAdmin } = useAgentsUi();
  const [policies, setPolicies] = useState({
    requireApproval: true,
    redactToolArguments: true,
    restrictReplay: true,
    allowMemberUsage: false,
  });
  const [livePolicy, setLivePolicy] = useState<{ requireEvidence: boolean; maxAgeSeconds: number | null } | null>(null);
  const [maxAgeInput, setMaxAgeInput] = useState("");
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [auditEntries, setAuditEntries] = useState<Array<Record<string, unknown>>>([]);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [principals, setPrincipals] = useState<Array<Record<string, unknown>>>([]);
  const [principalsError, setPrincipalsError] = useState<string | null>(null);
  const canManage = runtimeMode === "fixture" ? role !== "member" : isAdmin;

  useEffect(() => {
    if (runtimeMode !== "live") return;
    let cancelled = false;
    void apiV1<{ policy?: { requireEvidence?: boolean; maxAgeSeconds?: number | null } }>("GET", "/v1/release-policies")
      .then((payload) => {
        if (cancelled) return;
        const policy = payload.policy ?? {};
        setLivePolicy({
          requireEvidence: Boolean(policy.requireEvidence),
          maxAgeSeconds: typeof policy.maxAgeSeconds === "number" ? policy.maxAgeSeconds : null,
        });
        setMaxAgeInput(typeof policy.maxAgeSeconds === "number" ? String(policy.maxAgeSeconds) : "");
        setPolicyError(null);
      })
      .catch((error) => {
        if (!cancelled) setPolicyError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [runtimeMode]);

  useEffect(() => {
    if (runtimeMode !== "live") return;
    let cancelled = false;
    void apiV1<{ entries?: Array<Record<string, unknown>> }>("GET", "/v1/audit?limit=25")
      .then((payload) => {
        if (cancelled) return;
        setAuditEntries(payload.entries ?? []);
        setAuditError(null);
      })
      .catch((error) => {
        if (!cancelled) setAuditError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [runtimeMode]);

  useEffect(() => {
    if (runtimeMode !== "live") return;
    let cancelled = false;
    void apiV1<{ principals?: Array<Record<string, unknown>> }>("GET", "/v1/principals")
      .then((payload) => {
        if (cancelled) return;
        setPrincipals(payload.principals ?? []);
        setPrincipalsError(null);
      })
      .catch((error) => {
        if (!cancelled) setPrincipalsError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [runtimeMode]);

  const rows: Array<{
    key: keyof typeof policies;
    label: string;
    description: string;
  }> = [
    {
      key: "requireApproval",
      label: "Require approval for external writes",
      description: "Emails, bookings, spend and other external effects wait for a human decision before running.",
    },
    {
      key: "redactToolArguments",
      label: "Redact tool arguments in Activity",
      description: "Recipient addresses and raw tool payloads are hidden in traces and copied run details.",
    },
    {
      key: "restrictReplay",
      label: "Restrict manual webhook replay to owners",
      description: "Replay remains audited and never re-runs agent tools or business writes.",
    },
    {
      key: "allowMemberUsage",
      label: "Allow members to view usage costs",
      description: "Members can see period totals and budget status without managing keys or billing.",
    },
  ];

  const saveLivePolicy = async () => {
    if (!livePolicy || policyBusy) return;
    let maxAgeSeconds: number | null = null;
    if (maxAgeInput.trim()) {
      const parsed = Number(maxAgeInput.trim());
      if (!Number.isInteger(parsed) || parsed <= 0) {
        setPolicyError("Max evidence age must be a positive whole number of seconds.");
        return;
      }
      maxAgeSeconds = parsed;
    }
    setPolicyBusy(true);
    setPolicyError(null);
    try {
      await apiV1("PUT", "/v1/release-policies", {
        requireEvidence: livePolicy.requireEvidence,
        maxAgeSeconds,
      });
      setLivePolicy({ requireEvidence: livePolicy.requireEvidence, maxAgeSeconds });
      setMaxAgeInput(maxAgeSeconds ? String(maxAgeSeconds) : "");
      pushToast("Release policy saved.");
    } catch (error) {
      setPolicyError(errorMessage(error));
    } finally {
      setPolicyBusy(false);
    }
  };

  return (
    <>
      {runtimeMode === "live" ? (
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Governance</h2>
              <p className="card-subtitle">Workspace release policy enforced by the server at deploy and rollback.</p>
            </div>
            <ShieldCheck size={18} color="var(--muted)" />
          </div>
          {!canManage ? (
            <div className="callout callout-info" style={{ marginBottom: 14 }}>
              <ShieldCheck size={16} />
              <div>Your current role can view governance settings but cannot change them.</div>
            </div>
          ) : null}
          {policyError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 14 }}>
              <AlertTriangle size={16} />
              <div>{policyError}</div>
            </div>
          ) : null}
          {!livePolicy ? (
            <p className="muted" style={{ fontSize: 12.5 }}>Loading release policy…</p>
          ) : (
            <>
              <label className="toggle-row" style={{ cursor: canManage ? "pointer" : "not-allowed" }}>
                <span style={{ minWidth: 0 }}>
                  <span className="cell-title" style={{ display: "block" }}>Require release evidence before deployment</span>
                  <span className="cell-sub" style={{ display: "block" }}>
                    Deploy and rollback re-check evidence gates at commit time and leave Live unchanged when blocked.
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={livePolicy.requireEvidence}
                  disabled={!canManage}
                  aria-label="Require release evidence before deployment"
                  onChange={(event) => setLivePolicy({ ...livePolicy, requireEvidence: event.target.checked })}
                />
              </label>
              <div className="field" style={{ marginTop: 12, maxWidth: 320 }}>
                <label className="field-label" htmlFor="release-max-age">Maximum evidence age (seconds)</label>
                <input
                  id="release-max-age"
                  className="text-input"
                  inputMode="numeric"
                  value={maxAgeInput}
                  disabled={!canManage}
                  onChange={(event) => setMaxAgeInput(event.target.value)}
                  placeholder="No limit"
                />
                <span className="field-hint">Leave blank for no expiry limit. Applies to future deploy and rollback checks.</span>
              </div>
              <div className="row wrap" style={{ marginTop: 12 }}>
                <Button variant="primary" onClick={() => void saveLivePolicy()} disabled={!canManage || policyBusy}>
                  {policyBusy ? "Saving…" : "Save policy"}
                </Button>
              </div>
            </>
          )}
        </section>
      ) : (
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Governance</h2>
              <p className="card-subtitle">Workspace-wide safety defaults. Agent-level policies still apply at execution time.</p>
            </div>
            <ShieldCheck size={18} color="var(--muted)" />
          </div>
          {!canManage ? (
            <div className="callout callout-info" style={{ marginBottom: 14 }}>
              <ShieldCheck size={16} />
              <div>Your current role can view governance settings but cannot change them.</div>
            </div>
          ) : null}
          <div>
            {rows.map((row) => (
              <label key={row.key} className="toggle-row" style={{ cursor: canManage ? "pointer" : "not-allowed" }}>
                <span style={{ minWidth: 0 }}>
                  <span className="cell-title" style={{ display: "block" }}>{row.label}</span>
                  <span className="cell-sub" style={{ display: "block" }}>{row.description}</span>
                </span>
                <input
                  type="checkbox"
                  checked={policies[row.key]}
                  disabled={!canManage}
                  aria-label={row.label}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setPolicies((current) => ({ ...current, [row.key]: checked }));
                    pushToast(`${row.label} ${checked ? "enabled" : "disabled"}.`);
                  }}
                />
              </label>
            ))}
          </div>
        </section>
      )}

      {runtimeMode === "live" ? (
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Principals and grants</h2>
              <p className="card-subtitle">Workspace principals and their assigned grants.</p>
            </div>
            <ShieldCheck size={18} color="var(--muted)" />
          </div>
          {principalsError ? (
            <div className="callout callout-warning" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>Principals could not be loaded: {principalsError}</div>
            </div>
          ) : principals.length === 0 ? (
            <p className="muted" style={{ fontSize: 12.5 }}>No principals found.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Principal</th><th>Role</th><th>Grants</th><th>ID</th></tr></thead>
                <tbody>
                  {principals.map((principal) => (
                    <tr key={String(principal.id)}>
                      <td className="cell-title">{String(principal.name ?? principal.id ?? "Principal")}</td>
                      <td><Badge tone={principal.role === "admin" ? "accent" : "neutral"}>{String(principal.role ?? "user")}</Badge></td>
                      <td>{Array.isArray(principal.grants) && principal.grants.length > 0 ? principal.grants.join(", ") : "Workspace default"}</td>
                      <td className="mono">{String(principal.id ?? "")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      {runtimeMode === "live" ? (
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Recent audit events</h2>
              <p className="card-subtitle">Redacted, bounded audit history for this workspace.</p>
            </div>
            <ShieldCheck size={18} color="var(--muted)" />
          </div>
          {auditError ? (
            <div className="callout callout-warning" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>Audit log could not be loaded: {auditError}</div>
            </div>
          ) : auditEntries.length === 0 ? (
            <p className="muted" style={{ fontSize: 12.5 }}>No audit events recorded yet.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>Action</th><th>Target</th><th>Actor</th><th>Time</th></tr>
                </thead>
                <tbody>
                  {auditEntries.slice(0, 15).map((entry, index) => (
                    <tr key={String(entry.id ?? index)}>
                      <td className="mono">{String(entry.action ?? "event")}</td>
                      <td>{String(entry.targetType ?? entry.target_type ?? "—")}</td>
                      <td>{String(entry.principalId ?? entry.principal_id ?? entry.actor ?? "—")}</td>
                      <td>{String(entry.createdAt ?? entry.created_at ?? "—")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      <section className="card card-pad">
        <div className="card-head">
          <div>
            <h2 className="card-title">Developer credentials</h2>
            <p className="card-subtitle">
              API keys, scopes and webhook signing live in Developers, not in Governance settings.
            </p>
          </div>
          <KeyRound size={18} color="var(--muted)" />
        </div>
        <div className="row wrap">
          <Button variant="secondary" onClick={() => navigate("/developers/api-keys")}>
            API keys <ChevronRight size={14} />
          </Button>
          <Button variant="ghost" onClick={() => navigate("/developers/webhooks")}>
            Webhooks
          </Button>
          <Button variant="ghost" onClick={() => navigate("/developers/documentation")}>
            Documentation
          </Button>
        </div>
      </section>
    </>
  );
}

function SystemPanel() {
  const { role, navigate, fixtureMode, runtimeMode, isAdmin } = useAgentsUi();
  const [system, setSystem] = useState<Record<string, unknown> | null>(null);
  const [health, setHealth] = useState<Record<string, unknown> | null>(null);
  const [systemError, setSystemError] = useState<string | null>(null);
  const canView = runtimeMode === "fixture" ? role !== "member" : isAdmin;

  useEffect(() => {
    if (runtimeMode !== "live" || !canView) return;
    let cancelled = false;
    void Promise.allSettled([
      apiV1<Record<string, unknown>>("GET", "/v1/system"),
      apiV1<{ health?: Record<string, unknown> }>("GET", "/v1/operations/health"),
    ]).then(([systemResult, healthResult]) => {
      if (cancelled) return;
      if (systemResult.status === "fulfilled") {
        setSystem(systemResult.value);
        setSystemError(null);
      } else {
        setSystemError(errorMessage(systemResult.reason));
      }
      if (healthResult.status === "fulfilled") {
        setHealth(asHealthObject(healthResult.value));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [canView, runtimeMode]);

  return (
    <>
      <section className="card card-pad">
        <div className="card-head">
          <div>
            <h2 className="card-title">Operations</h2>
            <p className="card-subtitle">Worker health, queues, dead jobs, incidents and correlation lookup.</p>
          </div>
          <Server size={18} color="var(--muted)" />
        </div>
        <div className="row wrap">
          <Button variant="secondary" onClick={() => navigate("/operations")}>
            Open Operations <ChevronRight size={14} />
          </Button>
          {runtimeMode === "fixture" ? (
            <Button variant="ghost" onClick={() => navigate("/activity/run_8492")}>
              Inspect fixture failed run
            </Button>
          ) : (
            <Button variant="ghost" onClick={() => navigate("/activity")}>
              Open Activity
            </Button>
          )}
        </div>
      </section>

      <section className="card card-pad">
        <div className="card-head">
          <div>
            <h2 className="card-title">System diagnostics</h2>
            <p className="card-subtitle">Advanced details stay collapsed unless you need to troubleshoot.</p>
          </div>
          <Info size={18} color="var(--muted)" />
        </div>
        {!canView ? (
          <div className="callout callout-info">
            <ShieldCheck size={16} />
            <div>System diagnostics require owner access. Your role can still open Activity and Operations.</div>
          </div>
        ) : runtimeMode === "live" ? (
          <>
            {systemError ? (
              <div className="callout callout-warning" style={{ marginBottom: 12 }}>
                <AlertTriangle size={16} />
                <div>System information could not be loaded: {systemError}</div>
              </div>
            ) : null}
            <details className="muted-box">
              <summary style={{ cursor: "pointer", fontWeight: 600, fontSize: 13 }}>
                Runtime and console diagnostics
              </summary>
              <div className="kv-list" style={{ marginTop: 12 }}>
                <div className="kv-row">
                  <span className="kv-key">Console</span>
                  <span className="kv-val">React console · live</span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">Database</span>
                  <span className="kv-val">{String(system?.database ?? "—")}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">Migrations applied</span>
                  <span className="kv-val">{String(system?.migrations ?? "—")}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">Execution mode</span>
                  <span className="kv-val">{String(system?.executionMode ?? "—")}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">Model provider</span>
                  <span className="kv-val">{system?.provider ? String((system.provider as Record<string, unknown>).provider ?? "configured") : "Not configured"}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">Queue depth</span>
                  <span className="kv-val">
                    {health
                      ? `${String((health.queues as Record<string, unknown> | undefined)?.agentRuns ?? "—")}`
                      : "—"}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">Feature policy</span>
                  <span className="kv-val">Real business writes remain gated by policy and approvals</span>
                </div>
              </div>
            </details>
          </>
        ) : (
          <>
            <div className="callout callout-info" style={{ marginBottom: 12 }}>
              <Info size={16} />
              <div>
                Prototype fixture: these values are illustrative until the console is connected to the server in a later
                phase.
              </div>
            </div>
            <details className="muted-box">
              <summary style={{ cursor: "pointer", fontWeight: 600, fontSize: 13 }}>
                Runtime and console diagnostics
              </summary>
              <div className="kv-list" style={{ marginTop: 12 }}>
                <div className="kv-row">
                  <span className="kv-key">Console</span>
                  <span className="kv-val">React prototype · fixture mode: {fixtureMode}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">Distribution</span>
                  <span className="kv-val">Self-hosted · single Fastify process</span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">Data source</span>
                  <span className="kv-val">Typed fixtures (no production calls)</span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">Worker heartbeat</span>
                  <span className="kv-val">8s ago · fixture</span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">Feature flags</span>
                  <span className="kv-val">Real business writes disabled</span>
                </div>
              </div>
            </details>
          </>
        )}
      </section>

      <div className="callout callout-info">
        <ShieldCheck size={16} />
        <div>
          Signed-out users can request a password reset from the sign-in screen when email delivery is configured.
          Operators can also reset accounts with the local server command.
        </div>
      </div>
    </>
  );
}

function asHealthObject(payload: { health?: Record<string, unknown> }): Record<string, unknown> | null {
  return payload && typeof payload.health === "object" ? payload.health : null;
}


interface IdentityProviderRow {
  id: string;
  name?: string;
  status?: string;
  protocol?: string;
  issuer?: string | null;
  tokenEndpoint?: string;
  userinfoEndpoint?: string;
  authorizationEndpoint?: string | null;
  jwksUri?: string | null;
  clientId?: string;
  scopes?: string[];
  groupClaim?: string;
  hasClientSecret?: boolean;
  revision?: number;
}

function IdentityProvidersCard() {
  const { isAdmin, pushToast } = useAgentsUi();
  const [providers, setProviders] = useState<IdentityProviderRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [featureError, setFeatureError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [formError, setFormError] = useState("");
  const [manageProvider, setManageProvider] = useState<IdentityProviderRow | null>(null);
  const [mappings, setMappings] = useState<Array<Record<string, unknown>>>([]);
  const [revisions, setRevisions] = useState<Array<Record<string, unknown>>>([]);
  const [manageError, setManageError] = useState<string | null>(null);
  const [manageBusy, setManageBusy] = useState<string | null>(null);
  const [mappingGroup, setMappingGroup] = useState("");
  const [mappingRole, setMappingRole] = useState<"user" | "admin">("user");
  const [mappingGrants, setMappingGrants] = useState("");
  const [rollbackRevision, setRollbackRevision] = useState("");
  const [form, setForm] = useState({
    name: "",
    issuer: "",
    authorizationEndpoint: "",
    tokenEndpoint: "",
    userinfoEndpoint: "",
    jwksUri: "",
    clientId: "",
    clientSecret: "",
    scopes: "openid profile email",
    groupClaim: "groups",
  });

  const load = async () => {
    if (!isAdmin) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const payload = await apiV1<{ providers?: IdentityProviderRow[] }>(
        "GET",
        "/v1/enterprise/identity-providers",
      );
      setProviders(payload.providers ?? []);
      setFeatureError(null);
    } catch (error) {
      setProviders([]);
      setFeatureError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [isAdmin]);

  const createProvider = async () => {
    if (busy) return;
    const name = form.name.trim();
    const tokenEndpoint = form.tokenEndpoint.trim();
    const userinfoEndpoint = form.userinfoEndpoint.trim();
    const clientId = form.clientId.trim();
    if (!name || !tokenEndpoint || !userinfoEndpoint || !clientId) {
      setFormError("Name, token endpoint, userinfo endpoint and client ID are required.");
      return;
    }
    const scopes = form.scopes
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    setBusy("create");
    setFormError("");
    try {
      await apiV1("POST", "/v1/enterprise/identity-providers", {
        name,
        protocol: "oidc",
        ...(form.issuer.trim() ? { issuer: form.issuer.trim() } : {}),
        ...(form.authorizationEndpoint.trim() ? { authorizationEndpoint: form.authorizationEndpoint.trim() } : {}),
        tokenEndpoint,
        userinfoEndpoint,
        ...(form.jwksUri.trim() ? { jwksUri: form.jwksUri.trim() } : {}),
        clientId,
        ...(form.clientSecret ? { clientSecret: form.clientSecret } : {}),
        ...(scopes.length > 0 ? { scopes } : {}),
        ...(form.groupClaim.trim() ? { groupClaim: form.groupClaim.trim() } : {}),
      });
      await load();
      setCreateOpen(false);
      setForm((current) => ({ ...current, name: "", clientSecret: "" }));
      pushToast(`Identity provider “${name}” created.`);
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const toggleStatus = async (provider: IdentityProviderRow) => {
    if (busy) return;
    const nextStatus = provider.status === "disabled" ? "active" : "disabled";
    setBusy(provider.id);
    try {
      await apiV1("POST", `/v1/enterprise/identity-providers/${encodeURIComponent(provider.id)}/status`, {
        status: nextStatus,
      });
      await load();
      pushToast(
        nextStatus === "disabled"
          ? `“${provider.name ?? provider.id}” disabled. Existing federated sessions and keys are revoked.`
          : `“${provider.name ?? provider.id}” enabled.`,
      );
    } catch (error) {
      pushToast(errorMessage(error), "danger");
    } finally {
      setBusy(null);
    }
  };

  const loadProviderManage = async (provider: IdentityProviderRow) => {
    setManageProvider(provider);
    setManageError(null);
    setMappingGroup("");
    setMappingRole("user");
    setMappingGrants("");
    setRollbackRevision("");
    try {
      const [mappingPayload, revisionPayload] = await Promise.all([
        apiV1<{ mappings?: Array<Record<string, unknown>> }>(
          "GET",
          `/v1/enterprise/identity-providers/${encodeURIComponent(provider.id)}/group-mappings`,
        ),
        apiV1<{ revisions?: Array<Record<string, unknown>> }>(
          "GET",
          `/v1/enterprise/identity-providers/${encodeURIComponent(provider.id)}/revisions`,
        ),
      ]);
      setMappings(mappingPayload.mappings ?? []);
      setRevisions(revisionPayload.revisions ?? []);
    } catch (error) {
      setManageError(errorMessage(error));
    }
  };

  const createMapping = async () => {
    if (!manageProvider || manageBusy) return;
    const groupValue = mappingGroup.trim();
    if (!groupValue) {
      setManageError("Enter the exact IdP group value to map.");
      return;
    }
    const grants = mappingGrants
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    setManageBusy("mapping");
    setManageError(null);
    try {
      await apiV1("POST", `/v1/enterprise/identity-providers/${encodeURIComponent(manageProvider.id)}/group-mappings`, {
        groupValue,
        role: mappingRole,
        grants,
      });
      const payload = await apiV1<{ mappings?: Array<Record<string, unknown>> }>(
        "GET",
        `/v1/enterprise/identity-providers/${encodeURIComponent(manageProvider.id)}/group-mappings`,
      );
      setMappings(payload.mappings ?? []);
      setMappingGroup("");
      setMappingGrants("");
      pushToast(`Group “${groupValue}” mapped to ${mappingRole}.`);
    } catch (error) {
      setManageError(errorMessage(error));
    } finally {
      setManageBusy(null);
    }
  };

  const rollbackProvider = async () => {
    if (!manageProvider || manageBusy) return;
    const revision = Number(rollbackRevision);
    if (!Number.isInteger(revision) || revision < 1) {
      setManageError("Enter a positive revision number to roll back to.");
      return;
    }
    setManageBusy("rollback");
    setManageError(null);
    try {
      await apiV1("POST", `/v1/enterprise/identity-providers/${encodeURIComponent(manageProvider.id)}/rollback`, {
        revision,
      });
      await load();
      const payload = await apiV1<{ revisions?: Array<Record<string, unknown>> }>(
        "GET",
        `/v1/enterprise/identity-providers/${encodeURIComponent(manageProvider.id)}/revisions`,
      );
      setRevisions(payload.revisions ?? []);
      setRollbackRevision("");
      pushToast(`Provider rolled back from revision ${revision}. Current client secret is preserved.`);
    } catch (error) {
      setManageError(errorMessage(error));
    } finally {
      setManageBusy(null);
    }
  };

  return (
    <section className="card card-pad">
      <div className="card-head">
        <div>
          <h2 className="card-title">Single sign-on (OIDC)</h2>
          <p className="card-subtitle">
            Federated enterprise identity providers. Client secrets are encrypted server-side and never returned to
            the browser. Unmapped groups fail closed with no local fallback.
          </p>
        </div>
        <div className="row wrap">
          <Button size="sm" variant="ghost" onClick={() => void load()} disabled={loading || !isAdmin}>
            Refresh
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={!isAdmin || Boolean(featureError)}
            title={
              featureError
                ? "Enterprise identity federation is disabled on this server (ENTERPRISE_IDENTITY_ENABLED)"
                : !isAdmin
                  ? "Only workspace admins can configure identity providers"
                  : undefined
            }
            onClick={() => {
              setFormError("");
              setCreateOpen(true);
            }}
          >
            Add identity provider
          </Button>
        </div>
      </div>
      {!isAdmin ? (
        <div className="callout callout-info">
          <ShieldCheck size={16} />
          <div>Identity provider configuration requires workspace admin access.</div>
        </div>
      ) : loading ? (
        <p className="muted" style={{ fontSize: 12.5 }}>Loading identity providers…</p>
      ) : featureError ? (
        <div className="callout callout-warning">
          <AlertTriangle size={16} />
          <div>
            <strong>Enterprise identity federation is not available on this server.</strong> {featureError}
            <div className="cell-sub" style={{ marginTop: 4 }}>
              Set <span className="mono">ENTERPRISE_IDENTITY_ENABLED=true</span> and configure the identity adapter on the
              server to manage OIDC providers here.
            </div>
          </div>
        </div>
      ) : providers.length === 0 ? (
        <p className="muted" style={{ fontSize: 12.5 }}>
          No identity providers configured yet. Add an explicit OIDC provider, then map its groups to workspace roles
          and grants through the API.
        </p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Provider</th><th>Protocol</th><th>Status</th><th>Revision</th><th>Client secret</th><th aria-label="Actions" /></tr>
            </thead>
            <tbody>
              {providers.map((provider) => (
                <tr key={provider.id}>
                  <td>
                    <div className="cell-title">{provider.name ?? provider.id}</div>
                    <div className="cell-sub mono">{provider.id}</div>
                  </td>
                  <td>{provider.protocol ?? "oidc"}</td>
                  <td>
                    <Badge tone={provider.status === "disabled" ? "neutral" : "success"}>
                      {provider.status ?? "active"}
                    </Badge>
                  </td>
                  <td>{provider.revision ?? "—"}</td>
                  <td>{provider.hasClientSecret ? "Stored (encrypted)" : "Not set"}</td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    <Button size="sm" variant="ghost" onClick={() => void loadProviderManage(provider)}>
                      Manage
                    </Button>
                    <Button
                      size="sm"
                      variant={provider.status === "disabled" ? "secondary" : "ghost"}
                      disabled={busy === provider.id}
                      onClick={() => void toggleStatus(provider)}
                    >
                      {busy === provider.id ? "Working…" : provider.status === "disabled" ? "Enable" : "Disable"}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        open={manageProvider !== null}
        title={manageProvider ? `Identity provider · ${manageProvider.name ?? manageProvider.id}` : "Identity provider"}
        description="Explicit group mappings decide the role/grants for federated users; unmapped groups fail closed. Rollback restores sanitized fields from a prior revision while preserving the current encrypted client secret."
        onClose={() => {
          if (manageBusy) return;
          setManageProvider(null);
          setManageError(null);
        }}
        size="lg"
        footer={<Button variant="secondary" onClick={() => setManageProvider(null)} disabled={Boolean(manageBusy)}>Close</Button>}
      >
        {manageError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{manageError}</div>
          </div>
        ) : null}
        <h3 className="card-title" style={{ marginBottom: 8 }}>Group mappings</h3>
        {mappings.length === 0 ? (
          <p className="muted" style={{ fontSize: 12.5, marginBottom: 10 }}>No group mappings yet. Unmapped identities are denied.</p>
        ) : (
          <div className="table-wrap" style={{ marginBottom: 12 }}>
            <table>
              <thead><tr><th>Group value</th><th>Role</th><th>Grants</th><th>Enabled</th></tr></thead>
              <tbody>
                {mappings.map((mapping) => (
                  <tr key={String(mapping.id)}>
                    <td className="mono">{String(mapping.groupValue ?? mapping.group_value ?? "")}</td>
                    <td>{String(mapping.role ?? "user")}</td>
                    <td>{Array.isArray(mapping.grants) && mapping.grants.length > 0 ? mapping.grants.join(", ") : "—"}</td>
                    <td>{mapping.enabled === false ? "No" : "Yes"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="section-grid" style={{ marginBottom: 14 }}>
          <Field label="IdP group value" hint="Exact value from the configured group claim.">
            <input
              className="text-input"
              value={mappingGroup}
              onChange={(event) => setMappingGroup(event.target.value)}
              placeholder="e.g. engineering" />
          </Field>
          <Field label="Workspace role">
            <select
              className="select-input"
              style={{ width: "100%" }}
              value={mappingRole}
              onChange={(event) => setMappingRole(event.target.value as "user" | "admin")}
            >
              <option value="user">user</option>
              <option value="admin">admin</option>
            </select>
          </Field>
          <Field label="Grants" optional hint="Comma-separated grants, e.g. agents:author, agents:test">
            <input
              className="text-input"
              value={mappingGrants}
              onChange={(event) => setMappingGrants(event.target.value)}
              placeholder="agents:author, agents:test" />
          </Field>
        </div>
        <div className="row wrap" style={{ marginBottom: 16 }}>
          <Button variant="primary" onClick={() => void createMapping()} disabled={!isAdmin || Boolean(manageBusy)}>
            {manageBusy === "mapping" ? "Adding…" : "Add group mapping"}
          </Button>
        </div>
        <h3 className="card-title" style={{ marginBottom: 8 }}>Revisions</h3>
        {revisions.length === 0 ? (
          <p className="muted" style={{ fontSize: 12.5, marginBottom: 10 }}>No revision snapshots recorded yet.</p>
        ) : (
          <div className="table-wrap" style={{ marginBottom: 12 }}>
            <table>
              <thead><tr><th>Revision</th><th>Status</th><th>Created</th><th>Created by</th></tr></thead>
              <tbody>
                {revisions.map((revision) => (
                  <tr key={String(revision.id ?? revision.revision)}>
                    <td>r{String(revision.revision ?? "—")}</td>
                    <td>{String(revision.status ?? "active")}</td>
                    <td>{String(revision.createdAt ?? revision.created_at ?? "—")}</td>
                    <td className="mono">{String(revision.createdByPrincipalId ?? revision.created_by_principal_id ?? "—")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="row wrap">
          <input
            className="text-input"
            style={{ maxWidth: 160 }}
            aria-label="Rollback revision"
            inputMode="numeric"
            value={rollbackRevision}
            onChange={(event) => setRollbackRevision(event.target.value)}
            placeholder="Revision number"
          />
          <Button variant="secondary" onClick={() => void rollbackProvider()} disabled={!isAdmin || Boolean(manageBusy)}>
            {manageBusy === "rollback" ? "Rolling back…" : "Roll back to revision"}
          </Button>
        </div>
      </Modal>

      <Modal
        open={createOpen}
        title="Add OIDC identity provider"
        description="Explicit federated provider configuration. The client secret is encrypted at rest and never shown again."
        onClose={() => setCreateOpen(false)}
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setCreateOpen(false)} disabled={busy === "create"}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void createProvider()} disabled={busy === "create"}>
              {busy === "create" ? "Creating…" : "Create provider"}
            </Button>
          </>
        }
      >
        {formError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{formError}</div>
          </div>
        ) : null}
        <Field label="Provider name">
          <input
            className="text-input"
            value={form.name}
            onChange={(event) => setForm({ ...form, name: event.target.value })}
            placeholder="e.g. Corporate Okta"
            autoFocus
          />
        </Field>
        <Field label="Issuer" optional hint="Expected OIDC issuer URL used to validate tokens.">
          <input
            className="text-input"
            value={form.issuer}
            onChange={(event) => setForm({ ...form, issuer: event.target.value })}
            placeholder="https://idp.example.com"
          />
        </Field>
        <div className="section-grid">
          <Field label="Authorization endpoint" optional>
            <input
              className="text-input"
              value={form.authorizationEndpoint}
              onChange={(event) => setForm({ ...form, authorizationEndpoint: event.target.value })}
              placeholder="https://idp.example.com/authorize"
            />
          </Field>
          <Field label="Token endpoint">
            <input
              className="text-input"
              value={form.tokenEndpoint}
              onChange={(event) => setForm({ ...form, tokenEndpoint: event.target.value })}
              placeholder="https://idp.example.com/oauth/token"
            />
          </Field>
          <Field label="Userinfo endpoint">
            <input
              className="text-input"
              value={form.userinfoEndpoint}
              onChange={(event) => setForm({ ...form, userinfoEndpoint: event.target.value })}
              placeholder="https://idp.example.com/userinfo"
            />
          </Field>
          <Field label="JWKS URI" optional>
            <input
              className="text-input"
              value={form.jwksUri}
              onChange={(event) => setForm({ ...form, jwksUri: event.target.value })}
              placeholder="https://idp.example.com/.well-known/jwks.json"
            />
          </Field>
          <Field label="Client ID">
            <input
              className="text-input"
              value={form.clientId}
              onChange={(event) => setForm({ ...form, clientId: event.target.value })}
              placeholder="kasitek-agents"
            />
          </Field>
          <Field label="Client secret" optional hint="Encrypted server-side; never returned after creation.">
            <input
              className="text-input"
              type="password"
              value={form.clientSecret}
              onChange={(event) => setForm({ ...form, clientSecret: event.target.value })}
              autoComplete="new-password"
              placeholder="Paste the client secret"
            />
          </Field>
          <Field label="Scopes" optional hint="Comma-separated; defaults to openid profile email.">
            <input
              className="text-input"
              value={form.scopes}
              onChange={(event) => setForm({ ...form, scopes: event.target.value })}
              placeholder="openid profile email"
            />
          </Field>
          <Field label="Group claim" optional hint="Claim name used for explicit group mappings.">
            <input
              className="text-input"
              value={form.groupClaim}
              onChange={(event) => setForm({ ...form, groupClaim: event.target.value })}
              placeholder="groups"
            />
          </Field>
        </div>
      </Modal>
    </section>
  );
}
