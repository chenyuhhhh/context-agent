import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ManagedRunResult } from "../agent-runtime/results.js";
import type { DelegationScheduler } from "./delegation-scheduler.js";
import type { TaskPlan } from "./task-plan.js";

export interface DelegationToolContext {
  scheduler: Pick<DelegationScheduler, "schedule">;
  projectId: string;
  taskId: () => string | undefined;
  /** The active Task Plan, so the scheduler can enforce step ownership rather than trusting the prompt. */
  plan: () => TaskPlan | undefined;
  contextPacket: () => { id?: string; rendered?: string } | undefined;
  onDispatch?: (role: "research" | "execution", exchange: { task: string; taskId: string; stepId: string; contextPacketId?: string; context?: string }) => void | Promise<void>;
  onRun?: (role: "research" | "execution", result: ManagedRunResult, taskId: string) => void | Promise<void>;
}

/**
 * A read-only Execution assignment is usually avoidable, but not always wrong: the Orchestrator's
 * own bash is budget-limited and, under container isolation, cannot reach the run environment an
 * Execution run can. Rejecting on wording alone punished the assignments that stated their intent
 * plainly while letting vaguer ones through, and it would have rejected two runs that the four-task
 * pilot recorded as correct. So this is now an advisory noted on the result, not a refusal.
 */
const LIKELY_READ_ONLY_EXECUTION = /\b(?:strictly\s+|final\s+)?read[- ]only(?:[ /-]runtime)?\s+(?:verification|validation|audit|check)\b/i;
const READ_ONLY_EXECUTION_ADVISORY =
  "Advisory: this assignment reads as read-only. Prefer your own bash for verification when it can reach what you need; Execution runs hold the mutation lease.";

const parameters = Type.Object({
  task: Type.String({ minLength: 1, description: "A bounded assignment with an explicit expected result." }),
  stepId: Type.String({ minLength: 1, description: "Required running step in the approved Task Plan. Owner must match the delegated role and dependencies must be completed." }),
});

function resultText(role: string, result: ManagedRunResult): string {
  if (result.status === "terminated") return `${role} run ${result.runId} terminated (${result.reason}): ${result.summary}`;
  return [
    `${role} run ${result.runId}: ${result.status}`,
    result.summary,
    `Changed files: ${result.changedFiles.map((item) => item.path).join(", ") || "none measured"}`,
    `Validation: ${result.validation.map((item) => `${item.check}=${item.status}`).join(", ") || "none"}`,
    `Evidence: ${result.evidence.map((item) => `${item.source} (${item.verified ? "verified" : "unverified"})`).join(", ") || "none"}`,
  ].join("\n");
}

/** Model-callable Orchestrator tools that synchronously enter the governed Delegated Run runtime. */
export function createDelegationTools(context: DelegationToolContext) {
  const create = (role: "research" | "execution") => defineTool({
    name: `delegate_${role}`,
    label: role === "research" ? "Delegate Research" : "Delegate Execution",
    description: role === "research"
      ? "Delegate reading-heavy investigation of the repository's source, configuration, and documentation: tracing how something is implemented, finding every call site or definition, comparing files, and reporting attributed findings. Runs in parallel with other Research and costs no mutation lease, so prefer it over reading many files yourself. It works by reading and searching files, so anything needing a command — builds, tests, git, imports, installed packages, services, environment — must stay with you or go to Execution."
      : "Delegate work expected to mutate files, dependencies, installation, build artifacts, services, or persistent runtime state, and validate within that same mutation run. It holds the exclusive mutation lease, so keep verification you can run yourself out of it.",
    promptSnippet: role === "research" ? "Delegate reading-heavy file investigation" : "Delegate non-trivial file/process work",
    promptGuidelines: [role === "research"
      ? "Reach for delegate_research whenever answering a question means reading or searching more than a couple of files; that is what it is for and several can run at once. Keep command-dependent deliverables out of the assignment: ask it for what the files say, and run any command yourself or through Execution. If a question is partly static and partly runtime, send it the static half rather than dropping it."
      : "Use delegate_execution for cross-file, dependency, persistence, security, permission, installation, generation, or other non-trivial mutation work, and include validation in that same mutation assignment. It holds the exclusive mutation lease, so prefer your own bash for verification you can run yourself; when only a run environment can answer, delegating the check is still better than leaving it unverified."],
    parameters,
    executionMode: role === "research" ? "parallel" : "sequential",
    async execute(_toolCallId, params, signal) {
      const taskId = context.taskId();
      if (!taskId) throw new Error("No active Task exists for delegation");
      const plan = context.plan();
      if (!plan) throw new Error("Delegation requires a Task Plan; call record_task_plan and approve_task_plan first");
      if (!params.stepId?.trim()) throw new Error("Delegation requires a stepId");
      const readOnlyAdvisory = role === "execution" && LIKELY_READ_ONLY_EXECUTION.test(params.task);
      const packet = context.contextPacket();
      await context.onDispatch?.(role, { task: params.task, taskId, stepId: params.stepId,
        contextPacketId: packet?.id, context: packet?.rendered });
      const result = await context.scheduler.schedule({
        role, requestedBy: "orchestrator", task: params.task,
        projectId: context.projectId, taskId, stepId: params.stepId,
        plan,
        contextPacketId: packet?.id, context: packet?.rendered, signal,
      });
      await context.onRun?.(role, result, taskId);
      const text = readOnlyAdvisory
        ? `${READ_ONLY_EXECUTION_ADVISORY}\n${resultText(role, result)}`
        : resultText(role, result);
      return {
        content: [{ type: "text" as const, text }],
        details: { role, result },
        usage: {
          input: result.usage.inputTokens,
          output: result.usage.outputTokens,
          cacheRead: result.usage.cacheReadTokens,
          cacheWrite: result.usage.cacheWriteTokens,
          totalTokens: result.usage.inputTokens + result.usage.outputTokens + result.usage.cacheReadTokens + result.usage.cacheWriteTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: result.usage.cost },
        },
      };
    },
  });
  return [create("research"), create("execution")];
}
