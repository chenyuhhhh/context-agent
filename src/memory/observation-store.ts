import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { UsageSummary } from "../agent-runtime/results.js";
import {
  compareAnchors,
  estimateLedgerTokens,
  formatAnchorsForPrompt,
  inspectWorkspaceFile,
  isValidLedgerId,
  MAX_ANCHORS_PER_ENTRY,
  parseLedgerIdNumber,
  type LedgerAnchor,
  type LedgerEntry,
  type LedgerVersion,
} from "../context-engine/compaction/ledger.js";
import {
  budgetUserTexts,
  DEFAULT_SPAN_MAX_CHARS,
  DEFAULT_USER_INSTRUCTIONS_MAX_CHARS,
  type SerializedSpanTurn,
} from "../context-engine/compaction/span-serializer.js";
import { neutralizeStructuralTags } from "../context-engine/structural-tags.js";
import { isCurrentMemoryEpoch, writeFileAtomic, type MemoryStore } from "./memory-store.js";
import { redactSecrets } from "./redaction.js";

export const DEFAULT_RECENT_OBSERVATIONS_MAX_TOKENS = 800;
export const DEFAULT_RECENT_OBSERVATIONS_MAX_ENTRIES = 20;
export const DEFAULT_RECENT_OBSERVATIONS_RECENT_SESSIONS = 3;
export const DEFAULT_RECENT_OBSERVATIONS_MAX_AGE_DAYS = 14;
export const DEFAULT_MAX_PENDING_SPAN_CHARS = DEFAULT_SPAN_MAX_CHARS;
export const DEFAULT_MAX_PENDING_ATTEMPTS = 3;
/** Maximum retries for unrecognized non-transient provider errors before quarantining (Review 5 Finding 13). */
export const DEFAULT_MAX_UNKNOWN_PENDING_ATTEMPTS = 5;
/** Automatic `observations.jsonl` compaction threshold (256 KiB; Review 5 Finding 12). */
export const DEFAULT_OBSERVATIONS_COMPACT_THRESHOLD_BYTES = 256 * 1024;

/**
 * Cross-session carry policy for "Recent observations":
 * - `"workspace-only"` (default): carries only `durability: "workspace"` entries.
 * - `"recent-sessions"` (experimental, frozen for `xs-carry2`): carries `durability: "session"`
 *   environment observations from recent prior sessions; kept byte-identical for live evaluations.
 * - `"recent-sessions-v2"`: carries `durability: "session"` environment observations from recent
 *   non-empty prior sessions while keeping user/workspace entries prioritized ahead of session
 *   entries, stopping at the budget boundary (non-greedy), and omitting temporary session
 *   overrides of surviving workspace entries.
 */
export type CarryPolicy = "workspace-only" | "recent-sessions" | "recent-sessions-v2";

/**
 * Derive a deterministic extraction idempotency key from stable identifiers ONLY
 * (`sessionId`, `memoryEpoch`, `firstEntryId`, `lastEntryId`), never from serialized or redacted
 * transcript text, so the same entry span produces the same key across resumes, re-slices, or
 * serialization/redaction changes (Design change 2 / Finding 9).
 */
export function computeSpanIdempotencyKey(params: {
  sessionId: string;
  memoryEpoch: number;
  firstEntryId: string | null;
  lastEntryId: string | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "span-v2",
        params.sessionId,
        params.memoryEpoch,
        params.firstEntryId ?? "",
        params.lastEntryId ?? "",
      ]),
    )
    .digest("hex")
    .slice(0, 32);
}

export interface TornTailRepairEvent {
  file: string;
  droppedBytes: number;
  preview: string;
}

export type CommitStep =
  | "before_read"
  | "after_fold"
  | "before_append"
  | "after_append_before_note"
  | "after_note";

export interface CompactObservationsResult {
  compacted: boolean;
  recordsBefore: number;
  recordsAfter: number;
  bytesBefore: number;
  bytesAfter: number;
}

export interface WorkspaceObservationStoreOptions {
  onTornTail?: (event: TornTailRepairEvent) => void;
  /** Optional instrumentation hook invoked at each await boundary inside `commitExtraction` (used by crash-point and forget sweeps). */
  onBeforeCommitStep?: (step: CommitStep) => Promise<void> | void;
  /** File-size threshold in bytes above which `observations.jsonl` automatically compacts under the coordination lock. Default 256 KiB. */
  compactThresholdBytes?: number;
}

export interface WorkspaceObservationBatchRecord {
  type: "batch";
  version: 1;
  memoryEpoch: number;
  idempotencyKey: string;
  sessionId: string;
  sessionStem: string;
  recordedAt: string;
  /** Durable workspace observations (`durability: "workspace"`), eligible for cross-session carry-over. */
  observations: LedgerEntry[];
  /**
   * Session-scoped observations (`durability: "session"`) stored strictly for crash recovery and
   * deterministic session-note projection. Flagged separately and NEVER carried to other sessions.
   */
  sessionObservations?: LedgerEntry[];
  /** Workspace tombstones (`durability: "workspace"` superseding `durability: "workspace"`). */
  tombstones: Array<{ targetId: string; supersededBy?: string }>;
  /** Same-session superseded entry ids (workspace or session) for deterministic replay and note projection. */
  sessionSupersededIds?: string[];
  /** Workspace entry ids hidden ONLY for this session by a `durability: "session"` contradiction (Invariant 10). */
  sessionHiddenWorkspaceIds?: string[];
  /** Session-scoped output descriptions persisted for crash recovery (never carried to other sessions). */
  sessionOutputDescriptions?: Record<string, string>;
  /** Session ledger extraction epoch for crash recovery. */
  sourceEpoch?: number;
  /** Ledger version used for deterministic session-note rendering. */
  ledgerVersion?: LedgerVersion;
  /** When true, `sessions/<stem>.md` is a deterministic projection of this session's store records. */
  projectNote?: boolean;
  /** Stable span boundaries covered by this batch. */
  firstEntryId?: string;
  lastEntryId?: string;
  watermarkEntryId?: string;
  /** 0-based branch index of `watermarkEntryId` so out-of-order pending drains never regress watermarks backwards. */
  watermarkIndex?: number;
}

export interface WorkspaceObservationAnchorRefreshRecord {
  type: "anchor_refresh";
  version: 1;
  memoryEpoch: number;
  sessionId: string;
  pathHashes: Record<string, string>;
  recordedAt: string;
}

export type WorkspaceObservationRecord =
  | WorkspaceObservationBatchRecord
  | WorkspaceObservationAnchorRefreshRecord;

export interface WorkspaceObservationTombstoneRecord {
  targetId: string;
  supersededBy?: string;
  sessionId: string;
  recordedAt: string;
}

export interface StoredWorkspaceObservation {
  entry: LedgerEntry;
  sessionId: string;
  sessionStem: string;
  recordedAt: string;
  /** 1-based session-relative age rank among prior workspace sessions (1 = most recent prior session). */
  sessionsAgo?: number;
}

export interface PendingExtractionRecord {
  version: 1;
  id: string;
  memoryEpoch: number;
  idempotencyKey: string;
  sessionId: string;
  sessionStem: string;
  createdAt: string;
  redactedSpan: string;
  redactedTurns?: SerializedSpanTurn[];
  userTexts?: string[];
  modifiedPaths: string[];
  reason: string;
  /** Authoritative session entry range covered by this pending file. */
  firstEntryId?: string | null;
  lastEntryId?: string | null;
  watermarkEntryId?: string;
  watermarkIndex?: number;
  sessionActiveEntries?: LedgerEntry[];
  sessionNonSupersededEntries?: LedgerEntry[];
  /** Complete session-scoped state needed so pending drain builds the identical commit as the live path (Finding 10). */
  hiddenWorkspaceIds?: string[];
  supersededIds?: string[];
  outputDescriptions?: Record<string, string>;
  extractionEpoch?: number;
  /** Persisted retry counter across session starts for file-attributable rejections (Finding 8). */
  attempts?: number;
  /** Separate bounded retry counter for unrecognized non-transient provider errors (Review 5 Finding 13). */
  unknownAttempts?: number;
  lastError?: string;
  lastAttemptAt?: string;
  quarantinedAt?: string;
}

export interface PendingExtractionEvent {
  action: "written" | "processed" | "failed" | "discarded" | "quarantined";
  pendingId: string;
  sessionId: string;
  reason?: string;
  error?: string;
  entriesAdded?: number;
  attempts?: number;
  quarantinePath?: string;
  usage?: UsageSummary;
}

export interface ObservationAnchorStaleness {
  path: string;
  status: "unchanged" | "changed" | "missing";
}

export interface RecentObservationsStalenessFlag {
  entryId: string;
  path: string;
  status: "changed" | "missing";
}

export interface RecentObservationsRenderResult {
  text: string;
  included: StoredWorkspaceObservation[];
  includedIds: string[];
  cappedOutIds: string[];
  stalenessFlags: RecentObservationsStalenessFlag[];
  tokenEstimate: number;
  newestRecordedAt?: string;
}

export interface CommittedSpanRange {
  firstEntryId?: string;
  lastEntryId?: string;
  watermarkIndex?: number;
}

export interface SessionStoreState {
  observations: LedgerEntry[];
  sessionObservations: LedgerEntry[];
  allNonSupersededEntries: LedgerEntry[];
  supersededIds: string[];
  hiddenWorkspaceIds: string[];
  outputDescriptions: Record<string, string>;
  sourceEpoch: number;
  ledgerVersion: LedgerVersion;
  watermarkEntryId: string | null;
  watermarkEntryIds: Set<string>;
  committedSpanRanges: CommittedSpanRange[];
}

interface SessionFoldBucket {
  entriesById: Map<string, LedgerEntry>;
  supersededIds: Set<string>;
  hiddenWorkspaceIds: Set<string>;
  outputDescriptions: Record<string, string>;
  sourceEpoch: number;
  ledgerVersion: LedgerVersion;
  hasProjectedBatch: boolean;
  batchCount: number;
}

interface FoldedStoreState {
  observations: Array<{ obs: StoredWorkspaceObservation; order: number }>;
  sessionObservations: Array<{ obs: StoredWorkspaceObservation; order: number }>;
  sessionLastSeen: Map<string, { recordedAt: string; order: number }>;
  existingIds: Set<string>;
  /** All workspace-durability observation IDs seen in the current epoch (surviving, consolidated, OR tombstoned; Review 5 Finding 14). */
  allWorkspaceIds: Set<string>;
  tombstoned: Set<string>;
  idempotencyKeys: Set<string>;
  bySessionPath: Map<string, Map<string, LedgerAnchor[]>>;
  watermarksBySession: Map<string, { entryId: string; index?: number }>;
  allWatermarksBySession: Map<string, Set<string>>;
  spanRangesBySession: Map<string, CommittedSpanRange[]>;
  sessionBuckets: Map<string, SessionFoldBucket>;
}

