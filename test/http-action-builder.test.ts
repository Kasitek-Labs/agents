import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createScriptedModelAdapter,
  type ModelRequest,
  type ToolExecutionContext,
} from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  buildMappedHttpRequest,
  compileHttpActionDraft,
  extractPathPlaceholders,
  extractValueByPath,
  fieldsFromInputSchema,
  generateInputSchemaFromFields,
  previewHttpActionRequest,
  projectHttpResponse,
  validateHttpActionInputs,
  validateSimpleJsonSchema,
  type HttpActionDraft,
} from "../packages/core/src/http-action-builder.js";
import { executeHttpTool, HttpToolError } from "../packages/core/src/http-tools.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import type {
  HttpActionInputField,
  HttpActionSpec,
  ToolConfig,
} from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for HTTP action builder tests");

const INVENTORY_BEARER_TOKEN = "inventory_bearer_marker_741852";

interface RecordedRequest {
  method: string;
  path: string;
  search: string;
  query: Record<string, string>;
  headers: IncomingMessage["headers"];
  body: string;
}

let db: Database;
let app: FastifyInstance;
let mockServer: ReturnType<typeof createServer>;
let mockBaseUrl = "";
const seen: RecordedRequest[] = [];
const products = new Map<
  string,
  { name: string; stock: number; price: number; internalCost: number }
>();

const serverConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "builder-admin-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "http-action-builder-worker",
  rateLimitPerMinute: 10_000,
  rateLimitStore: "memory",
  maxConcurrentRequests: 100,
  maxRequestsPerSocket: 100,
  requestTimeoutMs: 30_000,
  dbPoolMax: 10,
  corsAllowedOrigins: [],
  registrationMode: "invite",
  secretsKey: "http-action-builder-key-32-chars!!",
};

function mockJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readIncomingBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function startMockServer(): Promise<void> {
  mockServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = await readIncomingBody(req);
    const query: Record<string, string> = {};
    url.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    seen.push({
      method: req.method ?? "GET",
      path: url.pathname,
      search: url.search,
      query,
      headers: req.headers,
      body,
    });

    if (url.pathname === "/health") {
      mockJson(res, { ok: true });
      return;
    }

    const stockMatch = url.pathname.match(/^\/products\/([^/]+)\/stock$/);
    if (stockMatch && req.method === "GET") {
      if (req.headers.authorization !== `Bearer ${INVENTORY_BEARER_TOKEN}`) {
        mockJson(res, { error: "unauthorized" }, 401);
        return;
      }
      const sku = decodeURIComponent(stockMatch[1]!);
      const product = products.get(sku);
      if (!product) {
        mockJson(res, { error: "not_found" }, 404);
        return;
      }
      mockJson(res, product);
      return;
    }

    const productMatch = url.pathname.match(/^\/products\/([^/]+)$/);
    if (productMatch && req.method === "PATCH") {
      if (req.headers.authorization !== `Bearer ${INVENTORY_BEARER_TOKEN}`) {
        mockJson(res, { error: "unauthorized" }, 401);
        return;
      }
      const sku = decodeURIComponent(productMatch[1]!);
      const current = products.get(sku);
      if (!current) {
        mockJson(res, { error: "not_found" }, 404);
        return;
      }
      const patch = JSON.parse(body || "{}") as { stock?: number; price?: number };
      const updated = {
        ...current,
        ...(typeof patch.stock === "number" ? { stock: patch.stock } : {}),
        ...(typeof patch.price === "number" ? { price: patch.price } : {}),
      };
      products.set(sku, updated);
      mockJson(res, updated);
      return;
    }

    if (url.pathname === "/records/completed" && req.method === "GET") {
      const cursor = url.searchParams.get("cursor");
      if (!cursor) {
        mockJson(res, {
          items: [
            { id: "r1", title: "First", internalCost: 9 },
            { id: "r2", title: "Second", internalCost: 11 },
          ],
          nextCursor: "page-2",
        });
        return;
      }
      if (cursor === "page-2") {
        mockJson(res, {
          items: [{ id: "r3", title: "Third", internalCost: 13 }],
          nextCursor: null,
        });
        return;
      }
      mockJson(res, { items: [], nextCursor: "" });
      return;
    }

    if (url.pathname === "/records/repeat" && req.method === "GET") {
      mockJson(res, {
        items: [{ id: "loop-1", title: "Repeat" }],
        nextCursor: "same-cursor",
      });
      return;
    }

    if (url.pathname === "/records/infinite" && req.method === "GET") {
      const pageNum = Number(url.searchParams.get("cursor") ?? "1");
      mockJson(res, {
        items: [{ id: `inf-${pageNum}`, title: `Item ${pageNum}` }],
        nextCursor: String(pageNum + 1),
      });
      return;
    }

    if (url.pathname === "/records/header-cursor" && req.method === "GET") {
      const cursor = String(req.headers["x-page-cursor"] ?? "");
      if (!cursor) {
        mockJson(res, { items: [{ id: "h1", title: "Header 1" }], nextCursor: "hdr-2" });
        return;
      }
      mockJson(res, { items: [{ id: "h2", title: "Header 2" }], nextCursor: "" });
      return;
    }

    if (url.pathname === "/records/big" && req.method === "GET") {
      const cursor = url.searchParams.get("cursor") ?? "1";
      mockJson(res, {
        items: [{ id: `big-${cursor}`, title: "x".repeat(180) }],
        nextCursor: `big-${cursor}-next`,
      });
      return;
    }

    mockJson(res, { error: "not_found" }, 404);
  });

  return new Promise((resolve) => {
    mockServer.listen(0, "127.0.0.1", () => {
      const address = mockServer.address() as { port: number };
      mockBaseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
}

async function startApp(turns: Parameters<typeof createScriptedModelAdapter>[0]) {
  const scripted = createScriptedModelAdapter(turns);
  const capturedRequests: ModelRequest[] = [];
  app = buildApp({
    db,
    config: serverConfig,
    modelFactory: () => ({
      ...scripted,
      async generate(request, options) {
        capturedRequests.push(request);
        return scripted.generate(request, options);
      },
    }),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  return { scripted, capturedRequests };
}

async function apiRequest(
  method: string,
  url: string,
  payload?: unknown,
  key = "builder-admin-key",
) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return {
    status: response.statusCode,
    body: response.json() as Record<string, any>,
  };
}

async function pollRun(runId: string): Promise<Record<string, any>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await apiRequest("GET", `/v1/runs/${runId}`);
    if (["completed", "failed", "cancelled", "waiting"].includes(result.body.run?.status)) {
      return result.body.run;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("run did not reach a terminal or waiting state");
}

function makeExecCtx(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    runId: "run-builder-1",
    turn: 1,
    callId: "call-builder-1",
    identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
    signal: new AbortController().signal,
    ...overrides,
  };
}

function makeHttpTool(overrides: Partial<ToolConfig>): ToolConfig {
  return {
    name: "list_records",
    description: "List records",
    inputSchema: { type: "object", properties: {} },
    kind: "http",
    method: "GET",
    allowedHosts: ["127.0.0.1"],
    ...overrides,
  };
}

async function createBearerConnection(name = "Inventory API"): Promise<{ id: string }> {
  const res = await apiRequest("POST", "/v1/http-connections", {
    name,
    baseUrl: mockBaseUrl,
    healthPath: "/health",
    authType: "bearer",
    secret: INVENTORY_BEARER_TOKEN,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.connection as { id: string };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await startMockServer();
});

afterAll(async () => {
  if (app) await app.close();
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (db) await db.pool.end();
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    apiKey: "builder-admin-key",
  });
  seen.length = 0;
  products.clear();
  products.set("sku-123", {
    name: "Widget",
    stock: 12,
    price: 29.99,
    internalCost: 8.5,
  });
});

describe("HTTP action builder unit checks", () => {
  it("extracts valid path placeholders and rejects malformed templates", () => {
    expect(extractPathPlaceholders("/orders/{id}/items/{itemId}")).toEqual(["id", "itemId"]);
    expect(extractPathPlaceholders("/tenants/{id}/copy/{id}")).toEqual(["id"]);
    expect(extractPathPlaceholders("https://api.example.com/orders/{id}?filter={ignored}")).toEqual([
      "id",
    ]);

    for (const invalid of [
      "",
      "/orders/{}",
      "/orders/{id",
      "/orders/id}",
      "/orders/{{id}}",
      "/orders/{__proto__}",
      "//api.example.com/orders/{id}",
      "https://{host}/orders/{id}",
      "/orders/{id}\n",
    ]) {
      expect(() => extractPathPlaceholders(invalid), `expected error for "${invalid}"`).toThrow();
    }
  });

  it("round-trips input fields losslessly across all JSON types and excludes fixed/context values", () => {
    const fields: HttpActionInputField[] = [
      {
        name: "sku",
        type: "string",
        description: "Product identifier",
        required: true,
        enum: ["sku-123", "sku-456"],
        default: "sku-123",
      },
      {
        name: "price",
        type: "number",
        description: "Unit price",
        default: 19.5,
      },
      {
        name: "quantity",
        type: "integer",
        description: "Stock quantity",
        required: true,
        enum: [1, 5, 10],
        default: 5,
      },
      {
        name: "active",
        type: "boolean",
        description: "Active listing flag",
        default: true,
      },
      {
        name: "tags",
        type: "array",
        description: "Category tags",
        items: {
          type: "string",
          description: "Tag label",
          enum: ["featured", "clearance"],
        },
        default: ["featured"],
      },
      {
        name: "metadata",
        type: "object",
        description: "Nested metadata",
        required: true,
        properties: [
          {
            name: "warehouse",
            type: "string",
            description: "Warehouse code",
            required: true,
            default: "east-1",
          },
          {
            name: "priority",
            type: "integer",
            description: "Fulfillment priority",
          },
        ],
      },
    ];

    const schema = generateInputSchemaFromFields(fields);
    const roundTripped = fieldsFromInputSchema(schema);
    expect(roundTripped).toEqual(fields);

    const compiled = compileHttpActionDraft({
      name: "update_record",
      httpAction: {
        method: "PATCH",
        pathTemplate: "/orgs/{orgId}/items/{sku}",
        inputs: [{ name: "sku", type: "string", required: true }],
        pathParams: {
          orgId: { source: "context", field: "tenantId" },
        },
        queryParams: {
          mode: { source: "fixed", value: "strict" },
        },
        headers: {
          "x-request-source": { source: "fixed", value: "nexus" },
          "x-actor": { source: "context", field: "principalId" },
        },
        body: {
          mode: "json",
          template: {
            sku: { $input: "sku" },
            source: { $fixed: "builder" },
            traceRunId: { $context: "runId" },
          },
        },
      },
    });

    expect(compiled.valid).toBe(true);
    expect(Object.keys(compiled.compiled?.inputSchema.properties ?? {})).toEqual(["sku"]);
    expect(compiled.inferredPathParams).toEqual(["sku"]);
  });

  it("compiles all HTTP methods and enforces path, header, body, pagination, and risk floor rules", () => {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) {
      const res = compileHttpActionDraft({
        name: `op_${method.toLowerCase()}`,
        httpAction: {
          method,
          pathTemplate: "/orders/{id}",
          inputs: [{ name: "id", type: "string", required: true }],
        },
      });
      expect(res.valid, JSON.stringify(res.errors)).toBe(true);
      expect(res.inferredPathParams).toEqual(["id"]);
      expect(res.compiled?.httpAction.pathParams).toEqual({
        id: { source: "input", input: "id" },
      });
    }

    const missingPath = compileHttpActionDraft({
      name: "lookup_order",
      httpAction: {
        method: "GET",
        pathTemplate: "/orders/{id}",
        inputs: [],
      },
    });
    expect(missingPath.valid).toBe(false);
    expect(missingPath.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fieldPath: "pathParams.id", code: "MISSING_PATH_INPUT" }),
      ]),
    );

    const protectedHeader = compileHttpActionDraft({
      name: "lookup_order",
      httpAction: {
        method: "GET",
        pathTemplate: "/orders",
        inputs: [],
        headers: {
          Authorization: { source: "fixed", value: "Bearer nope" },
        },
      },
    });
    expect(protectedHeader.valid).toBe(false);
    expect(protectedHeader.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fieldPath: "headers.Authorization", code: "PROTECTED_HEADER" }),
      ]),
    );

    const getWithBody = compileHttpActionDraft({
      name: "list_records",
      httpAction: {
        method: "GET",
        pathTemplate: "/records",
        inputs: [{ name: "filter", type: "string" }],
        body: {
          mode: "json",
          fields: { filter: { source: "input", input: "filter" } },
        },
      },
    });
    expect(getWithBody.valid).toBe(false);
    expect(getWithBody.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fieldPath: "httpAction.body", code: "BODY_NOT_ALLOWED_ON_GET" }),
      ]),
    );

    const nonGetPagination = compileHttpActionDraft({
      name: "update_record",
      httpAction: {
        method: "POST",
        pathTemplate: "/records",
        inputs: [],
        pagination: {
          mode: "cursor",
          cursorParam: "cursor",
          nextCursorPath: "nextCursor",
        },
      },
    });
    expect(nonGetPagination.valid).toBe(false);
    expect(nonGetPagination.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fieldPath: "httpAction.pagination",
          code: "PAGINATION_REQUIRES_GET",
        }),
      ]),
    );

    const patchFloor = compileHttpActionDraft({
      name: "update_stock",
      risk: "read",
      httpAction: {
        method: "PATCH",
        pathTemplate: "/products/{sku}",
        inputs: [{ name: "sku", type: "string", required: true }],
      },
    });
    expect(patchFloor.valid).toBe(true);
    expect(patchFloor.compiled?.risk).toBe("write");

    const deleteFloor = compileHttpActionDraft({
      name: "delete_record",
      risk: "read",
      requiresApproval: false,
      httpAction: {
        method: "DELETE",
        pathTemplate: "/records/{id}",
        inputs: [{ name: "id", type: "string", required: true }],
      },
    });
    expect(deleteFloor.valid).toBe(true);
    expect(deleteFloor.compiled?.risk).toBe("destructive");
    expect(deleteFloor.compiled?.requiresApproval).toBe(true);

    const enforcedFloor = compileHttpActionDraft(
      {
        name: "lookup_order",
        risk: "read",
        requiresApproval: false,
        httpAction: {
          method: "GET",
          pathTemplate: "/orders/{id}",
          inputs: [{ name: "id", type: "string", required: true }],
        },
      },
      { enforcedRisk: "financial", enforcedApproval: true },
    );
    expect(enforcedFloor.valid).toBe(true);
    expect(enforcedFloor.compiled?.risk).toBe("financial");
    expect(enforcedFloor.compiled?.requiresApproval).toBe(true);
  });

  it("compiles action-level signingSecretRef and masks signing secrets in previews", () => {
    const compiled = compileHttpActionDraft({
      name: "signed_lookup",
      signingSecretRef: " sec_signing ",
      httpAction: {
        method: "GET",
        pathTemplate: "/records",
        inputs: [],
      },
    });
    expect(compiled.valid, JSON.stringify(compiled.errors)).toBe(true);
    expect(compiled.compiled?.config.signingSecretRef).toBe("sec_signing");

    const invalid = compileHttpActionDraft({
      name: "bad_signing",
      signingSecretRef: "bad\nref",
      httpAction: {
        method: "GET",
        pathTemplate: "/records",
        inputs: [],
      },
    });
    expect(invalid.valid).toBe(false);
    expect(invalid.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fieldPath: "signingSecretRef",
          code: "INVALID_SIGNING_SECRET_REF",
        }),
      ]),
    );

    const raw = compileHttpActionDraft({
      name: "raw_signing",
      httpAction: {
        method: "GET",
        pathTemplate: "/records",
        inputs: [],
      },
      signingSecret: "raw_signing_marker_123",
    } as HttpActionDraft);
    expect(raw.valid).toBe(true);
    expect(raw.compiled?.config.signingSecret).toBeUndefined();

    const signingSecret = "preview_signing_marker_123";
    const preview = previewHttpActionRequest(
      {
        name: "signed_lookup",
        httpAction: {
          method: "GET",
          pathTemplate: "/records",
          inputs: [],
        },
      },
      {},
      {
        baseUrl: "https://api.example.com",
        signingSecret,
        ctx: {
          runId: "run-preview",
          callId: "call-preview",
          identity: { tenantId: "tenant-a", principalId: "principal-a" },
        },
      },
    );
    expect(preview.headers["x-signature"]).toBe("[REDACTED]");
    expect(preview.headers["x-timestamp"]).toBeTruthy();
    expect(preview.headers["x-run-id"]).toBe("run-preview");
    expect(JSON.stringify(preview)).not.toContain(signingSecret);
  });

  it("validates runtime inputs for required fields, types, enums, defaults, and unexpected keys", () => {
    const fields: HttpActionInputField[] = [
      { name: "sku", type: "string", required: true },
      { name: "count", type: "integer", default: 1, enum: [1, 2, 3] },
      { name: "ratio", type: "number" },
      { name: "enabled", type: "boolean", default: false },
    ];

    expect(validateHttpActionInputs(fields, { sku: "abc", ratio: 0.5 })).toEqual({
      sku: "abc",
      count: 1,
      ratio: 0.5,
      enabled: false,
    });

    expect(() => validateHttpActionInputs(fields, {})).toThrowError(HttpToolError);
    expect(() => validateHttpActionInputs(fields, { sku: "abc", count: 1.5 })).toThrowError(
      /integer/,
    );
    expect(() => validateHttpActionInputs(fields, { sku: "abc", count: 9 })).toThrowError(/enum/);
    expect(() => validateHttpActionInputs(fields, { sku: "abc", extra: true })).toThrowError(
      /Unexpected input/,
    );
    expect(() =>
      validateHttpActionInputs(fields, JSON.parse('{"sku":"abc","__proto__":{"polluted":true}}')),
    ).toThrowError(/not allowed/);
  });

  it("maps path, query, headers, dot-path JSON, $input/$fixed/$context templates, and form bodies safely", () => {
    const jsonSpec: HttpActionSpec = {
      method: "PATCH",
      pathTemplate: "/orders/{orderId}",
      inputs: [
        { name: "orderId", type: "string", required: true },
        { name: "note", type: "string", required: true },
        { name: "tags", type: "array", items: { type: "string" } },
      ],
      pathParams: { orderId: { source: "input", input: "orderId" } },
      queryParams: {
        tag: { source: "input", input: "tags" },
        dryRun: { source: "fixed", value: false },
        omitted: { source: "fixed", value: null },
      },
      headers: {
        "X-Source-App": { source: "fixed", value: "catalog-sync" },
      },
      body: {
        mode: "json",
        template: {
          literalExpr: "{{ process.exit(1) }}",
          dollarExpr: "${1+1}",
          actor: {
            tenantId: { $context: "tenantId" },
            principalId: { $context: "principalId" },
            runId: { $context: "runId" },
            callId: { $context: "callId" },
          },
          summary: { $input: "note" },
          mode: { $fixed: "merge" },
        },
        fields: {
          "audit.reason": { source: "input", input: "note" },
          "audit.tenant": { source: "context", field: "tenantId" },
        },
      },
    };

    const mappedJson = buildMappedHttpRequest(
      jsonSpec,
      "https://api.example.com/v1",
      { orderId: "order 1+2", note: "restock", tags: ["urgent", "retail"] },
      {
        identity: { tenantId: "tenant-a", principalId: "principal-a" },
        runId: "run-9",
        callId: "call-4",
      },
    );

    expect(mappedJson.url.toString()).toBe(
      "https://api.example.com/v1/orders/order%201%2B2?tag=urgent&tag=retail&dryRun=false",
    );
    expect(mappedJson.headers["x-source-app"]).toBe("catalog-sync");
    expect(mappedJson.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(mappedJson.body ?? "{}")).toEqual({
      literalExpr: "{{ process.exit(1) }}",
      dollarExpr: "${1+1}",
      actor: {
        tenantId: "tenant-a",
        principalId: "principal-a",
        runId: "run-9",
        callId: "call-4",
      },
      summary: "restock",
      mode: "merge",
      audit: {
        reason: "restock",
        tenant: "tenant-a",
      },
    });

    for (const badId of ["../admin", "..", ".", "a/b", "a\\b"]) {
      expect(() =>
        buildMappedHttpRequest(jsonSpec, "https://api.example.com", {
          orderId: badId,
          note: "x",
        }),
      ).toThrowError(HttpToolError);
    }

    const formSpec: HttpActionSpec = {
      method: "POST",
      pathTemplate: "/forms/submit",
      inputs: [
        { name: "name", type: "string", required: true },
        { name: "labels", type: "array", items: { type: "string" } },
      ],
      body: {
        mode: "form",
        fields: {
          name: { source: "input", input: "name" },
          labels: { source: "input", input: "labels" },
          source: { source: "fixed", value: "web" },
        },
      },
    };
    const mappedForm = buildMappedHttpRequest(formSpec, "https://api.example.com", {
      name: "Alice Smith",
      labels: ["a", "b"],
    });
    expect(mappedForm.contentType).toBe("application/x-www-form-urlencoded");
    expect(mappedForm.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(mappedForm.body).toBe("name=Alice+Smith&labels=a&labels=b&source=web");

    const preview = previewHttpActionRequest(
      {
        name: "lookup_order",
        url: "https://api.example.com",
        httpAction: {
          method: "GET",
          pathTemplate: "/orders/{id}",
          inputs: [{ name: "id", type: "string", required: true }],
        },
      },
      { id: "ord-1" },
      { httpAuth: { type: "bearer", token: INVENTORY_BEARER_TOKEN } },
    );
    expect(preview.headers.authorization).toBe("[REDACTED]");
    expect(JSON.stringify(preview)).not.toContain(INVENTORY_BEARER_TOKEN);
  });

  it("projects nested dot/bracket and array wildcard paths, blocks prototype keys, and validates simple schemas", () => {
    const payload = {
      data: {
        items: [
          {
            sku: "sku-1",
            name: "Alpha",
            pricing: { usd: 12.5 },
            internalCost: 4.0,
          },
          {
            sku: "sku-2",
            name: "Beta",
            pricing: { usd: 25.0 },
            internalCost: 9.0,
          },
        ],
      },
    };

    const nestedProjected = projectHttpResponse(payload, {
      rootPath: "data.items[0]",
      fields: {
        sku: "sku",
        price: "pricing['usd']",
      },
    });
    expect(nestedProjected).toEqual({ sku: "sku-1", price: 12.5 });
    expect(nestedProjected).not.toHaveProperty("internalCost");

    const wildcardProjected = projectHttpResponse(payload.data, {
      fields: {
        skus: "items[].sku",
        names: "items[].name",
      },
    });
    expect(wildcardProjected).toEqual({
      skus: ["sku-1", "sku-2"],
      names: ["Alpha", "Beta"],
    });

    const arrayMapped = projectHttpResponse(payload, {
      rootPath: "data.items",
      fields: {
        sku: "sku",
        name: "name",
      },
    });
    expect(arrayMapped).toEqual([
      { sku: "sku-1", name: "Alpha" },
      { sku: "sku-2", name: "Beta" },
    ]);

    expect(extractValueByPath(payload, "__proto__.polluted")).toBeUndefined();
    expect(extractValueByPath(payload, "constructor.prototype")).toBeUndefined();
    const safeOut = projectHttpResponse(
      { ok: true },
      { fields: JSON.parse('{"ok":"ok","__proto__":"ok","constructor":"ok","prototype":"ok"}') },
    ) as Record<string, unknown>;
    expect(Object.keys(safeOut)).toEqual(["ok"]);

    const schema = {
      type: "object" as const,
      properties: {
        name: { type: "string" as const },
        stock: { type: "integer" as const },
        status: { type: "string" as const, enum: ["active", "paused"] },
      },
      required: ["name", "stock"],
      additionalProperties: false,
    };
    expect(validateSimpleJsonSchema(schema, { name: "Widget", stock: 12, status: "active" })).toEqual(
      [],
    );
    expect(
      validateSimpleJsonSchema(schema, { name: "Widget", stock: 12.5, status: "other", extra: 1 }),
    ).toEqual([
      "$.stock: expected integer",
      "$.status: value is not in enum",
      "$.extra: additional property is not allowed",
    ]);
    expect(validateSimpleJsonSchema(schema, {})).toEqual([
      "$.name: required property is missing",
      "$.stock: required property is missing",
    ]);
  });

  it("enforces bounded cursor pagination stop conditions on GET actions", async () => {
    const completed = (await executeHttpTool(
      makeHttpTool({
        url: mockBaseUrl,
        httpAction: {
          method: "GET",
          pathTemplate: "/records/completed",
          inputs: [],
          response: { fields: { id: "id", title: "title" } },
          pagination: {
            mode: "cursor",
            cursorParam: "cursor",
            nextCursorPath: "nextCursor",
            itemsPath: "items",
            maxPages: 5,
          },
        },
      }),
      {},
      makeExecCtx(),
    )) as Record<string, unknown>;
    expect(completed).toEqual({
      items: [
        { id: "r1", title: "First" },
        { id: "r2", title: "Second" },
        { id: "r3", title: "Third" },
      ],
      pagesFetched: 2,
      truncated: false,
      stoppedReason: "completed",
    });

    const repeated = (await executeHttpTool(
      makeHttpTool({
        url: mockBaseUrl,
        httpAction: {
          method: "GET",
          pathTemplate: "/records/repeat",
          inputs: [],
          pagination: {
            mode: "cursor",
            cursorParam: "cursor",
            nextCursorPath: "nextCursor",
            itemsPath: "items",
            maxPages: 5,
          },
        },
      }),
      {},
      makeExecCtx(),
    )) as Record<string, unknown>;
    expect(repeated).toMatchObject({
      pagesFetched: 2,
      truncated: true,
      stoppedReason: "repeated_cursor",
    });

    const maxPages = (await executeHttpTool(
      makeHttpTool({
        url: mockBaseUrl,
        httpAction: {
          method: "GET",
          pathTemplate: "/records/infinite",
          inputs: [],
          pagination: {
            mode: "cursor",
            cursorParam: "cursor",
            nextCursorPath: "nextCursor",
            itemsPath: "items",
            maxPages: 3,
          },
        },
      }),
      {},
      makeExecCtx(),
    )) as Record<string, unknown>;
    expect(maxPages).toMatchObject({
      pagesFetched: 3,
      truncated: true,
      stoppedReason: "max_pages",
    });

    const maxBytes = (await executeHttpTool(
      makeHttpTool({
        url: mockBaseUrl,
        httpAction: {
          method: "GET",
          pathTemplate: "/records/big",
          inputs: [],
          pagination: {
            mode: "cursor",
            cursorParam: "cursor",
            nextCursorPath: "nextCursor",
            itemsPath: "items",
            maxPages: 5,
            maxTotalBytes: 260,
          },
        },
      }),
      {},
      makeExecCtx(),
    )) as Record<string, unknown>;
    expect(maxBytes).toMatchObject({
      pagesFetched: 1,
      truncated: true,
      stoppedReason: "max_bytes",
    });

    const headerCursor = (await executeHttpTool(
      makeHttpTool({
        url: mockBaseUrl,
        httpAction: {
          method: "GET",
          pathTemplate: "/records/header-cursor",
          inputs: [],
          pagination: {
            mode: "cursor",
            cursorParam: "x-page-cursor",
            cursorLocation: "header",
            nextCursorPath: "nextCursor",
            itemsPath: "items",
            maxPages: 5,
          },
        },
      }),
      {},
      makeExecCtx(),
    )) as Record<string, unknown>;
    expect(headerCursor).toEqual({
      items: [
        { id: "h1", title: "Header 1" },
        { id: "h2", title: "Header 2" },
      ],
      pagesFetched: 2,
      truncated: false,
      stoppedReason: "completed",
    });
  });
});

