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
  const { applications, navigate, role, pushToast, connectApplication, fixtureMode, runtimeMode, isAdmin, refresh } = useConsole();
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
  const [mcpCreateOpen, setMcpCreateOpen] = useState(false);
  const [mcpForm, setMcpForm] = useState({
    name: "",
    description: "",
    serverUrl: "",
    transport: "streamable_http" as "streamable_http" | "sse",
    authType: "none" as "none" | "bearer" | "oauth",
    token: "",
    clientId: "",
    clientSecret: "",
    scope: "",
    requiresApproval: false,
  });
  const [mcpFormError, setMcpFormError] = useState<string | null>(null);
  const [mcpCreating, setMcpCreating] = useState(false);
  const [mcpOauthTarget, setMcpOauthTarget] = useState<{ id: string; name: string } | null>(null);
  const [mcpOauthClientId, setMcpOauthClientId] = useState("");
  const [mcpOauthClientSecret, setMcpOauthClientSecret] = useState("");
  const [mcpOauthScope, setMcpOauthScope] = useState("");
  const [mcpOauthError, setMcpOauthError] = useState<string | null>(null);
  const [mcpOauthBusy, setMcpOauthBusy] = useState(false);
  const [httpOpen, setHttpOpen] = useState(false);
  const [httpName, setHttpName] = useState("");
  const [httpBaseUrl, setHttpBaseUrl] = useState("");
  const [httpHealthPath, setHttpHealthPath] = useState("/health");
  const [httpSecretRefId, setHttpSecretRefId] = useState("");
  const [httpError, setHttpError] = useState<string | null>(null);
  const [httpBusy, setHttpBusy] = useState(false);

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

  const createMcpConnection = async () => {
    if (mcpCreating) return;
    const name = mcpForm.name.trim();
    const serverUrl = mcpForm.serverUrl.trim();
    if (!name || !serverUrl) {
      setMcpFormError("Name and server URL are required.");
      return;
    }
    setMcpCreating(true);
    setMcpFormError(null);
    try {
      await apiV1("POST", "/v1/mcp/connections", {
        name,
        serverUrl,
        transport: mcpForm.transport,
        authType: mcpForm.authType,
        requiresApproval: mcpForm.requiresApproval,
        ...(mcpForm.description.trim() ? { description: mcpForm.description.trim() } : {}),
        ...(mcpForm.authType === "bearer" && mcpForm.token.trim() ? { token: mcpForm.token.trim() } : {}),
        ...(mcpForm.authType === "oauth" && mcpForm.clientId.trim() ? { clientId: mcpForm.clientId.trim() } : {}),
        ...(mcpForm.authType === "oauth" && mcpForm.clientSecret ? { clientSecret: mcpForm.clientSecret } : {}),
        ...(mcpForm.authType === "oauth" && mcpForm.scope.trim() ? { scope: mcpForm.scope.trim() } : {}),
      });
      await loadMcpConnections();
      setMcpCreateOpen(false);
      setMcpForm({
        name: "",
        description: "",
        serverUrl: "",
        transport: "streamable_http",
        authType: "none",
        token: "",
        clientId: "",
        clientSecret: "",
        scope: "",
        requiresApproval: false,
      });
      pushToast(`MCP connection “${name}” created. Discover tools to stage its catalog.`);
    } catch (error) {
      setMcpFormError(errorMessage(error));
    } finally {
      setMcpCreating(false);
    }
  };

  const startMcpOAuth = async (connection: Record<string, unknown>) => {
    const id = String(connection.id ?? "");
    if (!id || mcpBusyId) return;
    setMcpBusyId(id);
    setMcpError(null);
    try {
      const result = await apiV1<{ status?: string; authorizationUrl?: string }>(
        "POST",
        `/v1/mcp/connections/${encodeURIComponent(id)}/oauth/start`,
        {},
      );
      if (result.authorizationUrl) {
        const popup = window.open(result.authorizationUrl, "_blank", "noopener,noreferrer");
        if (!popup) window.location.href = result.authorizationUrl;
        pushToast("OAuth authorization opened. Complete consent with the MCP provider.");
      } else {
        pushToast(`OAuth status: ${result.status ?? "started"}.`);
      }
      await loadMcpConnections();
    } catch (error) {
      setMcpError(errorMessage(error));
      pushToast(errorMessage(error), "danger");
    } finally {
      setMcpBusyId(null);
    }
  };

  const disconnectMcpOAuth = async (connection: Record<string, unknown>) => {
    const id = String(connection.id ?? "");
    if (!id || mcpBusyId) return;
    setMcpBusyId(id);
    setMcpError(null);
    try {
      await apiV1("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/oauth/disconnect`, {});
      await loadMcpConnections();
      pushToast("MCP OAuth connection disconnected. Reconnect to restore credentials.");
    } catch (error) {
      setMcpError(errorMessage(error));
      pushToast(errorMessage(error), "danger");
    } finally {
      setMcpBusyId(null);
    }
  };

  const createHttpConnection = async () => {
    if (httpBusy) return;
    const name = httpName.trim();
    const baseUrl = httpBaseUrl.trim();
    if (!name || !baseUrl) {
      setHttpError("Name and base URL are required.");
      return;
    }
    setHttpBusy(true);
    setHttpError(null);
    try {
      await apiV1("POST", "/v1/http-connections", {
        name,
        baseUrl,
        healthPath: httpHealthPath.trim() || "/health",
        ...(httpSecretRefId.trim() ? { secretRefId: httpSecretRefId.trim() } : {}),
      });
      await refresh();
      setHttpOpen(false);
      setHttpName("");
      setHttpBaseUrl("");
      setHttpHealthPath("/health");
      setHttpSecretRefId("");
      pushToast(`HTTP connection “${name}” created.`);
    } catch (error) {
      setHttpError(errorMessage(error));
    } finally {
      setHttpBusy(false);
    }
  };

  const saveMcpOauthClient = async () => {
    if (!mcpOauthTarget || mcpOauthBusy) return;
    if (!mcpOauthClientId.trim() && !mcpOauthClientSecret.trim()) {
      setMcpOauthError("Enter a client ID or a replacement client secret.");
      return;
    }
    setMcpOauthBusy(true);
    setMcpOauthError(null);
    try {
      await apiV1("PATCH", `/v1/mcp/connections/${encodeURIComponent(mcpOauthTarget.id)}/oauth/client`, {
        ...(mcpOauthClientId.trim() ? { clientId: mcpOauthClientId.trim() } : {}),
        ...(mcpOauthClientSecret ? { clientSecret: mcpOauthClientSecret } : {}),
        scope: mcpOauthScope.trim(),
      });
      await loadMcpConnections();
      setMcpOauthTarget(null);
      setMcpOauthClientId("");
      setMcpOauthClientSecret("");
      setMcpOauthScope("");
      pushToast(`OAuth client updated for “${mcpOauthTarget.name}”. Stored tokens remain until reauthorization.`);
    } catch (error) {
      setMcpOauthError(errorMessage(error));
    } finally {
      setMcpOauthBusy(false);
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
          {runtimeMode === "live" ? (
            <Button
              variant="secondary"
              disabled={!canManage}
              title={!canManage ? "Workspace admin access is required to create HTTP connections" : undefined}
              onClick={() => {
                setHttpError(null);
                setHttpOpen(true);
              }}
            >
              New HTTP connection
            </Button>
          ) : null}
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
            <div className="row wrap">
              <Button size="sm" variant="ghost" onClick={() => void loadMcpConnections()}>Refresh</Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={!canManage}
                title={!canManage ? "Workspace admin access is required to create MCP connections" : undefined}
                onClick={() => {
                  setMcpFormError(null);
                  setMcpCreateOpen(true);
                }}
              >
                New MCP connection
              </Button>
            </div>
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
                        <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                          {connection.authType === "oauth" ? (
                            <>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={!canManage}
                                onClick={() => {
                                  setMcpOauthTarget({ id: String(connection.id ?? ""), name: String(connection.name ?? "MCP connection") });
                                  setMcpOauthClientId("");
                                  setMcpOauthClientSecret("");
                                  setMcpOauthScope("");
                                  setMcpOauthError(null);
                                }}
                              >
                                OAuth client
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={!canManage || Boolean(mcpBusyId)}
                                onClick={() => void startMcpOAuth(connection)}
                              >
                                Connect OAuth
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={!canManage || Boolean(mcpBusyId)}
                                onClick={() => void disconnectMcpOAuth(connection)}
                              >
                                Disconnect
                              </Button>
                            </>
                          ) : null}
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
        open={mcpCreateOpen}
        title="New MCP connection"
        description="Register a remote MCP server. Bearer tokens and OAuth client secrets are encrypted server-side and never returned to the browser."
        onClose={() => setMcpCreateOpen(false)}
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setMcpCreateOpen(false)} disabled={mcpCreating}>Cancel</Button>
            <Button variant="primary" onClick={() => void createMcpConnection()} disabled={mcpCreating}>
              {mcpCreating ? "Creating…" : "Create MCP connection"}
            </Button>
          </>
        }
      >
        {mcpFormError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{mcpFormError}</div>
          </div>
        ) : null}
        <div className="section-grid">
          <Field label="Name">
            <input
              className="text-input"
              value={mcpForm.name}
              onChange={(event) => setMcpForm({ ...mcpForm, name: event.target.value })}
              placeholder="e.g. Field MCP"
              autoFocus
            />
          </Field>
          <Field label="Server URL">
            <input
              className="text-input"
              value={mcpForm.serverUrl}
              onChange={(event) => setMcpForm({ ...mcpForm, serverUrl: event.target.value })}
              placeholder="https://mcp.example.com/mcp"
            />
          </Field>
          <Field label="Transport">
            <select
              className="select-input"
              style={{ width: "100%" }}
              value={mcpForm.transport}
              onChange={(event) => setMcpForm({ ...mcpForm, transport: event.target.value as "streamable_http" | "sse" })}
            >
              <option value="streamable_http">streamable_http</option>
              <option value="sse">sse</option>
            </select>
          </Field>
          <Field label="Authentication">
            <select
              className="select-input"
              style={{ width: "100%" }}
              value={mcpForm.authType}
              onChange={(event) => setMcpForm({ ...mcpForm, authType: event.target.value as "none" | "bearer" | "oauth" })}
            >
              <option value="none">None</option>
              <option value="bearer">Bearer token</option>
              <option value="oauth">OAuth 2.1</option>
            </select>
          </Field>
        </div>
        <Field label="Description" optional>
          <input
            className="text-input"
            value={mcpForm.description}
            onChange={(event) => setMcpForm({ ...mcpForm, description: event.target.value })}
            placeholder="What this MCP server provides"
          />
        </Field>
        {mcpForm.authType === "bearer" ? (
          <PasswordField
            id="mcp-bearer-token"
            label="Bearer token"
            value={mcpForm.token}
            onChange={(value) => setMcpForm({ ...mcpForm, token: value })}
            autoComplete="off"
            placeholder="Paste the bearer token"
            hint="Encrypted server-side. Rotate it later from the connection detail page."
          />
        ) : null}
        {mcpForm.authType === "oauth" ? (
          <div className="section-grid">
            <Field label="OAuth client ID" optional hint="Pre-registered client; can also be set after creation.">
              <input
                className="text-input"
                value={mcpForm.clientId}
                onChange={(event) => setMcpForm({ ...mcpForm, clientId: event.target.value })}
                placeholder="client id"
              />
            </Field>
            <Field label="OAuth client secret" optional hint="Encrypted server-side and never returned.">
              <input
                className="text-input"
                type="password"
                value={mcpForm.clientSecret}
                onChange={(event) => setMcpForm({ ...mcpForm, clientSecret: event.target.value })}
                autoComplete="new-password"
                placeholder="client secret"
              />
            </Field>
            <Field label="Scope" optional>
              <input
                className="text-input"
                value={mcpForm.scope}
                onChange={(event) => setMcpForm({ ...mcpForm, scope: event.target.value })}
                placeholder="e.g. tools:read"
              />
            </Field>
          </div>
        ) : null}
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={mcpForm.requiresApproval}
            onChange={(event) => setMcpForm({ ...mcpForm, requiresApproval: event.target.checked })}
          />
          <span>Require approval for tool calls from this connection</span>
        </label>
      </Modal>

      <Modal
        open={mcpOauthTarget !== null}
        title={mcpOauthTarget ? `OAuth client · ${mcpOauthTarget.name}` : "MCP OAuth client"}
        description="Set a pre-registered OAuth client ID/secret and scope for this MCP connection. The client secret is encrypted server-side and never returned; changing the client clears discovery metadata and requires reauthorization."
        onClose={() => {
          if (mcpOauthBusy) return;
          setMcpOauthTarget(null);
          setMcpOauthError(null);
        }}
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setMcpOauthTarget(null)} disabled={mcpOauthBusy}>Cancel</Button>
            <Button variant="primary" onClick={() => void saveMcpOauthClient()} disabled={mcpOauthBusy}>
              {mcpOauthBusy ? "Saving…" : "Save OAuth client"}
            </Button>
          </>
        }
      >
        {mcpOauthError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{mcpOauthError}</div>
          </div>
        ) : null}
        <Field label="Client ID" optional hint="Required when setting a new client; leave blank to keep the existing ID while replacing its secret.">
          <input
            className="text-input"
            value={mcpOauthClientId}
            onChange={(event) => setMcpOauthClientId(event.target.value)}
            placeholder="client_id"
            autoFocus
          />
        </Field>
        <PasswordField
          id="mcp-oauth-client-secret"
          label="Client secret"
          value={mcpOauthClientSecret}
          onChange={setMcpOauthClientSecret}
          autoComplete="new-password"
          placeholder="Only enter to set or replace the secret"
          hint="Encrypted server-side; never shown again."
        />
        <Field label="Scope" optional hint="Leave blank to clear the configured scope override.">
          <input
            className="text-input"
            value={mcpOauthScope}
            onChange={(event) => setMcpOauthScope(event.target.value)}
            placeholder="e.g. tools:read"
          />
        </Field>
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
        open={httpOpen}
        title="New managed HTTP connection"
        description="Register a scoped outbound HTTP service with an optional health check and secret reference. Tokens stay server-side."
        onClose={() => setHttpOpen(false)}
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setHttpOpen(false)} disabled={httpBusy}>Cancel</Button>
            <Button variant="primary" onClick={() => void createHttpConnection()} disabled={httpBusy}>
              {httpBusy ? "Creating…" : "Create HTTP connection"}
            </Button>
          </>
        }
      >
        {httpError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{httpError}</div>
          </div>
        ) : null}
        <div className="section-grid">
          <Field label="Name">
            <input className="text-input" value={httpName} onChange={(event) => setHttpName(event.target.value)} placeholder="e.g. Billing service" autoFocus />
          </Field>
          <Field label="Base URL">
            <input className="text-input" value={httpBaseUrl} onChange={(event) => setHttpBaseUrl(event.target.value)} placeholder="https://billing.example.com" />
          </Field>
          <Field label="Health path" optional hint="Defaults to /health; used by Test connection.">
            <input className="text-input" value={httpHealthPath} onChange={(event) => setHttpHealthPath(event.target.value)} placeholder="/health" />
          </Field>
          <Field label="Secret reference ID" optional hint="Optional secret_refs ID bound as bearer auth; rotate later from connection detail.">
            <input className="text-input" value={httpSecretRefId} onChange={(event) => setHttpSecretRefId(event.target.value)} placeholder="secret ref ID" />
          </Field>
        </div>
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
  const { applications, allAgents, navigate, role, pushToast, reconnectApplication, runtimeMode, isAdmin, refresh } = useConsole();
  const application = applications.find((item) => item.id === applicationId);
  const [credentialDialog, setCredentialDialog] = useState<"reconnect" | "rotate" | null>(null);
  const [credentialBusy, setCredentialBusy] = useState(false);
  const [credentialError, setCredentialError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [liveDetail, setLiveDetail] = useState<Record<string, unknown> | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [rotations, setRotations] = useState<Array<Record<string, unknown>>>([]);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [revokeReason, setRevokeReason] = useState("");
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [httpDetail, setHttpDetail] = useState<Record<string, unknown> | null>(null);
  const [httpEditOpen, setHttpEditOpen] = useState(false);
  const [httpEditName, setHttpEditName] = useState("");
  const [httpEditBaseUrl, setHttpEditBaseUrl] = useState("");
  const [httpEditHealthPath, setHttpEditHealthPath] = useState("/health");
  const [httpEditSecretRefId, setHttpEditSecretRefId] = useState("");
  const [httpEditError, setHttpEditError] = useState<string | null>(null);
  const [httpEditBusy, setHttpEditBusy] = useState(false);
  const [httpDeleteOpen, setHttpDeleteOpen] = useState(false);
  const [httpDeleteBusy, setHttpDeleteBusy] = useState(false);
  const [httpDeleteError, setHttpDeleteError] = useState<string | null>(null);

  const loadConnection = async () => {
    if (runtimeMode !== "live" || !applicationId) return;
    try {
      const payload = await apiV1<{ connection?: Record<string, unknown> }>(
        "GET",
        `/v1/connections/${encodeURIComponent(applicationId)}`,
      );
      setLiveDetail(payload.connection ?? null);
      setDetailError(null);
      if (applicationId.startsWith("http:")) {
        const nativeId = applicationId.slice("http:".length);
        try {
          const httpPayload = await apiV1<{ connection?: Record<string, unknown> }>(
            "GET",
            `/v1/http-connections/${encodeURIComponent(nativeId)}`,
          );
          setHttpDetail(httpPayload.connection ?? null);
        } catch {
          setHttpDetail(null);
        }
      } else {
        setHttpDetail(null);
      }
      if (isAdmin) {
        try {
          const history = await apiV1<{ rotations?: Array<Record<string, unknown>> }>(
            "GET",
            `/v1/connections/${encodeURIComponent(applicationId)}/rotations`,
          );
          setRotations(history.rotations ?? []);
        } catch {
          setRotations([]);
        }
      }
    } catch (error) {
      setDetailError(errorMessage(error));
    }
  };

  useEffect(() => {
    void loadConnection();
  }, [applicationId, runtimeMode, isAdmin]);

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
  const liveKind = application.id.includes(":") ? application.id.split(":")[0]! : "";
  const credentialVersion =
    typeof liveDetail?.credentialVersion === "number" ? liveDetail.credentialVersion : 0;

  const rotateLiveCredential = async (payload: {
    apiKey?: string;
    token?: string;
    secretRefId?: string;
    reference?: string;
  }) => {
    setCredentialBusy(true);
    setCredentialError(null);
    try {
      const result = await apiV1<{ rotationId?: string; credentialVersion?: number }>(
        "POST",
        `/v1/connections/${encodeURIComponent(application.id)}/rotate`,
        { expectedVersion: credentialVersion, ...payload },
      );
      setCredentialDialog(null);
      await loadConnection();
      await refresh();
      pushToast(
        `${application.name} credential rotated to version ${result.credentialVersion ?? credentialVersion + 1}. Staged validation passed.`,
      );
    } catch (error) {
      setCredentialError(errorMessage(error));
    } finally {
      setCredentialBusy(false);
    }
  };

  const revokeLiveCredential = async () => {
    setRevokeBusy(true);
    setRevokeError(null);
    try {
      await apiV1("POST", `/v1/connections/${encodeURIComponent(application.id)}/revoke`, {
        ...(revokeReason.trim() ? { reason: revokeReason.trim() } : {}),
      });
      setRevokeOpen(false);
      setRevokeReason("");
      await loadConnection();
      await refresh();
      pushToast(`${application.name} credential revoked. Dependent tools will report needs_auth until reconnected.`);
    } catch (error) {
      setRevokeError(errorMessage(error));
    } finally {
      setRevokeBusy(false);
    }
  };

  const openHttpEdit = () => {
    if (!httpDetail) return;
    setHttpEditName(String(httpDetail.name ?? ""));
    setHttpEditBaseUrl(String(httpDetail.baseUrl ?? ""));
    setHttpEditHealthPath(String(httpDetail.healthPath ?? "/health"));
    setHttpEditSecretRefId("");
    setHttpEditError(null);
    setHttpEditOpen(true);
  };

  const saveHttpConnection = async () => {
    if (httpEditBusy || liveKind !== "http") return;
    const name = httpEditName.trim();
    const baseUrl = httpEditBaseUrl.trim();
    const healthPath = httpEditHealthPath.trim() || "/health";
    if (!name || !baseUrl) {
      setHttpEditError("Name and base URL are required.");
      return;
    }
    setHttpEditBusy(true);
    setHttpEditError(null);
    try {
      await apiV1("PATCH", `/v1/http-connections/${encodeURIComponent(application.id.slice("http:".length))}`, {
        revision: Number(httpDetail?.revision ?? 1),
        name,
        baseUrl,
        healthPath,
        ...(httpEditSecretRefId.trim() ? { secretRefId: httpEditSecretRefId.trim() } : {}),
      });
      await loadConnection();
      await refresh();
      setHttpEditOpen(false);
      pushToast(`HTTP connection “${name}” updated.`);
    } catch (error) {
      setHttpEditError(errorMessage(error));
    } finally {
      setHttpEditBusy(false);
    }
  };

  const deleteHttpConnection = async () => {
    if (httpDeleteBusy || liveKind !== "http") return;
    setHttpDeleteBusy(true);
    setHttpDeleteError(null);
    try {
      const result = await apiV1<{ deleted?: boolean; disabled?: boolean; references?: number }>(
        "DELETE",
        `/v1/http-connections/${encodeURIComponent(application.id.slice("http:".length))}`,
      );
      setHttpDeleteOpen(false);
      await loadConnection();
      await refresh();
      if (result.deleted) {
        pushToast(`HTTP connection “${application.name}” deleted.`);
        navigate("/applications");
      } else {
        pushToast(
          `HTTP connection disabled because ${result.references ?? 0} tool${result.references === 1 ? "" : "s"} still reference it.`,
        );
      }
    } catch (error) {
      setHttpDeleteError(errorMessage(error));
    } finally {
      setHttpDeleteBusy(false);
    }
  };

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
            {runtimeMode === "live" && liveKind ? <Badge tone="neutral">{liveKind} connection</Badge> : null}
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
        </div>
      </div>

      {testResult ? (
        <div className={`callout ${testResult.startsWith("Test failed") ? "callout-danger" : "callout-info"}`} style={{ marginBottom: 16 }} role="status">
          <Plug size={16} />
          <div>{testResult}</div>
        </div>
      ) : null}
      {detailError ? (
        <div className="callout callout-warning" style={{ marginBottom: 16 }}>
          <AlertTriangle size={16} />
          <div>Connection detail could not be refreshed: {detailError}</div>
        </div>
      ) : null}

      {!isConnected ? (
        <div className="callout callout-danger" style={{ marginBottom: 16 }}>
          <AlertTriangle size={16} />
          <div>
            <strong>Credential needs attention.</strong> Connected tools can fail until this connection is reconnected.
            {affectedAgents.length > 0
              ? ` Agents using it: ${affectedAgents.map((agent) => agent.name).join(", ")}.`
              : ""}
          </div>
        </div>
      ) : null}

      <div className="section-grid" style={{ marginBottom: 16 }}>
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Connection details</h2>
              <p className="card-subtitle">Workspace-shared credential and health metadata.</p>
            </div>
            <Plug size={18} color="var(--muted)" />
          </div>
          <div className="kv-list">
            <div className="kv-row">
              <span className="kv-key">Connection ID</span>
              <span className="kv-val mono">{application.id}</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">Authentication</span>
              <span className="kv-val">{application.auth}</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">Credential version</span>
              <span className="kv-val">{runtimeMode === "live" ? `v${credentialVersion}` : "v1"}</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">Last checked</span>
              <span className="kv-val">{application.lastChecked}</span>
            </div>
            {runtimeMode === "live" && liveDetail?.status ? (
              <div className="kv-row">
                <span className="kv-key">Server status</span>
                <span className="kv-val">{String(liveDetail.status)}</span>
              </div>
            ) : null}
          </div>
        </section>

        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Credential controls</h2>
              <p className="card-subtitle">
                Rotation stages the new credential and validates it before switching atomically.
              </p>
            </div>
            <ShieldCheck size={18} color="var(--muted)" />
          </div>
          <div className="stack" style={{ gap: 10 }}>
            <Button
              variant="primary"
              disabled={!canManage || runtimeMode !== "live"}
              title={
                runtimeMode !== "live"
                  ? "Credential rotation is available on live server connections"
                  : !canManage
                    ? "Owner or admin access is required"
                    : undefined
              }
              onClick={() => {
                setCredentialError(null);
                setCredentialDialog("rotate");
              }}
            >
              <KeyRound size={14} /> Rotate credential
            </Button>
            <Button
              variant="secondary"
              disabled={!canManage || runtimeMode !== "live"}
              title={!canManage ? "Owner or admin access is required" : undefined}
              onClick={() => {
                setCredentialError(null);
                setCredentialDialog("reconnect");
              }}
            >
              Reconnect / review permissions
            </Button>
            <Button
              variant="danger"
              disabled={!canManage || runtimeMode !== "live"}
              title={
                runtimeMode !== "live"
                  ? "Credential revocation is available on live server connections"
                  : !canManage
                    ? "Owner or admin access is required"
                    : undefined
              }
              onClick={() => {
                setRevokeReason("");
                setRevokeError(null);
                setRevokeOpen(true);
              }}
            >
              Revoke credential
            </Button>
            <p className="field-hint">
              Revoking keeps the connection record but clears stored secrets; dependent tools fail closed until a new
              credential is supplied.
            </p>
          </div>
        </section>
      </div>

      {runtimeMode === "live" && liveKind === "http" && isAdmin && httpDetail ? (
        <section className="card card-pad" style={{ marginBottom: 16 }}>
          <div className="card-head">
            <div>
              <h2 className="card-title">Managed HTTP connection settings</h2>
              <p className="card-subtitle">
                Optimistic-revision updates and deletion. Deleting a connection still referenced by tools disables it
                instead; the response reports the reference count.
              </p>
            </div>
            <div className="row wrap">
              <Button size="sm" variant="secondary" onClick={openHttpEdit}>Edit</Button>
              <Button
                size="sm"
                variant="danger"
                onClick={() => {
                  setHttpDeleteError(null);
                  setHttpDeleteOpen(true);
                }}
              >
                Delete
              </Button>
            </div>
          </div>
          <div className="kv-list">
            <div className="kv-row"><span className="kv-key">Name</span><span className="kv-val">{String(httpDetail.name ?? "—")}</span></div>
            <div className="kv-row"><span className="kv-key">Base URL</span><span className="kv-val mono">{String(httpDetail.baseUrl ?? "—")}</span></div>
            <div className="kv-row"><span className="kv-key">Health path</span><span className="kv-val mono">{String(httpDetail.healthPath ?? "—")}</span></div>
            <div className="kv-row"><span className="kv-key">Revision</span><span className="kv-val">r{String(httpDetail.revision ?? "—")}</span></div>
            <div className="kv-row"><span className="kv-key">Auth</span><span className="kv-val">{httpDetail.hasAuth === true ? "Secret reference bound" : "No auth configured"}</span></div>
          </div>
        </section>
      ) : null}

      <div className="section-grid" style={{ marginBottom: 16 }}>
        <section className="card card-pad">
          <h2 className="card-title" style={{ marginBottom: 10 }}>Permission scopes</h2>
          <ul className="plain-list">
            {application.permissions.map((permission) => (
              <li key={permission} className="row" style={{ fontSize: 12.5 }}>
                <CheckCircle2 size={14} color="var(--success)" />
                <span>{permission}</span>
              </li>
            ))}
          </ul>
        </section>
        <section className="card card-pad">
          <h2 className="card-title" style={{ marginBottom: 10 }}>Affected agents</h2>
          {affectedAgents.length === 0 ? (
            <p className="muted" style={{ fontSize: 12.5 }}>
              No agents reference this connection yet. Attach its tools from an agent&apos;s Configure tab.
            </p>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {affectedAgents.map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  className="muted-box row-between"
                  style={{ width: "100%", textAlign: "left", cursor: "pointer" }}
                  onClick={() => navigate(`/agents/${agent.id}/overview`)}
                >
                  <span>
                    <span className="cell-title" style={{ display: "block" }}>{agent.name}</span>
                    <span className="cell-sub">{agent.status.replace(/_/g, " ")}</span>
                  </span>
                  <ChevronRight size={14} />
                </button>
              ))}
              <div className="callout callout-info" style={{ marginTop: 4 }}>
                <ShieldCheck size={16} />
                <div>
                  Rotating or revoking a credential does not change agent config hashes or deployed versions. The next
                  tool call uses the connection&apos;s current credential state.
                </div>
              </div>
            </div>
          )}
        </section>
      </div>

      {runtimeMode === "live" && isAdmin ? (
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <h2 className="card-title">Rotation history</h2>
              <p className="card-subtitle">Staged and failed rotations stay audited; secret values are never shown.</p>
            </div>
            <Button size="sm" variant="ghost" onClick={() => void loadConnection()}>
              Refresh
            </Button>
          </div>
          {rotations.length === 0 ? (
            <p className="muted" style={{ fontSize: 12.5 }}>No credential rotations recorded yet.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>Rotation</th><th>Status</th><th>Expected version</th><th>Created</th><th>Completed</th></tr>
                </thead>
                <tbody>
                  {rotations.slice(0, 10).map((rotation) => (
                    <tr key={String(rotation.id)}>
                      <td className="mono">{String(rotation.id ?? "").slice(0, 16)}</td>
                      <td>
                        <Badge tone={rotation.status === "succeeded" ? "success" : rotation.status === "failed" ? "danger" : "warning"}>
                          {String(rotation.status ?? "staged")}
                        </Badge>
                      </td>
                      <td>{String(rotation.expectedVersion ?? rotation.expected_version ?? "—")}</td>
                      <td>{String(rotation.createdAt ?? rotation.created_at ?? "—")}</td>
                      <td>{String(rotation.completedAt ?? rotation.completed_at ?? "—")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      <CredentialDialog
        key={application.id}
        application={application}
        mode={credentialDialog}
        submitting={credentialBusy}
        error={credentialError}
        affectedAgents={affectedAgents.map((agent) => agent.name)}
        liveKind={runtimeMode === "live" ? liveKind : undefined}
        credentialVersion={credentialVersion}
        onClose={() => {
          if (credentialBusy) return;
          setCredentialDialog(null);
          setCredentialError(null);
        }}
        onConfirm={(payload) => {
          if (!credentialDialog || credentialBusy) return;
          const mode = credentialDialog;
          if (runtimeMode === "live") {
            if (mode === "reconnect") {
              if (payload && Object.values(payload).some((value) => String(value ?? "").trim() !== "")) {
                void rotateLiveCredential(payload);
              } else {
                setCredentialDialog(null);
                pushToast("Review the credential controls to rotate or revoke this connection.", "info");
              }
              return;
            }
            void rotateLiveCredential(payload ?? {});
            return;
          }
          setCredentialBusy(true);
          setCredentialError(null);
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

      <Modal
        open={httpEditOpen}
        title={`Edit HTTP connection · ${application.name}`}
        description="Updates require the current revision. Renaming or changing the base URL marks health unavailable until retested."
        onClose={() => {
          if (!httpEditBusy) setHttpEditOpen(false);
        }}
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setHttpEditOpen(false)} disabled={httpEditBusy}>Cancel</Button>
            <Button variant="primary" onClick={() => void saveHttpConnection()} disabled={httpEditBusy}>
              {httpEditBusy ? "Saving…" : "Save changes"}
            </Button>
          </>
        }
      >
        {httpEditError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{httpEditError}</div>
          </div>
        ) : null}
        <div className="section-grid">
          <Field label="Name">
            <input className="text-input" value={httpEditName} onChange={(event) => setHttpEditName(event.target.value)} disabled={httpEditBusy} />
          </Field>
          <Field label="Base URL">
            <input className="text-input" value={httpEditBaseUrl} onChange={(event) => setHttpEditBaseUrl(event.target.value)} disabled={httpEditBusy} />
          </Field>
          <Field label="Health path" hint="Must start with /.">
            <input className="text-input" value={httpEditHealthPath} onChange={(event) => setHttpEditHealthPath(event.target.value)} disabled={httpEditBusy} />
          </Field>
          <Field label="Replace secret reference ID" optional hint="Leave blank to keep the existing binding. Bind a different secret_refs ID to rotate.">
            <input className="text-input" value={httpEditSecretRefId} onChange={(event) => setHttpEditSecretRefId(event.target.value)} placeholder="secret ref ID" disabled={httpEditBusy} />
          </Field>
        </div>
      </Modal>

      <Modal
        open={httpDeleteOpen}
        title={`Delete HTTP connection · ${application.name}?`}
        description="If any tool still references this connection, it is disabled instead of deleted and dependencies remain auditable."
        onClose={() => {
          if (!httpDeleteBusy) setHttpDeleteOpen(false);
        }}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setHttpDeleteOpen(false)} disabled={httpDeleteBusy}>Cancel</Button>
            <Button variant="danger" onClick={() => void deleteHttpConnection()} disabled={httpDeleteBusy}>
              {httpDeleteBusy ? "Deleting…" : "Delete connection"}
            </Button>
          </>
        }
      >
        {httpDeleteError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{httpDeleteError}</div>
          </div>
        ) : null}
        <div className="callout callout-warning">
          <AlertTriangle size={16} />
          <div>
            This action is audited as <span className="mono">http_connection.delete</span> or{" "}
            <span className="mono">http_connection.disable</span> when references exist.
          </div>
        </div>
      </Modal>

      <Modal
        open={revokeOpen}
        title={`Revoke credential for ${application.name}?`}
        description="Stored secrets are cleared and dependent tools fail closed until reconnected. This cannot be undone from the browser."
        onClose={() => {
          if (revokeBusy) return;
          setRevokeOpen(false);
          setRevokeError(null);
        }}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRevokeOpen(false)} disabled={revokeBusy}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void revokeLiveCredential()} disabled={revokeBusy}>
              {revokeBusy ? "Revoking…" : "Revoke credential"}
            </Button>
          </>
        }
      >
        {revokeError ? (
          <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <div>{revokeError}</div>
          </div>
        ) : null}
        <div className="callout callout-warning" style={{ marginBottom: 12 }}>
          <AlertTriangle size={16} />
          <div>
            <strong>Live impact.</strong> Any agent tool bound to <span className="mono">{application.id}</span> will
            fail closed with an authentication/credential error until the connection has a new credential.
          </div>
        </div>
        <Field label="Reason" optional hint="Recorded in the audit log.">
          <input
            className="text-input"
            value={revokeReason}
            onChange={(event) => setRevokeReason(event.target.value)}
            placeholder="e.g. suspected key exposure"
            disabled={revokeBusy}
          />
        </Field>
      </Modal>
    </>
  );
}

