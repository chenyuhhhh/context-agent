import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DelegationScheduler } from "../src/orchestration/delegation-scheduler.js";
import { createDelegationTools } from "../src/orchestration/delegation-tools.js";
import { PlanRegistry } from "../src/orchestration/plan-registry.js";
import { createPlanTools } from "../src/orchestration/plan-tools.js";
import { createTaskPlan, type TaskPlan } from "../src/orchestration/task-plan.js";
import { inspectPlanSettlement } from "../src/orchestration/plan-settlement-extension.js";
import type { RunManager } from "../src/agent-runtime/run-manager.js";

const completed = { runId: "r", status: "completed" as const, summary: "done", changedFiles: [], evidence: [], validation: [], workingNotes: [],
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 0 } };
function runningPlan(): TaskPlan {
  return { ...createTaskPlan({ id: "t", goal: "fix", steps: [
    { id: "inspect", description: "inspect", owner: "research", dependsOn: [], affectedFiles: [] },
    { id: "change", description: "change", owner: "execution", dependsOn: ["inspect"], affectedFiles: [] },
  ], acceptanceCriteria: [{ id: "a", description: "verified" }] }), status: "running",
  steps: [
    { id: "inspect", description: "inspect", owner: "research", status: "completed", dependsOn: [], affectedFiles: [] },
    { id: "change", description: "change", owner: "execution", status: "running", dependsOn: ["inspect"], affectedFiles: [] },
  ] };
}
function schedulerHarness() {
  const run = vi.fn(async () => completed);
  const lease = { acquire: vi.fn(), release: vi.fn() };
  const scheduler = new DelegationScheduler({ runManager: { run } as unknown as RunManager,
    lease: { directory: "/unused" }, createLease: () => lease as never });
  return { scheduler, run, lease };
}

describe("non-bypassable dispatch", () => {
  it.each([
    ["missing plan", (_p: TaskPlan): undefined => undefined, "change", "execution"],
    ["missing step", (p: TaskPlan) => p, undefined, "execution"],
    ["unknown step", (p: TaskPlan) => p, "unknown", "execution"],
    ["wrong task", (p: TaskPlan) => ({ ...p, id: "other" }), "change", "execution"],
    ["unapproved", (p: TaskPlan) => ({ ...p, status: "proposed" }), "change", "execution"],
    ["wrong execution owner", (p: TaskPlan) => p, "inspect", "execution"],
    ["wrong research owner", (p: TaskPlan) => p, "change", "research"],
    ["pending step", (p: TaskPlan) => ({ ...p, steps: p.steps.map(s => ({ ...s, status: "pending" })) }), "change", "execution"],
    ["incomplete dependency", (p: TaskPlan) => ({ ...p, steps: p.steps.map(s => ({ ...s, status: "running" })) }), "change", "execution"],
    ["skipped dependency", (p: TaskPlan) => ({ ...p, steps: p.steps.map(s => s.id === "inspect" ? { ...s, status: "skipped" } : s) }), "change", "execution"],
    ["completed task", (p: TaskPlan) => ({ ...p, status: "completed" }), "change", "execution"],
  ] as const)("rejects %s before tools or leases run", async (_name, transform, stepId, role) => {
    const { scheduler, run, lease } = schedulerHarness();
    await expect(scheduler.schedule({ requestedBy: "orchestrator", projectId: "p", taskId: "t", task: "do it",
      role, plan: transform(runningPlan()) as TaskPlan | undefined, stepId })).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    expect(lease.acquire).not.toHaveBeenCalled();
  });

  it("cancels queued runs without consuming capacity or leaving an Execution barrier", async () => {
    let release!: () => void;
    const run = vi.fn(async (request: { task: string }) => {
      if (request.task === "first") await new Promise<void>(resolve => { release = resolve; });
      return completed;
    });
    const scheduler = new DelegationScheduler({ runManager: { run } as unknown as RunManager,
      lease: { directory: "/unused" }, maxResearch: 1 });
    const p = runningPlan();
    p.steps[0].status = "running";
    p.steps.push({ ...p.steps[0], id: "second" });
    const base = { projectId: "p", taskId: "t", plan: p, requestedBy: "orchestrator" as const };
    const first = scheduler.schedule({ ...base, role: "research", task: "first", stepId: "inspect" });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    const queued = new AbortController();
    const second = scheduler.schedule({ ...base, role: "research", task: "second", stepId: "second", signal: queued.signal });
    const cancelled = expect(second).rejects.toThrow(/cancelled/);
    queued.abort(new Error("cancelled"));
    await cancelled;
    const executionAbort = new AbortController();
    const executionPlan = structuredClone(p);
    executionPlan.steps[1].dependsOn = [];
    const execution = scheduler.schedule({ ...base, plan: executionPlan, role: "execution", task: "execution", stepId: "change", signal: executionAbort.signal });
    const cancelledExecution = expect(execution).rejects.toThrow(/cancelled/);
    executionAbort.abort(new Error("cancelled"));
    await cancelledExecution;
    release(); await first;
    await expect(scheduler.schedule({ ...base, role: "research", task: "third", stepId: "second" })).resolves.toMatchObject({ status: "completed" });
    expect(run.mock.calls.map(([request]) => request.task)).toEqual(["first", "third"]);
  });

  it("allows observers without an execution plan", async () => {
    const { scheduler } = schedulerHarness();
    await expect(scheduler.schedule({ requestedBy: "orchestrator", role: "shadow", projectId: "p", taskId: "t", task: "observe" })).resolves.toMatchObject({ status: "completed" });
  });

  it("rejects missing plan/step even through a tool wired to a custom scheduler", async () => {
    const schedule = vi.fn(async () => completed);
    let plan: TaskPlan | undefined;
    const tool = createDelegationTools({ scheduler: { schedule }, projectId: "p", taskId: () => "t", plan: () => plan,
      contextPacket: () => undefined })[0];
    await expect(tool.execute("c", { task: "inspect", stepId: "inspect" }, undefined, undefined, {} as never)).rejects.toThrow(/Task Plan/);
    plan = runningPlan();
    await expect(tool.execute("c", { task: "inspect" }, undefined, undefined, {} as never)).rejects.toThrow(/stepId/);
    expect(schedule).not.toHaveBeenCalled();
  });
});

