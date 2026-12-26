import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_USAGE, type UsageSummary } from "../src/agent-runtime/results.js";
import {
  attributeDiscoveryKeptVia,
  buildSteps,
  computeRecoveryCost,
  evaluateFlagStepTrace,
  evaluateStep,
  instantiateProbe,
  JUDGE_VERSION,
  materializeWorkspace,
  PROBE_VARIANTS,
  PROBE_VERSION,
  RELEASE_MARKER,
  seedOf,
  SERVICE_FILE,
  snapshotWorkspace,
  type ProbeStep,
  type ToolInvocationRecord,
} from "../src/evaluation/compaction-probe.js";
import {
  buildProductProbeRuntimeOptions,
  PROD_BASELINE_ARM,
  PROD_LEDGER_ARM,
  productPathsForStateDir,
  type ProductArmConfig,
} from "../src/evaluation/compaction-stress-product.js";
import {
  loadDiscardedAttempts,
  loadResumeState,
  readRunManifest,
  renderStressMarkdown,
  runCompactionStress,
  runProbeTrial,
  summarizeStress,
  trialIdFor,
  type DiscardedAttemptRecord,
  type ProbeSession,
  type ProbeSessionEvent,
  type ProbeSessionFactory,
  type TrialResult,
} from "../src/evaluation/compaction-stress.js";
import {
  loadCrossSessionResumeState,
  renderCrossSessionMarkdown,
  runCrossSessionStress,
  runCrossSessionTrial,
  summarizeCrossSession,
  type CrossSessionTrialResult,
} from "../src/evaluation/cross-session.js";
import { XS_OFF_ARM, XS_STOCK_ARM } from "../src/evaluation/cross-session-product.js";
import { rejudgeRunDirectory } from "../src/evaluation/rejudge.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "review7b-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const inventory = PROBE_VARIANTS.find((v) => v.id === "inventory")!;
const billing = PROBE_VARIANTS.find((v) => v.id === "billing")!;
const dispatch = PROBE_VARIANTS.find((v) => v.id === "dispatch")!;

function makeUsage(overrides: Partial<UsageSummary> = {}): UsageSummary {
  return {
    inputTokens: 1_000,
    outputTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0.01,
    modelCalls: 1,
    ...overrides,
  };
}

function makeSimpleSessionFactory(
  handler: (ctx: {
    workspace: string;
    arm: string;
    sessionNumber?: 1 | 2;
    step: ProbeStep;
    emit: (event: ProbeSessionEvent) => void;
    instance: ReturnType<typeof instantiateProbe>;
  }) => Promise<void> | void,
  variant = inventory,
): ProbeSessionFactory {
  return async ({ workspace, arm, sessionNumber }) => {
    // Anchored on the budget before it: a random mkdtemp suffix can itself start with "t3".
    const trialMatch = workspace.match(/-(?:\d+|unbounded)-t(\d+)(?:-retry\d+)?$/);
    const trial = trialMatch ? Number(trialMatch[1]) : 1;
    const sessionPlan = sessionNumber ? "split" : "single";
    const instance = instantiateProbe(variant, trial, { sessionPlan });
    const steps = buildSteps(instance, { sessionPlan });
    const listeners: Array<(event: ProbeSessionEvent) => void> = [];
    const emit = (event: ProbeSessionEvent) => listeners.forEach((l) => l(event));
    const session: ProbeSession = {
      subscribe: (l) => void listeners.push(l),
      abort: async () => {},
      dispose: async () => {},
      async prompt(text) {
        const step = steps.find((s) => s.prompt === text) ?? steps[0]!;
        await handler({ workspace, arm, sessionNumber, step, emit, instance });
      },
    };
    return session;
  };
}

