import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { GovernorStats } from "./tpm-governor.js";

/**
 * Runs a two-arm A/B one variant at a time, both arms together, so both see the same provider
 * conditions and every accepted result has its counterpart.
 *
 * Kept free of runtime relative imports so `scripts/paired-ab.mjs` can load it via type stripping.
 */
export interface PairedTrial {
  id: string;
  status: "completed" | "error";
  errorMessage?: string;
  errorKind?: string;
  flushEvents: Array<{ session: number; status: string }>;
  usage: { cost: number };
  compactionUsage: { cost: number };
  memoryUsage: { cost: number };
}

export interface PairedArmResult {
  trial: PairedTrial;
  throttle: GovernorStats;
  /** Forced between-session consolidation, whose cost is not part of the trial's own usage. */
  consolidation?: { status: string; reason?: string; cost?: number };
}

export type ArmVerdict = "ok" | "infra" | "quota-exhausted" | "trial-error";

export interface PairedRunOptions {
  outDir: string;
  arms: readonly [string, string];
  variants: readonly string[];
  runArm: (arm: string, variant: string, attempt: number) => Promise<PairedArmResult>;
  classifyError: (message: string) => "quota" | "transient" | "other";
  isQuotaExhausted: (message: string) => boolean;
  /** No new pair starts once spend plus one projected pair would pass this. */
  costCapUsd: number;
  /** Projected cost of a pair before any has been observed; also charged for interrupted attempts. */
  reservePairUsd: number;
  maxPairAttempts?: number;
  /** Frozen on first start; a resume with different settings is refused. */
  plan?: Record<string, unknown>;
  log?: (message: string) => void;
}

export interface PairedRunSummary {
  accepted: string[];
  failed: string[];
  notRun: string[];
  spentUsd: number;
  stopped?: "cost-cap" | "quota-exhausted" | "infra";
}

interface AttemptVerdict {
  outcome: "accepted" | "infra" | "quota-exhausted" | "trial-error";
  arms: Record<string, { verdict: ArmVerdict; reason?: string }>;
  costUsd: number;
}

export function armCost(result: PairedArmResult): number {
  const { usage, compactionUsage, memoryUsage } = result.trial;
  return usage.cost + compactionUsage.cost + memoryUsage.cost + (result.consolidation?.cost ?? 0);
}

/**
 * Decide from provider health alone, never from scores, whether an arm's result is usable.
 *
 * Session 1's flush and the consolidation are the treatment, so losing either to the provider
 * voids the trial even when it "completed". Session 2's flush runs after everything is measured.
 */
export function assessArm(
  result: PairedArmResult,
  rules: Pick<PairedRunOptions, "classifyError" | "isQuotaExhausted">,
): { verdict: ArmVerdict; reason?: string } {
  const judge = (text: string): ArmVerdict | undefined => {
    if (rules.isQuotaExhausted(text)) return "quota-exhausted";
    return rules.classifyError(text) === "other" ? undefined : "infra";
  };
  const { trial, consolidation, throttle } = result;
  if (trial.status === "error") {
    const reason = trial.errorMessage ?? "unknown error";
    return { verdict: judge(reason) ?? "trial-error", reason };
  }
  const memoryFailures = trial.flushEvents
    .filter((event) => event.session === 1 && /^(?:failed|cancelled)/i.test(event.status))
    .map((event) => `session-1 flush ${event.status}`);
  if (consolidation && /^(?:failed|cancelled)$/.test(consolidation.status)) {
    memoryFailures.push(`consolidation ${consolidation.status}: ${consolidation.reason ?? ""}`);
  }
  for (const reason of memoryFailures) {
    // A flush that hit its own deadline is a real outcome unless throttling ate into that deadline.
    if (/timed out|cancelled/i.test(reason)) {
      if (throttle.memory.waitMs > 0) return { verdict: "infra", reason: `${reason} (while throttled)` };
      continue;
    }
    const verdict = judge(reason);
    if (verdict) return { verdict, reason };
  }
  return { verdict: "ok" };
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await writeFile(`${file}.tmp`, JSON.stringify(value));
  await rename(`${file}.tmp`, file);
}

async function readJson<T>(file: string): Promise<T | undefined> {
  return existsSync(file) ? (JSON.parse(await readFile(file, "utf8")) as T) : undefined;
}

