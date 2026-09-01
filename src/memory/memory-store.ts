import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { withMemoryLock } from "./memory-lock.js";

/** Raised when a memory file changed between the read a caller based its work on and the write. */
export class MemoryConflictError extends Error {
  constructor(readonly file: string) {
    super(`Memory file changed since it was read: ${file}`);
    this.name = "MemoryConflictError";
  }
}

export function contentHash(content: string): string {
  return createHash("sha256").update(content.normalize("NFKC")).digest("hex");
}

export type MemoryScope = "global" | "workspace";

/** Scaffold files exist so users can find and edit memory; they are not fed back as prior knowledge. */
const SCAFFOLD_MAX_LENGTH = 500;
const SCAFFOLD_MARKERS = [
  "Auto-populated by memory consolidation",
  "Add project-specific knowledge here",
  "Add any cross-project preferences here",
];

const GLOBAL_SCAFFOLD = `# Global Memory

Cross-project preferences and stable facts about how you work.
Add any cross-project preferences here.
`;

const WORKSPACE_SCAFFOLD = `# Project Memory

Durable knowledge about this project.
Auto-populated by memory consolidation; edit freely.
Add project-specific knowledge here.
`;

export function isScaffold(content: string): boolean {
  const trimmed = content.trim();
  return trimmed.length < SCAFFOLD_MAX_LENGTH && SCAFFOLD_MARKERS.some((marker) => trimmed.includes(marker));
}

function workspaceKey(projectId: string): string {
  const digest = createHash("sha256").update(projectId).digest("hex").slice(0, 16);
  const base = path.basename(projectId).replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 32) || "project";
  return `${base}-${digest}`;
}

/**
 * Stable file identity for a session's note.
 *
 * The stem is derived only from the session id: a date component would change at midnight, so a
 * session resumed across it would fail to find its own note and start a second one. A digest suffix
 * keeps ids distinct after the readable prefix is truncated.
 */
function sessionStemFor(sessionId: string): string {
  const readable = sessionId.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 24);
  const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
  return `${readable}-${digest}`;
}

/** One atomic consolidation outcome: what to write, what to keep, and what to drop. */
export interface ConsolidationCommit {
  now: number;
  /** New curated document, guarded by the hash observed before the model call. */
  memory?: { content: string; expectedHash: string };
  /** Notes that must be unchanged since they were read, by stem. */
  expectedNoteHashes: Record<string, string>;
  /** Unread tails to write back, by stem. */
  remainders?: Record<string, string>;
  /** Fully consumed notes to delete. */
  removeStems?: string[];
  /** Notes the model judged not worth keeping. */
  declineStems?: string[];
  recordConsolidation: boolean;
}

export interface MemoryState {
  lastConsolidationMs?: number;
  lastAttemptMs?: number;
  /** Notes the model already judged not worth consolidating, mapped to when it decided that. */
  declinedStems?: Record<string, number>;
}

/**
 * Write via a temporary file, fsync, and rename.
 *
 * A crash mid-write must not leave a truncated memory document, and a reader in another process
 * must never observe a partial file.
 */
async function writeFileAtomic(file: string, content: string): Promise<void> {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temporary, "w", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
}

export interface SessionNote {
  stem: string;
  content: string;
  mtimeMs: number;
  /** Hash of the content as read, so a later commit can tell whether the note changed since. */
  hash: string;
}

/**
 * Markdown-backed memory storage.
 *
 * Curated knowledge lives in `MEMORY.md` per scope; flush output accumulates as per-session files
 * that consolidation later folds into the workspace document. Files are the source of truth so users
 * can read, edit, and delete memory with ordinary tools.
 */
export class MemoryStore {
  readonly #root: string;

  constructor(root: string, readonly projectId: string) {
    this.#root = root;
  }

