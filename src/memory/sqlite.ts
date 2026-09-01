import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface SearchHit {
  id: string;
  content: string;
  source: string;
  lineStart?: number;
  lineEnd?: number;
  score: number;
  metadata: Record<string, unknown>;
}

export interface KnowledgeDocumentRecord {
  path: string;
  projectId: string;
  mtimeMs: number;
  size: number;
  fingerprint: string;
  language?: string;
}

export interface KnowledgeChunkRecord {
  id: string;
  projectId: string;
  path: string;
  lineStart: number;
  lineEnd: number;
  content: string;
  fingerprint: string;
  language?: string;
}

export type ArchiveArtifactKind =
  | "user-message"
  | "approved-plan"
  | "run-result"
  | "working-note"
  | "shadow-report";

export interface ArchiveArtifactRecord {
  id: string;
  projectId: string;
  sessionId: string;
  taskId?: string;
  kind: ArchiveArtifactKind;
  content: string;
  source: string;
  createdAt: string;
  fingerprint: string;
}

export interface MemorySourceRef {
  kind: "file" | "tool" | "run" | "other";
  source: string;
  description?: string;
  fingerprint?: string;
}

export interface PacketAuditRecord {
  id: string;
  projectId: string;
  taskId: string;
  role: string;
  createdAt: string;
  tokenEstimate: number;
  tokenBudget: number;
  selectedCount: number;
  excludedCount: number;
  sourceStats: Record<string, number>;
  scoreBreakdown: Record<string, unknown>;
}

export interface RetrievalStore {
  upsertKnowledgeDocument(document: KnowledgeDocumentRecord, chunks: KnowledgeChunkRecord[]): void;
  getKnowledgeDocument(projectId: string, path: string): KnowledgeDocumentRecord | undefined;
  listKnowledgePaths(projectId: string): string[];
  deleteKnowledgeDocument(projectId: string, path: string): void;
  searchKnowledge(projectId: string, query: string, limit?: number): SearchHit[];
  upsertArchiveArtifact(artifact: ArchiveArtifactRecord): void;
  searchArchive(projectId: string, query: string, limit?: number): SearchHit[];
  savePacketAudit(record: PacketAuditRecord): void;
  close(): void;
}

const MIGRATIONS = [
  `
  CREATE TABLE IF NOT EXISTS knowledge_documents (
    project_id TEXT NOT NULL, path TEXT NOT NULL, mtime_ms REAL NOT NULL,
    size INTEGER NOT NULL, fingerprint TEXT NOT NULL, language TEXT,
    PRIMARY KEY (project_id, path)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS knowledge_chunks (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, path TEXT NOT NULL,
    line_start INTEGER NOT NULL, line_end INTEGER NOT NULL, content TEXT NOT NULL,
    fingerprint TEXT NOT NULL, language TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS knowledge_chunks_scope ON knowledge_chunks(project_id, path);
  CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(id UNINDEXED, project_id UNINDEXED, path, content, tokenize='unicode61');

  CREATE TABLE IF NOT EXISTS archive_artifacts (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL,
    task_id TEXT, kind TEXT NOT NULL, content TEXT NOT NULL, source TEXT NOT NULL,
    created_at TEXT NOT NULL, fingerprint TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS archive_scope ON archive_artifacts(project_id, created_at);
  CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(id UNINDEXED, project_id UNINDEXED, content, tokenize='unicode61');

  CREATE TABLE IF NOT EXISTS packet_audits (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
    role TEXT NOT NULL, created_at TEXT NOT NULL, token_estimate INTEGER NOT NULL,
    token_budget INTEGER NOT NULL, selected_count INTEGER NOT NULL,
    excluded_count INTEGER NOT NULL, source_stats_json TEXT NOT NULL,
    score_breakdown_json TEXT NOT NULL
  ) STRICT;
  `,
  `
  CREATE TABLE IF NOT EXISTS memory_candidates (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL,
    task_id TEXT NOT NULL, kind TEXT NOT NULL, statement TEXT NOT NULL,
    source_refs_json TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL,
    requested_namespace TEXT NOT NULL, needs_confirmation INTEGER NOT NULL,
    promoted_memory_id TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS memory_candidates_scope ON memory_candidates(project_id, status, created_at);

  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY, namespace TEXT NOT NULL, kind TEXT NOT NULL,
    statement TEXT NOT NULL, status TEXT NOT NULL, source_refs_json TEXT NOT NULL,
    created_at TEXT NOT NULL, validated_at TEXT NOT NULL, project_id TEXT,
    source_session_id TEXT, source_entry_id TEXT, supersedes TEXT, superseded_by TEXT,
    tags_json TEXT NOT NULL, content_fingerprint TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS memories_scope ON memories(namespace, project_id, status, validated_at);
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(id UNINDEXED, statement, tokenize='unicode61');
  `,
  `ALTER TABLE memory_candidates ADD COLUMN source_entry_id TEXT;`,
  // Long-term memory moved to markdown files; the governed-record tables are obsolete.
  `
  DROP TABLE IF EXISTS memories_fts;
  DROP TABLE IF EXISTS memories;
  DROP TABLE IF EXISTS memory_candidates;
  `,
] as const;

