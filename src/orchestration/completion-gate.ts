import type { ValidationResult, VerifiedEvidenceRef } from "../agent-runtime/results.js";
import type { ShadowReport } from "../shadow/reporting.js";
import type { ShadowRunRequest } from "../shadow/runner.js";
import type { TaskPlan, TaskPlanController } from "./task-plan.js";

export type CompletionBlockerCode =
  | "trivial_task"
  | "unsettled_step"
  | "missing_acceptance_evidence"
  | "unverified_acceptance_evidence"
  | "changes_not_recorded"
  | "validation_not_recorded"
  | "new_validation_failure"
  | "required_validation_not_run"
  | "required_validation_unavailable"
  | "review_issues"
  | "review_unavailable";

export interface AcceptanceEvidence {
  criterionId: string;
  evidence: VerifiedEvidenceRef[];
}

export interface CompletionGateInput {
  plan: TaskPlan;
  acceptanceEvidence: AcceptanceEvidence[];
  validation: ValidationResult[];
  changesRecorded: boolean;
  validationRecorded: boolean;
  requiredChecks?: string[];
  review?: ShadowReport;
}

export interface CompletionBlocker {
  code: CompletionBlockerCode;
  message: string;
  ids?: string[];
}

export interface CompletionGateDecision {
  allowed: boolean;
  blockers: CompletionBlocker[];
  preexistingFailures: string[];
  reviewVerdict?: ShadowReport["verdict"];
  /** Shadow observations are evidence for Main, never authoritative blockers. */
  advisories: CompletionBlocker[];
}

/** Pure deterministic acceptance policy. Shadow output is advisory; only Main applies the decision. */
export function evaluateCompletion(input: CompletionGateInput): CompletionGateDecision {
  const blockers: CompletionBlocker[] = [];
  const unsettled = input.plan.steps.filter((step) => step.status !== "completed" && step.status !== "skipped");
  if (unsettled.length > 0) {
    blockers.push({ code: "unsettled_step", message: "Every step must be completed or explicitly skipped.", ids: unsettled.map((step) => step.id) });
  }

  const evidence = new Map(input.acceptanceEvidence.map((item) => [item.criterionId, item.evidence]));
  const missing: string[] = [];
  const unverified: string[] = [];
  for (const criterion of input.plan.acceptanceCriteria) {
    const refs = evidence.get(criterion.id) ?? [];
    if (refs.length === 0) missing.push(criterion.id);
    else if (refs.some((ref) => !ref.verified)) unverified.push(criterion.id);
  }
  if (missing.length > 0) blockers.push({ code: "missing_acceptance_evidence", message: "Acceptance criteria are missing evidence.", ids: missing });
  if (unverified.length > 0) blockers.push({ code: "unverified_acceptance_evidence", message: "Acceptance evidence could not be verified.", ids: unverified });
  if (!input.changesRecorded) blockers.push({ code: "changes_not_recorded", message: "Workspace changes have not been recorded." });
  if (!input.validationRecorded) blockers.push({ code: "validation_not_recorded", message: "Validation results have not been recorded." });

  const required = new Set(input.requiredChecks ?? []);
  const preexistingFailures: string[] = [];
  for (const result of input.validation) {
    if (result.status === "new_failure") blockers.push({ code: "new_validation_failure", message: `Validation introduced a failure: ${result.check}`, ids: [result.check] });
    if (result.status === "preexisting_failure") preexistingFailures.push(result.check);
    if (required.has(result.check) && result.status === "not_run") blockers.push({ code: "required_validation_not_run", message: `Required validation was not run: ${result.check}`, ids: [result.check] });
    if (required.has(result.check) && result.status === "unavailable") blockers.push({ code: "required_validation_unavailable", message: `Required validation is unavailable: ${result.check}`, ids: [result.check] });
    required.delete(result.check);
  }
  for (const check of required) blockers.push({ code: "required_validation_not_run", message: `Required validation was not recorded: ${check}`, ids: [check] });

  const advisories: CompletionBlocker[] = [];
  if (!input.review || input.review.verdict === "unavailable") {
    advisories.push({ code: "review_unavailable", message: "Completion Shadow did not return an attributable advisory." });
  } else if (input.review.verdict === "issues") {
    advisories.push({ code: "review_issues", message: "Completion Shadow reported issues for Main to judge.", ids: input.review.issues.map((_, index) => String(index + 1)) });
  }

  return { allowed: blockers.length === 0, blockers, preexistingFailures, reviewVerdict: input.review?.verdict, advisories };
}

export interface CompletionGateRunOptions extends Omit<CompletionGateInput, "review"> {
  reviewRequest: Omit<ShadowRunRequest, "kind" | "activation">;
  reviewer: { completionReview(request: Omit<ShadowRunRequest, "kind" | "activation">): Promise<ShadowReport> };
}

export interface CompletionGateRunResult {
  decision: CompletionGateDecision;
  reports: ShadowReport[];

}

/** Collects one advisory review. It never starts remediation or changes authoritative task state. */
export async function collectCompletionAdvisory(options: CompletionGateRunOptions): Promise<CompletionGateRunResult> {
  const review = await options.reviewer.completionReview(options.reviewRequest);
  const decision = evaluateCompletion({ ...options, review });
  return { decision, reports: [review] };
}

/** @deprecated Use collectCompletionAdvisory; retained as a compatibility alias. */
export const runCompletionGate = collectCompletionAdvisory;

/** Only the Orchestrator may apply an accepted deterministic decision to authoritative plan state. */
export function applyCompletionDecision(controller: TaskPlanController, decision: CompletionGateDecision): TaskPlan {
  if (!decision.allowed) throw new Error(`Completion gate blocked: ${decision.blockers.map((item) => item.code).join(", ")}`);
  return controller.transitionTask("orchestrator", "completed");
}
