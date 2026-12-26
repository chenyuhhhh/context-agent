#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distModulePath = path.join(root, "dist", "evaluation", "extraction-recall.js");
const extractionRecall = existsSync(distModulePath)
  ? await import("../dist/evaluation/extraction-recall.js")
  : await import("../src/evaluation/extraction-recall.ts");

const {
  buildExtractionConditions,
  buildExtractionDryRunPlan,
  createMemoryRunnerCompletionDriver,
  DEFAULT_EXTRACTION_CONCURRENCY,
  DEFAULT_EXTRACTION_MODEL,
  DEFAULT_EXTRACTION_PROVIDER,
  DEFAULT_LEDGER_TIMEOUT_MS,
  generateExtractionRecallItems,
  loadCompletedExtractionResults,
  PROBE_VARIANTS,
  renderDryRunPlan,
  renderExtractionRecallMarkdown,
  runExtractionRecall,
  validateDiscoveryKinds,
  validateThinkingLevel,
  variantsForSplit,
} = extractionRecall;

const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(
    [
      "Usage: node scripts/extraction-recall.mjs [options]",
      "",
      "Options:",
      "  --split <dev|test|holdout2|holdout3|all>  Probe split (default: dev)",
      "  --variants <csv>                          Explicit probe variant ids",
      "  --trials <N>                              Trial indices 1..N (default: 3)",
      "  --kinds <csv|all>                         Discovery kinds (default: all)",
      "  --span <single|pair>                      Span composition mode (default: single)",
      `  --provider <id>                           Provider id (default: ${DEFAULT_EXTRACTION_PROVIDER})`,
      `  --model <id>                              Model id (default: ${DEFAULT_EXTRACTION_MODEL})`,
      "  --thinking <csv>                          Comma list of thinking levels (default: low)",
      "  --prompt-variant <csv>                    Comma list of prompt variants (default: baseline)",
      `  --concurrency <N>                         Bounded call concurrency (default: ${DEFAULT_EXTRACTION_CONCURRENCY})`,
      "  --max-items <N>                           Optional cap on number of items",
      "  --label <name>                            Optional suffix for output directory",
      "  --resume <dir>                            Reuse completed (item, condition) files from dir",
      "  --models-store <path>                     Path to Pi models-store.json",
      "  --refresh-models                          Refresh model catalog over network (live mode)",
      "  --auth-file <path>                        Path to Pi auth.json (live mode)",
      "  --live --yes                              Execute paid model calls (default is dry-run)",
      "",
    ].join("\n"),
  );
  process.exit(0);
}

function option(name, fallback) {
  const index = args.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`--${name} requires a value`);
  }
  return value;
}

