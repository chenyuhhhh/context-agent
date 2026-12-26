import { createHash } from "node:crypto";
import type { ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import type { UsageSummary } from "../agent-runtime/results.js";
import { neutralizeStructuralTags } from "../context-engine/structural-tags.js";
import {
  boundPreviousFlush,
  buildFlushSystemPrompt,
  DEFAULT_FLUSH_CONFIG,
  DEFAULT_MAX_PREVIOUS_FLUSH_CHARS,
  FLUSH_DELTA_SYSTEM_PROMPT,
  processFlushResponse,
  shouldFlush,
  type FlushConfig,
} from "./flush.js";
import { MEMORY_PROMPT_RESERVE_TOKENS, MEMORY_SPAN_CHARS_PER_TOKEN } from "./memory-model.js";
import { MemoryConflictError, type MemoryStore } from "./memory-store.js";
import {
  createMemoryUsageSink,
  MemoryRunnerCancelledError,
  MemoryRunnerError,
  type MemoryRunner,
} from "./memory-runner.js";
import { redactSecrets } from "./redaction.js";

export type FlushTrigger = "compaction" | "threshold" | "idle" | "shutdown";

/** Mirrors Pi's default compaction reserve; overridden when the host configures a different one. */
const DEFAULT_RESERVE_TOKENS = 16_000;
const TRUNCATION_MARKER = "\n[... truncated for memory model context budget ...]\n";
const ABORT_UNWIND_SETTLE_MS = 50;

export interface FlushEvent {
  status: string;
  chars: number;
  usage: UsageSummary;
  trigger: FlushTrigger;
  /** Redaction rule names that fired, for auditing. Never includes the matched text. */
  redacted?: string[];
}

export interface FlushExtensionOptions {
  store: MemoryStore;
  runner: MemoryRunner;
  sessionId: string;
  config?: FlushConfig;
  onFlush?: (event: FlushEvent) => void;
  /** Registers background work so the runtime can drain it before exit. */
  track?: <T>(promise: Promise<T>) => Promise<T>;
  /** Pi's compaction reserve, used to predict the compaction threshold. */
  reserveTokens?: number;
  /** Aborted when the runtime stops waiting, so memory work does not outlive the session. */
  signal?: AbortSignal;
  /** Optional static character budget for the serialized conversation sent to the memory model. */
  maxSpanChars?: number;
  /** Optional dynamic resolver for the serialized conversation character budget (takes precedence over `maxSpanChars`). */
  resolveMaxSpanChars?: () => number | undefined;
  /** Optional runtime gate (e.g. skip quietly when memory work is disabled due to missing credentials). */
  isEnabled?: () => Promise<boolean> | boolean;
  /** Optional lifecycle hook fired when a flush memory-model call starts or finishes. */
  onModelCall?: (phase: "start" | "end") => void;
}

interface PendingMessageEntry {
  message: unknown;
  fingerprint: string;
}

/** Combine signals with deterministic listener cleanup. */
function mergeSignals(...signals: Array<AbortSignal | undefined>): { signal: AbortSignal | undefined; dispose: () => void } {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length <= 1) return { signal: present[0], dispose: () => {} };
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  if (present.some((s) => s.aborted)) {
    controller.abort();
    return { signal: controller.signal, dispose: () => {} };
  }
  for (const s of present) s.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      for (const s of present) s.removeEventListener("abort", abort);
    },
  };
}

