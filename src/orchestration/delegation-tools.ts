import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DelegatedRole } from "../agent-runtime/contracts.js";
import type { ManagedRunResult } from "../agent-runtime/results.js";
import { neutralizeStructuralTags } from "../context-engine/structural-tags.js";
import { redactSecrets } from "../memory/redaction.js";
import type { DelegationScheduler, ExecutionIsolationMode } from "./delegation-scheduler.js";

export interface DelegationBudgetSnapshot {
  taskId: string;
  used: number;
  limit: number;
}

export interface DelegationToolContext {
  resolveRoleModel?: (role: DelegatedRole) => string | undefined;
  maxDelegationsPerTask?: number;
  onBudgetChange?: (snapshot: DelegationBudgetSnapshot) => void;
  onBudgetExhausted?: (snapshot: DelegationBudgetSnapshot, role: DelegatedRole) => void | Promise<void>;
  scheduler: Pick<DelegationScheduler, "schedule"> & Partial<Pick<DelegationScheduler, "applyWorktreeRun">>;
  projectId: string;
  taskId: () => string | undefined;
  contextPacket: () => { id?: string; rendered?: string } | undefined;
  onDispatch?: (
    role: "research" | "execution",
    exchange: { task: string; taskId: string; isolation?: ExecutionIsolationMode; contextPacketId?: string; context?: string },
  ) => void | Promise<void>;
  onRun?: (role: "research" | "execution", result: ManagedRunResult, taskId: string) => void | Promise<void>;
}

function safeText(value: string): string {
  return neutralizeStructuralTags(redactSecrets(value).content);
}

// Sanitize both the rendered notes and the structured tool details persisted by Pi.
function sanitizeWorkingNotes(result: ManagedRunResult): ManagedRunResult {
  if (!("workingNotes" in result) || !result.workingNotes.length) return result;
  return {
    ...result,
    workingNotes: result.workingNotes.map((note) => ({
      kind: note.kind,
      content: safeText(note.content),
      sourceRefs: note.sourceRefs.map((ref) => ({
        kind: ref.kind,
        source: safeText(ref.source),
        ...(ref.description ? { description: safeText(ref.description) } : {}),
      })),
    })),
  };
}

function formatRunResult(role: DelegatedRole, result: ManagedRunResult, model?: string): string {
  const header = `${role} run ${result.runId}${model ? ` [${safeText(model)}]` : ""}`;
  if (result.status === "terminated") {
    return `${header} terminated (${result.reason}): ${result.summary}`;
  }
  const lines = [
    `${header}: ${result.status}`,
    result.summary,
    `Changed files: ${result.changedFiles.map((item) => `${item.change}:${item.path}`).join(", ") || "none"}`,
    `Validation: ${result.validation.map((item) => `${item.check}=${item.status}`).join(", ") || "none"}`,
    `Evidence: ${result.evidence.map((item) => `${item.source} (${item.verified ? "verified" : "unverified"})`).join(", ") || "none"}`,
  ];
  if ("worktree" in result && result.worktree?.isolated) {
    lines.push(
      result.worktree.hasChanges
        ? `Worktree diff (${result.worktree.diffStat || "modified"}): isolated in run ${result.runId}; call apply_worktree_run with runId="${result.runId}" to apply to main workspace.`
        : "Worktree diff: no changes produced.",
    );
  }
  if ("workingNotes" in result && result.workingNotes.length) {
    lines.push("Working notes:");
    for (const note of result.workingNotes) {
      const sources = note.sourceRefs.map((ref) => `${ref.kind}:${ref.source}`).join(", ");
      const text = `- [${note.kind}] ${note.content}${sources ? ` (sources: ${sources})` : ""}`;
      lines.push(text.replace(/\s+/g, " ").trim());
    }
  }
  return lines.join("\n");
}

/**
 * Lightweight, high-leverage subagent primitives.
 *
 * Routing is decided semantically by the Orchestrator model rather than gated behind plan-approval
 * paperwork; safety, concurrency, worktree isolation, and evidence verification are enforced by the harness.
 */
