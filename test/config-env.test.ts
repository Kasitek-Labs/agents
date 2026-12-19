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
      MAIL_FROM: "KasiTek Agents <no-reply@example.com>",
      PASSWORD_RESET_TTL_SECONDS: "900",
      PASSWORD_RESET_DEBUG_RETURN_LINK: "true",
    });
    expect(config.smtpUrl).toBe("smtps://user:pass@smtp.example.com:465");
    expect(config.resendApiKey).toBe("re_test_key");
    expect(config.mailFrom).toBe("KasiTek Agents <no-reply@example.com>");
    expect(config.passwordResetTtlSeconds).toBe(900);
    expect(config.passwordResetDebugReturnLink).toBe(true);

    const defaults = configFromEnv({ ...baseEnv });
    expect(defaults.passwordResetTtlSeconds).toBe(1800);
    expect(defaults.smtpUrl).toBeUndefined();
    expect(defaults.resendApiKey).toBeUndefined();
    expect(defaults.passwordResetDebugReturnLink).toBeUndefined();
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
