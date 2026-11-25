import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  condenseMessages,
  emptyCondenseStats,
  mergeCondenseStats,
  resolveCondenseOptions,
  type CondenseMode,
  type CondenseOptions,
  type CondenseStats,
} from "./observation-condenser.js";

export interface CompactionCondenseRecord extends CondenseStats {
  mode: CondenseMode;
  reason: "manual" | "threshold" | "overflow";
  isSplitTurn: boolean;
  messagesBefore: number;
  messagesAfter: number;
}

export interface CondenseExtensionOptions extends CondenseOptions {
  /** Called on every `session_before_compact` with per-compaction condensation stats. */
  onCompaction?: (record: CompactionCondenseRecord) => void;
}

/**
 * Pi extension that condenses long ephemeral tool results before stock compaction summarizes them.
 *
 * Replaces `event.preparation.messagesToSummarize` and `event.preparation.turnPrefixMessages`
 * with fresh arrays of new message objects and returns nothing so Pi runs its unmodified `compact()`
 * path with `fromHook = false`.
 */
export function createCondenseExtension(options: CondenseExtensionOptions): ExtensionFactory {
  const resolved = resolveCondenseOptions(options);

  return (pi) => {
    pi.on("session_before_compact", (event) => {
      const { preparation } = event;
      const messagesBefore = preparation.messagesToSummarize.length + preparation.turnPrefixMessages.length;

      const history = condenseMessages(preparation.messagesToSummarize, resolved);
      const turnPrefix =
        preparation.turnPrefixMessages.length > 0
          ? condenseMessages(preparation.turnPrefixMessages, resolved)
          : { messages: [], stats: emptyCondenseStats() };

      preparation.messagesToSummarize = history.messages;
      preparation.turnPrefixMessages = turnPrefix.messages;

      const merged = mergeCondenseStats(history.stats, turnPrefix.stats);
      options.onCompaction?.({
        ...merged,
        mode: resolved.mode,
        reason: event.reason,
        isSplitTurn: preparation.isSplitTurn,
        messagesBefore,
        messagesAfter: preparation.messagesToSummarize.length + preparation.turnPrefixMessages.length,
      });
    });
  };
}