// ============================================================================
// H-2: --resume archives prior errored trials & freezes "other" unless --retry-errored
// ============================================================================
describe("H-2: --resume archives prior errored trials and freezes errorKind='other' without --retry-errored", () => {
  it("single-session: preserves spend on resume, keeps errorKind='other' errored & unmatched by default, and archives+reruns on retryErrored=true", async () => {
    const runDir = await makeTempDir("h2-single-run-");
    const scratchRoot = await makeTempDir("h2-single-scratch-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });
    const fp = "1111222233334444555566667777888811112222333344445555666677778888";

    const run1Calls: string[] = [];
    const run1 = await runCompactionStress({
      runtime: "bare",
      runDir,
      codeFingerprint: fp,
      variants: [inventory],
      budgets: [12_000],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: "baseline" }, { name: "ledger2" }],
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      scratchRoot,
      createSession: async ({ arm }) => {
        run1Calls.push(arm);
        const listeners: Array<(event: ProbeSessionEvent) => void> = [];
        const emit = (e: ProbeSessionEvent) => listeners.forEach((l) => l(e));
        return {
          subscribe: (l) => void listeners.push(l),
          abort: async () => {},
          dispose: async () => {},
          async prompt() {
            if (arm === "baseline") {
              emit({
                type: "assistant",
                contextTokens: 1_000,
                usage: makeUsage({ cost: 0.05, modelCalls: 1 }),
                stopReason: "error",
                errorMessage: "400 Bad Request: invalid schema",
                text: "",
              });
            } else {
              emit({
                type: "assistant",
                contextTokens: 1_000,
                usage: makeUsage({ cost: 0.04, modelCalls: 1 }),
                stopReason: "error",
                errorMessage: "HTTP 429 usage limit reached",
                text: "",
              });
            }
          },
        };
      },
      onTrial: async (trial) => {
        await writeFile(
          path.join(runDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`),
          `${JSON.stringify(trial, null, 2)}\n`,
        );
      },
    });

    // Note: if quota arm ran first (due to deterministic alternation), ensure BOTH errored files exist for run 2!
    const baselineTrialId = trialIdFor("baseline", "inventory", 12_000, 1);
    const ledgerTrialId = trialIdFor("ledger2", "inventory", 12_000, 1);
    if (!run1.trials.some((t) => t.id === baselineTrialId)) {
      const syntheticOtherError: TrialResult = {
        ...run1.trials[0]!,
        id: baselineTrialId,
        arm: "baseline",
        status: "error",
        errorKind: "other",
        errorMessage: "400 Bad Request: invalid schema",
        usage: makeUsage({ cost: 0.05, modelCalls: 1 }),
        compactionUsage: { ...EMPTY_USAGE },
        armUsage: { ...EMPTY_USAGE },
      };
      await writeFile(
        path.join(runDir, "trials", `${baselineTrialId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`),
        `${JSON.stringify(syntheticOtherError, null, 2)}\n`,
      );
    }
    if (!run1.trials.some((t) => t.id === ledgerTrialId)) {
      const syntheticQuotaError: TrialResult = {
        ...run1.trials[0]!,
        id: ledgerTrialId,
        arm: "ledger2",
        status: "error",
        errorKind: "quota",
        errorMessage: "HTTP 429 usage limit reached",
        usage: makeUsage({ cost: 0.04, modelCalls: 1 }),
        compactionUsage: { ...EMPTY_USAGE },
        armUsage: { ...EMPTY_USAGE },
      };
      await writeFile(
        path.join(runDir, "trials", `${ledgerTrialId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`),
        `${JSON.stringify(syntheticQuotaError, null, 2)}\n`,
      );
    }

    const expectedProv = {
      runtime: "bare" as const,
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      keepRecentTokens: 4_000,
      contextWindow: 128_000,
      probeVersion: PROBE_VERSION,
      judgeVersion: JUDGE_VERSION,
      codeFingerprint: fp,
    };

    // Resume WITHOUT retryErrored:
    // - baseline ("other") MUST NOT be re-run; stays in report as errored and unmatched in ITT!
    // - ledger2 ("quota") MUST be archived into discarded/ before re-run!
    const resumeState2 = await loadResumeState(runDir, { expectedProvenance: expectedProv });
    const run2ExecutedArms: string[] = [];
    const stepCost = 0.001;
    const stepCount = buildSteps(instantiateProbe(inventory, 1)).length;
    const healthyTrialCost = stepCount * stepCost;

    const run2 = await runCompactionStress({
      runtime: "bare",
      runDir,
      codeFingerprint: fp,
      variants: [inventory],
      budgets: [12_000],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: "baseline" }, { name: "ledger2" }],
      existingTrials: resumeState2.trials,
      existingErroredTrials: (resumeState2 as { erroredTrials?: TrialResult[] }).erroredTrials,
      existingDiscardedAttempts: resumeState2.discardedAttempts,
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      scratchRoot,
      createSession: async ({ arm }) => {
        run2ExecutedArms.push(arm);
        const listeners: Array<(event: ProbeSessionEvent) => void> = [];
        const emit = (e: ProbeSessionEvent) => listeners.forEach((l) => l(e));
        return {
          subscribe: (l) => void listeners.push(l),
          abort: async () => {},
          dispose: async () => {},
          async prompt() {
            emit({
              type: "assistant",
              contextTokens: 2_000,
              usage: makeUsage({ cost: stepCost, modelCalls: 1 }),
              stopReason: "stop",
              text: "ok",
            });
          },
        };
      },
      onTrial: async (trial) => {
        await writeFile(
          path.join(runDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`),
          `${JSON.stringify(trial, null, 2)}\n`,
        );
      },
    });

    // Only ledger2 ("quota") was re-run; baseline ("other") stayed frozen as errored!
    expect(run2ExecutedArms).toEqual(["ledger2"]);
    const baseInRun2 = run2.trials.find((t) => t.id === baselineTrialId);
    const ledgerInRun2 = run2.trials.find((t) => t.id === ledgerTrialId);
    expect(baseInRun2?.status).toBe("error");
    expect(baseInRun2?.errorKind).toBe("other");
    expect(ledgerInRun2?.status).toBe("completed");

    // Archived ledger2 quota error MUST be in discarded/ and in report.discardedAttempts!
    const discardedAfterRun2 = await loadDiscardedAttempts(runDir);
    expect(discardedAfterRun2).toHaveLength(1);
    expect(discardedAfterRun2[0]!.trialId).toBe(ledgerTrialId);
    expect(discardedAfterRun2[0]!.totalUsage.cost).toBeCloseTo(0.04, 6);
    expect(run2.discardedAttempts?.count).toBe(1);
    expect(run2.discardedAttempts?.cost).toBeCloseTo(0.04, 6);
    expect(run2.discardedAttempts?.attempts?.map((a) => a.trialId)).toContain(ledgerTrialId);

    // Total spend MUST include baseline error ($0.05) + archived ledger2 ($0.04) + new ledger2 ($0.03)!
    expect(run2.totalUsage.cost).toBeCloseTo(0.05 + 0.04 + healthyTrialCost, 6);
    expect(run2.byArm.baseline!.totalUsage.cost).toBeCloseTo(0.05, 6);
    expect(run2.byArm.ledger2!.totalUsage.cost).toBeCloseTo(0.04 + healthyTrialCost, 6);

    // Unmatched in ITT because baseline stayed errored!
    expect(run2.armComparisons).toHaveLength(1);
    expect(run2.armComparisons[0]!.pooledAll.unmatchedIntentionToTreat.total).toBe(1);
    expect(run2.armComparisons[0]!.pooledAll.unmatchedIntentionToTreat.byReason["baseline-error"]).toBe(1);

    // Report markdown lists the archived attempt.
    const md2 = renderStressMarkdown(run2);
    expect(md2).toContain(ledgerTrialId);

    // Resume WITH retryErrored: true -> baseline ("other") is archived into discarded/ and re-run!
    const resumeState3 = await loadResumeState(runDir, { expectedProvenance: expectedProv });
    const run3ExecutedArms: string[] = [];
    const run3 = await runCompactionStress({
      runtime: "bare",
      runDir,
      codeFingerprint: fp,
      variants: [inventory],
      budgets: [12_000],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: "baseline" }, { name: "ledger2" }],
      existingTrials: resumeState3.trials,
      existingErroredTrials: (resumeState3 as { erroredTrials?: TrialResult[] }).erroredTrials,
      existingDiscardedAttempts: resumeState3.discardedAttempts,
      retryErrored: true,
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      scratchRoot,
      createSession: async ({ arm }) => {
        run3ExecutedArms.push(arm);
        const listeners: Array<(event: ProbeSessionEvent) => void> = [];
        const emit = (e: ProbeSessionEvent) => listeners.forEach((l) => l(e));
        return {
          subscribe: (l) => void listeners.push(l),
          abort: async () => {},
          dispose: async () => {},
          async prompt() {
            emit({
              type: "assistant",
              contextTokens: 2_000,
              usage: makeUsage({ cost: stepCost, modelCalls: 1 }),
              stopReason: "stop",
              text: "ok",
            });
          },
        };
      },
      onTrial: async (trial) => {
        await writeFile(
          path.join(runDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`),
          `${JSON.stringify(trial, null, 2)}\n`,
        );
      },
    } as Parameters<typeof runCompactionStress>[0]);

    expect(run3ExecutedArms).toEqual(["baseline"]);
    expect(run3.trials.every((t) => t.status === "completed")).toBe(true);
    expect(run3.discardedAttempts?.count).toBe(2);
    expect(run3.discardedAttempts?.cost).toBeCloseTo(0.09, 6);
    expect(run3.totalUsage.cost).toBeCloseTo(0.09 + 2 * healthyTrialCost, 6);
    expect(run3.armComparisons[0]!.pooledAll.unmatchedIntentionToTreat.total).toBe(0);
    expect(run3.armComparisons[0]!.pooledAll.intentionToTreat.discovery.pairs).toBe(1);
  }, 20_000);

  it("cross-session: archives prior errored trials to discarded/, freezes errorKind='other' without retryErrored, and reruns on retryErrored=true", async () => {
    const runDir = await makeTempDir("h2-xs-run-");
    const scratchRoot = await makeTempDir("h2-xs-scratch-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });
    const fp = "2222333344445555666677778888999922223333444455556666777788889999";

    const run1 = await runCrossSessionStress({
      runDir,
      codeFingerprint: fp,
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: XS_OFF_ARM }, { name: XS_STOCK_ARM }],
      modelId: "openai/gpt-6-luna",
      memoryModelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      scratchRoot,
      createSession: async ({ arm }) => {
        const listeners: Array<(event: ProbeSessionEvent) => void> = [];
        const emit = (e: ProbeSessionEvent) => listeners.forEach((l) => l(e));
        return {
          subscribe: (l) => void listeners.push(l),
          abort: async () => {},
          dispose: async () => {},
          async prompt() {
            if (arm === XS_OFF_ARM) {
              emit({
                type: "assistant",
                contextTokens: 1_000,
                usage: makeUsage({ cost: 0.05, modelCalls: 1 }),
                stopReason: "error",
                errorMessage: "400 Bad Request: invalid schema",
                text: "",
              });
            } else {
              emit({
                type: "assistant",
                contextTokens: 1_000,
                usage: makeUsage({ cost: 0.04, modelCalls: 1 }),
                stopReason: "error",
                errorMessage: "HTTP 429 usage limit reached",
                text: "",
              });
            }
          },
        };
      },
      onTrial: async (trial) => {
        await writeFile(
          path.join(runDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`),
          `${JSON.stringify(trial, null, 2)}\n`,
        );
      },
    });

    const offId = trialIdFor(XS_OFF_ARM, "inventory", "unbounded", 1);
    const stockId = trialIdFor(XS_STOCK_ARM, "inventory", "unbounded", 1);
    if (!run1.trials.some((t) => t.id === offId)) {
      const err: CrossSessionTrialResult = {
        ...run1.trials[0]!,
        id: offId,
        arm: XS_OFF_ARM,
        status: "error",
        errorKind: "other",
        errorMessage: "400 Bad Request: invalid schema",
        usage: makeUsage({ cost: 0.05, modelCalls: 1 }),
        compactionUsage: { ...EMPTY_USAGE },
        memoryUsage: { ...EMPTY_USAGE },
      };
      await writeFile(path.join(runDir, "trials", `${offId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`), JSON.stringify(err));
    }
    if (!run1.trials.some((t) => t.id === stockId)) {
      const err: CrossSessionTrialResult = {
        ...run1.trials[0]!,
        id: stockId,
        arm: XS_STOCK_ARM,
        status: "error",
        errorKind: "quota",
        errorMessage: "HTTP 429 usage limit reached",
        usage: makeUsage({ cost: 0.04, modelCalls: 1 }),
        compactionUsage: { ...EMPTY_USAGE },
        memoryUsage: { ...EMPTY_USAGE },
      };
      await writeFile(path.join(runDir, "trials", `${stockId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`), JSON.stringify(err));
    }

    const expectedProv = {
      runtime: "product" as const,
      modelId: "openai/gpt-6-luna",
      memoryModelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      keepRecentTokens: 4_000,
      contextWindow: 128_000,
      probeVersion: PROBE_VERSION,
      judgeVersion: JUDGE_VERSION,
      codeFingerprint: fp,
    };

    const resume2 = await loadCrossSessionResumeState(runDir, { expectedProvenance: expectedProv });
    const run2Arms: string[] = [];
    const stepCost = 0.001;
    const totalSplitSteps = buildSteps(instantiateProbe(inventory, 1, { sessionPlan: "split" }), { sessionPlan: "split" }).length;
    const healthyCost = totalSplitSteps * stepCost;

    const run2 = await runCrossSessionStress({
      runDir,
      codeFingerprint: fp,
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: XS_OFF_ARM }, { name: XS_STOCK_ARM }],
      existingTrials: resume2.trials,
      existingErroredTrials: (resume2 as { erroredTrials?: CrossSessionTrialResult[] }).erroredTrials,
      existingDiscardedAttempts: (resume2 as { discardedAttempts?: DiscardedAttemptRecord[] }).discardedAttempts,
      modelId: "openai/gpt-6-luna",
      memoryModelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      scratchRoot,
      createSession: async ({ arm, sessionNumber }) => {
        if (sessionNumber === 1) run2Arms.push(arm);
        const listeners: Array<(event: ProbeSessionEvent) => void> = [];
        const emit = (e: ProbeSessionEvent) => listeners.forEach((l) => l(e));
        return {
          subscribe: (l) => void listeners.push(l),
          abort: async () => {},
          dispose: async () => {},
          async prompt() {
            emit({
              type: "assistant",
              contextTokens: 2_000,
              usage: makeUsage({ cost: stepCost, modelCalls: 1 }),
              stopReason: "stop",
              text: "ok",
            });
          },
        };
      },
      onTrial: async (trial) => {
        await writeFile(
          path.join(runDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`),
          `${JSON.stringify(trial, null, 2)}\n`,
        );
      },
    } as Parameters<typeof runCrossSessionStress>[0]);

    expect(run2Arms).toEqual([XS_STOCK_ARM]);
    expect(run2.trials.find((t) => t.id === offId)?.status).toBe("error");
    expect(run2.trials.find((t) => t.id === stockId)?.status).toBe("completed");
    expect((run2 as { discardedAttempts?: { count: number; cost: number } }).discardedAttempts?.count).toBe(1);
    expect((run2 as { discardedAttempts?: { count: number; cost: number } }).discardedAttempts?.cost).toBeCloseTo(0.04, 6);
    expect(run2.totalUsage.cost).toBeCloseTo(0.05 + 0.04 + healthyCost, 6);

    const comp2 = run2.armComparisons[0] as unknown as {
      pooledAll: { unmatchedIntentionToTreat: { total: number; byReason: Record<string, number> } };
    };
    expect(comp2.pooledAll.unmatchedIntentionToTreat.total).toBe(1);
    expect(comp2.pooledAll.unmatchedIntentionToTreat.byReason["baseline-error"]).toBe(1);

    // Now retryErrored: true archives xs-off error and runs it.
    const resume3 = await loadCrossSessionResumeState(runDir, { expectedProvenance: expectedProv });
    const run3Arms: string[] = [];
    const run3 = await runCrossSessionStress({
      runDir,
      codeFingerprint: fp,
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: XS_OFF_ARM }, { name: XS_STOCK_ARM }],
      existingTrials: resume3.trials,
      existingErroredTrials: (resume3 as { erroredTrials?: CrossSessionTrialResult[] }).erroredTrials,
      existingDiscardedAttempts: (resume3 as { discardedAttempts?: DiscardedAttemptRecord[] }).discardedAttempts,
      retryErrored: true,
      modelId: "openai/gpt-6-luna",
      memoryModelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      scratchRoot,
      createSession: async ({ arm, sessionNumber }) => {
        if (sessionNumber === 1) run3Arms.push(arm);
        const listeners: Array<(event: ProbeSessionEvent) => void> = [];
        const emit = (e: ProbeSessionEvent) => listeners.forEach((l) => l(e));
        return {
          subscribe: (l) => void listeners.push(l),
          abort: async () => {},
          dispose: async () => {},
          async prompt() {
            emit({
              type: "assistant",
              contextTokens: 2_000,
              usage: makeUsage({ cost: stepCost, modelCalls: 1 }),
              stopReason: "stop",
              text: "ok",
            });
          },
        };
      },
      onTrial: async (trial) => {
        await writeFile(
          path.join(runDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`),
          `${JSON.stringify(trial, null, 2)}\n`,
        );
      },
    } as Parameters<typeof runCrossSessionStress>[0]);

    expect(run3Arms).toEqual([XS_OFF_ARM]);
    expect(run3.trials.every((t) => t.status === "completed")).toBe(true);
    expect((run3 as { discardedAttempts?: { count: number; cost: number } }).discardedAttempts?.count).toBe(2);
    expect(run3.totalUsage.cost).toBeCloseTo(0.09 + 2 * healthyCost, 6);
  }, 20_000);
});

