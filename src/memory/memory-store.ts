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
  /**
   * @deprecated Superseded by per-note marker files; kept so an existing state.json still parses.
   * A shared map is a snapshot, and two sessions updating different notes would each write their
   * own stale copy.
   */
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
    {
      // Claim every note this commit consumes by moving it aside. `rename` is atomic and takes
      // whatever the file holds *now*, so a concurrent append is carried along rather than being
      // read past: the hash of what was actually claimed then tells us whether it is what the model
      // read. Checking first and deleting afterwards can never be safe, because an append landing
      // between the two is invisible to the check and destroyed by the delete.
      const claimed = new Map<string, { path: string; content: string }>();
      const restore = async (): Promise<void> => {
        for (const [stem, entry] of claimed) {
          await rename(entry.path, path.join(this.sessionsDir, `${stem}.md`)).catch(() => {});
        }
      };

      for (const [stem, expected] of Object.entries(commit.expectedNoteHashes)) {
        const source = path.join(this.sessionsDir, `${stem}.md`);
        const staged = path.join(this.sessionsDir, `.${stem}.${randomBytes(6).toString("hex")}.claimed`);
        try {
          await rename(source, staged);
        } catch {
          await restore();
          return "conflict";
        }
        const content = await readFile(staged, "utf8").catch(() => "");
        claimed.set(stem, { path: staged, content });
        if (contentHash(content) !== expected) {
          // Someone appended after the model read this note; put everything back untouched.
          await restore();
          return "conflict";
        }
      }

      if (commit.memory) {
        const file = this.memoryFile("workspace");
        await mkdir(path.dirname(file), { recursive: true });
        // Same reasoning for the curated document, which is appended to as well.
        const staged = `${file}.${randomBytes(6).toString("hex")}.claimed`;
        let observed = "";
        try {
          await rename(file, staged);
          observed = await readFile(staged, "utf8").catch(() => "");
        } catch {
          observed = "";
        }
        if (contentHash(observed) !== commit.memory.expectedHash) {
          if (observed) await rename(staged, file).catch(() => {});
          await restore();
          return "conflict";
        }
        // An append can recreate the file in the window between claiming it and writing the merged
        // document. Anything that appeared there is content this commit never saw, so it is carried
        // over rather than overwritten.
        const raced = await readFile(file, "utf8").catch(() => "");
        const merged = raced.trim()
          ? `${commit.memory.content.trim()}\n\n${raced.trim()}`
          : commit.memory.content.trim();
        await writeFileAtomic(file, `${merged}\n`);
        await rm(staged, { force: true }).catch(() => {});
      }

      // Write the unread tail back before discarding claims, so a crash cannot lose it.
      for (const [stem, remainder] of Object.entries(commit.remainders ?? {})) {
        await writeFileAtomic(path.join(this.sessionsDir, `${stem}.md`), `${remainder.trim()}\n`);
      }
      // Claimed notes that were fully consumed are dropped, but an append may have recreated the
      // note after it was claimed; that content is unseen by this commit and must survive.
      for (const [stem, entry] of claimed) {
        const live = path.join(this.sessionsDir, `${stem}.md`);
        if (commit.removeStems?.includes(stem) || commit.remainders?.[stem] !== undefined) {
          if (commit.removeStems?.includes(stem)) {
            const raced = await readFile(live, "utf8").catch(() => "");
            if (raced.trim()) await writeFileAtomic(live, `${raced.trim()}\n`);
          }
          await rm(entry.path, { force: true }).catch(() => {});
        } else {
          await rename(entry.path, live).catch(() => {});
        }
      }

      // A rewritten remainder is new content, so any earlier verdict no longer describes it, and a
      // consumed note has no verdict to keep. Each is its own file, so these cannot clobber a
      // decision another session made about a different note.
      await this.clearDeclined([...Object.keys(commit.remainders ?? {}), ...(commit.removeStems ?? [])]);
      await this.markDeclined(commit.declineStems ?? [], commit.now);
      if (commit.recordConsolidation) await this.writeLastConsolidation(commit.now);
      return "committed";
    }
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
    const declined = new Set<string>();
    let entries: string[];
    try {
      entries = await readdir(this.declinedDir);
    } catch {
      // Fall back to a legacy state.json map so existing installs keep their verdicts.
      const legacy = (await this.readState()).declinedStems;
      return new Set(Object.keys(legacy ?? {}));
    }
    for (const entry of entries) {
      if (entry.endsWith(".json")) declined.add(entry.slice(0, -5));
    }
    for (const stem of Object.keys((await this.readState()).declinedStems ?? {})) declined.add(stem);
    return declined;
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
