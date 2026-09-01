import type { MemoryStore, SessionNote } from "./memory-store.js";

/**
 * Memory consolidation: a low-frequency pass that folds accumulated session notes into the curated
 * workspace document.
 *
 * Flush is deliberately cheap and additive, so session notes overlap and can contradict each other.
 * Consolidation is where contradictions get resolved and narratives get generalized, which replaces
 * per-record supersession bookkeeping with one periodic rewrite.
 */

export const CONSOLIDATION_SYSTEM_PROMPT = `You are performing a reflective pass over memory files. Synthesize recent session logs into durable, well-organized memories so future sessions orient quickly.

You will receive the contents of recent session logs. You may also receive an existing memory document — merge it with new sessions rather than discarding prior knowledge. Your job:

1. **Merge** related information into coherent topic summaries
2. **Resolve** contradictions — if a recent session disproves an older fact, keep only the current truth
3. **Convert** relative dates ("yesterday", "last week") to absolute dates
4. **Discard** ephemeral details:
   - Greetings, meta-commentary, tool output noise
   - Message counts and tool-usage statistics
   - Current-state and next-steps sections
   - User preferences already in global memory (OS, shell, editor)
   - Session metadata
5. **Preserve** decisions, rationale, architecture, and problem/solution pairs
6. **Generalize** task narratives into reusable mechanisms, rules, and root causes
7. **Ground details** — use stable repo-relative paths for project structure. Copy exact identifiers and numerical values only when they appear verbatim in the input; omit unsupported details

Respond with a single markdown document. Use ## headers to separate topics. Each topic should be self-contained and useful to a future session that knows nothing about the current conversation.

If the session logs contain nothing worth persisting, respond with NO_REPLY.`;

export const MAX_CONSOLIDATION_INPUT_CHARS = 32_000;
export const MAX_CONSOLIDATION_OUTPUT_CHARS = 16_000;

/** Files written moments ago may still belong to a live session, so they are left for the next pass. */
const RECENCY_GUARD_MS = 5 * 60 * 1000;

export interface ConsolidationConfig {
  enabled: boolean;
  minHoursSinceLast: number;
  minSessionsSinceLast: number;
}

export const DEFAULT_CONSOLIDATION_CONFIG: ConsolidationConfig = {
  enabled: true,
  minHoursSinceLast: 24,
  minSessionsSinceLast: 5,
};

export type ConsolidationGate =
  | { proceed: true; notes: SessionNote[] }
  | { proceed: false; reason: string };

export function evaluateGates(options: {
  config: ConsolidationConfig;
  notes: readonly SessionNote[];
  lastRunMs?: number;
  now?: number;
}): ConsolidationGate {
  const now = options.now ?? Date.now();
  if (!options.config.enabled) return { proceed: false, reason: "disabled" };
  const eligible = options.notes.filter((note) => now - note.mtimeMs >= RECENCY_GUARD_MS);
  if (eligible.length < options.config.minSessionsSinceLast) {
    return { proceed: false, reason: `sessions ${eligible.length}/${options.config.minSessionsSinceLast}` };
  }
  if (options.lastRunMs !== undefined) {
    const hours = (now - options.lastRunMs) / 3_600_000;
    if (hours < options.config.minHoursSinceLast) {
      return { proceed: false, reason: `hours ${hours.toFixed(1)}/${options.config.minHoursSinceLast}` };
    }
  }
  return { proceed: true, notes: eligible };
}

export interface ConsolidationMessage {
  content: string;
  /** Only these stems are removed after a successful pass; capped-out notes survive for a later run. */
  processedStems: string[];
}

/**
 * Build the consolidation input.
 *
 * Existing curated memory is prepended so the model merges rather than replaces prior knowledge.
 * Session notes are added until the input cap is reached; the rest stay on disk for a future pass.
 */
export function buildConsolidationMessage(
  notes: readonly SessionNote[],
  existingMemory?: string,
): ConsolidationMessage | undefined {
  const parts: string[] = [];
  const processedStems: string[] = [];
  let used = 0;

  const existing = existingMemory?.trim();
  if (existing) {
    parts.push(`--- Existing memory document ---\n${existing}`);
    used += existing.length;
  }

  for (const note of notes) {
    const block = `--- Session ${note.stem} ---\n${note.content.trim()}`;
    if (used + block.length > MAX_CONSOLIDATION_INPUT_CHARS && processedStems.length > 0) break;
    parts.push(block);
    processedStems.push(note.stem);
    used += block.length;
  }

  if (processedStems.length === 0) return undefined;
  return { content: parts.join("\n\n"), processedStems };
}

export type ConsolidationOutcome =
  | { status: "skipped"; reason: string }
  | { status: "nothing-to-consolidate" }
  | { status: "completed"; charsWritten: number; cleanedStems: string[] };

/**
 * Run one consolidation pass.
 *
 * `complete` performs the model call; it receives the system prompt and assembled input and returns
 * raw model output. Session notes are only removed once their content has been durably written.
 */
export async function consolidateMemory(options: {
  store: MemoryStore;
  config?: ConsolidationConfig;
  lastRunMs?: number;
  now?: number;
  complete: (systemPrompt: string, userMessage: string) => Promise<string>;
}): Promise<ConsolidationOutcome> {
  const config = options.config ?? DEFAULT_CONSOLIDATION_CONFIG;
  const notes = await options.store.listSessionNotes();
  const lastRunMs = options.lastRunMs ?? await options.store.readLastConsolidation();
  const gate = evaluateGates({ config, notes, lastRunMs, now: options.now });
  if (!gate.proceed) return { status: "skipped", reason: gate.reason };

  const existing = await options.store.readCurated("workspace");
  const message = buildConsolidationMessage(gate.notes, existing);
  if (!message) return { status: "skipped", reason: "no readable sessions" };

  const response = (await options.complete(CONSOLIDATION_SYSTEM_PROMPT, message.content)).trim();
  if (!response || /^no[_\s-]?reply\.?$/i.test(response)) return { status: "nothing-to-consolidate" };

  const characters = [...response];
  const content = characters.length > MAX_CONSOLIDATION_OUTPUT_CHARS
    ? characters.slice(0, MAX_CONSOLIDATION_OUTPUT_CHARS).join("")
    : response;

  await options.store.writeMemory("workspace", content);
  await options.store.removeSessionNotes(message.processedStems);
  await options.store.writeLastConsolidation(options.now ?? Date.now());
  return { status: "completed", charsWritten: content.length, cleanedStems: message.processedStems };
}
