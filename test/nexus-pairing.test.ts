import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  SignJWT,
  calculateJwkThumbprint,
  decodeJwt,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  importJWK,
  compactVerify,
  type JWK,
} from "jose";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { configFromEnv, type ServerConfig } from "../packages/core/src/config.js";
import {
  NEXUS_PAIRING_PERMISSIONS,
  PAIRING_PERMISSION_PRESETS,
  runStartupEnrollment,
} from "../packages/core/src/nexus-pairing.js";
import { NexusBrowserApprovalService } from "../packages/core/src/nexus-browser-approval.js";
import { createScriptedModelAdapter } from "@kasitek/runtime";

const execFileAsync = promisify(execFile);

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for Nexus pairing tests");

interface CloudKey {
  privateKey: CryptoKey;
  publicJwk: JWK;
  kid: string;
}

interface BrowserKey {
  privateKey: CryptoKey;
  publicJwk: JWK;
  jkt: string;
}

let db: Database;
let app: FastifyInstance;
let cloudServer: Server;
let cloudIssuer = "";
let cloudKey: CloudKey;
let cloudJwks = { keys: [] as JWK[] };
let serverId = "";
let serverInfo: string;
let pairingId = "";
let adminHeaders: Record<string, string>;
let pairingCode = "";
let accessPairingId = "";
const managedSearchCalls: Array<{ authorization: string | null; body: Record<string, unknown> }> = [];

function b64url(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

async function makeCloudKey(): Promise<CloudKey> {
  const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
  const exported = await exportJWK(publicKey);
  const publicJwk: JWK = { kty: "EC", crv: "P-256", x: exported.x, y: exported.y };
  const kid = await calculateJwkThumbprint(publicJwk, "sha256");
  return { privateKey, publicJwk, kid };
}

async function makeBrowserKey(): Promise<BrowserKey> {
  const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
  const exported = await exportJWK(publicKey);
  const publicJwk: JWK = { kty: "EC", crv: "P-256", x: exported.x, y: exported.y };
  return { privateKey, publicJwk, jkt: await calculateJwkThumbprint(publicJwk, "sha256") };
}

async function dpopProof(
  key: BrowserKey,
  input: { method: string; url: string; token?: string; iat?: number; htu?: string; htm?: string; omitAth?: boolean; omitJti?: boolean },
): Promise<string> {
  const target = new URL(input.url);
  const payload: Record<string, unknown> = {
    htm: input.htm ?? input.method.toUpperCase(),
    htu: input.htu ?? `${target.origin}${target.pathname}`,
    iat: input.iat ?? Math.floor(Date.now() / 1000),
  };
  if (!input.omitJti) payload.jti = `proof-${randomUUID()}`;
  if (input.token && !input.omitAth) payload.ath = b64url(input.token);
  return new SignJWT(payload)
    .setProtectedHeader({ typ: "dpop+jwt", alg: "ES256", jwk: key.publicJwk })
    .sign(key.privateKey);
}

async function signCloudToken(
  claims: Record<string, unknown>,
  options: {
    key?: CloudKey;
    issuer?: string;
    expiresInSeconds?: number;
    iatOffset?: number;
  } = {},
): Promise<string> {
  const key = options.key ?? cloudKey;
  const iat = Math.floor(Date.now() / 1000) + (options.iatOffset ?? 0);
  const exp = iat + (options.expiresInSeconds ?? 300);
  return new SignJWT({ ...claims, jti: claims.jti ?? randomUUID() })
    .setProtectedHeader({ alg: "ES256", kid: key.kid, typ: "JWT" })
    .setIssuer(options.issuer ?? cloudIssuer)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(key.privateKey);
}

async function createPairing(
  overrides: {
    workspaceId?: string;
    permissions?: string[];
    ttlSeconds?: number;
    cloudIssuer?: string;
    serverUrl?: string;
  } = {},
): Promise<{ code: string; pairingId: string; response: { statusCode: number; json: () => any } }> {
  const response = await app.inject({
    method: "POST",
    url: "/v1/pairing/requests",
    headers: adminHeaders,
    payload: {
      cloudIssuer: overrides.cloudIssuer ?? cloudIssuer,
      cloudWorkspaceId: overrides.workspaceId ?? `ws-${randomUUID()}`,
      serverUrl: overrides.serverUrl ?? "http://127.0.0.1:3100",
      product: "nexus",
      permissions: overrides.permissions ?? ["agents:read", "runs:read", "sessions:write", "sessions:read"],
      ...(overrides.ttlSeconds !== undefined ? { ttlSeconds: overrides.ttlSeconds } : {}),
    },
  });
  const body = response.json() as any;
  return { code: body.code, pairingId: body.pairing?.id, response: { statusCode: response.statusCode, json: () => body } };
}

async function inspect(code: string) {
  const response = await app.inject({
    method: "POST",
    url: "/v1/pairing/inspect",
    payload: { code },
  });
  return response;
}

async function complete(options: {
  code: string;
  grant: string;
  key: BrowserKey;
  token?: string;
  endpoint?: string;
  dpopOverride?: string;
  authorization?: string;
  omitDpop?: boolean;
}) {
  const endpoint = options.endpoint ?? "/v1/pairing/complete";
  const proof =
    options.dpopOverride ??
    (await dpopProof(options.key, {
      method: "POST",
      url: `http://127.0.0.1:3100${endpoint}`,
      ...(options.token ? { token: options.token } : {}),
    }));
  return app.inject({
    method: "POST",
    url: endpoint,
    headers: {
      authorization: options.authorization ?? `DPoP ${options.grant}`,
      ...(options.omitDpop ? {} : { dpop: proof }),
    },
    payload: { code: options.code },
  });
}

async function accessToken(input: {
  pairingId: string;
  workspaceId: string;
  subject: string;
  permissions: string[];
  key: BrowserKey;
  audience?: string;
  issuer?: string;
  cloudKeyOverride?: CloudKey;
  expiresInSeconds?: number;
  tokenType?: string;
  tokenUse?: string;
}) {
  return signCloudToken(
    {
      type: input.tokenType ?? "nexus-delegated-access",
      token_use: input.tokenUse ?? "nexus-delegated-access",
      aud: input.audience ?? serverId,
      sub: input.subject,
      email: `${input.subject}@example.com`,
      name: input.subject,
      workspace: input.workspaceId,
      pairing: input.pairingId,
      product: "nexus",
      permissions: input.permissions,
      cnf: { jkt: input.key.jkt },
    },
    {
      ...(input.issuer ? { issuer: input.issuer } : {}),
      ...(input.cloudKeyOverride ? { key: input.cloudKeyOverride } : {}),
      ...(input.expiresInSeconds !== undefined ? { expiresInSeconds: input.expiresInSeconds } : {}),
    },
  );
}

async function pairedRequest(
  token: string,
  key: BrowserKey,
  method: string,
  url: string,
  options: { proof?: string; omitProof?: boolean; headers?: Record<string, string>; payload?: unknown } = {},
) {
  const proof =
    options.proof ??
    (await dpopProof(key, { method, url: `http://127.0.0.1:3100${url}`, token }));
  return app.inject({
    method: method as never,
    url,
    headers: {
      authorization: `DPoP ${token}`,
      ...(options.omitProof ? {} : { dpop: proof }),
      ...(options.headers ?? {}),
    },
    ...(options.payload !== undefined ? { payload: options.payload } : {}),
  });
}

function config(): ServerConfig {
  return {
    port: 3100,
    databaseUrl,
    apiKey: "admin-key",
    tenantId: "tenant-pairing",
    principalId: "principal-admin",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "pairing-test",
    rateLimitPerMinute: 10_000,
    rateLimitStore: "memory",
    maxConcurrentRequests: 200,
    maxRequestsPerSocket: 1_000,
    requestTimeoutMs: 30_000,
    dbPoolMax: 10,
    registrationMode: "invite",
    secretsKey: "test-secrets-key-with-at-least-32-chars",
    ...(cloudIssuer ? { managedSearch: { endpointUrl: `${cloudIssuer}/v1/search` } } : {}),
    mcp: {
      enabled: true,
      catalogueEnabled: true,
      allowPrivateUrls: true,
      requestTimeoutMs: 5_000,
      maxConnectionsPerTenant: 50,
      discoveryCacheTtlMs: 60_000,
    },
  };
}

async function setupApp(): Promise<void> {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-pairing",
    principalId: "principal-admin",
    apiKey: "admin-key",
    role: "admin",
  });
  await seedIdentity(db, {
    tenantId: "tenant-pairing",
    principalId: "principal-user",
    apiKey: "user-key",
    role: "user",
    grants: ["agents:read"],
  });
  const configValue = config();
  app = buildApp({
    db,
    config: configValue,
    modelFactory: () => createScriptedModelAdapter([]),
  });
  await app.ready();
  adminHeaders = { authorization: "Bearer admin-key" };
  const created = await createPairing();
  pairingCode = created.code;
  pairingId = created.pairingId;
  const inspected = await inspect(pairingCode);
  expect(inspected.statusCode).toBe(200);
  serverInfo = inspected.json().serverInfo;
  const claims = decodeJwt(serverInfo);
  serverId = String(claims.serverId);
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  cloudKey = await makeCloudKey();
  cloudJwks = { keys: [{ ...cloudKey.publicJwk, kid: cloudKey.kid, alg: "ES256", use: "sig" }] };
  cloudServer = createServer(async (request, response) => {
    if (request.url === "/v1/search") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown>;
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        body = {};
      }
      managedSearchCalls.push({ authorization: request.headers.authorization ?? null, body });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          requestId: "paired-search-1",
          results: [
            {
              title: "Paired managed search",
              url: "https://example.com/paired-search",
              snippet: "Paired search fixture",
            },
          ],
        }),
      );
      return;
    }
    if (request.url === "/.well-known/nexus/jwks.json") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(cloudJwks));
      return;
    }
    if (request.url === "/.well-known/nexus/configuration") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ issuer: cloudIssuer, jwks_uri: `${cloudIssuer}/.well-known/nexus/jwks.json` }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => cloudServer.listen(0, "127.0.0.1", resolve));
  const address = cloudServer.address();
  if (!address || typeof address === "string") throw new Error("test cloud server has no port");
  cloudIssuer = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  // Reset legacy keys before each test; the Cloud test server keeps its key.
  cloudKey = cloudKey ?? (await makeCloudKey());
  managedSearchCalls.length = 0;
  await setupApp();
});

afterAll(async () => {
  if (app) await app.close();
  if (cloudServer) await new Promise<void>((resolve) => cloudServer.close(() => resolve()));
  if (db) await db.pool.end();
});

