import { UNTRUSTED_INPUT_GUARD } from "./flush.js";
import { ConsolidationLock } from "./memory-lock.js";
import { contentHash } from "./memory-store.js";
import type { MemoryStore, SessionNote } from "./memory-store.js";
import { redactSecrets } from "./redaction.js";
import type { UsageSummary } from "../agent-runtime/results.js";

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
  /** Notes whose pending region was read in full. */
  processedStems: string[];
  /** Hash of the region of each note this message read, checked again before committing. */
  noteHashes: Record<string, string>;
  /** Absolute offsets read from each note: where reading began and ended, by stem. */
  consumedFrom: Record<string, number>;
  consumedTo: Record<string, number>;
  /** Hash of each note's complete prefix through consumedTo, from the model-input snapshot. */
  consumedPrefixHashes: Record<string, string>;
  /** Absolute range of the append log this message read, and hashes from the same snapshot. */
  appendsFrom?: number;
  appendsTo?: number;
  appendsHash?: string;
  appendsPrefixHash?: string;
  /**
   * A note the model saw only part of, with the text that was not sent.
   *
   * The remainder is written back so a later pass can consume it: deleting a note the model only
   * partly read would lose the tail permanently.
   */
  partial?: { stem: string; remainder: string };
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

/** Minimum useful slice; below this the note is left entirely for the next pass. */
const MIN_PARTIAL_CHARS = 500;

/**
 * Split a note at the last paragraph or line break before `limit`.
 *
 * Cutting mid-sentence produces a fragment the model may misread as a complete statement, so the
 * split prefers a structural boundary and gives up rather than slicing arbitrarily small pieces.
 */
function splitAt(content: string, limit: number): { head: string; tail: string } | undefined {
  if (limit < MIN_PARTIAL_CHARS) return undefined;
  const window = content.slice(0, limit);
  const boundary = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"));
  const cut = boundary >= MIN_PARTIAL_CHARS ? boundary : limit;
  const head = content.slice(0, cut).trim();
  const tail = content.slice(cut).trim();
  if (!head || !tail) return undefined;
  return { head, tail };
}

export function buildConsolidationMessage(
  notes: readonly SessionNote[],
  existingMemory?: string,
  /** Pending append-log text, and where in the log it starts. */
  appends?: { content: string; from: number; prefix?: string },
): ConsolidationMessage | undefined {
  const parts: string[] = [];
  const processedStems: string[] = [];
  const noteHashes: Record<string, string> = {};
  const consumedFrom: Record<string, number> = {};
  const consumedTo: Record<string, number> = {};
  const consumedPrefixHashes: Record<string, string> = {};
  const separator = "\n\n";
  let used = 0;

  /** Characters this part will add once joined, including its own separator. */
  const cost = (part: string): number => part.length + (parts.length > 0 ? separator.length : 0);

  // The existing document is never allowed to consume the whole budget, or no note could be merged.
  const existing = truncate(existingMemory?.trim() ?? "", Math.floor(MAX_CONSOLIDATION_INPUT_CHARS / 2));
  if (existing) {
    const part = `--- Existing memory document ---\n${existing}`;
    parts.push(part);
    used += part.length;
  }

  // Pending appends are budgeted and reported as an exact absolute range, exactly like notes. The
  // caller must never treat the whole log as folded in: whatever did not fit was not read. They are
  // also capped at a share of the budget, so a large append backlog cannot crowd out the notes this
  // pass exists to consume.
  let appendsFrom: number | undefined;
  let appendsTo: number | undefined;
  let appendsHash: string | undefined;
  let appendsPrefixHash: string | undefined;
  if (appends && appends.content.trim()) {
    const frame = "--- Pending appends ---\n";
    const share = Math.floor(MAX_CONSOLIDATION_INPUT_CHARS / 3);
    const room = Math.min(share, MAX_CONSOLIDATION_INPUT_CHARS - used - frame.length - (parts.length > 0 ? separator.length : 0));
    if (room > 0) {
      const included = truncate(appends.content, room);
      parts.push(`${frame}${included}`);
      used += included.length + frame.length + (parts.length > 1 ? separator.length : 0);
      appendsFrom = appends.from;
      appendsTo = appends.from + included.length;
      appendsHash = contentHash(included);
      appendsPrefixHash = contentHash(`${appends.prefix ?? ""}${included}`);
    }
  }

  let partial: ConsolidationMessage["partial"];
  for (const note of notes) {
    const body = note.content.trim();
    if (!body) continue;

    // Budget against the exact framed part rather than an estimate, so the assembled message is
    // bounded by construction instead of approximately.
    const whole = `--- Session ${note.stem} ---\n${body}`;
    if (used + cost(whole) <= MAX_CONSOLIDATION_INPUT_CHARS) {
      parts.push(whole);
      processedStems.push(note.stem);
      noteHashes[note.stem] = note.hash;
      consumedFrom[note.stem] = note.consumedThrough;
      consumedTo[note.stem] = note.consumedThrough + note.content.length;
      consumedPrefixHashes[note.stem] = contentHash(`${note.prefix ?? ""}${note.content}`);
      used += cost(whole);
      continue;
    }

    // The note does not fit. Split it on a paragraph boundary so the model reads whole thoughts,
    // and keep the unread tail for the next pass instead of dropping it.
    const frame = `--- Session ${note.stem} (partial) ---\n`;
    const room = MAX_CONSOLIDATION_INPUT_CHARS - used - frame.length - (parts.length > 0 ? separator.length : 0);
    const split = splitAt(body, room);
    if (!split) break;
    parts.push(`${frame}${split.head}`);
    partial = { stem: note.stem, remainder: split.tail };
    // Only the head was read, so only that much may be marked consumed; the tail stays pending and
    // no file is rewritten to represent it.
    // Offsets refer to the untrimmed pending region, so they line up with what the commit re-reads.
    noteHashes[note.stem] = contentHash(note.content.slice(0, split.head.length));
    consumedFrom[note.stem] = note.consumedThrough;
    consumedTo[note.stem] = note.consumedThrough + split.head.length;
    consumedPrefixHashes[note.stem] = contentHash(`${note.prefix ?? ""}${note.content.slice(0, split.head.length)}`);
    break;
  }

  if (processedStems.length === 0 && !partial) return undefined;
  const content = parts.join(separator);
  return { content, processedStems, noteHashes, consumedFrom, consumedTo, consumedPrefixHashes,
    ...(appendsTo !== undefined ? { appendsFrom, appendsTo, appendsHash, appendsPrefixHash } : {}),
    ...(partial ? { partial } : {}) };
}

