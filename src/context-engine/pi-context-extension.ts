import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { KnowledgeIndex } from "../memory/knowledge-index.js";
import type { RetrievalStore } from "../memory/sqlite.js";
import { gatherContext } from "./gather.js";
import { ContextPacketBuilder, createContextCandidate, type ContextPacket } from "./context-packet.js";

export interface ProductContextRuntimeState {
  taskId?: string;
  query?: string;
  packet?: ContextPacket;
}

export interface ProductContextExtensionOptions {
  projectId: string;
  store: RetrievalStore;
  knowledgeIndex: KnowledgeIndex;
  contextWindow?: number;
  includeMemory?: boolean;
  state?: ProductContextRuntimeState;
  onPacket?: (packet: ContextPacket) => void;
}

/** Product-owned Pi context hook. Packets are added to the request only and never appended to Session JSONL. */
export function createProductContextExtension(options: ProductContextExtensionOptions): ExtensionFactory {
  return (pi) => {
    const builder = new ContextPacketBuilder(options.store);
    let query = "";
    let taskId = "";
    let sequence = 0;

    pi.on("input", (event) => {
      query = event.text;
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
      if (!query || !taskId) return;
      const task = createContextCandidate({
        id: `${taskId}:user`, sourceType: "current-user", sourceLocation: "current user request",
        content: query, projectId: options.projectId, taskId, section: "Task",
      });
      const candidates = gatherContext({
        projectId: options.projectId, taskId, query, current: [task],
        store: options.includeMemory === false
          ? {
              searchMemories: () => [],
              searchKnowledge: options.store.searchKnowledge.bind(options.store),
              searchArchive: options.store.searchArchive.bind(options.store),
            }
          : options.store,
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
