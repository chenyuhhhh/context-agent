import { UNTRUSTED_INPUT_GUARD } from "./flush.js";
import { formatGroundingNotice, verifyMemoryGrounding } from "./grounding.js";
import { ConsolidationLock } from "./memory-lock.js";
import { contentHash } from "./memory-store.js";
import type { MemoryStore, SessionNote } from "./memory-store.js";
import { redactSecrets } from "./redaction.js";
import type { UsageSummary } from "../agent-runtime/results.js";

/**
 * Memory consolidation: a low-frequency, code-grounded reflective pass that folds accumulated
 * session notes and workspace appends into structured curated memory (`CONSOLIDATED.md` + optional
 * `topics/<slug>.md` topic documents).
 */

export const CONSOLIDATION_SYSTEM_PROMPT = `You are performing a reflective consolidation pass over project memory files. Synthesize recent session logs into durable, well-organized memories so future sessions orient quickly.

You will receive recent session logs, optional existing memory, and an optional Workspace Grounding Verification report showing whether file paths and symbols cited in prior notes still exist in the live repository. Your job:

1. **Merge** related information into coherent topic summaries
2. **Resolve contradictions & prune ungrounded code claims** — when a later session contradicts an earlier one, keep ONLY the later account and drop the superseded fact completely (do not write "migrated from X" history). When the Workspace Grounding Verification report lists a file path or symbol under Missing paths / Missing symbols, DELETE every claim that depends on that missing file or symbol and never cite missing paths in your output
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

Respond with a single markdown document using ## headers to separate topics. Each topic must be self-contained and useful to a future session. When the merged knowledge spans 3 or more distinct subsystems with detailed rules, keep the first "## Overview" section concise and place "<!-- topic: <kebab-slug> -->" immediately below each deep subsystem "## <Heading>" so detailed subsystem sections can be indexed into topics/<slug>.md for on-demand lookup.

If the session logs contain nothing worth persisting, respond with NO_REPLY.

${UNTRUSTED_INPUT_GUARD}`;

export const MAX_CONSOLIDATION_INPUT_CHARS = 32_000;
/** Inline index budget before deep sections are split out into `topics/<slug>.md`. */
export const MAX_INLINE_CONSOLIDATED_CHARS = 8_000;
/** Total consolidation output ceiling across index + extracted topic files. */
export const MAX_CONSOLIDATION_OUTPUT_CHARS = 48_000;

export const MAX_GLOBAL_CHARS = 4_000;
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
  processedStems: string[];
  noteHashes: Record<string, string>;
  consumedFrom: Record<string, number>;
  consumedTo: Record<string, number>;
  consumedPrefixHashes: Record<string, string>;
  appendsFrom?: number;
  appendsTo?: number;
  appendsHash?: string;
  appendsPrefixHash?: string;
  partial?: { stem: string; remainder: string };
}

function truncate(content: string, limit: number): string {
  const characters = [...content];
  return characters.length > limit ? characters.slice(0, limit).join("") : content;
}

