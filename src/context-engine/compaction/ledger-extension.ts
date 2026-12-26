import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { contentText } from "@earendil-works/pi-ai";
import type { ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../../agent-runtime/model-bindings.js";
import { EMPTY_USAGE, type UsageSummary } from "../../agent-runtime/results.js";
import {
  createMemoryUsageSink,
  MemoryRunnerCancelledError,
  MemoryRunnerError,
  type MemoryUsageSink,
} from "../../memory/memory-runner.js";
import { classifyProviderError } from "../../memory/provider-errors.js";
import { isCurrentMemoryEpoch, MemoryConflictError, type MemoryStore } from "../../memory/memory-store.js";
import {
  computeSpanIdempotencyKey,
  DEFAULT_MAX_PENDING_ATTEMPTS,
  DEFAULT_MAX_UNKNOWN_PENDING_ATTEMPTS,
  DEFAULT_RECENT_OBSERVATIONS_MAX_ENTRIES,
  DEFAULT_RECENT_OBSERVATIONS_MAX_TOKENS,
  selectVisibleWorkspaceObservations,
  type CarryPolicy,
  type PendingExtractionEvent,
  type WorkspaceObservationStore,
} from "../../memory/observation-store.js";
import { redactSecrets } from "../../memory/redaction.js";
import { resolveToolPathLikePi } from "../../tool-policy/path-resolution.js";
import { isSensitiveRelativePath } from "../../tool-policy/sensitive-paths.js";
import { neutralizeStructuralTags } from "../structural-tags.js";
import {
  buildLedgerExtractionSystemPrompt,
  buildLedgerExtractionUserMessage,
  buildUserInstructionsExtractionUserMessage,
  canonicalizePathValue,
  collectModifiedPathsFromMessages,
  collectModifiedPathsFromSessionEntries,
  DEFAULT_LEDGER_MAX_ENTRIES,
  DEFAULT_LEDGER_MAX_TOKENS,
  emptyLedgerDropCounts,
  estimateLedgerTokens,
  extractModifiedPathsFromToolResult,
  formatSessionLedgerPrefix,
  inspectWorkspaceFile,
  inspectWorkspaceFileStat,
  LEDGER_ENTRY_TYPE,
  mergeLedgerDropCounts,
  ObservationLedger,
  parseLedgerDraftsWithTelemetry,
  parseUserInstructionDraftsWithTelemetry,
  renderLedger,
  renderLedgerWithinBudget,
  USER_INSTRUCTIONS_EXTRACTION_SYSTEM_PROMPT,
  type LedgerDeltaRecord,
  type LedgerEntry,
  type LedgerEntryDraft,
  type LedgerPrecisionTelemetry,
  type LedgerVersion,
  type WorkspaceFileStatResult,
} from "./ledger.js";
import type { CompactionMessage } from "./observation-condenser.js";
import {
  buildOutputIndex,
  createIncrementalOutputIndex,
  createRecallOutputTool,
  DEFAULT_MAX_INDEXED_OUTPUTS,
  DEFAULT_OUTPUT_INDEX_THRESHOLD_CHARS,
  grepFallthroughFromIndex,
  RECALL_OUTPUT_TOOL_NAME,
  type GrepFallthroughRecord,
  type RecallOutputRecord,
} from "./output-recall.js";
import {
  budgetUserTexts,
  DEFAULT_SPAN_MAX_CHARS,
  DEFAULT_USER_INSTRUCTIONS_MAX_CHARS,
  serializeCompactionSpan,
  type SerializedSpanTurn,
} from "./span-serializer.js";

export { computeSpanIdempotencyKey };

export const DEFAULT_LEDGER_TIMEOUT_MS = 60_000;
export const DEFAULT_LEDGER_SHUTDOWN_TIMEOUT_MS = 15_000;
export const DEFAULT_PENDING_DRAIN_BUDGET_MS = 10_000;
export const DEFAULT_INCREMENTAL_THRESHOLD_CHARS = 40_000;
/**
 * Divisor deriving the minimum viable per-file drain timeout floor from the extraction timeout:
 * `DEFAULT_LEDGER_TIMEOUT_MS (60_000) / 12 = 5_000 ms`. Remaining drain budget below this floor
 * leaves pending files untouched for the next start (Decision 3 / Review 4 Finding 4).
 */
export const PENDING_FILE_TIMEOUT_FLOOR_DIVISOR = 12;

export function computePendingFileTimeoutFloorMs(extractionTimeoutMs: number): number {
  return Math.max(1, Math.min(extractionTimeoutMs, Math.floor(extractionTimeoutMs / PENDING_FILE_TIMEOUT_FLOOR_DIVISOR)));
}

export type LedgerExtractionTrigger = "compaction" | "idle" | "shutdown" | "pending";

export type ExtractionAwaitStep =
  | "after_max_sequence"
  | "after_load_external"
  | "after_model_call"
  | "after_commit"
  | "after_append_entry"
  | "before_refresh_anchors";

export type LedgerCompletionPurpose = "ledger_extraction" | "user_instructions";

export type LedgerCompletionDriver = (
  systemPrompt: string,
  userMessage: string,
  signal?: AbortSignal,
  timeoutMs?: number,
  options?: {
    onUsage?: (usage: UsageSummary, attempts: number) => void;
    purpose?: LedgerCompletionPurpose;
  },
) => Promise<{ text: string; usage: UsageSummary; attempts?: number; thinkingLevel?: ThinkingLevel }>;

export interface LedgerExtractionRecord {
  compactionIndex: number;
  reason: "manual" | "threshold" | "overflow" | "idle" | "shutdown" | "pending";
  trigger?: LedgerExtractionTrigger;
  thinkingLevel?: ThinkingLevel;
  usage: UsageSummary;
  entriesAdded: number;
  entriesSuperseded: number;
  entriesEvicted: number;
  activeCount: number;
  renderedTokenEstimate: number;
  renderedLedger: string;
  durationMs: number;
  condenserChunksDetected: boolean;
  precision: LedgerPrecisionTelemetry;
  indexedOutputsCompacted?: number;
  indexedOutputsRendered?: number;
  addedEntries?: LedgerEntry[];
  evictedIds?: string[];
  supersededExternalIds?: string[];
  watermarkEntryId?: string | null;
  extractionRetries?: number;
  spansCarriedOver?: number;
  spansRecoveredViaCarryOver?: number;
  spansLost?: number;
  error?: string;
}

export interface LedgerDisabledEvent {
  reason: string;
  contextWindow?: number;
}

export interface LedgerExtensionOptions {
  version?: LedgerVersion;
  complete: LedgerCompletionDriver;
  projectRoot?: string;
  /** Optional dynamic resolver for the serialized span character budget (follows current memory model across `/model`). */
  resolveMaxSpanChars?: () => number | undefined;
  maxUserChars?: number;
  maxTokens?: number;
  /** Pause ledger work and recall without reporting a context-window failure. */
  isEnabled?: () => boolean;
  resolveMaxTokens?: (contextWindow: number | undefined) => number;
  maxEntries?: number;
  recentObservationsMaxTokens?: number;
  recentObservationsMaxEntries?: number;
  carryPolicy?: CarryPolicy;
  recentObservationsRecentSessions?: number;
  recentObservationsMaxAgeDays?: number;
  outputIndexThresholdChars?: number;
  maxIndexedOutputs?: number;
  timeoutMs?: number;
  shutdownTimeoutMs?: number;
  pendingDrainTimeoutMs?: number;
  maxPendingAttempts?: number;
  maxUnknownPendingAttempts?: number;
  includeUserInstructions?: boolean;
  incremental?: boolean;
  incrementalThresholdChars?: number;
  sessionId?: string;
  memoryStore?: MemoryStore;
  observationStore?: WorkspaceObservationStore;
  track?: <T>(promise: Promise<T>) => Promise<T>;
  signal?: AbortSignal;
  onExtraction?: (record: LedgerExtractionRecord) => void;
  onRecallOutput?: (record: RecallOutputRecord) => void;
  onGrepFallthrough?: (record: GrepFallthroughRecord) => void;
  onPendingEvent?: (event: PendingExtractionEvent) => void;
  onDisabled?: (event: LedgerDisabledEvent) => void;
  /** Allows runtime startup drain to mark store hydration dirty after draining pending files. */
  registerInvalidateHydration?: (invalidate: () => void) => void;
  /** Allows runtime to sync budget and tool activation once the session model is resolved. */
  registerSyncBudget?: (sync: (contextWindow?: number) => void) => void;
  /** Optional test hook invoked at each await boundary in extraction work (for forget/crash sweeps). */
  onBeforeExtractionStep?: (step: ExtractionAwaitStep) => Promise<void> | void;
}

export interface DrainPendingExtractionsOptions {
  complete: LedgerCompletionDriver;
  memoryStore: MemoryStore;
  observationStore: WorkspaceObservationStore;
  projectRoot?: string;
  version?: LedgerVersion;
  includeUserInstructions?: boolean;
  maxTokens?: number;
  maxEntries?: number;
  maxUserChars?: number;
  recentObservationsMaxTokens?: number;
  recentObservationsMaxEntries?: number;
  carryPolicy?: CarryPolicy;
  recentObservationsRecentSessions?: number;
  recentObservationsMaxAgeDays?: number;
  budgetMs?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  maxUnknownAttempts?: number;
  sessionIdFilter?: string;
  signal?: AbortSignal;
  onPendingEvent?: (event: PendingExtractionEvent) => void;
  onExtraction?: (record: LedgerExtractionRecord) => void;
  /** Optional test hook invoked at each await boundary inside pending drain. */
  onBeforeDrainStep?: (step: ExtractionAwaitStep) => Promise<void> | void;
}

const sanitizeErrorMessage = (error: unknown): string =>
  redactSecrets(error instanceof Error ? error.message : String(error)).content;

const emptyPrecision = (): LedgerPrecisionTelemetry => ({
  draftsReceived: 0,
  dropped: emptyLedgerDropCounts(),
  added: 0,
  addedByKind: {},
});

function addUsage(l: UsageSummary, r: UsageSummary): UsageSummary {
  return {
    inputTokens: l.inputTokens + r.inputTokens,
    outputTokens: l.outputTokens + r.outputTokens,
    cacheReadTokens: l.cacheReadTokens + r.cacheReadTokens,
    cacheWriteTokens: l.cacheWriteTokens + r.cacheWriteTokens,
    cost: l.cost + r.cost,
    modelCalls: l.modelCalls + r.modelCalls,
  };
}

function extractUsageFromError(error: unknown): UsageSummary {
  const usage = error && typeof error === "object" && "usage" in error
    ? (error as { usage?: Partial<UsageSummary> }).usage
    : undefined;
  if (!usage || typeof usage !== "object") return { ...EMPTY_USAGE };
  return {
    inputTokens: typeof usage.inputTokens === "number" ? usage.inputTokens : 0,
    outputTokens: typeof usage.outputTokens === "number" ? usage.outputTokens : 0,
    cacheReadTokens: typeof usage.cacheReadTokens === "number" ? usage.cacheReadTokens : 0,
    cacheWriteTokens: typeof usage.cacheWriteTokens === "number" ? usage.cacheWriteTokens : 0,
    cost: typeof usage.cost === "number" ? usage.cost : 0,
    modelCalls: typeof usage.modelCalls === "number" ? usage.modelCalls : 0,
  };
}

function extractRetriesFromError(error: unknown): number {
  if (!error || typeof error !== "object" || !("attempts" in error)) return 0;
  const attempts = (error as { attempts?: unknown }).attempts;
  return typeof attempts === "number" && Number.isFinite(attempts) && attempts > 1 ? Math.floor(attempts) - 1 : 0;
}

function retriesFromAttempts(attempts: number | undefined): number {
  return typeof attempts === "number" && Number.isFinite(attempts) && attempts > 1 ? Math.floor(attempts) - 1 : 0;
}

function extractThinkingLevelFromError(error: unknown): ThinkingLevel | undefined {
  if (!error || typeof error !== "object" || !("thinkingLevel" in error)) return undefined;
  const level = (error as { thinkingLevel?: unknown }).thinkingLevel;
  return typeof level === "string" && level.length > 0 ? (level as ThinkingLevel) : undefined;
}

function mergeSignals(...signals: Array<AbortSignal | undefined>): { signal: AbortSignal | undefined; dispose: () => void } {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length <= 1) return { signal: present[0], dispose: () => {} };
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (present.some((s) => s.aborted)) {
    controller.abort();
    return { signal: controller.signal, dispose: () => {} };
  }
  for (const s of present) s.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => { for (const s of present) s.removeEventListener("abort", onAbort); },
  };
}

