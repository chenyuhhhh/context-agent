import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createFakeSession } from "../src/testing/fake-session.js";
import { createDelegationTools } from "../src/orchestration/delegation-tools.js";
import { DelegationScheduler } from "../src/orchestration/delegation-scheduler.js";
import { createTaskPlan, type TaskPlan } from "../src/orchestration/task-plan.js";
import type { RunManager } from "../src/agent-runtime/run-manager.js";
import type { ProductEvent } from "../src/observability/event-log.js";
import { createPlanSettlementExtension } from "../src/orchestration/plan-settlement-extension.js";
import { createTaskLifecycleExtension } from "../src/orchestration/task-lifecycle-extension.js";
import { PlanRegistry } from "../src/orchestration/plan-registry.js";
import { createPlanTools } from "../src/orchestration/plan-tools.js";
import { DirectOperationBudget } from "../src/tool-policy/direct-operation-budget.js";
import type { ProductContextRuntimeState } from "../src/context-engine/pi-context-extension.js";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const tool = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args));
const done = () => fauxAssistantMessage("done");

it("preserves product plan, task identity and budget across retry and advisory follow-up, renews on new user task", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "context-agent-delegation-"));
  directories.push(home);
  const paths = resolveProductPaths({ HOME: home, XDG_DATA_HOME: path.join(home, "data"), XDG_CONFIG_HOME: path.join(home, "config"), XDG_CACHE_HOME: path.join(home, "cache") }, "linux");
  const provider = fauxProvider({ provider: `routing-${crypto.randomUUID()}` });
  provider.setResponses([
    tool("record_task_plan", { goal: "write a note", steps: [{ id: "s", owner: "orchestrator", description: "write note" }], acceptanceCriteria: [{ id: "a", description: "note saved" }] }),
    tool("approve_task_plan", {}),
    tool("update_task_step", { stepId: "s", status: "running" }),
    tool("write", { path: "a.md", content: "first" }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
    tool("update_task_step", { stepId: "s", status: "completed" }),
    tool("update_task_status", { status: "completed", reason: "written", acceptance: [{ criterionId: "a", explanation: "write succeeded" }] }),
    done(),
  ]);
  const modelRuntime = await ModelRuntime.create();
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  const model = provider.getModel();
  const runtime = await createProductRuntime({ cwd: home, paths, persistent: false, modelRuntime,
    autoApprove: true, evaluation: { variant: "context", seed: 0 },
    model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" } });
  runtime.session.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 }, compaction: { enabled: false } });
  const lifecycle: string[] = [];
  runtime.session.subscribe(event => { if (["agent_start", "auto_retry_start"].includes(event.type)) lifecycle.push(event.type); });
  try {
    await runtime.session.prompt("write a note");
    await runtime.session.waitForIdle();
    expect(lifecycle).toContain("auto_retry_start");
    expect(lifecycle.filter(event => event === "agent_start")).toHaveLength(2);
    const results = () => runtime.session.messages.filter(message => message.role === "toolResult");
    expect(results().every(result => !result.isError)).toBe(true);
    const firstPlan = results().find(result => result.toolName === "record_task_plan")!.details as { plan: TaskPlan };

    provider.appendResponses([
      tool("write", { path: "b.md", content: "must be denied" }),
      tool("update_task_status", { status: "running", reason: "Shadow observation" }),
      tool("update_task_status", { status: "cancelled", reason: "reviewed; no further work" }), done(),
    ]);
    await runtime.session.sendCustomMessage({ customType: "context-agent/completion-advisory", content: "Review the existing task", display: true },
      { deliverAs: "followUp", triggerTurn: true });
    await runtime.session.waitForIdle();
    expect(results().filter(result => result.toolName === "write").at(-1)?.isError).toBe(true);
    const lastStatus = results().filter(result => result.toolName === "update_task_status").at(-1)!;
    expect(lastStatus.isError).toBe(false);
    expect(lastStatus.details).toMatchObject({ plan: { id: firstPlan.plan.id, status: "cancelled" } });
    await expect(readFile(path.join(home, "b.md"))).rejects.toThrow();

    provider.appendResponses([tool("write", { path: "b.md", content: "second task" }), done()]);
    await runtime.session.prompt("a new task: write b");
    await runtime.session.waitForIdle();
    expect(results().filter(result => result.toolName === "write").at(-1)?.isError).toBe(false);
    expect(await readFile(path.join(home, "b.md"), "utf8")).toBe("second task");

    // Context, plan and Main audit share one id, including the retried run and custom follow-up.
    await expect.poll(async () => {
      const files = await readdir(path.join(paths.logsDir, "events"));
      const events = (await Promise.all(files.map(file => readFile(path.join(paths.logsDir, "events", file), "utf8"))))
        .flatMap(text => text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as ProductEvent));
      const calls = events.filter(event => event.type === "orchestrator_model_call");
      const ids = [...new Set(calls.map(event => event.taskId))];
      const packetIds = [...new Set(events.filter(event => event.type === "packet_built").map(event => event.taskId))];
      return { ids, packetIds };
    }).toEqual({ ids: [firstPlan.plan.id, `${runtime.session.sessionId}:2`], packetIds: [firstPlan.plan.id, `${runtime.session.sessionId}:2`] });
  } finally { await runtime.dispose(); }
}, 30_000);

