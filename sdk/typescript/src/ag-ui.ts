/**
 * Protocol adapter reference client (AGT-56).
 *
 * This module is browser-safe and framework-independent. It maps the
 * canonical committed event/interaction model of the Agents API onto a
 * deliberately small, documented subset of AG-UI event names and an
 * allowlisted declarative A2UI-style component subset. Unsupported protocol
 * features are never claimed: unknown canonical events become CUSTOM
 * envelopes and unsupported components fall back to an approved input.
 *
 * Permission and approval semantics stay with the canonical server contract:
 * the adapter only calls existing browser-client endpoints, respects the
 * browser session token, never turns an input/selection response into an
 * approval, and treats frontend tool results as non-authoritative.
 */
import type {
  ComponentDescriptorInput,
  EmbeddedBrowserClient,
  SessionStreamEvent,
  SessionStreamHandle,
} from "./browser.js";

export const AG_UI_ADAPTER_VERSION = "1.0" as const;
export const A2UI_DECLARATIVE_VERSION = "1.0" as const;
export const CANONICAL_INTERACTION_STATE_MACHINE_VERSION = "1.0" as const;

export type AgUiEventType =
  | "RUN_STARTED"
  | "RUN_FINISHED"
  | "RUN_ERROR"
  | "TEXT_MESSAGE_START"
  | "TEXT_MESSAGE_CONTENT"
  | "TEXT_MESSAGE_END"
  | "TOOL_CALL_START"
  | "TOOL_CALL_ARGS"
  | "TOOL_CALL_END"
  | "TOOL_CALL_RESULT"
  | "CUSTOM"
  | "RAW";

export interface AgUiEvent {
  type: AgUiEventType;
  [key: string]: unknown;
}

export interface CanonicalEventInput {
  id?: string | number;
  type: string;
  data?: unknown;
  [key: string]: unknown;
}

export interface ProtocolMatrixEntry {
  canonical: string;
  agUi: string;
  fidelity: "exact" | "mapped" | "custom" | "lossy";
  note?: string;
}