const MIN_PARTIAL_CHARS = 500;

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
  appends?: { content: string; from: number; prefix?: string },
  groundingNotice?: string,
): ConsolidationMessage | undefined {
  const parts: string[] = [];
  const processedStems: string[] = [];
  const noteHashes: Record<string, string> = {};
  const consumedFrom: Record<string, number> = {};
  const consumedTo: Record<string, number> = {};
  const consumedPrefixHashes: Record<string, string> = {};
  const separator = "\n\n";
  let used = 0;

  const cost = (part: string): number => part.length + (parts.length > 0 ? separator.length : 0);

  if (groundingNotice?.trim()) {
    const part = `--- Workspace grounding verification ---\n${truncate(groundingNotice.trim(), 2_000)}`;
    parts.push(part);
    used += part.length;
  }

  const existing = truncate(existingMemory?.trim() ?? "", Math.floor(MAX_CONSOLIDATION_INPUT_CHARS / 2));
  if (existing) {
    const part = `--- Existing memory document ---\n${existing}`;
    parts.push(part);
    used += cost(part);
  }

  let appendsFrom: number | undefined;
  let appendsTo: number | undefined;
  let appendsHash: string | undefined;
  let appendsPrefixHash: string | undefined;
  if (appends && appends.content.trim()) {
    const frame = "--- Pending appends ---\n";
    const share = Math.floor(MAX_CONSOLIDATION_INPUT_CHARS / 3);
    const room = Math.min(
      share,
      MAX_CONSOLIDATION_INPUT_CHARS - used - frame.length - (parts.length > 0 ? separator.length : 0),
    );
    if (room > 0) {
      const included = truncate(appends.content, room);
      const part = `${frame}${included}`;
      used += cost(part);
      parts.push(part);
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

    const frame = `--- Session ${note.stem} (partial) ---\n`;
    const room = MAX_CONSOLIDATION_INPUT_CHARS - used - frame.length - (parts.length > 0 ? separator.length : 0);
    const split = splitAt(body, room);
    if (!split) break;
    parts.push(`${frame}${split.head}`);
    partial = { stem: note.stem, remainder: split.tail };
    noteHashes[note.stem] = contentHash(note.content.slice(0, split.head.length));
    consumedFrom[note.stem] = note.consumedThrough;
    consumedTo[note.stem] = note.consumedThrough + split.head.length;
    consumedPrefixHashes[note.stem] = contentHash(`${note.prefix ?? ""}${note.content.slice(0, split.head.length)}`);
    break;
  }

  if (processedStems.length === 0 && !partial) return undefined;
  const content = parts.join(separator);
  return {
    content,
    processedStems,
    noteHashes,
    consumedFrom,
    consumedTo,
    consumedPrefixHashes,
    ...(appendsTo !== undefined ? { appendsFrom, appendsTo, appendsHash, appendsPrefixHash } : {}),
    ...(partial ? { partial } : {}),
  };
}

function slugifyHeading(heading: string, index: number): string {
  const slug = heading
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || `topic-${index + 1}`;
}

/**
 * Partition consolidated Markdown into an inline `CONSOLIDATED.md` index plus optional `topics/<slug>.md`
 * files when total content grows past `MAX_INLINE_CONSOLIDATED_CHARS` (8K) or contains explicit
 * `<!-- topic: slug -->` directives.
 */
export function partitionConsolidatedTopics(markdown: string): {
  indexContent: string;
  topics: Record<string, string>;
} {
  const trimmed = markdown.trim();
  const sections: Array<{ heading: string; explicitSlug?: string; raw: string }> = [];
  const lines = trimmed.split(/\r?\n/);
  let currentHeading = "";
  let currentSlug: string | undefined;
  let buffer: string[] = [];

  const flush = (): void => {
    const body = buffer.join("\n").trim();
    if (body) {
      sections.push({ heading: currentHeading || "Overview", explicitSlug: currentSlug, raw: body });
    }
    buffer = [];
    currentSlug = undefined;
  };

  for (const line of lines) {
    const topicDirective = /^<!--\s*topic:\s*([a-zA-Z0-9._-]+)\s*-->$/i.exec(line.trim());
    if (topicDirective) {
      currentSlug = topicDirective[1]!.toLowerCase();
      continue;
    }
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2 && buffer.length > 0) {
      flush();
      currentHeading = h2[1]!;
    } else if (h2) {
      currentHeading = h2[1]!;
    }
    buffer.push(line);
  }
  flush();

  const hasExplicitTopics = sections.some((section) => Boolean(section.explicitSlug));
  if (!hasExplicitTopics && [...trimmed].length <= MAX_INLINE_CONSOLIDATED_CHARS) {
    return { indexContent: trimmed, topics: {} };
  }

  const topics: Record<string, string> = {};
  const inlineParts: string[] = [];
  const topicIndexBullets: string[] = [];
  let inlineUsed = 0;

  sections.forEach((section, index) => {
    const mustSpill =
      Boolean(section.explicitSlug) ||
      (inlineParts.length > 0 && inlineUsed + section.raw.length > MAX_INLINE_CONSOLIDATED_CHARS - 800);
    if (!mustSpill) {
      inlineParts.push(section.raw);
      inlineUsed += section.raw.length + 2;
      return;
    }
    const baseSlug = section.explicitSlug ?? slugifyHeading(section.heading, index);
    let slug = baseSlug;
    let suffix = 2;
    while (slug in topics) {
      slug = `${baseSlug}-${suffix++}`;
    }
    topics[slug] = section.raw;
    const firstBullet = section.raw
      .split(/\r?\n/)
      .find((line) => line.trim() && !line.startsWith("#"))
      ?.replace(/^[-*]\s*/, "")
      .slice(0, 120);
    topicIndexBullets.push(
      `- **${section.heading}** (\`topics/${slug}.md\`)${firstBullet ? `: ${firstBullet}` : ""}`,
    );
  });

  if (topicIndexBullets.length > 0) {
    inlineParts.push(`## Topic Index\nUse \`search_memory\` or \`get_memory\` with \`topic\` for detailed notes:\n${topicIndexBullets.join("\n")}`);
  }
  return {
    indexContent: inlineParts.join("\n\n").trim(),
    topics,
  };
}

export type ConsolidationOutcome =
  | { status: "skipped"; reason: string }
  | { status: "cancelled"; reason: string; usage?: UsageSummary }
  | { status: "nothing-to-consolidate"; declinedStems: string[]; usage?: UsageSummary }
  | { status: "conflict"; reason: string; usage?: UsageSummary }
  | { status: "failed"; reason: string; usage?: UsageSummary }
  | {
      status: "completed";
      charsWritten: number;
      topicsWritten: string[];
      cleanedStems: string[];
      stalePathsDetected?: string[];
      redacted?: string[];
      usage?: UsageSummary;
    };

