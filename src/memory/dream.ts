import { readFile } from "node:fs/promises";
import type { UsageSummary } from "../agent-runtime/results.js";
import { neutralizeStructuralTags } from "../context-engine/structural-tags.js";
import { withoutTopicIndex, withTopicIndex } from "./consolidate.js";
import { UNTRUSTED_INPUT_GUARD } from "./flush.js";
import { formatGroundingNotice, verifyMemoryGrounding } from "./grounding.js";
import { ConsolidationLock } from "./memory-lock.js";
import { sanitizeTopicSlug, writeFileAtomic, type MemoryStore } from "./memory-store.js";
import { redactSecrets } from "./redaction.js";
import type { TranscriptEntry, TranscriptSession, TranscriptStore } from "./transcripts.js";
import { repairLinks, type LinkRepair } from "./wiki.js";

/**
 * Dreaming: an offline pass that looks back over raw session logs to correct and organize memory.
 *
 * Consolidation condenses notes, so a note that was wrong when written stays wrong. Dreaming checks
 * pages against what the logs show. The model chooses what to look up and what to change; the
 * harness decides whether a change is supported. An edit has to quote the log word for word, the
 * quote has to come from the user or a tool rather than from the model's own earlier claims, and any
 * value it introduces has to appear in that evidence or in the page it replaces.
 */

export const DREAM_SYSTEM_PROMPT = `You are reviewing a coding agent's project memory while it is idle. Memory is a small wiki: an overview loaded into every session, and topic pages read on demand. Raw logs of past sessions are the ground truth.

Aim for a memory that makes future sessions on this project go better: correct what is wrong, record rules and traps that were actually verified, notice patterns that only show up across sessions, merge duplicates, and link related pages. Leave out what can be read straight from the code, and anything true only for a moment. Prefer a few good pages to many. Changing nothing is a fine outcome.

Work in rounds. Each reply is one JSON object and nothing else.

To look things up (do this before correcting anything you are unsure of):
{"search": ["query", ...], "read": [{"session": "id", "entry": "id"}, ...]}

To finish:
{"edits": [
  {"op": "write", "slug": "kebab-name", "title": "Title", "body": "markdown without the title", "evidence": [{"session": "id", "entry": "id", "quote": "exact text"}]},
  {"op": "write", "slug": "kept-page", "title": "Title", "body": "merged markdown", "mergedFrom": ["page-a", "page-b"]},
  {"op": "delete", "slug": "page", "reason": "why", "evidence": [...]},
  {"op": "overview", "body": "complete replacement of the overview, with ## headings", "evidence": [...]}
]}

Rules for edits, all checked by the program:
- A write replaces the whole page, so repeat what should stay.
- Quote evidence exactly from [user] or [tool] entries. [assistant] entries are claims, not proof.
- Every number and every \`code span\` you add must appear in the quoted entries or in the pages you are replacing.
- When a fact replaces an older one or may go stale, say when it was seen: the day of an entry you quote, written YYYY-MM-DD.
- mergedFrom needs no evidence but may only combine what those pages already say; the other listed pages are removed.
- Keep the overview short. Move detail into pages and link them with [[slug]]. The topic index is generated; do not write one.

${UNTRUSTED_INPUT_GUARD}`;

export interface DreamConfig {
  /** Model calls per pass; one more is allowed to correct edits rejected in the last. */
  maxRounds: number;
  minHoursSinceLast: number;
  minNewSessions: number;
  maxPageChars: number;
  maxTotalChars: number;
  maxOverviewChars: number;
  maxInputChars: number;
}

export const DEFAULT_DREAM_CONFIG: DreamConfig = {
  maxRounds: 6,
  minHoursSinceLast: 24,
  minNewSessions: 3,
  maxPageChars: 6_000,
  maxTotalChars: 48_000,
  maxOverviewChars: 4_000,
  maxInputChars: 80_000,
};

export type DreamOutcome =
  | { status: "skipped"; reason: string }
  | { status: "failed" | "conflict"; reason: string; usage: UsageSummary }
  | {
      status: "completed" | "unchanged";
      applied: string[];
      rejected: Array<{ edit: string; reason: string }>;
      links: LinkRepair[];
      rounds: number;
      sessionsReviewed: number;
      usage: UsageSummary;
    };

interface DreamState {
  lastRunMs?: number;
  /** Session id to the log mtime last reviewed, so a resumed session counts as new again. */
  reviewed: Record<string, number>;
}

