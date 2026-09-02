import { ModelBindingRegistry, type ThinkingLevel } from "../agent-runtime/model-bindings.js";
import { BENCHMARK_SHADOW_PROFILE, PRODUCT_SHADOW_PROFILE } from "../shadow/profile.js";

/**
 * Ablation variants.
 *
 * There is deliberately no `memory` variant: long-term memory is cross-session state, so enabling it
 * inside a fixed-task, fixed-seed matrix would make trials order-dependent. Memory is measured by
 * the separate cross-session suite instead.
 */
export const EVALUATION_VARIANTS = ["pi-baseline", "delegation", "context", "shadow", "full"] as const;
export type EvaluationVariant = typeof EVALUATION_VARIANTS[number];

export interface EvaluationModel {
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
}

export interface EvaluationModelConfiguration {
  baseline: EvaluationModel;
  orchestrator: EvaluationModel;
  research: EvaluationModel;
  execution: EvaluationModel;
  evidenceShadow: EvaluationModel;
  completionShadow: EvaluationModel;
  /** Memory flush and consolidation are extraction work, not reasoning, so they use the cheap tier. */
  memory: EvaluationModel;
}

export interface EvaluationTask {
  id: string;
  instruction: string;
  tags?: string[];
}

export interface EvaluationManifestInput {
  runId: string;
  dataset: { name: string; version: string };
  tasks: readonly EvaluationTask[];
  seeds: readonly number[];
  variants: readonly EvaluationVariant[];
  models: EvaluationModelConfiguration;
  productVersion: string;
  piVersion: string;
  image: string;
  command: readonly string[];
  environmentKeys?: readonly string[];
  createdAt?: string;
}

export interface EvaluationManifest extends Omit<EvaluationManifestInput, "tasks" | "seeds" | "variants" | "command" | "environmentKeys" | "createdAt"> {
  schemaVersion: 1;
  createdAt: string;
  tasks: EvaluationTask[];
  seeds: number[];
  variants: EvaluationVariant[];
  command: string[];
  environmentKeys: string[];
  isolated: true;
}

const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function validateModel(name: string, value: EvaluationModel): void {
  if (!value.provider.trim() || !value.modelId.trim()) throw new Error(`${name} provider and modelId are required`);
  if (!THINKING_LEVELS.has(value.thinkingLevel)) throw new Error(`${name} has an invalid thinking level`);
}

export function createEvaluationManifest(input: EvaluationManifestInput): EvaluationManifest {
  if (!input.runId.trim()) throw new Error("Evaluation runId is required");
  if (input.tasks.length === 0) throw new Error("Evaluation requires at least one task");
  if (new Set(input.tasks.map((task) => task.id)).size !== input.tasks.length) throw new Error("Evaluation task IDs must be unique");
  if (input.seeds.length === 0 || input.seeds.some((seed) => !Number.isSafeInteger(seed) || seed < 0 || seed > 0xffff_ffff)) {
    throw new Error("Evaluation seeds must be uint32 integers");
  }
  if (input.variants.length === 0 || input.variants.some((variant) => !EVALUATION_VARIANTS.includes(variant))) {
    throw new Error("Evaluation variants are invalid");
  }
  for (const [name, model] of Object.entries(input.models)) validateModel(name, model);
  if (input.models.baseline.provider !== input.models.orchestrator.provider || input.models.baseline.modelId !== input.models.orchestrator.modelId || input.models.baseline.thinkingLevel !== input.models.orchestrator.thinkingLevel) {
    throw new Error("Baseline and Orchestrator must use the same main model and thinking level");
  }
  if (JSON.stringify(input.models.evidenceShadow) !== JSON.stringify(input.models.completionShadow)) {
    throw new Error("Evidence and Completion Shadow bindings must match until separate Shadow binding keys are supported");
  }
  if (!input.image.includes("@sha256:")) throw new Error("Evaluation image must be pinned by digest");
  return {
    ...input,
    schemaVersion: 1,
    createdAt: input.createdAt ?? new Date().toISOString(),
    tasks: input.tasks.map((task) => ({ ...task, tags: task.tags ? [...task.tags] : undefined })),
    seeds: [...new Set(input.seeds)],
    variants: [...new Set(input.variants)],
    command: [...input.command],
    environmentKeys: [...new Set(input.environmentKeys ?? [])].sort(),
    isolated: true,
  };
}

export function createEvaluationBindings(models: EvaluationModelConfiguration): ModelBindingRegistry {
  return new ModelBindingRegistry([
    { role: "orchestrator", ...models.orchestrator },
    { role: "research", ...models.research },
    { role: "execution", ...models.execution },
    // Evidence and Completion currently share the frozen Shadow cognitive role contract.
    { role: "shadow", ...models.evidenceShadow },
  ]);
}

export const OPENAI_CODEX_EVALUATION_MODELS: EvaluationModelConfiguration = {
  baseline: { provider: "openai-codex", modelId: "gpt-5.6-sol", thinkingLevel: "high" },
  orchestrator: { provider: "openai-codex", modelId: "gpt-5.6-sol", thinkingLevel: "high" },
  research: { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" },
  execution: { provider: "openai-codex", modelId: "gpt-5.6-sol", thinkingLevel: "medium" },
  evidenceShadow: { provider: "openai-codex", modelId: "gpt-5.6-sol", thinkingLevel: BENCHMARK_SHADOW_PROFILE.thinkingLevel },
  completionShadow: { provider: "openai-codex", modelId: "gpt-5.6-sol", thinkingLevel: BENCHMARK_SHADOW_PROFILE.thinkingLevel },
  memory: { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" },
};

/** Normal interactive/product defaults mirror pi-shadow-mind's low-thinking Shadow profile. */
export const OPENAI_CODEX_PRODUCT_MODELS: EvaluationModelConfiguration = {
  ...OPENAI_CODEX_EVALUATION_MODELS,
  evidenceShadow: { ...OPENAI_CODEX_EVALUATION_MODELS.evidenceShadow, thinkingLevel: PRODUCT_SHADOW_PROFILE.thinkingLevel },
  completionShadow: { ...OPENAI_CODEX_EVALUATION_MODELS.completionShadow, thinkingLevel: PRODUCT_SHADOW_PROFILE.thinkingLevel },
};