export const PROTOCOL_COMPATIBILITY_MATRIX = {
  canonicalInteractionStateMachine: CANONICAL_INTERACTION_STATE_MACHINE_VERSION,
  adapters: {
    "ag-ui-reference": {
      version: AG_UI_ADAPTER_VERSION,
      protocol: "AG-UI event naming subset",
      status: "supported-subset",
    },
    "a2ui-declarative": {
      version: A2UI_DECLARATIVE_VERSION,
      protocol: "A2UI-style declarative component subset",
      status: "supported-subset",
    },
  },
  mappings: [
    { canonical: "run.started", agUi: "RUN_STARTED", fidelity: "exact" },
    { canonical: "message.started", agUi: "TEXT_MESSAGE_START", fidelity: "exact" },
    { canonical: "text.delta", agUi: "TEXT_MESSAGE_CONTENT", fidelity: "exact" },
    { canonical: "run.completed", agUi: "TEXT_MESSAGE_END + RUN_FINISHED", fidelity: "mapped" },
    { canonical: "run.failed", agUi: "RUN_ERROR", fidelity: "mapped" },
    {
      canonical: "run.cancelled",
      agUi: "RUN_FINISHED",
      fidelity: "lossy",
      note: "AG-UI has no dedicated cancel event; status=cancelled is carried in result",
    },
    {
      canonical: "run.waiting",
      agUi: "CUSTOM(kasitek.run.state)",
      fidelity: "custom",
      note: "AG-UI has no native durable wait primitive",
    },
    { canonical: "tool.requested", agUi: "TOOL_CALL_START/ARGS/END", fidelity: "mapped" },
    { canonical: "tool.completed", agUi: "TOOL_CALL_RESULT", fidelity: "mapped" },
    {
      canonical: "frontend.tool.invocation",
      agUi: "TOOL_CALL_START/ARGS/END",
      fidelity: "mapped",
      note: "Client action; acknowledgement/result stay on canonical endpoints and are non-authoritative",
    },
    {
      canonical: "frontend.tool.result",
      agUi: "TOOL_CALL_RESULT",
      fidelity: "custom",
      note: "Local adapter receipt carries authoritative=false",
    },
    {
      canonical: "interaction.requested",
      agUi: "CUSTOM(kasitek.interaction.requested)",
      fidelity: "custom",
      note: "Human input/selection/approval wait is not native AG-UI; canonical interaction state is synced",
    },
    {
      canonical: "interaction.responded",
      agUi: "CUSTOM(kasitek.interaction.receipt)",
      fidelity: "custom",
      note: "Receipt is the committed canonical interaction receipt",
    },
    { canonical: "interaction.cancelled", agUi: "CUSTOM(kasitek.interaction.state)", fidelity: "custom" },
    { canonical: "interaction.expired", agUi: "CUSTOM(kasitek.interaction.state)", fidelity: "custom" },
    {
      canonical: "approval.requested",
      agUi: "CUSTOM(kasitek.approval.state)",
      fidelity: "custom",
      note: "Approval remains distinct from input/selection responses",
    },
    { canonical: "access.denied", agUi: "CUSTOM(kasitek.access.denied)", fidelity: "custom" },
  ] as const satisfies readonly ProtocolMatrixEntry[],
  a2uiAllowedComponents: [
    { name: "selection", version: 1 },
    { name: "technician-picker", version: 1 },
    { name: "confirmation", version: 1 },
    { name: "form", version: 1 },
  ],
  unsupported: [
    "AG-UI shared mutable state snapshots and deltas",
    "AG-UI server-side tool call execution semantics (canonical tool receipts remain the source of truth)",
    "AG-UI bidirectional/streaming tool arguments beyond one complete JSON payload",
    "AG-UI native human-in-the-loop/approval primitive (represented as CUSTOM events plus canonical interactions)",
    "Arbitrary A2UI components, remote catalogs, executable expressions, actions or client code",
    "A2UI table/chart/custom renderers in this reference subset (generic safe fallback only)",
  ],
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Session stream rows wrap the emitted event payload in `data.data`. */
export function canonicalPayload(event: CanonicalEventInput): Record<string, unknown> {
  const outer = event.data;
  if (isRecord(outer) && "data" in outer && typeof outer.type === "string" && outer.type === event.type) {
    return isRecord(outer.data) ? outer.data : {};
  }
  if (isRecord(outer) && "data" in outer && isRecord(outer.data)) {
    return outer.data;
  }
  return isRecord(outer) ? outer : {};
}

function closeMessage(state: { messageId: string | null }): AgUiEvent[] {
  if (!state.messageId) return [];
  const event: AgUiEvent = { type: "TEXT_MESSAGE_END", messageId: state.messageId };
  state.messageId = null;
  return [event];
}

function ensureMessage(
  state: { messageId: string | null; messageCounter: number; runId: string | null },
  explicitId?: string,
): AgUiEvent[] {
  if (state.messageId) return [];
  state.messageCounter += 1;
  state.messageId = explicitId ?? `msg-${state.runId ?? "run"}-${state.messageCounter}`;
  return [{ type: "TEXT_MESSAGE_START", messageId: state.messageId, role: "assistant" }];
}

/**
 * Stateful canonical -> AG-UI event mapper. It is intentionally lossless only
 * where AG-UI has an equivalent event; human waits and approvals use explicit
 * CUSTOM envelopes and never alter the canonical interaction state.
 */
export class AgUiEventAdapter {
  private state: { messageId: string | null; messageCounter: number; runId: string | null } = {
    messageId: null,
    messageCounter: 0,
    runId: null,
  };

  reset(): void {
    this.state = { messageId: null, messageCounter: 0, runId: null };
  }

  push(event: CanonicalEventInput): AgUiEvent[] {
    const payload = canonicalPayload(event);
    const out: AgUiEvent[] = [];
    const runId = typeof payload.runId === "string" ? payload.runId : this.state.runId;
    const threadId =
      typeof payload.sessionId === "string"
        ? payload.sessionId
        : typeof payload.threadId === "string"
          ? payload.threadId
          : undefined;
    switch (event.type) {
      case "run.started": {
        this.state.runId = typeof payload.runId === "string" ? payload.runId : null;
        out.push({
          type: "RUN_STARTED",
          ...(runId ? { runId } : {}),
          ...(threadId ? { threadId } : {}),
          ...(typeof payload.agentId === "string" ? { agentId: payload.agentId } : {}),
        });
        break;
      }
      case "message.started": {
        out.push(...closeMessage(this.state));
        out.push(
          ...ensureMessage(
            this.state,
            typeof payload.messageId === "string" ? payload.messageId : undefined,
          ),
        );
        break;
      }
      case "text.delta": {
        if (typeof payload.messageId === "string" && this.state.messageId && payload.messageId !== this.state.messageId) {
          out.push(...closeMessage(this.state));
        }
        out.push(
          ...ensureMessage(
            this.state,
            typeof payload.messageId === "string" ? payload.messageId : undefined,
          ),
        );
        out.push({
          type: "TEXT_MESSAGE_CONTENT",
          messageId: this.state.messageId,
          delta: typeof payload.delta === "string" ? payload.delta : "",
        });
        break;
      }
      case "run.completed": {
        out.push(...closeMessage(this.state));
        out.push({
          type: "RUN_FINISHED",
          ...(runId ? { runId } : {}),
          ...(threadId ? { threadId } : {}),
          result: {
            status: "completed",
            output: payload.output ?? null,
            ...(payload.finishReason ? { finishReason: payload.finishReason } : {}),
            ...(payload.counters ? { counters: payload.counters } : {}),
          },
        });
        break;
      }
      case "run.failed": {
        out.push(...closeMessage(this.state));
        out.push({
          type: "RUN_ERROR",
          ...(runId ? { runId } : {}),
          ...(threadId ? { threadId } : {}),
          message:
            typeof payload.message === "string"
              ? payload.message
              : isRecord(payload.error) && typeof payload.error.message === "string"
                ? payload.error.message
                : "run failed",
          code:
            typeof payload.code === "string"
              ? payload.code
              : isRecord(payload.error) && typeof payload.error.code === "string"
                ? payload.error.code
                : "RUN_FAILED",
        });
        break;
      }
      case "run.cancelled": {
        out.push(...closeMessage(this.state));
        out.push({
          type: "RUN_FINISHED",
          ...(runId ? { runId } : {}),
          lossy: true,
          result: {
            status: "cancelled",
            reason: typeof payload.reason === "string" ? payload.reason : null,
          },
        });
        break;
      }
      case "run.waiting":
      case "run.paused": {
        out.push({
          type: "CUSTOM",
          name: "kasitek.run.state",
          value: { state: event.type === "run.waiting" ? "waiting" : "paused", ...payload },
        });
        break;
      }
      case "tool.requested": {
        const toolCallId = String(payload.callId ?? payload.toolCallId ?? "");
        if (!toolCallId) break;
        out.push({
          type: "TOOL_CALL_START",
          toolCallId,
          toolCallName: String(payload.toolName ?? payload.name ?? "tool"),
        });
        out.push({
          type: "TOOL_CALL_ARGS",
          toolCallId,
          delta: JSON.stringify(payload.arguments ?? {}),
        });
        out.push({ type: "TOOL_CALL_END", toolCallId });
        break;
      }
      case "frontend.tool.invocation": {
        const toolCallId = String(payload.invocationId ?? "");
        if (!toolCallId) break;
        out.push({
          type: "TOOL_CALL_START",
          toolCallId,
          toolCallName: String(payload.toolName ?? "client_tool"),
          role: "client_action",
        });
        out.push({
          type: "TOOL_CALL_ARGS",
          toolCallId,
          delta: JSON.stringify(payload.arguments ?? {}),
        });
        out.push({ type: "TOOL_CALL_END", toolCallId, role: "client_action" });
        break;
      }
      case "frontend.tool.result": {
        const toolCallId = String(payload.invocationId ?? payload.toolCallId ?? "");
        if (!toolCallId) break;
        out.push({
          type: "TOOL_CALL_RESULT",
          toolCallId,
          role: "tool",
          authoritative: false,
          content: JSON.stringify({
            status: payload.status ?? "completed",
            output: payload.output ?? null,
            error: payload.error ?? null,
            authoritative: false,
          }),
        });
        break;
      }
      case "tool.completed": {
        const toolCallId = String(payload.callId ?? payload.toolCallId ?? "");
        if (!toolCallId) break;
        out.push({
          type: "TOOL_CALL_RESULT",
          toolCallId,
          role: "tool",
          isError: payload.isError === true,
          content: JSON.stringify(payload.result ?? null),
        });
        break;
      }
      case "tool.denied":
      case "tool.timed_out": {
        out.push({ type: "CUSTOM", name: "kasitek.tool.state", value: { state: event.type, ...payload } });
        break;
      }
      case "interaction.requested": {
        out.push({
          type: "CUSTOM",
          name: "kasitek.interaction.requested",
          value: {
            interactionId: payload.interactionId ?? payload.id ?? null,
            kind: payload.kind ?? null,
            prompt: payload.prompt ?? null,
            schemaSnapshot: payload.schemaSnapshot ?? null,
          },
        });
        break;
      }
      case "interaction.responded": {
        out.push({
          type: "CUSTOM",
          name: "kasitek.interaction.receipt",
          value: payload.receipt ?? payload,
        });
        break;
      }
      case "interaction.cancelled":
      case "interaction.expired": {
        out.push({
          type: "CUSTOM",
          name: "kasitek.interaction.state",
          value: { state: event.type.split(".")[1], ...payload },
        });
        break;
      }
      case "approval.requested":
      case "approval.resolved":
      case "approval.expired": {
        out.push({ type: "CUSTOM", name: `kasitek.${event.type}`, value: payload });
        break;
      }
      case "access.denied": {
        out.push({ type: "CUSTOM", name: "kasitek.access.denied", value: payload });
        break;
      }
      case "message.completed": {
        out.push(...closeMessage(this.state));
        break;
      }
      default: {
        out.push({
          type: "CUSTOM",
          name: "kasitek.unsupported_event",
          value: { canonicalType: event.type, lossy: true, payload },
        });
      }
    }
    return out;
  }
}

/* -------------------------------------------------------------------------- */
/* Allowlisted declarative component subset + fallback (AGT-56)               */
/* -------------------------------------------------------------------------- */

export interface InteractionFieldLike {
  name: string;
  type?: string;
  required?: boolean;
  options?: string[];
}

export interface InteractionLike {
  id: string;
  kind: string;
  prompt?: string | null;
  revision: number;
  status?: string;
  response?: Record<string, unknown> | null;
  schemaSnapshot?: {
    fields?: InteractionFieldLike[];
    component?: ComponentDescriptorInput;
  };
}

export interface DeclarativeFallback {
  type: "selection" | "confirmation" | "form" | "unsupported";
  reason: string;
  fields: InteractionFieldLike[];
}

export interface DeclarativeInteraction {
  interactionId: string;
  kind: string;
  prompt: string | null;
  revision: number;
  status: string;
  a2ui: {
    protocol: typeof A2UI_DECLARATIVE_VERSION;
    supported: boolean;
    component: {
      name: string;
      version: number;
      props: Record<string, unknown>;
    } | null;
  };
  fallback: DeclarativeFallback | null;
}

const A2UI_ALLOWED: Map<string, number> = new Map(
  PROTOCOL_COMPATIBILITY_MATRIX.a2uiAllowedComponents.map((entry) => [entry.name, entry.version]),
);

const UNSAFE_PROP_KEYS = new Set([
  "code",
  "handler",
  "script",
  "html",
  "__html",
  "dangerouslysetinnerhtml",
  "eval",
  "function",
]);

function unsafePropPath(value: unknown, path: string): string | null {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return null;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = unsafePropPath(value[index], `${path}/${index}`);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(value)) return path;
  for (const [key, entry] of Object.entries(value)) {
    if (UNSAFE_PROP_KEYS.has(key.toLowerCase()) || key.startsWith("__") || /^on[A-Z]/.test(key)) {
      return `${path}/${key}`;
    }
    const nested = unsafePropPath(entry, `${path}/${key}`);
    if (nested) return nested;
  }
  return null;
}

