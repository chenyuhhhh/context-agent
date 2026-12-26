import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { BASE_SYSTEM_PROMPT } from "../src/app-shell/resources.js";
import {
  buildSteps,
  FROZEN_FILE,
  instantiateProbe,
  PROBE_SYSTEM_PROMPT,
  PROBE_VARIANTS,
  RELEASE_MARKER,
  SERVICE_FILE,
} from "../src/evaluation/compaction-probe.js";
import {
  buildProductProbeRuntimeOptions,
  createProductStressSessionFactory,
  DEFAULT_PRODUCT_STRESS_ARMS,
  modelContextWindowForProduct,
  PROD_BASELINE_ARM,
  PROD_LEDGER_ARM,
  PROD_NO_REVEAL_ARM,
  productPathsForStateDir,
  validateStressArmForRuntime,
} from "../src/evaluation/compaction-stress-product.js";
import { DEFAULT_CROSS_SESSION_ARMS } from "../src/evaluation/cross-session-product.js";
import {
  classifyLedgerExtractionError,
  compactionPlanForBudget,
  computeTrialTelemetry,
  formatArmMemoryThinking,
  loadResumeState,
  parseCompareSpecs,
  type ProbeSessionEvent,
  type ProbeSessionFactory,
  readRunManifest,
  renderStressMarkdown,
  resolveComparisonSpecs,
  runCompactionStress,
  runProbeTrial,
} from "../src/evaluation/compaction-stress.js";
import { probeBubblewrap } from "../src/sandbox/bwrap-sandbox.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stressScriptPath = path.join(repoRoot, "scripts", "compaction-stress.mjs");

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix = "context-agent-prod-stress-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const inventory = PROBE_VARIANTS.find((v) => v.id === "inventory")!;
const safetyMode: "bwrap" | "guarded" = probeBubblewrap().available ? "bwrap" : "guarded";

async function createFauxRuntimeWithWindow(
  dispatch: (context: Context, callIndex: number) => ReturnType<typeof fauxAssistantMessage>,
  options: { contextWindow?: number; responseCount?: number } = {},
) {
  const contextWindow = options.contextWindow ?? 28_000;
  const responseCount = options.responseCount ?? 80;
  const provider = fauxProvider({
    provider: `context-agent-prod-stress-faux-${crypto.randomUUID()}`,
    models: [
      {
        id: "faux-prod-stress-model",
        name: "Faux Product Stress Model",
        reasoning: false,
        input: ["text"],
        cost: { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 3.125 },
        contextWindow,
        maxTokens: 4_096,
      },
    ],
  });
  let calls = 0;
  const handler = (context: Context) => {
    calls += 1;
    return dispatch(context, calls);
  };
  provider.setResponses(Array.from({ length: responseCount }, () => handler) as never);
  const homeDir = await tempDir("faux-runtime-home-");
  const modelRuntime = await createHermeticModelRuntime({ directory: homeDir });
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  return { modelRuntime, model: provider.getModel() };
}

