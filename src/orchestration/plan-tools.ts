import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PlanRegistry } from "./plan-registry.js";
import type { StepOwner, StepStatus, TaskPlan } from "./task-plan.js";

export interface PlanToolContext {
  plans: PlanRegistry;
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
      "Call record_task_plan before the first delegation of a non-trivial task. Give every step the owner that will actually do it: research for static inspection, execution for mutation, orchestrator for work you do yourself.",
      "A step's owner is enforced: delegate_execution is rejected for a step this plan does not mark execution-owned.",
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
      // A recorded plan is immediately acceptable to act on: the user approval question belongs to
      // the interactive surface, not to the act of writing the plan down.
      const approved = context.plans.update((controller) => controller.transitionTask("orchestrator", "approved"));
      await context.onPlan?.(approved);
      return { content: [{ type: "text" as const, text: render(approved) }], details: { plan: approved } };
    },
  });

  const updateStep = defineTool({
    name: "update_task_step",
    label: "Update Task Step",
    description: "Move one Task Plan step to a new status. Only the Orchestrator may change plan state.",
    promptSnippet: "Advance plan step status",
    promptGuidelines: [
      "Mark a step running when you start it and completed when its result is verified; use skipped when it turns out to be unnecessary, and blocked when it cannot proceed.",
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

  return [record, updateStep];
}
