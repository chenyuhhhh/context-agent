import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createExtensionRuntime,
  type ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../agent-runtime/model-bindings.js";
import type { UsageSummary } from "../agent-runtime/results.js";
import { classifyProviderError } from "./provider-errors.js";

export const DEFAULT_MEMORY_THINKING_LEVEL: ThinkingLevel = "low";

const THINKING_LEVEL_ORDER: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The level a memory call actually asks the SDK for: `requested` when the model supports it,
 * otherwise the highest supported level below it, and only if there is none the lowest supported
 * level above it. Pi's own clamp rounds an unsupported level UP first, which would silently turn a
 * cheap `low` or `medium` memory call into a `high` one on models that lack those levels.
 */
export function clampThinkingLevelDown(model: Model<Api>, requested: ThinkingLevel): ThinkingLevel {
  const supported = getSupportedThinkingLevels(model);
  if (supported.includes(requested)) return requested;
  const index = THINKING_LEVEL_ORDER.indexOf(requested);
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = THINKING_LEVEL_ORDER[i]!;
    if (supported.includes(candidate)) return candidate;
  }
  for (let i = index + 1; i < THINKING_LEVEL_ORDER.length; i += 1) {
    const candidate = THINKING_LEVEL_ORDER[i]!;
    if (supported.includes(candidate)) return candidate;
  }
  return requested;
}

export interface MemoryModelBinding {
  provider: string;
  modelId: string;
  /** Explicit thinking level override. When omitted, defaults to `DEFAULT_MEMORY_THINKING_LEVEL` (`"low"`). */
  thinkingLevel?: ThinkingLevel;
}

export interface MemoryRunnerOptions {
  modelRuntime: ModelRuntime;
  binding?: MemoryModelBinding;
  /** Optional dynamic binding resolver (used by runtime to track credential or active-model updates). */
  resolveBinding?: () => Promise<MemoryModelBinding | undefined> | MemoryModelBinding | undefined;
  cwd: string;
  agentDir?: string;
}

export interface MemoryRunnerRetryOptions {
  /** Total attempts including the initial call (e.g. 3 = 1 initial + up to 2 retries). */
  maxAttempts: number;
  /** Base exponential backoff delay in ms (`baseDelayMs * 2^(attempt - 1)`). */
  baseDelayMs: number;
  /** Optional injectable abortable sleep for deterministic unit tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface MemoryCompleteOptions {
  /** Opt-in transient retry policy. Default (omitted): single attempt. */
  retry?: MemoryRunnerRetryOptions;
  /** Optional per-call thinking level override (e.g. ledger extraction default `"medium"`). */
  thinkingLevel?: ThinkingLevel;
  /**
   * Optional caller-owned usage sink updated with cumulative usage and attempt count as each
   * attempt produces assistant messages or finishes (including failed, timed-out, or aborted
   * attempts). Callers that give up early read from this sink instead of reporting `EMPTY_USAGE`.
   */
  onUsage?: (usage: UsageSummary, attempts: number) => void;
}

export interface MemoryUsageSink {
  readonly usage: UsageSummary;
  readonly attempts: number;
  readonly onUsage: (usage: UsageSummary, attempts: number) => void;
  /** Combine any usage attached to `error` with what this sink already recorded. */
  resolveUsage: (error?: unknown) => UsageSummary;
  /** Combine any attempt count attached to `error` with what this sink already recorded. */
  resolveAttempts: (error?: unknown) => number;
}

function mergeMonotonicUsage(left: UsageSummary, right: Partial<UsageSummary> | undefined): UsageSummary {
  if (!right || typeof right !== "object") return { ...left };
  return {
    inputTokens: Math.max(left.inputTokens, typeof right.inputTokens === "number" ? right.inputTokens : 0),
    outputTokens: Math.max(left.outputTokens, typeof right.outputTokens === "number" ? right.outputTokens : 0),
    cacheReadTokens: Math.max(left.cacheReadTokens, typeof right.cacheReadTokens === "number" ? right.cacheReadTokens : 0),
    cacheWriteTokens: Math.max(left.cacheWriteTokens, typeof right.cacheWriteTokens === "number" ? right.cacheWriteTokens : 0),
    cost: Math.max(left.cost, typeof right.cost === "number" ? right.cost : 0),
    modelCalls: Math.max(left.modelCalls, typeof right.modelCalls === "number" ? right.modelCalls : 0),
  };
}

