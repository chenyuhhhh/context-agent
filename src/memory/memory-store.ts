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
  /** Epoch observed when this consolidation began; a forget since then invalidates it. */
  epoch?: number;
  /** New curated document, guarded by the hash observed before the model call. */
  memory?: { content: string; expectedHash: string };
  /** Absolute range of the append log this consolidation read, and a hash of exactly that text. */
  foldedAppendsThrough?: number;
  foldedAppendsFrom?: number;
  foldedAppendsHash?: string;
  /** Hash of each note's pending region as the model read it, by stem. */
  expectedNoteHashes: Record<string, string>;
  /**
   * Absolute offsets, by stem: where the model started reading, and where it read to.
   *
   * Absolute rather than a length added to whatever the offset happens to be at write time — a
   * duplicate run would otherwise advance past content no model ever saw.
   */
  consumedFrom?: Record<string, number>;
  consumedTo?: Record<string, number>;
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

/** Everything needed to finish a commit whose process died after publishing its revision. */
interface GenerationRecord {
  revision: number;
  baseHash: string;
  content: string;
  consumedTo: Record<string, number>;
  appendsTo?: number;
  recordConsolidation: boolean;
  now: number;
}

/** Pseudo-stem tracking how much of the workspace append log consolidation has folded in. */
const APPENDS_STEM = "__appends__";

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

  /** Where appends land. Only ever appended to, never replaced. */
  memoryFile(scope: MemoryScope): string {
    return path.join(scope === "global" ? this.globalDir : this.workspaceDir, "MEMORY.md");
  }

  /** Where consolidation writes. Only ever replaced, never appended to. */
  get consolidatedFile(): string { return path.join(this.workspaceDir, "CONSOLIDATED.md"); }

  /**
   * Published consolidation generations, each named for the document it succeeds.
   *
   * Creating one exclusively is what decides a race between duplicate runs, and a loser's output is
   * kept here rather than discarded, so no work disappears without a trace.
   */
  get generationsDir(): string { return path.join(this.workspaceDir, "generations"); }

  #generationFile(revision: number): string {
    return path.join(this.generationsDir, `${String(revision).padStart(9, "0")}.json`);
  }

  async #latestRevision(): Promise<number> {
    try {
      const entries = await readdir(this.generationsDir);
      let latest = 0;
      for (const entry of entries) {
        if (!entry.endsWith(".json")) continue;
        const value = Number.parseInt(entry.slice(0, -5), 10);
        if (Number.isInteger(value) && value > latest) latest = value;
      }
      return latest;
    } catch {
      return 0;
    }
  }

  async #readGeneration(revision: number): Promise<GenerationRecord | undefined> {
    try {
      return JSON.parse(await readFile(this.#generationFile(revision), "utf8")) as GenerationRecord;
    } catch {
      return undefined;
    }
  }

  /**
   * Finish a commit that was interrupted after its generation was published.
   *
   * The record carries everything the rest of the commit needs, so a run that died between claiming
   * a revision and replacing the canonical document can be completed rather than leaving memory a
   * revision behind forever.
   */
  async recoverGenerations(): Promise<number> {
    const latest = await this.#latestRevision();
    if (latest === 0) return 0;
    const record = await this.#readGeneration(latest);
    if (!record) return 0;
    if (contentHash(await this.readConsolidated()) !== record.baseHash) return 0;

    await writeFileAtomic(this.consolidatedFile, `${record.content}\n`);
    if (record.appendsTo !== undefined) await this.markConsumed(APPENDS_STEM, record.appendsTo);
    for (const [stem, to] of Object.entries(record.consumedTo)) {
      if (await this.readConsumed(stem) < to) await this.markConsumed(stem, to);
    }
    if (record.recordConsolidation) await this.writeLastConsolidation(record.now);
    return latest;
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

  /**
   * The document as a reader should see it.
   *
   * Consolidated knowledge first, then whatever has been appended since it was produced. The two
   * live in separate files because one is replaced wholesale and the other is only appended to;
   * combining them on read is what lets each keep the write pattern that makes it safe.
   */
  async readCurated(scope: MemoryScope): Promise<string> {
    const appended = (await this.readMemory(scope)).trim();
    if (scope === "global") return appended;
    const consolidated = (await readFile(this.consolidatedFile, "utf8").catch(() => "")).trim();
    const pendingAppends = appended.slice(await this.readConsumed(APPENDS_STEM)).trim();
    if (!consolidated) return pendingAppends;
    return pendingAppends ? `${consolidated}\n\n${pendingAppends}` : consolidated;
  }

  /** Hash of the consolidated document, for a commit to check it has not moved underneath. */
  async consolidatedHash(): Promise<string> {
    return contentHash((await this.readConsolidated()).trim());
  }

  async readConsolidated(): Promise<string> {
    return (await readFile(this.consolidatedFile, "utf8").catch(() => "")).trim();
  }

  /** Append-log text not yet folded into the consolidated document, with its absolute start. */
  async readPendingAppends(): Promise<{ content: string; from: number }> {
    const raw = await this.readMemory("workspace");
    const from = await this.readConsumed(APPENDS_STEM);
    return { content: raw.slice(from), from };
  }

  /** Length of the append log, so a commit can record how much of it it folded in. */
  async appendedLength(): Promise<number> {
    return (await this.readMemory("workspace")).length;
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
    // The document a reader sees is assembled from up to two files, so its age is the newer of
    // them: scoring by the append log alone would make a freshly consolidated document look stale,
    // and an absent log would make an old one look new every turn.
    let newest = 0;
    for (const file of scope === "global" ? [this.memoryFile(scope)] : [this.memoryFile(scope), this.consolidatedFile]) {
      try {
        newest = Math.max(newest, (await stat(file)).mtimeMs);
      } catch {
        continue;
      }
    }
    const modifiedAt = new Date(newest > 0 ? newest : Date.now()).toISOString();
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
  /**
   * Erase a scope's memory.
   *
   * Clearing the append log alone would leave the consolidated document readable, leave session
   * notes to be folded back in, and leave a consumed offset that hides everything written next. A
   * user-visible forget has to remove every place the content can come back from.
   */
  async forget(scope: MemoryScope): Promise<void> {
    // Bump the epoch first. A consolidation already running cannot be called back, so instead its
    // commit checks the epoch it started under and refuses to publish into a newer one — otherwise
    // work in flight republishes exactly the content the user asked to erase.
    if (scope === "workspace") await this.#bumpEpoch();
    await rm(this.memoryFile(scope), { force: true }).catch(() => {});
    if (scope === "global") return;
    await rm(this.consolidatedFile, { force: true }).catch(() => {});
    await rm(this.generationsDir, { recursive: true, force: true }).catch(() => {});
    await rm(this.sessionsDir, { recursive: true, force: true }).catch(() => {});
    await rm(this.consumedDir, { recursive: true, force: true }).catch(() => {});
    await rm(this.declinedDir, { recursive: true, force: true }).catch(() => {});
    await rm(this.statePath, { force: true }).catch(() => {});
  }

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
    let through = 0;
    let recordedPrefix: string | undefined;
    try {
      const parsed = JSON.parse(await readFile(this.#consumedMarker(stem), "utf8")) as
        { through?: number; prefix?: string };
      if (typeof parsed?.through !== "number") return 0;
      through = parsed.through;
      recordedPrefix = typeof parsed.prefix === "string" ? parsed.prefix : undefined;
    } catch {
      return 0;
    }
    if (through === 0) return 0;

    // An offset only means anything against the file it was measured on. If that file was deleted,
    // truncated, or recreated under the same session id, the offset would slice into unrelated
    // content and hide all of it, so it resets instead.
    const raw = await this.#rawForStem(stem);
    if (raw === undefined || raw.length < through) return 0;
    // A marker written before offsets carried an identity cannot be verified, and an unverifiable
    // offset that silently hides content is worse than re-reading it, so it is adopted once against
    // the current file and thereafter checked like any other.
    if (recordedPrefix === undefined) {
      await this.markConsumed(stem, through);
      return through;
    }
    if (contentHash(raw.slice(0, through)) !== recordedPrefix) return 0;
    return through;
  }

  async markConsumed(stem: string, through: number): Promise<void> {
    await mkdir(this.consumedDir, { recursive: true });
    const raw = await this.#rawForStem(stem);
    const prefix = raw === undefined ? undefined : contentHash(raw.slice(0, through));
    await writeFileAtomic(this.#consumedMarker(stem),
      `${JSON.stringify({ stem, through, ...(prefix ? { prefix } : {}) })}\n`);
  }

  /** The file an offset for `stem` is measured against. */
  async #rawForStem(stem: string): Promise<string | undefined> {
    if (stem === APPENDS_STEM) return this.readMemory("workspace");
    return readFile(path.join(this.sessionsDir, `${stem}.md`), "utf8").catch(() => undefined);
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
    // Refuse to publish across a forget: this work was derived from content the user has erased.
    if (commit.epoch !== undefined && commit.epoch !== await this.readEpoch()) return "conflict";

    // Nothing here renames, truncates, or deletes a file a writer might be appending to. Consumption
    // is recorded as an offset per note, and curated memory is replaced only if its content is still
    // exactly what the model read. A crash between steps leaves every file where it was, and an
    // append that lands mid-commit simply falls beyond the recorded offset and is consumed next time.
    for (const [stem, expected] of Object.entries(commit.expectedNoteHashes)) {
      const raw = await readFile(path.join(this.sessionsDir, `${stem}.md`), "utf8").catch(() => undefined);
      if (raw === undefined) return "conflict";
      const from = commit.consumedFrom?.[stem] ?? 0;
      const to = commit.consumedTo?.[stem] ?? raw.length;
      const current = await this.readConsumed(stem);
      // Already past this region: a duplicate run of the same work, which is a no-op rather than a
      // failure — but it must not advance the offset again.
      if (current >= to) continue;
      // The caller may start past the stored offset because separator whitespace between records is
      // skipped rather than consumed. Starting before it would mean re-reading consumed content.
      if (from < current) return "conflict";
      // The exact region the model read must still be exactly what it read.
      if (contentHash(raw.slice(from, to)) !== expected) return "conflict";
    }

    if (commit.memory) {
      // Curated memory is written to its own file, never to the one appends go to. Replacing a file
      // that is simultaneously an append target cannot be made safe: a hash check followed by a
      // rename is not a compare-and-swap, so an append landing between them is silently discarded.
      // Splitting the two means consolidation replaces only what it owns, and appends are never in
      // the path it overwrites.
      //
      // Two consolidations replacing it still need an actual compare-and-swap: the advisory lock
      // permits duplicates, and check-then-rename lets both commit. The winner is decided by
      // exclusively creating the next revision number — monotonic rather than keyed on the
      // predecessor's content, which would wedge the base forever if a run published identical text
      // or died before replacing the canonical file.
      await mkdir(this.generationsDir, { recursive: true });
      const revision = (await this.#latestRevision()) + 1;
      const record: GenerationRecord = {
        revision,
        baseHash: commit.memory.expectedHash,
        content: commit.memory.content.trim(),
        consumedTo: commit.consumedTo ?? {},
        appendsTo: commit.foldedAppendsThrough,
        recordConsolidation: commit.recordConsolidation,
        now: commit.now,
      };
      // Exclusive create claims the revision; the record is complete before anyone can read it,
      // because no other writer can open this path.
      const target = this.#generationFile(revision);
      const handle = await open(target, "wx", 0o600).catch(() => undefined);
      if (!handle) return "conflict";
      try {
        await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      const file = this.consolidatedFile;
      await mkdir(path.dirname(file), { recursive: true });
      const current = await this.readConsolidated();
      if (contentHash(current) !== commit.memory.expectedHash) {
        // Another revision published first; this record stays as the durable trace of the attempt.
        return "conflict";
      }
      // Re-check the epoch here, not only on entry: writing the record can take long enough for a
      // forget to happen in between, and publishing then would restore what the user just erased.
      if (commit.epoch !== undefined && commit.epoch !== await this.readEpoch()) return "conflict";
      await writeFileAtomic(file, `${commit.memory.content.trim()}\n`);
      // Only the exact text the model read may be retired. Without checking it, a log the user
      // replaced during the model call would have the offset applied to unrelated content, hiding
      // the replacement.
      if (commit.foldedAppendsThrough !== undefined) {
        const raw = await this.readMemory("workspace");
        const from = commit.foldedAppendsFrom ?? 0;
        const observed = raw.slice(from, commit.foldedAppendsThrough);
        const matches = commit.foldedAppendsHash === undefined
          || contentHash(observed) === commit.foldedAppendsHash;
        if (matches) await this.markConsumed(APPENDS_STEM, commit.foldedAppendsThrough);
      }
    }

    // Record how far each note has been folded in, as the absolute offset the model read to.
    // Re-deriving it from the current offset would let a duplicate run add the same length twice.
    for (const stem of Object.keys(commit.expectedNoteHashes)) {
      const to = commit.consumedTo?.[stem];
      if (to === undefined) continue;
      if (await this.readConsumed(stem) < to) await this.markConsumed(stem, to);
    }

    await this.clearDeclined(Object.keys(commit.consumedTo ?? {}));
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
    // Migrate first: a verdict still living only in the legacy map has no marker to delete, and
    // would otherwise be migrated back into one on the next read and exclude the new content.
    await this.#migrateLegacyDeclined();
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
        // into curated memory. Leading separator whitespace is skipped by moving the offset rather
        // than by trimming the string, so every offset and hash refers to the same substring.
        const recorded = await this.readConsumed(stem);
        const leading = raw.slice(recorded).length - raw.slice(recorded).trimStart().length;
        const consumed = recorded + leading;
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

  get epochPath(): string { return path.join(this.workspaceDir, "epoch.json"); }

  /**
   * Monotonic counter incremented whenever workspace memory is erased.
   *
   * A commit records the epoch it began under and is refused if that has moved, which is what makes
   * "forget" a boundary rather than a race against whatever happens to be running.
   */
  async readEpoch(): Promise<number> {
    try {
      const parsed = JSON.parse(await readFile(this.epochPath, "utf8")) as { epoch?: number };
      return typeof parsed?.epoch === "number" ? parsed.epoch : 0;
    } catch {
      return 0;
    }
  }

  async #bumpEpoch(): Promise<void> {
    const next = (await this.readEpoch()) + 1;
    await mkdir(this.workspaceDir, { recursive: true });
    await writeFileAtomic(this.epochPath, `${JSON.stringify({ epoch: next })}\n`);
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
