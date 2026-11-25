#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { buildSteps, instantiateProbe, PROBE_VARIANTS, variantsForSplit } from "../dist/evaluation/compaction-probe.js";
import {
  BASELINE_ARM,
  createPiProbeSessionFactory,
  createSandboxedTestRunner,
  modelContextWindow,
} from "../dist/evaluation/compaction-stress-pi.js";
import {
  buildProductProbeRuntimeOptions,
  createProductStressSessionFactory,
  modelContextWindowForProduct,
  PROD_BASELINE_ARM,
  PROD_LEDGER_ARM,
  productPathsForStateDir,
  resolveProductStressArm,
  validateStressArmForRuntime,
} from "../dist/evaluation/compaction-stress-product.js";
import {
  compactionPlanForBudget,
  computeCodeFingerprint,
  formatArmMemoryThinking,
  isQuotaError,
  isTransientProviderError,
  JUDGE_VERSION,
  loadResumeState,
  parseCompareSpecs,
  preflightProviderBindingWithRetry,
  PROBE_VERSION,
  readGitInfo,
  renderStressMarkdown,
  resolveComparisonSpecs,
  runCompactionStress,
  trialIdFor,
} from "../dist/evaluation/compaction-stress.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");
const args = process.argv.slice(2);

function option(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}

const runtime = option("runtime", "bare");
if (runtime !== "bare" && runtime !== "product") {
  throw new Error(`Invalid --runtime value "${runtime}" (expected bare or product)`);
}

const split = option("split", "dev");
if (!["dev", "test", "holdout2", "holdout3", "all"].includes(split)) {
  throw new Error(`Invalid --split value "${split}" (expected dev, test, holdout2, holdout3, or all)`);
}

const budgets = option("budgets", "unbounded,24000,12000")
  .split(",")
  .map((value) => (value === "unbounded" ? "unbounded" : Number(value)));

const explicitVariants = option("variants", "");
const variants = explicitVariants
  ? explicitVariants.split(",").map((id) => {
      const variant = PROBE_VARIANTS.find((candidate) => candidate.id === id);
      if (!variant) throw new Error(`Unknown probe variant: ${id}`);
      return variant;
    })
  : variantsForSplit(split);

const trialsPerCell = Number(option("trials", "1"));
const keepRecentTokens = Number(option("keep-recent", "4000"));
const concurrency = Number(option("concurrency", "1"));
const transientRetries = Number(option("transient-retries", "0"));
const transientWaitS = Number(option("transient-wait-s", "300"));
if (!Number.isInteger(transientRetries) || transientRetries < 0) {
  throw new Error(`Invalid --transient-retries value "${option("transient-retries", "0")}" (expected non-negative integer)`);
}
if (!Number.isFinite(transientWaitS) || transientWaitS < 0) {
  throw new Error(`Invalid --transient-wait-s value "${option("transient-wait-s", "300")}" (expected non-negative number)`);
}
const transientWaitMs = Math.round(transientWaitS * 1000);
const defaultArm = runtime === "product" ? PROD_BASELINE_ARM : BASELINE_ARM;
const armNames = [
  ...new Set(
    option("arm", defaultArm)
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  ),
];
if (armNames.length === 0) {
  throw new Error("--arm must specify at least one arm name");
}
for (const arm of armNames) {
  validateStressArmForRuntime(runtime, arm);
}
const compareArg = option("compare", "");
const requestedComparisons = compareArg ? parseCompareSpecs(compareArg) : undefined;
if (requestedComparisons) {
  for (const pair of requestedComparisons) {
    if (!armNames.includes(pair.candidateArm)) {
      throw new Error(`--compare arm "${pair.candidateArm}" is not in --arm [${armNames.join(", ")}]`);
    }
    if (!armNames.includes(pair.baselineArm)) {
      throw new Error(`--compare arm "${pair.baselineArm}" is not in --arm [${armNames.join(", ")}]`);
    }
  }
}
const comparisons = resolveComparisonSpecs(armNames, requestedComparisons);
const binding = {
  provider: option("provider", "openai-codex"),
  modelId: option("model", "gpt-6-luna"),
  thinkingLevel: option("thinking", "low"),
};
const fullModelId = `${binding.provider}/${binding.modelId}`;
const defaultModelsStorePath = path.join(homedir(), ".pi", "agent", "models-store.json");
const modelsStoreIdx = args.indexOf("--models-store");
const modelsStorePath =
  modelsStoreIdx >= 0
    ? (() => {
        const value = args[modelsStoreIdx + 1];
        if (!value || value.startsWith("--")) {
          throw new Error("--models-store requires a file path");
        }
        return path.resolve(value);
      })()
    : defaultModelsStorePath;
