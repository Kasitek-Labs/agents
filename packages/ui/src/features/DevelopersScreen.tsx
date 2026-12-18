import { useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  Code2,
  Copy,
  Info,
  KeyRound,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Terminal,
  Trash2,
  Webhook,
} from "lucide-react";
import { useAgentsUi } from "../context.js";
import { apiV1, errorMessage } from "../api.js";
import type { ApiKeyFixture, DeliveryFixture } from "../types.js";
import { Badge, Button, Drawer, EmptyState, Field, Modal, cx } from "../primitives.js";

export type DeveloperTab = "quickstart" | "api-keys" | "webhooks" | "documentation";

const developerTabs: Array<{ id: DeveloperTab; label: string }> = [
  { id: "quickstart", label: "Quickstart" },
  { id: "api-keys", label: "API keys" },
  { id: "webhooks", label: "Webhooks" },
  { id: "documentation", label: "Documentation" },
];

const quickstartSnippet = `import { AgentServerClient } from "@kasitek/agents-client";

const client = new AgentServerClient({
  baseUrl: "https://agents.example.com",
  apiKey: process.env.KASITEK_API_KEY!,
});

// Create a draft-only agent with minimal fields. Projects are optional.
const agent = await client.createAgent("Renewal Specialist", {
  instructions: "Draft renewal outreach. Never send without approval.",
  model: { model: "openai/gpt-4.1-mini" },
  tools: [],
});

// Read the workspace detail; test and deploy explicitly from here or the console.
const detail = await client.getWorkspaceAgent(agent.id);
console.log(detail.agent.id, detail.agent.changeStatus, detail.agent.live);`;

const authSnippet = `curl https://agents.example.com/v1/agents \\
  -H "Authorization: Bearer $KASITEK_API_KEY"`;

const verifySnippet = `import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyWebhook(rawBody: Buffer, signature: string, secret: string) {
  // Verify the exact raw body before parsing JSON.
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const received = Buffer.from(signature, "hex");
  const computed = Buffer.from(expected, "hex");
  return received.length === computed.length && timingSafeEqual(received, computed);
}`;

function DeveloperTabs({ active }: { active: DeveloperTab }) {
  const { navigate } = useAgentsUi();
  return (
    <div className="tabs" role="tablist" aria-label="Developer sections">
      {developerTabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={active === tab.id}
          className={cx("tab", active === tab.id && "active")}
          onClick={() => navigate(`/developers/${tab.id}`)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

export function DevelopersScreen({ tab }: { tab: DeveloperTab }) {
  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Developers</h1>
          <p className="page-subtitle">
            Connect a product to KasiTek Agents with scoped keys, signed webhooks and the public SDK. No server modules
            or privileged credentials belong in your client.
          </p>
        </div>
      </div>
      <DeveloperTabs active={tab} />
      {tab === "quickstart" && <QuickstartView />}
      {tab === "api-keys" && <ApiKeysView />}
      {tab === "webhooks" && <WebhooksView />}
      {tab === "documentation" && <DocumentationView />}
    </>
  );
}

function CopyButton({
  value,
  label = "Copy",
  toastMessage = "Copied to clipboard.",
}: {
  value: string;
  label?: string;
  toastMessage?: string;
}) {
  const { pushToast } = useAgentsUi();
  return (
    <Button
      size="sm"
      variant="secondary"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          pushToast(toastMessage);
        } catch {
          pushToast("Clipboard is unavailable in this browser context.", "danger");
        }
      }}
    >
      <Copy size={13} /> {label}
    </Button>
  );
}

function SectionHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  return (
    <div className="row-between" style={{ alignItems: "flex-start", marginBottom: 14, flexWrap: "wrap" }}>
      <div>
        <h2 className="card-title">{title}</h2>
        <p className="card-subtitle">{description}</p>
      </div>
      {actions ? <div className="row wrap">{actions}</div> : null}
    </div>
  );
}

