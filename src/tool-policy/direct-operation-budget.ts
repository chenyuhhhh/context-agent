import path from "node:path";

export type DirectOperationKind = "edit" | "write";

export interface PolicyDecision {
  allowed: boolean;
  reason?: string;
}

interface TaskBudget {
  mutation?: { kind: DirectOperationKind; path: string };
}

const MUTATING_SHELL = [
  /(^|[;&|]\s*)(rm|mv|cp|install|mkdir|rmdir|touch|truncate|dd|patch)\b/i,
  /(^|[;&|]\s*)(sed\s+-[^\n]*i|perl\s+-[^\n]*i)\b/i,
  /(^|[;&|]\s*)(npm|pnpm|yarn|bun)\s+(i|install|add|remove|uninstall|update|link)\b/i,
  /(^|[;&|]\s*)(git)\s+(add|commit|checkout|switch|restore|reset|clean|merge|rebase|cherry-pick|apply)\b/i,
  /(^|[^<])>{1,2}\s*[^&]/,
  /\btee\b/i,
];

/** Enforces the Orchestrator's per-user-task direct mutation allowance. */
export class DirectOperationBudget {
  readonly #tasks = new Map<string, TaskBudget>();

  beginTask(taskId: string): void {
    if (!taskId.trim()) throw new Error("Task id is required");
    this.#tasks.set(taskId, {});
  }

  inspect(taskId: string): Readonly<TaskBudget> {
    return { ...(this.#tasks.get(taskId) ?? {}) };
  }

  authorizeMutation(taskId: string, kind: DirectOperationKind, targetPath: string): PolicyDecision {
    const budget = this.#tasks.get(taskId);
    if (!budget) return { allowed: false, reason: "No direct-operation budget exists for this user task" };
    if (budget.mutation) {
      return { allowed: false, reason: "The task's one atomic one-file direct mutation has already been used" };
    }
    budget.mutation = { kind, path: path.normalize(targetPath) };
    return { allowed: true };
  }

  authorizeBash(command: string): PolicyDecision {
    if (!command.trim()) return { allowed: false, reason: "An empty shell command is not useful" };
    if (MUTATING_SHELL.some((pattern) => pattern.test(command))) {
      return { allowed: false, reason: "Orchestrator shell use is limited to inspection, build, and verification" };
    }
    return { allowed: true };
  }
}
