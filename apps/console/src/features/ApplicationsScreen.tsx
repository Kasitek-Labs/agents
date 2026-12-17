import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  KeyRound,
  Plug,
  Plus,
  ShieldCheck,
} from "lucide-react";
import { useConsole } from "../app/store";
import { apiV1, errorMessage } from "../app/api";
import type { ApplicationFixture } from "../data/fixtures";
import { Badge, Button, EmptyState, Field, Modal, PasswordField, cx } from "../components/ui";

interface CatalogApplication {
  id: string;
  name: string;
  description: string;
  auth: string;
  kind: ApplicationFixture["kind"];
  permissions: string[];
}

const catalog: CatalogApplication[] = [
  {
    id: "catalog_hubspot",
    name: "HubSpot CRM",
    description: "Read contacts, companies and deal notes for renewal and campaign workflows.",
    auth: "OAuth · managed connection",
    kind: "CRM",
    permissions: ["Read contacts", "Read deals", "Draft notes"],
  },
  {
    id: "catalog_slack",
    name: "Slack",
    description: "Send approved notifications and summaries to workspace channels.",
    auth: "OAuth · managed connection",
    kind: "Productivity",
    permissions: ["Read channel list", "Send approved message"],
  },
];

function credentialLabel(status: ApplicationFixture["credentialStatus"]): string {
  if (status === "connected") return "Connected";
  if (status === "expired") return "Credential expired";
  return "Needs setup";
}

function credentialTone(status: ApplicationFixture["credentialStatus"]) {
  if (status === "connected") return "success" as const;
  if (status === "expired") return "danger" as const;
  return "warning" as const;
}

