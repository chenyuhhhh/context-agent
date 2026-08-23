import { stat } from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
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
  role: DelegatedRole;
  task: string;
  projectId: string;
  taskId: string;
  stepId?: string;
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
  /** Provider/model failure reported through Pi's message stream instead of a thrown prompt error. */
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

export function createLocalEvidenceVerifier(cwd: string, options: { allowOutsideProject?: boolean } = {}): EvidenceVerifier {
  const root = path.resolve(cwd);
  const sensitive = /(^|[\\/])(\.ssh|\.aws|\.gnupg|credentials?|auth\.json)([\\/]|$)/i;
  return async (evidence, context) => {
    if (evidence.kind === "tool" || evidence.kind === "run") {
      const direct = context.activity.calls.get(evidence.source);
      const matched = direct ?? [...context.activity.calls.values()].find((call) => {
        if (!call.args || typeof call.args !== "object") return false;
        const args = call.args as Record<string, unknown>;
        return [args.command, args.path, args.pattern].some((value) => value === evidence.source
          || (typeof value === "string" && evidence.source.length >= 8 && value.includes(evidence.source)));
      });
      const verified = Boolean(matched) && matched?.isError !== true;
      return { ...evidence, verified, issue: verified ? undefined
        : matched?.isError ? "observed tool call failed" : `${evidence.kind} evidence was not observed in this run` };
    }
    if (evidence.kind !== "file") {
      return { ...evidence, verified: false, issue: `${evidence.kind} evidence needs an external verifier` };
    }
    const sourcePath = evidence.source.replace(/(?::\d+(?:-\d+)?)$/, "");
    const target = path.resolve(root, sourcePath);
    if (sensitive.test(target)) return { ...evidence, verified: false, issue: "sensitive file evidence is excluded" };
    if (target !== root && !target.startsWith(`${root}${path.sep}`) && !options.allowOutsideProject) {
      return { ...evidence, verified: false, issue: "file evidence is outside the project" };
    }
    try {
      await stat(target);
      return { ...evidence, verified: true };
    } catch {
      return { ...evidence, verified: false, issue: "file evidence does not exist" };
    }
  };
}

function validationStatus(claim: ValidationClaim, evidence: VerifiedEvidenceRef[], activity: RunToolActivity): ValidationResult["status"] {
  if (claim.status === "not_run") return "not_run";
  const observedToolFailure = evidence.some(
    (item) => item.kind === "tool" && activity.calls.get(item.source)?.isError === true,
  );
  if (claim.status === "failed" || observedToolFailure) return "new_failure";
  if (evidence.length === 0 || evidence.some((item) => !item.verified)) return "unavailable";
  return "passed";
}