async function waitForPromiseOrAbort(promise: Promise<void>, signal?: AbortSignal): Promise<boolean> {
  if (!signal) { await promise; return false; }
  if (signal.aborted) return true;
  let onAbort: (() => void) | undefined;
  try {
    const outcome = await Promise.race([
      promise.then(() => "done" as const),
      new Promise<"aborted">((resolve) => {
        onAbort = () => resolve("aborted");
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    return outcome === "aborted";
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

class LedgerTimeoutError extends Error {
  constructor(
    message: string,
    readonly usage: UsageSummary = { ...EMPTY_USAGE },
    readonly attempts?: number,
    readonly thinkingLevel?: ThinkingLevel,
  ) {
    super(message);
    this.name = "LedgerTimeoutError";
  }
}

class LedgerAbortedError extends Error {
  constructor(
    message: string,
    readonly usage: UsageSummary = { ...EMPTY_USAGE },
    readonly attempts?: number,
  ) {
    super(message);
    this.name = "LedgerAbortedError";
  }
}

class PendingParserRejectedError extends Error {
  constructor(message: string, readonly usage: UsageSummary) {
    super(message);
    this.name = "PendingParserRejectedError";
  }
}

const TRANSIENT_PROVIDER_ERROR_RE =
  /\b(?:401|403|408|429|5\d\d)\b|rate[\s_-]*limit|quota|too many requests|service unavailable|bad gateway|gateway timeout|timed?\s*out|aborted|cancel(?:led|ed)|econnreset|econnrefused|etimedout|enotfound|ehostunreach|fetch failed|network|socket|overloaded/i;

const FILE_PAYLOAD_REJECTION_RE =
  /\b(?:400|413|422)\b|invalid_request_error|context_length_exceeded|maximum context length|token limit exceeded|prompt is too long|content_filter|content_policy|safety_block/i;

const LEDGER_INJECTED_SYMBOL = Symbol.for("context-agent.compactionSummaryLedgerInjected");
const LEDGER_BLOCK_TAG_SET: ReadonlySet<string> = new Set(["session-observation-ledger", "summary"]);

type PendingErrorClass = "file_attributable" | "transient" | "unknown";

/**
 * Three-way error classifier for pending-extraction draining (Review 4 Finding 4 + Review 5 Finding 13):
 * - `"file_attributable"`: parser rejection or explicit payload/content rejection (400/413/422/etc.)
 *   -> increments `attempts` toward `maxAttempts` (default 3).
 * - `"transient"`: timeouts, aborts, provider outages/401/403/408/429/5xx, quota, network errors
 *   -> NEVER increments attempts and NEVER quarantines.
 * - `"unknown"`: unrecognized non-transient provider errors -> increments separate `unknownAttempts`
 *   counter (deprioritized behind fresh files and quarantined after `maxUnknownAttempts`, default 5)
 *   so persistent vendor-specific errors cannot retry at the head of the queue forever.
 */
function classifyPendingError(error: unknown): PendingErrorClass {
  if (error instanceof PendingParserRejectedError) return "file_attributable";
  if (
    error instanceof LedgerTimeoutError ||
    error instanceof LedgerAbortedError ||
    error instanceof MemoryRunnerCancelledError
  ) {
    return "transient";
  }
  if (error instanceof Error && error.name === "AbortError") return "transient";
  const text =
    error instanceof MemoryRunnerError
      ? `${error.message} ${error.providerErrorMessage ?? ""}`
      : error instanceof Error
        ? error.message
        : String(error);
  if (TRANSIENT_PROVIDER_ERROR_RE.test(text)) return "transient";
  if (FILE_PAYLOAD_REJECTION_RE.test(text)) return "file_attributable";
  return "unknown";
}

/**
 * Invoke the completion driver with `timeoutMs` as the runner's primary timeout authority and a
 * caller-owned `MemoryUsageSink` so giving up early (abort or non-cooperative driver fallback)
 * always reports whatever tokens and attempts have already been spent.
 */
async function runDriverWithAbortAndTimeout(
  complete: LedgerCompletionDriver,
  systemPrompt: string,
  userMessage: string,
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
  sink: MemoryUsageSink = createMemoryUsageSink(),
  purpose?: LedgerCompletionPurpose,
): Promise<{ text: string; usage: UsageSummary; attempts?: number; thinkingLevel?: ThinkingLevel }> {
  if (parentSignal?.aborted) {
    throw new LedgerAbortedError(
      "Ledger extraction aborted before starting",
      sink.resolveUsage(),
      sink.resolveAttempts(),
    );
  }
  if (timeoutMs <= 0) {
    throw new LedgerTimeoutError(
      `Ledger extraction timed out after ${timeoutMs}ms`,
      sink.resolveUsage(),
      sink.resolveAttempts(),
    );
  }

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let settleTimer: NodeJS.Timeout | undefined;
  let onParentAbort: (() => void) | undefined;
  let didTimeout = false;
  try {
    const work = Promise.resolve()
      .then(() =>
        complete(systemPrompt, userMessage, controller.signal, timeoutMs, {
          onUsage: sink.onUsage,
          ...(purpose ? { purpose } : {}),
        }),
      )
      .catch((error: unknown) => {
        if (didTimeout && !parentSignal?.aborted && error instanceof MemoryRunnerCancelledError) {
          throw new LedgerTimeoutError(
            `Ledger extraction timed out after ${timeoutMs}ms`,
            sink.resolveUsage(error),
            sink.resolveAttempts(error),
            extractThinkingLevelFromError(error),
          );
        }
        throw error;
      });
    void work.catch(() => undefined);
    const racers: Array<
      Promise<{ text: string; usage: UsageSummary; attempts?: number; thinkingLevel?: ThinkingLevel }>
    > = [
      work,
      new Promise<never>((_resolve, reject) => {
        // `MemoryRunner` is the primary timeout authority for `timeoutMs`. This safety fallback
        // aborts `controller` at `timeoutMs` and allows a brief unwind tick for cooperative drivers
        // before rejecting a non-cooperative driver, preserving all usage from `sink`.
        timer = setTimeout(() => {
          didTimeout = true;
          controller.abort();
          const unwindMs = Math.min(20, Math.max(5, Math.floor(timeoutMs * 0.1)));
          settleTimer = setTimeout(() => {
            reject(
              new LedgerTimeoutError(
                `Ledger extraction timed out after ${timeoutMs}ms`,
                sink.resolveUsage(),
                sink.resolveAttempts(),
              ),
            );
          }, unwindMs);
          settleTimer.unref?.();
        }, timeoutMs);
        timer.unref?.();
      }),
    ];
    if (parentSignal) {
      racers.push(new Promise<never>((_resolve, reject) => {
        onParentAbort = () => {
          controller.abort();
          reject(
            new LedgerAbortedError(
              "Ledger extraction aborted",
              sink.resolveUsage(),
              sink.resolveAttempts(),
            ),
          );
        };
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }));
    }
    const result = await Promise.race(racers);
    sink.onUsage(result.usage, result.attempts ?? 1);
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    if (settleTimer) clearTimeout(settleTimer);
    if (parentSignal && onParentAbort) parentSignal.removeEventListener("abort", onParentAbort);
  }
}

interface ExtractionCallsResult {
  drafts: LedgerEntryDraft[];
  draftsReceived: number;
  dropped: ReturnType<typeof emptyLedgerDropCounts>;
  outputDescriptions: Record<string, string>;
  usage: UsageSummary;
  envParseValid: boolean;
  extractionRetries: number;
  thinkingLevel?: ThinkingLevel;
}

/**
 * Run environment extraction and — ONLY when `includeUserInstructions && userTexts.length > 0` —
 * a separate user-messages-only call whose drafts are stamped `source: "user"` by construction (Invariant 6).
 *
 * Isolates user-instructions call failures so a failing/oversized user-instructions call NEVER
 * aborts or discards the environment extraction (Finding 14).
 */
async function runExtractionCalls(params: {
  complete: LedgerCompletionDriver;
  version: LedgerVersion;
  includeUserInstructions: boolean;
  promptActive: readonly LedgerEntry[];
  carriedSessionAges?: ReadonlyMap<string, number>;
  redactedSpan: string;
  redactedTurns?: readonly SerializedSpanTurn[];
  userTexts: readonly string[];
  maxUserChars?: number;
  allowedOutputIds?: ReadonlySet<string>;
  signal?: AbortSignal;
  timeoutMs: number;
  usageSink?: MemoryUsageSink;
}): Promise<ExtractionCallsResult> {
  const envSystemPrompt = buildLedgerExtractionSystemPrompt({ version: params.version });
  const envUserMessage = buildLedgerExtractionUserMessage(
    params.promptActive,
    params.redactedTurns ? { turns: params.redactedTurns } : params.redactedSpan,
    params.carriedSessionAges?.size ? { carriedSessionAges: params.carriedSessionAges } : {},
  );

  if (!params.includeUserInstructions || params.userTexts.length === 0) {
    const envSink = params.usageSink ?? createMemoryUsageSink();
    const envCompletion = await runDriverWithAbortAndTimeout(
      params.complete,
      envSystemPrompt,
      envUserMessage,
      params.signal,
      params.timeoutMs,
      envSink,
      "ledger_extraction",
    );
    const parsed = parseLedgerDraftsWithTelemetry(envCompletion.text, {
      version: params.version,
      ...(params.allowedOutputIds ? { allowedOutputIds: params.allowedOutputIds } : {}),
    });
    return {
      ...parsed,
      usage: envCompletion.usage,
      envParseValid: parsed.parseValid,
      extractionRetries: retriesFromAttempts(envCompletion.attempts),
      ...(envCompletion.thinkingLevel ? { thinkingLevel: envCompletion.thinkingLevel } : {}),
    };
  }

  // Only abort the user-instructions call if the environment extraction fails; NEVER abort env
  // extraction if the user-instructions call fails (Finding 14).
  const userCancelOnEnvFail = new AbortController();
  const userSignal = mergeSignals(params.signal, userCancelOnEnvFail.signal);
  const envSink = createMemoryUsageSink();
  const userSink = createMemoryUsageSink();
  const syncOuterSink = (): void => {
    params.usageSink?.onUsage(
      addUsage(envSink.usage, userSink.usage),
      Math.max(envSink.attempts, userSink.attempts),
    );
  };
  const wrappedEnvSink: MemoryUsageSink = {
    get usage() { return envSink.usage; },
    get attempts() { return envSink.attempts; },
    onUsage: (u, a) => { envSink.onUsage(u, a); syncOuterSink(); },
    resolveUsage: (e) => envSink.resolveUsage(e),
    resolveAttempts: (e) => envSink.resolveAttempts(e),
  };
  const wrappedUserSink: MemoryUsageSink = {
    get usage() { return userSink.usage; },
    get attempts() { return userSink.attempts; },
    onUsage: (u, a) => { userSink.onUsage(u, a); syncOuterSink(); },
    resolveUsage: (e) => userSink.resolveUsage(e),
    resolveAttempts: (e) => userSink.resolveAttempts(e),
  };
  try {
    const userMessage = buildUserInstructionsExtractionUserMessage(params.userTexts, {
      maxChars: params.maxUserChars ?? DEFAULT_USER_INSTRUCTIONS_MAX_CHARS,
    });
    const [envOutcome, userOutcome] = await Promise.allSettled([
      runDriverWithAbortAndTimeout(
        params.complete,
        envSystemPrompt,
        envUserMessage,
        params.signal,
        params.timeoutMs,
        wrappedEnvSink,
        "ledger_extraction",
      ).catch((err) => {
        userCancelOnEnvFail.abort();
        throw err;
      }),
      runDriverWithAbortAndTimeout(
        params.complete,
        USER_INSTRUCTIONS_EXTRACTION_SYSTEM_PROMPT,
        userMessage,
        userSignal.signal,
        params.timeoutMs,
        wrappedUserSink,
        "user_instructions",
      ),
    ]);

    if (envOutcome.status === "rejected") {
      const envUsage = envSink.resolveUsage(envOutcome.reason);
      const userUsage =
        userOutcome.status === "fulfilled" ? userOutcome.value.usage : userSink.resolveUsage(userOutcome.reason);
      const envAttempts = envSink.resolveAttempts(envOutcome.reason);
      params.usageSink?.onUsage(addUsage(envUsage, userUsage), envAttempts);
      throw envOutcome.reason;
    }

    const envCompletion = envOutcome.value;
    const envParsed = parseLedgerDraftsWithTelemetry(envCompletion.text, {
      version: params.version,
      ...(params.allowedOutputIds ? { allowedOutputIds: params.allowedOutputIds } : {}),
    });

    if (userOutcome.status === "rejected") {
      // Preserve environment extraction while accounting for any partial usage on the failed user call.
      const totalUsage = addUsage(envCompletion.usage, userSink.resolveUsage(userOutcome.reason));
      params.usageSink?.onUsage(
        totalUsage,
        Math.max(envCompletion.attempts ?? 1, userSink.resolveAttempts(userOutcome.reason)),
      );
      return {
        ...envParsed,
        usage: totalUsage,
        envParseValid: envParsed.parseValid,
        extractionRetries:
          retriesFromAttempts(envCompletion.attempts) +
          retriesFromAttempts(userSink.resolveAttempts(userOutcome.reason)),
        ...(envCompletion.thinkingLevel ? { thinkingLevel: envCompletion.thinkingLevel } : {}),
      };
    }

    const userCompletion = userOutcome.value;
    const userParsed = parseUserInstructionDraftsWithTelemetry(userCompletion.text);
    const totalUsage = addUsage(envCompletion.usage, userCompletion.usage);
    params.usageSink?.onUsage(totalUsage, Math.max(envCompletion.attempts ?? 1, userCompletion.attempts ?? 1));
    return {
      drafts: [...envParsed.drafts, ...userParsed.drafts],
      draftsReceived: envParsed.draftsReceived + userParsed.draftsReceived,
      dropped: mergeLedgerDropCounts(envParsed.dropped, userParsed.dropped),
      outputDescriptions: envParsed.outputDescriptions,
      usage: totalUsage,
      envParseValid: envParsed.parseValid,
      extractionRetries:
        retriesFromAttempts(envCompletion.attempts) + retriesFromAttempts(userCompletion.attempts),
      ...(envCompletion.thinkingLevel ? { thinkingLevel: envCompletion.thinkingLevel } : {}),
    };
  } finally {
    userSignal.dispose();
  }
}

async function loadExternalEntries(params: {
  observationStore: WorkspaceObservationStore;
  sessionId?: string;
  projectRoot?: string;
  currentEpoch?: number;
  hiddenIds?: ReadonlySet<string>;
  maxTokens: number;
  maxEntries: number;
  carryPolicy?: CarryPolicy;
  recentSessionsLimit?: number;
  recentMaxAgeDays?: number;
}): Promise<{ entries: LedgerEntry[]; carriedSessionAges: Map<string, number> }> {
  const allCarried = await params.observationStore.listActiveObservations({
    excludeSessionId: params.sessionId,
    excludeConsolidated: true,
    currentEpoch: params.currentEpoch,
    carryPolicy: params.carryPolicy,
    ...(params.recentSessionsLimit !== undefined ? { recentSessionsLimit: params.recentSessionsLimit } : {}),
    ...(params.recentMaxAgeDays !== undefined ? { maxAgeDays: params.recentMaxAgeDays } : {}),
  });
  const filtered = params.hiddenIds?.size
    ? allCarried.filter((item) => !params.hiddenIds!.has(item.entry.id))
    : allCarried;
  const visible = selectVisibleWorkspaceObservations(filtered, {
    workspaceRoot: params.projectRoot,
    maxTokens: params.maxTokens,
    maxEntries: params.maxEntries,
    carryPolicy: params.carryPolicy,
  });
  const carriedSessionAges = new Map<string, number>();
  for (const item of visible) {
    if (item.entry.durability === "session") {
      carriedSessionAges.set(item.entry.id, item.sessionsAgo ?? 1);
    }
  }
  return {
    entries: visible.map((item) => item.entry),
    carriedSessionAges,
  };
}

/**
 * SINGLE shared commit builder used by BOTH live extraction and pending-file draining
 * (Design change 2 — Fidelity / Finding 10). There is no second code path that builds a commit.
 */
async function buildAndCommitLedgerExtraction(params: {
  stagedLedger: ObservationLedger;
  extracted: ExtractionCallsResult;
  externalEntries: readonly LedgerEntry[];
  sourceEpoch: number;
  maxTokens: number;
  version: LedgerVersion;
  modifiedPaths?: ReadonlySet<string>;
  preventCarriedSessionRefresh?: boolean;
  sessionId?: string;
  memoryEpoch?: number;
  idempotencyKey?: string;
  firstEntryId: string | null;
  lastEntryId: string | null;
  watermarkEntryId: string | null;
  watermarkIndex?: number;
  recordWatermark: boolean;
  observationStore?: WorkspaceObservationStore;
}): Promise<{
  applied: ReturnType<ObservationLedger["applyDrafts"]>;
  duplicate: boolean;
}> {
  const applied = params.stagedLedger.applyDrafts(params.extracted.drafts, {
    sourceEpoch: params.sourceEpoch,
    ...(params.memoryEpoch !== undefined ? { memoryEpoch: params.memoryEpoch } : {}),
    maxTokens: params.maxTokens,
    ...(params.version === 2 && params.modifiedPaths ? { modifiedPaths: params.modifiedPaths } : {}),
    ...(params.version === 2 && Object.keys(params.extracted.outputDescriptions).length > 0
      ? { outputDescriptions: params.extracted.outputDescriptions }
      : {}),
    ...(params.externalEntries.length > 0 ? { externalActiveEntries: params.externalEntries } : {}),
    ...(params.watermarkEntryId !== null ? { watermarkEntryId: params.watermarkEntryId } : {}),
    ...(params.preventCarriedSessionRefresh ? { preventCarriedSessionRefresh: true } : {}),
  });

  let duplicate = false;
  if (params.observationStore && params.sessionId && params.memoryEpoch !== undefined && params.idempotencyKey) {
    const { delta } = applied;
    const projectNote =
      params.stagedLedger.nonSupersededEntries().length > 0 ||
      delta.added.length > 0 ||
      delta.supersededIds.length > 0 ||
      applied.workspaceTombstones.length > 0;
    const commitRes = await params.observationStore.commitExtraction({
      sessionId: params.sessionId,
      memoryEpoch: params.memoryEpoch,
      idempotencyKey: params.idempotencyKey,
      added: delta.added,
      tombstones: applied.workspaceTombstones,
      supersededIds: delta.supersededIds,
      hiddenWorkspaceIds: delta.hiddenWorkspaceIds,
      outputDescriptions: delta.outputDescriptions,
      sourceEpoch: params.sourceEpoch,
      ledgerVersion: params.version,
      firstEntryId: params.firstEntryId,
      lastEntryId: params.lastEntryId,
      watermarkEntryId: params.recordWatermark && params.watermarkEntryId ? params.watermarkEntryId : undefined,
      watermarkIndex: params.recordWatermark ? params.watermarkIndex : undefined,
      projectNote,
    });
    duplicate = commitRes.duplicate;
  }

  return { applied, duplicate };
}

function buildOutputIdsMap(
  branch: readonly SessionEntry[],
  thresholdChars: number,
  firstKeptEntryId?: string,
): { outputIndex: ReturnType<typeof buildOutputIndex>; outputIdsByToolCallId: Map<string, string> } {
  const outputIndex = buildOutputIndex(branch, { thresholdChars, firstKeptEntryId });
  const outputIdsByToolCallId = new Map<string, string>();
  for (const [toolCallId, indexed] of outputIndex.byToolCallId) {
    outputIdsByToolCallId.set(toolCallId, indexed.id);
  }
  return { outputIndex, outputIdsByToolCallId };
}

export function sliceBranchMessagesAfterWatermark(
  branchEntries: readonly SessionEntry[],
  watermarkEntryId: string | null,
  stopBeforeEntryId?: string,
  minStartIdx = 0,
): { messages: CompactionMessage[]; entryIds: string[]; firstEntryId: string | null; lastEntryId: string | null; lastEntryIndex?: number } {
  let startIdx = Math.max(0, minStartIdx);
  if (watermarkEntryId !== null) {
    const wmIdx = branchEntries.findIndex((entry) => entry.id === watermarkEntryId);
    if (wmIdx >= 0) startIdx = Math.max(startIdx, wmIdx + 1);
  }
  let endIdx = branchEntries.length;
  if (stopBeforeEntryId !== undefined) {
    const stopIdx = branchEntries.findIndex((entry) => entry.id === stopBeforeEntryId);
    if (stopIdx >= 0) endIdx = stopIdx;
  }
  if (startIdx >= endIdx) return { messages: [], entryIds: [], firstEntryId: null, lastEntryId: null };

  const messages: CompactionMessage[] = [];
  const entryIds: string[] = [];
  let firstEntryId: string | null = null;
  let lastEntryId: string | null = null;
  let lastEntryIndex: number | undefined;
  for (let i = startIdx; i < endIdx; i += 1) {
    const entry = branchEntries[i]!;
    if (entry.type !== "message") continue;
    messages.push(entry.message as CompactionMessage);
    entryIds.push(entry.id);
    if (firstEntryId === null) firstEntryId = entry.id;
    lastEntryId = entry.id;
    lastEntryIndex = i;
  }
  return { messages, entryIds, firstEntryId, lastEntryId, ...(lastEntryIndex !== undefined ? { lastEntryIndex } : {}) };
}

/**
 * Synchronously drain pending tail-extraction files at session start under a permanent
 * non-blocking cross-process lock within `budgetMs` (Design change 2 / Invariant 3).
 *
 * Uses the exact same `buildAndCommitLedgerExtraction` commit function as the live path,
 * shares remaining wall-clock budget fairly across pending files to avoid within-start starvation,
 * orders fresh files before previously-failed files across starts, and quarantines files that
 * exhaust `maxAttempts` with a visible event (never silently deleting them).
 */
export async function drainPendingExtractions(
  options: DrainPendingExtractionsOptions,
): Promise<{
  processed: number;
  failed: number;
  discarded: number;
  quarantined?: number;
  skippedBecauseLocked?: boolean;
}> {
  if (options.signal?.aborted || !(await options.observationStore.hasPendingFiles(options.sessionIdFilter))) {
    return { processed: 0, failed: 0, discarded: 0 };
  }

  const lockOutcome = await options.observationStore.tryWithPendingDrainLock(async () => {
    const version: LedgerVersion = options.version ?? 2;
    const includeUserInstructions = options.includeUserInstructions ?? true;
    const maxTokens = options.maxTokens ?? DEFAULT_LEDGER_MAX_TOKENS;
    const maxEntries = options.maxEntries ?? DEFAULT_LEDGER_MAX_ENTRIES;
    const recentMaxTokens = options.recentObservationsMaxTokens ?? DEFAULT_RECENT_OBSERVATIONS_MAX_TOKENS;
    const recentMaxEntries = options.recentObservationsMaxEntries ?? DEFAULT_RECENT_OBSERVATIONS_MAX_ENTRIES;
    const budgetMs = options.budgetMs ?? DEFAULT_PENDING_DRAIN_BUDGET_MS;
    const perCallCapMs = options.timeoutMs ?? DEFAULT_LEDGER_TIMEOUT_MS;
    const minFileSliceMs = computePendingFileTimeoutFloorMs(perCallCapMs);
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_PENDING_ATTEMPTS;
    const maxUnknownAttempts = options.maxUnknownAttempts ?? DEFAULT_MAX_UNKNOWN_PENDING_ATTEMPTS;

    let processed = 0;
    let failed = 0;
    let discarded = 0;
    let quarantined = 0;

    if (!options.sessionIdFilter) {
      for (const corrupt of await options.observationStore.quarantineUnparseablePendingFiles()) {
        quarantined += 1;
        options.onPendingEvent?.({
          action: "quarantined",
          pendingId: corrupt.id,
          sessionId: "unknown",
          quarantinePath: corrupt.quarantinePath,
          reason: "unparseable pending file",
          error: corrupt.error,
        });
      }
    }

    const currentEpoch = await options.memoryStore.readEpoch("workspace");
    for (const item of await options.observationStore.discardStalePendingExtractions(currentEpoch)) {
      discarded += 1;
      options.onPendingEvent?.({
        action: "discarded",
        pendingId: item.id,
        sessionId: item.sessionId,
        reason: `epoch mismatch (${item.recordEpoch} !== ${currentEpoch})`,
      });
    }

    const pendingItems = await options.observationStore.listPendingExtractions({
      currentEpoch,
      sessionId: options.sessionIdFilter,
    });

    // Compute the drain wall-clock deadline using a monotonic clock AFTER initial queue discovery
    // so wall-clock adjustments (NTP/VM timesync) or pre-loop filesystem scans cannot starve pending files.
    const deadlineMs = performance.now() + budgetMs;

    for (let idx = 0; idx < pendingItems.length; idx += 1) {
      const { file, record } = pendingItems[idx]!;
      const remainingBudgetMs = deadlineMs - performance.now();
      if (options.signal?.aborted || remainingBudgetMs <= 0) break;
      // Always attempt at least the first pending file (`idx === 0`) when the overall drain
      // budget is smaller than `minFileSliceMs` (Review 5 Finding 13), while still leaving
      // subsequent files untouched when remaining budget drops below the per-file floor.
      if (idx > 0 && remainingBudgetMs < minFileSliceMs) break;

      const remainingFiles = pendingItems.length - idx;
      const fairShareMs = Math.floor(remainingBudgetMs / remainingFiles);
      const effectiveFloorMs = idx === 0 ? Math.min(minFileSliceMs, remainingBudgetMs) : minFileSliceMs;
      // When sharing budget across multiple pending files above the floor, reserve the driver's
      // fallback unwind tick so a non-cooperative hanging file cannot eat into the next file's floor.
      const unwindReserveMs =
        remainingFiles > 1 && fairShareMs > effectiveFloorMs
          ? Math.min(20, Math.max(5, Math.floor(fairShareMs * 0.1)))
          : 0;
      const reservedShareMs = Math.max(effectiveFloorMs, fairShareMs - unwindReserveMs);
      const fileSliceMs = Math.min(perCallCapMs, remainingBudgetMs, reservedShareMs);
      const fileDeadlineMs = performance.now() + fileSliceMs;
      const drainUsageSink = createMemoryUsageSink();

      const started = performance.now();
      try {
        // Re-check epoch before each file so a concurrent forget stops further model calls promptly.
        const liveEpoch = await options.memoryStore.readEpoch("workspace");
        if (liveEpoch !== record.memoryEpoch) {
          throw new MemoryConflictError(options.memoryStore.epochPath);
        }

        const ownState = await options.observationStore.readSessionState(record.sessionId, liveEpoch);
        const alreadyByKey = await options.observationStore.hasIdempotencyKey(record.idempotencyKey, liveEpoch);
        const alreadyByRange =
          Boolean(record.firstEntryId && record.lastEntryId) &&
          ownState.committedSpanRanges.some(
            (r) => r.firstEntryId === record.firstEntryId && r.lastEntryId === record.lastEntryId,
          );
        if (alreadyByKey || alreadyByRange) {
          await options.observationStore.removePendingExtraction(file);
          processed += 1;
          options.onPendingEvent?.({ action: "processed", pendingId: record.id, sessionId: record.sessionId, entriesAdded: 0 });
          continue;
        }

        const idPrefix = formatSessionLedgerPrefix(record.sessionId);
        const stagedLedger = new ObservationLedger({
          version,
          projectRoot: options.projectRoot,
          idPrefix,
          maxTokens,
          maxEntries,
        });
        const priorEntries = record.sessionNonSupersededEntries ?? record.sessionActiveEntries ?? [];
        if (
          priorEntries.length > 0 ||
          record.hiddenWorkspaceIds?.length ||
          record.supersededIds?.length ||
          record.outputDescriptions
        ) {
          stagedLedger.applyDelta({
            version: 1,
            epoch: record.extractionEpoch ?? 0,
            memoryEpoch: record.memoryEpoch,
            added: priorEntries,
            supersededIds: record.supersededIds ?? [],
            evictedIds: [],
            ...(record.hiddenWorkspaceIds?.length ? { hiddenWorkspaceIds: record.hiddenWorkspaceIds } : {}),
            ...(record.outputDescriptions ? { outputDescriptions: record.outputDescriptions } : {}),
          });
        }
        if (
          ownState.allNonSupersededEntries.length > 0 ||
          ownState.hiddenWorkspaceIds.length > 0 ||
          ownState.supersededIds.length > 0 ||
          Object.keys(ownState.outputDescriptions).length > 0
        ) {
          stagedLedger.hydrateOwnEntries(ownState.allNonSupersededEntries, {
            supersededIds: ownState.supersededIds,
            hiddenWorkspaceIds: ownState.hiddenWorkspaceIds,
            outputDescriptions: ownState.outputDescriptions,
            sourceEpoch: ownState.sourceEpoch,
          });
        }
        stagedLedger.ensureNextSequenceAtLeast(
          (await options.observationStore.maxSequenceForPrefix(idPrefix, liveEpoch)) + 1,
        );
        await options.onBeforeDrainStep?.("after_max_sequence");
        if ((await options.memoryStore.readEpoch("workspace")) !== record.memoryEpoch) {
          throw new MemoryConflictError(options.memoryStore.epochPath);
        }

        const externalLoaded = await loadExternalEntries({
          observationStore: options.observationStore,
          sessionId: record.sessionId,
          projectRoot: options.projectRoot,
          currentEpoch: liveEpoch,
          hiddenIds: stagedLedger.hiddenWorkspaceIds(),
          maxTokens: recentMaxTokens,
          maxEntries: recentMaxEntries,
          carryPolicy: options.carryPolicy,
          recentSessionsLimit: options.recentObservationsRecentSessions,
          recentMaxAgeDays: options.recentObservationsMaxAgeDays,
        });
        const externalEntries = externalLoaded.entries;
        const isV2Carry = options.carryPolicy === "recent-sessions-v2";
        await options.onBeforeDrainStep?.("after_load_external");
        if ((await options.memoryStore.readEpoch("workspace")) !== record.memoryEpoch) {
          throw new MemoryConflictError(options.memoryStore.epochPath);
        }

        const remainingFileTimeoutMs = Math.ceil(Math.min(fileDeadlineMs, deadlineMs) - performance.now());
        if (remainingFileTimeoutMs <= 0) {
          throw new LedgerTimeoutError(`Ledger extraction timed out after ${fileSliceMs}ms`);
        }

        const extracted = await runExtractionCalls({
          complete: options.complete,
          version,
          includeUserInstructions,
          promptActive: [...externalEntries, ...stagedLedger.activeEntries()],
          ...(isV2Carry && externalLoaded.carriedSessionAges.size > 0
            ? { carriedSessionAges: externalLoaded.carriedSessionAges }
            : {}),
          redactedSpan: record.redactedSpan,
          redactedTurns: record.redactedTurns,
          userTexts: record.userTexts ?? [],
          maxUserChars: options.maxUserChars,
          signal: options.signal,
          timeoutMs: remainingFileTimeoutMs,
          usageSink: drainUsageSink,
        });
        await options.onBeforeDrainStep?.("after_model_call");
        if ((await options.memoryStore.readEpoch("workspace")) !== record.memoryEpoch) {
          throw new MemoryConflictError(options.memoryStore.epochPath);
        }
        if (!extracted.envParseValid) {
          throw new PendingParserRejectedError(
            "Pending extraction model output was rejected by the ledger parser",
            extracted.usage,
          );
        }

        const targetWatermark = record.watermarkEntryId ?? record.lastEntryId ?? null;
        const { applied, duplicate } = await buildAndCommitLedgerExtraction({
          stagedLedger,
          extracted,
          externalEntries,
          sourceEpoch: Math.max(stagedLedger.epoch, record.extractionEpoch ?? 0) + 1,
          maxTokens,
          version,
          modifiedPaths: new Set(record.modifiedPaths),
          preventCarriedSessionRefresh: isV2Carry,
          sessionId: record.sessionId,
          memoryEpoch: record.memoryEpoch,
          idempotencyKey: record.idempotencyKey,
          firstEntryId: record.firstEntryId ?? null,
          lastEntryId: record.lastEntryId ?? targetWatermark,
          watermarkEntryId: targetWatermark,
          watermarkIndex: record.watermarkIndex,
          recordWatermark: true,
          observationStore: options.observationStore,
        });
        await options.onBeforeDrainStep?.("after_commit");
        if ((await options.memoryStore.readEpoch("workspace")) !== record.memoryEpoch) {
          throw new MemoryConflictError(options.memoryStore.epochPath);
        }

        await options.observationStore.removePendingExtraction(file);
        processed += 1;

        if (duplicate) {
          // Suppress duplicate `entriesAdded` telemetry when `commitExtraction` deduped the batch (Finding 8).
          options.onPendingEvent?.({
            action: "processed",
            pendingId: record.id,
            sessionId: record.sessionId,
            entriesAdded: 0,
            usage: extracted.usage,
          });
          continue;
        }

        const { delta } = applied;
        const renderedText = stagedLedger.render();
        options.onExtraction?.({
          compactionIndex: 0,
          reason: "pending",
          trigger: "pending",
          ...(extracted.thinkingLevel ? { thinkingLevel: extracted.thinkingLevel } : {}),
          usage: extracted.usage,
          entriesAdded: delta.added.length,
          entriesSuperseded: delta.supersededIds.length,
          entriesEvicted: delta.evictedIds.length,
          activeCount: applied.activeCount,
          renderedTokenEstimate: estimateLedgerTokens(renderedText),
          renderedLedger: renderedText,
          durationMs: Math.max(0, Math.round(performance.now() - started)),
          condenserChunksDetected: false,
          precision: {
            draftsReceived: extracted.draftsReceived,
            dropped: mergeLedgerDropCounts(extracted.dropped, applied.dropped),
            added: delta.added.length,
            addedByKind: applied.addedByKind,
          },
          addedEntries: delta.added,
          evictedIds: delta.evictedIds,
          supersededExternalIds: applied.supersededExternalIds,
          watermarkEntryId: stagedLedger.watermarkEntryId,
          ...(extracted.extractionRetries > 0 ? { extractionRetries: extracted.extractionRetries } : {}),
        });
        options.onPendingEvent?.({
          action: "processed",
          pendingId: record.id,
          sessionId: record.sessionId,
          entriesAdded: delta.added.length,
          usage: extracted.usage,
        });
      } catch (error) {
        if (error instanceof MemoryConflictError) {
          await options.observationStore.removePendingExtraction(file);
          discarded += 1;
          options.onPendingEvent?.({
            action: "discarded",
            pendingId: record.id,
            sessionId: record.sessionId,
            reason: sanitizeErrorMessage(error),
          });
          continue;
        }

        const errMsg = sanitizeErrorMessage(error);
        const usage = drainUsageSink.resolveUsage(error);
        const retriesUsed = retriesFromAttempts(drainUsageSink.resolveAttempts(error));
        const errorClass: PendingErrorClass = options.signal?.aborted ? "transient" : classifyPendingError(error);

        let quarantinedNow = false;
        let attemptsCount =
          errorClass === "unknown" ? (record.unknownAttempts ?? 0) : (record.attempts ?? 0);
        let quarantinePath: string | undefined;
        let attemptLimit = maxAttempts;
        if (errorClass === "file_attributable" || errorClass === "unknown") {
          const kind = errorClass === "file_attributable" ? "file" : "unknown";
          attemptLimit = kind === "unknown" ? maxUnknownAttempts : maxAttempts;
          try {
            const attemptState = await options.observationStore.recordPendingAttemptFailure(file, record, {
              error: errMsg,
              kind,
              maxAttempts,
              maxUnknownAttempts,
            });
            quarantinedNow = attemptState.quarantined;
            attemptsCount = attemptState.attempts;
            quarantinePath = attemptState.quarantinePath;
          } catch (attemptErr) {
            if (attemptErr instanceof MemoryConflictError) {
              await options.observationStore.removePendingExtraction(file);
              discarded += 1;
              options.onPendingEvent?.({
                action: "discarded",
                pendingId: record.id,
                sessionId: record.sessionId,
                reason: sanitizeErrorMessage(attemptErr),
              });
              continue;
            }
            attemptsCount += 1;
          }
        }

        if (quarantinedNow) {
          quarantined += 1;
          options.onPendingEvent?.({
            action: "quarantined",
            pendingId: record.id,
            sessionId: record.sessionId,
            attempts: attemptsCount,
            quarantinePath,
            reason:
              errorClass === "unknown"
                ? `exceeded max unknown-error attempts (${attemptsCount}/${attemptLimit})`
                : `exceeded max attempts (${attemptsCount}/${attemptLimit})`,
            error: errMsg,
            usage,
          });
        } else {
          failed += 1;
          options.onPendingEvent?.({
            action: "failed",
            pendingId: record.id,
            sessionId: record.sessionId,
            attempts: attemptsCount,
            error: errMsg,
            usage,
          });
        }

        const thinkingLevelFromError = extractThinkingLevelFromError(error);
        options.onExtraction?.({
          compactionIndex: 0,
          reason: "pending",
          trigger: "pending",
          ...(thinkingLevelFromError ? { thinkingLevel: thinkingLevelFromError } : {}),
          usage,
          entriesAdded: 0,
          entriesSuperseded: 0,
          entriesEvicted: 0,
          activeCount: 0,
          renderedTokenEstimate: 0,
          renderedLedger: "",
          durationMs: Math.max(0, Math.round(performance.now() - started)),
          condenserChunksDetected: false,
          precision: emptyPrecision(),
          ...(retriesUsed > 0 ? { extractionRetries: retriesUsed } : {}),
          error: errMsg,
        });
        if (options.signal?.aborted || performance.now() >= deadlineMs) break;
      }
    }
    return { processed, failed, discarded, ...(quarantined > 0 ? { quarantined } : {}) };
  });

  return lockOutcome.acquired
    ? lockOutcome.value
    : { processed: 0, failed: 0, discarded: 0, skippedBecauseLocked: true };
}

// ============================================================================
// Design Change 1: Single Post-Await Guard (`ExtractionScope`) & Encapsulated State
// ============================================================================

class StaleExtractionScopeError extends Error {
  constructor() {
    super("Extraction scope invalidated by generation change, epoch change, or abort");
    this.name = "StaleExtractionScopeError";
  }
}

interface CarriedSpanEntry {
  spanKey: string;
  firstEntryId: string | null;
  turns: SerializedSpanTurn[];
  userTexts: string[];
  allowedOutputIds: string[];
}

const CARRIED_SPAN_HEADER_TURN: SerializedSpanTurn = {
  role: "custom",
  content: "--- Earlier span (carried over after prior extraction failure) ---",
};
const CURRENT_SPAN_HEADER_TURN: SerializedSpanTurn = {
  role: "custom",
  content: "--- Current span ---",
};
const MIN_CARRIED_CONTENT_CHARS = 16;
const turnWrapperChars = (role: SerializedSpanTurn["role"]): number => `<span-turn role="${role}">\n\n</span-turn>`.length;

function renderedTurnsChars(turns: readonly SerializedSpanTurn[]): number {
  if (turns.length === 0) return 0;
  let total = (turns.length - 1) * 2;
  for (const turn of turns) total += turnWrapperChars(turn.role) + turn.content.length;
  return total;
}

const CARRIED_HEADER_OVERHEAD_CHARS = renderedTurnsChars([CARRIED_SPAN_HEADER_TURN]) + 2;
const CURRENT_HEADER_OVERHEAD_CHARS = 2 + renderedTurnsChars([CURRENT_SPAN_HEADER_TURN]) + 2;

function trimTurnsToBudget(turns: readonly SerializedSpanTurn[], maxChars: number): SerializedSpanTurn[] {
  if (turns.length === 0 || maxChars <= 0) return [];
  if (renderedTurnsChars(turns) <= maxChars) return [...turns];
  const kept = [...turns];
  while (kept.length > 1 && renderedTurnsChars(kept) > maxChars) kept.shift();
  if (renderedTurnsChars(kept) <= maxChars) return kept;
  const only = kept[0]!;
  const maxContent = maxChars - turnWrapperChars(only.role);
  if (maxContent < MIN_CARRIED_CONTENT_CHARS) return [];
  const ellipsis = "\n[... truncated ...]";
  const content =
    maxContent > ellipsis.length + MIN_CARRIED_CONTENT_CHARS
      ? `${only.content.slice(0, maxContent - ellipsis.length).trimEnd()}${ellipsis}`
      : only.content.slice(0, maxContent);
  return content.trim() ? [{ role: only.role, content }] : [];
}

function buildCombinedTurns(carried: CarriedSpanEntry | null, currentTurns: readonly SerializedSpanTurn[]): SerializedSpanTurn[] {
  if (!carried || carried.turns.length === 0) return [...currentTurns];
  return currentTurns.length > 0
    ? [CARRIED_SPAN_HEADER_TURN, ...carried.turns, CURRENT_SPAN_HEADER_TURN, ...currentTurns]
    : [CARRIED_SPAN_HEADER_TURN, ...carried.turns];
}

function findCompactionSpanStartIndex(branchEntries: readonly SessionEntry[]): number {
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i]!;
    if (entry.type !== "compaction") continue;
    const firstKeptIdx = entry.firstKeptEntryId ? branchEntries.findIndex((e) => e.id === entry.firstKeptEntryId) : -1;
    return firstKeptIdx >= 0 ? firstKeptIdx : i + 1;
  }
  return 0;
}

function isCarryOverEligibleError(error: unknown): boolean {
  if (
    error instanceof StaleExtractionScopeError ||
    error instanceof MemoryConflictError ||
    error instanceof MemoryRunnerCancelledError ||
    error instanceof LedgerAbortedError
  ) {
    return false;
  }
  const kind = classifyProviderError(error);
  return kind === "transient" || kind === "quota";
}

interface ScopedLedgerConfig {
  version: LedgerVersion;
  complete: LedgerCompletionDriver;
  projectRoot?: string;
  resolveMaxSpanChars: () => number;
  maxUserChars?: number;
  maxEntries: number;
  recentMaxTokens: number;
  recentMaxEntries: number;
  carryPolicy: CarryPolicy;
  recentSessionsLimit?: number;
  recentMaxAgeDays?: number;
  maxIndexedOutputs: number;
  includeUserInstructions: boolean;
  incremental: boolean;
  sessionId?: string;
  idPrefix: string;
  memoryStore?: MemoryStore;
  observationStore?: WorkspaceObservationStore;
  onExtraction?: (record: LedgerExtractionRecord) => void;
  onPendingEvent?: (event: PendingExtractionEvent) => void;
  onBeforeExtractionStep?: (step: ExtractionAwaitStep) => Promise<void> | void;
}

interface SessionEpochMeta {
  allEntries?: readonly SessionEntry[];
  headerTimestamp?: string;
}

/**
 * Single validity guard for all extraction continuations (Design change 1 / Findings 5 & 19).
 *
 * Holds the generation, observed memory epoch, and merged abort signal under which the extraction
 * started. Every read or write of shared extension state MUST go through a method on this scope,
 * which calls `assertValid()` first — making it structurally impossible for callers to touch
 * shared state after an await when generation, epoch, or abort moved.
 */
class ExtractionScope {
  readonly generation: number;
  readonly memoryEpoch: number | undefined;
  readonly signal: AbortSignal | undefined;
  readonly #disposeSignal: () => void;
  readonly #controller: LedgerStateController;
  readonly #getLiveBranch: () => readonly SessionEntry[];
  readonly #getSessionMeta?: () => SessionEpochMeta;
  readonly #contextWindow: number | undefined;

  constructor(params: {
    controller: LedgerStateController;
    generation: number;
    memoryEpoch: number | undefined;
    signals: Array<AbortSignal | undefined>;
    getLiveBranch: () => readonly SessionEntry[];
    getSessionMeta?: () => SessionEpochMeta;
    contextWindow: number | undefined;
  }) {
    this.#controller = params.controller;
    this.generation = params.generation;
    this.memoryEpoch = params.memoryEpoch;
    this.#getLiveBranch = params.getLiveBranch;
    this.#getSessionMeta = params.getSessionMeta;
    this.#contextWindow = params.contextWindow;
    const merged = mergeSignals(...params.signals);
    this.signal = merged.signal;
    this.#disposeSignal = merged.dispose;
  }

  stillValid(): boolean {
    return this.#controller.isScopeValid(this.generation, this.memoryEpoch, this.signal);
  }

  assertValid(): void {
    if (!this.stillValid()) {
      throw new StaleExtractionScopeError();
    }
  }

  /**
   * Post-await validity barrier: checks `(generation, observedMemoryEpoch, abortSignal)` AND
   * verifies the live on-disk workspace epoch via a lock-free read-only SQLite SELECT so a
   * cross-process `forget("workspace")` landing at ANY await boundary — even before `input` runs
   * `syncEpoch` — immediately raises `MemoryConflictError` and triggers live-branch recovery.
   */
  async assertValidAsync(): Promise<void> {
    this.assertValid();
    const memoryStore = this.#controller.config.memoryStore;
    if (memoryStore && this.memoryEpoch !== undefined) {
      const liveEpoch = await memoryStore.readEpoch("workspace");
      this.assertValid();
      if (liveEpoch !== this.memoryEpoch) {
        throw new MemoryConflictError(memoryStore.epochPath);
      }
    }
  }

  recordModifiedPaths(branch: readonly SessionEntry[], messages?: readonly CompactionMessage[]): void {
    this.assertValid();
    this.#controller.recordModifiedPathsUnchecked(branch, messages);
  }

  addExplicitModifiedPath(rawPath: string): void {
    this.assertValid();
    this.#controller.addExplicitModifiedPathUnchecked(rawPath);
  }

  async resolveEffectiveWatermarkForSlice(branch: readonly SessionEntry[]): Promise<string | null> {
    this.assertValid();
    const result = await this.#controller.resolveEffectiveWatermarkForSliceUnchecked(branch, this.memoryEpoch);
    await this.assertValidAsync();
    return result;
  }

  preForgetCutoffEntryId(): string | null {
    this.assertValid();
    return this.#controller.preForgetCutoffEntryIdUnchecked();
  }

  async refreshOwnAnchorHashes(): Promise<void> {
    const config = this.#controller.config;
    if (!config.observationStore || !config.sessionId || !config.projectRoot) return;
    this.resolveLazyBashModifiedPaths();
    const modified = this.snapshotModifiedPaths();
    if (modified.size === 0) return;
    await this.assertValidAsync();
    try {
      await config.observationStore.refreshSessionAnchorHashes({
        sessionId: config.sessionId,
        workspaceRoot: config.projectRoot,
        modifiedPaths: modified,
        expectedEpoch: this.memoryEpoch,
      });
    } catch (error) {
      if (error instanceof MemoryConflictError) throw error;
    }
    await this.assertValidAsync();
  }

  resolveLazyBashModifiedPaths(drafts?: readonly LedgerEntryDraft[]): void {
    this.assertValid();
    this.#controller.resolveLazyBashModifiedPathsUnchecked(drafts);
  }

  cloneLedger(cap: number): ObservationLedger {
    this.assertValid();
    return this.#controller.cloneLedgerUnchecked(cap);
  }

  snapshotModifiedPaths(): Set<string> {
    this.assertValid();
    return this.#controller.snapshotModifiedPathsUnchecked();
  }

  nextExtractionEpoch(compactionIndex: number): number {
    this.assertValid();
    return this.#controller.nextExtractionEpochUnchecked(compactionIndex);
  }

  commitToSession(params: {
    delta: LedgerDeltaRecord;
    cap: number;
    nextExtractionEpoch: number;
    isCompaction: boolean;
    shouldAppend: boolean;
    spanDigest?: string;
  }): void {
    this.assertValid();
    this.#controller.applyCommittedDeltaUnchecked(params);
  }

  snapshotForPending(): {
    activeEntries: LedgerEntry[];
    nonSupersededEntries: LedgerEntry[];
    hiddenWorkspaceIds: string[];
    supersededIds: string[];
    outputDescriptions: Record<string, string>;
    extractionEpoch: number;
    modifiedPaths: string[];
  } {
    this.assertValid();
    return this.#controller.snapshotForPendingUnchecked();
  }

  takeCarriedSpan(): CarriedSpanEntry | null {
    this.assertValid();
    return this.#controller.takeCarriedSpanUnchecked();
  }

  setCarriedSpan(entry: CarriedSpanEntry, maxSpanChars: number): { carried: number; lost: number } {
    this.assertValid();
    return this.#controller.setCarriedSpanUnchecked(entry, maxSpanChars);
  }

  emitExtractionRecord(params: {
    compactionIndex: number;
    reason: LedgerExtractionRecord["reason"];
    trigger: Exclude<LedgerExtractionTrigger, "pending">;
    usage: UsageSummary;
    started: number;
    condenserChunksDetected: boolean;
    outputIndex?: ReturnType<typeof buildOutputIndex>;
    precision?: LedgerPrecisionTelemetry;
    delta?: LedgerDeltaRecord;
    activeCount?: number;
    supersededExternalIds?: string[];
    extractionRetries?: number;
    spansCarriedOver?: number;
    spansRecoveredViaCarryOver?: number;
    spansLost?: number;
    thinkingLevel?: ThinkingLevel;
    error?: string;
    allowAfterEpochConflict?: boolean;
    /** Emit telemetry/usage without mutating ledger state, even when the scope was aborted or superseded. */
    telemetryOnly?: boolean;
  }): void {
    if (!params.telemetryOnly) {
      if (!params.allowAfterEpochConflict) {
        this.assertValid();
      } else if (!this.#controller.isGenerationCurrent(this.generation)) {
        return;
      }
    }
    this.#controller.emitExtractionUnchecked({
      ...params,
      contextWindow: this.#contextWindow,
    });
  }

  /**
   * On `MemoryConflictError`, ALWAYS recover using the LIVE session branch (never a pre-await
   * snapshot), and ONLY if this scope's generation is still current (Findings 5B & 19).
   */
  async recoverFromEpochConflict(): Promise<void> {
    if (!this.#controller.isGenerationCurrent(this.generation)) return;
    await this.#controller.syncEpoch(this.#getLiveBranch, this.#contextWindow, this.#getSessionMeta);
  }

  /**
   * If a store commit succeeded on disk before this scope was aborted (before `commitToSession`
   * appended the delta to the session log), mark store hydration dirty so the next `syncEpoch`
   * hydrates and appends the durable entries seamlessly.
   */
  markStoreHydrationDirty(): void {
    if (this.#controller.isGenerationCurrent(this.generation)) {
      this.#controller.invalidateStoreHydration();
    }
  }

  dispose(): void {
    this.#disposeSignal();
  }
}

/** Shared pending-tail persistence helper used by both failed shutdown extractions and stalled shutdown chains. */
async function persistScopedPendingTail(
  scope: ExtractionScope,
  config: ScopedLedgerConfig,
  params: {
    idempotencyKey: string;
    redactedSpan: string;
    redactedTurns: readonly SerializedSpanTurn[];
    userTexts: readonly string[];
    extraModifiedPaths?: Iterable<string>;
    reason: string;
    firstEntryId: string | null;
    lastEntryId: string | null;
    watermarkEntryId: string | undefined;
    watermarkIndex?: number;
    recoverOnConflict?: boolean;
  },
): Promise<void> {
  const { memoryEpoch } = scope;
  if (!config.observationStore || !config.sessionId || memoryEpoch === undefined) return;
  try {
    const snap = scope.snapshotForPending();
    const modifiedPaths = params.extraModifiedPaths
      ? [...new Set([...snap.modifiedPaths, ...params.extraModifiedPaths])]
      : snap.modifiedPaths;
    await scope.assertValidAsync();
    const pending = await config.observationStore.writePendingExtraction({
      sessionId: config.sessionId,
      memoryEpoch,
      idempotencyKey: params.idempotencyKey,
      redactedSpan: params.redactedSpan,
      redactedTurns: params.redactedTurns,
      userTexts: params.userTexts,
      modifiedPaths,
      reason: params.reason,
      firstEntryId: params.firstEntryId,
      lastEntryId: params.lastEntryId,
      watermarkEntryId: params.watermarkEntryId,
      watermarkIndex: params.watermarkIndex,
      sessionActiveEntries: snap.activeEntries,
      sessionNonSupersededEntries: snap.nonSupersededEntries,
      hiddenWorkspaceIds: snap.hiddenWorkspaceIds,
      supersededIds: snap.supersededIds,
      outputDescriptions: snap.outputDescriptions,
      extractionEpoch: snap.extractionEpoch,
      maxSpanChars: config.resolveMaxSpanChars(),
    });
    config.onPendingEvent?.({ action: "written", pendingId: pending.id, sessionId: config.sessionId, reason: params.reason });
  } catch (pendingErr) {
    if (pendingErr instanceof MemoryConflictError) {
      if (params.recoverOnConflict) await scope.recoverFromEpochConflict();
    } else if (!(pendingErr instanceof StaleExtractionScopeError)) {
      config.onPendingEvent?.({
        action: "failed",
        pendingId: "unwritten",
        sessionId: config.sessionId,
        error: sanitizeErrorMessage(pendingErr),
        reason: params.reason,
      });
    }
  }
}

/**
 * Standalone module-level extraction executor: has ZERO closure access to any mutable field of
 * `LedgerStateController`. Every shared-state read/write goes strictly through `scope`, which
 * validates `(generation, observedMemoryEpoch, abortSignal)` via `assertValid()`.
 */
async function executeScopedExtraction(
  scope: ExtractionScope,
  config: ScopedLedgerConfig,
  params: {
    trigger: Exclude<LedgerExtractionTrigger, "pending">;
    reason: "manual" | "threshold" | "overflow" | "idle" | "shutdown";
    compactionIndex: number;
    spanMessages: readonly CompactionMessage[];
    firstEntryId: string | null;
    lastEntryId: string | null;
    targetWatermarkEntryId: string | null;
    watermarkIndex?: number;
    outputIndex?: ReturnType<typeof buildOutputIndex>;
    outputIdsByToolCallId?: Map<string, string>;
    callTimeoutMs: number;
    /** Optional monotonic deadline (`performance.now()` basis); remaining budget is computed immediately before the model call starts. */
    deadlineMs?: number;
    /** Optional pre-call timeout signal; if aborted before the model call starts, abort with `LedgerTimeoutError` rather than firing a late model call. */
    preCallSignal?: AbortSignal;
    /** Total configured timeout for error reporting when `deadlineMs` expires before the model call starts. */
    totalTimeoutMs?: number;
    /** Called once pre-call local preparation finishes and the model call is about to start. */
    onBeforeModelCall?: () => void;
    cap: number;
    minCharsThreshold?: number;
    writePendingOnFailure?: boolean;
    allowCarryOver?: boolean;
    spanDigest?: string;
    spanEntryIds?: ReadonlySet<string>;
  },
): Promise<void> {
  const started = performance.now();
  if (!scope.stillValid()) return;

  const maxSpanChars = config.resolveMaxSpanChars();
  const serialized = serializeCompactionSpan(params.spanMessages, {
    maxChars: maxSpanChars,
    ...(config.maxUserChars !== undefined ? { maxUserChars: config.maxUserChars } : {}),
    ...(params.outputIdsByToolCallId ? { outputIdsByToolCallId: params.outputIdsByToolCallId } : {}),
  });
  // Take any carried span out of the buffer immediately (buffer becomes empty). It rides along
  // at most once and is never put back regardless of how this call terminates.
  const takenCarried = params.allowCarryOver ? scope.takeCarriedSpan() : null;
  if (!serialized.text.trim() && !takenCarried) {
    if (params.trigger === "compaction") {
      scope.emitExtractionRecord({
        ...params,
        usage: { ...EMPTY_USAGE },
        started,
        condenserChunksDetected: serialized.condenserChunksDetected,
      });
    }
    return;
  }
  if (params.minCharsThreshold !== undefined && serialized.charsOriginal < params.minCharsThreshold && !takenCarried) {
    return;
  }

  const redactedSpan = redactSecrets(serialized.text).content;
  const redactedTurns = serialized.turns.map((turn) => ({
    role: turn.role,
    content: redactSecrets(turn.content).content,
  }));
  const currentSpanKey =
    params.firstEntryId || params.lastEntryId
      ? `entry:${params.firstEntryId ?? ""}:${params.lastEntryId ?? ""}`
      : `digest:${params.spanDigest ?? computeSpanMessagesDigest(params.spanMessages)}`;
  const candidateCarried =
    takenCarried !== null &&
    ((takenCarried.firstEntryId !== null && params.spanEntryIds?.has(takenCarried.firstEntryId) === true) ||
      takenCarried.spanKey === currentSpanKey)
      ? null
      : takenCarried;
  const availableForCarried =
    maxSpanChars -
    CARRIED_HEADER_OVERHEAD_CHARS -
    (redactedTurns.length > 0 ? renderedTurnsChars(redactedTurns) + CURRENT_HEADER_OVERHEAD_CHARS : 0);
  const trimmedCarried = candidateCarried ? trimTurnsToBudget(candidateCarried.turns, availableForCarried) : [];
  const activeCarried = candidateCarried && trimmedCarried.length > 0 ? { ...candidateCarried, turns: trimmedCarried } : null;
  const carryDroppedBeforeCall = candidateCarried && !activeCarried ? 1 : 0;
  const combinedTurns = buildCombinedTurns(activeCarried, redactedTurns);
  const combinedUserTexts = activeCarried
    ? budgetUserTexts(
        [...activeCarried.userTexts, ...serialized.userTexts],
        config.maxUserChars ?? Math.min(DEFAULT_USER_INSTRUCTIONS_MAX_CHARS, maxSpanChars),
      )
    : serialized.userTexts;

  const { memoryEpoch } = scope;
  const idempotencyKey =
    config.sessionId && memoryEpoch !== undefined
      ? computeSpanIdempotencyKey({
          sessionId: config.sessionId,
          memoryEpoch,
          firstEntryId: params.firstEntryId,
          lastEntryId: params.lastEntryId ?? params.targetWatermarkEntryId,
        })
      : undefined;

  let currentAllowedOutputIds: string[] = [];
  let committedToStore = false;
  let appliedToSession = false;
  let modelCallAttempted = false;
  const usageSink = createMemoryUsageSink();
  try {
    const stagedLedger = scope.cloneLedger(params.cap);
    if (config.observationStore && config.sessionId && memoryEpoch !== undefined) {
      const maxSeq = await config.observationStore.maxSequenceForPrefix(config.idPrefix, memoryEpoch);
      await scope.assertValidAsync();
      await config.onBeforeExtractionStep?.("after_max_sequence");
      await scope.assertValidAsync();
      stagedLedger.ensureNextSequenceAtLeast(maxSeq + 1);
    }

    const externalLoaded = config.observationStore
      ? await loadExternalEntries({
          observationStore: config.observationStore,
          sessionId: config.sessionId,
          projectRoot: config.projectRoot,
          currentEpoch: memoryEpoch,
          hiddenIds: stagedLedger.hiddenWorkspaceIds(),
          maxTokens: config.recentMaxTokens,
          maxEntries: config.recentMaxEntries,
          carryPolicy: config.carryPolicy,
          recentSessionsLimit: config.recentSessionsLimit,
          recentMaxAgeDays: config.recentMaxAgeDays,
        })
      : { entries: [] as LedgerEntry[], carriedSessionAges: new Map<string, number>() };
    const externalEntries = externalLoaded.entries;
    const isV2Carry = config.carryPolicy === "recent-sessions-v2";
    await scope.assertValidAsync();
    await config.onBeforeExtractionStep?.("after_load_external");
    await scope.assertValidAsync();

    const promptActive =
      externalEntries.length > 0
        ? [...externalEntries, ...stagedLedger.activeEntries()]
        : stagedLedger.activeEntries();

    let allowedOutputIds: Set<string> | undefined;
    if (config.version === 2 && params.outputIdsByToolCallId?.size) {
      allowedOutputIds = new Set<string>();
      for (const msg of params.spanMessages) {
        if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
          const id = params.outputIdsByToolCallId.get(msg.toolCallId);
          if (id) allowedOutputIds.add(id);
        }
      }
      currentAllowedOutputIds = [...allowedOutputIds];
    }
    if (config.version === 2 && activeCarried) {
      for (const id of activeCarried.allowedOutputIds) {
        if (params.outputIndex?.byId.has(id)) {
          allowedOutputIds ??= new Set<string>();
          allowedOutputIds.add(id);
        }
      }
    }

    // Compute remaining timeout budget IMMEDIATELY before the model call starts (after all local
    // serialization, redaction, and store reads). `MemoryRunner` is the timeout authority from here.
    if (params.preCallSignal?.aborted) {
      throw new LedgerTimeoutError(
        `Ledger extraction timed out after ${params.totalTimeoutMs ?? params.callTimeoutMs}ms`,
      );
    }
    params.onBeforeModelCall?.();
    const remainingTimeoutMs =
      params.deadlineMs !== undefined ? Math.ceil(params.deadlineMs - performance.now()) : params.callTimeoutMs;
    if (remainingTimeoutMs <= 0) {
      throw new LedgerTimeoutError(
        `Ledger extraction timed out after ${params.totalTimeoutMs ?? params.callTimeoutMs}ms`,
      );
    }

    modelCallAttempted = true;
    const extracted = await runExtractionCalls({
      complete: config.complete,
      version: config.version,
      includeUserInstructions: config.includeUserInstructions,
      promptActive,
      ...(isV2Carry && externalLoaded.carriedSessionAges.size > 0
        ? { carriedSessionAges: externalLoaded.carriedSessionAges }
        : {}),
      redactedSpan,
      redactedTurns: combinedTurns,
      userTexts: combinedUserTexts,
      maxUserChars: config.maxUserChars,
      allowedOutputIds,
      signal: scope.signal,
      timeoutMs: remainingTimeoutMs,
      usageSink,
    });
    await scope.assertValidAsync();
    await config.onBeforeExtractionStep?.("after_model_call");
    await scope.assertValidAsync();

    // Finding 17: record malformed extraction JSON as an explicit telemetry error instead of
    // silently producing an empty delta or advancing watermarks. Parse failures never carry over.
    if (!extracted.envParseValid) {
      const malformedErr = "malformed_extraction_json";
      if (params.writePendingOnFailure && idempotencyKey) {
        await persistScopedPendingTail(scope, config, {
          idempotencyKey,
          redactedSpan,
          redactedTurns,
          userTexts: serialized.userTexts,
          reason: malformedErr,
          firstEntryId: params.firstEntryId,
          lastEntryId: params.lastEntryId,
          watermarkEntryId: params.targetWatermarkEntryId ?? undefined,
          watermarkIndex: params.watermarkIndex,
          recoverOnConflict: true,
        });
      }
      scope.emitExtractionRecord({
        ...params,
        usage: extracted.usage,
        started,
        condenserChunksDetected: serialized.condenserChunksDetected,
        extractionRetries: extracted.extractionRetries,
        spansLost: carryDroppedBeforeCall + (activeCarried ? 1 : 0),
        thinkingLevel: extracted.thinkingLevel,
        error: malformedErr,
        allowAfterEpochConflict: true,
      });
      return;
    }

    const nextExtractionEpoch = scope.nextExtractionEpoch(params.compactionIndex);
    if (config.version === 2) {
      scope.resolveLazyBashModifiedPaths(extracted.drafts);
    }
    const modifiedPaths = config.version === 2 ? scope.snapshotModifiedPaths() : undefined;

    const { applied, duplicate } = await buildAndCommitLedgerExtraction({
      stagedLedger,
      extracted,
      externalEntries,
      sourceEpoch: nextExtractionEpoch,
      maxTokens: params.cap,
      version: config.version,
      modifiedPaths,
      preventCarriedSessionRefresh: isV2Carry,
      sessionId: config.sessionId,
      memoryEpoch,
      idempotencyKey,
      firstEntryId: params.firstEntryId,
      lastEntryId: params.lastEntryId,
      watermarkEntryId: params.targetWatermarkEntryId,
      watermarkIndex: params.watermarkIndex,
      recordWatermark: config.incremental,
      observationStore: config.observationStore,
    });
    committedToStore = true;
    await scope.assertValidAsync();
    await config.onBeforeExtractionStep?.("after_commit");
    await scope.assertValidAsync();

    const { delta } = applied;
    const shouldAppend =
      delta.added.length > 0 ||
      delta.supersededIds.length > 0 ||
      delta.evictedIds.length > 0 ||
      Boolean(delta.hiddenWorkspaceIds?.length) ||
      Boolean(delta.outputDescriptions && Object.keys(delta.outputDescriptions).length > 0) ||
      ((config.incremental || params.trigger === "compaction") && delta.watermarkEntryId !== undefined);

    scope.commitToSession({
      delta,
      cap: params.cap,
      nextExtractionEpoch,
      isCompaction: params.trigger === "compaction",
      shouldAppend,
      spanDigest: params.spanDigest,
    });
    appliedToSession = true;
    await config.onBeforeExtractionStep?.("after_append_entry");
    await scope.assertValidAsync();

    if (config.observationStore && config.sessionId && config.projectRoot) {
      scope.resolveLazyBashModifiedPaths();
      if (scope.snapshotModifiedPaths().size > 0) {
        await config.onBeforeExtractionStep?.("before_refresh_anchors");
        await scope.refreshOwnAnchorHashes();
      }
    }

    if (!duplicate) {
      scope.emitExtractionRecord({
        ...params,
        usage: extracted.usage,
        started,
        condenserChunksDetected: serialized.condenserChunksDetected,
        precision: {
          draftsReceived: extracted.draftsReceived,
          dropped: mergeLedgerDropCounts(extracted.dropped, applied.dropped),
          added: delta.added.length,
          addedByKind: applied.addedByKind,
        },
        delta,
        activeCount: applied.activeCount,
        supersededExternalIds: applied.supersededExternalIds,
        extractionRetries: extracted.extractionRetries,
        spansRecoveredViaCarryOver: activeCarried ? 1 : 0,
        spansLost: carryDroppedBeforeCall,
        thinkingLevel: extracted.thinkingLevel,
      });
    }
  } catch (error) {
    const errMsg = sanitizeErrorMessage(error);
    const usage = usageSink.resolveUsage(error);
    const retriesUsed = retriesFromAttempts(usageSink.resolveAttempts(error));
    const thinkingLevel = extractThinkingLevelFromError(error);
    const hasSpentUsage =
      usage.modelCalls > 0 || usage.inputTokens > 0 || usage.outputTokens > 0 || usage.cost > 0;

    if (error instanceof StaleExtractionScopeError) {
      // Never mutate state for a superseded scope, but never swallow telemetry/usage for a call that ran.
      if (modelCallAttempted || hasSpentUsage) {
        scope.emitExtractionRecord({
          ...params,
          usage,
          started,
          condenserChunksDetected: serialized.condenserChunksDetected,
          extractionRetries: retriesUsed,
          spansLost: carryDroppedBeforeCall + (activeCarried ? 1 : 0),
          thinkingLevel,
          error: errMsg,
          telemetryOnly: true,
        });
      }
      return;
    }

    if (error instanceof MemoryConflictError) {
      await scope.recoverFromEpochConflict();
      scope.emitExtractionRecord({
        ...params,
        usage,
        started,
        condenserChunksDetected: serialized.condenserChunksDetected,
        extractionRetries: retriesUsed,
        thinkingLevel,
        error: errMsg,
        allowAfterEpochConflict: true,
      });
      return;
    }

    let spansCarriedOver = 0;
    let spansLost = carryDroppedBeforeCall + (activeCarried ? 1 : 0);
    if (scope.stillValid()) {
      if (params.allowCarryOver && redactedTurns.length > 0 && isCarryOverEligibleError(error)) {
        const stored = scope.setCarriedSpan(
          {
            spanKey: currentSpanKey,
            firstEntryId: params.firstEntryId,
            turns: redactedTurns,
            userTexts: serialized.userTexts,
            allowedOutputIds: currentAllowedOutputIds,
          },
          maxSpanChars,
        );
        spansCarriedOver = stored.carried;
        spansLost += stored.lost;
      }

      if (params.writePendingOnFailure && idempotencyKey) {
        await persistScopedPendingTail(scope, config, {
          idempotencyKey,
          redactedSpan,
          redactedTurns,
          userTexts: serialized.userTexts,
          reason: errMsg,
          firstEntryId: params.firstEntryId,
          lastEntryId: params.lastEntryId,
          watermarkEntryId: params.targetWatermarkEntryId ?? undefined,
          watermarkIndex: params.watermarkIndex,
          recoverOnConflict: true,
        });
      }
    }

    // Even when `!scope.stillValid()` suppressed state mutation above, emit telemetry & usage for
    // any timed-out, aborted, or failed extraction that ran or hit its budget.
    scope.emitExtractionRecord({
      ...params,
      usage,
      started,
      condenserChunksDetected: serialized.condenserChunksDetected,
      extractionRetries: retriesUsed,
      spansCarriedOver,
      spansLost,
      thinkingLevel,
      error: errMsg,
      telemetryOnly: !scope.stillValid(),
      allowAfterEpochConflict: true,
    });
  } finally {
    if (committedToStore && !appliedToSession) {
      scope.markStoreHydrationDirty();
    }
    scope.dispose();
  }
}

const MAX_BASH_CANDIDATE_PATHS = 64;
const MAX_KNOWN_WORKSPACE_PATHS = 256;
const MAX_TRACKED_MODIFIED_PATHS = 512;
const MAX_TRACKED_BASH_PATHS = 256;

function addBoundedToSet(set: Set<string>, value: string, maxSize: number): void {
  if (set.has(value)) return;
  set.add(value);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function setBoundedInMap<V>(map: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function statsDiffer(before: WorkspaceFileStatResult, after: WorkspaceFileStatResult): boolean {
  if (before.status === "unhashable" || after.status === "unhashable") return false;
  if (before.status !== after.status) return true;
  if (before.status !== "stat" || after.status !== "stat") return false;
  return (
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs ||
    before.ino !== after.ino
  );
}

type ShellToken =
  | { kind: "word"; text: string; quoted: boolean }
  | { kind: "redirect_out" }
  | { kind: "fd_dup" }
  | { kind: "sep" };

/** Quote-aware shell tokenizer for detecting unquoted output redirects and `tee` commands. */
function tokenizeShellCommand(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let i = 0;

  const isWs = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
  const isSepChar = (ch: string): boolean => ch === "|" || ch === ";" || ch === "&" || ch === "(" || ch === ")";

  while (i < command.length) {
    const ch = command[i]!;
    if (isWs(ch)) {
      i += 1;
      continue;
    }

    // Unquoted shell command separators (except `&>` / `&>>` which are output redirects).
    if (ch === "&" && command[i + 1] === ">") {
      i += command[i + 2] === ">" ? 3 : 2;
      tokens.push({ kind: "redirect_out" });
      continue;
    }
    if (isSepChar(ch)) {
      if ((ch === "|" || ch === "&") && command[i + 1] === ch) {
        i += 2;
      } else {
        i += 1;
      }
      tokens.push({ kind: "sep" });
      continue;
    }

    // Unquoted output redirect (`>`, `>>`, `>|`, or fd-prefixed `\d>`, `\d>>`, `\d>|`),
    // distinguishing fd duplications like `2>&1` / `>&-` from file write redirects.
    if (ch === ">") {
      if (command[i + 1] === "&") {
        let j = i + 2;
        if (command[j] === "-") {
          i = j + 1;
          tokens.push({ kind: "fd_dup" });
          continue;
        }
        const digitStart = j;
        while (j < command.length && command[j]! >= "0" && command[j]! <= "9") j += 1;
        if (j > digitStart && (j === command.length || isWs(command[j]!) || isSepChar(command[j]!) || command[j] === ">" || command[j] === "<")) {
          i = j;
          tokens.push({ kind: "fd_dup" });
          continue;
        }
        i += 2;
        tokens.push({ kind: "redirect_out" });
        continue;
      }
      if (command[i + 1] === ">" || command[i + 1] === "|") {
        i += 2;
      } else {
        i += 1;
      }
      tokens.push({ kind: "redirect_out" });
      continue;
    }

    // Unquoted input redirect (`<`, `<<`, `<<<`) — skip operator.
    if (ch === "<") {
      while (i < command.length && command[i] === "<") i += 1;
      continue;
    }

    // Read a shell word, respecting single quotes, double quotes, and backslash escapes.
    let word = "";
    let quoted = false;
    let allDigitsUnquoted = true;
    while (i < command.length) {
      const c = command[i]!;
      if (isWs(c) || isSepChar(c) || c === "<") break;
      if (c === ">") {
        // Handle fd-prefixed redirect like `2>file` or `2>&1`.
        if (allDigitsUnquoted && word.length > 0) {
          word = "";
        }
        break;
      }
      if (c === "'") {
        quoted = true;
        allDigitsUnquoted = false;
        i += 1;
        while (i < command.length && command[i] !== "'") {
          word += command[i]!;
          i += 1;
        }
        if (i < command.length && command[i] === "'") i += 1;
        continue;
      }
      if (c === '"') {
        quoted = true;
        allDigitsUnquoted = false;
        i += 1;
        while (i < command.length && command[i] !== '"') {
          if (command[i] === "\\" && i + 1 < command.length) {
            const next = command[i + 1]!;
            if (next === '"' || next === "\\" || next === "$" || next === "`") {
              word += next;
              i += 2;
              continue;
            }
          }
          word += command[i]!;
          i += 1;
        }
        if (i < command.length && command[i] === '"') i += 1;
        continue;
      }
      if (c === "\\" && i + 1 < command.length) {
        allDigitsUnquoted = false;
        word += command[i + 1]!;
        i += 2;
        continue;
      }
      if (c < "0" || c > "9") allDigitsUnquoted = false;
      word += c;
      i += 1;
    }
    if (word.length > 0 || quoted) {
      tokens.push({ kind: "word", text: word, quoted });
    }
  }

  return tokens;
}

/** Pure in-memory extraction of non-sensitive redirect write targets and path tokens from a bash command (ZERO fs calls). */
function extractBashCommandPaths(
  command: string,
  projectRoot: string,
): { writeTargets: string[]; candidatePaths: string[] } {
  const writeTargets = new Set<string>();
  const candidatePaths = new Set<string>();

  const addIfNonSensitive = (target: Set<string>, raw: string): void => {
    if (target.size >= MAX_BASH_CANDIDATE_PATHS) return;
    const trimmed = raw.trim().replace(/^['"]|['"]$/g, "").replace(/[;,)]+$/, "");
    if (!trimmed || trimmed.startsWith("-") || trimmed.startsWith("&") || trimmed.startsWith("/dev/")) return;
    if (trimmed.includes("://") || /[*?[\]{}$`!|&<>]/.test(trimmed)) return;
    const canonical = canonicalizePathValue(trimmed, projectRoot);
    if (!canonical || isSensitiveRelativePath(canonical)) return;
    target.add(canonical);
  };

  const tokens = tokenizeShellCommand(command);
  let atCommandStart = true;
  let inTeeCommand = false;
  let expectRedirectTarget = false;

  for (const tok of tokens) {
    if (tok.kind === "sep") {
      atCommandStart = true;
      inTeeCommand = false;
      expectRedirectTarget = false;
      continue;
    }
    if (tok.kind === "fd_dup") {
      expectRedirectTarget = false;
      continue;
    }
    if (tok.kind === "redirect_out") {
      expectRedirectTarget = true;
      continue;
    }

    if (expectRedirectTarget) {
      expectRedirectTarget = false;
      addIfNonSensitive(writeTargets, tok.text);
      addIfNonSensitive(candidatePaths, tok.text);
      continue;
    }

    if (atCommandStart) {
      atCommandStart = false;
      if (!tok.quoted && (tok.text === "tee" || tok.text.endsWith("/tee"))) {
        inTeeCommand = true;
      }
    } else if (inTeeCommand) {
      if (!tok.text.startsWith("-")) {
        addIfNonSensitive(writeTargets, tok.text);
        addIfNonSensitive(candidatePaths, tok.text);
      }
    }

    if (candidatePaths.size < MAX_BASH_CANDIDATE_PATHS) {
      const cleaned = tok.text.trim().replace(/[;,)]+$/, "");
      if (cleaned.includes("/") || /\.[A-Za-z0-9]{1,10}$/.test(cleaned)) {
        addIfNonSensitive(candidatePaths, cleaned);
      }
    }
  }

  return { writeTargets: [...writeTargets], candidatePaths: [...candidatePaths] };
}

function computeSpanMessagesDigest(messages: readonly CompactionMessage[]): string {
  const hash = createHash("sha256");
  hash.update("span-messages-v1\0");
  for (const msg of messages) {
    hash.update(String(msg.role));
    hash.update("\0");
    try {
      hash.update(JSON.stringify(msg));
    } catch {
      hash.update(String(msg));
    }
    hash.update("\n");
  }
  return hash.digest("hex");
}

/**
 * Find the furthest current-epoch compaction watermark on `branch` strictly AFTER the latest
 * `compaction` entry (meaning a prior `session_before_compact` succeeded but Pi's own compaction
 * subsequently failed or was cancelled; Review 5 Finding 17).
 */
function findUncompactedWatermarkOnBranch(
  branch: readonly SessionEntry[],
  currentEpoch: number | undefined,
): string | null {
  let latestCompactionIdx = -1;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    if (branch[i]!.type === "compaction") {
      latestCompactionIdx = i;
      break;
    }
  }
  let bestId: string | null = null;
  let bestIdx = -1;
  for (let i = latestCompactionIdx + 1; i < branch.length; i += 1) {
    const entry = branch[i]!;
    if (entry.type !== "custom" || entry.customType !== LEDGER_ENTRY_TYPE) continue;
    const data = entry.data as Partial<LedgerDeltaRecord> | undefined;
    if (!data || data.version !== 1) continue;
    if (!isCurrentMemoryEpoch(data.memoryEpoch, currentEpoch)) continue;
    if (typeof data.watermarkEntryId !== "string" || !data.watermarkEntryId) continue;
    const wmIdx = branch.findIndex((candidate) => candidate.id === data.watermarkEntryId);
    if (wmIdx > bestIdx) {
      bestIdx = wmIdx;
      bestId = data.watermarkEntryId;
    }
  }
  return bestId;
}

function scanBranchLedgerDeltas(
  branch: readonly SessionEntry[],
  currentEpoch: number,
): { sawStaleDelta: boolean; sawCurrentEpochDelta: boolean } {
  let sawStaleDelta = false;
  let sawCurrentEpochDelta = false;
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== LEDGER_ENTRY_TYPE) continue;
    const data = entry.data as Partial<LedgerDeltaRecord> | undefined;
    if (!data || data.version !== 1) continue;
    if (isCurrentMemoryEpoch(data.memoryEpoch, currentEpoch)) {
      sawCurrentEpochDelta = true;
    } else {
      sawStaleDelta = true;
    }
  }
  return { sawStaleDelta, sawCurrentEpochDelta };
}

/**
 * Compute the pre-forget cutoff entry id strictly for THIS active branch (Review 5 Finding 8).
 * Never suppressed because another branch in the session has a current-epoch delta or pending file.
 */
function computeBranchPreForgetCutoff(params: {
  branch: readonly SessionEntry[];
  currentEpoch: number;
  lastForgetMs: number | undefined;
  sawStaleDeltaOnBranch: boolean;
  sawCurrentEpochDeltaOnBranch: boolean;
  hasStoreWatermarkOnBranch: boolean;
  epochChanged: boolean;
}): string | null {
  if (params.currentEpoch <= 0 && !params.epochChanged && !params.sawStaleDeltaOnBranch) {
    return null;
  }
  if (!params.branch.some((entry) => entry.type === "message")) {
    return null;
  }
  // Forget just occurred while this branch was live: cut off the entire branch immediately.
  if (params.epochChanged) {
    return params.branch.at(-1)?.id ?? null;
  }

  // Locate the first current-epoch delta and last stale delta on THIS branch.
  let firstCurrentEpochDeltaIdx = params.branch.length;
  let lastStaleDeltaIdx = -1;
  for (let i = 0; i < params.branch.length; i += 1) {
    const entry = params.branch[i]!;
    if (entry.type !== "custom" || entry.customType !== LEDGER_ENTRY_TYPE) continue;
    const data = entry.data as Partial<LedgerDeltaRecord> | undefined;
    if (!data || data.version !== 1) continue;
    if (isCurrentMemoryEpoch(data.memoryEpoch, params.currentEpoch)) {
      if (firstCurrentEpochDeltaIdx === params.branch.length) firstCurrentEpochDeltaIdx = i;
    } else {
      lastStaleDeltaIdx = i;
    }
  }

  let cutoff: string | null = null;
  let cutoffIdx = -1;
  const advanceCutoff = (idx: number, id: string): void => {
    if (idx > cutoffIdx) {
      cutoffIdx = idx;
      cutoff = id;
    }
  };
  if (lastStaleDeltaIdx >= 0) {
    // Every message before the branch's last stale delta is provably pre-forget.
    for (let i = 0; i < lastStaleDeltaIdx; i += 1) {
      if (params.branch[i]!.type === "message") advanceCutoff(i, params.branch[i]!.id);
    }
  }

  if (params.lastForgetMs !== undefined) {
    // Fail closed: scan the branch up to the first current-epoch delta only (never bounded by
    // cross-branch store watermarks or pending files). Any message with `ts <= lastForgetMs` OR
    // a missing/unparseable timestamp is treated as pre-forget, and the scan continues so the
    // cutoff is the last pre-forget/unparseable entry in range.
    // Accepted consequence: if the wall clock steps backwards right after a forget, some
    // post-forget turns before the first current-epoch delta may be treated as pre-forget and
    // not extracted.
    for (let i = 0; i < firstCurrentEpochDeltaIdx; i += 1) {
      const entry = params.branch[i]!;
      if (entry.type !== "message") continue;
      const tsMs = parseSessionEntryTimestampMs(entry);
      if (tsMs === undefined || tsMs <= params.lastForgetMs) {
        advanceCutoff(i, entry.id);
      }
    }
    return cutoff;
  }

  // No `lastForgetMs` recorded (legacy/manually bumped epoch): fail closed when this branch
  // itself has neither a current-epoch delta nor a current-epoch store watermark.
  if (!params.sawCurrentEpochDeltaOnBranch && !params.hasStoreWatermarkOnBranch) {
    return params.branch.at(-1)?.id ?? null;
  }
  return cutoff;
}

function parseSessionEntryTimestampMs(entry: SessionEntry): number | undefined {
  if (typeof entry.timestamp === "string" && entry.timestamp.trim()) {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (entry.type === "message") {
    const raw = (entry.message as { timestamp?: unknown } | undefined)?.timestamp;
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string" && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

/**
 * Private controller owning all mutable per-session ledger state so extraction continuations can
 * only access it through `ExtractionScope.assertValid()`.
 */
class LedgerStateController {
  readonly #ledger: ObservationLedger;
  readonly #branchModifiedPaths = new Set<string>();
  readonly #observedToolModifiedPaths = new Set<string>();
  readonly #knownReadBaselines = new Map<string, WorkspaceFileStatResult>();
  readonly #bashWriteTargets = new Set<string>();
  readonly #bashCandidatePaths = new Set<string>();
  readonly #appendEntry: (customType: string, data: unknown) => void;
  readonly #options: LedgerExtensionOptions;
  readonly #config: ScopedLedgerConfig;
  readonly #effectiveMaxTokens: (contextWindow?: number) => number;
  readonly #pendingDrainTimeoutMs: number;
  readonly #timeoutMs: number;
  readonly #maxPendingAttempts: number;
  readonly #maxUnknownPendingAttempts: number;

  #bashExecuted = false;
  #hydrated = false;
  #storeHydrated = false;
  #shuttingDown = false;
  #extractionEpoch = 0;
  #generation = 0;
  #generationAbort = new AbortController();
  #epochAbort = new AbortController();
  #observedMemoryEpoch: number | undefined;
  #activeIdleAbort: AbortController | undefined;
  #cachedCompactionRender: { compactionEntryId: string; memoryEpoch: number | undefined; cap: number; text: string } | undefined;
  #lastUncompactedSpanDigest: string | null = null;
  #preForgetCutoffEntryId: string | null = null;
  /**
   * Single-slot in-memory carry-over buffer for the most recent compaction span whose extraction
   * failed for a transient or quota reason. Rides along at most once; cleared on take,
   * `session_shutdown`, `session_start`, `session_tree` branch switches, and workspace epoch resets.
   */
  #carriedSpan: CarriedSpanEntry | null = null;
  #chain: Promise<void> = Promise.resolve();

  constructor(params: {
    options: LedgerExtensionOptions;
    config: ScopedLedgerConfig;
    baseMaxTokens: number;
    effectiveMaxTokens: (contextWindow?: number) => number;
    pendingDrainTimeoutMs: number;
    timeoutMs: number;
    maxPendingAttempts: number;
    maxUnknownPendingAttempts: number;
    appendEntry: (customType: string, data: unknown) => void;
  }) {
    this.#options = params.options;
    this.#config = params.config;
    this.#effectiveMaxTokens = params.effectiveMaxTokens;
    this.#pendingDrainTimeoutMs = params.pendingDrainTimeoutMs;
    this.#timeoutMs = params.timeoutMs;
    this.#maxPendingAttempts = params.maxPendingAttempts;
    this.#maxUnknownPendingAttempts = params.maxUnknownPendingAttempts;
    this.#appendEntry = params.appendEntry;
    this.#ledger = new ObservationLedger({
      version: params.config.version,
      projectRoot: params.config.projectRoot,
      idPrefix: params.config.idPrefix,
      maxTokens: params.baseMaxTokens,
      maxEntries: params.config.maxEntries,
      maxIndexedOutputs: params.config.maxIndexedOutputs,
    });
  }

  get config(): ScopedLedgerConfig { return this.#config; }
  get generation(): number { return this.#generation; }
  get hydrated(): boolean { return this.#hydrated; }
  get shuttingDown(): boolean { return this.#shuttingDown; }
  get observedMemoryEpoch(): number | undefined { return this.#observedMemoryEpoch; }
  get chain(): Promise<void> { return this.#chain; }

  effectiveMaxTokens(contextWindow?: number): number {
    return this.#effectiveMaxTokens(contextWindow);
  }

  isGenerationCurrent(gen: number): boolean {
    return this.#generation === gen;
  }

  isScopeValid(gen: number, expectedEpoch: number | undefined, signal: AbortSignal | undefined): boolean {
    if (this.#generation !== gen) return false;
    if (signal?.aborted) return false;
    if (
      expectedEpoch !== undefined &&
      this.#observedMemoryEpoch !== undefined &&
      this.#observedMemoryEpoch !== expectedEpoch
    ) {
      return false;
    }
    return true;
  }

  invalidateStoreHydration(): void {
    this.#storeHydrated = false;
  }

  startNewGeneration(): void {
    this.#generation += 1;
    this.#generationAbort.abort();
    this.#generationAbort = new AbortController();
    this.#epochAbort.abort();
    this.#epochAbort = new AbortController();
    this.#activeIdleAbort?.abort();
    this.#activeIdleAbort = undefined;
    this.#cachedCompactionRender = undefined;
    this.#lastUncompactedSpanDigest = null;
    this.#preForgetCutoffEntryId = null;
    this.#carriedSpan = null;
    this.#observedToolModifiedPaths.clear();
    this.#knownReadBaselines.clear();
    this.#bashWriteTargets.clear();
    this.#bashCandidatePaths.clear();
    this.#bashExecuted = false;
    this.#hydrated = false;
    this.#storeHydrated = false;
  }

  onSessionCompact(): void {
    this.#lastUncompactedSpanDigest = null;
    this.#cachedCompactionRender = undefined;
  }

  clearCarriedSpan(): void {
    this.#carriedSpan = null;
  }

  takeCarriedSpanUnchecked(): CarriedSpanEntry | null {
    const span = this.#carriedSpan;
    this.#carriedSpan = null;
    return span;
  }

  setCarriedSpanUnchecked(entry: CarriedSpanEntry, maxSpanChars: number): { carried: number; lost: number } {
    const trimmedTurns = trimTurnsToBudget(entry.turns, maxSpanChars - CARRIED_HEADER_OVERHEAD_CHARS);
    if (trimmedTurns.length === 0) {
      this.#carriedSpan = null;
      return { carried: 0, lost: 1 };
    }
    this.#carriedSpan = { ...entry, turns: trimmedTurns };
    return { carried: 1, lost: 0 };
  }

  matchesLastUncompactedSpanDigest(digest: string): boolean {
    return this.#lastUncompactedSpanDigest !== null && this.#lastUncompactedSpanDigest === digest;
  }

  beginIdleAbort(): AbortController {
    this.#activeIdleAbort?.abort();
    const ctrl = new AbortController();
    this.#activeIdleAbort = ctrl;
    return ctrl;
  }

  clearIdleAbort(ctrl: AbortController): void {
    if (this.#activeIdleAbort === ctrl) this.#activeIdleAbort = undefined;
  }

  abortIdle(): void {
    this.#activeIdleAbort?.abort();
  }

  markShuttingDown(): void {
    this.#shuttingDown = true;
    this.#activeIdleAbort?.abort();
  }

  enqueue(task: () => Promise<void>): Promise<void> {
    this.#chain = this.#chain.then(task, task);
    return this.#chain;
  }

  beginScope(params: {
    generation: number;
    memoryEpoch: number | undefined;
    triggerSignal?: AbortSignal;
    getLiveBranch: () => readonly SessionEntry[];
    getSessionMeta?: () => SessionEpochMeta;
    contextWindow?: number;
  }): ExtractionScope {
    return new ExtractionScope({
      controller: this,
      generation: params.generation,
      memoryEpoch: params.memoryEpoch,
      signals: [params.triggerSignal, this.#options.signal, this.#generationAbort.signal, this.#epochAbort.signal],
      getLiveBranch: params.getLiveBranch,
      getSessionMeta: params.getSessionMeta,
      contextWindow: params.contextWindow,
    });
  }

  // --- Lazy, bounded, sensitive-path-safe modified-path tracking (Review 5 Finding 15) ---

  onToolExecutionStart(event: { toolName?: string; toolCallId?: string; args?: unknown }): void {
    if (this.#config.version !== 2) return;
    const toolName = event.toolName;
    if (toolName === "read") {
      const rawPath = event.args && typeof event.args === "object" ? (event.args as { path?: unknown }).path : undefined;
      if (typeof rawPath === "string" && this.#config.projectRoot) {
        const canonical = canonicalizePathValue(rawPath, this.#config.projectRoot);
        if (canonical && !isSensitiveRelativePath(canonical) && !this.#knownReadBaselines.has(canonical)) {
          // Record lightweight stat metadata only (ZERO file reads, never sensitive paths).
          const statRes = inspectWorkspaceFileStat(canonical, this.#config.projectRoot);
          if (statRes.status !== "unhashable") {
            setBoundedInMap(this.#knownReadBaselines, canonical, statRes, MAX_KNOWN_WORKSPACE_PATHS);
          }
        }
      }
      return;
    }
    if (toolName === "write" || toolName === "edit") {
      const rawPath = event.args && typeof event.args === "object" ? (event.args as { path?: unknown }).path : undefined;
      if (typeof rawPath === "string") {
        const canonical = canonicalizePathValue(rawPath, this.#config.projectRoot);
        if (canonical) {
          addBoundedToSet(this.#observedToolModifiedPaths, canonical, MAX_TRACKED_MODIFIED_PATHS);
          this.#knownReadBaselines.delete(canonical);
        }
      }
      return;
    }
    if (toolName === "bash") {
      // ZERO filesystem calls on bash tool start/end (Review 5 Finding 15).
      // Collect only non-sensitive syntactic path hints in memory and resolve lazily at extraction/refresh time.
      this.#bashExecuted = true;
      if (!this.#config.projectRoot) return;
      const rawCmd =
        event.args && typeof event.args === "object" ? (event.args as { command?: unknown }).command : undefined;
      if (typeof rawCmd === "string" && rawCmd.trim()) {
        const { writeTargets, candidatePaths } = extractBashCommandPaths(rawCmd, this.#config.projectRoot);
        for (const target of writeTargets) {
          addBoundedToSet(this.#bashWriteTargets, target, MAX_TRACKED_BASH_PATHS);
        }
        for (const candidate of candidatePaths) {
          addBoundedToSet(this.#bashCandidatePaths, candidate, MAX_TRACKED_BASH_PATHS);
        }
      }
    }
  }

  onToolExecutionEnd(event: { toolName?: string; toolCallId?: string; result?: unknown; isError?: boolean }): void {
    if (this.#config.version !== 2) return;
    const toolName = event.toolName;
    if (toolName === "delegate_execution" || toolName === "apply_worktree_run") {
      const resObj =
        event.result && typeof event.result === "object"
          ? (event.result as { details?: unknown; content?: unknown })
          : {};
      for (const p of extractModifiedPathsFromToolResult(
        toolName,
        { ...resObj, isError: event.isError },
        this.#config.projectRoot,
      )) {
        addBoundedToSet(this.#observedToolModifiedPaths, p, MAX_TRACKED_MODIFIED_PATHS);
        this.#knownReadBaselines.delete(p);
      }
    }
  }

  /**
   * Lazily resolve which anchored or draft paths were modified by bash commands in this session,
   * using stat metadata recorded when files were read and command write/candidate hints.
   * Runs ONLY at extraction or anchor-refresh time (never on every bash call) and never reads
   * sensitive paths (Review 5 Finding 15).
   */
  resolveLazyBashModifiedPathsUnchecked(drafts?: readonly LedgerEntryDraft[]): void {
    if (this.#config.version !== 2 || !this.#bashExecuted || !this.#config.projectRoot) return;
    const projectRoot = this.#config.projectRoot;

    // 1. Explicit bash write targets (shell redirects / tee): mark modified if file exists or stat changed.
    for (const target of this.#bashWriteTargets) {
      if (
        this.#observedToolModifiedPaths.has(target) ||
        this.#branchModifiedPaths.has(target) ||
        isSensitiveRelativePath(target)
      ) {
        continue;
      }
      const baseline = this.#knownReadBaselines.get(target);
      const current = inspectWorkspaceFileStat(target, projectRoot);
      if (current.status === "stat" || (baseline && statsDiffer(baseline, current))) {
        addBoundedToSet(this.#observedToolModifiedPaths, target, MAX_TRACKED_MODIFIED_PATHS);
        this.#knownReadBaselines.delete(target);
      }
    }

    // 2. Collect anchored paths from current ledger AND incoming drafts.
    const existingAnchorHashes = new Map<string, Set<string>>();
    for (const entry of this.#ledger.nonSupersededEntries()) {
      for (const anchor of entry.anchors) {
        if (anchor.type !== "path" || !anchor.value || isSensitiveRelativePath(anchor.value)) continue;
        const set = existingAnchorHashes.get(anchor.value) ?? new Set<string>();
        if (anchor.contentSha256) set.add(anchor.contentSha256);
        existingAnchorHashes.set(anchor.value, set);
      }
    }
    const pathsToCheck = new Set<string>(existingAnchorHashes.keys());
    if (drafts) {
      for (const draft of drafts) {
        for (const anchor of draft.anchors) {
          if (anchor.type !== "path") continue;
          const canonical = canonicalizePathValue(anchor.value, projectRoot);
          if (canonical && !isSensitiveRelativePath(canonical)) {
            pathsToCheck.add(canonical);
          }
        }
      }
    }

    // 3. Compare only those paths against read stat baselines or bash command candidate hints.
    for (const relPath of pathsToCheck) {
      if (this.#observedToolModifiedPaths.has(relPath) || this.#branchModifiedPaths.has(relPath)) continue;
      const baseline = this.#knownReadBaselines.get(relPath);
      if (baseline) {
        const current = inspectWorkspaceFileStat(relPath, projectRoot);
        if (statsDiffer(baseline, current)) {
          addBoundedToSet(this.#observedToolModifiedPaths, relPath, MAX_TRACKED_MODIFIED_PATHS);
          this.#knownReadBaselines.delete(relPath);
          continue;
        }
      }
      if (this.#bashCandidatePaths.has(relPath)) {
        const hashes = existingAnchorHashes.get(relPath);
        if (hashes && hashes.size > 0) {
          const inspected = inspectWorkspaceFile(relPath, projectRoot);
          if (inspected.status === "hashed" && inspected.sha256 && [...hashes].some((h) => h !== inspected.sha256)) {
            addBoundedToSet(this.#observedToolModifiedPaths, relPath, MAX_TRACKED_MODIFIED_PATHS);
          }
        }
      }
    }
  }

  // --- Unchecked internal methods ONLY invoked by `ExtractionScope` after `assertValid()` (or inside `syncEpoch` rebuild) ---

  recordModifiedPathsUnchecked(branch: readonly SessionEntry[], messages?: readonly CompactionMessage[]): void {
    if (this.#config.version !== 2) return;
    for (const p of collectModifiedPathsFromSessionEntries(branch, this.#config.projectRoot)) {
      addBoundedToSet(this.#branchModifiedPaths, p, MAX_TRACKED_MODIFIED_PATHS);
    }
    if (messages) {
      for (const p of collectModifiedPathsFromMessages(messages, this.#config.projectRoot)) {
        addBoundedToSet(this.#branchModifiedPaths, p, MAX_TRACKED_MODIFIED_PATHS);
      }
    }
  }

  addExplicitModifiedPathUnchecked(rawPath: string): void {
    if (this.#config.version !== 2) return;
    const canonical = canonicalizePathValue(rawPath, this.#config.projectRoot);
    if (canonical) addBoundedToSet(this.#branchModifiedPaths, canonical, MAX_TRACKED_MODIFIED_PATHS);
  }

  preForgetCutoffEntryIdUnchecked(): string | null {
    return this.#preForgetCutoffEntryId;
  }

  cloneLedgerUnchecked(cap: number): ObservationLedger {
    return this.#ledger.clone({ maxTokens: cap });
  }

  snapshotModifiedPathsUnchecked(): Set<string> {
    const combined = new Set<string>(this.#branchModifiedPaths);
    for (const p of this.#observedToolModifiedPaths) combined.add(p);
    return combined;
  }

  nextExtractionEpochUnchecked(compactionIndex: number): number {
    return Math.max(this.#extractionEpoch + 1, compactionIndex);
  }

  applyCommittedDeltaUnchecked(params: {
    delta: LedgerDeltaRecord;
    cap: number;
    nextExtractionEpoch: number;
    isCompaction: boolean;
    shouldAppend: boolean;
    spanDigest?: string;
  }): void {
    this.#ledger.setMaxTokens(params.cap);
    this.#ledger.applyDelta(params.delta);
    this.#extractionEpoch = params.nextExtractionEpoch;
    if (params.isCompaction) {
      this.#cachedCompactionRender = undefined;
      if (params.spanDigest) {
        this.#lastUncompactedSpanDigest = params.spanDigest;
      }
    }
    if (params.shouldAppend) {
      try {
        this.#appendEntry(LEDGER_ENTRY_TYPE, params.delta);
      } catch {
        // Session context may be closed during shutdown teardown.
      }
    }
  }

  snapshotForPendingUnchecked() {
    return {
      activeEntries: this.#ledger.activeEntries(),
      nonSupersededEntries: this.#ledger.nonSupersededEntries(),
      hiddenWorkspaceIds: [...this.#ledger.hiddenWorkspaceIds()],
      supersededIds: this.#ledger.supersededIds(),
      outputDescriptions: this.#ledger.outputDescriptions(),
      extractionEpoch: this.#extractionEpoch,
      modifiedPaths: [...this.snapshotModifiedPathsUnchecked()],
    };
  }

  renderEntriesWithOutputs(
    entries: readonly LedgerEntry[],
    compactedOutputs?: ReturnType<typeof buildOutputIndex>["compactedAway"],
    contextWindow?: number,
    outputDescriptions?: Readonly<Record<string, string>>,
  ) {
    if (this.#config.version === 2) {
      return renderLedgerWithinBudget(entries, {
        version: 2,
        compactedOutputs: compactedOutputs ?? [],
        outputDescriptions: outputDescriptions ?? this.#ledger.outputDescriptions(),
        maxTokens: this.#effectiveMaxTokens(contextWindow),
        maxIndexedOutputs: this.#config.maxIndexedOutputs,
      });
    }
    return { text: this.#ledger.render(), includedOutputs: [] as ReturnType<typeof buildOutputIndex>["compactedAway"] };
  }

  emitExtractionUnchecked(params: {
    compactionIndex: number;
    reason: LedgerExtractionRecord["reason"];
    trigger: Exclude<LedgerExtractionTrigger, "pending">;
    usage: UsageSummary;
    started: number;
    condenserChunksDetected: boolean;
    outputIndex?: ReturnType<typeof buildOutputIndex>;
    contextWindow?: number;
    precision?: LedgerPrecisionTelemetry;
    delta?: LedgerDeltaRecord;
    activeCount?: number;
    supersededExternalIds?: string[];
    extractionRetries?: number;
    spansCarriedOver?: number;
    spansRecoveredViaCarryOver?: number;
    spansLost?: number;
    thinkingLevel?: ThinkingLevel;
    error?: string;
  }): void {
    if (!this.#config.onExtraction) return;
    const rendered = this.renderEntriesWithOutputs(
      this.#ledger.activeEntries(),
      params.outputIndex?.compactedAway,
      params.contextWindow,
    );
    this.#config.onExtraction({
      compactionIndex: params.compactionIndex,
      reason: params.reason,
      trigger: params.trigger,
      ...(params.thinkingLevel ? { thinkingLevel: params.thinkingLevel } : {}),
      usage: params.usage,
      entriesAdded: params.delta?.added.length ?? 0,
      entriesSuperseded: params.delta?.supersededIds.length ?? 0,
      entriesEvicted: params.delta?.evictedIds.length ?? 0,
      activeCount: params.activeCount ?? this.#ledger.activeEntries().length,
      renderedTokenEstimate: estimateLedgerTokens(rendered.text),
      renderedLedger: rendered.text,
      durationMs: Math.max(0, Math.round(performance.now() - params.started)),
      condenserChunksDetected: params.condenserChunksDetected,
      precision: params.precision ?? emptyPrecision(),
      watermarkEntryId: this.#ledger.watermarkEntryId,
      ...(params.delta ? { addedEntries: params.delta.added, evictedIds: params.delta.evictedIds } : {}),
      ...(params.supersededExternalIds ? { supersededExternalIds: params.supersededExternalIds } : {}),
      ...(this.#config.version === 2
        ? {
            indexedOutputsCompacted: params.outputIndex?.compactedAway.length ?? 0,
            indexedOutputsRendered: rendered.includedOutputs.length,
          }
        : {}),
      ...(params.extractionRetries ? { extractionRetries: params.extractionRetries } : {}),
      ...(params.spansCarriedOver ? { spansCarriedOver: params.spansCarriedOver } : {}),
      ...(params.spansRecoveredViaCarryOver ? { spansRecoveredViaCarryOver: params.spansRecoveredViaCarryOver } : {}),
      ...(params.spansLost ? { spansLost: params.spansLost } : {}),
      ...(params.error !== undefined ? { error: params.error } : {}),
    });
  }

  /**
   * Single epoch-synchronization rule (Invariant 1 / Findings 5, 14 & 19).
   * Always re-checks generation after every await and ALWAYS reads the live branch.
   */
  async syncEpoch(
    getLiveBranch: () => readonly SessionEntry[],
    contextWindow?: number,
    getSessionMeta?: () => SessionEpochMeta,
  ): Promise<number | undefined> {
    const myGen = this.#generation;
    const cap = this.#effectiveMaxTokens(contextWindow);
    if (cap > 0) this.#ledger.setMaxTokens(cap);

    if (!this.#options.memoryStore) {
      if (!this.#hydrated) {
        const branch = getLiveBranch();
        this.#ledger.rebuildFromSessionEntries(branch);
        this.#extractionEpoch = this.#ledger.epoch;
        this.#branchModifiedPaths.clear();
        this.recordModifiedPathsUnchecked(branch);
        this.#hydrated = true;
        this.#storeHydrated = true;
      }
      return undefined;
    }

    const { epoch: currentEpoch, lastForgetMs } = await this.#options.memoryStore.readEpochInfo("workspace");
    if (this.#generation !== myGen) return undefined;
    if (this.#observedMemoryEpoch !== undefined && currentEpoch < this.#observedMemoryEpoch) {
      return this.#observedMemoryEpoch;
    }

    const epochChanged = this.#observedMemoryEpoch !== undefined && this.#observedMemoryEpoch !== currentEpoch;
    if (!this.#hydrated || !this.#storeHydrated || epochChanged) {
      if (epochChanged) {
        // Immediately abort any in-flight extraction or idle call bound to the superseded epoch!
        this.#epochAbort.abort();
        this.#epochAbort = new AbortController();
        this.#activeIdleAbort?.abort();
        this.#observedToolModifiedPaths.clear();
        this.#knownReadBaselines.clear();
        this.#bashWriteTargets.clear();
        this.#bashCandidatePaths.clear();
        this.#bashExecuted = false;
        this.#lastUncompactedSpanDigest = null;
        this.#carriedSpan = null;
      }

      let state: Awaited<ReturnType<WorkspaceObservationStore["readSessionState"]>> | undefined;
      if (this.#config.observationStore && this.#config.sessionId) {
        const sessionState = await this.#config.observationStore.readSessionState(
          this.#config.sessionId,
          currentEpoch,
        );
        if (this.#generation !== myGen) return undefined;
        if (this.#observedMemoryEpoch !== undefined && this.#observedMemoryEpoch > currentEpoch) {
          return this.#observedMemoryEpoch;
        }
        state = sessionState;
      }

      // Always read the LIVE branch right before mutating shared state (Finding 5B).
      const branch = getLiveBranch();
      void getSessionMeta;
      const { sawStaleDelta, sawCurrentEpochDelta } = this.#ledger.rebuildFromSessionEntries(branch, currentEpoch);
      this.#extractionEpoch = this.#ledger.epoch;
      this.#cachedCompactionRender = undefined;
      this.#branchModifiedPaths.clear();
      this.recordModifiedPathsUnchecked(branch);

      let hasStoreWatermark = false;
      let recoveredFromStore: LedgerEntry[] = [];
      let recoveredHidden: string[] = [];
      let recoveredSuperseded: string[] = [];
      let recoveredOutputDescs: Record<string, string> | undefined;
      let recoveredWatermark: string | undefined;

      if (state) {
        const existingIds = new Set(this.#ledger.log().map((e) => e.id));
        if (
          state.allNonSupersededEntries.length > 0 ||
          state.hiddenWorkspaceIds.length > 0 ||
          state.supersededIds.length > 0 ||
          Object.keys(state.outputDescriptions).length > 0
        ) {
          recoveredFromStore = state.allNonSupersededEntries.filter((obs) => !existingIds.has(obs.id));
          const existingHidden = this.#ledger.hiddenWorkspaceIds();
          recoveredHidden = state.hiddenWorkspaceIds.filter((id) => !existingHidden.has(id));
          const existingSup = new Set(this.#ledger.supersededIds());
          recoveredSuperseded = state.supersededIds.filter((id) => !existingSup.has(id));
          const existingDescs = this.#ledger.outputDescriptions();
          const missingDescs = Object.entries(state.outputDescriptions).filter(([id]) => !(id in existingDescs));
          if (missingDescs.length > 0) recoveredOutputDescs = Object.fromEntries(missingDescs);

          this.#ledger.hydrateOwnEntries(state.allNonSupersededEntries, {
            supersededIds: state.supersededIds,
            hiddenWorkspaceIds: state.hiddenWorkspaceIds,
            outputDescriptions: state.outputDescriptions,
            sourceEpoch: state.sourceEpoch,
          });
          this.#extractionEpoch = Math.max(this.#extractionEpoch, this.#ledger.epoch);
        }

        // Monotonic branch-position watermark: pick the furthest committed watermark on `branch`.
        let bestIdx = this.#ledger.watermarkEntryId
          ? branch.findIndex((e) => e.id === this.#ledger.watermarkEntryId)
          : -1;
        let bestId = bestIdx >= 0 ? this.#ledger.watermarkEntryId : null;
        for (const wmId of state.watermarkEntryIds) {
          const idx = branch.findIndex((e) => e.id === wmId);
          if (idx >= 0) {
            hasStoreWatermark = true;
            if (idx > bestIdx) {
              bestIdx = idx;
              bestId = wmId;
              recoveredWatermark = wmId;
            }
          }
        }
        if (bestId && bestId !== this.#ledger.watermarkEntryId) {
          this.#ledger.setWatermarkEntryId(bestId);
        }
      }

      // Compute pre-forget cutoff strictly per active branch from `lastForgetMs` every time
      // (Review 5 Finding 8) — NEVER skipped because another branch carries a current-epoch
      // marker or pending file.
      const preForgetCutoffEntryId = computeBranchPreForgetCutoff({
        branch,
        currentEpoch,
        lastForgetMs,
        sawStaleDeltaOnBranch: sawStaleDelta,
        sawCurrentEpochDeltaOnBranch: sawCurrentEpochDelta,
        hasStoreWatermarkOnBranch: hasStoreWatermark,
        epochChanged,
      });

      let advancedPreForgetCutoff: string | undefined;
      if (preForgetCutoffEntryId) {
        const cutoffIdx = branch.findIndex((e) => e.id === preForgetCutoffEntryId);
        const prevCutoffIdx = this.#preForgetCutoffEntryId
          ? branch.findIndex((e) => e.id === this.#preForgetCutoffEntryId)
          : -1;
        if (cutoffIdx > prevCutoffIdx) {
          this.#preForgetCutoffEntryId = preForgetCutoffEntryId;
        }
        const currentWmIdx = this.#ledger.watermarkEntryId
          ? branch.findIndex((e) => e.id === this.#ledger.watermarkEntryId)
          : -1;
        if (cutoffIdx > currentWmIdx) {
          this.#ledger.setWatermarkEntryId(preForgetCutoffEntryId);
          advancedPreForgetCutoff = preForgetCutoffEntryId;
        }
      }

      const hasCurrentEpochRecordOnBranch = sawCurrentEpochDelta || hasStoreWatermark;
      if (
        !hasCurrentEpochRecordOnBranch ||
        advancedPreForgetCutoff !== undefined ||
        recoveredFromStore.length > 0 ||
        recoveredHidden.length > 0 ||
        recoveredSuperseded.length > 0 ||
        recoveredOutputDescs !== undefined ||
        recoveredWatermark !== undefined
      ) {
        if (this.#config.incremental) {
          const wm = advancedPreForgetCutoff ?? recoveredWatermark;
          try {
            this.#appendEntry(LEDGER_ENTRY_TYPE, {
              version: 1,
              epoch: this.#extractionEpoch,
              memoryEpoch: currentEpoch,
              added: recoveredFromStore,
              supersededIds: recoveredSuperseded,
              evictedIds: [],
              ...(recoveredHidden.length > 0 ? { hiddenWorkspaceIds: recoveredHidden } : {}),
              ...(recoveredOutputDescs ? { outputDescriptions: recoveredOutputDescs } : {}),
              ...(wm ? { watermarkEntryId: wm } : {}),
            } satisfies LedgerDeltaRecord);
          } catch {
            // Session context may be closed during shutdown.
          }
        }
      }

      this.#observedMemoryEpoch = currentEpoch;
      this.#hydrated = true;
      this.#storeHydrated = true;
    }
    return currentEpoch;
  }

  async drainOwnPendingIfPresent(
    contextWindow?: number,
    signal?: AbortSignal,
    budgetOverrideMs?: number,
  ): Promise<void> {
    if (!this.#config.observationStore || !this.#options.memoryStore || !this.#config.sessionId) return;
    if (!(await this.#config.observationStore.hasPendingFiles(this.#config.sessionId))) return;
    await drainPendingExtractions({
      complete: this.#config.complete,
      memoryStore: this.#options.memoryStore,
      observationStore: this.#config.observationStore,
      projectRoot: this.#config.projectRoot,
      version: this.#config.version,
      includeUserInstructions: this.#config.includeUserInstructions,
      maxTokens: this.#effectiveMaxTokens(contextWindow),
      maxEntries: this.#config.maxEntries,
      maxUserChars: this.#config.maxUserChars,
      recentObservationsMaxTokens: this.#config.recentMaxTokens,
      recentObservationsMaxEntries: this.#config.recentMaxEntries,
      carryPolicy: this.#config.carryPolicy,
      recentObservationsRecentSessions: this.#config.recentSessionsLimit,
      recentObservationsMaxAgeDays: this.#config.recentMaxAgeDays,
      budgetMs: budgetOverrideMs ?? this.#pendingDrainTimeoutMs,
      timeoutMs: this.#timeoutMs,
      maxAttempts: this.#maxPendingAttempts,
      maxUnknownAttempts: this.#maxUnknownPendingAttempts,
      sessionIdFilter: this.#config.sessionId,
      signal,
      onPendingEvent: this.#config.onPendingEvent,
      onExtraction: this.#config.onExtraction,
    });
    this.#storeHydrated = false;
  }

  /**
   * Authoritative pending-file precedence (Design change 2 / Finding 9):
   * Invoked exclusively via `ExtractionScope.resolveEffectiveWatermarkForSlice` after `assertValid()`.
   */
  async resolveEffectiveWatermarkForSliceUnchecked(
    branch: readonly SessionEntry[],
    currentEpoch: number | undefined,
  ): Promise<string | null> {
    let bestId = this.#ledger.watermarkEntryId;
    let bestIdx = bestId ? branch.findIndex((e) => e.id === bestId) : -1;
    if (bestIdx < 0) bestId = null;
    if (this.#preForgetCutoffEntryId) {
      const cutoffIdx = branch.findIndex((e) => e.id === this.#preForgetCutoffEntryId);
      if (cutoffIdx > bestIdx) {
        bestIdx = cutoffIdx;
        bestId = this.#preForgetCutoffEntryId;
      }
    }

    if (this.#config.observationStore && this.#config.sessionId && currentEpoch !== undefined) {
      // Read `pending/` FIRST and `observations.jsonl` SECOND (strict reverse of drainer's
      // commit-then-unlink order) so a concurrent drainer finishing between `syncEpoch` and slice
      // can never slip through a TOCTOU gap.
      const pending = await this.#config.observationStore.listPendingExtractions({
        currentEpoch,
        sessionId: this.#config.sessionId,
      });
      for (const { record } of pending) {
        const pLast = record.lastEntryId ?? record.watermarkEntryId ?? null;
        if (!pLast) continue;
        const pIdx = branch.findIndex((e) => e.id === pLast);
        if (pIdx > bestIdx) {
          bestIdx = pIdx;
          bestId = pLast;
        }
      }
      const storeState = await this.#config.observationStore.readSessionState(this.#config.sessionId, currentEpoch);
      for (const wmId of storeState.watermarkEntryIds) {
        const idx = branch.findIndex((e) => e.id === wmId);
        if (idx > bestIdx) {
          bestIdx = idx;
          bestId = wmId;
        }
      }
    }
    return bestId;
  }

  renderCompactionSummaryBlock(params: {
    branch: readonly SessionEntry[];
    messages: readonly { role: string; toolCallId?: unknown }[];
    currentEpoch: number | undefined;
    contextWindow?: number;
    outputIndexThresholdChars: number;
  }): string {
    const cap = this.#effectiveMaxTokens(params.contextWindow);
    if (cap <= 0) return "";
    let latestCompactionIdx = -1;
    for (let i = params.branch.length - 1; i >= 0; i -= 1) {
      if (params.branch[i]!.type === "compaction") {
        latestCompactionIdx = i;
        break;
      }
    }
    const compactionEntryId = latestCompactionIdx >= 0 ? params.branch[latestCompactionIdx]!.id : "";

    if (
      compactionEntryId &&
      this.#cachedCompactionRender?.compactionEntryId === compactionEntryId &&
      this.#cachedCompactionRender.memoryEpoch === params.currentEpoch &&
      this.#cachedCompactionRender.cap === cap
    ) {
      return this.#cachedCompactionRender.text;
    }

    let entriesForSummary: LedgerEntry[];
    let descriptionsForSummary: Record<string, string>;
    if (latestCompactionIdx >= 0) {
      const snapshotLedger = new ObservationLedger({
        version: this.#config.version,
        projectRoot: this.#config.projectRoot,
        idPrefix: this.#config.idPrefix,
        maxTokens: cap,
        maxEntries: this.#config.maxEntries,
        maxIndexedOutputs: this.#config.maxIndexedOutputs,
      });
      snapshotLedger.rebuildFromSessionEntries(params.branch.slice(0, latestCompactionIdx), params.currentEpoch);
      entriesForSummary = snapshotLedger.activeEntries();
      descriptionsForSummary = snapshotLedger.outputDescriptions();
    } else {
      entriesForSummary = this.#ledger.activeEntries();
      descriptionsForSummary = this.#ledger.outputDescriptions();
    }

    let rendered: string;
    if (this.#config.version === 2) {
      const activeToolCallIds = new Set<string>();
      for (const msg of params.messages) {
        if (msg.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId) {
          activeToolCallIds.add(msg.toolCallId);
        }
      }
      const indexBranch = latestCompactionIdx >= 0 ? params.branch.slice(0, latestCompactionIdx + 1) : params.branch;
      const outputIndex = buildOutputIndex(indexBranch, {
        thresholdChars: params.outputIndexThresholdChars,
        activeToolCallIds,
      });
      rendered = this.renderEntriesWithOutputs(
        entriesForSummary,
        outputIndex.compactedAway,
        params.contextWindow,
        descriptionsForSummary,
      ).text;
    } else {
      rendered = renderLedger(entriesForSummary, { version: 1 });
    }

    if (compactionEntryId) {
      this.#cachedCompactionRender = { compactionEntryId, memoryEpoch: params.currentEpoch, cap, text: rendered };
    }
    return rendered;
  }
}

function safeLiveBranchGetter(
  ctx: { sessionManager?: { getBranch?: () => SessionEntry[] } } | undefined,
  fallback: readonly SessionEntry[],
): () => readonly SessionEntry[] {
  return () => {
    try {
      const live = ctx?.sessionManager?.getBranch?.();
      if (Array.isArray(live)) return live;
    } catch {
      // SessionManager may be torn down during shutdown.
    }
    return fallback;
  };
}

function safeSessionMetaGetter(
  ctx:
    | {
        sessionManager?: {
          getEntries?: () => SessionEntry[];
          getHeader?: () => { timestamp?: string } | null | undefined;
        };
      }
    | undefined,
): () => SessionEpochMeta {
  return () => {
    let allEntries: readonly SessionEntry[] | undefined;
    let headerTimestamp: string | undefined;
    try {
      const entries = ctx?.sessionManager?.getEntries?.();
      if (Array.isArray(entries)) allEntries = entries;
    } catch {
      // SessionManager may be torn down during shutdown.
    }
    try {
      const header = ctx?.sessionManager?.getHeader?.();
      if (header && typeof header.timestamp === "string") headerTimestamp = header.timestamp;
    } catch {
      // SessionManager may be torn down during shutdown.
    }
    return { allEntries, headerTimestamp };
  };
}

function isGrepScopedToRegularFile(rawPath: unknown, baseDir: string | undefined): boolean {
  if (typeof rawPath !== "string" || rawPath.length === 0) return false;
  try {
    const resolved = resolveToolPathLikePi(baseDir ?? process.cwd(), rawPath);
    return statSync(resolved).isFile();
  } catch {
    return false;
  }
}

/** Pi extension implementing the observation ledger across compactions and session boundaries. */
export function createLedgerExtension(options: LedgerExtensionOptions): ExtensionFactory {
  const version: LedgerVersion = options.version ?? 1;
  const resolveMaxSpanChars = (): number => {
    const resolved = options.resolveMaxSpanChars?.();
    return typeof resolved === "number" && Number.isFinite(resolved) && resolved > 0
      ? Math.floor(resolved)
      : DEFAULT_SPAN_MAX_CHARS;
  };
  const baseMaxTokens = options.maxTokens ?? DEFAULT_LEDGER_MAX_TOKENS;
  const maxEntries = options.maxEntries ?? DEFAULT_LEDGER_MAX_ENTRIES;
  const recentMaxTokens = options.recentObservationsMaxTokens ?? DEFAULT_RECENT_OBSERVATIONS_MAX_TOKENS;
  const recentMaxEntries = options.recentObservationsMaxEntries ?? DEFAULT_RECENT_OBSERVATIONS_MAX_ENTRIES;
  const carryPolicy: CarryPolicy = options.carryPolicy ?? "workspace-only";
  const outputIndexThresholdChars = options.outputIndexThresholdChars ?? DEFAULT_OUTPUT_INDEX_THRESHOLD_CHARS;
  const maxIndexedOutputs = options.maxIndexedOutputs ?? DEFAULT_MAX_INDEXED_OUTPUTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LEDGER_TIMEOUT_MS;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_LEDGER_SHUTDOWN_TIMEOUT_MS;
  const pendingDrainTimeoutMs = options.pendingDrainTimeoutMs ?? DEFAULT_PENDING_DRAIN_BUDGET_MS;
  const maxPendingAttempts = options.maxPendingAttempts ?? DEFAULT_MAX_PENDING_ATTEMPTS;
  const maxUnknownPendingAttempts = options.maxUnknownPendingAttempts ?? DEFAULT_MAX_UNKNOWN_PENDING_ATTEMPTS;
  const includeUserInstructions = options.includeUserInstructions ?? false;
  const incremental = options.incremental ?? false;
  const incrementalThresholdChars = options.incrementalThresholdChars ?? DEFAULT_INCREMENTAL_THRESHOLD_CHARS;
  const track = options.track ?? (<T>(promise: Promise<T>): Promise<T> => promise);
  const observationStore = options.observationStore;
  const idPrefix = options.sessionId ? formatSessionLedgerPrefix(options.sessionId) : "L";

  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`timeoutMs must be a positive integer, got ${timeoutMs}`);
  }
  if (!Number.isInteger(shutdownTimeoutMs) || shutdownTimeoutMs <= 0) {
    throw new Error(`shutdownTimeoutMs must be a positive integer, got ${shutdownTimeoutMs}`);
  }

  const effectiveMaxTokens = (contextWindow?: number): number => {
    if (options.isEnabled?.() === false) return 0;
    if (options.resolveMaxTokens) {
      const resolved = options.resolveMaxTokens(contextWindow);
      if (typeof resolved === "number" && Number.isFinite(resolved)) {
        if (resolved <= 0) return 0;
        if (Number.isInteger(resolved)) return resolved;
      }
    }
    return baseMaxTokens;
  };

  const config: ScopedLedgerConfig = {
    version,
    complete: options.complete,
    projectRoot: options.projectRoot,
    resolveMaxSpanChars,
    maxUserChars: options.maxUserChars,
    maxEntries,
    recentMaxTokens,
    recentMaxEntries,
    carryPolicy,
    recentSessionsLimit: options.recentObservationsRecentSessions,
    recentMaxAgeDays: options.recentObservationsMaxAgeDays,
    maxIndexedOutputs,
    includeUserInstructions,
    incremental,
    sessionId: options.sessionId,
    idPrefix,
    memoryStore: options.memoryStore,
    observationStore,
    onExtraction: options.onExtraction,
    onPendingEvent: options.onPendingEvent,
    onBeforeExtractionStep: options.onBeforeExtractionStep,
  };

  return (pi) => {
    const controller = new LedgerStateController({
      options,
      config,
      baseMaxTokens,
      effectiveMaxTokens,
      pendingDrainTimeoutMs,
      timeoutMs,
      maxPendingAttempts,
      maxUnknownPendingAttempts,
      appendEntry: (customType, data) => pi.appendEntry(customType, data),
    });

    options.registerInvalidateHydration?.(() => controller.invalidateStoreHydration());

    let disabledNotified = false;
    let recallDeactivatedByBudget = false;
    const syncModelBudget = (contextWindow?: number): number => {
      const cap = controller.effectiveMaxTokens(contextWindow);
      const canToggle = version === 2 && typeof pi.getActiveTools === "function" && typeof pi.setActiveTools === "function";
      if (cap <= 0) {
        if (canToggle && pi.getActiveTools().includes(RECALL_OUTPUT_TOOL_NAME)) {
          pi.setActiveTools(pi.getActiveTools().filter((name) => name !== RECALL_OUTPUT_TOOL_NAME));
          recallDeactivatedByBudget = true;
        }
        if (!disabledNotified && options.isEnabled?.() !== false) {
          disabledNotified = true;
          options.onDisabled?.({
            reason: "Usable context window is below the minimum ledger threshold; observation ledger and recall_output disabled.",
            ...(contextWindow !== undefined ? { contextWindow } : {}),
          });
        }
        return 0;
      }
      disabledNotified = false;
      if (recallDeactivatedByBudget && canToggle) {
        const active = pi.getActiveTools();
        if (!active.includes(RECALL_OUTPUT_TOOL_NAME)) pi.setActiveTools([...active, RECALL_OUTPUT_TOOL_NAME]);
        recallDeactivatedByBudget = false;
      }
      return cap;
    };
    options.registerSyncBudget?.(syncModelBudget);

    if (version === 2) {
      const sharedOutputIndex = createIncrementalOutputIndex({
        thresholdChars: outputIndexThresholdChars,
      });
      pi.registerTool(
        createRecallOutputTool({
          thresholdChars: outputIndexThresholdChars,
          outputIndex: sharedOutputIndex,
          onRecallOutput: options.onRecallOutput,
        }),
      );

      pi.on("tool_result", (event, ctx) => {
        if (event.toolName !== "grep" || event.isError) return;
        if (syncModelBudget(ctx?.model?.contextWindow) <= 0) return;
        const originalText = contentText(event.content, "");
        if (originalText.trim() !== "No matches found") return;
        if (!ctx?.sessionManager?.getBranch) return;

        const input = event.input as
          | { pattern?: unknown; ignoreCase?: unknown; literal?: unknown; path?: unknown }
          | undefined;
        const baseDir =
          options.projectRoot ??
          (typeof (ctx as { cwd?: unknown } | undefined)?.cwd === "string"
            ? (ctx as { cwd: string }).cwd
            : undefined);
        if (isGrepScopedToRegularFile(input?.path, baseDir)) return;

        const pattern = typeof input?.pattern === "string" ? input.pattern : "";
        const index = sharedOutputIndex.getIndex(ctx.sessionManager.getBranch());
        const fallthrough = grepFallthroughFromIndex(index, {
          pattern,
          ignoreCase: input?.ignoreCase === true,
          literal: input?.literal === true,
        });
        options.onGrepFallthrough?.(fallthrough.record);
        if (!fallthrough.matched) return;
        return {
          content: [{ type: "text" as const, text: `${originalText}\n\n${fallthrough.text}` }],
        };
      });
    }

    pi.on("tool_execution_start", (event) => {
      controller.onToolExecutionStart(event as { toolName?: string; toolCallId?: string; args?: unknown });
    });

    pi.on("tool_execution_end", (event) => {
      controller.onToolExecutionEnd(
        event as { toolName?: string; toolCallId?: string; result?: unknown; isError?: boolean },
      );
    });

    pi.on("session_start", async (_event, ctx) => {
      controller.startNewGeneration();
      syncModelBudget(ctx?.model?.contextWindow);
      // Startup session-note reconciliation runs once in `runtime.ts` before pending drain and
      // consolidation (Review 5 Finding 12); avoid duplicate reconciliation here.
      await controller.syncEpoch(() => ctx.sessionManager.getBranch(), ctx?.model?.contextWindow, safeSessionMetaGetter(ctx));
    });
    pi.on("model_select", (event) => { syncModelBudget(event?.model?.contextWindow); });
    pi.on("before_agent_start", (_event, ctx) => { syncModelBudget(ctx?.model?.contextWindow); });
    pi.on("session_compact", () => { controller.onSessionCompact(); });
    pi.on("session_tree", async (_event, ctx) => {
      controller.startNewGeneration();
      syncModelBudget(ctx?.model?.contextWindow);
      await controller.syncEpoch(() => ctx.sessionManager.getBranch(), ctx?.model?.contextWindow, safeSessionMetaGetter(ctx));
    });
    pi.on("input", async (_event, ctx) => {
      syncModelBudget(ctx?.model?.contextWindow);
      if (options.memoryStore && ctx?.sessionManager) {
        await controller.syncEpoch(() => ctx.sessionManager.getBranch(), ctx?.model?.contextWindow, safeSessionMetaGetter(ctx));
      }
    });

    pi.on("agent_settled", (_event, ctx) => {
      if (!incremental || controller.shuttingDown || syncModelBudget(ctx?.model?.contextWindow) <= 0) return;
      const fallbackBranch = ctx.sessionManager.getBranch();
      const getLiveBranch = safeLiveBranchGetter(ctx, fallbackBranch);
      const getSessionMeta = safeSessionMetaGetter(ctx);
      const contextWindow = ctx.model?.contextWindow;
      const myGeneration = controller.generation;
      const idleAbort = controller.beginIdleAbort();
      const emitIdleError = (scope: ExtractionScope, error: unknown): void => {
        scope.emitExtractionRecord({
          compactionIndex: 0,
          reason: "idle",
          trigger: "idle",
          usage: extractUsageFromError(error),
          started: performance.now(),
          condenserChunksDetected: false,
          error: sanitizeErrorMessage(error),
          allowAfterEpochConflict: true,
        });
      };

      void track(
        controller
          .enqueue(async () => {
            if (controller.shuttingDown || !controller.isGenerationCurrent(myGeneration) || idleAbort.signal.aborted) {
              return;
            }
            let currentEpoch: number | undefined;
            try {
              const mergedIdle = mergeSignals(idleAbort.signal, options.signal);
              try {
                await controller.drainOwnPendingIfPresent(contextWindow, mergedIdle.signal);
              } finally {
                mergedIdle.dispose();
              }
              if (controller.shuttingDown || !controller.isGenerationCurrent(myGeneration) || idleAbort.signal.aborted) {
                return;
              }
              currentEpoch = await controller.syncEpoch(getLiveBranch, contextWindow, getSessionMeta);
              if (controller.shuttingDown || !controller.isGenerationCurrent(myGeneration) || idleAbort.signal.aborted) {
                return;
              }
            } catch (error) {
              const errScope = controller.beginScope({
                generation: myGeneration,
                memoryEpoch: controller.observedMemoryEpoch,
                triggerSignal: idleAbort.signal,
                getLiveBranch,
                getSessionMeta,
                contextWindow,
              });
              try {
                if (error instanceof MemoryConflictError) {
                  await errScope.recoverFromEpochConflict();
                } else {
                  emitIdleError(errScope, error);
                }
              } finally {
                errScope.dispose();
              }
              return;
            }

            const scope = controller.beginScope({
              generation: myGeneration,
              memoryEpoch: currentEpoch,
              triggerSignal: idleAbort.signal,
              getLiveBranch,
              getSessionMeta,
              contextWindow,
            });
            let handedOffToExecute = false;
            try {
              if (controller.shuttingDown || !scope.stillValid()) return;
              const liveBranch = getLiveBranch();
              scope.recordModifiedPaths(liveBranch);
              await scope.refreshOwnAnchorHashes();
              if (controller.shuttingDown) return;

              const watermarkFrom = await scope.resolveEffectiveWatermarkForSlice(liveBranch);
              if (controller.shuttingDown) return;

              const slice = sliceBranchMessagesAfterWatermark(liveBranch, watermarkFrom);
              if (slice.messages.length === 0 || slice.lastEntryId === null) return;
              scope.recordModifiedPaths(liveBranch, slice.messages);
              const outputIdsByToolCallId =
                version === 2 ? buildOutputIdsMap(liveBranch, outputIndexThresholdChars).outputIdsByToolCallId : undefined;

              handedOffToExecute = true;
              await executeScopedExtraction(scope, config, {
                trigger: "idle",
                reason: "idle",
                compactionIndex: 0,
                spanMessages: slice.messages,
                firstEntryId: slice.firstEntryId,
                lastEntryId: slice.lastEntryId,
                targetWatermarkEntryId: slice.lastEntryId,
                watermarkIndex: slice.lastEntryIndex,
                outputIdsByToolCallId,
                callTimeoutMs: timeoutMs,
                cap: controller.effectiveMaxTokens(contextWindow),
                minCharsThreshold: incrementalThresholdChars,
                writePendingOnFailure: false,
              });
            } catch (error) {
              if (handedOffToExecute || error instanceof StaleExtractionScopeError) return;
              if (error instanceof MemoryConflictError) {
                await scope.recoverFromEpochConflict();
                return;
              }
              emitIdleError(scope, error);
            } finally {
              if (!handedOffToExecute) scope.dispose();
            }
          })
          .finally(() => {
            controller.clearIdleAbort(idleAbort);
          }),
      );
    });

    pi.on("session_before_compact", async (event, ctx) => {
      const contextWindow = ctx?.model?.contextWindow;
      const cap = syncModelBudget(contextWindow);
      if (cap <= 0) return;
      const compactionIndex = event.branchEntries.filter((e) => e.type === "compaction").length + 1;
      const myGeneration = controller.generation;
      const getLiveBranch = safeLiveBranchGetter(ctx, event.branchEntries);
      const getSessionMeta = safeSessionMetaGetter(ctx);
      const started = performance.now();

      const emitCompactionError = (error: unknown, scope?: ExtractionScope): void => {
        const errMsg = sanitizeErrorMessage(error);
        const usage = extractUsageFromError(error);
        if (scope) {
          scope.emitExtractionRecord({
            compactionIndex,
            reason: event.reason,
            trigger: "compaction",
            usage,
            started,
            condenserChunksDetected: false,
            error: errMsg,
            allowAfterEpochConflict: true,
          });
          return;
        }
        if (controller.isGenerationCurrent(myGeneration)) {
          controller.emitExtractionUnchecked({
            compactionIndex,
            reason: event.reason,
            trigger: "compaction",
            usage,
            started,
            condenserChunksDetected: false,
            contextWindow,
            error: errMsg,
          });
        }
      };

      // Bound pre-call setup (waiting on prior chain tasks, pending drain, syncEpoch, store reads)
      // to `deadlineMs` so pre-extraction stalls never block compaction or start late model calls.
      // Once local preparation finishes, `preCallTimer` is cleared and `MemoryRunner` becomes the
      // sole timeout authority for the remaining budget.
      const deadlineMs = started + timeoutMs;
      const preCallTimeout = new AbortController();
      let preCallTimer: NodeJS.Timeout | undefined = setTimeout(() => preCallTimeout.abort(), timeoutMs);
      preCallTimer.unref?.();
      const disarmPreCallTimeout = (): void => {
        if (preCallTimer) {
          clearTimeout(preCallTimer);
          preCallTimer = undefined;
        }
      };
      const boundedSignal = mergeSignals(event.signal, preCallTimeout.signal);

      try {
        controller.abortIdle();
        if ((await waitForPromiseOrAbort(controller.chain, boundedSignal.signal)) || boundedSignal.signal?.aborted) {
          if (preCallTimeout.signal.aborted && !event.signal?.aborted) {
            emitCompactionError(new LedgerTimeoutError(`Ledger extraction timed out after ${timeoutMs}ms`));
          }
          return;
        }

        const task = controller.enqueue(async () => {
          const preCallSignal = mergeSignals(event.signal, preCallTimeout.signal);
          try {
            if (event.signal?.aborted || !controller.isGenerationCurrent(myGeneration)) return;
            if (preCallTimeout.signal.aborted || performance.now() >= deadlineMs) {
              emitCompactionError(new LedgerTimeoutError(`Ledger extraction timed out after ${timeoutMs}ms`));
              return;
            }
            let currentEpoch: number | undefined;
            try {
              const mergedCompact = mergeSignals(preCallSignal.signal, options.signal);
              try {
                await controller.drainOwnPendingIfPresent(contextWindow, mergedCompact.signal);
              } finally {
                mergedCompact.dispose();
              }
              if (event.signal?.aborted || !controller.isGenerationCurrent(myGeneration)) return;
              if (preCallTimeout.signal.aborted || performance.now() >= deadlineMs) {
                emitCompactionError(new LedgerTimeoutError(`Ledger extraction timed out after ${timeoutMs}ms`));
                return;
              }
              currentEpoch = await controller.syncEpoch(getLiveBranch, contextWindow, getSessionMeta);
              if (event.signal?.aborted || !controller.isGenerationCurrent(myGeneration)) return;
              if (preCallTimeout.signal.aborted || performance.now() >= deadlineMs) {
                emitCompactionError(new LedgerTimeoutError(`Ledger extraction timed out after ${timeoutMs}ms`));
                return;
              }
            } catch (error) {
              if (error instanceof MemoryConflictError) {
                if (controller.isGenerationCurrent(myGeneration)) {
                  await controller.syncEpoch(getLiveBranch, contextWindow, getSessionMeta);
                }
                emitCompactionError(error);
                return;
              }
              emitCompactionError(error);
              return;
            }

            const scope = controller.beginScope({
              generation: myGeneration,
              memoryEpoch: currentEpoch,
              triggerSignal: event.signal,
              getLiveBranch,
              getSessionMeta,
              contextWindow,
            });
            let handedOffToExecute = false;
            try {
              if (!scope.stillValid()) return;
              const watermarkFrom = await scope.resolveEffectiveWatermarkForSlice(event.branchEntries);
              const preForgetCutoff = scope.preForgetCutoffEntryId();

              const hasCut =
                Boolean(event.preparation.firstKeptEntryId) &&
                event.branchEntries.some((e) => e.id === event.preparation.firstKeptEntryId);

              let spanMessages: CompactionMessage[];
              let firstEntryId: string | null = null;
              let lastEntryId: string | null = null;
              let targetWatermarkEntryId: string | null = null;
              let watermarkIndex: number | undefined;
              let spanDigest: string | undefined;
              let spanEntryIds: Set<string> | undefined;

              if (incremental && hasCut) {
                const slice = sliceBranchMessagesAfterWatermark(
                  event.branchEntries,
                  watermarkFrom,
                  event.preparation.firstKeptEntryId,
                );
                spanMessages = slice.messages;
                firstEntryId = slice.firstEntryId;
                lastEntryId = slice.lastEntryId;
                targetWatermarkEntryId = slice.lastEntryId;
                watermarkIndex = slice.lastEntryIndex;
              } else if (hasCut) {
                const compactionStartIdx = findCompactionSpanStartIndex(event.branchEntries);
                const uncompactedWm = findUncompactedWatermarkOnBranch(event.branchEntries, currentEpoch);
                const uncompactedIdx =
                  uncompactedWm !== null ? event.branchEntries.findIndex((e) => e.id === uncompactedWm) : -1;
                const preForgetIdx =
                  preForgetCutoff !== null ? event.branchEntries.findIndex((e) => e.id === preForgetCutoff) : -1;

                if (uncompactedIdx >= 0 || preForgetIdx >= compactionStartIdx) {
                  const effectiveWm = preForgetIdx >= uncompactedIdx ? preForgetCutoff : uncompactedWm;
                  const boundedSlice = sliceBranchMessagesAfterWatermark(
                    event.branchEntries,
                    effectiveWm,
                    event.preparation.firstKeptEntryId,
                    compactionStartIdx,
                  );
                  if (boundedSlice.messages.length === 0) {
                    scope.emitExtractionRecord({
                      compactionIndex,
                      reason: event.reason,
                      trigger: "compaction",
                      usage: { ...EMPTY_USAGE },
                      started,
                      condenserChunksDetected: false,
                    });
                    return;
                  }
                  spanMessages = boundedSlice.messages;
                  firstEntryId = boundedSlice.firstEntryId;
                  lastEntryId = boundedSlice.lastEntryId;
                  targetWatermarkEntryId = boundedSlice.lastEntryId;
                  watermarkIndex = boundedSlice.lastEntryIndex;
                  spanEntryIds = new Set(boundedSlice.entryIds);
                } else {
                  const fullCutSlice = sliceBranchMessagesAfterWatermark(
                    event.branchEntries,
                    null,
                    event.preparation.firstKeptEntryId,
                    compactionStartIdx,
                  );
                  spanMessages = [
                    ...(event.preparation.messagesToSummarize as CompactionMessage[]),
                    ...(event.preparation.turnPrefixMessages as CompactionMessage[]),
                  ];
                  firstEntryId = fullCutSlice.firstEntryId;
                  lastEntryId = fullCutSlice.lastEntryId;
                  targetWatermarkEntryId = fullCutSlice.lastEntryId;
                  watermarkIndex = fullCutSlice.lastEntryIndex;
                  spanEntryIds = new Set(fullCutSlice.entryIds);
                }
              } else {
                const preForgetIdx =
                  preForgetCutoff !== null ? event.branchEntries.findIndex((e) => e.id === preForgetCutoff) : -1;
                if (preForgetIdx >= 0) {
                  const afterCutoff = sliceBranchMessagesAfterWatermark(event.branchEntries, preForgetCutoff);
                  if (afterCutoff.messages.length === 0) {
                    scope.emitExtractionRecord({
                      compactionIndex,
                      reason: event.reason,
                      trigger: "compaction",
                      usage: { ...EMPTY_USAGE },
                      started,
                      condenserChunksDetected: false,
                    });
                    return;
                  }
                  spanMessages = afterCutoff.messages;
                } else {
                  spanMessages = [
                    ...(event.preparation.messagesToSummarize as CompactionMessage[]),
                    ...(event.preparation.turnPrefixMessages as CompactionMessage[]),
                  ];
                }
                spanDigest = computeSpanMessagesDigest(spanMessages);
                if (controller.matchesLastUncompactedSpanDigest(spanDigest)) {
                  scope.emitExtractionRecord({
                    compactionIndex,
                    reason: event.reason,
                    trigger: "compaction",
                    usage: { ...EMPTY_USAGE },
                    started,
                    condenserChunksDetected: false,
                  });
                  return;
                }
              }

              let outputIndex: ReturnType<typeof buildOutputIndex> | undefined;
              let outputIdsByToolCallId: Map<string, string> | undefined;
              if (version === 2) {
                scope.recordModifiedPaths(event.branchEntries, spanMessages);
                for (const rawPath of [...event.preparation.fileOps.written, ...event.preparation.fileOps.edited]) {
                  scope.addExplicitModifiedPath(rawPath);
                }
                ({ outputIndex, outputIdsByToolCallId } = buildOutputIdsMap(
                  event.branchEntries,
                  outputIndexThresholdChars,
                  event.preparation.firstKeptEntryId,
                ));
              }

              if (event.signal?.aborted) return;
              handedOffToExecute = true;
              await executeScopedExtraction(scope, config, {
                trigger: "compaction",
                reason: event.reason,
                compactionIndex,
                spanMessages,
                firstEntryId,
                lastEntryId,
                targetWatermarkEntryId,
                watermarkIndex,
                outputIndex,
                outputIdsByToolCallId,
                callTimeoutMs: timeoutMs,
                deadlineMs,
                preCallSignal: preCallTimeout.signal,
                totalTimeoutMs: timeoutMs,
                onBeforeModelCall: disarmPreCallTimeout,
                cap,
                writePendingOnFailure: false,
                allowCarryOver: !(incremental && hasCut),
                spanDigest,
                spanEntryIds,
              });
            } catch (error) {
              if (handedOffToExecute || error instanceof StaleExtractionScopeError) return;
              if (error instanceof MemoryConflictError) {
                await scope.recoverFromEpochConflict();
                emitCompactionError(error, scope);
                return;
              }
              emitCompactionError(error, scope);
            } finally {
              if (!handedOffToExecute) scope.dispose();
            }
          } finally {
            preCallSignal.dispose();
          }
        });

        await waitForPromiseOrAbort(task, boundedSignal.signal);
      } finally {
        disarmPreCallTimeout();
        boundedSignal.dispose();
      }
    });

    pi.on("session_shutdown", (_event, ctx) => {
      controller.clearCarriedSpan();
      if (!incremental || syncModelBudget(ctx?.model?.contextWindow) <= 0) return;
      const fallbackBranch = ctx.sessionManager.getBranch();
      const getLiveBranch = safeLiveBranchGetter(ctx, fallbackBranch);
      const getSessionMeta = safeSessionMetaGetter(ctx);
      const contextWindow = ctx.model?.contextWindow;
      const myGeneration = controller.generation;
      const shutdownStarted = performance.now();
      controller.markShuttingDown();

      const emitShutdownError = (error: unknown, scope?: ExtractionScope): void => {
        const errMsg = sanitizeErrorMessage(error);
        const usage = extractUsageFromError(error);
        if (scope) {
          scope.emitExtractionRecord({
            compactionIndex: 0,
            reason: "shutdown",
            trigger: "shutdown",
            usage,
            started: shutdownStarted,
            condenserChunksDetected: false,
            error: errMsg,
            allowAfterEpochConflict: true,
          });
          return;
        }
        if (controller.isGenerationCurrent(myGeneration)) {
          controller.emitExtractionUnchecked({
            compactionIndex: 0,
            reason: "shutdown",
            trigger: "shutdown",
            usage,
            started: shutdownStarted,
            condenserChunksDetected: false,
            contextWindow,
            error: errMsg,
          });
        }
      };

      const runShutdownBody = async (): Promise<void> => {
        if (!controller.isGenerationCurrent(myGeneration)) return;
        let currentEpoch: number | undefined;
        try {
          // Drain own pending tail before slicing so resumed sessions never overlap their pending file (Finding 9).
          const drainBudget = Math.max(50, Math.min(pendingDrainTimeoutMs, Math.floor(shutdownTimeoutMs / 2)));
          await controller.drainOwnPendingIfPresent(contextWindow, options.signal, drainBudget);
          if (!controller.isGenerationCurrent(myGeneration)) return;
          currentEpoch = await controller.syncEpoch(getLiveBranch, contextWindow, getSessionMeta);
        } catch (error) {
          if (error instanceof MemoryConflictError) {
            if (controller.isGenerationCurrent(myGeneration)) {
              await controller.syncEpoch(getLiveBranch, contextWindow, getSessionMeta);
            }
            emitShutdownError(error);
            return;
          }
          emitShutdownError(error);
          return;
        }
        if (!controller.isGenerationCurrent(myGeneration)) return;

        const scope = controller.beginScope({
          generation: myGeneration,
          memoryEpoch: currentEpoch,
          getLiveBranch,
          getSessionMeta,
          contextWindow,
        });
        let handedOffToExecute = false;
        try {
          if (!scope.stillValid()) return;
          const liveBranch = getLiveBranch();
          scope.recordModifiedPaths(liveBranch);
          const watermarkFrom = await scope.resolveEffectiveWatermarkForSlice(liveBranch);

          const slice = sliceBranchMessagesAfterWatermark(liveBranch, watermarkFrom);
          if (slice.messages.length > 0 && slice.lastEntryId !== null) {
            scope.recordModifiedPaths(liveBranch, slice.messages);
            const outputIdsByToolCallId =
              version === 2 ? buildOutputIdsMap(liveBranch, outputIndexThresholdChars).outputIdsByToolCallId : undefined;

            const shutdownDeadlineMs = Math.max(performance.now() + 50, shutdownStarted + shutdownTimeoutMs);
            handedOffToExecute = true;
            await executeScopedExtraction(scope, config, {
              trigger: "shutdown",
              reason: "shutdown",
              compactionIndex: 0,
              spanMessages: slice.messages,
              firstEntryId: slice.firstEntryId,
              lastEntryId: slice.lastEntryId,
              targetWatermarkEntryId: slice.lastEntryId,
              watermarkIndex: slice.lastEntryIndex,
              outputIdsByToolCallId,
              callTimeoutMs: shutdownTimeoutMs,
              deadlineMs: shutdownDeadlineMs,
              totalTimeoutMs: shutdownTimeoutMs,
              cap: controller.effectiveMaxTokens(contextWindow),
              writePendingOnFailure: true,
            });
          } else if (version === 2) {
            await scope.refreshOwnAnchorHashes();
          }
        } catch (error) {
          if (handedOffToExecute || error instanceof StaleExtractionScopeError) return;
          if (error instanceof MemoryConflictError) {
            await scope.recoverFromEpochConflict();
            emitShutdownError(error, scope);
            return;
          }
          emitShutdownError(error, scope);
        } finally {
          if (!handedOffToExecute) scope.dispose();
        }
      };

      // When shutdown cannot acquire `#chain` within its bound, do NOT run a concurrent extraction:
      // persist only the unextracted tail as a pending file and return (Decision 2 / Review 4 Finding 5).
      // Fail closed (Review 9 Finding 1): never persist a pending tail unless this branch's epoch state
      // has been hydrated by a successful `syncEpoch`, and always apply the same pre-forget cutoff.
      const persistStalledShutdownPendingTail = async (): Promise<void> => {
        if (!observationStore || !options.memoryStore || !config.sessionId) return;
        if (options.signal?.aborted || !controller.isGenerationCurrent(myGeneration)) return;
        if (!controller.hydrated || controller.observedMemoryEpoch === undefined) return;
        const epochInfo = await options.memoryStore.readEpochInfo("workspace").catch(() => undefined);
        if (!epochInfo) return;
        const { epoch, lastForgetMs } = epochInfo;
        if (
          !controller.isGenerationCurrent(myGeneration) ||
          !controller.hydrated ||
          controller.observedMemoryEpoch !== epoch
        ) {
          return;
        }
        const scope = controller.beginScope({
          generation: myGeneration,
          memoryEpoch: epoch,
          getLiveBranch,
          getSessionMeta,
          contextWindow,
        });
        try {
          await scope.assertValidAsync();
          if (!controller.hydrated) return;
          const liveBranch = getLiveBranch();
          const watermarkFrom = await scope.resolveEffectiveWatermarkForSlice(liveBranch);
          if (!controller.hydrated) return;
          const { sawStaleDelta, sawCurrentEpochDelta } = scanBranchLedgerDeltas(liveBranch, epoch);
          const storedCutoff = scope.preForgetCutoffEntryId();
          const liveCutoff = computeBranchPreForgetCutoff({
            branch: liveBranch,
            currentEpoch: epoch,
            lastForgetMs,
            sawStaleDeltaOnBranch: sawStaleDelta,
            sawCurrentEpochDeltaOnBranch: sawCurrentEpochDelta,
            hasStoreWatermarkOnBranch: watermarkFrom !== null,
            epochChanged: false,
          });
          let effectiveWatermark = watermarkFrom;
          let effectiveIdx = effectiveWatermark ? liveBranch.findIndex((e) => e.id === effectiveWatermark) : -1;
          for (const cutoffId of [storedCutoff, liveCutoff]) {
            if (!cutoffId) continue;
            const idx = liveBranch.findIndex((e) => e.id === cutoffId);
            if (idx > effectiveIdx) {
              effectiveIdx = idx;
              effectiveWatermark = cutoffId;
            }
          }
          const slice = sliceBranchMessagesAfterWatermark(liveBranch, effectiveWatermark);
          if (slice.messages.length === 0 || slice.lastEntryId === null) return;

          const outputIdsByToolCallId =
            version === 2 ? buildOutputIdsMap(liveBranch, outputIndexThresholdChars).outputIdsByToolCallId : undefined;
          const serialized = serializeCompactionSpan(slice.messages, {
            maxChars: config.resolveMaxSpanChars(),
            ...(config.maxUserChars !== undefined ? { maxUserChars: config.maxUserChars } : {}),
            ...(outputIdsByToolCallId ? { outputIdsByToolCallId } : {}),
          });
          if (!serialized.text.trim()) return;

          await persistScopedPendingTail(scope, config, {
            idempotencyKey: computeSpanIdempotencyKey({
              sessionId: config.sessionId,
              memoryEpoch: epoch,
              firstEntryId: slice.firstEntryId,
              lastEntryId: slice.lastEntryId,
            }),
            redactedSpan: redactSecrets(serialized.text).content,
            redactedTurns: serialized.turns.map((t) => ({ role: t.role, content: redactSecrets(t.content).content })),
            userTexts: serialized.userTexts,
            extraModifiedPaths:
              version === 2
                ? [
                    ...collectModifiedPathsFromSessionEntries(liveBranch, config.projectRoot),
                    ...collectModifiedPathsFromMessages(slice.messages, config.projectRoot),
                  ]
                : undefined,
            reason: "shutdown chain stalled",
            firstEntryId: slice.firstEntryId,
            lastEntryId: slice.lastEntryId,
            watermarkEntryId: slice.lastEntryId,
            watermarkIndex: slice.lastEntryIndex,
          });
        } catch (error) {
          if (!(error instanceof StaleExtractionScopeError) && !(error instanceof MemoryConflictError)) {
            config.onPendingEvent?.({
              action: "failed",
              pendingId: "unwritten",
              sessionId: config.sessionId,
              error: sanitizeErrorMessage(error),
              reason: "shutdown chain stalled",
            });
          }
        } finally {
          scope.dispose();
        }
      };

      void track(
        (async () => {
          const chainWaitMs = Math.min(2_000, Math.max(50, Math.floor(shutdownTimeoutMs / 2)));
          const chainWaitCtrl = new AbortController();
          const timer = setTimeout(() => chainWaitCtrl.abort(), chainWaitMs);
          timer.unref?.();
          const mergedWait = mergeSignals(chainWaitCtrl.signal, options.signal);
          let chainStalled = false;
          try {
            chainStalled = await waitForPromiseOrAbort(controller.chain, mergedWait.signal);
          } finally {
            clearTimeout(timer);
            mergedWait.dispose();
          }
          if (options.signal?.aborted) return;
          if (chainStalled) {
            await persistStalledShutdownPendingTail();
          } else {
            await controller.enqueue(runShutdownBody);
          }
        })(),
      );
    });

    pi.on("context", async (event, ctx) => {
      const summaryIndex = event.messages.findIndex((msg) => msg.role === "compactionSummary");
      if (summaryIndex < 0) return;
      const summaryMsg = event.messages[summaryIndex]!;
      // Structural detection of already-injected summary via non-enumerable Symbol (Review 5 Finding 9),
      // never substring matching over model-written summary text.
      if (
        summaryMsg.role !== "compactionSummary" ||
        Boolean((summaryMsg as unknown as Record<symbol, unknown>)[LEDGER_INJECTED_SYMBOL])
      ) {
        return;
      }

      const safeSummary = neutralizeStructuralTags(summaryMsg.summary, LEDGER_BLOCK_TAG_SET);
      if (syncModelBudget(ctx?.model?.contextWindow) <= 0) {
        if (safeSummary === summaryMsg.summary) return;
        const updatedMessages = [...event.messages];
        updatedMessages[summaryIndex] = { ...summaryMsg, summary: safeSummary };
        return { messages: updatedMessages };
      }

      const getLiveBranch = () => ctx.sessionManager.getBranch();
      const currentEpoch = await controller.syncEpoch(
        getLiveBranch,
        ctx.model?.contextWindow,
        safeSessionMetaGetter(ctx),
      );
      const branch = getLiveBranch();
      const rendered = controller.renderCompactionSummaryBlock({
        branch,
        messages: event.messages as readonly { role: string; toolCallId?: unknown }[],
        currentEpoch,
        contextWindow: ctx.model?.contextWindow,
        outputIndexThresholdChars,
      });
      if (!rendered) {
        if (safeSummary === summaryMsg.summary) return;
        const updatedMessages = [...event.messages];
        updatedMessages[summaryIndex] = { ...summaryMsg, summary: safeSummary };
        return { messages: updatedMessages };
      }

      const updatedMessages = [...event.messages];
      const injectedSummary = { ...summaryMsg, summary: `${safeSummary}\n\n${rendered}` };
      Object.defineProperty(injectedSummary, LEDGER_INJECTED_SYMBOL, {
        value: true,
        enumerable: false,
        configurable: false,
      });
      updatedMessages[summaryIndex] = injectedSummary;
      return { messages: updatedMessages };
    });
  };
}
