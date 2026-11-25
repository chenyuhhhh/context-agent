import type { CognitiveRole } from "../agent-runtime/contracts.js";
import type { ManagedRunResult } from "../agent-runtime/results.js";
import type { RunManager, RunRequest } from "../agent-runtime/run-manager.js";
import { ExecutionLease, type ExecutionLeaseOptions } from "./execution-lease.js";
import type { WorktreeManager, WorktreeRunArtifact } from "./worktree-manager.js";

export type ExecutionIsolationMode = "worktree" | "shared";

export interface ScheduledRunRequest extends RunRequest {
  requestedBy: CognitiveRole;
  /** Execution isolation strategy. `worktree` runs concurrently in a detached checkout; `shared` takes the workspace lease. */
  isolation?: ExecutionIsolationMode;
}

export interface DelegationSchedulerOptions {
  runManager: RunManager;
  lease: Omit<ExecutionLeaseOptions, "directory"> & { directory: string };
  worktrees?: WorktreeManager;
  maxResearch?: number;
  maxWorktreeExecution?: number;
  createLease?: (projectId: string) => ExecutionLease;
}

export class DelegationPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DelegationPolicyError";
  }
}

class Semaphore {
  #available: number;
  readonly #waiters: Array<() => void> = [];

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error("Semaphore capacity must be positive");
    this.#available = capacity;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.#available === 0) {
      await new Promise<void>((resolve, reject) => {
        const ready = (): void => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = (): void => {
          const idx = this.#waiters.indexOf(ready);
          if (idx >= 0) this.#waiters.splice(idx, 1);
          reject(signal!.reason ?? new Error("Aborted while waiting for delegation slot"));
        };
        this.#waiters.push(ready);
        signal?.addEventListener("abort", abort, { once: true });
      });
    } else {
      this.#available -= 1;
    }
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

/**
 * Concurrency and workspace-isolation scheduler for delegated subagent runs.
 *
 * - Only the Orchestrator may create delegated runs (non-recursive).
 * - `research` runs execute in parallel (default max 4), blocked only while a `shared` Execution
 *   holds the main workspace mutation barrier.
 * - `execution` with `isolation: "worktree"` runs in its own detached Git worktree (default max 2
 *   in parallel!) without blocking Research or taking the shared workspace lease.
 * - `execution` with `isolation: "shared"` serializes against Research and acquires the cross-process
 *   `ExecutionLease`.
 */
export class DelegationScheduler {
  readonly #runManager: RunManager;
  readonly #worktrees?: WorktreeManager;
  readonly #research: Semaphore;
  readonly #worktreeExecution: Semaphore;
  readonly #sharedExecution = new Semaphore(1);
  readonly #createLease: (projectId: string) => ExecutionLease;
  #activeResearch = 0;
  #sharedExecutionPending = 0;
  readonly #stateWaiters = new Set<() => void>();

  constructor(options: DelegationSchedulerOptions) {
    this.#runManager = options.runManager;
    this.#worktrees = options.worktrees;
    this.#research = new Semaphore(options.maxResearch ?? 4);
    this.#worktreeExecution = new Semaphore(options.maxWorktreeExecution ?? 2);
    this.#createLease = options.createLease ?? ((projectId) => new ExecutionLease(projectId, options.lease));
  }

  get worktrees(): WorktreeManager | undefined {
    return this.#worktrees;
  }

  async schedule(request: ScheduledRunRequest): Promise<ManagedRunResult> {
    if (request.requestedBy !== "orchestrator") {
      throw new DelegationPolicyError("Only the Orchestrator may create a Delegated Run");
    }
    const { requestedBy: _requestedBy, isolation, ...runRequest } = request;
    if (request.role === "research") {
      return this.#runResearch(runRequest);
    }
    const effectiveIsolation = await this.#resolveIsolation(isolation);
    if (effectiveIsolation === "worktree") {
      return this.#runWorktreeExecution(runRequest);
    }
    return this.#runSharedExecution(runRequest);
  }

