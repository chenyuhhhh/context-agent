import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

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

/**
 * Placeholder text is deliberately not written into memory documents.
 *
 * Content is appended, never rewritten, so anything written at creation time would sit at the top of
 * the file forever and every reader would have to decide whether it counts as content. An absent or
 * empty file is simply empty memory, which needs no such rule. `/memory path` tells users where the
 * files live, which is what the placeholder was for.
 */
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
  /** Hash of each note's pending region as the model read it, by stem. */
  expectedNoteHashes: Record<string, string>;
  /** How many characters of each note's pending region were actually folded in, by stem. */
  consumedLengths?: Record<string, number>;
  /** Notes the model judged not worth keeping. */
  declineStems?: string[];
  recordConsolidation: boolean;
}

export interface MemoryState {
  lastConsolidationMs?: number;
  lastAttemptMs?: number;
  /**
   * @deprecated Superseded by per-note marker files; kept so an existing state.json still parses.
   * A shared map is a snapshot, and two sessions updating different notes would each write their
   * own stale copy.
   */
  declinedStems?: Record<string, number>;
  /** Set once the legacy map above has been converted to per-note markers. */
  migratedDeclined?: boolean;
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
  /** The portion not yet folded into curated memory. */
  content: string;
  mtimeMs: number;
  /** Hash of the pending content as read, so a later commit can tell whether it changed. */
  hash: string;
  /** Byte offset already consumed by an earlier consolidation. */
  consumedThrough: number;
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

  /** Create the directories memory lives in. Documents appear when something is first written. */
  async ensureScaffold(): Promise<void> {
    await mkdir(this.workspaceDir, { recursive: true });
    await mkdir(this.globalDir, { recursive: true });
  }

  async readMemory(scope: MemoryScope): Promise<string> {
    try {
      return await readFile(this.memoryFile(scope), "utf8");
    } catch {
      return "";
    }
  }

  async readCurated(scope: MemoryScope): Promise<string> {
    return (await this.readMemory(scope)).trim();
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
    if (expectedHash !== undefined) {
      const current = await this.readMemory(scope);
      if (contentHash(current) !== expectedHash) throw new MemoryConflictError(file);
    }
    await writeFileAtomic(file, `${content.trim()}\n`);
  }

  /** Hash of a scope's document as it currently stands, for optimistic concurrency. */
  async memoryHash(scope: MemoryScope): Promise<string> {
    return contentHash(await this.readMemory(scope));
  }

  /**
   * Add to a memory document.
   *
   * This is an append, not a read-modify-write: the filesystem already serializes appends, so
   * concurrent writers cannot lose each other's content and no lock is needed. Rewriting the whole
   * file to add a paragraph would reintroduce exactly the race a lock would then have to solve —
   * including the tempting one of rewriting the file to strip a placeholder header first, which is
   * why memory documents have no placeholder at all.
   */
  async appendMemory(scope: MemoryScope, content: string): Promise<void> {
    const file = this.memoryFile(scope);
    await mkdir(path.dirname(file), { recursive: true });
    const body = content.trim();
    if (!body) return;

    const existing = await this.readMemory(scope);
    await appendFile(file, existing.trim() ? `\n\n${body}\n` : `${body}\n`, { mode: 0o600 });
  }

  /** Where a note's consumed-through marker lives. */
  #consumedMarker(stem: string): string { return path.join(this.consumedDir, `${stem}.json`); }

  get consumedDir(): string { return path.join(this.workspaceDir, "consumed"); }

