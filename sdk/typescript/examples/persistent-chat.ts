/**
 * Persistent chat example.
 *
 * Process 1 starts two independent chats and prints their IDs:
 *   AGENT_SERVER_URL=http://127.0.0.1:3100 AGENT_SERVER_API_KEY=... AGENT_ID=... \
 *     npx tsx sdk/typescript/examples/persistent-chat.ts
 *
 * Process 2 resumes either chat after a restart (no in-memory thread state):
 *   ... CHAT_ID=<id> npx tsx sdk/typescript/examples/persistent-chat.ts --resume
 */
import { randomUUID } from "node:crypto";
import { AgentServerClient } from "../src/index.js";

const baseUrl = process.env.AGENT_SERVER_URL ?? "http://127.0.0.1:3100";
const apiKey = process.env.AGENT_SERVER_API_KEY;
const agentId = process.env.AGENT_ID;
if (!apiKey || !agentId) {
  throw new Error("AGENT_SERVER_API_KEY and AGENT_ID are required");
}
const client = new AgentServerClient({ baseUrl, apiKey });

const resume = process.argv.includes("--resume");
if (resume) {
  const chatId = process.env.CHAT_ID;
  if (!chatId) throw new Error("CHAT_ID is required with --resume");
  const detail = await client.getChat(chatId);
  console.log(`resuming ${chatId}: ${detail.messages.length} messages`);
  const turn = await client.sendChatMessage(chatId, "Continue from this new process.", {
    clientRequestId: randomUUID(),
  });
  console.log(JSON.stringify({ chatId, turn }, null, 2));
  for await (const event of client.streamChatEvents(chatId, { lastEventId: "0" })) {
    if (event.type === "run.started" || event.type === "run.completed" || event.type === "run.failed") {
      console.log(event.id, event.type);
    }
    if (event.type === "run.completed" || event.type === "run.failed") break;
  }
  const after = await client.getChat(chatId, { limit: 50 });
  console.log(`final transcript: ${after.messages.map((message) => `${message.role}: ${message.content}`).join("\n")}`);
} else {
  const [first, second] = await Promise.all([
    client.createChat({
      agentId,
      message: "Chat A: remember that my project codename is Alpha.",
      clientRequestId: randomUUID(),
    }),
    client.createChat({
      agentId,
      message: "Chat B: list three useful launch checks.",
      clientRequestId: randomUUID(),
    }),
  ]);
  console.log(JSON.stringify({ chatA: first.sessionId, chatB: second.sessionId }, null, 2));
  const list = await client.listChats({ agentId });
  console.log(`saved chats: ${list.sessions.length}`);
  console.log(`resume instructions: CHAT_ID=${first.sessionId} ... --resume`);
}
