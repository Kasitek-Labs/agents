// Synthetic Procurement backend for the Plan 8 AGT-55 second-application proof.
//
// This fixture intentionally imports only Node.js built-ins and never imports
// Agents internals. The host owns authentication, customer scoping, inventory,
// quote previews and purchase deduplication; Agents-side grants and this
// backend's capability checks are independent layers.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

export const PROCUREMENT_CATALOG = {
  "customer-p": [
    { id: "item-a", name: "Widget A", unitPrice: 42, available: 5 },
    { id: "item-b", name: "Widget B", unitPrice: 17.5, available: 3 },
  ],
  "customer-q": [
    { id: "item-q", name: "Gadget Q", unitPrice: 99, available: 1 },
  ],
};

const readCapabilities = new Set(["procurement:read", "inventory:read"]);
const writeCapability = "procurement:request";

export function startProcurementBackend(tokens) {
  const calls = [];
  const quotes = new Map();
  const orders = new Map();
  const byIdempotencyKey = new Map();

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === "/health") {
      send(200, { ok: true, application: "procurement" });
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
    const capabilities = new Set(identity.capabilities ?? []);
    const canRead = [...readCapabilities].some((capability) => capabilities.has(capability));

    if (url.pathname === "/inventory" && request.method === "GET") {
      const customerId = url.searchParams.get("customerId") ?? "";
      if (!canRead || customerId !== identity.customerId) {
        record(403, { customerId });
        send(403, { error: "customer or capability mismatch" });
        return;
      }
      const query = (url.searchParams.get("query") ?? "").toLowerCase();
      const items = (PROCUREMENT_CATALOG[customerId] ?? []).filter((item) =>
        item.name.toLowerCase().includes(query),
      );
      record(200, { customerId });
      send(200, { items });
      return;
    }

    if (request.method === "POST" && (url.pathname === "/preview" || url.pathname === "/purchase-requests")) {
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
      const { customerId, itemId, quantity } = body;
      if (customerId !== identity.customerId) {
        record(403, { customerId, itemId });
        send(403, { error: "customer mismatch" });
        return;
      }
      const item = (PROCUREMENT_CATALOG[customerId] ?? []).find((entry) => entry.id === itemId);
      if (!item) {
        record(404, { customerId, itemId });
        send(404, { error: "item not found" });
        return;
      }
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > item.available) {
        record(422, { customerId, itemId });
        send(422, { error: "quantity unavailable" });
        return;
      }

      if (url.pathname === "/preview") {
        if (!canRead) {
          record(403, { customerId, itemId });
          send(403, { error: "missing read capability" });
          return;
        }
        const previewId = `quote-${randomUUID().slice(0, 8)}`;
        const quote = {
          previewId,
          itemId,
          quantity,
          unitPrice: item.unitPrice,
          total: Math.round(item.unitPrice * quantity * 100) / 100,
          currency: "USD",
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          customerId,
        };
        quotes.set(previewId, quote);
        record(200, { customerId, itemId, previewId });
        send(200, {
          previewId: quote.previewId,
          itemId: quote.itemId,
          quantity: quote.quantity,
          unitPrice: quote.unitPrice,
          total: quote.total,
          currency: quote.currency,
          expiresAt: quote.expiresAt,
        });
        return;
      }

      if (!capabilities.has(writeCapability)) {
        record(403, { customerId, itemId });
        send(403, { error: "missing capability procurement:request" });
        return;
      }
      const previewId = String(body.previewId ?? "");
      const quote = quotes.get(previewId);
      if (
        !quote ||
        quote.customerId !== customerId ||
        quote.itemId !== itemId ||
        quote.quantity !== quantity
      ) {
        record(409, { customerId, itemId, previewId });
        send(409, { error: "quote is missing, stale or mismatched" });
        return;
      }
      const idempotencyKey = String(
        request.headers["idempotency-key"] ?? request.headers["x-idempotency-key"] ?? "",
      );
      if (idempotencyKey && byIdempotencyKey.has(idempotencyKey)) {
        const existing = byIdempotencyKey.get(idempotencyKey);
        record(200, { customerId, itemId, orderId: existing.orderId, deduplicated: true, idempotencyKey });
        send(200, existing);
        return;
      }
      const order = {
        orderId: `order-${randomUUID().slice(0, 8)}`,
        status: "requested",
        previewId,
        itemId,
        quantity,
        total: quote.total,
        currency: quote.currency,
        customerId,
      };
      orders.set(order.orderId, order);
      if (idempotencyKey) byIdempotencyKey.set(idempotencyKey, order);
      record(201, { customerId, itemId, orderId: order.orderId, idempotencyKey });
      send(201, {
        orderId: order.orderId,
        status: order.status,
        previewId: order.previewId,
      });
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
        orders,
        listQuotes: () => [...quotes.values()],
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
