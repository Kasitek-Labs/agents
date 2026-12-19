#!/usr/bin/env node
/**
 * End-to-end fixture verification for the React console prototype (#126 Phase 1).
 *
 * Usage:
 *   pnpm --dir apps/console build
 *   pnpm --dir apps/console preview --host 127.0.0.1 --port 4173
 *   NODE_PATH=<repo>/node_modules node apps/console/scripts/verify-prototype.cjs [baseUrl] [screenshotDir]
 *
 * Requires Playwright from the repository devDependencies. Exercises the six
 * reference screens and key state transitions against fixture data only; no
 * production endpoints or real business writes are involved.
 */
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const BASE = process.argv[2] || "http://127.0.0.1:4173";
const OUT = process.argv[3] || path.join(require("node:os").tmpdir(), "kasitek-console-verify");
fs.mkdirSync(OUT, { recursive: true });

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    colorScheme: "light",
    permissions: ["clipboard-read", "clipboard-write"],
  });
  await context.addInitScript(() => {
    window.localStorage.setItem("kasitek-console-theme", "light");
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });

  const log = [];
  const step = (name) => {
    log.push(name);
    console.log(`✓ ${name}`);
  };
  const fresh = async (hash) => {
    await page.goto(`${BASE}/#${hash}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(60);
  };
  const dialog = () => page.locator("dialog[open]");
  const shot = async (name) => {
    await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
  };

  // A. Create agent -> test -> deploy
  await fresh("/agents");
  await page.getByRole("button", { name: "New agent" }).first().click();
  await dialog().waitFor();
  await dialog().locator('input[placeholder="e.g. Renewal Specialist"]').fill("Renewal Specialist");
  await dialog().locator("select.select-input").selectOption({ label: "Growth" });
  await dialog().locator("textarea").fill("Draft renewal outreach. Never send without approval.");
  await dialog().getByRole("button", { name: "Create draft" }).click();
  await page.waitForURL(/#\/agents\/ag_renewal_specialist_\d+\/overview/);
  await page.getByRole("heading", { level: 1, name: "Renewal Specialist" }).waitFor();
  assert((await page.locator("h1").textContent()) === "Renewal Specialist", "created agent title");
  assert(await page.getByText("Draft only").first().isVisible(), "new agent is draft only");
  await page.getByRole("button", { name: "Review & deploy" }).click();
  await dialog().waitFor();
  assert((await dialog().locator("h2").textContent()) === "Deploy Renewal Specialist", "deploy dialog title");
  assert(await dialog().getByText("Initial draft published as the first Live version").isVisible(), "deploy diff");
  await dialog().getByRole("button", { name: "Publish Live v1" }).click();
  await page.locator(".toast", { hasText: "Renewal Specialist Live is now v1" }).waitFor();
  assert(await page.getByText("Live v1").first().isVisible(), "Live v1 badge after deploy");
  await shot("01-created-agent-live");
  step("A. create draft -> deploy first Live version");

  // B. Configure autosave -> deploy -> rollback -> independence
  await fresh("/agents/ag_campaign_strategist/configure");
  const instructions = page.locator("textarea.textarea-input");
  await instructions.fill((await instructions.inputValue()) + " Updated guardrail.");
  await page.getByText("Saved to draft").waitFor({ timeout: 3000 });
  await page.getByRole("button", { name: "Deploy changes" }).click();
  await dialog().waitFor();
  assert((await dialog().locator("h2").textContent()) === "Review & deploy v5", "review deploy title");
  assert(await dialog().getByText("Instructions updated").isVisible(), "deploy diff lists instructions");
  await dialog().getByRole("button", { name: "Deploy v5" }).click();
  await page.locator(".toast", { hasText: "Campaign Strategist Live is now v5" }).waitFor();
  assert(await page.getByText("Live v5").first().isVisible(), "Live v5 badge");
  await page.getByRole("button", { name: "Agents", exact: true }).first().click();
  await page.waitForURL(/#\/agents$/);
  const supportRow = page.locator("tbody tr", { hasText: "Support Triage" });
  await supportRow.getByText("Live v7").waitFor();
  assert(await supportRow.getByText("Live v7").isVisible(), "Support Triage unaffected by Campaign deploy");
  const campaignRow = page.locator("tbody tr", { hasText: "Campaign Strategist" });
  await campaignRow.getByText("Live v5").waitFor();
  assert(await campaignRow.getByText("Live v5").isVisible(), "Campaign Live v5 in directory");
  await supportRow.click();
  await page.getByRole("tab", { name: /Versions/ }).click();
  await page.waitForURL(/#\/agents\/ag_support_triage\/versions/);
  await page.locator("tbody tr", { hasText: "v6" }).getByRole("button", { name: "Roll back" }).click();
  await dialog().waitFor();
  assert((await dialog().locator("h2").textContent()) === "Roll back Live to v6?", "rollback dialog title");
  await dialog().getByRole("button", { name: "Roll back Live" }).click();
  await page.locator(".toast", { hasText: "Support Triage Live is now v6" }).waitFor();
  assert(await page.getByText("Live v6").first().isVisible(), "Live v6 after rollback");
  await page.locator("tbody tr", { hasText: "v6" }).getByText("Live", { exact: true }).waitFor();
  await shot("02-rollback-support-v6");
  await page.getByRole("button", { name: "Agents", exact: true }).first().click();
  await page.waitForURL(/#\/agents$/);
  await page.locator("tbody tr", { hasText: "Campaign Strategist" }).getByText("Live v5").waitFor();
  assert(
    await page.locator("tbody tr", { hasText: "Campaign Strategist" }).getByText("Live v5").isVisible(),
    "Campaign still Live v5 after Support rollback",
  );
  step("B. configure autosave -> deploy v5 -> rollback v6 -> agents independent");

  // C1. Activity failed filter -> inspect redacted -> reconnect Google Workspace -> retry
  await fresh("/activity");
  await page.getByRole("button", { name: /Failed/ }).click();
  assert((await page.locator("tbody tr").count()) === 1, "failed filter shows one run");
  await page.locator("tbody tr", { hasText: "run_8492" }).click();
  await page.waitForURL(/#\/activity\/run_8492/);
  assert(await page.getByText("Approval wait").first().isVisible(), "approval wait section visible");
  const redacted = page.locator('pre[aria-label="Redacted tool call payload"]');
  await redacted.waitFor();
  assert(await redacted.isVisible(), "redacted tool call visible");
  assert((await redacted.textContent()).includes("[redacted]"), "redacted arguments chain");
  await page.getByRole("button", { name: "Review Google Workspace" }).first().click();
  await page.waitForURL(/#\/applications\/app_google_workspace/);
  await page.getByRole("button", { name: "Reconnect credential" }).first().click();
  await dialog().waitFor();
  await dialog().getByRole("button", { name: "Reconnect credential" }).click();
  await page.locator(".toast", { hasText: "Google Workspace credential reconnected." }).waitFor();
  assert(await page.getByText("Connected", { exact: true }).first().isVisible(), "Google Workspace connected");
  await page.getByRole("button", { name: "Activity", exact: true }).first().click();
  await page.waitForURL(/#\/activity$/);
  await page.locator("tbody tr", { hasText: "run_8492" }).waitFor();
  assert((await page.locator("tbody tr").count()) === 1, "activity filter persisted via sessionStorage");
  await page.locator("tbody tr", { hasText: "run_8492" }).click();
  await page.getByText("Connection ready.").waitFor();
  await page.getByRole("button", { name: "Retry run" }).click();
  await page.getByRole("button", { name: "Retry queued" }).waitFor();
  await shot("03-run-recovered-retry-queued");
  step("C1. failed filter -> redacted tool call -> reconnect -> retry queued");

  // C2. Blocked deploy -> reconnect Field Manager (token validation + eye toggle) -> deploy
  await fresh("/agents/ag_appointment_recovery/playground");
  await page.getByRole("button", { name: "Deploy changes" }).click();
  await dialog().waitFor();
  await dialog().getByText("Blocked:").waitFor();
  assert(await dialog().getByText("Blocked:").isVisible(), "blocked deploy explains blocker");
  assert(await dialog().getByRole("button", { name: "Deploy v3" }).isDisabled(), "blocked deploy confirm disabled");
  await dialog().getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Applications", exact: true }).first().click();
  await page.locator("tbody tr", { hasText: "Field Manager" }).click();
  await page.waitForURL(/#\/applications\/app_field_manager/);
  await page.getByRole("button", { name: "Reconnect credential" }).first().click();
  await dialog().waitFor();
  await dialog().getByRole("button", { name: "Reconnect credential" }).click();
  await dialog().getByText("Enter the new API token from the provider.").waitFor();
  const tokenInput = dialog().locator("#application-credential-token");
  assert((await tokenInput.getAttribute("type")) === "password", "token starts hidden");
  await dialog().getByRole("button", { name: "Show new api token" }).click();
  assert((await tokenInput.getAttribute("type")) === "text", "token eye toggle reveals");
  await tokenInput.fill("fm_live_test_token_1234");
  await dialog().getByRole("button", { name: "Reconnect credential" }).click();
  await page.locator(".toast", { hasText: "Field Manager reconnected." }).waitFor();
  await page.getByRole("button", { name: /Open Appointment Recovery/ }).click();
  await page.waitForURL(/#\/agents\/ag_appointment_recovery\/overview/);
  await page.getByRole("button", { name: "Deploy changes" }).click();
  await dialog().waitFor();
  assert(!(await dialog().getByText("Blocked:").isVisible().catch(() => false)), "blocker cleared in deploy dialog");
  await dialog().getByRole("button", { name: "Deploy v3" }).click();
  await page.locator(".toast", { hasText: "Appointment Recovery Live is now v3" }).waitFor();
  assert(await page.getByText("Live v3").first().isVisible(), "Appointment Recovery Live v3");
  step("C2. blocked deploy leaves Live untouched -> reconnect token -> deploy v3");

  // D. Connect catalog application
  await fresh("/applications");
  await page.getByRole("button", { name: "Connect application" }).first().click();
  await dialog().waitFor();
  await dialog().getByRole("button", { name: "Connect securely" }).click();
  await page.waitForURL(/#\/applications\/app_hubspot_crm_/);
  await page.locator(".toast", { hasText: "HubSpot CRM connected." }).waitFor();
  await page.getByRole("heading", { level: 1, name: "HubSpot CRM" }).waitFor();
  assert((await page.locator("h1").textContent()) === "HubSpot CRM", "catalog app detail");
  assert(await page.getByText("No agents use this application yet.").isVisible(), "unused application message");
  step("D. connect catalog application");

  // E. Approvals queue + role restriction
  await fresh("/approvals");
  assert((await page.locator("article.card").count()) === 2, "two pending approvals");
  await page.getByRole("button", { name: "Approve", exact: true }).first().click();
  await dialog().waitFor();
  assert((await dialog().locator("h2").textContent()) === "Approve this request?", "approval confirm title");
  await dialog().getByRole("button", { name: "Approve request" }).click();
  await page.locator(".toast", { hasText: "approved." }).waitFor();
  assert((await page.locator("article.card").count()) === 1, "pending queue count decreased");
  await page.getByRole("button", { name: /All/ }).click();
  await page.getByText("Approved", { exact: true }).first().waitFor();
  await page.locator("#view-role").selectOption("member");
  await page.getByText("Your current role can inspect approvals but cannot approve or reject them.").waitFor();
  const pendingCard = page.locator("article.card", { hasText: "Pending" }).first();
  assert(await pendingCard.getByRole("button", { name: "Approve", exact: true }).isDisabled(), "member cannot approve");
  await shot("04-approvals-member-readonly");
  await page.locator("#view-role").selectOption("owner");
  step("E. approvals decide -> resolved -> member read-only");

  // F. Developers API keys
  await fresh("/developers/api-keys");
  await page.getByRole("button", { name: "Create API key" }).click();
  await dialog().waitFor();
  await dialog().getByRole("button", { name: "Create key" }).click();
  await dialog().getByText("Give this key a label").waitFor();
  await dialog().locator('input[placeholder="e.g. Growth backend"]').fill("Test integration");
  await dialog().locator("select.select-input").selectOption({ label: "Growth only" });
  await dialog().getByRole("button", { name: "Create key" }).click();
  const secretPanel = page.locator(".secret-reveal");
  await secretPanel.waitFor();
  assert(await secretPanel.getByText("Copy your secret key now").isVisible(), "key reveal panel");
  const secretCode = await secretPanel.locator("code").textContent();
  assert(secretCode.startsWith("sk_live_"), "secret format");
  await shot("05-api-key-reveal-once");
  await secretPanel.getByRole("button", { name: "I've stored this key" }).click();
  await secretPanel.waitFor({ state: "detached" });
  assert((await page.content()).includes(secretCode) === false, "secret removed from DOM after dismiss");
  const keyRow = page.locator("tbody tr", { hasText: "Test integration" });
  await keyRow.getByRole("button", { name: "Revoke" }).click();
  await dialog().getByRole("button", { name: "Revoke key" }).click();
  await page.locator(".toast", { hasText: "revoked." }).waitFor();
  await keyRow.waitFor({ state: "detached" });
  step("F1. API key create -> reveal once -> dismiss removes secret -> revoke");

  // F2. Developers webhooks
  await page.getByRole("tab", { name: "Webhooks" }).click();
  await page.waitForURL(/#\/developers\/webhooks/);
  await page.getByRole("button", { name: "Add endpoint" }).first().click();
  await dialog().waitFor();
  await dialog().getByRole("button", { name: "Add endpoint" }).click();
  await dialog().getByText("Enter a complete http(s) URL").waitFor();
  await dialog().locator('input[placeholder="https://hooks.example.com/agents"]').fill("https://hooks.example.com/agents");
  await dialog().getByRole("button", { name: "Add endpoint" }).click();
  await secretPanel.waitFor();
  assert(await secretPanel.getByText("Signing secret for “hooks.example.com”").isVisible(), "webhook derived name");
  await shot("06-webhook-secret-once");
  await secretPanel.getByRole("button", { name: "I've stored the signing secret" }).click();
  await secretPanel.waitFor({ state: "detached" });
  await page.getByText("hooks.example.com").first().waitFor();
  await page.getByRole("tab", { name: /Delivery logs/ }).click();
  await page.locator("tbody tr", { hasText: "del_9f2a" }).click();
  await page.getByRole("heading", { name: "Delivery detail" }).waitFor();
  await page.locator(".drawer").getByRole("button", { name: "Replay delivery" }).click();
  await dialog().waitFor();
  assert((await dialog().locator("h2").textContent()) === "Replay del_9f2a?", "replay confirm title");
  assert(await dialog().getByText("Possible duplicate effect.").isVisible(), "duplicate effect warning");
  await shot("07-webhook-replay-confirm");
  await dialog().getByRole("button", { name: "Replay delivery" }).click();
  await page.locator(".toast", { hasText: "queued for replay" }).waitFor();
  await page.locator(".drawer").getByText("Replayed", { exact: true }).first().waitFor();
  assert((await page.locator(".drawer").getByRole("button", { name: "Replay delivery" }).count()) === 0, "replayed delivery not replayable again");
  step("F2. webhook add derives name -> secret once -> inspect failed -> replay confirmation -> replayed");

  // G1. Account password + eye + API-key-only state
  await fresh("/settings/account");
  const currentPw = page.locator("#account-current-password");
  assert((await currentPw.getAttribute("type")) === "password", "password starts hidden");
  await page.getByRole("button", { name: "Show current password" }).click();
  assert((await currentPw.getAttribute("type")) === "text", "eye toggle reveals password");
  await page.getByRole("button", { name: "Hide current password" }).click();
  assert((await currentPw.getAttribute("type")) === "password", "eye toggle hides password");
  await page.getByRole("button", { name: "Change password" }).click();
  await page.getByRole("alert").filter({ hasText: "Enter your current password" }).waitFor();
  await page.locator("#account-current-password").fill("oldpassword1");
  await page.locator("#account-new-password").fill("short");
  await page.locator("#account-confirm-password").fill("short");
  await page.getByRole("button", { name: "Change password" }).click();
  await page.getByRole("alert").filter({ hasText: "at least 10 characters" }).waitFor();
  await page.locator("#account-new-password").fill("oldpassword1");
  await page.locator("#account-confirm-password").fill("oldpassword1");
  await page.getByRole("button", { name: "Change password" }).click();
  await page.getByRole("alert").filter({ hasText: "differs from the current password" }).waitFor();
  await page.locator("#account-new-password").fill("newpassword123");
  await page.locator("#account-confirm-password").fill("mismatch");
  await page.getByRole("button", { name: "Change password" }).click();
  await page.getByRole("alert").filter({ hasText: "do not match" }).waitFor();
  await page.locator("#account-confirm-password").fill("newpassword123");
  await page.getByRole("button", { name: "Change password" }).click();
  await page.getByText("Password updated.").waitFor();
  assert(
    await page.getByText("1 other session and 1 login key were signed out.").isVisible(),
    "password success reports revocation",
  );
  assert((await page.getByText("Safari on iPad").count()) === 0, "other session removed after password change");
  assert((await page.locator("#account-current-password").inputValue()) === "", "password fields cleared");
  await shot("08-password-changed");
  await page.getByRole("button", { name: "API-key-only session" }).click();
  await page.getByText("This session is authenticated with an API key.").waitFor();
  assert((await page.locator("#account-current-password").count()) === 0, "no password form in api-key-only session");
  await shot("09-account-api-key-only");
  step("G1. password validation -> eye toggle -> change success -> API-key-only state");

  // G2. Team invite
  await fresh("/settings/team");
  await page.getByRole("button", { name: "Invite member" }).click();
  await dialog().waitFor();
  await dialog().getByRole("button", { name: "Send invitation" }).click();
  await dialog().getByText("Enter a valid email address.").waitFor();
  await dialog().locator('input[type="email"]').fill("new.person@kasitek.example");
  await dialog().locator("select.select-input").selectOption("Operator");
  await dialog().getByRole("button", { name: "Send invitation" }).click();
  await page.locator(".toast", { hasText: "Invitation sent to new.person@kasitek.example" }).waitFor();
  const invitedRow = page.locator("tbody tr", { hasText: "new.person@kasitek.example" });
  await invitedRow.getByText("Invited · pending").waitFor();
  step("G2. team invite validation + pending invite");

  // G3. Providers connect key with eye toggle
  await fresh("/settings/providers");
  await page.locator(".muted-box", { hasText: "OpenRouter" }).getByRole("button", { name: "Connect provider" }).click();
  await dialog().waitFor();
  const providerKey = dialog().locator("#provider-api-key");
  assert((await providerKey.getAttribute("type")) === "password", "provider key hidden");
  await dialog().getByRole("button", { name: "Show api key" }).click();
  assert((await providerKey.getAttribute("type")) === "text", "provider key revealed");
  await providerKey.fill("sk-or-test-secret-1234");
  await dialog().getByRole("button", { name: "Save provider" }).click();
  await page.locator(".toast", { hasText: "OpenRouter saved." }).waitFor();
  const openRouterCard = page.locator(".muted-box", { hasText: "OpenRouter" });
  await openRouterCard.getByText("Connected").waitFor();
  assert(await openRouterCard.getByText("••••1234").isVisible(), "provider key shown masked");
  assert((await page.content()).includes("sk-or-test-secret-1234") === false, "raw provider key not in DOM");
  step("G3. provider connect -> eye toggle -> masked key only");

  // G4. Governance + System role sensitivity
  await fresh("/settings/governance");
  const policy = page.getByRole("checkbox", { name: "Require approval for external writes" });
  assert(await policy.isChecked(), "approval policy default on");
  await page.locator("label.toggle-row", { hasText: "Require approval for external writes" }).click();
  await page.locator(".toast", { hasText: "disabled." }).waitFor();
  assert(!(await policy.isChecked()), "policy toggled off");
  await page.locator("#view-role").selectOption("member");
  await page.getByText("Your current role can view governance settings but cannot change them.").waitFor();
  assert(await policy.isDisabled(), "member governance controls disabled");
  await shot("10-governance-member-readonly");
  await fresh("/settings/system");
  await page.locator("#view-role").selectOption("member");
  await page.getByText("System diagnostics require owner access.").waitFor();
  assert((await page.locator("details").count()) === 0, "member cannot open diagnostics");
  await page.locator("#view-role").selectOption("owner");
  await page.locator("details summary").click();
  await page.getByText("Runtime and console diagnostics").waitFor();
  assert(await page.getByText("Typed fixtures (no production calls)").isVisible(), "diagnostics content on demand");
  step("G4. governance + system role-sensitive controls");

  // H. Empty fixtures + onboarding, command palette, theme, sidebar, member agent restrictions
  await fresh("/agents");
  await page.locator("#fixture-mode").selectOption("empty");
  await page.getByRole("heading", { name: "Get your first agent live" }).waitFor();
  await shot("11-empty-first-run");
  assert(await page.getByText("Connect a model provider").isVisible(), "onboarding step 1");
  assert(await page.getByText("Test, then deploy").isVisible(), "onboarding step 3");
  await page.getByRole("button", { name: "Open providers" }).click();
  await page.waitForURL(/#\/settings\/providers/);
  await page.locator("#fixture-mode").selectOption("populated");
  await page.keyboard.press("Control+K");
  const palette = page.locator(".command-panel");
  await palette.waitFor();
  await palette.locator("input").fill("Campaign Strategist");
  await palette.locator(".command-item", { hasText: "Campaign Strategist" }).first().waitFor();
  await page.keyboard.press("Enter");
  await page.waitForURL(/#\/agents\/ag_campaign_strategist\/overview/);
  await page.keyboard.press("Control+K");
  await palette.waitFor();
  await page.keyboard.press("Escape");
  await palette.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  assert((await page.locator("html").getAttribute("data-theme")) === "dark", "dark theme applies");
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  assert(await page.locator(".console-shell.sidebar-collapsed").isVisible(), "sidebar collapses");
  await shot("12-dark-collapsed");
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  await page.locator("#view-role").selectOption("member");
  await page.getByRole("button", { name: "Agents", exact: true }).first().click();
  await page.waitForURL(/#\/agents$/);
  assert(await page.getByRole("button", { name: "New agent" }).isDisabled(), "member cannot create agent");
  await page.getByRole("button", { name: "Applications", exact: true }).first().click();
  await page.locator("#fixture-mode").selectOption("empty");
  await page.getByText("No applications connected").waitFor();
  await page.getByRole("button", { name: "Approvals", exact: true }).first().click();
  await page.getByText("No pending approvals").waitFor();
  await page.getByRole("button", { name: "Activity", exact: true }).first().click();
  await page.getByText("No runs yet").waitFor();
  await page.getByRole("button", { name: "API keys", exact: true }).first().click();
  await page.getByText("No API keys yet").waitFor();
  await page.getByRole("button", { name: "Webhooks", exact: true }).first().click();
  await page.getByText("No webhook endpoints").waitFor();
  await shot("13-empty-webhooks");
  step("H. empty fixtures -> command palette -> theme -> collapse -> member -> other empty states");

  // I. Copy details button with clipboard
  await page.locator("#fixture-mode").selectOption("populated");
  await fresh("/activity/run_8492");
  await page.getByRole("button", { name: "Copy details" }).click();
  await page.locator(".toast", { hasText: "Redacted run details copied." }).waitFor();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  assert(clip.includes('"runId": "run_8492"'), "clipboard contains redacted run details");
  assert(!clip.includes("@"), "no recipient addresses in copied details");
  step("I. copy redacted run details to clipboard");

  console.log(JSON.stringify({ ok: true, steps: log.length, errors }, null, 2));
  await browser.close();
  if (errors.length > 0) process.exitCode = 1;
})().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