  get globalDir(): string { return this.#root; }
  get workspaceDir(): string { return path.join(this.#root, workspaceKey(this.projectId)); }
  get sessionsDir(): string { return path.join(this.workspaceDir, "sessions"); }

  memoryFile(scope: MemoryScope): string {
    return path.join(scope === "global" ? this.globalDir : this.workspaceDir, "MEMORY.md");
  }

  async ensureScaffold(): Promise<void> {
    await mkdir(this.workspaceDir, { recursive: true });
    // Two runtimes can start together, so the existence check and the write must be one critical
    // section: otherwise a late scaffold can land on top of memory another process just wrote.
    await this.withLock(async () => {
      for (const [scope, body] of [["global", GLOBAL_SCAFFOLD], ["workspace", WORKSPACE_SCAFFOLD]] as const) {
        const file = this.memoryFile(scope);
        try {
          await stat(file);
        } catch {
          await writeFileAtomic(file, body);
        }
      }
    });
  }

  async readMemory(scope: MemoryScope): Promise<string> {
    try {
      return await readFile(this.memoryFile(scope), "utf8");
    } catch {
      return "";
    }
  }

  /** Returns curated memory, or an empty string when the file is still untouched scaffold. */
  async readCurated(scope: MemoryScope): Promise<string> {
    const content = await this.readMemory(scope);
    return isScaffold(content) ? "" : content.trim();
  }

  /**
   * Curated memory plus the file's real modification time.
   *
   * Packet scoring decays candidates by age, so a document must report when it was actually last
   * written; using load time would make a months-old file look freshly collected every turn.
   */
  async readCuratedDocument(scope: MemoryScope): Promise<{ content: string; modifiedAt: string } | undefined> {
    const content = await this.readCurated(scope);
    if (!content) return undefined;
    let modifiedAt = new Date().toISOString();
    try {
      modifiedAt = new Date((await stat(this.memoryFile(scope))).mtimeMs).toISOString();
    } catch {
      // Fall back to now; the document exists, so this only affects freshness scoring.
    }
    return { content, modifiedAt };
  }

  /**
   * Write a memory document atomically.
   *
   * `expectedHash` guards against losing a concurrent write: consolidation reads the document,
   * spends a model call, then writes back, and in that window the user or another process may have
   * edited the file. Passing the hash observed at read time turns that race into a detectable
   * conflict instead of a silent overwrite.
   */
  async writeMemory(scope: MemoryScope, content: string, expectedHash?: string): Promise<void> {
    const file = this.memoryFile(scope);
    await mkdir(path.dirname(file), { recursive: true });
    // The compare and the write must be one critical section, or two processes can both observe the
    // same hash and then overwrite each other.
    await this.withLock(async () => {
      if (expectedHash !== undefined) {
        const current = await this.readMemory(scope);
        if (contentHash(current) !== expectedHash) throw new MemoryConflictError(file);
      }
      await writeFileAtomic(file, `${content.trim()}\n`);
    });
  }

  /** Hash of a scope's document as it currently stands, for optimistic concurrency. */
  async memoryHash(scope: MemoryScope): Promise<string> {
    return contentHash(await this.readMemory(scope));
  }

  async appendMemory(scope: MemoryScope, content: string): Promise<void> {
    const file = this.memoryFile(scope);
    await mkdir(path.dirname(file), { recursive: true });
    await this.withLock(async () => {
      const raw = await this.readMemory(scope);
      const existing = isScaffold(raw) ? "" : raw.trim();
      const merged = existing ? `${existing}\n\n${content.trim()}` : content.trim();
      await writeFileAtomic(file, `${merged}\n`);
    });
  }

  async writeSessionNote(sessionId: string, content: string): Promise<string> {
    await mkdir(this.sessionsDir, { recursive: true });
    const stem = this.sessionStem(sessionId);
    const file = path.join(this.sessionsDir, `${stem}.md`);
    await this.withLock(async () => {
      let existing = "";
      try {
        existing = await readFile(file, "utf8");
      } catch {
        existing = "";
      }
      const merged = existing.trim() ? `${existing.trim()}\n\n${content.trim()}` : content.trim();
      await writeFileAtomic(file, `${merged}\n`);
      // New content means a previous "not worth keeping" verdict no longer covers this note.
      await this.#clearDeclinedLocked([stem]);
    });
    return stem;
  }

  /**
   * The note already written for this session, if any.
   *
   * Delta flushes tell the model what has been captured so far. That state lives in the note file,
   * not in extension memory, so resuming a session or restarting the process does not re-extract
   * everything the previous flush already recorded.
   */
  async readSessionNote(sessionId: string): Promise<string | undefined> {
    try {
      const content = await readFile(path.join(this.sessionsDir, `${this.sessionStem(sessionId)}.md`), "utf8");
      return content.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** Raw note content and hash, without the listing pass. */
  async readNoteState(stem: string): Promise<{ content: string; hash: string } | undefined> {
    try {
      const content = await readFile(path.join(this.sessionsDir, `${stem}.md`), "utf8");
      return { content, hash: contentHash(content) };
    } catch {
      return undefined;
    }
  }

  /**
   * Apply a consolidation result as one atomic step.
   *
   * The model call happens outside the lock, and a live session can append to its note in that
   * window. Committing therefore re-verifies every file the commit would overwrite or delete, and
   * abandons the whole commit on any mismatch: a note whose tail arrived late must not be deleted
   * along with the part the model actually read.
   */
  async commitConsolidation(commit: ConsolidationCommit): Promise<"committed" | "conflict"> {
    return this.withLock(async () => {
      if (commit.memory && contentHash(await this.readMemory("workspace")) !== commit.memory.expectedHash) {
        return "conflict";
      }
      for (const [stem, expected] of Object.entries(commit.expectedNoteHashes)) {
        const current = await this.readNoteState(stem);
        if (!current || current.hash !== expected) return "conflict";
      }

      if (commit.memory) {
        const file = this.memoryFile("workspace");
        await mkdir(path.dirname(file), { recursive: true });
        await writeFileAtomic(file, `${commit.memory.content.trim()}\n`);
      }
      // Write the unread tail back before removing anything, so a crash cannot lose it.
      for (const [stem, remainder] of Object.entries(commit.remainders ?? {})) {
        await writeFileAtomic(path.join(this.sessionsDir, `${stem}.md`), `${remainder.trim()}\n`);
      }
      for (const stem of commit.removeStems ?? []) {
        await rm(path.join(this.sessionsDir, `${stem}.md`), { force: true });
      }

      const state = await this.readState();
      const declined = { ...(state.declinedStems ?? {}) };
      // A rewritten remainder is new content, so any earlier verdict no longer describes it.
      for (const stem of Object.keys(commit.remainders ?? {})) delete declined[stem];
      for (const stem of commit.declineStems ?? []) declined[stem] = commit.now;
      for (const stem of commit.removeStems ?? []) delete declined[stem];
      const next: MemoryState = { ...state, declinedStems: declined };
      if (commit.recordConsolidation) next.lastConsolidationMs = commit.now;
      else next.lastAttemptMs = commit.now;
      await mkdir(this.workspaceDir, { recursive: true });
      await writeFileAtomic(this.statePath, `${JSON.stringify(next, null, 2)}\n`);
      return "committed";
    });
  }

  /**
   * Forget that a note was declined.
   *
   * A note the model judged not worth keeping can later gain content worth keeping; without this the
   * stem would be excluded from consolidation forever.
   */
  async clearDeclined(stems: readonly string[]): Promise<void> {
    await this.withLock(() => this.#clearDeclinedLocked(stems));
  }

  async #clearDeclinedLocked(stems: readonly string[]): Promise<void> {
    const state = await this.readState();
    if (!state.declinedStems) return;
    const declined = { ...state.declinedStems };
    let changed = false;
    for (const stem of stems) {
      if (declined[stem] !== undefined) { delete declined[stem]; changed = true; }
    }
    if (!changed) return;
    await mkdir(this.workspaceDir, { recursive: true });
    await writeFileAtomic(this.statePath, `${JSON.stringify({ ...state, declinedStems: declined }, null, 2)}\n`);
  }

  async listSessionNotes(): Promise<SessionNote[]> {
    let entries: string[];
    try {
      entries = await readdir(this.sessionsDir);
    } catch {
      return [];
    }
    const notes: SessionNote[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".md")) continue;
      const file = path.join(this.sessionsDir, entry);
      try {
        const [info, content] = await Promise.all([stat(file), readFile(file, "utf8")]);
        if (!info.isFile()) continue;
        notes.push({ stem: entry.slice(0, -3), content, mtimeMs: info.mtimeMs, hash: contentHash(content) });
      } catch {
        continue;
      }
    }
    return notes.sort((left, right) => left.mtimeMs - right.mtimeMs);
  }

  sessionStem(sessionId: string): string { return sessionStemFor(sessionId); }

  get statePath(): string { return path.join(this.workspaceDir, "state.json"); }

  /** One lock per store root serializes every memory mutation, across scopes and processes. */
  get lockPath(): string { return path.join(this.#root, ".lock"); }

  /** Run a read-modify-write sequence with exclusive access to this store's files. */
  async withLock<T>(work: () => Promise<T>): Promise<T> {
    return withMemoryLock(this.lockPath, work);
  }

  /** Timestamp of the last consolidation, used to keep the pass low-frequency across restarts. */
  async readLastConsolidation(): Promise<number | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.statePath, "utf8")) as { lastConsolidationMs?: number };
      return typeof parsed.lastConsolidationMs === "number" ? parsed.lastConsolidationMs : undefined;
    } catch {
      return undefined;
    }
  }

  async writeLastConsolidation(timestamp: number): Promise<void> {
    await mkdir(this.workspaceDir, { recursive: true });
    await this.withLock(async () => {
      const state = { ...(await this.readState()), lastConsolidationMs: timestamp };
      await writeFileAtomic(this.statePath, `${JSON.stringify(state, null, 2)}\n`);
    });
  }

  async readState(): Promise<MemoryState> {
    try {
      const parsed = JSON.parse(await readFile(this.statePath, "utf8")) as MemoryState;
      return typeof parsed === "object" && parsed ? parsed : {};
    } catch {
      return {};
    }
  }

  /**
   * Record that consolidation ran but produced nothing worth keeping.
   *
   * Without this the same notes would clear the gate on every startup and pay for the same
   * negative answer indefinitely.
   */
  async writeConsolidationAttempt(timestamp: number, stems: readonly string[]): Promise<void> {
    await mkdir(this.workspaceDir, { recursive: true });
    await this.withLock(async () => {
      const state = await this.readState();
      const declined = { ...(state.declinedStems ?? {}) };
      for (const stem of stems) declined[stem] = timestamp;
      await writeFileAtomic(this.statePath, `${JSON.stringify({ ...state, lastAttemptMs: timestamp, declinedStems: declined }, null, 2)}\n`);
    });
  }

  async removeSessionNotes(stems: readonly string[]): Promise<void> {
    for (const stem of stems) {
      await rm(path.join(this.sessionsDir, `${stem}.md`), { force: true });
    }
  }
}
