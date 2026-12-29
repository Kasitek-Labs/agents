export const NEXUS_CONNECT_PATH = "/ui/nexus/connect";

export const nexusConnectHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Connect Nexus</title>
<link rel="stylesheet" href="/ui/nexus/connect.css">
<script src="/ui/nexus/connect.js" defer></script>
</head>
<body>
<main>
<h1>Connect Nexus</h1>
<div id="status" class="notice" role="status" hidden></div>
<div id="error" class="notice error" role="alert" hidden></div>
<section id="auth-section" hidden>
  <p id="auth-intro" class="note"></p>
  <form id="login-form" class="stack">
    <h2>Sign in</h2>
    <label>Email<input id="login-email" type="email" autocomplete="username" required></label>
    <label>Password<input id="login-password" type="password" autocomplete="current-password" required></label>
    <button type="submit">Sign in</button>
  </form>
  <form id="register-form" class="stack" hidden>
    <h2 id="register-heading">Set up administrator</h2>
    <label>Name<input id="register-name" type="text" autocomplete="name"></label>
    <label>Email<input id="register-email" type="email" autocomplete="email" required></label>
    <label>Password<input id="register-password" type="password" autocomplete="new-password" minlength="10" required></label>
    <button type="submit" id="register-submit">Create account</button>
  </form>
  <button id="toggle-register" type="button" class="secondary" hidden>Create account</button>
</section>
<p id="auth-required" class="note" hidden>A local administrator account is required.</p>
<section id="inspect-section" hidden>
  <p class="note">Review this server connection request.</p>
  <dl id="details" class="connection-summary"></dl>
  <details class="technical"><summary>Connection details</summary><dl id="technical-details"></dl></details>
  <fieldset id="permissions-fieldset">
    <legend>Permissions</legend>
    <div id="permissions"></div>
  </fieldset>
  <div class="actions">
    <button id="approve-button" type="button">Approve</button>
    <button id="deny-button" type="button" class="secondary">Deny</button>
  </div>
</section>
<section id="result-section" hidden>
  <h2 id="result-heading"></h2>
  <p id="result-message" class="note"></p>
  <dl id="result-details"></dl>
  <div class="actions">
    <button id="close-button" type="button" class="secondary">Close</button>
  </div>