function tooling(autoApprove = false) {
  const plans = new PlanRegistry();
  plans.begin("t");
  const tools = createPlanTools({ plans, autoApprove });
  const call = (name: string, params: unknown = {}, ctx: Partial<ExtensionContext> = {}) =>
    tools.find(tool => tool.name === name)!.execute("call", params as never, undefined, undefined, ctx as ExtensionContext);
  const record = (risks: string[] = []) => call("record_task_plan", { goal: "fix",
    steps: [{ id: "s", description: "fix", owner: "execution" }], acceptanceCriteria: [{ id: "a", description: "verified" }], risks });
  return { plans, call, record };
}

describe("plan authorization and acceptance", () => {
  it("recording never approves, and headless refuses without host opt-in", async () => {
    const { plans, call, record } = tooling();
    await record();
    expect(plans.snapshot()?.status).toBe("proposed");
    await expect(call("approve_task_plan")).rejects.toThrow(/--auto-approve/);
    await expect(call("update_task_step", { stepId: "s", status: "running" })).rejects.toThrow(/running/);
    expect(plans.snapshot()?.status).toBe("proposed");
  });

  it("requires real UI consent for risky plans", async () => {
    const { plans, call, record } = tooling();
    await record(["security"]);
    const confirm = vi.fn(async () => false);
    const ctx = { hasUI: true, ui: { confirm } as unknown as ExtensionContext["ui"] };
    await expect(call("approve_task_plan", {}, ctx)).rejects.toThrow(/declined/);
    expect(plans.snapshot()?.status).toBe("proposed");
    confirm.mockResolvedValue(true);
    await call("approve_task_plan", {}, ctx);
    expect(plans.snapshot()?.status).toBe("approved");
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("does not apply stale UI approval to a replacement proposal", async () => {
    const { plans, call, record } = tooling();
    await record(["security"]);
    const oldRevision = plans.snapshot()!.revision;
    const confirm = vi.fn(async () => { await record(["persistence"]); return true; });
    await expect(call("approve_task_plan", {}, { hasUI: true, ui: { confirm } as never })).rejects.toThrow(/changed/);
    expect(plans.snapshot()).toMatchObject({ status: "proposed", revision: oldRevision + 1 });
  });

  it("makes failed multi-transition updates atomic", async () => {
    const { plans, call, record } = tooling(true);
    await record(); await call("approve_task_plan");
    const before = plans.snapshot();
    await expect(call("update_task_step", { stepId: "unknown", status: "running" })).rejects.toThrow(/Unknown step/);
    expect(plans.snapshot()).toEqual(before);
  });

  it("completes only settled steps with explicit acceptance, and supports stopping/reopening", async () => {
    const { plans, call, record } = tooling(true);
    await record(); await call("approve_task_plan");
    await call("update_task_step", { stepId: "s", status: "running" });
    const accept = { status: "completed", reason: "verified", acceptance: [{ criterionId: "a", explanation: "Tests passed in run r" }] };
    await expect(call("update_task_status", accept)).rejects.toThrow(/unsettled/);
    await call("update_task_status", { status: "blocked", reason: "needs credentials" });
    expect(inspectPlanSettlement(plans.snapshot()!).settled).toBe(true);
    await expect(call("update_task_step", { stepId: "s", status: "completed" })).rejects.toThrow(/running/);
    await call("update_task_status", { status: "running", reason: "credentials available" });
    await call("update_task_step", { stepId: "s", status: "completed" });
    await expect(call("update_task_status", { status: "completed", reason: "done" })).rejects.toThrow(/every criterion/);
    await call("update_task_status", accept);
    expect(plans.snapshot()?.status).toBe("completed");
    await call("update_task_status", { status: "running", reason: "new evidence" });
    await call("update_task_status", { status: "failed", reason: "regression" });
    await call("update_task_status", { status: "running", reason: "retry" });
    await call("update_task_status", { status: "cancelled", reason: "user stopped" });
    expect(plans.snapshot()?.status).toBe("cancelled");
  });
});