describe("HTTP action builder API and §8.1 Inventory example", () => {
  it("validates drafts via POST /v1/tools/http/validate with field-level errors", async () => {
    await startApp([]);
    const connection = await createBearerConnection();

    const valid = await apiRequest("POST", "/v1/tools/http/validate", {
      draft: {
        name: "get_stock",
        connectionId: connection.id,
        httpAction: {
          method: "GET",
          pathTemplate: "/products/{sku}/stock",
          inputs: [{ name: "sku", type: "string", required: true }],
          response: {
            fields: { name: "name", stock: "stock", price: "price" },
          },
        },
      },
    });
    expect(valid.status).toBe(200);
    expect(valid.body.valid).toBe(true);
    expect(valid.body.inferredPathParams).toEqual(["sku"]);
    expect(valid.body.compiled.risk).toBe("read");

    const invalid = await apiRequest("POST", "/v1/tools/http/validate", {
      draft: {
        name: "bad_action",
        connectionId: connection.id,
        httpAction: {
          method: "POST",
          pathTemplate: "/products/{sku}",
          inputs: [],
          headers: { Authorization: { source: "fixed", value: "Bearer leaked" } },
          pagination: {
            mode: "cursor",
            cursorParam: "cursor",
            nextCursorPath: "nextCursor",
          },
        },
      },
    });
    expect(invalid.status).toBe(200);
    expect(invalid.body.valid).toBe(false);
    const codes = (invalid.body.errors as Array<{ code: string }>).map((e) => e.code);
    expect(codes).toContain("MISSING_PATH_INPUT");
    expect(codes).toContain("PROTECTED_HEADER");
    expect(codes).toContain("PAGINATION_REQUIRES_GET");

    const missingConn = await apiRequest("POST", "/v1/tools/http/validate", {
      draft: {
        name: "get_stock",
        connectionId: "00000000-0000-0000-0000-000000000000",
        httpAction: {
          method: "GET",
          pathTemplate: "/products/{sku}/stock",
          inputs: [{ name: "sku", type: "string", required: true }],
        },
      },
    });
    expect(missingConn.status).toBe(200);
    expect(missingConn.body.valid).toBe(false);
    expect(missingConn.body.errors[0]?.code).toBe("CONNECTION_NOT_FOUND");
  });

  it("gates live write tests in POST /v1/tools/http/test and masks auth headers", async () => {
    await startApp([]);
    const connection = await createBearerConnection();

    const draft: HttpActionDraft = {
      name: "update_stock",
      connectionId: connection.id,
      httpAction: {
        method: "PATCH",
        pathTemplate: "/products/{sku}",
        inputs: [
          { name: "sku", type: "string", required: true },
          { name: "stock", type: "integer", required: true },
        ],
        pathParams: { sku: { source: "input", input: "sku" } },
        body: {
          mode: "json",
          fields: { stock: { source: "input", input: "stock" } },
        },
        response: {
          fields: { name: "name", stock: "stock", price: "price" },
          outputSchema: {
            type: "object",
            properties: {
              name: { type: "string" },
              stock: { type: "integer" },
              price: { type: "number" },
            },
            required: ["name", "stock", "price"],
            additionalProperties: false,
          },
        },
      },
    };

    const previewDefault = await apiRequest("POST", "/v1/tools/http/test", {
      draft,
      sampleArgs: { sku: "sku-123", stock: 25 },
    });
    expect(previewDefault.status).toBe(200);
    expect(previewDefault.body.ok).toBe(true);
    expect(previewDefault.body.mode).toBe("preview");
    expect(previewDefault.body.confirmationRequired).toBe(false);
    expect(previewDefault.body.maskedRequest.method).toBe("PATCH");
    expect(previewDefault.body.maskedRequest.sideEffectWarning).toBeTruthy();
    expect(JSON.stringify(previewDefault.body)).not.toContain(INVENTORY_BEARER_TOKEN);
    expect(seen.filter((r) => r.method === "PATCH")).toHaveLength(0);

    const needsConfirm = await apiRequest("POST", "/v1/tools/http/test", {
      draft,
      sampleArgs: { sku: "sku-123", stock: 25 },
      executeLive: true,
    });
    expect(needsConfirm.status).toBe(200);
    expect(needsConfirm.body.ok).toBe(false);
    expect(needsConfirm.body.mode).toBe("preview");
    expect(needsConfirm.body.confirmationRequired).toBe(true);
    expect(seen.filter((r) => r.method === "PATCH")).toHaveLength(0);

    const liveConfirmed = await apiRequest("POST", "/v1/tools/http/test", {
      draft,
      sampleArgs: { sku: "sku-123", stock: 25 },
      executeLive: true,
      confirmWrite: true,
    });
    expect(liveConfirmed.status).toBe(200);
    expect(liveConfirmed.body.ok).toBe(true);
    expect(liveConfirmed.body.mode).toBe("live");
    expect(liveConfirmed.body.statusCode).toBe(200);
    expect(liveConfirmed.body.maskedRequest.headers.authorization).toBe("[REDACTED]");
    expect(liveConfirmed.body.projectedOutput).toEqual({
      name: "Widget",
      stock: 25,
      price: 29.99,
    });
    expect(liveConfirmed.body.projectedOutput).not.toHaveProperty("internalCost");
    expect(liveConfirmed.body.outputValid).toBe(true);
    expect(liveConfirmed.body.outputErrors).toEqual([]);
    expect(JSON.stringify(liveConfirmed.body)).not.toContain(INVENTORY_BEARER_TOKEN);
    expect(seen.filter((r) => r.method === "PATCH" && r.path === "/products/sku-123")).toHaveLength(
      1,
    );
  });

  it("validates, live-tests, saves, versions, and imports action-level signingSecretRef", async () => {
    await startApp([]);
    const connection = await createBearerConnection();
    const signingSecret = "action_signing_marker_314159";
    process.env.ACTION_SIGNING_SECRET = signingSecret;
    try {
      const secretRef = await apiRequest("POST", "/v1/secret-refs", {
        name: "action-hmac",
        provider: "env",
        reference: "ACTION_SIGNING_SECRET",
      });
      expect(secretRef.status).toBe(200);
      const secretRefId = secretRef.body.id as string;

      const draft: HttpActionDraft = {
        name: "signed_stock",
        connectionId: connection.id,
        signingSecretRef: secretRefId,
        httpAction: {
          method: "GET",
          pathTemplate: "/products/{sku}/stock",
          inputs: [{ name: "sku", type: "string", required: true }],
        },
      };

      const missing = await apiRequest("POST", "/v1/tools/http/validate", {
        draft: {
          ...draft,
          signingSecretRef: "00000000-0000-0000-0000-000000000000",
        },
      });
      expect(missing.status).toBe(200);
      expect(missing.body.valid).toBe(false);
      expect(missing.body.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            fieldPath: "signingSecretRef",
            code: "SECRET_REF_NOT_FOUND",
          }),
        ]),
      );

      const valid = await apiRequest("POST", "/v1/tools/http/validate", { draft });
      expect(valid.status).toBe(200);
      expect(valid.body.valid).toBe(true);
      expect(valid.body.compiled.config.signingSecretRef).toBe(secretRefId);

      const live = await apiRequest("POST", "/v1/tools/http/test", {
        draft,
        sampleArgs: { sku: "sku-123" },
        executeLive: true,
      });
      expect(live.status).toBe(200);
      expect(live.body.ok, JSON.stringify(live.body)).toBe(true);
      expect(live.body.mode).toBe("live");
      expect(live.body.maskedRequest.headers["x-signature"]).toBe("[REDACTED]");
      expect(JSON.stringify(live.body)).not.toContain(signingSecret);

      const signedRequest = seen
        .filter((entry) => entry.method === "GET" && entry.path === "/products/sku-123/stock")
        .at(-1);
      expect(signedRequest).toBeDefined();
      const timestamp = String(signedRequest!.headers["x-timestamp"] ?? "");
      const expectedSignature = createHmac("sha256", signingSecret)
        .update(`${timestamp}\nGET\n${mockBaseUrl}/products/sku-123/stock\n`)
        .digest("hex");
      expect(signedRequest!.headers["x-signature"]).toBe(expectedSignature);
      expect(signedRequest!.headers["x-tenant-id"]).toBe("tenant-a");
      expect(signedRequest!.headers["x-run-id"]).toBeTruthy();

      const saved = await apiRequest("POST", "/v1/tools", {
        name: "signed_stock",
        kind: "http",
        connectionId: connection.id,
        signingSecretRef: secretRefId,
        httpAction: draft.httpAction,
      });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      const detail = await apiRequest("GET", `/v1/tools/${saved.body.id}`);
      expect(detail.status).toBe(200);
      expect(detail.body.tool.config.signingSecretRef).toBe(secretRefId);
      expect(JSON.stringify(detail.body)).not.toContain(signingSecret);

      const signedVersion = await apiRequest("POST", `/v1/tools/${saved.body.id}/versions`, {
        connectionId: connection.id,
        signingSecretRef: secretRefId,
        httpAction: draft.httpAction,
      });
      expect(signedVersion.status, JSON.stringify(signedVersion.body)).toBe(200);
      const afterSignedVersion = await apiRequest("GET", `/v1/tools/${saved.body.id}`);
      expect(afterSignedVersion.body.versions[0].config.signingSecretRef).toBe(secretRefId);
      expect(JSON.stringify(afterSignedVersion.body)).not.toContain(signingSecret);

      const clearedVersion = await apiRequest("POST", `/v1/tools/${saved.body.id}/versions`, {
        connectionId: connection.id,
        httpAction: draft.httpAction,
      });
      expect(clearedVersion.status, JSON.stringify(clearedVersion.body)).toBe(200);
      const afterClearedVersion = await apiRequest("GET", `/v1/tools/${saved.body.id}`);
      expect(afterClearedVersion.body.versions[0].config.signingSecretRef).toBeUndefined();

      const imported = await apiRequest("POST", "/v1/tools/http/import/commit", {
        connectionId: connection.id,
        operations: [
          {
            name: "imported_signed_stock",
            description: "Imported signed stock lookup",
            signingSecretRef: secretRefId,
            httpAction: draft.httpAction,
          },
        ],
      });
      expect(imported.status, JSON.stringify(imported.body)).toBe(200);
      const importedDetail = await apiRequest(
        "GET",
        `/v1/tools/${imported.body.created[0].id}`,
      );
      expect(importedDetail.body.tool.config.signingSecretRef).toBe(secretRefId);
      expect(JSON.stringify(importedDetail.body)).not.toContain(signingSecret);
    } finally {
      delete process.env.ACTION_SIGNING_SECRET;
    }
  });

  it("§8.1 Inventory example: shares one bearer connection, projects GET output, blocks unapproved PATCH, and runs approved PATCH once", async () => {
    const { capturedRequests } = await startApp([
      { toolCalls: [{ callId: "c-get-1", name: "get_stock", arguments: { sku: "sku-123" } }] },
      { content: "stock checked" },
      {
        toolCalls: [
          {
            callId: "c-patch-deny",
            name: "update_stock",
            arguments: { sku: "sku-123", stock: 99, price: 19.99 },
          },
        ],
      },
      { content: "update denied" },
      {
        toolCalls: [
          {
            callId: "c-patch-approve",
            name: "update_stock",
            arguments: { sku: "sku-123", stock: 42, price: 24.5 },
          },
        ],
      },
      { content: "stock updated" },
    ]);

    const connection = await createBearerConnection("Inventory Service");

    const getTool = await apiRequest("POST", "/v1/tools", {
      name: "get_stock",
      kind: "http",
      connectionId: connection.id,
      httpAction: {
        method: "GET",
        pathTemplate: "/products/{sku}/stock",
        inputs: [{ name: "sku", type: "string", required: true }],
        response: {
          fields: {
            name: "name",
            stock: "stock",
            price: "price",
          },
          outputSchema: {
            type: "object",
            properties: {
              name: { type: "string" },
              stock: { type: "integer" },
              price: { type: "number" },
            },
            required: ["name", "stock", "price"],
            additionalProperties: false,
          },
        },
      },
    });
    expect(getTool.status, JSON.stringify(getTool.body)).toBe(200);
    expect(getTool.body.httpConnectionId).toBe(connection.id);

    const patchTool = await apiRequest("POST", "/v1/tools", {
      name: "update_stock",
      kind: "http",
      connectionId: connection.id,
      config: { requiresApproval: true },
      retry: { mode: "deduplicated", maxAttempts: 2, backoffMs: 10 },
      idempotencyHeader: "x-idempotency-key",
      httpAction: {
        method: "PATCH",
        pathTemplate: "/products/{sku}",
        inputs: [
          { name: "sku", type: "string", required: true },
          { name: "stock", type: "integer", required: true },
          { name: "price", type: "number", required: true },
        ],
        pathParams: { sku: { source: "input", input: "sku" } },
        body: {
          mode: "json",
          fields: {
            stock: { source: "input", input: "stock" },
            price: { source: "input", input: "price" },
          },
        },
        response: {
          fields: {
            name: "name",
            stock: "stock",
            price: "price",
          },
        },
      },
    });
    expect(patchTool.status, JSON.stringify(patchTool.body)).toBe(200);
    expect(patchTool.body.httpConnectionId).toBe(connection.id);

    const agent = await apiRequest("POST", "/v1/agents", {
      name: "inventory-agent",
      config: {
        instructions: "Manage product stock.",
        model: { model: "scripted" },
        toolIds: [getTool.body.id, patchTool.body.id],
      },
    });
    expect(agent.status, JSON.stringify(agent.body)).toBe(200);
    const deployed = await apiRequest("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployed.status).toBe(200);
    const session = await apiRequest("POST", "/v1/sessions", { deploymentId: deployed.body.id });
    expect(session.status).toBe(200);

    // 1. GET returns strictly { name, stock, price } without internalCost.
    const getMsg = await apiRequest("POST", `/v1/sessions/${session.body.id}/messages`, {
      content: "Check stock for sku-123",
    });
    expect(getMsg.status).toBe(200);
    const getRun = await pollRun(getMsg.body.runId);
    expect(getRun.status).toBe("completed");
    const getHits = seen.filter((r) => r.method === "GET" && r.path === "/products/sku-123/stock");
    expect(getHits).toHaveLength(1);
    expect(getHits[0]?.headers.authorization).toBe(`Bearer ${INVENTORY_BEARER_TOKEN}`);

    const getToolReply = capturedRequests
      .flatMap((req) => req.messages)
      .find((msg) => msg.role === "tool");
    expect(getToolReply).toBeDefined();
    const parsedGetOutput =
      typeof getToolReply?.content === "string"
        ? (JSON.parse(getToolReply.content) as Record<string, unknown>)
        : (getToolReply?.content as Record<string, unknown>);
    expect(parsedGetOutput).toEqual({
      name: "Widget",
      stock: 12,
      price: 29.99,
    });
    expect(parsedGetOutput).not.toHaveProperty("internalCost");
    expect(JSON.stringify(capturedRequests)).not.toContain("internalCost");
    expect(JSON.stringify(capturedRequests)).not.toContain(INVENTORY_BEARER_TOKEN);

    // 2. Unauthorized PATCH (denied approval) produces 0 backend writes.
    const denyMsg = await apiRequest("POST", `/v1/sessions/${session.body.id}/messages`, {
      content: "Set sku-123 stock to 99",
    });
    expect(denyMsg.status).toBe(200);
    expect(denyMsg.body.status).toBe("waiting");
    expect(seen.filter((r) => r.method === "PATCH")).toHaveLength(0);

    const denied = await apiRequest("POST", `/v1/runs/${denyMsg.body.runId}/approve`, {
      approved: false,
    });
    expect(denied.status).toBe(200);
    expect(seen.filter((r) => r.method === "PATCH")).toHaveLength(0);
    expect(products.get("sku-123")?.stock).toBe(12);

    // 3. Approved deduplicated PATCH executes strictly once with mapped body & bearer credential.
    const approveMsg = await apiRequest("POST", `/v1/sessions/${session.body.id}/messages`, {
      content: "Set sku-123 stock to 42 and price to 24.5",
    });
    expect(approveMsg.status).toBe(200);
    expect(approveMsg.body.status).toBe("waiting");
    expect(seen.filter((r) => r.method === "PATCH")).toHaveLength(0);

    const approved = await apiRequest("POST", `/v1/runs/${approveMsg.body.runId}/approve`, {
      approved: true,
    });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("completed");

    const patchHits = seen.filter((r) => r.method === "PATCH" && r.path === "/products/sku-123");
    expect(patchHits).toHaveLength(1);
    expect(patchHits[0]?.headers.authorization).toBe(`Bearer ${INVENTORY_BEARER_TOKEN}`);
    expect(patchHits[0]?.headers["x-idempotency-key"]).toBeTruthy();
    expect(JSON.parse(patchHits[0]?.body ?? "{}")).toEqual({ stock: 42, price: 24.5 });
    expect(products.get("sku-123")).toEqual({
      name: "Widget",
      stock: 42,
      price: 24.5,
      internalCost: 8.5,
    });

    const events = await db.query<{ data: unknown }>(
      `select data from run_events where run_id = $1`,
      [getMsg.body.runId],
    );
    expect(JSON.stringify(events)).not.toContain("internalCost");
    expect(JSON.stringify(events)).not.toContain(INVENTORY_BEARER_TOKEN);
  });
});
