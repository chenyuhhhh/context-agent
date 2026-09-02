import { randomUUID } from "node:crypto";
import type { WorkingNoteDraft } from "../agent-runtime/results.js";
import type { SessionArchiveIndex } from "./archive-index.js";
import type { MemorySourceRef } from "./sqlite.js";

export const WORKING_NOTE_ENTRY = "context-agent/working-note/v1";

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