function QuickstartView() {
  const { navigate } = useAgentsUi();
  return (
    <div className="quickstart-layout">
      <div className="stack">
        <section className="card card-pad">
          <ol className="timeline" style={{ gap: 0 }}>
            <li className="timeline-item">
              <span className="timeline-marker completed">
                <span className="mono" style={{ fontSize: 11, fontWeight: 700 }}>1</span>
              </span>
              <div className="timeline-card">
                <h4>Create a scoped API key</h4>
                <p>
                  Scope the key to the project and permissions your integration needs. The secret is shown once and
                  stored only on your server.
                </p>
                <div className="row wrap" style={{ marginTop: 10 }}>
                  <Button size="sm" variant="primary" onClick={() => navigate("/developers/api-keys")}>
                    <KeyRound size={14} /> Open API keys
                  </Button>
                </div>
              </div>
            </li>
            <li className="timeline-item">
              <span className="timeline-marker completed">
                <span className="mono" style={{ fontSize: 11, fontWeight: 700 }}>2</span>
              </span>
              <div className="timeline-card">
                <h4>Install the TypeScript SDK</h4>
                <p>One package covers agents, sessions, runs and signed webhook helpers.</p>
                <div className="row" style={{ marginTop: 10, gap: 8, flexWrap: "wrap" }}>
                  <pre className="code-block" style={{ margin: 0, flex: "1 1 220px" }}>
                    npm install @kasitek/agents-client
                  </pre>
                  <CopyButton value="npm install @kasitek/agents-client" toastMessage="Install command copied." />
                </div>
              </div>
            </li>
            <li className="timeline-item">
              <span className="timeline-marker completed">
                <span className="mono" style={{ fontSize: 11, fontWeight: 700 }}>3</span>
              </span>
              <div className="timeline-card">
                <h4>Make your first request</h4>
                <p>
                  Keep the key in a server-side environment variable. Create a draft-only agent, then read its
                  workspace detail to confirm the connection.
                </p>
                <div style={{ marginTop: 10 }}>
                  <pre className="code-block" aria-label="TypeScript quickstart snippet">
                    {quickstartSnippet}
                  </pre>
                  <div className="row wrap" style={{ marginTop: 8 }}>
                    <CopyButton value={quickstartSnippet} label="Copy snippet" toastMessage="Quickstart snippet copied." />
                  </div>
                </div>
              </div>
            </li>
            <li className="timeline-item" style={{ paddingBottom: 0 }}>
              <span className="timeline-marker approval">
                <span className="mono" style={{ fontSize: 11, fontWeight: 700 }}>4</span>
              </span>
              <div className="timeline-card">
                <h4>Test, then deploy in the console</h4>
                <p>
                  Draft changes are isolated from Live. Test in the Playground and deploy explicitly when the draft is
                  ready.
                </p>
                <div className="row wrap" style={{ marginTop: 10 }}>
                  <Button size="sm" variant="secondary" onClick={() => navigate("/agents")}>
                    Open Agents <ChevronRight size={14} />
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => navigate("/developers/documentation")}>
                    Read documentation
                  </Button>
                </div>
              </div>
            </li>
          </ol>
        </section>
      </div>

      <div className="stack">
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Connection details</h2>
              <p className="card-subtitle">Public API base URL and authentication header.</p>
            </div>
            <Terminal size={17} color="var(--muted)" />
          </div>
          <div className="kv-list">
            <div className="kv-row">
              <span className="kv-key">Base URL</span>
              <span className="kv-val mono">https://agents.example.com/v1</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">Auth header</span>
              <span className="kv-val mono">Authorization: Bearer &lt;key&gt;</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">Format</span>
              <span className="kv-val">JSON · UTF-8</span>
            </div>
          </div>
          <div style={{ marginTop: 12 }}>
            <CopyButton value={authSnippet} label="Copy cURL" toastMessage="Authentication example copied." />
          </div>
        </section>

        <div className="callout callout-info">
          <ShieldCheck size={16} />
          <div>
            <strong>Keep keys server-side.</strong> Never embed workspace keys in a browser app or mobile bundle. Use
            short-lived sessions for user-facing chat.
          </div>
        </div>

        <div className="callout callout-info">
          <Info size={16} />
          <div>
            <strong>Draft/Live lifecycle.</strong> Unscoped <span className="mono">createAgent</span> returns a
            draft-only agent. Test with <span className="mono">testAgentDraft</span> and deploy explicitly with{" "}
            <span className="mono">deployWorkspaceAgent</span>.
          </div>
        </div>
      </div>
    </div>
  );
}

const apiKeyPermissions = [
  { id: "agents:read", label: "Read workspace inventory and agent details" },
  { id: "agents:author", label: "Create agents and edit drafts" },
  { id: "agents:test", label: "Run sandbox draft tests in Playground" },
  { id: "agents:deploy", label: "Deploy, roll back and pause Live versions" },
  { id: "agents:invoke", label: "Start sessions and invoke Live runs" },
  { id: "evaluations:run", label: "Run evaluations and read evidence" },
];

function defaultKeyPermissions(): Record<string, boolean> {
  return {
    "agents:read": true,
    "agents:author": true,
    "agents:test": false,
    "agents:deploy": false,
    "agents:invoke": false,
    "evaluations:run": false,
  };
}