  async #resolveIsolation(requested?: ExecutionIsolationMode): Promise<ExecutionIsolationMode> {
    if (requested === "shared") return "shared";
    if (requested === "worktree") {
      if (!this.#worktrees || !(await this.#worktrees.isSupported())) {
        throw new DelegationPolicyError(
          "Worktree isolation requires a Git repository with at least one commit; use isolation='shared' instead",
        );
      }
      return "worktree";
    }
    return "shared";
  }

  async #runResearch(request: RunRequest): Promise<ManagedRunResult> {
    await this.#waitFor(() => this.#sharedExecutionPending === 0, request.signal);
    const release = await this.#research.acquire(request.signal);
    if (this.#sharedExecutionPending > 0) {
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

  async #runWorktreeExecution(request: RunRequest): Promise<ManagedRunResult> {
    const release = await this.#worktreeExecution.acquire(request.signal);
    try {
      request.signal?.throwIfAborted();
      const handle = await this.#worktrees!.create();
      let result: ManagedRunResult;
      let artifact: WorktreeRunArtifact | undefined;
      try {
        result = await this.#runManager.run({
          ...request,
          runId: handle.runId,
          cwd: handle.worktreePath,
          gitWorktree: {
            commonGitDir: handle.commonGitDir,
            worktreeGitDir: handle.worktreeGitDir,
          },
        });
      } catch (error) {
        await handle.cleanup();
        throw error;
      }
      artifact = await handle.finalize();
      if (result.status === "terminated") return result;
      return {
        ...result,
        changedFiles: artifact.changedFiles,
        worktree: {
          isolated: true,
          baseCommit: artifact.baseCommit,
          diffStat: artifact.diffStat,
          hasChanges: artifact.hasChanges,
          applied: false,
        },
      };
    } finally {
      release();
    }
  }

  async #runSharedExecution(request: RunRequest): Promise<ManagedRunResult> {
    this.#sharedExecutionPending += 1;
    try {
      await this.#waitFor(() => this.#activeResearch === 0, request.signal);
      const release = await this.#sharedExecution.acquire(request.signal);
      let lease: ExecutionLease | undefined;
      try {
        request.signal?.throwIfAborted();
        lease = this.#createLease(request.projectId);
        await lease.acquire();
        request.signal?.throwIfAborted();
        return await this.#runManager.run(request);
      } finally {
        try {
          await lease?.release();
        } finally {
          release();
        }
      }
    } finally {
      this.#sharedExecutionPending -= 1;
      this.#notifyState();
    }
  }

  /** Apply a completed worktree Execution run's patch to the main workspace under `ExecutionLease`. */
  async applyWorktreeRun(projectId: string, runId: string): Promise<WorktreeRunArtifact> {
    if (!this.#worktrees) {
      throw new DelegationPolicyError("Worktree manager is not configured");
    }
    this.#sharedExecutionPending += 1;
    try {
      await this.#waitFor(() => this.#activeResearch === 0);
      const release = await this.#sharedExecution.acquire();
      let lease: ExecutionLease | undefined;
      try {
        lease = this.#createLease(projectId);
        await lease.acquire();
        return await this.#worktrees.applyRunPatch(runId);
      } finally {
        try {
          await lease?.release();
        } finally {
          release();
        }
      }
    } finally {
      this.#sharedExecutionPending -= 1;
      this.#notifyState();
    }
  }

  async #waitFor(predicate: () => boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    while (!predicate()) {
      await new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        const ready = (): void => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = (): void => {
          this.#stateWaiters.delete(ready);
          reject(signal!.reason ?? new Error("Aborted while waiting on workspace barrier"));
        };
        this.#stateWaiters.add(ready);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    signal?.throwIfAborted();
  }

  #notifyState(): void {
    for (const resolve of this.#stateWaiters) resolve();
    this.#stateWaiters.clear();
  }
}
