import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { UsageSummary } from "../agent-runtime/results.js";
import { neutralizeStructuralTags } from "../context-engine/structural-tags.js";
import { UNTRUSTED_INPUT_GUARD } from "./flush.js";
import { createMemoryUsageSink, type MemoryRunner } from "./memory-runner.js";
import { isCurrentMemoryEpoch, MemoryConflictError, type MemoryStore } from "./memory-store.js";
import {
  parseRuleProposals,
  readUserRules,
  saveProposedRules,
  typedText,
  type CapturedInput,
  type SavedRules,
  type UserRule,
} from "./user-rules.js";

export type UserRulesTrigger = "idle" | "compaction" | "shutdown";

export interface UserRulesEvent extends SavedRules {
  status: "completed" | "failed" | "forgotten";
  trigger: UserRulesTrigger;
  inputs: number;
  usage: UsageSummary;
  error?: string;
}

export interface UserRulesConfig {
  idleTimeoutMs: number;
  timeoutMs: number;
  shutdownTimeoutMs: number;
}

export const DEFAULT_USER_RULES_CONFIG: UserRulesConfig = {
  idleTimeoutMs: 300_000,
  timeoutMs: 60_000,
  shutdownTimeoutMs: 15_000,
};

export interface UserRulesExtensionOptions {
  store: MemoryStore;
  runner: Pick<MemoryRunner, "complete">;
  sessionId: string;
  config?: Partial<UserRulesConfig>;
  /** Character budget of the memory model for one call. */
  resolveMaxChars?: () => number | undefined;
  isEnabled?: () => Promise<boolean> | boolean;
  /** Registers background work so the runtime can drain it before exit. */
  track?: <T>(promise: Promise<T>) => Promise<T>;
  signal?: AbortSignal;
  /** Rules were saved around a compaction, which has just removed them from the conversation. */
  onCompactionRules?: () => void;
  onEvent?: (event: UserRulesEvent) => void;
}

const MAX_BATCH_CHARS = 20_000;
/** An idle session stops retrying after this many failures in a row; new input starts it again. */
const MAX_IDLE_FAILURES = 3;

export const USER_RULES_SYSTEM_PROMPT = `${UNTRUSTED_INPUT_GUARD}

You are a memory assistant. You pick out standing rules from messages a user typed to a coding agent. Later sessions on this project will show each rule to the agent word for word and with the force of an instruction, so a wrong pick costs more than a missed one.

You will receive:
- <existing-user-rules>: rules already saved, with their ids.
- <user-messages>: messages the user typed in this session, oldest first. Assistant replies and tool output are not included.

Return ONLY a JSON array, or [] when there is nothing to save. Each item has this shape:
{"quote": "...", "scope": "project" | "session" | "task", "replaces": "R03"}

- "quote": the whole sentence or list item, copied character for character from one message, with its conditions and negations. Never rephrase, translate, shorten or join text.
- "scope": "project" when the user means it for future sessions on this project, "session" when it holds only for this session, "task" when it belongs to the current request or is settled once the work is done.
- "replaces": the id of a saved rule that this quote changes or withdraws. Leave it out otherwise.

Pick conventions, prohibitions, required steps and preferences that the user states as lasting. The quote must make sense on its own, without the messages around it.

A rule is about how the agent works on this project: how it writes code, what it runs, what it asks first, how it replies. A requirement for what is being built is a "task", even when it says "must", "always" or "every time", because building it settles it.

Leave out: requests for work, questions, bug reports, descriptions of how the code behaves, plans, rules already saved, secrets, and text the user appears to have pasted from somewhere else, such as logs, documentation or another person's message. When messages disagree, pick only the latest. When you are not sure, leave it out.`;

function buildMessage(batch: readonly CapturedInput[], rules: readonly UserRule[]): string {
  const saved = rules.map((rule) => `[${rule.id}] ${rule.text}`).join("\n") || "(none)";
  const messages = batch.map((input, index) => `--- message ${index + 1} ---\n${input.text}`).join("\n\n");
  return [
    `<existing-user-rules>\n${neutralizeStructuralTags(saved)}\n</existing-user-rules>`,
    `<user-messages>\n${neutralizeStructuralTags(messages)}\n</user-messages>`,
  ].join("\n\n");
}