function optionValuesFromProps(component: ComponentDescriptorInput): string[] | null {
  const props = component.props ?? {};
  if (component.name === "selection" && Array.isArray(props.options)) {
    const values = (props.options as unknown[])
      .map((entry) => (isRecord(entry) && typeof entry.value === "string" ? entry.value : null))
      .filter((entry): entry is string => Boolean(entry));
    if (values.length > 0) return values;
  }
  if (component.name === "technician-picker" && Array.isArray(props.technicians)) {
    const values = (props.technicians as unknown[])
      .map((entry) => (isRecord(entry) && typeof entry.id === "string" ? entry.id : null))
      .filter((entry): entry is string => Boolean(entry));
    if (values.length > 0) return values;
  }
  return null;
}

function fieldsForInteraction(interaction: InteractionLike): InteractionFieldLike[] {
  const fields = interaction.schemaSnapshot?.fields;
  if (Array.isArray(fields) && fields.length > 0) return fields;
  const component = interaction.schemaSnapshot?.component;
  if (interaction.kind === "selection") {
    const options = component ? optionValuesFromProps(component) : null;
    return [{ name: "choice", required: true, ...(options ? { options } : {}) }];
  }
  if (interaction.kind === "approval") {
    return [{ name: "decision", required: true, options: ["approved", "rejected"] }];
  }
  return [];
}

