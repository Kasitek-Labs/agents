import { describe, expect, it } from "vitest";
import { BUILTIN_TOOL_CATALOGUE, builtinToolCatalogue, createUtilityBuiltinTools } from "../packages/core/src/builtin-tools.js";
import { buildAgentDefinition } from "../packages/core/src/runtime.js";
import { validatePortableDefinition } from "../packages/core/src/agent-definition.js";

const fixedNow = () => new Date("2026-12-21T09:30:00.000Z");

function toolMap(now = fixedNow) {
  return new Map(createUtilityBuiltinTools({ now }).map((tool) => [tool.name, tool]));
}

const ctx = {} as never;

describe("built-in tool catalogue", () => {
  it("exposes the server-owned default tool catalogue with labels and descriptions", () => {
    expect(BUILTIN_TOOL_CATALOGUE.map((entry) => entry.id)).toEqual([
      "web_search",
      "web_fetch",
      "system_health",
      "current_time",
      "calculate",
      "json_extract",
    ]);
    const copy = builtinToolCatalogue();
    expect(copy).toEqual(BUILTIN_TOOL_CATALOGUE);
    copy[0]!.label = "Mutated";
    expect(BUILTIN_TOOL_CATALOGUE[0]!.label).toBe("Web search");
    for (const entry of BUILTIN_TOOL_CATALOGUE) {
      expect(entry.label.trim()).toBeTruthy();
      expect(entry.description.trim()).toBeTruthy();
    }
  });
});

