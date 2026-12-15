/**
 * Headless embedded-session example (AGT-27).
 *
 * A host backend mints a deployment-scoped browser token with its service
 * credentials, then any client (browser or headless) interacts using only
 * that scoped token: create a session on the bound deployment, send a
 * message, and follow committed events with cursor resume.
 *
 * Run against a local server:
 *   AGENTS_BASE_URL=http://127.0.0.1:3100 \
 *   AGENTS_API_KEY=dev-key \
 *   AGENTS_AGENT_ID=<agent-id> \
 *   AGENT_USER_ID=<end-user-principal> \
 *   npx tsx examples/embedded-headless.ts
 */
import { AgentServerClient, createBrowserClient } from "../src/index.js";

const baseUrl = process.env.AGENTS_BASE_URL ?? "http://127.0.0.1:3100";
const apiKey = process.env.AGENTS_API_KEY;
const agentId = process.env.AGENTS_AGENT_ID;
const principalId = process.env.AGENT_USER_ID;

if (!apiKey || !agentId || !principalId) {
  throw new Error("Set AGENTS_API_KEY, AGENTS_AGENT_ID and AGENT_USER_ID");
}

const backend = new AgentServerClient({ baseUrl, apiKey });
const minted = await backend.createEmbeddedSession({
  audience: "headless-example",
  allowedOrigins: ["http://127.0.0.1:3100"],
  principalId,
  agentId,
});
const token = minted.session.token;
if (!token) throw new Error("exchange did not return a token");

const client = createBrowserClient({ baseUrl, token });
const session = await client.createSession();
console.log(`session ${session.id} on deployment ${minted.session.deploymentId}`);

const stream = client.streamSessionEvents(session.id, {
  onEvent: (event) => {
    if (event.type === "run.completed") {
      console.log(`completed at cursor ${event.id}`);
      stream.close();
    }
  },
  onSnapshot: (snapshot) => console.log(`snapshot at ${snapshot.headCursor}`),
  onClose: (info) => console.log(`stream closed: ${info.reason}`),
});

await client.sendMessage(session.id, "Hello from the headless example");
await stream.done;
console.log(`final cursor ${stream.lastEventId}`);
