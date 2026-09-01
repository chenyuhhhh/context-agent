import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { KnowledgeIndex } from "../memory/knowledge-index.js";
import type { MemoryStore } from "../memory/memory-store.js";
import type { RetrievalStore } from "../memory/sqlite.js";
import { gatherContext } from "./gather.js";
import { ContextPacketBuilder, createContextCandidate, type ContextCandidate, type ContextPacket } from "./context-packet.js";
import { loadProjectInstructions } from "./project-instructions.js";

export interface ProductContextRuntimeState {
  taskId?: string;
  query?: string;
  packet?: ContextPacket;
}

export interface ProductContextExtensionOptions {
  projectId: string;
  store: RetrievalStore;
  knowledgeIndex: KnowledgeIndex;
  /** Curated memory documents injected verbatim; omit to disable memory in the packet. */
  memoryStore?: MemoryStore;
  contextWindow?: number;
  includeMemory?: boolean;
  /** Workspace root used to load project instruction files. Defaults to `projectId`. */
  root?: string;
  /** Trusted projects grant AGENTS.md/CLAUDE.md instruction authority. */
  trusted?: boolean;
  state?: ProductContextRuntimeState;
  onPacket?: (packet: ContextPacket) => void;
}

/**
 * Load curated memory documents.
 *
 * Curated memory is small and already consolidated, so it is injected whole rather than retrieved:
 * partial recall of a merged document is more misleading than omitting it.
 */
async function loadCuratedMemory(store: MemoryStore, projectId: string): Promise<ContextCandidate[]> {
  const candidates: ContextCandidate[] = [];
  for (const scope of ["global", "workspace"] as const) {
    const content = await store.readCurated(scope);
    if (!content) continue;
    candidates.push(createContextCandidate({
      id: `memory:${scope}`, sourceType: "memory", sourceLocation: store.memoryFile(scope),
      content, projectId, section: "Validated Memories",
    }));
  }
  return candidates;
}

/** Product-owned Pi context hook. Packets are added to the request only and never appended to Session JSONL. */
export function createProductContextExtension(options: ProductContextExtensionOptions): ExtensionFactory {
  return (pi) => {
    const builder = new ContextPacketBuilder(options.store);
    let query = "";
    let taskId = "";
    let sequence = 0;
    let instructions: ContextCandidate[] = [];
    let memories: ContextCandidate[] = [];
    let instructionsLoaded = false;

    pi.on("input", async (event) => {
      query = event.text;
      instructions = await loadProjectInstructions({
        root: options.root ?? options.projectId, projectId: options.projectId, trusted: options.trusted === true,
      });
      memories = options.includeMemory === false || !options.memoryStore
        ? []
        : await loadCuratedMemory(options.memoryStore, options.projectId);
      instructionsLoaded = true;
      taskId = `task-${++sequence}`;
      if (options.state) { options.state.query = query; options.state.taskId = taskId; options.state.packet = undefined; }
      builder.invalidate();
    });

    pi.on("tool_execution_end", async (event) => {
      if (!["edit", "write", "bash"].includes(event.toolName)) return;
      await options.knowledgeIndex.update();
      builder.invalidate();
    });

    pi.on("context", (event) => {
      if (!query || !taskId || !instructionsLoaded) return;
      const task = createContextCandidate({
        id: `${taskId}:user`, sourceType: "current-user", sourceLocation: "current user request",
        content: query, projectId: options.projectId, taskId, section: "Task",
      });
      const candidates = gatherContext({
        projectId: options.projectId, taskId, query, current: [task, ...instructions, ...memories],
        store: options.store,
      });
      const packet = builder.build({
        projectId: options.projectId, taskId, role: "orchestrator", query, candidates,
        budget: { contextWindow: options.contextWindow ?? 128_000 },
      });
      if (options.state) options.state.packet = packet;
      options.onPacket?.(packet);
      return {
        messages: [...event.messages, { role: "user" as const, content: packet.rendered, timestamp: Date.now() }],
      };
    });
  };
}
