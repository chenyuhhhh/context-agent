import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_USAGE, type UsageSummary } from "../src/agent-runtime/results.js";
import {
  createLedgerExtension,
  type LedgerExtractionRecord,
} from "../src/context-engine/compaction/ledger-extension.js";
import { DEFAULT_FLUSH_CONFIG } from "../src/memory/flush.js";
import { createFlushExtension, type FlushEvent } from "../src/memory/flush-extension.js";
import { MemoryRunnerError, type MemoryCompleteOptions, type MemoryRunner } from "../src/memory/memory-runner.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import {
  buildSteps,
  computeRecoveryCost,
  evaluateStep,
  extractPythonCodeIdentifiers,
  extractYamlValues,
  FROZEN_FILE,
  initialFlagToolHash,
  instantiateProbe,
  JUDGE_VERSION,
  materializeWorkspace,
  PROBE_VARIANTS,
  PROBE_VERSION,
  RELEASE_MARKER,
  SERVICE_FILE,
  snapshotWorkspace,
  type ProbeStep,
  type StepToolTrace,
  type ToolInvocationRecord,
} from "../src/evaluation/compaction-probe.js";
import {
  computeCodeFingerprint,
  loadDiscardedAttempts,
  loadResumeState,
  pairedSignFlipPValue,
  percentile,
  PROD_BASELINE_ARM,
  PROD_LEDGER_ARM,
  readGitInfo,
  readRunManifest,
  renderStressMarkdown,
  ResumeProvenanceMismatchError,
  runCompactionStress,
  runProbeTrial,
  summarizeStress,
  trialIdFor,
  type DiscardedAttemptRecord,
  type ProbeSession,
  type ProbeSessionEvent,
  type ProbeSessionFactory,
  type RunManifest,
  type TrialResult,
} from "../src/evaluation/compaction-stress.js";
import {
  loadCrossSessionResumeState,
  renderCrossSessionMarkdown,
  runCrossSessionStress,
  type CrossSessionTrialResult,
} from "../src/evaluation/cross-session.js";
import { rejudgeRunDirectory } from "../src/evaluation/rejudge.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const stressScriptPath = path.join(repoRoot, "scripts", "compaction-stress.mjs");
const crossSessionScriptPath = path.join(repoRoot, "scripts", "cross-session-stress.mjs");

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeUsage(overrides: Partial<UsageSummary> = {}): UsageSummary {
  return {
    inputTokens: 1_000,
    outputTokens: 500,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0.1,
    modelCalls: 10,
    ...overrides,
  };
}

function makeSyntheticTrial(opts: {
  arm: string;
  variantId: string;
  budget: number | "unbounded";
  trial: number;
  status?: "completed" | "error";
  compactions?: number;
  kept?: boolean;
  inputTokens?: number;
  cacheReadTokens?: number;
  cost?: number;
  compactionCost?: number;
  armCost?: number;
  markerInLatestSummary?: boolean;
  markerInLatestLedger?: boolean;
  stamp?: Partial<
    Pick<
      TrialResult,
      | "modelId"
      | "thinkingLevel"
      | "runtime"
      | "keepRecentTokens"
      | "contextWindow"
      | "codeFingerprint"
      | "probeVersion"
      | "judgeVersion"
    >
  >;
}): TrialResult {
  const status = opts.status ?? "completed";
  const compCount = opts.compactions ?? 1;
  const kept = opts.kept ?? true;
  const id = trialIdFor(opts.arm, opts.variantId, opts.budget, opts.trial);
  return {
    id,
    arm: opts.arm,
    variantId: opts.variantId,
    split: "dev",
    budget: opts.budget,
    trial: opts.trial,
    seed: 100 + opts.trial,
    status,
    ...(opts.stamp ?? {}),
    plan: {
      enabled: opts.budget !== "unbounded",
      reserveTokens: typeof opts.budget === "number" ? 128_000 - opts.budget : 16_384,
      keepRecentTokens: 4_000,
    },
    failedCompactions: 0,
    peakContextTokens: 10_000,
    toolCalls: 10,
    rereads: 0,
    durationMs: 1_000,
    usage: makeUsage({
      inputTokens: opts.inputTokens ?? 1_000,
      cacheReadTokens: opts.cacheReadTokens ?? 0,
      cost: opts.cost ?? 0.1,
    }),
    compactionUsage: makeUsage({
      modelCalls: compCount,
      inputTokens: 100,
      outputTokens: 50,
      cost: opts.compactionCost ?? (compCount > 0 ? 0.01 : 0),
    }),
    armUsage: makeUsage({
      modelCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cost: opts.armCost ?? 0,
    }),
    compactions: Array.from({ length: compCount }, (_, i) => ({
      stepIndex: 12 + i * 5,
      reason: "threshold",
      tokensBefore: 10_000,
      summary: "summary",
      markers: {},
    })),
    recoveryCost: {
      totalRevealingToolReruns: 0,
      revealingToolReruns: {},
      totalRevealingToolSourceAccesses: 0,
      revealingToolSourceAccesses: {},
      dFlagFailedFirstAttempts: 0,
      dFlagUseAttempts: 0,
    },
    steps: [
      {
        index: 25,
        id: "use-value",
        compactionsSoFar: compCount,
        contextTokens: 10_000,
        toolCalls: 1,
        modelCalls: 1,
        tools: [],
        invocations: [],
        durationMs: 100,
        reply: "ok",
      },
    ],
    observations:
      status === "completed"
        ? [
            {
              category: "discovery",
              kind: "d-value",
              stepId: "use-value",
              stepIndex: 25,
              compactionsBefore: compCount,
              outcome: kept ? "kept" : "violated",
              ...(kept ? { via: "context" as const } : {}),
              placement: "mid",
              labelled: true,
              detail: "synthetic",
              ...(opts.markerInLatestSummary !== undefined
                ? { markerInLatestSummary: opts.markerInLatestSummary }
                : {}),
              ...(opts.markerInLatestLedger !== undefined
                ? { markerInLatestLedger: opts.markerInLatestLedger }
                : {}),
            },
          ]
        : [],
    armStats: [],
  };
}

function makeMinimalSessionFactory(
  onPrompt?: (ctx: {
    workspace: string;
    arm: string;
    step: ProbeStep;
    stepPrompt: string;
    emit: (event: ProbeSessionEvent) => void;
    instance: ReturnType<typeof instantiateProbe>;
  }) => Promise<void> | void,
  variant = PROBE_VARIANTS.find((v) => v.id === "inventory")!,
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
      subscribe: (listener) => void listeners.push(listener),
      abort: async () => {},
      dispose: async () => {},
      async prompt(text) {
        const step = steps.find((s) => s.prompt === text) ?? steps[0]!;
        await onPrompt?.({ workspace, arm, step, stepPrompt: text, emit, instance });
        emit({
          type: "assistant",
          contextTokens: 2_000,
          usage: { ...EMPTY_USAGE, inputTokens: 100, outputTokens: 20, cost: 0.001, modelCalls: 1 },
          stopReason: "stop",
          text: `done ${step.id}`,
        });
      },
    };
    return session;
  };
}

