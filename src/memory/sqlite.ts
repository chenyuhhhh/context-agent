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
  deleteKnowledgeDocument(projectId: string, path: string): void;
  upsertArchiveArtifact(artifact: ArchiveArtifactRecord): void;
  listArchiveArtifacts(projectId: string, limit?: number): ArchiveArtifactRecord[];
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
  // Retrieval into the packet was removed: the model reaches code through read/grep/find instead.
  `
  DROP TABLE IF EXISTS knowledge_fts;
  DROP TABLE IF EXISTS knowledge_chunks;
  DROP TABLE IF EXISTS knowledge_documents;
  DROP TABLE IF EXISTS archive_fts;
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

  upsertArchiveArtifact(artifact: ArchiveArtifactRecord): void {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      this.#database.prepare(`INSERT INTO archive_artifacts(id,project_id,session_id,task_id,kind,content,source,created_at,fingerprint)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,session_id=excluded.session_id,task_id=excluded.task_id,kind=excluded.kind,content=excluded.content,source=excluded.source,created_at=excluded.created_at,fingerprint=excluded.fingerprint`)
        .run(artifact.id, artifact.projectId, artifact.sessionId, artifact.taskId ?? null, artifact.kind, artifact.content, artifact.source, artifact.createdAt, artifact.fingerprint);
      this.#database.exec("COMMIT");
    } catch (error) { this.#database.exec("ROLLBACK"); throw error; }
  }

  /**
   * Recent curated artifacts, newest first.
   *
   * The archive exists for inspection and export, not retrieval: nothing from it is injected into a
   * packet, so it needs an ordered read rather than a search index.
   */
  listArchiveArtifacts(projectId: string, limit = 50): ArchiveArtifactRecord[] {
    return this.#database.prepare(
      "SELECT * FROM archive_artifacts WHERE project_id=? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(projectId, limit).map((raw) => {
        const row = objectRow(raw);
        return { id: String(row.id), projectId: String(row.project_id), sessionId: String(row.session_id),
          taskId: row.task_id ? String(row.task_id) : undefined,
          kind: String(row.kind) as ArchiveArtifactKind, content: String(row.content),
          source: String(row.source), createdAt: String(row.created_at), fingerprint: String(row.fingerprint) };
      });
  }


  savePacketAudit(record: PacketAuditRecord): void {
    this.#database.prepare(`INSERT OR REPLACE INTO packet_audits(id,project_id,task_id,role,created_at,token_estimate,token_budget,selected_count,excluded_count,source_stats_json,score_breakdown_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(record.id, record.projectId, record.taskId, record.role, record.createdAt, record.tokenEstimate, record.tokenBudget, record.selectedCount, record.excludedCount, JSON.stringify(record.sourceStats), JSON.stringify(record.scoreBreakdown));
  }

  close(): void { this.#database.close(); }
}