describe("utility built-in tools", () => {
  it("exposes three read-only built-ins with strict schemas", () => {
    const tools = createUtilityBuiltinTools({ now: fixedNow });
    expect(tools.map((tool) => tool.name)).toEqual(["current_time", "calculate", "json_extract"]);
    for (const tool of tools) {
      expect(tool.source).toBe("builtin");
      expect(tool.risk).toBe("read");
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.parallelSafe).toBe(true);
    }
  });

  it("formats current time in UTC and IANA timezones with date math", async () => {
    const currentTime = toolMap().get("current_time")!;
    const utc = (await currentTime.execute({}, ctx)) as Record<string, any>;
    expect(utc.now).toBe("2026-12-21T09:30:00.000Z");
    expect(utc.timezone).toBe("UTC");
    expect(utc.localDate).toBe("2026-12-21");
    expect(utc.localTime).toBe("09:30:00");
    expect(utc.weekday).toBe("Monday");
    expect(utc.offset).toBe("+00:00");
    expect(utc.epochSeconds).toBe(Math.floor(fixedNow().getTime() / 1000));

    const johannesburg = (await currentTime.execute(
      { timezone: "Africa/Johannesburg", addDays: 2, addHours: -3, diffDays: "2026-12-24T09:30:00Z" },
      ctx,
    )) as Record<string, any>;
    expect(johannesburg.timezone).toBe("Africa/Johannesburg");
    expect(johannesburg.localDate).toBe("2026-12-23");
    expect(johannesburg.localTime).toBe("08:30:00");
    expect(johannesburg.weekday).toBe("Wednesday");
    expect(johannesburg.offset).toBe("+02:00");
    expect(johannesburg.utcDate).toBe("2026-12-23");
    expect(johannesburg.utcTime).toBe("06:30:00");
    expect(johannesburg.diffDays).toBe(3);
    expect(johannesburg.diffHours).toBe(72);
    expect(johannesburg.applied).toEqual({ addDays: 2, addHours: -3 });

    const invalid = (await currentTime.execute({ timezone: "Mars/Olympus" }, ctx)) as Record<string, unknown>;
    expect(String(invalid.error)).toMatch(/Invalid timezone/);
    const invalidDiff = (await currentTime.execute({ diffDays: "not-a-date" }, ctx)) as Record<string, unknown>;
    expect(String(invalidDiff.error)).toMatch(/Invalid date/);
  });

  it("evaluates safe arithmetic including percentages, rounding, totals and errors", async () => {
    const calculate = toolMap().get("calculate")!;
    const evaluate = async (expression: string, precision?: number) =>
      (await calculate.execute(
        { expression, ...(precision !== undefined ? { precision } : {}) },
        ctx,
      )) as Record<string, any>;

    expect((await evaluate("2 + 3 * 4")).result).toBe(14);
    expect((await evaluate("(2 + 3) * 4")).result).toBe(20);
    expect((await evaluate("200 * 15%")).result).toBe(30);
    expect((await evaluate("240 * 18% + 50")).result).toBe(93.2);
    expect((await evaluate("0.1 + 0.2")).result).toBe(0.3);
    expect((await evaluate("1 + 50%")).result).toBe(1.5);
    expect((await evaluate("-2^2")).result).toBe(-4);
    expect((await evaluate("2^3^2")).result).toBe(512);
    expect((await evaluate("10 mod 3")).result).toBe(1);
    expect((await evaluate("round(sum(19.99, 4.5, 7.25), 2)")).result).toBe(31.74);
    expect((await evaluate("avg(2, 4, 9)")).result).toBe(5);
    expect((await evaluate("max(1, 7, 3) + min(8, 2)")).result).toBe(9);
    expect((await evaluate("10 / 3", 2)).result).toBe(3.33);
    expect((await evaluate("abs(-7.5) + floor(2.9) + ceil(2.1)")).result).toBe(12.5);
    expect((await evaluate("sqrt(81) * pi")).result).toBeCloseTo(28.27433388, 6);

    expect(String((await evaluate("10 / 0")).error)).toMatch(/Division by zero/);
    expect(String((await evaluate("10 mod 0")).error)).toMatch(/Modulo by zero/);
    expect(String((await evaluate("2 + * 3")).error)).toMatch(/Unexpected token/);
    expect(String((await evaluate("(2 + 3")).error)).toMatch(/Unexpected end/);
    expect(String((await evaluate("2 3")).error)).toMatch(/Unexpected token/);
    expect(String((await evaluate("foo(2)")).error)).toMatch(/Unknown function/);
    expect(String((await evaluate("sqrt(-1)")).error)).toMatch(/undefined/);
    expect(String((await evaluate("")).error)).toMatch(/empty/);
    expect(String((await evaluate("2 ** 3")).error)).toMatch(/Unexpected token/);
    expect(String((await evaluate("eval('1+1')")).error)).toMatch(/Unexpected|Unknown/);
  });

  it("extracts values and summarizes JSON strings, objects and arrays", async () => {
    const jsonExtract = toolMap().get("json_extract")!;
    const source = JSON.stringify({
      users: [
        { name: "Ada", roles: ["owner", "admin"] },
        { name: "Grace", roles: ["editor"] },
      ],
      meta: { "a.b": "dotted", count: 2 },
    });
    const name = (await jsonExtract.execute({ json: source, path: "users[0].name" }, ctx)) as Record<string, any>;
    expect(name.found).toBe(true);
    expect(name.type).toBe("string");
    expect(name.value).toBe("Ada");

    const root = (await jsonExtract.execute({ json: source, path: "$.users[1].roles[0]" }, ctx)) as Record<string, any>;
    expect(root.value).toBe("editor");

    const bracket = (await jsonExtract.execute(
      { json: JSON.parse(source), path: "$['meta'][\"a.b\"]" },
      ctx,
    )) as Record<string, any>;
    expect(bracket.value).toBe("dotted");

    const missing = (await jsonExtract.execute({ json: source, path: "users[9].name" }, ctx)) as Record<string, any>;
    expect(missing.found).toBe(false);
    expect(String(missing.error)).toMatch(/Path not found/);

    const summary = (await jsonExtract.execute({ json: source }, ctx)) as Record<string, any>;
    expect(summary.found).toBe(true);
    expect(summary.summary.type).toBe("object");
    expect(summary.summary.keyCount).toBe(2);
    expect(summary.summary.keys).toEqual(["users", "meta"]);
    expect(summary.summary.preview.users.type).toBe("array");
    expect(summary.summary.preview.users.length).toBe(2);

    const arraySummary = (await jsonExtract.execute({ json: [1, "two", { three: 3 }] }, ctx)) as Record<string, any>;
    expect(arraySummary.summary.type).toBe("array");
    expect(arraySummary.summary.length).toBe(3);
    expect(arraySummary.summary.itemTypes).toEqual(["number", "string", "object"]);

    const invalidJson = (await jsonExtract.execute({ json: "{nope}" }, ctx)) as Record<string, unknown>;
    expect(String(invalidJson.error)).toMatch(/Invalid JSON/);
    const invalidPath = (await jsonExtract.execute({ json: source, path: "users[abc]" }, ctx)) as Record<string, unknown>;
    expect(String(invalidPath.error)).toMatch(/Invalid array index/);
    const emptyPath = (await jsonExtract.execute({ json: source, path: "users..name" }, ctx)) as Record<string, unknown>;
    expect(String(emptyPath.error)).toMatch(/Invalid JSON path/);
  });
});

describe("utility built-in registration", () => {
  it("accepts the new built-ins in portable definitions", () => {
    const result = validatePortableDefinition({
      schemaVersion: "1.0",
      kind: "AgentDefinition",
      name: "utility-agent",
      declaredPermissions: [],
      config: {
        instructions: "Use utilities.",
        model: { model: "deterministic" },
        builtinTools: ["current_time", "calculate", "json_extract"],
      },
    });
    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it("attaches only enabled utility tools to the built agent definition", () => {
    const agent = buildAgentDefinition(
      "agent-utility",
      {
        instructions: "Use utilities.",
        model: { model: "deterministic" },
        builtinTools: ["current_time", "calculate"],
      },
    );
    expect(agent.tools?.map((tool) => tool.name)).toEqual(["current_time", "calculate"]);
    expect(agent.tools?.every((tool) => tool.source === "builtin" && tool.risk === "read")).toBe(true);
  });
});
