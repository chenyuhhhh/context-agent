#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  buildSteps,
  instantiateProbe,
  PROBE_VARIANTS,
  splitProbeSteps,
  variantsForSplit,
} from "../dist/evaluation/compaction-probe.js";
import { createSandboxedTestRunner } from "../dist/evaluation/compaction-stress-pi.js";
import {
  compactionPlanForBudget,
  computeCodeFingerprint,
  formatArmMemoryThinking,
  isQuotaError,
  isTransientProviderError,
  JUDGE_VERSION,
  preflightProviderBinding,
  PROBE_VERSION,
  readGitInfo,
  trialIdFor,
} from "../dist/evaluation/compaction-stress.js";
import {
  buildProductProbeRuntimeOptions,
  createProductProbeSessionFactory,
  modelContextWindowForProduct,
  productPathsForStateDir,
  resolveCrossSessionArm,
  validateCrossSessionArm,
  XS_STOCK_ARM,
} from "../dist/evaluation/cross-session-product.js";
import {
  loadCrossSessionResumeState,
  parseCrossSessionCompareSpecs,
  renderCrossSessionMarkdown,
  resolveCrossSessionComparisons,
  runCrossSessionStress,
} from "../dist/evaluation/cross-session.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");
const args = process.argv.slice(2);

function option(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}

const split = option("split", "dev");
if (!["dev", "test", "holdout2", "holdout3", "all"].includes(split)) {
  throw new Error(`Invalid --split value "${split}" (expected dev, test, holdout2, holdout3, or all)`);
}

const budgets = option("budgets", "unbounded")
  .split(",")
  .map((value) => (value.trim() === "unbounded" ? "unbounded" : Number(value)));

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
const armNames = [
  ...new Set(
    option("arm", XS_STOCK_ARM)
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  ),
];
if (armNames.length === 0) {
  throw new Error("--arm must specify at least one arm name");
}
for (const arm of armNames) {
  validateCrossSessionArm(arm);
}

const compareArg = option("compare", "");
const requestedComparisons = compareArg ? parseCrossSessionCompareSpecs(compareArg) : undefined;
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
const comparisons = resolveCrossSessionComparisons(armNames, requestedComparisons);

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

