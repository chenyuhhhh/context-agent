/**
 * Pure leaf helpers for workspace/global memory epochs and deterministic ledger session-note
 * projection (zero imports from `memory-store.ts`, `observation-store.ts`, or `ledger.ts`,
 * so every layer can share one canonical projection without circular dependencies).
 */

import { neutralizeStructuralTags } from "../context-engine/structural-tags.js";

export type ProjectionLedgerVersion = 1 | 2;
export type ProjectionLedgerAnchorType = "path" | "command" | "symbol" | "env";
export type ProjectionLedgerEntryKind =
  | "constraint"
  | "warning"
  | "env"
  | "decision"
  | "fact"
  | "failed_attempt";

export interface ProjectionLedgerAnchor {
  type: ProjectionLedgerAnchorType;
  value: string;
  contentSha256?: string;
}

export interface ProjectionLedgerEntry {
  id: string;
  kind: ProjectionLedgerEntryKind;
  claim: string;
  anchors: ProjectionLedgerAnchor[];
  durability: "session" | "workspace";
  source?: "environment" | "user";
  supersedes?: string;
  sourceEpoch: number;
  createdAt: string;
}

/**
 * Single memory epoch predicate shared across workspace and global scopes by every reader of
 * the observation-ledger pipeline and frozen context envelopes (Invariants 1 & 13).
 *
 * When `currentEpoch` is `undefined` (no `MemoryStore`, e.g. single-session stress evaluations),
 * all records pass. Otherwise only records stamped with the current epoch survive.
 */
export function isCurrentMemoryEpoch(
  recordEpoch: number | undefined,
  currentEpoch: number | undefined,
): boolean {
  if (currentEpoch === undefined) return true;
  return recordEpoch === currentEpoch;
}

const ANCHOR_TYPE_ORDER: Record<ProjectionLedgerAnchorType, number> = {
  path: 0,
  command: 1,
  symbol: 2,
  env: 3,
};

const RENDER_ORDER_V1: readonly ProjectionLedgerEntryKind[] = [
  "constraint",
  "warning",
  "env",
  "decision",
  "fact",
  "failed_attempt",
];

const RENDER_ORDER_V2: readonly ProjectionLedgerEntryKind[] = [
  "constraint",
  "warning",
  "env",
  "decision",
  "failed_attempt",
];

const SESSION_NOTE_HEADINGS: Record<ProjectionLedgerEntryKind, string> = {
  constraint: "## Constraints",
  warning: "## Warnings",
  env: "## Environment",
  decision: "## Decisions",
  fact: "## Facts",
  failed_attempt: "## Failed attempts",
};

function parseEntrySeq(id: string): number {
  const match = /^L(?:[A-Za-z0-9_]+-)?(\d+)$/.exec(id.trim());
  if (!match) return Number.MAX_SAFE_INTEGER;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : Number.MAX_SAFE_INTEGER;
}

function compareEntriesById(left: ProjectionLedgerEntry, right: ProjectionLedgerEntry): number {
  const diff = parseEntrySeq(left.id) - parseEntrySeq(right.id);
  return diff !== 0 ? diff : left.id.localeCompare(right.id);
}

function compareProjectionAnchors(left: ProjectionLedgerAnchor, right: ProjectionLedgerAnchor): number {
  const diff = ANCHOR_TYPE_ORDER[left.type] - ANCHOR_TYPE_ORDER[right.type];
  return diff !== 0 ? diff : left.value.localeCompare(right.value);
}

function formatProjectionAnchors(anchors: readonly ProjectionLedgerAnchor[]): string {
  if (anchors.length === 0) return "";
  const sorted = [...anchors].sort(compareProjectionAnchors);
  return ` (${sorted.map((a) => `${a.type}: ${neutralizeStructuralTags(a.value).replace(/\s+/g, " ").trim()}`).join("; ")})`;
}

/**
 * Escape leading bracketed provenance/scope tags in claim text (e.g. `[user]`, `[env]`,
 * `[session-only]`) so an environment claim can never impersonate a user-origin or scope tag.
 */
function escapeLeadingClaimTags(claim: string): string {
  return claim.replace(/^(\s*)\[(\s*(?:user|env|session-only)\s*)\]/i, "$1\\[$2]");
}

/**
 * Deterministically render ledger entries as a Markdown session note grouped by kind with anchors,
 * explicit provenance tag (`[user]` or `[env]`), and scope tag (`[session-only]` for session-scoped
 * entries), suitable for `consolidateMemory` and `MemorySearchIndex` (Finding 22).
 */
