/**
 * Minimal custom website client using only the Agent Server URL and the
 * website channel's public key (no management API key, no widget script).
 *
 *   AGENT_SERVER_URL=http://127.0.0.1:3100 \
 *   PUBLIC_KEY=wk_... \
 *   npx tsx sdk/typescript/examples/public-custom-client.ts
 */
import { createPublicWebsiteClient } from "../src/public-client.js";

const baseUrl = process.env.AGENT_SERVER_URL ?? "http://127.0.0.1:3100";
const publicKey = process.env.PUBLIC_KEY;
if (!publicKey) throw new Error("PUBLIC_KEY is required");

const client = createPublicWebsiteClient({ baseUrl, publicKey });

const config = await client.getConfig();
console.log(`appearance: ${config.appearance.title} (available: ${config.available})`);

// In a browser, set the Origin header by serving this from an allowed origin.
const session = await client.startSession();
console.log(`started session ${session.sessionId}; token expires at ${session.expiresAt}`);

const history = await client.getHistory();
console.log(`history: ${history.messages.length} messages`);

const stream = client.streamEvents({
  onResync: async () => {
    // Cursor expired: reload visitor-visible history before continuing.
    const fresh = await client.getHistory();
    console.log(`resynced ${fresh.messages.length} messages`);
  },
  onEvent: (event) => {
    if (event.type === "text.delta") process.stdout.write(event.data.delta);
    if (event.type === "run.completed") {
      console.log(`\ncompleted ${event.data.runId}`);
    }
    if (event.type === "run.failed") {
      console.log(`\nfailed ${event.data.runId}: ${event.data.message}`);
      stream.close();
    }
  },
  onClose: (info) => console.log(`stream closed: ${info.reason}`),
});

try {
  const accepted = await client.sendMessage("Hello from the custom client", {
    clientRequestId: crypto.randomUUID(),
  });
  console.log(`accepted run ${accepted.runId}`);
  await stream.done;
} catch (error) {
  if (error instanceof Error && "expired" in error && (error as { expired?: boolean }).expired) {
    console.log("Session expired; start a new chat to continue.");
  } else {
    throw error;
  }
} finally {
  stream.close();
}
