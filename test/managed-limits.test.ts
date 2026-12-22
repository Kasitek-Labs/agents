import { expect, it, vi } from "vitest";
import { accountGatewayRequest, planAuxiliaryModelRequest } from "@kasitek/runtime";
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

it("forwards prepareRequest and capabilitiesFor on ResilientModelProvider when supported", () => {
  const prepareRequest = vi.fn().mockReturnValue({ body: '{"ok":true}' });
  const capabilitiesFor = vi.fn().mockReturnValue({ maxInputTokens: 9000 });
  const withHooks = createResilientModelProvider({
    id: "with-hooks",
    capabilities: { maxInputTokens: 16000 },
    generate: vi.fn(),
    prepareRequest,
    capabilitiesFor,
  });
  const req = { model: "m", systemInstructions: "", messages: [], tools: [] };
  expect(withHooks.prepareRequest?.(req)).toEqual({ body: '{"ok":true}' });
  expect(prepareRequest).toHaveBeenCalledWith(req, undefined);
  expect(withHooks.capabilitiesFor?.({ model: "m" })).toEqual({ maxInputTokens: 9000 });
  expect(capabilitiesFor).toHaveBeenCalledWith({ model: "m" });

  const bare = createResilientModelProvider({
    id: "bare",
    capabilities: { maxInputTokens: 12000 },
    generate: vi.fn(),
  });
  expect(bare.prepareRequest).toBeUndefined();
  expect(bare.capabilitiesFor?.({ model: "m" })).toEqual({ maxInputTokens: 12000 });
});

it("bounds oversized auxiliary summarizer transcripts under a strict nexus-v1 limit", () => {
  const planned = planAuxiliaryModelRequest({
    agent: {
      id: "summarizer",
      instructions: "Summarize concisely.",
      model: { model: "openrouter/free", maxInputTokens: 4000, inputAccounting: "nexus-v1" },
    },
    model: { model: "openrouter/free", maxInputTokens: 4000, inputAccounting: "nexus-v1" },
    instructions: "Summarize concisely.",
    messages: [{ role: "user", content: "Transcript line with details. ".repeat(1500) }],
    maxOutputTokens: 600,
    temperature: 0.2,
  });
  const actual = accountGatewayRequest({
    systemInstructions: planned.request.systemInstructions,
    messages: planned.request.messages,
    tools: planned.request.tools,
  }).estimatedInputTokens;
  expect(actual).toBeLessThanOrEqual(4000);
  expect(planned.request.tools).toEqual([]);
});
