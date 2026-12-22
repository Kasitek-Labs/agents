import { expect, it, vi } from "vitest";
import { managedLimits } from "../packages/core/src/managed-limits.js";
import { createResilientModelProvider } from "../packages/core/src/resilience.js";

const advertised = {
  version: 1, accounting: "nexus-v1",
  limits: { maxInputTokens: 24000, maxTools: 45, maxRequestBytes: 80000, maxMessages: 99 },
  models: [{ id: "small", contextWindow: 8192 }, { id: "large", contextWindow: 128000 }],
};

it("resolves the selected model independently of route limits and keeps stricter overrides", () => {
  expect(managedLimits(advertised, "small", {})).toMatchObject({
    ...advertised.limits, contextWindow: 8192, inputAccounting: "nexus-v1",
  });
  expect(managedLimits(advertised, "large", { maxTools: 100, maxInputTokens: 3000 })).toMatchObject({
    contextWindow: 128000, maxTools: 45, maxInputTokens: 3000,
  });
});

it("uses conservative legacy bounds when constraints are missing, malformed or newer", () => {
  expect(managedLimits(undefined, "unknown", {}, 1000000).maxInputTokens).toBe(16000);
  expect(managedLimits({ ...advertised, version: 2 }, "large", {}).maxInputTokens).toBe(16000);
  expect(managedLimits({ limits: { maxInputTokens: 900, maxTools: -1 } }, "small", {}))
    .toMatchObject({ maxInputTokens: 900, maxTools: 128 });
});

it("passes size rejections to the runtime after one provider call", async () => {
  const generate = vi.fn().mockRejectedValue(new Error("Model provider returned HTTP 413: INPUT_TOO_LARGE"));
  const provider = createResilientModelProvider({ id: "test", generate }, { maxRetries: 2 });
  await expect(provider.generate({ model: "test", systemInstructions: "", messages: [], tools: [] }))
    .rejects.toThrow("INPUT_TOO_LARGE");
  expect(generate).toHaveBeenCalledTimes(1);
});
