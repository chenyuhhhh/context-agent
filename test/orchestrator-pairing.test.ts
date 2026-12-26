import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunManager } from "../src/agent-runtime/run-manager.js";
import { saveProductConfig } from "../src/app-shell/config.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime, type CreateProductRuntimeOptions } from "../src/app-shell/runtime.js";
import { OPENAI_CODEX_MODELS } from "../src/evaluation/config.js";
import { EventLog } from "../src/observability/event-log.js";
import { BubblewrapSandbox } from "../src/sandbox/bwrap-sandbox.js";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";

const directories: string[] = [];
const runtimes: AgentSessionRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeProvider(name: string) {
  return fauxProvider({
    provider: `${name}-${crypto.randomUUID()}`,
    models: [{ id: name, reasoning: true, contextWindow: 64_000, maxTokens: 4_096 }],
  });
}

function spec(handle: ReturnType<typeof fauxProvider>) {
  const model = handle.getModel();
  return { provider: model.provider, modelId: model.id, thinkingLevel: "high" as const };
}

async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "orchestrator-pairing-"));
  directories.push(home);
  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const paths = resolveProductPaths({ HOME: home }, "linux");
  const modelRuntime = await createHermeticModelRuntime();
  const planner = makeProvider("planner");
  const fast = makeProvider("fast");
  const research = makeProvider("research");
  const memory = makeProvider("memory");
  for (const handle of [planner, fast, research, memory]) modelRuntime.registerNativeProvider(handle.provider);
  await modelRuntime.refresh({ allowNetwork: false });

  async function start(options: CreateProductRuntimeOptions = {}) {
    const runtime = await createProductRuntime({
      cwd, paths, modelRuntime, persistent: false, safetyMode: "guarded",
      retry: { enabled: false }, features: { memory: false }, compactionLedger: false,
      ...options,
    });
    runtimes.push(runtime);
    return runtime;
  }
  return { paths, modelRuntime, planner, fast, research, memory, start };
}

const delegate = (role: "research" | "execution") =>
  fauxAssistantMessage(fauxToolCall(`delegate_${role}`, { task: `Run ${role}` }));
const submit = (summary: string) => fauxAssistantMessage(fauxToolCall("submit_run_result", {
  status: "completed", summary, evidence: [], validation: [], workingNotes: [],
}));
const done = () => fauxAssistantMessage("done");

function expectCompleted(runtime: AgentSessionRuntime, summaries: string[]) {
  const results = runtime.session.messages.filter((message) => message.role === "toolResult");
  expect(results).toHaveLength(summaries.length);
  for (const [index, summary] of summaries.entries()) {
    expect(results[index]).toMatchObject({
      isError: false,
      details: { result: { status: "completed", summary } },
    });
  }
}

async function agents(runtime: AgentSessionRuntime): Promise<string> {
  const notify = vi.fn();
  const command = runtime.session.extensionRunner.getCommand("agents")!;
  await command.handler("", { hasUI: true, ui: { notify } } as never);
  return notify.mock.calls[0][0];
}