function runPrompt(runId: string, request: RunRequest): string {
  return [
    `Delegated Run: ${runId}`,
    `Project: ${request.projectId}`,
    `Task: ${request.taskId}`,
    request.stepId ? `Step: ${request.stepId}` : undefined,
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
  readonly #measurement: RunMeasurement;
  readonly #verifyEvidence: EvidenceVerifier;
  readonly #createRunId: () => string;
  readonly #now: () => Date;
  readonly #active = new Map<string, ActiveRun>();
  readonly #listeners = new Set<(event: RunLifecycleEvent) => void>();

  constructor(options: RunManagerOptions) {
    this.#bindings = options.bindings;
    this.#createSession = options.createSession;
    this.#measurement = options.measurement ?? noMeasurement;
    const cwd = options.cwd ?? process.cwd();
    this.#verifyEvidence = options.verifyEvidence ?? createLocalEvidenceVerifier(cwd);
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
    for (const listener of this.#listeners) listener(event);
  }

  async cancel(runId: string, reason: RunTerminationReason = "user_cancelled"): Promise<boolean> {
    const active = this.#active.get(runId);
    if (!active) return false;
    active.reason = reason;
    this.#emit(runId, active, "cancelling");
    active.controller.abort(reason);
    await active.session?.abort().catch(() => {});
    return true;
  }

  async cancelAll(reason: RunTerminationReason): Promise<void> {
    await Promise.all(this.activeRunIds().map((runId) => this.cancel(runId, reason)));
  }

  async run(request: RunRequest): Promise<ManagedRunResult> {
    if (!request.task.trim()) throw new Error("Delegated Run task is required");
    const runId = this.#createRunId();
    const contract = getRoleContract(request.role);
    const controller = new AbortController();
    const active: ActiveRun = { role: request.role, controller, attempt: 0 };
    this.#active.set(runId, active);
    this.#emit(runId, active, "starting");

    const timeoutMs = request.timeoutMs ?? contract.defaultTimeoutMs;
    const timer = setTimeout(() => {
      active.reason = "timed_out";
      controller.abort("timed_out");
      void active.session?.abort().catch(() => {});
    }, timeoutMs);
    timer.unref?.();
    const externalAbort = () => {
      active.reason = request.cancellationReason ?? "user_cancelled";
      controller.abort(active.reason);
      void active.session?.abort().catch(() => {});
    };
    if (request.signal?.aborted) externalAbort();
    else request.signal?.addEventListener("abort", externalAbort, { once: true });

    let usage: UsageSummary = { ...EMPTY_USAGE };
    const measurementSnapshot = await this.#measurement.begin(runId, request);
    const maxAttempts = request.maxAttempts ?? (request.role === "research" ? 2 : 1);

    try {
      let lastError: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        active.attempt = attempt;
        if (controller.signal.aborted) break;
        let submitted: RunSubmission | undefined;
        const { tool, collector } = createRunSubmissionTool((value) => {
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
          this.#emit(runId, active, "running");
          await session.prompt(runPrompt(runId, request));
          usage = addUsage(usage, session.usage());
          const activity = session.activity();
          const reportedFailure = session.failure?.();
          await session.dispose();
          active.session = undefined;

          if (active.reason || controller.signal.aborted) break;
          if (reportedFailure && !submitted) {
            lastError = reportedFailure;
            if (activity.calls.size === 0 && attempt < maxAttempts) continue;
            break;
          }
          if (!submitted) {
            const changedFiles = await this.#measurement.changedFiles(measurementSnapshot, runId, request);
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
          return await this.#buildResult(runId, request, submitted, activity, usage, measurementSnapshot);
        } catch (error) {
          lastError = error;
          if (active.session) {
            usage = addUsage(usage, active.session.usage());
            const hasActivity = active.session.activity().calls.size > 0;
            await Promise.resolve(active.session.dispose()).catch(() => {});
            active.session = undefined;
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
      if (active.session) await Promise.resolve(active.session.dispose()).catch(() => {});
      this.#emit(runId, active, "settled");
      this.#active.delete(runId);
    }
  }

  async #verifyAll(items: readonly EvidenceRef[], activity: RunToolActivity): Promise<VerifiedEvidenceRef[]> {
    return Promise.all(items.map((item) => this.#verifyEvidence(item, { cwd: process.cwd(), activity })));
  }

  async #buildResult(
    runId: string,
    request: RunRequest,
    submission: RunSubmission,
    activity: RunToolActivity,
    usage: UsageSummary,
    measurementSnapshot: unknown,
  ): Promise<RunResult> {
    const evidence = await this.#verifyAll(submission.evidence, activity);
    const validation: ValidationResult[] = [];
    for (const claim of submission.validation) {
      const verified = await this.#verifyAll(claim.evidence, activity);
      validation.push({ check: claim.check, status: validationStatus(claim, verified, activity), evidence: verified });
    }
    const changedFiles = await this.#measurement.changedFiles(measurementSnapshot, runId, request);
    return {
      runId,
      ...submission,
      evidence,
      validation,
      changedFiles,
      usage,
    };
  }
}