const activeDrainLocks = new Set<string>();

/**
 * Repair any torn trailing line (missing trailing `\n`) by truncating back to the last `\n` and
 * logging the dropped fragment, then append `${line}\n` and fsync. Must be called inside the
 * workspace coordination lock (Design decision 3 / Finding 6).
 */
async function appendJsonlLineDurable(
  filePath: string,
  line: string,
  onTornTail?: (event: TornTailRepairEvent) => void,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  let handle;
  try {
    handle = await open(filePath, "r+", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      handle = await open(filePath, "w+", 0o600);
    } else {
      throw error;
    }
  }

  try {
    const info = await handle.stat();
    let writeOffset = info.size;
    let needsLeadingNewline = false;

    if (info.size > 0) {
      const lastByte = Buffer.alloc(1);
      await handle.read(lastByte, 0, 1, info.size - 1);
      if (lastByte[0] !== 0x0a) {
        // Trailing record lacks `\n`: scan backward to find the last complete line boundary.
        const chunkSize = 65_536;
        let lastNewlinePos = -1;
        let scanEnd = info.size;
        while (scanEnd > 0 && lastNewlinePos < 0) {
          const scanStart = Math.max(0, scanEnd - chunkSize);
          const len = scanEnd - scanStart;
          const chunk = Buffer.alloc(len);
          await handle.read(chunk, 0, len, scanStart);
          const idx = chunk.lastIndexOf(0x0a);
          if (idx >= 0) {
            lastNewlinePos = scanStart + idx;
            break;
          }
          scanEnd = scanStart;
        }

        const truncateTo = lastNewlinePos >= 0 ? lastNewlinePos + 1 : 0;
        const droppedBytes = info.size - truncateTo;
        // Preserve a complete, valid final JSONL record that merely lacks a trailing `\n`
        // (Decision 5 / Review 4 Finding 9) by inserting `\n` before appending the new line.
        let validFinalRecord = false;
        if (droppedBytes > 0 && droppedBytes <= 16 * 1024 * 1024) {
          const tailBuf = Buffer.alloc(droppedBytes);
          await handle.read(tailBuf, 0, droppedBytes, truncateTo);
          const trimmedTail = tailBuf.toString("utf8").trim();
          if (trimmedTail.length > 0) {
            try {
              const parsed: unknown = JSON.parse(trimmedTail);
              validFinalRecord = isObservationRecord(parsed);
            } catch {
              validFinalRecord = false;
            }
          }
        }

        if (validFinalRecord) {
          needsLeadingNewline = true;
        } else {
          const previewLen = Math.min(droppedBytes, 240);
          const previewBuf = Buffer.alloc(previewLen);
          if (previewLen > 0) {
            await handle.read(previewBuf, 0, previewLen, truncateTo);
          }
          const safePreview = redactSecrets(previewBuf.toString("utf8")).content;

          await handle.truncate(truncateTo);
          await handle.sync();
          writeOffset = truncateTo;

          onTornTail?.({ file: filePath, droppedBytes, preview: safePreview });
        }
      }
    }

    const payload = Buffer.from(`${needsLeadingNewline ? "\n" : ""}${line}\n`, "utf8");
    let written = 0;
    while (written < payload.length) {
      const res = await handle.write(payload, written, payload.length - written, writeOffset + written);
      if (res.bytesWritten <= 0) {
        throw new Error(`Short write while appending to ${filePath}`);
      }
      written += res.bytesWritten;
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Evaluate each `path` anchor of an observation against the current workspace on disk. */
export function evaluateObservationStaleness(
  entry: LedgerEntry,
  workspaceRoot: string,
): ObservationAnchorStaleness[] {
  const pathAnchors = entry.anchors
    .filter((anchor) => anchor.type === "path")
    .sort((left, right) => left.value.localeCompare(right.value));

  const results: ObservationAnchorStaleness[] = [];
  for (const anchor of pathAnchors) {
    const raw = anchor.value.trim();
    if (!raw || path.isAbsolute(raw) || raw.startsWith("/") || /^[A-Za-z]:\//.test(raw) || raw.startsWith("..")) {
      continue;
    }
    const inspected = inspectWorkspaceFile(raw, workspaceRoot);
    if (inspected.status === "missing") {
      results.push({ path: raw, status: "missing" });
    } else if (inspected.status === "hashed" && anchor.contentSha256 && inspected.sha256 !== anchor.contentSha256) {
      results.push({ path: raw, status: "changed" });
    } else {
      results.push({ path: raw, status: "unchanged" });
    }
  }
  return results;
}

function formatSessionAgeLabel(sessionsAgo: number): string {
  return sessionsAgo === 1 ? "1 session ago" : `${sessionsAgo} sessions ago`;
}

function deriveSessionRankMap(observations: readonly StoredWorkspaceObservation[]): Map<string, number> {
  const bySession = new Map<string, { recordedAt: string; firstIdx: number }>();
  for (let idx = 0; idx < observations.length; idx += 1) {
    const item = observations[idx]!;
    const prev = bySession.get(item.sessionId);
    if (!prev || compareRecordedAtDesc(item.recordedAt, prev.recordedAt) < 0) {
      bySession.set(item.sessionId, { recordedAt: item.recordedAt, firstIdx: prev?.firstIdx ?? idx });
    }
  }
  const ordered = [...bySession.entries()].sort(
    ([, left], [, right]) => compareRecordedAtDesc(left.recordedAt, right.recordedAt) || left.firstIdx - right.firstIdx,
  );
  const rank = new Map<string, number>();
  ordered.forEach(([sessionId], index) => {
    rank.set(sessionId, index + 1);
  });
  return rank;
}

function escapeObservationTextForRender(raw: string, escapeLeadingSpace: boolean): string {
  const collapsed = neutralizeStructuralTags(raw.replace(/\s+/g, " ").trim());
  const lead = escapeLeadingSpace ? "\\s*" : "";
  const framingRe = new RegExp(
    `[\\[\\uFF3B](${lead}(?:the\\s+user\\s+said|recorded\\s+observation|file\\s+changed\\s+since\\s+recorded|file\\s+no\\s+longer\\s+exists)\\b[^\\]\\uFF3D]*)([\\]\\uFF3D])?`,
    "gi",
  );
  const tagRe = new RegExp(`[\\[\\uFF3B](${lead}(?:user|env|session-only)${escapeLeadingSpace ? "\\s*" : ""})[\\]\\uFF3D]`, "gi");
  const idRe = new RegExp(`[\\[\\uFF3B](${lead}L[A-Za-z0-9_-]+${escapeLeadingSpace ? "\\s*" : ""})[\\]\\uFF3D]`, "g");
  return collapsed
    .replace(framingRe, (_match, inner: string, close?: string) => `&#91;${inner}${close ? "&#93;" : ""}`)
    .replace(tagRe, (_match, inner: string) => `&#91;${inner}&#93;`)
    .replace(idRe, (_match, inner: string) => `&#91;${inner}&#93;`);
}

function formatRecentObservationLine(
  item: StoredWorkspaceObservation,
  checks: readonly ObservationAnchorStaleness[],
  options: { carryPolicy: CarryPolicy; sessionsAgo: number },
): string {
  const date = (item.entry.createdAt || item.recordedAt).slice(0, 10) || "unknown-date";
  let label: string;
  if (options.carryPolicy !== "workspace-only") {
    const ageLabel = formatSessionAgeLabel(options.sessionsAgo);
    if (item.entry.source === "user") {
      label = `the user said this in an earlier session, ${ageLabel}, ${date}`;
    } else if (item.entry.durability === "session") {
      label = `recorded observation, ${ageLabel}, ${date}; observed during an earlier session, may have changed`;
    } else {
      label = `recorded observation, ${ageLabel}, ${date}`;
    }
  } else {
    label =
      item.entry.source === "user"
        ? `the user said this in an earlier session, ${date}`
        : `recorded observation, ${date}`;
  }
  const hardenedEscaping = options.carryPolicy !== "recent-sessions";
  const safeClaim = escapeObservationTextForRender(redactSecrets(item.entry.claim).content, hardenedEscaping);
  const safeAnchors = item.entry.anchors.map((anchor) => {
    const redacted = redactSecrets(anchor.value).content;
    return {
      ...anchor,
      value: hardenedEscaping ? escapeObservationTextForRender(redacted, true) : redacted,
    };
  });
  const flags = checks
    .filter((c) => c.status !== "unchanged")
    .map((c) => {
      const safePath = hardenedEscaping
        ? escapeObservationTextForRender(redactSecrets(c.path).content, true)
        : neutralizeStructuralTags(redactSecrets(c.path).content);
      return c.status === "changed"
        ? `file changed since recorded — re-check: ${safePath}`
        : `file no longer exists: ${safePath}`;
    });
  const staleness = flags.length > 0 ? ` [${flags.join("; ")}]` : "";
  return `- [${item.entry.id}] [${label}] (${item.entry.kind}) ${safeClaim}${formatAnchorsForPrompt(safeAnchors)}${staleness}`;
}

const KIND_PRIORITY: Record<string, number> = {
  constraint: 1,
  warning: 2,
  decision: 3,
  env: 4,
  failed_attempt: 5,
};

function compareRecordedAtDesc(left: string, right: string): number {
  const diff = Date.parse(right) - Date.parse(left);
  return Number.isFinite(diff) && diff !== 0 ? diff : right.localeCompare(left);
}

function orderRecentObservations(
  observations: readonly StoredWorkspaceObservation[],
  carryPolicy: CarryPolicy,
  fallbackSessionRanks: ReadonlyMap<string, number>,
): StoredWorkspaceObservation[] {
  return observations
    .map((item, idx) => ({ item, idx }))
    .sort((left, right) => {
      if (carryPolicy === "recent-sessions") {
        // Frozen experimental ordering for `xs-carry2`: session recency first, then user/kind priority.
        const lAge = left.item.sessionsAgo ?? fallbackSessionRanks.get(left.item.sessionId) ?? Number.MAX_SAFE_INTEGER;
        const rAge = right.item.sessionsAgo ?? fallbackSessionRanks.get(right.item.sessionId) ?? Number.MAX_SAFE_INTEGER;
        if (lAge !== rAge) return lAge - rAge;
        const lp = left.item.entry.source === "user" ? 0 : (KIND_PRIORITY[left.item.entry.kind] ?? 6);
        const rp = right.item.entry.source === "user" ? 0 : (KIND_PRIORITY[right.item.entry.kind] ?? 6);
        return lp - rp || compareRecordedAtDesc(left.item.recordedAt, right.item.recordedAt) || left.idx - right.idx;
      }
      if (carryPolicy === "recent-sessions-v2") {
        // Tier 0: user-origin workspace entries; Tier 1: environment workspace entries; Tier 2: session-scoped entries.
        const lTier = left.item.entry.source === "user" ? 0 : left.item.entry.durability === "workspace" ? 1 : 2;
        const rTier = right.item.entry.source === "user" ? 0 : right.item.entry.durability === "workspace" ? 1 : 2;
        if (lTier !== rTier) return lTier - rTier;
        if (lTier === 2) {
          const lAge = left.item.sessionsAgo ?? fallbackSessionRanks.get(left.item.sessionId) ?? Number.MAX_SAFE_INTEGER;
          const rAge = right.item.sessionsAgo ?? fallbackSessionRanks.get(right.item.sessionId) ?? Number.MAX_SAFE_INTEGER;
          if (lAge !== rAge) return lAge - rAge;
        }
        const lp = KIND_PRIORITY[left.item.entry.kind] ?? 6;
        const rp = KIND_PRIORITY[right.item.entry.kind] ?? 6;
        return lp - rp || compareRecordedAtDesc(left.item.recordedAt, right.item.recordedAt) || left.idx - right.idx;
      }
      const lp = left.item.entry.source === "user" ? 0 : (KIND_PRIORITY[left.item.entry.kind] ?? 6);
      const rp = right.item.entry.source === "user" ? 0 : (KIND_PRIORITY[right.item.entry.kind] ?? 6);
      return lp - rp || compareRecordedAtDesc(left.item.recordedAt, right.item.recordedAt) || left.idx - right.idx;
    })
    .map(({ item }) => item);
}

function formatOmittedNotice(omittedCount: number): string {
  return `(... ${omittedCount} ${omittedCount === 1 ? "observation" : "observations"} omitted due to cap; use \`search_memory\` to find them.)`;
}

/** Deterministically render active unconsolidated observations under token & count caps. */
export function renderRecentObservations(
  observations: readonly StoredWorkspaceObservation[],
  options: { workspaceRoot?: string; maxTokens?: number; maxEntries?: number; carryPolicy?: CarryPolicy } = {},
): RecentObservationsRenderResult {
  const maxTokens = options.maxTokens ?? DEFAULT_RECENT_OBSERVATIONS_MAX_TOKENS;
  const maxEntries = options.maxEntries ?? DEFAULT_RECENT_OBSERVATIONS_MAX_ENTRIES;
  const carryPolicy: CarryPolicy = options.carryPolicy ?? "workspace-only";
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
    throw new Error(`maxTokens must be a positive integer, got ${maxTokens}`);
  }
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
    throw new Error(`maxEntries must be a positive integer, got ${maxEntries}`);
  }
  // Defense-in-depth: user-origin instructions scoped to a single session never render into another session.
  const eligible =
    carryPolicy !== "workspace-only"
      ? observations.filter((item) => !(item.entry.source === "user" && item.entry.durability !== "workspace"))
      : observations;
  if (eligible.length === 0) {
    return { text: "", included: [], includedIds: [], cappedOutIds: [], stalenessFlags: [], tokenEstimate: 0 };
  }

  const fallbackSessionRanks = deriveSessionRankMap(eligible);
  const included: StoredWorkspaceObservation[] = [];
  const includedIds: string[] = [];
  const cappedOutIds: string[] = [];
  const lines: string[] = [];
  const stalenessFlags: RecentObservationsStalenessFlag[] = [];
  const ordered = orderRecentObservations(eligible, carryPolicy, fallbackSessionRanks);
  // Stop at the first budget cutoff for `workspace-only` and `recent-sessions-v2` so lower-priority
  // items never jump ahead of a higher-priority item and capped-out entries never trigger disk hashing
  // (Decision 1 / Review 4 Findings 3 & 13). Keep `recent-sessions` greedy for byte-identical `xs-carry2`.
  const stopAtBudgetCutoff = carryPolicy !== "recent-sessions";

  for (let i = 0; i < ordered.length; i += 1) {
    const item = ordered[i]!;
    if (included.length >= maxEntries) {
      if (stopAtBudgetCutoff) {
        for (let j = i; j < ordered.length; j += 1) cappedOutIds.push(ordered[j]!.entry.id);
        break;
      }
      cappedOutIds.push(item.entry.id);
      continue;
    }
    const checks = options.workspaceRoot ? evaluateObservationStaleness(item.entry, options.workspaceRoot) : [];
    const sessionsAgo = item.sessionsAgo ?? fallbackSessionRanks.get(item.sessionId) ?? 1;
    const line = formatRecentObservationLine(item, checks, { carryPolicy, sessionsAgo });
    const candidate = lines.length === 0 ? line : `${lines.join("\n")}\n${line}`;
    if (estimateLedgerTokens(candidate) > maxTokens) {
      // Finding 10: if nothing has been included yet and THIS single entry exceeds the entire
      // `maxTokens` budget on its own, skip it instead of blanking all subsequent valid entries.
      // Once valid higher-priority entries are already included, preserve strict non-greedy cutoff
      // so lower-priority items cannot jump ahead of a higher-priority entry.
      if (lines.length === 0 && estimateLedgerTokens(line) > maxTokens) {
        cappedOutIds.push(item.entry.id);
        continue;
      }
      if (stopAtBudgetCutoff) {
        for (let j = i; j < ordered.length; j += 1) cappedOutIds.push(ordered[j]!.entry.id);
        break;
      }
      cappedOutIds.push(item.entry.id);
      continue;
    }
    lines.push(line);
    included.push(item);
    includedIds.push(item.entry.id);
    for (const check of checks) {
      if (check.status !== "unchanged") {
        stalenessFlags.push({ entryId: item.entry.id, path: check.path, status: check.status });
      }
    }
  }

  let text: string;
  if (cappedOutIds.length > 0) {
    let notice = formatOmittedNotice(cappedOutIds.length);
    while (lines.length > 0 && estimateLedgerTokens(`${lines.join("\n")}\n${notice}`) > maxTokens) {
      lines.pop();
      const removed = included.pop();
      includedIds.pop();
      if (removed) {
        cappedOutIds.unshift(removed.entry.id);
        for (let i = stalenessFlags.length - 1; i >= 0; i -= 1) {
          if (stalenessFlags[i]!.entryId === removed.entry.id) stalenessFlags.splice(i, 1);
        }
      }
      notice = formatOmittedNotice(cappedOutIds.length);
    }
    text = lines.length > 0 ? `${lines.join("\n")}\n${notice}` : notice;
  } else {
    text = lines.join("\n");
  }

  let newestRecordedAt: string | undefined;
  for (const item of included) {
    if (!newestRecordedAt || compareRecordedAtDesc(item.recordedAt, newestRecordedAt) < 0) {
      newestRecordedAt = item.recordedAt;
    }
  }

  return {
    text,
    included,
    includedIds,
    cappedOutIds,
    stalenessFlags,
    tokenEstimate: estimateLedgerTokens(text),
    newestRecordedAt,
  };
}

/** Select the exact bounded subset of carried observations visible to the model in the envelope. */
export function selectVisibleWorkspaceObservations(
  observations: readonly StoredWorkspaceObservation[],
  options: { workspaceRoot?: string; maxTokens?: number; maxEntries?: number; carryPolicy?: CarryPolicy } = {},
): StoredWorkspaceObservation[] {
  return renderRecentObservations(observations, options).included;
}

function sanitizeEntryForStore(entry: LedgerEntry, requiredDurability: "workspace" | "session"): LedgerEntry | undefined {
  if (entry.durability !== requiredDurability || !isValidLedgerId(entry.id)) return undefined;
  if (entry.claim.includes("\0") || redactSecrets(entry.claim).matched.length > 0) return undefined;
  const claim = neutralizeStructuralTags(entry.claim.replace(/\s+/g, " ").trim());
  if (!claim || redactSecrets(claim).matched.length > 0) return undefined;
  const dedupedAnchors = new Map<string, LedgerAnchor>();
  for (const anchor of entry.anchors) {
    if (anchor.value.includes("\0") || redactSecrets(anchor.value).matched.length > 0) continue;
    const value = neutralizeStructuralTags(anchor.value.replace(/\s+/g, " ").trim());
    if (!value || redactSecrets(value).matched.length > 0) continue;
    dedupedAnchors.set(`${anchor.type}\0${value}`, { ...anchor, value });
  }
  const anchors = [...dedupedAnchors.values()].sort(compareAnchors).slice(0, MAX_ANCHORS_PER_ENTRY);
  return { ...structuredClone(entry), claim, anchors };
}

function isObservationRecord(value: unknown): value is WorkspaceObservationRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (rec.version !== 1 || typeof rec.memoryEpoch !== "number" || !Number.isInteger(rec.memoryEpoch)) {
    return false;
  }
  if (rec.type === "batch") {
    return (
      typeof rec.idempotencyKey === "string" &&
      rec.idempotencyKey.length > 0 &&
      typeof rec.sessionId === "string" &&
      typeof rec.sessionStem === "string" &&
      typeof rec.recordedAt === "string" &&
      Array.isArray(rec.observations) &&
      Array.isArray(rec.tombstones)
    );
  }
  if (rec.type === "anchor_refresh") {
    return (
      typeof rec.sessionId === "string" &&
      typeof rec.recordedAt === "string" &&
      Boolean(rec.pathHashes) &&
      typeof rec.pathHashes === "object" &&
      !Array.isArray(rec.pathHashes)
    );
  }
  return false;
}

