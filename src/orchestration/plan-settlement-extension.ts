import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { EventLog } from "../observability/event-log.js";
import type { TaskPlan } from "./task-plan.js";

/** Structural bookkeeping only. This does not claim to verify acceptance evidence. */
export function inspectPlanSettlement(plan: TaskPlan): { settled: boolean; unsettledSteps: string[]; text?: string } {
  const unsettledSteps = plan.steps.filter((step) => !["completed", "skipped"].includes(step.status)).map((step) => step.id);
  if (["completed", "blocked", "failed", "cancelled"].includes(plan.status)) return { settled: true, unsettledSteps };
  return {
    settled: false, unsettledSteps,
    text: plan.status === "proposed" ? undefined : [
      `Task Plan ${plan.id} (revision ${plan.revision}) is still ${plan.status}.`,
      unsettledSteps.length ? `Unsettled steps: ${unsettledSteps.join(", ")}. Verify results and update_task_step, or record why work stops.` : "All steps are settled; record your acceptance judgment.",
      "Use update_task_status to complete, block, fail or cancel the task. Only the Orchestrator decides acceptance.",
    ].join("\n"),
  };
}

/** Runs without Shadow, including when its model is disabled, slow or unavailable. */
export function createPlanSettlementExtension(options: {
  projectId: string;
  sessionId: string;
  plan: () => TaskPlan | undefined;
  eventLog?: EventLog;
}): ExtensionFactory {
  return (pi) => {
    let lastChecked = "";
    let nudgedTask: string | undefined;
    let shutdown = false;
    pi.on("session_shutdown", () => { shutdown = true; });
    pi.on("agent_settled", async (_event, ctx) => {
      const plan = options.plan();
      if (!plan || shutdown) return;
      const key = `${plan.id}:${plan.revision}`;
      if (key === lastChecked) return;
      lastChecked = key;
      const result = inspectPlanSettlement(plan);
      const current = () => {
        const latest = options.plan();
        return !shutdown && latest?.id === plan.id && latest.revision === plan.revision;
      };
      await options.eventLog?.append({
        category: "run", type: "plan_settlement", projectId: options.projectId,
        sessionId: options.sessionId, taskId: plan.id, role: "orchestrator",
        status: result.settled ? "settled" : "unsettled",
        data: { revision: plan.revision, taskStatus: plan.status, unsettledSteps: result.unsettledSteps,
          scope: "plan_structure_only", disposition: "advisory", authority: "orchestrator" },
      });
      // At most one automatic nudge per task; an ignored advisory must not create an infinite loop.
      if (!current() || !result.text || nudgedTask === plan.id) return;
      nudgedTask = plan.id;
      pi.sendMessage({ customType: "context-agent/plan-advisory", content: result.text, display: true,
        details: { taskId: plan.id, revision: plan.revision, unsettledSteps: result.unsettledSteps } },
      { deliverAs: ctx.isIdle() ? "followUp" : "steer", triggerTurn: true });
    });
  };
}