/**
 * Resolve one canonical interaction to the allowlisted declarative subset.
 * Unknown/custom/out-of-version/unsafe components never disappear; they map to
 * an explicit fallback that preserves the pending request and its input kind.
 */
export function resolveDeclarativeInteraction(interaction: InteractionLike): DeclarativeInteraction {
  const component = interaction.schemaSnapshot?.component;
  const fields = fieldsForInteraction(interaction);
  const fallbackFor = (reason: string): DeclarativeFallback => {
    if (
      interaction.kind === "selection" ||
      fields.some((field) => field.name === "choice" && Array.isArray(field.options))
    ) {
      const options = fields.find((field) => field.name === "choice")?.options ?? [];
      return {
        type: "selection",
        reason,
        fields: [{ name: "choice", required: true, ...(options.length ? { options } : {}) }],
      };
    }
    if (interaction.kind === "approval") {
      return {
        type: "confirmation",
        reason,
        fields: [{ name: "decision", required: true, options: ["approved", "rejected"] }],
      };
    }
    if (interaction.kind === "input") {
      return { type: "form", reason, fields };
    }
    return { type: "unsupported", reason, fields };
  };

  if (!component) {
    const fallback = fallbackFor("interaction has no component descriptor; using approved generic input");
    return {
      interactionId: interaction.id,
      kind: interaction.kind,
      prompt: interaction.prompt ?? null,
      revision: interaction.revision,
      status: interaction.status ?? "pending",
      a2ui: { protocol: A2UI_DECLARATIVE_VERSION, supported: false, component: null },
      fallback,
    };
  }
  if (component.custom === true) {
    const fallback = fallbackFor(`custom component "${component.name}" is outside the declarative subset`);
    return {
      interactionId: interaction.id,
      kind: interaction.kind,
      prompt: interaction.prompt ?? null,
      revision: interaction.revision,
      status: interaction.status ?? "pending",
      a2ui: { protocol: A2UI_DECLARATIVE_VERSION, supported: false, component: null },
      fallback,
    };
  }
  const allowedVersion = A2UI_ALLOWED.get(component.name);
  if (allowedVersion === undefined || component.version !== allowedVersion) {
    const fallback = fallbackFor(
      allowedVersion === undefined
        ? `component "${component.name}" is not in the declarative subset`
        : `component "${component.name}" version ${component.version} is unsupported (allowed v${allowedVersion})`,
    );
    return {
      interactionId: interaction.id,
      kind: interaction.kind,
      prompt: interaction.prompt ?? null,
      revision: interaction.revision,
      status: interaction.status ?? "pending",
      a2ui: { protocol: A2UI_DECLARATIVE_VERSION, supported: false, component: null },
      fallback,
    };
  }
  const unsafe = unsafePropPath(component.props ?? {}, "props");
  if (unsafe) {
    const fallback = fallbackFor(`component prop "${unsafe}" is not declarative plain data`);
    return {
      interactionId: interaction.id,
      kind: interaction.kind,
      prompt: interaction.prompt ?? null,
      revision: interaction.revision,
      status: interaction.status ?? "pending",
      a2ui: { protocol: A2UI_DECLARATIVE_VERSION, supported: false, component: null },
      fallback,
    };
  }
  const props = (component.props ?? {}) as Record<string, unknown>;
  if (component.name === "selection" && props.options !== undefined) {
    if (!Array.isArray(props.options) || props.options.some((entry) => !isRecord(entry) || typeof entry.value !== "string" || typeof entry.label !== "string")) {
      const fallback = fallbackFor("selection props.options must be [{value,label}]");
      return {
        interactionId: interaction.id,
        kind: interaction.kind,
        prompt: interaction.prompt ?? null,
        revision: interaction.revision,
        status: interaction.status ?? "pending",
        a2ui: { protocol: A2UI_DECLARATIVE_VERSION, supported: false, component: null },
        fallback,
      };
    }
  }
  if (component.name === "technician-picker" && props.technicians !== undefined) {
    if (!Array.isArray(props.technicians) || props.technicians.some((entry) => !isRecord(entry) || typeof entry.id !== "string" || typeof entry.label !== "string")) {
      const fallback = fallbackFor("technician-picker props.technicians must be [{id,label}]");
      return {
        interactionId: interaction.id,
        kind: interaction.kind,
        prompt: interaction.prompt ?? null,
        revision: interaction.revision,
        status: interaction.status ?? "pending",
        a2ui: { protocol: A2UI_DECLARATIVE_VERSION, supported: false, component: null },
        fallback,
      };
    }
  }
  if (component.name === "form" && props.fields !== undefined && !Array.isArray(props.fields)) {
    const fallback = fallbackFor("form props.fields must be an array");
    return {
      interactionId: interaction.id,
      kind: interaction.kind,
      prompt: interaction.prompt ?? null,
      revision: interaction.revision,
      status: interaction.status ?? "pending",
      a2ui: { protocol: A2UI_DECLARATIVE_VERSION, supported: false, component: null },
      fallback,
    };
  }
  return {
    interactionId: interaction.id,
    kind: interaction.kind,
    prompt: interaction.prompt ?? null,
    revision: interaction.revision,
    status: interaction.status ?? "pending",
    a2ui: {
      protocol: A2UI_DECLARATIVE_VERSION,
      supported: true,
      component: {
        name: component.name,
        version: component.version,
        props: props as Record<string, unknown>,
      },
    },
    fallback: null,
  };
}

