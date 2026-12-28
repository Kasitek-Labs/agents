import type { JsonObject, JsonValue, ToolDefinition } from "@kasitek/runtime";

export type BuiltinToolName =
  | "web_search"
  | "web_fetch"
  | "system_health"
  | "current_time"
  | "calculate"
  | "json_extract";

export interface BuiltinToolCatalogueEntry {
  id: BuiltinToolName;
  label: string;
  description: string;
  runtimeToolName: string;
  risk: "read";
  prerequisites: readonly string[];
  inputSchema: JsonObject;
}

const MAX_EXPRESSION_LENGTH = 500;
const MAX_JSON_INPUT_LENGTH = 1_000_000;
const MAX_EXTRACTED_OUTPUT_BYTES = 64 * 1024;

const WEB_SEARCH_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    query: { type: "string", minLength: 1, maxLength: 500 },
    limit: { type: "number", minimum: 1, maximum: 10 },
    freshness: { type: "string", enum: ["day", "week", "month", "year"] },
    includeDomains: { type: "array", items: { type: "string" } },
    excludeDomains: { type: "array", items: { type: "string" } },
  },
  required: ["query"],
  additionalProperties: false,
};

const WEB_FETCH_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    url: { type: "string", minLength: 1, maxLength: 2_048 },
    maxChars: { type: "number", minimum: 1_000, maximum: 50_000 },
    format: { type: "string", enum: ["text", "markdown"] },
  },
  required: ["url"],
  additionalProperties: false,
};

const SYSTEM_HEALTH_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

const CURRENT_TIME_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    timezone: {
      type: "string",
      minLength: 1,
      maxLength: 100,
      description: "IANA timezone name such as Africa/Johannesburg or UTC. Defaults to UTC.",
    },
    addDays: {
      type: "number",
      minimum: -36_500,
      maximum: 36_500,
      description: "Whole or fractional days to add to the current instant.",
    },
    addHours: {
      type: "number",
      minimum: -876_000,
      maximum: 876_000,
      description: "Whole or fractional hours to add to the current instant.",
    },
    diffDays: {
      type: "string",
      minLength: 1,
      maxLength: 100,
      description: "ISO 8601 date or date-time to compare against the current instant.",
    },
  },
  additionalProperties: false,
};

const CALCULATE_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    expression: {
      type: "string",
      minLength: 1,
      maxLength: MAX_EXPRESSION_LENGTH,
      description:
        "Arithmetic expression, e.g. \"1200 * 15%\" or \"round(sum(19.99, 4.5, 7.25), 2)\". Use % as a postfix percentage (15% = 0.15).",
    },
    precision: {
      type: "integer",
      minimum: 0,
      maximum: 12,
      description: "Optional decimal places to round the final result to.",
    },
  },
  required: ["expression"],
  additionalProperties: false,
};

const JSON_EXTRACT_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    json: {
      description: "JSON string, object, or array to inspect.",
      anyOf: [{ type: "string" }, { type: "object" }, { type: "array" }],
    },
    path: {
      type: "string",
      minLength: 1,
      maxLength: 500,
      description: "Optional dot/bracket path, for example users[0].name, $['meta'].count, or items[2].",
    },
  },
  required: ["json"],
  additionalProperties: false,
};

