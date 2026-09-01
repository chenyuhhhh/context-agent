import { UNTRUSTED_INPUT_GUARD } from "./flush.js";
import { MemoryConflictError, type MemoryStore, type SessionNote } from "./memory-store.js";

/**
 * Memory consolidation: a low-frequency pass that folds accumulated session notes into the curated
 * workspace document.
 *
 * Flush is deliberately cheap and additive, so session notes overlap and can contradict each other.
 * Consolidation is where contradictions get resolved and narratives get generalized, which replaces
 * per-record supersession bookkeeping with one periodic rewrite.
 *
 * It reads only prior memory and session notes, never the project itself, so its output is the most
 * recent account the sessions support — not a verified statement about current code. The Context
 * Packet reflects that: memory is attributed data with no instruction authority, and never outranks
 * current-code evidence.
 */

export const CONSOLIDATION_SYSTEM_PROMPT = `You are performing a reflective pass over memory files. Synthesize recent session logs into durable, well-organized memories so future sessions orient quickly.

You will receive the contents of recent session logs. You may also receive an existing memory document — merge it with new sessions rather than discarding prior knowledge. Your job:

1. **Merge** related information into coherent topic summaries
2. **Resolve** contradictions — when a later session contradicts an earlier one, keep the later account and drop the earlier. You are reading session logs, not the project itself, so this is the most recent supported account rather than verified truth: never assert that something is currently the case beyond what the logs support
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
8. **Mark uncertainty** — when sessions disagree and neither is clearly later, keep both and say they conflict rather than silently choosing one

Respond with a single markdown document. Use ## headers to separate topics. Each topic should be self-contained and useful to a future session that knows nothing about the current conversation.

If the session logs contain nothing worth persisting, respond with NO_REPLY.

${UNTRUSTED_INPUT_GUARD}`;

export const MAX_CONSOLIDATION_INPUT_CHARS = 32_000;
export const MAX_CONSOLIDATION_OUTPUT_CHARS = 16_000;

/**
 * Size past which global memory is flagged for review.
 *
 * Global memory holds preferences the user asked to keep, so it is never rewritten automatically;
 * an unbounded file would instead quietly inflate every packet.
 */
export const MAX_GLOBAL_CHARS = 4_000;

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
function truncate(content: string, limit: number): string {
  const characters = [...content];
  return characters.length > limit ? characters.slice(0, limit).join("") : content;
}

export function buildConsolidationMessage(
  notes: readonly SessionNote[],
  existingMemory?: string,
): ConsolidationMessage | undefined {
  const parts: string[] = [];
  const processedStems: string[] = [];
  let used = 0;

  // The existing document is never allowed to consume the whole budget, or no note could be merged.
  const existing = truncate(existingMemory?.trim() ?? "", Math.floor(MAX_CONSOLIDATION_INPUT_CHARS / 2));
  if (existing) {
    parts.push(`--- Existing memory document ---\n${existing}`);
    used += existing.length;
  }

  for (const note of notes) {
    const remaining = MAX_CONSOLIDATION_INPUT_CHARS - used;
    if (remaining <= 0) break;
    // A single oversized note is truncated rather than skipped, so it cannot block the queue forever.
    const body = truncate(note.content.trim(), Math.max(0, remaining - note.stem.length - 24));
    if (!body) break;
    parts.push(`--- Session ${note.stem} ---\n${body}`);
    processedStems.push(note.stem);
    used += body.length + note.stem.length + 24;
  }

  if (processedStems.length === 0) return undefined;
  const content = truncate(parts.join("\n\n"), MAX_CONSOLIDATION_INPUT_CHARS);
  return { content, processedStems };
}

export type ConsolidationOutcome =
  | { status: "skipped"; reason: string }
  | { status: "nothing-to-consolidate"; declinedStems: string[] }
  | { status: "conflict"; reason: string }
  | { status: "failed"; reason: string }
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
  /** Warn when a scope grows past this without ever being consolidated. */
  onOversizedGlobal?: (chars: number) => void;
}): Promise<ConsolidationOutcome> {
  const config = options.config ?? DEFAULT_CONSOLIDATION_CONFIG;
  const state = await options.store.readState();
  const declined = state.declinedStems ?? {};
  const allNotes = await options.store.listSessionNotes();
  // Notes the model already declined are not re-submitted; otherwise every startup repays for the
  // same negative answer.
  const notes = allNotes.filter((note) => declined[note.stem] === undefined);
  const lastRunMs = options.lastRunMs ?? state.lastConsolidationMs;
  const gate = evaluateGates({ config, notes, lastRunMs, now: options.now });
  if (!gate.proceed) return { status: "skipped", reason: gate.reason };

  const existingRaw = await options.store.readMemory("workspace");
  const baseHash = await options.store.memoryHash("workspace");
  const existing = await options.store.readCurated("workspace");
  const message = buildConsolidationMessage(gate.notes, existing);
  if (!message) return { status: "skipped", reason: "no readable sessions" };

  let response: string;
  try {
    response = (await options.complete(CONSOLIDATION_SYSTEM_PROMPT, message.content)).trim();
  } catch (error) {
    return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
  }

  const now = options.now ?? Date.now();
  if (!response || /^no[_\s-]?reply\.?$/i.test(response)) {
    await options.store.writeConsolidationAttempt(now, message.processedStems);
    return { status: "nothing-to-consolidate", declinedStems: message.processedStems };
  }

  const content = truncate(response, MAX_CONSOLIDATION_OUTPUT_CHARS);
  void existingRaw;

  try {
    await options.store.writeMemory("workspace", content, baseHash);
  } catch (error) {
    // Someone edited the document while the model was running; their content wins and the notes
    // stay on disk for the next pass.
    if (error instanceof MemoryConflictError) return { status: "conflict", reason: error.message };
    return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
  await options.store.removeSessionNotes(message.processedStems);
  await options.store.writeLastConsolidation(now);

  // Global memory is only ever appended to, by explicit user request, so nothing trims it. Surface
  // growth rather than silently rewriting preferences the user chose to record.
  const globalMemory = await options.store.readCurated("global");
  if (globalMemory.length > MAX_GLOBAL_CHARS) options.onOversizedGlobal?.(globalMemory.length);

  return { status: "completed", charsWritten: content.length, cleanedStems: message.processedStems };
}
