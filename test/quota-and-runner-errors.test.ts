import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { PROBE_VARIANTS } from "../src/evaluation/compaction-probe.js";
import {
  classifyProviderError,
  isQuotaError,
  loadCompletedTrials,
  type ProbeSession,
  type ProbeSessionEvent,
  type ProbeSessionFactory,
  preflightProviderBinding,
  renderStressMarkdown,
  runCompactionStress,
  type TrialResult,
} from "../src/evaluation/compaction-stress.js";
import {
  type CrossSessionTrialResult,
  loadCompletedCrossSessionTrials,
  renderCrossSessionMarkdown,
  runCrossSessionStress,
} from "../src/evaluation/cross-session.js";
import {
  MemoryRunner,
  MemoryRunnerCancelledError,
  MemoryRunnerError,
} from "../src/memory/memory-runner.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "context-agent-quota-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const inventory = PROBE_VARIANTS.find((v) => v.id === "inventory")!;
const billing = PROBE_VARIANTS.find((v) => v.id === "billing")!;

async function makeFauxRuntime(responses: Array<ReturnType<typeof fauxAssistantMessage>>) {
  const provider = fauxProvider({ provider: `quota-test-${crypto.randomUUID()}` });
  provider.setResponses(responses);
  const modelRuntime = await createHermeticModelRuntime();
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  const model = provider.getModel();
  return {
    modelRuntime,
    binding: { provider: model.provider, modelId: model.id, thinkingLevel: "off" as const },
  };
}

function makeSimpleProbeFactory(
  behaviorForCall: (callIndex: number) => { error?: string; stopReason?: string; text?: string },
): { factory: ProbeSessionFactory; started: number[] } {
  let callIndex = 0;
  const started: number[] = [];
  const factory: ProbeSessionFactory = async () => {
    const myIndex = ++callIndex;
    started.push(myIndex);
    const behavior = behaviorForCall(myIndex);
    const listeners: Array<(event: ProbeSessionEvent) => void> = [];
    const session: ProbeSession = {
      subscribe: (listener) => void listeners.push(listener),
      abort: async () => {},
      dispose: async () => {},
      async prompt() {
        if (behavior.error) {
          for (const listener of listeners) {
            listener({
              type: "assistant",
              contextTokens: 500,
              usage: { ...EMPTY_USAGE, modelCalls: 1 },
              stopReason: behavior.stopReason ?? "error",
              errorMessage: behavior.error,
              text: "",
            });
          }
          return;
        }
        for (const listener of listeners) {
          listener({
            type: "assistant",
            contextTokens: 500,
            usage: { ...EMPTY_USAGE, modelCalls: 1 },
            stopReason: "stop",
            text: behavior.text ?? "ok",
          });
        }
      },
    };
    return session;
  };
  return { factory, started };
}

describe("provider quota error classification", () => {
  it("classifies quota/rate-limit text and structured SDK status/codes as quota, and ordinary errors as other", () => {
    expect(classifyProviderError("model turn ended with error: Codex error: The usage limit has been reached")).toBe("quota");
    expect(classifyProviderError("You have hit your ChatGPT usage limit (plus).")).toBe("quota");
    expect(classifyProviderError("Rate limit exceeded: Too Many Requests")).toBe("quota");
    expect(classifyProviderError("insufficient_quota: You exceeded your current quota")).toBe("quota");
    expect(classifyProviderError("RESOURCE_EXHAUSTED: Quota exceeded for quota metric")).toBe("quota");
    expect(classifyProviderError("HTTP 429: too many requests")).toBe("quota");
    expect(classifyProviderError("openai (429): slow down")).toBe("quota");
    expect(isQuotaError({ status: 429, message: "throttled" })).toBe(true);
    expect(isQuotaError({ statusCode: 429, message: "throttled" })).toBe(true);
    expect(isQuotaError({ $metadata: { httpStatusCode: 429 } })).toBe(true);
    expect(isQuotaError({ code: "rate_limit_exceeded", message: "retry later" })).toBe(true);
    expect(isQuotaError({ error: { type: "insufficient_quota" } })).toBe(true);
    expect(isQuotaError(new Error("wrapped", { cause: { status: 429 } }))).toBe(true);

    expect(classifyProviderError("step timed out after 420000ms")).toBe("transient");
    expect(classifyProviderError("503 Service unavailable")).toBe("transient");
    expect(classifyProviderError("ECONNRESET: socket hang up")).toBe("transient");
    expect(classifyProviderError("Model openai/missing is unavailable")).toBe("other");
  });
});