/** Race a promise against a bounded timeout and/or abort signal so `session_before_compact` never blocks past its budget. */
async function waitWithinBound(
  work: Promise<void>,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  onTimeout?: () => void,
): Promise<void> {
  if (signal?.aborted) return;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const racers: Array<Promise<void>> = [work];
    if (timeoutMs !== undefined && timeoutMs > 0) {
      racers.push(
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            onTimeout?.();
            resolve();
          }, timeoutMs);
          timer.unref?.();
        }),
      );
    }
    if (signal) {
      racers.push(
        new Promise<void>((resolve) => {
          onAbort = () => resolve();
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      );
    }
    await Promise.race(racers);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function elideForBudget(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  if (maxChars <= TRUNCATION_MARKER.length + 16) return text.slice(0, maxChars);
  const available = maxChars - TRUNCATION_MARKER.length;
  const headLen = Math.ceil(available / 2);
  const tailLen = available - headLen;
  return `${text.slice(0, headLen)}${TRUNCATION_MARKER}${tailLen > 0 ? text.slice(text.length - tailLen) : ""}`;
}

function extractCanonicalContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined ? "" : String(content);
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      parts.push(String(block ?? ""));
      continue;
    }
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    } else if (rec.type === "toolCall") {
      let args = "";
      try {
        args = JSON.stringify(rec.arguments ?? {});
      } catch {
        args = String(rec.arguments ?? "");
      }
      parts.push(`toolCall:${String(rec.id ?? "")}:${String(rec.name ?? "")}:${args}`);
    } else if (rec.type === "thinking" && typeof rec.thinking === "string") {
      parts.push(`thinking:${rec.thinking}`);
    } else if (rec.type === "image") {
      parts.push(`image:${String(rec.mimeType ?? "")}`);
    } else {
      try {
        parts.push(JSON.stringify(rec));
      } catch {
        parts.push(String(rec));
      }
    }
  }
  return parts.join("\n");
}

function messageFingerprint(msg: unknown): string {
  if (!msg || typeof msg !== "object") {
    return createHash("sha256").update(`raw:${String(msg)}`).digest("hex");
  }
  const rec = msg as Record<string, unknown>;
  const role = typeof rec.role === "string" ? rec.role : "unknown";
  let canonical: string;
  if (role === "user" || role === "assistant") {
    canonical = `${role}\0${extractCanonicalContent(rec.content)}`;
  } else if (role === "toolResult") {
    canonical = `toolResult\0${String(rec.toolName ?? "")}\0${String(rec.toolCallId ?? "")}\0${rec.isError ? "1" : "0"}\0${extractCanonicalContent(rec.content)}`;
  } else if (role === "bashExecution") {
    canonical = `bashExecution\0${String(rec.command ?? "")}\0${String(rec.exitCode ?? "")}\0${String(rec.output ?? "")}`;
  } else if (role === "custom") {
    canonical = `custom\0${String(rec.customType ?? "")}\0${extractCanonicalContent(rec.content)}`;
  } else if (role === "branchSummary" || role === "compactionSummary") {
    canonical = `${role}\0${String(rec.summary ?? "")}`;
  } else {
    try {
      canonical = `${role}\0${JSON.stringify(rec)}`;
    } catch {
      canonical = `${role}\0${String(rec)}`;
    }
  }
  return createHash("sha256").update(canonical).digest("hex");
}

function buildEntryIdMap(branchEntries: readonly SessionEntry[] | undefined): Map<object, string> | undefined {
  if (!branchEntries || branchEntries.length === 0) return undefined;
  const map = new Map<object, string>();
  for (const entry of branchEntries) {
    if (entry.type === "message" && entry.message && typeof entry.message === "object" && entry.id) {
      map.set(entry.message, entry.id);
    }
  }
  return map.size > 0 ? map : undefined;
}

const EMPTY_USAGE: UsageSummary = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 0,
};

/**
 * Run memory flush before the conversation is lost.
 *
 * Bookkeeping invariant: every real message that enters the session (via `message_end` / `turn_end`,
 * or pre-resume history in `session_before_compact`) is offered to a successful flush at least once,
 * and normally exactly once. Progress is tracked by message identity (exact `AgentMessage` object
 * reference + session branch `entry.id` when available, with occurrence-counted content
 * fingerprinting only when `entry.id` is absent in synthetic harnesses):
 * - Compaction flushes always process every unflushed message in `messagesToSummarize` and
 *   `turnPrefixMessages`, even after a threshold flush on a resumed session.
 * - Messages Pi keeps (the recent tail not included in `messagesToSummarize`) stay pending for the
 *   next idle, shutdown, or compaction flush.
 * - A failed, cancelled, or rejected flush of any trigger leaves its content pending and leaves the
 *   idle timer armed so it retries automatically without waiting for another turn.
 */