/** Create a monotonic usage/attempt accumulator to pass into `MemoryRunner.complete(..., { onUsage })`. */
export function createMemoryUsageSink(): MemoryUsageSink {
  let usage: UsageSummary = { ...EMPTY_USAGE };
  let attempts = 0;

  return {
    get usage(): UsageSummary {
      return { ...usage };
    },
    get attempts(): number {
      return attempts;
    },
    onUsage(nextUsage: UsageSummary, nextAttempts: number): void {
      usage = mergeMonotonicUsage(usage, nextUsage);
      if (Number.isFinite(nextAttempts) && nextAttempts > attempts) {
        attempts = Math.floor(nextAttempts);
      }
    },
    resolveUsage(error?: unknown): UsageSummary {
      const errUsage =
        error && typeof error === "object" && "usage" in error
          ? (error as { usage?: Partial<UsageSummary> }).usage
          : undefined;
      return mergeMonotonicUsage(usage, errUsage);
    },
    resolveAttempts(error?: unknown): number {
      const errAttempts =
        error && typeof error === "object" && "attempts" in error
          ? (error as { attempts?: unknown }).attempts
          : undefined;
      const fromErr =
        typeof errAttempts === "number" && Number.isFinite(errAttempts) && errAttempts > 0
          ? Math.floor(errAttempts)
          : 0;
      return Math.max(attempts, fromErr);
    },
  };
}

/** Default opt-in retry policy used exclusively by ledger extraction calls. */
export const LEDGER_EXTRACTION_RETRY: Readonly<{ maxAttempts: number; baseDelayMs: number }> = {
  maxAttempts: 3,
  baseDelayMs: 1_500,
};

export interface MemoryCompletion {
  text: string;
  usage: UsageSummary;
  attempts?: number;
  /** Actual post-clamp thinking level used by Pi's `createAgentSession` for this call. */
  thinkingLevel?: ThinkingLevel;
}

/** A call that was cut short or rejected by the provider still consumed tokens, so its usage travels with the error. */
export class MemoryRunnerError extends Error {
  readonly stopReason?: string;
  readonly providerErrorMessage?: string;
  readonly attempts?: number;
  readonly thinkingLevel?: ThinkingLevel;

  constructor(
    message: string,
    readonly usage: UsageSummary,
    details?: { stopReason?: string; providerErrorMessage?: string; attempts?: number; thinkingLevel?: ThinkingLevel },
  ) {
    super(message);
    this.name = "MemoryRunnerError";
    this.stopReason = details?.stopReason;
    this.providerErrorMessage = details?.providerErrorMessage;
    this.attempts = details?.attempts;
    this.thinkingLevel = details?.thinkingLevel;
  }
}

/**
 * A call the caller cancelled, distinct from a model that chose to answer nothing.
 *
 * Cancellation must never be reported as empty output: callers treat an empty answer as "nothing was
 * worth keeping" and commit that verdict, which would discard content the model never got to read.
 */
export class MemoryRunnerCancelledError extends MemoryRunnerError {
  constructor(message: string, usage: UsageSummary, attempts?: number, thinkingLevel?: ThinkingLevel) {
    super(
      message,
      usage,
      attempts !== undefined || thinkingLevel !== undefined ? { attempts, thinkingLevel } : undefined,
    );
    this.name = "MemoryRunnerCancelledError";
  }
}

function memoryResourceLoader(systemPrompt: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

const EMPTY_USAGE: UsageSummary = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 0,
};

function addUsage(left: UsageSummary, right: UsageSummary): UsageSummary {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    cost: left.cost + right.cost,
    modelCalls: left.modelCalls + right.modelCalls,
  };
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function attachUsageAndAttempts(error: unknown, totalUsage: UsageSummary, attempts: number): Error {
  if (error instanceof MemoryRunnerCancelledError) {
    return new MemoryRunnerCancelledError(error.message, totalUsage, attempts, error.thinkingLevel);
  }
  if (error instanceof MemoryRunnerError) {
    const wrapped = new MemoryRunnerError(error.message, totalUsage, {
      stopReason: error.stopReason,
      providerErrorMessage: error.providerErrorMessage,
      attempts,
      thinkingLevel: error.thinkingLevel,
    });
    if ("cause" in error && (error as { cause?: unknown }).cause !== undefined) {
      (wrapped as { cause?: unknown }).cause = (error as { cause?: unknown }).cause;
    }
    return wrapped;
  }
  if (error instanceof Error && attempts <= 1 && totalUsage.modelCalls === 0) {
    return error;
  }
  const detail = error instanceof Error ? error.message : String(error);
  const wrapped = new MemoryRunnerError(`Memory model call failed: ${detail}`, totalUsage, {
    stopReason: "error",
    providerErrorMessage: detail,
    attempts,
  });
  (wrapped as { cause?: unknown }).cause = error;
  return wrapped;
}