const armMemoryThinking = Object.fromEntries(
  armNames.map((name) => {
    const cfg = resolveCrossSessionArm(name);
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
);

const baseExpectedProvenance = {
  runtime: "product",
  modelId: fullModelId,
  memoryModelId: fullModelId,
  armMemoryThinking,
  thinkingLevel: binding.thinkingLevel,
  keepRecentTokens,
  probeVersion: PROBE_VERSION,
  judgeVersion: JUDGE_VERSION,
  codeFingerprint,
};

let resumeState = { trials: [], erroredTrials: [], discardedAttempts: [], manifest: undefined, mixedProvenance: undefined };
if (resumeDir) {
  try {
    resumeState = await loadCrossSessionResumeState(path.resolve(resumeDir), {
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
const sampleSplit = splitProbeSteps(buildSteps(instantiateProbe(variants[0], 1, { sessionPlan: "split" }), { sessionPlan: "split" }));

if (!args.includes("--live")) {
  const armMemorySummary = Object.entries(armMemoryThinking)
    .map(([arm, desc]) => `${arm}=${desc}`)
    .join("; ");
  const lines = [
    `Plan: ${trialCount} trials = ${variants.length} probe(s) [split=${split}: ${variants.map((v) => v.id).join(", ")}] x ${budgets.length} budget(s) x ${trialsPerCell} trial(s) x ${armNames.length} arm(s) [${armNames.join(", ")}].`,
    `Sessions per trial: 2 (session 1: ${sampleSplit.session1.length} turns [${sampleSplit.session1.length - 1} work + 1 pause]; session 2: ${sampleSplit.session2.length} turns; total ${sampleSplit.session1.length + sampleSplit.session2.length} turns).`,
    `Model: ${fullModelId} (thinking=${binding.thinkingLevel}), memoryModel: ${fullModelId} (${armMemorySummary}), safetyMode=bwrap (network=off, headless=true, delegation=off), concurrency=${concurrency}.`,
    `Budgets: ${budgets.join(", ")}${budgets.some((b) => b !== "unbounded") ? ` (keepRecentTokens=${keepRecentTokens})` : ""}`,
    "Arms:",
    ...armNames.map((name) => {
      const cfg = resolveCrossSessionArm(name);
      const memThinking = armMemoryThinking[name];
      return `  - ${name}: ${cfg.description} [memory=${cfg.features.memory}, memoryThinking=${memThinking}, delegation=${cfg.features.delegation}, revealMode=${cfg.revealMode}]`;
    }),
  ];
  if (comparisons.length > 0) {
    lines.push(`Comparisons: ${comparisons.map((pair) => `${pair.candidateArm} vs ${pair.baselineArm}`).join(", ")}`);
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
    "Transient policy: fail-fast on provider quota or transient errors (no retries).",
    `Output dir: benchmark-results/cross-session/<runId>${label ? ` (label=${label})` : ""}`,
    "Nothing was run. Pass --live --yes to make paid model calls.",
    "",
  );
  process.stdout.write(lines.join("\n"));
  process.exit(0);
}

if (!args.includes("--yes")) {
  process.stderr.write("Live cross-session stress makes paid model calls; pass --live --yes.\n");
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
const productOptions = { modelRuntime, binding };
const contextWindow = modelContextWindowForProduct(productOptions);
for (const budget of budgets) compactionPlanForBudget(budget, contextWindow, keepRecentTokens);

if (resumeDir) {
  try {
    resumeState = await loadCrossSessionResumeState(path.resolve(resumeDir), {
      expectedProvenance: { ...baseExpectedProvenance, contextWindow },
      allowMismatch,
    });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}

const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}${label ? `-${label}` : ""}`;
const outDir = resumeDir ? path.resolve(resumeDir) : path.join(root, "benchmark-results", "cross-session", runId);

try {
  await preflightProviderBinding({ modelRuntime, binding, cwd: root });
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

const report = await runCrossSessionStress({
  split,
  runDir: outDir,
  codeFingerprint,
  gitHead: gitInfo.gitHead,
  gitDirty: gitInfo.gitDirty,
  mixedProvenance: resumeState.mixedProvenance,
  variants,
  budgets,
  trialsPerCell,
  contextWindow,
  keepRecentTokens,
  concurrency,
  arms: armNames.map((name) => ({ name })),
  comparisons,
  existingTrials: resumeState.trials,
  existingErroredTrials: resumeState.erroredTrials ?? [],
  existingDiscardedAttempts: resumeState.discardedAttempts ?? [],
  retryErrored,
  modelId: fullModelId,
  memoryModelId: fullModelId,
  armMemoryThinking,
  thinkingLevel: binding.thinkingLevel,
  createSession: createProductProbeSessionFactory(productOptions),
  runTests: createSandboxedTestRunner(productOptions),
  onProgress: (message) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${message}\n`),
  onTrial: async (trial) => {
    await writeFile(
      path.join(outDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`),
      `${JSON.stringify(trial, null, 2)}\n`,
    );
    const totalCost = trial.usage.cost + trial.compactionUsage.cost + trial.memoryUsage.cost;
    process.stderr.write(
      `${new Date().toISOString().slice(11, 19)} finished ${trial.id}: ${trial.status}, flushes=${trial.flushEvents.length}, s2_search=${trial.sessions.session2.searchMemoryCalls}, cost=$${totalCost.toFixed(4)} (mem=$${trial.memoryUsage.cost.toFixed(4)})${trial.errorMessage ? `, error=${trial.errorMessage}` : ""}\n`,
    );
  },
});

const markdown = renderCrossSessionMarkdown(report);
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
