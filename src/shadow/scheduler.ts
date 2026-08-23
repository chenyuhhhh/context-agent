import { createHash, randomUUID } from "node:crypto";
import type { ShadowReport } from "./reporting.js";
import type { ShadowRunRequest, ShadowRunner } from "./runner.js";

export interface EvidenceHeartbeatRequest extends Omit<ShadowRunRequest, "kind" | "activation"> {
  checkpointId: string;
  hadToolActivity: boolean;
}

export type ShadowScheduleReason = "selected" | "probability_miss" | "no_tool_activity" | "disabled" | "duplicate";

export interface ShadowScheduleResult {
  activated: boolean;
  reason: ShadowScheduleReason;
  /** Activation roll retained for compatibility. */
  sample?: number;
  heartbeatSample?: number;
  activationSample?: number;
  probability: number;
  report?: ShadowReport;
}

export interface ShadowSchedulerOptions {
  runner: Pick<ShadowRunner, "run">;
  seed?: string | number;
  heartbeatProbability?: number;
  evidenceActivationProbability?: number;
  evidenceEnabled?: boolean;
}

/** Optional review templates shipped disabled in the first release. */
export const OPTIONAL_SHADOW_TEMPLATES = Object.freeze([
  "security-review",
  "performance-review",
  "documentation-review",
] as const);

function deterministicSample(seed: string, key: string): number {
  const digest = createHash("sha256").update(seed).update("\0").update(key).digest();
  return digest.readUIntBE(0, 6) / 0x1_0000_0000_0000;
}

/** Hybrid policy: seeded probabilistic evidence heartbeats plus mandatory completion review. */
export class ShadowScheduler {
  readonly #runner: ShadowSchedulerOptions["runner"];
  readonly #seed: string;
  readonly #heartbeatProbability: number;
  readonly #activationProbability: number;
  readonly #enabled: boolean;
  readonly #heartbeats = new Map<string, Promise<ShadowScheduleResult>>();

  constructor(options: ShadowSchedulerOptions) {
    const heartbeatProbability = options.heartbeatProbability ?? 1 / 3;
    const activationProbability = options.evidenceActivationProbability ?? 0.3;
    if (![heartbeatProbability, activationProbability].every((value) => Number.isFinite(value) && value >= 0 && value <= 1)) {
      throw new Error("Shadow heartbeat and activation probabilities must be between 0 and 1");
    }
    this.#runner = options.runner;
    this.#seed = String(options.seed ?? randomUUID());
    this.#heartbeatProbability = heartbeatProbability;
    this.#activationProbability = activationProbability;
    this.#enabled = options.evidenceEnabled ?? true;
  }

  evidenceHeartbeat(request: EvidenceHeartbeatRequest): Promise<ShadowScheduleResult> {
    if (!request.checkpointId.trim()) throw new Error("Shadow heartbeat checkpoint ID is required");
    const key = `${request.projectId}\0${request.taskId}\0${request.checkpointId}`;
    const existing = this.#heartbeats.get(key);
    if (existing) {
      return existing.then((value) => ({ ...value, reason: "duplicate", report: value.report }));
    }
    const scheduled = this.#scheduleEvidence(request, key);
    this.#heartbeats.set(key, scheduled);
    return scheduled;
  }

  async #scheduleEvidence(request: EvidenceHeartbeatRequest, key: string): Promise<ShadowScheduleResult> {
    const probability = this.#heartbeatProbability * this.#activationProbability;
    if (!this.#enabled) return { activated: false, reason: "disabled", probability };
    if (!request.hadToolActivity) return { activated: false, reason: "no_tool_activity", probability };
    const heartbeatSample = deterministicSample(this.#seed, `${key}\0heartbeat`);
    if (heartbeatSample >= this.#heartbeatProbability) {
      return { activated: false, reason: "probability_miss", probability, heartbeatSample };
    }
    const activationSample = deterministicSample(this.#seed, `${key}\0activation`);
    if (activationSample >= this.#activationProbability) {
      return { activated: false, reason: "probability_miss", probability, heartbeatSample, activationSample, sample: activationSample };
    }
    const { checkpointId: _checkpointId, hadToolActivity: _hadToolActivity, ...run } = request;
    const report = await this.#runner.run({ ...run, kind: "evidence-verification", activation: "heartbeat" });
    return { activated: true, reason: "selected", probability, heartbeatSample, activationSample, sample: activationSample, report };
  }

  completionReview(request: Omit<ShadowRunRequest, "kind" | "activation">): Promise<ShadowReport> {
    return this.#runner.run({ ...request, kind: "completion-review", activation: "completion-advisory" });
  }
}
