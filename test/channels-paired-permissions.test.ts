import { expect, it } from "vitest";
import { assertPairedRoutePermission } from "../packages/core/src/nexus-pairing.js";
import type { AuthContext } from "../packages/core/src/auth.js";

const caller = (grants: string[]) => ({
  tenantId: "tenant", principalId: "paired-user", role: "user", grants,
  paired: { pairingId: "pairing" },
} as AuthContext);

it("allows channel readers and authors while rejecting unknown channel routes", () => {
  for (const path of ["/v1/channels/catalogue", "/v1/channels/preview/widget.js", "/v1/channels/:channelId", "/v1/agents/:id/channels"]) {
    expect(() => assertPairedRoutePermission(caller(["agents:read"]), "GET", path)).not.toThrow();
  }
  for (const [method, path] of [
    ["POST", "/v1/agents/:id/channels"],
    ["PATCH", "/v1/channels/:channelId"],
    ["DELETE", "/v1/channels/:channelId"],
    ["POST", "/v1/channels/:channelId/rotate-webhook-secret"],
  ]) {
    expect(() => assertPairedRoutePermission(caller(["agents:author"]), method, path)).not.toThrow();
    expect(() => assertPairedRoutePermission(caller(["agents:read"]), method, path)).toThrow();
  }
  expect(() => assertPairedRoutePermission(caller(["*"]), "POST", "/v1/channels/internal/action")).toThrow();
});