/** Server-owned catalogue of built-in tools, returned by GET /v1/tools/builtin. */
export const BUILTIN_TOOL_CATALOGUE: readonly BuiltinToolCatalogueEntry[] = [
  {
    id: "web_search",
    label: "Web search",
    description: "Search the live web.",
    runtimeToolName: "web_search",
    risk: "read",
    prerequisites: ["Configure and enable a web search provider under Providers → Web search."],
    inputSchema: WEB_SEARCH_INPUT_SCHEMA,
  },
  {
    id: "web_fetch",
    label: "Web fetch",
    description: "Read a public web page.",
    runtimeToolName: "web_fetch",
    risk: "read",
    prerequisites: ["Configure and enable a web search provider under Providers → Web search."],
    inputSchema: WEB_FETCH_INPUT_SCHEMA,
  },
  {
    id: "system_health",
    label: "System health",
    description: "Inspect service health.",
    runtimeToolName: "kasitek_service_health",
    risk: "read",
    prerequisites: ["Requires the runtime system health checker to be enabled on the server."],
    inputSchema: SYSTEM_HEALTH_INPUT_SCHEMA,
  },
  {
    id: "current_time",
    label: "Current time",
    description: "Get the current time in any timezone, with date math.",
    runtimeToolName: "current_time",
    risk: "read",
    prerequisites: [],
    inputSchema: CURRENT_TIME_INPUT_SCHEMA,
  },
  {
    id: "calculate",
    label: "Calculator",
    description: "Evaluate arithmetic, percentages and totals safely.",
    runtimeToolName: "calculate",
    risk: "read",
    prerequisites: [],
    inputSchema: CALCULATE_INPUT_SCHEMA,
  },
  {
    id: "json_extract",
    label: "JSON extract",
    description: "Extract values from JSON with dot and bracket paths.",
    runtimeToolName: "json_extract",
    risk: "read",
    prerequisites: [],
    inputSchema: JSON_EXTRACT_INPUT_SCHEMA,
  },
];

export function builtinToolCatalogue(): BuiltinToolCatalogueEntry[] {
  return BUILTIN_TOOL_CATALOGUE.map((entry) => structuredClone(entry));
}

function errorObject(error: unknown): JsonObject {
  return { error: error instanceof Error ? error.message : String(error) };
}