/** Usage is reported for every outcome that reached the model, including failures. */
export type ConsolidationOutcome =
  | { status: "skipped"; reason: string }
  | { status: "cancelled"; reason: string; usage?: UsageSummary }
  | { status: "nothing-to-consolidate"; declinedStems: string[]; usage?: UsageSummary }
  | { status: "conflict"; reason: string; usage?: UsageSummary }
  | { status: "failed"; reason: string; usage?: UsageSummary }
  | { status: "completed"; charsWritten: number; cleanedStems: string[]; redacted?: string[]; usage?: UsageSummary };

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
  /** Returns the model's text, and its usage when the caller can supply it. */
  complete: (systemPrompt: string, userMessage: string) => Promise<string | { text: string; usage: UsageSummary }>;
  /** Warn when a scope grows past this without ever being consolidated. */
  onOversizedGlobal?: (chars: number) => void;
}): Promise<ConsolidationOutcome> {
  const config = options.config ?? DEFAULT_CONSOLIDATION_CONFIG;
  const lock = new ConsolidationLock(options.store.consolidationLockPath);
  const declined = await options.store.readDeclined();
  const allNotes = await options.store.listSessionNotes();
  // Notes the model already declined are not re-submitted; otherwise every startup repays for the
  // same negative answer.
  const notes = allNotes.filter((note) => !declined.has(note.stem));
  const lastRunMs = options.lastRunMs ?? await options.store.readLastConsolidation();
  const gate = evaluateGates({ config, notes, lastRunMs, now: options.now });
  if (!gate.proceed) return { status: "skipped", reason: gate.reason };

  const existingRaw = await options.store.readMemory("workspace");
  // Head hash, logical revision, and forget epoch must come from one coordinated snapshot. Reading
  // them separately would let a publish or forget land between the fields.
  const snapshot = await options.store.consolidatedSnapshot();
  const baseHash = snapshot.hash;
  const epoch = snapshot.epoch;
  const consolidated = snapshot.content;
  const appends = await options.store.readPendingAppends();
  const message = buildConsolidationMessage(gate.notes, consolidated, appends);
  if (!message) return { status: "skipped", reason: "no readable sessions" };

  // Session notes are already scrubbed when flush writes them, but curated memory can be hand
  // edited, appended to by `remember`, restored from a backup, or written by an older version.
  const redactedInput = redactSecrets(message.content);

  // Take the lock only now, with the input assembled: it exists to keep two processes from paying
  // for the same model call, so holding it across the gate checks would serve no purpose.
  const hold = await lock.acquire();
  if (!hold) return { status: "skipped", reason: "another process is consolidating" };

  let response: string;
  let usage: UsageSummary | undefined;
  try {
    const completion = await options.complete(CONSOLIDATION_SYSTEM_PROMPT, redactedInput.content);
    if (typeof completion === "string") {
      response = completion.trim();
    } else {
      response = completion.text.trim();
      usage = completion.usage;
    }
  } catch (error) {
    await lock.rollback(hold);
    const failureUsage = (error as { usage?: UsageSummary }).usage;
    const reason = error instanceof Error ? error.message : String(error);
    // A cancelled call read nothing and judged nothing. Committing consumption state here would
    // mark notes declined, or drop a partial note's head, on the strength of an answer that was
    // never given.
    const cancelled = (error as { name?: string }).name === "MemoryRunnerCancelledError";
    return { status: cancelled ? "cancelled" : "failed", reason, ...(failureUsage ? { usage: failureUsage } : {}) };
  }

  const now = options.now ?? Date.now();

  if (!response || /^no[_\s-]?reply\.?$/i.test(response)) {
    // Even a declined pass must record progress: the partial head was read and paid for, so the
    // remainder becomes the note and only fully-read notes are marked declined. Otherwise the same
    // prefix is resubmitted on every startup.
    // A declined region was read and judged worthless, so it is consumed like any other: advancing
    // the offset is what stops it being resubmitted. A separate "declined" verdict on top would
    // additionally exclude whatever is appended after it.
    const declined = await options.store.commitConsolidation({
      now,
      epoch,
      expectedNoteHashes: message.noteHashes,
      consumedFrom: message.consumedFrom,
      consumedTo: message.consumedTo,
      consumedPrefixHashes: message.consumedPrefixHashes,
      recordConsolidation: false,
    });
    await lock.rollback(hold);
    if (declined === "conflict") return { status: "conflict", reason: "session notes changed during the model call", ...(usage ? { usage } : {}) };
    return { status: "nothing-to-consolidate", declinedStems: message.processedStems, ...(usage ? { usage } : {}) };
  }

  // Scrub again: the model can reconstruct a credential the input scrub did not recognize.
  const redactedOutput = redactSecrets(response);
  const content = redactedOutput.content;

  // An over-long response cannot be committed by cutting it short: the tail would be lost and the
  // curated document left ending mid-thought, while the notes that produced it are deleted. Reject
  // it and keep the notes so the next pass can try again.
  if ([...content].length > MAX_CONSOLIDATION_OUTPUT_CHARS) {
    await lock.rollback(hold);
    return { status: "failed", reason: `consolidation response exceeded ${MAX_CONSOLIDATION_OUTPUT_CHARS} characters`,
      ...(usage ? { usage } : {}) };
  }
  const redacted = [...new Set([...redactedInput.matched, ...redactedOutput.matched])];
  void existingRaw;

  // A response that is not a structured document would replace curated memory with prose or a
  // truncated fragment. Reject it and keep the notes for another attempt.
  if (!/^##\s+/m.test(content)) {
    await lock.rollback(hold);
    return { status: "failed", reason: "consolidation response had no markdown sections", ...(usage ? { usage } : {}) };
  }

  const committed = await options.store.commitConsolidation({
    now,
    epoch,
    memory: { content, expectedHash: baseHash, expectedRevision: snapshot.revision },
    ...(message.appendsTo !== undefined
      ? { foldedAppendsThrough: message.appendsTo, foldedAppendsFrom: message.appendsFrom,
          foldedAppendsHash: message.appendsHash, foldedAppendsPrefixHash: message.appendsPrefixHash }
      : {}),
    expectedNoteHashes: message.noteHashes,
    consumedFrom: message.consumedFrom,
    consumedTo: message.consumedTo,
    consumedPrefixHashes: message.consumedPrefixHashes,
    recordConsolidation: true,
  });
  if (committed === "conflict") {
    // Curated memory or a session note changed while the model was running. The other writer wins
    // and everything stays on disk for the next pass.
    await lock.rollback(hold);
    return { status: "conflict", reason: "memory or session notes changed during the model call", ...(usage ? { usage } : {}) };
  }
  await lock.recordConsolidation();

  // Global memory is only ever appended to, by explicit user request, so nothing trims it. Surface
  // growth rather than silently rewriting preferences the user chose to record.
  const globalMemory = await options.store.readCurated("global");
  if (globalMemory.length > MAX_GLOBAL_CHARS) options.onOversizedGlobal?.(globalMemory.length);

  return { status: "completed", charsWritten: content.length, cleanedStems: message.processedStems,
    ...(redacted.length > 0 ? { redacted } : {}), ...(usage ? { usage } : {}) };
}