</section>
</main>
</body>
</html>`;

export const nexusConnectScript = `(function () {
  "use strict";
  var pendingHandoff = null;
  try {
    var rawHash = location.hash ? location.hash.slice(1) : "";
    var params = new URLSearchParams(rawHash);
    var handoffToken = params.get("token");
    var handoffIssuer = params.get("cloudIssuer");
    if (handoffToken && handoffIssuer) {
      pendingHandoff = { token: handoffToken, cloudIssuer: handoffIssuer };
    }
  } catch (error) {
    pendingHandoff = null;
  }
  try {
    history.replaceState(null, "", location.pathname);
  } catch (error) {
    // Continue; the fragment was still not sent to the server.
  }

  var session = null;
  var transactionId = null;
  var busy = false;

  function el(id) {
    return document.getElementById(id);
  }

  function show(id, visible) {
    var node = el(id);
    if (node) node.hidden = !visible;
  }

  function setStatus(message) {
    var node = el("status");
    if (!node) return;
    node.textContent = message || "";
    node.hidden = !message;
  }

  function setError(message) {
    var node = el("error");
    if (!node) return;
    node.textContent = message || "";
    node.hidden = !message;
  }

  function errorMessage(response) {
    var message = response && response.payload && response.payload.error && response.payload.error.message;
    return typeof message === "string" && message ? message : "Request failed";
  }

  function formatDate(value) {
    var parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) return String(value || "");
    return new Date(parsed).toLocaleString();
  }

  function renderDetails(container, rows) {
    if (!container) return;
    container.replaceChildren();
    for (var i = 0; i < rows.length; i += 1) {
      var term = document.createElement("dt");
      term.textContent = rows[i][0];
      var value = document.createElement("dd");
      value.textContent = rows[i][1];
      container.appendChild(term);
      container.appendChild(value);
    }
  }

  async function requestJson(path, options) {
    try {
      var response = await fetch(path, Object.assign({
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error"
      }, options || {}));
      var payload = null;
      try {
        payload = await response.json();
      } catch (error) {
        payload = null;
      }
      return { ok: response.ok, status: response.status, payload: payload };
    } catch (error) {
      return { ok: false, status: 0, payload: { error: { message: "Unable to reach this server." } } };
    }
  }

  function showAuth(config) {
    show("auth-section", true);
    show("auth-required", false);
    var setupRequired = Boolean(config && config.setupRequired);
    var registrationOpen = Boolean(config && config.registrationOpen);
    if (setupRequired || registrationOpen) {
      show("register-form", true);
      if (setupRequired) {
        show("login-form", false);
        show("toggle-register", false);
        el("auth-intro").textContent = "Create the local administrator account for this server.";
        el("register-heading").textContent = "Set up administrator";
        el("register-submit").textContent = "Create administrator";
        return;
      }
      show("login-form", true);
      show("toggle-register", true);
      el("auth-intro").textContent = "Sign in with a local administrator account.";
      el("register-heading").textContent = "Create account";
      el("register-submit").textContent = "Create account";
      return;
    }
    show("login-form", true);
    show("register-form", false);
    show("toggle-register", false);
    el("auth-intro").textContent = "Sign in with a local administrator account.";
  }

  function renderInspection(enrollment, expiresAt) {
    show("inspect-section", true);
    renderDetails(el("details"), [
      ["Workspace", enrollment.workspaceName],
      ["Connection", enrollment.name],
      ["Requested by", enrollment.issuer]
    ]);
    renderDetails(el("technical-details"), [
      ["Workspace ID", enrollment.workspaceId],
      ["Server URL", enrollment.serverOrigin || enrollment.expectedServerUrl || "Not configured"],
      ["Routing", enrollment.routingMode],
      ["Server ID", enrollment.serverId],
      ["Key thumbprint", enrollment.keyThumbprint],
      ["Expires", formatDate(expiresAt)]
    ]);
    var permissionsNode = el("permissions");
    permissionsNode.replaceChildren();
    var categories = [
      { title: "Agents", description: "View, edit, test and deploy agents", areas: ["agents"] },
      { title: "Conversations & runs", description: "Read conversations and run agents", areas: ["sessions", "runs"] },
      { title: "Tools & knowledge", description: "Access tools, knowledge and web search", areas: ["tools", "knowledge", "web"] },
      { title: "Memory & projects", description: "Access saved memory and project information", areas: ["memory", "projects"] },
      { title: "Approvals", description: "Approve actions that require review", areas: ["approvals"] },
      { title: "Provider settings", description: "Manage model and search providers", areas: ["providers", "web_search"] },
      { title: "Other access", description: "Additional requested permissions", areas: [] }
    ];
    var assigned = new Set();
    categories.forEach(function (category, index) {
      var permissions = enrollment.requestedPermissions.filter(function (permission) {
        if (assigned.has(permission)) return false;
        return category.areas.length === 0 || category.areas.includes(permission.split(":")[0]);
      });
      if (!permissions.length) return;
      permissions.forEach(function (permission) { assigned.add(permission); });
      var group = document.createElement("div");
      group.className = "permission-group";
      var heading = document.createElement("label");
      heading.className = "group-heading";
      var toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.checked = true;
      toggle.setAttribute("aria-label", category.title);
      var title = document.createElement("span");
      title.textContent = category.title;
      var count = document.createElement("span");
      count.className = "permission-count";
      heading.append(toggle, title, count);
      var details = document.createElement("details");
      var summary = document.createElement("summary");
      summary.textContent = "Review permissions";
      details.appendChild(summary);
      var inputs = [];
      permissions.forEach(function (permission) {
        var label = document.createElement("label");
        label.className = "permission";
        var input = document.createElement("input");
        input.type = "checkbox";
        input.name = "permission";
        input.value = permission;
        input.checked = true;
        var text = document.createElement("span");
        text.textContent = permission;
        label.append(input, text);
        details.appendChild(label);
        inputs.push(input);
      });
      function sync() {
        var selected = inputs.filter(function (input) { return input.checked; }).length;
        toggle.checked = selected === inputs.length;
        toggle.indeterminate = selected > 0 && selected < inputs.length;
        count.textContent = selected + "/" + inputs.length;
      }
      inputs.forEach(function (input) { input.addEventListener("change", sync); });
      toggle.addEventListener("change", function () {
        inputs.forEach(function (input) { input.checked = toggle.checked; });
        sync();
      });
      sync();
      group.append(heading, details);
      permissionsNode.appendChild(group);
    });
  }

  async function inspect() {
    if (!pendingHandoff || !session) return;
    setError("");
    setStatus("Checking connection request…");
    show("auth-section", false);
    var response = await requestJson("/ui/nexus/connect/inspect", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": session.csrfToken
      },
      body: JSON.stringify({
        cloudIssuer: pendingHandoff.cloudIssuer,
        token: pendingHandoff.token
      })
    });
    setStatus("");
    if (!response.ok) {
      if (response.status === 401) {
        session = null;
        showAuth(null);
      }
      setError(errorMessage(response));
      return;
    }
    pendingHandoff = null;
    transactionId = response.payload.transactionId;
    renderInspection(response.payload.enrollment, response.payload.expiresAt);
  }

  async function boot() {
    if (!pendingHandoff) {
      setError("Open this link from Nexus to connect this server.");
      return;
    }
    var sessionResponse = await requestJson("/ui/session", { method: "GET" });
    if (sessionResponse.ok) {
      if (sessionResponse.payload.role !== "admin") {
        show("auth-required", true);
        return;
      }
      session = sessionResponse.payload;
      await inspect();
      return;
    }
    var configResponse = await requestJson("/ui/auth/config", { method: "GET" });
    showAuth(configResponse.ok ? configResponse.payload : null);
  }

  function bindSubmit(id, handler) {
    var form = el(id);
    if (!form) return;
    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      if (busy) return;
      busy = true;
      setError("");
      try {
        await handler();
      } finally {
        busy = false;
      }
    });
  }

  bindSubmit("login-form", async function () {
    var response = await requestJson("/ui/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: el("login-email").value,
        password: el("login-password").value
      })
    });
    if (!response.ok) {
      setError(errorMessage(response));
      return;
    }
    if (response.payload.role !== "admin") {
      setError("A local administrator account is required.");
      return;
    }
    session = response.payload;
    await inspect();
  });

  bindSubmit("register-form", async function () {
    var response = await requestJson("/ui/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: el("register-name").value,
        email: el("register-email").value,
        password: el("register-password").value
      })
    });
    if (!response.ok) {
      setError(errorMessage(response));
      return;
    }
    if (response.payload.role !== "admin") {
      setError("A local administrator account is required.");
      return;
    }
    session = response.payload;
    await inspect();
  });

  var toggle = el("toggle-register");
  if (toggle) {
    toggle.addEventListener("click", function () {
      var registerForm = el("register-form");
      var loginForm = el("login-form");
      var showRegister = registerForm.hidden;
      registerForm.hidden = !showRegister;
      loginForm.hidden = showRegister;
    });
  }

  var approveButton = el("approve-button");
  if (approveButton) {
    approveButton.addEventListener("click", async function () {
      if (busy || !session || !transactionId) return;
      var selected = [];
      var inputs = document.querySelectorAll('input[name="permission"]:checked');
      for (var i = 0; i < inputs.length; i += 1) {
        selected.push(inputs[i].value);
      }
      if (selected.length === 0) {
        setError("Select at least one permission to approve.");
        return;
      }
      busy = true;
      setError("");
      approveButton.disabled = true;
      var response = await requestJson("/ui/nexus/connect/approve", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": session.csrfToken
        },
        body: JSON.stringify({
          transactionId: transactionId,
          permissions: selected
        })
      });
      busy = false;
      approveButton.disabled = false;
      if (!response.ok) {
        setError(errorMessage(response));
        return;
      }
      transactionId = null;
      show("inspect-section", false);
      show("result-section", true);
      el("result-heading").textContent = "Approved";
      el("result-message").textContent = "Return to Nexus to finish connecting this server.";
      renderDetails(el("result-details"), [
        ["Workspace", response.payload.workspaceName + " (" + response.payload.workspaceId + ")"],
        ["Server URL", response.payload.serverOrigin],
        ["Approved permissions", response.payload.approvedPermissions.join(", ")],
        ["Pairing ID", response.payload.pairingId]
      ]);
    });
  }

  var denyButton = el("deny-button");
  if (denyButton) {
    denyButton.addEventListener("click", async function () {
      if (busy || !session || !transactionId) return;
      busy = true;
      setError("");
      denyButton.disabled = true;
      var response = await requestJson("/ui/nexus/connect/deny", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": session.csrfToken
        },
        body: JSON.stringify({ transactionId: transactionId })
      });
      busy = false;
      denyButton.disabled = false;
      if (!response.ok) {
        setError(errorMessage(response));
        return;
      }
      transactionId = null;
      pendingHandoff = null;
      show("inspect-section", false);
      show("result-section", true);
      el("result-heading").textContent = "Denied";
      el("result-message").textContent = "Connection request denied.";
    });
  }

  var closeButton = el("close-button");
  if (closeButton) {
    closeButton.addEventListener("click", function () {
      window.close();
    });
  }

  void boot();
})();`;

export const nexusConnectStyles = `body{font:15px/1.45 Inter,Arial,sans-serif;color:#172b39;background:#f4f6f7;margin:0}main{max-width:640px;margin:8vh auto;background:#fff;border:1px solid #d9e1e5;border-radius:10px;padding:28px}h1{font-size:24px;margin:0 0 6px}h2{font-size:17px;margin:20px 0 4px}p{color:#536773}dl{display:grid;grid-template-columns:minmax(130px,180px) 1fr;gap:6px 14px;margin:16px 0}dt{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#536773;padding-top:2px}dd{margin:0;word-break:break-word}label{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#536773;margin-top:14px}input[type=email],input[type=password],input[type=text]{width:100%;box-sizing:border-box;margin-top:5px;padding:9px 10px;border:1px solid #c4d0d7;border-radius:5px;font:inherit}input[type=checkbox]{margin:0 8px 0 0}button{margin-top:18px;padding:10px 14px;border:0;border-radius:5px;background:#245f88;color:#fff;font:inherit;cursor:pointer}button:disabled{opacity:.55;cursor:default}.secondary{background:transparent;color:#245f88;border:1px solid #c4d0d7}.actions{display:flex;gap:8px;flex-wrap:wrap}.error{color:#a12b1c}.error.notice{background:#fff3f0;border:1px solid #f0c7bd;border-radius:6px;padding:10px 12px}.notice{padding:10px 12px}.note{font-size:12px;color:#536773}.stack{margin-top:8px}.permission{display:flex;align-items:center;text-transform:none;letter-spacing:0;font:13px monospace;color:#172b39;margin-top:8px}fieldset{border:1px solid #d9e1e5;border-radius:6px;padding:10px 14px 14px;margin:18px 0 0}legend{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#536773;padding:0 4px}
main{max-width:480px;margin:24px auto;padding:24px;box-sizing:border-box}dl{grid-template-columns:110px minmax(0,1fr);margin:14px 0;gap:8px 12px}.connection-summary dt{font-size:12px;text-transform:none;letter-spacing:0}.connection-summary dd{font-weight:500}.technical{margin:16px 0;color:#536773;font-size:12px}.technical dl{font-size:12px}.technical summary{cursor:pointer}fieldset{border:0;padding:0;margin:20px 0 0}legend{font-size:12px;text-transform:none;letter-spacing:0;padding:0;margin-bottom:8px}#permissions{border:1px solid #d9e1e5;border-radius:8px;overflow:hidden}.permission-group{padding:12px 14px}.permission-group+.permission-group{border-top:1px solid #e6ebee}.group-heading{display:flex;align-items:center;gap:8px;margin:0;color:#172b39;font-size:14px;font-weight:600;text-transform:none;letter-spacing:0}.group-heading input{margin:0}.permission-count{margin-left:auto;font-size:11px;font-weight:400;color:#536773}.permission-group details{margin:5px 0 0 24px;font-size:12px}.permission-group summary{cursor:pointer;color:#536773}.permission{font:12px/1.5 monospace}.actions{display:grid;grid-template-columns:1fr 1fr;margin-top:20px}.actions button{margin-top:0}button:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid #245f88;outline-offset:3px}@media(max-width:520px){main{margin:12px;padding:20px}dl{grid-template-columns:90px minmax(0,1fr)}}`;

// Approval pages remain standalone so administrator sign-in does not depend on the Cloud UI.
