import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter, type ModelRequest } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { compileHttpActionDraft } from "../packages/core/src/http-action-builder.js";
import {
  CurlImportError,
  parseCurlCommand,
  previewCurlImport,
} from "../packages/core/src/http-import-curl.js";
import {
  MAX_SPEC_BYTES,
  OpenApiImportError,
  previewOpenApiImport,
} from "../packages/core/src/http-import-openapi.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import type { HttpActionSpec } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for HTTP importer tests");

const IMPORT_BEARER_SECRET = "import_bearer_marker_852963";
const CURL_BEARER_SECRET = "curl_bearer_marker_112233";
const CURL_BASIC_PASS = "curl_basic_pass_445566";
const CURL_BASIC_HEADER = Buffer.from(`alice:${CURL_BASIC_PASS}`).toString("base64");
const CURL_USER_PASS = "curl_user_pass_778899";
const CURL_API_KEY_HDR = "curl_apikey_hdr_334455";
const CURL_API_KEY_QP = "curl_apikey_qp_667788";
const CURL_GET_DATA_KEY = "curl_get_data_key_990011";
const SPEC_EXAMPLE_BEARER = "spec_example_bearer_556677";
const SPEC_EXAMPLE_SK = "sk-example-token-9876543210";

interface RecordedRequest {
  method: string;
  path: string;
  search: string;
  headers: IncomingMessage["headers"];
}

let db: Database;
let app: FastifyInstance;
let mockServer: ReturnType<typeof createServer>;
let mockBaseUrl = "";
const seen: RecordedRequest[] = [];

const serverConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "importer-admin-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "http-importers-worker",
  rateLimitPerMinute: 10_000,
  rateLimitStore: "memory",
  maxConcurrentRequests: 100,
  maxRequestsPerSocket: 100,
  requestTimeoutMs: 30_000,
  dbPoolMax: 10,
  corsAllowedOrigins: [],
  registrationMode: "invite",
  secretsKey: "http-importers-secret-key-32chars!",
};

function mockJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function startMockServer(): Promise<void> {
  mockServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    seen.push({
      method: req.method ?? "GET",
      path: url.pathname,
      search: url.search,
      headers: req.headers,
    });
    if (url.pathname === "/health") {
      mockJson(res, { ok: true });
      return;
    }
    const productMatch = url.pathname.match(/^\/products\/([^/]+)$/);
    if (productMatch && req.method === "GET") {
      if (req.headers.authorization !== `Bearer ${IMPORT_BEARER_SECRET}`) {
        mockJson(res, { error: "unauthorized" }, 401);
        return;
      }
      const sku = decodeURIComponent(productMatch[1]!);
      mockJson(res, {
        sku,
        name: "Widget",
        stock: 12,
        price: 29.99,
        internalCost: 8.5,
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
  key = "importer-admin-key",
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
    if (["completed", "failed", "cancelled"].includes(result.body.run?.status)) {
      return result.body.run;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("run did not finish");
}

function buildProductOpenApiSpec(options: {
  baseUrl: string;
  description?: string;
  includeCurrency?: boolean;
  includeOldLookup?: boolean;
  includeListProducts?: boolean;
}): string {
  const paths: Record<string, unknown> = {
    "/products/{sku}": {
      get: {
        operationId: "lookupProduct",
        summary: "Look up product",
        ...(options.description !== undefined ? { description: options.description } : {}),
        tags: ["inventory"],
        parameters: [
          {
            name: "sku",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
          ...(options.includeCurrency
            ? [
                {
                  name: "currency",
                  in: "query",
                  required: false,
                  schema: { type: "string" },
                },
              ]
            : []),
        ],
        responses: {
          "200": {
            description: "Product details",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    name: { type: "string" },
                    stock: { type: "integer" },
                    price: { type: "number" },
                  },
                  required: ["name", "stock", "price"],
                },
              },
            },
          },
        },
      },
    },
  };
  if (options.includeOldLookup) {
    paths["/legacy/items/{sku}"] = {
      get: {
        operationId: "oldLookup",
        summary: "Legacy product lookup",
        tags: ["inventory"],
        parameters: [
          { name: "sku", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: { "200": { description: "OK" } },
      },
    };
  }
  if (options.includeListProducts) {
    paths["/products"] = {
      get: {
        operationId: "listProducts",
        summary: "List products",
        tags: ["inventory"],
        responses: { "200": { description: "OK" } },
      },
    };
  }
  return JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Inventory API", version: "1.0.0" },
    servers: [{ url: options.baseUrl }],
    paths,
  });
}

function normalizeSchema(schema: Record<string, any>) {
  return {
    type: schema.type,
    properties: schema.properties,
    required: [...(schema.required ?? [])].sort(),
    additionalProperties: schema.additionalProperties,
  };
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
    apiKey: "importer-admin-key",
  });
  seen.length = 0;
});