function ApiKeysView() {
  const { apiKeys, projects, role, addApiKey, revokeApiKey, pushToast, runtimeMode, isAdmin, refresh } = useAgentsUi();
  const [createOpen, setCreateOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [projectChoice, setProjectChoice] = useState("all");
  const [permissions, setPermissions] = useState<Record<string, boolean>>(() => defaultKeyPermissions());
  const [labelError, setLabelError] = useState("");
  const [permissionError, setPermissionError] = useState("");
  const [createError, setCreateError] = useState("");
  const [creating, setCreating] = useState(false);
  const [createdSecret, setCreatedSecret] = useState<{ label: string; secret: string } | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyFixture | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [rotateTarget, setRotateTarget] = useState<ApiKeyFixture | null>(null);
  const [rotating, setRotating] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);
  const canManage = runtimeMode === "fixture" ? role !== "member" : isAdmin;

  const openCreate = () => {
    if (!canManage) {
      pushToast("Owner or admin access is required to create API keys.", "info");
      return;
    }
    setLabel("");
    setProjectChoice("all");
    setPermissions(defaultKeyPermissions());
    setLabelError("");
    setPermissionError("");
    setCreateError("");
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    if (creating) return;
    const selected = apiKeyPermissions.filter((permission) => permissions[permission.id]);
    if (!label.trim()) {
      setLabelError("Give this key a label so you can recognize it later.");
      return;
    }
    if (selected.length === 0) {
      setPermissionError("Choose at least one permission.");
      return;
    }
    setCreating(true);
    setCreateError("");
    try {
      const projectId =
        projectChoice === "all" ? null : projects.find((project) => project.name === projectChoice)?.id ?? null;
      const result = await addApiKey({
        label: label.trim(),
        grants: selected.map((permission) => permission.id),
        projectId,
      });
      setCreatedSecret({ label: result.key.label, secret: result.secret });
      setCreateOpen(false);
      pushToast("API key created. Copy the secret now — it will not be shown again.");
    } catch (error) {
      setCreateError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="stack">
      {createdSecret ? (
        <div className="secret-reveal" role="status">
          <div className="row-between" style={{ alignItems: "flex-start", flexWrap: "wrap" }}>
            <div>
              <strong>Copy your secret key now</strong>
              <div className="cell-sub">
                “{createdSecret.label}” · shown once. After you dismiss this panel, only the prefix is stored.
              </div>
            </div>
            <CopyButton value={createdSecret.secret} toastMessage="API key copied." />
          </div>
          <code>{createdSecret.secret}</code>
          <div className="row wrap">
            <Button size="sm" variant="secondary" onClick={() => setCreatedSecret(null)}>
              I&apos;ve stored this key
            </Button>
          </div>
        </div>
      ) : null}

      <section className="card card-pad">
        <SectionHeader
          title="API keys"
          description="Scoped server-to-server credentials. Secrets are revealed once at creation and can be revoked at any time."
          actions={
            <Button
              variant="primary"
              onClick={openCreate}
              disabled={!canManage}
              title={!canManage ? "Owner or admin access is required to create keys" : undefined}
            >
              <Plus size={15} /> Create API key
            </Button>
          }
        />
        {!canManage ? (
          <div className="callout callout-info" style={{ marginBottom: 14 }}>
            <ShieldCheck size={16} />
            <div>Your current role can view key metadata but cannot create or revoke keys.</div>
          </div>
        ) : null}
        {apiKeys.length === 0 ? (
          <EmptyState
            icon={<KeyRound size={20} />}
            title="No API keys yet"
            description="Create a scoped key for your backend or SDK integration. Start with read and write only on the projects you need."
            action={
              <Button variant="primary" onClick={openCreate} disabled={!canManage}>
                <Plus size={15} /> Create API key
              </Button>
            }
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Label</th>
                  <th className="hide-mobile">Prefix</th>
                  <th className="hide-mobile">Scope</th>
                  <th className="hide-mobile">Created</th>
                  <th className="hide-mobile">Last used</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {apiKeys.map((key) => (
                  <tr key={key.id}>
                    <td>
                      <div className="cell-title">{key.label}</div>
                    </td>
                    <td className="hide-mobile mono">{key.prefix}</td>
                    <td className="hide-mobile">{key.scope}</td>
                    <td className="hide-mobile">{key.created}</td>
                    <td className="hide-mobile">{key.lastUsed}</td>
                    <td style={{ textAlign: "right" }}>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!canManage}
                        onClick={() => {
                          setRotateError(null);
                          setRotateTarget(key);
                        }}
                      >
                        <RefreshCw size={14} /> Rotate
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!canManage}
                        onClick={() => setRevokeTarget(key)}
                      >
                        <Trash2 size={14} /> Revoke
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Modal
        open={createOpen}
        title="Create API key"
        description="Scope this key to the project and permissions your integration actually needs."
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setCreateOpen(false)} disabled={creating}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void submitCreate()} disabled={creating}>
              {creating ? "Creating…" : "Create key"}
            </Button>
          </>
        }
      >
        {createError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{createError}</div>
          </div>
        ) : null}
        <Field label="Label" error={labelError} hint="Use a name you will recognize, such as “Growth backend”.">
          <input
            className="text-input"
            value={label}
            onChange={(event) => {
              setLabel(event.target.value);
              if (labelError) setLabelError("");
            }}
            placeholder="e.g. Growth backend"
            autoFocus
          />
        </Field>
        <Field
          label="Project scope"
          hint="A project-bound key is restricted on the server; it cannot request another project."
        >
          <select
            className="select-input"
            style={{ width: "100%" }}
            value={projectChoice}
            onChange={(event) => setProjectChoice(event.target.value)}
          >
            <option value="all">All accessible projects</option>
            {projects.map((project) => (
              <option key={project.id} value={project.name}>
                {project.name} only
              </option>
            ))}
          </select>
        </Field>
        <div className="field" style={{ marginBottom: 6 }}>
          <span className="field-label">Permissions</span>
          <div className="muted-box" style={{ padding: "6px 12px" }}>
            {apiKeyPermissions.map((permission) => (
              <label key={permission.id} className="checkbox-row">
                <input
                  type="checkbox"
                  checked={Boolean(permissions[permission.id])}
                  onChange={(event) => {
                    setPermissions((current) => ({ ...current, [permission.id]: event.target.checked }));
                    if (permissionError) setPermissionError("");
                  }}
                />
                <span>
                  <span className="mono">{permission.id}</span>
                  <span className="cell-sub" style={{ display: "block" }}>{permission.label}</span>
                </span>
              </label>
            ))}
          </div>
          {permissionError ? <span className="field-error" role="alert">{permissionError}</span> : null}
        </div>
      </Modal>

      <Modal
        open={revokeTarget !== null}
        title={`Revoke “${revokeTarget?.label ?? ""}”?`}
        description="Requests using this key will fail immediately. This cannot be undone."
        onClose={() => setRevokeTarget(null)}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRevokeTarget(null)} disabled={revoking}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={revoking}
              onClick={() => {
                if (!revokeTarget || revoking) return;
                setRevoking(true);
                const target = revokeTarget;
                void revokeApiKey(target.id).then((result) => {
                  setRevoking(false);
                  if (result.ok) {
                    pushToast(`“${target.label}” revoked. Integrations using it will receive 401 responses.`);
                    setRevokeTarget(null);
                  } else {
                    pushToast(result.message, "danger");
                  }
                });
              }}
            >
              {revoking ? "Revoking…" : "Revoke key"}
            </Button>
          </>
        }
      >
        <div className="callout callout-danger">
          <AlertTriangle size={16} />
          <div>
            <strong>Immediate impact.</strong> Any backend, CI job or SDK client using{" "}
            <span className="mono">{revokeTarget?.prefix}</span> will lose access. Other keys are unaffected.
          </div>
        </div>
      </Modal>

      <Modal
        open={rotateTarget !== null}
        title={`Rotate “${rotateTarget?.label ?? ""}”?`}
        description="The server issues a replacement key with the same label, scope and project restrictions, then revokes the old key."
        onClose={() => {
          if (!rotating) setRotateTarget(null);
        }}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRotateTarget(null)} disabled={rotating}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={rotating || runtimeMode !== "live"}
              onClick={() => {
                if (!rotateTarget || rotating || runtimeMode !== "live") return;
                const target = rotateTarget;
                const keyHash = encodeURIComponent(target.hash ?? target.id);
                setRotating(true);
                setRotateError(null);
                void apiV1<{ key?: string; label?: string }>(
                  "POST",
                  `/v1/api-keys/${keyHash}/rotate`,
                  {},
                )
                  .then(async (response) => {
                    const secret = String(response.key ?? "");
                    if (!secret) throw new Error("The server did not return the replacement key.");
                    setCreatedSecret({ label: `${target.label} (rotated)`, secret });
                    setRotateTarget(null);
                    pushToast(`“${target.label}” rotated. Copy the replacement key now — the old key is revoked.`);
                    await refresh();
                  })
                  .catch((error) => setRotateError(errorMessage(error)))
                  .finally(() => setRotating(false));
              }}
            >
              <RefreshCw size={14} /> {rotating ? "Rotating…" : "Rotate key"}
            </Button>
          </>
        }
      >
        {rotateError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{rotateError}</div>
          </div>
        ) : null}
        <div className="callout callout-warning">
          <AlertTriangle size={16} />
          <div>
            <strong>Immediate cutover.</strong> Integrations using <span className="mono">{rotateTarget?.prefix}</span>{" "}
            must switch to the new key immediately; the old key stops working.
          </div>
        </div>
      </Modal>
    </div>
  );
}

