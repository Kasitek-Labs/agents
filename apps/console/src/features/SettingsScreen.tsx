import { useState, type FormEvent } from "react";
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
import { useConsole } from "../app/store";
import { Badge, Button, Field, Modal, PasswordField, cx } from "../components/ui";

export type SettingsTab = "account" | "team" | "providers" | "governance" | "system";

const settingsTabs: Array<{ id: SettingsTab; label: string }> = [
  { id: "account", label: "Account & security" },
  { id: "team", label: "Team" },
  { id: "providers", label: "Providers" },
  { id: "governance", label: "Governance" },
  { id: "system", label: "System" },
];

export function SettingsScreen({ tab }: { tab: SettingsTab }) {
  const { navigate } = useConsole();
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
  const { role, pushToast, navigate } = useConsole();
  const [sessionMode, setSessionMode] = useState<"password" | "api-key">("password");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [formKey, setFormKey] = useState(0);
  const [passwordState, setPasswordState] = useState<PasswordState>({ kind: "idle" });
  const [sessions, setSessions] = useState<SessionFixture[]>([
    { id: "session_current", label: "Chrome on Linux", detail: "This device · signed in now", current: true },
    { id: "session_tablet", label: "Safari on iPad", detail: "Last active yesterday", current: false },
  ]);

  const submitPassword = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const validation = validatePasswordChange({ currentPassword, newPassword, confirmPassword });
    if (validation) {
      setPasswordState({ kind: "error", message: validation });
      return;
    }
    setPasswordState({ kind: "saving" });
    window.setTimeout(() => {
      const otherSessions = sessions.filter((session) => !session.current).length;
      const revocation =
        otherSessions === 0
          ? "No other sessions were open; 1 login key was signed out."
          : `${otherSessions} other session${otherSessions === 1 ? "" : "s"} and 1 login key were signed out.`;
      setPasswordState({ kind: "success", message: `Password changed. ${revocation}` });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setFormKey((current) => current + 1);
      setSessions((current) => current.filter((session) => session.current));
      pushToast("Password changed. Other sessions were signed out.");
    }, 650);
  };

  return (
    <>
      <section className="card card-pad">
        <div className="row-between wrap" style={{ alignItems: "flex-start" }}>
          <div className="row" style={{ alignItems: "flex-start", gap: 12 }}>
            <span className="workspace-avatar" style={{ width: 38, height: 38, fontSize: 14 }} aria-hidden="true">
              MP
            </span>
            <div>
              <div className="card-title">Mina Patel</div>
              <div className="cell-sub">mina@kasitek.example · KasiTek Labs</div>
            </div>
          </div>
          <Badge tone={role === "owner" ? "accent" : "neutral"}>
            {role === "owner" ? "Owner" : "Member · view only"}
          </Badge>
        </div>
        <div className="row wrap" style={{ marginTop: 16 }}>
          <span className="field-label">Preview session</span>
          <div className="segmented" role="group" aria-label="Preview session type">
            <button
              type="button"
              className={cx(sessionMode === "password" && "active")}
              aria-pressed={sessionMode === "password"}
              onClick={() => setSessionMode("password")}
            >
              Password session
            </button>
            <button
              type="button"
              className={cx(sessionMode === "api-key" && "active")}
              aria-pressed={sessionMode === "api-key"}
              onClick={() => setSessionMode("api-key")}
            >
              API-key-only session
            </button>
          </div>
        </div>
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
            integration, open Developers → API keys.
          </p>
          <div className="row wrap">
            <Button variant="secondary" onClick={() => navigate("/developers/api-keys")}>
              <KeyRound size={14} /> Open API keys
            </Button>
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
              <span className="field-hint">
                No password reset link is shown here; operators recover accounts with the local reset command.
              </span>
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
        <div className="stack" style={{ gap: 8 }}>
          {sessions.map((session) => (
            <div key={session.id} className="muted-box row-between" style={{ flexWrap: "wrap" }}>
              <div>
                <div className="row wrap" style={{ gap: 7 }}>
                  <span className="cell-title">{session.label}</span>
                  {session.current ? <Badge tone="success">Current session</Badge> : null}
                </div>
                <div className="cell-sub">{session.detail}</div>
              </div>
              {session.current ? (
                <span className="faint" style={{ fontSize: 12 }}>Active now</span>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setSessions((current) => current.filter((item) => item.id !== session.id));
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
      </section>
    </>
  );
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
  const { members, role, pushToast } = useConsole();
  const [rows, setRows] = useState<TeamRow[]>(() =>
    members.map((member) => ({
      id: member.id,
      name: member.name,
      email: member.email,
      role: member.role,
      lastActive: member.lastActive,
    })),
  );
  const [inviteOpen, setInviteOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("Builder");
  const [emailError, setEmailError] = useState("");
  const canManage = role !== "member";

  const submitInvite = () => {
    const trimmed = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setEmailError("Enter a valid email address.");
      return;
    }
    if (rows.some((row) => row.email.toLowerCase() === trimmed)) {
      setEmailError("That email is already a member or has a pending invitation.");
      return;
    }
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
              {rows.map((row) => (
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
            <li className="added">Owners manage workspace access, providers, governance, keys and connections.</li>
            <li className="changed">Admins and builders can create and edit agents, connections and developer resources.</li>
            <li className="warning">Members can inspect the workspace and use approved test paths without changing settings.</li>
          </ul>
        </div>
      </section>

      <Modal
        open={inviteOpen}
        title="Invite a teammate"
        description="They receive an email invitation. Access starts only after they accept and sign in."
        onClose={() => setInviteOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setInviteOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={submitInvite}>
              Send invitation
            </Button>
          </>
        }
      >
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
        <Field label="Role" hint="Roles can be changed later by an owner.">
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

function ProvidersPanel() {
  const { role, pushToast } = useConsole();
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
  const [dialogOpen, setDialogOpen] = useState(false);
  const [providerId, setProviderId] = useState("openrouter");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [keyError, setKeyError] = useState("");
  const canManage = role !== "member";

  const openProvider = (id: string) => {
    if (!canManage) {
      pushToast("Only owners can add or replace provider keys.", "info");
      return;
    }
    setProviderId(id);
    setApiKey("");
    setBaseUrl("");
    setKeyError("");
    setDialogOpen(true);
  };

  const submitProvider = () => {
    const trimmed = apiKey.trim();
    if (trimmed.length < 8) {
      setKeyError("Paste the provider API key (at least 8 characters).");
      return;
    }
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
    pushToast(`${selected?.name ?? "Provider"} saved. Model pickers now include its models.`);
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
        <div className="section-grid">
          {providers.map((provider) => (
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
                    <span className="kv-val mono">{provider.keyHint}</span>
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

      <Modal
        open={dialogOpen}
        title={
          providers.find((provider) => provider.id === providerId)?.connected
            ? "Replace provider key"
            : "Connect provider"
        }
        description="The key is stored encrypted on the server and never returned to the browser."
        onClose={() => setDialogOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDialogOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={submitProvider}>
              Save provider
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
            {providers.map((provider) => (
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
          hint="Shown only while you paste. After saving, only the last four characters appear."
        />
        <Field label="Base URL" optional hint="Only needed for a self-hosted or compatible provider endpoint.">
          <input
            className="text-input"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder="https://api.openai.com/v1"
          />
        </Field>
      </Modal>
    </>
  );
}

function GovernancePanel() {
  const { role, pushToast, navigate } = useConsole();
  const [policies, setPolicies] = useState({
    requireApproval: true,
    redactToolArguments: true,
    restrictReplay: true,
    allowMemberUsage: false,
  });
  const canManage = role !== "member";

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

  return (
    <>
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
  const { role, navigate, fixtureMode } = useConsole();
  const canView = role !== "member";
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
          <Button variant="ghost" onClick={() => navigate("/activity/run_8492")}>
            Inspect fixture failed run
          </Button>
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
          Account recovery for operators is a local server command. The console never shows a nonfunctional
          forgot-password link.
        </div>
      </div>
    </>
  );
}