interface Evidence { session: string; entry: string; quote: string }
interface Edit {
  op: "write" | "delete" | "overview";
  slug?: string;
  title?: string;
  body?: string;
  reason?: string;
  evidence?: Evidence[];
  mergedFrom?: string[];
}

const EMPTY_USAGE: UsageSummary = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 0,
};
const MIN_QUOTE_CHARS = 8;
const MAX_LOOKUPS_PER_ROUND = 8;
const MAX_READ_CHARS = 4_000;
const SOURCES_LINE = /^_Sources: .*_$/gm;

async function readState(store: MemoryStore): Promise<DreamState> {
  try {
    const parsed = JSON.parse(await readFile(store.dreamStateFile, "utf8")) as Partial<DreamState>;
    return {
      ...(typeof parsed.lastRunMs === "number" ? { lastRunMs: parsed.lastRunMs } : {}),
      reviewed: parsed.reviewed && typeof parsed.reviewed === "object" ? parsed.reviewed : {},
    };
  } catch {
    return { reviewed: {} };
  }
}

function parseReply(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

/** A day is checked as a whole: its parts must not vouch for an unrelated 12 or 20. */
const DAY = /(?<!\d)(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?!\d)/g;

/** Undefined when the log has no readable time, which `TranscriptEntry` stores as 0. */
const dayOf = (entry: Pick<TranscriptEntry, "timestampMs">): string | undefined =>
  entry.timestampMs > 0 ? new Date(entry.timestampMs).toISOString().slice(0, 10) : undefined;

/** Values a reader would copy verbatim, and so the ones that must not be invented. */
function hardTokens(text: string): string[] {
  const prose = text.replace(SOURCES_LINE, "").replace(/\[\[[^\]\n]*\]\]/g, " ");
  const spans = [...prose.matchAll(/`([^`\n]+)`/g)].map((match) => flat(match[1]!));
  const days = prose.match(DAY) ?? [];
  const numbers = prose.replace(DAY, " ").match(/\d+(?:[.:]\d+)*/g) ?? [];
  return [...new Set([...spans, ...days, ...numbers])].filter(Boolean);
}

function hasToken(source: string, token: string): boolean {
  if (!/^[\d.:]+$/.test(token)) return source.includes(token);
  // 73 must not be accepted because the log mentions 731.
  return new RegExp(`(?<![\\d.])${token.replace(/\./g, "\\.")}(?!\\d|\\.\\d)`)
    .test(source.replace(DAY, (day) => day.slice(0, 4)));
}

function digest(session: TranscriptSession, limit: number): string {
  const lines: string[] = [`--- Session ${session.id} ---`];
  const share = Math.max(160, Math.floor(limit / Math.max(1, session.entries.length)));
  let used = 0;
  // User turns and errors carry the most signal per character; the rest is there to be searched for.
  const weight = (entry: TranscriptEntry): number =>
    entry.role === "user" ? 0 : /error|fail|exception|traceback/i.test(entry.text) ? 1 : entry.role === "assistant" ? 2 : 3;
  const chosen = new Set<TranscriptEntry>();
  for (const entry of [...session.entries].sort((a, b) => weight(a) - weight(b))) {
    const size = Math.min(entry.text.length, share) + 40;
    if (used + size > limit) continue;
    used += size;
    chosen.add(entry);
  }
  let day: string | undefined;
  for (const entry of session.entries) {
    if (!chosen.has(entry)) continue;
    // A resumed session spans days, and only the day of the quoted entry may date a fact.
    if (dayOf(entry) !== day) {
      day = dayOf(entry);
      lines.push(`-- ${day ?? "unknown day"} --`);
    }
    const text = flat(entry.text);
    lines.push(`(${entry.id}) [${entry.role}] ${text.length > share ? `${text.slice(0, share)}…` : text}`);
  }
  if (chosen.size < session.entries.length) lines.push(`(${session.entries.length - chosen.size} entries not shown; search to find them)`);
  return lines.join("\n");
}

interface Draft { overview: string; pages: Record<string, string> }

async function applyEdits(
  edits: readonly Edit[],
  before: Draft,
  context: { transcripts: TranscriptStore; projectRoot?: string; config: DreamConfig; now: number },
): Promise<{ draft: Draft; applied: string[]; rejected: Array<{ edit: string; reason: string }> }> {
  const draft: Draft = { overview: before.overview, pages: { ...before.pages } };
  const applied: string[] = [];
  const rejected: Array<{ edit: string; reason: string }> = [];
  const { config } = context;

  for (const edit of edits) {
    let name = `${String(edit?.op)} ${String(edit?.slug ?? "")}`.trim();
    try {
      if (!edit || !["write", "delete", "overview"].includes(edit.op)) throw new Error("unknown op");
      const slug = edit.op === "overview" ? "" : sanitizeTopicSlug(String(edit.slug ?? ""));
      name = `${edit.op} ${slug}`.trim();

      const cited: TranscriptEntry[] = [];
      const sources: string[] = [];
      for (const item of Array.isArray(edit.evidence) ? edit.evidence : []) {
        const found = await context.transcripts.read(String(item?.session ?? ""), String(item?.entry ?? ""));
        const entry = found?.entries[0];
        if (!found || !entry) throw new Error(`evidence entry ${item?.session}/${item?.entry} does not exist`);
        if (!entry.evidence) throw new Error(`entry ${entry.id} is an assistant claim or a memory lookup, not proof`);
        const quote = flat(String(item.quote ?? ""));
        if (quote.length < MIN_QUOTE_CHARS || !flat(entry.text).includes(quote)) {
          throw new Error(`quote is not in entry ${entry.id}: "${quote.slice(0, 80)}"`);
        }
        cited.push(entry);
        sources.push(`${found.sessionId}/${entry.id}`);
      }

      const merged = (Array.isArray(edit.mergedFrom) ? edit.mergedFrom : []).map((item) => sanitizeTopicSlug(String(item)));
      for (const other of merged) {
        if (!(other in before.pages)) throw new Error(`mergedFrom page ${other} does not exist`);
      }

      if (edit.op === "delete") {
        if (!(slug in draft.pages)) throw new Error("page does not exist");
        const drifted = context.projectRoot
          && formatGroundingNotice(verifyMemoryGrounding(draft.pages[slug]!, context.projectRoot));
        if (cited.length === 0 && !drifted) throw new Error("deleting needs evidence");
        delete draft.pages[slug];
        applied.push(name);
        continue;
      }

      if (cited.length === 0 && merged.length === 0) throw new Error("needs evidence or mergedFrom");
      const body = redactSecrets(neutralizeStructuralTags(String(edit.body ?? "")))
        .content.replace(SOURCES_LINE, "").replace(/^<!--.*-->$/gm, "").trim();
      if (!body) throw new Error("empty body");

      const replaced = edit.op === "overview" ? before.overview : before.pages[slug] ?? "";
      // The generated footer holds ids and check dates, which say nothing about the facts above it.
      const support = flat([
        ...[replaced, ...merged.map((other) => before.pages[other]!)].map((page) => page.replace(SOURCES_LINE, "")),
        ...cited.map((entry) => entry.text),
      ].join("\n"));
      const seenOn = new Set(cited.map(dayOf));
      const title = flat(String(edit.title ?? "")).replace(/^#+\s*/, "") || slug;
      const invented = hardTokens(edit.op === "write" ? `${title}\n${body}` : body)
        .filter((token) => !seenOn.has(token) && !hasToken(support, token));
      if (invented.length > 0) throw new Error(`not supported by the cited entries: ${invented.slice(0, 6).join(", ")}`);

      if (edit.op === "overview") {
        const overview = withoutTopicIndex(body);
        if (!/^##\s+/m.test(overview)) throw new Error("overview needs ## headings");
        if (overview.length > config.maxOverviewChars && overview.length > before.overview.length) {
          throw new Error(`overview is over ${config.maxOverviewChars} characters`);
        }
        draft.overview = overview;
      } else {
        const known = [replaced, ...merged.map((other) => before.pages[other]!)]
          .flatMap((page) => page.match(SOURCES_LINE) ?? [])
          .flatMap((line) => line.replace(/^_Sources: |_$/g, "").replace(/ \(checked .*\)$/, "").split(", "));
        const all = [...new Set([...sources, ...known])].filter(Boolean).slice(0, 8);
        const stamp = all.length
          ? `\n\n_Sources: ${all.join(", ")} (checked ${new Date(context.now).toISOString().slice(0, 10)})_`
          : "";
        // Only evidence re-checks a page; a merge must not refresh the date on facts nobody looked at.
        const footer = cited.length > 0 ? stamp : stamp.replace(/ \(checked .*\)_$/, "_");
        const page = `## ${title}\n${body.replace(/^#{1,2}\s+.*(?:\r?\n|$)/, "").trim()}${footer}`;
        if (page.length > config.maxPageChars) throw new Error(`page is over ${config.maxPageChars} characters`);
        const next = { ...draft.pages, [slug]: page };
        for (const other of merged) if (other !== slug) delete next[other];
        const size = (pages: Record<string, string>): number => Object.values(pages).reduce((sum, item) => sum + item.length, 0);
        if (size(next) > config.maxTotalChars && size(next) > size(draft.pages)) {
          throw new Error(`memory would exceed ${config.maxTotalChars} characters; shorten or merge pages first`);
        }
        draft.pages = next;
      }
      applied.push(name);
    } catch (error) {
      rejected.push({ edit: name, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { draft, applied, rejected };
}

export async function dreamMemory(options: {
  store: MemoryStore;
  transcripts: TranscriptStore;
  projectRoot?: string;
  /** Skip the time and session gates, for an explicit user request. */
  force?: boolean;
  /** Validate and report without writing. */
  preview?: boolean;
  config?: Partial<DreamConfig>;
  now?: number;
  signal?: AbortSignal;
  complete: (systemPrompt: string, userMessage: string) => Promise<string | { text: string; usage: UsageSummary }>;
}): Promise<DreamOutcome> {
  const config = { ...DEFAULT_DREAM_CONFIG, ...options.config };
  const now = options.now ?? Date.now();
  const { store, transcripts } = options;
  const state = await readState(store);
  const sessions = await transcripts.sessions();
  const fresh = sessions.filter((session) => state.reviewed[session.id] !== session.mtimeMs);
  if (sessions.length === 0) return { status: "skipped", reason: "no session logs" };
  if (!options.force) {
    if (fresh.length < config.minNewSessions) {
      return { status: "skipped", reason: `new sessions ${fresh.length}/${config.minNewSessions}` };
    }
    const hours = state.lastRunMs === undefined ? Infinity : (now - state.lastRunMs) / 3_600_000;
    if (hours < config.minHoursSinceLast) {
      return { status: "skipped", reason: `hours ${hours.toFixed(1)}/${config.minHoursSinceLast}` };
    }
  }

  const lock = new ConsolidationLock(store.dreamLockPath);
  const hold = await lock.acquire();
  if (!hold) return { status: "skipped", reason: "another process is dreaming" };

  const usage: UsageSummary = { ...EMPTY_USAGE };
  try {
    const snapshot = await store.consolidatedSnapshot();
    const before: Draft = { overview: withoutTopicIndex(snapshot.content), pages: snapshot.topics };
    const notice = options.projectRoot
      ? formatGroundingNotice(
          verifyMemoryGrounding([before.overview, ...Object.values(before.pages)].join("\n\n"), options.projectRoot),
        )
      : undefined;

    const reviewing = (fresh.length > 0 ? fresh : sessions).slice(0, 8);
    const memoryText = [
      notice ? `=== Code check ===\n${notice}` : "",
      `=== Overview ===\n${before.overview || "(empty)"}`,
      ...Object.entries(before.pages).map(([slug, body]) => `=== Page ${slug} ===\n${body}`),
    ].filter(Boolean).join("\n\n");
    // Logs get what memory leaves over, with room kept back for lookups in later rounds.
    const logRoom = Math.max(4_000, Math.floor((config.maxInputChars - memoryText.length) / 2));
    const base = redactSecrets(neutralizeStructuralTags([
      memoryText,
      `=== Recent session logs ===`,
      ...reviewing.map((session) => digest(session, Math.floor(logRoom / reviewing.length))),
    ].join("\n\n"))).content;

    const found: string[] = [];
    let result: Awaited<ReturnType<typeof applyEdits>> | undefined;
    let rounds = 0;
    let limit = config.maxRounds;
    let retried = false;
    while (rounds < limit) {
      options.signal?.throwIfAborted();
      rounds += 1;
      const last = rounds === limit;
      // Oldest lookups go first when space runs out.
      while (found.length > 1 && base.length + found.join("\n\n").length > config.maxInputChars) found.shift();
      const reply = await options.complete(
        DREAM_SYSTEM_PROMPT,
        [
          base,
          ...found,
          last ? "This is the last round. Reply with the edits." : `Round ${rounds} of ${limit}.`,
        ].join("\n\n"),
      );
      const text = typeof reply === "string" ? reply : reply.text;
      if (typeof reply !== "string") {
        for (const key of Object.keys(usage) as Array<keyof UsageSummary>) {
          (usage[key] as number) += (reply.usage[key] as number | undefined) ?? 0;
        }
      }
      const parsed = parseReply(text);
      if (!parsed) {
        found.push("=== Problem ===\nThe last reply was not a JSON object.");
        continue;
      }
      if (Array.isArray(parsed.edits)) {
        result = await applyEdits(parsed.edits as Edit[], before, { transcripts, projectRoot: options.projectRoot, config, now });
        if (result.rejected.length === 0 || retried) break;
        retried = true;
        // A rejection in the last round still gets its one correction.
        if (last) limit += 1;
        found.push(
          `=== Rejected edits ===\n${result.rejected.map((item) => `- ${item.edit}: ${item.reason}`).join("\n")}\nNothing has been saved yet. Look up what is missing, then send the complete list of edits again.`,
        );
        continue;
      }
      const lookups: string[] = [];
      for (const query of (Array.isArray(parsed.search) ? parsed.search : []).slice(0, MAX_LOOKUPS_PER_ROUND)) {
        const hits = await transcripts.search(String(query), 5);
        lookups.push(
          `=== Search: ${flat(String(query)).slice(0, 200)} ===\n${
            hits.map((hit) => `session=${hit.sessionId} entry=${hit.entryId} ${dayOf(hit) ?? "unknown day"} [${hit.role}] ${hit.snippet}`).join("\n---\n") || "(nothing)"
          }`,
        );
      }
      for (const item of (Array.isArray(parsed.read) ? parsed.read : []).slice(0, MAX_LOOKUPS_PER_ROUND)) {
        const target = item as { session?: string; entry?: string };
        const entry = (await transcripts.read(String(target?.session ?? ""), String(target?.entry ?? "")))?.entries[0];
        lookups.push(
          `=== Entry ${target?.session}/${target?.entry} ===\n${entry ? `${dayOf(entry) ?? "unknown day"} [${entry.role}] ${entry.text.slice(0, MAX_READ_CHARS)}` : "(not found)"}`,
        );
      }
      found.push(lookups.join("\n\n") || "=== Problem ===\nReply with search, read or edits.");
    }
    if (!result) return { status: "failed", reason: `no valid edits after ${rounds} rounds`, usage };

    const linked = repairLinks({ ...result.draft.pages, "": result.draft.overview });
    const { "": overview = "", ...pages } = linked.pages;
    const changed = overview !== before.overview || JSON.stringify(pages) !== JSON.stringify(before.pages);
    const report = {
      applied: result.applied,
      rejected: result.rejected,
      links: linked.repairs,
      rounds,
      sessionsReviewed: reviewing.length,
      usage,
    };
    if (options.preview) return { status: changed ? "completed" : "unchanged", ...report };
    if (changed) {
      const committed = await store.commitConsolidation({
        now,
        epoch: snapshot.epoch,
        memory: {
          content: withTopicIndex(overview, pages),
          expectedHash: snapshot.hash,
          expectedRevision: snapshot.revision,
        },
        topics: pages,
        expectedTopicsHash: snapshot.topicsHash,
        expectedNoteHashes: {},
        recordConsolidation: false,
      });
      if (committed === "conflict") return { status: "conflict", reason: "memory changed while dreaming", usage };
    } else if ((await store.readEpoch("workspace")) !== snapshot.epoch) {
      return { status: "conflict", reason: "memory was cleared while dreaming", usage };
    }
    const live = new Set(sessions.map((session) => session.id));
    await writeFileAtomic(
      store.dreamStateFile,
      `${JSON.stringify({
        lastRunMs: now,
        reviewed: {
          ...Object.fromEntries(Object.entries(state.reviewed).filter(([id]) => live.has(id))),
          ...Object.fromEntries(reviewing.map((session) => [session.id, session.mtimeMs])),
        },
      } satisfies DreamState)}\n`,
    );
    return { status: changed ? "completed" : "unchanged", ...report };
  } catch (error) {
    return { status: "failed", reason: error instanceof Error ? error.message : String(error), usage };
  } finally {
    await lock.rollback(hold);
  }
}