function WebhooksView() {
  const {
    webhooks,
    deliveries,
    webhookEventTypes,
    role,
    session,
    runtimeMode,
    isAdmin,
    addWebhook,
    toggleWebhookStatus,
    replayDelivery,
    pushToast,
    refresh,
  } = useAgentsUi();
  const eventLabels: Record<string, string> = {
    "run.completed": "Run completed",
    "run.failed": "Run failed",
    "approval.requested": "Approval requested",
    "approval.resolved": "Approval resolved",
    "workflow.run.completed": "Workflow run completed",
    "workflow.run.failed": "Workflow run failed",
    "workflow.run.cancelled": "Workflow run cancelled",
    "workflow.approval.decided": "Workflow approval decided",
    "workflow.approval.invalidated": "Workflow approval invalidated",
    "tool_effect.resolved": "Tool effect resolved",
    "webhook.test": "Webhook test event",
  };
  const eventOptions = webhookEventTypes.map((id) => ({ id, label: eventLabels[id] ?? id }));
  const [section, setSection] = useState<"endpoints" | "deliveries">("endpoints");
  const [addOpen, setAddOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [description, setDescription] = useState("");
  const [events, setEvents] = useState<Record<string, boolean>>({});
  const [urlError, setUrlError] = useState("");
  const [eventError, setEventError] = useState("");
  const [addError, setAddError] = useState("");
  const [addBusy, setAddBusy] = useState(false);
  const [createdWebhook, setCreatedWebhook] = useState<{ name: string; secret: string } | null>(null);
  const [selectedDeliveryId, setSelectedDeliveryId] = useState<string | null>(null);
  const [replayTarget, setReplayTarget] = useState<DeliveryFixture | null>(null);
  const [replayBusy, setReplayBusy] = useState(false);
  const [replayError, setReplayError] = useState<string | null>(null);
  const [dispatchNow, setDispatchNow] = useState("");
  const [dispatchBusy, setDispatchBusy] = useState(false);
  const [dispatchStatus, setDispatchStatus] = useState<string | null>(null);
  const canManage = runtimeMode === "fixture" ? role !== "member" : isAdmin || Boolean(session?.grants.includes("webhooks:manage"));

  const endpointName = (endpointId: string) =>
    webhooks.find((endpoint) => endpoint.id === endpointId)?.name ?? "Unknown endpoint";

  const selectedDelivery = selectedDeliveryId
    ? deliveries.find((delivery) => delivery.id === selectedDeliveryId) ?? null
    : null;

  const openAdd = () => {
    if (!canManage) {
      pushToast("Owner or webhook manage access is required to add endpoints.", "info");
      return;
    }
    setUrl("");
    setDescription("");
    const defaultEvent =
      eventOptions.find((event) => event.id === "workflow.run.failed")?.id ??
      eventOptions.find((event) => event.id === "run.failed")?.id ??
      eventOptions[0]?.id;
    setEvents(defaultEvent ? { [defaultEvent]: true } : {});
    setUrlError("");
    setEventError("");
    setAddError("");
    setAddOpen(true);
  };

  const submitAdd = async () => {
    if (addBusy) return;
    const trimmed = url.trim();
    let parsed: URL | null;
    try {
      parsed = new URL(trimmed);
    } catch {
      parsed = null;
    }
    if (!parsed || !["http:", "https:"].includes(parsed.protocol)) {
      setUrlError("Enter a complete http(s) URL, for example https://hooks.example.com/agents.");
      return;
    }
    const chosen = eventOptions.filter((event) => events[event.id]);
    if (chosen.length === 0) {
      setEventError("Choose at least one event to deliver.");
      return;
    }
    const name = description.trim() || parsed.hostname || "Webhook endpoint";
    setAddBusy(true);
    setAddError("");
    try {
      const result = await addWebhook({
        name,
        url: trimmed,
        events: chosen.map((event) => event.id),
      });
      setCreatedWebhook({ name: result.endpoint.name, secret: result.signingSecret });
      setAddOpen(false);
      setSection("endpoints");
      pushToast(`Endpoint “${result.endpoint.name}” added. Copy its signing secret now.`);
    } catch (error) {
      setAddError(errorMessage(error));
    } finally {
      setAddBusy(false);
    }
  };

  return (
    <div className="stack">
      {createdWebhook ? (
        <div className="secret-reveal" role="status">
          <div className="row-between" style={{ alignItems: "flex-start", flexWrap: "wrap" }}>
            <div>
              <strong>Signing secret for “{createdWebhook.name}”</strong>
              <div className="cell-sub">
                Shown once. Use it to verify the <span className="mono">x-kasitek-signature</span> header against the
                raw request body.
              </div>
            </div>
            <CopyButton value={createdWebhook.secret} toastMessage="Signing secret copied." />
          </div>
          <code>{createdWebhook.secret}</code>
          <div className="row wrap">
            <Button size="sm" variant="secondary" onClick={() => setCreatedWebhook(null)}>
              I&apos;ve stored the signing secret
            </Button>
          </div>
        </div>
      ) : null}

      <section className="card card-pad">
        <SectionHeader
          title="Webhooks"
          description="Deliver signed events to your service. Endpoints and delivery logs are separate from endpoint creation so day-to-day diagnosis stays simple."
          actions={
            <>
              <div className="segmented" role="tablist" aria-label="Webhook views">
                <button
                  type="button"
                  role="tab"
                  aria-selected={section === "endpoints"}
                  className={section === "endpoints" ? "active" : ""}
                  onClick={() => setSection("endpoints")}
                >
                  Endpoints <span className="faint">{webhooks.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={section === "deliveries"}
                  className={section === "deliveries" ? "active" : ""}
                  onClick={() => setSection("deliveries")}
                >
                  Delivery logs <span className="faint">{deliveries.length}</span>
                </button>
              </div>
              <Button
                variant="primary"
                onClick={openAdd}
                disabled={!canManage}
                title={!canManage ? "Owner or webhook manage access is required" : undefined}
              >
                <Plus size={15} /> Add endpoint
              </Button>
            </>
          }
        />

        {runtimeMode === "live" ? (
          <section className="muted-box" style={{ marginBottom: 16 }}>
            <div className="row-between wrap" style={{ alignItems: "flex-start", marginBottom: 10 }}>
              <div>
                <div className="cell-title">Delivery diagnostics</div>
                <div className="cell-sub">
                  Process due retries now with an optional controlled clock. Replays resend stored notification events
                  only; no agent tools run.
                </div>
              </div>
              <Badge tone={canManage ? "info" : "neutral"}>{canManage ? "Webhook manager" : "Read only"}</Badge>
            </div>
            {dispatchStatus ? (
              <div className="callout callout-info" role="status" style={{ marginBottom: 10 }}>
                <Info size={16} />
                <div>{dispatchStatus}</div>
              </div>
            ) : null}
            <div className="section-grid">
              <Field
                label="Controlled clock (ISO 8601)"
                optional
                hint="Leave blank to use the server's current time. Applies to test deliveries, dispatches and replays on this page."
              >
                <input
                  className="text-input"
                  value={dispatchNow}
                  onChange={(event) => setDispatchNow(event.target.value)}
                  placeholder="e.g. 2026-12-18T00:00:00Z"
                  disabled={dispatchBusy}
                />
              </Field>
              <div className="field">
                <span className="field-label">Actions</span>
                <div className="row wrap" style={{ paddingTop: 4 }}>
                  <Button
                    variant="secondary"
                    disabled={!canManage || dispatchBusy}
                    onClick={() => {
                      setDispatchBusy(true);
                      setDispatchStatus(null);
                      void apiV1<{ now?: string; processed?: unknown[]; failed?: unknown[] }>(
                        "POST",
                        "/v1/webhook-deliveries/dispatch",
                        { ...(dispatchNow.trim() ? { now: dispatchNow.trim() } : {}) },
                      )
                        .then(async (result) => {
                          const summary = `Dispatched ${result.processed?.length ?? 0} due delivery attempt(s) at ${result.now ?? "server time"}.`;
                          setDispatchStatus(summary);
                          await refresh();
                          pushToast(summary);
                        })
                        .catch((error) => {
                          setDispatchStatus(null);
                          pushToast(errorMessage(error), "danger");
                        })
                        .finally(() => setDispatchBusy(false));
                    }}
                  >
                    <RefreshCw size={13} /> {dispatchBusy ? "Dispatching…" : "Dispatch due deliveries"}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={dispatchBusy}
                    onClick={() => {
                      setDispatchNow("");
                      setDispatchStatus(null);
                    }}
                  >
                    Clear clock
                  </Button>
                </div>
                <span className="field-hint">
                  Uses the bounded outbox retry budget. Controlled clocks must be valid ISO timestamps.
                </span>
              </div>
            </div>
          </section>
        ) : null}

        {section === "endpoints" ? (
          webhooks.length === 0 ? (
            <EmptyState
              icon={<Webhook size={20} />}
              title="No webhook endpoints"
              description="Register an HTTPS endpoint to receive signed events for runs, failures and approval requests. Retries and timeouts use server defaults."
              action={
                <Button variant="primary" onClick={openAdd} disabled={!canManage}>
                  <Plus size={15} /> Add endpoint
                </Button>
              }
              secondaryAction={
                <Button variant="ghost" onClick={() => setSection("deliveries")}>
                  View delivery logs
                </Button>
              }
            />
          ) : (
            <div className="stack">
              {webhooks.map((endpoint) => (
                <div key={endpoint.id} className="muted-box stack" style={{ gap: 10 }}>
                  <div className="row-between" style={{ alignItems: "flex-start", flexWrap: "wrap" }}>
                    <div style={{ minWidth: 0 }}>
                      <div className="row wrap" style={{ gap: 8 }}>
                        <span className="cell-title">{endpoint.name}</span>
                        <Badge tone={endpoint.status === "active" ? "success" : "warning"}>
                          {endpoint.status === "active" ? "Active" : "Paused"}
                        </Badge>
                      </div>
                      <div className="mono" style={{ marginTop: 4, color: "var(--muted)", wordBreak: "break-all" }}>
                        {endpoint.url}
                      </div>
                    </div>
                    <div className="row wrap">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!canManage}
                        onClick={() => {
                          if (runtimeMode === "live") {
                            void apiV1<{ signingSecret?: string; signingKeyId?: string }>(
                              "POST",
                              `/v1/webhook-endpoints/${encodeURIComponent(endpoint.id)}/rotate-key`,
                              {},
                            )
                              .then(async (result) => {
                                if (result.signingSecret) {
                                  setCreatedWebhook({ name: endpoint.name, secret: result.signingSecret });
                                }
                                await refresh();
                                pushToast(`Signing key rotated for ${endpoint.name}. Copy the new secret now.`);
                              })
                              .catch((cause) => pushToast(errorMessage(cause), "danger"));
                          } else {
                            setCreatedWebhook({
                              name: endpoint.name,
                              secret: `whsec_${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 20)}`,
                            });
                            pushToast(`Signing key rotated for ${endpoint.name}. Copy the new secret now.`);
                          }
                        }}
                      >
                        <RefreshCw size={13} /> Rotate signing key
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!canManage}
                        onClick={() => {
                          const wasActive = endpoint.status === "active";
                          void toggleWebhookStatus(endpoint.id).then((result) => {
                            if (result.ok) {
                              pushToast(
                                wasActive
                                  ? `${endpoint.name} paused. New events will not be delivered.`
                                  : `${endpoint.name} resumed. Queued events will deliver on the next pass.`,
                              );
                            } else {
                              pushToast(result.message, "danger");
                            }
                          });
                        }}
                      >
                        {endpoint.status === "active" ? <Pause size={13} /> : <Play size={13} />}
                        {endpoint.status === "active" ? "Pause" : "Resume"}
                      </Button>
                    </div>
                  </div>
                  <div className="row wrap" style={{ gap: 6 }}>
                    {endpoint.events.map((event) => (
                      <Badge key={event} tone="neutral">
                        <span className="mono">{event}</span>
                      </Badge>
                    ))}
                  </div>
                  <div className="row-between wrap" style={{ fontSize: 12, color: "var(--muted)" }}>
                    <span>
                      Signing secret <span className="mono">{endpoint.signingKey}</span> · Created {endpoint.createdAt}
                    </span>
                    <span>Retries and timeouts use server defaults</span>
                  </div>
                  <details>
                    <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--muted)" }}>
                      Endpoint diagnostics
                    </summary>
                    <div className="row wrap" style={{ marginTop: 8 }}>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!canManage}
                        onClick={() => {
                          if (runtimeMode === "live") {
                            void apiV1<{ delivery?: { status?: string } }>(
                              "POST",
                              `/v1/webhook-endpoints/${encodeURIComponent(endpoint.id)}/test`,
                              { ...(dispatchNow.trim() ? { now: dispatchNow.trim() } : {}) },
                            )
                              .then(async (result) => {
                                await refresh();
                                pushToast(
                                  `Test delivery ${result.delivery?.status ?? "queued"} for ${endpoint.name}. Delivery appears in logs.`,
                                );
                              })
                              .catch((cause) => pushToast(errorMessage(cause), "danger"));
                          } else {
                            pushToast(`Test event queued for ${endpoint.name}. Delivery appears in logs.`);
                          }
                        }}
                      >
                        <RefreshCw size={13} /> Send test event
                      </Button>
                      <span className="field-hint" style={{ alignSelf: "center" }}>
                        Test event uses the signed delivery path; no business tools run.
                      </span>
                    </div>
                  </details>
                </div>
              ))}
              <div className="callout callout-info">
                <Info size={16} />
                <div>
                  Verify deliveries with HMAC-SHA256 over the exact request body using{" "}
                  <span className="mono">x-kasitek-signature</span>. During key rotation,{" "}
                  <span className="mono">x-kasitek-signature-previous</span> verifies the grace window.
                </div>
              </div>
            </div>
          )
        ) : deliveries.length === 0 ? (
          <EmptyState
            icon={<Webhook size={20} />}
            title="No deliveries yet"
            description="Once an endpoint is active, delivery attempts appear here with attempt counts, failure details and authorized replay."
            action={
              <Button variant="secondary" onClick={() => setSection("endpoints")}>
                View endpoints
              </Button>
            }
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Event</th>
                  <th className="hide-mobile">Endpoint</th>
                  <th>Status</th>
                  <th className="hide-mobile">Attempts</th>
                  <th className="hide-mobile">Time</th>
                  <th className="hide-mobile" aria-label="Inspect" />
                </tr>
              </thead>
              <tbody>
                {deliveries.map((delivery) => (
                  <tr key={delivery.id} className="clickable" onClick={() => setSelectedDeliveryId(delivery.id)}>
                    <td>
                      <div className="cell-title mono">{delivery.event}</div>
                      <div className="cell-sub mono">{delivery.id}</div>
                    </td>
                    <td className="hide-mobile">{endpointName(delivery.endpointId)}</td>
                    <td>
                      <Badge
                        tone={
                          delivery.status === "failed"
                            ? "danger"
                            : delivery.status === "replayed"
                              ? "info"
                              : "success"
                        }
                      >
                        {delivery.status === "failed"
                          ? "Failed"
                          : delivery.status === "replayed"
                            ? "Replayed"
                            : "Delivered"}
                      </Badge>
                    </td>
                    <td className="hide-mobile">{delivery.attempts}</td>
                    <td className="hide-mobile">{delivery.at}</td>
                    <td className="hide-mobile" style={{ textAlign: "right" }}>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={(event) => {
                          event.stopPropagation();
                          setSelectedDeliveryId(delivery.id);
                        }}
                      >
                        Inspect <ChevronRight size={14} />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Modal
        open={addOpen}
        title="Add webhook endpoint"
        description="Ask only for what is needed. Retries, timeouts and signing use server defaults."
        onClose={() => setAddOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setAddOpen(false)} disabled={addBusy}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void submitAdd()} disabled={addBusy}>
              {addBusy ? "Adding…" : "Add endpoint"}
            </Button>
          </>
        }
      >
        {addError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{addError}</div>
          </div>
        ) : null}
        <Field
          label="Endpoint URL"
          error={urlError}
          hint="HTTPS endpoint that receives JSON events. Private or localhost destinations require server allow-listing."
        >
          <input
            className="text-input"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              if (urlError) setUrlError("");
            }}
            placeholder="https://hooks.example.com/agents"
            autoFocus
          />
        </Field>
        <Field
          label="Description"
          optional
          hint="Used as the endpoint name. If left blank, a name is derived from the URL hostname."
        >
          <input
            className="text-input"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="Growth production events"
          />
        </Field>
        <div className="field" style={{ marginBottom: 6 }}>
          <span className="field-label">Events</span>
          <div className="muted-box" style={{ padding: "6px 12px" }}>
            {eventOptions.map((event) => (
              <label key={event.id} className="checkbox-row">
                <input
                  type="checkbox"
                  checked={Boolean(events[event.id])}
                  onChange={(changeEvent) => {
                    setEvents((current) => ({ ...current, [event.id]: changeEvent.target.checked }));
                    if (eventError) setEventError("");
                  }}
                />
                <span>
                  <span className="mono">{event.id}</span>
                  <span className="cell-sub" style={{ display: "block" }}>{event.label}</span>
                </span>
              </label>
            ))}
          </div>
          {eventError ? <span className="field-error" role="alert">{eventError}</span> : null}
        </div>
      </Modal>

      <Drawer
        open={selectedDelivery !== null}
        title="Delivery detail"
        width="wide"
        onClose={() => setSelectedDeliveryId(null)}
      >
        {selectedDelivery ? (
          <div className="stack">
            <div className="row wrap" style={{ gap: 8 }}>
              <Badge
                tone={
                  selectedDelivery.status === "failed"
                    ? "danger"
                    : selectedDelivery.status === "replayed"
                      ? "info"
                      : "success"
                }
              >
                {selectedDelivery.status === "failed"
                  ? "Failed"
                  : selectedDelivery.status === "replayed"
                    ? "Replayed"
                    : "Delivered"}
              </Badge>
              <span className="mono">{selectedDelivery.id}</span>
              <span className="muted">· {selectedDelivery.event}</span>
            </div>

            <div className="kv-list">
              <div className="kv-row">
                <span className="kv-key">Endpoint</span>
                <span className="kv-val">{endpointName(selectedDelivery.endpointId)}</span>
              </div>
              <div className="kv-row">
                <span className="kv-key">Attempts</span>
                <span className="kv-val">{selectedDelivery.attempts}</span>
              </div>
              <div className="kv-row">
                <span className="kv-key">Last attempt</span>
                <span className="kv-val">{selectedDelivery.at}</span>
              </div>
            </div>

            <div className={selectedDelivery.status === "failed" ? "callout callout-danger" : "callout callout-success"}>
              {selectedDelivery.status === "failed" ? <AlertTriangle size={16} /> : <CheckCircle2 size={16} />}
              <div>{selectedDelivery.detail}</div>
            </div>

            <div>
              <div className="field-label" style={{ marginBottom: 6 }}>Stored delivery preview (redacted)</div>
              <pre className="code-block">{`POST ${endpointName(selectedDelivery.endpointId)} (${webhooks.find((item) => item.id === selectedDelivery.endpointId)?.url ?? "endpoint URL"})
x-kasitek-signature: <computed over raw body>
x-kasitek-signature-key: ${webhooks.find((item) => item.id === selectedDelivery.endpointId)?.activeKeyId ?? "active signing key"}
content-type: application/json

${JSON.stringify(
  {
    id: selectedDelivery.eventId ?? selectedDelivery.id,
    type: selectedDelivery.eventType ?? selectedDelivery.event.split(" · ")[0],
    payload: selectedDelivery.eventPayload ?? { deliveryId: selectedDelivery.id, redacted: true },
  },
  null,
  2,
)}`}</pre>
            </div>

            {selectedDelivery.status === "failed" ? (
              <div className="callout callout-warning">
                <Info size={16} />
                <div>
                  Replay sends the same signed event with the same event ID, so receivers can deduplicate. It does not
                  re-run the agent or any business tool.
                </div>
              </div>
            ) : (
              <div className="callout callout-info">
                <Info size={16} />
                <div>
                  {selectedDelivery.status === "replayed"
                    ? "This delivery has been replayed. The attempt history and audit entry remain attached."
                    : "Delivered events stay read-only unless a receiver confirms it never processed the event."}
                </div>
              </div>
            )}

            <div className="row wrap">
              {selectedDelivery.status === "failed" ? (
                <Button
                  variant="primary"
                  onClick={() => {
                    setReplayError(null);
                    setReplayTarget(selectedDelivery);
                  }}
                  disabled={!canManage}
                  title={!canManage ? "Owner or webhook manage access is required to replay" : undefined}
                >
                  <RefreshCw size={14} /> Replay delivery
                </Button>
              ) : null}
              <Button variant="secondary" onClick={() => setSelectedDeliveryId(null)}>
                Close
              </Button>
            </div>
          </div>
        ) : null}
      </Drawer>

      <Modal
        open={replayTarget !== null}
        title={`Replay ${replayTarget?.id ?? ""}?`}
        description="Confirm the receiver can handle a duplicate before sending the same event again."
        onClose={() => setReplayTarget(null)}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setReplayTarget(null)} disabled={replayBusy}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={replayBusy}
              onClick={() => {
                if (!replayTarget || replayBusy) return;
                const target = replayTarget;
                setReplayBusy(true);
                setReplayError(null);
                void replayDelivery(target.id, { ...(dispatchNow.trim() ? { now: dispatchNow.trim() } : {}) }).then((result) => {
                  setReplayBusy(false);
                  if (result.ok) {
                    pushToast(
                      `${target.id} queued for replay to ${endpointName(target.endpointId)}. Audit entry recorded.`,
                    );
                    setReplayTarget(null);
                  } else {
                    setReplayError(result.message);
                  }
                });
              }}
            >
              <RefreshCw size={14} /> {replayBusy ? "Replaying…" : "Replay delivery"}
            </Button>
          </>
        }
      >
        {replayError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{replayError}</div>
          </div>
        ) : null}
        <div className="callout callout-warning" style={{ marginBottom: 12 }}>
          <AlertTriangle size={16} />
          <div>
            <strong>Possible duplicate effect.</strong> The receiver may have already processed this event. It keeps the
            same event ID so idempotent receivers can ignore the repeat.
          </div>
        </div>
        <div className="muted-box">
          <div className="field-label" style={{ marginBottom: 5 }}>Audit evidence</div>
          <p style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
            Manual replay is recorded with your account, endpoint, delivery and timestamp. Agent tools and Live
            versions are not invoked.
          </p>
        </div>
      </Modal>
    </div>
  );
}