describe("OpenAPI 3.0/3.1 importer", () => {
  it("parses JSON 3.0.3 and YAML 3.1.0 specs, groups/filters operations, detects collisions, and redacts example secrets", async () => {
    const jsonSpec = JSON.stringify({
      openapi: "3.0.3",
      info: {
        title: `Catalog API ${SPEC_EXAMPLE_SK}`,
        version: "1.0.0",
      },
      servers: [{ url: "https://93.184.216.34/v1" }],
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
          basicAuth: { type: "http", scheme: "basic" },
          headerKey: { type: "apiKey", in: "header", name: "X-API-Key" },
          queryKey: { type: "apiKey", in: "query", name: "api_key" },
          oauthScheme: { type: "oauth2", flows: {} },
          oidcScheme: { type: "openIdConnect", openIdConnectUrl: "https://93.184.216.34/.well-known" },
        },
        schemas: {
          "v1/item~meta": {
            type: "object",
            properties: {
              sku: { type: "string", description: `Example Bearer ${SPEC_EXAMPLE_BEARER}` },
              qty: { type: "integer" },
            },
            required: ["sku", "qty"],
          },
        },
      },
      paths: {
        "/orders/{id}": {
          get: {
            operationId: "lookupOrder",
            summary: "Lookup order",
            description: `Call with Authorization: Bearer ${SPEC_EXAMPLE_BEARER}`,
            tags: ["orders"],
            parameters: [
              {
                name: "id",
                in: "path",
                required: true,
                description: `Token sample ${SPEC_EXAMPLE_SK}`,
                schema: { type: "string" },
              },
            ],
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/v1~1item~0meta" },
                  },
                },
              },
            },
          },
          post: {
            operationId: "lookupOrder",
            summary: "Upload order file",
            tags: ["writes"],
            requestBody: {
              required: true,
              content: {
                "multipart/form-data": {
                  schema: { type: "object", properties: { file: { type: "string" } } },
                },
              },
            },
            responses: { "201": { description: "Created" } },
          },
        },
        "/items": {
          post: {
            operationId: "createRecord",
            summary: "Create record",
            tags: ["items"],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/v1~1item~0meta" },
                },
              },
            },
            responses: { "201": { description: "Created" } },
          },
        },
      },
    });

    const preview = await previewOpenApiImport({
      specText: jsonSpec,
      existingTools: [{ id: "tool-existing-1", name: "create_record", config: {} }],
    });

    expect(preview.openapiVersion).toBe("3.0.3");
    expect(preview.totalOperations).toBe(3);
    expect(JSON.stringify(preview)).not.toContain(SPEC_EXAMPLE_BEARER);
    expect(JSON.stringify(preview)).not.toContain(SPEC_EXAMPLE_SK);

    expect(preview.supportedSecuritySchemes.map((s) => s.name).sort()).toEqual([
      "basicAuth",
      "bearerAuth",
      "headerKey",
      "queryKey",
    ]);
    expect(preview.unsupportedSecuritySchemes.map((s) => s.name).sort()).toEqual([
      "oauthScheme",
      "oidcScheme",
    ]);

    const getOrder = preview.operations.find((op) => op.method === "GET");
    expect(getOrder?.selectedByDefault).toBe(true);
    expect(getOrder?.draft.inputs.find((f) => f.name === "id")?.required).toBe(true);
    expect(getOrder?.draft.response?.outputSchema?.required).toEqual(["sku", "qty"]);

    const multipartOp = preview.operations.find(
      (op) => op.method === "POST" && op.path === "/orders/{id}",
    );
    expect(multipartOp?.selectedByDefault).toBe(false);
    expect(multipartOp?.requiresApproval).toBe(true);
    expect(multipartOp?.unresolvedMappings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          location: "body",
          name: "multipart/form-data",
          reason: "unsupported_media_type",
        }),
      ]),
    );

    const createOp = preview.operations.find((op) => op.name === "create_record");
    expect(createOp?.selectedByDefault).toBe(false);
    expect(createOp?.draft.inputs.filter((f) => f.required).map((f) => f.name).sort()).toEqual([
      "qty",
      "sku",
    ]);

    expect(preview.groupsByTag.map((g) => g.tag)).toEqual(["items", "orders", "writes"]);
    expect(preview.nameCollisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "lookup_order", reason: "within_spec", count: 2 }),
        expect.objectContaining({
          name: "create_record",
          reason: "existing_tool",
          existingToolId: "tool-existing-1",
        }),
      ]),
    );

    const filtered = await previewOpenApiImport({
      specText: jsonSpec,
      method: "get",
      tag: "orders",
      search: "lookup",
    });
    expect(filtered.totalOperations).toBe(3);
    expect(filtered.operations).toHaveLength(1);
    expect(filtered.operations[0]?.method).toBe("GET");

    const yamlSpec = [
      "openapi: 3.1.0",
      "info:",
      "  title: YAML Inventory",
      "  version: '2.0'",
      "servers:",
      "  - url: https://93.184.216.34",
      "paths:",
      "  /records:",
      "    get:",
      "      operationId: listRecords",
      "      tags:",
      "        - records",
      "      responses:",
      "        '200':",
      "          description: OK",
    ].join("\n");
    const yamlPreview = await previewOpenApiImport({ specText: yamlSpec });
    expect(yamlPreview.openapiVersion).toBe("3.1.0");
    expect(yamlPreview.operations.map((o) => o.name)).toEqual(["list_records"]);
  });

  it("rejects Swagger 2.0, detects circular $refs, and blocks external $refs without fetching", async () => {
    const swagger2 = JSON.stringify({
      swagger: "2.0",
      info: { title: "Old API", version: "1.0" },
      paths: {},
    });
    await expect(previewOpenApiImport({ specText: swagger2 })).rejects.toMatchObject({
      name: OpenApiImportError.name,
      code: "UNSUPPORTED_OPENAPI_VERSION",
    });

    const circularSpec = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Cycle", version: "1.0" },
      paths: {
        "/nodes": {
          post: {
            operationId: "createNode",
            requestBody: {
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Node" },
                },
              },
            },
            responses: { "200": { description: "OK" } },
          },
        },
      },
      components: {
        schemas: {
          Node: {
            type: "object",
            properties: {
              next: { $ref: "#/components/schemas/Node" },
            },
          },
        },
      },
    });
    await expect(previewOpenApiImport({ specText: circularSpec })).rejects.toMatchObject({
      code: "CIRCULAR_REF",
    });

    let externalFetchCalls = 0;
    const externalSpec = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "External", version: "1.0" },
      paths: {
        "/items": {
          post: {
            operationId: "createItem",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { $ref: "https://93.184.216.34/external-schema.json#/Item" },
                },
              },
            },
            responses: { "200": { description: "OK" } },
          },
        },
      },
    });
    const externalPreview = await previewOpenApiImport({
      specText: externalSpec,
      fetchImpl: (async () => {
        externalFetchCalls += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    expect(externalFetchCalls).toBe(0);
    expect(externalPreview.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "EXTERNAL_REF_BLOCKED" })]),
    );
    expect(externalPreview.operations[0]?.unresolvedMappings).toEqual(
      expect.arrayContaining([expect.objectContaining({ reason: "EXTERNAL_REF_BLOCKED" })]),
    );
  });

  it("enforces SSRF guards and MAX_SPEC_BYTES on specUrl imports", async () => {
    await expect(
      previewOpenApiImport({
        specUrl: "http://93.184.216.34/openapi.json",
        allowPrivateUrls: false,
      }),
    ).rejects.toMatchObject({ code: "INSECURE_SPEC_URL" });

    const seenTargets: string[] = [];
    await expect(
      previewOpenApiImport({
        specUrl: "https://93.184.216.34/start.json",
        allowPrivateUrls: false,
        fetchImpl: (async (input) => {
          seenTargets.push(String(input));
          return new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/latest/meta-data" },
          });
        }) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "INSECURE_SPEC_URL" });
    expect(seenTargets).toEqual(["https://93.184.216.34/start.json"]);

    seenTargets.length = 0;
    await expect(
      previewOpenApiImport({
        specUrl: "https://93.184.216.34/start.json",
        allowPrivateUrls: false,
        fetchImpl: (async (input) => {
          seenTargets.push(String(input));
          return new Response(null, {
            status: 302,
            headers: { location: "https://10.0.0.5/openapi.json" },
          });
        }) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "HTTP_PRIVATE_ADDRESS_BLOCKED" });
    expect(seenTargets).toEqual(["https://93.184.216.34/start.json"]);

    await expect(
      previewOpenApiImport({
        specUrl: "https://93.184.216.34/huge-header.json",
        allowPrivateUrls: false,
        fetchImpl: (async () =>
          new Response("{}", {
            status: 200,
            headers: { "content-length": String(MAX_SPEC_BYTES + 1) },
          })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "SPEC_TOO_LARGE", statusCode: 413 });

    const oversizedBody = "a".repeat(MAX_SPEC_BYTES + 128);
    await expect(
      previewOpenApiImport({
        specUrl: "https://93.184.216.34/huge-stream.json",
        allowPrivateUrls: false,
        fetchImpl: (async () => new Response(oversizedBody, { status: 200 })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "SPEC_TOO_LARGE", statusCode: 413 });
  });

  it("exposes preview and Swagger 2.0 rejection via POST /v1/tools/http/import/openapi/preview", async () => {
    await startApp([]);
    const ok = await apiRequest("POST", "/v1/tools/http/import/openapi/preview", {
      specText: buildProductOpenApiSpec({ baseUrl: mockBaseUrl, includeListProducts: true }),
      method: "GET",
    });
    expect(ok.status).toBe(200);
    expect(ok.body.totalOperations).toBe(2);
    expect(ok.body.groupsByTag[0]?.tag).toBe("inventory");

    const bad = await apiRequest("POST", "/v1/tools/http/import/openapi/preview", {
      specText: JSON.stringify({ swagger: "2.0", info: { title: "Legacy", version: "1" }, paths: {} }),
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("UNSUPPORTED_OPENAPI_VERSION");
  });
});

describe("cURL importer", () => {
  it("rejects shell expansion, shell operators, file access flags, and unknown flags", () => {
    const shellExpansionCases = [
      "curl https://93.184.216.34/items?token=$TOKEN",
      'curl "https://93.184.216.34/items?home=${HOME}"',
      "curl https://93.184.216.34/$(id)",
      "curl `whoami`",
      "curl https://93.184.216.34/items | jq .",
      "curl https://93.184.216.34/items ; id",
      "curl https://93.184.216.34/items && echo ok",
      "curl https://93.184.216.34/items > /tmp/out",
    ];
    for (const cmd of shellExpansionCases) {
      expect(() => parseCurlCommand(cmd), `expected shell rejection for: ${cmd}`).toThrowError(
        CurlImportError,
      );
      try {
        parseCurlCommand(cmd);
      } catch (err) {
        expect((err as CurlImportError).code).toBe("CURL_SHELL_EXPANSION_REJECTED");
      }
    }

    const fileAccessCases = [
      "curl -d @/etc/passwd https://93.184.216.34/items",
      "curl --data-urlencode payload@/etc/passwd https://93.184.216.34/items",
      "curl -F file=@/tmp/a.txt https://93.184.216.34/upload",
      "curl -T /tmp/a.txt https://93.184.216.34/upload",
      "curl -K /tmp/curl.cfg https://93.184.216.34/items",
      "curl --netrc https://93.184.216.34/items",
      "curl -o /tmp/out.json https://93.184.216.34/items",
      "curl -c /tmp/cookies.txt https://93.184.216.34/items",
      "curl -b /tmp/cookies.txt https://93.184.216.34/items",
    ];
    for (const cmd of fileAccessCases) {
      try {
        parseCurlCommand(cmd);
        expect.unreachable(`expected file rejection for: ${cmd}`);
      } catch (err) {
        expect((err as CurlImportError).code).toBe("CURL_FILE_ACCESS_REJECTED");
      }
    }

    try {
      parseCurlCommand("curl --bogus https://93.184.216.34/items");
      expect.unreachable("expected unknown flag rejection");
    } catch (err) {
      expect((err as CurlImportError).code).toBe("CURL_UNSUPPORTED_FLAG");
    }
  });

  it("parses multiline continuations, flags, and strips/redacts every credential form", async () => {
    const multilinePost = [
      "curl -X POST \\",
      "  -H 'Content-Type: application/json' \\",
      `  -H 'Authorization: Bearer ${CURL_BEARER_SECRET}' \\`,
      `  -H 'X-API-Key: ${CURL_API_KEY_HDR}' \\`,
      `  -u alice:${CURL_USER_PASS} \\`,
      `  --data-raw '{"name":"Widget","stock":5,"featured":true}' \\`,
      `  'https://93.184.216.34/products/sku-123?region=us&api_key=${CURL_API_KEY_QP}'`,
    ].join("\n");

    const preview = await previewCurlImport({
      command: multilinePost,
      promoteInputs: [
        { location: "path", key: "sku-123", inputName: "sku" },
        { location: "query", key: "region", inputName: "region" },
        { location: "body", key: "stock", inputName: "stock" },
      ],
    });

    const serialized = JSON.stringify(preview);
    for (const secret of [
      CURL_BEARER_SECRET,
      CURL_API_KEY_HDR,
      CURL_USER_PASS,
      CURL_API_KEY_QP,
    ]) {
      expect(serialized).not.toContain(secret);
    }

    expect(preview.detectedAuth.length).toBeGreaterThanOrEqual(4);
    expect(preview.detectedAuth.every((a) => a.secretRedacted === true)).toBe(true);
    expect(preview.draft.method).toBe("POST");
    expect(preview.draft.pathTemplate).toBe("/products/{sku}");
    expect(preview.draft.inputs).toEqual([
      { name: "sku", type: "string", required: true },
      { name: "region", type: "string", required: true },
      { name: "stock", type: "integer", required: true },
    ]);
    expect(preview.remainingLiterals.queryParams).toEqual({});
    expect(preview.remainingLiterals.headers).not.toHaveProperty("authorization");
    expect(preview.remainingLiterals.headers).not.toHaveProperty("x-api-key");
    expect(preview.remainingLiterals.bodyFields).toEqual({ name: "Widget", featured: true });

    const basicAndGetData = parseCurlCommand(
      [
        "curl -G",
        `-H 'Authorization: Basic ${CURL_BASIC_HEADER}'`,
        `-d 'api_key=${CURL_GET_DATA_KEY}'`,
        "--data-urlencode 'filter=active items'",
        "'https://93.184.216.34/records'",
      ].join(" "),
    );
    const basicSerialized = JSON.stringify(basicAndGetData);
    expect(basicSerialized).not.toContain(CURL_BASIC_HEADER);
    expect(basicSerialized).not.toContain(CURL_BASIC_PASS);
    expect(basicSerialized).not.toContain(CURL_GET_DATA_KEY);
    expect(basicAndGetData.method).toBe("GET");
    expect(basicAndGetData.queryParams).toEqual({ filter: "active items" });
    expect(basicAndGetData.detectedAuth).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "basic", location: "header", secretRedacted: true }),
        expect.objectContaining({
          type: "api_key",
          location: "query",
          name: "api_key",
          secretRedacted: true,
        }),
      ]),
    );
  });

  it("previews cURL commands via POST /v1/tools/http/import/curl/preview without leaking credentials", async () => {
    await startApp([]);
    const res = await apiRequest("POST", "/v1/tools/http/import/curl/preview", {
      command: `curl -H 'Authorization: Bearer ${CURL_BEARER_SECRET}' 'https://93.184.216.34/products/sku-123'`,
      promoteInputs: [{ location: "path", key: "sku-123", inputName: "sku" }],
      name: "lookup_product",
    });
    expect(res.status).toBe(200);
    expect(res.body.name).toBe("lookup_product");
    expect(res.body.draft.pathTemplate).toBe("/products/{sku}");
    expect(res.body.detectedAuth).toEqual([
      expect.objectContaining({ type: "bearer", location: "header", secretRedacted: true }),
    ]);
    expect(JSON.stringify(res.body)).not.toContain(CURL_BEARER_SECRET);
  });
});