function parsePendingRecord(raw: string): PendingExtractionRecord | undefined {
  try {
    const p = JSON.parse(raw) as Partial<PendingExtractionRecord>;
    if (
      p.version !== 1 ||
      typeof p.id !== "string" ||
      typeof p.memoryEpoch !== "number" ||
      !Number.isInteger(p.memoryEpoch) ||
      typeof p.idempotencyKey !== "string" ||
      !p.idempotencyKey ||
      typeof p.sessionId !== "string" ||
      typeof p.sessionStem !== "string" ||
      typeof p.createdAt !== "string" ||
      typeof p.redactedSpan !== "string" ||
      !Array.isArray(p.modifiedPaths) ||
      typeof p.reason !== "string"
    ) {
      return undefined;
    }
    return p as PendingExtractionRecord;
  } catch {
    return undefined;
  }
}

function parseJsonl(raw: string): WorkspaceObservationRecord[] {
  const records: WorkspaceObservationRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isObservationRecord(parsed)) records.push(parsed);
    } catch {
      // Ignore a partial/malformed trailing line after an interrupted write.
    }
  }
  return records;
}

function getOrCreateSessionBucket(state: FoldedStoreState, sessionId: string): SessionFoldBucket {
  let bucket = state.sessionBuckets.get(sessionId);
  if (!bucket) {
    bucket = {
      entriesById: new Map<string, LedgerEntry>(),
      supersededIds: new Set<string>(),
      hiddenWorkspaceIds: new Set<string>(),
      outputDescriptions: {},
      sourceEpoch: 0,
      ledgerVersion: 2,
      hasProjectedBatch: false,
      batchCount: 0,
    };
    state.sessionBuckets.set(sessionId, bucket);
  }
  return bucket;
}

