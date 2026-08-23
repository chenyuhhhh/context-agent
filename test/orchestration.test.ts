import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelBindingRegistry } from "../src/agent-runtime/model-bindings.js";
import type { ManagedRunSession, RunSessionFactory } from "../src/agent-runtime/run-manager.js";
import { RunManager } from "../src/agent-runtime/run-manager.js";
import type { RunSubmission, UsageSummary } from "../src/agent-runtime/results.js";
import { DelegationScheduler } from "../src/orchestration/delegation-scheduler.js";
import { ExecutionLease, ExecutionLeaseUnavailableError } from "../src/orchestration/execution-lease.js";
import {
  createTaskPlan,
  isNonTrivialTask,
  requiresUserApproval,
  TaskPlanController,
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
  status: "completed", summary: "done", evidence: [], validation: [], workingNotes: [], memoryCandidates: [],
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
    const base = { requestedBy: "orchestrator" as const, projectId: "project-1", taskId: "task-1" };
    const r1 = scheduler.schedule({ ...base, role: "research", task: "r1" });
    const r2 = scheduler.schedule({ ...base, role: "research", task: "r2" });
    const r3 = scheduler.schedule({ ...base, role: "research", task: "r3" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toEqual(["start:r1", "start:r2"]);
    const execution = scheduler.schedule({ ...base, role: "execution", task: "exec" });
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