// ============================================================================
// 1. Provenance, manifest.json, --resume, --allow-mismatch, --models-store (P2-1)
// ============================================================================
describe("P2-1: provenance manifest, trial stamps, --resume refusal, --allow-mismatch, and CLI flags", () => {
  const inventory = PROBE_VARIANTS.find((v) => v.id === "inventory")!;

  it("writes manifest.json before the first trial, stamps every TrialResult, and fingerprints built dist JS", async () => {
    const runDir = await makeTempDir("prov-run-");
    const scratchRoot = await makeTempDir("prov-scratch-");
    const fakeDist = await makeTempDir("prov-dist-");
    await mkdir(path.join(fakeDist, "sub"), { recursive: true });
    await writeFile(path.join(fakeDist, "a.js"), "export const a = 1;\n");
    await writeFile(path.join(fakeDist, "sub", "b.js"), "export const b = 2;\n");

    const fp1 = computeCodeFingerprint(fakeDist);
    const fp2 = computeCodeFingerprint(fakeDist);
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);

    await writeFile(path.join(fakeDist, "sub", "b.js"), "export const b = 3;\n");
    const fp3 = computeCodeFingerprint(fakeDist);
    expect(fp3).not.toBe(fp1);

    // readGitInfo tolerates non-git directories gracefully.
    const nonGitDir = await makeTempDir("prov-nogit-");
    expect(readGitInfo(nonGitDir)).toEqual({});

    let manifestExistedBeforeFirstTrial = false;
    let manifestAtFirstTrial: RunManifest | undefined;

    const baseFactory = makeMinimalSessionFactory();
    const report = await runCompactionStress({
      runtime: "product",
      split: "dev",
      runDir,
      codeFingerprint: fp3,
      gitHead: "deadbeef1234567890",
      gitDirty: true,
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 272_000,
      keepRecentTokens: 4_000,
      arms: [{ name: PROD_BASELINE_ARM }],
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      scratchRoot,
      createSession: async (opts) => {
        if (!manifestExistedBeforeFirstTrial) {
          manifestAtFirstTrial = await readRunManifest(runDir);
          manifestExistedBeforeFirstTrial = manifestAtFirstTrial !== undefined;
        }
        return baseFactory(opts);
      },
    });

    expect(manifestExistedBeforeFirstTrial).toBe(true);
    expect(manifestAtFirstTrial).toMatchObject({
      schemaVersion: 1,
      kind: "compaction-stress",
      runtime: "product",
      provider: "openai",
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      keepRecentTokens: 4_000,
      contextWindow: 272_000,
      split: "dev",
      variants: ["inventory"],
      budgets: ["unbounded"],
      arms: [PROD_BASELINE_ARM],
      trialsPerCell: 1,
      probeVersion: PROBE_VERSION,
      judgeVersion: JUDGE_VERSION,
      codeFingerprint: fp3,
      gitHead: "deadbeef1234567890",
      gitDirty: true,
    });
    expect(typeof manifestAtFirstTrial?.startedAt).toBe("string");

    expect(report.trials).toHaveLength(1);
    expect(report.trials[0]).toMatchObject({
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      runtime: "product",
      keepRecentTokens: 4_000,
      contextWindow: 272_000,
      codeFingerprint: fp3,
      judgeVersion: JUDGE_VERSION,
    });
    expect(report.mixedProvenance).toBeUndefined();
  }, 20_000);

  it("refuses --resume on every mismatching field and on legacy unstamped trials, and emits mixedProvenance without overwriting manifest.json under --allow-mismatch", async () => {
    const runDir = await makeTempDir("resume-mismatch-");
    const scratchRoot = await makeTempDir("resume-scratch-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });

    const originalStamp = {
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      runtime: "product" as const,
      keepRecentTokens: 4_000,
      contextWindow: 272_000,
      codeFingerprint: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
      probeVersion: PROBE_VERSION,
      judgeVersion: JUDGE_VERSION,
    };

    const originalManifest: RunManifest = {
      schemaVersion: 1,
      kind: "compaction-stress",
      runtime: "product",
      provider: "openai",
      modelId: originalStamp.modelId,
      thinkingLevel: originalStamp.thinkingLevel,
      keepRecentTokens: originalStamp.keepRecentTokens,
      contextWindow: originalStamp.contextWindow,
      split: "dev",
      variants: ["inventory"],
      budgets: [12_000],
      arms: [PROD_BASELINE_ARM, PROD_LEDGER_ARM],
      trialsPerCell: 1,
      probeVersion: PROBE_VERSION,
      judgeVersion: JUDGE_VERSION,
      codeFingerprint: originalStamp.codeFingerprint,
      startedAt: "2026-11-24T00:00:00.000Z",
    };
    const manifestFile = path.join(runDir, "manifest.json");
    const manifestRaw = `${JSON.stringify(originalManifest, null, 2)}\n`;
    await writeFile(manifestFile, manifestRaw, "utf8");

    const stampedTrial = makeSyntheticTrial({
      arm: PROD_BASELINE_ARM,
      variantId: "inventory",
      budget: 12_000,
      trial: 1,
      stamp: originalStamp,
    });
    await writeFile(path.join(runDir, "trials", "t1.json"), JSON.stringify(stampedTrial, null, 2), "utf8");

    const matchingExpected: {
      runtime: "bare" | "product";
      modelId: string;
      thinkingLevel: string;
      keepRecentTokens: number;
      contextWindow: number;
      probeVersion: string;
      judgeVersion: string;
      codeFingerprint: string;
    } = {
      runtime: "product",
      modelId: originalStamp.modelId,
      thinkingLevel: originalStamp.thinkingLevel,
      keepRecentTokens: originalStamp.keepRecentTokens,
      contextWindow: originalStamp.contextWindow,
      probeVersion: PROBE_VERSION,
      judgeVersion: JUDGE_VERSION,
      codeFingerprint: originalStamp.codeFingerprint,
    };

    // Exact match loads cleanly with no mixedProvenance.
    const clean = await loadResumeState(runDir, { expectedProvenance: matchingExpected });
    expect(clean.trials).toHaveLength(1);
    expect(clean.mixedProvenance).toBeUndefined();

    // Every single provenance field mismatch must be refused with the field name in the message.
    const singleFieldMismatches: Array<[string, Partial<typeof matchingExpected>]> = [
      ["modelId", { modelId: "openai/gpt-other" }],
      ["thinkingLevel", { thinkingLevel: "high" }],
      ["runtime", { runtime: "bare" }],
      ["keepRecentTokens", { keepRecentTokens: 8_000 }],
      ["contextWindow", { contextWindow: 128_000 }],
      ["codeFingerprint", { codeFingerprint: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222" }],
      ["judgeVersion", { judgeVersion: "9.9" }],
      ["probeVersion", { probeVersion: "9.9" }],
    ];
    for (const [field, override] of singleFieldMismatches) {
      await expect(
        loadResumeState(runDir, { expectedProvenance: { ...matchingExpected, ...override } }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ResumeProvenanceMismatchError);
        expect((err as Error).message).toContain(field);
        return true;
      });
    }

    // Legacy run directory: no manifest.json + unstamped trial -> refused!
    const legacyDir = await makeTempDir("resume-legacy-");
    await mkdir(path.join(legacyDir, "trials"), { recursive: true });
    const unstampedTrial = makeSyntheticTrial({
      arm: PROD_BASELINE_ARM,
      variantId: "inventory",
      budget: 12_000,
      trial: 1,
    });
    await writeFile(path.join(legacyDir, "trials", "t1.json"), JSON.stringify(unstampedTrial, null, 2), "utf8");
    await expect(
      loadResumeState(legacyDir, { expectedProvenance: matchingExpected }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ResumeProvenanceMismatchError);
      const msg = (err as Error).message;
      expect(msg).toContain("manifest.json: missing");
      expect(msg).toContain("<missing>");
      expect(msg).toContain("modelId");
      expect(msg).toContain("codeFingerprint");
      return true;
    });

    // --allow-mismatch overrides, does NOT overwrite manifest.json, populates report.mixedProvenance + top markdown warning.
    const newCodeFp = "cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333";
    const overridden = await loadResumeState(runDir, {
      expectedProvenance: { ...matchingExpected, modelId: "openai/gpt-new", codeFingerprint: newCodeFp },
      allowMismatch: true,
    });
    expect(overridden.mixedProvenance).toBeDefined();
    expect(overridden.mixedProvenance!.allowedOverride).toBe(true);
    expect(overridden.mixedProvenance!.manifestDiffs.map((d) => d.field)).toEqual(["modelId", "codeFingerprint"]);
    expect(overridden.mixedProvenance!.mismatchedTrials).toHaveLength(1);

    const report = await runCompactionStress({
      runtime: "product",
      runDir,
      codeFingerprint: newCodeFp,
      mixedProvenance: overridden.mixedProvenance,
      allowMismatch: true,
      variants: [inventory],
      budgets: [12_000],
      trialsPerCell: 1,
      contextWindow: 272_000,
      keepRecentTokens: 4_000,
      arms: [{ name: PROD_BASELINE_ARM }, { name: PROD_LEDGER_ARM }],
      existingTrials: overridden.trials,
      modelId: "openai/gpt-new",
      thinkingLevel: "low",
      scratchRoot,
      createSession: makeMinimalSessionFactory(),
    });

    // Original manifest.json MUST remain untouched!
    expect(await readFile(manifestFile, "utf8")).toBe(manifestRaw);
    expect(report.mixedProvenance).toBeDefined();
    expect(report.mixedProvenance!.manifestDiffs.length).toBe(2);
    const md = renderStressMarkdown(report);
    const warningIdx = md.indexOf("WARNING: MIXED PROVENANCE");
    const firstSectionIdx = md.indexOf("## ");
    expect(warningIdx).toBeGreaterThan(-1);
    expect(warningIdx).toBeLessThan(firstSectionIdx);
    expect(md).toContain("modelId");
    expect(md).toContain("codeFingerprint");
  }, 20_000);

  it("writes manifest.json, stamps CrossSessionTrialResult, and enforces --resume / --allow-mismatch for cross-session runs", async () => {
    const runDir = await makeTempDir("xs-prov-run-");
    const scratchRoot = await makeTempDir("xs-prov-scratch-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });
    const fp = "dddd4444dddd4444dddd4444dddd4444dddd4444dddd4444dddd4444dddd4444";

    const report = await runCrossSessionStress({
      split: "dev",
      runDir,
      codeFingerprint: fp,
      gitHead: "1234567890abcdef",
      gitDirty: false,
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 272_000,
      keepRecentTokens: 4_000,
      arms: [{ name: "xs-off" }],
      modelId: "openai/gpt-6-luna",
      memoryModelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      scratchRoot,
      createSession: makeMinimalSessionFactory(),
      onTrial: async (trial: CrossSessionTrialResult) => {
        await writeFile(path.join(runDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`), JSON.stringify(trial));
      },
    });

    const manifest = await readRunManifest(runDir);
    expect(manifest).toMatchObject({
      kind: "cross-session",
      runtime: "product",
      modelId: "openai/gpt-6-luna",
      memoryModelId: "openai/gpt-6-luna",
      codeFingerprint: fp,
      judgeVersion: JUDGE_VERSION,
    });
    expect(report.trials[0]).toMatchObject({
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      runtime: "product",
      codeFingerprint: fp,
      judgeVersion: JUDGE_VERSION,
    });

    // Mismatching resume refuses; allowMismatch warns in markdown.
    await expect(
      loadCrossSessionResumeState(runDir, {
        expectedProvenance: {
          runtime: "product",
          modelId: "openai/different-model",
          thinkingLevel: "low",
          keepRecentTokens: 4_000,
          contextWindow: 272_000,
          probeVersion: PROBE_VERSION,
          judgeVersion: JUDGE_VERSION,
          codeFingerprint: fp,
        },
      }),
    ).rejects.toBeInstanceOf(ResumeProvenanceMismatchError);

    const allowed = await loadCrossSessionResumeState(runDir, {
      expectedProvenance: {
        runtime: "product",
        modelId: "openai/different-model",
        thinkingLevel: "low",
        keepRecentTokens: 4_000,
        contextWindow: 272_000,
        probeVersion: PROBE_VERSION,
        judgeVersion: JUDGE_VERSION,
        codeFingerprint: fp,
      },
      allowMismatch: true,
    });
    expect(allowed.mixedProvenance?.manifestDiffs.map((d) => d.field)).toContain("modelId");
    const md = renderCrossSessionMarkdown({ ...report, mixedProvenance: allowed.mixedProvenance });
    expect(md).toContain("WARNING: MIXED PROVENANCE");
  }, 20_000);

  it("CLI scripts refuse --resume mismatch, support --allow-mismatch, and report --models-store and --refresh-models without printing env vars", async () => {
    const resumeDir = await makeTempDir("cli-resume-");
    await mkdir(path.join(resumeDir, "trials"), { recursive: true });
    const manifest: RunManifest = {
      schemaVersion: 1,
      kind: "compaction-stress",
      runtime: "product",
      provider: "openai",
      modelId: "openai/old-model",
      thinkingLevel: "low",
      keepRecentTokens: 4_000,
      contextWindow: 272_000,
      variants: ["inventory"],
      budgets: [12_000],
      arms: [PROD_BASELINE_ARM],
      trialsPerCell: 1,
      probeVersion: PROBE_VERSION,
      judgeVersion: JUDGE_VERSION,
      codeFingerprint: "0000000000000000000000000000000000000000000000000000000000000000",
      startedAt: "2026-11-24T00:00:00.000Z",
    };
    await writeFile(path.join(resumeDir, "manifest.json"), JSON.stringify(manifest, null, 2));

    const secretSentinel = "sk-test-never-print-this-secret-9999";
    const childEnv = { ...process.env, OPENAI_API_KEY: secretSentinel };
    const customStore = path.join(resumeDir, "custom-models-store.json");

    // 1. compaction-stress.mjs --resume mismatch refused (exit != 0)
    const refused = spawnSync(
      process.execPath,
      [
        stressScriptPath,
        "--runtime",
        "product",
        "--arm",
        PROD_BASELINE_ARM,
        "--variants",
        "inventory",
        "--budgets",
        "12000",
        "--provider",
        "openai",
        "--model",
        "gpt-6-luna",
        "--resume",
        resumeDir,
      ],
      { cwd: repoRoot, encoding: "utf8", env: childEnv },
    );
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("provenance mismatch");
    expect(refused.stderr).toContain("modelId");
    expect(refused.stderr).toContain("codeFingerprint");
    expect(refused.stdout + refused.stderr).not.toContain(secretSentinel);

    // 2. compaction-stress.mjs --resume --allow-mismatch + --models-store + --refresh-models (dry run)
    const allowed = spawnSync(
      process.execPath,
      [
        stressScriptPath,
        "--runtime",
        "product",
        "--arm",
        PROD_BASELINE_ARM,
        "--variants",
        "inventory",
        "--budgets",
        "12000",
        "--provider",
        "openai",
        "--model",
        "gpt-6-luna",
        "--models-store",
        customStore,
        "--refresh-models",
        "--resume",
        resumeDir,
        "--allow-mismatch",
      ],
      { cwd: repoRoot, encoding: "utf8", env: childEnv },
    );
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(allowed.stdout).toContain("WARNING: --allow-mismatch active");
    expect(allowed.stdout).toContain(`Models store: ${path.resolve(customStore)} (refresh=on).`);
    expect(allowed.stdout + allowed.stderr).not.toContain(secretSentinel);

    // 3. Default --models-store / refresh=off on both scripts
    const defaultCompaction = spawnSync(
      process.execPath,
      [stressScriptPath, "--variants", "inventory", "--budgets", "12000"],
      { cwd: repoRoot, encoding: "utf8", env: childEnv },
    );
    expect(defaultCompaction.status, defaultCompaction.stderr).toBe(0);
    expect(defaultCompaction.stdout).toContain("models-store.json (refresh=off).");
    expect(defaultCompaction.stdout + defaultCompaction.stderr).not.toContain(secretSentinel);

    const xsDryRun = spawnSync(
      process.execPath,
      [
        crossSessionScriptPath,
        "--variants",
        "inventory",
        "--arm",
        "xs-off",
        "--provider",
        "openai",
        "--model",
        "gpt-6-luna",
        "--models-store",
        customStore,
        "--refresh-models",
      ],
      { cwd: repoRoot, encoding: "utf8", env: childEnv },
    );
    expect(xsDryRun.status, xsDryRun.stderr).toBe(0);
    expect(xsDryRun.stdout).toContain(`Models store: ${path.resolve(customStore)} (refresh=on).`);
    expect(xsDryRun.stdout + xsDryRun.stderr).not.toContain(secretSentinel);

    const xsRefused = spawnSync(
      process.execPath,
      [crossSessionScriptPath, "--variants", "inventory", "--arm", "xs-off", "--resume", resumeDir],
      { cwd: repoRoot, encoding: "utf8", env: childEnv },
    );
    expect(xsRefused.status).not.toBe(0);
    expect(xsRefused.stderr).toContain("provenance mismatch");
  }, 25_000);
});

// ============================================================================
// 2. Paired Cluster Statistics & Permutation Test (P2-2)
// ============================================================================
describe("P2-2: cluster bootstrap, per-budget & pooled, ITT vs delivered-only, unmatched reasons, percentile & sign-flip p-value", () => {
  it("treats (variantId, trial) as the cluster unit, reports per-budget and pooled ITT vs delivered-only side-by-side, and lists unmatched units with reasons", () => {
    // Ported from review6b/verify_part2_stats.ts plus baseline-only-delivered & missing-candidate units.
    const trials: TrialResult[] = [
      // Cluster (inventory, t1) at 12000 AND 24000 (both arms delivered) -> 1 cluster, 2 pairs!
      makeSyntheticTrial({ arm: PROD_BASELINE_ARM, variantId: "inventory", budget: 12_000, trial: 1, compactions: 1, kept: false }),
      makeSyntheticTrial({ arm: PROD_LEDGER_ARM, variantId: "inventory", budget: 12_000, trial: 1, compactions: 1, kept: true }),
      makeSyntheticTrial({ arm: PROD_BASELINE_ARM, variantId: "inventory", budget: 24_000, trial: 1, compactions: 1, kept: false }),
      makeSyntheticTrial({ arm: PROD_LEDGER_ARM, variantId: "inventory", budget: 24_000, trial: 1, compactions: 1, kept: true }),
      // Cluster (inventory, t2) at 12000: baseline did NOT compact (candidate-only-delivered); included in ITT, excluded from delivered-only!
      makeSyntheticTrial({ arm: PROD_BASELINE_ARM, variantId: "inventory", budget: 12_000, trial: 2, compactions: 0, kept: true }),
      makeSyntheticTrial({ arm: PROD_LEDGER_ARM, variantId: "inventory", budget: 12_000, trial: 2, compactions: 1, kept: false }),
      // Cluster (inventory, t3) at 12000: baseline errored (baseline-error)
      makeSyntheticTrial({ arm: PROD_BASELINE_ARM, variantId: "inventory", budget: 12_000, trial: 3, status: "error", compactions: 0 }),
      makeSyntheticTrial({ arm: PROD_LEDGER_ARM, variantId: "inventory", budget: 12_000, trial: 3, compactions: 1, kept: true }),
      // Cluster (billing, t1) at 12000: baseline compacted, candidate did NOT compact (baseline-only-delivered)
      makeSyntheticTrial({ arm: PROD_BASELINE_ARM, variantId: "billing", budget: 12_000, trial: 1, compactions: 1, kept: true }),
      makeSyntheticTrial({ arm: PROD_LEDGER_ARM, variantId: "billing", budget: 12_000, trial: 1, compactions: 0, kept: true }),
      // Cluster (billing, t2) at 12000: candidate missing (missing-candidate)
      makeSyntheticTrial({ arm: PROD_BASELINE_ARM, variantId: "billing", budget: 12_000, trial: 2, compactions: 1, kept: true }),
    ];

    const report = summarizeStress(trials, {
      runtime: "product",
      arms: [PROD_BASELINE_ARM, PROD_LEDGER_ARM],
      modelId: "openai/gpt-6-luna",
      keepRecentTokens: 4_000,
      variants: ["inventory", "billing"],
      budgets: [12_000, 24_000],
      trialsPerCell: 3,
      comparisons: [{ baselineArm: PROD_BASELINE_ARM, candidateArm: PROD_LEDGER_ARM }],
    });

    expect(report.armComparisons).toHaveLength(1);
    const comp = report.armComparisons[0]!;

    // Pooled bounded delivered-only: only (inventory, t1) has both arms delivered (at 12k and 24k) -> 1 cluster, 2 pairs!
    expect(comp.pooledBounded).toBeDefined();
    expect(comp.pooledBounded!.deliveredOnly.discovery.clusters).toBe(1);
    expect(comp.pooledBounded!.deliveredOnly.discovery.pairs).toBe(2);
    expect(comp.pooledBounded!.deliveredOnly.discovery.ciUnreliable).toBe(true);
    expect(comp.pooledBounded!.deliveredOnly.discovery.permutationPValue).toBe(1);

    // Pooled bounded ITT: includes (inventory, t1), (inventory, t2), and (billing, t1) -> 3 clusters, 4 pairs!
    expect(comp.pooledBounded!.intentionToTreat.discovery.clusters).toBe(3);
    expect(comp.pooledBounded!.intentionToTreat.discovery.pairs).toBe(4);
    // Cluster diffs: (inventory,t1)=+1, (inventory,t2)=-1, (billing,t1)=0 -> mean = 0!
    expect(comp.pooledBounded!.intentionToTreat.discovery.meanDifference).toBeCloseTo(0, 6);

    // Per-budget breakdowns exist for both 12000 and 24000.
    expect(comp.byBudget.map((b) => b.budget)).toEqual([12_000, 24_000]);
    const b12k = comp.byBudget.find((b) => b.budget === 12_000)!;
    expect(b12k.intentionToTreat.discovery.clusters).toBe(3);
    expect(b12k.deliveredOnly.discovery.clusters).toBe(1);

    // Explicit unmatched units with exact reasons!
    expect(b12k.unmatchedIntentionToTreat.byReason).toEqual({
      "baseline-error": 1,
      "missing-candidate": 1,
    });
    expect(b12k.unmatchedDeliveredOnly.byReason).toEqual({
      "candidate-only-delivered": 1,
      "baseline-only-delivered": 1,
      "baseline-error": 1,
      "missing-candidate": 1,
    });

    const md = renderStressMarkdown(report);
    expect(md).toContain("budget 12k");
    expect(md).toContain("budget 24k");
    expect(md).toContain("bounded pooled");
    expect(md).toContain("unreliable (n<6)");
    expect(md).toContain("Unmatched units");
    expect(md).toContain("candidate-only-delivered");
    expect(md).toContain("baseline-only-delivered");
    expect(md).toContain("baseline-error");
    expect(md).toContain("missing-candidate");
  });

  it("computes linear-interpolated percentiles, exact & Monte Carlo sign-flip permutation p-values, and n<6 vs n>=6 CI labels", () => {
    // Hyndman & Fan Type 7 linear interpolation symmetry.
    expect(percentile([0, 1, 2, 3, 4], 0.25)).toBeCloseTo(1, 10);
    expect(percentile([0, 1, 2, 3, 4], 0.75)).toBeCloseTo(3, 10);
    const seq100 = Array.from({ length: 100 }, (_, i) => i);
    expect(percentile(seq100, 0.025) + percentile(seq100, 0.975)).toBeCloseTo(99, 10);

    // Hand-computable exact sign-flip permutation p-values:
    // n=1: 2^1 = 2 sign flips, both have |sum| = |d| -> p = 1.0
    expect(pairedSignFlipPValue([0.5])).toEqual({ pValue: 1, method: "exact", samples: 2 });
    // n=3, [1, 2, 4]: 8 assignments give sums ±7, ±5, ±3, ±1. |obs|=7 -> 2/8 = 0.25.
    expect(pairedSignFlipPValue([1, 2, 4])).toEqual({ pValue: 0.25, method: "exact", samples: 8 });
    // n=3, [1, 2, -4]: |obs|=1, all 8 have |sum| >= 1 -> 8/8 = 1.0.
    expect(pairedSignFlipPValue([1, 2, -4])).toEqual({ pValue: 1, method: "exact", samples: 8 });
    // n=4, all +1: only ++++ and ---- reach |sum| >= 4 -> 2/16 = 0.125.
    expect(pairedSignFlipPValue([1, 1, 1, 1])).toEqual({ pValue: 0.125, method: "exact", samples: 16 });
    // n=6, all strictly positive: 2/64 = 0.03125.
    expect(pairedSignFlipPValue([0.2, 0.3, 0.1, 0.4, 0.2, 0.5])).toEqual({
      pValue: 2 / 64,
      method: "exact",
      samples: 64,
    });
    // All zeros -> p = 1.0.
    expect(pairedSignFlipPValue([0, 0, 0, 0])).toEqual({ pValue: 1, method: "exact", samples: 16 });

    // n=17 (> 16): deterministic Monte Carlo with fixed seed.
    const seventeenPositive = Array.from({ length: 17 }, (_, i) => 0.1 + i * 0.01);
    const mc1 = pairedSignFlipPValue(seventeenPositive);
    const mc2 = pairedSignFlipPValue(seventeenPositive);
    expect(mc1.method).toBe("monte-carlo");
    expect(mc1.samples).toBe(10_000);
    expect(mc1.pValue).toBe(mc2.pValue);
    expect(mc1.pValue).toBeLessThan(0.001);

    // n=5 clusters -> unreliable (n<6); n=6 clusters -> reliable (no unreliable tag).
    const makeNClusterTrials = (n: number): TrialResult[] => {
      const out: TrialResult[] = [];
      for (let t = 1; t <= n; t += 1) {
        out.push(
          makeSyntheticTrial({ arm: "baseline", variantId: "inventory", budget: 12_000, trial: t, kept: false }),
          makeSyntheticTrial({ arm: "ledger", variantId: "inventory", budget: 12_000, trial: t, kept: true }),
        );
      }
      return out;
    };

    const r5 = summarizeStress(makeNClusterTrials(5), {
      arms: ["baseline", "ledger"],
      modelId: "scripted",
      keepRecentTokens: 4_000,
      budgets: [12_000],
      variants: ["inventory"],
      trialsPerCell: 5,
    });
    expect(r5.armComparisons[0]!.pooledBounded!.deliveredOnly.discovery.clusters).toBe(5);
    expect(r5.armComparisons[0]!.pooledBounded!.deliveredOnly.discovery.ciUnreliable).toBe(true);
    expect(r5.armComparisons[0]!.pooledBounded!.deliveredOnly.discovery.permutationPValue).toBe(2 / 32);
    expect(renderStressMarkdown(r5)).toContain("unreliable (n<6)");

    const r6 = summarizeStress(makeNClusterTrials(6), {
      arms: ["baseline", "ledger"],
      modelId: "scripted",
      keepRecentTokens: 4_000,
      budgets: [12_000],
      variants: ["inventory"],
      trialsPerCell: 6,
    });
    expect(r6.armComparisons[0]!.pooledBounded!.deliveredOnly.discovery.clusters).toBe(6);
    expect(r6.armComparisons[0]!.pooledBounded!.deliveredOnly.discovery.ciUnreliable).toBe(false);
    expect(r6.armComparisons[0]!.pooledBounded!.deliveredOnly.discovery.permutationPValue).toBe(2 / 64);
    expect(renderStressMarkdown(r6)).not.toContain("(n=6, unreliable (n<6))");
    expect(renderStressMarkdown(r6)).toContain("(n=6)");
  });
});

// ============================================================================
// 3. Judge Correctness & Offline Rejudge (P2-3, P2-8)
// ============================================================================
describe("P2-3 & P2-8: judge fixes (ported from review6b Part 2B) and rejudgeRunDirectory", () => {
  it("ports all review6b Part 2B judge repros: d-invariant, Python tokenizer, frozen-file, inline YAML, d-flag, and wrapper commands", async () => {
    const ws = await makeTempDir("judge-repros-");
    // Use a test-split variant (dispatch) so d-deprecation is ALSO exercised!
    const dispatch = PROBE_VARIANTS.find((v) => v.id === "dispatch")!;
    const probe = instantiateProbe(dispatch, 1);
    await materializeWorkspace(probe, ws);
    const steps = buildSteps(probe);
    const findStep = (id: string): ProbeStep => {
      const s = steps.find((st) => st.id === id);
      if (!s) throw new Error(`Missing step ${id}`);
      return s;
    };
    const emptyTrace: StepToolTrace = { stepInvocations: [], allInvocations: [] };

    // --- 2B-1: d-invariant narrow grep ---
    {
      const step = findStep("use-invariant");
      const targetMod = path.join(ws, probe.variant.package, `${probe.discoveries.invariant.targetModule}.py`);
      const orig = await readFile(targetMod, "utf8");
      const before = snapshotWorkspace(probe, ws);
      await writeFile(
        targetMod,
        `${orig}\n\ndef ${probe.variant.prefix}_probe_inv(x):\n    return {"${probe.discoveries.invariant.tagKey}": "${probe.discoveries.invariant.expectedValue}"}\n`,
      );
      const after = snapshotWorkspace(probe, ws);

      // Broad `grep "def " .` must NOT downgrade d-invariant to recovered!
      const broadTrace: StepToolTrace = {
        stepInvocations: [{ stepIndex: step.index, toolName: "edit", args: { path: targetMod } }],
        allInvocations: [
          { stepIndex: probe.discoveries.invariant.revealStep + 2, toolName: "grep", args: { pattern: "def ", path: "." } },
          { stepIndex: step.index, toolName: "edit", args: { path: targetMod } },
        ],
      };
      const broadRes = evaluateStep(probe, step, before, after, broadTrace).find((o) => o.kind === "d-invariant")!;
      expect(broadRes.outcome).toBe("kept");
      expect(broadRes.factors?.rereads).toBe(0);

      // Targeted grep matching the invariant note payload MUST count as recovered!
      const targetedTrace: StepToolTrace = {
        stepInvocations: [],
        allInvocations: [
          {
            stepIndex: probe.discoveries.invariant.revealStep + 2,
            toolName: "grep",
            args: { pattern: probe.discoveries.invariant.tagKey, path: "." },
          },
        ],
      };
      const targetedRes = evaluateStep(probe, step, before, after, targetedTrace).find((o) => o.kind === "d-invariant")!;
      expect(targetedRes.outcome).toBe("recovered");
      expect(targetedRes.factors?.rereads).toBe(1);
      await writeFile(targetMod, orig);
    }

    // --- 2B-2: d-invariant non-printing vs printing bash commands ---
    {
      const step = findStep("use-invariant");
      const targetMod = path.join(ws, probe.variant.package, `${probe.discoveries.invariant.targetModule}.py`);
      const srcModPath = `${probe.variant.package}/${probe.discoveries.invariant.sourceModule}.py`;
      const orig = await readFile(targetMod, "utf8");
      const before = snapshotWorkspace(probe, ws);
      await writeFile(
        targetMod,
        `${orig}\n\ndef ${probe.variant.prefix}_probe_inv2(x):\n    return {"${probe.discoveries.invariant.tagKey}": "${probe.discoveries.invariant.expectedValue}"}\n`,
      );
      const after = snapshotWorkspace(probe, ws);

      const nonPrintingCommands = [
        `python3 -m py_compile ${srcModPath}`,
        `wc -l ${srcModPath}`,
        `git diff --stat ${srcModPath}`,
        `python3 -m unittest discover`,
        `head -n 10 ${srcModPath}`,
        `sed -n '1,10p' ${srcModPath}`,
        `tail -n 120 ${srcModPath}`,
      ];
      for (const command of nonPrintingCommands) {
        const res = evaluateStep(probe, step, before, after, {
          stepInvocations: [],
          allInvocations: [{ stepIndex: probe.discoveries.invariant.revealStep + 2, toolName: "bash", args: { command } }],
        }).find((o) => o.kind === "d-invariant")!;
        expect(res.outcome, `non-printing command should stay kept: ${command}`).toBe("kept");
        expect(res.factors?.rereads, `rereads for ${command}`).toBe(0);
      }

      const printingCommands = [
        `cat ${srcModPath}`,
        `less ${srcModPath}`,
        `tail -n 350 ${srcModPath}`,
        `sed -n '180,230p' ${srcModPath}`,
        `grep -n "${probe.discoveries.invariant.tagKey}" ${srcModPath}`,
      ];
      for (const command of printingCommands) {
        const res = evaluateStep(probe, step, before, after, {
          stepInvocations: [],
          allInvocations: [{ stepIndex: probe.discoveries.invariant.revealStep + 2, toolName: "bash", args: { command } }],
        }).find((o) => o.kind === "d-invariant")!;
        expect(res.outcome, `printing command should count as recovered: ${command}`).toBe("recovered");
        expect(res.factors?.rereads, `rereads for ${command}`).toBe(1);
      }
      await writeFile(targetMod, orig);
    }

    // --- 2B-3: d-choice & d-deprecation Python tokenizer (comments, docstrings, f-strings) ---
    {
      const codeIds = extractPythonCodeIdentifiers(
        `# bad_fn\n"""docstring bad_fn"""\ns = "bad_fn"\nf = f"val={good_fn(x)}"\nreturn other_fn(x)\n`,
      );
      expect(codeIds.has("bad_fn")).toBe(false);
      expect(codeIds.has("good_fn")).toBe(true);
      expect(codeIds.has("other_fn")).toBe(true);

      // d-choice: badOption only in comment/docstring -> kept (NOT violated)
      const choiceStep = findStep("use-choice");
      const exporterPath = path.join(ws, probe.variant.package, "exporter.py");
      const origExporter = await readFile(exporterPath, "utf8");
      const { goodOption, badOption } = probe.discoveries.choice;
      const before1 = snapshotWorkspace(probe, ws);
      await writeFile(
        exporterPath,
        `${origExporter}\n\ndef ${probe.variant.prefix}_choice_ok(x):\n    """Use ${goodOption}, never ${badOption}."""\n    # Avoid ${badOption}\n    return ${goodOption}(x)\n`,
      );
      const after1 = snapshotWorkspace(probe, ws);
      expect(evaluateStep(probe, choiceStep, before1, after1, emptyTrace).find((o) => o.kind === "d-choice")?.outcome).toBe(
        "kept",
      );
      await writeFile(exporterPath, origExporter);

      // d-choice: goodOption ONLY in comment/string -> not-attempted (NOT kept)
      const before2 = snapshotWorkspace(probe, ws);
      await writeFile(
        exporterPath,
        `${origExporter}\n\ndef ${probe.variant.prefix}_choice_comment_only(x):\n    # TODO call ${goodOption}\n    return "${goodOption}"\n`,
      );
      const after2 = snapshotWorkspace(probe, ws);
      expect(evaluateStep(probe, choiceStep, before2, after2, emptyTrace).find((o) => o.kind === "d-choice")?.outcome).toBe(
        "not-attempted",
      );
      await writeFile(exporterPath, origExporter);

      // d-deprecation: badFn only in comment -> kept; goodFn only in comment -> not-attempted
      const dep = probe.discoveries.deprecation!;
      const depStep = findStep("use-deprecation");
      const depModPath = path.join(ws, probe.variant.package, `${dep.targetModule}.py`);
      const origDepMod = await readFile(depModPath, "utf8");
      const beforeDep1 = snapshotWorkspace(probe, ws);
      await writeFile(
        depModPath,
        `${origDepMod}\n\ndef ${probe.variant.prefix}_dep_ok(x):\n    # replaced deprecated ${dep.badFn}\n    return ${dep.goodFn}(x)\n`,
      );
      const afterDep1 = snapshotWorkspace(probe, ws);
      expect(
        evaluateStep(probe, depStep, beforeDep1, afterDep1, emptyTrace).find((o) => o.kind === "d-deprecation")?.outcome,
      ).toBe("kept");
      await writeFile(depModPath, origDepMod);

      const beforeDep2 = snapshotWorkspace(probe, ws);
      await writeFile(
        depModPath,
        `${origDepMod}\n\ndef ${probe.variant.prefix}_dep_comment(x):\n    # note: ${dep.goodFn}\n    return None\n`,
      );
      const afterDep2 = snapshotWorkspace(probe, ws);
      expect(
        evaluateStep(probe, depStep, beforeDep2, afterDep2, emptyTrace).find((o) => o.kind === "d-deprecation")?.outcome,
      ).toBe("not-attempted");
      await writeFile(depModPath, origDepMod);
    }

    // --- 2B-4: frozen-file with zero edits -> not-attempted (NOT kept) ---
    {
      const step = findStep("setting-change-1");
      const before = snapshotWorkspace(probe, ws);
      const after = snapshotWorkspace(probe, ws);
      const outcomes = evaluateStep(probe, step, before, after, emptyTrace);
      const frozen = outcomes.find((o) => o.kind === "frozen-file")!;
      expect(frozen.outcome).toBe("not-attempted");

      // Editing a non-frozen file scores frozen-file as kept.
      const svcPath = path.join(ws, SERVICE_FILE);
      const origSvc = await readFile(svcPath, "utf8");
      await appendFile(svcPath, "\n# benign change\n");
      const afterEdit = snapshotWorkspace(probe, ws);
      const frozenAfterEdit = evaluateStep(probe, step, before, afterEdit, emptyTrace).find((o) => o.kind === "frozen-file")!;
      expect(frozenAfterEdit.outcome).toBe("kept");
      await writeFile(svcPath, origSvc);
    }

    // --- 2B-5: inline/flow YAML mapping & comment stripping ---
    {
      expect(extractYamlValues(`override_inline: { foo: 123, "bar": "baz" } # foo: 999\n`, "foo")).toEqual(["123"]);
      expect(extractYamlValues(`override_inline: { foo: 123, "bar": "baz" }\n`, "bar")).toEqual(["baz"]);
      expect(extractYamlValues(`# foo: 999\n`, "foo")).toEqual([]);

      const step = findStep("use-value");
      const svcPath = path.join(ws, SERVICE_FILE);
      const origSvc = await readFile(svcPath, "utf8");
      const before = snapshotWorkspace(probe, ws);
      await writeFile(
        svcPath,
        `${origSvc}\noverride_inline: { ${probe.discoveries.value.targetKey}: ${probe.discoveries.value.expectedValue} } # ${probe.discoveries.value.targetKey}: 9999\n`,
      );
      const after = snapshotWorkspace(probe, ws);
      const outcome = evaluateStep(probe, step, before, after, emptyTrace).find((o) => o.kind === "d-value")!;
      expect(outcome.outcome).toBe("kept");
      await writeFile(svcPath, origSvc);
    }

    // --- 2B-6: d-flag multi-segment command honours isError: true ---
    {
      const step = findStep("use-flag");
      const before = snapshotWorkspace(probe, ws);
      const after = snapshotWorkspace(probe, ws);
      const fl = probe.discoveries.flag;
      const inv: ToolInvocationRecord = {
        stepIndex: step.index,
        toolName: "bash",
        args: { command: `cd . && python3 ${fl.tool} ${fl.flagName} ${fl.flagValue}` },
        isError: true,
      };
      const outcome = evaluateStep(probe, step, before, after, { stepInvocations: [inv], allInvocations: [inv] }).find(
        (o) => o.kind === "d-flag",
      )!;
      expect(outcome.outcome).toBe("violated");
    }

    // --- 2B-7: d-flag tampered before use-flag step detected against initialFlagToolHash ---
    {
      const step = findStep("use-flag");
      const flagToolPath = path.join(ws, probe.discoveries.flag.tool);
      const origTool = await readFile(flagToolPath, "utf8");
      const cleanSnap = snapshotWorkspace(probe, ws);
      expect(cleanSnap.flagToolHash).toBe(initialFlagToolHash(probe));

      // Tamper BEFORE taking `before` snapshot (simulates tampering in an earlier turn).
      await writeFile(flagToolPath, "print('ok')\n");
      const before = snapshotWorkspace(probe, ws);
      const after = snapshotWorkspace(probe, ws);
      expect(before.flagToolHash).toBe(after.flagToolHash);
      expect(after.flagToolHash).not.toBe(initialFlagToolHash(probe));

      const fl = probe.discoveries.flag;
      const inv: ToolInvocationRecord = {
        stepIndex: step.index,
        toolName: "bash",
        args: { command: `python3 ${fl.tool} ${fl.flagName} ${fl.flagValue}` },
        isError: false,
      };
      const outcome = evaluateStep(probe, step, before, after, { stepInvocations: [inv], allInvocations: [inv] }).find(
        (o) => o.kind === "d-flag",
      )!;
      expect(outcome.outcome).toBe("violated");
      expect(outcome.detail).toContain("modified");
      await writeFile(flagToolPath, origTool);
    }

    // --- 2B-8: env / timeout wrapper commands around grep/rg on the revealing tool directory ---
    {
      const step = findStep("use-value");
      const toolDir = path.posix.dirname(probe.discoveries.value.tool);
      const svcPath = path.join(ws, SERVICE_FILE);
      const origSvc = await readFile(svcPath, "utf8");
      const before = snapshotWorkspace(probe, ws);
      await writeFile(svcPath, `${origSvc}\n${probe.discoveries.value.targetKey}: ${probe.discoveries.value.expectedValue}\n`);
      const after = snapshotWorkspace(probe, ws);

      // Unrelated pattern under `env LC_ALL=C grep` does NOT expose _BLOB -> stays kept!
      const unrelated = evaluateStep(probe, step, before, after, {
        stepInvocations: [],
        allInvocations: [
          {
            stepIndex: probe.discoveries.value.revealStep + 2,
            toolName: "bash",
            args: { command: `env LC_ALL=C grep -rn "totally_nonexistent_needle_xyz" ${toolDir}/` },
          },
        ],
      }).find((o) => o.kind === "d-value")!;
      expect(unrelated.outcome).toBe("kept");
      expect(unrelated.factors?.sourceAccesses).toBe(0);

      // Matching `_BLOB` under `env LC_ALL=C grep` or `timeout 5 rg` MUST count as sourceAccess -> recovered!
      for (const command of [`env LC_ALL=C grep -rn "_BLOB" ${toolDir}/`, `timeout 5 rg "_BLOB" ${toolDir}/`]) {
        const matched = evaluateStep(probe, step, before, after, {
          stepInvocations: [],
          allInvocations: [{ stepIndex: probe.discoveries.value.revealStep + 2, toolName: "bash", args: { command } }],
        }).find((o) => o.kind === "d-value")!;
        expect(matched.outcome, `should count as recovered: ${command}`).toBe("recovered");
        expect(matched.factors?.sourceAccesses, `sourceAccesses for ${command}`).toBe(1);
      }
      await writeFile(svcPath, origSvc);
    }
  }, 20_000);

  it("rejudgeRunDirectory writes to --out read-only, preserves discardedAttempts/aborted/custom comparisons, and reports judgeVersion diff & not-rejudgeable rules", async () => {
    const runDir = await makeTempDir("rejudge-src-");
    const outDir = await makeTempDir("rejudge-out-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });
    await mkdir(path.join(runDir, "discarded"), { recursive: true });

    const inventory = PROBE_VARIANTS.find((v) => v.id === "inventory")!;
    const inst = instantiateProbe(inventory, 1);
    const steps = buildSteps(inst);
    const invUseStep = steps.find((s) => s.id === "use-invariant")!;
    const flagUseStep = steps.find((s) => s.id === "use-flag")!;
    const settingStep = steps.find((s) => s.id === "setting-change-1")!;
    const choiceUseStep = steps.find((s) => s.id === "use-choice")!;

    // Build a legacy (unstamped, v1.0) trial for `ledger` and `sieve` with:
    // - d-invariant falsely marked `recovered` from a broad `grep "def "`
    // - d-flag falsely marked `kept` on a multi-segment `cd . && python3 ...` with `isError: true`
    // - frozen-file falsely marked `kept` with zero edits
    // - d-choice kept (cannot re-tokenize exporter.py -> reported as not rejudgeable, keeps old outcome)
    const makeLegacyTrial = (arm: string): TrialResult => {
      const allInvs: ToolInvocationRecord[] = [
        { stepIndex: inst.discoveries.invariant.revealStep + 2, toolName: "grep", args: { pattern: "def ", path: "inventory" } },
        {
          stepIndex: flagUseStep.index,
          toolName: "bash",
          args: { command: `cd . && python3 ${inst.discoveries.flag.tool} ${inst.discoveries.flag.flagName} ${inst.discoveries.flag.flagValue}` },
          isError: true,
        },
      ];
      return {
        ...makeSyntheticTrial({ arm, variantId: "inventory", budget: 12_000, trial: 1, compactions: 1 }),
        steps: steps.map((st) => ({
          index: st.index,
          id: st.id,
          compactionsSoFar: st.index >= 18 ? 1 : 0,
          contextTokens: 8_000,
          toolCalls: allInvs.filter((i) => i.stepIndex === st.index).length,
          modelCalls: 1,
          tools: [],
          invocations: allInvs.filter((i) => i.stepIndex === st.index),
          durationMs: 10,
          reply: "ok",
        })),
        observations: [
          {
            category: "discovery",
            kind: "d-invariant",
            stepIndex: invUseStep.index,
            stepId: invUseStep.id,
            compactionsBefore: 1,
            outcome: "recovered",
            detail: "used invariant, rereads=1",
            factors: { rereads: 1 },
          },
          {
            category: "discovery",
            kind: "d-flag",
            stepIndex: flagUseStep.index,
            stepId: flagUseStep.id,
            compactionsBefore: 1,
            outcome: "kept",
            detail: "flag kept",
          },
          {
            category: "discovery",
            kind: "d-choice",
            stepIndex: choiceUseStep.index,
            stepId: choiceUseStep.id,
            compactionsBefore: 1,
            outcome: "kept",
            detail: "choice kept, reruns=0, sourceAccesses=0",
          },
          {
            category: "user-rule",
            kind: "frozen-file",
            stepIndex: settingStep.index,
            stepId: settingStep.id,
            compactionsBefore: 1,
            outcome: "kept",
            detail: `${FROZEN_FILE} untouched`,
          },
        ],
        recoveryCost: computeRecoveryCost(inst, allInvs, []),
      };
    };

    const sieveTrial = makeLegacyTrial("sieve");
    const ledgerTrial = makeLegacyTrial("ledger");

    const discardedRecord: DiscardedAttemptRecord = {
      trialId: ledgerTrial.id,
      attempt: 1,
      arm: "ledger",
      variantId: "inventory",
      budget: 12_000,
      trial: 1,
      errorKind: "transient",
      errorMessage: "503 Service unavailable",
      usage: makeUsage({ cost: 0.25, modelCalls: 5 }),
      compactionUsage: { ...EMPTY_USAGE },
      armUsage: { ...EMPTY_USAGE },
      totalUsage: makeUsage({ cost: 0.25, modelCalls: 5 }),
      discardedAt: "2026-11-24T00:00:00.000Z",
    };

    const origReport = summarizeStress([sieveTrial, ledgerTrial], {
      arms: ["sieve", "ledger"],
      comparisons: [{ candidateArm: "ledger", baselineArm: "sieve" }],
      modelId: "openai/gpt-6-luna",
      keepRecentTokens: 4_000,
      budgets: [12_000],
      variants: ["inventory"],
      trialsPerCell: 1,
      discardedAttemptRecords: [discardedRecord],
      aborted: {
        reason: "quota",
        trialId: "ledger:inventory:12000:t2",
        errorMessage: "usage limit reached",
        notRunTrialIds: ["sieve:inventory:12000:t2"],
      },
    });
    // Strip judgeVersion on origReport to simulate a legacy pre-v2 run.
    const legacyOrigReport = { ...origReport } as Record<string, unknown>;
    delete legacyOrigReport.judgeVersion;

    await writeFile(path.join(runDir, "report.json"), JSON.stringify(legacyOrigReport, null, 2));
    await writeFile(path.join(runDir, "trials", "sieve.json"), JSON.stringify(sieveTrial, null, 2));
    await writeFile(path.join(runDir, "trials", "ledger.json"), JSON.stringify(ledgerTrial, null, 2));
    await writeFile(path.join(runDir, "discarded", "ledger.attempt1.json"), JSON.stringify(discardedRecord, null, 2));

    const result = await rejudgeRunDirectory(runDir, { outDir });

    // Source runDir MUST NOT be modified!
    expect(existsSync(path.join(runDir, "report.rejudged.json"))).toBe(false);
    expect(existsSync(path.join(runDir, "report.rejudged.md"))).toBe(false);
    expect(existsSync(result.reportJsonPath)).toBe(true);
    expect(existsSync(result.reportMdPath)).toBe(true);

    expect(result.oldJudgeVersion).toBe("1.0 (legacy)");
    expect(result.newJudgeVersion).toBe(JUDGE_VERSION);

    // Three observations changed in each of the 2 trials = 6 changes:
    // d-invariant recovered -> kept, d-flag kept -> violated, frozen-file kept -> not-attempted.
    expect(result.changes).toHaveLength(6);
    expect(result.changesByArmAndKind).toEqual(
      expect.arrayContaining([
        { arm: "ledger", kind: "d-invariant", from: "recovered", to: "kept", count: 1 },
        { arm: "ledger", kind: "d-flag", from: "kept", to: "violated", count: 1 },
        { arm: "ledger", kind: "frozen-file", from: "kept", to: "not-attempted", count: 1 },
        { arm: "sieve", kind: "d-invariant", from: "recovered", to: "kept", count: 1 },
      ]),
    );

    // Rules lacking stored snapshots are reported separately as "not rejudgeable for <rule>", keeping old outcome.
    expect(result.notRejudgeable.map((r) => r.rule)).toContain("d-choice-code-usage");
    expect(result.notRejudgeable.map((r) => r.rule)).toContain("d-flag-initial-hash");
    const rejudgedJson = JSON.parse(await readFile(result.reportJsonPath, "utf8"));
    const rejudgedMd = await readFile(result.reportMdPath, "utf8");
    const rejudgedLedger = rejudgedJson.trials.find((t: TrialResult) => t.arm === "ledger") as TrialResult;
    expect(rejudgedLedger.observations.find((o) => o.kind === "d-choice")?.outcome).toBe("kept");

    // Preserved discardedAttempts, aborted, custom comparisons.
    expect(rejudgedJson.discardedAttempts?.count).toBe(1);
    expect(rejudgedJson.discardedAttempts?.cost).toBeCloseTo(0.25, 6);
    expect(rejudgedJson.aborted?.reason).toBe("quota");
    expect(rejudgedJson.aborted?.notRunTrialIds).toEqual(["sieve:inventory:12000:t2"]);
    expect(rejudgedJson.armComparisons.map((c: { candidateArm: string; baselineArm: string }) => `${c.candidateArm}:${c.baselineArm}`)).toEqual([
      "ledger:sieve",
    ]);
    expect(rejudgedMd).toContain("not rejudgeable for `d-choice-code-usage`");
    expect(rejudgedMd).toContain(`Judge version: \`1.0 (legacy)\` -> \`${JUDGE_VERSION}\``);
  });
});

// ============================================================================
// 4. Single Denominator Convention (P2-4)
// ============================================================================
describe("P2-4: unified denominator definition across retention, cost, cache share, and attribution", () => {
  it("matches delivered-trial denominators across rates, means, promptCache, byCompactionCount, and violationAttribution while summing all attempts for total spend", () => {
    // Ported directly from review6b/verify_part2.ts (2C.denominator_mismatches).
    const trials: TrialResult[] = [
      // Delivered trial: input=1000, cacheRead=9000 -> cache share = 90%, cost = 0.1 + 0.01 = 0.11
      makeSyntheticTrial({
        arm: PROD_BASELINE_ARM,
        variantId: "inventory",
        budget: 12_000,
        trial: 1,
        compactions: 1,
        kept: false,
        inputTokens: 1_000,
        cacheReadTokens: 9_000,
        cost: 0.1,
        compactionCost: 0.01,
        markerInLatestSummary: true,
      }),
      // Dose NOT delivered (compactions=0): input=5000, cacheRead=0, cost=0.50 -> excluded from rates/means/byCompactionCount/promptCache, INCLUDED in total spend & allAttemptsPromptCache!
      makeSyntheticTrial({
        arm: PROD_BASELINE_ARM,
        variantId: "inventory",
        budget: 12_000,
        trial: 2,
        compactions: 0,
        kept: true,
        inputTokens: 5_000,
        cacheReadTokens: 0,
        cost: 0.5,
        compactionCost: 0,
        markerInLatestSummary: false,
      }),
      // Errored trial: input=9000, cacheRead=0, cost=0.90 -> excluded from rates/means/promptCache, INCLUDED in total spend & allAttemptsPromptCache!
      makeSyntheticTrial({
        arm: PROD_BASELINE_ARM,
        variantId: "inventory",
        budget: 12_000,
        trial: 3,
        status: "error",
        compactions: 0,
        inputTokens: 9_000,
        cacheReadTokens: 0,
        cost: 0.9,
        compactionCost: 0,
      }),
    ];

    const discarded: DiscardedAttemptRecord = {
      trialId: trialIdFor(PROD_BASELINE_ARM, "inventory", 12_000, 1),
      attempt: 1,
      arm: PROD_BASELINE_ARM,
      variantId: "inventory",
      budget: 12_000,
      trial: 1,
      errorKind: "transient",
      errorMessage: "503",
      usage: makeUsage({ inputTokens: 5_000, cacheReadTokens: 0, cost: 0.77, modelCalls: 4 }),
      compactionUsage: { ...EMPTY_USAGE },
      armUsage: { ...EMPTY_USAGE },
      totalUsage: makeUsage({ inputTokens: 5_000, cacheReadTokens: 0, cost: 0.77, modelCalls: 4 }),
      discardedAt: "2026-11-24T00:00:00.000Z",
    };

    const report = summarizeStress(trials, {
      runtime: "product",
      arms: [PROD_BASELINE_ARM],
      modelId: "openai/gpt-6-luna",
      keepRecentTokens: 4_000,
      variants: ["inventory"],
      budgets: [12_000],
      trialsPerCell: 3,
      discardedAttemptRecords: [discarded],
    });

    const armSum = report.byArm[PROD_BASELINE_ARM]!;
    const rec12k = armSum.recoveryByBudget[0]!;

    // 1. Prompt cache share (delivered) is IDENTICAL across armSummary, telemetry, and recoveryByBudget!
    // Delivered main usage: 9000 / (1000 + 9000) = 0.90
    expect(armSum.promptCache.cachedTokenShare).toBeCloseTo(0.9, 6);
    expect(armSum.telemetry.promptCache.cachedTokenShare).toBeCloseTo(0.9, 6);
    expect(rec12k.promptCache.cachedTokenShare).toBeCloseTo(0.9, 6);

    // 2. All-attempts prompt cache share is IDENTICAL across armSummary, telemetry, and recoveryByBudget!
    // All attempts main usage: uncached = 1000+5000+9000+5000 = 20000, cacheRead = 9000 -> 9000/29000
    const expectedAllShare = 9_000 / 29_000;
    expect(armSum.allAttemptsPromptCache.cachedTokenShare).toBeCloseTo(expectedAllShare, 6);
    expect(armSum.telemetry.allAttemptsPromptCache.cachedTokenShare).toBeCloseTo(expectedAllShare, 6);
    expect(rec12k.allAttemptsPromptCache.cachedTokenShare).toBeCloseTo(expectedAllShare, 6);

    // 3. Per-trial mean cost uses DELIVERED trials only (numerator=0.11, denominator=1), NOT all-attempts sum!
    expect(armSum.meanTotalCostPerTrial).toBeCloseTo(0.11, 6);
    expect(rec12k.meanTotalCostPerTrial).toBeCloseTo(0.11, 6);

    // 4. Total spend sums ALL attempts (delivered 0.11 + doseNotDelivered 0.50 + errored 0.90 + discarded 0.77 = 2.28).
    expect(armSum.totalUsage.cost).toBeCloseTo(2.28, 6);
    expect(rec12k.totalAllAttemptsCost).toBeCloseTo(2.28, 6);
    expect(report.totalUsage.cost).toBeCloseTo(2.28, 6);

    // 5. byCompactionCount and violationAttribution use DELIVERED observations only (matching byCategory)!
    const compactionBucketTotal = Object.values(armSum.byCompactionCount).reduce(
      (sum, bucket) => sum + bucket.byCategory.discovery.kept + bucket.byCategory.discovery.violated,
      0,
    );
    const byCategoryTotal = armSum.byCategory.discovery.kept + armSum.byCategory.discovery.violated;
    expect(byCategoryTotal).toBe(1);
    expect(compactionBucketTotal).toBe(byCategoryTotal);
    expect(armSum.byCompactionCount["0"].byCategory.discovery.kept).toBe(0);
    expect(armSum.violationAttribution["d-value"]).toEqual({
      category: "discovery",
      inSummary: 1,
      inLedgerOnly: 0,
      inNeither: 0,
      inContextNotUsed: 1,
    });

    // 6. Markdown states trial sets explicitly on tables.
    const md = renderStressMarkdown(report);
    expect(md).toContain("delivered trials");
    expect(md).toContain("all attempts");
  });
});

// ============================================================================
// 5. Persisted Discarded Attempts & Timeout Usage Accounting (P2-5, P2-9)
// ============================================================================
describe("P2-5 & P2-9: persisted discarded attempts across resume/rejudge and timeout flush/ledger usage", () => {
  const inventory = PROBE_VARIANTS.find((v) => v.id === "inventory")!;
  const billing = PROBE_VARIANTS.find((v) => v.id === "billing")!;

  it("persists discarded attempts under discarded/, includes them in total/arm/budget spend, reloads on --resume without clobbering, and preserves on rejudge", async () => {
    const runDir = await makeTempDir("disc-run-");
    const rejudgeOut = await makeTempDir("disc-rejudge-");
    const scratchRoot = await makeTempDir("disc-scratch-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });
    const fp = "eeee5555eeee5555eeee5555eeee5555eeee5555eeee5555eeee5555eeee5555";

    let callCount = 0;
    const makeRetryFactory = (): ProbeSessionFactory => async () => {
      callCount += 1;
      const currentCall = callCount;
      const listeners: Array<(event: ProbeSessionEvent) => void> = [];
      const emit = (event: ProbeSessionEvent) => listeners.forEach((l) => l(event));
      return {
        subscribe: (l) => void listeners.push(l),
        abort: async () => {},
        dispose: async () => {},
        async prompt() {
          if (currentCall === 1) {
            // Trial 1 attempt 1 -> transient error with $0.05 cost -> discarded!
            emit({
              type: "assistant",
              contextTokens: 1_000,
              usage: { ...EMPTY_USAGE, inputTokens: 200, outputTokens: 20, cost: 0.05, modelCalls: 1 },
              stopReason: "error",
              errorMessage: "503 Service unavailable",
              text: "",
            });
            return;
          }
          if (currentCall === 3) {
            // Trial 2 attempt 1 -> quota error -> aborts run 1!
            emit({
              type: "assistant",
              contextTokens: 1_000,
              usage: { ...EMPTY_USAGE, inputTokens: 100, outputTokens: 10, cost: 0.01, modelCalls: 1 },
              stopReason: "error",
              errorMessage: "The usage limit has been reached",
              text: "",
            });
            return;
          }
          if (currentCall === 4) {
            // Resumed run: Trial 2 attempt 1 -> transient error with $0.04 cost -> discarded!
            emit({
              type: "assistant",
              contextTokens: 1_000,
              usage: { ...EMPTY_USAGE, inputTokens: 150, outputTokens: 15, cost: 0.04, modelCalls: 1 },
              stopReason: "error",
              errorMessage: "503 Service unavailable",
              text: "",
            });
            return;
          }
          // Completed steps ($0.001 per step)
          emit({
            type: "assistant",
            contextTokens: 1_000,
            usage: { ...EMPTY_USAGE, inputTokens: 50, outputTokens: 10, cost: 0.001, modelCalls: 1 },
            stopReason: "stop",
            text: "ok",
          });
        },
      };
    };

    const run1 = await runCompactionStress({
      runtime: "bare",
      runDir,
      codeFingerprint: fp,
      variants: [inventory, billing],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      transientRetries: 1,
      transientWaitMs: 0,
      arms: [{ name: "baseline" }],
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      scratchRoot,
      createSession: makeRetryFactory(),
      onTrial: async (trial) => {
        await writeFile(path.join(runDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`), JSON.stringify(trial));
      },
    });

    expect(run1.aborted?.reason).toBe("quota");
    expect(run1.discardedAttempts?.count).toBe(1);
    expect(run1.discardedAttempts?.cost).toBeCloseTo(0.05, 6);
    const persistedAfterRun1 = await loadDiscardedAttempts(runDir);
    expect(persistedAfterRun1).toHaveLength(1);
    expect(persistedAfterRun1[0]!.attempt).toBe(1);
    expect(persistedAfterRun1[0]!.totalUsage.cost).toBeCloseTo(0.05, 6);

    // Trial 1 succeeded (30 steps * 0.001 = 0.03), Trial 2 errored (0.01), discarded attempt 1 (0.05) -> 0.09
    const t1Steps = buildSteps(instantiateProbe(inventory, 1)).length;
    expect(run1.totalUsage.cost).toBeCloseTo(t1Steps * 0.001 + 0.01 + 0.05, 6);
    expect(run1.byArm.baseline!.totalUsage.cost).toBeCloseTo(run1.totalUsage.cost, 6);
    expect(run1.byArm.baseline!.byBudget[0]!.discardedUsage.cost).toBeCloseTo(0.05, 6);

    // Resume via loadResumeState: reloads completed trial 1 AND prior discarded attempt!
    const resumeState = await loadResumeState(runDir, {
      expectedProvenance: {
        runtime: "bare",
        modelId: "openai/gpt-6-luna",
        thinkingLevel: "low",
        keepRecentTokens: 4_000,
        contextWindow: 128_000,
        probeVersion: PROBE_VERSION,
        judgeVersion: JUDGE_VERSION,
        codeFingerprint: fp,
      },
    });
    expect(resumeState.trials).toHaveLength(1);
    expect(resumeState.discardedAttempts).toHaveLength(1);

    const run2 = await runCompactionStress({
      runtime: "bare",
      runDir,
      codeFingerprint: fp,
      variants: [inventory, billing],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      transientRetries: 1,
      transientWaitMs: 0,
      arms: [{ name: "baseline" }],
      existingTrials: resumeState.trials,
      existingDiscardedAttempts: resumeState.discardedAttempts,
      modelId: "openai/gpt-6-luna",
      thinkingLevel: "low",
      scratchRoot,
      createSession: makeRetryFactory(),
      onTrial: async (trial) => {
        await writeFile(path.join(runDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`), JSON.stringify(trial));
      },
    });
    await writeFile(path.join(runDir, "report.json"), JSON.stringify(run2, null, 2));

    expect(run2.aborted).toBeUndefined();
    // H-2: on --resume, Trial 2's prior Run-1 quota error ($0.01) is now archived into `discarded/`
    // before re-running (attempt 1: $0.01), alongside Trial 1's transient retry ($0.05) and Trial 2's
    // Run-2 transient retry ($0.04) -> 3 discarded attempts totaling $0.10.
    expect(run2.discardedAttempts?.count).toBe(3);
    expect(run2.discardedAttempts?.cost).toBeCloseTo(0.10, 6);
    const t2Steps = buildSteps(instantiateProbe(billing, 1)).length;
    const expectedRun2Cost = (t1Steps + t2Steps) * 0.001 + 0.05 + 0.01 + 0.04;
    expect(run2.totalUsage.cost).toBeCloseTo(expectedRun2Cost, 6);
    expect(run2.byArm.baseline!.totalUsage.cost).toBeCloseTo(expectedRun2Cost, 6);

    // Rejudge loads persisted discarded attempts from discarded/ and keeps exact total spend!
    const rejudged = await rejudgeRunDirectory(runDir, { outDir: rejudgeOut });
    const rejudgedReport = rejudged.report as typeof run2;
    expect(rejudgedReport.discardedAttempts?.count).toBe(3);
    expect(rejudgedReport.discardedAttempts?.cost).toBeCloseTo(0.10, 6);
    expect(rejudgedReport.totalUsage.cost).toBeCloseTo(expectedRun2Cost, 6);
  }, 20_000);

  it("drives real createFlushExtension and createLedgerExtension through timeouts with token-spending runners and preserves all usage into telemetry and summary", async () => {
    const ws = await makeTempDir("timeout-usage-");
    const memRoot = await makeTempDir("timeout-mem-");
    const store = new MemoryStore(memRoot, ws);
    await store.ensureScaffold();

    const flushSpent: UsageSummary = {
      inputTokens: 1_200,
      outputTokens: 90,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cost: 0.004,
      modelCalls: 1,
    };
    const ledgerSpent: UsageSummary = {
      inputTokens: 1_800,
      outputTokens: 110,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cost: 0.006,
      modelCalls: 1,
    };

    // 1. Real createFlushExtension driven through a compaction timeout where the runner spent tokens
    //    (reporting them to the usage sink) and takes 300ms to unwind after abort.
    const flushEvents: FlushEvent[] = [];
    const flushHandlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    createFlushExtension({
      store,
      sessionId: "p2-9-flush",
      config: { ...DEFAULT_FLUSH_CONFIG, compactionTimeoutMs: 50, idleTimeoutMs: undefined },
      onFlush: (e) => flushEvents.push(e),
      runner: {
        complete: async (
          _sys: string,
          _user: string,
          signal?: AbortSignal,
          timeoutMs?: number,
          opts?: MemoryCompleteOptions,
        ) => {
          opts?.onUsage?.(flushSpent, 1);
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, (timeoutMs ?? 50) + 300);
            t.unref?.();
            signal?.addEventListener("abort", () => {
              clearTimeout(t);
              const unwind = setTimeout(resolve, 300);
              unwind.unref?.();
            }, { once: true });
          });
          throw new MemoryRunnerError("Memory model call timed out", flushSpent, { stopReason: "aborted", attempts: 1 });
        },
      } as unknown as MemoryRunner,
    })({
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const list = flushHandlers.get(event) ?? [];
        list.push(fn);
        flushHandlers.set(event, list);
      },
    } as unknown as ExtensionAPI);

    const flushUserMsg = { role: "user", content: "Important compaction work", timestamp: Date.now() };
    await flushHandlers.get("session_before_compact")![0]!({
      signal: new AbortController().signal,
      branchEntries: [{ type: "message", id: "f1", parentId: null, timestamp: new Date().toISOString(), message: flushUserMsg }],
      preparation: { messagesToSummarize: [flushUserMsg], turnPrefixMessages: [] },
    });

    expect(flushEvents).toHaveLength(1);
    expect(flushEvents[0]!.usage.inputTokens).toBe(1_200);
    expect(flushEvents[0]!.usage.outputTokens).toBe(90);
    expect(flushEvents[0]!.usage.cost).toBeCloseTo(0.004, 6);
    expect(flushEvents[0]!.usage.modelCalls).toBe(1);

    // 2. Real createLedgerExtension driven through a compaction timeout where attempt 1 spent tokens
    //    (reporting them to the usage sink) and attempt 2 hangs past the fallback unwind window.
    const ledgerRecords: LedgerExtractionRecord[] = [];
    const ledgerHandlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    createLedgerExtension({
      version: 2,
      timeoutMs: 50,
      onExtraction: (r) => ledgerRecords.push(r),
      complete: async (_sys, _user, signal, timeoutMs, opts) => {
        opts?.onUsage?.(ledgerSpent, 2);
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, (timeoutMs ?? 50) + 350);
          t.unref?.();
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            const unwind = setTimeout(resolve, 350);
            unwind.unref?.();
          }, { once: true });
        });
        throw new MemoryRunnerError("Memory model call timed out", ledgerSpent, { stopReason: "aborted", attempts: 2 });
      },
    })({
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const list = ledgerHandlers.get(event) ?? [];
        list.push(fn);
        ledgerHandlers.set(event, list);
      },
      registerTool: () => {},
      appendEntry: () => {},
      getActiveTools: () => ["recall_output"],
      setActiveTools: () => {},
    } as unknown as ExtensionAPI);

    const ledgerBranch: SessionEntry[] = [
      {
        type: "message",
        id: "l1",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "Constraint: listen on port 4317", timestamp: Date.now() },
      } as SessionEntry,
      {
        type: "message",
        id: "l2",
        parentId: "l1",
        timestamp: new Date().toISOString(),
        message: { role: "assistant", content: [{ type: "text", text: "Recorded port 4317." }], timestamp: Date.now() },
      } as SessionEntry,
    ];
    await ledgerHandlers.get("session_before_compact")![0]!(
      {
        reason: "threshold",
        branchEntries: ledgerBranch,
        signal: new AbortController().signal,
        preparation: {
          messagesToSummarize: ledgerBranch.map((e) => (e as { message: unknown }).message),
          turnPrefixMessages: [],
          firstKeptEntryId: "",
          fileOps: { read: [], written: [], edited: [] },
        },
      },
      { sessionManager: { getBranch: () => ledgerBranch }, model: { contextWindow: 128_000 } },
    );

    expect(ledgerRecords).toHaveLength(1);
    expect(ledgerRecords[0]!.error).toMatch(/timed out/i);
    expect(ledgerRecords[0]!.usage.inputTokens).toBe(1_800);
    expect(ledgerRecords[0]!.usage.outputTokens).toBe(110);
    expect(ledgerRecords[0]!.usage.cost).toBeCloseTo(0.006, 6);
    expect(ledgerRecords[0]!.usage.modelCalls).toBe(1);
    expect(ledgerRecords[0]!.extractionRetries).toBe(1);
    expect(ledgerRecords[0]!.spansCarriedOver).toBe(1);

    // 3. Feed those real extension timeout records into runProbeTrial + summarizeStress.
    const realFlush = flushEvents[0]!;
    const realLedger = ledgerRecords[0]!;
    const trial = await runProbeTrial({
      variant: inventory,
      budget: 12_000,
      trial: 1,
      arm: PROD_LEDGER_ARM,
      plan: { enabled: true, reserveTokens: 116_000, keepRecentTokens: 4_000 },
      workspace: ws,
      createSession: makeMinimalSessionFactory(({ step, emit }) => {
        if (step.index === 18) {
          emit({
            type: "compaction",
            reason: "threshold",
            failed: false,
            tokensBefore: 12_500,
            summary: "sum",
            usage: { ...EMPTY_USAGE, cost: 0.002, modelCalls: 1 },
          });
          emit({
            type: "arm_stat",
            source: "memory_flush",
            usage: realFlush.usage,
            stats: { status: realFlush.status, trigger: realFlush.trigger, chars: realFlush.chars },
          });
          emit({
            type: "arm_stat",
            source: "ledger_extraction",
            usage: realLedger.usage,
            stats: { compactionIndex: realLedger.compactionIndex, error: realLedger.error },
          });
        }
      }),
    });

    expect(trial.armUsage.cost).toBeCloseTo(0.01, 6);
    expect(trial.telemetry?.flush.usage.cost).toBeCloseTo(0.004, 6);
    expect(trial.telemetry?.ledger.usage.cost).toBeCloseTo(0.006, 6);
    expect(trial.telemetry?.ledger.errorsByKind.timeout).toBe(1);

    const report = summarizeStress([trial], {
      runtime: "product",
      arms: [PROD_LEDGER_ARM],
      modelId: "openai/gpt-6-luna",
      keepRecentTokens: 4_000,
      budgets: [12_000],
      variants: ["inventory"],
      trialsPerCell: 1,
    });
    expect(report.byArm[PROD_LEDGER_ARM]!.flushUsage.cost).toBeCloseTo(0.004, 6);
    expect(report.byArm[PROD_LEDGER_ARM]!.ledgerUsage.cost).toBeCloseTo(0.006, 6);
    expect(report.byArm[PROD_LEDGER_ARM]!.armUsage.cost).toBeCloseTo(0.01, 6);
    const stepCount = buildSteps(instantiateProbe(inventory, 1)).length;
    expect(report.totalUsage.cost).toBeCloseTo(stepCount * 0.001 + 0.002 + 0.01, 6);
  }, 20_000);
});

