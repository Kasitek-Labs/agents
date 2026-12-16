import type { ServerConfig } from "./config.js";

/**
 * Plan 7 restore/rehearsal quarantine (AGT-51).
 *
 * When OUTBOUND_EFFECTS_DISABLED=true the deployment is read-only: no mutation
 * routes, model calls, tool effects, webhooks, workflow transitions or worker
 * claims may run. Health/readiness and UI authentication remain available so an
 * operator can validate a restored database before clearing the quarantine.
 */
export class OutboundEffectsDisabledError extends Error {
  readonly code = "OUTBOUND_EFFECTS_DISABLED";

  constructor(message = "outbound effects are disabled for restore validation") {
    super(message);
    this.name = "OutboundEffectsDisabledError";
  }
}

export function outboundEffectsDisabled(
  config: Pick<ServerConfig, "outboundEffectsDisabled"> | undefined,
): boolean {
  return config?.outboundEffectsDisabled === true;
}

export function assertOutboundEffectsAllowed(
  config: Pick<ServerConfig, "outboundEffectsDisabled"> | undefined,
): void {
  if (outboundEffectsDisabled(config)) {
    throw new OutboundEffectsDisabledError();
  }
}