function foldRecords(records: readonly WorkspaceObservationRecord[], currentEpoch: number): FoldedStoreState {
  const state: FoldedStoreState = {
    observations: [],
    sessionObservations: [],
    sessionLastSeen: new Map<string, { recordedAt: string; order: number }>(),
    existingIds: new Set<string>(),
    allWorkspaceIds: new Set<string>(),
    tombstoned: new Set<string>(),
    idempotencyKeys: new Set<string>(),
    bySessionPath: new Map<string, Map<string, LedgerAnchor[]>>(),
    watermarksBySession: new Map<string, { entryId: string; index?: number }>(),
    allWatermarksBySession: new Map<string, Set<string>>(),
    spanRangesBySession: new Map<string, CommittedSpanRange[]>(),
    sessionBuckets: new Map<string, SessionFoldBucket>(),
  };

  let nextOrder = 0;
  let batchOrder = 0;
  const indexPathAnchors = (sessionId: string, entry: LedgerEntry): void => {
    let pathMap = state.bySessionPath.get(sessionId);
    for (const anchor of entry.anchors) {
      if (anchor.type !== "path") continue;
      if (!pathMap) {
        pathMap = new Map<string, LedgerAnchor[]>();
        state.bySessionPath.set(sessionId, pathMap);
      }
      const list = pathMap.get(anchor.value) ?? [];
      list.push(anchor);
      pathMap.set(anchor.value, list);
    }
  };

  for (const rec of records) {
    if (!isCurrentMemoryEpoch(rec.memoryEpoch, currentEpoch)) continue;

    if (rec.type === "batch") {
      const currentBatchOrder = batchOrder++;
      const prevSeen = state.sessionLastSeen.get(rec.sessionId);
      if (
        !prevSeen ||
        compareRecordedAtDesc(rec.recordedAt, prevSeen.recordedAt) < 0 ||
        (compareRecordedAtDesc(rec.recordedAt, prevSeen.recordedAt) === 0 && currentBatchOrder > prevSeen.order)
      ) {
        state.sessionLastSeen.set(rec.sessionId, { recordedAt: rec.recordedAt, order: currentBatchOrder });
      }

      state.idempotencyKeys.add(rec.idempotencyKey);
      const bucket = getOrCreateSessionBucket(state, rec.sessionId);
      bucket.batchCount += 1;
      if (rec.projectNote) bucket.hasProjectedBatch = true;
      if (rec.ledgerVersion === 1 || rec.ledgerVersion === 2) bucket.ledgerVersion = rec.ledgerVersion;
      if (typeof rec.sourceEpoch === "number" && Number.isInteger(rec.sourceEpoch)) {
        bucket.sourceEpoch = Math.max(bucket.sourceEpoch, rec.sourceEpoch);
      }

      for (const entry of rec.observations) {
        const cloned = structuredClone(entry);
        const obs: StoredWorkspaceObservation = {
          entry: cloned,
          sessionId: rec.sessionId,
          sessionStem: rec.sessionStem,
          recordedAt: rec.recordedAt,
        };
        state.existingIds.add(cloned.id);
        state.allWorkspaceIds.add(cloned.id);
        state.observations.push({ obs, order: nextOrder++ });
        if (!bucket.entriesById.has(cloned.id)) {
          bucket.entriesById.set(cloned.id, cloned);
        }
        indexPathAnchors(rec.sessionId, cloned);
      }

      // Session-scoped entries are folded into `sessionBuckets` (crash recovery & note projection)
      // and `state.sessionObservations` (for the `recent-sessions` carry policy only; never returned
      // by default `workspace-only` reads and never handed to consolidation).
      if (Array.isArray(rec.sessionObservations)) {
        for (const entry of rec.sessionObservations) {
          const cloned = structuredClone(entry);
          const obs: StoredWorkspaceObservation = {
            entry: cloned,
            sessionId: rec.sessionId,
            sessionStem: rec.sessionStem,
            recordedAt: rec.recordedAt,
          };
          state.existingIds.add(cloned.id);
          state.sessionObservations.push({ obs, order: nextOrder++ });
          if (!bucket.entriesById.has(cloned.id)) {
            bucket.entriesById.set(cloned.id, cloned);
          }
          indexPathAnchors(rec.sessionId, cloned);
        }
      }

      for (const tombstone of rec.tombstones) {
        if (typeof tombstone?.targetId === "string") {
          state.tombstoned.add(tombstone.targetId);
          bucket.supersededIds.add(tombstone.targetId);
        }
      }
      if (Array.isArray(rec.sessionSupersededIds)) {
        for (const id of rec.sessionSupersededIds) {
          if (typeof id === "string") bucket.supersededIds.add(id);
        }
      }
      if (Array.isArray(rec.sessionHiddenWorkspaceIds)) {
        for (const id of rec.sessionHiddenWorkspaceIds) {
          if (typeof id === "string") bucket.hiddenWorkspaceIds.add(id);
        }
      }
      if (rec.sessionOutputDescriptions && typeof rec.sessionOutputDescriptions === "object") {
        for (const [id, desc] of Object.entries(rec.sessionOutputDescriptions)) {
          if (typeof desc === "string" && !(id in bucket.outputDescriptions)) {
            bucket.outputDescriptions[id] = desc;
          }
        }
      }

      const wm = typeof rec.watermarkEntryId === "string" && rec.watermarkEntryId.length > 0 ? rec.watermarkEntryId : undefined;
      const wmIdx = typeof rec.watermarkIndex === "number" && Number.isInteger(rec.watermarkIndex) ? rec.watermarkIndex : undefined;
      if (wm) {
        let allWms = state.allWatermarksBySession.get(rec.sessionId);
        if (!allWms) {
          allWms = new Set<string>();
          state.allWatermarksBySession.set(rec.sessionId, allWms);
        }
        allWms.add(wm);

        // Watermark monotonicity: never regress `watermarksBySession` backwards when an earlier-index
        // pending batch commits after a newer-index batch (Finding 9).
        const existing = state.watermarksBySession.get(rec.sessionId);
        if (!existing) {
          state.watermarksBySession.set(rec.sessionId, { entryId: wm, ...(wmIdx !== undefined ? { index: wmIdx } : {}) });
        } else if (wmIdx !== undefined && existing.index !== undefined) {
          if (wmIdx >= existing.index) {
            state.watermarksBySession.set(rec.sessionId, { entryId: wm, index: wmIdx });
          }
        } else if (wmIdx !== undefined && existing.index === undefined) {
          state.watermarksBySession.set(rec.sessionId, { entryId: wm, index: wmIdx });
        } else if (wmIdx === undefined && existing.index === undefined) {
          state.watermarksBySession.set(rec.sessionId, { entryId: wm });
        }
      }

      if (rec.firstEntryId || rec.lastEntryId || wm) {
        const ranges = state.spanRangesBySession.get(rec.sessionId) ?? [];
        ranges.push({
          ...(rec.firstEntryId ? { firstEntryId: rec.firstEntryId } : {}),
          ...(rec.lastEntryId ? { lastEntryId: rec.lastEntryId } : wm ? { lastEntryId: wm } : {}),
          ...(wmIdx !== undefined ? { watermarkIndex: wmIdx } : {}),
        });
        state.spanRangesBySession.set(rec.sessionId, ranges);
      }
    } else if (rec.type === "anchor_refresh") {
      const pathMap = state.bySessionPath.get(rec.sessionId);
      if (!pathMap) continue;
      for (const [relPath, hash] of Object.entries(rec.pathHashes)) {
        if (typeof hash !== "string") continue;
        for (const anchor of pathMap.get(relPath) ?? []) anchor.contentSha256 = hash;
      }
    }
  }
  return state;
}

function nonSupersededSessionEntries(bucket: SessionFoldBucket | undefined): LedgerEntry[] {
  if (!bucket) return [];
  const entries: LedgerEntry[] = [];
  for (const entry of bucket.entriesById.values()) {
    if (!bucket.supersededIds.has(entry.id)) {
      entries.push(structuredClone(entry));
    }
  }
  return entries;
}

/**
 * Per-workspace append-only JSONL observation store and pending tail-extraction queue.
 *
 * Every persisted record carries `memoryEpoch`; every read folds directly from disk filtering by
 * `isCurrentMemoryEpoch`; `commitExtraction` uses the durable JSONL append (+ torn-tail repair +
 * fsync) as the commit point inside `MemoryStore`'s workspace coordination lock, followed by
 * deterministic session-note projection.
 */
export class WorkspaceObservationStore {
  readonly #onTornTail?: (event: TornTailRepairEvent) => void;
  readonly #onBeforeCommitStep?: (step: CommitStep) => Promise<void> | void;
  readonly #compactThresholdBytes: number;
  #lastCompactedSizeBytes = 0;

  constructor(readonly memoryStore: MemoryStore, options: WorkspaceObservationStoreOptions = {}) {
    this.#onTornTail = options.onTornTail;
    this.#onBeforeCommitStep = options.onBeforeCommitStep;
    const threshold = options.compactThresholdBytes ?? DEFAULT_OBSERVATIONS_COMPACT_THRESHOLD_BYTES;
    if (!Number.isInteger(threshold) || threshold <= 0) {
      throw new Error(`compactThresholdBytes must be a positive integer, got ${threshold}`);
    }
    this.#compactThresholdBytes = threshold;
  }

  get observationsFile(): string { return this.memoryStore.observationsFile; }
  get pendingDir(): string { return this.memoryStore.pendingDir; }
  get pendingQuarantineDir(): string { return this.memoryStore.pendingQuarantineDir; }