describe("Nexus Agent Server pairing", () => {
  it("requires a local admin to create, list and revoke pairings", async () => {
    const denied = await app.inject({
      method: "POST",
      url: "/v1/pairing/requests",
      headers: { authorization: "Bearer user-key" },
      payload: {
        cloudIssuer,
        cloudWorkspaceId: "ws-denied",
        serverUrl: "http://127.0.0.1:3100",
        product: "nexus",
        permissions: ["agents:read"],
      },
    });
    expect(denied.statusCode).toBe(403);
    const invalid = await app.inject({
      method: "POST",
      url: "/v1/pairing/requests",
      headers: adminHeaders,
      payload: {
        cloudIssuer,
        cloudWorkspaceId: "ws-invalid",
        serverUrl: "http://127.0.0.1:3100",
        product: "nexus",
        permissions: ["server:admin"],
      },
    });
    expect(invalid.statusCode).toBe(400);
    const httpIssuer = await app.inject({
      method: "POST",
      url: "/v1/pairing/requests",
      headers: adminHeaders,
      payload: {
        cloudIssuer: "http://cloud.example.com",
        cloudWorkspaceId: "ws-invalid",
        serverUrl: "http://127.0.0.1:3100",
        product: "nexus",
        permissions: ["agents:read"],
      },
    });
    expect(httpIssuer.statusCode).toBe(400);
    const listed = await app.inject({ method: "GET", url: "/v1/pairing", headers: adminHeaders });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().pairings.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(listed.json())).not.toContain(pairingCode);
    expect(JSON.stringify(listed.json())).not.toMatch(/codeHash|code_hash/);
  });

  it("inspect returns a signed server assertion bound to the exact issuer/workspace/origin", async () => {
    const response = await inspect(pairingCode);
    expect(response.statusCode).toBe(200);
    const token = response.json().serverInfo as string;
    const header = JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8"));
    expect(header.alg).toBe("ES256");
    expect(header.jwk.kty).toBe("EC");
    expect(header.jwk.d).toBeUndefined();
    const publicKey = await importJWK(header.jwk, "ES256");
    const verified = await compactVerify(token, publicKey);
    const payload = JSON.parse(new TextDecoder().decode(verified.payload));
    expect(payload.type).toBe("nexus-pairing-info");
    expect(payload.pairingId).toBe(pairingId);
    expect(payload.cloudIssuer).toBe(cloudIssuer);
    expect(payload.serverOrigin).toBe("http://127.0.0.1:3100");
    expect(payload.permissionCeiling).toEqual(["agents:read", "runs:read", "sessions:write", "sessions:read"]);
    expect(payload.iss).toBe(payload.serverId);

    const wrong = await inspect("nxp_wrong_code_000000000000000000000000");
    expect(wrong.statusCode).toBe(404);
    expect(wrong.json().error.code).toBe("PAIRING_CODE_INVALID");
  });

  it("complete rejects wrong workspace, audience, issuer, ceiling, expired token and invalid DPoP proofs", async () => {
    const browser = await makeBrowserKey();
    const workspaceId = `ws-${randomUUID()}`;
    const created = await createPairing({ workspaceId, permissions: ["agents:read", "runs:read"] });
    const inspected = await inspect(created.code);
    const info = decodeJwt(inspected.json().serverInfo);
    const infoServerId = String(info.serverId);
    const grantClaimsBase = {
      type: "nexus-pairing-grant",
      token_use: "nexus-pairing-grant",
      aud: infoServerId,
      sub: "cloud-user-1",
      email: "user@example.com",
      workspace: workspaceId,
      pairing: info.pairingId,
      product: "nexus",
      permissions: ["agents:read", "runs:read"],
      cnf: { jkt: browser.jkt },
    };
    const endpoint = "/v1/pairing/complete";
    const send = async (grant: string, overrides: Partial<Parameters<typeof complete>[0]> = {}) =>
      complete({
        code: created.code,
        grant,
        key: browser,
        token: grant,
        ...overrides,
      });

    const validGrant = await signCloudToken(grantClaimsBase);
    const wrongWorkspace = await send(
      await signCloudToken({ ...grantClaimsBase, workspace: "another-workspace" }),
    );
    expect(wrongWorkspace.statusCode).toBe(403);
    expect(wrongWorkspace.json().error.code).toBe("WORKSPACE_MISMATCH");

    const wrongAudience = await send(await signCloudToken({ ...grantClaimsBase, aud: "nxs_other_server" }));
    expect(wrongAudience.statusCode).toBe(401);

    const otherKey = await makeCloudKey();
    const attackerSigned = await send(
      await signCloudToken(grantClaimsBase, { key: otherKey }),
    );
    expect(attackerSigned.statusCode).toBe(401);

    const wrongIssuer = await send(
      await signCloudToken(grantClaimsBase, { issuer: "https://other.example" }),
    );
    expect(wrongIssuer.statusCode).toBe(401);

    const tooLong = await send(await signCloudToken(grantClaimsBase, { expiresInSeconds: 301 }));
    expect(tooLong.statusCode).toBe(401);

    const expiredGrant = await send(
      await signCloudToken(grantClaimsBase, { iatOffset: -400, expiresInSeconds: 60 }),
    );
    expect(expiredGrant.statusCode).toBe(401);

    const ceiling = await send(
      await signCloudToken({ ...grantClaimsBase, permissions: ["agents:read", "runs:read", "agents:write"] }),
    );
    expect(ceiling.statusCode).toBe(403);
    expect(ceiling.json().error.code).toBe("PERMISSION_CEILING_EXCEEDED");

    // Wrong DPoP proofs: key mismatch, URI mismatch, method mismatch, missing ath, old iat, missing proof.
    const otherBrowser = await makeBrowserKey();
    const wrongKey = await complete({
      code: created.code,
      grant: validGrant,
      key: otherBrowser,
      token: validGrant,
    });
    expect(wrongKey.statusCode).toBe(401);
    expect(wrongKey.json().error.code).toBe("DPOP_PROOF_INVALID");

    const wrongHtu = await send(validGrant, {
      dpopOverride: await dpopProof(browser, {
        method: "POST",
        url: "http://127.0.0.1:3100/v1/pairing/other",
        token: validGrant,
      }),
    });
    expect(wrongHtu.statusCode).toBe(401);
    const wrongHtm = await send(validGrant, {
      dpopOverride: await dpopProof(browser, {
        method: "GET",
        url: `http://127.0.0.1:3100${endpoint}`,
        token: validGrant,
      }),
    });
    expect(wrongHtm.statusCode).toBe(401);
    const noAth = await send(validGrant, {
      dpopOverride: await dpopProof(browser, {
        method: "POST",
        url: `http://127.0.0.1:3100${endpoint}`,
        omitAth: true,
      }),
    });
    expect(noAth.statusCode).toBe(401);
    const oldProof = await send(validGrant, {
      dpopOverride: await dpopProof(browser, {
        method: "POST",
        url: `http://127.0.0.1:3100${endpoint}`,
        token: validGrant,
        iat: Math.floor(Date.now() / 1000) - 300,
      }),
    });
    expect(oldProof.statusCode).toBe(401);
    const missingDpop = await complete({
      code: created.code,
      grant: validGrant,
      key: browser,
      token: validGrant,
      omitDpop: true,
    });
    expect(missingDpop.statusCode).toBe(401);

    const completed = await send(validGrant);
    expect(completed.statusCode).toBe(200);
    const receipt = completed.json().receipt as string;
    const receiptHeader = JSON.parse(Buffer.from(receipt.split(".")[0]!, "base64url").toString("utf8"));
    const receiptKey = await importJWK(receiptHeader.jwk, "ES256");
    const verifiedReceipt = JSON.parse(
      new TextDecoder().decode((await compactVerify(receipt, receiptKey)).payload),
    );
    expect(verifiedReceipt.type).toBe("nexus-pairing-receipt");
    expect(verifiedReceipt.pairingId).toBe(info.pairingId);
    expect(verifiedReceipt.cloudWorkspaceId).toBe(workspaceId);
    expect(verifiedReceipt.cloudIssuer).toBe(cloudIssuer);
    expect(verifiedReceipt.serverId).toBe(infoServerId);
    expect(verifiedReceipt.grantJti).toBe(decodeJwt(validGrant).jti);

    // Replaying the single-use code always fails.
    const replay = await send(validGrant);
    expect([404, 409, 410]).toContain(replay.statusCode);
    const inspectUsed = await inspect(created.code);
    expect(inspectUsed.statusCode).toBe(404);
  });

  it("accepts valid delegated access with individual identities and enforces ceiling, permissions, DPoP and replay", async () => {
    const browser = await makeBrowserKey();
    const workspaceId = `ws-${randomUUID()}`;
    const created = await createPairing({ workspaceId, permissions: ["agents:read", "runs:read", "sessions:write"] });
    const inspected = await inspect(created.code);
    const info = decodeJwt(inspected.json().serverInfo);
    const infoServerId = String(info.serverId);
    const grant = await signCloudToken({
      type: "nexus-pairing-grant",
      token_use: "nexus-pairing-grant",
      aud: infoServerId,
      sub: "owner-1",
      email: "owner@example.com",
      name: "Owner",
      workspace: workspaceId,
      pairing: info.pairingId,
      product: "nexus",
      permissions: ["agents:read", "runs:read", "sessions:write"],
      cnf: { jkt: browser.jkt },
    });
    const completed = await complete({ code: created.code, grant, key: browser, token: grant });
    expect(completed.statusCode).toBe(200);
    accessPairingId = String(info.pairingId);

    const token = await accessToken({
      pairingId: accessPairingId,
      workspaceId,
      subject: "user-a",
      permissions: ["agents:read", "runs:read", "sessions:write"],
      key: browser,
    });
    const meA = await pairedRequest(token, browser, "GET", "/v1/auth/me");
    expect(meA.statusCode).toBe(200);
    const identityA = meA.json();
    expect(identityA.role).toBe("user");
    expect(identityA.tenantId).toBe("tenant-pairing");
    expect(identityA.principalId).not.toBe("principal-admin");
    expect(identityA.grants).toEqual(["agents:read", "runs:read", "sessions:write"]);

    const tokenB = await accessToken({
      pairingId: accessPairingId,
      workspaceId,
      subject: "user-b",
      permissions: ["agents:read", "runs:read"],
      key: browser,
    });
    const meB = await pairedRequest(tokenB, browser, "GET", "/v1/auth/me");
    expect(meB.statusCode).toBe(200);
    expect(meB.json().principalId).not.toBe(identityA.principalId);
    expect(meB.json().role).toBe("user");
    expect(meB.json().grants).toEqual(["agents:read", "runs:read"]);

    // Channels use the same delegated read/author permissions as agents.
    const channelCatalogue = await pairedRequest(tokenB, browser, "GET", "/v1/channels/catalogue");
    expect(channelCatalogue.statusCode).toBe(200);
    expect(channelCatalogue.json().kinds.some((kind: { kind: string }) => kind.kind === "website")).toBe(true);
    const channelPreview = await pairedRequest(tokenB, browser, "GET", "/v1/channels/preview/widget.js");
    expect(channelPreview.statusCode).toBe(200);
    const deniedChannelWrite = await pairedRequest(tokenB, browser, "PATCH", "/v1/channels/missing", {
      payload: { revision: 1, status: "paused" },
    });
    expect(deniedChannelWrite.statusCode).toBe(403);
    expect(deniedChannelWrite.json().error.code).toBe("MISSING_PERMISSION");

    // Existing standalone SDK bearer auth still works untouched.
    const sdk = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: "Bearer user-key" },
    });
    expect(sdk.statusCode).toBe(200);
    expect(sdk.json().role).toBe("user");

    // Read permission allows listing agents; write/admin routes are forbidden.
    const agents = await pairedRequest(tokenB, browser, "GET", "/v1/workspace/agents");
    expect(agents.statusCode).toBe(200);
    const apiKeys = await pairedRequest(tokenB, browser, "GET", "/v1/api-keys");
    expect(apiKeys.statusCode).toBe(403);
    expect(apiKeys.json().error.code).toBe("PAIRED_ROUTE_FORBIDDEN");
    const createAgent = await pairedRequest(tokenB, browser, "POST", "/v1/workspace/agents", {
      payload: {
        name: "Unauthorized write",
        config: { instructions: "x", model: { model: "deterministic/scripted" } },
      },
    });
    expect(createAgent.statusCode).toBe(403);
    expect(createAgent.json().error.code).toBe("MISSING_PERMISSION");

    const providers = await pairedRequest(tokenB, browser, "GET", "/v1/provider-connections");
    expect(providers.statusCode).toBe(200);
    expect(providers.json().canManage).toBe(false);
    expect((await pairedRequest(tokenB, browser, "GET", "/v1/secret-refs")).statusCode).toBe(403);
    // Session writes must not authorize any other class of mutation.
    for (const path of ["/v1/agent-drafts", "/v1/workflow-runs", "/v1/provider-connections", "/v1/approvals/revoke-all"]) {
      expect((await pairedRequest(token, browser, "POST", path, { payload: {} })).statusCode).toBe(403);
    }

    // DPoP replay defense.
    const url = "/v1/auth/me";
    const proof = await dpopProof(browser, { method: "GET", url: `http://127.0.0.1:3100${url}`, token });
    const first = await pairedRequest(token, browser, "GET", url, { proof });
    expect(first.statusCode).toBe(200);
    const replay = await pairedRequest(token, browser, "GET", url, { proof });
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.code).toBe("DPOP_REPLAY");

    // Wrong key, missing proof, tampered URI and old proof are rejected.
    const otherKey = await makeBrowserKey();
    const wrongKey = await pairedRequest(token, otherKey, "GET", url);
    expect(wrongKey.statusCode).toBe(401);
    expect(wrongKey.json().error.code).toBe("DPOP_PROOF_INVALID");
    const noProof = await pairedRequest(token, browser, "GET", url, { omitProof: true });
    expect(noProof.statusCode).toBe(401);
    const wrongUri = await pairedRequest(token, browser, "GET", url, {
      proof: await dpopProof(browser, {
        method: "GET",
        url: "http://127.0.0.1:3100/v1/other",
        token,
      }),
    });
    expect(wrongUri.statusCode).toBe(401);
    const oldProof = await pairedRequest(token, browser, "GET", url, {
      proof: await dpopProof(browser, {
        method: "GET",
        url: `http://127.0.0.1:3100${url}`,
        token,
        iat: Math.floor(Date.now() / 1000) - 600,
      }),
    });
    expect(oldProof.statusCode).toBe(401);

    // Token audience, workspace, issuer, signature, lifetime, ceiling and expiry are enforced.
    const wrongAudience = await accessToken({
      pairingId: accessPairingId,
      workspaceId,
      subject: "user-a",
      permissions: ["agents:read"],
      key: browser,
      audience: "nxs_other",
    });
    const audienceRes = await pairedRequest(wrongAudience, browser, "GET", url);
    expect(audienceRes.statusCode).toBe(401);
    const wrongWorkspace = await accessToken({
      pairingId: accessPairingId,
      workspaceId: "another-workspace",
      subject: "user-a",
      permissions: ["agents:read"],
      key: browser,
    });
    const workspaceRes = await pairedRequest(wrongWorkspace, browser, "GET", url);
    expect(workspaceRes.statusCode).toBe(403);
    expect(workspaceRes.json().error.code).toBe("WORKSPACE_MISMATCH");
    const attackerKey = await makeCloudKey();
    const forged = await accessToken({
      pairingId: accessPairingId,
      workspaceId,
      subject: "user-a",
      permissions: ["agents:read"],
      key: browser,
      cloudKeyOverride: attackerKey,
    });
    expect((await pairedRequest(forged, browser, "GET", url)).statusCode).toBe(401);
    const wrongIssuer = await accessToken({
      pairingId: accessPairingId,
      workspaceId,
      subject: "user-a",
      permissions: ["agents:read"],
      key: browser,
      issuer: "https://evil.example",
    });
    expect((await pairedRequest(wrongIssuer, browser, "GET", url)).statusCode).toBe(401);
    const tooLong = await accessToken({
      pairingId: accessPairingId,
      workspaceId,
      subject: "user-a",
      permissions: ["agents:read"],
      key: browser,
      expiresInSeconds: 301,
    });
    expect((await pairedRequest(tooLong, browser, "GET", url)).statusCode).toBe(401);
    const expired = await signCloudToken(
      {
        type: "nexus-delegated-access",
        token_use: "nexus-delegated-access",
        aud: serverId,
        sub: "user-a",
        workspace: workspaceId,
        pairing: accessPairingId,
        product: "nexus",
        permissions: ["agents:read"],
        cnf: { jkt: browser.jkt },
      },
      { iatOffset: -400, expiresInSeconds: 60 },
    );
    expect((await pairedRequest(expired, browser, "GET", url)).statusCode).toBe(401);
    const escalated = await accessToken({
      pairingId: accessPairingId,
      workspaceId,
      subject: "user-a",
      permissions: ["agents:read", "agents:write"],
      key: browser,
    });
    const escalatedRes = await pairedRequest(escalated, browser, "GET", url);
    expect(escalatedRes.statusCode).toBe(403);
    expect(escalatedRes.json().error.code).toBe("PERMISSION_CEILING_EXCEEDED");

    // Streams enforce the same permission gate and reject unauthenticated access.
    const readOnlyAgent = await accessToken({
      pairingId: accessPairingId,
      workspaceId,
      subject: "user-c",
      permissions: ["agents:read"],
      key: browser,
    });
    const deniedStream = await app.inject({
      method: "GET",
      url: "/ui/activity/stream",
    });
    expect(deniedStream.statusCode).toBe(401);
    const streamProof = await dpopProof(browser, {
      method: "GET",
      url: "http://127.0.0.1:3100/ui/activity/stream",
      token: readOnlyAgent,
    });
    const forbiddenStream = await app.inject({
      method: "GET",
      url: "/ui/activity/stream",
      headers: { authorization: `DPoP ${readOnlyAgent}`, dpop: streamProof, accept: "text/event-stream" },
    });
    expect(forbiddenStream.statusCode).toBe(403);
    expect(forbiddenStream.json().error.code).toBe("MISSING_PERMISSION");

    // Revoke from the local server side invalidates existing tokens immediately.
    const revoke = await app.inject({
      method: "POST",
      url: `/v1/pairing/${accessPairingId}/revoke`,
      headers: adminHeaders,
      payload: {},
    });
    expect(revoke.statusCode).toBe(200);
    const afterRevoke = await pairedRequest(token, browser, "GET", url);
    expect(afterRevoke.statusCode).toBe(403);
    expect(afterRevoke.json().error.code).toBe("PAIRING_REVOKED");
  });

  it("limits provider and web search management grants to the local ceiling", async () => {
    expect([...PAIRING_PERMISSION_PRESETS.full]).toEqual([...NEXUS_PAIRING_PERMISSIONS]);
    expect(PAIRING_PERMISSION_PRESETS.full).toContain("providers:manage");
    expect(PAIRING_PERMISSION_PRESETS.full).toContain("web_search:manage");
    expect(PAIRING_PERMISSION_PRESETS.operator).not.toContain("providers:manage");
    expect(PAIRING_PERMISSION_PRESETS.operator).not.toContain("web_search:manage");
    expect(PAIRING_PERMISSION_PRESETS.readonly).not.toContain("providers:manage");
    expect(PAIRING_PERMISSION_PRESETS.readonly).not.toContain("web_search:manage");

    const browser = await makeBrowserKey();
    const workspaceId = `ws-${randomUUID()}`;
    const ceiling = ["agents:read", "providers:manage", "web_search:manage", "tools:write"];
    const created = await createPairing({ workspaceId, permissions: ceiling });
    const inspected = await inspect(created.code);
    expect(inspected.statusCode).toBe(200);
    const info = decodeJwt(inspected.json().serverInfo);
    const grant = await signCloudToken({
      type: "nexus-pairing-grant",
      token_use: "nexus-pairing-grant",
      aud: String(info.serverId),
      sub: "owner-manage",
      email: "owner@example.com",
      name: "Owner",
      workspace: workspaceId,
      pairing: String(info.pairingId),
      product: "nexus",
      permissions: ceiling,
      cnf: { jkt: browser.jkt },
    });
    const completed = await complete({ code: created.code, grant, key: browser, token: grant });
    expect(completed.statusCode).toBe(200);

    const managerToken = await accessToken({
      pairingId: String(info.pairingId),
      workspaceId,
      subject: "owner-manage",
      permissions: ceiling,
      key: browser,
    });
    const me = await pairedRequest(managerToken, browser, "GET", "/v1/auth/me");
    expect(me.statusCode).toBe(200);
    expect(me.json().capabilities).toEqual({
      manageProviders: true,
      manageWebSearch: true,
      manageTools: true,
    });

    const connections = await pairedRequest(managerToken, browser, "GET", "/v1/provider-connections");
    expect(connections.statusCode).toBe(200);
    expect(connections.json().canManage).toBe(true);

    const oauthApps = await pairedRequest(managerToken, browser, "GET", "/v1/mcp/oauth-apps");
    expect(oauthApps.statusCode).toBe(200);
    expect(Array.isArray(oauthApps.json().apps)).toBe(true);

    const createdConnection = await pairedRequest(managerToken, browser, "POST", "/v1/provider-connections", {
      payload: {
        name: "Paired owner connection",
        presetId: "openai",
        apiKey: "sk-paired-owner-123456",
      },
    });
    expect(createdConnection.statusCode).toBe(201);

    // Management grants never widen into local administrator surfaces.
    for (const path of [
      "/v1/api-keys",
      "/v1/users",
      "/v1/pairing",
      "/v1/secret-refs",
      "/v1/webhook-endpoints",
    ]) {
      const denied = await pairedRequest(managerToken, browser, "GET", path);
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.code).toBe("PAIRED_ROUTE_FORBIDDEN");
    }

    const savedWebSearch = await pairedRequest(managerToken, browser, "PUT", "/v1/web-search", {
      payload: { provider: "tavily", enabled: false, apiKey: "tvly-paired-owner-test" },
    });
    expect(savedWebSearch.statusCode).toBe(200);
    expect(savedWebSearch.json().enabled).toBe(false);

    // Paired manager can provision the managed remote search provider using a
    // scoped workspace grant, rotate it, test through Cloud and revoke it while
    // preserving the explicit BYOK credential.
    const managedGrant = "ksi_paired_managed_search_grant";
    const savedManaged = await pairedRequest(managerToken, browser, "PUT", "/v1/web-search", {
      payload: {
        provider: "remote",
        enabled: true,
        defaultLimit: 2,
        apiKey: managedGrant,
      },
    });
    expect(savedManaged.statusCode).toBe(200);
    expect(savedManaged.json().provider).toBe("remote");
    expect(savedManaged.json().defaultLimit).toBe(2);
    expect(
      savedManaged.json().providers.find((provider: { id: string }) => provider.id === "remote"),
    ).toMatchObject({ hasApiKey: true, managed: true });
    expect(
      savedManaged.json().providers.find((provider: { id: string }) => provider.id === "tavily"),
    ).toMatchObject({ hasApiKey: true });
    expect(JSON.stringify(savedManaged.json())).not.toContain(managedGrant);
    const testedManaged = await pairedRequest(managerToken, browser, "POST", "/v1/web-search/test", {
      payload: { provider: "remote" },
    });
    expect(testedManaged.statusCode).toBe(200);
    expect(testedManaged.json()).toMatchObject({
      ok: true,
      provider: "remote",
      resultCount: 1,
    });
    expect(managedSearchCalls.at(-1)?.authorization).toBe(`Bearer ${managedGrant}`);
    expect(managedSearchCalls.at(-1)?.body.query).toBe("Kasitek");
    const rotatedManaged = await pairedRequest(managerToken, browser, "PUT", "/v1/web-search", {
      payload: { provider: "remote", apiKey: "ksi_paired_managed_search_grant_2" },
    });
    expect(rotatedManaged.statusCode).toBe(200);
    expect(rotatedManaged.json().defaultLimit).toBe(2);
    expect(rotatedManaged.json().enabled).toBe(true);
    expect(
      rotatedManaged.json().providers.find((provider: { id: string }) => provider.id === "tavily"),
    ).toMatchObject({ hasApiKey: true });
    const revokedManaged = await pairedRequest(
      managerToken,
      browser,
      "DELETE",
      "/v1/web-search/credentials/remote",
    );
    expect(revokedManaged.statusCode).toBe(200);
    expect(
      revokedManaged.json().providers.find((provider: { id: string }) => provider.id === "remote"),
    ).toMatchObject({ hasApiKey: false });
    expect(
      revokedManaged.json().providers.find((provider: { id: string }) => provider.id === "tavily"),
    ).toMatchObject({ hasApiKey: true });
    expect(revokedManaged.json().enabled).toBe(false);

    // Approval screens may read the organization policy, but only local admin
    // sessions can change it.
    const approvalPolicies = await pairedRequest(managerToken, browser, "GET", "/v1/approval-policies");
    expect(approvalPolicies.statusCode).toBe(200);
    expect(Array.isArray(approvalPolicies.json().policies)).toBe(true);
    const approvalPolicyWrite = await pairedRequest(managerToken, browser, "PUT", "/v1/approval-policies", {
      payload: {},
    });
    expect(approvalPolicyWrite.statusCode).toBe(403);

    // Tool managers can create and remove MCP connections but still cannot
    // touch local administrator surfaces.
    const createdMcp = await pairedRequest(managerToken, browser, "POST", "/v1/mcp/connections", {
      payload: {
        name: "Paired owner MCP",
        serverUrl: "http://127.0.0.1:4300/mcp",
        authType: "oauth",
      },
    });
    expect(createdMcp.statusCode).toBe(201);
    const mcpConnectionId = String(createdMcp.json().connection.id);
    const removedMcp = await pairedRequest(
      managerToken,
      browser,
      "DELETE",
      `/v1/mcp/connections/${encodeURIComponent(mcpConnectionId)}`,
    );
    expect(removedMcp.statusCode).toBe(200);
    expect(removedMcp.json().deleted).toBe(true);

    // A paired read-only user can browse models/providers but cannot change them.
    const readToken = await accessToken({
      pairingId: String(info.pairingId),
      workspaceId,
      subject: "reader",
      permissions: ["agents:read"],
      key: browser,
    });
    const readMe = await pairedRequest(readToken, browser, "GET", "/v1/auth/me");
    expect(readMe.statusCode).toBe(200);
    expect(readMe.json().capabilities).toEqual({
      manageProviders: false,
      manageWebSearch: false,
      manageTools: false,
    });
    const readConnections = await pairedRequest(readToken, browser, "GET", "/v1/provider-connections");
    expect(readConnections.statusCode).toBe(200);
    expect(readConnections.json().canManage).toBe(false);
    const readOauthApps = await pairedRequest(readToken, browser, "GET", "/v1/mcp/oauth-apps");
    expect(readOauthApps.statusCode).toBe(403);
    expect(readOauthApps.json().error.code).toBe("MISSING_PERMISSION");
    const readWebSearch = await pairedRequest(readToken, browser, "GET", "/v1/web-search");
    expect(readWebSearch.statusCode).toBe(403);
    expect(readWebSearch.json().error.code).toBe("MISSING_PERMISSION");
    const readConnectionCreate = await pairedRequest(readToken, browser, "POST", "/v1/provider-connections", {
      payload: { name: "Denied", presetId: "openai", apiKey: "sk-denied-123456" },
    });
    expect(readConnectionCreate.statusCode).toBe(403);
    expect(readConnectionCreate.json().error.code).toBe("MISSING_PERMISSION");
    const readWebSearchUpdate = await pairedRequest(readToken, browser, "PUT", "/v1/web-search", {
      payload: { provider: "tavily", enabled: false },
    });
    expect(readWebSearchUpdate.statusCode).toBe(403);
    expect(readWebSearchUpdate.json().error.code).toBe("MISSING_PERMISSION");

    // Local admin keys and non-admin keys keep their existing authority.
    const adminMe = await app.inject({ method: "GET", url: "/v1/auth/me", headers: adminHeaders });
    expect(adminMe.statusCode).toBe(200);
    expect(adminMe.json().capabilities).toEqual({
      manageProviders: true,
      manageWebSearch: true,
      manageTools: true,
    });
    expect((await app.inject({ method: "GET", url: "/v1/web-search", headers: adminHeaders })).statusCode).toBe(200);
    const userHeaders = { authorization: "Bearer user-key" };
    const userMe = await app.inject({ method: "GET", url: "/v1/auth/me", headers: userHeaders });
    expect(userMe.statusCode).toBe(200);
    expect(userMe.json().capabilities).toEqual({
      manageProviders: false,
      manageWebSearch: false,
      manageTools: false,
    });
    expect((await app.inject({ method: "GET", url: "/v1/web-search", headers: userHeaders })).statusCode).toBe(403);

    // A pairing whose ceiling excludes the grants cannot receive them, even from
    // a Cloud token that claims them.
    const restricted = await createPairing({ workspaceId: `ws-${randomUUID()}`, permissions: ["agents:read"] });
    const restrictedInfo = decodeJwt((await inspect(restricted.code)).json().serverInfo);
    const restrictedGrant = await signCloudToken({
      type: "nexus-pairing-grant",
      token_use: "nexus-pairing-grant",
      aud: String(restrictedInfo.serverId),
      sub: "restricted-owner",
      workspace: String(restrictedInfo.cloudWorkspaceId),
      pairing: String(restrictedInfo.pairingId),
      product: "nexus",
      permissions: ["agents:read"],
      cnf: { jkt: browser.jkt },
    });
    const restrictedComplete = await complete({
      code: restricted.code,
      grant: restrictedGrant,
      key: browser,
      token: restrictedGrant,
    });
    expect(restrictedComplete.statusCode).toBe(200);
    const escalatedToken = await accessToken({
      pairingId: String(restrictedInfo.pairingId),
      workspaceId: String(restrictedInfo.cloudWorkspaceId),
      subject: "restricted-owner",
      permissions: ["agents:read", "providers:manage", "web_search:manage"],
      key: browser,
    });
    const escalated = await pairedRequest(escalatedToken, browser, "GET", "/v1/auth/me");
    expect(escalated.statusCode).toBe(403);
    expect(escalated.json().error.code).toBe("PERMISSION_CEILING_EXCEEDED");
  });

  it("supports Cloud key rotation via JWKS refresh and safe re-pairing rotation of the old pairing", async () => {
    const browser = await makeBrowserKey();
    const workspaceId = `ws-${randomUUID()}`;
    const first = await createPairing({ workspaceId, permissions: ["agents:read", "runs:read"] });
    const firstInfo = decodeJwt((await inspect(first.code)).json().serverInfo);
    const firstGrant = await signCloudToken({
      type: "nexus-pairing-grant",
      token_use: "nexus-pairing-grant",
      aud: serverId,
      sub: "owner-1",
      workspace: workspaceId,
      pairing: firstInfo.pairingId,
      product: "nexus",
      permissions: ["agents:read", "runs:read"],
      cnf: { jkt: browser.jkt },
    });
    expect((await complete({ code: first.code, grant: firstGrant, key: browser, token: firstGrant })).statusCode).toBe(200);
    const firstToken = await accessToken({
      pairingId: String(firstInfo.pairingId),
      workspaceId,
      subject: "user-a",
      permissions: ["agents:read"],
      key: browser,
    });
    expect((await pairedRequest(firstToken, browser, "GET", "/v1/auth/me")).statusCode).toBe(200);

    // Cloud signing key rotates; Agent Server refreshes JWKS for the unknown kid.
    const rotatedKey = await makeCloudKey();
    cloudJwks = {
      keys: [
        { ...cloudKey.publicJwk, kid: cloudKey.kid, alg: "ES256", use: "sig" },
        { ...rotatedKey.publicJwk, kid: rotatedKey.kid, alg: "ES256", use: "sig" },
      ],
    };
    const rotatedToken = await signCloudToken(
      {
        type: "nexus-delegated-access",
        token_use: "nexus-delegated-access",
        aud: serverId,
        sub: "user-a",
        workspace: workspaceId,
        pairing: firstInfo.pairingId,
        product: "nexus",
        permissions: ["agents:read"],
        cnf: { jkt: browser.jkt },
      },
      { key: rotatedKey },
    );
    const rotatedRes = await pairedRequest(rotatedToken, browser, "GET", "/v1/auth/me");
    expect(rotatedRes.statusCode, rotatedRes.body).toBe(200);

    // Re-pairing the same workspace with a new code safely revokes the old pairing.
    const second = await createPairing({ workspaceId, permissions: ["agents:read", "runs:read"] });
    const secondInfo = decodeJwt((await inspect(second.code)).json().serverInfo);
    const secondGrant = await signCloudToken(
      {
        type: "nexus-pairing-grant",
        token_use: "nexus-pairing-grant",
        aud: serverId,
        sub: "owner-1",
        workspace: workspaceId,
        pairing: secondInfo.pairingId,
        product: "nexus",
        permissions: ["agents:read", "runs:read"],
        cnf: { jkt: browser.jkt },
      },
      { key: rotatedKey },
    );
    expect((await complete({ code: second.code, grant: secondGrant, key: browser, token: secondGrant })).statusCode).toBe(200);
    const oldAfterRotate = await pairedRequest(firstToken, browser, "GET", "/v1/auth/me");
    expect(oldAfterRotate.statusCode).toBe(403);
    expect(oldAfterRotate.json().error.code).toBe("PAIRING_REVOKED");
    const newToken = await signCloudToken(
      {
        type: "nexus-delegated-access",
        token_use: "nexus-delegated-access",
        aud: serverId,
        sub: "user-a",
        workspace: workspaceId,
        pairing: secondInfo.pairingId,
        product: "nexus",
        permissions: ["agents:read"],
        cnf: { jkt: browser.jkt },
      },
      { key: rotatedKey },
    );
    expect((await pairedRequest(newToken, browser, "GET", "/v1/auth/me")).statusCode).toBe(200);

    // Agent Server identity key rotation publishes a new key for future pairings.
    const rotatedServer = await app.inject({
      method: "POST",
      url: "/v1/pairing/key/rotate",
      headers: adminHeaders,
      payload: {},
    });
    expect(rotatedServer.statusCode).toBe(200);
    const third = await createPairing({ workspaceId: `ws-${randomUUID()}`, permissions: ["agents:read"] });
    const thirdInspect = await inspect(third.code);
    const thirdHeader = JSON.parse(Buffer.from(thirdInspect.json().serverInfo.split(".")[0]!, "base64url").toString("utf8"));
    expect(thirdHeader.kid).toBe(rotatedServer.json().kid);
    // Existing active pairings keep working because Cloud tokens are verified with Cloud keys.
    expect((await pairedRequest(newToken, browser, "GET", "/v1/auth/me")).statusCode).toBe(200);
  });

  it("authenticates paired SSE streams and closes them when the pairing is revoked", async () => {
    const browser = await makeBrowserKey();
    const workspaceId = `ws-${randomUUID()}`;
    const created = await createPairing({ workspaceId, permissions: ["agents:read", "runs:read"] });
    const info = decodeJwt((await inspect(created.code)).json().serverInfo);
    const grant = await signCloudToken({
      type: "nexus-pairing-grant",
      token_use: "nexus-pairing-grant",
      aud: serverId,
      sub: "owner-1",
      workspace: workspaceId,
      pairing: info.pairingId,
      product: "nexus",
      permissions: ["agents:read", "runs:read"],
      cnf: { jkt: browser.jkt },
    });
    expect((await complete({ code: created.code, grant, key: browser, token: grant })).statusCode).toBe(200);
    const token = await accessToken({
      pairingId: String(info.pairingId),
      workspaceId,
      subject: "stream-user",
      permissions: ["runs:read"],
      key: browser,
    });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const controller = new AbortController();
    const proof = await dpopProof(browser, {
      method: "GET",
      url: "http://127.0.0.1:3100/ui/activity/stream",
      token,
    });
    const response = await fetch(`${baseUrl}/ui/activity/stream`, {
      method: "GET",
      headers: {
        authorization: `DPoP ${token}`,
        dpop: proof,
        accept: "text/event-stream",
      },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    await new Promise((resolve) => setTimeout(resolve, 150));
    const revoke = await app.inject({
      method: "POST",
      url: `/v1/pairing/${String(info.pairingId)}/revoke`,
      headers: adminHeaders,
      payload: {},
    });
    expect(revoke.statusCode).toBe(200);
    const deadline = Date.now() + 4000;
    let pendingRead: ReturnType<typeof reader.read> | null = null;
    while (Date.now() < deadline && !collected.includes("authorization_lost")) {
      if (!pendingRead) pendingRead = reader.read();
      const next = await Promise.race([
        pendingRead.then((result) => ({ kind: "read" as const, result })),
        new Promise<{ kind: "timeout" }>((resolve) => setTimeout(() => resolve({ kind: "timeout" }), 200)),
      ]);
      if (next.kind === "timeout") continue;
      pendingRead = null;
      if (next.result.done) break;
      if (next.result.value) collected += decoder.decode(next.result.value, { stream: true });
    }
    expect(collected).toContain("authorization_lost");
    controller.abort();
  });

  it("revokes a pairing through a Cloud-signed DPoP revocation grant and rejects replayed revocations", async () => {
    const browser = await makeBrowserKey();
    const workspaceId = `ws-${randomUUID()}`;
    const created = await createPairing({ workspaceId, permissions: ["agents:read", "runs:read"] });
    const info = decodeJwt((await inspect(created.code)).json().serverInfo);
    const grant = await signCloudToken({
      type: "nexus-pairing-grant",
      token_use: "nexus-pairing-grant",
      aud: serverId,
      sub: "owner-1",
      workspace: workspaceId,
      pairing: info.pairingId,
      product: "nexus",
      permissions: ["agents:read", "runs:read"],
      cnf: { jkt: browser.jkt },
    });
    expect((await complete({ code: created.code, grant, key: browser, token: grant })).statusCode).toBe(200);
    const access = await accessToken({
      pairingId: String(info.pairingId),
      workspaceId,
      subject: "user-a",
      permissions: ["agents:read"],
      key: browser,
    });
    const revokeToken = await signCloudToken({
      type: "nexus-pairing-revoke",
      token_use: "nexus-pairing-revoke",
      aud: serverId,
      sub: "owner-1",
      workspace: workspaceId,
      pairing: info.pairingId,
      product: "nexus",
      cnf: { jkt: browser.jkt },
    });
    const revokePath = "/v1/pairing/revoke";
    const badProof = await app.inject({
      method: "POST",
      url: revokePath,
      headers: {
        authorization: `DPoP ${revokeToken}`,
        dpop: await dpopProof(browser, {
          method: "POST",
          url: `http://127.0.0.1:3100/v1/pairing/other`,
          token: revokeToken,
        }),
      },
      payload: {},
    });
    expect(badProof.statusCode).toBe(401);
    const proof = await dpopProof(browser, {
      method: "POST",
      url: `http://127.0.0.1:3100${revokePath}`,
      token: revokeToken,
    });
    const revoked = await app.inject({
      method: "POST",
      url: revokePath,
      headers: { authorization: `DPoP ${revokeToken}`, dpop: proof },
      payload: {},
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().ok).toBe(true);
    expect((await pairedRequest(access, browser, "GET", "/v1/auth/me")).statusCode).toBe(403);
    const replay = await app.inject({
      method: "POST",
      url: revokePath,
      headers: {
        authorization: `DPoP ${revokeToken}`,
        dpop: await dpopProof(browser, {
          method: "POST",
          url: `http://127.0.0.1:3100${revokePath}`,
          token: revokeToken,
        }),
      },
      payload: {},
    });
    expect(replay.statusCode).toBe(403);
  });
});

describe("Nexus cloud-initiated server enrollment", () => {
  interface EnrollmentRecord {
    enrollmentId: string;
    token: string;
    product: string;
    workspaceId: string;
    workspaceName: string;
    name: string;
    routingMode: "proxy" | "direct";
    expectedServerUrl: string | null;
    requestedPermissions: string[];
    expiresAt: string;
    approvalUrl: string;
    lastClaimJwt?: string;
    lastClaimBody?: Record<string, unknown>;
  }

  let enrollCloudServer: Server;
  let enrollIssuer = "";
  let enrollKey: CloudKey;
  let enrollJwks: { keys: JWK[] };
  let discoveryOverride: Record<string, unknown> | null = null;
  let inspectOverride: ((body: Record<string, unknown>) => { status: number; body: Record<string, unknown> }) | null = null;
  let claimOverride: ((body: Record<string, unknown>) => { status: number; body: Record<string, unknown> }) | null = null;
  let inspectCalls = 0;
  let claimCalls = 0;
  let enrollments = new Map<string, EnrollmentRecord>();

  function sha256Hex(value: string): string {
    return createHash("sha256").update(value).digest("hex");
  }

  function makeEnrollment(overrides: Partial<EnrollmentRecord> = {}): EnrollmentRecord {
    const enrollmentId = overrides.enrollmentId ?? randomUUID();
    const record: EnrollmentRecord = {
      enrollmentId,
      token: overrides.token ?? `nxe_${randomBytes(32).toString("base64url")}`,
      product: overrides.product ?? "nexus",
      workspaceId: overrides.workspaceId ?? randomUUID(),
      workspaceName: overrides.workspaceName ?? "Acme Workspace",
      name: overrides.name ?? "Local Dev Server",
      routingMode: overrides.routingMode ?? "direct",
      expectedServerUrl: overrides.expectedServerUrl ?? "http://127.0.0.1:3100",
      requestedPermissions: overrides.requestedPermissions ?? ["agents:read", "runs:read", "agents:write"],
      expiresAt: overrides.expiresAt ?? new Date(Date.now() + 300_000).toISOString(),
      approvalUrl:
        overrides.approvalUrl ?? `${enrollIssuer}/settings/connections/new?enrollment=${enrollmentId}`,
    };
    enrollments.set(record.token, record);
    return record;
  }

  async function readJsonBody(request: import("node:http").IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  async function signEnrollGrant(input: {
    enrollment: EnrollmentRecord;
    pairingId: string;
    serverId: string;
    serverOrigin: string;
    browserKey: BrowserKey;
    permissions?: string[];
    workspaceId?: string;
    enrollmentId?: string;
    pairingIdClaim?: string;
    product?: string;
    aud?: string;
    sub?: string;
    issuer?: string;
    key?: CloudKey;
    expiresInSeconds?: number;
    iatOffset?: number;
  }): Promise<string> {
    return signCloudToken(
      {
        type: "nexus-pairing-grant",
        product: input.product ?? "nexus",
        aud: input.aud ?? input.serverOrigin,
        sub: input.sub ?? input.serverId,
        workspace_id: input.workspaceId ?? input.enrollment.workspaceId,
        pairing_id: input.pairingIdClaim ?? input.pairingId,
        enrollment_id: input.enrollmentId ?? input.enrollment.enrollmentId,
        permissions: input.permissions ?? input.enrollment.requestedPermissions,
        cnf: { jkt: input.browserKey.jkt },
      },
      {
        issuer: input.issuer ?? enrollIssuer,
        key: input.key ?? enrollKey,
        ...(input.expiresInSeconds !== undefined ? { expiresInSeconds: input.expiresInSeconds } : {}),
        ...(input.iatOffset !== undefined ? { iatOffset: input.iatOffset } : {}),
      },
    );
  }

  async function activateEnrollment(input: {
    enrollmentId: string;
    pairingId: string;
    grant: string;
    browserKey: BrowserKey;
    proof?: string;
    headers?: Record<string, string>;
    targetApp?: FastifyInstance;
  }) {
    const target = input.targetApp ?? app;
    const path = "/v1/pairing/enroll/activate";
    const proof =
      input.proof ??
      (await dpopProof(input.browserKey, {
        method: "POST",
        url: `http://127.0.0.1:3100${path}`,
        token: input.grant,
      }));
    return target.inject({
      method: "POST",
      url: path,
      headers: {
        authorization: `DPoP ${input.grant}`,
        dpop: proof,
        ...(input.headers ?? {}),
      },
      payload: { enrollmentId: input.enrollmentId, pairingId: input.pairingId },
    });
  }

  async function createUiSession(apiKey: string): Promise<{ cookie: string; csrfToken: string }> {
    const response = await app.inject({
      method: "POST",
      url: "/ui/session",
      payload: { apiKey },
    });
    expect(response.statusCode, response.body).toBe(200);
    const setCookie = response.headers["set-cookie"];
    const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    if (!raw) throw new Error("UI session did not set a cookie");
    return { cookie: raw.split(";")[0]!, csrfToken: response.json().csrfToken as string };
  }

  beforeAll(async () => {
    enrollKey = await makeCloudKey();
    enrollJwks = { keys: [{ ...enrollKey.publicJwk, kid: enrollKey.kid, alg: "ES256", use: "sig" }] };
    enrollCloudServer = createServer(async (request, response) => {
      const path = (request.url ?? "").split("?")[0];
      if (request.method === "GET" && path === "/.well-known/nexus/configuration") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify(
            discoveryOverride ?? {
              issuer: enrollIssuer,
              jwks_uri: `${enrollIssuer}/.well-known/nexus/jwks.json`,
              product: "nexus",
              pairing_token_ttl_seconds: 300,
              enrollment_protocol_version: "1.0",
              enrollment_inspect_url: `${enrollIssuer}/v1/enrollments/inspect`,
              enrollment_claim_url: `${enrollIssuer}/v1/enrollments/claim`,
              enrollment_token_ttl_seconds: 300,
            },
          ),
        );
        return;
      }
      if (request.method === "GET" && path === "/.well-known/nexus/jwks.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(enrollJwks));
        return;
      }
      if (request.method === "POST" && path === "/v1/enrollments/inspect") {
        inspectCalls += 1;
        const body = await readJsonBody(request);
        if (inspectOverride) {
          const out = inspectOverride(body);
          response.writeHead(out.status, { "content-type": "application/json" });
          response.end(JSON.stringify(out.body));
          return;
        }
        const record = typeof body.token === "string" ? enrollments.get(body.token) : undefined;
        if (!record) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { code: "ENROLLMENT_NOT_FOUND", message: "Not found" } }));
          return;
        }
        if (Date.parse(record.expiresAt) <= Date.now()) {
          response.writeHead(410, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { code: "ENROLLMENT_EXPIRED", message: "Expired" } }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            enrollmentId: record.enrollmentId,
            product: record.product,
            issuer: enrollIssuer,
            workspaceId: record.workspaceId,
            workspaceName: record.workspaceName,
            name: record.name,
            routingMode: record.routingMode,
            expectedServerUrl: record.expectedServerUrl,
            requestedPermissions: record.requestedPermissions,
            expiresAt: record.expiresAt,
            approvalUrl: record.approvalUrl,
          }),
        );
        return;
      }
      if (request.method === "POST" && path === "/v1/enrollments/claim") {
        claimCalls += 1;
        const body = await readJsonBody(request);
        if (claimOverride) {
          const out = claimOverride(body);
          response.writeHead(out.status, { "content-type": "application/json" });
          response.end(JSON.stringify(out.body));
          return;
        }
        const record = typeof body.token === "string" ? enrollments.get(body.token) : undefined;
        if (!record) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { code: "ENROLLMENT_NOT_FOUND", message: "Not found" } }));
          return;
        }
        const claimJwt = String(body.claimJwt ?? "");
        const header = decodeProtectedHeader(claimJwt) as { alg?: string; typ?: string; jwk?: JWK };
        if (header.alg !== "ES256" || header.typ !== "nexus-enrollment-claim+jwt" || !header.jwk) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { code: "INVALID_CLAIM", message: "Bad header" } }));
          return;
        }
        const key = await importJWK(header.jwk, "ES256");
        const verified = await compactVerify(claimJwt, key);
        const payload = JSON.parse(new TextDecoder().decode(verified.payload)) as Record<string, unknown>;
        record.lastClaimJwt = claimJwt;
        record.lastClaimBody = payload;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            enrollmentId: record.enrollmentId,
            status: "awaiting_confirmation",
            pairingId: payload.pairing_id,
            approvalUrl: record.approvalUrl,
            expiresAt: record.expiresAt,
          }),
        );
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => enrollCloudServer.listen(0, "127.0.0.1", resolve));
    const address = enrollCloudServer.address();
    if (!address || typeof address === "string") throw new Error("test enrollment cloud server has no port");
    enrollIssuer = `http://127.0.0.1:${address.port}`;
  });

  beforeEach(() => {
    discoveryOverride = null;
    inspectOverride = null;
    claimOverride = null;
    inspectCalls = 0;
    claimCalls = 0;
    enrollments = new Map();
    enrollJwks = { keys: [{ ...enrollKey.publicJwk, kid: enrollKey.kid, alg: "ES256", use: "sig" }] };
  });

  afterAll(async () => {
    if (enrollCloudServer) await new Promise<void>((resolve) => enrollCloudServer.close(() => resolve()));
  });

  it("advertises unauthenticated server capabilities with loopback CORS", async () => {
    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/v1/pairing/capabilities",
      headers: {
        origin: "http://localhost:5173",
        "access-control-request-method": "GET",
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(preflight.headers.vary).toContain("Origin");

    const response = await app.inject({
      method: "GET",
      url: "/v1/pairing/capabilities",
      headers: { origin: "http://localhost:5173" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(response.headers.vary).toContain("Origin");
    const caps = response.json();
    expect(caps).toEqual({
      product: "nexus",
      protocolVersion: "1.0",
      modes: ["enrollment", "code"],
      enrollmentSupported: true,
      interactiveApprovalSupported: true,
      interactiveApprovalPath: "/ui/nexus/connect",
      serverId,
      serverOrigin: null,
      keyThumbprint: expect.any(String),
      permissionPresets: ["readonly", "operator", "full"],
    });

    const deniedCors = await app.inject({
      method: "GET",
      url: "/v1/pairing/capabilities",
      headers: { origin: "https://evil.example" },
    });
    expect(deniedCors.statusCode).toBe(200);
    expect(deniedCors.headers["access-control-allow-origin"]).toBeUndefined();

    // Server with configured publicBaseUrl reports normalized origin.
    const publicApp = buildApp({
      db,
      config: { ...config(), publicBaseUrl: "https://agents.example.com/" },
      modelFactory: () => createScriptedModelAdapter([]),
    });
    await publicApp.ready();
    try {
      const publicCaps = await publicApp.inject({ method: "GET", url: "/v1/pairing/capabilities" });
      expect(publicCaps.statusCode).toBe(200);
      expect(publicCaps.json().serverOrigin).toBe("https://agents.example.com");
      expect(publicCaps.json().serverId).toBe(serverId);
      expect(publicCaps.json().keyThumbprint).toBe(caps.keyThumbprint);
    } finally {
      await publicApp.close();
    }
  });

  it("completes inspect, claim, activate, delegated /v1/agents access, restart persistence, and revocation", async () => {
    const enrollment = makeEnrollment({
      requestedPermissions: ["agents:read", "runs:read", "agents:write"],
    });

    // Non-admin is denied.
    const denied = await app.inject({
      method: "POST",
      url: "/v1/pairing/enroll",
      headers: { authorization: "Bearer user-key" },
      payload: { cloudIssuer: enrollIssuer, token: enrollment.token, serverOrigin: "http://127.0.0.1:3100" },
    });
    expect(denied.statusCode).toBe(403);

    // Inspect-only does not require serverOrigin and creates no DB row.
    const inspectRes = await app.inject({
      method: "POST",
      url: "/v1/pairing/enroll",
      headers: adminHeaders,
      payload: { cloudIssuer: enrollIssuer, token: enrollment.token, inspectOnly: true },
    });
    expect(inspectRes.statusCode).toBe(200);
    expect(inspectRes.json().enrollmentId).toBe(enrollment.enrollmentId);
    expect(inspectRes.json().workspaceName).toBe("Acme Workspace");
    expect(inspectRes.json().product).toBe("nexus");
    expect(inspectRes.json().requestedPermissions).toEqual(["agents:read", "runs:read", "agents:write"]);
    expect(await db.one(`select id from nexus_pairings where enrollment_id = $1`, [enrollment.enrollmentId])).toBeUndefined();

    // Missing serverOrigin and missing config.publicBaseUrl fails clearly with SERVER_URL_REQUIRED.
    const missingUrl = await app.inject({
      method: "POST",
      url: "/v1/pairing/enroll",
      headers: adminHeaders,
      payload: { cloudIssuer: enrollIssuer, token: enrollment.token },
    });
    expect(missingUrl.statusCode).toBe(400);
    expect(missingUrl.json().error.code).toBe("SERVER_URL_REQUIRED");

    // Claim with preset narrowing approved permissions (operator excludes nothing here; readonly narrows to agents:read, runs:read).
    const claimRes = await app.inject({
      method: "POST",
      url: "/v1/pairing/enroll",
      headers: adminHeaders,
      payload: {
        cloudIssuer: enrollIssuer,
        token: enrollment.token,
        serverOrigin: "http://127.0.0.1:3100",
        preset: "readonly",
      },
    });
    expect(claimRes.statusCode).toBe(200);
    const claimed = claimRes.json();
    expect(claimed.enrollmentId).toBe(enrollment.enrollmentId);
    expect(claimed.status).toBe("awaiting_confirmation");
    expect(claimed.approvedPermissions).toEqual(["agents:read", "runs:read"]);
    expect(claimed.approvalUrl).toBe(enrollment.approvalUrl);
    expect(JSON.stringify(claimed)).not.toContain(enrollment.token);

    // Verify exact Contract 1 claimJwt header & payload.
    expect(enrollment.lastClaimJwt).toBeTruthy();
    const claimHeader = decodeProtectedHeader(enrollment.lastClaimJwt!);
    expect(claimHeader.alg).toBe("ES256");
    expect(claimHeader.typ).toBe("nexus-enrollment-claim+jwt");
    expect(claimHeader.kid).toBeTruthy();
    expect((claimHeader.jwk as JWK).d).toBeUndefined();
    const claimPayload = enrollment.lastClaimBody!;
    expect(claimPayload.type).toBe("nexus-enrollment-claim");
    expect(claimPayload.product).toBe("nexus");
    expect(claimPayload.iss).toBe(serverId);
    expect(claimPayload.sub).toBe(enrollment.enrollmentId);
    expect(claimPayload.aud).toBe(enrollIssuer);
    expect(claimPayload.server_id).toBe(serverId);
    expect(claimPayload.server_origin).toBe("http://127.0.0.1:3100");
    expect(claimPayload.key_thumbprint).toBe(await calculateJwkThumbprint(claimHeader.jwk as JWK, "sha256"));
    expect(claimPayload.pairing_id).toBe(claimed.pairingId);
    expect(claimPayload.approved_permissions).toEqual(["agents:read", "runs:read"]);
    expect(typeof claimPayload.server_version).toBe("string");
    expect(claimPayload.capabilities).toEqual({ protocolVersion: "1.0", modes: ["enrollment", "code"] });
    expect(Number(claimPayload.exp) - Number(claimPayload.iat)).toBe(300);
    expect(typeof claimPayload.jti).toBe("string");

    // DB stores only SHA-256 hash, never plaintext token.
    const dbRow = await db.one<{ enrollment_id: string; enrollment_token_hash: string; status: string }>(
      `select enrollment_id, enrollment_token_hash, status from nexus_pairings where id = $1`,
      [claimed.pairingId],
    );
    expect(dbRow?.enrollment_id).toBe(enrollment.enrollmentId);
    expect(dbRow?.enrollment_token_hash).toBe(sha256Hex(enrollment.token));
    expect(dbRow?.status).toBe("pending");
    expect(JSON.stringify(dbRow)).not.toContain(enrollment.token);

    // Listing pairings never leaks token or token hash.
    const listed = await app.inject({ method: "GET", url: "/v1/pairing", headers: adminHeaders });
    expect(listed.statusCode).toBe(200);
    expect(JSON.stringify(listed.json())).not.toContain(enrollment.token);
    expect(JSON.stringify(listed.json())).not.toMatch(/enrollmentTokenHash|enrollment_token_hash/);

    // CORS on activate allows loopback and pending cloud_issuer, rejects evil origin.
    const preflightAllowed = await app.inject({
      method: "OPTIONS",
      url: "/v1/pairing/enroll/activate",
      headers: {
        origin: enrollIssuer,
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, dpop, content-type",
      },
    });
    expect(preflightAllowed.statusCode).toBe(204);
    expect(preflightAllowed.headers["access-control-allow-origin"]).toBe(enrollIssuer);
    const preflightDenied = await app.inject({
      method: "OPTIONS",
      url: "/v1/pairing/enroll/activate",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "POST",
      },
    });
    expect(preflightDenied.headers["access-control-allow-origin"]).toBeUndefined();

    // Activate with valid grantToken + DPoP proof.
    const browser = await makeBrowserKey();
    const grant = await signEnrollGrant({
      enrollment,
      pairingId: claimed.pairingId,
      serverId,
      serverOrigin: "http://127.0.0.1:3100",
      browserKey: browser,
      permissions: ["agents:read", "runs:read"],
    });
    const activateRes = await activateEnrollment({
      enrollmentId: enrollment.enrollmentId,
      pairingId: claimed.pairingId,
      grant,
      browserKey: browser,
      headers: { origin: enrollIssuer },
    });
    expect(activateRes.statusCode, activateRes.body).toBe(200);
    expect(activateRes.headers["access-control-allow-origin"]).toBe(enrollIssuer);
    const activated = activateRes.json();
    expect(activated.pairing).toEqual({
      id: claimed.pairingId,
      serverId,
      serverOrigin: "http://127.0.0.1:3100",
      permissions: ["agents:read", "runs:read"],
      permissionCeiling: ["agents:read", "runs:read"],
      status: "active",
    });

    // Verify signed receipt claims.
    const receiptHeader = decodeProtectedHeader(activated.receipt) as { alg: string; jwk: JWK };
    expect(receiptHeader.alg).toBe("ES256");
    const receiptVerified = await compactVerify(activated.receipt, await importJWK(receiptHeader.jwk, "ES256"));
    const receiptClaims = JSON.parse(new TextDecoder().decode(receiptVerified.payload)) as Record<string, unknown>;
    expect(receiptClaims.type).toBe("nexus-pairing-receipt");
    expect(receiptClaims.product).toBe("nexus");
    expect(receiptClaims.enrollment_id).toBe(enrollment.enrollmentId);
    expect(receiptClaims.pairing_id).toBe(claimed.pairingId);
    expect(receiptClaims.workspace_id).toBe(enrollment.workspaceId);
    expect(receiptClaims.server_id).toBe(serverId);
    expect(receiptClaims.server_origin).toBe("http://127.0.0.1:3100");
    expect(receiptClaims.grant_jti).toBe(decodeJwt(grant).jti);
    expect(receiptClaims.permissions).toEqual(["agents:read", "runs:read"]);
    expect(receiptClaims.permission_ceiling).toEqual(["agents:read", "runs:read"]);

    // Idempotent activation retry with fresh DPoP proof returns 200 and a fresh receipt.
    const retryActivate = await activateEnrollment({
      enrollmentId: enrollment.enrollmentId,
      pairingId: claimed.pairingId,
      grant,
      browserKey: browser,
    });
    expect(retryActivate.statusCode).toBe(200);
    expect(retryActivate.json().pairing.status).toBe("active");
    expect(retryActivate.json().receipt).not.toBe(activated.receipt);

    // Replaying exact same DPoP proof fails with DPOP_REPLAY.
    const replayProof = await dpopProof(browser, {
      method: "POST",
      url: "http://127.0.0.1:3100/v1/pairing/enroll/activate",
      token: grant,
    });
    expect(
      (await activateEnrollment({ enrollmentId: enrollment.enrollmentId, pairingId: claimed.pairingId, grant, browserKey: browser, proof: replayProof })).statusCode,
    ).toBe(200);
    const replayRes = await activateEnrollment({
      enrollmentId: enrollment.enrollmentId,
      pairingId: claimed.pairingId,
      grant,
      browserKey: browser,
      proof: replayProof,
    });
    expect(replayRes.statusCode).toBe(401);
    expect(replayRes.json().error.code).toBe("DPOP_REPLAY");

    // Authenticated /v1/agents request succeeds after activation.
    const delegatedToken = await signCloudToken(
      {
        type: "nexus-delegated-access",
        token_use: "nexus-delegated-access",
        aud: serverId,
        sub: "enrolled-user-1",
        workspace: enrollment.workspaceId,
        pairing: claimed.pairingId,
        product: "nexus",
        permissions: ["agents:read"],
        cnf: { jkt: browser.jkt },
      },
      { issuer: enrollIssuer, key: enrollKey },
    );
    const agentsRes = await pairedRequest(delegatedToken, browser, "GET", "/v1/agents");
    expect(agentsRes.statusCode, agentsRes.body).toBe(200);

    // Restart persistence: fresh app instance against the same DB retains serverId & active pairing.
    const restartedApp = buildApp({
      db,
      config: config(),
      modelFactory: () => createScriptedModelAdapter([]),
    });
    await restartedApp.ready();
    try {
      const capsAfterRestart = await restartedApp.inject({ method: "GET", url: "/v1/pairing/capabilities" });
      expect(capsAfterRestart.statusCode).toBe(200);
      expect(capsAfterRestart.json().serverId).toBe(serverId);
      const proofAfterRestart = await dpopProof(browser, {
        method: "GET",
        url: "http://127.0.0.1:3100/v1/agents",
        token: delegatedToken,
      });
      const agentsAfterRestart = await restartedApp.inject({
        method: "GET",
        url: "/v1/agents",
        headers: { authorization: `DPoP ${delegatedToken}`, dpop: proofAfterRestart },
      });
      expect(agentsAfterRestart.statusCode).toBe(200);

      // Revocation immediately prevents subsequent access.
      const revokeRes = await restartedApp.inject({
        method: "POST",
        url: `/v1/pairing/${claimed.pairingId}/revoke`,
        headers: adminHeaders,
        payload: {},
      });
      expect(revokeRes.statusCode).toBe(200);
      const proofAfterRevoke = await dpopProof(browser, {
        method: "GET",
        url: "http://127.0.0.1:3100/v1/agents",
        token: delegatedToken,
      });
      const deniedAfterRevoke = await restartedApp.inject({
        method: "GET",
        url: "/v1/agents",
        headers: { authorization: `DPoP ${delegatedToken}`, dpop: proofAfterRevoke },
      });
      expect(deniedAfterRevoke.statusCode).toBe(403);
      expect(deniedAfterRevoke.json().error.code).toBe("PAIRING_REVOKED");
    } finally {
      await restartedApp.close();
    }
  });

  it("handles idempotent pending claim retry and cleans up newly created rows on terminal failures", async () => {
    const transient = makeEnrollment();
    claimOverride = () => ({
      status: 503,
      body: { error: { code: "CLOUD_BUSY", message: `temporary failure ${transient.token}` } },
    });
    const firstAttempt = await app.inject({
      method: "POST",
      url: "/v1/pairing/enroll",
      headers: adminHeaders,
      payload: { cloudIssuer: enrollIssuer, token: transient.token, serverOrigin: "http://127.0.0.1:3100" },
    });
    expect(firstAttempt.statusCode).toBe(502);
    expect(firstAttempt.body).not.toContain(transient.token);
    const pendingRow = await db.one<{ id: string }>(
      `select id from nexus_pairings where enrollment_id = $1`,
      [transient.enrollmentId],
    );
    expect(pendingRow).toBeTruthy();

    // Retry reuses the exact same pending row and pairing_id.
    claimOverride = null;
    const secondAttempt = await app.inject({
      method: "POST",
      url: "/v1/pairing/enroll",
      headers: adminHeaders,
      payload: { cloudIssuer: enrollIssuer, token: transient.token, serverOrigin: "http://127.0.0.1:3100" },
    });
    expect(secondAttempt.statusCode).toBe(200);
    expect(secondAttempt.json().pairingId).toBe(pendingRow!.id);
    expect(secondAttempt.json().reused).toBe(true);

    // Terminal failures (409, 410, 401, 403) delete the newly created pending row and redact token.
    for (const status of [409, 410, 401, 403]) {
      const terminal = makeEnrollment();
      claimOverride = () => ({
        status,
        body: { error: { code: `TERM_${status}`, message: `rejected ${terminal.token}` } },
      });
      const res = await app.inject({
        method: "POST",
        url: "/v1/pairing/enroll",
        headers: adminHeaders,
        payload: { cloudIssuer: enrollIssuer, token: terminal.token, serverOrigin: "http://127.0.0.1:3100" },
      });
      expect(res.statusCode).toBe(status);
      expect(res.body).not.toContain(terminal.token);
      expect(
        await db.one(`select id from nexus_pairings where enrollment_id = $1`, [terminal.enrollmentId]),
      ).toBeUndefined();
    }
  });

  it("rejects expired tokens, wrong product, excessive permissions, wrong workspace, and identity mismatch", async () => {
    // Wrong product in discovery.
    const valid = makeEnrollment();
    discoveryOverride = {
      issuer: enrollIssuer,
      jwks_uri: `${enrollIssuer}/.well-known/nexus/jwks.json`,
      product: "spectra",
      pairing_token_ttl_seconds: 300,
      enrollment_protocol_version: "1.0",
      enrollment_inspect_url: `${enrollIssuer}/v1/enrollments/inspect`,
      enrollment_claim_url: `${enrollIssuer}/v1/enrollments/claim`,
      enrollment_token_ttl_seconds: 300,
    };
    const badDiscovery = await app.inject({
      method: "POST",
      url: "/v1/pairing/enroll",
      headers: adminHeaders,
      payload: { cloudIssuer: enrollIssuer, token: valid.token, inspectOnly: true },
    });
    expect(badDiscovery.statusCode).toBe(400);
    expect(badDiscovery.json().error.code).toBe("INVALID_PRODUCT");
    discoveryOverride = null;

    // Non-HTTPS non-loopback discovery URL.
    discoveryOverride = {
      issuer: enrollIssuer,
      jwks_uri: `${enrollIssuer}/.well-known/nexus/jwks.json`,
      product: "nexus",
      pairing_token_ttl_seconds: 300,
      enrollment_protocol_version: "1.0",
      enrollment_inspect_url: "http://cloud.example.com/v1/enrollments/inspect",
      enrollment_claim_url: `${enrollIssuer}/v1/enrollments/claim`,
      enrollment_token_ttl_seconds: 300,
    };
    const insecureDiscovery = await app.inject({
      method: "POST",
      url: "/v1/pairing/enroll",
      headers: adminHeaders,
      payload: { cloudIssuer: enrollIssuer, token: valid.token, inspectOnly: true },
    });
    expect(insecureDiscovery.statusCode).toBe(400);
    discoveryOverride = null;

    // Wrong product in inspect.
    const wrongProduct = makeEnrollment({ product: "spectra" });
    const badInspect = await app.inject({
      method: "POST",
      url: "/v1/pairing/enroll",
      headers: adminHeaders,
      payload: { cloudIssuer: enrollIssuer, token: wrongProduct.token, inspectOnly: true },
    });
    expect(badInspect.statusCode).toBe(400);
    expect(badInspect.json().error.code).toBe("INVALID_PRODUCT");

    // Expired token.
    const expired = makeEnrollment({ expiresAt: new Date(Date.now() - 10_000).toISOString() });
    const expiredRes = await app.inject({
      method: "POST",
      url: "/v1/pairing/enroll",
      headers: adminHeaders,
      payload: { cloudIssuer: enrollIssuer, token: expired.token, inspectOnly: true },
    });
    expect(expiredRes.statusCode).toBe(410);
    expect(expiredRes.body).not.toContain(expired.token);

    // Claim valid enrollment, then reject bad activation grants.
    const claimRes = await app.inject({
      method: "POST",
      url: "/v1/pairing/enroll",
      headers: adminHeaders,
      payload: {
        cloudIssuer: enrollIssuer,
        token: valid.token,
        serverOrigin: "http://127.0.0.1:3100",
        permissions: ["agents:read"],
      },
    });
    expect(claimRes.statusCode).toBe(200);
    const { pairingId: enrolledPairingId } = claimRes.json();
    const browser = await makeBrowserKey();

    const wrongProductGrant = await signEnrollGrant({
      enrollment: valid,
      pairingId: enrolledPairingId,
      serverId,
      serverOrigin: "http://127.0.0.1:3100",
      browserKey: browser,
      permissions: ["agents:read"],
      product: "spectra",
    });
    expect((await activateEnrollment({ enrollmentId: valid.enrollmentId, pairingId: enrolledPairingId, grant: wrongProductGrant, browserKey: browser })).statusCode).toBe(401);

    const excessivePerms = await signEnrollGrant({
      enrollment: valid,
      pairingId: enrolledPairingId,
      serverId,
      serverOrigin: "http://127.0.0.1:3100",
      browserKey: browser,
      permissions: ["agents:read", "agents:write"],
    });
    const excessiveRes = await activateEnrollment({
      enrollmentId: valid.enrollmentId,
      pairingId: enrolledPairingId,
      grant: excessivePerms,
      browserKey: browser,
    });
    expect(excessiveRes.statusCode).toBe(403);
    expect(excessiveRes.json().error.code).toBe("PERMISSION_CEILING_EXCEEDED");

    const wrongWorkspace = await signEnrollGrant({
      enrollment: valid,
      pairingId: enrolledPairingId,
      serverId,
      serverOrigin: "http://127.0.0.1:3100",
      browserKey: browser,
      permissions: ["agents:read"],
      workspaceId: randomUUID(),
    });
    const wsRes = await activateEnrollment({
      enrollmentId: valid.enrollmentId,
      pairingId: enrolledPairingId,
      grant: wrongWorkspace,
      browserKey: browser,
    });
    expect(wsRes.statusCode).toBe(403);
    expect(wsRes.json().error.code).toBe("WORKSPACE_MISMATCH");

    const wrongIdentity = await signEnrollGrant({
      enrollment: valid,
      pairingId: enrolledPairingId,
      serverId,
      serverOrigin: "http://127.0.0.1:3100",
      browserKey: browser,
      permissions: ["agents:read"],
      sub: "nxs_other_server",
    });
    const idRes = await activateEnrollment({
      enrollmentId: valid.enrollmentId,
      pairingId: enrolledPairingId,
      grant: wrongIdentity,
      browserKey: browser,
    });
    expect(idRes.statusCode).toBe(403);
    expect(idRes.json().error.code).toBe("PAIRING_SERVER_MISMATCH");

    const wrongAud = await signEnrollGrant({
      enrollment: valid,
      pairingId: enrolledPairingId,
      serverId,
      serverOrigin: "http://127.0.0.1:3100",
      browserKey: browser,
      permissions: ["agents:read"],
      aud: "https://other-server.example",
    });
    expect((await activateEnrollment({ enrollmentId: valid.enrollmentId, pairingId: enrolledPairingId, grant: wrongAud, browserKey: browser })).statusCode).toBe(401);

    const wrongEnrollmentClaim = await signEnrollGrant({
      enrollment: valid,
      pairingId: enrolledPairingId,
      serverId,
      serverOrigin: "http://127.0.0.1:3100",
      browserKey: browser,
      permissions: ["agents:read"],
      enrollmentId: randomUUID(),
    });
    expect((await activateEnrollment({ enrollmentId: valid.enrollmentId, pairingId: enrolledPairingId, grant: wrongEnrollmentClaim, browserKey: browser })).statusCode).toBe(403);

    // Server identity mismatch on row.
    await db.query(`update nexus_pairings set server_id = 'nxs_different' where id = $1`, [enrolledPairingId]);
    const validGrant = await signEnrollGrant({
      enrollment: valid,
      pairingId: enrolledPairingId,
      serverId,
      serverOrigin: "http://127.0.0.1:3100",
      browserKey: browser,
      permissions: ["agents:read"],
    });
    const rowMismatch = await activateEnrollment({
      enrollmentId: valid.enrollmentId,
      pairingId: enrolledPairingId,
      grant: validGrant,
      browserKey: browser,
    });
    expect(rowMismatch.statusCode).toBe(409);
    expect(rowMismatch.json().error.code).toBe("PAIRING_SERVER_MISMATCH");
  });

  it("serves the browser approval handoff page with strict browser security headers", async () => {
    const page = await app.inject({
      method: "GET",
      url: "/ui/nexus/connect?token=nxe_should_not_reflect",
    });
    expect(page.statusCode).toBe(200);
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.headers["referrer-policy"]).toBe("no-referrer");
    expect(page.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(page.body).toContain("/ui/nexus/connect.js");
    expect(page.body).not.toContain("nxe_should_not_reflect");
    const script = await app.inject({ method: "GET", url: "/ui/nexus/connect.js" });
    expect(script.statusCode).toBe(200);
    expect(script.body).toContain("history.replaceState");
    expect(script.body).toContain("/ui/nexus/connect/inspect");
    expect(script.body).toContain("/ui/register");
    expect(script.body).not.toContain("nxe_");
  });

  it("approves browser enrollment with admin session, CSRF, bounded permissions, replay safety and activation", async () => {
    const enrollment = makeEnrollment({
      requestedPermissions: ["agents:read", "runs:read", "agents:write"],
    });
    const admin = await createUiSession("admin-key");
    const user = await createUiSession("user-key");
    const otherAdmin = await createUiSession("admin-key");
    const originHeaders = { origin: "http://127.0.0.1:3100", host: "127.0.0.1:3100" };
    const adminHeadersForUi = {
      ...originHeaders,
      cookie: admin.cookie,
      "x-csrf-token": admin.csrfToken,
    };
    const inspectPayload = {
      cloudIssuer: enrollIssuer,
      token: enrollment.token,
      workspaceId: "spoofed-workspace",
      issuer: "https://evil.example",
      requestedPermissions: ["providers:manage", "agents:write"],
      serverOrigin: "https://evil.example",
    };

    const noCookie = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/inspect",
      headers: originHeaders,
      payload: inspectPayload,
    });
    expect(noCookie.statusCode).toBe(401);

    const nonAdmin = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/inspect",
      headers: {
        ...originHeaders,
        cookie: user.cookie,
        "x-csrf-token": user.csrfToken,
      },
      payload: inspectPayload,
    });
    expect(nonAdmin.statusCode).toBe(403);

    const badCsrf = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/inspect",
      headers: {
        ...originHeaders,
        cookie: admin.cookie,
        "x-csrf-token": "wrong-csrf",
      },
      payload: inspectPayload,
    });
    expect(badCsrf.statusCode).toBe(403);
    expect(badCsrf.json().error.code).toBe("CSRF_FAILED");

    const badOrigin = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/inspect",
      headers: {
        ...adminHeadersForUi,
        origin: "https://evil.example",
      },
      payload: inspectPayload,
    });
    expect(badOrigin.statusCode).toBe(403);
    expect(badOrigin.json().error.code).toBe("ORIGIN_DENIED");

    const inspected = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/inspect",
      headers: adminHeadersForUi,
      payload: inspectPayload,
    });
    expect(inspected.statusCode, inspected.body).toBe(200);
    expect(inspected.body).not.toContain(enrollment.token);
    const inspection = inspected.json();
    expect(inspection.transactionId).toMatch(/^nxc_/);
    expect(inspection.enrollment.enrollmentId).toBe(enrollment.enrollmentId);
    expect(inspection.enrollment.issuer).toBe(enrollIssuer);
    expect(inspection.enrollment.workspaceId).toBe(enrollment.workspaceId);
    expect(inspection.enrollment.workspaceName).toBe(enrollment.workspaceName);
    expect(inspection.enrollment.requestedPermissions).toEqual(enrollment.requestedPermissions);
    expect(inspection.enrollment.serverOrigin).toBe("http://127.0.0.1:3100");
    expect(inspectCalls).toBe(1);
    expect(claimCalls).toBe(0);
    expect(
      await db.one(`select id from nexus_pairings where enrollment_id = $1`, [enrollment.enrollmentId]),
    ).toBeUndefined();

    const excessive = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/approve",
      headers: adminHeadersForUi,
      payload: {
        transactionId: inspection.transactionId,
        permissions: ["agents:read", "sessions:write"],
      },
    });
    expect(excessive.statusCode).toBe(400);
    expect(excessive.json().error.code).toBe("INVALID_PERMISSIONS");

    const empty = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/approve",
      headers: adminHeadersForUi,
      payload: { transactionId: inspection.transactionId, permissions: [] },
    });
    expect(empty.statusCode).toBe(400);

    const otherSessionApprove = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/approve",
      headers: {
        ...originHeaders,
        cookie: otherAdmin.cookie,
        "x-csrf-token": otherAdmin.csrfToken,
      },
      payload: {
        transactionId: inspection.transactionId,
        permissions: ["agents:read"],
      },
    });
    expect(otherSessionApprove.statusCode).toBe(403);
    expect(otherSessionApprove.json().error.code).toBe("TRANSACTION_FORBIDDEN");

    const approved = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/approve",
      headers: adminHeadersForUi,
      payload: {
        transactionId: inspection.transactionId,
        permissions: ["agents:read", "runs:read"],
      },
    });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.body).not.toContain(enrollment.token);
    const claimed = approved.json();
    expect(claimed.status).toBe("awaiting_confirmation");
    expect(claimed.enrollmentId).toBe(enrollment.enrollmentId);
    expect(claimed.approvedPermissions).toEqual(["agents:read", "runs:read"]);
    expect(claimed.approvalUrl).toBe(enrollment.approvalUrl);
    expect(claimCalls).toBe(1);
    expect(enrollment.lastClaimBody?.approved_permissions).toEqual(["agents:read", "runs:read"]);
    const row = await db.one<{
      status: string;
      permission_ceiling: string[];
      enrollment_token_hash: string;
    }>(
      `select status, permission_ceiling, enrollment_token_hash from nexus_pairings where id = $1`,
      [claimed.pairingId],
    );
    expect(row?.status).toBe("pending");
    expect(row?.permission_ceiling).toEqual(["agents:read", "runs:read"]);
    expect(row?.enrollment_token_hash).toBe(sha256Hex(enrollment.token));

    const replay = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/approve",
      headers: adminHeadersForUi,
      payload: {
        transactionId: inspection.transactionId,
        permissions: ["agents:read"],
      },
    });
    expect(replay.statusCode).toBe(409);
    expect(replay.json().error.code).toBe("TRANSACTION_USED");
    expect(claimCalls).toBe(1);

    const browser = await makeBrowserKey();
    const grant = await signEnrollGrant({
      enrollment,
      pairingId: claimed.pairingId,
      serverId,
      serverOrigin: "http://127.0.0.1:3100",
      browserKey: browser,
      permissions: ["agents:read", "runs:read"],
    });
    const activated = await activateEnrollment({
      enrollmentId: enrollment.enrollmentId,
      pairingId: claimed.pairingId,
      grant,
      browserKey: browser,
    });
    expect(activated.statusCode, activated.body).toBe(200);
    expect(activated.json().pairing.status).toBe("active");
  });

  it("denies, cancels, binds and expires browser approval transactions safely", async () => {
    const admin = await createUiSession("admin-key");
    const originHeaders = { origin: "http://127.0.0.1:3100", host: "127.0.0.1:3100" };
    const adminHeadersForUi = {
      ...originHeaders,
      cookie: admin.cookie,
      "x-csrf-token": admin.csrfToken,
    };
    const deniedEnrollment = makeEnrollment({
      requestedPermissions: ["agents:read", "runs:read"],
    });
    const inspected = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/inspect",
      headers: adminHeadersForUi,
      payload: { cloudIssuer: enrollIssuer, token: deniedEnrollment.token },
    });
    expect(inspected.statusCode, inspected.body).toBe(200);
    const transactionId = inspected.json().transactionId as string;

    const denied = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/deny",
      headers: adminHeadersForUi,
      payload: { transactionId },
    });
    expect(denied.statusCode, denied.body).toBe(200);
    expect(denied.json()).toEqual({ status: "denied" });
    expect(claimCalls).toBe(0);
    expect(
      await db.one(`select id from nexus_pairings where enrollment_id = $1`, [deniedEnrollment.enrollmentId]),
    ).toBeUndefined();

    const denyReplay = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/deny",
      headers: adminHeadersForUi,
      payload: { transactionId },
    });
    expect(denyReplay.statusCode).toBe(409);
    expect(denyReplay.json().error.code).toBe("TRANSACTION_USED");

    const approveAfterDeny = await app.inject({
      method: "POST",
      url: "/ui/nexus/connect/approve",
      headers: adminHeadersForUi,
      payload: { transactionId, permissions: ["agents:read"] },
    });
    expect(approveAfterDeny.statusCode).toBe(409);
    expect(claimCalls).toBe(0);

    const expiringEnrollment = makeEnrollment({
      requestedPermissions: ["agents:read"],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    let nowMs = Date.now();
    const service = new NexusBrowserApprovalService(db, config(), { now: () => nowMs });
    const serviceSession = {
      id: "ui-session-expiry-test",
      tenantId: "tenant-pairing",
      principalId: "principal-admin",
      role: "admin" as const,
    };
    const serviceInspection = await service.inspect(serviceSession, {
      cloudIssuer: enrollIssuer,
      token: expiringEnrollment.token,
      serverOrigin: "http://127.0.0.1:3100",
    });
    nowMs += 5 * 60_000 + 1;
    await expect(
      service.approve(serviceSession, {
        transactionId: serviceInspection.transactionId,
        permissions: ["agents:read"],
      }),
    ).rejects.toMatchObject({ statusCode: 410, code: "TRANSACTION_EXPIRED" });
    expect(claimCalls).toBe(0);
  });

  it("runs one-time startup enrollment idempotently and validates enrollment env config", async () => {
    const enrollment = makeEnrollment();
    const envConfig = configFromEnv({
      DATABASE_URL: databaseUrl,
      SERVER_TENANT_ID: "tenant-pairing",
      SERVER_PRINCIPAL_ID: "principal-admin",
      SECRETS_KEY: "test-secrets-key-with-at-least-32-chars",
      PUBLIC_BASE_URL: "http://127.0.0.1:3100",
      NEXUS_ENROLL_TOKEN: enrollment.token,
      NEXUS_ENROLL_ISSUER: enrollIssuer,
      NEXUS_ENROLL_PRESET: "readonly",
      KASITEK_ENTITLEMENTS_URL: "http://127.0.0.1:3100/internal/entitlements",
    });
    expect(envConfig.enrollment).toEqual({
      token: enrollment.token,
      issuer: enrollIssuer,
      preset: "readonly",
    });

    // Rejects half-configured env without echoing token.
    expect(() =>
      configFromEnv({
        DATABASE_URL: databaseUrl,
        NEXUS_ENROLL_TOKEN: enrollment.token,
      }),
    ).toThrow(/NEXUS_ENROLL_TOKEN and NEXUS_ENROLL_ISSUER/);
    expect(() =>
      configFromEnv({
        DATABASE_URL: databaseUrl,
        NEXUS_ENROLL_TOKEN: enrollment.token,
        NEXUS_ENROLL_ISSUER: enrollIssuer,
      }),
    ).toThrow(/KASITEK_ENTITLEMENTS_URL is required/);

    const first = await runStartupEnrollment(db, envConfig);
    expect(first.status).toBe("claimed");
    expect(inspectCalls).toBe(1);
    expect(claimCalls).toBe(1);

    // Repeating while pending skips cleanly with no Cloud calls.
    const second = await runStartupEnrollment(db, envConfig);
    expect(second.status).toBe("skipped");
    if (second.status === "skipped") {
      expect(second.reason).toBe("already_enrolled");
    }
    expect(inspectCalls).toBe(1);
    expect(claimCalls).toBe(1);

    // Activate, then verify startup enrollment still skips cleanly.
    const browser = await makeBrowserKey();
    const pairingIdValue = first.status === "claimed" ? first.result.pairingId : "";
    const grant = await signEnrollGrant({
      enrollment,
      pairingId: pairingIdValue,
      serverId,
      serverOrigin: "http://127.0.0.1:3100",
      browserKey: browser,
      permissions: ["agents:read", "runs:read"],
    });
    expect((await activateEnrollment({ enrollmentId: enrollment.enrollmentId, pairingId: pairingIdValue, grant, browserKey: browser })).statusCode).toBe(200);
    const third = await runStartupEnrollment(db, envConfig);
    expect(third.status).toBe("skipped");
    expect(inspectCalls).toBe(1);
    expect(claimCalls).toBe(1);
  });

  it("supports the pairing CLI enroll subcommand without leaking tokens", async () => {
    const enrollment = makeEnrollment();
    const listenUrl = await app.listen({ port: 0, host: "127.0.0.1" });

    // Rejects passing token on argv without echoing it.
    await expect(
      execFileAsync(
        process.execPath,
        [
          "--import",
          "tsx",
          "apps/api/src/pairing-cli.ts",
          "enroll",
          "--cloud-issuer",
          enrollIssuer,
          "--token",
          enrollment.token,
        ],
        {
          env: {
            ...process.env,
            AGENTS_API_URL: listenUrl,
            AGENTS_ADMIN_API_KEY: "admin-key",
          },
        },
      ),
    ).rejects.toSatisfy((error: { stderr?: string; stdout?: string }) => {
      const combined = `${error.stderr ?? ""}${error.stdout ?? ""}`;
      return combined.includes("Never pass enrollment tokens on argv") && !combined.includes(enrollment.token);
    });

    const child = execFileAsync(
      process.execPath,
      [
        "--import",
        "tsx",
        "apps/api/src/pairing-cli.ts",
        "enroll",
        "--cloud-issuer",
        enrollIssuer,
        "--server-url",
        "http://127.0.0.1:3100",
        "--preset",
        "readonly",
        "--token-stdin",
        "--yes",
        "--json",
      ],
      {
        env: {
          ...process.env,
          AGENTS_API_URL: listenUrl,
          AGENTS_ADMIN_API_KEY: "admin-key",
        },
      },
    );
    child.child.stdin?.end(`${enrollment.token}\n`);
    const { stdout, stderr } = await child;
    expect(stdout).not.toContain(enrollment.token);
    expect(stderr).not.toContain(enrollment.token);
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    expect(parsed.enrollmentId).toBe(enrollment.enrollmentId);
    expect(parsed.status).toBe("awaiting_confirmation");
    expect(parsed.approvedPermissions).toEqual(["agents:read", "runs:read"]);
    expect(parsed.approvalUrl).toBe(enrollment.approvalUrl);
  });
});