const refreshModels = args.includes("--refresh-models");
const label = option("label", "");
const resumeDir = option("resume", "");
const allowMismatch = args.includes("--allow-mismatch");
const retryErrored = args.includes("--retry-errored");
const codeFingerprint = computeCodeFingerprint(distDir);
const gitInfo = readGitInfo(root);

const armMemoryThinking =
  runtime === "product"
    ? Object.fromEntries(
        armNames.map((name) => {
          const cfg = resolveProductStressArm(name);
          const runtimeOpts = buildProductProbeRuntimeOptions({
            workspace: root,
            paths: productPathsForStateDir(root),
            plan: { enabled: false },
            arm: cfg,
            options: { modelRuntime: undefined, binding },
          });
          return [
            name,
            formatArmMemoryThinking({
              explicitThinkingLevel: runtimeOpts.memoryModel?.thinkingLevel,
              compactionLedger: runtimeOpts.compactionLedger ?? false,
              memoryMode: runtimeOpts.memoryMode,
              memoryEnabled: runtimeOpts.features?.memory,
            }),
          ];
        }),
      )
    : undefined;

const baseExpectedProvenance = {
  runtime,
  modelId: fullModelId,
  ...(runtime === "product" ? { memoryModelId: fullModelId, armMemoryThinking } : {}),
  thinkingLevel: binding.thinkingLevel,
  keepRecentTokens,
  probeVersion: PROBE_VERSION,
  judgeVersion: JUDGE_VERSION,
  codeFingerprint,
};