it("a structural advisory automatically continues and settles the same plan without Shadow", async () => {
  const state: ProductContextRuntimeState = {};
  const plans = new PlanRegistry();
  const h = await createFakeSession([
    tool("record_task_plan", { goal: "inspect", steps: [{ id: "s", owner: "orchestrator", description: "inspect" }], acceptanceCriteria: [{ id: "a", description: "answer" }] }),
    tool("approve_task_plan", {}), tool("update_task_step", { stepId: "s", status: "running" }), done(),
    tool("update_task_step", { stepId: "s", status: "completed" }),
    tool("update_task_status", { status: "completed", reason: "accepted", acceptance: [{ criterionId: "a", explanation: "inspected" }] }), done(),
  ], { tools: createPlanTools({ plans, autoApprove: true }), extensions: [
    { name: "tasks", factory: createTaskLifecycleExtension({ sessionId: "session", state, plans, directBudget: new DirectOperationBudget() }) },
    { name: "settlement", factory: createPlanSettlementExtension({ projectId: "p", sessionId: "session", plan: () => plans.snapshot() }) },
  ] });
  try {
    await h.session.prompt("inspect");
    await h.session.waitForIdle();
    await expect.poll(() => plans.snapshot()?.status).toBe("completed");
    expect(plans.snapshot()?.id).toBe("session:1");
    expect(h.session.messages.filter(message => message.role === "custom" && message.customType === "context-agent/plan-advisory")).toHaveLength(1);
    expect(h.session.messages.filter(message => message.role === "toolResult").every(result => !result.isError)).toBe(true);
  } finally { await h.session.abort(); h.dispose(); }
});

describe("actual agent tool scheduling", () => {
  it("starts two Research runs concurrently through model-callable tools", async () => {
    const plan: TaskPlan = { ...createTaskPlan({ id: "t", goal: "inspect", acceptanceCriteria: [{ id: "a", description: "answer" }],
      steps: ["r1", "r2"].map(id => ({ id, description: id, owner: "research", dependsOn: [], affectedFiles: [] })) }), status: "running" };
    plan.steps.forEach(step => { step.status = "running"; });
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const run = vi.fn(async (request: { stepId?: string; signal?: AbortSignal }) => {
      started.push(request.stepId!);
      await new Promise<void>(resolve => {
        releases.set(request.stepId!, resolve);
        if (request.signal?.aborted) resolve();
        else request.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { runId: request.stepId!, status: "completed", summary: "done", changedFiles: [], evidence: [], validation: [], workingNotes: [],
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 0 } };
    });
    const scheduler = new DelegationScheduler({ runManager: { run } as unknown as RunManager, lease: { directory: "/unused" } });
    const tools = createDelegationTools({ scheduler, projectId: "p", taskId: () => "t", plan: () => plan, contextPacket: () => undefined });
    const harness = await createFakeSession([
      fauxAssistantMessage([fauxToolCall("delegate_research", { task: "inspect a", stepId: "r1" }), fauxToolCall("delegate_research", { task: "inspect b", stepId: "r2" })]), done(),
    ], { tools });
    const prompt = harness.session.prompt("inspect independently");
    try {
      await expect.poll(() => started).toEqual(["r1", "r2"]);
      // Duplicate dispatch cannot run the same step twice while the first is outstanding.
      await expect(scheduler.schedule({ role: "research", requestedBy: "orchestrator", projectId: "p", taskId: "t", plan, stepId: "r1", task: "duplicate" })).rejects.toThrow(/active run/);
      releases.forEach(release => release());
      await prompt;
      expect(harness.session.messages.filter(message => message.role === "toolResult").every(result => !result.isError)).toBe(true);
    } finally {
      releases.forEach(release => release());
      await harness.session.abort();
      await prompt;
      harness.dispose();
    }
  });
});
