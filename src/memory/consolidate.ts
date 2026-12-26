import { neutralizeStructuralTags } from "../context-engine/structural-tags.js";
import { UNTRUSTED_INPUT_GUARD } from "./flush.js";
import { formatGroundingNotice, verifyMemoryGrounding } from "./grounding.js";
import { ConsolidationLock } from "./memory-lock.js";
import { contentHash, sanitizeTopicSlug } from "./memory-store.js";
import type { MemoryStore, SessionNote } from "./memory-store.js";
import { redactSecrets } from "./redaction.js";
import { stripSessionOnlyLedgerLines } from "./session-note-projection.js";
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

Topic pages are kept automatically: a page you do not mention is left exactly as it is. To change a page shown under "Existing topic", output its complete updated section with the same "<!-- topic: <slug> -->" marker. To remove a shown page whose content is wrong or fully superseded, output "<!-- delete-topic: <slug> -->" on its own line. Never copy the "## Topic Index" section; it is rebuilt for you. Link related pages with [[slug]].

If the session logs contain nothing worth persisting, respond with NO_REPLY.

${UNTRUSTED_INPUT_GUARD}`;

const LEDGER_SESSION_ONLY_DISCARD_BULLET =
  "   - Entries marked `[session-only]` (observations scoped only to a single session, task, branch, or ticket rather than durable workspace knowledge)";

export function buildConsolidationSystemPrompt(options: { ledgerMode?: boolean } = {}): string {
  if (!options.ledgerMode) return CONSOLIDATION_SYSTEM_PROMPT;
  return CONSOLIDATION_SYSTEM_PROMPT.replace(
    "   - Session metadata\n",
    `   - Session metadata\n${LEDGER_SESSION_ONLY_DISCARD_BULLET}\n`,
  );
}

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
  if (options.lastRunMs !== undefined && options.config.minHoursSinceLast > 0) {
    const hours = Math.max(0, now - options.lastRunMs) / 3_600_000;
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
  /** True when at least one durable note or pending append reached the model payload (false if all notes were session-only). */
  hasModelContent?: boolean;
  /** Existing topic pages whose complete body reached the model; only these may be replaced or deleted. */
  shownTopics?: string[];
  /** Redaction rule names triggered while preparing inputs before truncation. */
  redactedMatched?: string[];
}

function truncate(content: string, limit: number): string {
  const characters = [...content];
  return characters.length > limit ? characters.slice(0, limit).join("") : content;
}

const MIN_PARTIAL_CHARS = 500;

/**
 * Choose a raw prefix cut `0 < rawCut < raw.length` such that:
 * 1. The redacted + filtered + neutralized display text fits within `limit` characters; and
 * 2. Cutting at `rawCut` NEVER splits a secret so that an unredacted fragment leaks
 *    (verified by requiring `fullRedacted.startsWith(redactSecrets(raw.slice(0, rawCut)).content)`).
 */
function findSafeRawPrefixCut(params: {
  raw: string;
  fullRedacted: string;
  limit: number;
  minPartialChars?: number;
  transformDisplay: (redactedPrefix: string) => string;
}): { rawCut: number; display: string; remainder: string } | undefined {
  const { raw, fullRedacted, limit, minPartialChars, transformDisplay } = params;
  if (minPartialChars !== undefined && limit < minPartialChars) return undefined;
  if (limit <= 0 || raw.length === 0) return undefined;

  // Binary search the largest raw prefix whose display fits in `limit`.
  let lo = 0;
  let hi = raw.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const display = transformDisplay(redactSecrets(raw.slice(0, mid)).content);
    if (display.length <= limit) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let candidateCut = lo;
  if (candidateCut <= 0) return undefined;

  // Prefer cutting on a paragraph or line boundary when above minPartialChars.
  const window = raw.slice(0, candidateCut);
  const boundary = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"));
  if (minPartialChars === undefined) {
    if (boundary > 0 && boundary >= Math.floor(candidateCut * 0.5)) candidateCut = boundary;
  } else if (boundary >= minPartialChars) {
    candidateCut = boundary;
  }

  // Pull back if `candidateCut` landed inside a secret so that NEITHER the included prefix NOR the
  // deferred remainder can ever expose a partially unredacted secret (Finding 15).
  let rawCut = candidateCut;
  while (rawCut > 0) {
    const prefixRedacted = redactSecrets(raw.slice(0, rawCut)).content;
    const suffixRedacted = redactSecrets(raw.slice(rawCut)).content;
    if (prefixRedacted + suffixRedacted === fullRedacted) {
      const display = transformDisplay(prefixRedacted);
      if (display.length <= limit) {
        const remainder = raw.slice(rawCut).trim();
        if (minPartialChars !== undefined && (!display.trim() || !remainder)) {
          return undefined;
        }
        return { rawCut, display, remainder };
      }
    }
    const prevNl = raw.lastIndexOf("\n", rawCut - 1);
    const prevWs = raw.lastIndexOf(" ", rawCut - 1);
    const nextCut = Math.max(prevNl, prevWs);
    rawCut = nextCut >= 0 && nextCut < rawCut ? nextCut : rawCut - 1;
    if (minPartialChars !== undefined && rawCut < minPartialChars) return undefined;
  }
  return undefined;
}

export function buildConsolidationMessage(
  notes: readonly SessionNote[],
  existingMemory?: string,
  appends?: { content: string; from: number; prefix?: string },
  groundingNotice?: string,
  maxInputChars?: number,
  /** Existing topic pages, most relevant first. */
  existingTopics: ReadonlyArray<readonly [slug: string, body: string]> = [],
): ConsolidationMessage | undefined {
  const inputLimit =
    typeof maxInputChars === "number" && Number.isFinite(maxInputChars) && maxInputChars > 0
      ? Math.min(MAX_CONSOLIDATION_INPUT_CHARS, Math.floor(maxInputChars))
      : MAX_CONSOLIDATION_INPUT_CHARS;
  const parts: string[] = [];
  const processedStems: string[] = [];
  const noteHashes: Record<string, string> = {};
  const consumedFrom: Record<string, number> = {};
  const consumedTo: Record<string, number> = {};
  const consumedPrefixHashes: Record<string, string> = {};
  const redactedMatched = new Set<string>();
  const separator = "\n\n";
  let used = 0;
  let hasModelContent = false;

  const cost = (part: string): number => part.length + (parts.length > 0 ? separator.length : 0);
  const recordRedacted = (matched: readonly string[]): void => {
    for (const name of matched) redactedMatched.add(name);
  };

  // Always redact and neutralize structural tags BEFORE any truncation (Findings 15 & 16).
  if (groundingNotice?.trim()) {
    const red = redactSecrets(groundingNotice.trim());
    recordRedacted(red.matched);
    const safe = neutralizeStructuralTags(red.content);
    const part = `--- Workspace grounding verification ---\n${truncate(safe, Math.min(2_000, Math.floor(inputLimit / 4)))}`;
    parts.push(part);
    used += part.length;
  }

  if (existingMemory?.trim()) {
    const red = redactSecrets(existingMemory.trim());
    recordRedacted(red.matched);
    const safe = neutralizeStructuralTags(red.content);
    const existing = truncate(safe, Math.floor(inputLimit / 2));
    if (existing) {
      const part = `--- Existing memory document ---\n${existing}`;
      parts.push(part);
      used += cost(part);
    }
  }

  // Topic pages are offered whole or not at all: a truncated page would invite the model to
  // "update" it into something shorter. Pages that do not fit are listed by name and kept as they are.
  const shownTopics: string[] = [];
  if (existingTopics.length > 0) {
    let topicRoom = Math.min(Math.floor(inputLimit / 4), Math.floor((inputLimit - used) / 2));
    const hidden: string[] = [];
    for (const [slug, body] of existingTopics) {
      const red = redactSecrets(body);
      const part = `--- Existing topic: ${slug} ---\n${neutralizeStructuralTags(red.content)}`;
      if (cost(part) > topicRoom) {
        hidden.push(slug);
        continue;
      }
      recordRedacted(red.matched);
      topicRoom -= cost(part);
      used += cost(part);
      parts.push(part);
      shownTopics.push(slug);
    }
    if (hidden.length > 0) {
      const part = truncate(`--- Other topics (not shown, kept as they are) ---\n${hidden.join(", ")}`, 600);
      if (cost(part) <= topicRoom) {
        used += cost(part);
        parts.push(part);
      }
    }
  }

  let appendsFrom: number | undefined;
  let appendsTo: number | undefined;
  let appendsHash: string | undefined;
  let appendsPrefixHash: string | undefined;
  if (appends && appends.content.trim()) {
    const frame = "--- Pending appends ---\n";
    const share = Math.floor(inputLimit / 3);
    const room = Math.min(
      share,
      inputLimit - used - frame.length - (parts.length > 0 ? separator.length : 0),
    );
    if (room > 0) {
      const redFull = redactSecrets(appends.content);
      recordRedacted(redFull.matched);
      const safeFull = neutralizeStructuralTags(redFull.content);
      if (safeFull.length <= room) {
        const part = `${frame}${safeFull}`;
        used += cost(part);
        parts.push(part);
        hasModelContent = true;
        appendsFrom = appends.from;
        appendsTo = appends.from + appends.content.length;
        appendsHash = contentHash(appends.content);
        appendsPrefixHash = contentHash(`${appends.prefix ?? ""}${appends.content}`);
      } else {
        const sliced = findSafeRawPrefixCut({
          raw: appends.content,
          fullRedacted: redFull.content,
          limit: room,
          transformDisplay: (prefix) => neutralizeStructuralTags(prefix),
        });
        if (sliced && sliced.rawCut > 0) {
          const rawIncluded = appends.content.slice(0, sliced.rawCut);
          const part = `${frame}${sliced.display}`;
          used += cost(part);
          parts.push(part);
          hasModelContent = true;
          appendsFrom = appends.from;
          appendsTo = appends.from + rawIncluded.length;
          appendsHash = contentHash(rawIncluded);
          appendsPrefixHash = contentHash(`${appends.prefix ?? ""}${rawIncluded}`);
        }
      }
    }
  }

  let partial: ConsolidationMessage["partial"];
  for (const note of notes) {
    if (!note.content.trim()) continue;

    // Redact the full note FIRST (before any truncation or splitting), then strip `[session-only]`
    // ledger lines structurally (Finding 22 / Invariant 10) and neutralize structural tags (Finding 16).
    const redFull = redactSecrets(note.content);
    recordRedacted(redFull.matched);
    const filteredFull = stripSessionOnlyLedgerLines(redFull.content);
    const safeBody = neutralizeStructuralTags(filteredFull).trim();

    if (!safeBody) {
      // Note contained only `[session-only]` ledger lines: mark raw range consumed without
      // forwarding session-only content to the consolidation LLM.
      processedStems.push(note.stem);
      noteHashes[note.stem] = note.hash;
      consumedFrom[note.stem] = note.consumedThrough;
      consumedTo[note.stem] = note.consumedThrough + note.content.length;
      consumedPrefixHashes[note.stem] = contentHash(`${note.prefix ?? ""}${note.content}`);
      continue;
    }

    const whole = `--- Session ${note.stem} ---\n${safeBody}`;
    if (used + cost(whole) <= inputLimit) {
      parts.push(whole);
      hasModelContent = true;
      processedStems.push(note.stem);
      noteHashes[note.stem] = note.hash;
      consumedFrom[note.stem] = note.consumedThrough;
      consumedTo[note.stem] = note.consumedThrough + note.content.length;
      consumedPrefixHashes[note.stem] = contentHash(`${note.prefix ?? ""}${note.content}`);
      used += cost(whole);
      continue;
    }

    const frame = `--- Session ${note.stem} (partial) ---\n`;
    const room = inputLimit - used - frame.length - (parts.length > 0 ? separator.length : 0);
    const split = findSafeRawPrefixCut({
      raw: note.content,
      fullRedacted: redFull.content,
      limit: room,
      minPartialChars: Math.min(MIN_PARTIAL_CHARS, Math.max(100, Math.floor(inputLimit / 8))),
      transformDisplay: (prefix) => neutralizeStructuralTags(stripSessionOnlyLedgerLines(prefix)).trim(),
    });
    if (!split) break;
    parts.push(`${frame}${split.display}`);
    hasModelContent = true;
    partial = { stem: note.stem, remainder: split.remainder };
    const rawHead = note.content.slice(0, split.rawCut);
    noteHashes[note.stem] = contentHash(rawHead);
    consumedFrom[note.stem] = note.consumedThrough;
    consumedTo[note.stem] = note.consumedThrough + rawHead.length;
    consumedPrefixHashes[note.stem] = contentHash(`${note.prefix ?? ""}${rawHead}`);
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
    hasModelContent,
    ...(shownTopics.length > 0 ? { shownTopics } : {}),
    ...(redactedMatched.size > 0 ? { redactedMatched: [...redactedMatched] } : {}),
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
  });

  return { indexContent: withTopicIndex(inlineParts.join("\n\n"), topics), topics };
}

const TOPIC_INDEX_HEADING = "## Topic Index";

function topicHeading(slug: string, body: string): string {
  return /^#{1,3}\s+(.+?)\s*$/m.exec(body)?.[1] ?? slug;
}

/** Drop any `## Topic Index` section, which is always derived from the topic pages themselves. */
export function withoutTopicIndex(markdown: string): string {
  const kept: string[] = [];
  let inside = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^#{1,2}\s+/.test(line)) inside = line.trim() === TOPIC_INDEX_HEADING;
    if (!inside) kept.push(line);
  }
  return kept.join("\n").trim();
}