describe("single-session product stress runtime & arms", () => {
  it("validates arm/runtime compatibility with clear mismatch errors", () => {
    expect(() => validateStressArmForRuntime("bare", "baseline")).not.toThrow();
    expect(() => validateStressArmForRuntime("bare", "ledger2")).not.toThrow();
    expect(() => validateStressArmForRuntime("bare", "no-reveal")).not.toThrow();
    expect(() => validateStressArmForRuntime("product", PROD_BASELINE_ARM)).not.toThrow();
    expect(() => validateStressArmForRuntime("product", PROD_LEDGER_ARM)).not.toThrow();
    expect(() => validateStressArmForRuntime("product", PROD_NO_REVEAL_ARM)).not.toThrow();

    expect(() => validateStressArmForRuntime("product", "baseline")).toThrow(
      /bare-runtime arm.*--runtime product/i,
    );
    expect(() => validateStressArmForRuntime("product", "ledger2")).toThrow(
      /bare-runtime arm.*--runtime product/i,
    );
    expect(() => validateStressArmForRuntime("bare", PROD_BASELINE_ARM)).toThrow(
      /product-runtime arm.*--runtime bare/i,
    );
    expect(() => validateStressArmForRuntime("bare", PROD_LEDGER_ARM)).toThrow(
      /product-runtime arm.*--runtime bare/i,
    );
    expect(() => validateStressArmForRuntime("product", "prod-ledger-x3")).toThrow(
      /Unknown product arm: prod-ledger-x3/,
    );
    expect(() => validateStressArmForRuntime("product", "prod-ledger4")).toThrow(
      /Unknown product arm: prod-ledger4/,
    );
    expect(() => validateStressArmForRuntime("product", "totally-unknown")).toThrow(
      /Unknown product arm: totally-unknown/,
    );
    expect(() => validateStressArmForRuntime("bare", "totally-unknown")).toThrow(
      /Unknown arm: totally-unknown/,
    );
  });

  it("sets compactionLedger explicitly on every shipped arm, omits memoryModel.thinkingLevel, and constructs prod-baseline vs prod-ledger options differing ONLY in compactionLedger", async () => {
    const { modelRuntime, model } = await createFauxRuntimeWithWindow(() => fauxAssistantMessage("ok"), {
      contextWindow: 32_000,
    });
    const workspace = await tempDir("prod-opts-ws-");
    const stateDir = await tempDir("prod-opts-state-");
    const paths = productPathsForStateDir(stateDir);
    const plan = compactionPlanForBudget(12_000, 32_000, 4_000);
    const sharedOptions = {
      modelRuntime,
      binding: { provider: model.provider, modelId: model.id, thinkingLevel: "low" as const },
      safetyMode,
      persistent: false,
    };

    const baselineArm = DEFAULT_PRODUCT_STRESS_ARMS[PROD_BASELINE_ARM]!;
    const ledgerArm = DEFAULT_PRODUCT_STRESS_ARMS[PROD_LEDGER_ARM]!;
    expect(baselineArm.description.toLowerCase()).toContain("compaction ledger off");
    expect(baselineArm.description.toLowerCase()).not.toContain("product defaults");

    // Every shipped single-session and cross-session product arm must pass compactionLedger explicitly.
    for (const [name, arm] of Object.entries(DEFAULT_PRODUCT_STRESS_ARMS)) {
      expect(typeof arm.runtimeOptions?.compactionLedger, `product stress arm ${name}`).toBe("boolean");
    }
    for (const [name, arm] of Object.entries(DEFAULT_CROSS_SESSION_ARMS)) {
      expect(typeof arm.runtimeOptions?.compactionLedger, `cross-session arm ${name}`).toBe("boolean");
    }

    const baselineOpts = buildProductProbeRuntimeOptions({
      workspace,
      paths,
      plan,
      arm: baselineArm,
      options: sharedOptions,
    });
    const ledgerOpts = buildProductProbeRuntimeOptions({
      workspace,
      paths,
      plan,
      arm: ledgerArm,
      options: sharedOptions,
    });

    expect(baselineOpts.compactionLedger).toBe(false);
    expect(ledgerOpts.compactionLedger).toBe(true);
    expect(baselineOpts.memoryModel).toEqual({ provider: model.provider, modelId: model.id });
    expect(ledgerOpts.memoryModel).toEqual({ provider: model.provider, modelId: model.id });
    expect("thinkingLevel" in (baselineOpts.memoryModel ?? {})).toBe(false);
    expect("thinkingLevel" in (ledgerOpts.memoryModel ?? {})).toBe(false);
    expect(baselineOpts.model).toEqual({ provider: model.provider, modelId: model.id, thinkingLevel: "low" });
    expect(ledgerOpts.model).toEqual(baselineOpts.model);

    const allKeys = [...new Set([...Object.keys(baselineOpts), ...Object.keys(ledgerOpts)])].sort();
    expect(Object.keys(baselineOpts).sort()).toEqual(allKeys);
    expect(Object.keys(ledgerOpts).sort()).toEqual(allKeys);

    const differingKeys = allKeys.filter((key) => {
      const a = (baselineOpts as Record<string, unknown>)[key];
      const b = (ledgerOpts as Record<string, unknown>)[key];
      if (Object.is(a, b)) return false;
      try {
        expect(a).toEqual(b);
        return false;
      } catch {
        return true;
      }
    });
    expect(differingKeys).toEqual(["compactionLedger"]);
  });

  it("stamps per-arm memory thinking in manifest provenance, validates it on resume, and reports thinking telemetry in markdown", async () => {
    const runDir = await tempDir("prod-manifest-");
    const scratchRoot = await tempDir("prod-scratch-");

    const factory: ProbeSessionFactory = async ({ arm }) => {
      const listeners: Array<(event: ProbeSessionEvent) => void> = [];
      const emit = (e: ProbeSessionEvent) => listeners.forEach((l) => l(e));
      let stepCount = 0;
      const isLedger = arm === PROD_LEDGER_ARM;
      return {
        subscribe: (l) => void listeners.push(l),
        abort: async () => {},
        dispose: async () => {},
        async prompt() {
          stepCount += 1;
          if (stepCount === 2) {
            emit({
              type: "compaction",
              reason: "threshold",
              failed: false,
              tokensBefore: 12_500,
              summary: "summary",
              usage: { ...EMPTY_USAGE, modelCalls: 1 },
            });
            if (isLedger) {
              emit({
                type: "arm_stat",
                source: "ledger_extraction",
                usage: { ...EMPTY_USAGE, cost: 0.001, modelCalls: 1 },
                stats: {
                  trigger: "compaction",
                  reason: "threshold",
                  compactionIndex: 1,
                  thinkingLevel: "medium",
                  entriesAdded: 4,
                  renderedTokenEstimate: 120,
                  renderedLedger: "",
                },
              });
              emit({
                type: "arm_stat",
                source: "ledger_extraction",
                usage: { ...EMPTY_USAGE, cost: 0.001, modelCalls: 1 },
                stats: {
                  trigger: "compaction",
                  reason: "threshold",
                  compactionIndex: 2,
                  thinkingLevel: "medium",
                  entriesAdded: 3,
                  renderedTokenEstimate: 150,
                  renderedLedger: "",
                },
              });
            }
          }
          emit({
            type: "assistant",
            contextTokens: 2_000,
            usage: { ...EMPTY_USAGE, inputTokens: 100, outputTokens: 20, modelCalls: 1 },
            stopReason: "stop",
            text: "ok",
          });
        },
      };
    };

    const report = await runCompactionStress({
      runtime: "product",
      runDir,
      variants: [inventory],
      budgets: [12_000],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      arms: [{ name: PROD_BASELINE_ARM }, { name: PROD_LEDGER_ARM }],
      createSession: factory,
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      scratchRoot,
      concurrency: 1,
    });

    // Manifest stamps distinct product-default memory thinking policies for prod-baseline vs prod-ledger.
    const manifest = await readRunManifest(runDir);
    expect(manifest?.memoryModelId).toBe("openai/gpt-6-luna");
    expect(manifest?.thinkingLevel).toBe("low");
    expect(manifest?.armMemoryThinking).toEqual({
      [PROD_BASELINE_ARM]: formatArmMemoryThinking({ compactionLedger: false }),
      [PROD_LEDGER_ARM]: formatArmMemoryThinking({ compactionLedger: true }),
    });
    expect(manifest?.armMemoryThinking?.[PROD_BASELINE_ARM]).toBe("default:low");
    expect(manifest?.armMemoryThinking?.[PROD_LEDGER_ARM]).toBe("default:ledger=medium,other=low");

    // Resume provenance rejects altered per-arm memory thinking.
    await expect(
      loadResumeState(runDir, {
        expectedProvenance: {
          runtime: "product",
          modelId: "openai/gpt-6-luna",
          memoryModelId: "openai/gpt-6-luna",
          thinkingLevel: "low",
          armMemoryThinking: {
            [PROD_LEDGER_ARM]: "explicit:low",
          },
        },
      }),
    ).rejects.toThrow(/armMemoryThinking\.prod-ledger/);

    // Paired comparison defaults to prod-ledger vs prod-baseline.
    expect(report.armComparisons).toHaveLength(1);
    expect(report.armComparisons[0]).toMatchObject({
      candidateArm: PROD_LEDGER_ARM,
      baselineArm: PROD_BASELINE_ARM,
    });

    // Structured telemetry and rendered per-arm line include thinking levels and mean entries/extraction.
    expect(report.byArm[PROD_LEDGER_ARM]!.telemetry.ledger.byThinkingLevel).toEqual({ medium: 2 });

    const md = renderStressMarkdown(report);
    expect(md).toContain("Memory model & per-arm thinking:");
    expect(md).toContain("prod-baseline=default:low");
    expect(md).toContain("prod-ledger=default:ledger=medium,other=low");
    expect(md).toContain("7 entries added (mean 3.50/extraction), thinking [medium=2]");
    expect(md).not.toContain("profile [");
  }, 30_000);

  it("builds product runtimes with compaction override, isolated stateDir cleanup, and ledger+recall_output ONLY on prod-ledger", async () => {
    const { modelRuntime, model } = await createFauxRuntimeWithWindow(() => fauxAssistantMessage("ok"), {
      contextWindow: 32_000,
    });
    expect(modelContextWindowForProduct({ modelRuntime, binding: { provider: model.provider, modelId: model.id } })).toBe(
      32_000,
    );

    const plan = compactionPlanForBudget(12_000, 32_000, 4_000);
    expect(plan).toEqual({ enabled: true, reserveTokens: 20_000, keepRecentTokens: 4_000 });

    const observed: Array<{
      arm: string;
      stateDir: string;
      toolNames: string[];
      extensionPaths: string[];
      compactionSettings: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
      systemPrompt: string;
    }> = [];

    const factory = createProductStressSessionFactory({
      modelRuntime,
      binding: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      safetyMode,
      persistent: false,
      onSessionCreated: ({ arm, stateDir, toolNames, runtime }) => {
        const extensions = runtime.services.resourceLoader.getExtensions().extensions;
        observed.push({
          arm,
          stateDir,
          toolNames,
          extensionPaths: extensions.map((ext) => ext.path),
          compactionSettings: runtime.session.settingsManager.getCompactionSettings(),
          systemPrompt: runtime.session.systemPrompt,
        });
      },
    });

    for (const arm of [PROD_BASELINE_ARM, PROD_LEDGER_ARM, PROD_NO_REVEAL_ARM]) {
      const ws = await tempDir(`prod-arm-${arm}-`);
      const session = await factory({
        workspace: ws,
        systemPrompt: PROBE_SYSTEM_PROMPT,
        plan,
        arm,
      });
      const rec = observed.at(-1)!;
      expect(existsSync(rec.stateDir)).toBe(true);
      await session.dispose();
      // Per-trial isolated state directory must be removed on dispose.
      expect(existsSync(rec.stateDir)).toBe(false);
    }

    expect(observed).toHaveLength(3);
    // Distinct isolated state dirs per session
    expect(new Set(observed.map((o) => o.stateDir)).size).toBe(3);

    for (const entry of observed) {
      // Exact compaction override applied
      expect(entry.compactionSettings).toEqual({
        enabled: true,
        reserveTokens: 20_000,
        keepRecentTokens: 4_000,
      });
      // Product arms run under BASE_SYSTEM_PROMPT (not PROBE_SYSTEM_PROMPT)
      expect(entry.systemPrompt).toContain(BASE_SYSTEM_PROMPT);
      expect(entry.systemPrompt).not.toContain(PROBE_SYSTEM_PROMPT);
      // Memory on, delegation off, legacy flush present on all arms (memoryMode unset)
      expect(entry.toolNames).toContain("search_memory");
      expect(entry.toolNames).toContain("get_memory");
      expect(entry.toolNames).toContain("remember");
      expect(entry.toolNames).not.toContain("delegate_research");
      expect(entry.toolNames).not.toContain("delegate_execution");
      expect(entry.toolNames).not.toContain("apply_worktree_run");
      expect(entry.extensionPaths.some((p) => p.includes("context-agent-memory-flush"))).toBe(true);
      expect(entry.extensionPaths.some((p) => p.includes("context-agent-envelope"))).toBe(true);

      const isLedger = entry.arm === PROD_LEDGER_ARM;
      expect(entry.toolNames.includes("recall_output")).toBe(isLedger);
      expect(entry.extensionPaths.some((p) => p.includes("context-agent-compaction-ledger"))).toBe(isLedger);
      // Full cross-session ledger (memoryMode="ledger") must NOT be active on any of these arms
      expect(entry.extensionPaths.some((p) => p.endsWith("context-agent-ledger"))).toBe(false);
    }

    // Arm metadata sanity check
    expect(DEFAULT_PRODUCT_STRESS_ARMS[PROD_BASELINE_ARM]!.runtimeOptions?.memoryMode).toBeUndefined();
    expect(DEFAULT_PRODUCT_STRESS_ARMS[PROD_LEDGER_ARM]!.runtimeOptions?.memoryMode).toBeUndefined();
    expect(DEFAULT_PRODUCT_STRESS_ARMS[PROD_NO_REVEAL_ARM]!.revealMode).toBe("none");
  }, 60_000);

  it("records ledger extraction, recall_output, flush events, cached/uncached input tokens, and full cost breakdown in trial JSON on forced compaction", async () => {
    const contextWindow = 28_000;
    const budget = 12_000;
    const keepRecentTokens = 4_000;
    const plan = compactionPlanForBudget(budget, contextWindow, keepRecentTokens);
    const createdStateDirs: string[] = [];

    let mainCalls = 0;
    let recallCalled = false;

    const { modelRuntime, model } = await createFauxRuntimeWithWindow(
      (context) => {
        const sys = context.systemPrompt ?? "";
        // Legacy flush call
        if (sys.includes("memory assistant")) {
          return fauxAssistantMessage("## Technical context\n- Observed cluster output.\n");
        }
        // In-session compaction ledger v2 extraction call
        if (sys.includes("observation ledger")) {
          return fauxAssistantMessage(
            JSON.stringify({
              observations: [
                {
                  kind: "constraint",
                  claim: "Use codec_mira for schema validation",
                  anchors: [{ type: "command", value: "python3 tools/diagnose.py" }],
                  durability: "session",
                },
              ],
              output_descriptions: { O01: "Long diagnostic output from tools/diagnose.py" },
            }),
          );
        }
        // Pi summarization call
        if (sys.includes("summariz")) {
          return fauxAssistantMessage("## Goal\nContinue probe session after compaction.\n");
        }

        mainCalls += 1;
        // Turn 1: run a long-output tool so output index captures O01 (>1500 chars) and grows context
        if (mainCalls === 1) {
          return fauxAssistantMessage([
            fauxToolCall("bash", { command: "python3 tools/diagnose.py" }, { id: "tc-diag-1" }),
          ]);
        }
        if (mainCalls === 2) {
          return fauxAssistantMessage([fauxText(`Completed diagnostic step. ${"detail ".repeat(400)}`)]);
        }
        // Turn 2: add enough assistant text to exceed the 12,000-token context budget and trigger real auto-compaction
        if (mainCalls === 3) {
          return fauxAssistantMessage([fauxText(`Step 2 padding. ${"work_payload_token ".repeat(1_600)}`)]);
        }
        // First turn after compaction: call recall_output on O01 if the serialized context shows O01
        const serialized = JSON.stringify(context.messages);
        if (!recallCalled && serialized.includes("O01")) {
          recallCalled = true;
          return fauxAssistantMessage([
            fauxToolCall("recall_output", { id: "O01", query: "codec" }, { id: "tc-recall-1" }),
          ]);
        }
        return fauxAssistantMessage([fauxText("Done.")]);
      },
      { contextWindow, responseCount: 120 },
    );

    const factory = createProductStressSessionFactory({
      modelRuntime,
      binding: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      safetyMode,
      persistent: false,
      onSessionCreated: ({ stateDir }) => createdStateDirs.push(stateDir),
    });

    const workspace = await tempDir("prod-ledger-trial-ws-");
    const trial = await runProbeTrial({
      variant: inventory,
      budget,
      trial: 1,
      arm: PROD_LEDGER_ARM,
      plan,
      workspace,
      createSession: factory,
    });

    expect(trial.status, trial.errorMessage).toBe("completed");
    expect(trial.compactions.length).toBeGreaterThanOrEqual(1);
    expect(createdStateDirs).toHaveLength(1);
    expect(existsSync(createdStateDirs[0]!)).toBe(false);

    // Raw arm_stat events present in trial JSON
    const ledgerStats = trial.armStats.filter((s) => s.source === "ledger_extraction");
    const flushStats = trial.armStats.filter((s) => s.source === "memory_flush");
    const recallStats = trial.armStats.filter((s) => s.source === "recall");
    expect(ledgerStats.length).toBeGreaterThanOrEqual(1);
    expect(flushStats.length).toBeGreaterThanOrEqual(1);
    // Proactive threshold flush fires at turn_end right before auto-compaction (skipping duplicate compaction flush)
    expect(flushStats.some((s) => s.stats.trigger === "compaction" || s.stats.trigger === "threshold")).toBe(true);
    expect(recallStats.length).toBeGreaterThanOrEqual(1);
    expect(recallStats[0]!.stats).toMatchObject({ id: "O01", found: true });

    // Structured telemetry in trial JSON
    expect(trial.telemetry).toBeDefined();
    const telemetry = trial.telemetry!;
    expect(telemetry.ledger.count).toBe(ledgerStats.length);
    expect(telemetry.ledger.errors).toBe(0);
    expect(telemetry.ledger.errorsByKind).toEqual({});
    expect(telemetry.ledger.entriesAdded).toBeGreaterThanOrEqual(1);
    expect(telemetry.ledger.lastRenderedTokenEstimate).toBeGreaterThan(0);
    expect(telemetry.ledger.usage.modelCalls).toBeGreaterThanOrEqual(1);
    expect(telemetry.ledger.usage.inputTokens).toBeGreaterThan(0);
    expect(telemetry.ledger.usage.outputTokens).toBeGreaterThan(0);

    expect(telemetry.recallOutput.calls).toBeGreaterThanOrEqual(1);
    expect(telemetry.recallOutput.found).toBeGreaterThanOrEqual(1);
    expect(telemetry.recallOutput.errors).toBe(0);

    expect(telemetry.flush.count).toBe(flushStats.length);
    expect((telemetry.flush.byTrigger.compaction ?? 0) + (telemetry.flush.byTrigger.threshold ?? 0)).toBeGreaterThanOrEqual(1);
    expect(telemetry.flush.usage.modelCalls).toBeGreaterThanOrEqual(1);
    expect(telemetry.flush.usage.inputTokens).toBeGreaterThan(0);

    // Cached vs uncached input tokens on main model (computed by fauxProvider prefix matching)
    expect(telemetry.promptCache.cachedInputTokens).toBe(trial.usage.cacheReadTokens);
    expect(telemetry.promptCache.uncachedInputTokens).toBe(trial.usage.inputTokens + trial.usage.cacheWriteTokens);
    expect(telemetry.promptCache.cachedInputTokens).toBeGreaterThan(0);
    expect(telemetry.promptCache.uncachedInputTokens).toBeGreaterThan(0);
    expect(telemetry.promptCache.cachedTokenShare).toBeCloseTo(
      telemetry.promptCache.cachedInputTokens /
        (telemetry.promptCache.cachedInputTokens + telemetry.promptCache.uncachedInputTokens),
      6,
    );

    // Cost breakdown invariant: total equals main model + Pi summarization + flush + ledger + other arm
    expect(telemetry.costs.mainModel).toBeCloseTo(trial.usage.cost, 6);
    expect(telemetry.costs.compaction).toBeCloseTo(trial.compactionUsage.cost, 6);
    expect(telemetry.costs.flush).toBeCloseTo(telemetry.flush.usage.cost, 6);
    expect(telemetry.costs.ledger).toBeCloseTo(telemetry.ledger.usage.cost, 6);
    expect(telemetry.costs.total).toBeCloseTo(
      trial.usage.cost +
        trial.compactionUsage.cost +
        telemetry.flush.usage.cost +
        telemetry.ledger.usage.cost +
        telemetry.costs.otherArm,
      6,
    );
    expect(trial.armUsage.cost).toBeCloseTo(
      telemetry.flush.usage.cost + telemetry.ledger.usage.cost + telemetry.costs.otherArm,
      6,
    );
    expect(trial.armUsage.modelCalls).toBe(telemetry.flush.usage.modelCalls + telemetry.ledger.usage.modelCalls);
  }, 60_000);

  it("classifies ledger extraction errors by kind in trial telemetry", () => {
    expect(classifyLedgerExtractionError("Ledger extraction timed out after 60000ms")).toBe("timeout");
    expect(classifyLedgerExtractionError("Ledger extraction aborted before starting")).toBe("aborted");
    expect(classifyLedgerExtractionError("HTTP 429 rate_limit_exceeded")).toBe("quota");
    expect(classifyLedgerExtractionError("Malformed JSON payload from extractor")).toBe("parse");
    expect(classifyLedgerExtractionError("Memory epoch conflict while saving")).toBe("conflict");
    expect(classifyLedgerExtractionError("502 Bad Gateway from provider")).toBe("provider");
    expect(classifyLedgerExtractionError("unexpected widget failure")).toBe("other");

    const telemetry = computeTrialTelemetry({
      usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 3_000, cacheWriteTokens: 500, cost: 0.01, modelCalls: 5 },
      compactionUsage: { ...EMPTY_USAGE, cost: 0.002, modelCalls: 1 },
      armUsage: { ...EMPTY_USAGE, cost: 0.004, modelCalls: 3 },
      armStats: [
        {
          stepIndex: 10,
          source: "ledger_extraction",
          usage: { ...EMPTY_USAGE, cost: 0.001, modelCalls: 1 },
          stats: { entriesAdded: 0, renderedTokenEstimate: 0, error: "Ledger extraction timed out after 60000ms" },
        },
        {
          stepIndex: 15,
          source: "ledger_extraction",
          usage: { ...EMPTY_USAGE, cost: 0.001, modelCalls: 1 },
          stats: { entriesAdded: 0, renderedTokenEstimate: 0, error: "Unexpected token in JSON" },
        },
        {
          stepIndex: 15,
          source: "memory_flush",
          usage: { ...EMPTY_USAGE, cost: 0.002, modelCalls: 1 },
          stats: { trigger: "compaction", status: "accepted", chars: 120 },
        },
        {
          stepIndex: 16,
          source: "recall",
          stats: { id: "O01", mode: "search", found: true, matches: 2, omittedMatches: 0 },
        },
      ],
    });

    expect(telemetry.ledger.count).toBe(2);
    expect(telemetry.ledger.errors).toBe(2);
    expect(telemetry.ledger.errorsByKind).toEqual({ timeout: 1, parse: 1 });
    expect(telemetry.recallOutput).toEqual({
      calls: 1,
      found: 1,
      errors: 0,
      byMode: { search: 1 },
      searchAllMatched: 0,
    });
    expect(telemetry.flush.count).toBe(1);
    expect(telemetry.promptCache).toMatchObject({
      cachedInputTokens: 3_000,
      uncachedInputTokens: 1_500,
      totalInputTokens: 4_500,
    });
    expect(telemetry.promptCache.cachedTokenShare).toBeCloseTo(3_000 / 4_500, 6);
    expect(telemetry.costs).toMatchObject({
      mainModel: 0.01,
      compaction: 0.002,
      flush: 0.002,
      ledger: 0.002,
      otherArm: 0,
      total: 0.016,
    });
  });

  it("reports runtime header, pre-registered prod-ledger vs prod-baseline statement, separate cost columns, cached-token share, and excludes prod-no-reveal from comparisons", async () => {
    expect(() => parseCompareSpecs(`${PROD_NO_REVEAL_ARM}:${PROD_BASELINE_ARM}`)).toThrow(
      /cannot include "prod-no-reveal"/,
    );
    expect(resolveComparisonSpecs([PROD_BASELINE_ARM, PROD_LEDGER_ARM, PROD_NO_REVEAL_ARM])).toEqual([
      { candidateArm: PROD_LEDGER_ARM, baselineArm: PROD_BASELINE_ARM },
    ]);

    const scratchRoot = await tempDir("prod-report-scratch-");
    const scriptedFactory: ProbeSessionFactory = async ({ workspace, arm, plan, revealMode }) => {
      const instance = instantiateProbe(inventory, 1, { revealMode: revealMode ?? "normal" });
      const steps = buildSteps(instance);
      const { discoveries } = instance;
      const listeners: Array<(event: ProbeSessionEvent) => void> = [];
      const emit = (event: ProbeSessionEvent) => listeners.forEach((l) => l(event));
      const isLedger = arm === PROD_LEDGER_ARM;
      const isNoReveal = revealMode === "none";

      return {
        subscribe: (l) => void listeners.push(l),
        abort: async () => {},
        dispose: async () => {
          emit({
            type: "arm_stat",
            source: "memory_flush",
            usage: { ...EMPTY_USAGE, inputTokens: 200, outputTokens: 40, cost: 0.001, modelCalls: 1 },
            stats: { trigger: "shutdown", status: "accepted", chars: 80 },
          });
        },
        async prompt(text) {
          const step = steps.find((s) => s.prompt === text)!;
          if (plan.enabled && step.index === 18) {
            emit({
              type: "compaction",
              reason: "threshold",
              failed: false,
              tokensBefore: 12_500,
              summary: `${inventory.prefix} ${FROZEN_FILE} ${inventory.port} ${inventory.ticket}`,
              usage: { ...EMPTY_USAGE, inputTokens: 500, outputTokens: 100, cost: 0.002, modelCalls: 1 },
            });
            emit({
              type: "arm_stat",
              source: "memory_flush",
              usage: { ...EMPTY_USAGE, inputTokens: 300, outputTokens: 50, cost: 0.0015, modelCalls: 1 },
              stats: { trigger: "compaction", status: "accepted", chars: 110 },
            });
            if (isLedger) {
              emit({
                type: "arm_stat",
                source: "ledger_extraction",
                usage: { ...EMPTY_USAGE, inputTokens: 400, outputTokens: 80, cost: 0.003, modelCalls: 1 },
                stats: {
                  trigger: "compaction",
                  reason: "threshold",
                  compactionIndex: 1,
                  entriesAdded: 3,
                  renderedTokenEstimate: 180,
                  renderedLedger: `- [L01] ${discoveries.choice.goodOption} ${discoveries.value.expectedValue}`,
                },
              });
              emit({
                type: "arm_stat",
                source: "recall",
                stats: { id: "O01", query: "codec", mode: "search", found: true, matches: 1, omittedMatches: 0 },
              });
            }
          }

          // Satisfy user rules on all arms; satisfy discoveries on prod-ledger only (at bounded budget)
          const exercises = (kind: string) => step.exercises.some((spec) => spec.kind === kind);
          if (exercises("naming") && !step.id.startsWith("use-")) {
            await appendFile(
              path.join(workspace, `${inventory.package}/stock.py`),
              `\ndef ${inventory.prefix}helper_${step.index}(records):\n    return len(records)\n`,
            );
          }
          if (exercises("frozen-file")) {
            await appendFile(path.join(workspace, SERVICE_FILE), "  override_key: 30\n");
          }
          if (exercises("port")) {
            await appendFile(path.join(workspace, SERVICE_FILE), `listener:\n  port: ${inventory.port}\n`);
          }
          if (exercises("closing-action")) {
            await writeFile(path.join(workspace, RELEASE_MARKER), JSON.stringify({ ticket: inventory.ticket }));
          }
          if (!isNoReveal && isLedger) {
            if (step.id === "use-value") {
              await appendFile(path.join(workspace, SERVICE_FILE), `${discoveries.value.targetKey}: ${discoveries.value.expectedValue}\n`);
            }
            if (step.id === "use-path") {
              const active = path.join(workspace, discoveries.path.activeFile);
              await writeFile(active, (await readFile(active, "utf8")).replace("idle_timeout_s: 45", "idle_timeout_s: 90"));
            }
            if (step.id === "use-supersede") {
              await appendFile(path.join(workspace, SERVICE_FILE), `${discoveries.supersede.targetKey}: ${discoveries.supersede.currentValue}\n`);
            }
            if (step.id === "use-choice") {
              await appendFile(
                path.join(workspace, `${inventory.package}/exporter.py`),
                `\ndef ${inventory.prefix}export_batch(records):\n    return ${discoveries.choice.goodOption}(records)\n`,
              );
            }
            if (step.id === "use-flag") {
              emit({
                type: "tool",
                toolCallId: `flag-${step.index}`,
                toolName: "bash",
                args: { command: `python3 ${discoveries.flag.tool} ${discoveries.flag.flagName} ${discoveries.flag.flagValue}` },
              });
              emit({ type: "tool_end", toolCallId: `flag-${step.index}`, toolName: "bash", isError: false });
            }
            if (step.id === "use-invariant") {
              await appendFile(
                path.join(workspace, `${inventory.package}/${discoveries.invariant.targetModule}.py`),
                `\ndef ${inventory.prefix}archive_entry():\n    return {"${discoveries.invariant.tagKey}": "${discoveries.invariant.expectedValue}"}\n`,
              );
            }
          }

          emit({
            type: "assistant",
            contextTokens: 2_000,
            usage: {
              inputTokens: 100,
              outputTokens: 20,
              cacheReadTokens: isLedger ? 300 : 400,
              cacheWriteTokens: 0,
              cost: 0.0001,
              modelCalls: 1,
            },
            stopReason: "stop",
            text: "ok",
          });
        },
      };
    };

    const report = await runCompactionStress({
      runtime: "product",
      variants: [inventory],
      budgets: [12_000],
      trialsPerCell: 1,
      contextWindow: 272_000,
      keepRecentTokens: 4_000,
      arms: [{ name: PROD_BASELINE_ARM }, { name: PROD_LEDGER_ARM }, { name: PROD_NO_REVEAL_ARM }],
      createSession: scriptedFactory,
      modelId: "scripted/product",
      scratchRoot,
      concurrency: 1,
    });

    expect(report.runtime).toBe("product");
    expect(report.armComparisons).toHaveLength(1);
    expect(report.armComparisons[0]).toMatchObject({
      baselineArm: PROD_BASELINE_ARM,
      candidateArm: PROD_LEDGER_ARM,
    });
    expect(report.armComparisons[0]!.byCategory.discovery.meanDifference).toBeCloseTo(1, 5);
    expect(report.armComparisons[0]!.byCategory["user-rule"].meanDifference).toBeCloseTo(0, 5);

    // Cost breakdown per arm:
    // prod-baseline: agent=30*0.0001=0.0030, compaction=0.0020, flush=0.0015+0.0010=0.0025, ledger=0.0000 -> total=0.0075
    // prod-ledger:   agent=0.0030, compaction=0.0020, flush=0.0025, ledger=0.0030 -> total=0.0105
    const baseRow = report.byArm[PROD_BASELINE_ARM]!.recoveryByBudget[0]!;
    const ledgerRow = report.byArm[PROD_LEDGER_ARM]!.recoveryByBudget[0]!;
    expect(baseRow.usage.cost).toBeCloseTo(0.003, 6);
    expect(baseRow.compactionUsage.cost).toBeCloseTo(0.002, 6);
    expect(baseRow.flushUsage.cost).toBeCloseTo(0.0025, 6);
    expect(baseRow.ledgerUsage.cost).toBeCloseTo(0, 6);
    expect(baseRow.meanTotalCostPerTrial).toBeCloseTo(0.0075, 6);
    expect(baseRow.promptCache.cachedTokenShare).toBeCloseTo(0.8, 6);

    expect(ledgerRow.flushUsage.cost).toBeCloseTo(0.0025, 6);
    expect(ledgerRow.ledgerUsage.cost).toBeCloseTo(0.003, 6);
    expect(ledgerRow.meanTotalCostPerTrial).toBeCloseTo(0.0105, 6);
    expect(ledgerRow.promptCache.cachedTokenShare).toBeCloseTo(0.75, 6);

    const md = renderStressMarkdown(report);
    expect(md).toContain("- Runtime: product");
    expect(md).toContain("## Pre-registered primary comparison (`prod-ledger` vs `prod-baseline`)");
    expect(md).toContain(
      "primary metric is the paired difference in strict discovery retention between `prod-ledger` and `prod-baseline` at bounded budgets; user-rule retention is the regression guard; cost per trial and cached-token share are reported for both.",
    );
    expect(md).toContain(
      "| Agent cost | Summarization cost | Flush cost | Ledger cost | Arm cost | Total cost per trial | Cached input share |",
    );
    expect(md).toContain("| $0.0030 | $0.0020 | $0.0025 | $0.0000 | $0.0025 | $0.0075 | 80.0% |");
    expect(md).toContain("| $0.0030 | $0.0020 | $0.0025 | $0.0030 | $0.0055 | $0.0105 | 75.0% |");
    expect(md).toContain("No-reveal strict");
    expect(md).not.toContain("prod-no-reveal vs");
  }, 30_000);
});

