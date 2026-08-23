import { createHash, randomUUID } from "node:crypto";
import type { MemoryCandidateDraft, WorkingNoteDraft } from "../agent-runtime/results.js";
import type { SessionArchiveIndex } from "./archive-index.js";
import type {
  MemoryCandidateRecord,
  MemoryKind,
  MemoryNamespace,
  MemoryRecord,
  MemorySourceRef,
  RetrievalStore,
  SearchHit,
} from "./sqlite.js";

export const WORKING_NOTE_ENTRY = "context-agent/working-note/v1";
export const MEMORY_CANDIDATE_ENTRY = "context-agent/memory-candidate/v1";

export interface SessionEntryWriter {
  appendCustomEntry(customType: string, data?: unknown): string | void;
}

export interface WorkingNoteRecord {
  id: string;
  projectId: string;
  sessionId: string;
  taskId: string;
  kind: WorkingNoteDraft["kind"];
  content: string;
  sourceRefs: MemorySourceRef[];
  createdAt: string;
}

export interface AcceptWorkingNoteOptions {
  actor: "orchestrator" | "research" | "execution" | "shadow";
  projectId: string;
  sessionId: string;
  taskId: string;
  draft: WorkingNoteDraft;
}

/** Keeps task-scoped notes in Session custom entries, then projects them into the curated archive. */
export class WorkingNoteManager {
  readonly #active = new Map<string, WorkingNoteRecord[]>();

  constructor(readonly session: SessionEntryWriter, readonly archive: SessionArchiveIndex) {}

  accept(options: AcceptWorkingNoteOptions): WorkingNoteRecord {
    if (options.actor !== "orchestrator") throw new Error("Only the Orchestrator may accept a Working Note draft");
    if (!options.draft.content.trim()) throw new Error("Working Note content is required");
    const note: WorkingNoteRecord = {
      id: randomUUID(), projectId: options.projectId, sessionId: options.sessionId, taskId: options.taskId,
      kind: options.draft.kind, content: options.draft.content.trim(), sourceRefs: options.draft.sourceRefs,
      createdAt: new Date().toISOString(),
    };
    this.session.appendCustomEntry(WORKING_NOTE_ENTRY, note);
    const notes = this.#active.get(note.taskId) ?? [];
    notes.push(note); this.#active.set(note.taskId, notes);
    return structuredClone(note);
  }

  list(taskId: string): WorkingNoteRecord[] {
    return structuredClone(this.#active.get(taskId) ?? []);
  }

  settle(taskId: string): WorkingNoteRecord[] {
    const notes = this.#active.get(taskId) ?? [];
    for (const note of notes) {
      this.archive.add({ id: `working-note:${note.id}`, projectId: note.projectId, sessionId: note.sessionId,
        taskId: note.taskId, kind: "working-note", content: `[${note.kind}] ${note.content}`,
        source: `session:${note.sessionId}:working-note:${note.id}`, createdAt: note.createdAt });
    }
    this.#active.delete(taskId);
    return structuredClone(notes);
  }

  restore(notes: readonly WorkingNoteRecord[]): void {
    for (const note of notes) {
      const current = this.#active.get(note.taskId) ?? [];
      if (!current.some((item) => item.id === note.id)) current.push(structuredClone(note));
      this.#active.set(note.taskId, current);
    }
  }
}

export interface CaptureMemoryCandidateOptions {
  projectId: string;
  sessionId: string;
  taskId: string;
  draft: MemoryCandidateDraft;
  requestedNamespace?: MemoryNamespace;
  explicitRemember?: boolean;
  verifiedProjectEvidence?: boolean;
  headless?: boolean;
  sourceFingerprints?: Readonly<Record<string, string>>;
  tags?: string[];
}

export interface PromoteMemoryOptions {
  tags?: string[];
  supersedes?: string;
}

function fingerprint(content: string): string {
  return createHash("sha256").update(content.normalize("NFKC")).digest("hex");
}

function withFingerprints(refs: MemoryCandidateDraft["sourceRefs"], values?: Readonly<Record<string, string>>): MemorySourceRef[] {
  return refs.map((ref) => ({ ...ref, fingerprint: values?.[ref.source] }));
}

/** SQLite-authoritative long-term memory lifecycle and deterministic promotion policy. */
export class MemoryService {
  constructor(
    readonly store: Pick<RetrievalStore,
      "upsertMemoryCandidate" | "getMemoryCandidate" | "listMemoryCandidates" | "upsertMemory" | "getMemory" |
      "listMemories" | "searchMemories" | "supersedeMemory" | "setMemoryStatus" | "invalidateMemoriesBySource">,
    readonly session?: SessionEntryWriter,
  ) {}