function jsonTypeOf(value: JsonValue): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function parseDateInput(value: string): Date {
  const trimmed = value.trim();
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid date: "${value}". Use an ISO 8601 date or date-time.`);
  }
  return parsed;
}

function zonedParts(date: Date, timeZone: string): Record<string, string> {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    weekday: "long",
  });
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  return parts;
}

function zonedOffset(date: Date, timeZone: string, parts: Record<string, string>): string {
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  const base = Math.floor(date.getTime() / 1000) * 1000;
  const offsetMinutes = Math.round((asUtc - base) / 60_000);
  if (offsetMinutes === 0) return "+00:00";
  const sign = offsetMinutes > 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  const hours = String(Math.floor(absolute / 60)).padStart(2, "0");
  const minutes = String(absolute % 60).padStart(2, "0");
  return `${sign}${hours}:${minutes}`;
}

function createCurrentTimeTool(now: () => Date): ToolDefinition {
  return {
    name: "current_time",
    description:
      "Return the current UTC and optional IANA timezone local date/time, weekday and Unix epoch. Optionally apply day/hour offsets with addDays/addHours, or compare an ISO date-time with diffDays (target minus now, in days).",
    source: "builtin",
    risk: "read",
    displayName: "Current time",
    parallelSafe: true,
    inputSchema: CURRENT_TIME_INPUT_SCHEMA,
    async execute(args) {
      try {
        const timezone =
          typeof args.timezone === "string" && args.timezone.trim() ? args.timezone.trim() : "UTC";
        if (typeof args.timezone === "string" && args.timezone.length > 100) {
          throw new Error("timezone must be 100 characters or fewer");
        }
        const addDays = typeof args.addDays === "number" ? args.addDays : 0;
        const addHours = typeof args.addHours === "number" ? args.addHours : 0;
        if (!Number.isFinite(addDays) || !Number.isFinite(addHours)) {
          throw new Error("addDays and addHours must be finite numbers");
        }
        // Validate the timezone before doing formatting or math.
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(1);
        } catch {
          throw new Error(`Invalid timezone: "${timezone}". Use an IANA name such as Africa/Johannesburg or UTC.`);
        }
        const base = now();
        if (Number.isNaN(base.getTime())) throw new Error("Clock returned an invalid date");
        const adjusted = new Date(
          base.getTime() + addDays * 86_400_000 + addHours * 3_600_000,
        );
        const parts = zonedParts(adjusted, timezone);
        const utcParts = zonedParts(adjusted, "UTC");
        const localDate = `${parts.year}-${parts.month}-${parts.day}`;
        const localTime = `${parts.hour}:${parts.minute}:${parts.second}`;
        const result: JsonObject = {
          now: base.toISOString(),
          datetime: adjusted.toISOString(),
          timezone,
          localDate,
          localTime,
          weekday: parts.weekday ?? "",
          utcDate: `${utcParts.year}-${utcParts.month}-${utcParts.day}`,
          utcTime: `${utcParts.hour}:${utcParts.minute}:${utcParts.second}`,
          offset: zonedOffset(adjusted, timezone, parts),
          epochSeconds: Math.floor(adjusted.getTime() / 1000),
          epochMilliseconds: adjusted.getTime(),
          applied: { addDays, addHours },
        };
        if (typeof args.diffDays === "string" && args.diffDays.trim()) {
          const target = parseDateInput(args.diffDays);
          const diffHours = (target.getTime() - base.getTime()) / 3_600_000;
          result.diffDays = Math.round((diffHours / 24) * 100) / 100;
          result.diffHours = Math.round(diffHours * 100) / 100;
        }
        return result;
      } catch (error) {
        return errorObject(error);
      }
    },
  };
}

interface Token {
  type: "number" | "identifier" | "operator" | "lparen" | "rparen" | "comma";
  value: string;
  position: number;
}

function tokenize(expression: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < expression.length) {
    const char = expression[index]!;
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === "(" || char === ")") {
      tokens.push({
        type: char === "(" ? "lparen" : "rparen",
        value: char,
        position: index,
      });
      index += 1;
      continue;
    }
    if (char === ",") {
      tokens.push({ type: "comma", value: char, position: index });
      index += 1;
      continue;
    }
    if ("+-*/^%".includes(char)) {
      tokens.push({ type: "operator", value: char, position: index });
      index += 1;
      continue;
    }
    const numberMatch = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(expression.slice(index));
    if (numberMatch) {
      tokens.push({ type: "number", value: numberMatch[0], position: index });
      index += numberMatch[0].length;
      continue;
    }
    const identifierMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(expression.slice(index));
    if (identifierMatch) {
      tokens.push({ type: "identifier", value: identifierMatch[0], position: index });
      index += identifierMatch[0].length;
      continue;
    }
    throw new Error(`Unexpected character "${char}" at position ${index + 1}`);
  }
  return tokens;
}

class ArithmeticParser {
  private index = 0;
  private readonly tokens: Token[];

  constructor(expression: string) {
    this.tokens = tokenize(expression);
  }

  parse(): number {
    if (this.tokens.length === 0) throw new Error("Expression is empty");
    const value = this.parseAdditive();
    const remaining = this.peek();
    if (remaining) {
      throw new Error(`Unexpected token "${remaining.value}" at position ${remaining.position + 1}`);
    }
    if (!Number.isFinite(value)) throw new Error("Result is not a finite number");
    return value;
  }

  private peek(): Token | undefined {
    return this.tokens[this.index];
  }

  private consume(): Token {
    const token = this.tokens[this.index];
    if (!token) throw new Error("Unexpected end of expression");
    this.index += 1;
    return token;
  }

  private matchOperator(value: string): boolean {
    const token = this.peek();
    if (token?.type === "operator" && token.value === value) {
      this.index += 1;
      return true;
    }
    return false;
  }

  private assertFinite(value: number): number {
    if (!Number.isFinite(value)) throw new Error("Result is not a finite number");
    return value;
  }

  private parseAdditive(): number {
    let value = this.parseMultiplicative();
    for (;;) {
      if (this.matchOperator("+")) {
        value = this.assertFinite(value + this.parseMultiplicative());
      } else if (this.matchOperator("-")) {
        value = this.assertFinite(value - this.parseMultiplicative());
      } else {
        return value;
      }
    }
  }

  private parseMultiplicative(): number {
    let value = this.parseUnary();
    for (;;) {
      if (this.matchOperator("*")) {
        value = this.assertFinite(value * this.parseUnary());
      } else if (this.matchOperator("/")) {
        const divisor = this.parseUnary();
        if (divisor === 0) throw new Error("Division by zero");
        value = this.assertFinite(value / divisor);
      } else {
        const token = this.peek();
        if (token?.type === "identifier" && token.value.toLowerCase() === "mod") {
          this.index += 1;
          const divisor = this.parseUnary();
          if (divisor === 0) throw new Error("Modulo by zero");
          value = this.assertFinite(value % divisor);
        } else {
          return value;
        }
      }
    }
  }

  private parseUnary(): number {
    if (this.matchOperator("+")) return this.parseUnary();
    if (this.matchOperator("-")) return this.assertFinite(-this.parseUnary());
    return this.parsePower();
  }

  private parsePower(): number {
    const base = this.parsePostfix();
    if (this.matchOperator("^")) {
      const exponent = this.parseUnary();
      return this.assertFinite(base ** exponent);
    }
    return base;
  }

  private parsePostfix(): number {
    let value = this.parsePrimary();
    while (this.matchOperator("%")) {
      value = this.assertFinite(value / 100);
    }
    return value;
  }

  private parsePrimary(): number {
    const token = this.consume();
    if (token.type === "number") {
      const value = Number(token.value);
      if (!Number.isFinite(value)) throw new Error(`Invalid number "${token.value}"`);
      return value;
    }
    if (token.type === "lparen") {
      const value = this.parseAdditive();
      const close = this.consume();
      if (close.type !== "rparen") {
        throw new Error(`Expected ")" at position ${close.position + 1}`);
      }
      return value;
    }
    if (token.type === "identifier") {
      const name = token.value.toLowerCase();
      const next = this.peek();
      if (next?.type === "lparen") {
        this.index += 1;
        return this.parseFunction(name);
      }
      if (name === "pi") return Math.PI;
      if (name === "e") return Math.E;
      throw new Error(`Unknown identifier "${token.value}" at position ${token.position + 1}`);
    }
    throw new Error(`Unexpected token "${token.value}" at position ${token.position + 1}`);
  }

  private parseFunction(name: string): number {
    const args: number[] = [];
    const first = this.peek();
    if (first?.type === "rparen") {
      this.index += 1;
    } else {
      for (;;) {
        args.push(this.parseAdditive());
        const next = this.consume();
        if (next.type === "rparen") break;
        if (next.type !== "comma") {
          throw new Error(`Expected "," or ")" at position ${next.position + 1}`);
        }
      }
    }
    const requireArgs = (min: number, max = min) => {
      if (args.length < min || args.length > max) {
        throw new Error(
          min === max
            ? `${name}() expects ${min} argument${min === 1 ? "" : "s"}`
            : `${name}() expects ${min}–${max} arguments`,
        );
      }
    };
    switch (name) {
      case "abs":
        requireArgs(1);
        return this.assertFinite(Math.abs(args[0]!));
      case "sqrt":
        requireArgs(1);
        if (args[0]! < 0) throw new Error("sqrt() is undefined for negative numbers");
        return this.assertFinite(Math.sqrt(args[0]!));
      case "floor":
        requireArgs(1);
        return Math.floor(args[0]!);
      case "ceil":
        requireArgs(1);
        return Math.ceil(args[0]!);
      case "round": {
        requireArgs(1, 2);
        const digits = args[1] ?? 0;
        if (!Number.isInteger(digits) || digits < 0 || digits > 12) {
          throw new Error("round() digits must be an integer from 0 to 12");
        }
        const factor = 10 ** digits;
        return this.assertFinite(Math.round((args[0]! + Number.EPSILON) * factor) / factor);
      }
      case "min":
        requireArgs(1, 100);
        return Math.min(...args);
      case "max":
        requireArgs(1, 100);
        return Math.max(...args);
      case "sum":
        requireArgs(1, 100);
        return this.assertFinite(args.reduce((total, entry) => total + entry, 0));
      case "avg":
      case "mean":
        requireArgs(1, 100);
        return this.assertFinite(args.reduce((total, entry) => total + entry, 0) / args.length);
      default:
        throw new Error(`Unknown function "${name}"`);
    }
  }
}

function createCalculateTool(): ToolDefinition {
  return {
    name: "calculate",
    description:
      "Safely evaluate an arithmetic expression (+, -, *, /, ^, parentheses, unary signs, postfix % as percent, and functions round, floor, ceil, abs, sqrt, min, max, sum, avg). Use for accurate math, totals, percentages and rounding. No code execution.",
    source: "builtin",
    risk: "read",
    displayName: "Calculate",
    parallelSafe: true,
    inputSchema: CALCULATE_INPUT_SCHEMA,
    async execute(args) {
      try {
        if (typeof args.expression !== "string") throw new Error("expression must be a string");
        if (args.expression.length > MAX_EXPRESSION_LENGTH) {
          throw new Error(`Expression must be ${MAX_EXPRESSION_LENGTH} characters or fewer`);
        }
        const raw = new ArithmeticParser(args.expression).parse();
        let result = raw;
        if (args.precision !== undefined) {
          if (
            typeof args.precision !== "number" ||
            !Number.isInteger(args.precision) ||
            args.precision < 0 ||
            args.precision > 12
          ) {
            throw new Error("precision must be an integer from 0 to 12");
          }
          const factor = 10 ** args.precision;
          result = Math.round((raw + Math.sign(raw) * Number.EPSILON) * factor) / factor;
        } else if (raw !== 0 && Number.isFinite(raw) && Math.abs(raw) >= 1e-12 && Math.abs(raw) < 1e15) {
          // Trim binary floating-point noise such as 93.19999999999999 -> 93.2.
          result = Number(raw.toPrecision(14));
        }
        if (!Number.isFinite(result)) throw new Error("Result is not a finite number");
        return { expression: args.expression, result };
      } catch (error) {
        return errorObject(error);
      }
    },
  };
}

type JsonPathSegment = string | number;

function parseJsonPath(rawPath: string): JsonPathSegment[] {
  const input = rawPath.trim();
  if (!input || input === "$") return [];
  let index = 0;
  if (input[index] === "$") index += 1;
  const segments: JsonPathSegment[] = [];
  while (index < input.length) {
    const char = input[index]!;
    if (char === ".") {
      index += 1;
      const start = index;
      while (index < input.length && input[index] !== "." && input[index] !== "[") index += 1;
      if (index === start) throw new Error(`Invalid JSON path near position ${index + 1}`);
      segments.push(input.slice(start, index));
    } else if (char === "[") {
      index += 1;
      if (index >= input.length) throw new Error("Unclosed bracket in JSON path");
      const quote = input[index];
      if (quote === "'" || quote === '"') {
        index += 1;
        let key = "";
        let closed = false;
        while (index < input.length) {
          const current = input[index]!;
          if (current === "\\") {
            index += 1;
            if (index >= input.length) throw new Error("Unterminated escape in JSON path");
            key += input[index]!;
            index += 1;
          } else if (current === quote) {
            closed = true;
            index += 1;
            break;
          } else {
            key += current;
            index += 1;
          }
        }
        if (!closed || input[index] !== "]") throw new Error("Unclosed bracket in JSON path");
        index += 1;
        segments.push(key);
      } else {
        const start = index;
        while (index < input.length && input[index] !== "]") index += 1;
        if (index === start || input[index] !== "]") throw new Error("Invalid array index in JSON path");
        const raw = input.slice(start, index);
        if (!/^\d+$/.test(raw)) throw new Error(`Invalid array index "${raw}" in JSON path`);
        const value = Number(raw);
        if (!Number.isSafeInteger(value)) throw new Error("Array index is too large");
        index += 1;
        segments.push(value);
      }
    } else if (segments.length === 0) {
      const start = index;
      while (index < input.length && input[index] !== "." && input[index] !== "[") index += 1;
      if (index === start) throw new Error(`Invalid JSON path at position ${index + 1}`);
      segments.push(input.slice(start, index));
    } else {
      throw new Error(`Invalid JSON path at position ${index + 1}`);
    }
  }
  return segments;
}

function lookupJsonPath(
  root: JsonValue,
  segments: readonly JsonPathSegment[],
): { found: true; value: JsonValue } | { found: false; missingAt: number } {
  let current: JsonValue = root;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (typeof segment === "number") {
      if (!Array.isArray(current) || segment >= current.length) {
        return { found: false, missingAt: index };
      }
      current = current[segment]!;
      continue;
    }
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment) || Number(segment) >= current.length) {
        return { found: false, missingAt: index };
      }
      current = current[Number(segment)]!;
      continue;
    }
    if (current !== null && typeof current === "object") {
      if (!Object.prototype.hasOwnProperty.call(current, segment)) {
        return { found: false, missingAt: index };
      }
      current = current[segment]!;
      continue;
    }
    return { found: false, missingAt: index };
  }
  return { found: true, value: current };
}

function summarizeJson(value: JsonValue, depth = 0): JsonObject {
  if (Array.isArray(value)) {
    const itemTypes = [...new Set(value.slice(0, 100).map((entry) => jsonTypeOf(entry)))];
    const summary: JsonObject = {
      type: "array",
      length: value.length,
      itemTypes,
    };
    if (depth < 2 && value.length > 0) {
      summary.preview = value.slice(0, 3).map((entry) => summarizeJson(entry, depth + 1));
    }
    return summary;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    const summary: JsonObject = {
      type: "object",
      keyCount: keys.length,
      keys: keys.slice(0, 50),
    };
    if (depth < 2 && keys.length > 0) {
      const preview: JsonObject = {};
      for (const key of keys.slice(0, 12)) {
        preview[key] = summarizeJson(value[key]!, depth + 1);
      }
      summary.preview = preview;
    }
    return summary;
  }
  if (typeof value === "string") {
    return { type: "string", length: value.length, preview: value.slice(0, 120) };
  }
  return { type: jsonTypeOf(value), value };
}

function createJsonExtractTool(): ToolDefinition {
  return {
    name: "json_extract",
    description:
      "Parse a JSON string or accept a JSON object/array. With path, extract a value using dot and bracket paths such as users[0].name or $['a key']. Without path, return a compact structural summary (type, keys, length, preview).",
    source: "builtin",
    risk: "read",
    displayName: "JSON extract",
    parallelSafe: true,
    inputSchema: JSON_EXTRACT_INPUT_SCHEMA,
    async execute(args) {
      try {
        const raw = args.json;
        let value: JsonValue;
        if (typeof raw === "string") {
          if (raw.length > MAX_JSON_INPUT_LENGTH) {
            throw new Error(`JSON string must be ${MAX_JSON_INPUT_LENGTH} characters or fewer`);
          }
          try {
            value = JSON.parse(raw) as JsonValue;
          } catch (error) {
            throw new Error(
              `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }
        } else if (raw !== null && typeof raw === "object") {
          value = raw;
        } else {
          throw new Error("json must be a JSON string, object, or array");
        }

        if (typeof args.path === "string" && args.path.trim()) {
          const segments = parseJsonPath(args.path);
          const lookup = lookupJsonPath(value, segments);
          if (!lookup.found) {
            return {
              found: false,
              path: args.path,
              error: `Path not found at segment ${lookup.missingAt + 1}`,
            };
          }
          const serialized = JSON.stringify(lookup.value) ?? "";
          const byteLength = Buffer.byteLength(serialized, "utf8");
          if (byteLength > MAX_EXTRACTED_OUTPUT_BYTES) {
            return {
              found: true,
              path: args.path,
              type: jsonTypeOf(lookup.value),
              truncated: true,
              byteLength,
              maxBytes: MAX_EXTRACTED_OUTPUT_BYTES,
              summary: summarizeJson(lookup.value),
              ...(typeof lookup.value === "string" ? { preview: lookup.value.slice(0, 4096) } : {}),
            };
          }
          return {
            found: true,
            path: args.path,
            type: jsonTypeOf(lookup.value),
            value: lookup.value,
          };
        }
        return {
          found: true,
          summary: summarizeJson(value),
        };
      } catch (error) {
        return errorObject(error);
      }
    },
  };
}

/**
 * Zero-setup deterministic utility tools. Read-only, no network, no code execution.
 * An optional clock is accepted for deterministic unit tests.
 */
export function createUtilityBuiltinTools(options?: { now?: () => Date }): ToolDefinition[] {
  const now = options?.now ?? (() => new Date());
  return [createCurrentTimeTool(now), createCalculateTool(), createJsonExtractTool()];
}