export async function consolidateMemory(options: {
  store: MemoryStore;
  /** Optional workspace root to verify cited file paths and symbols before consolidating. */
  projectRoot?: string;
  config?: ConsolidationConfig;
  lastRunMs?: number;
  now?: number;
  complete: (systemPrompt: string, userMessage: string) => Promise<string | { text: string; usage: UsageSummary }>;
  onOversizedGlobal?: (chars: number) => void;
}): Promise<ConsolidationOutcome> {
  const config = options.config ?? DEFAULT_CONSOLIDATION_CONFIG;
  const lock = new ConsolidationLock(options.store.consolidationLockPath);
  const declined = await options.store.readDeclined();
  const allNotes = await options.store.listSessionNotes();
  const notes = allNotes.filter((note) => !declined.has(note.stem));
  const lastRunMs = options.lastRunMs ?? (await options.store.readLastConsolidation());
  const gate = evaluateGates({ config, notes, lastRunMs, now: options.now });
  if (!gate.proceed) return { status: "skipped", reason: gate.reason };

  const snapshot = await options.store.consolidatedSnapshot();
  const baseHash = snapshot.hash;
  const epoch = snapshot.epoch;
  const consolidated = snapshot.content;
  const appends = await options.store.readPendingAppends();

  // Verify code grounding against the live workspace when available.
  const combinedCandidateText = [
    consolidated,
    appends.content,
    ...gate.notes.map((note) => note.content),
  ].join("\n\n");
  const groundingReport = options.projectRoot
    ? verifyMemoryGrounding(combinedCandidateText, options.projectRoot)
    : undefined;
  const groundingNotice = groundingReport ? formatGroundingNotice(groundingReport) : undefined;

  const message = buildConsolidationMessage(gate.notes, consolidated, appends, groundingNotice);
  if (!message) return { status: "skipped", reason: "no readable sessions" };

  const redactedInput = redactSecrets(message.content);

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
    const cancelled = (error as { name?: string }).name === "MemoryRunnerCancelledError";
    return { status: cancelled ? "cancelled" : "failed", reason, ...(failureUsage ? { usage: failureUsage } : {}) };
  }

  const now = options.now ?? Date.now();

  if (!response || /^no[_\s-]?reply\.?$/i.test(response)) {
    const declinedCommit = await options.store.commitConsolidation({
      now,
      epoch,
      expectedNoteHashes: message.noteHashes,
      consumedFrom: message.consumedFrom,
      consumedTo: message.consumedTo,
      consumedPrefixHashes: message.consumedPrefixHashes,
      recordConsolidation: false,
    });
    await lock.rollback(hold);
    if (declinedCommit === "conflict") {
      return {
        status: "conflict",
        reason: "session notes changed during the model call",
        ...(usage ? { usage } : {}),
      };
    }
    return { status: "nothing-to-consolidate", declinedStems: message.processedStems, ...(usage ? { usage } : {}) };
  }

  const redactedOutput = redactSecrets(response);
  const content = redactedOutput.content;

  if ([...content].length > MAX_CONSOLIDATION_OUTPUT_CHARS) {
    await lock.rollback(hold);
    return {
      status: "failed",
      reason: `consolidation response exceeded ${MAX_CONSOLIDATION_OUTPUT_CHARS} characters`,
      ...(usage ? { usage } : {}),
    };
  }
  const redacted = [...new Set([...redactedInput.matched, ...redactedOutput.matched])];

  if (!/^##\s+/m.test(content)) {
    await lock.rollback(hold);
    return { status: "failed", reason: "consolidation response had no markdown sections", ...(usage ? { usage } : {}) };
  }

  const partitioned = partitionConsolidatedTopics(content);

  const committed = await options.store.commitConsolidation({
    now,
    epoch,
    memory: { content: partitioned.indexContent, expectedHash: baseHash, expectedRevision: snapshot.revision },
    topics: partitioned.topics,
    ...(message.appendsTo !== undefined
      ? {
          foldedAppendsThrough: message.appendsTo,
          foldedAppendsFrom: message.appendsFrom,
          foldedAppendsHash: message.appendsHash,
          foldedAppendsPrefixHash: message.appendsPrefixHash,
        }
      : {}),
    expectedNoteHashes: message.noteHashes,
    consumedFrom: message.consumedFrom,
    consumedTo: message.consumedTo,
    consumedPrefixHashes: message.consumedPrefixHashes,
    recordConsolidation: true,
  });
  if (committed === "conflict") {
    await lock.rollback(hold);
    return {
      status: "conflict",
      reason: "memory or session notes changed during the model call",
      ...(usage ? { usage } : {}),
    };
  }
  await lock.recordConsolidation();

  const globalMemory = await options.store.readCurated("global");
  if (globalMemory.length > MAX_GLOBAL_CHARS) options.onOversizedGlobal?.(globalMemory.length);

  return {
    status: "completed",
    charsWritten: partitioned.indexContent.length,
    topicsWritten: Object.keys(partitioned.topics).sort(),
    cleanedStems: message.processedStems,
    ...(groundingReport && groundingReport.missingPaths.length > 0
      ? { stalePathsDetected: groundingReport.missingPaths }
      : {}),
    ...(redacted.length > 0 ? { redacted } : {}),
    ...(usage ? { usage } : {}),
  };
}
