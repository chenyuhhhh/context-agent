import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TrustedGitWorktree } from "../sandbox/bwrap-sandbox.js";
import { resolveSymlinks, resolveSymlinksWithinRoot } from "../tool-policy/path-resolution.js";
import {
  buildWorkspaceSensitiveScanIndex,
  evaluateWorkspacePathSensitivity,
  isFileContentSensitive,
  isPathDeniedBySensitiveScan,
  isSensitivePath,
} from "../tool-policy/sensitive-paths.js";
import type { DelegatedRole, RoleContract } from "./contracts.js";
import { getRoleContract } from "./contracts.js";
import type { ModelBinding } from "./model-bindings.js";
import { ModelBindingError, ModelBindingRegistry } from "./model-bindings.js";
import type {
  ChangedFile,
  EvidenceRef,
  ManagedRunResult,
  RunResult,
  RunSubmission,
  RunTerminationReason,
  UsageSummary,
  ValidationClaim,
  ValidationResult,
  VerifiedEvidenceRef,
} from "./results.js";
import { EMPTY_USAGE } from "./results.js";
import { createRunSubmissionTool } from "./submission-tool.js";

export interface RunRequest {
  runId?: string;
  role: DelegatedRole;
  task: string;
  projectId: string;
  taskId: string;
  /** Optional working directory override (used for detached Git worktree runs). */
  cwd?: string;
  /** Extra paths writable inside sandbox (never overrides read-only git metadata protections). */
  extraWritablePaths?: readonly string[];
  /** Trusted linked-worktree git metadata supplied by WorktreeManager. */
  gitWorktree?: TrustedGitWorktree;
  contextPacketId?: string;
  context?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  cancellationReason?: Extract<RunTerminationReason, "user_cancelled" | "session_replaced" | "process_exit">;
  maxAttempts?: number;
}

export interface RunToolActivity {
  readonly calls: ReadonlyMap<string, { toolName: string; isError?: boolean; args?: unknown; result?: unknown }>;
}

export interface ManagedRunSession {
  prompt(prompt: string): Promise<void>;
  abort(): Promise<void>;
  dispose(): void | Promise<void>;
  usage(): UsageSummary;
  activity(): RunToolActivity;
  failure?(): Error | undefined;
}

export interface RunSessionFactoryOptions {
  runId: string;
  request: RunRequest;
  binding: ModelBinding;
  contract: RoleContract;
  submissionTool: ToolDefinition;
  signal: AbortSignal;
}

export type RunSessionFactory = (options: RunSessionFactoryOptions) => Promise<ManagedRunSession>;

export interface RunMeasurement {
  begin(runId: string, request: RunRequest): Promise<unknown> | unknown;
  changedFiles(snapshot: unknown, runId: string, request: RunRequest): Promise<ChangedFile[]> | ChangedFile[];
}

export interface EvidenceVerifierContext {
  cwd: string;
  activity: RunToolActivity;
}

export type EvidenceVerifier = (
  evidence: EvidenceRef,
  context: EvidenceVerifierContext,
) => Promise<VerifiedEvidenceRef> | VerifiedEvidenceRef;

export type RunLifecycleState = "starting" | "running" | "cancelling" | "settled";
export interface RunLifecycleEvent {
  runId: string;
  role: DelegatedRole;
  state: RunLifecycleState;
  at: string;
  attempt: number;
  terminationReason?: RunTerminationReason;
}

interface ActiveRun {
  role: DelegatedRole;
  controller: AbortController;
  reason?: RunTerminationReason;
  session?: ManagedRunSession;
  attempt: number;
}

async function disposeFailedSession(session: ManagedRunSession): Promise<void> {
  try {
    await session.dispose();
  } catch {
    // A synchronous or async cleanup failure must not mask the original termination.
  }
}

const noMeasurement: RunMeasurement = {
  begin: () => undefined,
  changedFiles: () => [],
};

function addUsage(left: UsageSummary, right: UsageSummary): UsageSummary {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    cost: left.cost + right.cost,
    modelCalls: left.modelCalls + right.modelCalls,
  };
}

