import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getRoleContract } from "../src/agent-runtime/contracts.js";
import { importPiConfiguration } from "../src/app-shell/pi-config-import.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createEvaluationCommand, evaluationMatrix } from "../src/evaluation/adapter.js";
import { EvaluationArtifactStore } from "../src/evaluation/artifacts.js";
import { createEvaluationBindings, createEvaluationManifest, EVALUATION_VARIANTS, OPENAI_CODEX_EVALUATION_MODELS, OPENAI_CODEX_PRODUCT_MODELS } from "../src/evaluation/config.js";
import { featuresForVariant, productFeatures } from "../src/evaluation/features.js";
import { createDelegationTools } from "../src/orchestration/delegation-tools.js";
import { comparePaired, summarizeVariant, type EvaluationUsage, type TrialResult } from "../src/evaluation/metrics.js";
import { DEFAULT_ISOLATED_IMAGE } from "../src/sandbox/docker-backend.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { createMemoryTools } from "../src/memory/memory-tools.js";
import { NodeSqliteStore } from "../src/memory/sqlite.js";

const usage = (cost = 0): EvaluationUsage => ({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, cost, modelCalls: 1, toolCalls: 1 });
const tasks = [{ id: "task-a", instruction: "Complete A" }, { id: "task-b", instruction: "Complete B" }];

function manifest() {
  return createEvaluationManifest({
    runId: "stage9-test", dataset: { name: "fixture", version: "1" }, tasks, seeds: [7],
    variants: ["pi-baseline", "full"], models: OPENAI_CODEX_EVALUATION_MODELS,
    productVersion: "0.1.0", piVersion: "0.84.1", image: DEFAULT_ISOLATED_IMAGE,
    command: ["harbor", "run"], createdAt: "2026-08-22T00:00:00.000Z",
  });
}

function trial(taskId: string, variant: TrialResult["variant"], outcome: TrialResult["outcome"], cost = 0): TrialResult {
  return { taskId, seed: 7, variant, outcome, verifierPassed: outcome === "success", durationMs: 100, usage: usage(cost) };
}

