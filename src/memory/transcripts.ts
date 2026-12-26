import { createReadStream } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { neutralizeStructuralTags } from "../context-engine/structural-tags.js";
import { redactSecrets } from "./redaction.js";

/**
 * Read-only view of this project's raw session logs.
 *
 * Notes and topic pages are what a model once believed; the log is what actually happened. Search
 * makes it the bottom layer of memory, and dreaming checks the layers above against it.
 */

export type TranscriptRole = "user" | "assistant" | "tool";

export interface TranscriptEntry {
  id: string;
  role: TranscriptRole;
  timestampMs: number;
  /** Redacted and tag-neutralized, so a quote copied from tool output can be matched against it. */
  text: string;
  /** False for text that only repeats memory or the model's own claims, which cannot prove either. */
  evidence: boolean;
}

export interface TranscriptSession {
  id: string;
  file: string;
  mtimeMs: number;
  entries: TranscriptEntry[];
}

export interface TranscriptHit {
  sessionId: string;
  entryId: string;
  role: TranscriptRole;
  timestampMs: number;
  snippet: string;
  score: number;
}

export interface TranscriptStoreOptions {
  sessionsDir: string;
  /** Only sessions started in this directory are visible. */
  cwd: string;
  /** Messages at or before `/memory forget` must stay forgotten even though the log keeps them. */
  forgottenThroughMs?: () => Promise<number | undefined>;
  /** The live session, whose content is already in context. */
  excludeSessionId?: string;
}

const MAX_SESSIONS = 60;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_CHARS = 20_000;
/** Reading memory back is not independent evidence for that memory. */
const MEMORY_TOOLS = new Set([
  "remember", "take_note", "search_memory", "get_memory", "search_transcripts", "read_transcript", "recall_output",
]);