export function createLocalEvidenceVerifier(defaultCwd: string, options: { allowOutsideProject?: boolean } = {}): EvidenceVerifier {
  const defaultRoot = path.resolve(defaultCwd);
  return async (evidence, context) => {
    const root = context.cwd ? path.resolve(context.cwd) : defaultRoot;
    if (evidence.kind === "tool" || evidence.kind === "run") {
      const direct = context.activity.calls.get(evidence.source);
      const matched =
        direct ??
        [...context.activity.calls.values()].find((call) => {
          if (!call.args || typeof call.args !== "object") return false;
          const args = call.args as Record<string, unknown>;
          return [args.command, args.path, args.pattern, args.query].some(
            (value) =>
              value === evidence.source ||
              (typeof value === "string" && evidence.source.length >= 8 && value.includes(evidence.source)),
          );
        });
      const verified = Boolean(matched) && matched?.isError !== true;
      return {
        ...evidence,
        verified,
        issue: verified
          ? undefined
          : matched?.isError
            ? "observed tool call failed"
            : `${evidence.kind} evidence was not observed in this run`,
      };
    }
    if (evidence.kind !== "file") {
      return { ...evidence, verified: false, issue: `${evidence.kind} evidence needs an external verifier` };
    }
    const sourcePath = evidence.source.replace(/(?::\d+(?:-\d+)?)$/, "");
    const target = path.resolve(root, sourcePath);

    if (options.allowOutsideProject) {
      if (isSensitivePath(sourcePath) || isSensitivePath(target)) {
        return { ...evidence, verified: false, issue: "sensitive file evidence is excluded" };
      }
      let realTarget: string;
      try {
        realTarget = resolveSymlinks(target);
      } catch {
        return { ...evidence, verified: false, issue: "file evidence does not exist" };
      }
      if (isSensitivePath(realTarget) || isFileContentSensitive(realTarget)) {
        return { ...evidence, verified: false, issue: "sensitive file evidence is excluded" };
      }
      try {
        await stat(realTarget);
        return { ...evidence, verified: true };
      } catch {
        return { ...evidence, verified: false, issue: "file evidence does not exist" };
      }
    }

    let realRoot: string;
    try {
      realRoot = resolveSymlinks(root);
    } catch {
      realRoot = root;
    }

    const resolved = resolveSymlinksWithinRoot(realRoot, target, { aliasRoot: root });
    if (!resolved.inside) {
      if (isSensitivePath(sourcePath) || isSensitivePath(target)) {
        return { ...evidence, verified: false, issue: "sensitive file evidence is excluded" };
      }
      return { ...evidence, verified: false, issue: "file evidence is outside the project" };
    }

    if (existsSync(realRoot)) {
      try {
        const scanIndex = buildWorkspaceSensitiveScanIndex(realRoot);
        if (isPathDeniedBySensitiveScan(scanIndex, resolved.real)) {
          return { ...evidence, verified: false, issue: "sensitive file evidence is excluded" };
        }
      } catch {
        return { ...evidence, verified: false, issue: "sensitive file evidence is excluded" };
      }
    }

    const sensitivity = evaluateWorkspacePathSensitivity(realRoot, target, { aliasRoot: root });
    if (!sensitivity.inside) {
      return { ...evidence, verified: false, issue: "file evidence is outside the project" };
    }
    if (sensitivity.sensitive) {
      return { ...evidence, verified: false, issue: "sensitive file evidence is excluded" };
    }

    try {
      await stat(resolved.real);
      return { ...evidence, verified: true };
    } catch {
      return { ...evidence, verified: false, issue: "file evidence does not exist" };
    }
  };
}

function validationStatus(
  claim: ValidationClaim,
  evidence: VerifiedEvidenceRef[],
  activity: RunToolActivity,
): ValidationResult["status"] {
  if (claim.status === "not_run") return "not_run";
  const observedToolFailure = evidence.some((item) => {
    if (item.kind !== "tool") return false;
    const direct = activity.calls.get(item.source);
    if (direct) return direct.isError === true;
    return Boolean(item.issue === "observed tool call failed");
  });
  if (claim.status === "failed" || observedToolFailure) return "new_failure";
  if (evidence.length === 0 || evidence.some((item) => !item.verified)) return "unavailable";
  return "passed";
}

