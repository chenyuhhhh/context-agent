import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelBindingRegistry } from "../src/agent-runtime/model-bindings.js";
import { createPiRunSessionFactory, type PiRunSessionFactoryOptions } from "../src/agent-runtime/pi-session-factory.js";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { RunManager } from "../src/agent-runtime/run-manager.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime, type CreateProductRuntimeOptions } from "../src/app-shell/runtime.js";
import { OPENAI_CODEX_MODELS } from "../src/evaluation/config.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const call = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args));
const submit = () => call("submit_run_result", { status: "completed", summary: "done", validation: [], evidence: [] });
const toolNames = (ctx: Context) => ctx.tools?.map((tool) => tool.name) ?? [];
const lastMessage = (ctx: Context) => JSON.stringify(ctx.messages.at(-1));

async function fixture(contextWindow = 64_000) {
  const home = await mkdtemp(path.join(os.tmpdir(), "subagent-capabilities-"));
  directories.push(home);
  const paths = resolveProductPaths({ HOME: home }, "linux");
  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const store = new MemoryStore(paths.memoryDir, cwd);
  await store.ensureScaffold();
  const modelRuntime = await createHermeticModelRuntime();
  const planner = fauxProvider({ provider: `planner-${crypto.randomUUID()}` });
  const worker = fauxProvider({
    provider: `worker-${crypto.randomUUID()}`,
    models: [{ id: "worker", contextWindow, maxTokens: 4096 }],
  });
  modelRuntime.registerNativeProvider(planner.provider);
  modelRuntime.registerNativeProvider(worker.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  const spec = (handle: typeof planner) => ({
    provider: handle.getModel().provider, modelId: handle.getModel().id, thinkingLevel: "off" as const,
  });
  async function delegate(role: "execution" | "research", options: CreateProductRuntimeOptions) {
    planner.setResponses([call(`delegate_${role}`, { task: "Investigate" }), fauxAssistantMessage("done")]);
    const runtime = await createProductRuntime({
      cwd, paths, persistent: false, modelRuntime, model: spec(planner), safetyMode: "guarded",
      orchestrator: { research: spec(worker), executor: spec(worker) }, retry: { enabled: false },
      ...options,
    });
    try {
      await runtime.session.prompt("Delegate the investigation");
      const output = runtime.session.messages.find((message) => message.role === "toolResult");
      expect(output?.details).toMatchObject({ role, result: { status: "completed" } });
    } finally {
      await runtime.dispose();
    }
  }
  function run(compactionLedger: PiRunSessionFactoryOptions["compactionLedger"], signal?: AbortSignal) {
    const manager = new RunManager({
      bindings: new ModelBindingRegistry([{ role: "execution", ...spec(worker) }]),
      createSession: createPiRunSessionFactory({
        cwd, modelRuntime, agentDir: paths.configDir, compactionLedger, retry: { enabled: false },
      }),
    });
    return manager.run({ role: "execution", projectId: cwd, taskId: "task", task: "Inspect metrics", signal });
  }
  return { cwd, paths, store, worker, delegate, run, modelRuntime, spec };
}

describe("read-only research memory", () => {
  it("searches and reads an earlier transcript in dream mode without memory writes or output recall", async () => {
    const { cwd, paths, worker, delegate } = await fixture();
    await mkdir(paths.sessionsDir, { recursive: true });
    const timestamp = new Date(Date.now() - 60_000).toISOString();
    await writeFile(path.join(paths.sessionsDir, "prior-session.jsonl"), [
      { type: "session", id: "prior-session", version: 3, timestamp, cwd },
      { type: "message", id: "entry1", parentId: null, timestamp,
        message: { role: "user", content: [{ type: "text", text: "Use cobalt on port 7712." }] } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n");
    let tools: string[] = [];
    const results: string[] = [];
    worker.setResponses([
      (ctx) => {
        tools = toolNames(ctx);
        return call("search_transcripts", { query: "cobalt" });
      },
      (ctx) => {
        results.push(lastMessage(ctx));
        return call("read_transcript", { session: "prior-session", entry: "entry1" });
      },
      (ctx) => { results.push(lastMessage(ctx)); return submit(); },
    ]);
    await delegate("research", { memoryMode: "dream" });
    expect(tools).toEqual(expect.arrayContaining(["search_memory", "get_memory", "search_transcripts", "read_transcript"]));
    for (const name of ["remember", "take_note", "recall_output"]) expect(tools).not.toContain(name);
    expect(results[0]).toContain("session=prior-session entry=entry1");
    expect(results[1]).toContain("Use cobalt on port 7712.");
  });

  it("includes consumed session notes in ledger-mode search and get_memory", async () => {
    const { store, worker, delegate } = await fixture();
    const stem = await store.writeSessionNote("archived", "## Environment\n- zircon_trace_7712 is enabled.");
    await store.markConsumed(stem, (await stat(path.join(store.sessionsDir, `${stem}.md`))).size);
    expect(await store.listSessionNotes()).toEqual([]);
    const results: string[] = [];
    let tools: string[] = [];
    worker.setResponses([
      (ctx) => {
        tools = toolNames(ctx);
        return call("search_memory", { query: "zircon_trace_7712" });
      },
      (ctx) => { results.push(lastMessage(ctx)); return call("get_memory", { session: stem }); },
      (ctx) => { results.push(lastMessage(ctx)); return submit(); },
    ]);
    await delegate("research", { memoryMode: "ledger" });
    for (const name of ["remember", "take_note", "search_transcripts", "recall_output"]) expect(tools).not.toContain(name);
    expect(results[0]).toContain("[session-note-archived]");
    expect(results[0]).toContain(`session=${stem}`);
    expect(results[1]).toContain("zircon_trace_7712 is enabled.");
  });
});

// The last two reads exceed Pi's default 20k-token keep window, discarding the earlier bash output.
// A provider overflow makes Pi compact and then resume the same delegated turn.
async function overflow(cwd: string) {
  await mkdir(path.join(cwd, "config"));
  await writeFile(path.join(cwd, "config", "app.txt"), "no metrics here");
  await writeFile(path.join(cwd, "metrics.txt"), "metric ok\n".repeat(250) + "replica_lag_limit 4762 ms\n");
  await writeFile(path.join(cwd, "padding.txt"), "padding for the recent window\n".repeat(1500));
  return [
    call("bash", { command: "cat metrics.txt" }),
    call("read", { path: "padding.txt" }),
    call("read", { path: "padding.txt" }),
    call("read", { path: "padding.txt" }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
  ];
}

describe("execution compaction ledger", () => {
  it("extracts only on compaction, charges the run and recovers a compacted output via grep and recall", async () => {
    const { cwd, paths, store, worker, run } = await fixture();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(path.join(paths.configDir, "APPEND_SYSTEM.md"), "UNTRUSTED_APPENDED_PROMPT");
    await writeFile(path.join(cwd, "AGENTS.md"), "UNTRUSTED_PROJECT_GUIDANCE");
    const onExtraction = vi.fn();
    const onRecallOutput = vi.fn();
    const onGrepFallthrough = vi.fn();
    const usage = { inputTokens: 80_000, outputTokens: 1_100, cacheReadTokens: 25, cacheWriteTokens: 45, cost: 0.6, modelCalls: 2 };
    const complete = vi.fn(async () => ({
      text: JSON.stringify({
        observations: [{ kind: "env", claim: "Replication probe finished.", anchors: [], durability: "session" }],
        output_descriptions: { O01: "Replication metrics" },
      }),
      usage,
    }));
    const results: string[] = [];
    let resumed: Context | undefined;
    worker.setResponses([
      ...await overflow(cwd),
      fauxAssistantMessage("Summary of earlier work."),
      (ctx) => {
        resumed = ctx;
        return call("grep", { pattern: "replica_lag_limit", path: "config" });
      },
      (ctx) => { results.push(lastMessage(ctx)); return call("recall_output", { query: "replica_lag_limit" }); },
      (ctx) => { results.push(lastMessage(ctx)); return submit(); },
    ]);
    const result = await run({ complete, memoryStore: store, onExtraction, onRecallOutput, onGrepFallthrough });
    expect(result).toMatchObject({ status: "completed" });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(onExtraction).toHaveBeenCalledWith(expect.objectContaining({ trigger: "compaction", entriesAdded: 1, usage }));
    expect(resumed?.systemPrompt).toContain("You are an Execution Agent");
    expect(resumed?.systemPrompt).not.toContain("UNTRUSTED_PROJECT_GUIDANCE");
    expect(resumed?.systemPrompt).not.toContain("UNTRUSTED_APPENDED_PROMPT");
    expect(toolNames(resumed!)).toContain("recall_output");
    expect(JSON.stringify(resumed?.messages)).toContain("Replication probe finished.");
    expect(results[0]).toContain("Found in earlier command output");
    expect(results[0]).toContain("4762 ms");
    expect(results[1]).toContain("4762 ms");
    expect(onGrepFallthrough).toHaveBeenCalledWith(expect.objectContaining({ matched: true, pattern: "replica_lag_limit" }));
    expect(onRecallOutput).toHaveBeenCalledWith(expect.objectContaining({ found: true, query: "replica_lag_limit" }));
    expect(result.usage.modelCalls).toBe(worker.state.callCount + usage.modelCalls);
    expect(result.usage.cost).toBe(usage.cost);
    expect(result.usage.inputTokens).toBeGreaterThan(usage.inputTokens);
    expect(result.usage.outputTokens).toBeGreaterThan(usage.outputTokens);
    expect(result.usage.cacheReadTokens).toBeGreaterThanOrEqual(usage.cacheReadTokens);
    expect(result.usage.cacheWriteTokens).toBeGreaterThanOrEqual(usage.cacheWriteTokens);
    expect(existsSync(store.observationsFile)).toBe(false);
    expect(await store.listSessionNotes()).toEqual([]);
  });

  it("uses the product memory driver and observer for execution without cross-session memory", async () => {
    const { cwd, worker, delegate, modelRuntime, spec } = await fixture();
    const memory = fauxProvider({ provider: `memory-${crypto.randomUUID()}` });
    modelRuntime.registerNativeProvider(memory.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    memory.setResponses([fauxAssistantMessage(JSON.stringify({
      observations: [{ kind: "env", claim: "Probe finished.", anchors: [], durability: "session" }],
    }))]);
    worker.setResponses([...await overflow(cwd), fauxAssistantMessage("Summary."), submit()]);
    const onLedgerExtraction = vi.fn();
    await delegate("execution", {
      features: { memory: false }, memoryModel: spec(memory), observer: { onLedgerExtraction },
    });
    expect(memory.state.callCount).toBe(1);
    expect(onLedgerExtraction).toHaveBeenCalledWith(expect.objectContaining({
      reason: "overflow", trigger: "compaction", entriesAdded: 1,
    }));
  });

  it("leaves execution lightweight by default in evaluation mode", async () => {
    const { worker, delegate, spec } = await fixture();
    let tools: string[] = [];
    worker.setResponses([(ctx) => { tools = toolNames(ctx); return submit(); }]);
    await delegate("execution", {
      evaluation: { variant: "full", seed: 0, models: { ...OPENAI_CODEX_MODELS, execution: spec(worker) } },
    });
    expect(tools).toContain("submit_run_result");
    expect(tools).not.toContain("recall_output");
  });

  it("cancels an in-flight extraction when the delegated run is aborted", async () => {
    const { cwd, worker, run } = await fixture();
    worker.setResponses(await overflow(cwd));
    const controller = new AbortController();
    const aborted = vi.fn();
    const result = await run({
      complete: async (_system, _user, signal) => {
        signal!.addEventListener("abort", aborted, { once: true });
        controller.abort();
        signal!.throwIfAborted();
        return { text: "{}", usage: EMPTY_USAGE };
      },
    }, controller.signal);
    expect(aborted).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "terminated", reason: "user_cancelled" });
  });

  it.each([
    { memoryMode: "legacy-flush", compactionLedger: true, expected: true },
    { memoryMode: "legacy-flush", compactionLedger: false, expected: false },
    { memoryMode: "ledger", compactionLedger: false, expected: true },
  ] as const)("exposes recall_output in $memoryMode with compactionLedger=$compactionLedger", async ({
    memoryMode, compactionLedger, expected,
  }) => {
    const { worker, delegate } = await fixture();
    let tools: string[] = [];
    worker.setResponses([(ctx) => { tools = toolNames(ctx); return submit(); }]);
    await delegate("execution", { memoryMode, compactionLedger });
    expect(tools.includes("recall_output")).toBe(expected);
    expect(tools).toContain("submit_run_result");
    expect(tools).not.toContain("remember");
  });

  it("hides recall when the memory model is disabled or the execution model has insufficient usable context", async () => {
    for (const contextWindow of [64_000, 20_000]) {
      const { worker, run } = await fixture(contextWindow);
      let tools: string[] = [];
      worker.setResponses([(ctx) => { tools = toolNames(ctx); return submit(); }]);
      const complete = vi.fn(async () => ({ text: "{}", usage: EMPTY_USAGE }));
      expect(await run({ complete, isEnabled: async () => contextWindow === 20_000 })).toMatchObject({ status: "completed" });
      expect(tools).not.toContain("recall_output");
      expect(complete).not.toHaveBeenCalled();
    }
  });
});