let resumeState = { trials: [], erroredTrials: [], discardedAttempts: [], manifest: undefined, mixedProvenance: undefined };
if (resumeDir) {
  try {
    resumeState = await loadResumeState(path.resolve(resumeDir), {
      expectedProvenance: baseExpectedProvenance,
      allowMismatch,
    });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}
const existingTrials = resumeState.trials ?? [];
const existingErroredTrials = resumeState.erroredTrials ?? [];
const existingIds = new Set(existingTrials.map((trial) => trial.id));
const existingErroredById = new Map(existingErroredTrials.map((trial) => [trial.id, trial]));
let reusedCount = 0;
let keptOtherErrorCount = 0;
let archiveRerunCount = 0;
for (const arm of armNames) {
  for (let trial = 1; trial <= trialsPerCell; trial += 1) {
    for (const variant of variants) {
      for (const budget of budgets) {
        const id = trialIdFor(arm, variant.id, budget, trial);
        if (existingIds.has(id)) {
          reusedCount += 1;
        } else if (existingErroredById.has(id)) {
          const errTrial = existingErroredById.get(id);
          const kind = errTrial?.errorKind ?? "other";
          if (kind === "other" && !retryErrored) keptOtherErrorCount += 1;
          else archiveRerunCount += 1;
        }
      }
    }
  }
}

const trialCount = armNames.length * budgets.length * variants.length * trialsPerCell;
const stepsPerTrial = buildSteps(instantiateProbe(variants[0], 1)).length;

if (!args.includes("--live")) {
  const lines =
    runtime === "product"
      ? [
          `Plan: ${trialCount} trials = ${variants.length} probe(s) [split=${split}: ${variants.map((v) => v.id).join(", ")}] x ${budgets.length} budget(s) x ${trialsPerCell} trial(s) x ${armNames.length} arm(s) [${armNames.join(", ")}], ${stepsPerTrial} user turns each.`,
          "Runtime: product (safetyMode=bwrap, network=off, headless=true, delegation=off, isolated stateDir per trial).",
          `Model: ${fullModelId} (thinking=${binding.thinkingLevel}), memoryModel: ${fullModelId} (${Object.entries(armMemoryThinking).map(([arm, desc]) => `${arm}=${desc}`).join("; ")}), keepRecentTokens=${keepRecentTokens}, concurrency=${concurrency}.`,
          `Budgets: ${budgets.join(", ")}`,
          "Arms:",
          ...armNames.map((name) => {
            const cfg = resolveProductStressArm(name);
            const runtimeOpts = buildProductProbeRuntimeOptions({
              workspace: root,
              paths: productPathsForStateDir(root),
              plan: { enabled: false },
              arm: cfg,
              options: { modelRuntime: undefined, binding },
            });
            const effectiveCompactionLedger = runtimeOpts.compactionLedger ?? false;
            const memThinking =
              armMemoryThinking?.[name] ??
              formatArmMemoryThinking({
                explicitThinkingLevel: runtimeOpts.memoryModel?.thinkingLevel,
                compactionLedger: effectiveCompactionLedger,
                memoryMode: runtimeOpts.memoryMode,
                memoryEnabled: runtimeOpts.features?.memory,
              });
            return `  - ${name}: ${cfg.description} [memory=${cfg.features.memory}, compactionLedger=${effectiveCompactionLedger}, memoryThinking=${memThinking}, delegation=${cfg.features.delegation}, revealMode=${cfg.revealMode}]`;
          }),
        ]
      : [
          `Plan: ${trialCount} trials = ${variants.length} probe(s) [split=${split}: ${variants.map((v) => v.id).join(", ")}] x ${budgets.length} budget(s) x ${trialsPerCell} trial(s) x ${armNames.length} arm(s) [${armNames.join(", ")}], ${stepsPerTrial} user turns each.`,
          `Model: ${fullModelId} (thinking=${binding.thinkingLevel}), keepRecentTokens=${keepRecentTokens}, concurrency=${concurrency}.`,
          `Budgets: ${budgets.join(", ")}`,
        ];
  if (comparisons.length > 0) {
    lines.push(`Comparisons: ${comparisons.map((pair) => `${pair.candidateArm} vs ${pair.baselineArm}`).join(", ")}`);
  }
  if (runtime === "product" && armNames.includes(PROD_LEDGER_ARM) && armNames.includes(PROD_BASELINE_ARM)) {
    lines.push(
      "Pre-registered comparison: primary metric is the paired difference in strict discovery retention between prod-ledger and prod-baseline at bounded budgets; user-rule retention is the regression guard; cost per trial and cached-token share are reported for both.",
    );
  }
  if (resumeDir) {
    const remaining = trialCount - reusedCount - keptOtherErrorCount;
    const errorDetail =
      keptOtherErrorCount > 0 || archiveRerunCount > 0
        ? `, ${keptOtherErrorCount} non-transient error(s) kept${retryErrored ? "" : " (pass --retry-errored to re-run)"}, ${archiveRerunCount} prior error(s) to archive & re-run`
        : "";
    lines.push(
      `Resume: ${path.resolve(resumeDir)} (${reusedCount} completed trial(s) reused${errorDetail}, ${remaining} remaining, ${(resumeState.discardedAttempts ?? []).length} prior discarded attempt(s)).`,
    );
    if (resumeState.mixedProvenance) {
      lines.push(
        `WARNING: --allow-mismatch active (${resumeState.mixedProvenance.manifestDiffs.length} manifest diff(s), ${resumeState.mixedProvenance.mismatchedTrials.length} mismatched trial(s)).`,
      );
    }
  }
  lines.push(
    `Models store: ${modelsStorePath} (refresh=${refreshModels ? "on" : "off"}).`,
    `Transient retry: --transient-retries=${transientRetries}, --transient-wait-s=${transientWaitS} (preflight retries=${transientRetries}; aborts run on transient error when exhausted).`,
  );
  lines.push("Nothing was run. Pass --live --yes to make paid model calls.", "");
  process.stdout.write(lines.join("\n"));
  process.exit(0);
}
if (!args.includes("--yes")) {
  process.stderr.write("Live compaction stress makes paid model calls; pass --live --yes.\n");
  process.exit(2);
}

const piDir = path.join(homedir(), ".pi", "agent");
const modelRuntime = await ModelRuntime.create({
  authPath: option("auth-file", path.join(piDir, "auth.json")),
  modelsPath: path.join(piDir, "models.json"),
  modelsStorePath,
});
if (refreshModels) {
  const refreshResult = await modelRuntime.refresh({ allowNetwork: true });
  if (refreshResult?.aborted) {
    process.stderr.write("Model catalog refresh aborted.\n");
    process.exit(1);
  }
  const providerError = refreshResult?.errors?.get?.(binding.provider);
  if (providerError) {
    process.stderr.write(
      `Model catalog refresh warning for ${binding.provider}: ${providerError instanceof Error ? providerError.message : String(providerError)}\n`,
    );
  }
}
const sessionOptions = { modelRuntime, binding };
const contextWindow =
  runtime === "product" ? modelContextWindowForProduct(sessionOptions) : modelContextWindow(sessionOptions);
for (const budget of budgets) compactionPlanForBudget(budget, contextWindow, keepRecentTokens);

if (resumeDir) {
  try {
    resumeState = await loadResumeState(path.resolve(resumeDir), {
      expectedProvenance: { ...baseExpectedProvenance, contextWindow },
      allowMismatch,
    });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}

const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}${label ? `-${label}` : ""}`;
const outDir = resumeDir ? path.resolve(resumeDir) : path.join(root, "benchmark-results", "compaction-stress", runId);

try {
  await preflightProviderBindingWithRetry({
    modelRuntime,
    binding,
    cwd: root,
    maxRetries: transientRetries,
    waitMs: transientWaitMs,
    onRetry: ({ attempt, maxAttempts, waitMs, errorMessage }) => {
      process.stderr.write(
        `${new Date().toISOString().slice(11, 19)} preflight transient provider error (attempt ${attempt}/${maxAttempts}): ${errorMessage}; waiting ${Math.round(waitMs / 1000)}s before retry\n`,
      );
    },
  });
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  const resumeHint = resumeDir ? ` Continue later with: --resume ${outDir}` : "";
  if (isQuotaError(error)) {
    process.stderr.write(`Stopped before starting trials on provider usage limit: ${detail}.${resumeHint}\n`);
  } else if (isTransientProviderError(error)) {
    process.stderr.write(`Stopped before starting trials on transient provider error: ${detail}.${resumeHint}\n`);
  } else {
    process.stderr.write(`Preflight check failed for ${fullModelId}: ${detail}\n`);
  }
  process.exit(1);
}

await mkdir(path.join(outDir, "trials"), { recursive: true });

const createSession =
  runtime === "product"
    ? createProductStressSessionFactory(sessionOptions)
    : createPiProbeSessionFactory(sessionOptions);

const report = await runCompactionStress({
  runtime,
  split,
  runDir: outDir,
  codeFingerprint,
  gitHead: gitInfo.gitHead,
  gitDirty: gitInfo.gitDirty,
  mixedProvenance: resumeState.mixedProvenance,
  allowMismatch,
  variants,
  budgets,
  trialsPerCell,
  contextWindow,
  keepRecentTokens,
  concurrency,
  transientRetries,
  transientWaitMs,
  arms: armNames.map((name) => ({ name })),
  comparisons,
  existingTrials: resumeState.trials,
  existingErroredTrials: resumeState.erroredTrials ?? [],
  existingDiscardedAttempts: resumeState.discardedAttempts ?? [],
  retryErrored,
  modelId: fullModelId,
  ...(runtime === "product" ? { memoryModelId: fullModelId, armMemoryThinking } : {}),
  thinkingLevel: binding.thinkingLevel,
  createSession,
  runTests: createSandboxedTestRunner(sessionOptions),
  onProgress: (message) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${message}\n`),
  onTrial: async (trial) => {
    await writeFile(path.join(outDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`), `${JSON.stringify(trial, null, 2)}\n`);
    const armCost = trial.armUsage?.cost ?? 0;
    const totalCost = trial.usage.cost + trial.compactionUsage.cost + armCost;
    const armCostSuffix = armCost > 0 ? ` (arm=$${armCost.toFixed(4)})` : "";
    process.stderr.write(
      `${new Date().toISOString().slice(11, 19)} finished ${trial.id}: ${trial.status}, compactions=${trial.compactions.length}, peak=${trial.peakContextTokens}, cost=$${totalCost.toFixed(4)}${armCostSuffix}${trial.errorMessage ? `, error=${trial.errorMessage}` : ""}\n`,
    );
  },
});

const markdown = renderStressMarkdown(report);
await writeFile(path.join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
await writeFile(path.join(outDir, "report.md"), markdown);
process.stdout.write(markdown);
process.stdout.write(`\nArtifacts: ${outDir}\n`);
if (report.aborted) {
  const reasonLabel =
    report.aborted.reason === "transient" ? "transient provider error" : "provider usage limit";
  process.stderr.write(
    `Stopped on ${reasonLabel} (${report.aborted.errorMessage}); ${report.aborted.notRunTrialIds.length} trial(s) not run. Continue with: --resume ${outDir}\n`,
  );
  process.exit(1);
}
