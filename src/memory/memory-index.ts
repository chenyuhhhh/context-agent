import { createHash, hash } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MemoryStore } from "./memory-store.js";

export type MemoryChunkSource = "curated" | "topic" | "session-note" | "session-note-archived";

export interface MemoryChunk {
  id: string;
  source: MemoryChunkSource;
  path: string;
  heading: string;
  startLine: number;
  endLine: number;
  content: string;
  mtimeMs: number;
}

interface IndexedDocument {
  filePath: string;
  source: MemoryChunkSource;
  content: string;
  mtimeMs: number;
  lineOffset: number;
  signature: string;
  ordinal: number;
}

export interface MemorySearchHit {
  id: string;
  source: MemoryChunkSource;
  path: string;
  heading: string;
  startLine: number;
  endLine: number;
  snippet: string;
  score: number;
  bm25Score: number;
  decayFactor: number;
}

export interface SearchMemoryOptions {
  query: string;
  limit?: number;
  nowMs?: number;
  /** Session-note exponential decay half-life in days (default: 14 days). Curated & topic docs are evergreen. */
  sessionHalfLifeDays?: number;
  /** MMR trade-off parameter in [0, 1]: 1 = pure relevance, 0 = pure diversity (default: 0.75). */
  mmrLambda?: number;
  /** When true (ledger mode), also indexes already-consolidated archived session-note prefixes. Default false. */
  includeArchivedNotes?: boolean;
}

const SOURCE_WEIGHT: Record<MemoryChunkSource, number> = {
  curated: 1.0,
  topic: 0.95,
  "session-note": 0.85,
  "session-note-archived": 0.45,
};

function isStructurallyEmpty(text: string): boolean {
  const withoutComments = text.replace(/<!--[\s\S]*?-->/g, "");
  for (const line of withoutComments.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    return false;
  }
  return true;
}

/**
 * Split a Markdown document into section-aligned chunks (`#` / `##` / `###`) with exact 1-based line ranges.
 * Oversized sections are further split on paragraph boundaries so single hits stay focused.
 */
