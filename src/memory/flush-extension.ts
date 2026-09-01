import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import type { UsageSummary } from "../agent-runtime/results.js";
import { buildFlushSystemPrompt, DEFAULT_FLUSH_CONFIG, processFlushResponse, shouldFlush, type FlushConfig } from "./flush.js";
import type { MemoryStore } from "./memory-store.js";
import type { MemoryRunner } from "./memory-runner.js";
import { redactSecrets } from "./redaction.js";

export type FlushTrigger = "compaction" | "threshold" | "idle" | "shutdown";

/** Mirrors Pi's default compaction reserve; overridden when the host configures a different one. */
const DEFAULT_RESERVE_TOKENS = 16_000;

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
}

const EMPTY_USAGE: UsageSummary = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 0,
};

/**
 * Run memory flush before the conversation is lost.
 *
 * Compaction is the main trigger: it is the last point at which the messages about to be dropped are
 * still available, so flush reads exactly those rather than the surviving context. An idle timer and
 * a bounded shutdown pass cover the other loss paths — a session that pauses, or ends, without ever
 * reaching the compaction threshold.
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
    let running = false;
    /** Accumulated for the idle and shutdown paths; compaction reads the discarded messages instead. */
    let turnMessages: unknown[] = [];
    /** Incremented on every new message, so a flush can tell whether it consumed the current state. */
    let revision = 0;
    /** Starts equal to `revision`: with nothing said yet there is nothing to extract. */
    let flushedRevision = 0;

    const report = (event: FlushEvent): void => options.onFlush?.(event);

    const flush = async (
      messages: readonly unknown[] | undefined,
      trigger: FlushTrigger,
      signal?: AbortSignal,
      timeoutMs?: number,
    ): Promise<void> => {
      if (!config.enabled || running) return;
      // Nothing new since the last successful flush; re-running would pay for the same answer.
      if (revision === flushedRevision) return;
      const source = messages ?? turnMessages;
      if (source.length === 0) return;

      // Capture what this flush is responsible for, so messages arriving mid-call are not discarded.
      const claimedRevision = revision;
      const claimedCount = messages ? 0 : turnMessages.length;

      const transcript = serializeConversation(convertToLlm(source as never));
      if (!transcript.trim()) return;
      const redactedInput = redactSecrets(transcript);
      const userMessage = `<conversation>\n${redactedInput.content}\n</conversation>`;

      running = true;
      try {
        if (!previousFlushLoaded) {
          previousFlush = await options.store.readSessionNote(options.sessionId);
          previousFlushLoaded = true;
        }
        const systemPrompt = buildFlushSystemPrompt(previousFlush);
        const { text, usage } = await options.runner.complete(systemPrompt, userMessage, signal, timeoutMs);
        // Redact again: the model may reconstruct a secret the input scrub did not recognize.
        const redactedOutput = redactSecrets(text);
        const outcome = processFlushResponse(redactedOutput.content, config);
        const rules = [...new Set([...redactedInput.matched, ...redactedOutput.matched])];

        if (outcome.status === "accepted") {
          await options.store.writeSessionNote(options.sessionId, outcome.content);
          previousFlush = previousFlush ? `${previousFlush}\n\n${outcome.content}` : outcome.content;
        }
        if (outcome.status === "accepted" || outcome.status === "nothing-to-store") {
          flushedRevision = claimedRevision;
          // Drop only the prefix this flush actually read; later messages stay for the next one.
          if (!messages) turnMessages = turnMessages.slice(claimedCount);
        }
        report({
          status: outcome.status,
          chars: outcome.status === "accepted" ? outcome.content.length : 0,
          usage,
          trigger,
          ...(rules.length > 0 ? { redacted: rules } : {}),
        });
      } catch (error) {
        report({
          status: `failed:${error instanceof Error ? error.message : String(error)}`,
          chars: 0,
          usage: { ...EMPTY_USAGE },
          trigger,
        });
      } finally {
        running = false;
      }
    };

    const clearIdle = (): void => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
    };

    const armIdle = (): void => {
      clearIdle();
      const timeout = config.idleTimeoutMs;
      if (!config.enabled || timeout === undefined || turnMessages.length === 0) return;
      idleTimer = setTimeout(() => { void track(flush(undefined, "idle")); }, timeout);
      idleTimer.unref?.();
    };

    pi.on("input", (event) => {
      clearIdle();
      revision += 1;
      turnMessages.push({ role: "user", content: event.text, timestamp: Date.now() });
    });

    pi.on("session_before_compact", async (event) => {
      const messages = [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages];
      // Compaction waits on this, so it gets a strict timeout: memory extraction must never be able
      // to stall the main session.
      if (messages.length > 0) await flush(messages, "compaction", event.signal, config.compactionTimeoutMs);
      return undefined;
    });

    pi.on("turn_end", (event, ctx) => {
      revision += 1;
      turnMessages.push(event.message, ...event.toolResults);

      // Flush proactively once context nears the compaction threshold, so extraction happens while
      // there is still room, rather than inside the compaction path.
      const usage = ctx?.getContextUsage?.();
      if (usage && typeof usage.tokens === "number" && usage.contextWindow > 0
        && shouldFlush({ contextTokens: usage.tokens, contextWindow: usage.contextWindow,
          reserveTokens: options.reserveTokens ?? DEFAULT_RESERVE_TOKENS, config })) {
        clearIdle();
        void track(flush(undefined, "threshold", undefined, config.compactionTimeoutMs));
        return;
      }
      armIdle();
    });

    pi.on("session_shutdown", () => {
      clearIdle();
      if (!config.enabled || turnMessages.length === 0 || revision === flushedRevision) return;
      void track(flush(undefined, "shutdown", undefined, config.shutdownTimeoutMs));
    });
  };
}
