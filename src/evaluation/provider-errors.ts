import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../agent-runtime/model-bindings.js";
import { MemoryRunner } from "../memory/memory-runner.js";
import {
  classifyProviderError,
  extractErrorCodes,
  extractErrorStatus,
  isQuotaError,
  isTransientProviderError,
  type ProviderErrorKind,
} from "../memory/provider-errors.js";

export {
  classifyProviderError,
  extractErrorCodes,
  extractErrorStatus,
  isQuotaError,
  isTransientProviderError,
};

export type TrialErrorKind = ProviderErrorKind;

export type StressAbortReason = "quota" | "transient";

export interface StressAbortInfo {
  reason: StressAbortReason;
  trialId: string;
  errorMessage: string;
  notRunTrialIds: string[];
}

/**
 * Decide whether a finished trial failure should abort remaining trials in a stress run.
 *
 * Quota errors always abort immediately; transient provider errors abort once any trial-level
 * retry budget is exhausted. Ordinary `"other"` errors do not abort the run.
 */
export function resolveTrialAbortInfo(trial: {
  id: string;
  status: "completed" | "error";
  errorKind?: TrialErrorKind;
  errorMessage?: string;
}): StressAbortInfo | undefined {
  if (trial.status !== "error") return undefined;
  const kind: TrialErrorKind =
    trial.errorKind ?? (trial.errorMessage ? classifyProviderError(trial.errorMessage) : "other");
  if (kind === "quota" || isQuotaError(trial.errorMessage)) {
    return {
      reason: "quota",
      trialId: trial.id,
      errorMessage: trial.errorMessage ?? "provider usage limit reached",
      notRunTrialIds: [],
    };
  }
  if (kind === "transient" || isTransientProviderError(trial.errorMessage)) {
    return {
      reason: "transient",
      trialId: trial.id,
      errorMessage: trial.errorMessage ?? "transient provider error",
      notRunTrialIds: [],
    };
  }
  return undefined;
}

export interface PreflightBindingOptions {
  modelRuntime: ModelRuntime;
  binding: { provider: string; modelId: string; thinkingLevel?: string };
  cwd: string;
  timeoutMs?: number;
}

/**
 * Make one minimal stateless completion against `binding` before a live stress run starts so a
 * depleted usage/rate limit fails immediately without spawning workspaces or errored trials.
 */
export async function preflightProviderBinding(options: PreflightBindingOptions): Promise<void> {
  const runner = new MemoryRunner({
    modelRuntime: options.modelRuntime,
    binding: {
      provider: options.binding.provider,
      modelId: options.binding.modelId,
      thinkingLevel: (options.binding.thinkingLevel ?? "off") as ThinkingLevel,
    },
    cwd: options.cwd,
  });
  await runner.complete("Reply with OK.", "ok", undefined, options.timeoutMs ?? 30_000);
}

export interface PreflightRetryOptions extends PreflightBindingOptions {
  /** Max retries on transient errors after the initial preflight attempt. Default 3. */
  maxRetries?: number;
  /** Wait duration in milliseconds between transient retries. Default 300_000. */
  waitMs?: number;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Optional hook invoked before waiting to retry a transient preflight error. */
  onRetry?: (info: { attempt: number; maxAttempts: number; waitMs: number; errorMessage: string }) => void;
  /** Optional override for the underlying preflight call (for tests). */
  preflight?: (options: PreflightBindingOptions) => Promise<void>;
}

/**
 * Run `preflightProviderBinding`, retrying up to `maxRetries` times (default 3) with `waitMs`
 * backoff when the failure classifies as `"transient"`. Quota and other errors fail immediately.
 */
export async function preflightProviderBindingWithRetry(options: PreflightRetryOptions): Promise<void> {
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 3));
  const waitMs = Math.max(0, Math.floor(options.waitMs ?? 300_000));
  const sleepFn =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      }));
  const runPreflight = options.preflight ?? preflightProviderBinding;

  for (let attempt = 1; ; attempt += 1) {
    try {
      await runPreflight(options);
      return;
    } catch (error) {
      if (classifyProviderError(error) !== "transient" || attempt > maxRetries) {
        throw error;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      options.onRetry?.({
        attempt,
        maxAttempts: maxRetries + 1,
        waitMs,
        errorMessage,
      });
      if (waitMs > 0) {
        await sleepFn(waitMs);
      }
    }
  }
}
