import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelBindingRegistry } from "../src/agent-runtime/model-bindings.js";
import type { ManagedRunSession, RunSessionFactory } from "../src/agent-runtime/run-manager.js";
import { RunManager } from "../src/agent-runtime/run-manager.js";
import type { RunSubmission, UsageSummary } from "../src/agent-runtime/results.js";
import { DelegationScheduler } from "../src/orchestration/delegation-scheduler.js";
import { createDelegationTools } from "../src/orchestration/delegation-tools.js";
import { PlanRegistry } from "../src/orchestration/plan-registry.js";
import { createPlanTools } from "../src/orchestration/plan-tools.js";
import { ExecutionLease, ExecutionLeaseUnavailableError } from "../src/orchestration/execution-lease.js";
import {
  createTaskPlan,
  isNonTrivialTask,
  requiresUserApproval,
  TaskPlanController,
  type TaskPlan,
} from "../src/orchestration/task-plan.js";
import { DirectOperationBudget } from "../src/tool-policy/direct-operation-budget.js";
import { GuardedToolPolicy } from "../src/tool-policy/guarded-tools.js";

const temporaryDirectories: string[] = [];
afterEach(async () => Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))));

function plan() {
  return createTaskPlan({
    id: "task-1",
    goal: "make a verified change",
    steps: [
      { id: "inspect", description: "inspect", owner: "research", dependsOn: [], affectedFiles: [] },
      { id: "change", description: "change", owner: "execution", dependsOn: ["inspect"], affectedFiles: ["src/a.ts"] },
    ],
    acceptanceCriteria: [{ id: "tests", description: "tests pass" }],
    risks: ["persistence"],
  });
}

describe("Task Plan", () => {
  it("enforces ownership, dependencies, transitions, and explicit reopen", () => {
    const controller = new TaskPlanController(plan());
    expect(() => controller.transitionTask("research", "approved")).toThrow(/Only the Orchestrator/);
    controller.transitionTask("orchestrator", "approved");
    controller.transitionTask("orchestrator", "running");
    expect(() => controller.transitionStep("orchestrator", "change", "running")).toThrow(/dependencies/);
    controller.transitionStep("orchestrator", "inspect", "running");
    controller.transitionStep("orchestrator", "inspect", "completed");
    controller.transitionStep("orchestrator", "change", "running");
    controller.transitionStep("orchestrator", "change", "completed");
    controller.transitionTask("orchestrator", "completed");
    expect(controller.transitionTask("orchestrator", "running").status).toBe("running");
  });

  it("classifies non-trivial and approval-requiring plans", () => {
    expect(isNonTrivialTask(plan())).toBe(true);
    expect(requiresUserApproval(plan(), { interactive: true })).toBe(true);
    expect(requiresUserApproval(plan(), { autoApprove: true })).toBe(false);
  });
});

describe("direct budget and Guarded policy", () => {
  it("allows one atomic direct mutation and rejects mutating Orchestrator shell", () => {
    const budget = new DirectOperationBudget();
    budget.beginTask("task-1");
    expect(budget.authorizeMutation("task-1", "edit", "README.md").allowed).toBe(true);
    expect(budget.authorizeMutation("task-1", "write", "other.md").allowed).toBe(false);
    expect(budget.authorizeBash("npm test").allowed).toBe(true);
    expect(budget.authorizeBash("npm install left-pad").allowed).toBe(false);
    expect(budget.authorizeBash("echo bad > src/a.ts").allowed).toBe(false);
  });

  it("renews the direct allowance for each user task", () => {
    const budget = new DirectOperationBudget();
    // Regression: activeTaskId was only ever assigned once per session, so the single atomic direct
    // mutation was spent on the first task and every later direct edit was denied for the session.
    budget.beginTask("session:1");
    expect(budget.authorizeMutation("session:1", "edit", "a.md").allowed).toBe(true);
    expect(budget.authorizeMutation("session:1", "edit", "b.md").allowed).toBe(false);
    budget.beginTask("session:2");
    expect(budget.authorizeMutation("session:2", "edit", "b.md").allowed).toBe(true);
  });

  it("enforces role, project path, sensitive path, and host-operation boundaries", () => {
    const root = path.join(os.tmpdir(), "project");
    const research = new GuardedToolPolicy({ role: "research", projectRoot: root });
    expect(research.authorize("bash", { command: "ls" }).allowed).toBe(false);
    expect(research.authorize("read", { path: "../secret" }).allowed).toBe(false);
    expect(research.authorize("read", { path: ".env" }).allowed).toBe(false);
    expect(research.authorize("read", { path: "src/a.ts" }).allowed).toBe(true);
    const execution = new GuardedToolPolicy({ role: "execution", projectRoot: root });
    expect(execution.authorize("bash", { command: "sudo rm /" }).allowed).toBe(false);
    expect(execution.authorize("bash", { command: "cat /etc/passwd" }).allowed).toBe(false);
    expect(execution.authorize("write", { path: ".git/config" }).allowed).toBe(false);
    const externalIsolated = new GuardedToolPolicy({ role: "execution", projectRoot: root, isolated: true });
    expect(externalIsolated.authorize("read", { path: "/git/server/hooks/post-receive" }).allowed).toBe(true);
    expect(externalIsolated.authorize("bash", { command: "cat /git/server/HEAD" }).allowed).toBe(true);
    expect(externalIsolated.authorize("read", { path: "/tmp/auth.json" }).allowed).toBe(false);
  });
});

