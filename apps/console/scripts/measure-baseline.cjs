#!/usr/bin/env node
/**
 * Reproducible baseline measurement for the React console prototype.
 *
 * Usage:
 *   pnpm --dir apps/console build
 *   pnpm --dir apps/console preview --host 127.0.0.1 --port 4173
 *   NODE_PATH=<repo>/node_modules node apps/console/scripts/measure-baseline.cjs http://127.0.0.1:4173
 *
 * Requires Playwright (declared in the repository root devDependencies). The
 * script has no other dependencies and does not touch application state.
 */
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const BASE = process.argv[2] || "http://127.0.0.1:4173";
const ROOT = path.resolve(__dirname, "../../..");
const DIST = path.join(ROOT, "apps/console/dist");
const ITERATIONS = Number(process.env.MEASURE_ITERATIONS || 5);

function gzipBytes(buffer) {
  return zlib.gzipSync(buffer).length;
}

function sizeRow(name, filePath) {
  const buffer = fs.readFileSync(filePath);
  return {
    name,
    path: path.relative(ROOT, filePath),
    bytes: buffer.length,
    gzipBytes: /\.(js|css|html|json)$/.test(filePath) ? gzipBytes(buffer) : null,
  };
}

function distAssets() {
  const rows = [];
  const indexPath = path.join(DIST, "index.html");
  if (fs.existsSync(indexPath)) rows.push(sizeRow("dist/index.html", indexPath));
  const assetsDir = path.join(DIST, "assets");
  if (fs.existsSync(assetsDir)) {
    for (const file of fs.readdirSync(assetsDir).sort()) {
      if (file.endsWith(".map")) continue;
      rows.push(sizeRow(`dist/assets/${file}`, path.join(assetsDir, file)));
    }
  }
  return rows;
}