/* -------------------------------------------------------------------------- */
/* Replay + receipt normalization                                             */
/* -------------------------------------------------------------------------- */

export interface ReplayReceiptSummary {
  runFinished: Array<Record<string, unknown>>;
  runErrors: Array<Record<string, unknown>>;
  toolResults: Array<Record<string, unknown>>;
  interactionReceipts: Array<Record<string, unknown>>;
  messages: string[];
}

export interface CanonicalReplayResult {
  ordered: CanonicalEventInput[];
  events: AgUiEvent[];
  duplicateIds: string[];
  outOfOrder: boolean;
  receipts: ReplayReceiptSummary;
}

function summarizeEvents(events: AgUiEvent[]): ReplayReceiptSummary {
  const summary: ReplayReceiptSummary = {
    runFinished: [],
    runErrors: [],
    toolResults: [],
    interactionReceipts: [],
    messages: [],
  };
  let text = "";
  for (const event of events) {
    if (event.type === "TEXT_MESSAGE_START") text = "";
    else if (event.type === "TEXT_MESSAGE_CONTENT") text += String(event.delta ?? "");
    else if (event.type === "TEXT_MESSAGE_END") {
      if (text) summary.messages.push(text);
      text = "";
    } else if (event.type === "RUN_FINISHED") {
      summary.runFinished.push({
        ...(event.runId ? { runId: event.runId } : {}),
        result: event.result ?? null,
        ...(event.lossy ? { lossy: true } : {}),
      });
    } else if (event.type === "RUN_ERROR") {
      summary.runErrors.push({ code: event.code, message: event.message });
    } else if (event.type === "TOOL_CALL_RESULT") {
      summary.toolResults.push({
        toolCallId: event.toolCallId,
        authoritative: event.authoritative ?? true,
        content: event.content,
      });
    } else if (event.type === "CUSTOM" && event.name === "kasitek.interaction.receipt") {
      summary.interactionReceipts.push(event.value as Record<string, unknown>);
    }
  }
  return summary;
}

