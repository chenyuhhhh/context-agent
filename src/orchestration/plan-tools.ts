import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PlanRegistry } from "./plan-registry.js";
import { requiresUserApproval, type StepOwner, type StepStatus, type TaskPlan } from "./task-plan.js";

export interface PlanToolContext {
  plans: PlanRegistry;
  /** Host-owned opt-in; never a model-supplied argument. */
  autoApprove?: boolean;
  onPlan?: (plan: TaskPlan) => void | Promise<void>;
}

function render(plan: TaskPlan): string {
  const steps = plan.steps.map((step) => `${step.id} [${step.owner}] ${step.status}: ${step.description}`);
  return [
    `Task Plan ${plan.id}: ${plan.status} (revision ${plan.revision})`,
    plan.goal,
    ...steps,
    `Acceptance: ${plan.acceptanceCriteria.map((item) => `${item.id}=${item.description}`).join("; ")}`,
    plan.risks.length > 0 ? `Risks: ${plan.risks.join(", ")}` : undefined,
  ].filter((line): line is string => line !== undefined).join("\n");
}

/**
 * Model-callable Task Plan authoring for the Orchestrator.
 *
 * The plan is not paperwork: `record_task_plan` is what makes step ownership enforceable, because
 * `DelegationScheduler` can only check that an Execution assignment targets an Execution-owned step
 * if a plan exists to check against.
 */
