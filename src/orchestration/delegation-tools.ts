import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ManagedRunResult } from "../agent-runtime/results.js";
import type { DelegationScheduler } from "./delegation-scheduler.js";

export interface DelegationToolContext {
  scheduler: Pick<DelegationScheduler, "schedule">;
  projectId: string;
  taskId: () => string | undefined;
  contextPacket: () => { id?: string; rendered?: string } | undefined;
  onDispatch?: (role: "research" | "execution", exchange: { task: string; stepId?: string; contextPacketId?: string; context?: string }) => void | Promise<void>;
  onRun?: (role: "research" | "execution", result: ManagedRunResult) => void | Promise<void>;
}

const EXPLICIT_READ_ONLY_EXECUTION = /\b(?:strictly\s+|final\s+)?read[- ]only(?:[ /-]runtime)?\s+(?:verification|validation|audit|check)\b/i;

const parameters = Type.Object({
  task: Type.String({ minLength: 1, description: "A bounded assignment with an explicit expected result." }),
  stepId: Type.Optional(Type.String({ description: "Accepted Task Plan step identifier, when available." })),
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
      ? "Delegate ONLY static repository investigation using read/grep/find/ls. Research has no shell, Python, git, package-manager, network, build, test, import, or runtime-environment capability. Never include process-dependent deliverables; split mixed audits and perform read-only commands as Orchestrator checks."
      : "Delegate only work expected to mutate files, dependencies, installation, build artifacts, services, or persistent runtime state, and validate within that same mutation run. Never delegate a separate read-only verification run; perform read-only command checks directly as Orchestrator.",
    promptSnippet: role === "research" ? "Delegate static file evidence collection; never commands or runtime checks" : "Delegate non-trivial file/process work",
    promptGuidelines: [role === "research"
      ? "Use delegate_research only for substantial static source, configuration, or documentation inspection. Never ask it to run or verify commands, git state, Python imports, installed packages, builds, tests, services, or environment versions. Split mixed static/runtime assignments before delegation."
      : "Use delegate_execution for cross-file, dependency, persistence, security, permission, installation, generation, or other non-trivial mutation work. Include validation in that mutation assignment; use Orchestrator bash instead of a second Execution run for read-only verification."],
    parameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal) {
      const taskId = context.taskId();
      if (!taskId) throw new Error("No active Task exists for delegation");
      if (role === "execution" && EXPLICIT_READ_ONLY_EXECUTION.test(params.task)) {
        throw new Error("Execution delegation rejected: perform read-only verification with Orchestrator bash; reserve Execution for mutation work");
      }
      const packet = context.contextPacket();
      await context.onDispatch?.(role, { task: params.task, stepId: params.stepId,
        contextPacketId: packet?.id, context: packet?.rendered });
      const result = await context.scheduler.schedule({
        role, requestedBy: "orchestrator", task: params.task,
        projectId: context.projectId, taskId, stepId: params.stepId,
        contextPacketId: packet?.id, context: packet?.rendered, signal,
      });
      await context.onRun?.(role, result);
      return {
        content: [{ type: "text" as const, text: resultText(role, result) }],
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
