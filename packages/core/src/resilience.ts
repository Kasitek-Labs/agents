import type {
  ModelCapabilities,
  ModelGenerateOptions,
  ModelProviderPort,
  ModelRequest,
  ModelResponse,
  PreparedModelRequest,
} from "@kasitek/runtime";

export const providerMetrics = {
  requests: 0,
  failures: 0,
  retries: 0,
  timeouts: 0,
  circuitOpens: 0,
  fallbacks: 0,
};

export interface ResilientModelOptions {
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
  fallbackModel?: string;
  /** Ordered fallback chain tried once each after the primary (AGT-58). */
  fallbackModels?: string[];
}

/**
 * Bounded provider resilience: timeout, retry with backoff, circuit breaking,
 * and optional model fallback. Runtime budget enforcement still stops a run at
 * the next turn boundary; retries are capped here so a provider cannot loop.
 */
export class ResilientModelProvider implements ModelProviderPort {
  readonly id: string;
  readonly capabilities;
  readonly pricing;
  readonly prepareRequest?: (
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ) => PreparedModelRequest;
  readonly reportsProviderAttempts = true;
  private failures = 0;
  private openUntil = 0;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly fallbackModel?: string;
  private readonly fallbackChain: string[];
  lastServedModel?: string;
  private budgetGuard?: () => boolean | Promise<boolean>;

  setBudgetGuard(guard: () => boolean | Promise<boolean>): void {
    this.budgetGuard = guard;
  }

  private async budgetAllows(): Promise<boolean> {
    return this.budgetGuard ? this.budgetGuard() : true;
  }

  constructor(
    private readonly primary: ModelProviderPort,
    options: ResilientModelOptions = {},
  ) {
    this.id = `${primary.id}+resilient`;
    this.capabilities = primary.capabilities;
    this.pricing = primary.pricing;
    if (typeof primary.prepareRequest === "function") {
      this.prepareRequest = (request, opts) => primary.prepareRequest!(request, opts);
    }
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxRetries = options.maxRetries ?? 1;
    this.retryBaseMs = options.retryBaseMs ?? 250;
    this.threshold = options.circuitFailureThreshold ?? 5;
    this.cooldownMs = options.circuitCooldownMs ?? 30_000;
    this.fallbackModel = options.fallbackModel;
    this.fallbackChain = [
      ...(options.fallbackModel ? [options.fallbackModel] : []),
      ...(options.fallbackModels ?? []),
    ].slice(0, 4);
  }

  private async attempt(
    request: ModelRequest,
    options: ModelGenerateOptions | undefined,
    model: string,
    attemptNumber = 1,
    retryCount = 0,
  ): Promise<ModelResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("provider timeout")), this.timeoutMs);
    const signal = options?.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = options?.modelCallObserver;
    const provider = request.provider ?? this.primary.id;
    const callId = observer?.onStart({
      requestedModel: model,
      provider,
      attempt: attemptNumber,
    });
    try {
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("provider timeout")), this.timeoutMs);
      });
      const response = await Promise.race([
        this.primary.generate({ ...request, model }, { ...options, signal }),
        timedOut,
      ]);
      const served = (this.primary as { lastServedModel?: string }).lastServedModel;
      const responseServed =
        typeof response.servedModel === "string" && response.servedModel.trim()
          ? response.servedModel.trim()
          : undefined;
      const servedModel =
        responseServed ??
        (typeof served === "string" && served.trim() ? served.trim() : undefined) ??
        model;
      this.lastServedModel = servedModel;
      const finalResponse = responseServed ? response : { ...response, servedModel };
      if (observer && callId) {
        observer.onComplete({
          callId,
          requestedModel: model,
          provider,
          response: finalResponse,
          retryCount,
        });
      }
      return finalResponse;
    } catch (error) {
      if (observer && callId) {
        const timeoutLikely =
          error instanceof Error && /timeout|timed out/i.test(error.message);
        observer.onFail({
          callId,
          requestedModel: model,
          provider,
          attempt: attemptNumber,
          error,
          ...(timeoutLikely ? { retryable: true } : {}),
        });
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      if (timer) clearTimeout(timer);
    }
  }

  capabilitiesFor(
    request: Pick<ModelRequest, "provider" | "model">,
  ): ModelCapabilities | undefined {
    return this.primary.capabilitiesFor?.(request) ?? this.capabilities;
  }

  /**
   * Use only the selected primary model. Summarization must not silently switch
   * to the fallback model; the runtime handles failure with its deterministic
   * checkpoint fallback.
   */
  async generatePrimary(
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ): Promise<ModelResponse> {
    return this.attempt(request, options, request.model);
  }

  async generate(
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ): Promise<ModelResponse> {
    providerMetrics.requests += 1;
    let attemptSeq = 0;
    const nextAttempt = () => {
      attemptSeq += 1;
      return { attempt: attemptSeq, retryCount: attemptSeq - 1 };
    };
    if (Date.now() < this.openUntil) {
      for (const fallback of this.fallbackChain) {
        const sequence = nextAttempt();
        try {
          providerMetrics.fallbacks += 1;
          return await this.attempt(
            request,
            options,
            fallback,
            sequence.attempt,
            sequence.retryCount,
          );
        } catch {
          continue;
        }
      }
      throw new Error("model provider circuit is open");
    }

    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const sequence = nextAttempt();
      try {
        const response = await this.attempt(
          request,
          options,
          request.model,
          sequence.attempt,
          sequence.retryCount,
        );
        this.failures = 0;
        return response;
      } catch (error) {
        // The runtime owns size recovery. Retrying the same oversized
        // payload here cannot help and can open the provider circuit.
        if (error instanceof Error && (/HTTP 413\b/.test(error.message) ||
            (error as { details?: { status?: number } }).details?.status === 413)) throw error;
        lastError = error;
        providerMetrics.failures += 1;
        if (error instanceof Error && /timeout/i.test(error.message)) providerMetrics.timeouts += 1;
        if (attempt < this.maxRetries) {
          if (!(await this.budgetAllows())) {
            throw new Error("budget exhausted before provider retry", { cause: error });
          }
          providerMetrics.retries += 1;
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              this.retryBaseMs * Math.pow(2, attempt) * (0.5 + Math.random()),
            ),
          );
        }
      }
    }

    this.failures += 1;
    if (this.failures >= this.threshold) {
      this.openUntil = Date.now() + this.cooldownMs;
      providerMetrics.circuitOpens += 1;
    }
    for (const fallback of this.fallbackChain) {
      if (!(await this.budgetAllows())) {
        throw new Error("budget exhausted before provider failover");
      }
      const sequence = nextAttempt();
      providerMetrics.fallbacks += 1;
      try {
        const response = await this.attempt(
          request,
          options,
          fallback,
          sequence.attempt,
          sequence.retryCount,
        );
        return response;
      } catch (error) {
        lastError = error;
        continue;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("model provider failed");
  }
}

export function createResilientModelProvider(
  primary: ModelProviderPort,
  options?: ResilientModelOptions,
): ModelProviderPort {
  return new ResilientModelProvider(primary, options);
}