export function createPlanTools(context: PlanToolContext) {
  const record = defineTool({
    name: "record_task_plan",
    label: "Record Task Plan",
    description: "Record the structured Task Plan for the current user task before delegating. Each step declares the role that owns it, and delegation is checked against that ownership.",
    promptSnippet: "Record the plan and step owners before delegating",
    promptGuidelines: [
      "Call record_task_plan before any delegation, then approve_task_plan before starting steps. Give every step its actual owner: research for static inspection, execution for mutation, orchestrator for work you do yourself.",
      "Delegation requires a running step with matching owner and completed dependencies. Use update_task_step before dispatch and after verifying its result.",
    ],
    parameters: Type.Object({
      goal: Type.String({ minLength: 1, description: "What the user's task must achieve." }),
      steps: Type.Array(
        Type.Object({
          id: Type.String({ minLength: 1, description: "Short unique step identifier, referenced when delegating." }),
          description: Type.String({ minLength: 1 }),
          owner: Type.Union([Type.Literal("orchestrator"), Type.Literal("research"), Type.Literal("execution")], {
            description: "The role that performs this step.",
          }),
          dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Step ids that must complete first." })),
          affectedFiles: Type.Optional(Type.Array(Type.String())),
        }),
        { minItems: 1 },
      ),
      acceptanceCriteria: Type.Array(
        Type.Object({ id: Type.String({ minLength: 1 }), description: Type.String({ minLength: 1 }) }),
        { minItems: 1, description: "How the finished task is judged." },
      ),
      risks: Type.Optional(Type.Array(Type.Union([
        Type.Literal("cross-file"), Type.Literal("dependency"), Type.Literal("security"),
        Type.Literal("permission"), Type.Literal("persistence"),
      ]))),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      const plan = context.plans.adopt({
        goal: params.goal,
        steps: params.steps.map((step) => ({
          id: step.id,
          description: step.description,
          owner: step.owner as StepOwner,
          dependsOn: step.dependsOn ?? [],
          affectedFiles: step.affectedFiles ?? [],
        })),
        acceptanceCriteria: params.acceptanceCriteria,
        risks: params.risks,
      });
      await context.onPlan?.(plan);
      return { content: [{ type: "text" as const, text: render(plan) }], details: { plan } };
    },
  });

  const updateStep = defineTool({
    name: "update_task_step",
    label: "Update Task Step",
    description: "Move one Task Plan step to a new status. Only the Orchestrator may change plan state.",
    promptSnippet: "Advance plan step status",
    promptGuidelines: [
      "Use update_task_step to mark a step running before dispatch and completed only after verifying its result. Use skipped when unnecessary, or blocked when it cannot proceed. A skipped prerequisite does not satisfy dependencies: replan if necessary.",
    ],
    parameters: Type.Object({
      stepId: Type.String({ minLength: 1 }),
      status: Type.Union([
        Type.Literal("running"), Type.Literal("completed"), Type.Literal("blocked"),
        Type.Literal("skipped"), Type.Literal("failed"),
      ]),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      const plan = context.plans.update((controller) => {
        const current = controller.snapshot();
        // The task itself must be running before its steps can advance.
        if (current.status === "approved") controller.transitionTask("orchestrator", "running");
        return controller.transitionStep("orchestrator", params.stepId, params.status as StepStatus);
      });
      await context.onPlan?.(plan);
      return { content: [{ type: "text" as const, text: render(plan) }], details: { plan } };
    },
  });

  const approve = defineTool({
    name: "approve_task_plan",
    label: "Approve Task Plan",
    description: "Authorize the recorded proposal under the host approval policy. Risky or cross-file plans require UI confirmation; headless approval requires the host's --auto-approve opt-in.",
    parameters: Type.Object({}),
    executionMode: "sequential",
    async execute(_id, _params, signal, _update, ctx) {
      const proposal = context.plans.snapshot();
      if (!proposal || proposal.status !== "proposed") throw new Error("No proposed Task Plan to approve");
      if (requiresUserApproval(proposal, { interactive: ctx.hasUI === true, autoApprove: context.autoApprove })) {
        if (!ctx.hasUI) throw new Error("Task Plan needs user approval; headless runs require explicit --auto-approve");
        if (!await ctx.ui.confirm("Approve Task Plan?", render(proposal), { signal })) {
          throw new Error("Task Plan approval declined");
        }
      }
      signal?.throwIfAborted();
      const current = context.plans.snapshot();
      if (current?.id !== proposal.id || current.revision !== proposal.revision) {
        throw new Error("Task Plan changed while awaiting approval; approve the current proposal instead");
      }
      const plan = context.plans.update((controller) => controller.transitionTask("orchestrator", "approved"));
      await context.onPlan?.(plan);
      return { content: [{ type: "text" as const, text: render(plan) }], details: { plan } };
    },
  });

  const updateTask = defineTool({
    name: "update_task_status",
    label: "Update Task Status",
    description: "Explicitly complete, block, fail, cancel or reopen the current task. Completion requires settled steps and the Orchestrator's acceptance explanation for every criterion; these explanations are judgments, not automatically verified evidence.",
    promptSnippet: "Record task acceptance or stopping reason",
    promptGuidelines: ["Use update_task_status when the task is finished or stops. Provide acceptance explanations for every criterion when completing; reopen with running before changing a settled task's steps."],
    parameters: Type.Object({
      status: Type.Union([Type.Literal("running"), Type.Literal("completed"), Type.Literal("blocked"), Type.Literal("failed"), Type.Literal("cancelled")]),
      reason: Type.String({ minLength: 1 }),
      acceptance: Type.Optional(Type.Array(Type.Object({ criterionId: Type.String({ minLength: 1 }), explanation: Type.String({ minLength: 1 }) }))),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      if (!params.reason.trim()) throw new Error("A task transition requires a reason");
      const current = context.plans.snapshot();
      if (!current) throw new Error("No active Task Plan exists");
      if (params.status === "completed") {
        const accepted = new Set((params.acceptance ?? []).filter((item) => item.explanation.trim()).map((item) => item.criterionId));
        if (current.acceptanceCriteria.some((criterion) => !accepted.has(criterion.id))) {
          throw new Error("Explain acceptance of every criterion before completing the task");
        }
      }
      const plan = context.plans.update((controller) => controller.transitionTask("orchestrator", params.status));
      await context.onPlan?.(plan);
      return { content: [{ type: "text" as const, text: `${render(plan)}\nReason: ${params.reason}` }],
        details: { plan, reason: params.reason, acceptance: params.acceptance ?? [], authority: "orchestrator" } };
    },
  });

  return [record, approve, updateStep, updateTask];
}
