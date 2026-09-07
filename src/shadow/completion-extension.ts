import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { ProductContextRuntimeState } from "../context-engine/pi-context-extension.js";
import type { EventLog } from "../observability/event-log.js";
import type { TaskPlan } from "../orchestration/task-plan.js";
import type { ShadowReport } from "./reporting.js";
import { buildCurrentShadowContext } from "./trajectory.js";

export interface CompletionReviewExtensionOptions {
  projectId: string;
  sessionId: string;
  state: ProductContextRuntimeState;
  reviewer: {
    completionReview(request: {
      projectId: string; taskId: string; task: string; context: string;
      contextPacketId?: string; signal?: AbortSignal; timeoutMs?: number; maxInspectionCalls?: number;
    }): Promise<ShadowReport>;
  };
  eventLog?: EventLog;
  timeoutMs?: number;
  maxInspectionCalls?: number;
  track?: <T>(promise: Promise<T>) => Promise<T>;
  /** Captured at dispatch to discard reviews of an obsolete plan revision. */
  plan?: () => TaskPlan | undefined;
}

function advisory(report: ShadowReport): string {
  const observations = report.verdict === "issues"
    ? report.issues.map((issue) => `- ${issue.severity}: ${issue.summary}`).join("\n")
    : `- Review was unavailable: ${report.unavailableReason ?? "no attributable verdict"}`;
  return [
    "A read-only Completion Shadow reported advisory observations after the Main turn settled:",
    observations,
    "Judge these observations against the current plan and evidence. Only you, the Orchestrator, may accept, reopen, block, or complete the task; ask the user when a material choice requires intervention.",
  ].join("\n");
}

/** Runs one short asynchronous advisory review; it never changes task state itself. */
export function createCompletionReviewExtension(options: CompletionReviewExtensionOptions): ExtensionFactory {
  return (pi) => {
    let instruction = "";
    let epoch = 0;
    let reviewed = false;
    let controller = new AbortController();

    pi.on("input", (event) => {
      if (event.source === "extension") return;
      controller.abort("new-user-input");
      controller = new AbortController();
      instruction = event.text;
      epoch += 1;
      reviewed = false;
    });
    pi.on("session_shutdown", () => controller.abort("session-shutdown"));
    pi.on("agent_settled", (_event, ctx) => {
      if (!instruction || reviewed) return;
      reviewed = true;
      const runEpoch = epoch;
      const taskId = options.state.taskId ?? `task-${runEpoch}`;
      const signal = ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal;
      const target = instruction;
      const plan = options.plan?.();
      const planId = plan?.id;
      const planRevision = plan?.revision;
      const isCurrent = () => {
        const current = options.plan?.();
        return runEpoch === epoch && !signal.aborted && (options.state.taskId ?? `task-${epoch}`) === taskId
          && current?.id === planId && current?.revision === planRevision;
      };
      const reviewContext = buildCurrentShadowContext(ctx, options.state.packet?.rendered);
      const work = options.reviewer.completionReview({
        projectId: options.projectId, taskId, task: target,
        context: reviewContext,
        contextPacketId: options.state.packet?.id, signal, timeoutMs: options.timeoutMs ?? 300_000,
        maxInspectionCalls: options.maxInspectionCalls,
      }).then(async (report) => {
        const stale = !isCurrent();
        await options.eventLog?.append({
          category: "shadow", type: "completion_review", projectId: options.projectId,
          sessionId: options.sessionId, taskId, runId: report.runId, status: report.verdict,
          usage: { inputTokens: report.usage.inputTokens, outputTokens: report.usage.outputTokens,
            cacheReadTokens: report.usage.cacheReadTokens, cacheWriteTokens: report.usage.cacheWriteTokens,
            cost: report.usage.cost, modelCalls: report.usage.modelCalls },
          data: { issueCount: report.issues.length, unavailableReason: report.unavailableReason,
            activation: report.activation, kind: report.kind, disposition: "advisory", authority: "orchestrator",
            stale, planRevision,
            content: { target, context: reviewContext, report,
              delivery: stale || report.verdict === "pass" ? "silent" : (ctx.isIdle() ? "followUp" : "steer") } },
        });
        if (!isCurrent() || report.verdict === "pass") return;
        pi.sendMessage({ customType: "context-agent/completion-advisory", content: advisory(report), display: true,
          details: { reportId: report.id, verdict: report.verdict, issues: report.issues.length, taskId, planRevision } },
          { deliverAs: ctx.isIdle() ? "followUp" : "steer", triggerTurn: true });
      });
      void (options.track ? options.track(work) : work).catch(async (error) => {
        if (!signal.aborted) await options.eventLog?.append({ category: "shadow", type: "completion_error",
          projectId: options.projectId, sessionId: options.sessionId, taskId, status: "error",
          data: { message: error instanceof Error ? error.message : String(error) } });
      });
    });
  };
}