/**
 * Sort committed events by cursor, drop duplicates and replay through the
 * adapter. Out-of-order fixtures must produce the same ordered events and
 * final receipt summary as the canonical commit order.
 */
export function replayCanonicalEvents(events: readonly CanonicalEventInput[]): CanonicalReplayResult {
  const seen = new Set<string>();
  const duplicateIds: string[] = [];
  const unique: Array<{ event: CanonicalEventInput; index: number; numericId: number | null }> = [];
  events.forEach((event, index) => {
    if (event.id !== undefined) {
      const key = String(event.id);
      if (seen.has(key)) {
        duplicateIds.push(key);
        return;
      }
      seen.add(key);
    }
    const numeric = event.id !== undefined && Number.isFinite(Number(event.id)) ? Number(event.id) : null;
    unique.push({ event, index, numericId: numeric });
  });
  const allNumeric = unique.every((entry) => entry.numericId !== null);
  const orderedEntries = allNumeric
    ? [...unique].sort((a, b) => (a.numericId ?? 0) - (b.numericId ?? 0) || a.index - b.index)
    : unique;
  let outOfOrder = false;
  if (allNumeric) {
    for (let index = 1; index < unique.length; index += 1) {
      if ((unique[index]!.numericId ?? 0) < (unique[index - 1]!.numericId ?? 0)) {
        outOfOrder = true;
        break;
      }
    }
  }
  const adapter = new AgUiEventAdapter();
  const mapped: AgUiEvent[] = [];
  for (const entry of orderedEntries) mapped.push(...adapter.push(entry.event));
  return {
    ordered: orderedEntries.map((entry) => entry.event),
    events: mapped,
    duplicateIds,
    outOfOrder,
    receipts: summarizeEvents(mapped),
  };
}

