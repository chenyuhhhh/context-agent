import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { EvaluationManifest, EvaluationVariant } from "./config.js";
import { comparePaired, summarizeVariant, type PairedComparison, type TrialResult, type VariantSummary } from "./metrics.js";

export interface EvaluationSummary {
  generatedAt: string;
  runId: string;
  variants: VariantSummary[];
  comparisons: PairedComparison[];
}

export class EvaluationArtifactStore {
  readonly directory: string;
  readonly #manifest: EvaluationManifest;
  readonly #trials: TrialResult[] = [];

  constructor(root: string, manifest: EvaluationManifest) {
    this.directory = path.join(root, manifest.runId);
    this.#manifest = structuredClone(manifest);
  }

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFile(path.join(this.directory, "manifest.json"), `${JSON.stringify(this.#manifest, null, 2)}\n`, { mode: 0o600 });
  }

  async appendTrial(trial: TrialResult): Promise<void> {
    if (!this.#manifest.tasks.some((task) => task.id === trial.taskId)) throw new Error(`Trial references unknown task ${trial.taskId}`);
    if (!this.#manifest.seeds.includes(trial.seed) || !this.#manifest.variants.includes(trial.variant)) throw new Error("Trial is outside the manifest matrix");
    const key = `${trial.variant}\0${trial.taskId}\0${trial.seed}`;
    if (this.#trials.some((item) => `${item.variant}\0${item.taskId}\0${item.seed}` === key)) throw new Error("Duplicate trial result");
    this.#trials.push(structuredClone(trial));
    await appendFile(path.join(this.directory, "trials.jsonl"), `${JSON.stringify(trial)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  summarize(baseline: EvaluationVariant = "pi-baseline"): EvaluationSummary {
    const variants = this.#manifest.variants.map((variant) => summarizeVariant(variant, this.#trials));
    const comparisons = this.#manifest.variants.filter((variant) => variant !== baseline).flatMap((candidate) => {
      try { return [comparePaired(baseline, candidate, this.#trials)]; } catch { return []; }
    });
    return { generatedAt: new Date().toISOString(), runId: this.#manifest.runId, variants, comparisons };
  }

  async writeSummary(baseline: EvaluationVariant = "pi-baseline"): Promise<EvaluationSummary> {
    const summary = this.summarize(baseline);
    await writeFile(path.join(this.directory, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
    const percent = (value?: number) => value === undefined ? "n/a" : `${(value * 100).toFixed(1)}%`;
    const lines = ["# Evaluation summary", "", `Run: \`${summary.runId}\``, "", "| Variant | Success | Infrastructure failures | Cost | Tokens |", "|---|---:|---:|---:|---:|"];
    for (const item of summary.variants) {
      const tokens = item.usage.inputTokens + item.usage.outputTokens + item.usage.cacheReadTokens + item.usage.cacheWriteTokens;
      lines.push(`| ${item.variant} | ${percent(item.success.rate)} (${item.success.numerator}/${item.success.denominator}) | ${item.infrastructureFailures} | $${item.usage.cost.toFixed(4)} | ${tokens} |`);
    }
    lines.push("", "## Paired differences", "", "| Candidate | Pairs | Success difference | Bootstrap 95% CI | Cost difference |", "|---|---:|---:|---:|---:|");
    for (const item of summary.comparisons) lines.push(`| ${item.candidate} | ${item.pairs} | ${percent(item.successRateDifference)} | ${percent(item.bootstrap95[0])} – ${percent(item.bootstrap95[1])} | $${item.meanCostDifference.toFixed(4)} |`);
    await writeFile(path.join(this.directory, "summary.md"), `${lines.join("\n")}\n`, { mode: 0o600 });
    return summary;
  }
}
