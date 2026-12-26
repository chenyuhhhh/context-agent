import type { EvaluationManifest, EvaluationTask, EvaluationVariant } from "./config.js";

export interface EvaluationCommand {
  executable: string;
  args: string[];
  env: Record<string, string>;
}

const FEATURES: Record<EvaluationVariant, readonly string[]> = {
  "pi-baseline": [],
  "single-agent": ["contextPacket"],
  delegation: ["delegation"],
  full: ["delegation", "contextPacket"],
};

export interface EvaluationCommandOptions {
  piExecutable?: string;
  productExecutable?: string;
  piAgentDirectory: string;
}

/** Deterministic adapter from an experiment cell to a headless CLI command. Credentials are referenced, never embedded. */
export function createEvaluationCommand(
  manifest: EvaluationManifest,
  variant: EvaluationVariant,
  task: EvaluationTask,
  seed: number,
  options: EvaluationCommandOptions,
): EvaluationCommand {
  if (
    !manifest.variants.includes(variant) ||
    !manifest.seeds.includes(seed) ||
    !manifest.tasks.some((item) => item.id === task.id)
  ) {
    throw new Error("Evaluation cell is outside the manifest matrix");
  }
  const commonEnv = {
    CONTEXT_AGENT_EVAL_RUN_ID: manifest.runId,
    CONTEXT_AGENT_EVAL_TASK_ID: task.id,
    CONTEXT_AGENT_EVAL_VARIANT: variant,
    CONTEXT_AGENT_EVAL_SEED: String(seed),
    CONTEXT_AGENT_EVAL_FEATURES: FEATURES[variant].join(","),
  };
  if (variant === "pi-baseline") {
    const model = manifest.models.baseline;
    return {
      executable: options.piExecutable ?? "pi",
      args: [
        "--print",
        "--no-session",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--provider",
        model.provider,
        "--model",
        model.modelId,
        "--thinking",
        model.thinkingLevel,
        task.instruction,
      ],
      env: { ...commonEnv, PI_CODING_AGENT_DIR: options.piAgentDirectory },
    };
  }
  const model = manifest.models.orchestrator;
  return {
    executable: options.productExecutable ?? "context-agent",
    args: [
      "--print",
      task.instruction,
      "--no-session",
      "--sandbox",
      "--debug",
      // Pin compactionLedger off so previously recorded Terminal-Bench ablation numbers
      // (single-agent, delegation, full) stay reproducible under their original feature sets.
      "--no-compaction-ledger",
      "--eval-variant",
      variant,
      "--eval-seed",
      String(seed),
      "--provider",
      model.provider,
      "--model",
      model.modelId,
      "--thinking",
      model.thinkingLevel,
    ],
    env: commonEnv,
  };
}

export function evaluationMatrix(
  manifest: EvaluationManifest,
): Array<{ variant: EvaluationVariant; task: EvaluationTask; seed: number }> {
  return manifest.variants.flatMap((variant) =>
    manifest.tasks.flatMap((task) => manifest.seeds.map((seed) => ({ variant, task, seed }))),
  );
}
