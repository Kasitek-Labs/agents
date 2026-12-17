import test from "node:test";
import assert from "node:assert/strict";
import {
  AG_UI_ADAPTER_VERSION,
  A2UI_DECLARATIVE_VERSION,
  PROTOCOL_COMPATIBILITY_MATRIX,
  AgUiEventAdapter,
  replayCanonicalEvents,
  resolveDeclarativeInteraction,
} from "../dist/ag-ui.js";

test("maps canonical lifecycle, stream, tool and interaction events", () => {
  const adapter = new AgUiEventAdapter();
  const events = [
    ...adapter.push({ id: 1, type: "run.started", data: { runId: "r1", sessionId: "s1" } }),
    ...adapter.push({ id: 2, type: "text.delta", data: { runId: "r1", delta: "Hi" } }),
    ...adapter.push({ id: 3, type: "tool.requested", data: { callId: "c1", toolName: "lookup", arguments: { q: 1 } } }),
    ...adapter.push({ id: 4, type: "tool.completed", data: { callId: "c1", result: { ok: true }, isError: false } }),
    ...adapter.push({ id: 5, type: "interaction.requested", data: { interactionId: "i1", kind: "selection" } }),
    ...adapter.push({ id: 6, type: "run.completed", data: { runId: "r1", output: "done" } }),
  ];
  assert.deepEqual(
    events.map((event) => event.type),
    [
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
      "TOOL_CALL_RESULT",
      "CUSTOM",
      "TEXT_MESSAGE_END",
      "RUN_FINISHED",
    ],
  );
  assert.equal(events.find((event) => event.type === "RUN_FINISHED").result.output, "done");
  assert.equal(events.find((event) => event.type === "CUSTOM").name, "kasitek.interaction.requested");
});

test("falls back for unknown components and preserves approval kind", () => {
  const view = resolveDeclarativeInteraction({
    id: "i1",
    kind: "selection",
    revision: 1,
    schemaSnapshot: {
      fields: [{ name: "choice", required: true, options: ["a", "b"] }],
      component: { name: "unknown", version: 1, custom: true, props: {} },
    },
  });
  assert.equal(view.a2ui.supported, false);
  assert.equal(view.a2ui.protocol, A2UI_DECLARATIVE_VERSION);
  assert.equal(view.fallback.type, "selection");
  const approval = resolveDeclarativeInteraction({
    id: "i2",
    kind: "approval",
    revision: 1,
    schemaSnapshot: {
      fields: [{ name: "decision", required: true, options: ["approved", "rejected"] }],
      component: { name: "unknown", version: 1, custom: true },
    },
  });
  assert.equal(approval.fallback.type, "confirmation");
});

test("replays out-of-order duplicates deterministically", () => {
  const replay = replayCanonicalEvents([
    { id: 3, type: "run.completed", data: { runId: "r1", output: "done" } },
    { id: 1, type: "run.started", data: { runId: "r1" } },
    { id: 2, type: "interaction.requested", data: { interactionId: "i1", kind: "selection" } },
    { id: 2, type: "interaction.requested", data: { interactionId: "i1", kind: "selection" } },
  ]);
  assert.equal(replay.outOfOrder, true);
  assert.deepEqual(replay.duplicateIds, ["2"]);
  assert.deepEqual(replay.ordered.map((event) => event.id), [1, 2, 3]);
  assert.equal(replay.receipts.runFinished.length, 1);
});

test("documents adapter versions and unsupported features", () => {
  assert.equal(AG_UI_ADAPTER_VERSION, "1.0");
  assert.equal(PROTOCOL_COMPATIBILITY_MATRIX.adapters["a2ui-declarative"].version, "1.0");
  assert.ok(PROTOCOL_COMPATIBILITY_MATRIX.unsupported.some((entry) => entry.includes("shared mutable state")));
});
