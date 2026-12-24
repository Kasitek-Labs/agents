import { afterEach, describe, expect, it } from "vitest";
import {
  MANAGED_INFERENCE_MODEL,
  MANAGED_INFERENCE_PRESET_ID,
  clearManagedInferenceModelAllowlists,
  isManagedInferenceModelAllowed,
  managedInferenceModelAllowlist,
} from "../packages/core/src/provider-catalog.js";
import { fetchManagedInferenceModels } from "../packages/core/src/provider-connections.js";

afterEach(() => {
  clearManagedInferenceModelAllowlists();
});

describe("managed inference model catalogue metadata", () => {
  it("maps tier, availability, credit flags and pricing and caches the advertised allowlist", async () => {
    const baseUrl = "http://127.0.0.1:4160/v1/inference";
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      calls.push({ url, authorization: new Headers(init?.headers).get("authorization") });
      return new Response(
        JSON.stringify({
          defaultModel: MANAGED_INFERENCE_MODEL,
          models: [
            {
              id: MANAGED_INFERENCE_MODEL,
              name: "Free Models Router",
              free: true,
              tier: "free",
              available: true,
              requiresCredits: false,
              requiresUpgrade: false,
              pricing: { inputMicroUsdPerMillion: 0, outputMicroUsdPerMillion: 0 },
              contextLength: 200_000,
            },
            {
              id: "deepseek/deepseek-v4.1-flash-1214",
              name: "DeepSeek Flash",
              free: false,
              tier: "free_credit",
              available: true,
              requiresCredits: true,
              requiresUpgrade: false,
              pricing: { inputMicroUsdPerMillion: 23_000, outputMicroUsdPerMillion: 115_000 },
            },
            {
              id: "openai/gpt-6-luna-pro",
              name: "Luna Pro",
              free: false,
              tier: "paid",
              available: false,
              requiresCredits: true,
              requiresUpgrade: true,
              pricing: { inputMicroUsdPerMillion: 115_000, outputMicroUsdPerMillion: 575_000 },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const result = await fetchManagedInferenceModels({
      baseUrl,
      apiKey: "ksi_test",
      fetchImpl,
    });
    expect(result.available).toBe(true);
    expect(calls).toEqual([{ url: `${baseUrl}/models`, authorization: "Bearer ksi_test" }]);
    expect(result.models).toEqual([
      expect.objectContaining({
        id: MANAGED_INFERENCE_MODEL,
        free: true,
        tier: "free",
        available: true,
        requiresCredits: false,
        requiresUpgrade: false,
        contextLength: 200_000,
      }),
      expect.objectContaining({
        id: "deepseek/deepseek-v4.1-flash-1214",
        free: false,
        tier: "free_credit",
        available: true,
        requiresCredits: true,
        requiresUpgrade: false,
        pricing: { inputMicroUsdPerMillion: 23_000, outputMicroUsdPerMillion: 115_000 },
      }),
      expect.objectContaining({
        id: "openai/gpt-6-luna-pro",
        free: false,
        tier: "paid",
        available: false,
        requiresCredits: true,
        requiresUpgrade: true,
        pricing: { inputMicroUsdPerMillion: 115_000, outputMicroUsdPerMillion: 575_000 },
      }),
    ]);

    expect(isManagedInferenceModelAllowed(MANAGED_INFERENCE_PRESET_ID, "openai/gpt-6-luna-pro")).toBe(false);
    expect(
      isManagedInferenceModelAllowed(
        MANAGED_INFERENCE_PRESET_ID,
        "openai/gpt-6-luna-pro",
        managedInferenceModelAllowlist(baseUrl),
      ),
    ).toBe(true);
    expect(
      isManagedInferenceModelAllowed(
        MANAGED_INFERENCE_PRESET_ID,
        "arbitrary/paid-model",
        managedInferenceModelAllowlist(baseUrl),
      ),
    ).toBe(false);
    expect(isManagedInferenceModelAllowed("openai", "arbitrary/paid-model")).toBe(true);
  });

  it("keeps legacy catalogues without tier metadata free and adds the default model", async () => {
    const baseUrl = "http://127.0.0.1:4160/v1/inference-legacy";
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          models: [
            { id: "meta-llama/free:free", name: "Free", free: true, contextLength: 1_000 },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    const result = await fetchManagedInferenceModels({ baseUrl, fetchImpl });
    expect(result.models).toEqual([
      expect.objectContaining({ id: MANAGED_INFERENCE_MODEL, name: "Nexus Default", free: true }),
      expect.objectContaining({ id: "meta-llama/free:free", free: true, contextLength: 1_000 }),
    ]);
    expect(result.models[1]).not.toHaveProperty("tier");
  });
});