export function createFlushExtension(options: FlushExtensionOptions): ExtensionFactory {
  const config = options.config ?? DEFAULT_FLUSH_CONFIG;
  const track = options.track ?? (<T>(promise: Promise<T>): Promise<T> => promise);
  return (pi) => {
    /**
     * What this session has already flushed, loaded lazily from the note file so it survives a
     * process restart or a resumed session rather than living only in memory.
     */
    let previousFlush: string | undefined;
    let previousFlushLoaded = false;
    let idleTimer: NodeJS.Timeout | undefined;
    /** Serializes flushes; a request arriving mid-flush queues behind it rather than being dropped. */
    let chain: Promise<void> = Promise.resolve();
    /** Ordered queue of in-process messages not yet successfully flushed (including any kept tail). */
    const pendingMessages: PendingMessageEntry[] = [];
    /** Exact object references currently present in `pendingMessages`. */
    const pendingRefs = new Set<object>();
    /** Exact object references already observed via `message_end`/`turn_end` to avoid double-enqueueing. */
    const trackedRefs = new WeakSet<object>();
    /** Exact object references already successfully flushed (or permanently dropped after forget conflict). */
    const flushedRefs = new WeakSet<object>();
    /** Branch entry IDs already successfully flushed (or dropped after forget conflict). */
    const flushedEntryIds = new Set<string>();
    /** Occurrence-counted fingerprints used only when `branchEntries` entry IDs are absent. */
    const flushedFingerprintCounts = new Map<string, number>();
    /** True while an agent turn is actively running (`agent_start`/`turn_start` to `turn_end`/`agent_end`/`agent_settled`). */
    let turnInProgress = false;
    /** True once `session_shutdown` begins so idle timers never re-arm during teardown. */
    let shuttingDown = false;
    /** Latches after one proactive `"threshold"` flush starts, until compaction, session reset, or model switch re-arms it. */
    let thresholdFlushedInCycle = false;

    const report = (event: FlushEvent): void => options.onFlush?.(event);

    const clearIdle = (): void => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };

    const armIdle = (): void => {
      clearIdle();
      const timeout = config.idleTimeoutMs;
      if (!config.enabled || shuttingDown || turnInProgress || options.signal?.aborted) return;
      if (timeout === undefined || pendingMessages.length === 0) return;
      idleTimer = setTimeout(() => {
        idleTimer = undefined;
        void track(flush(undefined, "idle"));
      }, timeout);
      idleTimer.unref?.();
    };

    const incrementFlushedFingerprint = (fp: string): void => {
      flushedFingerprintCounts.set(fp, (flushedFingerprintCounts.get(fp) ?? 0) + 1);
    };

    const removePendingAt = (index: number): PendingMessageEntry => {
      const [removed] = pendingMessages.splice(index, 1);
      if (removed!.message && typeof removed!.message === "object") {
        pendingRefs.delete(removed!.message);
      }
      return removed!;
    };

    const enqueuePending = (message: unknown): void => {
      if (!message || typeof message !== "object") return;
      if (trackedRefs.has(message) || flushedRefs.has(message)) return;
      trackedRefs.add(message);
      const fp = messageFingerprint(message);
      pendingMessages.push({ message, fingerprint: fp });
      pendingRefs.add(message);
    };

    const selectUnflushed = (
      explicitMessages: readonly unknown[] | undefined,
      entryIdByMessage?: Map<object, string>,
    ): {
      messages: unknown[];
      claimedPending?: PendingMessageEntry[];
      claimedEntryIds: string[];
    } => {
      if (!explicitMessages) {
        const entries = pendingMessages.filter(
          (entry) => !(entry.message && typeof entry.message === "object" && flushedRefs.has(entry.message)),
        );
        return {
          messages: entries.map((entry) => entry.message),
          claimedPending: entries,
          claimedEntryIds: [],
        };
      }

      const remainingFpCredits = new Map(flushedFingerprintCounts);
      const selected: unknown[] = [];
      const claimedEntryIds: string[] = [];

      for (const msg of explicitMessages) {
        const isObj = Boolean(msg && typeof msg === "object");
        const entryId = isObj ? entryIdByMessage?.get(msg as object) : undefined;
        if (entryId && flushedEntryIds.has(entryId)) {
          continue;
        }
        if (isObj && flushedRefs.has(msg as object)) {
          const fp = messageFingerprint(msg);
          const credits = remainingFpCredits.get(fp) ?? 0;
          if (credits > 0) remainingFpCredits.set(fp, credits - 1);
          continue;
        }
        if (isObj && pendingRefs.has(msg as object)) {
          // Known unflushed in-process message: never skip via content fingerprint.
          selected.push(msg);
          if (entryId) claimedEntryIds.push(entryId);
          continue;
        }

        // Message is neither in `flushedRefs` nor `pendingRefs`: either a pre-resume message
        // loaded from JSONL (has `entryId` -> always unflushed unless `entryId` was flushed)
        // or a recreated object in a synthetic harness without `branchEntries`.
        if (!entryId) {
          const fp = messageFingerprint(msg);
          const credits = remainingFpCredits.get(fp) ?? 0;
          if (credits > 0) {
            remainingFpCredits.set(fp, credits - 1);
            continue;
          }
        }
        selected.push(msg);
        if (entryId) claimedEntryIds.push(entryId);
      }

      return { messages: selected, claimedEntryIds };
    };

    const markMessagesConsumed = (
      claimedMessages: readonly unknown[],
      claimedPending: readonly PendingMessageEntry[] | undefined,
      claimedEntryIds: readonly string[],
      fromExplicitCompaction: boolean,
      hasEntryIds = false,
    ): void => {
      for (const id of claimedEntryIds) {
        flushedEntryIds.add(id);
      }

      if (claimedPending) {
        const claimedSet = new Set(claimedPending);
        for (let i = pendingMessages.length - 1; i >= 0; i -= 1) {
          const entry = pendingMessages[i]!;
          if (!claimedSet.has(entry)) continue;
          removePendingAt(i);
          if (entry.message && typeof entry.message === "object") {
            flushedRefs.add(entry.message);
          }
          incrementFlushedFingerprint(entry.fingerprint);
        }
        return;
      }

      if (fromExplicitCompaction) {
        for (const msg of claimedMessages) {
          const fp = messageFingerprint(msg);
          if (msg && typeof msg === "object") {
            flushedRefs.add(msg);
          }
          // Prune ONLY the matching message from `pendingMessages`, leaving the kept tail intact.
          let removedIdx = -1;
          if (msg && typeof msg === "object" && pendingRefs.has(msg)) {
            removedIdx = pendingMessages.findIndex((entry) => entry.message === msg);
          } else if (!hasEntryIds) {
            removedIdx = pendingMessages.findIndex((entry) => entry.fingerprint === fp);
          }
          if (removedIdx >= 0) {
            const removed = removePendingAt(removedIdx);
            if (removed.message && typeof removed.message === "object") {
              flushedRefs.add(removed.message);
            }
          }
          if (!hasEntryIds) {
            incrementFlushedFingerprint(fp);
          }
        }
      }
    };

    /**
     * Queue a flush behind any in-flight one.
     *
     * Dropping a concurrent request loses the tail of the conversation: a shutdown arriving during an
     * idle flush would otherwise never extract the messages that came after it.
     */
    const flush = (
      messages: readonly unknown[] | undefined,
      trigger: FlushTrigger,
      signal?: AbortSignal,
      timeoutMs?: number,
      entryIdByMessage?: Map<object, string>,
      deadlineMs?: number,
      onModelCallStarted?: () => void,
    ): Promise<void> => {
      chain = chain.then(
        () => runFlush(messages, trigger, signal, timeoutMs, entryIdByMessage, deadlineMs, onModelCallStarted),
        () => undefined,
      );
      return chain;
    };

    const runFlush = async (
      messages: readonly unknown[] | undefined,
      trigger: FlushTrigger,
      signal?: AbortSignal,
      timeoutMs?: number,
      entryIdByMessage?: Map<object, string>,
      deadlineMs?: number,
      onModelCallStarted?: () => void,
    ): Promise<void> => {
      if (!config.enabled) return;
      if (options.signal?.aborted || signal?.aborted) return;
      if (options.isEnabled && !(await options.isEnabled())) return;
      if (options.signal?.aborted || signal?.aborted) return;

      const selected = selectUnflushed(messages, entryIdByMessage);
      if (selected.messages.length === 0) return;

      // Snapshot pre-call pending entries so a forget-epoch conflict drops only pre-forget content
      // and never discards messages arriving after the forget.
      const preCallPendingSnapshot = [...pendingMessages];

      const transcript = serializeConversation(convertToLlm(selected.messages as never));
      if (!transcript.trim()) return;
      const redactedInput = redactSecrets(transcript);
      const safeBody = neutralizeStructuralTags(redactedInput.content);
      const maxSpanChars = options.resolveMaxSpanChars?.() ?? options.maxSpanChars;
      const boundedBody =
        maxSpanChars !== undefined && maxSpanChars > 0 && safeBody.length > maxSpanChars
          ? elideForBudget(safeBody, maxSpanChars)
          : safeBody;
      const userMessage = `<conversation>\n${boundedBody}\n</conversation>`;

      const usageSink = createMemoryUsageSink();
      try {
        // Bind model output to the workspace epoch it was derived from. A forget while the model is
        // running makes the eventual append conflict instead of restoring erased conversation data.
        const memoryEpoch = await options.store.readEpoch();
        if (options.signal?.aborted || signal?.aborted) return;
        if (!previousFlushLoaded) {
          previousFlush = await options.store.readSessionNote(options.sessionId);
          previousFlushLoaded = true;
        }
        if (options.signal?.aborted || signal?.aborted) return;

        // Bound injected prior-flush text so systemPrompt + boundedBody stay inside what
        // `computeMemoryMaxSpanChars` reserved for the memory model's context window.
        const promptBudgetChars =
          maxSpanChars !== undefined && maxSpanChars > 0
            ? Math.min(MEMORY_PROMPT_RESERVE_TOKENS * MEMORY_SPAN_CHARS_PER_TOKEN, Math.floor(maxSpanChars / 3))
            : MEMORY_PROMPT_RESERVE_TOKENS * MEMORY_SPAN_CHARS_PER_TOKEN;
        const maxPreviousFlushChars = Math.min(
          DEFAULT_MAX_PREVIOUS_FLUSH_CHARS,
          Math.max(0, promptBudgetChars - FLUSH_DELTA_SYSTEM_PROMPT.length - 128),
        );
        const safePreviousFlush = previousFlush
          ? neutralizeStructuralTags(redactSecrets(previousFlush).content)
          : undefined;
        const systemPrompt = buildFlushSystemPrompt(safePreviousFlush, maxPreviousFlushChars);

        // Compute remaining budget immediately before starting the model call (after all local prep).
        // `MemoryRunner` is the single timeout authority for the model call.
        const remainingTimeoutMs =
          deadlineMs !== undefined ? Math.ceil(deadlineMs - performance.now()) : timeoutMs;
        if (remainingTimeoutMs !== undefined && remainingTimeoutMs <= 0) {
          throw new MemoryRunnerError(
            `Memory flush timed out after ${timeoutMs ?? config.compactionTimeoutMs}ms`,
            { ...EMPTY_USAGE },
            { stopReason: "aborted", attempts: 0 },
          );
        }

        const effective = mergeSignals(signal, options.signal);
        let abortSettleTimer: NodeJS.Timeout | undefined;
        let onAbort: (() => void) | undefined;
        let text: string;
        let usage: UsageSummary;
        options.onModelCall?.("start");
        try {
          onModelCallStarted?.();
          const callPromise = Promise.resolve().then(() =>
            options.runner.complete(systemPrompt, userMessage, effective.signal, remainingTimeoutMs, {
              onUsage: usageSink.onUsage,
            }),
          );
          if (effective.signal) {
            void callPromise.catch(() => undefined);
            ({ text, usage } = await Promise.race([
              callPromise,
              new Promise<never>((_resolve, reject) => {
                const scheduleAbortReject = (): void => {
                  // Allow a cooperative runner a brief unwind to surface its final MemoryRunnerError;
                  // if it does not settle, report whatever usage is already in the sink.
                  abortSettleTimer = setTimeout(() => {
                    reject(
                      new MemoryRunnerCancelledError(
                        timeoutMs !== undefined
                          ? `Memory flush timed out after ${timeoutMs}ms`
                          : "Memory flush was cancelled",
                        usageSink.resolveUsage(),
                        usageSink.resolveAttempts(),
                      ),
                    );
                  }, ABORT_UNWIND_SETTLE_MS);
                  abortSettleTimer.unref?.();
                };
                if (effective.signal!.aborted) {
                  scheduleAbortReject();
                } else {
                  onAbort = scheduleAbortReject;
                  effective.signal!.addEventListener("abort", onAbort, { once: true });
                }
              }),
            ]));
          } else {
            ({ text, usage } = await callPromise);
          }
        } finally {
          options.onModelCall?.("end");
          if (abortSettleTimer) clearTimeout(abortSettleTimer);
          if (effective.signal && onAbort) effective.signal.removeEventListener("abort", onAbort);
          effective.dispose();
        }
        // Redact again: the model may reconstruct a secret the input scrub did not recognize.
        const redactedOutput = redactSecrets(text);
        const outcome = processFlushResponse(redactedOutput.content, config);
        const rules = [...new Set([...redactedInput.matched, ...redactedOutput.matched])];

        if (outcome.status === "accepted") {
          await options.store.writeSessionNote(options.sessionId, outcome.content, memoryEpoch);
          const combinedPrevious = previousFlush ? `${previousFlush}\n\n${outcome.content}` : outcome.content;
          previousFlush = boundPreviousFlush(combinedPrevious, DEFAULT_MAX_PREVIOUS_FLUSH_CHARS);
        }
        if (outcome.status === "accepted" || outcome.status === "nothing-to-store") {
          markMessagesConsumed(
            selected.messages,
            selected.claimedPending,
            selected.claimedEntryIds,
            Boolean(messages),
            Boolean(entryIdByMessage),
          );
        }
        report({
          status: outcome.status,
          chars: outcome.status === "accepted" ? outcome.content.length : 0,
          usage,
          trigger,
          ...(rules.length > 0 ? { redacted: rules } : {}),
        });
      } catch (error) {
        // A forget-epoch conflict is intentional erasure, not a retryable extraction failure. Drop
        // the claimed messages, any pre-forget pending entries, and the cached previous note so a
        // later flush cannot reintroduce forgotten conversation data.
        if (error instanceof MemoryConflictError) {
          previousFlush = undefined;
          previousFlushLoaded = false;
          markMessagesConsumed(
            selected.messages,
            selected.claimedPending,
            selected.claimedEntryIds,
            Boolean(messages),
            Boolean(entryIdByMessage),
          );
          markMessagesConsumed([], preCallPendingSnapshot, [], false, false);
        }
        // Cancellation and transient failures are not verdicts: the messages this flush claimed
        // stay pending so a later idle, compaction, or shutdown flush can still extract them.
        const cancelled = error instanceof MemoryRunnerCancelledError;
        const rawErr = error instanceof Error ? error.message : String(error);
        const safeErr = redactSecrets(rawErr).content;
        report({
          status: `${cancelled ? "cancelled" : "failed"}:${safeErr}`,
          chars: 0,
          // Always surface accumulated spend from the usage sink or error — never drop to EMPTY_USAGE.
          usage: usageSink.resolveUsage(error),
          trigger,
        });
      } finally {
        // Re-arm the idle timer whenever unflushed content remains (failed/cancelled/rejected flush,
        // kept compaction tail, or messages that arrived mid-flush).
        if (trigger !== "shutdown" && pendingMessages.length > 0) {
          armIdle();
        }
      }
    };

    pi.on("session_start", () => {
      thresholdFlushedInCycle = false;
      turnInProgress = false;
    });

    pi.on("session_compact", () => {
      thresholdFlushedInCycle = false;
      if (pendingMessages.length > 0) {
        armIdle();
      }
    });

    pi.on("session_tree", () => {
      thresholdFlushedInCycle = false;
      turnInProgress = false;
    });

    pi.on("model_select", () => {
      thresholdFlushedInCycle = false;
    });

    pi.on("agent_start", () => {
      turnInProgress = true;
      clearIdle();
    });

    pi.on("turn_start", () => {
      turnInProgress = true;
      clearIdle();
    });

    pi.on("agent_end", () => {
      turnInProgress = false;
      if (pendingMessages.length > 0) {
        armIdle();
      }
    });

    pi.on("agent_settled", () => {
      turnInProgress = false;
      if (pendingMessages.length > 0) {
        armIdle();
      }
    });

    pi.on("message_end", (event) => {
      const msg = event.message;
      if (
        msg &&
        typeof msg === "object" &&
        "role" in msg &&
        (msg.role === "user" || msg.role === "assistant" || msg.role === "toolResult" || msg.role === "bashExecution")
      ) {
        enqueuePending(msg);
      }
    });

    pi.on("session_before_compact", async (event) => {
      const messages = [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages];
      // Compaction waits on this, so enforce a strict wall-clock bound (including any queued
      // background flush ahead in `chain`) so flush can never stall compaction or coexisting hooks.
      if (messages.length > 0) {
        const entryIdByMessage = buildEntryIdMap(event.branchEntries);
        const compactTimeout = new AbortController();
        const merged = mergeSignals(event.signal, compactTimeout.signal);
        const deadlineMs =
          config.compactionTimeoutMs > 0 ? performance.now() + config.compactionTimeoutMs : undefined;
        let modelCallStarted = false;
        try {
          const pending = flush(
            messages,
            "compaction",
            merged.signal,
            config.compactionTimeoutMs,
            entryIdByMessage,
            deadlineMs,
            () => {
              modelCallStarted = true;
            },
          );
          await waitWithinBound(pending, event.signal, config.compactionTimeoutMs, () => compactTimeout.abort());
          // If the model call was already running when compaction timed out, give its abort-unwind
          // handler a brief bounded settle so onFlush telemetry is recorded before returning.
          if (compactTimeout.signal.aborted && modelCallStarted && !event.signal?.aborted) {
            await waitWithinBound(pending, event.signal, ABORT_UNWIND_SETTLE_MS + 20);
          }
        } finally {
          merged.dispose();
        }
      }
      return undefined;
    });

    pi.on("turn_end", (event, ctx) => {
      turnInProgress = false;
      enqueuePending(event.message);
      for (const toolResult of event.toolResults ?? []) {
        enqueuePending(toolResult);
      }

      // Flush proactively once per compaction cycle once context nears the compaction threshold,
      // so extraction happens while there is still room rather than repeating on every turn in-band.
      const usage = ctx?.getContextUsage?.();
      if (!thresholdFlushedInCycle && usage && typeof usage.tokens === "number" && usage.contextWindow > 0
        && shouldFlush({ contextTokens: usage.tokens, contextWindow: usage.contextWindow,
          reserveTokens: options.reserveTokens ?? DEFAULT_RESERVE_TOKENS, config })) {
        thresholdFlushedInCycle = true;
        clearIdle();
        void track(flush(undefined, "threshold", undefined, config.compactionTimeoutMs));
        return;
      }
      armIdle();
    });

    pi.on("session_shutdown", () => {
      shuttingDown = true;
      turnInProgress = false;
      clearIdle();
      if (!config.enabled || pendingMessages.length === 0) return;
      void track(flush(undefined, "shutdown", undefined, config.shutdownTimeoutMs));
    });
  };
}
