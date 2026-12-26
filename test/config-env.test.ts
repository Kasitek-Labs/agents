import { describe, expect, it } from "vitest";
import { configFromEnv } from "../packages/core/src/config.js";

const baseEnv = { DATABASE_URL: "postgres://localhost/test" };

describe("configFromEnv fail-closed behaviour", () => {
  it("requires DATABASE_URL", () => {
    expect(() => configFromEnv({})).toThrow(/DATABASE_URL/);
  });

  it("allows development defaults outside production", () => {
    const config = configFromEnv({ ...baseEnv });
    expect(config.apiKey).toBe("dev-key");
  });

  it("refuses the default API key in production", () => {
    expect(() =>
      configFromEnv({
        ...baseEnv,
        NODE_ENV: "production",
        UI_SESSION_SECRET: "x".repeat(32),
      }),
    ).toThrow(/SERVER_API_KEY is required in production/);
  });

  it("refuses a missing UI session secret in production", () => {
    expect(() =>
      configFromEnv({
        ...baseEnv,
        NODE_ENV: "production",
        SERVER_API_KEY: "real-secret-key",
      }),
    ).toThrow(/UI_SESSION_SECRET/);
  });

  it("accepts a complete production env", () => {
    const config = configFromEnv({
      ...baseEnv,
      NODE_ENV: "production",
      SERVER_API_KEY: "real-secret-key",
      UI_SESSION_SECRET: "y".repeat(32),
      PUBLIC_BASE_URL: "https://agents.example.com",
    });
    expect(config.apiKey).toBe("real-secret-key");
    expect(config.ui.secureCookies).toBe(true);
  });

  it("reports invalid ENGINE_TENANTS_JSON as a config error", () => {
    expect(() =>
      configFromEnv({ ...baseEnv, ENGINE_TENANTS_JSON: "{not json" }),
    ).toThrow(/ENGINE_TENANTS_JSON is not valid JSON/);
  });

  it("rejects invalid ENGINE_URL values", () => {
    expect(() => configFromEnv({ ...baseEnv, ENGINE_URL: "not-a-url" })).toThrow();
  });

  it("parses password reset mail and token settings", () => {
    const config = configFromEnv({
      ...baseEnv,
      SMTP_URL: "smtps://user:pass@smtp.example.com:465",
      RESEND_API_KEY: "re_test_key",
      MAIL_FROM: "Nexus <no-reply@example.com>",
      PASSWORD_RESET_TTL_SECONDS: "900",
      PASSWORD_RESET_DEBUG_RETURN_LINK: "true",
    });
    expect(config.smtpUrl).toBe("smtps://user:pass@smtp.example.com:465");
    expect(config.resendApiKey).toBe("re_test_key");
    expect(config.mailFrom).toBe("Nexus <no-reply@example.com>");
    expect(config.passwordResetTtlSeconds).toBe(900);
    expect(config.passwordResetDebugReturnLink).toBe(true);

    const defaults = configFromEnv({ ...baseEnv });
    expect(defaults.passwordResetTtlSeconds).toBe(1800);
    expect(defaults.smtpUrl).toBeUndefined();
    expect(defaults.resendApiKey).toBeUndefined();
    expect(defaults.passwordResetDebugReturnLink).toBeUndefined();
  });

  it("parses official provider OAuth app env pairs and rejects half-configured pairs", () => {
    const config = configFromEnv({
      ...baseEnv,
      GOOGLE_OAUTH_CLIENT_ID: "google-id",
      GOOGLE_OAUTH_CLIENT_SECRET: "google-secret",
      PAYPAL_OAUTH_CLIENT_ID: "paypal-id",
      PAYPAL_OAUTH_CLIENT_SECRET: "paypal-secret",
    });
    expect(config.mcp?.oauthApps).toEqual({
      google: { clientId: "google-id", clientSecret: "google-secret" },
      paypal: { clientId: "paypal-id", clientSecret: "paypal-secret" },
    });

    expect(() =>
      configFromEnv({
        ...baseEnv,
        SLACK_OAUTH_CLIENT_ID: "slack-id",
      }),
    ).toThrow(/SLACK_OAUTH_CLIENT_ID and SLACK_OAUTH_CLIENT_SECRET must be configured together/);
    expect(() =>
      configFromEnv({
        ...baseEnv,
        GITHUB_OAUTH_CLIENT_SECRET: "github-secret",
      }),
    ).toThrow(/GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET must be configured together/);
  });

  it("requires an HTTPS PUBLIC_BASE_URL when deployment OAuth apps are configured in production", () => {
    const productionEnv = {
      ...baseEnv,
      NODE_ENV: "production",
      SERVER_API_KEY: "real-secret-key",
      UI_SESSION_SECRET: "y".repeat(32),
      GOOGLE_OAUTH_CLIENT_ID: "google-id",
      GOOGLE_OAUTH_CLIENT_SECRET: "google-secret",
    };
    expect(() => configFromEnv(productionEnv)).toThrow(/PUBLIC_BASE_URL must be a configured HTTPS URL/);
    expect(() =>
      configFromEnv({ ...productionEnv, PUBLIC_BASE_URL: "http://mcp.example.com" }),
    ).toThrow(/PUBLIC_BASE_URL must be a configured HTTPS URL/);
    const configured = configFromEnv({
      ...productionEnv,
      PUBLIC_BASE_URL: "https://mcp.example.com",
    });
    expect(configured.publicBaseUrl).toBe("https://mcp.example.com");
    expect(configured.mcp?.oauthApps?.google?.clientId).toBe("google-id");
  });

  it("refuses password reset debug links in production", () => {
    expect(() =>
      configFromEnv({
        ...baseEnv,
        NODE_ENV: "production",
        SERVER_API_KEY: "real-secret-key",
        UI_SESSION_SECRET: "y".repeat(32),
        PASSWORD_RESET_DEBUG_RETURN_LINK: "true",
      }),
    ).toThrow(/PASSWORD_RESET_DEBUG_RETURN_LINK is not allowed in production/);
  });
});