export function ApplicationsScreen() {
  const { applications, navigate, role, pushToast, connectApplication, fixtureMode, runtimeMode, isAdmin } = useConsole();
  const [filter, setFilter] = useState<"all" | "attention" | "connected">("all");
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState("");
  const [catalogChoice, setCatalogChoice] = useState(catalog[0]?.id ?? "");
  const canManage = runtimeMode === "fixture" ? role !== "member" : isAdmin;
  const [manifests, setManifests] = useState<Array<Record<string, unknown>>>([]);
  const [manifestError, setManifestError] = useState<string | null>(null);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [manifestText, setManifestText] = useState("");
  const [manifestValidation, setManifestValidation] = useState<string | null>(null);
  const [manifestErrors, setManifestErrors] = useState<Array<{ path?: string; message?: string; code?: string }>>([]);
  const [manifestBusy, setManifestBusy] = useState(false);
  const [mcpConnections, setMcpConnections] = useState<Array<Record<string, unknown>>>([]);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpBusyId, setMcpBusyId] = useState<string | null>(null);
  const [mcpDiscovery, setMcpDiscovery] = useState<{ id: string; name: string; payload: unknown } | null>(null);
  const [mcpDiscoveryError, setMcpDiscoveryError] = useState<string | null>(null);

  const loadManifests = async () => {
    if (runtimeMode !== "live") return;
    try {
      const payload = await apiV1<{ applications?: Array<Record<string, unknown>> }>("GET", "/v1/applications?limit=100");
      setManifests(payload.applications ?? []);
      setManifestError(null);
    } catch (error) {
      setManifestError(errorMessage(error));
    }
  };

  const loadMcpConnections = async () => {
    if (runtimeMode !== "live") return;
    try {
      const payload = await apiV1<{ connections?: Array<Record<string, unknown>> }>("GET", "/v1/mcp/connections");
      setMcpConnections(payload.connections ?? []);
      setMcpError(null);
    } catch (error) {
      setMcpError(errorMessage(error));
    }
  };

  useEffect(() => {
    if (runtimeMode !== "live") return;
    void loadManifests();
    void loadMcpConnections();
  }, [runtimeMode]);

  const discoverMcp = async (connection: Record<string, unknown>) => {
    const id = String(connection.id ?? "");
    if (!id || mcpBusyId) return;
    setMcpBusyId(id);
    setMcpDiscoveryError(null);
    try {
      await apiV1("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/discover`, {});
      const state = await apiV1<unknown>("GET", `/v1/mcp/connections/${encodeURIComponent(id)}/discovery`);
      setMcpDiscovery({ id, name: String(connection.name ?? id), payload: state });
      await loadMcpConnections();
    } catch (error) {
      setMcpDiscoveryError(errorMessage(error));
      pushToast(errorMessage(error), "danger");
    } finally {
      setMcpBusyId(null);
    }
  };

  const decideMcpDiscovery = async (decision: "accept" | "reject") => {
    if (!mcpDiscovery || mcpBusyId) return;
    setMcpBusyId(mcpDiscovery.id);
    setMcpDiscoveryError(null);
    try {
      if (decision === "accept") {
        await apiV1("POST", `/v1/mcp/connections/${encodeURIComponent(mcpDiscovery.id)}/discovery/accept`, {});
      } else {
        await apiV1("POST", `/v1/mcp/connections/${encodeURIComponent(mcpDiscovery.id)}/discovery/reject`, {});
      }
      const state = await apiV1<unknown>(
        "GET",
        `/v1/mcp/connections/${encodeURIComponent(mcpDiscovery.id)}/discovery`,
      );
      setMcpDiscovery({ ...mcpDiscovery, payload: state });
      await loadMcpConnections();
      pushToast(decision === "accept" ? "MCP discovery accepted. New tools are staged for agent versions." : "Pending MCP discovery rejected.");
    } catch (error) {
      setMcpDiscoveryError(errorMessage(error));
    } finally {
      setMcpBusyId(null);
    }
  };

  const runValidateManifest = async (): Promise<boolean> => {
    let manifest: unknown;
    try {
      manifest = JSON.parse(manifestText);
    } catch {
      setManifestErrors([{ path: "/", message: "Manifest is not valid JSON" }]);
      setManifestValidation(null);
      return false;
    }
    setManifestBusy(true);
    try {
      const result = await apiV1<{
        valid?: boolean;
        digest?: string;
        errors?: Array<{ path?: string; message?: string; code?: string }>;
      }>("POST", "/v1/applications/validate", { manifest });
      setManifestErrors(result.errors ?? []);
      setManifestValidation(result.valid ? `Valid manifest · digest ${String(result.digest ?? "").slice(0, 16)}…` : null);
      return Boolean(result.valid);
    } catch (error) {
      setManifestErrors([{ message: errorMessage(error) }]);
      return false;
    } finally {
      setManifestBusy(false);
    }
  };

  const registerManifest = async () => {
    if (manifestBusy) return;
    let manifest: unknown;
    try {
      manifest = JSON.parse(manifestText);
    } catch {
      setManifestErrors([{ path: "/", message: "Manifest is not valid JSON" }]);
      return;
    }
    setManifestBusy(true);
    setManifestErrors([]);
    try {
      await apiV1("POST", "/v1/applications", { manifest });
      await loadManifests();
      setRegisterOpen(false);
      setManifestText("");
      setManifestValidation(null);
      pushToast("Application manifest registered.");
    } catch (error) {
      const details =
        error && typeof error === "object" && "details" in error
          ? (error as { details?: { errors?: Array<{ path?: string; message?: string; code?: string }> } }).details?.errors
          : undefined;
      if (details && details.length > 0) setManifestErrors(details);
      else setManifestErrors([{ message: errorMessage(error) }]);
    } finally {
      setManifestBusy(false);
    }
  };

  const attentionCount = applications.filter((application) => application.credentialStatus !== "connected").length;
  const filtered = useMemo(
    () =>
      applications.filter((application) => {
        if (filter === "attention") return application.credentialStatus !== "connected";
        if (filter === "connected") return application.credentialStatus === "connected";
        return true;
      }),
    [applications, filter],
  );

  const openConnect = () => {
    if (!canManage) {
      pushToast("Owner or admin access is required to connect an application.", "info");
      return;
    }
    setCatalogChoice(catalog[0]?.id ?? "");
    setConnectError("");
    setConnectOpen(true);
  };

  const submitConnect = async () => {
    const selected = catalog.find((item) => item.id === catalogChoice);
    if (!selected || connectBusy) return;
    setConnectBusy(true);
    setConnectError("");
    try {
      const created = await connectApplication({
        name: selected.name,
        description: selected.description,
        auth: selected.auth,
        kind: selected.kind,
        permissions: selected.permissions,
      });
      setConnectOpen(false);
      pushToast(`${created.name} connected. Attach it to an agent from Configure.`);
      navigate(`/applications/${created.id}`);
    } catch (error) {
      setConnectError(errorMessage(error));
    } finally {
      setConnectBusy(false);
    }
  };

  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Applications</h1>
          <p className="page-subtitle">
            Shared business systems and their managed credentials. See each permission and which agents depend on it
            before changing a connection.
          </p>
        </div>
        <div className="page-actions">
          <Button
            variant="primary"
            onClick={openConnect}
            disabled={!canManage}
            title={!canManage ? "Owner or admin access is required" : undefined}
          >
            <Plus size={15} /> Connect application
          </Button>
        </div>
      </div>

      {runtimeMode === "live" ? (
        <section className="card card-pad" style={{ marginBottom: 16 }}>
          <div className="row-between wrap" style={{ alignItems: "flex-start", marginBottom: 12 }}>
            <div>
              <h2 className="card-title">Registered applications</h2>
              <p className="card-subtitle">Versioned application manifests with declared tools, schemas and events.</p>
            </div>
            <div className="row wrap">
              <Button size="sm" variant="ghost" onClick={() => void loadManifests()}>Refresh</Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={!canManage}
                title={!canManage ? "Workspace admin access is required to register manifests" : undefined}
                onClick={() => {
                  setManifestText("");
                  setManifestErrors([]);
                  setManifestValidation(null);
                  setRegisterOpen(true);
                }}
              >
                Register manifest
              </Button>
            </div>
          </div>
          {manifestError ? (
            <div className="callout callout-warning" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>Application manifests could not be loaded: {manifestError}</div>
            </div>
          ) : manifests.length === 0 ? (
            <p className="muted" style={{ fontSize: 12.5 }}>No application manifests registered yet.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Application</th><th>Version</th><th>Tools</th><th>Status</th><th aria-label="Actions" /></tr></thead>
                <tbody>
                  {manifests.map((manifest) => {
                    const manifestBody = (manifest.manifest ?? {}) as Record<string, unknown>;
                    const tools = Array.isArray(manifestBody.tools) ? manifestBody.tools.length : 0;
                    const enabled = manifest.enabled !== false;
                    return (
                      <tr key={String(manifest.id)}>
                        <td>
                          <div className="cell-title">{String(manifestBody.title ?? manifestBody.name ?? manifest.name ?? "Application")}</div>
                          <div className="cell-sub">{String(manifestBody.description ?? manifestBody.name ?? "")}</div>
                        </td>
                        <td className="mono">{String(manifest.version ?? manifestBody.version ?? "—")}</td>
                        <td>{tools} tools</td>
                        <td><Badge tone={enabled ? "success" : "neutral"}>{enabled ? "Enabled" : "Disabled"}</Badge></td>
                        <td style={{ textAlign: "right" }}>
                          {enabled ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!canManage || manifestBusy}
                              onClick={() => {
                                setManifestBusy(true);
                                void apiV1("POST", `/v1/applications/${encodeURIComponent(String(manifest.id))}/disable`, {})
                                  .then(async () => {
                                    await loadManifests();
                                    pushToast("Application manifest disabled.");
                                  })
                                  .catch((error) => pushToast(errorMessage(error), "danger"))
                                  .finally(() => setManifestBusy(false));
                              }}
                            >
                              Disable
                            </Button>
                          ) : (
                            <span className="faint" style={{ fontSize: 12 }}>Disabled</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      {runtimeMode === "live" ? (
        <section className="card card-pad" style={{ marginBottom: 16 }}>
          <div className="row-between wrap" style={{ alignItems: "flex-start", marginBottom: 12 }}>
            <div>
              <h2 className="card-title">MCP connections</h2>
              <p className="card-subtitle">
                Discover MCP tools and review changes before accepting them into the catalog.
              </p>
            </div>
            <Button size="sm" variant="ghost" onClick={() => void loadMcpConnections()}>Refresh</Button>
          </div>
          {mcpError ? (
            <div className="callout callout-warning" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>MCP connections could not be loaded: {mcpError}</div>
            </div>
          ) : mcpConnections.length === 0 ? (
            <p className="muted" style={{ fontSize: 12.5 }}>No MCP connections configured. Create one through the API to discover its tools.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Connection</th><th>Status</th><th>Tools</th><th aria-label="Actions" /></tr></thead>
                <tbody>
                  {mcpConnections.map((connection) => {
                    const id = String(connection.id ?? "");
                    return (
                      <tr key={id}>
                        <td>
                          <div className="cell-title">{String(connection.name ?? "MCP connection")}</div>
                          <div className="cell-sub mono">{id}</div>
                        </td>
                        <td>
                          <Badge tone={connection.status === "connected" ? "success" : connection.status === "needs_auth" ? "warning" : "danger"}>
                            {String(connection.status ?? "unknown")}
                          </Badge>
                        </td>
                        <td>{String(connection.tool_count ?? connection.toolCount ?? "—")}</td>
                        <td style={{ textAlign: "right" }}>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={!canManage || Boolean(mcpBusyId)}
                            onClick={() => void discoverMcp(connection)}
                          >
                            {mcpBusyId === id ? "Discovering…" : "Discover tools"}
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      {attentionCount > 0 ? (
        <div className="callout callout-warning" style={{ marginBottom: 16 }}>
          <AlertTriangle size={16} />
          <div>
            <strong>
              {attentionCount} application{attentionCount === 1 ? "" : "s"} need attention.
            </strong>{" "}
            Expired credentials block runs and deployments that depend on them, without changing any agent version.
          </div>
        </div>
      ) : null}

      {fixtureMode === "empty" || applications.length === 0 ? (
        <EmptyState
          icon={<Plug size={20} />}
          title="No applications connected"
          description="Connect a business system once, then attach its tools to any agent. Credentials are stored on the server and never shown to the model."
          action={
            <Button variant="primary" onClick={openConnect} disabled={!canManage}>
              <Plus size={15} /> Connect application
            </Button>
          }
        />
      ) : (
        <>
          <div className="filters-bar">
            <div className="subtabs" style={{ marginBottom: 0 }} aria-label="Filter applications">
              <button
                type="button"
                className={cx("pill-filter", filter === "all" && "active")}
                onClick={() => setFilter("all")}
              >
                All <span className="faint">{applications.length}</span>
              </button>
              <button
                type="button"
                className={cx("pill-filter", filter === "attention" && "active")}
                onClick={() => setFilter("attention")}
              >
                Needs attention <span className="faint">{attentionCount}</span>
              </button>
              <button
                type="button"
                className={cx("pill-filter", filter === "connected" && "active")}
                onClick={() => setFilter("connected")}
              >
                Connected <span className="faint">{applications.length - attentionCount}</span>
              </button>
            </div>
          </div>

          {filtered.length === 0 ? (
            <EmptyState
              icon={<Plug size={20} />}
              title="No applications match this filter"
              description="Clear the filter to see every connected application."
              action={
                <Button variant="secondary" onClick={() => setFilter("all")}>
                  Clear filter
                </Button>
              }
            />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Application</th>
                    <th className="hide-mobile">Kind</th>
                    <th>Credential</th>
                    <th className="hide-mobile">Used by</th>
                    <th className="hide-mobile">Last checked</th>
                    <th className="hide-mobile" aria-label="Open" />
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((application) => (
                    <tr
                      key={application.id}
                      className="clickable"
                      onClick={() => navigate(`/applications/${application.id}`)}
                    >
                      <td>
                        <div className="agent-name-cell">
                          <span className="agent-icon" aria-hidden="true">
                            <Plug size={15} />
                          </span>
                          <div>
                            <div className="cell-title">{application.name}</div>
                            <div className="cell-sub">{application.description}</div>
                          </div>
                        </div>
                      </td>
                      <td className="hide-mobile">{application.kind}</td>
                      <td>
                        <Badge tone={credentialTone(application.credentialStatus)}>
                          {credentialLabel(application.credentialStatus)}
                        </Badge>
                      </td>
                      <td className="hide-mobile">
                        {application.usedBy.length === 0 ? (
                          <span className="faint">Unused</span>
                        ) : (
                          <span>
                            {application.usedBy.length} agent{application.usedBy.length === 1 ? "" : "s"}
                          </span>
                        )}
                      </td>
                      <td className="hide-mobile">{application.lastChecked}</td>
                      <td className="hide-mobile" style={{ textAlign: "right" }}>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={(event) => {
                            event.stopPropagation();
                            navigate(`/applications/${application.id}`);
                          }}
                        >
                          Open <ChevronRight size={14} />
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      <div className="callout callout-info" style={{ marginTop: 18 }}>
        <ShieldCheck size={16} />
        <div>
          <strong>Credentials stay on the server.</strong> Agents request permissions at execution time, and any
          write or external action is checked by policy and approval rules before it runs.
        </div>
      </div>

      <Modal
        open={connectOpen}
        title="Connect an application"
        description="Choose a business system. You can review permission scopes before approving access."
        onClose={() => setConnectOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setConnectOpen(false)} disabled={connectBusy}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void submitConnect()} disabled={!catalogChoice || connectBusy}>
              {connectBusy ? "Connecting…" : "Connect securely"}
            </Button>
          </>
        }
      >
        {connectError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{connectError}</div>
          </div>
        ) : null}
        <div className="stack" role="radiogroup" aria-label="Application catalog">
          {catalog.map((item) => {
            const selected = catalogChoice === item.id;
            return (
              <label
                key={item.id}
                className="muted-box row"
                style={{
                  alignItems: "flex-start",
                  cursor: "pointer",
                  borderColor: selected ? "var(--accent)" : undefined,
                }}
              >
                <input
                  type="radio"
                  name="catalog-application"
                  checked={selected}
                  onChange={() => setCatalogChoice(item.id)}
                  style={{ marginTop: 3 }}
                />
                <span style={{ minWidth: 0 }}>
                  <span className="cell-title" style={{ display: "block" }}>{item.name}</span>
                  <span className="cell-sub" style={{ display: "block", marginBottom: 6 }}>{item.description}</span>
                  <span className="row wrap" style={{ gap: 6 }}>
                    <Badge tone="neutral">{item.kind}</Badge>
                    <Badge tone="info">{item.auth}</Badge>
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        <div className="callout callout-info" style={{ marginTop: 8 }}>
          <ShieldCheck size={16} />
          <div>
            The connection is shared across the workspace. No agent version changes when an application is connected.
          </div>
        </div>
      </Modal>

      <Modal
        open={mcpDiscovery !== null}
        title={mcpDiscovery ? `MCP discovery · ${mcpDiscovery.name}` : "MCP discovery"}
        description="Review added, changed and removed tools. Accepting updates the catalog snapshot; existing agent versions are unaffected until redeployed."
        onClose={() => setMcpDiscovery(null)}
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setMcpDiscovery(null)} disabled={Boolean(mcpBusyId)}>
              Close
            </Button>
            <Button variant="secondary" onClick={() => void decideMcpDiscovery("reject")} disabled={!canManage || Boolean(mcpBusyId)}>
              Reject pending
            </Button>
            <Button variant="primary" onClick={() => void decideMcpDiscovery("accept")} disabled={!canManage || Boolean(mcpBusyId)}>
              {mcpBusyId ? "Working…" : "Accept all"}
            </Button>
          </>
        }
      >
        {mcpDiscoveryError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{mcpDiscoveryError}</div>
          </div>
        ) : null}
        <div className="callout callout-info" style={{ marginBottom: 12 }}>
          <ShieldCheck size={16} />
          <div>Review the tool snapshot diff before accepting. Removing a tool blocks deployment of versions that bind it.</div>
        </div>
        <pre className="code-block" style={{ marginTop: 0 }}>{JSON.stringify(mcpDiscovery?.payload ?? {}, null, 2)}</pre>
      </Modal>

      <Modal
        open={registerOpen}
        title="Register application manifest"
        description="Paste a versioned application manifest JSON. Validate first, then register an immutable digest."
        onClose={() => setRegisterOpen(false)}
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRegisterOpen(false)} disabled={manifestBusy}>Cancel</Button>
            <Button variant="secondary" onClick={() => void runValidateManifest()} disabled={manifestBusy}>
              Validate
            </Button>
            <Button variant="primary" onClick={() => void registerManifest()} disabled={manifestBusy || manifestText.trim() === ""}>
              {manifestBusy ? "Working…" : "Register manifest"}
            </Button>
          </>
        }
      >
        {manifestValidation ? (
          <div className="callout callout-success" role="status" style={{ marginBottom: 12 }}>
            <CheckCircle2 size={16} />
            <div>{manifestValidation}</div>
          </div>
        ) : null}
        {manifestErrors.length > 0 ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>
              <strong>Validation failed</strong>
              <ul className="plain-list" style={{ marginTop: 6 }}>
                {manifestErrors.slice(0, 8).map((error, index) => (
                  <li key={index} style={{ fontSize: 12.5 }}>
                    <span className="mono">{error.path ?? error.code ?? "error"}</span>: {error.message ?? "invalid"}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : null}
        <Field label="Manifest (JSON)" hint="Declares application identity, tools, client tools, components, events and schemas.">
          <textarea
            className="textarea-input"
            style={{ minHeight: 320, fontFamily: "var(--font-mono)", fontSize: 12 }}
            value={manifestText}
            onChange={(event) => {
              setManifestText(event.target.value);
              setManifestErrors([]);
              setManifestValidation(null);
            }}
            spellCheck={false}
            placeholder='{ "kind": "Application", "name": "field", "version": "1.0.0", ... }'
          />
        </Field>
      </Modal>
    </>
  );
}

export function ApplicationDetail({ applicationId }: { applicationId: string }) {
  const { applications, allAgents, navigate, role, pushToast, reconnectApplication, runtimeMode, isAdmin } = useConsole();
  const application = applications.find((item) => item.id === applicationId);
  const [credentialDialog, setCredentialDialog] = useState<"reconnect" | "rotate" | null>(null);
  const [credentialBusy, setCredentialBusy] = useState(false);
  const [credentialError, setCredentialError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);

  if (!application) {
    return (
      <EmptyState
        icon={<Plug size={20} />}
        title="Application not found"
        description="This application may have been disconnected, or fixture data may be switched to Empty."
        action={
          <Button variant="secondary" onClick={() => navigate("/applications")}>
            <ArrowLeft size={15} /> Back to Applications
          </Button>
        }
      />
    );
  }

  const affectedAgents = application.usedBy
    .map((name) => allAgents.find((agent) => agent.name === name))
    .filter((agent): agent is NonNullable<typeof agent> => Boolean(agent));
  const isConnected = application.credentialStatus === "connected";
  const canManage = runtimeMode === "fixture" ? role !== "member" : isAdmin;

  return (
    <>
      <div className="breadcrumbs">
        <button type="button" onClick={() => navigate("/applications")}>
          Applications
        </button>
        <ChevronRight size={13} />
        <span>{application.name}</span>
      </div>
      <div className="page-head">
        <div className="page-title-block">
          <div className="row wrap" style={{ gap: 9 }}>
            <h1 className="page-title">{application.name}</h1>
            <Badge tone={credentialTone(application.credentialStatus)}>
              {credentialLabel(application.credentialStatus)}
            </Badge>
          </div>
          <p className="page-subtitle">{application.description}</p>
        </div>
        <div className="page-actions">
          {runtimeMode === "live" ? (
            <Button
              variant="secondary"
              disabled={!canManage || testing}
              title={!canManage ? "Owner or admin access is required to test a connection" : undefined}
              onClick={() => {
                setTesting(true);
                setTestResult(null);
                void apiV1<{ result?: { ok?: boolean; status?: string; message?: string } }>(
                  "POST",
                  `/v1/connections/${encodeURIComponent(application.id)}/test`,
                  {},
                )
                  .then((response) => {
                    const result = response.result ?? {};
                    const summary = `${result.ok === false ? "Test failed" : "Test succeeded"}${result.status ? ` · ${result.status}` : ""}${result.message ? ` · ${result.message}` : ""}`;
                    setTestResult(summary);
                    pushToast(summary, result.ok === false ? "danger" : "success");
                  })
                  .catch((error) => {
                    setTestResult(errorMessage(error));
                    pushToast(errorMessage(error), "danger");
                  })
                  .finally(() => setTesting(false));
              }}
            >
              {testing ? "Testing…" : "Test connection"}
            </Button>
          ) : null}
          <Button variant="secondary" onClick={() => navigate("/applications")}>
            <ArrowLeft size={14} /> All applications
          </Button>
          {isConnected ? (
            <Button
              variant="secondary"
              disabled={!canManage}
              title={!canManage ? "Owner or admin access is required" : undefined}
              onClick={() => {
                setCredentialError(null);
                setCredentialDialog("rotate");
              }}
            >
              <KeyRound size={14} /> Rotate credential
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={!canManage}
              title={!canManage ? "Owner or admin access is required" : undefined}
              onClick={() => {
                setCredentialError(null);
                setCredentialDialog("reconnect");
              }}
            >
              <KeyRound size={14} /> Reconnect credential
            </Button>
          )}
        </div>
      </div>

      {testResult ? (
        <div className={`callout ${testResult.startsWith("Test failed") ? "callout-danger" : "callout-info"}`} style={{ marginBottom: 16 }} role="status">
          <Plug size={16} />
          <div>{testResult}</div>
        </div>
      ) : null}

      {!isConnected ? (
        <div className="callout callout-danger" style={{ marginBottom: 16 }}>
          <AlertTriangle size={16} />
          <div>
            <strong>Credential expired.</strong> Runs and deployments that use {application.name} are blocked until the
            connection is restored.
            {affectedAgents.length > 0 ? (
              <>
                {" "}
                Affected: {affectedAgents.map((agent) => agent.name).join(", ")}.
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {!canManage ? (
        <div className="callout callout-info" style={{ marginBottom: 16 }}>
          <ShieldCheck size={16} />
          <div>Your current role can inspect this application but cannot change its credential.</div>
        </div>
      ) : null}

      <div className="split-view">
        <div className="stack">
          <section className="card card-pad">
            <div className="card-head">
              <div>
                <h2 className="card-title">Permissions</h2>
                <p className="card-subtitle">
                  What agents can ask this application to do. Writes and external actions still follow approval rules.
                </p>
              </div>
              <Badge tone="neutral">{application.permissions.length} scopes</Badge>
            </div>
            <ul className="permission-list">
              {application.permissions.map((permission) => (
                <li key={permission}>
                  <CheckCircle2 size={14} />
                  <span>{permission}</span>
                </li>
              ))}
            </ul>
          </section>

          <section className="card card-pad">
            <div className="card-head">
              <div>
                <h2 className="card-title">Agents using {application.name}</h2>
                <p className="card-subtitle">These agents may request its tools at execution time.</p>
              </div>
            </div>
            {affectedAgents.length === 0 ? (
              <div className="muted-box">
                <p className="muted" style={{ fontSize: 12.5 }}>
                  No agents use this application yet. Attach its tools to an agent from Configure, or reference them
                  through the SDK.
                </p>
              </div>
            ) : (
              <div className="stack" style={{ gap: 8 }}>
                {affectedAgents.map((agent) => (
                  <div key={agent.id} className="muted-box row-between">
                    <div>
                      <div className="cell-title">{agent.name}</div>
                      <div className="cell-sub">
                        {agent.project ?? "Ungrouped"} ·{" "}
                        {agent.liveVersion ? `Live v${agent.liveVersion}` : "Draft only"}
                        {agent.blocker ? " · Blocked" : ""}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => navigate(`/agents/${agent.id}/overview`)}
                    >
                      Open agent
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        <div className="stack">
          <section className="card card-pad">
            <div className="card-head">
              <div>
                <h2 className="card-title">Credential</h2>
                <p className="card-subtitle">Managed by the workspace, never exposed to the model.</p>
              </div>
              <Badge tone={credentialTone(application.credentialStatus)}>
                {credentialLabel(application.credentialStatus)}
              </Badge>
            </div>
            <div className="kv-list">
              <div className="kv-row">
                <span className="kv-key">Authentication</span>
                <span className="kv-val">{application.auth}</span>
              </div>
              <div className="kv-row">
                <span className="kv-key">Account</span>
                <span className="kv-val">Workspace managed connection</span>
              </div>
              <div className="kv-row">
                <span className="kv-key">Last checked</span>
                <span className="kv-val">{application.lastChecked}</span>
              </div>
              <div className="kv-row">
                <span className="kv-key">Used by</span>
                <span className="kv-val">
                  {application.usedBy.length} agent{application.usedBy.length === 1 ? "" : "s"}
                </span>
              </div>
            </div>
          </section>

          <section className="card card-pad">
            <h2 className="card-title" style={{ marginBottom: 4 }}>Change impact</h2>
            <p className="card-subtitle" style={{ marginBottom: 10 }}>
              Review what changes before rotating or reconnecting a credential.
            </p>
            <ul className="diff-list">
              <li className="changed">
                Updates the credential for {application.name} only.
              </li>
              <li className="added">
                {affectedAgents.length > 0
                  ? `${affectedAgents.length} agent${affectedAgents.length === 1 ? "" : "s"} ${
                      affectedAgents.length === 1 ? "regains" : "regain"
                    } access: ${affectedAgents.map((agent) => agent.name).join(", ")}.`
                  : "No agents are affected until this application is attached."}
              </li>
              <li className="warning">
                Does not deploy, edit or roll back any agent version or draft.
              </li>
            </ul>
            <div className="row wrap" style={{ marginTop: 12 }}>
              <Button
                variant={isConnected ? "secondary" : "primary"}
                disabled={!canManage}
                onClick={() => {
                  setCredentialError(null);
                  setCredentialDialog(isConnected ? "rotate" : "reconnect");
                }}
              >
                <KeyRound size={14} /> {isConnected ? "Rotate credential" : "Reconnect credential"}
              </Button>
            </div>
          </section>
        </div>
      </div>

      {applicationId === "app_field_manager" && application.credentialStatus === "connected" ? (
        <div className="callout callout-success" style={{ marginTop: 16 }}>
          <CheckCircle2 size={16} />
          <div>
            <strong>Field Manager is reconnected.</strong> Appointment Recovery’s draft can now be reviewed and
            deployed.{" "}
            <button
              type="button"
              className="chip-btn"
              onClick={() => navigate("/agents/ag_appointment_recovery/overview")}
            >
              Open Appointment Recovery
            </button>
          </div>
        </div>
      ) : null}

      <CredentialDialog
        key={application.id}
        application={application}
        mode={credentialDialog}
        submitting={credentialBusy}
        error={credentialError}
        affectedAgents={affectedAgents.map((agent) => agent.name)}
        onClose={() => {
          if (credentialBusy) return;
          setCredentialDialog(null);
          setCredentialError(null);
        }}
        onConfirm={() => {
          if (!credentialDialog || credentialBusy) return;
          setCredentialBusy(true);
          setCredentialError(null);
          const mode = credentialDialog;
          void reconnectApplication(application.id).then((result) => {
            setCredentialBusy(false);
            if (!result.ok) {
              setCredentialError(result.message);
              return;
            }
            setCredentialDialog(null);
            pushToast(
              application.id === "app_field_manager"
                ? "Field Manager reconnected. Appointment Recovery is ready to review and deploy."
                : `${application.name} credential ${mode === "rotate" ? "rotated" : "reconnected"}. ${
                    affectedAgents.length
                  } affected agent${affectedAgents.length === 1 ? "" : "s"} updated.`,
            );
          });
        }}
      />
    </>
  );
}

function CredentialDialog({
  application,
  mode,
  submitting,
  error,
  affectedAgents,
  onClose,
  onConfirm,
}: {
  application: ApplicationFixture;
  mode: "reconnect" | "rotate" | null;
  submitting: boolean;
  error: string | null;
  affectedAgents: string[];
  onClose: () => void;
  onConfirm: () => void;
}) {
  const usesToken = application.auth.toLowerCase().includes("api token");
  const [method, setMethod] = useState<"oauth" | "token">(usesToken ? "token" : "oauth");
  const [token, setToken] = useState("");
  const [tokenError, setTokenError] = useState("");

  const open = mode !== null;
  const actionLabel = mode === "rotate" ? "Rotate credential" : "Reconnect credential";

  const submit = () => {
    if (method === "token" && !token.trim()) {
      setTokenError("Enter the new API token from the provider.");
      return;
    }
    setTokenError("");
    setToken("");
    onConfirm();
  };

  return (
    <Modal
      open={open}
      title={`${actionLabel} for ${application.name}`}
      description={
        usesToken
          ? "Paste a fresh credential from the provider. It is stored server-side and never shown to agents."
          : "Review the permissions and affected agents before reconnecting."
      }
      onClose={() => {
        setToken("");
        setTokenError("");
        onClose();
      }}
      footer={
        <>
          <Button
            variant="secondary"
            disabled={submitting}
            onClick={() => {
              setToken("");
              setTokenError("");
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} disabled={submitting}>
            {submitting ? "Saving…" : actionLabel}
          </Button>
        </>
      }
    >
      {error ? (
        <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
          <AlertTriangle size={16} />
          <div>{error}</div>
        </div>
      ) : null}
      {usesToken ? (
        <>
          <div className="subtabs" role="radiogroup" aria-label="Credential method">
            <button
              type="button"
              role="radio"
              aria-checked={method === "token"}
              className={cx("pill-filter", method === "token" && "active")}
              onClick={() => setMethod("token")}
            >
              API token
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={method === "oauth"}
              className={cx("pill-filter", method === "oauth" && "active")}
              onClick={() => setMethod("oauth")}
            >
              OAuth connection
            </button>
          </div>
          {method === "token" ? (
            <PasswordField
              key="token-field"
              id="application-credential-token"
              label="New API token"
              value={token}
              onChange={(value) => {
                setToken(value);
                if (tokenError) setTokenError("");
              }}
              autoComplete="off"
              placeholder="Paste the provider token"
              error={tokenError}
              hint="Only the credential reference is stored; the raw token stays on the server."
            />
          ) : (
            <div className="callout callout-info" style={{ marginBottom: 12 }}>
              <ShieldCheck size={16} />
              <div>
                You will approve access in a secure browser window. The same permission scopes are requested again.
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="muted-box" style={{ marginBottom: 12 }}>
            <div className="field-label" style={{ marginBottom: 4 }}>Scopes to reconnect</div>
            <ul className="permission-list" style={{ marginTop: 8 }}>
              {application.permissions.map((permission) => (
                <li key={permission}>
                  <CheckCircle2 size={14} />
                  <span>{permission}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="callout callout-info" style={{ marginBottom: 12 }}>
            <ShieldCheck size={16} />
            <div>
              You will approve access in a secure browser window. The same permission scopes are requested again.
            </div>
          </div>
        </>
      )}

      <div className="muted-box">
        <div className="field-label" style={{ marginBottom: 5 }}>Impact preview</div>
        <p style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
          This updates the shared credential for {application.name}.{" "}
          {affectedAgents.length > 0
            ? `${affectedAgents.join(", ")} ${affectedAgents.length === 1 ? "is" : "are"} affected.`
            : "No agents currently use this application."}{" "}
          Agent versions, drafts and permission scopes do not change.
        </p>
      </div>
    </Modal>
  );
}
