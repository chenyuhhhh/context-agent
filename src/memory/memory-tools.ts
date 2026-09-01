import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MemoryScope, MemoryStore } from "./memory-store.js";
import { redactSecrets } from "./redaction.js";

export interface MemoryToolContext {
  store: MemoryStore;
  projectId: string;
  sessionId: string;
}

const MAX_REMEMBER_CHARS = 2_000;

/**
 * Model-callable memory writes.
 *
 * Automatic capture belongs to flush and consolidation; this tool exists for the case they cannot
 * cover, where the user explicitly asks for something to be remembered right now.
 */
export function createMemoryTools(context: MemoryToolContext) {
  const remember = defineTool({
    name: "remember",
    label: "Remember",
    description: "Append a durable fact to memory. Use only when the user explicitly asks to remember something. Routine findings are captured automatically and must not be stored here.",
    promptSnippet: "Record a user-requested durable fact",
    promptGuidelines: [
      "Call remember only on an explicit user request to remember something; never for ordinary observations, task chatter, secrets, or transient state.",
      "Use the global scope for cross-project preferences such as tooling or style, and the workspace scope for facts about this project.",
    ],
    parameters: Type.Object({
      content: Type.String({ minLength: 1, description: "The fact to store, as one or more markdown lines." }),
      scope: Type.Union([Type.Literal("workspace"), Type.Literal("global")], {
        description: "workspace for project-specific facts; global for cross-project preferences.",
      }),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      const content = params.content.trim();
      if (content.length > MAX_REMEMBER_CHARS) {
        throw new Error(`Memory entry exceeds ${MAX_REMEMBER_CHARS} characters`);
      }
      // A prompt guideline is not a storage boundary: refuse deterministically rather than trusting
      // the model to have followed instructions about secrets.
      const scan = redactSecrets(content);
      if (scan.matched.length > 0) {
        throw new Error(`Refusing to store credentials in memory (matched: ${scan.matched.join(", ")}). Describe what is needed without the secret value.`);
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
    description: "Search accumulated session notes for this project. Curated memory is already in context and does not need searching.",
    parameters: Type.Object({
      query: Type.String({ minLength: 1 }),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    }),
    async execute(_id, params) {
      const notes = await context.store.listSessionNotes();
      const terms = params.query.toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
      const scored = notes
        .map((note) => {
          const haystack = note.content.toLocaleLowerCase();
          const score = terms.reduce((total, term) => (haystack.includes(term) ? total + 1 : total), 0);
          return { note, score };
        })
        .filter((entry) => entry.score > 0)
        .sort((left, right) => right.score - left.score || right.note.mtimeMs - left.note.mtimeMs)
        .slice(0, params.limit ?? 5);
      const text = scored.length
        ? scored.map((entry) => `--- ${entry.note.stem} ---\n${entry.note.content.trim()}`).join("\n\n")
        : "No matching session notes.";
      return { content: [{ type: "text" as const, text }], details: { matches: scored.length } };
    },
  });

  return [remember, searchMemory];
}
