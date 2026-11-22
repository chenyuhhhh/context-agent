import { createHash, randomBytes } from "node:crypto";
import { appendFile, link, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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

/** In-process queue: a synchronous SQLite wait must never block the holder's promise continuation. */
const coordinationQueues = new Map<string, Promise<void>>();

async function withLocalQueue<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = coordinationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  coordinationQueues.set(key, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (coordinationQueues.get(key) === tail) coordinationQueues.delete(key);
  }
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

export interface TopicDocument {
  slug: string;
  file: string;
  content: string;
  mtimeMs: number;
}

function sanitizeTopicSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!slug || slug === "." || slug === "..") {
    throw new Error(`Invalid memory topic slug: ${raw}`);
  }
  return slug;
}

/** One atomic consolidation outcome: what to write, what to keep, and what to drop. */
export interface ConsolidationCommit {
  now: number;
  /** Epoch observed when this consolidation began; a forget since then invalidates it. */
  epoch?: number;
  /** New curated document, guarded by the exact head observed before the model call. */
  memory?: { content: string; expectedHash: string; expectedRevision: number };
  /** Optional hierarchical topic files (`topics/<slug>.md`) published atomically with `memory`. */
  topics?: Record<string, string>;
  /** Absolute range of the append log this consolidation read, and a hash of exactly that text. */
  foldedAppendsThrough?: number;
  foldedAppendsFrom?: number;
  foldedAppendsHash?: string;
  foldedAppendsPrefixHash?: string;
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
  /** Hash of each note's complete prefix through consumedTo, as observed before the model call. */
  consumedPrefixHashes?: Record<string, string>;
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
  version: 1;
  revision: number;
  parentRevision: number;
  epoch: number;
  baseHash: string;
  content: string;
  topics?: Record<string, string>;
  consumedTo: Record<string, number>;
  consumedPrefixHashes: Record<string, string>;
  declineStems: string[];
  appendsTo?: number;
  appendsPrefixHash?: string;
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
  /** Exact file prefix before content; used to bind a partial target to the file the model read. */
  prefix?: string;
}

export interface ConsolidatedSnapshot {
  content: string;
  hash: string;
  revision: number;
  epoch: number;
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
  get topicsDir(): string { return path.join(this.workspaceDir, "topics"); }
  get searchIndexFile(): string { return path.join(this.workspaceDir, "memory-search.sqlite"); }

  /** Where appends land. Only ever appended to, never replaced. */
  memoryFile(scope: MemoryScope): string {
    return path.join(scope === "global" ? this.globalDir : this.workspaceDir, "MEMORY.md");
  }

  /** Where consolidation writes. Only ever replaced, never appended to. */
  get consolidatedFile(): string { return path.join(this.workspaceDir, "CONSOLIDATED.md"); }

  /** Durable consolidation journals. A complete record is published before any projection changes. */
  get generationsDir(): string { return path.join(this.workspaceDir, "generations"); }
  get coordinationFile(): string { return path.join(this.workspaceDir, "coordination.sqlite"); }
  get globalCoordinationFile(): string { return path.join(this.globalDir, ".global-coordination.sqlite"); }