describe("stage 9 evaluation", () => {
  it("fixes model bindings and produces deterministic isolated command cells", async () => {
    const value = manifest();
    expect(createEvaluationBindings(value.models).require("research")).toMatchObject({ modelId: "gpt-5.6-luna", thinkingLevel: "low" });
    expect(createEvaluationBindings(value.models).require("shadow")).toMatchObject({ modelId: "gpt-5.6-sol", thinkingLevel: "off" });
    expect(createEvaluationBindings(OPENAI_CODEX_PRODUCT_MODELS).require("shadow")).toMatchObject({ modelId: "gpt-5.6-sol", thinkingLevel: "low" });
    expect(featuresForVariant("delegation")).toEqual({ delegation: true, gssc: false, memory: false, shadow: false });
    // Long-term memory is cross-session state, so no evaluation variant enables it, and there is no
    // memory variant. The product enables it like any other governed feature.
    expect(featuresForVariant("full")).toEqual({ delegation: true, gssc: true, memory: false, shadow: true });
    expect(EVALUATION_VARIANTS).not.toContain("memory");
    expect(productFeatures()).toEqual({ delegation: true, gssc: true, memory: true, shadow: true });
    // Regression: the product must not inherit the benchmark's memory restriction.
    expect(productFeatures().memory).toBe(true);
    expect(featuresForVariant("full").memory).toBe(false);
    // Every checked-in model profile must bind the memory tier the runtime requires.
    for (const file of ["openai-codex.json", "openai-codex-product.json"]) {
      const profile = JSON.parse(await readFile(path.resolve("evaluation/configs", file), "utf8"));
      expect(profile.memory).toMatchObject({ provider: "openai-codex", modelId: "gpt-5.6-luna" });
    }
    expect(evaluationMatrix(value)).toHaveLength(4);
    const full = createEvaluationCommand(value, "full", tasks[0]!, 7, { piAgentDirectory: "/pi" });
    expect(full.args).toContain("--isolated");
    expect(full.args).toContain("gpt-5.6-sol");
    expect(full.env.CONTEXT_AGENT_EVAL_SEED).toBe("7");
    const baseline = createEvaluationCommand(value, "pi-baseline", tasks[0]!, 7, { piAgentDirectory: "/pi" });
    expect(baseline.args).toContain("--no-extensions");
    expect(baseline.env.PI_CODING_AGENT_DIR).toBe("/pi");
  });

  it("keeps checked-in product and benchmark model profiles distinct", async () => {
    const benchmark = JSON.parse(await readFile(path.resolve("evaluation/configs/openai-codex.json"), "utf8"));
    const product = JSON.parse(await readFile(path.resolve("evaluation/configs/openai-codex-product.json"), "utf8"));
    expect(benchmark.evidenceShadow.thinkingLevel).toBe("off");
    expect(product.evidenceShadow.thinkingLevel).toBe("low");
    expect(product.orchestrator).toEqual(benchmark.orchestrator);
  });

  it("routes model-callable delegation through the governed scheduler", async () => {
    const requests: unknown[] = [];
    const exchanges: unknown[] = [];
    const tools = createDelegationTools({
      projectId: "/project", taskId: () => "task-1", contextPacket: () => ({ id: "packet-1", rendered: "context" }),
      plan: () => ({ id: "task-1", goal: "change", status: "running", revision: 1, risks: [],
        acceptanceCriteria: [{ id: "a", description: "verified" }],
        steps: [{ id: "s", description: "change", status: "running", owner: "execution", dependsOn: [], affectedFiles: [] }] }),
      onDispatch: async (role, exchange) => { exchanges.push({ role, ...exchange }); },
      scheduler: { schedule: async (request) => {
        requests.push(request);
        return { runId: "run-1", status: "completed", summary: "done", evidence: [], validation: [], changedFiles: [],
          workingNotes: [], usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 1 } };
      } },
    });
    const research = tools.find((tool) => tool.name === "delegate_research")!;
    // Research is described by what it is for, not only by what it cannot do: a purely prohibitive
    // affordance drove routing to collapse onto Execution.
    expect(research.description).toContain("Delegate reading-heavy investigation");
    expect(research.promptGuidelines?.join(" ")).toContain("Reach for delegate_research");
    expect(getRoleContract("research").systemPrompt).toContain("Deliver the parts that files can answer");
    const execution = tools.find((tool) => tool.name === "delegate_execution")!;
    const output = await execution.execute("call", { task: "change files", stepId: "s" }, undefined, undefined, {} as never);
    expect(requests[0]).toMatchObject({ role: "execution", requestedBy: "orchestrator", taskId: "task-1", contextPacketId: "packet-1" });
    expect(exchanges[0]).toMatchObject({ role: "execution", task: "change files", contextPacketId: "packet-1", context: "context" });
    expect(JSON.stringify(output)).toContain("execution run run-1: completed");
    // A read-only sounding Execution assignment is advised against, not refused: the wording-based
    // refusal would have rejected two runs the four-task pilot recorded as correct.
    const verify = await execution.execute("verify-call", { task: "Perform a final read-only runtime verification", stepId: "s" }, undefined, undefined, {} as never);
    expect(JSON.stringify(verify)).toContain("Advisory: this assignment reads as read-only");
    expect(requests).toHaveLength(2);
  });

  it("writes user-requested memory and searches pending session notes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "context-agent-stage9-memory-"));
    try {
      const store = new MemoryStore(root, "/project");
      await store.ensureScaffold();
      const tools = createMemoryTools({ store, projectId: "/project", sessionId: "session" });
      const remember = tools.find((tool) => tool.name === "remember")!;
      await remember.execute("call", { content: "service port is 4317", scope: "workspace" }, undefined, undefined, {} as never);
      expect(await store.readCurated("workspace")).toContain("service port is 4317");

      await store.writeSessionNote("session", "## Technical context\n- the collector listens on 4317");
      const search = tools.find((tool) => tool.name === "search_memory")!;
      const found = JSON.stringify(await search.execute("call", { query: "collector" }, undefined, undefined, {} as never));
      expect(found).toContain("listens on 4317");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("excludes infrastructure failures and computes paired bootstrap metrics", () => {
    const trials = [
      trial("task-a", "pi-baseline", "capability_failure", 1), trial("task-a", "full", "success", 2),
      trial("task-b", "pi-baseline", "success", 1), trial("task-b", "full", "infrastructure_failure", 2),
    ];
    const full = summarizeVariant("full", trials);
    expect(full.success).toMatchObject({ numerator: 1, denominator: 1, rate: 1 });
    expect(full.infrastructureFailures).toBe(1);
    const paired = comparePaired("pi-baseline", "full", trials, { samples: 100, bootstrapSeed: 1 });
    expect(paired.pairs).toBe(1);
    expect(paired.successRateDifference).toBe(1);
    expect(paired.candidateOnlySuccesses).toEqual(["task-a:7"]);
  });

  it("writes reproducible manifests, raw trials, and unified summaries", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "context-agent-eval-"));
    const store = new EvaluationArtifactStore(root, manifest());
    await store.initialize();
    await store.appendTrial(trial("task-a", "pi-baseline", "capability_failure", 1));
    await store.appendTrial(trial("task-a", "full", "success", 2));
    const summary = await store.writeSummary();
    expect(summary.comparisons[0]?.successRateDifference).toBe(1);
    expect(await readFile(path.join(store.directory, "summary.md"), "utf8")).toContain("Bootstrap 95% CI");
  });

  it("defines all eight required cross-session evaluation classes", async () => {
    const fixture = JSON.parse(await readFile(path.resolve("evaluation/tasks/cross-session.json"), "utf8"));
    expect(new Set(fixture.scenarios.map((item: { class: string }) => item.class))).toEqual(new Set([
      "correct_recall", "irrelevant_pollution", "cross_project_isolation", "exclusion_correctness",
      "contradiction_resolution", "noise_resistance", "incorrect_inference", "memory_cost",
    ]));
  });
});

describe("explicit Pi configuration import", () => {
  it("copies only selected providers into product-owned private files", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "context-agent-import-"));
    const source = path.join(root, "pi");
    const paths = resolveProductPaths({ HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "data"), XDG_CACHE_HOME: path.join(root, "cache") }, "linux");
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "auth.json"), JSON.stringify({ "openai-codex": { type: "oauth", access: "secret" }, other: { key: "no" } }));
    await writeFile(path.join(source, "models.json"), JSON.stringify({ providers: { "openai-codex": { modelOverrides: {} }, other: {} } }));
    const result = await importPiConfiguration({ paths, providers: ["openai-codex"], sourceDirectory: source });
    expect(result.credentialsImported).toEqual(["openai-codex"]);
    expect(JSON.parse(await readFile(paths.authFile, "utf8"))).toEqual({ "openai-codex": { type: "oauth", access: "secret" } });
    expect(JSON.parse(await readFile(paths.modelsFile, "utf8")).providers.other).toBeUndefined();
    expect((await stat(paths.authFile)).mode & 0o777).toBe(0o600);
  });
});