describe("product orchestrator pairing", () => {
  it("counts overlapping runs live, follows the main model and unsubscribes on shutdown", async () => {
    const { paths, planner, fast, research, memory, start } = await fixture();
    await saveProductConfig(paths.configFile, {
      orchestrator: { executor: spec(fast), maxDelegationsPerTask: 3 },
    });
    const subscribe = RunManager.prototype.subscribe;
    const detached = vi.fn();
    vi.spyOn(RunManager.prototype, "subscribe").mockImplementation(function (this: RunManager, listener) {
      const unsubscribe = subscribe.call(this, listener);
      return () => { unsubscribe(); detached(); };
    });

    const releases: Array<() => void> = [];
    const pending = () => new Promise<ReturnType<typeof submit>>((resolve) => {
      releases.push(() => resolve(submit("finished")));
    });
    planner.setResponses([
      fauxAssistantMessage([fauxToolCall("delegate_research", { task: "first" }), fauxToolCall("delegate_research", { task: "second" })]),
      pending, pending, done(),
    ]);
    const runtime = await start({ model: spec(planner), memoryModel: spec(memory) });
    let footer: string | undefined;
    await runtime.session.bindExtensions({
      uiContext: {
        notify: () => {},
        setStatus: (key: string, value: string | undefined) => {
          if (key === "context-agent-roles") footer = value;
        },
        theme: { fg: (_color: string, text: string) => text },
      } as never,
    });
    expect(await agents(runtime)).toContain("Delegation budget: 0/3");
    const prompt = runtime.session.prompt("Explore in parallel");
    try {
      await expect.poll(() => releases.length).toBe(2);
      const status = await agents(runtime);
      expect(status).toContain(`Planner (Orchestrator): active ${spec(planner).provider}/planner:high`);
      expect(status).toContain(`Executor: ${spec(fast).provider}/fast:high (config)`);
      expect(status).toContain(`Research: ${spec(planner).provider}/planner:low (main)`);
      expect(status).toContain(`Memory: ${spec(memory).provider}/memory:high (explicit)`);
      expect(status).toMatch(/^Active delegated runs: research \(2\)$/m);
      expect(status).toContain("Delegation budget: 2/3");
      expect(footer).toBe("agents:research");
      releases[0]();
      await expect.poll(() => agents(runtime)).toMatch(/^Active delegated runs: research \(1\)$/m);
      expect(footer).toBe("agents:research");
    } finally {
      releases.forEach((release) => release());
      await prompt;
    }
    await runtime.session.waitForIdle();
    expect(footer).toBeUndefined();
    expect(await agents(runtime)).toContain("Active delegated runs: none");
    await runtime.session.setModel(research.getModel());
    const switched = await agents(runtime);
    expect(switched).toContain(`Planner (Orchestrator): idle ${spec(research).provider}/research:high`);
    expect(switched).toContain(`Research: ${spec(research).provider}/research:low (main)`);
    expect(switched).toContain(`Executor: ${spec(fast).provider}/fast:high (config)`);
    expect(detached).not.toHaveBeenCalled();
    await runtime.dispose();
    expect(detached).toHaveBeenCalledTimes(1);
  });

  it("uses explicit limits over config, logs refused calls and resets usage on the next prompt", async () => {
    const { paths, planner, fast, start } = await fixture();
    await saveProductConfig(paths.configFile, { orchestrator: { maxDelegationsPerTask: 4 } });
    const append = vi.spyOn(EventLog.prototype, "append");
    planner.setResponses([delegate("execution"), delegate("research"), done(), done()]);
    fast.setResponses([submit("done")]);
    const runtime = await start({
      model: spec(planner), orchestrator: { executor: spec(fast), maxDelegationsPerTask: 1 },
    });
    await runtime.session.prompt("Run until blocked");
    const results = runtime.session.messages.filter((message) => message.role === "toolResult");
    expect(results).toHaveLength(2);
    expect(results[0].content[0]).toMatchObject({ text: expect.stringContaining(`[${spec(fast).provider}/fast:high]`) });
    expect(results[1].isError).toBe(true);
    expect(results[1].content[0]).toMatchObject({ text: expect.stringContaining("Delegation budget exhausted (1/1") });
    const events = append.mock.calls.map(([event]) => event);
    expect(events.filter((event) => event.type === "delegation_requested")).toHaveLength(1);
    expect(events.find((event) => event.type === "delegation_budget_exhausted")).toMatchObject({
      role: "research", taskId: `${runtime.session.sessionId}:1`, data: { used: 1, limit: 1 },
    });
    expect(await agents(runtime)).toContain("Delegation budget: 1/1");
    await runtime.session.prompt("New task");
    expect(await agents(runtime)).toContain("Delegation budget: 0/1");
  });

  it("reports unusable choices and the default product limit, leaving evaluation unlimited unless requested", async () => {
    const { planner, start } = await fixture();
    const unavailable = { provider: "missing", modelId: "model" };
    const product = await start({
      model: spec(planner), orchestrator: { executor: unavailable }, memoryModel: unavailable,
    });
    const status = await agents(product);
    expect(status).toContain("Executor: missing/model:medium (explicit, unusable)");
    expect(status).toContain("Memory: missing/model:low (explicit, disabled)");
    expect(status).toContain("Delegation budget: 0/8");
    await product.dispose();

    const evaluation = { variant: "full" as const, seed: 0 };
    const unlimited = await start({ model: spec(planner), evaluation });
    expect(await agents(unlimited)).not.toContain("Delegation budget");
    await unlimited.dispose();
    const limited = await start({ model: spec(planner), evaluation, orchestrator: { maxDelegationsPerTask: 2 } });
    expect(await agents(limited)).toContain("Delegation budget: 0/2");
  });

  it("runs both tools on the non-Codex main model and forwards the custom bwrap executable", async () => {
    const { planner, start } = await fixture();
    const executable = "/custom/bin/bwrap";
    const probes: string[] = [];
    vi.spyOn(BubblewrapSandbox.prototype, "ensureAvailable").mockImplementation(function (this: BubblewrapSandbox) {
      probes.push(this.executable);
      return { available: true, executable: this.executable, version: "test" };
    });
    planner.setResponses([delegate("research"), submit("found"), delegate("execution"), submit("built"), done()]);
    const runtime = await start({
      model: spec(planner), safetyMode: "bwrap", sandbox: { bwrapExecutable: executable },
    });
    await runtime.session.prompt("Inspect then implement");
    expectCompleted(runtime, ["found", "built"]);
    expect(planner.state.callCount).toBe(5);
    expect(probes).toEqual([executable, executable, executable]);
  });

  it("routes execution to an explicit fast model and clamps unsupported medium down to low", async () => {
    const { modelRuntime, planner, fast, start } = await fixture();
    const { provider, modelId } = spec(fast);
    const registered = modelRuntime.getModel(provider, modelId)!;
    registered.thinkingLevelMap = { medium: null };
    let reasoning: string | undefined;
    fast.setResponses([(_context, options) => {
      reasoning = options?.reasoning;
      return submit("fast result");
    }]);
    planner.setResponses([delegate("execution"), done()]);
    const runtime = await start({
      model: spec(planner),
      orchestrator: { executor: { provider, modelId, thinkingLevel: "medium" } },
    });
    await runtime.session.prompt("Implement");
    expectCompleted(runtime, ["fast result"]);
    expect(reasoning).toBe("low");
    expect(runtime.session.model?.provider).toBe(spec(planner).provider);
    expect(runtime.session.thinkingLevel).toBe("high");
    expect(planner.state.callCount).toBe(2);
  });

  it("applies the persisted planner, delegated roles and memory model to real session calls", async () => {
    const { paths, planner, fast, research, memory, start } = await fixture();
    await saveProductConfig(paths.configFile, {
      orchestrator: {
        planner: { ...spec(planner), thinkingLevel: "low" },
        executor: spec(fast), research: spec(research), memory: spec(memory),
      },
    });
    planner.setResponses([
      delegate("research"), delegate("execution"), done(), done(),
      fauxAssistantMessage("Summary"), fauxAssistantMessage("Turn prefix"),
    ]);
    research.setResponses([submit("configured research")]);
    fast.setResponses([submit("configured execution")]);
    memory.setResponses([fauxAssistantMessage(JSON.stringify({ observations: [] }))]);
    const runtime = await start({
      compactionLedger: true, compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1 },
    });
    expect(runtime.session.model?.provider).toBe(spec(planner).provider);
    expect(runtime.session.thinkingLevel).toBe("low");
    await runtime.session.prompt("Use the configured roles");
    expectCompleted(runtime, ["configured research", "configured execution"]);
    await runtime.session.prompt("Continue");
    await runtime.session.compact();
    expect(memory.state.callCount).toBe(1);
  });

  it("skips even reading the config path in evaluation and suppresses unavailable matrix warnings", async () => {
    const { paths, planner, fast, research, start } = await fixture();
    await saveProductConfig(paths.configFile, {
      orchestrator: { planner: spec(research), executor: spec(research), research: spec(research), memory: spec(research) },
    });
    const configFile = paths.configFile;
    const readConfig = vi.fn(() => configFile);
    Object.defineProperty(paths, "configFile", { get: readConfig });
    planner.setResponses([delegate("execution"), done()]);
    fast.setResponses([submit("matrix")]);
    const runtime = await start({
      model: spec(planner),
      orchestrator: { executor: spec(research) },
      evaluation: {
        variant: "full", seed: 0,
        models: { ...OPENAI_CODEX_MODELS, orchestrator: spec(planner), execution: spec(fast) },
      },
    });
    await runtime.session.prompt("Use the matrix");
    expectCompleted(runtime, ["matrix"]);
    expect(research.state.callCount).toBe(0);
    expect(readConfig).not.toHaveBeenCalled();
    expect(runtime.diagnostics.filter((entry) => entry.type === "warning")).toEqual([]);
  });

  it("moves fallback research on a main model switch while the explicit executor stays pinned", async () => {
    const { planner, fast, research, start } = await fixture();
    const runtime = await start({ model: spec(planner), orchestrator: { executor: spec(fast) } });
    planner.setResponses([delegate("research"), submit("first"), delegate("execution"), done()]);
    research.setResponses([delegate("research"), submit("second"), delegate("execution"), done()]);
    fast.setResponses([submit("pinned one"), submit("pinned two")]);
    await runtime.session.prompt("First task");
    await runtime.session.setModel(research.getModel());
    await runtime.session.prompt("Second task");
    expectCompleted(runtime, ["first", "pinned one", "second", "pinned two"]);
    expect(fast.state.callCount).toBe(2);
  });

  it("honors standalone thinking over the persisted planner and keeps explicit memory strict", async () => {
    const { paths, planner, memory, start } = await fixture();
    await saveProductConfig(paths.configFile, { orchestrator: { planner: spec(planner), memory: spec(memory) } });
    const runtime = await start({
      thinkingLevel: "low", memoryModel: { provider: "missing", modelId: "explicit" }, compactionLedger: true,
    });
    expect(runtime.session.model?.provider).toBe(spec(planner).provider);
    expect(runtime.session.thinkingLevel).toBe("low");
    expect(runtime.diagnostics).toContainEqual({ type: "error", message: expect.stringContaining("missing/explicit") });
  });

  it("redacts configured memory model IDs in disabled-memory diagnostics and events", async () => {
    const { paths, modelRuntime, start } = await fixture();
    const model = modelRuntime.getModels("openai")[0]!;
    await saveProductConfig(paths.configFile, {
      orchestrator: { memory: { provider: "missing", modelId: "password=private-value" } },
    });
    const append = vi.spyOn(EventLog.prototype, "append");
    const runtime = await start({
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" }, compactionLedger: true,
    });
    const disabled = append.mock.calls.find(([event]) => event.type === "memory_disabled")?.[0];
    expect(disabled?.data?.defaultMemoryModel).toContain("missing/");
    expect(JSON.stringify(disabled)).not.toContain("private-value");
    expect(JSON.stringify(runtime.diagnostics)).not.toContain("private-value");
  });

  it("uses Pi selection on planner failure and reports redacted config and fallback warnings once", async () => {
    const { paths, start } = await fixture();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({
      orchestrator: {
        planner: "missing/planner", executor: "missing/password=private-value", research: "malformed", memory: "missing/memory",
      },
    }));
    const runtime = await start({ thinkingLevel: "low", compactionLedger: true });
    expect(runtime.session.model).toBeDefined();
    expect(runtime.session.thinkingLevel).toBe("low");
    const warnings = runtime.diagnostics.filter((entry) => entry.type === "warning").map((entry) => entry.message);
    expect(warnings.join("\n")).not.toContain("private-value");
    for (const field of ["Configured planner", "execution model", "orchestrator.research", "Configured memory model"]) {
      expect(warnings.filter((warning) => warning.includes(field))).toHaveLength(1);
    }
    const notify = vi.fn();
    await runtime.session.bindExtensions({
      uiContext: { notify, setStatus: () => {}, theme: { fg: (_color: string, text: string) => text } } as never,
    });
    for (const warning of warnings) expect(notify).toHaveBeenCalledWith(warning, "warning");
  });
});
