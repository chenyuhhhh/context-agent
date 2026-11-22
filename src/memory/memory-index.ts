import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MemoryStore } from "./memory-store.js";

export type MemoryChunkSource = "curated" | "topic" | "session-note";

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
}

const SOURCE_WEIGHT: Record<MemoryChunkSource, number> = {
  curated: 1.0,
  topic: 0.95,
  "session-note": 0.85,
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
}): MemoryChunk[] {
  const maxChars = options.maxChunkChars ?? 1_600;
  const lines = options.content.split(/\r?\n/);
  const sections: Array<{ heading: string; startLine: number; endLine: number; bodyLines: string[] }> = [];

  let currentHeading = path.basename(options.filePath, ".md");
  let startLine = 1;
  let buffer: string[] = [];

  const flushSection = (endLine: number): void => {
    const raw = buffer.join("\n").trim();
    if (raw && !isStructurallyEmpty(raw)) {
      sections.push({ heading: currentHeading, startLine, endLine, bodyLines: [...buffer] });
    }
    buffer = [];
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const headingMatch = /^(#{1,3})\s+(.+?)\s*$/.exec(line);
    if (headingMatch && buffer.length > 0) {
      flushSection(index);
      currentHeading = headingMatch[2]!;
      startLine = index + 1;
    } else if (headingMatch && buffer.length === 0) {
      currentHeading = headingMatch[2]!;
      startLine = index + 1;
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

function tokenize(text: string): Set<string> {
  return new Set(text.normalize("NFKC").toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []);
}

function jaccardSimilarity(left: Set<string>, right: Set<string>): number {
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
  readonly #database: DatabaseSync;
  #lastFingerprint = "";

  constructor(databaseFile = ":memory:") {
    if (databaseFile !== ":memory:") {
      mkdirSync(path.dirname(databaseFile), { recursive: true, mode: 0o700 });
    }
    this.#database = new DatabaseSync(databaseFile);
    this.#database.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
    this.#database.exec(`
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
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_chunks_fts USING fts5(
        id UNINDEXED,
        heading,
        content,
        tokenize='unicode61'
      );
    `);
  }

  /** Rebuild the derived FTS5 index whenever the underlying Markdown memory files changed. */
  async syncFromStore(store: MemoryStore): Promise<void> {
    const [workspaceDoc, topics, notes] = await Promise.all([
      store.readCuratedDocument("workspace"),
      store.listTopics(),
      store.listSessionNotes(),
    ]);

    const fingerprintInput = JSON.stringify({
      workspace: workspaceDoc ? [workspaceDoc.modifiedAt, workspaceDoc.content.length] : null,
      topics: topics.map((topic) => [topic.slug, topic.mtimeMs, topic.content.length]),
      notes: notes.map((note) => [note.stem, note.mtimeMs, note.hash]),
    });
    const fingerprint = createHash("sha256").update(fingerprintInput).digest("hex");
    if (fingerprint === this.#lastFingerprint) return;

    const chunks: MemoryChunk[] = [];
    if (workspaceDoc && workspaceDoc.content.trim()) {
      chunks.push(
        ...chunkMarkdownDocument({
          source: "curated",
          filePath: store.memoryFile("workspace"),
          content: workspaceDoc.content,
          mtimeMs: Date.parse(workspaceDoc.modifiedAt) || Date.now(),
        }),
      );
    }
    for (const topic of topics) {
      chunks.push(
        ...chunkMarkdownDocument({
          source: "topic",
          filePath: topic.file,
          content: topic.content,
          mtimeMs: topic.mtimeMs,
        }),
      );
    }
    for (const note of notes) {
      chunks.push(
        ...chunkMarkdownDocument({
          source: "session-note",
          filePath: path.join(store.sessionsDir, `${note.stem}.md`),
          content: note.content,
          mtimeMs: note.mtimeMs,
        }),
      );
    }

    this.#database.exec("BEGIN IMMEDIATE");
    try {
      this.#database.exec("DELETE FROM memory_chunks_fts; DELETE FROM memory_chunks;");
      const insertChunk = this.#database.prepare(
        "INSERT INTO memory_chunks(id, source, path, heading, start_line, end_line, content, mtime_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const insertFts = this.#database.prepare(
        "INSERT INTO memory_chunks_fts(id, heading, content) VALUES (?, ?, ?)",
      );
      for (const chunk of chunks) {
        insertChunk.run(
          chunk.id,
          chunk.source,
          chunk.path,
          chunk.heading,
          chunk.startLine,
          chunk.endLine,
          chunk.content,
          chunk.mtimeMs,
        );
        insertFts.run(chunk.id, chunk.heading, chunk.content);
      }
      this.#database.exec("COMMIT");
      this.#lastFingerprint = fingerprint;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  async search(store: MemoryStore, options: SearchMemoryOptions): Promise<MemorySearchHit[]> {
    await this.syncFromStore(store);
    const matchExpr = buildFtsMatchExpression(options.query);
    if (!matchExpr) return [];

    const limit = Math.max(1, Math.min(20, options.limit ?? 5));
    const nowMs = options.nowMs ?? Date.now();
    const halfLifeDays = options.sessionHalfLifeDays ?? 14;
    const lambdaDecay = Math.LN2 / Math.max(1, halfLifeDays);
    const mmrLambda = Math.max(0, Math.min(1, options.mmrLambda ?? 0.75));

    // SQLite FTS5 bm25() returns negative numbers where more negative = stronger match.
    const rows = this.#database
      .prepare(
        `SELECT c.id, c.source, c.path, c.heading, c.start_line, c.end_line, c.content, c.mtime_ms,
                (-bm25(memory_chunks_fts, 0.0, 2.0, 1.0)) AS raw_bm25
         FROM memory_chunks_fts
         JOIN memory_chunks c ON c.id = memory_chunks_fts.id
         WHERE memory_chunks_fts MATCH ?
         ORDER BY raw_bm25 DESC
         LIMIT ?`,
      )
      .all(matchExpr, Math.max(limit * 4, 20)) as Array<Record<string, unknown>>;

    if (rows.length === 0) return [];

    const maxBm25 = Math.max(...rows.map((row) => Math.max(0.0001, Number(row.raw_bm25 ?? 0))));
    const candidates = rows.map((row) => {
      const source = String(row.source) as MemoryChunkSource;
      const mtimeMs = Number(row.mtime_ms);
      const bm25Normalized = Math.min(1, Math.max(0, Number(row.raw_bm25 ?? 0) / maxBm25));
      const ageDays = Math.max(0, (nowMs - mtimeMs) / 86_400_000);
      // Evergreen sources (curated & topic) never decay; un-consolidated session notes decay with half-life.
      const decayFactor = source === "session-note" ? Math.exp(-lambdaDecay * ageDays) : 1.0;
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
      };
    });

    // MMR diversity re-ranking across candidate chunks.
    const selected: typeof candidates = [];
    const pool = [...candidates];
    while (selected.length < limit && pool.length > 0) {
      let bestIndex = 0;
      let bestScore = -Infinity;
      for (let i = 0; i < pool.length; i += 1) {
        const item = pool[i]!;
        let maxSim = 0;
        for (const chosen of selected) {
          const sim = jaccardSimilarity(item.tokens, chosen.tokens);
          if (sim > maxSim) maxSim = sim;
        }
        const mmrScore = mmrLambda * item.hit.score - (1 - mmrLambda) * maxSim;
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
    this.#database.exec("DELETE FROM memory_chunks_fts; DELETE FROM memory_chunks;");
    this.#lastFingerprint = "";
  }

  close(): void {
    this.#database.close();
  }
}