export async function runPairedExperiment(options: PairedRunOptions): Promise<PairedRunSummary> {
  const log = options.log ?? (() => {});
  const maxAttempts = options.maxPairAttempts ?? 2;
  const pairsDir = path.join(options.outDir, "pairs");
  await mkdir(pairsDir, { recursive: true });

  const plan = JSON.stringify({
    arms: options.arms,
    variants: options.variants,
    costCapUsd: options.costCapUsd,
    maxPairAttempts: maxAttempts,
    ...options.plan,
  });
  const planFile = path.join(options.outDir, "plan.json");
  const frozen = await readJson<unknown>(planFile);
  if (frozen === undefined) await writeJson(planFile, JSON.parse(plan));
  else if (JSON.stringify(frozen) !== plan) throw new Error(`settings differ from the frozen plan in ${planFile}`);

  const summary: PairedRunSummary = { accepted: [], failed: [], notRun: [], spentUsd: 0 };
  let projectedPair = options.reservePairUsd;
  const history = new Map<string, { next: number; infra: number; outcome?: AttemptVerdict["outcome"] }>();

  // All spend counts against the cap, including discarded and interrupted attempts.
  for (const variant of options.variants) {
    const entry: { next: number; infra: number; outcome?: AttemptVerdict["outcome"] } = { next: 1, infra: 0 };
    history.set(variant, entry);
    const dir = path.join(pairsDir, variant);
    if (!existsSync(dir)) continue;
    for (const name of await readdir(dir)) {
      const attempt = Number(/^attempt-(\d+)$/.exec(name)?.[1]);
      if (!attempt) continue;
      entry.next = Math.max(entry.next, attempt + 1);
      const verdict = await readJson<AttemptVerdict>(path.join(dir, name, "verdict.json"));
      summary.spentUsd += verdict?.costUsd ?? options.reservePairUsd;
      if (!verdict) continue;
      projectedPair = Math.max(projectedPair, verdict.costUsd);
      if (verdict.outcome === "infra") entry.infra += 1;
      if (verdict.outcome === "accepted" || verdict.outcome === "trial-error") entry.outcome = verdict.outcome;
    }
  }

  for (const variant of options.variants) {
    const entry = history.get(variant)!;
    while (!entry.outcome && !summary.stopped) {
      if (entry.infra >= maxAttempts) {
        summary.stopped = "infra";
        log(`${variant}: ${entry.infra} attempts lost to the provider; stopping`);
        break;
      }
      if (summary.spentUsd + projectedPair > options.costCapUsd) {
        summary.stopped = "cost-cap";
        log(`spent $${summary.spentUsd.toFixed(3)}; another pair could pass the $${options.costCapUsd} cap`);
        break;
      }
      const attempt = entry.next++;
      const dir = path.join(pairsDir, variant, `attempt-${attempt}`);
      await mkdir(dir, { recursive: true });
      log(`${variant}: attempt ${attempt} started`);
      const settled = await Promise.allSettled(options.arms.map((arm) => options.runArm(arm, variant, attempt)));
      const crash = settled.find((item) => item.status === "rejected");
      if (crash) throw crash.reason;
      const results = settled.map((item) => (item as PromiseFulfilledResult<PairedArmResult>).value);

      const arms: AttemptVerdict["arms"] = {};
      for (const [index, arm] of options.arms.entries()) {
        arms[arm] = assessArm(results[index]!, options);
        await writeJson(path.join(dir, `${arm}.json`), results[index]);
      }
      const verdicts = Object.values(arms).map((item) => item.verdict);
      const outcome =
        (["quota-exhausted", "infra", "trial-error"] as const).find((kind) => verdicts.includes(kind)) ?? "accepted";
      const costUsd = results.reduce((sum, result) => sum + armCost(result), 0);
      if (outcome === "accepted") {
        for (const [index, arm] of options.arms.entries()) {
          const trialsDir = path.join(options.outDir, "runs", arm, "trials");
          await mkdir(trialsDir, { recursive: true });
          await writeJson(path.join(trialsDir, `${variant}.json`), results[index]!.trial);
        }
      }
      // Written last: an attempt without a verdict is treated as interrupted.
      await writeJson(path.join(dir, "verdict.json"), { outcome, arms, costUsd } satisfies AttemptVerdict);
      summary.spentUsd += costUsd;
      projectedPair = Math.max(projectedPair, costUsd);
      const reasons = Object.entries(arms).filter(([, item]) => item.reason);
      log(
        `${variant}: ${outcome}, pair $${costUsd.toFixed(3)}, total $${summary.spentUsd.toFixed(3)}` +
          reasons.map(([arm, item]) => `; ${arm}: ${item.reason!.slice(0, 160)}`).join(""),
      );
      if (outcome === "quota-exhausted") summary.stopped = "quota-exhausted";
      else if (outcome === "infra") entry.infra += 1;
      else entry.outcome = outcome;
    }
    if (entry.outcome === "accepted") summary.accepted.push(variant);
    else if (entry.outcome === "trial-error") summary.failed.push(variant);
    else summary.notRun.push(variant);
  }
  return summary;
}
