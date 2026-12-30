import { getEventListeners } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import type { Database } from "../packages/db/src/db.js";
import { ChannelDeliveryRuntime } from "../packages/core/src/channels/delivery.js";

afterEach(() => vi.useRealTimers());

it("removes completed timer listeners and stops cleanly on abort", async () => {
  vi.useFakeTimers();
  const runtime = new ChannelDeliveryRuntime({} as Database, {});
  vi.spyOn(runtime, "runOnce").mockImplementation(async () => ({} as never));
  const controller = new AbortController();
  const running = runtime.start(controller.signal, 10);
  await vi.advanceTimersByTimeAsync(200);
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
  controller.abort();
  await running;
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});
