import type { EvaluationVariant } from "./config.js";

export interface EvaluationFeatures {
  delegation: boolean;
  gssc: boolean;
  memory: boolean;
  shadow: boolean;
}

const FEATURES: Record<Exclude<EvaluationVariant, "pi-baseline">, EvaluationFeatures> = {
  delegation: { delegation: true, gssc: false, memory: false, shadow: false },
  gssc: { delegation: true, gssc: true, memory: false, shadow: false },
  memory: { delegation: true, gssc: true, memory: true, shadow: false },
  shadow: { delegation: true, gssc: true, memory: false, shadow: true },
  full: { delegation: true, gssc: true, memory: true, shadow: true },
};

export function featuresForVariant(variant: Exclude<EvaluationVariant, "pi-baseline">): EvaluationFeatures {
  return { ...FEATURES[variant] };
}

export function parseProductEvaluationVariant(value: string | undefined): Exclude<EvaluationVariant, "pi-baseline"> | undefined {
  if (!value || value === "pi-baseline") return undefined;
  if (value in FEATURES) return value as Exclude<EvaluationVariant, "pi-baseline">;
  throw new Error(`Unknown product evaluation variant: ${value}`);
}
