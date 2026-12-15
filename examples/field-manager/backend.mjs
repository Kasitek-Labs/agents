// Synthetic Field Manager backend for the AGT-13 shared-application proof.
//
// The backend independently authenticates every call: the bearer token maps
// to one customer and a capability set, availability reads are scoped to
// that customer, and job creation requires the job:create capability plus a
// slot that still belongs to the customer. Agents-side grants (AGT-08/09)
// and this backend check are independent layers.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

export const FIELD_MANAGER_SLOTS = {
  "customer-a": [
    { id: "slot-a1", technician: "Ada Lovelace", expiresAt: "2026-12-20T09:00:00.000Z" },
    { id: "slot-a2", technician: "Grace Hopper", expiresAt: "2026-12-20T11:00:00.000Z" },
  ],
  "customer-b": [
    { id: "slot-b1", technician: "Alan Kay", expiresAt: "2026-12-21T09:00:00.000Z" },
  ],
};

export function startFieldManagerBackend(tokens) {
  const calls = [];
  const jobs = new Map();
  const byIdempotencyKey = new Map();

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === "/health") {
      send(200, { ok: true });
      return;
    }
    const authorization = String(request.headers.authorization ?? "");
    const token = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
    const identity = tokens[token];
    const record = (status, extra = {}) => {
      calls.push({
        method: request.method,
        path: url.pathname,
        status,
        tokenCustomerId: identity?.customerId ?? null,
        ...extra,
      });
    };
    if (!identity) {
      record(401);
      send(401, { error: "unauthorized" });
      return;
    }

    if (url.pathname === "/availability" && request.method === "GET") {
      const customerId = url.searchParams.get("customerId") ?? "";
      if (customerId !== identity.customerId) {
        record(403, { customerId });
        send(403, { error: "customer mismatch" });
        return;
      }
      record(200, { customerId });
      send(200, { slots: FIELD_MANAGER_SLOTS[customerId] ?? [] });
      return;
    }

    if (url.pathname === "/jobs" && request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        record(400);
        send(400, { error: "invalid json" });
        return;
      }
      const { slotId, customerId } = body;
      if (!identity.capabilities.includes("job:create")) {
        record(403, { customerId, slotId });
        send(403, { error: "missing capability job:create" });
        return;
      }
      if (customerId !== identity.customerId) {
        record(403, { customerId, slotId });
        send(403, { error: "customer mismatch" });
        return;
      }
      const validSlot = (FIELD_MANAGER_SLOTS[customerId] ?? []).some((slot) => slot.id === slotId);
      if (!validSlot) {
        record(409, { customerId, slotId });
        send(409, { error: "slot no longer available" });
        return;
      }
      const idempotencyKey = String(request.headers["idempotency-key"] ?? request.headers["x-idempotency-key"] ?? "");
      if (idempotencyKey && byIdempotencyKey.has(idempotencyKey)) {
        record(200, { customerId, slotId, deduplicated: true });
        send(200, byIdempotencyKey.get(idempotencyKey));
        return;
      }
      const job = { jobId: `job-${randomUUID().slice(0, 8)}`, slotId, customerId, status: "scheduled" };
      jobs.set(job.jobId, job);
      if (idempotencyKey) byIdempotencyKey.set(idempotencyKey, job);
      record(201, { customerId, slotId, jobId: job.jobId });
      send(201, job);
      return;
    }

    record(404);
    send(404, { error: "not found" });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${address.port}`,
        calls,
        jobs,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
