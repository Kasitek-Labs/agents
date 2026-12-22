// Compatibility ceilings for legacy Nexus Default endpoints. A known route
// always advertises its own bounds, independently of upstream model windows.
const legacy = { maxInputTokens: 16_000, maxTools: 128, maxRequestBytes: 262_144, maxMessages: 200 };
const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" ? v as Record<string, unknown> : {};

function minimum(...values: unknown[]): number | undefined {
  const limits = values.filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0);
  return limits.length ? Math.min(...limits) : undefined;
}

export function managedLimits(raw: unknown, model: string, agent: Record<string, unknown>, legacyWindow?: number) {
  const envelope = record(raw);
  const known = envelope.version === 1 && envelope.accounting === "nexus-v1";
  const limits = record(envelope.limits);
  const selected = Array.isArray(envelope.models)
    ? envelope.models.map(record).find(row => row.id === model) : undefined;
  const configured = record(agent.capabilities);
  const bound = (key: keyof typeof legacy) => minimum(
    agent[key], configured[key], limits[key], known ? undefined : legacy[key],
  ) ?? legacy[key];
  const contextWindow = minimum(agent.contextWindow, configured.contextWindow,
    limits.contextWindow, selected?.contextWindow, legacyWindow);
  const maxOutputTokens = minimum(agent.maxOutputTokens, configured.maxOutputTokens, limits.maxOutputTokens);
  return {
    inputAccounting: "nexus-v1" as const,
    maxInputTokens: bound("maxInputTokens"),
    maxRequestBytes: bound("maxRequestBytes"),
    maxTools: bound("maxTools"),
    maxMessages: bound("maxMessages"),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
  };
}
