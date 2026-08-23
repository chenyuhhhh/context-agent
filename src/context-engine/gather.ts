import type { ContextCandidate } from "./context-packet.js";
import { createContextCandidate } from "./context-packet.js";
import type { RetrievalStore } from "../memory/sqlite.js";

export interface GatherContextOptions {
  projectId: string;
  taskId: string;
  query: string;
  current: ContextCandidate[];
  memories?: ContextCandidate[];
  artifacts?: ContextCandidate[];
  store?: Pick<RetrievalStore, "searchKnowledge" | "searchArchive" | "searchMemories">;
  limitPerIndex?: number;
}

/** Gather is additive and attributed; hard filtering remains the Select phase's responsibility. */
export function gatherContext(options: GatherContextOptions): ContextCandidate[] {
  const gathered = [...options.current, ...(options.memories ?? []), ...(options.artifacts ?? [])];
  if (!options.store) return gathered;
  const limit = options.limitPerIndex ?? 20;
  for (const hit of options.store.searchMemories(options.projectId, options.query, limit)) {
    gathered.push(createContextCandidate({
      id: `memory:${hit.id}`, sourceType: "memory", sourceLocation: hit.source,
      content: hit.content, projectId: options.projectId, section: "Validated Memories", normative: false,
      authority: 0.75, collectedAt: typeof hit.metadata.validatedAt === "string" ? hit.metadata.validatedAt : undefined,
      contentFingerprint: typeof hit.metadata.fingerprint === "string" ? hit.metadata.fingerprint : undefined,
    }));
  }
  for (const hit of options.store.searchKnowledge(options.projectId, options.query, limit)) {
    gathered.push(createContextCandidate({
      id: `knowledge:${hit.id}`, sourceType: "current-code", sourceLocation: `${hit.source}:${hit.lineStart ?? 1}-${hit.lineEnd ?? 1}`,
      content: hit.content, projectId: options.projectId, taskId: options.taskId, section: "Current Evidence", normative: false,
      authority: 0.9,
    }));
  }
  for (const hit of options.store.searchArchive(options.projectId, options.query, limit)) {
    const kind = String(hit.metadata.kind ?? "session-archive");
    gathered.push(createContextCandidate({
      id: `archive:${hit.id}`,
      sourceType: kind === "run-result" ? "run-result" : kind === "working-note" ? "working-note" : kind === "shadow-report" ? "shadow-report" : "session-archive",
      sourceLocation: hit.source, content: hit.content, projectId: options.projectId,
      taskId: typeof hit.metadata.taskId === "string" ? hit.metadata.taskId : undefined,
      section: kind === "shadow-report" ? "Shadow Reports" : kind === "run-result" ? "Prior Agent Results" : kind === "working-note" ? "Open Questions" : "Prior Agent Results",
      normative: kind === "approved-plan",
    }));
  }
  return gathered;
}
