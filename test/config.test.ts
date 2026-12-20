import { describe, expect, it } from "vitest";
import { configFromEnv, engineConnectionFor } from "../packages/core/src/config.js";

describe("engine tenant configuration", () => {
  it("parses per-tenant engine overrides and falls back to the default", () => {
    const config = configFromEnv({
      DATABASE_URL: "postgres://localhost/test",
      ENGINE_URL: "https://engine-default.example",
      ENGINE_TOKEN: "default-token",
      ENGINE_TENANT_ID: "engine-default",
      ENGINE_TENANTS_JSON: JSON.stringify({
        "tenant-a": {
          baseUrl: "https://engine-a.example",
          token: "token-a",
          tenantId: "engine-a",
        },
      }),
    });

    expect(engineConnectionFor(config, "tenant-a")?.baseUrl).toBe(
      "https://engine-a.example",
    );
    expect(engineConnectionFor(config, "tenant-b")?.baseUrl).toBe(
      "https://engine-default.example",
    );
    expect(config.engines?.["tenant-a"]?.token).toBe("token-a");
  });

  it("parses optional build identity and rejects malformed digests", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const config = configFromEnv({
      DATABASE_URL: "postgres://localhost/test",
      NEXUS_BUILD_ID: "abc1234",
      NEXUS_BUILD_DIGEST: digest,
      NEXUS_SERVER_VERSION: "0.1.0-test",
    });
    expect(config.buildId).toBe("abc1234");
    expect(config.buildDigest).toBe(digest);
    expect(config.serverVersion).toBe("0.1.0-test");

    const missing = configFromEnv({
      DATABASE_URL: "postgres://localhost/test",
      NEXUS_BUILD_DIGEST: "",
    });
    expect(missing.buildId).toBeUndefined();
    expect(missing.buildDigest).toBeUndefined();
    expect(missing.serverVersion).toBeUndefined();

    expect(() => configFromEnv({
      DATABASE_URL: "postgres://localhost/test",
      NEXUS_BUILD_DIGEST: "latest",
    })).toThrow(/NEXUS_BUILD_DIGEST/);
  });
});
