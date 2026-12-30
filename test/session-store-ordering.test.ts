import { describe, expect, it } from "vitest";
import type { AgentSessionDescriptor } from "@kasitek/runtime";
import type { Database } from "../packages/db/src/db.js";
import { PgAgentSessionStore } from "../packages/core/src/session-store.js";

function descriptor(status: AgentSessionDescriptor["status"]): AgentSessionDescriptor {
  return {
    sessionId: "sess-ordered",
    rootSessionId: "sess-ordered",
    agentId: "specialist",
    mode: "session",
    status,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

describe("PgAgentSessionStore.update ordering", () => {
  it("serializes updates per session even when an earlier write resolves slower", async () => {
    const written: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;
    const db = {
      async query(_text: string, values?: unknown[]) {
        callCount += 1;
        const status = (JSON.parse(String(values?.[2])) as AgentSessionDescriptor).status;
        if (callCount === 1) await firstGate;
        written.push(status);
        return [];
      },
    } as unknown as Database;

    const store = new PgAgentSessionStore(db, "tenant-a");
    const first = store.update(descriptor("running"));
    const second = store.update(descriptor("completed"));

    await Promise.resolve();
    await Promise.resolve();
    expect(callCount).toBe(1);

    releaseFirst();
    await Promise.all([first, second]);

    expect(written).toEqual(["running", "completed"]);
  });

  it("continues processing queued updates after a failed write", async () => {
    const written: string[] = [];
    let callCount = 0;
    const db = {
      async query(_text: string, values?: unknown[]) {
        callCount += 1;
        if (callCount === 1) throw new Error("transient write failure");
        written.push((JSON.parse(String(values?.[2])) as AgentSessionDescriptor).status);
        return [];
      },
    } as unknown as Database;

    const store = new PgAgentSessionStore(db, "tenant-a");
    const first = store.update(descriptor("running"));
    const second = store.update(descriptor("completed"));

    await expect(first).rejects.toThrow("transient write failure");
    await expect(second).resolves.toBeUndefined();
    expect(written).toEqual(["completed"]);
  });
});