  #generationFile(revision: number): string {
    return path.join(this.generationsDir, `${String(revision).padStart(9, "0")}.json`);
  }

  async #withCoordination<T>(operation: (database: DatabaseSync) => Promise<T>): Promise<T> {
    await mkdir(this.workspaceDir, { recursive: true });
    return withLocalQueue(this.coordinationFile, async () => {
      const database = new DatabaseSync(this.coordinationFile);
      // Coordination uses one short writer transaction and does not need WAL. Changing journal mode
      // on every concurrent opener itself requires an exclusive lock and can fail before the busy
      // handler runs, so leave the database's stable mode alone.
      database.exec("PRAGMA busy_timeout=30000;");
      database.exec("CREATE TABLE IF NOT EXISTS memory_coordination (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;");
      database.exec("INSERT OR IGNORE INTO memory_coordination(key,value) VALUES ('epoch',0),('revision',0);");
      database.exec("BEGIN IMMEDIATE");
      try {
        const result = await operation(database);
        database.exec("COMMIT");
        return result;
      } catch (error) {
        try { database.exec("ROLLBACK"); } catch { /* process-level failure already wins */ }
        throw error;
      } finally {
        database.close();
      }
    });
  }

  async #withGlobalCoordination<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.globalDir, { recursive: true });
    return withLocalQueue(this.globalCoordinationFile, async () => {
      const database = new DatabaseSync(this.globalCoordinationFile);
      database.exec("PRAGMA busy_timeout=30000; BEGIN IMMEDIATE;");
      try {
        const result = await operation();
        database.exec("COMMIT");
        return result;
      } catch (error) {
        try { database.exec("ROLLBACK"); } catch { /* process-level failure already wins */ }
        throw error;
      } finally {
        database.close();
      }
    });
  }

  #meta(database: DatabaseSync, key: "epoch" | "revision"): number {
    const row = database.prepare("SELECT value FROM memory_coordination WHERE key=?").get(key) as { value?: number } | undefined;
    return typeof row?.value === "number" ? row.value : 0;
  }

  #setMeta(database: DatabaseSync, key: "epoch" | "revision", value: number): void {
    database.prepare("UPDATE memory_coordination SET value=? WHERE key=?").run(value, key);
  }

  async #readGeneration(revision: number): Promise<GenerationRecord | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.#generationFile(revision), "utf8")) as Partial<GenerationRecord>;
      if (parsed.version !== 1 || parsed.revision !== revision || typeof parsed.content !== "string"
        || typeof parsed.parentRevision !== "number" || typeof parsed.epoch !== "number"
        || typeof parsed.baseHash !== "string" || typeof parsed.consumedTo !== "object"
        || typeof parsed.consumedPrefixHashes !== "object" || !Array.isArray(parsed.declineStems)) return undefined;
      return parsed as GenerationRecord;
    } catch {
      return undefined;
    }
  }

  async #publishGeneration(record: GenerationRecord): Promise<void> {
    await mkdir(this.generationsDir, { recursive: true });
    const target = this.#generationFile(record.revision);
    const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFileAtomic(temporary, `${JSON.stringify(record)}\n`);
    try {
      await link(temporary, target);
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }

  async #applyGeneration(record: GenerationRecord, database: DatabaseSync): Promise<boolean> {
    const epoch = this.#meta(database, "epoch");
    const revision = this.#meta(database, "revision");
    if (record.epoch !== epoch || record.parentRevision !== revision || record.revision !== revision + 1) {
      throw new MemoryConflictError(this.#generationFile(record.revision));
    }

    const current = await this.readConsolidated();
    const targetHash = contentHash(record.content);
    if (contentHash(current) === record.baseHash) {
      await writeFileAtomic(this.consolidatedFile, `${record.content.trim()}\n`);
      if (record.topics !== undefined) {
        await this.#replaceTopics(record.topics);
      }
    } else if (contentHash(current) !== targetHash) {
      // A manual edit landed after the journal was published. Preserve it and leave all source
      // ranges pending, but advance past this journal so it cannot wedge every later recovery.
      this.#setMeta(database, "revision", record.revision);
      return false;
    } else if (record.topics !== undefined) {
      // Crash recovery after CONSOLIDATED.md was written but before topics/ finished updating.
      await this.#replaceTopics(record.topics);
    }

    if (record.appendsTo !== undefined && record.appendsPrefixHash) {
      await this.#markConsumedExpected(APPENDS_STEM, record.appendsTo, record.appendsPrefixHash);
    }
    for (const [stem, to] of Object.entries(record.consumedTo)) {
      const prefixHash = record.consumedPrefixHashes[stem];
      if (prefixHash) await this.#markConsumedExpected(stem, to, prefixHash);
    }
    await this.clearDeclined(Object.keys(record.consumedTo));
    await this.markDeclined(record.declineStems, record.now);
    if (record.recordConsolidation) await this.writeLastConsolidation(record.now);
    this.#setMeta(database, "revision", record.revision);
    return true;
  }

  async #recoverGenerationsLocked(database: DatabaseSync): Promise<number> {
    let revision = this.#meta(database, "revision");
    while (true) {
      const next = revision + 1;
      const file = this.#generationFile(next);
      const record = await this.#readGeneration(next);
      if (!record) {
        // A pre-atomic-publish build could leave an empty/partial claim. It can never become valid
        // after this process owns the coordination transaction, so quarantine it rather than wedge.
        try {
          await stat(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return revision;
          throw error;
        }
        // An existing invalid record must either be quarantined or surface an error. Silently
        // treating EACCES/EROFS as absence would turn every later publish into an opaque conflict.
        await rename(file, `${file}.corrupt-${randomBytes(4).toString("hex")}`);
        continue;
      }
      await this.#applyGeneration(record, database);
      revision = next;
    }
  }

  /** Finish any complete generation whose process died before all projections were updated. */
  async recoverGenerations(): Promise<number> {
    return this.#withCoordination((database) => this.#recoverGenerationsLocked(database));
  }

  /** Curated content and the exact logical head/forget epoch observed together. */
  async consolidatedSnapshot(): Promise<ConsolidatedSnapshot> {
    return this.#withCoordination(async (database) => {
      await this.#recoverGenerationsLocked(database);
      const content = await this.readConsolidated();
      return { content, hash: contentHash(content), revision: this.#meta(database, "revision"),
        epoch: this.#meta(database, "epoch") };
    });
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
    if (scope === "workspace") await this.recoverGenerations();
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
  async readPendingAppends(): Promise<{ content: string; from: number; prefix: string }> {
    const raw = await this.readMemory("workspace");
    const from = await this.readConsumed(APPENDS_STEM);
    return { content: raw.slice(from), from, prefix: raw.slice(0, from) };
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
    if (scope === "global") {
      await this.#withGlobalCoordination(() => rm(this.memoryFile(scope), { force: true }));
      return;
    }
    await this.#withCoordination(async (database) => {
      await this.#recoverGenerationsLocked(database);
      // The same SQLite write transaction serializes this increment and every workspace writer.
      // Process death releases it; no check-then-rename window exists outside the transaction.
      this.#setMeta(database, "epoch", this.#meta(database, "epoch") + 1);
      this.#setMeta(database, "revision", 0);
      // force handles absence; every other error must reach the command instead of reporting a
      // successful erase while readable content remains.
      await rm(this.memoryFile(scope), { force: true });
      await rm(this.consolidatedFile, { force: true });
      await rm(this.topicsDir, { recursive: true, force: true });
      await rm(this.searchIndexFile, { force: true });
      await rm(`${this.searchIndexFile}-wal`, { force: true });
      await rm(`${this.searchIndexFile}-shm`, { force: true });
      await rm(this.generationsDir, { recursive: true, force: true });
      await rm(this.sessionsDir, { recursive: true, force: true });
      await rm(this.consumedDir, { recursive: true, force: true });
      await rm(this.declinedDir, { recursive: true, force: true });
      await rm(this.statePath, { force: true });
    });
  }

  async appendMemory(scope: MemoryScope, content: string): Promise<void> {
    const file = this.memoryFile(scope);
    const body = content.trim();
    if (!body) return;
    const append = async (): Promise<void> => {
      await mkdir(path.dirname(file), { recursive: true });
      const existing = await this.readMemory(scope);
      await appendFile(file, existing.trim() ? `\n\n${body}\n` : `${body}\n`, { mode: 0o600 });
    };
    // Appends participate in the same per-scope linear order as forget. O_APPEND still provides
    // record integrity; the transaction supplies only the erase boundary.
    if (scope === "workspace") await this.#withCoordination(async () => append());
    else await this.#withGlobalCoordination(append);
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
    // A legacy numeric marker cannot prove that the current file is the one it measured. Adopting
    // it would authenticate a replacement and hide its prefix, so fail safe by re-reading from zero.
    if (recordedPrefix === undefined) return 0;
    if (contentHash(raw.slice(0, through)) !== recordedPrefix) return 0;
    return through;
  }

  async #markConsumedExpected(stem: string, through: number, expectedPrefix: string): Promise<void> {
    await mkdir(this.consumedDir, { recursive: true });
    // Persist what the model observed, not a fresh identity derived after validation. If a manual
    // replacement races this write, readConsumed sees the mismatch and safely returns zero.
    await writeFileAtomic(this.#consumedMarker(stem),
      `${JSON.stringify({ stem, through, prefix: expectedPrefix })}\n`);
  }

  async markConsumed(stem: string, through: number): Promise<void> {
    const raw = await this.#rawForStem(stem);
    if (raw === undefined || raw.length < through) return;
    await this.#markConsumedExpected(stem, through, contentHash(raw.slice(0, through)));
  }

  /** The file an offset for `stem` is measured against. */
  async #rawForStem(stem: string): Promise<string | undefined> {
    if (stem === APPENDS_STEM) return this.readMemory("workspace");
    return readFile(path.join(this.sessionsDir, `${stem}.md`), "utf8").catch(() => undefined);
  }

  async writeSessionNote(sessionId: string, content: string, expectedEpoch?: number): Promise<string> {
    const stem = this.sessionStem(sessionId);
    return this.#withCoordination(async (database) => {
      await this.#recoverGenerationsLocked(database);
      if (expectedEpoch !== undefined && expectedEpoch !== this.#meta(database, "epoch")) {
        throw new MemoryConflictError(this.epochPath);
      }
      await mkdir(this.sessionsDir, { recursive: true });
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
    });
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
    try {
      return await this.#withCoordination(async (database) => {
        await this.#recoverGenerationsLocked(database);
        const epoch = this.#meta(database, "epoch");
        const revision = this.#meta(database, "revision");
        if (commit.epoch !== undefined && commit.epoch !== epoch) return "conflict";
        if (commit.memory && commit.memory.expectedRevision !== revision) return "conflict";
        if (commit.memory && contentHash(await this.readConsolidated()) !== commit.memory.expectedHash) return "conflict";

        const prefixHashes: Record<string, string> = {};
        for (const [stem, expected] of Object.entries(commit.expectedNoteHashes)) {
          const raw = await readFile(path.join(this.sessionsDir, `${stem}.md`), "utf8").catch(() => undefined);
          if (raw === undefined) return "conflict";
          const from = commit.consumedFrom?.[stem] ?? 0;
          const to = commit.consumedTo?.[stem] ?? raw.length;
          const current = await this.readConsumed(stem);
          if (current >= to) {
            const supplied = commit.consumedPrefixHashes?.[stem];
            if (supplied) prefixHashes[stem] = supplied;
            continue;
          }
          if (from < current || to < from || to > raw.length) return "conflict";
          if (contentHash(raw.slice(from, to)) !== expected) return "conflict";
          const prefixHash = contentHash(raw.slice(0, to));
          if (commit.consumedPrefixHashes?.[stem]
            && commit.consumedPrefixHashes[stem] !== prefixHash) return "conflict";
          prefixHashes[stem] = prefixHash;
        }

        let appendsPrefixHash: string | undefined;
        if (commit.foldedAppendsThrough !== undefined) {
          if (commit.foldedAppendsFrom === undefined || commit.foldedAppendsHash === undefined) return "conflict";
          const raw = await this.readMemory("workspace");
          const from = commit.foldedAppendsFrom;
          const to = commit.foldedAppendsThrough;
          const current = await this.readConsumed(APPENDS_STEM);
          if (from < current || to < from || to > raw.length) return "conflict";
          if (contentHash(raw.slice(from, to)) !== commit.foldedAppendsHash) return "conflict";
          appendsPrefixHash = contentHash(raw.slice(0, to));
          if (commit.foldedAppendsPrefixHash && commit.foldedAppendsPrefixHash !== appendsPrefixHash) return "conflict";
        }

        if (commit.memory) {
          const normalizedTopics = commit.topics
            ? Object.fromEntries(
                Object.entries(commit.topics)
                  .filter(([, body]) => body.trim().length > 0)
                  .map(([slug, body]) => [sanitizeTopicSlug(slug), body.trim()]),
              )
            : undefined;
          const record: GenerationRecord = {
            version: 1,
            revision: revision + 1,
            parentRevision: revision,
            epoch,
            baseHash: commit.memory.expectedHash,
            content: commit.memory.content.trim(),
            ...(normalizedTopics ? { topics: normalizedTopics } : {}),
            consumedTo: commit.consumedTo ?? {},
            consumedPrefixHashes: prefixHashes,
            declineStems: commit.declineStems ?? [],
            appendsTo: commit.foldedAppendsThrough,
            appendsPrefixHash,
            recordConsolidation: commit.recordConsolidation,
            now: commit.now,
          };
          await this.#publishGeneration(record);
          if (!await this.#applyGeneration(record, database)) return "conflict";
        } else {
          for (const [stem, to] of Object.entries(commit.consumedTo ?? {})) {
            const prefixHash = prefixHashes[stem];
            if (prefixHash && await this.readConsumed(stem) < to) {
              await this.#markConsumedExpected(stem, to, prefixHash);
            }
          }
          await this.clearDeclined(Object.keys(commit.consumedTo ?? {}));
          await this.markDeclined(commit.declineStems ?? [], commit.now);
          if (commit.recordConsolidation) await this.writeLastConsolidation(commit.now);
        }
        return "committed";
      });
    } catch (error) {
      if (error instanceof MemoryConflictError || (error as NodeJS.ErrnoException).code === "EEXIST") return "conflict";
      throw error;
    }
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
        notes.push({ stem, content, mtimeMs: info.mtimeMs, hash: contentHash(content),
          consumedThrough: consumed, prefix: raw.slice(0, consumed) });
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

  /** Kept as a diagnostic label in conflict errors; authoritative epoch lives in coordination.sqlite. */
  get epochPath(): string { return `${this.coordinationFile}#epoch`; }

  /** Monotonic forget epoch, read under the same cross-process transaction used by writers. */
  async readEpoch(): Promise<number> {
    return this.#withCoordination(async (database) => this.#meta(database, "epoch"));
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

  async #replaceTopics(topics: Readonly<Record<string, string>>): Promise<void> {
    await mkdir(this.topicsDir, { recursive: true, mode: 0o700 });
    const keep = new Set<string>();
    for (const [rawSlug, content] of Object.entries(topics)) {
      const slug = sanitizeTopicSlug(rawSlug);
      keep.add(`${slug}.md`);
      await writeFileAtomic(path.join(this.topicsDir, `${slug}.md`), `${content.trim()}\n`);
    }
    const existing = await readdir(this.topicsDir).catch(() => [] as string[]);
    for (const entry of existing) {
      if (entry.endsWith(".md") && !keep.has(entry)) {
        await rm(path.join(this.topicsDir, entry), { force: true }).catch(() => {});
      }
    }
  }

  async listTopics(): Promise<TopicDocument[]> {
    await this.recoverGenerations();
    let entries: string[];
    try {
      entries = await readdir(this.topicsDir);
    } catch {
      return [];
    }
    const topics: TopicDocument[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".md")) continue;
      const file = path.join(this.topicsDir, entry);
      try {
        const [info, raw] = await Promise.all([stat(file), readFile(file, "utf8")]);
        if (!info.isFile() || !raw.trim()) continue;
        topics.push({
          slug: entry.slice(0, -3),
          file,
          content: raw.trim(),
          mtimeMs: info.mtimeMs,
        });
      } catch {
        continue;
      }
    }
    return topics.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  async readTopic(rawSlug: string): Promise<TopicDocument | undefined> {
    await this.recoverGenerations();
    const slug = sanitizeTopicSlug(rawSlug);
    const file = path.join(this.topicsDir, `${slug}.md`);
    try {
      const [info, raw] = await Promise.all([stat(file), readFile(file, "utf8")]);
      if (!info.isFile() || !raw.trim()) return undefined;
      return { slug, file, content: raw.trim(), mtimeMs: info.mtimeMs };
    } catch {
      return undefined;
    }
  }
}
