import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import type { UsageSummary } from "../agent-runtime/results.js";
import { buildFlushSystemPrompt, DEFAULT_FLUSH_CONFIG, processFlushResponse, type FlushConfig } from "./flush.js";
import type { MemoryStore } from "./memory-store.js";
import type { MemoryRunner } from "./memory-runner.js";

export interface FlushExtensionOptions {
  store: MemoryStore;
  runner: MemoryRunner;
  sessionId: string;
  config?: FlushConfig;
  onFlush?: (event: { status: string; chars: number; usage: UsageSummary; trigger: "compaction" | "idle" }) => void;
}

/**
 * Run memory flush before compaction discards the conversation.
 *
 * Compaction is the last point at which the messages about to be dropped are still available, so
 * flush reads exactly those messages rather than the surviving context. An idle timer covers the
 * other loss path: a session that ends without ever reaching the compaction threshold.
 */
export function createFlushExtension(options: FlushExtensionOptions): ExtensionFactory {
  const config = options.config ?? DEFAULT_FLUSH_CONFIG;
  return (pi) => {
    let previousFlush: string | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let running = false;
    let dirtySinceFlush = false;
    /** Accumulated for the idle path; the compaction path reads the messages being discarded instead. */
    let turnMessages: unknown[] = [];

    const flush = async (transcript: string, trigger: "compaction" | "idle", signal?: AbortSignal): Promise<void> => {
      if (!config.enabled || running || !transcript.trim() || !dirtySinceFlush) return;
      // Wrap as data so the extraction model summarizes the conversation instead of continuing it.
      const userMessage = `<conversation>\n${transcript}\n</conversation>`;
      running = true;
      try {
        const systemPrompt = buildFlushSystemPrompt(previousFlush);
        const { text, usage } = await options.runner.complete(systemPrompt, userMessage, signal);
        const outcome = processFlushResponse(text, config);
        if (outcome.status === "accepted") {
          await options.store.writeSessionNote(options.sessionId, outcome.content);
          previousFlush = previousFlush ? `${previousFlush}\n\n${outcome.content}` : outcome.content;
          dirtySinceFlush = false;
          turnMessages = [];
        } else if (outcome.status === "nothing-to-store") {
          dirtySinceFlush = false;
          turnMessages = [];
        }
        options.onFlush?.({
          status: outcome.status,
          chars: outcome.status === "accepted" ? outcome.content.length : 0,
          usage,
          trigger,
        });
      } catch (error) {
        options.onFlush?.({
          status: `failed:${error instanceof Error ? error.message : String(error)}`,
          chars: 0,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 0 },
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
      idleTimer = setTimeout(() => {
        void flush(serializeConversation(convertToLlm(turnMessages as never)), "idle");
      }, timeout);
      idleTimer.unref?.();
    };

    pi.on("input", (event) => {
      dirtySinceFlush = true;
      clearIdle();
      turnMessages.push({ role: "user", content: event.text, timestamp: Date.now() });
    });

    pi.on("session_before_compact", async (event) => {
      const messages = [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages];
      if (messages.length > 0) await flush(serializeConversation(convertToLlm(messages)), "compaction", event.signal);
      return undefined;
    });

    pi.on("turn_end", (event) => {
      turnMessages.push(event.message, ...event.toolResults);
      armIdle();
    });

    pi.on("session_shutdown", () => { clearIdle(); });
  };
}