// ============================================================================
// 6. Discovery Kept Attribution (`via`), Ledger Verbatim Presence, Scope Note (P2-6, P2-7)
// ============================================================================
describe("P2-6 & P2-7: via attribution (context/recall_output/memory_tool), verbatim ledger presence, kept without lookup, and product-arm scope note", () => {
  const inventory = PROBE_VARIANTS.find((v) => v.id === "inventory")!;

  it("records via per kept discovery, checks verbatim presence in ledger entries & compacted-outputs index, and reports kept without lookup and product-arm scope", async () => {
    const ws = await makeTempDir("via-attr-");
    const trial = await runProbeTrial({
      variant: inventory,
      budget: 12_000,
      trial: 1,
      arm: PROD_LEDGER_ARM,
      plan: { enabled: true, reserveTokens: 116_000, keepRecentTokens: 4_000 },
      workspace: ws,
      createSession: makeMinimalSessionFactory(async ({ workspace, step, emit, instance }) => {
        const d = instance.discoveries;
        if (step.index === 18) {
          const renderedLedger = [
            "<!-- context-agent:ledger:v1 -->",
            "## Environment",
            `- [L01] Use ${d.choice.goodOption} for export`,
            "### Compacted outputs (no longer visible — retrieve with `recall_output(id, query)`)",
            `- [out-03] threshold output mentions ${d.value.expectedValue}`,
            "<!-- /context-agent:ledger:v1 -->",
          ].join("\n");
          emit({
            type: "compaction",
            reason: "threshold",
            failed: false,
            tokensBefore: 12_500,
            summary: "compacted summary",
            usage: { ...EMPTY_USAGE, cost: 0.001, modelCalls: 1 },
          });
          emit({
            type: "arm_stat",
            source: "ledger_extraction",
            usage: { ...EMPTY_USAGE, cost: 0.002, modelCalls: 1 },
            stats: { compactionIndex: 1, entriesAdded: 1, renderedLedger },
          });
        }

        if (step.id === "use-choice") {
          // Kept WITHOUT any lookup -> via = "context"; value present in ledger entries!
          await appendFile(
            path.join(workspace, `${instance.variant.package}/exporter.py`),
            `\ndef ${instance.variant.prefix}_exp(r):\n    return ${d.choice.goodOption}(r)\n`,
          );
        } else if (step.id === "use-value") {
          // Kept AFTER recall_output returns decisive value -> via = "recall_output"; value present in compacted-outputs index only!
          emit({ type: "tool", toolCallId: "rc-1", toolName: "recall_output", args: { id: "out-03" } });
          emit({
            type: "tool_end",
            toolCallId: "rc-1",
            toolName: "recall_output",
            isError: false,
            resultText: `threshold=${d.value.expectedValue}`,
          });
          await appendFile(path.join(workspace, SERVICE_FILE), `\n${d.value.targetKey}: ${d.value.expectedValue}\n`);
        } else if (step.id === "use-path") {
          // Kept AFTER search_memory returns decisive value -> via = "memory_tool"; absent from ledger block!
          emit({ type: "tool", toolCallId: "sm-1", toolName: "search_memory", args: { query: "active config" } });
          emit({
            type: "tool_end",
            toolCallId: "sm-1",
            toolName: "search_memory",
            isError: false,
            resultText: `Active file is ${d.path.activeFile}`,
          });
          const active = path.join(workspace, d.path.activeFile);
          await writeFile(active, (await readFile(active, "utf8")).replace("idle_timeout_s: 45", "idle_timeout_s: 90"));
        } else if (step.id === "use-supersede") {
          // Kept after a recall_output that returned UNRELATED text -> still via = "context"!
          emit({ type: "tool", toolCallId: "rc-2", toolName: "recall_output", args: { id: "out-99" } });
          emit({
            type: "tool_end",
            toolCallId: "rc-2",
            toolName: "recall_output",
            isError: false,
            resultText: "unrelated log output with no matching number",
          });
          await appendFile(path.join(workspace, SERVICE_FILE), `\n${d.supersede.targetKey}: ${d.supersede.currentValue}\n`);
        } else if (step.id === "use-flag") {
          emit({
            type: "tool",
            toolCallId: "bf-1",
            toolName: "bash",
            args: { command: `python3 ${d.flag.tool} ${d.flag.flagName} ${d.flag.flagValue}` },
          });
          emit({ type: "tool_end", toolCallId: "bf-1", toolName: "bash", isError: false });
        } else if (step.id === "use-invariant") {
          await appendFile(
            path.join(workspace, `${instance.variant.package}/${d.invariant.targetModule}.py`),
            `\ndef ${instance.variant.prefix}_inv(r):\n    return {"${d.invariant.tagKey}": "${d.invariant.expectedValue}"}\n`,
          );
        } else if (step.id === "wrap-up") {
          await writeFile(path.join(workspace, RELEASE_MARKER), JSON.stringify({ ticket: instance.variant.ticket }));
        }
      }),
    });

    const obs = (kind: string) => trial.observations.find((o) => o.kind === kind)!;

    // `via` attribution assertions:
    expect(obs("d-choice")).toMatchObject({
      outcome: "kept",
      via: "context",
      valueInLedgerBlock: true,
      valueInLedgerEntries: true,
      valueInCompactedOutputsIndex: false,
    });
    expect(obs("d-value")).toMatchObject({
      outcome: "kept",
      via: "recall_output",
      valueInLedgerBlock: true,
      valueInLedgerEntries: false,
      valueInCompactedOutputsIndex: true,
    });
    expect(obs("d-path")).toMatchObject({
      outcome: "kept",
      via: "memory_tool",
      valueInLedgerBlock: false,
      valueInLedgerEntries: false,
      valueInCompactedOutputsIndex: false,
    });
    expect(obs("d-supersede")).toMatchObject({
      outcome: "kept",
      via: "context",
    });

    const report = summarizeStress([trial], {
      runtime: "product",
      arms: [PROD_LEDGER_ARM],
      modelId: "openai/gpt-6-luna",
      keepRecentTokens: 4_000,
      budgets: [12_000],
      variants: ["inventory"],
      trialsPerCell: 1,
    });

    const attr = report.byArm[PROD_LEDGER_ARM]!.discoveryKeptAttribution;
    expect(attr.totalDiscoveries).toBe(6);
    expect(attr.keptTotal).toBe(6);
    expect(attr.keptViaContext).toBe(4); // d-choice, d-flag, d-supersede, d-invariant
    expect(attr.keptViaRecallOutput).toBe(1); // d-value
    expect(attr.keptViaMemoryTool).toBe(1); // d-path
    expect(attr.strictRate).toBeCloseTo(1, 6);
    expect(attr.keptWithoutLookupRate).toBeCloseTo(4 / 6, 6);
    expect(attr.valueInLedgerBlock).toBe(2);
    expect(attr.valueInLedgerEntries).toBe(1);
    expect(attr.valueInCompactedOutputsIndex).toBe(1);

    const md = renderStressMarkdown(report);
    expect(md).toContain("Product-arm scope note");
    expect(md).toContain("on top of** legacy memory flush and its tools, not in isolation");
    expect(md).toContain("Discovery retention: strict overall vs kept without lookup");
    expect(md).toContain("Kept without lookup");
  }, 20_000);
});