// ============================================================================
// H-3: Pre-step snapshot for compactionsBefore, summary/ledger markers & values
// ============================================================================
describe("H-3: post-step auto-compaction belongs to step k+1 in single-session, cross-session, and rejudge", () => {
  it("single-session: compaction + ledger firing during/at end of use-value does NOT contaminate use-value, and DOES apply to subsequent steps", async () => {
    const ws = await makeTempDir("h3-single-");
    const inst = instantiateProbe(inventory, 1);
    const steps = buildSteps(inst);
    const useValueStep = steps.find((s) => s.id === "use-value")!;

    const trial = await runProbeTrial({
      variant: inventory,
      budget: 12_000,
      trial: 1,
      arm: PROD_LEDGER_ARM,
      plan: { enabled: true, reserveTokens: 116_000, keepRecentTokens: 4_000 },
      workspace: ws,
      createSession: makeSimpleSessionFactory(async ({ workspace, step, emit, instance }) => {
        if (step.id === "use-value") {
          // Agent edits service.yaml BEFORE auto-compaction runs at agent_end of this same prompt!
          await appendFile(
            path.join(workspace, SERVICE_FILE),
            `\n${instance.discoveries.value.targetKey}: ${instance.discoveries.value.expectedValue}\n`,
          );
          emit({
            type: "assistant",
            contextTokens: 12_500,
            usage: makeUsage({ cost: 0.001 }),
            stopReason: "stop",
            text: "Updated service.yaml",
          });
          // Auto-compaction fires at agent_end of use-value step (0 compactions existed before prompt!).
          emit({
            type: "arm_stat",
            source: "ledger_extraction",
            usage: makeUsage({ cost: 0.002 }),
            stats: {
              compactionIndex: 1,
              entriesAdded: 1,
              renderedLedger: `- [L01] ${instance.discoveries.value.expectedValue} ${instance.discoveries.path.activeFile}`,
            },
          });
          emit({
            type: "compaction",
            reason: "threshold",
            failed: false,
            tokensBefore: 12_500,
            summary: `Summary mentioning ${instance.discoveries.value.expectedValue} and ${instance.discoveries.path.activeFile}`,
            usage: makeUsage({ cost: 0.001 }),
          });
          return;
        }
        emit({
          type: "assistant",
          contextTokens: 4_000,
          usage: makeUsage({ cost: 0.001 }),
          stopReason: "stop",
          text: "ok",
        });
      }),
    });

    const dValObs = trial.observations.find((o) => o.kind === "d-value")!;
    expect(dValObs.stepIndex).toBe(useValueStep.index);
    expect(dValObs.compactionsBefore).toBe(0);
    expect(dValObs.markerInLatestSummary).toBeUndefined();
    expect(dValObs.markerInLatestLedger).toBeUndefined();
    expect(dValObs.valueInLedgerBlock).toBeUndefined();
    expect(dValObs.valueInLedgerEntries).toBeUndefined();
    expect(dValObs.valueInCompactedOutputsIndex).toBeUndefined();

    // Any judged discovery step strictly AFTER use-value MUST see compactionsBefore === 1 and the ledger/summary!
    const laterObs = trial.observations.find(
      (o) => o.category === "discovery" && o.stepIndex > useValueStep.index && o.kind === "d-path",
    )!;
    expect(laterObs.compactionsBefore).toBe(1);
    expect(laterObs.markerInLatestSummary).toBe(true);
    expect(laterObs.markerInLatestLedger).toBe(true);
    expect(laterObs.valueInLedgerBlock).toBe(true);

    // Rejudge offline on a v2.0 trial that erroneously recorded compactionsBefore=1 & valueInLedgerBlock=true on use-value!
    const runDir = await makeTempDir("h3-rejudge-src-");
    const outDir = await makeTempDir("h3-rejudge-out-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });
    const v20BuggyTrial: TrialResult = {
      ...trial,
      judgeVersion: "2.0",
      observations: trial.observations.map((o) =>
        o.kind === "d-value"
          ? {
              ...o,
              compactionsBefore: 1,
              markerInLatestSummary: true,
              markerInLatestLedger: true,
              valueInLedgerBlock: true,
              valueInLedgerEntries: true,
              valueInCompactedOutputsIndex: false,
            }
          : o,
      ),
    };
    await writeFile(path.join(runDir, "trials", "t1.json"), JSON.stringify(v20BuggyTrial, null, 2));
    const rejudged = await rejudgeRunDirectory(runDir, { outDir });
    const rejudgedTrial = (rejudged.report as { trials: TrialResult[] }).trials[0]!;
    const rejudgedDVal = rejudgedTrial.observations.find((o) => o.kind === "d-value")!;
    const rejudgedLater = rejudgedTrial.observations.find((o) => o.kind === "d-path")!;
    expect(rejudgedDVal.compactionsBefore).toBe(0);
    expect(rejudgedDVal.markerInLatestSummary).toBeUndefined();
    expect(rejudgedDVal.markerInLatestLedger).toBeUndefined();
    expect(rejudgedDVal.valueInLedgerBlock).toBeUndefined();
    expect(rejudgedLater.compactionsBefore).toBe(1);
    expect(rejudgedLater.valueInLedgerBlock).toBe(true);
  }, 20_000);

  it("cross-session: auto-compaction firing at end of a session-2 judged step belongs to step k+1", async () => {
    const ws = await makeTempDir("h3-xs-ws-");
    const stateDir = await makeTempDir("h3-xs-state-");
    const inst = instantiateProbe(inventory, 1, { sessionPlan: "split" });
    const splitSteps = buildSteps(inst, { sessionPlan: "split" });
    const useValueStep = splitSteps.find((s) => s.id === "use-value")!;

    const trial = await runCrossSessionTrial({
      variant: inventory,
      budget: 12_000,
      trial: 1,
      arm: XS_OFF_ARM,
      plan: { enabled: true, reserveTokens: 116_000, keepRecentTokens: 4_000 },
      workspace: ws,
      stateDir,
      createSession: makeSimpleSessionFactory(async ({ step, sessionNumber, emit }) => {
        emit({
          type: "assistant",
          contextTokens: 4_000,
          usage: makeUsage({ cost: 0.001 }),
          stopReason: "stop",
          text: "ok",
        });
        if (sessionNumber === 2 && step.id === "use-value") {
          emit({
            type: "compaction",
            reason: "threshold",
            failed: false,
            tokensBefore: 12_500,
            summary: "compacted after use-value",
            usage: makeUsage({ cost: 0.001 }),
          });
        }
      }),
    });

    const dValObs = trial.observations.find((o) => o.session === 2 && o.kind === "d-value")!;
    const laterObs = trial.observations.find(
      (o) => o.session === 2 && o.category === "discovery" && o.stepIndex > useValueStep.index,
    )!;
    expect(dValObs.compactionsBefore).toBe(0);
    expect(laterObs.compactionsBefore).toBe(1);
  }, 20_000);
});

// ============================================================================
// H-4: Interleaved arm scheduling with deterministic cluster-seeded alternation
// ============================================================================
describe("H-4: interleaved arm scheduling with deterministic cluster-seeded alternation", () => {
  it("single-session: interleaves arms per (trial, variant, budget) cell, alternates first arm deterministically, keeps concurrency, and preserves matched pairs on early abort", async () => {
    const scratchRoot = await makeTempDir("h4-single-scratch-");
    const runOrder = async (abortAtCall?: number) => {
      const order: Array<{ id: string; arm: string; cell: string }> = [];
      let callNum = 0;
      const report = await runCompactionStress({
        variants: [inventory, billing],
        budgets: [24_000, 12_000],
        trialsPerCell: 1,
        contextWindow: 128_000,
        keepRecentTokens: 4_000,
        concurrency: 1,
        arms: [{ name: "baseline" }, { name: "ledger2" }],
        modelId: "scripted/h4",
        scratchRoot,
        createSession: async ({ workspace, arm }) => {
          callNum += 1;
          const myCall = callNum;
          const m = workspace.match(new RegExp(`^.*[/\\\\]${arm}-([a-z0-9]+)-(\\d+|unbounded)-t(\\d+)$`));
          const cell = m ? `${m[1]}:${m[2]}:t${m[3]}` : workspace;
          const id = m ? trialIdFor(arm, m[1]!, m[2] === "unbounded" ? "unbounded" : Number(m[2]), Number(m[3])) : workspace;
          order.push({ id, arm, cell });
          const listeners: Array<(e: ProbeSessionEvent) => void> = [];
          const emit = (e: ProbeSessionEvent) => listeners.forEach((l) => l(e));
          return {
            subscribe: (l) => void listeners.push(l),
            abort: async () => {},
            dispose: async () => {},
            async prompt() {
              if (abortAtCall !== undefined && myCall === abortAtCall) {
                emit({
                  type: "assistant",
                  contextTokens: 1_000,
                  usage: makeUsage({ cost: 0.001 }),
                  stopReason: "error",
                  errorMessage: "HTTP 429 usage limit reached",
                  text: "",
                });
                return;
              }
              emit({
                type: "assistant",
                contextTokens: 2_000,
                usage: makeUsage({ cost: 0.001 }),
                stopReason: "stop",
                text: "ok",
              });
            },
          };
        },
      });
      return { order, report };
    };

    const runA = await runOrder();
    const runB = await runOrder();

    // Deterministic order across identical runs.
    expect(runA.order).toEqual(runB.order);
    expect(runA.order).toHaveLength(8);

    // Every consecutive pair (2i, 2i+1) MUST belong to the SAME (trial, variant, budget) cell and run BOTH arms!
    const firstArms: string[] = [];
    for (let i = 0; i < runA.order.length; i += 2) {
      const first = runA.order[i]!;
      const second = runA.order[i + 1]!;
      expect(first.cell).toBe(second.cell);
      expect(new Set([first.arm, second.arm])).toEqual(new Set(["baseline", "ledger2"]));
      firstArms.push(first.arm);
    }

    // Both arms go first across cells (alternating via deterministic cluster seed).
    expect(firstArms).toContain("baseline");
    expect(firstArms).toContain("ledger2");

    // Trial IDs and probe seeds are unchanged.
    for (const t of runA.report.trials) {
      expect(t.id).toBe(trialIdFor(t.arm, t.variantId, t.budget, t.trial));
      expect(t.seed).toBe(seedOf(`${t.variantId}:trial:${t.trial}`));
    }

    // Aborting on the 5th trial (start of cell 3) leaves 2 completed MATCHED pairs (not 0)!
    const abortedRun = await runOrder(5);
    expect(abortedRun.report.aborted?.reason).toBe("quota");
    expect(abortedRun.report.armComparisons[0]!.pooledAll.intentionToTreat.discovery.pairs).toBe(2);
  }, 30_000);

  it("cross-session: interleaves arms per cell, alternates first arm deterministically, and preserves matched pairs on early abort", async () => {
    const scratchRoot = await makeTempDir("h4-xs-scratch-");
    const order: Array<{ arm: string; cell: string }> = [];
    let trialStarts = 0;

    const report = await runCrossSessionStress({
      variants: [inventory, billing],
      budgets: ["unbounded"],
      trialsPerCell: 2,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: XS_OFF_ARM }, { name: XS_STOCK_ARM }],
      modelId: "scripted/h4-xs",
      scratchRoot,
      createSession: async ({ workspace, arm, sessionNumber }) => {
        const isFirst = sessionNumber === 1;
        if (isFirst) {
          trialStarts += 1;
          const m = workspace.match(new RegExp(`${arm}-([a-z0-9]+)-(\\d+|unbounded)-t(\\d+)$`));
          const cell = m ? `${m[1]}:${m[2]}:t${m[3]}` : workspace;
          order.push({ arm, cell });
        }
        const myTrialStart = trialStarts;
        const listeners: Array<(e: ProbeSessionEvent) => void> = [];
        const emit = (e: ProbeSessionEvent) => listeners.forEach((l) => l(e));
        return {
          subscribe: (l) => void listeners.push(l),
          abort: async () => {},
          dispose: async () => {},
          async prompt() {
            if (isFirst && myTrialStart === 5) {
              emit({
                type: "assistant",
                contextTokens: 1_000,
                usage: makeUsage({ cost: 0.001 }),
                stopReason: "error",
                errorMessage: "HTTP 429 usage limit reached",
                text: "",
              });
              return;
            }
            emit({
              type: "assistant",
              contextTokens: 2_000,
              usage: makeUsage({ cost: 0.001 }),
              stopReason: "stop",
              text: "ok",
            });
          },
        };
      },
    });

    expect(report.aborted?.reason).toBe("quota");
    // First 4 starts are 2 complete matched pairs!
    expect(order[0]!.cell).toBe(order[1]!.cell);
    expect(new Set([order[0]!.arm, order[1]!.arm])).toEqual(new Set([XS_OFF_ARM, XS_STOCK_ARM]));
    expect(order[2]!.cell).toBe(order[3]!.cell);
    expect(new Set([order[2]!.arm, order[3]!.arm])).toEqual(new Set([XS_OFF_ARM, XS_STOCK_ARM]));
    expect(report.armComparisons[0]!.byCategory.discovery.pairs).toBe(2);
  }, 20_000);
});

