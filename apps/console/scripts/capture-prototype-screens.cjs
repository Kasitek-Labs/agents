#!/usr/bin/env node
/**
 * Capture light/dark/phone screenshots for all prototype routes (#126 Phase 1).
 *
 * Usage:
 *   pnpm --dir apps/console build
 *   pnpm --dir apps/console preview --host 127.0.0.1 --port 4173
 *   NODE_PATH=<repo>/node_modules node apps/console/scripts/capture-prototype-screens.cjs [baseUrl] [screenshotDir]
 *
 * Requires Playwright from the repository devDependencies.
 */
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const BASE = process.argv[2] || "http://127.0.0.1:4173";
const OUT = process.argv[3] || path.join(require("node:os").tmpdir(), "kasitek-console-screens");
fs.mkdirSync(OUT, { recursive: true });

const routes = [
  ["agents", "/#/agents"],
  ["agent-overview", "/#/agents/ag_campaign_strategist/playground"],
  ["agent-playground", "/#/agents/ag_campaign_strategist/playground"],
  ["agent-configure", "/#/agents/ag_campaign_strategist/configure"],
  ["agent-versions", "/#/agents/ag_campaign_strategist/versions"],
  ["activity", "/#/activity"],
  ["run-inspector", "/#/activity/run_8492"],
  ["operations", "/#/operations"],
  ["applications", "/#/applications"],
  ["application-detail", "/#/applications/app_field_manager"],
  ["approvals", "/#/approvals"],
  ["knowledge", "/#/knowledge"],
  ["workflows", "/#/workflows"],
  ["evaluations", "/#/evaluations"],
  ["usage", "/#/usage"],
  ["developers-quickstart", "/#/developers/quickstart"],
  ["developers-api-keys", "/#/developers/api-keys"],
  ["developers-webhooks", "/#/developers/webhooks"],
  ["developers-docs", "/#/developers/documentation"],
  ["settings-account", "/#/settings/account"],
  ["settings-team", "/#/settings/team"],
  ["settings-providers", "/#/settings/providers"],
  ["settings-governance", "/#/settings/governance"],
  ["settings-system", "/#/settings/system"],
];

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    colorScheme: "light",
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

  const results = [];
  for (const [name, route] of routes) {
    await page.goto(`${BASE}${route}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(150);
    const title = await page.title();
    const h1 = await page.locator("h1").first().textContent().catch(() => null);
    const file = path.join(OUT, `${name}.png`);
    await page.screenshot({ path: file, fullPage: true });
    results.push({ name, route, title, h1, file });
  }

  // Dark theme + narrow screenshots for key screens.
  const darkContext = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    colorScheme: "dark",
  });
  await darkContext.addInitScript(() => {
    window.localStorage.setItem("kasitek-console-theme", "dark");
  });
  const darkPage = await darkContext.newPage();
  darkPage.on("pageerror", (error) => errors.push(`dark pageerror: ${error.message}`));
  darkPage.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`dark console.error: ${msg.text()}`);
  });
  for (const [name, route] of [
    ["dark-agents", "/#/agents"],
    ["dark-playground", "/#/agents/ag_campaign_strategist/playground"],
    ["dark-run", "/#/activity/run_8492"],
    ["dark-settings-account", "/#/settings/account"],
  ]) {
    await darkPage.goto(`${BASE}${route}`, { waitUntil: "networkidle" });
    await darkPage.waitForTimeout(150);
    await darkPage.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
  }

  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "light",
    isMobile: true,
  });
  await mobileContext.addInitScript(() => {
    window.localStorage.setItem("kasitek-console-theme", "light");
  });
  const mobilePage = await mobileContext.newPage();
  mobilePage.on("pageerror", (error) => errors.push(`mobile pageerror: ${error.message}`));
  await mobilePage.goto(`${BASE}/#/agents`, { waitUntil: "networkidle" });
  await mobilePage.waitForTimeout(150);
  await mobilePage.screenshot({ path: path.join(OUT, "mobile-agents.png"), fullPage: true });
  const menuVisible = await mobilePage.locator(".mobile-menu-btn").isVisible();
  await mobilePage.locator(".mobile-menu-btn").click();
  await mobilePage.waitForTimeout(100);
  await mobilePage.screenshot({ path: path.join(OUT, "mobile-nav.png"), fullPage: false });
  await mobilePage.locator(".sidebar .nav-item", { hasText: "Applications" }).click();
  await mobilePage.waitForTimeout(150);
  const mobileHash = await mobilePage.evaluate(() => window.location.hash);
  await mobilePage.screenshot({ path: path.join(OUT, "mobile-applications.png"), fullPage: true });

  await mobilePage.goto(`${BASE}/#/agents/ag_campaign_strategist/playground`, { waitUntil: "networkidle" });
  await mobilePage.waitForTimeout(150);
  await mobilePage.screenshot({ path: path.join(OUT, "mobile-playground.png"), fullPage: true });

  console.log(JSON.stringify({ results, errors, menuVisible, mobileHash }, null, 2));
  await browser.close();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
