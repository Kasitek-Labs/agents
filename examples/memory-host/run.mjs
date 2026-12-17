#!/usr/bin/env node
// Standalone memory host walkthrough (MEM-25).
//
// The host backend talks to Agents only through @kasitek/agents-client. This
// sample expects an admin/operator to have registered a memory store, published
// the category and created an agent bound to it. Configure:
//   AGENT_BASE_URL, AGENT_API_KEY, AGENT_MEMORY_STORE_ID,
//   AGENT_MEMORY_CATEGORY_ID (default appointment-preferences),
//   AGENT_MEMORY_AGENT_ID (optional; enables the temporary-session probe)
import { AgentServerClient } from "@kasitek/agents-client";
import { startMemoryHost } from "./backend.mjs";

const baseUrl = process.env.AGENT_BASE_URL ?? "http://127.0.0.1:3100";
const apiKey = process.env.AGENT_API_KEY;
const storeId = process.env.AGENT_MEMORY_STORE_ID;
if (!apiKey || !storeId) throw new Error("AGENT_API_KEY and AGENT_MEMORY_STORE_ID are required");
const categoryId = process.env.AGENT_MEMORY_CATEGORY_ID ?? "appointment-preferences";
const agentId = process.env.AGENT_MEMORY_AGENT_ID;
const tenantId = process.env.AGENT_MEMORY_TENANT_ID ?? "tenant-a";

const admin = new AgentServerClient({ baseUrl, apiKey });
const source = { type: "host-example", id: `run-${Date.now()}` };
const key = "preferred-slot";

async function remember(subjectId, weekday) {
  const value = { weekday, period: "morning", timeZone: "Africa/Johannesburg" };
  const result = await admin.rememberMemoryRecord(
    {
      storeId,
      subject: { type: "customer", id: subjectId },
      categoryId,
      key,
      value,
      source,
    },
    { idempotencyKey: `example-${subjectId}-${Date.now()}`, workspaceTenantId: tenantId },
  );
  return result.receipt;
}

const fridayReceipt = await remember("host-c42", "friday");
await remember("host-c43", "monday");

const workspaces = {
  growth: { tenantId, principalId: "growth-user" },
  agency: { tenantId, principalId: "agency-user" },
  denied: { tenantId, principalId: "limited-user" },
};
const subjects = {
  [`${tenantId}:growth-user`]: { type: "customer", id: "host-c42" },
  [`${tenantId}:agency-user`]: { type: "customer", id: "host-c43" },
  [`${tenantId}:limited-user`]: { type: "customer", id: "host-c42" },
};

const host = startMemoryHost({
  apiKey,
  baseUrl,
  storeId,
  categoryId,
  agentId,
  memoryPermission: (workspace) => workspace.principalId !== "limited-user",
  resolveSubject: (workspace) => subjects[`${workspace.tenantId}:${workspace.principalId}`] ?? null,
});
await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
const address = host.address();
const hostUrl = `http://127.0.0.1:${address.port}`;

async function hostRequest(workspaceName, method, path, body) {
  const workspace = workspaces[workspaceName];
  const response = await fetch(`${hostUrl}${path}`, {
    method,
    headers: {
      "x-workspace-tenant": workspace.tenantId,
      "x-workspace-principal": workspace.principalId,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await response.json();
  return { status: response.status, body: json };
}

let displayedWorkspace = "growth";
let displayed = await hostRequest(displayedWorkspace, "GET", "/memory");
const growthText = JSON.stringify(displayed.body);
const growthVisible = growthText.includes("friday") && !growthText.includes("monday");

// A workspace switch clears the local result before the new workspace loads.
displayedWorkspace = "agency";
displayed = null;
const clearedBeforeLoad = displayed === null;
const agency = await hostRequest(displayedWorkspace, "GET", "/memory");
const agencyText = JSON.stringify(agency.body);
const agencyVisible = agencyText.includes("monday") && !agencyText.includes("friday");
const denied = await hostRequest("denied", "GET", "/memory");

const corrected = await hostRequest("growth", "PATCH", `/memory/${encodeURIComponent(fridayReceipt.id)}/correct`, {
  value: { weekday: "tuesday", period: "morning", timeZone: "Africa/Johannesburg" },
  sourceType: "host-user-edit",
  sourceId: "walkthrough-correction",
  expectedVersion: `g${fridayReceipt.generation}.r${fridayReceipt.revision}`,
});
const stale = await hostRequest("growth", "PATCH", `/memory/${encodeURIComponent(fridayReceipt.id)}/correct`, {
  value: { weekday: "wednesday", period: "morning", timeZone: "Africa/Johannesburg" },
  sourceType: "host-user-edit",
  sourceId: "stale-tab",
  expectedVersion: `g${fridayReceipt.generation}.r${fridayReceipt.revision}`,
});
const afterCorrection = await hostRequest("growth", "GET", "/memory?q=morning");

let temporary = null;
if (agentId) {
  temporary = await hostRequest("growth", "POST", "/session", { temporary: true });
}

const result = {
  workspace: displayedWorkspace,
  clearedBeforeLoad,
  growthVisible,
  agencyVisible,
  deniedStatus: denied.status,
  deniedHasData: JSON.stringify(denied.body).includes("friday"),
  correctedStatus: corrected.status,
  staleStatus: stale.status,
  correctedVisible: JSON.stringify(afterCorrection.body).includes("tuesday"),
  temporarySessionStatus: temporary?.status ?? "not run (set AGENT_MEMORY_AGENT_ID)",
  temporaryFlag: temporary?.body?.temporary ?? null,
};
await new Promise((resolve) => host.close(resolve));
console.log(JSON.stringify(result, null, 2));
if (
  !growthVisible ||
  !agencyVisible ||
  denied.status !== 403 ||
  result.deniedHasData ||
  corrected.status !== 200 ||
  stale.status !== 409 ||
  !result.correctedVisible ||
  (temporary && (temporary.status !== 201 || temporary.body.temporary !== true))
) {
  process.exitCode = 1;
}
