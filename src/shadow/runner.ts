import type { DelegationScheduler } from "../orchestration/delegation-scheduler.js";
import type { TaskPlan } from "../orchestration/task-plan.js";
import { createShadowReport, type ShadowActivation, type ShadowReport, type ShadowReviewKind, type ShadowReportStore } from "./reporting.js";

export interface ShadowRunRequest {
  kind: ShadowReviewKind;
  activation: ShadowActivation;
  projectId: string;
  taskId: string;
  stepId?: string;
  task: string;
  context: string;
  contextPacketId?: string;
  plan?: TaskPlan;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxInspectionCalls?: number;
}

export interface ShadowRunnerOptions {
  scheduler: Pick<DelegationScheduler, "schedule">;
  reportStore?: Pick<ShadowReportStore, "save">;
  now?: () => Date;
}

function assignment(request: ShadowRunRequest): string {
  const focus = request.kind === "completion-review"
    ? "Independently determine whether the accepted plan and acceptance criteria are supported by current evidence, changes, and validation."
    : "Independently verify the evidence produced during the current work phase and identify unsupported claims, contradictions, or missed risks.";
  return [
    `Review kind: ${request.kind}`,
    focus,
    "Remain read-only. Do not execute builds or tests.",
    request.maxInspectionCalls === undefined
      ? "Investigate proportionately and submit the typed report as soon as a useful conclusion is available."
      : `Finish promptly: use at most ${request.maxInspectionCalls} read-only inspection tool calls, then submit the typed report immediately. Do not broadly survey the repository.`,
    ...(request.maxInspectionCalls === undefined ? [] : ["If the supplied trajectory cannot support a conclusion after that bounded inspection, return blocked instead of continuing to investigate."]),
    "You are advisory: report concise attributable observations; only the Orchestrator may judge task state or decide whether action is warranted.",
    "Return pass only when no attributable issue remains; otherwise return issues with evidence and suggested fixes.",
    "If the available material cannot support a conclusion, return the delegated run as blocked rather than guessing.",
    "",
    "## Review target",
    request.task,
  ].join("\n");
}

/** Runs a read-only Shadow through the shared runtime and emits a curated typed report. */
export class ShadowRunner {
  readonly #scheduler: ShadowRunnerOptions["scheduler"];
  readonly #reportStore?: ShadowRunnerOptions["reportStore"];
  readonly #now?: () => Date;

  constructor(options: ShadowRunnerOptions) {
    this.#scheduler = options.scheduler;
    this.#reportStore = options.reportStore;
    this.#now = options.now;
  }

  async run(request: ShadowRunRequest): Promise<ShadowReport> {
    const attempts = 1;
    let report: ShadowReport | undefined;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const result = await this.#scheduler.schedule({
        role: "shadow",
        requestedBy: "orchestrator",
        projectId: request.projectId,
        taskId: request.taskId,
        stepId: request.stepId,
        task: assignment(request),
        context: request.context,
        contextPacketId: request.contextPacketId,
        plan: request.plan,
        signal: request.signal,
        timeoutMs: request.timeoutMs,
        // Shadow retry policy is owned here so a report-level unavailable result can be retried.
        maxAttempts: 1,
      });
      report = createShadowReport({ ...request, result, now: this.#now });
      this.#reportStore?.save(report);
      if (report.verdict !== "unavailable" || request.signal?.aborted) break;
    }
    return report!;
  }
}