/**
 * Single-turn model call for memory extraction.
 *
 * Flush and consolidation only transform text, so they run tool-less and stateless: no session
 * persistence, no compaction, and no ability to touch the workspace. Usage is reported separately
 * from delegated runs so memory cost stays attributable.
 */
export class MemoryRunner {
  constructor(readonly options: MemoryRunnerOptions) {}

  /**
   * @param timeoutMs Abort the call after this long. Memory work is always secondary to the main
   * session, so every caller bounds it rather than waiting indefinitely on a stalled request.
   */
  async complete(
    systemPrompt: string,
    userMessage: string,
    signal?: AbortSignal,
    timeoutMs?: number,
    completeOptions?: MemoryCompleteOptions,
  ): Promise<MemoryCompletion> {
    if (signal?.aborted) {
      throw new MemoryRunnerCancelledError("Memory model call was cancelled before it started", { ...EMPTY_USAGE }, 0);
    }

    const retry = completeOptions?.retry;
    const maxAttempts = retry ? Math.max(1, Math.floor(retry.maxAttempts)) : 1;
    const baseDelayMs = retry ? Math.max(0, Math.floor(retry.baseDelayMs)) : 0;
    const sleepFn = retry?.sleep ?? defaultAbortableSleep;
    const deadlineMs = timeoutMs !== undefined ? performance.now() + timeoutMs : undefined;
    const onUsage = completeOptions?.onUsage;
    let totalUsage: UsageSummary = { ...EMPTY_USAGE };

    if (timeoutMs !== undefined && timeoutMs <= 0) {
      throw new MemoryRunnerError(`Memory model call timed out after ${timeoutMs}ms`, totalUsage, {
        stopReason: "aborted",
        attempts: 0,
      });
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal?.aborted) {
        onUsage?.({ ...totalUsage }, attempt - 1);
        throw new MemoryRunnerCancelledError("Memory model call was cancelled", totalUsage, attempt - 1);
      }
      const remainingMs = deadlineMs !== undefined ? Math.ceil(deadlineMs - performance.now()) : undefined;
      if (remainingMs !== undefined && remainingMs <= 0) {
        onUsage?.({ ...totalUsage }, attempt - 1);
        throw new MemoryRunnerError(`Memory model call timed out after ${timeoutMs}ms`, totalUsage, {
          stopReason: "aborted",
          attempts: attempt - 1,
        });
      }

      try {
        const result = await this.#completeOnce(
          systemPrompt,
          userMessage,
          signal,
          deadlineMs,
          timeoutMs,
          onUsage
            ? (attemptUsage) => {
                onUsage(addUsage(totalUsage, attemptUsage), attempt);
              }
            : undefined,
          completeOptions?.thinkingLevel,
        );
        totalUsage = addUsage(totalUsage, result.usage);
        onUsage?.({ ...totalUsage }, attempt);
        return {
          text: result.text,
          usage: totalUsage,
          attempts: attempt,
          ...(result.thinkingLevel !== undefined ? { thinkingLevel: result.thinkingLevel } : {}),
        };
      } catch (error) {
        if (error instanceof MemoryRunnerError) {
          totalUsage = addUsage(totalUsage, error.usage);
        }
        const completedAttempts =
          error instanceof MemoryRunnerError && error.attempts === 0 ? attempt - 1 : attempt;
        onUsage?.({ ...totalUsage }, completedAttempts);

        if (error instanceof MemoryRunnerCancelledError || signal?.aborted) {
          throw attachUsageAndAttempts(
            error instanceof MemoryRunnerCancelledError
              ? error
              : new MemoryRunnerCancelledError("Memory model call was cancelled", totalUsage, completedAttempts),
            totalUsage,
            completedAttempts,
          );
        }
        const retryable = attempt < maxAttempts && classifyProviderError(error) === "transient";
        if (!retryable) {
          throw attachUsageAndAttempts(error, totalUsage, completedAttempts);
        }
        const delayMs = baseDelayMs * 2 ** (attempt - 1);
        if (deadlineMs !== undefined) {
          const remainingAfterFailure = deadlineMs - performance.now();
          if (remainingAfterFailure <= 0 || delayMs >= remainingAfterFailure) {
            throw attachUsageAndAttempts(error, totalUsage, completedAttempts);
          }
        }
        if (delayMs > 0) {
          try {
            await sleepFn(delayMs, signal);
          } catch {
            if (signal?.aborted) {
              throw new MemoryRunnerCancelledError("Memory model call was cancelled during retry backoff", totalUsage, attempt);
            }
            throw attachUsageAndAttempts(error, totalUsage, attempt);
          }
          if (signal?.aborted) {
            throw new MemoryRunnerCancelledError("Memory model call was cancelled during retry backoff", totalUsage, attempt);
          }
        }
      }
    }

    throw new MemoryRunnerError("Memory model call exhausted retry attempts", totalUsage, {
      stopReason: "error",
      attempts: maxAttempts,
    });
  }

  async #completeOnce(
    systemPrompt: string,
    userMessage: string,
    signal?: AbortSignal,
    deadlineMs?: number,
    requestedTimeoutMs?: number,
    onAttemptUsage?: (usage: UsageSummary) => void,
    thinkingLevelOverride?: ThinkingLevel,
  ): Promise<MemoryCompletion> {
    if (signal?.aborted) {
      throw new MemoryRunnerCancelledError("Memory model call was cancelled before it started", { ...EMPTY_USAGE }, 0);
    }
    const binding = (await this.options.resolveBinding?.()) ?? this.options.binding;
    if (!binding) throw new Error("Memory model is disabled");
    const model = this.options.modelRuntime.getModel(binding.provider, binding.modelId);
    if (!model) throw new Error(`Memory model ${binding.provider}/${binding.modelId} is unavailable`);
    if (typeof this.options.modelRuntime.checkAuth === "function") {
      const auth = await this.options.modelRuntime.checkAuth(binding.provider).catch(() => undefined);
      if (!auth) {
        const detail = `No API key found for ${binding.provider}`;
        throw new MemoryRunnerError(`Memory model call failed: ${detail}`, { ...EMPTY_USAGE }, {
          stopReason: "error",
          providerErrorMessage: detail,
          attempts: 1,
        });
      }
    }
    if (signal?.aborted) {
      throw new MemoryRunnerCancelledError("Memory model call was cancelled before it started", { ...EMPTY_USAGE }, 0);
    }
    if (deadlineMs !== undefined && deadlineMs - performance.now() <= 0) {
      throw new MemoryRunnerError(
        `Memory model call timed out after ${requestedTimeoutMs ?? 0}ms`,
        { ...EMPTY_USAGE },
        { stopReason: "aborted", attempts: 0 },
      );
    }

    // Decided per attempt against the model this attempt really uses, so a model switch or a
    // catalog refresh between attempts cannot leave a stale decision behind.
    const requestedThinkingLevel = clampThinkingLevelDown(
      model,
      thinkingLevelOverride ?? binding.thinkingLevel ?? DEFAULT_MEMORY_THINKING_LEVEL,
    );

    const { session } = await createAgentSession({
      cwd: this.options.cwd,
      agentDir: this.options.agentDir,
      modelRuntime: this.options.modelRuntime,
      model,
      thinkingLevel: requestedThinkingLevel,
      noTools: "all",
      resourceLoader: memoryResourceLoader(systemPrompt),
      sessionManager: SessionManager.inMemory(this.options.cwd),
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
    });
    const usedThinkingLevel = session.thinkingLevel as ThinkingLevel;

    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const liveUsage: UsageSummary = { ...EMPTY_USAGE };
    const unsubscribe = onAttemptUsage
      ? session.subscribe((event) => {
          if (event.type !== "message_end" || event.message.role !== "assistant") return;
          if ("usage" in event.message && event.message.usage) {
            liveUsage.inputTokens += event.message.usage.input ?? 0;
            liveUsage.outputTokens += event.message.usage.output ?? 0;
            liveUsage.cacheReadTokens += event.message.usage.cacheRead ?? 0;
            liveUsage.cacheWriteTokens += event.message.usage.cacheWrite ?? 0;
            liveUsage.cost += event.message.usage.cost?.total ?? 0;
            liveUsage.modelCalls += 1;
            onAttemptUsage({ ...liveUsage });
          }
        })
      : undefined;

    try {
      if (signal?.aborted) {
        throw new MemoryRunnerCancelledError(
          "Memory model call was cancelled before it started",
          { ...EMPTY_USAGE },
          0,
          usedThinkingLevel,
        );
      }
      const promptRemainingMs = deadlineMs !== undefined ? Math.ceil(deadlineMs - performance.now()) : undefined;
      if (promptRemainingMs !== undefined && promptRemainingMs <= 0) {
        throw new MemoryRunnerError(
          `Memory model call timed out after ${requestedTimeoutMs ?? 0}ms`,
          { ...EMPTY_USAGE },
          { stopReason: "aborted", attempts: 0, thinkingLevel: usedThinkingLevel },
        );
      }
      const abort = (): void => { void session.abort(); };
      signal?.addEventListener("abort", abort, { once: true });
      if (promptRemainingMs !== undefined) {
        timer = setTimeout(() => { timedOut = true; abort(); }, promptRemainingMs);
        timer.unref?.();
      }
      let promptError: unknown;
      try {
        await session.prompt(userMessage);
      } catch (error) {
        promptError = error;
      } finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      }

      const usage: UsageSummary = { ...EMPTY_USAGE };
      let text = "";
      let lastStopReason: string | undefined;
      let lastErrorMessage: string | undefined;
      let seenProviderError: string | undefined;
      for (const message of session.messages) {
        if (message.role !== "assistant") continue;
        if ("usage" in message && message.usage) {
          usage.inputTokens += message.usage.input ?? 0;
          usage.outputTokens += message.usage.output ?? 0;
          usage.cacheReadTokens += message.usage.cacheRead ?? 0;
          usage.cacheWriteTokens += message.usage.cacheWrite ?? 0;
          usage.cost += message.usage.cost?.total ?? 0;
          usage.modelCalls += 1;
        }
        if ("stopReason" in message && typeof message.stopReason === "string") {
          lastStopReason = message.stopReason;
        }
        if ("errorMessage" in message && typeof message.errorMessage === "string" && message.errorMessage.trim()) {
          lastErrorMessage = message.errorMessage.trim();
        }
        if ("stopReason" in message && message.stopReason === "error") {
          seenProviderError =
            "errorMessage" in message && typeof message.errorMessage === "string" && message.errorMessage.trim()
              ? message.errorMessage.trim()
              : "provider error";
        }
        for (const block of message.content) {
          if (typeof block === "object" && block && "type" in block && block.type === "text") {
            text += (block as { text?: string }).text ?? "";
          }
        }
      }
      onAttemptUsage?.({ ...usage });
      // An aborted turn can leave partial output that still parses as sectioned markdown; treating
      // it as a complete answer would persist a truncated fact.
      if (timedOut) {
        throw new MemoryRunnerError(
          `Memory model call timed out after ${requestedTimeoutMs ?? promptRemainingMs ?? 0}ms`,
          usage,
          { stopReason: "aborted", attempts: 1, thinkingLevel: usedThinkingLevel },
        );
      }
      if (signal?.aborted) {
        throw new MemoryRunnerCancelledError("Memory model call was cancelled", usage, 1, usedThinkingLevel);
      }
      if (promptError !== undefined) {
        if (promptError instanceof MemoryRunnerError) throw promptError;
        const detail = promptError instanceof Error ? promptError.message : String(promptError);
        const wrapped = new MemoryRunnerError(`Memory model call failed: ${detail}`, usage, {
          stopReason: lastStopReason ?? "error",
          providerErrorMessage: detail,
          attempts: 1,
          thinkingLevel: usedThinkingLevel,
        });
        (wrapped as { cause?: unknown }).cause = promptError;
        throw wrapped;
      }
      // Pi SDK surfaces provider errors (rate limits, quota, 5xx, auth) as an assistant message
      // with stopReason="error"|"aborted" and empty content rather than throwing from prompt().
      // Never return empty text on a provider failure: callers treat "" as "nothing worth storing".
      if (lastStopReason === "aborted") {
        throw new MemoryRunnerCancelledError(
          lastErrorMessage ? `Memory model call was aborted: ${lastErrorMessage}` : "Memory model call was aborted",
          usage,
          1,
          usedThinkingLevel,
        );
      }
      if (lastStopReason === "error" || (seenProviderError !== undefined && !text.trim())) {
        const detail = lastErrorMessage ?? seenProviderError ?? "no detail";
        throw new MemoryRunnerError(`Memory model call failed: ${detail}`, usage, {
          stopReason: "error",
          providerErrorMessage: detail,
          attempts: 1,
          thinkingLevel: usedThinkingLevel,
        });
      }
      // A response cut off at max_tokens (stopReason === "length") can yield partial JSON or
      // truncated markdown; fail explicitly so callers never advance watermarks over unparsed data.
      if (lastStopReason === "length") {
        throw new MemoryRunnerError("Memory model call was truncated (stopReason=length)", usage, {
          stopReason: "length",
          attempts: 1,
          thinkingLevel: usedThinkingLevel,
        });
      }
      return { text: text.trim(), usage, attempts: 1, thinkingLevel: usedThinkingLevel };
    } finally {
      unsubscribe?.();
      session.dispose();
    }
  }
}