export function renderLedgerSessionNote(
  entries: readonly ProjectionLedgerEntry[],
  options: { version?: ProjectionLedgerVersion } = {},
): string {
  const version: ProjectionLedgerVersion = options.version ?? 2;
  if (entries.length === 0) return "";

  const byKind = new Map<ProjectionLedgerEntryKind, ProjectionLedgerEntry[]>();
  for (const entry of entries) {
    const list = byKind.get(entry.kind) ?? [];
    list.push(entry);
    byKind.set(entry.kind, list);
  }

  const order = version === 2 ? RENDER_ORDER_V2 : RENDER_ORDER_V1;
  const sections: string[] = [];
  for (const kind of order) {
    const group = byKind.get(kind);
    if (!group || group.length === 0) continue;
    const sorted = [...group].sort(compareEntriesById);
    const lines = [
      SESSION_NOTE_HEADINGS[kind],
      ...sorted.map((entry) => {
        const sourceTag = entry.source === "user" ? " [user]" : " [env]";
        const scopeTag = entry.durability === "session" ? " [session-only]" : "";
        const safeClaim = escapeLeadingClaimTags(
          neutralizeStructuralTags(entry.claim).replace(/\s+/g, " ").trim(),
        );
        return `- [${entry.id}]${sourceTag}${scopeTag} ${safeClaim}${formatProjectionAnchors(entry.anchors)}`;
      }),
    ];
    sections.push(lines.join("\n"));
  }

  return sections.join("\n\n");
}

const NOTE_ENTRY_ID_RE = /^- \[([A-Za-z][A-Za-z0-9_-]{1,63})\]/gm;

/** Extract all observation IDs rendered as `- [<id>] ...` bullets in a session note slice. */
export function extractSessionNoteEntryIds(markdown: string): Set<string> {
  const ids = new Set<string>();
  for (const match of markdown.matchAll(NOTE_ENTRY_ID_RE)) {
    ids.add(match[1]!);
  }
  return ids;
}

/** Matches structured ledger session-only bullets (`- [ID] [env|user] [session-only] ...` or legacy `- [ID] [session-only] ...`). */
const SESSION_ONLY_LEDGER_LINE_RE =
  /^- \[[A-Za-z][A-Za-z0-9_-]{1,63}\](?: \[(?:user|env)\])? \[session-only\](?:\s|$)/;

/**
 * Deterministically strip `[session-only]` ledger lines (and any resulting empty `## Heading`
 * sections) before feeding session notes to the consolidation LLM (Finding 22 / Invariant 10).
 */
