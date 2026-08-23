import type { ManagedRunResult } from "../agent-runtime/results.js";
import type { RunManager, RunRequest } from "../agent-runtime/run-manager.js";
import type { CognitiveRole } from "../agent-runtime/contracts.js";
import { ExecutionLease, type ExecutionLeaseOptions } from "./execution-lease.js";
import type { TaskPlan } from "./task-plan.js";

export interface ScheduledRunRequest extends RunRequest {
  requestedBy: CognitiveRole;
  plan?: TaskPlan;
}

export interface DelegationSchedulerOptions {
  runManager: RunManager;
  lease: Omit<ExecutionLeaseOptions, "directory"> & { directory: string };
  maxResearch?: number;
  maxShadow?: number;
  createLease?: (projectId: string) => ExecutionLease;
}

export class DelegationPolicyError extends Error {}

class Semaphore {
  #available: number;
  readonly #waiters: Array<() => void> = [];

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error("Semaphore capacity must be positive");
    this.#available = capacity;
  }

  async acquire(): Promise<() => void> {
    if (this.#available === 0) await new Promise<void>((resolve) => this.#waiters.push(resolve));
    else this.#available -= 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiters.shift();
      if (next) next();
      else this.#available += 1;
    };
  }
}

/** Applies deterministic concurrency and mutation ownership rules to Orchestrator delegation. */
export class DelegationScheduler {
  readonly #runManager: RunManager;
  readonly #research: Semaphore;
  readonly #shadow: Semaphore;
  readonly #execution = new Semaphore(1);
  readonly #createLease: (projectId: string) => ExecutionLease;
  #activeResearch = 0;
  #executionPending = 0;
  readonly #stateWaiters = new Set<() => void>();

  constructor(options: DelegationSchedulerOptions) {
    this.#runManager = options.runManager;
    this.#research = new Semaphore(options.maxResearch ?? 2);
    this.#shadow = new Semaphore(options.maxShadow ?? 2);
    this.#createLease = options.createLease ?? ((projectId) => new ExecutionLease(projectId, options.lease));
  }

  async schedule(request: ScheduledRunRequest): Promise<ManagedRunResult> {
    if (request.requestedBy !== "orchestrator") {
      throw new DelegationPolicyError("Only the Orchestrator may create a Delegated Run");
    }
    this.#validatePlan(request);
    const { requestedBy: _requestedBy, plan: _plan, ...runRequest } = request;
    if (request.role === "research") return this.#runResearch(runRequest);
    if (request.role === "shadow") return this.#runLimited(this.#shadow, runRequest);
    return this.#runExecution(runRequest);
  }

  #validatePlan(request: ScheduledRunRequest): void {
    if (!request.plan) return;
    if (request.plan.id !== request.taskId) throw new DelegationPolicyError("Delegation Task does not match the Task Plan");
    if (request.role === "execution" && request.plan.status !== "approved" && request.plan.status !== "running") {
      throw new DelegationPolicyError("Execution requires an accepted Task Plan");
    }
    if (request.stepId) {
      const step = request.plan.steps.find((candidate) => candidate.id === request.stepId);
      if (!step) throw new DelegationPolicyError(`Unknown delegated step: ${request.stepId}`);
      if (request.role === "execution" && step.owner !== "execution") {
        throw new DelegationPolicyError("Only an Execution-owned step may be delegated to Execution");
      }
    }
  }

  async #runLimited(semaphore: Semaphore, request: RunRequest): Promise<ManagedRunResult> {
    const release = await semaphore.acquire();
    try {
      return await this.#runManager.run(request);
    } finally {
      release();
    }
  }

  async #runResearch(request: RunRequest): Promise<ManagedRunResult> {
    await this.#waitFor(() => this.#executionPending === 0);
    const release = await this.#research.acquire();
    // Recheck after queueing: an Execution request may have established its barrier.
    if (this.#executionPending > 0) {
      release();
      return this.#runResearch(request);
    }
    this.#activeResearch += 1;
    try {
      return await this.#runManager.run(request);
    } finally {
      this.#activeResearch -= 1;
      release();
      this.#notifyState();
    }
  }

  async #runExecution(request: RunRequest): Promise<ManagedRunResult> {
    this.#executionPending += 1;
    try {
      await this.#waitFor(() => this.#activeResearch === 0);
      const release = await this.#execution.acquire();
      const lease = this.#createLease(request.projectId);
      try {
        await lease.acquire();
        return await this.#runManager.run(request);
      } finally {
        await lease.release();
        release();
      }
    } finally {
      this.#executionPending -= 1;
      this.#notifyState();
    }
  }

  async #waitFor(predicate: () => boolean): Promise<void> {
    while (!predicate()) await new Promise<void>((resolve) => this.#stateWaiters.add(resolve));
  }

  #notifyState(): void {
    for (const resolve of this.#stateWaiters) resolve();
    this.#stateWaiters.clear();
  }
}
