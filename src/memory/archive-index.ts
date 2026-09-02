import { createHash } from "node:crypto";
import type { ArchiveArtifactKind, ArchiveArtifactRecord, RetrievalStore } from "./sqlite.js";

const CURATED_KINDS = new Set<ArchiveArtifactKind>([
  "user-message", "approved-plan", "run-result", "working-note", "shadow-report",
]);

export interface ArchiveArtifactInput {
  id: string;
  projectId: string;
  sessionId: string;
  taskId?: string;
  kind: ArchiveArtifactKind;
  content: string;
  source: string;
  createdAt?: string;
}

/** Indexes curated session artifacts; raw thinking, assistant speculation, and tool output have no accepted kind. */
export class SessionArchiveIndex {
  constructor(readonly store: RetrievalStore) {}

  add(input: ArchiveArtifactInput): ArchiveArtifactRecord {
    if (!CURATED_KINDS.has(input.kind)) throw new Error(`Session artifact kind is not indexable: ${input.kind}`);
    if (!input.id.trim() || !input.projectId.trim() || !input.sessionId.trim() || !input.content.trim()) {
      throw new Error("Archive artifacts require id, project, session, and content");
    }
    const artifact: ArchiveArtifactRecord = {
      ...input,
      createdAt: input.createdAt ?? new Date().toISOString(),
      fingerprint: createHash("sha256").update(input.content).digest("hex"),
    };
    this.store.upsertArchiveArtifact(artifact);
    return artifact;
  }

  /** Recent artifacts, newest first, for inspection and export. */
  list(projectId: string, limit = 50): ArchiveArtifactRecord[] {
    return this.store.listArchiveArtifacts(projectId, limit);
  }
}
