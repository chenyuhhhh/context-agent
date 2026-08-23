import type { ThinkingLevel } from "../agent-runtime/model-bindings.js";

export interface ShadowRuntimeProfile {
  name: "product" | "benchmark";
  heartbeatProbability: number;
  evidenceActivationProbability: number;
  maxParallelShadows: number;
  shadowTimeoutMs: number;
  headlessDrainTimeoutMs: number;
  thinkingLevel: ThinkingLevel;
  /** Benchmark Shadow definitions explicitly require bounded inspection. */
  maxInspectionCalls?: number;
}

/** Mirrors pi-shadow-mind's normal product defaults. */
export const PRODUCT_SHADOW_PROFILE: ShadowRuntimeProfile = Object.freeze({
  name: "product",
  heartbeatProbability: 1 / 3,
  evidenceActivationProbability: 0.3,
  maxParallelShadows: 2,
  shadowTimeoutMs: 300_000,
  headlessDrainTimeoutMs: 120_000,
  thinkingLevel: "low",
});

/** Mirrors pi-shadow-mind/benchmark/shadow-minds: short, off-thinking Shadows and a longer bounded drain. */
export const BENCHMARK_SHADOW_PROFILE: ShadowRuntimeProfile = Object.freeze({
  name: "benchmark",
  heartbeatProbability: 1 / 3,
  evidenceActivationProbability: 0.3,
  maxParallelShadows: 2,
  shadowTimeoutMs: 45_000,
  headlessDrainTimeoutMs: 240_000,
  thinkingLevel: "off",
  maxInspectionCalls: 2,
});