function partsText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: { type?: string; text?: string; name?: string; arguments?: unknown }) => {
      if (part?.type === "text") return part.text ?? "";
      if (part?.type === "toolCall") return `[call ${part.name}] ${JSON.stringify(part.arguments ?? {})}`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function toEntry(raw: Record<string, unknown>): TranscriptEntry | undefined {
  if (raw.type !== "message" || typeof raw.id !== "string") return undefined;
  const message = raw.message as Record<string, unknown> | undefined;
  if (!message) return undefined;
  let role: TranscriptRole;
  let text: string;
  let evidence = true;
  if (message.role === "user") {
    role = "user";
    text = partsText(message.content);
  } else if (message.role === "assistant") {
    role = "assistant";
    text = partsText(message.content);
    evidence = false;
  } else if (message.role === "toolResult") {
    role = "tool";
    text = `[${String(message.toolName)}${message.isError ? " error" : ""}] ${partsText(message.content)}`;
    evidence = !MEMORY_TOOLS.has(String(message.toolName));
  } else if (message.role === "bashExecution") {
    role = "tool";
    text = `[bash] ${String(message.command ?? "")}\n${String(message.output ?? "")}`;
  } else {
    return undefined;
  }
  if (!text.trim()) return undefined;
  const timestampMs = Date.parse(String(raw.timestamp));
  return {
    id: raw.id,
    role,
    // An unreadable time sorts as oldest, so a forget cutoff hides the entry rather than leaking it.
    timestampMs: Number.isFinite(timestampMs) ? timestampMs : 0,
    // Redact before truncating: a cut through a credential would leave a fragment no rule matches.
    text: neutralizeStructuralTags(redactSecrets(text.trim()).content).slice(0, MAX_ENTRY_CHARS),
    evidence,
  };
}

function terms(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function snippetAround(text: string, wanted: readonly string[], size = 400): string {
  const lower = text.toLowerCase();
  const positions = wanted.map((term) => lower.indexOf(term)).filter((at) => at >= 0);
  const start = Math.max(0, (positions.length ? Math.min(...positions) : 0) - Math.floor(size / 4));
  const end = Math.min(text.length, start + size);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

export class TranscriptStore {
  readonly #cache = new Map<string, { key: string; session: TranscriptSession | undefined }>();

  constructor(readonly options: TranscriptStoreOptions) {}

  async #load(file: string): Promise<TranscriptSession | undefined> {
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile() || info.size > MAX_FILE_BYTES) return undefined;
    const key = `${info.mtimeMs}:${info.size}`;
    const cached = this.#cache.get(file);
    if (cached?.key === key) return cached.session;

    let session: TranscriptSession | undefined;
    const input = createReadStream(file, { encoding: "utf8" });
    try {
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        let raw: Record<string, unknown>;
        try {
          raw = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue; // A live session may be mid-write on its last line.
        }
        if (!session) {
          if (raw.type !== "session" || typeof raw.id !== "string") break;
          if (path.resolve(String(raw.cwd ?? "/")) !== path.resolve(this.options.cwd)) break;
          session = { id: raw.id, file, mtimeMs: info.mtimeMs, entries: [] };
          continue;
        }
        const entry = toEntry(raw);
        if (entry) session.entries.push(entry);
      }
    } finally {
      input.destroy();
    }
    this.#cache.set(file, { key, session });
    return session;
  }

  /** Newest first, without the live session and without anything the user asked to forget. */
  async sessions(): Promise<TranscriptSession[]> {
    const names = await readdir(this.options.sessionsDir).catch(() => [] as string[]);
    const files: Array<{ file: string; mtimeMs: number }> = [];
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(this.options.sessionsDir, name);
      if (!(await this.#belongs(file))) continue;
      const info = await stat(file).catch(() => undefined);
      if (info) files.push({ file, mtimeMs: info.mtimeMs });
    }
    files.sort((left, right) => right.mtimeMs - left.mtimeMs);
    const cutoff = await this.options.forgottenThroughMs?.();
    const sessions: TranscriptSession[] = [];
    for (const { file } of files.slice(0, MAX_SESSIONS)) {
      const session = await this.#load(file);
      if (!session || session.id === this.options.excludeSessionId) continue;
      const entries = cutoff === undefined
        ? session.entries
        : session.entries.filter((entry) => entry.timestampMs > cutoff);
      if (entries.length > 0) sessions.push({ ...session, entries });
    }
    return sessions;
  }

  /** Check the header alone, so other projects' logs neither get parsed nor use up the session cap. */
  async #belongs(file: string): Promise<boolean> {
    const handle = await open(file, "r").catch(() => undefined);
    if (!handle) return false;
    try {
      const buffer = Buffer.alloc(8_192);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const header = JSON.parse(buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0]!) as { cwd?: string };
      return path.resolve(String(header.cwd ?? "/")) === path.resolve(this.options.cwd);
    } catch {
      return false;
    } finally {
      await handle.close();
    }
  }

  async search(query: string, limit = 5): Promise<TranscriptHit[]> {
    const wanted = [...new Set(terms(query))];
    if (wanted.length === 0) return [];
    const candidates: Array<{ session: TranscriptSession; entry: TranscriptEntry; matched: string[] }> = [];
    const frequency = new Map<string, number>();
    let total = 0;
    for (const session of await this.sessions()) {
      for (const entry of session.entries) {
        total += 1;
        const lower = entry.text.toLowerCase();
        const matched = wanted.filter((term) => lower.includes(term));
        if (matched.length === 0) continue;
        for (const term of matched) frequency.set(term, (frequency.get(term) ?? 0) + 1);
        candidates.push({ session, entry, matched });
      }
    }
    return candidates
      .map(({ session, entry, matched }) => ({
        sessionId: session.id,
        entryId: entry.id,
        role: entry.role,
        timestampMs: entry.timestampMs,
        snippet: snippetAround(entry.text, matched),
        // Rare terms decide; what was observed outranks what the model said about it.
        score: matched.reduce((sum, term) => sum + Math.log(1 + total / frequency.get(term)!), 0)
          * (entry.evidence ? 1.25 : 1),
      }))
      .sort((left, right) => right.score - left.score || right.timestampMs - left.timestampMs)
      .slice(0, limit);
  }

  /** `session` may be a unique prefix, since that is what a model tends to copy. */
  async read(session: string, entryId: string, around = 0): Promise<{ sessionId: string; entries: TranscriptEntry[] } | undefined> {
    if (session.length < 6) return undefined;
    const matches = (await this.sessions()).filter((item) => item.id.startsWith(session));
    if (matches.length !== 1) return undefined;
    const at = matches[0]!.entries.findIndex((entry) => entry.id === entryId);
    if (at < 0) return undefined;
    return { sessionId: matches[0]!.id, entries: matches[0]!.entries.slice(Math.max(0, at - around), at + around + 1) };
  }
}