describe("Execution Lease", () => {
  it("serializes owners and only reclaims a stale lease whose process is unavailable", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "context-agent-lease-"));
    temporaryDirectories.push(directory);
    let time = new Date("2026-01-01T00:00:00Z");
    const first = new ExecutionLease("project-1", { directory, heartbeatMs: 60_000, now: () => time });
    await first.acquire();
    const blocked = new ExecutionLease("project-1", { directory, processAlive: () => true, now: () => time });
    await expect(blocked.acquire()).rejects.toBeInstanceOf(ExecutionLeaseUnavailableError);

    time = new Date("2026-01-01T00:01:00Z");
    const recovered = new ExecutionLease("project-1", {
      directory,
      heartbeatMs: 60_000,
      staleAfterMs: 1_000,
      processAlive: () => false,
      now: () => time,
    });
    await recovered.acquire();
    expect(recovered.owner?.projectId).toBe("project-1");
    await recovered.release();
    await first.release();
  });
});

const usage: UsageSummary = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 0 };
const submission: RunSubmission = {
  status: "completed", summary: "done", evidence: [], validation: [], workingNotes: [],
};

function controlledFactory(events: string[], releases: Map<string, () => void>): RunSessionFactory {
  return async ({ request, submissionTool }) => {
    const session: ManagedRunSession = {
      async prompt() {
        events.push(`start:${request.task}`);
        await new Promise<void>((resolve) => releases.set(request.task, resolve));
        await submissionTool.execute(`submit-${request.task}`, submission, undefined, undefined, {} as never);
        events.push(`end:${request.task}`);
      },
      async abort() {}, dispose() {}, usage: () => usage, activity: () => ({ calls: new Map() }),
    };
    return session;
  };
}