export function createDelegationTools(context: DelegationToolContext) {
  const limit = context.maxDelegationsPerTask;
  const usageByTask = new Map<string, number>();

  async function delegate(role: DelegatedRole, task: string, signal?: AbortSignal, isolation?: ExecutionIsolationMode) {
    const taskId = context.taskId() ?? "adhoc-task";
    // Reserve before any await, including audit hooks. Parallel calls share this task's count.
    if (limit !== undefined) {
      const used = usageByTask.get(taskId) ?? 0;
      if (used >= limit) {
        await context.onBudgetExhausted?.({ taskId, used, limit }, role);
        throw new Error(
          `Delegation budget exhausted (${used}/${limit} used for this task). ` +
          "Do not delegate further; inspect existing results, verify directly, and conclude.",
        );
      }
      usageByTask.set(taskId, used + 1);
      context.onBudgetChange?.({ taskId, used: used + 1, limit });
    }

    const model = context.resolveRoleModel?.(role);
    const packet = context.contextPacket();
    const exchange = {
      task, taskId,
      ...(isolation ? { isolation } : {}),
      contextPacketId: packet?.id,
      context: packet?.rendered,
    };
    await context.onDispatch?.(role, exchange);
    const result = sanitizeWorkingNotes(await context.scheduler.schedule({
      ...exchange, role, requestedBy: "orchestrator", projectId: context.projectId, signal,
    }));
    await context.onRun?.(role, result, taskId);

    let text = formatRunResult(role, result, model);
    // Other calls in this batch may have reserved the last slot while this one ran.
    if (limit !== undefined) {
      const used = usageByTask.get(taskId)!;
      const budget = `Delegation budget: ${used}/${limit} used for this task`;
      if (used >= limit) {
        text += `\n${budget} (limit reached). Do not delegate further; verify directly and conclude.`;
      } else if (limit >= 2 && used === limit - 1) {
        text += `\n${budget} (1 remaining). Avoid further delegation unless blocking; verify and conclude.`;
      }
    }
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cost } = result.usage;
    return {
      content: [{ type: "text" as const, text }],
      details: { role, ...(isolation ? { isolation } : {}), result },
      usage: {
        input: inputTokens,
        output: outputTokens,
        cacheRead: cacheReadTokens,
        cacheWrite: cacheWriteTokens,
        totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
      },
    };
  }

  const delegateResearch = defineTool({
    name: "delegate_research",
    label: "Delegate Research",
    description:
      "Offload multi-file repository exploration, git history inspection, or read-only analysis into an isolated parallel subagent so raw search output stays out of your main context. In bwrap mode, Research runs inside a kernel read-only filesystem + unshared network sandbox and can safely run read-only shell commands (git log/diff/blame, python3 -c, etc.) alongside read/grep/find/ls.",
    promptSnippet: "Offload parallel read-only exploration to keep main context clean",
    promptGuidelines: [
      "Handle quick 1-3 file lookups directly; fan out one or more parallel delegate_research calls when exploring unfamiliar subsystems, tracing cross-module call graphs, or comparing multiple areas.",
    ],
    parameters: Type.Object({
      task: Type.String({
        minLength: 1,
        description: "Focused investigation question and concrete evidence to return.",
      }),
    }),
    executionMode: "parallel",
    execute: (_toolCallId, params, signal) => delegate("research", params.task, signal),
  });

  const delegateExecution = defineTool({
    name: "delegate_execution",
    label: "Delegate Execution",
    description:
      "Delegate a self-contained implementation + test/build validation unit to an Execution subagent with independent changed-file and tool-outcome verification. Use isolation='worktree' to run in a disposable detached Git worktree (enabling parallel candidate/module implementations without dirtying the workspace), or isolation='shared' to mutate the current workspace directly under the project ExecutionLease.",
    promptSnippet: "Delegate bounded implementation + validation (shared or git-worktree isolated)",
    promptGuidelines: [
      "Do small, localized edits directly yourself. Use delegate_execution for larger multi-step implementation + test loops or parallel worktree subtasks (`isolation: 'worktree'`).",
      "When using isolation='worktree', inspect the returned changedFiles and verified validation status, then call apply_worktree_run to land passing changes.",
    ],
    parameters: Type.Object({
      task: Type.String({
        minLength: 1,
        description: "Self-contained implementation goal, constraints, and verification commands to run.",
      }),
      isolation: Type.Optional(
        Type.Union([Type.Literal("shared"), Type.Literal("worktree")], {
          description: "Workspace isolation mode: 'shared' (default, direct under lease) or 'worktree' (disposable parallel git checkout).",
        }),
      ),
    }),
    // Worktree-isolated runs can execute concurrently in the same tool batch!
    executionMode: "parallel",
    execute: (_toolCallId, params, signal) => delegate("execution", params.task, signal, params.isolation ?? "shared"),
  });

  const applyWorktree = defineTool({
    name: "apply_worktree_run",
    label: "Apply Worktree Run",
    description:
      "Validate and apply the captured Git patch from a completed worktree-isolated delegate_execution run onto the main workspace under the project ExecutionLease.",
    parameters: Type.Object({
      runId: Type.String({ minLength: 1, description: "The runId returned by delegate_execution with isolation='worktree'." }),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params) {
      if (!context.scheduler.applyWorktreeRun) {
        throw new Error("Worktree isolation is not enabled in this runtime");
      }
      const artifact = await context.scheduler.applyWorktreeRun(context.projectId, params.runId);
      const summary = artifact.hasChanges
        ? `Applied worktree run ${artifact.runId} (${artifact.changedFiles.length} file(s): ${artifact.changedFiles.map((f) => f.path).join(", ")}).`
        : `Worktree run ${artifact.runId} had no file changes to apply.`;
      return {
        content: [{ type: "text" as const, text: summary }],
        details: { artifact },
      };
    },
  });

  return [delegateResearch, delegateExecution, applyWorktree];
}
