import { describe, expect, it } from "vitest";
import { OtlpHttpTracer, createTraceparent, parseTraceparent } from "../packages/core/src/telemetry.js";

describe("telemetry", () => {
  it("parses and creates W3C trace context", () => {
    const traceparent = createTraceparent(
      "0123456789abcdef0123456789abcdef",
      "0123456789abcdef",
    );
    expect(parseTraceparent(traceparent)).toEqual({
      traceId: "0123456789abcdef0123456789abcdef",
      parentSpanId: "0123456789abcdef",
    });
    expect(parseTraceparent("not-a-traceparent")).toBeUndefined();
  });

  it("exports spans as OTLP HTTP JSON", async () => {
    let url = "";
    let body: any;
    const tracer = new OtlpHttpTracer({
      endpoint: "http://collector:4318",
      serviceName: "agent-server-test",
      headers: { "x-api-key": "collector-key" },
      fetchImpl: async (requestUrl, init) => {
        url = String(requestUrl);
        body = JSON.parse(String(init?.body));
        return new Response("", { status: 200 });
      },
    });
    const span = tracer.startSpan("test.span", { tenant: "tenant-a" });
    span.setAttribute("runId", "run-1");
    span.end();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(url).toBe("http://collector:4318/v1/traces");
    const exported = body.resourceSpans[0].scopeSpans[0].spans[0];
    expect(exported.name).toBe("test.span");
    expect(exported.traceId).toBe(span.traceId);
    expect(exported.spanId).toBe(span.spanId);
    expect(exported.attributes).toEqual(
      expect.arrayContaining([
        { key: "tenant", value: { stringValue: "tenant-a" } },
        { key: "runId", value: { stringValue: "run-1" } },
      ]),
    );
    expect(body.resourceSpans[0].resource.attributes).toContainEqual({
      key: "service.name",
      value: { stringValue: "agent-server-test" },
    });
  });

  it("exports OTLP status and array attributes, and supports opt-in content capture", async () => {
    let body: any;
    const tracer = new OtlpHttpTracer({
      endpoint: "http://collector:4318",
      contentCapture: true,
      fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return new Response("", { status: 200 });
      },
    });
    expect(tracer.capturesContent).toBe(true);
    const span = tracer.startSpan("gen_ai.chat", {
      "gen_ai.request.model": "gpt-test",
      "gen_ai.response.finish_reasons": ["stop"],
    });
    span.setStatus?.({ code: "ERROR", message: "boom" });
    span.end();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const exported = body.resourceSpans[0].scopeSpans[0].spans[0];
    expect(exported.status).toEqual({ code: 2, message: "boom" });
    expect(exported.attributes).toContainEqual({
      key: "gen_ai.response.finish_reasons",
      value: { arrayValue: { values: [{ stringValue: "stop" }] } },
    });
  });

  it("preserves parent/child span correlation in exported OTLP payloads", async () => {
    const batches: any[] = [];
    const tracer = new OtlpHttpTracer({
      endpoint: "http://collector:4318",
      fetchImpl: async (_url, init) => {
        batches.push(JSON.parse(String(init?.body)));
        return new Response("", { status: 200 });
      },
    });
    const root = tracer.startSpan("invoke_agent", { "gen_ai.operation.name": "invoke_agent" });
    const chat = tracer.startSpan(
      "chat",
      { "gen_ai.operation.name": "chat" },
      { traceId: root.traceId, parentSpanId: root.spanId },
    );
    chat.setStatus?.({ code: "OK" });
    chat.end();
    root.setStatus?.({ code: "OK" });
    root.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const spans = batches.flatMap(
      (batch) => batch.resourceSpans[0].scopeSpans[0].spans as Array<Record<string, any>>,
    );
    const exportedRoot = spans.find((span) => span.name === "invoke_agent")!;
    const exportedChat = spans.find((span) => span.name === "chat")!;
    expect(exportedChat.traceId).toBe(exportedRoot.traceId);
    expect(exportedChat.parentSpanId).toBe(exportedRoot.spanId);
    expect(exportedRoot.status).toEqual({ code: 1 });
    expect(exportedChat.status).toEqual({ code: 1 });
  });

  it("honors the configured head sample ratio", async () => {
    let exported = 0;
    const fetchImpl = async () => {
      exported += 1;
      return new Response("", { status: 200 });
    };
    const off = new OtlpHttpTracer({
      endpoint: "http://collector:4318",
      sampleRatio: 0,
      fetchImpl,
    });
    off.startSpan("off.span", {}).end();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(exported).toBe(0);

    const on = new OtlpHttpTracer({
      endpoint: "http://collector:4318",
      sampleRatio: 1,
      fetchImpl,
    });
    on.startSpan("on.span", {}).end();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(exported).toBe(1);
  });
});