function DocumentationView() {
  const { navigate } = useAgentsUi();
  return (
    <div className="stack">
      <div className="callout callout-info">
        <Info size={16} />
        <div>
          This is the concise in-console guide for the public API. Every management action is available through the
          SDK; the console adds no hidden authority.
        </div>
      </div>

      <div className="section-grid">
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Authentication</h2>
              <p className="card-subtitle">Scoped API keys for server-to-server calls.</p>
            </div>
            <Code2 size={17} color="var(--muted)" />
          </div>
          <pre className="code-block" style={{ marginTop: 0 }}>{authSnippet}</pre>
          <p style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 10 }}>
            Send keys only from a backend. A key can do only what its scopes and the account’s workspace access allow.
          </p>
          <div style={{ marginTop: 10 }}>
            <Button size="sm" variant="secondary" onClick={() => navigate("/developers/api-keys")}>
              <KeyRound size={14} /> Manage API keys
            </Button>
          </div>
        </section>

        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Agents and lifecycle</h2>
              <p className="card-subtitle">Draft and Live belong to each agent.</p>
            </div>
            <Rocket size={17} color="var(--muted)" />
          </div>
          <ul className="diff-list">
            <li className="changed">Edits autosave to the agent’s Draft and never change Live.</li>
            <li className="added">Deployment is explicit per agent and records the version and evidence.</li>
            <li className="warning">Rollback changes only that agent’s Live target; existing conversations stay pinned.</li>
            <li>Projects are optional filters over one workspace inventory.</li>
          </ul>
          <div className="row wrap" style={{ marginTop: 12 }}>
            <Button size="sm" variant="secondary" onClick={() => navigate("/agents")}>
              Open Agents
            </Button>
            <Button size="sm" variant="ghost" onClick={() => navigate("/developers/quickstart")}>
              Quickstart
            </Button>
          </div>
        </section>

        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Webhooks and signatures</h2>
              <p className="card-subtitle">HMAC-SHA256 over the exact raw request body.</p>
            </div>
            <Webhook size={17} color="var(--muted)" />
          </div>
          <pre className="code-block" style={{ marginTop: 0 }}>{verifySnippet}</pre>
          <p style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 10 }}>
            Verify before parsing JSON. Compare <span className="mono">x-kasitek-signature</span> using a
            constant-time check. During key rotation, accept <span className="mono">x-kasitek-signature-previous</span>{" "}
            until the grace window ends.
          </p>
          <div style={{ marginTop: 10 }}>
            <Button size="sm" variant="secondary" onClick={() => navigate("/developers/webhooks")}>
              Open webhooks
            </Button>
          </div>
        </section>

        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Errors and redaction</h2>
              <p className="card-subtitle">Actionable errors without leaking secrets.</p>
            </div>
            <ShieldCheck size={17} color="var(--muted)" />
          </div>
          <ul className="permission-list">
            <li>
              <CheckCircle2 size={14} />
              <span>Error responses return a stable code and a message that names the next step.</span>
            </li>
            <li>
              <CheckCircle2 size={14} />
              <span>Tool arguments, recipient addresses and raw payloads stay redacted in console traces.</span>
            </li>
            <li>
              <CheckCircle2 size={14} />
              <span>Replay and manual recovery are audited and never invoke business tools.</span>
            </li>
            <li>
              <CheckCircle2 size={14} />
              <span>Mutating calls accept an idempotency key where supported to avoid duplicate work.</span>
            </li>
          </ul>
          <div style={{ marginTop: 12 }}>
            <Button size="sm" variant="ghost" onClick={() => navigate("/activity")}>
              <ArrowLeft size={14} /> See Activity examples
            </Button>
          </div>
        </section>
      </div>
    </div>
  );
}