export function stripSessionOnlyLedgerLines(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const kept: string[] = [];
  let sawAnySessionOnly = false;
  for (const line of lines) {
    if (SESSION_ONLY_LEDGER_LINE_RE.test(line)) {
      sawAnySessionOnly = true;
      continue;
    }
    kept.push(line);
  }
  if (!sawAnySessionOnly) return markdown;

  // Prune any `## Heading` sections that have no remaining non-blank body lines.
  const pruned: string[] = [];
  let i = 0;
  while (i < kept.length) {
    const line = kept[i]!;
    if (/^##\s+/.test(line)) {
      let j = i + 1;
      let hasBody = false;
      while (j < kept.length && !/^##\s+/.test(kept[j]!)) {
        if (kept[j]!.trim()) hasBody = true;
        j += 1;
      }
      if (hasBody) {
        for (let k = i; k < j; k += 1) pruned.push(kept[k]!);
      }
      i = j;
      continue;
    }
    pruned.push(line);
    i += 1;
  }
  return pruned.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Compute the deterministic target content of `sessions/<stem>.md` from the store's non-superseded
 * entries for a session, preserving any already-consumed prefix `[0 .. consumed)` verbatim so
 * `readConsumed(stem)` hashes stay valid (Design decision 3 / Finding 7).
 */
export function buildDeterministicSessionNoteContent(params: {
  entries: readonly ProjectionLedgerEntry[];
  version?: ProjectionLedgerVersion;
  existingContent: string;
  consumedOffset: number;
}): string {
  const version = params.version ?? 2;
  if (params.consumedOffset > 0 && params.existingContent.length >= params.consumedOffset) {
    const consumedPrefix = params.existingContent.slice(0, params.consumedOffset);
    const consumedIds = extractSessionNoteEntryIds(consumedPrefix);
    const pendingEntries = params.entries.filter((entry) => !consumedIds.has(entry.id));
    const pendingBody = renderLedgerSessionNote(pendingEntries, { version }).trim();
    if (!pendingBody) return consumedPrefix;
    const sep = consumedPrefix.endsWith("\n") ? "\n" : "\n\n";
    return `${consumedPrefix}${sep}${pendingBody}\n`;
  }

  const fullBody = renderLedgerSessionNote(params.entries, { version }).trim();
  return fullBody ? `${fullBody}\n` : "";
}

export interface ProjectedSessionNote {
  sessionId: string;
  sessionStem: string;
  entries: ProjectionLedgerEntry[];
  version: ProjectionLedgerVersion;
  /** Number of current-epoch batch records committed for this session in `observations.jsonl`. */
  batchCount: number;
}

/**
 * Fold `observations.jsonl` at `currentEpoch` and return every session with at least one
 * note-projected batch (`projectNote: true`), together with its complete deterministic list of
 * non-superseded entries (both workspace and session-scoped, preserving session-hidden workspace
 * entries). Used by `MemoryStore` to regenerate behind-the-store notes on startup.
 */
export function extractProjectedSessionsFromJsonl(
  rawJsonl: string,
  currentEpoch: number,
): Map<string, ProjectedSessionNote> {
  const perSession = new Map<
    string,
    {
      sessionId: string;
      sessionStem: string;
      hasProjectedBatch: boolean;
      batchCount: number;
      entriesById: Map<string, ProjectionLedgerEntry>;
      supersededIds: Set<string>;
      version: ProjectionLedgerVersion;
    }
  >();

  for (const line of rawJsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const rec = parsed as Record<string, unknown>;
    if (rec.version !== 1 || rec.type !== "batch") continue;
    if (typeof rec.memoryEpoch !== "number" || !Number.isInteger(rec.memoryEpoch)) continue;
    if (!isCurrentMemoryEpoch(rec.memoryEpoch, currentEpoch)) continue;
    if (typeof rec.sessionId !== "string" || typeof rec.sessionStem !== "string") continue;

    let bucket = perSession.get(rec.sessionId);
    if (!bucket) {
      bucket = {
        sessionId: rec.sessionId,
        sessionStem: rec.sessionStem,
        hasProjectedBatch: false,
        batchCount: 0,
        entriesById: new Map<string, ProjectionLedgerEntry>(),
        supersededIds: new Set<string>(),
        version: 2,
      };
      perSession.set(rec.sessionId, bucket);
    }
    bucket.batchCount += 1;
    if (rec.projectNote === true) {
      bucket.hasProjectedBatch = true;
    }
    if (rec.ledgerVersion === 1 || rec.ledgerVersion === 2) {
      bucket.version = rec.ledgerVersion;
    }
    if (Array.isArray(rec.observations)) {
      for (const rawEntry of rec.observations) {
        if (rawEntry && typeof rawEntry === "object" && typeof (rawEntry as { id?: unknown }).id === "string") {
          const entry = rawEntry as ProjectionLedgerEntry;
          if (!bucket.entriesById.has(entry.id)) {
            bucket.entriesById.set(entry.id, structuredClone(entry));
          }
        }
      }
    }
    if (Array.isArray(rec.sessionObservations)) {
      for (const rawEntry of rec.sessionObservations) {
        if (rawEntry && typeof rawEntry === "object" && typeof (rawEntry as { id?: unknown }).id === "string") {
          const entry = rawEntry as ProjectionLedgerEntry;
          if (!bucket.entriesById.has(entry.id)) {
            bucket.entriesById.set(entry.id, structuredClone(entry));
          }
        }
      }
    }
    if (Array.isArray(rec.tombstones)) {
      for (const t of rec.tombstones) {
        if (t && typeof t === "object" && typeof (t as { targetId?: unknown }).targetId === "string") {
          bucket.supersededIds.add((t as { targetId: string }).targetId);
        }
      }
    }
    if (Array.isArray(rec.sessionSupersededIds)) {
      for (const id of rec.sessionSupersededIds) {
        if (typeof id === "string") bucket.supersededIds.add(id);
      }
    }
  }

  const result = new Map<string, ProjectedSessionNote>();
  for (const [sessionId, bucket] of perSession) {
    if (!bucket.hasProjectedBatch) continue;
    const entries = [...bucket.entriesById.values()].filter((entry) => !bucket.supersededIds.has(entry.id));
    result.set(sessionId, {
      sessionId,
      sessionStem: bucket.sessionStem,
      entries,
      version: bucket.version,
      batchCount: bucket.batchCount,
    });
  }
  return result;
}