/** The always-loaded document: inline knowledge followed by one line per topic page. */
export function withTopicIndex(inline: string, topics: Readonly<Record<string, string>>): string {
  const body = withoutTopicIndex(inline);
  const slugs = Object.keys(topics);
  if (slugs.length === 0) return body;
  const bullets = slugs.map((slug) => {
    const lead = topics[slug]!
      .split(/\r?\n/)
      .find((line) => line.trim() && !line.startsWith("#") && !line.startsWith("<!--"))
      ?.replace(/^[-*]\s*/, "")
      .slice(0, 120);
    return `- **${topicHeading(slug, topics[slug]!)}** (\`topics/${slug}.md\`)${lead ? `: ${lead}` : ""}`;
  });
  const index = `${TOPIC_INDEX_HEADING}\nUse \`search_memory\` or \`get_memory\` with \`topic\` for detailed notes:\n${bullets.join("\n")}`;
  return body ? `${body}\n\n${index}` : index;
}

/**
 * Apply a consolidation response to the existing topic pages.
 *
 * Silence never deletes. The model sees a bounded selection of pages, so a page missing from its
 * answer usually means it had nothing to add, or was never shown the page at all. Only a page it saw
 * in full can be replaced or removed, and removal has to be asked for by name.
 */
export function mergeConsolidatedTopics(
  response: string,
  existing: Readonly<Record<string, string>>,
  shown: readonly string[],
): { indexContent: string; topics: Record<string, string>; deleted: string[] } {
  const visible = new Set(shown);
  const deleted = new Set<string>();
  const byHeading = new Map(
    Object.entries(existing).map(([slug, body]) => [topicHeading(slug, body).toLowerCase(), slug]),
  );
  const lines: string[] = [];
  const source = withoutTopicIndex(response).split(/\r?\n/);
  source.forEach((line, index) => {
    const directive = /^<!--\s*delete-topic:\s*([a-zA-Z0-9._-]+)\s*-->$/i.exec(line.trim());
    if (directive) {
      const slug = directive[1]!.toLowerCase();
      if (visible.has(slug) && slug in existing) deleted.add(slug);
      return;
    }
    lines.push(line);
    // A section that carries an existing page's heading is that page, even without its marker;
    // otherwise the same knowledge would live both inline and in the page.
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    const slug = heading ? byHeading.get(heading[1]!.toLowerCase()) : undefined;
    const next = source.slice(index + 1).find((candidate) => candidate.trim());
    if (slug && !/^<!--\s*topic:/i.test(next?.trim() ?? "")) lines.push(`<!-- topic: ${slug} -->`);
  });

  const partitioned = partitionConsolidatedTopics(lines.join("\n"));
  const topics: Record<string, string> = { ...existing };
  for (const slug of deleted) delete topics[slug];
  for (const [rawSlug, body] of Object.entries(partitioned.topics)) {
    const slug = sanitizeTopicSlug(rawSlug);
    deleted.delete(slug);
    const previous = existing[slug];
    topics[slug] =
      previous === undefined || visible.has(slug)
        ? body
        : `${previous}\n\n${body.replace(/^#{1,3}\s+.*(?:\r?\n|$)/, "").trim()}`.trim();
  }
  return { indexContent: withTopicIndex(partitioned.indexContent, topics), topics, deleted: [...deleted].sort() };
}

