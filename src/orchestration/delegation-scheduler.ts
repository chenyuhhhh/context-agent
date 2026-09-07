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

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.#available === 0) await new Promise<void>((resolve, reject) => {
      const ready = () => { signal?.removeEventListener("abort", abort); resolve(); };
      const abort = () => {
        this.#waiters.splice(this.#waiters.indexOf(ready), 1);
        reject(signal!.reason);
      };
      this.#waiters.push(ready);
      signal?.addEventListener("abort", abort, { once: true });
    });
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
  readonly #activeSteps = new Set<string>();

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
    if (request.role === "shadow") return this.#runLimited(this.#shadow, runRequest);
    const key = JSON.stringify([request.projectId, request.taskId, request.stepId]);
    if (this.#activeSteps.has(key)) throw new DelegationPolicyError("Delegated step already has an active run");
    this.#activeSteps.add(key);
    try {
      return await (request.role === "research" ? this.#runResearch(runRequest) : this.#runExecution(runRequest));
    } finally {
      this.#activeSteps.delete(key);
    }
  }

  #validatePlan(request: ScheduledRunRequest): void {
    // Shadow is an observer, not a plan-step executor.
    if (request.role === "shadow") return;
    if (!request.plan) throw new DelegationPolicyError("Delegation requires a Task Plan");
    if (request.plan.id !== request.taskId) throw new DelegationPolicyError("Delegation Task does not match the Task Plan");
    if (request.plan.status !== "running") throw new DelegationPolicyError("Delegation requires a running, approved Task Plan");
    if (!request.stepId?.trim()) throw new DelegationPolicyError("Delegation requires a stepId");
    const step = request.plan.steps.find((candidate) => candidate.id === request.stepId);
    if (!step) throw new DelegationPolicyError(`Unknown delegated step: ${request.stepId}`);
    if (step.owner !== request.role) throw new DelegationPolicyError(`Only ${request.role}-owned steps may be delegated to ${request.role}`);
    if (step.status !== "running") throw new DelegationPolicyError("Mark the delegated step running before dispatch");
    const incomplete = step.dependsOn.filter((id) => request.plan!.steps.find((candidate) => candidate.id === id)?.status !== "completed");
    if (incomplete.length) throw new DelegationPolicyError(`Step dependencies are incomplete: ${incomplete.join(", ")}`);
  }

  async #runLimited(semaphore: Semaphore, request: RunRequest): Promise<ManagedRunResult> {
    const release = await semaphore.acquire(request.signal);
    try {
      request.signal?.throwIfAborted();
      return await this.#runManager.run(request);
    } finally {
      release();
    }
  }

  async #runResearch(request: RunRequest): Promise<ManagedRunResult> {
    await this.#waitFor(() => this.#executionPending === 0, request.signal);
    const release = await this.#research.acquire(request.signal);
    // Recheck after queueing: an Execution request may have established its barrier.
    if (this.#executionPending > 0) {
      release();
      return this.#runResearch(request);
    }
    this.#activeResearch += 1;
    try {
      request.signal?.throwIfAborted();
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
      await this.#waitFor(() => this.#activeResearch === 0, request.signal);
      const release = await this.#execution.acquire(request.signal);
      let lease: ExecutionLease | undefined;
      try {
        request.signal?.throwIfAborted();
        lease = this.#createLease(request.projectId);
        await lease.acquire();
        request.signal?.throwIfAborted();
        return await this.#runManager.run(request);
      } finally {
        try { await lease?.release(); } finally { release(); }
      }
    } finally {
      this.#executionPending -= 1;
      this.#notifyState();
    }
  }

  async #waitFor(predicate: () => boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    while (!predicate()) await new Promise<void>((resolve, reject) => {
      signal?.throwIfAborted();
      const ready = () => { signal?.removeEventListener("abort", abort); resolve(); };
      const abort = () => { this.#stateWaiters.delete(ready); reject(signal!.reason); };
      this.#stateWaiters.add(ready);
      signal?.addEventListener("abort", abort, { once: true });
    });
    signal?.throwIfAborted();
  }

  #notifyState(): void {
    for (const resolve of this.#stateWaiters) resolve();
    this.#stateWaiters.clear();
  }
}
