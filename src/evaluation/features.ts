import type { EvaluationVariant } from "./config.js";

export interface EvaluationFeatures {
  delegation: boolean;
  contextPacket: boolean;
  memory: boolean;
}

const FEATURES: Record<Exclude<EvaluationVariant, "pi-baseline">, EvaluationFeatures> = {
  "single-agent": { delegation: false, contextPacket: true, memory: false },
  delegation: { delegation: true, contextPacket: false, memory: false },
  full: { delegation: true, contextPacket: true, memory: false },
};

export const PRODUCT_FEATURES: EvaluationFeatures = Object.freeze({
  delegation: true,
  contextPacket: true,
  memory: true,
});

export function productFeatures(): EvaluationFeatures {
  return { ...PRODUCT_FEATURES };
}

export function featuresForVariant(variant: Exclude<EvaluationVariant, "pi-baseline">): EvaluationFeatures {
  return { ...FEATURES[variant] };
}

export function parseProductEvaluationVariant(
  value: string | undefined,
): Exclude<EvaluationVariant, "pi-baseline"> | undefined {
  if (!value || value === "pi-baseline") return undefined;
  if (value in FEATURES) return value as Exclude<EvaluationVariant, "pi-baseline">;
  throw new Error(`Unknown product evaluation variant: ${value}`);
}