function CredentialDialog({
  application,
  mode,
  submitting,
  error,
  affectedAgents,
  liveKind,
  credentialVersion,
  onClose,
  onConfirm,
}: {
  application: ApplicationFixture;
  mode: "reconnect" | "rotate" | null;
  submitting: boolean;
  error: string | null;
  affectedAgents: string[];
  liveKind?: string;
  credentialVersion?: number;
  onClose: () => void;
  onConfirm: (payload?: { apiKey?: string; token?: string; secretRefId?: string; reference?: string }) => void;
}) {
  const usesToken = application.auth.toLowerCase().includes("api token");
  const [method, setMethod] = useState<"oauth" | "token">(usesToken ? "token" : "oauth");
  const [token, setToken] = useState("");
  const [tokenError, setTokenError] = useState("");
  const [secretField, setSecretField] = useState("");

  const open = mode !== null;
  const isLive = Boolean(liveKind);
  const actionLabel = mode === "rotate" ? "Rotate credential" : "Reconnect credential";
  const kindLabel: Record<string, string> = {
    provider: "Model provider API key",
    "web-search": "Web search provider API key",
    mcp: "MCP bearer token",
    http: "HTTP connection secret reference ID",
    "secret-ref": "Secret reference value",
  };
  const liveFieldLabel = liveKind ? kindLabel[liveKind] ?? "Credential value" : "Credential value";
  const liveFieldId =
    liveKind === "http" ? "connection-secret-ref-id" : liveKind === "secret-ref" ? "connection-reference" : "connection-api-key";

  const submit = () => {
    if (isLive) {
      const trimmed = secretField.trim();
      if (liveKind !== "reconnect" && !trimmed) {
        setTokenError(
          liveKind === "secret-ref"
            ? "Enter the new secret reference value."
            : liveKind === "http"
              ? "Enter the secret reference ID to bind."
              : "Paste the new credential value.",
        );
        return;
      }
      setTokenError("");
      const payload =
        !trimmed
          ? {}
          : liveKind === "http"
            ? { secretRefId: trimmed }
            : liveKind === "secret-ref"
              ? { reference: trimmed }
              : liveKind === "mcp"
                ? { token: trimmed }
                : { apiKey: trimmed };
      setSecretField("");
      onConfirm(payload);
      return;
    }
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
        isLive
          ? liveKind === "mcp"
            ? "OAuth MCP connections require reauthorization; bearer connections can rotate their token here. Staged validation runs before switching."
            : "The new credential is validated against the provider and switched atomically. It is stored server-side and never shown to agents."
          : usesToken
            ? "Paste a fresh credential from the provider. It is stored server-side and never shown to agents."
            : "Review the permissions and affected agents before reconnecting."
      }
      onClose={() => {
        setToken("");
        setSecretField("");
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
              setSecretField("");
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
      {isLive ? (
        <>
          <div className="callout callout-info" style={{ marginBottom: 12 }}>
            <KeyRound size={16} />
            <div>
              Connection <span className="mono">{application.id}</span> · current credential version{" "}
              <strong>v{credentialVersion ?? 0}</strong>. The expected version is sent with the rotation so concurrent
              rotations cannot silently overwrite each other.
            </div>
          </div>
          {liveKind === "mcp" ? (
            <div className="callout callout-warning" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>
                Bearer token rotation is supported here. OAuth MCP servers must be reauthorized; the server returns
                <span className="mono"> OAUTH_REAUTHORIZATION_REQUIRED</span> if token replacement is not allowed.
              </div>
            </div>
          ) : null}
          {liveKind === "provider" ? (
            <div className="callout callout-info" style={{ marginBottom: 12 }}>
              <KeyRound size={16} />
              <div>The provider key is tested against the configured base URL and model before the switch is committed.</div>
            </div>
          ) : null}
          {mode === "reconnect" && liveKind ? (
            <div className="callout callout-warning" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>
                To reconnect this connection, enter a fresh credential below. To clear the credential and mark it
                revoked, close this dialog and use <strong>Revoke credential</strong>.
              </div>
            </div>
          ) : null}
          <PasswordField
            key={`${application.id}-${liveKind}`}
            id={liveFieldId}
            label={liveFieldLabel}
            value={secretField}
            onChange={(value) => {
              setSecretField(value);
              if (tokenError) setTokenError("");
            }}
            autoComplete="off"
            placeholder={
              liveKind === "http"
                ? "secret_refs.id to bind"
                : liveKind === "secret-ref"
                  ? "New reference (e.g. path or env reference)"
                  : "Paste the new credential"
            }
            error={tokenError || undefined}
            hint="Shown only while you enter it. After rotation, the raw value is never returned to the browser."
          />
          {affectedAgents.length > 0 ? (
            <div className="muted-box">
              <div className="field-label" style={{ marginBottom: 4 }}>Affected agents</div>
              <div className="cell-sub">
                {affectedAgents.join(", ")} · config hashes and deployed versions stay unchanged.
              </div>
            </div>
          ) : null}
        </>
      ) : usesToken ? (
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
              placeholder="Paste the token from the provider"
              error={tokenError || undefined}
              hint="Shown only while you paste. Stored server-side after rotation."
            />
          ) : (
            <div className="callout callout-info">
              <ShieldCheck size={16} />
              <div>
                Your browser will be sent to the provider to approve the connection. The token is never stored in this
                page.
              </div>
            </div>
          )}
          <div className="muted-box" style={{ marginTop: 12 }}>
            <div className="field-label" style={{ marginBottom: 4 }}>Affected agents</div>
            <div className="cell-sub">
              {affectedAgents.length > 0 ? affectedAgents.join(", ") : "No agents currently reference this application."}
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="callout callout-info" style={{ marginBottom: 12 }}>
            <ShieldCheck size={16} />
            <div>
              You will be sent to the provider to approve access. Resulting permissions and affected agents are listed
              before you continue.
            </div>
          </div>
          <div className="muted-box">
            <div className="field-label" style={{ marginBottom: 4 }}>Affected agents</div>
            <div className="cell-sub">
              {affectedAgents.length > 0 ? affectedAgents.join(", ") : "No agents currently reference this application."}
            </div>
          </div>
        </>
      )}
    </Modal>
  );
}