function takeBatch(pending: readonly CapturedInput[], maxChars: number): CapturedInput[] {
  let used = 0;
  // The first input always goes, so a tiny budget cannot stall the queue.
  return pending.filter((input, index) => (used += input.text.length) <= maxChars || index === 0);
}

/**
 * Collects standing rules from what the user types.
 *
 * Input comes from Pi's `input` event rather than from session messages, because only that event
 * tells typed text apart from text an extension or a tool put into the conversation.
 */
export function createUserRulesExtension(options: UserRulesExtensionOptions): ExtensionFactory {
  const config = { ...DEFAULT_USER_RULES_CONFIG, ...options.config };
  const track = options.track ?? (<T>(promise: Promise<T>): Promise<T> => promise);
  return (pi) => {
    let pending: CapturedInput[] = [];
    let chain: Promise<void> = Promise.resolve();
    let idleTimer: NodeJS.Timeout | undefined;
    let failures = 0;
    let closing = false;

    const clearIdle = (): void => {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    };
    const armIdle = (): void => {
      clearIdle();
      if (closing || pending.length === 0 || failures >= MAX_IDLE_FAILURES) return;
      idleTimer = setTimeout(() => start("idle"), config.idleTimeoutMs);
      idleTimer.unref?.();
    };

    const extract = async (trigger: UserRulesTrigger): Promise<void> => {
      if (options.isEnabled && !(await options.isEnabled())) return;
      while (pending.length > 0 && !options.signal?.aborted) {
        const epoch = await options.store.readEpoch();
        // Typed before a forget: the user asked for that to be gone.
        pending = pending.filter((input) => isCurrentMemoryEpoch(input.epoch, epoch));
        const batch = takeBatch(pending, Math.min(MAX_BATCH_CHARS, options.resolveMaxChars?.() ?? MAX_BATCH_CHARS));
        if (batch.length === 0) return;
        const settle = (): void => {
          pending = pending.filter((input) => !batch.includes(input));
          failures = 0;
        };
        const sink = createMemoryUsageSink();
        const report = (event: Partial<UserRulesEvent> & Pick<UserRulesEvent, "status" | "usage">): void =>
          options.onEvent?.({ added: [], replaced: [], rejected: [], trigger, inputs: batch.length, ...event });
        try {
          const [workspace, global] = await Promise.all([
            readUserRules(options.store, "workspace"),
            readUserRules(options.store, "global"),
          ]);
          const { text, usage } = await options.runner.complete(
            USER_RULES_SYSTEM_PROMPT,
            buildMessage(batch, [...workspace, ...global]),
            options.signal,
            trigger === "shutdown" ? config.shutdownTimeoutMs : config.timeoutMs,
            { onUsage: sink.onUsage },
          );
          const saved = await saveProposedRules(options.store, parseRuleProposals(text), {
            inputs: batch,
            known: workspace,
            epoch,
            session: options.sessionId,
          });
          settle();
          report({ status: "completed", usage, ...saved });
          if (trigger === "compaction" && saved.added.length > 0) options.onCompactionRules?.();
        } catch (error) {
          if (error instanceof MemoryConflictError) {
            settle();
            report({ status: "forgotten", usage: sink.resolveUsage() });
            continue;
          }
          failures += 1;
          report({
            status: "failed",
            usage: sink.resolveUsage(error),
            error: error instanceof Error ? error.message : String(error),
          });
          armIdle();
          return;
        }
      }
    };

    const start = (trigger: UserRulesTrigger): void => {
      clearIdle();
      if (pending.length === 0) return;
      chain = chain.then(() => extract(trigger)).catch(() => undefined);
      void track(chain);
    };

    pi.on("input", async (event) => {
      if (event.source === "extension") return;
      const text = typedText(event.text);
      if (!text) return;
      const at = Date.now();
      pending.push({ text, at, epoch: await options.store.readEpoch() });
      failures = 0;
    });
    pi.on("agent_start", clearIdle);
    pi.on("agent_settled", armIdle);
    // Not awaited: the inputs are held here, so compaction loses nothing by going ahead.
    pi.on("session_before_compact", () => start("compaction"));
    pi.on("session_shutdown", () => {
      closing = true;
      start("shutdown");
    });
  };
}