describe("Delegation Scheduler", () => {
  it("limits Research, establishes an Execution barrier, and permits Shadow overlap", async () => {
    const leaseDirectory = await mkdtemp(path.join(os.tmpdir(), "context-agent-scheduler-"));
    temporaryDirectories.push(leaseDirectory);
    const events: string[] = [];
    const releases = new Map<string, () => void>();
    const bindings = new ModelBindingRegistry(["research", "execution", "shadow"].map((role) => ({
      role: role as "research" | "execution" | "shadow", provider: "fake", modelId: role, thinkingLevel: "off" as const,
    })));
    const manager = new RunManager({ bindings, createSession: controlledFactory(events, releases) });
    const scheduler = new DelegationScheduler({ runManager: manager, lease: { directory: leaseDirectory }, maxResearch: 2 });
    const base = { requestedBy: "orchestrator" as const, projectId: "project-1", taskId: "task-1", plan: {
      ...plan(), status: "running" as const, steps: ["r1", "r2", "r3", "exec"].map((id) => ({
        id, description: id, owner: id === "exec" ? "execution" as const : "research" as const,
        status: "running" as const, dependsOn: [], affectedFiles: [],
      })),
    } };
    const r1 = scheduler.schedule({ ...base, role: "research", task: "r1", stepId: "r1" });
    const r2 = scheduler.schedule({ ...base, role: "research", task: "r2", stepId: "r2" });
    const r3 = scheduler.schedule({ ...base, role: "research", task: "r3", stepId: "r3" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toEqual(["start:r1", "start:r2"]);
    const execution = scheduler.schedule({ ...base, role: "execution", task: "exec", stepId: "exec" });
    const shadow = scheduler.schedule({ ...base, role: "shadow", task: "shadow" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toContain("start:shadow");
    releases.get("r1")?.(); releases.get("r2")?.(); releases.get("shadow")?.();
    await Promise.all([r1, r2, shadow]);
    for (let attempt = 0; attempt < 20 && !events.includes("start:exec"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(events).toContain("start:exec");
    expect(events).not.toContain("start:r3");
    releases.get("exec")?.();
    await execution;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toContain("start:r3");
    releases.get("r3")?.();
    await r3;
  });

  it("rejects recursive delegation", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "context-agent-scheduler-"));
    temporaryDirectories.push(directory);
    const manager = new RunManager({ bindings: new ModelBindingRegistry(), createSession: controlledFactory([], new Map()) });
    const scheduler = new DelegationScheduler({ runManager: manager, lease: { directory } });
    await expect(scheduler.schedule({
      requestedBy: "research", role: "research", task: "nested", projectId: "p", taskId: "t",
    })).rejects.toThrow(/Only the Orchestrator/);
  });
});

const completedRun = {
  runId: "run-1", status: "completed" as const, summary: "done", evidence: [], validation: [],
  changedFiles: [], workingNotes: [],
  usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 1 },
};

function planTooling() {
  const plans = new PlanRegistry();
  plans.begin("task-1");
  const scheduled: Array<Record<string, unknown>> = [];
  const tools = createDelegationTools({
    projectId: "/project",
    taskId: () => "task-1",
    plan: () => plans.snapshot(),
    contextPacket: () => undefined,
    scheduler: { schedule: async (request) => { scheduled.push(request as never); return completedRun; } },
  });
  return { plans, scheduled, tools, planTools: createPlanTools({ plans, autoApprove: true }) };
}

describe("Task Plan wiring", () => {
  it("hands the active plan to the scheduler so step ownership is enforced at dispatch", async () => {
    const { plans, scheduled, tools, planTools } = planTooling();
    const record = planTools.find((tool) => tool.name === "record_task_plan")!;
    await record.execute("call", {
      goal: "make a verified change",
      steps: [
        { id: "inspect", description: "inspect", owner: "research" },
        { id: "change", description: "change", owner: "execution", affectedFiles: ["src/a.ts"] },
      ],
      acceptanceCriteria: [{ id: "tests", description: "tests pass" }],
    }, undefined, undefined, {} as never);

    // The plan the model supplied is now real state, addressed by the active task id.
    expect(plans.snapshot()).toMatchObject({ id: "task-1", status: "proposed" });
    await planTools.find((tool) => tool.name === "approve_task_plan")!.execute("approve", {}, undefined, undefined, {} as never);
    await planTools.find((tool) => tool.name === "update_task_step")!.execute("start", { stepId: "change", status: "running" }, undefined, undefined, {} as never);

    const execution = tools.find((tool) => tool.name === "delegate_execution")!;
    await execution.execute("call", { task: "edit the file", stepId: "change" }, undefined, undefined, {} as never);
    // Previously the plan was never passed, so the scheduler's ownership check could not run at all.
    expect(scheduled[0]).toMatchObject({ role: "execution", stepId: "change" });
    expect((scheduled[0] as { plan?: TaskPlan }).plan).toMatchObject({ id: "task-1" });
  });

  it("refuses to delegate a research-owned step to Execution", async () => {
    const { scheduled, tools, planTools } = planTooling();
    const record = planTools.find((tool) => tool.name === "record_task_plan")!;
    await record.execute("call", {
      goal: "investigate",
      steps: [{ id: "inspect", description: "inspect", owner: "research" }],
      acceptanceCriteria: [{ id: "answer", description: "question answered" }],
    }, undefined, undefined, {} as never);

    const scheduler = new DelegationScheduler({
      runManager: new RunManager({ bindings: new ModelBindingRegistry(), createSession: controlledFactory([], new Map()) }),
      lease: { directory: os.tmpdir() },
    });
    await expect(scheduler.schedule({
      requestedBy: "orchestrator", role: "execution", task: "change it", projectId: "/project",
      taskId: "task-1", stepId: "inspect",
      plan: { id: "task-1", goal: "investigate", status: "running", revision: 2, risks: [],
        acceptanceCriteria: [{ id: "answer", description: "question answered" }],
        steps: [{ id: "inspect", description: "inspect", owner: "research", status: "pending", dependsOn: [], affectedFiles: [] }] },
    })).rejects.toThrow(/Only execution-owned steps/);
    expect(scheduled).toHaveLength(0);
  });

  it("scopes a plan to its task and drops it when the next task begins", async () => {
    const plans = new PlanRegistry();
    plans.begin("task-1");
    plans.adopt({
      goal: "first", steps: [{ id: "s", description: "s", owner: "execution", dependsOn: [], affectedFiles: [] }],
      acceptanceCriteria: [{ id: "a", description: "a" }],
    });
    expect(plans.snapshot()?.id).toBe("task-1");
    plans.begin("task-2");
    // A plan describes one user task; carrying it forward would be worse than having none.
    expect(plans.snapshot()).toBeUndefined();
  });
});
