import { expect, it } from "vitest";
import { assertPairedRoutePermission } from "../packages/core/src/nexus-pairing.js";
import type { AuthContext } from "../packages/core/src/auth.js";

const caller = (grants: string[]) => ({
  tenantId: "tenant", principalId: "paired-user", role: "user", grants,
  paired: { pairingId: "pairing" },
} as AuthContext);

it("allows channel readers and authors while rejecting unknown channel routes", () => {
  for (const path of ["/v1/channels", "/v1/channels/catalogue", "/v1/channels/preview/widget.js", "/v1/channels/:channelId", "/v1/agents/:id/channels"]) {
    expect(() => assertPairedRoutePermission(caller(["agents:read"]), "GET", path)).not.toThrow();
  }
  for (const [method, path] of [
    ["POST", "/v1/agents/:id/channels"],
    ["POST", "/v1/agents/:id/channels/whatsapp/embedded-signup"],
    ["POST", "/v1/agents/:id/channels/meta/oauth/start"],
    ["GET", "/v1/channels/meta/oauth/sessions/:state"],
    ["POST", "/v1/channels/meta/oauth/sessions/:state/select"],
    ["PATCH", "/v1/channels/:channelId"],
    ["DELETE", "/v1/channels/:channelId"],
    ["POST", "/v1/channels/:channelId/rotate-webhook-secret"],
    ["POST", "/v1/mcp/oauth-apps/meta/rotate-webhook-secret"],
  ]) {
    const required = path.startsWith("/v1/mcp/oauth-apps") ? "providers:manage" : "agents:author";
    expect(() => assertPairedRoutePermission(caller([required]), method, path)).not.toThrow();
    expect(() => assertPairedRoutePermission(caller(["agents:read"]), method, path)).toThrow();
  }
  expect(() => assertPairedRoutePermission(caller(["*"]), "POST", "/v1/channels/internal/action")).toThrow();
});

it("allows conversation readers and managers while rejecting unapproved conversation mutations", () => {
  for (const path of [
    "/v1/conversations",
    "/v1/conversations/analytics",
    "/v1/conversations/:id",
    "/v1/conversations/:id/messages",
  ]) {
    expect(() => assertPairedRoutePermission(caller(["sessions:read"]), "GET", path)).not.toThrow();
    expect(() => assertPairedRoutePermission(caller(["sessions:write"]), "GET", path)).not.toThrow();
    expect(() => assertPairedRoutePermission(caller(["agents:read"]), "GET", path)).toThrow();
  }
  for (const [method, path] of [
    ["PATCH", "/v1/conversations/:id/review"],
    ["POST", "/v1/conversations/:id/archive"],
    ["POST", "/v1/conversations/:id/restore"],
  ] as const) {
    expect(() => assertPairedRoutePermission(caller(["sessions:write"]), method, path)).not.toThrow();
    expect(() => assertPairedRoutePermission(caller(["sessions:read"]), method, path)).toThrow();
    expect(() => assertPairedRoutePermission(caller(["agents:write"]), method, path)).toThrow();
  }
  expect(() => assertPairedRoutePermission(caller(["*"]), "POST", "/v1/conversations/:id/delete")).toThrow();
});