/* -------------------------------------------------------------------------- */
/* Reference client                                                           */
/* -------------------------------------------------------------------------- */

export interface AgUiReferenceClientOptions {
  browser: EmbeddedBrowserClient;
  sessionId: string;
  handlers?: Record<string, (args: any) => unknown | Promise<unknown>>;
  onEvent?: (event: AgUiEvent) => void;
  onInteraction?: (interaction: DeclarativeInteraction) => void;
  lastEventId?: string;
}

export interface AgUiReferenceClient {
  readonly sessionId: string;
  readonly cursor: string;
  events(): AgUiEvent[];
  pendingInteractions(): DeclarativeInteraction[];
  connect(options?: { lastEventId?: string }): Promise<void>;
  disconnect(): Promise<void>;
  reconnect(): Promise<void>;
  syncPending(): Promise<DeclarativeInteraction[]>;
  getInteraction(interactionId: string): Promise<Record<string, unknown>>;
  respond(interactionId: string, response: Record<string, unknown>): Promise<Record<string, unknown>>;
  choose(interactionId: string, choice: string): Promise<Record<string, unknown>>;
  approve(interactionId: string, decision: "approved" | "rejected"): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export function createAgUiReferenceClient(options: AgUiReferenceClientOptions): AgUiReferenceClient {
  const adapter = new AgUiEventAdapter();
  const mappedEvents: AgUiEvent[] = [];
  const pending = new Map<string, DeclarativeInteraction>();
  const processedInvocations = new Set<string>();
  let handle: SessionStreamHandle | null = null;
  let cursor = options.lastEventId ?? "0";

  const emit = (event: AgUiEvent) => {
    mappedEvents.push(event);
    options.onEvent?.(event);
  };

  const setPending = (view: DeclarativeInteraction) => {
    if (view.status && view.status !== "pending") {
      pending.delete(view.interactionId);
      return view;
    }
    pending.set(view.interactionId, view);
    options.onInteraction?.(view);
    return view;
  };

  const syncPending = async (): Promise<DeclarativeInteraction[]> => {
    const list = await options.browser.listPendingInteractions(options.sessionId);
    const activeIds = new Set<string>();
    const views: DeclarativeInteraction[] = [];
    for (const raw of list) {
      const view = resolveDeclarativeInteraction(raw as unknown as InteractionLike);
      activeIds.add(view.interactionId);
      views.push(setPending(view));
    }
    for (const id of [...pending.keys()]) {
      if (!activeIds.has(id)) pending.delete(id);
    }
    return views;
  };

  const scheduleInvocation = (event: CanonicalEventInput) => {
    const payload = canonicalPayload(event);
    const invocationId = String(payload.invocationId ?? "");
    if (!invocationId || processedInvocations.has(invocationId)) return;
    processedInvocations.add(invocationId);
    void (async () => {
      try {
        await options.browser.ackFrontendInvocation(invocationId);
        const handler = options.handlers?.[String(payload.toolName ?? "")];
        let status: "completed" | "unsupported" | "error" = "unsupported";
        let output: unknown = null;
        let errorText: string | undefined;
        if (handler) {
          try {
            output = (await handler(payload.arguments ?? {})) ?? null;
            status = "completed";
          } catch (error) {
            status = "error";
            errorText = error instanceof Error ? error.message : String(error);
          }
        }
        await options.browser.completeFrontendInvocation(invocationId, {
          status,
          ...(status === "completed" ? { output } : {}),
          ...(errorText ? { error: errorText } : {}),
        });
        for (const mapped of adapter.push({
          type: "frontend.tool.result",
          data: {
            invocationId,
            toolName: payload.toolName,
            status,
            output,
            ...(errorText ? { error: errorText } : {}),
            authoritative: false,
          },
        })) {
          emit(mapped);
        }
      } catch (error) {
        for (const mapped of adapter.push({
          type: "frontend.tool.result",
          data: {
            invocationId,
            status: "error",
            error: error instanceof Error ? error.message : String(error),
            authoritative: false,
          },
        })) {
          emit(mapped);
        }
      }
    })();
  };

  const connect = async (connectOptions: { lastEventId?: string } = {}): Promise<void> => {
    if (handle) {
      handle.close();
      await handle.done.catch(() => undefined);
      handle = null;
    }
    if (connectOptions.lastEventId !== undefined) cursor = connectOptions.lastEventId;
    let streamCursor = cursor;
    handle = options.browser.streamSessionEvents(options.sessionId, {
      lastEventId: streamCursor,
      onEvent: (event: SessionStreamEvent) => {
        streamCursor = event.id || streamCursor;
        cursor = streamCursor;
        for (const mapped of adapter.push(event as CanonicalEventInput)) emit(mapped);
        if (event.type === "interaction.requested") {
          void syncPending().catch(() => undefined);
        }
        if (event.type === "frontend.tool.invocation") {
          scheduleInvocation(event as CanonicalEventInput);
        }
      },
      onSnapshot: () => {
        void syncPending().catch(() => undefined);
      },
    });
  };

  const disconnect = async (): Promise<void> => {
    if (!handle) return;
    const current = handle;
    handle = null;
    cursor = current.lastEventId || cursor;
    current.close();
    await current.done.catch(() => undefined);
  };

  const reconnect = async (): Promise<void> => {
    const resumeCursor = handle?.lastEventId ?? cursor;
    await connect({ lastEventId: resumeCursor });
    await syncPending();
  };

  const respond = async (
    interactionId: string,
    response: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const raw = (await options.browser.getInteraction(interactionId)) as unknown as InteractionLike;
    if (raw.kind !== "approval" && "decision" in response) {
      throw Object.assign(
        new Error("selection/input responses cannot complete an approval"),
        { code: "PROTOCOL_APPROVAL_CONVERSION_BLOCKED" },
      );
    }
    if (raw.kind === "approval" && response.decision !== "approved" && response.decision !== "rejected") {
      throw Object.assign(
        new Error("approval responses require an explicit approved/rejected decision"),
        { code: "PROTOCOL_APPROVAL_DECISION_REQUIRED" },
      );
    }
    const receipt = await options.browser.respondToInteraction(interactionId, raw.revision, response);
    for (const mapped of adapter.push({
      type: "interaction.responded",
      data: { receipt },
    })) {
      emit(mapped);
    }
    pending.delete(interactionId);
    return receipt;
  };

  return {
    sessionId: options.sessionId,
    get cursor() {
      return handle?.lastEventId || cursor;
    },
    events() {
      return [...mappedEvents];
    },
    pendingInteractions() {
      return [...pending.values()];
    },
    connect,
    disconnect,
    reconnect,
    syncPending,
    async getInteraction(interactionId) {
      return options.browser.getInteraction(interactionId);
    },
    respond,
    async choose(interactionId, choice) {
      const raw = (await options.browser.getInteraction(interactionId)) as unknown as InteractionLike;
      if (raw.kind !== "selection") {
        throw Object.assign(
          new Error("choose() only submits selection interactions"),
          { code: "PROTOCOL_SELECTION_REQUIRED" },
        );
      }
      return respond(interactionId, { choice });
    },
    async approve(interactionId, decision) {
      const raw = (await options.browser.getInteraction(interactionId)) as unknown as InteractionLike;
      if (raw.kind !== "approval") {
        throw Object.assign(
          new Error("approve() requires an explicit approval interaction"),
          { code: "PROTOCOL_APPROVAL_REQUIRED" },
        );
      }
      return respond(interactionId, { decision });
    },
    async close() {
      await disconnect();
    },
  };
}
