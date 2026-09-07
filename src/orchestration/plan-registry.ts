import { createTaskPlan, TaskPlanController, type CreateTaskPlanInput, type TaskPlan } from "./task-plan.js";

/**
 * Owns the authoritative Task Plan of the active user task.
 *
 * ADR-0007 makes the Task Plan the shared state every role reads and only the Orchestrator writes,
 * but nothing in the product ever held one: `DelegationScheduler` validates a plan it was never
 * given, and the `/plan` view rendered a field no code assigned. This registry is that missing
 * owner. It is deliberately per-task and in-memory — a plan describes one user task and dies with
 * it, so a plan surviving into the next task would be worse than having none.
 */
export class PlanRegistry {
  #taskId: string | undefined;
  #controller: TaskPlanController | undefined;
  readonly #onChange?: (plan: TaskPlan | undefined) => void;

  constructor(options: { onChange?: (plan: TaskPlan | undefined) => void } = {}) {
    this.#onChange = options.onChange;
  }

  /** Starts a new user task. Any plan from the previous task is dropped. */
  begin(taskId: string): void {
    this.#taskId = taskId;
    this.#controller = undefined;
    this.#onChange?.(undefined);
  }

  get taskId(): string | undefined {
    return this.#taskId;
  }

  get controller(): TaskPlanController | undefined {
    return this.#controller;
  }

  snapshot(): TaskPlan | undefined {
    return this.#controller?.snapshot();
  }

  /**
   * Records the Orchestrator's plan for the active task. The plan id is forced to the active task
   * id so a model-supplied id can never address another task's plan.
   */
  adopt(input: Omit<CreateTaskPlanInput, "id">): TaskPlan {
    if (!this.#taskId) throw new Error("No active Task exists for a Task Plan");
    const previous = this.snapshot();
    if (previous?.steps.some((step) => step.status === "running")) {
      throw new Error("Settle running steps before replacing a Task Plan");
    }
    const plan = createTaskPlan({ ...input, id: this.#taskId });
    // Replanning invalidates approval and old review snapshots, never rewinds the revision.
    plan.revision = (previous?.revision ?? 0) + 1;
    this.#controller = new TaskPlanController(plan);
    const snapshot = this.#controller.snapshot();
    this.#onChange?.(snapshot);
    return snapshot;
  }

  /** Applies an Orchestrator-owned transition and republishes the snapshot. */
  update(mutate: (controller: TaskPlanController) => TaskPlan): TaskPlan {
    if (!this.#controller) throw new Error("No active Task Plan exists");
    // A failed multi-transition update must not leave hidden, unpublished partial state.
    const draft = new TaskPlanController(this.#controller.snapshot());
    const plan = mutate(draft);
    this.#controller = draft;
    this.#onChange?.(plan);
    return plan;
  }
}