  capture(options: CaptureMemoryCandidateOptions): { candidate: MemoryCandidateRecord; memory?: MemoryRecord } {
    if (!options.draft.statement.trim()) throw new Error("Memory Candidate statement is required");
    const namespace = options.requestedNamespace ?? "project";
    if (namespace === "global" && options.draft.kind !== "user-preference") {
      throw new Error("Global memory only accepts stable user preferences");
    }
    const autoPromote = options.explicitRemember === true ||
      (options.draft.kind === "project-fact" && options.verifiedProjectEvidence === true);
    const candidate: MemoryCandidateRecord = {
      id: randomUUID(), projectId: options.projectId, sessionId: options.sessionId, taskId: options.taskId,
      kind: options.draft.kind, statement: options.draft.statement.trim(),
      sourceRefs: withFingerprints(options.draft.sourceRefs, options.sourceFingerprints), createdAt: new Date().toISOString(),
      status: "pending", requestedNamespace: namespace,
      needsConfirmation: !autoPromote || (options.headless === true && !autoPromote),
    };
    this.store.upsertMemoryCandidate(candidate);
    const sourceEntryId = this.session?.appendCustomEntry(MEMORY_CANDIDATE_ENTRY, candidate);
    if (typeof sourceEntryId === "string") {
      candidate.sourceEntryId = sourceEntryId;
      this.store.upsertMemoryCandidate(candidate);
    }
    if (!autoPromote) return { candidate };
    const memory = this.promote(candidate.id, options.explicitRemember === true, { tags: options.tags });
    return { candidate: this.store.getMemoryCandidate(candidate.id)!, memory };
  }

  promote(candidateId: string, confirmed = false, options: PromoteMemoryOptions = {}): MemoryRecord {
    const candidate = this.store.getMemoryCandidate(candidateId);
    if (!candidate) throw new Error(`Unknown Memory Candidate: ${candidateId}`);
    if (candidate.status !== "pending") throw new Error(`Memory Candidate is already ${candidate.status}`);
    if (candidate.needsConfirmation && !confirmed) throw new Error("Memory Candidate requires confirmation");
    const now = new Date().toISOString();
    const memory: MemoryRecord = {
      id: randomUUID(), namespace: candidate.requestedNamespace, kind: candidate.kind, statement: candidate.statement,
      status: "valid", sourceRefs: candidate.sourceRefs, createdAt: now, validatedAt: now,
      projectId: candidate.requestedNamespace === "project" ? candidate.projectId : undefined,
      sourceSessionId: candidate.sessionId, sourceEntryId: candidate.sourceEntryId, tags: [...new Set(options.tags ?? [])],
      contentFingerprint: fingerprint(candidate.statement), supersedes: options.supersedes,
    };
    if (options.supersedes) this.store.supersedeMemory(options.supersedes, memory);
    else this.store.upsertMemory(memory);
    this.store.upsertMemoryCandidate({ ...candidate, status: "promoted", needsConfirmation: false, promotedMemoryId: memory.id });
    return memory;
  }

  reject(candidateId: string): MemoryCandidateRecord {
    const candidate = this.store.getMemoryCandidate(candidateId);
    if (!candidate) throw new Error(`Unknown Memory Candidate: ${candidateId}`);
    if (candidate.status !== "pending") throw new Error(`Memory Candidate is already ${candidate.status}`);
    const rejected = { ...candidate, status: "rejected" as const, needsConfirmation: false };
    this.store.upsertMemoryCandidate(rejected);
    return rejected;
  }

  recall(projectId: string, query: string, limit = 20): SearchHit[] {
    return this.store.searchMemories(projectId, query, limit);
  }

  list(projectId: string, includeInvalid = false): MemoryRecord[] {
    return this.store.listMemories(projectId, includeInvalid);
  }

  pending(projectId: string): MemoryCandidateRecord[] {
    return this.store.listMemoryCandidates(projectId, "pending");
  }

  invalidateSource(source: string, currentFingerprint: string): string[] {
    return this.store.invalidateMemoriesBySource(source, currentFingerprint);
  }

  forget(memoryId: string): MemoryRecord {
    const memory = this.store.getMemory(memoryId);
    if (!memory) throw new Error(`Unknown memory: ${memoryId}`);
    return this.store.setMemoryStatus(memoryId, "rejected");
  }

  revalidate(memoryId: string, sourceFingerprints: Readonly<Record<string, string>> = {}): MemoryRecord {
    const memory = this.store.getMemory(memoryId);
    if (!memory) throw new Error(`Unknown memory: ${memoryId}`);
    if (memory.status === "superseded" || memory.status === "rejected") throw new Error(`Cannot revalidate ${memory.status} memory`);
    const mismatched = memory.sourceRefs.filter((ref) => ref.fingerprint && sourceFingerprints[ref.source] !== ref.fingerprint);
    if (mismatched.length > 0) throw new Error(`Memory sources were not revalidated: ${mismatched.map((ref) => ref.source).join(", ")}`);
    return this.store.setMemoryStatus(memoryId, "valid", new Date().toISOString());
  }

  export(projectId: string, includeInvalid = true): { exportedAt: string; projectId: string; memories: MemoryRecord[]; pending: MemoryCandidateRecord[] } {
    return { exportedAt: new Date().toISOString(), projectId, memories: this.list(projectId, includeInvalid), pending: this.pending(projectId) };
  }

  correct(memoryId: string, statement: string, sourceRefs: MemorySourceRef[], tags: string[] = []): MemoryRecord {
    const prior = this.store.getMemory(memoryId);
    if (!prior) throw new Error(`Unknown memory: ${memoryId}`);
    const now = new Date().toISOString();
    const replacement: MemoryRecord = { ...prior, id: randomUUID(), statement: statement.trim(), sourceRefs,
      status: "valid", createdAt: now, validatedAt: now, supersedes: memoryId, supersededBy: undefined,
      tags: [...new Set(tags)], contentFingerprint: fingerprint(statement) };
    this.store.supersedeMemory(memoryId, replacement);
    return replacement;
  }
}

export function memoryCandidateToDraft(kind: MemoryKind, statement: string, sourceRefs: MemorySourceRef[]): MemoryCandidateDraft {
  return { kind, statement, sourceRefs };
}