  async #readRawRecords(): Promise<WorkspaceObservationRecord[]> {
    try {
      return parseJsonl(await readFile(this.observationsFile, "utf8"));
    } catch {
      return [];
    }
  }

  async #readFolded(currentEpoch?: number): Promise<FoldedStoreState> {
    const epoch = currentEpoch ?? (await this.memoryStore.readEpoch("workspace"));
    return foldRecords(await this.#readRawRecords(), epoch);
  }

  async readAllRecords(currentEpoch?: number): Promise<WorkspaceObservationRecord[]> {
    const epoch = currentEpoch ?? (await this.memoryStore.readEpoch("workspace"));
    return (await this.#readRawRecords()).filter((rec) => isCurrentMemoryEpoch(rec.memoryEpoch, epoch));
  }

  async hasIdempotencyKey(idempotencyKey: string, currentEpoch?: number): Promise<boolean> {
    return (await this.#readFolded(currentEpoch)).idempotencyKeys.has(idempotencyKey);
  }

  /**
   * Single atomic, idempotent extraction commit (Design decision 3 / Invariant 2).
   *
   * Order inside the workspace coordination lock:
   * 1. Verify epoch and fold current store; check idempotency key (reconciling note on duplicate).
   * 2. Repair any torn trailing JSONL fragment, append the batch line, and fsync (commit point).
   * 3. Deterministically project `sessions/<stem>.md` from the folded store state.
   */
  async commitExtraction(options: {
    sessionId: string;
    memoryEpoch: number;
    idempotencyKey: string;
    added: readonly LedgerEntry[];
    tombstones?: ReadonlyArray<{ targetId: string; supersededBy?: string }>;
    supersededIds?: readonly string[];
    hiddenWorkspaceIds?: readonly string[];
    outputDescriptions?: Readonly<Record<string, string>>;
    sourceEpoch?: number;
    ledgerVersion?: LedgerVersion;
    firstEntryId?: string | null;
    lastEntryId?: string | null;
    watermarkEntryId?: string;
    watermarkIndex?: number;
    /** When true (or when `sessionNote` is supplied), deterministically project `sessions/<stem>.md` from the store. */
    projectNote?: boolean;
    /** Legacy compatibility option; triggers deterministic note projection from the store. */
    sessionNote?: { fullContent: string; deltaContent: string; supersededIds?: readonly string[] };
    onBeforeStep?: (step: CommitStep) => Promise<void> | void;
    now?: Date;
  }): Promise<{
    duplicate: boolean;
    writtenObservations: StoredWorkspaceObservation[];
    writtenTombstones: WorkspaceObservationTombstoneRecord[];
  }> {
    const nowIso = (options.now ?? new Date()).toISOString();
    const sessionStem = this.memoryStore.sessionStem(options.sessionId);
    const sanitizedWorkspace = options.added
      .map((entry) => sanitizeEntryForStore(entry, "workspace"))
      .filter((entry): entry is LedgerEntry => entry !== undefined);
    const sanitizedSession = options.added
      .map((entry) => sanitizeEntryForStore(entry, "session"))
      .filter((entry): entry is LedgerEntry => entry !== undefined);
    const watermarkEntryId =
      typeof options.watermarkEntryId === "string" && options.watermarkEntryId.length > 0
        ? options.watermarkEntryId
        : undefined;
    const projectNote =
      options.projectNote === true ||
      Boolean(options.sessionNote && (options.sessionNote.fullContent.trim() || options.sessionNote.deltaContent.trim()));
    const ledgerVersion: LedgerVersion = options.ledgerVersion ?? 2;
    const stepHook = async (step: CommitStep): Promise<void> => {
      await this.#onBeforeCommitStep?.(step);
      await options.onBeforeStep?.(step);
    };

    return this.memoryStore.runWithWorkspaceCoordination(async ({ epoch, writeDeterministicSessionNote, readConsolidatedObservationIds }) => {
      await stepHook("before_read");
      const rawRecords = await this.#readRawRecords();
      const state = foldRecords(rawRecords, epoch);
      await stepHook("after_fold");

      if (state.idempotencyKeys.has(options.idempotencyKey)) {
        // Even on duplicate retry (e.g. crash between store append and note write), ensure the
        // session note projection catches up to the store deterministically (including all-superseded).
        if (projectNote) {
          const bucket = state.sessionBuckets.get(options.sessionId);
          const entries = nonSupersededSessionEntries(bucket);
          await writeDeterministicSessionNote(
            options.sessionId,
            entries,
            bucket?.ledgerVersion ?? ledgerVersion,
            bucket?.batchCount,
          );
        }
        return { duplicate: true, writtenObservations: [], writtenTombstones: [] };
      }

      const existingIds = new Set(state.existingIds);
      const tombstonedIds = new Set(state.tombstoned);
      const batchObservations: LedgerEntry[] = [];
      const batchSessionObservations: LedgerEntry[] = [];
      const writtenObservations: StoredWorkspaceObservation[] = [];
      const batchTombstones: Array<{ targetId: string; supersededBy?: string }> = [];
      const writtenTombstones: WorkspaceObservationTombstoneRecord[] = [];

      for (const entry of sanitizedWorkspace) {
        if (existingIds.has(entry.id)) continue;
        existingIds.add(entry.id);
        batchObservations.push(entry);
        writtenObservations.push({
          entry: structuredClone(entry),
          sessionId: options.sessionId,
          sessionStem,
          recordedAt: nowIso,
        });
      }

      for (const entry of sanitizedSession) {
        if (existingIds.has(entry.id)) continue;
        existingIds.add(entry.id);
        batchSessionObservations.push(entry);
      }

      for (const tombstone of options.tombstones ?? []) {
        if (!existingIds.has(tombstone.targetId) || tombstonedIds.has(tombstone.targetId)) continue;
        tombstonedIds.add(tombstone.targetId);
        const item = {
          targetId: tombstone.targetId,
          ...(tombstone.supersededBy ? { supersededBy: tombstone.supersededBy } : {}),
        };
        batchTombstones.push(item);
        writtenTombstones.push({ ...item, sessionId: options.sessionId, recordedAt: nowIso });
      }

      const hiddenSet = new Set(options.hiddenWorkspaceIds ?? []);
      const sessionSupersededIds = (options.supersededIds ?? []).filter(
        (id) => typeof id === "string" && id.length > 0 && !hiddenSet.has(id),
      );
      const sessionHiddenWorkspaceIds = [...hiddenSet].filter((id) => typeof id === "string" && id.length > 0);
      const cleanOutputDescriptions =
        options.outputDescriptions && Object.keys(options.outputDescriptions).length > 0
          ? { ...options.outputDescriptions }
          : undefined;

      const record: WorkspaceObservationBatchRecord = {
        type: "batch",
        version: 1,
        memoryEpoch: epoch,
        idempotencyKey: options.idempotencyKey,
        sessionId: options.sessionId,
        sessionStem,
        recordedAt: nowIso,
        observations: batchObservations,
        ...(batchSessionObservations.length > 0 ? { sessionObservations: batchSessionObservations } : {}),
        tombstones: batchTombstones,
        ...(sessionSupersededIds.length > 0 ? { sessionSupersededIds } : {}),
        ...(sessionHiddenWorkspaceIds.length > 0 ? { sessionHiddenWorkspaceIds } : {}),
        ...(cleanOutputDescriptions ? { sessionOutputDescriptions: cleanOutputDescriptions } : {}),
        ...(options.sourceEpoch !== undefined ? { sourceEpoch: options.sourceEpoch } : {}),
        ...(projectNote ? { projectNote: true, ledgerVersion } : {}),
        ...(options.firstEntryId ? { firstEntryId: options.firstEntryId } : {}),
        ...(options.lastEntryId ? { lastEntryId: options.lastEntryId } : {}),
        ...(watermarkEntryId ? { watermarkEntryId } : {}),
        ...(options.watermarkIndex !== undefined ? { watermarkIndex: options.watermarkIndex } : {}),
      };

      await stepHook("before_append");
      // COMMIT POINT: repair torn tail if any, append batch line, and fsync BEFORE projecting the note.
      await appendJsonlLineDurable(this.observationsFile, JSON.stringify(record), this.#onTornTail);
      await stepHook("after_append_before_note");

      // Deterministic projection of the session note from the committed store state (including all-superseded cleanup).
      if (projectNote) {
        const updatedState = foldRecords([...rawRecords, record], epoch);
        const bucket = updatedState.sessionBuckets.get(options.sessionId);
        const projectedEntries = nonSupersededSessionEntries(bucket);
        await writeDeterministicSessionNote(
          options.sessionId,
          projectedEntries,
          bucket?.ledgerVersion ?? ledgerVersion,
          bucket?.batchCount,
        );
      }
      await stepHook("after_note");

      // Automatic crash-safe compaction once `observations.jsonl` crosses the byte threshold (Review 5 Finding 12).
      await this.#maybeCompactLocked({
        epoch,
        readConsolidatedObservationIds,
        preserveSessionId: options.sessionId,
        latestIdempotencyKey: options.idempotencyKey,
        force: false,
      });

      return { duplicate: false, writtenObservations, writtenTombstones };
    }, options.memoryEpoch);
  }

  /** Convenience wrapper over `commitExtraction` for direct workspace-store batch writes. */
  async appendBatch(options: {
    sessionId: string;
    added: readonly LedgerEntry[];
    tombstones?: ReadonlyArray<{ targetId: string; supersededBy?: string }>;
    watermarkEntryId?: string;
    watermarkIndex?: number;
    expectedEpoch?: number;
    idempotencyKey?: string;
    projectNote?: boolean;
    now?: Date;
  }) {
    const hasWork =
      options.added.length > 0 ||
      (options.tombstones?.length ?? 0) > 0 ||
      Boolean(options.watermarkEntryId) ||
      Boolean(options.idempotencyKey);
    if (!hasWork) {
      return {
        duplicate: false,
        writtenObservations: [] as StoredWorkspaceObservation[],
        writtenTombstones: [] as WorkspaceObservationTombstoneRecord[],
      };
    }
    return this.commitExtraction({
      sessionId: options.sessionId,
      memoryEpoch: options.expectedEpoch ?? (await this.memoryStore.readEpoch("workspace")),
      idempotencyKey: options.idempotencyKey ?? `batch-${randomBytes(12).toString("hex")}`,
      added: options.added,
      tombstones: options.tombstones,
      watermarkEntryId: options.watermarkEntryId,
      watermarkIndex: options.watermarkIndex,
      projectNote: options.projectNote ?? false,
      now: options.now,
    });
  }

  /** Read durable observations, session-scoped recovery state, and monotonic watermark stored for `sessionId` in the current epoch. */
  async readSessionState(sessionId: string, currentEpoch?: number): Promise<SessionStoreState> {
    const state = await this.#readFolded(currentEpoch);
    const bucket = state.sessionBuckets.get(sessionId);
    const observations = state.observations
      .filter(({ obs }) => obs.sessionId === sessionId && !state.tombstoned.has(obs.entry.id))
      .map(({ obs }) => structuredClone(obs.entry));
    const allNonSupersededEntries = nonSupersededSessionEntries(bucket);
    const sessionObservations = allNonSupersededEntries.filter((entry) => entry.durability === "session");
    return {
      observations,
      sessionObservations,
      allNonSupersededEntries,
      supersededIds: bucket ? [...bucket.supersededIds] : [],
      hiddenWorkspaceIds: bucket ? [...bucket.hiddenWorkspaceIds] : [],
      outputDescriptions: bucket ? { ...bucket.outputDescriptions } : {},
      sourceEpoch: bucket?.sourceEpoch ?? 0,
      ledgerVersion: bucket?.ledgerVersion ?? 2,
      watermarkEntryId: state.watermarksBySession.get(sessionId)?.entryId ?? null,
      watermarkEntryIds: new Set(state.allWatermarksBySession.get(sessionId) ?? []),
      committedSpanRanges: [...(state.spanRangesBySession.get(sessionId) ?? [])],
    };
  }

  /** Refresh stored `contentSha256` hashes for anchored files edited by this same session. */
  async refreshSessionAnchorHashes(options: {
    sessionId: string;
    workspaceRoot: string;
    modifiedPaths: ReadonlySet<string> | readonly string[];
    expectedEpoch?: number;
    now?: Date;
  }): Promise<{ refreshedPaths: string[] }> {
    const modifiedSet = new Set(
      [...options.modifiedPaths].map((p) => p.replaceAll("\\", "/").replace(/^\.\//, "")).filter(Boolean),
    );
    if (modifiedSet.size === 0) return { refreshedPaths: [] };

    const nowIso = (options.now ?? new Date()).toISOString();
    return this.memoryStore.runWithWorkspaceCoordination(async ({ epoch }) => {
      const state = foldRecords(await this.#readRawRecords(), epoch);
      const candidatePaths = new Map<string, Set<string>>();
      const ownSuperseded = state.sessionBuckets.get(options.sessionId)?.supersededIds;
      for (const { obs } of [...state.observations, ...state.sessionObservations]) {
        if (obs.sessionId !== options.sessionId || state.tombstoned.has(obs.entry.id)) continue;
        if (obs.entry.durability === "session" && ownSuperseded?.has(obs.entry.id)) continue;
        for (const anchor of obs.entry.anchors) {
          if (anchor.type !== "path" || !anchor.contentSha256 || !modifiedSet.has(anchor.value)) continue;
          const hashes = candidatePaths.get(anchor.value) ?? new Set<string>();
          hashes.add(anchor.contentSha256);
          candidatePaths.set(anchor.value, hashes);
        }
      }

      const pathHashes: Record<string, string> = {};
      for (const relPath of [...candidatePaths.keys()].sort()) {
        const inspected = inspectWorkspaceFile(relPath, options.workspaceRoot);
        if (inspected.status === "hashed" && inspected.sha256) {
          if ([...candidatePaths.get(relPath)!].some((hash) => hash !== inspected.sha256)) {
            pathHashes[relPath] = inspected.sha256;
          }
        }
      }

      const refreshedPaths = Object.keys(pathHashes).sort();
      if (refreshedPaths.length === 0) return { refreshedPaths: [] };

      const record: WorkspaceObservationAnchorRefreshRecord = {
        type: "anchor_refresh",
        version: 1,
        memoryEpoch: epoch,
        sessionId: options.sessionId,
        pathHashes,
        recordedAt: nowIso,
      };
      await appendJsonlLineDurable(this.observationsFile, JSON.stringify(record), this.#onTornTail);
      return { refreshedPaths };
    }, options.expectedEpoch);
  }

  /**
   * Crash-safely compact `observations.jsonl` under the workspace coordination lock via
   * write-then-rename (`writeFileAtomic`), dropping stale-epoch records, consolidated workspace
   * observations, superseded/tombstoned entries, dead session overrides of workspace entries, and
   * already-folded `anchor_refresh` records (Review 5 Finding 12).
   */
  async compactObservations(
    options: { force?: boolean; expectedEpoch?: number; preserveSessionId?: string } = {},
  ): Promise<CompactObservationsResult> {
    return this.memoryStore.runWithWorkspaceCoordination(
      ({ epoch, readConsolidatedObservationIds }) =>
        this.#maybeCompactLocked({
          epoch,
          readConsolidatedObservationIds,
          preserveSessionId: options.preserveSessionId,
          force: options.force ?? true,
        }),
      options.expectedEpoch,
    );
  }

  async #maybeCompactLocked(params: {
    epoch: number;
    readConsolidatedObservationIds: () => Promise<Set<string>>;
    preserveSessionId?: string;
    latestIdempotencyKey?: string;
    force: boolean;
  }): Promise<CompactObservationsResult> {
    let bytesBefore = 0;
    try {
      bytesBefore = (await stat(this.observationsFile)).size;
    } catch {
      return { compacted: false, recordsBefore: 0, recordsAfter: 0, bytesBefore: 0, bytesAfter: 0 };
    }
    if (!params.force) {
      const triggerBytes = Math.max(
        this.#compactThresholdBytes,
        this.#lastCompactedSizeBytes + Math.floor(this.#compactThresholdBytes / 2),
      );
      if (bytesBefore < triggerBytes) {
        return { compacted: false, recordsBefore: 0, recordsAfter: 0, bytesBefore, bytesAfter: bytesBefore };
      }
    }

    const rawRecords = await this.#readRawRecords();
    const state = foldRecords(rawRecords, params.epoch);
    const consolidatedIds = await params.readConsolidatedObservationIds();

    const perSession = new Map<
      string,
      {
        sessionId: string;
        sessionStem: string;
        recordedAt: string;
        order: number;
        observations: LedgerEntry[];
        sessionObservations: LedgerEntry[];
      }
    >();

    const getBucket = (sessionId: string, sessionStem: string, recordedAt: string, order: number) => {
      let item = perSession.get(sessionId);
      if (!item) {
        item = { sessionId, sessionStem, recordedAt, order, observations: [], sessionObservations: [] };
        perSession.set(sessionId, item);
      } else if (compareRecordedAtDesc(recordedAt, item.recordedAt) < 0) {
        item.recordedAt = recordedAt;
        item.order = order;
      }
      return item;
    };

    for (const { obs, order } of state.observations) {
      if (state.tombstoned.has(obs.entry.id)) continue;
      if (consolidatedIds.has(obs.entry.id)) continue;
      getBucket(obs.sessionId, obs.sessionStem, obs.recordedAt, order).observations.push(structuredClone(obs.entry));
    }

    for (const { obs, order } of state.sessionObservations) {
      if (state.tombstoned.has(obs.entry.id)) continue;
      if (state.sessionBuckets.get(obs.sessionId)?.supersededIds.has(obs.entry.id)) continue;
      // Drop dead session overrides targeting any workspace observation (surviving, consolidated, or tombstoned)
      // unless belonging to the active preserved session.
      if (
        obs.sessionId !== params.preserveSessionId &&
        obs.entry.supersedes &&
        state.allWorkspaceIds.has(obs.entry.supersedes)
      ) {
        continue;
      }
      getBucket(obs.sessionId, obs.sessionStem, obs.recordedAt, order).sessionObservations.push(
        structuredClone(obs.entry),
      );
    }

    // Preserve active session recovery state (watermark, hidden ids, output descriptions) even if all entries were consolidated/superseded.
    if (params.preserveSessionId) {
      const seen = state.sessionLastSeen.get(params.preserveSessionId);
      if (seen) {
        getBucket(
          params.preserveSessionId,
          this.memoryStore.sessionStem(params.preserveSessionId),
          seen.recordedAt,
          seen.order,
        );
      }
    }

    const orderedSessions = [...perSession.values()].sort(
      (l, r) => -compareRecordedAtDesc(l.recordedAt, r.recordedAt) || l.order - r.order,
    );

    const compactedRecords: WorkspaceObservationBatchRecord[] = [];
    for (const sess of orderedSessions) {
      const foldBucket = state.sessionBuckets.get(sess.sessionId);
      const wm = state.watermarksBySession.get(sess.sessionId);
      const isPreserved = sess.sessionId === params.preserveSessionId;
      const hiddenIds = isPreserved && foldBucket ? [...foldBucket.hiddenWorkspaceIds] : [];
      const outputDescs =
        isPreserved && foldBucket && Object.keys(foldBucket.outputDescriptions).length > 0
          ? { ...foldBucket.outputDescriptions }
          : undefined;
      const compacted: WorkspaceObservationBatchRecord = {
        type: "batch",
        version: 1,
        memoryEpoch: params.epoch,
        idempotencyKey:
          isPreserved && params.latestIdempotencyKey
            ? params.latestIdempotencyKey
            : `compacted-${params.epoch}-${sess.sessionStem}`,
        sessionId: sess.sessionId,
        sessionStem: sess.sessionStem,
        recordedAt: sess.recordedAt,
        observations: sess.observations,
        ...(sess.sessionObservations.length > 0 ? { sessionObservations: sess.sessionObservations } : {}),
        tombstones: [],
        ...(hiddenIds.length > 0 ? { sessionHiddenWorkspaceIds: hiddenIds } : {}),
        ...(outputDescs ? { sessionOutputDescriptions: outputDescs } : {}),
        ...(foldBucket && foldBucket.sourceEpoch > 0 ? { sourceEpoch: foldBucket.sourceEpoch } : {}),
        ...(foldBucket?.hasProjectedBatch ? { projectNote: true, ledgerVersion: foldBucket.ledgerVersion } : {}),
        ...(wm?.entryId ? { watermarkEntryId: wm.entryId } : {}),
        ...(wm?.index !== undefined ? { watermarkIndex: wm.index } : {}),
      };
      compactedRecords.push(compacted);
    }

    const nextContent = compactedRecords.length > 0 ? `${compactedRecords.map((r) => JSON.stringify(r)).join("\n")}\n` : "";
    await writeFileAtomic(this.observationsFile, nextContent);
    const bytesAfter = Buffer.byteLength(nextContent, "utf8");
    this.#lastCompactedSizeBytes = bytesAfter;
    return {
      compacted: true,
      recordsBefore: rawRecords.length,
      recordsAfter: compactedRecords.length,
      bytesBefore,
      bytesAfter,
    };
  }

  /**
   * Return active (non-tombstoned, current-epoch) observations eligible for cross-session carry-over.
   *
   * - `carryPolicy: "workspace-only"` (default): returns ONLY `durability: "workspace"` entries
   *   (excluding consolidated entries when `excludeConsolidated !== false`), sorted newest-first.
   * - `carryPolicy: "recent-sessions"`: additionally includes ENVIRONMENT-origin `durability: "session"`
   *   entries from the `recentSessionsLimit` (default 3) most recent prior sessions within
   *   `maxAgeDays` (default 14) days, while keeping user-origin entries strictly `workspace`-only.
   */
  async listActiveObservations(options: {
    excludeSessionId?: string;
    excludeConsolidated?: boolean;
    currentEpoch?: number;
    carryPolicy?: CarryPolicy;
    recentSessionsLimit?: number;
    maxAgeDays?: number;
    now?: Date;
  } = {}): Promise<StoredWorkspaceObservation[]> {
    const excludeConsolidated = options.excludeConsolidated ?? true;
    const carryPolicy: CarryPolicy = options.carryPolicy ?? "workspace-only";
    const recentSessionsLimit = options.recentSessionsLimit ?? DEFAULT_RECENT_OBSERVATIONS_RECENT_SESSIONS;
    const maxAgeDays = options.maxAgeDays ?? DEFAULT_RECENT_OBSERVATIONS_MAX_AGE_DAYS;
    if (!Number.isInteger(recentSessionsLimit) || recentSessionsLimit < 0) {
      throw new Error(`recentSessionsLimit must be a non-negative integer, got ${recentSessionsLimit}`);
    }
    if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) {
      throw new Error(`maxAgeDays must be a non-negative finite number, got ${maxAgeDays}`);
    }

    const [state, consolidatedIds] = await Promise.all([
      this.#readFolded(options.currentEpoch),
      excludeConsolidated ? this.memoryStore.readConsolidatedObservationIds() : Promise.resolve(new Set<string>()),
    ]);

    if (carryPolicy === "workspace-only") {
      return state.observations
        .filter(
          ({ obs }) =>
            !state.tombstoned.has(obs.entry.id) &&
            (!options.excludeSessionId || obs.sessionId !== options.excludeSessionId) &&
            (!excludeConsolidated || !consolidatedIds.has(obs.entry.id)),
        )
        .sort((left, right) => compareRecordedAtDesc(left.obs.recordedAt, right.obs.recordedAt) || right.order - left.order)
        .map(({ obs }) => structuredClone(obs));
    }

    const nowMs = (options.now ?? new Date()).getTime();
    const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
    const isV2 = carryPolicy === "recent-sessions-v2";

    // In `recent-sessions-v2`, ANY workspace observation ID seen in this epoch (surviving,
    // consolidated, OR tombstoned) suppresses temporary session overrides targeting it so
    // tombstoning/replacing a workspace rule never resurrects an older temporary override
    // (Review 4 Finding 8 + Review 5 Finding 14).
    const suppressedWorkspaceOverrideTargets = isV2 ? state.allWorkspaceIds : undefined;

    const eligibleSession = state.sessionObservations.filter(({ obs }) => {
      // User-origin entries only carry when labelled `workspace`.
      if (obs.entry.source === "user") return false;
      if (state.tombstoned.has(obs.entry.id)) return false;
      if (state.sessionBuckets.get(obs.sessionId)?.supersededIds.has(obs.entry.id)) return false;
      if (options.excludeSessionId && obs.sessionId === options.excludeSessionId) return false;
      if (
        suppressedWorkspaceOverrideTargets &&
        obs.entry.supersedes &&
        suppressedWorkspaceOverrideTargets.has(obs.entry.supersedes)
      ) {
        return false;
      }
      return true;
    });

    // In `recent-sessions-v2`, rank only prior sessions with at least one surviving observation so
    // empty watermark-only and all-superseded sessions never count against `recentSessionsLimit`
    // (Review 4 Finding 13). Frozen `recent-sessions` (`xs-carry2`) ranks all `sessionLastSeen`.
    let rankedSessionIds: Set<string> | undefined;
    if (isV2) {
      rankedSessionIds = new Set<string>();
      for (const { obs } of state.observations) {
        if (!state.tombstoned.has(obs.entry.id) && (!options.excludeSessionId || obs.sessionId !== options.excludeSessionId)) {
          rankedSessionIds.add(obs.sessionId);
        }
      }
      for (const { obs } of eligibleSession) rankedSessionIds.add(obs.sessionId);
    }

    const priorSessions = [...state.sessionLastSeen.entries()]
      .filter(([sessionId]) =>
        rankedSessionIds
          ? rankedSessionIds.has(sessionId)
          : !options.excludeSessionId || sessionId !== options.excludeSessionId,
      )
      .sort(([, left], [, right]) => compareRecordedAtDesc(left.recordedAt, right.recordedAt) || right.order - left.order);
    const sessionRankById = new Map<string, number>();
    priorSessions.forEach(([sessionId], index) => sessionRankById.set(sessionId, index + 1));

    const combined: Array<{ obs: StoredWorkspaceObservation; order: number }> = [];
    for (const item of state.observations) {
      const { obs } = item;
      if (state.tombstoned.has(obs.entry.id)) continue;
      if (options.excludeSessionId && obs.sessionId === options.excludeSessionId) continue;
      if (excludeConsolidated && consolidatedIds.has(obs.entry.id)) continue;
      combined.push({ obs: { ...structuredClone(obs), sessionsAgo: sessionRankById.get(obs.sessionId) ?? 1 }, order: item.order });
    }
    for (const item of eligibleSession) {
      const { obs } = item;
      const sessionsAgo = sessionRankById.get(obs.sessionId);
      if (sessionsAgo === undefined || sessionsAgo > recentSessionsLimit) continue;
      const recordedMs = Date.parse(obs.recordedAt);
      const effectiveMs = Number.isFinite(recordedMs) ? recordedMs : Date.parse(obs.entry.createdAt);
      if (!Number.isFinite(effectiveMs) || nowMs - effectiveMs > maxAgeMs) continue;
      combined.push({ obs: { ...structuredClone(obs), sessionsAgo }, order: item.order });
    }

    return combined
      .sort((left, right) => compareRecordedAtDesc(left.obs.recordedAt, right.obs.recordedAt) || right.order - left.order)
      .map(({ obs }) => obs);
  }

  /** Find the highest sequence number already used for `idPrefix` in the current epoch (including session-scoped ids). */
  async maxSequenceForPrefix(idPrefix: string, currentEpoch?: number): Promise<number> {
    const state = await this.#readFolded(currentEpoch);
    let maxSeq = 0;
    for (const id of state.existingIds) {
      const num = parseLedgerIdNumber(id, idPrefix);
      if (num !== undefined && num > maxSeq) maxSeq = num;
    }
    return maxSeq;
  }

  /** Persist an un-extracted redacted transcript tail to `pending/`, carrying full commit fidelity and stable span identity (Design change 2). */
  async writePendingExtraction(input: {
    sessionId: string;
    memoryEpoch: number;
    idempotencyKey?: string;
    redactedSpan: string;
    redactedTurns?: readonly SerializedSpanTurn[];
    userTexts?: readonly string[];
    modifiedPaths: readonly string[];
    reason: string;
    firstEntryId?: string | null;
    lastEntryId?: string | null;
    watermarkEntryId?: string;
    watermarkIndex?: number;
    sessionActiveEntries?: readonly LedgerEntry[];
    sessionNonSupersededEntries?: readonly LedgerEntry[];
    hiddenWorkspaceIds?: readonly string[];
    supersededIds?: readonly string[];
    outputDescriptions?: Readonly<Record<string, string>>;
    extractionEpoch?: number;
    maxSpanChars?: number;
    now?: Date;
  }): Promise<PendingExtractionRecord> {
    const maxSpanChars = input.maxSpanChars ?? DEFAULT_MAX_PENDING_SPAN_CHARS;
    const scrubbed = redactSecrets(input.redactedSpan).content;
    const capped =
      scrubbed.length <= maxSpanChars
        ? scrubbed
        : `${scrubbed.slice(0, Math.max(0, maxSpanChars - 36))}\n[... truncated for pending cap ...]`;
    const safeTurns: SerializedSpanTurn[] | undefined = input.redactedTurns?.length
      ? (() => {
          const out: SerializedSpanTurn[] = [];
          let remaining = maxSpanChars;
          for (const turn of input.redactedTurns) {
            if (remaining <= 0) break;
            const clean = redactSecrets(turn.content).content;
            const slice = clean.length <= remaining ? clean : clean.slice(0, remaining);
            out.push({ role: turn.role, content: slice });
            remaining -= slice.length;
          }
          return out.length > 0 ? out : undefined;
        })()
      : undefined;
    const safeUserTexts = input.userTexts?.length
      ? budgetUserTexts(input.userTexts, Math.min(DEFAULT_USER_INSTRUCTIONS_MAX_CHARS, maxSpanChars))
      : undefined;
    const now = input.now ?? new Date();
    const sessionStem = this.memoryStore.sessionStem(input.sessionId);
    const id = `${now.getTime()}-${sessionStem}-${randomBytes(4).toString("hex")}`;

    const firstEntryId = input.firstEntryId ?? null;
    const lastEntryId = input.lastEntryId ?? input.watermarkEntryId ?? null;
    const idempotencyKey =
      input.idempotencyKey ??
      computeSpanIdempotencyKey({
        sessionId: input.sessionId,
        memoryEpoch: input.memoryEpoch,
        firstEntryId,
        lastEntryId: lastEntryId ?? id,
      });

    const record: PendingExtractionRecord = {
      version: 1,
      id,
      memoryEpoch: input.memoryEpoch,
      idempotencyKey,
      sessionId: input.sessionId,
      sessionStem,
      createdAt: now.toISOString(),
      redactedSpan: capped,
      ...(safeTurns ? { redactedTurns: safeTurns } : {}),
      ...(safeUserTexts && safeUserTexts.length > 0 ? { userTexts: safeUserTexts } : {}),
      modifiedPaths: [...new Set(input.modifiedPaths)].sort(),
      reason: redactSecrets(input.reason).content,
      ...(firstEntryId !== null ? { firstEntryId } : {}),
      ...(lastEntryId !== null ? { lastEntryId } : {}),
      ...(input.watermarkEntryId ?? lastEntryId ? { watermarkEntryId: input.watermarkEntryId ?? lastEntryId! } : {}),
      ...(input.watermarkIndex !== undefined ? { watermarkIndex: input.watermarkIndex } : {}),
      ...(input.sessionActiveEntries?.length
        ? { sessionActiveEntries: input.sessionActiveEntries.map((entry) => structuredClone(entry)) }
        : {}),
      ...(input.sessionNonSupersededEntries?.length
        ? { sessionNonSupersededEntries: input.sessionNonSupersededEntries.map((entry) => structuredClone(entry)) }
        : {}),
      ...(input.hiddenWorkspaceIds?.length ? { hiddenWorkspaceIds: [...new Set(input.hiddenWorkspaceIds)] } : {}),
      ...(input.supersededIds?.length ? { supersededIds: [...new Set(input.supersededIds)] } : {}),
      ...(input.outputDescriptions && Object.keys(input.outputDescriptions).length > 0
        ? { outputDescriptions: { ...input.outputDescriptions } }
        : {}),
      ...(input.extractionEpoch !== undefined ? { extractionEpoch: input.extractionEpoch } : {}),
      attempts: 0,
    };

    return this.memoryStore.runWithWorkspaceCoordination(async () => {
      await mkdir(this.pendingDir, { recursive: true });
      await writeFileAtomic(path.join(this.pendingDir, `${id}.json`), `${JSON.stringify(record)}\n`);
      return record;
    }, input.memoryEpoch);
  }

  /**
   * Persist an incremented retry attempt count in the pending file, or quarantine it to
   * `pending/quarantine/` once `attempts >= maxAttempts` (for file-attributable errors) or
   * `unknownAttempts >= maxUnknownAttempts` (for unrecognized non-transient provider errors;
   * Review 5 Finding 13). Never silently deletes pending files.
   */
  async recordPendingAttemptFailure(
    file: string,
    record: PendingExtractionRecord,
    options: {
      error: string;
      kind?: "file" | "unknown";
      maxAttempts?: number;
      maxUnknownAttempts?: number;
      now?: Date;
    },
  ): Promise<{ quarantined: boolean; attempts: number; quarantinePath?: string }> {
    const kind = options.kind ?? "file";
    const limit =
      kind === "unknown"
        ? (options.maxUnknownAttempts ?? DEFAULT_MAX_UNKNOWN_PENDING_ATTEMPTS)
        : (options.maxAttempts ?? DEFAULT_MAX_PENDING_ATTEMPTS);
    const nextAttempts = kind === "file" ? (record.attempts ?? 0) + 1 : (record.attempts ?? 0);
    const nextUnknownAttempts =
      kind === "unknown" ? (record.unknownAttempts ?? 0) + 1 : record.unknownAttempts;
    const effectiveAttempts = kind === "unknown" ? nextUnknownAttempts! : nextAttempts;
    const nowIso = (options.now ?? new Date()).toISOString();
    const safeError = redactSecrets(options.error).content;

    return this.memoryStore.runWithWorkspaceCoordination(async () => {
      if (effectiveAttempts >= limit) {
        const quarantinedRecord: PendingExtractionRecord = {
          ...record,
          attempts: nextAttempts,
          ...(nextUnknownAttempts !== undefined ? { unknownAttempts: nextUnknownAttempts } : {}),
          lastError: safeError,
          lastAttemptAt: nowIso,
          quarantinedAt: nowIso,
        };
        await mkdir(this.pendingQuarantineDir, { recursive: true });
        const quarantinePath = path.join(this.pendingQuarantineDir, path.basename(file));
        await writeFileAtomic(quarantinePath, `${JSON.stringify(quarantinedRecord)}\n`);
        await rm(file, { force: true }).catch(() => undefined);
        return { quarantined: true, attempts: effectiveAttempts, quarantinePath };
      }

      const updated: PendingExtractionRecord = {
        ...record,
        attempts: nextAttempts,
        ...(nextUnknownAttempts !== undefined ? { unknownAttempts: nextUnknownAttempts } : {}),
        lastError: safeError,
        lastAttemptAt: nowIso,
      };
      await mkdir(this.pendingDir, { recursive: true });
      await writeFileAtomic(file, `${JSON.stringify(updated)}\n`);
      return { quarantined: false, attempts: effectiveAttempts };
    }, record.memoryEpoch);
  }

  async #readPendingRawFiles(
    dir: string,
  ): Promise<Array<{ file: string; name: string; raw: string; record?: PendingExtractionRecord }>> {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return [];
    }
    const items: Array<{ file: string; name: string; raw: string; record?: PendingExtractionRecord }> = [];
    for (const name of entries.sort((a, b) => a.localeCompare(b))) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      try {
        const raw = await readFile(file, "utf8");
        items.push({ file, name, raw, record: parsePendingRecord(raw) });
      } catch {
        continue;
      }
    }
    return items;
  }

  async #readPendingDir(dir: string): Promise<Array<{ file: string; record: PendingExtractionRecord }>> {
    const items = (await this.#readPendingRawFiles(dir))
      .filter((item): item is { file: string; name: string; raw: string; record: PendingExtractionRecord } => Boolean(item.record))
      .map(({ file, record }) => ({ file, record }));
    // Order by fewest total failures first, then oldest-first: fresh files precede previously failing ones (Finding 8 & 13).
    return items.sort(
      (l, r) =>
        (l.record.attempts ?? 0) + (l.record.unknownAttempts ?? 0) - ((r.record.attempts ?? 0) + (r.record.unknownAttempts ?? 0)) ||
        l.record.createdAt.localeCompare(r.record.createdAt) ||
        l.file.localeCompare(r.file),
    );
  }

  async hasPendingFiles(sessionId?: string): Promise<boolean> {
    if (!sessionId) {
      return readdir(this.pendingDir)
        .then((entries) => entries.some((name) => name.endsWith(".json")))
        .catch(() => false);
    }
    return (await this.#readPendingDir(this.pendingDir)).some(({ record }) => record.sessionId === sessionId);
  }

  /** Quarantine any unparseable `.json` files in `pending/` into `pending/quarantine/`. */
  async quarantineUnparseablePendingFiles(): Promise<
    Array<{ id: string; file: string; quarantinePath: string; error: string }>
  > {
    const quarantined: Array<{ id: string; file: string; quarantinePath: string; error: string }> = [];
    for (const item of await this.#readPendingRawFiles(this.pendingDir)) {
      if (item.record) continue;
      await mkdir(this.pendingQuarantineDir, { recursive: true });
      const quarantinePath = path.join(this.pendingQuarantineDir, item.name);
      await writeFileAtomic(quarantinePath, item.raw);
      await rm(item.file, { force: true }).catch(() => undefined);
      quarantined.push({
        id: item.name.slice(0, -5),
        file: item.file,
        quarantinePath,
        error: "Unparseable pending extraction JSON",
      });
    }
    return quarantined;
  }

  async listPendingExtractions(options: { currentEpoch?: number; sessionId?: string } = {}) {
    const epoch = options.currentEpoch ?? (await this.memoryStore.readEpoch("workspace"));
    return (await this.#readPendingDir(this.pendingDir)).filter(
      ({ record }) =>
        isCurrentMemoryEpoch(record.memoryEpoch, epoch) &&
        (!options.sessionId || record.sessionId === options.sessionId),
    );
  }

  async listQuarantinedPendingExtractions(options: { currentEpoch?: number; sessionId?: string } = {}) {
    const epoch = options.currentEpoch ?? (await this.memoryStore.readEpoch("workspace"));
    return (await this.#readPendingDir(this.pendingQuarantineDir)).filter(
      ({ record }) =>
        isCurrentMemoryEpoch(record.memoryEpoch, epoch) &&
        (!options.sessionId || record.sessionId === options.sessionId),
    );
  }

  /** List all current-epoch valid and unparseable quarantined files for `/memory` visibility. */
  async listQuarantinedFiles(options: { currentEpoch?: number; sessionId?: string } = {}): Promise<
    Array<{ file: string; name: string; record?: PendingExtractionRecord; parseError?: string }>
  > {
    const epoch = options.currentEpoch ?? (await this.memoryStore.readEpoch("workspace"));
    const results: Array<{ file: string; name: string; record?: PendingExtractionRecord; parseError?: string }> = [];
    for (const { file, name, record } of await this.#readPendingRawFiles(this.pendingQuarantineDir)) {
      if (record) {
        if (isCurrentMemoryEpoch(record.memoryEpoch, epoch) && (!options.sessionId || record.sessionId === options.sessionId)) {
          results.push({ file, name, record });
        }
      } else if (!options.sessionId) {
        results.push({ file, name, parseError: "Invalid or corrupt pending extraction JSON" });
      }
    }
    return results;
  }

  /** Move matching valid current-epoch quarantined files back to `pending/` with `attempts: 0` (`/memory retry`). */
  async requeueQuarantinedPendingExtractions(
    options: { id?: string; currentEpoch?: number } = {},
  ): Promise<{ requeued: string[]; skippedUnparseable: string[]; discardedStale: string[] }> {
    const epoch = options.currentEpoch ?? (await this.memoryStore.readEpoch("workspace"));
    const target = options.id?.trim();
    const requeued: string[] = [];
    const skippedUnparseable: string[] = [];
    const discardedStale: string[] = [];

    for (const { file, name, record } of await this.#readPendingRawFiles(this.pendingQuarantineDir)) {
      const stem = name.slice(0, -5);
      if (!record) {
        if (!target || target === name || target === stem) skippedUnparseable.push(name);
        continue;
      }
      if (target && target !== record.id && target !== name && target !== stem) continue;
      if (!isCurrentMemoryEpoch(record.memoryEpoch, epoch)) {
        await rm(file, { force: true }).catch(() => undefined);
        discardedStale.push(record.id);
        continue;
      }
      const { lastError: _e, lastAttemptAt: _a, quarantinedAt: _q, unknownAttempts: _u, ...rest } = record;
      await this.memoryStore.runWithWorkspaceCoordination(async () => {
        await mkdir(this.pendingDir, { recursive: true });
        await writeFileAtomic(path.join(this.pendingDir, name), `${JSON.stringify({ ...rest, attempts: 0 })}\n`);
        await rm(file, { force: true }).catch(() => undefined);
      }, epoch);
      requeued.push(record.id);
    }
    return { requeued, skippedUnparseable, discardedStale };
  }

  async discardStalePendingExtractions(
    currentEpoch: number,
  ): Promise<Array<{ id: string; sessionId: string; recordEpoch: number }>> {
    const discarded: Array<{ id: string; sessionId: string; recordEpoch: number }> = [];
    for (const { file, record } of await this.#readPendingDir(this.pendingDir)) {
      if (isCurrentMemoryEpoch(record.memoryEpoch, currentEpoch)) continue;
      await rm(file, { force: true }).catch(() => undefined);
      discarded.push({ id: record.id, sessionId: record.sessionId, recordEpoch: record.memoryEpoch });
    }
    for (const { file, record } of await this.#readPendingDir(this.pendingQuarantineDir)) {
      if (isCurrentMemoryEpoch(record.memoryEpoch, currentEpoch)) continue;
      await rm(file, { force: true }).catch(() => undefined);
    }
    return discarded;
  }

  async removePendingExtraction(file: string): Promise<void> {
    await rm(file, { force: true }).catch(() => undefined);
  }

  /**
   * Non-blocking cross-process lock for pending-file draining (Design change 2 / Invariant 3).
   *
   * Uses a permanent SQLite lockfile (`.pending-drain.sqlite`, NEVER unlinked by `forget()`,
   * matching `coordination.sqlite`) with `PRAGMA busy_timeout=0; BEGIN IMMEDIATE` so:
   * - concurrent processes skip immediately on the same stable inode (no split-brain across forget);
   * - process crash releases the OS lock immediately with zero PID-reuse or TTL hazards; and
   * - `coordination.sqlite` stays free for atomic `commitExtraction` and `forget()` during model calls.
   */
  async tryWithPendingDrainLock<T>(
    operation: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    await mkdir(this.memoryStore.workspaceDir, { recursive: true });
    const lockFile = this.memoryStore.pendingDrainLockFile;
    const realWsDir = await realpath(this.memoryStore.workspaceDir).catch(() => path.resolve(this.memoryStore.workspaceDir));
    const lockKey = path.join(realWsDir, path.basename(lockFile));
    if (activeDrainLocks.has(lockKey)) return { acquired: false };

    let database: DatabaseSync;
    try {
      database = new DatabaseSync(lockFile);
      database.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE;");
    } catch {
      try { database!?.close(); } catch { /* ignore */ }
      return { acquired: false };
    }

    activeDrainLocks.add(lockKey);
    try {
      return { acquired: true, value: await operation() };
    } finally {
      activeDrainLocks.delete(lockKey);
      try { database.exec("ROLLBACK"); } catch { /* ignore */ }
      try { database.close(); } catch { /* ignore */ }
    }
  }
}
