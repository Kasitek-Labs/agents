#!/usr/bin/env node
// Field Manager embed demo (AGT-31).
//
// Uses only published SDK entry points (@kasitek/agents-client server SDK +
// the browser-safe client it re-exports). A host backend mints a
// deployment-scoped browser token, the browser client registers the open_job
// frontend tool and exposes technician availability in a picker interaction,
// the user choice is submitted under revision control, and open_job opens an
// existing synthetic job locally — no final write (POST /jobs) ever happens.
//
// Setup: the Agents server must already have the end-user principal named by
// AGENT_USER_ID (application-owned identity lives in the host, not Agents).
//
//   AGENT_BASE_URL=http://127.0.0.1:3100 AGENT_API_KEY=... \
//   AGENT_USER_ID=<end-user-principal> node examples/field-manager/embed.mjs
import { AgentServerClient } from "@kasitek/agents-client";
import { createBrowserClient } from "@kasitek/agents-client/browser";
import { startFieldManagerBackend } from "./backend.mjs";

const baseUrl = process.env.AGENT_BASE_URL ?? "http://127.0.0.1:3100";
const apiKey = process.env.AGENT_API_KEY;
const userId = process.env.AGENT_USER_ID;
if (!apiKey) throw new Error("AGENT_API_KEY is required");
if (!userId) throw new Error("AGENT_USER_ID (application-owned end-user principal) is required");

const dispatchToken = "dispatch-token-a";
const backend = await startFieldManagerBackend({
  [dispatchToken]: { customerId: "customer-a", capabilities: ["availability:read", "job:create"] },
});

try {
  const backendClient = new AgentServerClient({ baseUrl, apiKey });

  // Dispatch agent: asks the user to pick a technician, then opens the job.
  const dispatch = await backendClient.createAgent("Dispatch", {
    instructions: "Coordinate field jobs for the signed-in customer.",
    model: { model: "deterministic" },
    tools: [
      {
        name: "ask_user",
        description: "Ask the user to pick a technician slot",
        kind: "custom",
        interaction: true,
        inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
      },
      {
        name: "open_job",
        description: "Open an existing job in the host app",
        kind: "custom",
        frontend: true,
        inputSchema: {
          type: "object",
          required: ["jobId"],
          properties: { jobId: { type: "string" } },
        },
      },
    ],
  });
  const deployed = await backendClient.deploy(dispatch.id);

  // Host backend mints the deployment-scoped browser token (no key in browser).
  const minted = await backendClient.createEmbeddedSession({
    audience: "field-manager",
    allowedOrigins: ["http://127.0.0.1:3100"],
    principalId: userId,
    deploymentId: deployed.id,
  });
  const browser = createBrowserClient({ baseUrl, token: minted.session.token });

  await browser.registerFrontendTools({
    audience: "field-manager",
    tools: [
      {
        name: "open_job",
        description: "Open a job",
        inputSchema: {
          type: "object",
          required: ["jobId"],
          properties: { jobId: { type: "string" } },
        },
      },
    ],
    stateKeys: [{ key: "region", versions: [1] }],
  });

  // Expose availability: the host reads slots from its own backend and offers
  // them in the picker. This demo performs no job write.
  const availabilityResponse = await fetch(`${backend.baseUrl}/availability?customerId=customer-a`, {
    headers: { authorization: `Bearer ${dispatchToken}` },
  });
  const availability = await availabilityResponse.json();
  const technicians = availability.slots.map((slot) => ({ id: slot.id, label: slot.technician }));

  const session = await browser.createSession();
  const interaction = await backendClient.createInteraction({
    sessionId: session.id,
    kind: "selection",
    prompt: "Choose a technician",
    component: {
      name: "technician-picker",
      version: 1,
      props: { technicians },
    },
    responderPrincipalId: userId,
  });

  // Close-and-return: dropping the pending view and refetching resumes the
  // same request at the same revision.
  await browser.listPendingInteractions(session.id);
  const resumed = await browser.getInteraction(interaction.interaction.id);
  const receipt = await browser.respondToInteraction(resumed.id, resumed.revision, {
    choice: technicians[0].id,
  });

  // Opening the existing synthetic job happens entirely host-side.
  const opened = { jobId: receipt.response.choice, status: "opened-in-host-app" };

  console.log(
    JSON.stringify(
      {
        ok: receipt.status === "responded" && opened.status === "opened-in-host-app",
        agentId: dispatch.id,
        deploymentId: minted.session.deploymentId,
        sessionId: session.id,
        interactionId: interaction.interaction.id,
        receipt,
        opened,
        backend: {
          calls: backend.calls.length,
          jobWrites: backend.calls.filter((c) => c.method === "POST" && c.path === "/jobs").length,
          jobsCreated: backend.jobs.size,
        },
      },
      null,
      2,
    ),
  );
} finally {
  await backend.close();
}
