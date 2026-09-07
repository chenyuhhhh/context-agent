import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { ProductContextRuntimeState } from "../context-engine/pi-context-extension.js";
import type { EventLog } from "../observability/event-log.js";
import { evaluateCompletion, type CompletionGateDecision } from "../orchestration/completion-gate.js";
import { isNonTrivialTask, type TaskPlan } from "../orchestration/task-plan.js";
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
  /** The active Task Plan, when the Orchestrator recorded one, so acceptance can be checked deterministically. */
  plan?: () => TaskPlan | undefined;
}

/**
 * Deterministic acceptance check over the recorded plan.
 *
 * ADR-0028 keeps every observation advisory, so an unsatisfied gate is reported to the Orchestrator
 * rather than blocking the turn: only the Orchestrator judges task state. Evidence and validation
 * are not tracked per criterion outside a delegated run, so those inputs are supplied as recorded
 * and the gate is used for the part it can decide from plan state alone.
 */
function gateAdvisory(plan: TaskPlan): { decision: CompletionGateDecision; text?: string } | undefined {
  if (!isNonTrivialTask(plan)) return undefined;
  const decision = evaluateCompletion({
    plan, acceptanceEvidence: [], validation: [],
    changesRecorded: true, validationRecorded: true,
  });
  const structural = decision.blockers.filter((blocker) => blocker.code === "unsettled_step");
  if (structural.length === 0) return { decision };
  return {
    decision,
    text: [
      "The recorded Task Plan is not settled:",
      ...structural.map((blocker) => `- ${blocker.message}${blocker.ids ? ` (${blocker.ids.join(", ")})` : ""}`),
      "Either finish these steps, mark them skipped with update_task_step, or tell the user why the task stops here.",
    ].join("\n"),
  };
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
      const reviewContext = buildCurrentShadowContext(ctx, options.state.packet?.rendered);
      const work = options.reviewer.completionReview({
        projectId: options.projectId, taskId, task: instruction,
        context: reviewContext,
        contextPacketId: options.state.packet?.id, signal, timeoutMs: options.timeoutMs ?? 300_000,
        maxInspectionCalls: options.maxInspectionCalls,
      }).then(async (report) => {
        const plan = options.plan?.();
        const gate = plan ? gateAdvisory(plan) : undefined;
        if (gate) {
          await options.eventLog?.append({
            category: "run", type: "completion_gate", projectId: options.projectId,
            sessionId: options.sessionId, taskId, role: "orchestrator",
            status: gate.decision.allowed ? "allowed" : "blocked",
            data: { blockers: gate.decision.blockers.map((blocker) => blocker.code),
              disposition: "advisory", authority: "orchestrator" },
          });
        }
        await options.eventLog?.append({
          category: "shadow", type: "completion_review", projectId: options.projectId,
          sessionId: options.sessionId, taskId, runId: report.runId, status: report.verdict,
          usage: { inputTokens: report.usage.inputTokens, outputTokens: report.usage.outputTokens,
            cacheReadTokens: report.usage.cacheReadTokens, cacheWriteTokens: report.usage.cacheWriteTokens,
            cost: report.usage.cost, modelCalls: report.usage.modelCalls },
          data: { issueCount: report.issues.length, unavailableReason: report.unavailableReason,
            activation: report.activation, kind: report.kind, disposition: "advisory", authority: "orchestrator",
            content: { target: instruction, context: reviewContext, report,
              delivery: report.verdict === "pass" ? "silent" : (ctx.isIdle() ? "followUp" : "steer") } },
        });
        if (runEpoch !== epoch || signal.aborted) return;
        if (report.verdict === "pass" && !gate?.text) return;
        const content = [gate?.text, report.verdict === "pass" ? undefined : advisory(report)]
          .filter((part): part is string => part !== undefined).join("\n\n");
        pi.sendMessage({ customType: "context-agent/completion-advisory", content, display: true,
          details: { reportId: report.id, verdict: report.verdict, issues: report.issues.length,
            planBlockers: gate?.decision.blockers.map((blocker) => blocker.code) ?? [] } },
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
