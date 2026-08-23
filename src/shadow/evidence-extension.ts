import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { ProductContextRuntimeState } from "../context-engine/pi-context-extension.js";
import type { EventLog } from "../observability/event-log.js";
import type { ShadowScheduler } from "./scheduler.js";
import { buildCurrentShadowContext } from "./trajectory.js";

export interface EvidenceReviewExtensionOptions {
  projectId: string;
  sessionId: string;
  state: ProductContextRuntimeState;
  scheduler: Pick<ShadowScheduler, "evidenceHeartbeat">;
  eventLog?: EventLog;
  timeoutMs?: number;
  maxInspectionCalls?: number;
  track?: <T>(promise: Promise<T>) => Promise<T>;
}

function advisory(issues: readonly { severity: string; summary: string }[]): string {
  return [
    "A read-only Evidence Shadow reported the following advisory observations:",
    ...issues.map((issue) => `- ${issue.severity}: ${issue.summary}`),
    "Assess these observations against current evidence. Only you, the Orchestrator, may decide task state or whether action is warranted; surface material choices to the user.",
  ].join("\n");
}

/** Low-frequency, non-blocking review at a completed Main turn rather than per tool call. */
export function createEvidenceReviewExtension(options: EvidenceReviewExtensionOptions): ExtensionFactory {
  return (pi) => {
    let instruction = "";
    let epoch = 0;
    let turn = 0;
    let active = false;
    let taskController = new AbortController();

    pi.on("input", (event) => {
      if (event.source === "extension") return;
      taskController.abort("new-user-input");
      taskController = new AbortController();
      instruction = event.text;
      epoch += 1;
      turn = 0;
      active = false;
    });
    pi.on("session_shutdown", () => taskController.abort("session-shutdown"));
    pi.on("turn_end", (event, ctx) => {
      if (!instruction || event.toolResults.length === 0 || active) return;
      const runEpoch = epoch;
      const taskId = options.state.taskId ?? `task-${runEpoch}`;
      const checkpointId = `${taskId}:turn-${++turn}`;
      const signal = ctx.signal ? AbortSignal.any([taskController.signal, ctx.signal]) : taskController.signal;
      active = true;
      const reviewContext = buildCurrentShadowContext(ctx, options.state.packet?.rendered);
      const work = options.scheduler.evidenceHeartbeat({
        checkpointId, hadToolActivity: true, projectId: options.projectId, taskId,
        task: instruction,
        context: reviewContext,
        contextPacketId: options.state.packet?.id,
        signal, timeoutMs: options.timeoutMs ?? 300_000, maxInspectionCalls: options.maxInspectionCalls,
      }).then(async (result) => {
        await options.eventLog?.append({
          category: "shadow", type: "evidence_heartbeat", projectId: options.projectId,
          sessionId: options.sessionId, taskId, status: result.reason, runId: result.report?.runId,
          usage: result.report ? {
            inputTokens: result.report.usage.inputTokens, outputTokens: result.report.usage.outputTokens,
            cacheReadTokens: result.report.usage.cacheReadTokens, cacheWriteTokens: result.report.usage.cacheWriteTokens,
            cost: result.report.usage.cost, modelCalls: result.report.usage.modelCalls,
          } : undefined,
          data: { activated: result.activated, probability: result.probability, sample: result.sample,
            heartbeatSample: result.heartbeatSample, activationSample: result.activationSample,
            verdict: result.report?.verdict, unavailableReason: result.report?.unavailableReason,
            issueCount: result.report?.issues.length, checkpointId,
            content: result.report ? { target: instruction, context: reviewContext, report: result.report,
              delivery: result.report.verdict === "issues" ? (ctx.isIdle() ? "followUp" : "steer") : "silent" } : undefined },
        });
        if (runEpoch !== epoch || signal.aborted || result.report?.verdict !== "issues") return;
        pi.sendMessage({ customType: "context-agent/evidence-advisory",
          content: advisory(result.report.issues), display: true, details: { reportId: result.report.id } },
          { deliverAs: ctx.isIdle() ? "followUp" : "steer", triggerTurn: true });
      }).finally(() => { if (runEpoch === epoch) active = false; });
      void (options.track ? options.track(work) : work).catch(async (error) => {
        if (!signal.aborted) await options.eventLog?.append({ category: "shadow", type: "evidence_error",
          projectId: options.projectId, sessionId: options.sessionId, taskId, status: "error",
          data: { message: error instanceof Error ? error.message : String(error), checkpointId } });
      });
    });
  };
}
