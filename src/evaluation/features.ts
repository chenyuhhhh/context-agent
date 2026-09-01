import type { EvaluationVariant } from "./config.js";

export interface EvaluationFeatures {
  delegation: boolean;
  gssc: boolean;
  memory: boolean;
  shadow: boolean;
}

/**
 * Long-term memory is disabled in every evaluation variant.
 *
 * Memory is cross-session state by construction: flush writes notes that a later trial would read,
 * so enabling it would make trials order-dependent and their usage non-comparable. Evaluation
 * measures orchestration, context assembly, and Shadow under a fixed task and seed, which requires
 * each trial to start from the same state.
 */
const FEATURES: Record<Exclude<EvaluationVariant, "pi-baseline">, EvaluationFeatures> = {
  delegation: { delegation: true, gssc: false, memory: false, shadow: false },
  gssc: { delegation: true, gssc: true, memory: false, shadow: false },
  memory: { delegation: true, gssc: true, memory: false, shadow: false },
  shadow: { delegation: true, gssc: true, memory: false, shadow: true },
  full: { delegation: true, gssc: true, memory: false, shadow: true },
};

export function featuresForVariant(variant: Exclude<EvaluationVariant, "pi-baseline">): EvaluationFeatures {
  return { ...FEATURES[variant] };
}

export function parseProductEvaluationVariant(value: string | undefined): Exclude<EvaluationVariant, "pi-baseline"> | undefined {
  if (!value || value === "pi-baseline") return undefined;
  if (value in FEATURES) return value as Exclude<EvaluationVariant, "pi-baseline">;
  throw new Error(`Unknown product evaluation variant: ${value}`);
}
