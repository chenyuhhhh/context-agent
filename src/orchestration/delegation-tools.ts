import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ManagedRunResult } from "../agent-runtime/results.js";
import type { DelegationScheduler, ExecutionIsolationMode } from "./delegation-scheduler.js";

export interface DelegationToolContext {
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

function formatRunResult(role: string, result: ManagedRunResult): string {
  if (result.status === "terminated") {
    return `${role} run ${result.runId} terminated (${result.reason}): ${result.summary}`;
  }
  const lines = [
    `${role} run ${result.runId}: ${result.status}`,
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
  return lines.join("\n");
}

/**
 * Lightweight, high-leverage subagent primitives.
 *
 * Routing is decided semantically by the Orchestrator model rather than gated behind plan-approval
 * paperwork; safety, concurrency, worktree isolation, and evidence verification are enforced by the harness.
 */
export function createDelegationTools(context: DelegationToolContext) {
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
    async execute(_toolCallId, params, signal) {
      const taskId = context.taskId() ?? "adhoc-task";
      const packet = context.contextPacket();
      await context.onDispatch?.("research", {
        task: params.task,
        taskId,
        contextPacketId: packet?.id,
        context: packet?.rendered,
      });
      const result = await context.scheduler.schedule({
        role: "research",
        requestedBy: "orchestrator",
        task: params.task,
        projectId: context.projectId,
        taskId,
        contextPacketId: packet?.id,
        context: packet?.rendered,
        signal,
      });
      await context.onRun?.("research", result, taskId);
      return {
        content: [{ type: "text" as const, text: formatRunResult("research", result) }],
        details: { role: "research", result },
        usage: {
          input: result.usage.inputTokens,
          output: result.usage.outputTokens,
          cacheRead: result.usage.cacheReadTokens,
          cacheWrite: result.usage.cacheWriteTokens,
          totalTokens:
            result.usage.inputTokens +
            result.usage.outputTokens +
            result.usage.cacheReadTokens +
            result.usage.cacheWriteTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: result.usage.cost },
        },
      };
    },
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
    async execute(_toolCallId, params, signal) {
      const taskId = context.taskId() ?? "adhoc-task";
      const isolation: ExecutionIsolationMode = params.isolation ?? "shared";
      const packet = context.contextPacket();
      await context.onDispatch?.("execution", {
        task: params.task,
        taskId,
        isolation,
        contextPacketId: packet?.id,
        context: packet?.rendered,
      });
      const result = await context.scheduler.schedule({
        role: "execution",
        requestedBy: "orchestrator",
        isolation,
        task: params.task,
        projectId: context.projectId,
        taskId,
        contextPacketId: packet?.id,
        context: packet?.rendered,
        signal,
      });
      await context.onRun?.("execution", result, taskId);
      return {
        content: [{ type: "text" as const, text: formatRunResult("execution", result) }],
        details: { role: "execution", isolation, result },
        usage: {
          input: result.usage.inputTokens,
          output: result.usage.outputTokens,
          cacheRead: result.usage.cacheReadTokens,
          cacheWrite: result.usage.cacheWriteTokens,
          totalTokens:
            result.usage.inputTokens +
            result.usage.outputTokens +
            result.usage.cacheReadTokens +
            result.usage.cacheWriteTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: result.usage.cost },
        },
      };
    },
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
