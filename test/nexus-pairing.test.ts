import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  SignJWT,
  calculateJwkThumbprint,
  decodeJwt,
  exportJWK,
  generateKeyPair,
  importJWK,
  compactVerify,
  type JWK,
} from "jose";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  NEXUS_PAIRING_PERMISSIONS,
  PAIRING_PERMISSION_PRESETS,
} from "../packages/core/src/nexus-pairing.js";
import { createScriptedModelAdapter } from "@kasitek/runtime";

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
  cloudServer = createServer((request, response) => {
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
