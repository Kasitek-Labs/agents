import { describe, expect, it } from "vitest";
import { ApiError, errorMessage } from "../apps/console/src/app/api.js";

describe("console errorMessage", () => {
  it("keeps auth and other 4xx messages free of request IDs", () => {
    const unauthorized = new ApiError(401, "UNAUTHORIZED", "Invalid email or password", {
      requestId: "d0933d6a-1111-4222-8333-944445555666",
    });
    expect(errorMessage(unauthorized)).toBe("Invalid email or password");
    for (const status of [400, 403, 404, 409, 429]) {
      const error = new ApiError(status, "CLIENT_ERROR", "Something needs attention", {
        requestId: "req-123",
      });
      expect(errorMessage(error)).toBe("Something needs attention");
    }
  });

  it("appends request IDs to 5xx responses for support diagnosis", () => {
    const serverError = new ApiError(500, "INTERNAL_ERROR", "Internal server error", {
      requestId: "req-500",
    });
    expect(errorMessage(serverError)).toBe("Internal server error (request req-500)");
  });

  it("omits request IDs for network errors and plain errors", () => {
    const network = new ApiError(0, "NETWORK_ERROR", "Unable to reach the server", {
      requestId: "req-network",
    });
    expect(errorMessage(network)).toBe("Unable to reach the server");
    expect(errorMessage(new Error("Plain failure"))).toBe("Plain failure");
  });
});