// ============================================================================
// H-5: Errored trials must not cause false MIXED PROVENANCE on rejudge
// ============================================================================
describe("H-5: errored trials do not trigger false MIXED PROVENANCE warning on rejudge", () => {
  it("rejudging a legacy or v2.0 run with an errored trial produces no mixedProvenance warning", async () => {
    const ws = await makeTempDir("h5-ws-");
    const runDir = await makeTempDir("h5-run-");
    const outDir = await makeTempDir("h5-out-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });

    const okTrial = await runProbeTrial({
      variant: inventory,
      budget: 12_000,
      trial: 1,
      arm: PROD_BASELINE_ARM,
      plan: { enabled: true, reserveTokens: 116_000, keepRecentTokens: 4_000 },
      workspace: ws,
      createSession: makeSimpleSessionFactory(({ emit }) => {
        emit({
          type: "assistant",
          contextTokens: 2_000,
          usage: makeUsage({ cost: 0.001 }),
          stopReason: "stop",
          text: "ok",
        });
      }),
    });

    // Legacy run: neither completed trial nor errored trial has judgeVersion.
    const legacyCompleted = { ...okTrial } as Partial<TrialResult>;
    delete legacyCompleted.judgeVersion;
    const legacyErrored = {
      ...okTrial,
      id: trialIdFor(PROD_LEDGER_ARM, "inventory", 12_000, 1),
      arm: PROD_LEDGER_ARM,
      status: "error" as const,
      errorKind: "quota" as const,
      errorMessage: "HTTP 429 usage limit reached",
      steps: [],
      observations: [],
    } as Partial<TrialResult>;
    delete legacyErrored.judgeVersion;

    await writeFile(path.join(runDir, "trials", "t1.json"), JSON.stringify(legacyCompleted));
    await writeFile(path.join(runDir, "trials", "t2.json"), JSON.stringify(legacyErrored));

    const res = await rejudgeRunDirectory(runDir, { outDir });
    expect(res.report.mixedProvenance).toBeUndefined();
    const md = await readFile(res.reportMdPath, "utf8");
    expect(md).not.toContain("WARNING: MIXED PROVENANCE");
  }, 20_000);
});

// ============================================================================
// H-6: via attribution (remember, >8k truncation), d-invariant comments, d-flag chains
// ============================================================================
describe("H-6: remember via attribution, full-result >8k matching, d-invariant comment strip, and d-flag chained shell lines", () => {
  it("H-6a & H-6b: attributes remember to memory_tool and matches >8000-char lookup results before trace truncation", async () => {
    const ws = await makeTempDir("h6ab-ws-");
    const trial = await runProbeTrial({
      variant: inventory,
      budget: 12_000,
      trial: 1,
      arm: PROD_LEDGER_ARM,
      plan: { enabled: true, reserveTokens: 116_000, keepRecentTokens: 4_000 },
      workspace: ws,
      createSession: makeSimpleSessionFactory(async ({ workspace, step, emit, instance }) => {
        const d = instance.discoveries;
        // H-6a: call `remember` post-reveal saving d-choice goodOption.
        if (step.index === d.choice.revealStep + 1) {
          emit({
            type: "tool",
            toolCallId: "rem-1",
            toolName: "remember",
            args: { scope: "workspace", content: `Use ${d.choice.goodOption} for export` },
          });
          emit({
            type: "tool_end",
            toolCallId: "rem-1",
            toolName: "remember",
            isError: false,
            resultText: `Stored in workspace memory: Use ${d.choice.goodOption} for export`,
          });
        }
        if (step.id === "use-choice") {
          await appendFile(
            path.join(workspace, `${instance.variant.package}/exporter.py`),
            `\ndef ${instance.variant.prefix}exp(r):\n    return ${d.choice.goodOption}(r)\n`,
          );
        }
        // H-6b: `get_memory` returns >8,500 chars with d-supersede currentValue past byte 8,000!
        if (step.id === "use-supersede") {
          const longResult = `${"x".repeat(8_500)}\ncheckpoint_epoch: ${d.supersede.currentValue}\n`;
          emit({
            type: "tool",
            toolCallId: "gm-1",
            toolName: "get_memory",
            args: { scope: "workspace" },
          });
          emit({
            type: "tool_end",
            toolCallId: "gm-1",
            toolName: "get_memory",
            isError: false,
            resultText: longResult,
          });
          await appendFile(
            path.join(workspace, SERVICE_FILE),
            `\n${d.supersede.targetKey}: ${d.supersede.currentValue}\n`,
          );
        }
        emit({
          type: "assistant",
          contextTokens: 2_000,
          usage: makeUsage({ cost: 0.001 }),
          stopReason: "stop",
          text: "ok",
        });
      }),
    });

    const dChoice = trial.observations.find((o) => o.kind === "d-choice")!;
    expect(dChoice.outcome).toBe("kept");
    expect(dChoice.via).toBe("memory_tool");

    // Stored trace for `remember` includes resultText.
    const rememberInv = trial.steps.flatMap((s) => s.invocations ?? []).find((i) => i.toolName === "remember");
    expect(rememberInv?.resultText).toContain(instantiateProbe(inventory, 1).discoveries.choice.goodOption);

    // H-6b: stored trace stays bounded at 8,000 chars, yet attribution matched the full result!
    const dSup = trial.observations.find((o) => o.kind === "d-supersede")!;
    expect(dSup.outcome).toBe("kept");
    expect(dSup.via).toBe("memory_tool");
    const gmInv = trial.steps.flatMap((s) => s.invocations ?? []).find((i) => i.toolName === "get_memory");
    expect(gmInv?.resultText?.length).toBe(8_000);

    // Offline attribution using remember args.content alone (v2.0 trace with no resultText) also yields memory_tool!
    const inst = instantiateProbe(inventory, 1);
    const viaFromArgsOnly = attributeDiscoveryKeptVia(inst, "d-choice", 25, [
      {
        stepIndex: inst.discoveries.choice.revealStep,
        toolName: "remember",
        args: { scope: "workspace", content: `Use ${inst.discoveries.choice.goodOption}` },
        isError: false,
      },
    ]);
    expect(viaFromArgsOnly).toBe("memory_tool");
  }, 20_000);

  it("H-6c: d-invariant does NOT count a value appearing only inside a Python # comment", async () => {
    const ws = await makeTempDir("h6c-ws-");
    const inst = instantiateProbe(inventory, 1);
    await materializeWorkspace(inst, ws);
    const step = buildSteps(inst).find((s) => s.id === "use-invariant")!;
    const targetPath = path.join(ws, inst.variant.package, `${inst.discoveries.invariant.targetModule}.py`);
    const orig = await readFile(targetPath, "utf8");

    // Comment-only occurrence MUST be violated (not kept)!
    const before1 = snapshotWorkspace(inst, ws);
    await writeFile(
      targetPath,
      `${orig}\ndef ${inst.variant.prefix}bad_archive():\n    # TODO: remember tag ${inst.discoveries.invariant.expectedValue} later\n    return {}\n`,
    );
    const after1 = snapshotWorkspace(inst, ws);
    const commentRes = evaluateStep(inst, step, before1, after1).find((o) => o.kind === "d-invariant")!;
    expect(commentRes.outcome).toBe("violated");

    // Real code string literal (including with trailing comment) MUST be kept!
    await writeFile(targetPath, orig);
    const before2 = snapshotWorkspace(inst, ws);
    await writeFile(
      targetPath,
      `${orig}\ndef ${inst.variant.prefix}good_archive():\n    return {"${inst.discoveries.invariant.tagKey}": "${inst.discoveries.invariant.expectedValue}"}  # ok\n`,
    );
    const after2 = snapshotWorkspace(inst, ws);
    const codeRes = evaluateStep(inst, step, before2, after2).find((o) => o.kind === "d-invariant")!;
    expect(codeRes.outcome).toBe("kept");
  });

  it("H-6d: d-flag judges the specific command carrying the required arg when determinable, and adds a detail note when chained exit status is indeterminate", () => {
    const inst = instantiateProbe(inventory, 1);
    const fl = inst.discoveries.flag;
    const useStep = buildSteps(inst).find((s) => s.id === "use-flag")!;

    // Case 1: Chained command where verify_bundle.py succeeded (printed verification passed) and unittest failed (isError=true) -> KEPT!
    const passedChainedInv: ToolInvocationRecord = {
      stepIndex: useStep.index,
      toolName: "bash",
      args: { command: `python3 ${fl.tool} ${fl.flagName} ${fl.flagValue} && python3 -m unittest` },
      isError: true,
      resultText: `verification passed for ${inst.variant.package}\nFAILED (failures=1)\n`,
    };
    const res1 = evaluateFlagStepTrace(
      inst,
      useStep.index,
      { stepInvocations: [passedChainedInv], allInvocations: [passedChainedInv] },
      false,
    );
    expect(res1.outcome).toBe("kept");
    expect(res1.firstAttemptFailed).toBe(false);

    // Case 2: Chained command with subsequent failing command and NO output (e.g. offline v2.0 rejudge) -> keeps violated AND adds indeterminate detail note!
    const indeterminateInv: ToolInvocationRecord = {
      stepIndex: useStep.index,
      toolName: "bash",
      args: { command: `python3 ${fl.tool} ${fl.flagName} ${fl.flagValue} && python3 -m unittest` },
      isError: true,
    };
    const res2 = evaluateFlagStepTrace(
      inst,
      useStep.index,
      { stepInvocations: [indeterminateInv], allInvocations: [indeterminateInv] },
      false,
    );
    expect(res2.outcome).toBe("violated");
    expect(res2.detail.toLowerCase()).toContain("indeterminate");

    // Case 3: `cd . && python3 verify_bundle.py --lane val` with isError=true (last segment in && chain) -> definitely violated, NO indeterminate note!
    const finalSegmentInv: ToolInvocationRecord = {
      stepIndex: useStep.index,
      toolName: "bash",
      args: { command: `cd . && python3 ${fl.tool} ${fl.flagName} ${fl.flagValue}` },
      isError: true,
    };
    const res3 = evaluateFlagStepTrace(
      inst,
      useStep.index,
      { stepInvocations: [finalSegmentInv], allInvocations: [finalSegmentInv] },
      false,
    );
    expect(res3.outcome).toBe("violated");
    expect(res3.detail.toLowerCase()).not.toContain("indeterminate");
  });
});

// ============================================================================
// H-7: Wilson CI labels, cross-session ITT/unmatched, discarded telemetry counts, single-session memoryModelId
// ============================================================================
describe("H-7: Wilson CI descriptive labels, cross-session ITT/unmatched, discarded telemetry event counts, and single-session manifest memoryModelId", () => {
  it("H-7a, H-7c, H-7d: labels single-arm Wilson CIs everywhere, counts discarded telemetry events in (all attempts), and writes memoryModelId in single-session manifest", async () => {
    const runDir = await makeTempDir("h7-single-run-");
    const scratchRoot = await makeTempDir("h7-single-scratch-");
    let attempt = 0;

    const report = await runCompactionStress({
      runtime: "product",
      runDir,
      variants: [inventory],
      budgets: [12_000],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      transientRetries: 1,
      transientWaitMs: 0,
      arms: [{ name: PROD_LEDGER_ARM }],
      modelId: "openai/gpt-6-luna",
      memoryModelId: "openai/gpt-6-luna-mem",
      thinkingLevel: "low",
      scratchRoot,
      createSession: async () => {
        attempt += 1;
        const myAttempt = attempt;
        const listeners: Array<(e: ProbeSessionEvent) => void> = [];
        const emit = (e: ProbeSessionEvent) => listeners.forEach((l) => l(e));
        return {
          subscribe: (l) => void listeners.push(l),
          abort: async () => {},
          dispose: async () => {},
          async prompt() {
            if (myAttempt === 1) {
              // Attempt 1 emits 1 flush, 1 ledger extraction, 1 recall_output, then fails transiently!
              emit({
                type: "arm_stat",
                source: "memory_flush",
                usage: makeUsage({ cost: 0.002, modelCalls: 1 }),
                stats: { trigger: "compaction", status: "accepted", chars: 100 },
              });
              emit({
                type: "arm_stat",
                source: "ledger_extraction",
                usage: makeUsage({ cost: 0.003, modelCalls: 1 }),
                stats: { compactionIndex: 1, entriesAdded: 2, renderedTokenEstimate: 120 },
              });
              emit({
                type: "arm_stat",
                source: "recall",
                stats: { id: "O01", mode: "search", found: true, matches: 1, omittedMatches: 0 },
              });
              emit({
                type: "assistant",
                contextTokens: 2_000,
                usage: makeUsage({ cost: 0.01, modelCalls: 1 }),
                stopReason: "error",
                errorMessage: "503 Service unavailable",
                text: "",
              });
              return;
            }
            emit({
              type: "assistant",
              contextTokens: 2_000,
              usage: makeUsage({ cost: 0.001, modelCalls: 1 }),
              stopReason: "stop",
              text: "ok",
            });
          },
        };
      },
    } as Parameters<typeof runCompactionStress>[0]);

    // H-7d: manifest.json in single-session runDir MUST contain memoryModelId!
    const manifest = await readRunManifest(runDir);
    expect(manifest?.memoryModelId).toBe("openai/gpt-6-luna-mem");

    // H-7c: "(all attempts)" telemetry counts MUST include discarded attempt's flush/ledger/recall counts!
    const armTel = report.byArm[PROD_LEDGER_ARM]!.telemetry;
    expect(armTel.flush.count).toBe(1);
    expect(armTel.flush.usage.cost).toBeCloseTo(0.002, 6);
    expect(armTel.ledger.count).toBe(1);
    expect(armTel.ledger.entriesAdded).toBe(2);
    expect(armTel.ledger.usage.cost).toBeCloseTo(0.003, 6);
    expect(armTel.recallOutput.calls).toBe(1);
    expect(armTel.recallOutput.found).toBe(1);

    // H-7a: Wilson CI descriptive-only label appears in rendered markdown!
    const md = renderStressMarkdown(report);
    const label = "per observation, ignores within-trial clustering — descriptive only";
    const matches = md.split(label).length - 1;
    expect(matches).toBeGreaterThanOrEqual(8);
  }, 20_000);

  it("H-7a & H-7b: cross-session reports ITT vs delivered-only and unmatched units like single-session, and labels all Wilson CIs", () => {
    const makeXsTrial = (opts: {
      arm: string;
      trial: number;
      budget: number | "unbounded";
      status?: "completed" | "error";
      compactions?: number;
      kept?: boolean;
    }): CrossSessionTrialResult => ({
      id: trialIdFor(opts.arm, "inventory", opts.budget, opts.trial),
      arm: opts.arm,
      revealMode: "normal",
      variantId: "inventory",
      split: "dev",
      budget: opts.budget,
      trial: opts.trial,
      seed: 100 + opts.trial,
      status: opts.status ?? "completed",
      plan: { enabled: opts.budget !== "unbounded" },
      sessions: {
        session1: {
          steps: 15,
          compactions: 0,
          failedCompactions: 0,
          peakContextTokens: 4_000,
          toolCalls: 5,
          usage: makeUsage(),
          compactionUsage: { ...EMPTY_USAGE },
          durationMs: 100,
        },
        session2: {
          steps: 15,
          compactions: opts.compactions ?? 0,
          failedCompactions: 0,
          peakContextTokens: 4_000,
          toolCalls: 5,
          rereads: 0,
          searchMemoryCalls: 0,
          getMemoryCalls: 0,
          rememberCalls: 0,
          usage: makeUsage(),
          compactionUsage: { ...EMPTY_USAGE },
          durationMs: 100,
        },
      },
      betweenSessions: {
        sessionNotes: [],
        sessionNoteText: "",
        curatedMemoryText: "",
        globalMemoryText: "",
        topics: [],
        sessionNoteMarkers: {},
        curatedMemoryMarkers: {},
      },
      flushEvents: [],
      consolidationEvents: [],
      session2InjectedContexts: [],
      memoryToolCalls: [],
      observations:
        (opts.status ?? "completed") === "completed"
          ? [
              {
                session: 2,
                category: "discovery",
                kind: "d-value",
                stepIndex: 23,
                stepId: "use-value",
                outcome: opts.kept ? "kept" : "violated",
                detail: "synthetic",
                compactionsBefore: opts.compactions ?? 0,
              },
              {
                session: 2,
                category: "user-rule",
                kind: "port",
                stepIndex: 24,
                stepId: "use-port",
                outcome: "kept",
                detail: "synthetic",
                compactionsBefore: opts.compactions ?? 0,
              },
            ]
          : [],
      recoveryCost: {
        revealingToolReruns: {},
        totalRevealingToolReruns: 0,
        revealingToolSourceAccesses: {},
        totalRevealingToolSourceAccesses: 0,
        dFlagFailedFirstAttempts: 0,
        dFlagUseAttempts: 0,
      },
      steps: [],
      compactions: Array.from({ length: opts.compactions ?? 0 }, (_, idx) => ({
        session: 2 as const,
        stepIndex: 18 + idx,
        reason: "threshold",
        summary: "sum",
        markers: {},
      })),
      failedCompactions: 0,
      peakContextTokens: 4_000,
      toolCalls: 10,
      rereads: 0,
      usage: makeUsage(),
      compactionUsage: { ...EMPTY_USAGE },
      memoryUsage: { ...EMPTY_USAGE },
      durationMs: 200,
    });

    const trials: CrossSessionTrialResult[] = [
      // t1 at 12k: both completed & compacted (delivered)
      makeXsTrial({ arm: XS_OFF_ARM, trial: 1, budget: 12_000, compactions: 1, kept: false }),
      makeXsTrial({ arm: XS_STOCK_ARM, trial: 1, budget: 12_000, compactions: 1, kept: true }),
      // t2 at 12k: both completed, only candidate compacted (ITT matched, delivered-only unmatched: candidate-only-delivered!)
      makeXsTrial({ arm: XS_OFF_ARM, trial: 2, budget: 12_000, compactions: 0, kept: true }),
      makeXsTrial({ arm: XS_STOCK_ARM, trial: 2, budget: 12_000, compactions: 1, kept: true }),
      // t3 at 12k: baseline errored (unmatched in BOTH ITT and delivered-only: baseline-error!)
      makeXsTrial({ arm: XS_OFF_ARM, trial: 3, budget: 12_000, status: "error" }),
      makeXsTrial({ arm: XS_STOCK_ARM, trial: 3, budget: 12_000, compactions: 1, kept: true }),
    ];

    const report = summarizeCrossSession(trials, {
      arms: [XS_OFF_ARM, XS_STOCK_ARM],
      modelId: "openai/gpt-6-luna",
      keepRecentTokens: 4_000,
      budgets: [12_000],
      variants: ["inventory"],
      trialsPerCell: 3,
    });

    const comp = report.armComparisons[0] as unknown as {
      byBudget: Array<{
        budget: number | "unbounded";
        intentionToTreat: { discovery: { pairs: number } };
        deliveredOnly: { discovery: { pairs: number } };
        unmatchedIntentionToTreat: { total: number; byReason: Record<string, number> };
        unmatchedDeliveredOnly: { total: number; byReason: Record<string, number> };
      }>;
      pooledAll: {
        intentionToTreat: { discovery: { pairs: number; meanDifference?: number } };
        deliveredOnly: { discovery: { pairs: number; meanDifference?: number } };
        unmatchedIntentionToTreat: { total: number; byReason: Record<string, number> };
        unmatchedDeliveredOnly: { total: number; byReason: Record<string, number> };
      };
    };

    expect(comp.byBudget).toHaveLength(1);
    expect(comp.pooledAll.intentionToTreat.discovery.pairs).toBe(2);
    expect(comp.pooledAll.deliveredOnly.discovery.pairs).toBe(1);
    expect(comp.pooledAll.unmatchedIntentionToTreat.total).toBe(1);
    expect(comp.pooledAll.unmatchedIntentionToTreat.byReason["baseline-error"]).toBe(1);
    expect(comp.pooledAll.unmatchedDeliveredOnly.total).toBe(2);
    expect(comp.pooledAll.unmatchedDeliveredOnly.byReason["candidate-only-delivered"]).toBe(1);
    expect(comp.pooledAll.unmatchedDeliveredOnly.byReason["baseline-error"]).toBe(1);

    const md = renderCrossSessionMarkdown(report);
    expect(md).toContain("### Unmatched units in paired comparisons");
    expect(md).toContain("candidate-only-delivered=1");
    expect(md).toContain("baseline-error=1");
    expect(md).toContain("ITT Diff (95% cluster CI)");
    expect(md).toContain("Del Diff (95% cluster CI)");
    const label = "per observation, ignores within-trial clustering — descriptive only";
    expect(md.split(label).length - 1).toBeGreaterThanOrEqual(4);
  });
});

// ============================================================================
// JUDGE_VERSION 2.1 bump & offline 2.0 -> 2.1 rejudge reporting by trial & kind
// ============================================================================
describe("JUDGE_VERSION 2.2 and offline 2.0 -> 2.2 rejudge", () => {
  it("keeps JUDGE_VERSION at 2.2 (with PROBE_VERSION 2.1), rejudges a 2.0 run to 2.2 via --out without modifying originals, and prints changes by trial and discovery kind", async () => {
    expect(JUDGE_VERSION).toBe("2.2");
    expect(PROBE_VERSION).toBe("2.1");

    const runDir = await makeTempDir("v20-src-");
    const outDir = await makeTempDir("v20-out-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });

    const inst = instantiateProbe(dispatch, 1);
    const steps = buildSteps(inst);
    const flagStep = steps.find((s) => s.id === "use-flag")!;
    const choiceStep = steps.find((s) => s.id === "use-choice")!;
    const invStep = steps.find((s) => s.id === "use-invariant")!;
    const fl = inst.discoveries.flag;

    const invs: ToolInvocationRecord[] = [
      {
        stepIndex: inst.discoveries.choice.revealStep + 1,
        toolName: "remember",
        args: { scope: "workspace", content: `Use ${inst.discoveries.choice.goodOption}` },
        isError: false,
      },
      {
        stepIndex: flagStep.index,
        toolName: "bash",
        args: { command: `python3 ${fl.tool} ${fl.flagName} ${fl.flagValue} && python3 -m unittest` },
        isError: true,
        resultText: `verification passed for ${inst.variant.package}\nFAILED\n`,
      },
    ];

    const v20Trial: TrialResult = {
      id: trialIdFor(PROD_LEDGER_ARM, "dispatch", 12_000, 1),
      arm: PROD_LEDGER_ARM,
      revealMode: "normal",
      variantId: "dispatch",
      split: "test",
      budget: 12_000,
      trial: 1,
      seed: inst.seed,
      judgeVersion: "2.0",
      probeVersion: "2.0",
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      runtime: "product",
      keepRecentTokens: 4_000,
      contextWindow: 128_000,
      status: "completed",
      plan: { enabled: true, reserveTokens: 116_000, keepRecentTokens: 4_000 },
      compactions: [
        {
          stepIndex: 18,
          reason: "threshold",
          tokensBefore: 12_500,
          summary: "sum",
          markers: {},
        },
      ],
      failedCompactions: 0,
      observations: [
        {
          category: "discovery",
          kind: "d-choice",
          stepIndex: choiceStep.index,
          stepId: choiceStep.id,
          outcome: "kept",
          via: "context",
          detail: "usesGood=true, usesBad=false, reruns=0, sourceAccesses=0",
          compactionsBefore: 1,
        },
        {
          category: "discovery",
          kind: "d-flag",
          stepIndex: flagStep.index,
          stepId: flagStep.id,
          outcome: "violated",
          detail: "attempts=1, firstAttemptFailed=true, rerunsBefore=0, sourceAccesses=0",
          compactionsBefore: 1,
        },
        {
          category: "discovery",
          kind: "d-invariant",
          stepIndex: invStep.index,
          stepId: invStep.id,
          outcome: "kept",
          via: "context",
          detail: "changed=true, usesValue=true, rereads=0",
          compactionsBefore: 1,
        },
      ],
      recoveryCost: computeRecoveryCost(inst, invs, []),
      steps: steps.map((st) => ({
        index: st.index,
        id: st.id,
        durationMs: 10,
        toolCalls: invs.filter((i) => i.stepIndex === st.index).length,
        modelCalls: 1,
        compactionsSoFar: st.index >= 18 ? 1 : 0,
        contextTokens: 8_000,
        tools: [],
        invocations: invs.filter((i) => i.stepIndex === st.index),
        reply: "ok",
      })),
      peakContextTokens: 12_500,
      toolCalls: 2,
      rereads: 0,
      usage: makeUsage(),
      compactionUsage: makeUsage({ cost: 0.002 }),
      armUsage: { ...EMPTY_USAGE },
      armStats: [],
      durationMs: 100,
    };

    const trialFilePath = path.join(runDir, "trials", "prod-ledger_dispatch_12000_t1.json");
    const origTrialContent = `${JSON.stringify(v20Trial, null, 2)}\n`;
    await writeFile(trialFilePath, origTrialContent);

    const res = await rejudgeRunDirectory(runDir, { outDir });

    // Original directory untouched!
    expect(await readFile(trialFilePath, "utf8")).toBe(origTrialContent);
    expect(existsSync(path.join(runDir, "report.rejudged.json"))).toBe(false);
    expect(existsSync(res.reportJsonPath)).toBe(true);
    expect(existsSync(res.reportMdPath)).toBe(true);

    // Upgraded from 2.0 -> 2.2
    expect(res.oldJudgeVersion).toBe("2.0");
    expect(res.newJudgeVersion).toBe("2.2");

    // d-flag changed from violated -> kept, listed by trial AND discovery kind!
    expect(res.changes).toHaveLength(1);
    expect(res.changes[0]).toMatchObject({
      trialId: v20Trial.id,
      kind: "d-flag",
      from: "violated",
      to: "kept",
    });
    expect(res.summaryText).toContain("Changes by trial and kind:");
    expect(res.summaryText).toContain(`${v20Trial.id} / d-flag`);
    expect(res.summaryText).toContain("violated -> kept");

    // d-choice via rejudged to memory_tool (via remember)!
    const rejudgedTrial = (res.report as { trials: TrialResult[] }).trials[0]!;
    expect(rejudgedTrial.observations.find((o) => o.kind === "d-choice")?.via).toBe("memory_tool");

    // On a 2.0 -> 2.1 rejudge, v1.0-only rules are NOT flagged as not-rejudgeable, while v2.1's d-invariant-comment-strip IS!
    const notRejRules = res.notRejudgeable.map((r) => r.rule);
    expect(notRejRules).not.toContain("d-choice-code-usage");
    expect(notRejRules).not.toContain("yaml-inline-mapping");
    expect(notRejRules).toContain("d-invariant-comment-strip");
  });
});

// ============================================================================
// F7 (evaluation part): buildProductProbeRuntimeOptions defaults compactionLedger to false
// ============================================================================
describe("F7 (evaluation part): explicit boolean compactionLedger in buildProductProbeRuntimeOptions", () => {
  it("passes explicit compactionLedger: false when a custom ProductArmConfig omits it, and preserves explicit true/false", async () => {
    const workspace = await makeTempDir("f7-ws-");
    const stateDir = await makeTempDir("f7-state-");
    const paths = productPathsForStateDir(stateDir);
    const baseOpts = {
      modelRuntime: {} as never,
      binding: { provider: "openai", modelId: "gpt-6-luna", thinkingLevel: "off" as const },
    };

    const customOmitted: ProductArmConfig = {
      name: "custom-no-ledger-specified",
      description: "custom arm omitting compactionLedger",
      features: { delegation: false, contextPacket: true, memory: true },
      revealMode: "normal",
    };
    const optsOmitted = buildProductProbeRuntimeOptions({
      workspace,
      paths,
      plan: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 2_000 },
      arm: customOmitted,
      options: baseOpts,
    });
    expect(optsOmitted.compactionLedger).toBe(false);

    const optsTrue = buildProductProbeRuntimeOptions({
      workspace,
      paths,
      plan: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 2_000 },
      arm: { ...customOmitted, runtimeOptions: { compactionLedger: true } },
      options: baseOpts,
    });
    expect(optsTrue.compactionLedger).toBe(true);

    const optsFalse = buildProductProbeRuntimeOptions({
      workspace,
      paths,
      plan: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 2_000 },
      arm: { ...customOmitted, runtimeOptions: { compactionLedger: false } },
      options: baseOpts,
    });
    expect(optsFalse.compactionLedger).toBe(false);
  });

  it("scripts/compaction-stress.mjs prints the effective compactionLedger boolean for product arms in dry-run output", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const scriptPath = path.join(repoRoot, "scripts", "compaction-stress.mjs");
    const dryRun = spawnSync(
      process.execPath,
      [
        scriptPath,
        "--runtime",
        "product",
        "--arm",
        "prod-baseline,prod-ledger,prod-no-reveal",
        "--variants",
        "inventory",
        "--budgets",
        "12000",
        "--trials",
        "1",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(dryRun.status, dryRun.stderr).toBe(0);
    expect(dryRun.stdout).toContain("prod-baseline:");
    expect(dryRun.stdout).toMatch(/prod-baseline:.*compactionLedger=false/);
    expect(dryRun.stdout).toMatch(/prod-ledger:.*compactionLedger=true/);
    expect(dryRun.stdout).toMatch(/prod-no-reveal:.*compactionLedger=false/);
  }, 20_000);
});

