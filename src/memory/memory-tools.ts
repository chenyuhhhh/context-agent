import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MemoryService } from "./memory-service.js";
import type { RetrievalStore } from "./sqlite.js";

export interface MemoryToolContext {
  memory: MemoryService;
  store: Pick<RetrievalStore, "getKnowledgeDocument">;
  projectId: string;
  sessionId: string;
  taskId: () => string | undefined;
}

/** Governed model-callable memory admission and inspection for memory-enabled variants. */
export function createMemoryTools(context: MemoryToolContext) {
  const rememberProjectFact = defineTool({
    name: "remember_project_fact",
    label: "Remember Project Fact",
    description: "Store a project-scoped fact only when the user explicitly asked to remember it or a current indexed source file directly supports it.",
    promptSnippet: "Admit an evidenced project fact into governed long-term memory",
    promptGuidelines: ["Use remember_project_fact only for durable project facts with a current supporting file; never store guesses, task chatter, secrets, or temporary observations."],
    parameters: Type.Object({
      statement: Type.String({ minLength: 1 }),
      sourcePath: Type.String({ minLength: 1, description: "Indexed project-relative source path supporting the fact." }),
      explicitUserRequest: Type.Boolean({ description: "True only when the current user explicitly requested durable memory." }),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      const taskId = context.taskId();
      if (!taskId) throw new Error("No active Task exists for memory admission");
      const sourcePath = params.sourcePath.replace(/^\.\//, "");
      const document = context.store.getKnowledgeDocument(context.projectId, sourcePath);
      if (!document) throw new Error(`Memory source is not currently indexed: ${sourcePath}`);
      const captured = context.memory.capture({
        projectId: context.projectId, sessionId: context.sessionId, taskId,
        draft: { kind: "project-fact", statement: params.statement,
          sourceRefs: [{ kind: "file", source: sourcePath, description: "Current indexed project evidence" }] },
        explicitRemember: params.explicitUserRequest,
        verifiedProjectEvidence: true,
        sourceFingerprints: { [sourcePath]: document.fingerprint },
      });
      return { content: [{ type: "text" as const, text: `Stored project memory ${captured.memory?.id ?? captured.candidate.id}: ${captured.candidate.statement}` }],
        details: { candidateId: captured.candidate.id, memoryId: captured.memory?.id, status: captured.memory?.status ?? captured.candidate.status } };
    },
  });

  const searchMemory = defineTool({
    name: "search_memory",
    label: "Search Memory",
    description: "Inspect valid governed memories in the current project namespace. Invalid and cross-project memories are excluded.",
    parameters: Type.Object({ query: Type.String({ minLength: 1 }), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })) }),
    async execute(_id, params) {
      const hits = context.memory.recall(context.projectId, params.query, params.limit ?? 10);
      return { content: [{ type: "text" as const, text: hits.length ? hits.map((hit) => `- ${hit.content} [${hit.source}]`).join("\n") : "No valid matching memory." }],
        details: { hits } };
    },
  });
  return [rememberProjectFact, searchMemory];
}
