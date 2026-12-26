import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { ProductContextRuntimeState } from "../context-engine/pi-context-extension.js";

/**
 * Tracks logical user-task boundaries across turns.
 *
 * Only fresh idle user prompts start a new taskId; retries, compaction continuations, and streaming
 * refinements preserve the active taskId so audit events and Context Packets stay correlated.
 */
export function createTaskLifecycleExtension(options: {
  sessionId: string;
  state: ProductContextRuntimeState;
}): ExtensionFactory {
  let sequence = 0;
  return (pi) => {
    pi.on("input", (event) => {
      if (event.source === "extension") return;
      if (event.streamingBehavior && options.state.taskId) return;
      const taskId = `${options.sessionId}:${++sequence}`;
      options.state.taskId = taskId;
      options.state.query = event.text;
      options.state.packet = undefined;
    });
  };
}