export function chunkMarkdownDocument(options: {
  source: MemoryChunkSource;
  filePath: string;
  content: string;
  mtimeMs: number;
  maxChunkChars?: number;
  /** 0-based line offset within the underlying file (default 0). */
  lineOffset?: number;
}): MemoryChunk[] {
  const maxChars = options.maxChunkChars ?? 1_600;
  const lineOffset = options.lineOffset ?? 0;
  const lines = options.content.split(/\r?\n/);
  const sections: Array<{ heading: string; startLine: number; endLine: number; bodyLines: string[] }> = [];

  let currentHeading = path.basename(options.filePath, ".md");
  let startLine = 1 + lineOffset;
  let buffer: string[] = [];

  const flushSection = (endLine: number): void => {
    const raw = buffer.join("\n").trim();
    if (raw && !isStructurallyEmpty(raw)) {
      sections.push({ heading: currentHeading, startLine, endLine: endLine + lineOffset, bodyLines: [...buffer] });
    }
    buffer = [];
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const headingMatch = /^(#{1,3})\s+(.+?)\s*$/.exec(line);
    if (headingMatch && buffer.length > 0) {
      flushSection(index);
      currentHeading = headingMatch[2]!;
      startLine = index + 1 + lineOffset;
    } else if (headingMatch && buffer.length === 0) {
      currentHeading = headingMatch[2]!;
      startLine = index + 1 + lineOffset;
    }
    buffer.push(line);
  }
  if (buffer.length > 0) flushSection(lines.length);

  const chunks: MemoryChunk[] = [];
  for (const section of sections) {
    const joined = section.bodyLines.join("\n").trim();
    if (joined.length <= maxChars) {
      const id = createHash("sha256")
        .update(`${options.filePath}:${section.startLine}:${section.endLine}:${joined}`)
        .digest("hex")
        .slice(0, 20);
      chunks.push({
        id,
        source: options.source,
        path: options.filePath,
        heading: section.heading,
        startLine: section.startLine,
        endLine: section.endLine,
        content: joined,
        mtimeMs: options.mtimeMs,
      });
      continue;
    }

    // Sub-chunk large sections by line budget while keeping accurate line numbers.
    let subStart = section.startLine;
    let subLines: string[] = [];
    let subChars = 0;
    for (let offset = 0; offset < section.bodyLines.length; offset += 1) {
      const line = section.bodyLines[offset]!;
      if (subLines.length > 0 && subChars + line.length + 1 > maxChars && line.trim() === "") {
        const subText = subLines.join("\n").trim();
        if (subText && !isStructurallyEmpty(subText)) {
          const endLine = section.startLine + offset - 1;
          const id = createHash("sha256")
            .update(`${options.filePath}:${subStart}:${endLine}:${subText}`)
            .digest("hex")
            .slice(0, 20);
          chunks.push({
            id,
            source: options.source,
            path: options.filePath,
            heading: section.heading,
            startLine: subStart,
            endLine,
            content: subText,
            mtimeMs: options.mtimeMs,
          });
        }
        subStart = section.startLine + offset + 1;
        subLines = [];
        subChars = 0;
        continue;
      }
      subLines.push(line);
      subChars += line.length + 1;
    }
    const tailText = subLines.join("\n").trim();
    if (tailText && !isStructurallyEmpty(tailText)) {
      const id = createHash("sha256")
        .update(`${options.filePath}:${subStart}:${section.endLine}:${tailText}`)
        .digest("hex")
        .slice(0, 20);
      chunks.push({
        id,
        source: options.source,
        path: options.filePath,
        heading: section.heading,
        startLine: subStart,
        endLine: section.endLine,
        content: tailText,
        mtimeMs: options.mtimeMs,
      });
    }
  }
  return chunks;
}

export function tokenize(text: string): Set<string> {
  return new Set(text.normalize("NFKC").toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []);
}

export function jaccardSimilarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const token of left) {
    if (right.has(token)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function buildFtsMatchExpression(query: string): string | undefined {
  const terms = query
    .normalize("NFKC")
    .match(/[\p{L}\p{N}_-]+/gu)
    ?.map((term) => term.toLocaleLowerCase())
    .filter((term) => term.length >= 2)
    .slice(0, 24);
  if (!terms || terms.length === 0) return undefined;
  return [...new Set(terms)].map((term) => `"${term.replaceAll('"', '""')}"*`).join(" OR ");
}

/**
 * Derived SQLite FTS5 search index over authoritative Markdown memory files:
 * - Workspace curated memory (`CONSOLIDATED.md` + `MEMORY.md`) [evergreen]
 * - Topic documents (`topics/*.md`) [evergreen]
 * - Pending session notes (`sessions/*.md`) [exponential temporal decay]
 *
 * Ranks results with normalized SQLite FTS5 BM25 × source weight × temporal decay,
 * followed by Maximal Marginal Relevance (MMR) diversity re-ranking across chunks.
 */
export class MemorySearchIndex {
  readonly #databaseFile: string;
  #database!: DatabaseSync;
  #openedInode?: { dev: number; ino: number };
  #lastEpoch?: number;

  constructor(databaseFile = ":memory:") {
    this.#databaseFile = databaseFile;
    this.#openDatabase();
  }

  #openDatabase(): void {
    if (this.#databaseFile !== ":memory:") {
      mkdirSync(path.dirname(this.#databaseFile), { recursive: true, mode: 0o700 });
    }
    const db = new DatabaseSync(this.#databaseFile);
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;");
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_snapshot (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          fingerprint TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS memory_documents (
          path TEXT NOT NULL,
          source TEXT NOT NULL,
          signature TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          PRIMARY KEY (path, source)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS memory_chunks (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          path TEXT NOT NULL,
          heading TEXT NOT NULL,
          start_line INTEGER NOT NULL,
          end_line INTEGER NOT NULL,
          content TEXT NOT NULL,
          mtime_ms REAL NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS memory_chunk_document ON memory_chunks(path, source);
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_chunks_fts USING fts5(
          id UNINDEXED,
          heading,
          content,
          tokenize='unicode61'
        );
      `);
    } catch (error) {
      db.close();
      throw error;
    }
    this.#database = db;
    this.#openedInode = this.#statInode();
  }

  #statInode(): { dev: number; ino: number } | undefined {
    if (this.#databaseFile === ":memory:") return undefined;
    try {
      const info = statSync(this.#databaseFile);
      return { dev: info.dev, ino: info.ino };
    } catch {
      return undefined;
    }
  }

  /**
   * Reopen the SQLite file whenever `forget("workspace")` unlinked/replaced the on-disk inode or
   * bumped the workspace epoch, so an open index never keeps writing to a deleted inode (Finding 23).
   */
  #ensureFreshDatabase(currentEpoch: number): void {
    const epochChanged = this.#lastEpoch !== undefined && this.#lastEpoch !== currentEpoch;
    if (this.#databaseFile === ":memory:") {
      if (epochChanged) {
        this.clear();
      }
      this.#lastEpoch = currentEpoch;
      return;
    }

    const currentInode = this.#statInode();
    const inodeChanged =
      !currentInode ||
      !this.#openedInode ||
      currentInode.dev !== this.#openedInode.dev ||
      currentInode.ino !== this.#openedInode.ino;

    if (epochChanged || inodeChanged) {
      try {
        this.#database.close();
      } catch {
        // Ignore close errors while replacing stale inode handle.
      }
      this.#openDatabase();
    }
    this.#lastEpoch = currentEpoch;
  }

  /** Synchronize the derived FTS5 index with the current Markdown files and forget epoch. */
  async syncFromStore(
    store: MemoryStore,
    options: { includeArchivedNotes?: boolean } = {},
  ): Promise<void> {
    await this.#withSnapshot(store, options.includeArchivedNotes === true, () => undefined);
  }

  // Match the fingerprint and read FTS rows in one SQLite snapshot. Another process can
  // publish a different archive scope at any await boundary, even when no file changed.
  async #withSnapshot<T>(store: MemoryStore, includeArchivedNotes: boolean, read: () => T): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const epochBefore = await store.readEpoch("workspace");
      this.#ensureFreshDatabase(epochBefore);
      const original = this.#database;

      const [workspaceDoc, topics, notes] = await Promise.all([
        store.readCuratedDocument("workspace"),
        store.listTopics(),
        includeArchivedNotes
          ? store.listSessionNotesForSearch()
          : store.listSessionNotes().then((pending) =>
              pending.map((note) => ({
                stem: note.stem,
                content: note.content,
                mtimeMs: note.mtimeMs,
                hash: note.hash,
                consumed: false,
                lineOffset: 0,
              })),
            ),
      ]);

      // The same Markdown file can contribute both a consumed prefix and a pending suffix.
      // Hash the exact content, without the Unicode normalization used by consolidation.
      const documents = new Map<string, IndexedDocument>();
      const snapshot = createHash("sha256").update(JSON.stringify([store.workspaceDir, epochBefore, includeArchivedNotes]));
      const add = (source: MemoryChunkSource, filePath: string, content: string, mtimeMs: number, lineOffset = 0) => {
        const key = source + ":" + filePath;
        const signature = JSON.stringify([mtimeMs, lineOffset, hash("sha256", content)]);
        snapshot.update(JSON.stringify([key, signature]));
        documents.set(key, { source, filePath, content, mtimeMs, lineOffset, signature, ordinal: documents.size });
      };
      if (workspaceDoc?.content.trim()) {
        add("curated", store.memoryFile("workspace"), workspaceDoc.content, Date.parse(workspaceDoc.modifiedAt) || Date.now());
      }
      for (const topic of topics) add("topic", topic.file, topic.content, topic.mtimeMs);
      for (const note of notes) {
        add(
          note.consumed ? "session-note-archived" : "session-note",
          path.join(store.sessionsDir, note.stem + ".md"), note.content, note.mtimeMs, note.lineOffset,
        );
      }
      // A read-only epoch check can see the previous value while another process is
      // unlinking the index inside forget(). Publish under the same workspace lock,
      // after the Markdown reads, and never transfer old data to a replacement file.
      const result = await store.runWithWorkspaceCoordination(async ({ epoch }) => {
        this.#ensureFreshDatabase(epoch);
        if (epoch !== epochBefore || original !== this.#database) return undefined;
        return { value: this.#readOrPublish(snapshot.digest("hex"), documents, read) };
      });
      if (!result) continue;

      const epochFinal = await store.readEpoch("workspace");
      this.#ensureFreshDatabase(epochFinal);
      if (epochFinal === epochBefore && original === this.#database) return result.value;
    }
    throw new Error("Workspace memory changed during all search attempts");
  }

  #readOrPublish<T>(fingerprint: string, documents: Map<string, IndexedDocument>, read: () => T): T {
    const db = this.#database;
    const current = db.prepare("SELECT fingerprint FROM memory_snapshot WHERE id = 1");
    db.exec("BEGIN");
    try {
      if (current.get()?.fingerprint !== fingerprint) {
        // Do not upgrade a WAL read transaction. A concurrent publisher may have won the
        // writer lock in between, so compare again against the actual locked contents.
        db.exec("COMMIT; BEGIN IMMEDIATE");
        const latest = current.get();
        if (latest?.fingerprint !== fingerprint) {
          if (!latest) this.#deleteAll();
          this.#updateDocuments(documents);
          db.prepare("INSERT OR REPLACE INTO memory_snapshot VALUES (1, ?)").run(fingerprint);
        }
      }
      const result = read();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Run synchronously under the writer lock. Unchanged files keep their original FTS rows. */
  #updateDocuments(documents: Map<string, IndexedDocument>): void {
    const db = this.#database;
    const removeFts = db.prepare(
      "DELETE FROM memory_chunks_fts WHERE rowid IN (SELECT rowid FROM memory_chunks WHERE path = ? AND source = ?)",
    );
    const removeChunks = db.prepare("DELETE FROM memory_chunks WHERE path = ? AND source = ?");
    const removeDoc = db.prepare("DELETE FROM memory_documents WHERE path = ? AND source = ?");
    const moveDoc = db.prepare("UPDATE memory_documents SET ordinal = ? WHERE path = ? AND source = ?");
    const previous = db.prepare("SELECT * FROM memory_documents").all();
    for (const row of previous) {
      const key = row.source + ":" + row.path;
      const doc = documents.get(key);
      if (doc && doc.signature === row.signature) {
        if (doc.ordinal !== row.ordinal) moveDoc.run(doc.ordinal, row.path, row.source);
        documents.delete(key);
        continue;
      }
      removeFts.run(row.path, row.source);
      removeChunks.run(row.path, row.source);
      removeDoc.run(row.path, row.source);
    }

    const insertDoc = db.prepare("INSERT INTO memory_documents(path, source, signature, ordinal) VALUES (?, ?, ?, ?)");
    const insertChunk = db.prepare(
      "INSERT INTO memory_chunks(id, source, path, heading, start_line, end_line, content, mtime_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insertFts = db.prepare("INSERT INTO memory_chunks_fts(rowid, id, heading, content) VALUES (?, ?, ?, ?)");
    for (const doc of documents.values()) {
      insertDoc.run(doc.filePath, doc.source, doc.signature, doc.ordinal);
      for (const chunk of chunkMarkdownDocument(doc)) {
        const { lastInsertRowid } = insertChunk.run(
          chunk.id, chunk.source, chunk.path, chunk.heading, chunk.startLine, chunk.endLine, chunk.content, chunk.mtimeMs,
        );
        insertFts.run(lastInsertRowid, chunk.id, chunk.heading, chunk.content);
      }
    }
  }

  #deleteAll(): void {
    this.#database.exec("DELETE FROM memory_snapshot; DELETE FROM memory_documents; DELETE FROM memory_chunks_fts; DELETE FROM memory_chunks;");
  }

  async search(store: MemoryStore, options: SearchMemoryOptions): Promise<MemorySearchHit[]> {
    const matchExpr = buildFtsMatchExpression(options.query);
    if (!matchExpr) return [];

    const limit = Math.max(1, Math.min(20, options.limit ?? 5));
    const nowMs = options.nowMs ?? Date.now();
    const halfLifeDays = options.sessionHalfLifeDays ?? 14;
    const lambdaDecay = Math.LN2 / Math.max(1, halfLifeDays);
    const mmrLambda = Math.max(0, Math.min(1, options.mmrLambda ?? 0.75));

    // SQLite FTS5 bm25() returns negative numbers where more negative = stronger match.
    const rows = await this.#withSnapshot(store, options.includeArchivedNotes === true, () => this.#database
      .prepare(
        `SELECT c.id, c.source, c.path, c.heading, c.start_line, c.end_line, c.content, c.mtime_ms,
                (-bm25(memory_chunks_fts, 0.0, 2.0, 1.0)) AS raw_bm25
         FROM memory_chunks_fts
         JOIN memory_chunks c ON c.rowid = memory_chunks_fts.rowid
         JOIN memory_documents d ON d.path = c.path AND d.source = c.source
         WHERE memory_chunks_fts MATCH ?
         ORDER BY raw_bm25 DESC, d.ordinal, c.start_line
         LIMIT ?`,
      )
      .all(matchExpr, Math.max(limit * 4, 20)) as Array<Record<string, unknown>>);

    if (rows.length === 0) return [];

    const maxBm25 = Math.max(...rows.map((row) => Math.max(0.0001, Number(row.raw_bm25 ?? 0))));
    const candidates = rows.map((row) => {
      const source = String(row.source) as MemoryChunkSource;
      const mtimeMs = Number(row.mtime_ms);
      const bm25Normalized = Math.min(1, Math.max(0, Number(row.raw_bm25 ?? 0) / maxBm25));
      const ageDays = Math.max(0, (nowMs - mtimeMs) / 86_400_000);
      // Evergreen sources (curated & topic) never decay; session notes (pending and archived) decay with half-life.
      const decayFactor =
        source === "session-note" || source === "session-note-archived"
          ? Math.exp(-lambdaDecay * ageDays)
          : 1.0;
      const relevance = bm25Normalized * SOURCE_WEIGHT[source] * decayFactor;
      const content = String(row.content);
      return {
        hit: {
          id: String(row.id),
          source,
          path: String(row.path),
          heading: String(row.heading),
          startLine: Number(row.start_line),
          endLine: Number(row.end_line),
          snippet: content,
          score: relevance,
          bm25Score: bm25Normalized,
          decayFactor,
        } satisfies MemorySearchHit,
        tokens: tokenize(`${String(row.heading)} ${content}`),
        maxSimilarity: 0,
      };
    });

    // MMR diversity re-ranking across candidate chunks.
    const selected: typeof candidates = [];
    const pool = [...candidates];
    while (selected.length < limit && pool.length > 0) {
      let bestIndex = 0;
      let bestScore = -Infinity;
      const latest = selected.at(-1);
      for (let i = 0; i < pool.length; i += 1) {
        const item = pool[i]!;
        // Only the latest winner can increase this candidate's maximum similarity.
        if (latest) item.maxSimilarity = Math.max(item.maxSimilarity, jaccardSimilarity(item.tokens, latest.tokens));
        const mmrScore = mmrLambda * item.hit.score - (1 - mmrLambda) * item.maxSimilarity;
        if (mmrScore > bestScore) {
          bestScore = mmrScore;
          bestIndex = i;
        }
      }
      const [winner] = pool.splice(bestIndex, 1);
      if (winner) selected.push(winner);
    }

    return selected.map((entry) => entry.hit);
  }

  clear(): void {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      this.#deleteAll();
      this.#database.exec("COMMIT");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.#database.close();
  }
}