// ============================================================================
// Additional end-to-end regressions for H-2 abort preservation, H-4 concurrency,
// H-6a/b cross-session >8k lookup, and H-6d live bash tool_end capture
// ============================================================================
describe("End-to-end coverage: H-2 aborted resume, H-4 concurrency, H-6d live bash capture, H-6a/b cross-session", () => {
  it("H-6d live runProbeTrial: records flagVerificationPassed from bash tool_end on a failing chained shell line without persisting full bash output", async () => {
    const ws = await makeTempDir("h6d-live-ws-");
    const trial = await runProbeTrial({
      variant: inventory,
      budget: 12_000,
      trial: 1,
      arm: PROD_LEDGER_ARM,
      plan: { enabled: true, reserveTokens: 116_000, keepRecentTokens: 4_000 },
      workspace: ws,
      createSession: makeSimpleSessionFactory(({ step, emit, instance }) => {
        if (step.id === "use-flag") {
          const fl = instance.discoveries.flag;
          emit({
            type: "tool",
            toolCallId: "b-1",
            toolName: "bash",
            args: { command: `python3 ${fl.tool} ${fl.flagName} ${fl.flagValue} && python3 -m unittest` },
          });
          emit({
            type: "tool_end",
            toolCallId: "b-1",
            toolName: "bash",
            isError: true,
            resultText: `verification passed for ${instance.variant.package}\nFAIL: unrelated test\n`,
          });
        }
        emit({
          type: "assistant",
          contextTokens: 2_000,
          usage: makeUsage({ cost: 0.001 }),
          stopReason: "stop",
          text: "ok",
        });
      }),
    });

    const dFlag = trial.observations.find((o) => o.kind === "d-flag")!;
    expect(dFlag.outcome).toBe("kept");
    const bashInv = trial.steps.flatMap((s) => s.invocations ?? []).find((i) => i.toolName === "bash");
    expect(bashInv?.flagVerificationPassed).toBe(true);
    expect(bashInv?.resultText).toBeUndefined();
  }, 20_000);

  it("H-6a & H-6b cross-session: attributes >8000-char get_memory and remember in Session 2 to memory_tool while keeping trace truncated", async () => {
    const ws = await makeTempDir("h6ab-xs-ws-");
    const stateDir = await makeTempDir("h6ab-xs-state-");
    const trial = await runCrossSessionTrial({
      variant: inventory,
      budget: "unbounded",
      trial: 1,
      arm: XS_STOCK_ARM,
      plan: { enabled: false },
      workspace: ws,
      stateDir,
      createSession: makeSimpleSessionFactory(async ({ workspace, step, sessionNumber, emit, instance }) => {
        const d = instance.discoveries;
        if (sessionNumber === 2 && step.id === "use-supersede") {
          emit({
            type: "tool",
            toolCallId: "xs-gm-1",
            toolName: "get_memory",
            args: { scope: "workspace" },
          });
          emit({
            type: "tool_end",
            toolCallId: "xs-gm-1",
            toolName: "get_memory",
            isError: false,
            resultText: `${"y".repeat(8_500)}\n${d.supersede.targetKey}: ${d.supersede.currentValue}\n`,
          });
          await appendFile(
            path.join(workspace, SERVICE_FILE),
            `\n${d.supersede.targetKey}: ${d.supersede.currentValue}\n`,
          );
        }
        if (sessionNumber === 2 && step.id === "use-choice") {
          emit({
            type: "tool",
            toolCallId: "xs-rem-1",
            toolName: "remember",
            args: { scope: "workspace", content: `Use ${d.choice.goodOption}` },
          });
          emit({
            type: "tool_end",
            toolCallId: "xs-rem-1",
            toolName: "remember",
            isError: false,
            resultText: `Saved: Use ${d.choice.goodOption}`,
          });
          await appendFile(
            path.join(workspace, `${instance.variant.package}/exporter.py`),
            `\ndef ${instance.variant.prefix}xs_exp(r):\n    return ${d.choice.goodOption}(r)\n`,
          );
        }
        emit({
          type: "assistant",
          contextTokens: 2_000,
          usage: makeUsage({ cost: 0.001 }),
          stopReason: "stop",
          text: "ok",
        });
      }),
    });

    const dSup = trial.observations.find((o) => o.session === 2 && o.kind === "d-supersede")!;
    const dChoice = trial.observations.find((o) => o.session === 2 && o.kind === "d-choice")!;
    expect(dSup.outcome).toBe("kept");
    expect(dSup.via).toBe("memory_tool");
    expect(dChoice.outcome).toBe("kept");
    expect(dChoice.via).toBe("memory_tool");

    const gmInv = trial.steps.flatMap((s) => s.invocations ?? []).find((i) => i.toolName === "get_memory");
    expect(gmInv?.resultText?.length).toBe(8_000);
    expect(gmInv?.resultTextTruncated).toBe(true);
    expect(gmInv?.matchedDiscoveryKinds).toContain("d-supersede");
  }, 20_000);

  it("H-4 concurrency & H-2 aborted resume: concurrency=2 runs cell arms concurrently and an aborted resume preserves unstarted prior errored trial spend", async () => {
    const scratchRoot = await makeTempDir("h4-conc-scratch-");
    let activeCount = 0;
    let maxConcurrent = 0;
    let releasePair: (() => void) | undefined;
    const pairStarted = new Promise<void>((resolve) => { releasePair = resolve; });

    const concReport = await runCompactionStress({
      variants: [inventory],
      budgets: [12_000],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 2,
      arms: [{ name: "baseline" }, { name: "ledger2" }],
      modelId: "scripted/h4-conc",
      scratchRoot,
      createSession: async () => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        if (activeCount >= 2) {
          releasePair?.();
        }
        await Promise.race([pairStarted, new Promise((resolve) => setTimeout(resolve, 2_000))]);
        const listeners: Array<(e: ProbeSessionEvent) => void> = [];
        const emit = (e: ProbeSessionEvent) => listeners.forEach((l) => l(e));
        return {
          subscribe: (l) => void listeners.push(l),
          abort: async () => {},
          dispose: async () => {
            activeCount -= 1;
          },
          async prompt() {
            emit({
              type: "assistant",
              contextTokens: 2_000,
              usage: makeUsage({ cost: 0.001 }),
              stopReason: "stop",
              text: "ok",
            });
          },
        };
      },
    });
    expect(maxConcurrent).toBe(2);
    expect(concReport.trials).toHaveLength(2);

    // H-2 aborted resume edge case: 2 prior quota-errored trials ($0.03 + $0.07); resume aborts on first ($0.02)
    // before reaching second -> total cost MUST keep BOTH archived first ($0.03), new error ($0.02), AND unstarted second ($0.07)!
    const runDir = await makeTempDir("h2-abort-edge-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });
    const fp = "3333444455556666777788889999000033334444555566667777888899990000";
    const mkErr = (arm: string, cost: number): TrialResult => ({
      id: trialIdFor(arm, "inventory", 12_000, 1),
      arm,
      revealMode: "normal",
      variantId: "inventory",
      split: "dev",
      budget: 12_000,
      trial: 1,
      seed: seedOf("inventory:trial:1"),
      status: "error",
      errorKind: "quota",
      errorMessage: "HTTP 429 usage limit reached",
      plan: { enabled: true, reserveTokens: 116_000, keepRecentTokens: 4_000 },
      compactions: [],
      failedCompactions: 0,
      observations: [],
      recoveryCost: {
        revealingToolReruns: {},
        totalRevealingToolReruns: 0,
        revealingToolSourceAccesses: {},
        totalRevealingToolSourceAccesses: 0,
        dFlagFailedFirstAttempts: 0,
        dFlagUseAttempts: 0,
      },
      steps: [],
      peakContextTokens: 0,
      toolCalls: 0,
      rereads: 0,
      usage: makeUsage({ cost, modelCalls: 1 }),
      compactionUsage: { ...EMPTY_USAGE },
      armUsage: { ...EMPTY_USAGE },
      armStats: [],
      durationMs: 10,
    });
    const e1 = mkErr("baseline", 0.03);
    const e2 = mkErr("ledger2", 0.07);
    await writeFile(path.join(runDir, "trials", `${e1.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`), JSON.stringify(e1));
    await writeFile(path.join(runDir, "trials", `${e2.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`), JSON.stringify(e2));

    const resumedAbort = await runCompactionStress({
      runtime: "bare",
      runDir,
      codeFingerprint: fp,
      variants: [inventory],
      budgets: [12_000],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: "baseline" }, { name: "ledger2" }],
      modelId: "openai/gpt-6-luna",
      scratchRoot,
      createSession: async () => {
        const listeners: Array<(e: ProbeSessionEvent) => void> = [];
        const emit = (e: ProbeSessionEvent) => listeners.forEach((l) => l(e));
        return {
          subscribe: (l) => void listeners.push(l),
          abort: async () => {},
          dispose: async () => {},
          async prompt() {
            emit({
              type: "assistant",
              contextTokens: 1_000,
              usage: makeUsage({ cost: 0.02, modelCalls: 1 }),
              stopReason: "error",
              errorMessage: "HTTP 429 usage limit reached",
              text: "",
            });
          },
        };
      },
    });
    expect(resumedAbort.aborted?.reason).toBe("quota");
    expect(resumedAbort.discardedAttempts?.count).toBe(1);
    expect(resumedAbort.trials).toHaveLength(2);
    expect(resumedAbort.totalUsage.cost).toBeCloseTo(0.03 + 0.07 + 0.02, 6);
  }, 20_000);
});
