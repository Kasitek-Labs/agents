// Deterministic synthetic Field Manager backend for hosting qualification (AGT-54).
//
// The harness may start this in-process for Community self-hosted runs, or a
// hosted test environment may supply an external fixture URL with the same
// HTTP contract. Business endpoints authenticate independently and expose a
// stats endpoint used only to verify domain-write receipts.
import { createServer } from "node:http";

export const QUALIFICATION_SLOTS = {
  "customer-a": [
    { id: "slot-a1", technician: "Ada Lovelace", expiresAt: "2026-12-20T09:00:00.000Z" },
    { id: "slot-a2", technician: "Grace Hopper", expiresAt: "2026-12-20T11:00:00.000Z" },
  ],
};

export async function startQualificationBackend(options = {}) {
  const fixtureToken = options.fixtureToken ?? "qualification-fixture-token";
  const statsToken = options.statsToken ?? fixtureToken;
  const tokens = options.tokens ?? {
    [fixtureToken]: {
      customerId: "customer-a",
      capabilities: ["availability:read", "job:create"],
    },
  };
  const calls = [];
  const jobs = new Map();
  const idempotencyResults = new Map();
  const stats = {
    committedJobs: 0,
    providerReceipts: 0,
    providerWrites: 0,
    availabilityReads: 0,
    deduplicatedWrites: 0,
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const authorization = String(request.headers.authorization ?? "");
    const token = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";

    if (url.pathname === "/health") {
      send(200, { ok: true, service: "qualification-fixture" });
      return;
    }
    if (url.pathname === "/__stats") {
      const supplied = String(request.headers["x-qualification-stats-token"] ?? "");
      if (supplied !== statsToken) {
        send(401, { error: "unauthorized" });
        return;
      }
      send(200, {
        ...stats,
        committedJobs: jobs.size,
        idempotencyKeys: idempotencyResults.size,
        jobs: [...jobs.values()],
        calls: calls.slice(-50),
      });
      return;
    }
    if (url.pathname === "/__reset" && request.method === "POST") {
      if (String(request.headers["x-qualification-stats-token"] ?? "") !== statsToken) {
        send(401, { error: "unauthorized" });
        return;
      }
      calls.length = 0;
      jobs.clear();
      idempotencyResults.clear();
      stats.committedJobs = 0;
      stats.providerReceipts = 0;
      stats.providerWrites = 0;
      stats.availabilityReads = 0;
      stats.deduplicatedWrites = 0;
      send(200, { ok: true });
      return;
    }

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
      stats.availabilityReads += 1;
      record(200, { customerId });
      send(200, { slots: QUALIFICATION_SLOTS[customerId] ?? [] });
      return;
    }

    if (url.pathname === "/jobs" && request.method === "POST") {
      stats.providerWrites += 1;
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
      const validSlot = (QUALIFICATION_SLOTS[customerId] ?? []).some((slot) => slot.id === slotId);
      if (!validSlot) {
        record(409, { customerId, slotId });
        send(409, { error: "slot no longer available" });
        return;
      }
      const idempotencyKey = String(
        request.headers["idempotency-key"] ?? request.headers["x-idempotency-key"] ?? "",
      );
      if (idempotencyKey && idempotencyResults.has(idempotencyKey)) {
        stats.deduplicatedWrites += 1;
        const existing = idempotencyResults.get(idempotencyKey);
        record(200, { customerId, slotId, deduplicated: true, jobId: existing.jobId });
        send(200, { ...existing, deduplicated: true });
        return;
      }
      const nextNumber = jobs.size + 1;
      const job = {
        jobId: `job-${nextNumber}`,
        slotId,
        customerId,
        status: "scheduled",
      };
      jobs.set(job.jobId, job);
      if (idempotencyKey) idempotencyResults.set(idempotencyKey, job);
      stats.committedJobs = jobs.size;
      stats.providerReceipts += 1;
      record(201, { customerId, slotId, jobId: job.jobId });
      send(201, job);
      return;
    }

    record(404);
    send(404, { error: "not found" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    fixtureToken,
    statsToken,
    calls,
    jobs,
    async stats() {
      const response = await fetch(`http://127.0.0.1:${address.port}/__stats`, {
        headers: { "x-qualification-stats-token": statsToken },
      });
      if (!response.ok) throw new Error(`fixture stats returned HTTP ${response.status}`);
      return response.json();
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
