import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { formatGroundingNotice, verifyMemoryGrounding } from "../memory/grounding.js";
import type { MemoryStore } from "../memory/memory-store.js";
import type { RetrievalStore } from "../memory/sqlite.js";
import { gatherContext } from "./gather.js";
import {
  ContextPacketBuilder,
  createContextCandidate,
  type ContextCandidate,
  type ContextPacket,
} from "./context-packet.js";
import { loadProjectInstructions } from "./project-instructions.js";

export interface ProductContextRuntimeState {
  taskId?: string;
  query?: string;
  packet?: ContextPacket;
}

export interface ProductContextExtensionOptions {
  projectId: string;
  store: RetrievalStore;
  memoryStore?: MemoryStore;
  contextWindow?: number;
  includeMemory?: boolean;
  root?: string;
  trusted?: boolean | (() => boolean | Promise<boolean>);
  state?: ProductContextRuntimeState;
  currentTask?: () => { taskId?: string; query?: string };
  onPacket?: (packet: ContextPacket) => void;
}

const MAX_WHOLE_DOCUMENT_CHARS = 8_000;
const MAX_OUTLINE_HEADINGS = 60;
const MAX_OUTLINE_CHARS = 4_000;

function outline(content: string, file: string, topics: readonly string[]): string {
  const all = content.split("\n").filter((line) => /^#{1,3}\s+/.test(line));
  const headings = all.slice(0, MAX_OUTLINE_HEADINGS).map((line) => line.slice(0, 120));
  const lines = [
    `This memory document exceeds the inline budget. Its sections are listed below; call search_memory or get_memory (or read ${file}) for full details.`,
    ...headings,
  ];
  if (all.length > headings.length) {
    lines.push(`(${all.length - headings.length} further sections not listed.)`);
  }
  if (topics.length > 0) {
    lines.push(`Available topic files (use get_memory with topic): ${topics.join(", ")}`);
  }
  const rendered = lines.join("\n");
  return rendered.length > MAX_OUTLINE_CHARS ? `${rendered.slice(0, MAX_OUTLINE_CHARS)}\n(outline truncated)` : rendered;
}

async function loadCuratedMemory(
  store: MemoryStore,
  projectId: string,
  workspaceRoot: string,
): Promise<ContextCandidate[]> {
  const candidates: ContextCandidate[] = [];
  const topics = (await store.listTopics()).map((item) => item.slug);
  for (const scope of ["global", "workspace"] as const) {
    const document = await store.readCuratedDocument(scope);
    if (!document && (scope !== "workspace" || topics.length === 0)) continue;
    const rawContent = document?.content ?? "";
    const oversized = rawContent.length > MAX_WHOLE_DOCUMENT_CHARS;
    let body = oversized ? outline(rawContent, store.memoryFile(scope), topics) : rawContent;
    if (scope === "workspace" && topics.length > 0 && !oversized) {
      body = body
        ? `${body}\n\n<!-- Topic files available via search_memory / get_memory: ${topics.join(", ")} -->`
        : `Topic files available via search_memory / get_memory: ${topics.join(", ")}`;
    }
    if (!body.trim()) continue;
    const groundingWarning =
      scope === "workspace" && rawContent.trim()
        ? formatGroundingNotice(verifyMemoryGrounding(rawContent, workspaceRoot))
        : undefined;
    candidates.push(
      createContextCandidate({
        id: `memory:${scope}`,
        sourceType: "memory",
        sourceLocation: store.memoryFile(scope),
        content: body,
        projectId,
        section: "Curated Memory",
        collectedAt: document?.modifiedAt ?? new Date().toISOString(),
        groundingWarning,
      }),
    );
  }
  return candidates;
}

/** Product-owned Pi context hook. Injects transient attributed Context Packets without bloating Session JSONL. */
export function createProductContextExtension(options: ProductContextExtensionOptions): ExtensionFactory {
  return (pi) => {
    const builder = new ContextPacketBuilder(options.store);
    const workspaceRoot = options.root ?? options.projectId;
    let query = "";
    let taskId = "";
    let sequence = 0;
    let instructions: ContextCandidate[] = [];
    let memories: ContextCandidate[] = [];
    let loaded = false;

    const reloadSources = async (): Promise<void> => {
      const trusted = typeof options.trusted === "function" ? await options.trusted() : options.trusted === true;
      instructions = await loadProjectInstructions({
        root: workspaceRoot,
        projectId: options.projectId,
        trusted,
      });
      memories =
        options.includeMemory === false || !options.memoryStore
          ? []
          : await loadCuratedMemory(options.memoryStore, options.projectId, workspaceRoot);
      loaded = true;
    };

    pi.on("input", async (event) => {
      if (event.source === "extension" || event.streamingBehavior) return;
      const current = options.currentTask?.();
      query = current?.query ?? event.text;
      taskId = current?.taskId ?? `task-${++sequence}`;
      await reloadSources();
      if (options.state) {
        options.state.query = query;
        options.state.taskId = taskId;
        options.state.packet = undefined;
      }
      builder.invalidate();
    });

    pi.on("tool_execution_end", (event) => {
      if (!["edit", "write", "bash", "remember", "apply_worktree_run"].includes(event.toolName)) return;
      // Workspace or memory changed: re-verify grounding on the next model turn.
      loaded = false;
      builder.invalidate();
    });

    pi.on("context", async (event) => {
      if (!query || !taskId) return;
      if (!loaded) await reloadSources();
      const task = createContextCandidate({
        id: `${taskId}:user`,
        sourceType: "current-user",
        sourceLocation: "current user request",
        content: query,
        projectId: options.projectId,
        taskId,
        section: "Task",
      });
      const candidates = gatherContext({ current: [task, ...instructions, ...memories] });
      const packet = builder.build({
        projectId: options.projectId,
        taskId,
        role: "orchestrator",
        candidates,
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
