import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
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
  /** Used only to persist packet audits. */
  store: RetrievalStore;
  /** Curated memory documents injected verbatim; omit to disable memory in the packet. */
  memoryStore?: MemoryStore;
  contextWindow?: number;
  includeMemory?: boolean;
  /** Workspace root used to load project instruction files. Defaults to `projectId`. */
  root?: string;
  /**
   * Whether the project's instruction file may direct the agent.
   *
   * Queried per turn rather than captured once, so granting or revoking trust applies to the running
   * session instead of only the next one.
   */
  trusted?: boolean | (() => boolean | Promise<boolean>);
  state?: ProductContextRuntimeState;
  /** Product lifecycle owns task identity; standalone users may omit this. */
  currentTask?: () => { taskId?: string; query?: string };
  onPacket?: (packet: ContextPacket) => void;
}

/** Beyond this a document is summarized by section headings rather than injected whole. */
const MAX_WHOLE_DOCUMENT_CHARS = 8_000;

/**
 * Load curated memory documents.
 *
 * Curated memory is small and already consolidated, so it is normally injected whole: partial recall
 * of a merged document is more misleading than omitting it. A document that has outgrown the budget
 * is reduced to its section headings instead, which keeps per-turn cost bounded and tells the model
 * what exists so it can search for the rest.
 */
async function loadCuratedMemory(store: MemoryStore, projectId: string): Promise<ContextCandidate[]> {
  const candidates: ContextCandidate[] = [];
  for (const scope of ["global", "workspace"] as const) {
    const document = await store.readCuratedDocument(scope);
    if (!document) continue;
    const oversized = document.content.length > MAX_WHOLE_DOCUMENT_CHARS;
    const content = oversized ? outline(document.content, store.memoryFile(scope)) : document.content;
    candidates.push(createContextCandidate({
      id: `memory:${scope}`, sourceType: "memory", sourceLocation: store.memoryFile(scope),
      content, projectId, section: "Curated Memory", collectedAt: document.modifiedAt,
    }));
  }
  return candidates;
}

/** A document with pathologically many headings must not defeat the size bound it triggered. */
const MAX_OUTLINE_HEADINGS = 60;
const MAX_OUTLINE_CHARS = 4_000;

function outline(content: string, file: string): string {
  const all = content.split("\n").filter((line) => /^#{1,3}\s+/.test(line));
  const headings = all.slice(0, MAX_OUTLINE_HEADINGS).map((line) => line.slice(0, 120));
  const lines = [
    `This memory document is too large to include in full. Its sections are listed below; read ${file} for the details.`,
    ...headings,
  ];
  if (all.length > headings.length) lines.push(`(${all.length - headings.length} further sections not listed.)`);
  const rendered = lines.join("\n");
  return rendered.length > MAX_OUTLINE_CHARS ? `${rendered.slice(0, MAX_OUTLINE_CHARS)}\n(outline truncated)` : rendered;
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
      if (event.source === "extension" || event.streamingBehavior) return;
      const current = options.currentTask?.();
      query = current?.query ?? event.text;
      const trusted = typeof options.trusted === "function" ? await options.trusted() : options.trusted === true;
      instructions = await loadProjectInstructions({
        root: options.root ?? options.projectId, projectId: options.projectId, trusted,
      });
      memories = options.includeMemory === false || !options.memoryStore
        ? []
        : await loadCuratedMemory(options.memoryStore, options.projectId);
      instructionsLoaded = true;
      taskId = current?.taskId ?? `task-${++sequence}`;
      if (options.state) { options.state.query = query; options.state.taskId = taskId; options.state.packet = undefined; }
      builder.invalidate();
    });

    pi.on("tool_execution_end", (event) => {
      // The packet holds no retrieved code, so a workspace change only invalidates the cached packet
      // rather than requiring an index rebuild.
      if (!["edit", "write", "bash"].includes(event.toolName)) return;
      builder.invalidate();
    });

    pi.on("context", (event) => {
      if (!query || !taskId || !instructionsLoaded) return;
      const task = createContextCandidate({
        id: `${taskId}:user`, sourceType: "current-user", sourceLocation: "current user request",
        content: query, projectId: options.projectId, taskId, section: "Task",
      });
      const candidates = gatherContext({ current: [task, ...instructions, ...memories] });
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