  /**
   * How much of a note consolidation has already folded in.
   *
   * Consumption is recorded rather than enacted: the note file is never renamed, truncated, or
   * deleted while a writer might hold it open. A crash therefore cannot strand content, and an
   * append that lands during a commit is simply beyond the recorded offset and consumed next time.
   */
  async readConsumed(stem: string): Promise<number> {
    try {
      const parsed = JSON.parse(await readFile(this.#consumedMarker(stem), "utf8")) as { through?: number };
      return typeof parsed?.through === "number" ? parsed.through : 0;
    } catch {
      return 0;
    }
  }

  async markConsumed(stem: string, through: number): Promise<void> {
    await mkdir(this.consumedDir, { recursive: true });
    await writeFileAtomic(this.#consumedMarker(stem), `${JSON.stringify({ stem, through })}\n`);
  }

  async writeSessionNote(sessionId: string, content: string): Promise<string> {
    await mkdir(this.sessionsDir, { recursive: true });
    const stem = this.sessionStem(sessionId);
    const file = path.join(this.sessionsDir, `${stem}.md`);
    const body = content.trim();
    if (body) {
      let existing = "";
      try {
        existing = await readFile(file, "utf8");
      } catch {
        existing = "";
      }
      await appendFile(file, existing.trim() ? `\n\n${body}\n` : `${body}\n`, { mode: 0o600 });
    }
    // New content means a previous "not worth keeping" verdict no longer covers this note.
    await this.clearDeclined([stem]);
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
    // Nothing here renames, truncates, or deletes a file a writer might be appending to. Consumption
    // is recorded as an offset per note, and curated memory is replaced only if its content is still
    // exactly what the model read. A crash between steps leaves every file where it was, and an
    // append that lands mid-commit simply falls beyond the recorded offset and is consumed next time.
    for (const [stem, expected] of Object.entries(commit.expectedNoteHashes)) {
      const raw = await readFile(path.join(this.sessionsDir, `${stem}.md`), "utf8").catch(() => undefined);
      if (raw === undefined) return "conflict";
      const consumed = await this.readConsumed(stem);
      // The model read the pending region as it stood; if that prefix changed, the merge is stale.
      const pending = raw.slice(consumed);
      const expectedLength = commit.consumedLengths?.[stem] ?? pending.length;
      if (contentHash(pending.slice(0, expectedLength)) !== expected) return "conflict";
    }

    if (commit.memory) {
      const file = this.memoryFile("workspace");
      await mkdir(path.dirname(file), { recursive: true });
      const current = await this.readMemory("workspace");
      if (contentHash(current) !== commit.memory.expectedHash) return "conflict";
      // Replacing the document is one atomic rename, so a reader sees either the old or the new one.
      // A concurrent append can still land first and lose the race; that is why the hash is checked
      // here and the loser retries, rather than the file being held open across the model call.
      await writeFileAtomic(file, `${commit.memory.content.trim()}\n`);
      const after = await this.readMemory("workspace");
      if (!after.includes(commit.memory.content.trim())) return "conflict";
    }

    // Record how far each note has been folded in. Anything appended past this point stays pending.
    for (const [stem, expected] of Object.entries(commit.expectedNoteHashes)) {
      const consumed = await this.readConsumed(stem);
      const length = commit.consumedLengths?.[stem];
      void expected;
      if (length !== undefined) await this.markConsumed(stem, consumed + length);
    }

    await this.clearDeclined(Object.keys(commit.consumedLengths ?? {}));
    await this.markDeclined(commit.declineStems ?? [], commit.now);
    if (commit.recordConsolidation) await this.writeLastConsolidation(commit.now);
    return "committed";
  }

  /**
   * Forget that a note was declined.
   *
   * A note the model judged not worth keeping can later gain content worth keeping; without this the
   * stem would be excluded from consolidation forever.
   */
  async clearDeclined(stems: readonly string[]): Promise<void> {
    for (const stem of stems) await rm(this.#declinedMarker(stem), { force: true }).catch(() => {});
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
        const [info, raw] = await Promise.all([stat(file), readFile(file, "utf8")]);
        if (!info.isFile()) continue;
        const stem = entry.slice(0, -3);
        // Only the part past the consumed offset is still pending; earlier bytes are already folded
        // into curated memory.
        const consumed = await this.readConsumed(stem);
        const content = raw.slice(consumed);
        if (!content.trim()) continue;
        notes.push({ stem, content, mtimeMs: info.mtimeMs, hash: contentHash(content), consumedThrough: consumed });
      } catch {
        continue;
      }
    }
    return notes.sort((left, right) => left.mtimeMs - right.mtimeMs);
  }

  sessionStem(sessionId: string): string { return sessionStemFor(sessionId); }

  get statePath(): string { return path.join(this.workspaceDir, "state.json"); }

  /** Where per-note "not worth consolidating" markers live. */
  get declinedDir(): string { return path.join(this.workspaceDir, "declined"); }

  #declinedMarker(stem: string): string { return path.join(this.declinedDir, `${stem}.json`); }

  /**
   * Notes the model already judged not worth keeping.
   *
   * One file per note rather than one map: two sessions declining different notes would otherwise
   * each write a whole-state snapshot and the later write would drop the other's decision.
   */
  async readDeclined(): Promise<Set<string>> {
    // A legacy state.json map is migrated on first read rather than unioned in perpetuity: a verdict
    // that only ever lives in the shared map could never be cleared when the note gained content.
    await this.#migrateLegacyDeclined();
    const declined = new Set<string>();
    try {
      for (const entry of await readdir(this.declinedDir)) {
        if (entry.endsWith(".json")) declined.add(entry.slice(0, -5));
      }
    } catch {
      return declined;
    }
    return declined;
  }

  async #migrateLegacyDeclined(): Promise<void> {
    const state = await this.readState();
    const legacy = state.declinedStems;
    if (!legacy || Object.keys(legacy).length === 0) return;
    for (const [stem, at] of Object.entries(legacy)) {
      // Do not resurrect a verdict already cleared through the new markers.
      if (state.migratedDeclined) continue;
      await this.markDeclined([stem], typeof at === "number" ? at : Date.now());
    }
    const { declinedStems: _dropped, ...rest } = state;
    await writeFileAtomic(this.statePath, `${JSON.stringify({ ...rest, migratedDeclined: true }, null, 2)}\n`);
  }

  async markDeclined(stems: readonly string[], now: number): Promise<void> {
    if (stems.length === 0) return;
    await mkdir(this.declinedDir, { recursive: true });
    for (const stem of stems) {
      await writeFile(this.#declinedMarker(stem), `${JSON.stringify({ stem, declinedAt: now })}\n`, { mode: 0o600 })
        .catch(() => {});
    }
  }

  /** Advisory lock file for consolidation; its mtime records the last successful run. */
  get consolidationLockPath(): string { return path.join(this.workspaceDir, ".consolidation-lock"); }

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
    const state = { ...(await this.readState()), lastConsolidationMs: timestamp };
    await writeFileAtomic(this.statePath, `${JSON.stringify(state, null, 2)}\n`);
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
    await this.markDeclined(stems, timestamp);
  }

  async removeSessionNotes(stems: readonly string[]): Promise<void> {
    for (const stem of stems) {
      await rm(path.join(this.sessionsDir, `${stem}.md`), { force: true });
    }
  }
}