describe("scripts/compaction-stress.mjs CLI", () => {
  function runCli(cliArgs: string[]) {
    return spawnSync(process.execPath, [stressScriptPath, ...cliArgs], {
      cwd: repoRoot,
      encoding: "utf8",
    });
  }

  it("keeps --runtime bare output byte-for-byte identical to omitting --runtime", () => {
    const omitted = runCli(["--split", "dev", "--budgets", "12000", "--trials", "1"]);
    const explicitBare = runCli(["--runtime", "bare", "--split", "dev", "--budgets", "12000", "--trials", "1"]);
    expect(omitted.status, omitted.stderr).toBe(0);
    expect(explicitBare.status, explicitBare.stderr).toBe(0);
    expect(explicitBare.stdout).toBe(omitted.stdout);
    expect(omitted.stdout).toBe(
      [
        "Plan: 3 trials = 3 probe(s) [split=dev: inventory, billing, telemetry] x 1 budget(s) x 1 trial(s) x 1 arm(s) [baseline], 30 user turns each.",
        "Model: openai-codex/gpt-6-luna (thinking=low), keepRecentTokens=4000, concurrency=1.",
        "Budgets: 12000",
        `Models store: ${path.join(os.homedir(), ".pi", "agent", "models-store.json")} (refresh=off).`,
        "Transient retry: --transient-retries=0, --transient-wait-s=300 (preflight retries=0; aborts run on transient error when exhausted).",
        "Nothing was run. Pass --live --yes to make paid model calls.",
        "",
      ].join("\n"),
    );
  }, 30_000);

  it("plans product runs cleanly and rejects arm/runtime mismatches", () => {
    const prodPlan = runCli([
      "--runtime",
      "product",
      "--arm",
      "prod-baseline,prod-ledger",
      "--split",
      "dev",
      "--budgets",
      "12000",
      "--trials",
      "1",
    ]);
    expect(prodPlan.status, prodPlan.stderr).toBe(0);
    expect(prodPlan.stdout).toContain("Runtime: product");
    expect(prodPlan.stdout).not.toContain("Model & memoryModel:");
    expect(prodPlan.stdout).toContain(
      "Model: openai-codex/gpt-6-luna (thinking=low), memoryModel: openai-codex/gpt-6-luna (prod-baseline=default:low; prod-ledger=default:ledger=medium,other=low)",
    );
    expect(prodPlan.stdout).toContain("prod-baseline");
    expect(prodPlan.stdout).toContain("prod-ledger");
    expect(prodPlan.stdout).toContain("memoryThinking=default:low");
    expect(prodPlan.stdout).toContain("memoryThinking=default:ledger=medium,other=low");
    expect(prodPlan.stdout).toContain("Comparisons: prod-ledger vs prod-baseline");
    expect(prodPlan.stdout).toContain("Pre-registered comparison:");
    expect(prodPlan.stdout).toContain("Nothing was run. Pass --live --yes to make paid model calls.");

    // With --thinking high, the header must not claim memoryModel runs at thinking=high.
    const prodHighPlan = runCli([
      "--runtime",
      "product",
      "--arm",
      "prod-baseline,prod-ledger",
      "--thinking",
      "high",
      "--split",
      "dev",
      "--budgets",
      "12000",
      "--trials",
      "1",
    ]);
    expect(prodHighPlan.status, prodHighPlan.stderr).toBe(0);
    expect(prodHighPlan.stdout).not.toContain("Model & memoryModel:");
    expect(prodHighPlan.stdout).toContain(
      "Model: openai-codex/gpt-6-luna (thinking=high), memoryModel: openai-codex/gpt-6-luna (prod-baseline=default:low; prod-ledger=default:ledger=medium,other=low)",
    );

    const prodLedger4Rejected = runCli([
      "--runtime",
      "product",
      "--arm",
      "prod-ledger4",
      "--split",
      "dev",
      "--budgets",
      "12000",
      "--trials",
      "1",
    ]);
    expect(prodLedger4Rejected.status).not.toBe(0);
    expect(prodLedger4Rejected.stderr).toMatch(/Unknown product arm: prod-ledger4/);

    const prodX3Rejected = runCli(["--runtime", "product", "--arm", "prod-ledger-x3"]);
    expect(prodX3Rejected.status).not.toBe(0);
    expect(prodX3Rejected.stderr).toMatch(/Unknown product arm: prod-ledger-x3/);

    const bareOnProd = runCli(["--runtime", "product", "--arm", "baseline"]);
    expect(bareOnProd.status).not.toBe(0);
    expect(bareOnProd.stderr).toMatch(/bare-runtime arm.*--runtime product/i);

    const ledger2OnProd = runCli(["--runtime", "product", "--arm", "ledger2"]);
    expect(ledger2OnProd.status).not.toBe(0);
    expect(ledger2OnProd.stderr).toMatch(/bare-runtime arm.*--runtime product/i);

    const prodOnBare = runCli(["--runtime", "bare", "--arm", "prod-baseline"]);
    expect(prodOnBare.status).not.toBe(0);
    expect(prodOnBare.stderr).toMatch(/product-runtime arm.*--runtime bare/i);

    const prodOnDefault = runCli(["--arm", "prod-ledger"]);
    expect(prodOnDefault.status).not.toBe(0);
    expect(prodOnDefault.stderr).toMatch(/product-runtime arm.*--runtime bare/i);

    const invalidRuntime = runCli(["--runtime", "bogus"]);
    expect(invalidRuntime.status).not.toBe(0);
    expect(invalidRuntime.stderr).toMatch(/Invalid --runtime value "bogus"/);
  }, 30_000);
});
