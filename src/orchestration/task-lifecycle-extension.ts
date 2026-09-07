import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { ProductContextRuntimeState } from "../context-engine/pi-context-extension.js";
import type { DirectOperationBudget } from "../tool-policy/direct-operation-budget.js";
import type { PlanRegistry } from "./plan-registry.js";

/**
 * A new idle user prompt starts a task. Streaming user input refines the active task;
 * retries, compaction continuations and extension follow-ups never renew its budget or plan.
 * Keep the task available after settling so asynchronous advisers can reopen it.
 */
export function createTaskLifecycleExtension(options: {
  sessionId: string;
  state: ProductContextRuntimeState;
  plans: PlanRegistry;
  directBudget: DirectOperationBudget;
}): ExtensionFactory {
  // Keep the counter with the runtime-owned registry, even if Pi reloads the extension instance.
  let sequence = 0;
  return (pi) => {
    pi.on("input", (event) => {
      if (event.source === "extension") return;
      if (event.streamingBehavior && options.state.taskId) return;
      const taskId = `${options.sessionId}:${++sequence}`;
      options.plans.begin(taskId);
      options.directBudget.beginTask(taskId);
      options.state.taskId = taskId;
      options.state.query = event.text;
      options.state.packet = undefined;
    });
  };
}