function legacyAssets() {
  const files = [
    ["ui/index.html", path.join(ROOT, "ui/index.html")],
    ["ui/app.js", path.join(ROOT, "ui/app.js")],
    ["ui/styles.css", path.join(ROOT, "ui/styles.css")],
    ["ui/vendor/purify.min.js", path.join(ROOT, "ui/vendor/purify.min.js")],
    ["ui/vendor/marked.umd.js", path.join(ROOT, "ui/vendor/marked.umd.js")],
  ];
  return files
    .filter(([, filePath]) => fs.existsSync(filePath))
    .map(([name, filePath]) => sizeRow(name, filePath));
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return null;
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

async function main() {
  const { chromium } = require("playwright");
  const browser = await chromium.launch();
  const coldRuns = [];

  for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      colorScheme: "light",
    });
    await context.addInitScript(() => {
      window.localStorage.setItem("kasitek-console-theme", "light");
      window.__consoleUsableAt = null;
      const checkUsable = () => {
        if (
          window.__consoleUsableAt === null &&
          document.querySelector("h1") &&
          document.querySelectorAll("tbody tr").length > 0
        ) {
          window.__consoleUsableAt = Math.round(performance.now());
        }
      };
      const observer = new MutationObserver(checkUsable);
      document.addEventListener("DOMContentLoaded", () => {
        observer.observe(document.documentElement, { childList: true, subtree: true });
        checkUsable();
      });
    });
    const page = await context.newPage();
    const requests = [];
    page.on("request", (request) => {
      if (!request.url().startsWith("data:")) requests.push(new URL(request.url()).pathname);
    });
    const started = performance.now();
    await page.goto(`${BASE}/#/agents`, { waitUntil: "commit" });
    await page.getByRole("heading", { level: 1, name: "Agents" }).waitFor();
    await page.locator("tbody tr").first().waitFor();
    const watcherWaitMs = Math.round(performance.now() - started);
    await page.waitForLoadState("load").catch(() => {});
    const metrics = await page.evaluate(() => {
      const navigation = performance.getEntriesByType("navigation")[0];
      const resources = performance.getEntriesByType("resource").map((entry) => ({
        name: entry.name.split("/").pop(),
        transferSize: entry.transferSize,
        decodedBodySize: entry.decodedBodySize,
      }));
      return {
        domContentLoadedMs: Math.round(navigation?.domContentLoadedEventEnd ?? 0),
        loadMs: Math.round(navigation?.loadEventEnd ?? 0),
        usableMs: window.__consoleUsableAt ?? Math.round(performance.now()),
        resources,
      };
    });
    coldRuns.push({
      ...metrics,
      watcherWaitMs,
      requestCount: requests.length,
      requests,
    });
    await context.close();
  }

  // Large-list fixture measurement (250 deterministic agents).
  const largeContext = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: "light" });
  await largeContext.addInitScript(() => {
    window.localStorage.setItem("kasitek-console-theme", "light");
  });
  const largePage = await largeContext.newPage();
  await largePage.goto(`${BASE}/#/agents`, { waitUntil: "networkidle" });
  const switchStart = performance.now();
  await largePage.locator("#fixture-mode").selectOption("large");
  await largePage.waitForFunction(() => document.querySelectorAll("tbody tr").length === 250);
  const largeRenderMs = Math.round(performance.now() - switchStart);

  const searchInput = largePage.getByRole("textbox", { name: "Search agents" });
  const searchStart = performance.now();
  await searchInput.fill("Campaign Strategist 216");
  await largePage.waitForFunction(() => document.querySelectorAll("tbody tr").length === 1);
  const searchMs = Math.round(performance.now() - searchStart);
  const searchMatchText = await largePage.locator("tbody tr").first().innerText();

  await searchInput.fill("");
  await largePage.waitForFunction(() => document.querySelectorAll("tbody tr").length === 250);
  const projectStart = performance.now();
  await largePage.getByRole("button", { name: /^Growth/ }).click();
  await largePage.waitForFunction(() => document.querySelectorAll("tbody tr").length === 100);
  const projectFilterMs = Math.round(performance.now() - projectStart);
  const projectRows = await largePage.locator("tbody tr").count();

  const largeResults = {
    fixture: "fixture mode = large · 250 deterministic agents",
    fullListRenderMs: largeRenderMs,
    searchToOneResultMs: searchMs,
    searchQuery: "Campaign Strategist 216",
    searchResult: searchMatchText.split("\n").filter(Boolean).slice(0, 2).join(" · "),
    projectFilterTo100Ms: projectFilterMs,
    growthProjectRows: projectRows,
  };
  await largeContext.close();

  const result = {
    measuredAt: new Date().toISOString(),
    base: BASE,
    iterations: ITERATIONS,
    legacyAssets: legacyAssets(),
    prototypeDistAssets: distAssets(),
    coldDirectory: {
      usableMs: coldRuns.map((run) => run.usableMs),
      medianUsableMs: Math.round(median(coldRuns.map((run) => run.usableMs))),
      minUsableMs: Math.min(...coldRuns.map((run) => run.usableMs)),
      maxUsableMs: Math.max(...coldRuns.map((run) => run.usableMs)),
      loadMs: coldRuns.map((run) => run.loadMs),
      requestCounts: coldRuns.map((run) => run.requestCount),
      requests: coldRuns[0]?.requests ?? [],
      resources: coldRuns[0]?.resources ?? [],
    },
    largeFixture: largeResults,
    streaming: {
      status: "deferred-until-transport",
      budget: {
        eventToPaintP95Ms: 150,
        duplicateRenderedEventsAfterReconnect: 0,
        missedEventsAfterReconnect: 0,
      },
      procedure:
        "Replay a deterministic 500-event fixture stream (20 ms cadence) through the shared stream abstraction once Phase 3 transport lands; record p50/p95 event-to-paint, duplicate rendered events after reconnect and recovered events. Until then, record 'not yet measured' rather than a fixture claim.",
    },
  };
  console.log(JSON.stringify(result, null, 2));
  await browser.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