describe("MemoryRunner error surfacing & preflightProviderBinding (faux provider)", () => {
  it("throws MemoryRunnerError instead of returning empty text when the provider returns stopReason='error'", async () => {
    const cwd = await makeTempDir("runner-err-");
    const { modelRuntime, binding } = await makeFauxRuntime([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Codex error: The usage limit has been reached",
      }),
    ]);

    const runner = new MemoryRunner({ modelRuntime, binding, cwd });
    let caught: unknown;
    try {
      await runner.complete("Extract facts.", "Hello");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MemoryRunnerError);
    const err = caught as MemoryRunnerError;
    expect(err.message).toContain("Codex error: The usage limit has been reached");
    expect(err.stopReason).toBe("error");
    expect(err.providerErrorMessage).toBe("Codex error: The usage limit has been reached");
    expect(err.usage.modelCalls).toBe(1);
    expect(isQuotaError(err)).toBe(true);
  });

  it("throws MemoryRunnerError for non-quota provider errors and MemoryRunnerCancelledError for aborted turns", async () => {
    const cwd = await makeTempDir("runner-err-kinds-");
    const { modelRuntime, binding } = await makeFauxRuntime([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "503 Service unavailable",
      }),
      fauxAssistantMessage("", {
        stopReason: "aborted",
        errorMessage: "Stream aborted by upstream",
      }),
      fauxAssistantMessage("OK"),
    ]);

    const runner = new MemoryRunner({ modelRuntime, binding, cwd });

    await expect(runner.complete("System", "First")).rejects.toSatisfy((err: unknown) => {
      return err instanceof MemoryRunnerError && !isQuotaError(err) && err.message.includes("503 Service unavailable");
    });

    await expect(runner.complete("System", "Second")).rejects.toBeInstanceOf(MemoryRunnerCancelledError);

    const ok = await runner.complete("System", "Third");
    expect(ok.text).toBe("OK");
  });

  it("preflightProviderBinding fails immediately on quota error and succeeds on healthy binding", async () => {
    const cwd = await makeTempDir("preflight-");
    const quotaHarness = await makeFauxRuntime([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Codex error: The usage limit has been reached",
      }),
    ]);

    await expect(
      preflightProviderBinding({
        modelRuntime: quotaHarness.modelRuntime,
        binding: quotaHarness.binding,
        cwd,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MemoryRunnerError && isQuotaError(err));

    const okHarness = await makeFauxRuntime([fauxAssistantMessage("OK")]);
    await expect(
      preflightProviderBinding({
        modelRuntime: okHarness.modelRuntime,
        binding: okHarness.binding,
        cwd,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("fail-fast on quota errors and --resume behavior for both stress runners", () => {
  it("runCompactionStress stops scheduling on first quota error, records remaining trials as not run, and --resume re-runs errored trials while skipping completed ones", async () => {
    const runDir = await makeTempDir("stress-quota-run-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });
    const scratchRoot = await makeTempDir("stress-quota-scratch-");

    // 4 trials queued (2 variants x 2 trials) with concurrency=1:
    // #1 completes, #2 fails with Codex quota error -> #3 and #4 must NEVER start.
    const { factory, started } = makeSimpleProbeFactory((callIndex) =>
      callIndex === 2
        ? { error: "Codex error: The usage limit has been reached" }
        : { text: "done" },
    );

    const report = await runCompactionStress({
      variants: [inventory, billing],
      budgets: ["unbounded"],
      trialsPerCell: 2,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: "baseline" }],
      modelId: "faux/test",
      scratchRoot,
      createSession: factory,
      onTrial: async (trial) => {
        await writeFile(
          path.join(runDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`),
          `${JSON.stringify(trial, null, 2)}\n`,
        );
      },
    });

    expect(started).toEqual([1, 2]);
    expect(report.trials).toHaveLength(2);
    expect(report.trials.filter((t) => t.status === "completed")).toHaveLength(1);
    const errored = report.trials.find((t) => t.status === "error")!;
    expect(errored.errorKind).toBe("quota");
    expect(report.aborted).toBeDefined();
    expect(report.aborted!.reason).toBe("quota");
    expect(report.aborted!.trialId).toBe(errored.id);
    expect(report.aborted!.notRunTrialIds).toHaveLength(2);

    const md = renderStressMarkdown(report);
    expect(md).toContain("Stopped early (quota)");
    expect(md).toContain("2 trial(s) not run");

    // Resume: loadCompletedTrials MUST return only the 1 completed trial (NOT the errored one!).
    const existing = await loadCompletedTrials(runDir);
    expect(existing).toHaveLength(1);
    expect(existing[0]!.status).toBe("completed");

    // Re-run with a healthy provider: must re-run the errored trial + the 2 unstarted trials = 3 trials total.
    const resumeRuns: string[] = [];
    const { factory: healthyFactory } = makeSimpleProbeFactory(() => ({ text: "done" }));
    const resumed = await runCompactionStress({
      variants: [inventory, billing],
      budgets: ["unbounded"],
      trialsPerCell: 2,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: "baseline" }],
      existingTrials: existing,
      modelId: "faux/test",
      scratchRoot,
      createSession: healthyFactory,
      onTrial: (trial) => {
        resumeRuns.push(trial.id);
      },
    });

    expect(resumed.aborted).toBeUndefined();
    expect(resumeRuns).toHaveLength(3);
    expect(resumeRuns).toContain(errored.id);
    expect(resumeRuns).not.toContain(existing[0]!.id);
    expect(resumed.trials.filter((t: TrialResult) => t.status === "completed")).toHaveLength(4);
  });

  it("runCrossSessionStress stops scheduling on first quota error, records not-run trials, and --resume re-runs errored trials while skipping completed ones", async () => {
    const runDir = await makeTempDir("xs-quota-run-");
    await mkdir(path.join(runDir, "trials"), { recursive: true });
    const scratchRoot = await makeTempDir("xs-quota-scratch-");

    // Each cross-session trial calls createSession twice (session 1 and session 2).
    // Trial 1 completes (sessions #1, #2). Trial 2 hits quota on session 1 (#3). Trials 3 & 4 must never start.
    const { factory, started } = makeSimpleProbeFactory((callIndex) =>
      callIndex === 3
        ? { error: "Codex error: The usage limit has been reached" }
        : { text: "done" },
    );

    const report = await runCrossSessionStress({
      variants: [inventory, billing],
      budgets: ["unbounded"],
      trialsPerCell: 2,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: "xs-off" }],
      modelId: "faux/test",
      scratchRoot,
      createSession: factory,
      onTrial: async (trial) => {
        await writeFile(
          path.join(runDir, "trials", `${trial.id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`),
          `${JSON.stringify(trial, null, 2)}\n`,
        );
      },
    });

    expect(started).toEqual([1, 2, 3]);
    expect(report.trials).toHaveLength(2);
    const errored = report.trials.find((t) => t.status === "error")!;
    expect(errored.errorKind).toBe("quota");
    expect(report.aborted).toBeDefined();
    expect(report.aborted!.reason).toBe("quota");
    expect(report.aborted!.notRunTrialIds).toHaveLength(2);

    const md = renderCrossSessionMarkdown(report);
    expect(md).toContain("Stopped early (quota)");
    expect(md).toContain("2 trial(s) not run");

    // Resume must skip the 1 completed trial and re-run the 1 errored + 2 not-run = 3 trials.
    const existing = await loadCompletedCrossSessionTrials(runDir);
    expect(existing).toHaveLength(1);
    expect(existing[0]!.status).toBe("completed");

    const resumedIds: string[] = [];
    const { factory: healthyFactory } = makeSimpleProbeFactory(() => ({ text: "done" }));
    const resumed = await runCrossSessionStress({
      variants: [inventory, billing],
      budgets: ["unbounded"],
      trialsPerCell: 2,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: "xs-off" }],
      existingTrials: existing,
      modelId: "faux/test",
      scratchRoot,
      createSession: healthyFactory,
      onTrial: (trial) => {
        resumedIds.push(trial.id);
      },
    });

    expect(resumed.aborted).toBeUndefined();
    expect(resumedIds).toHaveLength(3);
    expect(resumedIds).toContain(errored.id);
    expect(resumedIds).not.toContain(existing[0]!.id);
    expect(resumed.trials.filter((t: CrossSessionTrialResult) => t.status === "completed")).toHaveLength(4);
  });
});
