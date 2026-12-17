const state = {
  csrfToken: "",
  authenticated: false,
  session: null,
  agents: [],
  conversations: [],
  agentChatSearch: "",
  tools: [],
  agent: null,
  agentDetail: null,
  deploymentId: null,
  conversation: null,
  messages: [],
  run: null,
  runId: null,
  contextUsage: null,
  lastCompaction: null,
  assistantDraft: null,
  runStream: null,
  activity: null,
  oldestSequence: null,
  pollTimer: null,
  activityOpen: false,
  dialogMode: "create",
  dialogConfig: {},
  saving: false,
  toastTimer: null,
  operations: {
    health: null,
    incidents: [],
    lookup: null,
    lookupQuery: "",
    error: null,
  },
  authConfig: null,
  inviteToken: null,
  provider: null,
  providerPresets: [],
  models: [],
  modelsCurrent: "",
  chatModel: "",
  selectedProviderId: "",
  knowledgeBases: [],
  knowledgeBaseId: null,
  knowledgeDroppedFile: null,
  attachKnowledgeSelection: new Set(),
  attachKnowledgeSearch: "",
  previewKnowledgeBaseId: null,
  collectionPickerMode: "attach",
  uploadDestinationId: null,
  uploadSourceMode: "files",
  createCollectionReturnTo: "attach",
  mcpCatalogue: [],
  mcpConnections: [],
  mcpTab: "catalogue",
  mcpSearch: "",
  mcpDetailId: null,
  mcpDetailConnection: null,
  mcpDialogCatalogueId: null,
  mcpDialogConnectionId: null,
  mcpIconData: null,
  mcpReconnectNotified: false,
  approvalMode: "ask",
  approvalPolicy: null,
  approvalLocked: false,
  approvalsTab: "pending",
  approvalsCache: [],
  approvalsSelected: new Set(),
  approvalsRisk: "",
  webSearchView: null,
  webSearchConnectProvider: null,
  webSearchConnectContext: "tools",
  scope: {
    projectId: null,
    environmentId: null,
    project: null,
    environment: null,
    projects: [],
    environments: [],
    error: null,
    unavailable: false,
  },
  scopeEpoch: 0,
  readiness: null,
  readinessError: null,
  homeLoading: false,
  view: "home",
  agentDialogDirty: false,
  applications: [],
  selectedApplication: null,
  discovery: null,
  discoveryError: null,
  connections: [],
  httpConnections: [],
  secretRefsForHttp: [],
  evaluations: null,
  governance: null,
  workflows: null,
  inboxes: null,
  inspector: null,
  developers: null,
};

const $ = (id) => document.getElementById(id);

if (window.DOMPurify) {
  window.DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A" && node.getAttribute("href")) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
  });
}

function renderMarkdownHtml(text) {
  if (!window.marked || !window.DOMPurify) return null;
  try {
    const html = window.marked.parse(String(text ?? ""), {
      gfm: true,
      breaks: true,
    });
    return window.DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true },
      FORBID_ATTR: ["style"],
    });
  } catch {
    return null;
  }
}

function renderMarkdownBody(container, text) {
  const html = renderMarkdownHtml(text);
  if (html === null) {
    container.textContent = String(text ?? "");
    return;
  }
  container.classList.add("markdown-body");
  container.innerHTML = html;
  for (const table of container.querySelectorAll("table")) {
    const wrap = document.createElement("div");
    wrap.className = "markdown-table-wrap";
    table.replaceWith(wrap);
    wrap.append(table);
  }
}

const ACTIVE_RUN = ["accepted", "queued", "running", "retrying"];
const WAITING_RUN = ["waiting", "paused"];
const TERMINAL_RUN = ["completed", "failed", "cancelled", "handoff"];

function setStatus(text) {
  const value = text || "";
  $("status").textContent =
    state.authenticated && state.session && !value.toLowerCase().includes("signed in")
      ? `signed in as ${state.session.email || state.session.principalId} · ${value}`
      : value;
}

function toast(text) {
  const element = $("toast");
  element.textContent = text;
  element.classList.add("visible");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => element.classList.remove("visible"), 2600);
}

function shortId(value) {
  return value ? String(value).slice(0, 8) : "";
}

function relativeTime(value) {
  if (!value) return "";
  const timestamp = new Date(value).getTime();
  if (Number.isNaN(timestamp)) return "";
  const diff = Date.now() - timestamp;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function initial(value, fallback = "") {
  const text = String(value || "").trim();
  return text || fallback;
}

async function api(method, path, body) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && state.csrfToken) {
    headers["x-csrf-token"] = state.csrfToken;
  }
  if (state.scope?.projectId) headers["x-project-id"] = state.scope.projectId;
  if (state.scope?.environmentId) headers["x-environment-id"] = state.scope.environmentId;
  const response = await fetch(`/ui/api${path}`, {
    method,
    headers,
    credentials: "same-origin",
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null);
  if (response.status === 401) {
    signOutLocally();
  }
  if (!response.ok) {
    const error = new Error(payload?.error?.message || `HTTP ${response.status}`);
    error.status = response.status;
    error.code = payload?.error?.code;
    error.details = payload?.error?.details;
    error.requestId = payload?.error?.requestId;
    throw error;
  }
  return payload;
}

function signOutLocally() {
  state.authenticated = false;
  state.csrfToken = "";
  state.session = null;
  stopPolling();
  stopRunStream();
  resetGovernanceView();
  state.assistantDraft = null;
  $("auth").hidden = false;
  $("app").hidden = true;
}

async function signedIn(session) {
  state.authenticated = true;
  state.session = session;
  state.csrfToken = session.csrfToken;
  $("auth").hidden = true;
  $("app").hidden = false;
  const identity = session.email || session.principalId;
  $("status").textContent = `signed in as ${identity} (${session.role}) in ${session.tenantId}`;
  $("sessionInfo").textContent = `${identity} · ${session.role} · ${session.tenantId}`;
  document.body.dataset.workspaceReady = "false";
  state.scope = {
    projectId: null,
    environmentId: null,
    project: null,
    environment: null,
    projects: [],
    environments: [],
    error: null,
    unavailable: false,
  };
  state.scopeEpoch += 1;
  state.readiness = null;
  state.readinessError = null;
  state.agents = [];
  state.tools = [];
  state.agent = null;
  state.conversation = null;
  state.messages = [];
  state.activity = null;
  state.agentDialogDirty = false;
  showHomeView({ updateLocation: false });
  try {
    await bootWorkspace();
    await handleMcpCallback();
  } finally {
    document.body.dataset.workspaceReady = "true";
  }
}

async function restoreSession() {
  const response = await fetch("/ui/session", { credentials: "same-origin" });
  if (!response.ok) {
    $("auth").hidden = false;
    $("app").hidden = true;
    await loadAuthConfig();
    return;
  }
  await signedIn(await response.json());
}

async function apiKeyLogin(event) {
  event?.preventDefault();
  const apiKey = $("apiKey").value.trim();
  if (!apiKey) {
    $("authError").textContent = "Enter an API key.";
    return;
  }
  $("authError").textContent = "";
  try {
    const response = await fetch("/ui/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ apiKey }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(payload?.error?.message || `HTTP ${response.status}`);
    $("apiKey").value = "";
    await signedIn(payload);
  } catch (error) {
    $("authError").textContent = error.message;
  }
}

async function emailLogin(event) {
  event?.preventDefault();
  const email = $("email").value.trim();
  const password = $("password").value;
  if (!email || !password) {
    $("authError").textContent = "Email and password are required.";
    return;
  }
  $("authError").textContent = "";
  try {
    const response = await fetch("/ui/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ email, password }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(payload?.error?.message || `HTTP ${response.status}`);
    $("password").value = "";
    await signedIn(payload);
  } catch (error) {
    $("authError").textContent = error.message;
  }
}

async function registerAccount(event) {
  event?.preventDefault();
  const email = $("registerEmail").value.trim();
  const password = $("registerPassword").value;
  const name = $("registerName").value.trim();
  if (!email || !password) {
    $("authError").textContent = "Email and password are required.";
    return;
  }
  $("authError").textContent = "";
  try {
    const response = await fetch("/ui/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        email,
        password,
        ...(name ? { name } : {}),
        ...(state.inviteToken ? { inviteToken: state.inviteToken } : {}),
      }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(payload?.error?.message || `HTTP ${response.status}`);
    await signedIn(payload);
  } catch (error) {
    $("authError").textContent = error.message;
  }
}

function showAuthView(view) {
  $("loginView").hidden = view !== "login";
  $("registerView").hidden = view !== "register";
  $("apiKeyView").hidden = view !== "apiKey";
  $("authError").textContent = "";
  if (view === "register") {
    $("inviteNotice").hidden = !state.inviteToken;
    $("registerEmail").value =
      new URLSearchParams(location.search).get("email") || "";
    setTimeout(() => $("registerName").focus(), 10);
  }
}

async function loadAuthConfig() {
  try {
    const response = await fetch("/ui/auth/config", { credentials: "same-origin" });
    if (response.ok) state.authConfig = await response.json();
  } catch {
    state.authConfig = null;
  }
  const params = new URLSearchParams(location.search);
  state.inviteToken = params.get("invite");
  $("showRegister").hidden = !(state.authConfig?.registrationOpen || state.inviteToken);
  $("registerTitle").textContent = "Create account";
  $("registerButton").textContent = "Create account";
  $("inviteNotice").textContent = "You were invited to this workspace. Create your account below.";
  $("inviteNotice").hidden = true;
  if (state.authConfig?.setupRequired) {
    showAuthView("register");
    $("registerTitle").textContent = "Create owner account";
    $("registerButton").textContent = "Create owner account";
    $("inviteNotice").textContent = "Set up this deployment by creating the workspace owner account.";
    $("inviteNotice").hidden = false;
    $("showRegister").hidden = true;
  } else if (state.inviteToken) {
    showAuthView("register");
    $("inviteNotice").hidden = false;
  }
}

async function logout() {
  try {
    await fetch("/ui/session", {
      method: "DELETE",
      headers: state.csrfToken ? { "x-csrf-token": state.csrfToken } : {},
      credentials: "same-origin",
    });
  } finally {
    closeSystem();
    signOutLocally();
    $("status").textContent = "Signed out.";
  }
}

async function bootWorkspace() {
  showHomeView({ updateLocation: false });
  try {
    await loadScope();
  } catch (error) {
    state.homeLoading = false;
    state.readiness = null;
    state.readinessError = {
      message: error.message || "Backend unavailable",
      requestId: error.requestId,
      status: error.status,
    };
    renderHome();
    renderScopeControls();
    return;
  }
  await loadWorkspaceData();
  const params = new URLSearchParams(location.search);
  const view = params.get("view");
  const requestedConversation = params.get("session") ?? params.get("conversation");
  if (requestedConversation) {
    try {
      await selectConversation(requestedConversation);
      return;
    } catch {
      // fall through to the normal selection
    }
  }
  if (view === "evaluations") {
    await showEvaluationsView({
      updateLocation: false,
      runId: params.get("evalRun"),
      suiteId: params.get("evalSuite"),
      agentId: params.get("evalAgent"),
      tab: params.get("evalTab") || "overview",
    });
    return;
  }
  if (view === "workflows") {
    await showWorkflowsView({
      updateLocation: false,
      workflowId: params.get("workflowId"),
      tab: params.get("workflowTab") || "author",
      runId: params.get("runId"),
    });
    return;
  }
  if (view === "inboxes") {
    await showInboxesView({
      updateLocation: false,
      tab: params.get("inboxTab") || "inputs",
      interactionId: params.get("interaction"),
      approvalId: params.get("approval"),
    });
    return;
  }
  const requestedAgent = params.get("agent");
  if (requestedAgent && state.agents.some((agent) => agent.id === requestedAgent)) {
    await selectAgent(requestedAgent);
    return;
  }
  if (view === "applications") {
    await showApplicationsView({
      updateLocation: false,
      applicationId: params.get("application"),
      connectionId: params.get("connection"),
    });
    return;
  }
  if (view === "operations") {
    await showOperationsView({
      updateLocation: false,
      operation: params.get("opsOperation") || "",
      incidentType: params.get("opsType") || "",
      query: params.get("opsQ") || "",
    });
    return;
  }
  if (view === "developers") {
    await showDevelopersView({ updateLocation: false });
    return;
  }
  if (view === "settings") {
    openSystem(params.get("tab") || undefined);
    return;
  }
  showHomeView({ updateLocation: false });
}

async function loadWorkspaceData() {
  const epoch = state.scopeEpoch;
  const results = await Promise.allSettled([
    loadAgents(),
    loadTools(),
    loadMcp(),
    loadProvider(),
    loadModels(),
    loadReadiness(),
  ]);
  if (epoch !== state.scopeEpoch) return;
  const agentsResult = results[0];
  if (agentsResult.status === "rejected" && !state.readinessError) {
    state.readinessError = {
      message: agentsResult.reason?.message || "Backend unavailable",
      requestId: agentsResult.reason?.requestId,
      status: agentsResult.reason?.status,
    };
    state.homeLoading = false;
    renderHome();
  }
}

async function loadReadiness() {
  const epoch = state.scopeEpoch;
  state.homeLoading = true;
  state.readinessError = null;
  renderHome();
  try {
    const readiness = await api("GET", "/v1/readiness");
    if (epoch !== state.scopeEpoch) return;
    state.readiness = readiness;
    state.homeLoading = false;
  } catch (error) {
    if (epoch !== state.scopeEpoch) return;
    state.readiness = null;
    state.homeLoading = false;
    state.readinessError = {
      message: error.message || "Backend unavailable",
      requestId: error.requestId,
      status: error.status,
      code: error.code,
    };
  }
  renderHome();
}

async function retryHome() {
  state.readinessError = null;
  if (!state.scope.projectId) {
    try {
      await loadScope();
      await loadWorkspaceData();
    } catch (error) {
      state.homeLoading = false;
      state.readinessError = {
        message: error.message || "Backend unavailable",
        requestId: error.requestId,
        status: error.status,
      };
      renderHome();
    }
    return;
  }
  await loadWorkspaceData();
}

function renderScopeControls() {
  const projectSelect = $("projectSelect");
  const environmentSelect = $("environmentSelect");
  if (!projectSelect || !environmentSelect) return;
  const projects = state.scope.projects || [];
  const environments = state.scope.environments || [];
  projectSelect.replaceChildren();
  if (projects.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No accessible projects";
    projectSelect.appendChild(option);
  }
  for (const project of projects) {
    const option = document.createElement("option");
    option.value = project.id;
    option.textContent = `${project.name}${project.access === "delegated" ? " · delegated" : ""}`;
    projectSelect.appendChild(option);
  }
  if (state.scope.projectId) projectSelect.value = state.scope.projectId;

  const visibleEnvironments = state.scope.projectId
    ? environments.filter((env) => env.projectId === state.scope.projectId)
    : environments;
  environmentSelect.replaceChildren();
  if (visibleEnvironments.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No accessible environments";
    environmentSelect.appendChild(option);
  }
  for (const environment of visibleEnvironments) {
    const option = document.createElement("option");
    option.value = environment.id;
    option.textContent = `${environment.name}${environment.isProduction ? " · Production" : ""}`;
    environmentSelect.appendChild(option);
  }
  if (state.scope.environmentId) environmentSelect.value = state.scope.environmentId;

  const environment = state.scope.environment;
  const project = state.scope.project;
  const production = Boolean(environment?.isProduction);
  for (const id of ["productionLabel", "headerProductionLabel"]) {
    const badge = $(id);
    if (!badge) continue;
    badge.hidden = !production;
    badge.textContent = production ? "Production" : "";
  }
  $("scopeOrgLabel").textContent = state.session?.tenantId
    ? `${environment?.tenantId || state.session.tenantId}${environment?.access === "delegated" ? " · delegated" : ""}`
    : "";
  const headerScope = $("headerScope");
  if (headerScope) {
    headerScope.hidden = !project || !environment;
    headerScope.textContent = project && environment ? `${project.name} / ${environment.name}` : "";
  }
  const scopeError = $("scopeError");
  if (scopeError) {
    scopeError.hidden = !state.scope.error;
    scopeError.textContent = state.scope.error || "";
  }
  document.body.dataset.environmentProduction = production ? "true" : "false";
  document.body.dataset.scopeReady =
    state.scope.projectId && state.scope.environmentId ? "true" : "false";
}

async function loadScope(preferred = {}) {
  state.scopeEpoch += 1;
  const epoch = state.scopeEpoch;
  const params = new URLSearchParams(location.search);
  const useUrl = preferred.projectId === undefined && preferred.environmentId === undefined;
  const requestedProject = useUrl ? params.get("project") : preferred.projectId;
  const requestedEnvironment = useUrl ? params.get("env") : preferred.environmentId;
  // /v1/auth/me ensures the default project/environment exist before the
  // scoped list calls, avoiding an empty first-workspace race.
  const me = await api("GET", "/v1/auth/me");
  const [projectsPayload, environmentsPayload] = await Promise.all([
    api("GET", "/v1/projects?limit=200"),
    api("GET", "/v1/environments?limit=200"),
  ]);
  if (epoch !== state.scopeEpoch) return null;
  const projects = projectsPayload.projects || [];
  const environments = environmentsPayload.environments || [];
  let unavailable = false;
  let project = null;
  let environment = null;
  if (requestedEnvironment) {
    environment = environments.find((entry) => entry.id === requestedEnvironment) || null;
    if (!environment) {
      unavailable = true;
    } else {
      project = projects.find((entry) => entry.id === environment.projectId) || null;
    }
  }
  if (!unavailable && requestedProject) {
    project = projects.find((entry) => entry.id === requestedProject) || null;
    if (!project) unavailable = true;
  }
  if (unavailable) {
    const url = new URL(location.href);
    url.searchParams.delete("env");
    url.searchParams.delete("project");
    history.replaceState({}, "", url);
    project = null;
    environment = null;
  }
  if (!project) {
    const defaultProjectId = me.defaultScope?.projectId;
    project =
      projects.find((entry) => entry.id === defaultProjectId) ||
      projects.find((entry) => entry.isDefault) ||
      projects[0] ||
      null;
  }
  if (project && !environment) {
    const defaultEnvironmentId =
      me.defaultScope?.projectId === project.id ? me.defaultScope.environmentId : null;
    environment =
      environments.find((entry) => entry.id === defaultEnvironmentId) ||
      environments.find((entry) => entry.projectId === project.id && entry.isDefault) ||
      environments.find((entry) => entry.projectId === project.id) ||
      null;
  }
  state.scope = {
    projectId: project?.id ?? null,
    environmentId: environment?.id ?? null,
    project,
    environment,
    projects,
    environments,
    error: unavailable ? "The requested environment is not available." : null,
    unavailable,
  };
  renderScopeControls();
  return state.scope;
}

function clearScopeState() {
  state.scopeEpoch += 1;
  stopPolling();
  stopRunStream();
  stopActivityStream();
  state.activity = null;
  state.activityOpen = false;
  if ($("activity")) $("activity").hidden = true;
  document.querySelector(".app")?.classList.remove("activity-open");
  state.agents = [];
  state.tools = [];
  state.conversations = [];
  state.agent = null;
  state.agentDetail = null;
  state.deploymentId = null;
  state.conversation = null;
  state.messages = [];
  state.run = null;
  state.runId = null;
  state.contextUsage = null;
  state.lastCompaction = null;
  state.assistantDraft = null;
  state.oldestSequence = null;
  state.readiness = null;
  state.readinessError = null;
  state.homeLoading = false;
  stopEvaluationStream();
  state.evaluations = null;
  resetEvaluationsView();
  resetGovernanceView();
  state.workflows = null;
  resetWorkflowsView();
  state.inboxes = null;
  resetInboxesView();
  stopWorkflowInspectorStream();
  state.inspector = null;
  resetInspectorView();
  state.developers = null;
  resetDevelopersView();
  state.applications = [];
  state.selectedApplication = null;
  state.discovery = null;
  state.discoveryError = null;
  state.connections = [];
  state.httpConnections = [];
  renderApplications();
  renderConnections();
  renderHttpConnections();
  renderDiscovery();
  renderAgents();
  renderHome();
  renderConversations();
  renderHeaderTitle();
  $("transcript")?.replaceChildren();
  $("inlineApprovals")?.replaceChildren();
  if ($("liveActivity")) $("liveActivity").hidden = true;
  if ($("liveActivityLanes")) $("liveActivityLanes").replaceChildren();
  if ($("runSummary")) $("runSummary").textContent = "";
  if ($("runEvents")) $("runEvents").textContent = "";
  if ($("tree")) $("tree").textContent = "";
}

function confirmDiscardUnsaved() {
  if (!state.agentDialogDirty || !$("agentDialog")?.open) return Promise.resolve(true);
  return new Promise((resolve) => {
    const dialog = $("unsavedDialog");
    const keep = $("unsavedKeep");
    const discard = $("unsavedDiscard");
    const finish = (choice) => {
      keep.onclick = null;
      discard.onclick = null;
      dialog.removeEventListener("cancel", onCancel);
      if (dialog.open) dialog.close();
      if (choice) {
        state.agentDialogDirty = false;
        if ($("agentDialog").open) $("agentDialog").close();
      }
      resolve(choice);
    };
    const onCancel = (event) => {
      event.preventDefault();
      finish(false);
    };
    keep.onclick = () => finish(false);
    discard.onclick = () => finish(true);
    dialog.addEventListener("cancel", onCancel);
    if (!dialog.open) dialog.showModal();
    keep.focus();
  });
}

async function switchScope(projectId, environmentId) {
  if (
    state.scope.projectId === projectId &&
    (!environmentId || state.scope.environmentId === environmentId)
  ) {
    return;
  }
  const discard = await confirmDiscardUnsaved();
  if (!discard) {
    renderScopeControls();
    return;
  }
  clearScopeState();
  try {
    await loadScope({ projectId, environmentId });
    await loadWorkspaceData();
  } catch (error) {
    state.homeLoading = false;
    state.readinessError = {
      message: error.message || "Backend unavailable",
      requestId: error.requestId,
      status: error.status,
    };
    renderHome();
  }
  showHomeView();
  renderScopeControls();
}

function renderHome() {
  const home = $("homeView");
  if (!home) return;
  const scope = state.scope;
  const production = Boolean(scope.environment?.isProduction);
  const project = scope.project;
  const environment = scope.environment;
  $("homeScopeSummary").textContent =
    project && environment
      ? `${project.name} / ${environment.name}${production ? " · Production" : ""}${environment.access === "delegated" ? " · delegated" : ""}`
      : "No environment selected";
  const loading = Boolean(state.homeLoading);
  const error = state.readinessError;
  const hasScope = Boolean(scope.projectId && scope.environmentId);
  $("homeLoading").hidden = !loading;
  $("homeUnavailable").hidden = !error;
  $("homeNoScope").hidden = loading || Boolean(error) || hasScope;
  $("homeContent").hidden = loading || Boolean(error) || !hasScope || !state.readiness;
  $("homeRetry").hidden = !error;
  if (error) {
    const suffix = error.requestId ? ` Request ID: ${error.requestId}` : "";
    $("homeUnavailableDetail").textContent = `${error.message}.${suffix}`;
  }
  const readiness = state.readiness;
  const checklist = $("setupChecklist");
  checklist.replaceChildren();
  const agentList = $("homeAgentList");
  agentList.replaceChildren();
  if (!readiness) return;
  for (const item of readiness.setup?.items || []) {
    const row = document.createElement("li");
    row.className = `setup-item${item.done ? " done" : ""}`;
    const mark = document.createElement("span");
    mark.className = "setup-mark";
    mark.setAttribute("aria-hidden", "true");
    mark.textContent = item.done ? "✓" : "○";
    const text = document.createElement("span");
    text.textContent = item.label;
    const stateText = document.createElement("span");
    stateText.className = "setup-state";
    stateText.textContent = item.done ? "Done" : "To do";
    row.append(mark, text, stateText);
    checklist.appendChild(row);
  }
  $("homeCreateAgent").hidden = readiness.identity?.canManage === false;
  const agents = state.agents || [];
  $("homeNoAgents").hidden = agents.length > 0;
  for (const agent of agents) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "home-agent-item";
    button.textContent = `${agent.name}${agent.model ? ` · ${agent.model}` : ""}`;
    button.addEventListener("click", () => {
      selectAgent(agent.id).catch((error) => toast(error.message));
    });
    agentList.appendChild(button);
  }
}

function showHomeView({ updateLocation = true } = {}) {
  state.view = "home";
  stopEvaluationStream();
  stopWorkflowInspectorStream();
  $("applicationsView").hidden = true;
  $("evaluationsView").hidden = true;
  $("workflowsView").hidden = true;
  $("inboxesView").hidden = true;
  $("operationsView").hidden = true;
  $("developerView").hidden = true;
  $("openApplications")?.removeAttribute("aria-current");
  $("openEvaluations")?.removeAttribute("aria-current");
  $("openWorkflows")?.removeAttribute("aria-current");
  $("openInboxes")?.removeAttribute("aria-current");
  $("openOperations")?.removeAttribute("aria-current");
  $("openDevelopers")?.removeAttribute("aria-current");
  $("openHome")?.setAttribute("aria-current", "page");
  $("homeView").hidden = false;
  $("agentHome").hidden = true;
  $("chatScroll").hidden = true;
  $("composerWrap").hidden = true;
  $("inlineApprovals").hidden = true;
  renderHome();
  renderHeaderTitle();
  if (updateLocation) updateUrl(null, { view: "home" });
}

function isConsoleAdmin() {
  return state.session?.role === "admin";
}

async function showApplicationsView({ updateLocation = true, applicationId = null, connectionId = null } = {}) {
  state.view = "applications";
  stopEvaluationStream();
  stopWorkflowInspectorStream();
  $("homeView").hidden = true;
  $("evaluationsView").hidden = true;
  $("workflowsView").hidden = true;
  $("inboxesView").hidden = true;
  $("operationsView").hidden = true;
  $("developerView").hidden = true;
  $("agentHome").hidden = true;
  $("chatScroll").hidden = true;
  $("composerWrap").hidden = true;
  $("inlineApprovals").hidden = true;
  $("applicationsView").hidden = false;
  $("openHome").removeAttribute("aria-current");
  $("openEvaluations")?.removeAttribute("aria-current");
  $("openWorkflows")?.removeAttribute("aria-current");
  $("openInboxes")?.removeAttribute("aria-current");
  $("openOperations")?.removeAttribute("aria-current");
  $("openDevelopers")?.removeAttribute("aria-current");
  $("openApplications").setAttribute("aria-current", "page");
  const project = state.scope?.project;
  const environment = state.scope?.environment;
  $("applicationsScopeSummary").textContent =
    project && environment ? `${project.name} / ${environment.name}` : "No environment selected";
  $("applicationRegisterCard").hidden = !isConsoleAdmin();
  if (updateLocation) updateUrl(null, { view: "applications", applicationId, connectionId });
  await Promise.all([
    loadApplications().catch((error) => showApplicationsError(error)),
    loadDiscoveryConnections(connectionId).catch(() => undefined),
  ]);
  const selectedId = applicationId ?? state.selectedApplication?.id;
  if (selectedId) {
    await selectApplication(selectedId).catch(() => undefined);
  }
}

function showApplicationsError(error) {
  const box = $("applicationsError");
  box.hidden = false;
  box.textContent = `${error.message || "Applications unavailable."}${error.requestId ? ` Request ID: ${error.requestId}` : ""}`;
}

async function loadApplications() {
  const payload = await api("GET", "/v1/applications?limit=100");
  state.applications = payload.applications || [];
  renderApplications();
  return state.applications;
}

function renderApplications() {
  const list = $("applicationsList");
  if (!list) return;
  list.replaceChildren();
  $("applicationsEmpty").hidden = state.applications.length > 0;
  for (const application of state.applications) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "application-item" + (state.selectedApplication?.id === application.id ? " active" : "");
    button.dataset.applicationId = application.id;
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = `${application.name}@${application.version}`;
    const meta = document.createElement("span");
    meta.className = "item-meta";
    meta.textContent = application.enabled ? "Enabled" : "Disabled";
    button.append(title, meta);
    button.addEventListener("click", () => {
      void selectApplication(application.id);
    });
    list.appendChild(button);
  }
}

async function selectApplication(applicationId) {
  const payload = await api("GET", `/v1/applications/${encodeURIComponent(applicationId)}`);
  state.selectedApplication = payload.application;
  renderApplications();
  renderApplicationDetail(payload.application);
  if (state.view === "applications") {
    updateUrl(null, { view: "applications", applicationId });
  }
}

function renderApplicationDetail(application) {
  $("applicationDetailCard").hidden = false;
  $("applicationName").textContent = `${application.name}@${application.version}`;
  $("applicationMeta").textContent =
    `Pinned version ${application.version} · Digest ${String(application.digest).slice(0, 12)}… · ` +
    `Owner ${application.tenantId} · ${application.enabled ? "Enabled" : "Disabled"} · Revision ${application.revision}`;
  const toolsBox = $("applicationTools");
  toolsBox.replaceChildren();
  const manifest = application.manifest ?? {};
  const rows = [];
  for (const tool of manifest.tools ?? []) {
    rows.push(`${tool.name} — ${tool.transport} — ${tool.effect} — ${tool.input} → ${tool.output}`);
  }
  for (const tool of manifest.clientTools ?? []) {
    rows.push(`${tool.name} — client tool — ${tool.input}`);
  }
  for (const component of manifest.components ?? []) {
    rows.push(`${component.name} — component — ${component.props} → ${component.response}`);
  }
  if (rows.length === 0) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "No tools declared in this manifest.";
    toolsBox.appendChild(empty);
  } else {
    const list = document.createElement("ul");
    list.className = "application-tools";
    for (const row of rows) {
      const item = document.createElement("li");
      item.textContent = row;
      list.appendChild(item);
    }
    toolsBox.appendChild(list);
  }
  const agentNames = (state.agents ?? []).map((agent) => agent.name).join(", ");
  $("applicationAffected").textContent =
    `Agents in this environment: ${(state.agents ?? []).length}${agentNames ? ` (${agentNames})` : ""}`;
  const disable = $("applicationDisable");
  disable.hidden = !isConsoleAdmin() || !application.enabled;
}

function parseManifestInput() {
  const raw = $("applicationManifest").value.trim();
  if (!raw) throw new Error("Paste a manifest JSON document first.");
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Manifest is not valid JSON.");
  }
}

function showManifestErrors(errors) {
  const box = $("applicationValidationErrors");
  if (!errors?.length) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.replaceChildren();
  for (const error of errors) {
    const line = document.createElement("div");
    line.textContent = `${error.path}: ${error.message} (${error.code})`;
    box.appendChild(line);
  }
}

async function validateApplicationFromUI() {
  $("applicationsError").hidden = true;
  try {
    const manifest = parseManifestInput();
    const result = await api("POST", "/v1/applications/validate", { manifest });
    showManifestErrors(result.errors);
    if (result.valid) toast(`Manifest valid. Digest ${String(result.digest).slice(0, 12)}…`);
  } catch (error) {
    showManifestErrors([{ path: "/", code: error.code ?? "ERROR", message: error.message }]);
  }
}

async function registerApplicationFromUI() {
  $("applicationsError").hidden = true;
  try {
    const manifest = parseManifestInput();
    const result = await api("POST", "/v1/applications", { manifest });
    showManifestErrors([]);
    await loadApplications();
    await selectApplication(result.application.id);
    toast(`Registered ${result.application.name}@${result.application.version}.`);
  } catch (error) {
    if (Array.isArray(error.details?.errors)) {
      showManifestErrors(error.details.errors);
    } else {
      showManifestErrors([{ path: "/", code: error.code ?? "ERROR", message: error.message }]);
    }
  }
}

async function disableSelectedApplication() {
  const application = state.selectedApplication;
  if (!application) return;
  if (!window.confirm(`Disable ${application.name}@${application.version}? Agents will no longer resolve it.`)) return;
  try {
    const result = await api("POST", `/v1/applications/${encodeURIComponent(application.id)}/disable`, {
      revision: application.revision,
    });
    state.selectedApplication = result.application;
    await loadApplications();
    renderApplicationDetail(result.application);
    toast("Application disabled.");
  } catch (error) {
    showApplicationsError(error);
  }
}

async function loadDiscoveryConnections(preferredId = null) {
  const payload = await api("GET", "/v1/mcp/connections");
  state.mcpConnections = payload.connections || [];
  const select = $("discoveryConnectionSelect");
  select.replaceChildren();
  for (const connection of state.mcpConnections) {
    const option = document.createElement("option");
    option.value = connection.id;
    option.textContent = `${connection.name} · ${connection.status}`;
    select.appendChild(option);
  }
  const chosen = preferredId && state.mcpConnections.some((c) => c.id === preferredId)
    ? preferredId
    : state.mcpDetailId && state.mcpConnections.some((c) => c.id === state.mcpDetailId)
      ? state.mcpDetailId
      : state.mcpConnections[0]?.id;
  if (chosen) {
    select.value = chosen;
    await loadDiscoveryState(chosen);
  } else {
    state.discovery = { connectionId: null, accepted: null, pending: null, diff: null, affectedDeployments: [] };
    renderDiscovery();
  }
}

async function loadDiscoveryState(connectionId) {
  const payload = await api("GET", `/v1/mcp/connections/${encodeURIComponent(connectionId)}/discovery`);
  state.discovery = { connectionId, ...payload.discovery };
  state.discoveryError = null;
  renderDiscovery();
  return payload.discovery;
}

function renderDiscovery() {
  const acceptedBox = $("discoveryAcceptedTools");
  const diffBox = $("discoveryDiff");
  if (!acceptedBox || !diffBox) return;
  const discovery = state.discovery ?? {};
  const accepted = discovery.accepted;
  acceptedBox.replaceChildren();
  if (!accepted) {
    const empty = document.createElement("span");
    empty.textContent = "No accepted snapshot yet.";
    acceptedBox.appendChild(empty);
  } else {
    for (const tool of accepted.tools ?? []) {
      const line = document.createElement("div");
      line.textContent = `${tool.name} — ${tool.effect} — ${String(tool.digest).slice(0, 10)}`;
      acceptedBox.appendChild(line);
    }
  }

  diffBox.replaceChildren();
  const diff = discovery.diff;
  const pending = discovery.pending;
  if (!pending || !diff) {
    const empty = document.createElement("span");
    empty.textContent = "No pending changes.";
    diffBox.appendChild(empty);
  } else {
    for (const entry of diff.added ?? []) {
      diffBox.appendChild(discoveryDiffRow(entry, "added"));
    }
    for (const entry of diff.changed ?? []) {
      diffBox.appendChild(discoveryDiffRow(entry, entry.incompatible ? "changed (incompatible)" : "changed"));
    }
    for (const entry of diff.removed ?? []) {
      const line = document.createElement("div");
      line.className = "discovery-diff-row";
      line.textContent = `${entry.name} — removed`;
      diffBox.appendChild(line);
    }
    if (!(diff.added?.length || diff.changed?.length || diff.removed?.length)) {
      const empty = document.createElement("span");
      empty.textContent = "No pending changes.";
      diffBox.appendChild(empty);
    }
  }
  const affected = discovery.affectedDeployments ?? diff?.affectedDeployments ?? [];
  $("discoveryAffected").textContent = affected.length
    ? `Affected deployments: ${affected.map((entry) => `${entry.agentName}/${entry.deploymentName}`).join(", ")}`
    : "";
  const admin = isConsoleAdmin();
  const hasPending = Boolean(pending);
  for (const id of ["discoveryAcceptSelected", "discoveryAcceptAll", "discoveryReject"]) {
    $(id).hidden = !admin || !hasPending;
  }
  const errorBox = $("discoveryError");
  if (state.discoveryError) {
    errorBox.hidden = false;
    errorBox.textContent = state.discoveryError;
  } else {
    errorBox.hidden = true;
    errorBox.textContent = "";
  }
}

function discoveryDiffRow(entry, label) {
  const row = document.createElement("label");
  row.className = "discovery-diff-row";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = true;
  checkbox.dataset.discoveryName = entry.name;
  checkbox.disabled = !isConsoleAdmin();
  const text = document.createElement("span");
  text.textContent = `${entry.name} — ${label} — ${entry.effect}`;
  row.append(checkbox, text);
  return row;
}

async function refreshDiscovery() {
  const connectionId = $("discoveryConnectionSelect").value;
  if (!connectionId) return;
  try {
    await api("POST", `/v1/mcp/connections/${encodeURIComponent(connectionId)}/discover`, {});
    state.discoveryError = null;
    await loadDiscoveryState(connectionId);
  } catch (error) {
    const accepted = state.discovery?.accepted;
    state.discoveryError =
      `Discovery failed${accepted ? ` — showing previous accepted snapshot from ${accepted.createdAt}` : ""}. ${error.message}`;
    renderDiscovery();
  }
}

async function acceptDiscovery(names) {
  const connectionId = $("discoveryConnectionSelect").value;
  if (!connectionId) return;
  try {
    await api("POST", `/v1/mcp/connections/${encodeURIComponent(connectionId)}/discovery/accept`, {
      ...(names ? { names } : {}),
    });
    state.discoveryError = null;
    await loadDiscoveryState(connectionId);
    toast("Discovery accepted.");
  } catch (error) {
    state.discoveryError = error.message;
    renderDiscovery();
  }
}

async function rejectDiscovery() {
  const connectionId = $("discoveryConnectionSelect").value;
  if (!connectionId) return;
  try {
    await api("POST", `/v1/mcp/connections/${encodeURIComponent(connectionId)}/discovery/reject`, {});
    await loadDiscoveryState(connectionId);
    toast("Pending discovery rejected.");
  } catch (error) {
    state.discoveryError = error.message;
    renderDiscovery();
  }
}

function connectionStatusLabel(status) {
  return {
    available: "Available",
    unavailable: "Unavailable",
    needs_auth: "Needs authorization",
    error: "Error",
    disabled: "Disabled",
  }[status] ?? status;
}

async function loadConnections() {
  const payload = await api("GET", "/v1/connections?limit=200");
  state.connections = payload.connections || [];
  renderConnections();
  return state.connections;
}

async function loadHttpConnectionsList() {
  const payload = await api("GET", "/v1/http-connections?limit=100");
  state.httpConnections = payload.connections || [];
  renderHttpConnections();
  return state.httpConnections;
}

async function loadSecretRefOptions() {
  if (!isConsoleAdmin()) return;
  try {
    const payload = await api("GET", "/v1/secret-refs");
    state.secretRefsForHttp = payload.secretRefs || [];
  } catch {
    state.secretRefsForHttp = [];
  }
  const select = $("httpSecretRefSelect");
  if (!select) return;
  select.replaceChildren();
  const none = document.createElement("option");
  none.value = "";
  none.textContent = "No credential";
  select.appendChild(none);
  for (const ref of state.secretRefsForHttp) {
    const option = document.createElement("option");
    option.value = ref.id;
    option.textContent = ref.name;
    select.appendChild(option);
  }
}

function renderConnections() {
  const list = $("connectionsList");
  if (!list) return;
  list.replaceChildren();
  const admin = isConsoleAdmin();
  for (const connection of state.connections) {
    const row = document.createElement("div");
    row.className = "connection-row";
    row.dataset.connectionId = connection.id;
    const main = document.createElement("div");
    main.className = "connection-main";
    const name = document.createElement("strong");
    name.textContent = connection.name;
    const kind = document.createElement("span");
    kind.className = "connection-kind";
    kind.textContent = connection.kind;
    const status = document.createElement("span");
    status.className = `connection-status status-${connection.status}`;
    status.textContent = connectionStatusLabel(connection.status);
    main.append(name, kind, status);

    const actions = document.createElement("div");
    actions.className = "connection-actions";
    const mkButton = (label, action, visible = true) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn secondary connection-action";
      button.textContent = label;
      button.dataset.action = action;
      button.hidden = !visible;
      actions.appendChild(button);
      return button;
    };
    mkButton("Test", "test", admin);
    mkButton("Details", "details");
    mkButton("Rotate", "rotate", admin);
    mkButton("Revoke", "revoke", admin);
    mkButton("Reconnect", "reconnect", connection.kind === "mcp" && connection.status === "needs_auth");

    const detail = document.createElement("div");
    detail.className = "connection-detail";
    detail.hidden = true;
    const rotateBox = document.createElement("div");
    rotateBox.className = "connection-rotate";
    rotateBox.hidden = true;

    row.append(main, actions, detail, rotateBox);
    list.appendChild(row);
  }
}

async function toggleConnectionDetails(row, connection) {
  const detail = row.querySelector(".connection-detail");
  if (!detail.hidden) {
    detail.hidden = true;
    return;
  }
  if (!detail.dataset.loaded) {
    const payload = await api("GET", `/v1/connections/${encodeURIComponent(connection.id)}`);
    const deps = payload.connection.dependencies ?? {};
    detail.replaceChildren();
    const safeDetail = document.createElement("pre");
    safeDetail.className = "connection-detail-json";
    safeDetail.textContent = JSON.stringify(payload.connection.detail ?? {}, null, 2);
    const depLines = document.createElement("div");
    depLines.className = "meta";
    const fmt = (label, entries) =>
      `${label}: ${entries?.length ? entries.map((e) => e.name).join(", ") : "none"}`;
    depLines.textContent = [
      fmt("Agents", deps.agents),
      fmt("Deployments", deps.deployments),
      fmt("Tools", deps.tools),
    ].join(" · ");
    detail.append(safeDetail, depLines);
    detail.dataset.loaded = "true";
  }
  detail.hidden = false;
}

function buildRotateForm(row, connection) {
  const box = row.querySelector(".connection-rotate");
  box.replaceChildren();
  const description = document.createElement("p");
  description.className = "meta";
  description.textContent = `Rotate credential (current version ${connection.credentialVersion}). The new credential is tested before it takes effect.`;
  box.appendChild(description);
  let readValue = () => "";
  if (connection.kind === "http") {
    const select = document.createElement("select");
    select.dataset.rotateSecretRef = "true";
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "Select secret reference";
    select.appendChild(none);
    for (const ref of state.secretRefsForHttp ?? []) {
      const option = document.createElement("option");
      option.value = ref.id;
      option.textContent = ref.name;
      select.appendChild(option);
    }
    box.appendChild(select);
    readValue = () => select.value;
  } else if (connection.kind === "secret-ref") {
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = "New reference (env var name or vault path)";
    input.autocomplete = "off";
    box.appendChild(input);
    readValue = () => input.value.trim();
  } else {
    const input = document.createElement("input");
    input.type = "password";
    input.placeholder = connection.kind === "mcp" ? "New bearer token" : "New API key";
    input.autocomplete = "off";
    box.appendChild(input);
    readValue = () => input.value;
  }
  const submit = document.createElement("button");
  submit.type = "button";
  submit.className = "btn primary";
  submit.textContent = "Stage, test and rotate";
  submit.addEventListener("click", () => void submitConnectionRotation(row, connection, readValue));
  box.appendChild(submit);
  box.hidden = false;
}

async function submitConnectionRotation(row, connection, readValue) {
  const status = $("connectionsStatusMsg");
  try {
    const value = readValue();
    const body = { expectedVersion: connection.credentialVersion };
    if (connection.kind === "http") body.secretRefId = value;
    else if (connection.kind === "secret-ref") body.reference = value;
    else if (connection.kind === "mcp") body.token = value;
    else body.apiKey = value;
    const result = await api("POST", `/v1/connections/${encodeURIComponent(connection.id)}/rotate`, body);
    status.textContent = `Credential rotated (version ${result.credentialVersion}).`;
    row.querySelector(".connection-rotate").hidden = true;
    await loadConnections();
    await loadHttpConnectionsList().catch(() => undefined);
  } catch (error) {
    status.textContent = `Rotation failed: ${error.message}${error.requestId ? ` Request ID: ${error.requestId}` : ""} The current credential is unchanged.`;
  }
}

function renderHttpConnections() {
  const list = $("httpConnectionsList");
  if (!list) return;
  list.replaceChildren();
  const admin = isConsoleAdmin();
  for (const connection of state.httpConnections ?? []) {
    const row = document.createElement("div");
    row.className = "connection-row";
    const main = document.createElement("div");
    main.className = "connection-main";
    const name = document.createElement("strong");
    name.textContent = connection.name;
    const status = document.createElement("span");
    status.className = `connection-status status-${connection.status}`;
    status.textContent = connectionStatusLabel(connection.status);
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = `${connection.baseUrl} · credential v${connection.revision}`;
    main.append(name, status, meta);
    row.appendChild(main);
    if (admin) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn secondary connection-action";
      remove.textContent = "Delete";
      remove.addEventListener("click", () => void deleteHttpConnectionFromUI(connection));
      row.appendChild(remove);
    }
    list.appendChild(row);
  }
}

async function deleteHttpConnectionFromUI(connection) {
  if (!window.confirm(`Delete HTTP connection ${connection.name}? Referenced connections are disabled instead.`)) return;
  try {
    await api("DELETE", `/v1/http-connections/${encodeURIComponent(connection.id)}`);
    await Promise.all([loadHttpConnectionsList(), loadConnections()]);
  } catch (error) {
    $("connectionsStatusMsg").textContent = error.message;
  }
}

async function createHttpConnectionFromUI(event) {
  event?.preventDefault();
  const status = $("connectionsStatusMsg");
  try {
    await api("POST", "/v1/http-connections", {
      name: $("httpConnectionName").value.trim(),
      baseUrl: $("httpBaseUrl").value.trim(),
      healthPath: $("httpHealthPath").value.trim() || "/health",
      ...($("httpSecretRefSelect").value ? { secretRefId: $("httpSecretRefSelect").value } : {}),
    });
    status.textContent = "HTTP connection created.";
    await Promise.all([loadHttpConnectionsList(), loadConnections()]);
  } catch (error) {
    status.textContent = `Create failed: ${error.message}`;
  }
}

async function loadAgents() {
  const epoch = state.scopeEpoch;
  const payload = await api("GET", "/v1/agents");
  if (epoch !== state.scopeEpoch) return;
  state.agents = payload.agents || [];
  renderAgents();
  renderHome();
}

async function loadTools() {
  const epoch = state.scopeEpoch;
  const payload = await api("GET", "/v1/tools");
  if (epoch !== state.scopeEpoch) return;
  state.tools = payload.tools || [];
}

async function loadConversations(agentId = state.agent?.id) {
  if (!agentId) {
    state.conversations = [];
    renderConversations();
    return;
  }
  const epoch = state.scopeEpoch;
  const payload = await api(
    "GET",
    `/v1/sessions?limit=100&agentId=${encodeURIComponent(agentId)}`,
  );
  if (epoch !== state.scopeEpoch) return;
  state.conversations = payload.sessions || [];
  if (state.conversation) {
    const current = state.conversations.find((item) => item.id === state.conversation.id);
    if (current?.title && state.conversation.title !== current.title) {
      state.conversation.title = current.title;
      renderHeaderTitle();
    }
  }
  renderConversations();
}

function chatTitle(conversation) {
  return initial(
    conversation?.title || conversation?.first_message || conversation?.last_message,
    "New chat",
  ).slice(0, 80);
}

function chatPreview(conversation) {
  const text = String(conversation?.last_message || "").replace(/\s+/g, " ").trim();
  if (!text) return "No messages yet";
  return text.length > 110 ? `${text.slice(0, 107)}...` : text;
}

function chatGroupLabel(value) {
  const timestamp = new Date(value || 0).getTime();
  if (Number.isNaN(timestamp)) return "Older";
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  if (timestamp >= startOfToday) return "Today";
  if (timestamp >= startOfYesterday) return "Yesterday";
  return "Older";
}

function chatStatus(conversation) {
  const status = conversation?.latest_run_status;
  if (!status) return null;
  if (ACTIVE_RUN.includes(status)) return { label: "Working", className: "working" };
  if (WAITING_RUN.includes(status)) return { label: "Waiting", className: "waiting" };
  if (status === "failed") return { label: "Failed", className: "failed" };
  return null;
}

function renderAgents() {
  const list = $("agentsList");
  list.innerHTML = "";
  if (state.agents.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-list";
    empty.textContent = "No agents yet.";
    list.appendChild(empty);
    return;
  }
  for (const agent of state.agents) {
    const group = document.createElement("div");
    group.className = "agent-group";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "agent-item" + (state.agent?.id === agent.id ? " active" : "");
    button.dataset.agentId = agent.id;
    button.title = `${agent.name}${agent.model ? ` · ${agent.model}` : ""}`;
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = agent.name;
    button.appendChild(title);
    if (agent.model) {
      const meta = document.createElement("span");
      meta.className = "item-meta";
      meta.textContent = agent.model;
      button.appendChild(meta);
    }
    button.addEventListener("click", () => {
      selectAgent(agent.id).catch((error) => toast(error.message));
    });
    group.appendChild(button);

    if (state.agent?.id === agent.id) {
      const nested = document.createElement("div");
      nested.className = "agent-chats";
      if (state.conversations.length === 0) {
        const empty = document.createElement("div");
        empty.className = "agent-chat-empty";
        empty.textContent = "No chats yet";
        nested.appendChild(empty);
      } else {
        for (const conversation of state.conversations.slice(0, 6)) {
          const chat = document.createElement("button");
          chat.type = "button";
          chat.className =
            "agent-chat-item" +
            (state.conversation?.id === conversation.id ? " active" : "");
          chat.dataset.conversationId = conversation.id;
          chat.title = `${chatTitle(conversation)} · ${relativeTime(conversation.last_message_at || conversation.updated_at)}`;
          chat.textContent = chatTitle(conversation);
          chat.addEventListener("click", () => {
            selectConversation(conversation.id).catch((error) => toast(error.message));
          });
          nested.appendChild(chat);
        }
        if (state.conversations.length > 6) {
          const more = document.createElement("button");
          more.type = "button";
          more.className = "agent-chat-more";
          more.textContent = `View all ${state.conversations.length} chats`;
          more.addEventListener("click", () => showAgentHome());
          nested.appendChild(more);
        }
      }
      group.appendChild(nested);
    }
    list.appendChild(group);
  }
}

function renderAgentHome() {
  const host = $("agentHomeList");
  if (!host) return;
  host.innerHTML = "";
  const agent = state.agent;
  $("agentHomeSub").textContent = agent
    ? `Chats with ${agent.name}${agent.model ? ` · ${agent.model}` : ""}`
    : "";
  if (!agent) return;
  const query = state.agentChatSearch.trim().toLowerCase();
  const conversations = state.conversations.filter((conversation) => {
    if (!query) return true;
    return `${chatTitle(conversation)} ${chatPreview(conversation)}`
      .toLowerCase()
      .includes(query);
  });
  if (conversations.length === 0) {
    const empty = document.createElement("div");
    empty.className = "agent-home-empty";
    const strong = document.createElement("strong");
    strong.textContent = query ? "No matching chats" : `No chats with ${agent.name} yet`;
    const text = document.createElement("span");
    text.textContent = query
      ? "Try a different search."
      : "Start one and it will appear here.";
    empty.appendChild(strong);
    empty.appendChild(text);
    host.appendChild(empty);
    return;
  }
  const groups = new Map();
  for (const conversation of conversations) {
    const label = chatGroupLabel(
      conversation.last_message_at || conversation.updated_at || conversation.created_at,
    );
    const items = groups.get(label) || [];
    items.push(conversation);
    groups.set(label, items);
  }
  for (const label of ["Today", "Yesterday", "Older"]) {
    const items = groups.get(label);
    if (!items || items.length === 0) continue;
    const section = document.createElement("div");
    section.className = "agent-chat-group";
    const heading = document.createElement("div");
    heading.className = "agent-chat-group-label";
    heading.textContent = label;
    section.appendChild(heading);
    for (const conversation of items) {
      const row = document.createElement("button");
      row.type = "button";
      row.className =
        "agent-chat-row" + (state.conversation?.id === conversation.id ? " active" : "");
      row.dataset.conversationId = conversation.id;
      const main = document.createElement("div");
      main.style.minWidth = "0";
      const title = document.createElement("div");
      title.className = "agent-chat-title";
      title.textContent = chatTitle(conversation);
      const preview = document.createElement("div");
      preview.className = "agent-chat-preview";
      preview.textContent = chatPreview(conversation);
      main.appendChild(title);
      main.appendChild(preview);
      const meta = document.createElement("div");
      meta.className = "agent-chat-meta";
      meta.textContent = relativeTime(conversation.last_message_at || conversation.updated_at);
      const status = chatStatus(conversation);
      if (status) {
        const badge = document.createElement("div");
        badge.className = `chat-status ${status.className}`;
        badge.textContent = status.label;
        meta.appendChild(badge);
      }
      row.appendChild(main);
      row.appendChild(meta);
      row.addEventListener("click", () => {
        selectConversation(conversation.id).catch((error) => toast(error.message));
      });
      section.appendChild(row);
    }
    host.appendChild(section);
  }
}

function renderConversations() {
  renderAgents();
  renderAgentHome();
}

function renderHeaderTitle() {
  const title = state.conversation
    ? chatTitle(state.conversation)
    : state.agent?.name || "No agent";
  $("agentTitle").textContent = title;
  $("agentTitle").title = state.agent
    ? `${state.agent.name}${state.conversation ? ` · ${title}` : ""}`
    : "";
  $("backToChats").hidden = !state.conversation;
}

async function loadAgentDetail(agentId) {
  const epoch = state.scopeEpoch;
  const detail = await api("GET", `/v1/agents/${agentId}`);
  if (epoch !== state.scopeEpoch) return detail;
  state.agent = detail.agent;
  state.agentDetail = detail;
  state.deploymentId = detail.deployments?.[0]?.id ?? null;
  if (!state.conversation || state.conversation.active_agent_id !== agentId) {
    state.chatModel = agentDefaultModel();
  }
  renderHeaderTitle();
  renderChatModel();
  $("message").placeholder = `Message ${state.agent.name}...`;
  $("configureAgent").disabled = false;
  renderAgents();
  void loadApprovalPolicy();
  return detail;
}

function showAgentHome({ updateLocation = true } = {}) {
  state.conversation = null;
  state.messages = [];
  state.run = null;
  state.runId = null;
  state.contextUsage = null;
  state.lastCompaction = null;
  state.assistantDraft = null;
  state.oldestSequence = null;
  state.chatModel = agentDefaultModel();
  stopPolling();
  stopRunStream();
  resetActivity();
  renderChatModel();
  state.view = "agent";
  stopEvaluationStream();
  stopWorkflowInspectorStream();
  $("homeView").hidden = true;
  $("applicationsView").hidden = true;
  $("evaluationsView").hidden = true;
  $("workflowsView").hidden = true;
  $("inboxesView").hidden = true;
  $("operationsView").hidden = true;
  $("developerView").hidden = true;
  $("openEvaluations")?.removeAttribute("aria-current");
  $("openWorkflows")?.removeAttribute("aria-current");
  $("openInboxes")?.removeAttribute("aria-current");
  $("openOperations")?.removeAttribute("aria-current");
  $("openDevelopers")?.removeAttribute("aria-current");
  $("agentHome").hidden = false;
  $("chatScroll").hidden = true;
  $("composerWrap").hidden = true;
  $("inlineApprovals").hidden = true;
  $("message").value = "";
  autosize();
  renderHeaderTitle();
  renderMessages();
  renderRun();
  renderConversations();
  if (updateLocation) updateUrl(null);
  if (state.agent?.id) void loadReleaseState();
}

async function selectAgent(agentId) {
  if (state.agent?.id !== agentId) state.conversations = [];
  if (state.conversation && state.conversation.active_agent_id !== agentId) {
    state.conversation = null;
    state.messages = [];
    state.run = null;
    state.runId = null;
    state.oldestSequence = null;
    stopPolling();
  }
  await loadAgentDetail(agentId);
  state.agentChatSearch = "";
  if ($("agentChatSearch")) $("agentChatSearch").value = "";
  await loadConversations(agentId);
  // A chat may have been selected while the agent's chats were loading.
  if (!state.conversation || state.conversation.active_agent_id !== agentId) {
    showAgentHome();
  }
}

async function selectConversation(conversationId, { updateLocation = true } = {}) {
  const epoch = state.scopeEpoch;
  const payload = await api("GET", `/v1/sessions/${conversationId}?limit=100`);
  if (epoch !== state.scopeEpoch) return;
  const activeAgentId = payload.session.active_agent_id;
  const agentChanged = !state.agent || state.agent.id !== activeAgentId;
  if (agentChanged) {
    state.conversation = null;
    state.messages = [];
    state.conversations = [];
    await loadAgentDetail(activeAgentId);
    await loadConversations(activeAgentId);
  } else if (state.conversations.length === 0) {
    await loadConversations(activeAgentId);
  }
  state.view = "chat";
  stopEvaluationStream();
  stopWorkflowInspectorStream();
  $("homeView").hidden = true;
  $("applicationsView").hidden = true;
  $("evaluationsView").hidden = true;
  $("workflowsView").hidden = true;
  $("inboxesView").hidden = true;
  $("operationsView").hidden = true;
  $("developerView").hidden = true;
  $("openEvaluations")?.removeAttribute("aria-current");
  $("openWorkflows")?.removeAttribute("aria-current");
  $("openInboxes")?.removeAttribute("aria-current");
  $("openOperations")?.removeAttribute("aria-current");
  $("openDevelopers")?.removeAttribute("aria-current");
  $("agentHome").hidden = true;
  $("chatScroll").hidden = false;
  $("composerWrap").hidden = false;
  state.conversation = payload.session;
  state.chatModel = payload.session.model || agentDefaultModel();
  renderChatModel();
  state.messages = payload.messages || [];
  state.oldestSequence = state.messages[0]?.sequence ?? null;
  state.contextUsage = null;
  state.lastCompaction = null;
  state.assistantDraft = null;
  state.run = payload.latestRun ?? null;
  state.runId = state.run?.id ?? null;
  renderHeaderTitle();
  renderMessages();
  renderRun();
  renderConversations();
  if (updateLocation) updateUrl(conversationId);
  if (state.run && !TERMINAL_RUN.includes(state.run.status)) {
    startRunStream(state.runId);
    startPolling();
  } else {
    stopRunStream();
    stopPolling();
  }
  if (state.runId) void startActivityStream(conversationId, state.runId);
  else resetActivity();
  await loadApprovalPolicy();
  void refreshApprovalsBadge();
  scrollToBottom();
}

function wrapUpLabel(reason) {
  return {
    turns: "turn",
    tool_calls: "tool-call",
    input_tokens: "token",
    output_tokens: "token",
    total_tokens: "token",
    cost: "cost",
    duration: "time",
  }[reason] || "working";
}

function renderMessages({ scroll = false } = {}) {
  const transcript = $("transcript");
  transcript.innerHTML = "";
  if (
    state.assistantDraft?.messageId &&
    state.messages.some((message) => message.id === state.assistantDraft.messageId)
  ) {
    state.assistantDraft = null;
  }
  const messages = state.messages.filter((message) => {
    if (message.role === "assistant" && !String(message.content || "").trim()) return false;
    return true;
  });
  $("emptyState").hidden = messages.length > 0;
  $("loadOlder").hidden = state.messages.length < 100;
  for (const message of messages) {
    const article = document.createElement("article");
    article.className = `message ${message.role === "user" ? "user" : message.role === "tool" ? "tool" : "assistant"}`;
    if (message.role !== "user") {
      const role = document.createElement("div");
      role.className = "message-role";
      role.textContent = message.role === "tool" ? "Tool" : state.agent?.name || "Assistant";
      article.appendChild(role);
    }
    const body = document.createElement("div");
    body.className = message.role === "tool" ? "message-tool" : "message-body";
    if (message.role === "assistant") {
      renderMarkdownBody(body, message.content);
    } else {
      body.textContent = String(message.content ?? "");
    }
    article.appendChild(body);
    if (
      message.role === "assistant" &&
      Array.isArray(message.metadata?.sources) &&
      message.metadata.sources.length > 0
    ) {
      const sources = document.createElement("div");
      sources.className = "message-sources";
      const label = document.createElement("div");
      label.className = "message-sources-label";
      label.textContent = "Sources";
      sources.appendChild(label);
      const list = document.createElement("ul");
      const seen = new Set();
      for (const source of message.metadata.sources) {
        const url = typeof source?.url === "string" ? source.url : "";
        if (!url || seen.has(url)) continue;
        seen.add(url);
        const item = document.createElement("li");
        const link = document.createElement("a");
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = typeof source?.title === "string" && source.title ? source.title : url;
        item.appendChild(link);
        list.appendChild(item);
      }
      sources.appendChild(list);
      article.appendChild(sources);
    }
    if (message.role === "assistant" && message.metadata?.wrapUpReason) {
      const note = document.createElement("div");
      note.className = "message-note";
      note.textContent = `Stopped: ${wrapUpLabel(message.metadata.wrapUpReason)} limit`;
      article.appendChild(note);
    } else if (message.role === "assistant" && message.metadata?.finishReason === "budget") {
      const note = document.createElement("div");
      note.className = "message-note";
      note.textContent = "Stopped early at a working limit";
      article.appendChild(note);
    }
    transcript.appendChild(article);
  }
  renderDraft();
  if (scroll) scrollToBottom();
}

function renderDraft() {
  const transcript = $("transcript");
  let article = transcript.querySelector("#assistantDraft");
  const draft = state.assistantDraft;
  if (!draft || !draft.text) {
    article?.remove();
    return;
  }
  if (!article) {
    article = document.createElement("article");
    article.id = "assistantDraft";
    article.className = "message assistant message-draft";
    const role = document.createElement("div");
    role.className = "message-role";
    role.textContent = state.agent?.name || "Assistant";
    const body = document.createElement("div");
    body.className = "message-body";
    article.append(role, body);
    transcript.appendChild(article);
  }
  const body = article.querySelector(".message-body");
  if (body) body.textContent = draft.text;
}

function isNearChatBottom() {
  const container = $("chatScroll");
  return container.scrollHeight - container.scrollTop - container.clientHeight < 120;
}

function stopRunStream() {
  if (state.runStream) {
    state.runStream.close();
    state.runStream = null;
  }
}

function startRunStream(runId) {
  stopRunStream();
  if (!runId) return;
  const source = new window.EventSource(
    `/ui/run-events/stream?runId=${encodeURIComponent(runId)}`,
  );
  state.runStream = source;
  const parse = (message) => {
    try {
      const frame = JSON.parse(message.data);
      return frame?.data && typeof frame.data === "object" ? frame.data : frame;
    } catch {
      return null;
    }
  };
  source.addEventListener("message.started", (message) => {
    const data = parse(message);
    if (!data || data.runId !== runId) return;
    state.assistantDraft = {
      runId,
      messageId: data.messageId,
      text: "",
    };
    renderDraft();
  });
  source.addEventListener("text.delta", (message) => {
    const data = parse(message);
    if (!data || data.runId !== runId || typeof data.delta !== "string") return;
    const follow = isNearChatBottom();
    const messageId = data.messageId || state.assistantDraft?.messageId;
    if (!state.assistantDraft || state.assistantDraft.messageId !== messageId) {
      state.assistantDraft = { runId, messageId, text: "" };
    }
    state.assistantDraft.text += data.delta;
    renderDraft();
    if (follow) scrollToBottom();
  });
  source.addEventListener("message.completed", (message) => {
    const data = parse(message);
    if (!data || data.runId !== runId) return;
    if (state.messages.some((entry) => entry.id === data.messageId)) {
      state.assistantDraft = null;
      renderDraft();
    }
  });
}

function formatTokenCount(value) {
  const tokens = Number(value) || 0;
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}k`;
  return tokens.toLocaleString();
}

function renderContextMeter() {
  const meter = $("contextMeter");
  if (!meter) return;
  const usage = state.contextUsage;
  if (!usage || !Number.isFinite(Number(usage.usageRatio))) {
    meter.hidden = true;
    setContextPopover(false);
    return;
  }
  const ratio = Math.max(0, Math.min(1, Number(usage.usageRatio)));
  const percent = Math.round(ratio * 100);
  const label = ratio > 0 && ratio < 0.01 ? "<1%" : `${percent}%`;
  const windowTokens = Number(usage.effectiveContextWindow ?? usage.contextWindow ?? 0);
  const modelWindow = Number(usage.contextWindow ?? windowTokens);
  const usableTokens = Number(usage.usableTokens || windowTokens);
  const usedTokens = Number(usage.estimatedInputTokens ?? 0);
  const reserveTokens = Math.max(0, windowTokens - usableTokens);
  const policy = state.agentDetail?.versions?.[0]?.config?.contextPolicy || {};
  const compactRatio = Number(policy.compactAtRatio) || 0.8;
  const compactAt = Math.max(1, Math.floor(usableTokens * compactRatio));
  const trigger =
    usage.trigger && usage.trigger !== "none"
      ? usage.trigger.replace(/_/g, " ")
      : `Compacts at ${formatTokenCount(compactAt)} tokens (${Math.round(compactRatio * 100)}%)`;
  meter.hidden = false;
  meter.dataset.level =
    percent >= 95 ? "critical" : percent >= 80 ? "high" : percent >= 50 ? "medium" : "low";
  meter.style.setProperty("--usage", String(ratio * 100));
  meter.title = `Context ${ratio > 0 && ratio < 0.01 ? "<1" : percent}% used\n${usedTokens.toLocaleString()} / ${windowTokens.toLocaleString()} tokens`;
  $("contextMeterLabel").textContent = label;
  if ($("contextUsed")) {
    $("contextUsed").textContent = `${usedTokens.toLocaleString()} (${label})`;
  }
  if ($("contextWindow")) {
    $("contextWindow").textContent =
      windowTokens === modelWindow
        ? windowTokens.toLocaleString()
        : `${windowTokens.toLocaleString()} of ${modelWindow.toLocaleString()}`;
  }
  if ($("contextReserve")) {
    $("contextReserve").textContent = reserveTokens.toLocaleString();
  }
  if ($("contextTrigger")) {
    $("contextTrigger").textContent = trigger;
  }
  if ($("contextCompaction")) {
    const last = state.lastCompaction;
    $("contextCompaction").textContent = last
      ? `Last compaction: ${formatTokenCount(last.tokensBefore)} → ${formatTokenCount(last.tokensAfter)} tokens.`
      : "No compaction in this chat.";
  }
}

function setContextPopover(open) {
  const popover = $("contextPopover");
  const meter = $("contextMeter");
  if (!popover || !meter) return;
  popover.hidden = !open;
  meter.setAttribute("aria-expanded", String(open));
}

function renderRun() {
  const run = state.run;
  const chip = $("runChip");
  chip.hidden = !run;
  if (run) {
    chip.textContent = run.status;
    chip.dataset.status = run.status;
    chip.title = `${run.status} · open activity`;
  }
  const active = run && ACTIVE_RUN.includes(run.status);
  const waiting = run && WAITING_RUN.includes(run.status);
  const canCancel = Boolean(active || waiting);
  $("send").classList.toggle("is-stop", canCancel);
  $("send").setAttribute("aria-label", canCancel ? "Cancel run" : "Send");
  $("send").title = canCancel ? "Cancel run" : "Send";
  $("send").disabled = false;
  $("composerHint").textContent = canCancel ? "Stop to cancel" : "Enter to send";
  renderApprovalCards();
  if (run) {
    setStatus(`run ${shortId(run.id)}: ${run.status}`);
  }
  void refreshApprovalsBadge();
  renderContextMeter();
  renderActivity();
}

function isRunActive(run = state.run) {
  return Boolean(run && (ACTIVE_RUN.includes(run.status) || WAITING_RUN.includes(run.status)));
}

function emptyActivityState() {
  return {
    sessionId: null,
    rootRunId: null,
    events: [],
    lanes: new Map(),
    seen: new Set(),
    runIds: new Set(),
    sessionIds: new Set(),
    sessionByRun: new Map(),
    cursor: 0,
    source: null,
    collapsed: false,
    expandedRoot: false,
    expanded: new Set(),
    lastEventAt: 0,
    terminal: false,
    reconnect: false,
    closeTimer: null,
    tickTimer: null,
  };
}

function stopActivityStream() {
  const activity = state.activity;
  if (!activity) return;
  if (activity.source) {
    activity.source.close();
    activity.source = null;
  }
  if (activity.closeTimer) {
    clearTimeout(activity.closeTimer);
    activity.closeTimer = null;
  }
  if (activity.tickTimer) {
    clearInterval(activity.tickTimer);
    activity.tickTimer = null;
  }
}

function resetActivity() {
  stopActivityStream();
  state.activity = emptyActivityState();
  $("liveActivity").hidden = true;
  $("liveActivityLanes").replaceChildren();
  $("liveActivityCurrent").hidden = true;
  $("liveActivityToggle").hidden = true;
}

async function startActivityStream(conversationId, rootRunId) {
  if (!conversationId || !rootRunId) {
    resetActivity();
    return;
  }
  stopActivityStream();
  state.activity = emptyActivityState();
  state.activity.sessionId = conversationId;
  state.activity.rootRunId = rootRunId;
  state.activity.runIds.add(rootRunId);
  $("liveActivity").hidden = false;
  $("liveActivityLanes").replaceChildren();
  $("liveActivityCurrent").hidden = true;
  renderActivity();
  try {
    const history = await api(
      "GET",
      `/v1/sessions/${encodeURIComponent(conversationId)}/activity?limit=500`,
    );
    const events = history.events || [];
    for (const event of events) {
      state.activity.cursor = Math.max(state.activity.cursor, Number(event.id) || 0);
    }
    collectActivityTree(events, rootRunId);
    for (const event of events) ingestActivity(event);
    renderActivity();
    const terminal = Boolean(state.run && TERMINAL_RUN.includes(state.run.status));
    if (terminal) {
      state.activity.terminal = true;
      state.activity.collapsed = !state.activity.expandedRoot;
      renderActivity();
    }
    const source = new window.EventSource(
      `/ui/activity/stream?sessionId=${encodeURIComponent(conversationId)}&after=${state.activity.cursor}`,
    );
    state.activity.source = source;
    source.addEventListener("activity", (message) => {
      try {
        ingestActivity(JSON.parse(message.data));
      } catch {
        // Ignore malformed activity frames.
      }
    });
    source.addEventListener("open", () => {
      if (!state.activity) return;
      state.activity.reconnect = false;
      renderActivity();
    });
    source.addEventListener("error", () => {
      if (!state.activity) return;
      state.activity.reconnect = true;
      renderActivity();
    });
    if (terminal && !state.activity.closeTimer) {
      state.activity.closeTimer = setTimeout(() => stopActivityStream(), 2000);
    }
  } catch (error) {
    setStatus(`activity: ${error.message}`);
  }
}

function collectActivityTree(events, rootRunId) {
  const runIds = state.activity.runIds;
  const sessionIds = state.activity.sessionIds;
  runIds.add(rootRunId);
  let changed = true;
  while (changed) {
    changed = false;
    for (const event of events) {
      const data = event.data || {};
      if (
        event.type === "run.delegated" &&
        (runIds.has(data.parentRunId) || runIds.has(event.runId)) &&
        data.childRunId &&
        !runIds.has(data.childRunId)
      ) {
        runIds.add(data.childRunId);
        changed = true;
      }
      if (
        event.runId &&
        event.parentRunId &&
        runIds.has(event.parentRunId) &&
        !runIds.has(event.runId)
      ) {
        runIds.add(event.runId);
        changed = true;
      }
      if (
        event.type === "session.spawned" &&
        data.sessionId &&
        !sessionIds.has(data.sessionId) &&
        (runIds.has(event.runId) || sessionIds.has(data.parentSessionId))
      ) {
        sessionIds.add(data.sessionId);
        if (event.runId) state.activity.sessionByRun.set(event.runId, data.sessionId);
        changed = true;
      }
      if (
        event.sessionId &&
        (runIds.has(event.runId) || sessionIds.has(event.sessionId)) &&
        !sessionIds.has(event.sessionId)
      ) {
        sessionIds.add(event.sessionId);
        changed = true;
      }
    }
  }
}

function ingestActivity(event) {
  const activity = state.activity;
  if (!activity) return;
  const id = String(event.id ?? "");
  if (!id || activity.seen.has(id)) return;
  activity.seen.add(id);
  // The server already scopes the stream to the selected session tree.

  const data = event.data || {};
  let belongs = Boolean(event.runId && activity.runIds.has(event.runId));
  if (!event.runId) belongs = true;
  if (
    event.parentRunId &&
    activity.runIds.has(event.parentRunId) &&
    event.runId
  ) {
    activity.runIds.add(event.runId);
    belongs = true;
  }
  if (
    event.type === "run.delegated" &&
    (activity.runIds.has(data.parentRunId) || activity.runIds.has(event.runId))
  ) {
    if (data.childRunId) activity.runIds.add(data.childRunId);
    belongs = true;
  }
  if (
    event.type === "session.spawned" &&
    (activity.runIds.has(event.runId) || activity.sessionIds.has(data.parentSessionId))
  ) {
    if (data.sessionId) activity.sessionIds.add(data.sessionId);
    if (event.runId && data.sessionId) activity.sessionByRun.set(event.runId, data.sessionId);
    belongs = true;
  }
  if (event.sessionId && activity.sessionIds.has(event.sessionId)) belongs = true;
  if (!belongs) return;
  activity.events.push(event);
  applyActivityEvent(event);
  activity.cursor = Math.max(activity.cursor, Number(id) || 0);
  activity.lastEventAt = Date.now();
  if (
    event.runId === activity.rootRunId &&
    ["run.completed", "run.failed", "run.cancelled"].includes(event.type)
  ) {
    activity.terminal = true;
    activity.collapsed = !activity.expandedRoot;
  }
  renderActivity();
}

function activityLaneKey(event) {
  if (event.sessionId) return `session:${event.sessionId}`;
  const mapped = event.runId ? state.activity.sessionByRun.get(event.runId) : undefined;
  if (mapped) return `session:${mapped}`;
  if (event.runId) return `run:${event.runId}`;
  return `run:${state.activity.rootRunId}`;
}

function activityParentKey(event) {
  const data = event.data || {};
  if (event.sessionId) {
    if (data.parentSessionId) return `session:${data.parentSessionId}`;
    if (event.parentRunId) return `run:${event.parentRunId}`;
    return `run:${state.activity.rootRunId}`;
  }
  if (event.runId && event.runId !== state.activity.rootRunId) {
    return `run:${event.parentRunId || state.activity.rootRunId}`;
  }
  return null;
}

function ensureActivityLane(key, patch) {
  let lane = state.activity.lanes.get(key);
  if (!lane) {
    lane = {
      key,
      parentKey: patch.parentKey ?? null,
      runId: patch.runId,
      sessionId: patch.sessionId,
      agentId: patch.agentId,
      mode: patch.mode,
      status: "running",
      startedAt: patch.startedAt,
      endedAt: null,
      steps: [],
      stepByKey: new Map(),
      error: null,
    };
    state.activity.lanes.set(key, lane);
    return lane;
  }
  if (!lane.parentKey && patch.parentKey) lane.parentKey = patch.parentKey;
  if (patch.agentId) lane.agentId = patch.agentId;
  if (patch.mode) lane.mode = patch.mode;
  if (!lane.runId && patch.runId) lane.runId = patch.runId;
  if (!lane.sessionId && patch.sessionId) lane.sessionId = patch.sessionId;
  if (!lane.startedAt && patch.startedAt) lane.startedAt = patch.startedAt;
  return lane;
}

function addActivityStep(lane, step) {
  const key = step.key || `${step.type}:${Math.random()}`;
  const existing = lane.stepByKey.get(key);
  if (existing) {
    Object.assign(existing, step, {
      startedAt: existing.startedAt || step.startedAt,
    });
    return existing;
  }
  const created = { ...step, key, startedAt: step.startedAt || new Date().toISOString() };
  lane.stepByKey.set(key, created);
  lane.steps.push(created);
  return created;
}

function applyActivityEvent(event) {
  const data = event.data || {};
  if (event.type === "context.usage") {
    state.contextUsage = { ...data };
    renderContextMeter();
    return;
  }
  if (event.type === "context.compacted") {
    state.lastCompaction = { ...data, at: event.createdAt };
    renderContextMeter();
  }
  const laneKey = activityLaneKey(event);
  const parentKey = activityParentKey(event);
  const agentId = event.agentId || data.childAgentId || data.agentId;
  const lane = ensureActivityLane(laneKey, {
    parentKey,
    runId: event.runId,
    sessionId: event.sessionId,
    agentId,
    mode: data.mode,
    startedAt: event.createdAt,
  });
  if (event.type === "run.delegated") {
    const childKey = `run:${data.childRunId}`;
    ensureActivityLane(childKey, {
      parentKey: laneKey,
      runId: data.childRunId,
      agentId: data.childAgentId,
      startedAt: event.createdAt,
    });
    addActivityStep(lane, {
      key: event.id,
      kind: "child",
      type: event.type,
      summary: `Delegated to ${activityAgentName(data.childAgentId)}`,
      status: "completed",
      startedAt: event.createdAt,
    });
    return;
  }
  if (event.type === "session.spawned") {
    const sessionKey = `session:${data.sessionId}`;
    const oldKey = `run:${event.runId}`;
    const oldLane = state.activity.lanes.get(oldKey);
    const sessionLane = ensureActivityLane(sessionKey, {
      parentKey: data.parentSessionId
        ? `session:${data.parentSessionId}`
        : parentKey || `run:${state.activity.rootRunId}`,
      runId: event.runId,
      sessionId: data.sessionId,
      agentId: data.agentId,
      mode: data.mode,
      startedAt: event.createdAt,
    });
    if (oldLane && oldLane.key !== sessionKey) {
      for (const step of oldLane.steps) addActivityStep(sessionLane, step);
      if (oldLane.startedAt) sessionLane.startedAt = oldLane.startedAt;
      state.activity.lanes.delete(oldLane.key);
    }
    addActivityStep(parentKey ? state.activity.lanes.get(parentKey) || lane : lane, {
      key: event.id,
      kind: "child",
      type: event.type,
      summary: `Started ${activityAgentName(data.agentId)} session`,
      status: "completed",
      startedAt: event.createdAt,
    });
    return;
  }
  switch (event.type) {
    case "context.maintained":
      addActivityStep(lane, {
        key: event.id,
        kind: "model",
        type: event.type,
        summary:
          Number(data.prunedToolOutputs) > 0
            ? `Pruned ${data.prunedToolOutputs} old tool output${Number(data.prunedToolOutputs) === 1 ? "" : "s"}`
            : "Context maintenance completed",
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "context.compacted":
      addActivityStep(lane, {
        key: event.id,
        kind: "model",
        type: event.type,
        summary: `Context compacted: ${Number(data.tokensBefore || 0).toLocaleString()} → ${Number(data.tokensAfter || 0).toLocaleString()} tokens`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "tool.requested": {
      const callId = data.callId || event.id;
      addActivityStep(lane, {
        key: `tool:${callId}`,
        kind: "tool",
        type: event.type,
        summary: `Calling ${activityToolName(data.toolName)}`,
        status: "running",
        toolName: data.toolName,
        callId,
        startedAt: event.createdAt,
      });
      break;
    }
    case "tool.completed": {
      const callId = data.callId || event.id;
      const step = lane.stepByKey.get(`tool:${callId}`);
      let detail = "";
      if (data.isError && data.result && typeof data.result === "object" && !Array.isArray(data.result)) {
        const issues = Array.isArray(data.result.issues) ? data.result.issues : [];
        detail = [data.result.error, issues[0]?.message].filter(Boolean).join(": ");
      }
      const summary = data.isError
        ? `${activityToolName(data.toolName)} failed${detail ? `: ${detail}` : ""}`
        : `${activityToolName(data.toolName)} completed`;
      if (step) {
        step.status = data.isError ? "failed" : "completed";
        step.summary = summary;
        step.endedAt = event.createdAt;
        step.durationMs = new Date(event.createdAt).getTime() - new Date(step.startedAt).getTime();
      } else {
        addActivityStep(lane, {
          key: `tool:${callId}`,
          kind: "tool",
          type: event.type,
          summary,
          status: data.isError ? "failed" : "completed",
          toolName: data.toolName,
          callId,
          startedAt: event.createdAt,
        });
      }
      break;
    }
    case "tool.denied":
    case "tool.timed_out":
    case "tool.retried": {
      const callId = data.callId || event.id;
      const step = lane.stepByKey.get(`tool:${callId}`);
      const failed = event.type !== "tool.retried";
      const summary = event.type === "tool.denied"
        ? `${activityToolName(data.toolName)} denied`
        : event.type === "tool.timed_out"
          ? `${activityToolName(data.toolName)} timed out`
          : `Retrying ${activityToolName(data.toolName)}`;
      if (step) {
        step.status = failed ? "failed" : "running";
        step.summary = summary;
      } else {
        addActivityStep(lane, {
          key: `tool:${callId}`,
          kind: "tool",
          type: event.type,
          summary,
          status: failed ? "failed" : "running",
          toolName: data.toolName,
          callId,
          startedAt: event.createdAt,
        });
      }
      break;
    }
    case "tool.catalog.loaded":
      addActivityStep(lane, {
        key: event.id,
        kind: "tool",
        type: event.type,
        summary: `Catalog loaded: ${Array.isArray(data.tools) ? data.tools.length : 0} tool${Array.isArray(data.tools) && data.tools.length === 1 ? "" : "s"}`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "tool.search":
      addActivityStep(lane, {
        key: event.id,
        kind: "tool",
        type: event.type,
        summary: `Searching tools: ${data.query || "all"}`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "tool.loaded":
      addActivityStep(lane, {
        key: event.id,
        kind: "tool",
        type: event.type,
        summary: `Loaded ${Array.isArray(data.tools) ? data.tools.length : 0} tool${Array.isArray(data.tools) && data.tools.length === 1 ? "" : "s"}`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "run.wrapup_started":
      addActivityStep(lane, {
        key: event.id,
        kind: "run",
        type: event.type,
        summary: `Wrapping up: ${wrapUpLabel(data.reason)} limit`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "approval.requested":
      lane.status = "waiting";
      addActivityStep(lane, {
        key: event.id,
        kind: "approval",
        type: event.type,
        summary: `Approval requested: ${data.request?.toolName || "tool"}`,
        status: "waiting",
        startedAt: event.createdAt,
      });
      break;
    case "approval.decided":
      addActivityStep(lane, {
        key: event.id,
        kind: "approval",
        type: event.type,
        summary: `Approval ${data.approved ? "approved" : "denied"}${data.autoReviewed ? " by auto-review" : ""}`,
        status: data.approved ? "completed" : "failed",
        startedAt: event.createdAt,
      });
      break;
    case "approval.escalated":
      addActivityStep(lane, {
        key: event.id,
        kind: "approval",
        type: event.type,
        summary: `Approval escalated${data.role ? ` to ${data.role}` : ""}`,
        status: "waiting",
        startedAt: event.createdAt,
      });
      break;
    case "approval.expired":
      lane.status = "failed";
      addActivityStep(lane, {
        key: event.id,
        kind: "approval",
        type: event.type,
        summary: "Approval expired",
        status: "failed",
        startedAt: event.createdAt,
      });
      break;
    case "run.waiting":
      lane.status = "waiting";
      addActivityStep(lane, {
        key: event.id,
        kind: "approval",
        type: event.type,
        summary: `Waiting for approval: ${data.pendingApprovals?.[0]?.toolName || "tool"}`,
        status: "waiting",
        startedAt: event.createdAt,
      });
      break;
    case "run.completed":
      lane.status = "completed";
      lane.endedAt = event.createdAt;
      addActivityStep(lane, {
        key: event.id,
        kind: "run",
        type: event.type,
        summary: "Completed",
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "run.failed":
      lane.status = "failed";
      lane.error = data.message;
      lane.endedAt = event.createdAt;
      addActivityStep(lane, {
        key: event.id,
        kind: "run",
        type: event.type,
        summary: `Failed: ${data.message || "unknown error"}`,
        status: "failed",
        startedAt: event.createdAt,
      });
      break;
    case "run.cancelled":
      lane.status = "cancelled";
      lane.endedAt = event.createdAt;
      addActivityStep(lane, {
        key: event.id,
        kind: "run",
        type: event.type,
        summary: `Cancelled${data.reason ? `: ${data.reason}` : ""}`,
        status: "cancelled",
        startedAt: event.createdAt,
      });
      break;
    case "run.handoff":
      lane.status = "completed";
      lane.endedAt = event.createdAt;
      addActivityStep(lane, {
        key: event.id,
        kind: "child",
        type: event.type,
        summary: `Handed off to ${activityAgentName(data.toAgentId)}`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "context.retrieval":
      addActivityStep(lane, {
        key: event.id,
        kind: "knowledge",
        type: event.type,
        summary:
          Number(data.knowledgeCount) > 0
            ? `Retrieved ${data.knowledgeCount} knowledge passage${Number(data.knowledgeCount) === 1 ? "" : "s"}`
            : "No knowledge evidence found",
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "context.retrieval_failed":
      addActivityStep(lane, {
        key: event.id,
        kind: "knowledge",
        type: event.type,
        summary: `Knowledge retrieval failed${data.reason ? `: ${data.reason}` : ""}`,
        status: "failed",
        startedAt: event.createdAt,
      });
      break;
    case "session.status": {
      const status = String(data.status || "running");
      lane.status = status === "closed" ? "completed" : status;
      if (["completed", "failed", "cancelled", "closed"].includes(status)) {
        lane.endedAt = event.createdAt;
      }
      break;
    }
    case "session.question":
      addActivityStep(lane, {
        key: event.id,
        kind: "child",
        type: event.type,
        summary: `Asked: ${data.message?.content || "question"}`,
        status: "completed",
        startedAt: event.createdAt,
        question: true,
      });
      break;
    case "session.answer":
      addActivityStep(lane, {
        key: event.id,
        kind: "child",
        type: event.type,
        summary: `Answer: ${data.message?.content || "answer"}`,
        status: "completed",
        startedAt: event.createdAt,
        answer: true,
      });
      break;
    case "session.result":
      addActivityStep(lane, {
        key: event.id,
        kind: "child",
        type: event.type,
        summary: `Result: ${data.message?.content || "completed"}`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "session.error":
      lane.status = "failed";
      lane.error = data.message;
      lane.endedAt = event.createdAt;
      addActivityStep(lane, {
        key: event.id,
        kind: "child",
        type: event.type,
        summary: `Error: ${data.message || "session failed"}`,
        status: "failed",
        startedAt: event.createdAt,
      });
      break;
    case "session.handoff":
      addActivityStep(lane, {
        key: event.id,
        kind: "child",
        type: event.type,
        summary: `Handed off to ${activityAgentName(data.toAgentId)}`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "session.closed":
      lane.status = "completed";
      lane.endedAt = event.createdAt;
      break;
    default:
      break;
  }
}

function activityAgentName(agentId) {
  const agent = state.agents.find((item) => item.id === agentId);
  return agent?.name || (agentId ? shortId(agentId) : "Agent");
}

function activityToolName(raw) {
  const value = String(raw || "tool");
  if (value === "web_search") return "Searching the web";
  if (value === "web_fetch") return "Reading a web page";
  const connection = mcpConnectionForToolName(value);
  if (!connection) return value;
  return `${connection.name} · ${value.replace(/^mcp_[a-f0-9]{8}__/i, "")}`;
}

function activityDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function activitySeconds(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `${seconds}s` : activityDuration(ms);
}

function activityStepIcon(step) {
  if (step.question) return "?";
  if (step.answer) return "↩";
  if (step.kind === "tool") return "⚙";
  if (step.kind === "knowledge") return "▤";
  if (step.kind === "child") return "↳";
  if (step.kind === "approval") return "!";
  if (step.kind === "run") return "●";
  return "•";
}

function activityChildren(parentKey) {
  return [...state.activity.lanes.values()]
    .filter((lane) => lane.parentKey === parentKey)
    .sort((left, right) => String(left.startedAt).localeCompare(String(right.startedAt)));
}

function activityCurrentStep(lanes) {
  const steps = [];
  for (const lane of lanes) {
    for (const step of lane.steps) {
      if (step.status === "running" || step.status === "waiting") steps.push(step);
    }
  }
  steps.sort((left, right) => String(left.startedAt).localeCompare(String(right.startedAt)));
  return steps.at(-1);
}

function renderActivityStep(step, container) {
  const row = document.createElement("div");
  row.className = `activity-step ${step.status || "completed"}`;
  const icon = document.createElement("span");
  icon.className = "activity-step-icon";
  icon.textContent = activityStepIcon(step);
  const text = document.createElement("span");
  text.className = "activity-step-text";
  if (step.question) text.classList.add("activity-step-question");
  if (step.answer) text.classList.add("activity-step-answer");
  text.textContent = step.summary;
  const duration = document.createElement("span");
  duration.className = "activity-step-duration";
  const started = step.startedAt ? new Date(step.startedAt).getTime() : 0;
  const ended = step.endedAt ? new Date(step.endedAt).getTime() : 0;
  if (step.durationMs) duration.textContent = activityDuration(step.durationMs);
  else if (started && ended) duration.textContent = activityDuration(ended - started);
  row.append(icon, text, duration);
  container.append(row);
}

function renderActivityLane(lane, container, depth) {
  if (depth > 8) return;
  const expanded =
    lane.status === "running" ||
    lane.status === "waiting" ||
    state.activity.expanded.has(lane.key);
  const wrap = document.createElement("div");
  wrap.className = "activity-lane";
  wrap.classList.toggle("expanded", expanded);
  const header = document.createElement("button");
  header.type = "button";
  header.className = "activity-lane-header";
  header.setAttribute("aria-expanded", String(expanded));
  const mark = document.createElement("span");
  mark.className = "activity-lane-mark";
  mark.textContent = activityAgentName(lane.agentId).slice(0, 1).toUpperCase();
  const name = document.createElement("span");
  name.className = "activity-lane-name";
  name.textContent = activityAgentName(lane.agentId);
  header.append(mark, name);
  if (lane.mode) {
    const mode = document.createElement("span");
    mode.className = "activity-lane-mode";
    mode.textContent = lane.mode;
    header.append(mode);
  }
  const status = document.createElement("span");
  status.className = `activity-lane-status ${lane.status}`;
  status.textContent = lane.status;
  header.append(status);
  const started = lane.startedAt ? new Date(lane.startedAt).getTime() : 0;
  const ended = lane.endedAt ? new Date(lane.endedAt).getTime() : 0;
  if (started && (ended || lane.status === "running" || lane.status === "waiting")) {
    const duration = document.createElement("span");
    duration.className = "activity-lane-duration";
    duration.textContent = activityDuration((ended || Date.now()) - started);
    header.append(duration);
  }
  const chevron = document.createElement("span");
  chevron.className = "activity-lane-chevron";
  chevron.textContent = "›";
  header.append(chevron);
  header.addEventListener("click", () => {
    if (state.activity.expanded.has(lane.key)) state.activity.expanded.delete(lane.key);
    else state.activity.expanded.add(lane.key);
    renderActivity();
  });
  wrap.append(header);
  const steps = document.createElement("div");
  steps.className = "activity-lane-steps";
  for (const step of lane.steps) renderActivityStep(step, steps);
  wrap.append(steps);
  const children = document.createElement("div");
  children.className = "activity-lane-children";
  for (const child of activityChildren(lane.key)) renderActivityLane(child, children, depth + 1);
  wrap.append(children);
  container.append(wrap);
}

function renderActivity() {
  const activity = state.activity;
  const card = $("liveActivity");
  if (!activity || !activity.rootRunId) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const rootKey = `run:${activity.rootRunId}`;
  const root = ensureActivityLane(rootKey, {
    runId: activity.rootRunId,
    startedAt: activity.events[0]?.createdAt || new Date().toISOString(),
  });
  const lanes = [...activity.lanes.values()];
  const runningLanes = lanes.filter(
    (lane) => lane.status === "running" || lane.status === "waiting",
  );
  const active = !activity.terminal && runningLanes.length > 0;
  const firstEventAt = activity.events[0]?.createdAt;
  const lastEventAt = activity.events.at(-1)?.createdAt;
  if (firstEventAt) {
    const first = new Date(firstEventAt).getTime();
    const started = root.startedAt ? new Date(root.startedAt).getTime() : 0;
    if (!started || first < started) root.startedAt = firstEventAt;
  }
  if (!active && lastEventAt) {
    const last = new Date(lastEventAt).getTime();
    const ended = root.endedAt ? new Date(root.endedAt).getTime() : 0;
    if (!ended || last > ended) root.endedAt = lastEventAt;
  }
  if (active) activity.collapsed = false;
  else if (!activity.expandedRoot) activity.collapsed = true;
  const failed = root.status === "failed";
  const cancelled = root.status === "cancelled";
  card.classList.toggle("is-complete", !active && !failed && !cancelled);
  card.classList.toggle("is-failed", failed);
  card.classList.toggle("is-cancelled", cancelled);
  const started = root.startedAt ? new Date(root.startedAt).getTime() : 0;
  const ended = root.endedAt ? new Date(root.endedAt).getTime() : active ? Date.now() : 0;
  const duration = started && ended ? activityDuration(ended - started) : "";
  const workingSeconds =
    active && !runningLanes.some((lane) => lane.status === "waiting") && started
      ? activitySeconds(Date.now() - started)
      : "";
  const title = active
    ? runningLanes.some((lane) => lane.status === "waiting")
      ? `Waiting for approval${workingSeconds ? ` · ${workingSeconds}` : ""}`
      : `Working${workingSeconds ? ` · ${workingSeconds}` : ""}`
    : failed
      ? "Run failed"
      : cancelled
        ? "Run cancelled"
        : duration
          ? `Worked for ${duration}`
          : "Completed";
  $("liveActivityTitle").textContent = title;
  const stepCount = lanes.reduce((count, lane) => count + lane.steps.length, 0);
  const childCount = lanes.filter((lane) => lane.parentKey && lane.key !== rootKey).length;
  const meta = [
    stepCount ? `${stepCount} step${stepCount === 1 ? "" : "s"}` : "",
    childCount ? `${childCount} subagent${childCount === 1 ? "" : "s"}` : "",
    activity.reconnect ? "reconnecting…" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  $("liveActivityMeta").textContent = meta;
  const current = activityCurrentStep(runningLanes);
  $("liveActivityCurrent").hidden = !active;
  $("liveActivityCurrent").textContent = active
    ? current?.summary || "Thinking…"
    : "";
  const hasSteps = stepCount > 0;
  $("liveActivityToggle").hidden = !hasSteps;
  $("liveActivityToggle").textContent = activity.collapsed ? "Show steps" : "Hide steps";
  $("liveActivityToggle").setAttribute("aria-expanded", String(!activity.collapsed));
  const container = $("liveActivityLanes");
  container.replaceChildren();
  if (!activity.collapsed) {
    for (const step of root.steps) renderActivityStep(step, container);
    for (const child of activityChildren(rootKey)) renderActivityLane(child, container, 1);
  }
  if (active) {
    const chat = $("chatScroll");
    if (chat.scrollHeight - chat.scrollTop - chat.clientHeight < 120) scrollToBottom();
    container.scrollTop = container.scrollHeight;
  }
}

function scrollToBottom() {
  const container = $("chatScroll");
  container.scrollTop = container.scrollHeight;
}

function updateUrl(conversationId, options = {}) {
  const url = new URL(location.href);
  const view = options.view ?? state.view;
  if (state.scope.projectId) url.searchParams.set("project", state.scope.projectId);
  else url.searchParams.delete("project");
  if (state.scope.environmentId) url.searchParams.set("env", state.scope.environmentId);
  else url.searchParams.delete("env");
  const agentId = ["evaluations", "workflows", "inboxes", "developers"].includes(view) ? null : state.agent?.id;
  if (agentId) url.searchParams.set("agent", agentId);
  else url.searchParams.delete("agent");
  if (conversationId) url.searchParams.set("session", conversationId);
  else url.searchParams.delete("session");
  if (options.applicationId) url.searchParams.set("application", options.applicationId);
  else if (view !== "applications") url.searchParams.delete("application");
  if (options.connectionId) url.searchParams.set("connection", options.connectionId);
  else if (view !== "applications") url.searchParams.delete("connection");
  if (view === "evaluations") {
    url.searchParams.set("view", "evaluations");
    if (options.evalRun) url.searchParams.set("evalRun", options.evalRun);
    else url.searchParams.delete("evalRun");
    if (options.evalSuite) url.searchParams.set("evalSuite", options.evalSuite);
    else url.searchParams.delete("evalSuite");
    if (options.evalAgent) url.searchParams.set("evalAgent", options.evalAgent);
    else url.searchParams.delete("evalAgent");
  } else {
    url.searchParams.delete("evalRun");
    url.searchParams.delete("evalSuite");
    url.searchParams.delete("evalAgent");
  }
  if (view === "workflows") {
    url.searchParams.set("view", "workflows");
    if (options.workflowId) url.searchParams.set("workflowId", options.workflowId);
    else url.searchParams.delete("workflowId");
    if (options.workflowTab) url.searchParams.set("workflowTab", options.workflowTab);
    else url.searchParams.delete("workflowTab");
    if (options.runId) url.searchParams.set("runId", options.runId);
    else url.searchParams.delete("runId");
  } else {
    url.searchParams.delete("workflowId");
    url.searchParams.delete("workflowTab");
    url.searchParams.delete("runId");
  }
  if (view === "inboxes") {
    url.searchParams.set("view", "inboxes");
    if (options.inboxTab) url.searchParams.set("inboxTab", options.inboxTab);
    else url.searchParams.delete("inboxTab");
    if (options.interactionId) url.searchParams.set("interaction", options.interactionId);
    else url.searchParams.delete("interaction");
    if (options.approvalId) url.searchParams.set("approval", options.approvalId);
    else url.searchParams.delete("approval");
  } else {
    url.searchParams.delete("inboxTab");
    url.searchParams.delete("interaction");
    url.searchParams.delete("approval");
  }
  if (view === "operations") {
    url.searchParams.set("view", "operations");
    if (options.operation) url.searchParams.set("opsOperation", options.operation);
    else url.searchParams.delete("opsOperation");
    if (options.incidentType) url.searchParams.set("opsType", options.incidentType);
    else url.searchParams.delete("opsType");
    if (options.query) url.searchParams.set("opsQ", options.query);
    else url.searchParams.delete("opsQ");
  } else {
    url.searchParams.delete("opsOperation");
    url.searchParams.delete("opsType");
    url.searchParams.delete("opsQ");
  }
  if (
    view === "home" ||
    view === "applications" ||
    view === "evaluations" ||
    view === "workflows" ||
    view === "inboxes" ||
    view === "operations" ||
    view === "developers"
  ) {
    url.searchParams.set("view", view);
  } else {
    url.searchParams.delete("view");
  }
  history.replaceState({}, "", url);
}

async function refreshConversation({ scroll = false } = {}) {
  if (!state.conversation) return;
  const epoch = state.scopeEpoch;
  const payload = await api("GET", `/v1/sessions/${state.conversation.id}?limit=100`);
  if (epoch !== state.scopeEpoch) return;
  state.conversation = payload.session;
  state.chatModel = payload.session.model || agentDefaultModel();
  renderChatModel();
  state.messages = payload.messages || [];
  state.oldestSequence = state.messages[0]?.sequence ?? null;
  if (
    state.assistantDraft?.messageId &&
    state.messages.some((message) => message.id === state.assistantDraft.messageId)
  ) {
    state.assistantDraft = null;
  }
  if (!state.run && payload.latestRun) {
    state.run = payload.latestRun;
    state.runId = state.run.id;
  }
  renderHeaderTitle();
  renderMessages({ scroll });
  renderConversations();
}

function startPolling() {
  stopPolling();
  if (!state.runId) return;
  pollRunOnce().catch((error) => toast(error.message));
  state.pollTimer = setInterval(() => {
    pollRunOnce().catch((error) => toast(error.message));
  }, 750);
}

function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

function settleActivityFromRun(run) {
  const activity = state.activity;
  if (!activity || !run) return;
  const status =
    run.status === "failed" ? "failed" : run.status === "cancelled" ? "cancelled" : "completed";
  const endedAt = run.updated_at || new Date().toISOString();
  activity.terminal = true;
  for (const lane of activity.lanes.values()) {
    if (lane.status === "running" || lane.status === "waiting") lane.status = status;
    if (!lane.endedAt) lane.endedAt = endedAt;
  }
  const root = activity.rootRunId ? activity.lanes.get(`run:${activity.rootRunId}`) : null;
  if (root) {
    root.status = status;
    root.endedAt = endedAt;
  }
}

async function pollRunOnce() {
  if (!state.runId) return;
  const epoch = state.scopeEpoch;
  const runId = state.runId;
  const payload = await api("GET", `/v1/runs/${runId}`);
  if (epoch !== state.scopeEpoch) return;
  state.run = payload.run;
  if (
    payload.run.status === "failed" &&
    payload.run.error?.code === "MCP_AUTH_REQUIRED" &&
    !state.mcpReconnectNotified
  ) {
    state.mcpReconnectNotified = true;
    const connection = state.mcpConnections.find(
      (item) => item.id === payload.run.error.connectionId,
    );
    toast(`Reconnect ${connection?.name || "the MCP tool"} in Settings → Tools.`);
  }
  renderRun();
  await refreshConversation();
  if (state.activityOpen) await loadActivity({ quiet: true });
  if (TERMINAL_RUN.includes(payload.run.status)) {
    stopPolling();
    stopRunStream();
    if (payload.run.status === "failed" || payload.run.status === "cancelled") {
      state.assistantDraft = null;
      renderMessages();
    }
    if (state.activity) {
      settleActivityFromRun(payload.run);
      state.activity.collapsed = !state.activity.expandedRoot;
      renderActivity();
      if (state.activity.source) {
        state.activity.closeTimer = setTimeout(() => stopActivityStream(), 1500);
      }
    }
    await loadConversations(state.agent?.id);
    const agentId = state.agent?.id;
    if (agentId) {
      setTimeout(() => {
        if (state.agent?.id === agentId) void loadConversations(agentId);
      }, 1200);
    }
  }
}

async function newConversation() {
  state.mcpReconnectNotified = false;
  if (!state.agent) {
    toast("Choose an agent first.");
    return null;
  }
  const created = await api("POST", "/v1/sessions", {
    agentId: state.agent.id,
    ...(state.chatModel ? { model: state.chatModel } : {}),
  });
  state.deploymentId = created.deploymentId || state.deploymentId;
  await loadConversations(state.agent.id);
  await selectConversation(created.id);
  setStatus(`chat ${shortId(created.id)} ready`);
  $("message").focus();
  return created.id;
}

async function sendMessage() {
  if (isRunActive()) return;
  const content = $("message").value.trim();
  if (!content) return;
  state.mcpReconnectNotified = false;
  if (!state.agent) {
    openAgentDialog("create");
    return;
  }
  if (!state.conversation) {
    await newConversation();
    if (!state.conversation) return;
  }
  $("message").value = "";
  autosize();
  try {
    const epoch = state.scopeEpoch;
    const conversationId = state.conversation.id;
    const result = await api("POST", `/v1/sessions/${conversationId}/messages`, {
      content,
      ...(state.chatModel ? { model: state.chatModel } : {}),
    });
    if (epoch !== state.scopeEpoch) return;
    state.runId = result.runId;
    state.run = { id: result.runId, status: result.runStatus || "accepted", pending_approvals: [] };
    state.assistantDraft = null;
    renderRun();
    setStatus(`run ${shortId(result.runId)}: ${state.run.status}`);
    await refreshConversation({ scroll: true });
    void startActivityStream(state.conversation.id, result.runId);
    if (TERMINAL_RUN.includes(state.run.status)) {
      stopRunStream();
      await loadActivity({ quiet: true });
      await loadConversations(state.agent?.id);
      const agentId = state.agent?.id;
      if (agentId) {
        setTimeout(() => {
          if (state.agent?.id === agentId) void loadConversations(agentId);
        }, 1200);
      }
    } else {
      startRunStream(result.runId);
      startPolling();
    }
  } catch (error) {
    toast(error.message);
    setStatus(`error: ${error.message}`);
  }
}

const APPROVAL_MODE_LABELS = {
  ask: "Ask for approval",
  auto: "Approve for me",
  full: "Full access",
  custom: "Custom",
};
const APPROVAL_SCOPE_LABELS = {
  session: "This session",
  conversation: "This conversation",
  agent: "This agent",
  connection: "This connection",
  tool: "This tool",
  target: "This target",
  always: "Always",
};

function approvalModeLabel(mode) {
  return APPROVAL_MODE_LABELS[mode] || APPROVAL_MODE_LABELS.ask;
}

function renderApprovalMode() {
  const mode = state.approvalMode || "ask";
  const label = approvalModeLabel(mode);
  $("approvalModeLabel").textContent = label;
  $("approvalModeDot").dataset.mode = mode;
  const locked = Boolean(state.approvalLocked);
  $("approvalModeButton").disabled = locked;
  $("approvalModeButton").title = locked
    ? "Approval mode is locked by your organization."
    : "Approval mode";
  $("approvalModeLocked").hidden = !locked;
  for (const option of document.querySelectorAll("[data-approval-mode]")) {
    const selected = option.dataset.approvalMode === mode;
    option.classList.toggle("selected", selected);
    option.setAttribute("aria-checked", selected ? "true" : "false");
  }
}

async function loadApprovalPolicy() {
  if (!state.authenticated) return;
  try {
    const payload = await api("GET", "/v1/approval-policies");
    const rows = payload.policies || [];
    const conversationId = state.conversation?.id;
    const agentId = state.agent?.id;
    const row =
      rows.find((item) => item.scope_type === "session" && item.scope_id === conversationId) ||
      rows.find((item) => item.scope_type === "agent" && item.scope_id === agentId) ||
      rows.find((item) => item.scope_type === "org") ||
      null;
    state.approvalPolicy = row;
    const lockedOrg = rows.find((item) => item.scope_type === "org" && item.locked === true);
    state.approvalLocked = Boolean(lockedOrg);
    const lockedRow = lockedOrg || null;
    const agentMode = state.agentDetail?.versions?.[0]?.config?.approvalPolicy?.mode;
    state.approvalMode = lockedRow?.mode || row?.mode || agentMode || "ask";
    renderApprovalMode();
  } catch {
    renderApprovalMode();
  }
}

function closeApprovalModeMenu() {
  $("approvalModeMenu").hidden = true;
  $("approvalModeButton").setAttribute("aria-expanded", "false");
}

function toggleApprovalModeMenu() {
  const menu = $("approvalModeMenu");
  const open = menu.hidden;
  menu.hidden = !open;
  $("approvalModeButton").setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    $("approvalModeDefault").checked = false;
    renderApprovalMode();
  }
}

async function persistApprovalPolicy(scopeType, scopeId, mode, rules, autoReview) {
  const payload = {
    scopeType,
    scopeId,
    mode,
    rules: Array.isArray(rules) ? rules : [],
    ...(autoReview ? { autoReview } : {}),
  };
  await api("PUT", "/v1/approval-policies", payload);
}

async function applyApprovalMode(mode, rules) {
  if (state.approvalLocked) {
    toast("Approval mode is locked by your organization.");
    return;
  }
  const scope = state.conversation
    ? { type: "session", id: state.conversation.id }
    : state.agent
      ? { type: "agent", id: state.agent.id }
      : null;
  if (!scope) {
    toast("Choose an agent or conversation first.");
    return;
  }
  const effectiveRules = rules ?? state.approvalPolicy?.rules ?? [];
  const autoReview = state.approvalPolicy?.auto_review ?? undefined;
  await persistApprovalPolicy(scope.type, scope.id, mode, effectiveRules, autoReview);
  if ($("approvalModeDefault").checked && scope.type === "session" && state.agent) {
    await persistApprovalPolicy("agent", state.agent.id, mode, effectiveRules, autoReview);
  }
  state.approvalMode = mode;
  state.approvalPolicy = {
    ...(state.approvalPolicy || {}),
    scope_type: scope.type,
    scope_id: scope.id,
    mode,
    rules: effectiveRules,
  };
  renderApprovalMode();
  closeApprovalModeMenu();
  toast(`Approval mode: ${approvalModeLabel(mode)}`);
}

async function selectApprovalMode(mode) {
  if (mode === "custom") {
    closeApprovalModeMenu();
    openCustomPolicyDialog();
    return;
  }
  try {
    await applyApprovalMode(mode);
  } catch (error) {
    toast(error.message);
  }
}

function openCustomPolicyDialog() {
  const rules = state.approvalPolicy?.rules ?? [];
  $("customPolicyRules").value = JSON.stringify(rules, null, 2);
  $("customPolicyStatus").textContent = "";
  $("customPolicyDialog").showModal();
}

async function saveCustomPolicy() {
  let rules;
  try {
    rules = JSON.parse($("customPolicyRules").value || "[]");
    if (!Array.isArray(rules)) throw new Error("Rules must be a JSON array.");
  } catch (error) {
    $("customPolicyStatus").textContent = error.message;
    return;
  }
  try {
    await applyApprovalMode("custom", rules);
    $("customPolicyDialog").close();
  } catch (error) {
    $("customPolicyStatus").textContent = error.message;
  }
}

function approvalRisk(risk) {
  return ["read", "write", "destructive", "external", "financial", "admin"].includes(risk)
    ? risk
    : "write";
}

function approvalSourceLabel(source) {
  return {
    mcp: "MCP",
    http: "HTTP",
    builtin: "Built-in",
    custom: "Custom",
    delegation: "Delegation",
    handoff: "Handoff",
  }[source] || source || "Custom";
}

function approvalToolTitle(pending) {
  return pending.displayName || pending.toolName || "Tool call";
}

function approvalWhyText(pending, mode) {
  const parts = [];
  parts.push(`Mode: ${approvalModeLabel(mode)}.`);
  if (pending.reason) parts.push(pending.reason);
  if (pending.matchedRuleId) parts.push(`Matched rule: ${pending.matchedRuleId}.`);
  parts.push(`Risk: ${pending.risk || "write"}.`);
  return parts.join(" ");
}

async function decideApproval(requestId, approved, scope, editedArguments) {
  if (!requestId) {
    return decideWithRun(approved);
  }
  const decision = {
    requestId,
    approved,
    scope: scope || "once",
    ...(editedArguments ? { editedArguments } : {}),
    ...(approved ? {} : { reason: "Denied in the workspace" }),
  };
  try {
    const payload = await api("POST", "/v1/approvals/decide", { decisions: [decision] });
    const result = payload.results?.[0];
    setStatus(`approval ${result?.status || (approved ? "approved" : "denied")}`);
    await pollRunOnce();
    if (isRunActive()) startPolling();
    await refreshApprovalsBadge();
    if (!$("approvalsDialog").open) startPolling();
  } catch (error) {
    toast(error.message);
    await refreshApprovalsBadge();
  }
}

async function decideWithRun(approved) {
  if (!state.runId) return;
  try {
    const payload = await api("POST", `/v1/runs/${state.runId}/approve`, {
      approved,
      ...(approved ? {} : { reason: "Denied in the workspace" }),
    });
    setStatus(`run ${shortId(state.runId)}: ${payload.status}`);
    await pollRunOnce();
    startPolling();
    await refreshApprovalsBadge();
  } catch (error) {
    toast(error.message);
  }
}

async function decideAllApprovals(approved) {
  const pendings = state.run?.pending_approvals || [];
  if (pendings.length === 0) return;
  const decisions = pendings.map((pending) => ({
    requestId: pending.requestId || pending.opId,
    approved,
    scope: "once",
    ...(approved ? {} : { reason: "Denied in the workspace" }),
  }));
  try {
    await api("POST", "/v1/approvals/decide", { decisions });
    setStatus(`run ${shortId(state.runId)}: ${approved ? "approved" : "denied"} ${decisions.length} action${decisions.length === 1 ? "" : "s"}`);
    await pollRunOnce();
    startPolling();
    await refreshApprovalsBadge();
  } catch (error) {
    toast(error.message);
  }
}

function buildApprovalCard(pending, index) {
  const mode = state.approvalMode || "ask";
  const requestId = pending.requestId || pending.opId;
  const risk = approvalRisk(pending.risk);
  const connection = mcpConnectionForToolName(pending.toolName);
  const card = document.createElement("section");
  card.className = "approval-card";
  card.dataset.requestId = requestId;
  card.dataset.risk = risk;

  const head = document.createElement("div");
  head.className = "approval-card-head";
  const title = document.createElement("div");
  title.className = "approval-card-title";
  const kicker = document.createElement("strong");
  kicker.textContent = index === 0 ? "Approval needed" : `Approval needed (${index + 1})`;
  const action = document.createElement("div");
  action.className = "approval-card-action";
  action.textContent = approvalToolTitle(pending);
  const sub = document.createElement("div");
  sub.className = "approval-card-sub";
  sub.textContent = [connection?.name, pending.target].filter(Boolean).join(" · ") || "Tool call";
  title.append(kicker, action, sub);
  const badges = document.createElement("div");
  badges.className = "approval-card-badges";
  const source = document.createElement("span");
  source.className = "approval-pill source";
  source.dataset.source = pending.source || "custom";
  source.textContent = approvalSourceLabel(pending.source);
  const riskBadge = document.createElement("span");
  riskBadge.className = `approval-pill risk-${risk}`;
  riskBadge.dataset.risk = risk;
  riskBadge.textContent = risk;
  badges.append(source, riskBadge);
  if (pending.target) {
    const target = document.createElement("span");
    target.className = "approval-pill";
    target.textContent = pending.target;
    badges.appendChild(target);
  }
  head.append(title, badges);

  const why = document.createElement("div");
  why.className = "approval-card-why";
  why.textContent = approvalWhyText(pending, mode);

  const args = document.createElement("details");
  const argsSummary = document.createElement("summary");
  argsSummary.textContent = "Arguments";
  const pre = document.createElement("pre");
  pre.textContent = JSON.stringify(pending.arguments || {}, null, 2);
  args.append(argsSummary, pre);

  const explanation = document.createElement("details");
  const explanationSummary = document.createElement("summary");
  explanationSummary.textContent = "Why am I seeing this?";
  const explanationBody = document.createElement("p");
  explanationBody.className = "approval-card-sub";
  explanationBody.textContent =
    `${pending.toolName} is ${risk} risk from ${approvalSourceLabel(pending.source)}. ` +
    approvalWhyText(pending, mode);
  explanation.append(explanationSummary, explanationBody);

  const actions = document.createElement("div");
  actions.className = "approval-card-actions";
  const deny = document.createElement("button");
  deny.type = "button";
  deny.className = "btn secondary";
  deny.dataset.action = "deny";
  deny.textContent = "Deny";
  deny.addEventListener("click", () => decideApproval(requestId, false));

  const allowOnce = document.createElement("button");
  allowOnce.type = "button";
  allowOnce.className = "btn primary";
  allowOnce.dataset.action = "allow-once";
  allowOnce.textContent = "Allow once";
  allowOnce.addEventListener("click", () => decideApproval(requestId, true, "once"));

  const scopeWrap = document.createElement("span");
  scopeWrap.className = "approval-scope-wrap";
  const scopeSelect = document.createElement("select");
  scopeSelect.className = "approval-scope";
  scopeSelect.setAttribute("aria-label", "Approval scope");
  const scopes = (pending.scopes || ["once"]).filter((scope) => scope !== "once");
  if (scopes.length === 0) scopes.push("always");
  for (const scope of scopes) {
    const option = document.createElement("option");
    option.value = scope;
    option.textContent = APPROVAL_SCOPE_LABELS[scope] || scope;
    scopeSelect.appendChild(option);
  }
  const allowScope = document.createElement("button");
  allowScope.type = "button";
  allowScope.className = "btn secondary";
  allowScope.dataset.action = "allow-scope";
  allowScope.textContent = "Always allow";
  allowScope.addEventListener("click", () =>
    decideApproval(requestId, true, scopeSelect.value),
  );
  scopeWrap.append(scopeSelect, allowScope);

  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "btn secondary";
  edit.dataset.action = "edit";
  edit.textContent = "Edit arguments";
  const editWrap = document.createElement("div");
  editWrap.className = "approval-edit";
  editWrap.hidden = true;
  const editArea = document.createElement("textarea");
  editArea.setAttribute("aria-label", "Edited arguments");
  editArea.value = JSON.stringify(pending.arguments || {}, null, 2);
  const editActions = document.createElement("div");
  editActions.className = "approval-edit-actions";
  const saveEdit = document.createElement("button");
  saveEdit.type = "button";
  saveEdit.className = "btn primary";
  saveEdit.dataset.action = "allow-edited";
  saveEdit.textContent = "Allow with edits";
  saveEdit.addEventListener("click", async () => {
    let parsed;
    try {
      parsed = JSON.parse(editArea.value || "{}");
    } catch {
      toast("Arguments must be valid JSON.");
      return;
    }
    await decideApproval(requestId, true, "once", parsed);
  });
  const cancelEdit = document.createElement("button");
  cancelEdit.type = "button";
  cancelEdit.className = "btn secondary";
  cancelEdit.textContent = "Cancel";
  cancelEdit.addEventListener("click", () => {
    editWrap.hidden = true;
  });
  editActions.append(saveEdit, cancelEdit);
  editWrap.append(editArea, editActions);
  edit.addEventListener("click", () => {
    editWrap.hidden = !editWrap.hidden;
    if (!editWrap.hidden) editArea.focus();
  });

  actions.append(deny, allowOnce, scopeWrap, edit);
  card.append(head, why, args, explanation, actions, editWrap);
  return card;
}

function renderApprovalCards() {
  const container = $("inlineApprovals");
  container.replaceChildren();
  const waiting = state.run && WAITING_RUN.includes(state.run.status);
  const pendings = waiting ? state.run.pending_approvals || [] : [];
  container.hidden = pendings.length === 0;
  if (pendings.length === 0) return;
  if (pendings.length > 1) {
    const bulk = document.createElement("div");
    bulk.className = "approval-card-actions";
    const approveAll = document.createElement("button");
    approveAll.type = "button";
    approveAll.className = "btn primary";
    approveAll.textContent = `Approve all ${pendings.length}`;
    approveAll.addEventListener("click", () => decideAllApprovals(true));
    const denyAll = document.createElement("button");
    denyAll.type = "button";
    denyAll.className = "btn secondary";
    denyAll.textContent = "Deny all";
    denyAll.addEventListener("click", () => decideAllApprovals(false));
    const inbox = document.createElement("button");
    inbox.type = "button";
    inbox.className = "btn secondary";
    inbox.textContent = "Open inbox";
    inbox.addEventListener("click", () => openApprovalsInbox("pending"));
    bulk.append(approveAll, denyAll, inbox);
    container.appendChild(bulk);
  }
  pendings.forEach((pending, index) => {
    container.appendChild(buildApprovalCard(pending, index));
  });
}

async function refreshApprovalsBadge() {
  try {
    const payload = await api("GET", "/v1/approvals?status=pending&limit=200");
    const count = Array.isArray(payload.approvals) ? payload.approvals.length : 0;
    const badge = $("approvalsBadge");
    badge.textContent = String(count);
    badge.hidden = count === 0;
    return count;
  } catch {
    return 0;
  }
}

function openApprovalsInbox(tab = "pending") {
  state.approvalsTab = tab;
  $("approvalsStatus").textContent = "";
  $("approvalsDialog").showModal();
  void loadApprovals();
}

async function loadApprovals() {
  const tab = state.approvalsTab || "pending";
  $("approvalsTabPending").classList.toggle("active", tab === "pending");
  $("approvalsTabHistory").classList.toggle("active", tab === "history");
  $("approvalsToolbar").hidden = tab !== "pending";
  state.approvalsSelected = new Set();
  try {
    const risk = state.approvalsRisk ? `&risk=${encodeURIComponent(state.approvalsRisk)}` : "";
    const payload = await api("GET", `/v1/approvals?status=${tab === "pending" ? "pending" : "history"}&limit=200${risk}`);
    state.approvalsCache = payload.approvals || [];
    renderApprovals();
  } catch (error) {
    $("approvalsStatus").textContent = error.message;
  }
}

function approvalStatusClass(status) {
  return ["pending", "approved", "denied", "expired"].includes(status) ? status : "pending";
}

function renderApprovals() {
  const list = $("approvalsList");
  list.replaceChildren();
  const rows = state.approvalsCache || [];
  const pendingTab = (state.approvalsTab || "pending") === "pending";
  if (rows.length === 0) {
    const empty = document.createElement("p");
    empty.className = "dialog-note";
    empty.textContent = pendingTab ? "No pending approvals." : "No approval history yet.";
    list.appendChild(empty);
    $("approvalsStatus").textContent = "";
    updateApprovalSelection();
    return;
  }
  for (const approval of rows) {
    const row = document.createElement("div");
    row.className = "approval-row";
    row.dataset.approvalId = approval.id;
    const head = document.createElement("div");
    head.className = "approval-row-head";
    const title = document.createElement("div");
    title.className = "approval-row-title";
    if (pendingTab) {
      const check = document.createElement("input");
      check.type = "checkbox";
      check.className = "approval-select";
      check.value = approval.id;
      check.addEventListener("change", () => {
        if (check.checked) state.approvalsSelected.add(approval.id);
        else state.approvalsSelected.delete(approval.id);
        updateApprovalSelection();
      });
      title.appendChild(check);
    }
    const name = document.createElement("strong");
    name.textContent = approval.display_name || approval.tool_name || "Tool call";
    title.appendChild(name);
    const pill = document.createElement("span");
    pill.className = `approval-pill approval-status-pill ${approvalStatusClass(approval.status)}`;
    pill.textContent = approval.status;
    const risk = document.createElement("span");
    risk.className = `approval-pill risk-${approvalRisk(approval.risk)}`;
    risk.textContent = approval.risk || "write";
    head.append(title, pill);

    const meta = document.createElement("div");
    meta.className = "approval-row-meta";
    const parts = [
      approval.agent_name || "Agent",
      approval.session_id ? `chat ${shortId(approval.session_id)}` : "",
      approval.run_id ? `run ${shortId(approval.run_id)}` : "",
      approval.created_at ? relativeTime(approval.created_at) : "",
    ].filter(Boolean);
    meta.textContent = parts.join(" · ");

    const actions = document.createElement("div");
    actions.className = "approval-row-actions";
    if (pendingTab) {
      const allow = document.createElement("button");
      allow.type = "button";
      allow.className = "btn primary";
      allow.dataset.action = "inbox-allow";
      allow.textContent = "Allow once";
      allow.addEventListener("click", () =>
        decideInboxApproval([approval.request_id], true),
      );
      const deny = document.createElement("button");
      deny.type = "button";
      deny.className = "btn secondary";
      deny.dataset.action = "inbox-deny";
      deny.textContent = "Deny";
      deny.addEventListener("click", () =>
        decideInboxApproval([approval.request_id], false),
      );
      actions.append(allow, deny);
    } else {
      const details = document.createElement("div");
      details.className = "approval-row-meta";
      const decision = [
        approval.decision_scope ? `scope ${approval.decision_scope}` : "",
        approval.decided_by ? `by ${shortId(approval.decided_by)}` : "",
        approval.auto_reviewed ? "auto-reviewed" : "",
        approval.decision_reason || approval.reason || "",
      ].filter(Boolean);
      details.textContent = decision.join(" · ");
      row.appendChild(details);
    }
    const open = document.createElement("button");
    open.type = "button";
    open.className = "btn secondary";
    open.textContent = "Open";
    open.addEventListener("click", () => {
      $("approvalsDialog").close();
      if (approval.session_id) void selectConversation(approval.session_id);
    });
    actions.appendChild(open);
    row.append(head, meta, actions);
    list.appendChild(row);
  }
  $("approvalsStatus").textContent = `${rows.length} ${pendingTab ? "pending" : "historical"} approval${rows.length === 1 ? "" : "s"}`;
  updateApprovalSelection();
}

function updateApprovalSelection() {
  const count = state.approvalsSelected?.size || 0;
  $("approvalsApproveSelected").disabled = count === 0;
  $("approvalsDenySelected").disabled = count === 0;
  $("approvalsSelectAll").checked = count > 0 && count === (state.approvalsCache || []).length;
}

async function decideInboxApproval(requestIds, approved) {
  const ids = (requestIds || []).filter(Boolean);
  if (ids.length === 0) return;
  const decisions = ids.map((requestId) => ({
    requestId,
    approved,
    scope: "once",
    ...(approved ? {} : { reason: "Denied in the approval inbox" }),
  }));
  try {
    await api("POST", "/v1/approvals/decide", { decisions });
    state.approvalsSelected = new Set();
    await loadApprovals();
    await refreshApprovalsBadge();
    await loadConversations();
    toast(`${approved ? "Approved" : "Denied"} ${ids.length} action${ids.length === 1 ? "" : "s"}`);
  } catch (error) {
    $("approvalsStatus").textContent = error.message;
  }
}

async function decideSelectedApprovals(approved) {
  const ids = [...(state.approvalsSelected || [])];
  const rows = state.approvalsCache || [];
  const requestIds = rows
    .filter((row) => ids.includes(row.id))
    .map((row) => row.request_id);
  await decideInboxApproval(requestIds, approved);
}

async function cancelRun() {
  if (!state.runId) return;
  try {
    await api("POST", `/v1/runs/${state.runId}/cancel`, { reason: "Cancelled in the workspace" });
    if (state.activity) {
      state.activity.terminal = true;
      state.activity.collapsed = true;
      state.activity.expandedRoot = false;
      renderActivity();
    }
    await pollRunOnce();
    setStatus(`run ${shortId(state.runId)}: cancelled`);
  } catch (error) {
    toast(error.message);
  }
}

async function loadOlder() {
  if (!state.conversation || !state.oldestSequence) return;
  const payload = await api(
    "GET",
    `/v1/sessions/${state.conversation.id}?limit=100&before=${state.oldestSequence}`,
  );
  const older = payload.messages || [];
  if (older.length === 0) {
    $("loadOlder").hidden = true;
    return;
  }
  state.oldestSequence = older[0]?.sequence ?? state.oldestSequence;
  const container = $("chatScroll");
  const previousHeight = container.scrollHeight;
  state.messages = [...older, ...state.messages];
  renderMessages();
  container.scrollTop = container.scrollHeight - previousHeight;
}

function showAgentTab(tab) {
  for (const button of document.querySelectorAll(".agent-tab")) {
    const active = button.dataset.agentTab === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  }
  for (const panel of document.querySelectorAll(".agent-panel")) {
    panel.hidden = panel.dataset.agentPanel !== tab;
  }
}

const DEFAULT_INSTRUCTIONS =
  "You are a helpful assistant. Your job is to help the user with their request. Be clear, direct, and concise.";
const DEFAULT_TUNING = [
  "- Reply in the user's language.",
  "- Keep answers concise unless the user asks for detail.",
  "- Use a direct, friendly tone.",
  "- Use the user's timezone for dates and times.",
].join("\n");

function populateAgentRole(config, isNew) {
  $("instructions").value = config.instructions || (isNew ? DEFAULT_INSTRUCTIONS : "");
  $("agentTuning").value = config.tuning || (isNew ? DEFAULT_TUNING : "");
}

let agentModelMenu = null;
let chatModelMenu = null;

async function loadModels() {
  if (state.models.length > 0) return state.models;
  try {
    const payload = await api("GET", "/v1/models");
    state.models = Array.isArray(payload.models) ? payload.models : [];
    state.modelsCurrent = payload.current || "";
  } catch {
    state.models = [];
    state.modelsCurrent = "";
  }
  agentModelMenu?.refresh();
  chatModelMenu?.refresh();
  renderChatModel();
  return state.models;
}

function modelLabel(model) {
  return model.name ? `${model.name} — ${model.id}` : model.id;
}

function createModelMenu({ button, menu, search, options, label, allowCustom = false, onSelect, onCustom }) {
  let selected = "";
  let query = "";

  const instance = {
    get selected() {
      return selected;
    },
    setSelected(value) {
      selected = String(value || "");
      updateLabel();
    },
    refresh() {
      render();
    },
    open() {
      menu.hidden = false;
      button.setAttribute("aria-expanded", "true");
      search.value = "";
      query = "";
      render();
      setTimeout(() => search.focus(), 10);
    },
    close() {
      menu.hidden = true;
      button.setAttribute("aria-expanded", "false");
    },
    toggle() {
      if (menu.hidden) instance.open();
      else instance.close();
    },
  };

  function updateLabel() {
    label.textContent = selected || "Choose model";
    button.title = selected ? `Model: ${selected}` : "Choose model";
  }

  function render() {
    options.innerHTML = "";
    const needle = query.trim().toLowerCase();
    const matches = state.models.filter(
      (model) =>
        !needle ||
        model.id.toLowerCase().includes(needle) ||
        String(model.name || "").toLowerCase().includes(needle),
    );
    const selectedInList = matches.some((model) => model.id === selected);
    if (selected && !selectedInList && (!needle || selected.toLowerCase().includes(needle))) {
      const current = state.models.find((model) => model.id === selected);
      options.appendChild(optionRow(current || { id: selected }, true));
    }
    const free = matches.filter((model) => model.free);
    const paid = matches.filter((model) => !model.free);
    if (free.length > 0) appendGroup("Free", free);
    if (paid.length > 0) appendGroup("Paid", paid);
    if (free.length === 0 && paid.length === 0 && !allowCustom) {
      const empty = document.createElement("div");
      empty.className = "muted-text";
      empty.textContent = needle ? `No model matches “${query.trim()}”.` : "No models available.";
      options.appendChild(empty);
    }
    if (allowCustom) {
      const custom = document.createElement("button");
      custom.type = "button";
      custom.className = "provider-option";
      custom.dataset.modelId = "__custom__";
      const name = document.createElement("span");
      name.className = "provider-option-name";
      name.textContent = "Custom model…";
      custom.appendChild(name);
      custom.addEventListener("click", () => {
        instance.close();
        onCustom?.();
      });
      options.appendChild(custom);
    }
  }

  function appendGroup(name, models) {
    const group = document.createElement("div");
    group.className = "provider-option-group";
    group.textContent = name;
    options.appendChild(group);
    for (const model of models) options.appendChild(optionRow(model));
  }

  function optionRow(model, current = false) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "provider-option" + (model.id === selected ? " active" : "");
    row.dataset.modelId = model.id;
    const name = document.createElement("span");
    name.className = "provider-option-name";
    name.textContent = modelLabel(model);
    row.appendChild(name);
    if (model.contextLength) {
      const context = document.createElement("small");
      context.className = "provider-option-context";
      context.textContent = `${formatTokenCount(model.contextLength)} ctx`;
      row.appendChild(context);
    }
    if (current || model.free) {
      const tag = document.createElement("small");
      tag.textContent = current ? "current" : "free";
      row.appendChild(tag);
    }
    row.addEventListener("click", () => {
      instance.setSelected(model.id);
      instance.close();
      onSelect?.(model.id);
    });
    return row;
  }

  button.addEventListener("click", (event) => {
    event.stopPropagation();
    instance.toggle();
  });
  button.addEventListener("keydown", (event) => {
    if (event.key === "Escape") instance.close();
  });
  search.addEventListener("input", () => {
    query = search.value;
    render();
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape") instance.close();
  });
  updateLabel();
  return instance;
}

function agentDefaultModel() {
  return (
    state.agentDetail?.versions?.[0]?.config?.model?.model ||
    state.provider?.model ||
    state.modelsCurrent ||
    ""
  );
}

function renderChatModel() {
  const model = state.chatModel || state.conversation?.model || agentDefaultModel();
  state.chatModel = model;
  chatModelMenu?.setSelected(model);
  $("chatModelButton").disabled = !state.agent;
  $("chatModelButton").title = model ? `Model: ${model}` : "Choose model";
}

async function selectChatModel(model) {
  const value = String(model || "").trim();
  if (!value) return;
  state.chatModel = value;
  chatModelMenu?.setSelected(value);
  if (!state.conversation) return;
  const conversationId = state.conversation.id;
  try {
    await api("PATCH", `/v1/sessions/${conversationId}`, { model: value });
    if (state.conversation?.id === conversationId) state.conversation.model = value;
  } catch (error) {
    toast(error.message);
  }
}

function useChatCustomModel() {
  const value = $("chatModelCustomInput").value.trim();
  if (!value) return;
  $("chatModelCustom").hidden = true;
  $("chatModelCustomInput").value = "";
  chatModelMenu?.setSelected(value);
  void selectChatModel(value);
}

function bindModelMenus() {
  agentModelMenu = createModelMenu({
    button: $("modelPickerButton"),
    menu: $("modelPickerMenu"),
    search: $("modelSearch"),
    options: $("modelOptions"),
    label: $("modelPickerLabel"),
    allowCustom: true,
    onSelect: (model) => {
      $("model").value = model;
      $("model").hidden = true;
    },
    onCustom: () => {
      $("model").hidden = false;
      $("model").value = "";
      $("model").focus();
      $("modelPickerLabel").textContent = "Custom model";
    },
  });
  chatModelMenu = createModelMenu({
    button: $("chatModelButton"),
    menu: $("chatModelMenu"),
    search: $("chatModelSearch"),
    options: $("chatModelOptions"),
    label: $("chatModelLabel"),
    allowCustom: true,
    onSelect: (model) => {
      $("chatModelCustom").hidden = true;
      void selectChatModel(model);
    },
    onCustom: () => {
      $("chatModelCustom").hidden = false;
      $("chatModelCustomInput").value = "";
      $("chatModelCustomInput").focus();
    },
  });
  $("chatModelCustomUse").addEventListener("click", useChatCustomModel);
  $("chatModelCustomInput").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      useChatCustomModel();
    }
  });
  $("model").addEventListener("input", () => {
    const value = $("model").value.trim();
    $("modelPickerLabel").textContent = value || "Custom model";
  });
}

function populateAgentForm(config, isNew) {
  state.dialogConfig = structuredClone(config || {});
  const cfg = state.dialogConfig;
  populateAgentRole(cfg, isNew);
  const currentModel = cfg.model?.model || state.provider?.model || state.modelsCurrent || "";
  $("model").value = currentModel;
  $("model").hidden = true;
  $("modelPickerLabel").textContent = currentModel || "Choose model";
  agentModelMenu?.setSelected(currentModel);
  loadModels().then(() => {
    const value = $("model").value.trim();
    if (state.models.length === 0) {
      $("model").hidden = false;
      $("model").value = value || currentModel;
      $("modelPickerLabel").textContent = value || currentModel || "Custom model";
    } else if (!value || state.models.some((model) => model.id === value)) {
      $("model").hidden = true;
      agentModelMenu?.setSelected(value);
    } else {
      $("model").hidden = false;
      $("model").value = value;
      $("modelPickerLabel").textContent = value;
    }
  });
  $("agentFallbackModels").value = (cfg.model?.fallbacks || [])
    .map((entry) => (typeof entry === "string" ? entry : entry?.model))
    .filter(Boolean)
    .join(", ");
  $("maxTurns").value = cfg.limits?.maxTurns ?? "";
  $("maxTotalTokens").value = cfg.limits?.maxTotalTokens ?? "";
  $("toolMode").value = cfg.toolMode || "auto";
  $("maxLoadedTools").value = cfg.maxLoadedTools ?? "";
  const contextPolicy = cfg.contextPolicy || {};
  $("agentContextWindow").value = contextPolicy.contextWindow ?? "";
  $("agentCostWindowRatio").value =
    contextPolicy.costWindowRatio !== undefined
      ? Math.round(contextPolicy.costWindowRatio * 100)
      : "";
  $("agentCompactAt").value =
    contextPolicy.compactAtRatio !== undefined
      ? Math.round(contextPolicy.compactAtRatio * 100)
      : "";
  $("agentKeepRecentTokens").value = contextPolicy.keepRecentTokens ?? "";
  $("agentSummaryMaxTokens").value = contextPolicy.summaryMaxTokens ?? "";
  $("agentMaxToolResultTokens").value = contextPolicy.maxToolResultTokens ?? "";
  $("agentWebAccess").checked = Boolean(
    Array.isArray(cfg.builtinTools) && cfg.builtinTools.includes("web_search"),
  );
  loadWebSearch()
    .then(() => renderAgentWebSearchCards())
    .catch((error) => {
      if ($("agentWebSearchStatus")) $("agentWebSearchStatus").textContent = error.message;
    });
  // renderToolChoices preserves the checked DOM state across re-renders
  // (so background MCP refreshes cannot discard in-dialog selections).
  // Clear the container first so a newly opened dialog starts from this
  // agent's config snapshot instead of the previous dialog's checkboxes.
  $("agentToolsList").replaceChildren();
  renderToolChoices();
  renderDelegationChoices();
  if (state.dialogMode === "edit") renderAgentKnowledgeChoices();
}

function openAgentDialog(mode) {
  state.dialogMode = mode;
  const editing = mode === "edit" && state.agent && state.agentDetail;
  const config = editing ? structuredClone(state.agentDetail.versions?.[0]?.config || {}) : {};
  state.agentDraft = null;
  state.agentDraftLocalConfig = null;
  $("agentDialogTitle").textContent = editing ? `Configure ${state.agent.name}` : "New agent";
  $("agentName").value = editing ? state.agent.name : "";
  populateAgentForm(config, !editing);
  $("createAgent").textContent = editing ? "Save draft" : "Create agent";
  $("publishAgentDraft").hidden = !editing;
  $("agentDraftTab").hidden = !editing;
  $("agentDialogNote").textContent = editing
    ? "Edits save to a draft. Production is unchanged until you publish and activate."
    : "The agent is deployed and ready to chat.";
  $("agentKnowledgeTab").hidden = !editing;
  $("agentDraftConflict").hidden = true;
  setAgentDraftStatus("");
  renderAgentDraftMeta();
  showAgentTab("basics");
  if (editing) {
    renderAgentKnowledgeChoices();
    loadAgentKnowledgeBases()
      .then(() => renderAgentKnowledgeChoices())
      .catch((error) => setAgentKnowledgeStatus(error.message));
    void loadAgentDraftForDialog();
  } else {
    updateAgentKnowledgeSummary();
  }
  state.agentDialogDirty = false;
  if (!$("agentDialog").open) $("agentDialog").showModal();
  setTimeout(() => $("agentName").focus(), 10);
}

function closeAgentDialog() {
  state.agentDialogDirty = false;
  if ($("agentDialog").open) $("agentDialog").close();
}

function mcpAuthLabel(type) {
  if (type === "oauth") return "OAuth";
  if (type === "bearer") return "API key";
  return "No authentication";
}

function mcpStatusBadge(status) {
  const span = document.createElement("span");
  span.className = `mcp-status mcp-status-${String(status || "pending").replace(/[^a-z_]/g, "")}`;
  span.textContent = String(status || "pending").replace(/_/g, " ");
  return span;
}

function mcpEntryFor(connection) {
  if (!connection) return undefined;
  return (
    state.mcpCatalogue.find((entry) => entry.id === connection.catalogue_id) ||
    state.mcpCatalogue.find(
      (entry) => String(entry.name).toLowerCase() === String(connection.name).toLowerCase(),
    )
  );
}

function mcpIconNode(value) {
  const span = document.createElement("span");
  span.className = "mcp-icon";
  const entry = value?.catalogue_id !== undefined ? mcpEntryFor(value) : value;
  if (value?.icon_data) {
    const image = document.createElement("img");
    image.src = value.icon_data;
    image.alt = "";
    span.append(image);
    return span;
  }
  span.textContent = entry?.icon?.text || String(value?.name || "?").slice(0, 1).toUpperCase();
  span.style.background = entry?.icon?.color || "#6b7280";
  return span;
}

function setMcpStatus(text) {
  $("mcpToolsStatus").textContent = text || "";
}

function setMcpDetailStatus(text) {
  $("mcpDetailStatusMessage").textContent = text || "";
}

async function loadMcp() {
  try {
    const [catalogue, connections] = await Promise.all([
      api("GET", "/v1/mcp/catalogue"),
      api("GET", "/v1/mcp/connections"),
    ]);
    state.mcpCatalogue = catalogue.entries || [];
    state.mcpConnections = connections.connections || [];
    await loadTools().catch(() => undefined);
    renderMcp();
  } catch (error) {
    state.mcpCatalogue = [];
    state.mcpConnections = [];
    renderMcp();
    setMcpStatus(error.message);
  }
}

function renderMcp() {
  const count = state.mcpConnections.length;
  $("mcpConnectedCount").textContent = String(count);
  $("mcpTabCatalogue").classList.toggle("active", state.mcpTab === "catalogue");
  $("mcpTabCatalogue").setAttribute("aria-selected", String(state.mcpTab === "catalogue"));
  $("mcpTabConnected").classList.toggle("active", state.mcpTab === "connected");
  $("mcpTabConnected").setAttribute("aria-selected", String(state.mcpTab === "connected"));
  $("mcpCatalogueView").hidden = state.mcpTab !== "catalogue";
  $("mcpConnectedView").hidden = state.mcpTab !== "connected";
  if (state.mcpTab === "catalogue") renderMcpCatalogue();
  else renderMcpConnected();
}

function mcpCatalogueCard(entry) {
  const card = document.createElement("article");
  card.className = "mcp-card";
  card.append(mcpIconNode(entry));
  const body = document.createElement("div");
  body.className = "mcp-card-body";
  const title = document.createElement("div");
  title.className = "mcp-card-title";
  title.textContent = entry.name;
  if (entry.requiresSetup) {
    const badge = document.createElement("span");
    badge.className = "mcp-setup-badge";
    badge.textContent = "Setup required";
    title.append(badge);
  }
  const description = document.createElement("p");
  description.className = "mcp-card-description";
  description.textContent = entry.description;
  const meta = document.createElement("div");
  meta.className = "mcp-card-meta";
  meta.append(
    document.createTextNode(entry.category),
    document.createTextNode(" · "),
    document.createTextNode(mcpAuthLabel(entry.auth)),
  );
  body.append(title, description, meta);
  const actions = document.createElement("div");
  actions.className = "mcp-card-actions";
  if (entry.connection) {
    actions.append(mcpStatusBadge(entry.connection.status));
    const details = document.createElement("button");
    details.type = "button";
    details.className = "text-button";
    details.textContent = "Details";
    details.addEventListener("click", () => void openMcpDetail(entry.connection.id));
    actions.append(details);
  } else {
    const connect = document.createElement("button");
    connect.type = "button";
    connect.className = "btn primary";
    connect.textContent = entry.requiresSetup ? "Set up" : "Connect";
    connect.addEventListener("click", () => {
      if (entry.requiresSetup) openMcpConnectionDialog(entry);
      else void connectCatalogueEntry(entry);
    });
    actions.append(connect);
  }
  card.append(body, actions);
  return card;
}

function renderMcpCatalogue() {
  const container = $("mcpCatalogueView");
  container.replaceChildren();
  const search = state.mcpSearch.trim().toLowerCase();
  const entries = state.mcpCatalogue.filter(
    (entry) =>
      !search ||
      String(entry.name).toLowerCase().includes(search) ||
      String(entry.description).toLowerCase().includes(search) ||
      String(entry.category).toLowerCase().includes(search),
  );
  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "mcp-empty";
    const title = document.createElement("h3");
    const body = document.createElement("p");
    if (search) {
      title.textContent = "No tools match that search";
      body.textContent = "Try a different name or add a custom MCP server.";
      const clear = document.createElement("button");
      clear.type = "button";
      clear.className = "btn secondary";
      clear.textContent = "Clear search";
      clear.addEventListener("click", () => {
        resetMcpSearch();
        renderMcpCatalogue();
        $("mcpSearch").focus();
      });
      empty.append(title, body, clear);
    } else {
      title.textContent = "No tools in the catalogue yet";
      body.textContent = "Add a custom MCP server to get started.";
      empty.append(title, body);
    }
    container.append(empty);
    return;
  }
  const categories = new Map();
  for (const entry of entries) {
    const list = categories.get(entry.category) || [];
    list.push(entry);
    categories.set(entry.category, list);
  }
  for (const [category, list] of categories) {
    const section = document.createElement("section");
    section.className = "mcp-catalogue-section";
    const heading = document.createElement("h4");
    heading.className = "mcp-section-title";
    heading.textContent = category;
    const grid = document.createElement("div");
    grid.className = "mcp-grid";
    for (const entry of list) grid.append(mcpCatalogueCard(entry));
    section.append(heading, grid);
    container.append(section);
  }
}

function mcpConnectedCard(connection) {
  const card = document.createElement("article");
  card.className = "mcp-connected-card";
  card.append(mcpIconNode(connection));
  const body = document.createElement("div");
  body.className = "mcp-card-body";
  const title = document.createElement("div");
  title.className = "mcp-card-title";
  title.textContent = connection.name;
  title.append(mcpStatusBadge(connection.status));
  const url = document.createElement("div");
  url.className = "mcp-card-description";
  url.textContent = connection.server_url;
  const meta = document.createElement("div");
  meta.className = "mcp-card-meta";
  meta.textContent = `${mcpAuthLabel(connection.auth_type)} · ${connection.tool_count} tool${connection.tool_count === 1 ? "" : "s"}`;
  body.append(title, url, meta);
  if (connection.last_error) {
    const error = document.createElement("div");
    error.className = "form-error";
    error.textContent = connection.last_error;
    body.append(error);
  }
  const actions = document.createElement("div");
  actions.className = "mcp-connected-actions";
  if (connection.auth_type === "oauth" && connection.status !== "connected") {
    const reconnect = document.createElement("button");
    reconnect.type = "button";
    reconnect.className = "btn secondary";
    reconnect.textContent = "Reconnect";
    reconnect.addEventListener("click", () => void startMcpOAuth(connection.id));
    actions.append(reconnect);
  }
  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.className = "btn secondary";
  refresh.textContent = "Refresh tools";
  refresh.addEventListener("click", () => void discoverMcp(connection.id));
  const details = document.createElement("button");
  details.type = "button";
  details.className = "btn secondary";
  details.textContent = "Details";
  details.addEventListener("click", () => void openMcpDetail(connection.id));
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "text-button danger";
  remove.textContent = "Delete";
  remove.addEventListener("click", () => void deleteMcp(connection.id));
  actions.append(refresh, details, remove);
  card.append(body, actions);
  return card;
}

function renderMcpConnected() {
  const container = $("mcpConnectedView");
  container.replaceChildren();
  if (state.mcpConnections.length === 0) {
    const empty = document.createElement("div");
    empty.className = "mcp-empty";
    empty.innerHTML = "<h3>No connections yet</h3><p>Connect a tool from the catalogue or add a custom MCP server.</p>";
    container.append(empty);
    return;
  }
  for (const connection of state.mcpConnections) container.append(mcpConnectedCard(connection));
}

async function connectCatalogueEntry(entry) {
  setMcpStatus(`Connecting ${entry.name}…`);
  try {
    const created = await api("POST", "/v1/mcp/connections", {
      name: entry.name,
      description: entry.description,
      serverUrl: entry.serverUrl,
      authType: entry.auth,
      catalogueId: entry.id,
      transport: "streamable_http",
    });
    await loadMcp();
    if (entry.auth === "oauth") {
      await startMcpOAuth(created.connection.id);
    } else if (created.connection.status === "connected") {
      setMcpStatus(`Connected ${entry.name}.`);
      toast(`Connected ${entry.name}.`);
    } else {
      setMcpStatus(created.connection.last_error || `Could not connect ${entry.name}.`);
    }
  } catch (error) {
    if (error.code === "MCP_CLIENT_REGISTRATION_REQUIRED") {
      await loadMcp();
      const connection = state.mcpConnections.find((item) => item.catalogue_id === entry.id);
      openMcpConnectionDialog(entry, connection);
      const callback = error.details?.callbackUrl;
      if (callback) $("mcpOAuthCallback").textContent = callback;
      $("mcpConnectionStatus").textContent = callback
        ? `${error.message} Callback URL: ${callback}`
        : error.message;
      return;
    }
    setMcpStatus(error.message);
  }
}

async function startMcpOAuth(id) {
  setMcpStatus("Starting authorization…");
  try {
    const result = await api("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/oauth/start`);
    if (result.authorizationUrl) {
      window.location.assign(result.authorizationUrl);
      return;
    }
    await loadMcp();
    setMcpStatus("Connected.");
    toast("MCP connection authorized.");
  } catch (error) {
    if (error.code === "MCP_CLIENT_REGISTRATION_REQUIRED") {
      await loadMcp();
      const connection = state.mcpConnections.find((item) => item.id === id);
      openMcpConnectionDialog(mcpEntryFor(connection), connection);
      const callback = error.details?.callbackUrl;
      if (callback) $("mcpOAuthCallback").textContent = callback;
      $("mcpConnectionStatus").textContent = callback
        ? `${error.message} Callback URL: ${callback}`
        : error.message;
      return;
    }
    setMcpStatus(error.message);
  }
}

async function discoverMcp(id) {
  setMcpStatus("Discovering tools…");
  try {
    await api("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/discover`);
    await loadMcp();
    setMcpStatus("Tools refreshed.");
    toast("MCP tools refreshed.");
    if ($("mcpDetailDialog").open) await openMcpDetail(id);
  } catch (error) {
    setMcpStatus(error.message);
  }
}

function parseMcpHeaders(value) {
  const headers = {};
  for (const line of String(value || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf(":");
    if (index <= 0) throw new Error("Header lines must use Name: value");
    headers[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
  }
  return headers;
}

function mcpConnectionForToolName(name) {
  const match = String(name || "").match(/^mcp_([a-f0-9]{8})__/i);
  if (!match) return undefined;
  return state.mcpConnections.find((connection) =>
    connection.id.replace(/-/g, "").toLowerCase().startsWith(match[1].toLowerCase()),
  );
}

function renderMcpIconPreview() {
  const preview = $("mcpIconPreview");
  preview.replaceChildren();
  preview.classList.toggle("mcp-icon-placeholder", !state.mcpIconData);
  if (state.mcpIconData) {
    const image = document.createElement("img");
    image.src = state.mcpIconData;
    image.alt = "";
    preview.append(image);
    preview.style.background = "transparent";
    $("mcpIconClear").hidden = false;
  } else {
    preview.textContent = "+";
    preview.style.background = "";
    $("mcpIconClear").hidden = true;
  }
}

function updateMcpAuthFields() {
  const auth = $("mcpAuthType").value;
  $("mcpBearerField").hidden = auth !== "bearer";
  $("mcpOAuthFields").hidden = auth !== "oauth";
}

function openMcpConnectionDialog(entry, connection) {
  state.mcpDialogCatalogueId = entry?.id ?? connection?.catalogue_id ?? null;
  state.mcpDialogConnectionId = connection?.id ?? null;
  state.mcpIconData = connection?.icon_data ?? null;
  $("mcpConnectionTitle").textContent = connection
    ? `Authorize ${connection.name}`
    : entry
      ? `Connect ${entry.name}`
      : "Add custom MCP server";
  $("mcpName").value = connection?.name ?? entry?.name ?? "";
  $("mcpDescription").value = connection?.description ?? entry?.description ?? "";
  $("mcpServerUrl").value = connection?.server_url ?? entry?.serverUrl ?? "";
  $("mcpAuthType").value = connection?.auth_type ?? entry?.auth ?? "oauth";
  $("mcpScope").value = connection?.auth_config?.scope ?? entry?.scopes?.join(" ") ?? "";
  $("mcpClientId").value = connection?.auth_config?.clientId ?? "";
  $("mcpClientSecret").value = "";
  $("mcpBearerToken").value = "";
  $("mcpHeaders").value = "";
  $("mcpOAuthSetupNote").textContent = entry?.setupNote ?? "";
  const callbackUrl = connection?.oauth_callback_url;
  $("mcpOAuthCallback").textContent = callbackUrl || "Shown after the connection is created";
  $("mcpOAuthAdvanced").open = Boolean(
    connection?.auth_type === "oauth" || entry?.registration === "pre_registered",
  );
  $("mcpRisk").checked = false;
  $("mcpConnectionStatus").textContent = "";
  $("mcpConnectionSubmit").textContent = connection ? "Save and authorize" : "Create connection";
  const locked = Boolean(connection);
  $("mcpName").disabled = locked;
  $("mcpServerUrl").disabled = locked;
  $("mcpAuthType").disabled = locked;
  updateMcpAuthFields();
  renderMcpIconPreview();
  openDialog("mcpConnectionDialog");
}

async function submitMcpConnection(event) {
  event?.preventDefault();
  const name = $("mcpName").value.trim();
  const serverUrl = $("mcpServerUrl").value.trim();
  const authType = $("mcpAuthType").value;
  if (!name || !serverUrl) {
    $("mcpConnectionStatus").textContent = "Name and server URL are required.";
    return;
  }
  if (!$("mcpRisk").checked) {
    $("mcpConnectionStatus").textContent = "Acknowledge the custom MCP risk before continuing.";
    return;
  }
  const clientId = $("mcpClientId").value.trim();
  const clientSecret = $("mcpClientSecret").value;
  const scope = $("mcpScope").value.trim();
  let headers;
  try {
    headers = parseMcpHeaders($("mcpHeaders").value);
  } catch (error) {
    $("mcpConnectionStatus").textContent = error.message;
    return;
  }
  if (state.mcpDialogConnectionId) {
    try {
      await api("PATCH", `/v1/mcp/connections/${encodeURIComponent(state.mcpDialogConnectionId)}/oauth/client`, {
        ...(clientId ? { clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
        ...(scope ? { scope } : {}),
      });
      await startMcpOAuth(state.mcpDialogConnectionId);
    } catch (error) {
      $("mcpConnectionStatus").textContent = error.message;
    }
    return;
  }
  if (authType === "bearer" && !$("mcpBearerToken").value.trim()) {
    $("mcpConnectionStatus").textContent = "Enter a bearer token.";
    return;
  }
  try {
    const created = await api("POST", "/v1/mcp/connections", {
      name,
      description: $("mcpDescription").value.trim(),
      serverUrl,
      authType,
      transport: "streamable_http",
      ...(state.mcpDialogCatalogueId ? { catalogueId: state.mcpDialogCatalogueId } : {}),
      ...(state.mcpIconData ? { iconData: state.mcpIconData } : {}),
      ...(authType === "bearer" ? { token: $("mcpBearerToken").value.trim() } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(authType === "oauth"
        ? {
            ...(scope ? { scope } : {}),
            ...(clientId ? { clientId } : {}),
            ...(clientSecret ? { clientSecret } : {}),
          }
        : {}),
    });
    closeDialog("mcpConnectionDialog");
    await loadMcp();
    if (authType === "oauth") {
      await startMcpOAuth(created.connection.id);
    } else if (created.connection.status === "connected") {
      setMcpStatus(`Connected ${name}.`);
      toast(`Connected ${name}.`);
    } else {
      setMcpStatus(created.connection.last_error || `Could not connect ${name}.`);
    }
    if ($("agentDialog").open) renderToolChoices();
  } catch (error) {
    $("mcpConnectionStatus").textContent = error.message;
  }
}

function renderMcpDetailTools(tools) {
  const container = $("mcpDetailTools");
  container.replaceChildren();
  if (!tools || tools.length === 0) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "No tools discovered yet. Use Refresh tools.";
    container.append(empty);
    return;
  }
  for (const tool of tools) {
    const item = document.createElement("div");
    item.className = "mcp-tool-item";
    const title = document.createElement("div");
    title.className = "mcp-tool-title";
    title.textContent = tool.title || tool.name;
    const annotations = tool.annotations || {};
    if (annotations.readOnlyHint) {
      const badge = document.createElement("span");
      badge.className = "mcp-tool-badge";
      badge.textContent = "Read-only";
      title.append(badge);
    }
    if (annotations.destructiveHint) {
      const badge = document.createElement("span");
      badge.className = "mcp-tool-badge mcp-tool-badge-destructive";
      badge.textContent = "Destructive";
      title.append(badge);
    } else if (annotations.readOnlyHint === false) {
      const badge = document.createElement("span");
      badge.className = "mcp-tool-badge mcp-tool-badge-write";
      badge.textContent = "Can change data";
      title.append(badge);
    }
    const description = document.createElement("p");
    description.className = "mcp-tool-description";
    description.textContent = tool.description || tool.name;
    item.append(title, description);
    container.append(item);
  }
}

async function openMcpDetail(id) {
  let connection;
  try {
    const payload = await api("GET", `/v1/mcp/connections/${encodeURIComponent(id)}`);
    connection = payload.connection;
  } catch (error) {
    setMcpStatus(error.message);
    return;
  }
  if (!connection) return;
  state.mcpDetailId = connection.id;
  state.mcpDetailConnection = connection;
  $("mcpDetailTitle").textContent = connection.name;
  $("mcpDetailUrl").textContent = connection.server_url;
  $("mcpDetailAuth").textContent = mcpAuthLabel(connection.auth_type);
  $("mcpDetailStatus").replaceChildren(mcpStatusBadge(connection.status));
  const oauth = connection.auth_type === "oauth";
  $("mcpDetailCallbackRow").hidden = !oauth;
  $("mcpDetailCallback").textContent = oauth
    ? connection.oauth_callback_url || "Unavailable"
    : "";
  $("mcpDetailError").textContent = connection.last_error || "";
  $("mcpDetailStatusMessage").textContent = "";
  renderMcpDetailTools(connection.tools || []);
  $("mcpDetailConfigure").hidden = !oauth;
  $("mcpDetailReconnect").hidden = !oauth;
  $("mcpDetailDisconnect").hidden = connection.auth_type === "none";
  openDialog("mcpDetailDialog");
}

async function refreshMcpDetail() {
  if (!state.mcpDetailId) return;
  try {
    const payload = await api("GET", `/v1/mcp/connections/${encodeURIComponent(state.mcpDetailId)}`);
    const index = state.mcpConnections.findIndex((item) => item.id === state.mcpDetailId);
    if (index >= 0) state.mcpConnections[index] = payload.connection;
    await openMcpDetail(state.mcpDetailId);
    renderMcp();
  } catch (error) {
    setMcpDetailStatus(error.message);
  }
}

async function disconnectMcp(id) {
  try {
    await api("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/oauth/disconnect`);
    await loadMcp();
    await refreshMcpDetail();
    toast("MCP credentials cleared.");
  } catch (error) {
    setMcpDetailStatus(error.message);
  }
}

async function deleteMcp(id) {
  try {
    const result = await api("DELETE", `/v1/mcp/connections/${encodeURIComponent(id)}`);
    await loadMcp();
    if (result.disabled) {
      setMcpDetailStatus(
        `Connection disabled because ${result.references} agent binding${result.references === 1 ? "" : "s"} still reference it.`,
      );
      await refreshMcpDetail();
    } else {
      closeDialog("mcpDetailDialog");
      toast("MCP connection deleted.");
    }
    if ($("agentDialog").open) renderToolChoices();
  } catch (error) {
    setMcpDetailStatus(error.message);
  }
}

function resetMcpSearch() {
  state.mcpSearch = "";
  const input = $("mcpSearch");
  if (input) input.value = "";
}

async function openToolsSettings() {
  if (!state.authenticated) return;
  resetMcpSearch();
  openSystem("tools");
  await loadMcp();
}

async function handleMcpCallback() {
  const params = new URLSearchParams(window.location.search);
  const result = params.get("mcp");
  if (!result) return;
  if (result === "connected") {
    toast(`Connected ${params.get("name") || "MCP server"}.`);
  } else {
    toast(`MCP connection failed: ${params.get("message") || "unknown error"}`);
  }
  for (const key of ["mcp", "message", "connection", "name"]) params.delete(key);
  const query = params.toString();
  window.history.replaceState({}, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
  await loadMcp().catch(() => undefined);
}

function renderToolChoices() {
  const container = $("agentToolsList");
  // Preserve the user's in-dialog selections across re-renders (e.g. an MCP
  // refresh completing while the agent dialog is open): once choices have
  // been rendered, the DOM checkboxes are the source of truth, not the
  // dialogConfig snapshot taken when the dialog opened.
  const renderedInputs = container ? container.querySelectorAll("input") : [];
  const selected = new Set(
    renderedInputs.length > 0
      ? [...container.querySelectorAll("input:checked")].map((input) => input.value)
      : state.dialogConfig.toolIds || [],
  );
  container.replaceChildren();
  const mcpTools = state.tools.filter(
    (tool) => tool.kind === "mcp" || tool.config?.mcp?.connectionId,
  );
  const otherTools = state.tools.filter(
    (tool) => tool.kind !== "mcp" && !tool.config?.mcp?.connectionId,
  );
  if (mcpTools.length === 0 && otherTools.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-text";
    empty.textContent = "No tools are registered on this server yet.";
    container.appendChild(empty);
    $("toolsSummary").textContent = "None";
    return;
  }
  if (mcpTools.length > 0) {
    const group = document.createElement("div");
    group.className = "agent-mcp-tools";
    for (const tool of mcpTools) {
      const connectionId = tool.config?.mcp?.connectionId;
      const connection = state.mcpConnections.find((item) => item.id === connectionId);
      const card = document.createElement("div");
      card.className = "agent-mcp-card";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = tool.id;
      input.checked = selected.has(tool.id);
      input.setAttribute("aria-label", `Attach ${connection?.name || tool.config?.displayName || tool.name}`);
      input.addEventListener("change", updateToolSummary);
      card.append(input, mcpIconNode(connection || tool.config?.displayName || tool));
      const body = document.createElement("div");
      body.className = "mcp-card-body";
      const title = document.createElement("div");
      title.className = "mcp-card-title";
      title.textContent = connection?.name || tool.config?.displayName || tool.name;
      if (connection) title.append(mcpStatusBadge(connection.status));
      const meta = document.createElement("div");
      meta.className = "mcp-card-meta";
      meta.textContent = connection
        ? `${connection.tool_count} tool${connection.tool_count === 1 ? "" : "s"} · ${mcpAuthLabel(connection.auth_type)}`
        : "MCP server";
      body.append(title, meta);
      if (connection) {
        const details = document.createElement("details");
        details.className = "agent-mcp-tools-list";
        const summary = document.createElement("summary");
        summary.textContent = "View tools";
        const list = document.createElement("div");
        details.append(summary, list);
        details.addEventListener("toggle", async () => {
          if (!details.open || details.dataset.loaded) return;
          details.dataset.loaded = "1";
          try {
            const payload = await api(
              "GET",
              `/v1/mcp/connections/${encodeURIComponent(connection.id)}/tools`,
            );
            const tools = payload.tools || [];
            if (tools.length === 0) {
              const empty = document.createElement("div");
              empty.className = "agent-mcp-tool";
              empty.textContent = "No tools discovered yet.";
              list.append(empty);
            } else {
              for (const item of tools) {
                const row = document.createElement("div");
                row.className = "agent-mcp-tool";
                row.textContent = item.title || item.name;
                list.append(row);
              }
            }
          } catch (error) {
            const row = document.createElement("div");
            row.className = "agent-mcp-tool";
            row.textContent = error.message;
            list.append(row);
          }
        });
        body.append(details);
        const actions = document.createElement("div");
        actions.className = "mcp-card-actions";
        const open = document.createElement("button");
        open.type = "button";
        open.className = "text-button";
        open.textContent = "Details";
        open.addEventListener("click", () => void openMcpDetail(connection.id));
        actions.append(open);
        card.append(body, actions);
      } else {
        card.append(body);
      }
      group.append(card);
    }
    container.append(group);
  }
  for (const tool of otherTools) {
    const label = document.createElement("label");
    label.className = "check-row";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = tool.id;
    input.checked = selected.has(tool.id);
    input.addEventListener("change", updateToolSummary);
    const text = document.createElement("span");
    const name = document.createElement("span");
    name.textContent = tool.config?.displayName || tool.name;
    const detail = document.createElement("span");
    detail.className = "check-sub";
    detail.textContent = `${tool.kind || "tool"}${tool.config?.description ? ` · ${tool.config.description}` : ""}`;
    text.append(name, detail);
    label.append(input, text);
    container.appendChild(label);
  }
  updateToolSummary();
}

function updateToolSummary() {
  const count = [...$("agentToolsList").querySelectorAll("input:checked")].length;
  $("toolsSummary").textContent = count > 0 ? `${count} selected` : "None";
}

function renderDelegationChoices() {
  const selected = new Set((state.dialogConfig.delegates || []).map((item) => item.agentId));
  const container = $("delegationList");
  container.innerHTML = "";
  const candidates = state.agents.filter((agent) => agent.id !== state.agent?.id);
  if (candidates.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-text";
    empty.textContent = "Create another agent to delegate work to it.";
    container.appendChild(empty);
    $("delegationSummary").textContent = "None";
    return;
  }
  for (const agent of candidates) {
    const label = document.createElement("label");
    label.className = "check-row";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = agent.id;
    input.checked = selected.has(agent.id);
    input.addEventListener("change", updateDelegationSummary);
    const text = document.createElement("span");
    text.textContent = agent.name;
    label.append(input, text);
    container.appendChild(label);
  }
  updateDelegationSummary();
}

function updateDelegationSummary() {
  const count = [...$("delegationList").querySelectorAll("input:checked")].length;
  $("delegationSummary").textContent = count > 0 ? `${count} selected` : "None";
}

function setAgentKnowledgeStatus(text) {
  $("agentKnowledgeStatus").textContent = text || "";
}

function selectedAgentKnowledgeIds() {
  return [...(state.dialogConfig.knowledgeBaseIds || [])];
}

function updateAgentKnowledgeSummary() {
  const count = selectedAgentKnowledgeIds().length;
  $("agentKnowledgeSummary").textContent = count > 0 ? `${count} attached` : "None";
}

function defaultCollection() {
  return (
    state.knowledgeBases.find((kb) => kb.is_default) ||
    state.knowledgeBases.find((kb) => String(kb.name || "").toLowerCase() === "general")
  );
}

async function refreshKnowledgeBases() {
  const payload = await api("GET", "/v1/knowledge-bases");
  state.knowledgeBases = payload.knowledgeBases || [];
  return state.knowledgeBases;
}

async function loadAgentKnowledgeBases() {
  if (state.knowledgeBases.length === 0) await refreshKnowledgeBases();
}

async function ensureDefaultCollection() {
  const existing = defaultCollection();
  if (existing) return existing;
  const payload = await api("POST", "/v1/knowledge-bases/ensure-default");
  await refreshKnowledgeBases();
  return (
    state.knowledgeBases.find((kb) => kb.id === payload.knowledgeBase.id) ||
    payload.knowledgeBase
  );
}

function knowledgeStatusBadge(kb) {
  const span = document.createElement("span");
  const status = String(kb.status || "ready").toLowerCase().replace(/[^a-z0-9_-]/g, "");
  span.className = `knowledge-status knowledge-status-${status}`;
  span.textContent = kb.status || "ready";
  return span;
}

function defaultBadge() {
  const span = document.createElement("span");
  span.className = "knowledge-status knowledge-status-default";
  span.textContent = "Default";
  return span;
}

function countLabel(count, noun) {
  const value = Number(count) || 0;
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function renderAgentKnowledgeChoices() {
  const container = $("agentKnowledgeList");
  container.replaceChildren();
  const ids = selectedAgentKnowledgeIds();
  $("agentKnowledgeEmpty").hidden = ids.length > 0;
  if (ids.length === 0) {
    updateAgentKnowledgeSummary();
    return;
  }
  for (const id of ids) {
    const kb = state.knowledgeBases.find((entry) => entry.id === id);
    if (!kb) continue;
    const row = document.createElement("div");
    row.className = "knowledge-document";
    const text = document.createElement("div");
    const name = document.createElement("div");
    name.className = "knowledge-name";
    name.textContent = kb.name;
    if (kb.is_default) name.append(" ", defaultBadge());
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.append(
      knowledgeStatusBadge(kb),
      document.createTextNode(
        ` · ${countLabel(kb.document_count, "document")} · ${countLabel(kb.chunk_count, "chunk")}`,
      ),
    );
    text.append(name, meta);
    const actions = document.createElement("div");
    actions.className = "knowledge-actions";
    const preview = document.createElement("button");
    preview.type = "button";
    preview.className = "text-button";
    preview.textContent = "Preview";
    preview.addEventListener("click", () => openKnowledgePreview(kb.id));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "text-button danger";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => {
      state.dialogConfig.knowledgeBaseIds = selectedAgentKnowledgeIds().filter(
        (entry) => entry !== id,
      );
      renderAgentKnowledgeChoices();
    });
    actions.append(preview, remove);
    row.append(text, actions);
    container.append(row);
  }
  updateAgentKnowledgeSummary();
}

function updateAttachKnowledgeFooter() {
  const save = $("attachKnowledgeSave");
  const selected = state.attachKnowledgeSelection ?? new Set();
  if (state.collectionPickerMode === "destination") {
    const chosen = [...selected][0];
    save.disabled = !chosen;
    save.textContent = "Use collection";
    $("attachKnowledgeNote").textContent = chosen
      ? "Documents will be added to this collection."
      : "Choose a collection.";
    return;
  }
  const current = new Set(selectedAgentKnowledgeIds());
  const same =
    current.size === selected.size && [...selected].every((id) => current.has(id));
  const count = selected.size;
  save.disabled = same || state.knowledgeBases.length === 0;
  save.textContent = count === 0 ? "Detach all" : `Attach selected (${count})`;
  $("attachKnowledgeNote").textContent =
    state.knowledgeBases.length === 0
      ? "Create a collection to attach."
      : same
        ? "No changes."
        : count === 0
          ? "All collections will be detached."
          : `${count} selected.`;
}

function renderAttachKnowledgeTable() {
  const empty = $("attachKnowledgeEmpty");
  const picker = $("attachKnowledgePicker");
  const tbody = $("attachKnowledgeTable");
  if (state.knowledgeBases.length === 0) {
    empty.hidden = false;
    picker.hidden = true;
    updateAttachKnowledgeFooter();
    return;
  }
  empty.hidden = true;
  picker.hidden = false;
  tbody.replaceChildren();
  const search = state.attachKnowledgeSearch.trim().toLowerCase();
  const rows = state.knowledgeBases.filter(
    (kb) =>
      !search ||
      String(kb.name || "").toLowerCase().includes(search) ||
      String(kb.description || "").toLowerCase().includes(search),
  );
  if (rows.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.className = "knowledge-empty-row";
    td.textContent = "No collections match that search.";
    tr.append(td);
    tbody.append(tr);
    updateAttachKnowledgeFooter();
    return;
  }
  const selected = state.attachKnowledgeSelection ?? new Set();
  for (const kb of rows) {
    const tr = document.createElement("tr");
    const checkCell = document.createElement("td");
    checkCell.className = "knowledge-check-cell";
    const input = document.createElement("input");
    input.type = state.collectionPickerMode === "destination" ? "radio" : "checkbox";
    input.name = "collectionChoice";
    input.checked = selected.has(kb.id);
    input.setAttribute(
      "aria-label",
      `${state.collectionPickerMode === "destination" ? "Use" : "Attach"} ${kb.name}`,
    );
    input.addEventListener("change", () => {
      if (state.collectionPickerMode === "destination") {
        state.attachKnowledgeSelection = new Set([kb.id]);
        renderAttachKnowledgeTable();
        return;
      }
      if (input.checked) selected.add(kb.id);
      else selected.delete(kb.id);
      updateAttachKnowledgeFooter();
    });
    checkCell.append(input);
    const nameCell = document.createElement("td");
    const name = document.createElement("div");
    name.className = "knowledge-name";
    name.textContent = kb.name;
    if (kb.is_default) name.append(" ", defaultBadge());
    nameCell.append(name);
    if (kb.description) {
      const description = document.createElement("div");
      description.className = "meta knowledge-description";
      description.textContent = kb.description;
      nameCell.append(description);
    }
    const updated = relativeTime(kb.updated_at);
    const details = [
      countLabel(kb.document_count, "document"),
      countLabel(kb.chunk_count, "chunk"),
    ];
    if (updated) details.push(updated === "just now" ? "updated just now" : `updated ${updated} ago`);
    const detailsLine = document.createElement("div");
    detailsLine.className = "meta knowledge-collection-meta";
    detailsLine.textContent = details.join(" · ");
    nameCell.append(detailsLine);
    const statusCell = document.createElement("td");
    statusCell.append(knowledgeStatusBadge(kb));
    const actionsCell = document.createElement("td");
    actionsCell.className = "knowledge-actions-cell";
    const preview = document.createElement("button");
    preview.type = "button";
    preview.className = "text-button";
    preview.textContent = "Preview";
    preview.addEventListener("click", () => openKnowledgePreview(kb.id));
    actionsCell.append(preview);
    tr.append(checkCell, nameCell, statusCell, actionsCell);
    tbody.append(tr);
  }
  updateAttachKnowledgeFooter();
}

async function openAttachKnowledgeDialog() {
  try {
    await refreshKnowledgeBases();
    state.collectionPickerMode = "attach";
    state.attachKnowledgeSelection = new Set(selectedAgentKnowledgeIds());
    state.attachKnowledgeSearch = "";
    $("attachKnowledgeTitle").textContent = "Attach collections";
    $("attachKnowledgeSearch").value = "";
    $("attachKnowledgeStatus").textContent = "";
    renderAttachKnowledgeTable();
    openDialog("attachKnowledgeDialog");
  } catch (error) {
    setAgentKnowledgeStatus(error.message);
  }
}

async function openCollectionDestinationPicker() {
  try {
    await refreshKnowledgeBases();
    await ensureDefaultCollection();
    state.collectionPickerMode = "destination";
    state.attachKnowledgeSelection = new Set(
      [state.uploadDestinationId || defaultCollection()?.id].filter(Boolean),
    );
    state.attachKnowledgeSearch = "";
    $("attachKnowledgeTitle").textContent = "Choose a collection";
    $("attachKnowledgeSearch").value = "";
    $("attachKnowledgeStatus").textContent = "";
    renderAttachKnowledgeTable();
    openDialog("attachKnowledgeDialog");
  } catch (error) {
    $("uploadKnowledgeStatus").textContent = error.message;
  }
}

function saveAttachKnowledge(event) {
  event?.preventDefault();
  const selected = [...(state.attachKnowledgeSelection ?? [])];
  if (state.collectionPickerMode === "destination") {
    if (!selected[0]) return;
    state.uploadDestinationId = selected[0];
    renderUploadDestination();
    closeDialog("attachKnowledgeDialog");
    return;
  }
  state.dialogConfig.knowledgeBaseIds = selected;
  renderAgentKnowledgeChoices();
  closeDialog("attachKnowledgeDialog");
  setAgentKnowledgeStatus("Collection selection updated. Save changes to apply.");
}

function knowledgeDocumentExpired(doc) {
  return Boolean(doc.expires_at && new Date(doc.expires_at).getTime() <= Date.now());
}

async function refreshKnowledgePreviewDocuments(documentId, message) {
  const kbId = state.previewKnowledgeBaseId;
  if (!kbId) return;
  try {
    const payload = await api(
      "GET",
      `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents?limit=20&includeExpired=true`,
    );
    renderKnowledgePreviewDocuments(payload.documents || []);
    if (documentId && message) {
      const escaped = window.CSS?.escape ? window.CSS.escape(documentId) : documentId;
      const node = document.querySelector(
        `#knowledgePreviewDocuments [data-document-id="${escaped}"] .knowledge-doc-status`,
      );
      if (node) node.textContent = message;
    }
  } catch (error) {
    $("knowledgePreviewDocuments").textContent = error.message;
  }
}

function renderKnowledgePreviewDocuments(documents) {
  const container = $("knowledgePreviewDocuments");
  container.replaceChildren();
  if (documents.length === 0) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "No documents you can access in this collection yet.";
    container.append(empty);
    return;
  }
  const kbId = state.previewKnowledgeBaseId;
  for (const doc of documents) {
    const expired = knowledgeDocumentExpired(doc);
    const row = document.createElement("div");
    row.className = "knowledge-document";
    row.dataset.documentId = doc.id;
    const text = document.createElement("div");
    const name = document.createElement("div");
    name.className = "knowledge-name";
    name.textContent = doc.filename;
    const meta = document.createElement("div");
    meta.className = "meta";
    const retentionText = expired
      ? "expired"
      : doc.expires_at
        ? `expires ${new Date(doc.expires_at).toLocaleDateString()}`
        : "no expiry";
    meta.textContent = `${doc.status} · v${doc.current_version} · ${Math.round((doc.size_bytes || 0) / 1024)} KB · ${retentionText}${doc.error ? ` · ${doc.error}` : ""}`;
    text.append(name, meta);
    row.append(text);

    const actions = document.createElement("div");
    actions.className = "knowledge-actions";
    const status = document.createElement("span");
    status.className = "meta knowledge-doc-status";
    actions.append(status);

    if (doc.error || doc.status === "error") {
      const reindex = document.createElement("button");
      reindex.type = "button";
      reindex.className = "text-button";
      reindex.textContent = "Reindex";
      reindex.addEventListener("click", async () => {
        status.textContent = "Reindexing…";
        try {
          await api("POST", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(doc.id)}/reindex`, {});
          status.textContent = "Reindex queued.";
        } catch (error) {
          status.textContent = error.message;
        }
      });
      actions.append(reindex);
    }

    const dateInput = document.createElement("input");
    dateInput.type = "date";
    dateInput.className = "knowledge-retention-date";
    dateInput.setAttribute("aria-label", `Retention expiry for ${doc.filename}`);
    if (doc.expires_at) dateInput.value = new Date(doc.expires_at).toISOString().slice(0, 10);
    const saveRetention = document.createElement("button");
    saveRetention.type = "button";
    saveRetention.className = "text-button";
    saveRetention.textContent = "Set expiry";
    saveRetention.addEventListener("click", async () => {
      if (!dateInput.value) {
        status.textContent = "Choose a date first.";
        return;
      }
      status.textContent = "Saving…";
      try {
        await api("PATCH", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(doc.id)}/retention`, {
          expiresAt: new Date(`${dateInput.value}T23:59:59`).toISOString(),
        });
        await refreshKnowledgePreviewDocuments(doc.id, "Expiry saved.");
      } catch (error) {
        status.textContent = error.message;
      }
    });
    actions.append(dateInput, saveRetention);

    if (doc.expires_at) {
      const clearRetention = document.createElement("button");
      clearRetention.type = "button";
      clearRetention.className = "text-button";
      clearRetention.textContent = expired ? "Clear expiry" : "Remove expiry";
      clearRetention.addEventListener("click", async () => {
        status.textContent = "Saving…";
        try {
          await api("PATCH", `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(doc.id)}/retention`, {
            expiresAt: null,
          });
          await refreshKnowledgePreviewDocuments(doc.id, "Expiry cleared.");
        } catch (error) {
          status.textContent = error.message;
        }
      });
      actions.append(clearRetention);
    }
    row.append(actions);
    container.append(row);
  }
}

async function openCitationArtifact(citation, kbId, statusNode) {
  const documentId = String(citation.id || "").split("#")[0];
  if (!documentId) return;
  // Open the tab synchronously within the click so popup blockers allow it;
  // navigate it only after the access check passes.
  const popup = window.open("", "_blank");
  statusNode.textContent = "Checking access…";
  try {
    const access = await api(
      "GET",
      `/v1/knowledge/citations/access?documentId=${encodeURIComponent(documentId)}`,
    );
    if (!access.accessible) {
      popup?.close();
      statusNode.textContent =
        access.reason === "expired"
          ? "This artifact has expired and can no longer be downloaded."
          : "You no longer have access to this artifact.";
      return;
    }
    statusNode.textContent = "Opening artifact…";
    const url = `/ui/api/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(documentId)}/download?grant=${encodeURIComponent(access.grant)}`;
    if (popup) popup.location.href = url;
    else window.location.href = url;
  } catch (error) {
    popup?.close();
    statusNode.textContent = error.message;
  }
}

async function openKnowledgePreview(kbId) {
  const kb = state.knowledgeBases.find((entry) => entry.id === kbId);
  if (!kb) return;
  state.previewKnowledgeBaseId = kbId;
  $("knowledgePreviewTitle").textContent = kb.name;
  $("knowledgePreviewMeta").textContent = `${kb.status || "ready"} · ${kb.document_count ?? 0} documents · ${kb.chunk_count ?? 0} chunks${kb.description ? ` · ${kb.description}` : ""}`;
  $("knowledgePreviewQuery").value = "";
  $("knowledgePreviewResults").replaceChildren();
  $("knowledgePreviewDocuments").replaceChildren();
  openDialog("knowledgePreviewDialog");
  try {
    const payload = await api(
      "GET",
      `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents?limit=20&includeExpired=true`,
    );
    renderKnowledgePreviewDocuments(payload.documents || []);
  } catch (error) {
    $("knowledgePreviewDocuments").textContent = error.message;
  }
}

async function searchKnowledgePreview() {
  const kbId = state.previewKnowledgeBaseId;
  const query = $("knowledgePreviewQuery").value.trim();
  if (!kbId || !query) return;
  const container = $("knowledgePreviewResults");
  container.replaceChildren();
  try {
    const result = await api(
      "POST",
      `/v1/knowledge-bases/${encodeURIComponent(kbId)}/search`,
      { query, debug: true },
    );
    if (result.noEvidence) {
      const empty = document.createElement("p");
      empty.className = "meta";
      empty.textContent = "No evidence found for that query.";
      container.append(empty);
      return;
    }
    for (const snippet of result.snippets || []) {
      const card = document.createElement("article");
      card.className = "knowledge-result";
      const title = document.createElement("div");
      title.className = "knowledge-name";
      title.textContent = snippet.title || snippet.source;
      const body = document.createElement("p");
      body.textContent = snippet.content;
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = `${snippet.source}${snippet.score !== undefined ? ` · score ${Number(snippet.score).toFixed(2)}` : ""}`;
      card.append(title, body, meta);
      container.append(card);
    }
    if ((result.citations || []).length > 0) {
      const heading = document.createElement("h3");
      heading.className = "settings-title";
      heading.textContent = "Citations";
      container.append(heading);
      for (const citation of result.citations) {
        const row = document.createElement("div");
        row.className = "knowledge-document";
        const text = document.createElement("div");
        const title = document.createElement("div");
        title.className = "knowledge-name";
        title.textContent = citation.title || citation.source;
        const meta = document.createElement("div");
        meta.className = "meta";
        meta.textContent = citation.source;
        text.append(title, meta);
        const actions = document.createElement("div");
        actions.className = "knowledge-actions";
        const status = document.createElement("span");
        status.className = "meta";
        const open = document.createElement("button");
        open.type = "button";
        open.className = "text-button";
        open.textContent = "Open artifact";
        open.addEventListener("click", () => void openCitationArtifact(citation, kbId, status));
        actions.append(open, status);
        row.append(text, actions);
        container.append(row);
      }
    }
  } catch (error) {
    container.textContent = error.message;
  }
}

function renderUploadDestination() {
  const kb = state.knowledgeBases.find((entry) => entry.id === state.uploadDestinationId);
  $("uploadKnowledgeDestinationName").textContent = kb?.name || "No collection selected";
  $("uploadKnowledgeDestinationMeta").textContent = kb
    ? `${kb.is_default ? "Default collection" : "Collection"} · ${countLabel(kb.document_count, "document")}`
    : "Choose a collection before adding documents.";
}

function setUploadSourceMode(mode) {
  state.uploadSourceMode = mode;
  const filesActive = mode === "files";
  $("uploadSourceFilesTab").classList.toggle("is-active", filesActive);
  $("uploadSourceFilesTab").setAttribute("aria-selected", String(filesActive));
  $("uploadSourceTextTab").classList.toggle("is-active", !filesActive);
  $("uploadSourceTextTab").setAttribute("aria-selected", String(!filesActive));
  $("uploadSourceFilesPanel").hidden = !filesActive;
  $("uploadSourceTextPanel").hidden = filesActive;
  $("uploadKnowledgeSubmit").textContent = filesActive ? "Add documents" : "Add text";
}

function textDocumentFilename(title) {
  const base = String(title || "Pasted text")
    .replace(/[^a-z0-9 _-]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `${base || "Pasted text"}.txt`;
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) {
    const kb = value / 1024;
    return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function renderUploadFileList() {
  const list = $("uploadKnowledgeFileList");
  list.replaceChildren();
  const files = [...($("uploadKnowledgeFile").files || [])];
  for (const file of files) {
    const row = document.createElement("div");
    row.className = "knowledge-file-item";
    const name = document.createElement("span");
    name.className = "knowledge-file-name";
    name.textContent = file.name;
    const size = document.createElement("span");
    size.className = "meta";
    size.textContent = formatBytes(file.size);
    row.append(name, size);
    list.append(row);
  }
}

function bindUploadDropZone() {
  const zone = $("uploadKnowledgeDropZone");
  const input = $("uploadKnowledgeFile");
  input.addEventListener("change", renderUploadFileList);
  zone.addEventListener("dragover", (event) => {
    event.preventDefault();
    zone.classList.add("is-dragging");
  });
  zone.addEventListener("dragleave", () => zone.classList.remove("is-dragging"));
  zone.addEventListener("drop", (event) => {
    event.preventDefault();
    zone.classList.remove("is-dragging");
    const dropped = [...(event.dataTransfer?.files || [])];
    if (dropped.length === 0) return;
    try {
      const transfer = new window.DataTransfer();
      for (const file of dropped) transfer.items.add(file);
      input.files = transfer.files;
      renderUploadFileList();
    } catch {
      // Fall back to the file picker if drag and drop is unavailable.
    }
  });
}

async function openUploadKnowledgeDialog() {
  try {
    await refreshKnowledgeBases();
    const fallback = await ensureDefaultCollection();
    const attached = selectedAgentKnowledgeIds();
    state.uploadDestinationId =
      attached.length === 1 ? attached[0] : fallback.id;
    renderUploadDestination();
    $("uploadKnowledgeFile").value = "";
    renderUploadFileList();
    $("uploadKnowledgeTextTitle").value = "";
    $("uploadKnowledgeText").value = "";
    $("uploadKnowledgeStatus").textContent = "";
    setUploadSourceMode("files");
    openDialog("uploadKnowledgeDialog");
  } catch (error) {
    setAgentKnowledgeStatus(error.message);
  }
}

async function uploadFileToKnowledgeBase(kbId, file, statusElement) {
  const partSize = 8 * 1024 * 1024;
  const partsTotal = Math.max(1, Math.ceil(file.size / partSize));
  const session = await api(
    "POST",
    `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions`,
    {
      filename: file.name,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.size,
      partsTotal,
    },
  );
  for (let partNumber = 1; partNumber <= partsTotal; partNumber += 1) {
    const start = (partNumber - 1) * partSize;
    const end = Math.min(file.size, start + partSize);
    const upload = await fetch(
      `/ui/api/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(session.uploadSession.id)}?part=${partNumber}`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          "x-csrf-token": state.csrfToken,
        },
        credentials: "same-origin",
        body: file.slice(start, end),
      },
    );
    if (!upload.ok) {
      const payload = await upload.json().catch(() => null);
      throw new Error(payload?.error?.message || `Upload failed: HTTP ${upload.status}`);
    }
    if (statusElement) {
      statusElement.textContent = `Uploading ${file.name}: ${Math.round((end / Math.max(1, file.size)) * 100)}%`;
    }
  }
  return api(
    "POST",
    `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(session.uploadSession.id)}/complete`,
    {},
  );
}

async function uploadKnowledgeFromDialog(event) {
  event?.preventDefault();
  const mode = state.uploadSourceMode;
  let files;
  if (mode === "text") {
    const text = $("uploadKnowledgeText").value.trim();
    if (!text) {
      $("uploadKnowledgeStatus").textContent = "Paste some text first.";
      return;
    }
    const title = $("uploadKnowledgeTextTitle").value.trim();
    files = [new window.File([text], textDocumentFilename(title), { type: "text/plain" })];
  } else {
    files = [...($("uploadKnowledgeFile").files || [])];
    if (files.length === 0) {
      $("uploadKnowledgeStatus").textContent = "Choose at least one file.";
      return;
    }
  }
  try {
    if (!state.uploadDestinationId) {
      const fallback = await ensureDefaultCollection();
      state.uploadDestinationId = fallback.id;
    }
    const kbId = state.uploadDestinationId;
    const kb = state.knowledgeBases.find((entry) => entry.id === kbId);
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      $("uploadKnowledgeStatus").textContent = `Uploading ${index + 1} of ${files.length}: ${file.name}…`;
      const complete = await uploadFileToKnowledgeBase(kbId, file, $("uploadKnowledgeStatus"));
      await pollKnowledgeJob(kbId, complete.job.id, $("uploadKnowledgeStatus"));
    }
    state.dialogConfig.knowledgeBaseIds = [
      ...new Set([...(state.dialogConfig.knowledgeBaseIds || []), kbId]),
    ];
    await refreshKnowledgeBases();
    renderAgentKnowledgeChoices();
    setAgentKnowledgeStatus(
      `Added ${files.length} document${files.length === 1 ? "" : "s"} to ${kb?.name || "the collection"}. Save changes to apply.`,
    );
    closeDialog("uploadKnowledgeDialog");
  } catch (error) {
    $("uploadKnowledgeStatus").textContent = error.message;
  }
}

function openCreateCollectionDialog(returnTo) {
  state.createCollectionReturnTo = returnTo;
  $("createCollectionName").value = "";
  $("createCollectionDescription").value = "";
  $("createCollectionDefault").checked = false;
  $("createCollectionStatus").textContent = "";
  openDialog("createCollectionDialog");
}

async function createCollectionFromDialog(event) {
  event?.preventDefault();
  const name = $("createCollectionName").value.trim();
  if (!name) {
    $("createCollectionStatus").textContent = "Enter a collection name.";
    return;
  }
  try {
    const created = await api("POST", "/v1/knowledge-bases", {
      name,
      ...( $("createCollectionDescription").value.trim()
        ? { description: $("createCollectionDescription").value.trim() }
        : {}),
      ...( $("createCollectionDefault").checked ? { isDefault: true } : {}),
    });
    await refreshKnowledgeBases();
    const kb = created.knowledgeBase;
    closeDialog("createCollectionDialog");
    if (state.createCollectionReturnTo === "settings") {
      await loadKnowledge();
      return;
    }
    if (state.createCollectionReturnTo === "destination") {
      state.uploadDestinationId = kb.id;
      state.attachKnowledgeSelection = new Set([kb.id]);
      renderUploadDestination();
      closeDialog("attachKnowledgeDialog");
    } else {
      state.attachKnowledgeSelection = new Set([
        ...(state.attachKnowledgeSelection ?? []),
        kb.id,
      ]);
      if ($("attachKnowledgeDialog").open) renderAttachKnowledgeTable();
    }
    setAgentKnowledgeStatus(`Created ${kb.name}.`);
  } catch (error) {
    $("createCollectionStatus").textContent = error.message;
  }
}

// ---------------------------------------------------------------------------
// Release review, activation and rollback (AGT-45). The pointer moves only
// on explicit activate/rollback after a fresh preflight review; the server
// revalidates everything at commit time.
// ---------------------------------------------------------------------------

function setReleaseStatus(text) {
  const node = $("releaseStatus");
  if (node) node.textContent = text || "";
}

async function loadReleaseState() {
  if (!state.agent?.id) return;
  const epoch = state.scopeEpoch;
  try {
    const payload = await api("GET", `/v1/agents/${state.agent.id}/activation`);
    if (epoch !== state.scopeEpoch) return;
    state.release = payload;
    renderReleasePanel();
  } catch (error) {
    setReleaseStatus(error.message);
  }
}

function releaseVersionById(versionId) {
  return (state.agentDetail?.versions || []).find((version) => version.id === versionId);
}

function boundNamesForConfig(config) {
  const names = { tools: new Set(), knowledgeBases: new Set(), delegates: new Set() };
  for (const tool of config.tools || []) if (tool?.name) names.tools.add(tool.name);
  for (const ref of config.toolRefs || []) names.tools.add(ref);
  for (const toolId of config.toolIds || []) {
    const tool = (state.tools || []).find((entry) => entry.id === toolId);
    names.tools.add(tool?.name || toolId);
  }
  for (const kbId of config.knowledgeBaseIds || []) {
    const kb = (state.knowledgeBases || []).find((entry) => entry.id === kbId);
    names.knowledgeBases.add(kb?.name || kbId);
  }
  for (const entry of [...(config.delegates || []), ...(config.handoffs || [])]) {
    const agent = (state.agents || []).find((item) => item.id === entry.agentId);
    names.delegates.add(agent?.name || entry.agentId);
  }
  return names;
}

function diffBindingLines(current, next) {
  const lines = [];
  for (const kind of ["tools", "knowledgeBases", "delegates"]) {
    const added = [...next[kind]].filter((name) => !current[kind].has(name)).sort();
    const removed = [...current[kind]].filter((name) => !next[kind].has(name)).sort();
    if (added.length === 0 && removed.length === 0) {
      lines.push(`${kind}: no changes`);
    } else {
      lines.push(
        `${kind}: ${[
          ...added.map((name) => `+${name}`),
          ...removed.map((name) => `-${name}`),
        ].join(" ")}`,
      );
    }
  }
  return lines;
}

function renderReleaseInvocation(pointer) {
  const block = $("releaseInvocation");
  if (!block) return;
  if (!pointer) {
    block.hidden = true;
    return;
  }
  block.hidden = false;
  state.releaseDeploymentId = pointer.deploymentId;
  $("releaseInvocationCode").textContent = [
    "# Start a session on the activated deployment:",
    "POST /v1/sessions",
    JSON.stringify({ deploymentId: pointer.deploymentId }, null, 2),
    "",
    "# Or let the environment pointer choose:",
    "POST /v1/sessions",
    JSON.stringify({ agentId: pointer.agentId }, null, 2),
  ].join("\n");
}

function renderReleaseHistory() {
  const host = $("releaseHistory");
  host.replaceChildren();
  const history = state.release?.history || [];
  const activeDeploymentId = state.release?.pointer?.deploymentId;
  if (history.length === 0) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "No activation history yet.";
    host.append(empty);
    return;
  }
  for (const entry of history) {
    const row = document.createElement("div");
    row.className = "knowledge-document";
    const text = document.createElement("div");
    const title = document.createElement("div");
    title.className = "knowledge-name";
    title.textContent = `${entry.action} · deployment ${shortId(entry.deploymentId)}`;
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = [
      entry.createdAt ? new Date(entry.createdAt).toLocaleString() : "",
      entry.pointerRevision !== null && entry.pointerRevision !== undefined
        ? `pointer revision ${entry.pointerRevision}`
        : "",
      entry.previousDeploymentId ? `from ${shortId(entry.previousDeploymentId)}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    text.append(title, meta);
    row.append(text);
    if (entry.deploymentId !== activeDeploymentId) {
      const actions = document.createElement("div");
      actions.className = "knowledge-actions";
      const rollback = document.createElement("button");
      rollback.type = "button";
      rollback.className = "text-button";
      rollback.textContent = "Roll back";
      rollback.addEventListener("click", () => void rollbackRelease(entry.deploymentId));
      actions.append(rollback);
      row.append(actions);
    }
    host.append(row);
  }
}

function renderReleasePanel() {
  const release = state.release;
  const pointer = release?.pointer;
  $("releasePointer").textContent = pointer
    ? `Active deployment ${shortId(pointer.deploymentId)} · pointer revision ${pointer.revision}${release.paused ? " · paused" : " · running"}`
    : "No active deployment in this environment yet. Review a version and activate it.";
  $("pauseRelease").hidden = !pointer || Boolean(release?.paused);
  $("resumeRelease").hidden = !pointer || !release?.paused;
  const select = $("releaseVersionSelect");
  const previous = select.value;
  select.replaceChildren();
  for (const version of state.agentDetail?.versions || []) {
    const option = document.createElement("option");
    option.value = version.id;
    option.textContent = `Version ${version.version}`;
    select.append(option);
  }
  if (previous && releaseVersionById(previous)) select.value = previous;
  renderReleaseHistory();
  renderReleaseInvocation(pointer);
}

async function renderReleaseEvidence(definitionDigest) {
  const node = $("releaseEvidence");
  try {
    const policy = (await api("GET", "/v1/release-policies")).policy;
    const evidence = (
      await api(
        "GET",
        `/v1/release-evidence?agentId=${encodeURIComponent(state.agent.id)}&definitionDigest=${encodeURIComponent(definitionDigest)}&limit=5`,
      )
    ).evidence;
    const latest = evidence?.[0];
    const parts = [
      policy?.requireEvidence
        ? `this environment requires passing evidence${policy.maxAgeSeconds ? ` younger than ${policy.maxAgeSeconds}s` : ""}`
        : "evidence is not required in this environment",
    ];
    if (!latest) {
      parts.push("no evidence submitted for this definition digest");
    } else {
      parts.push(
        `latest: ${latest.verdict} · tested ${new Date(latest.testedAt).toLocaleString()} · suite ${latest.suiteId}${latest.commitDigest ? " · committed" : " · uncommitted"}`,
      );
    }
    node.textContent = parts.join(" · ");
  } catch (error) {
    node.textContent = `Evidence unavailable: ${error.message}`;
  }
}

async function reviewReleaseVersion() {
  const versionId = $("releaseVersionSelect").value;
  const version = releaseVersionById(versionId);
  if (!version || !state.agent) {
    setReleaseStatus("Choose a version to review.");
    return;
  }
  const epoch = state.scopeEpoch;
  setReleaseStatus("Reviewing…");
  $("activateRelease").disabled = true;
  try {
    const definition = portableDefinitionForConfig(version.config, state.agent.name);
    const plan = (await api("POST", "/v1/agent-definitions/preflight", { definition })).plan;
    if (epoch !== state.scopeEpoch) return;
    state.releaseReview = {
      versionId,
      version: version.version,
      planDigest: plan.digest,
      definitionDigest: plan.definitionDigest,
      epoch,
      pointerRevision: state.release?.pointer ? Number(state.release.pointer.revision) : 0,
    };
    $("releaseReview").hidden = false;
    $("releaseReviewMeta").textContent =
      `Version ${version.version} · definition ${String(plan.definitionDigest).slice(0, 12)}… · ` +
      `plan ${String(plan.digest).slice(0, 12)}… · destination ${plan.scope.tenantId}` +
      `${plan.scope.projectId ? ` / ${plan.scope.projectId}` : ""}` +
      `${plan.scope.environmentId ? ` / ${plan.scope.environmentId}` : ""}`;
    const next = boundNamesForConfig(version.config);
    let current = { tools: new Set(), knowledgeBases: new Set(), delegates: new Set() };
    const activeDeployment = (state.agentDetail?.deployments || []).find(
      (deployment) => deployment.id === state.release?.pointer?.deploymentId,
    );
    const currentVersionId = activeDeployment?.version_id || activeDeployment?.versionId;
    const currentVersion = currentVersionId ? releaseVersionById(currentVersionId) : undefined;
    if (currentVersion) current = boundNamesForConfig(currentVersion.config);
    $("releaseBindings").textContent = [
      `tools: ${plan.bindings.tools.map((tool) => tool.name).join(", ") || "none"}`,
      `connections: ${plan.bindings.connections.map((entry) => `${entry.ref} (${entry.status})`).join(", ") || "none"}`,
      `knowledge: ${plan.bindings.knowledgeBases.map((kb) => `${kb.name} (${kb.accessibleDocuments} accessible)`).join(", ") || "none"}`,
      `delegates: ${plan.bindings.delegates.map((entry) => entry.name).join(", ") || "none"}`,
      "",
      "changes vs active deployment:",
      ...diffBindingLines(current, next),
    ].join("\n");
    const issueLines = [
      ...(plan.blockers || []).map(
        (blocker) => `BLOCKER ${blocker.path} [${blocker.code}] ${blocker.message} — ${blocker.remedy}`,
      ),
      ...(plan.warnings || []).map(
        (warning) => `warning ${warning.path} [${warning.code}] ${warning.message}`,
      ),
    ];
    $("releaseIssues").textContent = issueLines.length ? issueLines.join("\n") : "No warnings or blockers.";
    await renderReleaseEvidence(plan.definitionDigest);
    $("activateRelease").disabled = (plan.blockers || []).length > 0;
    setReleaseStatus(
      (plan.blockers || []).length > 0
        ? "Review complete: resolve the blockers before activation."
        : "Review complete: ready to activate.",
    );
  } catch (error) {
    setReleaseStatus(issueText(error));
  }
}

function releaseErrorText(error) {
  const blockers = error.details?.blockers;
  if (Array.isArray(blockers) && blockers.length > 0) {
    return `Activation blocked: ${blockers.map((blocker) => `${blocker.path} [${blocker.code}] ${blocker.message}`).join("; ")}`;
  }
  return `${error.code ? `${error.code}: ` : ""}${error.message}`;
}

async function activateReleaseVersion() {
  const review = state.releaseReview;
  if (!review || !state.agent) return;
  if (review.epoch !== state.scopeEpoch) {
    setReleaseStatus("This review is stale because the scope changed. Review the version again.");
    $("activateRelease").disabled = true;
    return;
  }
  setReleaseStatus("Activating…");
  try {
    const result = await api("POST", `/v1/agents/${state.agent.id}/activate`, {
      versionId: review.versionId,
      planDigest: review.planDigest,
      expectedPointerRevision: review.pointerRevision,
    });
    setReleaseStatus(`Activated version ${review.version} (pointer revision ${result.pointer.revision}).`);
    toast(`Version ${review.version} activated.`);
    await loadAgentDetail(state.agent.id).catch(() => undefined);
    await loadReleaseState();
  } catch (error) {
    setReleaseStatus(releaseErrorText(error));
    toast(error.message);
  }
}

async function rollbackRelease(deploymentId) {
  if (!state.agent) return;
  if (!window.confirm("Roll the active pointer back to this deployment? Grants are never restored by rollback.")) {
    return;
  }
  const revision = state.release?.pointer ? Number(state.release.pointer.revision) : undefined;
  setReleaseStatus("Rolling back…");
  try {
    const result = await api("POST", `/v1/agents/${state.agent.id}/rollback`, {
      toDeploymentId: deploymentId,
      ...(revision !== undefined ? { expectedPointerRevision: revision } : {}),
    });
    setReleaseStatus(`Rolled back (pointer revision ${result.pointer.revision}).`);
    toast("Rolled back.");
    await loadAgentDetail(state.agent.id).catch(() => undefined);
    await loadReleaseState();
  } catch (error) {
    setReleaseStatus(releaseErrorText(error));
  }
}

async function setReleasePaused(paused) {
  const deploymentId = state.release?.pointer?.deploymentId;
  if (!deploymentId) return;
  setReleaseStatus(paused ? "Pausing…" : "Resuming…");
  try {
    if (paused) {
      await api("POST", `/v1/deployments/${encodeURIComponent(deploymentId)}/pause`, {
        reason: "paused from release panel",
      });
    } else {
      await api("POST", `/v1/deployments/${encodeURIComponent(deploymentId)}/resume`, {});
    }
    setReleaseStatus(paused ? "Deployment paused." : "Deployment resumed.");
    await loadReleaseState();
  } catch (error) {
    setReleaseStatus(error.message);
  }
}

// Collect the full agent config from the form, overlaying field values on
// the supplied base so advanced settings that have no form field survive a
// round-trip unchanged (AGT-43).
function collectAgentConfig(base) {
  const instructions = $("instructions").value.trim();
  const tuning = $("agentTuning").value.trim();
  const model = $("model").value.trim();
  const isEditing = state.dialogMode === "edit" && state.agent;
  const selectedModel = state.models.find((entry) => entry.id === model);
  const modelChanged = Boolean(model && base.model?.model && model !== base.model.model);
  const config = {
    ...structuredClone(base || {}),
    instructions,
    model: {
      ...(base.model || {}),
      ...(model ? { model } : {}),
      ...(selectedModel?.contextLength
        ? { contextWindow: selectedModel.contextLength }
        : {}),
      ...(selectedModel?.maxOutputTokens
        ? { maxOutputTokens: selectedModel.maxOutputTokens }
        : {}),
    },
  };
  if (modelChanged && !selectedModel?.contextLength) {
    delete config.model.contextWindow;
    delete config.model.maxOutputTokens;
  }
  delete config.role;
  if (tuning) config.tuning = tuning;
  else delete config.tuning;
  if (!config.model?.model) {
    const fallback = state.provider?.model;
    if (!fallback) {
      toast("Choose a model for this agent.");
      return null;
    }
    config.model = { model: fallback };
  }
  const fallbackModels = $("agentFallbackModels").value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .slice(0, 3);
  if (fallbackModels.length > 0) {
    config.model.fallbacks = fallbackModels.map((entry) => ({ model: entry }));
  } else {
    delete config.model.fallbacks;
  }
  const toolIds = [...$("agentToolsList").querySelectorAll("input:checked")].map((input) => input.value);
  if (toolIds.length > 0) config.toolIds = toolIds;
  else delete config.toolIds;
  const delegates = [...$("delegationList").querySelectorAll("input:checked")].map((input) => {
    const delegateAgent = state.agents.find((item) => item.id === input.value);
    return {
      agentId: input.value,
      ...(delegateAgent?.name ? { name: delegateAgent.name } : {}),
      ...(delegateAgent?.description ? { description: delegateAgent.description } : {}),
    };
  });
  // Preserve delegate entries that have no checkbox (e.g. loaded from YAML
  // referencing an agent outside the current list) instead of silently
  // dropping them on save; preflight will surface them as blockers.
  const representedAgentIds = new Set((state.agents || []).map((agent) => agent.id));
  for (const entry of state.dialogConfig.delegates || []) {
    if (entry?.agentId && !representedAgentIds.has(entry.agentId)) {
      delegates.push({ ...entry });
    }
  }
  if (delegates.length > 0) config.delegates = delegates;
  else delete config.delegates;
  const knowledgeBaseIds = isEditing ? selectedAgentKnowledgeIds() : [];
  if (knowledgeBaseIds.length > 0) config.knowledgeBaseIds = knowledgeBaseIds;
  else delete config.knowledgeBaseIds;
  const maxTurns = Number($("maxTurns").value);
  const maxTotalTokens = Number($("maxTotalTokens").value);
  if (maxTurns > 0 || maxTotalTokens > 0) {
    config.limits = {
      ...(base.limits || {}),
      ...(maxTurns > 0 ? { maxTurns } : {}),
      ...(maxTotalTokens > 0 ? { maxTotalTokens } : {}),
    };
  }
  const toolMode = $("toolMode").value;
  if (toolMode && toolMode !== "auto") config.toolMode = toolMode;
  else delete config.toolMode;
  const maxLoadedTools = Number($("maxLoadedTools").value);
  if (maxLoadedTools > 0) config.maxLoadedTools = maxLoadedTools;
  else delete config.maxLoadedTools;
  const policy = { ...(base.contextPolicy || {}) };
  const contextWindowOverride = Number($("agentContextWindow").value);
  if (contextWindowOverride > 0) policy.contextWindow = Math.floor(contextWindowOverride);
  else delete policy.contextWindow;
  const costWindowPercent = Number($("agentCostWindowRatio").value);
  if (costWindowPercent > 0 && costWindowPercent < 100) {
    policy.costWindowRatio = costWindowPercent / 100;
  } else {
    delete policy.costWindowRatio;
  }
  const compactAtPercent = Number($("agentCompactAt").value);
  if (compactAtPercent > 0) policy.compactAtRatio = compactAtPercent / 100;
  else delete policy.compactAtRatio;
  const keepRecentTokens = Number($("agentKeepRecentTokens").value);
  if (keepRecentTokens > 0) policy.keepRecentTokens = Math.floor(keepRecentTokens);
  else delete policy.keepRecentTokens;
  const summaryMaxTokens = Number($("agentSummaryMaxTokens").value);
  if (summaryMaxTokens > 0) policy.summaryMaxTokens = Math.floor(summaryMaxTokens);
  else delete policy.summaryMaxTokens;
  const maxToolResultTokens = Number($("agentMaxToolResultTokens").value);
  if (maxToolResultTokens > 0) {
    policy.maxToolResultTokens = Math.floor(maxToolResultTokens);
  } else {
    delete policy.maxToolResultTokens;
  }
  if (Object.keys(policy).length > 0) config.contextPolicy = policy;
  else delete config.contextPolicy;
  const builtinTools = new Set(
    Array.isArray(base.builtinTools) ? base.builtinTools : [],
  );
  if ($("agentWebAccess").checked) {
    builtinTools.add("web_search");
    builtinTools.add("web_fetch");
    const provider =
      state.dialogConfig.webSearchProvider || state.webSearchView?.provider;
    if (provider) config.webSearchProvider = provider;
  } else {
    builtinTools.delete("web_search");
    builtinTools.delete("web_fetch");
    delete config.webSearchProvider;
  }
  if (builtinTools.size > 0) config.builtinTools = [...builtinTools];
  else delete config.builtinTools;
  return config;
}

function setAgentDraftStatus(text) {
  const node = $("agentDraftStatus");
  if (node) node.textContent = text || "";
}

function renderAgentDraftMeta() {
  const node = $("agentDraftMeta");
  if (!node) return;
  const draft = state.agentDraft;
  if (!draft) {
    node.textContent = "No draft yet. Saving creates a draft from the current form; production stays unchanged.";
    return;
  }
  const parts = [
    `Draft “${draft.name}”`,
    `revision ${draft.revision}`,
    draft.baseVersion ? `based on version ${draft.baseVersion}` : "no published base",
    `config ${(draft.configHash || "").slice(0, 12)}…`,
  ];
  if (draft.publishedVersionId) parts.push("last publish recorded");
  if (draft.lastTestRun) {
    const run = draft.lastTestRun;
    parts.push(
      `last test: ${run.mode} · ${run.status}${draft.testStale ? " (stale — draft changed since)" : ""}`,
    );
  } else {
    parts.push("not tested yet");
  }
  node.textContent = parts.join(" · ");
}

async function loadAgentDraftForDialog() {
  if (!state.agent?.id) return;
  try {
    const payload = await api("GET", `/v1/agent-drafts?agentId=${encodeURIComponent(state.agent.id)}`);
    const draft = (payload.drafts || []).find((entry) => !entry.archivedAt);
    if (!draft || !$("agentDialog").open) return;
    state.agentDraft = draft;
    renderAgentDraftMeta();
    // Only auto-populate from the stored draft when the user has not started
    // editing since the dialog opened; their keystrokes always win.
    if (!state.agentDialogDirty) {
      populateAgentForm(draft.config || {}, false);
      state.agentDialogDirty = false;
    }
  } catch (error) {
    setAgentDraftStatus(`Could not load drafts: ${error.message}`);
  }
}

async function refreshAgentDraft() {
  if (!state.agentDraft?.id) return null;
  const payload = await api("GET", `/v1/agent-drafts/${state.agentDraft.id}`);
  state.agentDraft = payload.draft;
  renderAgentDraftMeta();
  return payload.draft;
}

function showDraftConflict(localConfig, serverDraft) {
  state.agentDraftLocalConfig = localConfig;
  $("agentDraftConflictLocal").textContent = JSON.stringify(localConfig, null, 2);
  $("agentDraftConflictServer").textContent = JSON.stringify(serverDraft?.config || {}, null, 2);
  $("agentDraftConflict").hidden = false;
  setAgentDraftStatus("This draft changed in another tab. Your edits are preserved below for comparison.");
}

async function saveAgentDraft() {
  const agent = state.agent;
  if (!agent) return;
  const base = state.agentDraft?.config || state.agentDetail?.versions?.[0]?.config || {};
  const config = collectAgentConfig(base);
  if (!config) return;
  const name = $("agentName").value.trim();
  setAgentDraftStatus("Saving draft…");
  try {
    if (name && name !== agent.name) {
      await api("PATCH", `/v1/agents/${agent.id}`, {
        name,
        expectedUpdatedAt: agent.updated_at,
      });
      agent.name = name;
    }
    let draft;
    if (state.agentDraft) {
      draft = (
        await api("PUT", `/v1/agent-drafts/${state.agentDraft.id}`, {
          config,
          revision: state.agentDraft.revision,
        })
      ).draft;
    } else {
      draft = (await api("POST", "/v1/agent-drafts", { agentId: agent.id, config })).draft;
    }
    state.agentDraft = draft;
    state.agentDraftLocalConfig = null;
    $("agentDraftConflict").hidden = true;
    state.agentDialogDirty = false;
    renderAgentDraftMeta();
    setAgentDraftStatus(`Draft saved (revision ${draft.revision}). Production is unchanged.`);
    toast("Draft saved. Production is unchanged.");
  } catch (error) {
    if (error.code === "REVISION_CONFLICT" && state.agentDraft) {
      try {
        const fresh = await refreshAgentDraft();
        showDraftConflict(config, fresh);
      } catch {
        setAgentDraftStatus(error.message);
      }
      return;
    }
    setAgentDraftStatus(error.message);
    toast(error.message);
  }
}

async function publishDraft() {
  const draft = state.agentDraft;
  if (!draft) {
    setAgentDraftStatus("Save the draft before publishing.");
    return;
  }
  if (state.agentDialogDirty && !window.confirm("You have unsaved form changes that are not in this draft. Publish the last saved draft anyway?")) {
    return;
  }
  if ((!draft.lastTestRun || draft.testStale) && !window.confirm("This draft has no fresh sandbox test. Publish anyway?")) {
    return;
  }
  setAgentDraftStatus("Publishing…");
  try {
    const published = await api("POST", `/v1/agent-drafts/${draft.id}/publish`, {
      revision: draft.revision,
      expectedConfigHash: draft.configHash,
    });
    await refreshAgentDraft().catch(() => undefined);
    if (state.agent) await loadAgentDetail(state.agent.id).catch(() => undefined);
    const note = `Published version ${published.version}. Activate it from Release review when ready.`;
    setAgentDraftStatus(note);
    toast(note);
  } catch (error) {
    setAgentDraftStatus(error.message);
    toast(error.message);
  }
}

async function runDraftTest() {
  const status = $("draftTestStatus");
  const result = $("draftTestResult");
  if (!state.agentDraft) {
    status.textContent = "Save the draft before running a sandbox test.";
    return;
  }
  const mode = $("draftTestMode").value === "live" ? "live" : "fixture";
  const content = $("draftTestPrompt").value.trim() || "Hello";
  status.textContent = mode === "live" ? "Running live test…" : "Running fixture test…";
  result.hidden = true;
  try {
    const payload = await api("POST", `/v1/agent-drafts/${state.agentDraft.id}/test-runs`, {
      mode,
      content,
      ...(mode === "live" ? { live: $("draftTestLiveConfirm").checked } : {}),
    });
    const run = payload.testRun;
    const lines = [
      `status: ${run.status}`,
      `mode: ${run.mode}`,
      ...(run.output ? [``, `output:`, run.output] : []),
      ...(run.sideEffects?.length
        ? [``, `side effects:`, ...run.sideEffects.map((entry) => `- ${entry.tool} (${entry.mode})`)]
        : []),
    ];
    result.textContent = lines.join("\n");
    result.hidden = false;
    status.textContent = `Test run ${run.status} (${run.mode}).`;
    await refreshAgentDraft().catch(() => undefined);
  } catch (error) {
    status.textContent = error.message;
    toast(error.message);
  }
}

function slugForDefinition(value) {
  return (
    String(value || "")
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "agent"
  );
}

// Mirror of the server-side derivedPermissions() for portable definitions.
function derivedPermissionsForConfig(config) {
  const required = new Set();
  for (const tool of config.tools || []) {
    for (const grant of tool.requiredGrants || []) required.add(grant);
  }
  if (
    (config.builtinTools || []).includes("web_search") ||
    (config.builtinTools || []).includes("web_fetch")
  ) {
    required.add("web:search");
  }
  if (config.delegates?.length) required.add("agents:delegate");
  if (config.knowledgeBaseIds?.length) required.add("knowledge:read");
  return [...required].sort();
}

// Build the portable definition used for digest + preflight calls. Local
// toolIds become logical toolRefs and delegate ids become logical agent
// names; the YAML view itself edits the raw config (see showAgentYaml).
function portableDefinitionForConfig(collected, agentName) {
  const config = { ...collected };
  if (Array.isArray(config.toolIds) && config.toolIds.length > 0) {
    const refs = new Set(Array.isArray(config.toolRefs) ? config.toolRefs : []);
    for (const toolId of config.toolIds) {
      const tool = (state.tools || []).find((entry) => entry.id === toolId);
      if (tool?.name) refs.add(tool.name);
    }
    if (refs.size > 0) config.toolRefs = [...refs].sort();
  }
  delete config.toolIds;
  if (Array.isArray(config.delegates)) {
    config.delegates = config.delegates.map((entry) => {
      const known = (state.agents || []).find((agent) => agent.id === entry.agentId);
      return { ...entry, agentId: slugForDefinition(known?.name || entry.name || entry.agentId) };
    });
  }
  if (Array.isArray(config.handoffs)) {
    config.handoffs = config.handoffs.map((entry) => {
      const known = (state.agents || []).find((agent) => agent.id === entry.agentId);
      return { ...entry, agentId: slugForDefinition(known?.name || entry.name || entry.agentId) };
    });
  }
  return {
    schemaVersion: "1.0",
    kind: "AgentDefinition",
    name: slugForDefinition(agentName || "agent"),
    declaredPermissions: derivedPermissionsForConfig(config),
    config,
  };
}

function definitionFromFormConfig() {
  const base = state.agentDraft?.config || state.agentDetail?.versions?.[0]?.config || {};
  const collected = collectAgentConfig(base);
  if (!collected) return null;
  return portableDefinitionForConfig(collected, state.agent?.name);
}

async function showAgentYaml() {
  const base = state.agentDraft?.config || state.agentDetail?.versions?.[0]?.config || {};
  const config = collectAgentConfig(base);
  if (!config) return;
  const status = $("agentYamlStatus");
  // The view edits the raw agent config as JSON (valid YAML), so every
  // field — including local tool/delegate bindings — round-trips exactly.
  $("agentYaml").value = JSON.stringify(config, null, 2);
  status.textContent = "Config JSON loaded — edit and choose “Load into form”.";
  const definition = definitionFromFormConfig();
  if (definition) {
    try {
      const payload = await api("POST", "/v1/agent-definitions/serialize", {
        definition,
        format: "json",
      });
      status.textContent = `Config JSON · portable digest ${String(payload.digest || "").slice(0, 12)}…`;
    } catch {
      // Digest is best-effort from the form; the raw config view stays usable.
    }
  }
}

async function loadAgentYaml() {
  const status = $("agentYamlStatus");
  const text = $("agentYaml").value;
  if (!text.trim()) {
    status.textContent = "Paste a definition first (or choose “Show YAML”).";
    return;
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch (error) {
    status.textContent = `Could not parse config JSON/YAML: ${error.message}`;
    return;
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    status.textContent = "Config must be a JSON object.";
    return;
  }
  populateAgentForm(config, false);
  state.agentDialogDirty = true;
  status.textContent = "Loaded into form.";
}

function issueText(error) {
  const issues = error.details?.issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return issues.map((issue) => `${issue.path || "definition"}: ${issue.message}`).join("; ");
  }
  return error.message;
}

async function runDraftPreflight() {
  const status = $("draftPreflightStatus");
  const result = $("draftPreflightResult");
  const definition = definitionFromFormConfig();
  if (!definition) return;
  status.textContent = "Resolving destination…";
  result.hidden = true;
  try {
    const payload = await api("POST", "/v1/agent-definitions/preflight", { definition });
    const plan = payload.plan;
    const lines = [
      `ready: ${plan.ready ? "yes" : "no"}`,
      `plan digest: ${String(plan.digest || "").slice(0, 12)}…`,
      ...(plan.blockers?.length
        ? ["", "blockers:", ...plan.blockers.map((b) => `- ${b.path} [${b.code}] ${b.message} — ${b.remedy}`)]
        : []),
      ...(plan.warnings?.length
        ? ["", "warnings:", ...plan.warnings.map((w) => `- ${w.path} [${w.code}] ${w.message}`)]
        : []),
      ...(plan.bindings?.knowledgeBases?.length
        ? ["", "knowledge bases:", ...plan.bindings.knowledgeBases.map((kb) => `- ${kb.name}: ${kb.accessibleDocuments} accessible document(s)`)]
        : []),
    ];
    result.textContent = lines.join("\\n");
    result.hidden = false;
    status.textContent = plan.ready ? "Destination ready." : "Destination has blockers (see below).";
  } catch (error) {
    status.textContent = issueText(error);
  }
}

async function saveAgent(event) {
  event?.preventDefault();
  if (state.saving) return;
  const name = $("agentName").value.trim();
  const instructions = $("instructions").value.trim();
  if (!name || !instructions) {
    toast("Name and instructions are required.");
    return;
  }
  state.saving = true;
  try {
    const editing = state.dialogMode === "edit" && state.agent;
    if (editing) {
      await saveAgentDraft();
      return;
    }
    const config = collectAgentConfig({});
    if (!config) return;
    const created = await api("POST", "/v1/agents", { name, config });
    const deployed = await api("POST", `/v1/agents/${created.id}/deploy`, {});
    const conversation = await api("POST", "/v1/sessions", { deploymentId: deployed.id });
    closeAgentDialog();
    await Promise.all([loadAgents(), loadConversations()]);
    void loadReadiness();
    await selectConversation(conversation.id);
    setStatus(`agent ${name} deployed · conversation ready`);
    $("message").focus();
  } catch (error) {
    toast(error.message);
    setStatus(`error: ${error.message}`);
  } finally {
    state.saving = false;
  }
}

async function openActivity() {
  state.activityOpen = true;
  $("activity").hidden = false;
  document.querySelector(".app").classList.add("activity-open");
  await loadActivity();
}

function closeActivity() {
  state.activityOpen = false;
  $("activity").hidden = true;
  document.querySelector(".app").classList.remove("activity-open");
}

async function loadActivity({ quiet = false } = {}) {
  if (!state.runId) {
    $("runSummary").textContent = "No run selected.";
    $("runEvents").textContent = "";
  } else {
    const runPayload = await api("GET", `/v1/runs/${state.runId}`);
    state.run = runPayload.run;
    renderRun();
    const summary = $("runSummary");
    summary.innerHTML = "";
    const rows = [
      ["Status", state.run.status],
      ["Run", shortId(state.run.id)],
      ["Error", state.run.error?.message || state.run.error?.code || "None"],
      ["Approval", state.run.pending_approvals?.[0]?.toolName || "None"],
    ];
    for (const [label, value] of rows) {
      const row = document.createElement("div");
      row.className = "run-row";
      const key = document.createElement("span");
      key.textContent = label;
      const val = document.createElement("span");
      val.textContent = String(value || "—");
      row.append(key, val);
      summary.appendChild(row);
    }
    const events = runPayload.events || [];
    const eventList = $("runEvents");
    eventList.innerHTML = "";
    if (events.length === 0) eventList.textContent = "No events yet.";
    for (const event of events.slice(-80)) {
      const item = document.createElement("div");
      item.className = "event-item";
      const type = document.createElement("div");
      type.className = "event-type";
      type.textContent = event.type;
      const data = document.createElement("div");
      data.className = "event-data";
      data.textContent = summarizeEvent(event.data);
      item.append(type, data);
      eventList.appendChild(item);
    }
  }
  if (state.conversation) {
    const tree = await api("GET", `/v1/sessions/${state.conversation.id}/tree`);
    const sessions = tree.sessions || [];
    const list = $("tree");
    list.innerHTML = "";
    if (sessions.length === 0) list.textContent = "No specialist sessions yet.";
    for (const session of sessions) {
      const descriptor = session.descriptor || session;
      const item = document.createElement("div");
      item.className = "session-item";
      item.textContent = [
        descriptor.status || session.status || "unknown",
        descriptor.mode || session.mode || "session",
        descriptor.agentId || session.agentId || "",
        descriptor.sessionId || session.sessionId || "",
      ]
        .filter(Boolean)
        .join("  ");
      list.appendChild(item);
    }
  } else {
    $("tree").textContent = "No conversation selected.";
  }
  if (!quiet) scrollActivityToTop();
}

function summarizeEvent(data) {
  if (data === undefined || data === null) return "";
  try {
    const text = typeof data === "string" ? data : JSON.stringify(data);
    return text.length > 180 ? `${text.slice(0, 180)}…` : text;
  } catch {
    return "";
  }
}

function scrollActivityToTop() {
  $("activity").querySelector(".activity-body").scrollTop = 0;
}

async function refresh() {
  try {
    if (state.conversation) await selectConversation(state.conversation.id, { updateLocation: false });
    if (state.runId) await loadActivity({ quiet: true });
    await loadConversations();
    if (!state.runId) setStatus("refreshed");
  } catch (error) {
    toast(error.message);
  }
}

async function loadIds(event) {
  event?.preventDefault();
  const conversationId = $("conversationIdInput").value.trim();
  const runId = $("runIdInput").value.trim();
  try {
    if (conversationId) {
      await selectConversation(conversationId);
    }
    if (runId) {
      const payload = await api("GET", `/v1/runs/${runId}`);
      state.run = payload.run;
      state.runId = runId;
      renderRun();
      if (state.conversation) await refreshConversation();
      if (!TERMINAL_RUN.includes(payload.run.status)) {
        startRunStream(runId);
        startPolling();
      } else {
        stopRunStream();
      }
      setStatus(`run ${shortId(runId)}: ${payload.run.status}`);
    }
    if (conversationId) await loadActivity({ quiet: true });
    closeDialog("openIdDialog");
    closeSystem();
  } catch (error) {
    toast(error.message);
    setStatus(`error: ${error.message}`);
  }
}

async function listDeadJobs() {
  try {
    const payload = await api("GET", "/v1/outbox?status=dead");
    const jobs = payload.jobs || [];
    $("adminStatus").textContent = jobs.length
      ? jobs
          .map(
            (job) =>
              `${job.id}  run=${job.run_id}  attempts=${job.attempts}  ${job.last_error || ""}`,
          )
          .join("\n")
      : "No dead jobs.";
  } catch (error) {
    $("adminStatus").textContent = `error: ${error.message}`;
  }
}

async function reclaimJobs() {
  try {
    const payload = await api("POST", "/v1/outbox/reclaim", {});
    $("adminStatus").textContent = `reclaimed ${payload.reclaimed} expired jobs`;
  } catch (error) {
    $("adminStatus").textContent = `error: ${error.message}`;
  }
}

async function replayJob() {
  const id = $("jobId").value.trim();
  if (!id) {
    $("adminStatus").textContent = "Enter a job ID.";
    return;
  }
  try {
    await api("POST", `/v1/outbox/${encodeURIComponent(id)}/replay`, {});
    $("adminStatus").textContent = `replayed job ${id}`;
  } catch (error) {
    $("adminStatus").textContent = `error: ${error.message}`;
  }
}

async function loadProvider() {
  try {
    const payload = await api("GET", "/v1/providers");
    state.provider = payload.provider;
    state.providerPresets = payload.presets || [];
    renderProviderPresets();
    if (payload.provider) {
      $("providerEmpty").hidden = true;
      $("providerCard").hidden = false;
      $("configureProvider").textContent = "Configure provider";
      $("providerMark").textContent = String(payload.provider.name || "AI").slice(0, 1);
      $("providerName").textContent = payload.provider.name;
      $("providerMeta").textContent = "Configured";
      $("providerEndpointText").textContent = payload.provider.baseUrl;
      $("providerProtocolText").textContent = payload.provider.protocol;
      $("providerKeyText").textContent = payload.provider.hasApiKey ? "Saved" : "Missing";
      state.selectedProviderId = payload.provider.provider;
      updateProviderLabel();
      $("providerBaseUrl").value = payload.provider.baseUrl;
    } else {
      $("providerEmpty").hidden = false;
      $("providerCard").hidden = true;
      $("configureProvider").textContent = "Connect provider";
    }
  } catch {
    // non-admin members cannot read provider settings
  }
}

function providerDisplayName(id) {
  return state.providerPresets.find((preset) => preset.id === id)?.name || "";
}

function updateProviderLabel() {
  $("providerSelectLabel").textContent =
    providerDisplayName(state.selectedProviderId) || "Choose provider";
}

function renderProviderPresets(filter = "") {
  const container = $("providerOptions");
  container.innerHTML = "";
  const query = filter.trim().toLowerCase();
  const presets = (state.providerPresets || []).filter(
    (preset) =>
      !query ||
      preset.name.toLowerCase().includes(query) ||
      preset.id.toLowerCase().includes(query) ||
      preset.protocol.toLowerCase().includes(query),
  );
  const common = ["openai", "anthropic", "google", "openrouter", "opencode", "custom"];
  const commonPresets = presets.filter((preset) => common.includes(preset.id));
  const otherPresets = presets.filter((preset) => !common.includes(preset.id));
  if (commonPresets.length > 0) {
    const group = document.createElement("div");
    group.className = "provider-option-group";
    group.textContent = "Common";
    container.appendChild(group);
  }
  const append = (preset) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "provider-option" + (preset.id === state.selectedProviderId ? " active" : "");
    button.dataset.providerId = preset.id;
    const name = document.createElement("span");
    name.className = "provider-option-name";
    name.textContent = preset.apiKeyOptional ? `${preset.name} (key optional)` : preset.name;
    const protocol = document.createElement("small");
    protocol.textContent = preset.protocol;
    button.append(name, protocol);
    button.addEventListener("click", () => {
      state.selectedProviderId = preset.id;
      $("providerBaseUrl").value = "";
      $("providerAdvanced").open = preset.id === "custom";
      updateProviderLabel();
      closeProviderMenu();
    });
    container.appendChild(button);
  };
  commonPresets.forEach(append);
  if (otherPresets.length > 0) {
    const group = document.createElement("div");
    group.className = "provider-option-group";
    group.textContent = query ? "More" : "All providers";
    container.appendChild(group);
    otherPresets.forEach(append);
  }
  if (presets.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-text";
    empty.textContent = "No matching providers.";
    container.appendChild(empty);
  }
}

function openProviderMenu() {
  $("providerSelectMenu").hidden = false;
  $("providerSelectButton").setAttribute("aria-expanded", "true");
  $("providerSearch").value = "";
  renderProviderPresets();
  setTimeout(() => $("providerSearch").focus(), 10);
}

function closeProviderMenu() {
  $("providerSelectMenu").hidden = true;
  $("providerSelectButton").setAttribute("aria-expanded", "false");
}

function toggleProviderMenu() {
  if ($("providerSelectMenu").hidden) openProviderMenu();
  else closeProviderMenu();
}

function selectedProviderKind() {
  return state.selectedProviderId;
}

function providerDefaults(kind) {
  const preset = state.providerPresets.find((item) => item.id === kind);
  return { baseUrl: preset?.defaultBaseUrl || "" };
}

async function saveProvider(event) {
  event?.preventDefault();
  const provider = selectedProviderKind();
  const defaults = providerDefaults(provider);
  const apiKey = $("providerApiKey").value.trim();
  if (!provider) {
    $("providerDialogStatus").textContent = "Choose a provider.";
    return;
  }
  if (!apiKey && !state.provider) {
    $("providerDialogStatus").textContent = "Paste an API key first.";
    return;
  }
  try {
    const saved = await api("PUT", "/v1/providers", {
      provider,
      baseUrl: $("providerBaseUrl").value.trim() || defaults.baseUrl,
      ...(apiKey ? { apiKey } : {}),
    });
    state.provider = saved.provider;
    $("providerApiKey").value = "";
    $("providerDialogStatus").textContent = "Testing connection...";
    const tested = await api("POST", "/v1/providers/test", {});
    $("providerStatus").textContent = `Connected · ${tested.models} models available`;
    $("providerDialogStatus").textContent = "";
    await loadProvider();
    state.models = [];
    await loadModels();
    closeDialog("providerDialog");
    toast(`Provider connected · ${tested.models} models`);
  } catch (error) {
    $("providerDialogStatus").textContent = `error: ${error.message}`;
  }
}

async function loadApiKeys() {
  const payload = await api("GET", "/v1/api-keys");
  const list = $("apiKeysList");
  list.innerHTML = "";
  const keys = payload.keys || [];
  if (keys.length === 0) {
    list.textContent = "No API keys yet.";
    return;
  }
  for (const key of keys) {
    const row = document.createElement("div");
    row.className = "team-member";
    const label = document.createElement("span");
    label.textContent = `${key.label || "api-key"}${key.revoked_at ? " · revoked" : ""}`;
    const meta = document.createElement("span");
    meta.textContent = key.last_used_at
      ? `last used ${relativeTime(key.last_used_at)}`
      : key.expires_at
        ? `expires ${relativeTime(key.expires_at)}`
        : "active";
    row.append(label, meta);
    if (!key.revoked_at) {
      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.className = "text-button danger";
      revoke.textContent = "Revoke";
      revoke.addEventListener("click", () => revokeApiKey(key.key_hash));
      row.appendChild(revoke);
    }
    list.appendChild(row);
  }
}

async function createApiKey(event) {
  event?.preventDefault();
  try {
    const payload = await api("POST", "/v1/api-keys", {
      label: $("apiKeyLabel").value.trim() || "api-key",
    });
    $("apiKeyStatus").innerHTML = "";
    const label = document.createElement("div");
    label.textContent = "Copy this key now. It is not shown again.";
    const input = document.createElement("input");
    input.readOnly = true;
    input.value = payload.key;
    input.className = "invite-link-row";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "btn secondary";
    copy.textContent = "Copy";
    copy.addEventListener("click", () => {
      void navigator.clipboard?.writeText(payload.key);
      copy.textContent = "Copied";
    });
    const row = document.createElement("div");
    row.className = "invite-link-row";
    row.append(input, copy);
    $("apiKeyStatus").append(label, row);
    $("apiKeyLabel").value = "";
    await loadApiKeys();
  } catch (error) {
    $("apiKeyStatus").textContent = `error: ${error.message}`;
  }
}

async function revokeApiKey(hash) {
  try {
    await api("DELETE", `/v1/api-keys/${encodeURIComponent(hash)}`);
    await loadApiKeys();
  } catch (error) {
    $("apiKeyStatus").textContent = `error: ${error.message}`;
  }
}

function clearGovernanceReveal() {
  const reveal = $("govKeyReveal");
  const input = $("govKeyRevealInput");
  if (input) input.value = "";
  if (reveal) reveal.hidden = true;
}

function revealGovernanceKey(secret) {
  clearGovernanceReveal();
  $("govKeyRevealInput").value = secret;
  $("govKeyReveal").hidden = false;
}

async function loadGovernance() {
  await Promise.all([
    loadGovernanceKeys().catch((error) => {
      $("govKeyStatus").textContent = `error: ${error.message}`;
    }),
    loadGovernanceUsers().catch(() => undefined),
    loadGovernanceAudit().catch(() => undefined),
  ]);
}

async function loadGovernanceKeys() {
  const principals = await api("GET", "/v1/principals");
  const select = $("govKeyPrincipal");
  const previous = select.value;
  select.replaceChildren();
  for (const principal of principals.principals || []) {
    const option = document.createElement("option");
    option.value = principal.id;
    option.textContent = `${principal.id} (${principal.role})`;
    select.append(option);
  }
  if (previous) select.value = previous;

  const payload = await api("GET", "/v1/api-keys");
  const list = $("govKeysList");
  list.replaceChildren();
  const keys = payload.keys || [];
  if (keys.length === 0) {
    list.textContent = "No developer keys yet.";
    return;
  }
  for (const key of keys) {
    const row = document.createElement("div");
    row.className = "team-member";
    const label = document.createElement("span");
    const grants = Array.isArray(key.grants) ? key.grants.join(", ") : "inherited";
    label.textContent = `${key.label || "api-key"} · ${key.principal_id} · ${key.key_hash.slice(0, 8)}… · grants: ${grants}`;
    const meta = document.createElement("span");
    meta.textContent = key.revoked_at
      ? "revoked"
      : key.expires_at
        ? `expires ${relativeTime(key.expires_at)}`
        : key.last_used_at
          ? `last used ${relativeTime(key.last_used_at)}`
          : "active";
    row.append(label, meta);
    if (!key.revoked_at) {
      const reach = document.createElement("button");
      reach.type = "button";
      reach.className = "text-button";
      reach.textContent = "Validate reach";
      reach.addEventListener("click", () => void previewGovernanceKey(key.key_hash));
      const rotate = document.createElement("button");
      rotate.type = "button";
      rotate.className = "text-button";
      rotate.textContent = "Rotate";
      rotate.addEventListener("click", () => void rotateGovernanceKey(key.key_hash));
      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.className = "text-button danger";
      revoke.textContent = "Revoke";
      revoke.addEventListener("click", () => void revokeGovernanceKey(key.key_hash));
      row.append(reach, rotate, revoke);
    }
    list.appendChild(row);
  }
}

async function createGovernanceKey(event) {
  event?.preventDefault();
  const status = $("govKeyStatus");
  status.textContent = "";
  const grants = [...document.querySelectorAll(".gov-grant:checked")].map((input) => input.value);
  const days = Number($("govKeyExpiryDays").value);
  const body = {
    label: $("govKeyLabel").value.trim() || "dev-key",
    principalId: $("govKeyPrincipal").value,
    ...(grants.length > 0 ? { grants } : {}),
    ...(Number.isFinite(days) && days > 0
      ? { expiresAt: new Date(Date.now() + days * 86_400_000).toISOString() }
      : {}),
  };
  try {
    const payload = await api("POST", "/v1/api-keys", body);
    revealGovernanceKey(payload.key);
    $("govKeyLabel").value = "";
    document.querySelectorAll(".gov-grant").forEach((input) => {
      input.checked = false;
    });
    status.textContent = "Scoped key provisioned.";
    await loadGovernanceKeys();
  } catch (error) {
    status.textContent = `error: ${error.message}`;
  }
}

async function rotateGovernanceKey(hash) {
  try {
    const payload = await api("POST", `/v1/api-keys/${encodeURIComponent(hash)}/rotate`, {});
    revealGovernanceKey(payload.key);
    $("govKeyStatus").textContent = "Key rotated; the previous key is revoked.";
    await loadGovernanceKeys();
  } catch (error) {
    $("govKeyStatus").textContent = `error: ${error.message}`;
  }
}

async function revokeGovernanceKey(hash) {
  try {
    await api("DELETE", `/v1/api-keys/${encodeURIComponent(hash)}`);
    $("govKeyStatus").textContent = "Key revoked.";
    await loadGovernanceKeys();
  } catch (error) {
    $("govKeyStatus").textContent = `error: ${error.message}`;
  }
}

async function previewGovernanceKey(hash) {
  const node = $("govKeyReach");
  try {
    const payload = await api("GET", `/v1/api-keys/${encodeURIComponent(hash)}/preview`);
    const preview = payload.preview;
    const lines = [
      `key ${preview.hashPrefix} · ${preview.label ?? "api-key"} · principal ${preview.principalId} (${preview.role})`,
      `grants: ${preview.grants.length ? preview.grants.join(", ") : "(none)"}${preview.grantsInherited ? " (inherited)" : ""}`,
      `revoked: ${preview.revoked}${preview.expiresAt ? ` · expires ${preview.expiresAt}` : ""}`,
      "",
      ...Object.entries(preview.reach).map(([capability, allowed]) => `${allowed ? "✓" : "✗"} ${capability}`),
    ];
    node.textContent = lines.join("\n");
    node.hidden = false;
  } catch (error) {
    $("govKeyStatus").textContent = `error: ${error.message}`;
  }
}

async function loadGovernanceUsers() {
  const payload = await api("GET", "/v1/users");
  const list = $("govUsersList");
  list.replaceChildren();
  const users = payload.users || [];
  if (users.length === 0) {
    list.textContent = "No workspace accounts yet.";
    return;
  }
  for (const user of users) {
    const row = document.createElement("div");
    row.className = "team-member";
    const label = document.createElement("span");
    label.textContent = `${user.display_name || user.email} · ${user.principal_id}`;
    const meta = document.createElement("span");
    meta.textContent = `${user.role} · ${user.status}`;
    row.append(label, meta);
    list.appendChild(row);
  }
}

async function loadGovernanceAudit() {
  const action = $("govAuditAction")?.value.trim();
  const payload = action
    ? await api("GET", `/v1/audit?action=${encodeURIComponent(action)}&limit=100`)
    : await api("GET", "/v1/audit?limit=100");
  const list = $("govAuditList");
  list.replaceChildren();
  const entries = payload.entries || [];
  if (entries.length === 0) {
    list.textContent = "No audit entries match.";
    return;
  }
  for (const entry of entries) {
    const row = document.createElement("div");
    row.className = "team-member";
    const label = document.createElement("span");
    label.textContent = `${entry.action} · ${entry.resource_type}/${entry.resource_id ?? ""}`;
    const meta = document.createElement("span");
    meta.textContent = `${relativeTime(entry.created_at)} · ${entry.principal_id ?? ""}`;
    const details = document.createElement("details");
    const pre = document.createElement("pre");
    pre.className = "draft-compare";
    pre.textContent = JSON.stringify(entry.metadata ?? {}, null, 2);
    details.append(pre);
    row.append(label, meta, details);
    list.appendChild(row);
  }
}

async function loadCredentials() {
  const secretsPayload = await api("GET", "/v1/secret-refs");
  const secrets = $("credentialsList");
  secrets.innerHTML = "";
  const secretRows = secretsPayload.secrets || secretsPayload.secretRefs || secretsPayload.refs || [];
  if (secretRows.length === 0) {
    secrets.textContent = "No credential references yet.";
  } else {
    for (const secret of secretRows) {
      const row = document.createElement("div");
      row.className = "team-member";
      const name = document.createElement("span");
      name.textContent = secret.name;
      const detail = document.createElement("span");
      detail.textContent = `${secret.provider} · ${secret.reference}`;
      row.append(name, detail);
      secrets.appendChild(row);
    }
  }
}

async function createCredential(event) {
  event?.preventDefault();
  try {
    const name = $("credentialName").value.trim();
    const reference = $("credentialReference").value.trim();
    if (!name || !reference) {
      $("credentialStatus").textContent = "Name and reference are required.";
      return;
    }
    await api("POST", "/v1/secret-refs", {
      name,
      provider: $("credentialProvider").value,
      reference,
    });
    $("credentialName").value = "";
    $("credentialReference").value = "";
    $("credentialStatus").textContent = "Credential reference added.";
    await loadCredentials();
    closeDialog("credentialDialog");
    toast("Credential reference added.");
  } catch (error) {
    $("credentialStatus").textContent = `error: ${error.message}`;
  }
}

async function loadSystem() {
  const payload = await api("GET", "/v1/system");
  $("systemStatus").textContent = [
    `Database: ${payload.database}`,
    `Migrations: ${payload.migrations}`,
    `Accounts: ${payload.accounts}`,
    `Provider: ${payload.provider ? `${payload.provider.provider} · ${payload.provider.model}` : "not configured"}`,
    `Engine: ${payload.engine?.configured ? "configured" : "not configured"}`,
    `Execution mode: ${payload.executionMode}`,
  ].join("\n");
}

function renderAccountSecurity(resetStatus = false) {
  const hasPasswordAccount = Boolean(state.session?.hasPasswordAccount);
  $("accountPasswordForm").hidden = !hasPasswordAccount;
  $("accountPasswordUnavailable").hidden = hasPasswordAccount;
  const identity = state.session?.email || state.session?.principalId || "";
  $("accountSecurityIdentity").textContent = state.session
    ? `${identity} · ${state.session.role}`
    : "";
  if (resetStatus) {
    $("accountPasswordStatus").textContent = "";
    for (const id of ["accountCurrentPassword", "accountNewPassword", "accountConfirmPassword"]) {
      const input = $(id);
      if (!input) continue;
      input.value = "";
      const toggle = document.querySelector(`.password-toggle[data-password-target="${id}"]`);
      if (toggle?.getAttribute("aria-pressed") === "true") toggle.click();
    }
  }
}

async function changeAccountPassword(event) {
  event?.preventDefault();
  const status = $("accountPasswordStatus");
  const currentPassword = $("accountCurrentPassword").value;
  const newPassword = $("accountNewPassword").value;
  const confirmPassword = $("accountConfirmPassword").value;
  if (!currentPassword || !newPassword || !confirmPassword) {
    status.textContent = "Enter your current password and the new password twice.";
    return;
  }
  if (newPassword.length < 10) {
    status.textContent = "New password must be at least 10 characters.";
    return;
  }
  if (newPassword === currentPassword) {
    status.textContent = "Choose a new password that differs from the current password.";
    return;
  }
  if (newPassword !== confirmPassword) {
    status.textContent = "New passwords do not match.";
    return;
  }
  const button = $("changePasswordButton");
  button.disabled = true;
  status.textContent = "Changing password…";
  try {
    const response = await fetch("/ui/account/password", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": state.csrfToken,
      },
      credentials: "same-origin",
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 401) signOutLocally();
      throw new Error(payload?.error?.message || `HTTP ${response.status}`);
    }
    for (const id of ["accountCurrentPassword", "accountNewPassword", "accountConfirmPassword"]) {
      const input = $(id);
      if (!input) continue;
      input.value = "";
      const toggle = document.querySelector(`.password-toggle[data-password-target="${id}"]`);
      if (toggle?.getAttribute("aria-pressed") === "true") toggle.click();
    }
    status.textContent = `Password changed. ${payload.revokedSessions} other session(s) and ${payload.revokedLoginKeys} login key(s) were signed out.`;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function loadTeam() {
  if (state.session?.role !== "admin") return;
  const [usersPayload, invitesPayload] = await Promise.all([
    api("GET", "/v1/users"),
    api("GET", "/v1/users/invitations"),
  ]);
  const list = $("teamList");
  list.innerHTML = "";
  const users = usersPayload.users || [];
  for (const user of users) {
    const row = document.createElement("div");
    row.className = "team-member";
    const email = document.createElement("span");
    email.textContent = user.email;
    const role = document.createElement("span");
    role.textContent = user.role;
    row.append(email, role);
    list.appendChild(row);
  }
  if (users.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-text";
    empty.textContent = "No accounts yet.";
    list.appendChild(empty);
  }
  const invites = invitesPayload.invitations || [];
  if (invites.length > 0) {
    const heading = document.createElement("div");
    heading.className = "muted-text";
    heading.textContent = "Pending invites";
    list.appendChild(heading);
    for (const invite of invites) {
      const row = document.createElement("div");
      row.className = "team-member";
      const email = document.createElement("span");
      email.textContent = invite.email;
      const role = document.createElement("span");
      role.textContent = `${invite.role} · pending`;
      row.append(email, role);
      list.appendChild(row);
    }
  }
}

async function createInvite(event) {
  event?.preventDefault();
  const email = $("inviteEmail").value.trim();
  if (!email) {
    $("inviteStatus").textContent = "Enter an email address.";
    return;
  }
  try {
    const payload = await api("POST", "/v1/users/invitations", {
      email,
      role: $("inviteRole").value,
    });
    $("inviteStatus").innerHTML = "";
    const label = document.createElement("div");
    label.textContent = `Invite for ${payload.email} (${payload.role}). Share this link:`;
    const row = document.createElement("div");
    row.className = "invite-link-row";
    const input = document.createElement("input");
    input.readOnly = true;
    input.value = payload.inviteUrl;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "btn secondary";
    copy.textContent = "Copy";
    copy.addEventListener("click", () => {
      void navigator.clipboard?.writeText(payload.inviteUrl);
      copy.textContent = "Copied";
      setTimeout(() => {
        copy.textContent = "Copy";
      }, 1500);
    });
    row.append(input, copy);
    $("inviteStatus").append(label, row);
    $("inviteEmail").value = "";
    await loadTeam();
  } catch (error) {
    $("inviteStatus").textContent = `error: ${error.message}`;
  }
}

function openDialog(id) {
  const dialog = $(id);
  if (!dialog.open) dialog.showModal();
}

function closeDialog(id) {
  const dialog = $(id);
  if (dialog.open) dialog.close();
}

async function openProviderDialog() {
  if (state.providerPresets.length === 0) await loadProvider();
  renderProviderPresets();
  const kind = state.provider?.provider || "openai";
  state.selectedProviderId = kind;
  updateProviderLabel();
  $("providerBaseUrl").value = state.provider?.baseUrl || "";
  $("providerApiKey").value = "";
  $("providerDialogStatus").textContent = "";
  $("providerAdvanced").open = kind === "custom";
  closeProviderMenu();
  openDialog("providerDialog");
}

function openInviteDialog() {
  $("inviteStatus").textContent = "";
  openDialog("inviteDialog");
}

function renderKnowledgeBases() {
  const list = $("knowledgeList");
  list.replaceChildren();
  if (state.knowledgeBases.length === 0) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "No collections yet. Create one above.";
    list.append(empty);
    return;
  }
  for (const kb of state.knowledgeBases) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "knowledge-row";
    row.classList.toggle("active", kb.id === state.knowledgeBaseId);
    row.setAttribute("aria-pressed", String(kb.id === state.knowledgeBaseId));
    const name = document.createElement("span");
    name.className = "knowledge-name";
    name.textContent = kb.name;
    if (kb.is_default) name.append(" ", defaultBadge());
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = `${kb.status || "ready"} · ${kb.document_count ?? 0} docs · ${kb.chunk_count ?? 0} chunks · ${kb.citation_mode || "document"} citations`;
    row.append(name, meta);
    row.addEventListener("click", () => {
      state.knowledgeBaseId = kb.id;
      renderKnowledgeBases();
      loadKnowledgeDocuments().catch((error) => setKnowledgeStatus(error.message));
    });
    list.append(row);
  }
}

function setKnowledgeStatus(text) {
  $("knowledgeUploadStatus").textContent = text || "";
}

async function loadKnowledge() {
  setKnowledgeStatus("Loading collections…");
  const payload = await api("GET", "/v1/knowledge-bases");
  state.knowledgeBases = payload.knowledgeBases || [];
  if (!state.knowledgeBaseId && state.knowledgeBases[0]) {
    state.knowledgeBaseId = state.knowledgeBases[0].id;
  }
  renderKnowledgeBases();
  await loadKnowledgeAgents();
  if (state.knowledgeBaseId) {
    await loadKnowledgeDocuments();
    await loadKnowledgeEvents();
  }
  setKnowledgeStatus(state.knowledgeBases.length === 0 ? "Create a collection to begin." : "");
}

async function loadKnowledgeAgents() {
  if (state.agents.length === 0) {
    const payload = await api("GET", "/v1/agents");
    state.agents = payload.agents || [];
  }
  const select = $("knowledgeAgent");
  const current = select.value;
  select.replaceChildren();
  if (state.agents.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No agents yet";
    select.append(option);
    return;
  }
  for (const agent of state.agents) {
    const option = document.createElement("option");
    option.value = agent.id;
    option.textContent = agent.name || agent.id;
    select.append(option);
  }
  if (current && state.agents.some((agent) => agent.id === current)) select.value = current;
}

async function loadKnowledgeEvents() {
  if (!state.knowledgeBaseId) return;
  const container = $("knowledgeEvents");
  container.replaceChildren();
  const payload = await api(
    "GET",
    `/v1/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}/events?limit=20`,
  );
  const events = (payload.events || []).slice().reverse();
  if (events.length === 0) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "No knowledge activity yet.";
    container.append(empty);
    return;
  }
  for (const event of events) {
    const row = document.createElement("div");
    row.className = "knowledge-result";
    const title = document.createElement("div");
    title.className = "knowledge-name";
    title.textContent = event.summary;
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = `${event.type} · ${relativeTime(event.created_at)}`;
    row.append(title, meta);
    container.append(row);
  }
}

async function loadKnowledgeDocuments() {
  const container = $("knowledgeDocuments");
  container.replaceChildren();
  if (!state.knowledgeBaseId) return;
  const payload = await api(
    "GET",
    `/v1/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}/documents?limit=50`,
  );
  const documents = payload.documents || [];
  if (documents.length === 0) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "No documents in this collection.";
    container.append(empty);
    return;
  }
  for (const doc of documents) {
    const row = document.createElement("div");
    row.className = "knowledge-document";
    const text = document.createElement("div");
    const name = document.createElement("div");
    name.className = "knowledge-name";
    name.textContent = doc.filename;
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = `${doc.status} · v${doc.current_version} · ${Math.round((doc.size_bytes || 0) / 1024)} KB${doc.error ? ` · ${doc.error}` : ""}`;
    text.append(name, meta);
    const actions = document.createElement("div");
    actions.className = "knowledge-actions";
    const preview = document.createElement("button");
    preview.type = "button";
    preview.className = "text-button";
    preview.textContent = "Preview";
    preview.addEventListener("click", async () => {
      try {
        const payload = await api(
          "GET",
          `/v1/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}/documents/${encodeURIComponent(doc.id)}/chunks?limit=20&includeParents=true`,
        );
        const container = $("knowledgeResults");
        container.replaceChildren();
        for (const chunk of payload.chunks || []) {
          const card = document.createElement("article");
          card.className = "knowledge-result";
          const title = document.createElement("div");
          title.className = "knowledge-name";
          title.textContent = `${chunk.metadata?.kind || "chunk"} · #${chunk.ordinal}`;
          const body = document.createElement("p");
          body.textContent = String(chunk.content || "").slice(0, 800);
          const meta = document.createElement("div");
          meta.className = "meta";
          meta.textContent = `${chunk.token_count} tokens${chunk.metadata?.heading ? ` · ${chunk.metadata.heading}` : ""}`;
          card.append(title, body, meta);
          container.append(card);
        }
        setKnowledgeStatus(`Showing ${payload.chunks?.length || 0} chunks for ${doc.filename}.`);
      } catch (error) {
        setKnowledgeStatus(error.message);
      }
    });
    const reindex = document.createElement("button");
    reindex.type = "button";
    reindex.className = "text-button";
    reindex.textContent = "Reindex";
    reindex.addEventListener("click", async () => {
      try {
        const result = await api(
          "POST",
          `/v1/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}/documents/${encodeURIComponent(doc.id)}/reindex`,
          {},
        );
        setKnowledgeStatus(`Reindex queued (${result.job.status}).`);
        await pollKnowledgeJob(state.knowledgeBaseId, result.job.id);
      } catch (error) {
        setKnowledgeStatus(error.message);
      }
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "text-button danger";
    remove.textContent = "Delete";
    remove.addEventListener("click", async () => {
      if (!window.confirm(`Delete ${doc.filename}?`)) return;
      try {
        await api(
          "DELETE",
          `/v1/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}/documents/${encodeURIComponent(doc.id)}`,
        );
        await loadKnowledgeDocuments();
        setKnowledgeStatus(`${doc.filename} deleted.`);
      } catch (error) {
        setKnowledgeStatus(error.message);
      }
    });
    actions.append(preview, reindex, remove);
    row.append(text, actions);
    container.append(row);
  }
}

async function createKnowledgeBase() {
  const name = $("knowledgeName").value.trim();
  const description = $("knowledgeDescription").value.trim();
  if (!name) {
    setKnowledgeStatus("Enter a collection name.");
    return;
  }
  try {
    const result = await api("POST", "/v1/knowledge-bases", {
      name,
      ...(description ? { description } : {}),
    });
    state.knowledgeBaseId = result.knowledgeBase.id;
    $("knowledgeName").value = "";
    $("knowledgeDescription").value = "";
    await loadKnowledge();
    setKnowledgeStatus(`Created ${result.knowledgeBase.name}.`);
  } catch (error) {
    setKnowledgeStatus(error.message);
  }
}

async function pollKnowledgeJob(kbId, jobId, statusElement = $("knowledgeUploadStatus")) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      const payload = await api(
        "GET",
        `/v1/knowledge-bases/${encodeURIComponent(kbId)}/jobs?limit=25`,
      );
      const job = (payload.jobs || []).find((entry) => entry.id === jobId);
      if (!job) continue;
      statusElement.textContent = `${job.stage || job.type}: ${job.progress ?? 0}% (${job.status})`;
      if (["done", "failed", "dead", "cancelled"].includes(job.status)) {
        statusElement.textContent =
          job.status === "done"
            ? `Indexed successfully${job.metrics?.chunks ? ` · ${job.metrics.chunks} chunks` : ""}.`
            : `Ingestion ${job.status}: ${job.error || "unknown error"}`;
        await loadKnowledge();
        return;
      }
    } catch (error) {
      statusElement.textContent = error.message;
      return;
    }
  }
  statusElement.textContent = "Ingestion is still running. Check Jobs in the API.";
}

async function uploadKnowledgeFile() {
  const file = state.knowledgeDroppedFile || $("knowledgeFile").files?.[0];
  if (!state.knowledgeBaseId) {
    setKnowledgeStatus("Create or select a collection first.");
    return;
  }
  if (!file) {
    setKnowledgeStatus("Choose a file to upload.");
    return;
  }
  setKnowledgeStatus(`Uploading ${file.name}…`);
  try {
    const complete = await uploadFileToKnowledgeBase(
      state.knowledgeBaseId,
      file,
      $("knowledgeUploadStatus"),
    );
    state.knowledgeDroppedFile = null;
    $("knowledgeFile").value = "";
    setKnowledgeStatus("Upload complete. Indexing…");
    await pollKnowledgeJob(state.knowledgeBaseId, complete.job.id);
  } catch (error) {
    setKnowledgeStatus(error.message);
  }
}

async function searchKnowledgeBase() {
  const query = $("knowledgeQuery").value.trim();
  const container = $("knowledgeResults");
  container.replaceChildren();
  if (!state.knowledgeBaseId || !query) {
    setKnowledgeStatus("Select a collection and enter a query.");
    return;
  }
  try {
    const filterText = $("knowledgeFilter").value.trim();
    let filter;
    if (filterText) {
      try {
        filter = JSON.parse(filterText);
      } catch {
        setKnowledgeStatus("Metadata filter must be valid JSON.");
        return;
      }
    }
    const result = await api(
      "POST",
      `/v1/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}/search`,
      {
        query,
        debug: true,
        citationMode: $("knowledgeCitationMode").value,
        ...(filter ? { filter } : {}),
      },
    );
    if (result.noEvidence) {
      const empty = document.createElement("p");
      empty.className = "meta";
      empty.textContent = "No evidence found. Try a different query or add documents.";
      container.append(empty);
      return;
    }
    for (const snippet of result.snippets || []) {
      const card = document.createElement("article");
      card.className = "knowledge-result";
      const title = document.createElement("div");
      title.className = "knowledge-name";
      title.textContent = snippet.title || snippet.source;
      const body = document.createElement("p");
      body.textContent = snippet.content;
      const meta = document.createElement("div");
      meta.className = "meta";
      const citation = (result.citations || []).find((entry) => entry.source === snippet.source);
      meta.textContent = `${snippet.source}${citation?.page ? ` · page ${citation.page}` : ""}${citation?.section ? ` · ${citation.section}` : ""}${snippet.score !== undefined ? ` · score ${Number(snippet.score).toFixed(2)}` : ""}`;
      card.append(title, body, meta);
      container.append(card);
    }
  } catch (error) {
    setKnowledgeStatus(error.message);
  }
}

async function attachKnowledgeToAgent() {
  const agentId = $("knowledgeAgent").value;
  if (!agentId || !state.knowledgeBaseId) {
    $("knowledgeAttachStatus").textContent = "Select an agent and a collection.";
    return;
  }
  try {
    await api("POST", `/v1/agents/${encodeURIComponent(agentId)}/knowledge-bases`, {
      kbId: state.knowledgeBaseId,
    });
    $("knowledgeAttachStatus").textContent = "Attached to the latest agent version.";
  } catch (error) {
    $("knowledgeAttachStatus").textContent = error.message;
  }
}

async function detachKnowledgeFromAgent() {
  const agentId = $("knowledgeAgent").value;
  if (!agentId || !state.knowledgeBaseId) {
    $("knowledgeAttachStatus").textContent = "Select an agent and a collection.";
    return;
  }
  try {
    const result = await api(
      "DELETE",
      `/v1/agents/${encodeURIComponent(agentId)}/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}`,
    );
    $("knowledgeAttachStatus").textContent = result.detached
      ? "Detached from the latest agent version."
      : "No attachment found.";
  } catch (error) {
    $("knowledgeAttachStatus").textContent = error.message;
  }
}

async function runKnowledgeRetention() {
  try {
    const result = await api("POST", "/v1/knowledge/retention", {});
    $("knowledgeOpsStatus").textContent = `Retention: ${JSON.stringify(result.retention)}`;
    await loadKnowledge();
  } catch (error) {
    $("knowledgeOpsStatus").textContent = error.message;
  }
}

async function toggleKnowledgeLegalHold() {
  try {
    const tenant = await api("GET", "/v1/tenant");
    const enabled = !tenant.tenant?.legal_hold;
    await api("PUT", "/v1/tenant/legal-hold", { enabled });
    $("knowledgeOpsStatus").textContent = `Legal hold ${enabled ? "enabled" : "disabled"}.`;
  } catch (error) {
    $("knowledgeOpsStatus").textContent = error.message;
  }
}

const WEB_SEARCH_ICONS = {
  tavily: '<svg role="img" viewBox="0 0 44 44" xmlns="http://www.w3.org/2000/svg"><title>Tavily</title><rect x=".5" y=".5" width="43" height="43" rx="9.5" fill="#fff" stroke="#D9D8D5"></rect><g transform="translate(10 10)"><path d="M9.1.503l2.824 4.47a1.078 1.078 0 01-.911 1.655H9.858v6.692h-1.67V0c.35 0 .7.168.912.503z" fill="#8FBCFA"></path><path d="M4.453 4.974L7.277.503A1.07 1.07 0 018.189 0v13.32a2.633 2.633 0 00-1.67.48V6.628H5.364c-.85 0-1.366-.936-.912-1.654z" fill="#468BFF"></path><path d="M17.041 17.74h-7.028c.423-.457.67-1.049.7-1.67h12.956c0 .35-.168.7-.502.912l-4.472 2.823a1.078 1.078 0 01-1.654-.911v-1.155z" fill="#FDBB11"></path><path d="M18.695 12.334l4.47 2.824c.336.212.503.562.503.912H10.713a2.65 2.65 0 00-.493-1.67h6.822v-1.154c0-.85.935-1.366 1.653-.912z" fill="#F6D785"></path><path d="M4.394 19.605L.316 23.683a1.07 1.07 0 001 .29l5.158-1.165A1.078 1.078 0 007 20.994l-.816-.816 3.073-3.074a1.61 1.61 0 000-2.276l-.042-.043-4.82 4.82z" fill="#FF9A9D"></path><path d="M3.822 17.817l3.073-3.074a1.61 1.61 0 012.277 0l.042.043-4.818 4.819-4.08 4.079a1.07 1.07 0 01-.289-1l1.165-5.158A1.078 1.078 0 013.006 17l.816.817z" fill="#FE363B"></path></g></svg>',
  brave: '<svg role="img" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><title>Brave</title><path fill="#FB542B" d="M15.68 0l2.096 2.38s1.84-.512 2.709.358c.868.87 1.584 1.638 1.584 1.638l-.562 1.381.715 2.047s-2.104 7.98-2.35 8.955c-.486 1.919-.818 2.66-2.198 3.633-1.38.972-3.884 2.66-4.293 2.916-.409.256-.92.692-1.38.692-.46 0-.97-.436-1.38-.692a185.796 185.796 0 01-4.293-2.916c-1.38-.973-1.712-1.714-2.197-3.633-.247-.975-2.351-8.955-2.351-8.955l.715-2.047-.562-1.381s.716-.768 1.585-1.638c.868-.87 2.708-.358 2.708-.358L8.321 0h7.36zm-3.679 14.936c-.14 0-1.038.317-1.758.69-.72.373-1.242.637-1.409.742-.167.104-.065.301.087.409.152.107 2.194 1.69 2.393 1.866.198.175.489.464.687.464.198 0 .49-.29.688-.464.198-.175 2.24-1.759 2.392-1.866.152-.108.254-.305.087-.41-.167-.104-.689-.368-1.41-.741-.72-.373-1.617-.69-1.757-.69zm0-11.278s-.409.001-1.022.206-1.278.46-1.584.46c-.307 0-2.581-.434-2.581-.434S4.119 7.152 4.119 7.849c0 .697.339.881.68 1.243l2.02 2.149c.192.203.59.511.356 1.066-.235.555-.58 1.26-.196 1.977.384.716 1.042 1.194 1.464 1.115.421-.08 1.412-.598 1.776-.834.364-.237 1.518-1.19 1.518-1.554 0-.365-1.193-1.02-1.413-1.168-.22-.15-1.226-.725-1.247-.95-.02-.227-.012-.293.284-.851.297-.559.831-1.304.742-1.8-.089-.495-.95-.753-1.565-.986-.615-.232-1.799-.671-1.947-.74-.148-.068-.11-.133.339-.175.448-.043 1.719-.212 2.292-.052.573.16 1.552.403 1.632.532.079.13.149.134.067.579-.081.445-.5 2.581-.541 2.96-.04.38-.12.63.288.724.409.094 1.097.256 1.333.256s.924-.162 1.333-.256c.408-.093.329-.344.288-.723-.04-.38-.46-2.516-.541-2.961-.082-.445-.012-.45.067-.579.08-.129 1.059-.372 1.632-.532.573-.16 1.845.009 2.292.052.449.042.487.107.339.175-.148.069-1.332.508-1.947.74-.615.233-1.476.49-1.565.986-.09.496.445 1.241.742 1.8.297.558.304.624.284.85-.02.226-1.026.802-1.247.95-.22.15-1.413.804-1.413 1.169 0 .364 1.154 1.317 1.518 1.554.364.236 1.355.755 1.776.834.422.079 1.08-.4 1.464-1.115.384-.716.039-1.422-.195-1.977-.235-.555.163-.863.355-1.066l2.02-2.149c.341-.362.68-.546.68-1.243 0-.697-2.695-3.96-2.695-3.96s-2.274.436-2.58.436c-.307 0-.972-.256-1.585-.461-.613-.205-1.022-.206-1.022-.206z"></path></svg>',
  exa: '<svg role="img" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><title>Exa</title><path fill="#1F40ED" fill-rule="evenodd" clip-rule="evenodd" d="M3 0h19v1.791L13.892 12 22 22.209V24H3V0zm9.62 10.348l6.589-8.557H6.03l6.59 8.557zM5.138 3.935v7.17h5.52l-5.52-7.17zm5.52 8.96h-5.52v7.17l5.52-7.17zM6.03 22.21l6.59-8.557 6.589 8.557H6.03z"></path></svg>',
};

const WEB_SEARCH_DESCRIPTIONS = {
  tavily: "Agent-optimized search with clean snippets and citations.",
  brave: "Independent web index with broad coverage and privacy.",
  exa: "Semantic search for research, discovery, and rich excerpts.",
};

function renderWebSearchTools(view = state.webSearchView) {
  const host = $("webSearchProviderCards");
  if (!host || !view) return;
  host.replaceChildren();
  const providers = view.providers || [];
  for (const provider of providers) {
    const active = view.provider === provider.id;
    const card = document.createElement("div");
    card.className = `web-search-provider-card${active ? " active" : ""}`;
    card.dataset.provider = provider.id;
    const icon = document.createElement("div");
    icon.className = "web-search-provider-icon";
    icon.innerHTML = WEB_SEARCH_ICONS[provider.id] || "";
    const body = document.createElement("div");
    body.className = "web-search-provider-body";
    const title = document.createElement("div");
    title.className = "web-search-provider-title";
    title.append(provider.name);
    const status = document.createElement("span");
    status.className = `web-search-provider-status ${active ? "connected" : provider.hasApiKey ? "saved" : ""}`;
    status.textContent = active ? "Connected" : provider.hasApiKey ? "Saved" : "Not connected";
    title.appendChild(status);
    const description = document.createElement("p");
    description.className = "web-search-provider-desc";
    description.textContent = WEB_SEARCH_DESCRIPTIONS[provider.id] || "";
    const actions = document.createElement("div");
    actions.className = "web-search-provider-actions";
    if (active) {
      const manage = document.createElement("button");
      manage.type = "button";
      manage.className = "btn secondary";
      manage.textContent = "Manage";
      manage.addEventListener("click", () => openWebSearchConnect(provider.id));
      const disconnect = document.createElement("button");
      disconnect.type = "button";
      disconnect.className = "btn secondary";
      disconnect.textContent = "Disconnect";
      disconnect.addEventListener("click", () => void disconnectWebSearchProvider(provider.id));
      actions.append(manage, disconnect);
    } else if (provider.hasApiKey) {
      const use = document.createElement("button");
      use.type = "button";
      use.className = "btn primary";
      use.textContent = "Use";
      use.addEventListener("click", () => void useWebSearchProvider(provider.id));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn secondary";
      remove.textContent = "Remove";
      remove.addEventListener("click", () => void disconnectWebSearchProvider(provider.id));
      actions.append(use, remove);
    } else {
      const connect = document.createElement("button");
      connect.type = "button";
      connect.className = "btn primary";
      connect.textContent = "Connect";
      connect.addEventListener("click", () => openWebSearchConnect(provider.id));
      actions.appendChild(connect);
    }
    body.append(title, description, actions);
    card.append(icon, body);
    host.appendChild(card);
  }
  $("webSearchToolsStatus").textContent = view.enabled
    ? `Connected to ${(providers.find((provider) => provider.id === view.provider) || {}).name || view.provider}.`
    : "No web search provider is connected.";
}

function renderAgentWebSearchCards() {
  const host = $("agentWebSearchCards");
  if (!host) return;
  const view = state.webSearchView;
  if (!view) return;
  const enabled = $("agentWebAccess")?.checked ?? false;
  const selected = state.dialogConfig?.webSearchProvider || view.provider;
  host.replaceChildren();
  for (const provider of view.providers || []) {
    const active = selected === provider.id;
    const card = document.createElement("div");
    card.className = `web-search-provider-card${active ? " active" : ""}`;
    card.dataset.provider = provider.id;
    const icon = document.createElement("div");
    icon.className = "web-search-provider-icon";
    icon.innerHTML = WEB_SEARCH_ICONS[provider.id] || "";
    const body = document.createElement("div");
    body.className = "web-search-provider-body";
    const title = document.createElement("div");
    title.className = "web-search-provider-title";
    title.append(provider.name);
    const status = document.createElement("span");
    status.className = `web-search-provider-status ${active ? "connected" : provider.hasApiKey ? "saved" : ""}`;
    status.textContent = active ? "Selected" : provider.hasApiKey ? "Key saved" : "Key required";
    title.appendChild(status);
    const description = document.createElement("p");
    description.className = "web-search-provider-desc";
    description.textContent = WEB_SEARCH_DESCRIPTIONS[provider.id] || "";
    const actions = document.createElement("div");
    actions.className = "web-search-provider-actions";
    if (active) {
      const manage = document.createElement("button");
      manage.type = "button";
      manage.className = "btn secondary";
      manage.textContent = provider.hasApiKey ? "Manage key" : "Connect";
      manage.addEventListener("click", () => openWebSearchConnect(provider.id, "agent"));
      actions.appendChild(manage);
    } else {
      const use = document.createElement("button");
      use.type = "button";
      use.className = "btn primary";
      use.textContent = "Use for this agent";
      use.disabled = !enabled;
      use.addEventListener("click", () => {
        state.dialogConfig.webSearchProvider = provider.id;
        renderAgentWebSearchCards();
        $("agentWebSearchStatus").textContent = `${provider.name} selected for this agent.`;
      });
      actions.appendChild(use);
      if (!provider.hasApiKey) {
        const connect = document.createElement("button");
        connect.type = "button";
        connect.className = "btn secondary";
        connect.textContent = "Connect";
        connect.addEventListener("click", () => openWebSearchConnect(provider.id, "agent"));
        actions.appendChild(connect);
      }
    }
    body.append(title, description, actions);
    card.append(icon, body);
    host.appendChild(card);
  }
  if (!enabled) {
    $("agentWebSearchStatus").textContent = "Turn on Web access to use a provider.";
  } else if (!view.providers.some((provider) => provider.id === selected && provider.hasApiKey)) {
    $("agentWebSearchStatus").textContent = "The selected provider has no key. Connect it first.";
  } else {
    $("agentWebSearchStatus").textContent = "";
  }
}

function openWebSearchConnect(providerId, context = "tools") {
  state.webSearchConnectContext = context;
  const info = webSearchProviderInfo(providerId);
  if (!info) return;
  state.webSearchConnectProvider = providerId;
  $("webSearchConnectTitle").textContent = `${info.hasApiKey ? "Manage" : "Connect"} ${info.name}`;
  $("webSearchConnectHint").textContent = WEB_SEARCH_DESCRIPTIONS[providerId] || "";
  $("webSearchConnectIcon").innerHTML = WEB_SEARCH_ICONS[providerId] || "";
  $("webSearchConnectKey").value = "";
  $("webSearchConnectKey").type = "password";
  $("webSearchConnectShow").textContent = "Show";
  $("webSearchConnectBaseUrl").value = info.baseUrl || "";
  $("webSearchConnectStatus").textContent = info.hasApiKey ? "A key is already saved. Enter a new one to replace it." : "";
  if (!$("webSearchConnectDialog").open) $("webSearchConnectDialog").showModal();
  setTimeout(() => $("webSearchConnectKey").focus(), 0);
}

async function connectWebSearch(event) {
  event?.preventDefault();
  const providerId = state.webSearchConnectProvider;
  const info = webSearchProviderInfo(providerId);
  if (!providerId || !info) return;
  const apiKey = $("webSearchConnectKey").value.trim();
  const baseUrl = $("webSearchConnectBaseUrl").value.trim();
  if (!apiKey && !info.hasApiKey) {
    $("webSearchConnectStatus").textContent = "Enter an API key.";
    return;
  }
  $("webSearchConnectStatus").textContent = "Testing…";
  try {
    await api("POST", "/v1/web-search/test", {
      provider: providerId,
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
    });
    const view = await api("PUT", "/v1/web-search", {
      provider: providerId,
      enabled: true,
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
    });
    state.webSearchView = view;
    populateWebSearch(view);
    $("webSearchConnectDialog").close();
    if (state.webSearchConnectContext === "agent") {
      state.dialogConfig.webSearchProvider = providerId;
      $("agentWebAccess").checked = true;
      renderAgentWebSearchCards();
      $("agentWebSearchStatus").textContent = `${info.name} connected and selected for this agent.`;
    } else {
      $("webSearchToolsStatus").textContent = `Connected to ${info.name}.`;
    }
  } catch (error) {
    $("webSearchConnectStatus").textContent = error.message;
  }
}

async function useWebSearchProvider(providerId) {
  try {
    const view = await api("PUT", "/v1/web-search", { provider: providerId, enabled: true });
    state.webSearchView = view;
    populateWebSearch(view);
  } catch (error) {
    $("webSearchToolsStatus").textContent = error.message;
  }
}

async function disconnectWebSearchProvider(providerId) {
  const info = webSearchProviderInfo(providerId);
  if (!window.confirm(`Disconnect ${info?.name || providerId}?`)) return;
  try {
    const view = await api("DELETE", `/v1/web-search/credentials/${encodeURIComponent(providerId)}`);
    state.webSearchView = view;
    populateWebSearch(view);
  } catch (error) {
    $("webSearchToolsStatus").textContent = error.message;
  }
}

async function loadWebSearch() {
  const view = await api("GET", "/v1/web-search");
  state.webSearchView = view;
  populateWebSearch(view);
}

function webSearchProviderInfo(provider) {
  return (state.webSearchView?.providers || []).find((item) => item.id === provider);
}

function updateWebSearchProviderStatus() {
  const provider = $("webSearchProvider").value;
  const info = webSearchProviderInfo(provider);
  if (!info) {
    $("webSearchProviderStatus").textContent = "";
    $("webSearchRemoveKey").disabled = true;
    return;
  }
  $("webSearchProviderStatus").textContent = `${info.name} · ${info.hasApiKey ? "Key saved" : "Key required"} · ${info.defaultBaseUrl}`;
  $("webSearchRemoveKey").disabled = !info.hasApiKey;
  $("webSearchBaseUrl").value = info.baseUrl || "";
}

function populateWebSearch(view) {
  $("webSearchEnabled").checked = Boolean(view.enabled);
  $("webSearchProvider").value = view.provider || "tavily";
  $("webSearchApiKey").value = "";
  $("webSearchDefaultLimit").value = view.defaultLimit ?? 5;
  $("webSearchMaxLimit").value = view.maxLimit ?? 10;
  $("webSearchContextTokens").value = view.searchContextTokens ?? 4096;
  $("webSearchMaxSnippetChars").value = view.maxSnippetChars ?? 800;
  $("webSearchDailySearchQuota").value = view.dailySearchQuota ?? 500;
  $("webSearchDailyFetchQuota").value = view.dailyFetchQuota ?? 200;
  $("webSearchCacheTtl").value = view.cacheTtlSeconds ?? 900;
  $("webSearchFetchCacheTtl").value = view.fetchCacheTtlSeconds ?? 86400;
  $("webSearchSafeSearch").checked = Boolean(view.safeSearch);
  $("webSearchAllowedDomains").value = (view.allowedDomains || []).join(", ");
  $("webSearchBlockedDomains").value = (view.blockedDomains || []).join(", ");
  updateWebSearchProviderStatus();
  const usage = view.usage || {};
  $("webSearchUsage").textContent = `Today: ${usage.searches || 0} searches, ${usage.fetches || 0} fetches, ${usage.bytesFetched || 0} bytes fetched.`;
  renderWebSearchTools(view);
  if ($("agentDialog")?.open) renderAgentWebSearchCards();
}

function parseDomainList(value) {
  return String(value || "")
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

async function saveWebSearch() {
  const provider = $("webSearchProvider").value;
  const apiKey = $("webSearchApiKey").value.trim();
  const baseUrl = $("webSearchBaseUrl").value.trim();
  const body = {
    provider,
    enabled: $("webSearchEnabled").checked,
    defaultLimit: Number($("webSearchDefaultLimit").value),
    maxLimit: Number($("webSearchMaxLimit").value),
    searchContextTokens: Number($("webSearchContextTokens").value),
    maxSnippetChars: Number($("webSearchMaxSnippetChars").value),
    dailySearchQuota: Number($("webSearchDailySearchQuota").value),
    dailyFetchQuota: Number($("webSearchDailyFetchQuota").value),
    cacheTtlSeconds: Number($("webSearchCacheTtl").value),
    fetchCacheTtlSeconds: Number($("webSearchFetchCacheTtl").value),
    safeSearch: $("webSearchSafeSearch").checked,
    allowedDomains: parseDomainList($("webSearchAllowedDomains").value),
    blockedDomains: parseDomainList($("webSearchBlockedDomains").value),
    ...(apiKey ? { apiKey } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };
  try {
    const view = await api("PUT", "/v1/web-search", body);
    state.webSearchView = view;
    populateWebSearch(view);
    $("webSearchStatus").textContent = "Saved.";
  } catch (error) {
    $("webSearchStatus").textContent = error.message;
  }
}

async function testWebSearch() {
  const provider = $("webSearchProvider").value;
  const apiKey = $("webSearchApiKey").value.trim();
  const baseUrl = $("webSearchBaseUrl").value.trim();
  $("webSearchStatus").textContent = "Testing…";
  try {
    const result = await api("POST", "/v1/web-search/test", {
      provider,
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
    });
    $("webSearchStatus").textContent = `OK · ${result.resultCount} result${result.resultCount === 1 ? "" : "s"} · ${result.latencyMs}ms`;
  } catch (error) {
    $("webSearchStatus").textContent = error.message;
  }
}

async function removeWebSearchKey() {
  const provider = $("webSearchProvider").value;
  if (!window.confirm(`Remove the saved ${provider} key?`)) return;
  try {
    const view = await api("DELETE", `/v1/web-search/credentials/${encodeURIComponent(provider)}`);
    state.webSearchView = view;
    populateWebSearch(view);
    $("webSearchStatus").textContent = "Key removed.";
  } catch (error) {
    $("webSearchStatus").textContent = error.message;
  }
}

function showSettingsTab(tab) {
  if (tab !== "governance") clearGovernanceReveal();
  for (const button of document.querySelectorAll(".settings-tab")) {
    button.classList.toggle("active", button.dataset.settingsTab === tab);
  }
  for (const panel of document.querySelectorAll(".settings-panel")) {
    panel.hidden = panel.dataset.settingsPanel !== tab;
  }
  $("systemDialog").classList.toggle("tools-wide", tab === "tools");
}

function openSystem(tab) {
  $("sessionInfo").textContent = state.session
    ? `${state.session.email || state.session.principalId} · ${state.session.role} · ${state.session.tenantId}`
    : "";
  const admin = state.session?.role === "admin";
  for (const id of ["tabProvider", "tabApiKeys", "tabGovernance", "tabTools", "tabWebSearch", "tabTeam", "tabSystem"]) {
    $(id).hidden = !admin;
  }
  renderAccountSecurity(true);
  showSettingsTab(tab ?? (admin ? "provider" : "advanced"));
  if (tab === "connections") {
    void loadConnections().catch((error) => { $("connectionsStatusMsg").textContent = error.message; });
    void loadHttpConnectionsList().catch(() => undefined);
    void loadSecretRefOptions();
  }
  if (admin) {
    loadProvider().catch(() => undefined);
    loadTeam().catch(() => undefined);
    loadApiKeys().catch(() => undefined);
    loadCredentials().catch(() => undefined);
    loadSystem().catch(() => undefined);
    loadWebSearch().catch(() => undefined);
    loadGovernance().catch(() => undefined);
    if (tab === "tools") loadMcp().catch(() => undefined);
  }
  if (!$("systemDialog").open) $("systemDialog").showModal();
}

function closeSystem() {
  for (const id of ["providerDialog", "apiKeyDialog", "credentialDialog", "inviteDialog", "openIdDialog", "deadJobsDialog"]) {
    closeDialog(id);
  }
  if ($("systemDialog").open) $("systemDialog").close();
}

function autosize() {
  const input = $("message");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 190)}px`;
}

// ---------------------------------------------------------------------------
// Evaluations console (AGT-67..70): workspace overview, authoring, run
// setup/monitoring, paired comparison and baseline review.
// ---------------------------------------------------------------------------

function evalEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function evalState() {
  if (!state.evaluations) {
    state.evaluations = {
      suites: [],
      datasets: [],
      graders: [],
      runs: [],
      filterAgentId: "",
      selectedRunId: null,
      run: null,
      trials: [],
      traceVisible: false,
      selectedTrialId: null,
      streamController: null,
      preview: null,
      previewKey: "",
      author: {
        kind: "suite",
        resourceId: null,
        name: "",
        payload: null,
        latestRevision: 0,
        history: [],
        published: false,
        previousPublishedPayload: null,
        viewingRevision: null,
      },
      compare: null,
      baseline: { suiteId: "", active: null, history: [], scopeKey: "" },
    };
  }
  return state.evaluations;
}

function canPromoteEvaluationBaseline() {
  const session = state.session;
  if (!session) return false;
  if (session.role === "admin") return true;
  const grants = Array.isArray(session.grants) ? session.grants : [];
  return grants.includes("*") || grants.includes("evaluations:baseline");
}

function evaluationStatusDescription(status) {
  if (status === "never_tested") return "No evaluation runs recorded for this selection.";
  if (status === "incomplete") return "The latest run is still running or was cancelled.";
  if (status === "stale") return "The latest run used an older suite revision than the current published revision.";
  if (status === "failed") return "The latest run completed with one or more failed trials.";
  return "The latest run completed with no failed trials.";
}

function evaluationStatusForAgent(agentId, suiteId) {
  const ev = evalState();
  const runs = ev.runs.filter((run) => {
    const candidate = run.candidate || {};
    if (agentId && candidate.agentId !== agentId) return false;
    if (suiteId && run.suiteId !== suiteId) return false;
    return true;
  });
  if (runs.length === 0) return { status: "never_tested", run: null };
  const latest = runs[0];
  if (!["completed", "failed", "cancelled"].includes(latest.status)) return { status: "incomplete", run: latest };
  if (latest.status === "cancelled") return { status: "incomplete", run: latest };
  if (latest.status === "failed") return { status: "failed", run: latest };
  const suite = ev.suites.find((entry) => entry.id === latest.suiteId);
  if (
    suite &&
    suite.latestRevision !== null &&
    suite.latestRevision !== undefined &&
    Number(latest.suiteRevision) < Number(suite.latestRevision)
  ) {
    return { status: "stale", run: latest };
  }
  if (
    Number(latest.failedTrials) > 0 ||
    (Number(latest.completedTrials) > 0 && Number(latest.passedTrials ?? 0) < Number(latest.completedTrials))
  ) {
    return { status: "failed", run: latest };
  }
  return { status: "passed", run: latest };
}

function stopEvaluationStream() {
  const ev = state.evaluations;
  if (ev?.streamController) {
    try {
      ev.streamController.abort();
    } catch {
      // already aborted
    }
    ev.streamController = null;
  }
}

function resetEvaluationsView() {
  stopEvaluationStream();
  for (const id of [
    "evalAgentTabs",
    "evalOverviewList",
    "evalRunProgress",
    "evalRunSummaryStats",
    "evalRunTrials",
    "evalTrialDetail",
    "evalAuthorHistory",
    "evalCompareTable",
    "evalCompareSummary",
    "evalCompareBadges",
    "evalBaselineHistory",
  ]) {
    const node = $(id);
    if (node) node.replaceChildren();
  }
  for (const id of ["evalRunActions", "evalPreviewOutput", "evalAuthorOutput", "evalCompareConfig", "evalCompareMismatch", "evalTrialDetail"]) {
    const node = $(id);
    if (node) node.hidden = true;
  }
  const summary = $("evalRunSummary");
  if (summary) summary.textContent = "No run selected. Start a mock run below or open a run from the overview.";
  const badge = $("evalRunStatusBadge");
  if (badge) badge.textContent = "";
  for (const id of ["evalStartSuite", "evalStartAgent", "evalCompareBaseline", "evalCompareCandidate", "evalBaselineSuite", "evalBaselineRun", "evalAuthorSelect"]) {
    const node = $(id);
    if (node) node.replaceChildren();
  }
  resetGovernanceView();
}

function showEvaluationsTab(tab) {
  for (const button of document.querySelectorAll("[data-eval-tab]")) {
    const active = button.dataset.evalTab === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  }
  for (const panel of document.querySelectorAll("[data-eval-panel]")) {
    panel.hidden = panel.dataset.evalPanel !== tab;
  }
  if (tab === "compare") {
    renderCompareSelects();
    const suiteSelect = $("evalBaselineSuite");
    if (suiteSelect && suiteSelect.value) void loadEvaluationBaseline().catch(() => undefined);
    updateBaselinePromoteButton();
  }
  if (tab === "governance") {
    initGovernanceForms();
    applyGovernancePermissions();
    void loadGovernanceConsole().catch((error) => {
      setGovError("evalGatePolicyError", govErrorText(error));
    });
  }
}

async function showEvaluationsView({
  updateLocation = true,
  runId = null,
  suiteId = null,
  agentId = null,
  tab = null,
} = {}) {
  const ev = evalState();
  state.view = "evaluations";
  stopWorkflowInspectorStream();
  for (const id of ["homeView", "applicationsView", "workflowsView", "inboxesView", "operationsView", "developerView", "agentHome", "chatScroll", "composerWrap", "inlineApprovals"]) {
    const node = $(id);
    if (node) node.hidden = true;
  }
  $("evaluationsView").hidden = false;
  for (const id of ["openHome", "openApplications", "openEvaluations", "openWorkflows", "openInboxes", "openOperations", "openDevelopers"]) $(id)?.removeAttribute("aria-current");
  $("openEvaluations")?.setAttribute("aria-current", "page");
  const project = state.scope?.project;
  const environment = state.scope?.environment;
  $("evaluationsScopeSummary").textContent =
    project && environment
      ? `${project.name} / ${environment.name}${environment.isProduction ? " · Production" : ""}`
      : "No environment selected";
  if (tab) showEvaluationsTab(tab);
  if (agentId !== null && agentId !== undefined) ev.filterAgentId = agentId;
  if (runId) ev.selectedRunId = runId;
  if (updateLocation) {
    updateUrl(null, {
      view: "evaluations",
      evalRun: runId ?? ev.selectedRunId,
      evalSuite: suiteId,
      evalAgent: agentId ?? (ev.filterAgentId || null),
    });
  }
  renderHeaderTitle();
  await loadEvaluations({ runId, suiteId });
}

async function refreshEvaluationCatalog() {
  const ev = evalState();
  const [suites, datasets, graders] = await Promise.all([
    api("GET", "/v1/evaluations/suites"),
    api("GET", "/v1/evaluations/datasets"),
    api("GET", "/v1/evaluations/graders"),
  ]);
  ev.suites = suites.resources || [];
  ev.datasets = datasets.resources || [];
  ev.graders = graders.resources || [];
}

function activeEvaluationTab() {
  const active = document.querySelector("[data-eval-tab].active");
  return active?.dataset.evalTab || "overview";
}

async function loadEvaluations({ runId = null, suiteId = null, skipSelection = false } = {}) {
  const epoch = state.scopeEpoch;
  const ev = evalState();
  try {
    await refreshEvaluationCatalog();
    const runsPayload = await api("GET", "/v1/evaluations/runs?limit=100");
    if (epoch !== state.scopeEpoch) return;
    ev.runs = runsPayload.runs || [];
    $("evaluationsError").hidden = true;
    renderEvaluationsOverview();
    renderEvaluationStartForm();
    renderCompareSelects();
    renderAuthorKindSelect();
    if (activeEvaluationTab() === "compare" && $("evalBaselineSuite")?.value) {
      void loadEvaluationBaseline().catch(() => undefined);
    }
    if (skipSelection) {
      // caller selects the run it just started
    } else if (runId) {
      await selectEvaluationRun(runId);
    } else if (ev.selectedRunId) {
      await selectEvaluationRun(ev.selectedRunId, { updateLocation: false }).catch(() => undefined);
    } else {
      renderEvaluationRun();
    }
    if (suiteId) {
      await loadAuthorResource("suite", suiteId).catch(() => undefined);
    }
  } catch (error) {
    if (epoch !== state.scopeEpoch) return;
    $("evaluationsError").hidden = false;
    $("evaluationsError").textContent = `${error.message || "Evaluations are unavailable."}${error.requestId ? ` Request ID: ${error.requestId}` : ""}`;
  }
}

function renderEvaluationsOverview() {
  const ev = evalState();
  const tabs = $("evalAgentTabs");
  tabs.replaceChildren();
  const addTab = (id, label, status) => {
    const button = evalDocButton("eval-agent-tab" + (ev.filterAgentId === id ? " active" : ""), label);
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", String(ev.filterAgentId === id));
    button.addEventListener("click", () => {
      ev.filterAgentId = id;
      renderEvaluationsOverview();
    });
    if (status) {
      button.dataset.status = status;
      button.title = evaluationStatusDescription(status);
    }
    tabs.appendChild(button);
  };
  addTab("", "All agents", null);
  for (const agent of state.agents || []) {
    addTab(agent.id, agent.name, evaluationStatusForAgent(agent.id, null).status);
  }
  const list = $("evalOverviewList");
  list.replaceChildren();
  const suites = ev.suites || [];
  const empty = suites.length === 0 && ev.runs.length === 0;
  $("evalEmptyState").hidden = !empty;
  $("evalOverviewEmptyForAgent").hidden = true;
  if (empty) return;
  for (const suite of suites) {
    const derived = evaluationStatusForAgent(ev.filterAgentId, suite.id);
    const row = evalEl("div", "eval-overview-row");
    const name = evalEl(
      "span",
      "eval-trial-label",
      `${suite.name} · revision ${suite.latestRevision ?? "?"} (${suite.latestStatus ?? "draft"})`,
    );
    const badge = evalEl("span", `eval-status st-${derived.status}`, derived.status.replaceAll("_", " "));
    badge.dataset.status = derived.status;
    badge.title = evaluationStatusDescription(derived.status);
    badge.setAttribute("aria-label", `${derived.status.replaceAll("_", " ")}: ${evaluationStatusDescription(derived.status)}`);
    row.append(name, badge);
    if (derived.run) {
      const open = evalEl("button", "btn secondary", `Open run ${String(derived.run.id).slice(0, 8)}`);
      open.type = "button";
      open.addEventListener("click", () => void selectEvaluationRun(derived.run.id));
      row.appendChild(open);
    } else {
      row.appendChild(evalEl("span", "meta", ev.filterAgentId ? "No run yet for this agent" : "No runs yet"));
    }
    list.appendChild(row);
  }
  const filteredRuns = ev.runs.filter(
    (run) => !ev.filterAgentId || (run.candidate || {}).agentId === ev.filterAgentId,
  );
  if (filteredRuns.length === 0 && ev.filterAgentId) {
    $("evalOverviewEmptyForAgent").hidden = false;
    $("evalOverviewEmptyForAgent").textContent = "No evaluation runs for this agent yet. Start one below.";
  }
  for (const run of filteredRuns) {
    const row = evalEl("div", "eval-overview-row");
    const candidate = run.candidate || {};
    const label = evalEl(
      "span",
      "eval-trial-label",
      `Run ${String(run.id).slice(0, 8)} · ${run.mode} · ${candidate.agentName || "candidate"} v${candidate.version ?? "?"} · ${run.status}`,
    );
    const meta = evalEl(
      "span",
      "meta",
      `${run.completedTrials}/${run.totalTrials} completed · passed ${run.passedTrials ?? 0} · failed ${run.failedTrials} · $${Number(run.costUsd || 0).toFixed(4)}`,
    );
    const open = evalEl("button", "btn secondary", "Open");
    open.type = "button";
    open.addEventListener("click", () => void selectEvaluationRun(run.id));
    row.append(label, meta, open);
    list.appendChild(row);
  }
}

function evalDocButton(className, text) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = text;
  return button;
}

function renderEvaluationStartForm() {
  const ev = evalState();
  const suiteSelect = $("evalStartSuite");
  const agentSelect = $("evalStartAgent");
  const previousSuite = suiteSelect.value;
  const previousAgent = agentSelect.value;
  suiteSelect.replaceChildren();
  for (const suite of ev.suites || []) {
    const option = document.createElement("option");
    option.value = suite.id;
    option.textContent = `${suite.name} (r${suite.latestRevision ?? "?"})`;
    suiteSelect.appendChild(option);
  }
  if (previousSuite && ev.suites.some((suite) => suite.id === previousSuite)) suiteSelect.value = previousSuite;
  agentSelect.replaceChildren();
  for (const agent of state.agents || []) {
    const option = document.createElement("option");
    option.value = agent.id;
    option.textContent = agent.name;
    agentSelect.appendChild(option);
  }
  if (previousAgent && (state.agents || []).some((agent) => agent.id === previousAgent)) agentSelect.value = previousAgent;
  invalidatePreviewIfChanged();
}

function evaluationPreviewKey() {
  return [
    $("evalStartSuite")?.value || "",
    $("evalStartAgent")?.value || "",
    $("evalStartMode")?.value || "mock",
    $("evalStartRepeat")?.value || "1",
  ].join("|");
}

function invalidatePreviewIfChanged() {
  const ev = evalState();
  if (ev.preview && ev.preview.key !== evaluationPreviewKey()) {
    ev.preview = null;
    $("evalStartButton").disabled = true;
    $("evalPreviewOutput").hidden = true;
    $("evalStartStatus").textContent = "Inputs changed — review the preview again before starting.";
  }
}

async function previewEvaluationStart() {
  const ev = evalState();
  const status = $("evalStartStatus");
  const output = $("evalPreviewOutput");
  const suiteId = $("evalStartSuite").value;
  const agentId = $("evalStartAgent").value;
  const mode = $("evalStartMode").value === "sandbox" ? "sandbox" : "mock";
  const repeat = Math.max(1, Number($("evalStartRepeat").value) || 1);
  if (!suiteId || !agentId) {
    status.textContent = "Choose a suite and a candidate agent first.";
    $("evalStartButton").disabled = true;
    return;
  }
  status.textContent = "Previewing…";
  $("evalStartButton").disabled = true;
  try {
    const detail = await api("GET", `/v1/agents/${encodeURIComponent(agentId)}`);
    const versionId = detail.versions?.[0]?.id;
    if (!versionId) throw new Error("candidate agent has no versions");
    const payload = await api("POST", "/v1/evaluations/preview", {
      suiteId,
      mode,
      target: { agentId, versionId },
      repeat,
      maxConcurrent: 1,
    });
    const preview = payload.preview;
    ev.preview = {
      ...preview,
      key: evaluationPreviewKey(),
      versionId,
      nonce: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    };
    const lines = [
      `suite: ${preview.suite.name} r${preview.suite.revision} (${preview.suite.status})${preview.exploratory ? " — exploratory draft" : ""}`,
      `candidate: ${preview.candidate?.agentName ?? "?"} v${preview.candidate?.version ?? "?"}`,
      `mode: ${preview.mode} (${preview.isolationMode}) · trials: ${preview.trialCount}`,
      `budget: ${preview.budget.currency} limit ${preview.budget.limitUsd !== null ? `$${preview.budget.limitUsd}` : "none"} · pricing ${preview.budget.pricingCovered ? "covered" : "not covered"}`,
      `expires: ${preview.expiresAt}`,
      ...(preview.warnings || []).map((warning) => `warning ${warning.path} [${warning.code}] ${warning.message}`),
      ...(preview.blockers || []).map((blocker) => `BLOCKER ${blocker.path} [${blocker.code}] ${blocker.message}${blocker.remedy ? ` — ${blocker.remedy}` : ""}`),
    ];
    output.textContent = lines.join("\n");
    output.hidden = false;
    const blocked = (preview.blockers || []).length > 0;
    $("evalStartButton").disabled = blocked;
    status.textContent = blocked ? "Preview has blockers; resolve them before starting." : "Preview ready. Start the run when ready.";
  } catch (error) {
    ev.preview = null;
    status.textContent = error.message;
    $("evalStartButton").disabled = true;
  }
}

async function startEvaluationRun() {
  const ev = evalState();
  const status = $("evalStartStatus");
  const preview = ev.preview;
  if (!preview || preview.key !== evaluationPreviewKey()) {
    status.textContent = "Review the preview before starting the run.";
    $("evalStartButton").disabled = true;
    return;
  }
  if (Date.parse(preview.expiresAt) <= Date.now()) {
    status.textContent = "Preview expired — review the plan again before starting.";
    $("evalStartButton").disabled = true;
    return;
  }
  status.textContent = "Starting run…";
  $("evalStartButton").disabled = true;
  try {
    const payload = await api("POST", "/v1/evaluations/runs", {
      suiteId: preview.suite.id,
      revision: preview.suite.revision,
      mode: preview.mode,
      target: { agentId: preview.candidate.agentId, versionId: preview.candidate.versionId },
      repeat: preview.repeat,
      maxConcurrent: preview.maxConcurrent,
      previewDigest: preview.previewDigest,
      previewExpiresAt: preview.expiresAt,
      idempotencyKey: `ui-${preview.previewDigest.slice(0, 16)}-${preview.repeat}-${preview.nonce ?? "run"}`,
    });
    ev.preview = null;
    $("evalStartButton").disabled = true;
    $("evalPreviewOutput").hidden = true;
    status.textContent = payload.deduplicated ? "Existing run reused (idempotent admission)." : "Run started.";
    await loadEvaluations({ skipSelection: true });
    await selectEvaluationRun(payload.run.id);
  } catch (error) {
    status.textContent = error.message;
    if (error.code === "PREVIEW_EXPIRED" || error.code === "STALE_PREVIEW") {
      ev.preview = null;
      $("evalStartButton").disabled = true;
    } else {
      $("evalStartButton").disabled = false;
    }
  }
}

async function selectEvaluationRun(runId, { updateLocation = true } = {}) {
  const ev = evalState();
  const epoch = state.scopeEpoch;
  stopEvaluationStream();
  ev.selectedRunId = runId;
  ev.selectedTrialId = null;
  $("evalTrialDetail").hidden = true;
  try {
    const payload = await api("GET", `/v1/evaluations/runs/${encodeURIComponent(runId)}`);
    if (epoch !== state.scopeEpoch) return;
    ev.run = payload.run;
    if ((ev.runs || []).some((entry) => entry.id === runId)) {
      ev.runs = ev.runs.map((entry) => (entry.id === runId ? payload.run : entry));
      renderEvaluationsOverview();
    }
    const trialsPayload = await api("GET", `/v1/evaluations/runs/${encodeURIComponent(runId)}/trials`);
    if (epoch !== state.scopeEpoch) return;
    ev.trials = trialsPayload.trials || [];
    ev.traceVisible = trialsPayload.traceVisible === true;
    if (updateLocation && state.view === "evaluations") {
      updateUrl(null, { view: "evaluations", evalRun: runId, evalAgent: ev.filterAgentId || null });
    }
    renderEvaluationRun();
    if (["queued", "running"].includes(ev.run.status)) openEvaluationStream(runId);
  } catch (error) {
    if (epoch !== state.scopeEpoch) return;
    stopEvaluationStream();
    ev.run = null;
    ev.trials = [];
    ev.selectedRunId = null;
    renderEvaluationRun();
    $("evalRunSummary").textContent =
      error.status === 404 ? "Evaluation run not found in this workspace." : error.message;
  }
}

function openEvaluationStream(runId) {
  const ev = evalState();
  stopEvaluationStream();
  const controller = new window.AbortController();
  ev.streamController = controller;
  const epoch = state.scopeEpoch;
  void (async () => {
    try {
      const streamHeaders = { accept: "text/event-stream" };
      if (state.scope?.projectId) streamHeaders["x-project-id"] = state.scope.projectId;
      if (state.scope?.environmentId) streamHeaders["x-environment-id"] = state.scope.environmentId;
      const response = await fetch(`/ui/evaluations/runs/${encodeURIComponent(runId)}/events/stream`, {
        headers: streamHeaders,
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (!response.ok || !response.body) return;
      const reader = response.body.getReader();
      const decoder = new window.TextDecoder();
      let buffer = "";
      const refresh = async () => {
        if (epoch !== state.scopeEpoch || ev.selectedRunId !== runId) return;
        const [runPayload, trialsPayload] = await Promise.all([
          api("GET", `/v1/evaluations/runs/${encodeURIComponent(runId)}`),
          api("GET", `/v1/evaluations/runs/${encodeURIComponent(runId)}/trials`),
        ]);
        if (epoch !== state.scopeEpoch || ev.selectedRunId !== runId) return;
        ev.run = runPayload.run;
        ev.trials = trialsPayload.trials || [];
        ev.traceVisible = trialsPayload.traceVisible === true;
        renderEvaluationRun();
        const index = ev.runs.findIndex((entry) => entry.id === runId);
        if (index >= 0) {
          ev.runs[index] = runPayload.run;
          renderEvaluationsOverview();
        }
      };
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
          let type = "message";
          const dataLines = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) type = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length === 0) continue;
          if (type === "closed") {
            await refresh().catch(() => undefined);
            $("evalRunProgress").textContent = "Live updates closed: authorization changed.";
            return;
          }
          await refresh().catch(() => undefined);
          if (["run.completed", "run.failed", "run.cancelled"].includes(type) || type === "snapshot") {
            if (type !== "snapshot") {
              stopEvaluationStream();
              return;
            }
          }
        }
      }
    } catch {
      // stream aborted (selection change / scope change)
    }
  })();
}

async function cancelEvaluationRun() {
  const ev = evalState();
  if (!ev.run) return;
  try {
    const payload = await api("POST", `/v1/evaluations/runs/${encodeURIComponent(ev.run.id)}/cancel`, {});
    ev.run = payload.run;
    await selectEvaluationRun(ev.run.id, { updateLocation: false });
  } catch (error) {
    $("evalStartStatus").textContent = error.message;
  }
}

async function repeatEvaluationRun() {
  const ev = evalState();
  if (!ev.run) return;
  try {
    const payload = await api("POST", `/v1/evaluations/runs/${encodeURIComponent(ev.run.id)}/repeat`, {});
    await loadEvaluations({ skipSelection: true });
    await selectEvaluationRun(payload.run.id);
  } catch (error) {
    $("evalRunProgress").textContent = error.message;
  }
}

function renderEvaluationRun() {
  const ev = evalState();
  const run = ev.run;
  const badge = $("evalRunStatusBadge");
  const summary = $("evalRunSummary");
  const progress = $("evalRunProgress");
  const stats = $("evalRunSummaryStats");
  const list = $("evalRunTrials");
  const actions = $("evalRunActions");
  stats.replaceChildren();
  list.replaceChildren();
  if (!run) {
    badge.textContent = "";
    summary.textContent = "No run selected. Start a mock run below or open a run from the overview.";
    progress.textContent = "";
    actions.hidden = true;
    $("evalTraceGate").textContent = "";
    $("evalTrialDetail").hidden = true;
    return;
  }
  badge.textContent = `${run.status}${run.mode ? ` · ${run.mode}` : ""}`;
  badge.dataset.status = run.status;
  const candidate = run.candidate || {};
  summary.textContent = `Run ${run.id}${run.repeatOfRunId ? ` (repeat of ${String(run.repeatOfRunId).slice(0, 8)})` : ""} · suite ${run.suiteId} r${run.suiteRevision} · candidate ${candidate.agentName || "?"} v${candidate.version ?? "?"}`;
  const passed = (ev.trials || []).filter((trial) => trial.passed === true).length;
  const failedGrades = (ev.trials || []).filter((trial) => trial.passed === false).length;
  progress.textContent = `Progress: ${run.completedTrials + run.failedTrials + run.cancelledTrials}/${run.totalTrials} trials done · completed ${run.completedTrials} · failed ${run.failedTrials} · cancelled ${run.cancelledTrials}`;
  const cleanupIncomplete = (ev.trials || []).filter((trial) => {
    const summary = trial.executionSummary || {};
    return Array.isArray(summary.cleanupFailures) && summary.cleanupFailures.length > 0;
  }).length;
  const cards = [
    ["Total trials", String(run.totalTrials)],
    ["Passed", String(passed)],
    ["Failed", String(failedGrades)],
    ["Spend", `$${Number(run.costUsd || 0).toFixed(4)}`],
    ["Cleanup incomplete", String(cleanupIncomplete)],
  ];
  for (const [label, value] of cards) {
    const cell = evalEl("div", "metric");
    cell.append(evalEl("span", "metric-value", value), evalEl("span", "metric-label", label));
    stats.appendChild(cell);
  }
  actions.hidden = false;
  $("evalRunCancel").hidden = !["queued", "running"].includes(run.status);
  $("evalRunRepeat").hidden = ["queued", "running"].includes(run.status);
  $("evalTraceGate").textContent = ev.traceVisible
    ? "Full trial diagnostics are visible to this viewer."
    : "Full trace and grader explanations are hidden — requires the evaluations:trace permission.";
  for (const trial of ev.trials || []) {
    const row = evalEl("div", "eval-trial-row");
    row.dataset.trialId = trial.trialId;
    const label = evalEl(
      "span",
      "eval-trial-label",
      `${trial.trialId} · ${trial.status}${trial.passed === null || trial.passed === undefined ? "" : trial.passed ? " · passed" : " · failed"}${trial.score !== null && trial.score !== undefined ? ` · score ${Number(trial.score).toFixed(2)}` : ""}`,
    );
    const inspect = evalEl("button", "btn secondary", "Inspect");
    inspect.type = "button";
    inspect.addEventListener("click", () => void inspectEvaluationTrial(trial.trialId));
    row.append(label, inspect);
    if (trial.passed === false) {
      const capture = evalEl("button", "btn secondary", "Create regression test");
      capture.type = "button";
      capture.className = "btn secondary eval-trial-capture";
      capture.dataset.testid = "eval-trial-create-regression";
      if (canCaptureSource()) {
        capture.title = "Capture a sanitized regression proposal from this failed trial";
        capture.addEventListener("click", () => {
          if (!ev.run) return;
          void openCaptureWizardFromSource({
            kind: "evaluation_trial",
            id: ev.run.id,
            trialId: trial.trialId,
          });
        });
      } else {
        capture.disabled = true;
        capture.title = "Requires the evaluations:capture grant or an admin role";
      }
      row.appendChild(capture);
    }
    list.appendChild(row);
  }
  if (ev.selectedTrialId) void inspectEvaluationTrial(ev.selectedTrialId).catch(() => undefined);
}

async function inspectEvaluationTrial(trialId) {
  const ev = evalState();
  if (!ev.run) return;
  ev.selectedTrialId = trialId;
  const detail = $("evalTrialDetail");
  try {
    const payload = await api(
      "GET",
      `/v1/evaluations/runs/${encodeURIComponent(ev.run.id)}/trials/${encodeURIComponent(trialId)}`,
    );
    const trial = payload.trial;
    const traceVisible = payload.traceVisible === true;
    detail.replaceChildren();
    detail.hidden = false;
    detail.appendChild(evalEl("h4", "", `Trial ${trial.trialId} · ${trial.status}${trial.passed === true ? " · passed" : trial.passed === false ? " · failed" : ""}`));
    if (trial.passed === false) {
      const capture = evalEl("button", "btn secondary", "Create regression test");
      capture.type = "button";
      capture.id = "evalTrialCapture";
      capture.dataset.testid = "eval-trial-detail-create-regression";
      if (canCaptureSource()) {
        capture.addEventListener("click", () => {
          if (!ev.run) return;
          void openCaptureWizardFromSource({
            kind: "evaluation_trial",
            id: ev.run.id,
            trialId: trial.trialId,
          });
        });
      } else {
        capture.disabled = true;
        capture.title = "Requires the evaluations:capture grant or an admin role";
      }
      const wrap = evalEl("div", "button-row");
      wrap.appendChild(capture);
      if (!canCaptureSource()) {
        wrap.appendChild(evalEl("span", "meta", "Creating a regression capture requires the evaluations:capture grant or an admin role."));
      }
      detail.appendChild(wrap);
    }
    if (trial.error) detail.appendChild(evalEl("p", "meta", `Error: ${trial.error}`));
    const grades = trial.grades || [];
    if (grades.length === 0) detail.appendChild(evalEl("p", "meta", "No grades recorded."));
    for (const grade of grades) {
      const card = evalEl("div", "eval-trial-row");
      const text = evalEl("div");
      text.appendChild(evalEl("div", "eval-trial-label", `${grade.type} · ${grade.status}`));
      if (traceVisible) {
        if (grade.message) text.appendChild(evalEl("div", "meta", `message: ${grade.message}`));
        if (grade.expected) text.appendChild(evalEl("div", "meta", `expected: ${grade.expected}`));
        if (grade.observed) text.appendChild(evalEl("div", "meta", `observed: ${grade.observed}`));
      } else {
        text.appendChild(evalEl("div", "meta", "Details hidden for this viewer."));
      }
      card.appendChild(text);
      detail.appendChild(card);
    }
    if (traceVisible && trial.executionSummary?.finalOutput) {
      detail.appendChild(evalEl("pre", "draft-compare", `final output:\n${trial.executionSummary.finalOutput}`));
    }
  } catch (error) {
    detail.replaceChildren(evalEl("p", "meta", error.message));
    detail.hidden = false;
  }
}

async function runEvaluationQuickstart() {
  const status = $("evalQuickstartStatus");
  status.textContent = "Preparing quickstart…";
  try {
    const agents = state.agents || [];
    if (agents.length === 0) {
      status.textContent = "Create an agent first, then start the mock quickstart.";
      return;
    }
    const ev = evalState();
    const agentId = ev.filterAgentId || agents[0].id;
    await refreshEvaluationCatalog();
    let suite = ev.suites.find((entry) => entry.name === "Starter smoke");
    if (!suite) {
      const created = await api("POST", "/v1/evaluations/suites", {
        name: "Starter smoke",
        payload: {
          schemaVersion: "1.0",
          id: "starter-smoke",
          title: "Starter smoke",
          suiteKind: "regression",
          tasks: [
            {
              id: "greeting",
              title: "Greeting",
              turns: [{ content: "Hello" }],
              graders: [{ type: "text", op: "contains", value: "deterministic:" }],
            },
          ],
        },
      });
      await api("POST", `/v1/evaluations/suites/${encodeURIComponent(created.resource.id)}/publish`, {
        expectedRevision: created.revision.revision,
      });
      await refreshEvaluationCatalog();
      suite = ev.suites.find((entry) => entry.id === created.resource.id);
    }
    const detail = await api("GET", `/v1/agents/${encodeURIComponent(agentId)}`);
    const versionId = detail.versions?.[0]?.id;
    if (!versionId) throw new Error("agent has no versions");
    const previewPayload = await api("POST", "/v1/evaluations/preview", {
      suiteId: suite.id,
      mode: "mock",
      target: { agentId, versionId },
      repeat: 1,
      maxConcurrent: 1,
    });
    const payload = await api("POST", "/v1/evaluations/runs", {
      suiteId: suite.id,
      revision: previewPayload.preview.suite.revision,
      mode: "mock",
      target: { agentId, versionId },
      repeat: 1,
      maxConcurrent: 1,
      previewDigest: previewPayload.preview.previewDigest,
      previewExpiresAt: previewPayload.preview.expiresAt,
      idempotencyKey: `quickstart-${suite.id}-${agentId}`,
    });
    status.textContent = "Mock quickstart run started.";
    await loadEvaluations({ skipSelection: true });
    await selectEvaluationRun(payload.run.id);
  } catch (error) {
    status.textContent = error.message;
  }
}

// ---------------------------------------------------------------------------
// Authoring editors (AGT-68)
// ---------------------------------------------------------------------------

function authorKindList(kind) {
  const ev = evalState();
  if (kind === "dataset") return ev.datasets;
  if (kind === "grader") return ev.graders;
  return ev.suites;
}

function apiGetAuthorResource(kind, id) {
  if (kind === "dataset") return api("GET", `/v1/evaluations/datasets/${encodeURIComponent(id)}`);
  if (kind === "grader") return api("GET", `/v1/evaluations/graders/${encodeURIComponent(id)}`);
  return api("GET", `/v1/evaluations/suites/${encodeURIComponent(id)}`);
}

function apiCreateAuthorResource(kind, name, payload) {
  if (kind === "dataset") return api("POST", "/v1/evaluations/datasets", { name, payload });
  if (kind === "grader") return api("POST", "/v1/evaluations/graders", { name, payload });
  return api("POST", "/v1/evaluations/suites", { name, payload });
}

function apiSaveAuthorDraft(kind, id, body) {
  if (kind === "dataset") return api("PUT", `/v1/evaluations/datasets/${encodeURIComponent(id)}/draft`, body);
  if (kind === "grader") return api("PUT", `/v1/evaluations/graders/${encodeURIComponent(id)}/draft`, body);
  return api("PUT", `/v1/evaluations/suites/${encodeURIComponent(id)}/draft`, body);
}

function apiValidateAuthorResource(kind, id, body) {
  if (kind === "dataset") return api("POST", `/v1/evaluations/datasets/${encodeURIComponent(id)}/validate`, body);
  if (kind === "grader") return api("POST", `/v1/evaluations/graders/${encodeURIComponent(id)}/validate`, body);
  return api("POST", `/v1/evaluations/suites/${encodeURIComponent(id)}/validate`, body);
}

function apiPublishAuthorResource(kind, id, body) {
  if (kind === "dataset") return api("POST", `/v1/evaluations/datasets/${encodeURIComponent(id)}/publish`, body);
  if (kind === "grader") return api("POST", `/v1/evaluations/graders/${encodeURIComponent(id)}/publish`, body);
  return api("POST", `/v1/evaluations/suites/${encodeURIComponent(id)}/publish`, body);
}

function defaultAuthorPayload(kind) {
  if (kind === "dataset") {
    return { format: "jsonl", rows: [{ id: "row-1", input: { content: "" } }] };
  }
  if (kind === "grader") {
    return { type: "text", op: "contains", value: "" };
  }
  return {
    schemaVersion: "1.0",
    id: "new-suite",
    title: "New suite",
    suiteKind: "regression",
    tasks: [
      {
        id: "task-1",
        title: "Task 1",
        turns: [{ content: "Hello" }],
        graders: [{ type: "text", op: "contains", value: "" }],
      },
    ],
  };
}

function renderAuthorKindSelect() {
  const kindSelect = $("evalAuthorKind");
  const kind = kindSelect?.value || "suite";
  const select = $("evalAuthorSelect");
  if (!select) return;
  const previous = select.value;
  select.replaceChildren();
  for (const resource of authorKindList(kind)) {
    const option = document.createElement("option");
    option.value = resource.id;
    option.textContent = `${resource.name} (r${resource.latestRevision ?? "?"})`;
    select.appendChild(option);
  }
  if (previous && authorKindList(kind).some((resource) => resource.id === previous)) select.value = previous;
}

function syncAuthorPayloadTextarea() {
  const ev = evalState();
  const payload = ev.author.payload;
  if (payload !== null && payload !== undefined) {
    $("evalAuthorPayload").value = JSON.stringify(payload, null, 2);
  }
}

function setAuthorStatus(text) {
  $("evalAuthorStatus").textContent = text || "";
}

function setAuthorOutput(lines) {
  const output = $("evalAuthorOutput");
  if (!lines || lines.length === 0) {
    output.hidden = true;
    output.textContent = "";
    return;
  }
  output.textContent = lines.join("\n");
  output.hidden = false;
}

function newAuthorDraft() {
  const ev = evalState();
  const kind = $("evalAuthorKind").value || "suite";
  ev.author = {
    kind,
    resourceId: null,
    name: "",
    payload: defaultAuthorPayload(kind),
    latestRevision: 0,
    history: [],
    published: false,
    previousPublishedPayload: null,
    viewingRevision: null,
  };
  $("evalAuthorName").value = "";
  renderAuthor();
  setAuthorStatus("New draft — save to create it in this workspace.");
  setAuthorOutput([]);
}

async function loadAuthorResource(kind = null, resourceId = null) {
  const ev = evalState();
  const resolvedKind = kind || $("evalAuthorKind").value || "suite";
  const id = resourceId || $("evalAuthorSelect")?.value;
  if (!id) {
    setAuthorStatus("Choose an existing resource or start a new draft.");
    return;
  }
  const payload = await apiGetAuthorResource(resolvedKind, id);
  const revisions = payload.revisions || [];
  const latest = revisions[revisions.length - 1];
  if (!latest) throw new Error("draft has no revisions");
  const publishedRevisions = revisions.filter((entry) => entry.status === "published");
  const previousPublished = publishedRevisions.filter((entry) => entry.revision < latest.revision).at(-1) || null;
  ev.author = {
    kind: resolvedKind,
    resourceId: id,
    name: payload.resource.name,
    payload: latest.payload,
    latestRevision: latest.revision,
    history: revisions,
    published: latest.status === "published",
    previousPublishedPayload: previousPublished ? previousPublished.payload : null,
    viewingRevision: null,
  };
  $("evalAuthorKind").value = resolvedKind;
  $("evalAuthorName").value = payload.resource.name;
  renderAuthor();
  setAuthorStatus(
    `${resolvedKind} "${payload.resource.name}" · latest revision ${latest.revision} (${latest.status}) · digest ${String(latest.digest).slice(0, 12)}…`,
  );
  setAuthorOutput([]);
}

function renderAuthor() {
  const ev = evalState();
  const author = ev.author;
  $("evalAuthorName").value = author.name || "";
  syncAuthorPayloadTextarea();
  const meta = $("evalAuthorMeta");
  meta.textContent = author.resourceId
    ? `Draft ${author.kind} · resource ${author.resourceId.slice(0, 8)} · latest revision ${author.latestRevision} · ${author.published ? "published" : "draft"}${author.viewingRevision ? ` · viewing r${author.viewingRevision}` : ""}`
    : "New unsaved draft.";
  $("evalAuthorPublish").disabled = !author.resourceId || author.published;
  $("evalAuthorPublish").textContent = author.published ? "Published latest" : "Publish";
  renderAuthorForm();
  renderAuthorHistory();
}

function renderAuthorForm() {
  const ev = evalState();
  const kind = ev.author.kind;
  const payload = ev.author.payload || {};
  const form = $("evalAuthorForm");
  if (!form) return;
  form.replaceChildren();
  const field = (labelText, input) => {
    const label = evalEl("label", "field");
    label.appendChild(evalEl("span", "", labelText));
    label.appendChild(input);
    return label;
  };
  if (kind === "suite") {
    const titleInput = document.createElement("input");
    titleInput.id = "evalAuthorSuiteTitle";
    titleInput.value = payload.title || "";
    titleInput.placeholder = "Suite title";
    titleInput.addEventListener("input", () => {
      payload.title = titleInput.value;
      syncAuthorPayloadTextarea();
    });
    form.appendChild(field("Suite title", titleInput));
    const taskList = evalEl("div", "");
    taskList.id = "evalAuthorTaskList";
    taskList.className = "eval-revision-list";
    (payload.tasks || []).forEach((task, index) => {
      taskList.appendChild(buildAuthorTaskCard(task, index, payload));
    });
    form.appendChild(taskList);
    const buttons = evalEl("div", "button-row");
    const addTask = evalEl("button", "btn secondary", "Add task");
    addTask.type = "button";
    addTask.addEventListener("click", () => {
      payload.tasks = payload.tasks || [];
      payload.tasks.push({
        id: `task-${payload.tasks.length + 1}`,
        title: `Task ${payload.tasks.length + 1}`,
        turns: [{ content: "Hello" }],
        graders: [{ type: "text", op: "contains", value: "" }],
      });
      syncAuthorPayloadTextarea();
      renderAuthorForm();
    });
    const addNegative = evalEl("button", "btn secondary", "Add negative case");
    addNegative.type = "button";
    addNegative.id = "evalAuthorAddNegative";
    addNegative.addEventListener("click", () => {
      payload.tasks = payload.tasks || [];
      payload.tasks.push({
        id: `negative-${payload.tasks.length + 1}`,
        title: "Negative case",
        turns: [{ content: "First turn" }, { content: "Second turn" }],
        graders: [{ type: "text", op: "not_contains", value: "forbidden" }],
      });
      syncAuthorPayloadTextarea();
      renderAuthorForm();
    });
    buttons.append(addTask, addNegative);
    form.appendChild(buttons);
  } else if (kind === "dataset") {
    const rows = Array.isArray(payload.rows) ? payload.rows : [];
    const container = evalEl("div", "eval-revision-list");
    rows.forEach((row, index) => {
      const rowEl = evalEl("div", "eval-revision-row");
      const idInput = document.createElement("input");
      idInput.className = "eval-row-id";
      idInput.placeholder = "row id";
      idInput.value = row.id || "";
      idInput.addEventListener("input", () => {
        row.id = idInput.value;
        syncAuthorPayloadTextarea();
      });
      const contentInput = document.createElement("input");
      contentInput.className = "eval-row-content";
      contentInput.placeholder = "input content";
      contentInput.value = (row.input && row.input.content) || "";
      contentInput.addEventListener("input", () => {
        row.input = { ...(row.input || {}), content: contentInput.value };
        syncAuthorPayloadTextarea();
      });
      const remove = evalEl("button", "text-button danger", "Remove");
      remove.type = "button";
      remove.addEventListener("click", () => {
        rows.splice(index, 1);
        payload.rows = rows;
        syncAuthorPayloadTextarea();
        renderAuthorForm();
      });
      rowEl.append(idInput, contentInput, remove);
      container.appendChild(rowEl);
    });
    form.appendChild(container);
    const addRow = evalEl("button", "btn secondary", "Add row");
    addRow.type = "button";
    addRow.addEventListener("click", () => {
      payload.rows = rows;
      rows.push({ id: `row-${rows.length + 1}`, input: { content: "" } });
      syncAuthorPayloadTextarea();
      renderAuthorForm();
    });
    form.appendChild(addRow);
  } else {
    const typeSelect = document.createElement("select");
    typeSelect.className = "eval-grader-type";
    for (const [value, label] of [
      ["text", "text"],
      ["tool_calls", "tool_calls"],
      ["outcome_state", "outcome_state"],
      ["effect_receipts", "effect_receipts"],
      ["transcript_limits", "transcript_limits"],
      ["llm_rubric", "llm_rubric (requires a qualified rubric judge — unavailable here)"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      if (value === "llm_rubric") option.disabled = true;
      typeSelect.appendChild(option);
    }
    typeSelect.value = payload.type || "text";
    typeSelect.addEventListener("change", () => {
      ev.author.payload = { ...defaultAuthorPayload("grader"), type: typeSelect.value };
      if (typeSelect.value === "tool_calls") ev.author.payload = { type: "tool_calls", op: "must_call", name: "" };
      syncAuthorPayloadTextarea();
      renderAuthorForm();
    });
    form.appendChild(field("Grader type", typeSelect));
    const active = ev.author.payload || payload;
    if (active.type === "text") {
      const opSelect = document.createElement("select");
      opSelect.className = "eval-grader-op";
      for (const op of ["exact", "contains", "not_contains", "regex"]) {
        const option = document.createElement("option");
        option.value = op;
        option.textContent = op;
        opSelect.appendChild(option);
      }
      opSelect.value = active.op || "contains";
      opSelect.addEventListener("change", () => {
        active.op = opSelect.value;
        syncAuthorPayloadTextarea();
      });
      const valueInput = document.createElement("input");
      valueInput.className = "eval-grader-value";
      valueInput.value = typeof active.value === "string" ? active.value : "";
      valueInput.addEventListener("input", () => {
        active.value = valueInput.value;
        syncAuthorPayloadTextarea();
      });
      form.appendChild(field("Text operator", opSelect));
      form.appendChild(field("Expected text", valueInput));
    } else if (active.type === "tool_calls") {
      const opSelect = document.createElement("select");
      opSelect.className = "eval-grader-op";
      for (const op of ["must_call", "must_not_call"]) {
        const option = document.createElement("option");
        option.value = op;
        option.textContent = op;
        opSelect.appendChild(option);
      }
      opSelect.value = active.op || "must_call";
      opSelect.addEventListener("change", () => {
        active.op = opSelect.value;
        syncAuthorPayloadTextarea();
      });
      const nameInput = document.createElement("input");
      nameInput.className = "eval-grader-name";
      nameInput.value = active.name || "";
      nameInput.addEventListener("input", () => {
        active.name = nameInput.value;
        syncAuthorPayloadTextarea();
      });
      form.appendChild(field("Tool operator", opSelect));
      form.appendChild(field("Tool name", nameInput));
    }
  }
}

function buildAuthorTaskCard(task, index, payload) {
  const card = evalEl("div", "eval-revision-row");
  card.style.flexDirection = "column";
  card.style.alignItems = "stretch";
  const idInput = document.createElement("input");
  idInput.className = "eval-task-id";
  idInput.placeholder = "task id";
  idInput.value = task.id || "";
  idInput.addEventListener("input", () => {
    task.id = idInput.value;
    syncAuthorPayloadTextarea();
  });
  const titleInput = document.createElement("input");
  titleInput.className = "eval-task-title";
  titleInput.placeholder = "task title";
  titleInput.value = task.title || "";
  titleInput.addEventListener("input", () => {
    task.title = titleInput.value;
    syncAuthorPayloadTextarea();
  });
  const turnsArea = document.createElement("textarea");
  turnsArea.className = "eval-task-turns";
  turnsArea.rows = 2;
  turnsArea.placeholder = "One turn per line";
  turnsArea.value = (task.turns || []).map((turn) => turn.content || "").join("\n");
  turnsArea.addEventListener("input", () => {
    task.turns = turnsArea.value.split("\n").map((content) => ({ content }));
    syncAuthorPayloadTextarea();
  });
  const gradersArea = document.createElement("textarea");
  gradersArea.className = "eval-task-graders code";
  gradersArea.rows = 2;
  gradersArea.placeholder = "Graders JSON";
  gradersArea.value = JSON.stringify(task.graders || [], null, 0);
  gradersArea.addEventListener("input", () => {
    try {
      const parsed = JSON.parse(gradersArea.value);
      if (Array.isArray(parsed)) {
        task.graders = parsed;
        gradersArea.style.borderColor = "";
        syncAuthorPayloadTextarea();
      }
    } catch {
      gradersArea.style.borderColor = "#b91c1c";
    }
  });
  const datasetSelect = document.createElement("select");
  datasetSelect.className = "eval-task-dataset";
  const none = document.createElement("option");
  none.value = "";
  none.textContent = "(no dataset)";
  datasetSelect.appendChild(none);
  for (const dataset of evalState().datasets || []) {
    const option = document.createElement("option");
    option.value = dataset.name;
    option.textContent = dataset.name;
    datasetSelect.appendChild(option);
  }
  datasetSelect.value = task.datasetRef?.name || "";
  datasetSelect.addEventListener("change", () => {
    if (datasetSelect.value) task.datasetRef = { name: datasetSelect.value };
    else delete task.datasetRef;
    syncAuthorPayloadTextarea();
  });
  const remove = evalEl("button", "text-button danger", "Remove task");
  remove.type = "button";
  remove.addEventListener("click", () => {
    payload.tasks.splice(index, 1);
    syncAuthorPayloadTextarea();
    renderAuthorForm();
  });
  card.append(idInput, titleInput, turnsArea, gradersArea, datasetSelect, remove);
  return card;
}

function renderAuthorHistory() {
  const list = $("evalAuthorHistory");
  if (!list) return;
  list.replaceChildren();
  const history = [...(evalState().author.history || [])].reverse();
  if (history.length === 0) {
    list.appendChild(evalEl("p", "meta", "No revisions yet."));
    return;
  }
  for (const entry of history) {
    const row = evalEl("div", "eval-revision-row");
    row.appendChild(evalEl("span", "", `r${entry.revision} · ${entry.status}`));
    row.appendChild(evalEl("span", "eval-rev-meta", `${String(entry.digest).slice(0, 12)}… · ${entry.createdAt || ""}`));
    const view = evalEl("button", "text-button", "View");
    view.type = "button";
    view.addEventListener("click", () => {
      const author = evalState().author;
      author.payload = entry.payload;
      author.viewingRevision = entry.revision;
      renderAuthor();
      setAuthorStatus(`Viewing revision ${entry.revision} (${entry.status}).`);
    });
    row.appendChild(view);
    list.appendChild(row);
  }
}

function localAuthorValidation(kind, payload) {
  const issues = [];
  const ev = evalState();
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return [{ path: "/", code: "INVALID_TYPE", message: "payload must be an object" }];
  }
  if (kind === "suite") {
    if (payload.schemaVersion !== "1.0") issues.push({ path: "/schemaVersion", code: "UNSUPPORTED_SCHEMA_VERSION", message: 'schemaVersion must be "1.0"' });
    const tasks = Array.isArray(payload.tasks) ? payload.tasks : [];
    if (tasks.length === 0) issues.push({ path: "/tasks", code: "EMPTY_TASKS", message: "suite must declare at least one task" });
    const graderNames = new Set((ev.graders || []).map((grader) => grader.name));
    const datasetNames = new Set((ev.datasets || []).map((dataset) => dataset.name));
    tasks.forEach((task, index) => {
      if (!task || typeof task !== "object") return;
      if (!task.id) issues.push({ path: `/tasks/${index}/id`, code: "MISSING_ID", message: "task id is required" });
      if (!Array.isArray(task.turns) || task.turns.length === 0) {
        issues.push({ path: `/tasks/${index}/turns`, code: "EMPTY_TURNS", message: "task must declare at least one turn" });
      }
      const graders = Array.isArray(task.graders) ? task.graders : [];
      graders.forEach((grader, graderIndex) => {
        if (grader?.type === "llm_rubric" && grader.required !== false) {
          issues.push({
            path: `/tasks/${task.id || index}/graders/${graderIndex}`,
            code: "UNQUALIFIED_GRADER",
            message: "required llm_rubric graders need a qualified rubric judge and cannot be published here",
          });
        }
      });
      for (const ref of Array.isArray(task.graderRefs) ? task.graderRefs : []) {
        if (ref && typeof ref.id === "string" && !graderNames.has(ref.id)) {
          issues.push({ path: `/tasks/${task.id || index}/graderRefs`, code: "DANGLING_GRADER_REF", message: `grader "${ref.id}" does not exist in this scope` });
        }
      }
      if (task.datasetRef && typeof task.datasetRef.name === "string" && !datasetNames.has(task.datasetRef.name)) {
        issues.push({ path: `/tasks/${task.id || index}/datasetRef`, code: "DANGLING_DATASET_REF", message: `dataset "${task.datasetRef.name}" does not exist in this scope` });
      }
    });
  } else if (kind === "dataset") {
    const rows = Array.isArray(payload.rows) ? payload.rows : [];
    if (rows.length === 0) issues.push({ path: "/rows", code: "EMPTY_ROWS", message: "dataset must declare at least one row" });
    rows.forEach((row, index) => {
      if (!row?.id) issues.push({ path: `/rows/${index}/id`, code: "MISSING_ID", message: "row id is required" });
      if (!row || !("input" in row)) issues.push({ path: `/rows/${index}/input`, code: "MISSING_INPUT", message: "row input is required" });
    });
  } else if (kind === "grader") {
    const allowed = new Set(["text", "tool_calls", "outcome_state", "effect_receipts", "transcript_limits", "llm_rubric"]);
    if (!allowed.has(payload.type)) issues.push({ path: "/type", code: "UNKNOWN_GRADER", message: `unknown grader type ${JSON.stringify(payload.type ?? null)}` });
  }
  return issues;
}

function parseAuthorPayloadFromTextarea() {
  const text = $("evalAuthorPayload").value;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("payload must be an object");
    }
    evalState().author.payload = parsed;
    return parsed;
  } catch (error) {
    setAuthorStatus(`Could not parse YAML/JSON: ${error.message}`);
    return null;
  }
}

function syncAuthorYamlIntoForm() {
  const parsed = parseAuthorPayloadFromTextarea();
  if (!parsed) return;
  renderAuthorForm();
  setAuthorStatus("YAML synced into the form.");
}

async function validateAuthorDraft() {
  const ev = evalState();
  const kind = ev.author.kind;
  const payload = parseAuthorPayloadFromTextarea();
  if (!payload) return;
  const issues = localAuthorValidation(kind, payload);
  if (ev.author.resourceId) {
    try {
      const result = await apiValidateAuthorResource(kind, ev.author.resourceId, { payload });
      for (const issue of result.issues || []) {
        if (!issues.some((existing) => existing.path === issue.path && existing.code === issue.code)) issues.push(issue);
      }
    } catch (error) {
      issues.push({ path: "/", code: "VALIDATION_FAILED", message: error.message });
    }
  }
  setAuthorOutput([
    issues.length === 0 ? "valid: yes" : "valid: no",
    ...issues.map((issue) => `- ${issue.path} [${issue.code}] ${issue.message}`),
  ]);
  setAuthorStatus(issues.length === 0 ? "Validation passed." : "Validation found issues.");
}

async function saveAuthorDraft() {
  const ev = evalState();
  const author = ev.author;
  const kind = author.kind;
  const payload = parseAuthorPayloadFromTextarea();
  if (!payload) return false;
  const name = $("evalAuthorName").value.trim();
  if (!name) {
    setAuthorStatus("Name is required.");
    return false;
  }
  try {
    if (author.resourceId) {
      const result = await apiSaveAuthorDraft(kind, author.resourceId, {
        payload,
        expectedRevision: author.latestRevision,
      });
      await refreshEvaluationCatalog();
      await loadAuthorResource(kind, author.resourceId);
      setAuthorStatus(`Draft saved (revision ${result.revision.revision}, digest ${String(result.revision.digest).slice(0, 12)}…).`);
    } else {
      const created = await apiCreateAuthorResource(kind, name, payload);
      await refreshEvaluationCatalog();
      await loadAuthorResource(kind, created.resource.id);
      setAuthorStatus(`Draft created (revision ${created.revision.revision}, digest ${String(created.revision.digest).slice(0, 12)}…).`);
    }
    return true;
  } catch (error) {
    if (error.code === "REVISION_CONFLICT") {
      setAuthorStatus("Draft changed in another tab. Your edits are kept for review — load the latest draft before publishing.");
      return false;
    }
    const blockers = error.details?.blockers || error.details?.issues;
    if (Array.isArray(blockers)) {
      setAuthorOutput(blockers.map((entry) => `- ${entry.path} [${entry.code}] ${entry.message}`));
    }
    setAuthorStatus(error.message);
    return false;
  }
}

function jsonDiffLines(before, after, path = "") {
  const lines = [];
  const beforeIsObject = before && typeof before === "object" && !Array.isArray(before);
  const afterIsObject = after && typeof after === "object" && !Array.isArray(after);
  if (beforeIsObject && afterIsObject) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of [...keys].sort()) {
      const childPath = path ? `${path}.${key}` : key;
      if (!(key in after)) lines.push(`- ${childPath}: ${JSON.stringify(before[key])}`);
      else if (!(key in before)) lines.push(`+ ${childPath}: ${JSON.stringify(after[key])}`);
      else lines.push(...jsonDiffLines(before[key], after[key], childPath));
    }
    return lines;
  }
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    lines.push(`~ ${path || "/"}: ${JSON.stringify(before)} → ${JSON.stringify(after)}`);
  }
  return lines;
}

async function publishAuthorDraft() {
  const ev = evalState();
  const author = ev.author;
  if (!author.resourceId) {
    const saved = await saveAuthorDraft();
    if (!saved) return;
  }
  const payload = parseAuthorPayloadFromTextarea();
  if (!payload) return;
  const diff = author.previousPublishedPayload
    ? jsonDiffLines(author.previousPublishedPayload, payload)
    : [];
  try {
    const result = await apiPublishAuthorResource(author.kind, author.resourceId, {
      expectedRevision: author.latestRevision,
    });
    const lines = [`Published revision ${result.revision.revision} · digest ${result.revision.digest}`];
    if (author.previousPublishedPayload) {
      lines.push("", "Changes since previous published revision:");
      lines.push(...(diff.length > 0 ? diff : ["(no changes)"]));
    } else {
      lines.push("First publication — no previous revision to diff.");
    }
    await refreshEvaluationCatalog();
    await loadAuthorResource(author.kind, author.resourceId);
    setAuthorOutput(lines);
    setAuthorStatus(`Published revision ${result.revision.revision}.`);
  } catch (error) {
    const blockers = error.details?.blockers;
    if (Array.isArray(blockers)) {
      setAuthorOutput(blockers.map((entry) => `- ${entry.path} [${entry.code}] ${entry.message}`));
    }
    setAuthorStatus(error.message);
  }
}

// ---------------------------------------------------------------------------
// Compare and baselines (AGT-70)
// ---------------------------------------------------------------------------

function renderCompareSelects() {
  const ev = evalState();
  const terminalRuns = (ev.runs || []).filter((run) => run.status === "completed" || run.status === "failed");
  const fillRunSelect = (select, previous) => {
    if (!select) return;
    select.replaceChildren();
    for (const run of terminalRuns) {
      const candidate = run.candidate || {};
      const option = document.createElement("option");
      option.value = run.id;
      option.textContent = `${String(run.id).slice(0, 8)} · ${candidate.agentName || "?"} v${candidate.version ?? "?"} · r${run.suiteRevision} · ${run.status}`;
      select.appendChild(option);
    }
    if (previous && terminalRuns.some((run) => run.id === previous)) select.value = previous;
  };
  fillRunSelect($("evalCompareBaseline"), $("evalCompareBaseline")?.value);
  fillRunSelect($("evalCompareCandidate"), $("evalCompareCandidate")?.value);
  if (($("evalCompareCandidate")?.options.length || 0) > 1 && $("evalCompareCandidate").value === $("evalCompareBaseline").value) {
    $("evalCompareCandidate").selectedIndex = 1;
  }
  const suiteSelect = $("evalBaselineSuite");
  if (suiteSelect) {
    const previous = suiteSelect.value;
    suiteSelect.replaceChildren();
    for (const suite of ev.suites || []) {
      const option = document.createElement("option");
      option.value = suite.id;
      option.textContent = suite.name;
      suiteSelect.appendChild(option);
    }
    if (previous && (ev.suites || []).some((suite) => suite.id === previous)) suiteSelect.value = previous;
  }
  renderBaselineRunSelect();
  updateBaselinePromoteButton();
}

function renderBaselineRunSelect() {
  const ev = evalState();
  const suiteId = $("evalBaselineSuite")?.value || "";
  const select = $("evalBaselineRun");
  if (!select) return;
  const previous = select.value;
  select.replaceChildren();
  const runs = (ev.runs || []).filter((run) => run.status === "completed" && run.suiteId === suiteId);
  for (const run of runs) {
    const candidate = run.candidate || {};
    const option = document.createElement("option");
    option.value = run.id;
    const when = run.completedAt || run.createdAt || "";
    option.textContent = `${String(run.id).slice(0, 8)} · ${candidate.agentName || "?"} v${candidate.version ?? "?"} · r${run.suiteRevision} · ${when.slice(0, 19).replace("T", " ")}`;
    select.appendChild(option);
  }
  if (previous && runs.some((run) => run.id === previous)) select.value = previous;
  updateBaselinePromoteButton();
}

function updateBaselinePromoteButton() {
  const button = $("evalBaselinePromote");
  if (!button) return;
  const reviewer = canPromoteEvaluationBaseline();
  const hasSelection = Boolean($("evalBaselineSuite")?.value && $("evalBaselineRun")?.value);
  button.disabled = !reviewer || !hasSelection;
  button.title = reviewer
    ? "Promote the selected run as active baseline (does not deploy the target)"
    : "Requires the evaluations:baseline grant or an admin role";
  button.textContent = reviewer ? "Promote baseline" : "Promote baseline (reviewer only)";
}

async function runComparison() {
  const status = $("evalCompareStatus");
  const baselineRunId = $("evalCompareBaseline")?.value;
  const candidateRunId = $("evalCompareCandidate")?.value;
  if (!baselineRunId || !candidateRunId) {
    status.textContent = "Select a baseline run and a candidate run first.";
    return;
  }
  status.textContent = "Comparing…";
  try {
    const payload = await api("POST", "/v1/evaluations/comparisons", {
      baselineRunId,
      candidateRunId,
      variable: $("evalCompareVariable")?.value || "unspecified",
    });
    evalState().compare = payload.comparison;
    renderComparison();
    status.textContent = "Comparison complete.";
  } catch (error) {
    status.textContent = error.message;
  }
}

function invalidateComparison() {
  const ev = evalState();
  if (!ev.compare) return;
  ev.compare = null;
  renderComparison();
  $("evalCompareStatus").textContent = "Selection changed — compare again for a fresh review.";
}

function renderComparison() {
  const ev = evalState();
  const comparison = ev.compare;
  const summary = $("evalCompareSummary");
  const badges = $("evalCompareBadges");
  const tableHost = $("evalCompareTable");
  const config = $("evalCompareConfig");
  summary.replaceChildren();
  badges.replaceChildren();
  tableHost.replaceChildren();
  config.hidden = true;
  $("evalCompareMismatch").hidden = true;
  if (!comparison) return;
  const cards = [
    ["Comparable", comparison.comparable ? "yes" : "no"],
    ["Release ready", comparison.releaseReady ? "yes" : "no"],
    ["Pass@1 delta", `${comparison.totals.passAt1Delta >= 0 ? "+" : ""}${comparison.totals.passAt1Delta}`],
    ["Mean score delta", `${comparison.totals.meanScoreDelta >= 0 ? "+" : ""}${comparison.totals.meanScoreDelta}`],
    ["Cost delta", `${comparison.totals.costDeltaUsd >= 0 ? "+" : ""}$${comparison.totals.costDeltaUsd.toFixed(4)}`],
    ["Trials (base → cand)", `${comparison.totals.baselineTrials} → ${comparison.totals.candidateTrials}`],
  ];
  for (const [label, value] of cards) {
    const cell = evalEl("div", "metric");
    cell.append(evalEl("span", "metric-value", value), evalEl("span", "metric-label", label));
    summary.appendChild(cell);
  }
  const explain = (text) => badges.appendChild(evalEl("div", "", text));
  if (comparison.releaseReady) {
    explain("Release ready: arms are comparable, no missing cases and no per-task regressions.");
  } else {
    for (const blocker of comparison.blockers || []) {
      explain(`${blocker.code}: ${blocker.message}`);
    }
    for (const regression of comparison.regressions || []) {
      explain(`REGRESSION: task ${regression.taskId} passed ${regression.baselinePassed}/${regression.baselineTotal} in baseline vs ${regression.candidatePassed}/${regression.candidateTotal} in candidate.`);
    }
  }
  if (Number(comparison.totals.baselineCoverage ?? 1) < 1 || Number(comparison.totals.candidateCoverage ?? 1) < 1) {
    explain(`Coverage: ${Math.round(Number(comparison.totals.baselineCoverage ?? 0) * 100)}% of baseline trials and ${Math.round(Number(comparison.totals.candidateCoverage ?? 0) * 100)}% of candidate trials were graded.`);
  }
  if ((comparison.tasks || []).length === 0) {
    explain("No matched cases were found across the two arms.");
  }
  const table = document.createElement("table");
  table.className = "data-table";
  table.setAttribute(
    "aria-label",
    `Matched case comparison from run ${String(comparison.baselineRunId).slice(0, 8)} to run ${String(comparison.candidateRunId).slice(0, 8)}`,
  );
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["Task", "Baseline", "Candidate", "Score Δ", "Pass Δ", "Cost Δ", "Duration Δ", "Coverage", "Status", ""]) {
    const th = document.createElement("th");
    th.textContent = label;
    headRow.appendChild(th);
  }
  head.appendChild(headRow);
  table.appendChild(head);
  const body = document.createElement("tbody");
  for (const task of comparison.tasks || []) {
    const row = document.createElement("tr");
    const cells = [
      task.taskId,
      `${task.baselinePassed}/${task.baselineTotal}`,
      `${task.candidatePassed}/${task.candidateTotal}`,
      `${task.scoreDelta >= 0 ? "+" : ""}${task.scoreDelta}`,
      `${task.passDelta >= 0 ? "+" : ""}${task.passDelta}`,
      `${task.candidateCostUsd - task.baselineCostUsd >= 0 ? "+" : ""}$${(task.candidateCostUsd - task.baselineCostUsd).toFixed(4)}`,
      `${(task.durationDeltaMs ?? 0) >= 0 ? "+" : ""}${Number(task.durationDeltaMs ?? 0).toFixed(0)}ms`,
      `${Math.round(Number(task.baselineCoverage ?? 0) * 100)}% → ${Math.round(Number(task.candidateCoverage ?? 0) * 100)}%`,
      task.regression ? "regression" : task.improvement ? "improvement" : "unchanged",
    ];
    for (const value of cells) {
      const td = document.createElement("td");
      td.textContent = value;
      row.appendChild(td);
    }
    const actionCell = document.createElement("td");
    if (task.regression) {
      const button = evalEl("button", "text-button", "Inspect mismatch");
      button.type = "button";
      button.addEventListener("click", () => void inspectComparisonMismatch(task));
      actionCell.appendChild(button);
    }
    row.appendChild(actionCell);
    body.appendChild(row);
  }
  table.appendChild(body);
  tableHost.appendChild(table);
  const configLines = [
    `intended variable: ${comparison.changedInputs.variable ?? "unspecified"}`,
    `target changed: ${comparison.changedInputs.targetChanged}`,
    `baseline target: ${JSON.stringify(comparison.changedInputs.baselineTarget)}`,
    `candidate target: ${JSON.stringify(comparison.changedInputs.candidateTarget)}`,
    `mode changed: ${comparison.changedInputs.modeChanged} (${comparison.changedInputs.baselineMode} → ${comparison.changedInputs.candidateMode})`,
    `suite changed: ${comparison.suite.suiteChanged} (${String(comparison.suite.baselineSuiteDigest).slice(0, 10)}… → ${String(comparison.suite.candidateSuiteDigest).slice(0, 10)}…)`,
    `missing in candidate: ${(comparison.missing.missingInCandidate || []).join(", ") || "none"}`,
    `missing in baseline: ${(comparison.missing.missingInBaseline || []).join(", ") || "none"}`,
    `coverage (graded/all trials): ${Math.round(Number(comparison.totals.baselineCoverage ?? 0) * 100)}% → ${Math.round(Number(comparison.totals.candidateCoverage ?? 0) * 100)}%`,
    `avg duration: ${Number(comparison.totals.baselineAvgDurationMs ?? 0).toFixed(0)}ms → ${Number(comparison.totals.candidateAvgDurationMs ?? 0).toFixed(0)}ms`,
    `baseline cost: $${Number(comparison.totals.baselineCostUsd ?? 0).toFixed(4)} · candidate cost: $${Number(comparison.totals.candidateCostUsd ?? 0).toFixed(4)}`,
  ];
  config.textContent = configLines.join("\n");
  config.hidden = false;
}

async function inspectComparisonMismatch(task) {
  const baselineRunId = $("evalCompareBaseline")?.value;
  const candidateRunId = $("evalCompareCandidate")?.value;
  const box = $("evalCompareMismatch");
  box.hidden = false;
  box.replaceChildren(evalEl("p", "meta", "Loading candidate mismatch…"));
  try {
    const trialsPayload = await api("GET", `/v1/evaluations/runs/${encodeURIComponent(candidateRunId)}/trials`);
    const trial = (trialsPayload.trials || []).find((entry) => entry.taskId === task.taskId && entry.passed !== true);
    if (!trial) {
      box.replaceChildren(evalEl("p", "meta", `No failing candidate trial found for task ${task.taskId}.`));
      return;
    }
    const detailPayload = await api(
      "GET",
      `/v1/evaluations/runs/${encodeURIComponent(candidateRunId)}/trials/${encodeURIComponent(trial.trialId)}`,
    );
    const detail = detailPayload.trial;
    box.replaceChildren();
    box.appendChild(evalEl("h4", "", `Mismatch · task ${task.taskId} · candidate trial ${detail.trialId}`));
    box.appendChild(evalEl("p", "meta", `Baseline ${task.baselinePassed}/${task.baselineTotal} passed · candidate ${task.candidatePassed}/${task.candidateTotal} passed (baseline ${baselineRunId.slice(0, 8)} → candidate ${candidateRunId.slice(0, 8)})`));
    const traceVisible = detailPayload.traceVisible === true;
    for (const grade of detail.grades || []) {
      if (grade.passed === true) continue;
      const card = evalEl("div", "eval-trial-row");
      const text = evalEl("div");
      text.appendChild(evalEl("div", "eval-trial-label", `${grade.type} · ${grade.status}`));
      if (traceVisible) {
        if (grade.expected) text.appendChild(evalEl("div", "meta", `expected: ${grade.expected}`));
        if (grade.observed) text.appendChild(evalEl("div", "meta", `observed: ${grade.observed}`));
        if (grade.message) text.appendChild(evalEl("div", "meta", `message: ${grade.message}`));
      } else {
        text.appendChild(evalEl("div", "meta", "Trace details hidden — requires evaluations:trace."));
      }
      card.appendChild(text);
      box.appendChild(card);
    }
  } catch (error) {
    box.replaceChildren(evalEl("p", "meta", error.message));
  }
}

async function loadEvaluationBaseline() {
  const ev = evalState();
  const suiteId = $("evalBaselineSuite")?.value || "";
  if (!suiteId) return;
  const payload = await api("GET", `/v1/evaluations/baselines?suiteId=${encodeURIComponent(suiteId)}`);
  ev.baseline = { suiteId, ...payload };
  const info = $("evalBaselineInfo");
  const historyHost = $("evalBaselineHistory");
  historyHost.replaceChildren();
  if (payload.active) {
    info.textContent = `Active baseline r${payload.active.revision} · ${payload.active.label} · run ${String(payload.active.runId).slice(0, 8)} · suite digest ${String(payload.active.suiteDigest).slice(0, 10)}…`;
  } else {
    info.textContent = "No active baseline for this suite in this scope.";
  }
  for (const entry of payload.history || []) {
    const row = evalEl("div", "eval-revision-row");
    row.append(
      evalEl("span", "", `r${entry.revision}${entry.isActive ? " · active" : " · superseded"}`),
      evalEl("span", "eval-rev-meta", `${entry.label} · run ${String(entry.runId).slice(0, 8)} · ${entry.approvedByPrincipalId || ""}${entry.createdAt ? ` · ${String(entry.createdAt).slice(0, 10)}` : ""}`),
    );
    historyHost.appendChild(row);
  }
  updateBaselinePromoteButton();
}

async function promoteEvaluationBaseline() {
  const ev = evalState();
  const status = $("evalBaselineStatus");
  if (!canPromoteEvaluationBaseline()) {
    status.textContent = "Baseline promotion requires the evaluations:baseline grant or admin role.";
    return;
  }
  const suiteId = $("evalBaselineSuite")?.value;
  const runId = $("evalBaselineRun")?.value;
  if (!suiteId || !runId) {
    status.textContent = "Choose a suite and a completed run to promote.";
    return;
  }
  if (!window.confirm("Promote this run as the active baseline? This changes review baselines only and does not deploy the target.")) {
    return;
  }
  const expectedRevision = ev.baseline.suiteId === suiteId && ev.baseline.active ? ev.baseline.active.revision : 0;
  status.textContent = "Promoting…";
  try {
    const payload = await api("POST", "/v1/evaluations/baselines", {
      suiteId,
      runId,
      expectedRevision,
      label: $("evalBaselineLabel")?.value.trim() || undefined,
    });
    status.textContent = `Baseline promoted: revision ${payload.baseline.revision} (${payload.baseline.label}).`;
    $("evalBaselineLabel").value = "";
    await loadEvaluationBaseline();
  } catch (error) {
    status.textContent = error.message;
  }
}



// ---------------------------------------------------------------------------
// Plan 6 governance console (AGT-71/72/74/75/76/77): captures wizard and
// queue, gate policies and release eligibility, target mappings, judge
// connections/calibrations and evaluation worker health/controls. All calls
// use documented /v1 evaluation APIs; secrets are never stored or rendered.
// ---------------------------------------------------------------------------

function governanceState() {
  if (!state.governance) {
    state.governance = {
      policies: [],
      policyDetail: null,
      editingPolicyId: null,
      policyExpectedRevision: null,
      mappings: [],
      mappingDetails: {},
      judgeConnections: [],
      judgeCalibrations: new Map(),
      judgeEditingId: null,
      judgeEditingRevision: null,
      eligibility: null,
      eligibilityAgentDetail: null,
      eligibilityActivation: null,
      eligibilityVersions: [],
      workerHealth: null,
      workerLimits: null,
      workerDrainProcedure: "",
      captures: [],
      wizard: null,
      suiteDestinations: [],
      loadingPromise: null,
      formsInitialized: false,
    };
  }
  return state.governance;
}

function sessionHasGrant(grant) {
  const session = state.session;
  if (!session) return false;
  if (session.role === "admin") return true;
  const grants = Array.isArray(session.grants) ? session.grants : [];
  return grants.includes("*") || grants.includes(grant);
}

function canCaptureSource() {
  return sessionHasGrant("evaluations:capture");
}

function canReviewCapture() {
  return sessionHasGrant("evaluations:review");
}

function canWriteAgentsConsole() {
  return sessionHasGrant("agents:write");
}

function canManageGateConsole() {
  return sessionHasGrant("evaluations:gate");
}

function canManageEvaluationWorker() {
  return state.session?.role === "admin";
}

function govErrorText(error) {
  return `${error?.code ? `${error.code}: ` : ""}${error?.message || "Request failed."}${
    error?.requestId ? ` Request ID: ${error.requestId}` : ""
  }`;
}

function setGovError(id, message) {
  const node = $(id);
  if (!node) return;
  if (!message) {
    node.hidden = true;
    node.textContent = "";
    return;
  }
  node.hidden = false;
  node.textContent = message;
}

function setGovStatus(id, message) {
  const node = $(id);
  if (node) node.textContent = message || "";
}

function setCaptureWizardError(message) {
  setGovError("captureWizardError", message);
}

function setCaptureWizardStatus(message) {
  setGovStatus("captureWizardStatus", message);
}

function govValue(value, fallback = "—") {
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return fallback;
    }
  }
  return String(value);
}

function govShortDigest(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return text ? `${text.slice(0, 16)}${text.length > 16 ? "…" : ""}` : "—";
}

function parseOptionalNumber(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseCsvList(value) {
  return String(value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function defaultGatePolicyPayload() {
  return {
    schemaVersion: "1.0",
    allowedModes: ["mock", "sandbox"],
    expirySeconds: 86400,
    requiredSuites: [],
    forbiddenEffects: { requireZeroHardViolations: true, requireCleanupComplete: true, codes: [] },
    bindingPolicy: { requireExactCandidate: true, requireExactContracts: true, requiredMappings: [] },
    mappingRefs: [],
  };
}

function formatGateForbiddenEffects(value) {
  if (Array.isArray(value)) return value.join(", ");
  if (value && typeof value === "object") return JSON.stringify(value);
  return value === null || value === undefined ? "" : String(value);
}

function parseGateForbiddenEffects(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`Forbidden effects JSON is invalid: ${error.message}`, { cause: error });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Forbidden effects must be a JSON object or comma-separated codes.");
    }
    return parsed;
  }
  return { ...defaultGatePolicyPayload().forbiddenEffects, codes: parseCsvList(trimmed) };
}

function defaultTargetMappingPayload() {
  return {
    sourceBinding: {},
    targetBinding: {},
    contractFingerprints: [],
    allowedDifferences: [],
  };
}

function resetJudgeForm() {
  const gov = governanceState();
  gov.judgeEditingId = null;
  gov.judgeEditingRevision = null;
  if (!$("evalJudgeName")) return;
  $("evalJudgeName").value = "";
  $("evalJudgeProvider").value = "";
  $("evalJudgeModel").value = "";
  $("evalJudgeBaseUrl").value = "";
  $("evalJudgeApiKey").value = "";
  $("evalJudgeEnabled").checked = false;
  $("evalJudgeAllowToolArguments").checked = false;
  $("evalJudgeAllowRawTrace").checked = false;
  $("evalJudgeMaxUsdPerRun").value = "";
  $("evalJudgeMaxUsdPerDay").value = "";
  for (const checkbox of document.querySelectorAll(".eval-judge-allowed-field")) {
    checkbox.checked = checkbox.value === "finalOutput" || checkbox.value === "assistantTranscript";
  }
  $("evalJudgeEditorTitle").textContent = "New judge connection";
  $("evalJudgeSave").textContent = "Create connection";
  $("evalJudgeMeta").textContent = "New connection — API key is write-only and cleared after save.";
  $("evalJudgeApiKey").placeholder = "Write-only API key";
}

function initGovernanceForms() {
  const gov = governanceState();
  if (gov.formsInitialized) return;
  if (!$("evalGatePolicyPayload")) return;
  gov.formsInitialized = true;
  fillGatePolicyForm("", defaultGatePolicyPayload());
  gov.editingPolicyId = null;
  gov.policyExpectedRevision = null;
  $("evalGatePolicyEditorTitle").textContent = "New gate policy draft";
  $("evalGatePolicyPublish").disabled = true;
  $("evalGatePolicyMeta").textContent = "New unsaved policy draft.";
  renderGatePolicyRevisions(null, []);
  renderGateBindRevisionSelect([]);
  $("evalTargetMappingPayload").value = JSON.stringify(defaultTargetMappingPayload(), null, 2);
  $("evalTargetMappingRevisionPayload").value = JSON.stringify(defaultTargetMappingPayload(), null, 2);
  resetJudgeForm();
  if ($("evalJudgeSamples")) {
    $("evalJudgeSamples").replaceChildren();
    addJudgeSampleRow({ expectedPassed: true, observedPassed: true, label: "positive" });
  }
  renderCaptureGraders([]);
  $("captureExpectedSummary").value = "";
  $("captureFailingControl").value = "";
  $("captureCorrectedFixture").value = JSON.stringify(
    { finalOutput: "", assistantTranscript: "", toolCalls: [], outcomeState: {} },
    null,
    2,
  );
  renderEligibility();
  renderWorkerPanel();
  renderCapturesQueue();
  applyGovernancePermissions();
}

function resetGovernanceView() {
  state.governance = null;
  const dialog = $("captureWizardDialog");
  if (dialog?.open) {
    try {
      dialog.close();
    } catch {
      // ignore close failure during reset
    }
  }
  for (const id of [
    "evalGatePolicyList",
    "evalGatePolicyRevisions",
    "evalGateBindAgent",
    "evalGateBindRevision",
    "evalEligibilityAgent",
    "evalEligibilityVersion",
    "evalEligibilityResult",
    "evalTargetMappingList",
    "evalTargetMappingRevisionTarget",
    "evalJudgeConnectionList",
    "evalJudgeSamples",
    "evalJudgeCalibrationList",
    "evalJudgeCalConnection",
    "evalWorkerHealth",
    "evalWorkerPausedState",
    "evalCapturesList",
    "captureWizardPreview",
    "captureWizardMaskingReport",
    "captureWizardResultBody",
    "captureWizardSourceSummary",
    "captureGradersList",
  ]) {
    $(id)?.replaceChildren();
  }
  for (const id of [
    "evalGatePolicyError",
    "evalTargetMappingsError",
    "evalJudgeError",
    "evalWorkerError",
    "evalCapturesError",
    "evalEligibilityError",
    "captureWizardError",
  ]) {
    setGovError(id, "");
  }
  for (const id of [
    "evalGatePolicyStatus",
    "evalGateBindStatus",
    "evalEligibilityStatus",
    "evalTargetMappingsStatus",
    "evalJudgeStatus",
    "evalJudgeCalStatus",
    "evalWorkerStatus",
    "evalCapturesStatus",
    "captureWizardStatus",
  ]) {
    setGovStatus(id, "");
  }
  for (const id of [
    "evalGatePolicyName",
    "evalGateAllowedModes",
    "evalGateExpirySeconds",
    "evalGateForbiddenEffects",
    "evalGateRequiredSuites",
    "evalGateMappingRefs",
    "evalGatePolicyPayload",
    "evalGatePolicyMeta",
    "evalTargetMappingName",
    "evalTargetMappingPayload",
    "evalTargetMappingRevisionPayload",
    "evalJudgeName",
    "evalJudgeProvider",
    "evalJudgeModel",
    "evalJudgeBaseUrl",
    "evalJudgeApiKey",
    "evalJudgeMaxUsdPerRun",
    "evalJudgeMaxUsdPerDay",
    "evalJudgeCalGraderRef",
    "evalJudgeCalRubricDigest",
    "evalJudgeCalPromptDigest",
    "evalJudgeCalCorpusDigest",
    "evalJudgeCalMinAgreement",
    "evalJudgeCalMaxFalsePassRate",
    "evalWorkerMaxConcurrentRuns",
    "evalWorkerMaxConcurrentTrials",
    "evalWorkerMaxCostUsdPerDay",
    "evalWorkerReservedInteractiveSlots",
    "evalWorkerDrainProcedureText",
    "captureWizardSelection",
    "captureExpectedSummary",
    "captureFailingControl",
    "captureCorrectedFixture",
    "captureDecisionReason",
    "captureWizardPermissionNote",
  ]) {
    const node = $(id);
    if (!node) continue;
    if (node.tagName === "INPUT" || node.tagName === "TEXTAREA") node.value = "";
    else node.textContent = "";
  }
  for (const id of [
    "captureWizardPreviewSection",
    "captureWizardReviewSection",
    "captureWizardResult",
    "captureWizardSelectionLabel",
    "captureWizardPropose",
    "capturePublishSuite",
  ]) {
    const node = $(id);
    if (node) node.hidden = true;
  }
  for (const id of [
    "evalGatePolicyEditor",
    "evalGateBindControls",
    "evalTargetMappingCreateBlock",
    "evalTargetMappingRevisionBlock",
    "evalJudgeEditor",
    "evalJudgeCalibrationCreateBlock",
  ]) {
    const node = $(id);
    if (node) node.hidden = false;
  }
}

function applyGovernancePermissions() {
  const writeAgents = canWriteAgentsConsole();
  const gateWrite = canManageGateConsole();
  const capture = canCaptureSource();
  const review = canReviewCapture();
  const admin = canManageEvaluationWorker();
  const setHidden = (id, hidden) => {
    const node = $(id);
    if (node) node.hidden = hidden;
  };
  setHidden("evalGatePolicyReadOnly", gateWrite);
  setHidden("evalGatePolicyEditor", !gateWrite);
  setHidden("evalGateBindControls", !gateWrite);
  setHidden("evalTargetMappingReadOnly", gateWrite);
  setHidden("evalTargetMappingCreateBlock", !gateWrite);
  setHidden("evalTargetMappingRevisionBlock", !gateWrite);
  setHidden("evalJudgeReadOnly", writeAgents);
  setHidden("evalJudgeEditor", !writeAgents);
  setHidden("evalJudgeCalibrationCreateBlock", !writeAgents);
  setHidden("evalWorkerReadOnly", admin);
  setHidden("evalCapturesReadOnly", capture || review);
  const capturesRefresh = $("evalCapturesRefresh");
  if (capturesRefresh) {
    capturesRefresh.disabled = !(capture || review);
    capturesRefresh.title = capture || review ? "" : "Requires evaluations:capture or evaluations:review grant";
  }
  const workerControls = $("evalWorkerControls");
  if (workerControls) {
    for (const node of workerControls.querySelectorAll("input, button")) {
      node.disabled = !admin;
    }
  }
  const propose = $("captureWizardPropose");
  if (propose) {
    propose.disabled = !capture;
    propose.title = capture ? "" : "Requires evaluations:capture grant or admin role";
  }
  for (const id of ["captureReviewSubmit", "captureRejectSubmit", "captureWithdrawSubmit", "captureExpireSubmit"]) {
    const node = $(id);
    if (!node) continue;
    if (id === "captureWithdrawSubmit") node.disabled = !(review || capture);
    else node.disabled = !review;
  }
  const destination = $("captureDestinationSuite");
  if (destination) {
    destination.disabled = !writeAgents;
    destination.title = writeAgents ? "" : "Requires agents:write grant or admin role to add a suite destination";
  }
}

async function loadGovernanceConsole() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  if (gov.loadingPromise) return gov.loadingPromise;
  initGovernanceForms();
  applyGovernancePermissions();
  gov.loadingPromise = (async () => {
    try {
      await Promise.all([
        loadGatePolicies(),
        loadTargetMappings(),
        loadJudgeConnections(),
        loadWorkerConsole(),
        loadCapturesQueue(),
        loadEligibilityAgents(),
      ]);
      if (epoch !== state.scopeEpoch || state.governance !== gov) return;
      gov.loaded = true;
      renderGatePolicyList();
      renderGateBindAgentSelect();
      renderEligibility();
      renderTargetMappings();
      renderJudgeConnections();
      renderJudgeCalibrations();
      renderWorkerPanel();
      renderCapturesQueue();
      applyGovernancePermissions();
    } finally {
      if (state.governance === gov) gov.loadingPromise = null;
    }
  })();
  return gov.loadingPromise;
}

// ---------------------------------------------------------------------------
// Gate policies and release eligibility (AGT-74/75)
// ---------------------------------------------------------------------------

function fillGatePolicyForm(name, payload) {
  const p = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : defaultGatePolicyPayload();
  $("evalGatePolicyName").value = name || "";
  $("evalGateAllowedModes").value = Array.isArray(p.allowedModes) ? p.allowedModes.join(", ") : "";
  $("evalGateExpirySeconds").value =
    p.expirySeconds === null || p.expirySeconds === undefined ? "" : String(p.expirySeconds);
  $("evalGateForbiddenEffects").value = formatGateForbiddenEffects(p.forbiddenEffects);
  $("evalGateRequiredSuites").value = JSON.stringify(
    Array.isArray(p.requiredSuites) ? p.requiredSuites : [],
    null,
    2,
  );
  const mappingRefs = Array.isArray(p.mappingRefs)
    ? p.mappingRefs
    : Array.isArray(p.bindingPolicy?.requiredMappings)
      ? p.bindingPolicy.requiredMappings
      : [];
  $("evalGateMappingRefs").value = JSON.stringify(mappingRefs, null, 2);
  $("evalGatePolicyPayload").value = JSON.stringify(p, null, 2);
}

function readGatePolicyPayloadTextarea() {
  let parsed;
  try {
    parsed = JSON.parse($("evalGatePolicyPayload").value || "{}");
  } catch (error) {
    throw new Error(`Gate policy payload must be valid JSON: ${error.message}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Gate policy payload must be a JSON object.");
  }
  return parsed;
}

function buildGatePolicyPayloadFromForm() {
  const payload = { ...readGatePolicyPayloadTextarea() };
  payload.allowedModes = parseCsvList($("evalGateAllowedModes").value);
  const expiryRaw = $("evalGateExpirySeconds").value.trim();
  if (expiryRaw === "") delete payload.expirySeconds;
  else {
    const expiry = Number(expiryRaw);
    if (!Number.isFinite(expiry) || expiry < 0) throw new Error("Expiry seconds must be a non-negative number.");
    payload.expirySeconds = Math.trunc(expiry);
  }
  payload.forbiddenEffects = parseGateForbiddenEffects($("evalGateForbiddenEffects").value);
  const requiredRaw = $("evalGateRequiredSuites").value.trim();
  if (requiredRaw) {
    let parsed;
    try {
      parsed = JSON.parse(requiredRaw);
    } catch (error) {
      throw new Error(`Required suites must be valid JSON: ${error.message}`, { cause: error });
    }
    if (!Array.isArray(parsed)) throw new Error("Required suites must be a JSON array.");
    payload.requiredSuites = parsed;
  } else {
    payload.requiredSuites = [];
  }
  const refsRaw = $("evalGateMappingRefs").value.trim();
  if (refsRaw) {
    let parsed;
    try {
      parsed = JSON.parse(refsRaw);
    } catch (error) {
      throw new Error(`Mapping refs must be valid JSON: ${error.message}`, { cause: error });
    }
    if (!Array.isArray(parsed)) throw new Error("Mapping refs must be a JSON array.");
    payload.mappingRefs = parsed;
    payload.bindingPolicy = { ...(payload.bindingPolicy || {}), requiredMappings: parsed };
  } else {
    payload.mappingRefs = [];
    if (payload.bindingPolicy && typeof payload.bindingPolicy === "object") {
      payload.bindingPolicy = { ...payload.bindingPolicy, requiredMappings: [] };
    }
  }
  return payload;
}

function syncGatePayloadFromStructuredFields() {
  try {
    const payload = buildGatePolicyPayloadFromForm();
    $("evalGatePolicyPayload").value = JSON.stringify(payload, null, 2);
  } catch {
    // Keep editing; validation errors are shown on save.
  }
}

function syncGateStructuredFieldsFromPayload() {
  try {
    const payload = readGatePolicyPayloadTextarea();
    $("evalGateAllowedModes").value = Array.isArray(payload.allowedModes) ? payload.allowedModes.join(", ") : "";
    $("evalGateExpirySeconds").value =
      payload.expirySeconds === null || payload.expirySeconds === undefined ? "" : String(payload.expirySeconds);
    $("evalGateForbiddenEffects").value = formatGateForbiddenEffects(payload.forbiddenEffects);
    $("evalGateRequiredSuites").value = JSON.stringify(
      Array.isArray(payload.requiredSuites) ? payload.requiredSuites : [],
      null,
      2,
    );
    const refs = Array.isArray(payload.mappingRefs)
      ? payload.mappingRefs
      : Array.isArray(payload.bindingPolicy?.requiredMappings)
        ? payload.bindingPolicy.requiredMappings
        : [];
    $("evalGateMappingRefs").value = JSON.stringify(refs, null, 2);
  } catch {
    // Invalid JSON stays in the authoritative textarea until corrected.
  }
}

function gatePolicyLatestRevisionNumber(policy, revisions) {
  const sorted = [...(revisions || [])].sort((a, b) => Number(a.revision ?? 0) - Number(b.revision ?? 0));
  const latest = sorted[sorted.length - 1];
  const value = latest?.revision ?? policy?.latestRevision ?? policy?.revision;
  const num = Number(value);
  return Number.isInteger(num) ? num : null;
}

async function loadGatePolicies() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  try {
    const payload = await api("GET", "/v1/evaluations/gate-policies");
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    gov.policies = payload.policies || [];
    setGovError("evalGatePolicyError", "");
    renderGatePolicyList();
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalGatePolicyError", govErrorText(error));
  }
}

function renderGatePolicyList() {
  const gov = governanceState();
  const host = $("evalGatePolicyList");
  if (!host) return;
  host.replaceChildren();
  if (!gov.policies.length) host.appendChild(evalEl("p", "meta", "No gate policies in this scope."));
  for (const policy of gov.policies) {
    const row = evalEl("article", "eval-revision-row eval-gov-item");
    row.dataset.policyId = String(policy.id ?? "");
    row.dataset.testid = "gate-policy-row";
    const main = evalEl("div", "eval-gov-item-main");
    main.appendChild(evalEl("div", "eval-gov-item-title", String(policy.name ?? policy.id ?? "policy")));
    const latestRevision = policy.latestRevision ?? policy.revision ?? "?";
    const latestStatus = policy.latestStatus ?? policy.status ?? "draft";
    const latestDigest = policy.latestDigest ?? policy.digest ?? "";
    main.appendChild(
      evalEl(
        "div",
        "meta",
        `r${latestRevision} · ${latestStatus}${latestDigest ? ` · digest ${govShortDigest(latestDigest)}` : ""}`,
      ),
    );
    const open = evalEl("button", "btn secondary", "Open");
    open.type = "button";
    open.dataset.testid = "gate-policy-open";
    open.addEventListener("click", () => void openGatePolicy(policy.id));
    row.append(main, open);
    host.appendChild(row);
  }
  renderGateBindAgentSelect();
}

function renderGatePolicyRevisions(policy, revisions) {
  const host = $("evalGatePolicyRevisions");
  if (!host) return;
  host.replaceChildren();
  const items = [...(revisions || [])].sort((a, b) => Number(a.revision ?? 0) - Number(b.revision ?? 0));
  if (!items.length) {
    host.appendChild(evalEl("p", "meta", "No revisions loaded."));
    return;
  }
  for (const revision of items) {
    const row = evalEl("div", "eval-revision-row");
    row.dataset.revision = String(revision.revision ?? "");
    row.dataset.testid = "gate-policy-revision";
    row.dataset.revisionStatus = String(revision.status ?? "");
    row.appendChild(evalEl("span", "", `r${revision.revision ?? "?"} · ${revision.status ?? "draft"}`));
    row.appendChild(
      evalEl(
        "span",
        "meta eval-rev-meta",
        `digest ${revision.digest ?? revision.payloadDigest ?? "—"}${
          revision.id ? ` · revision id ${String(revision.id).slice(0, 8)}` : ""
        }`,
      ),
    );
    const view = evalEl("button", "btn secondary", "View payload");
    view.type = "button";
    view.addEventListener("click", () => {
      const pre = evalEl("pre", "draft-compare", JSON.stringify(revision.payload ?? {}, null, 2));
      const wrap = evalEl("div", "eval-gov-details");
      wrap.appendChild(pre);
      row.appendChild(wrap);
      view.disabled = true;
    });
    row.appendChild(view);
    host.appendChild(row);
  }
}

function renderGateBindAgentSelect() {
  const select = $("evalGateBindAgent");
  if (!select) return;
  const previous = select.value;
  select.replaceChildren();
  const scopeOption = document.createElement("option");
  scopeOption.value = "";
  scopeOption.textContent = "(workspace scope binding)";
  select.appendChild(scopeOption);
  for (const agent of state.agents || []) {
    const option = document.createElement("option");
    option.value = agent.id;
    option.textContent = agent.name || agent.id;
    select.appendChild(option);
  }
  if (previous && [...select.options].some((option) => option.value === previous)) select.value = previous;
}

function renderGateBindRevisionSelect(revisions) {
  const select = $("evalGateBindRevision");
  if (!select) return;
  const previous = select.value;
  select.replaceChildren();
  const items = [...(revisions || [])].sort((a, b) => Number(a.revision ?? 0) - Number(b.revision ?? 0));
  if (!items.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "Open a published policy first";
    select.appendChild(option);
    return;
  }
  for (const revision of items) {
    const option = document.createElement("option");
    option.value = String(revision.id ?? revision.policyRevisionId ?? revision.revision ?? "");
    option.textContent = `r${revision.revision ?? "?"} · ${revision.status ?? "draft"}${
      revision.digest ? ` · digest ${govShortDigest(revision.digest)}` : ""
    }${String(revision.status ?? "") !== "published" ? " (publish before binding)" : ""}`;
    select.appendChild(option);
  }
  const published = items.filter((revision) => String(revision.status ?? "") === "published");
  const preferred = published[published.length - 1] || items[items.length - 1];
  if (preferred) select.value = String(preferred.id ?? preferred.policyRevisionId ?? preferred.revision ?? "");
  void previous;
}

async function openGatePolicy(policyId) {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalGatePolicyError", "");
  try {
    const detail = await api("GET", `/v1/evaluations/gate-policies/${encodeURIComponent(policyId)}`);
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    const revisions = Array.isArray(detail.revisions)
      ? detail.revisions
      : detail.revision
        ? [detail.revision]
        : [];
    const sorted = [...revisions].sort((a, b) => Number(a.revision ?? 0) - Number(b.revision ?? 0));
    const latest = sorted[sorted.length - 1] || null;
    const policy = detail.policy || detail.resource || { id: policyId };
    gov.policyDetail = { policy, revisions: sorted };
    gov.editingPolicyId = policyId;
    gov.policyExpectedRevision = gatePolicyLatestRevisionNumber(policy, sorted) ?? 1;
    fillGatePolicyForm(policy.name ?? "", latest?.payload ?? policy.payload ?? defaultGatePolicyPayload());
    $("evalGatePolicyEditorTitle").textContent = `Edit gate policy: ${policy.name ?? policyId}`;
    $("evalGatePolicyPublish").disabled = !canManageGateConsole();
    $("evalGatePolicyMeta").textContent =
      `Policy ${policy.id ?? policyId} · latest revision ${gov.policyExpectedRevision} (${
        latest?.status ?? policy.latestStatus ?? "draft"
      })${latest?.digest ? ` · digest ${latest.digest}` : ""}`;
    renderGatePolicyRevisions(policy, sorted);
    renderGateBindRevisionSelect(sorted);
    applyGovernancePermissions();
    if (!canManageGateConsole()) $("evalGatePolicyPublish").disabled = true;
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalGatePolicyError", govErrorText(error));
  }
}

function newGatePolicyDraft() {
  const gov = governanceState();
  gov.editingPolicyId = null;
  gov.policyExpectedRevision = null;
  gov.policyDetail = null;
  fillGatePolicyForm("", defaultGatePolicyPayload());
  $("evalGatePolicyEditorTitle").textContent = "New gate policy draft";
  $("evalGatePolicyPublish").disabled = true;
  $("evalGatePolicyMeta").textContent = "New unsaved policy draft.";
  renderGatePolicyRevisions(null, []);
  renderGateBindRevisionSelect([]);
  setGovStatus("evalGatePolicyStatus", "Started a new gate policy draft.");
  setGovError("evalGatePolicyError", "");
}

async function saveGatePolicyDraft() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalGatePolicyError", "");
  if (!canManageGateConsole()) {
    setGovError("evalGatePolicyError", "FORBIDDEN: evaluations:gate grant or admin role is required to edit gate policies.");
    return;
  }
  const name = $("evalGatePolicyName").value.trim();
  if (!name) {
    setGovError("evalGatePolicyError", "Policy name is required.");
    $("evalGatePolicyName").focus();
    return;
  }
  let payload;
  try {
    payload = buildGatePolicyPayloadFromForm();
  } catch (error) {
    setGovError("evalGatePolicyError", error.message);
    return;
  }
  $("evalGatePolicyPayload").value = JSON.stringify(payload, null, 2);
  const editingId = gov.editingPolicyId;
  const expectedRevision = gov.policyExpectedRevision;
  try {
    if (!editingId) {
      const result = await api("POST", "/v1/evaluations/gate-policies", { name, payload });
      if (epoch !== state.scopeEpoch || state.governance !== gov) return;
      const policyId = result.policy?.id ?? result.policyId ?? result.revision?.policyId ?? null;
      const revisionNumber = result.revision?.revision ?? result.policy?.latestRevision ?? 1;
      await loadGatePolicies();
      if (policyId) await openGatePolicy(policyId);
      setGovStatus("evalGatePolicyStatus", `Gate policy draft created (revision ${revisionNumber}).`);
    } else {
      const result = await api("PUT", `/v1/evaluations/gate-policies/${encodeURIComponent(editingId)}/draft`, {
        expectedRevision,
        payload,
      });
      if (epoch !== state.scopeEpoch || state.governance !== gov) return;
      const revisionNumber = result.revision?.revision ?? expectedRevision;
      await loadGatePolicies();
      await openGatePolicy(editingId);
      setGovStatus(
        "evalGatePolicyStatus",
        `Gate policy draft saved (revision ${revisionNumber}). Publish before binding.`,
      );
    }
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalGatePolicyError", govErrorText(error));
  }
}

async function publishGatePolicy() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalGatePolicyError", "");
  if (!canManageGateConsole()) {
    setGovError("evalGatePolicyError", "FORBIDDEN: evaluations:gate grant or admin role is required to publish gate policies.");
    return;
  }
  if (!gov.editingPolicyId) {
    setGovError("evalGatePolicyError", "Open or save a gate policy draft before publishing.");
    return;
  }
  const policyId = gov.editingPolicyId;
  const expectedRevision = gov.policyExpectedRevision;
  try {
    const result = await api("POST", `/v1/evaluations/gate-policies/${encodeURIComponent(policyId)}/publish`, {
      expectedRevision,
    });
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    const revisionNumber =
      result.revision?.revision ?? result.policy?.latestRevision ?? result.policyRevision?.revision ?? expectedRevision;
    await loadGatePolicies();
    await openGatePolicy(policyId);
    setGovStatus(
      "evalGatePolicyStatus",
      `Gate policy revision ${revisionNumber} published. Publishing a policy only changes release evidence rules; no deployment was changed.`,
    );
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalGatePolicyError", govErrorText(error));
  }
}

async function bindGatePolicy() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalGatePolicyError", "");
  setGovStatus("evalGateBindStatus", "");
  if (!canManageGateConsole()) {
    setGovStatus("evalGateBindStatus", "Read-only: evaluations:gate grant or admin role is required to bind policies.");
    return;
  }
  if (!gov.editingPolicyId) {
    setGovStatus("evalGateBindStatus", "Open a gate policy first.");
    return;
  }
  const policyRevisionId = $("evalGateBindRevision").value;
  const agentId = $("evalGateBindAgent").value;
  if (!policyRevisionId) {
    setGovStatus("evalGateBindStatus", "Publish a policy revision before binding.");
    return;
  }
  try {
    const result = await api(
      "POST",
      `/v1/evaluations/gate-policies/${encodeURIComponent(gov.editingPolicyId)}/bind`,
      {
        ...(agentId ? { agentId } : {}),
        policyRevisionId,
      },
    );
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    const binding = result.binding || {};
    setGovStatus(
      "evalGateBindStatus",
      `Policy revision ${binding.policyRevisionId ?? policyRevisionId} bound${
        binding.agentId ? ` to agent ${binding.agentId}` : " to workspace scope"
      }${binding.digest ? ` · digest ${binding.digest}` : ""}. No deployment was changed; refresh eligibility to see current evidence.`,
    );
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovStatus("evalGateBindStatus", govErrorText(error));
  }
}

async function loadEligibilityAgents() {
  const gov = governanceState();
  const select = $("evalEligibilityAgent");
  if (select) {
    const previous = select.value || gov.eligibilityAgentId || "";
    select.replaceChildren();
    for (const agent of state.agents || []) {
      const option = document.createElement("option");
      option.value = agent.id;
      option.textContent = agent.name || agent.id;
      select.appendChild(option);
    }
    if (previous && [...select.options].some((option) => option.value === previous)) select.value = previous;
  }
  if (select && select.value && !gov.eligibilityAgentDetail) {
    try {
      await loadEligibilityVersions(select.value);
    } catch {
      // Versions select remains empty; user can retry by changing agent.
    }
  }
  renderGateBindAgentSelect();
}

async function loadEligibilityVersions(agentId, preferredVersionId = null) {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  const select = $("evalEligibilityVersion");
  if (!agentId) {
    gov.eligibilityVersions = [];
    gov.eligibilityAgentDetail = null;
    gov.eligibilityActivation = null;
    if (select) select.replaceChildren();
    return;
  }
  if (select) {
    select.disabled = true;
    select.replaceChildren(evalEl("option", "", "Loading versions…"));
  }
  try {
    const [detail, activation] = await Promise.all([
      api("GET", `/v1/agents/${encodeURIComponent(agentId)}`),
      api("GET", `/v1/agents/${encodeURIComponent(agentId)}/activation`).catch(() => null),
    ]);
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    gov.eligibilityAgentId = agentId;
    gov.eligibilityAgentDetail = detail;
    gov.eligibilityActivation = activation;
    gov.eligibilityVersions = detail.versions || detail.agent?.versions || [];
    const pointer = activation?.pointer || activation?.activation || null;
    const activeVersionId = pointer?.versionId ?? pointer?.version_id ?? null;
    if (!select) return;
    select.replaceChildren();
    select.disabled = false;
    for (const version of gov.eligibilityVersions) {
      const id = version.id ?? version.versionId;
      if (!id) continue;
      const option = document.createElement("option");
      option.value = id;
      option.textContent = `v${version.version ?? version.versionNumber ?? "?"}${
        id === activeVersionId ? " (active)" : ""
      }${version.digest ? ` · digest ${govShortDigest(version.digest)}` : ""}`;
      select.appendChild(option);
    }
    if (!select.options.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No versions available";
      select.appendChild(option);
    }
    const preferred =
      preferredVersionId && [...select.options].some((option) => option.value === preferredVersionId)
        ? preferredVersionId
        : activeVersionId && [...select.options].some((option) => option.value === activeVersionId)
          ? activeVersionId
          : select.options[0]?.value || "";
    if (preferred) select.value = preferred;
    gov.eligibilityVersionId = select.value;
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    if (select) {
      select.disabled = false;
      select.replaceChildren();
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "Unable to load versions";
      select.appendChild(option);
    }
    setGovError("evalEligibilityError", govErrorText(error));
  }
}

async function checkGateEligibility() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalEligibilityError", "");
  const agentId = $("evalEligibilityAgent")?.value || "";
  const versionId = $("evalEligibilityVersion")?.value || "";
  if (!agentId || !versionId) {
    setGovStatus("evalEligibilityStatus", "Select an agent and version first.");
    return;
  }
  setGovStatus("evalEligibilityStatus", "Checking release eligibility…");
  const query = new URLSearchParams({ agentId, versionId });
  try {
    const payload = await api("GET", `/v1/evaluations/gate-eligibility?${query.toString()}`);
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    gov.eligibility = payload.eligibility || null;
    gov.eligibilityAgentId = agentId;
    gov.eligibilityVersionId = versionId;
    renderEligibility();
    const eligibility = gov.eligibility;
    setGovStatus(
      "evalEligibilityStatus",
      eligibility
        ? eligibility.gated
          ? `Eligibility checked: ${eligibility.state ?? "unknown"} (${eligibility.allowed ? "allowed" : "blocked"}).`
          : "Eligibility checked: no gate policy configured (not evaluated)."
        : "Eligibility response was empty.",
    );
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalEligibilityError", govErrorText(error));
    setGovStatus("evalEligibilityStatus", "Eligibility check failed.");
  }
}

function renderEligibility() {
  const gov = governanceState();
  const host = $("evalEligibilityResult");
  if (!host) return;
  host.replaceChildren();
  delete host.dataset.gated;
  delete host.dataset.state;
  delete host.dataset.allowed;
  delete host.dataset.reasonCode;
  const eligibility = gov.eligibility;
  if (!eligibility) {
    host.appendChild(evalEl("p", "meta", "Select an agent and version, then check release eligibility."));
    return;
  }
  host.dataset.gated = String(Boolean(eligibility.gated));
  host.dataset.state = String(eligibility.state ?? "");
  host.dataset.allowed = String(Boolean(eligibility.gated) && Boolean(eligibility.allowed));
  host.dataset.reasonCode = String(eligibility.reasonCode ?? "");
  if (!eligibility.gated) {
    const box = evalEl("div", "eval-eligibility-ungated");
    box.dataset.testid = "eval-eligibility-ungated";
    box.appendChild(evalEl("strong", "", "No gate policy configured (not evaluated)"));
    box.appendChild(
      evalEl(
        "p",
        "meta",
        "This project has no gate policy for the selected agent/version. Release is not evaluated; this is not a pass.",
      ),
    );
    if (eligibility.explanation) box.appendChild(evalEl("p", "meta", String(eligibility.explanation)));
    if (eligibility.reasonCode) box.appendChild(evalEl("p", "meta", `Reason: ${eligibility.reasonCode}`));
    host.appendChild(box);
    return;
  }
  const card = evalEl("div", `eval-eligibility-card state-${String(eligibility.state ?? "unknown")}`);
  card.dataset.testid = "eval-eligibility-card";
  const head = evalEl("div", "eval-eligibility-head");
  head.append(
    evalEl("strong", "", `Gate ${eligibility.state ?? "unknown"}`),
    evalEl("span", "inbox-pill", eligibility.allowed ? "allowed" : "blocked"),
  );
  card.appendChild(head);
  if (!eligibility.allowed) {
    card.appendChild(
      evalEl(
        "p",
        "eval-eligibility-guidance",
        "Refresh/request a fresh evaluation run on the required suite revision after resolving blockers, then check eligibility again. This panel never deploys anything.",
      ),
    );
  }
  const meta = evalEl("dl", "inbox-meta-grid");
  appendInboxMeta(meta, "Gated", "yes");
  appendInboxMeta(meta, "State", eligibility.state);
  appendInboxMeta(meta, "Allowed", eligibility.allowed ? "yes" : "no");
  appendInboxMeta(meta, "Gate kind", eligibility.gateKind);
  appendInboxMeta(meta, "Reason code", eligibility.reasonCode);
  if (typeof eligibility.explanation === "string") {
    appendInboxMeta(meta, "Explanation", eligibility.explanation);
  } else if (eligibility.explanation && typeof eligibility.explanation === "object") {
    if (eligibility.explanation.ungatedReason) {
      appendInboxMeta(meta, "Explanation", eligibility.explanation.ungatedReason);
    } else if (eligibility.explanation.reasonCode) {
      appendInboxMeta(meta, "Explanation", `Gate decision ${eligibility.explanation.reasonCode} (${eligibility.explanation.state ?? eligibility.state ?? "unknown"})`);
    }
  }
  appendInboxMeta(meta, "Policy revision", eligibility.policyRevision);
  appendInboxMeta(meta, "Policy digest", eligibility.policyDigest);
  appendInboxMeta(meta, "Binding", eligibility.bindingId ? `${eligibility.bindingId} · revision ${eligibility.bindingRevision ?? "?"}` : undefined);
  appendInboxMeta(meta, "Evidence", eligibility.evidenceId);
  appendInboxMeta(meta, "Run", eligibility.runId);
  if (eligibility.trialId !== undefined) appendInboxMeta(meta, "Trial", eligibility.trialId);
  if (eligibility.caseId !== undefined) appendInboxMeta(meta, "Case", eligibility.caseId);
  if (eligibility.binding !== undefined) {
    appendInboxMeta(
      meta,
      "Binding",
      typeof eligibility.binding === "string" ? eligibility.binding : JSON.stringify(eligibility.binding),
    );
  }
  if (eligibility.expectedActor !== undefined || eligibility.actor !== undefined) {
    appendInboxMeta(
      meta,
      "Actor",
      `expected ${govValue(eligibility.expectedActor)} · actual ${govValue(eligibility.actor)}`,
    );
  }
  if (eligibility.evidenceExpiresAt !== undefined || eligibility.expiresAt !== undefined) {
    appendInboxMeta(meta, "Evidence expiry", eligibility.evidenceExpiresAt ?? eligibility.expiresAt);
  }
  if (eligibility.checkedAt !== undefined) appendInboxMeta(meta, "Checked at", eligibility.checkedAt);
  card.appendChild(meta);

  const renderList = (label, value, formatter = null) => {
    if (value === null || value === undefined) return;
    const items = Array.isArray(value)
      ? value
      : typeof value === "string"
        ? [value]
        : typeof value === "object"
          ? [value]
          : [];
    if (!items.length) return;
    const section = evalEl("div", "eval-eligibility-list");
    section.appendChild(evalEl("h5", "", label));
    const list = document.createElement("ul");
    for (const item of items) {
      const li = document.createElement("li");
      li.textContent = formatter ? formatter(item) : typeof item === "string" ? item : JSON.stringify(item);
      list.appendChild(li);
    }
    section.appendChild(list);
    card.appendChild(section);
  };
  const formatBlocker = (entry) => {
    if (typeof entry === "string") return entry;
    if (!entry || typeof entry !== "object") return String(entry);
    return `${entry.code ? `${entry.code}: ` : ""}${entry.message ?? ""}${
      entry.remedy ? ` — remedy: ${entry.remedy}` : ""
    }${entry.path ? ` (${entry.path})` : ""}`;
  };
  const blockers = Array.isArray(eligibility.blockers) ? eligibility.blockers : [];
  renderList("Missing checks / blockers", blockers, formatBlocker);
  const remedies = Array.isArray(eligibility.remedies)
    ? eligibility.remedies
    : blockers.map((entry) => entry?.remedy).filter(Boolean);
  renderList("Remedies", remedies);
  renderList("Failure precedence", eligibility.failurePrecedence ?? eligibility.precedence);

  const details = document.createElement("details");
  details.className = "eval-gov-details";
  details.appendChild(evalEl("summary", "", "All eligibility fields"));
  details.appendChild(evalEl("pre", "", JSON.stringify(eligibility, null, 2)));
  card.appendChild(details);

  if (eligibility.runId) {
    const actions = evalEl("div", "button-row");
    const openRun = evalEl("button", "btn secondary", "Open linked evaluation run");
    openRun.type = "button";
    openRun.id = "evalEligibilityOpenRun";
    openRun.addEventListener("click", () => {
      showEvaluationsTab("overview");
      void selectEvaluationRun(String(eligibility.runId), { updateLocation: true }).catch((error) => {
        setGovStatus("evalEligibilityStatus", govErrorText(error));
      });
    });
    actions.appendChild(openRun);
    card.appendChild(actions);
  }
  host.appendChild(card);
}

// ---------------------------------------------------------------------------
// Target mappings (AGT-75)
// ---------------------------------------------------------------------------

async function loadTargetMappings() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  try {
    const payload = await api("GET", "/v1/evaluations/target-mappings");
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    gov.mappings = payload.mappings || [];
    const details = await Promise.all(
      gov.mappings.map(async (mapping) => {
        try {
          const detail = await api("GET", `/v1/evaluations/target-mappings/${encodeURIComponent(mapping.id)}`);
          return [mapping.id, detail];
        } catch {
          return [mapping.id, { mapping, revisions: mapping.revisions || [] }];
        }
      }),
    );
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    gov.mappingDetails = Object.fromEntries(details);
    setGovError("evalTargetMappingsError", "");
    renderTargetMappings();
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalTargetMappingsError", govErrorText(error));
  }
}

function mappingRevisions(mapping, detail) {
  const revisions = Array.isArray(detail?.revisions)
    ? detail.revisions
    : Array.isArray(mapping?.revisions)
      ? mapping.revisions
      : [];
  return [...revisions].sort((a, b) => Number(a.revision ?? 0) - Number(b.revision ?? 0));
}

function mappingLatestRevision(mapping, detail) {
  const revisions = mappingRevisions(mapping, detail);
  return revisions[revisions.length - 1] || null;
}

function renderTargetMappings() {
  const gov = governanceState();
  const host = $("evalTargetMappingList");
  if (!host) return;
  host.replaceChildren();
  if (!gov.mappings.length) host.appendChild(evalEl("p", "meta", "No target mappings in this scope."));
  const writable = canManageGateConsole();
  for (const mapping of gov.mappings) {
    const detail = gov.mappingDetails[mapping.id] || { mapping, revisions: [] };
    const revisions = mappingRevisions(mapping, detail);
    const latest = revisions[revisions.length - 1] || null;
    const card = evalEl("article", "eval-revision-row eval-gov-card");
    card.dataset.mappingId = String(mapping.id);
    card.dataset.testid = "target-mapping-card";
    const head = evalEl("div", "eval-gov-card-head");
    head.appendChild(evalEl("div", "eval-gov-item-title", String(detail.mapping?.name ?? mapping.name ?? mapping.id)));
    head.appendChild(
      evalEl(
        "span",
        "eval-state-pill",
        `${latest?.status ?? mapping.latestStatus ?? mapping.status ?? "draft"}${
          latest?.revision ?? mapping.latestRevision ? ` · r${latest?.revision ?? mapping.latestRevision}` : ""
        }`,
      ),
    );
    card.appendChild(head);
    card.appendChild(
      evalEl(
        "div",
        "meta",
        `mapping ${mapping.id} · latest digest ${govShortDigest(
          latest?.digest ?? mapping.latestDigest ?? mapping.digest,
        )} · revision ${latest?.revision ?? mapping.latestRevision ?? "—"}`,
      ),
    );
    const payloadValue = latest?.payload ?? mapping.payload ?? detail.mapping?.payload;
    if (payloadValue !== undefined) {
      const details = document.createElement("details");
      details.className = "eval-gov-details";
      details.appendChild(evalEl("summary", "", "Fingerprints, bindings and allowed differences"));
      details.appendChild(evalEl("pre", "", JSON.stringify(payloadValue, null, 2)));
      card.appendChild(details);
    }
    const revList = evalEl("div", "eval-revision-list");
    if (!revisions.length) revList.appendChild(evalEl("p", "meta", "No mapping revisions recorded."));
    for (const revision of revisions) {
      const row = evalEl("div", "eval-revision-row");
      row.dataset.testid = "target-mapping-revision";
      row.dataset.revision = String(revision.revision ?? "");
      row.dataset.status = String(revision.status ?? "");
      row.appendChild(
        evalEl(
          "span",
          "",
          `r${revision.revision ?? "?"} · ${revision.status ?? "draft"} · digest ${govShortDigest(
            revision.digest ?? revision.payloadDigest,
          )}`,
        ),
      );
      if (revision.payload !== undefined || revision.sourceBindingFingerprint || revision.targetBindingFingerprint) {
        const details = document.createElement("details");
        details.className = "eval-gov-details";
        details.appendChild(evalEl("summary", "", "Revision fingerprints, payload and digest"));
        details.appendChild(
          evalEl(
            "pre",
            "",
            `digest: ${revision.digest ?? "—"}\nsourceBindingFingerprint: ${
              revision.sourceBindingFingerprint ?? "—"
            }\ntargetBindingFingerprint: ${revision.targetBindingFingerprint ?? "—"}\n${JSON.stringify(
              revision.payload ?? {},
              null,
              2,
            )}`,
          ),
        );
        row.appendChild(details);
      }
      if (writable) {
        const actions = evalEl("div", "eval-gov-card-actions");
        for (const [action, label] of [
          ["approve", "Approve"],
          ["revoke", "Revoke"],
        ]) {
          const button = evalEl("button", "btn secondary", label);
          button.type = "button";
          button.dataset.testid = `target-mapping-${action}`;
          button.dataset.revision = String(revision.revision ?? "");
          button.disabled =
            action === "approve"
              ? String(revision.status ?? "") === "approved" || String(revision.status ?? "") === "revoked"
              : String(revision.status ?? "") === "revoked";
          button.addEventListener("click", () => {
            void targetMappingRevisionAction(mapping.id, revision.revision, action);
          });
          actions.appendChild(button);
        }
        row.appendChild(actions);
      }
      revList.appendChild(row);
    }
    card.appendChild(revList);
    host.appendChild(card);
  }
  renderTargetMappingRevisionSelect();
  applyGovernancePermissions();
}

function renderTargetMappingRevisionSelect() {
  const gov = governanceState();
  const select = $("evalTargetMappingRevisionTarget");
  if (!select) return;
  const previous = select.value;
  select.replaceChildren();
  for (const mapping of gov.mappings) {
    const option = document.createElement("option");
    option.value = mapping.id;
    option.textContent = `${mapping.name || mapping.id}`;
    select.appendChild(option);
  }
  if (previous && [...select.options].some((option) => option.value === previous)) select.value = previous;
}

function parseJsonObjectTextarea(id, label) {
  let parsed;
  try {
    parsed = JSON.parse($(id).value || "{}");
  } catch (error) {
    throw new Error(`${label} must be valid JSON: ${error.message}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return parsed;
}

async function createTargetMapping() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalTargetMappingsError", "");
  if (!canManageGateConsole()) {
    setGovError("evalTargetMappingsError", "FORBIDDEN: evaluations:gate grant or admin role is required to create target mappings.");
    return;
  }
  const name = $("evalTargetMappingName").value.trim();
  if (!name) {
    setGovError("evalTargetMappingsError", "Mapping name is required.");
    return;
  }
  let payload;
  try {
    payload = parseJsonObjectTextarea("evalTargetMappingPayload", "Mapping payload");
  } catch (error) {
    setGovError("evalTargetMappingsError", error.message);
    return;
  }
  try {
    const result = await api("POST", "/v1/evaluations/target-mappings", { name, payload });
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    const createdId = result.mapping?.id ?? result.id;
    $("evalTargetMappingName").value = "";
    setGovStatus("evalTargetMappingsStatus", `Target mapping created${createdId ? `: ${createdId}` : ""}.`);
    await loadTargetMappings();
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalTargetMappingsError", govErrorText(error));
  }
}

async function addTargetMappingRevision() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalTargetMappingsError", "");
  if (!canManageGateConsole()) {
    setGovError("evalTargetMappingsError", "FORBIDDEN: evaluations:gate grant or admin role is required to add mapping revisions.");
    return;
  }
  const mappingId = $("evalTargetMappingRevisionTarget").value;
  if (!mappingId) {
    setGovError("evalTargetMappingsError", "Create or choose a target mapping first.");
    return;
  }
  let payload;
  try {
    payload = parseJsonObjectTextarea("evalTargetMappingRevisionPayload", "Revision payload");
  } catch (error) {
    setGovError("evalTargetMappingsError", error.message);
    return;
  }
  const mapping = gov.mappings.find((entry) => entry.id === mappingId);
  const detail = gov.mappingDetails[mappingId];
  const latest = mappingLatestRevision(mapping, detail);
  const expectedRaw = mapping?.revision ?? mapping?.latestRevision ?? latest?.revision;
  const expectedRevision = Number(expectedRaw);
  try {
    const result = await api(
      "POST",
      `/v1/evaluations/target-mappings/${encodeURIComponent(mappingId)}/revisions`,
      {
        ...(Number.isInteger(expectedRevision) ? { expectedRevision } : {}),
        payload,
      },
    );
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    const rev = result.revision?.revision ?? result.mappingRevision?.revision;
    setGovStatus(
      "evalTargetMappingsStatus",
      `Mapping revision saved${rev !== undefined ? `: r${rev}` : ""}. Approve the revision before use.`,
    );
    await loadTargetMappings();
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalTargetMappingsError", govErrorText(error));
  }
}

async function targetMappingRevisionAction(mappingId, revision, action) {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalTargetMappingsError", "");
  if (!canManageGateConsole()) {
    setGovError("evalTargetMappingsError", "FORBIDDEN: evaluations:gate grant or admin role is required to review target mappings.");
    return;
  }
  if (revision === null || revision === undefined) {
    setGovError("evalTargetMappingsError", "Mapping revision is missing.");
    return;
  }
  try {
    if (action === "approve") {
      await api(
        "POST",
        `/v1/evaluations/target-mappings/${encodeURIComponent(mappingId)}/revisions/${encodeURIComponent(String(revision))}/approve`,
        {},
      );
    } else {
      await api(
        "POST",
        `/v1/evaluations/target-mappings/${encodeURIComponent(mappingId)}/revisions/${encodeURIComponent(String(revision))}/revoke`,
        {},
      );
    }
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovStatus("evalTargetMappingsStatus", `Mapping revision r${revision} ${action === "approve" ? "approved" : "revoked"}.`);
    await loadTargetMappings();
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalTargetMappingsError", govErrorText(error));
  }
}

// ---------------------------------------------------------------------------
// Judge connections and calibrations (AGT-77)
// ---------------------------------------------------------------------------

async function loadJudgeConnections() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  try {
    const payload = await api("GET", "/v1/evaluations/judge-connections");
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    gov.judgeConnections = payload.connections || [];
    const calibrations = await Promise.all(
      gov.judgeConnections.map(async (connection) => {
        try {
          const result = await api(
            "GET",
            `/v1/evaluations/judge-connections/${encodeURIComponent(connection.id)}/calibrations`,
          );
          return [connection.id, result.calibrations || []];
        } catch {
          return [connection.id, []];
        }
      }),
    );
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    gov.judgeCalibrations = new Map(calibrations);
    setGovError("evalJudgeError", "");
    renderJudgeConnections();
    renderJudgeCalibrations();
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalJudgeError", govErrorText(error));
  }
}

function renderJudgeConnections() {
  const gov = governanceState();
  const host = $("evalJudgeConnectionList");
  if (!host) return;
  host.replaceChildren();
  const writable = canWriteAgentsConsole();
  if (!gov.judgeConnections.length) host.appendChild(evalEl("p", "meta", "No judge connections in this scope."));
  for (const connection of gov.judgeConnections) {
    const enabled = Boolean(connection.enabled);
    const card = evalEl("article", `eval-revision-row eval-gov-card${enabled ? "" : " eval-judge-disabled"}`);
    card.dataset.connectionId = String(connection.id);
    card.dataset.enabled = String(enabled);
    card.dataset.testid = "judge-connection-card";
    const head = evalEl("div", "eval-gov-card-head");
    head.appendChild(evalEl("div", "eval-gov-item-title", String(connection.name ?? connection.id)));
    head.appendChild(evalEl("span", "inbox-pill", enabled ? "Enabled" : "Disabled"));
    if (writable) {
      const actions = evalEl("div", "eval-gov-card-actions");
      const edit = evalEl("button", "btn secondary", "Edit");
      edit.type = "button";
      edit.dataset.testid = "judge-connection-edit";
      edit.addEventListener("click", () => populateJudgeForm(connection));
      actions.appendChild(edit);
      const toggle = evalEl("button", "btn secondary", enabled ? "Disable" : "Enable");
      toggle.type = "button";
      toggle.dataset.testid = "judge-connection-toggle";
      toggle.addEventListener("click", () => void toggleJudgeConnection(connection));
      actions.appendChild(toggle);
      head.appendChild(actions);
    }
    card.appendChild(head);
    const meta = evalEl("dl", "inbox-meta-grid");
    appendInboxMeta(meta, "Provider", connection.provider);
    appendInboxMeta(meta, "Model", connection.model);
    appendInboxMeta(meta, "Base URL", connection.baseUrl ?? "provider default");
    appendInboxMeta(meta, "Revision", connection.revision);
    appendInboxMeta(meta, "Config digest", connection.configDigest);
    const permissions = connection.dataPermissions || {};
    appendInboxMeta(meta, "Allowed fields", (permissions.allowedFields || []).join(", ") || "none");
    appendInboxMeta(
      meta,
      "Permissions",
      `requireRedaction=${govValue(permissions.requireRedaction)} · allowToolArguments=${govValue(
        permissions.allowToolArguments,
      )} · allowRawTrace=${govValue(permissions.allowRawTrace)}`,
    );
    const budget = connection.budget || {};
    appendInboxMeta(
      meta,
      "Budget",
      `${budget.currency || "USD"} · run ${
        budget.maxUsdPerRun !== undefined && budget.maxUsdPerRun !== null ? `$${budget.maxUsdPerRun}` : "unbounded"
      } · day ${
        budget.maxUsdPerDay !== undefined && budget.maxUsdPerDay !== null ? `$${budget.maxUsdPerDay}` : "unbounded"
      }`,
    );
    appendInboxMeta(meta, "API key", connection.hasApiKey ? "stored (write-only)" : "not set");
    appendInboxMeta(meta, "Updated", connection.updatedAt ?? connection.createdAt);
    card.appendChild(meta);
    host.appendChild(card);
  }
}

function populateJudgeForm(connection) {
  const gov = governanceState();
  gov.judgeEditingId = connection.id;
  gov.judgeEditingRevision = Number(connection.revision ?? 1);
  $("evalJudgeName").value = connection.name || "";
  $("evalJudgeProvider").value = connection.provider || "";
  $("evalJudgeModel").value = connection.model || "";
  $("evalJudgeBaseUrl").value = connection.baseUrl || "";
  $("evalJudgeApiKey").value = "";
  $("evalJudgeApiKey").placeholder = connection.hasApiKey
    ? "Leave blank to keep the existing write-only key"
    : "Write-only API key";
  $("evalJudgeEnabled").checked = Boolean(connection.enabled);
  $("evalJudgeAllowToolArguments").checked = Boolean(connection.dataPermissions?.allowToolArguments);
  $("evalJudgeAllowRawTrace").checked = Boolean(connection.dataPermissions?.allowRawTrace);
  $("evalJudgeMaxUsdPerRun").value =
    connection.budget?.maxUsdPerRun !== undefined && connection.budget?.maxUsdPerRun !== null
      ? String(connection.budget.maxUsdPerRun)
      : "";
  $("evalJudgeMaxUsdPerDay").value =
    connection.budget?.maxUsdPerDay !== undefined && connection.budget?.maxUsdPerDay !== null
      ? String(connection.budget.maxUsdPerDay)
      : "";
  const allowed = new Set(connection.dataPermissions?.allowedFields || []);
  for (const checkbox of document.querySelectorAll(".eval-judge-allowed-field")) {
    checkbox.checked = allowed.has(checkbox.value);
  }
  $("evalJudgeEditorTitle").textContent = `Edit judge connection: ${connection.name}`;
  $("evalJudgeSave").textContent = "Save connection";
  $("evalJudgeMeta").textContent = `Editing revision ${connection.revision} · config digest ${connection.configDigest}. API key is never pre-filled.`;
}

function collectJudgeForm() {
  const allowedFields = [...document.querySelectorAll(".eval-judge-allowed-field:checked")].map(
    (checkbox) => checkbox.value,
  );
  if (allowedFields.length === 0) throw new Error("Choose at least one allowed field to send to the judge.");
  const body = {
    name: $("evalJudgeName").value.trim(),
    provider: $("evalJudgeProvider").value.trim(),
    model: $("evalJudgeModel").value.trim(),
    enabled: $("evalJudgeEnabled").checked,
    dataPermissions: {
      allowedFields,
      requireRedaction: true,
      allowToolArguments: $("evalJudgeAllowToolArguments").checked,
      allowRawTrace: $("evalJudgeAllowRawTrace").checked,
    },
    budget: { currency: "USD" },
  };
  if (!body.name) throw new Error("Connection name is required.");
  if (!body.provider) throw new Error("Provider is required.");
  if (!body.model) throw new Error("Model is required.");
  const baseUrl = $("evalJudgeBaseUrl").value.trim();
  if (baseUrl) body.baseUrl = baseUrl;
  const maxRun = parseOptionalNumber($("evalJudgeMaxUsdPerRun").value);
  if (maxRun !== undefined) body.budget.maxUsdPerRun = maxRun;
  const maxDay = parseOptionalNumber($("evalJudgeMaxUsdPerDay").value);
  if (maxDay !== undefined) body.budget.maxUsdPerDay = maxDay;
  const apiKey = $("evalJudgeApiKey").value.trim();
  if (apiKey) body.apiKey = apiKey;
  return body;
}

async function saveJudgeConnectionFromUi() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalJudgeError", "");
  if (!canWriteAgentsConsole()) {
    setGovError("evalJudgeError", "FORBIDDEN: agents:write grant or admin role is required to manage judge connections.");
    return;
  }
  let body;
  try {
    body = collectJudgeForm();
  } catch (error) {
    setGovError("evalJudgeError", error.message);
    return;
  }
  const apiKey = body.apiKey;
  const editingId = gov.judgeEditingId;
  const editingRevision = gov.judgeEditingRevision;
  try {
    if (!editingId) {
      const result = await api("POST", "/v1/evaluations/judge-connections", body);
      if (epoch !== state.scopeEpoch || state.governance !== gov) return;
      $("evalJudgeApiKey").value = "";
      setGovStatus(
        "evalJudgeStatus",
        `Judge connection created: ${result.connection?.name ?? body.name} (revision ${
          result.connection?.revision ?? 1
        }). API key was written only to the server and cleared from this form.`,
      );
      resetJudgeForm();
      await loadJudgeConnections();
    } else {
      const updateBody = { expectedRevision: editingRevision, ...body };
      delete updateBody.apiKey;
      if (apiKey) updateBody.apiKey = apiKey;
      const result = await api(
        "PUT",
        `/v1/evaluations/judge-connections/${encodeURIComponent(editingId)}`,
        updateBody,
      );
      if (epoch !== state.scopeEpoch || state.governance !== gov) return;
      $("evalJudgeApiKey").value = "";
      setGovStatus(
        "evalJudgeStatus",
        `Judge connection saved: ${result.connection?.name ?? body.name} (revision ${
          result.connection?.revision ?? editingRevision
        }). Existing calibrations may have been invalidated when config changed.`,
      );
      resetJudgeForm();
      await loadJudgeConnections();
    }
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    $("evalJudgeApiKey").value = "";
    setGovError("evalJudgeError", govErrorText(error));
  }
}

async function toggleJudgeConnection(connection) {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalJudgeError", "");
  if (!canWriteAgentsConsole()) {
    setGovError("evalJudgeError", "FORBIDDEN: agents:write grant or admin role is required to change judge connections.");
    return;
  }
  try {
    const result = await api(
      "PUT",
      `/v1/evaluations/judge-connections/${encodeURIComponent(connection.id)}`,
      {
        expectedRevision: Number(connection.revision ?? 1),
        enabled: !connection.enabled,
      },
    );
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovStatus(
      "evalJudgeStatus",
      `Judge connection ${result.connection?.name ?? connection.name} is now ${
        result.connection?.enabled ? "enabled" : "disabled"
      } (revision ${result.connection?.revision ?? "?"}).`,
    );
    await loadJudgeConnections();
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalJudgeError", govErrorText(error));
  }
}

function renderJudgeCalibrationConnectionSelect() {
  const gov = governanceState();
  const select = $("evalJudgeCalConnection");
  if (!select) return;
  const previous = select.value;
  select.replaceChildren();
  for (const connection of gov.judgeConnections) {
    const option = document.createElement("option");
    option.value = connection.id;
    option.textContent = `${connection.name}${connection.enabled ? "" : " (disabled)"}`;
    select.appendChild(option);
  }
  if (previous && [...select.options].some((option) => option.value === previous)) select.value = previous;
}

function addJudgeSampleRow(sample = {}) {
  const host = $("evalJudgeSamples");
  if (!host) return;
  const row = evalEl("div", "eval-revision-row eval-judge-sample-row");
  row.dataset.testid = "judge-sample-row";
  const expected = document.createElement("select");
  expected.className = "eval-judge-sample-expected";
  expected.setAttribute("aria-label", "Expected passed");
  for (const value of ["true", "false"]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = `expected ${value}`;
    expected.appendChild(option);
  }
  expected.value = String(Boolean(sample.expectedPassed));
  const observed = document.createElement("select");
  observed.className = "eval-judge-sample-observed";
  observed.setAttribute("aria-label", "Observed passed");
  for (const value of ["true", "false"]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = `observed ${value}`;
    observed.appendChild(option);
  }
  observed.value = String(Boolean(sample.observedPassed));
  const label = document.createElement("input");
  label.className = "eval-judge-sample-label";
  label.placeholder = "label (optional)";
  label.autocomplete = "off";
  label.value = sample.label || "";
  const remove = evalEl("button", "text-button danger", "Remove");
  remove.type = "button";
  remove.addEventListener("click", () => row.remove());
  row.append(expected, observed, label, remove);
  host.appendChild(row);
}

function collectJudgeSamples() {
  const rows = [...document.querySelectorAll("#evalJudgeSamples .eval-judge-sample-row")];
  if (rows.length === 0) throw new Error("Add at least one labeled sample before creating a calibration.");
  return rows.map((row) => {
    const sample = {
      expectedPassed: row.querySelector(".eval-judge-sample-expected").value === "true",
      observedPassed: row.querySelector(".eval-judge-sample-observed").value === "true",
    };
    const label = row.querySelector(".eval-judge-sample-label").value.trim();
    if (label) sample.label = label;
    return sample;
  });
}

async function createJudgeCalibrationFromUi() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalJudgeError", "");
  setGovStatus("evalJudgeCalStatus", "");
  if (!canWriteAgentsConsole()) {
    setGovStatus("evalJudgeCalStatus", "Read-only: agents:write grant or admin role is required to create calibrations.");
    return;
  }
  const connectionId = $("evalJudgeCalConnection").value;
  if (!connectionId) {
    setGovStatus("evalJudgeCalStatus", "Create a judge connection first.");
    return;
  }
  const rubricDigest = $("evalJudgeCalRubricDigest").value.trim();
  const promptDigest = $("evalJudgeCalPromptDigest").value.trim();
  const corpusDigest = $("evalJudgeCalCorpusDigest").value.trim();
  if (!rubricDigest || !promptDigest || !corpusDigest) {
    setGovStatus("evalJudgeCalStatus", "Rubric, prompt and corpus digests are required.");
    return;
  }
  let samples;
  try {
    samples = collectJudgeSamples();
  } catch (error) {
    setGovStatus("evalJudgeCalStatus", error.message);
    return;
  }
  const connection = gov.judgeConnections.find((entry) => entry.id === connectionId);
  const allowedFields = connection?.dataPermissions?.allowedFields || [];
  const body = {
    ...(($("evalJudgeCalGraderRef")?.value || "").trim()
      ? { graderRef: $("evalJudgeCalGraderRef").value.trim() }
      : {}),
    rubricDigest,
    promptDigest,
    corpusDigest,
    labeledSamples: samples,
    dataSent: { allowedFields, redactionCount: 0 },
  };
  const minAgreement = parseOptionalNumber($("evalJudgeCalMinAgreement").value);
  const maxFalsePassRate = parseOptionalNumber($("evalJudgeCalMaxFalsePassRate").value);
  if (minAgreement !== undefined || maxFalsePassRate !== undefined) {
    body.threshold = {
      ...(minAgreement !== undefined ? { minAgreement } : {}),
      ...(maxFalsePassRate !== undefined ? { maxFalsePassRate } : {}),
    };
  }
  try {
    const result = await api(
      "POST",
      `/v1/evaluations/judge-connections/${encodeURIComponent(connectionId)}/calibrations`,
      body,
    );
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovStatus(
      "evalJudgeCalStatus",
      `Calibration created: ${result.calibration?.status ?? "pending"} (report qualified=${govValue(
        result.calibration?.report?.qualified,
      )}).`,
    );
    await loadJudgeConnections();
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovStatus("evalJudgeCalStatus", govErrorText(error));
  }
}

function renderJudgeCalibrations() {
  const gov = governanceState();
  const host = $("evalJudgeCalibrationList");
  if (!host) return;
  host.replaceChildren();
  renderJudgeCalibrationConnectionSelect();
  const connectionById = new Map(gov.judgeConnections.map((entry) => [entry.id, entry]));
  const all = [];
  for (const [connectionId, calibrations] of gov.judgeCalibrations.entries()) {
    for (const calibration of calibrations) all.push({ connectionId, calibration });
  }
  all.sort((a, b) =>
    String(b.calibration.createdAt ?? "").localeCompare(String(a.calibration.createdAt ?? "")),
  );
  if (all.length === 0) {
    host.appendChild(evalEl("p", "meta", "No calibrations recorded for these connections."));
    return;
  }
  const writable = canWriteAgentsConsole();
  for (const { connectionId, calibration } of all) {
    const connection = connectionById.get(connectionId);
    const report = calibration.report || {};
    const card = evalEl("article", "eval-revision-row eval-gov-card");
    card.dataset.calibrationId = String(calibration.id);
    card.dataset.status = String(calibration.status ?? "");
    card.dataset.testid = "judge-calibration-card";
    const head = evalEl("div", "eval-gov-card-head");
    head.appendChild(
      evalEl(
        "div",
        "eval-gov-item-title",
        `${connection?.name || calibration.judgeConnectionId || connectionId} · calibration ${String(
          calibration.id,
        ).slice(0, 8)}`,
      ),
    );
    const pill = evalEl("span", "eval-state-pill", String(calibration.status ?? "pending"));
    pill.dataset.state = String(calibration.status ?? "pending");
    head.appendChild(pill);
    card.appendChild(head);
    const meta = evalEl("dl", "inbox-meta-grid");
    appendInboxMeta(meta, "Status", calibration.status);
    appendInboxMeta(meta, "Report qualified", govValue(report.qualified));
    appendInboxMeta(
      meta,
      "Report failures",
      Array.isArray(report.failures) ? report.failures.join(", ") || "none" : report.failures,
    );
    appendInboxMeta(meta, "Agreement", report.agreement);
    appendInboxMeta(meta, "False pass rate", report.falsePassRate);
    appendInboxMeta(meta, "Grader ref", calibration.graderRef ?? "—");
    appendInboxMeta(meta, "Rubric digest", calibration.rubricDigest);
    appendInboxMeta(meta, "Prompt digest", calibration.promptDigest);
    appendInboxMeta(meta, "Corpus digest", calibration.corpusDigest);
    appendInboxMeta(meta, "Allowed fields", (calibration.allowedFields || []).join(", ") || "none");
    const dataSent = report.dataSent || calibration.dataSent;
    if (dataSent) {
      appendInboxMeta(
        meta,
        "Data sent summary",
        `allowedFields=${(dataSent.allowedFields || []).join(", ") || "none"} · fieldsSent=${
          (dataSent.fieldsSent || []).join(", ") || "none"
        } · redactions=${dataSent.redactionCount ?? dataSent.redactions ?? 0}`,
      );
    } else {
      appendInboxMeta(meta, "Data sent summary", "no dataSent summary reported");
    }
    appendInboxMeta(meta, "Connection config digest", calibration.connectionConfigDigest);
    appendInboxMeta(
      meta,
      "Review",
      calibration.reviewedAt
        ? `${calibration.reviewedByPrincipalId ?? "reviewer"} at ${calibration.reviewedAt}`
        : "not reviewed",
    );
    appendInboxMeta(meta, "Review note", calibration.reviewNote ?? "—");
    if (calibration.invalidatedAt) {
      appendInboxMeta(meta, "Invalidated", `${calibration.invalidatedAt} · ${calibration.invalidationReason ?? ""}`);
    }
    card.appendChild(meta);
    const details = document.createElement("details");
    details.className = "eval-gov-details";
    details.appendChild(evalEl("summary", "", "Calibration report"));
    details.appendChild(evalEl("pre", "", JSON.stringify(report, null, 2)));
    card.appendChild(details);
    if (writable && String(calibration.status ?? "") !== "invalidated") {
      const reviewRow = evalEl("div", "eval-judge-review-row");
      const note = document.createElement("input");
      note.className = "eval-judge-review-note";
      note.placeholder = "Review note";
      note.autocomplete = "off";
      note.dataset.calibrationId = String(calibration.id);
      const approve = evalEl("button", "btn primary", "Approve calibration");
      approve.type = "button";
      approve.dataset.testid = "eval-judge-calibration-approve";
      approve.disabled = report.qualified !== true || String(calibration.status ?? "") !== "qualified";
      approve.title = approve.disabled
        ? "Only a qualified calibration can be approved"
        : "Approve this qualified calibration";
      approve.addEventListener("click", () => {
        void reviewJudgeCalibrationFromUi(calibration.id, "approved", note.value.trim());
      });
      const reject = evalEl("button", "btn secondary", "Reject calibration");
      reject.type = "button";
      reject.dataset.testid = "eval-judge-calibration-reject";
      reject.addEventListener("click", () => {
        void reviewJudgeCalibrationFromUi(calibration.id, "rejected", note.value.trim());
      });
      reviewRow.append(note, approve, reject);
      card.appendChild(reviewRow);
    }
    host.appendChild(card);
  }
}

async function reviewJudgeCalibrationFromUi(calibrationId, decision, note) {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalJudgeError", "");
  setGovStatus("evalJudgeCalStatus", "");
  if (!canWriteAgentsConsole()) {
    setGovStatus("evalJudgeCalStatus", "Read-only: agents:write grant or admin role is required to review calibrations.");
    return;
  }
  try {
    const result = await api(
      "POST",
      `/v1/evaluations/judge-calibrations/${encodeURIComponent(calibrationId)}/review`,
      { decision, ...(note ? { note } : {}) },
    );
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovStatus(
      "evalJudgeCalStatus",
      `Calibration ${calibrationId.slice(0, 8)} ${decision}${note ? ` with note: ${note}` : ""} · status ${
        result.calibration?.status ?? decision
      }.`,
    );
    await loadJudgeConnections();
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovStatus("evalJudgeCalStatus", govErrorText(error));
  }
}

// ---------------------------------------------------------------------------
// Evaluation worker health and controls (AGT-76)
// ---------------------------------------------------------------------------

async function loadWorkerConsole() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  try {
    const [healthPayload, limitsPayload] = await Promise.all([
      api("GET", "/v1/evaluations/worker/health"),
      api("GET", "/v1/evaluations/worker/limits"),
    ]);
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    gov.workerHealth = healthPayload.health || healthPayload;
    gov.workerLimits = limitsPayload.limits || gov.workerHealth?.limits || null;
    setGovError("evalWorkerError", "");
    renderWorkerPanel();
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalWorkerError", govErrorText(error));
  }
}

function renderWorkerPanel() {
  const gov = governanceState();
  const health = gov.workerHealth || {};
  const limits = gov.workerLimits || health.limits || {};
  const healthHost = $("evalWorkerHealth");
  if (healthHost) {
    healthHost.replaceChildren();
    const metrics = [
      ["Queued runs", health.queuedRuns],
      ["Running runs", health.runningRuns],
      ["Active leases", health.activeLeases],
      ["Stale leases", health.staleLeases],
      ["Cleanup pending", health.cleanupPending],
      ["Cleanup failed", health.cleanupFailed],
      ["Settled reservations", health.settledReservations],
      [
        "Active reservations",
        health.activeReservationsUsd !== undefined ? `$${Number(health.activeReservationsUsd).toFixed(4)}` : undefined,
      ],
      ["Reserved interactive slots", health.reservedInteractiveSlots ?? limits.reservedInteractiveSlots],
      ["Evaluation capacity", health.evaluationCapacity],
      ["Pending trials", health.pendingTrials],
      ["Paused tenants", health.pausedTenants],
    ];
    for (const [label, value] of metrics) {
      const cell = evalEl("div", "metric");
      cell.dataset.testid = `worker-metric-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
      cell.append(evalEl("span", "metric-value", govValue(value)), evalEl("span", "metric-label", label));
      healthHost.appendChild(cell);
    }
  }
  const paused = Boolean(limits.paused) || Number(health.pausedTenants || 0) > 0;
  const pausedHost = $("evalWorkerPausedState");
  if (pausedHost) {
    pausedHost.dataset.paused = String(paused);
    pausedHost.textContent = paused
      ? `Paused — evaluation admissions are paused for ${Number(
          health.pausedTenants ?? (limits.paused ? 1 : 0),
        )} tenant(s). Existing runs, evidence and timelines remain readable.`
      : "Active — evaluation admissions are enabled.";
  }
  const setInput = (id, value) => {
    const node = $(id);
    if (node) node.value = value === null || value === undefined ? "" : String(value);
  };
  setInput("evalWorkerMaxConcurrentRuns", limits.maxConcurrentRuns);
  setInput("evalWorkerMaxConcurrentTrials", limits.maxConcurrentTrials);
  setInput("evalWorkerMaxCostUsdPerDay", limits.maxCostUsdPerDay);
  setInput("evalWorkerReservedInteractiveSlots", limits.reservedInteractiveSlots);
  if ($("evalWorkerPaused")) $("evalWorkerPaused").checked = Boolean(limits.paused);
  const procedure = health.drainProcedure || gov.workerDrainProcedure || "";
  const procedureText = $("evalWorkerDrainProcedureText");
  if (procedureText) procedureText.textContent = String(procedure || "Drain procedure is unavailable.");
  applyGovernancePermissions();
}

async function saveWorkerLimits() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalWorkerError", "");
  setGovStatus("evalWorkerStatus", "");
  if (!canManageEvaluationWorker()) {
    setGovError("evalWorkerError", "FORBIDDEN: workspace admin role is required to change evaluation worker limits.");
    return;
  }
  const body = { paused: Boolean($("evalWorkerPaused").checked) };
  const numericFields = [
    ["evalWorkerMaxConcurrentRuns", "maxConcurrentRuns"],
    ["evalWorkerMaxConcurrentTrials", "maxConcurrentTrials"],
    ["evalWorkerReservedInteractiveSlots", "reservedInteractiveSlots"],
  ];
  for (const [id, key] of numericFields) {
    const raw = $(id).value.trim();
    if (raw === "") continue;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed)) {
      setGovError("evalWorkerError", `${key} must be an integer.`);
      return;
    }
    body[key] = parsed;
  }
  const costRaw = $("evalWorkerMaxCostUsdPerDay").value.trim();
  if (costRaw === "") body.maxCostUsdPerDay = null;
  else {
    const cost = Number(costRaw);
    if (!Number.isFinite(cost) || cost < 0) {
      setGovError("evalWorkerError", "maxCostUsdPerDay must be a non-negative number or blank.");
      return;
    }
    body.maxCostUsdPerDay = cost;
  }
  try {
    const result = await api("PUT", "/v1/evaluations/worker/limits", body);
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    gov.workerLimits = result.limits || gov.workerLimits;
    await loadWorkerConsole();
    setGovStatus("evalWorkerStatus", `Worker limits saved (paused=${govValue(gov.workerLimits?.paused)}).`);
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalWorkerError", govErrorText(error));
  }
}

async function reconcileEvaluationWorkerFromUi() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalWorkerError", "");
  setGovStatus("evalWorkerStatus", "Reconciling stale leases…");
  if (!canManageEvaluationWorker()) {
    setGovError("evalWorkerError", "FORBIDDEN: workspace admin role is required to reconcile the evaluation worker.");
    return;
  }
  try {
    const result = await api("POST", "/v1/evaluations/worker/reconcile", {});
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    const reconciliation = result.reconciliation || {};
    if (result.health) gov.workerHealth = result.health;
    const parts = Object.entries(reconciliation).map(([key, value]) => `${key}=${govValue(value)}`);
    const message = `Reconciliation complete${parts.length ? `: ${parts.join(" · ")}` : "."}`;
    await loadWorkerConsole();
    setGovStatus("evalWorkerStatus", `${message} Health refreshed.`);
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalWorkerError", govErrorText(error));
    setGovStatus("evalWorkerStatus", "Reconciliation failed.");
  }
}

async function drainEvaluationWorkerFromUi() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  setGovError("evalWorkerError", "");
  setGovStatus("evalWorkerStatus", "Draining tenant…");
  if (!canManageEvaluationWorker()) {
    setGovError("evalWorkerError", "FORBIDDEN: workspace admin role is required to drain the evaluation worker.");
    return;
  }
  try {
    const result = await api("POST", "/v1/evaluations/worker/drain", {});
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    if (result.health) gov.workerHealth = result.health;
    if (result.procedure) {
      gov.workerDrainProcedure = result.procedure;
      const procedureText = $("evalWorkerDrainProcedureText");
      if (procedureText) procedureText.textContent = String(result.procedure);
    }
    const drain = result.drain || {};
    const message = `Tenant drain complete: paused=${govValue(drain.paused ?? true)} · reclaimed runs=${govValue(
      drain.reclaimedRuns ?? 0,
    )} · reset trials=${govValue(drain.resetTrials ?? 0)}. Existing evidence remains readable.`;
    await loadWorkerConsole();
    setGovStatus("evalWorkerStatus", message);
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalWorkerError", govErrorText(error));
    setGovStatus("evalWorkerStatus", "Drain failed.");
  }
}

// ---------------------------------------------------------------------------
// Captures queue and review wizard (AGT-71/72)
// ---------------------------------------------------------------------------

async function loadCapturesQueue() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  if (!canCaptureSource() && !canReviewCapture()) {
    gov.captures = [];
    renderCapturesQueue();
    return;
  }
  try {
    const payload = await api("GET", "/v1/evaluations/captures?limit=50");
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    gov.captures = payload.captures || [];
    setGovError("evalCapturesError", "");
    renderCapturesQueue();
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setGovError("evalCapturesError", govErrorText(error));
  }
}

function renderCapturesQueue() {
  const gov = governanceState();
  const host = $("evalCapturesList");
  if (!host) return;
  host.replaceChildren();
  if (!canCaptureSource() && !canReviewCapture()) {
    host.appendChild(
      evalEl(
        "p",
        "meta",
        "Captures are hidden for this viewer — requires the evaluations:capture or evaluations:review grant (or admin).",
      ),
    );
    applyGovernancePermissions();
    return;
  }
  if (!gov.captures.length) host.appendChild(evalEl("p", "meta", "No captures in this scope."));
  for (const capture of gov.captures) {
    const row = evalEl("article", "eval-revision-row eval-gov-card");
    row.dataset.captureId = String(capture.id);
    row.dataset.status = String(capture.status ?? "");
    row.dataset.testid = "capture-queue-row";
    const head = evalEl("div", "eval-gov-card-head");
    head.appendChild(
      evalEl(
        "div",
        "eval-gov-item-title",
        `${capture.sourceKind || "capture"} · ${String(capture.sourceId ?? capture.id).slice(0, 24)}`,
      ),
    );
    const pill = evalEl("span", "eval-state-pill", String(capture.status ?? "pending_review"));
    pill.dataset.state = String(capture.status ?? "");
    head.appendChild(pill);
    const actions = evalEl("div", "eval-gov-card-actions");
    const open = evalEl("button", "btn secondary", capture.status === "pending_review" ? "Review" : "Open");
    open.type = "button";
    open.dataset.testid = "capture-queue-open";
    open.disabled = !["pending_review", "approved"].includes(String(capture.status ?? ""));
    open.title = open.disabled ? "Terminal captures hide their content" : "Open capture";
    open.addEventListener("click", () => void openCaptureFromQueue(capture.id));
    actions.appendChild(open);
    head.appendChild(actions);
    row.appendChild(head);
    const meta = evalEl("dl", "inbox-meta-grid");
    appendInboxMeta(meta, "Capture", capture.id);
    appendInboxMeta(meta, "Revision", capture.revision);
    appendInboxMeta(meta, "Provenance", capture.provenanceRef);
    appendInboxMeta(meta, "Payload digest", capture.payloadDigest);
    appendInboxMeta(meta, "Expires", capture.expiresAt);
    appendInboxMeta(meta, "Created", capture.createdAt);
    row.appendChild(meta);
    host.appendChild(row);
  }
  applyGovernancePermissions();
}

function resetCaptureWizardDom() {
  setCaptureWizardError("");
  setCaptureWizardStatus("");
  for (const id of [
    "captureWizardPreview",
    "captureWizardMaskingReport",
    "captureWizardResultBody",
    "captureGradersList",
  ]) {
    $(id)?.replaceChildren();
  }
  for (const id of [
    "captureWizardPreviewSection",
    "captureWizardReviewSection",
    "captureWizardResult",
    "capturePublishSuite",
  ]) {
    const node = $(id);
    if (node) node.hidden = true;
  }
  for (const id of [
    "captureWizardSelection",
    "captureExpectedSummary",
    "captureFailingControl",
    "captureCorrectedFixture",
    "captureDecisionReason",
  ]) {
    const node = $(id);
    if (node) node.value = "";
  }
  const destination = $("captureDestinationSuite");
  if (destination) destination.replaceChildren();
  if ($("captureDestinationMeta")) $("captureDestinationMeta").textContent = "";
  if ($("captureWizardSourceSummary")) $("captureWizardSourceSummary").textContent = "";
  const note = $("captureWizardPermissionNote");
  if (note) {
    note.hidden = true;
    note.textContent = "";
  }
  if ($("captureWizardSelectionLabel")) $("captureWizardSelectionLabel").hidden = false;
  if ($("captureWizardPropose")) $("captureWizardPropose").hidden = false;
}

function openCaptureWizardDialog() {
  const dialog = $("captureWizardDialog");
  if (!dialog) return;
  if (!dialog.open) dialog.showModal();
}

function updateCaptureWizardPermissionNote() {
  const note = $("captureWizardPermissionNote");
  if (!note) return;
  const parts = [];
  if (!canCaptureSource()) parts.push("Creating captures requires the evaluations:capture grant or admin role.");
  if (!canReviewCapture()) {
    parts.push("Reviewing, rejecting or withdrawing captures requires the evaluations:review grant or admin role.");
  }
  if (!canWriteAgentsConsole()) {
    parts.push("Adding a destination suite draft requires the agents:write grant or admin role.");
  }
  if (!parts.length) {
    note.hidden = true;
    note.textContent = "";
    return;
  }
  note.hidden = false;
  note.textContent = `Permission note: ${parts.join(" ")}`;
}

async function openCaptureWizardFromSource(source) {
  const gov = governanceState();
  if (!canCaptureSource()) {
    setGovError("evalCapturesError", "FORBIDDEN: evaluations:capture grant or admin role is required to capture a source.");
    toast("Requires evaluations:capture grant or admin role.");
    return;
  }
  gov.wizard = { mode: "source", source, capture: null, reviewResult: null, busy: false };
  resetCaptureWizardDom();
  $("captureWizardSourceSummary").textContent = `Source: ${source.kind} · ${source.id}${
    source.trialId ? ` · trial ${source.trialId}` : ""
  }${source.sessionId ? ` · session ${source.sessionId}` : ""}`;
  $("captureWizardSelectionLabel").hidden = false;
  $("captureWizardPropose").hidden = false;
  updateCaptureWizardPermissionNote();
  applyGovernancePermissions();
  openCaptureWizardDialog();
  setCaptureWizardStatus("Capturing a sanitized proposal from the source…");
  await proposeCaptureForWizard();
}

function captureSourceBody(source) {
  return {
    kind: source.kind,
    id: source.id,
    ...(source.sessionId ? { sessionId: source.sessionId } : {}),
    ...(source.trialId ? { trialId: source.trialId } : {}),
  };
}

async function loadCaptureDestinations() {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  try {
    await refreshEvaluationCatalog();
  } catch {
    // Fall back to existing catalog if available.
  }
  const ev = state.evaluations;
  const catalogSuites = ev?.suites || [];
  const details = await Promise.all(
    catalogSuites.map(async (suite) => {
      try {
        const detail = await api("GET", `/v1/evaluations/suites/${encodeURIComponent(suite.id)}`);
        const revisions = Array.isArray(detail.revisions) ? detail.revisions : [];
        const sorted = [...revisions].sort((a, b) => Number(a.revision ?? 0) - Number(b.revision ?? 0));
        const latest = sorted[sorted.length - 1] || null;
        const published = sorted.filter((entry) => String(entry.status ?? "") === "published");
        return {
          id: String(detail.resource?.id ?? suite.id),
          name: String(detail.resource?.name ?? suite.name ?? suite.id),
          revisions: sorted,
          revision: Number(latest?.revision ?? detail.resource?.latestRevision ?? suite.latestRevision ?? 0),
          status: String(latest?.status ?? detail.resource?.latestStatus ?? suite.latestStatus ?? "draft"),
          digest: String(latest?.digest ?? detail.resource?.latestDigest ?? suite.latestDigest ?? ""),
          previousPublishedDigest: published.length ? String(published[published.length - 1].digest ?? "") : null,
        };
      } catch {
        return {
          id: String(suite.id),
          name: String(suite.name ?? suite.id),
          revisions: [],
          revision: Number(suite.latestRevision ?? 0),
          status: String(suite.latestStatus ?? "draft"),
          digest: String(suite.latestDigest ?? ""),
          previousPublishedDigest: null,
        };
      }
    }),
  );
  if (epoch !== state.scopeEpoch || state.governance !== gov) return;
  gov.suiteDestinations = details.filter((entry) => entry.id);
  renderCaptureDestinationSelect();
}

function renderCaptureDestinationSelect() {
  const gov = governanceState();
  const select = $("captureDestinationSuite");
  if (!select) return;
  const previous = select.value;
  select.replaceChildren();
  const none = document.createElement("option");
  none.value = "";
  none.textContent = "No destination suite (review case only)";
  select.appendChild(none);
  for (const suite of gov.suiteDestinations || []) {
    const option = document.createElement("option");
    option.value = suite.id;
    option.textContent = `${suite.name} · r${suite.revision} ${suite.status} · digest ${govShortDigest(suite.digest)}`;
    option.dataset.revision = String(suite.revision);
    option.dataset.status = suite.status;
    option.dataset.digest = suite.digest;
    select.appendChild(option);
  }
  if (previous && [...select.options].some((option) => option.value === previous)) select.value = previous;
  renderCaptureDestinationMeta();
}

function renderCaptureDestinationMeta() {
  const gov = governanceState();
  const meta = $("captureDestinationMeta");
  if (!meta) return;
  const selected = $("captureDestinationSuite")?.value || "";
  if (!selected) {
    meta.textContent = "No destination selected: approval creates the capture case only; no suite revision is changed.";
    return;
  }
  const suite = (gov.suiteDestinations || []).find((entry) => entry.id === selected);
  if (!suite) {
    meta.textContent = "";
    return;
  }
  meta.textContent = `Destination ${suite.name}: expectedRevision ${suite.revision} (currently ${suite.status}, digest ${suite.digest}); previous published digest ${
    suite.previousPublishedDigest ?? "none"
  }. Review creates a draft revision only.`;
}

function capturePreviewBlock(title, value) {
  const block = evalEl("div", "capture-preview-block");
  block.appendChild(evalEl("h5", "", title));
  const pre = document.createElement("pre");
  pre.textContent = typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2);
  block.appendChild(pre);
  return block;
}

function renderCapturePreview(capture) {
  const preview = $("captureWizardPreview");
  const maskHost = $("captureWizardMaskingReport");
  if (!preview || !maskHost) return;
  preview.replaceChildren();
  maskHost.replaceChildren();
  const payload = capture.payload || {};
  const meta = evalEl("dl", "inbox-meta-grid");
  appendInboxMeta(meta, "Capture ID", capture.id);
  appendInboxMeta(meta, "Status", capture.status);
  appendInboxMeta(meta, "Revision", capture.revision);
  appendInboxMeta(meta, "Source", `${capture.sourceKind ?? payload.sourceKind ?? "?"} · ${capture.sourceId ?? "?"}`);
  appendInboxMeta(meta, "Provenance ref", capture.provenanceRef ?? payload.provenanceRef);
  appendInboxMeta(meta, "Payload digest", capture.payloadDigest);
  appendInboxMeta(meta, "Expires", capture.expiresAt);
  preview.appendChild(meta);
  const turns = Array.isArray(payload.turns) ? payload.turns : [];
  const turnBlock = evalEl("div", "capture-preview-block");
  turnBlock.appendChild(evalEl("h5", "", "Selected turns"));
  if (turns.length) {
    const list = document.createElement("ol");
    list.dataset.testid = "capture-preview-turns";
    for (const turn of turns) {
      const li = document.createElement("li");
      li.textContent = typeof turn === "string" ? turn : String(turn?.content ?? "");
      list.appendChild(li);
    }
    turnBlock.appendChild(list);
  } else {
    turnBlock.appendChild(evalEl("p", "meta", "(none selected)"));
  }
  preview.appendChild(turnBlock);
  const observed = payload.observed || {};
  preview.appendChild(capturePreviewBlock("Sanitized observed fields", observed));
  if (Array.isArray(payload.omitted) && payload.omitted.length) {
    const omitted = evalEl("div", "capture-preview-block");
    omitted.appendChild(evalEl("h5", "", "Omitted paths"));
    const ul = document.createElement("ul");
    for (const entry of payload.omitted) {
      const li = document.createElement("li");
      li.textContent = String(entry);
      ul.appendChild(li);
    }
    omitted.appendChild(ul);
    preview.appendChild(omitted);
  }
  const masking = capture.maskingReport || {};
  const entries = Array.isArray(masking.entries) ? masking.entries : [];
  if (entries.length) {
    const table = evalEl("table", "capture-mask-table");
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const label of ["Path", "Kind", "Action", "Reason"]) {
      const th = document.createElement("th");
      th.textContent = label;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement("tbody");
    for (const entry of entries) {
      const row = document.createElement("tr");
      row.dataset.testid = "capture-masking-entry";
      for (const value of [entry.path, entry.kind, entry.action, entry.reason]) {
        const cell = document.createElement("td");
        cell.textContent = String(value ?? "—");
        row.appendChild(cell);
      }
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    maskHost.appendChild(table);
  } else {
    maskHost.appendChild(evalEl("p", "meta", "No masking entries were reported for this capture."));
  }
  const omittedPaths = Array.isArray(masking.omittedPaths) ? masking.omittedPaths : [];
  if (omittedPaths.length) {
    const wrap = evalEl("div", "meta");
    wrap.textContent = `Omitted paths: ${omittedPaths.join(", ")}`;
    maskHost.appendChild(wrap);
  }
  $("captureWizardPreviewSection").hidden = false;
}

function renderCaptureGraders(graders) {
  const host = $("captureGradersList");
  if (!host) return;
  host.replaceChildren();
  for (const [index, grader] of graders.entries()) {
    const row = evalEl("div", "eval-revision-row capture-grader-row");
    row.dataset.testid = "capture-grader-row";
    const typeSelect = document.createElement("select");
    typeSelect.className = "capture-grader-type";
    typeSelect.setAttribute("aria-label", "Grader type");
    const typeOption = document.createElement("option");
    typeOption.value = "text";
    typeOption.textContent = "text";
    typeSelect.appendChild(typeOption);
    const opSelect = document.createElement("select");
    opSelect.className = "capture-grader-op";
    opSelect.setAttribute("aria-label", "Grader operator");
    for (const op of ["contains", "not_contains", "exact", "regex"]) {
      const option = document.createElement("option");
      option.value = op;
      option.textContent = op;
      opSelect.appendChild(option);
    }
    opSelect.value = grader?.op || "contains";
    const valueInput = document.createElement("input");
    valueInput.className = "capture-grader-value";
    valueInput.placeholder = "Expected text or pattern";
    valueInput.autocomplete = "off";
    valueInput.value = typeof grader?.value === "string" ? grader.value : "";
    const remove = evalEl("button", "text-button danger", "Remove");
    remove.type = "button";
    remove.addEventListener("click", () => {
      graders.splice(index, 1);
      renderCaptureGraders(graders);
    });
    row.append(typeSelect, opSelect, valueInput, remove);
    host.appendChild(row);
  }
}

function collectCaptureGraders() {
  const rows = [...document.querySelectorAll("#captureGradersList .capture-grader-row")];
  return rows
    .map((row) => ({
      type: row.querySelector(".capture-grader-type")?.value || "text",
      op: row.querySelector(".capture-grader-op")?.value || "contains",
      value: row.querySelector(".capture-grader-value")?.value ?? "",
    }))
    .filter((grader) => grader.value.trim() !== "" || grader.op !== "contains");
}

function addCaptureGraderRow() {
  const host = $("captureGradersList");
  if (!host) return;
  const graders = [...host.querySelectorAll(".capture-grader-row")].map((row) => ({
    type: row.querySelector(".capture-grader-type")?.value || "text",
    op: row.querySelector(".capture-grader-op")?.value || "contains",
    value: row.querySelector(".capture-grader-value")?.value ?? "",
  }));
  graders.push({ type: "text", op: "contains", value: "" });
  renderCaptureGraders(graders);
}

function defaultFailingControl(capture) {
  const observed = capture?.payload?.observed || {};
  const failing = {};
  if (typeof observed.finalOutput === "string") failing.finalOutput = observed.finalOutput;
  if (typeof observed.assistantTranscript === "string") failing.assistantTranscript = observed.assistantTranscript;
  if (Array.isArray(observed.toolCalls)) {
    failing.toolCalls = observed.toolCalls.map((call) => ({
      ...(call?.name ? { name: call.name } : {}),
      ...(call?.status ? { status: call.status } : {}),
    }));
  }
  if (observed.outcomeState && typeof observed.outcomeState === "object") failing.outcomeState = observed.outcomeState;
  if (Object.keys(failing).length === 0) failing.finalOutput = "";
  return failing;
}

async function renderCaptureWizardCapture(capture, { mode }) {
  const gov = governanceState();
  gov.wizard.capture = capture;
  $("captureWizardSourceSummary").textContent = `${
    mode === "review" ? "Capture" : "Source"
  }: ${capture.sourceKind} · ${capture.sourceId ?? "—"} · capture ${capture.id} · revision ${
    capture.revision
  } · ${capture.status}`;
  if (mode === "review") {
    $("captureWizardSelectionLabel").hidden = true;
    $("captureWizardPropose").hidden = true;
  } else {
    $("captureWizardSelectionLabel").hidden = false;
    $("captureWizardPropose").hidden = false;
  }
  renderCapturePreview(capture);
  const reviewSection = $("captureWizardReviewSection");
  const resultSection = $("captureWizardResult");
  if (resultSection) resultSection.hidden = true;
  if ($("captureWizardResultBody")) $("captureWizardResultBody").replaceChildren();
  if (capture.status !== "pending_review") {
    if (reviewSection) reviewSection.hidden = true;
    setCaptureWizardStatus(`Capture ${capture.id} is ${capture.status}; content is shown read-only.`);
    return;
  }
  if (reviewSection) reviewSection.hidden = false;
  $("captureExpectedSummary").value = "";
  renderCaptureGraders([]);
  $("captureFailingControl").value = JSON.stringify(defaultFailingControl(capture), null, 2);
  $("captureCorrectedFixture").value = JSON.stringify(
    { finalOutput: "", assistantTranscript: "", toolCalls: [], outcomeState: {} },
    null,
    2,
  );
  await loadCaptureDestinations();
  renderCaptureDestinationSelect();
  updateCaptureWizardPermissionNote();
  applyGovernancePermissions();
}

async function proposeCaptureForWizard() {
  const gov = governanceState();
  const wizard = gov.wizard;
  if (!wizard?.source) {
    setCaptureWizardError("No capture source selected.");
    return;
  }
  if (!canCaptureSource()) {
    setCaptureWizardError("FORBIDDEN: evaluations:capture grant or admin role is required to capture a source.");
    return;
  }
  setCaptureWizardError("");
  let selection;
  const selectionRaw = $("captureWizardSelection").value.trim();
  if (selectionRaw) {
    try {
      selection = JSON.parse(selectionRaw);
    } catch (error) {
      setCaptureWizardError(`INVALID_SELECTION: Selection must be valid JSON (${error.message}).`);
      return;
    }
    if (!selection || typeof selection !== "object" || Array.isArray(selection)) {
      setCaptureWizardError("INVALID_SELECTION: Selection must be a JSON object.");
      return;
    }
  }
  const epoch = state.scopeEpoch;
  setCaptureWizardStatus("Capturing sanitized source…");
  $("captureWizardPropose").disabled = true;
  try {
    const result = await api("POST", "/v1/evaluations/captures", {
      source: captureSourceBody(wizard.source),
      ...(selection ? { selection } : {}),
    });
    if (epoch !== state.scopeEpoch || state.governance !== gov || gov.wizard !== wizard) return;
    const capture = result.capture;
    await renderCaptureWizardCapture(capture, { mode: "source" });
    setCaptureWizardStatus(
      `Sanitized capture ready for review (revision ${capture.revision}). Author expected behavior independently; controls are labeled MUST FAIL and MUST PASS.`,
    );
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setCaptureWizardError(govErrorText(error));
    setCaptureWizardStatus("Capture proposal failed.");
  } finally {
    if (state.governance === gov && $("captureWizardPropose")) {
      $("captureWizardPropose").disabled = !canCaptureSource();
    }
  }
}

async function openCaptureFromQueue(captureId) {
  const epoch = state.scopeEpoch;
  const gov = governanceState();
  if (!canCaptureSource() && !canReviewCapture()) {
    setGovError(
      "evalCapturesError",
      "FORBIDDEN: evaluations:capture or evaluations:review grant is required to open captures.",
    );
    return;
  }
  setGovError("evalCapturesError", "");
  try {
    const payload = await api("GET", `/v1/evaluations/captures/${encodeURIComponent(captureId)}`);
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    const capture = payload.capture;
    gov.wizard = {
      mode: "review",
      source: {
        kind: capture.sourceKind,
        id: capture.sourceId ?? capture.id,
        ...(capture.sourceSessionId ? { sessionId: capture.sourceSessionId } : {}),
        ...(capture.sourceTrialId ? { trialId: capture.sourceTrialId } : {}),
      },
      capture,
      reviewResult: null,
      busy: false,
    };
    resetCaptureWizardDom();
    openCaptureWizardDialog();
    await renderCaptureWizardCapture(capture, { mode: "review" });
    setCaptureWizardStatus(`Loaded capture ${capture.id} (${capture.status}, revision ${capture.revision}).`);
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    if (error.status === 410) {
      setGovError("evalCapturesError", govErrorText(error));
      clearCaptureWizardContent();
      await loadCapturesQueue().catch(() => undefined);
    } else {
      setGovError("evalCapturesError", govErrorText(error));
    }
  }
}

function clearCaptureWizardContent() {
  const gov = governanceState();
  if (gov.wizard) gov.wizard.capture = null;
  for (const id of [
    "captureWizardPreview",
    "captureWizardMaskingReport",
    "captureWizardResultBody",
    "captureGradersList",
  ]) {
    $(id)?.replaceChildren();
  }
  for (const id of [
    "captureWizardPreviewSection",
    "captureWizardReviewSection",
    "captureWizardResult",
    "capturePublishSuite",
  ]) {
    const node = $(id);
    if (node) node.hidden = true;
  }
  for (const id of [
    "captureExpectedSummary",
    "captureFailingControl",
    "captureCorrectedFixture",
    "captureDecisionReason",
  ]) {
    const node = $(id);
    if (node) node.value = "";
  }
  const destination = $("captureDestinationSuite");
  if (destination) destination.replaceChildren();
  if ($("captureDestinationMeta")) $("captureDestinationMeta").textContent = "";
}

function readFixtureJson(id, label) {
  let parsed;
  try {
    parsed = JSON.parse($(id).value || "{}");
  } catch (error) {
    throw new Error(`${label} must be valid JSON: ${error.message}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return parsed;
}

async function submitCaptureReview() {
  const gov = governanceState();
  const wizard = gov.wizard;
  if (!wizard?.capture) {
    setCaptureWizardError("No capture is loaded for review.");
    return;
  }
  if (!canReviewCapture()) {
    setCaptureWizardError("FORBIDDEN: evaluations:review grant or admin role is required to review captures.");
    return;
  }
  setCaptureWizardError("");
  const capture = wizard.capture;
  const summary = $("captureExpectedSummary").value.trim();
  if (!summary) {
    setCaptureWizardError("Expected behavior summary is required.");
    $("captureExpectedSummary").focus();
    return;
  }
  const graders = collectCaptureGraders();
  if (graders.length === 0) {
    setCaptureWizardError(
      "Add at least one expected-behavior grader. Graders are intentionally empty by default and never prefilled from the observed answer.",
    );
    return;
  }
  let failingControl;
  let correctedFixture;
  try {
    failingControl = readFixtureJson("captureFailingControl", "Failing control");
    correctedFixture = readFixtureJson("captureCorrectedFixture", "Corrected fixture");
  } catch (error) {
    setCaptureWizardError(error.message);
    return;
  }
  const destinationId = $("captureDestinationSuite")?.value || "";
  let destination;
  if (destinationId) {
    if (!canWriteAgentsConsole()) {
      setCaptureWizardError(
        "FORBIDDEN: agents:write grant or admin role is required to write a destination suite draft.",
      );
      return;
    }
    const suite = (gov.suiteDestinations || []).find((entry) => entry.id === destinationId);
    if (!suite) {
      setCaptureWizardError("Choose a valid destination suite.");
      return;
    }
    destination = { suiteId: suite.id, expectedRevision: suite.revision };
  }
  const epoch = state.scopeEpoch;
  const body = {
    expectedRevision: Number(capture.revision),
    expectedBehavior: { summary, graders },
    failingControl,
    correctedFixture,
    ...(destination ? { destination } : {}),
  };
  setCaptureWizardStatus("Approving capture…");
  try {
    const result = await api("POST", `/v1/evaluations/captures/${encodeURIComponent(capture.id)}/review`, body);
    if (epoch !== state.scopeEpoch || state.governance !== gov || gov.wizard !== wizard) return;
    wizard.reviewResult = result;
    wizard.capture = result.capture || capture;
    renderCaptureReviewResult(result);
    $("captureWizardReviewSection").hidden = true;
    setCaptureWizardStatus(`Capture approved. Case ${result.case?.id ?? ""} created.`);
    await loadCapturesQueue().catch(() => undefined);
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setCaptureWizardError(govErrorText(error));
    setCaptureWizardStatus("Capture review failed.");
  }
}

function renderCaptureReviewResult(result) {
  const host = $("captureWizardResultBody");
  if (!host) return;
  host.replaceChildren();
  const capture = result.capture || {};
  const reviewCase = result.case || {};
  const destination = result.destination || null;
  const meta = evalEl("dl", "inbox-meta-grid");
  appendInboxMeta(meta, "Capture", capture.id);
  appendInboxMeta(meta, "Capture status", capture.status ?? "approved");
  appendInboxMeta(meta, "Case ID", reviewCase.id);
  appendInboxMeta(meta, "Case revision", reviewCase.revision ?? 1);
  appendInboxMeta(meta, "Case digest", reviewCase.digest);
  if (destination) {
    appendInboxMeta(meta, "Destination suite", destination.suiteId);
    appendInboxMeta(meta, "Draft revision", destination.revision);
    appendInboxMeta(meta, "Draft status", destination.status);
    appendInboxMeta(meta, "Draft digest", destination.digest);
    appendInboxMeta(meta, "Previous published digest", destination.previousPublishedDigest ?? "none");
  } else {
    appendInboxMeta(meta, "Destination suite", "none");
  }
  host.appendChild(meta);
  const summary = evalEl(
    "p",
    "meta",
    destination
      ? `Case digest ${reviewCase.digest ?? "—"} · destination draft revision ${destination.revision} (${
          destination.status
        }) · previous published digest ${destination.previousPublishedDigest ?? "none"}. This draft is not published until you use Publish suite revision.`
      : `Case digest ${reviewCase.digest ?? "—"}. No destination suite was changed or published.`,
  );
  summary.dataset.testid = "capture-review-result-summary";
  host.appendChild(summary);
  const publish = $("capturePublishSuite");
  if (publish) {
    if (destination) {
      publish.hidden = false;
      publish.disabled = !canWriteAgentsConsole();
      publish.title = canWriteAgentsConsole()
        ? "Publish this draft suite revision explicitly"
        : "Requires agents:write grant or admin role to publish the suite revision";
      publish.dataset.suiteId = String(destination.suiteId);
      publish.dataset.expectedRevision = String(destination.revision);
    } else {
      publish.hidden = true;
      publish.disabled = true;
    }
  }
  const resultSection = $("captureWizardResult");
  if (resultSection) resultSection.hidden = false;
}

async function publishCapturedSuite() {
  const gov = governanceState();
  const wizard = gov.wizard;
  const result = wizard?.reviewResult;
  const destination = result?.destination;
  setCaptureWizardError("");
  if (!destination) {
    setCaptureWizardError("No destination draft is available to publish.");
    return;
  }
  if (!canWriteAgentsConsole()) {
    setCaptureWizardError("FORBIDDEN: agents:write grant or admin role is required to publish the suite revision.");
    return;
  }
  const epoch = state.scopeEpoch;
  const button = $("capturePublishSuite");
  if (button) button.disabled = true;
  try {
    const published = await api("POST", `/v1/evaluations/suites/${encodeURIComponent(destination.suiteId)}/publish`, {
      expectedRevision: Number(destination.revision),
    });
    if (epoch !== state.scopeEpoch || state.governance !== gov || gov.wizard !== wizard) return;
    const revision = published.revision || {};
    const publishedRevision = revision.revision ?? destination.revision;
    const publishedDigest = revision.digest ?? destination.digest;
    const previousPublishedDigest = destination.previousPublishedDigest ?? null;
    destination.status = String(revision.status ?? "published");
    const host = $("captureWizardResultBody");
    if (host) {
      const note = evalEl(
        "p",
        "meta",
        `Published suite revision ${publishedRevision} · status ${destination.status} · digest ${publishedDigest} · previous published digest preserved ${
          previousPublishedDigest ?? "none"
        }. No deployment was changed.`,
      );
      note.dataset.testid = "capture-published-result";
      host.appendChild(note);
    }
    if (button) {
      button.hidden = true;
      button.disabled = true;
    }
    setCaptureWizardStatus(
      `Suite revision ${publishedRevision} published explicitly. Previous published digest ${
        previousPublishedDigest ?? "none"
      }.`,
    );
    await loadCapturesQueue().catch(() => undefined);
    if (state.evaluations) await refreshEvaluationCatalog().catch(() => undefined);
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    if (button) button.disabled = false;
    setCaptureWizardError(govErrorText(error));
    setCaptureWizardStatus("Suite publication failed.");
  }
}

async function submitCaptureLifecycle(action) {
  const gov = governanceState();
  const wizard = gov.wizard;
  if (!wizard?.capture) {
    setCaptureWizardError("No capture is loaded.");
    return;
  }
  if (action === "withdraw" ? !(canReviewCapture() || canCaptureSource()) : !canReviewCapture()) {
    setCaptureWizardError(
      action === "withdraw"
        ? "FORBIDDEN: evaluations:review or evaluations:capture grant is required to withdraw captures."
        : "FORBIDDEN: evaluations:review grant or admin role is required to reject or expire captures.",
    );
    return;
  }
  const capture = wizard.capture;
  const expectedRevision = Number(capture.revision);
  const reason = $("captureDecisionReason")?.value.trim() || "";
  const path =
    action === "reject"
      ? `/v1/evaluations/captures/${encodeURIComponent(capture.id)}/reject`
      : action === "withdraw"
        ? `/v1/evaluations/captures/${encodeURIComponent(capture.id)}/withdraw`
        : `/v1/evaluations/captures/${encodeURIComponent(capture.id)}/expire`;
  const body = {
    expectedRevision,
    ...(action !== "expire" && reason ? { reason } : {}),
  };
  const epoch = state.scopeEpoch;
  setCaptureWizardError("");
  setCaptureWizardStatus(
    `${action === "reject" ? "Rejecting" : action === "withdraw" ? "Withdrawing" : "Expiring"} capture…`,
  );
  try {
    const result = await api("POST", path, body);
    if (epoch !== state.scopeEpoch || state.governance !== gov || gov.wizard !== wizard) return;
    clearCaptureWizardContent();
    const invalidated = result.invalidated || {};
    if (action === "withdraw") {
      setCaptureWizardStatus(
        `Capture withdrawn (revision ${result.capture?.revision ?? "?"}). Invalidated dependencies ${Number(
          invalidated.dependencies ?? 0,
        )}, runs ${Number(invalidated.runs ?? 0)}, release evidence ${Number(
          invalidated.releaseEvidence ?? 0,
        )}. Content is hidden and no case or suite revision was published.`,
      );
    } else if (action === "reject") {
      setCaptureWizardStatus(
        `Capture rejected (revision ${
          result.capture?.revision ?? "?"
        }). Content is hidden; no case was created and no suite revision was published.`,
      );
    } else {
      setCaptureWizardStatus(`Capture expired (revision ${result.capture?.revision ?? "?"}). Content is hidden.`);
    }
    await loadCapturesQueue().catch(() => undefined);
  } catch (error) {
    if (epoch !== state.scopeEpoch || state.governance !== gov) return;
    setCaptureWizardError(govErrorText(error));
    setCaptureWizardStatus("Capture action failed.");
  }
}

function closeCaptureWizard() {
  const dialog = $("captureWizardDialog");
  if (dialog?.open) dialog.close();
  resetCaptureWizardState();
}

function resetCaptureWizardState() {
  if (state.governance) state.governance.wizard = null;
  resetCaptureWizardDom();
  if ($("captureWizardSourceSummary")) $("captureWizardSourceSummary").textContent = "";
}

function bindGovernanceConsoleEvents() {
  for (const id of [
    "evalGateAllowedModes",
    "evalGateExpirySeconds",
    "evalGateForbiddenEffects",
    "evalGateRequiredSuites",
    "evalGateMappingRefs",
  ]) {
    $(id)?.addEventListener("input", syncGatePayloadFromStructuredFields);
  }
  for (const eventName of ["input", "change"]) {
    $("evalGatePolicyPayload")?.addEventListener(eventName, syncGateStructuredFieldsFromPayload);
  }
  $("evalGatePolicySave")?.addEventListener("click", () => void saveGatePolicyDraft());
  $("evalGatePolicyPublish")?.addEventListener("click", () => void publishGatePolicy());
  $("evalGatePolicyNew")?.addEventListener("click", newGatePolicyDraft);
  $("evalGatePolicyBind")?.addEventListener("click", () => void bindGatePolicy());
  $("evalEligibilityAgent")?.addEventListener("change", () => {
    void loadEligibilityVersions($("evalEligibilityAgent").value).catch(() => undefined);
  });
  $("evalEligibilityVersion")?.addEventListener("change", () => {
    const gov = governanceState();
    gov.eligibilityVersionId = $("evalEligibilityVersion").value;
  });
  $("evalEligibilityCheck")?.addEventListener("click", () => void checkGateEligibility());
  $("evalEligibilityRefresh")?.addEventListener("click", () => void checkGateEligibility());
  $("evalTargetMappingCreate")?.addEventListener("click", () => void createTargetMapping());
  $("evalTargetMappingSaveRevision")?.addEventListener("click", () => void addTargetMappingRevision());
  $("evalJudgeSave")?.addEventListener("click", () => void saveJudgeConnectionFromUi());
  $("evalJudgeReset")?.addEventListener("click", () => {
    setGovError("evalJudgeError", "");
    resetJudgeForm();
  });
  $("evalJudgeCalAddSample")?.addEventListener("click", () =>
    addJudgeSampleRow({ expectedPassed: true, observedPassed: true, label: "" }),
  );
  $("evalJudgeCalCreate")?.addEventListener("click", () => void createJudgeCalibrationFromUi());
  $("evalWorkerSaveLimits")?.addEventListener("click", () => void saveWorkerLimits());
  $("evalWorkerReconcile")?.addEventListener("click", () => void reconcileEvaluationWorkerFromUi());
  $("evalWorkerDrain")?.addEventListener("click", () => void drainEvaluationWorkerFromUi());
  $("evalWorkerRefresh")?.addEventListener("click", () => void loadWorkerConsole());
  $("evalCapturesRefresh")?.addEventListener("click", () => void loadCapturesQueue());
  $("captureWizardPropose")?.addEventListener("click", () => void proposeCaptureForWizard());
  $("captureAddGrader")?.addEventListener("click", addCaptureGraderRow);
  $("captureDestinationSuite")?.addEventListener("change", renderCaptureDestinationMeta);
  $("captureReviewSubmit")?.addEventListener("click", () => void submitCaptureReview());
  $("captureRejectSubmit")?.addEventListener("click", () => void submitCaptureLifecycle("reject"));
  $("captureWithdrawSubmit")?.addEventListener("click", () => void submitCaptureLifecycle("withdraw"));
  $("captureExpireSubmit")?.addEventListener("click", () => void submitCaptureLifecycle("expire"));
  $("capturePublishSuite")?.addEventListener("click", () => void publishCapturedSuite());
  $("captureWizardClose")?.addEventListener("click", closeCaptureWizard);
  $("captureWizardCloseFoot")?.addEventListener("click", closeCaptureWizard);
  $("captureWizardDialog")?.addEventListener("close", () => {
    resetCaptureWizardState();
  });
  $("captureWizardDialog")?.addEventListener("cancel", () => {
    resetCaptureWizardState();
  });
}


// ---------------------------------------------------------------------------
// Workflows console (AGT-46): schema-driven workflow editor, read-only step
// graph, fixture simulation with branch evidence, mode diagnostics and
// versioned trigger management.
// ---------------------------------------------------------------------------

function wfState() {
  if (!state.workflows) {
    state.workflows = {
      workflows: [],
      triggers: [],
      capabilities: null,
      selectedId: null,
      latestRevision: null,
      publishedRevision: null,
      revisions: [],
      definition: null,
      revisionDetail: null,
      validation: null,
      selectedTriggerId: null,
      triggerDetail: null,
      inspector: null,
    };
  }
  return state.workflows;
}

function resetWorkflowsView() {
  for (const id of [
    "wfSelect",
    "wfDiagnostics",
    "wfGraph",
    "wfHistory",
    "wtSelect",
    "wtWorkflow",
    "wtVersions",
    "wtList",
  ]) {
    const node = $(id);
    if (node) node.replaceChildren();
  }
  for (const id of ["wfOutput", "wtTickOutput", "wfRevisionInfo", "wtDetail", "wfStatus", "wtStatus"]) {
    const node = $(id);
    if (node && node.tagName === "PRE") node.hidden = true;
    else if (node) node.textContent = "";
  }
  for (const id of ["wfName", "wfDefinition", "wfFixtures", "wtName", "wtDeploymentId", "wtServicePrincipal", "wtConfig", "wtStopCondition", "wtTickNow"]) {
    const node = $(id);
    if (node) node.value = "";
  }
}

function showWorkflowTab(tab) {
  for (const button of document.querySelectorAll("[data-workflow-tab]")) {
    const active = button.dataset.workflowTab === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  }
  for (const panel of document.querySelectorAll("[data-workflow-panel]")) {
    panel.hidden = panel.dataset.workflowPanel !== tab;
  }
  if (tab === "inspector") renderWorkflowInspector();
}

function renderWorkflowModeInfo() {
  const wf = wfState();
  const host = $("workflowsModeInfo");
  if (!host) return;
  const caps = wf.capabilities?.execution;
  if (!caps) {
    host.textContent = "";
    return;
  }
  host.textContent =
    `Execution mode: ${caps.mode} · capabilities: ${(caps.capabilities || []).join(", ") || "none"}` +
    (Array.isArray(caps.modes)
      ? ` · modes: ${caps.modes.map((entry) => `${entry.mode} [${(entry.capabilities || []).join(",")}]`).join("; ")}`
      : "");
}

function showWorkflowsView({ updateLocation = true, workflowId = null, tab = null, runId = null } = {}) {
  const wf = wfState();
  state.view = "workflows";
  stopEvaluationStream();
  stopWorkflowInspectorStream();
  for (const id of ["homeView", "applicationsView", "evaluationsView", "inboxesView", "operationsView", "developerView", "agentHome", "chatScroll", "composerWrap", "inlineApprovals"]) {
    const node = $(id);
    if (node) node.hidden = true;
  }
  $("workflowsView").hidden = false;
  for (const id of ["openHome", "openApplications", "openEvaluations", "openWorkflows", "openInboxes", "openOperations", "openDevelopers"]) {
    $(id)?.removeAttribute("aria-current");
  }
  $("openWorkflows")?.setAttribute("aria-current", "page");
  if (tab) showWorkflowTab(tab);
  if (workflowId) wf.selectedId = workflowId;
  if (updateLocation) {
    updateUrl(null, {
      view: "workflows",
      workflowId: workflowId ?? wf.selectedId,
      workflowTab: tab || activeWorkflowTab(),
      runId,
    });
  }
  renderHeaderTitle();
  return loadWorkflowConsole({ workflowId: workflowId ?? wf.selectedId }).then(async () => {
    if (runId) {
      if ($("inspectorRunId")) $("inspectorRunId").value = runId;
      await inspectRunTimeline(runId);
    } else if ((tab || activeWorkflowTab()) === "inspector") {
      renderWorkflowInspector();
    }
  });
}

function activeWorkflowTab() {
  const active = document.querySelector("[data-workflow-tab].active");
  return active?.dataset.workflowTab || "author";
}

async function loadWorkflowConsole({ workflowId = null } = {}) {
  const epoch = state.scopeEpoch;
  const wf = wfState();
  try {
    const [workflowsPayload, capabilitiesPayload, triggersPayload] = await Promise.all([
      api("GET", "/v1/workflows"),
      api("GET", "/v1/capabilities"),
      api("GET", "/v1/workflow-triggers"),
    ]);
    if (epoch !== state.scopeEpoch) return;
    wf.workflows = workflowsPayload.workflows || [];
    wf.capabilities = capabilitiesPayload;
    wf.triggers = triggersPayload.triggers || [];
    $("workflowsError").hidden = true;
    renderWorkflowModeInfo();
    renderWorkflowSelectors();
    renderWorkflowTriggerSelectors();
    renderWorkflowTriggerList();
    const targetId = workflowId || wf.selectedId;
    if (targetId && wf.workflows.some((entry) => entry.id === targetId)) {
      await loadWorkflowResource(targetId);
    }
    if (wf.selectedTriggerId) {
      await loadWorkflowTrigger(wf.selectedTriggerId).catch(() => undefined);
    }
  } catch (error) {
    if (epoch !== state.scopeEpoch) return;
    $("workflowsError").hidden = false;
    $("workflowsError").textContent = `${error.message || "Workflows are unavailable."}${error.requestId ? ` Request ID: ${error.requestId}` : ""}`;
  }
}

function renderWorkflowSelectors() {
  const wf = wfState();
  const select = $("wfSelect");
  if (select) {
    const previous = select.value || wf.selectedId || "";
    select.replaceChildren();
    for (const workflow of wf.workflows) {
      const option = document.createElement("option");
      option.value = workflow.id;
      option.textContent = `${workflow.name} (r${workflow.latestRevision}, ${workflow.publishedRevision ? `published r${workflow.publishedRevision}` : "draft"})`;
      select.appendChild(option);
    }
    if (previous && wf.workflows.some((workflow) => workflow.id === previous)) select.value = previous;
  }
  const triggerWorkflow = $("wtWorkflow");
  if (triggerWorkflow) {
    const previous = triggerWorkflow.value;
    triggerWorkflow.replaceChildren();
    for (const workflow of wf.workflows) {
      const option = document.createElement("option");
      option.value = workflow.id;
      option.textContent = `${workflow.name} (published r${workflow.publishedRevision ?? "?"})`;
      triggerWorkflow.appendChild(option);
    }
    if (previous && wf.workflows.some((workflow) => workflow.id === previous)) triggerWorkflow.value = previous;
  }
}

function defaultWorkflowTemplate() {
  return {
    schemaVersion: "1.0",
    id: "field-service-ui",
    title: "Field service UI workflow",
    entry: "select",
    inputSchema: {
      type: "object",
      required: ["caseId"],
      properties: { caseId: { type: "string" } },
    },
    steps: [
      { id: "select", kind: "wait", waitFor: "input", prompt: "Pick a slot", timeoutMs: 600000 },
      { id: "route", kind: "branch" },
      { id: "record", kind: "tool", tool: "record_tool" },
      { id: "done", kind: "complete", result: { done: true } },
      { id: "overtime", kind: "complete", result: { overtime: true } },
      { id: "expired", kind: "complete", result: { expired: true } },
    ],
    edges: [
      { from: "select", to: "route", on: "success" },
      { from: "route", to: "overtime", when: { field: "facts.overtime", op: "eq", value: true }, label: "overtime" },
      { from: "route", to: "record", when: { field: "facts.overtime", op: "eq", value: false }, label: "regular" },
      { from: "record", to: "done", on: "success" },
      { from: "select", to: "expired", on: "timeout" },
    ],
    fixtures: [
      {
        name: "regular",
        input: { caseId: "case-regular" },
        facts: { overtime: false },
        outputs: { record: { slot: "2026-01-05T10:00" } },
        expect: { terminalStep: "done" },
      },
      {
        name: "overtime",
        input: { caseId: "case-overtime" },
        facts: { overtime: true },
        expect: { terminalStep: "overtime" },
      },
    ],
  };
}

function newWorkflowDraft() {
  const wf = wfState();
  wf.selectedId = null;
  wf.latestRevision = null;
  wf.publishedRevision = null;
  wf.revisions = [];
  wf.revisionDetail = null;
  wf.validation = null;
  const template = defaultWorkflowTemplate();
  wf.definition = template;
  $("wfName").value = "";
  $("wfDefinition").value = JSON.stringify(template, null, 2);
  $("wfFixtures").value = JSON.stringify(template.fixtures, null, 2);
  $("wfStatus").textContent = "New draft — save to create it or validate/simulate before saving.";
  renderWorkflowDiagnostics([]);
  renderWorkflowGraph(template, null);
  renderWorkflowRevisionInfo();
  renderWorkflowHistory();
  setWorkflowOutput([]);
}

function setWorkflowOutput(lines) {
  const output = $("wfOutput");
  if (!output) return;
  if (!lines || lines.length === 0) {
    output.hidden = true;
    output.textContent = "";
    return;
  }
  output.textContent = lines.join("\n");
  output.hidden = false;
}

function parseWorkflowDefinitionField() {
  const raw = $("wfDefinition").value;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("definition must be an object");
    return parsed;
  } catch (error) {
    $("wfStatus").textContent = `Could not parse definition JSON: ${error.message}`;
    return null;
  }
}

function diagnoseFailingSteps(definition, validation) {
  const failing = new Set();
  const diagnostics = validation?.diagnostics || [];
  const edges = Array.isArray(definition?.edges) ? definition.edges : [];
  for (const diagnostic of diagnostics) {
    if (typeof diagnostic.stepId === "string" && diagnostic.stepId) failing.add(diagnostic.stepId);
    if (Array.isArray(diagnostic.details?.cycle)) {
      for (const stepId of diagnostic.details.cycle) {
        if (typeof stepId === "string" && stepId) failing.add(stepId);
      }
    }
    const path = String(diagnostic.path || "");
    const stepMatch = path.match(/^\/steps\/([^/]+)/);
    if (stepMatch) failing.add(stepMatch[1]);
    const edgeMatch = path.match(/^\/edges\/(\d+)/);
    if (edgeMatch) {
      const edge = edges[Number(edgeMatch[1])];
      if (edge?.from) failing.add(edge.from);
      if (edge?.to) failing.add(edge.to);
    }
  }
  return failing;
}

function renderWorkflowGraph(definition, validation) {
  const host = $("wfGraph");
  if (!host) return;
  host.replaceChildren();
  const steps = Array.isArray(definition?.steps) ? definition.steps : [];
  if (steps.length === 0) {
    host.appendChild(evalEl("p", "meta", "No steps declared."));
    return;
  }
  const edges = Array.isArray(definition?.edges) ? definition.edges : [];
  const stepById = new Map(steps.filter((step) => step && typeof step.id === "string").map((step) => [step.id, step]));
  const order = Array.isArray(validation?.topologicalOrder) && validation.topologicalOrder.length > 0
    ? [...validation.topologicalOrder]
    : steps.map((step) => step?.id).filter(Boolean);
  for (const step of steps) {
    if (step?.id && !order.includes(step.id)) order.push(step.id);
  }
  const failing = diagnoseFailingSteps(definition, validation);
  for (const stepId of order) {
    const step = stepById.get(stepId);
    if (!step) continue;
    const card = evalEl("div", `wf-graph-step${failing.has(stepId) ? " step-error" : ""}`);
    card.dataset.stepId = stepId;
    const head = evalEl("div", "wf-step-head");
    head.appendChild(evalEl("span", "wf-step-kind", String(step.kind || "step")));
    head.appendChild(evalEl("strong", "", String(step.title || step.id)));
    head.appendChild(evalEl("span", "meta", step.id !== step.title ? `(${step.id})` : ""));
    card.appendChild(head);
    const details = [];
    if (step.agent) details.push(`agent ${step.agent}`);
    if (step.tool) details.push(`tool ${step.tool}`);
    if (step.timeoutMs !== undefined) details.push(`timeout ${step.timeoutMs}ms`);
    if (step.delayMs !== undefined) details.push(`delay ${step.delayMs}ms`);
    if (Array.isArray(step.approvers) && step.approvers.length) details.push(`approvers ${step.approvers.join(", ")}`);
    if (step.separationOfDuty) details.push("separation of duty");
    if (Array.isArray(step.actionFields) && step.actionFields.length) details.push(`action fields ${step.actionFields.join(", ")}`);
    if (details.length) card.appendChild(evalEl("div", "wf-step-meta", details.join(" · ")));
    const outgoing = edges.filter((edge) => edge.from === stepId);
    for (const edge of outgoing) {
      const label = edge.label ? `${edge.label}: ` : "";
      const predicate = edge.when ? ` when ${JSON.stringify(edge.when)}` : "";
      const loop = edge.loop ? ` loop≤${edge.maxIterations ?? "?"}` : "";
      card.appendChild(
        evalEl("div", "wf-edge", `→ ${edge.to} [${edge.on ?? (edge.when ? "when" : "next")}] ${label}${predicate}${loop}`.trim()),
      );
    }
    host.appendChild(card);
  }
}

function renderWorkflowDiagnostics(diagnostics) {
  const host = $("wfDiagnostics");
  if (!host) return;
  host.replaceChildren();
  for (const diagnostic of diagnostics || []) {
    const row = evalEl("div", "wf-diagnostic");
    row.setAttribute("role", "listitem");
    row.dataset.code = diagnostic.code || "";
    row.dataset.path = diagnostic.path || "";
    if (diagnostic.stepId) row.dataset.stepId = diagnostic.stepId;
    row.textContent = `${diagnostic.code}${diagnostic.stepId ? ` (step ${diagnostic.stepId})` : ""} at ${diagnostic.path || "/"}: ${diagnostic.message}`;
    host.appendChild(row);
  }
}

function renderWorkflowRevisionInfo() {
  const wf = wfState();
  const host = $("wfRevisionInfo");
  if (!host) return;
  if (wf.revisionDetail) {
    const revision = wf.revisionDetail;
    host.textContent = `Pinned revision r${revision.revision} (${revision.status}) · digest ${revision.digest} · workflow ${revision.workflowId}`;
    return;
  }
  if (!wf.selectedId) {
    host.textContent = "Unsaved draft · validate or simulate without live effects.";
    return;
  }
  const latest = wf.revisions[wf.revisions.length - 1];
  host.textContent =
    `Latest revision r${wf.latestRevision} (${latest?.status ?? "?"}) · digest ${latest?.digest ?? "?"}` +
    ` · published ${wf.publishedRevision ? `r${wf.publishedRevision}` : "none"} · workflow ${wf.selectedId}`;
}

function renderWorkflowHistory() {
  const wf = wfState();
  const host = $("wfHistory");
  if (!host) return;
  host.replaceChildren();
  if (!wf.selectedId || wf.revisions.length === 0) {
    host.appendChild(evalEl("p", "meta", "No saved revisions."));
    return;
  }
  for (const revision of [...wf.revisions].reverse()) {
    const row = evalEl("div", "wf-graph-step");
    row.dataset.revision = String(revision.revision);
    row.appendChild(
      evalEl(
        "div",
        "wf-step-meta",
        `r${revision.revision} · ${revision.status} · digest ${String(revision.digest).slice(0, 16)}… · ${revision.createdAt || ""}`,
      ),
    );
    const view = evalEl("button", "btn secondary", "View pinned revision");
    view.type = "button";
    view.addEventListener("click", () => void viewWorkflowRevision(revision.revision));
    row.appendChild(view);
    host.appendChild(row);
  }
}

async function viewWorkflowRevision(revisionNumber) {
  const wf = wfState();
  if (!wf.selectedId) return;
  try {
    const payload = await api(
      "GET",
      `/v1/workflows/${encodeURIComponent(wf.selectedId)}/revisions/${encodeURIComponent(revisionNumber)}`,
    );
    wf.revisionDetail = payload.revision;
    wf.definition = payload.revision.definition;
    $("wfDefinition").value = JSON.stringify(payload.revision.definition, null, 2);
    renderWorkflowRevisionInfo();
    renderWorkflowGraph(payload.revision.definition, null);
    $("wfStatus").textContent = `Viewing pinned revision r${payload.revision.revision} (${payload.revision.status}).`;
  } catch (error) {
    $("wfStatus").textContent = error.message;
  }
}

async function loadWorkflowResource(id) {
  const wf = wfState();
  const payload = await api("GET", `/v1/workflows/${encodeURIComponent(id)}`);
  const revisions = payload.revisions || [];
  const latest = revisions[revisions.length - 1];
  if (!latest) throw new Error("workflow has no revisions");
  wf.selectedId = id;
  wf.revisions = revisions;
  wf.latestRevision = latest.revision;
  wf.publishedRevision = payload.workflow.publishedRevision;
  wf.revisionDetail = null;
  wf.validation = null;
  wf.definition = latest.definition;
  $("wfSelect").value = id;
  $("wfName").value = payload.workflow.name;
  $("wfDefinition").value = JSON.stringify(latest.definition, null, 2);
  $("wfFixtures").value = JSON.stringify(latest.definition?.fixtures ?? [], null, 2);
  renderWorkflowRevisionInfo();
  renderWorkflowHistory();
  renderWorkflowDiagnostics([]);
  renderWorkflowGraph(latest.definition, null);
  $("wfStatus").textContent = `Loaded ${payload.workflow.name} · latest r${latest.revision} (${latest.status}) · published ${payload.workflow.publishedRevision ?? "none"}.`;
  return payload;
}

async function saveWorkflowDraft() {
  const wf = wfState();
  const definition = parseWorkflowDefinitionField();
  if (!definition) return false;
  const name = $("wfName").value.trim();
  if (!wf.selectedId && !name) {
    $("wfStatus").textContent = "Name is required for a new workflow.";
    return false;
  }
  try {
    let id = wf.selectedId;
    if (id) {
      await api("PUT", `/v1/workflows/${encodeURIComponent(id)}/draft`, {
        definition,
        expectedRevision: wf.latestRevision,
      });
    } else {
      const created = await api("POST", "/v1/workflows", { name, definition });
      id = created.workflow.id;
      wf.selectedId = id;
    }
    const payload = await loadWorkflowResource(id);
    const latest = payload.revisions[payload.revisions.length - 1];
    $("wfStatus").textContent = `Draft saved · revision ${latest.revision} (${latest.status}) · digest ${latest.digest}`;
    renderWorkflowSelectors();
    renderWorkflowTriggerSelectors();
    return true;
  } catch (error) {
    $("wfStatus").textContent = `Draft save failed: ${error.code ? `${error.code}: ` : ""}${error.message}`;
    return false;
  }
}

async function validateWorkflowEditor() {
  const wf = wfState();
  const definition = parseWorkflowDefinitionField();
  if (!definition) return;
  $("wfStatus").textContent = "Validating…";
  try {
    const payload = wf.selectedId
      ? await api("POST", `/v1/workflows/${encodeURIComponent(wf.selectedId)}/validate`, { definition })
      : await api("POST", "/v1/workflows/validate", { definition });
    const validation = payload.validation;
    wf.validation = validation;
    renderWorkflowDiagnostics(validation.diagnostics || []);
    renderWorkflowGraph(definition, validation);
    $("wfStatus").textContent = validation.valid
      ? `Valid · digest ${validation.digest} · topological order: ${validation.topologicalOrder.join(" → ")}`
      : `Invalid graph: ${(validation.diagnostics || []).map((entry) => entry.code).join(", ")} — local edits kept for review.`;
  } catch (error) {
    $("wfStatus").textContent = error.message;
  }
}

async function simulateWorkflowEditor() {
  const wf = wfState();
  const definition = parseWorkflowDefinitionField();
  if (!definition) return;
  let fixtures;
  const rawFixtures = $("wfFixtures").value.trim();
  if (rawFixtures) {
    try {
      fixtures = JSON.parse(rawFixtures);
      if (!Array.isArray(fixtures)) throw new Error("fixtures must be an array");
    } catch (error) {
      $("wfStatus").textContent = `Could not parse fixtures JSON: ${error.message}`;
      return;
    }
  } else if (Array.isArray(definition.fixtures)) {
    fixtures = definition.fixtures;
  } else {
    fixtures = [];
  }
  $("wfStatus").textContent = "Simulating fixtures (no live effects)…";
  try {
    const payload = wf.selectedId
      ? await api("POST", `/v1/workflows/${encodeURIComponent(wf.selectedId)}/simulate`, { definition, fixtures })
      : await api("POST", "/v1/workflows/simulate", { definition, fixtures });
    const validation = payload.validation;
    const simulation = payload.simulation;
    wf.validation = validation;
    renderWorkflowDiagnostics(validation.diagnostics || []);
    renderWorkflowGraph(definition, validation);
    const lines = [
      `Simulation ${simulation.passed ? "passed" : "failed"} · ${simulation.fixtures.length} fixture(s) · no live effects`,
    ];
    for (const fixture of simulation.fixtures || []) {
      lines.push(
        `${fixture.fixture}: ${fixture.passed ? "passed" : "failed"} · terminal ${fixture.terminalStep ?? "(none)"} · path ${fixture.path.join(" → ")}`,
      );
      for (const decision of fixture.branchEvidence || []) {
        lines.push(
          `  branch at ${decision.stepId} edge ${decision.edgeIndex}${decision.label ? ` (${decision.label})` : ""} → ${decision.to} ${decision.matched ? "matched" : "unmatched"}${decision.on ? ` [${decision.on}]` : ""}`,
        );
      }
      for (const error of fixture.errors || []) {
        lines.push(`  error ${error.code} at ${error.path}: ${error.message}`);
      }
    }
    setWorkflowOutput(lines);
    $("wfStatus").textContent = simulation.passed
      ? "Simulation passed all fixtures; no live effects performed."
      : "Simulation found failing fixtures; review branch evidence and errors.";
  } catch (error) {
    $("wfStatus").textContent = error.message;
  }
}

async function publishWorkflowEditor() {
  const wf = wfState();
  if (!wf.selectedId) {
    $("wfStatus").textContent = "Save the draft first before publishing.";
    return;
  }
  try {
    const payload = await api("POST", `/v1/workflows/${encodeURIComponent(wf.selectedId)}/publish`, {
      expectedRevision: wf.latestRevision,
    });
    await loadWorkflowResource(wf.selectedId);
    $("wfStatus").textContent = `Published revision ${payload.revision.revision} · digest ${payload.revision.digest}`;
    renderWorkflowSelectors();
    renderWorkflowTriggerSelectors();
  } catch (error) {
    $("wfStatus").textContent = `Publish failed: ${error.code ? `${error.code}: ` : ""}${error.message}`;
  }
}

function renderWorkflowTriggerSelectors() {
  const wf = wfState();
  const select = $("wtSelect");
  if (!select) return;
  const previous = select.value || wf.selectedTriggerId || "";
  select.replaceChildren();
  for (const trigger of wf.triggers) {
    const option = document.createElement("option");
    option.value = trigger.id;
    option.textContent = `${trigger.name} (${trigger.kind}, ${trigger.status})`;
    select.appendChild(option);
  }
  if (previous && wf.triggers.some((trigger) => trigger.id === previous)) select.value = previous;
}

function renderWorkflowTriggerList() {
  const wf = wfState();
  const host = $("wtList");
  if (!host) return;
  host.replaceChildren();
  if (wf.triggers.length === 0) {
    host.appendChild(evalEl("p", "meta", "No trigger bindings in this scope."));
    return;
  }
  for (const trigger of wf.triggers) {
    const row = evalEl("div", "wf-graph-step");
    row.dataset.triggerId = trigger.id;
    const statusText = `status ${trigger.status}${trigger.stopCondition ? ` · stop ${trigger.stopCondition}` : ""}`;
    row.appendChild(
      evalEl(
        "div",
        "wf-step-head",
        `${trigger.name} · ${trigger.kind} · ${statusText} · service ${trigger.servicePrincipalId}`,
      ),
    );
    row.appendChild(
      evalEl(
        "div",
        "wf-step-meta",
        `target deployment ${trigger.deploymentId} · workflow ${trigger.workflowId} r${trigger.workflowRevision}` +
          `${trigger.nextRunAt ? ` · next run ${trigger.nextRunAt}` : ""}` +
          `${trigger.currentVersion ? ` · active version v${trigger.currentVersion}` : " · not activated"}`,
      ),
    );
    const load = evalEl("button", "btn secondary", "Load");
    load.type = "button";
    load.addEventListener("click", () => {
      $("wtSelect").value = trigger.id;
      void loadWorkflowTrigger(trigger.id);
    });
    row.appendChild(load);
    host.appendChild(row);
  }
}

async function loadWorkflowTrigger(id) {
  const wf = wfState();
  const payload = await api("GET", `/v1/workflow-triggers/${encodeURIComponent(id)}`);
  const trigger = payload.trigger;
  wf.selectedTriggerId = trigger.id;
  wf.triggerDetail = payload;
  $("wtSelect").value = trigger.id;
  $("wtDetail").textContent =
    `${trigger.name} · ${trigger.kind} · status ${trigger.status}` +
    `${trigger.stopCondition ? ` · stop condition ${trigger.stopCondition}` : ""}` +
    ` · service principal ${trigger.servicePrincipalId} · target deployment ${trigger.deploymentId}` +
    ` · workflow ${trigger.workflowId} r${trigger.workflowRevision}` +
    ` · active version ${trigger.currentVersion ? `v${trigger.currentVersion}` : "none"}` +
    `${trigger.nextRunAt ? ` · next run ${trigger.nextRunAt}` : ""}`;
  const versionHost = $("wtVersions");
  versionHost.replaceChildren();
  for (const version of payload.versions || []) {
    const row = evalEl("div", "eval-revision-row");
    row.dataset.version = String(version.version);
    row.append(
      evalEl("span", "", `v${version.version} · ${version.status}`),
      evalEl(
        "span",
        "eval-rev-meta",
        `${String(version.digest).slice(0, 16)}… · deployment ${version.deploymentId} · ${JSON.stringify(version.config)}`,
      ),
    );
    versionHost.appendChild(row);
  }
  const versions = payload.versions || [];
  const latest = versions[versions.length - 1];
  if (latest) $("wtActivateVersion").value = String(latest.version);
  $("wtConfig").value = JSON.stringify(trigger.config ?? {}, null, 2);
  return payload;
}

async function refreshWorkflowTriggerConsole() {
  const payload = await api("GET", "/v1/workflow-triggers");
  wfState().triggers = payload.triggers || [];
  renderWorkflowTriggerSelectors();
  renderWorkflowTriggerList();
}

async function createWorkflowTriggerFromUi() {
  const name = $("wtName").value.trim();
  const deploymentId = $("wtDeploymentId").value.trim();
  const workflowId = $("wtWorkflow").value;
  const kind = $("wtKind").value === "event" ? "event" : "schedule";
  const servicePrincipalId = $("wtServicePrincipal").value.trim();
  let config;
  try {
    config = JSON.parse($("wtConfig").value || "{}");
  } catch (error) {
    $("wtStatus").textContent = `Could not parse config JSON: ${error.message}`;
    return;
  }
  if (!name || !deploymentId || !workflowId || !servicePrincipalId) {
    $("wtStatus").textContent = "Name, deployment id, workflow and service principal are required.";
    return;
  }
  try {
    const created = await api("POST", "/v1/workflow-triggers", {
      name,
      deploymentId,
      workflowId,
      kind,
      config,
      servicePrincipalId,
    });
    wfState().selectedTriggerId = created.trigger.id;
    await refreshWorkflowTriggerConsole();
    await loadWorkflowTrigger(created.trigger.id);
    $("wtStatus").textContent = `Trigger draft created: ${created.trigger.name} (v${created.version.version}, draft).`;
  } catch (error) {
    $("wtStatus").textContent = `Trigger creation failed: ${error.code ? `${error.code}: ` : ""}${error.message}`;
  }
}

async function createWorkflowTriggerVersionFromUi() {
  const wf = wfState();
  if (!wf.selectedTriggerId) {
    $("wtStatus").textContent = "Load a trigger first.";
    return;
  }
  let config;
  try {
    config = JSON.parse($("wtConfig").value || "{}");
  } catch (error) {
    $("wtStatus").textContent = `Could not parse config JSON: ${error.message}`;
    return;
  }
  try {
    const created = await api("POST", `/v1/workflow-triggers/${encodeURIComponent(wf.selectedTriggerId)}/versions`, { config });
    await refreshWorkflowTriggerConsole();
    await loadWorkflowTrigger(wf.selectedTriggerId);
    $("wtActivateVersion").value = String(created.version.version);
    $("wtStatus").textContent = `Created draft version v${created.version.version} · digest ${created.version.digest.slice(0, 16)}…`;
  } catch (error) {
    $("wtStatus").textContent = `Version creation failed: ${error.code ? `${error.code}: ` : ""}${error.message}`;
  }
}

async function activateWorkflowTriggerFromUi() {
  const wf = wfState();
  if (!wf.selectedTriggerId) {
    $("wtStatus").textContent = "Load a trigger first.";
    return;
  }
  const version = Number($("wtActivateVersion").value);
  if (!Number.isInteger(version) || version < 1) {
    $("wtStatus").textContent = "Enter a positive version number to activate.";
    return;
  }
  $("wtStatus").textContent = "Activating trigger version…";
  try {
    const payload = await api("POST", `/v1/workflow-triggers/${encodeURIComponent(wf.selectedTriggerId)}/activate`, {
      version,
    });
    await refreshWorkflowTriggerConsole();
    await loadWorkflowTrigger(wf.selectedTriggerId);
    $("wtStatus").textContent =
      `Activated version v${payload.version.version} · service principal ${payload.trigger.servicePrincipalId}` +
      ` · target deployment ${payload.trigger.deploymentId} · workflow ${payload.trigger.workflowId} r${payload.trigger.workflowRevision}`;
  } catch (error) {
    $("wtStatus").textContent = `Activation blocked: ${error.code ? `${error.code}: ` : ""}${error.message}`;
    $("wtDetail").textContent = "";
  }
}

async function stopWorkflowTriggerFromUi() {
  const wf = wfState();
  if (!wf.selectedTriggerId) {
    $("wtStatus").textContent = "Load a trigger first.";
    return;
  }
  const condition = $("wtStopCondition").value.trim() || "manual_stop";
  try {
    const payload = await api("POST", `/v1/workflow-triggers/${encodeURIComponent(wf.selectedTriggerId)}/stop`, {
      condition,
      reason: "operator stop from console",
    });
    await refreshWorkflowTriggerConsole();
    await loadWorkflowTrigger(wf.selectedTriggerId);
    $("wtStatus").textContent = `Trigger stopped by condition "${condition}"${payload.cancelledRunIds?.length ? ` · cancelled runs ${payload.cancelledRunIds.join(", ")}` : ""}`;
  } catch (error) {
    $("wtStatus").textContent = `Stop failed: ${error.code ? `${error.code}: ` : ""}${error.message}`;
  }
}

async function tickWorkflowTriggersFromUi() {
  const now = $("wtTickNow").value.trim();
  const body = {};
  if (now) body.now = now;
  try {
    const payload = await api("POST", "/v1/workflow-triggers/tick", body);
    const lines = [`Control clock ${payload.now}`];
    if (!payload.invocations?.length) lines.push("No scheduled triggers were due.");
    for (const invocation of payload.invocations || []) {
      lines.push(
        `${invocation.triggerId} v${invocation.triggerVersion} · ${invocation.status}` +
          `${invocation.runId ? ` · run ${invocation.runId}` : ""} · ${JSON.stringify(invocation.detail)}`,
      );
    }
    const output = $("wtTickOutput");
    output.textContent = lines.join("\n");
    output.hidden = false;
    $("wtStatus").textContent = `Scheduler tick processed ${payload.invocations?.length || 0} invocation(s).`;
    await refreshWorkflowTriggerConsole();
    if (wfState().selectedTriggerId) {
      await loadWorkflowTrigger(wfState().selectedTriggerId).catch(() => undefined);
    }
  } catch (error) {
    $("wtStatus").textContent = `Scheduler tick failed: ${error.code ? `${error.code}: ` : ""}${error.message}`;
  }
}

function bindWorkflowConsoleEvents() {
  $("openWorkflows")?.addEventListener("click", () => void showWorkflowsView());
  $("workflowsRefresh")?.addEventListener("click", () => void loadWorkflowConsole());
  for (const button of document.querySelectorAll("[data-workflow-tab]")) {
    button.addEventListener("click", () => showWorkflowTab(button.dataset.workflowTab));
  }
  $("wfLoad")?.addEventListener("click", () => {
    const id = $("wfSelect").value;
    if (!id) return;
    void loadWorkflowResource(id).catch((error) => {
      $("wfStatus").textContent = error.message;
    });
  });
  $("wfNew")?.addEventListener("click", () => newWorkflowDraft());
  $("wfSave")?.addEventListener("click", () => void saveWorkflowDraft());
  $("wfValidate")?.addEventListener("click", () => void validateWorkflowEditor());
  $("wfSimulate")?.addEventListener("click", () => void simulateWorkflowEditor());
  $("wfPublish")?.addEventListener("click", () => void publishWorkflowEditor());
  $("wtCreate")?.addEventListener("click", () => void createWorkflowTriggerFromUi());
  $("wtLoad")?.addEventListener("click", () => {
    const id = $("wtSelect").value;
    if (!id) return;
    void loadWorkflowTrigger(id).catch((error) => {
      $("wtStatus").textContent = error.message;
    });
  });
  $("wtCreateVersion")?.addEventListener("click", () => void createWorkflowTriggerVersionFromUi());
  $("wtActivate")?.addEventListener("click", () => void activateWorkflowTriggerFromUi());
  $("wtStop")?.addEventListener("click", () => void stopWorkflowTriggerFromUi());
  $("wtTick")?.addEventListener("click", () => void tickWorkflowTriggersFromUi());
}

// ---------------------------------------------------------------------------
// Input and approval inboxes (AGT-47): separate scoped pending queues using
// the interactions and workflow-approval decision APIs. Denied users never
// see confidential proposed values, stale tasks are detected without
// resubmission, and custom host tasks keep a generic fallback form plus a
// safe deep link to the host application.
// ---------------------------------------------------------------------------

function inboxState() {
  if (!state.inboxes) {
    state.inboxes = {
      inputs: [],
      approvals: [],
      busy: new Set(),
      drafts: new Map(),
      focusInteractionId: null,
      focusApprovalId: null,
      loaded: false,
    };
  }
  return state.inboxes;
}

function resetInboxesView() {
  for (const id of ["inboxInputList", "inboxApprovalList"]) {
    $(id)?.replaceChildren();
  }
  const status = $("inboxStatus");
  if (status) status.textContent = "";
  const error = $("inboxesError");
  if (error) {
    error.hidden = true;
    error.textContent = "";
  }
  for (const id of ["inboxInputCount", "inboxApprovalCount"]) {
    const node = $(id);
    if (node) node.textContent = "0";
  }
  updateInboxBadge(0);
}

function activeInboxTab() {
  const active = document.querySelector("[data-inbox-tab].active");
  return active?.dataset.inboxTab || "inputs";
}

function showInboxTab(tab) {
  const wanted = tab === "approvals" ? "approvals" : "inputs";
  for (const button of document.querySelectorAll("[data-inbox-tab]")) {
    const active = button.dataset.inboxTab === wanted;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  }
  for (const panel of document.querySelectorAll("[data-inbox-panel]")) {
    panel.hidden = panel.dataset.inboxPanel !== wanted;
  }
}

function updateInboxBadge(total) {
  const badge = $("openInboxesBadge");
  if (!badge) return;
  badge.textContent = String(total);
  badge.hidden = total === 0;
}

function focusInboxStatus() {
  const status = $("inboxStatus");
  if (!status) return;
  status.setAttribute("tabindex", "-1");
  status.focus({ preventScroll: true });
}

function showInboxesView({
  updateLocation = true,
  tab = null,
  interactionId = null,
  approvalId = null,
} = {}) {
  const inbox = inboxState();
  state.view = "inboxes";
  stopEvaluationStream();
  stopWorkflowInspectorStream();
  for (const id of [
    "homeView",
    "applicationsView",
    "evaluationsView",
    "workflowsView",
    "operationsView",
    "developerView",
    "agentHome",
    "chatScroll",
    "composerWrap",
    "inlineApprovals",
  ]) {
    const node = $(id);
    if (node) node.hidden = true;
  }
  $("inboxesView").hidden = false;
  for (const id of ["openHome", "openApplications", "openEvaluations", "openWorkflows", "openInboxes", "openOperations", "openDevelopers"]) {
    $(id)?.removeAttribute("aria-current");
  }
  $("openInboxes")?.setAttribute("aria-current", "page");
  if (tab) showInboxTab(tab);
  if (interactionId) {
    inbox.focusInteractionId = interactionId;
    showInboxTab("inputs");
  }
  if (approvalId) {
    inbox.focusApprovalId = approvalId;
    showInboxTab("approvals");
  }
  if (updateLocation) {
    updateUrl(null, {
      view: "inboxes",
      inboxTab: tab || activeInboxTab(),
      interactionId: interactionId || inbox.focusInteractionId,
      approvalId: approvalId || inbox.focusApprovalId,
    });
  }
  renderHeaderTitle();
  return loadInboxes({
    focusInteractionId: interactionId,
    focusApprovalId: approvalId,
  });
}

async function loadInboxes({ focusInteractionId = null, focusApprovalId = null } = {}) {
  const epoch = state.scopeEpoch;
  const inbox = inboxState();
  try {
    const [inputPayload, approvalPayload] = await Promise.all([
      api("GET", "/v1/interactions/pending"),
      api("GET", "/v1/workflow-approvals?status=pending&limit=100"),
    ]);
    if (epoch !== state.scopeEpoch) return;
    inbox.inputs = inputPayload.interactions || [];
    inbox.approvals = approvalPayload.approvals || [];
    inbox.loaded = true;
    if (focusInteractionId) inbox.focusInteractionId = focusInteractionId;
    if (focusApprovalId) inbox.focusApprovalId = focusApprovalId;
    $("inboxesError").hidden = true;
    renderInboxes();
  } catch (error) {
    if (epoch !== state.scopeEpoch) return;
    $("inboxesError").hidden = false;
    $("inboxesError").textContent =
      `${error.message || "Inboxes unavailable."}${error.requestId ? ` Request ID: ${error.requestId}` : ""}`;
  }
}

function renderInboxes() {
  const inbox = inboxState();
  const inputCount = $("inboxInputCount");
  const approvalCount = $("inboxApprovalCount");
  if (inputCount) inputCount.textContent = String(inbox.inputs.length);
  if (approvalCount) approvalCount.textContent = String(inbox.approvals.length);
  updateInboxBadge(inbox.inputs.length + inbox.approvals.length);
  renderInputInbox();
  renderApprovalInbox();
}

function appendInboxMeta(grid, label, value) {
  const host = document.createElement("div");
  host.appendChild(evalEl("dt", "", label));
  host.appendChild(evalEl("dd", "", value === null || value === undefined || value === "" ? "—" : String(value)));
  grid.appendChild(host);
  return host;
}

function safeHostDeepLink(props) {
  if (!props || typeof props !== "object" || Array.isArray(props)) return null;
  for (const key of ["deepLink", "hostUrl", "url"]) {
    const value = props[key];
    if (typeof value !== "string" || !value.trim()) continue;
    const trimmed = value.trim();
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.toString();
    } catch {
      // ignore malformed host link
    }
  }
  return null;
}

function interactionDraft(interaction) {
  const inbox = inboxState();
  let draft = inbox.drafts.get(interaction.id);
  if (!draft) {
    draft = {};
    inbox.drafts.set(interaction.id, draft);
  }
  return draft;
}

function buildInteractionCard(interaction) {
  const inbox = inboxState();
  const card = document.createElement("article");
  card.className = "inbox-card";
  card.dataset.interactionId = interaction.id;
  card.dataset.interactionKind = interaction.kind;
  if (inbox.focusInteractionId === interaction.id) card.classList.add("inbox-focus");

  const head = evalEl("div", "inbox-card-head");
  const title = evalEl(
    "div",
    "inbox-card-title",
    interaction.prompt || `${interaction.kind === "selection" ? "Selection" : "Input"} requested`,
  );
  const pill = evalEl("span", "inbox-pill", interaction.kind || "input");
  head.append(title, pill);
  card.appendChild(head);

  const meta = evalEl("dl", "inbox-meta-grid");
  appendInboxMeta(meta, "Requester", interaction.createdByPrincipalId);
  const targetParts = [];
  if (interaction.sessionId) targetParts.push(`session ${interaction.sessionId}`);
  if (interaction.runId) targetParts.push(`run ${interaction.runId}`);
  appendInboxMeta(meta, "Business target", targetParts.join(" · ") || "host application");
  appendInboxMeta(meta, "Deadline", interaction.deadlineAt || "no deadline");
  appendInboxMeta(
    meta,
    "Policy",
    `Responder-only visibility · revision ${interaction.revision} · one committed response`,
  );
  if (interaction.schemaSnapshot?.component) {
    const component = interaction.schemaSnapshot.component;
    appendInboxMeta(
      meta,
      "Component",
      `${component.name} v${component.version}${component.custom ? " (custom host task)" : " (built-in)"}`,
    );
  }
  card.appendChild(meta);

  const draft = interactionDraft(interaction);
  const form = document.createElement("form");
  form.className = "inbox-form";
  form.noValidate = true;
  form.dataset.interactionForm = interaction.id;

  const component = interaction.schemaSnapshot?.component;
  if (component?.custom) {
    const note = evalEl(
      "div",
      "inbox-custom-note",
      `Custom task for host component "${component.name}" v${component.version}. Use the host application for its full UI, or use the approved generic fallback controls below.`,
    );
    const deepLink = safeHostDeepLink(component.props);
    if (deepLink) {
      const link = document.createElement("a");
      link.href = deepLink;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.className = "btn secondary";
      link.dataset.hostDeepLink = "true";
      link.textContent = "Open in host application";
      note.appendChild(link);
    }
    form.appendChild(note);
  }

  const fields = Array.isArray(interaction.schemaSnapshot?.fields) ? interaction.schemaSnapshot.fields : [];
  if (fields.length === 0) {
    const label = document.createElement("label");
    label.className = "field";
    const span = document.createElement("span");
    span.textContent = "Response JSON (generic fallback)";
    const area = document.createElement("textarea");
    area.rows = 3;
    area.className = "code";
    area.name = "__json";
    area.dataset.inboxField = "__json";
    area.spellcheck = false;
    area.placeholder = '{"response":"value"}';
    area.value = typeof draft.__json === "string" ? draft.__json : "{}";
    area.addEventListener("input", () => {
      draft.__json = area.value;
    });
    label.append(span, area);
    form.appendChild(label);
  } else {
    for (const field of fields) {
      const label = document.createElement("label");
      label.className = "field";
      const span = document.createElement("span");
      span.textContent = `${field.name}${field.required ? " *" : ""}`;
      let control;
      if (Array.isArray(field.options) && field.options.length > 0) {
        control = document.createElement("select");
        const blank = document.createElement("option");
        blank.value = "";
        blank.textContent = "Select…";
        control.appendChild(blank);
        for (const option of field.options) {
          const node = document.createElement("option");
          node.value = String(option);
          node.textContent = String(option);
          control.appendChild(node);
        }
      } else if (field.type === "boolean") {
        control = document.createElement("select");
        for (const [value, text] of [["", "Select…"], ["true", "true"], ["false", "false"]]) {
          const node = document.createElement("option");
          node.value = value;
          node.textContent = text;
          control.appendChild(node);
        }
      } else {
        control = document.createElement("input");
        control.type = field.type === "number" ? "number" : "text";
        control.autocomplete = "off";
      }
      control.name = field.name;
      control.dataset.inboxField = field.name;
      if (field.required) control.required = true;
      if (draft[field.name] !== undefined) control.value = String(draft[field.name]);
      const sync = () => {
        draft[field.name] = control.value;
      };
      control.addEventListener("input", sync);
      control.addEventListener("change", sync);
      label.append(span, control);
      form.appendChild(label);
    }
  }

  const errorNode = evalEl("p", "inbox-card-error");
  errorNode.setAttribute("role", "alert");
  errorNode.hidden = true;
  form.appendChild(errorNode);

  const actions = evalEl("div", "inbox-actions");
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "btn primary";
  submit.dataset.inboxSubmit = interaction.id;
  submit.textContent = "Submit response";
  actions.appendChild(submit);
  form.appendChild(actions);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitInteractionResponse(interaction, form, errorNode);
  });
  card.appendChild(form);
  return card;
}

function collectInteractionResponse(interaction, form) {
  const fields = Array.isArray(interaction.schemaSnapshot?.fields) ? interaction.schemaSnapshot.fields : [];
  if (fields.length === 0) {
    const raw = form.querySelector('[data-inbox-field="__json"]')?.value ?? "{}";
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Response must be valid JSON.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Response JSON must be an object.");
    }
    return parsed;
  }
  const response = {};
  for (const field of fields) {
    const control = form.querySelector(`[data-inbox-field="${field.name}"]`);
    const raw = control?.value ?? "";
    if (!raw) {
      if (field.required) throw new Error(`Field "${field.name}" is required.`);
      continue;
    }
    if (field.type === "number") response[field.name] = Number(raw);
    else if (field.type === "boolean") response[field.name] = raw === "true";
    else response[field.name] = raw;
  }
  return response;
}

function isStaleInboxError(error) {
  const staleCodes = new Set([
    "INTERACTION_ALREADY_RESPONDED",
    "INTERACTION_NOT_PENDING",
    "INTERACTION_EXPIRED",
    "INTERACTION_CANCELLED",
    "REVISION_CONFLICT",
    "APPROVAL_ALREADY_DECIDED",
    "APPROVAL_NOT_PENDING",
    "APPROVAL_EXPIRED",
    "APPROVAL_INVALIDATED",
    "APPROVAL_STALE",
    "APPROVAL_REVOKED",
    "APPROVAL_CANCELLED",
    "APPROVAL_WAIT_NOT_PENDING",
    "APPROVAL_NOT_ACTIVE",
    "RUN_TERMINAL",
    "RUN_ALREADY_TERMINAL",
    "WORKFLOW_CANCELLED",
    "OPTED_OUT",
    "NOT_ELIGIBLE",
    "SELF_APPROVAL_FORBIDDEN",
  ]);
  return staleCodes.has(String(error?.code || "")) || error?.status === 409 || error?.status === 410;
}

async function submitInteractionResponse(interaction, form, errorNode) {
  const inbox = inboxState();
  if (inbox.busy.has(interaction.id)) return;
  errorNode.hidden = true;
  errorNode.textContent = "";
  let response;
  try {
    response = collectInteractionResponse(interaction, form);
  } catch (error) {
    errorNode.textContent = error.message;
    errorNode.hidden = false;
    const firstInvalid = form.querySelector('[data-inbox-field]');
    firstInvalid?.setAttribute("aria-invalid", "true");
    firstInvalid?.focus();
    return;
  }
  inbox.busy.add(interaction.id);
  const controls = [...form.querySelectorAll("button, input, select, textarea")];
  for (const node of controls) node.disabled = true;
  const submit = form.querySelector("[data-inbox-submit]");
  if (submit) submit.textContent = "Submitting…";
  try {
    await api("POST", `/v1/interactions/${encodeURIComponent(interaction.id)}/respond`, {
      revision: interaction.revision,
      response,
    });
    inbox.busy.delete(interaction.id);
    inbox.drafts.delete(interaction.id);
    $("inboxStatus").textContent = `Response committed for interaction ${interaction.id}.`;
    focusInboxStatus();
    await loadInboxes();
  } catch (error) {
    inbox.busy.delete(interaction.id);
    if (isStaleInboxError(error)) {
      inbox.drafts.delete(interaction.id);
      $("inboxStatus").textContent =
        `Task is stale (${error.code || "STALE"}): ${error.message}. Reloaded pending tasks without resubmission.`;
      focusInboxStatus();
      await loadInboxes();
      return;
    }
    for (const node of controls) node.disabled = false;
    if (submit) submit.textContent = "Submit response";
    errorNode.textContent = `${error.code ? `${error.code}: ` : ""}${error.message}`;
    errorNode.hidden = false;
  }
}

function renderInputInbox() {
  const inbox = inboxState();
  const host = $("inboxInputList");
  if (!host) return;
  host.replaceChildren();
  if (inbox.inputs.length === 0) {
    host.appendChild(
      evalEl("p", "inbox-empty", "No pending inputs assigned to you. Questions and slot selections from host apps appear here."),
    );
    return;
  }
  for (const interaction of inbox.inputs) {
    host.appendChild(buildInteractionCard(interaction));
  }
  if (inbox.focusInteractionId) {
    const card = host.querySelector(`[data-interaction-id="${inbox.focusInteractionId}"]`);
    card?.scrollIntoView({ block: "nearest" });
    inbox.focusInteractionId = null;
  }
}

function buildWorkflowApprovalCard(approval) {
  const inbox = inboxState();
  const card = document.createElement("article");
  card.className = "inbox-card inbox-approval";
  card.dataset.approvalId = approval.id;
  if (approval.confidentialWithheld) card.classList.add("inbox-confidential");
  if (inbox.focusApprovalId === approval.id) card.classList.add("inbox-focus");

  const head = evalEl("div", "inbox-card-head");
  const title = evalEl("div", "inbox-card-title", approval.operation || approval.stepId || "Approval requested");
  const pill = evalEl("span", "inbox-pill", approval.status || "pending");
  head.append(title, pill);
  card.appendChild(head);

  const meta = evalEl("dl", "inbox-meta-grid");
  appendInboxMeta(meta, "Requester", approval.requestedByPrincipalId);
  appendInboxMeta(
    meta,
    "Business target",
    `${approval.workflowId} r${approval.workflowRevision} · run ${approval.runId} · step ${approval.stepId}`,
  );
  appendInboxMeta(meta, "Deadline", approval.expiresAt || "no deadline");
  appendInboxMeta(
    meta,
    "Policy",
    `${approval.separationOfDuty ? "Separation of duty — requester cannot approve" : "Standard review"} · eligible: ${
      Array.isArray(approval.eligibleResponders) ? approval.eligibleResponders.join(", ") : "—"
    }`,
  );
  appendInboxMeta(
    meta,
    "Action digest",
    approval.actionDigest ? `${String(approval.actionDigest).slice(0, 16)}…` : "—",
  );
  card.appendChild(meta);

  if (approval.confidentialWithheld || !approval.actionSummary) {
    card.appendChild(
      evalEl(
        "div",
        "inbox-withheld",
        approval.confidentialWithheld
          ? "Proposed values withheld — your account is not an eligible approver for this action."
          : "No proposed values were provided for this action.",
      ),
    );
  } else {
    const values = evalEl("div", "inbox-values");
    values.appendChild(evalEl("h4", "", "Proposed values"));
    const grid = document.createElement("dl");
    const fields = approval.actionSummary?.fields;
    if (fields && typeof fields === "object" && !Array.isArray(fields) && Object.keys(fields).length > 0) {
      for (const [key, value] of Object.entries(fields)) {
        grid.appendChild(evalEl("dt", "", key));
        grid.appendChild(
          evalEl("dd", "", typeof value === "string" ? value : JSON.stringify(value)),
        );
      }
    } else {
      grid.appendChild(evalEl("dt", "", "operation"));
      grid.appendChild(evalEl("dd", "", String(approval.actionSummary?.operation ?? approval.operation)));
    }
    values.appendChild(grid);
    card.appendChild(values);
  }

  const actions = evalEl("div", "inbox-actions");
  if (approval.status !== "pending") {
    actions.appendChild(evalEl("span", "meta", `Approval is ${approval.status}; no decision is available.`));
  } else if (!approval.eligible) {
    actions.appendChild(evalEl("span", "meta", "Not eligible to decide this approval."));
  } else if (approval.selfApprovalBlocked) {
    actions.appendChild(evalEl("span", "meta", "Self-approval is blocked by separation of duty; another eligible approver must decide."));
  } else {
    const reasonLabel = document.createElement("label");
    reasonLabel.className = "field";
    const reasonSpan = document.createElement("span");
    reasonSpan.textContent = "Decision reason (optional)";
    const reason = document.createElement("input");
    reason.type = "text";
    reason.autocomplete = "off";
    reason.placeholder = "Note for the audit trail";
    reason.dataset.approvalReason = approval.id;
    reasonLabel.append(reasonSpan, reason);
    const approve = document.createElement("button");
    approve.type = "button";
    approve.className = "btn primary";
    approve.dataset.inboxApprovalDecision = "approved";
    approve.textContent = "Approve";
    const deny = document.createElement("button");
    deny.type = "button";
    deny.className = "btn secondary";
    deny.dataset.inboxApprovalDecision = "denied";
    deny.textContent = "Deny";
    approve.addEventListener("click", () => void decideWorkflowApprovalFromUi(approval, true, reason, card));
    deny.addEventListener("click", () => void decideWorkflowApprovalFromUi(approval, false, reason, card));
    actions.append(reasonLabel, approve, deny);
  }
  card.appendChild(actions);
  return card;
}

async function decideWorkflowApprovalFromUi(approval, approved, reasonInput, card) {
  const inbox = inboxState();
  if (inbox.busy.has(approval.id)) return;
  inbox.busy.add(approval.id);
  const controls = [...card.querySelectorAll("button, input, textarea, select")];
  for (const node of controls) node.disabled = true;
  const buttons = [...card.querySelectorAll("[data-inbox-approval-decision]")];
  const active = buttons.find(
    (button) => button.dataset.inboxApprovalDecision === (approved ? "approved" : "denied"),
  );
  const originalText = active?.textContent;
  if (active) active.textContent = approved ? "Approving…" : "Denying…";
  try {
    await api("POST", `/v1/workflow-approvals/${encodeURIComponent(approval.id)}/decision`, {
      approved,
      ...(reasonInput?.value?.trim() ? { reason: reasonInput.value.trim() } : {}),
      expectedDigest: approval.actionDigest,
    });
    inbox.busy.delete(approval.id);
    $("inboxStatus").textContent =
      `Approval ${approved ? "approved" : "denied"}: ${approval.operation || approval.stepId} (${approval.id}).`;
    focusInboxStatus();
    await loadInboxes();
  } catch (error) {
    inbox.busy.delete(approval.id);
    for (const node of controls) node.disabled = false;
    if (active && originalText) active.textContent = originalText;
    if (isStaleInboxError(error)) {
      $("inboxStatus").textContent =
        `Task is stale (${error.code || "STALE"}): ${error.message}. Reloaded pending tasks without resubmission.`;
      focusInboxStatus();
      await loadInboxes();
    } else {
      $("inboxStatus").textContent =
        `Decision failed: ${error.code ? `${error.code}: ` : ""}${error.message}`;
      focusInboxStatus();
    }
  }
}

function renderApprovalInbox() {
  const inbox = inboxState();
  const host = $("inboxApprovalList");
  if (!host) return;
  host.replaceChildren();
  if (inbox.approvals.length === 0) {
    host.appendChild(evalEl("p", "inbox-empty", "No pending approvals for this scope."));
    return;
  }
  for (const approval of inbox.approvals) {
    host.appendChild(buildWorkflowApprovalCard(approval));
  }
  if (inbox.focusApprovalId) {
    const card = host.querySelector(`[data-approval-id="${inbox.focusApprovalId}"]`);
    card?.scrollIntoView({ block: "nearest" });
    inbox.focusApprovalId = null;
  }
}

function bindInboxConsoleEvents() {
  $("openInboxes")?.addEventListener("click", () => void showInboxesView());
  $("inboxesRefresh")?.addEventListener("click", () => void loadInboxes());
  for (const button of document.querySelectorAll("[data-inbox-tab]")) {
    button.addEventListener("click", () => {
      const tab = button.dataset.inboxTab || "inputs";
      showInboxTab(tab);
      updateUrl(null, { view: "inboxes", inboxTab: tab });
    });
  }
}

// ---------------------------------------------------------------------------
// Run inspector (AGT-48): redacted run detail/timeline, failure lookup by
// request ID, permitted recovery actions (cancel / reconcile uncertain tool
// effects), redacted exports and a resumable live stream whose entries are
// merged by stable group so reconnects and snapshots never duplicate rows.
// ---------------------------------------------------------------------------

let workflowInspectorStream = null;

function inspectorState() {
  if (!state.inspector) {
    state.inspector = {
      requestId: null,
      timelineId: null,
      timeline: null,
      entriesByGroup: new Map(),
      entries: [],
      exportData: null,
      busy: new Set(),
      connected: false,
    };
  }
  return state.inspector;
}

function stopWorkflowInspectorStream() {
  if (workflowInspectorStream) {
    try {
      workflowInspectorStream.close();
    } catch {
      // ignore close errors
    }
    workflowInspectorStream = null;
  }
  if (state.inspector) state.inspector.connected = false;
}

function resetInspectorView() {
  stopWorkflowInspectorStream();
  for (const id of ["inspectorTimeline", "inspectorEffects", "inspectorFailures", "inspectorActions"]) {
    $(id)?.replaceChildren();
  }
  const summary = $("inspectorSummary");
  if (summary) summary.textContent = "";
  const status = $("inspectorStatus");
  if (status) status.textContent = "";
  const error = $("inspectorError");
  if (error) {
    error.hidden = true;
    error.textContent = "";
  }
  const output = $("inspectorExportOutput");
  if (output) {
    output.hidden = true;
    output.textContent = "";
  }
  const input = $("inspectorRunId");
  if (input) input.value = "";
}

function inspectorErrorMessage(error) {
  return `${error.code ? `${error.code}: ` : ""}${error.message || "Inspector request failed."}${
    error.requestId ? ` Request ID: ${error.requestId}` : ""
  }`;
}

function setInspectorError(message) {
  const node = $("inspectorError");
  if (!node) return;
  if (!message) {
    node.hidden = true;
    node.textContent = "";
    return;
  }
  node.hidden = false;
  node.textContent = message;
}

function mergeInspectorEntries(entries) {
  const insp = inspectorState();
  for (const entry of entries || []) {
    if (!entry || typeof entry !== "object" || !entry.group) continue;
    insp.entriesByGroup.set(entry.group, entry);
  }
  insp.entries = [...insp.entriesByGroup.values()].sort((a, b) => {
    const ta = Date.parse(a.timestamp || "") || 0;
    const tb = Date.parse(b.timestamp || "") || 0;
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  });
}

function mergeInspectorStreamEntry(entry) {
  const insp = inspectorState();
  if (!entry || !entry.group) return;
  const existing = insp.entriesByGroup.get(entry.group);
  if (existing && existing.id === entry.id) return;
  insp.entriesByGroup.set(entry.group, entry);
  insp.entries = [...insp.entriesByGroup.values()].sort((a, b) => {
    const ta = Date.parse(a.timestamp || "") || 0;
    const tb = Date.parse(b.timestamp || "") || 0;
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  });
  if (entry.kind === "effect" && entry.data && insp.timeline) {
    const effects = Array.isArray(insp.timeline.effects) ? insp.timeline.effects : [];
    const index = effects.findIndex(
      (effect) => effect.scope === entry.data.scope && effect.key === entry.data.key,
    );
    if (index >= 0) effects[index] = entry.data;
    else effects.push(entry.data);
    insp.timeline.effects = effects;
    renderInspectorEffects();
  }
  if (entry.kind === "workflow.run" && entry.data && insp.timeline?.kind === "workflow") {
    insp.timeline.workflowRun = entry.data;
    renderInspectorSummary();
  } else if (entry.kind === "run" && entry.data && insp.timeline?.kind !== "workflow") {
    insp.timeline.run = entry.data;
    renderInspectorSummary();
  }
  renderInspectorTimeline();
}

function renderInspectorSummary() {
  const insp = inspectorState();
  const summaryHost = $("inspectorSummary");
  const actionsHost = $("inspectorActions");
  const failuresHost = $("inspectorFailures");
  if (!summaryHost || !actionsHost || !failuresHost) return;
  actionsHost.replaceChildren();
  failuresHost.replaceChildren();
  const timeline = insp.timeline;
  if (!timeline) {
    summaryHost.textContent = "Enter a run or request ID to inspect the redacted timeline.";
    return;
  }
  const info = timeline.kind === "workflow" ? timeline.workflowRun : timeline.run;
  const status = info?.status ?? (timeline.runs?.length ? timeline.runs[timeline.runs.length - 1].status : "—");
  const cost = timeline.cost || {};
  const timing = timeline.timing || {};
  const parts = [
    `${timeline.kind} timeline`,
    `id ${timeline.id}`,
    `status ${status}`,
    `cost $${Number(cost.totalUsd || 0).toFixed(4)}`,
    `${Number(cost.toolCalls || 0)} tool effect(s)`,
    `${Number(cost.tokens?.total || 0)} token(s)`,
    timing.durationMs !== null && timing.durationMs !== undefined ? `duration ${timing.durationMs}ms` : null,
    `${(timeline.sessions || []).length} session(s)`,
    `${(timeline.waits || []).length} wait(s)`,
    `${(timeline.approvals || []).length} approval(s)`,
    `${(timeline.effects || []).length} effect(s)`,
    `${(timeline.failures || []).length} failure(s)`,
    `${Number(timeline.redactions?.hiddenTranscriptEntries || 0)} hidden transcript row(s) omitted`,
    `reconcile ${timeline.permissions?.canReconcile ? "permitted" : "read-only"}`,
  ].filter(Boolean);
  summaryHost.textContent = parts.join(" · ");
  for (const failure of timeline.failures || []) {
    const row = evalEl("div", "inspector-entry failed");
    row.setAttribute("role", "listitem");
    row.dataset.failureCode = String(failure.code || "");
    row.appendChild(
      evalEl(
        "div",
        "inspector-entry-summary",
        `${failure.source || "failure"} · ${failure.code || "FAILED"}: ${failure.message || ""}`,
      ),
    );
    if (failure.effectKey) {
      row.appendChild(evalEl("div", "meta", `effect ${failure.scope || ""}/${failure.effectKey}`));
    }
    failuresHost.appendChild(row);
  }
  if ((timeline.failures || []).length > 0) {
    const captureRow = evalEl("div", "inspector-capture-row");
    captureRow.setAttribute("role", "listitem");
    const capture = document.createElement("button");
    capture.type = "button";
    capture.id = "inspectorCreateRegression";
    capture.className = "btn secondary";
    capture.dataset.testid = "inspector-create-regression";
    capture.textContent = "Create regression test";
    if (canCaptureSource()) {
      capture.title = "Capture a sanitized regression proposal from this failed run";
      capture.addEventListener("click", () => {
        const sourceKind =
          timeline.kind === "workflow"
            ? "workflow_run"
            : timeline.kind === "agent"
              ? "agent_run"
              : timeline.kind === "session"
                ? "session"
                : `agent_run`;
        void openCaptureWizardFromSource({ kind: sourceKind, id: timeline.id });
      });
    } else {
      capture.disabled = true;
      capture.title = "Requires the evaluations:capture grant or an admin role";
      capture.setAttribute("aria-describedby", "inspectorCaptureGateNote");
    }
    captureRow.appendChild(capture);
    if (!canCaptureSource()) {
      const note = evalEl(
        "div",
        "meta",
        "Creating a regression capture requires the evaluations:capture grant or an admin role.",
      );
      note.id = "inspectorCaptureGateNote";
      captureRow.appendChild(note);
    }
    failuresHost.appendChild(captureRow);
  }
  if (timeline.permissions?.canCancel) {
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn secondary";
    cancel.id = "inspectorCancelRun";
    cancel.textContent = timeline.kind === "workflow" ? "Cancel workflow run" : "Cancel run";
    cancel.addEventListener("click", () => void cancelInspectorRun());
    actionsHost.appendChild(cancel);
  }
  if (timeline.permissions?.canReconcile) {
    actionsHost.appendChild(
      evalEl(
        "span",
        "meta",
        `${Number(timeline.permissions.reconcileEffects || 0)} effect(s) can be reconciled with your tools:reconcile grant.`,
      ),
    );
  }
}

function renderInspectorTimeline() {
  const insp = inspectorState();
  const host = $("inspectorTimeline");
  if (!host) return;
  host.replaceChildren();
  if (!insp.timeline) return;
  const entries = insp.entries.slice(-500);
  if (entries.length === 0) {
    host.appendChild(evalEl("p", "meta", "No timeline entries recorded."));
    return;
  }
  for (const entry of entries) {
    const row = document.createElement("div");
    const failed =
      String(entry.kind || "").includes("failure") ||
      String(entry.title || "").toLowerCase().includes("failed") ||
      (entry.kind === "effect" && entry.data && ["unknown", "failed"].includes(String(entry.data.status)));
    row.className = `inspector-entry${failed ? " failed" : ""}`;
    row.setAttribute("role", "listitem");
    row.dataset.entryId = String(entry.id || "");
    row.dataset.entryGroup = String(entry.group || "");
    row.dataset.entryKind = String(entry.kind || "");
    const head = evalEl("div", "inspector-entry-head");
    const time = document.createElement("time");
    time.dateTime = String(entry.timestamp || "");
    time.textContent = entry.timestamp ? new Date(entry.timestamp).toLocaleString() : "—";
    head.append(
      evalEl("span", "inspector-entry-kind", String(entry.kind || "entry")),
      evalEl("strong", "", String(entry.title || "Timeline entry")),
      time,
    );
    row.appendChild(head);
    if (entry.summary) row.appendChild(evalEl("div", "inspector-entry-summary", String(entry.summary)));
    if (entry.data !== undefined) {
      const details = document.createElement("details");
      details.appendChild(evalEl("summary", "", "Details"));
      const pre = document.createElement("pre");
      pre.textContent = JSON.stringify(entry.data, null, 2);
      details.appendChild(pre);
      row.appendChild(details);
    }
    host.appendChild(row);
  }
}

function inspectorJsonBlock(label, value) {
  const details = document.createElement("details");
  details.appendChild(evalEl("summary", "", label));
  const pre = evalEl("pre", "inspector-effect-pre", JSON.stringify(value ?? null, null, 2));
  details.appendChild(pre);
  return details;
}

function renderInspectorEffects() {
  const insp = inspectorState();
  const host = $("inspectorEffects");
  if (!host) return;
  host.replaceChildren();
  if (!insp.timeline) return;
  const effects = Array.isArray(insp.timeline.effects) ? insp.timeline.effects : [];
  if (effects.length === 0) {
    host.appendChild(evalEl("p", "meta", "No tool effects recorded for this run."));
    return;
  }
  for (const effect of effects) {
    const status = String(effect.status || "unknown");
    const card = document.createElement("article");
    card.className = "inbox-card";
    card.dataset.effectScope = String(effect.scope || "");
    card.dataset.effectKey = String(effect.key || "");
    card.dataset.effectStatus = status;
    const head = evalEl("div", "inbox-card-head");
    head.append(
      evalEl("div", "inbox-card-title", `${effect.scope || "tool"} · ${status}`),
      evalEl("span", "inbox-pill", status),
    );
    card.appendChild(head);

    const meta = evalEl("dl", "inbox-meta-grid");
    appendInboxMeta(meta, "Effect key", effect.key);
    appendInboxMeta(meta, "Provider key", effect.providerKey);
    appendInboxMeta(meta, "Contract", effect.contract);
    appendInboxMeta(meta, "Attempts", effect.attempts);
    appendInboxMeta(meta, "Reconciliation", effect.reconciliationState);
    appendInboxMeta(meta, "Resolved by", effect.resolvedBy ? `${effect.resolvedBy}${effect.resolvedAt ? ` at ${effect.resolvedAt}` : ""}` : null);
    appendInboxMeta(meta, "Resolution note", effect.resolutionNote);
    card.appendChild(meta);

    if (effect.receipt !== null && effect.receipt !== undefined && typeof effect.receipt === "object" && Object.keys(effect.receipt).length > 0) {
      card.appendChild(inspectorJsonBlock("Provider receipt", effect.receipt));
    }
    if (effect.output !== null && effect.output !== undefined && typeof effect.output === "object" && Object.keys(effect.output).length > 0) {
      card.appendChild(inspectorJsonBlock("Stored output", effect.output));
    }
    if (effect.input !== null && effect.input !== undefined && typeof effect.input === "object" && Object.keys(effect.input).length > 0) {
      card.appendChild(inspectorJsonBlock("Input", effect.input));
    }
    if (effect.error) card.appendChild(inspectorJsonBlock("Failure", effect.error));

    const recovery = effect.recovery || {};
    if (recovery.note) {
      card.appendChild(evalEl("p", "meta", String(recovery.note)));
    }
    if (recovery.reconcile) {
      const recoveryWrap = evalEl("div", "inspector-recovery");
      const busyKey = `${effect.scope}\u0000${effect.key}`;
      let outputArea = null;
      if (status === "unknown") {
        const label = document.createElement("label");
        label.className = "field";
        const span = document.createElement("span");
        span.textContent = "Provider receipt JSON (confirm completed)";
        outputArea = document.createElement("textarea");
        outputArea.rows = 3;
        outputArea.className = "code";
        outputArea.spellcheck = false;
        outputArea.dataset.effectOutput = "";
        outputArea.value = JSON.stringify(effect.receipt ?? effect.output ?? {}, null, 2);
        label.append(span, outputArea);
        recoveryWrap.appendChild(label);
      }
      const actions = evalEl("div", "inbox-actions");
      if (recovery.confirmCompleted) {
        const confirm = document.createElement("button");
        confirm.type = "button";
        confirm.className = "btn primary";
        confirm.dataset.effectResolve = "completed";
        confirm.textContent = "Confirm completed with receipt";
        confirm.addEventListener("click", () =>
          void resolveInspectorEffect(effect, "completed", outputArea, card),
        );
        actions.appendChild(confirm);
      }
      if (recovery.markFailed) {
        const markFailed = document.createElement("button");
        markFailed.type = "button";
        markFailed.className = "btn secondary";
        markFailed.dataset.effectResolve = "failed";
        markFailed.textContent = "Mark failed (allows retry)";
        markFailed.addEventListener("click", () =>
          void resolveInspectorEffect(effect, "failed", outputArea, card),
        );
        actions.appendChild(markFailed);
      }
      if (recovery.retry) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "btn secondary";
        retry.dataset.effectResolve = "retry";
        retry.textContent = "Approve reconciliation retry";
        retry.addEventListener("click", () =>
          void resolveInspectorEffect(effect, "retry", outputArea, card),
        );
        actions.appendChild(retry);
      }
      if (insp.busy.has(busyKey)) {
        for (const node of recoveryWrap.querySelectorAll("button, textarea")) node.disabled = true;
      }
      recoveryWrap.appendChild(actions);
      card.appendChild(recoveryWrap);
    } else if (["unknown", "failed"].includes(status)) {
      card.appendChild(
        evalEl("p", "meta", "Recovery requires an admin or tools:reconcile grant; no recovery action is offered."),
      );
    }
    host.appendChild(card);
  }
}

function renderWorkflowInspector() {
  const insp = inspectorState();
  renderInspectorSummary();
  if (!insp.timeline) {
    const timelineHost = $("inspectorTimeline");
    if (timelineHost) timelineHost.replaceChildren();
    renderInspectorEffects();
    return;
  }
  renderInspectorTimeline();
  renderInspectorEffects();
}

async function refreshInspectorTimeline() {
  const insp = inspectorState();
  if (!insp.timelineId) return;
  try {
    const payload = await api("GET", `/v1/run-timelines/${encodeURIComponent(insp.timelineId)}`);
    insp.timeline = payload.timeline;
    insp.entriesByGroup = new Map((payload.timeline.entries || []).map((entry) => [entry.group, entry]));
    insp.entries = [];
    mergeInspectorEntries(payload.timeline.entries || []);
    setInspectorError("");
    renderWorkflowInspector();
  } catch (error) {
    setInspectorError(inspectorErrorMessage(error));
  }
}

function startWorkflowInspectorStream(timelineId) {
  stopWorkflowInspectorStream();
  if (typeof window.EventSource !== "function") return;
  const insp = inspectorState();
  const params = new URLSearchParams();
  if (insp.entries.length > 0) {
    params.set("after", String(insp.entries[insp.entries.length - 1].id));
  }
  if (state.scope?.projectId) params.set("projectId", state.scope.projectId);
  if (state.scope?.environmentId) params.set("environmentId", state.scope.environmentId);
  const query = params.toString();
  const source = new window.EventSource(
    `/ui/run-timelines/${encodeURIComponent(timelineId)}/stream${query ? `?${query}` : ""}`,
  );
  workflowInspectorStream = source;
  insp.connected = true;
  source.addEventListener("timeline", (message) => {
    try {
      mergeInspectorStreamEntry(JSON.parse(message.data));
    } catch {
      // ignore malformed timeline frames
    }
  });
  source.addEventListener("error", () => {
    if (state.inspector === insp) insp.connected = false;
  });
  source.addEventListener("open", () => {
    if (state.inspector === insp) insp.connected = true;
  });
}

async function inspectRunTimeline(rawRequestId) {
  const term = String(rawRequestId ?? $("inspectorRunId")?.value ?? "").trim();
  if (!term) {
    $("inspectorStatus").textContent = "Enter a run or request ID to inspect.";
    $("inspectorRunId")?.focus();
    return;
  }
  stopWorkflowInspectorStream();
  const insp = inspectorState();
  setInspectorError("");
  $("inspectorStatus").textContent = "Locating run timeline…";
  const exportOutput = $("inspectorExportOutput");
  if (exportOutput) {
    exportOutput.hidden = true;
    exportOutput.textContent = "";
  }
  try {
    const lookup = await api(
      "GET",
      `/v1/run-timelines/lookup?requestId=${encodeURIComponent(term)}`,
    );
    if (!Array.isArray(lookup.matches) || lookup.matches.length === 0) {
      insp.timeline = null;
      insp.timelineId = null;
      insp.requestId = null;
      insp.entriesByGroup = new Map();
      insp.entries = [];
      renderWorkflowInspector();
      $("inspectorStatus").textContent =
        "No run or stalled effect found for this request ID in the active scope.";
      return;
    }
    const match = lookup.matches[0];
    const timelineId = String(match.timelineId);
    const payload = await api("GET", `/v1/run-timelines/${encodeURIComponent(timelineId)}`);
    insp.requestId = term;
    insp.timelineId = timelineId;
    insp.timeline = payload.timeline;
    insp.entriesByGroup = new Map(
      (payload.timeline.entries || []).map((entry) => [entry.group, entry]),
    );
    insp.entries = [];
    mergeInspectorEntries(payload.timeline.entries || []);
    if ($("inspectorRunId")) $("inspectorRunId").value = term;
    renderWorkflowInspector();
    const matchNote =
      match.type === "tool_effect"
        ? ` via effect ${match.effect?.scope || ""}/${match.effect?.key || ""} (${match.effect?.status || "unknown"})`
        : "";
    $("inspectorStatus").textContent =
      `Loaded ${payload.timeline.kind} timeline ${timelineId}${matchNote} · ${insp.entries.length} timeline entr${insp.entries.length === 1 ? "y" : "ies"} · ${(payload.timeline.effects || []).length} effect(s).`;
    startWorkflowInspectorStream(timelineId);
    updateUrl(null, {
      view: "workflows",
      workflowId: wfState().selectedId,
      workflowTab: "inspector",
      runId: timelineId,
    });
  } catch (error) {
    setInspectorError(inspectorErrorMessage(error));
    $("inspectorStatus").textContent = "Run timeline lookup failed.";
  }
}

async function resolveInspectorEffect(effect, resolution, outputArea, card) {
  const insp = inspectorState();
  const busyKey = `${effect.scope}\u0000${effect.key}`;
  if (insp.busy.has(busyKey)) return;
  setInspectorError("");
  let output;
  if (resolution === "completed") {
    const raw = outputArea?.value ?? "{}";
    try {
      output = JSON.parse(raw);
    } catch {
      setInspectorError("Provider receipt must be valid JSON.");
      return;
    }
    if (!output || typeof output !== "object" || Array.isArray(output)) {
      setInspectorError("Provider receipt must be a JSON object.");
      return;
    }
  }
  insp.busy.add(busyKey);
  for (const node of card.querySelectorAll("button, textarea, input")) node.disabled = true;
  const active = card.querySelector(`[data-effect-resolve="${resolution}"]`);
  const originalText = active?.textContent;
  if (active) active.textContent = resolution === "completed" ? "Confirming…" : "Recording…";
  try {
    await api(
      "POST",
      `/v1/tool-effects/${encodeURIComponent(effect.scope)}/${encodeURIComponent(effect.key)}/resolve`,
      {
        resolution,
        ...(resolution === "completed" ? { output } : {}),
        note: "Resolved in the run inspector",
      },
    );
    insp.busy.delete(busyKey);
    $("inspectorStatus").textContent =
      `Effect ${effect.scope}/${effect.key} resolved as ${resolution}. Reloading redacted timeline…`;
    await refreshInspectorTimeline();
  } catch (error) {
    insp.busy.delete(busyKey);
    for (const node of card.querySelectorAll("button, textarea, input")) node.disabled = false;
    if (active && originalText) active.textContent = originalText;
    setInspectorError(inspectorErrorMessage(error));
  }
}

async function cancelInspectorRun() {
  const insp = inspectorState();
  if (!insp.timeline) return;
  try {
    const path =
      insp.timeline.kind === "workflow"
        ? `/v1/workflow-runs/${encodeURIComponent(insp.timelineId)}/cancel`
        : `/v1/runs/${encodeURIComponent(insp.timelineId)}/cancel`;
    await api("POST", path, { reason: "Cancelled from run inspector" });
    $("inspectorStatus").textContent = "Cancellation recorded; refreshing timeline…";
    await refreshInspectorTimeline();
  } catch (error) {
    setInspectorError(inspectorErrorMessage(error));
  }
}

async function exportInspectorTimeline() {
  const insp = inspectorState();
  if (!insp.timelineId) {
    $("inspectorStatus").textContent = "Inspect a run first before exporting.";
    return;
  }
  setInspectorError("");
  try {
    const payload = await api(
      "GET",
      `/v1/run-timelines/${encodeURIComponent(insp.timelineId)}/export`,
    );
    insp.exportData = payload.export;
    const output = $("inspectorExportOutput");
    output.textContent = JSON.stringify(payload.export, null, 2);
    output.hidden = false;
    $("inspectorStatus").textContent =
      "Redacted export generated; hidden tool output and hidden transcript rows are omitted.";
  } catch (error) {
    setInspectorError(inspectorErrorMessage(error));
  }
}

function bindInspectorConsoleEvents() {
  $("inspectorLookup")?.addEventListener("click", () => void inspectRunTimeline());
  $("inspectorRefresh")?.addEventListener("click", () => {
    const insp = inspectorState();
    if (insp.timelineId) void refreshInspectorTimeline();
  });
  $("inspectorExport")?.addEventListener("click", () => void exportInspectorTimeline());
  $("inspectorRunId")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void inspectRunTimeline();
    }
  });
}

// ---------------------------------------------------------------------------
// Developers UI (AGT-60): webhook endpoint registration, signing key
// rotation (secret revealed once), test delivery, filtered event metadata,
// retry-budget visibility, delivery attempts, controlled dispatch and
// audited replay. Replay resends stored events only; it never invokes the
// underlying business tool.
// ---------------------------------------------------------------------------

function developerState() {
  if (!state.developers) {
    state.developers = {
      endpoints: [],
      eventTypes: [],
      deliveries: [],
      busy: new Set(),
      secretVisible: false,
    };
  }
  return state.developers;
}

function clearDeveloperSecret() {
  const panel = $("whSecretPanel");
  if (panel) panel.hidden = true;
  for (const id of ["whNewSecret", "whNewKeyId"]) {
    const node = $(id);
    if (node) node.textContent = "";
  }
  if (state.developers) state.developers.secretVisible = false;
}

function resetDevelopersView() {
  for (const id of ["whEndpointList", "whDeliveryList"]) $(id)?.replaceChildren();
  const status = $("devStatus");
  if (status) status.textContent = "";
  const error = $("developersError");
  if (error) {
    error.hidden = true;
    error.textContent = "";
  }
  clearDeveloperSecret();
}

function showDeveloperSecret(secret, keyId) {
  const stateRef = developerState();
  stateRef.secretVisible = true;
  $("whSecretPanel").hidden = false;
  $("whNewKeyId").textContent = String(keyId || "");
  $("whNewSecret").textContent = String(secret || "");
  $("whNewSecret").dataset.signingSecret = "true";
}

function setDeveloperError(message) {
  const node = $("developersError");
  if (!node) return;
  if (!message) {
    node.hidden = true;
    node.textContent = "";
    return;
  }
  node.hidden = false;
  node.textContent = message;
}

function developerErrorText(error) {
  return `${error.code ? `${error.code}: ` : ""}${error.message || "Developer request failed."}${
    error.requestId ? ` Request ID: ${error.requestId}` : ""
  }`;
}

function operationsMetricCard(label, value) {
  const card = document.createElement("div");
  card.className = "metric";
  const valueNode = document.createElement("span");
  valueNode.className = "metric-value";
  valueNode.textContent = value === null || value === undefined ? "n/a" : String(value);
  const labelNode = document.createElement("span");
  labelNode.className = "metric-label";
  labelNode.textContent = label;
  card.append(valueNode, labelNode);
  return card;
}

function operationsListRow(text) {
  const row = document.createElement("div");
  row.className = "eval-revision-item";
  const span = document.createElement("span");
  span.className = "meta";
  span.textContent = text;
  row.appendChild(span);
  return row;
}

function operationsFilteredHref(operation, incidentType, timelineId = null) {
  const url = new URL(location.href);
  url.searchParams.delete("session");
  url.searchParams.delete("agent");
  if (timelineId) {
    url.searchParams.set("view", "workflows");
    url.searchParams.set("workflowTab", "inspector");
    url.searchParams.set("runId", timelineId);
    return url.pathname + url.search;
  }
  url.searchParams.set("view", "operations");
  if (operation) url.searchParams.set("opsOperation", operation);
  else url.searchParams.delete("opsOperation");
  if (incidentType) url.searchParams.set("opsType", incidentType);
  else url.searchParams.delete("opsType");
  url.searchParams.delete("opsQ");
  return url.pathname + url.search;
}

function renderOperations() {
  const ops = state.operations;
  const health = ops.health;
  const scope = state.scope;
  $("operationsScopeSummary").textContent =
    scope.project && scope.environment
      ? `${scope.project.name} / ${scope.environment.name}${scope.environment.isProduction ? " · Production" : ""}`
      : "No environment selected";
  const errorBox = $("operationsError");
  if (ops.error) {
    errorBox.hidden = false;
    errorBox.textContent = `${ops.error.message || "Operations unavailable."}${ops.error.requestId ? ` Request ID: ${ops.error.requestId}` : ""}`;
  } else {
    errorBox.hidden = true;
    errorBox.textContent = "";
  }
  const metrics = $("operationsMetrics");
  metrics.replaceChildren();
  if (health) {
    $("operationsSummary").textContent = `Scoped to ${health.scope?.projectId ?? "default"} / ${health.scope?.environmentId ?? "default"} · window ${health.windowSeconds}s · generated ${health.generatedAt}`;
    const budget = health.budget || {};
    const budgetLabel = budget.limitUsd === null || budget.limitUsd === undefined
      ? `$${Number(budget.spendUsd || 0).toFixed(2)} (no limit)`
      : `$${Number(budget.spendUsd || 0).toFixed(2)} / $${Number(budget.limitUsd).toFixed(2)}${budget.exhausted ? " (exhausted)" : ""}`;
    const cards = [
      ["Queue pending", health.queues?.outbox?.pending ?? 0],
      ["Oldest queued (s)", health.queues?.outbox?.oldestPendingSeconds ?? 0],
      ["Dead jobs", health.queues?.outbox?.dead ?? 0],
      ["Expired leases", health.leases?.expired ?? 0],
      ["Pending approvals", health.approvals?.pending ?? 0],
      ["Human wait pending", health.humanWait?.pending ?? 0],
      ["Human wait oldest (s)", health.humanWait?.oldestSeconds ?? 0],
      ["Unresolved effects", health.toolEffects?.unresolved ?? 0],
      ["Provider p95 (ms)", health.providerLatency?.p95Ms ?? 0],
      ["Live workers", health.workers?.liveWorkers ?? 0],
      ["Stale workers", health.workers?.staleWorkers ?? 0],
      ["Worker saturation", Number(health.workers?.saturation ?? 0).toFixed(2)],
      ["Budget", budgetLabel],
      ["Cancellations 24h", `${health.cancellations?.count24h ?? 0} (${Number(health.cancellations?.rate24h ?? 0).toFixed(2)})`],
      ["Evaluation queued", health.evaluations?.queuedRuns ?? 0],
      ["Workflow waiting", health.queues?.workflowRuns?.waiting ?? 0],
    ];
    for (const [label, value] of cards) metrics.appendChild(operationsMetricCard(label, value));
  }
  const waitBox = $("operationsHumanWait");
  waitBox.textContent = health
    ? `Pending ${health.humanWait?.pending ?? 0} · oldest ${health.humanWait?.oldestSeconds ?? 0}s · by kind ${JSON.stringify(health.humanWait?.byKind ?? {})}`
    : "No health data.";
  const workers = $("operationsWorkers");
  workers.replaceChildren();
  for (const group of health?.workers?.groups || []) {
    workers.appendChild(operationsListRow(
      `${group.kind} · ${group.mode} · live ${group.liveWorkers}/${group.workers} · active ${group.active}/${group.capacity} · stale ${group.staleWorkers} · saturation ${Number(group.saturation ?? 0).toFixed(2)}`,
    ));
  }
  if (workers.childElementCount === 0) workers.appendChild(operationsListRow("No worker heartbeats received yet."));
  const latency = $("operationsLatency");
  latency.replaceChildren();
  for (const [resultClass, entry] of Object.entries(health?.providerLatency?.byResultClass || {})) {
    latency.appendChild(operationsListRow(
      `${resultClass} · samples ${entry.samples} · avg ${Number(entry.avgMs ?? 0).toFixed(1)}ms · p95 ${Number(entry.p95Ms ?? 0).toFixed(1)}ms`,
    ));
  }
  if (latency.childElementCount === 0) latency.appendChild(operationsListRow("No provider latency samples in this window."));
  const incidentList = $("operationsIncidents");
  incidentList.replaceChildren();
  for (const incident of ops.incidents || []) {
    const row = document.createElement("div");
    row.className = "eval-revision-item";
    row.dataset.incidentType = incident.type;
    const text = document.createElement("span");
    text.className = "meta";
    const correlation = incident.correlation || {};
    const correlationText = Object.entries(correlation)
      .filter(([, value]) => value)
      .map(([key, value]) => `${key}=${value}`)
      .join(" · ");
    text.textContent = `${incident.type} · ${incident.operation}/${incident.mode} · ${incident.status} · ${Number(incident.ageSeconds ?? 0).toFixed(1)}s · ${incident.resource?.kind}:${incident.resource?.id}${correlationText ? ` · ${correlationText}` : ""}`;
    const links = document.createElement("span");
    const filtered = document.createElement("a");
    filtered.href = operationsFilteredHref(incident.operation, incident.type);
    filtered.textContent = "Filtered operations view";
    filtered.dataset.operationFilter = incident.operation;
    filtered.dataset.typeFilter = incident.type;
    links.appendChild(filtered);
    if (incident.links?.timelineId) {
      links.append(" · ");
      const timeline = document.createElement("a");
      timeline.href = operationsFilteredHref(null, null, incident.links.timelineId);
      timeline.textContent = "Timeline";
      links.appendChild(timeline);
    }
    row.append(text, links);
    incidentList.appendChild(row);
  }
  if (incidentList.childElementCount === 0) incidentList.appendChild(operationsListRow("No active incidents in this scope."));
  const lookupBox = $("operationsLookupResults");
  lookupBox.replaceChildren();
  if (ops.lookup) {
    if (!ops.lookup.matches?.length) {
      lookupBox.appendChild(operationsListRow(`No correlation matches for ${ops.lookup.query || "(empty query)"}.`));
    }
    for (const match of ops.lookup.matches || []) {
      const row = document.createElement("div");
      row.className = "eval-revision-item";
      const text = document.createElement("span");
      text.className = "meta";
      const correlation = match.correlation || {};
      text.textContent = `${match.type} · ${match.resource?.kind}:${match.id} · ${match.operation}/${match.mode}${match.status ? ` · ${match.status}` : ""} · ${Object.entries(correlation).filter(([, value]) => value).map(([key, value]) => `${key}=${value}`).join(" · ")}`;
      const link = document.createElement("a");
      link.href = operationsFilteredHref(match.operation, null, match.timelineId);
      link.textContent = match.timelineId ? "Open timeline" : "Open operations filter";
      row.append(text, link);
      lookupBox.appendChild(row);
    }
  }
}

async function loadOperationsLookup(query) {
  if (!query?.trim()) {
    state.operations.lookup = null;
    renderOperations();
    return;
  }
  state.operations.lookup = await api("GET", `/v1/operations/incidents/lookup?q=${encodeURIComponent(query.trim())}`);
  renderOperations();
}

async function showOperationsView({ updateLocation = true, operation = null, incidentType = null, query = null } = {}) {
  state.view = "operations";
  stopEvaluationStream();
  stopWorkflowInspectorStream();
  for (const id of ["homeView", "applicationsView", "evaluationsView", "workflowsView", "inboxesView", "developerView", "agentHome", "chatScroll", "composerWrap", "inlineApprovals"]) {
    const node = $(id);
    if (node) node.hidden = true;
  }
  $("operationsView").hidden = false;
  for (const id of ["openHome", "openApplications", "openEvaluations", "openWorkflows", "openInboxes", "openOperations", "openDevelopers"]) {
    $(id)?.removeAttribute("aria-current");
  }
  $("openOperations")?.setAttribute("aria-current", "page");
  if (operation !== null) $("operationsOperationFilter").value = operation;
  if (incidentType !== null) $("operationsTypeFilter").value = incidentType;
  if (query !== null) {
    $("operationsLookupQuery").value = query;
    state.operations.lookupQuery = query;
  }
  if (updateLocation) {
    updateUrl(null, {
      view: "operations",
      operation: $("operationsOperationFilter").value.trim(),
      incidentType: $("operationsTypeFilter").value.trim(),
      query: state.operations.lookupQuery,
    });
  }
  renderHeaderTitle();
  const filters = new URLSearchParams();
  const op = $("operationsOperationFilter").value.trim();
  const type = $("operationsTypeFilter").value.trim();
  if (op) filters.set("operation", op);
  if (type) filters.set("incidentType", type);
  const epoch = state.scopeEpoch;
  try {
    const incidentPath = filters.toString()
      ? "/v1/operations/incidents?" + filters.toString()
      : "/v1/operations/incidents";
    const [healthPayload, incidentsPayload] = await Promise.all([
      api("GET", "/v1/operations/health"),
      api("GET", incidentPath),
    ]);
    if (epoch !== state.scopeEpoch) return;
    state.operations.health = healthPayload.health;
    state.operations.incidents = incidentsPayload.incidents || [];
    state.operations.error = null;
    if (state.operations.lookupQuery) await loadOperationsLookup(state.operations.lookupQuery);
    renderOperations();
  } catch (error) {
    if (epoch !== state.scopeEpoch) return;
    state.operations.error = { message: error.message, requestId: error.requestId };
    renderOperations();
  }
}

function showDevelopersView({ updateLocation = true } = {}) {
  state.view = "developers";
  stopEvaluationStream();
  stopWorkflowInspectorStream();
  for (const id of [
    "homeView",
    "applicationsView",
    "evaluationsView",
    "workflowsView",
    "inboxesView",
    "operationsView",
    "agentHome",
    "chatScroll",
    "composerWrap",
    "inlineApprovals",
  ]) {
    const node = $(id);
    if (node) node.hidden = true;
  }
  $("developerView").hidden = false;
  for (const id of ["openHome", "openApplications", "openEvaluations", "openWorkflows", "openInboxes", "openOperations", "openDevelopers"]) {
    $(id)?.removeAttribute("aria-current");
  }
  $("openDevelopers")?.setAttribute("aria-current", "page");
  renderHeaderTitle();
  if (updateLocation) updateUrl(null, { view: "developers" });
  return loadDevelopers();
}

async function loadDevelopers() {
  const epoch = state.scopeEpoch;
  const dev = developerState();
  try {
    const [endpointsPayload, deliveriesPayload] = await Promise.all([
      api("GET", "/v1/webhook-endpoints"),
      api("GET", "/v1/webhook-deliveries?limit=50"),
    ]);
    if (epoch !== state.scopeEpoch) return;
    dev.endpoints = endpointsPayload.endpoints || [];
    dev.eventTypes = endpointsPayload.eventTypes || [];
    dev.deliveries = deliveriesPayload.deliveries || [];
    setDeveloperError("");
    renderDevelopers();
  } catch (error) {
    if (epoch !== state.scopeEpoch) return;
    setDeveloperError(developerErrorText(error));
  }
}

function renderDevelopers() {
  const dev = developerState();
  const eventHint = $("whEventFilters");
  if (eventHint && !eventHint.value && dev.eventTypes.length > 0) {
    eventHint.placeholder = dev.eventTypes.filter((type) => type !== "webhook.test").join(", ");
  }
  renderWebhookEndpoints();
  renderWebhookDeliveries();
}

function renderWebhookEndpoints() {
  const dev = developerState();
  const host = $("whEndpointList");
  if (!host) return;
  host.replaceChildren();
  if (dev.endpoints.length === 0) {
    host.appendChild(evalEl("p", "inbox-empty", "No webhook endpoints registered in this scope."));
    return;
  }
  for (const endpoint of dev.endpoints) {
    const card = document.createElement("article");
    card.className = "inbox-card";
    card.dataset.webhookEndpointId = String(endpoint.id);
    card.dataset.webhookStatus = String(endpoint.status);
    const head = evalEl("div", "inbox-card-head");
    head.append(
      evalEl("div", "inbox-card-title", String(endpoint.name)),
      evalEl("span", "inbox-pill", String(endpoint.status)),
    );
    card.appendChild(head);
    const meta = evalEl("dl", "inbox-meta-grid");
    appendInboxMeta(meta, "URL", endpoint.url);
    appendInboxMeta(meta, "Event filters", (endpoint.eventFilters || []).join(", ") || "none (no events)");
    appendInboxMeta(
      meta,
      "Retry budget",
      `${endpoint.maxAttempts} attempt(s) · timeout ${endpoint.timeoutMs}ms · backoff ${endpoint.retryBackoffMs}ms`,
    );
    appendInboxMeta(meta, "Active signing key", endpoint.activeKeyId);
    appendInboxMeta(
      meta,
      "Previous key",
      endpoint.previousKeyId ? `${endpoint.previousKeyId} (grace until ${endpoint.previousKeyExpiresAt})` : "none",
    );
    appendInboxMeta(meta, "Last test", endpoint.lastTestedAt || "never");
    if (endpoint.description) appendInboxMeta(meta, "Description", endpoint.description);
    card.appendChild(meta);

    const actions = evalEl("div", "inbox-actions");
    const test = document.createElement("button");
    test.type = "button";
    test.className = "btn secondary";
    test.dataset.whAction = "test";
    test.textContent = "Send test delivery";
    test.addEventListener("click", () => void webhookEndpointAction(endpoint.id, "test", card));
    actions.appendChild(test);

    const rotate = document.createElement("button");
    rotate.type = "button";
    rotate.className = "btn secondary";
    rotate.dataset.whAction = "rotate";
    rotate.textContent = "Rotate signing key";
    rotate.addEventListener("click", () => void webhookEndpointAction(endpoint.id, "rotate", card));
    actions.appendChild(rotate);

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "btn secondary";
    toggle.dataset.whAction = endpoint.status === "active" ? "deactivate" : "activate";
    toggle.textContent = endpoint.status === "active" ? "Deactivate" : "Activate";
    toggle.addEventListener("click", () =>
      void webhookEndpointAction(endpoint.id, endpoint.status === "active" ? "deactivate" : "activate", card),
    );
    actions.appendChild(toggle);
    card.appendChild(actions);
    host.appendChild(card);
  }
}

async function webhookEndpointAction(endpointId, action, card) {
  const dev = developerState();
  if (dev.busy.has(endpointId)) return;
  dev.busy.add(endpointId);
  setDeveloperError("");
  const controls = [...card.querySelectorAll("button")];
  for (const node of controls) node.disabled = true;
  try {
    if (action === "test") {
      const dispatchNow = $("whDispatchNow")?.value.trim();
      const payload = await api(
        "POST",
        `/v1/webhook-endpoints/${encodeURIComponent(endpointId)}/test`,
        dispatchNow ? { now: dispatchNow } : {},
      );
      const delivery = payload.delivery;
      $("devStatus").textContent =
        `Test delivery ${delivery.status}: event ${payload.event.id} · attempts ${delivery.attempts}/${delivery.maxAttempts}` +
        `${delivery.nextAttemptAt && delivery.status === "retrying" ? ` · next attempt ${delivery.nextAttemptAt}` : ""}` +
        `${delivery.lastError ? ` · ${delivery.lastError}` : ""}`;
    } else if (action === "rotate") {
      const payload = await api(
        "POST",
        `/v1/webhook-endpoints/${encodeURIComponent(endpointId)}/rotate-key`,
        {},
      );
      showDeveloperSecret(payload.signingSecret, payload.signingKeyId);
      $("devStatus").textContent =
        `Rotated signing key to ${payload.signingKeyId}. Copy the new secret now; the previous key remains only for grace metadata.`;
    } else if (action === "deactivate") {
      await api("POST", `/v1/webhook-endpoints/${encodeURIComponent(endpointId)}/deactivate`, {});
      clearDeveloperSecret();
      $("devStatus").textContent = "Endpoint deactivated; pending and retrying deliveries were cancelled.";
    } else {
      await api("POST", `/v1/webhook-endpoints/${encodeURIComponent(endpointId)}/activate`, {});
      $("devStatus").textContent = "Endpoint activated; new matching events will be delivered.";
    }
    await loadDevelopers();
  } catch (error) {
    setDeveloperError(developerErrorText(error));
    for (const node of controls) node.disabled = false;
  } finally {
    dev.busy.delete(endpointId);
  }
}

function parseNumberOrUndefined(value) {
  if (value === undefined || value === null || String(value).trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

async function createWebhookEndpointFromUi() {
  setDeveloperError("");
  const name = $("whName").value.trim();
  const url = $("whUrl").value.trim();
  const allowedHosts = $("whAllowedHosts")
    .value.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const eventFilters = $("whEventFilters")
    .value.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!name || !url) {
    setDeveloperError("Endpoint name and URL are required.");
    return;
  }
  try {
    const payload = await api("POST", "/v1/webhook-endpoints", {
      name,
      url,
      ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
      eventFilters,
      maxAttempts: parseNumberOrUndefined($("whMaxAttempts").value),
      timeoutMs: parseNumberOrUndefined($("whTimeoutMs").value),
      retryBackoffMs: parseNumberOrUndefined($("whRetryBackoffMs").value),
      ...(($("whDescription")?.value || "").trim()
        ? { description: $("whDescription").value.trim() }
        : {}),
    });
    showDeveloperSecret(payload.signingSecret, payload.signingKeyId);
    $("devStatus").textContent = `Webhook endpoint registered: ${payload.endpoint.name} · signing key ${payload.signingKeyId}.`;
    await loadDevelopers();
  } catch (error) {
    setDeveloperError(developerErrorText(error));
  }
}

async function dispatchWebhooksFromUi() {
  setDeveloperError("");
  const now = $("whDispatchNow")?.value.trim();
  try {
    const payload = await api(
      "POST",
      "/v1/webhook-deliveries/dispatch",
      now ? { now } : {},
    );
    $("devStatus").textContent = `Dispatched ${payload.processed?.length || 0} due delivery attempt(s) at ${payload.now}.`;
    await loadDevelopers();
  } catch (error) {
    setDeveloperError(developerErrorText(error));
  }
}

function renderWebhookDeliveries() {
  const dev = developerState();
  const host = $("whDeliveryList");
  if (!host) return;
  host.replaceChildren();
  if (dev.deliveries.length === 0) {
    host.appendChild(evalEl("p", "inbox-empty", "No webhook deliveries yet."));
    return;
  }
  for (const delivery of dev.deliveries) {
    const card = document.createElement("article");
    card.className = "inbox-card wh-delivery";
    card.dataset.webhookDeliveryId = String(delivery.id);
    card.dataset.eventId = String(delivery.eventId || "");
    card.dataset.deliveryStatus = String(delivery.status || "");
    const head = evalEl("div", "inbox-card-head");
    head.append(
      evalEl("div", "inbox-card-title", `${delivery.eventType || "event"} · ${delivery.endpointName || delivery.endpointId}`),
      evalEl("span", "inbox-pill", String(delivery.status || "")),
    );
    card.appendChild(head);

    const meta = evalEl("dl", "inbox-meta-grid");
    appendInboxMeta(meta, "Event ID", delivery.eventId);
    appendInboxMeta(meta, "Attempts", `${delivery.attempts}/${delivery.maxAttempts} · replays ${delivery.replayCount}`);
    appendInboxMeta(meta, "Last attempt", delivery.lastAttemptAt || "never");
    appendInboxMeta(
      meta,
      "Last result",
      `${delivery.lastStatusCode !== null && delivery.lastStatusCode !== undefined ? `HTTP ${delivery.lastStatusCode}` : "no response"}${
        delivery.lastError ? ` · ${delivery.lastError}` : ""
      }`,
    );
    appendInboxMeta(meta, "Next attempt", delivery.nextAttemptAt);
    appendInboxMeta(meta, "Delivered", delivery.deliveredAt || "—");
    card.appendChild(meta);

    if (Array.isArray(delivery.attemptLog) && delivery.attemptLog.length > 0) {
      const log = evalEl("div", "wh-delivery-attempts");
      for (const attempt of delivery.attemptLog) {
        log.appendChild(
          evalEl(
            "span",
            "",
            `round ${attempt.replayRound} attempt ${attempt.attempt}: ${
              attempt.statusCode ? `HTTP ${attempt.statusCode}` : "no acknowledgement"
            }${attempt.error ? ` · ${attempt.error}` : ""}${attempt.signatureKeyId ? ` · key ${attempt.signatureKeyId}` : ""}`,
          ),
        );
      }
      card.appendChild(log);
    }

    const actions = evalEl("div", "inbox-actions");
    const replay = document.createElement("button");
    replay.type = "button";
    replay.className = "btn secondary";
    replay.dataset.whReplay = delivery.id;
    replay.textContent = "Replay notification";
    replay.disabled = delivery.status === "delivering";
    replay.addEventListener("click", () => void replayWebhookDeliveryFromUi(delivery, replay));
    actions.appendChild(replay);
    card.appendChild(actions);
    host.appendChild(card);
  }
}

async function replayWebhookDeliveryFromUi(delivery, button) {
  const dev = developerState();
  const busyKey = `replay:${delivery.id}`;
  if (dev.busy.has(busyKey)) return;
  dev.busy.add(busyKey);
  setDeveloperError("");
  button.disabled = true;
  const original = button.textContent;
  button.textContent = "Replaying…";
  try {
    const now = $("whDispatchNow")?.value.trim();
    const payload = await api(
      "POST",
      `/v1/webhook-deliveries/${encodeURIComponent(delivery.id)}/replay`,
      now ? { now } : {},
    );
    $("devStatus").textContent =
      `Replayed event ${payload.delivery.eventId}: ${payload.delivery.status} · attempts ${payload.delivery.attempts}/${payload.delivery.maxAttempts} · replay ${payload.delivery.replayCount}. This resent the stored notification only.`;
    await loadDevelopers();
  } catch (error) {
    setDeveloperError(developerErrorText(error));
    button.disabled = false;
    button.textContent = original;
  } finally {
    dev.busy.delete(busyKey);
  }
}

function bindDeveloperConsoleEvents() {
  $("openDevelopers")?.addEventListener("click", () => void showDevelopersView());
  $("developersRefresh")?.addEventListener("click", () => void loadDevelopers());
  $("whCreate")?.addEventListener("click", () => void createWebhookEndpointFromUi());
  $("whSecretDismiss")?.addEventListener("click", () => clearDeveloperSecret());
  $("whDispatch")?.addEventListener("click", () => void dispatchWebhooksFromUi());
}

function bindEvaluationEvents() {
  $("openEvaluations")?.addEventListener("click", () => void showEvaluationsView());
  $("evaluationsRefresh")?.addEventListener("click", () => {
    void loadEvaluations();
    if (activeEvaluationTab() === "governance") void loadGovernanceConsole().catch((error) => setGovError("evalGatePolicyError", govErrorText(error)));
  });
  for (const button of document.querySelectorAll("[data-eval-tab]")) {
    button.addEventListener("click", () => showEvaluationsTab(button.dataset.evalTab));
  }
  $("evalPreviewButton")?.addEventListener("click", () => void previewEvaluationStart());
  $("evalStartButton")?.addEventListener("click", () => void startEvaluationRun());
  for (const id of ["evalStartSuite", "evalStartAgent", "evalStartMode", "evalStartRepeat"]) {
    $(id)?.addEventListener("change", () => invalidatePreviewIfChanged());
  }
  $("evalRunCancel")?.addEventListener("click", () => void cancelEvaluationRun());
  $("evalRunRepeat")?.addEventListener("click", () => void repeatEvaluationRun());
  $("evalQuickstart")?.addEventListener("click", () => void runEvaluationQuickstart());
  $("evalAuthorKind")?.addEventListener("change", () => {
    renderAuthorKindSelect();
    const kinds = { suite: defaultAuthorPayload("suite"), dataset: defaultAuthorPayload("dataset"), grader: defaultAuthorPayload("grader") };
    void kinds;
  });
  $("evalAuthorLoad")?.addEventListener("click", () => void loadAuthorResource().catch((error) => setAuthorStatus(error.message)));
  $("evalAuthorNew")?.addEventListener("click", () => newAuthorDraft());
  $("evalAuthorSync")?.addEventListener("click", () => syncAuthorYamlIntoForm());
  $("evalAuthorValidate")?.addEventListener("click", () => void validateAuthorDraft());
  $("evalAuthorSave")?.addEventListener("click", () => void saveAuthorDraft());
  $("evalAuthorPublish")?.addEventListener("click", () => void publishAuthorDraft());
  $("evalAuthorPayload")?.addEventListener("input", () => {
    setAuthorStatus("YAML edited — choose “Sync YAML into form” or save to apply.");
  });
  $("evalCompareButton")?.addEventListener("click", () => void runComparison());
  $("evalBaselineRefresh")?.addEventListener("click", () => void loadEvaluationBaseline().catch((error) => {
    $("evalBaselineStatus").textContent = error.message;
  }));
  $("evalBaselinePromote")?.addEventListener("click", () => void promoteEvaluationBaseline());
  $("evalBaselineSuite")?.addEventListener("change", () => {
    renderBaselineRunSelect();
    void loadEvaluationBaseline().catch(() => undefined);
  });
  $("evalBaselineRun")?.addEventListener("change", () => updateBaselinePromoteButton());
  for (const id of ["evalCompareBaseline", "evalCompareCandidate", "evalCompareVariable"]) {
    $(id)?.addEventListener("change", () => invalidateComparison());
  }
  $("evalStartRepeat")?.addEventListener("input", () => invalidatePreviewIfChanged());
}

function bindPasswordToggles() {
  for (const button of document.querySelectorAll(".password-toggle")) {
    const target = $(button.dataset.passwordTarget || "");
    if (!target) continue;
    button.addEventListener("click", () => {
      const reveal = target.type === "password";
      target.type = reveal ? "text" : "password";
      button.setAttribute("aria-pressed", reveal ? "true" : "false");
      const label = reveal ? "Hide" : "Show";
      const subject =
        button.dataset.passwordLabel ||
        button.getAttribute("aria-label")?.replace(/^(Show|Hide)\s+/i, "") ||
        (target.id === "apiKey" ? "API key" : "password");
      button.dataset.passwordLabel = subject;
      button.setAttribute("aria-label", `${label} ${subject}`);
      button.title = `${label} ${subject}`;
      target.focus({ preventScroll: true });
    });
  }
}

function bindEvents() {
  bindModelMenus();
  bindPasswordToggles();
  $("loginForm").addEventListener("submit", emailLogin);
  $("registerForm").addEventListener("submit", registerAccount);
  $("apiKeyForm").addEventListener("submit", apiKeyLogin);
  $("showRegister").addEventListener("click", () => showAuthView("register"));
  $("useApiKey").addEventListener("click", () => showAuthView("apiKey"));
  $("backToLogin").addEventListener("click", () => showAuthView("login"));
  $("backToLoginApi").addEventListener("click", () => showAuthView("login"));
  $("providerForm").addEventListener("submit", saveProvider);
  $("apiKeyCreateForm").addEventListener("submit", createApiKey);
  $("credentialForm").addEventListener("submit", createCredential);
  $("inviteForm").addEventListener("submit", createInvite);
  $("accountPasswordForm").addEventListener("submit", changeAccountPassword);
  $("openIdForm").addEventListener("submit", loadIds);
  $("configureProvider").addEventListener("click", openProviderDialog);
  $("webSearchProvider").addEventListener("change", updateWebSearchProviderStatus);
  $("webSearchSave").addEventListener("click", () => void saveWebSearch());
  $("webSearchTest").addEventListener("click", () => void testWebSearch());
  $("webSearchRemoveKey").addEventListener("click", () => void removeWebSearchKey());
  $("webSearchAdvanced").addEventListener("click", () => {
    showSettingsTab("web-search");
    loadWebSearch().catch((error) => {
      $("webSearchToolsStatus").textContent = error.message;
    });
  });
  $("webSearchConnectForm").addEventListener("submit", connectWebSearch);
  $("webSearchConnectClose").addEventListener("click", () => $("webSearchConnectDialog").close());
  $("webSearchConnectCancel").addEventListener("click", () => $("webSearchConnectDialog").close());
  $("webSearchConnectShow").addEventListener("click", () => {
    const input = $("webSearchConnectKey");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    $("webSearchConnectShow").textContent = show ? "Hide" : "Show";
  });
  $("createApiKeyButton").addEventListener("click", () => openDialog("apiKeyDialog"));
  $("govKeyForm")?.addEventListener("submit", (event) => void createGovernanceKey(event));
  $("govKeyRevealCopy")?.addEventListener("click", () => {
    void navigator.clipboard?.writeText($("govKeyRevealInput").value);
    $("govKeyRevealCopy").textContent = "Copied";
  });
  $("govKeyRevealDismiss")?.addEventListener("click", () => clearGovernanceReveal());
  $("govAuditLoad")?.addEventListener("click", () => void loadGovernanceAudit());
  document.addEventListener("click", (event) => {
    const button = typeof event.target?.closest === "function" ? event.target.closest(".gov-copy") : null;
    if (!button) return;
    const target = document.getElementById(button.getAttribute("data-target") ?? "");
    if (target) void navigator.clipboard?.writeText(target.textContent ?? "");
  });
  $("addCredentialButton").addEventListener("click", () => openDialog("credentialDialog"));
  $("inviteButton").addEventListener("click", openInviteDialog);
  $("openIdButton").addEventListener("click", () => openDialog("openIdDialog"));
  $("deadJobsButton").addEventListener("click", () => openDialog("deadJobsDialog"));
  $("providerCancel").addEventListener("click", () => closeDialog("providerDialog"));
  $("providerClose").addEventListener("click", () => closeDialog("providerDialog"));
  $("apiKeyCancel").addEventListener("click", () => closeDialog("apiKeyDialog"));
  $("apiKeyClose").addEventListener("click", () => closeDialog("apiKeyDialog"));
  $("credentialCancel").addEventListener("click", () => closeDialog("credentialDialog"));
  $("credentialClose").addEventListener("click", () => closeDialog("credentialDialog"));
  $("inviteCancel").addEventListener("click", () => closeDialog("inviteDialog"));
  $("inviteClose").addEventListener("click", () => closeDialog("inviteDialog"));
  $("openIdCancel").addEventListener("click", () => closeDialog("openIdDialog"));
  $("openIdClose").addEventListener("click", () => closeDialog("openIdDialog"));
  $("deadJobsClose").addEventListener("click", () => closeDialog("deadJobsDialog"));
  $("createKnowledgeBaseButton").addEventListener("click", () => createKnowledgeBase());
  $("openAttachKnowledge").addEventListener("click", () => openAttachKnowledgeDialog());
  $("attachKnowledgeSearch").addEventListener("input", (event) => {
    state.attachKnowledgeSearch = event.target.value;
    renderAttachKnowledgeTable();
  });
  $("attachKnowledgeCreate").addEventListener("click", () => {
    openCreateCollectionDialog(state.collectionPickerMode);
  });
  $("attachKnowledgeCreateEmpty").addEventListener("click", () => {
    openCreateCollectionDialog(state.collectionPickerMode);
  });
  $("changeUploadKnowledgeDestination").addEventListener("click", () => {
    void openCollectionDestinationPicker();
  });
  $("createCollectionForm").addEventListener("submit", createCollectionFromDialog);
  $("createCollectionCancel").addEventListener("click", () => closeDialog("createCollectionDialog"));
  $("createCollectionClose").addEventListener("click", () => closeDialog("createCollectionDialog"));
  $("attachKnowledgeUpload").addEventListener("click", () => {
    closeDialog("attachKnowledgeDialog");
    void openUploadKnowledgeDialog();
  });
  $("knowledgePreviewClose").addEventListener("click", () => closeDialog("knowledgePreviewDialog"));
  $("knowledgePreviewCloseButton").addEventListener("click", () => closeDialog("knowledgePreviewDialog"));
  $("knowledgePreviewSearchButton").addEventListener("click", () => searchKnowledgePreview());
  $("knowledgePreviewQuery").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      searchKnowledgePreview();
    }
  });
  $("openUploadKnowledge").addEventListener("click", () => openUploadKnowledgeDialog());
  $("attachKnowledgeForm").addEventListener("submit", saveAttachKnowledge);
  $("attachKnowledgeCancel").addEventListener("click", () => closeDialog("attachKnowledgeDialog"));
  $("attachKnowledgeClose").addEventListener("click", () => closeDialog("attachKnowledgeDialog"));
  $("uploadKnowledgeForm").addEventListener("submit", uploadKnowledgeFromDialog);
  $("uploadSourceFilesTab").addEventListener("click", () => setUploadSourceMode("files"));
  $("uploadSourceTextTab").addEventListener("click", () => setUploadSourceMode("text"));
  $("uploadKnowledgeCancel").addEventListener("click", () => closeDialog("uploadKnowledgeDialog"));
  $("uploadKnowledgeClose").addEventListener("click", () => closeDialog("uploadKnowledgeDialog"));
  $("attachKnowledgeButton").addEventListener("click", () => attachKnowledgeToAgent());
  $("detachKnowledgeButton").addEventListener("click", () => detachKnowledgeFromAgent());
  $("runKnowledgeRetention").addEventListener("click", () => runKnowledgeRetention());
  $("toggleKnowledgeLegalHold").addEventListener("click", () => toggleKnowledgeLegalHold());
  const dropZone = $("knowledgeDropZone");
  dropZone.addEventListener("dragover", (event) => {
    event.preventDefault();
    dropZone.classList.add("drop-active");
  });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("drop-active"));
  dropZone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropZone.classList.remove("drop-active");
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    state.knowledgeDroppedFile = file;
    setKnowledgeStatus(`Ready to upload ${file.name} (${Math.round(file.size / 1024)} KB).`);
  });
  $("uploadKnowledgeButton").addEventListener("click", () => uploadKnowledgeFile());
  $("searchKnowledgeButton").addEventListener("click", () => searchKnowledgeBase());
  $("knowledgeQuery").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      searchKnowledgeBase();
    }
  });
  for (const tab of document.querySelectorAll(".agent-tab")) {
    tab.addEventListener("click", () => showAgentTab(tab.dataset.agentTab));
  }
  for (const tab of document.querySelectorAll(".settings-tab")) {
    tab.addEventListener("click", () => {
      showSettingsTab(tab.dataset.settingsTab);
      if (tab.dataset.settingsTab === "knowledge") {
        loadKnowledge().catch((error) => setKnowledgeStatus(error.message));
      }
      if (tab.dataset.settingsTab === "tools") {
        resetMcpSearch();
        loadMcp().catch((error) => setMcpStatus(error.message));
      }
      if (tab.dataset.settingsTab === "connections") {
        loadConnections().catch((error) => { $("connectionsStatusMsg").textContent = error.message; });
        loadHttpConnectionsList().catch(() => undefined);
        loadSecretRefOptions();
      }
    });
  }
  $("providerSelectButton").addEventListener("click", toggleProviderMenu);
  $("providerSearch").addEventListener("input", (event) => {
    renderProviderPresets(event.target.value);
  });
  $("providerSelectButton").addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeProviderMenu();
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".provider-picker")) closeProviderMenu();
    if (!event.target.closest(".model-picker")) agentModelMenu?.close();
    if (!event.target.closest(".chat-model-picker")) chatModelMenu?.close();
    if (!event.target.closest(".approval-mode-picker")) closeApprovalModeMenu();
    if (!event.target.closest(".composer-context")) setContextPopover(false);
  });
  $("logout").addEventListener("click", logout);
  $("newAgent").addEventListener("click", () => openAgentDialog("create"));
  $("agentWebAccess").addEventListener("change", () => {
    if ($("agentWebAccess").checked && !state.dialogConfig.webSearchProvider) {
      state.dialogConfig.webSearchProvider = state.webSearchView?.provider;
    }
    renderAgentWebSearchCards();
  });
  $("configureAgent").addEventListener("click", () => openAgentDialog("edit"));
  $("newConversation").addEventListener("click", () => newConversation().catch((error) => toast(error.message)));
  $("agentHomeNewChat").addEventListener("click", () => newConversation().catch((error) => toast(error.message)));
  $("backToChats").addEventListener("click", () => showAgentHome());
  $("agentChatSearch").addEventListener("input", (event) => {
    state.agentChatSearch = event.target.value;
    renderAgentHome();
  });
  $("agentMenu").addEventListener("click", () => {
    if (window.innerWidth <= 980) document.body.classList.toggle("sidebar-open");
  });
  $("send").addEventListener("click", () => {
    if (isRunActive()) void cancelRun();
    else void sendMessage();
  });
  $("message").addEventListener("input", autosize);
  $("message").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      sendMessage();
    }
  });
  $("loadOlder").addEventListener("click", () => loadOlder().catch((error) => toast(error.message)));
  $("approvalModeButton").addEventListener("click", (event) => {
    event.stopPropagation();
    toggleApprovalModeMenu();
  });
  for (const option of document.querySelectorAll("[data-approval-mode]")) {
    option.addEventListener("click", () => void selectApprovalMode(option.dataset.approvalMode));
  }
  $("customPolicySave").addEventListener("click", () => void saveCustomPolicy());
  $("customPolicyCancel").addEventListener("click", () => $("customPolicyDialog").close());
  $("customPolicyClose").addEventListener("click", () => $("customPolicyDialog").close());
  $("openApprovals").addEventListener("click", () => openApprovalsInbox("pending"));
  $("approvalsClose").addEventListener("click", () => $("approvalsDialog").close());
  $("approvalsDone").addEventListener("click", () => $("approvalsDialog").close());
  $("approvalsTabPending").addEventListener("click", () => {
    state.approvalsTab = "pending";
    void loadApprovals();
  });
  $("approvalsTabHistory").addEventListener("click", () => {
    state.approvalsTab = "history";
    void loadApprovals();
  });
  $("approvalsSelectAll").addEventListener("change", (event) => {
    state.approvalsSelected = new Set();
    if (event.target.checked) {
      for (const row of state.approvalsCache || []) state.approvalsSelected.add(row.id);
    }
    for (const check of document.querySelectorAll(".approval-select")) {
      check.checked = event.target.checked;
    }
    updateApprovalSelection();
  });
  $("approvalsApproveSelected").addEventListener("click", () => void decideSelectedApprovals(true));
  $("approvalsDenySelected").addEventListener("click", () => void decideSelectedApprovals(false));
  $("approvalsRiskFilter").addEventListener("change", (event) => {
    state.approvalsRisk = event.target.value;
    void loadApprovals();
  });
  $("approvalsExport").addEventListener("click", () => {
    window.location.assign("/v1/approvals/audit?format=csv");
  });
  $("approvalsRevokeAll").addEventListener("click", () => {
    if (!window.confirm("Revoke all pending approvals for this tenant?")) return;
    api("POST", "/v1/approvals/revoke-all", {})
      .then(async () => {
        await loadApprovals();
        await refreshApprovalsBadge();
        toast("All pending approvals were revoked.");
      })
      .catch((error) => {
        $("approvalsStatus").textContent = error.message;
      });
  });
  $("refresh").addEventListener("click", refresh);
  $("runChip").addEventListener("click", openActivity);
  $("contextMeter").addEventListener("click", (event) => {
    event.stopPropagation();
    setContextPopover($("contextPopover").hidden);
  });
  $("activityClose").addEventListener("click", closeActivity);
  $("liveActivityDetails").addEventListener("click", () => void openActivity());
  $("liveActivityToggle").addEventListener("click", () => {
    if (!state.activity) return;
    state.activity.collapsed = !state.activity.collapsed;
    state.activity.expandedRoot = !state.activity.collapsed;
    renderActivity();
  });
  $("openSystem").addEventListener("click", () => openSystem());
  $("systemClose").addEventListener("click", closeSystem);
  $("openHome").addEventListener("click", () => showHomeView());
  $("openApplications").addEventListener("click", () => void showApplicationsView());
  $("openOperations")?.addEventListener("click", () => void showOperationsView());
  $("operationsRefresh")?.addEventListener("click", () => void showOperationsView({ updateLocation: false }));
  $("operationsApplyFilter")?.addEventListener("click", () => {
    void showOperationsView({
      operation: $("operationsOperationFilter").value.trim(),
      incidentType: $("operationsTypeFilter").value.trim(),
      query: state.operations.lookupQuery,
    });
  });
  $("operationsLookup")?.addEventListener("click", () => {
    state.operations.lookupQuery = $("operationsLookupQuery").value.trim();
    void loadOperationsLookup(state.operations.lookupQuery).catch((error) => {
      state.operations.error = { message: error.message, requestId: error.requestId };
      renderOperations();
    });
  });
  $("applicationsRefresh").addEventListener("click", () => void showApplicationsView());
  $("applicationValidate").addEventListener("click", () => void validateApplicationFromUI());
  $("applicationRegister").addEventListener("click", () => void registerApplicationFromUI());
  $("applicationDisable").addEventListener("click", () => void disableSelectedApplication());
  $("discoveryConnectionSelect").addEventListener("change", (event) => {
    void loadDiscoveryState(event.target.value).catch((error) => {
      state.discoveryError = error.message;
      renderDiscovery();
    });
  });
  $("discoveryRefresh").addEventListener("click", () => void refreshDiscovery());
  $("discoveryAcceptSelected").addEventListener("click", () => {
    const names = [...document.querySelectorAll("[data-discovery-name]:checked")].map((el) => el.dataset.discoveryName);
    void acceptDiscovery(names);
  });
  $("discoveryAcceptAll").addEventListener("click", () => void acceptDiscovery(undefined));
  $("discoveryReject").addEventListener("click", () => void rejectDiscovery());
  $("httpConnectionForm").addEventListener("submit", (event) => void createHttpConnectionFromUI(event));
  $("connectionsList").addEventListener("click", (event) => {
    const button = event.target.closest("[data-action]");
    if (!button) return;
    const row = button.closest("[data-connection-id]");
    const connection = state.connections.find((entry) => entry.id === row?.dataset.connectionId);
    if (!connection) return;
    const status = $("connectionsStatusMsg");
    if (button.dataset.action === "details") {
      void toggleConnectionDetails(row, connection).catch((error) => { status.textContent = error.message; });
    } else if (button.dataset.action === "test") {
      void api("POST", `/v1/connections/${encodeURIComponent(connection.id)}/test`, {})
        .then((payload) => { status.textContent = `Test: ${payload.result.message}`; return loadConnections(); })
        .catch((error) => { status.textContent = `Test failed: ${error.message}`; });
    } else if (button.dataset.action === "rotate") {
      const box = row.querySelector(".connection-rotate");
      if (box.hidden) buildRotateForm(row, connection);
      else box.hidden = true;
    } else if (button.dataset.action === "revoke") {
      if (!window.confirm(`Revoke ${connection.name}? This cannot be undone by redeploying.`)) return;
      void api("POST", `/v1/connections/${encodeURIComponent(connection.id)}/revoke`, {})
        .then(() => { status.textContent = "Credential revoked."; return loadConnections(); })
        .catch((error) => { status.textContent = `Revoke failed: ${error.message}`; });
    } else if (button.dataset.action === "reconnect") {
      void startMcpOAuth(connection.nativeId);
    }
  });
  $("homeRetry").addEventListener("click", () => void retryHome());
  $("homeRetryInline").addEventListener("click", () => void retryHome());
  $("homeCreateAgent").addEventListener("click", () => openAgentDialog("create"));
  $("homeOpenSettings").addEventListener("click", () => openSystem());
  $("projectSelect").addEventListener("change", (event) => {
    void switchScope(event.target.value, null);
  });
  $("environmentSelect").addEventListener("change", (event) => {
    void switchScope(state.scope.projectId, event.target.value);
  });
  $("agentForm").addEventListener("input", () => {
    if ($("agentDialog").open) state.agentDialogDirty = true;
  });
  $("agentForm").addEventListener("change", () => {
    if ($("agentDialog").open) state.agentDialogDirty = true;
  });
  $("loadIds").addEventListener("click", loadIds);
  $("listDead").addEventListener("click", listDeadJobs);
  $("reclaim").addEventListener("click", reclaimJobs);
  $("replayJob").addEventListener("click", replayJob);
  $("agentForm").addEventListener("submit", saveAgent);
  $("saveAgentDraft").addEventListener("click", () => void saveAgent());
  $("reloadAgentDraft").addEventListener("click", async () => {
    const draft = await refreshAgentDraft().catch((error) => {
      setAgentDraftStatus(error.message);
      return null;
    });
    if (draft && window.confirm("Reload the saved draft into the form? Unsaved edits will be lost.")) {
      populateAgentForm(draft.config || {}, false);
      state.agentDialogDirty = false;
      $("agentDraftConflict").hidden = true;
      setAgentDraftStatus("Draft reloaded.");
    }
  });
  $("publishAgentDraft").addEventListener("click", () => void publishDraft());
  $("publishAgentDraftBtn").addEventListener("click", () => void publishDraft());
  $("reloadServerDraft").addEventListener("click", async () => {
    const draft = await refreshAgentDraft().catch(() => null);
    if (!draft) return;
    populateAgentForm(draft.config || {}, false);
    state.agentDialogDirty = false;
    $("agentDraftConflict").hidden = true;
    setAgentDraftStatus("Server draft reloaded. Your previous edits remain in the comparison above until you navigate away.");
  });
  $("saveAsNewDraft").addEventListener("click", async () => {
    const local = state.agentDraftLocalConfig;
    if (!local || !state.agent) return;
    try {
      const created = (await api("POST", "/v1/agent-drafts", { agentId: state.agent.id, config: local })).draft;
      state.agentDraft = created;
      state.agentDraftLocalConfig = null;
      $("agentDraftConflict").hidden = true;
      state.agentDialogDirty = false;
      renderAgentDraftMeta();
      setAgentDraftStatus(`Saved as new draft (revision ${created.revision}).`);
    } catch (error) {
      setAgentDraftStatus(error.message);
    }
  });
  $("runDraftTest").addEventListener("click", () => void runDraftTest());
  $("draftTestMode").addEventListener("change", (event) => {
    $("draftTestLiveConfirmRow").hidden = event.target.value !== "live";
  });
  $("showAgentYaml").addEventListener("click", () => void showAgentYaml());
  $("loadAgentYaml").addEventListener("click", () => void loadAgentYaml());
  $("runDraftPreflight").addEventListener("click", () => void runDraftPreflight());
  $("refreshRelease").addEventListener("click", () => void loadReleaseState());
  $("reviewRelease").addEventListener("click", () => void reviewReleaseVersion());
  $("activateRelease").addEventListener("click", () => void activateReleaseVersion());
  $("pauseRelease").addEventListener("click", () => void setReleasePaused(true));
  $("resumeRelease").addEventListener("click", () => void setReleasePaused(false));
  $("releaseOpenChat").addEventListener("click", async () => {
    if (!state.releaseDeploymentId) return;
    try {
      const created = await api("POST", "/v1/sessions", { deploymentId: state.releaseDeploymentId });
      await selectConversation(created.id);
    } catch (error) {
      setReleaseStatus(error.message);
    }
  });
  $("agentDialogClose").addEventListener("click", closeAgentDialog);
  $("agentDialogCancel").addEventListener("click", closeAgentDialog);
  $("agentDialog").addEventListener("close", () => {
    state.agentDialogDirty = false;
  });
  $("addCustomMcpButton").addEventListener("click", () => openMcpConnectionDialog());
  $("agentBrowseTools").addEventListener("click", () => void openToolsSettings());
  $("agentAddCustomMcp").addEventListener("click", () => openMcpConnectionDialog());
  $("mcpTabCatalogue").addEventListener("click", () => {
    state.mcpTab = "catalogue";
    renderMcp();
  });
  $("mcpTabConnected").addEventListener("click", () => {
    state.mcpTab = "connected";
    renderMcp();
  });
  $("mcpSearch").addEventListener("input", (event) => {
    state.mcpSearch = event.target.value;
    renderMcpCatalogue();
  });
  $("mcpConnectionForm").addEventListener("submit", submitMcpConnection);
  $("mcpConnectionCancel").addEventListener("click", () => closeDialog("mcpConnectionDialog"));
  $("mcpConnectionClose").addEventListener("click", () => closeDialog("mcpConnectionDialog"));
  $("mcpAuthType").addEventListener("change", updateMcpAuthFields);
  $("mcpIconFile").addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      $("mcpConnectionStatus").textContent = "Choose a PNG, JPEG, or WebP image.";
      return;
    }
    if (file.size > 10 * 1024) {
      $("mcpConnectionStatus").textContent = "Icons must be 10 KB or smaller.";
      return;
    }
    const reader = new window.FileReader();
    reader.onload = () => {
      state.mcpIconData = String(reader.result || "");
      renderMcpIconPreview();
    };
    reader.readAsDataURL(file);
  });
  $("mcpIconClear").addEventListener("click", () => {
    state.mcpIconData = null;
    $("mcpIconFile").value = "";
    renderMcpIconPreview();
  });
  $("mcpDetailClose").addEventListener("click", () => closeDialog("mcpDetailDialog"));
  $("mcpDetailConfigure").addEventListener("click", () => {
    const connection = state.mcpDetailConnection;
    if (!connection) return;
    closeDialog("mcpDetailDialog");
    openMcpConnectionDialog(mcpEntryFor(connection), connection);
  });
  $("mcpDetailReconnect").addEventListener("click", () => {
    if (state.mcpDetailId) void startMcpOAuth(state.mcpDetailId);
  });
  $("mcpDetailRefresh").addEventListener("click", () => {
    if (state.mcpDetailId) void discoverMcp(state.mcpDetailId);
  });
  $("mcpDetailDisconnect").addEventListener("click", () => {
    if (state.mcpDetailId) void disconnectMcp(state.mcpDetailId);
  });
  $("mcpDetailDelete").addEventListener("click", () => {
    if (state.mcpDetailId) void deleteMcp(state.mcpDetailId);
  });
  bindUploadDropZone();
  bindEvaluationEvents();
  bindGovernanceConsoleEvents();
  bindWorkflowConsoleEvents();
  bindInboxConsoleEvents();
  bindInspectorConsoleEvents();
  bindDeveloperConsoleEvents();
}

bindEvents();
restoreSession().catch((error) => {
  $("authError").textContent = error.message;
  loadAuthConfig().catch(() => undefined);
});
