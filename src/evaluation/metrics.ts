import type { EvaluationVariant } from "./config.js";

export type TrialOutcome = "success" | "capability_failure" | "infrastructure_failure";

export interface EvaluationUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
  modelCalls: number;
  toolCalls: number;
}

export interface TrialResult {
  taskId: string;
  seed: number;
  variant: EvaluationVariant;
  outcome: TrialOutcome;
  verifierPassed?: boolean;
  durationMs: number;
  usage: EvaluationUsage;
  context?: { selectedRelevant: number; selectedTotal: number; relevantTotal: number; staleSelected: number };
  memory?: { relevantRecalled: number; recalledTotal: number; relevantTotal: number; crossProjectRecalled: number };
  shadow?: { activations: number; reports: number; actedOn: number; falsePositives: number; timeouts: number };
  completionReopens?: number;
  infrastructureReason?: string;
}

export interface RateMetric { numerator: number; denominator: number; rate?: number }
export interface VariantSummary {
  variant: EvaluationVariant;
  trials: number;
  infrastructureFailures: number;
  success: RateMetric;
  usage: EvaluationUsage;
  meanDurationMs?: number;
  contextRecall?: number;
  contextPrecision?: number;
  staleExclusionRate?: number;
  memoryRecallAtK?: number;
  memoryFalseRecallRate?: number;
  crossProjectPollutionRate?: number;
  shadowActedOnRate?: number;
  completionReopens: number;
}

export interface PairedComparison {
  baseline: EvaluationVariant;
  candidate: EvaluationVariant;
  pairs: number;
  successRateDifference: number;
  bootstrap95: [number, number];
  baselineOnlySuccesses: string[];
  candidateOnlySuccesses: string[];
  meanCostDifference: number;
  meanTokenDifference: number;
  meanDurationDifferenceMs: number;
}

const emptyUsage = (): EvaluationUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 0, toolCalls: 0 });
function addUsage(target: EvaluationUsage, value: EvaluationUsage): void { for (const key of Object.keys(target) as (keyof EvaluationUsage)[]) target[key] += value[key]; }
function ratio(numerator: number, denominator: number): number | undefined { return denominator === 0 ? undefined : numerator / denominator; }

export function summarizeVariant(variant: EvaluationVariant, trials: readonly TrialResult[]): VariantSummary {
  const selected = trials.filter((trial) => trial.variant === variant);
  const capability = selected.filter((trial) => trial.outcome !== "infrastructure_failure");
  const usage = emptyUsage();
  for (const trial of selected) addUsage(usage, trial.usage);
  const contexts = capability.flatMap((trial) => trial.context ? [trial.context] : []);
  const memories = capability.flatMap((trial) => trial.memory ? [trial.memory] : []);
  const shadows = capability.flatMap((trial) => trial.shadow ? [trial.shadow] : []);
  const sum = <T>(items: readonly T[], select: (item: T) => number): number => items.reduce((total, item) => total + select(item), 0);
  const contextRelevantSelected = sum(contexts, (item) => item.selectedRelevant);
  const contextSelected = sum(contexts, (item) => item.selectedTotal);
  const contextRelevant = sum(contexts, (item) => item.relevantTotal);
  const memoryRelevantRecalled = sum(memories, (item) => item.relevantRecalled);
  const memoryRecalled = sum(memories, (item) => item.recalledTotal);
  const memoryRelevant = sum(memories, (item) => item.relevantTotal);
  return {
    variant, trials: selected.length,
    infrastructureFailures: selected.length - capability.length,
    success: { numerator: capability.filter((trial) => trial.outcome === "success").length, denominator: capability.length,
      rate: ratio(capability.filter((trial) => trial.outcome === "success").length, capability.length) },
    usage,
    meanDurationMs: ratio(sum(capability, (trial) => trial.durationMs), capability.length),
    contextRecall: ratio(contextRelevantSelected, contextRelevant),
    contextPrecision: ratio(contextRelevantSelected, contextSelected),
    staleExclusionRate: ratio(contexts.filter((item) => item.staleSelected === 0).length, contexts.length),
    memoryRecallAtK: ratio(memoryRelevantRecalled, memoryRelevant),
    memoryFalseRecallRate: ratio(memoryRecalled - memoryRelevantRecalled, memoryRecalled),
    crossProjectPollutionRate: ratio(sum(memories, (item) => item.crossProjectRecalled), memoryRecalled),
    shadowActedOnRate: ratio(sum(shadows, (item) => item.actedOn), sum(shadows, (item) => item.reports)),
    completionReopens: sum(capability, (trial) => trial.completionReopens ?? 0),
  };
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state += 0x6d2b79f5; let value = state; value = Math.imul(value ^ value >>> 15, value | 1); value ^= value + Math.imul(value ^ value >>> 7, value | 61); return ((value ^ value >>> 14) >>> 0) / 4_294_967_296; };
}

function quantile(sorted: readonly number[], value: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(value * sorted.length)));
  return sorted[index]!;
}

export function comparePaired(
  baseline: EvaluationVariant,
  candidate: EvaluationVariant,
  trials: readonly TrialResult[],
  options: { samples?: number; bootstrapSeed?: number } = {},
): PairedComparison {
  const usable = trials.filter((trial) => trial.outcome !== "infrastructure_failure");
  const byKey = new Map(usable.map((trial) => [`${trial.variant}\0${trial.taskId}\0${trial.seed}`, trial]));
  const pairs = usable.filter((trial) => trial.variant === baseline).flatMap((left) => {
    const right = byKey.get(`${candidate}\0${left.taskId}\0${left.seed}`);
    return right ? [{ left, right }] : [];
  });
  if (pairs.length === 0) throw new Error(`No complete ${baseline}/${candidate} trial pairs`);
  const difference = (pair: typeof pairs[number]): number => Number(pair.right.outcome === "success") - Number(pair.left.outcome === "success");
  const mean = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0) / values.length;
  const differences = pairs.map(difference);
  const rng = random(options.bootstrapSeed ?? 0x5eed_2026);
  const bootstrap: number[] = [];
  for (let sample = 0; sample < (options.samples ?? 10_000); sample += 1) {
    const values = Array.from({ length: pairs.length }, () => differences[Math.floor(rng() * pairs.length)]!);
    bootstrap.push(mean(values));
  }
  bootstrap.sort((left, right) => left - right);
  const totalTokens = (trial: TrialResult) => trial.usage.inputTokens + trial.usage.outputTokens + trial.usage.cacheReadTokens + trial.usage.cacheWriteTokens;
  return {
    baseline, candidate, pairs: pairs.length, successRateDifference: mean(differences),
    bootstrap95: [quantile(bootstrap, 0.025), quantile(bootstrap, 0.975)],
    baselineOnlySuccesses: pairs.filter(({ left, right }) => left.outcome === "success" && right.outcome !== "success").map(({ left }) => `${left.taskId}:${left.seed}`),
    candidateOnlySuccesses: pairs.filter(({ left, right }) => left.outcome !== "success" && right.outcome === "success").map(({ left }) => `${left.taskId}:${left.seed}`),
    meanCostDifference: mean(pairs.map(({ left, right }) => right.usage.cost - left.usage.cost)),
    meanTokenDifference: mean(pairs.map(({ left, right }) => totalTokens(right) - totalTokens(left))),
    meanDurationDifferenceMs: mean(pairs.map(({ left, right }) => right.durationMs - left.durationMs)),
  };
}
