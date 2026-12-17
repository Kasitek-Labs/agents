/**
 * Headless Memory records example (MEM-21).
 *
 * Requires an admin or principal with memory:write/read/forget grants, plus a
 * registered memory store and published category version. Run:
 *   AGENTS_BASE_URL=http://127.0.0.1:3100 AGENTS_API_KEY=dev-key \
 *   AGENTS_MEMORY_STORE_ID=<store-id> npx tsx examples/memory-records.ts
 */
import { AgentServerClient } from "../src/index.js";

const storeId = process.env.AGENTS_MEMORY_STORE_ID;
if (!storeId) throw new Error("Set AGENTS_MEMORY_STORE_ID");
const client = new AgentServerClient({
  baseUrl: process.env.AGENTS_BASE_URL ?? "http://127.0.0.1:3100",
  apiKey: process.env.AGENTS_API_KEY ?? "dev-key",
});
const subject = { type: "customer", id: "c42" };
const remembered = await client.rememberMemoryRecord(
  {
    storeId,
    subject,
    categoryId: "appointment-preferences",
    key: "preferred-slot",
    value: { weekday: "friday", period: "morning", timeZone: "Africa/Johannesburg" },
    source: { type: "conversation-event", id: "evt-1" },
  },
  { idempotencyKey: "example-remember-1" },
);
const id = String(remembered.receipt.id);
const recalled = await client.recallMemory({ storeId, subject, text: "morning" });
const corrected = await client.correctMemoryRecord(
  id,
  { value: { weekday: "friday", period: "afternoon", timeZone: "Africa/Johannesburg" }, source: { type: "conversation-event", id: "evt-2" } },
  { ifMatch: "g1.r1", idempotencyKey: "example-correct-1" },
);
const deleted = await client.forgetMemoryRecord(id, {
  ifMatch: `g${corrected.receipt.generation}.r${corrected.receipt.revision}`,
  idempotencyKey: "example-forget-1",
});
const activity = await client.listMemoryActivity({ storeId, recordId: id });
console.log({ remembered: remembered.receipt, recalled: recalled.items.length, deleted: deleted.receipt.status, activity: activity.activity.length });
