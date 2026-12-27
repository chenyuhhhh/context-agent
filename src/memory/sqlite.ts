import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ArchiveArtifactKind =
  | "user-message"
  | "run-result"
  | "working-note";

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
}

export interface RetrievalStore {
  upsertArchiveArtifact(artifact: ArchiveArtifactRecord): void;
  listArchiveArtifacts(projectId: string, limit?: number): ArchiveArtifactRecord[];
  savePacketAudit(record: PacketAuditRecord): void;
  close(): void;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS archive_artifacts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    task_id TEXT,
    kind TEXT NOT NULL,
    content TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    fingerprint TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS archive_scope ON archive_artifacts(project_id, created_at);

  CREATE TABLE IF NOT EXISTS packet_audits (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    role TEXT NOT NULL,
    created_at TEXT NOT NULL,
    token_estimate INTEGER NOT NULL,
    token_budget INTEGER NOT NULL,
    selected_count INTEGER NOT NULL,
    excluded_count INTEGER NOT NULL,
    source_stats_json TEXT NOT NULL
  ) STRICT;
`;

const PACKET_AUDIT_COLUMNS = new Set([
  "id",
  "project_id",
  "task_id",
  "role",
  "created_at",
  "token_estimate",
  "token_budget",
  "selected_count",
  "excluded_count",
  "source_stats_json",
]);

function objectRow(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

/** Audit and session-archive store backed by `node:sqlite`. */
export class NodeSqliteStore implements RetrievalStore {
  readonly #database: DatabaseSync;

  constructor(file: string = ":memory:") {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.#database = new DatabaseSync(file);
    try {
      this.#database.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
      this.#database.exec(SCHEMA);
      this.#migrateLegacyPacketAudits();
    } catch (error) {
      this.#database.close();
      throw error;
    }
  }

  #hasLegacyRequiredPacketAuditColumns(): boolean {
    const columns = this.#database.prepare("PRAGMA table_info(packet_audits)").all().map(objectRow);
    return columns.some(
      (column) =>
        !PACKET_AUDIT_COLUMNS.has(String(column.name)) &&
        Number(column.notnull) === 1 &&
        column.dflt_value === null,
    );
  }

  /**
   * Drop legacy NOT NULL columns (such as v0.1 `score_breakdown_json`) from `packet_audits` while
   * preserving existing audit rows, so upgrades from earlier schemas never fail context-packet writes.
   */
  #migrateLegacyPacketAudits(): void {
    if (!this.#hasLegacyRequiredPacketAuditColumns()) return;
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      if (this.#hasLegacyRequiredPacketAuditColumns()) {
        this.#database.exec(`
          CREATE TABLE packet_audits_v2 (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            task_id TEXT NOT NULL,
            role TEXT NOT NULL,
            created_at TEXT NOT NULL,
            token_estimate INTEGER NOT NULL,
            token_budget INTEGER NOT NULL,
            selected_count INTEGER NOT NULL,
            excluded_count INTEGER NOT NULL,
            source_stats_json TEXT NOT NULL
          ) STRICT;
          INSERT INTO packet_audits_v2(
            id,project_id,task_id,role,created_at,token_estimate,token_budget,selected_count,excluded_count,source_stats_json
          )
          SELECT
            id,project_id,task_id,role,created_at,token_estimate,token_budget,selected_count,excluded_count,source_stats_json
          FROM packet_audits;
          DROP TABLE packet_audits;
          ALTER TABLE packet_audits_v2 RENAME TO packet_audits;
        `);
      }
      this.#database.exec("COMMIT");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  upsertArchiveArtifact(artifact: ArchiveArtifactRecord): void {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      this.#database
        .prepare(
          `INSERT INTO archive_artifacts(id,project_id,session_id,task_id,kind,content,source,created_at,fingerprint)
           VALUES(?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET
             project_id=excluded.project_id,
             session_id=excluded.session_id,
             task_id=excluded.task_id,
             kind=excluded.kind,
             content=excluded.content,
             source=excluded.source,
             created_at=excluded.created_at,
             fingerprint=excluded.fingerprint`,
        )
        .run(
          artifact.id,
          artifact.projectId,
          artifact.sessionId,
          artifact.taskId ?? null,
          artifact.kind,
          artifact.content,
          artifact.source,
          artifact.createdAt,
          artifact.fingerprint,
        );
      this.#database.exec("COMMIT");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  listArchiveArtifacts(projectId: string, limit = 50): ArchiveArtifactRecord[] {
    return this.#database
      .prepare("SELECT * FROM archive_artifacts WHERE project_id=? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(projectId, limit)
      .map((raw) => {
        const row = objectRow(raw);
        return {
          id: String(row.id),
          projectId: String(row.project_id),
          sessionId: String(row.session_id),
          taskId: row.task_id ? String(row.task_id) : undefined,
          kind: String(row.kind) as ArchiveArtifactKind,
          content: String(row.content),
          source: String(row.source),
          createdAt: String(row.createdAt ?? row.created_at),
          fingerprint: String(row.fingerprint),
        };
      });
  }

  savePacketAudit(record: PacketAuditRecord): void {
    this.#database
      .prepare(
        `INSERT OR REPLACE INTO packet_audits(
          id,project_id,task_id,role,created_at,token_estimate,token_budget,selected_count,excluded_count,source_stats_json
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        record.id,
        record.projectId,
        record.taskId,
        record.role,
        record.createdAt,
        record.tokenEstimate,
        record.tokenBudget,
        record.selectedCount,
        record.excludedCount,
        JSON.stringify(record.sourceStats),
      );
  }

  close(): void {
    this.#database.close();
  }
}
