#!/usr/bin/env node
// Paired A/B of two built product snapshots over the cross-session probe.
//
//   node scripts/paired-ab.mjs --snapshots <dir with old/ new/ models.json auth.json> --out <dir>
//     [--variants a,b] [--cost-cap 1.5] [--limit-tpm 2000000] [--models file] [--key-file file --live]
//
// Without --live it only prints the plan. Re-running with the same --out resumes.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { runPairedExperiment } from "../src/evaluation/paired-runner.ts";
import { isQuotaExhausted, TpmGovernor } from "../src/evaluation/tpm-governor.ts";

const { values: args } = parseArgs({
  options: {
    snapshots: { type: "string" },
    out: { type: "string" },
    models: { type: "string" },
    variants: { type: "string" },
    "cost-cap": { type: "string", default: "1.5" },
    "limit-tpm": { type: "string", default: "2000000" },
    "key-file": { type: "string" },
    live: { type: "boolean", default: false },
  },
});
if (!args.snapshots || !args.out) throw new Error("--snapshots and --out are required");
const snapshots = path.resolve(args.snapshots);
const outDir = path.resolve(args.out);
const costCapUsd = Number(args["cost-cap"]);
const limitTpm = Number(args["limit-tpm"]);
if (!(costCapUsd > 0) || !(limitTpm > 0)) throw new Error("--cost-cap and --limit-tpm must be positive numbers");

const ARMS = ["old", "new"];
const binding = { provider: "openai-official", modelId: "gpt-6-luna", thinkingLevel: "low" };
const modelLabel = `${binding.provider}/${binding.modelId}`;
const load = (arm, file) => import(path.join(snapshots, arm, file));

const { PROBE_VARIANTS } = await load("new", "dist/evaluation/compaction-probe.js");
const requested = args.variants?.split(",");
const variants = PROBE_VARIANTS.filter((v) =>
  requested ? requested.includes(v.id) : v.split === "holdout2" || v.split === "holdout3",
);
if (variants.length === 0 || (requested && variants.length !== new Set(requested).size)) {
  throw new Error(`unknown variant in --variants (known: ${PROBE_VARIANTS.map((v) => v.id).join(", ")})`);
}
console.log(`${variants.length} pairs (${variants.map((v) => v.id).join(", ")}), cap $${costCapUsd}, ${limitTpm} TPM, ${modelLabel}`);
if (!args.live) process.exit(0);

// The key stays out of argv, where any local process could read it.
if (!args["key-file"]) throw new Error("--live needs --key-file");
if (((await stat(args["key-file"])).mode & 0o077) !== 0) throw new Error("key file must not be readable by others (chmod 600)");
process.env.OPENAI_API_KEY = (await readFile(args["key-file"], "utf8")).trim();

const { ModelRuntime } = await load("new", "node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const { classifyProviderError } = await load("new", "dist/memory/provider-errors.js");

const armRunners = {};
let providerHost;
for (const which of ARMS) {
  const xp = await load(which, "dist/evaluation/cross-session-product.js");
  const xs = await load(which, "dist/evaluation/cross-session.js");
  const pi = await load(which, "dist/evaluation/compaction-stress-pi.js");
  const { consolidateMemory } = await load(which, "dist/memory/consolidate.js");
  const { MemoryStore } = await load(which, "dist/memory/memory-store.js");
  const { MemoryRunner } = await load(which, "dist/memory/memory-runner.js");
  const { computeMemoryMaxSpanChars } = await load(which, "dist/memory/memory-model.js");
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(snapshots, "auth.json"),
    modelsPath: path.resolve(args.models ?? path.join(snapshots, "models.json")),
    modelsStorePath: path.join(snapshots, `store-${which}.json`),
  });
  const model = modelRuntime.getModel(binding.provider, binding.modelId);
  if (!model) throw new Error(`${modelLabel} is unavailable`);
  providerHost = new URL(model.baseUrl).host;
  const arm = `xs-flush-${which}`;

  armRunners[which] = async (variantId, attempt) => {
    let consolidation;
    const config = {
      ...xp.DEFAULT_CROSS_SESSION_ARMS[xp.XS_STOCK_ARM],
      name: arm,
      description: `legacy-flush, ${which} flush serializer, one forced consolidation between sessions`,
      betweenSessions: async ({ workspace, stateDir }) => {
        const runner = new MemoryRunner({ binding, modelRuntime, cwd: workspace });
        const outcome = await consolidateMemory({
          store: new MemoryStore(xp.productPathsForStateDir(stateDir).memoryDir, workspace),
          projectRoot: workspace,
          maxInputChars: computeMemoryMaxSpanChars(model.contextWindow, model.maxTokens),
          config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
          // Session 1 has shut down; step past the guard for notes still being written.
          now: Date.now() + 2 * 3_600_000,
          complete: (system, user) => runner.complete(system, user, undefined, 120_000),
        });
        consolidation = { status: outcome.status, reason: outcome.reason, cost: outcome.usage?.cost };
      },
    };
    const productOptions = { modelRuntime, binding };
    const scope = `${which}:${variantId}:${attempt}`;
    let trial;
    await governor.withScope(scope, () =>
      xs.runCrossSessionStress({
        split: "all",
        variants: variants.filter((v) => v.id === variantId),
        budgets: ["unbounded"],
        trialsPerCell: 1,
        concurrency: 1,
        contextWindow: xp.modelContextWindowForProduct(productOptions),
        keepRecentTokens: 4000,
        arms: [{ name: arm, config }],
        customArms: { [arm]: config },
        modelId: modelLabel,
        memoryModelId: modelLabel,
        thinkingLevel: binding.thinkingLevel,
        createSession: xp.createProductProbeSessionFactory({ ...productOptions, arms: { [arm]: config } }),
        runTests: pi.createSandboxedTestRunner(productOptions),
        onTrial: (result) => { trial = result; },
      }),
    );
    if (globalThis.fetch !== governor.fetch) throw new Error("rate-limit governor was replaced during the run");
    return { trial, throttle: governor.statsFor(scope), ...(consolidation ? { consolidation } : {}) };
  };
}

const log = (message) => console.error(`${new Date().toISOString().slice(11, 19)} ${message}`);
const governor = new TpmGovernor({
  limitTpm,
  shouldGovern: (url) => new URL(url).host === providerHost,
  onRateLimit: ({ scope, callClass, attempt, waitMs }) => log(`rate limited: ${scope} ${callClass}, retry ${attempt} in ${waitMs}ms`),
});
globalThis.fetch = governor.fetch;

const summary = await runPairedExperiment({
  outDir,
  arms: ARMS,
  variants: variants.map((v) => v.id),
  runArm: (arm, variant, attempt) => armRunners[arm](variant, attempt),
  classifyError: classifyProviderError,
  isQuotaExhausted,
  costCapUsd,
  reservePairUsd: 0.2,
  plan: { model: modelLabel, thinkingLevel: binding.thinkingLevel, snapshots },
  log,
});
console.log(JSON.stringify(summary, null, 2));
if (summary.stopped) process.exitCode = 1;