describe("§8.2 Import parity and safe reimport", () => {
  it("produces equivalent schema, destination, and projected output across manual, cURL, and OpenAPI 3.1 sources", async () => {
    const responseProjection = {
      fields: {
        name: "name",
        stock: "stock",
        price: "price",
      },
    };

    const manualSpec: HttpActionSpec = {
      method: "GET",
      pathTemplate: "/products/{sku}",
      inputs: [{ name: "sku", type: "string", required: true }],
      pathParams: { sku: { source: "input", input: "sku" } },
      response: responseProjection,
    };

    const curlPreview = await previewCurlImport({
      command: `curl -H 'Authorization: Bearer ${CURL_BEARER_SECRET}' 'https://93.184.216.34/products/sku-123'`,
      promoteInputs: [{ location: "path", key: "sku-123", inputName: "sku" }],
    });
    const curlSpec: HttpActionSpec = {
      ...curlPreview.draft,
      response: responseProjection,
    };

    const openApiPreview = await previewOpenApiImport({
      specText: buildProductOpenApiSpec({ baseUrl: mockBaseUrl }),
    });
    const openApiSpec: HttpActionSpec = {
      ...openApiPreview.operations[0]!.draft,
      response: responseProjection,
    };

    const compiledManual = compileHttpActionDraft({ name: "lookup_manual", httpAction: manualSpec });
    const compiledCurl = compileHttpActionDraft({ name: "lookup_curl", httpAction: curlSpec });
    const compiledOpenApi = compileHttpActionDraft({
      name: "lookup_openapi",
      httpAction: openApiSpec,
    });

    expect(compiledManual.valid).toBe(true);
    expect(compiledCurl.valid).toBe(true);
    expect(compiledOpenApi.valid).toBe(true);

    expect(normalizeSchema(compiledCurl.compiled!.inputSchema)).toEqual(
      normalizeSchema(compiledManual.compiled!.inputSchema),
    );
    expect(normalizeSchema(compiledOpenApi.compiled!.inputSchema)).toEqual(
      normalizeSchema(compiledManual.compiled!.inputSchema),
    );

    const { capturedRequests } = await startApp([
      { toolCalls: [{ callId: "c1", name: "lookup_manual", arguments: { sku: "sku-123" } }] },
      { content: "manual ok" },
      { toolCalls: [{ callId: "c2", name: "lookup_curl", arguments: { sku: "sku-123" } }] },
      { content: "curl ok" },
      { toolCalls: [{ callId: "c3", name: "lookup_openapi", arguments: { sku: "sku-123" } }] },
      { content: "openapi ok" },
    ]);

    const connRes = await apiRequest("POST", "/v1/http-connections", {
      name: "Parity Backend",
      baseUrl: mockBaseUrl,
      healthPath: "/health",
      authType: "bearer",
      secret: IMPORT_BEARER_SECRET,
    });
    expect(connRes.status).toBe(201);
    const connectionId = connRes.body.connection.id as string;

    const toolIds: string[] = [];
    for (const [name, spec] of [
      ["lookup_manual", manualSpec],
      ["lookup_curl", curlSpec],
      ["lookup_openapi", openApiSpec],
    ] as const) {
      const created = await apiRequest("POST", "/v1/tools", {
        name,
        kind: "http",
        connectionId,
        httpAction: spec,
      });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      toolIds.push(created.body.id as string);
    }

    const agent = await apiRequest("POST", "/v1/agents", {
      name: "parity-agent",
      config: {
        instructions: "Look up products.",
        model: { model: "scripted" },
        toolIds,
      },
    });
    expect(agent.status).toBe(200);
    const deployed = await apiRequest("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployed.status).toBe(200);
    const session = await apiRequest("POST", "/v1/sessions", { deploymentId: deployed.body.id });
    expect(session.status).toBe(200);

    for (const label of ["manual", "curl", "openapi"]) {
      const sent = await apiRequest("POST", `/v1/sessions/${session.body.id}/messages`, {
        content: `lookup via ${label}`,
      });
      expect(sent.status).toBe(200);
      const run = await pollRun(sent.body.runId);
      expect(run.status).toBe("completed");
    }

    expect(seen).toHaveLength(3);
    for (const hit of seen) {
      expect(hit.method).toBe("GET");
      expect(hit.path).toBe("/products/sku-123");
      expect(hit.search).toBe("");
      expect(hit.headers.authorization).toBe(`Bearer ${IMPORT_BEARER_SECRET}`);
    }

    const toolReplies = capturedRequests
      .flatMap((req) => req.messages)
      .filter((msg) => msg.role === "tool");
    const uniqueOutputs = new Set(
      toolReplies.map((msg) =>
        JSON.stringify(typeof msg.content === "string" ? JSON.parse(msg.content) : msg.content),
      ),
    );
    expect(uniqueOutputs.size).toBe(1);
    const singleOutput = JSON.parse([...uniqueOutputs][0]!) as Record<string, unknown>;
    expect(singleOutput).toEqual({ name: "Widget", stock: 12, price: 29.99 });
    expect(singleOutput).not.toHaveProperty("internalCost");
  });

  it("commits an OpenAPI import to one shared connection, reports reimport diffs, appends v2, and keeps a v1 agent stable", async () => {
    const { capturedRequests } = await startApp([
      { toolCalls: [{ callId: "c-v1", name: "lookup_product", arguments: { sku: "sku-123" } }] },
      { content: "v1 ok" },
    ]);

    const v1Spec = buildProductOpenApiSpec({
      baseUrl: mockBaseUrl,
      description: "Initial lookup description",
      includeOldLookup: true,
    });
    const v1Preview = await apiRequest("POST", "/v1/tools/http/import/openapi/preview", {
      specText: v1Spec,
    });
    expect(v1Preview.status).toBe(200);

    const committedV1 = await apiRequest("POST", "/v1/tools/http/import/commit", {
      connection: {
        name: "Shared Catalog",
        baseUrl: mockBaseUrl,
        healthPath: "/health",
        authType: "bearer",
        secret: IMPORT_BEARER_SECRET,
      },
      operations: (v1Preview.body.operations as Array<Record<string, any>>).map((op) => ({
        name: op.name,
        description: op.description,
        httpAction: op.draft,
      })),
    });
    expect(committedV1.status, JSON.stringify(committedV1.body)).toBe(200);
    expect(committedV1.body.connection.name).toBe("Shared Catalog");
    expect(committedV1.body.created).toHaveLength(2);
    expect(committedV1.body.updated).toHaveLength(0);

    const sharedConnectionId = committedV1.body.connectionId as string;
    const lookupCreated = (
      committedV1.body.created as Array<{ id: string; versionId: string; name: string; version: number }>
    ).find((t) => t.name === "lookup_product")!;
    expect(lookupCreated.version).toBe(1);

    const agent = await apiRequest("POST", "/v1/agents", {
      name: "v1-pinned-agent",
      config: {
        instructions: "Look up products using v1.",
        model: { model: "scripted" },
        toolIds: [lookupCreated.id],
      },
    });
    expect(agent.status).toBe(200);
    const deployed = await apiRequest("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployed.status).toBe(200);

    const bindingBefore = await db.one<{ tool_version_id: string }>(
      `select avt.tool_version_id
       from deployments d
       join agent_version_tools avt on avt.version_id = d.version_id
       where d.id = $1 and avt.tool_id = $2`,
      [deployed.body.id, lookupCreated.id],
    );
    expect(bindingBefore?.tool_version_id).toBe(lookupCreated.versionId);

    // Reimport modified spec: edits lookup_product, removes old_lookup, adds list_products.
    const v2Spec = buildProductOpenApiSpec({
      baseUrl: mockBaseUrl,
      description: "Updated lookup description with currency",
      includeCurrency: true,
      includeOldLookup: false,
      includeListProducts: true,
    });
    const v2Preview = await apiRequest("POST", "/v1/tools/http/import/openapi/preview", {
      specText: v2Spec,
    });
    expect(v2Preview.status).toBe(200);
    expect(v2Preview.body.diff.additions.map((e: { name: string }) => e.name)).toEqual([
      "list_products",
    ]);
    expect(v2Preview.body.diff.removals.map((e: { name: string }) => e.name)).toEqual([
      "old_lookup",
    ]);
    expect(v2Preview.body.diff.edits).toHaveLength(1);
    expect(v2Preview.body.diff.edits[0].name).toBe("lookup_product");
    expect(v2Preview.body.diff.edits[0].changes).toEqual(
      expect.arrayContaining(["inputs", "queryParams", "specDigest"]),
    );

    const editedOp = (v2Preview.body.operations as Array<Record<string, any>>).find(
      (op) => op.name === "lookup_product",
    )!;
    const committedV2 = await apiRequest("POST", "/v1/tools/http/import/commit", {
      connectionId: sharedConnectionId,
      operations: [
        {
          name: editedOp.name,
          description: editedOp.description,
          httpAction: editedOp.draft,
        },
      ],
    });
    expect(committedV2.status, JSON.stringify(committedV2.body)).toBe(200);
    expect(committedV2.body.created).toHaveLength(0);
    expect(committedV2.body.updated).toEqual([
      expect.objectContaining({
        id: lookupCreated.id,
        name: "lookup_product",
        version: 2,
      }),
    ]);

    const toolDetail = await apiRequest("GET", `/v1/tools/${lookupCreated.id}`);
    expect(toolDetail.status).toBe(200);
    const versions = toolDetail.body.versions as Array<{
      id: string;
      version: number;
      schema: { properties: Record<string, unknown> };
      config: { httpAction: HttpActionSpec };
    }>;
    const v1Row = versions.find((v) => v.version === 1)!;
    const v2Row = versions.find((v) => v.version === 2)!;
    expect(Object.keys(v1Row.schema.properties)).toEqual(["sku"]);
    expect(Object.keys(v2Row.schema.properties).sort()).toEqual(["currency", "sku"]);
    expect(v1Row.config.httpAction.queryParams).toBeUndefined();
    expect(v2Row.config.httpAction.queryParams).toHaveProperty("currency");

    const bindingAfter = await db.one<{ tool_version_id: string }>(
      `select avt.tool_version_id
       from deployments d
       join agent_version_tools avt on avt.version_id = d.version_id
       where d.id = $1 and avt.tool_id = $2`,
      [deployed.body.id, lookupCreated.id],
    );
    expect(bindingAfter?.tool_version_id).toBe(lookupCreated.versionId);

    const session = await apiRequest("POST", "/v1/sessions", { deploymentId: deployed.body.id });
    expect(session.status).toBe(200);
    const sent = await apiRequest("POST", `/v1/sessions/${session.body.id}/messages`, {
      content: "check sku-123 on v1",
    });
    expect(sent.status).toBe(200);
    const run = await pollRun(sent.body.runId);
    expect(run.status).toBe("completed");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe("/products/sku-123");
    expect(seen[0]?.search).toBe("");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${IMPORT_BEARER_SECRET}`);
    expect(capturedRequests.length).toBeGreaterThanOrEqual(2);
  });
});