/** Order pages so the ones this pass is most likely to touch are the ones that fit. */
function rankTopicsFor(
  topics: Readonly<Record<string, string>>,
  incoming: string,
  projectRoot?: string,
): Array<[string, string]> {
  const words = (text: string): Set<string> => new Set(text.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? []);
  const wanted = words(incoming);
  return Object.entries(topics)
    .map(([slug, body]) => {
      const own = words(body);
      const overlap = [...own].filter((word) => wanted.has(word)).length / Math.max(1, Math.sqrt(own.size));
      const drift = projectRoot && formatGroundingNotice(verifyMemoryGrounding(body, projectRoot)) ? 1_000 : 0;
      return { slug, body, score: overlap + drift };
    })
    .sort((left, right) => right.score - left.score || left.slug.localeCompare(right.slug))
    .map(({ slug, body }) => [slug, body]);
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
      topicsDeleted?: string[];
      cleanedStems: string[];
      stalePathsDetected?: string[];
      redacted?: string[];
      usage?: UsageSummary;
    };

export async function consolidateMemory(options: {
  store: MemoryStore;
  /** Optional workspace root to verify cited file paths and symbols before consolidating. */
  projectRoot?: string;
  /** When true (ledger memory mode), instructs consolidation to discard `[session-only]` entries. Default false. */
  ledgerMode?: boolean;
  /** Optional upper bound on consolidation prompt input chars (clamped to `MAX_CONSOLIDATION_INPUT_CHARS`). */
  maxInputChars?: number;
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
    ...Object.values(snapshot.topics),
    appends.content,
    ...gate.notes.map((note) => note.content),
  ].join("\n\n");
  const groundingReport = options.projectRoot
    ? verifyMemoryGrounding(combinedCandidateText, options.projectRoot)
    : undefined;
  const groundingNotice = groundingReport ? formatGroundingNotice(groundingReport) : undefined;

  const rankedTopics = rankTopicsFor(
    snapshot.topics,
    [appends.content, ...gate.notes.map((note) => note.content)].join("\n"),
    options.projectRoot,
  );
  const message = buildConsolidationMessage(
    gate.notes, consolidated, appends, groundingNotice, options.maxInputChars, rankedTopics,
  );
  if (!message) return { status: "skipped", reason: "no readable sessions" };

  if (message.hasModelContent === false) {
    // All eligible notes contained only `[session-only]` lines and there were no pending appends:
    // consume them structurally without sending session-only data to the LLM (Finding 22).
    const now = options.now ?? Date.now();
    const declinedCommit = await options.store.commitConsolidation({
      now,
      epoch,
      expectedNoteHashes: message.noteHashes,
      consumedFrom: message.consumedFrom,
      consumedTo: message.consumedTo,
      consumedPrefixHashes: message.consumedPrefixHashes,
      recordConsolidation: false,
    });
    if (declinedCommit === "conflict") {
      return { status: "conflict", reason: "session notes changed before commit" };
    }
    return { status: "nothing-to-consolidate", declinedStems: message.processedStems };
  }

  const redactedInput = redactSecrets(message.content);
  const inputRedactedRules = [...new Set([...(message.redactedMatched ?? []), ...redactedInput.matched])];

  const hold = await lock.acquire();
  if (!hold) return { status: "skipped", reason: "another process is consolidating" };

  let response: string;
  let usage: UsageSummary | undefined;
  const systemPrompt = buildConsolidationSystemPrompt({ ledgerMode: options.ledgerMode });
  try {
    const completion = await options.complete(systemPrompt, redactedInput.content);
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
  const redacted = [...new Set([...inputRedactedRules, ...redactedOutput.matched])];

  if (!/^##\s+/m.test(content)) {
    await lock.rollback(hold);
    return { status: "failed", reason: "consolidation response had no markdown sections", ...(usage ? { usage } : {}) };
  }

  const partitioned = mergeConsolidatedTopics(content, snapshot.topics, message.shownTopics ?? []);

  const committed = await options.store.commitConsolidation({
    now,
    epoch,
    memory: { content: partitioned.indexContent, expectedHash: baseHash, expectedRevision: snapshot.revision },
    topics: partitioned.topics,
    expectedTopicsHash: snapshot.topicsHash,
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
    ...(partitioned.deleted.length > 0 ? { topicsDeleted: partitioned.deleted } : {}),
    cleanedStems: message.processedStems,
    ...(groundingReport && groundingReport.missingPaths.length > 0
      ? { stalePathsDetected: groundingReport.missingPaths }
      : {}),
    ...(redacted.length > 0 ? { redacted } : {}),
    ...(usage ? { usage } : {}),
  };
}
