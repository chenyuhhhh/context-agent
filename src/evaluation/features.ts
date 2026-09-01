import type { EvaluationVariant } from "./config.js";

export interface EvaluationFeatures {
  delegation: boolean;
  gssc: boolean;
  memory: boolean;
  shadow: boolean;
}

/** The product runs every governed feature; see PRODUCT_FEATURES. */
const FEATURES: Record<Exclude<EvaluationVariant, "pi-baseline">, EvaluationFeatures> = {
  delegation: { delegation: true, gssc: false, memory: false, shadow: false },
  gssc: { delegation: true, gssc: true, memory: false, shadow: false },
  shadow: { delegation: true, gssc: true, memory: false, shadow: true },
  full: { delegation: true, gssc: true, memory: false, shadow: true },
};

/**
 * Feature set for ordinary product runs.
 *
 * This is deliberately separate from the evaluation variants. Long-term memory is cross-session
 * state by construction: a flush writes notes a later trial would read, which would make trials
 * order-dependent and their usage non-comparable, so every evaluation variant disables it. The
 * product has no such constraint and runs memory like any other governed feature — reusing the
 * `full` variant here would silently ship the benchmark's restriction to users.
 */
export const PRODUCT_FEATURES: EvaluationFeatures = Object.freeze({
  delegation: true,
  gssc: true,
  memory: true,
  shadow: true,
});

export function productFeatures(): EvaluationFeatures {
  return { ...PRODUCT_FEATURES };
}

export function featuresForVariant(variant: Exclude<EvaluationVariant, "pi-baseline">): EvaluationFeatures {
  return { ...FEATURES[variant] };
}

export function parseProductEvaluationVariant(value: string | undefined): Exclude<EvaluationVariant, "pi-baseline"> | undefined {
  if (!value || value === "pi-baseline") return undefined;
  if (value in FEATURES) return value as Exclude<EvaluationVariant, "pi-baseline">;
  throw new Error(`Unknown product evaluation variant: ${value}`);
}
