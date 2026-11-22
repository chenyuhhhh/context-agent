import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MemorySearchIndex } from "./memory-index.js";
import type { MemoryScope, MemoryStore } from "./memory-store.js";
import { redactSecrets } from "./redaction.js";

export interface MemoryToolContext {
  store: MemoryStore;
  index?: MemorySearchIndex;
  projectId: string;
  sessionId: string;
  /** When true (e.g. inside Research subagents), only `search_memory` and `get_memory` are exposed. */
  readOnly?: boolean;
}

const MAX_REMEMBER_CHARS = 2_000;

/**
 * Model-callable memory tools:
 * - `remember`: explicit durable fact write (deterministically refuses secrets).
 * - `search_memory`: SQLite FTS5 BM25 + exponential temporal decay + MMR search over curated memory,
 *   hierarchical `topics/*.md`, and pending `sessions/*.md`.
 * - `get_memory`: read a specific `topics/<slug>.md` document or line range from curated/session memory.
 */
export function createMemoryTools(context: MemoryToolContext) {
  const ownedIndex = context.index ? undefined : new MemorySearchIndex(context.store.searchIndexFile);
  const searchIndex = context.index ?? ownedIndex!;

  const remember = defineTool({
    name: "remember",
    label: "Remember",
    description:
      "Append a durable fact to memory. Call ONLY when the user explicitly asks to remember something; routine session knowledge is captured automatically.",
    promptSnippet: "Record a user-requested durable fact",
    promptGuidelines: [
      "Call remember only on an explicit user request to remember something; never for ordinary observations, task chatter, secrets, or transient state.",
      "Use 'global' for cross-project user preferences and 'workspace' for facts about this repository.",
    ],
    parameters: Type.Object({
      content: Type.String({ minLength: 1, description: "The durable fact to append as markdown." }),
      scope: Type.Union([Type.Literal("workspace"), Type.Literal("global")], {
        description: "workspace for repository facts; global for cross-project preferences.",
      }),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      const content = params.content.trim();
      if (content.length > MAX_REMEMBER_CHARS) {
        throw new Error(`Memory entry exceeds ${MAX_REMEMBER_CHARS} characters`);
      }
      const scan = redactSecrets(content);
      if (scan.matched.length > 0) {
        throw new Error(
          `Refusing to store credentials in memory (matched: ${scan.matched.join(", ")}). Describe what is needed without the secret value.`,
        );
      }
      const scope = params.scope as MemoryScope;
      await context.store.appendMemory(scope, content);
      return {
        content: [{ type: "text" as const, text: `Stored in ${scope} memory: ${content}` }],
        details: { scope, file: context.store.memoryFile(scope) },
      };
    },
  });

  const searchMemory = defineTool({
    name: "search_memory",
    label: "Search Memory",
    description:
      "Search project memory (curated memory, topic documents, and pending session notes) using BM25 + temporal decay + MMR diversity ranking. Especially useful after context compaction or when Topic Index entries are listed.",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, description: "Keywords or technical concepts to search for." }),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    }),
    executionMode: "parallel",
    async execute(_id, params) {
      const hits = await searchIndex.search(context.store, {
        query: params.query,
        limit: params.limit ?? 5,
      });
      const text = hits.length
        ? hits
            .map(
              (hit) =>
                `--- [${hit.source}] ${hit.heading} (${hit.path}:${hit.startLine}-${hit.endLine}, score=${hit.score.toFixed(2)}) ---\n${hit.snippet}`,
            )
            .join("\n\n")
        : "No matching memory entries.";
      return {
        content: [{ type: "text" as const, text }],
        details: { matches: hits.length, hits },
      };
    },
  });

  const getMemory = defineTool({
    name: "get_memory",
    label: "Get Memory",
    description:
      "Read a specific workspace memory topic file (from Topic Index) or read workspace/global memory with optional 1-based line bounds.",
    parameters: Type.Object({
      topic: Type.Optional(Type.String({ minLength: 1, description: "Topic slug from `topics/<slug>.md`." })),
      scope: Type.Optional(Type.Union([Type.Literal("workspace"), Type.Literal("global")])),
      startLine: Type.Optional(Type.Integer({ minimum: 1 })),
      endLine: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    executionMode: "parallel",
    async execute(_id, params) {
      let body: string;
      let label: string;
      if (params.topic) {
        const doc = await context.store.readTopic(params.topic);
        if (!doc) {
          const available = (await context.store.listTopics()).map((item) => item.slug);
          throw new Error(
            `Memory topic '${params.topic}' not found. Available topics: ${available.join(", ") || "none"}`,
          );
        }
        body = doc.content;
        label = doc.file;
      } else {
        const scope: MemoryScope = params.scope ?? "workspace";
        body = await context.store.readCurated(scope);
        label = context.store.memoryFile(scope);
      }

      if (!body.trim()) {
        return {
          content: [{ type: "text" as const, text: `${label}: (empty)` }],
          details: { file: label, startLine: 0, endLine: 0 },
        };
      }

      const lines = body.split(/\r?\n/);
      const start = Math.max(1, params.startLine ?? 1);
      const end = Math.min(lines.length, params.endLine ?? lines.length);
      const slice = lines.slice(start - 1, end).join("\n");
      return {
        content: [{ type: "text" as const, text: `--- ${label}:${start}-${end} ---\n${slice}` }],
        details: { file: label, startLine: start, endLine: end },
      };
    },
  });

  return context.readOnly ? [searchMemory, getMemory] : [remember, searchMemory, getMemory];
}