function parseCsv(raw) {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

const split = option("split", "dev");
if (!["dev", "test", "holdout2", "holdout3", "all"].includes(split)) {
  throw new Error(`Invalid --split value "${split}" (expected dev, test, holdout2, holdout3, or all)`);
}

const explicitVariants = option("variants", "");
const variants = explicitVariants
  ? parseCsv(explicitVariants).map((id) => {
      const variant = PROBE_VARIANTS.find((candidate) => candidate.id === id);
      if (!variant) throw new Error(`Unknown probe variant: ${id}`);
      return variant;
    })
  : variantsForSplit(split);

const trialsCount = Number(option("trials", "3"));
if (!Number.isInteger(trialsCount) || trialsCount <= 0) {
  throw new Error(`Invalid --trials value "${option("trials", "3")}" (expected positive integer)`);
}
const trials = Array.from({ length: trialsCount }, (_, idx) => idx + 1);

const kindsArg = option("kinds", "all");
const kinds =
  kindsArg.trim().toLowerCase() === "all"
    ? undefined
    : validateDiscoveryKinds(parseCsv(kindsArg));

const spanMode = option("span", "single");
if (spanMode !== "single" && spanMode !== "pair") {
  throw new Error(`Invalid --span value "${spanMode}" (expected single or pair)`);
}

const provider = option("provider", DEFAULT_EXTRACTION_PROVIDER);
const modelId = option("model", DEFAULT_EXTRACTION_MODEL);
const thinkingLevels = parseCsv(option("thinking", "low")).map(validateThinkingLevel);
const promptVariants = parseCsv(option("prompt-variant", "baseline"));
const conditions = buildExtractionConditions({
  provider,
  modelId,
  thinkingLevels,
  promptVariants,
});

const concurrency = Number(option("concurrency", String(DEFAULT_EXTRACTION_CONCURRENCY)));
if (!Number.isInteger(concurrency) || concurrency <= 0) {
  throw new Error(`Invalid --concurrency value "${option("concurrency", String(DEFAULT_EXTRACTION_CONCURRENCY))}" (expected positive integer)`);
}

const maxItemsRaw = option("max-items", "");
const maxItems = maxItemsRaw ? Number(maxItemsRaw) : undefined;
if (maxItems !== undefined && (!Number.isInteger(maxItems) || maxItems <= 0)) {
  throw new Error(`Invalid --max-items value "${maxItemsRaw}" (expected positive integer)`);
}

const label = option("label", "");
const resumeDir = option("resume", "");
const isLive = args.includes("--live");
const isYes = args.includes("--yes");
const refreshModels = args.includes("--refresh-models");

const piDir = path.join(homedir(), ".pi", "agent");
const defaultModelsStorePath = path.join(piDir, "models-store.json");
const modelsStorePath = args.includes("--models-store")
  ? path.resolve(option("models-store", ""))
  : defaultModelsStorePath;

if (isLive && !isYes) {
  process.stderr.write("Live extraction recall makes paid model calls; pass --live --yes.\n");
  process.exit(2);
}

const items = await generateExtractionRecallItems({
  variants,
  trials,
  kinds,
  maxItems,
});
if (items.length === 0) {
  throw new Error(
    `No items generated for split=${split}, trials=1..${trialsCount}, kinds=${kindsArg}.`,
  );
}

const existingResults = resumeDir ? await loadCompletedExtractionResults(path.resolve(resumeDir)) : [];

if (!isLive) {
  // Dry-run: never read auth files and never hit the network; inspect local catalog + models-store for pricing.
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: path.join(piDir, "models.json"),
    modelsStorePath,
    allowModelNetwork: false,
  });
  let pricingModel = modelRuntime.getModel(provider, modelId);
  let pricingFallbackFromRequestedProvider;
  if (!pricingModel) {
    const fallback = modelRuntime.getModels().find((candidate) => candidate.id === modelId);
    if (fallback) {
      pricingModel = fallback;
      pricingFallbackFromRequestedProvider = provider;
    }
  }
  const plan = buildExtractionDryRunPlan({
    split,
    items,
    conditions,
    spanMode,
    model: pricingModel,
    pricingFallbackFromRequestedProvider,
    existingResults,
  });
  process.stdout.write(
    renderDryRunPlan(plan, {
      concurrency,
      timeoutMs: DEFAULT_LEDGER_TIMEOUT_MS,
      modelsStorePath,
      refreshModels,
      resumeDir: resumeDir || undefined,
      modelLabel: `${provider}/${modelId}`,
    }),
  );
  process.exit(0);
}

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
  const providerError = refreshResult?.errors?.get?.(provider);
  if (providerError) {
    process.stderr.write(
      `Model catalog refresh warning for ${provider}: ${providerError instanceof Error ? providerError.message : String(providerError)}\n`,
    );
  }
}

const model = modelRuntime.getModel(provider, modelId);
if (!model) {
  const altProviders = [
    ...new Set(
      modelRuntime
        .getModels()
        .filter((candidate) => candidate.id === modelId)
        .map((candidate) => candidate.provider),
    ),
  ];
  const hint =
    altProviders.length > 0
      ? ` Found "${modelId}" under provider(s): ${altProviders.join(", ")} (pass --provider ${altProviders[0]} or --refresh-models).`
      : " Pass --models-store or --refresh-models.";
  process.stderr.write(`Model ${provider}/${modelId} is unavailable in the loaded catalog.${hint}\n`);
  process.exit(1);
}

const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}${label ? `-${label}` : ""}`;
const outDir = resumeDir
  ? path.resolve(resumeDir)
  : path.join(root, "benchmark-results", "extraction-recall", runId);
await mkdir(path.join(outDir, "items"), { recursive: true });

const report = await runExtractionRecall({
  items,
  conditions,
  spanMode,
  split,
  outDir,
  existingResults,
  concurrency,
  timeoutMs: DEFAULT_LEDGER_TIMEOUT_MS,
  complete: createMemoryRunnerCompletionDriver({
    modelRuntime,
    cwd: root,
  }),
  onProgress: (message) =>
    process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${message}\n`),
});

const markdown = renderExtractionRecallMarkdown(report);
await writeFile(path.join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
await writeFile(path.join(outDir, "report.md"), markdown, "utf8");
process.stdout.write(markdown);
process.stdout.write(`\nArtifacts: ${outDir}\n`);

if (report.aborted) {
  const reasonLabel =
    report.aborted.reason === "transient" ? "transient provider error" : "provider quota/rate limit";
  process.stderr.write(
    `Stopped on ${reasonLabel} (${report.aborted.errorMessage}); ${report.aborted.notRunCalls} call(s) (${report.aborted.notRunItems} item-condition pair(s)) not run. Resume with: --resume ${outDir}\n`,
  );
  process.exit(1);
}