function runPrompt(runId: string, request: RunRequest): string {
  return [
    `Delegated Run: ${runId}`,
    `Project: ${request.projectId}`,
    `Task: ${request.taskId}`,
    request.contextPacketId ? `Context Packet: ${request.contextPacketId}` : undefined,
    "",
    "## Delegated assignment",
    request.task,
    request.context ? `\n## Context Packet\n${request.context}` : undefined,
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

export interface RunManagerOptions {
  bindings: ModelBindingRegistry;
  createSession: RunSessionFactory;
  cwd?: string;
  measurement?: RunMeasurement;
  verifyEvidence?: EvidenceVerifier;
  createRunId?: () => string;
  now?: () => Date;
}

export class RunManager {
  readonly #bindings: ModelBindingRegistry;
  readonly #createSession: RunSessionFactory;
  readonly #defaultCwd: string;
  readonly #measurement: RunMeasurement;
  readonly #verifyEvidence: EvidenceVerifier;
  readonly #createRunId: () => string;
  readonly #now: () => Date;
  readonly #active = new Map<string, ActiveRun>();
  readonly #listeners = new Set<(event: RunLifecycleEvent) => void>();

  constructor(options: RunManagerOptions) {
    this.#bindings = options.bindings;
    this.#createSession = options.createSession;
    this.#defaultCwd = options.cwd ?? process.cwd();
    this.#measurement = options.measurement ?? noMeasurement;
    this.#verifyEvidence = options.verifyEvidence ?? createLocalEvidenceVerifier(this.#defaultCwd);
    this.#createRunId = options.createRunId ?? (() => crypto.randomUUID());
    this.#now = options.now ?? (() => new Date());
  }

  subscribe(listener: (event: RunLifecycleEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  activeRunIds(): readonly string[] {
    return [...this.#active.keys()];
  }

  #emit(runId: string, active: ActiveRun, state: RunLifecycleState): void {
    const event: RunLifecycleEvent = {
      runId,
      role: active.role,
      state,
      at: this.#now().toISOString(),
      attempt: active.attempt,
      terminationReason: active.reason,
    };
    // Status observers must not prevent cancellation, retry a prompt, or hide a result.
    for (const listener of this.#listeners) {
      try {
        void Promise.resolve(listener(event)).catch(() => {});
      } catch {
        continue;
      }
    }
  }

  async cancel(runId: string, reason: RunTerminationReason = "user_cancelled"): Promise<boolean> {
    const active = this.#active.get(runId);
    if (!active) return false;
    if (active.reason) return true;
    active.reason = reason;
    this.#emit(runId, active, "cancelling");
    active.controller.abort(reason);
    try {
      await active.session?.abort();
    } catch {
      // The signal is already set. run() owns the session and will dispose it.
    }
    return true;
  }

  async cancelAll(reason: RunTerminationReason): Promise<void> {
    await Promise.all(this.activeRunIds().map((runId) => this.cancel(runId, reason)));
  }

  async run(request: RunRequest): Promise<ManagedRunResult> {
    if (!request.task.trim()) throw new Error("Delegated Run task is required");
    const runId = request.runId ?? this.#createRunId();
    const contract = getRoleContract(request.role);
    const controller = new AbortController();
    const active: ActiveRun = { role: request.role, controller, attempt: 0 };
    if (this.#active.has(runId)) throw new Error(`Run already active: ${runId}`);

    const timeoutMs = request.timeoutMs ?? contract.defaultTimeoutMs;
    const timer = setTimeout(() => { void this.cancel(runId, "timed_out"); }, timeoutMs);
    timer.unref?.();
    const externalAbort = () => {
      void this.cancel(runId, request.cancellationReason);
    };

    let usage: UsageSummary = { ...EMPTY_USAGE };
    const effectiveCwd = request.cwd ?? this.#defaultCwd;
    const shouldSnapshotLocally = !request.cwd;
    const maxAttempts = request.maxAttempts ?? (request.role === "research" ? 2 : 1);

    this.#active.set(runId, active);
    try {
      this.#emit(runId, active, "starting");
      if (request.signal?.aborted) externalAbort();
      else request.signal?.addEventListener("abort", externalAbort, { once: true });
      const measurementSnapshot = shouldSnapshotLocally && !controller.signal.aborted
        ? await this.#measurement.begin(runId, request)
        : undefined;
      let lastError: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        active.attempt = attempt;
        if (controller.signal.aborted) break;
        let submitted: RunSubmission | undefined;
        let promptFinished = false;
        const { tool } = createRunSubmissionTool((value) => {
          submitted = value;
        });
        try {
          const binding = this.#bindings.require(request.role);
          const session = await this.#createSession({
            runId,
            request,
            binding,
            contract,
            submissionTool: tool,
            signal: controller.signal,
          });
          active.session = session;
          if (controller.signal.aborted) break;
          this.#emit(runId, active, "running");
          if (controller.signal.aborted) break;
          await session.prompt(runPrompt(runId, request));
          promptFinished = true;
          usage = addUsage(usage, session.usage());
          const activity = session.activity();
          const reportedFailure = session.failure?.();
          active.session = undefined;
          await session.dispose();

          if (active.reason || controller.signal.aborted) break;
          if (reportedFailure && !submitted) {
            lastError = reportedFailure;
            if (activity.calls.size === 0 && attempt < maxAttempts) continue;
            break;
          }
          if (!submitted) {
            const changedFiles = shouldSnapshotLocally
              ? await this.#measurement.changedFiles(measurementSnapshot, runId, request)
              : [];
            return {
              runId,
              status: "incomplete",
              summary: "The role stopped without submitting a valid Run Result.",
              evidence: [],
              validation: [],
              changedFiles,
              usage,
            };
          }
          return await this.#buildResult(
            runId,
            request,
            effectiveCwd,
            submitted,
            activity,
            usage,
            shouldSnapshotLocally ? measurementSnapshot : undefined,
            shouldSnapshotLocally,
          );
        } catch (error) {
          lastError = error;
          // A failed teardown, measurement or verification must never replay a completed prompt.
          if (promptFinished) break;
          if (active.session) {
            usage = addUsage(usage, active.session.usage());
            const hasActivity = active.session.activity().calls.size > 0;
            const failedSession = active.session;
            active.session = undefined;
            await disposeFailedSession(failedSession);
            if (hasActivity || attempt >= maxAttempts) break;
          } else if (attempt >= maxAttempts) {
            break;
          }
          if (controller.signal.aborted) break;
        }
      }

      if (active.reason || controller.signal.aborted) {
        return {
          runId,
          status: "terminated",
          reason: active.reason ?? "user_cancelled",
          summary: `Run terminated: ${active.reason ?? "user_cancelled"}.`,
          usage,
        };
      }
      const reason = lastError instanceof ModelBindingError ? "model_unavailable" : "infrastructure_error";
      return {
        runId,
        status: "terminated",
        reason,
        summary: lastError instanceof Error ? lastError.message : String(lastError ?? "Run infrastructure failed"),
        usage,
      };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", externalAbort);
      if (active.session) await disposeFailedSession(active.session);
      this.#active.delete(runId);
      this.#emit(runId, active, "settled");
    }
  }

  async #verifyAll(items: readonly EvidenceRef[], cwd: string, activity: RunToolActivity): Promise<VerifiedEvidenceRef[]> {
    return Promise.all(items.map((item) => this.#verifyEvidence(item, { cwd, activity })));
  }

  async #buildResult(
    runId: string,
    request: RunRequest,
    effectiveCwd: string,
    submission: RunSubmission,
    activity: RunToolActivity,
    usage: UsageSummary,
    measurementSnapshot: unknown,
    shouldSnapshotLocally: boolean,
  ): Promise<RunResult> {
    const evidence = await this.#verifyAll(submission.evidence, effectiveCwd, activity);
    const validation: ValidationResult[] = [];
    for (const claim of submission.validation) {
      const verified = await this.#verifyAll(claim.evidence, effectiveCwd, activity);
      validation.push({ check: claim.check, status: validationStatus(claim, verified, activity), evidence: verified });
    }
    const changedFiles = shouldSnapshotLocally
      ? await this.#measurement.changedFiles(measurementSnapshot, runId, request)
      : [];
    return {
      runId,
      status: submission.status,
      summary: submission.summary,
      workingNotes: submission.workingNotes ?? [],
      evidence,
      validation,
      changedFiles,
      usage,
    };
  }
}
