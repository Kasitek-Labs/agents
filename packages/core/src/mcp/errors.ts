export class McpError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = "McpError";
  }
}

export class McpAuthRequired extends McpError {
  constructor(
    message = "This MCP connection needs to be authorized again",
    readonly connectionId?: string,
  ) {
    super("MCP_AUTH_REQUIRED", message, 409);
    this.name = "McpAuthRequired";
  }
}

export class McpDiscoveryError extends McpError {
  constructor(message: string) {
    super("MCP_DISCOVERY_FAILED", message, 502);
    this.name = "McpDiscoveryError";
  }
}

export class McpConnectionDisabled extends McpError {
  constructor(message = "This MCP connection is disabled") {
    super("MCP_CONNECTION_DISABLED", message, 409);
    this.name = "McpConnectionDisabled";
  }
}

export class McpConnectionLimit extends McpError {
  constructor(limit: number) {
    super("MCP_CONNECTION_LIMIT", `This workspace has reached the limit of ${limit} MCP connections`, 409);
    this.name = "McpConnectionLimit";
  }
}

export class McpClientRegistrationRequired extends McpError {
  constructor(message: string, readonly discovered?: Record<string, unknown>) {
    super("MCP_CLIENT_REGISTRATION_REQUIRED", message, 409);
    this.name = "McpClientRegistrationRequired";
  }
}

export class McpDiscoveryRequired extends McpError {
  constructor(
    message = "This MCP connection has no accepted tool catalogue. Discover and accept its tools before running an agent.",
    readonly connectionId?: string,
  ) {
    super("MCP_DISCOVERY_REQUIRED", message, 409);
    this.name = "McpDiscoveryRequired";
  }
}

export interface McpToolNameConflict {
  normalizedName: string;
  identities: readonly string[];
}

export class McpToolNameConflictError extends McpError {
  readonly conflicts: ReadonlyArray<McpToolNameConflict>;

  constructor(conflicts: ReadonlyArray<McpToolNameConflict>) {
    const summary = conflicts
      .map((entry) => `"${entry.normalizedName}" (${entry.identities.join(" vs ")})`)
      .join("; ");
    super(
      "MCP_TOOL_NAME_CONFLICT",
      `Conflicting model-facing tool names detected: ${summary}`,
      409,
    );
    this.name = "McpToolNameConflictError";
    this.conflicts = conflicts;
  }
}

export class McpResponseTooLargeError extends McpError {
  readonly limitBytes: number;
  readonly operation: "discovery" | "tool_call" | "protocol";

  constructor(
    operation: "discovery" | "tool_call" | "protocol",
    limitBytes: number,
    message?: string,
  ) {
    super(
      "MCP_RESPONSE_TOO_LARGE",
      message ??
        `MCP ${operation} response exceeded the maximum allowed size of ${limitBytes} decoded bytes.`,
      502,
    );
    this.name = "McpResponseTooLargeError";
    this.limitBytes = limitBytes;
    this.operation = operation;
  }
}
