export type TaskStatus =
  | "proposed"
  | "approved"
  | "running"
  | "completed"
  | "blocked"
  | "failed"
  | "cancelled";
export type StepStatus = "pending" | "running" | "completed" | "blocked" | "skipped" | "failed";
export type StepOwner = "orchestrator" | "research" | "execution";
export type PlanRisk = "cross-file" | "dependency" | "security" | "permission" | "persistence";
export type PlanActor = "orchestrator" | "research" | "execution" | "shadow";

export interface AcceptanceCriterion {
  id: string;
  description: string;
}

export interface TaskStep {
  id: string;
  description: string;
  owner: StepOwner;
  status: StepStatus;
  dependsOn: string[];
  affectedFiles: string[];
}

export interface TaskPlan {
  id: string;
  goal: string;
  status: TaskStatus;
  steps: TaskStep[];
  acceptanceCriteria: AcceptanceCriterion[];
  risks: PlanRisk[];
  revision: number;
}

export interface CreateTaskPlanInput {
  id: string;
  goal: string;
  steps: Array<Omit<TaskStep, "status"> & { status?: StepStatus }>;
  acceptanceCriteria: AcceptanceCriterion[];
  risks?: PlanRisk[];
}

export interface PlanPolicyOptions {
  interactive?: boolean;
  autoApprove?: boolean;
}

export class TaskPlanError extends Error {}

const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  proposed: ["approved", "cancelled"],
  approved: ["running", "cancelled"],
  running: ["completed", "blocked", "failed", "cancelled"],
  completed: ["running"],
  blocked: ["running", "cancelled"],
  failed: ["running", "cancelled"],
  cancelled: ["running"],
};

const STEP_TRANSITIONS: Readonly<Record<StepStatus, readonly StepStatus[]>> = {
  pending: ["running", "skipped"],
  running: ["completed", "blocked", "skipped", "failed"],
  completed: ["running"],
  blocked: ["running", "skipped"],
  skipped: ["running"],
  failed: ["running", "skipped"],
};

function assertOrchestrator(actor: PlanActor): void {
  if (actor !== "orchestrator") throw new TaskPlanError("Only the Orchestrator may change a Task Plan");
}

function copyPlan(plan: TaskPlan): TaskPlan {
  return {
    ...plan,
    steps: plan.steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn], affectedFiles: [...step.affectedFiles] })),
    acceptanceCriteria: plan.acceptanceCriteria.map((item) => ({ ...item })),
    risks: [...plan.risks],
  };
}

export function createTaskPlan(input: CreateTaskPlanInput): TaskPlan {
  if (!input.id.trim() || !input.goal.trim()) throw new TaskPlanError("Task id and goal are required");
  if (input.steps.length === 0) throw new TaskPlanError("A Task Plan requires at least one step");
  if (input.acceptanceCriteria.length === 0) throw new TaskPlanError("A Task Plan requires acceptance criteria");
  const ids = new Set(input.steps.map((step) => step.id));
  if (ids.size !== input.steps.length || ids.has("")) throw new TaskPlanError("Step ids must be unique and non-empty");
  const dependencies = new Map(input.steps.map((step) => [step.id, step.dependsOn]));
  for (const step of input.steps) {
    if (!step.description.trim()) throw new TaskPlanError(`Step ${step.id} requires a description`);
    for (const dependency of step.dependsOn) {
      if (!ids.has(dependency) || dependency === step.id) throw new TaskPlanError(`Invalid dependency ${dependency} on ${step.id}`);
    }
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new TaskPlanError(`Cyclic Step dependency involving ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of dependencies.get(id) ?? []) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of ids) visit(id);
  return copyPlan({
    id: input.id,
    goal: input.goal,
    status: "proposed",
    steps: input.steps.map((step) => ({ ...step, status: step.status ?? "pending" })),
    acceptanceCriteria: input.acceptanceCriteria,
    risks: [...new Set(input.risks ?? [])],
    revision: 1,
  });
}

export function isNonTrivialTask(plan: TaskPlan): boolean {
  const files = new Set(plan.steps.flatMap((step) => step.affectedFiles));
  return plan.steps.length > 1 || files.size > 1 || plan.steps.some((step) => step.owner === "execution") || plan.risks.length > 0;
}

export function requiresUserApproval(plan: TaskPlan, options: PlanPolicyOptions = {}): boolean {
  if (options.autoApprove) return false;
  if (options.interactive === false) return true;
  return plan.risks.length > 0 || new Set(plan.steps.flatMap((step) => step.affectedFiles)).size > 1;
}

/** In-memory authoritative Task Plan state. Durable Session entries are added in stage 5. */
export class TaskPlanController {
  #plan: TaskPlan;

  constructor(plan: TaskPlan) {
    this.#plan = copyPlan(plan);
  }

  snapshot(): TaskPlan {
    return copyPlan(this.#plan);
  }

  transitionTask(actor: PlanActor, status: TaskStatus): TaskPlan {
    assertOrchestrator(actor);
    if (!TASK_TRANSITIONS[this.#plan.status].includes(status)) {
      throw new TaskPlanError(`Invalid Task transition: ${this.#plan.status} -> ${status}`);
    }
    if (status === "completed" && this.#plan.steps.some((step) => step.status !== "completed" && step.status !== "skipped")) {
      throw new TaskPlanError("A Task cannot complete while a step is unsettled");
    }
    this.#plan.status = status;
    this.#plan.revision += 1;
    return this.snapshot();
  }

  transitionStep(actor: PlanActor, stepId: string, status: StepStatus): TaskPlan {
    assertOrchestrator(actor);
    if (this.#plan.status !== "running") throw new TaskPlanError("Task must be running before updating steps");
    const step = this.#plan.steps.find((candidate) => candidate.id === stepId);
    if (!step) throw new TaskPlanError(`Unknown step: ${stepId}`);
    if (!STEP_TRANSITIONS[step.status].includes(status)) {
      throw new TaskPlanError(`Invalid Step transition: ${step.status} -> ${status}`);
    }
    if (status === "running") {
      const incomplete = step.dependsOn.filter((id) => this.#plan.steps.find((candidate) => candidate.id === id)?.status !== "completed");
      if (incomplete.length > 0) throw new TaskPlanError(`Step dependencies are incomplete: ${incomplete.join(", ")}`);
    }
    step.status = status;
    this.#plan.revision += 1;
    return this.snapshot();
  }
}