function ftsQuery(query: string): string | undefined {
  const terms = query.normalize("NFKC").match(/[\p{L}\p{N}_-]+/gu)?.slice(0, 20);
  return terms?.length ? terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ") : undefined;
}

function objectRow(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

/** The only module coupled to experimental node:sqlite. */
export class NodeSqliteStore implements RetrievalStore {
  readonly #database: DatabaseSync;

  constructor(file: string = ":memory:") {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.#database = new DatabaseSync(file);
    this.#database.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    this.#database.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT;");
    const applied = new Set(
      this.#database.prepare("SELECT version FROM schema_migrations").all().map((row) => Number(objectRow(row).version)),
    );
    for (let index = 0; index < MIGRATIONS.length; index += 1) {
      const version = index + 1;
      if (applied.has(version)) continue;
      this.#database.exec("BEGIN IMMEDIATE");
      try {
        this.#database.exec(MIGRATIONS[index]);
        this.#database.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(version, new Date().toISOString());
        this.#database.exec("COMMIT");
      } catch (error) {
        this.#database.exec("ROLLBACK");
        throw error;
      }
    }
  }

  upsertKnowledgeDocument(document: KnowledgeDocumentRecord, chunks: KnowledgeChunkRecord[]): void {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const oldIds = this.#database.prepare("SELECT id FROM knowledge_chunks WHERE project_id=? AND path=?")
        .all(document.projectId, document.path).map((row) => String(objectRow(row).id));
      const deleteFts = this.#database.prepare("DELETE FROM knowledge_fts WHERE id=?");
      for (const id of oldIds) deleteFts.run(id);
      this.#database.prepare("DELETE FROM knowledge_chunks WHERE project_id=? AND path=?").run(document.projectId, document.path);
      this.#database.prepare(`INSERT INTO knowledge_documents(project_id,path,mtime_ms,size,fingerprint,language)
        VALUES(?,?,?,?,?,?) ON CONFLICT(project_id,path) DO UPDATE SET mtime_ms=excluded.mtime_ms,size=excluded.size,fingerprint=excluded.fingerprint,language=excluded.language`)
        .run(document.projectId, document.path, document.mtimeMs, document.size, document.fingerprint, document.language ?? null);
      const insert = this.#database.prepare("INSERT INTO knowledge_chunks(id,project_id,path,line_start,line_end,content,fingerprint,language) VALUES(?,?,?,?,?,?,?,?)");
      const insertFts = this.#database.prepare("INSERT INTO knowledge_fts(id,project_id,path,content) VALUES(?,?,?,?)");
      for (const chunk of chunks) {
        insert.run(chunk.id, chunk.projectId, chunk.path, chunk.lineStart, chunk.lineEnd, chunk.content, chunk.fingerprint, chunk.language ?? null);
        insertFts.run(chunk.id, chunk.projectId, chunk.path, chunk.content);
      }
      this.#database.exec("COMMIT");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  getKnowledgeDocument(projectId: string, path: string): KnowledgeDocumentRecord | undefined {
    const raw = this.#database.prepare("SELECT * FROM knowledge_documents WHERE project_id=? AND path=?").get(projectId, path);
    if (!raw) return undefined;
    const row = objectRow(raw);
    return { projectId, path, mtimeMs: Number(row.mtime_ms), size: Number(row.size), fingerprint: String(row.fingerprint), language: row.language ? String(row.language) : undefined };
  }

  listKnowledgePaths(projectId: string): string[] {
    return this.#database.prepare("SELECT path FROM knowledge_documents WHERE project_id=? ORDER BY path").all(projectId)
      .map((row) => String(objectRow(row).path));
  }

  deleteKnowledgeDocument(projectId: string, path: string): void {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const ids = this.#database.prepare("SELECT id FROM knowledge_chunks WHERE project_id=? AND path=?").all(projectId, path);
      for (const row of ids) this.#database.prepare("DELETE FROM knowledge_fts WHERE id=?").run(String(objectRow(row).id));
      this.#database.prepare("DELETE FROM knowledge_chunks WHERE project_id=? AND path=?").run(projectId, path);
      this.#database.prepare("DELETE FROM knowledge_documents WHERE project_id=? AND path=?").run(projectId, path);
      this.#database.exec("COMMIT");
    } catch (error) { this.#database.exec("ROLLBACK"); throw error; }
  }

  searchKnowledge(projectId: string, query: string, limit = 20): SearchHit[] {
    const match = ftsQuery(query);
    if (!match) return [];
    return this.#database.prepare(`SELECT c.*, bm25(knowledge_fts, 0, 0, 1, 4) rank FROM knowledge_fts
      JOIN knowledge_chunks c ON c.id=knowledge_fts.id WHERE knowledge_fts MATCH ? AND knowledge_fts.project_id=? ORDER BY rank LIMIT ?`)
      .all(match, projectId, limit).map((raw) => {
        const row = objectRow(raw); const rank = Math.abs(Number(row.rank));
        return { id: String(row.id), content: String(row.content), source: String(row.path), lineStart: Number(row.line_start), lineEnd: Number(row.line_end), score: 1 / (1 + rank), metadata: { language: row.language, fingerprint: row.fingerprint } };
      });
  }

  upsertArchiveArtifact(artifact: ArchiveArtifactRecord): void {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      this.#database.prepare("DELETE FROM archive_fts WHERE id=?").run(artifact.id);
      this.#database.prepare(`INSERT INTO archive_artifacts(id,project_id,session_id,task_id,kind,content,source,created_at,fingerprint)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,session_id=excluded.session_id,task_id=excluded.task_id,kind=excluded.kind,content=excluded.content,source=excluded.source,created_at=excluded.created_at,fingerprint=excluded.fingerprint`)
        .run(artifact.id, artifact.projectId, artifact.sessionId, artifact.taskId ?? null, artifact.kind, artifact.content, artifact.source, artifact.createdAt, artifact.fingerprint);
      this.#database.prepare("INSERT INTO archive_fts(id,project_id,content) VALUES(?,?,?)").run(artifact.id, artifact.projectId, artifact.content);
      this.#database.exec("COMMIT");
    } catch (error) { this.#database.exec("ROLLBACK"); throw error; }
  }

  searchArchive(projectId: string, query: string, limit = 20): SearchHit[] {
    const match = ftsQuery(query);
    if (!match) return [];
    return this.#database.prepare(`SELECT a.*, bm25(archive_fts, 0, 0, 3) rank FROM archive_fts
      JOIN archive_artifacts a ON a.id=archive_fts.id WHERE archive_fts MATCH ? AND archive_fts.project_id=? ORDER BY rank LIMIT ?`)
      .all(match, projectId, limit).map((raw) => {
        const row = objectRow(raw); const rank = Math.abs(Number(row.rank));
        return { id: String(row.id), content: String(row.content), source: String(row.source), score: 1 / (1 + rank), metadata: { sessionId: row.session_id, taskId: row.task_id, kind: row.kind, createdAt: row.created_at, fingerprint: row.fingerprint } };
      });
  }

  savePacketAudit(record: PacketAuditRecord): void {
    this.#database.prepare(`INSERT OR REPLACE INTO packet_audits(id,project_id,task_id,role,created_at,token_estimate,token_budget,selected_count,excluded_count,source_stats_json,score_breakdown_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(record.id, record.projectId, record.taskId, record.role, record.createdAt, record.tokenEstimate, record.tokenBudget, record.selectedCount, record.excludedCount, JSON.stringify(record.sourceStats), JSON.stringify(record.scoreBreakdown));
  }

  close(): void { this.#database.close(); }
}
